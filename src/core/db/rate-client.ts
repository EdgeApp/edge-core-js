import {
  asArray,
  asDate,
  asEither,
  asJSON,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  uncleaner
} from 'cleaners'

import { EdgeFetchFunction } from '../../types/types'
import { timeout } from '../../util/promise'
import { DAY, EdgeRateRow, toleranceForAge } from './rate-cache'

/**
 * Fetching rates.
 *
 * The endpoint is bulk and per-date -- many assets at many different times in
 * one request -- which is exactly the shape a coverage backfill needs, and the
 * reason this can fill years of history without one request per transaction.
 */

/** What the GUI uses, and a reasonable starting point here. */
export const RATES_BATCH_SIZE = 100

/** How long one batch may take before the fill gives up on it. */
export const RATES_TIMEOUT_MS = 30 * 1000

const MINUTE = 60
const FIVE_MINUTES = 5 * MINUTE

/**
 * The bucket a moment belongs to, matching the rate server exactly.
 *
 * Read from `edge-rates-server`: one minute for anything in the last five
 * minutes, five minutes for everything else, forever. It **floors** rather
 * than rounds, and keying our cache the same way is what stops a value
 * fetched for 14:03 and one fetched for 14:04 becoming two rows holding the
 * same number.
 */
export function rateBucket(date: number, now: number): number {
  const interval = now - date < FIVE_MINUTES ? MINUTE : FIVE_MINUTES
  return Math.floor(date / interval) * interval
}

export interface EdgeRateRequest {
  pluginId: string
  tokenId: string | null
  /** Unix seconds. */
  date: number
}

/** One string per asset and moment, for sets of requests. */
export function rateRequestKey(request: EdgeRateRequest): string {
  const { pluginId, tokenId, date } = request
  return `${pluginId}\u001f${tokenId ?? ''}\u001f${date}`
}

/**
 * The moment to ask about, for a transaction at `date`.
 *
 * Rounded to the tolerance the transaction's age allows, so neither the
 * request nor the row it becomes carries the transaction's own time. Once the
 * transaction is a day old the rounding moves it by at most half the tolerance.
 * Before that it goes down to the server's bucket, which can move it by almost
 * the whole five minutes. That is still inside the window that looks for the
 * rate, but with no margin to spare: a bucket wider than the tolerance would
 * put rates out of reach.
 */
export function rateRequestDate(date: number, now: number): number {
  const age = now - date
  if (age < DAY) return rateBucket(date, now)
  const tolerance = toleranceForAge(age)
  return Math.round(date / tolerance) * tolerance
}

/**
 * What `/v3/rates` is asked.
 *
 * A chain's own asset is spelled as a `null` token id, which has to be there.
 * The core never asks how two fiat currencies compare, so `fiat` stays empty.
 */
export const asRatesRequest = asJSON(
  asObject({
    targetFiat: asString,
    crypto: asArray(
      asObject({
        isoDate: asDate,
        asset: asObject({
          pluginId: asString,
          tokenId: asEither(asString, asNull)
        })
      })
    ),
    fiat: asArray(asUnknown)
  })
)
const wasRatesRequest = uncleaner(asRatesRequest)

/**
 * What `/v3/rates` answers with.
 *
 * Each entry echoes the question. `tokenId` is left out for a chain's own
 * asset, and `rate` for anything the server has no rate for.
 */
const asRatesReply = asObject({
  crypto: asArray(
    asObject({
      isoDate: asDate,
      asset: asObject({
        pluginId: asString,
        tokenId: asOptional(asString, null)
      }),
      rate: asOptional(asNumber)
    })
  )
})

/**
 * A fiat currency as the server spells it.
 *
 * The core writes `iso:USD`. The server wants `USD`, and answers the longer
 * form with no rates rather than an error.
 */
function toServerFiat(fiatCode: string): string {
  return fiatCode.replace(/^iso:/, '')
}

async function askServer(
  fetch: EdgeFetchFunction,
  server: string,
  body: ReturnType<typeof asRatesRequest>,
  /** Names the batch in an error. */
  batchName: string
): Promise<ReturnType<typeof asRatesReply>> {
  const response = await fetch(`${server}/v3/rates`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: wasRatesRequest(body)
  })
  if (!response.ok) {
    const text = await response.text().catch((error: unknown) => String(error))
    throw new Error(
      `Rate server said ${response.status} for ${batchName}: ${text.slice(
        0,
        200
      )}`
    )
  }
  return asRatesReply(await response.json())
}

/**
 * Asks the rate server for a set of asset-and-time pairs.
 *
 * Batched, because the endpoint takes many at once and a request per
 * transaction is the cost this whole design exists to avoid. A batch that
 * fails is skipped rather than failing the rest: a missing rate leaves a
 * blank fiat amount, which the next pass retries.
 */
export async function fetchRates(
  fetch: EdgeFetchFunction,
  opts: {
    server: string
    targetFiat: string
    requests: EdgeRateRequest[]
    now?: number
    timeoutMs?: number
    onError?: (error: unknown) => void
    /** Told each request the server answered without a rate. */
    onMissing?: (request: EdgeRateRequest) => void
  }
): Promise<EdgeRateRow[]> {
  const {
    server,
    targetFiat,
    requests,
    now = Date.now() / 1000,
    timeoutMs = RATES_TIMEOUT_MS
  } = opts
  const out: EdgeRateRow[] = []

  for (let i = 0; i < requests.length; i += RATES_BATCH_SIZE) {
    const batch = requests.slice(i, i + RATES_BATCH_SIZE)
    try {
      // The body can stall as well as the headers, so both are timed:
      const reply = await timeout(
        askServer(
          fetch,
          server,
          {
            targetFiat: toServerFiat(targetFiat),
            crypto: batch.map(request => ({
              isoDate: new Date(request.date * 1000),
              asset: { pluginId: request.pluginId, tokenId: request.tokenId }
            })),
            fiat: []
          },
          `requests ${i + 1} to ${i + batch.length} of ${requests.length}`
        ),
        timeoutMs
      )
      const answered = new Set<string>()
      for (const { asset, isoDate, rate } of reply.crypto) {
        if (rate == null) continue
        const date = Math.floor(isoDate.valueOf() / 1000)
        answered.add(rateRequestKey({ ...asset, date }))
        out.push({
          pluginId: asset.pluginId,
          tokenId: asset.tokenId,
          fiatCode: targetFiat,
          bucket: rateBucket(date, now),
          rate
        })
      }
      for (const request of batch) {
        if (!answered.has(rateRequestKey(request))) opts.onMissing?.(request)
      }
    } catch (error: unknown) {
      // One bad batch must not lose the others. A missing rate is a blank
      // amount, and the next pass asks again.
      opts.onError?.(error)
    }
  }

  return out
}
