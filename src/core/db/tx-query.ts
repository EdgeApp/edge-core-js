import { abs } from 'biggystring'
import {
  asEither,
  asJSON,
  asNumber,
  asObject,
  asString,
  asTuple,
  asValue
} from 'cleaners'
import { base64 } from 'rfc4648'

import {
  EdgeAccountTxPage,
  EdgeAccountTxQuery,
  EdgeAccountTxSummary,
  EdgeTx
} from '../../types/types'
import { asTokenIdMap } from '../../util/asMap'
import { utf8 } from '../../util/encoding'
import { EdgeSqlDriver, EdgeSqlValue } from './db-driver'
import { DEFAULT_FIAT_SQL } from './db-schema'
import { assertNoScan } from './query-plan'
import { asEdgeTxText } from './tx-cleaners'
import { mergeTxMeta } from './tx-meta-merge'

/**
 * The account-wide transaction query.
 *
 * Every query is answered from `tx_asset_idx`, whose grain is one row per
 * (wallet, transaction, asset). Callers want transactions, so the index rows
 * are grouped into transactions *before* the limit applies: `limit`, `offset`
 * and `cursor` all count transactions, and one that moved two assets can
 * neither come back twice nor be split across two pages.
 *
 * The same txid in two wallets is two transactions, because each wallet saw
 * its own amounts. That is why the wallet is part of the page order.
 */

const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 500

/** The columns a sort can name, and the index column each one reads. */
const SORT_COLUMNS = {
  date: 'effective_date',
  nativeAmount: 'native_amount_key',
  networkFee: 'network_fee_key',
  fiatAmount: 'fiat_amount',
  blockHeight: 'block_height'
} as const

/**
 * Every sort column but the date can be NULL, and SQLite puts NULL first
 * ascending and last descending -- so the same query would order unknowns
 * differently depending on the direction, silently.
 *
 * Rather than pick a side, a sort on one of these drops the unknowns. An
 * amount sort that lists transactions whose amount is not known is not
 * answering the question, and a fee-only asset row genuinely has no amount to
 * be ranked by. It also keeps the keyset cursor sound: a row-value comparison
 * against NULL yields NULL, so paging would stop dead at the boundary.
 */
const NULLABLE_SORTS = new Set([
  'native_amount_key',
  'network_fee_key',
  'fiat_amount',
  'block_height'
])

/**
 * The sorts whose value is the same on every index row of a transaction.
 *
 * Those can group in index order and stop at the limit. The others are per
 * asset, so a transaction ranks by whichever of its matching assets comes
 * first, which takes reading all of them.
 */
const TRANSACTION_SORTS = new Set(['effective_date', 'block_height'])

interface PageRow extends FiatColumns {
  wallet_id: string
  txid: string
  sort_key: number | string
  chain_doc: string | null
  meta_doc: string | null
}

const asFiatAmounts = asJSON(asTokenIdMap(asNumber))

interface WhereClause {
  sql: string
  params: EdgeSqlValue[]
}

/**
 * A position in a result set.
 *
 * Opaque to callers, and deliberately not an offset: an offset shifts under
 * inserts, so a transaction arriving mid-scroll would make the reader skip a
 * row or see one twice. This names the last row instead, so the next page
 * starts exactly after it however much has changed.
 *
 * It carries the sort that produced it, and a query whose sort does not match
 * is rejected rather than silently paged wrong.
 */
type Cursor = ReturnType<typeof asCursor>
const asCursor = asJSON(
  asObject({
    sort: asString,
    direction: asValue('asc', 'desc'),
    /** The last transaction's sort value, txid and wallet, in page order. */
    key: asTuple(asEither(asNumber, asString), asString, asString)
  })
)

function encodeCursor(cursor: Cursor): string {
  return base64.stringify(utf8.parse(JSON.stringify(cursor)))
}

function decodeCursor(text: string): Cursor {
  try {
    return asCursor(utf8.stringify(base64.parse(text)))
  } catch (error: unknown) {
    throw new TypeError('Invalid transaction query cursor')
  }
}

/** The same size, on the negative side of zero. */
function negate(amount: string): string {
  const size = abs(amount)
  return size === '0' ? size : `-${size}`
}

/** `EdgeTokenId` is `null` for the chain's own asset; SQL spells that `''`. */
function toTokenKey(tokenId: string | null): string {
  return tokenId == null ? '' : tokenId
}

/**
 * `alias` qualifies every column of `tx_asset_idx`, for a query that gives the
 * table one.
 */
function buildWhere(query: EdgeAccountTxQuery, alias = ''): WhereClause {
  const parts: string[] = []
  const params: EdgeSqlValue[] = []
  const at = (column: string): string => `${alias}${column}`

  const inList = (column: string, values: EdgeSqlValue[]): void => {
    if (values.length === 0) {
      // An empty scope matches nothing, which is not the same as no scope.
      parts.push('0')
      return
    }
    parts.push(`${column} IN (${values.map(() => '?').join(', ')})`)
    params.push(...values)
  }

  if (query.walletIds != null) inList(at('wallet_id'), query.walletIds)
  if (query.pluginIds != null) inList(at('plugin_id'), query.pluginIds)
  if (query.txids != null) inList(at('txid'), query.txids)
  if (query.tokenIds != null) {
    inList(at('token_id'), query.tokenIds.map(toTokenKey))
  }
  if (query.assets != null) {
    if (query.assets.length === 0) {
      parts.push('0')
    } else {
      parts.push(
        `(${query.assets
          .map(() => `(${at('plugin_id')} = ? AND ${at('token_id')} = ?)`)
          .join(' OR ')})`
      )
      for (const asset of query.assets) {
        params.push(asset.pluginId, toTokenKey(asset.tokenId))
      }
    }
  }

  if (query.direction != null) {
    parts.push(`${at('is_send')} = ?`)
    params.push(query.direction === 'send' ? 1 : 0)
  }
  if (query.afterDate != null) {
    parts.push(`${at('effective_date')} >= ?`)
    params.push(Math.ceil(query.afterDate.valueOf() / 1000))
  }
  if (query.beforeDate != null) {
    parts.push(`${at('effective_date')} < ?`)
    params.push(Math.ceil(query.beforeDate.valueOf() / 1000))
  }

  /*
   * Amounts compare by size, whichever way the money went. A send is stored
   * as a negative amount, so a signed comparison would answer "over 1.5 BTC"
   * with receives alone; `direction` is how a caller asks for one of them.
   *
   * They go through the sort key, using the same function that wrote the
   * column, so a bound and a stored value cannot be encoded differently.
   */
  const amountRange = (column: string, min?: string, max?: string): void => {
    if (min != null) {
      parts.push(
        `(${column} >= edge_native_amount_key(?)
          OR ${column} <= edge_native_amount_key(?))`
      )
      params.push(abs(min), negate(min))
    }
    if (max != null) {
      parts.push(
        `${column} BETWEEN edge_native_amount_key(?)
                       AND edge_native_amount_key(?)`
      )
      params.push(negate(max), abs(max))
    }
  }
  amountRange(
    at('native_amount_key'),
    query.minNativeAmount,
    query.maxNativeAmount
  )
  amountRange(at('network_fee_key'), query.minNetworkFee, query.maxNetworkFee)

  if (query.minFiatAmount != null) {
    parts.push(`abs(${at('fiat_amount')}) >= ?`)
    params.push(Math.abs(query.minFiatAmount))
  }
  if (query.maxFiatAmount != null) {
    parts.push(`abs(${at('fiat_amount')}) <= ?`)
    params.push(Math.abs(query.maxFiatAmount))
  }
  if (query.minBlockHeight != null) {
    parts.push(`${at('block_height')} >= ?`)
    params.push(query.minBlockHeight)
  }
  if (query.maxBlockHeight != null) {
    parts.push(`${at('block_height')} <= ?`)
    params.push(query.maxBlockHeight)
  }
  if (query.hasMetadata != null) {
    parts.push(`${at('has_metadata')} = ?`)
    params.push(query.hasMetadata ? 1 : 0)
  }

  if (query.searchString != null && query.searchString !== '') {
    const search = buildSearch(query.searchString)
    // The wallets again, since a search with no index to use reads every row it
    // is allowed to, and does not see the filters outside its subquery. One
    // that has an index is better off without another to choose from:
    const { walletIds = [] } = query
    const scope = search.scans ? walletIds : []
    const wallets =
      scope.length === 0
        ? ''
        : `wallet_id IN (${scope.map(() => '?').join(', ')}) AND `
    parts.push(
      `(${at('wallet_id')}, ${at('txid')}) IN (
         SELECT wallet_id, txid FROM tx_search_idx
          WHERE ${wallets}${search.sql}
       )`
    )
    params.push(...scope, ...search.params)
  }

  // A row with metadata but no chain data yet is an orphan: the user
  // annotated a transaction this device has not seen. Hidden by default,
  // because showing one looks like a transaction that lost its amounts.
  if (query.includeOrphans !== true) parts.push(`${at('has_chain')} = 1`)

  return {
    sql: parts.length === 0 ? '1' : parts.join(' AND '),
    params
  }
}

/** The trigram tokenizer cannot answer anything shorter than this. */
const TRIGRAM_LENGTH = 3

/** Quoted as an FTS5 string literal, so nothing in it reads as syntax. */
function quoteFts(text: string): string {
  return `"${text.replace(/"/g, '""')}"`
}

function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, '\\$&')}%`
}

/**
 * The digits of a search that could be an amount, or undefined.
 *
 * Amounts are stored as whole numbers of the smallest unit, so "1.50" can
 * only match one once its separators and leading zeros are gone.
 */
function amountDigits(search: string): string | undefined {
  if (!/^[\d.,]*\d[\d.,]*$/.test(search)) return
  return search.replace(/[.,]/g, '').replace(/^0+(?=[1-9])/, '')
}

interface SearchClause extends WhereClause {
  /** True when no index can answer it. */
  scans: boolean
}

/**
 * The rows of `tx_search_idx` matching a search string.
 *
 * The trigram tokenizer indexes three characters at a time, so it cannot
 * answer a query shorter than that at all. Those fall back to `LIKE` over
 * what the user reads: the name, notes and category, plus the amounts for a
 * number. Identifiers stay out of the short search, because one or two
 * characters match nearly every txid and address there is.
 */
function buildSearch(search: string): SearchClause {
  const digits = amountDigits(search)
  const parts: string[] = []
  const params: EdgeSqlValue[] = []

  const terms: string[] = []
  if (Array.from(search).length >= TRIGRAM_LENGTH) {
    terms.push(quoteFts(search))
  } else {
    for (const column of ['name', 'notes', 'category']) {
      parts.push(`${column} LIKE ? ESCAPE '\\'`)
      params.push(likePattern(search))
    }
  }

  if (digits != null) {
    if (digits.length < TRIGRAM_LENGTH && digits !== search) {
      // "0.05" and "1.5" say where the amount starts and ends, so they match
      // amounts with those digits and nothing after them but zeros. Matching
      // the digits anywhere would find almost every transaction:
      parts.push(
        `EXISTS (
           SELECT 1 FROM json_each(
             '["' || replace(amounts, ' ', '","') || '"]'
           ) amount
            WHERE rtrim(ltrim(amount.value, '-0'), '0') = rtrim(?, '0')
         )`
      )
      params.push(digits)
    } else if (digits.length >= TRIGRAM_LENGTH) {
      terms.push(`amounts : ${quoteFts(digits)}`)
    } else {
      parts.push(`amounts LIKE ? ESCAPE '\\'`)
      params.push(likePattern(digits))
    }
  }

  // Any part that is not a full-text match has to look at the text itself:
  const scans = parts.length > 0
  if (terms.length > 0) {
    parts.push(
      `rowid IN (
         SELECT rowid FROM tx_search_fts_idx WHERE tx_search_fts_idx MATCH ?
       )`
    )
    params.push(terms.join(' OR '))
  }
  return { sql: `(${parts.join(' OR ')})`, params, scans }
}

/**
 * What a scan is allowed over.
 *
 * `tx_search_idx` holds only a transaction's searchable text, so scanning it
 * is far cheaper than reading the documents, and it is what lets a one- or
 * two-character search work at all.
 *
 * `page` is the page itself, already cut to the limit.
 */
const SCANNABLE = new Set(['tx_search_idx', 'page'])

/** The queries each connection has already been cleared to run. */
const indexedQueries = new WeakMap<EdgeSqlDriver, Set<string>>()

/**
 * Refuses a page that would read the whole table.
 *
 * A page that walks an index and filters as it goes is allowed.
 *
 * The fix is never to loosen this: it is to add a column or a satellite table
 * for the dimension, and reindex.
 */
async function assertIndexed(
  driver: EdgeSqlDriver,
  sql: string,
  params: EdgeSqlValue[]
): Promise<void> {
  const cleared = indexedQueries.get(driver) ?? new Set<string>()
  indexedQueries.set(driver, cleared)
  await assertNoScan(driver, {
    cleared,
    isScan(detail) {
      // "SCAN t USING INDEX i" is an ordered walk of an index, which is what
      // an unfiltered page looks like. A bare "SCAN t" is the table itself,
      // and so is a walk of its primary key, which is in no order a page asks
      // for.
      const scan =
        /^SCAN (\w+)(?: USING (?:COVERING )?INDEX sqlite_autoindex_\w+)?$/.exec(
          detail
        )
      return scan != null && !SCANNABLE.has(scan[1])
    },
    makeError: detail =>
      new Error(
        `This transaction query cannot use an index: ${detail}. ` +
          'Narrow it with a wallet, asset or date, or add an index for the ' +
          'dimension it asks about.'
      ),
    params,
    sql
  })
}

interface BuiltPage {
  sql: string
  params: EdgeSqlValue[]
  direction: 'asc' | 'desc'
  limit: number
}

function buildPageQuery(query: EdgeAccountTxQuery): BuiltPage {
  const where = buildWhere(query, 'i.')
  const sortField = query.sort?.field ?? 'date'
  const direction = query.sort?.direction ?? 'desc'
  const sortColumn = `i.${SORT_COLUMNS[sortField]}`
  const limit = Math.max(1, Math.min(query.limit ?? DEFAULT_LIMIT, MAX_LIMIT))
  const order = direction === 'desc' ? 'DESC' : 'ASC'

  // SQLite has no statistics to tell it that walking the dates in order beats
  // grouping by wallet and sorting every row, so a page that nothing else
  // narrows names its index:
  const narrowed =
    query.walletIds != null ||
    query.txids != null ||
    query.tokenIds != null ||
    query.assets != null ||
    (query.searchString != null && query.searchString !== '')
  const indexHint =
    sortField === 'date' && !narrowed ? 'INDEXED BY tx_asset_date_idx' : ''

  const params = [...where.params]
  const sortable = NULLABLE_SORTS.has(SORT_COLUMNS[sortField])
    ? ` AND ${sortColumn} IS NOT NULL`
    : ''

  const perTransaction = TRANSACTION_SORTS.has(SORT_COLUMNS[sortField])
  const sortKey = perTransaction
    ? sortColumn
    : `${direction === 'desc' ? 'max' : 'min'}(${sortColumn})`

  let keyset = ''
  if (query.after != null) {
    const cursor = decodeCursor(query.after)
    if (cursor.sort !== sortField || cursor.direction !== direction) {
      throw new Error(
        'This cursor belongs to a different sort. Start the query again.'
      )
    }
    // A row-value comparison, which SQLite turns into a seek on the same
    // index the ORDER BY uses rather than a filter over the whole range.
    const operator = direction === 'desc' ? '<' : '>'
    keyset = `(${sortKey}, i.txid, i.wallet_id) ${operator} (?, ?, ?)`
    params.push(...cursor.key)
  }

  // An asset's amount is only comparable to the cursor once its transaction
  // is whole. Before that, the smaller half of a two-asset transaction would
  // pass on its own and bring the transaction back on a later page.
  const filter = perTransaction
    ? `${keyset === '' ? '' : ` AND ${keyset}`}
       GROUP BY ${sortColumn}, i.txid, i.wallet_id`
    : `GROUP BY i.wallet_id, i.txid
       ${keyset === '' ? '' : `HAVING ${keyset}`}`

  const sql = `
    SELECT
      page.wallet_id, page.txid, page.sort_key,
      ${fiatColumns('page')},
      json(c.doc) AS chain_doc,
      json(m.doc) AS meta_doc
    FROM (
      SELECT i.wallet_id, i.txid, ${sortKey} AS sort_key
        FROM tx_asset_idx i ${indexHint}
       WHERE ${where.sql}${sortable} ${filter}
       ORDER BY ${sortKey} ${order}, i.txid ${order}, i.wallet_id ${order}
       LIMIT ?${query.offset != null ? ' OFFSET ?' : ''}
    ) page
    LEFT JOIN tx_chain c
           ON c.wallet_id = page.wallet_id AND c.txid = page.txid
    LEFT JOIN tx_meta m
           ON m.wallet_id = page.wallet_id AND m.txid = page.txid
    ORDER BY page.sort_key ${order}, page.txid ${order}, page.wallet_id ${order}`

  params.push(limit)
  if (query.offset != null) params.push(query.offset)
  return { sql, params, direction, limit }
}

/** Where each connection reports the stored documents it cannot read. */
const badRowLogs = new WeakMap<EdgeSqlDriver, (message: string) => void>()

/** Sends a connection's unreadable transactions to a log, each one once. */
export function logUnreadableTxs(
  driver: EdgeSqlDriver,
  log: (message: string) => void
): void {
  const seen = new Set<string>()
  badRowLogs.set(driver, message => {
    if (seen.has(message)) return
    seen.add(message)
    log(message)
  })
}

/**
 * Builds the transactions a page returns, in the order it returned them.
 *
 * A document that does not parse costs its own transaction and not the page,
 * since a wallet has to list everything else it holds.
 */
function toTransactions(driver: EdgeSqlDriver, rows: PageRow[]): EdgeTx[] {
  const out: EdgeTx[] = []
  for (const row of rows) {
    // An orphan: the user's words about a transaction this device lacks.
    if (row.chain_doc == null) continue

    try {
      const tx = asEdgeTxText(row.chain_doc)
      // What the user wrote, which is stored apart and belongs on the way
      // out -- a reader wants one transaction, not two halves of one.
      addMetadata(driver, tx, row)
      addFiatAmounts(tx, row)
      out.push(tx)
    } catch (error: unknown) {
      badRowLogs.get(driver)?.(
        `Cannot read transaction ${row.txid} in wallet ${
          row.wallet_id
        }: ${String(error)}`
      )
    }
  }
  return out
}

/**
 * Lays the user's metadata over a transaction, if it can be read.
 *
 * A row that another version of the app wrote can stay until this one is
 * updated. The chain's half is good without it.
 */
function addMetadata(
  driver: EdgeSqlDriver,
  tx: EdgeTx,
  row: { txid: string; wallet_id: string; meta_doc: string | null }
): void {
  if (row.meta_doc == null) return
  try {
    mergeTxMeta(tx, row.meta_doc)
  } catch (error: unknown) {
    badRowLogs.get(driver)?.(
      `Cannot read the metadata of transaction ${row.txid} in wallet ${
        row.wallet_id
      }: ${String(error)}`
    )
  }
}

/** What `fiatColumns` selects. */
interface FiatColumns {
  /** `{ [tokenId]: amount }`, over every asset whose amount is known. */
  fiat_amounts: string
  iso_fiat: string | null
}

/** The columns `addFiatAmounts` reads, for the transaction `table` is on. */
const fiatColumns = (table: string): string =>
  `(SELECT json_group_object(fiat.token_id, fiat.fiat_amount)
      FROM tx_asset_idx fiat
     WHERE fiat.wallet_id = ${table}.wallet_id AND fiat.txid = ${table}.txid
       AND fiat.fiat_amount IS NOT NULL) AS fiat_amounts,
   ${DEFAULT_FIAT_SQL} AS iso_fiat`

/**
 * Attaches the fiat amounts, which live on the index rows rather than in the
 * document.
 *
 * An asset with no rate yet is left out entirely, which is what makes "not
 * yet known" distinguishable from zero.
 */
function addFiatAmounts(tx: EdgeTx, row: FiatColumns): void {
  const fiatAmounts = asFiatAmounts(row.fiat_amounts)
  if (fiatAmounts.size === 0 || row.iso_fiat == null) return
  tx.fiatAmounts = fiatAmounts
  tx.isoFiatCode = row.iso_fiat
}

async function readSummary(
  driver: EdgeSqlDriver,
  query: EdgeAccountTxQuery
): Promise<EdgeAccountTxSummary> {
  const where = buildWhere(query)
  const sql = `
    SELECT
      count(DISTINCT wallet_id || '|' || txid) AS count,
      min(effective_date) AS earliest,
      max(effective_date) AS latest
    FROM tx_asset_idx
    WHERE ${where.sql}`

  const rows = await driver.query<{
    count: number
    earliest: number | null
    latest: number | null
  }>(sql, where.params)

  const row = rows[0]
  const out: EdgeAccountTxSummary = { count: row?.count ?? 0 }
  if (row?.earliest != null) out.earliestDate = new Date(row.earliest * 1000)
  if (row?.latest != null) out.latestDate = new Date(row.latest * 1000)
  return out
}

/** Runs one page of a query. */
export async function queryTxPage(
  driver: EdgeSqlDriver,
  query: EdgeAccountTxQuery
): Promise<EdgeAccountTxPage> {
  const details = query.details ?? 'txs'

  const out: EdgeAccountTxPage = { transactions: [] }
  if (details !== 'summary') {
    const built = buildPageQuery(query)
    await assertIndexed(driver, built.sql, built.params)
    const rows = await driver.query<PageRow>(built.sql, built.params)

    out.transactions = toTransactions(driver, rows)

    // Counted in rows rather than returned transactions, because an orphan
    // holds a place in the page without being one.
    if (rows.length === built.limit) {
      const last = rows[rows.length - 1]
      out.cursor = encodeCursor({
        sort: query.sort?.field ?? 'date',
        direction: built.direction,
        key: [last.sort_key, last.txid, last.wallet_id]
      })
    }
  }

  if (details !== 'txs') out.summary = await readSummary(driver, query)
  return out
}

/** Reads one transaction by identity. */
export async function readTx(
  driver: EdgeSqlDriver,
  walletId: string,
  txid: string
): Promise<EdgeTx | undefined> {
  const rows = await driver.query<
    FiatColumns & { doc: string; meta_doc: string | null }
  >(
    `SELECT json(c.doc) AS doc, json(m.doc) AS meta_doc,
            ${fiatColumns('c')}
       FROM tx_chain c
       LEFT JOIN tx_meta m
              ON m.wallet_id = c.wallet_id AND m.txid = c.txid
      WHERE c.wallet_id = ? AND c.txid = ?`,
    [walletId, txid]
  )
  if (rows.length === 0) return undefined
  const out = asEdgeTxText(rows[0].doc)
  addMetadata(driver, out, {
    txid,
    wallet_id: walletId,
    meta_doc: rows[0].meta_doc
  })
  addFiatAmounts(out, rows[0])
  return out
}

/**
 * Every page of a query, one after another.
 *
 * Paging by cursor rather than by offset means a transaction arriving while
 * the caller reads does not make it skip a row or see one twice.
 */
export async function* streamTxPages(
  driver: EdgeSqlDriver,
  query: EdgeAccountTxQuery
): AsyncIterableIterator<EdgeTx[]> {
  let { after, offset } = query
  while (true) {
    const page = await queryTxPage(driver, {
      ...query,
      after,
      details: 'txs',
      offset
    })
    if (page.transactions.length > 0) yield page.transactions
    if (page.cursor == null) return
    after = page.cursor
    // The cursor already sits past the skipped rows:
    offset = undefined
  }
}
