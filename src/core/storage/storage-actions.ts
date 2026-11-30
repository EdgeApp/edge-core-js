import { bridgifyObject } from 'yaob'

import { EdgeWalletInfo } from '../../types/types'
import { runQueued } from '../../util/promise'
import { asEdgeStorageKeys } from '../login/storage-keys'
import { ApiInput } from '../root-pixie'
import { RootState } from '../root-reducer'
import {
  loadRepoStatus,
  makeLocalDisklet,
  makeRepoPaths,
  syncRepo
} from './repo'
import { StorageWalletStatus } from './storage-reducer'

export const SYNC_INTERVAL = 30 * 1000

export async function addStorageWallet(
  ai: ApiInput,
  walletInfo: EdgeWalletInfo
): Promise<void> {
  const { dispatch, io, onError } = ai.props

  const storageKeys = asEdgeStorageKeys(walletInfo.keys)
  const paths = makeRepoPaths(io, storageKeys)
  const localDisklet = makeLocalDisklet(io, walletInfo.id)
  bridgifyObject(localDisklet)

  const status: StorageWalletStatus = await loadRepoStatus(paths)
  // The login logged out while the status loaded, so mount nothing:
  if (isDetached(ai)) throw new Error(DETACHED)
  dispatch({
    type: 'STORAGE_WALLET_ADDED',
    payload: {
      id: walletInfo.id,
      initialState: {
        localDisklet,
        paths,
        status,
        lastChanges: []
      }
    }
  })

  // If we have already done a sync, let this one run in the background:
  const syncPromise = syncStorageWallet(ai, walletInfo.id)
  if (status.lastSync > 0) {
    syncPromise.catch(error => {
      // A sync that fails because its login logged out is no error:
      if (isDetached(ai)) return
      const { syncKey } = walletInfo.keys
      const { lastHash } = status
      ai.props.log.error(
        `Could not sync ${String(syncKey)} with last hash ${String(
          lastHash
        )}: ${String(error)}`
      )
      onError(error)
    })
  } else await syncPromise
}

/**
 * Syncs are serialized per repo: `syncRepo` snapshots the changes
 * folder before its network round trip and deletes those paths after
 * it, so two in-flight syncs on one repo could double-upload or drop
 * a write that landed between them. Every caller funnels through
 * here (among them the boot's `addStorageWallet`, the periodic timers,
 * the user-facing `sync()` methods, and `openAppRepo`'s first-sync
 * retry and catch-up), so overlapping requests simply run one after
 * the other.
 */
const storageSyncQueues = new Map<string, Promise<unknown>>()

export function syncStorageWallet(
  ai: ApiInput,
  walletId: string
): Promise<string[]> {
  return runQueued(
    storageSyncQueues,
    walletId,
    async () => await doSyncStorageWallet(ai, walletId)
  )
}

async function doSyncStorageWallet(
  ai: ApiInput,
  walletId: string
): Promise<string[]> {
  const { dispatch, syncClient } = ai.props

  // The wallet may have been deleted (or the user logged out)
  // while this sync waited in line:
  if (isDetached(ai)) throw new Error(DETACHED)
  const storageWallet = ai.props.state.storageWallets[walletId]
  if (storageWallet == null) throw new Error(DETACHED)
  const { paths, status } = storageWallet

  return await syncRepo(syncClient, paths, { ...status }).then(
    ({ changes, status }) => {
      dispatch({
        type: 'STORAGE_WALLET_SYNCED',
        payload: { id: walletId, changes: Object.keys(changes), status }
      })
      return Object.keys(changes)
    }
  )
}

const DETACHED = 'This storage wallet is no longer attached'

/**
 * True once the login whose pixie owns `ai` has logged out. The
 * account pixie's `destroy` replaces its `state` with one that holds
 * only an empty `accounts` table, so an action still running on that
 * input finds no storage wallets at all.
 */
function isDetached(ai: ApiInput): boolean {
  const state: Partial<RootState> = ai.props.state
  return state.storageWallets == null
}
