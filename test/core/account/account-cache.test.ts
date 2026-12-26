import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { base16 } from 'rfc4648'

import {
  ACCOUNT_CACHE_FILES,
  accountCacheSaverConfig,
  makeAccountCacheKey
} from '../../../src/core/account/account-cache-file'
import { walletCacheLoaderHooks } from '../../../src/core/currency/wallet/wallet-cache-loader'
import { makeFakeIo } from '../../../src/core/fake/fake-io'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import { asEdgeStorageKeys } from '../../../src/core/login/storage-keys'
import { encryptDisklet } from '../../../src/core/storage/encrypt-disklet'
import {
  EdgeAccount,
  EdgeContext,
  EdgeFakeWorld,
  EdgeLogEvent,
  makeFakeEdgeWorld
} from '../../../src/index'
import { asEdgeBox } from '../../../src/types/server-cleaners'
import { snooze } from '../../../src/util/snooze'
import { expectRejection } from '../../expect-rejection'
import {
  createEngineGate,
  fakePluginTestConfig
} from '../../fake/fake-currency-plugin'
import { fakeUser } from '../../fake/fake-user'
import {
  findNewestAccountCacheSlot,
  getAccountRepoInfo,
  listLocalFiles,
  localFolder,
  localPath,
  makeCacheTestDisklet,
  makePlainAccountSlot,
  makePlainPublicKeyFile,
  makePlainWalletCacheFile,
  pollUntil,
  pollUntilAsync,
  readAccountCache,
  readAccountCacheSlots,
  SAVE_WAIT_MS,
  sorted,
  stopCacheSaves
} from './account-cache-helpers'

const contextOptions = { apiKey: '', appId: '', deviceDescription: 'iphone12' }
const quiet = { onLog() {} }

// Short wait to prove something has *not* happened:
const RACE_WAIT_MS = 150

interface AccountCachedWorld {
  context: EdgeContext
  /** The world, for making second-device contexts. */
  world: EdgeFakeWorld
  /** Every fakecoin wallet id, in active order at creation time. */
  walletIds: string[]
  /** The custom token added during the first session. */
  customTokenId: string
}

/**
 * Logs in once (a cold start), decorates the account with
 * recognizable values, waits for the account cache saver to persist
 * them, and logs out. The returned context has a warm
 * account cache on disk, so the next login seeds from it.
 * The fake user starts with two fakecoin wallets; pass `archiveSecond`
 * to archive the second one, so cached wallet states are observable.
 */
async function makeAccountCachedWorld(
  opts: { archiveSecond?: boolean; logs?: EdgeLogEvent[] } = {}
): Promise<AccountCachedWorld> {
  const { archiveSecond = false, logs } = opts
  const world = await makeFakeEdgeWorld(
    [fakeUser],
    logs == null ? quiet : { onLog: event => logs.push(event) }
  )
  const context = await world.makeEdgeContext({
    ...contextOptions,
    plugins: { fakecoin: true }
  })

  const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
  const walletIds = [...account.activeWalletIds]
  if (walletIds.length !== 2) throw new Error('Broken test account')
  const wallet = await account.waitForCurrencyWallet(walletIds[0])
  await account.waitForCurrencyWallet(walletIds[1])

  await wallet.renameWallet('Cached Name')
  const customTokenId = await account.currencyConfig.fakecoin.addCustomToken({
    currencyCode: 'CACHED',
    displayName: 'Cached Token',
    denominations: [{ multiplier: '100', name: 'CACHED' }],
    networkLocation: { contractAddress: '0xCACHED' }
  })

  // Let both wallets' account cache entries persist before any
  // archiving, so archived wallets still have an entry to seed from:
  await snooze(SAVE_WAIT_MS)

  if (archiveSecond) {
    await account.changeWalletStates({ [walletIds[1]]: { archived: true } })
    await snooze(SAVE_WAIT_MS)
  }

  // Push the session's writes to the sync server,
  // so a second device can see them:
  await account.sync()
  await account.logout()

  return { context, world, walletIds, customTokenId }
}

/**
 * Logs in with the builtin-token load held and checks that the login
 * has not settled, which only a cold boot does, then releases it.
 */
async function expectColdLogin(
  context: EdgeContext,
  username: string = fakeUser.username
): Promise<EdgeAccount> {
  const { gate, release } = createEngineGate()
  fakePluginTestConfig.builtinTokensGate = gate
  let settled = false
  const loginPromise = context
    .loginWithPIN(username, fakeUser.pin)
    .then(account => {
      settled = true
      return account
    })
  await snooze(RACE_WAIT_MS)
  expect(settled).equals(false)
  release()
  return await loginPromise
}

/**
 * Changes one character inside a sealed slot's ciphertext,
 * keeping the text a well-formed `EdgeBox`.
 */
function changeSealedText(text: string): string {
  const raw = JSON.parse(text)
  asEdgeBox(raw)
  const data: string = raw.data_base64
  const middle = Math.floor(data.length / 2)
  const char = data[middle] === 'A' ? 'B' : 'A'
  return JSON.stringify({
    ...raw,
    data_base64: data.slice(0, middle) + char + data.slice(middle + 1)
  })
}

describe('account cache', function () {
  beforeEach(function () {
    fakePluginTestConfig.builtinTokensGate = undefined
    fakePluginTestConfig.engineGate = undefined
    walletCacheLoaderHooks.onAccountSeed = undefined
    walletCacheLoaderHooks.onBulkSeed = undefined
    walletCacheLoaderHooks.onFallbackSeed = undefined
    fakeWorldTestConfig.readGate = undefined
    fakeWorldTestConfig.writeGate = undefined
    fakeWorldTestConfig.failDelete = undefined
    fakeWorldTestConfig.deleteGate = undefined
    accountCacheSaverConfig.throttleMs = 50
  })

  afterEach(function () {
    fakePluginTestConfig.builtinTokensGate = undefined
    fakePluginTestConfig.engineGate = undefined
    walletCacheLoaderHooks.onAccountSeed = undefined
    walletCacheLoaderHooks.onBulkSeed = undefined
    walletCacheLoaderHooks.onFallbackSeed = undefined
    fakeWorldTestConfig.readGate = undefined
    fakeWorldTestConfig.writeGate = undefined
    fakeWorldTestConfig.failDelete = undefined
    fakeWorldTestConfig.deleteGate = undefined
    accountCacheSaverConfig.throttleMs = 5000
  })

  it('cold login without an account cache boots as on master', async function () {
    this.timeout(15000)
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true }
    })

    // A cold boot awaits loadBuiltinTokens before anything else,
    // so a gated first login must not resolve, exactly as on master:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    let settled = false
    const loginPromise = context
      .loginWithPIN(fakeUser.username, fakeUser.pin)
      .then(account => {
        settled = true
        return account
      })
    await snooze(RACE_WAIT_MS)
    expect(settled).equals(false)

    // Releasing the gate lets the whole boot chain finish:
    release()
    const account = await loginPromise
    const walletInfo = account.getFirstWalletInfo('wallet:fakecoin')
    if (walletInfo == null) throw new Error('Broken test account')
    const wallet = await account.waitForCurrencyWallet(walletInfo.id)
    expect(wallet.name).equals('Fake Wallet')

    // The saver persists an account cache for the next login:
    await snooze(SAVE_WAIT_MS)
    await account.logout()

    // The next gated login resolves from that cache instead of blocking:
    const { gate: gate2, release: release2 } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate2
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(account2.activeWalletIds.length).equals(2)
    release2()
    await account2.logout()
  })

  it('warm login emits the account before the deferred loads land', async function () {
    this.timeout(15000)
    const { context, walletIds, customTokenId } = await makeAccountCachedWorld({
      archiveSecond: true
    })

    // Hold the deferred loads (builtin tokens run at their head),
    // so everything observable here comes from the account cache:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)

    // Wallet states seeded: the archived wallet stays out of the list:
    expect([...account.activeWalletIds]).deep.equals([walletIds[0]])
    expect([...account.archivedWalletIds]).deep.equals([walletIds[1]])

    // Custom tokens seeded (the class of data #703's saver lost):
    const { customTokens } = account.currencyConfig.fakecoin
    expect(customTokens[customTokenId]?.currencyCode).equals('CACHED')

    // The wallet emits from its own cache, engine-independent:
    const wallet = await account.waitForCurrencyWallet(walletIds[0])
    expect(wallet.name).equals('Cached Name')

    // Enabling a builtin token in the window pends until the builtin
    // definitions load, instead of silently filtering the id away:
    let tokensSettled = false
    const tokensPromise = wallet
      .changeEnabledTokenIds(['badf00d5'])
      .then(() => {
        tokensSettled = true
      })
    await snooze(RACE_WAIT_MS)
    expect(tokensSettled).equals(false)

    // The deferred loads land and overwrite authoritatively, and the
    // cached token balance gains its currency code once the builtin
    // token definitions arrive:
    release()
    await tokensPromise
    expect([...wallet.enabledTokenIds]).deep.equals(['badf00d5'])
    await pollUntil(
      () =>
        account.currencyConfig.fakecoin.builtinTokens.badf00d5 != null &&
        wallet.balances.TOKEN != null
    )
    await account.logout()
  })

  it('deferred loads overwrite stale cached wallet states', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    // Make the cache disagree with the authoritative files: archive the
    // second wallet, then unarchive it with the account saver slowed
    // down, so the cache still says "archived" while the disk says not:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account.changeWalletStates({ [walletIds[1]]: { archived: true } })
    await snooze(SAVE_WAIT_MS)
    await stopCacheSaves()
    await account.changeWalletStates({ [walletIds[1]]: { archived: false } })
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50

    // The warm login first shows the stale cached state:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(account2.activeWalletIds.includes(walletIds[1])).equals(false)

    // ...then corrects once the authoritative load lands:
    release()
    await pollUntil(() => account2.activeWalletIds.includes(walletIds[1]))
    await account2.logout()
  })

  it('warm login seeds every wallet in one bulk dispatch', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    const accountSeeds: string[] = []
    const bulkSeeds: string[][] = []
    const fallbackSeeds: string[] = []
    walletCacheLoaderHooks.onAccountSeed = id => accountSeeds.push(id)
    walletCacheLoaderHooks.onBulkSeed = ids => bulkSeeds.push(ids)
    walletCacheLoaderHooks.onFallbackSeed = id => fallbackSeeds.push(id)

    // Hold the engines, so everything observable is cache-seeded:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.engineGate = gate
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)

    // Every wallet gate opens from the single bulk tick, pre-engine,
    // and the whole warm login costs exactly two seeding dispatches:
    await pollUntil(() =>
      walletIds.every(id => account.currencyWallets[id] != null)
    )
    expect(accountSeeds.length).equals(1)
    expect(bulkSeeds.length).equals(1)
    expect(sorted(bulkSeeds[0])).deep.equals(sorted(walletIds))
    expect(fallbackSeeds).deep.equals([])
    expect(account.currencyWallets[walletIds[0]].name).equals('Cached Name')

    release()
    await account.logout()
  })

  it('a wallet activated after login seeds through the fallback read', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld({
      archiveSecond: true
    })

    const bulkSeeds: string[][] = []
    const fallbackSeeds: string[] = []
    walletCacheLoaderHooks.onBulkSeed = ids => bulkSeeds.push(ids)
    walletCacheLoaderHooks.onFallbackSeed = id => fallbackSeeds.push(id)

    // Hold the engines the whole time; both wallets must emit from
    // their caches alone:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.engineGate = gate
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)

    // Only the active wallet rides the bulk dispatch:
    await pollUntil(() => account.currencyWallets[walletIds[0]] != null)
    expect(bulkSeeds.length).equals(1)
    expect(bulkSeeds[0]).deep.equals([walletIds[0]])

    // The reactivated wallet seeds itself through its pixie's own read
    // (changeWalletStates pends until the deferred loads add the repo):
    await account.changeWalletStates({ [walletIds[1]]: { archived: false } })
    await pollUntil(() => account.currencyWallets[walletIds[1]] != null)
    expect(fallbackSeeds).deep.equals([walletIds[1]])
    expect(bulkSeeds.length).equals(1)

    release()
    await account.logout()
  })

  it('plugin settings loaded after an engine starts still reach it', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    // Persist plugin settings the next warm login must deliver:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account.currencyConfig.fakecoin.changeUserSettings({ balance: 4321 })
    await snooze(SAVE_WAIT_MS)
    await account.logout()

    // Warm login with both the deferred loads and the engines gated:
    const { gate: builtinGate, release: releaseBuiltin } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = builtinGate
    const { gate: engineGate, release: releaseEngine } = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(walletIds[0])

    // Let the deferred loads land while the engine is still gated, so
    // the watcher sees the loaded settings with no engine to apply
    // them to (plugin settings are deliberately not cached):
    releaseBuiltin()
    await pollUntil(
      () => account2.currencyConfig.fakecoin.builtinTokens.badf00d5 != null
    )
    await snooze(RACE_WAIT_MS)

    // The engine arrives late and must still receive those settings
    // (the fake engine reports its configured balance only when
    // changeUserSettings delivers it):
    releaseEngine()
    await pollUntil(() => wallet2.balanceMap.get(null) === '4321')
    await account2.logout()
  })

  it('logout during a pending account cache save cancels the write', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    // Slow the saver down so its write is still pending at logout:
    accountCacheSaverConfig.throttleMs = 3000
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account.changeWalletStates({ [walletIds[1]]: { archived: true } })
    await account.logout()

    // The cancelled write must not have touched the cache: a gated
    // warm login still shows both wallets active:
    accountCacheSaverConfig.throttleMs = 50
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(sorted([...account2.activeWalletIds])).deep.equals(sorted(walletIds))
    release()
    await account2.logout()
  })

  it('fresh-process warm login boots from the cache alone', async function () {
    this.timeout(15000)
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true }
    })

    // First session: decorate, then capture the local cache files a
    // real device would still have on disk after the app closes:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const walletIds = [...account.activeWalletIds]
    const wallet = await account.waitForCurrencyWallet(walletIds[0])
    await account.waitForCurrencyWallet(walletIds[1])
    await wallet.renameWallet('Cached Name')
    await snooze(SAVE_WAIT_MS)

    const accountRepoInfo = account.getFirstWalletInfo(
      'account-repo:co.airbitz.wallet'
    )
    if (accountRepoInfo == null) throw new Error('Broken test account')
    // One file carries the whole account, wallets included, so this
    // fixture is the entire warm-boot state:
    const extraFiles: { [path: string]: string } = {}
    for (const path of ACCOUNT_CACHE_FILES) {
      try {
        extraFiles[localPath(accountRepoInfo.id, path)] =
          await account.localDisklet.getText(path)
      } catch (error: unknown) {}
    }
    await account.logout()

    // A brand-new context is a fresh app process: a fresh Redux store
    // with no storage wallets, plus the files captured above. The
    // gated login must still resolve from the cache (regression guard:
    // an eager storage-wallet read here crashes the whole login):
    const context2 = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true },
      extraFiles
    })
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const { gate: engineGate, release: releaseEngines } = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate
    const account2 = await context2.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const wallet2 = await account2.waitForCurrencyWallet(walletIds[0])
    expect(wallet2.name).equals('Cached Name')

    // Repo-backed calls made in the window pend instead of throwing
    // (this store has never seen addStorageWallet run):
    let syncSettled = false
    const syncPromise = account2.sync().then(() => {
      syncSettled = true
    })
    await snooze(RACE_WAIT_MS)
    expect(syncSettled).equals(false)

    // A custom token added during the boot window must reach the
    // synced repo once the deferred loads land, not just Redux:
    const tokenId = await account2.currencyConfig.fakecoin.addCustomToken({
      currencyCode: 'FRESH',
      displayName: 'Fresh Token',
      denominations: [{ multiplier: '100', name: 'FRESH' }],
      networkLocation: { contractAddress: '0xFRE54' }
    })
    release()
    releaseEngines()
    await syncPromise
    await pollUntilAsync(async () => {
      try {
        const text = await account2.disklet.getText('CustomTokens.json')
        return text.includes(tokenId)
      } catch (error: unknown) {
        return false
      }
    })
    expect(
      account2.currencyConfig.fakecoin.customTokens[tokenId]?.currencyCode
    ).equals('FRESH')
    await account2.logout()
  })

  it('caches config otherMethods names and keeps the live surface', async function () {
    this.timeout(15000)
    const { context } = await makeAccountCachedWorld()

    // The plugin's method names reached the account cache file (the
    // stub fallback consumes them if plugin loading ever defers past
    // the account emit; today the live plugin always wins):
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    const slots = await readAccountCacheSlots(account)
    const sawMethodName = Object.values(slots).some(cache =>
      JSON.stringify(cache).includes('fakePluginMethod')
    )
    expect(sawMethodName).equals(true)

    // The live surface stays verbatim, including in the cache-seeded
    // boot window:
    const result =
      await account.currencyConfig.fakecoin.otherMethods.fakePluginMethod(
        'config'
      )
    expect(result).equals('fakePluginMethod called with: config')
    await account.logout()
  })

  it('survives a torn write by booting from the other slot', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    // Put a generation in each slot: the world's own save filled one,
    // and this rename dirties the cache so the next save fills the
    // other:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(walletIds[0])
    await wallet.renameWallet('Second Generation')
    await snooze(SAVE_WAIT_MS)

    // Truncate the NEWEST slot's sealed text, which is what a kill
    // part-way through a non-atomic write leaves behind on Android:
    await stopCacheSaves()
    const newest = await findNewestAccountCacheSlot(account)
    expect(Object.keys(await readAccountCacheSlots(account)).length).equals(2)
    expect(newest.cache.sequence).greaterThan(0)
    const newestPath = newest.path
    const newestText = await account.localDisklet.getText(newestPath)
    await account.localDisklet.setText(
      newestPath,
      newestText.slice(0, Math.floor(newestText.length / 2))
    )
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50

    // The older slot is intact, so the login still boots warm while
    // the engines are held. Its wallet name is the pre-rename one,
    // which is the whole trade: one generation of staleness instead
    // of a cold boot:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.engineGate = gate
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(walletIds[0])
    expect(wallet2.name).not.equals(null)
    release()
    await account2.logout()
  })

  it('rejects a corrupt account cache file and falls back cold', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    // Corrupt the account cache after the saver has settled:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    await stopCacheSaves()
    const cacheDisklet = await makeCacheTestDisklet(account)
    for (const path of ACCOUNT_CACHE_FILES) {
      await cacheDisklet.setText(path, '{ "version": 99 }')
    }
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50

    // A corrupt file means the cold path runs: a gated login blocks,
    // exactly as with no cache at all. Releasing the gate completes
    // the boot and re-saves the cache:
    const account2 = await expectColdLogin(context)
    expect(sorted([...account2.activeWalletIds])).deep.equals(sorted(walletIds))
    await snooze(SAVE_WAIT_MS)
    await account2.logout()

    // The rewritten file feeds the next gated login:
    const { gate: gate3, release: release3 } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate3
    const account3 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(account3.activeWalletIds.length).equals(2)
    release3()
    await account3.logout()
  })

  it('boots cold from a version-1 account cache file', async function () {
    this.timeout(15000)
    const { context } = await makeAccountCachedWorld()

    // Replace both slots with the version-1 shape, which has no
    // wallet table and no sequence, but valid wallet states and tokens:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    await stopCacheSaves()
    const cache = await readAccountCache(account)
    const cacheDisklet = await makeCacheTestDisklet(account)
    for (const path of ACCOUNT_CACHE_FILES) {
      await cacheDisklet.setText(
        path,
        JSON.stringify({
          version: 1,
          customTokens: cache.customTokens,
          legacyWallets: false,
          walletStates: cache.walletStates,
          configOtherMethodNames: cache.configOtherMethodNames
        })
      )
    }
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50

    // The cold path runs, so a gated login blocks:
    const account2 = await expectColdLogin(context)
    expect(account2.activeWalletIds.length).equals(2)
    await account2.logout()
  })

  it('skips a sealed slot with changed bytes', async function () {
    this.timeout(15000)
    const logs: EdgeLogEvent[] = []
    const { context, walletIds } = await makeAccountCachedWorld({ logs })

    // Put a generation in each slot, then change one character inside
    // the newest slot's ciphertext:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(walletIds[0])
    await wallet.renameWallet('Second Generation')
    await snooze(SAVE_WAIT_MS)
    await stopCacheSaves()
    const slots = await readAccountCacheSlots(account)
    expect(Object.keys(slots).length).equals(2)
    const newest = await findNewestAccountCacheSlot(account)
    const [olderPath] = ACCOUNT_CACHE_FILES.filter(path => path !== newest.path)
    const olderName = slots[olderPath].wallets[walletIds[0]].name
    const newestText = await account.localDisklet.getText(newest.path)
    await account.localDisklet.setText(
      newest.path,
      changeSealedText(newestText)
    )
    expect(Object.keys(await readAccountCacheSlots(account))).deep.equals([
      olderPath
    ])
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50

    // The other slot still boots warm while the engines are held, and
    // the boot logs the slot it skipped, without its contents:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.engineGate = gate
    logs.length = 0
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(walletIds[0])
    expect(wallet2.name).equals(olderName)
    const skipped = logs.filter(event =>
      event.message.startsWith('Login: account cache slot')
    )
    expect(skipped.map(event => event.type)).deep.equals(['warn'])
    expect(skipped[0].message).includes(newest.path)
    expect(skipped[0].message).includes('decrypt failed')
    expect(skipped[0].message).not.includes('Second Generation')
    release()
    await snooze(SAVE_WAIT_MS)

    // With both slots changed, the login boots cold:
    await stopCacheSaves()
    for (const path of Object.keys(await readAccountCacheSlots(account2))) {
      const text = await account2.localDisklet.getText(path)
      await account2.localDisklet.setText(path, changeSealedText(text))
    }
    expect(await readAccountCacheSlots(account2)).deep.equals({})
    await account2.logout()
    accountCacheSaverConfig.throttleMs = 50

    const account3 = await expectColdLogin(context)
    expect(sorted([...account3.activeWalletIds])).deep.equals(sorted(walletIds))
    await account3.logout()
  })

  it('logs each skipped slot by a fixed reason, without its contents', async function () {
    this.timeout(15000)
    const logs: EdgeLogEvent[] = []
    const { context, walletIds } = await makeAccountCachedWorld({ logs })

    // The first login found neither slot on disk:
    const missing = logs.filter(event =>
      event.message.startsWith('Login: account cache slot')
    )
    expect(missing.map(event => event.type)).deep.equals(['warn', 'warn'])
    for (const path of ACCOUNT_CACHE_FILES) {
      expect(
        missing.find(event => event.message.includes(path))?.message
      ).includes('the file is missing or cannot be read')
    }

    // Seal a string where the newest slot's schema wants a number, and
    // write that box into the other slot with a character outside the
    // base64 alphabet:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    await stopCacheSaves()
    const newest = await findNewestAccountCacheSlot(account)
    const [olderPath] = ACCOUNT_CACHE_FILES.filter(path => path !== newest.path)
    const { cache } = newest
    cache.walletStates[walletIds[0]] = {
      ...cache.walletStates[walletIds[0]],
      sortIndex: 'Unexpected at SortText'
    }
    const cacheDisklet = await makeCacheTestDisklet(account)
    await cacheDisklet.setText(newest.path, JSON.stringify(cache))
    const newestBox = JSON.parse(
      await account.localDisklet.getText(newest.path)
    )
    const data: string = newestBox.data_base64
    await account.localDisklet.setText(
      olderPath,
      JSON.stringify({ ...newestBox, data_base64: `*${data}` })
    )
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50

    // Each line names its slot and the step that failed, but no line
    // quotes the rejected value, the field, the box or a wallet id:
    logs.length = 0
    const account2 = await expectColdLogin(context)
    const skipped = logs.filter(event =>
      event.message.startsWith('Login: account cache slot')
    )
    expect(skipped.map(event => event.type)).deep.equals(['warn', 'warn'])
    const lineFor = (path: string): string =>
      skipped.find(event => event.message.includes(path))?.message ?? ''
    expect(lineFor(newest.path)).includes(
      'the decrypted file fails its cleaner'
    )
    expect(lineFor(olderPath)).includes(
      'the text is not JSON or not an EdgeBox'
    )
    for (const { message } of skipped) {
      for (const text of ['sortIndex', 'walletStates', 'data_base64', '*']) {
        expect(message).not.includes(text)
      }
      for (const walletId of walletIds) expect(message).not.includes(walletId)
    }
    expect(
      logs.filter(event => event.message.includes('SortText'))
    ).deep.equals([])
    await account2.logout()
  })

  it('ignores a slot sealed for another account', async function () {
    this.timeout(15000)
    const { context } = await makeAccountCachedWorld()

    // The fake user's newest sealed slot:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    const { path } = await findNewestAccountCacheSlot(account)
    const otherText = await account.localDisklet.getText(path)
    await account.logout()

    // A second account on the same device, logged in until its own
    // cache writes:
    const username = 'second user'
    const second = await context.createAccount({ username, pin: fakeUser.pin })
    await second.createCurrencyWallet('wallet:fakecoin', { name: 'Second' })
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(second)).sequence).greaterThan(0)

    // Copy the fake user's slot into both of its slot names:
    await stopCacheSaves()
    for (const slotPath of ACCOUNT_CACHE_FILES) {
      await second.localDisklet.setText(slotPath, otherText)
    }
    expect(await readAccountCacheSlots(second)).deep.equals({})
    await second.logout()
    accountCacheSaverConfig.throttleMs = 50

    const second2 = await expectColdLogin(context, username)
    await second2.logout()
  })

  it('writes sealed slots under the account cache key', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(walletIds[0])
    await wallet.renameWallet('Sealed Name')
    await snooze(SAVE_WAIT_MS)
    await stopCacheSaves()

    const repoInfo = await getAccountRepoInfo(account)
    const { dataKey } = asEdgeStorageKeys(repoInfo.keys)
    const dataKeyDisklet = encryptDisklet(
      makeFakeIo(),
      dataKey,
      account.localDisklet
    )
    const slots = await readAccountCacheSlots(account)
    const newest = await findNewestAccountCacheSlot(account)
    expect(newest.cache.wallets[wallet.id].name).equals('Sealed Name')
    expect(Object.keys(slots).length).equals(2)
    for (const path of ACCOUNT_CACHE_FILES) {
      const text = await account.localDisklet.getText(path)
      asEdgeBox(JSON.parse(text))
      expect(text).not.includes(wallet.name ?? '')
      expect(text).not.includes(wallet.id)
      expect(slots[path].version).equals(2)
      expect(slots[path].wallets[wallet.id].walletInfo.id).equals(wallet.id)
      await expectRejection(dataKeyDisklet.getText(path))
    }
    await expectNoPlainSlot(account)
    await account.logout()
  })

  it('derives the account cache key from the label and the dataKey', function () {
    // HMAC-SHA256 keyed by 'edge-core-js account cache' over this
    // dataKey, and the swapped form, keyed by the dataKey over the label:
    const dataKey = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
    const key = makeAccountCacheKey({
      id: '',
      type: 'account-repo:co.airbitz.wallet',
      keys: { dataKey, syncKey: dataKey }
    })
    expect(base16.stringify(key).toLowerCase()).equals(
      '28e92ee25008b0c823e4e29466845e0be8f5326dff216e21de0d9426cd0393d4'
    )
    expect(base16.stringify(key).toLowerCase()).not.equals(
      'ffdd2252e7729eb44c5c76af31d49ea2c342dc5647687b143c6c0ffb497a598b'
    )
  })

  it('boots cold from an unsealed file at a sealed slot name', async function () {
    this.timeout(15000)
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true }
    })

    // A cold login whose saver never writes:
    accountCacheSaverConfig.throttleMs = 5000
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const walletIds = [...account.activeWalletIds]
    await account.waitForCurrencyWallet(walletIds[0])
    const plainText = makePlainAccountSlot(account, walletIds[0])
    await account.localDisklet.setText('encryptedAccountCache.json', plainText)
    await account.localDisklet.setText(
      'encryptedAccountCache.2.json',
      plainText
    )
    await expectNoPlainSlot(account)
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50

    const account2 = await expectColdLogin(context)
    await account2.logout()
  })

  it('deletes the plain cache files after a cache-seeded login', async function () {
    this.timeout(20000)
    const plainWorld = await makePlainFileWorld()
    const seeded: string[] = []
    walletCacheLoaderHooks.onAccountSeed = accountId => seeded.push(accountId)
    const context = await plainWorld.world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true },
      extraFiles: { ...plainWorld.sealedFiles, ...makePlainFiles(plainWorld) }
    })

    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(seeded.length).equals(1)
    await pollUntilAsync(
      async () => (await listPlainFiles(account, plainWorld)).length === 0
    )
    await expectOtherFilesKept(account, plainWorld)
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account)).plainFilesDeleted).equals(true)
    await account.logout()
  })

  it('deletes the plain cache files after a cold login', async function () {
    this.timeout(20000)
    const plainWorld = await makePlainFileWorld()
    const seeded: string[] = []
    walletCacheLoaderHooks.onAccountSeed = accountId => seeded.push(accountId)
    const context = await plainWorld.world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true },
      extraFiles: makePlainFiles(plainWorld)
    })

    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(seeded.length).equals(0)
    await pollUntilAsync(
      async () => (await listPlainFiles(account, plainWorld)).length === 0
    )
    await expectOtherFilesKept(account, plainWorld)
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account)).plainFilesDeleted).equals(true)
    await account.logout()
  })

  it('saves the completed pass when it ends after the other saves', async function () {
    this.timeout(20000)
    const plainWorld = await makePlainFileWorld()
    const context = await plainWorld.world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true },
      extraFiles: { ...plainWorld.sealedFiles, ...makePlainFiles(plainWorld) }
    })

    // Hold the pass's deletes until the login's own saves have settled:
    const { gate, release } = createEngineGate()
    fakeWorldTestConfig.deleteGate = gate
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account.waitForCurrencyWallet(plainWorld.activeId)
    await snooze(3 * SAVE_WAIT_MS)
    expect((await readAccountCache(account)).plainFilesDeleted).equals(false)

    // Once the pass completes, the flag alone makes the saver write:
    release()
    await pollUntilAsync(
      async () => (await listPlainFiles(account, plainWorld)).length === 0
    )
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account)).plainFilesDeleted).equals(true)
    await account.logout()
  })

  it('runs an interrupted plain-file pass again on the next login', async function () {
    this.timeout(20000)
    const plainWorld = await makePlainFileWorld()
    const { activeId, archivedId } = plainWorld
    const failedPath = localPath(archivedId, 'walletCache.json')
    const failed: string[] = []
    fakeWorldTestConfig.failDelete = path => {
      if (path !== failedPath) return false
      failed.push(path)
      return true
    }
    const context = await plainWorld.world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true },
      extraFiles: makePlainFiles(plainWorld)
    })

    // The login and the account work while the pass fails. Every other
    // plain file goes, the plain slots included, since no pass is
    // recorded and the next login runs it again anyway:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(activeId)
    await wallet.renameWallet('After Pass')
    await pollUntil(() => failed.length === 1)
    await snooze(SAVE_WAIT_MS)
    expect(await listPlainFiles(account, plainWorld)).deep.equals([failedPath])
    const cache = await readAccountCache(account)
    expect(cache.plainFilesDeleted).equals(false)
    expect(cache.wallets[activeId].name).equals('After Pass')
    await account.logout()

    // The next login finishes the pass:
    fakeWorldTestConfig.failDelete = undefined
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await pollUntilAsync(
      async () => (await listPlainFiles(account2, plainWorld)).length === 0
    )
    await expectOtherFilesKept(account2, plainWorld)
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account2)).plainFilesDeleted).equals(true)
    await account2.logout()
  })

  it('skips the plain-file pass once one has completed', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account)).plainFilesDeleted).equals(true)
    await account.localDisklet.setText(
      `../${localFolder(walletIds[0])}/walletCache.json`,
      '{}'
    )
    expect(await listLocalFiles(account, walletIds[0])).includes(
      'walletCache.json'
    )
    await expectNoPlainSlot(account)
    await account.logout()

    const deleted = recordDeletes()
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account2.waitForCurrencyWallet(walletIds[0])
    await snooze(SAVE_WAIT_MS)
    expect(deleted.filter(path => path.startsWith('local/'))).deep.equals([])
    expect(await listLocalFiles(account2, walletIds[0])).includes(
      'walletCache.json'
    )
    await account2.logout()
  })

  it('deletes the publicKey.json files a 2.48.1 device left', async function () {
    this.timeout(20000)
    const plainWorld = await makePlainFileWorld()
    const { activeId, archivedId } = plainWorld

    // That version wrote a publicKey.json per wallet and no account slot:
    const extraFiles: { [path: string]: string } = {}
    for (const id of [activeId, archivedId]) {
      extraFiles[localPath(id, 'publicKey.json')] = makePlainPublicKeyFile(id)
    }
    const context = await plainWorld.world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true },
      extraFiles
    })

    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(account.archivedWalletIds).deep.equals([archivedId])
    await pollUntilAsync(async () => {
      for (const id of [activeId, archivedId]) {
        const files = await listLocalFiles(account, id)
        if (files.includes('publicKey.json')) return false
      }
      return true
    })
    for (const id of [activeId, archivedId]) {
      expect(await account.getRawPublicKey(id)).deep.equals({
        fakeAddress: 'FakePublicAddress'
      })
    }
    await account.logout()
  })

  it('keeps a completed pass recorded in a legacyWallets cache', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld()

    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    await stopCacheSaves()

    const disklet = await makeCacheTestDisklet(account)
    const { cache } = await findNewestAccountCacheSlot(account)
    const legacyText = JSON.stringify({
      ...cache,
      legacyWallets: true,
      plainFilesDeleted: true
    })
    for (const path of ACCOUNT_CACHE_FILES) {
      await disklet.setText(path, legacyText)
    }
    await account.localDisklet.setText(
      `../${localFolder(walletIds[0])}/walletCache.json`,
      '{}'
    )
    await expectNoPlainSlot(account)
    await account.logout()

    // The slot sends the boot cold, but its recorded pass still holds:
    const deleted = recordDeletes()
    const account2 = await expectColdLogin(context)
    await snooze(SAVE_WAIT_MS)
    expect(deleted.filter(path => path.startsWith('local/'))).deep.equals([])
    expect(await listLocalFiles(account2, walletIds[0])).includes(
      'walletCache.json'
    )
    await account2.logout()
  })

  it('runs the plain-file pass again when a plain slot is listed', async function () {
    this.timeout(20000)
    const { context, walletIds } = await makeAccountCachedWorld()
    const [walletId] = walletIds

    // A completed pass is recorded, then an earlier version writes a
    // plain slot and a wallet's plain files again, leaving the sealed
    // slots as they are:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account)).plainFilesDeleted).equals(true)
    const { id: accountRepoId } = await getAccountRepoInfo(account)
    await account.localDisklet.setText(
      'accountCache.json',
      makePlainAccountSlot()
    )
    await account.localDisklet.setText(
      `../${localFolder(walletId)}/publicKey.json`,
      makePlainPublicKeyFile(walletId)
    )
    await account.localDisklet.setText(
      `../${localFolder(walletId)}/walletCache.json`,
      '{}'
    )
    await account.logout()

    // The listed plain slot makes the next login run a full pass:
    const deleted = recordDeletes()
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await pollUntilAsync(async () => {
      const files = await listLocalFiles(account2, walletId)
      const listing = await account2.localDisklet.list()
      return (
        !files.includes('publicKey.json') &&
        !files.includes('walletCache.json') &&
        listing['accountCache.json'] == null
      )
    })
    expect(deleted).includes.members([
      localPath(walletId, 'publicKey.json'),
      localPath(walletId, 'walletCache.json'),
      localPath(walletIds[1], 'publicKey.json'),
      localPath(walletIds[1], 'walletCache.json'),
      localPath(accountRepoId, 'accountCache.json'),
      localPath(accountRepoId, 'accountCache.2.json')
    ])
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account2)).plainFilesDeleted).equals(true)

    // With no plain slot listed, the login after it deletes nothing:
    await account2.localDisklet.setText(
      `../${localFolder(walletId)}/walletCache.json`,
      '{}'
    )
    await account2.logout()
    deleted.length = 0
    const account3 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account3.waitForCurrencyWallet(walletId)
    await snooze(SAVE_WAIT_MS)
    expect(deleted.filter(path => path.startsWith('local/'))).deep.equals([])
    expect(await listLocalFiles(account3, walletId)).includes(
      'walletCache.json'
    )
    await account3.logout()
  })

  it('keeps the plain slot listed when a recorded pass fails a delete', async function () {
    this.timeout(20000)
    const logs: EdgeLogEvent[] = []
    const { context, walletIds } = await makeAccountCachedWorld({ logs })
    const [walletId] = walletIds
    const failedPath = localPath(walletId, 'publicKey.json')

    // A completed pass is recorded, then the test writes a plain slot,
    // as a downgrade to 2.49.0 through 2.55.1 leaves one, and a
    // wallet's publicKey.json, as 2.48.1 and older wrote it. It writes
    // them once this session's own pass has listed the account folder,
    // which it does right after logging the login complete:
    logs.length = 0
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await pollUntil(() =>
      logs.some(event => event.message === 'Login: complete')
    )
    await snooze(SAVE_WAIT_MS)
    expect((await readAccountCache(account)).plainFilesDeleted).equals(true)
    await account.localDisklet.setText(
      'accountCache.json',
      makePlainAccountSlot()
    )
    await account.localDisklet.setText(
      `../${localFolder(walletId)}/publicKey.json`,
      makePlainPublicKeyFile(walletId)
    )
    await account.logout()

    // The pass that runs fails that one delete, so it leaves the plain
    // slot listed:
    const failed: string[] = []
    fakeWorldTestConfig.failDelete = path => {
      if (path !== failedPath) return false
      failed.push(path)
      return true
    }
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await pollUntil(() => failed.length === 1)
    await snooze(SAVE_WAIT_MS)
    expect((await account2.localDisklet.list())['accountCache.json']).equals(
      'file'
    )
    expect(await listLocalFiles(account2, walletId)).includes('publicKey.json')
    await account2.logout()

    // So the next login runs the pass again, and the file goes:
    fakeWorldTestConfig.failDelete = undefined
    const account3 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await pollUntilAsync(async () => {
      const files = await listLocalFiles(account3, walletId)
      const listing = await account3.localDisklet.list()
      return (
        !files.includes('publicKey.json') &&
        listing['accountCache.json'] == null
      )
    })
    await account3.logout()
  })
})

describe('write-path staleness', function () {
  beforeEach(function () {
    fakePluginTestConfig.builtinTokensGate = undefined
    fakePluginTestConfig.engineGate = undefined
    fakePluginTestConfig.publicKeyCheckGate = undefined
    accountCacheSaverConfig.throttleMs = 50
  })

  afterEach(function () {
    fakePluginTestConfig.builtinTokensGate = undefined
    fakePluginTestConfig.engineGate = undefined
    fakePluginTestConfig.publicKeyCheckGate = undefined
    accountCacheSaverConfig.throttleMs = 5000
  })

  /**
   * Logs device A in and out once, so the background repo sync pulls
   * device B's pushed changes into A's local repo copy. The account
   * cache saver is stalled for the session, so A's account cache
   * stays as it was: the repo is now ahead of the cache, exactly the
   * state a warm boot walks into.
   */
  async function pullOnDeviceA(
    context: EdgeContext,
    pulled: (account: EdgeAccount) => Promise<boolean>
  ): Promise<void> {
    accountCacheSaverConfig.throttleMs = 5000
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account.sync()
    await pollUntilAsync(async () => await pulled(account))
    await account.logout()
    accountCacheSaverConfig.throttleMs = 50
  }

  it('a rename from another device applies after a local rename', async function () {
    this.timeout(15000)
    const { context, world, walletIds } = await makeAccountCachedWorld()
    const [walletId] = walletIds

    // Device A renames and pushes. The rename starts a new write
    // generation, so only a load that begins after it can apply:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(walletId)
    await wallet.renameWallet('Local Name')
    await wallet.sync()

    // Device B pulls that name, renames again, and pushes:
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true }
    })
    const accountB = await contextB.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const walletB = await accountB.waitForCurrencyWallet(walletId)
    await walletB.sync()
    await pollUntilAsync(async () => walletB.name === 'Local Name')
    await walletB.renameWallet('Remote Name')
    await walletB.sync()
    await accountB.logout()

    // Device A's sync pulls the remote name. That load began after
    // A's own write, so it applies instead of being held back as a
    // stale read of the local rename:
    await wallet.sync()
    await pollUntilAsync(async () => wallet.name === 'Remote Name')
    await account.logout()
    await snooze(SAVE_WAIT_MS)
  })

  it('a name load that began before a local rename is dropped', async function () {
    this.timeout(15000)
    const { context, world, walletIds } = await makeAccountCachedWorld()
    const [walletId] = walletIds

    // Device B renames and pushes, so device A's next sync reloads
    // the name file:
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true }
    })
    const accountB = await contextB.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const walletB = await accountB.waitForCurrencyWallet(walletId)
    await walletB.renameWallet('Remote Name')
    await walletB.sync()
    await accountB.logout()

    // Device A pulls the change, but its name load is parked on the
    // value it already read. A rename lands in that window:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(walletId)
    const { gate, release } = createEngineGate()
    fakeWorldTestConfig.readGate = gate
    await wallet.sync()
    await snooze(RACE_WAIT_MS)
    fakeWorldTestConfig.readGate = undefined
    await wallet.renameWallet('Local Name')
    expect(wallet.name).equals('Local Name')

    // The parked load resolves with the remote name it read before
    // the rename, and its generation is stale, so it does not apply:
    release()
    await snooze(RACE_WAIT_MS)
    expect(wallet.name).equals('Local Name')
    await account.logout()
    await snooze(SAVE_WAIT_MS)
  })

  it('a cache write left in flight by a logout lands before the next login writes', async function () {
    this.timeout(15000)
    const { context } = await makeAccountCachedWorld()

    // Session A's write is parked after the disk took it. Session B
    // logs in and makes its own change while it is parked:
    const accountA = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const walletA = await accountA.waitForCurrencyWallet(
      accountA.activeWalletIds[0]
    )
    await snooze(SAVE_WAIT_MS)
    const before = await readAccountCache(accountA)
    await walletA.renameWallet('Session A Name')

    // Park the cache write the rename triggers, once the throttle
    // fires and the disk has taken it:
    const { gate, release } = createEngineGate()
    fakeWorldTestConfig.writeGate = gate
    await snooze(RACE_WAIT_MS)
    fakeWorldTestConfig.writeGate = undefined
    await accountA.logout()

    const accountB = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const walletB = await accountB.waitForCurrencyWallet(
      accountB.activeWalletIds[0]
    )
    await walletB.renameWallet('Session B Name')
    await snooze(RACE_WAIT_MS)

    // B's first write waited behind A's, so the two generations land
    // in different slots with consecutive sequence numbers, both
    // newer than what A had written before the parked write:
    release()
    await snooze(SAVE_WAIT_MS)
    const sequences: number[] = Object.values(
      await readAccountCacheSlots(accountB)
    ).map(cache => cache.sequence)
    sequences.sort((a, b) => a - b)
    expect(sequences.length).equals(2)
    expect(sequences[0]).greaterThan(before.sequence)
    expect(sequences[1]).equals(sequences[0] + 1)
    const latest = await readAccountCache(accountB)
    expect(latest.wallets[walletB.id].name).equals('Session B Name')
    await accountB.logout()
    await snooze(SAVE_WAIT_MS)
  })

  it('keeps custom tokens from another device across a boot-window edit', async function () {
    this.timeout(15000)
    const { context, customTokenId } = await makeAccountCachedWorld()

    // Put a second token in the synced repo but not in the account
    // cache, by stalling the cache saver for a session. This is the
    // divergence a second device's addCustomToken leaves behind once
    // sync delivers it: the repo is ahead of this device's cache:
    accountCacheSaverConfig.throttleMs = 5000
    const account1 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const remoteTokenId = await account1.currencyConfig.fakecoin.addCustomToken(
      {
        currencyCode: 'REMOTE',
        displayName: 'Remote Token',
        denominations: [{ multiplier: '100', name: 'REMOTE' }],
        networkLocation: { contractAddress: '0xREM07E' }
      }
    )
    await pollUntilAsync(async () => {
      const text = await account1.disklet.getText('CustomTokens.json')
      return text.includes(remoteTokenId)
    })
    // Push the write out of the repo's pending-changes folder, so the
    // warm boot's background sync has nothing in flight:
    await account1.sync()
    await account1.logout()
    accountCacheSaverConfig.throttleMs = 50

    // Device A warm-boots on a cache that has never seen the remote
    // token, and adds its own token in the boot window:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const localTokenId = await account.currencyConfig.fakecoin.addCustomToken({
      currencyCode: 'LOCAL',
      displayName: 'Local Token',
      denominations: [{ multiplier: '100', name: 'LOCAL' }],
      networkLocation: { contractAddress: '0xL0CA1' }
    })

    // The saver must not write the cache-seeded map to disk
    // (that write is what would delete the remote token):
    await snooze(RACE_WAIT_MS)
    const preLoad = await account.disklet.getText('CustomTokens.json')
    expect(preLoad.includes(localTokenId)).equals(false)
    expect(preLoad.includes(remoteTokenId)).equals(true)

    // The load lands, merges, and the saver writes all three tokens:
    release()
    await pollUntilAsync(async () => {
      const text = await account.disklet.getText('CustomTokens.json')
      return (
        text.includes(customTokenId) &&
        text.includes(remoteTokenId) &&
        text.includes(localTokenId)
      )
    })
    const { customTokens } = account.currencyConfig.fakecoin
    expect(customTokens[customTokenId]?.currencyCode).equals('CACHED')
    expect(customTokens[remoteTokenId]?.currencyCode).equals('REMOTE')
    expect(customTokens[localTokenId]?.currencyCode).equals('LOCAL')
    await account.logout()

    // Wait for the cache savers to settle before the world closes,
    // so nothing writes into a destroyed context:
    await snooze(SAVE_WAIT_MS)
  })

  it('keeps enabled tokens from another device across a boot-window toggle', async function () {
    this.timeout(15000)
    const { context, world, walletIds, customTokenId } =
      await makeAccountCachedWorld()

    // Device B enables the builtin token and syncs it to the server:
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true }
    })
    const accountB = await contextB.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const walletB = await accountB.waitForCurrencyWallet(walletIds[0])
    await walletB.changeEnabledTokenIds(['badf00d5'])
    await pollUntilAsync(async () => {
      const text = await walletB.disklet.getText('Tokens.json')
      return text.includes('badf00d5')
    })
    await walletB.sync()
    await accountB.logout()

    // Device A pulls the wallet repo. The wallet reloads its token
    // file mid-session, so stall the wallet cache saver to keep the
    // cache on the old empty list (the divergence under test):
    await pullOnDeviceA(context, async account => {
      const wallet = await account.waitForCurrencyWallet(walletIds[0])
      const text = await wallet.disklet.getText('Tokens.json')
      return text.includes('badf00d5')
    })

    // Device A warm-boots on a cache with an empty enabled list. The
    // public-key gate holds the wallet's file loads, so the list the
    // user acts on is deterministically the stale cached one:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const { gate: pkGate, release: releasePk } = createEngineGate()
    fakePluginTestConfig.publicKeyCheckGate = pkGate
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(walletIds[0])
    expect([...wallet.enabledTokenIds]).deep.equals([])

    // Toggling the custom token pends on the builtin definitions:
    let toggleSettled = false
    const togglePromise = wallet
      .changeEnabledTokenIds([customTokenId])
      .then(() => {
        toggleSettled = true
      })
    await snooze(RACE_WAIT_MS)
    expect(toggleSettled).equals(false)

    // The toggle lands against the stale list...
    release()
    await togglePromise
    expect([...wallet.enabledTokenIds]).deep.equals([customTokenId])

    // ...and the racing load preserves it instead of erasing it,
    // while the toggle preserves the other device's enablement:
    releasePk()
    await pollUntil(
      () =>
        wallet.enabledTokenIds.includes('badf00d5') &&
        wallet.enabledTokenIds.includes(customTokenId)
    )
    await account.logout()
    await snooze(SAVE_WAIT_MS)
  })

  it('keeps a wallet-state change made against a stale cache', async function () {
    this.timeout(15000)
    const { context, walletIds } = await makeAccountCachedWorld({
      archiveSecond: true
    })

    // Put an "unarchived" record in the synced repo while the cache
    // still says "archived", by stalling the cache saver for a
    // session. This is the divergence a second device's unarchive
    // leaves behind once sync delivers it:
    accountCacheSaverConfig.throttleMs = 5000
    const account1 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await account1.changeWalletStates({ [walletIds[1]]: { archived: false } })
    // Push the write out of the repo's pending-changes folder, so the
    // warm boot's background sync has nothing in flight:
    await account1.sync()
    await account1.logout()
    accountCacheSaverConfig.throttleMs = 50

    // Device A warm-boots on a cache that still says "archived", and
    // the user re-affirms that. Against the stale cache this change
    // looks like a no-op, so it must wait for the load instead:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(account.archivedWalletIds.includes(walletIds[1])).equals(true)
    let changeSettled = false
    const changePromise = account
      .changeWalletStates({ [walletIds[1]]: { archived: true } })
      .then(() => {
        changeSettled = true
      })
    await snooze(RACE_WAIT_MS)
    expect(changeSettled).equals(false)

    // The load lands with device B's "unarchived" record, and the
    // change applies on top of it instead of silently reverting:
    release()
    await changePromise
    expect(account.archivedWalletIds.includes(walletIds[1])).equals(true)
    expect(account.activeWalletIds.includes(walletIds[1])).equals(false)
    await account.logout()
    await snooze(SAVE_WAIT_MS)
  })

  it('keeps plugin settings from another device across a local change', async function () {
    this.timeout(15000)
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const plugins = { fakecoin: true, fakeswap: true }
    const context = await world.makeEdgeContext({ ...contextOptions, plugins })
    const contextB = await world.makeEdgeContext({ ...contextOptions, plugins })

    // Device A logs in first, so its Redux settings predate B's write:
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)

    // Device B changes the currency plugin's settings and syncs:
    const accountB = await contextB.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    await accountB.currencyConfig.fakecoin.changeUserSettings({
      remoteFlag: true
    })
    await accountB.sync()
    await accountB.logout()

    // Device A pulls the repo (no settings reload runs), then changes
    // a different plugin's settings. The writer must merge into the
    // freshly read file, not rebuild it from stale Redux:
    await account.sync()
    await account.swapConfig.fakeswap.changeUserSettings({ localFlag: true })
    const text = await account.disklet.getText('PluginSettings.json')
    expect(text.includes('remoteFlag')).equals(true)
    expect(text.includes('localFlag')).equals(true)
    await account.logout()

    // A fresh login sees both settings:
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(account2.currencyConfig.fakecoin.userSettings).deep.equals({
      remoteFlag: true
    })
    expect(account2.swapConfig.fakeswap.userSettings).deep.equals({
      localFlag: true
    })
    await account2.logout()
    await snooze(SAVE_WAIT_MS)
  })
})

interface PlainFileWorld {
  world: EdgeFakeWorld
  accountRepoId: string
  activeId: string
  archivedId: string
  deletedId: string
  /** The sealed slots' raw text, recording no completed pass. */
  sealedFiles: { [path: string]: string }
}

/**
 * Logs in once, archives the second fakecoin wallet, deletes the
 * bitcoin wallet, and syncs, so a new device sees those states. The
 * sealed slots it returns hold that session's cache with
 * `plainFilesDeleted: false`, so a warm login from them runs the pass.
 */
async function makePlainFileWorld(): Promise<PlainFileWorld> {
  const world = await makeFakeEdgeWorld([fakeUser], quiet)
  const context = await world.makeEdgeContext({
    ...contextOptions,
    plugins: { fakecoin: true }
  })
  const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
  const [activeId, archivedId] = account.activeWalletIds
  await account.waitForCurrencyWallet(activeId)
  await account.waitForCurrencyWallet(archivedId)
  const deletedInfo = account.allKeys.find(
    info => info.type === 'wallet:bitcoin'
  )
  if (deletedInfo == null) throw new Error('Broken test account')
  await account.changeWalletStates({
    [archivedId]: { archived: true },
    [deletedInfo.id]: { deleted: true }
  })
  await snooze(SAVE_WAIT_MS)
  await stopCacheSaves()

  const repoInfo = await getAccountRepoInfo(account)
  const disklet = await makeCacheTestDisklet(account)
  const { cache } = await findNewestAccountCacheSlot(account)
  const sealedFiles: { [path: string]: string } = {}
  for (const path of ACCOUNT_CACHE_FILES) {
    await disklet.setText(
      path,
      JSON.stringify({ ...cache, plainFilesDeleted: false })
    )
    sealedFiles[localPath(repoInfo.id, path)] =
      await account.localDisklet.getText(path)
  }
  await account.sync()
  await account.logout()
  accountCacheSaverConfig.throttleMs = 50

  return {
    world,
    accountRepoId: repoInfo.id,
    activeId,
    archivedId,
    deletedId: deletedInfo.id,
    sealedFiles
  }
}

/**
 * The plain files earlier versions leave on a device: both account
 * slots, and the per-wallet pair in the active, archived and deleted
 * wallets' folders, plus other files in the account folder and in a
 * wallet folder, which must survive.
 */
function makePlainFiles(plainWorld: PlainFileWorld): {
  [path: string]: string
} {
  const { accountRepoId, activeId, archivedId, deletedId } = plainWorld
  const out: { [path: string]: string } = {}
  for (const file of ['accountCache.json', 'accountCache.2.json']) {
    out[localPath(accountRepoId, file)] = makePlainAccountSlot()
  }
  for (const id of [activeId, archivedId, deletedId]) {
    out[localPath(id, 'publicKey.json')] = makePlainPublicKeyFile(id)
    out[localPath(id, 'walletCache.json')] = makePlainWalletCacheFile()
  }
  out[localPath(accountRepoId, 'gui-settings.json')] = '{}'
  out[localPath(activeId, 'engine-state.json')] = '{}'

  // The app owns the account folder, so files there that share the
  // per-wallet names are its own:
  out[localPath(accountRepoId, 'publicKey.json')] = '{}'
  out[localPath(accountRepoId, 'walletCache.json')] = '{}'
  return out
}

/** The disk paths of the plain files `makePlainFiles` writes still listed. */
async function listPlainFiles(
  account: EdgeAccount,
  plainWorld: PlainFileWorld
): Promise<string[]> {
  const { accountRepoId, activeId, archivedId, deletedId } = plainWorld
  const out: string[] = []
  const folders: Array<[string, string[]]> = [
    [accountRepoId, ['accountCache.json', 'accountCache.2.json']],
    [activeId, ['publicKey.json', 'walletCache.json']],
    [archivedId, ['publicKey.json', 'walletCache.json']],
    [deletedId, ['publicKey.json', 'walletCache.json']]
  ]
  for (const [id, files] of folders) {
    const listed = await listLocalFiles(account, id)
    for (const file of files) {
      if (listed.includes(file)) out.push(localPath(id, file))
    }
  }
  return out
}

async function expectOtherFilesKept(
  account: EdgeAccount,
  plainWorld: PlainFileWorld
): Promise<void> {
  const { accountRepoId, activeId } = plainWorld
  expect(await listLocalFiles(account, accountRepoId)).includes.members([
    'gui-settings.json',
    'publicKey.json',
    'walletCache.json'
  ])
  expect(await listLocalFiles(account, activeId)).includes('engine-state.json')
}

async function expectNoPlainSlot(account: EdgeAccount): Promise<void> {
  const listing = await account.localDisklet.list()
  expect(listing['accountCache.json']).equals(undefined)
  expect(listing['accountCache.2.json']).equals(undefined)
}

/**
 * Records the disk path of every delete from now on, letting each
 * one through.
 */
function recordDeletes(): string[] {
  const deleted: string[] = []
  fakeWorldTestConfig.failDelete = path => {
    deleted.push(path)
    return false
  }
  return deleted
}
