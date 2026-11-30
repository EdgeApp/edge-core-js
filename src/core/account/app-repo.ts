import { bridgifyObject } from 'yaob'

import {
  EdgeAppRepo,
  EdgeOpenAppRepoOptions,
  EdgeWalletInfo
} from '../../types/types'
import { verifyData } from '../../util/crypto/verify'
import { base58 } from '../../util/encoding'
import { decryptKeyInfos, findFirstKey, makeAccountType } from '../login/keys'
import { decryptChildKey, searchTree, syncLogin } from '../login/login'
import { getChildStash, getStashById } from '../login/login-selectors'
import { LoginStash } from '../login/login-stash'
import { SessionKey } from '../login/login-types'
import { ApiInput } from '../root-pixie'
import { addStorageWallet, syncStorageWallet } from '../storage/storage-actions'
import {
  getStorageWalletDisklet,
  getStorageWalletLocalDisklet
} from '../storage/storage-selectors'
import { ensureAccountExists } from './account-init'
import { AccountState } from './account-reducer'

/**
 * The outcome of looking for an app's login under a parent login.
 * `unreachable` means a login with that app ID exists in the tree,
 * but not in the parent's subtree, so the session must not touch it.
 */
export type AppLoginSearch =
  | { type: 'found'; stash: LoginStash }
  | { type: 'missing' }
  | { type: 'unreachable' }

/**
 * Finds the login for an app ID within the parent's subtree.
 *
 * `ensureAccountExists` searches the whole tree it is given, so the
 * tree-wide search must land on the same login as the subtree search
 * (or both find nothing). Otherwise the app ID belongs to a login
 * outside the parent's reach, such as a sibling app.
 */
export function findAppLogin(
  stashTree: LoginStash,
  parentId: Uint8Array,
  appId: string
): AppLoginSearch {
  const parent = getChildStash(stashTree, parentId)
  const inReach = searchTree(parent, stash => stash.appId === appId)
  const anywhere = searchTree(stashTree, stash => stash.appId === appId)

  if (inReach == null && anywhere == null) return { type: 'missing' }
  if (
    inReach == null ||
    anywhere == null ||
    !verifyData(inReach.loginId, anywhere.loginId)
  ) {
    return { type: 'unreachable' }
  }
  return { type: 'found', stash: inReach }
}

/**
 * Runs `run` once every earlier run queued under the same key has
 * settled, whether it resolved or threw. Runs under different keys
 * go side by side. A key's entry is removed once its queue drains.
 */
export function runQueued<T>(
  queues: Map<string, Promise<unknown>>,
  key: string,
  run: () => Promise<T>
): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const out = prev.then(async () => await run())
  const tail = out.then(
    () => undefined,
    () => undefined
  )
  queues.set(key, tail)
  tail
    .then(() => {
      if (queues.get(key) === tail) queues.delete(key)
    })
    .catch(() => undefined)
  return out
}

/**
 * Opens are serialized per root login. Creating a login applies a kit
 * that reads the whole root stash and saves its own updated copy, so
 * two creates side by side would each save a tree without the other's
 * login. Queued, each open starts from the tree the previous one saved.
 */
const openQueues = new Map<string, Promise<unknown>>()

/**
 * Opens the synced storage repo of an app's login under the account.
 * See `EdgeAccount.openAppRepo` for the rules.
 */
export async function openAppRepo(
  ai: ApiInput,
  accountId: string,
  appId: string,
  opts: EdgeOpenAppRepoOptions = {}
): Promise<EdgeAppRepo> {
  const { create = false } = opts
  if (typeof appId !== 'string' || appId === '' || appId.endsWith('.duress')) {
    throw new TypeError(`Invalid app ID "${String(appId)}"`)
  }

  const accountState = getAccountState(ai, accountId)
  const rootKey = base58.stringify(accountState.stashTree.loginId)
  return await runQueued(
    openQueues,
    rootKey,
    async () => await openQueuedAppRepo(ai, accountId, appId, create)
  )
}

/**
 * Syncs every repo `openAppRepo` has mounted, except the account's own
 * repos, which the account's sync loop already syncs.
 */
export async function syncAppRepos(
  ai: ApiInput,
  accountId: string
): Promise<void> {
  const accountState = ai.props.state.accounts[accountId]
  if (accountState == null) return
  const { accountWalletInfos, appRepoIds } = accountState

  const ids = appRepoIds.filter(
    id => !accountWalletInfos.some(info => info.id === id)
  )
  await Promise.all(ids.map(async id => await syncStorageWallet(ai, id)))
}

async function openQueuedAppRepo(
  ai: ApiInput,
  accountId: string,
  appId: string,
  create: boolean
): Promise<EdgeAppRepo> {
  const { activeAppId, sessionKey, login } = getAccountState(ai, accountId)
  const parentId = login.loginId
  const accountType = makeAccountType(appId)

  // Refresh, so a login another device created is found, not duplicated.
  // In duress mode this refreshes only the duress login, as the
  // account's login loop does:
  let refreshError: unknown
  try {
    await syncLogin(ai, sessionKey)
  } catch (error: unknown) {
    refreshError = error
  }

  // Duress mode reaches no app repo, not even its own account's. It
  // refuses exactly as an app that was never set up does, the refresh
  // error included, and finds, creates, decrypts and mounts nothing:
  if (activeAppId.endsWith('.duress')) {
    if (refreshError != null) throw refreshError
    throw new Error(`No login for app ${appId} under this account`)
  }

  // Find:
  let stashTree = getAccountState(ai, accountId).stashTree
  const search = findAppLogin(stashTree, parentId, appId)
  let target = search.type === 'found' ? search.stash : undefined
  let walletInfo =
    target == null
      ? undefined
      : findRepoInfo(stashTree, sessionKey, target, accountType)

  // Offline, only a repo the local stash already holds can open:
  if (refreshError != null && walletInfo == null) throw refreshError

  // Create:
  if (target == null || walletInfo == null) {
    if (target == null) {
      if (search.type === 'unreachable' || !create) {
        throw new Error(`No login for app ${appId} under this account`)
      }
      if (!verifyData(parentId, sessionKey.loginId)) {
        throw new Error(`This session cannot create a login for app ${appId}`)
      }
    } else if (!create) {
      throw new Error(`No storage repo for app ${appId}`)
    }

    // Only the session key's own stash has a PIN box that key can
    // decrypt, and the new login's PIN ID derives from the root's
    // username:
    const { stash: sessionStash } = getStashById(ai, sessionKey.loginId)
    const sessionView: LoginStash = {
      ...sessionStash,
      username: stashTree.username
    }
    stashTree = await ensureAccountExists(ai, sessionView, sessionKey, appId)

    const again = findAppLogin(stashTree, parentId, appId)
    target = again.type === 'found' ? again.stash : undefined
    walletInfo =
      target == null
        ? undefined
        : findRepoInfo(stashTree, sessionKey, target, accountType)
    if (walletInfo == null) {
      throw new Error(`No storage repo for app ${appId}`)
    }
  }

  // Mount:
  const { id } = walletInfo
  const { accountWalletInfos, appRepoIds } = getAccountState(ai, accountId)
  if (accountWalletInfos.some(info => info.id === id)) {
    // The account pixie's boot mounts its own repos, possibly after
    // the API exists (a cache-seeded login), so wait for that instead
    // of mounting the repo a second time:
    await waitForRepo(ai, accountId, id)
  } else if (ai.props.state.storageWallets[id] == null) {
    await addStorageWallet(ai, walletInfo)
  } else if (refreshError == null && !appRepoIds.includes(id)) {
    // An earlier login in this context left the repo mounted, so it
    // missed what other devices wrote since. Catch up, as the boot
    // does for the account's own repos:
    await syncStorageWallet(ai, id).catch((error: unknown) => {
      ai.props.onError(error)
    })
  }
  // Throws if the account logged out while the repo was mounting:
  getAccountState(ai, accountId)
  ai.props.dispatch({
    type: 'ACCOUNT_APP_REPO_OPENED',
    payload: { accountId, walletId: id }
  })

  // Return:
  const out: EdgeAppRepo = {
    id,
    type: walletInfo.type,
    disklet: getStorageWalletDisklet(ai.props.state, id),
    localDisklet: getStorageWalletLocalDisklet(ai.props.state, id),
    async sync(): Promise<void> {
      await syncStorageWallet(ai, id)
    }
  }
  bridgifyObject(out)
  return out
}

/**
 * Decrypts the target login's own keys and returns its account repo.
 */
function findRepoInfo(
  stashTree: LoginStash,
  sessionKey: SessionKey,
  target: LoginStash,
  accountType: string
): EdgeWalletInfo | undefined {
  const targetKey = decryptChildKey(stashTree, sessionKey, target.loginId)
  const keyInfos = decryptKeyInfos(target, targetKey.loginKey)
  return findFirstKey(keyInfos, accountType)
}

function getAccountState(ai: ApiInput, accountId: string): AccountState {
  const accountState = ai.props.state.accounts[accountId]
  if (accountState == null) throw new Error('The account was logged out')
  return accountState
}

/**
 * Waits for the account pixie to mount one of the account's own repos.
 */
async function waitForRepo(
  ai: ApiInput,
  accountId: string,
  walletId: string
): Promise<void> {
  await ai.waitFor(props => {
    const accountState = props.state.accounts[accountId]
    if (accountState == null) {
      throw new Error('The account was logged out')
    }
    if (props.state.storageWallets[walletId] != null) return true
    if (accountState.loadFailure != null) throw accountState.loadFailure
  })
}
