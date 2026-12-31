import { EdgeIo } from '../../types/types'

/**
 * The internal SQL seam.
 *
 * Design:
 * https://github.com/EdgeApp/edge-plans/blob/master/2026-09/edge-core-transaction-database.md
 *
 * This lives outside `src/types/` on purpose. `EdgeIo` is handed to every
 * plugin through `EdgeCorePluginOptions.io`, and raw SQL there would let a
 * plugin read another wallet's rows, bypassing the wallet-scoped API the
 * plugins are meant to use.
 */

/** The value types that survive a round trip across the native bridge. */
export type EdgeSqlValue = string | number | boolean | null

export interface EdgeSqlStatement {
  sql: string
  params?: EdgeSqlValue[]
}

/** The fence one plugin's query runs under. */
export interface EdgeSqlScope {
  pluginId: string
  /** The plugin's table prefix, `p_<id>_`. */
  walletPrefix: string
  /** The wallet whose transactions the scoped view shows, if any. */
  walletId: string | null
}

export interface EdgeSqlDriver {
  /** Runs statements one at a time. Returns rows changed per statement. */
  exec: (statements: EdgeSqlStatement[]) => Promise<number[]>

  /** Runs one query, returning rows as objects. */
  query: <T>(sql: string, params?: EdgeSqlValue[]) => Promise<T[]>

  /**
   * Runs statements inside a single `BEGIN IMMEDIATE` ... `COMMIT`, rolling
   * the whole batch back on any failure. This is the primary write path: a
   * transaction spanning several driver calls would stay open across arbitrary
   * async JavaScript, and one thrown error would wedge the database.
   */
  batch: (statements: EdgeSqlStatement[]) => Promise<number[]>

  /**
   * Attaches another database by name, read-only, under a schema alias.
   *
   * By name rather than by path, because only the native side knows where
   * databases live -- which is also what keeps a caller from attaching an
   * arbitrary file.
   */
  attach: (name: string, alias: string) => Promise<void>

  /**
   * Runs one query fenced to a plugin and a wallet.
   *
   * One native call: the fence goes on and comes off inside it, so no other
   * caller's statement is ever compiled under a plugin's scope. Enforcement
   * is at statement-compile time, and `edge-sql.h` says what it does and does
   * not protect against.
   */
  queryScoped: <T>(
    scope: EdgeSqlScope,
    sql: string,
    params?: EdgeSqlValue[]
  ) => Promise<T[]>

  close: () => Promise<void>
}

/**
 * Runs work one item at a time, in the order it was handed over.
 *
 * Both drivers use this, for the same reason but against different hazards.
 * React Native dispatches native calls onto a thread pool, so two calls the
 * caller did not await could reach one connection in either order. Node's
 * addon is synchronous, so without this a caller could block the event loop
 * for the length of a large batch. Serializing in JavaScript gives both
 * platforms the same observable behaviour, which is the only way a test on
 * one says anything about the other.
 */
export function makeSerializer(): <T>(task: () => Promise<T>) => Promise<T> {
  let chain: Promise<unknown> = Promise.resolve()

  return async function serialize<T>(task: () => Promise<T>): Promise<T> {
    // The chain must not break on a rejection, or every later call inherits
    // the failure. Each link swallows its own result; the caller gets theirs
    // from the promise returned here.
    const out = chain.then(task, task)
    chain = out.then(
      () => undefined,
      () => undefined
    )
    return await out
  }
}

/** Makes a serializer that keeps a separate queue for each driver. */
export function makeDriverSerializer(): <T>(
  driver: EdgeSqlDriver,
  task: () => Promise<T>
) => Promise<T> {
  const queues = new WeakMap<EdgeSqlDriver, ReturnType<typeof makeSerializer>>()

  return async function serialize(driver, task) {
    const queue = queues.get(driver) ?? makeSerializer()
    queues.set(driver, queue)
    return await queue(task)
  }
}

/**
 * `EdgeIo` widened with the SQL capability. A platform that cannot open a
 * database either leaves these undefined, or supplies a `makeSqlDriver` that
 * always rejects with the reason, as Node does when its addon did not load. So
 * finding one here does not mean it works. Accounts still log in either way,
 * so the user can reach their keys, but nothing that needs a database works.
 */
export interface EdgeInternalIo extends EdgeIo {
  /**
   * `key` is the 32-byte database key. It is a construction parameter rather
   * than a field on the driver, so nothing downstream of this call -- which
   * is everything in `src/core/db/` -- ever holds it.
   */
  makeSqlDriver?: (name: string, key: Uint8Array) => Promise<EdgeSqlDriver>
  deleteSqlDatabase?: (name: string) => Promise<void>
}

/**
 * The two SQL members of an io, as a platform supplies them. Empty where
 * there is no binding at all. One that is there but cannot be used is a
 * `makeSqlDriver` that rejects with the reason.
 */
export type SqlDriverFactory = Pick<
  EdgeInternalIo,
  'makeSqlDriver' | 'deleteSqlDatabase'
>

/** Spells parameters for a native side that takes them as JSON text. */
export function toJsonParams(
  params: EdgeSqlValue[] | undefined
): string | undefined {
  if (params == null || params.length === 0) return undefined
  return JSON.stringify(params)
}

/** Spells statements for a native side that takes them as JSON text. */
export function toJsonStatements(statements: EdgeSqlStatement[]): string {
  return JSON.stringify(
    statements.map(({ sql, params }) => ({ sql, params: params ?? [] }))
  )
}

/**
 * True when SQLite says the bytes on disk are not a database this key opens.
 *
 * These are the messages for `SQLITE_NOTADB` and `SQLITE_CORRUPT`, which is
 * all that crosses the native bridge. Anything else, such as a full disk, a
 * locked file or a missing library, says nothing about the file. Neither does
 * "malformed JSON", which is about one value a statement read.
 */
export function isDamagedDatabaseError(error: unknown): boolean {
  return /file is not a database|database disk image is malformed|malformed database schema/i.test(
    String(error)
  )
}
