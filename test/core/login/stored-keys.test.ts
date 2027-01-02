import { expect } from 'chai'
import { afterEach, describe, it } from 'mocha'
import { base32, base64 } from 'rfc4648'

import { ensureAccountExists } from '../../../src/core/account/account-init'
import {
  decryptAllWalletInfos,
  decryptKeyInfos,
  findUsableBoxes,
  makeAccountType,
  makeKeyInfo
} from '../../../src/core/login/keys'
import {
  applyKit,
  sanitizeLoginStash,
  syncLogin
} from '../../../src/core/login/login'
import { getStashById } from '../../../src/core/login/login-selectors'
import {
  asLoginStash,
  closeConfig,
  LoginStash,
  wasLoginStash
} from '../../../src/core/login/login-stash'
import { SessionKey } from '../../../src/core/login/login-types'
import { disableTempOtp, enableTempOtp } from '../../../src/core/login/otp'
import {
  AsideBox,
  DecryptBox,
  getBoxId,
  getKeyDate,
  mergeCreatedStash,
  mergeKeyBoxes,
  mergeOlderStash,
  mergeReceivedStash,
  sendKeysConfig,
  setWipKeysAside,
  StoredKeyBox
} from '../../../src/core/login/stored-keys'
import { EdgeAccount, EdgeWalletInfo } from '../../../src/index'
import { wasChangeOtpPayload } from '../../../src/types/server-cleaners'
import { EdgeBox, EdgeKeyBox } from '../../../src/types/server-types'
import { decryptText, encrypt } from '../../../src/util/crypto/crypto'
import { hmacSha256 } from '../../../src/util/crypto/hashes'
import { base58, utf8 } from '../../../src/util/encoding'
import { expectRejection } from '../../expect-rejection'
import { fakeUser } from '../../fake/fake-user'
import {
  addWallet,
  applyWallet,
  changeStash,
  edgeLogin,
  getAppKey,
  getDbLogin,
  getStash,
  holdAnswer,
  listKeys,
  listLoginFiles,
  loseAnswers,
  makeBox,
  makeTestKeys,
  makeTestWorld,
  makeUsedDevice,
  newUsername,
  readStash,
  resetSendKeys,
  resetTestWorld,
  restartDevice,
  rootKey,
  setup,
  TestDevice,
  TestWorld,
  touchServer,
  watchRequests
} from './login-tools'

const { password, pin, recovery2Answers, recovery2Key, username } = fakeUser
const childAppId = 'test-child'

/** Takes the newest key box off the fake server. */
function popBox(
  { db }: { db: TestWorld['db'] },
  loginId: Uint8Array = rootKey.loginId
): EdgeKeyBox {
  const box = getDbLogin(db, loginId).keyBoxes.pop()
  if (box == null) throw new Error('No box to remove')
  touchServer(db, loginId)
  return box
}

/** Makes a wallet that the device has, but the server does not list. */
async function setupUnlisted(): Promise<
  TestWorld & {
    account: EdgeAccount
    box: EdgeKeyBox
    device: TestDevice
    id: string
  }
> {
  const world = await setup()
  const id = await addWallet(world.account, 1)
  const box = popBox(world)
  await syncLogin(world.device.ai, rootKey)
  return { ...world, box, id }
}

/** Takes a child login off the fake server. */
function hideChild(world: TestWorld, sessionKey: SessionKey): () => void {
  const login = getDbLogin(world.db, sessionKey.loginId)
  const { parentId } = login
  login.parentId = undefined
  return () => {
    login.parentId = parentId
  }
}

function unlistedIds(
  device: TestDevice,
  loginId: Uint8Array = rootKey.loginId
): string[] {
  return (getStash(device, loginId).unlistedKeyBoxes ?? []).map(getBoxId)
}

async function readRawStash({ disklet }: TestDevice): Promise<any> {
  const [path] = await listLoginFiles(disklet)
  return JSON.parse(await disklet.getText(path))
}

describe('stored keys', function () {
  this.timeout(15000)
  afterEach(resetTestWorld)
  afterEach(resetSendKeys)

  it('keeps a key the server does not list', async function () {
    const { box, device, id } = await setupUnlisted()

    expect(listKeys(device)).includes(id)
    expect(unlistedIds(device)).deep.equals([getBoxId(box)])
    const stash = await readStash(device.disklet)
    expect(stash.unlistedKeyBoxes?.length).equals(1)
    expect(stash.keyBoxes?.map(getBoxId)).not.includes(getBoxId(box))

    // The date stays the same as time goes on:
    await syncLogin(device.ai, rootKey)
    expect(
      getStash(device).unlistedKeyBoxes?.map(box => box.since)
    ).deep.equals(stash.unlistedKeyBoxes?.map(box => box.since))
  })

  it('keeps the key after a restart', async function () {
    const world = await setupUnlisted()
    const device = await restartDevice(world, world.device)
    const account = await device.context.loginWithPIN(username, pin)
    expect(account.allKeys.map(info => info.id)).includes(world.id)
    expect(listKeys(device)).includes(world.id)
  })

  it('keeps the key through every login', async function () {
    const world = await setup()
    const loginKey = await world.account.getLoginKey()
    const logins: Array<(device: TestDevice) => Promise<EdgeAccount>> = [
      ({ context }) => context.loginWithPassword(username, password),
      ({ context }) => context.loginWithPIN(username, pin),
      ({ context }) =>
        context.loginWithRecovery2(recovery2Key, username, recovery2Answers),
      ({ context }) => context.loginWithKey(username, loginKey)
    ]

    let { account, device } = world
    const ids: string[] = []
    for (const login of logins) {
      ids.push(await addWallet(account, ids.length + 1))
      popBox(world)
      touchServer(world.db)
      device = await restartDevice(world, device)
      account = await login(device)
      await syncLogin(device.ai, rootKey)
      expect(account.allKeys.map(info => info.id)).includes.members(ids)
      expect((await readStash(device.disklet)).unlistedKeyBoxes?.length).equals(
        ids.length
      )
    }
  })

  it('keeps the keys of a child login', async function () {
    const world = await setup()
    const { device } = world
    const childKey = getAppKey(device, childAppId)
    const id = await applyWallet(device, 1, childKey)
    const box = popBox(world, childKey.loginId)

    await syncLogin(device.ai, rootKey)
    expect(listKeys(device)).includes(id)
    expect(unlistedIds(device, childKey.loginId)).deep.equals([getBoxId(box)])

    // The same thing from the app itself:
    const app = await world.makeDevice({ appId: childAppId })
    await app.context.loginWithPIN(username, pin)
    const id2 = await applyWallet(app, 2, childKey)
    const box2 = popBox(world, childKey.loginId)
    await syncLogin(app.ai, childKey)
    expect(listKeys(app, childKey)).includes(id2)
    expect(unlistedIds(app, childKey.loginId)).deep.equals([getBoxId(box2)])
  })

  it('keeps the keys of a light account', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice({ cleanDevice: true })
    const account = await device.context.createAccount({ pin })
    const sessionKey = {
      loginId: base58.parse(account.rootLoginId),
      loginKey: base58.parse(await account.getLoginKey())
    }
    const id = await addWallet(account, 1)
    popBox(world, sessionKey.loginId)
    await syncLogin(device.ai, sessionKey)
    expect(listKeys(device, sessionKey)).includes(id)

    const device2 = await restartDevice(world, device)
    await device2.context.loginWithPIN(account.rootLoginId, pin, {
      useLoginId: true
    })
    expect(listKeys(device2, sessionKey)).includes(id)
  })

  it('does not make a second account repo', async function () {
    const world = await setup()
    const { device } = world
    await ensureAccountExists(device.ai, getStash(device), rootKey, 'new-app')
    await syncLogin(device.ai, rootKey)
    const appKey = getAppKey(device, 'new-app')
    const type = makeAccountType('new-app')
    popBox(world, appKey.loginId)
    await syncLogin(device.ai, rootKey)

    const before = getStash(device)
    expect(getStash(device, appKey.loginId).keyBoxes).deep.equals([])
    await ensureAccountExists(device.ai, before, rootKey, 'new-app')
    expect(getStash(device)).equals(before)
    expect(
      decryptKeyInfos(getStash(device, appKey.loginId), appKey.loginKey).filter(
        info => info.type === type
      ).length
    ).equals(1)
  })

  it('takes changes from other devices', async function () {
    const world = await setupUnlisted()
    const { account, device, id } = world
    const other = await makeUsedDevice(world)

    // A new key, and a new field for an existing one:
    const id2 = await applyWallet(other, 2)
    const info = makeKeyInfo('wallet:test', {
      ...makeTestKeys(2),
      extra: 'field'
    })
    getDbLogin(world.db).keyBoxes.push(makeBox(device, info))
    await syncLogin(device.ai, rootKey)
    expect(listKeys(device)).includes.members([id, id2])
    const allKeys = decryptAllWalletInfos(getStash(device), rootKey, [], {})
    expect(allKeys.find(info => info.id === id2)?.keys.extra).equals('field')

    // Wallet states still work for unlisted keys:
    await account.changeWalletStates({ [id]: { archived: true } })
    await account.changeWalletStates({ [id]: { hidden: true } })
    await account.changeWalletStates({ [id]: { deleted: true } })
    const state = account.allKeys.find(info => info.id === id)
    expect(state).includes({ archived: true, deleted: true, hidden: true })
  })

  for (const next of ['a sync', 'a restart', 'an edge login']) {
    it(`${next} brings a key whose reply is missing`, async function () {
      const { account, db, device, ...world } = await setup()
      const { id } = makeKeyInfo('wallet:test', makeTestKeys(1))
      const other = await world.makeDevice({ cleanDevice: true })
      const otherAccount = await other.context.loginWithPassword(
        username,
        password,
        { otpKey: 'HELLO' }
      )

      // The server accepts the key, but the device never hears about it:
      const stops = ['/v2/login/keys', '/v2/login', '/v2/sync'].map(loseAnswers)
      await expectRejection(addWallet(account, 1))
      for (const stop of stops) stop()
      const box = getDbLogin(db).keyBoxes.slice(-1)[0]
      const { keyBoxes, wipChange } = await readStash(device.disklet)
      expect(wipChange?.keyBoxes?.map(getBoxId)).includes(getBoxId(box))
      expect(keyBoxes?.map(getBoxId)).not.includes(getBoxId(box))
      expect(listKeys(device)).not.includes(id)

      let device2 = device
      if (next !== 'a sync') {
        device2 = await restartDevice({ ...world, db }, device)
        if (next === 'a restart') {
          await device2.context.loginWithPIN(username, pin)
        } else {
          await edgeLogin(otherAccount, device2)
        }
      }
      await syncLogin(device2.ai, rootKey)
      expect(listKeys(device2)).includes(id)
      const stash = await readStash(device2.disklet)
      expect(stash.keyBoxes?.map(getBoxId)).includes(getBoxId(box))
      expect(stash.wipChange).equals(undefined)

      // It is stored just once:
      expect(stash.asideBoxes).equals(undefined)
      expect(listBoxes(stash).filter(id => id === getBoxId(box))).deep.equals([
        getBoxId(box)
      ])
    })
  }

  it('an edge login keeps what the device has', async function () {
    const world = await setupUnlisted()
    const { db, device, id } = world

    // This device has an unlisted key, and a child the server does not list:
    const childKey = getAppKey(device, childAppId)
    const childId = await applyWallet(device, 5, childKey)
    const showChild = hideChild(world, childKey)

    // Sign in on a device that knows neither one:
    const other = await world.makeDevice({ cleanDevice: true })
    const otherAccount = await other.context.loginWithPassword(
      username,
      password,
      { otpKey: 'HELLO' }
    )
    expect(listKeys(other)).not.includes(id)

    let device2 = await restartDevice(world, device)
    await edgeLogin(otherAccount, device2)
    expect(listKeys(device2)).includes(id)
    expect(listKeys(device2)).not.includes(childId)

    // The child is still there after a restart, but not in use:
    device2 = await restartDevice(world, device2)
    await device2.context.loginWithPIN(username, pin)
    const stash = await readStash(device2.disklet)
    expect(stash.children?.map(child => child.appId)).not.includes(childAppId)
    expect(stash.asideChildren?.map(child => child.appId)).deep.equals([
      childAppId
    ])

    // Once the server lists the child, its keys come back:
    getDbLogin(db, childKey.loginId).keyBoxes.pop()
    showChild()
    await syncLogin(device2.ai, rootKey)
    expect(getStash(device2).asideChildren).equals(undefined)
    expect(listKeys(device2)).includes.members([id, childId])
  })

  it('keeps the duress PIN setting', async function () {
    const world = await setup()
    const { account, db, device } = world
    const { context } = device
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const duress = await context.loginWithPIN(username, '0000')
    await duress.changePin({ enableLogin: false })
    const duressKey = getAppKey(device, '.duress')
    const check = (expected: boolean): void => {
      expect(getStash(device, duressKey.loginId).fakePinDisabled).equals(
        expected
      )
      expect(context.localUsers[0].pinLoginEnabled).equals(!expected)
    }
    check(true)

    touchServer(db)
    await syncLogin(device.ai, rootKey)
    check(true)
    touchServer(db, duressKey.loginId)
    await syncLogin(device.ai, duressKey)
    check(true)

    const other = await world.makeDevice({ cleanDevice: true })
    const otherAccount = await other.context.loginWithPassword(
      username,
      password,
      { otpKey: 'HELLO' }
    )
    await edgeLogin(otherAccount, device)
    check(true)

    // The user can still turn this on again:
    await duress.changePin({ enableLogin: true })
    touchServer(db)
    await syncLogin(device.ai, rootKey)
    check(false)
  })

  it('the duress PIN setting ends with duress mode', async function () {
    const world = await setup()
    const { account, device } = world
    const { context } = device
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const duress = await context.loginWithPIN(username, '0000')
    await duress.changePin({ enableLogin: false })
    await duress.logout()

    // Logging in to another account with its real PIN does this,
    // if that account has a duress PIN too:
    device.ai.props.dispatch({ type: 'LOGIN_DURESS_MODE_DISABLED' })
    await expectRejection(
      context.loginWithPIN(username, '0000'),
      'PasswordError: Invalid password'
    )
    await (await context.loginWithPIN(username, pin)).logout()
    const again = await context.loginWithPIN(username, '0000')
    expect(again.appId).equals('.duress')
  })

  it('a sync ends the duress PIN setting after duress mode', async function () {
    const { account, device } = await setup()
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const duress = await device.context.loginWithPIN(username, '0000')
    await duress.changePin({ enableLogin: false })
    const hasSetting = (): boolean =>
      getStash(device).children?.some(child => child.fakePinDisabled != null) ??
      false

    // The server has nothing new for us after this:
    await syncLogin(device.ai, rootKey)
    const requests = watchRequests()
    await syncLogin(device.ai, rootKey)
    expect(requests).deep.equals(['/v2/sync'])
    expect(hasSetting()).equals(true)

    // After that, one full answer is enough:
    device.ai.props.dispatch({ type: 'LOGIN_DURESS_MODE_DISABLED' })
    await syncLogin(device.ai, rootKey)
    expect(hasSetting()).equals(false)
    await syncLogin(device.ai, rootKey)
    expect(requests).deep.equals(['/v2/sync', '/v2/login', '/v2/sync'])
  })

  it('a new duress session starts without old PIN settings', async function () {
    const { account, device } = await setup()
    const { context } = device
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const duress = await context.loginWithPIN(username, '0000')
    await duress.changePin({ enableLogin: false })
    await duress.logout()
    await account.logout()
    await expectRejection(
      context.loginWithPIN(username, pin),
      'PinDisabledError: PIN login is not enabled for this account on this device'
    )

    // Another account ends duress mode, and starts it again:
    device.ai.props.dispatch({ type: 'LOGIN_DURESS_MODE_DISABLED' })
    device.ai.props.dispatch({ type: 'LOGIN_DURESS_MODE_ENABLED' })
    expect(context.localUsers[0].pinLoginEnabled).equals(true)
    await (await context.loginWithPIN(username, '0000')).logout()
    expect((await context.loginWithPIN(username, pin)).appId).equals('')
  })

  it('a new duress session drops the PIN setting of a login set aside', async function () {
    const { account, db, device } = await setup()
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const duress = await device.context.loginWithPIN(username, '0000')
    await duress.changePin({ enableLogin: false })
    await duress.logout()
    const { loginId } = getAppKey(device, '.duress')
    const { children = [] } = getStash(device)
    await changeStash(device, {
      asideChildren: children.filter(child => child.appId === '.duress'),
      children: children.filter(child => child.appId !== '.duress')
    })
    expect(getStash(device).asideChildren?.[0].fakePinDisabled).equals(true)
    device.ai.props.dispatch({ type: 'LOGIN_DURESS_MODE_DISABLED' })
    device.ai.props.dispatch({ type: 'LOGIN_DURESS_MODE_ENABLED' })

    // The server still lists this login, so it comes back:
    touchServer(db)
    await syncLogin(device.ai, rootKey)
    expect(getStash(device, loginId).pin2Key).not.equals(undefined)
    expect(getStash(device, loginId).fakePinDisabled).equals(undefined)
  })

  it('keeps a PIN setting that changes during a sync', async function () {
    const { db, device } = await setup()
    for (const fakePinDisabled of [true, false]) {
      touchServer(db)
      const answer = holdAnswer('/v2/login')
      const syncing = syncLogin(device.ai, rootKey)
      await answer.arrived
      await changeStash(device, { fakePinDisabled })
      answer.release()
      await syncing
      expect(getStash(device).fakePinDisabled).equals(fakePinDisabled)
    }
  })

  it('keeps the date of a key', async function () {
    const world = await setupUnlisted()
    const { db, id } = world
    let { device } = world
    const created = new Date('2020-01-01')
    await changeStash(device, {
      unlistedKeyBoxes: getStash(device).unlistedKeyBoxes?.map(box => ({
        ...box,
        created
      }))
    })
    const getDate = (): Date | undefined => {
      const { stashTree } = getStashById(device.ai, rootKey.loginId)
      const infos = decryptAllWalletInfos(stashTree, rootKey, [], {})
      return infos.find(info => info.id === id)?.created
    }

    // The server dates the key when it arrives:
    sendKeysConfig.firstWaitMs = 0
    await syncLogin(device.ai, rootKey)
    resetSendKeys()
    await syncLogin(device.ai, rootKey)
    expect(unlistedIds(device)).deep.equals([])
    const serverDate = getDbLogin(db).keyBoxes.slice(-1)[0].created
    expect(serverDate?.valueOf()).greaterThan(created.valueOf())
    expect(getDate()).deep.equals(created)

    // Each full answer has the later date:
    touchServer(db)
    await syncLogin(device.ai, rootKey)
    expect(getDate()).deep.equals(created)
    device = await restartDevice(world, device)
    await device.context.loginWithPIN(username, pin)
    expect(getDate()).deep.equals(created)
  })

  it('merges the dates of equal keys', function () {
    const makeDatedBox = (
      n: number,
      time?: number,
      first?: number
    ): StoredKeyBox => ({
      ...makePlainBox(n),
      created: time == null ? undefined : new Date(time),
      ...(first == null ? {} : { firstCreated: new Date(first) })
    })
    const extra = { accepted: 0, attempts: 0, since: new Date(0) }
    const reply = [1, 2, 3, 4, 5].map(n => makeDatedBox(n, 9))
    const stored = makeStash(1, {
      // The server's date wins over the one we picked for a new key,
      // but not over the first date of a key it has listed again:
      keyBoxes: [makeDatedBox(1, 2), makeDatedBox(2, 9, 3)],
      unlistedKeyBoxes: [
        makeDatedBox(3, 4),
        makeDatedBox(4),
        makeDatedBox(5, 12)
      ].map(box => ({
        ...box,
        ...extra
      }))
    })
    const expected = [
      makeDatedBox(1, 9),
      makeDatedBox(2, 9, 3),
      makeDatedBox(3, 9, 4),
      makeDatedBox(4, 9),
      makeDatedBox(5, 9)
    ]

    const merged = mergeKeyBoxes(reply, stored, stored, rootKey.loginKey)
    expect(merged.keyBoxes).deep.equals(expected)
    expect(merged.unlistedKeyBoxes).equals(undefined)

    const loginAuthBox = makeDatedBox(0)
    const received = makeStash(1, {
      fakePinDisabled: true,
      keyBoxes: reply,
      loginAuthBox
    })
    const out = mergeReceivedStash(received, stored)
    expect(out.keyBoxes).deep.equals(expected)
    expect(out.unlistedKeyBoxes).equals(undefined)
    expect(out.fakePinDisabled).equals(undefined)

    // Two files for one login, where the newer one can be just a name:
    expect(mergeOlderStash(received, stored).keyBoxes).deep.equals(expected)
    const name = makeStash(1, {
      keyBoxes: stored.keyBoxes,
      unlistedKeyBoxes: stored.unlistedKeyBoxes
    })
    expect(mergeOlderStash(name, received).keyBoxes).deep.equals(expected)

    // The dates stay on disk:
    const text = JSON.stringify(wasLoginStash(out))
    expect(
      asLoginStash(JSON.parse(text)).keyBoxes?.map(getKeyDate)
    ).deep.equals([9, 3, 4, 9, 9].map(time => new Date(time)))
  })

  it('merges the dates of equal unlisted keys', function () {
    const loginAuthBox = makePlainBox(0)
    const box = { ...makePlainBox(1), created: new Date(9) }
    const first = { ...box, firstCreated: new Date(3) }
    const extra = { accepted: 0, attempts: 0, since: new Date(0) }
    const listed = makeStash(1, { keyBoxes: [first], loginAuthBox })
    const unlisted = makeStash(1, {
      keyBoxes: [],
      loginAuthBox,
      unlistedKeyBoxes: [{ ...box, ...extra }]
    })
    const unlistedFirst = makeStash(1, {
      keyBoxes: [],
      loginAuthBox,
      unlistedKeyBoxes: [{ ...first, ...extra }]
    })

    // The newer one of two files can be just a name:
    const name = makeStash(1, { keyBoxes: [box] })
    const older = { ...unlistedFirst, keyBoxes: [makePlainBox(2)] }

    // The server can leave out a key that it has listed again:
    const merged = mergeKeyBoxes([], listed, listed, rootKey.loginKey)
    for (const stash of [
      makeStash(1, { unlistedKeyBoxes: merged.unlistedKeyBoxes }),
      mergeReceivedStash(unlisted, listed),
      mergeReceivedStash(unlistedFirst, unlisted),
      mergeReceivedStash(unlisted, unlistedFirst),
      mergeOlderStash(unlisted, listed),
      mergeOlderStash(unlisted, unlistedFirst),
      mergeOlderStash(name, older)
    ]) {
      const text = JSON.stringify(wasLoginStash(stash))
      const { unlistedKeyBoxes = [] } = asLoginStash(JSON.parse(text))
      expect(unlistedKeyBoxes.map(getBoxId)).deep.equals([getBoxId(box)])
      expect(unlistedKeyBoxes.map(getKeyDate)).deep.equals([new Date(3)])
    }
  })

  it('takes the first date from another device', function () {
    const loginAuthBox = makePlainBox(0)
    const box = { ...makePlainBox(1), created: new Date(9) }
    const out = mergeReceivedStash(
      makeStash(1, {
        keyBoxes: [{ ...box, firstCreated: new Date(3) }],
        loginAuthBox
      }),
      makeStash(1, {
        loginAuthBox,
        unlistedKeyBoxes: [
          {
            ...box,
            accepted: 0,
            attempts: 0,
            created: new Date(5),
            since: new Date(0)
          }
        ]
      })
    )
    expect(out.keyBoxes?.map(getKeyDate)).deep.equals([new Date(3)])
  })

  it('an edge login for one app leaves the others alone', async function () {
    const world = await setupUnlisted()
    const { account, device, id } = world
    const before = await readRawStash(device)
    const app = await world.makeDevice({
      appId: childAppId,
      disklet: device.disklet
    })
    await edgeLogin(account, app)

    // Only the login date and the app itself can change:
    const after = await readRawStash(app)
    const isOther = (child: any): boolean => child.appId !== childAppId
    expect({
      ...after,
      children: after.children.filter(isOther),
      lastLogin: before.lastLogin
    }).deep.equals({ ...before, children: before.children.filter(isOther) })
    expect(after.children.length).equals(before.children.length)
    expect(listKeys(app)).includes(id)
  })

  it('merges received logins', function () {
    const makeBoxes = (...ids: number[]): EdgeKeyBox[] => ids.map(makePlainBox)
    const now = new Date(1000)
    const since = new Date(500)
    const extra = { accepted: 0, attempts: 0 }
    const loginAuthBox = makeBoxes(0)[0]

    // A stripped login keeps everything but the name:
    const stored = makeStash(1, {
      asideChildren: [makeStash(3)],
      children: [makeStash(2, { keyBoxes: makeBoxes(1) })],
      keyBoxes: makeBoxes(2),
      username: 'old'
    })
    expect(
      mergeReceivedStash(
        makeStash(1, { children: [makeStash(3)], username: 'new' }),
        stored,
        now
      )
    ).deep.equals({
      ...stored,
      asideChildren: undefined,
      children: [
        {
          ...makeStash(3),
          asideChildren: undefined,
          children: [],
          username: undefined
        },
        ...(stored.children ?? [])
      ],
      username: 'new'
    })

    // A full login merges:
    const merged = mergeReceivedStash(
      makeStash(1, {
        keyBoxes: makeBoxes(1, 1, 3),
        loginAuthBox,
        unlistedKeyBoxes: makeBoxes(4, 5).map(box => ({
          ...box,
          ...extra,
          since
        }))
      }),
      makeStash(1, {
        children: [makeStash(2)],
        keyBoxes: makeBoxes(1, 2, 5),
        mnemonicBox: loginAuthBox,
        unlistedKeyBoxes: makeBoxes(3, 4).map(box => ({
          ...box,
          ...extra,
          since: now
        }))
      }),
      new Date(2000)
    )
    expect(merged.keyBoxes).deep.equals(makeBoxes(1, 3))
    expect(merged.unlistedKeyBoxes).deep.equals([
      { ...makeBoxes(4)[0], ...extra, since: now },
      { ...makeBoxes(5)[0], ...extra, since },
      { ...makeBoxes(2)[0], ...extra, since: new Date(2000) }
    ])
    expect(merged.mnemonicBox).equals(loginAuthBox)
    expect(merged.asideChildren).deep.equals([makeStash(2)])
  })

  it('an edge login brings unlisted keys', async function () {
    const { account, id, makeDevice } = await setupUnlisted()
    const other = await makeDevice({ cleanDevice: true })
    const otherAccount = await edgeLogin(account, other)
    expect(otherAccount.allKeys.map(info => info.id)).includes(id)
    expect((await readStash(other.disklet)).unlistedKeyBoxes?.length).equals(1)
  })

  it('keeps the older key fields', async function () {
    const { db, device } = await setup()
    const login = getDbLogin(db)
    const { io } = device.ai.props
    const infoKey = hmacSha256(key(2, 32), utf8.parse('infoKey'))
    login.mnemonicBox = encrypt(io, utf8.parse('some words'), infoKey)
    login.rootKeyBox = encrypt(io, key(2, 32), rootKey.loginKey)
    login.syncKeyBox = encrypt(io, key(1), rootKey.loginKey)
    await syncLogin(device.ai, rootKey)
    const before = listKeys(device)
    const { mnemonicBox, rootKeyBox, syncKeyBox } = getStash(device)
    expect(mnemonicBox).not.equals(undefined)
    expect(syncKeyBox).not.equals(undefined)

    login.mnemonicBox = undefined
    login.rootKeyBox = undefined
    login.syncKeyBox = undefined
    await syncLogin(device.ai, rootKey)
    expect(getStash(device)).deep.includes({
      mnemonicBox,
      rootKeyBox,
      syncKeyBox
    })
    expect(listKeys(device)).deep.equals(before)
  })

  it('a login under a new username keeps the keys', async function () {
    const world = makeTestWorld()
    const device = await makeUsedDevice(world)
    const id = await applyWallet(device, 1)
    const childKey = getAppKey(device, childAppId)
    const other = await makeUsedDevice(world)
    const otherAccount = await other.context.loginWithPIN(username, pin)
    await otherAccount.deletePassword() // Makes this much faster
    await otherAccount.changeUsername({ username: newUsername })
    popBox(world)
    hideChild(world, childKey)

    const account = await device.context.loginWithRecovery2(
      recovery2Key,
      newUsername,
      recovery2Answers,
      { otpKey: 'HELLO' }
    )
    expect(account.allKeys.map(info => info.id)).includes(id)
    const stash = await readStash(device.disklet)
    expect(stash.unlistedKeyBoxes?.length).equals(1)
    expect(stash.asideChildren?.map(child => child.appId)).deep.equals([
      childAppId
    ])
  })

  it('copies a login file it cannot read', async function () {
    const world = await setup()
    const { device } = world
    const [path] = await listLoginFiles(device.disklet)
    const text = JSON.stringify({
      ...JSON.parse(await device.disklet.getText(path)),
      passwordBox: 'bad'
    })
    await device.context.close()
    await device.disklet.setText(path, text)

    const listCopies = async (): Promise<string[]> =>
      Object.keys(await device.disklet.list('loginsUnread'))
    const device2 = await world.makeDevice({ disklet: device.disklet })
    expect(device2.context.localUsers).deep.equals([])
    const account = await device2.context.loginWithPassword(
      username,
      password,
      { otpKey: 'HELLO' }
    )
    await addWallet(account, 1)
    const copies = await listCopies()
    expect(copies.length).equals(1)
    expect(await device.disklet.getText(copies[0])).equals(text)
    await readStash(device.disklet)

    // Forgetting the account removes its copies, but not others:
    await device.disklet.setText('loginsUnread/other-1.json', '')
    await account.logout()
    await device2.context.forgetAccount(account.rootLoginId)
    expect(await listLoginFiles(device.disklet)).deep.equals([])
    expect(await listCopies()).deep.equals(['loginsUnread/other-1.json'])
  })

  it('copies a login file that is not text', async function () {
    const world = makeTestWorld()
    const { disklet } = await world.makeDevice()
    const [path] = await listLoginFiles(disklet)
    const data = Uint8Array.from([0x7b, 0xff, 0xfe, 0x00, 0x80])
    await disklet.setData(path, data)

    // Some platforms replace the bytes they can't read:
    const { getText } = disklet
    disklet.getText = async name =>
      name === path ? '{???' : await getText(name)
    const device = await world.makeDevice({ disklet })
    await device.context.loginWithPassword(username, password, {
      otpKey: 'HELLO'
    })
    disklet.getText = getText
    await readStash(disklet)
    const [copy] = Object.keys(await disklet.list('loginsUnread'))
    expect(await disklet.getData(copy)).deep.equals(data)
  })

  it('leaves the file alone if it cannot be copied', async function () {
    const world = makeTestWorld()
    const { disklet } = await world.makeDevice()
    const [path] = await listLoginFiles(disklet)
    await disklet.setText(path, 'bad')
    const device = await world.makeDevice({ disklet })
    const { io } = device.ai.props
    const { setText } = io.disklet
    io.disklet.setText = async (path, data) => {
      if (path.startsWith('loginsUnread')) throw new Error('Disk full')
      await setText(path, data)
    }
    await expectRejection(
      device.context.loginWithPassword(username, password, {
        otpKey: 'HELLO'
      }),
      'Error: Disk full'
    )
    expect(await disklet.getText(path)).equals('bad')
  })

  it('saves a login beside a file it cannot open', async function () {
    const world = makeTestWorld()
    const firstDevice = await world.makeDevice()
    const { disklet } = firstDevice
    const [path] = await listLoginFiles(disklet)

    // The server does not list this key:
    const info = makeKeyInfo('wallet:test', makeTestKeys(9))
    const since = new Date()
    await changeStash(firstDevice, {
      unlistedKeyBoxes: [
        { ...makeBox(firstDevice, info), accepted: 0, attempts: 0, since }
      ]
    })
    const text = await disklet.getText(path)

    // Nothing can open the file:
    const { getData, getText, list } = disklet
    const block = (path: string): void => {
      disklet.getData = async name => {
        if (name === path) throw new Error('Cannot open the file')
        return await getData(name)
      }
      disklet.getText = async name => {
        if (name === path) throw new Error('Cannot open the file')
        return await getText(name)
      }
    }
    block(path)
    const device = await world.makeDevice({ disklet })
    expect(device.context.localUsers).deep.equals([])
    let account = await device.context.loginWithPassword(username, password, {
      otpKey: 'HELLO'
    })
    const id = await addWallet(account, 1)
    expect(await getText(path)).equals(text)
    expect((await listLoginFiles(disklet)).length).equals(2)

    // The login is still there after a restart, and keeps its new file:
    const device2 = await restartDevice(world, device)
    expect(device2.context.localUsers.length).equals(1)
    account = await device2.context.loginWithPIN(username, pin)
    const id2 = await addWallet(account, 2)
    expect(await getText(path)).equals(text)
    expect((await listLoginFiles(disklet)).length).equals(2)

    // If the old file works again, the newer one gets its keys,
    // whichever one the disk lists first:
    Object.assign(disklet, { getData, getText })
    disklet.list = async path => {
      const entries = Object.entries(await list(path))
      return Object.fromEntries(entries.reverse())
    }
    const device3 = await restartDevice(world, device2)
    expect(device3.context.localUsers.length).equals(1)
    account = await device3.context.loginWithPIN(username, pin)
    expect(account.allKeys.map(info => info.id)).includes.members([
      id,
      id2,
      info.id
    ])
    expect(await getText(path)).equals(text)

    // If only the older file works, changes still go into a newer one:
    const [newer] = (await listLoginFiles(disklet)).filter(
      name => name !== path
    )
    const newerText = await getText(newer)
    block(newer)
    const device4 = await restartDevice(world, device3)
    account = await device4.context.loginWithPIN(username, pin)
    await addWallet(account, 3)
    const { keyBoxes } = getStash(device4)
    expect(await getText(newer)).equals(newerText)
    Object.assign(disklet, { getData, getText })
    const device5 = await restartDevice(world, device4)
    expect(getStash(device5).keyBoxes).deep.equals(
      keyBoxes?.map(box => ({ firstCreated: undefined, ...box }))
    )

    // Forgetting the account removes all its files:
    block(path)
    const device6 = await restartDevice(world, device5)
    await device6.context.forgetAccount(account.rootLoginId)
    expect(await listLoginFiles(disklet)).deep.equals([])

    // So the next login can use the normal name:
    Object.assign(disklet, { getData, getText })
    await device6.context.loginWithPassword(username, password, {
      otpKey: 'HELLO'
    })
    expect(await listLoginFiles(disklet)).deep.equals([path])
  })

  it('a former account under the same name stays', async function () {
    const world = await setupUnlisted()
    const { device, id } = world

    // Add a former account with the same username:
    const oldTree: LoginStash = {
      ...getStash(device),
      children: [],
      keyBoxes: [],
      loginId: key(7, 32),
      passwordBox: undefined,
      unlistedKeyBoxes: getStash(device).unlistedKeyBoxes
    }
    const oldPath = `logins/${base58.stringify(oldTree.loginId)}.json`
    const childKey = getAppKey(device, childAppId)
    hideChild(world, childKey)
    getDbLogin(world.db).mnemonicBox = undefined
    const { mnemonicBox } = getStash(device)
    await device.context.close()
    const oldText = JSON.stringify(wasLoginStash(oldTree))
    await device.disklet.setText(oldPath, oldText)

    const logins: Array<(device: TestDevice) => Promise<EdgeAccount>> = [
      ({ context }) => context.loginWithPassword(username, password),
      ({ context }) =>
        context.loginWithRecovery2(recovery2Key, username, recovery2Answers)
    ]
    for (const login of logins) {
      const device2 = await world.makeDevice({ disklet: device.disklet })

      // Make sure the login finds the former account first:
      device2.ai.props.dispatch({
        type: 'LOGIN_STASH_SAVED',
        payload: asLoginStash(JSON.parse(oldText))
      })
      const otpKey = getDbLogin(world.db).otpKey
      getDbLogin(world.db).otpKey = undefined
      const account = await login(device2)
      getDbLogin(world.db).otpKey = otpKey

      expect(account.rootLoginId).equals(base58.stringify(rootKey.loginId))
      expect(account.allKeys.map(info => info.id)).includes(id)
      const stash = await readStash(device.disklet)
      expect(stash.unlistedKeyBoxes?.length).equals(1)
      expect(stash.asideChildren?.length).equals(1)
      expect(stash.mnemonicBox).deep.equals(mnemonicBox)
      expect(await device.disklet.getText(oldPath)).equals(oldText)
      await device2.context.close()
    }
  })

  it('ignores unlisted keys that do not fit', async function () {
    const { account, device } = await setup()
    const id = await addWallet(account, 1)
    const childKey = getAppKey(device, childAppId)
    const childId = await applyWallet(device, 2, childKey)
    const legacy = makeKeyInfo('wallet:legacy', makeTestKeys(3))

    const conflict = (info: EdgeWalletInfo): EdgeWalletInfo => ({
      ...info,
      keys: { ...info.keys, testKey: 'different' }
    })
    const since = new Date()
    const extra = { accepted: 0, attempts: 0, since }
    const only = makeKeyInfo('wallet:test', makeTestKeys(4))
    const boxes = [
      // Conflicts with its own login, a child, a legacy key, and each other:
      conflict(makeKeyInfo('wallet:test', makeTestKeys(1))),
      { ...makeKeyInfo('wallet:test', makeTestKeys(1)), type: 'wallet:x' },
      conflict(makeKeyInfo('wallet:test', makeTestKeys(2))),
      conflict(legacy),
      only,
      conflict(only),
      { ...only, id: 'bad' }
    ].map(info => ({ ...makeBox(device, info), ...extra }))
    boxes.push({ ...makeBox(device, only, key(9, 32)), ...extra })
    await changeStash(device, { unlistedKeyBoxes: boxes })

    const list = decryptAllWalletInfos(getStash(device), rootKey, [legacy], {})
    const getTestKey = (id: string): string | undefined =>
      list.find(info => info.id === id)?.keys.testKey
    expect(getTestKey(id)).equals('test 1')
    expect(getTestKey(childId)).equals('test 2')
    expect(getTestKey(legacy.id)).equals('test 3')
    expect(getTestKey(only.id)).equals('test 4')

    // The account still works, and everything is still on disk:
    await syncLogin(device.ai, rootKey)
    await device.context.loginWithPIN(username, pin)
    const stash = await readStash(device.disklet)
    expect(stash.unlistedKeyBoxes?.map(getBoxId)).deep.equals(
      boxes.map(getBoxId)
    )
  })

  it('compares keys as they are in the boxes', async function () {
    const { device } = await setup()
    const make = (type: string, keys: object): EdgeKeyBox =>
      makeBox(device, {
        ...makeKeyInfo('wallet:test', makeTestKeys(1)),
        type,
        keys
      })
    const check = async (
      listed: EdgeKeyBox,
      unlisted: EdgeKeyBox
    ): Promise<{ format?: string; usable: number }> => {
      const row = { ...unlisted, accepted: 0, attempts: 0, since: new Date() }
      await changeStash(device, {
        keyBoxes: [listed],
        unlistedKeyBoxes: [row]
      })
      const stash = getStash(device)
      const format = decryptKeyInfos(stash, rootKey.loginKey).find(
        info => info.type === 'wallet:bitcoin'
      )?.keys.format
      const all = decryptAllWalletInfos(stash, rootKey, [], {})
      expect(
        all.find(info => info.type === 'wallet:bitcoin')?.keys.format
      ).equals(format)
      return { format, usable: findUsableBoxes(stash, rootKey, () => {}).size }
    }

    // Each box can hold a part of the key:
    const bitcoinKey = 'test'
    expect(
      await check(
        make('wallet:bitcoin', { bitcoinKey }),
        make('wallet:bitcoin', { format: 'bip49' })
      )
    ).deep.equals({ format: 'bip49', usable: 1 })

    // The server's list can't hold two types for the same key:
    expect(
      await check(
        make('wallet:bitcoin', { bitcoinKey, format: 'bip49' }),
        make('wallet:bitcoin-bip49', { bitcoinKey })
      )
    ).deep.equals({ format: 'bip49', usable: 0 })
  })

  it('an unlisted key cannot stop a login', async function () {
    const { device } = await setup()
    const childKey = getAppKey(device, childAppId)
    const info = makeKeyInfo('wallet:test', makeTestKeys(1))
    const make = (testKey: string | null, loginKey?: Uint8Array): EdgeKeyBox =>
      makeBox(device, { ...info, keys: { ...info.keys, testKey } }, loginKey)
    const extra = { accepted: 0, attempts: 0, since: new Date() }

    // A key can't go from something to nothing, but the opposite is fine:
    const boxes = { root: make('a'), child: make(null, childKey.loginKey) }
    await changeStash(device, {
      unlistedKeyBoxes: [{ ...boxes.root, ...extra }],
      children: getStash(device).children?.map(child =>
        child.appId === childAppId
          ? { ...child, keyBoxes: [boxes.child] }
          : child
      )
    })
    const stash = getStash(device)
    const list = decryptAllWalletInfos(stash, rootKey, [], {})
    expect(list.find(({ id }) => id === info.id)?.keys.testKey).equals(null)
    expect(findUsableBoxes(stash, rootKey, () => {}).size).equals(0)
  })

  it('merges an older file', function () {
    const loginAuthBox = makePlainBox(0)
    const now = new Date(1000)
    const older = makeStash(1, {
      asideChildren: [makeStash(12, { keyBoxes: [makePlainBox(12)] })],
      children: [
        makeStash(2, { keyBoxes: [makePlainBox(2)] }),
        makeStash(3),
        makeStash(11, { keyBoxes: [makePlainBox(11)] })
      ],
      keyBoxes: [makePlainBox(1), makePlainBox(4)],
      loginAuthBox,
      mnemonicBox: makePlainBox(5),
      otpKey: key(1),
      rootKeyBox: makePlainBox(6),
      username: 'old',
      wipChange: makeStash(1, { keyBoxes: [makePlainBox(7)] })
    })
    const aside: AsideBox = {
      ...makePlainBox(8),
      field: 'keyBoxes',
      since: now
    }
    const newer = makeStash(1, {
      asideBoxes: [aside],
      asideChildren: [makeStash(11)],
      children: [makeStash(2), makeStash(12)],
      keyBoxes: [makePlainBox(1)],
      loginAuthBox,
      otpKey: key(2),
      rootKeyBox: makePlainBox(10),
      syncToken: 'token',
      username: 'new',
      wipChange: makeStash(1, { username: 'newest' })
    })
    const out = mergeOlderStash(newer, older, now)

    // The newer file wins:
    expect(out.keyBoxes).deep.equals(newer.keyBoxes)
    expect(out.otpKey).deep.equals(newer.otpKey)
    expect(out.rootKeyBox).deep.equals(newer.rootKeyBox)
    expect(out.username).equals('new')
    expect(out.wipChange).deep.equals(newer.wipChange)
    expect(out.syncToken).equals(undefined)

    // Everything else from the older one is still there:
    const row = { accepted: 0, attempts: 0, since: now }
    expect(out.unlistedKeyBoxes).deep.equals([{ ...makePlainBox(4), ...row }])
    expect(out.children?.[0].unlistedKeyBoxes).deep.equals([
      { ...makePlainBox(2), ...row }
    ])
    expect(out.children?.[1].unlistedKeyBoxes).deep.equals([
      { ...makePlainBox(12), ...row }
    ])
    expect(out.asideChildren?.length).equals(2)
    expect(out.asideChildren?.[0].unlistedKeyBoxes).deep.equals([
      { ...makePlainBox(11), ...row }
    ])
    expect(out.asideChildren?.[1]).deep.equals(makeStash(3))
    expect(out.mnemonicBox).deep.equals(older.mnemonicBox)
    expect(out.asideBoxes?.map(getBoxId)).has.members(
      [8, 6, 7].map(n => getBoxId(makePlainBox(n)))
    )
    expect(out.asideOtpKeys).deep.equals([{ otpKey: key(1), since: now }])

    // Merging again changes nothing:
    expect(wasLoginStash(mergeOlderStash(out, older, now))).deep.equals(
      wasLoginStash(out)
    )
  })

  it('an older file wins over just a name', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice()
    const { disklet } = device
    const before = getStash(device)
    await device.context.close()

    // A login without its 2FA key only stores a name and a voucher:
    const id = base58.stringify(rootKey.loginId)
    const nameOnly = makeStash(1, {
      loginId: rootKey.loginId,
      username,
      voucherAuth: key(1),
      voucherId: 'voucher'
    })
    await disklet.setText(
      `logins/${id}-5.json`,
      JSON.stringify(wasLoginStash(nameOnly))
    )
    const device2 = await world.makeDevice({ disklet })
    const stash = getStash(device2)
    expect(stash.otpKey).deep.equals(before.otpKey)
    expect(stash.children?.length).equals(before.children?.length)
    expect(stash.asideChildren).equals(undefined)
    expect(stash.voucherId).equals('voucher')
    await device2.context.loginWithPIN(username, pin)
  })

  it('a name keeps the children of an older file', function () {
    const loginAuthBox = makePlainBox(0)
    const older = makeStash(1, {
      children: [
        makeStash(2, { keyBoxes: [makePlainBox(2)], loginAuthBox }),
        makeStash(3, { loginAuthBox })
      ],
      username: 'old'
    })
    const newer = makeStash(1, {
      children: [
        makeStash(2, { keyBoxes: [makePlainBox(4)], loginAuthBox }),
        makeStash(5)
      ],
      username: 'new'
    })
    const getIds = (list: LoginStash[] = []): number[] =>
      list.map(child => child.loginId[0])

    // This happens in apps that have their own `appId`:
    const out = mergeOlderStash(newer, older)
    expect(out.username).equals('new')
    expect(getIds(out.children)).deep.equals([2, 5, 3])
    expect(out.children?.[0].keyBoxes).deep.equals([makePlainBox(4)])
    expect(out.children?.[0].unlistedKeyBoxes?.length).equals(1)

    // A full login can't use a child that is just a name:
    const full = mergeOlderStash(newer, { ...older, loginAuthBox })
    expect(full.loginAuthBox).deep.equals(loginAuthBox)
    expect(getIds(full.children)).deep.equals([2, 3])
    expect(getIds(full.asideChildren)).deep.equals([5])

    // The newer name and date win, if there are any:
    const fullOlder = {
      ...older,
      lastLogin: new Date(1),
      loginAuthBox,
      syncKeyBox: makePlainBox(6)
    }
    const dated = mergeOlderStash(
      { ...newer, lastLogin: new Date(2), syncKeyBox: makePlainBox(7) },
      fullOlder
    )
    expect(dated.lastLogin).deep.equals(new Date(2))
    expect(mergeOlderStash(makeStash(1), fullOlder)).includes({
      lastLogin: fullOlder.lastLogin,
      username: 'old'
    })

    // The keys that go with the older login stay in use:
    expect(dated.syncKeyBox).deep.equals(makePlainBox(6))
    expect(listBoxes(dated)).includes(getBoxId(makePlainBox(7)))
  })

  it('a name keeps the unfinished change of an older file', function () {
    const loginAuthBox = makePlainBox(0)
    const wipChange = makeStash(1, {
      loginAuthBox,
      otpKey: key(2),
      pin2Key: key(3),
      username: 'old'
    })
    const older = makeStash(1, { loginAuthBox, username: 'old', wipChange })
    const newer = makeStash(1, { username: 'new' })
    const renamed = { ...wipChange, username: 'new' }

    const out = mergeOlderStash(newer, older)
    expect(out.wipChange).deep.equals(renamed)
    expect(out.asideOtpKeys).equals(undefined)

    // The older file could be just a name too:
    const names = mergeOlderStash(newer, { ...older, loginAuthBox: undefined })
    expect(names.wipChange).deep.equals(renamed)
    const noName = mergeOlderStash(makeStash(1), {
      ...older,
      loginAuthBox: undefined
    })
    expect(noName.username).equals('old')
    expect(noName.wipChange).deep.equals(wipChange)

    // A change to just a name is no use to the older login:
    const newerWip = makeStash(1, { otpKey: key(4) })
    const both = mergeOlderStash({ ...newer, wipChange: newerWip }, older)
    expect(both.wipChange).deep.equals(renamed)
    expect(both.asideOtpKeys?.map(row => row.otpKey)).deep.equals([key(4)])
  })

  it('a finished change does not come back from an older file', function () {
    const loginAuthBox = makePlainBox(0)
    const older = makeStash(1, {
      children: [makeStash(2, { loginAuthBox })],
      wipChange: makeStash(1, {
        children: [makeStash(2, { loginAuthBox, otpKey: key(1) })]
      })
    })

    // The older file stays on disk, so it merges again at each start:
    const first = mergeOlderStash(makeStash(1), older)
    expect(first.wipChange).deep.equals(older.wipChange)
    const finished = makeStash(1, {
      children: [makeStash(2, { loginAuthBox, otpKey: key(2) })]
    })
    const second = mergeOlderStash(finished, older)
    expect(second.wipChange).equals(undefined)
    expect(second.children?.[0].otpKey).deep.equals(key(2))
    expect(listBoxes(second)).includes(`2FA ${base32.stringify(key(1))}`)
  })

  it('merging two files keeps every key', function () {
    const random = makeRandom(1)
    const maybe = <T>(make: () => T): T | undefined =>
      random(2) === 0 ? make() : undefined
    const box = (): EdgeKeyBox => makePlainBox(random(250))
    const now = new Date(1000)
    const row = { accepted: 0, attempts: 0, since: now }

    function makeTree(n: number, depth: number, wip: boolean): LoginStash {
      const children: LoginStash[] = []
      const asideChildren: LoginStash[] = []
      const count = depth > 0 ? 3 : 0
      for (let i = 1; i <= count; ++i) {
        const list = [children, asideChildren, undefined][random(3)]
        list?.push(makeTree(n * 10 + i, depth - 1, false))
      }
      return makeStash(n, {
        asideBoxes: maybe(() => [{ ...box(), field: 'keyBoxes', since: now }]),
        asideChildren: maybe(() => asideChildren),
        asideOtpKeys: maybe(() => [{ otpKey: key(random(250)), since: now }]),
        children: maybe(() => children),
        keyBoxes: maybe(() => [box(), box()]),
        loginAuthBox: maybe(box),
        mnemonicBox: maybe(box),
        otpKey: maybe(() => key(random(250))),
        parentBox: maybe(box),
        rootKeyBox: maybe(box),
        syncKeyBox: maybe(box),
        unlistedKeyBoxes: maybe(() => [{ ...box(), ...row }]),
        wipChange: wip ? maybe(() => makeTree(n, depth, false)) : undefined
      })
    }

    for (let i = 0; i < 2000; ++i) {
      const older = makeTree(1, 2, true)
      const newer = makeTree(1, 2, true)
      const out = new Set(listBoxes(mergeOlderStash(newer, older, now)))
      for (const id of [...listBoxes(older), ...listBoxes(newer)]) {
        if (!out.has(id)) throw new Error(`Round ${i} has no ${id}`)
      }
    }
  })

  it('forgets an account if a file cannot be deleted', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice()
    const { disklet } = device
    const [path] = await listLoginFiles(disklet)
    const text = await disklet.getText(path)
    await device.context.close()
    const stuck = path.replace('.json', '-7.json')
    const older = path.replace('.json', '-5.json')
    const copy = path.replace('logins/', 'loginsUnread/').replace('.', '-1.')
    await disklet.setText(stuck, text)
    await disklet.setText(older, text)
    await disklet.setText(path.replace('.json', '-9.json'), text)
    await disklet.setText(copy, text)

    const device2 = await world.makeDevice({ disklet })
    const { io } = device2.ai.props
    const { delete: deletePath } = io.disklet
    io.disklet.delete = async name => {
      if ([copy, older, stuck].includes(name)) throw new Error('Cannot delete')
      return await deletePath(name)
    }
    await device2.context.forgetAccount(base58.stringify(rootKey.loginId))
    io.disklet.delete = deletePath
    expect(device2.context.localUsers).deep.equals([])
    expect(await listLoginFiles(disklet)).deep.equals([stuck, older])

    // The next login replaces the newest file, so that can't win later:
    await device2.context.loginWithPassword(username, password, {
      otpKey: 'HELLO'
    })
    expect(await listLoginFiles(disklet)).deep.equals([stuck, older])
    expect(await disklet.getText(stuck)).not.equals(text)
    expect(await disklet.getText(older)).equals(text)
  })

  it('merges every file for a login', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice()
    const { disklet } = device
    const before = getStash(device)
    await device.context.close()

    // Each file has one key that the others don't:
    const id = base58.stringify(rootKey.loginId)
    const names = [`${id}.json`, 'other.json', `${id}-5.json`, `${id}-6.json`]
    for (let i = 0; i < names.length; ++i) {
      const box = makeBox(
        device,
        makeKeyInfo('wallet:test', makeTestKeys(20 + i))
      )
      const stash = { ...before, keyBoxes: [box] }
      await disklet.setText(
        `logins/${names[i]}`,
        JSON.stringify(wasLoginStash(stash))
      )
    }
    const device2 = await world.makeDevice({ disklet })
    expect(device2.context.localUsers.length).equals(1)
    const keys = decryptKeyInfos(getStash(device2), rootKey.loginKey)
      .map(info => info.keys.testKey)
      .filter(testKey => testKey != null)
    expect(keys).has.members(['test 20', 'test 21', 'test 22', 'test 23'])
  })

  it('merges the lists', async function () {
    const { device } = await setup()
    const makeWallet = (n: number, more: object = {}): EdgeKeyBox =>
      makeBox(
        device,
        makeKeyInfo('wallet:test', { ...makeTestKeys(n), ...more })
      )
    const stash = (
      keyBoxes: EdgeKeyBox[],
      unlisted: EdgeKeyBox[] = []
    ): LoginStash => ({
      appId: '',
      keyBoxes,
      loginId: rootKey.loginId,
      pendingVouchers: [],
      unlistedKeyBoxes: unlisted.map(box => ({ ...box, ...extra, since }))
    })
    const extra = { accepted: 0, attempts: 0 }
    const since = new Date(0)
    const now = new Date(1000)

    // Count the calls:
    let count = 0
    const decryptBox: DecryptBox = (box, key) => {
      ++count
      return decryptText(box, key)
    }
    const merge = (
      reply: EdgeKeyBox[],
      start: LoginStash | undefined,
      stored: LoginStash | undefined
    ): ReturnType<typeof mergeKeyBoxes> =>
      mergeKeyBoxes(reply, start, stored, rootKey.loginKey, {
        decryptBox,
        now
      })

    // Nothing unlisted:
    const [a, b, c, d] = [1, 2, 3, 4].map(n => makeWallet(n))
    expect(merge([a, a, b], stash([a]), stash([a]))).deep.equals({
      coveredBoxes: undefined,
      keptNew: false,
      keyBoxes: [a, b],
      unlistedKeyBoxes: undefined
    })
    expect(merge([a], undefined, undefined).keyBoxes).deep.equals([a])
    expect(count).equals(0)

    // Old, unlisted, and new:
    expect(merge([a], stash([a, b], [c]), stash([a, b, d], [c]))).deep.equals({
      coveredBoxes: undefined,
      keptNew: true,
      keyBoxes: [a, d],
      unlistedKeyBoxes: [
        { ...c, ...extra, since },
        { ...b, ...extra, since: now }
      ]
    })

    // The same contents in different boxes:
    const same = makeWallet(1)
    const more = makeWallet(1, { extra: { deep: [1] } })
    const more2 = makeWallet(1, { extra: { deep: [1] } })
    expect(merge([a], stash([same]), stash([same]))).deep.equals({
      coveredBoxes: [{ ...same, field: 'keyBoxes', since: now }],
      keptNew: false,
      keyBoxes: [a],
      unlistedKeyBoxes: undefined
    })
    expect(
      merge([a], stash([more]), stash([more])).unlistedKeyBoxes?.length
    ).equals(1)
    expect(
      merge([a, more2], stash([more]), stash([more])).unlistedKeyBoxes
    ).equals(undefined)
    const bad = makeBox(
      device,
      makeKeyInfo('wallet:test', makeTestKeys(1)),
      key(1, 32)
    )
    expect(merge([a, bad], stash([bad]), stash([bad])).unlistedKeyBoxes).equals(
      undefined
    )
    expect(
      merge([a], stash([bad]), stash([bad])).unlistedKeyBoxes?.length
    ).equals(1)

    // A late answer can have the former contents of a key:
    const info = makeKeyInfo('wallet:test', makeTestKeys(1))
    const newer = makeBox(device, { ...info, keys: { testKey: 'changed' } })
    const late = merge([a, b], stash([a]), stash([newer]))
    expect(late).deep.equals({
      coveredBoxes: [{ ...a, field: 'keyBoxes', since: now }],
      keptNew: true,
      keyBoxes: [b, newer],
      unlistedKeyBoxes: undefined
    })
    const walletKeys = decryptKeyInfos(stash(late.keyBoxes), rootKey.loginKey)
    expect(walletKeys.map(info => info.keys.testKey)).includes('changed')

    // Both stay in use if they agree:
    expect(merge([a], stash([a]), stash([more]))).deep.equals({
      coveredBoxes: undefined,
      keptNew: true,
      keyBoxes: [a, more],
      unlistedKeyBoxes: undefined
    })

    // Lots of boxes:
    const listed = Array.from({ length: 300 }, (_, i) => makeWallet(i))
    const unlisted = Array.from({ length: 300 }, (_, i) => makeWallet(i + 300))
    count = 0
    const big = merge(listed, stash(unlisted), stash(unlisted))
    expect(big.unlistedKeyBoxes?.length).equals(300)
    expect(count).equals(600)

    const bigStash = stash(big.keyBoxes, big.unlistedKeyBoxes)
    count = 0
    expect(
      decryptAllWalletInfos(bigStash, rootKey, [], {}, decryptBox).length
    ).equals(600)
    expect(count).equals(600)
    count = 0
    expect(
      decryptKeyInfos(bigStash, rootKey.loginKey, decryptBox).length
    ).equals(600)
    expect(count).equals(600)
  })

  it('a key stays when the server replaces its box', async function () {
    const { account, db, device } = await setup()
    await addWallet(account, 1)
    const box = getDbLogin(db).keyBoxes.slice(-1)[0]
    const info = makeKeyInfo('wallet:test', makeTestKeys(1))

    // The same key, in a different box:
    const { keyBoxes } = getDbLogin(db)
    keyBoxes.splice(-1, 1, makeBox(device, info))
    for (let i = 0; i < 2; ++i) {
      await syncLogin(device.ai, rootKey)
      touchServer(db)
      const stash = await readStash(device.disklet)
      expect(stash.keyBoxes?.length).equals(keyBoxes.length)
      expect(stash.unlistedKeyBoxes).equals(undefined)
      expect(stash.asideBoxes?.map(getBoxId)).deep.equals([getBoxId(box)])
      expect(listKeys(device)).includes(info.id)
    }
  })

  it('logs in after an edge login that names a new app', async function () {
    const world = await setup()
    const app = await world.makeDevice({ appId: childAppId, cleanDevice: true })
    const login = async (): Promise<void> => {
      const account = await app.context.loginWithPassword(username, password, {
        otpKey: 'HELLO'
      })
      expect(account.appId).equals(childAppId)
      await account.logout()
    }
    await login()

    // The account gains a login that the app has not heard about:
    const other = await world.makeDevice({
      appId: 'brand-new',
      cleanDevice: true
    })
    await (await edgeLogin(world.account, other)).logout()
    await (await edgeLogin(world.account, app)).logout()

    // The app still has the whole account, so this works offline:
    await world.world.goOffline(true)
    await login()
    await world.world.goOffline(false)
    await syncLogin(app.ai, rootKey)
    const { children = [] } = getStash(app)
    expect(children.map(child => child.appId)).includes('brand-new')
    await login()
  })

  it('logs in after an edge login through an app it has not heard of', async function () {
    const world = await setup()

    // This device has the whole account, and then changes to another app:
    const old = await world.makeDevice({ cleanDevice: true })
    await old.context.loginWithPassword(username, password, { otpKey: 'HELLO' })
    const middle = await world.makeDevice({
      appId: 'middle',
      cleanDevice: true
    })
    const middleAccount = await edgeLogin(world.account, middle)
    const deep = await restartDevice(world, old, { appId: 'deep' })
    const account = await edgeLogin(middleAccount, deep)
    expect(account.appId).equals('deep')
    await account.logout()

    // Only the server can tell us how to open the login in the middle:
    const account2 = await deep.context.loginWithPassword(username, password)
    expect(account2.appId).equals('deep')
    expect(account2.rootLoginId).equals(base58.stringify(rootKey.loginId))
  })

  it('an unfinished change settles after an edge login with a new username', async function () {
    const world = await setup()
    await world.account.deletePassword()
    const app = await world.makeDevice({ appId: childAppId, cleanDevice: true })
    await (await edgeLogin(world.account, app)).logout()
    const childKey = getAppKey(world.device, childAppId)

    await world.world.goOffline(true)
    await expectRejection(applyWallet(app, 1, childKey))
    await world.world.goOffline(false)
    expect(getStash(app).wipChange).not.equals(undefined)

    await world.account.changeUsername({ username: newUsername })
    await (await edgeLogin(world.account, app)).logout()
    expect(getStash(app).username).equals(newUsername)
    touchServer(world.db, childKey.loginId)
    await syncLogin(app.ai, childKey)
    expect(getStash(app).wipChange).equals(undefined)
  })

  it('an unfinished change settles after a 2FA error with a new username', async function () {
    this.timeout(30000) // This hashes several passwords
    const world = await setup()
    const app = await world.makeDevice({ appId: childAppId, cleanDevice: true })
    await (await edgeLogin(world.account, app)).logout()
    const childKey = getAppKey(world.device, childAppId)
    await world.world.goOffline(true)
    await expectRejection(applyWallet(app, 1, childKey))
    await world.world.goOffline(false)

    await world.account.changeUsername({ password, username: newUsername })
    await expectRejection(
      app.context.loginWithPassword(newUsername, password),
      'OtpError: Invalid OTP token'
    )
    expect(getStash(app).username).equals(newUsername)
    expect(getStash(app).wipChange?.username).equals(newUsername)
    await (await edgeLogin(world.account, app)).logout()
    touchServer(world.db, childKey.loginId)
    await syncLogin(app.ai, childKey)
    expect(getStash(app).wipChange).equals(undefined)
  })

  it('keeps the key of an unfinished 2FA change', async function () {
    const world = await setup()
    const { account, db, device } = world
    const oldKey = getStash(device).otpKey
    await account.disableOtp()
    await syncLogin(device.ai, rootKey)
    await world.world.goOffline(true)
    await expectRejection(account.enableOtp(1000))

    // The failure starts a sync of its own, so let that one fail too:
    await expectRejection(syncLogin(device.ai, rootKey))
    await world.world.goOffline(false)
    const otpKey = getStash(device).wipChange?.otpKey
    if (otpKey == null) throw new Error('No 2FA key')

    // The request could still arrive, so "no news" settles nothing:
    const requests = watchRequests()
    await syncLogin(device.ai, rootKey)
    expect(requests).deep.equals(['/v2/sync'])
    expect(getStash(device).wipChange?.otpKey).deep.equals(otpKey)

    // An answer without the change settles it, but the key stays on disk:
    for (let i = 0; i < 2; ++i) {
      touchServer(db)
      await syncLogin(device.ai, rootKey)
      const stash = await readStash(device.disklet)
      expect(stash.wipChange).equals(undefined)
      expect(stash.otpKey).equals(undefined)
      expect(stash.asideOtpKeys?.map(row => row.otpKey)).deep.equals([
        oldKey,
        otpKey
      ])
    }

    // Nothing else gets to see it:
    const sent = sanitizeLoginStash(getStash(device), '')
    expect(sent.asideOtpKeys).equals(undefined)
  })

  for (const second of ['enableOtp', 'disableOtp'] as const) {
    it(`keeps the 2FA key of a lost answer after ${second}`, async function () {
      const world = await setup()
      const { account, device } = world
      await account.disableOtp()
      await syncLogin(device.ai, rootKey)
      const readKeys = async (): Promise<string[]> => {
        const { asideOtpKeys = [], wipChange } = await readStash(device.disklet)
        return [...asideOtpKeys, ...(wipChange?.asideOtpKeys ?? [])].map(row =>
          base64.stringify(row.otpKey)
        )
      }

      // The server accepts the change, but the answer never arrives:
      const stop = loseAnswers('/v2/login/otp')
      await expectRejection(account.enableOtp(1000))
      stop()
      const { otpKey } = getDbLogin(world.db)
      if (otpKey == null) throw new Error('No 2FA key')
      expect(getStash(device).wipChange?.otpKey).deep.equals(otpKey)

      // Without the code, the server refuses another change:
      await expectRejection(
        second === 'enableOtp' ? account.enableOtp(1000) : account.disableOtp()
      )
      expect(getStash(device).wipChange?.otpKey).not.deep.equals(otpKey)
      expect(await readKeys()).includes(base64.stringify(otpKey))

      // That key still works, and it stays once everything settles:
      await account.repairOtp(base32.stringify(otpKey))
      const stash = await readStash(device.disklet)
      expect(stash.wipChange).equals(undefined)
      expect(stash.otpKey).deep.equals(otpKey)
      expect(await readKeys()).includes(base64.stringify(otpKey))
    })
  }

  for (const how of ['the server', 'duress mode']) {
    it(`keeps a 2FA key that ${how} turns off`, async function () {
      const { db, device } = await setup()
      const { ai } = device
      const [accountId] = ai.props.state.accountIds
      const { asideOtpKeys, otpKey } = getStash(device)
      expect(asideOtpKeys).equals(undefined)
      if (otpKey == null) throw new Error('No 2FA key')

      if (how === 'the server') {
        getDbLogin(db).otpKey = undefined
        touchServer(db)
        await syncLogin(ai, rootKey)
        expect(getStash(device).otpKey).equals(undefined)
      } else {
        await disableTempOtp(ai, accountId)
        expect(getStash(device).otpKey).equals(undefined)
        await enableTempOtp(ai, accountId)
        expect(getStash(device).otpKey).not.deep.equals(otpKey)
      }
      const stash = await readStash(device.disklet)
      expect(stash.asideOtpKeys?.map(row => row.otpKey)).deep.equals([otpKey])
    })
  }

  it('describes unlisted keys like any other', async function () {
    const { device } = await setup()
    const childKey = getAppKey(device, childAppId)
    const extra = { accepted: 0, attempts: 0, since: new Date() }
    const makeDated = (
      n: number,
      time: number,
      sessionKey: SessionKey = rootKey
    ): EdgeKeyBox => ({
      ...makeBox(
        device,
        makeKeyInfo('wallet:test', makeTestKeys(n)),
        sessionKey.loginKey
      ),
      created: new Date(time)
    })
    const { stashTree } = getStashById(device.ai, rootKey.loginId)
    const stash: LoginStash = {
      ...stashTree,
      children: stashTree.children?.map(child =>
        child.appId === childAppId
          ? {
              ...child,
              unlistedKeyBoxes: [
                {
                  // The server has listed this one with a later date:
                  ...makeDated(2, 9000, childKey),
                  ...extra,
                  firstCreated: new Date(2000)
                }
              ]
            }
          : child
      ),
      keyBoxes: [makeDated(3, 5000)],
      unlistedKeyBoxes: [makeDated(1, 1000), makeDated(3, 3000)].map(box => ({
        ...box,
        ...extra
      }))
    }
    const infos = decryptAllWalletInfos(stash, rootKey, [], {})
    const getInfo = (n: number): object => {
      const { id } = makeKeyInfo('wallet:test', makeTestKeys(n))
      const info = infos.find(info => info.id === id)
      return {
        appIds: info?.appIds,
        created: info?.created
      }
    }
    expect(getInfo(1)).deep.equals({
      appIds: [''],
      created: new Date(1000)
    })
    expect(getInfo(2)).deep.equals({
      appIds: [childAppId],
      created: new Date(2000)
    })
    // The same key in both lists, where the earliest date counts:
    expect(getInfo(3)).deep.equals({
      appIds: [''],
      created: new Date(3000)
    })
  })

  it('loads a login with a mnemonic from another answer', async function () {
    const { device } = await setup()
    const { io } = device.ai.props
    const encryptMnemonic = (seedKey: Uint8Array): EdgeBox =>
      encrypt(
        io,
        utf8.parse('some words'),
        hmacSha256(seedKey, utf8.parse('infoKey'))
      )
    const rootKeyBox = encrypt(io, key(2, 32), rootKey.loginKey)
    const countKeys = async (mnemonicBox: EdgeBox): Promise<number> => {
      await changeStash(device, { mnemonicBox, rootKeyBox })
      return decryptKeyInfos(getStash(device), rootKey.loginKey).filter(
        info => info.type === 'wallet:bitid'
      ).length
    }
    expect(await countKeys(encryptMnemonic(key(2, 32)))).equals(1)
    const other = encryptMnemonic(key(3, 32))
    expect(await countKeys(other)).equals(0)
    await device.context.loginWithPIN(username, pin)
    expect((await readStash(device.disklet)).mnemonicBox).deep.equals(other)
  })

  it('a sync without a stored child changes nothing', async function () {
    const world = await setup()
    const { device } = world
    const childKey = getAppKey(device, childAppId)
    const id = await applyWallet(device, 1, childKey)
    await syncLogin(device.ai, rootKey)
    const before = await readStash(device.disklet)
    const stash = getStash(device)

    hideChild(world, childKey)
    await expectRejection(syncLogin(device.ai, rootKey))
    expect(await readStash(device.disklet)).deep.equals(before)
    expect(getStash(device)).equals(stash)
    expect(listKeys(device)).includes(id)
  })

  it('finishes a child login that has been set aside', async function () {
    const { device } = await setup()
    const childKey = getAppKey(device, childAppId)
    await applyWallet(device, 1, childKey)
    const { children = [] } = getStash(device)
    const child = getStash(device, childKey.loginId)
    await changeStash(device, {
      asideChildren: [child],
      children: children.filter(other => other !== child)
    })

    // The creation brings a key of its own:
    const info = makeKeyInfo('wallet:test', makeTestKeys(2))
    const newBox = makeBox(device, info, childKey.loginKey)
    await applyKit(device.ai, rootKey, {
      loginId: rootKey.loginId,
      server: undefined,
      serverPath: '',
      stash: { children: [{ ...child, keyBoxes: [newBox] }] }
    })
    const stash = await readStash(device.disklet)
    expect(stash.asideChildren ?? []).deep.equals([])
    expect(
      getStash(device, childKey.loginId).keyBoxes?.map(getBoxId)
    ).deep.equals([...(child.keyBoxes ?? []), newBox].map(getBoxId))
  })

  it('an edge login keeps a pending voucher', async function () {
    const world = await setup()
    const { account } = world
    const device = await world.makeDevice({ cleanDevice: true })
    await expectRejection(
      device.context.loginWithPassword(username, password),
      'OtpError: Invalid OTP token'
    )
    const { voucherAuth, voucherId } = getStash(device)
    expect(voucherId).not.equals(undefined)

    // A full answer would use up the voucher, so lose that.
    // The approving device only needs its quick check:
    await syncLogin(world.device.ai, rootKey)
    const stop = loseAnswers('/v2/login')
    await expectRejection(edgeLogin(account, device))
    stop()
    const stash = getStash(device)
    expect(stash.loginAuthBox).not.equals(undefined)
    expect(stash).deep.includes({ voucherAuth, voucherId })
  })

  it('duress mode keeps the 2FA key of an unfinished change', async function () {
    const world = await setup()
    const { account, device } = world
    const { ai } = device
    const [accountId] = ai.props.state.accountIds
    await account.disableOtp()
    await world.world.goOffline(true)
    await expectRejection(account.enableOtp(1000))
    await expectRejection(syncLogin(ai, rootKey))
    const otpKey = getStash(device).wipChange?.otpKey
    if (otpKey == null) throw new Error('No 2FA key')

    for (const change of [enableTempOtp, disableTempOtp]) {
      await change(ai, accountId)
      const stash = await readStash(device.disklet)
      expect(stash.wipChange?.otpKey).deep.equals(stash.otpKey)
      expect(
        stash.asideOtpKeys?.map(row => base32.stringify(row.otpKey))
      ).includes(base32.stringify(otpKey))
    }
    await world.world.goOffline(false)
  })

  it('reads old files', async function () {
    const { device } = await setup()
    const raw: any = wasLoginStash(getStash(device))
    expect(raw.unlistedKeyBoxes).equals(undefined)
    for (const box of raw.keyBoxes) delete box.created
    expect(asLoginStash(raw).keyBoxes?.length).equals(raw.keyBoxes.length)
  })

  for (const next of ['an answer', 'an edge login']) {
    it(`${next} sets an unfinished key aside`, async function () {
      const world = await setup()
      const { account, db, device } = world
      const childKey = getAppKey(device, childAppId)
      const other = await world.makeDevice({ cleanDevice: true })
      const otherAccount = await other.context.loginWithPassword(
        username,
        password,
        { otpKey: 'HELLO' }
      )
      const oldBoxes = getStash(device).keyBoxes ?? []

      // The server never sees these wallets:
      await world.world.goOffline(true)
      await expectRejection(addWallet(account, 1))
      await expectRejection(applyWallet(device, 2, childKey))
      await world.world.goOffline(false)
      const { wipChange } = getStash(device)
      if (wipChange == null) throw new Error('No unfinished change')
      const box = wipChange.keyBoxes?.slice(-1)[0]
      const childBox = wipChange.children
        ?.find(child => child.appId === childAppId)
        ?.keyBoxes?.slice(-1)[0]
      if (box == null || childBox == null) throw new Error('No boxes')

      let device2 = device
      if (next === 'an edge login') {
        device2 = await restartDevice(world, device)
        await edgeLogin(otherAccount, device2)
      }
      const requests = watchRequests()
      sendKeysConfig.firstWaitMs = 0
      for (let i = 0; i < 2; ++i) {
        touchServer(db)
        await syncLogin(device2.ai, rootKey)
      }
      device2 = await restartDevice(world, device2)
      const account2 = await device2.context.loginWithPIN(username, pin)

      // The keys are on disk, but not in use, and not sent:
      const checkStash = async (): Promise<void> => {
        const stash = await readStash(device2.disklet)
        expect(stash.wipChange).equals(undefined)
        expect(stash.unlistedKeyBoxes).equals(undefined)
        expect(stash.asideBoxes?.map(getBoxId)).deep.equals([getBoxId(box)])
        expect(stash.asideBoxes?.[0].field).equals('keyBoxes')
        const child = stash.children?.find(child => child.appId === childAppId)
        expect(child?.asideBoxes?.map(getBoxId)).deep.equals([
          getBoxId(childBox)
        ])
      }
      await checkStash()
      expect(getStash(device2).keyBoxes?.map(getBoxId)).deep.equals(
        oldBoxes.map(getBoxId)
      )
      const { id } = makeKeyInfo('wallet:test', makeTestKeys(1))
      const { id: childId } = makeKeyInfo('wallet:test', makeTestKeys(2))
      expect(listKeys(device2)).not.includes(id)
      expect(listKeys(device2)).not.includes(childId)
      expect(requests).not.includes('/v2/login/keys')

      // More changes leave them alone:
      await addWallet(account2, 3)
      touchServer(db)
      await syncLogin(device2.ai, rootKey)
      await checkStash()

      // They stay on this device:
      const clean = await world.makeDevice({ cleanDevice: true })
      await edgeLogin(account2, clean)
      const received = await clean.disklet.getText(
        (await listLoginFiles(clean.disklet))[0]
      )
      expect(received).not.includes('asideBoxes')
      expect(received).not.includes(base64.stringify(box.data_base64))
    })
  }

  it('an edge login only sends what is in use', async function () {
    const { device } = await setup()
    const { stashTree } = getStashById(device.ai, rootKey.loginId)
    const { io } = device.ai.props
    const makeSecret = (): EdgeKeyBox => ({
      created: undefined,
      ...encrypt(io, utf8.parse('secret'), rootKey.loginKey)
    })
    const makeChild = (n: number): LoginStash => ({
      appId: 'aside',
      keyBoxes: [makeSecret()],
      loginId: key(n, 32),
      pendingVouchers: []
    })
    const asideBoxes = [
      { ...makeSecret(), field: 'keyBoxes', since: new Date() }
    ]
    await changeStash(device, {
      asideBoxes,
      asideChildren: [makeChild(8)],
      children: stashTree.children?.map(child => ({
        ...child,
        asideBoxes,
        asideChildren: [makeChild(9)]
      })),
      wipChange: { ...stashTree, keyBoxes: [makeSecret()] }
    })

    const sent = sanitizeLoginStash(getStash(device), '')
    const checkLogin = (stash: LoginStash): void => {
      const { asideBoxes, asideChildren, children = [], wipChange } = stash
      expect([asideBoxes, asideChildren, wipChange]).deep.equals([
        undefined,
        undefined,
        undefined
      ])
      children.forEach(checkLogin)
    }
    checkLogin(sent)
    expect(sent.children?.length).equals(stashTree.children?.length)
    expect(sent.keyBoxes).deep.equals(stashTree.keyBoxes)
  })

  it('does not take over an unfinished change', async function () {
    const { device } = await setup()
    const { stashTree } = getStashById(device.ai, rootKey.loginId)
    const { io } = device.ai.props
    const box: EdgeKeyBox = {
      created: undefined,
      ...encrypt(io, utf8.parse('secret'), rootKey.loginKey)
    }
    const received = {
      ...stashTree,
      wipChange: {
        ...stashTree,
        keyBoxes: [...(stashTree.keyBoxes ?? []), box]
      }
    }
    const mine = { ...stashTree, wipChange: { ...stashTree } }
    for (const stored of [undefined, stashTree, mine]) {
      const out = mergeReceivedStash(received, stored)
      expect(out.wipChange).equals(undefined)
      expect(out.asideBoxes?.map(getBoxId)).deep.equals([getBoxId(box)])
      expect(out.keyBoxes).deep.equals(stashTree.keyBoxes)
    }
  })

  it('sets replaced key fields aside', async function () {
    const world = await setup()
    const { db, device } = world
    const login = getDbLogin(db)
    const { io } = device.ai.props
    const infoKey = hmacSha256(key(2, 32), utf8.parse('infoKey'))
    const makeFields = (): Pick<
      LoginStash,
      'mnemonicBox' | 'rootKeyBox' | 'syncKeyBox'
    > => ({
      mnemonicBox: encrypt(io, utf8.parse('some words'), infoKey),
      rootKeyBox: encrypt(io, key(2, 32), rootKey.loginKey),
      syncKeyBox: encrypt(io, key(1), rootKey.loginKey)
    })
    const first = makeFields()
    const second = makeFields()

    Object.assign(login, first)
    await syncLogin(device.ai, rootKey)
    const before = getStash(device).asideBoxes ?? []
    Object.assign(login, second)
    await syncLogin(device.ai, rootKey)
    touchServer(db)
    await syncLogin(device.ai, rootKey)

    const stash = await readStash(device.disklet)
    expect(stash).deep.includes(second)
    expect(
      stash.asideBoxes
        ?.slice(before.length)
        .map(box => [box.field, getBoxId(box)])
    ).deep.equals(
      Object.entries(first).map(([field, box]) => [
        field,
        getBoxId(box ?? login.keyBoxes[0])
      ])
    )
  })

  it('sets keys aside throughout a login', function () {
    const since = new Date(0)
    const now = new Date(1000)
    const old: AsideBox = { ...makePlainBox(9), field: 'keyBoxes', since }

    // A child that never finished, and one that is already aside:
    const stash = makeStash(1, {
      asideBoxes: [old],
      asideChildren: [makeStash(2)],
      children: [makeStash(3, { parentBox: makePlainBox(3) })],
      keyBoxes: [makePlainBox(1)]
    })
    const newChild = makeStash(4, { keyBoxes: [makePlainBox(4)] })
    const wipChange = makeStash(1, {
      children: [
        makeStash(2, { keyBoxes: [makePlainBox(2)] }),
        makeStash(3, { parentBox: makePlainBox(5) }),
        newChild
      ],
      keyBoxes: [makePlainBox(1), makePlainBox(9), makePlainBox(6)]
    })
    const out = setWipKeysAside(stash, wipChange, now)
    expect(out.asideBoxes).deep.equals([
      old,
      { ...makePlainBox(6), field: 'keyBoxes', since: now }
    ])
    expect(out.children?.[0].parentBox).deep.equals(makePlainBox(3))
    expect(out.children?.[0].asideBoxes).deep.equals([
      { ...makePlainBox(5), field: 'parentBox', since: now }
    ])
    expect(out.asideChildren?.[0].asideBoxes).deep.equals([
      { ...makePlainBox(2), field: 'keyBoxes', since: now }
    ])
    expect(out.asideChildren?.[1]).equals(newChild)
    expect(wasLoginStash(setWipKeysAside(out, wipChange, now))).deep.equals(
      wasLoginStash(out)
    )
    expect(asLoginStash(wasLoginStash(out)).asideBoxes).deep.equals(
      out.asideBoxes
    )

    // A file from another version can have different fields:
    const raw: any = wasLoginStash(out)
    raw.asideBoxes[0].field = 'newBox'
    expect(asLoginStash(raw).asideBoxes?.[0].field).equals('newBox')

    // An unfinished change stays if there is only a name:
    const named = mergeReceivedStash(
      makeStash(1, { username: 'new' }),
      { ...stash, wipChange },
      now
    )
    expect(named.wipChange).deep.equals({ ...wipChange, username: 'new' })
    expect(named.asideBoxes).deep.equals([old])

    // Unless the change is to the name itself:
    const rename = { ...wipChange, username: 'mine' }
    const renamed = mergeReceivedStash(
      makeStash(1, { username: 'new' }),
      { ...stash, wipChange: rename },
      now
    )
    expect(renamed.username).equals('new')
    expect(renamed.wipChange).equals(rename)

    // Other devices can have different 2FA keys:
    const withOtp = mergeReceivedStash(
      makeStash(1, { loginAuthBox: makePlainBox(0), otpKey: key(1) }),
      {
        ...stash,
        asideOtpKeys: [{ otpKey: key(2), since }],
        otpKey: key(3),
        wipChange: { ...wipChange, otpKey: key(4) }
      },
      now
    )
    expect(withOtp.otpKey).deep.equals(key(1))
    expect(withOtp.asideOtpKeys).deep.equals([
      { otpKey: key(2), since },
      { otpKey: key(3), since: now },
      { otpKey: key(4), since: now }
    ])

    // If some keys are not listed, the next sync needs a full answer:
    const received = makeStash(1, {
      keyBoxes: [makePlainBox(1)],
      loginAuthBox: makePlainBox(0),
      syncToken: 'token'
    })
    expect(mergeReceivedStash(received, stash, now).syncToken).equals('token')
    const unlisted = { ...stash, keyBoxes: [makePlainBox(1), makePlainBox(2)] }
    expect(mergeReceivedStash(received, unlisted, now).syncToken).equals(
      undefined
    )

    // The same thing goes for the keys of a child:
    const childReceived = {
      ...received,
      children: [makeStash(3, { loginAuthBox: makePlainBox(0) })]
    }
    const childStored = makeStash(1, {
      children: [makeStash(3, { keyBoxes: [makePlainBox(3)], leftOutKeys: 1 })],
      syncToken: 'token'
    })
    for (const tree of [
      childReceived,
      makeStash(1, { children: childReceived.children })
    ]) {
      const out = mergeReceivedStash(tree, childStored, now)
      expect(out.children?.[0].unlistedKeyBoxes?.length).equals(1)
      expect(out.children?.[0].leftOutKeys).equals(1)
      expect(out.syncToken).equals(undefined)
    }

    // An edge login brings different fields:
    const loginAuthBox = makePlainBox(0)
    const merged = mergeReceivedStash(
      makeStash(1, {
        children: [makeStash(3, { loginAuthBox, parentBox: makePlainBox(7) })],
        loginAuthBox,
        rootKeyBox: makePlainBox(8)
      }),
      { ...stash, rootKeyBox: makePlainBox(10), syncKeyBox: makePlainBox(11) },
      now
    )
    expect(merged.syncKeyBox).deep.equals(makePlainBox(11))
    expect(merged.asideBoxes).deep.equals([
      old,
      { ...makePlainBox(10), field: 'rootKeyBox', since: now }
    ])
    expect(merged.children?.[0].asideBoxes).deep.equals([
      { ...makePlainBox(3), field: 'parentBox', since: now }
    ])
  })

  it('a created login can have unlisted keys already', function () {
    const now = new Date(1000)
    const row = {
      ...makePlainBox(1),
      accepted: 0,
      attempts: 0,
      lastAttempt: undefined,
      since: now
    }
    const out = mergeCreatedStash(
      makeStash(1, { unlistedKeyBoxes: [row] }),
      makeStash(1, { keyBoxes: [makePlainBox(1), makePlainBox(2)] })
    )
    expect(out.keyBoxes).deep.equals([makePlainBox(2)])
    expect(out.unlistedKeyBoxes).deep.equals([row])
  })

  it('every key stays, in any order of events', async function () {
    // Run more with `LOGIN_TEST_SEEDS=1-200`, or one with `LOGIN_TEST_SEEDS=57`:
    const { LOGIN_TEST_SEEDS = '1-15' } = process.env
    const match = LOGIN_TEST_SEEDS.match(/^(\d+)(?:-(\d+))?$/)
    const first = Number(match?.[1])
    const last = Number(match?.[2] ?? first)
    if (!(first <= last)) throw new Error('Invalid LOGIN_TEST_SEEDS')
    this.timeout((last - first + 1) * 8000)
    Object.assign(sendKeysConfig, { firstWaitMs: 0, waitsMs: [0] })
    for (let seed = first; seed <= last; ++seed) await runRandomEvents(seed)
  })
})

function key(n: number, length: number = 20): Uint8Array {
  return new Uint8Array(length).fill(n)
}

function makePlainBox(n: number): EdgeKeyBox {
  return {
    created: undefined,
    data_base64: new Uint8Array(1),
    encryptionType: 0,
    iv_hex: new Uint8Array([n])
  }
}

function makeStash(n: number, rest: Partial<LoginStash> = {}): LoginStash {
  return {
    appId: `app ${n}`,
    loginId: new Uint8Array(32).fill(n),
    pendingVouchers: [],
    ...rest
  }
}

/** Collects every key box in a login file, wherever it is. */
function listBoxes(stash: LoginStash): string[] {
  const out = [
    ...(stash.keyBoxes ?? []),
    ...(stash.unlistedKeyBoxes ?? []),
    ...(stash.asideBoxes ?? [])
  ].map(getBoxId)
  for (const box of [
    stash.mnemonicBox,
    stash.parentBox,
    stash.rootKeyBox,
    stash.syncKeyBox
  ]) {
    if (box != null) out.push(getBoxId(box))
  }
  // 2FA keys count too:
  const otpKeys = (stash.asideOtpKeys ?? []).map(row => row.otpKey)
  if (stash.otpKey != null) otpKeys.push(stash.otpKey)
  out.push(...otpKeys.map(otpKey => `2FA ${base32.stringify(otpKey)}`))

  if (stash.wipChange != null) out.push(...listBoxes(stash.wipChange))
  for (const child of stash.children ?? []) out.push(...listBoxes(child))
  for (const child of stash.asideChildren ?? []) out.push(...listBoxes(child))
  return out
}

const defaultWaitMs = closeConfig.waitMs

/** A simple random number generator, so failures can be repeated. */
function makeRandom(seed: number): (n: number) => number {
  let state = seed
  return n => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return Math.floor((state / 2 ** 32) * n)
  }
}

async function runRandomEvents(seed: number): Promise<void> {
  const random = makeRandom(seed)
  const world = makeTestWorld()
  let device = await makeUsedDevice(world)
  const other = await world.makeDevice({ cleanDevice: true })
  const otherAccount = await other.context.loginWithPassword(
    username,
    password,
    { otpKey: 'HELLO' }
  )
  const childKey = getAppKey(device, childAppId)
  const pickKey = (): SessionKey => (random(3) === 0 ? childKey : rootKey)

  const seen = new Set<string>()
  const usable = new Set<string>()
  const pending: Array<Promise<unknown>> = []
  const run = (task: Promise<unknown>): void => {
    pending.push(task.catch(() => {}))
  }
  const held: Array<{ release: () => void; lose: () => void }> = []
  const settle = async (): Promise<void> => {
    for (const answer of held.splice(0)) {
      if (random(3) === 0) answer.lose()
      else answer.release()
    }
    await Promise.all(pending.splice(0))
  }

  let n = 0
  const addOne = (): number => {
    n = n + 1
    return n
  }
  const log: string[] = []
  const events: { [name: string]: () => Promise<void> } = {
    async create() {
      run(applyWallet(device, addOne(), pickKey()))
    },
    async createAndWait() {
      await settle()
      await applyWallet(device, addOne(), pickKey()).catch(() => {})
    },
    async sync() {
      touchServer(world.db)
      run(syncLogin(device.ai, pickKey()))
    },
    async shorten() {
      // Pick any login, including ones that are still being created:
      const { children = [], wipChange } = getStash(device)
      const loginIds = [...children, ...(wipChange?.children ?? [])].map(
        child => child.loginId
      )
      const loginId =
        random(2) === 0
          ? pickKey().loginId
          : loginIds[random(loginIds.length)] ?? rootKey.loginId
      const { keyBoxes } =
        world.db.getLoginById(loginId) ?? getDbLogin(world.db)
      keyBoxes.splice(random(keyBoxes.length + 1), 1)
    },
    async hold() {
      const routes = ['/v2/login', '/v2/login/create', '/v2/login/keys']
      held.push(holdAnswer(routes[random(routes.length)]))
    },
    async lose() {
      await settle()
      const stop = loseAnswers('/v2/login/keys')
      await applyWallet(device, addOne(), pickKey()).catch(() => {})
      stop()
    },
    async offlineCreate() {
      await settle()
      await world.world.goOffline(true)
      await applyWallet(device, addOne(), pickKey()).catch(() => {})
      await world.world.goOffline(false)
    },
    async createChild() {
      await settle()
      const { stashTree } = getStashById(device.ai, rootKey.loginId)
      const mode = random(3)
      const stop = mode === 0 ? loseAnswers('/v2/login/create') : () => {}
      if (mode === 1) await world.world.goOffline(true)
      await ensureAccountExists(
        device.ai,
        stashTree,
        rootKey,
        `app-${addOne()}`
      ).catch(() => {})
      stop()
      await world.world.goOffline(false)
    },
    async createChildNow() {
      const { stashTree } = getStashById(device.ai, rootKey.loginId)
      run(ensureAccountExists(device.ai, stashTree, rootKey, `app-${addOne()}`))
    },
    async createChildDuringSync() {
      await settle()
      const { stashTree } = getStashById(device.ai, rootKey.loginId)
      const appId = `app-${addOne()}`
      const answer = holdAnswer('/v2/login/create')
      const creating = ensureAccountExists(
        device.ai,
        stashTree,
        rootKey,
        appId
      ).catch(() => {})
      await answer.arrived
      const { wipChange } = getStash(device)
      for (const id of listBoxes(getStash(device))) seen.add(id)

      const child = wipChange?.children?.find(child => child.appId === appId)
      if (child != null && random(2) === 0) {
        getDbLogin(world.db, child.loginId).keyBoxes = []
      }
      await syncLogin(device.ai, rootKey).catch(() => {})
      if (random(3) === 0) answer.lose()
      else answer.release()
      await creating
    },
    async edgeLogin() {
      await settle()
      const account = await edgeLogin(otherAccount, device)
      await account.logout()
    },
    async changeFields() {
      const { io } = device.ai.props
      const seedKey = key(random(256), 32)
      const infoKey = hmacSha256(seedKey, utf8.parse('infoKey'))
      Object.assign(getDbLogin(world.db), {
        mnemonicBox: encrypt(io, utf8.parse('some words'), infoKey),
        rootKeyBox: encrypt(io, seedKey, rootKey.loginKey)
      })
    },
    async settle() {
      await settle()
    },
    async localChange() {
      await applyKit(device.ai, rootKey, {
        loginId: rootKey.loginId,
        server: undefined,
        serverPath: '',
        stash: { fakePinDisabled: random(2) === 0 }
      })
    },
    async login() {
      run(
        device.context
          .loginWithPIN(username, pin)
          .then(async account => await account.logout())
      )
    },
    async changeOtp() {
      await settle()
      const otpKey = key(addOne(), 10)
      const stop = random(2) === 0 ? loseAnswers('/v2/login/otp') : () => {}
      await applyKit(device.ai, rootKey, {
        loginId: rootKey.loginId,
        server: wasChangeOtpPayload({ otpKey, otpTimeout: 1000 }),
        serverPath: '/v2/login/otp',
        stash: { otpKey, otpTimeout: 1000 }
      }).catch(() => {})
      stop()
      // Everything else here needs to work without a code:
      getDbLogin(world.db).otpKey = undefined
    },
    async tempOtp() {
      await settle()
      const { ai, context } = device
      const account = await context.loginWithPIN(username, pin).catch(() => {})
      if (account == null) return
      const { lastAccountId } = ai.props.state
      if (random(2) === 0) await enableTempOtp(ai, lastAccountId)
      else await disableTempOtp(ai, lastAccountId)
      // The server would refuse this key:
      getDbLogin(world.db).otpKey = undefined
      await account.logout()
    },
    async restart() {
      await settle()
      device = await restartDevice(world, device)
    },
    async restartNow() {
      // Requests can still be running here, as if something had
      // closed the app:
      closeConfig.waitMs = 20
      device = await restartDevice(world, device)
      closeConfig.waitMs = defaultWaitMs
    }
  }
  const names = Object.keys(events)

  for (let step = 0; step < 16; ++step) {
    const name = names[random(names.length)]
    log.push(name)
    await events[name]()

    const boxes = new Set(listBoxes(await readStash(device.disklet)))
    for (const id of seen) {
      if (!boxes.has(id)) {
        throw new Error(
          `Seed ${seed}: a key is not in the file: ${log.join(', ')}`
        )
      }
    }
    // Memory is never ahead of the disk, so these are all on disk too:
    for (const id of listBoxes(getStash(device))) seen.add(id)

    // Both of these logins stay in use, so their wallets do too:
    const ids = new Set(
      [rootKey, childKey].flatMap(({ loginId, loginKey }) =>
        decryptKeyInfos(getStash(device, loginId), loginKey)
          .filter(info => info.type === 'wallet:test')
          .map(info => info.id)
      )
    )
    for (const id of usable) {
      if (!ids.has(id)) {
        throw new Error(`Seed ${seed}: ${id} is not in use: ${log.join(', ')}`)
      }
    }
    for (const id of ids) usable.add(id)
  }
  await settle()
  await device.context.close()
  await other.context.close()
  resetTestWorld()
}
