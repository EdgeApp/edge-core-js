import { EdgeTx } from '../../types/types'
import { EdgeSqlDriver, EdgeSqlStatement } from './db-driver'
import { wasEdgeTx } from './tx-cleaners'

/**
 * Writing transactions.
 *
 * One transaction reaches the core **once per asset it touches**, each time
 * reporting only that asset's amount. A swap on an EVM chain arrives twice:
 * once as the token moving, once as the chain asset paying the fee. Neither
 * report is wrong and neither is complete.
 *
 * So writes merge rather than replace. The per-asset maps merge one asset at
 * a time -- the second asset's amount lands beside the first instead of on
 * top of it -- which is what makes the keyed shape of `EdgeTx` a storage
 * requirement rather than a matter of taste. Within one asset's `tokenData`,
 * the metadata and each action merge separately, since a report can carry one
 * without the others. Every other field is replaced whole by the latest report
 * that carries it, and a field a report leaves out keeps what was stored,
 * whether that is a field of the transaction or of an asset. The exception is
 * `chainStatus`: a report without one says the heights decide, so it takes
 * back an earlier verdict, such as when a reorganization returns a confirmed
 * transaction to the mempool.
 *
 * The merge sets each value by path rather than patching the document,
 * because a patch in the RFC 7386 sense reads `null` as "delete this key":
 * a second report of a swap would silently drop `tokenId: null` -- which
 * means the chain's own asset -- from inside its action, and the stored
 * transaction would then fail its own cleaner.
 */

/** The maps keyed by asset, which merge an asset at a time. */
const assetMaps = ['nativeAmounts', 'networkFees', 'tokenData']

/**
 * How many path-and-value pairs go into one `jsonb_set` call, which keeps
 * each call inside SQLite's limit on function arguments whatever the number
 * of assets.
 */
const PAIRS_PER_CALL = 40

interface MergeExpression {
  sql: string
  params: string[]
}

/** Every path a document sets, one asset at a time where fields are keyed so. */
function mergePairs(doc: { [key: string]: unknown }): Array<[string, unknown]> {
  const pairs: Array<[string, unknown]> = []
  for (const key of Object.keys(doc)) {
    const value = doc[key]
    // The cleaner lists every optional field, so one a report leaves out is
    // here as `undefined`. Setting it would erase what was stored:
    if (value === undefined) continue
    if (assetMaps.includes(key) && value != null && typeof value === 'object') {
      const map = value as { [tokenId: string]: unknown }
      for (const tokenId of Object.keys(map)) {
        const path = `$.${key}.${JSON.stringify(tokenId)}`
        const entry = map[tokenId]
        if (key !== 'tokenData' || entry == null) {
          pairs.push([path, entry])
          continue
        }
        // `jsonb_set` creates the asset's entry when there is none yet:
        const fields = entry as { [field: string]: unknown }
        for (const field of Object.keys(fields)) {
          if (fields[field] === undefined) continue
          pairs.push([`${path}.${field}`, fields[field]])
        }
      }
    } else {
      pairs.push([`$.${key}`, value])
    }
  }
  return pairs
}

/** The SQL that sets each path in a stored document. */
function setExpression(pairs: Array<[string, unknown]>): MergeExpression {
  let sql = 'doc'
  const params: string[] = []
  for (let i = 0; i < pairs.length; i += PAIRS_PER_CALL) {
    const chunk = pairs.slice(i, i + PAIRS_PER_CALL)
    sql = `jsonb_set(${sql}, ${chunk.map(() => '?, jsonb(?)').join(', ')})`
    for (const [path, value] of chunk) params.push(path, JSON.stringify(value))
  }
  return { sql, params }
}

/**
 * The SQL that merges a partial update into one stored document.
 *
 * The same merge a full report gets, except that a field that is `null` is
 * removed, which is how a caller clears one. A `null` any deeper is a value,
 * and is stored.
 */
export function patchExpression(patch: {
  [key: string]: unknown
}): MergeExpression {
  const fields: { [key: string]: unknown } = {}
  const removed: string[] = []
  for (const key of Object.keys(patch)) {
    if (patch[key] === null) removed.push(`$.${key}`)
    else if (patch[key] !== undefined) fields[key] = patch[key]
  }

  const { sql, params } = setExpression(mergePairs(fields))
  if (removed.length === 0) return { sql, params }
  return {
    sql: `jsonb_remove(${sql}, ${removed.map(() => '?').join(', ')})`,
    params: [...params, ...removed]
  }
}

/** The statements one `EdgeTx` contributes, for callers composing a batch. */
export function saveTxStatements(txs: EdgeTx[]): EdgeSqlStatement[] {
  return txs.map(tx => {
    const doc = wasEdgeTx(tx) as { [key: string]: unknown }
    const merge = setExpression(mergePairs(doc))
    const mergeSql =
      tx.chainStatus == null
        ? `jsonb_remove(${merge.sql}, '$.chainStatus')`
        : merge.sql
    return {
      sql: `INSERT INTO tx_chain (wallet_id, txid, doc)
            VALUES (?, ?, jsonb(?))
            ON CONFLICT (wallet_id, txid)
            DO UPDATE SET doc = ${mergeSql}`,
      params: [tx.walletId, tx.txid, JSON.stringify(doc), ...merge.params]
    }
  })
}

/**
 * Writes transactions, merging each into whatever is already stored.
 *
 * One batch, so a report covering several transactions either lands whole or
 * not at all -- and so the index triggers fire once per transaction inside a
 * single commit rather than once per statement across many.
 */
export async function saveTxs(
  driver: EdgeSqlDriver,
  txs: EdgeTx[]
): Promise<void> {
  if (txs.length === 0) return
  await driver.batch(saveTxStatements(txs))
}
