import { EdgeTx } from '../../types/types'
import { EdgeSqlDriver, EdgeSqlStatement } from './db-driver'
import { mergeDocuments } from './db-schema'
import { asEdgeTxText } from './tx-cleaners'
import { saveTxStatements } from './tx-writer'

/**
 * Setting a wallet's transactions aside during a resync.
 *
 * The rows go before the engine starts over, so that nothing the engine then
 * writes is deleted. An engine can also refuse, and an engine that only
 * reports what is new would never fill the wallet again, so the rows wait in
 * `tx_aside` until it has answered. That table is on disk because the app can
 * be killed in between, and an engine's own record of how far it has synced
 * survives that. Plugin statements cannot reach it.
 */

/** How many rows one batch merges at login, which bounds its memory. */
const MERGE_BATCH = 200

/**
 * Moves a wallet's rows out of `tx_chain`.
 *
 * Rows that an earlier resync could not put back are still there. The ones
 * written since may cover only some of their assets, so the two are merged.
 */
export function moveTxsAside(walletId: string): EdgeSqlStatement[] {
  return [
    {
      sql: `INSERT INTO tx_aside (wallet_id, txid, doc)
            SELECT wallet_id, txid, doc FROM tx_chain WHERE wallet_id = ?
            ON CONFLICT (wallet_id, txid)
            DO UPDATE SET doc = ${mergeDocuments(
              'tx_aside.doc',
              'excluded.doc'
            )}`,
      params: [walletId]
    },
    {
      sql: 'DELETE FROM tx_chain WHERE wallet_id = ?',
      params: [walletId]
    }
  ]
}

/**
 * Puts the rows back, and merges the ones written since over them.
 *
 * A report covers one asset, so keeping only the newer row would lose what
 * the older one held for the others. The newer ones are read from the table
 * itself, since an engine also writes there without going through the queue.
 */
export function putTxsBackUnder(walletId: string): EdgeSqlStatement[] {
  return [
    {
      sql: `INSERT INTO tx_chain (wallet_id, txid, doc)
            SELECT wallet_id, txid, doc FROM tx_aside WHERE wallet_id = ?
            ON CONFLICT (wallet_id, txid)
            DO UPDATE SET doc = ${mergeDocuments(
              'excluded.doc',
              'tx_chain.doc'
            )}`,
      params: [walletId]
    },
    ...dropTxsAside(walletId)
  ]
}

/**
 * Merges some of the rows written since over the ones set aside.
 *
 * Returns false once there are none left to merge.
 */
async function mergeTxsAside(
  driver: EdgeSqlDriver,
  walletId: string
): Promise<boolean> {
  const rows = await driver.query<{ txid: string; doc: string }>(
    `SELECT a.txid AS txid, json(c.doc) AS doc
       FROM tx_aside a
       JOIN tx_chain c ON c.wallet_id = a.wallet_id AND c.txid = a.txid
      WHERE a.wallet_id = ?
      LIMIT ${MERGE_BATCH}`,
    [walletId]
  )
  if (rows.length === 0) return false

  const landed: EdgeTx[] = []
  for (const row of rows) {
    try {
      landed.push(asEdgeTxText(row.doc))
    } catch (error: unknown) {
      // No reader can use this row either, so the older one replaces it.
    }
  }
  const txids = JSON.stringify(rows.map(row => row.txid))
  await driver.batch([
    {
      sql: `INSERT INTO tx_chain (wallet_id, txid, doc)
            SELECT wallet_id, txid, doc FROM tx_aside
             WHERE wallet_id = ? AND txid IN (SELECT value FROM json_each(?))
            ON CONFLICT (wallet_id, txid) DO UPDATE SET doc = excluded.doc`,
      params: [walletId, txids]
    },
    ...saveTxStatements(landed),
    {
      sql: `DELETE FROM tx_aside
             WHERE wallet_id = ? AND txid IN (SELECT value FROM json_each(?))`,
      params: [walletId, txids]
    }
  ])
  return true
}

/** Forgets the rows, once the engine has started over. */
export function dropTxsAside(walletId: string): EdgeSqlStatement[] {
  return [
    {
      sql: 'DELETE FROM tx_aside WHERE wallet_id = ?',
      params: [walletId]
    }
  ]
}

/**
 * Puts back what a resync left behind when the app stopped part-way.
 *
 * The engine may not have started over, and then it will not report these
 * again. If it had, it reports over them. Rows it already reported are merged,
 * since a report covers one asset.
 */
export async function restoreTxsAside(driver: EdgeSqlDriver): Promise<void> {
  const wallets = await driver.query<{ wallet_id: string }>(
    'SELECT DISTINCT wallet_id FROM tx_aside'
  )
  for (const { wallet_id: walletId } of wallets) {
    let merging = true
    while (merging) merging = await mergeTxsAside(driver, walletId)
    // What is left has no newer row to merge:
    await driver.batch(putTxsBackUnder(walletId))
  }
}
