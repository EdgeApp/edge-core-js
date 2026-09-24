import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { reindexStale } from '../../../src/core/db/db-index'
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
import { EdgeAddress, EdgeBalanceMap } from '../../../src/types/types'

/** Short ways to put one thing in a database, or read one back. */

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
