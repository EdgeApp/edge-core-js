import {
  asArray,
  asBoolean,
  asObject,
  asOptional,
  asString,
  uncleaner
} from 'cleaners'
import { base64 } from 'rfc4648'

import { sha256 } from '../../util/crypto/hashes'
import { utf8 } from '../../util/encoding'
import {
  asTransactionFile,
  TransactionFile
} from '../currency/wallet/currency-wallet-cleaners'
import { EdgeSqlDriver, EdgeSqlStatement } from '../db/db-driver'
import { settingStatement } from './db-schema'

/**
 * Mirroring the sync-repo metadata into `tx_meta`.
 *
 * The sync repo stays authoritative: these rows are a cache of the encrypted
 * `transaction/*.json` files, which is what makes them rebuildable in seconds
 * rather than by a network resync.
 *
 * What the mirror buys is that metadata becomes *queryable*. A file per
 * transaction cannot answer "every transaction the user labelled Groceries"
 * without opening all of them, and the index triggers need the metadata
 * anyway to know an asset was annotated.
 */

const wasTransactionFile = uncleaner(asTransactionFile)

/**
 * The asset each currency code stands for, as a `tokens` key: a token id, or
 * an empty string for the chain's own asset.
 */
export interface LegacyAssetKeys {
  [currencyCode: string]: string
}

/** What a `tx_meta` document holds, beyond the file itself. */
export interface TxMetaExtras {
  /**
   * True when this row is ahead of the file on disk.
   *
   * Today that only happens when writing the file failed, and the flusher
   * retries. When the read path swaps over and the database is written first,
   * this becomes the ordinary state of a fresh edit rather than the error one.
   */
  fileDirty: boolean

  /**
   * What a dirty row changed. The rest of its document is a copy of the file
   * as it was then, which another device may have changed since. Left out when
   * the whole document is new. An empty list means that every edit is saved,
   * and the row only waits for its other parts to be merged into the file.
   */
  edits?: TxMetaEdits
}

/** The parts of a metadata file that an edit touched. */
export type TxMetaEdits = ReturnType<typeof asTxMetaEdits>
export const asTxMetaEdits = asObject({
  /**
   * The edited fields of each asset, by `tokens` key. A field is a name from
   * `EdgeMetadata`, `exchangeAmount.` and a fiat code, or `assetAction`.
   */
  tokens: asObject(asArray(asString)),
  savedAction: asBoolean
})

/** What a row changed, or no list when that is everything. */
export const asEditsHolder = asObject({ edits: asOptional(asTxMetaEdits) })

/**
 * Reads what a dirty row changed, or `undefined` when that is everything.
 *
 * Throws for a list it cannot read. Taking that for a row with no list would
 * lay the whole document over what other devices have synced since.
 */
export function readTxMetaEdits(doc: unknown): TxMetaEdits | undefined {
  return asEditsHolder(doc).edits
}

/**
 * The document for one transaction's metadata.
 *
 * Legacy Airbitz files keep their metadata under `currencies`, keyed by
 * currency code; modern ones use `tokens`, keyed by `tokenId`. The index
 * triggers read `tokens` only, so the conversion happens once, here, rather
 * than in every query that would otherwise have to know about both.
 */
export function toTxMetaDoc(
  file: TransactionFile,
  assetKeys: LegacyAssetKeys,
  extras: TxMetaExtras
): string {
  const raw: any = wasTransactionFile(file)

  const tokens = { ...raw.tokens }
  for (const [currencyCode, asset] of Object.entries(raw.currencies ?? {})) {
    // A code nothing in the wallet uses has no asset to file it under:
    const key = assetKeys[currencyCode]
    if (key == null || tokens[key] != null) continue
    tokens[key] = asset
  }

  return JSON.stringify({
    ...raw,
    tokens,
    edits: extras.edits,
    fileDirty: extras.fileDirty ? 1 : 0
  })
}

export interface TxMetaWrite {
  txid: string
  file: TransactionFile
}

/**
 * What a write does to a row that is already there.
 *
 * - `replace` is the ordinary write: a metadata file is written whole by
 *   whoever last edited it, so it is a complete statement rather than one
 *   asset's contribution, and merging would make a deleted note
 *   un-deletable.
 * - `replaceClean` is a file arriving by sync. It is newer than the row --
 *   unless the row is dirty, because a dirty row is a local edit that never
 *   reached any file, so no file can be newer than it.
 */
export type TxMetaConflict = 'replace' | 'replaceClean'

const conflictClauses: { [mode in TxMetaConflict]: string } = {
  replace: 'DO UPDATE SET doc = excluded.doc',
  replaceClean: 'DO UPDATE SET doc = excluded.doc WHERE tx_meta.file_dirty = 0'
}

/** The statements that write metadata rows. */
export function txMetaStatements(
  walletId: string,
  assetKeys: LegacyAssetKeys,
  writes: TxMetaWrite[],
  opts: { conflict: TxMetaConflict; extras?: TxMetaExtras }
): EdgeSqlStatement[] {
  const { extras = { fileDirty: false } } = opts
  const conflict = conflictClauses[opts.conflict]
  return writes.map(({ txid, file }) => ({
    sql: `INSERT INTO tx_meta (wallet_id, txid, doc)
          VALUES (?, ?, jsonb(?))
          ON CONFLICT (wallet_id, txid) ${conflict}`,
    params: [walletId, txid, toTxMetaDoc(file, assetKeys, extras)]
  }))
}

/** Writes metadata rows, replacing whatever was there. */
export async function saveTxMetas(
  driver: EdgeSqlDriver,
  walletId: string,
  assetKeys: LegacyAssetKeys,
  writes: TxMetaWrite[],
  extras: TxMetaExtras = { fileDirty: false }
): Promise<void> {
  if (writes.length === 0) return
  await driver.batch(
    txMetaStatements(walletId, assetKeys, writes, {
      conflict: 'replace',
      extras
    })
  )
}

/**
 * Writes the rows for files a sync brought in, leaving any row whose own
 * edit has not reached a file yet.
 */
export async function saveSyncedTxMetas(
  driver: EdgeSqlDriver,
  walletId: string,
  assetKeys: LegacyAssetKeys,
  writes: TxMetaWrite[]
): Promise<void> {
  if (writes.length === 0) return
  await driver.batch(
    txMetaStatements(walletId, assetKeys, writes, {
      conflict: 'replaceClean'
    })
  )
}

/** Identifies a set of asset keys, whatever order they are in. */
function hashAssetKeys(assetKeys: LegacyAssetKeys): string {
  const entries = Object.keys(assetKeys)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(currencyCode => [currencyCode, assetKeys[currencyCode]])
  return base64.stringify(sha256(utf8.parse(JSON.stringify(entries))))
}

/**
 * Files legacy metadata under tokens that were unknown when it was copied.
 *
 * The document keeps the file's `currencies`, so no file is read. Returns the
 * transactions it changed.
 *
 * Every row is written under the assets known at the time, so there is only
 * something to file when those change. The database remembers the last ones it
 * filed under, which saves reading a wallet's whole metadata at every login.
 */
export async function fileLegacyAssets(
  driver: EdgeSqlDriver,
  walletId: string,
  assetKeys: LegacyAssetKeys
): Promise<string[]> {
  const settingKey = `filedAssets:${walletId}`
  const assetsHash = hashAssetKeys(assetKeys)
  const [filed] = await driver.query<{ value: string }>(
    'SELECT value FROM setting WHERE key = ?',
    [settingKey]
  )
  if (filed?.value === assetsHash) return []

  // A lookup by key, since a wallet can have thousands of these and its plugin
  // hundreds of tokens:
  const rows = await driver.query<{
    txid: string
    currency_code: string
    asset_key: string
  }>(
    `WITH asset AS (
       SELECT tx_meta.txid AS txid, tx_meta.doc AS doc,
              entry.key AS currency_code,
              ? ->> ('$.' || json_quote(entry.key)) AS asset_key
         FROM tx_meta
         JOIN json_each(tx_meta.doc, '$.currencies') entry
        WHERE tx_meta.wallet_id = ?
     )
     SELECT txid, currency_code, asset_key
       FROM asset
      WHERE asset_key IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM json_each(asset.doc, '$.tokens') filed
           WHERE filed.key = asset_key
        )`,
    [JSON.stringify(assetKeys), walletId]
  )
  await driver.batch([
    ...rows.map(row => ({
      sql: `UPDATE tx_meta SET doc = jsonb_insert(doc, ?, doc -> ?)
             WHERE wallet_id = ? AND txid = ?`,
      params: [
        `$.tokens.${JSON.stringify(row.asset_key)}`,
        `$.currencies.${JSON.stringify(row.currency_code)}`,
        walletId,
        row.txid
      ]
    })),
    settingStatement(settingKey, assetsHash)
  ])
  return rows.map(row => row.txid)
}

/**
 * The transactions whose metadata never reached the sync repo.
 *
 * Returned as documents rather than files because the caller re-reads them
 * through the file cleaner anyway, and this layer should not own that shape.
 */
export async function readDirtyTxMeta(
  driver: EdgeSqlDriver,
  walletId: string,
  /** Only look at this transaction. */
  txid?: string
): Promise<Array<{ txid: string; doc: unknown }>> {
  const rows = await driver.query<{ txid: string; doc: string }>(
    `SELECT txid, json(doc) AS doc FROM tx_meta
      WHERE wallet_id = ? AND file_dirty = 1
        ${txid == null ? '' : 'AND txid = ?'}`,
    txid == null ? [walletId] : [walletId, txid]
  )
  return rows.map(row => ({ txid: row.txid, doc: JSON.parse(row.doc) }))
}

/** The document of one transaction's metadata row, if it has one. */
export async function readTxMetaDoc(
  driver: EdgeSqlDriver,
  walletId: string,
  txid: string
): Promise<unknown> {
  const [row] = await driver.query<{ doc: string }>(
    'SELECT json(doc) AS doc FROM tx_meta WHERE wallet_id = ? AND txid = ?',
    [walletId, txid]
  )
  return row == null ? undefined : JSON.parse(row.doc)
}
