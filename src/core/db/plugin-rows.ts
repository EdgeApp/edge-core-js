import {
  EdgeTableDefinition,
  EdgeTableKeys,
  EdgeTableQuery,
  EdgeTableRows,
  EdgeTableSpec
} from '../../types/types'
import { EdgeSqlDriver, EdgeSqlStatement, EdgeSqlValue } from './db-driver'
import { pathExpression, tableName } from './plugin-tables'
import { assertNoScan } from './query-plan'

/**
 * Reading and writing plugin-owned rows.
 *
 * Every call takes an **array of per-table requests**, because each one is a
 * bridge round trip: an engine that wants three addresses and two UTXOs
 * should pay for one crossing, not two.
 *
 * Results come back in request order, and each `rows` array is aligned to the
 * `keys` that produced it, with `undefined` where a key was absent. So a
 * caller can zip the answer against its own input, and learns *which* keys
 * were missing rather than only how many.
 */

/** Joins the fields of a composite key, which `rowKey` keeps out of them. */
const KEY_SEPARATOR = '\u001f'

/** How many tables one `getRows` query reads, under SQLite's 500 per union. */
const SELECTS_PER_QUERY = 100

function tableDefinition(
  spec: EdgeTableSpec,
  table: string
): EdgeTableDefinition {
  const definition = spec.tables[table]
  if (definition == null) throw new Error(`No such table: ${table}`)
  return definition
}

/**
 * The key a document belongs under, from the table's declared key fields.
 *
 * Refuses a value that could give two documents one key, since the second
 * would silently replace the first.
 */
export function rowKey(definition: EdgeTableDefinition, row: unknown): string {
  const record = row as { [field: string]: unknown }
  const parts = definition.key.map(field => {
    const value = record?.[field]
    if (value == null) {
      // Without the row itself, which can hold anything a plugin stores:
      throw new TypeError(
        `This row has no ${field}. Its fields are: ${Object.keys(
          record ?? {}
        ).join(', ')}`
      )
    }
    // The messages name the field only, for the same reason as above:
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      throw new TypeError(
        `The key field ${field} must be a string, number or boolean`
      )
    }
    const part = String(value)
    if (definition.key.length > 1 && part.includes(KEY_SEPARATOR)) {
      throw new TypeError(
        `The key field ${field} holds the character that separates key fields`
      )
    }
    return part
  })
  return parts.join(KEY_SEPARATOR)
}

/** Reads rows by key, across as many tables as one call needs. */
export async function getRows(
  driver: EdgeSqlDriver,
  prefix: string,
  spec: EdgeTableSpec,
  requests: EdgeTableKeys[]
): Promise<EdgeTableRows[]> {
  const found = requests.map(() => new Map<string, unknown>())
  const selects: EdgeSqlStatement[] = []
  requests.forEach((request, i) => {
    tableDefinition(spec, request.table)
    if (request.keys.length === 0) return
    // The keys travel as one JSON array, so their number never meets SQLite's
    // limit on bound parameters:
    selects.push({
      sql: `SELECT ${i} AS request, key, json(doc) AS doc
              FROM "${tableName(prefix, request.table)}"
             WHERE key IN (SELECT value FROM json_each(?))`,
      params: [JSON.stringify(request.keys)]
    })
  })

  for (let i = 0; i < selects.length; i += SELECTS_PER_QUERY) {
    const chunk = selects.slice(i, i + SELECTS_PER_QUERY)
    const rows = await driver.query<{
      request: number
      key: string
      doc: string
    }>(
      chunk.map(select => select.sql).join(' UNION ALL '),
      chunk.flatMap(select => select.params ?? [])
    )
    for (const row of rows) {
      found[row.request].set(row.key, JSON.parse(row.doc))
    }
  }

  // Aligned to the request, not to what came back: a caller zipping these
  // against its own input has to be able to trust the positions.
  return requests.map((request, i) => ({
    table: request.table,
    rows: request.keys.map(key => found[i].get(key))
  }))
}

/**
 * The statements `putRows` runs, for callers composing an atomic batch.
 *
 * `ifAbsent` leaves a key that already has a row alone, which is what a copy
 * of older data wants: whatever was written since is newer than it.
 */
export function putRowStatements(
  prefix: string,
  spec: EdgeTableSpec,
  writes: EdgeTableRows[],
  ifAbsent: boolean = false
): EdgeSqlStatement[] {
  const conflict = ifAbsent ? 'DO NOTHING' : 'DO UPDATE SET doc = excluded.doc'
  const out: EdgeSqlStatement[] = []
  for (const write of writes) {
    const definition = tableDefinition(spec, write.table)
    const name = tableName(prefix, write.table)
    for (const row of write.rows) {
      out.push({
        sql: `INSERT INTO "${name}" (key, doc) VALUES (?, jsonb(?))
              ON CONFLICT (key) ${conflict}`,
        params: [rowKey(definition, row), JSON.stringify(row)]
      })
    }
  }
  return out
}

/**
 * Writes rows, replacing whatever was under each key.
 *
 * Replace rather than merge: a plugin owns its own documents whole, and has
 * the previous one to hand if it wanted to merge. `tx_chain` merges because
 * one transaction arrives once per asset; nothing here does.
 */
export async function putRows(
  driver: EdgeSqlDriver,
  prefix: string,
  spec: EdgeTableSpec,
  writes: EdgeTableRows[]
): Promise<void> {
  const statements = putRowStatements(prefix, spec, writes)
  if (statements.length > 0) await driver.batch(statements)
}

/** Writes rows only under keys that have none. */
export async function putRowsIfAbsent(
  driver: EdgeSqlDriver,
  prefix: string,
  spec: EdgeTableSpec,
  writes: EdgeTableRows[]
): Promise<void> {
  const statements = putRowStatements(prefix, spec, writes, true)
  if (statements.length > 0) await driver.batch(statements)
}

/** The statements `removeRows` runs, for callers composing an atomic batch. */
export function removeRowStatements(
  prefix: string,
  spec: EdgeTableSpec,
  removals: EdgeTableKeys[]
): EdgeSqlStatement[] {
  const out: EdgeSqlStatement[] = []
  for (const removal of removals) {
    tableDefinition(spec, removal.table)
    if (removal.keys.length === 0) continue
    out.push({
      sql: `DELETE FROM "${tableName(prefix, removal.table)}"
             WHERE key IN (SELECT value FROM json_each(?))`,
      params: [JSON.stringify(removal.keys)]
    })
  }
  return out
}

export async function removeRows(
  driver: EdgeSqlDriver,
  prefix: string,
  spec: EdgeTableSpec,
  removals: EdgeTableKeys[]
): Promise<void> {
  const statements = removeRowStatements(prefix, spec, removals)
  if (statements.length > 0) await driver.batch(statements)
}

/** The queries already shown to use an index, per table declaration. */
const indexedQueries = new WeakMap<EdgeTableSpec, Set<string>>()

/**
 * An indexed query over one table.
 *
 * Single-table on purpose: a query names one table's indexes, and a
 * cross-table question is what `runSql` is for.
 *
 * A query no index can answer is refused rather than quietly scanning, for
 * the same reason the account-wide query refuses one -- a plugin with 20,000
 * addresses finds out during development instead of in production.
 */
export async function findRows(
  driver: EdgeSqlDriver,
  prefix: string,
  spec: EdgeTableSpec,
  table: string,
  query: EdgeTableQuery
): Promise<unknown[]> {
  tableDefinition(spec, table)
  const name = tableName(prefix, table)

  const parts: string[] = []
  const params: EdgeSqlValue[] = []

  for (const path of Object.keys(query.equals ?? {})) {
    const value = (query.equals ?? {})[path]
    // Nothing equals NULL in SQL, so a caller asking for null asks this way:
    if (value == null) {
      parts.push(`${pathExpression(path)} IS NULL`)
    } else {
      parts.push(`${pathExpression(path)} = ?`)
      params.push(value)
    }
  }
  if (query.range != null) {
    const column = pathExpression(query.range.path)
    if (query.range.min != null) {
      parts.push(`${column} >= ?`)
      params.push(query.range.min)
    }
    if (query.range.max != null) {
      parts.push(`${column} <= ?`)
      params.push(query.range.max)
    }
  }

  const order = (query.orderBy ?? [])
    .map(
      ({ path, direction = 'asc' }) =>
        `${pathExpression(path)} ${direction === 'desc' ? 'DESC' : 'ASC'}`
    )
    .join(', ')

  const sql =
    `SELECT json(doc) AS doc FROM "${name}"` +
    (parts.length > 0 ? ` WHERE ${parts.join(' AND ')}` : '') +
    (order !== '' ? ` ORDER BY ${order}` : '') +
    (query.limit != null ? ' LIMIT ?' : '')
  if (query.limit != null) params.push(query.limit)

  // A query with no predicate is asking for the table. A scan is the only
  // plan there is, so refusing it would be refusing the question rather than
  // catching a mistake -- and reading one wallet's own UTXOs is exactly what
  // computing a spendable balance does.
  if (parts.length > 0) {
    const cleared = indexedQueries.get(spec) ?? new Set<string>()
    indexedQueries.set(spec, cleared)
    await assertNoScan(driver, {
      cleared,
      isScan: detail => /^SCAN \w+$/.test(detail),
      makeError: detail =>
        new Error(
          `This query cannot use an index on ${table}: ${detail}. ` +
            'Declare an index for it in defineTables.'
        ),
      params,
      sql
    })
  }

  const rows = await driver.query<{ doc: string }>(sql, params)
  return rows.map(row => JSON.parse(row.doc))
}
