import { base64 } from 'rfc4648'

import { accountCacheSaverConfig } from '../../src/core/account/account-cache-file'
import { walletCacheLoaderHooks } from '../../src/core/currency/wallet/wallet-cache-loader'
import { fakeWorldTestConfig } from '../../src/core/fake/fake-world'
import { EdgeAccount, EdgePendingEdgeLogin } from '../../src/index'
import { base58 } from '../../src/util/encoding'
import { fakePluginTestConfig } from './fake-currency-plugin'

/** Generous wait for the throttled cache savers (50ms in tests) to write. */
export const SAVE_WAIT_MS = 300

/** Short wait to prove something has *not* happened. */
export const RACE_WAIT_MS = 150

/** The disklet path of a file on a wallet's or account's local storage. */
export function localPath(id: string, file: string): string {
  return `local/${base58.stringify(base64.parse(id))}/${file}`
}

/**
 * Clears the boot and disk gates and the cache-seed hooks, and sets the
 * account cache saver's throttle: 50ms before a cache test, and back
 * to the 5000ms default after it.
 */
export function resetCacheTestHooks(throttleMs: number): void {
  fakePluginTestConfig.builtinTokensGate = undefined
  fakePluginTestConfig.engineGate = undefined
  walletCacheLoaderHooks.onAccountSeed = undefined
  walletCacheLoaderHooks.onBulkSeed = undefined
  walletCacheLoaderHooks.onFallbackSeed = undefined
  fakeWorldTestConfig.readGate = undefined
  fakeWorldTestConfig.writeGate = undefined
  accountCacheSaverConfig.throttleMs = throttleMs
}

/**
 * Resolves with the account once a pending Edge login is done,
 * or rejects with its error.
 */
export async function waitForEdgeLogin(
  pending: EdgePendingEdgeLogin
): Promise<EdgeAccount> {
  return await new Promise((resolve, reject) => {
    pending.watch('state', state => {
      if (state === 'done' && pending.account != null) {
        resolve(pending.account)
      }
      if (state === 'error') reject(pending.error)
    })
  })
}
