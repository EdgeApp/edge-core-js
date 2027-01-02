import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'

import { ensureAccountExists } from '../../../src/core/account/account-init'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import { makeAccountType, makeKeyInfo } from '../../../src/core/login/keys'
import { syncLogin } from '../../../src/core/login/login'
import { getStashById } from '../../../src/core/login/login-selectors'
import { SessionKey } from '../../../src/core/login/login-types'
import {
  countLeftOutKeys,
  decryptKeyBox,
  findDueBoxes,
  getBoxId,
  sendKeysConfig,
  UnlistedKeyBox
} from '../../../src/core/login/stored-keys'
import { EdgeKeyBox, LoginPayload } from '../../../src/types/server-types'
import { snooze } from '../../../src/util/snooze'
import { fakeUser } from '../../fake/fake-user'
import {
  applyWallet,
  changeStash,
  edgeLogin,
  getAppKey,
  getDbLogin,
  getStash,
  holdAnswer,
  listKeys,
  loseAnswers,
  makeBox,
  makeTestKeys,
  makeTestWorld,
  makeUsedDevice,
  readStash,
  resetSendKeys,
  resetTestWorld,
  restartDevice,
  rootKey,
  TestDevice,
  TestWorld,
  touchServer,
  watchRequests
} from './login-tools'

const { pin, username } = fakeUser
const SEND = '/v2/login/keys'

/** Makes wallets that the device has, but the server does not list. */
async function setup(
  opts: { count?: number; getKey?: (device: TestDevice) => SessionKey } = {}
): Promise<
  TestWorld & {
    boxes: EdgeKeyBox[]
    device: TestDevice
    ids: string[]
  }
> {
  const { count = 1, getKey = () => rootKey } = opts
  const world = makeTestWorld()
  const device = await makeUsedDevice(world)
  const sessionKey = getKey(device)
  const ids: string[] = []
  for (let i = 1; i <= count; ++i) {
    ids.push(await applyWallet(device, i, sessionKey))
  }
  const boxes = getDbLogin(world.db, sessionKey.loginId).keyBoxes.splice(-count)
  touchServer(world.db)

  // Let a sync mark them as unlisted, without sending them:
  const { firstWaitMs } = sendKeysConfig
  sendKeysConfig.firstWaitMs = 1e9
  await syncLogin(device.ai, rootKey)
  sendKeysConfig.firstWaitMs = firstWaitMs
  return { ...world, boxes, device, ids }
}

function getUnlisted(
  device: TestDevice,
  sessionKey: SessionKey = rootKey
): UnlistedKeyBox[] {
  return getStash(device, sessionKey.loginId).unlistedKeyBoxes ?? []
}

function countBoxes(
  { db }: TestWorld,
  box: EdgeKeyBox,
  sessionKey: SessionKey = rootKey
): number {
  return getDbLogin(db, sessionKey.loginId).keyBoxes.filter(
    other => getBoxId(other) === getBoxId(box)
  ).length
}

describe('send keys', function () {
  this.timeout(15000)
  beforeEach(function () {
    Object.assign(sendKeysConfig, { firstWaitMs: 0, waitsMs: [0] })
  })
  afterEach(resetSendKeys)
  afterEach(resetTestWorld)

  it('sends a key until the server lists it', async function () {
    const world = await setup()
    const {
      boxes: [box],
      ids: [id]
    } = world
    expect(getUnlisted(world.device).length).equals(1)

    const device = await restartDevice(world, world.device)
    await syncLogin(device.ai, rootKey)
    expect(countBoxes(world, box)).equals(1)
    expect(getUnlisted(device)[0]).includes({ accepted: 1, attempts: 1 })

    await syncLogin(device.ai, rootKey)
    expect(countBoxes(world, box)).equals(1)
    expect(getUnlisted(device)).deep.equals([])
    expect(listKeys(device)).includes(id)
    expect((await readStash(device.disklet)).unlistedKeyBoxes).equals(undefined)
  })

  it('another device receives the key', async function () {
    const world = await setup()
    const other = await makeUsedDevice(world)
    await syncLogin(other.ai, rootKey)
    expect(listKeys(other)).not.includes(world.ids[0])

    await syncLogin(world.device.ai, rootKey)
    await syncLogin(other.ai, rootKey)
    expect(listKeys(other)).includes(world.ids[0])
  })

  it('two devices can send at once', async function () {
    const world = await setup()
    const { device } = world
    const other = await makeUsedDevice(world)

    // Give the other device the same unlisted key:
    getDbLogin(world.db).keyBoxes.push(world.boxes[0])
    await syncLogin(other.ai, rootKey)
    getDbLogin(world.db).keyBoxes.pop()
    sendKeysConfig.firstWaitMs = 1e9
    await syncLogin(other.ai, rootKey)
    sendKeysConfig.firstWaitMs = 0
    expect(getUnlisted(other).length).equals(1)

    await Promise.all([
      syncLogin(device.ai, rootKey),
      syncLogin(other.ai, rootKey)
    ])
    expect(countBoxes(world, world.boxes[0])).equals(2)

    const requests = watchRequests()
    for (const { ai } of [device, other, device, other]) {
      await syncLogin(ai, rootKey)
    }
    expect(requests).not.includes(SEND)
    for (const each of [device, other]) {
      expect(getUnlisted(each)).deep.equals([])
      expect(listKeys(each).filter(id => id === world.ids[0]).length).equals(1)
      const ids = getStash(each).keyBoxes?.map(getBoxId) ?? []
      expect(new Set(ids).size).equals(ids.length)
    }
  })

  it('waits for the network', async function () {
    const world = await setup()
    const { device } = world
    const before = getUnlisted(device)
    await world.world.goOffline(true)
    await syncLogin(device.ai, rootKey).catch(() => {})
    expect(getUnlisted(device)).deep.equals(before)
    expect(countBoxes(world, world.boxes[0])).equals(0)

    await world.world.goOffline(false)
    await syncLogin(device.ai, rootKey)
    expect(countBoxes(world, world.boxes[0])).equals(1)
  })

  it('a sync that ends after logging out still sends keys', async function () {
    const world = await setup()
    const { device } = world

    // This is what the account pixie does when logging out:
    const props: any = { ...device.ai.props }
    const answer = holdAnswer('/v2/sync')
    const syncing = syncLogin({ ...device.ai, props }, rootKey)
    await answer.arrived
    props.state = { accounts: {} }
    answer.release()
    await syncing
    expect(getUnlisted(device)[0]).includes({ accepted: 1, attempts: 1 })
    expect(countBoxes(world, world.boxes[0])).equals(1)
  })

  it('tries again after an error', async function () {
    const world = await setup()
    const { device } = world
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (uri.endsWith(SEND)) throw new Error('No keys today')
    }
    for (let i = 1; i <= 7; ++i) {
      await syncLogin(device.ai, rootKey)
      expect(getUnlisted(device)[0]).includes({ accepted: 0, attempts: i })
    }
    expect(listKeys(device)).includes(world.ids[0])

    fakeWorldTestConfig.onFetch = undefined
    await syncLogin(device.ai, rootKey)
    expect(countBoxes(world, world.boxes[0])).equals(1)
  })

  it('waits longer each time', async function () {
    const { device } = await setup()
    resetSendKeys()
    const minute = 60 * 1000
    const start = 1e12
    const isDue = (changes: Partial<UnlistedKeyBox>, ms: number): boolean => {
      const box = { ...getUnlisted(device)[0], since: new Date(start) }
      const stash = {
        ...getStash(device),
        unlistedKeyBoxes: [{ ...box, ...changes }]
      }
      return findDueBoxes(stash, new Date(start + ms)).length > 0
    }

    expect(isDue({}, 29999)).equals(false)
    expect(isDue({}, 30000)).equals(true)
    const waits = [1, 4, 16, 64, 256, 1440, 1440, 1440]
    for (let i = 0; i < waits.length; ++i) {
      const changes = { attempts: i + 1, lastAttempt: new Date(start) }
      expect(isDue(changes, waits[i] * minute - 1)).equals(false)
      expect(isDue(changes, waits[i] * minute)).equals(true)
      expect(isDue({ ...changes, accepted: 5 }, 1e11)).equals(false)
      expect(isDue(changes, -1)).equals(true)
    }
  })

  it('stops once the server has accepted it enough', async function () {
    const world = await setup()
    let { device } = world
    let accepted = 0
    for (let i = 0; i < 10; ++i) {
      if (i === 3) device = await restartDevice(world, device)
      await syncLogin(device.ai, rootKey)
      const { keyBoxes } = getDbLogin(world.db)
      accepted += countBoxes(world, world.boxes[0])
      getDbLogin(world.db).keyBoxes = keyBoxes.filter(
        box => getBoxId(box) !== getBoxId(world.boxes[0])
      )
    }
    expect(accepted).equals(5)
    expect(getUnlisted(device)[0]).includes({ accepted: 5, attempts: 5 })
    expect(listKeys(device)).includes(world.ids[0])
  })

  it('does not send twice if an answer is missing', async function () {
    const world = await setup()
    const { device } = world
    const stop = loseAnswers(SEND)
    await syncLogin(device.ai, rootKey)
    stop()

    // The request can move on to another server, which then has two copies:
    const count = countBoxes(world, world.boxes[0])
    expect(count).greaterThan(0)
    expect(getUnlisted(device)[0]).includes({ accepted: 0, attempts: 1 })

    const requests = watchRequests()
    await syncLogin(device.ai, rootKey)
    expect(requests).not.includes(SEND)
    expect(countBoxes(world, world.boxes[0])).equals(count)
    expect(getUnlisted(device)).deep.equals([])
    expect(listKeys(device)).includes(world.ids[0])
  })

  it('does not send if the server lists the key in time', async function () {
    const world = await setup()
    const { device } = world
    sendKeysConfig.firstWaitMs = 1e9
    const requests = watchRequests()
    await syncLogin(device.ai, rootKey)
    getDbLogin(world.db).keyBoxes.push(world.boxes[0])
    await syncLogin(device.ai, rootKey)
    expect(getUnlisted(device)).deep.equals([])

    sendKeysConfig.firstWaitMs = 0
    await syncLogin(device.ai, rootKey)
    expect(requests).not.includes(SEND)
  })

  it('two syncs at once send once', async function () {
    const world = await setup()
    sendKeysConfig.waitsMs = [1e9]
    const { ai } = world.device
    await Promise.all([syncLogin(ai, rootKey), syncLogin(ai, rootKey)])
    expect(countBoxes(world, world.boxes[0])).equals(1)
  })

  it('two syncs at once send once for each login', async function () {
    const world = await setup()
    const { ai } = world.device
    const childKey = getAppKey(world.device, 'test-child')
    sendKeysConfig.firstWaitMs = 1e9
    await applyWallet(world.device, 9, childKey)
    const [childBox] = getDbLogin(world.db, childKey.loginId).keyBoxes.splice(
      -1
    )
    touchServer(world.db)
    await syncLogin(ai, rootKey)
    Object.assign(sendKeysConfig, { firstWaitMs: 0, waitsMs: [1e9] })

    // The second sync gets to the child login first:
    const answer = holdAnswer(SEND)
    const first = syncLogin(ai, rootKey)
    await answer.arrived
    await snooze(5)
    await syncLogin(ai, rootKey)
    answer.release()
    await first
    expect(countBoxes(world, world.boxes[0])).equals(1)
    expect(countBoxes(world, childBox, childKey)).equals(1)
    const [row] = getUnlisted(world.device, childKey)
    expect(row?.attempts ?? 1).equals(1)
  })

  it('keeps the keys that do not fit, without sending them', async function () {
    const world = await setup({ count: 2 })
    const { boxes, db, device, ids } = world
    const before = getDbLogin(db).keyBoxes.length

    // The server has a newer version of the first key,
    // and the second box uses some other login key:
    const info = makeKeyInfo('wallet:test', makeTestKeys(1))
    const newer = { ...info, keys: { ...info.keys, testKey: 'newer' } }
    getDbLogin(db).keyBoxes.push(makeBox(device, newer))
    const other = makeBox(device, info, new Uint8Array(32).fill(9))
    const extra = { accepted: 0, attempts: 0, since: new Date(0) }
    await changeStash(device, {
      unlistedKeyBoxes: [
        { ...boxes[0], ...extra },
        { ...other, ...extra },
        { ...boxes[1], ...extra }
      ]
    })
    touchServer(db)
    await syncLogin(device.ai, rootKey)

    // Only the good one goes out:
    expect(getDbLogin(db).keyBoxes.length).equals(before + 2)
    expect(countBoxes(world, boxes[1])).equals(1)
    const requests = watchRequests()
    for (let i = 0; i < 2; ++i) await syncLogin(device.ai, rootKey)
    expect(requests).not.includes(SEND)
    expect(getUnlisted(device).map(getBoxId)).deep.equals(
      [boxes[0], other].map(getBoxId)
    )
    expect(getUnlisted(device)[0]).includes({ accepted: 0 })

    // The account still loads everywhere:
    const device2 = await world.makeDevice({ cleanDevice: true })
    await device2.context.loginWithPassword(username, fakeUser.password, {
      otpKey: 'HELLO'
    })
    expect(listKeys(device2)).includes.members(ids)
    expect(listKeys(device)).includes.members(ids)
  })

  it('sends the keys it has not tried first', async function () {
    const { device } = await setup({ count: 3 })
    sendKeysConfig.maxBoxes = 2
    const stash = getStash(device)
    const [a, b, c] = stash.unlistedKeyBoxes ?? []
    const now = new Date()
    const tried = { ...a, attempts: 3, lastAttempt: new Date(0) }
    expect(
      findDueBoxes({ ...stash, unlistedKeyBoxes: [tried, b, c] }, now)
    ).deep.equals([b, c])
    expect(
      findDueBoxes({ ...stash, unlistedKeyBoxes: [tried, b] }, now)
    ).deep.equals([b, tried])
  })

  it('sends the keys of child logins', async function () {
    const getKey = (device: TestDevice): SessionKey =>
      getAppKey(device, 'test-child')
    const world = await setup({ getKey })
    const childKey = getKey(world.device)
    await syncLogin(world.device.ai, rootKey)
    expect(countBoxes(world, world.boxes[0], childKey)).equals(1)
    expect(countBoxes(world, world.boxes[0])).equals(0)
  })

  it('sends large lists in parts', async function () {
    const world = await setup({ count: 120 })
    const { device } = world
    sendKeysConfig.waitsMs = [1e9]

    let saves = 0
    const { disklet } = device.ai.props.io
    const { setText } = disklet
    disklet.setText = async (path, text) => {
      if (path.startsWith('logins/')) ++saves
      await setText(path, text)
    }

    const countAll = (): number =>
      world.boxes.filter(box => countBoxes(world, box) > 0).length
    for (const count of [50, 100, 120]) {
      saves = 0
      const requests = watchRequests()
      await syncLogin(device.ai, rootKey)
      expect(countAll()).equals(count)
      expect(requests.filter(route => route === SEND).length).equals(1)
      // The answer to the sync itself takes one more:
      expect(saves).equals(2 + requests.filter(r => r === '/v2/login').length)
    }
    disklet.setText = setText
    await syncLogin(device.ai, rootKey)
    expect(getUnlisted(device)).deep.equals([])
    expect(listKeys(device)).includes.members(world.ids)
  })

  it('a duress session leaves the root keys alone', async function () {
    const world = await setup()
    const { device } = world
    const account = await device.context.loginWithPIN(username, pin)
    sendKeysConfig.firstWaitMs = 1e9
    await account.changePin({ pin: '0000', forDuressAccount: true })
    await account.logout()
    const duress = await device.context.loginWithPIN(username, '0000')
    expect(duress.appId).equals('.duress')

    sendKeysConfig.firstWaitMs = 0
    const requests = watchRequests()
    const { accounts, lastAccountId } = device.ai.props.state
    await syncLogin(device.ai, accounts[lastAccountId].sessionKey)
    expect(requests).not.includes(SEND)
    expect(getUnlisted(device)[0]).includes({ accepted: 0, attempts: 0 })
  })

  it('does not send a key the server leaves out', async function () {
    const world = await setup()
    const { device } = world
    getDbLogin(world.db).leftOutKeyBoxes = world.boxes
    const requests = watchRequests()
    for (let i = 0; i < 3; ++i) await syncLogin(device.ai, rootKey)
    expect(requests).not.includes(SEND)
    expect(getStash(device).leftOutKeys).equals(1)
    expect(getUnlisted(device).length).equals(1)

    const device2 = await restartDevice(world, device)
    await syncLogin(device2.ai, rootKey)
    expect(requests).not.includes(SEND)
    expect(listKeys(device2)).includes(world.ids[0])
  })

  it('counts each login on its own', async function () {
    const world = await setup()
    const { device } = world
    const childKey = getAppKey(device, 'test-child')
    getDbLogin(world.db, childKey.loginId).leftOutKeyBoxes = world.boxes
    await syncLogin(device.ai, rootKey)
    expect(getStash(device, childKey.loginId).leftOutKeys).equals(1)
    expect(getStash(device).leftOutKeys).equals(undefined)
    expect(countBoxes(world, world.boxes[0])).equals(1)
  })

  it('works without a count', function () {
    const makeReply = (syncToken?: string, childToken?: string): LoginPayload =>
      ({
        children: [{ children: [], keyBoxes: [], syncToken: childToken }],
        keyBoxes: [{}, {}],
        syncToken
      }) as any
    expect(countLeftOutKeys(makeReply('date,5', 'date,2'))).equals(1)
    expect(countLeftOutKeys(makeReply('date,4', 'date,2'))).equals(undefined)
    expect(countLeftOutKeys(makeReply('date,1', 'date,2'))).equals(undefined)
    expect(countLeftOutKeys(makeReply(undefined, 'date,2'))).equals(undefined)
    expect(countLeftOutKeys(makeReply('date,9', undefined))).equals(undefined)
    expect(countLeftOutKeys(makeReply('date,x', 'date,2'))).equals(undefined)
    expect(countLeftOutKeys(makeReply('9', 'date,2'))).equals(undefined)
  })

  it('sends again once nothing is left out', async function () {
    const world = await setup()
    const { device } = world
    const login = getDbLogin(world.db)
    login.leftOutKeyBoxes = world.boxes
    await syncLogin(device.ai, rootKey)
    expect(countBoxes(world, world.boxes[0])).equals(0)

    login.leftOutKeyBoxes = undefined
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).leftOutKeys).equals(undefined)
    expect(countBoxes(world, world.boxes[0])).equals(1)
  })

  it('repeats are not left out', async function () {
    const world = await setup()
    const { keyBoxes } = getDbLogin(world.db)
    keyBoxes.push(keyBoxes[0])
    await syncLogin(world.device.ai, rootKey)
    expect(getStash(world.device).leftOutKeys).equals(undefined)
    expect(countBoxes(world, world.boxes[0])).equals(1)
  })

  it('one key left out holds back the others', async function () {
    const world = await setup({ count: 2 })
    const { device } = world
    getDbLogin(world.db).leftOutKeyBoxes = [world.boxes[0]]
    const requests = watchRequests()
    for (let i = 0; i < 3; ++i) await syncLogin(device.ai, rootKey)
    expect(requests).not.includes(SEND)
    expect(getUnlisted(device).length).equals(2)
    expect(listKeys(device)).includes.members(world.ids)
  })

  it('an edge login does not wait for sending', async function () {
    const world = await setup()
    const {
      boxes: [box],
      device,
      ids: [id]
    } = world
    const account = await device.context.loginWithPIN(username, pin)
    const other = await world.makeDevice({ cleanDevice: true })
    expect(findDueBoxes(getStash(device), new Date()).length).equals(1)

    // Hold the keys on their way to the server:
    let release = (): void => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (uri.endsWith(SEND)) await gate
    }
    const answer = holdAnswer(SEND)
    await edgeLogin(account, other)
    for (const item of [device, other]) {
      expect(listKeys(item)).includes(id)
    }
    expect(findDueBoxes(getStash(other), new Date()).length).equals(1)
    expect(countBoxes(world, box)).equals(0)

    // Sending goes on if the user logs out:
    await account.logout()
    release()
    await answer.arrived
    expect(countBoxes(world, box)).equals(1)
    answer.release()
    await snooze(20)
    expect(listKeys(device)).includes(id)
  })

  it('approving an edge login sends the account repo first', async function () {
    for (const { appId, isTried } of [
      { appId: '', isTried: false },
      { appId: '', isTried: true },
      { appId: 'test-child', isTried: false }
    ]) {
      const world = makeTestWorld()
      const device = await makeUsedDevice(world)
      const { loginId, loginKey } =
        appId === '' ? rootKey : getAppKey(device, appId)
      const isRepo = (box: EdgeKeyBox): boolean =>
        decryptKeyBox(box, loginKey).type === makeAccountType(appId)
      const countRepos = (): number =>
        getDbLogin(world.db, loginId).keyBoxes.filter(isRepo).length

      // Newer accounts keep their repo in a key box:
      getDbLogin(world.db, loginId).syncKeyBox = undefined
      await changeStash(device, { syncKeyBox: undefined })
      await ensureAccountExists(
        device.ai,
        getStashById(device.ai, rootKey.loginId).stashTree,
        rootKey,
        appId
      )
      expect(countRepos()).equals(1)

      // The server does not list it, and it is not time to send it yet:
      const login = getDbLogin(world.db, loginId)
      login.keyBoxes = login.keyBoxes.filter(box => !isRepo(box))
      touchServer(world.db)
      Object.assign(sendKeysConfig, { firstWaitMs: 1e9, waitsMs: [1e9] })
      const account = await device.context.loginWithPIN(username, pin)
      await syncLogin(device.ai, rootKey)
      if (isTried) {
        await changeStash(device, {
          unlistedKeyBoxes: getUnlisted(device).map(box => ({
            ...box,
            attempts: 1,
            lastAttempt: new Date()
          }))
        })
      }
      expect(countRepos()).equals(0)

      // An older version only sees what the server lists, so that needs
      // to be there when the reply is, even if sending takes longer:
      const counts: number[] = []
      fakeWorldTestConfig.onFetch = async (method, uri) => {
        if (uri.endsWith(SEND)) await snooze(50)
        if (method === 'POST' && uri.includes('/lobby/')) {
          counts.push(countRepos())
        }
      }
      const other = await world.makeDevice({ appId, cleanDevice: true })
      await edgeLogin(account, other)
      expect(counts).deep.equals([1])
      expect(countRepos()).equals(1)
      fakeWorldTestConfig.onFetch = undefined
    }
  })

  it('approves an edge login if it cannot send the account repo', async function () {
    for (const reason of ['error', 'leftOut', 'limit', 'wrongKey']) {
      const world = await setup()
      const { device } = world
      Object.assign(sendKeysConfig, { firstWaitMs: 1e9, waitsMs: [1e9] })
      const account = await device.context.loginWithPIN(username, pin)
      const [box] = getUnlisted(device)
      const info = account.allKeys.find(
        info => info.type === makeAccountType('')
      )
      if (info == null) throw new Error('Missing account repo')
      const repo = makeBox(
        device,
        info,
        reason === 'wrongKey' ? new Uint8Array(32) : undefined
      )
      const accepted = reason === 'limit' ? sendKeysConfig.maxAccepted : 0
      await changeStash(device, {
        leftOutKeys: reason === 'leftOut' ? 1 : undefined,
        unlistedKeyBoxes: [{ ...box, ...repo, accepted }]
      })

      let hasTried = false
      let triedBefore: boolean | undefined
      fakeWorldTestConfig.onFetch = async (method, uri) => {
        if (uri.endsWith(SEND)) {
          hasTried = true
          throw new Error('No network')
        }
        if (method === 'POST' && uri.includes('/lobby/')) triedBefore = hasTried
      }
      const other = await world.makeDevice({ cleanDevice: true })
      await edgeLogin(account, other)
      expect(triedBefore).equals(reason === 'error')
      fakeWorldTestConfig.onFetch = undefined
    }
  })

  it('opening an app login does not wait for sending', async function () {
    const world = await setup()
    const { device } = world
    const childKey = getAppKey(device, 'test-child')
    const { stashTree } = getStashById(device.ai, rootKey.loginId)

    // All we know about the app login is its name:
    await changeStash(device, {
      children: stashTree.children?.map(child =>
        child.appId === 'test-child'
          ? {
              appId: child.appId,
              loginId: child.loginId,
              pendingVouchers: []
            }
          : child
      )
    })
    touchServer(world.db)
    const requests = watchRequests()
    await ensureAccountExists(
      device.ai,
      getStashById(device.ai, rootKey.loginId).stashTree,
      rootKey,
      'test-child'
    )
    expect(requests).includes('/v2/login')
    expect(countBoxes(world, world.boxes[0])).equals(0)
    expect(getAppKey(device, 'test-child')).deep.equals(childKey)
  })

  it('a normal sync makes no extra requests', async function () {
    const world = makeTestWorld()
    const device = await makeUsedDevice(world)
    await syncLogin(device.ai, rootKey)

    const requests = watchRequests()
    await syncLogin(device.ai, rootKey)
    expect(requests.splice(0)).deep.equals(['/v2/sync'])
    touchServer(world.db)
    await syncLogin(device.ai, rootKey)
    expect(requests).deep.equals(['/v2/sync', '/v2/login'])
  })
})
