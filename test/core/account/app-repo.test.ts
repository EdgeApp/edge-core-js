import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { base16, base64 } from 'rfc4648'
import { onMethod } from 'yaob'

import { ACCOUNT_CACHE_FILES } from '../../../src/core/account/account-cache-file'
import { accountPixieConfig } from '../../../src/core/account/account-pixie-config'
import { findAppLogin } from '../../../src/core/account/app-repo'
import { fakeServerTestConfig } from '../../../src/core/fake/fake-server'
import { LoginStash } from '../../../src/core/login/login-stash'
import {
  EdgeAccount,
  EdgeAppRepo,
  EdgeContext,
  EdgeFakeWorld,
  makeFakeEdgeWorld
} from '../../../src/index'
import { snooze } from '../../../src/util/snooze'
import { expectRejection } from '../../expect-rejection'
import {
  createEngineGate,
  fakePluginTestConfig
} from '../../fake/fake-currency-plugin'
import {
  localPath,
  RACE_WAIT_MS,
  resetCacheTestHooks,
  SAVE_WAIT_MS,
  waitForEdgeLogin
} from '../../fake/fake-test-helpers'
import { fakeUser } from '../../fake/fake-user'

const VAULT = 'com.example.vault'
const edgeOptions = { apiKey: '', appId: '' }
const fakecoinOptions = { ...edgeOptions, plugins: { fakecoin: true } }
const vaultOptions = { apiKey: '', appId: VAULT }
const vaultFakecoinOptions = { ...vaultOptions, plugins: { fakecoin: true } }
const quiet = { onLog() {} }

const OTHER = 'com.example.other'
const SUB = 'com.example.sub'
const AIRBITZ = 'co.airbitz.wallet'
const PASSWORD = 'Correct-Horse-9'
const OFFLINE = 'NetworkError: Could not reach the auth server: /v2/login'

// A repo sync's errors. The fake server's 503 also names a random
// sync server and the repo, so only its end is fixed:
const SYNC_FAILED = /failed 503: \{"msg":"Fake sync failure"\}$/
const SYNC_OFFLINE = 'Error: Fake network error'

// A fast account sync loop, so background-sync cases run in moments:
const FAST_SYNC_MS = 50

// The pixie timers as the library sets them, for the hooks to restore:
const defaultPixieConfig = { ...accountPixieConfig }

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

/** Logs `fakeUser` in by PIN, which skips the password's scrypt. */
async function pinLogin(context: EdgeContext): Promise<EdgeAccount> {
  return await context.loginWithPIN(fakeUser.username, fakeUser.pin)
}

/** Logs a child-app context in through Edge login, approved by `approver`. */
async function edgeLogin(
  context: EdgeContext,
  approver: EdgeAccount
): Promise<EdgeAccount> {
  const pending = await context.requestEdgeLogin()
  const out = waitForEdgeLogin(pending)
  const lobby = await approver.fetchLobby(pending.id)
  const { loginRequest } = lobby
  if (loginRequest == null) throw new Error('No login request')
  await loginRequest.approve()
  return await out
}

function keyTypes(account: EdgeAccount): string[] {
  return account.allKeys.map(info => info.type)
}

/**
 * The account's currency wallet lists. A key that entered the state's
 * `currencyWalletIds` would show in one of these.
 */
function walletLists(account: EdgeAccount): {
  active: string[]
  archived: string[]
} {
  return {
    active: [...account.activeWalletIds],
    archived: [...account.archivedWalletIds]
  }
}

/** The fake sync server's name for a repo: its sync key in hex. */
async function syncKeyOf(
  account: EdgeAccount,
  walletId: string
): Promise<string> {
  const keys: { syncKey?: string } = await account.getRawPrivateKey(walletId)
  if (keys.syncKey == null) throw new Error(`No sync key for ${walletId}`)
  return base16.stringify(base64.parse(keys.syncKey)).toLowerCase()
}

/** Resolves with the message a promise rejects with. */
async function rejectionOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error: unknown) {
    return String(error)
  }
  throw new Error('Expected a rejection')
}

/** Polls a file until it reads, and fails with the last read error. */
async function pollText(
  repo: { disklet: { getText: (path: string) => Promise<string> } },
  path: string,
  timeoutMs: number
): Promise<string> {
  let lastError: unknown
  for (const end = Date.now() + timeoutMs; Date.now() < end; ) {
    try {
      return await repo.disklet.getText(path)
    } catch (error: unknown) {
      lastError = error
      await snooze(FAST_SYNC_MS)
    }
  }
  throw new Error(`Never read ${path}: ${String(lastError)}`)
}

/**
 * Holds every sync of one repo on the fake sync server until
 * `release`. `held` resolves once the first of them arrives.
 */
function holdRepoSync(syncKey: string): {
  held: Promise<void>
  release: () => void
} {
  const { gate, release } = createEngineGate()
  let reached: () => void = () => {}
  const held = new Promise<void>(resolve => {
    reached = resolve
  })
  fakeServerTestConfig.holdSync = key => {
    if (key !== syncKey) return
    reached()
    return gate
  }
  return { held, release }
}

describe('openAppRepo', function () {
  this.timeout(15000)

  it('creates a child login and repo on a fresh account', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(fakecoinOptions)
    const account = await makeUser(context, 'alice')
    await account.createCurrencyWallet('wallet:fakecoin')
    const lists = walletLists(account)
    expect(lists.active).has.length(1)

    const repo = await account.openAppRepo(VAULT, { create: true })
    expect(repo.type).equals(`account-repo:${VAULT}`)
    expect(account.allKeys.find(info => info.id === repo.id)?.type).equals(
      `account-repo:${VAULT}`
    )
    expect(walletLists(account)).deep.equals(lists)

    await repo.disklet.setText('items/one.json', '{"n":1}')
    expect(await repo.disklet.getText('items/one.json')).equals('{"n":1}')

    const tree = await dumpServerTree(world, account)
    expect(findDumps(tree, VAULT).length).equals(1)
  })

  it('reopens the same repo without create', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await pinLogin(context)
    const repo = await account.openAppRepo(VAULT, { create: true })
    await repo.disklet.setText('items/one.json', '{"n":1}')

    const again = await account.openAppRepo(VAULT)
    expect(again).equals(repo)
    expect(await again.disklet.getText('items/one.json')).equals('{"n":1}')
  })

  it('closes its repos once the account logs out', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await pinLogin(context)
    const repo = await account.openAppRepo(VAULT, { create: true })
    let closed = false
    onMethod.call(repo, 'close', () => {
      closed = true
    })

    // Another context's login, whose account ID may be the same:
    const other = await pinLogin(await world.makeEdgeContext(edgeOptions))
    const otherRepo = await other.openAppRepo(VAULT)

    await account.logout()
    expect(closed).equals(true)
    await expectRejection(
      repo.sync(),
      "TypeError: Cannot call method 'sync' of closed proxy"
    )
    await otherRepo.sync()
  })

  it('serializes concurrent creates of one app ID', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await pinLogin(context)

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
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await pinLogin(context)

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

  it('shares the repo with a second device', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(edgeOptions)
    const accountA = await pinLogin(contextA)
    const repoA = await accountA.openAppRepo(VAULT, { create: true })
    await repoA.disklet.setText('items/one.json', 'from A')
    await repoA.sync()

    const contextB = await world.makeEdgeContext(edgeOptions)
    const accountB = await pinLogin(contextB)
    const repoB = await accountB.openAppRepo(VAULT)
    await repoB.sync()
    expect(repoB.id).equals(repoA.id)
    expect(await repoB.disklet.getText('items/one.json')).equals('from A')
  })

  it('catches up a repo an earlier login left mounted', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(edgeOptions)
    const accountA = await pinLogin(contextA)
    const repoA = await accountA.openAppRepo(VAULT, { create: true })
    await repoA.disklet.setText('one.txt', 'from A')
    await repoA.sync()
    await accountA.logout()

    const contextB = await world.makeEdgeContext(edgeOptions)
    const accountB = await pinLogin(contextB)
    const repoB = await accountB.openAppRepo(VAULT)
    await repoB.disklet.setText('two.txt', 'from B')
    await repoB.sync()

    // The repo is still mounted in context A, from the first login:
    const againA = await pinLogin(contextA)
    const reopened = await againA.openAppRepo(VAULT)
    expect(reopened.id).equals(repoA.id)
    expect(await reopened.disklet.getText('two.txt')).equals('from B')
  })

  it('finds a login another device created after this one logged in', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(edgeOptions)
    const accountA = await pinLogin(contextA)
    const contextB = await world.makeEdgeContext(edgeOptions)
    const accountB = await pinLogin(contextB)

    // B's stash predates the login, so only the open's refresh finds it:
    const repoA = await accountA.openAppRepo(VAULT, { create: true })
    await repoA.disklet.setText('items/one.json', 'from A')
    await repoA.sync()

    const repoB = await accountB.openAppRepo(VAULT, { create: true })
    await repoB.sync()
    expect(repoB.id).equals(repoA.id)
    expect(await repoB.disklet.getText('items/one.json')).equals('from A')
    const tree = await dumpServerTree(world, accountA)
    expect(findDumps(tree, VAULT)).has.length(1)
  })

  describe('a repo an earlier login left mounted', function () {
    afterEach(function () {
      fakeServerTestConfig.failingSyncKeys = undefined
      fakeServerTestConfig.holdSync = undefined
    })

    /**
     * Device A opens the repo and logs out, device B writes a file,
     * and A logs in again with the repo still mounted.
     */
    async function makeStaleMount(): Promise<{
      world: EdgeFakeWorld
      contextA: EdgeContext
      againA: EdgeAccount
      repoB: EdgeAppRepo
      repoId: string
      syncKey: string
    }> {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const contextA = await world.makeEdgeContext(edgeOptions)
      const accountA = await pinLogin(contextA)
      const repoA = await accountA.openAppRepo(VAULT, { create: true })
      await repoA.disklet.setText('one.txt', 'from A')
      await repoA.sync()
      const syncKey = await syncKeyOf(accountA, repoA.id)
      await accountA.logout()

      const contextB = await world.makeEdgeContext(edgeOptions)
      const accountB = await pinLogin(contextB)
      const repoB = await accountB.openAppRepo(VAULT)
      await repoB.disklet.setText('two.txt', 'from B')
      await repoB.sync()

      const againA = await pinLogin(contextA)
      return { world, contextA, againA, repoB, repoId: repoA.id, syncKey }
    }

    it('skips the catch-up when the refresh fails', async function () {
      const { world, againA, repoId } = await makeStaleMount()

      await world.goOffline()
      const reopened = await againA.openAppRepo(VAULT)
      expect(reopened.id).equals(repoId)
      expect(await reopened.disklet.getText('one.txt')).equals('from A')
      await expectRejection(reopened.disklet.getText('two.txt'))
      await world.goOffline(false)
    })

    it('reports a failed catch-up and still opens', async function () {
      const { contextA, againA, repoId, syncKey } = await makeStaleMount()
      const errors: unknown[] = []
      contextA.on('error', error => errors.push(error))

      fakeServerTestConfig.failingSyncKeys = [syncKey]
      const reopened = await againA.openAppRepo(VAULT)
      expect(reopened.id).equals(repoId)
      expect(await reopened.disklet.getText('one.txt')).equals('from A')
      expect(errors).has.length(1)
    })

    it('reports nothing when the account logs out during the catch-up', async function () {
      const { contextA, againA, repoB, syncKey } = await makeStaleMount()
      const errors: unknown[] = []
      contextA.on('error', error => errors.push(error))

      // Device B's sync holds the repo's sync queue, so the open's
      // catch-up waits in line behind it until after the logout:
      const { held, release } = holdRepoSync(syncKey)
      const syncingB = repoB.sync()
      await held
      const opening = againA.openAppRepo(VAULT)
      await snooze(RACE_WAIT_MS)
      await againA.logout()
      release()
      await syncingB
      await expectRejection(opening, 'Error: The account was logged out')
      await snooze(RACE_WAIT_MS)
      expect(errors.map(String)).deep.equals([])
    })
  })

  describe('a repo this device never pulled', function () {
    afterEach(function () {
      fakeServerTestConfig.failingSyncKeys = undefined
      fakeServerTestConfig.holdSync = undefined
    })

    /** Device A makes the repo and a file; B logs in, never opening it. */
    async function makeUnpulledRepo(): Promise<{
      world: EdgeFakeWorld
      repoA: EdgeAppRepo
      contextB: EdgeContext
      accountB: EdgeAccount
      repoId: string
      syncKey: string
    }> {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const contextA = await world.makeEdgeContext(edgeOptions)
      const accountA = await pinLogin(contextA)
      const repoA = await accountA.openAppRepo(VAULT, { create: true })
      await repoA.disklet.setText('one.txt', 'from A')
      await repoA.sync()

      const contextB = await world.makeEdgeContext(edgeOptions)
      const accountB = await pinLogin(contextB)
      const syncKey = await syncKeyOf(accountA, repoA.id)
      return { world, repoA, contextB, accountB, repoId: repoA.id, syncKey }
    }

    it('rejects a retry whose sync fails again', async function () {
      const { accountB, repoId, syncKey } = await makeUnpulledRepo()

      fakeServerTestConfig.failingSyncKeys = [syncKey]
      expect(await rejectionOf(accountB.openAppRepo(VAULT))).matches(
        SYNC_FAILED
      )
      expect(await rejectionOf(accountB.openAppRepo(VAULT))).matches(
        SYNC_FAILED
      )

      fakeServerTestConfig.failingSyncKeys = undefined
      const repo = await accountB.openAppRepo(VAULT)
      expect(repo.id).equals(repoId)
      expect(await repo.disklet.getText('one.txt')).equals('from A')
    })

    it('rejects an open whose account logs out while it mounts', async function () {
      const { accountB, syncKey } = await makeUnpulledRepo()
      const { held, release } = holdRepoSync(syncKey)

      // The first sync is in flight when the account logs out:
      const opening = accountB.openAppRepo(VAULT)
      await held
      await accountB.logout()
      release()
      await expectRejection(opening, 'Error: The account was logged out')
    })

    it('rejects an open whose account logs out while its first sync waits', async function () {
      const { repoA, contextB, accountB, syncKey } = await makeUnpulledRepo()
      const errors: unknown[] = []
      contextB.on('error', error => errors.push(error))

      // Device A's sync holds the repo's sync queue, so the open's
      // first sync waits in line behind it until after the logout:
      const { held, release } = holdRepoSync(syncKey)
      const syncingA = repoA.sync()
      await held
      const opening = accountB.openAppRepo(VAULT)
      await snooze(RACE_WAIT_MS)
      await accountB.logout()
      release()
      await syncingA
      await expectRejection(opening, 'Error: The account was logged out')
      await snooze(RACE_WAIT_MS)
      expect(errors.map(String)).deep.equals([])
    })

    it('rejects an offline retry', async function () {
      const { world, accountB, repoId } = await makeUnpulledRepo()

      // The refresh fails too, but the stash holds the repo, so the
      // open goes on, and its sync is what fails:
      await world.goOffline()
      await expectRejection(accountB.openAppRepo(VAULT), SYNC_OFFLINE)
      await expectRejection(accountB.openAppRepo(VAULT), SYNC_OFFLINE)

      await world.goOffline(false)
      const repo = await accountB.openAppRepo(VAULT)
      expect(repo.id).equals(repoId)
      expect(await repo.disklet.getText('one.txt')).equals('from A')
    })
  })

  it('rejects a missing login without create', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await pinLogin(context)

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
    const account = await pinLogin(context)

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

  it('adds a repo to an existing login from a root session in a child app', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      apiKey: '',
      appId: 'test-child'
    })

    // The root has the PIN login, so the session holds the root's key,
    // not the key of the logged-in app's login:
    const account = await pinLogin(context)
    expect(account.appId).equals('test-child')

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
    await expectRejection(account.openAppRepo(VAULT), missing)

    // Offline, a never-set-up app rejects with the refresh error:
    await world.goOffline()
    await expectRejection(account.openAppRepo(VAULT), OFFLINE)
    await expectRejection(account.openAppRepo(VAULT, { create: true }), OFFLINE)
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

    // An app ID normal mode refuses as invalid is refused the same way:
    await expectRejection(
      duressAccount.openAppRepo(AIRBITZ),
      `TypeError: Invalid app ID "${AIRBITZ}"`
    )

    // Offline, the duress refusal is that same refresh error:
    await world.goOffline()
    await expectRejection(duressAccount.openAppRepo(VAULT), OFFLINE)
    await expectRejection(
      duressAccount.openAppRepo(VAULT, { create: true }),
      OFFLINE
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
    const vaultContext = await world.makeEdgeContext(vaultOptions)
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
    await expectRejection(
      vaultDuress.openAppRepo(AIRBITZ, { create: true }),
      `TypeError: Invalid app ID "${AIRBITZ}"`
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
    await expectRejection(duressAccount.openAppRepo(VAULT), OFFLINE)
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

    const vaultContext = await world.makeEdgeContext(vaultOptions)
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

  it("refuses Edge's account repo type from a child-app session", async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const edgeContext = await world.makeEdgeContext(edgeOptions)
    const edgeAccount = await makeUser(edgeContext, 'dave')
    const vaultContext = await world.makeEdgeContext(vaultOptions)
    const vaultAccount = await edgeLogin(vaultContext, edgeAccount)

    // The session holds the vault login's key, so without the refusal
    // the create would plant a repo of Edge's account repo type:
    const invalid = `TypeError: Invalid app ID "${AIRBITZ}"`
    await expectRejection(
      vaultAccount.openAppRepo(AIRBITZ, { create: true }),
      invalid
    )
    await expectRejection(vaultAccount.openAppRepo(AIRBITZ), invalid)

    const tree = await dumpServerTree(world, edgeAccount)
    expect(findDumps(tree, AIRBITZ)).has.length(0)
    const [vaultLogin] = findDumps(tree, VAULT)
    expect(vaultLogin.children ?? []).has.length(0)
  })

  it('creates a login under a child login from its own session', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const edgeContext = await world.makeEdgeContext(edgeOptions)
    const edgeAccount = await makeUser(edgeContext, 'erin')
    const vaultContext = await world.makeEdgeContext(vaultOptions)
    const vaultAccount = await edgeLogin(vaultContext, edgeAccount)

    // The session holds the vault login's key, not the root's:
    const repo = await vaultAccount.openAppRepo(SUB, { create: true })
    expect(repo.type).equals(`account-repo:${SUB}`)
    expect((await vaultAccount.openAppRepo(SUB)).id).equals(repo.id)

    const tree = await dumpServerTree(world, edgeAccount)
    expect(findDumps(tree, SUB)).has.length(1)
    const [vaultLogin] = findDumps(tree, VAULT)
    expect(findDumps(vaultLogin, SUB)).has.length(1)
    await vaultAccount.logout()

    // With the root's PIN login off, only the PIN key the new login got
    // from the vault session's PIN, whose ID derives from the root's
    // username, can log in:
    await edgeAccount.changePin({ enableLogin: false })
    await edgeAccount.logout()
    const subContext = await world.makeEdgeContext({ apiKey: '', appId: SUB })
    await (await subContext.loginWithPassword('erin', PASSWORD)).logout()
    const subAccount = await subContext.loginWithPIN('erin', '1111')
    expect(subAccount.id).equals(repo.id)
  })

  it('refuses to create from a root session in a child app', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const edgeContext = await world.makeEdgeContext(edgeOptions)
    await (await makeUser(edgeContext, 'frank')).logout()

    // A password login holds the root's key, not the app login's:
    const context = await world.makeEdgeContext(vaultOptions)
    const account = await context.loginWithPassword('frank', PASSWORD)
    expect(account.appId).equals(VAULT)
    await expectRejection(
      account.openAppRepo('com.example.new', { create: true }),
      'Error: This session cannot create a login for app com.example.new'
    )
  })

  it('rejects bad app IDs', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await pinLogin(context)

    await expectRejection(
      account.openAppRepo('', { create: true }),
      'TypeError: Invalid app ID ""'
    )
    await expectRejection(
      account.openAppRepo(`${VAULT}.duress`, { create: true }),
      `TypeError: Invalid app ID "${VAULT}.duress"`
    )

    // Edge's own repo type under another app ID, which the account
    // would take for its own repo:
    await expectRejection(
      account.openAppRepo(AIRBITZ, { create: true }),
      `TypeError: Invalid app ID "${AIRBITZ}"`
    )
    const tree = await dumpServerTree(world, account)
    expect(findDumps(tree, AIRBITZ)).has.length(0)

    // The refusal left the queue free:
    const repo = await account.openAppRepo(VAULT, { create: true })
    expect(repo.type).equals(`account-repo:${VAULT}`)
  })

  it('is not available with hideKeys', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...edgeOptions,
      hideKeys: true
    })
    const account = await pinLogin(context)
    expect(() => account.disklet).throw()
    await expectRejection(
      account.openAppRepo(VAULT, { create: true }),
      'Error: Not available when `hideKeys` is enabled'
    )
  })

  describe('background sync', function () {
    beforeEach(function () {
      accountPixieConfig.dataSyncMs = FAST_SYNC_MS
    })

    afterEach(function () {
      Object.assign(accountPixieConfig, defaultPixieConfig)
      fakeServerTestConfig.failingSyncKeys = undefined
    })

    it('syncs in the background with the account', async function () {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const contextA = await world.makeEdgeContext(fakecoinOptions)
      const accountA = await pinLogin(contextA)
      const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
      const repoA = await accountA.openAppRepo(VAULT, { create: true })
      const accountFiles = await accountA.disklet.list()
      const lists = walletLists(accountA)
      expect(lists.active).includes(wallet.id)

      const contextB = await world.makeEdgeContext(edgeOptions)
      const accountB = await pinLogin(contextB)
      const repoB = await accountB.openAppRepo(VAULT)
      await repoB.disklet.setText('items/background.json', 'from B')
      await repoB.sync()

      // A change to the account's own repo too, so A's loop reloads:
      await accountB.disklet.setText('account.txt', 'from B')
      await accountB.sync()

      const text = await pollText(repoA, 'items/background.json', 5000)
      expect(text).equals('from B')
      expect(await pollText(accountA, 'account.txt', 5000)).equals('from B')
      await snooze(RACE_WAIT_MS)

      // Only B's account-repo file reached the account repo:
      expect(await accountA.disklet.list()).deep.equals({
        ...accountFiles,
        'account.txt': 'file'
      })
      expect(walletLists(accountA)).deep.equals(lists)
    })

    it("syncs app repos when the account's own repo fails to", async function () {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const contextA = await world.makeEdgeContext(edgeOptions)
      const accountA = await pinLogin(contextA)
      const repoA = await accountA.openAppRepo(VAULT, { create: true })
      const contextB = await world.makeEdgeContext(edgeOptions)
      const accountB = await pinLogin(contextB)
      const repoB = await accountB.openAppRepo(VAULT)

      // From here on, every sync of the account's own repo fails:
      fakeServerTestConfig.failingSyncKeys = [
        await syncKeyOf(accountA, accountA.id)
      ]
      await expectRejection(accountA.sync())

      // Let a loop pass fail on the account's repo first, so the read
      // below comes from a later pass:
      await snooze(RACE_WAIT_MS)
      await repoB.disklet.setText('items/background.json', 'from B')
      await repoB.sync()

      const text = await pollText(repoA, 'items/background.json', 5000)
      expect(text).equals('from B')
    })

    it("syncs the account's own repo when an app repo fails to", async function () {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const contextA = await world.makeEdgeContext(edgeOptions)
      const accountA = await pinLogin(contextA)
      const repoA = await accountA.openAppRepo(VAULT, { create: true })
      const contextB = await world.makeEdgeContext(edgeOptions)
      const accountB = await pinLogin(contextB)

      // From here on, every sync of the app repo fails:
      fakeServerTestConfig.failingSyncKeys = [
        await syncKeyOf(accountA, repoA.id)
      ]
      await expectRejection(repoA.sync())
      await accountB.disklet.setText('account.txt', 'from B')
      await accountB.sync()

      expect(await pollText(accountA, 'account.txt', 5000)).equals('from B')
    })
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
    const context = await world.makeEdgeContext(vaultOptions)
    const created = await makeUser(context, 'alice')
    await created.logout()

    const context2 = await world.makeEdgeContext(vaultOptions)
    const account = await context2.loginWithPassword('alice', PASSWORD)
    const repo = await account.openAppRepo(VAULT)
    expect(repo.id).equals(account.id)
    expect(repo.type).equals(`account-repo:${VAULT}`)
  })

  it("applies what the account's own repo pulls when it syncs", async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const contextA = await world.makeEdgeContext(vaultFakecoinOptions)
    const accountA = await makeUser(contextA, 'alice')
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    await accountA.sync()

    const contextB = await world.makeEdgeContext(vaultFakecoinOptions)
    const accountB = await contextB.loginWithPassword('alice', PASSWORD)
    const repoB = await accountB.openAppRepo(VAULT)
    expect(repoB.id).equals(accountB.id)
    expect(walletLists(accountB).active).includes(wallet.id)

    // Device A archives the wallet, and B pulls that through its repo:
    await accountA.changeWalletStates({ [wallet.id]: { archived: true } })
    await accountA.sync()
    await repoB.sync()
    expect(walletLists(accountB)).deep.equals({
      active: [],
      archived: [wallet.id]
    })
  })

  describe('warm login', function () {
    this.timeout(15000)

    beforeEach(function () {
      resetCacheTestHooks(50)
    })

    afterEach(function () {
      resetCacheTestHooks(5000)
      Object.assign(accountPixieConfig, defaultPixieConfig)
    })

    /**
     * Makes a vault account and its local cache, then returns a fresh
     * process's context that boots from that cache.
     */
    async function makeWarmContext(): Promise<{
      account: EdgeAccount
      context2: EdgeContext
    }> {
      const world = await makeFakeEdgeWorld([], quiet)
      const context = await world.makeEdgeContext(vaultFakecoinOptions)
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
        ...vaultFakecoinOptions,
        extraFiles
      })
      return { account, context2 }
    }

    it('rejects a held open when the account logs out', async function () {
      const { context2 } = await makeWarmContext()
      const { gate, release } = createEngineGate()
      fakePluginTestConfig.builtinTokensGate = gate
      const account2 = await context2.loginWithPassword('alice', PASSWORD)

      const opening = account2.openAppRepo(VAULT)
      await snooze(RACE_WAIT_MS)
      await account2.logout()
      await expectRejection(opening, 'Error: The account was logged out')

      // The open released the queue, so the next login's open runs:
      fakePluginTestConfig.builtinTokensGate = undefined
      release()
      const account3 = await context2.loginWithPassword('alice', PASSWORD)
      expect((await account3.openAppRepo(VAULT)).id).equals(account3.id)
    })

    it('rejects a held open when the boot fails', async function () {
      accountPixieConfig.bootRetryMs = 10
      const { context2 } = await makeWarmContext()
      const { gate, fail } = createEngineGate()
      fakePluginTestConfig.builtinTokensGate = gate
      const account2 = await context2.loginWithPassword('alice', PASSWORD)

      const opening = account2.openAppRepo(VAULT)
      await snooze(RACE_WAIT_MS)
      fail(new Error('Boot failed'))
      await expectRejection(opening, 'Error: Boot failed')

      // The open released the queue, so the next open settles:
      await expectRejection(account2.openAppRepo(VAULT), 'Error: Boot failed')
    })

    it("waits for the boot to mount the account's own repo", async function () {
      const { account, context2 } = await makeWarmContext()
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
    const vaultContext = await world.makeEdgeContext(vaultOptions)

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
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(edgeOptions)
    const account = await pinLogin(context)
    const repo = await account.openAppRepo(VAULT, { create: true })
    await repo.disklet.setText('items/one.json', 'offline')
    await repo.sync()

    await world.goOffline()
    const offline = await account.openAppRepo(VAULT)
    expect(offline.id).equals(repo.id)
    expect(await offline.disklet.getText('items/one.json')).equals('offline')
    await expectRejection(
      account.openAppRepo('com.example.missing', { create: true }),
      OFFLINE
    )

    await world.goOffline(false)
    expect((await account.openAppRepo(VAULT)).id).equals(repo.id)
    const tree = await dumpServerTree(world, account)
    expect(findDumps(tree, 'com.example.missing')).has.length(0)
  })

  describe('a repo this device synced in an earlier run', function () {
    afterEach(function () {
      fakeServerTestConfig.holdSync = undefined
    })

    /**
     * Device A makes the repo and a file. The dump carries both into a
     * new world, whose contexts start with the repo synced on disk but
     * not mounted, as an app launch finds it.
     */
    async function makeSyncedDisk(): Promise<{
      world: EdgeFakeWorld
      repoId: string
      syncKey: string
    }> {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const accountA = await pinLogin(await world.makeEdgeContext(edgeOptions))
      const repoA = await accountA.openAppRepo(VAULT, { create: true })
      await repoA.disklet.setText('one.txt', 'from A')
      await repoA.sync()
      const syncKey = await syncKeyOf(accountA, repoA.id)
      const user = await world.dumpFakeUser(accountA)
      return {
        world: await makeFakeEdgeWorld([user], quiet),
        repoId: repoA.id,
        syncKey
      }
    }

    it('opens offline from disk and reports its sync', async function () {
      const { world, repoId } = await makeSyncedDisk()
      const context = await world.makeEdgeContext(edgeOptions)
      const account = await pinLogin(context)
      // Let the boot's sync of the account's own repo finish online:
      await account.sync()
      const errors: unknown[] = []
      context.on('error', error => errors.push(error))

      await world.goOffline()
      const repo = await account.openAppRepo(VAULT)
      expect(repo.id).equals(repoId)
      expect(await repo.disklet.getText('one.txt')).equals('from A')
      for (const end = Date.now() + SAVE_WAIT_MS; Date.now() < end; ) {
        if (errors.length > 0) break
        await snooze(FAST_SYNC_MS)
      }
      expect(errors.map(String)).deep.equals([SYNC_OFFLINE])
      await world.goOffline(false)
    })

    it('opens at once and syncs in the background', async function () {
      const { world, repoId, syncKey } = await makeSyncedDisk()

      // Another device adds a file this disk lacks:
      const accountB = await pinLogin(await world.makeEdgeContext(edgeOptions))
      const repoB = await accountB.openAppRepo(VAULT)
      await repoB.disklet.setText('two.txt', 'from B')
      await repoB.sync()

      const account = await pinLogin(await world.makeEdgeContext(edgeOptions))
      const { held, release } = holdRepoSync(syncKey)

      const repo = await Promise.race([
        account.openAppRepo(VAULT),
        snooze(SAVE_WAIT_MS).then(() => undefined)
      ])
      if (repo == null) {
        release()
        throw new Error('The open waited for its sync')
      }
      await held
      expect(repo.id).equals(repoId)
      expect(await repo.disklet.getText('one.txt')).equals('from A')
      await expectRejection(repo.disklet.getText('two.txt'))

      release()
      expect(await pollText(repo, 'two.txt', SAVE_WAIT_MS)).equals('from B')
    })

    it('reports nothing when the account logs out before its sync', async function () {
      const { world, syncKey } = await makeSyncedDisk()
      const accountB = await pinLogin(await world.makeEdgeContext(edgeOptions))
      const repoB = await accountB.openAppRepo(VAULT)

      const context = await world.makeEdgeContext(edgeOptions)
      const account = await pinLogin(context)
      const errors: unknown[] = []
      context.on('error', error => errors.push(error))

      // Device B's sync holds the repo's sync queue, so the open's
      // background sync waits in line behind it until after the logout:
      const { held, release } = holdRepoSync(syncKey)
      const syncingB = repoB.sync()
      await held
      await account.openAppRepo(VAULT)
      await account.logout()
      release()
      await syncingB
      await snooze(RACE_WAIT_MS)
      expect(errors.map(String)).deep.equals([])
    })
  })
})
