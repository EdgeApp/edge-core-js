import { lt } from 'biggystring'
import { buildReducer, filterReducer, memoizeReducer } from 'redux-keto'

import {
  EdgeAddress,
  EdgeAssetAction,
  EdgeBalanceMap,
  EdgeBalances,
  EdgeCurrencyInfo,
  EdgeMemo,
  EdgeStakingStatus,
  EdgeSyncStatus,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxAction,
  EdgeWalletInfo,
  EdgeWalletInfoFull,
  JsonObject
} from '../../../types/types'
import { compare } from '../../../util/compare'
import { RootAction } from '../../actions'
import { findCurrencyPluginId } from '../../plugins/plugins-selectors'
import { RootState } from '../../root-reducer'
import { TransactionFile } from './currency-wallet-cleaners'
import { uniqueStrings } from './enabled-tokens'

/** Maps from txid hash to file creation date & path. */
export interface TxFileNames {
  [txidHash: string]: {
    creationDate: number
    fileName: string
  }
}

/** Maps from txid hash to file contents (in JSON). */
export interface TxFileJsons {
  [txidHash: string]: TransactionFile
}

/** Maps from txid hash to creation date. */
export interface TxidHashes {
  [txidHash: string]: {
    date: number
    txid?: string
  }
}

export interface MergedTransaction {
  blockHeight: number
  chainAction?: EdgeTxAction
  chainAssetAction: Map<EdgeTokenId, EdgeAssetAction>
  confirmations: EdgeTransaction['confirmations']
  date: number
  feeRateUsed?: object
  isSend: boolean
  memos: EdgeMemo[]
  nativeAmount: EdgeBalanceMap
  networkFee: EdgeBalanceMap
  otherParams?: object
  ourReceiveAddresses: string[]
  signedTx: string
  txid: string
}

export interface CurrencyWalletState {
  readonly accountId: string
  readonly pluginId: string

  readonly paused: boolean

  readonly addresses: { [tokenIdKey: string]: EdgeAddress[] }
  readonly allEnabledTokenIds: string[]
  readonly balanceMap: EdgeBalanceMap
  readonly balances: EdgeBalances
  readonly changeServiceSubscriptions: ChangeServiceSubscription[]
  readonly currencyInfo: EdgeCurrencyInfo
  readonly detectedTokenIds: string[]
  readonly enabledTokenIds: string[]
  readonly enabledTokensDirtyIds: string[]
  readonly tokenFile: TokensFileState
  readonly tokenFileDirty: boolean
  readonly tokenFileLoaded: boolean
  readonly walletSettings: JsonObject
  readonly walletSettingsGen: number
  readonly engineFailure: Error | null
  readonly engineStarted: boolean
  readonly fiat: string
  readonly fiatGen: number
  readonly fiatLoaded: boolean
  readonly fileNames: TxFileNames
  readonly files: TxFileJsons
  readonly gotTxs: Set<EdgeTokenId>
  readonly height: number
  readonly name: string | null
  readonly nameGen: number
  readonly nameLoaded: boolean
  readonly otherMethodNames: string[]
  readonly publicWalletInfo: EdgeWalletInfo | null
  readonly seenTxCheckpoint: string | null
  readonly sortedTxidHashes: string[]
  readonly stakingStatus: EdgeStakingStatus
  readonly syncStatus: EdgeSyncStatus
  readonly txidHashes: TxidHashes
  readonly txs: { [txid: string]: MergedTransaction }
  readonly unactivatedTokenIds: string[]
  readonly walletInfo: EdgeWalletInfoFull
}

export interface ChangeServiceSubscription {
  address: string
  status: ChangeServiceSubscriptionStatus
  checkpoint?: string
}

export type ChangeServiceSubscriptionStatus =
  | 'avoiding' // The wallet is avoiding the change service (unsupported)
  | 'listening' // The wallet is connected and listening for changes
  | 'reconnecting' // The wallet is reconnecting to the change service while its not available
  | 'subscribing' // The wallet is in the process of subscribing (supported)
  | 'subscribingSlowly' // The wallet is subscribing but response is slow, polling enabled
  | 'resubscribing' // The wallet is in the process of resubscribing due to a change-server issue (supported)
  | 'synced' // The wallet is synced to the latest network state
  | 'syncing' // The wallet is syncing historical data

export interface CurrencyWalletNext {
  readonly id: string
  readonly root: RootState
  readonly self: CurrencyWalletState
}

export const initialWalletSettings: JsonObject = {}

export const initialAddresses: { [tokenIdKey: string]: EdgeAddress[] } = {}

// Used for detectedTokenIds & enabledTokenIds:
export const initialTokenIds: string[] = []

/**
 * `Tokens.json` as this session last loaded or saved it.
 * The enabled list is undefined if this session has done neither.
 */
export interface TokensFileState {
  detectedTokenIds: string[]
  enabledTokenIds: string[] | undefined
}

export const initialTokenFile: TokensFileState = {
  detectedTokenIds: initialTokenIds,
  enabledTokenIds: undefined
}

/**
 * Copies the lists in a fixed order, so `compare` can match them.
 */
export function makeTokensFileState(file: TokensFileState): TokensFileState {
  const { detectedTokenIds, enabledTokenIds } = file
  return {
    detectedTokenIds: sortStrings(detectedTokenIds),
    enabledTokenIds:
      enabledTokenIds == null ? undefined : sortStrings(enabledTokenIds)
  }
}

function sortStrings(list: string[]): string[] {
  return [...list].sort((a, b) => (a === b ? 0 : a > b ? 1 : -1))
}

export const initialSyncStatus: EdgeSyncStatus = {
  totalRatio: 0
}

const currencyWalletInner = buildReducer<
  CurrencyWalletState,
  RootAction,
  CurrencyWalletNext
>({
  accountId(state, action, next): string {
    if (state != null) return state
    for (const accountId of Object.keys(next.root.accounts)) {
      const account = next.root.accounts[accountId]
      for (const walletId of Object.keys(account.walletInfos)) {
        if (walletId === next.id) return accountId
      }
    }
    throw new Error(`Cannot find account for walletId ${next.id}`)
  },

  allEnabledTokenIds: memoizeReducer(
    (next: CurrencyWalletNext) =>
      next.root.accounts[next.self.accountId].alwaysEnabledTokenIds[
        next.self.pluginId
      ],
    (next: CurrencyWalletNext) => next.self.enabledTokenIds,
    (alwaysEnabledTokenIds = [], enabledTokenIds = []) =>
      uniqueStrings([...alwaysEnabledTokenIds, ...enabledTokenIds])
  ),

  pluginId: memoizeReducer(
    next => next.root.login.walletInfos[next.id].type,
    next => next.root.plugins.currency,
    (walletType: string, plugins): string => {
      return findCurrencyPluginId(plugins, walletType)
    }
  ),

  paused(state, action, next): boolean {
    return state == null
      ? next.root.accounts[next.self.accountId].pauseWallets
      : action.type === 'CURRENCY_WALLET_CHANGED_PAUSED'
      ? action.payload.paused
      : state
  },

  currencyInfo(state, action, next): EdgeCurrencyInfo {
    if (state != null) return state
    const { pluginId } = next.self
    return next.root.plugins.currency[pluginId].currencyInfo
  },

  detectedTokenIds: sortStringsReducer(
    (state = initialTokenIds, action, next, prev): string[] => {
      if (action.type === 'CURRENCY_WALLET_LOADED_TOKEN_FILE') {
        // No readable file, so keep the list:
        if (action.payload.detectedTokenIds == null) return state

        // Keep the additions and removals that are not on disk yet:
        const { tokenFile = initialTokenFile } = prev?.self ?? {}
        const saved = tokenFile.detectedTokenIds
        const added = state.filter(id => !saved.includes(id))
        const removed = saved.filter(id => !state.includes(id))
        return uniqueStrings(
          [...action.payload.detectedTokenIds, ...added],
          removed
        )
      } else if (action.type === 'CURRENCY_ENGINE_DETECTED_TOKENS') {
        const { detectedTokenIds } = action.payload
        return uniqueStrings([...state, ...detectedTokenIds])
      } else if (action.type === 'CURRENCY_ENGINE_CLEARED') {
        return []
      }
      return state
    }
  ),

  enabledTokenIds: sortStringsReducer(
    (state = initialTokenIds, action, next, prev): string[] => {
      if (action.type === 'CURRENCY_WALLET_LOADED_TOKEN_FILE') {
        // No readable file, so keep the cache-seeded list and any
        // unsaved toggles already applied to it:
        const { detectedTokenIds, enabledTokenIds } = action.payload
        if (enabledTokenIds == null) return state

        // Only the legacy file lacks a detected list. That file is out of
        // date once this session has loaded or saved `Tokens.json`:
        if (
          detectedTokenIds == null &&
          prev?.self.tokenFile.enabledTokenIds != null
        ) {
          return state
        }

        // Unsaved user toggles win over the file we just loaded, but
        // only for the token ids the user actually touched - the
        // rest of the file may hold changes from another device.
        // The toggles stay dirty, so the tokenSaver writes them out:
        const dirtyIds = prev?.self.enabledTokensDirtyIds ?? []
        if (dirtyIds.length === 0) return enabledTokenIds
        const enabled = dirtyIds.filter(id => state.includes(id))
        const disabled = dirtyIds.filter(id => !state.includes(id))
        return uniqueStrings([...enabledTokenIds, ...enabled], disabled)
      } else if (action.type === 'CURRENCY_WALLET_ENABLED_TOKENS_CHANGED') {
        return action.payload.enabledTokenIds
      } else if (action.type === 'CURRENCY_WALLET_CACHE_LOADED') {
        return action.payload.enabledTokenIds
      } else if (action.type === 'CURRENCY_ENGINE_DETECTED_TOKENS') {
        const { enablingTokenIds } = action.payload
        return uniqueStrings([...state, ...enablingTokenIds])
      }
      return state
    }
  ),

  changeServiceSubscriptions(state = [], action) {
    if (action.type === 'CURRENCY_ENGINE_UPDATE_CHANGE_SERVICE_SUBSCRIPTIONS') {
      const filteredState = state.filter(subscription => {
        return !action.payload.subscriptions.some(
          sub => sub.address === subscription.address
        )
      })
      return [...filteredState, ...action.payload.subscriptions]
    }
    if (action.type === 'CURRENCY_WALLET_LOADED_SUBSCRIBED_ADDRESSES') {
      // When loading from disk, replace the state with loaded subscriptions
      return action.payload.subscribedAddresses
    }
    return state
  },

  enabledTokensDirtyIds(state = initialTokenIds, action, next, prev): string[] {
    switch (action.type) {
      case 'CURRENCY_WALLET_ENABLED_TOKENS_CHANGED':
      case 'CURRENCY_ENGINE_DETECTED_TOKENS': {
        // Remember which ids these actions actually toggled, so a
        // racing load can preserve exactly those:
        const prevIds = prev?.self.enabledTokenIds ?? initialTokenIds
        const nextIds = next.self.enabledTokenIds
        if (nextIds === prevIds) return state
        const toggled = [
          ...nextIds.filter(id => !prevIds.includes(id)),
          ...prevIds.filter(id => !nextIds.includes(id))
        ].filter(id => !state.includes(id))
        return toggled.length === 0 ? state : [...state, ...toggled]
      }

      case 'CURRENCY_WALLET_SAVED_TOKEN_FILE': {
        // These toggles are on disk, so a future load will include them.
        // Keep the ones made while the file was being written:
        const { enabledTokenIds } = action.payload
        const unsaved = state.filter(
          id =>
            enabledTokenIds.includes(id) !==
            next.self.enabledTokenIds.includes(id)
        )
        return unsaved.length === state.length ? state : unsaved
      }
    }
    return state
  },

  tokenFile(state = initialTokenFile, action): TokensFileState {
    switch (action.type) {
      case 'CURRENCY_WALLET_LOADED_TOKEN_FILE': {
        const { detectedTokenIds, enabledTokenIds } = action.payload
        if (detectedTokenIds == null) return state
        const out = makeTokensFileState({ detectedTokenIds, enabledTokenIds })
        return compare(out, state) ? state : out
      }

      case 'CURRENCY_WALLET_SAVED_TOKEN_FILE': {
        const out = makeTokensFileState(action.payload)
        return compare(out, state) ? state : out
      }
    }
    return state
  },

  tokenFileDirty(state = false, action, next, prev): boolean {
    switch (action.type) {
      case 'CURRENCY_WALLET_LOADED_TOKEN_FILE':
        // Stay dirty if the user changed tokens before the file loaded,
        // so the tokenSaver writes those changes back out:
        return state

      case 'CURRENCY_WALLET_SAVED_TOKEN_FILE':
        // The file is on disk, so it's only dirty if something changed
        // while it was being written:
        return (
          !compare(
            next.self.detectedTokenIds,
            action.payload.detectedTokenIds
          ) ||
          !compare(next.self.enabledTokenIds, action.payload.enabledTokenIds)
        )

      case 'CURRENCY_ENGINE_CLEARED':
      case 'CURRENCY_ENGINE_DETECTED_TOKENS':
      case 'CURRENCY_WALLET_ENABLED_TOKENS_CHANGED':
        // These actions might update the file, so check for diffs.
        // Without one, an earlier change may still be waiting to save:
        return (
          state ||
          next.self.detectedTokenIds !== prev.self.detectedTokenIds ||
          next.self.enabledTokenIds !== prev.self.enabledTokenIds
        )

      default:
        return state
    }
  },

  tokenFileLoaded(state = false, action): boolean {
    // A resync does not clear this. It does not reload the file, so
    // clearing this would stop the savers until the next login:
    return action.type === 'CURRENCY_WALLET_LOADED_TOKEN_FILE' ? true : state
  },

  walletSettings(
    state = initialWalletSettings,
    action,
    next,
    prev
  ): JsonObject {
    switch (action.type) {
      case 'CURRENCY_WALLET_LOADED_WALLET_SETTINGS_FILE':
        // A load that began before a user change read the disk too
        // early, so the change wins (it wrote the file before
        // dispatching). A load that began after it saw the write:
        if (action.payload.loadGen !== (prev.self?.walletSettingsGen ?? 0)) {
          return state
        }
        return action.payload.walletSettings
      case 'CURRENCY_WALLET_CHANGED_WALLET_SETTINGS':
        return action.payload.walletSettings
      default:
        return state
    }
  },

  walletSettingsGen(state = 0, action): number {
    // Each user change starts a new generation, which is what tells
    // a file load whether it began before or after the change:
    return action.type === 'CURRENCY_WALLET_CHANGED_WALLET_SETTINGS'
      ? state + 1
      : state
  },

  engineFailure(state = null, action): Error | null {
    if (action.type === 'CURRENCY_ENGINE_FAILED') {
      const { error } = action.payload
      if (error instanceof Error) return error
      return new Error(String(error))
    }
    return state
  },

  engineStarted(state = false, action): boolean {
    return action.type === 'CURRENCY_ENGINE_STARTED'
      ? true
      : action.type === 'CURRENCY_ENGINE_STOPPED'
      ? false
      : state
  },

  fiat(state = '', action, next, prev): string {
    switch (action.type) {
      case 'CURRENCY_WALLET_CACHE_LOADED':
        return action.payload.fiatCurrencyCode

      case 'CURRENCY_WALLET_FIAT_CHANGED': {
        // A load that began before a user change read the disk too
        // early, so the change wins (it wrote the file before
        // dispatching). A load that began after it saw the write:
        const { loadGen } = action.payload
        if (loadGen != null && loadGen !== (prev.self?.fiatGen ?? 0)) {
          return state
        }
        return action.payload.fiatCurrencyCode
      }
    }
    return state
  },

  fiatGen(state = 0, action): number {
    // Each user change starts a new generation, which is what tells
    // a file load whether it began before or after the change:
    return action.type === 'CURRENCY_WALLET_FIAT_CHANGED' &&
      action.payload.loadGen == null
      ? state + 1
      : state
  },

  fiatLoaded(state = false, action): boolean {
    return action.type === 'CURRENCY_WALLET_FIAT_CHANGED' ||
      action.type === 'CURRENCY_WALLET_CACHE_LOADED'
      ? true
      : state
  },

  files(state = {}, action): TxFileJsons {
    switch (action.type) {
      case 'CURRENCY_WALLET_FILE_CHANGED': {
        const { json, txidHash } = action.payload
        const out = { ...state }
        out[txidHash] = json
        return out
      }
      case 'CURRENCY_WALLET_FILES_LOADED': {
        const { files } = action.payload
        return {
          ...state,
          ...files
        }
      }
    }
    return state
  },

  fileNames(state = {}, action): TxFileNames {
    switch (action.type) {
      case 'CURRENCY_WALLET_FILE_NAMES_LOADED': {
        const { txFileNames } = action.payload
        return {
          ...state,
          ...txFileNames
        }
      }
      case 'CURRENCY_WALLET_FILE_CHANGED': {
        const { fileName, creationDate, txidHash } = action.payload
        if (
          state[txidHash] == null ||
          creationDate < state[txidHash].creationDate
        ) {
          state[txidHash] = { creationDate, fileName }
        }
        return state
      }
    }
    return state
  },

  syncStatus(state = initialSyncStatus, action): EdgeSyncStatus {
    switch (action.type) {
      case 'CURRENCY_ENGINE_CHANGED_SYNC_STATUS': {
        return action.payload.status
      }
      case 'CURRENCY_ENGINE_CLEARED': {
        return initialSyncStatus
      }
    }
    return state
  },

  otherMethodNames: sortStringsReducer(
    (state = initialTokenIds, action): string[] => {
      switch (action.type) {
        case 'CURRENCY_WALLET_OTHER_METHOD_NAMES_CHANGED':
          // The engine's method list is authoritative:
          return action.payload.names

        case 'CURRENCY_WALLET_CACHE_LOADED':
          // Seed cached names, but never overwrite an engine answer
          // (the seed only ever fires before the engine exists):
          if (state.length > 0) return state
          return action.payload.otherMethodNames
      }
      return state
    }
  ),

  addresses(
    state = initialAddresses,
    action
  ): { [tokenIdKey: string]: EdgeAddress[] } {
    switch (action.type) {
      case 'CURRENCY_WALLET_ADDRESSES_CHANGED': {
        // The engine's answer is authoritative for its own tokenId.
        // Keep the existing state when nothing changed, so downstream
        // reference checks (the cache saver, yaob diffing) see no
        // phantom update:
        const { addresses, tokenId } = action.payload
        const key = tokenId ?? ''
        if (compare(state[key], addresses)) return state
        return { ...state, [key]: addresses }
      }

      case 'CURRENCY_WALLET_CACHE_LOADED':
        // Seed cached addresses, but never overwrite an engine answer
        // (the seed only ever fires before the engine exists):
        if (Object.keys(state).length > 0) return state
        return action.payload.addresses
    }
    return state
  },

  balanceMap(state = new Map(), action): Map<EdgeTokenId, string> {
    if (action.type === 'CURRENCY_ENGINE_CHANGED_BALANCE') {
      const { balance, tokenId } = action.payload
      // Keep the existing Map when nothing changed, so downstream
      // reference checks (memoized reducers, the cache saver, yaob
      // diffing) see no phantom update:
      if (state.get(tokenId) === balance) return state
      const out = new Map(state)
      out.set(tokenId, balance)
      return out
    }
    if (action.type === 'CURRENCY_WALLET_CACHE_LOADED') {
      // Seed cached balances, but never overwrite live engine data:
      const out = new Map(state)
      for (const [tokenId, balance] of action.payload.balanceMap) {
        if (!out.has(tokenId)) out.set(tokenId, balance)
      }
      return out
    }
    return state
  },

  balances: memoizeReducer(
    next => next.self.balanceMap,
    next => next.self.currencyInfo,
    next =>
      next.root.accounts[next.self.accountId].allTokens[next.self.pluginId],
    (balanceMap, currencyInfo, allTokens = {}) => {
      const out: EdgeBalances = {}
      for (const tokenId of balanceMap.keys()) {
        const balance = balanceMap.get(tokenId)
        // A cached token balance can arrive before the deferred
        // builtin-token load defines its token; skip it until then:
        const tokenInfo = tokenId == null ? currencyInfo : allTokens[tokenId]
        if (tokenInfo == null) continue
        const { currencyCode } = tokenInfo
        if (balance != null) out[currencyCode] = balance
      }
      return out
    }
  ),

  height(state = 0, action): number {
    return action.type === 'CURRENCY_ENGINE_CHANGED_HEIGHT'
      ? action.payload.height
      : state
  },

  name(state = null, action, next, prev): string | null {
    switch (action.type) {
      case 'CURRENCY_WALLET_CACHE_LOADED':
        return action.payload.name

      case 'CURRENCY_WALLET_NAME_CHANGED': {
        // A load that began before a user rename read the disk too
        // early, so the rename wins (it wrote the file before
        // dispatching). A load that began after it saw the write:
        const { loadGen } = action.payload
        if (loadGen != null && loadGen !== (prev.self?.nameGen ?? 0)) {
          return state
        }
        return action.payload.name
      }
    }
    return state
  },

  nameGen(state = 0, action): number {
    // Each user rename starts a new generation, which is what tells
    // a file load whether it began before or after the rename:
    return action.type === 'CURRENCY_WALLET_NAME_CHANGED' &&
      action.payload.loadGen == null
      ? state + 1
      : state
  },

  nameLoaded(state = false, action): boolean {
    return action.type === 'CURRENCY_WALLET_NAME_CHANGED' ||
      action.type === 'CURRENCY_WALLET_CACHE_LOADED'
      ? true
      : state
  },

  seenTxCheckpoint(state = null, action) {
    return action.type === 'CURRENCY_ENGINE_SEEN_TX_CHECKPOINT_CHANGED'
      ? action.payload.checkpoint
      : state
  },

  sortedTxidHashes: memoizeReducer(
    next => next.self.txidHashes,
    txidHashes =>
      Object.keys(txidHashes).sort((txidHash1, txidHash2) => {
        if (txidHashes[txidHash1].date > txidHashes[txidHash2].date) return -1
        if (txidHashes[txidHash1].date < txidHashes[txidHash2].date) return 1
        return 0
      })
  ),

  stakingStatus(state = { stakedAmounts: [] }, action): EdgeStakingStatus {
    switch (action.type) {
      case 'CURRENCY_ENGINE_CHANGED_STAKING':
        return action.payload.stakingStatus

      case 'CURRENCY_WALLET_CACHE_LOADED':
        // Last-known locked rows. Without them a cache-seeded wallet
        // reports its whole cached balance as spendable until the
        // engine reports the real stake:
        return action.payload.stakingStatus ?? state
    }
    return state
  },

  txidHashes(state = {}, action) {
    switch (action.type) {
      case 'CURRENCY_ENGINE_CHANGED_TXS': {
        return mergeTxidHashes(state, action.payload.txidHashes)
      }
      case 'CURRENCY_WALLET_FILE_NAMES_LOADED': {
        const { txFileNames } = action.payload
        const newTxidHashes: TxidHashes = {}
        for (const txidHash of Object.keys(txFileNames)) {
          newTxidHashes[txidHash] = {
            date: txFileNames[txidHash].creationDate
          }
        }
        return mergeTxidHashes(state, newTxidHashes)
      }
    }
    return state
  },

  txs(state = {}, action, next): { [txid: string]: MergedTransaction } {
    switch (action.type) {
      case 'CHANGE_MERGE_TX': {
        const { tx } = action.payload
        const out = { ...state }
        out[tx.txid] = tx
        return out
      }
      case 'CURRENCY_ENGINE_CHANGED_TXS': {
        const { txs } = action.payload
        const out = { ...state }
        for (const tx of txs) {
          out[tx.txid] = mergeTx(tx, out[tx.txid])
        }
        return out
      }
      case 'CURRENCY_ENGINE_CLEARED':
        return {}
    }
    return state
  },

  unactivatedTokenIds(state = [], action): string[] {
    switch (action.type) {
      case 'CURRENCY_ENGINE_CHANGED_UNACTIVATED_TOKEN_IDS': {
        return action.payload.unactivatedTokenIds
      }
      case 'CURRENCY_ENGINE_CLEARED': {
        return []
      }
    }
    return state
  },

  gotTxs(state = new Set(), action): Set<EdgeTokenId> {
    switch (action.type) {
      case 'CURRENCY_ENGINE_GOT_TXS': {
        const { tokenId } = action.payload
        const out = new Set(state)
        out.add(tokenId)
        return out
      }
      case 'CURRENCY_ENGINE_CLEARED':
        return new Set()
      default:
        return state
    }
  },

  walletInfo(state, action, next) {
    return next.root.login.walletInfos[next.id]
  },

  publicWalletInfo(state = null, action): EdgeWalletInfo | null {
    switch (action.type) {
      case 'CURRENCY_WALLET_PUBLIC_INFO':
        return action.payload.walletInfo

      case 'CURRENCY_WALLET_CACHE_LOADED':
        return action.payload.publicWalletInfo ?? state
    }
    return state
  }
})

function mergeTxidHashes(a: TxidHashes, b: TxidHashes): TxidHashes {
  const out: TxidHashes = { ...a }
  for (const hash of Object.keys(b)) {
    const oldItem = out[hash]
    const newItem = b[hash]
    out[hash] =
      oldItem == null
        ? newItem
        : {
            date: Math.min(newItem.date, oldItem.date),
            txid: newItem.txid ?? oldItem.txid
          }
  }
  return out
}

export const currencyWalletReducer = filterReducer<
  CurrencyWalletState,
  RootAction,
  CurrencyWalletNext,
  RootAction
>(currencyWalletInner, (action, next) => {
  // The bulk loader seeds every wallet in one dispatch;
  // hand each wallet its own seed as the per-wallet action:
  if (action.type === 'CURRENCY_WALLETS_CACHE_LOADED') {
    const seed = action.payload.seeds[next.id]
    if (seed == null) return { type: 'UPDATE_NEXT' }
    return {
      type: 'CURRENCY_WALLET_CACHE_LOADED',
      payload: { ...seed, walletId: next.id }
    }
  }

  return /^CURRENCY_/.test(action.type) &&
    'payload' in action &&
    typeof action.payload === 'object' &&
    'walletId' in action.payload &&
    action.payload.walletId === next.id
    ? action
    : { type: 'UPDATE_NEXT' }
})

/**
 * Merges a new incoming transaction with an existing transaction.
 */
export function mergeTx(
  tx: EdgeTransaction,
  oldTx: MergedTransaction | undefined
): MergedTransaction {
  const {
    confirmations = 'unconfirmed',
    isSend = lt(tx.nativeAmount, '0'),
    tokenId = null
  } = tx

  const out: MergedTransaction = {
    blockHeight: tx.blockHeight,
    chainAction: tx.chainAction,
    chainAssetAction: new Map(oldTx?.chainAssetAction ?? []),
    confirmations,
    date: tx.date,
    isSend,
    memos: tx.memos,
    nativeAmount: new Map(oldTx?.nativeAmount ?? []),
    networkFee: new Map(oldTx?.networkFee ?? []),
    otherParams: tx.otherParams,
    ourReceiveAddresses: tx.ourReceiveAddresses,
    signedTx: tx.signedTx,
    txid: tx.txid
  }
  out.nativeAmount.set(tokenId, tx.nativeAmount)
  out.networkFee.set(tokenId, tx.networkFee ?? '0')
  if (tx.feeRateUsed != null) {
    out.feeRateUsed = tx.feeRateUsed
  }
  if (tx.parentNetworkFee != null) {
    out.networkFee.set(null, String(tx.parentNetworkFee))
  }
  if (tx.chainAssetAction != null) {
    out.chainAssetAction.set(tokenId, tx.chainAssetAction)
  }

  return out
}

type StringsReducer = (
  state: string[] | undefined,
  action: RootAction,
  next?: CurrencyWalletNext,
  prev?: CurrencyWalletNext
) => string[]

function sortStringsReducer(reducer: StringsReducer): StringsReducer {
  return (state, action, next, prev) => {
    const list = reducer(state, action, next, prev)
    if (list === state) return state

    const out = sortStrings(list)
    if (state == null || !compare(out, state)) return out
    return state
  }
}
