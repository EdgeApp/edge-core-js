import { base64 } from 'rfc4648'

import { verifyData } from '../../util/crypto/verify'
import { ApiInput } from '../root-pixie'
import { scrypt, userIdSnrp } from '../scrypt/scrypt-selectors'
import { searchTree } from './login'
import { LoginStash } from './login-stash'
import { StashLeaf } from './login-types'
import { hasContents } from './stored-keys'

export function getEmptyStash(username?: string): LoginStash {
  return {
    username,
    appId: '',
    loginId: new Uint8Array(0),
    pendingVouchers: []
  }
}

/**
 * Finds the login stash for the given username.
 * Two accounts can share a name if it has moved from one to the other.
 * An account this device has opened wins over one that is still just a name.
 */
export function getStashByUsername(
  ai: ApiInput,
  username: string
): LoginStash | undefined {
  const stashes = findStashesByUsername(ai, username)
  return stashes.find(hasContents) ?? stashes[0]
}

/**
 * Finds the login stash to use when asking the server about a username.
 * If the name has moved to an account this device has not opened yet,
 * that one is just a name with a voucher, so it comes first.
 * The voucher can be an old one, if the name has moved again.
 * That costs one failed try, and then `saveOtpError` removes the voucher.
 * It can also restart an approval that the right login is waiting for.
 */
export function getVoucherStashByUsername(
  ai: ApiInput,
  username: string
): LoginStash | undefined {
  return (
    findStashesByUsername(ai, username).find(
      stash => stash.voucherId != null && !hasContents(stash)
    ) ?? getStashByUsername(ai, username)
  )
}

/**
 * Finds all the logins with the given username, newest first.
 * The stored order does not tell, since it is random after an app start.
 * A date in the future comes from a wrong clock, so those go last.
 */
function findStashesByUsername(ai: ApiInput, username: string): LoginStash[] {
  const now = Date.now()
  const getTime = (stash: LoginStash): number => stash.lastLogin?.valueOf() ?? 0
  const isWrong = (stash: LoginStash): boolean => getTime(stash) > now
  const { stashes } = ai.props.getLogin()
  return stashes
    .filter(stash => stash.username === username)
    .sort((a, b) => {
      if (isWrong(a) !== isWrong(b)) return isWrong(a) ? 1 : -1
      return getTime(b) - getTime(a)
    })
}

/**
 * Finds the login with the given id, anywhere in the tree.
 */
export function findLogin(
  stashTree: LoginStash | undefined,
  loginId: Uint8Array
): LoginStash | undefined {
  if (stashTree == null) return
  return searchTree(stashTree, stash => verifyData(stash.loginId, loginId))
}

/**
 * Finds the account that contains the given login, at any depth.
 */
export function findStashTree(
  stashes: LoginStash[],
  loginId: Uint8Array
): LoginStash | undefined {
  return stashes.find(stashTree => findLogin(stashTree, loginId) != null)
}

export function getStashById(ai: ApiInput, loginId: Uint8Array): StashLeaf {
  const stashTree = findStashTree(ai.props.getLogin().stashes, loginId)
  if (stashTree != null) {
    return { stashTree, stash: getChildStash(stashTree, loginId) }
  }
  throw new Error(`Cannot find stash '${base64.stringify(loginId)}'`)
}

export function getChildStash(
  stashTree: LoginStash,
  loginId: Uint8Array
): LoginStash {
  const stash = findLogin(stashTree, loginId)
  if (stash != null) return stash
  throw new Error(`Cannot find child stash '${base64.stringify(loginId)}'`)
}

// Hashed username cache:
const userIdCache: { [username: string]: Promise<Uint8Array> } = {}

/**
 * Hashes a username into a userId.
 */
export function hashUsername(
  ai: ApiInput,
  username: string
): Promise<Uint8Array> {
  if (userIdCache[username] == null) {
    userIdCache[username] = scrypt(ai, username, userIdSnrp)
  }
  return userIdCache[username]
}
