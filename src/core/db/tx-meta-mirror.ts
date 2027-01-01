import { asArray, asJSON, asMaybe, asString } from 'cleaners'

import {
  findEarlyReads,
  stopEarlyReads
} from '../currency/wallet/currency-wallet-db-read'
import {
  findTxFileError,
  legacyAssetKeys,
  loadTxFiles,
  logTxFileErrors,
  queueMetadataChange
} from '../currency/wallet/currency-wallet-files'
import { CurrencyWalletInput } from '../currency/wallet/currency-wallet-pixie'
import { getStorageWalletLastChanges } from '../storage/storage-selectors'
import { findAccountDatabase, getAccountDatabase } from './account-database'
import { EdgeSqlDriver } from './db-driver'
import { settingStatement } from './db-schema'
import { saveSyncedTxMetas } from './meta-writer'
import { upsertWalletRow } from './wallet-store'

/**
 * Copying all of a wallet's metadata files into `tx_meta`.
 *
 * A sync only carries the files that changed since the repo's last hash, so
 * rows that have fallen behind the repo -- in a new database, or after a sync
 * whose changes were not copied -- would stay that way. The wallet row holds
 * the repo hash its metadata matches, and a login that finds another hash
 * copies every file.
 *
 * A file the disk will not read may never read again, so it does not hold the
 * hash back. It goes on a list, and each login tries only the files on that.
 */

export const txMetaMirrorConfig = {
  /** Files read and written per transaction. */
  chunkSize: 50,
  /** Test hook: runs before each chunk; throwing stops the mirror there. */
  beforeChunk: undefined as ((index: number) => void) | undefined
}

/** How far a wallet's rows have followed its repo during one login. */
interface MirrorProgress {
  /**
   * True once the rows match some version of the repo, apart from the files on
   * the unread list.
   */
  mirrored: boolean
  /** True once a synced file did not reach its row. */
  missed: boolean
  /** The newest repo version whose changes have been copied. */
  hash?: string
  /** The repo version the wallet row holds, once it is known. */
  storedHash?: string | null
  /** Resolves once a copy that has started has its `plan`. */
  planned?: Promise<void>
  /** What `mirrorAllTxMeta` copies. Left out if it fails. */
  plan?: CopyPlan
}

interface CopyPlan {
  /** The changes that were on disk before the copy read anything. */
  changes: string[]
  txidHashes: Set<string>
  /** The files it has not read yet. */
  waiting: Set<string>
}

// Keyed by the open database, so each login starts over:
const mirrorProgress = new WeakMap<EdgeSqlDriver, Map<string, MirrorProgress>>()

function getMirrorProgress(
  driver: EdgeSqlDriver,
  walletId: string
): MirrorProgress {
  const wallets =
    mirrorProgress.get(driver) ?? new Map<string, MirrorProgress>()
  mirrorProgress.set(driver, wallets)
  const out = wallets.get(walletId) ?? { mirrored: false, missed: false }
  wallets.set(walletId, out)
  return out
}

/** Writes a repo version to the wallet row, unless it is already there. */
async function storeHash(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  hash: string
): Promise<void> {
  const { walletId } = input.props
  const { pluginId } = input.props.walletState
  const progress = getMirrorProgress(driver, walletId)
  if (progress.storedHash === hash) return
  await upsertWalletRow(driver, walletId, { pluginId, metaHash: hash })
  progress.storedHash = hash
}

/**
 * Notes whether the changes a sync brought have been copied.
 *
 * The hash goes into the wallet row only while the rows match the repo, apart
 * from the files on the unread list. A synced change that did not reach its row
 * leaves an older hash there, and so does a logout between a sync and its copy,
 * so the next login copies everything.
 */
export async function saveSyncedHash(
  input: CurrencyWalletInput,
  hash: string,
  copied: boolean
): Promise<void> {
  const { walletId } = input.props
  const { accountId } = input.props.walletState
  const database = findAccountDatabase(input, accountId)
  if (database == null) return

  const progress = getMirrorProgress(database.driver, walletId)
  if (!copied) progress.missed = true
  if (progress.missed) return
  progress.hash = hash
  if (progress.mirrored) await storeHash(input, database.driver, hash)
}

/**
 * Leaves out the files `mirrorAllTxMeta` reads after the sync that changed
 * them. A device's first sync brings the whole repo, which would otherwise be
 * copied twice.
 */
export async function findUncopiedFiles(
  input: CurrencyWalletInput,
  /** What the sync changed, as the storage state holds it. */
  changes: string[],
  txidHashes: string[]
): Promise<string[]> {
  const { walletId } = input.props
  const database = findAccountDatabase(input, input.props.walletState.accountId)
  if (database == null) return txidHashes

  const progress = getMirrorProgress(database.driver, walletId)
  await progress.planned
  const { plan } = progress
  if (plan == null) return txidHashes
  const covered = plan.changes === changes ? plan.txidHashes : plan.waiting
  return txidHashes.filter(txidHash => !covered.has(txidHash))
}

/** The setting that lists the files a wallet's copy could not read. */
function unreadFilesKey(walletId: string): string {
  return `unreadTxFiles:${walletId}`
}

const asUnreadFiles = asJSON(asArray(asString))

/**
 * Copies every file. When the rows already match `hash`, only the files that an
 * earlier copy could not read are left to try.
 */
export async function mirrorAllTxMeta(
  input: CurrencyWalletInput,
  /** The repo's hash from before its first sync of this login. */
  hash: string,
  /** Called with each batch of transactions whose metadata was copied. */
  reportMetadata: (txids: string[]) => void
): Promise<void> {
  const { walletId } = input.props
  const { accountId } = input.props.walletState
  const { driver } = getAccountDatabase(input, accountId)

  // Before the first wait, so a sync that is about to copy its changes sees it:
  const progress = getMirrorProgress(driver, walletId)
  let finishPlan = (): void => {}
  progress.planned = new Promise(resolve => {
    finishPlan = resolve
  })
  try {
    await copyMissingFiles(input, hash, progress, finishPlan, reportMetadata)
  } catch (error: unknown) {
    progress.plan = undefined
    throw error
  } finally {
    finishPlan()
    stopEarlyReads(driver, walletId)
  }
}

async function copyMissingFiles(
  input: CurrencyWalletInput,
  hash: string,
  progress: MirrorProgress,
  finishPlan: () => void,
  reportMetadata: (txids: string[]) => void
): Promise<void> {
  const { walletId } = input.props
  const { accountId } = input.props.walletState
  const { driver } = getAccountDatabase(input, accountId)

  // A wallet with no row yet has never been mirrored either:
  const [row] = await driver.query<{
    meta_hash: string | null
    unread_files: string | null
  }>(
    `SELECT meta_hash,
            (SELECT value FROM setting WHERE key = ?) AS unread_files
       FROM wallet WHERE wallet_id = ?`,
    [unreadFilesKey(walletId), walletId]
  )
  progress.storedHash = row?.meta_hash

  const oldUnread = asMaybe(asUnreadFiles)(row?.unread_files) ?? []
  const txidHashes =
    progress.storedHash === hash
      ? oldUnread
      : Object.keys(input.props.walletState.fileNames)
  const plan: CopyPlan = {
    changes: getStorageWalletLastChanges(input.props.state, walletId),
    txidHashes: new Set(txidHashes),
    waiting: new Set(txidHashes)
  }
  progress.plan = plan
  finishPlan()
  const unread = await copyFiles(input, plan, reportMetadata)

  // Syncs that finished in the meantime have been copied too:
  if (progress.missed) return
  progress.mirrored = true

  // Before the hash, which says that only these are left to copy:
  if (unread.join() !== oldUnread.join()) {
    await driver.exec([
      settingStatement(unreadFilesKey(walletId), JSON.stringify(unread))
    ])
  }
  await storeHash(input, driver, progress.hash ?? hash)
}

/** Copies some files, and returns the ones the disk would not read. */
async function copyFiles(
  input: CurrencyWalletInput,
  plan: CopyPlan,
  reportMetadata: (txids: string[]) => void
): Promise<string[]> {
  const { walletId } = input.props
  const database = getAccountDatabase(input, input.props.walletState.accountId)

  const txidHashes = [...plan.txidHashes]
  const { chunkSize } = txMetaMirrorConfig
  let index = 0
  const fileErrors: string[] = []
  const unread: string[] = []
  for (let start = 0; start < txidHashes.length; start += chunkSize) {
    txMetaMirrorConfig.beforeChunk?.(index++)
    const chunk = txidHashes.slice(start, start + chunkSize)

    // In the queue, or an edit or a sync saved between the read and the write
    // would have its row replaced by the file from before it:
    await queueMetadataChange(input, async () => {
      for (const txidHash of chunk) plan.waiting.delete(txidHash)
      const files = await loadTxFiles(input, chunk)
      const writes = Object.keys(files).map(txidHash => ({
        txid: files[txidHash].txid,
        file: files[txidHash]
      }))
      for (const txidHash of chunk) {
        if (files[txidHash] != null) continue
        const fileError = await findTxFileError(input, txidHash)
        if (fileError == null) continue
        fileErrors.push(fileError)
        unread.push(txidHash)
      }
      if (writes.length === 0) return
      await saveSyncedTxMetas(
        database.driver,
        walletId,
        legacyAssetKeys(input),
        writes
      )

      const txids = writes.map(write => write.txid)
      database.changed(txids.map(txid => ({ walletId, txid })))

      // A reader that streamed these with no metadata learns they have some.
      // The event carries whole transactions, and a wallet can have thousands
      // that nobody has looked at:
      reportMetadata(await findEarlyReads(database.driver, walletId, txids))
    })
  }
  logTxFileErrors(input, fileErrors)
  return unread
}
