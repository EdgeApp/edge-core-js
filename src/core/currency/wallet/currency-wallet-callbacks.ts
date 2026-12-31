import { lt } from 'biggystring'
import { asMaybe } from 'cleaners'
import { isPixieShutdownError } from 'redux-pixies'
import { emit } from 'yaob'

import { toEdgeTx } from '../../../types/tx-convert'
import {
  upgradeCurrencyCode,
  upgradeTxNetworkFees
} from '../../../types/type-helpers'
import {
  EdgeConfirmationState,
  EdgeCurrencyEngineCallbacks,
  EdgeStakingStatus,
  EdgeSubscribedAddress,
  EdgeSyncStatus,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTransactionEvent
} from '../../../types/types'
import { compare } from '../../../util/compare'
import { enableTestMode, pushUpdate } from '../../../util/updateQueue'
import {
  findAccountDatabase,
  getAccountDatabase
} from '../../db/account-database'
import { saveSyncedHash } from '../../db/tx-meta-mirror'
import {
  makeTxWriteQueue,
  TxWriteQueue,
  walletTxWriteQueue
} from '../../db/tx-write-queue'
import { StorageWalletStatus } from '../../storage/storage-reducer'
import { getStorageWalletLastChanges } from '../../storage/storage-selectors'
import { asIntegerString } from './currency-wallet-cleaners'
import {
  findShownAssets,
  findStaleConfirmations,
  isConfirmationShown,
  readTxEvents,
  TxEventKey
} from './currency-wallet-db-read'
import {
  deriveFileNameFields,
  flushDirtyTxMeta,
  reloadWalletFiles,
  saveSeenTxCheckpointFile
} from './currency-wallet-files'
import {
  CurrencyWalletInput,
  CurrencyWalletProps,
  whatsNew
} from './currency-wallet-pixie'
import {
  ChangeServiceSubscription,
  MergedTransaction,
  mergeTx,
  TxFileNames,
  TxidHashes
} from './currency-wallet-reducer'
import { uniqueStrings } from './enabled-tokens'
import {
  makeTxReportQueue,
  sliceTxs,
  takeReport,
  TX_SLICE_SIZE
} from './tx-report-queue'

let throttleRateLimitMs = 5000

/**
 * The time between the parts of a large event. The bridge to the app joins
 * whatever it is given within 50 ms into one message, so this is longer.
 */
const EVENT_SLICE_GAP_MS = 100

/**
 * Wraps a callback that takes transactions, or their ids, with throttling.
 * Returns a function that can be called at high frequency, and batches its
 * inputs to only call the real callback every 5 seconds. A large batch goes
 * out as several calls, a moment apart, so the app never has to parse one
 * huge message.
 */
export function makeThrottledTxCallback<T = EdgeTransaction>(
  input: { props: { log: (message: string) => void; walletId: string } },
  callback: (txArray: T[]) => void
): (txs: T[]) => void {
  const { log, walletId } = input.props

  let delayCallback = false
  let lastCallbackTime = 0
  const pendingTxs: T[] = []

  function flush(): void {
    const txs = pendingTxs.splice(0, TX_SLICE_SIZE)
    lastCallbackTime = Date.now()
    if (pendingTxs.length > 0) setTimeout(flush, EVENT_SLICE_GAP_MS)
    else delayCallback = false
    callback(txs)
  }

  return (txArray: T[]) => {
    pendingTxs.push(...txArray)
    if (delayCallback) {
      log(`throttledTxCallback delay, walletId: ${walletId}`)
      return
    }
    delayCallback = true
    if (Date.now() - lastCallbackTime > throttleRateLimitMs) {
      flush()
    } else {
      log(`throttledTxCallback delay, walletId: ${walletId}`)
      setTimeout(flush, throttleRateLimitMs)
    }
  }
}

/**
 * Writes what an engine reported into the transaction database.
 *
 * An engine that knows nothing about the database still populates it,
 * because the core translates what it already reports. The write goes
 * through the wallet's queue, which retries a write that could succeed later:
 * the engine will not report an unchanged transaction again, so a dropped
 * write would be a transaction the database never has. The promise resolves
 * once the queue is done with the batch, which can also mean it was given up,
 * as `tx-write-queue.ts` explains. The engine's own callback never awaits it.
 */
function writeToDatabase(
  queue: TxWriteQueue,
  pluginId: string,
  txs: EdgeTransaction[]
): Promise<void> {
  return queue.push(txs.map(tx => toEdgeTx(tx, pluginId)))
}

/**
 * The one queue every write of this wallet's transactions goes through.
 *
 * Whoever writes for a wallet takes this once, as it starts. An archived
 * wallet can come back before its old engine has shut down, and a queue looked
 * up at that point is the new engine's, where an old report would land over a
 * newer one. The queue the old engine started with has stopped, and drops it.
 */
export function walletQueue(input: CurrencyWalletInput): TxWriteQueue {
  const { io, walletId } = input.props
  const { accountId } = input.props.walletState
  return walletTxWriteQueue(io, walletId, () => {
    const database = getAccountDatabase(input, accountId)
    const opts = {
      onError: (error: unknown) => input.props.onError(error),
      warn: (message: string) => input.props.log.warn(message),
      walletId
    }
    const { changed, driver } = database
    return makeTxReportQueue(
      makeTxWriteQueue({ ...opts, changed, driver }),
      opts
    )
  })
}

/**
 * Tells a wallet's listeners about metadata that reached the database from a
 * file, rather than from an engine or an edit.
 *
 * A list that was read before the rows arrived shows those transactions with
 * no name or note, and it only listens to its wallet. The transactions are
 * read once the throttle lets the event go, so one that waited cannot replace
 * a newer edit.
 */
export function makeMetadataReporter(
  input: CurrencyWalletInput
): (txids: string[]) => void {
  // Captured now, since the wallet's state is gone after a logout:
  const { accountId, currencyInfo, pluginId } = input.props.walletState

  async function report(txids: string[]): Promise<void> {
    const database = findAccountDatabase(input, accountId)
    if (database == null) return
    const { driver } = database

    const allTokens = input.props.state.accounts[accountId].allTokens[pluginId]
    const keys: TxEventKey[] = []
    for (const { txid, tokenId } of await findShownAssets(
      input,
      driver,
      txids
    )) {
      const { currencyCode } =
        tokenId == null ? currencyInfo : allTokens[tokenId] ?? {}
      // Nothing can list a token the account does not know:
      if (currencyCode == null) continue
      keys.push({ txid, tokenId, currencyCode, isNew: false })
    }
    if (keys.length === 0) return

    const { changed } = await readTxEvents(input, driver, keys)
    const walletApi = input.props.walletOutput?.walletApi
    if (walletApi != null && changed.length > 0) {
      emit(walletApi, 'transactionsChanged', changed)
    }
  }

  const throttledReport = makeThrottledTxCallback<string>(input, txids => {
    report([...new Set(txids)]).catch((error: unknown) => {
      // A logout closes the database under a read, which is not an error:
      if (findAccountDatabase(input, accountId) == null) return
      input.props.onError(error)
    })
  })

  return txids => {
    if (txids.length > 0) throttledReport(txids)
  }
}

/**
 * Returns a callback structure suitable for passing to a currency engine.
 */
export function makeCurrencyWalletCallbacks(
  input: CurrencyWalletInput
): EdgeCurrencyEngineCallbacks {
  const { walletId } = input.props

  // If this is a unit test, lower throttling to something testable:
  if (walletId === 'narfavJN4rp9ZzYigcRj1i0vrU2OAGGp4+KksAksj54=') {
    throttleRateLimitMs = 25
    enableTestMode()
  }

  const throttledOnTxChanged = makeThrottledTxCallback(
    input,
    (txArray: EdgeTransaction[]) => {
      if (input.props.walletOutput?.walletApi != null) {
        emit(input.props.walletOutput.walletApi, 'transactionsChanged', txArray)
      }
    }
  )

  const throttledOnNewTx = makeThrottledTxCallback(
    input,
    (txArray: EdgeTransaction[]) => {
      if (input.props.walletOutput?.walletApi != null) {
        emit(input.props.walletOutput.walletApi, 'newTransactions', txArray)
      }
    }
  )

  // Captured now, since the wallet's state is gone after a logout:
  const { accountId } = input.props.walletState
  const queue = walletQueue(input)

  /** A logout closes the database under a read, which is not an error. */
  function onReadError(error: unknown): void {
    if (findAccountDatabase(input, accountId) == null) return
    input.props.onError(error)
  }

  // The details of each asset's last report, while it counts confirmations:
  const lastDetails = new Map<string, UnmergedDetails>()

  /** Handles one slice of what an engine reported, from Redux to events. */
  function takeTxEvents(txEvents: EdgeTransactionEvent[]): void {
    const { currencyInfo, pluginId } = input.props.walletState
    const allTokens = input.props.state.accounts[accountId].allTokens[pluginId]

    // Grab stuff from redux:
    const { state } = input.props
    const { txs: reduxTxs } = input.props.walletState
    const readerDatabase = findAccountDatabase(input, accountId)

    const txidHashes: TxidHashes = {}
    const txFileNames: TxFileNames = {}
    const keys: TxEventKey[] = []
    const reportedTxs: EdgeTransaction[] = []
    for (const txEvent of txEvents) {
      const { isNew, transaction: tx } = txEvent
      const { txid } = tx

      const details = findUnmergedDetails(tx)
      const detailsKey = `${tx.tokenId ?? ''}:${txid}`
      const hasNewDetails =
        details != null && !compare(details, lastDetails.get(detailsKey))
      if (typeof tx.confirmations !== 'number') lastDetails.delete(detailsKey)
      else if (details != null) lastDetails.set(detailsKey, details)

      // Verify that something has changed:
      const reduxTx = mergeTx(tx, reduxTxs[txid])
      if (compare(reduxTx, reduxTxs[txid]) && tx.metadata == null) {
        reportedTxs.push(tx)
        continue
      }

      // Engines that count confirmations report every recent transaction at
      // each block. The core works its own count out from the height, which
      // changes in a moment, so an event now would only repeat the old one.
      // The count is not stored either, so there is nothing to write. A report
      // that also brings details Redux does not hold is stored and announced:
      if (
        !hasNewDetails &&
        tx.metadata == null &&
        isCountChange(reduxTx, reduxTxs[txid]) &&
        readerDatabase != null &&
        isConfirmationShown(input, readerDatabase.driver, txid, tx.tokenId)
      ) {
        continue
      }
      reportedTxs.push(tx)

      // Ensure the transaction has metadata:
      const { creationDate, fileName, txidHash } = deriveFileNameFields(
        state,
        walletId,
        txid,
        tx.date
      )

      // Setup the metadata in memory only if we don't have if for the
      // transaction. Transaction metadata share a single file with the core,
      // so we only need to do this once (regardless of whether the
      // transaction is new).
      // TODO: Remove this once the core is refactored to no longer depend on
      // this state being in memory to get its job done for transaction
      // related routines.
      if (
        input.props.walletState.fileNames[txidHash] == null &&
        txFileNames[txidHash] == null
      ) {
        txFileNames[txidHash] = { creationDate, fileName }
      }

      keys.push({
        txid,
        tokenId: tx.tokenId,
        currencyCode:
          tx.tokenId == null
            ? currencyInfo.currencyCode
            : allTokens[tx.tokenId]?.currencyCode ?? tx.currencyCode,
        isNew
      })
      txidHashes[txidHash] = { date: reduxTx.date, txid }
    }

    if (reportedTxs.length === 0) return

    // One action for all of them, since every wallet in the account runs its
    // reducers and pixies for each:
    if (Object.keys(txFileNames).length > 0) {
      input.props.dispatch({
        type: 'CURRENCY_WALLET_FILES_NAMED',
        payload: { txFileNames, walletId }
      })
    }

    // Redux first, since `saveTx` looks the transaction up there:
    input.props.dispatch({
      type: 'CURRENCY_ENGINE_CHANGED_TXS',
      payload: { txs: reportedTxs, walletId, txidHashes }
    })

    // Then the database, and only then the events, which carry what was
    // written read back with its metadata. A batch still retrying emits
    // when it lands:
    writeToDatabase(queue, pluginId, reportedTxs)
      .then(async () => {
        if (keys.length === 0) return
        const database = findAccountDatabase(input, accountId)
        if (database == null) return
        const { created, changed } = await readTxEvents(
          input,
          database.driver,
          keys
        )
        if (changed.length > 0) throttledOnTxChanged(changed)
        if (created.length > 0) throttledOnNewTx(created)
      })
      .catch(onReadError)
  }

  const out: EdgeCurrencyEngineCallbacks = {
    onAddressesChecked(ratio: number) {
      pushUpdate({
        id: walletId,
        action: 'onSyncStatusChanged',
        updateFunc: () => {
          input.props.dispatch({
            type: 'CURRENCY_ENGINE_CHANGED_SYNC_STATUS',
            payload: { status: { totalRatio: ratio }, walletId }
          })
        }
      })
    },

    onNewTokens(tokenIds: string[]) {
      pushUpdate({
        id: walletId,
        action: 'onNewTokens',
        updateFunc: () => {
          // Before we update redux, figure out what's truly new:
          const { detectedTokenIds, enabledTokenIds } = input.props.walletState
          const enablingTokenIds = uniqueStrings(tokenIds, [
            ...detectedTokenIds,
            ...enabledTokenIds
          ])

          // Logging:
          const added = whatsNew(tokenIds, detectedTokenIds)
          const removed = whatsNew(detectedTokenIds, tokenIds)
          const shortId = walletId.slice(0, 2)
          input.props.log.warn(
            `enabledTokenIds: ${shortId} engine detected tokens, add [${added}], remove [${removed}]`
          )

          // Update redux:
          input.props.dispatch({
            type: 'CURRENCY_ENGINE_DETECTED_TOKENS',
            payload: {
              detectedTokenIds: tokenIds,
              enablingTokenIds,
              walletId
            }
          })

          // Fire an event to the GUI:
          if (enablingTokenIds.length > 0) {
            const walletApi = input.props?.walletOutput?.walletApi
            if (walletApi != null) {
              emit(walletApi, 'enabledDetectedTokens', enablingTokenIds)
            }
          }
        }
      })
    },

    onUnactivatedTokenIdsChanged(unactivatedTokenIds: string[]) {
      pushUpdate({
        id: walletId,
        action: 'onUnactivatedTokenIdsChanged',
        updateFunc: () => {
          input.props.dispatch({
            type: 'CURRENCY_ENGINE_CHANGED_UNACTIVATED_TOKEN_IDS',
            payload: { unactivatedTokenIds, walletId }
          })
        }
      })
    },

    onBalanceChanged(currencyCode: string, balance: string) {
      const { currencyInfo, pluginId } = input.props.walletState
      const allTokens =
        input.props.state.accounts[accountId].allTokens[pluginId]

      if (currencyCode === currencyInfo.currencyCode) {
        out.onTokenBalanceChanged(null, balance)
      } else {
        const { tokenId } = upgradeCurrencyCode({
          allTokens,
          currencyInfo,
          currencyCode
        })
        if (tokenId != null) out.onTokenBalanceChanged(tokenId, balance)
      }
    },

    onTokenBalanceChanged(tokenId: EdgeTokenId, balance: string) {
      const clean = asMaybe(asIntegerString)(balance)
      if (clean == null) {
        input.props.onError(
          new Error(
            `Plugin sent bogus balance for ${String(tokenId)}: "${balance}"`
          )
        )
        return
      }
      pushUpdate({
        id: `${walletId}==${String(tokenId)}`,
        action: 'onTokenBalanceChanged',
        updateFunc: () => {
          input.props.dispatch({
            type: 'CURRENCY_ENGINE_CHANGED_BALANCE',
            payload: { balance: clean, tokenId, walletId }
          })
        }
      })
    },

    // DEPRECATE: After all currency plugins implement new Confirmations API
    onBlockHeightChanged(height: number) {
      pushUpdate({
        id: walletId,
        action: 'onBlockHeightChanged',
        updateFunc: () => {
          // Notify GUI of transactions whose confirmations have changed,
          // read back so they carry their metadata:
          const database = findAccountDatabase(input, accountId)
          if (database != null) {
            const { driver } = database
            const keys = findStaleConfirmations(input, driver, height)
            if (keys.length > 0) {
              readTxEvents(input, driver, keys, height)
                .then(({ changed }) => {
                  if (changed.length > 0) throttledOnTxChanged(changed)
                })
                .catch(onReadError)
            }
          }

          // Update redux state for other consumers:
          if (height === input.props.walletState.height) return
          input.props.dispatch({
            type: 'CURRENCY_ENGINE_CHANGED_HEIGHT',
            payload: { height, walletId }
          })
        }
      })
    },

    onSeenTxCheckpoint(checkpoint: string) {
      saveSeenTxCheckpointFile(input, checkpoint).catch(error =>
        input.props.onError(error)
      )
    },

    onStakingStatusChanged(stakingStatus: EdgeStakingStatus) {
      pushUpdate({
        id: walletId,
        action: 'onStakingStatusChanged',
        updateFunc: () => {
          input.props.dispatch({
            type: 'CURRENCY_ENGINE_CHANGED_STAKING',
            payload: { stakingStatus, walletId }
          })
        }
      })
    },

    onSubscribeAddresses(
      paramsOrAddresses: EdgeSubscribedAddress[] | string[]
    ) {
      const subscribedAddresses: EdgeSubscribedAddress[] =
        paramsOrAddresses.map(param =>
          typeof param === 'string'
            ? {
                address: param,
                checkpoint: undefined
              }
            : param
        )
      // Save subscribed addresses to disk (along with current checkpoint)
      saveSeenTxCheckpointFile(
        input,
        input.props.walletState.seenTxCheckpoint ?? undefined,
        subscribedAddresses
      ).catch(error => input.props.onError(error))
      const subscriptions: ChangeServiceSubscription[] =
        subscribedAddresses.map(({ address, checkpoint }) => ({
          address,
          status: 'subscribing' as const,
          checkpoint
        }))
      // TODO: We currently have no way to remove addresses from this list.
      // This could be an issue for chains like Hedera where activating the wallet
      // causes its address to permanently change. For now we'll accept the extra
      // noise since it doesn't affect most chains.
      input.props.dispatch({
        type: 'CURRENCY_ENGINE_UPDATE_CHANGE_SERVICE_SUBSCRIPTIONS',
        payload: {
          subscriptions,
          walletId
        }
      })
    },

    onSyncStatusChanged(syncStatus: EdgeSyncStatus) {
      pushUpdate({
        id: walletId,
        action: 'onSyncStatusChanged',
        updateFunc: () => {
          input.props.dispatch({
            type: 'CURRENCY_ENGINE_CHANGED_SYNC_STATUS',
            payload: { status: syncStatus, walletId }
          })
        }
      })
    },

    onTransactions(txEvents: EdgeTransactionEvent[]) {
      const { currencyInfo, pluginId } = input.props.walletState
      const allTokens =
        input.props.state.accounts[accountId].allTokens[pluginId]

      // Sanity-check incoming transactions:
      if (txEvents == null || txEvents.length === 0) return
      const goodEvents: EdgeTransactionEvent[] = []
      for (const txEvent of txEvents) {
        const tx = txEvent.transaction
        // Backwards/Forwards compatibility:
        upgradeTxNetworkFees(tx)
        if (
          typeof tx.txid !== 'string' ||
          typeof tx.date !== 'number' ||
          typeof tx.networkFee !== 'string' ||
          typeof tx.blockHeight !== 'number' ||
          typeof tx.nativeAmount !== 'string' ||
          typeof tx.ourReceiveAddresses !== 'object'
        ) {
          // Without the transaction itself, which can hold private keys:
          input.props.onError(
            new Error(`Plugin ${pluginId} sent bogus tx ${String(tx.txid)}`)
          )
          continue
        }
        if (tx.isSend == null) tx.isSend = lt(tx.nativeAmount, '0')
        if (tx.memos == null) tx.memos = []
        if (tx.tokenId === undefined) {
          const { tokenId } = upgradeCurrencyCode({
            allTokens,
            currencyInfo,
            currencyCode: tx.currencyCode
          })
          tx.tokenId = tokenId ?? null
        }
        goodEvents.push(txEvent)
      }
      takeReport(
        queue,
        sliceTxs(goodEvents).map(events => ({
          count: events.length,
          run: () => takeTxEvents(events)
        }))
      )
    },
    onTransactionsChanged(txs: EdgeTransaction[]) {
      out.onTransactions(
        txs.map(transaction => {
          return { isNew: false, transaction }
        })
      )
    },
    onAddressChanged() {
      if (input.props.walletOutput.walletApi != null) {
        emit(input.props.walletOutput.walletApi, 'addressChanged', undefined)
      }
    },
    onWcNewContractCall(payload: object) {
      if (input.props.walletOutput.walletApi != null) {
        emit(input.props.walletOutput.walletApi, 'wcNewContractCall', payload)
      }
    },
    onTxidsChanged() {}
  }
  return out
}

/**
 * Monitors a currency wallet for changes and fires appropriate callbacks.
 */
export function watchCurrencyWallet(
  input: CurrencyWalletInput,
  /** Called with the transactions whose metadata a sync changed. */
  reportMetadata: (txids: string[]) => void
): void {
  const { walletId } = input.props

  let lastChanges: string[]
  let lastCount = 0
  let lastHash: string | undefined
  let lastStatus: StorageWalletStatus | undefined
  async function checkChanges(props: CurrencyWalletProps): Promise<void> {
    // Check for data changes:
    const { changeCount, status } = props.state.storageWallets[walletId]
    const changes = getStorageWalletLastChanges(props.state, walletId)
    // Two syncs during one reload leave only the second one's changes here:
    let copied = changeCount <= lastCount + 1
    lastCount = changeCount
    try {
      if (changes !== lastChanges) {
        lastChanges = changes
        const reloaded = await reloadWalletFiles(input, changes, reportMetadata)
        copied = copied && reloaded
      } else if (status !== lastStatus) {
        // A sync that brought nothing is still a chance to retry a write:
        await flushDirtyTxMeta(input, reportMetadata)
      }
    } catch (error: unknown) {
      copied = false
      throw error
    } finally {
      lastStatus = status
      if (!copied || status.lastHash !== lastHash) {
        lastHash = status.lastHash
        await saveSyncedHash(input, status.lastHash ?? '', copied)
      }
    }
  }
  function checkChangesLoop(): void {
    input
      .nextProps()
      .then(checkChanges)
      .then(checkChangesLoop, error => {
        if (isPixieShutdownError(error)) return
        input.props.onError(error)
        checkChangesLoop()
      })
  }
  checkChangesLoop()
}

/**
 * Returns true if the core needs to calculate the transaction's confirmation state,
 * because it still depends on the current block height.
 *
 * @deprecated Remove once all currency plugins support the new confirmations API.
 */
export const shouldCoreDetermineConfirmations = (
  confirmations: EdgeConfirmationState | undefined
): boolean => {
  return (
    typeof confirmations !== 'number' &&
    confirmations !== 'confirmed' &&
    confirmations !== 'dropped' &&
    confirmations !== 'failed'
  )
}

type UnmergedDetails = Pick<
  EdgeTransaction,
  | 'assetAction'
  | 'deviceDescription'
  | 'networkFeeOption'
  | 'networkFees'
  | 'requestedCustomFee'
  | 'savedAction'
  | 'spendTargets'
  | 'swapData'
  | 'txSecret'
>

/**
 * The parts of a report that `toEdgeTx` stores and `mergeTx` leaves out, so
 * comparing with Redux says nothing about them. Undefined if it has none.
 */
function findUnmergedDetails(tx: EdgeTransaction): UnmergedDetails | undefined {
  const out: UnmergedDetails = {
    assetAction: tx.assetAction,
    deviceDescription: tx.deviceDescription,
    networkFeeOption: tx.networkFeeOption,
    networkFees: tx.networkFees,
    requestedCustomFee: tx.requestedCustomFee,
    savedAction: tx.savedAction,
    spendTargets: tx.spendTargets,
    swapData: tx.swapData,
    txSecret: tx.txSecret
  }
  const { networkFees, ...rest } = out
  if (networkFees.length > 0) return out
  if (Object.values(rest).some(value => value != null)) return out
}

/** True if two reports differ only in how many confirmations they count. */
function isCountChange(
  tx: MergedTransaction,
  oldTx: MergedTransaction | undefined
): boolean {
  if (oldTx == null || typeof tx.confirmations !== 'number') return false
  const { confirmations } = oldTx
  return (
    (typeof confirmations === 'number' ||
      shouldCoreDetermineConfirmations(confirmations)) &&
    compare({ ...tx, confirmations }, oldTx)
  )
}

export const determineConfirmations = (
  tx: { blockHeight: number }, // Either EdgeTransaction or MergedTransaction
  blockHeight: number,
  requiredConfirmations: number = 1 // Default confirmation rule is 1 block
): EdgeTransaction['confirmations'] => {
  // If the transaction has a blockHeight >0, then it has been mined in a block
  if (tx.blockHeight > 0) {
    // Add 1 to the diff because there is 1 confirmation if the tx and network
    // block heights are equal:
    const blockConfirmations = 1 + blockHeight - tx.blockHeight
    // Negative confirmations mean the network blockHeight hasn't caught up:
    if (blockConfirmations <= 0) {
      return 'syncing'
    }
    // Return confirmed if it meets the minimum:
    if (blockConfirmations >= requiredConfirmations) {
      return 'confirmed'
    }
    // Otherwise, return the number of confirmations:
    return blockConfirmations
  }
  // Historically, tx.blockHeight === -1 has meant the transaction has been dropped
  if (tx.blockHeight < 0) {
    return 'dropped'
  }
  // Historically, tx.blockHeight === 0 has meant unconfirmed in our API.
  return 'unconfirmed'
}
