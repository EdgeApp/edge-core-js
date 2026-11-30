import { SYNC_INTERVAL } from '../storage/storage-actions'

/**
 * Tuning for the account pixie's timers. Tests shorten them to run
 * quickly.
 */
export const accountPixieConfig = {
  /** How often the account's repos and opened app repos sync. */
  dataSyncMs: SYNC_INTERVAL,
  /** The wait before a cache-seeded boot retries a failed load. */
  bootRetryMs: 5000
}
