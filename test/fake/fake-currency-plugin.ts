import { add, lt } from 'biggystring'
import { asNumber, asObject, asOptional, asString } from 'cleaners'

import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyInfo,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeDataDump,
  EdgeFreshAddress,
  EdgeGetReceiveAddressOptions,
  EdgeGetTransactionsOptions,
  EdgeMetaToken,
  EdgeParsedUri,
  EdgeSpendInfo,
  EdgeStakingStatus,
  EdgeToken,
  EdgeTokenId,
  EdgeTokenIdOptions,
  EdgeTokenMap,
  EdgeTransaction,
  EdgeTransactionEvent,
  EdgeTxDatabase,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject
} from '../../src/index'
import { upgradeCurrencyCode } from '../../src/types/type-helpers'

const GENESIS_BLOCK = 1231006505

/**
 * Test configuration for controlling fake plugin behavior.
 */
export interface FakePluginTestConfig {
  /**
   * If set, `getBuiltinTokens` will wait for this promise to resolve.
   * The account pixie awaits builtin tokens at the head of its file
   * loads, so this gate makes "the deferred account loads have not
   * landed yet" a deterministic state in tests (and blocks a cold
   * login entirely, exactly as on master).
   */
  builtinTokensGate?: Promise<void>

  /**
   * If set, engine creation will wait for this promise to resolve.
   * Use `createEngineGate` to make a controllable gate,
   * so "before the engine exists" is a deterministic state in tests.
   */
  engineGate?: Promise<void>

  /**
   * If set, spread over the engine's `getFreshAddress` answer, so a
   * test can make a freshly loaded engine disagree with the address
   * its predecessor cached.
   */
  freshAddressPatch?: Partial<EdgeFreshAddress>

  /**
   * If set, engines are created WITHOUT their `otherMethods`, so
   * tests can prove that a stale cached method name rejects cleanly.
   */
  omitEngineOtherMethods?: boolean

  /**
   * If set, the plugin behaves like a legacy token plugin: its tools
   * lack `getTokenId` and its engines take `addCustomToken`, so token
   * validation has to go through a running engine.
   */
  legacyTokenPlugin?: boolean

  /**
   * If set, `checkPublicKey` will wait for this promise to resolve.
   * The wallet pixie validates its cached public key between the
   * repo sync and the wallet file loads, so this gate makes "the
   * wallet's file loads have not landed yet" a deterministic state
   * on a warm login, while the cache-seeded wallet API stays usable.
   */
  publicKeyCheckGate?: Promise<void>

  /** If set, `checkPublicKey` rejects every key this matches. */
  rejectPublicKey?: (publicKey: JsonObject) => boolean

  /** If set, told each time the plugin derives a public key. */
  onDerivePublicKey?: () => void

  /**
   * If set, receives each wallet id as its `makeCurrencyEngine` call
   * begins (before any gate), so tests can observe creation order.
   */
  onEngineCreate?: (walletId: string) => void

  /** If set, receives the options handed to each engine. */
  onEngineOptions?: (walletId: string, opts: EdgeCurrencyEngineOptions) => void

  /**
   * If set, engine creation fails with no `txDatabase`, the way an engine
   * that keeps all its state in the database does.
   */
  requireTxDatabase?: boolean

  /**
   * If set, engine creation for this one wallet id fails before any
   * gate, so tests can hold one wallet failed while another is queued.
   */
  failEngineFor?: string

  /**
   * If set, receives each wallet id as its engine is killed, so tests
   * can prove an engine created after teardown is not left running.
   */
  onEngineKill?: (walletId: string) => void

  /**
   * If set, receives the callbacks handed to each engine, so tests can
   * fire one after its session is gone.
   */
  onEngineCallbacks?: (
    walletId: string,
    callbacks: EdgeCurrencyEngineCallbacks
  ) => void

  /**
   * If set, `getStakingStatus` returns this promise instead of the
   * engine's own status, so a test can hold or reject that query.
   */
  stakingStatusHook?: () => Promise<EdgeStakingStatus>

  /**
   * If set, engines start out holding these transactions and never report
   * them, the way an engine with its own storage holds what it saw before.
   */
  engineHistory?: Array<Partial<EdgeTransaction> & { txid: string }>

  /** If set, an engine's answer waits here, and is out of date by then. */
  getTransactionsGate?: Promise<void>

  /** If set, asking an engine for its transactions fails, for one or all. */
  failGetTransactions?: boolean | { tokenId: EdgeTokenId }

  /** If set, an engine takes in new custom tokens only after this. */
  changeCustomTokensGate?: Promise<void>

  /** If set, told each time an engine is asked for its transactions. */
  onGetTransactions?: (walletId: string) => void

  /** Makes engines refuse to resync. */
  failResync?: boolean

  /** If set, runs as an engine starts to resync, and may throw or wait. */
  onResync?: () => Promise<void>

  /** If set, what engines hold after a resync, and never report. */
  resyncHistory?: Array<Partial<EdgeTransaction> & { txid: string }>

  /** If set, the height an engine answers with but never reports. */
  engineHeight?: number

  /**
   * If set, receives each transaction an engine broadcasts.
   */
  onBroadcast?: (transaction: EdgeTransaction) => void
}

export const fakePluginTestConfig: FakePluginTestConfig = {
  builtinTokensGate: undefined,
  engineGate: undefined,
  freshAddressPatch: undefined,
  omitEngineOtherMethods: undefined,
  legacyTokenPlugin: undefined,
  publicKeyCheckGate: undefined,
  rejectPublicKey: undefined,
  onDerivePublicKey: undefined,
  onEngineCreate: undefined,
  onEngineOptions: undefined,
  requireTxDatabase: undefined,
  failEngineFor: undefined,
  onEngineKill: undefined,
  onEngineCallbacks: undefined,
  stakingStatusHook: undefined,
  engineHistory: undefined,
  getTransactionsGate: undefined,
  failGetTransactions: undefined,
  changeCustomTokensGate: undefined,
  onGetTransactions: undefined,
  failResync: undefined,
  onResync: undefined,
  resyncHistory: undefined,
  engineHeight: undefined,
  onBroadcast: undefined
}

/**
 * Creates a gate that can halt engine creation.
 * Call `release` to allow engines to load,
 * or `fail` to make engine creation reject.
 */
export function createEngineGate(): {
  gate: Promise<void>
  release: () => void
  fail: (error: Error) => void
} {
  let release: () => void = () => {}
  let fail: (error: Error) => void = () => {}
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve
    fail = reject
  })
  return { gate, release, fail }
}

const fakeTokens: EdgeTokenMap = {
  badf00d5: {
    currencyCode: 'TOKEN',
    denominations: [{ multiplier: '1000', name: 'TOKEN' }],
    displayName: 'Fake Token',
    networkLocation: {
      contractAddress: '0xBADF00D5'
    }
  }
}

const fakeCurrencyInfo: EdgeCurrencyInfo = {
  currencyCode: 'FAKE',
  displayName: 'Fake Coin',
  chainDisplayName: 'Fake Chain',
  assetDisplayName: 'Fake Coin',
  pluginId: 'fakecoin',
  walletType: 'wallet:fakecoin',

  // Explorers:
  addressExplorer: 'https://edge.app',
  transactionExplorer: 'https://edge.app',

  denominations: [
    { multiplier: '10', name: 'SMALL' },
    { multiplier: '100', name: 'FAKE' }
  ],

  // Deprecated:
  defaultSettings: {},
  metaTokens: [],
  memoType: 'text'
}

interface State {
  balance: number
  stakedBalance: number
  tokenBalance: number
  blockHeight: number
  progress: number
  txs: { [txid: string]: EdgeTransaction }
}

const asState = asObject({
  balance: asOptional(asNumber),
  stakedBalance: asOptional(asNumber),
  tokenBalance: asOptional(asNumber),
  blockHeight: asOptional(asNumber),
  progress: asOptional(asNumber),
  txs: asOptional(asObject((raw: any) => raw))
})

/**
 * Currency plugin transaction engine.
 */
/**
 * Every database handle the core has given a fake engine, by wallet.
 *
 * A test holding an `EdgeCurrencyWallet` has no path back to its engine, so
 * this is how the wiring is checked.
 */
export const fakeTxDatabases = new Map<string, EdgeTxDatabase>()

class FakeCurrencyEngine implements EdgeCurrencyEngine {
  private readonly walletId: string
  private readonly callbacks: EdgeCurrencyEngineCallbacks
  private running: boolean
  private readonly state: State
  private allTokens: EdgeTokenMap = fakeTokens
  private readonly currencyInfo: EdgeCurrencyInfo

  // Exercises the wallet's pre-engine `otherMethods` guarantee in tests.
  // `omitEngineOtherMethods` simulates an engine that dropped a method
  // some cache still names:
  readonly otherMethods =
    fakePluginTestConfig.omitEngineOtherMethods === true
      ? undefined
      : {
          async testMethod(arg: string): Promise<string> {
            return `testMethod called with: ${arg}`
          }
        }

  // Present only when a test models a legacy token plugin:
  get addCustomToken(): ((token: unknown) => Promise<void>) | undefined {
    if (fakePluginTestConfig.legacyTokenPlugin !== true) return
    return async () => {}
  }

  constructor(
    walletInfo: EdgeWalletInfo,
    opts: EdgeCurrencyEngineOptions,
    currencyInfo: EdgeCurrencyInfo
  ) {
    this.walletId = walletInfo.id
    this.callbacks = opts.callbacks
    // So a test can prove the core handed this engine its own storage:
    if (opts.txDatabase != null) {
      fakeTxDatabases.set(walletInfo.id, opts.txDatabase)
    }
    this.running = false
    this.allTokens = { ...opts.customTokens, ...fakeTokens }
    this.currencyInfo = currencyInfo
    this.state = {
      balance: 0,
      stakedBalance: 0,
      tokenBalance: 0,
      blockHeight: 0,
      progress: 0,
      txs: {}
    }
    for (const tx of fakePluginTestConfig.engineHistory ?? []) {
      this.state.txs[tx.txid] = this.makeTx(tx)
    }
    // Fire initial callbacks:
    this.updateState({ ...this.state, txs: undefined })
  }

  private makeTx(
    incoming: Partial<EdgeTransaction> & { txid: string }
  ): EdgeTransaction {
    const { tokenId = null } = upgradeCurrencyCode({
      allTokens: this.allTokens,
      currencyCode: incoming.currencyCode,
      currencyInfo: this.currencyInfo
    })
    return {
      blockHeight: 0,
      currencyCode: 'FAKE',
      date: GENESIS_BLOCK,
      isSend: false,
      memos: [],
      nativeAmount: '0',
      networkFee: '0',
      networkFees: [],
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId,
      ...incoming,
      walletId: this.walletId
    }
  }

  private updateState(settings: Partial<State>): void {
    const state = this.state
    const {
      onAddressesChecked,
      onTokenBalanceChanged,
      onBlockHeightChanged,
      onStakingStatusChanged
    } = this.callbacks

    // Address callback:
    if (settings.progress != null) {
      state.progress = settings.progress
      onAddressesChecked(state.progress)
    }

    // Balance callback:
    if (settings.balance != null) {
      state.balance = settings.balance
      onTokenBalanceChanged(null, state.balance.toString())
    }

    // Staking status callback:
    if (settings.stakedBalance != null) {
      state.stakedBalance = settings.stakedBalance
      onStakingStatusChanged({
        stakedAmounts: [{ nativeAmount: String(state.stakedBalance) }]
      })
    }

    // Token balance callback:
    if (settings.tokenBalance != null) {
      state.tokenBalance = settings.tokenBalance
      onTokenBalanceChanged('badf00d5', state.tokenBalance.toString())
    }

    // Block height callback:
    if (settings.blockHeight != null) {
      state.blockHeight = settings.blockHeight
      onBlockHeightChanged(state.blockHeight)
    }

    // Transactions callback:
    if (settings.txs != null) {
      const txEvents: EdgeTransactionEvent[] = []
      for (const txid of Object.keys(settings.txs)) {
        const newTx = this.makeTx({ ...settings.txs[txid], txid })
        const oldTx = state.txs[txid]

        txEvents.push({ isNew: oldTx == null, transaction: newTx })
        state.txs[txid] = newTx
      }

      if (txEvents.length > 0) {
        this.callbacks.onTransactions(txEvents)
      }
    }
  }

  async changeUserSettings(settings: object): Promise<void> {
    await this.updateState(asState(settings))
  }

  // Engine state
  async startEngine(): Promise<void> {
    this.running = true
  }

  async killEngine(): Promise<void> {
    this.running = false
    if (fakePluginTestConfig.onEngineKill != null) {
      fakePluginTestConfig.onEngineKill(this.walletId)
    }
  }

  async resyncBlockchain(): Promise<void> {
    if (fakePluginTestConfig.failResync === true) {
      throw new Error('not implemented')
    }
    await fakePluginTestConfig.onResync?.()
    this.state.txs = {}
    for (const tx of fakePluginTestConfig.resyncHistory ?? []) {
      this.state.txs[tx.txid] = this.makeTx(tx)
    }
  }

  async dumpData(): Promise<EdgeDataDump> {
    return {
      walletId: 'xxx',
      walletType: this.currencyInfo.walletType,
      data: { fakeEngine: { running: this.running } }
    }
  }

  // Chain state
  getBlockHeight(): number {
    return fakePluginTestConfig.engineHeight ?? this.state.blockHeight
  }

  getBalance(opts: EdgeTokenIdOptions): string {
    const { tokenId = null } = opts
    if (tokenId == null) return this.state.balance.toString()
    if (tokenId === 'badf00d5') return this.state.tokenBalance.toString()
    if (this.allTokens[tokenId] != null) return '0'
    throw new Error('Unknown currency')
  }

  getNumTransactions(opts: EdgeTokenIdOptions): number {
    return Object.keys(this.state.txs).length
  }

  async getTransactions(
    opts: EdgeGetTransactionsOptions
  ): Promise<EdgeTransaction[]> {
    const { failGetTransactions } = fakePluginTestConfig
    fakePluginTestConfig.onGetTransactions?.(this.walletId)
    if (
      failGetTransactions === true ||
      (typeof failGetTransactions === 'object' &&
        failGetTransactions.tokenId === opts.tokenId)
    ) {
      throw new Error('Engine cannot list its transactions')
    }
    // Like a real engine, this has nothing for a token it was never given:
    const { tokenId } = opts
    const isKnown = tokenId == null || this.allTokens[tokenId] != null
    const out = Object.values(this.state.txs).filter(
      tx => isKnown && tx.tokenId === tokenId
    )
    await fakePluginTestConfig.getTransactionsGate
    return out
  }

  // Tokens:
  async changeCustomTokens(tokens: EdgeTokenMap): Promise<void> {
    await fakePluginTestConfig.changeCustomTokensGate
    this.allTokens = { ...tokens, ...fakeTokens }
  }

  changeEnabledTokenIds(tokenIds: string[]): Promise<void> {
    return Promise.resolve()
  }

  // Staking:
  async getStakingStatus(): Promise<EdgeStakingStatus> {
    if (fakePluginTestConfig.stakingStatusHook != null) {
      return await fakePluginTestConfig.stakingStatusHook()
    }
    return {
      stakedAmounts: [{ nativeAmount: String(this.state.stakedBalance) }]
    }
  }

  // Addresses:
  async getFreshAddress(
    opts: EdgeGetReceiveAddressOptions
  ): Promise<EdgeFreshAddress> {
    return {
      publicAddress: 'fakeaddress',
      nativeBalance: this.state.balance.toString(),
      segwitAddress: 'fakesegwit',
      legacyAddress: 'fakelegacy',
      ...fakePluginTestConfig.freshAddressPatch
    }
  }

  async addGapLimitAddresses(addresses: string[]): Promise<void> {}

  async isAddressUsed(address: string): Promise<boolean> {
    return address === 'fakeaddress'
  }

  // Spending:
  makeSpend(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
    const { memos = [], spendTargets, tokenId = null } = spendInfo
    const { currencyCode } =
      tokenId == null ? this.currencyInfo : this.allTokens[tokenId]

    // Check the spend targets:
    let total = '0'
    for (const spendTarget of spendTargets) {
      if (spendTarget.nativeAmount != null) {
        total = add(total, spendTarget.nativeAmount)
      }
    }

    // Check the balances:
    if (lt(this.getBalance({ tokenId }), total)) {
      return Promise.reject(new InsufficientFundsError({ tokenId }))
    }

    // TODO: Return a high-fidelity transaction
    return Promise.resolve({
      blockHeight: 0,
      currencyCode,
      date: GENESIS_BLOCK,
      feeRateUsed: { fakePrice: 0 },
      isSend: false,
      memos,
      nativeAmount: total,
      networkFee: '23',
      networkFees: [],
      otherParams: {},
      ourReceiveAddresses: [],
      signedTx: '',
      txid: 'spend',
      tokenId,
      walletId: this.walletId
    })
  }

  signTx(transaction: EdgeTransaction): Promise<EdgeTransaction> {
    transaction.txSecret = 'open sesame'
    return Promise.resolve(transaction)
  }

  broadcastTx(transaction: EdgeTransaction): Promise<EdgeTransaction> {
    if (fakePluginTestConfig.onBroadcast != null) {
      fakePluginTestConfig.onBroadcast(transaction)
    }
    return Promise.resolve(transaction)
  }

  saveTx(transaction: EdgeTransaction): Promise<void> {
    return Promise.resolve()
  }

  // Accelerating:
  async accelerate(
    transaction: EdgeTransaction
  ): Promise<EdgeTransaction | null> {
    return null
  }
}

/**
 * Currency plugin setup object.
 */
class FakeCurrencyTools implements EdgeCurrencyTools {
  constructor(private readonly currencyInfo: EdgeCurrencyInfo) {}

  // Keys:
  createPrivateKey(walletType: string, opts?: object): Promise<object> {
    if (walletType !== this.currencyInfo.walletType) {
      throw new Error('Unsupported key type')
    }
    return Promise.resolve({ fakeKey: 'FakePrivateKey' })
  }

  async checkPublicKey(publicKey: JsonObject): Promise<boolean> {
    if (fakePluginTestConfig.publicKeyCheckGate != null) {
      await fakePluginTestConfig.publicKeyCheckGate
    }
    return fakePluginTestConfig.rejectPublicKey?.(publicKey) !== true
  }

  async derivePublicKey(privateWalletInfo: EdgeWalletInfo): Promise<object> {
    fakePluginTestConfig.onDerivePublicKey?.()
    return { fakeAddress: 'FakePublicAddress' }
  }

  // Absent when a test models a legacy token plugin:
  get getTokenId(): ((token: EdgeToken) => Promise<string>) | undefined {
    if (fakePluginTestConfig.legacyTokenPlugin === true) return
    return async (token: EdgeToken): Promise<string> => {
      const { contractAddress } = asNetworkLocation(token.networkLocation)
      return contractAddress.toLowerCase().replace(/^0x/, '')
    }
  }

  async getDisplayPrivateKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    return 'xpriv'
  }

  async getDisplayPublicKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    return 'xpub'
  }

  getSplittableTypes(publicWalletInfo: EdgeWalletInfo): string[] {
    switch (this.currencyInfo.walletType) {
      case 'wallet:fakecoin':
        return ['wallet:tulipcoin']
      case 'wallet:bitcoin':
        return ['wallet:ecashbitcoin']
      default:
        return []
    }
  }

  // URI parsing:
  parseUri(
    uri: string,
    currencyCode?: string,
    customTokens: EdgeMetaToken[] = []
  ): Promise<EdgeParsedUri> {
    // A `fakecoin:<address>?token=<code>` URI names a custom token:
    const [, publicAddress, tokenCode] =
      /^fakecoin:([^?]*)(?:\?token=(.*))?$/.exec(uri) ?? []
    const token = customTokens.find(token => token.currencyCode === tokenCode)
    return Promise.resolve({
      publicAddress,
      ...(token == null ? {} : { currencyCode: token.currencyCode })
    })
  }

  encodeUri(): Promise<string> {
    return Promise.resolve('')
  }
}

export function makeFakeCurrencyPlugin(
  overrides: Partial<EdgeCurrencyInfo> = {}
): EdgeCurrencyPlugin {
  const currencyInfo: EdgeCurrencyInfo = { ...fakeCurrencyInfo, ...overrides }

  return {
    get currencyInfo(): EdgeCurrencyInfo {
      return currencyInfo
    },

    // Exercises the config-level otherMethods name cache in tests:
    otherMethods: {
      async fakePluginMethod(arg: string): Promise<string> {
        return `fakePluginMethod called with: ${arg}`
      }
    },

    async getBuiltinTokens(): Promise<EdgeTokenMap> {
      if (fakePluginTestConfig.builtinTokensGate != null) {
        await fakePluginTestConfig.builtinTokensGate
      }
      return fakeTokens
    },

    async makeCurrencyEngine(
      walletInfo: EdgeWalletInfo,
      opts: EdgeCurrencyEngineOptions
    ): Promise<EdgeCurrencyEngine> {
      if (fakePluginTestConfig.onEngineCreate != null) {
        fakePluginTestConfig.onEngineCreate(walletInfo.id)
      }
      if (fakePluginTestConfig.onEngineCallbacks != null) {
        fakePluginTestConfig.onEngineCallbacks(walletInfo.id, opts.callbacks)
      }
      fakePluginTestConfig.onEngineOptions?.(walletInfo.id, opts)
      if (fakePluginTestConfig.failEngineFor === walletInfo.id) {
        throw new Error('Engine exploded')
      }
      if (
        fakePluginTestConfig.requireTxDatabase === true &&
        opts.txDatabase == null
      ) {
        throw new Error('This engine needs a txDatabase')
      }
      if (fakePluginTestConfig.engineGate != null) {
        await fakePluginTestConfig.engineGate
      }
      return new FakeCurrencyEngine(walletInfo, opts, currencyInfo)
    },

    makeCurrencyTools(): Promise<EdgeCurrencyTools> {
      return Promise.resolve(new FakeCurrencyTools(currencyInfo))
    }
  }
}

export const fakeCurrencyPlugin = makeFakeCurrencyPlugin()

const asNetworkLocation = asObject({
  contractAddress: asString
})
