import { EdgeBalanceMap } from '../../../types/types'
import { loadAccountCache } from '../../account/account-cache-file'
import {
  AccountCacheFile,
  AccountCacheWallet
} from '../../account/account-cleaners'
import { ApiInput } from '../../root-pixie'
import { makeLocalDisklet } from '../../storage/repo'
import { WalletCacheSeed } from './wallet-cache-file'

/**
 * Test hooks for observing cache seeding, following the same
 * mutable-config pattern as `accountCacheSaverConfig`.
 */
export const walletCacheLoaderHooks: {
  /** Receives each account id seeded by `ACCOUNT_CACHE_LOADED`. */
  onAccountSeed?: (accountId: string) => void
  /** Receives the seeded wallet ids of each bulk dispatch. */
  onBulkSeed?: (walletIds: string[]) => void
  /** Receives each wallet id seeded by a pixie's fallback read. */
  onFallbackSeed?: (walletId: string) => void
  /** Parks a pixie's fallback read on the seed it already found. */
  fallbackSeedGate?: Promise<void>
} = {}

/**
 * Each account's cache file, kept for the session. The
 * account pixie reads that file once at boot, and the saver replaces
 * the entry with each generation it writes, so a wallet the bulk seed
 * missed looks its entry up here instead of re-reading both slots
 * (~2 x 105 KiB on a large account) per wallet. Following the writes
 * matters for a wallet created after boot and then archived: its entry
 * exists only in the generations written since. A miss is remembered
 * as well (`undefined`), so on a cold login every wallet boots cold
 * without re-reading both missing slots per wallet, until the saver's
 * first write fills the entry in.
 */
const bootAccountCaches = new Map<string, AccountCacheFile | undefined>()

export function rememberAccountCache(
  accountId: string,
  cache: AccountCacheFile | undefined
): void {
  bootAccountCaches.set(accountId, cache)
}

export function forgetAccountCache(accountId: string): void {
  bootAccountCaches.delete(accountId)
}

/**
 * Converts a cached wallet's balance table
 * to the `EdgeBalanceMap` shape the Redux slice uses.
 */
export function makeCachedBalanceMap(
  balances: AccountCacheWallet['balances']
): EdgeBalanceMap {
  const balanceMap: EdgeBalanceMap = new Map()
  for (const tokenId of Object.keys(balances)) {
    balanceMap.set(tokenId === '' ? null : tokenId, balances[tokenId])
  }
  return balanceMap
}

/**
 * Converts one wallet's entry in the account cache file into a seed.
 */
export function toWalletCacheSeed(cached: AccountCacheWallet): WalletCacheSeed {
  return {
    addresses: cached.addresses,
    balanceMap: makeCachedBalanceMap(cached.balances),
    enabledTokenIds: cached.enabledTokenIds,
    fiatCurrencyCode: cached.fiatCurrencyCode,
    name: cached.name,
    otherMethodNames: cached.otherMethodNames,
    publicWalletInfo: cached.walletInfo,
    stakingStatus: cached.stakingStatus
  }
}

/**
 * Reads one wallet's seed for a pixie that the bulk seed missed:
 * a cold login, or a wallet reactivated mid-session. The seed comes
 * from the account cache file, which holds every wallet the account
 * still has (archived ones included). A wallet with no entry there
 * gets `undefined` and boots cold, deriving its public keys.
 */
export async function loadWalletCacheSeed(
  ai: ApiInput,
  walletId: string,
  accountId: string
): Promise<WalletCacheSeed | undefined> {
  const seed = await readWalletCacheSeed(ai, walletId, accountId)
  if (walletCacheLoaderHooks.fallbackSeedGate != null) {
    await walletCacheLoaderHooks.fallbackSeedGate
  }
  return seed
}

async function readWalletCacheSeed(
  ai: ApiInput,
  walletId: string,
  accountId: string
): Promise<WalletCacheSeed | undefined> {
  let cache: AccountCacheFile | undefined
  if (bootAccountCaches.has(accountId)) {
    cache = bootAccountCaches.get(accountId)
  } else {
    const accountState = ai.props.state.accounts[accountId]
    if (accountState == null) return
    cache = (
      await loadAccountCache(
        makeLocalDisklet(ai.props.io, accountState.accountWalletInfo.id)
      )
    ).cache
  }
  const cached = cache?.wallets[walletId]
  if (cached != null) return toWalletCacheSeed(cached)
}

/**
 * Seeds every wallet the account cache file already carried, with no
 * disk reads at all: the file was read in one go by the account pixie.
 * Always dispatches, even with zero seeds, since the wallet pixies are
 * holding for `bulkWalletSeedPending` to clear; a wallet with no entry
 * then boots cold.
 */
export function seedWalletCachesFromAccount(
  ai: ApiInput,
  accountId: string,
  wallets: { [walletId: string]: AccountCacheWallet }
): void {
  // The file also carries wallets that are merely archived, so they
  // keep their cached state; only the active ones have a pixie to
  // seed. An archived wallet that is turned back on seeds itself
  // through `loadWalletCacheSeed`, which reads this same file:
  const activeWalletIds =
    ai.props.state.accounts[accountId]?.activeWalletIds ?? []
  const seeds: { [walletId: string]: WalletCacheSeed } = {}
  for (const walletId of activeWalletIds) {
    const cached = wallets[walletId]
    if (cached != null) seeds[walletId] = toWalletCacheSeed(cached)
  }

  ai.props.dispatch({
    type: 'CURRENCY_WALLETS_CACHE_LOADED',
    payload: { accountId, seeds }
  })

  if (walletCacheLoaderHooks.onBulkSeed != null) {
    walletCacheLoaderHooks.onBulkSeed(Object.keys(seeds))
  }
}
