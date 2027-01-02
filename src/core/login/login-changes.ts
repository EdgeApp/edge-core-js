import { LoginPayload } from '../../types/server-types'
import { EdgeIo } from '../../types/types'
import { compare } from '../../util/compare'
import { verifyData } from '../../util/crypto/verify'
import { base58 } from '../../util/encoding'
import { ApiInput } from '../root-pixie'
import { searchTree } from './login'
import { findLogin } from './login-selectors'
import { LoginStash } from './login-stash'
import { getBoxId } from './stored-keys'

/**
 * Stash fields that change together, as one login method.
 */
export const loginMethods: Array<Array<keyof LoginStash>> = [
  ['otpKey', 'otpResetDate', 'otpTimeout'],
  ['passwordAuthBox', 'passwordAuthSnrp', 'passwordBox', 'passwordKeySnrp'],
  ['fakePinDisabled', 'pin2Key', 'pin2TextBox'],
  ['recovery2Key'],
  ['userId', 'username'],
  ['loginAuthBox']
]

/**
 * Returns true if one login method is the same in two versions of a login.
 */
export function isSameMethod(
  method: Array<keyof LoginStash>,
  a: LoginStash | undefined,
  b: LoginStash | undefined
): boolean {
  return method.every(key => compare(a?.[key], b?.[key]))
}

/**
 * Tracks the login kits that are waiting for the server.
 */
interface RunningKits {
  count: number

  /**
   * True if `wipChange` holds a kit that did not finish.
   * The server may or may not have accepted that one.
   */
  unfinished: boolean
}

const runningKits = new WeakMap<EdgeIo, Map<string, RunningKits>>()

function getKits(ai: ApiInput): Map<string, RunningKits> {
  const { io } = ai.props
  const out = runningKits.get(io) ?? new Map<string, RunningKits>()
  runningKits.set(io, out)
  return out
}

/**
 * Returns true if any kit for this root login is waiting for the server.
 */
export function hasRunningKit(ai: ApiInput, rootLoginId: Uint8Array): boolean {
  return getKits(ai).has(base58.stringify(rootLoginId))
}

/**
 * Call this when storing a kit as the `wipChange`.
 * @param stashTree The stored login, before adding the kit.
 */
export function startKit(
  ai: ApiInput,
  rootLoginId: Uint8Array,
  stashTree: LoginStash | undefined
): void {
  const kits = getKits(ai)
  const id = base58.stringify(rootLoginId)
  const running = kits.get(id) ?? {
    count: 0,
    // Nothing is running, so this comes from an earlier kit:
    unfinished: stashTree?.wipChange != null
  }
  ++running.count
  kits.set(id, running)
}

/**
 * Call this once for each `startKit`.
 * @param finished False if we don't know whether the server has the change.
 * @returns True if every kit in the `wipChange` has finished.
 */
export function endKit(
  ai: ApiInput,
  rootLoginId: Uint8Array,
  finished: boolean
): boolean {
  const kits = getKits(ai)
  const id = base58.stringify(rootLoginId)
  const running = kits.get(id)
  if (running == null) return false

  if (!finished) running.unfinished = true
  if (--running.count > 0) return false
  kits.delete(id)
  return !running.unfinished
}

/**
 * Call this if we can't store a finished kit. Any other running kits
 * need to leave the `wipChange` in place, so the next sync can settle it.
 */
export function keepWipChange(ai: ApiInput, rootLoginId: Uint8Array): void {
  const running = getKits(ai).get(base58.stringify(rootLoginId))
  if (running != null) running.unfinished = true
}

/**
 * Returns true if the server's answer includes every login
 * that the `wipChange` would change. An answer for a child login
 * says nothing about changes to its parent.
 */
export function coversWipChange(
  stashTree: LoginStash,
  loginReply: LoginPayload | LoginStash
): boolean {
  const { wipChange } = stashTree
  if (wipChange == null) return true

  function isCovered(wip: LoginStash): boolean {
    const isId = (node: { loginId: Uint8Array }): boolean =>
      verifyData(node.loginId, wip.loginId)

    // An answer includes everything below its login:
    if (searchTree<{ loginId: Uint8Array }>(loginReply, isId) != null) {
      return true
    }

    const stash = searchTree(stashTree, isId)
    if (stash == null || hasChanges(stash, wip)) return false
    return (wip.children ?? []).every(isCovered)
  }
  return isCovered(wipChange)
}

/**
 * Returns true if syncing the given login could settle the unfinished change.
 */
export function canSettleWipChange(
  stashTree: LoginStash,
  loginId: Uint8Array
): boolean {
  const { wipChange } = stashTree
  if (wipChange == null) return false

  // The answer to a sync holds our own login and everything below it,
  // including any children the change adds, so this can stand in for it:
  const login = findLogin(wipChange, loginId)
  return login != null && coversWipChange(stashTree, login)
}

function hasChanges(stash: LoginStash, wip: LoginStash): boolean {
  const boxIds = new Set(
    [...(stash.keyBoxes ?? []), ...(stash.unlistedKeyBoxes ?? [])].map(getBoxId)
  )
  return (
    loginMethods.some(method => !isSameMethod(method, stash, wip)) ||
    (wip.keyBoxes ?? []).some(box => !boxIds.has(getBoxId(box)))
  )
}
