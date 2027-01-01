import { base64 } from 'rfc4648'

import { EdgeLog, EdgeWalletInfo } from '../../types/types'
import { hmacSha256 } from '../../util/crypto/hashes'
import { base58, utf8 } from '../../util/encoding'
import { asEdgeStorageKeys } from '../login/storage-keys'
import {
  EdgeInternalIo,
  EdgeSqlDriver,
  EdgeSqlScope,
  EdgeSqlStatement,
  EdgeSqlValue,
  isDamagedDatabaseError
} from './db-driver'
import { reindexStale } from './db-index'
import { DirtyTxMeta, prepareDatabase, salvageDirtyTxMetaRows } from './db-open'
import { readDefaultIsoFiat } from './fiat-materialize'
import {
  EdgeRateCache,
  openRateCache,
  RATE_DATABASE_NAME,
  RATE_SCHEMA
} from './rate-cache'
import {
  deleteRescuedEdits,
  deleteSavedEdits,
  loadRescuedEdits,
  makeSavedEdits,
  openSavedEdits,
  SavedEdits,
  SavedEditsProblem,
  SavedEditsStore,
  saveRescuedEdits
} from './saved-edits'
import { restoreTxsAside } from './tx-aside'

/**
 * One database file per account, opened on login and closed on logout.
 *
 * Design:
 * https://github.com/EdgeApp/edge-plans/blob/master/2026-09/edge-core-transaction-database.md
 *
 * The file is named from the account's storage wallet id, the same identity
 * the account's local disklet uses, so an account's database sits beside the
 * rest of its device-local state and is removed with it.
 */

/** One transaction, named the only way a reader can look one up. */
export interface EdgeTxRef {
  walletId: string
  txid: string
}

/**
 * Where an account's rows are going for this login.
 *
 * - `file` is the account's own database, which the next login reopens.
 * - `temporary` is a file with a key nobody keeps, deleted at logout.
 * - `none` means there is no SQL at all. The account still opens, so the
 *   user can reach their keys, but no engine can start.
 */
export type EdgeAccountDatabaseStorage = 'file' | 'temporary' | 'none'

export interface EdgeAccountDatabase {
  driver: EdgeSqlDriver
  storage: EdgeAccountDatabaseStorage
  /** The file's name, if there is a file. */
  name?: string
  /** Why this is not the account's own file, when a failure is the reason. */
  openError?: unknown
  /** What went wrong while opening without stopping it, for the login log. */
  openWarnings: string[]
  /** The currency fiat amounts are in, if the user has picked one. */
  defaultIsoFiat: string | undefined
  /**
   * The device's rate cache, on its own connection.
   *
   * Two handles onto it: this one writes, and the account's own connection
   * has it attached read-only for the materialization join. They are separate
   * because the cache is a separate file, and nothing spans the two
   * transactionally.
   */
  rateDriver?: EdgeSqlDriver
  /** Derived tables rebuilt while opening, for the login log. */
  reindexed: string[]

  /**
   * Reports transactions whose stored form changed.
   *
   * Batched and throttled, and carrying identity only. A rate backfill can
   * touch thousands of rows, and one event per row would swamp the bridge --
   * so a reader is told *which* transactions to re-read, not what they now
   * say.
   */
  changed: (refs: EdgeTxRef[]) => void
  onChanged: (f: (refs: EdgeTxRef[]) => void) => () => void

  /** The metadata files that may be newer than their unsaved rows. */
  savedEdits: SavedEdits
  /**
   * The same for the account's own file, in a login that cannot use it. That
   * file still has its unsaved rows, and a later login finds them there.
   */
  ownSavedEdits?: SavedEdits

  /** Whether fiat amounts are still being filled in. */
  fiatBackfill: EdgeBackfillFlag

  close: () => Promise<void>
}

/** How long changes accumulate before a reader hears about them. */
const CHANGE_THROTTLE_MS = 250

/**
 * Collects change reports and delivers them in batches.
 *
 * Deduplicated by identity, because the commonest pattern by far is the same
 * transaction being written twice in a row -- once per asset it touched.
 */
function makeChangeNotifier(): Pick<
  EdgeAccountDatabase,
  'changed' | 'onChanged'
> & { stop: () => void } {
  const listeners = new Set<(refs: EdgeTxRef[]) => void>()
  const pending = new Map<string, EdgeTxRef>()
  let timeout: ReturnType<typeof setTimeout> | undefined

  const flush = (): void => {
    timeout = undefined
    if (pending.size === 0) return
    const refs = [...pending.values()]
    pending.clear()
    for (const listener of listeners) listener(refs)
  }

  return {
    changed(refs) {
      for (const ref of refs) {
        pending.set(`${ref.walletId}\u001f${ref.txid}`, ref)
      }
      if (timeout == null) timeout = setTimeout(flush, CHANGE_THROTTLE_MS)
    },

    onChanged(f) {
      listeners.add(f)
      return () => listeners.delete(f)
    },

    stop() {
      if (timeout != null) clearTimeout(timeout)
      timeout = undefined
      listeners.clear()
      pending.clear()
    }
  }
}

/** Whether a backfill is running, told to whoever listens. */
export interface EdgeBackfillFlag {
  get: () => boolean
  set: (backfilling: boolean) => void
  onChange: (f: (backfilling: boolean) => void) => () => void
}

function makeBackfillFlag(): EdgeBackfillFlag {
  const listeners = new Set<(backfilling: boolean) => void>()
  let current = false

  return {
    get: () => current,
    set(backfilling) {
      if (backfilling === current) return
      current = backfilling
      for (const listener of listeners) listener(backfilling)
    },
    onChange(f) {
      listeners.add(f)
      return () => listeners.delete(f)
    }
  }
}

/**
 * Every database currently open, under a key unique to its open.
 *
 * The core reaches an account's database through `getAccountDatabase`; this
 * map exists so tests can reach it too, since the `EdgeAccount` they hold is
 * a yaob bridge with no path back to core internals. Not keyed by account id,
 * because every context numbers its logins from zero.
 */
export const openAccountDatabases = new Map<string, EdgeAccountDatabase>()
let openCount = 0

/** One account's open, from the moment it starts until logout. */
interface OpenEntry {
  promise: Promise<EdgeAccountDatabase | null>

  /**
   * Set before `promise` resolves, so every continuation of that promise
   * finds it here -- which is what lets a synchronous getter answer without
   * caring which awaiter ran first.
   */
  handle: EdgeAccountDatabase | null

  /** Where `openAccountDatabases` lists it. */
  key: string
}

/**
 * The opens in flight or done, per context and then per account.
 *
 * Per context first, because account ids are only unique within one: every
 * context counts its logins from zero, and a test process runs several.
 */
const openEntries = new WeakMap<EdgeInternalIo, Map<string, OpenEntry>>()

/** Anything that carries the context's `io`: an API input, a pixie input. */
interface IoInput {
  readonly props: { readonly io: EdgeInternalIo }
}

/** One that can also say what went wrong after the account is gone. */
interface LogInput extends IoInput {
  readonly props: { readonly io: EdgeInternalIo; readonly log: EdgeLog }
}

function entriesFor(io: EdgeInternalIo): Map<string, OpenEntry> {
  let entries = openEntries.get(io)
  if (entries == null) {
    entries = new Map()
    openEntries.set(io, entries)
  }
  return entries
}

/**
 * Opens an account's database, once per login.
 *
 * Both the login task and the pixie that owns the close await this, and get
 * the same open. It resolves `null` only when the account logged out while it
 * was opening, in which case the handle it opened has already been closed
 * again, since nothing is left to own it.
 */
export function openAccountDatabaseOnce(
  ai: LogInput,
  accountWalletInfo: EdgeWalletInfo,
  accountId: string,
  opts: OpenAccountDatabaseOptions = {}
): Promise<EdgeAccountDatabase | null> {
  const { io } = ai.props
  const entries = entriesFor(io)
  const existing = entries.get(accountId)
  if (existing != null) return existing.promise

  const entry: OpenEntry = {
    promise: Promise.resolve(null),
    handle: null,
    key: `${accountId}#${++openCount}`
  }
  entry.promise = openAccountDatabase(io, accountWalletInfo, opts).then(
    async database => {
      if (entries.get(accountId) !== entry) {
        await database.close().catch(logCloseError(ai))
        return null
      }
      entry.handle = database
      openAccountDatabases.set(entry.key, database)
      return database
    }
  )
  entries.set(accountId, entry)
  return entry.promise
}

/**
 * An account's open database.
 *
 * The account is emitted only after its database opens, so nothing that
 * reaches here from an account API can find it missing. Throwing rather than
 * returning `undefined` is what makes a read that somehow gets here early a
 * visible bug instead of a silently empty answer.
 */
export function getAccountDatabase(
  ai: IoInput,
  accountId: string
): EdgeAccountDatabase {
  const handle = entriesFor(ai.props.io).get(accountId)?.handle
  if (handle == null) throw new Error('Account database is not open')
  return handle
}

/**
 * An account's open database, or `undefined` once it has closed.
 *
 * For the one reader that runs during logout itself; everything else uses
 * `getAccountDatabase`, where a missing database is a bug worth throwing on.
 */
export function findAccountDatabase(
  ai: IoInput,
  accountId: string
): EdgeAccountDatabase | undefined {
  return entriesFor(ai.props.io).get(accountId)?.handle ?? undefined
}

/**
 * Ends an account's database, for logout.
 *
 * An open still in flight is not waited for: removing its entry is what tells
 * it, when it finishes, that nothing owns it any more.
 */
export function closeAccountDatabase(ai: LogInput, accountId: string): void {
  const entries = entriesFor(ai.props.io)
  const entry = entries.get(accountId)
  if (entry == null) return
  entries.delete(accountId)
  const { handle } = entry
  if (handle == null) return
  openAccountDatabases.delete(entry.key)
  handle.close().catch(logCloseError(ai))
}

/**
 * Reports a failure to close a database nobody is waiting for. A close can
 * also delete the file, so a failure means one may still be on the device.
 */
const logCloseError =
  (ai: LogInput) =>
  (error: unknown): void => {
    ai.props.log.error(
      `Cannot close or delete an account database: ${String(error)}`
    )
  }

/**
 * Makes logout remove what an account deleted from the server leaves on the
 * device: its database, and its saved edits, which are the list, what waits to
 * join it, and its count of failures. The saved edits go even if the database
 * cannot. All of it is still in use until then. If the account has logged out
 * already, it goes now.
 */
export function deleteAccountDatabaseOnLogout(
  ai: LogInput,
  accountId: string,
  accountWalletInfo: EdgeWalletInfo
): void {
  const { io } = ai.props

  async function deleteFiles(close?: () => Promise<void>): Promise<void> {
    try {
      await close?.()
      // By name, since a login on a temporary database still has this file:
      const name = accountDatabaseName(accountWalletInfo.id)
      await io.deleteSqlDatabase?.(name)
      await clearDamageMark(io, name)
    } finally {
      // These go even if the database cannot be closed or deleted. That error
      // matters more than one from here:
      await deleteSavedEdits(savedEditsStore(io, accountWalletInfo)).catch(
        (error: unknown) => {
          ai.props.log.error(
            `Cannot delete the saved edits of an account: ${String(error)}`
          )
        }
      )
    }
  }

  const handle = findAccountDatabase(ai, accountId)
  if (handle == null) {
    deleteFiles().catch(logCloseError(ai))
    return
  }
  const { close } = handle
  handle.close = async () => {
    await deleteFiles(close)
  }
}

/** The database name for an account, from its storage wallet id. */
export function accountDatabaseName(accountWalletId: string): string {
  return base58.stringify(base64.parse(accountWalletId))
}

/**
 * The encryption key for an account's database.
 *
 * Derived from the same `dataKey` that protects the account's sync repo, so
 * the local cache is no weaker than the encrypted files it caches, and so
 * there is no second secret to store, back up or rotate.
 *
 * The `dataKey` is the message here and the constant is the HMAC key, the way
 * `infoKey` is derived. The other way around is `hashStorageWalletFilename`,
 * which names repo files after strings a plugin chooses, so a plugin could
 * publish that value as a file name.
 */
export function accountDatabaseKey(
  accountWalletInfo: EdgeWalletInfo
): Uint8Array {
  const { dataKey } = asEdgeStorageKeys(accountWalletInfo.keys)
  return hmacSha256(dataKey, utf8.parse('txDatabase'))
}

/**
 * Where an account's saved edits are kept, encrypted with a key that comes
 * from its `dataKey`.
 */
function savedEditsStore(
  io: EdgeInternalIo,
  accountWalletInfo: EdgeWalletInfo
): SavedEditsStore {
  const { dataKey } = asEdgeStorageKeys(accountWalletInfo.keys)
  return {
    dataKey: hmacSha256(dataKey, utf8.parse('savedEdits')),
    disklet: io.disklet,
    io,
    path: `savedEdits/${accountDatabaseName(accountWalletInfo.id)}.json`
  }
}

/**
 * Where a login leaves word that an account's file turned out to be damaged.
 *
 * Opening a file reads only its first few pages, so damage further in shows
 * up once a query reaches it, when the file is in use and cannot be replaced.
 * The mark sends the next login down the path that rebuilds it. It is outside
 * the database because a damaged file cannot be trusted to keep it.
 */
const damageMarkPath = (name: string): string => `damagedDatabases/${name}.txt`

async function hasDamageMark(
  io: EdgeInternalIo,
  name: string
): Promise<boolean> {
  try {
    await io.disklet.getText(damageMarkPath(name))
    return true
  } catch (error: unknown) {
    return false
  }
}

async function clearDamageMark(
  io: EdgeInternalIo,
  name: string
): Promise<void> {
  if (!(await hasDamageMark(io, name))) return
  await io.disklet.delete(damageMarkPath(name))
}

/** Marks the account's file for a rebuild once a statement meets damage. */
function markDamage(
  io: EdgeInternalIo,
  name: string,
  database: EdgeAccountDatabase
): EdgeAccountDatabase {
  const { close, driver } = database
  let marking: Promise<void> | undefined

  function check(error: unknown, statements: EdgeSqlStatement[]): void {
    if (marking != null || !isDamagedDatabaseError(error)) return
    // The attached rate cache is another file, which has its own recovery:
    if (statements.some(({ sql }) => sql.includes(`${RATE_SCHEMA}.`))) return
    marking = io.disklet
      .setText(damageMarkPath(name), new Date().toISOString())
      .then(
        () => {},
        () => {
          // The next statement to meet the damage tries again:
          marking = undefined
        }
      )
  }

  async function watch<T>(
    statements: EdgeSqlStatement[],
    run: () => Promise<T>
  ): Promise<T> {
    try {
      return await run()
    } catch (error: unknown) {
      check(error, statements)
      throw error
    }
  }

  return {
    ...database,
    driver: {
      ...driver,
      batch: async statements =>
        await watch(statements, async () => await driver.batch(statements)),
      exec: async statements =>
        await watch(statements, async () => await driver.exec(statements)),
      async query<T>(sql: string, params?: EdgeSqlValue[]): Promise<T[]> {
        return await watch(
          [{ sql }],
          async () => await driver.query<T>(sql, params)
        )
      },
      async queryScoped<T>(
        scope: EdgeSqlScope,
        sql: string,
        params?: EdgeSqlValue[]
      ): Promise<T[]> {
        return await watch(
          [{ sql }],
          async () => await driver.queryScoped<T>(scope, sql, params)
        )
      }
    },
    async close() {
      await close()
      await marking
    }
  }
}

export interface OpenAccountDatabaseOptions {
  /** Leaves the account's file alone and uses a temporary one instead. */
  temporary?: boolean
}

/**
 * Opens an account's database, whatever state the device is in.
 *
 * A login never fails here, because the account's keys are not in this file
 * and a user locked out by a cache cannot reach their money. The choices, in
 * order:
 *
 * 1. The account's own file. One that is damaged, or left behind by an
 *    installation whose key is gone, is deleted and recreated. So is one that
 *    an earlier login found damaged while it was in use. It stays for now if
 *    it has unsaved edits that nothing can place, for want of the saved ones.
 * 2. A temporary file, when the real one fails for any other reason. The real
 *    one is not touched, so a passing problem costs one login its cache.
 * 3. No storage at all. Every query rejects with the original error, which is
 *    what each engine then reports.
 */
export async function openAccountDatabase(
  io: EdgeInternalIo,
  accountWalletInfo: EdgeWalletInfo,
  opts: OpenAccountDatabaseOptions = {}
): Promise<EdgeAccountDatabase> {
  let openError: unknown
  const store = savedEditsStore(io, accountWalletInfo)
  const salvage: Salvage = { rescued: [], store, warnings: [] }
  const savedEdits = await openSavedEdits(store)
  // Without a driver there is no file to come back to:
  const ownSavedEdits = io.makeSqlDriver == null ? undefined : savedEdits

  /** Warns that the list could not be read, whatever was opened. */
  async function warnUnread(
    database: EdgeAccountDatabase
  ): Promise<EdgeAccountDatabase> {
    // Opening the database may have read it after all:
    const warning = await takeSavedEditsWarning(savedEdits, database.driver)
    if (warning != null) database.openWarnings.unshift(warning)
    return database
  }

  if (opts.temporary !== true) {
    try {
      return await warnUnread(
        await openAccountFile(io, accountWalletInfo, salvage, savedEdits)
      )
    } catch (error: unknown) {
      openError = error
    }
  }

  try {
    // The rescued rows may have been saved by an earlier login like this one.
    // The account's own list stays apart, since its file still has the rows:
    const database = await openTemporaryFile(
      io,
      accountWalletInfo,
      salvage,
      savedEdits.copy()
    )
    return await warnUnread({ ...database, openError, ownSavedEdits })
  } catch (error: unknown) {
    const database = makeMissingDatabase(openError ?? error)
    database.openWarnings.push(...salvage.warnings)
    if (openError != null) {
      database.openWarnings.push(
        `cannot open a temporary database either: ${String(error)}`
      )
    }
    return await warnUnread({ ...database, ownSavedEdits })
  }
}

/** Says what is wrong with the list, unless the log has that already. */
export async function takeSavedEditsWarning(
  savedEdits: SavedEdits,
  driver: EdgeSqlDriver
): Promise<string | undefined> {
  const trouble = savedEdits.takeTrouble()
  if (trouble == null) return
  return (
    `cannot read the saved edits: ${String(trouble.error)}` +
    (await describeUnsavedRows(driver, trouble.problem))
  )
}

/**
 * Counts the unsaved edits that may be older than their files, for the log.
 * It names none, since a user may send the log to somebody.
 */
async function describeUnsavedRows(
  driver: EdgeSqlDriver,
  problem: SavedEditsProblem
): Promise<string> {
  const rows = await driver
    .query<{ count: number }>(
      'SELECT COUNT(*) AS count FROM tx_meta WHERE file_dirty = 1'
    )
    .catch(() => [])
  const count = rows[0]?.count ?? 0
  if (count === 0) return ''
  return problem === 'damaged'
    ? `; unsaved edits that may replace newer ones: ${count}`
    : `; unsaved edits that wait for it: ${count}`
}

/**
 * What came out of a damaged file. The temporary database gets it when the
 * account's own file cannot be recreated either.
 */
interface Salvage {
  /** Metadata edits that never reached the sync repo. */
  rescued: DirtyTxMeta[]
  /** Keeps the edits while no database of the account's own has them. */
  store: SavedEditsStore
  warnings: string[]
}

/** Opens the account's own file, recreating it only if it is damaged. */
async function openAccountFile(
  io: EdgeInternalIo,
  accountWalletInfo: EdgeWalletInfo,
  salvage: Salvage,
  savedEdits: SavedEdits
): Promise<EdgeAccountDatabase> {
  const { deleteSqlDatabase } = io
  const name = accountDatabaseName(accountWalletInfo.id)
  const key = accountDatabaseKey(accountWalletInfo)

  // Metadata edits that never reached the sync repo exist only in this file,
  // so whatever is still readable follows the user into the new one:
  const { store, warnings } = salvage
  // An earlier login can have deleted a damaged file and made no new one. If
  // the device will not read what it left, a new file without that could only
  // fill up with older metadata, so it has to wait:
  let isKept = false
  let unreadError: Error | undefined
  try {
    const { rows, damage } = await loadRescuedEdits(store)
    salvage.rescued = rows
    isKept = rows.length > 0 || damage != null
    if (damage != null) {
      warnings.push(`cannot read the rescued metadata: ${String(damage)}`)
    }
  } catch (error: unknown) {
    unreadError = new Error(
      `Cannot read the rescued metadata: ${String(error)}`
    )
  }

  /** The account's own file has the rows now, so the copy can go. */
  async function dropCopy(database: EdgeAccountDatabase): Promise<void> {
    if (!isKept) return
    await deleteRescuedEdits(store).catch((error: unknown) => {
      database.openWarnings.push(
        `cannot delete the rescued metadata: ${String(error)}`
      )
    })
  }

  let salvageError: Error | undefined
  try {
    const database = await openPreparedFile(io, name, key, {
      knownDamaged: await hasDamageMark(io, name),
      rescued: salvage.rescued,
      rescuedError: unreadError,
      savedEdits,
      async onError(driver, error) {
        if (!isDamagedDatabaseError(error)) return
        try {
          const { rows, lost } = await salvageDirtyTxMetaRows(driver)
          // The rows in the file are the newer ones:
          salvage.rescued = [...salvage.rescued, ...rows]
          if (lost != null) {
            warnings.push(`cannot rescue all the metadata: ${String(lost)}`)
          }
        } catch (error: unknown) {
          const message = `cannot rescue unsynced metadata: ${String(error)}`
          warnings.push(message)
          if (!isDamagedDatabaseError(error)) salvageError = new Error(message)
        }
      }
    })
    database.openWarnings.unshift(...warnings)
    await dropCopy(database)
    return markDamage(io, name, database)
  } catch (error: unknown) {
    if (deleteSqlDatabase == null || !isDamagedDatabaseError(error)) throw error
    // The edits may be readable another time, so the file waits for that:
    if (salvageError != null) throw salvageError
    if (unreadError != null) throw unreadError
    // Some of these may have to wait for the list past the end of this login.
    // Until then this file is the only one sure to keep them:
    if (
      salvage.rescued.some(row => !savedEdits.isKnown(row.wallet_id, row.txid))
    ) {
      throw new Error(
        `Cannot say which rescued edits are outdated: ${String(error)}`
      )
    }
    warnings.unshift(
      `recreating a damaged database, with ${salvage.rescued.length} metadata ` +
        `edits rescued: ${String(error)}`
    )
    if (salvage.rescued.length > 0) {
      await saveRescuedEdits(store, salvage.rescued)
      isKept = true
    }
    await deleteSqlDatabase(name)
    // The new file is good either way, but a mark that stays costs the next
    // login another rebuild:
    await clearDamageMark(io, name).catch((error: unknown) => {
      warnings.push(`cannot clear the damage mark: ${String(error)}`)
    })
    const { rescued } = salvage
    const database = await openPreparedFile(io, name, key, {
      rescued,
      savedEdits
    })
    database.openWarnings.unshift(...warnings)
    await dropCopy(database)
    return markDamage(io, name, database)
  }
}

let temporaryCount = 0

/**
 * Opens a file that lasts one login.
 *
 * Its key is random and never stored. The name counts up from one in each
 * process, so a file that a crash left behind is replaced by a later login
 * rather than joined by another.
 */
async function openTemporaryFile(
  io: EdgeInternalIo,
  accountWalletInfo: EdgeWalletInfo,
  salvage: Salvage,
  savedEdits: SavedEdits
): Promise<EdgeAccountDatabase> {
  const { deleteSqlDatabase } = io
  const { rescued, warnings } = salvage
  const name = `${accountDatabaseName(
    accountWalletInfo.id
  )}-temporary${++temporaryCount}`

  if (deleteSqlDatabase != null) await deleteSqlDatabase(name)
  const database = await openPreparedFile(io, name, io.random(32), {
    rescued,
    savedEdits
  })
  database.openWarnings.unshift(...warnings)
  const { close } = database
  database.storage = 'temporary'
  database.close = async () => {
    await close()
    if (deleteSqlDatabase != null) await deleteSqlDatabase(name)
  }
  return database
}

/** Stands in for a database on a device that cannot open one. */
function makeMissingDatabase(openError: unknown): EdgeAccountDatabase {
  const notifier = makeChangeNotifier()
  const refuse = async (): Promise<never> => {
    throw new Error(`Cannot open the account database: ${String(openError)}`)
  }
  return {
    driver: {
      attach: refuse,
      batch: refuse,
      close: async () => {},
      exec: refuse,
      query: refuse,
      queryScoped: refuse
    },
    storage: 'none',
    openError,
    openWarnings: [],
    defaultIsoFiat: undefined,
    reindexed: [],
    changed: notifier.changed,
    onChanged: notifier.onChanged,
    savedEdits: makeSavedEdits(),
    fiatBackfill: makeBackfillFlag(),
    close: async () => notifier.stop()
  }
}

async function openPreparedFile(
  io: EdgeInternalIo,
  name: string,
  key: Uint8Array,
  opts: {
    /** Fails the open the way damage found by opening would. */
    knownDamaged?: boolean
    /** Runs on a failure, before the connection closes. */
    onError?: (driver: EdgeSqlDriver, error: unknown) => Promise<void>
    /** Metadata to start the database with. */
    rescued?: DirtyTxMeta[]
    /** Why there can be more of it, which keeps a new database from starting. */
    rescuedError?: Error
    /** Metadata that may be newer than the unsaved rows in the file. */
    savedEdits: SavedEdits
  }
): Promise<EdgeAccountDatabase> {
  const { makeSqlDriver } = io
  const { savedEdits } = opts
  if (makeSqlDriver == null) throw new Error('no SQL driver')

  const driver = await makeSqlDriver(name, key)
  try {
    if (opts.knownDamaged === true) {
      throw new Error(
        'database disk image is malformed, as an earlier login found'
      )
    }

    // This is also what proves the key was right: the codec only reports a
    // bad key when something reads a page, so an open on its own has not
    // established anything yet.
    await prepareDatabase(driver, opts.rescued, opts.rescuedError)
    const reindexed = await reindexStale(driver)
    const defaultIsoFiat = await readDefaultIsoFiat(driver)
    const notifier = makeChangeNotifier()
    const openWarnings: string[] = []

    // The rows stay where they are when this fails, for the next login:
    try {
      await restoreTxsAside(driver)
    } catch (error: unknown) {
      if (isDamagedDatabaseError(error)) throw error
      openWarnings.push(`cannot undo an interrupted resync: ${String(error)}`)
    }

    // When this fails, each transaction is tried again before it is edited:
    try {
      await savedEdits.settle(driver)
    } catch (error: unknown) {
      if (isDamagedDatabaseError(error)) throw error
      openWarnings.push(`cannot drop outdated edits: ${String(error)}`)
    }

    /*
     * The rate cache is shared and optional. An account that cannot open it
     * works exactly as before, minus fiat amounts -- so a failure here is
     * logged by the caller rather than failing a login.
     */
    let rates: EdgeRateCache | undefined
    try {
      rates = await openRateCache(io, warning => openWarnings.push(warning))
      if (rates != null) await driver.attach(RATE_DATABASE_NAME, RATE_SCHEMA)
    } catch (error: unknown) {
      openWarnings.push(`no fiat rates this session: ${String(error)}`)
      await rates?.close().catch(() => undefined)
      rates = undefined
    }

    return {
      driver,
      storage: 'file',
      name,
      rateDriver: rates?.driver,
      openWarnings,
      defaultIsoFiat,
      reindexed,
      changed: notifier.changed,
      onChanged: notifier.onChanged,
      savedEdits,
      fiatBackfill: makeBackfillFlag(),
      close: async () => {
        notifier.stop()
        await driver.close()
        await rates?.close().catch(() => undefined)
      }
    }
  } catch (error: unknown) {
    await opts.onError?.(driver, error)
    // Do not leak the handle when the check is what failed:
    await driver.close().catch(() => undefined)
    throw error
  }
}
