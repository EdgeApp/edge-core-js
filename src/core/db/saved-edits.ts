import {
  asArray,
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString
} from 'cleaners'
import { Disklet } from 'disklet'

import { asEdgeBox } from '../../types/server-cleaners'
import { EdgeIo } from '../../types/types'
import { decryptText } from '../../util/crypto/crypto'
import { utf8 } from '../../util/encoding'
import { filterUndefined } from '../../util/filter-undefined'
import {
  asTransactionFile,
  TransactionFile
} from '../currency/wallet/currency-wallet-cleaners'
import { uniqueStrings } from '../currency/wallet/enabled-tokens'
import { listAssetFields } from '../currency/wallet/metadata'
import { encryptDisklet } from '../storage/encrypt-disklet'
import { EdgeSqlDriver, EdgeSqlStatement, makeSerializer } from './db-driver'
import { DirtyTxMeta } from './db-open'
import {
  asEditsHolder,
  asTxMetaEdits,
  readDirtyTxMeta,
  TxMetaEdits
} from './meta-writer'

/**
 * Metadata that reached its file while an older edit may still be waiting in
 * the database.
 *
 * An unsaved row is laid over its file, because an edit normally replaces the
 * row before it goes into the file, which makes the row the newer of the two.
 * When the database would not say what a row held, that order is lost: the row
 * could be older than the file, and writing it out would undo what the user
 * did last. It is lost as well while a login cannot use the account's own
 * database, whose unsaved rows wait there for a later one. This remembers which
 * edits the files already have, so that the row gives them up instead.
 *
 * It is kept beside the database rather than inside it, since it matters just
 * when the database is not working. It names transactions and what was edited
 * in them, so it is encrypted, but it does not hold the text of an edit.
 *
 * A device can fail to read the list as well, and nothing may replace one that
 * could be readable later. What changes in the meantime goes in a second file,
 * which is newer than all of the first, and joins it once that can be read.
 * Once `savedEditsConfig.maxFailures` logins in a row could not read one of
 * them, that one counts as damaged, so the edits that wait do not wait for good.
 */
export interface SavedEdits {
  /** Whether a transaction's row may be older than its file. */
  has: (walletId: string, txid: string) => boolean

  /**
   * Whether `has` can be relied on. It cannot while the device will not read
   * the list, so an unsaved row then has to wait for its file.
   */
  isKnown: (walletId: string, txid: string) => boolean

  /**
   * Says why the list is missing, for the log, but each problem only once. A
   * list that was unread can still turn out to be damaged, long after the login.
   */
  takeTrouble: () => SavedEditsTrouble | undefined

  /**
   * Remembers what a file has just been given. This has effect right away, and
   * rejects if it will not outlast the login so far. `read` then tries again.
   */
  note: (saved: SavedEdit) => Promise<void>

  /**
   * Drops what is known about a row that is getting an edit newer than its
   * file. Without this, a list that is read later would undo that edit. Takes
   * effect and rejects the way `note` does.
   */
  forget: (ref: SavedEditRef) => Promise<void>

  /**
   * Returns the whole list, trying again if the device would not read it, or
   * `undefined` if it still will not. Also stores what could not be stored.
   */
  read: () => Promise<SavedEdit[] | undefined>

  /** Makes a list that starts out the same, and is never stored. */
  copy: () => SavedEdits

  /**
   * What is left to save in an unsaved row, or `undefined` if that is nothing.
   * An empty list of edits means that the row only waits for its other parts,
   * such as the secret of a transaction, to be merged into the file.
   */
  subtract: (
    walletId: string,
    txid: string,
    file: TransactionFile,
    edits: TxMetaEdits | undefined
  ) => { edits?: TxMetaEdits } | undefined

  /**
   * Takes what the files already have out of the unsaved rows, of one
   * transaction or of all of them, and then forgets about it.
   *
   * This has to work before a row gets a newer edit, or the next login would
   * take that for the older one. A row that this version cannot read stays,
   * and so does what is known about it.
   */
  settle: (driver: EdgeSqlDriver, ref?: SavedEditRef) => Promise<void>
}

const asSavedEditRef = asObject({
  walletId: asString,
  txid: asString
})
type SavedEditRef = ReturnType<typeof asSavedEditRef>

const asSavedEdit = asObject({
  ...asSavedEditRef.shape,
  /** Left out when the file was written as a whole. */
  edits: asOptional(asTxMetaEdits)
})
export type SavedEdit = SavedEditRef & Partial<ReturnType<typeof asSavedEdit>>

const asSavedEditsBox = asJSON(asEdgeBox)
const asSavedEditsFile = asJSON(asArray(asSavedEdit))

/** What changed while the list could not be read. */
type PendingFile = ReturnType<typeof asPendingFile>
const asPendingFile = asJSON(
  asObject({
    /** The rows that are newer than anything on the list. */
    forgotten: asArray(asSavedEditRef),
    /** What files have been given since then. */
    saved: asArray(asSavedEdit)
  })
)

/** How many logins in a row could not read each file. */
type Failures = ReturnType<typeof asFailures>
const asFailures = asObject({
  list: asOptional(asNumber, 0),
  pending: asOptional(asNumber, 0)
})
const asFailuresFile = asJSON(asFailures)

export const savedEditsConfig = {
  /** A file is given up by this many logins in a row that cannot read it. */
  maxFailures: 5
}

/** Where a list is kept, encrypted, so the next login finds it. */
export interface SavedEditsStore {
  dataKey: Uint8Array
  disklet: Disklet
  io: EdgeIo
  path: string
}

/**
 * Why a list is missing. One is `unread` if the device would not read it,
 * which can pass, and `damaged` if what it read means nothing, or if it has
 * failed to read for too long.
 */
export type SavedEditsProblem = 'unread' | 'damaged'

export interface SavedEditsTrouble {
  error: unknown
  problem: SavedEditsProblem
}

const makeKey = ({ walletId, txid }: SavedEditRef): string =>
  `${walletId}\u001f${txid}`

const pendingPath = ({ path }: SavedEditsStore): string =>
  path.replace(/\.json$/, '.pending.json')

const failuresPath = ({ path }: SavedEditsStore): string =>
  path.replace(/\.json$/, '.failures.json')

const rescuedPath = ({ path }: SavedEditsStore): string =>
  path.replace(/\.json$/, '.rescued.json')

const rescuedFailuresPath = ({ path }: SavedEditsStore): string =>
  path.replace(/\.json$/, '.rescuedFailures.json')

/**
 * Reads one of the files, if it is there. Rejects if the device will not say.
 *
 * On a phone, a listing that fails looks like an empty one, and leaves out a
 * file that was cut short while it was replaced, which can still be read.
 */
async function readFile(
  store: SavedEditsStore,
  path: string
): Promise<string | Uint8Array | undefined> {
  const { disklet } = store
  const folder = path.slice(0, path.lastIndexOf('/'))

  const read = async (): Promise<string | Uint8Array> => {
    // Some devices refuse to read bytes that are not text as text, which looks
    // like a failing disk until the bytes themselves are read:
    return await disklet
      .getText(path)
      .catch(async () => await disklet.getData(path))
  }

  const listing = await disklet.list(folder)
  if (listing[path] === 'file') return await read()
  if (Object.keys(listing).length === 0) {
    // The account's own login is a file too, so there is always something:
    const root = await disklet.list('')
    if (Object.keys(root).length === 0) {
      throw new Error('The device does not list its files')
    }
    if (root[folder] == null) return
  }
  return await read().catch(() => undefined)
}

/**
 * Reads the list an earlier login left. Rejects if the device will not read
 * it, but only returns the error if there is nothing in it to read.
 */
export async function loadSavedEdits(
  store: SavedEditsStore
): Promise<{ list: SavedEdit[]; damage?: Error }> {
  const { data = [], damage } = await loadFile(
    store,
    store.path,
    asSavedEditsFile
  )
  return { list: data, damage }
}

async function loadFile<T>(
  store: SavedEditsStore,
  path: string,
  cleaner: (raw: unknown) => T
): Promise<{ data?: T; damage?: Error }> {
  const raw = await readFile(store, path)
  if (raw == null) return {}
  try {
    const text = typeof raw === 'string' ? raw : utf8.stringify(raw)
    return {
      data: cleaner(decryptText(asSavedEditsBox(text), store.dataKey))
    }
  } catch (error: unknown) {
    return { damage: new Error(String(error)) }
  }
}

async function saveFile(
  store: SavedEditsStore,
  path: string,
  data: unknown
): Promise<void> {
  const { dataKey, disklet, io } = store
  await encryptDisklet(io, dataKey, disklet).setText(path, JSON.stringify(data))
}

const asRescuedEdits = asJSON(
  asArray(asObject({ wallet_id: asString, txid: asString, doc: asString }))
)

/**
 * Keeps the unsaved rows of a damaged database until a new one has them, since
 * the app can stop, or the device run out of space, in between.
 */
export async function saveRescuedEdits(
  store: SavedEditsStore,
  rows: DirtyTxMeta[]
): Promise<void> {
  await saveFile(store, rescuedPath(store), rows)
}

/**
 * Reads the rows that an earlier login rescued and no database has yet.
 *
 * Rejects while the device will not read them. Once that has gone on for
 * `savedEditsConfig.maxFailures` logins in a row, they count as damaged.
 */
export async function loadRescuedEdits(
  store: SavedEditsStore
): Promise<{ rows: DirtyTxMeta[]; damage?: unknown }> {
  const { disklet } = store
  const path = rescuedFailuresPath(store)
  const asCount = asMaybe(asJSON(asNumber), 0)
  const failures = asCount(await disklet.getText(path).catch(() => '0'))
  try {
    const { data: rows = [], damage } = await loadFile(
      store,
      rescuedPath(store),
      asRescuedEdits
    )
    if (failures > 0) await disklet.delete(path).catch(() => undefined)
    return { rows, damage }
  } catch (error: unknown) {
    if (failures + 1 >= savedEditsConfig.maxFailures) {
      return { rows: [], damage: error }
    }
    await disklet.setText(path, String(failures + 1)).catch(() => undefined)
    throw error
  }
}

export async function deleteRescuedEdits(
  store: SavedEditsStore
): Promise<void> {
  const { disklet } = store
  await disklet.delete(rescuedPath(store))
  await disklet.delete(rescuedFailuresPath(store))
}

/** Forgets the list along with its account. */
export async function deleteSavedEdits(store: SavedEditsStore): Promise<void> {
  const { disklet, path } = store
  await Promise.all(
    [
      path,
      pendingPath(store),
      failuresPath(store),
      rescuedPath(store),
      rescuedFailuresPath(store)
    ].map(async path => await disklet.delete(path))
  )
}

/** Reads the counts that earlier logins left. */
async function loadFailures(store: SavedEditsStore): Promise<Failures> {
  try {
    return asFailuresFile(await store.disklet.getText(failuresPath(store)))
  } catch (error: unknown) {
    return { list: 0, pending: 0 }
  }
}

async function saveFailures(
  store: SavedEditsStore,
  failures: Failures
): Promise<void> {
  const { disklet } = store
  const path = failuresPath(store)
  if (failures.list === 0 && failures.pending === 0) await disklet.delete(path)
  else await disklet.setText(path, JSON.stringify(failures))
}

/** What one of the files has for this login. */
interface FileState<T> {
  data?: T
  /** Why there is no data, unless the file is just not there. */
  problem?: unknown
  /** True while there may be data in it that the device will not read. */
  isUnread: boolean
  /** True once too many logins could not read it, so it counts as damaged. */
  isGivenUp?: boolean
}

async function tryFile<T>(
  store: SavedEditsStore,
  path: string,
  cleaner: (raw: unknown) => T
): Promise<FileState<T>> {
  try {
    const { data, damage } = await loadFile(store, path, cleaner)
    return { data, problem: damage, isUnread: false }
  } catch (error: unknown) {
    return { problem: error, isUnread: true }
  }
}

/** Stops waiting for a file that too many logins could not read. */
function giveUp<T>(state: FileState<T>, failures: number): FileState<T> {
  return state.isUnread && failures >= savedEditsConfig.maxFailures
    ? { ...state, isUnread: false, isGivenUp: true }
    : state
}

/** Opens the list an earlier login left, whatever state it is in. */
export async function openSavedEdits(
  store: SavedEditsStore
): Promise<SavedEdits> {
  const out = makeSavedEdits([], { problem: 'unread', store })
  await out.read()
  return out
}

/** Without a `store`, the list lasts as long as the login. */
export function makeSavedEdits(
  initial: SavedEdit[] = [],
  opts: {
    /** The rows that are newer than a list that could not be read. */
    forgotten?: SavedEditRef[]
    /** Why `initial` lacks the stored list, if it does. */
    problem?: SavedEditsProblem
    /** Another list to copy an unread one from, once that can be read. */
    source?: SavedEdits
    store?: SavedEditsStore
  } = {}
): SavedEdits {
  const { source, store } = opts
  const entries = new Map(initial.map(saved => [makeKey(saved), saved]))
  const forgotten = new Map(
    (opts.forgotten ?? []).map(ref => [makeKey(ref), ref])
  )
  let trouble: SavedEditsTrouble | undefined =
    opts.problem == null
      ? undefined
      : { error: undefined, problem: opts.problem }
  /** The problem that `takeTrouble` has returned last. */
  let takenProblem: SavedEditsProblem | undefined
  /** The stored list. Nothing else changes it while it is unread. */
  let main: FileState<SavedEdit[]> = { isUnread: true }
  /** What came from the second file, which this login then writes itself. */
  let second: FileState<PendingFile> = { isUnread: true }
  /**
   * What is in the second file. Nobody knows until the first try to read it,
   * and an earlier login can have left one beside a list that reads well.
   */
  let pending: 'none' | 'stored' | 'unread' =
    opts.problem === 'unread' ? 'unread' : 'none'
  /** What earlier logins counted, and what the file says by now. */
  let lastFailures: Failures | undefined
  let storedFailures: Failures | undefined
  let isStored = true
  const serialize = makeSerializer()

  const isUnread = (): boolean => trouble?.problem === 'unread'

  /** Puts an older list under this one. */
  function addOlder(list: SavedEdit[]): void {
    for (const saved of list) {
      const key = makeKey(saved)
      if (forgotten.has(key)) continue
      const noted = entries.get(key)
      entries.set(key, noted == null ? saved : mergeSavedEdits(saved, noted))
    }
  }

  /**
   * Stores a list, or rejects if it will not outlast the login.
   *
   * The second file goes first and goes away last. Laying it over the list
   * again changes nothing, so the app can stop between any two of these.
   */
  async function save(next: typeof entries = entries): Promise<void> {
    if (store == null) return
    isStored = false
    if (pending === 'unread') {
      throw new Error('Cannot read the saved edits to change them')
    }
    const saved = [...next.values()]
    if (isUnread() || pending === 'stored') {
      const path = pendingPath(store)
      await saveFile(store, path, { forgotten: [...forgotten.values()], saved })
      pending = 'stored'
    }
    if (!isUnread()) {
      const { disklet, path } = store
      if (saved.length > 0) await saveFile(store, path, saved)
      else await disklet.delete(path)
      if (pending === 'stored') await disklet.delete(pendingPath(store))
      pending = 'none'
    }
    isStored = true
  }

  /**
   * Counts the logins in a row that could not read each file. A login counts
   * once, and not at all if the file reads later on.
   */
  async function countFailures(store: SavedEditsStore): Promise<Failures> {
    const last = (lastFailures ??= await loadFailures(store))
    const stored = (storedFailures ??= last)
    const count = (name: keyof Failures, state: FileState<unknown>): number => {
      if (state.isGivenUp === true) return stored[name]
      return state.isUnread ? last[name] + 1 : 0
    }
    const out = { list: count('list', main), pending: count('pending', second) }
    if (out.list !== stored.list || out.pending !== stored.pending) {
      await saveFailures(store, out).then(
        () => (storedFailures = out),
        () => undefined
      )
    }
    return out
  }

  /** Adds the unread list, if it can be read by now. The caller stores it. */
  async function readAgain(): Promise<void> {
    if (!isUnread()) return
    if (store == null) {
      const list = await source?.read()
      if (list == null) return
      addOlder(list)
      trouble = undefined
      return
    }

    // Both are tried, whatever the other one does, so that each has its count:
    if (pending === 'unread') {
      second = await tryFile(store, pendingPath(store), asPendingFile)
    }
    if (main.data == null) {
      main = await tryFile(store, store.path, asSavedEditsFile)
    }
    const failures = await countFailures(store)
    main = giveUp(main, failures.list)
    second = giveUp(second, failures.pending)

    if (pending === 'unread' && !second.isUnread) {
      const isChanged = entries.size > 0 || forgotten.size > 0
      addOlder(second.data?.saved ?? [])
      for (const ref of second.data?.forgotten ?? []) {
        forgotten.set(makeKey(ref), ref)
      }
      const isThere = second.data != null || second.problem != null
      pending = isThere ? 'stored' : 'none'
      if (isChanged) isStored = false
    }

    const problems = [second.problem, main.problem].filter(
      problem => problem != null
    )
    const error =
      problems.length > 1 ? problems.map(String).join('; ') : problems[0]
    // The second file is newer, so the list cannot be used without it:
    if (second.isUnread || main.isUnread) {
      trouble = { error, problem: 'unread' }
      return
    }
    // A list whose second file was given up may undo an edit that is still
    // waiting in its row, but with no list, older rows would undo every newer
    // file:
    addOlder(main.data ?? [])
    trouble = error == null ? undefined : { error, problem: 'damaged' }
    // A file that was given up may still read in a later login, so it stays
    // until there is a change to store:
    const isGivenUp = second.isGivenUp === true || main.isGivenUp === true
    if (pending === 'stored' && !isGivenUp) isStored = false
  }

  const out: SavedEdits = {
    takeTrouble() {
      if (trouble?.problem === takenProblem) return
      takenProblem = trouble?.problem
      return trouble
    },

    has: (walletId, txid) => entries.has(makeKey({ walletId, txid })),

    isKnown: (walletId, txid) =>
      !isUnread() || forgotten.has(makeKey({ walletId, txid })),

    async note(saved) {
      const key = makeKey(saved)
      entries.set(key, mergeSavedEdits(entries.get(key), saved))
      await serialize(async () => {
        await readAgain()
        await save()
      })
    },

    async forget(ref) {
      const key = makeKey(ref)
      const isListed = entries.delete(key)
      forgotten.set(key, ref)
      await serialize(async () => {
        await readAgain()
        if (isListed || trouble != null || !isStored) await save()
      })
    },

    async read() {
      if (isUnread() || !isStored) {
        await serialize(async () => {
          await readAgain()
          if (!isStored) await save().catch(() => undefined)
        })
      }
      return isUnread() ? undefined : [...entries.values()]
    },

    copy: () =>
      makeSavedEdits([...entries.values()], {
        forgotten: [...forgotten.values()],
        problem: trouble?.problem,
        source: out
      }),

    subtract(walletId, txid, file, edits) {
      const saved = entries.get(makeKey({ walletId, txid }))
      return saved == null ? { edits } : subtractEdits(file, edits, saved.edits)
    },

    async settle(driver, ref) {
      await out.read()
      if (entries.size === 0) return
      const key = ref == null ? undefined : makeKey(ref)
      if (key != null && !entries.has(key)) return

      await serialize(async () => {
        const settled = new Map<string, SavedEdit>()
        const statements: EdgeSqlStatement[] = []
        for (const [entryKey, saved] of entries) {
          if (key != null && key !== entryKey) continue
          const { walletId, txid } = saved
          const [row] = await readDirtyTxMeta(driver, walletId, txid)
          if (row != null) {
            const file = asMaybe(asTransactionFile)(row.doc)
            const holder = asMaybe(asEditsHolder)(row.doc)
            if (file == null || holder == null) continue
            const left = subtractEdits(file, holder.edits, saved.edits)
            statements.push(...replaceEdits(walletId, txid, row.doc, left))
          }
          settled.set(entryKey, saved)
        }
        if (statements.length > 0) await driver.batch(statements)
        if (settled.size === 0) return

        // Something else may have been noted meanwhile:
        const next = new Map(
          [...entries].filter(([key, saved]) => settled.get(key) !== saved)
        )
        await save(next)
        for (const [key, saved] of settled) {
          if (entries.get(key) === saved) entries.delete(key)
        }
      })
    }
  }
  return out
}

function mergeSavedEdits(
  last: SavedEdit | undefined,
  saved: SavedEdit
): SavedEdit {
  if (last == null || saved.edits == null) return saved
  if (last.edits == null) return last
  const tokens = { ...last.edits.tokens }
  for (const [key, fields] of Object.entries(saved.edits.tokens)) {
    tokens[key] = uniqueStrings([...(tokens[key] ?? []), ...fields])
  }
  return {
    ...saved,
    edits: {
      tokens,
      savedAction: last.edits.savedAction || saved.edits.savedAction
    }
  }
}

/** Takes the edits a file already has from the ones a row holds. */
function subtractEdits(
  file: TransactionFile,
  edits: TxMetaEdits | undefined,
  /** Left out when the file has every edit. */
  saved: TxMetaEdits | undefined
): { edits?: TxMetaEdits } | undefined {
  const left: TxMetaEdits = { tokens: {}, savedAction: false }
  if (saved != null) {
    const { tokens, savedAction } = edits ?? listFileEdits(file)
    left.savedAction = savedAction && !saved.savedAction
    for (const [key, fields] of Object.entries(tokens)) {
      const savedFields = saved.tokens[key] ?? []
      const fieldsLeft = fields.filter(field => !savedFields.includes(field))
      if (fieldsLeft.length > 0) left.tokens[key] = fieldsLeft
    }
  }

  // A list of edits cannot say whether the synced file has the other parts, so
  // a row with some has to stay until the two are merged:
  const isDone =
    isEmptyEdits(left) && Object.keys(listFixedParts(file)).length === 0
  return isDone ? undefined : { edits: left }
}

/** True for a list with no edit on it. */
export function isEmptyEdits(edits: TxMetaEdits): boolean {
  return (
    !edits.savedAction &&
    Object.values(edits.tokens).every(fields => fields.length === 0)
  )
}

/**
 * The parts a file has that no edit can change, such as the secret of a
 * transaction.
 */
export function listFixedParts(
  file: TransactionFile
): Partial<TransactionFile> {
  const {
    txid,
    internal,
    creationDate,
    currencies,
    tokens,
    savedAction,
    ...fixed
  } = file
  return filterUndefined(fixed)
}

/** Names everything in a file that an edit could have changed. */
function listFileEdits(file: TransactionFile): TxMetaEdits {
  const tokens: TxMetaEdits['tokens'] = {}
  for (const [tokenId, { assetAction, metadata }] of file.tokens) {
    tokens[tokenId ?? ''] = listAssetFields(metadata, assetAction)
  }
  return { tokens, savedAction: file.savedAction != null }
}

/** Changes what an unsaved row still has to save. */
function replaceEdits(
  walletId: string,
  txid: string,
  doc: unknown,
  left: { edits?: TxMetaEdits } | undefined
): EdgeSqlStatement[] {
  const out: EdgeSqlStatement[] = [
    {
      sql: 'UPDATE tx_meta SET doc = jsonb(?) WHERE wallet_id = ? AND txid = ?',
      params: [
        JSON.stringify({
          // As it is, since another version may have fields this one drops:
          ...Object(doc),
          edits: left?.edits,
          fileDirty: left == null ? 0 : 1
        }),
        walletId,
        txid
      ]
    }
  ]
  // The rest of the row is no newer, so the next login copies the file:
  if (left == null) {
    out.push({
      sql: 'UPDATE wallet SET meta_hash = NULL WHERE wallet_id = ?',
      params: [walletId]
    })
  }
  return out
}
