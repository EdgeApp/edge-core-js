import { EdgeFetchFunction } from '../../types/types'
import { EdgeSqlDriver } from './db-driver'
import {
  EdgeTokenRow,
  materializeFiat,
  readDefaultIsoFiat,
  saveTokens,
  toleranceSql
} from './fiat-materialize'
import { DAY, RATE_SCHEMA, saveRates, toleranceForAge } from './rate-cache'
import {
  EdgeRateRequest,
  fetchRates,
  rateRequestDate,
  rateRequestKey
} from './rate-client'

/**
 * Filling in fiat amounts.
 *
 * A loop runs these passes for as long as an account is logged in, sooner
 * after a transaction arrives, so by the time the user opens the list the
 * amount is usually there. Reading never fills anything: a query returns a
 * row with no amount as blank, and neither waits nor fetches.
 */

/**
 * The rows of `tx_asset_idx i` that a rate could still fill.
 *
 * An asset that only paid a fee has no amount to price. Its row stays blank
 * for good, so counting it would mean no pass ever finds the work done.
 */
const FILLABLE = `i.fiat_amount IS NULL AND i.fiat_is_user = 0
        AND i.native_amount_key IS NOT NULL`

/** How many asset-and-time pairs one pass asks the server about. */
const GAP_LIMIT = 500

/**
 * The asset-and-time pairs that have no rate close enough.
 *
 * This is the step that keeps a ten-thousand-transaction sync from becoming
 * ten thousand fetches: what the cache needs is not a rate per transaction but
 * **coverage of the timeline**, so a transaction within its tolerance of a
 * rate already held needs nothing at all. Five years of history is on the
 * order of a few thousand rates per asset however many transactions fall in
 * it, and the cost tracks the age of the wallet rather than its activity.
 *
 * Each date comes back rounded the way `rateRequestDate` rounds it, so the
 * transaction's own time goes neither to the server nor into the cache.
 */
export async function findRateGaps(
  driver: EdgeSqlDriver,
  opts: {
    now?: number
    limit?: number
    /** Requests the server has no rate for, by `missingKey`. */
    missing?: Set<string>
  } = {}
): Promise<EdgeRateRequest[]> {
  const fiatCode = await readDefaultIsoFiat(driver)
  if (fiatCode == null) return []

  const {
    now = Math.floor(Date.now() / 1000),
    limit = GAP_LIMIT,
    missing = new Set<string>()
  } = opts

  /*
   * Which asset-and-time pairs the cache already covers, in one query rather
   * than one per row. On React Native every one of those is a bridge round
   * trip, so asking five hundred times to avoid five hundred fetches would
   * have traded one cost for another.
   *
   * The tolerance varies per row by age, which is why the join carries the
   * same nested CASE the materialization uses.
   */
  const tolerance = toleranceSql(String(now), 'i.effective_date')
  const coveredRows = await driver.query<BlankRow>(
    `SELECT DISTINCT i.plugin_id, i.token_id, i.effective_date
       FROM tx_asset_idx i
       JOIN ${RATE_SCHEMA}.fiat_rate r
         ON r.plugin_id = i.plugin_id
        AND r.token_id = i.token_id
        AND r.fiat_code = ?1
        AND r.bucket BETWEEN i.effective_date - (${tolerance})
                         AND i.effective_date + (${tolerance})
      WHERE ${FILLABLE}`,
    [fiatCode]
  )
  const covered = new Set(coveredRows.map(blankRowKey))

  const out: EdgeRateRequest[] = []
  /*
   * What has already been decided *this pass*, per asset.
   *
   * Collapsing against the cache alone is not enough: on a first sync the
   * cache is empty, so every transaction looks like a gap. Once a rate is
   * going to be fetched for one moment, every transaction within its
   * tolerance is covered by it -- and that is the difference between a few
   * requests and one per transaction.
   */
  const planned = new Map<string, number[]>()

  /*
   * Newest first, because that is what a user is looking at. Read a page at a
   * time until there is enough to ask about, so rows nobody has a rate for
   * cannot fill the only page and hide everything older than them. The date
   * is also compared by itself, because the negated one matches no index, and
   * every page would read all the newer rows again.
   *
   * An asset with no `token` row is left out: without its multiplier a rate
   * cannot be turned into an amount.
   */
  let last: BlankRow | undefined
  while (true) {
    const rows: BlankRow[] = await driver.query<BlankRow>(
      `SELECT DISTINCT i.plugin_id, i.token_id, i.effective_date
         FROM tx_asset_idx i
         JOIN token t ON t.plugin_id = i.plugin_id AND t.token_id = i.token_id
        WHERE ${FILLABLE}
          ${
            last == null
              ? ''
              : `AND i.effective_date <= ?
                 AND (-i.effective_date, i.plugin_id, i.token_id) > (?, ?, ?)`
          }
        ORDER BY i.effective_date DESC, i.plugin_id, i.token_id
        LIMIT ?`,
      last == null
        ? [GAP_LIMIT]
        : [
            last.effective_date,
            -last.effective_date,
            last.plugin_id,
            last.token_id,
            GAP_LIMIT
          ]
    )
    last = rows[rows.length - 1]

    for (const row of rows) {
      if (covered.has(blankRowKey(row))) continue

      const request: EdgeRateRequest = {
        pluginId: row.plugin_id,
        tokenId: row.token_id === '' ? null : row.token_id,
        date: rateRequestDate(row.effective_date, now)
      }
      if (missing.has(missingKey(fiatCode, request))) continue

      const key = `${row.plugin_id}\u001f${row.token_id}`
      const already = planned.get(key) ?? []
      const window = toleranceForAge(now - row.effective_date)
      if (already.some(date => Math.abs(date - row.effective_date) <= window)) {
        continue
      }

      already.push(request.date)
      planned.set(key, already)
      out.push(request)
      if (out.length >= limit) return out
    }
    if (rows.length < GAP_LIMIT) return out
  }
}

interface BlankRow {
  plugin_id: string
  token_id: string
  effective_date: number
}

function blankRowKey(row: BlankRow): string {
  return `${row.plugin_id}\u001f${row.token_id}\u001f${row.effective_date}`
}

function missingKey(fiatCode: string, request: EdgeRateRequest): string {
  return `${fiatCode}\u001f${rateRequestKey(request)}`
}

/** An asset's currency code and multiplier, from the plugin that knows it. */
export type TokenLookup = (
  pluginId: string,
  tokenId: string | null
) => Omit<EdgeTokenRow, 'pluginId' | 'tokenId'> | undefined

/** What the `token` table has for an asset, with nulls if it has no row. */
interface StoredToken {
  plugin_id: string
  token_id: string
  /** Left out when only the multiplier is to be compared. */
  currency_code?: string | null
  multiplier: string | null
}

interface ChangedTokens {
  /** True if any row was written. */
  saved: boolean
  /** The transactions that lost an amount to a corrected multiplier. */
  blanked: FillResult['changed']
}

/** Saves the assets whose stored form disagrees with the plugin's. */
async function saveChangedTokens(
  driver: EdgeSqlDriver,
  lookup: TokenLookup,
  rows: StoredToken[]
): Promise<ChangedTokens> {
  const tokens: EdgeTokenRow[] = []
  const blanked: FillResult['changed'] = []
  for (const row of rows) {
    const tokenId = row.token_id === '' ? null : row.token_id
    const token = lookup(row.plugin_id, tokenId)
    if (token == null) continue
    const { currency_code: currencyCode = token.currencyCode } = row
    if (
      token.currencyCode === currencyCode &&
      token.multiplier === row.multiplier
    ) {
      continue
    }
    tokens.push({ pluginId: row.plugin_id, tokenId, ...token })

    // An asset with no row yet has no amounts to lose:
    if (row.multiplier == null || row.multiplier === token.multiplier) continue
    const priced = await driver.query<{ wallet_id: string; txid: string }>(
      `SELECT wallet_id, txid FROM tx_asset_idx
        WHERE plugin_id = ? AND token_id = ?
          AND fiat_is_user = 0 AND fiat_amount IS NOT NULL`,
      [row.plugin_id, row.token_id]
    )
    for (const { wallet_id: walletId, txid } of priced) {
      blanked.push({ walletId, txid })
    }
  }
  await saveTokens(driver, tokens)
  return { saved: tokens.length > 0, blanked }
}

/**
 * Registers the assets that blank amounts are waiting on.
 *
 * Only those, because a plugin can list thousands of tokens and an account
 * holds a handful. A row whose multiplier disagrees with the plugin's is
 * corrected on the way, which can blank more amounts.
 */
async function registerTokens(
  driver: EdgeSqlDriver,
  lookup: TokenLookup
): Promise<ChangedTokens> {
  const rows = await driver.query<StoredToken>(
    `SELECT DISTINCT i.plugin_id, i.token_id, t.currency_code, t.multiplier
       FROM tx_asset_idx i
       LEFT JOIN token t
         ON t.plugin_id = i.plugin_id AND t.token_id = i.token_id
      WHERE ${FILLABLE} AND i.plugin_id IS NOT NULL`
  )

  return await saveChangedTokens(driver, lookup, rows)
}

/**
 * Corrects the stored multipliers that disagree with the plugins'.
 *
 * `registerTokens` looks only at assets with a blank amount, so an asset that
 * is priced throughout would keep amounts worked out with the old multiplier.
 * This blanks those.
 */
async function correctTokens(
  driver: EdgeSqlDriver,
  lookup: TokenLookup
): Promise<ChangedTokens> {
  const rows = await driver.query<StoredToken>(
    'SELECT plugin_id, token_id, multiplier FROM token'
  )

  return await saveChangedTokens(driver, lookup, rows)
}

export interface FillResult {
  /** Rates fetched and stored. */
  rates: number
  /** Transactions whose stored form changed as a result. */
  changed: Array<{ walletId: string; txid: string }>
  /**
   * False when a later pass may fill more: this one asked for as much as it
   * is allowed to, or was not allowed to ask, the server refused part of it,
   * or the user picked another currency while it ran.
   */
  complete: boolean
}

/**
 * One pass: fill what the cache can answer, fetch what it cannot, and fill
 * again.
 *
 * The cache comes first because it is shared. A second account on the device,
 * or a transaction rebuilt since its rate was fetched, needs no fetch at all.
 *
 * The caller is handed the transactions that changed rather than being told
 * "something did", because only the core knows which rows a batch of rates
 * covered -- and a per-row event would flood the bridge.
 */
export async function fillFiatAmounts(opts: {
  driver: EdgeSqlDriver
  rateDriver: EdgeSqlDriver
  fetch: EdgeFetchFunction
  server: string
  now?: number
  limit?: number
  /** Fills what the cache can answer, and leaves the server alone. */
  cacheOnly?: boolean
  onError?: (error: unknown) => void
  /** Told when a pass finds something to fetch, before it does. */
  onFetch?: () => void
  /** Resolves the assets that need registering. */
  lookupToken?: TokenLookup
  /**
   * Compares every stored multiplier with `lookupToken` first. The answers
   * only change with the plugins' tokens, so not every pass needs this.
   */
  checkTokens?: boolean
  /**
   * Requests the server has no rate for. Kept by the caller between passes,
   * so the same question is not asked every time.
   */
  missing?: Set<string>
}): Promise<FillResult> {
  const { driver, rateDriver, fetch, server, lookupToken, missing } = opts
  const { cacheOnly = false, checkTokens = false } = opts
  const { now = Math.floor(Date.now() / 1000), limit = GAP_LIMIT } = opts

  const fiatCode = await readDefaultIsoFiat(driver)
  if (fiatCode == null) return { rates: 0, changed: [], complete: true }

  // What to report, by transaction. An amount that a corrected multiplier
  // blanks has changed, whether or not this pass can work it out again:
  const changed = new Map<string, FillResult['changed'][number]>()
  function addChanged(refs: FillResult['changed']): void {
    for (const ref of refs) {
      changed.set(`${ref.walletId}\u001f${ref.txid}`, ref)
    }
  }

  if (lookupToken != null && checkTokens) {
    addChanged((await correctTokens(driver, lookupToken)).blanked)
  }

  // From here on a failure ends the pass early rather than rejecting, since
  // the next pass cannot tell which amounts this one has already changed:
  let complete = true
  let failed = false
  function onFailure(error: unknown): void {
    complete = false
    failed = true
    opts.onError?.(error)
  }

  // Which rows are blank, so the event carries only what changed.
  let before: BlankAsset[] = []
  let filled = 0
  let rateCount = 0
  try {
    before = await readBlankAssets(driver)
    if (before.length === 0) {
      return { rates: 0, changed: [...changed.values()], complete: true }
    }

    if (lookupToken != null) {
      const { blanked, saved } = await registerTokens(driver, lookupToken)
      addChanged(blanked)
      if (saved) before = await readBlankAssets(driver)
    }
    filled = (await materializeFiat(driver, { now })).fromRates

    const requests = await findRateGaps(driver, { now, limit, missing })
    if (requests.length > 0 && cacheOnly) {
      complete = false
    } else if (requests.length > 0) {
      opts.onFetch?.()
      if (requests.length >= limit) complete = false

      const rates = await fetchRates(fetch, {
        server,
        targetFiat: fiatCode,
        requests,
        now,
        onError(error) {
          complete = false
          opts.onError?.(error)
        },
        onMissing(request) {
          // A recent rate may only be late, so that one is worth asking again:
          if (now - request.date > DAY) {
            missing?.add(missingKey(fiatCode, request))
          }
        }
      })

      // The rate cache is a separate file on purpose, so this write and the
      // materialization below are independently retryable rather than atomic.
      if (rates.length > 0) {
        await saveRates(rateDriver, rates)
        rateCount = rates.length
        // Whatever arrived during the fetch gets an amount too:
        before = [...before, ...(await readBlankAssets(driver))]
        filled += (await materializeFiat(driver, { now })).fromRates
      }
    }
  } catch (error: unknown) {
    onFailure(error)
  }

  // By asset, since a transaction can have another that stays blank. If this
  // cannot be read after a fill, any of them may have changed:
  let after = filled === 0 ? before : []
  try {
    if (filled > 0 || failed) after = await readBlankAssets(driver)

    // The last read of the pass, so a currency change at any point before it
    // counts as unfinished:
    if ((await readDefaultIsoFiat(driver)) !== fiatCode) complete = false
  } catch (error: unknown) {
    onFailure(error)
  }
  if (filled > 0 || failed) {
    const stillBlank = new Set(after.map(blankAssetKey))
    addChanged(
      before
        .filter(row => !stillBlank.has(blankAssetKey(row)))
        .map(row => ({ walletId: row.wallet_id, txid: row.txid }))
    )
  }

  return { rates: rateCount, changed: [...changed.values()], complete }
}

interface BlankAsset {
  wallet_id: string
  txid: string
  token_id: string
}

function blankAssetKey(row: BlankAsset): string {
  return `${row.wallet_id}\u001f${row.txid}\u001f${row.token_id}`
}

async function readBlankAssets(driver: EdgeSqlDriver): Promise<BlankAsset[]> {
  return await driver.query<BlankAsset>(
    `SELECT wallet_id, txid, token_id FROM tx_asset_idx i
      WHERE ${FILLABLE}`
  )
}
