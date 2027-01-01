import { abs, lt } from 'biggystring'
import { bridgifyObject } from 'yaob'

import { InternalWalletStream } from '../../../client-side'
import { fromEdgeTx } from '../../../types/tx-convert'
import {
  EdgeStreamTransactionOptions,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTx
} from '../../../types/types'
import { EdgeSqlDriver } from '../../db/db-driver'
import { MAX_LIMIT, queryTxPage, streamTxPages } from '../../db/tx-query'
import {
  determineConfirmations,
  shouldCoreDetermineConfirmations
} from './currency-wallet-callbacks'
import { CurrencyWalletInput } from './currency-wallet-pixie'
import { mergeMetadata } from './metadata'

/**
 * Reading a wallet's transactions out of the database.
 *
 * The path this replaces walked every txid the engine had ever reported,
 * opened a metadata file per transaction, and filtered in JavaScript -- so
 * the cost of the first page grew with the size of the wallet rather than
 * with the size of the page. Here the predicates are the query's, the order
 * is an index's, and the page is a page.
 *
 * Both halves of a transaction come back from one read; see `tx-meta-merge`.
 */

/**
 * What a wallet's readers were given while its metadata files were still
 * being copied, and so may have to be told again with its metadata.
 */
interface EarlyReads {
  /** Reads under way, whose transactions are not in `txids` yet. */
  pending: Set<Promise<unknown>>
  /** Someone searched, and any name that arrives can change what that finds. */
  searched: boolean
  txids: Set<string>
}

/** Per connection, and then per wallet. `null` once the copy is over. */
const earlyReads = new WeakMap<EdgeSqlDriver, Map<string, EarlyReads | null>>()

function getEarlyReads(
  driver: EdgeSqlDriver,
  walletId: string
): EarlyReads | null {
  const wallets = earlyReads.get(driver) ?? new Map<string, EarlyReads | null>()
  earlyReads.set(driver, wallets)
  let out = wallets.get(walletId)
  if (out === undefined) {
    out = { pending: new Set(), searched: false, txids: new Set() }
    wallets.set(walletId, out)
  }
  return out
}

/** Runs a read that ends by noting what it hands out. */
async function trackRead<T>(
  driver: EdgeSqlDriver,
  walletId: string,
  read: () => Promise<T>
): Promise<T> {
  const early = getEarlyReads(driver, walletId)
  const out = read()
  early?.pending.add(out)
  try {
    return await out
  } finally {
    early?.pending.delete(out)
  }
}

/**
 * Picks the transactions a reader may hold without the metadata that was just
 * written for them. Everyone else finds it when they read.
 */
export async function findEarlyReads(
  driver: EdgeSqlDriver,
  walletId: string,
  txids: string[]
): Promise<string[]> {
  const early = getEarlyReads(driver, walletId)
  if (early == null) return txids

  // One of these can have read its rows before the write, and not have said
  // which they were:
  await Promise.all([...early.pending].map(read => read.catch(() => {})))
  return early.searched ? txids : txids.filter(txid => early.txids.has(txid))
}

/** Forgets the reads, once every metadata file has been copied. */
export function stopEarlyReads(driver: EdgeSqlDriver, walletId: string): void {
  getEarlyReads(driver, walletId)
  earlyReads.get(driver)?.set(walletId, null)
}

/** The database is the whole state, so there is nothing to load first. */
export function streamTxsFromDatabase(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  opts: EdgeStreamTransactionOptions & { currencyCode: string }
): InternalWalletStream {
  const {
    afterDate,
    batchSize = 10,
    beforeDate,
    currencyCode,
    firstBatchSize = batchSize,
    searchString,
    spamThreshold = '0',
    tokenId = null
  } = opts

  const { walletId } = input.props
  if (searchString != null && searchString !== '') {
    const early = getEarlyReads(driver, walletId)
    if (early != null) early.searched = true
  }

  let after: string | undefined
  let exhausted = false
  let isFirst = true

  /** Reads the next `limit` rows, without the ones the caller hides. */
  async function readPage(
    limit: number
  ): Promise<{ cursor?: string; shown: EdgeTransaction[] }> {
    const { cursor, transactions } = await queryTxPage(driver, {
      // Scoped from the wallet this stream belongs to, never from opts:
      walletIds: [walletId],
      tokenIds: [tokenId],
      afterDate,
      beforeDate,
      // A token transfer pays its fee in the chain's own asset, which does
      // not make it one of that asset's transactions. Those rows have no
      // amount, so any bound at all leaves them out:
      minNativeAmount: '0',
      searchString,
      limit,
      after
    })

    const shown: EdgeTransaction[] = []
    for (const tx of transactions) {
      const edgeTx = toEdgeTransaction(input, driver, tx, tokenId, currencyCode)
      if (!isSpam(edgeTx, spamThreshold)) shown.push(edgeTx)
    }
    return { cursor, shown }
  }

  return bridgifyObject({
    async next() {
      const wanted = isFirst ? firstBatchSize : batchSize
      isFirst = false

      const out: EdgeTransaction[] = []
      while (!exhausted && out.length < wanted) {
        // Full pages get past a long run of hidden rows quickly. One that
        // shows more than still fits is read again at a size that cannot:
        const room = wanted - out.length
        let page = await trackRead(driver, walletId, () => readPage(wanted))
        if (page.shown.length > room) {
          page = await trackRead(driver, walletId, () => readPage(room))
        }

        out.push(...page.shown)
        after = page.cursor
        if (after == null) exhausted = true
      }

      return { done: out.length === 0, value: out }
    }
  })
}

/** How many transactions this wallet holds for one asset. */
export async function countTxsInDatabase(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  tokenId: EdgeTokenId
): Promise<number> {
  // Without the rows that only hold a fee, which the stream leaves out too:
  const [row] = await driver.query<{ count: number }>(
    `SELECT count(*) AS count
       FROM tx_asset_idx
      WHERE wallet_id = ? AND token_id = ?
        AND has_chain = 1 AND native_amount_key IS NOT NULL`,
    [input.props.walletId, tokenId ?? '']
  )
  return row?.count ?? 0
}

/** The assets of these transactions that a wallet's lists can show. */
export async function findShownAssets(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  txids: string[]
): Promise<Array<{ txid: string; tokenId: EdgeTokenId }>> {
  const out: Array<{ txid: string; tokenId: EdgeTokenId }> = []
  for (let start = 0; start < txids.length; start += MAX_LIMIT) {
    const chunk = txids.slice(start, start + MAX_LIMIT)
    const rows = await driver.query<{ txid: string; token_id: string }>(
      `SELECT txid, token_id
         FROM tx_asset_idx
        WHERE wallet_id = ? AND txid IN (${chunk.map(() => '?').join(', ')})
          AND has_chain = 1 AND native_amount_key IS NOT NULL`,
      [input.props.walletId, ...chunk]
    )
    for (const { txid, token_id: tokenKey } of rows) {
      out.push({ txid, tokenId: tokenKey === '' ? null : tokenKey })
    }
  }
  return out
}

/** A confirmation a reader holds, which a later height can make wrong. */
interface ShownConfirmation {
  blockHeight: number
  confirmations: EdgeTransaction['confirmations']
  key: TxEventKey
}

/**
 * What each wallet's readers were last told about transactions that are in a
 * block but not confirmed, per connection.
 *
 * Every read works confirmations out from the wallet's height, so a new
 * height makes the answers already given wrong. These are the ones to correct,
 * whether the transaction came from the engine or was only ever in the
 * database.
 */
const shownConfirmations = new WeakMap<
  EdgeSqlDriver,
  Map<string, Map<string, ShownConfirmation>>
>()

function shownForWallet(
  driver: EdgeSqlDriver,
  walletId: string
): Map<string, ShownConfirmation> {
  const wallets =
    shownConfirmations.get(driver) ??
    new Map<string, Map<string, ShownConfirmation>>()
  shownConfirmations.set(driver, wallets)
  const shown = wallets.get(walletId) ?? new Map<string, ShownConfirmation>()
  wallets.set(walletId, shown)
  return shown
}

function shownKey(txid: string, tokenId: EdgeTokenId): string {
  return `${txid} ${tokenId ?? ''}`
}

/** The transactions whose confirmations a new height changes. */
export function findStaleConfirmations(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  height: number
): TxEventKey[] {
  const { walletId, walletState } = input.props
  const { requiredConfirmations } = walletState.currencyInfo
  const out: TxEventKey[] = []
  for (const shown of shownForWallet(driver, walletId).values()) {
    const { blockHeight, confirmations, key } = shown
    if (
      determineConfirmations({ blockHeight }, height, requiredConfirmations) !==
      confirmations
    ) {
      out.push(key)
    }
  }
  return out
}

/**
 * True if a reader already holds the confirmations this transaction has at the
 * wallet's height. A later height makes them stale, and announces them then.
 */
export function isConfirmationShown(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  txid: string,
  tokenId: EdgeTokenId
): boolean {
  const { walletId, walletState } = input.props
  const shown = shownForWallet(driver, walletId).get(shownKey(txid, tokenId))
  if (shown == null) return false
  const { requiredConfirmations } = walletState.currencyInfo
  return (
    determineConfirmations(shown, walletState.height, requiredConfirmations) ===
    shown.confirmations
  )
}

/**
 * One asset's view of a stored transaction, as a reader still expects it.
 *
 * `confirmations` is worked out here rather than stored, because it follows
 * from this transaction's height and the wallet's -- storing it would stale
 * every transaction in the wallet each time a block arrived. The engine's
 * final verdicts travel in `chainStatus`, and `fromEdgeTx` has already put
 * those back. An answer a later height can change is remembered, so the
 * reader can be told when it does.
 */
function toEdgeTransaction(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  tx: EdgeTx,
  tokenId: EdgeTokenId,
  currencyCode: string,
  height: number = input.props.walletState.height
): EdgeTransaction {
  const { walletId } = input.props
  const { currencyInfo, txs } = input.props.walletState

  const out = fromEdgeTx(tx, tokenId, currencyCode)

  // Apart from the explorer path, the engine's own details are never stored,
  // so only a transaction it has reported during this login has them:
  const { otherParams } = txs[tx.txid] ?? {}
  if (otherParams != null) {
    out.otherParams = { ...out.otherParams, ...otherParams }
  }

  const { txid } = tx
  getEarlyReads(driver, walletId)?.txids.add(txid)
  const shown = shownForWallet(driver, walletId)
  shown.delete(shownKey(txid, tokenId))
  if (shouldCoreDetermineConfirmations(out.confirmations)) {
    const { blockHeight } = out
    const confirmations = determineConfirmations(
      out,
      height,
      currencyInfo.requiredConfirmations
    )
    out.confirmations = confirmations
    if (blockHeight > 0 && confirmations !== 'confirmed') {
      shown.set(shownKey(txid, tokenId), {
        blockHeight,
        confirmations,
        key: { txid, tokenId, currencyCode, isNew: false }
      })
    }
  }

  // Readers have always been handed metadata in one shape -- every fiat
  // amount in a map, a token's own fields over its chain asset's -- and a
  // transaction with no metadata at all is the ordinary case:
  const parent = tokenId == null ? {} : tx.tokenData.get(null)?.metadata ?? {}
  out.metadata = mergeMetadata(parent, out.metadata ?? {})

  return out
}

/** One asset of one transaction an event is about. */
export interface TxEventKey {
  txid: string
  tokenId: EdgeTokenId
  currencyCode: string
  isNew: boolean
}

/**
 * The transactions an event is about, as a query would return them.
 *
 * Read back rather than built from what the engine handed over, so an event
 * carries the user's metadata the same way a page of the transaction list
 * does -- a reader that overlays a changed transaction on its list would
 * otherwise blank the name it already showed.
 *
 * Every page is followed to its end, in chunks of txids that fit one page's
 * bound parameters: a batch is whatever the engine accumulated, and an
 * initial sync or a height change reports thousands.
 */
export async function readTxEvents(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  keys: TxEventKey[],
  height?: number
): Promise<{ created: EdgeTransaction[]; changed: EdgeTransaction[] }> {
  return await trackRead(driver, input.props.walletId, () =>
    readEvents(input, driver, keys, height)
  )
}

async function readEvents(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  keys: TxEventKey[],
  height?: number
): Promise<{ created: EdgeTransaction[]; changed: EdgeTransaction[] }> {
  const { walletId } = input.props
  const stored = new Map<string, EdgeTx>()
  const txids = [...new Set(keys.map(key => key.txid))]
  for (let start = 0; start < txids.length; start += MAX_LIMIT) {
    const pages = streamTxPages(driver, {
      walletIds: [walletId],
      txids: txids.slice(start, start + MAX_LIMIT),
      limit: MAX_LIMIT
    })
    for await (const page of pages) {
      for (const tx of page) stored.set(tx.txid, tx)
    }
  }

  const created: EdgeTransaction[] = []
  const changed: EdgeTransaction[] = []
  for (const key of keys) {
    const tx = stored.get(key.txid)
    if (tx == null) {
      shownForWallet(driver, walletId).delete(shownKey(key.txid, key.tokenId))
      continue
    }
    const edgeTx = toEdgeTransaction(
      input,
      driver,
      tx,
      key.tokenId,
      key.currencyCode,
      height
    )
    if (key.isNew) created.push(edgeTx)
    else changed.push(edgeTx)
  }
  return { created, changed }
}

/**
 * Transactions too small to be anything but noise.
 *
 * A dust payment from a stranger is spam; the same amount in a transaction
 * this wallet sent, or one carrying an action, is not -- so the test is about
 * what is known about the transaction, not only about its size.
 */
function isSpam(tx: EdgeTransaction, spamThreshold: string): boolean {
  const isKnown =
    tx.isSend ||
    tx.assetAction != null ||
    tx.chainAction != null ||
    tx.chainAssetAction != null ||
    tx.savedAction != null
  return !isKnown && lt(abs(tx.nativeAmount), spamThreshold)
}
