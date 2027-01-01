import { asMaybe } from 'cleaners'
import {
  combinePixies,
  filterPixie,
  PixieInput,
  stopUpdates,
  TamePixie
} from 'redux-pixies'
import { update } from 'yaob'

import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyWallet,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTxDatabase,
  JsonObject
} from '../../../types/types'
import { makePeriodicTask, PeriodicTask } from '../../../util/periodic-task'
import { snooze } from '../../../util/snooze'
import { makeTokenInfo } from '../../account/custom-tokens'
import { Dispatch } from '../../actions'
import {
  findAccountDatabase,
  getAccountDatabase
} from '../../db/account-database'
import { fileLegacyAssets } from '../../db/meta-writer'
import { ensureOwnerPrefix } from '../../db/plugin-tables'
import { makeScratchDatabase } from '../../db/scratch-database'
import { makeTxDatabase } from '../../db/tx-database-api'
import { mirrorAllTxMeta } from '../../db/tx-meta-mirror'
import {
  reviveWalletTxWriteQueue,
  stopWalletTxWriteQueue
} from '../../db/tx-write-queue'
import { makeLog } from '../../log/log'
import { ecxWalletTypes, resumeEcxProtection } from '../../login/ecx-protection'
import { getCurrencyTools } from '../../plugins/plugins-selectors'
import { RootProps, toApiInput } from '../../root-pixie'
import { readOnlyDisklet } from '../../storage/read-only-disklet'
import {
  addStorageWallet,
  SYNC_INTERVAL,
  syncStorageWallet
} from '../../storage/storage-actions'
import {
  getStorageWalletLocalDisklet,
  makeStorageWalletLocalEncryptedDisklet
} from '../../storage/storage-selectors'
import { makeCurrencyWalletApi } from './currency-wallet-api'
import {
  makeCurrencyWalletCallbacks,
  makeMetadataReporter,
  watchCurrencyWallet
} from './currency-wallet-callbacks'
import { asIntegerString } from './currency-wallet-cleaners'
import { findStaleConfirmations } from './currency-wallet-db-read'
import {
  legacyAssetKeys,
  loadAddressFiles,
  loadFiatFile,
  loadNameFile,
  loadSeenTxCheckpointFile,
  loadTokensFile,
  loadTxFileNames,
  loadWalletSettingsFile,
  writeTokensFile
} from './currency-wallet-files'
import {
  CurrencyWalletState,
  initialTokenIds,
  initialWalletSettings
} from './currency-wallet-reducer'
import { tokenIdsToCurrencyCodes, uniqueStrings } from './enabled-tokens'
import {
  engineHistoryConfig,
  EngineHistoryStatus,
  findAskableTokenIds,
  importEngineHistory,
  mergeHistoryStatus,
  noteEngineTokens
} from './engine-history'
import { getEngineScheduler } from './engine-scheduler'
import { getPublicWalletInfo } from './wallet-cache-keys'
import {
  loadWalletCacheSeed,
  walletCacheLoaderHooks
} from './wallet-cache-loader'

export interface CurrencyWalletOutput {
  readonly walletApi: EdgeCurrencyWallet | undefined
  readonly engine: EdgeCurrencyEngine | undefined
  readonly engineStarted: boolean
  readonly engineHistory: EngineHistoryStatus | undefined
  /** New when the engine learns of a custom token that was enabled before. */
  readonly watcher: EdgeTokenMap | undefined
}

export type CurrencyWalletProps = RootProps & {
  readonly walletId: string
  readonly walletState: CurrencyWalletState
  readonly walletOutput: CurrencyWalletOutput
}

export type CurrencyWalletInput = PixieInput<CurrencyWalletProps>

export const walletPixie: TamePixie<CurrencyWalletProps> = combinePixies({
  // Creates the engine for this wallet:
  engine(input: CurrencyWalletInput) {
    // Set when the wallet is deleted or the user logs out, so startup
    // work still waiting in the scheduler queue knows to give up
    // (`input.props` goes stale at destroy, so it cannot tell us):
    let destroyed = false

    // The engine-startup slot this wallet holds, if any. Kept at the
    // pixie level so `destroy` can free it: the scheduler outlives a
    // login, and a slot held through the old session's remaining
    // awaits would make the next login queue behind dead work:
    let releaseSlot: (() => void) | undefined

    // Work that outlives a logout must not touch the next session:
    // its pixie under the same wallet id would take this one's stale
    // reads as its own, and the cache saver would then persist them.
    // Every dispatch of the startup block and of the engine callbacks
    // goes through this, so anything that lands after `destroy` is
    // dropped:
    const startupInput = guardInput(input, () => destroyed)
    const dispatch: Dispatch = action => startupInput.props.dispatch(action)

    async function update(): Promise<unknown> {
      const { state, walletId, walletState } = input.props
      const { accountId, pluginId, walletInfo } = walletState
      const plugin = state.plugins.currency[pluginId]
      const { currencyCode } = plugin.currencyInfo
      reviveWalletTxWriteQueue(input.props.io, walletId)

      // On a warm account login, one bulk loader reads every wallet's
      // cache files and seeds them in a single dispatch. Hold our own
      // read until then (this update re-runs when the dispatch lands):
      if (state.accounts[accountId]?.bulkWalletSeedPending) {
        return
      }

      const reportMetadata = makeMetadataReporter(startupInput)
      try {
        const ai = toApiInput(startupInput)

        // Load the UI-state cache before the storage-wallet sync,
        // so a previously-seen wallet can emit its API object right away.
        // The bulk loader may have already seeded us; otherwise read our
        // own files (cold logins, wallets activated after login, bulk
        // misses). If either file is missing or invalid (first login,
        // schema bump, corruption), fall through to the cold path:
        let cacheSeeded =
          walletState.publicWalletInfo != null && walletState.nameLoaded
        if (!cacheSeeded) {
          const seed = await loadWalletCacheSeed(ai, walletId, accountId)

          // A logout during that read destroys this pixie, and the next
          // login runs a fresh one under the same wallet id. Seeding
          // now would overwrite that session's name, fiat and token
          // list with this one's stale read, and the repo sync below
          // would re-add the storage wallet under it:
          if (destroyed) return
          if (seed != null) {
            dispatch({
              type: 'CURRENCY_WALLET_CACHE_LOADED',
              payload: { ...seed, walletId }
            })
            if (walletCacheLoaderHooks.onFallbackSeed != null) {
              walletCacheLoaderHooks.onFallbackSeed(walletId)
            }
            cacheSeeded = true
          }
        }

        if (cacheSeeded) {
          // This wallet is already usable from its cache, so its heavy
          // startup work (repo sync, key derivation, engine creation)
          // waits its turn in a limited-concurrency queue instead of
          // racing every other wallet in the seconds after login.
          // Wallets without a cache skip the queue: they cannot emit at
          // all until this work runs, so they behave exactly as before.
          releaseSlot = await getEngineScheduler(input.props.io).acquire(
            walletId,
            () => {
              input.props.log.warn(
                `${walletId} engine startup exceeded its slot time; freeing the slot for the next wallet`
              )
            }
          )

          // The wallet may have been deleted (or the user logged out)
          // while it waited in line; the finally releases the slot:
          if (destroyed) return
          input.props.log(`${walletId} engine startup slot acquired`)
        }

        // Start the data sync:
        await addStorageWallet(ai, walletInfo)

        // Grab the freshly-synced repos:
        const { state } = input.props
        const { lastHash } = state.storageWallets[walletId].status
        const legacyDisklet = readOnlyDisklet(
          getStorageWalletLocalDisklet(state, walletInfo.id),
          { keepFiles: getAccountDatabase(ai, accountId).storage !== 'file' }
        )
        const walletLocalEncryptedDisklet =
          makeStorageWalletLocalEncryptedDisklet(
            state,
            walletInfo.id,
            input.props.io
          )

        // We need to know which transactions exist,
        // since new transactions may come in from the network:
        await loadTxFileNames(startupInput)

        // The public keys, from an earlier session when there are any:
        const tools = await getCurrencyTools(ai, pluginId)
        const publicWalletInfo = await getPublicWalletInfo(
          input.props.io,
          input.props.log,
          walletInfo,
          tools,
          input.props.walletState.publicWalletInfo ?? undefined
        )
        dispatch({
          type: 'CURRENCY_WALLET_PUBLIC_INFO',
          payload: { walletInfo: publicWalletInfo, walletId }
        })

        // Load the last seen transaction checkpoint into memory.
        // This also loads subscribed addresses from the same file.
        const { checkpoint: seenTxCheckpoint, subscribedAddresses } =
          await loadSeenTxCheckpointFile(startupInput)

        // We need to know which tokens are enabled,
        // so the engine can start in the right state:
        await loadTokensFile(startupInput)

        const { hasWalletSettings = false } = walletState.currencyInfo
        if (hasWalletSettings) {
          await loadWalletSettingsFile(startupInput)
        }

        // Master never started an engine before the account files were
        // read. The warm path runs that load in parallel with this
        // block, so wait for it here rather than reading whatever has
        // landed: an engine created with `userSettings: {}` connects to
        // its default servers before a `networkPrivacy` setting can
        // apply, which is the leak that setting exists to prevent.
        // The wait is local reads for a returning login, since
        // `addStorageWallet` returns after a status read and syncs in
        // the background, and the wallet list is already on screen.
        const accountState = await ai.waitFor(props => {
          const accountState = props.state.accounts[accountId]
          if (accountState == null) {
            throw new Error('The account was logged out')
          }
          if (
            accountState.customTokensLoaded &&
            accountState.pluginSettingsLoaded &&
            accountState.builtinTokens[pluginId] != null
          ) {
            return accountState
          }

          // A terminal boot failure means the files never arrive.
          // Failing the engine beats starting it with unknown
          // privacy settings:
          if (accountState.loadFailure != null) throw accountState.loadFailure
        })

        // The callbacks take the wallet's write queue, and after a teardown
        // that could be the queue of the pixie that replaced this one:
        if (destroyed) return
        const callbacks = makeCurrencyWalletCallbacks(startupInput)
        const customTokens = accountState.customTokens[pluginId] ?? {}
        const engine = await plugin.makeCurrencyEngine(publicWalletInfo, {
          // The engine keeps firing between `destroy` and the moment
          // `killEngine` finishes, and the next login already has a
          // wallet under this same id, so these dispatches go through
          // the guarded input as well:
          callbacks,
          txDatabase: await makeWalletDatabase(startupInput),

          // Engine state kept by the core:
          seenTxCheckpoint,
          subscribedAddresses,

          // Wallet-scoped IO objects:
          log: makeLog(
            input.props.logBackend,
            `${pluginId}-${walletInfo.id.slice(0, 2)}`
          ),
          legacyDisklet,
          walletLocalEncryptedDisklet,

          // User settings:
          customTokens,
          enabledTokenIds: input.props.walletState.allEnabledTokenIds,
          userSettings: accountState.userSettings[pluginId] ?? {},
          walletSettings: input.props.walletState.walletSettings
        })

        // The wallet can also be deleted (or the account logged out)
        // during the awaits above, which the slot-acquisition check
        // cannot see. By now `engineStarted`'s destroy has already run
        // and found no engine to kill, so publishing this one would
        // leave it alive with nothing left to tear it down:
        if (destroyed) {
          await engine.killEngine().catch(() => {})
          return
        }
        noteEngineTokens(engine, customTokens)
        input.onOutput(engine)

        // Remember the engine's otherMethods names, so the cache can
        // expose pre-engine delegating stubs on the next login:
        const otherMethodNames: string[] = []
        for (const source of [
          engine.otherMethods,
          engine.otherMethodsWithKeys
        ]) {
          if (source == null) continue
          for (const name of Object.keys(source)) {
            if (typeof source[name] !== 'function') continue
            if (!otherMethodNames.includes(name)) otherMethodNames.push(name)
          }
        }
        dispatch({
          type: 'CURRENCY_WALLET_OTHER_METHOD_NAMES_CHANGED',
          payload: { names: otherMethodNames, walletId }
        })

        // Grab initial state:
        const parentCurrency = { currencyCode, tokenId: null }
        const balance = asMaybe(asIntegerString)(
          engine.getBalance(parentCurrency)
        )
        if (balance != null) {
          dispatch({
            type: 'CURRENCY_ENGINE_CHANGED_BALANCE',
            payload: { balance, tokenId: null, walletId }
          })
        }
        const height = engine.getBlockHeight()
        dispatch({
          type: 'CURRENCY_ENGINE_CHANGED_HEIGHT',
          payload: { height, walletId }
        })
        // Transactions read before the engine existed had no height to go by.
        // Few wallets have any, and the update queue is shared by them all:
        const database = findAccountDatabase(ai, accountId)
        if (
          database != null &&
          findStaleConfirmations(startupInput, database.driver, height).length >
            0
        ) {
          callbacks.onBlockHeightChanged(height)
        }
        if (engine.getStakingStatus != null) {
          await engine.getStakingStatus().then(
            stakingStatus => {
              dispatch({
                type: 'CURRENCY_ENGINE_CHANGED_STAKING',
                payload: { stakingStatus, walletId }
              })
            },
            // A logout rejects this query for a wallet the user has
            // already left, which is teardown, not an error the app
            // can act on (the catch below drops the same case):
            error => {
              if (destroyed) return
              input.props.onError(error)
            }
          )
        }

        // Load remaining data from disk:
        await loadFiatFile(startupInput)
        await loadNameFile(startupInput)
        await loadAddressFiles(startupInput)

        // Copy the wallet's metadata files into the database, unless it has
        // kept up with them. Not awaited, so the wallet's boot is not behind
        // it:
        mirrorAllTxMeta(startupInput, lastHash ?? '', reportMetadata).catch(
          error => {
            if (!destroyed) input.props.onError(error)
          }
        )
      } catch (error: unknown) {
        // A logout mid-startup makes the remaining awaits fail for a
        // wallet that no longer exists; that is teardown, not an error:
        if (destroyed) return
        input.props.onError(error)
        dispatch({
          type: 'CURRENCY_ENGINE_FAILED',
          payload: { error, walletId }
        })
      } finally {
        if (releaseSlot != null) releaseSlot()
      }

      // Fire callbacks when our state changes:
      watchCurrencyWallet(input, reportMetadata)

      return await stopUpdates
    }

    return {
      update,
      destroy() {
        destroyed = true
        // Idempotent, so the startup block's own release stays the
        // normal path and this only matters for a logout mid-startup:
        if (releaseSlot != null) releaseSlot()
        stopWalletTxWriteQueue(input.props.io, input.props.walletId)
      }
    }
  },

  // Creates the API object:
  walletApi: (input: CurrencyWalletInput) => async () => {
    const { walletState } = input.props
    const { nameLoaded, publicWalletInfo } = walletState
    if (publicWalletInfo == null || !nameLoaded) return

    const currencyWalletApi = makeCurrencyWalletApi(input, publicWalletInfo)
    input.onOutput(currencyWalletApi)

    return await stopUpdates
  },

  // Resumes the replay protection of an eCash (ECX) wallet split from
  // Bitcoin, which an earlier session may have left unfinished:
  ecxProtection: (input: CurrencyWalletInput) => async () => {
    const { walletOutput } = input.props
    if (walletOutput == null) return
    const { walletApi } = walletOutput
    if (walletApi == null) return

    if (ecxWalletTypes.includes(walletApi.type)) {
      resumeEcxProtection(toApiInput(input), walletApi).catch(error =>
        input.props.onError(error)
      )
    }

    return await stopUpdates
  },

  // Copies in the history the engine already has. Some engines load it as
  // they are created and others as they start, and an asset is only asked
  // about once it is enabled and the engine has its definition, so each of
  // those asks again. A history read waits for an output that covers its
  // asset. A failure reaches the assets it affects as an error, and is tried
  // again, so none shows a partial history as a whole one:
  engineHistory(input: CurrencyWalletInput) {
    let destroyed = false
    let cancelSleep: (() => void) | undefined
    const guardedInput = guardInput(input, () => destroyed)
    let callbacks: EdgeCurrencyEngineCallbacks | undefined
    let lastProps: unknown[] = []
    let lastTokenIds: string[] | undefined
    let lastStarted: boolean | undefined
    let retryMs = engineHistoryConfig.firstRetryMs
    let history: EngineHistoryStatus | undefined

    return {
      async update() {
        // eslint-disable-next-line no-unmodified-loop-condition -- `destroy` sets it
        while (!destroyed) {
          const { walletOutput, walletState } = input.props
          const engine = walletOutput?.engine
          if (engine == null) return
          const { accountId, allEnabledTokenIds, pluginId } = walletState
          const { engineStarted, watcher } = walletOutput
          const { allTokens } = input.props.state.accounts[accountId]
          const nextProps = [
            allEnabledTokenIds,
            allTokens[pluginId],
            engineStarted,
            watcher
          ]
          if (nextProps.every((prop, i) => prop === lastProps[i])) return
          const askableTokenIds = findAskableTokenIds(input, engine)

          // Once an asset has been compared, only the engine starting can
          // give it more history to compare:
          const comparedTokenIds =
            engineStarted === lastStarted ? lastTokenIds : undefined
          const tokenIds: EdgeTokenId[] =
            comparedTokenIds == null
              ? [null, ...askableTokenIds]
              : askableTokenIds.filter(id => !comparedTokenIds.includes(id))
          if (tokenIds.length === 0) {
            lastProps = nextProps
            lastTokenIds = askableTokenIds
            if (history?.imported === false) {
              // The asset that failed is gone, and its error must not reach
              // the next one:
              history = mergeHistoryStatus(history, {
                imported: true,
                storedTokenIds: []
              })
              retryMs = engineHistoryConfig.firstRetryMs
              input.onOutput(history)
            }
            continue
          }

          callbacks = callbacks ?? makeCurrencyWalletCallbacks(guardedInput)
          const status = await importEngineHistory(
            guardedInput,
            engine,
            callbacks,
            tokenIds
          ).catch(
            (error: unknown): EngineHistoryStatus => ({
              imported: false,
              error
            })
          )
          if (destroyed) return
          history = mergeHistoryStatus(history, status)
          if (status.imported) {
            // One that lost its definition meanwhile was not asked about:
            const { storedTokenIds } = status
            lastProps = nextProps
            lastTokenIds = askableTokenIds.filter(
              id =>
                storedTokenIds == null ||
                storedTokenIds.includes(id) ||
                !tokenIds.includes(id)
            )
            lastStarted = engineStarted
            retryMs = engineHistoryConfig.firstRetryMs
            input.onOutput(history)
          } else {
            if (retryMs === engineHistoryConfig.firstRetryMs) {
              input.props.onError(status.error)
            }
            input.onOutput(history)
            await new Promise<void>(resolve => {
              const timer = setTimeout(resolve, retryMs)
              cancelSleep = () => {
                clearTimeout(timer)
                resolve()
              }
            })
            retryMs = Math.min(retryMs * 2, engineHistoryConfig.maxRetryMs)
          }
        }
      },

      destroy() {
        destroyed = true
        if (cancelSleep != null) cancelSleep()
      }
    }
  },

  // Starts & stops the engine for this wallet:
  engineStarted: filterPixie(
    (input: CurrencyWalletInput) => {
      let startupPromise: Promise<unknown> | undefined

      return {
        update() {
          const { log, walletId, walletOutput, walletState } = input.props
          if (walletOutput == null) return
          const { engine, walletApi } = walletOutput
          if (
            walletApi == null ||
            !walletState.fiatLoaded ||
            walletState.engineStarted
          ) {
            return
          }

          if (engine != null && startupPromise == null) {
            log(`${walletId} startEngine`)
            input.props.dispatch({
              type: 'CURRENCY_ENGINE_STARTED',
              payload: { walletId }
            })

            // Turn synchronous errors into promise rejections:
            startupPromise = Promise.resolve()
              .then(() => engine.startEngine())
              .then(() => {
                // Signal that engine startup is complete:
                input.onOutput(true)
              })
              .catch(error => input.props.onError(error))
          }
        },

        destroy() {
          const { log, walletId, walletOutput } = input.props
          if (walletOutput == null) return
          const { engine } = walletOutput

          if (engine != null && startupPromise != null) {
            log(`${walletId} killEngine`)

            // Wait for `startEngine` to finish if that is still going:
            startupPromise
              .then(() => engine.killEngine())
              .catch(error => input.props.onError(error))
              .then(() => {
                input.onOutput(false)
                input.props.dispatch({
                  type: 'CURRENCY_ENGINE_STOPPED',
                  payload: { walletId }
                })
              })
              .catch(() => {})
          }
        }
      }
    },
    props =>
      props.state.paused || props.walletState.paused ? undefined : props
  ),

  syncNetworkUpdate: filterPixie(
    (_input: CurrencyWalletInput) => {
      return {
        async update(props) {
          if (props.walletOutput == null) return
          const { engine, engineStarted } = props.walletOutput
          if (engine?.syncNetwork == null || !engineStarted) {
            return
          }
          const { walletState } = props
          const { currencyInfo, walletInfo, publicWalletInfo } = walletState
          // Get the private keys if required by the engine:
          const requiresPrivateKeys =
            currencyInfo.unsafeSyncNetwork === true && publicWalletInfo != null
          const privateKeys = requiresPrivateKeys ? walletInfo.keys : undefined
          // Sync the network for each subscription:
          for (const subscription of walletState.changeServiceSubscriptions) {
            await engine.syncNetwork({
              privateKeys,
              subscribeParam: {
                address: subscription.address,
                checkpoint: subscription.checkpoint,
                needsSync: subscription.status === 'syncing'
              }
            })
          }
          // Update subscription status if managed by the change service:
          props.dispatch({
            type: 'CURRENCY_ENGINE_UPDATE_CHANGE_SERVICE_SUBSCRIPTIONS',
            payload: {
              subscriptions: walletState.changeServiceSubscriptions.map(
                subscription => ({ ...subscription, status: 'listening' })
              ),
              walletId: props.walletId
            }
          })
        },
        destroy() {}
      }
    },
    props =>
      !props.state.paused &&
      !props.walletState.paused &&
      props.walletState.engineStarted &&
      props.walletState.changeServiceSubscriptions.some(
        subscription =>
          subscription.status === 'syncing' || subscription.status === 'synced'
      )
        ? props
        : undefined
  ),
  syncNetworkTask: filterPixie(
    (input: CurrencyWalletInput) => {
      const syncNetworkTask: PeriodicTask = makePeriodicTask(
        async (): Promise<void> => {
          if (input.props.walletOutput == null) return
          const { engine, engineStarted } = input.props.walletOutput
          if (engine?.syncNetwork == null || !engineStarted) {
            syncNetworkTask.stop()
            return
          }
          const { walletState } = input.props
          const { currencyInfo, walletInfo, publicWalletInfo } = walletState
          // Get the private keys if required by the engine:
          const requiresPrivateKeys =
            currencyInfo.unsafeSyncNetwork === true && publicWalletInfo != null
          const privateKeys = requiresPrivateKeys ? walletInfo.keys : undefined
          const delay = await engine.syncNetwork({
            privateKeys
          })
          syncNetworkTask.setDelay(delay)
        },
        10000,
        {
          onError: error => {
            input.props.log.error(error)
          }
        }
      )

      return {
        update(props) {
          if (props.walletOutput == null) return
          const { engine, engineStarted } = props.walletOutput
          if (
            engine?.syncNetwork != null &&
            engineStarted &&
            !syncNetworkTask?.started
          ) {
            // Setup syncNetwork routine if defined by the currency engine:
            syncNetworkTask.start({ wait: false })
          }
        },
        destroy() {
          // Stop the syncNetwork routine if it was setup:
          if (syncNetworkTask != null) {
            syncNetworkTask.stop()
          }
        }
      }
    },
    props =>
      !props.state.paused &&
      !props.walletState.paused &&
      props.walletState.engineStarted &&
      (props.walletState.currencyInfo.usesChangeServer !== true ||
        props.walletState.changeServiceSubscriptions.some(
          subscription =>
            subscription.status === 'avoiding' ||
            subscription.status === 'reconnecting' ||
            subscription.status === 'resubscribing' ||
            subscription.status === 'subscribingSlowly'
        ))
        ? props
        : undefined
  ),

  syncTimer: filterPixie(
    (input: CurrencyWalletInput) => {
      async function doSync(): Promise<void> {
        const { walletId } = input.props
        await syncStorageWallet(toApiInput(input), walletId)
      }

      // We don't report sync failures, since that could be annoying:
      const task = makePeriodicTask(doSync, SYNC_INTERVAL)

      return {
        update() {
          const { state, walletId, walletOutput } = input.props
          if (walletOutput == null) return

          // Start once the wallet has loaded & finished its initial sync:
          if (
            state.storageWallets[walletId] != null &&
            state.storageWallets[walletId].status.lastSync > 0
          ) {
            task.start({ wait: SYNC_INTERVAL * (1 + Math.random()) })
          }
        },

        destroy() {
          task.stop()
        }
      }
    },
    props =>
      props.state.paused || props.walletState.paused ? undefined : props
  ),

  /**
   * Watches for changes to the token state, and writes those to disk.
   *
   * The pixie system ensures that multiple `update` calls will not occur
   * at once. This way, if the GUI makes dozens of quick token changes,
   * we will consolidate those down to a single write to disk.
   */
  tokenSaver(input: CurrencyWalletInput) {
    let lastEnabledTokenIds: string[] = initialTokenIds

    return async function update() {
      const {
        detectedTokenIds,
        enabledTokenIds,
        tokenFileDirty,
        tokenFileLoaded
      } = input.props.walletState
      if (tokenFileDirty && tokenFileLoaded) {
        const added = whatsNew(enabledTokenIds, lastEnabledTokenIds)
        const removed = whatsNew(lastEnabledTokenIds, enabledTokenIds)
        const shortId = input.props.walletId.slice(0, 2)
        input.props.log.warn(
          `enabledTokenIds: ${shortId} write to disk, add [${added}], remove [${removed}]`
        )

        await writeTokensFile(input, detectedTokenIds, enabledTokenIds).catch(
          error => input.props.onError(error)
        )
        input.props.dispatch({
          type: 'CURRENCY_WALLET_SAVED_TOKEN_FILE',
          payload: { walletId: input.props.walletId }
        })
        await snooze(100) // Rate limiting
      }
      lastEnabledTokenIds = enabledTokenIds
    }
  },

  watcher(input: CurrencyWalletInput) {
    let lastState: CurrencyWalletState | undefined
    let lastUserSettings: object = {}
    let lastWalletSettings: JsonObject = initialWalletSettings
    let lastTokens: EdgeTokenMap = {}
    let lastEnabledTokenIds: string[] = initialTokenIds
    let filedAssets = false
    let reportMetadata: ((txids: string[]) => void) | undefined

    return async () => {
      const { state, walletId, walletState, walletOutput } = input.props
      if (walletState == null || walletOutput == null) return
      reportMetadata ??= makeMetadataReporter(input)
      const { engine, walletApi } = walletOutput
      const { accountId, pluginId } = walletState
      const accountState = state.accounts[accountId]

      // Update API object:
      if (lastState !== walletState && walletApi != null) {
        update(walletApi)
      }
      lastState = walletState

      // On a warm login the engine starts in parallel with the
      // deferred account file loads, so account state can change
      // while `engine` is still null. Never adopt a value we could
      // not deliver, or the engine would miss it forever:
      if (engine == null) return

      // Update engine settings:
      const userSettings =
        accountState.userSettings[pluginId] ?? lastUserSettings
      if (lastUserSettings !== userSettings) {
        // An error that got out of here would restart every pixie, which closes
        // the account the app is using:
        try {
          await engine.changeUserSettings(userSettings)
        } catch (error: unknown) {
          input.props.onError(error)
        }
      }
      lastUserSettings = userSettings

      // Update the custom tokens:
      const customTokens = accountState.customTokens[pluginId] ?? lastTokens
      const tokensChanged = lastTokens !== customTokens
      if (tokensChanged) {
        if (engine.changeCustomTokens != null) {
          try {
            await engine.changeCustomTokens(customTokens)
          } catch (error: unknown) {
            input.props.onError(error)
          }
        } else if (engine.addCustomToken != null) {
          for (const tokenId of Object.keys(customTokens)) {
            const token = customTokens[tokenId]
            if (token === lastTokens[tokenId]) continue
            const tokenInfo = makeTokenInfo(token)
            if (tokenInfo == null) continue
            await engine
              .addCustomToken({ ...tokenInfo, ...token })
              .catch(error => input.props.onError(error))
          }
        } // else { no token support }
      }

      // Older metadata may be waiting for one of these tokens, or for one the
      // plugin has gained since the last login. Not awaited, since the app and
      // the engine need the changes below first. Two of these can overlap,
      // because filing never replaces anything:
      if (tokensChanged || !filedAssets) {
        filedAssets = true
        const database = findAccountDatabase(input, accountId)
        if (database != null) {
          fileLegacyAssets(
            database.driver,
            walletId,
            legacyAssetKeys(input)
          ).then(
            txids => {
              database.changed(txids.map(txid => ({ walletId, txid })))
              reportMetadata?.(txids)
            },
            (error: unknown) => {
              // A logout closes the database under this, which is no error:
              if (findAccountDatabase(input, accountId) == null) return
              input.props.onError(error)
            }
          )
        }
      }
      lastTokens = customTokens
      const learnedTokenIds = noteEngineTokens(engine, customTokens)

      // Update wallet-scoped settings:
      const { hasWalletSettings = false } = walletState.currencyInfo
      const { walletSettings } = walletState
      const settingsChanged = lastWalletSettings !== walletSettings

      if (
        settingsChanged &&
        engine.changeWalletSettings != null &&
        hasWalletSettings
      ) {
        await engine.changeWalletSettings(walletSettings).catch(error => {
          input.props.onError(error)
        })
      }
      lastWalletSettings = walletSettings

      // Update enabled tokens:
      const { allEnabledTokenIds } = walletState
      if (lastEnabledTokenIds !== allEnabledTokenIds) {
        if (engine.changeEnabledTokenIds != null) {
          await engine
            .changeEnabledTokenIds(allEnabledTokenIds)
            .catch(error => input.props.onError(error))
        } else if (
          engine.disableTokens != null &&
          engine.enableTokens != null
        ) {
          const removed = tokenIdsToCurrencyCodes(
            accountState.builtinTokens[pluginId],
            accountState.customTokens[pluginId],
            walletState.currencyInfo,
            uniqueStrings(lastEnabledTokenIds, allEnabledTokenIds)
          )
          const added = tokenIdsToCurrencyCodes(
            accountState.builtinTokens[pluginId],
            accountState.customTokens[pluginId],
            walletState.currencyInfo,
            uniqueStrings(allEnabledTokenIds, lastEnabledTokenIds)
          )
          await engine
            .disableTokens(removed)
            .catch(error => input.props.onError(error))
          await engine
            .enableTokens(added)
            .catch(error => input.props.onError(error))
        } // else { no token support }
      }
      lastEnabledTokenIds = allEnabledTokenIds

      // Their history was left for when the engine had their definitions. This
      // runs the pixies of every wallet, so not for tokens nobody waits for:
      const { allEnabledTokenIds: liveTokenIds } = input.props.walletState
      if (learnedTokenIds.some(id => liveTokenIds.includes(id))) {
        input.onOutput(customTokens)
      }
    }
  }
})

/** An input whose dispatches do nothing once its session is over. */
function guardInput(
  input: CurrencyWalletInput,
  isDestroyed: () => boolean
): CurrencyWalletInput {
  const dispatch: Dispatch = action =>
    isDestroyed() ? action : input.props.dispatch(action)
  return {
    ...input,
    get props() {
      return { ...input.props, dispatch }
    }
  }
}

/**
 * The handle an engine gets onto its own storage.
 *
 * Reserving the prefix is what has to happen before the engine starts:
 * `defineTables` is a method the engine calls, so the handle has to exist
 * before the tables do.
 */
async function makeWalletDatabase(
  input: CurrencyWalletInput
): Promise<EdgeTxDatabase> {
  const { accountId, pluginId } = input.props.walletState
  const database = getAccountDatabase(input, accountId)

  const { io, walletId } = input.props
  const prefix = await ensureOwnerPrefix(
    database.driver,
    'wallet',
    walletId,
    pluginId
  )
  return makeTxDatabase({
    driver: database.driver,
    walletId,
    pluginId,
    prefix,
    changed: database.changed,
    makeScratch: async () => await makeScratchDatabase(io, pluginId)
  })
}

/**
 * Returns items that only exist in `after`, for debugging token diffs.
 */
export function whatsNew(after: string[], before: string[]): string {
  const beforeSet = new Set(before)
  return after.filter(s => !beforeSet.has(s)).join(', ')
}
