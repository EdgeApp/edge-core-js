import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { reindexStale } from '../../../src/core/db/db-index'
import { RATE_WINDOW_SECONDS } from '../../../src/core/db/rate-cache'
import {
  AccountSettingsRow,
  accountSettingsStatements,
  addressStatements,
  balanceStatements,
  customTokenStatement,
  resolveWalletPrefixes,
  WalletCacheRow,
  walletCacheStatement
} from '../../../src/core/db/wallet-store'
import { EdgeAddress, EdgeBalanceMap, EdgeTx } from '../../../src/types/types'

/** Short ways to put one thing in a database, or read one back. */

/** A complete transaction, for a test to change the parts it is about. */
export function makeTx(overrides: Partial<EdgeTx> = {}): EdgeTx {
  return {
    walletId: 'wallet',
    txid: 'tx',
    pluginId: 'fakecoin',
    date: '2026-01-01T00:00:00.000Z',
    blockHeight: 1,
    isSend: false,
    nativeAmounts: new Map([[null, '1']]),
    networkFees: new Map(),
    ourReceiveAddresses: [],
    memos: [],
    tokenData: new Map(),
    ...overrides
  }
}

export async function saveWalletRows(
  driver: EdgeSqlDriver,
  rows: WalletCacheRow[]
): Promise<void> {
  if (rows.length === 0) return
  const prefixes = await resolveWalletPrefixes(
    driver,
    rows.map(row => row.walletId)
  )
  await driver.batch(
    rows.map(row =>
      walletCacheStatement(prefixes.get(row.walletId) as string, row)
    )
  )
}

export async function saveWalletBalances(
  driver: EdgeSqlDriver,
  walletId: string,
  balances: EdgeBalanceMap | Map<string | null, string | null>
): Promise<void> {
  const statements = balanceStatements(walletId, balances.entries())
  if (statements.length > 0) await driver.batch(statements)
}

export async function saveWalletAddresses(
  driver: EdgeSqlDriver,
  walletId: string,
  tokenIdKey: string,
  addresses: EdgeAddress[] | null
): Promise<void> {
  await driver.batch(addressStatements(walletId, tokenIdKey, addresses))
}

export async function removeCustomToken(
  driver: EdgeSqlDriver,
  pluginId: string,
  tokenId: string
): Promise<void> {
  await driver.exec([customTokenStatement(pluginId, tokenId, null)])
}

export async function saveAccountSettings(
  driver: EdgeSqlDriver,
  settings: AccountSettingsRow
): Promise<void> {
  const statements = accountSettingsStatements(settings)
  if (statements.length > 0) await driver.batch(statements)
}

/**
 * The closest rate to a moment, within a window.
 *
 * A transaction rarely sits exactly on a bucket, so this takes the *nearest*
 * rate rather than demanding an exact match. The `BETWEEN` is an index range
 * seek on the primary key, and the sort runs over at most a day of buckets.
 *
 * A gap wider than the window returns nothing, which is what leaves a fiat
 * amount blank rather than silently wrong.
 */
function nearestRateSql(schema: string = 'main'): string {
  return `
  SELECT rate FROM ${schema}.fiat_rate
   WHERE plugin_id = ?1 AND token_id = ?2 AND fiat_code = ?3
     AND bucket BETWEEN ?4 - ?5 AND ?4 + ?5
   ORDER BY abs(bucket - ?4)
   LIMIT 1`
}

export async function nearestRate(
  driver: EdgeSqlDriver,
  opts: {
    pluginId: string
    tokenId: string | null
    fiatCode: string
    date: number
    window?: number
    /** `main` on the cache's own connection, `rates` on an account's. */
    schema?: string
  }
): Promise<number | undefined> {
  const rows = await driver.query<{ rate: number }>(
    nearestRateSql(opts.schema),
    [
      opts.pluginId,
      opts.tokenId ?? '',
      opts.fiatCode,
      opts.date,
      opts.window ?? RATE_WINDOW_SECONDS
    ]
  )
  return rows[0]?.rate
}

/** Waits for something that happens in the background. */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  what: string = 'a test condition'
): Promise<void> {
  const end = Date.now() + 30000
  while (Date.now() < end) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/** Rebuilds one derived table, whatever its recorded version says. */
export async function reindexTable(
  driver: EdgeSqlDriver,
  name: string
): Promise<void> {
  await driver.exec([
    { sql: 'DELETE FROM index_version WHERE name = ?', params: [name] }
  ])
  await reindexStale(driver)
}
