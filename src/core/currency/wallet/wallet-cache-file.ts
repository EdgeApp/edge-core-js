import {
  EdgeAddress,
  EdgeBalanceMap,
  EdgeStakingStatus,
  EdgeWalletInfo
} from '../../../types/types'

/**
 * One wallet's boot state, ready to seed Redux: built from the
 * wallet's entry in the account cache file, with balances converted
 * to an `EdgeBalanceMap`.
 */
export interface WalletCacheSeed {
  addresses: { [tokenIdKey: string]: EdgeAddress[] }
  balanceMap: EdgeBalanceMap
  enabledTokenIds: string[]
  fiatCurrencyCode: string
  name: string | null
  otherMethodNames: string[]
  publicWalletInfo: EdgeWalletInfo
  stakingStatus?: EdgeStakingStatus
}
