import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { reindexStale } from '../../../src/core/db/db-index'

/** Short ways to put one thing in a database, or read one back. */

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
