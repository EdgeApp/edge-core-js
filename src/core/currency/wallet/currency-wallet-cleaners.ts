import {
  asArray,
  asBoolean,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  Cleaner
} from 'cleaners'

import {
  EdgeAssetAction,
  EdgeAssetActionType,
  EdgeAssetAmount,
  EdgeFiatAmount,
  EdgeMaxSpendAddendum,
  EdgeMetadata,
  EdgeSubscribedAddress,
  EdgeSwapInfo,
  EdgeTokenId,
  EdgeTxAction,
  EdgeTxActionFiat,
  EdgeTxActionGiftCard,
  EdgeTxActionStake,
  EdgeTxActionSwap,
  EdgeTxActionSwapSend,
  EdgeTxActionTokenApproval,
  EdgeTxSwap
} from '../../../types/types'
import { asMap, asTokenIdMap } from '../../../util/asMap'
import { asJsonObject } from '../../../util/file-helpers'
import { asEdgeMetadata } from './metadata'

/**
 * The part of a max-spend addendum that gets saved with the transaction.
 * The follow-up is a one-time instruction for the app, so it stays out.
 */
export type TransactionMaxSpend = Omit<EdgeMaxSpendAddendum, 'followUp'>

export interface TransactionAsset {
  assetAction?: EdgeAssetAction
  /** Describes this asset only, so a token max says nothing about the fee. */
  maxSpend?: TransactionMaxSpend
  metadata: EdgeMetadata
  nativeAmount?: string
  providerFeeSent?: string
}

/**
 * The on-disk transaction format.
 */
export interface TransactionFile {
  txid: string
  internal: boolean
  creationDate: number
  currencies: Map<string, TransactionAsset>
  tokens: Map<EdgeTokenId, TransactionAsset>

  deviceDescription?: string
  feeRateRequested?: 'high' | 'standard' | 'low' | object
  feeRateUsed?: object
  payees?: Array<{
    address: string
    amount: string
    currency: string
    tag?: string
  }>
  savedAction?: EdgeTxAction
  secret?: string
  swap?: EdgeTxSwap
}

/**
 * The Airbitz on-disk transaction format.
 */
export interface LegacyTransactionFile {
  airbitzFeeWanted: number
  meta: {
    amountFeeAirBitzSatoshi: number
    balance: number
    fee: number

    // Metadata:
    amountCurrency: number
    bizId: number
    category: string
    name: string
    notes: string

    // Obsolete/moved fields:
    attributes: number
    amountSatoshi: number
    amountFeeMinersSatoshi: number
    airbitzFee: number
  }
  ntxid: string
  state: {
    creationDate: number
    internal: boolean
    malleableTxId: string
  }
}

/**
 * The Airbitz on-disk address format.
 */
interface LegacyAddressFile {
  seq: number // index
  address: string
  state: {
    recycleable: boolean
    creationDate: number
  }
  meta: {
    amountSatoshi: number // requestAmount
    // TODO: Normal EdgeMetadata
  }
}

/**
 * An on-disk cache to quickly map Airbitz filenames to their dates.
 */
interface LegacyMapFile {
  [fileName: string]: { timestamp: number; txidHash: string }
}

// ---------------------------------------------------------------------
// building-block cleaners
// ---------------------------------------------------------------------

export const asEdgeTokenId = asEither(asString, asNull)

const asFeeRate: Cleaner<'high' | 'standard' | 'low'> = asValue(
  'high',
  'standard',
  'low'
)

export const asEdgeTxSwap = asObject<EdgeTxSwap>({
  orderId: asOptional(asString),
  orderUri: asOptional(asString),
  isEstimate: asBoolean,

  // The EdgeSwapInfo from the swap plugin:
  plugin: asObject({
    pluginId: asString,
    displayName: asString,
    supportEmail: asOptional(asString)
  }),

  // Address information:
  payoutAddress: asString,
  payoutCurrencyCode: asString,
  payoutTokenId: asOptional(asEdgeTokenId),
  payoutNativeAmount: asString,
  payoutWalletId: asString,
  refundAddress: asOptional(asString)
})

export function asIntegerString(raw: unknown): string {
  const clean = asString(raw)
  if (!/^\d+$/.test(clean)) {
    throw new Error('Expected an integer string')
  }
  return clean
}

// ---------------------------------------------------------------------
// file cleaners
// ---------------------------------------------------------------------

export const asEdgeAssetAmount = asObject<EdgeAssetAmount>({
  pluginId: asString,
  tokenId: asEdgeTokenId,
  nativeAmount: asOptional(asIntegerString)
})
export const asEdgeFiatAmount = asObject<EdgeFiatAmount>({
  // core-js style fiat code including 'iso:'
  fiatCurrencyCode: asString,
  fiatAmount: asString
})

export const asEdgeSwapInfo = asObject<EdgeSwapInfo>({
  pluginId: asString,
  displayName: asString,
  isDex: asOptional(asBoolean),
  orderUri: asOptional(asString), // The orderId would be appended to this
  supportEmail: asString
})

export const asEdgeTxActionSwap = asObject<EdgeTxActionSwap>({
  actionType: asValue('swap'),
  swapInfo: asEdgeSwapInfo,
  orderId: asOptional(asString),
  orderUri: asOptional(asString),
  isEstimate: asOptional(asBoolean),
  canBePartial: asOptional(asBoolean),
  fromAsset: asEdgeAssetAmount,
  toAsset: asEdgeAssetAmount,
  payoutWalletId: asString,
  payoutAddress: asString,
  refundAddress: asOptional(asString),
  privacy: asOptional(asBoolean)
})

export const asEdgeTxActionSwapSend = asObject<EdgeTxActionSwapSend>({
  actionType: asValue('swapSend'),
  swapInfo: asEdgeSwapInfo,
  orderId: asOptional(asString),
  orderUri: asOptional(asString),
  isEstimate: asBoolean,
  fromAsset: asEdgeAssetAmount,
  toAsset: asEdgeAssetAmount,
  payoutAddress: asString,
  refundAddress: asOptional(asString),
  privacy: asBoolean
})

export const asEdgeTxActionStake = asObject<EdgeTxActionStake>({
  actionType: asValue('stake'),
  pluginId: asString,
  stakeAssets: asArray(asEdgeAssetAmount)
})

export const asEdgeTxActionFiat = asObject<EdgeTxActionFiat>({
  actionType: asValue('fiat'),

  orderId: asString,
  orderUri: asOptional(asString),
  isEstimate: asBoolean,

  fiatPlugin: asObject({
    providerId: asString,
    providerDisplayName: asString,
    supportEmail: asOptional(asString)
  }),

  payinAddress: asOptional(asString),
  payoutAddress: asOptional(asString),
  fiatAsset: asEdgeFiatAmount,
  cryptoAsset: asEdgeAssetAmount
})

export const asEdgeTxActionTokenApproval = asObject<EdgeTxActionTokenApproval>({
  actionType: asValue('tokenApproval'),
  tokenApproved: asEdgeAssetAmount,
  tokenContractAddress: asString,
  contractAddress: asString
})

export const asEdgeTxActionGiftCard = asObject<EdgeTxActionGiftCard>({
  actionType: asValue('giftCard'),
  orderId: asString,
  orderUri: asOptional(asString),
  productId: asOptional(asString),
  quoteId: asOptional(asString),

  provider: asObject({
    providerId: asString,
    displayName: asString,
    supportEmail: asOptional(asString)
  }),

  card: asObject({
    name: asString,
    imageUrl: asOptional(asString),
    fiatAmount: asString,
    fiatCurrencyCode: asString
  }),

  redemption: asOptional(
    asObject({
      code: asOptional(asString),
      url: asOptional(asString)
    })
  )
})

export const asEdgeTxAction: Cleaner<EdgeTxAction> = asEither(
  asEdgeTxActionSwap,
  asEdgeTxActionSwapSend,
  asEdgeTxActionStake,
  asEdgeTxActionFiat,
  asEdgeTxActionTokenApproval,
  asEdgeTxActionGiftCard
)

export const asEdgeAssetActionType: Cleaner<EdgeAssetActionType> = asValue(
  'claim',
  'claimOrder',
  'stake',
  'stakeNetworkFee',
  'stakeOrder',
  'unstake',
  'unstakeNetworkFee',
  'unstakeOrder',
  'swap',
  'swapNetworkFee',
  'swapOrderPost',
  'swapOrderFill',
  'swapOrderCancel',
  'buy',
  'sell',
  'sellNetworkFee',
  'tokenApproval',
  'transfer',
  'transferNetworkFee',
  'giftCard'
)

export const asEdgeAssetAction = asObject({
  assetActionType: asEdgeAssetActionType
})

/**
 * Old core versions used currency codes instead of tokenId's.
 */
export const asLegacyTokensFile = asArray<string>(asString)

/**
 * Stores enabled tokenId's on disk.
 */
export const asTokensFile = asObject({
  // All the tokens that the engine should check.
  // This includes both manually-enabled tokens and auto-enabled tokens:
  enabledTokenIds: asArray(asString),

  // These tokenId's have been detected on-chain at least once.
  // The user can still remove them from the enabled tokens list.
  detectedTokenIds: asArray(asString)
})

export const asWalletSettingsFile = asObject({
  walletSettings: asOptional(asJsonObject, () => ({}))
})

const asTransactionMaxSpend = asObject<TransactionMaxSpend>({
  isFullAmount: asBoolean,
  additionalNativeAmount: asOptional(asString),
  additionalCost: asOptional(asString)
})

const asTransactionAsset = asObject<TransactionAsset>({
  assetAction: asOptional(asEdgeAssetAction),
  maxSpend: asOptional(asTransactionMaxSpend),
  metadata: asEdgeMetadata,
  nativeAmount: asOptional(asString),
  providerFeeSent: asOptional(asString)
})

export const asTransactionFile = asObject<TransactionFile>({
  txid: asString,
  internal: asBoolean,
  creationDate: asNumber,
  currencies: asMap(asTransactionAsset),
  tokens: asOptional(asTokenIdMap(asTransactionAsset), () => new Map()),
  deviceDescription: asOptional(asString),
  feeRateRequested: asOptional(asEither(asFeeRate, asJsonObject)),
  feeRateUsed: asOptional(asJsonObject),
  payees: asOptional(
    asArray(
      asObject({
        address: asString,
        amount: asString,
        currency: asString,
        tag: asOptional(asString)
      })
    )
  ),
  savedAction: asOptional(asEdgeTxAction),
  secret: asOptional(asString),
  swap: asOptional(asEdgeTxSwap)
})

export const asLegacyTransactionFile = asObject({
  airbitzFeeWanted: asNumber,
  meta: asObject({
    amountFeeAirBitzSatoshi: asNumber,
    balance: asNumber,
    fee: asNumber,

    // Metadata:
    amountCurrency: asNumber,
    bizId: asNumber,
    category: asString,
    name: asString,
    notes: asString,

    // Obsolete/moved fields:
    attributes: asNumber,
    amountSatoshi: asNumber,
    amountFeeMinersSatoshi: asNumber,
    airbitzFee: asNumber
  }),
  ntxid: asString,
  state: asObject({
    creationDate: asNumber,
    internal: asBoolean,
    malleableTxId: asString
  })
})

export const asLegacyAddressFile = asObject<LegacyAddressFile>({
  seq: asNumber, // index
  address: asString,
  state: asObject({
    recycleable: asOptional(asBoolean, true),
    creationDate: asOptional(asNumber, 0)
  }),
  meta: asObject({
    amountSatoshi: asOptional(asNumber, 0) // requestAmount
    // TODO: Normal EdgeMetadata
  }).withRest
})

export const asLegacyMapFile: Cleaner<LegacyMapFile> = asObject(
  asObject({
    timestamp: asNumber,
    txidHash: asString
  })
)

/**
 * Public keys cached in the wallet's local storage.
 */
export const asPublicKeyFile = asObject({
  walletInfo: asObject({
    id: asString,
    keys: asJsonObject,
    type: asString
  })
})

/**
 * Cached wallet UI state, stored in the wallet's local storage.
 * This is everything the GUI needs to render a wallet in the wallet list
 * before its engine exists. Balances are last-known values,
 * and are explicitly allowed to be stale.
 */
export interface WalletCacheFile {
  version: 2
  name: string | null
  fiatCurrencyCode: string
  enabledTokenIds: string[]

  /** Integer strings. The `null` tokenId is spelled '' here. */
  balances: { [tokenId: string]: string }

  /**
   * The engine's last answer per tokenId to the default address
   * query, without balances (the `null` tokenId is spelled '' here).
   * Served pre-engine, before the engine confirms it.
   */
  addresses: {
    [tokenIdKey: string]: Array<{ addressType: string; publicAddress: string }>
  }

  /**
   * The names of the engine's `otherMethods`, so the next login can
   * expose a delegating stub per method before the engine exists.
   */
  otherMethodNames: string[]
}

const asCachedAddress = asObject({
  addressType: asString,
  publicAddress: asString
})

export const asWalletCacheFile: Cleaner<WalletCacheFile> = asObject({
  version: asValue(2),
  name: asEither(asString, asNull),
  fiatCurrencyCode: asString,
  enabledTokenIds: asArray(asString),
  balances: asObject(asIntegerString),
  addresses: asObject(asArray(asCachedAddress)),
  otherMethodNames: asOptional(asArray(asString), () => [])
})

const asWalletCacheFileV1 = asObject({
  version: asValue(1),
  name: asEither(asString, asNull),
  fiatCurrencyCode: asString,
  enabledTokenIds: asArray(asString),
  balances: asObject(asIntegerString)
})

/**
 * Read-side cleaner: upgrades an old file instead of falling through
 * to a cold boot; the fields it lacks simply have nothing cached yet.
 * Writes always use the current `asWalletCacheFile` schema.
 */
export const asStoredWalletCacheFile: Cleaner<WalletCacheFile> = raw => {
  try {
    return asWalletCacheFile(raw)
  } catch (error: unknown) {
    const clean = asWalletCacheFileV1(raw)
    return { ...clean, version: 2, addresses: {}, otherMethodNames: [] }
  }
}

/**
 * The wallet's local storage file for the last seen "checkpoint". The core
 * does not know the contents of the checkpoint, so it just as an arbitrary
 * string.
 */
export const asSeenCheckpointFile = asObject({
  checkpoint: asOptional(asString),
  subscribedAddresses: asOptional(
    asArray<EdgeSubscribedAddress>(
      asObject({
        address: asString,
        checkpoint: asOptional(asString)
      })
    ),
    () => []
  )
})

export const asWalletFiatFile = asObject({
  fiat: asOptional(asString),
  num: asOptional(asNumber)
})

export const asWalletNameFile = asObject({
  walletName: asEither(asString, asNull)
})
