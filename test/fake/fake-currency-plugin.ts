import { abs, add, lt, lte, sub } from 'biggystring'
import { asNumber, asObject, asOptional, asString } from 'cleaners'

import {
  DestroyNotSupportedError,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyInfo,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeDataDump,
  EdgeEnginePrivateKeyOptions,
  EdgeFreshAddress,
  EdgeGetReceiveAddressOptions,
  EdgeGetTransactionsOptions,
  EdgeMaxSpendAddendum,
  EdgeMaxSpendInfo,
  EdgeMetaToken,
  EdgeParsedUri,
  EdgeSpendInfo,
  EdgeStakingStatus,
  EdgeToken,
  EdgeTokenIdOptions,
  EdgeTokenMap,
  EdgeTransaction,
  EdgeTransactionEvent,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject
} from '../../src/index'
import { upgradeCurrencyCode } from '../../src/types/type-helpers'

const GENESIS_BLOCK = 1231006505
const FAKE_FEE = '23'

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

  /**
   * If set, receives each wallet id as its `makeCurrencyEngine` call
   * begins (before any gate), so tests can observe creation order.
   */
  onEngineCreate?: (walletId: string) => void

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
   * If set, `startEngine` will wait for this promise to resolve,
   * so tests can close a wallet while its engine is still starting.
   */
  startEngineGate?: Promise<void>

  /**
   * If set, engines have a `syncNetwork` method that calls this.
   * It returns the delay before the next call, in ms.
   */
  onSyncNetwork?: () => number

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
   * If set, receives each transaction an engine broadcasts,
   * along with the options the core passed.
   */
  onBroadcast?: (
    transaction: EdgeTransaction,
    opts: EdgeEnginePrivateKeyOptions
  ) => void

  /**
   * If set, receives the spend info and options of each `makeSpend` call
   * an engine gets.
   */
  onMakeSpend?: (
    spendInfo: EdgeSpendInfo,
    opts: EdgeEnginePrivateKeyOptions
  ) => void

  /**
   * If set, receives the spend info and options of each `getMaxSpendable`
   * call an engine gets.
   */
  onGetMaxSpendable?: (
    spendInfo: EdgeSpendInfo,
    opts: EdgeEnginePrivateKeyOptions
  ) => void

  /**
   * If set, receives the spend info and options of each `makeMaxSpend` call
   * an engine gets.
   */
  onMakeMaxSpend?: (
    spendInfo: EdgeMaxSpendInfo,
    opts: EdgeEnginePrivateKeyOptions
  ) => void

  /**
   * If set, spread over the transaction an engine's `makeSpend` returns,
   * so a test can make the engine build something else than the core asked.
   */
  makeSpendPatch?: Partial<EdgeTransaction>

  /**
   * If set, spread over the transaction an engine's `makeMaxSpend` returns,
   * so a test can make the engine break its side of the contract.
   */
  maxSpendPatch?: Partial<EdgeTransaction>
}

export const fakePluginTestConfig: FakePluginTestConfig = {
  builtinTokensGate: undefined,
  engineGate: undefined,
  freshAddressPatch: undefined,
  omitEngineOtherMethods: undefined,
  legacyTokenPlugin: undefined,
  publicKeyCheckGate: undefined,
  onEngineCreate: undefined,
  failEngineFor: undefined,
  onEngineKill: undefined,
  startEngineGate: undefined,
  onSyncNetwork: undefined,
  onEngineCallbacks: undefined,
  stakingStatusHook: undefined,
  onBroadcast: undefined,
  onMakeSpend: undefined,
  onGetMaxSpendable: undefined,
  onMakeMaxSpend: undefined,
  makeSpendPatch: undefined,
  maxSpendPatch: undefined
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
 * Like real engines, only honor the custom fee when asked to.
 */
function getFeeRateUsed(spendInfo: EdgeSpendInfo): JsonObject {
  const { customNetworkFee, networkFeeOption } = spendInfo
  return networkFeeOption === 'custom' && customNetworkFee != null
    ? customNetworkFee
    : { fakePrice: 0 }
}

/**
 * Currency plugin transaction engine.
 */
class FakeCurrencyEngine implements EdgeCurrencyEngine {
  protected readonly walletId: string
  private readonly callbacks: EdgeCurrencyEngineCallbacks
  private running: boolean
  protected readonly state: State
  protected allTokens: EdgeTokenMap = fakeTokens
  protected readonly currencyInfo: EdgeCurrencyInfo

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

  // Present only when a test watches the sync routine:
  get syncNetwork(): (() => Promise<number>) | undefined {
    const { onSyncNetwork } = fakePluginTestConfig
    if (onSyncNetwork == null) return
    return async () => onSyncNetwork()
  }

  constructor(
    walletInfo: EdgeWalletInfo,
    opts: EdgeCurrencyEngineOptions,
    currencyInfo: EdgeCurrencyInfo
  ) {
    this.walletId = walletInfo.id
    this.callbacks = opts.callbacks
    this.running = false
    this.currencyInfo = currencyInfo
    this.state = {
      balance: 0,
      stakedBalance: 0,
      tokenBalance: 0,
      blockHeight: 0,
      progress: 0,
      txs: {}
    }
    // Fire initial callbacks, then apply any initial user settings:
    this.updateState(this.state)
    this.updateState(asState(opts.userSettings ?? {}))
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
        const incoming: Partial<EdgeTransaction> = settings.txs[txid]
        const { tokenId = null } = upgradeCurrencyCode({
          allTokens: this.allTokens,
          currencyCode: incoming.currencyCode,
          currencyInfo: this.currencyInfo
        })
        const newTx: EdgeTransaction = {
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
          txid,
          walletId: this.walletId
        }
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
    if (fakePluginTestConfig.startEngineGate != null) {
      await fakePluginTestConfig.startEngineGate
    }
    this.running = true
  }

  async killEngine(): Promise<void> {
    this.running = false
    if (fakePluginTestConfig.onEngineKill != null) {
      fakePluginTestConfig.onEngineKill(this.walletId)
    }
  }

  resyncBlockchain(): Promise<void> {
    return Promise.resolve()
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
    return this.state.blockHeight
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

  getTransactions(
    opts: EdgeGetTransactionsOptions
  ): Promise<EdgeTransaction[]> {
    return Promise.resolve(
      Object.keys(this.state.txs).map(txid => this.state.txs[txid])
    )
  }

  // Tokens:
  changeCustomTokens(tokens: EdgeTokenMap): Promise<void> {
    this.allTokens = { ...tokens, ...fakeTokens }
    return Promise.resolve()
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
  makeSpend(
    spendInfo: EdgeSpendInfo,
    opts: EdgeEnginePrivateKeyOptions = {}
  ): Promise<EdgeTransaction> {
    if (fakePluginTestConfig.onMakeSpend != null) {
      fakePluginTestConfig.onMakeSpend(spendInfo, opts)
    }
    const {
      memos = [],
      pendingTxs = [],
      spendTargets,
      tokenId = null
    } = spendInfo
    const { currencyCode } =
      tokenId == null ? this.currencyInfo : this.allTokens[tokenId]

    // Check the spend targets:
    let total = '0'
    for (const spendTarget of spendTargets) {
      if (spendTarget.nativeAmount != null) {
        total = add(total, spendTarget.nativeAmount)
      }
    }

    // Funds committed to pending transactions are already spent:
    let available = this.getBalance({ tokenId })
    for (const pendingTx of pendingTxs) {
      if (pendingTx.tokenId === tokenId) {
        available = sub(available, abs(pendingTx.nativeAmount))
      }
    }

    // Check the balances:
    if (lt(available, total)) {
      return Promise.reject(new InsufficientFundsError({ tokenId }))
    }

    // TODO: Return a high-fidelity transaction
    return Promise.resolve({
      blockHeight: 0,
      currencyCode,
      date: GENESIS_BLOCK,
      feeRateUsed: getFeeRateUsed(spendInfo),
      isSend: false,
      memos,
      nativeAmount: sub('0', tokenId == null ? add(total, FAKE_FEE) : total),
      networkFee: FAKE_FEE,
      networkFees: [],
      otherParams: {},
      ourReceiveAddresses: [],
      signedTx: '',
      txid: 'spend',
      tokenId,
      walletId: this.walletId,
      ...fakePluginTestConfig.makeSpendPatch
    })
  }

  signTx(transaction: EdgeTransaction): Promise<EdgeTransaction> {
    transaction.txSecret = 'open sesame'
    return Promise.resolve(transaction)
  }

  broadcastTx(
    transaction: EdgeTransaction,
    opts: EdgeEnginePrivateKeyOptions = {}
  ): Promise<EdgeTransaction> {
    if (fakePluginTestConfig.onBroadcast != null) {
      fakePluginTestConfig.onBroadcast(transaction, opts)
    }
    return Promise.resolve(transaction)
  }

  sweepPrivateKeys(spendInfo: EdgeSpendInfo): Promise<EdgeTransaction> {
    return this.makeSpend(spendInfo)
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
 * A fake engine with its own `getMaxSpendable`, but no `makeMaxSpend`.
 * Unlike the balance check in the fake `makeSpend`,
 * it leaves room for the fee.
 */
export class FakeGetMaxCurrencyEngine extends FakeCurrencyEngine {
  async getMaxSpendable(
    spendInfo: EdgeSpendInfo,
    opts: EdgeEnginePrivateKeyOptions = {}
  ): Promise<string> {
    if (fakePluginTestConfig.onGetMaxSpendable != null) {
      fakePluginTestConfig.onGetMaxSpendable(spendInfo, opts)
    }
    const { spendTargets, tokenId } = spendInfo
    let amount = sub(this.getBalance({ tokenId }), FAKE_FEE)
    for (const spendTarget of spendTargets.slice(1)) {
      amount = sub(amount, spendTarget.nativeAmount ?? '0')
    }
    return amount
  }
}

/**
 * A fake engine with a native `makeMaxSpend`. It reads `this`, to prove
 * the core calls it as a method, and treats the staked balance as a
 * protocol reserve that only a `destroy` build can spend.
 */
export class FakeMaxSpendCurrencyEngine extends FakeCurrencyEngine {
  async makeMaxSpend(
    spendInfo: EdgeMaxSpendInfo,
    opts: EdgeEnginePrivateKeyOptions = {}
  ): Promise<EdgeTransaction> {
    if (fakePluginTestConfig.onMakeMaxSpend != null) {
      fakePluginTestConfig.onMakeMaxSpend(spendInfo, opts)
    }
    const {
      destroy = false,
      memos = [],
      spendTargets,
      tokenId = null
    } = spendInfo
    const { currencyCode } =
      tokenId == null ? this.currencyInfo : this.allTokens[tokenId]

    // Any targets after the first keep their amounts:
    let fixedAmount = '0'
    for (const spendTarget of spendTargets.slice(1)) {
      fixedAmount = add(fixedAmount, spendTarget.nativeAmount ?? '0')
    }

    const common = {
      blockHeight: 0,
      currencyCode,
      date: GENESIS_BLOCK,
      feeRateUsed: getFeeRateUsed(spendInfo),
      isSend: true,
      memos,
      networkFees: [],
      otherParams: {
        engineMaxSpend: true,
        hasPrivateKeys: opts.privateKeys != null
      },
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId,
      txid: 'maxspend',
      walletId: this.walletId
    }

    // Tokens send their whole balance and pay the fee in the parent currency:
    if (tokenId != null) {
      const tokenBalance = this.getBalance({ tokenId })
      if (lte(sub(tokenBalance, fixedAmount), '0')) {
        throw new InsufficientFundsError({ tokenId })
      }
      const maxSpend: EdgeMaxSpendAddendum = destroy
        ? {
            isFullAmount: true,
            followUp: {
              spendInfo: {
                tokenId: null,
                spendTargets: [],
                otherParams: { closeToken: tokenId }
              },
              releasesNativeAmount: '7'
            }
          }
        : { isFullAmount: true }
      return {
        ...common,
        maxSpend,
        nativeAmount: sub('0', tokenBalance),
        networkFee: '0',
        parentNetworkFee: FAKE_FEE,
        ...fakePluginTestConfig.maxSpendPatch
      }
    }

    // The staked balance stands in for a reserve:
    const balance = this.getBalance({ tokenId: null })
    const reserve = String(this.state.stakedBalance)
    if (destroy && reserve === '0') throw new DestroyNotSupportedError()
    const spendable = destroy ? add(balance, reserve) : balance
    const maxAmount = sub(sub(spendable, FAKE_FEE), fixedAmount)
    if (lte(maxAmount, '0')) {
      throw new InsufficientFundsError({ tokenId: null })
    }
    const maxSpend: EdgeMaxSpendAddendum =
      destroy || reserve === '0'
        ? { isFullAmount: true }
        : {
            isFullAmount: false,
            additionalNativeAmount: reserve,
            additionalCost: '0'
          }
    return {
      ...common,
      maxSpend,
      nativeAmount: sub('0', spendable),
      networkFee: FAKE_FEE,
      ...fakePluginTestConfig.maxSpendPatch
    }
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
    return true
  }

  async derivePublicKey(privateWalletInfo: EdgeWalletInfo): Promise<object> {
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
  overrides: Partial<EdgeCurrencyInfo> = {},
  Engine: typeof FakeCurrencyEngine = FakeCurrencyEngine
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
      if (fakePluginTestConfig.failEngineFor === walletInfo.id) {
        throw new Error('Engine exploded')
      }
      if (fakePluginTestConfig.engineGate != null) {
        await fakePluginTestConfig.engineGate
      }
      return new Engine(walletInfo, opts, currencyInfo)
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
