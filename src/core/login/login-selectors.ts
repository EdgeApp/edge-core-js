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
 * If the server has given us vouchers for that name, the newest one counts,
 * since the name can move from one account to another.
 */
export function getVoucherStashByUsername(
  ai: ApiInput,
  username: string
): LoginStash | undefined {
  const getTime = (stash: LoginStash): number => stash.lastLogin?.valueOf() ?? 0
  const [newest] = findStashesByUsername(ai, username)
    .filter(stash => stash.voucherId != null)
    .sort((a, b) => getTime(b) - getTime(a))
  return newest ?? getStashByUsername(ai, username)
}

function findStashesByUsername(ai: ApiInput, username: string): LoginStash[] {
  const { stashes } = ai.props.getLogin()
  return stashes.filter(stash => stash.username === username)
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
