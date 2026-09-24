import { EdgeSqlDriver, EdgeSqlValue } from './db-driver'

/**
 * Refuses a query whose plan reads a whole table.
 *
 * A full table scan is a query that works in development and takes four
 * seconds on a real account, so it fails here instead.
 *
 * `cleared` holds the queries already shown to be fine. A plan depends on the
 * SQL and not on its parameters, so checking a query once is enough, and later
 * calls are a single round trip.
 */
export async function assertNoScan(
  driver: EdgeSqlDriver,
  opts: {
    cleared: Set<string>
    /** True if one line of the plan is a scan this query may not do. */
    isScan: (detail: string) => boolean
    makeError: (detail: string) => Error
    params: EdgeSqlValue[]
    sql: string
  }
): Promise<void> {
  const { cleared, isScan, makeError, params, sql } = opts
  if (cleared.has(sql)) return

  const plan = await driver.query<{ detail: string }>(
    `EXPLAIN QUERY PLAN ${sql}`,
    params
  )
  for (const { detail } of plan) {
    if (isScan(detail)) throw makeError(detail)
  }
  cleared.add(sql)
}
