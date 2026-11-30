import { bridgifyObject, close } from 'yaob'

import {
  EdgeAppRepo,
  EdgeOpenAppRepoOptions,
  EdgeWalletInfo
} from '../../types/types'
import { verifyData } from '../../util/crypto/verify'
import { base58 } from '../../util/encoding'
import { runQueued } from '../../util/promise'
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
import {
  loadAllWalletStates,
  reloadPluginSettings,
  waitForAccountRepo
} from './account-files'
import { ensureAccountExists } from './account-init'
import { AccountState } from './account-reducer'

/**
 * The outcome of looking for an app's login under a parent login.
 * `unreachable` means a login with that app ID exists in the tree,
 * but the session must not touch it: either none is in the parent's
 * subtree, or one is, but the tree-wide search lands on another.
 */
export type AppLoginSearch =
  | { type: 'found'; stash: LoginStash }
  | { type: 'missing' }
  | { type: 'unreachable' }

/**
 * Finds the login for an app ID within the parent's subtree.
 *
 * A create hands `ensureAccountExists` the session key's subtree,
 * which holds the parent's, and it adds the repo to the first login
 * with the app ID it finds there, or makes the login when it finds
 * none. So the search over the whole root tree must land on the same
 * login as the parent-subtree search (or both find nothing): when the
 * root tree's first match is in the parent's subtree, it is also the
 * first match in the session's subtree, which lies between the two.
 * Otherwise the app ID belongs to a login outside the parent's reach,
 * such as a sibling app.
 */
export function findAppLogin(
  stashTree: LoginStash,
  parentId: Uint8Array,
  appId: string
): AppLoginSearch {
  // A login in the parent's subtree is in the tree too, so a tree-wide
  // miss means the subtree has none either:
  const anywhere = searchTree(stashTree, stash => stash.appId === appId)
  if (anywhere == null) return { type: 'missing' }

  const parent = getChildStash(stashTree, parentId)
  const inReach = searchTree(parent, stash => stash.appId === appId)
  if (inReach == null || !verifyData(inReach.loginId, anywhere.loginId)) {
    return { type: 'unreachable' }
  }
  return { type: 'found', stash: inReach }
}

/**
 * Opens are serialized per root login, for two reasons:
 *
 * - Creating a login applies a kit that reads the whole root stash
 *   and saves its own updated copy, so two creates side by side would
 *   each save a tree without the other's login. Queued, each open
 *   starts from the tree the previous one saved.
 * - The mount checks `state.storageWallets` and then awaits
 *   `addStorageWallet`, so two opens of one repo side by side would
 *   both mount it.
 */
const openQueues = new Map<string, Promise<unknown>>()

/**
 * The repo object each login's opens returned, by repo id, so a repeat
 * open returns the same object and the logout closes them all. Keyed
 * by the account pixie's input, which belongs to one login, since
 * account IDs repeat across contexts.
 */
const openedRepos = new WeakMap<ApiInput, Map<string, EdgeAppRepo>>()

/** Closes every repo object the login's opens returned. */
export function closeAppRepos(ai: ApiInput): void {
  const repos = openedRepos.get(ai)
  openedRepos.delete(ai)
  if (repos == null) return
  for (const repo of repos.values()) close(repo)
}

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
  if (
    typeof appId !== 'string' ||
    appId === '' ||
    appId.endsWith('.duress') ||
    // `co.airbitz.wallet` has Edge's own account repo type, so its
    // repo, opened or created from any context, would become one of
    // Edge's account repos. No other app ID shares a repo type, and
    // the check reads only the app ID, so duress mode refuses it too:
    makeAccountType(appId) === makeAccountType('')
  ) {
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
 * Syncs every repo `openAppRepo` has opened this session, except the
 * account's own repos, which the account's sync loop already syncs.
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
  // refuses with the error an app that was never set up gives without
  // `create`, the refresh error included, and finds, creates, decrypts
  // and mounts nothing:
  if (activeAppId.endsWith('.duress')) {
    if (refreshError != null) throw refreshError
    throw new Error(`No login for app ${appId} under this account`)
  }

  // Find:
  let stashTree = getAccountState(ai, accountId).stashTree
  const search = locateRepo(stashTree, parentId, sessionKey, appId, accountType)
  let { walletInfo } = search

  // When the refresh fails, only a repo the local stash already holds
  // can open:
  if (refreshError != null) {
    if (walletInfo == null) throw refreshError
    ai.props.log.warn(
      `openAppRepo: refresh failed, using the local stash: ${String(
        refreshError
      )}`
    )
  }

  // Create:
  if (walletInfo == null) {
    if (search.target == null) {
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

    const created = locateRepo(
      stashTree,
      parentId,
      sessionKey,
      appId,
      accountType
    )
    walletInfo = created.walletInfo
    if (walletInfo == null) {
      throw new Error(`No storage repo for app ${appId}`)
    }
  }

  // Mount:
  const { id } = walletInfo
  const { accountWalletInfos, appRepoIds } = getAccountState(ai, accountId)
  const mounted = ai.props.state.storageWallets[id]
  const isAccountRepo = accountWalletInfos.some(info => info.id === id)
  try {
    if (isAccountRepo) {
      // The account pixie's boot mounts its own repos, possibly after
      // the API exists (a cache-seeded login), so wait for that instead
      // of mounting the repo a second time:
      await waitForAccountRepo(ai, accountId, id)
    } else if (mounted == null) {
      // The open queue keeps a second open of this repo from getting
      // here before this one has mounted it:
      await addStorageWallet(ai, walletInfo)
    } else if (mounted.status.lastSync === 0) {
      // An earlier open mounted the repo, but its first sync failed, so
      // the repo holds no synced data. As `addStorageWallet` does for a
      // repo that never synced, the open needs this sync to succeed:
      await syncStorageWallet(ai, id)
    } else if (refreshError == null && !appRepoIds.includes(id)) {
      // An earlier login in this context left the repo mounted, so it
      // missed what other devices wrote since. Catch up, as the boot
      // does for the account's own repos. Unlike the boot, and unlike
      // the open of a synced repo this context never mounted, which
      // both leave the sync to run in the background
      // (`addStorageWallet`), the open waits for this catch-up. It is
      // best effort: the repo has synced before, so a failure goes to
      // `onError` and the periodic sync retries. When the refresh
      // failed, the sync server is likely out of reach too, so the
      // open skips the sync, returns the local copy at once, and
      // leaves the catch-up to that loop:
      await syncStorageWallet(ai, id).catch((error: unknown) => {
        // A logout is the open's error, not the sync's:
        if (ai.props.state.accounts[accountId] == null) return
        ai.props.onError(error)
      })
    }
  } catch (error: unknown) {
    // A logout while the repo mounted fails the mount, whatever the
    // step it stopped, so report the logout:
    getAccountState(ai, accountId)
    throw error
  }
  // Throws if the account logged out while the repo was mounting:
  getAccountState(ai, accountId)
  ai.props.dispatch({
    type: 'ACCOUNT_APP_REPO_OPENED',
    payload: { accountId, walletId: id }
  })

  // Return:
  let repos = openedRepos.get(ai)
  if (repos == null) {
    repos = new Map()
    openedRepos.set(ai, repos)
  }
  const opened = repos.get(id)
  if (opened != null) return opened

  const out: EdgeAppRepo = {
    id,
    type: walletInfo.type,
    disklet: getStorageWalletDisklet(ai.props.state, id),
    localDisklet: getStorageWalletLocalDisklet(ai.props.state, id),
    async sync(): Promise<void> {
      // The repo stays mounted after logout, so refuse a call that
      // reaches core before the logout's close does:
      getAccountState(ai, accountId)
      const changes = await syncStorageWallet(ai, id)

      // The account's own repo: apply what this sync pulled, as the
      // account's sync loop does, since that loop's next pass finds
      // nothing new and so reloads nothing:
      if (isAccountRepo && changes.length > 0) {
        getAccountState(ai, accountId)
        await Promise.all([
          reloadPluginSettings(ai, accountId),
          loadAllWalletStates(ai, accountId)
        ])
      }
    }
  }
  bridgifyObject(out)
  repos.set(id, out)
  return out
}

/**
 * Finds the app's login within the parent's subtree, and the repo
 * among that login's own keys.
 */
function locateRepo(
  stashTree: LoginStash,
  parentId: Uint8Array,
  sessionKey: SessionKey,
  appId: string,
  accountType: string
): {
  type: AppLoginSearch['type']
  target?: LoginStash
  walletInfo?: EdgeWalletInfo
} {
  const search = findAppLogin(stashTree, parentId, appId)
  if (search.type !== 'found') return { type: search.type }

  const target = search.stash
  const targetKey = decryptChildKey(stashTree, sessionKey, target.loginId)
  const keyInfos = decryptKeyInfos(target, targetKey.loginKey)
  const walletInfo = findFirstKey(keyInfos, accountType)
  return { type: search.type, target, walletInfo }
}

function getAccountState(ai: ApiInput, accountId: string): AccountState {
  const accountState = ai.props.state.accounts[accountId]
  if (accountState == null) throw new Error('The account was logged out')
  return accountState
}
