import {
  EdgeSqlDriver,
  EdgeSqlStatement,
  isDamagedDatabaseError
} from './db-driver'
import { derivedTables } from './db-index'
import { SCHEMA_VERSION, schemaStatements } from './db-schema'
import { RATE_DATABASE_NAME } from './rate-cache'

/** The device's plugin-scoped database, shared by every account. */
export const PLUGIN_DATABASE_NAME = 'plugins'

/**
 * The databases a driver may open without a key.
 *
 * Unkeyed is a refusal by default, because a file with no key would be a
 * plaintext account database -- the one mistake the codec cannot catch. These
 * two are named exceptions: both are device-wide and hold nothing private,
 * and a device-scoped key has no home on half the platforms.
 */
export const UNKEYED_DATABASE_NAMES = [RATE_DATABASE_NAME, PLUGIN_DATABASE_NAME]

/**
 * What `prepareDatabase` had to do to bring a connection up to the current
 * schema. Returned so the caller can log it, and so tests can assert on it.
 */
export type EdgePrepareResult = 'created' | 'reused' | 'rebuilt'

/** One `tx_meta` row whose edit has not reached the sync repo. */
export interface DirtyTxMeta {
  wallet_id: string
  txid: string
  doc: string
}

/**
 * Reads the metadata edits that exist only in this database.
 *
 * Everything else in the file can be rebuilt, but a row marked `fileDirty`
 * is waiting for a file write that failed, so this copy is the only one.
 */
export async function readDirtyTxMetaRows(
  driver: EdgeSqlDriver
): Promise<DirtyTxMeta[]> {
  const tables = await driver.query<{ name: string }>(
    `SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'tx_meta'`
  )
  if (tables.length === 0) return []
  return await driver.query<DirtyTxMeta>(
    `SELECT wallet_id, txid, json(doc) AS doc FROM tx_meta
      WHERE doc ->> '$.fileDirty' = 1`
  )
}

/** How many reads may fail before a salvage settles for what it has. */
const MAX_FAILED_READS = 5000

/** Stands in for the last row's id when nothing readable says what it is. */
const FALLBACK_LAST_ROW = 2 ** 31

export interface SalvagedTxMeta {
  rows: DirtyTxMeta[]
  /** Why some of the table was left behind, if any of it was. */
  lost?: unknown
}

/**
 * Reads the same edits out of a damaged file, as far as it can be read.
 *
 * One damaged page fails any statement that touches it, so a table that will
 * not read whole is read in halves, and those in halves again, until what
 * fails is a single row. Only damage is worked around like this. Any other
 * failure says nothing about the rows, so it is thrown.
 */
export async function salvageDirtyTxMetaRows(
  driver: EdgeSqlDriver
): Promise<SalvagedTxMeta> {
  try {
    return { rows: await readDirtyTxMetaRows(driver) }
  } catch (error: unknown) {
    if (!isUnreadableError(error)) throw error
  }

  const rows: DirtyTxMeta[] = []
  let lost: unknown
  let failures = 0
  // The lowest rows are on top, so they come out first:
  const ranges: Array<[number, number]> = [[1, await readLastMetaRow(driver)]]
  while (failures < MAX_FAILED_READS) {
    const range = ranges.pop()
    if (range == null) break
    const [first, last] = range
    try {
      rows.push(
        ...(await driver.query<DirtyTxMeta>(
          `SELECT wallet_id, txid, json(doc) AS doc FROM tx_meta
            WHERE rowid BETWEEN ? AND ? AND doc ->> '$.fileDirty' = 1`,
          [first, last]
        ))
      )
    } catch (error: unknown) {
      if (!isUnreadableError(error)) throw error
      lost = error
      ++failures
      if (first >= last) continue
      const middle = Math.floor((first + last) / 2)
      ranges.push([middle + 1, last], [first, middle])
    }
  }
  return { rows, lost }
}

/** True when a row cannot be read now, and never will be. */
function isUnreadableError(error: unknown): boolean {
  return isDamagedDatabaseError(error) || /malformed JSON/i.test(String(error))
}

/** The highest `tx_meta` row id, from whichever tree can still say. */
async function readLastMetaRow(driver: EdgeSqlDriver): Promise<number> {
  for (const source of [
    'tx_meta NOT INDEXED',
    'tx_meta INDEXED BY sqlite_autoindex_tx_meta_1'
  ]) {
    try {
      const rows = await driver.query<{ last: number | null }>(
        `SELECT max(rowid) AS last FROM ${source}`
      )
      return rows[0]?.last ?? 0
    } catch (error: unknown) {
      if (!isUnreadableError(error)) throw error
    }
  }
  return FALLBACK_LAST_ROW
}

/**
 * Brings a freshly-opened connection up to the current schema.
 *
 * Every table is rebuildable -- `tx_meta` from the sync repo and `tx_chain`
 * from a network resync -- so a schema change never needs a migration.
 * Anything not at `SCHEMA_VERSION` is dropped and recreated, which is both
 * simpler and less risky than migrating storage that can be reconstructed.
 *
 * The exception is metadata the sync repo does not have yet, which is carried
 * across. The drop, the create and those rows are one transaction, so being
 * interrupted leaves the old database whole.
 */
export async function prepareDatabase(
  driver: EdgeSqlDriver,
  /** Unsaved metadata from a file this one replaces. */
  rescued: DirtyTxMeta[] = [],
  /** Why some of that is missing. Thrown if this is a new file. */
  rescuedError?: Error
): Promise<EdgePrepareResult> {
  const version = await readSchemaVersion(driver)
  if (version === SCHEMA_VERSION) return 'reused'

  const fresh = version === 0 && (await countSchemaObjects(driver)) === 0
  if (fresh && rescuedError != null) throw rescuedError
  // A file that has a schema started out with the rescued rows, if there were
  // any, and may have saved them since:
  const carried = fresh ? rescued : await readDirtyTxMetaRows(driver)

  await driver.batch([
    ...(fresh ? [] : await dropAllStatements(driver)),
    ...schemaStatements.map(sql => ({ sql })),
    // A schema built from scratch is already at every derived table's current
    // version, so record that rather than making the next step rebuild empty
    // tables and report it as a reindex.
    ...derivedTables.map(table => ({
      sql: 'INSERT INTO index_version (name, version) VALUES (?, ?)',
      params: [table.name, table.version]
    })),
    ...carried.map(row => ({
      sql: `INSERT INTO tx_meta (wallet_id, txid, doc) VALUES (?, ?, jsonb(?))
            ON CONFLICT (wallet_id, txid) DO UPDATE SET doc = excluded.doc`,
      params: [row.wallet_id, row.txid, row.doc]
    })),
    { sql: `PRAGMA user_version = ${SCHEMA_VERSION}` }
  ])

  return fresh ? 'created' : 'rebuilt'
}

async function readSchemaVersion(driver: EdgeSqlDriver): Promise<number> {
  const rows = await driver.query<{ user_version: number }>(
    'PRAGMA user_version'
  )
  return rows[0]?.user_version ?? 0
}

async function countSchemaObjects(driver: EdgeSqlDriver): Promise<number> {
  const rows = await driver.query<{ count: number }>(
    `SELECT count(*) count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'`
  )
  return rows[0]?.count ?? 0
}

/**
 * The statements that drop every object this package created. Triggers go
 * first, so that dropping a table cannot fire one against a table that is
 * already gone.
 */
async function dropAllStatements(
  driver: EdgeSqlDriver
): Promise<EdgeSqlStatement[]> {
  const rows = await driver.query<{ type: string; name: string }>(
    `SELECT type, name FROM sqlite_schema
      WHERE type IN ('trigger', 'index', 'view', 'table')
        AND name NOT LIKE 'sqlite_%'`
  )
  const order = ['trigger', 'index', 'view', 'table']
  const sorted = [...rows].sort(
    (a, b) => order.indexOf(a.type) - order.indexOf(b.type)
  )

  return sorted.map(row => ({
    // Identifiers cannot be bound, and these names come from the database's
    // own catalog rather than from anything a caller supplied.
    sql: `DROP ${row.type.toUpperCase()} IF EXISTS "${row.name}"`
  }))
}
