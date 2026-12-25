import { base64 } from 'rfc4648'

import { base58 } from '../../../src/util/encoding'

/** The folder name of a wallet's or account's local storage. */
export function localFolder(id: string): string {
  return base58.stringify(base64.parse(id))
}

/** The disklet path of a file on a wallet's or account's local storage. */
export function localPath(id: string, file: string): string {
  return `local/${localFolder(id)}/${file}`
}

/**
 * A plain `publicKey.json`, as 2.48.1 and older wrote it in a wallet's
 * folder, holding a key the wallet's private keys do not derive.
 */
export function makePlainPublicKeyFile(id: string): string {
  return JSON.stringify({
    walletInfo: {
      id,
      keys: { fakeAddress: 'OldPlainKey' },
      type: 'wallet:fakecoin'
    }
  })
}

/**
 * A plain `walletCache.json` in a wallet's folder, the shape 2.49.0
 * through 2.55.1 read as a fallback, holding values the engine never
 * produces.
 */
export function makePlainWalletCacheFile(): string {
  return JSON.stringify({
    version: 2,
    name: 'Plain Name',
    fiatCurrencyCode: 'iso:USD',
    enabledTokenIds: [],
    balances: { '': '999999' },
    addresses: {
      '': [{ addressType: 'publicAddress', publicAddress: 'PlainAddress' }]
    },
    otherMethodNames: ['testMethod']
  })
}
