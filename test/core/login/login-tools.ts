import { Disklet, justFiles, makeMemoryDisklet } from 'disklet'
import { base64 } from 'rfc4648'

import { getInternalStuff } from '../../../src/core/context/internal-api'
import { makeFakeWorld } from '../../../src/core/core'
import { DbLogin, FakeDb } from '../../../src/core/fake/fake-db'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import {
  decryptAllWalletInfos,
  makeKeyInfo,
  makeKeysKit
} from '../../../src/core/login/keys'
import {
  applyKit,
  decryptChildKey,
  searchTree
} from '../../../src/core/login/login'
import { getStashById } from '../../../src/core/login/login-selectors'
import {
  asLoginStash,
  LoginStash,
  updateStash
} from '../../../src/core/login/login-stash'
import { SessionKey } from '../../../src/core/login/login-types'
import { sendKeysConfig } from '../../../src/core/login/stored-keys'
import { ApiInput } from '../../../src/core/root-pixie'
import {
  EdgeAccount,
  EdgeContext,
  EdgeContextOptions,
  EdgeFakeUser,
  EdgeFakeWorld,
  EdgeWalletInfo,
  makeNodeIo
} from '../../../src/index'
import { EdgeKeyBox } from '../../../src/types/server-types'
import { encrypt } from '../../../src/util/crypto/crypto'
import { base58, utf8 } from '../../../src/util/encoding'
import { snooze } from '../../../src/util/snooze'
import { fakeUser } from '../../fake/fake-user'

/** One app on one device, with access to its internals. */
export interface TestDevice {
  ai: ApiInput
  context: EdgeContext
  disklet: Disklet
}

export interface TestWorld {
  db: FakeDb
  world: EdgeFakeWorld
  makeDevice: (
    opts?: Partial<EdgeContextOptions> & {
      cleanDevice?: boolean
      disklet?: Disklet
    }
  ) => Promise<TestDevice>
}

/** A username nothing in the fake world has yet. */
export const newUsername = 'js test 1'

/** The root login of the fake user. */
export const rootKey: SessionKey = {
  loginId: base64.parse(fakeUser.loginId),
  loginKey: base64.parse(fakeUser.loginKey)
}

/**
 * Creates a fake world without the bridge, so tests can reach the core's
 * internals and the server's database.
 */
export function makeTestWorld(users: EdgeFakeUser[] = [fakeUser]): TestWorld {
  let db: FakeDb | undefined
  fakeWorldTestConfig.onWorld = newDb => {
    db = newDb
  }
  const world = makeFakeWorld(
    { io: makeNodeIo('.'), nativeIo: {} },
    { onLog() {} },
    users
  )
  fakeWorldTestConfig.onWorld = undefined
  if (db == null) throw new Error('Missing fake database')

  return {
    db,
    world,
    async makeDevice(opts = {}) {
      const { disklet = makeMemoryDisklet(), ...rest } = opts
      fakeWorldTestConfig.disklet = disklet
      const context = await world.makeEdgeContext({
        apiKey: '',
        appId: '',
        ...rest
      })
      fakeWorldTestConfig.disklet = undefined
      const { _ai: ai } = getInternalStuff(context) as any
      return { ai, context, disklet }
    }
  }
}

/** Makes a world with one device, which has logged in. */
export async function setup(): Promise<
  TestWorld & { account: EdgeAccount; device: TestDevice }
> {
  const world = makeTestWorld()
  const device = await world.makeDevice()
  const account = await device.context.loginWithPIN(
    fakeUser.username,
    fakeUser.pin
  )
  return { ...world, account, device }
}

/** Call this after each test that uses the tools in this file. */
export function resetTestWorld(): void {
  fakeWorldTestConfig.disklet = undefined
  fakeWorldTestConfig.onFetch = undefined
  fakeWorldTestConfig.onFetched = undefined
  fakeWorldTestConfig.onWorld = undefined
}

/**
 * Creates a wallet with keys that depend only on the number.
 */
export async function addWallet(
  account: EdgeAccount,
  n: number
): Promise<string> {
  return await account.createWallet('wallet:test', makeTestKeys(n))
}

export function makeTestKeys(n: number): { [key: string]: string } {
  const dataKey = new Uint8Array(32).fill(n & 0xff)
  dataKey[0] = n >> 8
  const syncKey = new Uint8Array(20).fill(n & 0xff)
  syncKey[0] = n >> 8
  return {
    dataKey: base64.stringify(dataKey),
    syncKey: base64.stringify(syncKey),
    testKey: `test ${n}`
  }
}

/** Lists the ids of the wallets the device can use, straight from memory. */
export function listKeys(
  device: TestDevice,
  sessionKey: SessionKey = rootKey
): string[] {
  const { stashTree } = getStashById(device.ai, sessionKey.loginId)
  return decryptAllWalletInfos(stashTree, sessionKey, [], {}).map(
    info => info.id
  )
}

/** Reads a login tree from the disk, as a restarted app would. */
export async function readStash(
  disklet: Disklet,
  loginId: Uint8Array = rootKey.loginId
): Promise<LoginStash> {
  const path = `logins/${base58.stringify(loginId)}.json`
  return asLoginStash(JSON.parse(await disklet.getText(path)))
}

export async function listLoginFiles(disklet: Disklet): Promise<string[]> {
  return await disklet.list('logins').then(justFiles)
}

export function getStash(
  device: TestDevice,
  loginId: Uint8Array = rootKey.loginId
): LoginStash {
  return getStashById(device.ai, loginId).stash
}

/** Finds a login on the fake server. */
export function getDbLogin(
  db: FakeDb,
  loginId: Uint8Array = rootKey.loginId
): DbLogin {
  const out = db.getLoginById(loginId)
  if (out == null) throw new Error('No such login')
  return out
}

/** Finds the key for one app inside the fake user's account. */
export function getAppKey(device: TestDevice, appId: string): SessionKey {
  const { stashTree } = getStashById(device.ai, rootKey.loginId)
  const stash = searchTree(stashTree, stash => stash.appId === appId)
  if (stash == null) throw new Error(`No login for ${appId}`)
  return decryptChildKey(stashTree, rootKey, stash.loginId)
}

/**
 * Makes a harmless change on the server,
 * so the next sync fetches a full answer.
 */
export function touchServer(
  db: FakeDb,
  loginId: Uint8Array = rootKey.loginId
): void {
  const login = getDbLogin(db, loginId)
  login.otpTimeout = (login.otpTimeout ?? 0) + 1
}

export interface HeldAnswer {
  /** Resolves once the server has made its answer. */
  arrived: Promise<void>
  /** Delivers the answer. */
  release: () => void
  /** Drops the answer, as a broken connection would. */
  lose: () => void
}

/**
 * Holds the next answer from the given login-server route.
 */
export function holdAnswer(route: string): HeldAnswer {
  let onArrived = (): void => {}
  let release = (): void => {}
  let lose = (): void => {}
  const arrived = new Promise<void>(resolve => {
    onArrived = resolve
  })
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve
    lose = () => reject(new Error('The answer was lost'))
  })
  gate.catch(() => {})

  let used = false
  const previous = fakeWorldTestConfig.onFetched
  fakeWorldTestConfig.onFetched = async (method, uri) => {
    if (!used && uri.endsWith(`/api${route}`)) {
      used = true
      onArrived()
      await gate
      return
    }
    await previous?.(method, uri)
  }

  return { arrived, release, lose }
}

/** Loses every answer from a route until the returned function is called. */
export function loseAnswers(route: string): () => void {
  let active = true
  const previous = fakeWorldTestConfig.onFetched
  fakeWorldTestConfig.onFetched = async (method, uri) => {
    if (active && uri.endsWith(`/api${route}`)) {
      throw new Error('The answer was lost')
    }
    await previous?.(method, uri)
  }
  return () => {
    active = false
  }
}

/** Closes the app and starts it again on the same disk. */
export async function restartDevice(
  { makeDevice }: TestWorld,
  device: TestDevice,
  opts: Partial<EdgeContextOptions> & { cleanDevice?: boolean } = {}
): Promise<TestDevice> {
  await device.context.close()
  return await makeDevice({ ...opts, disklet: device.disklet })
}

/** Waits for something that happens in the background. */
export async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10000
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Gave up waiting for ${condition.toString()}`)
    }
    await snooze(5)
  }
}

/** Adds a wallet without an `EdgeAccount`. */
export async function applyWallet(
  device: TestDevice,
  n: number,
  sessionKey: SessionKey = rootKey
): Promise<string> {
  const info = makeKeyInfo('wallet:test', makeTestKeys(n))
  await applyKit(
    device.ai,
    sessionKey,
    makeKeysKit(device.ai, sessionKey, [info])
  )
  return info.id
}

/**
 * Makes a device that knows how to reach the server for the fake user,
 * but has no logged-in accounts.
 */
export async function makeUsedDevice(
  { makeDevice }: TestWorld,
  opts: Partial<EdgeContextOptions> = {}
): Promise<TestDevice> {
  const device = await makeDevice(opts)
  const account = await device.context.loginWithPIN(
    fakeUser.username,
    fakeUser.pin
  )
  await account.logout()
  return device
}

/** Changes the stored root login directly. */
export async function changeStash(
  device: TestDevice,
  changes: Partial<LoginStash>
): Promise<void> {
  await updateStash(device.ai, rootKey.loginId, stash => {
    if (stash == null) throw new Error('No login')
    return { ...stash, ...changes }
  })
}

const defaultSendKeys = { ...sendKeysConfig }

/** Call this after each test that changes `sendKeysConfig`. */
export function resetSendKeys(): void {
  Object.assign(sendKeysConfig, defaultSendKeys)
}

/** Records the login-server routes that receive requests. */
export function watchRequests(): string[] {
  const out: string[] = []
  const previous = fakeWorldTestConfig.onFetch
  fakeWorldTestConfig.onFetch = async (method, uri) => {
    const route = uri.replace(/^.*\/api/, '')
    if (route.startsWith('/v2/')) out.push(route)
    await previous?.(method, uri)
  }
  return out
}

/** Encrypts a key the way the login server stores it. */
export function makeBox(
  device: TestDevice,
  info: EdgeWalletInfo,
  loginKey: Uint8Array = rootKey.loginKey
): EdgeKeyBox {
  const text = JSON.stringify(info)
  return {
    created: new Date(),
    ...encrypt(device.ai.props.io, utf8.parse(text), loginKey)
  }
}

/** Signs in on a device by approving its edge login from an account. */
export async function edgeLogin(
  account: EdgeAccount,
  device: TestDevice
): Promise<EdgeAccount> {
  const pending = await device.context.requestEdgeLogin()
  const done = new Promise<EdgeAccount>((resolve, reject) => {
    pending.watch('state', state => {
      if (state === 'done' && pending.account != null) resolve(pending.account)
      if (state === 'error') reject(pending.error)
    })
  })
  const lobby = await account.fetchLobby(pending.id)
  if (lobby.loginRequest == null) throw new Error('No login request')
  await lobby.loginRequest.approve()
  return await done
}
