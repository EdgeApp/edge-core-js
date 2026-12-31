import { base64 } from 'rfc4648'

import { EdgeTableSpec } from '../../types/types'
import { base58, utf8 } from '../../util/encoding'
import {
  EdgeSqlDriver,
  EdgeSqlStatement,
  makeDriverSerializer
} from './db-driver'
import { upsertWalletRow, walletRowStatement } from './wallet-store'

/**
 * Plugin-owned tables.
 *
 * **The wallet is in the table name, so there is no wallet column.** A wallet
 * id repeated in every row and every index of a 20,000-address table inflates
 * it by about 160%, and even an integer surrogate costs about 7% plus a
 * mapping to maintain. One table per wallet per declared name pays neither.
 *
 * Two things follow, and both are simplifications. Fencing a plugin becomes a
 * name check -- there is no wallet column to constrain and no scoped view to
 * write. And deleting a wallet becomes `DROP TABLE` rather than a large
 * `DELETE` competing with live readers for the write lock.
 *
 * What it costs is schema size: a 194-wallet account reaches roughly 1,550
 * schema objects. That is the trade.
 */

/** How many characters of the wallet id normally name a table. */
const PREFIX_LENGTH = 8

/** A plugin never writes a table name; the core resolves one from the scope. */
export function tableName(prefix: string, table: string): string {
  return `${prefix}${table}`
}

/**
 * The prefix naming one wallet's tables.
 *
 * base58 of the wallet id, the same encoding the database file is named with,
 * so a table and its file are recognisably the same wallet.
 *
 * `taken` is every prefix already in use. Eight characters of base58 is 47
 * bits, so a clash is astronomically unlikely -- but the core knows every
 * wallet id in the account, so it costs nothing to lengthen the prefix rather
 * than let two wallets share a table.
 */
export function walletTablePrefix(
  walletId: string,
  taken: Iterable<string> = []
): string {
  const full = encodeWalletId(walletId)
  const used = new Set(taken)

  for (
    let length = Math.min(PREFIX_LENGTH, full.length);
    length <= full.length;
    ++length
  ) {
    const prefix = `p_${full.slice(0, length)}_`
    if (!used.has(prefix)) return prefix
  }
  throw new Error(`Cannot find a free table prefix for wallet ${walletId}`)
}

/**
 * The wallet id as base58, the way the database file is named.
 *
 * Real wallet ids are base64 keys. A caller that passes something else -- a
 * test fixture, usually -- still gets a stable, distinct prefix rather than a
 * thrown error from the decoder.
 */
function encodeWalletId(walletId: string): string {
  try {
    return base58.stringify(base64.parse(walletId))
  } catch (error) {
    return base58.stringify(utf8.parse(walletId))
  }
}

/** Reads a document path as SQL. Paths are `$.`-rooted, as JSON1 spells them. */
export function pathExpression(path: string): string {
  if (!path.startsWith('$.')) {
    throw new Error(`A document path must start with "$.": ${path}`)
  }
  const quoted = path.replace(/'/g, "''")
  return `doc ->> '${quoted}'`
}

/**
 * Validates a name the core is about to interpolate into DDL.
 *
 * Table and index names cannot be bound as parameters, so they are checked
 * against a character set instead of escaped. A plugin supplies these.
 */
function assertSafeName(name: string, what: string): void {
  if (!/^[a-z][a-z0-9_]*$/i.test(name)) {
    throw new Error(`Invalid ${what} name: ${JSON.stringify(name)}`)
  }
}

function assertSafePath(path: string): void {
  if (!path.startsWith('$.')) {
    throw new Error(`An index path must start with "$.": ${path}`)
  }
}

/**
 * The statements that create one wallet's tables from a declaration.
 *
 * `existing` is the SQL of each index already there, by name. An index whose
 * declaration has changed is rebuilt from the rows, and one no longer
 * declared is dropped. The rows themselves are never touched.
 */
export function defineTableStatements(
  prefix: string,
  spec: EdgeTableSpec,
  existing: Map<string, string> = new Map()
): EdgeSqlStatement[] {
  const out: EdgeSqlStatement[] = []

  for (const table of Object.keys(spec.tables)) {
    assertSafeName(table, 'table')
    const definition = spec.tables[table]
    const name = tableName(prefix, table)

    if (definition.key.length === 0) {
      throw new Error(`Table ${table} declares no key`)
    }
    for (const path of definition.key) assertSafeName(path, 'key field')

    // The key is a stored column rather than a generated one, because SQLite
    // will not accept a generated column in a PRIMARY KEY. The core fills it
    // from the document on every write, so the two cannot diverge.
    out.push({
      sql: `CREATE TABLE IF NOT EXISTS "${name}" (
              key TEXT NOT NULL,
              doc BLOB NOT NULL,
              PRIMARY KEY (key)
            )`
    })
  }

  const declared = declaredIndexes(prefix, spec)
  for (const [indexName, sql] of existing) {
    if (declared.get(indexName) === sql) declared.delete(indexName)
    else out.push({ sql: `DROP INDEX "${indexName}"` })
  }
  for (const sql of declared.values()) out.push({ sql })

  return out
}

/** The SQL that makes each index a declaration asks for, by index name. */
function declaredIndexes(
  prefix: string,
  spec: EdgeTableSpec
): Map<string, string> {
  const declared = new Map<string, string>()

  for (const table of Object.keys(spec.tables)) {
    const definition = spec.tables[table]
    const name = tableName(prefix, table)
    const indexes = definition.indexes ?? {}
    for (const index of Object.keys(indexes)) {
      assertSafeName(index, 'index')
      const { paths, unique = false } = indexes[index]
      if (paths.length === 0) {
        throw new Error(`Index ${index} on ${table} names no paths`)
      }
      for (const path of paths) assertSafePath(path)

      // Spelled the way SQLite records it, so the two compare as text:
      const indexName = `${name}_${index.toLowerCase()}_idx`
      declared.set(
        indexName,
        `CREATE ${
          unique ? 'UNIQUE ' : ''
        }INDEX "${indexName}" ON "${name}" (${paths
          .map(pathExpression)
          .join(', ')})`
      )
    }
  }
  return declared
}

/** A LIKE pattern matching every name that starts with a prefix. */
const startsWith = (prefix: string): string =>
  `${prefix.replace(/[%_]/g, '\\$&')}%`

/** Each prefix's indexes, as the SQL that made each one, by name. */
type IndexCatalog = Map<string, Map<string, string>>

const indexCatalogs = new WeakMap<EdgeSqlDriver, Promise<IndexCatalog>>()

/**
 * Every plugin index on a connection, read once.
 *
 * The catalog has no index of its own, and every wallet declares its tables at
 * every login, so reading it for each of them would cost the square of their
 * number. Only this file makes plugin indexes, and it records what it does
 * here once that has committed.
 */
async function readIndexCatalog(driver: EdgeSqlDriver): Promise<IndexCatalog> {
  let catalog = indexCatalogs.get(driver)
  if (catalog == null) {
    catalog = queryIndexCatalog(driver)
    indexCatalogs.set(driver, catalog)
    catalog.catch(() => indexCatalogs.delete(driver))
  }
  return await catalog
}

async function queryIndexCatalog(driver: EdgeSqlDriver): Promise<IndexCatalog> {
  const rows = await driver.query<{ name: string; sql: string }>(
    `SELECT name, sql FROM sqlite_schema
      WHERE type = 'index' AND sql IS NOT NULL AND name LIKE 'p\\_%' ESCAPE '\\'`
  )
  const out: IndexCatalog = new Map()
  for (const { name, sql } of rows) {
    // base58 has no underscore, so the second one ends the prefix:
    const prefix = name.slice(0, name.indexOf('_', 2) + 1)
    const indexes = out.get(prefix) ?? new Map<string, string>()
    indexes.set(name, sql)
    out.set(prefix, indexes)
  }
  return out
}

/** The tables a prefix owns, read from the database's own catalog. */
async function existingTables(
  driver: EdgeSqlDriver,
  prefix: string
): Promise<string[]> {
  const rows = await driver.query<{ name: string }>(
    `SELECT name FROM sqlite_schema
      WHERE type = 'table' AND name LIKE ? ESCAPE '\\'`,
    [startsWith(prefix)]
  )
  return rows.map(row => row.name)
}

export interface DefineTablesResult {
  prefix: string
  /** True when a version change dropped the wallet's tables. */
  rebuilt: boolean
}

/**
 * Whose tables these are.
 *
 * A wallet's live in its account's database and are registered in `wallet`;
 * a plugin's own live in the device's plugins database and are registered in
 * `plugin`. Everything else about them -- the prefix, the fence, the rebuild
 * on a new version -- is the same, so it is one implementation with the
 * registry as a parameter.
 */
export type TableOwner = 'wallet' | 'plugin'

interface OwnerRow {
  id: string
  prefix: string
  table_version: number | null
}

async function ownerRows(
  driver: EdgeSqlDriver,
  owner: TableOwner
): Promise<OwnerRow[]> {
  return await driver.query<OwnerRow>(
    owner === 'wallet'
      ? 'SELECT wallet_id AS id, prefix, table_version FROM wallet'
      : 'SELECT plugin_id AS id, prefix, table_version FROM plugin'
  )
}

/**
 * Registers an owner's prefix, and the table version when one is given.
 *
 * A wallet row carries more than its tables, so it goes through the upsert
 * that writes only the columns it is handed.
 */
function ownerRowStatement(
  owner: TableOwner,
  id: string,
  prefix: string,
  pluginId: string,
  tableVersion?: number | null
): EdgeSqlStatement {
  if (owner === 'wallet') {
    return walletRowStatement(id, prefix, {
      pluginId,
      ...(tableVersion !== undefined ? { tableVersion } : {})
    })
  }
  return tableVersion === undefined
    ? {
        sql: `INSERT INTO plugin (plugin_id, prefix) VALUES (?, ?)
              ON CONFLICT (plugin_id) DO NOTHING`,
        params: [id, prefix]
      }
    : {
        sql: `INSERT INTO plugin (plugin_id, prefix, table_version)
              VALUES (?, ?, ?)
              ON CONFLICT (plugin_id) DO UPDATE SET
                table_version = excluded.table_version`,
        params: [id, prefix, tableVersion]
      }
}

/**
 * Reserves an owner's table prefix, without creating any tables.
 *
 * Separate from `defineTables` because a handle needs a prefix the moment it
 * exists, while tables only appear when the plugin declares them -- and a
 * wallet whose plugin declares none still writes transactions.
 */
export async function ensureOwnerPrefix(
  driver: EdgeSqlDriver,
  owner: TableOwner,
  id: string,
  pluginId: string
): Promise<string> {
  if (owner === 'wallet') {
    return await upsertWalletRow(driver, id, { pluginId })
  }
  return await serializeOwners(driver, async () => {
    const rows = await ownerRows(driver, owner)
    const mine = rows.find(row => row.id === id)
    if (mine != null) return mine.prefix
    const prefix = walletTablePrefix(
      id,
      rows.map(row => row.prefix)
    )
    await driver.exec([ownerRowStatement(owner, id, prefix, pluginId)])
    return prefix
  })
}

// Plugin ids are readable, so two of them can start with the same letters and
// ask for the same prefix. The second has to see the first one's row, and a
// second declaration has to see the indexes that the first one created:
const serializeOwners = makeDriverSerializer()

/**
 * Creates one wallet's tables, the first time that wallet's engine starts.
 *
 * A version change **drops the wallet's tables and recreates them empty**. The
 * core cannot migrate a document shape it does not understand, and a plugin
 * that changed its storage can always refill it from the chain -- so losing
 * the cache is the honest outcome, and the return value says it happened.
 *
 * An index is derived from the rows, so changing one needs no new version:
 * the declared indexes are compared with the ones that exist, and only the
 * differences are rebuilt. A release that only adds an index therefore does
 * not send every wallet back to the network for its history.
 *
 * Creating a wallet issues DDL against a live database. SQLite re-prepares
 * cached statements transparently when the schema changes, so this is safe
 * while other wallets are reading.
 */
export async function defineTables(
  driver: EdgeSqlDriver,
  opts: {
    /** Whose tables; a wallet's unless said otherwise. */
    owner?: TableOwner
    /** The wallet id, or for a plugin's own tables the plugin id. */
    walletId: string
    pluginId: string
    spec: EdgeTableSpec
  }
): Promise<DefineTablesResult> {
  const { owner = 'wallet', walletId: id, pluginId, spec } = opts

  return await serializeOwners(driver, async () => {
    const rows = await ownerRows(driver, owner)
    const mine = rows.find(row => row.id === id)
    const prefix =
      mine?.prefix ??
      walletTablePrefix(
        id,
        rows.map(row => row.prefix)
      )

    const rebuilt =
      mine?.table_version != null && mine.table_version !== spec.version
    const statements: EdgeSqlStatement[] = []

    if (rebuilt) {
      for (const name of await existingTables(driver, prefix)) {
        statements.push({ sql: `DROP TABLE IF EXISTS "${name}"` })
      }
    }

    // Dropping a table takes its indexes with it, so a rebuild starts clean:
    const catalog = await readIndexCatalog(driver)
    const indexes = rebuilt ? undefined : catalog.get(prefix)
    statements.push(
      ...defineTableStatements(prefix, spec, indexes),
      ownerRowStatement(owner, id, prefix, pluginId, spec.version)
    )

    await driver.batch(statements)
    catalog.set(prefix, declaredIndexes(prefix, spec))
    return { prefix, rebuilt }
  })
}

/**
 * Removes every table an owner has.
 *
 * The registry row stays. A wallet's row also carries the wallet's boot
 * state and the account's state for it, which outlive whatever the plugin
 * kept; only `table_version` goes, so the next `defineTables` creates the
 * tables fresh rather than calling it a rebuild.
 */
export async function dropWalletTables(
  driver: EdgeSqlDriver,
  walletId: string,
  owner: TableOwner = 'wallet'
): Promise<void> {
  const rows = await ownerRows(driver, owner)
  const mine = rows.find(row => row.id === walletId)
  if (mine == null) return

  const { prefix } = mine
  const names = await existingTables(driver, prefix)
  const catalog = await readIndexCatalog(driver)
  await driver.batch([
    ...names.map(name => ({ sql: `DROP TABLE IF EXISTS "${name}"` })),
    owner === 'wallet'
      ? walletRowStatement(walletId, prefix, { tableVersion: null })
      : {
          sql: 'UPDATE plugin SET table_version = NULL WHERE plugin_id = ?',
          params: [walletId]
        }
  ])
  catalog.delete(prefix)
}
