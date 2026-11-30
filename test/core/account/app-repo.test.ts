import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { base64 } from 'rfc4648'

import {
  ACCOUNT_CACHE_FILES,
  accountCacheSaverConfig
} from '../../../src/core/account/account-cache-file'
import { findAppLogin, runQueued } from '../../../src/core/account/app-repo'
import { walletCacheLoaderHooks } from '../../../src/core/currency/wallet/wallet-cache-loader'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import { LoginStash } from '../../../src/core/login/login-stash'
import {
  EdgeAccount,
  EdgeContext,
  EdgeFakeWorld,
  EdgePendingEdgeLogin,
  makeFakeEdgeWorld
} from '../../../src/index'
import { base58 } from '../../../src/util/encoding'
import { snooze } from '../../../src/util/snooze'
import { expectRejection } from '../../expect-rejection'
import {
  createEngineGate,
  fakePluginTestConfig
} from '../../fake/fake-currency-plugin'
import { fakeUser } from '../../fake/fake-user'

const edgeOptions = { apiKey: '', appId: '' }
const quiet = { onLog() {} }

const VAULT = 'com.example.vault'
const OTHER = 'com.example.other'
const PASSWORD = 'Correct-Horse-9'

// Generous wait for the throttled cache savers (50ms in tests) to write:
const SAVE_WAIT_MS = 300

// Short wait to prove something has *not* happened:
const RACE_WAIT_MS = 150

interface LoginDump {
  appId: string
  children?: LoginDump[]
}

/** Every login in a server dump with the given app ID. */
function findDumps(node: LoginDump, appId: string): LoginDump[] {
  const out = node.appId === appId ? [node] : []
  for (const child of node.children ?? []) out.push(...findDumps(child, appId))
  return out
}

/** How many logins a server dump holds, the root included. */
function countLogins(node: LoginDump): number {
  let out = 1
  for (const child of node.children ?? []) out += countLogins(child)
  return out
}

/** The root login, as the fake server holds it. */
async function dumpServerTree(
  world: EdgeFakeWorld,
  rootAccount: EdgeAccount
): Promise<LoginDump> {
  const dump = await world.dumpFakeUser(rootAccount)
  return dump.server as LoginDump
}

async function makeUser(
  context: EdgeContext,
  username: string
): Promise<EdgeAccount> {
  return await context.createAccount({
    username,
    password: PASSWORD,
    pin: '1111'
  })
}

/** Logs a child-app context in through Edge login, approved by `approver`. */
async function edgeLogin(
  context: EdgeContext,
  approver: EdgeAccount
): Promise<EdgeAccount> {
  const pending: EdgePendingEdgeLogin = await context.requestEdgeLogin()
  const out: Promise<EdgeAccount> = new Promise((resolve, reject) => {
    pending.watch('state', state => {
      if (state === 'done' && pending.account != null) {
        resolve(pending.account)
      }
      if (state === 'error') reject(pending.error)
    })
  })
  const lobby = await approver.fetchLobby(pending.id)
  const { loginRequest } = lobby
  if (loginRequest == null) throw new Error('No login request')
  await loginRequest.approve()
  return await out
}

function keyTypes(account: EdgeAccount): string[] {
  return account.allKeys.map(info => info.type)
}

function localPath(id: string, file: string): string {
  return `local/${base58.stringify(base64.parse(id))}/${file}`
}

describe('openAppRepo', function () {
  this.timeout(15000)

  it('creates a child login and repo on a fresh account', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')
    const walletIds = [...account.activeWalletIds]

    const repo = await account.openAppRepo(VAULT, { create: true })
    expect(repo.type).equals(`account-repo:${VAULT}`)
    expect(account.allKeys.find(info => info.id === repo.id)?.type).equals(
      `account-repo:${VAULT}`
    )
    expect(account.activeWalletIds).deep.equals(walletIds)

    await repo.disklet.setText('items/one.json', '{"n":1}')
    expect(await repo.disklet.getText('items/one.json')).equals('{"n":1}')

    const tree = await dumpServerTree(world, account)
    expect(findDumps(tree, VAULT).length).equals(1)
  })

  it('reopens the same repo without create', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')
    const repo = await account.openAppRepo(VAULT, { create: true })
    await repo.disklet.setText('items/one.json', '{"n":1}')

    const again = await account.openAppRepo(VAULT)
    expect(again.id).equals(repo.id)
    expect(await again.disklet.getText('items/one.json')).equals('{"n":1}')
  })

  it('serializes concurrent creates of one app ID', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')

    const [a, b] = await Promise.all([
      account.openAppRepo(VAULT, { create: true }),
      account.openAppRepo(VAULT, { create: true })
    ])
    expect(a.id).equals(b.id)
    await a.disklet.setText('shared.txt', 'one file')
    expect(await b.disklet.getText('shared.txt')).equals('one file')

    const tree = await dumpServerTree(world, account)
    expect(findDumps(tree, VAULT).length).equals(1)
    expect(
      keyTypes(account).filter(type => type === `account-repo:${VAULT}`)
    ).has.length(1)
  })

  it('keeps both logins when two app IDs are created at once', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')

    const [a, b] = await Promise.all([
      account.openAppRepo('com.example.a', { create: true }),
      account.openAppRepo('com.example.b', { create: true })
    ])
    expect(a.id).not.equals(b.id)
    expect(keyTypes(account)).includes('account-repo:com.example.a')
    expect(keyTypes(account)).includes('account-repo:com.example.b')

    // Offline, only the local stash can answer, so a save that dropped
    // either login fails here:
    await world.goOffline()
    expect((await account.openAppRepo('com.example.a')).id).equals(a.id)
    expect((await account.openAppRepo('com.example.b')).id).equals(b.id)
    await world.goOffline(false)
  })

  it('runQueued runs one key at a time', async function () {
    const queues = new Map<string, Promise<unknown>>()
    const order: string[] = []
    let releaseFirst: () => void = () => {}

    const first = runQueued(queues, 'k', async () => {
      order.push('first start')
      await new Promise<void>(resolve => {
        releaseFirst = resolve
      })
      order.push('first end')
      throw new Error('boom')
    })
    const second = runQueued(queues, 'k', async () => {
      order.push('second start')
      return 2
    })
    const other = runQueued(queues, 'j', async () => {
      order.push('other')
      return 'j'
    })

    await snooze(10)
    expect(order).deep.equals(['first start', 'other'])
    expect(await other).equals('j')

    releaseFirst()
    await expectRejection(first, 'Error: boom')
    expect(await second).equals(2)
    expect(order).deep.equals([
      'first start',
      'other',
      'first end',
      'second start'
    ])

    await snooze(0)
    expect(queues.size).equals(0)
  })

  it('shares the repo with a second device', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const contextA = await world.makeEdgeContext(edgeOptions)
    const accountA = await makeUser(contextA, 'alice')
    const repoA = await accountA.openAppRepo(VAULT, { create: true })
    await repoA.disklet.setText('items/one.json', 'from A')
    await repoA.sync()

    const contextB = await world.makeEdgeContext(edgeOptions)
    const accountB = await contextB.loginWithPassword('alice', PASSWORD)
    const repoB = await accountB.openAppRepo(VAULT)
    await repoB.sync()
    expect(repoB.id).equals(repoA.id)
    expect(await repoB.disklet.getText('items/one.json')).equals('from A')
  })

  it('catches up a repo an earlier login left mounted', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const contextA = await world.makeEdgeContext(edgeOptions)
    const accountA = await makeUser(contextA, 'alice')
    const repoA = await accountA.openAppRepo(VAULT, { create: true })
    await repoA.disklet.setText('one.txt', 'from A')
    await repoA.sync()
    await accountA.logout()

    const contextB = await world.makeEdgeContext(edgeOptions)
    const accountB = await contextB.loginWithPassword('alice', PASSWORD)
    const repoB = await accountB.openAppRepo(VAULT)
    await repoB.disklet.setText('two.txt', 'from B')
    await repoB.sync()

    // The repo is still mounted in context A, from the first login:
    const againA = await contextA.loginWithPassword('alice', PASSWORD)
    const reopened = await againA.openAppRepo(VAULT)
    expect(reopened.id).equals(repoA.id)
    expect(await reopened.disklet.getText('two.txt')).equals('from B')
  })

  it('rejects a missing login without create', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'bob')

    await expectRejection(
      account.openAppRepo('com.example.missing'),
      'Error: No login for app com.example.missing under this account'
    )
    const tree = await dumpServerTree(world, account)
    expect(findDumps(tree, 'com.example.missing')).has.length(0)
  })

  it('adds a repo to an existing login only with create', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)

    await expectRejection(
      account.openAppRepo('test-child-child'),
      'Error: No storage repo for app test-child-child'
    )
    const repo = await account.openAppRepo('test-child-child', {
      create: true
    })
    expect(repo.type).equals('account-repo:test-child-child')

    const again = await account.openAppRepo('test-child-child')
    expect(again.id).equals(repo.id)
  })

  it('refuses every open in duress mode, as for an app never set up', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')
    const missing = `Error: No login for app ${VAULT} under this account`
    const offline = 'NetworkError: Could not reach the auth server: /v2/login'
    await expectRejection(account.openAppRepo(VAULT), missing)

    // Offline, a never-set-up app rejects with the refresh error:
    await world.goOffline()
    await expectRejection(account.openAppRepo(VAULT), offline)
    await expectRejection(account.openAppRepo(VAULT, { create: true }), offline)
    await world.goOffline(false)

    await account.changePin({ pin: '0000', forDuressAccount: true })
    const before = countLogins(await dumpServerTree(world, account))
    await account.logout()

    const duressAccount = await context.loginWithPIN('alice', '0000')
    expect(duressAccount.isDuressAccount).equals(true)
    await expectRejection(duressAccount.openAppRepo(VAULT), missing)
    await expectRejection(
      duressAccount.openAppRepo(VAULT, { create: true }),
      missing
    )

    // Offline, the duress refusal is that same refresh error:
    await world.goOffline()
    await expectRejection(duressAccount.openAppRepo(VAULT), offline)
    await expectRejection(
      duressAccount.openAppRepo(VAULT, { create: true }),
      offline
    )
    await world.goOffline(false)
    await duressAccount.logout()

    const mainAccount = await context.loginWithPIN('alice', '1111')
    const tree = await dumpServerTree(world, mainAccount)
    expect(countLogins(tree)).equals(before)
    expect(findDumps(tree, VAULT)).has.length(0)
    expect(findDumps(tree, `${VAULT}.duress`)).has.length(0)
  })

  it('refuses in duress mode when the app has its own duress login', async function () {
    this.timeout(30000)
    const world = await makeFakeEdgeWorld([], quiet)
    const edgeContext = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(edgeContext, 'alice')

    // The vault app sets up its own duress PIN, so it has its own
    // `.duress` login:
    const vaultContext = await world.makeEdgeContext({
      apiKey: '',
      appId: VAULT
    })
    const vaultAccount = await edgeLogin(vaultContext, account)
    await vaultAccount.changePin({ pin: '0000', forDuressAccount: true })
    await vaultAccount.logout()

    await account.changePin({ pin: '0000', forDuressAccount: true })
    const before = countLogins(await dumpServerTree(world, account))
    expect(
      findDumps(await dumpServerTree(world, account), `${VAULT}.duress`)
    ).has.length(1)
    await account.logout()

    // Edge's duress session never reaches the vault's duress repo:
    const duressAccount = await edgeContext.loginWithPIN('alice', '0000')
    expect(duressAccount.isDuressAccount).equals(true)
    const missing = `Error: No login for app ${VAULT} under this account`
    await expectRejection(duressAccount.openAppRepo(VAULT), missing)
    await expectRejection(
      duressAccount.openAppRepo(VAULT, { create: true }),
      missing
    )
    await duressAccount.logout()

    // The vault's duress session never reaches anything, its own
    // account's repo included:
    const vaultDuress = await vaultContext.loginWithPIN('alice', '0000')
    expect(vaultDuress.isDuressAccount).equals(true)
    await expectRejection(
      vaultDuress.openAppRepo(VAULT, { create: true }),
      missing
    )
    await expectRejection(
      vaultDuress.openAppRepo(OTHER, { create: true }),
      `Error: No login for app ${OTHER} under this account`
    )
    await vaultDuress.logout()

    const mainAccount = await edgeContext.loginWithPIN('alice', '1111')
    const tree = await dumpServerTree(world, mainAccount)
    expect(countLogins(tree)).equals(before)
    expect(findDumps(tree, `${VAULT}.duress`)).has.length(1)
  })

  it('refuses in duress mode though the real repo exists', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')
    const real = await account.openAppRepo(VAULT, { create: true })
    await real.disklet.setText('items/one.json', 'secret')
    await real.sync()
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const before = countLogins(await dumpServerTree(world, account))
    await account.logout()

    const duressAccount = await context.loginWithPIN('alice', '0000')
    expect(duressAccount.isDuressAccount).equals(true)
    const missing = `Error: No login for app ${VAULT} under this account`
    await expectRejection(duressAccount.openAppRepo(VAULT), missing)
    await expectRejection(
      duressAccount.openAppRepo(VAULT, { create: true }),
      missing
    )

    // Offline, though the real repo is in the local stash, the duress
    // refusal is the refresh error a never-set-up app gets:
    await world.goOffline()
    await expectRejection(
      duressAccount.openAppRepo(VAULT),
      'NetworkError: Could not reach the auth server: /v2/login'
    )
    await world.goOffline(false)
    await duressAccount.logout()

    // Normal mode is unchanged:
    const mainAccount = await context.loginWithPIN('alice', '1111')
    expect(mainAccount.isDuressAccount).equals(false)
    const reopened = await mainAccount.openAppRepo(VAULT)
    expect(reopened.id).equals(real.id)
    expect(await reopened.disklet.getText('items/one.json')).equals('secret')

    const tree = await dumpServerTree(world, mainAccount)
    expect(countLogins(tree)).equals(before)
    expect(findDumps(tree, VAULT)).has.length(1)
    expect(findDumps(tree, `${VAULT}.duress`)).has.length(0)
  })

  it('never reaches a sibling app from a child-app account', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const edgeContext = await world.makeEdgeContext(edgeOptions)
    const edgeAccount = await makeUser(edgeContext, 'carol')
    await edgeAccount.openAppRepo(OTHER, { create: true })

    const vaultContext = await world.makeEdgeContext({
      apiKey: '',
      appId: VAULT
    })
    const vaultAccount = await edgeLogin(vaultContext, edgeAccount)
    expect(vaultAccount.appId).equals(VAULT)

    await expectRejection(
      vaultAccount.openAppRepo(OTHER),
      `Error: No login for app ${OTHER} under this account`
    )
    await expectRejection(
      vaultAccount.openAppRepo(OTHER, { create: true }),
      `Error: No login for app ${OTHER} under this account`
    )

    const tree = await dumpServerTree(world, edgeAccount)
    expect(findDumps(tree, OTHER)).has.length(1)
    const [vaultLogin] = findDumps(tree, VAULT)
    expect(vaultLogin.children ?? []).has.length(0)
  })

  it('refuses to create from a root session in a child app', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const edgeContext = await world.makeEdgeContext(edgeOptions)
    await (await makeUser(edgeContext, 'frank')).logout()

    // A password login holds the root's key, not the app login's:
    const context = await world.makeEdgeContext({ apiKey: '', appId: VAULT })
    const account = await context.loginWithPassword('frank', PASSWORD)
    expect(account.appId).equals(VAULT)
    await expectRejection(
      account.openAppRepo('com.example.new', { create: true }),
      'Error: This session cannot create a login for app com.example.new'
    )
  })

  it('rejects bad app IDs', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')

    await expectRejection(
      account.openAppRepo('', { create: true }),
      'TypeError: Invalid app ID ""'
    )
    await expectRejection(
      account.openAppRepo(`${VAULT}.duress`, { create: true }),
      `TypeError: Invalid app ID "${VAULT}.duress"`
    )
  })

  it('is not available with hideKeys', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...edgeOptions,
      hideKeys: true
    })
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    expect(() => account.disklet).throw()
    await expectRejection(
      account.openAppRepo(VAULT, { create: true }),
      'Error: Not available when `hideKeys` is enabled'
    )
  })

  it('syncs in the background with the account', async function () {
    this.timeout(100000)
    const world = await makeFakeEdgeWorld([], quiet)
    const contextA = await world.makeEdgeContext(edgeOptions)
    const accountA = await makeUser(contextA, 'alice')
    const repoA = await accountA.openAppRepo(VAULT, { create: true })
    const accountFiles = await accountA.disklet.list()
    const walletIds = [...accountA.activeWalletIds]

    const contextB = await world.makeEdgeContext(edgeOptions)
    const accountB = await contextB.loginWithPassword('alice', PASSWORD)
    const repoB = await accountB.openAppRepo(VAULT)
    await repoB.disklet.setText('items/background.json', 'from B')
    await repoB.sync()

    let text: string | undefined
    for (let i = 0; i < 95 && text == null; ++i) {
      try {
        text = await repoA.disklet.getText('items/background.json')
      } catch (error: unknown) {
        await snooze(1000)
      }
    }
    expect(text).equals('from B')
    expect(await accountA.disklet.list()).deep.equals(accountFiles)
    expect(accountA.activeWalletIds).deep.equals(walletIds)
  })

  it('findAppLogin stays within the parent subtree', function () {
    const id = (n: number): Uint8Array => new Uint8Array(32).fill(n)
    const login = (
      n: number,
      appId: string,
      children: LoginStash[] = []
    ): LoginStash => ({
      appId,
      loginId: id(n),
      pendingVouchers: [],
      children
    })
    const tree = login(1, '', [
      login(2, 'com.example.sibling', [login(3, 'com.example.target')]),
      login(4, 'com.example.parent', [
        login(5, 'com.example.inside'),
        login(6, 'com.example.twin')
      ]),
      login(7, 'com.example.twin')
    ])

    // A sibling's child is out of reach:
    expect(findAppLogin(tree, id(4), 'com.example.target')).deep.equals({
      type: 'unreachable'
    })
    expect(findAppLogin(tree, id(4), 'com.example.sibling')).deep.equals({
      type: 'unreachable'
    })

    // Inside the subtree, including the parent itself:
    const inside = findAppLogin(tree, id(4), 'com.example.inside')
    expect(inside.type).equals('found')
    if (inside.type === 'found') expect(inside.stash.loginId).deep.equals(id(5))
    const self = findAppLogin(tree, id(4), 'com.example.parent')
    if (self.type !== 'found') throw new Error('Parent not found')
    expect(self.stash.loginId).deep.equals(id(4))

    // Nowhere:
    expect(findAppLogin(tree, id(4), 'com.example.none')).deep.equals({
      type: 'missing'
    })

    // Inside, but a tree-wide search lands elsewhere first:
    expect(findAppLogin(tree, id(1), 'com.example.twin').type).equals('found')
    const twinTree = login(1, '', [
      login(7, 'com.example.twin'),
      login(4, 'com.example.parent', [login(6, 'com.example.twin')])
    ])
    expect(findAppLogin(twinTree, id(4), 'com.example.twin')).deep.equals({
      type: 'unreachable'
    })
  })

  it("opens the account's own repo on a cold login", async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext({ apiKey: '', appId: VAULT })
    const created = await makeUser(context, 'alice')
    await created.logout()

    const context2 = await world.makeEdgeContext({ apiKey: '', appId: VAULT })
    const account = await context2.loginWithPassword('alice', PASSWORD)
    const repo = await account.openAppRepo(VAULT)
    expect(repo.id).equals(account.id)
    expect(repo.type).equals(`account-repo:${VAULT}`)
  })

  describe('warm login', function () {
    beforeEach(function () {
      fakePluginTestConfig.builtinTokensGate = undefined
      fakePluginTestConfig.engineGate = undefined
      walletCacheLoaderHooks.onAccountSeed = undefined
      walletCacheLoaderHooks.onBulkSeed = undefined
      walletCacheLoaderHooks.onFallbackSeed = undefined
      fakeWorldTestConfig.readGate = undefined
      fakeWorldTestConfig.writeGate = undefined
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
      accountCacheSaverConfig.throttleMs = 5000
    })

    it("waits for the boot to mount the account's own repo", async function () {
      this.timeout(15000)
      const world = await makeFakeEdgeWorld([], quiet)
      const context = await world.makeEdgeContext({
        apiKey: '',
        appId: VAULT,
        plugins: { fakecoin: true }
      })
      const account = await makeUser(context, 'alice')
      await snooze(SAVE_WAIT_MS)

      // Capture the local cache files a real device would still have:
      const extraFiles: { [path: string]: string } = {}
      for (const path of ACCOUNT_CACHE_FILES) {
        try {
          extraFiles[localPath(account.id, path)] =
            await account.localDisklet.getText(path)
        } catch (error: unknown) {}
      }
      expect(Object.keys(extraFiles)).has.length.greaterThan(0)
      await account.logout()

      // A fresh process: a new Redux store with no storage wallets:
      const context2 = await world.makeEdgeContext({
        apiKey: '',
        appId: VAULT,
        plugins: { fakecoin: true },
        extraFiles
      })
      const { gate, release } = createEngineGate()
      fakePluginTestConfig.builtinTokensGate = gate
      const account2 = await context2.loginWithPassword('alice', PASSWORD)

      let settled = false
      const opening = account2.openAppRepo(VAULT).then(repo => {
        settled = true
        return repo
      })
      await snooze(RACE_WAIT_MS)
      expect(settled).equals(false)

      release()
      const repo = await opening
      expect(repo.id).equals(account.id)
      await repo.disklet.setText('warm.txt', 'same repo')
      expect(await account2.disklet.getText('warm.txt')).equals('same repo')
      await account2.sync()
    })
  })

  it('PIN-logs in to the login the open created', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const edgeContext = await world.makeEdgeContext(edgeOptions)
    const vaultContext = await world.makeEdgeContext({
      apiKey: '',
      appId: VAULT
    })

    // The root has no PIN login, so only the new login's own key works:
    const dave = await makeUser(edgeContext, 'dave')
    await dave.changePin({ enableLogin: false })
    const daveRepo = await dave.openAppRepo(VAULT, { create: true })
    await dave.logout()
    await (await vaultContext.loginWithPassword('dave', PASSWORD)).logout()
    const davePin = await vaultContext.loginWithPIN('dave', '1111')
    expect(davePin.id).equals(daveRepo.id)
  })

  it('reopens a held repo offline, but never creates', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await makeUser(context, 'alice')
    const repo = await account.openAppRepo(VAULT, { create: true })
    await repo.disklet.setText('items/one.json', 'offline')
    await repo.sync()

    await world.goOffline()
    const offline = await account.openAppRepo(VAULT)
    expect(offline.id).equals(repo.id)
    expect(await offline.disklet.getText('items/one.json')).equals('offline')
    await expectRejection(
      account.openAppRepo('com.example.missing', { create: true }),
      'NetworkError: Could not reach the auth server: /v2/login'
    )

    await world.goOffline(false)
    expect((await account.openAppRepo(VAULT)).id).equals(repo.id)
    const tree = await dumpServerTree(world, account)
    expect(findDumps(tree, 'com.example.missing')).has.length(0)
  })
})
