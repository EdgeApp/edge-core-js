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
  asEdgeKeyBox,
  asEdgePendingVoucher,
  asEdgeSnrp
} from '../../types/server-cleaners'
import { EdgeBox, EdgeKeyBox, EdgeSnrp } from '../../types/server-types'
import { EdgeIo, EdgeLog, EdgePendingVoucher } from '../../types/types'
import { verifyData } from '../../util/crypto/verify'
import { base58 } from '../../util/encoding'
import { ApiInput } from '../root-pixie'
import { searchTree } from './login'
import { mergeCreatedStash } from './stored-keys'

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
  fakePinDisabled?: boolean

  // Recovery v2 login:
  recovery2Key?: Uint8Array

  // Keys and assorted goodies:
  children?: LoginStash[]
  keyBoxes?: EdgeKeyBox[]
  mnemonicBox?: EdgeBox
  rootKeyBox?: EdgeBox
  syncKeyBox?: EdgeBox
  wipChange?: LoginStash
}

/**
 * Extra copies of login files, which nothing loads. `saveStash` puts a new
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
  const out: LoginStash[] = []
  const paths = await disklet.list('logins').then(justFiles)
  for (const path of paths) {
    try {
      out.push(asLoginStash(JSON.parse(await disklet.getText(path))))
    } catch (error: unknown) {
      log.error(`Could not load ${path}: ${String(error)}`)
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
  const { dispatch, io } = ai.props

  await queueStashTask(ai, loginId, async () => {
    checkOpen(ai)
    const paths = await io.disklet.list('logins').then(justFiles)
    for (const path of paths) {
      try {
        const stash = asLoginStash(JSON.parse(await io.disklet.getText(path)))
        if (verifyData(stash.loginId, loginId)) await io.disklet.delete(path)
      } catch (error: unknown) {}
    }

    // Remove any extra copies:
    const prefix = `${UNREAD_FOLDER}/${base58.stringify(loginId)}-`
    const copies = await io.disklet.list(UNREAD_FOLDER).then(justFiles)
    for (const path of copies) {
      if (path.startsWith(prefix)) await io.disklet.delete(path)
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

async function writeStash(ai: ApiInput, stashTree: LoginStash): Promise<void> {
  const { dispatch, io } = ai.props
  const { appId, loginId } = stashTree

  if (appId !== '') {
    throw new Error('Cannot save a login without an appId.')
  }
  if (loginId == null || loginId.length !== 32) {
    throw new Error('Invalid loginId')
  }
  await io.disklet.setText(
    `logins/${base58.stringify(loginId)}.json`,
    JSON.stringify(wasLoginStash(stashTree))
  )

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
  keyBoxes: asOptional(asArray(asEdgeKeyBox)),
  mnemonicBox: asOptional(asEdgeBox),
  rootKeyBox: asOptional(asEdgeBox),
  syncKeyBox: asOptional(asEdgeBox),
  wipChange: asOptional(raw => asLoginStash(raw))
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
