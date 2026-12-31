import {
  findTxFileError,
  legacyAssetKeys,
  loadTxFiles,
  logTxFileErrors,
  queueMetadataChange
} from '../currency/wallet/currency-wallet-files'
import { CurrencyWalletInput } from '../currency/wallet/currency-wallet-pixie'
import { findAccountDatabase, getAccountDatabase } from './account-database'
import { EdgeSqlDriver } from './db-driver'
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
 */

export const txMetaMirrorConfig = {
  /** Files read and written per transaction. */
  chunkSize: 50,
  /** Test hook: runs before each chunk; throwing stops the mirror there. */
  beforeChunk: undefined as ((index: number) => void) | undefined
}

/** How far a wallet's rows have followed its repo during one login. */
interface MirrorProgress {
  /** True once the rows match some version of the repo in full. */
  mirrored: boolean
  /** True once a synced file did not reach its row. */
  missed: boolean
  /** The newest repo version whose changes have been copied. */
  hash?: string
  /** The repo version the wallet row holds, once it is known. */
  storedHash?: string | null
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
 * The hash goes into the wallet row only while the rows match the repo in
 * full. A file that was missed leaves an older hash there, and so does a
 * logout between a sync and its copy, so the next login copies everything.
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

/** Copies every file, unless the rows already match `hash`. */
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

  // A wallet with no row yet has never been mirrored either:
  const rows = await driver.query<{ meta_hash: string | null }>(
    'SELECT meta_hash FROM wallet WHERE wallet_id = ?',
    [walletId]
  )
  const progress = getMirrorProgress(driver, walletId)
  progress.storedHash = rows[0]?.meta_hash
  if (
    progress.storedHash !== hash &&
    !(await copyFiles(input, reportMetadata))
  ) {
    return
  }

  // Syncs that finished in the meantime have been copied too:
  if (progress.missed) return
  progress.mirrored = true
  await storeHash(input, driver, progress.hash ?? hash)
}

/** Returns true if every file reached its row. */
async function copyFiles(
  input: CurrencyWalletInput,
  reportMetadata: (txids: string[]) => void
): Promise<boolean> {
  const { walletId } = input.props
  const database = getAccountDatabase(input, input.props.walletState.accountId)

  const txidHashes = Object.keys(input.props.walletState.fileNames)
  const { chunkSize } = txMetaMirrorConfig
  let index = 0
  const fileErrors: string[] = []
  for (let start = 0; start < txidHashes.length; start += chunkSize) {
    txMetaMirrorConfig.beforeChunk?.(index++)
    const chunk = txidHashes.slice(start, start + chunkSize)

    // In the queue, or an edit or a sync saved between the read and the write
    // would have its row replaced by the file from before it:
    await queueMetadataChange(input, async () => {
      const files = await loadTxFiles(input, chunk)
      const writes = Object.keys(files).map(txidHash => ({
        txid: files[txidHash].txid,
        file: files[txidHash]
      }))
      for (const txidHash of chunk) {
        if (files[txidHash] != null) continue
        const fileError = await findTxFileError(input, txidHash)
        if (fileError != null) fileErrors.push(fileError)
      }
      if (writes.length === 0) return
      await saveSyncedTxMetas(
        database.driver,
        walletId,
        legacyAssetKeys(input),
        writes
      )

      // A reader that streamed these with no metadata learns they have some:
      database.changed(writes.map(write => ({ walletId, txid: write.txid })))
      reportMetadata(writes.map(write => write.txid))
    })
  }
  logTxFileErrors(input, fileErrors)
  return fileErrors.length === 0
}
