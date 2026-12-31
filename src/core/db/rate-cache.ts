import {
  EdgeInternalIo,
  EdgeSqlDriver,
  isDamagedDatabaseError
} from './db-driver'

/**
 * The device-wide rate cache.
 *
 * This is the only store in the design that is **not about one account**.
 * Rates are public market data: the BTC/USD rate at 14:30 is the same number
 * for every account on the device, and fetching it once per account is pure
 * waste. It also needs nothing atomic with anything else -- a rate landing and
 * the fiat amount that follows are independently retryable -- so nothing spans
 * the two files transactionally.
 *
 * What living on its own buys, beyond deduplication: it survives logout and
 * account deletion, so a user who logs into a second account starts with a
 * warm cache rather than refetching years of history. It is shared with the
 * CLI, which points at the same directory. And account databases get smaller,
 * so their rebuild no longer drags rate history with it.
 *
 * **It is not encrypted.** Encrypting it would need a device-scoped key, and
 * there is no cross-platform place to keep one -- `edge-cli` has no keychain
 * and Electron's equivalent is not dependable. A key that exists on two of
 * four platforms is a fork, not a design.
 *
 * The exposure that buys is worth stating plainly, so nobody rediscovers it as
 * a surprise. The rates are public, but a row exists only because some account
 * on this device wanted that asset at that time -- so the file reveals **which
 * assets this device's accounts hold and roughly when they transacted in
 * them**, including to somebody logged into a different account. It does not
 * reveal amounts, addresses, counterparties, txids or balances; those stay in
 * the encrypted account database.
 *
 * "Roughly" is enforced rather than hoped for. A rate is asked for at a time
 * rounded to the tolerance its transaction's age allows, never at the
 * transaction's own time, and opening the cache deletes any row finer than
 * its age needs. So a row says "around this hour" after a day and "around
 * this half day" after thirty. What the file does hold more finely is the last
 * day, as of the last time it was opened: to five minutes, or to one minute for
 * a transaction that was priced as it happened.
 */

export const RATE_DATABASE_NAME = 'rates'

/** The schema alias an account database sees it under. */
export const RATE_SCHEMA = 'rates'

const MINUTE = 60
const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

/** The furthest a rate may ever be from a transaction, in seconds. */
export const RATE_WINDOW_SECONDS = 12 * HOUR

/**
 * How close a rate has to be, by how old the transaction is.
 *
 * A fixed twelve hours is too loose for a transaction from this morning and no
 * looser than necessary for one from 2019, so the tolerance narrows with
 * recency. It is deliberately coarser than the rate server, which buckets
 * everything to five minutes forever: matching that exactly would mean close
 * to one fetch per transaction, for a display figure.
 */
export const RATE_TOLERANCE = [
  { olderThan: 0, tolerance: 5 * MINUTE },
  { olderThan: DAY, tolerance: HOUR },
  { olderThan: 30 * DAY, tolerance: RATE_WINDOW_SECONDS }
]

/** The window to search for a transaction of a given age, in seconds. */
export function toleranceForAge(ageSeconds: number): number {
  let out = RATE_TOLERANCE[0].tolerance
  for (const tier of RATE_TOLERANCE) {
    if (ageSeconds >= tier.olderThan) out = tier.tolerance
  }
  return Math.min(out, RATE_WINDOW_SECONDS)
}

/**
 * Keyed by time bucket rather than by transaction.
 *
 * That is what keeps it small: every transaction of the same asset in the same
 * bucket shares one row. A per-transaction rates table would store the same
 * number back once per transaction, and would have to be rewritten wholesale
 * whenever the account's fiat currency changed.
 */
const schema = `
CREATE TABLE IF NOT EXISTS fiat_rate (
  plugin_id TEXT NOT NULL,
  token_id  TEXT NOT NULL,      -- '' is the chain's own asset
  fiat_code TEXT NOT NULL,      -- ISO 4217, as the rate server spells it
  bucket    INTEGER NOT NULL,   -- start of the time bucket, unix seconds
  rate      REAL NOT NULL,
  PRIMARY KEY (plugin_id, token_id, fiat_code, bucket)
);
`

export interface EdgeRateCache {
  driver: EdgeSqlDriver
  close: () => Promise<void>
}

/**
 * Opens the device's rate cache, creating it if this is the first account.
 *
 * Unkeyed, which the driver refuses for a file unless its name is in
 * `UNKEYED_DATABASE_NAMES`. This one is, and the refusal stays in place for
 * everything that is actually private.
 */
export async function openRateCache(
  io: EdgeInternalIo,
  onWarning: (warning: string) => void = () => {}
): Promise<EdgeRateCache | undefined> {
  const { deleteSqlDatabase, makeSqlDriver } = io
  if (makeSqlDriver == null) return undefined

  async function openOnce(
    makeSqlDriver: NonNullable<EdgeInternalIo['makeSqlDriver']>
  ): Promise<EdgeRateCache> {
    const driver = await makeSqlDriver(RATE_DATABASE_NAME, new Uint8Array(0))
    try {
      // Overwrites what it deletes, so a pruned row does not linger in a free
      // page:
      await driver.query('PRAGMA secure_delete = ON')
      await driver.exec([{ sql: schema }])
      // The rates are as usable with the old rows still there:
      await pruneRates(driver).catch((error: unknown) => {
        if (isDamagedDatabaseError(error)) throw error
        onWarning(`cannot prune the rate cache: ${String(error)}`)
      })
      return { driver, close: async () => await driver.close() }
    } catch (error: unknown) {
      await driver.close().catch(() => undefined)
      throw error
    }
  }

  try {
    return await openOnce(makeSqlDriver)
  } catch (error: unknown) {
    // Every rate can be fetched again, so a damaged file is not worth keeping:
    if (deleteSqlDatabase == null || !isDamagedDatabaseError(error)) throw error
    onWarning(`recreating a damaged rate cache: ${String(error)}`)
    await deleteSqlDatabase(RATE_DATABASE_NAME)
    return await openOnce(makeSqlDriver)
  }
}

export interface EdgeRateRow {
  pluginId: string
  tokenId: string | null
  fiatCode: string
  /** Unix seconds, floored to the server's bucket. */
  bucket: number
  rate: number
}

/** Writes rates, replacing any already held for the same buckets. */
export async function saveRates(
  driver: EdgeSqlDriver,
  rates: EdgeRateRow[]
): Promise<void> {
  if (rates.length === 0) return
  await driver.batch(
    rates.map(rate => ({
      sql: `INSERT INTO fiat_rate (plugin_id, token_id, fiat_code, bucket, rate)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (plugin_id, token_id, fiat_code, bucket)
            DO UPDATE SET rate = excluded.rate`,
      params: [
        rate.pluginId,
        rate.tokenId ?? '',
        rate.fiatCode,
        rate.bucket,
        rate.rate
      ]
    }))
  )
}

/**
 * Deletes rows that say more about when than their age needs.
 *
 * A rate fetched for a transaction from this morning is keyed to five
 * minutes, or to one if it was fetched as the transaction happened. Nothing
 * needs it that fine tomorrow, and an unencrypted file that kept it would hold
 * a record of when each transaction happened.
 */
export async function pruneRates(
  driver: EdgeSqlDriver,
  now: number = Math.floor(Date.now() / 1000)
): Promise<void> {
  const aged = RATE_TOLERANCE.filter(tier => tier.olderThan > 0)
  await driver.batch(
    aged.map(tier => ({
      sql: 'DELETE FROM fiat_rate WHERE bucket <= ? AND bucket % ? <> 0',
      params: [now - tier.olderThan, tier.tolerance]
    }))
  )
}
