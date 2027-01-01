import type { Disklet } from 'disklet'
import type { FetchHeaders, FetchOptions, FetchResponse } from 'serverlet'
import type { Subscriber } from 'yaob'

export * from './error'
export * from './fake-types'
export * from './server-cleaners'
export * from './server-types'
export * from './tx-convert'

// ---------------------------------------------------------------------
// helper types
// ---------------------------------------------------------------------

/** A JSON object (as opposed to an array or primitive). */
export interface JsonObject {
  [name: string]: any // TODO: this needs to become `unknown`
}

/** When we return errors explicitly instead of throwing them */
export type EdgeResult<T> =
  | { ok: true; result: T }
  | { ok: false; error: unknown }

/** A collection of unknown extra methods exposed by a plugin. */
export interface EdgeOtherMethods {
  readonly [name: string]: any
}

/** We frequently index things by pluginId, so provide a helper. */
export interface EdgePluginMap<Value> {
  [pluginId: string]: Value
}

// ---------------------------------------------------------------------
// io types
// ---------------------------------------------------------------------

// Node.js randomBytes function:
export type EdgeRandomFunction = (bytes: number) => Uint8Array

// The scrypt function Edge expects:
export type EdgeScryptFunction = (
  data: Uint8Array,
  salt: Uint8Array,
  n: number,
  r: number,
  p: number,
  dklen: number
) => Promise<Uint8Array>

// The subset of the fetch function Edge expects:
export type EdgeFetchOptions = FetchOptions & {
  privacy?: 'none' | 'nym'
  corsBypass?: 'auto' | 'always' | 'never'
}
export type EdgeFetchHeaders = FetchHeaders
export type EdgeFetchResponse = FetchResponse
export type EdgeFetchFunction = (
  uri: string,
  opts?: EdgeFetchOptions
) => Promise<EdgeFetchResponse>

/**
 * Access to platform-specific resources.
 * The core never talks to the outside world on its own,
 * but always goes through this object.
 */
export interface EdgeIo {
  // Crypto:
  readonly random: EdgeRandomFunction
  readonly scrypt: EdgeScryptFunction

  // Local io:
  readonly disklet: Disklet
  readonly fetch: EdgeFetchFunction

  /**
   * This is like `fetch`, but will try to avoid CORS limitations
   * on platforms where that may be a problem.
   *
   * @deprecated Use EdgeIo.fetch instead, which now includes CORS avoidance by default
   */
  readonly fetchCors: EdgeFetchFunction
}

// logging -------------------------------------------------------------

export type EdgeLogMethod = (...args: any[]) => void

/**
 * Logs a message.
 *
 * Call `log(message)` for normal information messages,
 * or `log.warn(message)` / `log.error(message)` for something more severe.
 * To record crash information, use `log.crash(error, json)` for errors,
 * and `log.breadcrumb(message, json)` for data leading up to crashes.
 */
export type EdgeLog = EdgeLogMethod & {
  // Crash logging:
  readonly breadcrumb: (message: string, metadata: JsonObject) => void
  readonly crash: (error: unknown, metadata: JsonObject) => void

  // Message logging:
  readonly warn: EdgeLogMethod
  readonly error: EdgeLogMethod
}

export type EdgeLogType = 'info' | 'warn' | 'error'

export interface EdgeLogSettings {
  sources: { [pluginId: string]: EdgeLogType | 'silent' }
  defaultLogLevel: EdgeLogType | 'silent'
}

/**
 * The EdgeLog function stringifies its arguments and adds
 * some extra information to form this event type.
 */
export interface EdgeLogEvent {
  message: string
  source: string
  time: Date
  type: EdgeLogType
}

export interface EdgeBreadcrumbEvent {
  message: string
  metadata: JsonObject
  source: string
  time: Date
}

export interface EdgeCrashEvent {
  error: unknown
  metadata: JsonObject
  source: string
  time: Date
}

/**
 * Receives crash reports.
 * The app should implement this interface and pass it to the context.
 */
export interface EdgeCrashReporter {
  readonly logBreadcrumb: (breadcrumb: EdgeBreadcrumbEvent) => void
  readonly logCrash: (crash: EdgeCrashEvent) => void
}

/**
 * Result of signing a login-server request with an HMAC API key.
 */
export interface EdgeApiSignature {
  /** The public API key identifier to place in the header. */
  apiKey: string
  /** Base64 HMAC-SHA256 of the message. */
  signature: string
}

/**
 * Delegates API request signing so the HMAC secret can live outside JS.
 */
export interface EdgeApiSigner {
  signMessage: (message: string) => Promise<EdgeApiSignature>
}

/**
 * Receives log messages.
 * The app should implement this function and pass it to the context.
 */
export type EdgeOnLog = (event: EdgeLogEvent) => void

// plugins -------------------------------------------------------------

/**
 * On React Native, each plugin can provide a bridge to whatever native
 * io it needs.
 */
export interface EdgeNativeIo {
  [packageName: string]: EdgeOtherMethods
}

/**
 * All core plugins receive these options at creation time.
 */
export interface EdgeCorePluginOptions {
  /** Load-time options (like API keys) passed into the context */
  initOptions: JsonObject

  /** Data provided by the info server */
  infoPayload: JsonObject

  // Access to the world outside the plugin:
  io: EdgeIo
  log: EdgeLog // Plugin-scoped logging
  nativeIo: EdgeNativeIo // Only filled in on React Native
  pluginDisklet: Disklet // Plugin-scoped local storage

  /**
   * Plugin-scoped storage in a database, for what belongs to the plugin
   * rather than to any wallet or account: fee estimates, server lists. It is
   * shared by every account on the device and outlives logout.
   *
   * Not encrypted, like `pluginDisklet`, so nothing secret belongs here.
   */
  pluginDatabase: EdgePluginStore
}

// ---------------------------------------------------------------------
// key types
// ---------------------------------------------------------------------

export interface EdgeWalletInfo {
  id: string
  type: string
  keys: JsonObject
}

export type EdgeWalletInfoFull = EdgeWalletInfo & {
  appIds: string[]
  archived: boolean
  created?: Date
  deleted: boolean
  hidden: boolean
  imported?: boolean
  migratedFromWalletId?: string
  sortIndex: number
}

export interface EdgeWalletState {
  archived?: boolean
  deleted?: boolean
  hidden?: boolean
  migratedFromWalletId?: string
  sortIndex?: number
}

export interface EdgeWalletStates {
  [walletId: string]: EdgeWalletState
}

// ---------------------------------------------------------------------
// currency types
// ---------------------------------------------------------------------

/**
 * Different currencies support different types of on-chain memos,
 * so this structure describes the options that are available,
 * along with the applicable limits.
 */
export type EdgeMemoOption =
  | {
      type: 'text'
      hidden?: boolean
      memoName?: string

      /**  Maximum number of text characters */
      maxLength?: number
    }
  | {
      type: 'number'
      hidden?: boolean
      memoName?: string

      /**
       * Maximum numerical value.
       * Numbers are passed as decimal strings.
       */
      maxValue?: string
    }
  | {
      type: 'hex'
      hidden?: boolean
      memoName?: string

      /** Number of hexadecimal bytes. */
      maxBytes?: number
      minBytes?: number
    }

export interface EdgeMemo {
  type: 'text' | 'number' | 'hex'
  value: string

  /** Should we hide this from the user, such as for OP_RETURN? */
  hidden?: boolean

  /** What does the chain call this? Defaults to "memo". */
  memoName?: string
}

/** One asset on one chain. */
export interface EdgeAsset {
  pluginId: string
  tokenId: EdgeTokenId
}

export interface EdgeAssetAmount {
  pluginId: string
  tokenId: EdgeTokenId
  nativeAmount?: string
}

export interface EdgeFiatAmount {
  // core-js style fiat code including 'iso:'
  fiatCurrencyCode: string
  fiatAmount: string
}

export interface EdgeTxActionSwap {
  actionType: 'swap'
  swapInfo: EdgeSwapInfo
  orderId?: string
  orderUri?: string
  isEstimate?: boolean
  canBePartial?: boolean
  fromAsset: EdgeAssetAmount
  toAsset: EdgeAssetAmount
  payoutAddress: string
  payoutWalletId: string
  refundAddress?: string

  /** Routed privately (a Stealth swap). */
  privacy?: boolean
}

/**
 * A send that settled through a swap provider: the payout went to an address
 * the user entered, not to one of their own wallets.
 */
export interface EdgeTxActionSwapSend {
  actionType: 'swapSend'
  swapInfo: EdgeSwapInfo
  orderId?: string
  orderUri?: string
  isEstimate: boolean
  fromAsset: EdgeAssetAmount
  toAsset: EdgeAssetAmount

  /** The recipient. */
  payoutAddress: string
  refundAddress?: string

  /** Routed privately (a Stealth send). */
  privacy: boolean
}

export interface EdgeTxActionStake {
  actionType: 'stake'
  pluginId: string
  stakeAssets: EdgeAssetAmount[]
}

export interface EdgeTxActionFiat {
  actionType: 'fiat'

  orderId: string
  orderUri?: string
  isEstimate: boolean

  fiatPlugin: {
    providerId: string
    providerDisplayName: string
    supportEmail?: string
  }

  payinAddress?: string
  payoutAddress?: string
  fiatAsset: EdgeFiatAmount
  cryptoAsset: EdgeAssetAmount
}

export interface EdgeTxActionTokenApproval {
  actionType: 'tokenApproval'
  tokenApproved: EdgeAssetAmount
  tokenContractAddress: string
  contractAddress: string
}

export interface EdgeTxActionGiftCard {
  actionType: 'giftCard'
  orderId: string
  orderUri?: string
  productId?: string
  quoteId?: string

  provider: {
    providerId: string
    displayName: string
    supportEmail?: string
  }

  card: {
    name: string
    imageUrl?: string
    fiatAmount: string
    fiatCurrencyCode: string
  }

  redemption?: {
    code?: string
    url?: string
  }
}

export type EdgeTxAction =
  | EdgeTxActionSwap
  | EdgeTxActionSwapSend
  | EdgeTxActionStake
  | EdgeTxActionFiat
  | EdgeTxActionTokenApproval
  | EdgeTxActionGiftCard

export interface EdgeTxAmount {
  tokenId: EdgeTokenId
  nativeAmount: string
}

export type EdgeAssetActionType =
  | 'claim'
  | 'claimOrder'
  | 'stake'
  | 'stakeNetworkFee'
  | 'stakeOrder'
  | 'unstake'
  | 'unstakeNetworkFee'
  | 'unstakeOrder'
  | 'swap'
  | 'swapNetworkFee'
  | 'swapOrderPost'
  | 'swapOrderFill'
  | 'swapOrderCancel'
  | 'buy'
  | 'sell'
  | 'sellNetworkFee'
  | 'tokenApproval'
  | 'transfer'
  | 'transferNetworkFee'
  | 'giftCard'

export interface EdgeAssetAction {
  assetActionType: EdgeAssetActionType
}

// token info ----------------------------------------------------------

export interface EdgeDenomination {
  // Multiply a display amount by this number to get the native amount.
  // BTC would use "100000000", for instance:
  multiplier: string

  // A display name for this denomination, like "BTC", "bits", or "sats":
  name: string

  // A prefix to add to the formatted number, like "₿", "ƀ", or "s":
  symbol?: string
}

/**
 * Information used to display a token or currency to the user.
 */
export interface EdgeToken {
  // The short code used on exchanges, such as "BTC":
  currencyCode: string

  // How many decimal places to shift the native amount.
  // The first item in this array is always the default for exchanges:
  denominations: EdgeDenomination[]

  // The full marketing name, such as "Bitcoin":
  displayName: string

  // Each currency plugin decides what this contains,
  // such as a contract address.
  // This may be `undefined` for special built-in tokens
  // such as staking balances.
  networkLocation: JsonObject | undefined
}

/**
 * A normal tokenId (chosen by the currency plugin),
 * or `null` to indicate the parent currency (such as "ETH").
 */
export type EdgeTokenId = string | null

export interface EdgeTokenMap {
  // Each currency plugin decides how to generate this ID,
  // such as by using the contract address:
  [tokenId: string]: EdgeToken
}

/**
 * Available tokens stored in the `EdgeCurrencyInfo`,
 * or parsed out of URI's.
 */
export interface EdgeMetaToken {
  currencyCode: string
  currencyName: string
  contractAddress?: string

  denominations: EdgeDenomination[]
  symbolImage?: string
}

/**
 * Tokens passed to `addCustomToken`.
 */
export interface EdgeTokenInfo {
  currencyCode: string
  currencyName: string
  contractAddress: string

  multiplier: string
}

export interface EdgeSubscribedAddress {
  address: string
  checkpoint?: string
}

/**
 * The search parameter for {@link EdgeCurrencyConfig.getTokenDetails} and
 * {@link EdgeCurrencyTools.getTokenDetails}.
 */
export interface EdgeGetTokenDetailsFilter {
  /** Contract address or other unique onchain identifier. */
  contractAddress?: string
  /** Ticker symbol for the currency. */
  currencyCode?: string
}

// currency info -------------------------------------------------------

export type EdgeObjectTemplate = Array<
  | {
      // Displayed as a decimal number, but saved as an integer string.
      // The multiplier gives the position of the display decimal point.
      // This is only used for custom fees.
      // It is *not* supported for custom tokens:
      type: 'nativeAmount'
      key: string
      displayName: string
      displayMultiplier: string
    }
  | {
      // An integer, saved as a JavaScript `number` type:
      type: 'number'
      key: string
      displayName: string
    }
  | {
      type: 'string'
      key: string
      displayName: string
    }
>

export interface EdgeCurrencyInfo {
  // Basic currency information:
  readonly pluginId: string

  /** deprecated: refers to chain, use chainDisplayName instead */
  displayName: string

  chainDisplayName: string
  assetDisplayName: string
  walletType: string

  // Native token information:
  currencyCode: string
  denominations: EdgeDenomination[]

  // Chain information:
  canAdjustFees?: boolean // Defaults to true
  canImportKeys?: boolean // Defaults to false
  canReplaceByFee?: boolean // Defaults to false
  customFeeTemplate?: EdgeObjectTemplate // Indicates custom fee support
  customTokenTemplate?: EdgeObjectTemplate // Indicates custom token support
  requiredConfirmations?: number // Block confirmations required for a tx

  /** EVM chain id */
  evmChainId?: number

  /**
   * Lists the types of memos this chain supports.
   * A missing or empty list means no memo support.
   */
  memoOptions?: EdgeMemoOption[]

  /** True if the transaction can have multiple memos at once: */
  multipleMemos?: boolean

  // Explorers:
  addressExplorer: string
  blockExplorer?: string
  transactionExplorer: string
  xpubExplorer?: string

  // Flags:
  unsafeBroadcastTx?: boolean
  unsafeMakeSpend?: boolean
  unsafeSyncNetwork?: boolean
  usesChangeServer?: boolean
  hasWalletSettings?: boolean

  /** Show the total sync percentage with this many decimal digits */
  syncDisplayPrecision?: number

  /** @deprecated The default user settings are always `{}` */
  defaultSettings?: JsonObject

  /** @deprecated Use EdgeCurrencyPlugin.getBuiltinTokens instead */
  metaTokens?: EdgeMetaToken[]

  /** @deprecated Use memoOptions instead. */
  memoMaxLength?: number // Max number of text characters, if supported

  /** @deprecated Use memoOptions instead. */
  memoMaxValue?: string // Max numerical value, if supported

  /** @deprecated Use memoOptions instead. */
  memoType?: 'text' | 'number' | 'hex' | 'other' // undefined means no memo support
}

// spending ------------------------------------------------------------

export interface EdgeMetadata {
  bizId?: number
  category?: string
  exchangeAmount?: { [fiatCurrencyCode: string]: number }
  name?: string
  notes?: string
}

/**
 * Like EdgeMetadata, but passing `null` will delete a saved value,
 * while passing `undefined` will leave the value unchanged.
 */
export interface EdgeMetadataChange {
  bizId?: number | null
  category?: string | null
  exchangeAmount?: { [fiatCurrencyCode: string]: number | null }
  name?: string | null
  notes?: string | null
}

export interface EdgeTxSwap {
  orderId?: string
  orderUri?: string
  isEstimate: boolean

  // The EdgeSwapInfo from the swap plugin:
  plugin: {
    pluginId: string
    displayName: string
    supportEmail?: string
  }

  // Address information:
  payoutAddress: string
  payoutCurrencyCode: string
  payoutNativeAmount: string
  payoutTokenId?: EdgeTokenId
  payoutWalletId: string
  refundAddress?: string
}

export type EdgeConfirmationState =
  // More than `EdgeCurrencyInfo.requiredConfirmations`:
  | 'confirmed'
  // Dropped from the network without confirmations:
  | 'dropped'
  // Confirmed, but failed on-chain execution (exceeded gas limit,
  // smart-contract failure, etc):
  | 'failed'
  // We don't know the chain height yet:
  | 'syncing'
  // No confirmations yet:
  | 'unconfirmed'
  // Something between 1 and `requiredConfirmations`.
  // Currency engines can always return a number,
  // and the core will translate it into one of the other states:
  | number

export interface EdgeTransaction {
  /**
   * The asset used to query this transaction.
   * The amounts and metadata will reflect the chosen asset.
   */
  tokenId: EdgeTokenId

  // Amounts:
  nativeAmount: string
  networkFees: EdgeTxAmount[]

  // Confirmation status:
  confirmations?: EdgeConfirmationState
  blockHeight: number
  date: number

  // Transaction info:
  txid: string
  signedTx: string
  memos: EdgeMemo[]
  ourReceiveAddresses: string[]

  /** App-provided per-asset action data */
  assetAction?: EdgeAssetAction

  /** Plugin-provided action data for all assets in a transaction */
  chainAction?: EdgeTxAction

  /** Plugin-provided per-asset action data */
  chainAssetAction?: EdgeAssetAction

  /** App-provided action data for all assets in a transaction */
  savedAction?: EdgeTxAction

  /** This has the same format as the `customNetworkFee` */
  feeRateUsed?: JsonObject

  // Spend-specific metadata:
  deviceDescription?: string
  networkFeeOption?: 'high' | 'standard' | 'low' | 'custom'
  requestedCustomFee?: JsonObject
  spendTargets?: Array<{
    readonly currencyCode: string // Saved for future reference
    readonly nativeAmount: string
    readonly publicAddress: string

    /** @deprecated Use `EdgeTransaction.memos` instead */
    readonly memo: string | undefined

    /** @deprecated Use `EdgeTransaction.memos` instead */
    readonly uniqueIdentifier: string | undefined
  }>
  swapData?: EdgeTxSwap
  txSecret?: string // Monero decryption key

  /**
   * True if the user themselves signed & sent this transaction.
   * This will not be true for transactions created by other users,
   * smart contracts, assets becoming unstaked, or anything else automatic.
   * A send doesn't necessarily spend money, although it often does.
   */
  isSend: boolean

  // Core:
  metadata?: EdgeMetadata
  walletId: string
  otherParams?: JsonObject

  /** @deprecated Use tokenId instead */
  currencyCode: string

  /** @deprecated Use networkFees instead */
  networkFee: string

  /** @deprecated Use networkFees instead */
  parentNetworkFee?: string
}

export interface EdgeTransactionEvent {
  isNew: boolean
  transaction: EdgeTransaction
}

// EdgeTx ----------------------------------------------------------------

/** Native amounts per asset. Same shape as `EdgeBalanceMap`. */
export type EdgeTxAmountMap = Map<EdgeTokenId, string>

/** What the user and the plugins recorded about one asset in a transaction. */
export interface EdgeTxTokenData {
  metadata?: EdgeMetadata
  /** App-provided. */
  assetAction?: EdgeAssetAction
  /** Plugin-provided. */
  chainAssetAction?: EdgeAssetAction
}

/**
 * What this device asked for when it created a transaction.
 *
 * Present only on transactions this device made, which is why it is optional
 * and why nothing reads it to display a transaction. The `makeTx` project
 * will widen this; it holds what `EdgeTransaction` carries today.
 */
export interface EdgeMakeTxParams {
  spendTargets?: EdgeTransaction['spendTargets']
  networkFeeOption?: 'high' | 'standard' | 'low' | 'custom'
  requestedCustomFee?: JsonObject
}

/**
 * One transaction, across every asset it touched.
 *
 * This is what the transaction database stores and returns. `EdgeTransaction`
 * is scoped to a single `tokenId` and carries that asset's amounts and
 * metadata flat, so a transaction moving two assets is two objects; `EdgeTx`
 * is one object with the per-asset parts keyed by `EdgeTokenId`.
 *
 * `nativeAmounts`, `networkFees` and `tokenData` are real `Map`s because
 * `EdgeTokenId` is `string | null` and only a `Map` can hold that key --
 * JavaScript coerces object keys to strings, so `obj[null]` reads `'null'`.
 * JSON is the one place the key is a string, where `null` is spelled `''`.
 */
export interface EdgeTx {
  walletId: string
  txid: string
  pluginId: string

  /** ISO 8601. */
  date: string
  blockHeight: number
  isSend: boolean

  /**
   * Computed at read time from the wallet's height; never stored.
   *
   * Only `EdgeTransactionStore` fills this in, and only for a wallet the
   * account still has. A new block can change it without a
   * `transactionsChanged` event.
   */
  confirmations?: EdgeConfirmationState

  /**
   * The engine's own final verdict, which outranks the heights.
   *
   * Everything else `confirmations` reports -- a count, 'syncing',
   * 'unconfirmed' -- follows from this transaction's height and the wallet's,
   * so storing it would stale every transaction in a wallet each time a block
   * arrived. These do not change as blocks arrive, and a height can disagree
   * with them: a reverted transaction is mined and still failed, and a Dash
   * InstantSend transaction is confirmed before it is mined.
   */
  chainStatus?: 'confirmed' | 'failed' | 'dropped'

  /**
   * What each asset was worth, in the account's `defaultIsoFiat`.
   *
   * Attached at read time and never stored, for the same reason
   * `confirmations` is not: it depends on a setting and on data that lives
   * outside this document, so storing it would mean every transaction going
   * stale when either moved.
   *
   * An asset is absent when no rate close enough has been found yet. That is
   * "not yet known", never zero -- a reader showing it as zero is showing
   * something false.
   */
  fiatAmounts?: Map<EdgeTokenId, number>

  /**
   * The currency `fiatAmounts` is in, such as `iso:USD`.
   *
   * Present whenever `fiatAmounts` is, and read together with it, so a reader
   * whose own currency setting has moved on can tell that these amounts have
   * not caught up yet.
   */
  isoFiatCode?: string

  /**
   * How this wallet's balance moved, one signed entry per asset the
   * transaction touched, in the chain's smallest unit. Negative is out.
   *
   * **The chain asset's entry includes the network fee**, because the fee is
   * part of how the balance moved: sending 0.5 with a 0.001 fee leaves the
   * wallet 0.501 lighter, and that is the number that reconciles against a
   * balance. Every engine already reports it that way -- an account-based
   * send subtracts the fee outright, and a UTXO transaction's
   * `ourOuts - ourIns` has it subtracted by construction.
   *
   * A token's entry does not, since its fee is paid in the chain's asset.
   * `networkFees` carries the fee separately either way, so a reader wanting
   * the amount without it can subtract.
   */
  nativeAmounts: EdgeTxAmountMap

  /** Always positive. Keyed the same way; the `null` key is the chain fee. */
  networkFees: EdgeTxAmountMap

  /** This wallet's own addresses that the transaction paid. */
  ourReceiveAddresses: string[]
  memos: EdgeMemo[]
  signedTx?: string
  txSecret?: string

  /** Per-asset user metadata and actions. */
  tokenData: Map<EdgeTokenId, EdgeTxTokenData>

  /** Plugin-provided action data for all assets in the transaction. */
  chainAction?: EdgeTxAction

  /** App-provided action data for all assets in the transaction. */
  savedAction?: EdgeTxAction

  feeRateUsed?: JsonObject
  deviceDescription?: string

  /**
   * What goes in the block explorer's address in place of the txid, on a
   * chain whose explorer cannot search by txid. Engines report it as
   * `otherParams.explorerPath`.
   */
  explorerPath?: string

  /** Present only when this device created the transaction. */
  makeTxParams?: EdgeMakeTxParams

  /**
   * @deprecated Use `savedAction` with an `EdgeTxActionSwap`.
   *
   * Carried through unchanged rather than converted. `EdgeTxActionSwap` needs
   * a `fromAsset` and a `toAsset`, and `EdgeTxSwap` records only the payout
   * side -- so converting an existing record would mean inventing the rest.
   */
  swapData?: EdgeTxSwap
}

export interface EdgeSpendTarget {
  nativeAmount?: string
  otherParams?: JsonObject
  publicAddress?: string

  /** @deprecated. Use `EdgeSpendInfo.memos` instead. */
  memo?: string

  /** @deprecated. Use `EdgeSpendInfo.memos` instead. */
  uniqueIdentifier?: string // Use memo instead.
}

export interface EdgePaymentProtocolInfo {
  domain: string
  memo: string
  merchant: string
  nativeAmount: string
  spendTargets: EdgeSpendTarget[]
}

export interface EdgeSpendInfo {
  // Basic information:
  tokenId: EdgeTokenId
  privateKeys?: string[]
  spendTargets: EdgeSpendTarget[]
  memos?: EdgeMemo[]

  // Options:
  noUnconfirmed?: boolean
  networkFeeOption?: 'high' | 'standard' | 'low' | 'custom'
  customNetworkFee?: JsonObject // Some kind of currency-specific JSON
  /** Enables RBF on chains where RBF is optional */
  enableRbf?: boolean
  pendingTxs?: EdgeTransaction[]
  /** @deprecated Use EdgeCurrencyWallet.accelerate instead */
  rbfTxid?: string
  skipChecks?: boolean

  // Core:
  assetAction?: EdgeAssetAction
  savedAction?: EdgeTxAction
  metadata?: EdgeMetadata
  swapData?: EdgeTxSwap
  otherParams?: JsonObject
}

// plugin storage --------------------------------------------------------

export interface EdgeTableIndexSpec {
  /** Document paths, `$.`-rooted, in the order the index orders them. */
  paths: string[]
  unique?: boolean
}

export interface EdgeTableDefinition {
  /**
   * The document fields forming the row's identity.
   *
   * A table declares its key and the paths it wants indexed, and never a
   * column schema -- so a record's shape can change without a migration.
   *
   * Each field holds a string, number or boolean, and its text is what
   * counts, so `1` and `'1'` are the same key. A key of several fields joins
   * them with `\u001f`, and refuses a value that contains it.
   */
  key: string[]
  indexes?: { [indexName: string]: EdgeTableIndexSpec }
}

export interface EdgeTableSpec {
  /**
   * Bumped when a row's shape or a table's key changes.
   *
   * A new version **drops the wallet's tables and recreates them empty**: the
   * core cannot migrate a document shape it does not understand, and a plugin
   * can refill its cache from the chain. Every wallet doing that at once is
   * real load on the servers behind it, so bump this only when old rows
   * cannot be read.
   *
   * Adding a table, or adding, changing or removing an index, needs no new
   * version. The core rebuilds just that index and keeps the rows. A unique
   * index added this way has to hold for the rows already stored.
   */
  version: number
  tables: { [tableName: string]: EdgeTableDefinition }
}

export interface EdgeTableRows {
  table: string
  rows: unknown[]
}

export interface EdgeTableKeys {
  table: string
  /** The key fields as text, joined with `\u001f` if there are several. */
  keys: string[]
}

/**
 * An indexed query over one table.
 *
 * Single-table on purpose: a query names one table's indexes, and a
 * cross-table question is what `runSql` is for. A query no declared index can
 * answer is refused rather than scanning.
 */
export interface EdgeTableQuery {
  /** Equality on document paths, `$.`-rooted. */
  equals?: { [path: string]: string | number | boolean | null }

  /** An inclusive range on one path, applied alongside `equals`. */
  range?: {
    path: string
    min?: string | number | boolean | null
    max?: string | number | boolean | null
  }

  orderBy?: Array<{ path: string; direction?: 'asc' | 'desc' }>
  limit?: number
}

/** `txid` identifies the row; every other field is optional and merges. */
export type EdgeTxPatch = { txid: string } & Partial<
  Omit<EdgeTx, 'txid' | 'walletId'>
>

/** Row writes that must land together or not at all. */
export interface EdgeBatchWriteRows {
  putRows?: EdgeTableRows[]

  /**
   * Rows written only where the key has none yet. For copying older data in
   * without overwriting anything written since.
   */
  putRowsIfAbsent?: EdgeTableRows[]

  removeRows?: EdgeTableKeys[]
}

/**
 * Transaction and table writes that must land together or not at all.
 *
 * Applied in a fixed order -- `removeRows`, `putRows`, `putRowsIfAbsent`,
 * `saveTxs`, `patchTxs` -- so removing and re-adding the same key in one call
 * has a defined result. Within each, the array order is preserved.
 */
export interface EdgeBatchWrite extends EdgeBatchWriteRows {
  /** Complete transactions. Creates one, or merges over an existing one. */
  saveTxs?: EdgeTx[]

  /**
   * Partial updates. A field given as `null` is cleared, and an asset's
   * `tokenData` merges beside what is stored.
   *
   * The transaction must already exist, or the whole batch fails: a patch
   * looks the same as a malformed create, and `{ txid, blockHeight }` against
   * a missing row would insert a transaction with no date and no amounts.
   * A field of the wrong shape fails the batch as well.
   */
  patchTxs?: EdgeTxPatch[]
}

/**
 * Tables of a plugin's own.
 *
 * A plugin never names a table -- it writes `${db.address}`, and the core
 * resolves that against the handle's scope, so it cannot spell another
 * owner's table because it never spells any table.
 */
export interface EdgePluginStore {
  /**
   * Declares the tables this owner wants, and the paths it wants indexed.
   *
   * The only way a plugin gets storage. The core creates the tables; the
   * plugin never names one.
   */
  defineTables: (spec: EdgeTableSpec) => Promise<void>

  /** Rows by primary key, across as many tables as one call needs. */
  getRows: (requests: EdgeTableKeys[]) => Promise<EdgeTableRows[]>
  putRows: (writes: EdgeTableRows[]) => Promise<void>

  /** Rows written only where the key has none yet. */
  putRowsIfAbsent: (writes: EdgeTableRows[]) => Promise<void>

  removeRows: (removals: EdgeTableKeys[]) => Promise<void>

  /** An indexed query. One table, because a query names one table's indexes. */
  findRows: (table: string, query: EdgeTableQuery) => Promise<unknown[]>

  /** Row writes that must land together or not at all. */
  batchWrite: (ops: EdgeBatchWriteRows) => Promise<void>

  /**
   * SQL across this owner's own tables.
   *
   * Table names come from the handles this object exposes; everything else
   * interpolated is bound as a parameter. Statements are compiled under an
   * authorizer that refuses anything outside the owner's own scope.
   */
  runSql: <T>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<T[]>

  /** The tables this owner declared, as handles for `runSql`. */
  [table: string]: unknown
}

/** A throwaway database, which its holder is responsible for closing. */
export interface EdgeScratchDatabase extends EdgeTxDatabase {
  /** Closes it and deletes it. Nothing in it survives. */
  close: () => Promise<void>
}

/**
 * One wallet's storage, as its engine sees it.
 *
 * Every method is scoped to the wallet the handle was made for. A plugin
 * never names a table -- it writes `${db.address}`, and the core resolves
 * that against the handle's scope, so it cannot spell another wallet's table
 * because it never spells any table.
 */
export interface EdgeTxDatabase extends EdgePluginStore {
  /**
   * Opens an isolated throwaway database, if the platform has one.
   *
   * For storage belonging to a wallet that is not the user's: sweeping a
   * private key builds one, syncs it, and drops it. It cannot share this
   * database, because the imported key's transactions would land in the
   * user's own history.
   */
  makeScratch?: () => Promise<EdgeScratchDatabase>

  /** Complete transactions, merged over whatever is stored. */
  saveTxs: (txs: EdgeTx[]) => Promise<void>

  /**
   * This wallet's transactions. Scoped from the handle, not the query.
   *
   * Returns every match unless the query sets a `limit`.
   */
  getTxs: (query?: EdgeAccountTxQuery) => Promise<EdgeTx[]>

  /**
   * The same query one page at a time, with the cursor for the next.
   *
   * For walking a long history without holding all of it at once. A page has
   * 50 transactions unless the query says otherwise, and at most 500.
   */
  getTxPage: (query?: EdgeAccountTxQuery) => Promise<EdgeAccountTxPage>

  /** Writes that must land together or not at all, transactions included. */
  batchWrite: (ops: EdgeBatchWrite) => Promise<void>

  /**
   * SQL across this wallet's own tables and its own transactions.
   *
   * Writing to `tx_chain` here raises no `transactionsChanged` event, since
   * the core cannot tell which transactions a statement touched. Store them
   * with `saveTxs` or `batchWrite`, which do.
   *
   * Table names come from the handles this object exposes; everything else
   * interpolated is bound as a parameter. Statements are compiled under an
   * authorizer that refuses anything outside the wallet's own scope.
   */
  runSql: <T>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<T[]>

  /** The tables this wallet owns, plus `tx_chain` for its own transactions. */
  [table: string]: unknown
}

// transaction queries ---------------------------------------------------

export interface EdgeAccountTxQuery {
  // Scope:
  walletIds?: string[]
  pluginIds?: string[]
  assets?: EdgeAsset[]
  tokenIds?: EdgeTokenId[]
  txids?: string[]

  // Predicates:
  direction?: 'send' | 'receive'
  afterDate?: Date
  beforeDate?: Date

  /**
   * The chain's smallest unit, as an integer string -- '150000000', not 1.5.
   * Convert from a display amount with the asset's denomination first.
   *
   * Compares by size, so a minimum matches sends as well as receives. Use
   * `direction` to ask for only one of them.
   */
  minNativeAmount?: string
  maxNativeAmount?: string

  /** Same units and encoding, against this asset's network fee. */
  minNetworkFee?: string
  maxNetworkFee?: string

  /**
   * In the account's `defaultIsoFiat`. There is no per-query fiat. Compares by
   * size, like the native amounts.
   */
  minFiatAmount?: number
  maxFiatAmount?: number

  /** Inclusive. Useful for re-heighting transactions that were unconfirmed. */
  minBlockHeight?: number
  maxBlockHeight?: number

  hasMetadata?: boolean

  /**
   * Free text, matched against the name, notes and category, the txid,
   * addresses, memos, and the names of swap and fiat providers. A number also
   * matches amounts, ignoring its decimal separators.
   *
   * Matches anywhere inside a word, not only at its start. A search of one or
   * two characters covers the name, notes, category and amounts only, because
   * nearly every txid and address would match it.
   */
  searchString?: string

  /**
   * Metadata rows with no chain data yet -- a transaction the user annotated
   * on another device that this one has not seen. Hidden by default.
   *
   * **This widens the summary, not the page.** An `EdgeTx` *is* the chain
   * data, so there is nothing to return for a transaction that has none: the
   * amounts, the date and even the plugin are unknown. Turning this on tells
   * you how many such annotations exist and when they were made; it cannot
   * hand you transactions that have not arrived.
   */
  includeOrphans?: boolean

  // Ordering and paging:
  /**
   * How to order the page.
   *
   * Every field but `date` can be unknown for a given row -- a fee-only asset
   * has no amount, and a fiat amount stays blank until a rate is found. **A
   * sort on one of those drops the rows where it is unknown**, because
   * ranking by a value you do not have is not answering the question, and
   * because SQLite would otherwise order them differently depending on the
   * direction.
   */
  sort?: {
    field: 'date' | 'nativeAmount' | 'networkFee' | 'fiatAmount' | 'blockHeight'
    direction: 'asc' | 'desc'
  }

  /** A cursor from the previous page. Opaque; pass it back unmodified. */
  after?: string

  /**
   * Transactions to skip. Prefer `after`: an offset shifts under an insert, so a
   * reader paging with one can miss a transaction or see it twice. This
   * exists for callers that genuinely index into a result set.
   */
  offset?: number

  /** Counts transactions. Defaults to 50, capped at 500. */
  limit?: number

  /** What to return. Defaults to `'txs'`. */
  details?: 'txs' | 'summary' | 'all'
}

export interface EdgeAccountTxSummary {
  count: number
  earliestDate?: Date
  latestDate?: Date
}

export interface EdgeAccountTxPage {
  /**
   * The transactions on this page.
   *
   * One entry per transaction in each wallet, however many assets it moved.
   * With `includeOrphans` a page can be shorter than `limit`, because an
   * orphan takes a place in it without being returnable. Use `cursor` to tell
   * whether there is more.
   */
  transactions: EdgeTx[]

  /**
   * Undefined once the result set is exhausted.
   *
   * Opaque: it encodes a position and the sort that produced it, and a query
   * whose sort it does not match is rejected rather than paged wrongly.
   */
  cursor?: string

  /** Present when `query.details` asked for it. */
  summary?: EdgeAccountTxSummary
}

export interface EdgeTransactionStoreEvents {
  /**
   * Transactions whose stored form changed -- new chain data, edited
   * metadata, or a fiat amount that was just looked up.
   *
   * Throttled and batched, and carries identity only: a rate backfill can
   * touch thousands of rows, and one event per row would swamp the bridge.
   * The reader re-queries whatever it is currently showing.
   */
  transactionsChanged: Array<{ walletId: string; txid: string }>

  /** `EdgeTransactionStore.fiatBackfilling` changed. */
  fiatBackfilling: boolean
}

/**
 * Settings that live on this device, for this account.
 *
 * Distinct from the account's synced settings: these describe how the local
 * cache is built rather than what the user owns, and nothing here reaches
 * another device.
 */
export interface EdgeLocalSettings {
  /**
   * The currency every stored fiat amount is in.
   *
   * The core has to know it, because it maintains the column -- which is the
   * whole reason this setting moves out of the GUI. The GUI keeps the picker;
   * it stops keeping the state.
   */
  readonly defaultIsoFiat: string | undefined
}

/**
 * Transactions across every wallet in an account.
 *
 * Everything here returns `EdgeTx`. A transaction is one object, whatever it
 * touched -- a query scoped to one asset returns the transactions that moved
 * it, and the caller reads that asset out of `nativeAmounts`. Nothing returns
 * a per-asset projection of a transaction.
 */
export interface EdgeTransactionStore {
  readonly on: Subscriber<EdgeTransactionStoreEvents>

  /** What this device has been told about how to show amounts. */
  readonly localSettings: EdgeLocalSettings

  /**
   * True while fiat amounts are still being filled in.
   *
   * Until this turns false, a query that filters or sorts by fiat amount
   * leaves out transactions whose amount has not been worked out yet. An
   * asset nobody has a rate for stays blank and does not hold it at true.
   */
  readonly fiatBackfilling: boolean

  /**
   * Changes the account's fiat currency.
   *
   * A real change empties every stored fiat amount at once -- instant and
   * local -- and the backfill refills them in the background. Queries carry on
   * immediately, returning blanks, which a reader should treat as "not yet
   * known" rather than as zero.
   *
   * Setting it to its current value does nothing at all, deliberately: a
   * setter that is not a no-op would re-rate the whole account on every boot.
   */
  readonly changeLocalSettings: (
    settings: Partial<EdgeLocalSettings>
  ) => Promise<void>

  /** One page. `query.details` decides whether a summary comes with it. */
  readonly queryTxs: (query: EdgeAccountTxQuery) => Promise<EdgeAccountTxPage>

  /** Every page of a query, one after another. */
  readonly streamTxs: (
    query: EdgeAccountTxQuery
  ) => AsyncIterableIterator<EdgeTx[]>

  readonly getTx: (
    walletId: string,
    txid: string
  ) => Promise<EdgeTx | undefined>
}

// query data ----------------------------------------------------------

export interface EdgeDataDump {
  walletId: string
  walletType: string
  data: {
    [dataCache: string]: JsonObject
  }
}

/**
 * Addresses may appear in any order that the plugin chooses,
 * based on how the user should see them. If you need a specific address type,
 * use the `addressType` to find what you need.
 */
export interface EdgeAddress {
  addressType: string // 'publicAddress' | 'segwitAddress' | 'legacyAddress' | 'fooAddress'
  publicAddress: string
  nativeBalance?: string
}

/** @deprecated */
export interface EdgeFreshAddress {
  publicAddress: string
  segwitAddress?: string
  legacyAddress?: string
  nativeBalance?: string
  segwitNativeBalance?: string
  legacyNativeBalance?: string
}

/**
 * Balances, unlock dates, and other information about staked funds.
 *
 * The currency engine is responsible for keeping this up to date.
 * For instance, if the user submits a transaction to unlock funds,
 * the engine should update this data once it detects that transaction,
 * and then again once the funds actually unlock some time later.
 *
 * As with wallet balances, this data may not be reliable until the
 * `syncRatio` hits 1.
 */
export interface EdgeStakingStatus {
  // Funds can be in various stages of being locked or unlocked,
  // so each row can describe a single batch of locked coins.
  // Adding together the rows in this array should give the
  // total amount of locked-up funds in the wallet:
  stakedAmounts: Array<{
    nativeAmount: string

    // Maybe these funds are not the chain's parent currency:
    // tokenId?: string,

    // Maybe these funds are being unlocked?
    unlockDate?: Date

    // Feel free to add other weird coin states here.
    // We can standardize them later if they are common:
    otherParams?: JsonObject
  }>
}

/**
 * Reports a currency wallet's blockchain syncing progress.
 */
export interface EdgeSyncStatus {
  /** A single "overview" value of the sync state from 0 to 1. */
  totalRatio: number

  /** How far along the chain we are, for chains that scan by blocks. */
  blockRatio?: [number, number] // [ourHeight: number, chainHeight: number]

  /**
   * Free-form values to show the user, for engines with unusual info.
   * For example: `{ "donwload speed": "1 KB/s" }`
   */
  otherParams?: { [name: string]: string } // Record<string, string>
}

export interface EdgeTxidMap {
  [txid: string]: number
}

// URI -----------------------------------------------------------------

export interface WalletConnect {
  uri: string
  topic: string
  version?: string
  bridge?: string
  key?: string
}

export interface EdgeParsedUri {
  /**
   * Every `getAddresses` label that applies to `publicAddress`, for chains
   * with more than one address format. Absent means `publicAddress` only.
   */
  addressTypes?: string[]

  bitIDCallbackUri?: string
  bitIDDomain?: string
  bitidKycProvider?: string // Experimental
  bitidKycRequest?: string // Experimental
  bitidPaymentAddress?: string // Experimental
  bitIDURI?: string
  expireDate?: Date
  legacyAddress?: string
  metadata?: EdgeMetadata
  minNativeAmount?: string
  nativeAmount?: string
  paymentProtocolUrl?: string
  privateKeys?: string[]
  publicAddress?: string
  returnUri?: string
  segwitAddress?: string
  token?: EdgeMetaToken
  tokenId?: EdgeTokenId
  uniqueIdentifier?: string // Ripple payment id
  walletConnect?: WalletConnect

  /** @deprecated Use tokenId instead */
  currencyCode?: string
}

export interface EdgeEncodeUri {
  publicAddress: string
  nativeAmount?: string
  label?: string
  message?: string
  currencyCode?: string
}

// options -------------------------------------------------------------

export interface EdgeTokenIdOptions {
  tokenId: EdgeTokenId
}

export interface EdgeGetTransactionsOptions {
  // Filtering:
  startDate?: Date
  endDate?: Date
  searchString?: string
  spamThreshold?: string
  tokenId: EdgeTokenId
}

export interface EdgeStreamTransactionOptions {
  /**
   * The number of entries to return in each batch.
   * Defaults to something reasonable, like 10.
   */
  batchSize?: number

  /**
   * The number entries to return on the first batch.
   * Defaults to `batchSize`.
   */
  firstBatchSize?: number

  /** Only return transactions newer than this date */
  afterDate?: Date

  /** Only return transactions older than this date */
  beforeDate?: Date

  /** Only return transactions matching this string */
  searchString?: string

  /** Filter incoming transactions with a `nativeAmount` below this */
  spamThreshold?: string

  /** The token to query, or undefined for the main currency */
  tokenId: EdgeTokenId
}

export type EdgeGetReceiveAddressOptions = EdgeTokenIdOptions & {
  forceIndex?: number
}

export interface EdgeEngineActivationOptions {
  // If null, activate parent wallet:
  activateTokenIds: EdgeTokenId[]

  // Wallet if the user is paying with a different currency:
  paymentInfo?: {
    wallet: EdgeCurrencyWallet
    tokenId: EdgeTokenId
  }
}

export interface EdgeEngineGetActivationAssetsOptions {
  // All wallets in the users account. This allows the engine to choose
  // which wallets can fulfill this activation request
  currencyWallets: { [walletId: string]: EdgeCurrencyWallet }

  // If null, activate parent wallet:
  activateTokenIds: EdgeTokenId[]
}

export interface EdgeEnginePrivateKeyOptions {
  privateKeys?: JsonObject
}

export interface EdgeEngineSyncNetworkOptions {
  subscribeParam?: {
    address: string
    /**
     * The checkpoint from the change-server. Mempool transactions are an
     * example of updates without checkpoints.
     * */
    checkpoint?: string
    /**
     * This explicitly denotes that the wallet needs to sync the network.
     * If undefined, assumed to be `true` (default is `true`).
     */
    needsSync?: boolean
  }
  privateKeys?: JsonObject
}

export interface EdgeSaveTxActionOptions {
  txid: string
  tokenId: EdgeTokenId
  assetAction: EdgeAssetAction
  savedAction: EdgeTxAction
}

export interface EdgeSaveTxMetadataOptions {
  txid: string
  tokenId: EdgeTokenId
  metadata: EdgeMetadataChange
}

export interface EdgeSignMessageOptions {
  otherParams?: JsonObject
}

// engine --------------------------------------------------------------

export interface EdgeCurrencyEngineCallbacks {
  readonly onAddressChanged: () => void
  readonly onNewTokens: (tokenIds: string[]) => void
  readonly onSeenTxCheckpoint: (checkpoint: string) => void
  readonly onStakingStatusChanged: (status: EdgeStakingStatus) => void
  readonly onSubscribeAddresses: (
    paramsOrAddresses:
      | EdgeSubscribedAddress[]
      /** @deprecated Use the array of EdgeSubscribedAddress objects instead. */
      | string[]
  ) => void
  readonly onSyncStatusChanged: (syncStatus: EdgeSyncStatus) => void
  readonly onTokenBalanceChanged: (
    tokenId: EdgeTokenId,
    balance: string
  ) => void
  readonly onTransactions: (transactionEvents: EdgeTransactionEvent[]) => void
  readonly onTxidsChanged: (txids: EdgeTxidMap) => void
  readonly onUnactivatedTokenIdsChanged: (unactivatedTokenIds: string[]) => void
  readonly onWcNewContractCall: (payload: JsonObject) => void

  /** @deprecated Use onSyncStatusChanged */
  readonly onAddressesChecked: (progressRatio: number) => void

  /** @deprecated onTransactionsChanged handles confirmation changes */
  readonly onBlockHeightChanged: (blockHeight: number) => void

  /** @deprecated Use onTokenBalanceChanged instead */
  readonly onBalanceChanged: (
    currencyCode: string,
    nativeBalance: string
  ) => void

  /** @deprecated Use onTransactions */
  readonly onTransactionsChanged: (transactions: EdgeTransaction[]) => void
}

export interface EdgeCurrencyEngineOptions {
  callbacks: EdgeCurrencyEngineCallbacks

  // Engine state kept by the core:
  seenTxCheckpoint?: string
  subscribedAddresses?: EdgeSubscribedAddress[]

  /** True if we only need a balance and the ability to spend it. */
  lightMode?: boolean

  // Wallet-scoped IO objects:
  log: EdgeLog

  /**
   * The wallet's local storage, read-only.
   *
   * What a plugin wrote here before it kept its state in `txDatabase`. It
   * can be read, to import those files once, and a file can be deleted; a
   * write throws.
   *
   * On a login whose database is temporary, a delete reports success and
   * keeps the file. That database is gone at logout, and the next login still
   * has to import from the files.
   */
  legacyDisklet: Disklet
  walletLocalEncryptedDisklet: Disklet

  /**
   * This wallet's own storage and its own transactions.
   *
   * Every wallet this core builds has one, memory wallets included. It is
   * optional only so the type still describes older cores.
   */
  txDatabase?: EdgeTxDatabase

  // User settings:
  customTokens: EdgeTokenMap
  enabledTokenIds: string[]
  userSettings: JsonObject | undefined
  walletSettings: JsonObject
}

export interface EdgeCurrencyEngine {
  readonly changeUserSettings: (settings: JsonObject) => Promise<void>
  readonly changeWalletSettings?: (settings: JsonObject) => Promise<void>

  /**
   * Starts any persistent resources the engine needs, such as WebSockets.
   * Engines should use `syncNetwork` for periodic tasks (polling),
   * rather than trying to manage those by itself.
   */
  readonly startEngine: () => Promise<void>

  /**
   * Shut down the engine, including open sockets, timers,
   * and any in-progress tasks that support cancellation.
   */
  readonly killEngine: () => Promise<void>

  /**
   * Polls the blockchain for updates.
   * The return value is the delay (in ms) that the engine wants to wait
   * before its next poll. For engines with active address subscriptions,
   * the core will ignore this number and simply wait for the next
   * on-chain update.
   * Engines with `EdgeCurrencyInfo.unsafeSyncNetwork`
   * will receive their private keys in the arguments.
   */
  readonly syncNetwork?: (opts: EdgeEngineSyncNetworkOptions) => Promise<number>

  // Engine status:
  readonly resyncBlockchain: () => Promise<void>
  readonly dumpData: () => Promise<EdgeDataDump>

  // Chain state:
  readonly getBlockHeight: () => number
  readonly getBalance: (opts: EdgeTokenIdOptions) => string
  readonly getNumTransactions: (opts: EdgeTokenIdOptions) => number
  readonly getTransactions: (
    opts: EdgeTokenIdOptions
  ) => Promise<EdgeTransaction[]>
  readonly getTxids?: () => EdgeTxidMap

  // Tokens:
  readonly changeCustomTokens?: (tokens: EdgeTokenMap) => Promise<void>
  readonly changeEnabledTokenIds?: (tokenIds: string[]) => Promise<void>

  // Asset activation:
  readonly engineGetActivationAssets?: (
    options: EdgeEngineGetActivationAssetsOptions
  ) => Promise<EdgeGetActivationAssetsResults>
  readonly engineActivateWallet?: (
    options: EdgeEngineActivationOptions
  ) => Promise<EdgeActivationQuote>

  // Addresses:
  readonly getAddresses?: (
    opts: EdgeGetReceiveAddressOptions
  ) => Promise<EdgeAddress[]>

  /** @deprecated */
  readonly getFreshAddress: (
    opts: EdgeGetReceiveAddressOptions
  ) => Promise<EdgeFreshAddress>
  readonly addGapLimitAddresses: (addresses: string[]) => Promise<void>
  readonly isAddressUsed: (address: string) => Promise<boolean>

  // Spending:
  readonly getMaxSpendable?: (
    spendInfo: EdgeSpendInfo,
    opts?: EdgeEnginePrivateKeyOptions
  ) => Promise<string>
  readonly makeSpend: (
    spendInfo: EdgeSpendInfo,
    opts?: EdgeEnginePrivateKeyOptions
  ) => Promise<EdgeTransaction>
  readonly signTx: (
    transaction: EdgeTransaction,
    privateKeys: JsonObject
  ) => Promise<EdgeTransaction>
  readonly broadcastTx: (
    transaction: EdgeTransaction,
    opts?: EdgeEnginePrivateKeyOptions
  ) => Promise<EdgeTransaction>
  readonly saveTx: (transaction: EdgeTransaction) => Promise<void>
  readonly sweepPrivateKeys?: (
    spendInfo: EdgeSpendInfo
  ) => Promise<EdgeTransaction>
  readonly getPaymentProtocolInfo?: (
    paymentProtocolUrl: string
  ) => Promise<EdgePaymentProtocolInfo>

  // Signing:
  readonly signBytes?: (
    bytes: Uint8Array,
    privateKeys: JsonObject,
    opts: EdgeSignMessageOptions
  ) => Promise<string>

  // Accelerating:
  readonly accelerate?: (tx: EdgeTransaction) => Promise<EdgeTransaction | null>

  // Staking:
  readonly getStakingStatus?: () => Promise<EdgeStakingStatus>

  // Escape hatch:
  readonly otherMethods?: EdgeOtherMethods
  readonly otherMethodsWithKeys?: EdgeOtherMethods

  /** @deprecated Replaced by changeEnabledTokenIds */
  readonly enableTokens?: (tokens: string[]) => Promise<void>

  /** @deprecated Replaced by changeEnabledTokenIds */
  readonly disableTokens?: (tokens: string[]) => Promise<void>

  /** @deprecated Replaced by changeCustomTokens */
  readonly addCustomToken?: (token: EdgeTokenInfo & EdgeToken) => Promise<void>

  /** @deprecated Provide EdgeCurrencyTools.getDisplayPrivateKey: */
  readonly getDisplayPrivateSeed?: (privateKeys: JsonObject) => string | null

  /** @deprecated Provide EdgeCurrencyTools.getDisplayPublicKey: */
  readonly getDisplayPublicSeed?: () => string | null

  /**
   * @deprecated Replaced by `signBytes`.
   * Various plugins implement this function with inconsistent encodings.
   */
  readonly signMessage?: (
    message: string,
    privateKeys: JsonObject,
    opts: EdgeSignMessageOptions
  ) => Promise<string>
}

// currency plugin -----------------------------------------------------

export interface EdgeCurrencyTools {
  // Keys:
  readonly checkPublicKey?: (publicKey: JsonObject) => Promise<boolean>
  readonly createPrivateKey: (
    walletType: string,
    opts?: JsonObject
  ) => Promise<JsonObject>
  readonly derivePublicKey: (
    privateWalletInfo: EdgeWalletInfo
  ) => Promise<JsonObject>
  readonly getDisplayPrivateKey?: (
    privateWalletInfo: EdgeWalletInfo
  ) => Promise<string>
  readonly getDisplayPublicKey?: (
    publicWalletInfo: EdgeWalletInfo
  ) => Promise<string>
  readonly getDisplayPublicKeys?: (publicWalletInfo: EdgeWalletInfo) => {
    [key: string]: string
  }
  readonly getSplittableTypes?: (
    publicWalletInfo: EdgeWalletInfo
  ) => string[] | Promise<string[]>
  readonly importPrivateKey?: (
    key: string,
    opts?: JsonObject
  ) => Promise<JsonObject>
  readonly getTokenDetails?: (
    filter: EdgeGetTokenDetailsFilter
  ) => Promise<EdgeToken[]>

  // Derives a tokenId string from a token's network information:
  readonly getTokenId?: (token: EdgeToken) => Promise<string>

  // URIs:
  readonly parseUri: (
    uri: string,
    currencyCode?: string,
    customTokens?: EdgeMetaToken[]
  ) => Promise<EdgeParsedUri>
  readonly encodeUri: (
    obj: EdgeEncodeUri,
    customTokens?: EdgeMetaToken[]
  ) => Promise<string>
}

export interface EdgeCurrencyPlugin {
  readonly currencyInfo: EdgeCurrencyInfo

  readonly getBuiltinTokens?: () => Promise<EdgeTokenMap>
  readonly makeCurrencyTools: () => Promise<EdgeCurrencyTools>
  readonly makeCurrencyEngine: (
    walletInfo: EdgeWalletInfo,
    opts: EdgeCurrencyEngineOptions
  ) => Promise<EdgeCurrencyEngine>
  readonly updateInfoPayload?: (infoPayload: JsonObject) => Promise<void>

  // Escape hatch:
  readonly otherMethods?: EdgeOtherMethods
}

// wallet --------------------------------------------------------------

export interface EdgeBalances {
  [currencyCode: string]: string
}

export type EdgeBalanceMap = Map<EdgeTokenId, string>

export type EdgeReceiveAddress = EdgeFreshAddress & {
  metadata: EdgeMetadata
  nativeAmount: string
}

export interface EdgeCurrencyWalletEvents {
  addressChanged: void
  close: void
  enabledDetectedTokens: string[]
  newTransactions: EdgeTransaction[]
  transactionsChanged: EdgeTransaction[]

  /**
   * Something has removed transactions,
   * so the GUI should refresh the transaction list.
   *
   * We may pass dropped txid's as `string[]` in the future.
   * A missing array means "check everything", such with resync.
   */
  transactionsRemoved: void

  wcNewContractCall: JsonObject
}

export interface EdgeGetActivationAssetsOptions {
  activateWalletId: string
  // If null, activate parent wallet:
  activateTokenIds: EdgeTokenId[]
}

export interface EdgeGetActivationAssetsResults {
  assetOptions: Array<{
    paymentWalletId?: string // If walletId is present, use MUST activate with this wallet
    currencyPluginId: string
    tokenId: EdgeTokenId
  }>
}

export interface EdgeActivationOptions {
  activateWalletId: string
  // If null, activate parent wallet:
  activateTokenIds: EdgeTokenId[]

  // Wallet if the user is paying with a different currency:
  paymentInfo?: {
    walletId: string
    tokenId: EdgeTokenId
  }
}

export interface EdgeActivationApproveOptions {
  metadata?: EdgeMetadata
}

export interface EdgeActivationResult {
  readonly transactions: EdgeTransaction[]
}

export interface EdgeActivationQuote {
  readonly paymentWalletId: string
  readonly paymentTokenId: EdgeTokenId

  readonly fromNativeAmount: string
  readonly networkFee: EdgeTxAmount & {
    /** @deprecated use contextual APIs to get the currency's pluginId */
    readonly currencyPluginId: string
  }

  readonly approve: (
    opts?: EdgeActivationApproveOptions
  ) => Promise<EdgeActivationResult>
  close: () => Promise<void>
}

export interface EdgeCurrencyWallet {
  readonly on: Subscriber<EdgeCurrencyWalletEvents>
  readonly watch: Subscriber<EdgeCurrencyWallet>

  // Data store:
  readonly created: Date | undefined
  readonly disklet: Disklet
  readonly id: string
  readonly imported: boolean
  readonly localDisklet: Disklet
  readonly publicWalletInfo: EdgeWalletInfo
  readonly sync: () => Promise<void>
  readonly type: string

  // Wallet name:
  readonly name: string | null
  readonly renameWallet: (name: string) => Promise<void>

  // Fiat currency option:
  readonly fiatCurrencyCode: string
  readonly setFiatCurrencyCode: (fiatCurrencyCode: string) => Promise<void>

  // Currency info:
  readonly currencyConfig: EdgeCurrencyConfig // eslint-disable-line no-use-before-define
  readonly currencyInfo: EdgeCurrencyInfo

  // User settings for this wallet:
  readonly walletSettings: JsonObject
  readonly changeWalletSettings: (settings: JsonObject) => Promise<void>

  // Chain state:
  readonly balanceMap: EdgeBalanceMap
  readonly balances: EdgeBalances
  readonly blockHeight: number
  readonly syncStatus: EdgeSyncStatus
  readonly unactivatedTokenIds: string[]

  // Running state:
  readonly changePaused: (paused: boolean) => Promise<void>
  readonly paused: boolean

  // Token management:
  // Available tokens can be found in `EdgeCurrencyConfig`.
  // This list is allowed to include missing or deleted `tokenIds`:
  readonly changeEnabledTokenIds: (tokenIds: string[]) => Promise<void>
  readonly enabledTokenIds: string[]

  /* Tokens detected on chain */
  readonly detectedTokenIds: string[]

  // Transaction history:
  readonly getNumTransactions: (opts: EdgeTokenIdOptions) => Promise<number>
  readonly getTransactions: (
    opts: EdgeGetTransactionsOptions
  ) => Promise<EdgeTransaction[]>
  readonly streamTransactions: (
    opts: EdgeStreamTransactionOptions
  ) => AsyncIterableIterator<EdgeTransaction[]>

  // Addresses:
  readonly getAddresses: (
    opts: EdgeGetReceiveAddressOptions
  ) => Promise<EdgeAddress[]>

  // Sending:
  readonly broadcastTx: (tx: EdgeTransaction) => Promise<EdgeTransaction>
  readonly getMaxSpendable: (spendInfo: EdgeSpendInfo) => Promise<string>
  readonly getPaymentProtocolInfo: (
    paymentProtocolUrl: string
  ) => Promise<EdgePaymentProtocolInfo>
  readonly makeSpend: (spendInfo: EdgeSpendInfo) => Promise<EdgeTransaction>

  /**
   * Saves a transaction along with the data the caller attached to it,
   * such as metadata, actions, payees, and swap data.
   * Only the first save writes this data, even if the engine has already
   * reported the transaction. Saving it again changes nothing,
   * so use `saveTxMetadata` or `saveTxAction` to edit a saved transaction.
   */
  readonly saveTx: (tx: EdgeTransaction) => Promise<void>

  /**
   * Replaces a saved transaction's `assetAction` for the given token,
   * and its `savedAction`.
   */
  readonly saveTxAction: (opts: EdgeSaveTxActionOptions) => Promise<void>

  /**
   * Merges metadata into a saved transaction.
   * Set a field to `null` to delete it.
   */
  readonly saveTxMetadata: (opts: EdgeSaveTxMetadataOptions) => Promise<void>

  readonly signTx: (tx: EdgeTransaction) => Promise<EdgeTransaction>
  readonly sweepPrivateKeys: (
    edgeSpendInfo: EdgeSpendInfo
  ) => Promise<EdgeTransaction>

  // Signing:
  readonly signBytes: (
    buf: Uint8Array,
    opts?: EdgeSignMessageOptions
  ) => Promise<string>

  // Accelerating:
  readonly accelerate: (tx: EdgeTransaction) => Promise<EdgeTransaction | null>

  // Staking:
  readonly stakingStatus: EdgeStakingStatus

  // Wallet management:
  readonly dumpData: () => Promise<EdgeDataDump>
  readonly resyncBlockchain: () => Promise<void>
  readonly split: (
    splitWallets: EdgeSplitCurrencyWallet[]
  ) => Promise<Array<EdgeResult<EdgeCurrencyWallet>>>

  // URI handling:
  readonly encodeUri: (obj: EdgeEncodeUri) => Promise<string>
  readonly parseUri: (
    uri: string,
    currencyCode?: string
  ) => Promise<EdgeParsedUri>

  // Generic:
  readonly otherMethods: EdgeOtherMethods

  /** @deprecated Use the information in EdgeCurrencyInfo / EdgeToken. */
  readonly denominationToNative: (
    denominatedAmount: string,
    currencyCode: string
  ) => Promise<string>

  /** @deprecated Use the information in EdgeCurrencyInfo / EdgeToken. */
  readonly nativeToDenomination: (
    nativeAmount: string,
    currencyCode: string
  ) => Promise<string>

  /** @deprecated Use `EdgeCurrencyWallet.getAddresses` instead */
  readonly getReceiveAddress: (
    opts: EdgeGetReceiveAddressOptions
  ) => Promise<EdgeReceiveAddress>

  /** @deprecated This was never implemented. */
  readonly lockReceiveAddress: (
    receiveAddress: EdgeReceiveAddress
  ) => Promise<void>

  /** @deprecated This was never implemented. */
  readonly saveReceiveAddress: (
    receiveAddress: EdgeReceiveAddress
  ) => Promise<void>

  /** @deprecated Use `signBytes` instead. */
  readonly signMessage: (
    message: string,
    opts?: EdgeSignMessageOptions
  ) => Promise<string>

  /** @deprecated Use `syncStatus` instead */
  readonly syncRatio: number
}

export interface EdgeMemoryWallet {
  readonly watch: Subscriber<EdgeMemoryWallet>
  readonly balanceMap: EdgeBalanceMap
  readonly detectedTokenIds: string[]
  readonly syncStatus: EdgeSyncStatus
  readonly changeEnabledTokenIds: (tokenIds: string[]) => Promise<void>
  readonly startEngine: () => Promise<void>
  readonly getMaxSpendable: (spendInfo: EdgeSpendInfo) => Promise<string>
  readonly makeSpend: (spendInfo: EdgeSpendInfo) => Promise<EdgeTransaction>
  readonly signTx: (tx: EdgeTransaction) => Promise<EdgeTransaction>
  readonly broadcastTx: (tx: EdgeTransaction) => Promise<EdgeTransaction>
  readonly saveTx: (tx: EdgeTransaction) => Promise<void>
  readonly otherMethods: EdgeOtherMethods
  readonly close: () => Promise<void>

  /** @deprecated Use syncStatus */
  readonly syncRatio: number
}

// ---------------------------------------------------------------------
// swap plugin
// ---------------------------------------------------------------------

export type EdgeSwapPluginType = 'DEX' | 'CEX'

/**
 * Static data about a swap plugin.
 */
export interface EdgeSwapInfo {
  readonly pluginId: string
  readonly displayName: string
  readonly isDex?: boolean

  /** @deprecated Use orderUri in EdgeTxAction */
  readonly orderUri?: string // The orderId would be appended to this
  readonly supportEmail: string
}

/**
 * The extra surface a core-built synthetic destination wallet exposes on top
 * of the `EdgeCurrencyWallet` members swap plugins normally read. Real
 * wallets do not implement `getMemos`; plugins that support destination
 * memos should detect it at runtime, such as:
 * `const { getMemos } = toWallet as Partial<EdgeSyntheticDestinationWallet>`
 */
export interface EdgeSyntheticDestinationWallet extends EdgeCurrencyWallet {
  readonly getMemos: () => Promise<EdgeMemo[]>
}

/**
 * The fields every swap request shares, whatever its destination.
 */
export interface EdgeSwapRequestBase {
  // Where?
  fromWallet: EdgeCurrencyWallet

  // What?
  fromTokenId: EdgeTokenId
  toTokenId: EdgeTokenId

  // How much?
  nativeAmount: string
  quoteFor: 'from' | 'max' | 'to'

  /**
   * Route privacy requirement. `'required'` means the quote must come from a
   * route that keeps the sender unlinkable to the recipient. A plugin that
   * cannot offer one must decline the request rather than answer with a
   * transparent route, since a caller asking for privacy would otherwise get
   * a downgrade it has no way to detect. Omitted means any route will do.
   */
  privacy?: 'required'
}

/**
 * A swap between two wallets. This is also the resolved shape swap plugins
 * receive: for an `EdgeSwapSendRequest`, `toWallet` is a synthetic destination
 * wallet the core builds from the destination address.
 */
export interface EdgeSwapRequest extends EdgeSwapRequestBase {
  toWallet: EdgeCurrencyWallet
}

/**
 * A swap that pays out to an address rather than one of the user's wallets.
 */
export interface EdgeSwapSendRequest extends EdgeSwapRequestBase {
  toPluginId: string

  /**
   * The destination addresses. The first entry is the caller's preferred
   * payout address. A plugin that can only pay out to a specific address type
   * (such as a Zcash transparent address) picks that entry from the list.
   */
  toAddresses: EdgeAddress[]

  /**
   * Destination memos (e.g. an XRP destination tag) for memo-required payout
   * chains. Swap plugins read them off the synthetic destination wallet's
   * `getMemos` (see `EdgeSyntheticDestinationWallet`).
   */
  toMemos?: EdgeMemo[]
}

/**
 * If the user approves a quote, the plugin performs the transaction
 * and returns this as the result.
 */
export interface EdgeSwapResult {
  readonly orderId?: string
  readonly destinationAddress?: string
  readonly transaction: EdgeTransaction
}

export interface EdgeSwapApproveOptions {
  metadata?: EdgeMetadata
  savedAction?: EdgeTxAction
}

/**
 * If a provider can satisfy a request, what is their price?
 */
export interface EdgeSwapQuote {
  readonly swapInfo: EdgeSwapInfo
  readonly request: EdgeSwapRequest

  readonly isEstimate: boolean

  /**
   * This quote may be partially fulfilled with remaining source funds left
   * in wallet
   */
  readonly canBePartial?: boolean

  /**
   * Maximum amount of time this quote will take to be fulfilled (in seconds)
   */
  readonly maxFulfillmentSeconds?: number

  /** Worst-case receive amount */
  readonly minReceiveAmount?: string

  readonly fromNativeAmount: string
  readonly toNativeAmount: string
  readonly networkFee: EdgeTxAmount & {
    /** @deprecated use tokenId */
    currencyCode: string
  }

  readonly pluginId: string
  readonly expirationDate?: Date

  readonly approve: (opts?: EdgeSwapApproveOptions) => Promise<EdgeSwapResult>
  readonly close: () => Promise<void>
}

export interface EdgeSwapPluginStatus {
  needsActivation?: boolean
}

export interface EdgeSwapPlugin {
  readonly swapInfo: EdgeSwapInfo

  readonly checkSettings?: (userSettings: JsonObject) => EdgeSwapPluginStatus
  readonly fetchSwapQuote: (
    request: EdgeSwapRequest,
    userSettings: JsonObject | undefined,
    opts: { infoPayload: JsonObject; promoCode?: string }
  ) => Promise<EdgeSwapQuote>
}

// ---------------------------------------------------------------------
// account
// ---------------------------------------------------------------------

export interface EdgeAccountOptions {
  /**
   * If the login server returns a ChallengeError,
   * the user needs to visit the challenge URL and answer the question.
   * If the user succeeds, the challengeId will allow them to log in:
   */
  challengeId?: string

  /**
   * The current time, if different from `new Date()`.
   * Useful for unit testing.
   */
  now?: Date

  /** The user's OTP secret. */
  otpKey?: string

  /** A 6-digit OTP derived from the OTP secret. */
  otp?: string

  /** True to start wallets in the paused state. */
  pauseWallets?: boolean
}

/**
 * A pending request to log in from a new device.
 */
export interface EdgePendingVoucher {
  voucherId: string
  activates: Date
  created: Date
  deviceDescription?: string
  ip: string
  ipDescription: string
}

// credentials ---------------------------------------------------------

export interface ChangePinOptions {
  /** Keeps the existing PIN if unspecified */
  pin?: string

  /** Defaults to true if unspecified */
  enableLogin?: boolean

  /**
   * True to configure the pin for the duress account.
   * Default is false.
   */
  forDuressAccount?: boolean
}

export interface ChangeUsernameOptions {
  username: string

  /**
   * Changing the username requires passing the password, if present.
   * If the account has no password, providing this will create one.
   */
  password?: string
}

// currencies ----------------------------------------------------------

export interface EdgeCreateCurrencyWalletOptions {
  enabledTokenIds?: string[]
  fiatCurrencyCode?: string
  name?: string
  walletSettings?: JsonObject

  // Create a private key from some text:
  importText?: string

  // Used to tell the currency plugin what keys to create:
  keyOptions?: JsonObject

  // Used to copy wallet keys between accounts:
  keys?: JsonObject

  // Set if we are sweeping one wallet into another:
  migratedFromWalletId?: string
}

export type EdgeCreateCurrencyWallet = EdgeCreateCurrencyWalletOptions & {
  walletType: string
}

export interface EdgeSplitCurrencyWallet {
  fiatCurrencyCode?: string
  name?: string
  walletType: string
}

export interface EdgeCurrencyConfig {
  readonly watch: Subscriber<EdgeCurrencyConfig>

  readonly currencyInfo: EdgeCurrencyInfo

  // Tokens:
  readonly allTokens: EdgeTokenMap
  readonly builtinTokens: EdgeTokenMap
  readonly customTokens: EdgeTokenMap
  readonly getTokenDetails: (
    filter: EdgeGetTokenDetailsFilter
  ) => Promise<EdgeToken[]>
  readonly getTokenId: (token: EdgeToken) => Promise<string>
  readonly addCustomToken: (token: EdgeToken) => Promise<string>
  readonly changeCustomToken: (
    tokenId: string,
    token: EdgeToken
  ) => Promise<void>
  readonly removeCustomToken: (tokenId: string) => Promise<void>

  // Always-enabled tokens:
  readonly alwaysEnabledTokenIds: string[]
  readonly changeAlwaysEnabledTokenIds: (tokenIds: string[]) => Promise<void>

  // User settings for this plugin:
  readonly userSettings: JsonObject | undefined
  readonly changeUserSettings: (settings: JsonObject) => Promise<void>

  // Utility methods:
  readonly importKey: (
    userInput: string,
    opts?: { keyOptions?: JsonObject }
  ) => Promise<JsonObject>
  readonly parseUri: (
    uri: string,
    currencyCode?: string
  ) => Promise<EdgeParsedUri>
  readonly otherMethods: EdgeOtherMethods
}

// swap ----------------------------------------------------------------

/**
 * Information and settings for a currency swap plugin.
 */
export interface EdgeSwapConfig {
  readonly watch: Subscriber<EdgeSwapConfig>

  readonly enabled: boolean
  readonly needsActivation: boolean
  readonly swapInfo: EdgeSwapInfo
  readonly userSettings: JsonObject | undefined

  readonly changeEnabled: (enabled: boolean) => Promise<void>
  readonly changeUserSettings: (settings: JsonObject) => Promise<void>
}

export interface EdgeSwapRequestOptions {
  preferPluginId?: string
  preferType?: EdgeSwapPluginType
  disabled?: EdgePluginMap<true>
  promoCodes?: EdgePluginMap<string>

  /**
   * Plugins to query even when the user has switched them off in their swap
   * settings. For a feature that is powered by one specific provider rather
   * than by the swap aggregator, the provider toggle is not the user's answer
   * about that feature, so the caller can opt out of it for a single request.
   * `disabled` still wins: an explicitly disabled plugin stays disabled.
   */
  forceEnabled?: EdgePluginMap<true>

  /**
   * If we have some quotes already, how long should we wait
   * for stragglers before we give up? Defaults to 20000ms.
   */
  slowResponseMs?: number

  /**
   * If don't have any quotes yet, how long should we wait
   * before we give up? Defaults to Infinity.
   */
  noResponseMs?: number
}

// edge login ----------------------------------------------------------

export interface EdgeLoginRequest {
  readonly appId: string

  readonly displayName: string
  readonly displayImageDarkUrl?: string
  readonly displayImageLightUrl?: string

  readonly approve: () => Promise<void>
  readonly close: () => Promise<void>
}

export interface EdgeLobby {
  readonly loginRequest: EdgeLoginRequest | undefined
  // walletRequest: EdgeWalletRequest | undefined
}

// storage -------------------------------------------------------------

export interface EdgeDataStore {
  readonly deleteItem: (storeId: string, itemId: string) => Promise<void>
  readonly deleteStore: (storeId: string) => Promise<void>

  readonly listItemIds: (storeId: string) => Promise<string[]>
  readonly listStoreIds: () => Promise<string[]>

  readonly getItem: (storeId: string, itemId: string) => Promise<string>
  readonly setItem: (
    storeId: string,
    itemId: string,
    value: string
  ) => Promise<void>
}

// account -------------------------------------------------------------

export interface EdgeAccountEvents {
  close: void
}

export interface EdgeAccount {
  readonly on: Subscriber<EdgeAccountEvents>
  readonly watch: Subscriber<EdgeAccount>

  // Data store:
  readonly id: string
  readonly type: string
  readonly disklet: Disklet
  readonly localDisklet: Disklet
  readonly sync: () => Promise<void>

  // Basic login information:
  readonly appId: string
  readonly created: Date | undefined // Not always known
  readonly lastLogin: Date
  readonly loggedIn: boolean
  readonly recoveryKey: string | undefined // base58, for email backup
  readonly rootLoginId: string // base58
  readonly username: string | undefined

  // Duress mode:
  readonly canDuressLogin: boolean
  readonly isDuressAccount: boolean

  /** Gets the base58 decryption key for biometric login */
  readonly getLoginKey: () => Promise<string> // base58

  // Special-purpose API's:
  readonly currencyConfig: EdgePluginMap<EdgeCurrencyConfig>
  readonly swapConfig: EdgePluginMap<EdgeSwapConfig>
  readonly dataStore: EdgeDataStore

  /** Transactions across every wallet in this account. */
  readonly transactions: EdgeTransactionStore

  // What login method was used?
  readonly edgeLogin: boolean
  readonly keyLogin: boolean
  readonly newAccount: boolean
  readonly passwordLogin: boolean
  readonly pinLogin: boolean
  readonly recoveryLogin: boolean

  // Change or create credentials:
  readonly changePassword: (password: string) => Promise<void>
  readonly changePin: (opts: ChangePinOptions) => Promise<string>
  readonly changeRecovery: (
    questions: string[],
    answers: string[]
  ) => Promise<string>
  readonly changeUsername: (opts: ChangeUsernameOptions) => Promise<void>

  // Verify existing credentials:
  readonly checkPassword: (password: string) => Promise<boolean>
  readonly checkPin: (
    pin: string,
    opts?: { forDuressAccount?: boolean }
  ) => Promise<boolean>
  readonly getPin: () => Promise<string | undefined>

  // Remove credentials:
  readonly deletePassword: () => Promise<void>
  readonly deletePin: () => Promise<void>
  readonly deleteRecovery: () => Promise<void>

  // OTP:
  readonly otpKey: string | undefined // OTP is enabled if this exists
  readonly otpResetDate: Date | undefined // A reset is requested if this exists
  readonly cancelOtpReset: () => Promise<void>
  readonly disableOtp: () => Promise<void>
  readonly enableOtp: (timeout?: number) => Promise<void>
  readonly repairOtp: (otpKey: string) => Promise<void>

  // 2fa bypass voucher approval / rejection:
  readonly pendingVouchers: EdgePendingVoucher[]
  readonly approveVoucher: (voucherId: string) => Promise<void>
  readonly rejectVoucher: (voucherId: string) => Promise<void>

  // Edge login approval:
  readonly fetchLobby: (lobbyId: string) => Promise<EdgeLobby>

  // Login management:
  readonly deleteRemoteAccount: () => Promise<void>
  readonly logout: () => Promise<void>

  // Master wallet list:
  readonly allKeys: EdgeWalletInfoFull[]
  readonly changeWalletStates: (walletStates: EdgeWalletStates) => Promise<void>
  readonly createWallet: (type: string, keys?: JsonObject) => Promise<string>
  readonly getFirstWalletInfo: (type: string) => EdgeWalletInfoFull | undefined
  readonly getWalletInfo: (id: string) => EdgeWalletInfoFull | undefined
  readonly listWalletIds: () => string[]
  readonly listSplittableWalletTypes: (walletId: string) => Promise<string[]>

  // Key access:
  readonly getDisplayPrivateKey: (walletId: string) => Promise<string>
  readonly getDisplayPublicKey: (walletId: string) => Promise<string>
  readonly getRawPrivateKey: (walletId: string) => Promise<JsonObject>
  readonly getRawPublicKey: (walletId: string) => Promise<JsonObject>

  // Currency wallets:
  readonly activeWalletIds: string[]
  readonly archivedWalletIds: string[]
  readonly hiddenWalletIds: string[]
  readonly currencyWallets: { [walletId: string]: EdgeCurrencyWallet }
  readonly currencyWalletErrors: { [walletId: string]: Error }
  readonly createCurrencyWallet: (
    walletType: string,
    opts?: EdgeCreateCurrencyWalletOptions
  ) => Promise<EdgeCurrencyWallet>
  readonly createCurrencyWallets: (
    createWallets: EdgeCreateCurrencyWallet[]
  ) => Promise<Array<EdgeResult<EdgeCurrencyWallet>>>
  readonly waitForCurrencyWallet: (
    walletId: string
  ) => Promise<EdgeCurrencyWallet>
  readonly waitForAllWallets: () => Promise<void>
  readonly makeMemoryWallet: (
    walletType: string,
    opts?: EdgeCreateCurrencyWalletOptions
  ) => Promise<EdgeMemoryWallet>

  // Token & wallet activation:
  readonly getActivationAssets: (
    options: EdgeGetActivationAssetsOptions
  ) => Promise<EdgeGetActivationAssetsResults>
  readonly activateWallet: (
    options: EdgeActivationOptions
  ) => Promise<EdgeActivationQuote>

  // Swapping:
  readonly fetchSwapQuote: (
    request: EdgeSwapRequest | EdgeSwapSendRequest,
    opts?: EdgeSwapRequestOptions
  ) => Promise<EdgeSwapQuote>
  readonly fetchSwapQuotes: (
    request: EdgeSwapRequest | EdgeSwapSendRequest,
    opts?: EdgeSwapRequestOptions
  ) => Promise<EdgeSwapQuote[]>

  /** @deprecated Use `EdgeCurrencyWallet.split` instead */
  readonly splitWalletInfo: (
    walletId: string,
    newWalletType: string
  ) => Promise<string>
}

// ---------------------------------------------------------------------
// context types
// ---------------------------------------------------------------------

export type EdgeCorePlugin = EdgeCurrencyPlugin | EdgeSwapPlugin

export type EdgeCorePluginFactory = (
  env: EdgeCorePluginOptions
) => EdgeCorePlugin

export type EdgeCorePlugins = EdgePluginMap<
  EdgeCorePlugin | EdgeCorePluginFactory
>

export type EdgeCorePluginsInit = EdgePluginMap<boolean | JsonObject>

export interface EdgeContextOptions {
  apiKey?: string
  apiSecret?: Uint8Array
  appId: string

  /**
   * Delegates API request signing, so the HMAC secret can live outside JS.
   * Takes precedence over `apiKey` / `apiSecret` when present.
   */
  apiSigner?: EdgeApiSigner

  /** The application version (e.g., "1.0.0") */
  appVersion?: string

  /** The operating system type (e.g., "ios", "android") */
  osType?: string

  /** The OS version (e.g., "17.0", "14") */
  osVersion?: string

  /**
   * Switches to a different login server, such as for testing.
   * Do not include `/api` in the path.
   */
  loginServer?: string | string[]

  changeServer?: string | string[]
  infoServer?: string | string[]

  /** Where fiat rates come from. Defaults to Edge's own. */
  ratesServer?: string
  syncServer?: string | string[]
  hideKeys?: boolean

  // Intercepts crash reports:
  crashReporter?: EdgeCrashReporter

  // A string to describe this phone or app:
  deviceDescription?: string

  // Intercepts all console logging:
  onLog?: EdgeOnLog
  logSettings?: Partial<EdgeLogSettings>

  path?: string // Only used on node.js
  plugins?: EdgeCorePluginsInit

  /** True to load Airbitz user files from disk */
  airbitzSupport?: boolean

  /**
   * True to skip updating the `EdgeCurrencyWallet.blockHeight` property.
   * This may improve performance by reducing bridge traffic,
   * but there will be no way to query the overall chain height.
   * The core will continue updating individual transactions
   * as their confirmation status changes.
   */
  skipBlockHeight?: boolean

  /**
   * True to stop using the account database stored on this device.
   *
   * Each login gets an empty database that is deleted at logout, so wallets
   * load their history from the network every time. The stored file is left
   * alone, and is used again once this is off. This is the switch to reach
   * for if the stored database ever causes trouble in the field.
   */
  temporaryDatabase?: boolean

  /** @deprecated Use `loginServer` instead. */
  authServer?: string
}

// parameters ----------------------------------------------------------

export interface EdgeCreateAccountOptions {
  username?: string
  password?: string
  pin?: string
}

export interface EdgeLoginMessage {
  loginId: string // base64
  otpResetPending: boolean
  pendingVouchers: EdgePendingVoucher[]
  recovery2Corrupt: boolean
  username?: string
}

export interface EdgePasswordRules {
  secondsToCrack: number
  tooShort: boolean
  noNumber: boolean
  noLowerCase: boolean
  noUpperCase: boolean
  passed: boolean
}

/**
 * A barcode login request.
 *
 * The process begins by showing the user a QR code with the request id,
 * in the format `edge://edge/${id}`.
 *
 * Once the user sends their response, the state will move from "pending"
 * to "started" and the "username" property will hold the received username.
 *
 * Once the login finishes, the state will move from "started" to "done",
 * and the "account" property will hold the new account object.
 *
 * Otherwise, if something goes wrong, the state will move from "started"
 * to "error", and the "error" property will hold the error.
 *
 * Calling "cancelRequest" stops the process and sets the state to "closed".
 * This method is only callable in the "pending" and "started" states.
 *
 * Use the `watch('state', callback)` method to subscribe to state changes.
 */
export interface EdgePendingEdgeLogin {
  readonly watch: Subscriber<EdgePendingEdgeLogin>
  readonly id: string

  readonly state: 'pending' | 'started' | 'done' | 'error' | 'closed'
  readonly username?: string // Set in the "started" state
  readonly account?: EdgeAccount // Set in the "done" state
  readonly error?: unknown // Set in the "error" state

  readonly cancelRequest: () => Promise<void>
}

export interface EdgeUserInfo {
  keyLoginEnabled: boolean
  lastLogin?: Date
  loginId: string // base58
  pinLoginEnabled: boolean
  recovery2Key?: string // base58
  username?: string
  voucherId?: string
}

// context -------------------------------------------------------------

export interface EdgeContextEvents {
  close: void
  error: any // Will change to `unknown`
}

export interface EdgeContext {
  readonly on: Subscriber<EdgeContextEvents>
  readonly watch: Subscriber<EdgeContext>
  readonly close: () => Promise<void>

  readonly appId: string
  readonly clientId: string // Unique base58 ID for each app installation

  // Local user management:
  localUsers: EdgeUserInfo[]
  readonly forgetAccount: (rootLoginId: string) => Promise<void>

  // Account creation:
  /** Preemptively requests a CAPTCHA for account creation. */
  readonly fetchChallenge: () => Promise<{
    challengeId: string
    /** If this is missing, the challenge is already solved. */
    challengeUri?: string
  }>
  readonly fixUsername: (username: string) => string
  readonly usernameAvailable: (
    username: string,
    opts?: { challengeId?: string }
  ) => Promise<boolean>
  readonly createAccount: (
    opts: EdgeCreateAccountOptions & EdgeAccountOptions
  ) => Promise<EdgeAccount>

  // Barcode login:
  readonly requestEdgeLogin: (
    opts?: EdgeAccountOptions
  ) => Promise<EdgePendingEdgeLogin>

  // Fingerprint login:
  readonly loginWithKey: (
    usernameOrLoginId: string,
    loginKey: string,
    opts?: EdgeAccountOptions & { useLoginId?: boolean }
  ) => Promise<EdgeAccount>

  // Password login:
  readonly checkPasswordRules: (password: string) => EdgePasswordRules
  readonly loginWithPassword: (
    username: string,
    password: string,
    opts?: EdgeAccountOptions
  ) => Promise<EdgeAccount>

  // PIN login:
  readonly loginWithPIN: (
    usernameOrLoginId: string,
    pin: string,
    opts?: EdgeAccountOptions & { useLoginId?: boolean }
  ) => Promise<EdgeAccount>

  // Recovery2 login:
  readonly loginWithRecovery2: (
    recovery2Key: string,
    username: string,
    answers: string[],
    opts?: EdgeAccountOptions
  ) => Promise<EdgeAccount>
  readonly fetchRecovery2Questions: (
    recovery2Key: string,
    username: string
  ) => Promise<string[]>

  // OTP stuff:
  readonly requestOtpReset: (
    username: string,
    otpResetToken: string
  ) => Promise<Date>
  readonly fetchLoginMessages: () => Promise<EdgeLoginMessage[]>

  // Background mode:
  readonly paused: boolean
  readonly changePaused: (
    paused: boolean,
    opts?: { secondsDelay?: number }
  ) => Promise<void>

  // Logging options:
  readonly logSettings: EdgeLogSettings
  readonly changeLogSettings: (
    settings: Partial<EdgeLogSettings>
  ) => Promise<void>

  /**
   * Supplies the latest device attestation token for login-server requests.
   * Pass `undefined` or `''` to clear the header. Only subsequent login-server
   * requests pick up the new value.
   */
  readonly setAttestationToken: (token: string | undefined) => Promise<void>
}

// ---------------------------------------------------------------------
// fake mode
// ---------------------------------------------------------------------

export interface EdgeFakeWorldOptions {
  crashReporter?: EdgeCrashReporter
  onLog?: EdgeOnLog
}

export interface EdgeFakeContextOptions {
  // EdgeContextOptions:
  airbitzSupport?: boolean
  apiKey?: string
  apiSecret?: Uint8Array
  apiSigner?: EdgeApiSigner
  appId: string
  deviceDescription?: string
  hideKeys?: boolean
  logSettings?: Partial<EdgeLogSettings>
  plugins?: EdgeCorePluginsInit

  /**
   * Which fake device this context runs on.
   *
   * Contexts naming the same device share its disk and its databases, the
   * way two runs of the app on one phone do. A context with no device name
   * is a device of its own.
   */
  device?: string

  /**
   * What the fake device's SQL binding does: the default `'memory'` stores
   * in memory, `'none'` has no binding at all, and `'failing'` refuses every
   * open. Acts only where the world was made with a SQL driver constructor.
   */
  sqlDriver?: 'memory' | 'none' | 'failing'

  temporaryDatabase?: boolean

  // Allows core plugins to access the real network except for login, info,
  // and sync servers, which remain emulated:
  allowNetworkAccess?: boolean

  // Fake device options:
  cleanDevice?: boolean

  /** Extra files to be saved on the fake device. */
  extraFiles?: { [path: string]: string }
}

/**
 * A block of JSON data that can be used to save & restore a user
 * on the fake unit-testing server.
 */
export interface EdgeFakeUser {
  username?: string
  lastLogin?: Date
  loginId: string // base64
  loginKey: string // base64
  repos: {
    [syncKey: string]: unknown // Cleaned with asEdgeRepoDump
  }
  server: unknown // Cleaned with asEdgeLoginDump
}

export interface EdgeFakeWorld {
  readonly close: () => Promise<void>

  readonly makeEdgeContext: (
    opts: EdgeFakeContextOptions
  ) => Promise<EdgeContext>

  readonly goOffline: (offline?: boolean) => Promise<void>
  readonly dumpFakeUser: (account: EdgeAccount) => Promise<EdgeFakeUser>
}

// ---------------------------------------------------------------------
// deprecated types
// ---------------------------------------------------------------------

/** @deprecated use EdgeTxAmount instead */
export interface EdgeNetworkFee {
  readonly currencyCode: string
  readonly nativeAmount: string
}

/** @deprecated use EdgeTxAmount instead */
export interface EdgeNetworkFee2 {
  readonly nativeAmount: string
  readonly currencyPluginId: string
  readonly tokenId: EdgeTokenId
}
