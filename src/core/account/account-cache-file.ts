import { asJSON, uncleaner } from 'cleaners'
import { Disklet, DiskletListing } from 'disklet'

import { asEdgeBox } from '../../types/server-cleaners'
import { EdgeIo, EdgeLog, EdgeWalletInfo } from '../../types/types'
import { decryptText } from '../../util/crypto/crypto'
import { hmacSha256 } from '../../util/crypto/hashes'
import { utf8 } from '../../util/encoding'
import { asEdgeStorageKeys } from '../login/storage-keys'
import { encryptDisklet } from '../storage/encrypt-disklet'
import { makeLocalDisklet } from '../storage/repo'
import { AccountCacheFile, asAccountCacheFile } from './account-cleaners'

/**
 * Cached account boot state, stored in the account's local folder and
 * sealed with `encryptDisklet` under the account cache key (see
 * `makeAccountCacheKey`). See `asAccountCacheFile` for the schema.
 *
 * The cache lives in two alternating slots. The disklet exposes no
 * rename (neither its JS interface nor its iOS and Android native
 * modules), so the usual write-temp-then-rename trick is unavailable,
 * and Android's backend truncates the target before writing. A kill
 * mid-write can therefore leave one slot torn. Writing generations
 * alternately means the OTHER slot always holds the last complete
 * one, and `loadAccountCache` takes the newest slot that still
 * decrypts and parses. (iOS writes with `NSDataWritingAtomic` and
 * never tears, so this only earns its keep on Android.)
 *
 * These names are part of the on-disk format, and must not change
 * without a migration: a renamed slot is never found again, so the
 * next login boots cold, and nothing deletes the old slots.
 */
export const ACCOUNT_CACHE_FILES = [
  'encryptedAccountCache.json',
  'encryptedAccountCache.2.json'
]

/** One slot's decrypted text, read and written through one codec. */
const asAccountCacheText = asJSON(asAccountCacheFile)
const wasAccountCacheText = uncleaner(asAccountCacheText)

/** One slot's text on disk, before it is decrypted. */
const asEdgeBoxText = asJSON(asEdgeBox)

/**
 * The HMAC key that turns an account repo's `dataKey` into its cache key.
 * Part of the on-disk format: a different label opens no existing
 * slot, so every device boots cold once. Change it only with a
 * migration.
 */
export const ACCOUNT_CACHE_KEY_LABEL = 'edge-core-js account cache'

/**
 * Derives the key the account cache slots are sealed with, from the
 * account repo's `dataKey`. `accountWalletInfo` must carry its `keys`,
 * as the stash's full infos do.
 *
 * The label is the HMAC key and the `dataKey` is the message. Every
 * other HMAC core computes from a `dataKey` keys it with that
 * `dataKey` (repo file names, data store ids, split-wallet keys and
 * the wallet ids `makeKeyInfo` derives, the account repo's own id
 * included, are `hmacSha256(name, dataKey)`), so this key never
 * equals one of those values, and nothing sealed with the plain
 * `dataKey` (the synced repo, a wallet's local encrypted disklet)
 * decrypts as a cache slot.
 */
export function makeAccountCacheKey(
  accountWalletInfo: EdgeWalletInfo
): Uint8Array {
  const { dataKey } = asEdgeStorageKeys(accountWalletInfo.keys)
  return hmacSha256(dataKey, utf8.parse(ACCOUNT_CACHE_KEY_LABEL))
}

/**
 * The account's local folder, sealed under the account cache key.
 * Only the two `ACCOUNT_CACHE_FILES` names are written through it
 * (`loadAccountCache` reads them by the same steps); the folder itself
 * stays the plain one `EdgeAccount.localDisklet` exposes.
 */
export function makeAccountCacheDisklet(
  io: EdgeIo,
  accountWalletInfo: EdgeWalletInfo
): Disklet {
  return encryptDisklet(
    io,
    makeAccountCacheKey(accountWalletInfo),
    makeLocalDisklet(io, accountWalletInfo.id)
  )
}

/**
 * Tuning for the account boot-state cache saver.
 * Tests override the throttle to run quickly.
 */
export const accountCacheSaverConfig = {
  throttleMs: 5000,
  /** A write slower than this logs at `warn` instead of `info`. */
  slowWriteMs: 5000
}

/**
 * Why `loadAccountCache` skipped a slot, one fixed text per read step.
 * The log never takes text from the error itself: a JSON parse error
 * and an `EdgeBox` field that does not decode quote the slot's text,
 * and a cleaner's message quotes the rejected value and a field path
 * whose keys can be wallet and token ids.
 */
const SLOT_SKIP_REASONS = {
  read: 'the file is missing or cannot be read',
  box: 'the text is not JSON or not an EdgeBox',
  decrypt: 'decrypt failed: checksum, padding or encryption parameters',
  clean: 'the decrypted file fails its cleaner'
}

/**
 * Reads both slots and returns the newest one that decrypts and parses,
 * plus the slot the next write should use. A slot that is missing, is
 * not an `EdgeBox`, fails the SHA-256 checksum `decrypt` keeps inside
 * the ciphertext (changed bytes, or a slot sealed for another account),
 * has bad padding, or fails its cleaner is skipped like a torn one.
 * Returns `undefined` cache data when neither slot is usable (first
 * login, schema bump, both torn), which sends the caller to its cold
 * path.
 *
 * With a `log`, each skipped slot logs one `warn` line naming the slot
 * and a `SLOT_SKIP_REASONS` entry, so a cold boot can be told apart
 * from a first login.
 */
export async function loadAccountCache(
  io: EdgeIo,
  accountWalletInfo: EdgeWalletInfo,
  log?: EdgeLog
): Promise<{ cache: AccountCacheFile | undefined; nextSlot: number }> {
  const cacheKey = makeAccountCacheKey(accountWalletInfo)
  const disklet = makeLocalDisklet(io, accountWalletInfo.id)
  const slots = await Promise.all(
    ACCOUNT_CACHE_FILES.map(async path => {
      // The same steps as `encryptDisklet.getText`, taken one at a time
      // so the log can name the step that failed:
      let step: keyof typeof SLOT_SKIP_REASONS = 'read'
      try {
        const text = await disklet.getText(path)
        step = 'box'
        const box = asEdgeBoxText(text)
        step = 'decrypt'
        const decrypted = decryptText(box, cacheKey)
        step = 'clean'
        return asAccountCacheText(decrypted)
      } catch (error: unknown) {
        log?.warn(
          `Login: account cache slot ${path} skipped: ${SLOT_SKIP_REASONS[step]}`
        )
      }
    })
  )

  let best: AccountCacheFile | undefined
  let bestSlot = -1
  for (let slot = 0; slot < slots.length; ++slot) {
    const cache = slots[slot]
    if (cache == null) continue
    if (best == null || cache.sequence > best.sequence) {
      best = cache
      bestSlot = slot
    }
  }

  // Write over the slot we did NOT just read, so a torn write can
  // never damage the generation we are currently relying on:
  return {
    cache: best,
    nextSlot: bestSlot === -1 ? 0 : (bestSlot + 1) % ACCOUNT_CACHE_FILES.length
  }
}

/**
 * Writes the next generation into `slot` and returns the slot the
 * write after this one should use.
 */
export async function saveAccountCache(
  io: EdgeIo,
  accountWalletInfo: EdgeWalletInfo,
  slot: number,
  data: AccountCacheFile
): Promise<number> {
  await makeAccountCacheDisklet(io, accountWalletInfo).setText(
    ACCOUNT_CACHE_FILES[slot],
    wasAccountCacheText(data)
  )
  return (slot + 1) % ACCOUNT_CACHE_FILES.length
}

/**
 * The plain account slots versions 2.49.0 through 2.55.1 wrote in the
 * account's local folder. Nothing reads them; `deletePlainCacheFiles`
 * removes them.
 */
export const PLAIN_ACCOUNT_CACHE_FILES = [
  'accountCache.json',
  'accountCache.2.json'
]

/**
 * The plain per-wallet cache files earlier versions wrote in each
 * wallet's local folder. Nothing reads them; `deletePlainCacheFiles`
 * removes them.
 */
export const PLAIN_WALLET_CACHE_FILES = ['publicKey.json', 'walletCache.json']

/**
 * Deletes the plain cache files earlier versions wrote: the per-wallet
 * `PLAIN_WALLET_CACHE_FILES` in every given wallet's local folder,
 * then the `PLAIN_ACCOUNT_CACHE_FILES` in the account's folder.
 *
 * Lists the account folder once. When `passDone` is true (the sealed
 * cache records a completed pass) and no plain slot is listed, it
 * returns `true` with no deletes. Otherwise the deletes run one at a
 * time, so the disk bridge stays free for engine startup. Every
 * per-wallet delete is attempted, and each failure logs a `warn`
 * line, so one file that cannot be deleted does not keep the files
 * after it on disk.
 * The plain slots go last. With `passDone` true they go only once
 * every per-wallet delete resolved, so a pass with a failure leaves
 * them listed and the next login runs it again. With `passDone` false
 * the unset flag already makes the next login run the pass, so they go
 * even after a failure, and a per-wallet file that can never be
 * deleted does not keep them on disk. Deleting a missing file resolves
 * on every disklet backend, so the per-wallet folders need no listing.
 *
 * Resolves `true` when every delete resolved, or when a completed
 * pass was already recorded and no plain slot is listed, and `false`
 * when any delete or the listing failed. It does not check per-wallet
 * files written after a recorded pass by a version that writes no
 * account slot (2.48.1 and older), and Android's backend reports no
 * failed delete (`AtomicFile.delete` drops the result), so there a
 * per-wallet file whose delete did not take still counts as gone.
 * Never rejects.
 */
export async function deletePlainCacheFiles(
  io: EdgeIo,
  log: EdgeLog,
  accountWalletInfo: EdgeWalletInfo,
  walletIds: string[],
  passDone: boolean
): Promise<boolean> {
  const startMs = Date.now()
  const accountDisklet = makeLocalDisklet(io, accountWalletInfo.id)
  let listing: DiskletListing
  try {
    listing = await accountDisklet.list()
  } catch (error: unknown) {
    log.warn(`Wallet cache: cannot list the account folder: ${String(error)}`)
    return false
  }
  const plainSlotListed = PLAIN_ACCOUNT_CACHE_FILES.some(
    name => listing[name] != null
  )
  if (passDone && !plainSlotListed) return true

  let failures = 0
  async function tryDelete(disklet: Disklet, name: string): Promise<void> {
    try {
      await disklet.delete(name)
    } catch (error: unknown) {
      ++failures
      log.warn(`Wallet cache: cannot delete a plain file: ${String(error)}`)
    }
  }

  for (const walletId of walletIds) {
    const walletDisklet = makeLocalDisklet(io, walletId)
    for (const name of PLAIN_WALLET_CACHE_FILES) {
      await tryDelete(walletDisklet, name)
    }
  }
  if (failures === 0 || !passDone) {
    for (const name of PLAIN_ACCOUNT_CACHE_FILES) {
      await tryDelete(accountDisklet, name)
    }
  }

  if (failures > 0) {
    log.warn(
      `Wallet cache: plain cache file pass ended with ${failures} failed deletes`
    )
    return false
  }
  log(
    `Wallet cache: deleted plain cache files for ${
      walletIds.length
    } wallets in ${Date.now() - startMs}ms`
  )
  return true
}
