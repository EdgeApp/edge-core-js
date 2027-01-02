import {
  asArray,
  asCodec,
  asDate,
  asNumber,
  asObject,
  asOptional,
  asString,
  Cleaner,
  uncleaner
} from 'cleaners'
import { Disklet, justFiles } from 'disklet'
import { base64 } from 'rfc4648'

import { fixUsername } from '../../client-side'
import {
  asBase32,
  asBase64,
  asEdgeBox,
  asEdgePendingVoucher,
  asEdgeSnrp
} from '../../types/server-cleaners'
import { EdgeBox, EdgeSnrp } from '../../types/server-types'
import { EdgeIo, EdgeLog, EdgePendingVoucher } from '../../types/types'
import { verifyData } from '../../util/crypto/verify'
import { base58 } from '../../util/encoding'
import { ApiInput } from '../root-pixie'
import { searchTree } from './login'
import { parseLoginPath, sortLoginPaths } from './login-paths'
import {
  asAsideBox,
  asAsideOtpKey,
  AsideBox,
  AsideOtpKey,
  asStoredKeyBox,
  asUnlistedKeyBox,
  mergeCreatedStash,
  mergeOlderStash,
  StoredKeyBox,
  UnlistedKeyBox
} from './stored-keys'

/**
 * The login data we store on disk.
 */
export interface LoginStash {
  // Identity:
  appId: string
  created?: Date
  lastLogin?: Date
  loginId: Uint8Array
  syncToken?: string
  userId?: Uint8Array
  username?: string

  // 2-factor:
  otpKey?: Uint8Array
  otpResetDate?: Date
  otpTimeout?: number
  pendingVouchers: EdgePendingVoucher[]
  voucherId?: string
  voucherAuth?: Uint8Array

  // Return logins:
  loginAuthBox?: EdgeBox
  parentBox?: EdgeBox

  // Password login:
  passwordAuthBox?: EdgeBox
  passwordAuthSnrp?: EdgeSnrp
  passwordBox?: EdgeBox
  passwordKeySnrp?: EdgeSnrp

  // PIN v2 login:
  pin2Key?: Uint8Array
  pin2TextBox?: EdgeBox

  /**
   * True if the user has turned off PIN login in duress mode.
   * This is only kept in memory. It lasts until the first full answer
   * from the server after duress mode, or until duress mode starts again.
   */
  fakePinDisabled?: boolean

  // Recovery v2 login:
  recovery2Key?: Uint8Array

  // Keys and assorted goodies:
  children?: LoginStash[]
  keyBoxes?: StoredKeyBox[]
  mnemonicBox?: EdgeBox
  rootKeyBox?: EdgeBox
  syncKeyBox?: EdgeBox
  wipChange?: LoginStash

  /** Stored keys that are not in the server's list. */
  unlistedKeyBoxes?: UnlistedKeyBox[]

  /** How many keys the server has, but leaves out of its list. */
  leftOutKeys?: number

  /** Keys that are no longer part of the login. Nothing uses these. */
  asideBoxes?: AsideBox[]

  /**
   * Stored children that are not in the server's list.
   * Nothing uses these until the server lists them again.
   */
  asideChildren?: LoginStash[]

  /** 2FA keys that are no longer part of the login. Nothing uses these. */
  asideOtpKeys?: AsideOtpKey[]
}

/**
 * Login files that `loadStashes` could not read.
 */
const unreadPaths = new WeakMap<Disklet, Set<string>>()

/**
 * The newest file for each root login, which is the one to write to.
 * This is normally `logins/<loginId>.json`, but if nothing can open that file,
 * we leave it alone and use `logins/<loginId>-<date>.json` instead.
 */
const newestPaths = new WeakMap<Disklet, Map<string, string>>()

/**
 * Extra copies of login files, which nothing loads. `writeStash` puts files
 * we could not read here before replacing them, and `saveStash` puts a new
 * login here if its file belongs to the next context.
 */
const UNREAD_FOLDER = 'loginsUnread'

/**
 * Reads all login stashes from disk.
 */
export async function loadStashes(
  disklet: Disklet,
  log: EdgeLog
): Promise<LoginStash[]> {
  let out: LoginStash[] = []
  const unread = new Set<string>()
  unreadPaths.set(disklet, unread)
  const newest = new Map<string, string>()
  newestPaths.set(disklet, newest)

  // The newest files come last, so they win over the older ones:
  const paths = await disklet.list('logins').then(justFiles)
  for (const path of sortLoginPaths(paths)) {
    const { date, id } = parseLoginPath(path)
    if (id !== '') newest.set(id, path)
    try {
      let stash = asLoginStash(JSON.parse(await disklet.getText(path)))
      const { loginId } = stash
      const older = out.filter(old => verifyData(old.loginId, loginId))
      if (date > 0 && older.length > 0) {
        log.warn(`Merging an older login file into ${path}`)
        for (const old of older) stash = mergeOlderStash(stash, old)
        out = out.filter(old => !older.includes(old))
      }
      out.push(stash)
    } catch (error: unknown) {
      log.error(`Could not load ${path}: ${String(error)}`)
      unread.add(path)
    }
  }
  return out
}

// The last pending write for each root login:
const stashQueues = new WeakMap<EdgeIo, Map<string, Promise<void>>>()

/**
 * Runs a task once all the earlier tasks for the same root login are done.
 * This way, each change to a login starts from the result of the last one.
 */
function queueStashTask<T>(
  ai: ApiInput,
  rootLoginId: Uint8Array,
  task: () => Promise<T>
): Promise<T> {
  const { io } = ai.props
  const queue = stashQueues.get(io) ?? new Map<string, Promise<void>>()
  stashQueues.set(io, queue)

  const id = base58.stringify(rootLoginId)
  const previous = queue.get(id) ?? Promise.resolve()
  const out = previous.then(task)

  // Only the caller sees a failure. The next task still runs:
  const done = (): void => {
    if (queue.get(id) === tail) queue.delete(id)
  }
  const tail: Promise<void> = out.then(done, done)
  queue.set(id, tail)
  return out
}

/** Tests override this to run quickly. */
export const closeConfig = {
  /** How long a closing context waits for the server. */
  waitMs: 5000
}

// Changes we have sent to the server, but not finished yet:
const loginChanges = new WeakMap<EdgeIo, Set<Promise<unknown>>>()

/**
 * Runs a change that a closing context should wait for.
 * Use this for requests that change something on the server.
 * Ones that only read do not need it, since the next sync can repeat them.
 */
export async function runLoginChange<T>(
  ai: ApiInput,
  change: () => Promise<T>
): Promise<T> {
  const { io } = ai.props
  const running = loginChanges.get(io) ?? new Set()
  loginChanges.set(io, running)

  const out = change()
  running.add(out)
  return await out.finally(() => running.delete(out))
}

/**
 * Waits for any changes that are still running, but not forever.
 */
export async function finishLoginChanges(io: EdgeIo): Promise<void> {
  const running = loginChanges.get(io)
  if (running == null || running.size === 0) return

  // More changes can start while we wait:
  async function waitForChanges(): Promise<void> {
    const changes = [...(loginChanges.get(io) ?? [])]
    if (changes.length === 0) return
    await Promise.all(changes.map(change => change.catch(() => {})))
    await waitForChanges()
  }

  let timeout: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    waitForChanges(),
    new Promise(resolve => {
      timeout = setTimeout(resolve, closeConfig.waitMs)
    })
  ])
  if (timeout != null) clearTimeout(timeout)
}

/**
 * Waits for any writes that have already started.
 */
export async function finishStashWrites(io: EdgeIo): Promise<void> {
  await Promise.all(stashQueues.get(io)?.values() ?? [])
}

/**
 * Removes any login stash that may be stored for the given username.
 */
export async function removeStash(
  ai: ApiInput,
  loginId: Uint8Array
): Promise<void> {
  const { dispatch, io, log } = ai.props

  await queueStashTask(ai, loginId, async () => {
    checkOpen(ai)
    const id = base58.stringify(loginId)
    const paths = await io.disklet.list('logins').then(justFiles)
    let remaining: string | undefined
    for (const path of sortLoginPaths(paths)) {
      // We may not be able to read this login's own files,
      // and older files can have other names:
      if (parseLoginPath(path).id !== id) {
        try {
          const stash = asLoginStash(JSON.parse(await io.disklet.getText(path)))
          if (!verifyData(stash.loginId, loginId)) continue
        } catch (error: unknown) {
          continue
        }
      }

      // The user can forget the account even if its file won't go away:
      try {
        await io.disklet.delete(path)
      } catch (error: unknown) {
        log.warn(`Could not delete ${path}: ${String(error)}`)
        if (parseLoginPath(path).id === id) remaining = path
        continue
      }
      unreadPaths.get(io.disklet)?.delete(path)
    }

    // The next login can use the normal name again, unless a dated file
    // is still there, since that would win over it:
    const newest = newestPaths.get(io.disklet)
    if (remaining == null) newest?.delete(id)
    else newest?.set(id, remaining)

    // Remove any extra copies:
    const prefix = `${UNREAD_FOLDER}/${id}-`
    const copies = await io.disklet.list(UNREAD_FOLDER).then(justFiles)
    for (const path of copies) {
      if (!path.startsWith(prefix)) continue
      try {
        await io.disklet.delete(path)
      } catch (error: unknown) {
        log.warn(`Could not delete ${path}: ${String(error)}`)
      }
    }

    dispatch({
      type: 'LOGIN_STASH_DELETED',
      payload: loginId
    })
  })
}

/**
 * Another context may be using the login files once this one has closed.
 */
export function checkOpen(ai: ApiInput): void {
  if (ai.props.isClosed()) {
    throw new Error('Cannot save a login after closing the context')
  }
}

/**
 * Saves a new login, even if the context has closed in the meantime.
 * To change a login that is already stored, use `updateStash`.
 */
export async function saveStash(
  ai: ApiInput,
  stashTree: LoginStash
): Promise<void> {
  const { io } = ai.props
  const { loginId } = stashTree

  await queueStashTask(ai, loginId, async () => {
    // Another login may have already found this account on the server:
    const stored = ai.props
      .getLogin()
      .stashes.find(stash => verifyData(stash.loginId, loginId))
    if (!ai.props.isClosed()) {
      await writeStash(
        ai,
        stored == null ? stashTree : mergeCreatedStash(stored, stashTree)
      )
      return
    }

    // If the next context has this login, leave its file alone:
    const id = base58.stringify(loginId)
    const files = await io.disklet.list(`logins/${id}.json`).then(justFiles)
    if (files.length === 0) {
      await writeStash(ai, stashTree)
    } else {
      await io.disklet.setText(
        `${UNREAD_FOLDER}/${id}-${Date.now()}.json`,
        JSON.stringify(wasLoginStash(stashTree))
      )
    }
  })
}

/**
 * Changes a stored login.
 * @param update Receives the newest stored login tree, if there is one,
 * and returns the tree to store. Returning `undefined` changes nothing.
 * @param onWriteError Runs if saving fails, before the next change starts.
 * @returns The new tree, or `undefined` if nothing changed.
 */
export async function updateStash(
  ai: ApiInput,
  rootLoginId: Uint8Array,
  update: (stashTree: LoginStash | undefined) => LoginStash | undefined,
  onWriteError: () => void = () => {}
): Promise<LoginStash | undefined> {
  return await queueStashTask(ai, rootLoginId, async () => {
    const stashTree = update(
      ai.props
        .getLogin()
        .stashes.find(stashTree => verifyData(stashTree.loginId, rootLoginId))
    )
    if (stashTree != null) {
      try {
        checkOpen(ai)
        await writeStash(ai, stashTree)
      } catch (error: unknown) {
        onWriteError()
        throw error
      }
    }
    return stashTree
  })
}

/**
 * Saves the date of a login that didn't need the server.
 */
export async function setLastLogin(
  ai: ApiInput,
  rootLoginId: Uint8Array,
  lastLogin: Date
): Promise<void> {
  await updateStash(ai, rootLoginId, stashTree =>
    stashTree == null ? undefined : { ...stashTree, lastLogin }
  )
}

/**
 * Copies a file without changing any bytes. Some disklets can only read
 * text files as text, but reading text can replace bytes that don't fit.
 * @returns `false` if the file can't be read at all.
 */
async function copyFile(
  disklet: Disklet,
  from: string,
  to: string
): Promise<boolean> {
  const data = await disklet.getData(from).catch(() => undefined)
  if (data != null) {
    await disklet.setData(to, data)
    return true
  }
  const text = await disklet.getText(from).catch(() => undefined)
  if (text == null) return false
  await disklet.setText(to, text)
  return true
}

async function writeStash(ai: ApiInput, stashTree: LoginStash): Promise<void> {
  const { dispatch, io } = ai.props
  const { appId, loginId } = stashTree

  if (appId !== '') {
    throw new Error('Cannot save a login without an appId.')
  }
  if (loginId == null || loginId.length !== 32) {
    throw new Error('Invalid loginId')
  }

  // If we could not read the existing file, make a copy before replacing it:
  const id = base58.stringify(loginId)
  const newest = newestPaths.get(io.disklet)
  let path = newest?.get(id) ?? `logins/${id}.json`
  const unread = unreadPaths.get(io.disklet)
  if (unread?.has(path) === true) {
    const isCopied = await copyFile(
      io.disklet,
      path,
      `${UNREAD_FOLDER}/${id}-${Date.now()}.json`
    )
    if (isCopied) {
      unread.delete(path)
    } else {
      // Leave the file alone, and save the login beside it:
      const date = Math.max(Date.now(), parseLoginPath(path).date + 1)
      path = `logins/${id}-${date}.json`
    }
  }

  await io.disklet.setText(path, JSON.stringify(wasLoginStash(stashTree)))
  newest?.set(id, path)

  dispatch({ type: 'LOGIN_STASH_SAVED', payload: stashTree })
}

const asUsername: Cleaner<string> = raw => fixUsername(asString(raw))

export const asLoginStash: Cleaner<LoginStash> = asObject({
  // Identity:
  appId: asString,
  created: asOptional(asDate),
  lastLogin: asOptional(asDate),
  loginId: asBase64,

  // 2-factor:
  otpKey: asOptional(asBase32),
  otpResetDate: asOptional(asDate),
  otpTimeout: asOptional(asNumber),
  pendingVouchers: asOptional(asArray(asEdgePendingVoucher), () => []),
  voucherId: asOptional(asString),
  voucherAuth: asOptional(asBase64),

  // Return logins:
  loginAuthBox: asOptional(asEdgeBox),
  parentBox: asOptional(asEdgeBox),

  // Password login:
  passwordAuthBox: asOptional(asEdgeBox),
  passwordAuthSnrp: asOptional(asEdgeSnrp),
  passwordBox: asOptional(asEdgeBox),
  passwordKeySnrp: asOptional(asEdgeSnrp),

  // PIN v2 login:
  pin2Key: asOptional(
    asCodec(
      // Legacy Airbitz can wrongly send this in base58 for Edge login:
      raw => {
        const clean = asString(raw)
        return raw.slice(-1) !== '=' ? base58.parse(clean) : base64.parse(clean)
      },
      clean => base64.stringify(clean)
    )
  ),
  pin2TextBox: asOptional(asEdgeBox),

  // Recovery v2 login:
  recovery2Key: asOptional(asBase64),

  // Username:
  userId: asOptional(asBase64),
  username: asOptional(asUsername),

  // Keys and assorted goodies:
  children: asOptional(asArray(raw => asLoginStash(raw))),
  keyBoxes: asOptional(asArray(asStoredKeyBox)),
  mnemonicBox: asOptional(asEdgeBox),
  rootKeyBox: asOptional(asEdgeBox),
  syncKeyBox: asOptional(asEdgeBox),
  wipChange: asOptional(raw => asLoginStash(raw)),
  unlistedKeyBoxes: asOptional(asArray(asUnlistedKeyBox)),
  leftOutKeys: asOptional(asNumber),
  asideBoxes: asOptional(asArray(asAsideBox)),
  asideChildren: asOptional(asArray(raw => asLoginStash(raw))),
  asideOtpKeys: asOptional(asArray(asAsideOtpKey))
})

export const wasLoginStash = uncleaner(asLoginStash)

/**
 * Returns the duress stash nested within a given LoginStash tree.
 * This will return the duress stash even if the stashTree is the duress stash
 * itself.
 */
export function findDuressStash(
  stashTree: LoginStash,
  appId: string
): LoginStash | undefined {
  const duressAppId = appId.endsWith('.duress') ? appId : appId + '.duress'
  if (stashTree.appId === duressAppId) return stashTree
  return searchTree(stashTree, stash => stash.appId === duressAppId)
}
