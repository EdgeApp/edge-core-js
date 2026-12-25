import { Disklet } from 'disklet'
import { base64 } from 'rfc4648'

import {
  ACCOUNT_CACHE_FILES,
  accountCacheSaverConfig,
  makeAccountCacheKey
} from '../../../src/core/account/account-cache-file'
import { AccountCacheWallet } from '../../../src/core/account/account-cleaners'
import { makeFakeIo } from '../../../src/core/fake/fake-io'
import { encryptDisklet } from '../../../src/core/storage/encrypt-disklet'
import { EdgeAccount, EdgeWalletInfo } from '../../../src/index'
import { base58 } from '../../../src/util/encoding'
import { snooze } from '../../../src/util/snooze'

// Generous wait for the throttled cache saver (50ms in tests) to write:
export const SAVE_WAIT_MS = 300

/**
 * Returns the account repo's full wallet info, keys included.
 * The account API's wallet infos carry `keys: {}`, so the keys come
 * from `getRawPrivateKey`.
 */
export async function getAccountRepoInfo(
  account: EdgeAccount
): Promise<EdgeWalletInfo> {
  const repoInfo = account.getFirstWalletInfo('account-repo:co.airbitz.wallet')
  if (repoInfo == null) throw new Error('Broken test account')
  const keys = await account.getRawPrivateKey(repoInfo.id)
  return { ...repoInfo, keys }
}

/**
 * The account's local folder, sealed under the account cache key,
 * so tests read and write the cache slots the way core does.
 */
export async function makeCacheTestDisklet(
  account: EdgeAccount
): Promise<Disklet> {
  const repoInfo = await getAccountRepoInfo(account)
  return encryptDisklet(
    makeFakeIo(),
    makeAccountCacheKey(repoInfo),
    account.localDisklet
  )
}

/**
 * Decrypts and parses every cache slot that opens, by slot name.
 * A slot that is missing or does not decrypt is left out.
 */
export async function readAccountCacheSlots(
  account: EdgeAccount
): Promise<{ [path: string]: any }> {
  const disklet = await makeCacheTestDisklet(account)
  const out: { [path: string]: any } = {}
  for (const path of ACCOUNT_CACHE_FILES) {
    try {
      out[path] = JSON.parse(await disklet.getText(path))
    } catch (error: unknown) {}
  }
  return out
}

/**
 * Returns the slot holding the newest generation, by name.
 */
export async function findNewestAccountCacheSlot(
  account: EdgeAccount
): Promise<{ path: string; cache: any }> {
  const slots = await readAccountCacheSlots(account)
  let best: { path: string; cache: any } | undefined
  for (const path of Object.keys(slots)) {
    const cache = slots[path]
    if (best == null || (cache.sequence ?? 0) > (best.cache.sequence ?? 0)) {
      best = { path, cache }
    }
  }
  if (best == null) throw new Error('No readable account cache')
  return best
}

/**
 * Returns the newest readable account-cache slot as parsed JSON. The
 * cache alternates between two slots, so a test that wants to inspect
 * what was actually written has to pick the current generation.
 */
export async function readAccountCache(account: EdgeAccount): Promise<any> {
  return (await findNewestAccountCacheSlot(account)).cache
}

/**
 * Raises the saver throttle, then waits for a save armed before that
 * to land, so a test can rewrite the slots without a late save
 * writing over them.
 */
export async function stopCacheSaves(): Promise<void> {
  accountCacheSaverConfig.throttleMs = 5000
  await snooze(SAVE_WAIT_MS)
}

/**
 * Rewrites the wallet table in every sealed slot that opens, after
 * holding off the saver so it cannot write over the change.
 */
export async function changeSealedWallets(
  account: EdgeAccount,
  change: (wallets: { [id: string]: AccountCacheWallet }) => {
    [id: string]: AccountCacheWallet
  }
): Promise<void> {
  await stopCacheSaves()
  const disklet = await makeCacheTestDisklet(account)
  for (const path of ACCOUNT_CACHE_FILES) {
    let file
    try {
      file = JSON.parse(await disklet.getText(path))
    } catch (error: unknown) {
      continue
    }
    await disklet.setText(
      path,
      JSON.stringify({ ...file, wallets: change(file.wallets) })
    )
  }
}

/** The folder name of a wallet's or account's local storage. */
export function localFolder(id: string): string {
  return base58.stringify(base64.parse(id))
}

/** The disklet path of a file on a wallet's or account's local storage. */
export function localPath(id: string, file: string): string {
  return `local/${localFolder(id)}/${file}`
}

/** The names of the files in a wallet's or account's local folder. */
export async function listLocalFiles(
  account: EdgeAccount,
  id: string
): Promise<string[]> {
  const listing = await account.localDisklet.list(`../${localFolder(id)}`)
  return Object.keys(listing)
    .filter(path => listing[path] === 'file')
    .map(path => path.slice(path.lastIndexOf('/') + 1))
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

/**
 * A plain version-2 account slot, as 2.49.0 through 2.55.1 wrote it.
 * With an `account`, it carries that account's wallet states, and with
 * a `walletId`, one entry for that wallet holding values the engine
 * never produces.
 */
export function makePlainAccountSlot(
  account?: EdgeAccount,
  walletId?: string
): string {
  const walletStates: { [id: string]: object } = {}
  for (const info of account?.allKeys ?? []) {
    walletStates[info.id] = {
      archived: info.archived,
      deleted: info.deleted,
      sortIndex: info.sortIndex
    }
  }
  const wallets: { [id: string]: object } = {}
  if (walletId != null) {
    wallets[walletId] = {
      walletInfo: JSON.parse(makePlainPublicKeyFile(walletId)).walletInfo,
      name: 'Plain Name',
      fiatCurrencyCode: 'iso:USD',
      enabledTokenIds: [],
      balances: { '': '999999' },
      addresses: {
        '': [{ addressType: 'publicAddress', publicAddress: 'PlainAddress' }]
      },
      otherMethodNames: []
    }
  }
  return JSON.stringify({
    version: 2,
    sequence: 1000000,
    customTokens: {},
    legacyWallets: false,
    walletStates,
    configOtherMethodNames: {},
    wallets
  })
}

/** Polls until `condition` holds, or fails the test after ~5s. */
export async function pollUntil(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; ++i) {
    if (condition()) return
    await snooze(50)
  }
  throw new Error('Timed out waiting for a test condition')
}

/** Polls an async condition, or fails the test after ~5s. */
export async function pollUntilAsync(
  condition: () => Promise<boolean>
): Promise<void> {
  for (let i = 0; i < 100; ++i) {
    if (await condition()) return
    await snooze(50)
  }
  throw new Error('Timed out waiting for a test condition')
}

/** Returns a sorted copy, so order-insensitive comparisons read cleanly. */
export function sorted(list: string[]): string[] {
  return [...list].sort((a, b) => a.localeCompare(b))
}
