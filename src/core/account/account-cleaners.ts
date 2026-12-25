import {
  asArray,
  asBoolean,
  asDate,
  asEither,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  Cleaner
} from 'cleaners'

import { asBase16 } from '../../types/server-cleaners'
import {
  EdgeDenomination,
  EdgePluginMap,
  EdgeStakingStatus,
  EdgeToken,
  EdgeTokenMap,
  EdgeWalletState,
  EdgeWalletStates
} from '../../types/types'
import { asJsonObject } from '../../util/file-helpers'
import { asIntegerString } from '../currency/wallet/currency-wallet-cleaners'
import { SwapSettings } from './account-types'

// ---------------------------------------------------------------------
// building-block types
// ---------------------------------------------------------------------

const asEdgeDenomination = asObject<EdgeDenomination>({
  multiplier: asString,
  name: asString,
  symbol: asOptional(asString)
})

const asEdgeToken = asObject<EdgeToken>({
  currencyCode: asString,
  denominations: asArray(asEdgeDenomination),
  displayName: asString,
  networkLocation: asOptional(asJsonObject)
})

const asSwapSettings = asObject<SwapSettings>({
  enabled: asOptional(asBoolean, true)
}).withRest

// ---------------------------------------------------------------------
// file types
// ---------------------------------------------------------------------

/**
 * An Airbitz Bitcoin wallet, which includes the private key & state.
 */
export const asLegacyWalletFile = asObject({
  SortIndex: asOptional(asNumber, 0),
  Archived: asOptional(asBoolean, false),
  BitcoinSeed: asBase16,
  MK: asBase16,
  SyncKey: asBase16
}).withRest

/**
 * An Edge wallet state file. The keys are stored in the login server.
 */
export const asWalletStateFile = asObject({
  id: asString,
  archived: asOptional(asBoolean),
  deleted: asOptional(asBoolean),
  hidden: asOptional(asBoolean),
  migratedFromWalletId: asOptional(asString),
  sortIndex: asOptional(asNumber)
})

/**
 * Stores settings for currency and swap plugins.
 */
export const asPluginSettingsFile = asObject({
  // Currency plugins:
  userSettings: asOptional(asObject(asJsonObject), () => ({})),

  // Swap plugins:
  swapSettings: asOptional(asObject(asSwapSettings), () => ({}))
}).withRest

/**
 * The settings file managed by the GUI.
 */
export const asGuiSettingsFile = asObject({
  customTokens: asArray(
    asObject({
      contractAddress: asString,
      currencyCode: asString,
      currencyName: asString,
      denomination: asString,
      denominations: asArray(asEdgeDenomination),
      isVisible: asOptional(asBoolean, true),
      multiplier: asString,
      walletType: asOptional(asString, 'wallet:ethereum')
    })
  )
})

export const asCustomTokensFile = asObject({
  customTokens: asObject(asObject(asEdgeToken))
})

/**
 * Cached account boot state, sealed in the account's local folder
 * under the account cache key (see `makeAccountCacheDisklet`).
 * This is what the deferred account file loads would produce,
 * so wallet pixies can start before the account repo syncs.
 * Values are last-known and explicitly allowed to be stale;
 * the authoritative loads overwrite them within seconds.
 * Never contains spending keys: wallet private keys stay in the
 * encrypted login stash, which is already in memory at login. Each
 * wallet entry holds that wallet's public info, which for some chains
 * includes viewing keys (the Monero private view key, the Zcash and
 * Pirate Chain viewing keys).
 * Plugin settings are deliberately excluded: unlike wallet states
 * and token definitions, they can hold credentials (custom node
 * auth, API keys), which must never leave the encrypted repo.
 */
export interface AccountCacheFile {
  version: 2
  customTokens: EdgePluginMap<EdgeTokenMap>
  /**
   * True when the account has legacy Airbitz-repo wallets. Their
   * wallet infos cannot be cached (they contain private keys), so
   * such accounts boot cold rather than briefly hiding wallets.
   */
  legacyWallets: boolean
  walletStates: EdgeWalletStates
  /**
   * Each plugin's `otherMethods` names, so `CurrencyConfig` can
   * expose delegating stubs even if the plugin has not loaded yet.
   */
  configOtherMethodNames: EdgePluginMap<string[]>

  /**
   * Every wallet's cached boot state, keyed by wallet id, so a warm
   * boot reads one file for the whole account. A wallet with no entry
   * boots cold and derives its public keys.
   */
  wallets: { [walletId: string]: AccountCacheWallet }

  /**
   * True once the plain-file pass (`deletePlainCacheFiles`) has
   * completed for this account on this device. It lives inside the
   * seal, so a later login skips the pass unless the account folder
   * lists a plain slot again.
   */
  plainFilesDeleted: boolean

  /**
   * Increases on every write. Two slots hold alternating generations,
   * so the reader can take the newest one that still decrypts and
   * parses; see `loadAccountCache`.
   */
  sequence: number
}

/**
 * One wallet's cached boot state inside the account cache file:
 * its public keys plus the UI state the wallet list shows before
 * the engine exists.
 */
export interface AccountCacheWallet {
  walletInfo: { id: string; keys: object; type: string }
  name: string | null
  fiatCurrencyCode: string
  enabledTokenIds: string[]

  /** Integer strings. The `null` tokenId is spelled '' here. */
  balances: { [tokenId: string]: string }

  /** Per tokenId, without balances (`null` tokenId spelled ''). */
  addresses: {
    [tokenIdKey: string]: Array<{ addressType: string; publicAddress: string }>
  }

  otherMethodNames: string[]

  /**
   * Last-known locked-stake rows. Cached for the same reason balances
   * are: the GUI subtracts locked stake from the balance to show what
   * is spendable, so serving a cached balance with an empty stake
   * reports more available than the wallet has until the engine loads.
   */
  stakingStatus?: EdgeStakingStatus
}

const asEdgeWalletState = asObject<EdgeWalletState>({
  archived: asOptional(asBoolean),
  deleted: asOptional(asBoolean),
  hidden: asOptional(asBoolean),
  migratedFromWalletId: asOptional(asString),
  sortIndex: asOptional(asNumber)
})

const asCachedAddress = asObject({
  addressType: asString,
  publicAddress: asString
})

const asCachedStakingStatus = asObject<EdgeStakingStatus>({
  stakedAmounts: asArray(
    asObject({
      nativeAmount: asString,
      unlockDate: asOptional(asDate),
      otherParams: asOptional(asJsonObject)
    })
  )
})

const asAccountCacheWallet = asObject<AccountCacheWallet>({
  walletInfo: asObject({
    id: asString,
    keys: asJsonObject,
    type: asString
  }),
  name: asEither(asString, asNull),
  fiatCurrencyCode: asString,
  enabledTokenIds: asArray(asString),
  balances: asObject(asIntegerString),
  addresses: asObject(asArray(asCachedAddress)),
  otherMethodNames: asArray(asString),
  stakingStatus: asOptional(asCachedStakingStatus)
})

export const asAccountCacheFile: Cleaner<AccountCacheFile> = asObject({
  version: asValue(2),
  sequence: asNumber,
  customTokens: asObject(asObject(asEdgeToken)),
  legacyWallets: asOptional(asBoolean, false),
  walletStates: asObject(asEdgeWalletState),
  configOtherMethodNames: asOptional(asObject(asArray(asString)), () => ({})),
  wallets: asObject(asAccountCacheWallet),
  plainFilesDeleted: asOptional(asBoolean, false)
})
