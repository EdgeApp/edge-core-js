import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { afterEach, describe, it } from 'mocha'
import { base32 } from 'rfc4648'

import { ensureAccountExists } from '../../../src/core/account/account-init'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import { makeKeyInfo } from '../../../src/core/login/keys'
import { applyKit, syncLogin } from '../../../src/core/login/login'
import {
  canSettleWipChange,
  coversWipChange
} from '../../../src/core/login/login-changes'
import {
  getEmptyStash,
  getStashById,
  getStashByUsername
} from '../../../src/core/login/login-selectors'
import {
  closeConfig,
  LoginStash,
  removeStash,
  updateStash,
  wasLoginStash
} from '../../../src/core/login/login-stash'
import { LoginKit } from '../../../src/core/login/login-types'
import { changeUsername } from '../../../src/core/login/login-username'
import { disableTempOtp, enableTempOtp } from '../../../src/core/login/otp'
import { getBoxId } from '../../../src/core/login/stored-keys'
import { changeVoucherStatus } from '../../../src/core/login/vouchers'
import {
  asMaybeOtpError,
  EdgeAccount,
  EdgeFetchFunction
} from '../../../src/index'
import { base58 } from '../../../src/util/encoding'
import { snooze } from '../../../src/util/snooze'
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
  makeTestKeys,
  makeTestWorld,
  makeUsedDevice,
  newUsername,
  readStash,
  resetTestWorld,
  restartDevice,
  rootKey,
  setup,
  TestDevice,
  TestWorld,
  touchServer,
  waitUntil,
  watchRequests
} from './login-tools'

const { password, pin, recovery2Answers, recovery2Key, username } = fakeUser

/**
 * Starts a sync, and runs something else while its answer is on the way.
 */
async function duringSync<T>(
  { db, device }: { db: TestWorld['db']; device: TestDevice },
  task: () => Promise<T>,
  sessionKey = rootKey
): Promise<T> {
  touchServer(db, sessionKey.loginId)
  const answer = holdAnswer('/v2/login')
  const sync = syncLogin(device.ai, sessionKey)
  await answer.arrived
  const out = await task()
  answer.release()
  await sync
  return out
}

function expectNoRepeats(stash: LoginStash): void {
  const boxes = (stash.keyBoxes ?? []).map(getBoxId)
  expect(new Set(boxes).size).equals(boxes.length)
  const children = (stash.children ?? []).map(child => child.appId)
  expect(new Set(children).size).equals(children.length)
}

async function loginWithRecovery(device: TestDevice): Promise<EdgeAccount> {
  return await device.context.loginWithRecovery2(
    recovery2Key,
    newUsername,
    recovery2Answers
  )
}

/** Makes the server's 2FA errors arrive without a voucher. */
function hideVouchers({ ai }: TestDevice): void {
  const io: { fetch: EdgeFetchFunction } = ai.props.io
  const { fetch } = io
  io.fetch = async (uri, opts) => {
    const response = await fetch(uri, opts)
    if (!uri.endsWith('/api/v2/login')) return response
    const json = await response.json()
    json.results.voucher_id = undefined
    json.results.voucher_auth = undefined
    return { ...response, json: async () => json }
  }
}

const namedLoginId = new Uint8Array(32).fill(7)

/** Stores a login that is just a name with a voucher, as the newest one. */
async function storeNamedLogin(
  { ai }: TestDevice,
  voucherId: string = 'voucher'
): Promise<void> {
  await updateStash(ai, namedLoginId, () => ({
    ...getEmptyStash('js test 0'),
    lastLogin: new Date(),
    loginId: namedLoginId,
    voucherAuth: new Uint8Array(32),
    voucherId
  }))
}

describe('stored login', function () {
  this.timeout(15000)
  afterEach(resetTestWorld)
  const { waitMs } = closeConfig
  afterEach(function () {
    closeConfig.waitMs = waitMs
  })

  it('keeps two wallets created at the same moment', async function () {
    const { account, device } = await setup()
    const ids = await Promise.all([
      addWallet(account, 1),
      addWallet(account, 2)
    ])
    expect(listKeys(device)).includes.members(ids)
    expect(getStash(device).wipChange).equals(undefined)
  })

  it('keeps a wallet created while a sync is running', async function () {
    const world = await setup()
    const { account, device } = world
    const id = await duringSync(world, () => addWallet(account, 1))
    expect(listKeys(device)).includes(id)
    expect(getStash(device).syncToken).equals(undefined)

    // The next sync settles things:
    await syncLogin(device.ai, rootKey)
    expect(listKeys(device)).includes(id)
    expect(getStash(device).syncToken).not.equals(undefined)
  })

  it('merges a sync that arrives during a creation', async function () {
    const world = await setup()
    const { account, device } = world
    const other = await makeUsedDevice(world)
    const otherId = await applyWallet(other, 2)

    const answer = holdAnswer('/v2/login/keys')
    const creation = addWallet(account, 1)
    await answer.arrived
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).wipChange).not.equals(undefined)
    answer.release()

    expect(listKeys(device)).includes.members([otherId, await creation])
    expect(getStash(device).wipChange).equals(undefined)
    expectNoRepeats(getStash(device))
  })

  it('stores a child once', async function () {
    const { device } = await setup()
    const { stashTree } = getStashById(device.ai, rootKey.loginId)

    const answer = holdAnswer('/v2/login/create')
    const creation = ensureAccountExists(
      device.ai,
      stashTree,
      rootKey,
      'new-app'
    )
    await answer.arrived
    await syncLogin(device.ai, rootKey)
    answer.release()
    await creation

    const stash = getStash(device)
    expect(stash.children?.map(child => child.appId)).includes('new-app')
    expectNoRepeats(stash)

    // A child added during a sync also stays:
    const world = await setup()
    await duringSync(world, async () => {
      const { stashTree } = getStashById(world.device.ai, rootKey.loginId)
      await ensureAccountExists(
        world.device.ai,
        stashTree,
        rootKey,
        'other-app'
      )
    })
    expect(getStash(world.device).children?.map(child => child.appId)).includes(
      'other-app'
    )
  })

  it('keeps an unfinished change while another finishes', async function () {
    const world = await setup()
    const { account, device } = world

    await account.deletePassword() // Makes this much faster

    const answer = holdAnswer('/v2/login/username')
    const change = account.changeUsername({ username: newUsername })
    await answer.arrived
    const id = await addWallet(account, 1)
    const stash = await readStash(device.disklet)
    expect(stash.username).equals('js test 0')
    expect(stash.wipChange?.username).equals(newUsername)

    // A copy of the disk at this point can still log in:
    const copy = await world.makeDevice()
    await updateStash(copy.ai, rootKey.loginId, () => stash)
    const copy2 = await restartDevice(world, copy)
    const account2 = await copy2.context.loginWithPIN(username, pin)
    expect(account2.username).equals(newUsername)
    expect(listKeys(copy2)).includes(id)

    // The last kit to finish clears the change:
    answer.release()
    await change
    expect(getStash(device).wipChange).equals(undefined)
    expect(getStash(device).username).equals(newUsername)
    expect(listKeys(device)).includes(id)
  })

  it('keeps a change until an answer covers it', async function () {
    const world = await setup()
    const { device } = world
    let { account } = world
    await account.deletePassword() // Makes this much faster
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const accountId = device.ai.props.state.lastAccountId
    await device.context.loginWithPIN(username, '0000')

    // The server accepts the username, but we don't hear about it:
    const stops = ['/v2/login/username', '/v2/login', '/v2/sync'].map(
      loseAnswers
    )
    await expectRejection(
      changeUsername(device.ai, accountId, { username: newUsername })
    )
    // Let the background sync fail as well:
    await expectRejection(syncLogin(device.ai, rootKey))
    for (const stop of stops) stop()

    const id = await addWallet(account, 1)
    expect(getStash(device).wipChange?.username).equals(newUsername)

    // The duress login only gets an answer about itself:
    const device2 = await restartDevice(world, device)
    account = await device2.context.loginWithPIN(username, '0000')
    expect(account.appId).equals('.duress')
    expect(getStash(device2).wipChange?.username).equals(newUsername)

    // So its syncs don't need to hurry:
    const { stashTree } = getStashById(device2.ai, rootKey.loginId)
    const duressKey = getAppKey(device2, '.duress')
    expect(canSettleWipChange(stashTree, duressKey.loginId)).equals(false)
    expect(canSettleWipChange(stashTree, rootKey.loginId)).equals(true)

    // The main login clears the change:
    account = await device2.context.loginWithPIN(username, pin)
    expect(account.appId).equals('')
    expect(getStash(device2).wipChange).equals(undefined)
    expect(getStash(device2).username).equals(newUsername)
    expect(listKeys(device2)).includes(id)
  })

  it('keeps a change that fails while a sync is running', async function () {
    const { account, db, device } = await setup()
    touchServer(db)
    const sync = holdAnswer('/v2/login')
    const syncing = syncLogin(device.ai, rootKey)
    await sync.arrived

    // This one starts and fails while the answer is on its way:
    const stops = ['/v2/login/keys', '/v2/login', '/v2/sync'].map(loseAnswers)
    await expectRejection(addWallet(account, 1))
    for (const stop of stops) stop()
    sync.release()
    await syncing
    expect(getStash(device).wipChange).not.equals(undefined)

    // The server did accept it, so the next sync finishes the job:
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).wipChange).equals(undefined)
    const serverBoxes = getDbLogin(db).keyBoxes.map(getBoxId)
    expect(getStash(device).keyBoxes?.map(getBoxId)).has.members([
      ...new Set(serverBoxes)
    ])
  })

  it('keeps a change that starts before a sync and fails after it', async function () {
    const { account, db, device } = await setup()
    touchServer(db)

    // The change waits on this side of the server:
    let send = (): void => {}
    const waiting = new Promise<void>(resolve => {
      send = resolve
    })
    const { onFetch } = fakeWorldTestConfig
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (uri.endsWith('/v2/login/keys')) await waiting
      await onFetch?.(method, uri)
    }
    const creating = addWallet(account, 1)
    await waitUntil(() => getStash(device).wipChange != null)

    // So this answer does not have it yet:
    const sync = holdAnswer('/v2/login')
    const syncing = syncLogin(device.ai, rootKey)
    await sync.arrived
    const stops = ['/v2/login/keys', '/v2/login', '/v2/sync'].map(loseAnswers)
    send()
    await expectRejection(creating)
    await expectRejection(syncLogin(device.ai, rootKey))
    for (const stop of stops) stop()
    sync.release()
    await syncing
    expect(getStash(device).wipChange).not.equals(undefined)
    expect(getStash(device).asideBoxes).equals(undefined)

    await syncLogin(device.ai, rootKey)
    expect(getStash(device).wipChange).equals(undefined)
    const { id } = makeKeyInfo('wallet:test', makeTestKeys(1))
    expect(listKeys(device)).includes(id)
  })

  it('reports a 2FA error it cannot store', async function () {
    const device = await makeTestWorld().makeDevice({ cleanDevice: true })
    const { disklet } = device.ai.props.io
    const { setText } = disklet
    disklet.setText = async () => {
      throw new Error('Disk full')
    }
    await expectRejection(
      device.context.loginWithPassword(username, fakeUser.password),
      'OtpError: Invalid OTP token'
    )
    disklet.setText = setText
  })

  it('keeps a finished change it cannot store', async function () {
    const { account, db, device } = await setup()
    const { disklet } = device.ai.props.io
    const { setText } = disklet

    // The first wallet finishes while the second one is still running:
    const answer = holdAnswer('/v2/login/keys')
    const first = addWallet(account, 1)
    await answer.arrived
    const answer2 = holdAnswer('/v2/login/keys')
    const second = addWallet(account, 2)
    await answer2.arrived
    disklet.setText = async () => {
      disklet.setText = setText
      throw new Error('Disk full')
    }
    answer.release()
    await expectRejection(first, 'Error: Disk full')
    answer2.release()
    await second
    expect(getStash(device).wipChange?.keyBoxes?.length).equals(
      getDbLogin(db).keyBoxes.length
    )

    await syncLogin(device.ai, rootKey)
    expect(getStash(device).wipChange).equals(undefined)
    expect(getStash(device).keyBoxes?.length).equals(
      getDbLogin(db).keyBoxes.length
    )
  })

  it('records a change to a login that has just arrived', async function () {
    const { db, device } = await setup()
    const childKey = getAppKey(device, 'test-child')

    // The unfinished change does not have the child login:
    const answer = holdAnswer('/v2/login/keys')
    const creating = applyWallet(device, 1)
    await answer.arrived
    const { wipChange: oldChange } = getStash(device)
    if (oldChange == null) throw new Error('No unfinished change')
    await changeStash(device, { wipChange: { ...oldChange, children: [] } })

    const childAnswer = holdAnswer('/v2/login/keys')
    const childCreating = applyWallet(device, 2, childKey)
    await childAnswer.arrived
    const box = getDbLogin(db, childKey.loginId).keyBoxes.slice(-1)[0]
    const { wipChange } = await readStash(device.disklet)
    const child = wipChange?.children?.find(
      child => child.appId === 'test-child'
    )
    expect(child?.keyBoxes?.map(getBoxId)).includes(getBoxId(box))

    answer.release()
    childAnswer.release()
    await Promise.all([creating, childCreating])
    expect(getStash(device).wipChange).equals(undefined)
  })

  it('finishes a change after logging out', async function () {
    const world = await setup()
    const { device } = world
    let { account } = world

    // Two-factor:
    await account.disableOtp()
    const otpAnswer = holdAnswer('/v2/login/otp')
    const enabling = account.enableOtp()
    await otpAnswer.arrived
    await account.logout()
    otpAnswer.release()
    await enabling.catch(() => {})
    expect(getStash(device).wipChange).equals(undefined)
    expect(getStash(device).otpKey).not.equals(undefined)
    account = await device.context.loginWithPIN(username, pin)

    // Wallets:
    const { id } = makeKeyInfo('wallet:test', makeTestKeys(1))
    const answer = holdAnswer('/v2/login/keys')
    const creating = addWallet(account, 1)
    await answer.arrived
    await account.logout()
    answer.release()
    await creating.catch(() => {})
    expect(getStash(device).wipChange).equals(undefined)
    expect(listKeys(device)).includes(id)
    const stash = await readStash(device.disklet)
    expect(stash.keyBoxes?.length).equals(getStash(device).keyBoxes?.length)

    // The next change has nothing left over:
    account = await device.context.loginWithPIN(username, pin)
    await addWallet(account, 2)
    expect(getStash(device).wipChange).equals(undefined)
  })

  it('stores a voucher without undoing anything', async function () {
    const { account, db, device } = await setup()

    for (const sessionKey of [rootKey, getAppKey(device, 'test-child')]) {
      const n = sessionKey === rootKey ? 1 : 2
      const login = getDbLogin(db, sessionKey.loginId)
      const { otpKey } = login

      // The server wants a code we don't have:
      touchServer(db, sessionKey.loginId)
      login.otpKey = new Uint8Array(10).fill(7)
      const answer = holdAnswer('/v2/login')
      const sync = syncLogin(device.ai, sessionKey)
      await answer.arrived
      login.otpKey = otpKey
      const id = await addWallet(account, n)
      answer.release()
      const error = await sync.then(
        () => undefined,
        (error: unknown) => asMaybeOtpError(error)
      )

      const stash = getStash(device, sessionKey.loginId)
      expect(error?.voucherId).not.equals(undefined)
      expect(stash.voucherId).equals(error?.voucherId)
      expect(listKeys(device)).includes(id)

      // The retry sends the voucher:
      login.otpKey = new Uint8Array(10).fill(7)
      for (const voucher of login.vouchers) voucher.status = 'approved'
      await syncLogin(device.ai, sessionKey)
      expect(getStash(device, sessionKey.loginId).otpKey).deep.equals(
        login.otpKey
      )
    }
  })

  it('repairs the one-time code without changing the date', async function () {
    const { account, db, device } = await setup()
    await device.context.loginWithPassword(username, password)
    const passwordAccount = await device.context.loginWithPassword(
      username,
      password
    )
    const { lastLogin } = getStash(device)
    const login = getDbLogin(db)
    login.otpKey = new Uint8Array(10).fill(7)

    await expectRejection(account.repairOtp('AAAAAAAA'))
    await passwordAccount.repairOtp(base32.stringify(login.otpKey))
    expect(getStash(device).otpKey).deep.equals(login.otpKey)
    expect(getStash(device).lastLogin).deep.equals(lastLogin)
  })

  it('stores a voucher for a first login', async function () {
    const { db, makeDevice } = makeTestWorld()
    getDbLogin(db).otpKey = new Uint8Array(10).fill(7)
    const now = new Date('2026-01-02')
    const device = await makeDevice({ cleanDevice: true })
    await expectRejection(
      device.context.loginWithPassword(username, password, { now })
    )
    const stash = await readStash(device.disklet)
    expect(stash.username).equals('js test 0')
    expect(stash.lastLogin).deep.equals(now)

    const [voucher] = getDbLogin(db).vouchers
    expect(stash.voucherId).equals(voucher.voucherId)
    voucher.status = 'approved'
    await device.context.loginWithPassword(username, password)
  })

  it('a one-time-code error leaves another account alone', async function () {
    for (const hasVoucher of [false, true]) {
      // The device has an account whose name belongs to another one now:
      const world = makeTestWorld()
      const source = await makeUsedDevice(world)
      const loginId = new Uint8Array(32).fill(7)
      const oldTree: LoginStash = {
        ...getStash(source),
        loginId,
        passwordBox: undefined,
        voucherAuth: new Uint8Array(32),
        voucherId: 'old-voucher'
      }
      const path = `logins/${base58.stringify(loginId)}.json`
      const text = JSON.stringify(wasLoginStash(oldTree))
      const disklet = makeMemoryDisklet()
      await disklet.setText(path, text)
      const device = await world.makeDevice({ cleanDevice: true, disklet })
      getDbLogin(world.db).otpKey = new Uint8Array(10).fill(7)
      if (!hasVoucher) hideVouchers(device)

      await expectRejection(
        device.context.loginWithPassword(username, password),
        'OtpError: Invalid OTP token'
      )
      expect(await disklet.getText(path)).equals(text)
      const found = getStashByUsername(device.ai, 'js test 0')
      expect(found?.loginId).deep.equals(loginId)
      const files = await listLoginFiles(disklet)
      expect(files.length).equals(hasVoucher ? 2 : 1)
      await device.context.close()
      if (!hasVoucher) continue

      // The next try sends the voucher, even after a restart:
      const device2 = await world.makeDevice({ disklet })
      const { vouchers } = getDbLogin(world.db)
      for (const login of [
        async () => await device2.context.loginWithPassword(username, password),
        async () =>
          await device2.context.loginWithRecovery2(
            recovery2Key,
            username,
            recovery2Answers
          )
      ]) {
        await expectRejection(login(), 'OtpError: Invalid OTP token')
        expect(vouchers.length).equals(1)
      }
      expect(getStashByUsername(device2.ai, 'js test 0')?.loginId).deep.equals(
        loginId
      )
      vouchers[0].status = 'approved'
      const account = await device2.context.loginWithPassword(
        username,
        password
      )
      expect(account.rootLoginId).equals(base58.stringify(rootKey.loginId))
      expect(await disklet.getText(path)).equals(text)
    }
  })

  it('an old voucher for another account does not get in the way', async function () {
    for (const [hasVoucher, isOpened] of [
      [false, false],
      [false, true],
      [true, false],
      [true, true]
    ]) {
      // The name has moved to an account the device has opened before:
      const world = makeTestWorld()
      const source = await makeUsedDevice(world)
      const dbLogin = getDbLogin(world.db)
      dbLogin.otpKey = new Uint8Array(10).fill(7)
      const disklet = makeMemoryDisklet()
      const loginId = new Uint8Array(32).fill(7)
      for (const stash of [
        {
          ...(isOpened ? getStash(source) : getEmptyStash('js test 0')),
          lastLogin: new Date('2020-01-01'),
          loginId,
          otpKey: undefined,
          passwordBox: undefined,
          voucherAuth: new Uint8Array(32),
          voucherId: 'old-voucher'
        },
        {
          ...getStash(source),
          lastLogin: new Date('2019-01-01'),
          otpKey: dbLogin.otpKey,
          passwordBox: undefined
        }
      ]) {
        await disklet.setText(
          `logins/${base58.stringify(stash.loginId)}.json`,
          JSON.stringify(wasLoginStash(stash))
        )
      }
      const device = await world.makeDevice({ cleanDevice: true, disklet })
      const { ai, context } = device
      if (!hasVoucher) hideVouchers(device)

      // The first answer shows that the voucher is not for this name:
      await expectRejection(
        context.loginWithPassword(username, password),
        'OtpError: Invalid OTP token'
      )
      const account = await context.loginWithPassword(username, password)
      expect(account.rootLoginId).equals(base58.stringify(rootKey.loginId))
      await account.logout()
      for (let i = 0; i < 2; ++i) {
        const account = await context.loginWithRecovery2(
          recovery2Key,
          username,
          recovery2Answers
        )
        await account.logout()
      }
      expect(dbLogin.vouchers.length).equals(1)

      // The other login is still there. Its PIN can need the voucher:
      const { stash } = getStashById(ai, loginId)
      expect(stash.username).equals('js test 0')
      expect(stash.voucherId).equals(isOpened ? 'old-voucher' : undefined)
      expect(stash.keyBoxes?.map(getBoxId)).deep.equals(
        isOpened ? getStash(source).keyBoxes?.map(getBoxId) : undefined
      )
      expect((await listLoginFiles(disklet)).length).equals(2)
    }
  })

  it('waits for the same approval after a restart', async function () {
    // The files come in a different order each time,
    // and the old login can have a date from a wrong clock, or none:
    for (const [fill, lastLogin] of [
      [0, '2020-01-01'],
      [255, '2020-01-01'],
      [0, '2100-01-01'],
      [0, undefined]
    ] as const) {
      const world = makeTestWorld()
      const source = await makeUsedDevice(world)
      const dbLogin = getDbLogin(world.db)
      dbLogin.otpKey = new Uint8Array(10).fill(7)
      const disklet = makeMemoryDisklet()
      const base = { ...getStash(source), passwordBox: undefined }
      const stashes = [
        {
          // The name has moved away from this one:
          ...base,
          lastLogin: lastLogin == null ? undefined : new Date(lastLogin),
          loginId: new Uint8Array(32).fill(fill)
        },
        { ...base, lastLogin: new Date('2019-01-01') }
      ]
      for (const stash of fill === 0 ? stashes : stashes.reverse()) {
        await disklet.setText(
          `logins/${base58.stringify(stash.loginId)}.json`,
          JSON.stringify(wasLoginStash(stash))
        )
      }

      for (let i = 0; i < 3; ++i) {
        const device = await world.makeDevice({ cleanDevice: true, disklet })
        await expectRejection(
          device.context.loginWithPassword(username, password),
          'OtpError: Invalid OTP token'
        )
        expect(dbLogin.vouchers.length).equals(1)
        expect(getStash(device).voucherId).equals(dbLogin.vouchers[0].voucherId)
        await device.context.close()
      }
    }
  })

  it('compares login dates from a wrong clock', async function () {
    const world = makeTestWorld()
    const source = await makeUsedDevice(world)
    const dbLogin = getDbLogin(world.db)
    dbLogin.otpKey = new Uint8Array(10).fill(7)
    const disklet = makeMemoryDisklet()
    const base = { ...getStash(source), passwordBox: undefined }
    for (const stash of [
      // The name has moved away from this one:
      {
        ...base,
        lastLogin: new Date('2100-01-01'),
        loginId: new Uint8Array(32)
      },
      { ...base, lastLogin: new Date('2099-01-01') }
    ]) {
      await disklet.setText(
        `logins/${base58.stringify(stash.loginId)}.json`,
        JSON.stringify(wasLoginStash(stash))
      )
    }

    // The clock is right again after the first try:
    for (const now of [new Date('2100-01-02'), undefined, undefined]) {
      const device = await world.makeDevice({ cleanDevice: true, disklet })
      await expectRejection(
        device.context.loginWithPassword(username, password, { now }),
        'OtpError: Invalid OTP token'
      )
      expect(dbLogin.vouchers.length).equals(1)
      await device.context.close()
    }
  })

  it('a password login in duress mode opens the duress account', async function () {
    const { account, device } = await setup()
    const { ai, context } = device
    await account.changePin({ pin: '0000', forDuressAccount: true })
    await account.logout()
    await (await context.loginWithPIN(username, '0000')).logout()

    // Another account with the same name becomes the newest one meanwhile:
    await changeStash(device, { passwordBox: undefined })
    const answer = holdAnswer('/v2/login')
    const login = context.loginWithPassword(username, password)
    await answer.arrived
    await snooze(5)
    await updateStash(ai, namedLoginId, () => ({
      ...getStash(device),
      children: [],
      lastLogin: new Date(),
      loginId: namedLoginId
    }))
    answer.release()
    expect((await login).appId).equals('.duress')
  })

  it('a one-time-code error without a voucher changes nothing', async function () {
    for (const isOpened of [false, true]) {
      const world = makeTestWorld()
      const device = await makeUsedDevice(world)
      const before: LoginStash = {
        ...(isOpened ? getStash(device) : getEmptyStash('js test 0')),
        lastLogin: new Date('2020-01-01'),
        loginId: rootKey.loginId,
        passwordBox: undefined,
        voucherAuth: new Uint8Array(32),
        voucherId: 'voucher'
      }
      await updateStash(device.ai, rootKey.loginId, () => before)
      getDbLogin(world.db).otpKey = new Uint8Array(10).fill(7)
      hideVouchers(device)
      await expectRejection(
        device.context.loginWithPassword(username, password),
        'OtpError: Invalid OTP token'
      )
      expect(getStash(device)).deep.equals(before)
      await device.context.close()
    }
  })

  it('a device that has only opened an app login finds it by name', async function () {
    const world = await setup()
    const appId = 'test-child'
    const device = await world.makeDevice({ appId, cleanDevice: true })
    const { ai, context } = device
    await (await edgeLogin(world.account, device)).logout()

    // The root login is just a name here, and so is this newer one:
    expect(getStash(device).loginAuthBox).equals(undefined)
    await storeNamedLogin(device)
    expect(getStashByUsername(ai, 'js test 0')?.loginId).deep.equals(
      rootKey.loginId
    )
    const account = await context.loginWithPIN(username, pin)
    expect(account.appId).equals(appId)
  })

  it('an offline login opens the account this device knows', async function () {
    const device = await makeUsedDevice(makeTestWorld())
    const { context, disklet } = device
    await storeNamedLogin(device)
    expect((await listLoginFiles(disklet)).length).equals(2)
    expect(getStash(device).passwordBox).not.equals(undefined)

    const account = await context.loginWithPassword(username, password)
    expect(account.rootLoginId).equals(base58.stringify(rootKey.loginId))
  })

  it('keeps a voucher that arrives during a login', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice({ cleanDevice: true })
    getDbLogin(world.db).otpKey = new Uint8Array(10).fill(7)
    await storeNamedLogin(device, 'old')

    const answer = holdAnswer('/v2/login')
    const failing = expectRejection(
      device.context.loginWithPassword(username, password),
      'OtpError: Invalid OTP token'
    )
    await answer.arrived
    await storeNamedLogin(device, 'new')
    answer.release()
    await failing
    expect(getStashById(device.ai, namedLoginId).stash.voucherId).equals('new')
  })

  it('stores the username of a first login without a voucher', async function () {
    const { makeDevice } = makeTestWorld()
    const device = await makeDevice({ cleanDevice: true })
    hideVouchers(device)
    await expectRejection(
      device.context.loginWithPassword(username, password),
      'OtpError: Invalid OTP token'
    )
    const stash = await readStash(device.disklet)
    expect(stash.username).equals('js test 0')
    expect(stash.voucherId).equals(undefined)
  })

  it('offline logins keep a wallet created meanwhile', async function () {
    const { account, device } = await setup()
    const loginKey = await account.getLoginKey()
    const { lastAccountId } = device.ai.props.state

    const [id1] = await Promise.all([
      addWallet(account, 1),
      device.context.loginWithPassword(username, password)
    ])
    const [id2] = await Promise.all([
      addWallet(account, 2),
      device.context.loginWithKey(username, loginKey)
    ])
    const [id3] = await Promise.all([
      addWallet(account, 3),
      enableTempOtp(device.ai, lastAccountId)
    ])
    expect(listKeys(device)).includes.members([id1, id2, id3])
    const stash = await readStash(device.disklet)
    expect(stash.keyBoxes?.length).equals(getStash(device).keyBoxes?.length)
    expect(stash.otpKey).not.equals(undefined)

    const [id4] = await Promise.all([
      addWallet(account, 4).catch(() => {}),
      disableTempOtp(device.ai, lastAccountId)
    ])
    expect(getStash(device).otpKey).equals(undefined)
    expect(listKeys(device)).includes.members([id1, id2, id3])
    expect(id4).equals(undefined) // The server wants the real code.
  })

  it('runs changes in order', async function () {
    const { makeDevice } = makeTestWorld()
    const device = await makeDevice()
    const { ai, disklet } = device
    const { loginId } = rootKey

    const order: number[] = []
    const change = (n: number): Promise<LoginStash | undefined> =>
      updateStash(ai, loginId, stash => {
        order.push(n)
        if (stash == null) throw new Error('No login')
        return { ...stash, otpTimeout: (stash.otpTimeout ?? 0) * 10 + n }
      })
    await changeStash(device, { otpTimeout: 0 })

    // The one in the middle cannot be written:
    const { setText } = ai.props.io.disklet
    const one = change(1)
    const two = change(2)
    const three = change(3)
    let writes = 0
    ai.props.io.disklet.setText = async (path, text) => {
      if (++writes === 2) throw new Error('Disk full')
      return await setText(path, text)
    }
    await one
    await expectRejection(two, 'Error: Disk full')
    await three
    ai.props.io.disklet.setText = setText

    expect(order).deep.equals([1, 2, 3])
    expect((await readStash(disklet)).otpTimeout).equals(13)

    // Bad logins never reach the disk:
    await expectRejection(
      changeStash(device, { appId: 'x' }),
      'Error: Cannot save a login without an appId.'
    )
    await expectRejection(
      changeStash(device, { loginId: new Uint8Array(1) }),
      'Error: Invalid loginId'
    )
  })

  it('writes nothing after the account is removed', async function () {
    const routes: {
      [route: string]: (device: TestDevice, world: TestWorld) => Promise<any>
    } = {
      '/v2/login': (device, world) => {
        touchServer(world.db)
        return syncLogin(device.ai, rootKey)
      },
      '/v2/login/keys': device => applyWallet(device, 1),
      '/v2/sync': (device, world) => {
        touchServer(world.db)
        return syncLogin(device.ai, rootKey)
      },
      '/v2/login/vouchers': device =>
        changeVoucherStatus(device.ai, rootKey as any, {})
    }
    for (const route of Object.keys(routes)) {
      const world = makeTestWorld()
      const device = await makeUsedDevice(world)
      const answer = holdAnswer(route)
      const task = routes[route](device, world)
      await answer.arrived
      await removeStash(device.ai, rootKey.loginId)
      answer.release()
      await task
      expect(await listLoginFiles(device.disklet)).deep.equals([])
      expect(device.context.localUsers).deep.equals([])
    }

    // The server would like a login secret, but the account is gone:
    {
      const world = makeTestWorld()
      const device = await makeUsedDevice(world)
      touchServer(world.db)
      getDbLogin(world.db).loginAuthBox = undefined
      const answer = holdAnswer('/v2/login')
      const task = syncLogin(device.ai, rootKey)
      await answer.arrived
      await removeStash(device.ai, rootKey.loginId)
      answer.release()
      await task
      expect(await listLoginFiles(device.disklet)).deep.equals([])
      expect(getDbLogin(world.db).loginAuthBox).equals(undefined)
    }

    // A one-time-code error:
    const world = makeTestWorld()
    const device = await makeUsedDevice(world)
    const { db } = world
    touchServer(db)
    getDbLogin(db).otpKey = new Uint8Array(10).fill(7)
    const answer = holdAnswer('/v2/login')
    const task = syncLogin(device.ai, rootKey)
    await answer.arrived
    await removeStash(device.ai, rootKey.loginId)
    answer.release()
    await expectRejection(task)
    expect(await listLoginFiles(device.disklet)).deep.equals([])
  })

  it('a local change leaves a removed account alone', async function () {
    const { makeDevice } = makeTestWorld()
    const device = await makeDevice()
    const kit: LoginKit = {
      loginId: rootKey.loginId,
      server: undefined,
      serverPath: '',
      stash: { fakePinDisabled: true }
    }
    const removal = removeStash(device.ai, rootKey.loginId)
    const stash = await applyKit(device.ai, rootKey, kit)
    await removal
    expect(stash.fakePinDisabled).equals(true)
    expect(await listLoginFiles(device.disklet)).deep.equals([])
  })

  it('only logins change the login date', async function () {
    const { account, db, device } = await setup()
    const loginKey = await account.getLoginKey()

    async function check(date: Date, login: () => Promise<any>): Promise<void> {
      touchServer(db)
      const { otpTimeout } = getDbLogin(db)
      await login()
      await waitUntil(() => getStash(device).otpTimeout === otpTimeout)
      expect(getStash(device).lastLogin).deep.equals(date)
      expect((await readStash(device.disklet)).lastLogin).deep.equals(date)
    }

    const date1 = new Date('2026-02-01')
    await check(date1, () =>
      device.context.loginWithPassword(username, password, { now: date1 })
    )
    const date2 = new Date('2026-03-01')
    await check(date2, () =>
      device.context.loginWithKey(username, loginKey, { now: date2 })
    )
    await check(date2, () => syncLogin(device.ai, rootKey))
  })

  it('finds an account under its new username', async function () {
    for (const hasTextBox of [true, false]) {
      const world = makeTestWorld()
      const { db, makeDevice } = world
      const device = await makeUsedDevice(world)
      const other = await makeDevice()
      const otherAccount = await other.context.loginWithPIN(username, pin)
      await otherAccount.deletePassword() // Makes this much faster
      await otherAccount.changeUsername({ username: newUsername })
      if (!hasTextBox) getDbLogin(db).userTextBox = undefined

      // Change things while the login is running:
      const answer = holdAnswer('/v2/login')
      const login = loginWithRecovery(device)
      await answer.arrived
      const id = await applyWallet(device, 1)
      const pin2TextBox = getStash(device).loginAuthBox
      await applyKit(device.ai, rootKey, {
        loginId: rootKey.loginId,
        server: undefined,
        serverPath: '',
        stash: { pin2TextBox }
      })
      answer.release()
      await login.catch(() => {}) // The text box isn't a real PIN.

      expect((await listLoginFiles(device.disklet)).length).equals(1)
      const stash = await readStash(device.disklet)
      expect(stash.username).equals(newUsername)
      expect(stash.pin2TextBox).deep.equals(pin2TextBox)
      expect(listKeys(device)).includes(id)
      await other.context.close()
      await device.context.close()
    }
  })

  it('a one-time-code error finds the account too', async function () {
    const world = makeTestWorld()
    const { db, makeDevice } = world
    const device = await makeUsedDevice(world)
    const id = await applyWallet(device, 1)
    const other = await makeDevice()
    const otherAccount = await other.context.loginWithPIN(username, pin)
    await otherAccount.deletePassword() // Makes this much faster
    await otherAccount.changeUsername({ username: newUsername })

    getDbLogin(db).otpKey = new Uint8Array(10).fill(7)
    await expectRejection(loginWithRecovery(device))
    expect(listKeys(device)).includes(id)
    expect((await listLoginFiles(device.disklet)).length).equals(1)
    expect(getStash(device).username).equals(newUsername)

    for (const voucher of getDbLogin(db).vouchers) voucher.status = 'approved'
    await device.context.loginWithPIN(newUsername, pin)
    expect(listKeys(device)).includes(id)
  })

  it('a child answer leaves the root alone', async function () {
    const world = await setup()
    const { account, device } = world
    const childKey = getAppKey(device, 'test-child')
    const { lastAccountId } = device.ai.props.state

    await duringSync(
      world,
      () => enableTempOtp(device.ai, lastAccountId),
      childKey
    )
    const { otpKey } = getStash(device)
    expect(otpKey).not.deep.equals(getDbLogin(world.db).otpKey)

    // Put back the real one, so the server lets us in:
    await syncLogin(device.ai, rootKey).catch(() => {})
    await changeStash(device, { otpKey: getDbLogin(world.db).otpKey })
    await duringSync(world, () => account.changePin({ pin: '4321' }), childKey)
    expect(await account.checkPin('4321')).equals(true)
    expect(account.loggedIn).equals(true)
  })

  it('keeps a login method that changes during a sync', async function () {
    const world = await setup()
    const { account, db, device } = world

    const changes: Array<[Array<keyof LoginStash>, () => Promise<unknown>]> = [
      [['otpKey', 'otpTimeout'], () => account.disableOtp()],
      [['otpKey', 'otpTimeout'], () => account.enableOtp(1000)],
      [['pin2TextBox', 'pin2Key'], () => account.changePin({ pin: '4321' })],
      [
        ['recovery2Key'],
        async () => {
          await account.deleteRecovery()
          await account.changeRecovery(['1?'], ['one'])
        }
      ],
      [['passwordBox'], () => account.changePassword('new password')],
      [['passwordBox'], () => account.deletePassword()],
      [
        ['username', 'userId'],
        () => account.changeUsername({ username: newUsername })
      ]
    ]
    for (const [keys, change] of changes) {
      const before = getStash(device)
      let after = before
      await duringSync(world, async () => {
        await change()
        after = getStash(device)
      })
      const stash = getStash(device)
      expect(keys.some(key => before[key] !== after[key])).equals(true)
      for (const key of keys) expect(stash[key]).deep.equals(after[key])
      expect(stash.syncToken).equals(undefined)

      // The server agrees with us in the end:
      await syncLogin(device.ai, rootKey)
      for (const key of keys) {
        expect(getStash(device)[key]).deep.equals(after[key])
      }
      expect(getStash(device).syncToken).not.equals(undefined)
    }

    // A change from another device still arrives:
    const other = await world.makeDevice({ cleanDevice: true })
    const otherAccount = await other.context.loginWithRecovery2(
      account.recoveryKey ?? '',
      newUsername,
      ['one'],
      { otpKey: account.otpKey }
    )
    await otherAccount.changePin({ pin: '5555' })
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).pin2TextBox).deep.equals(getDbLogin(db).pin2TextBox)
  })

  it('a login through an unfinished change uses the answer', async function () {
    const world = await setup()
    const { account, db, device } = world

    // The server never sees this change:
    await world.world.goOffline(true)
    await expectRejection(account.changePin({ pin: '5555' }))
    await world.world.goOffline(false)
    const device2 = await restartDevice(world, device)
    expect(getStash(device2).wipChange).not.equals(undefined)

    await device2.context.loginWithPIN(username, pin)
    expect(getStash(device2).wipChange).equals(undefined)
    expect(getStash(device2).pin2TextBox).deep.equals(
      getDbLogin(db).pin2TextBox
    )
  })

  it('stores the typed username on a clean device', async function () {
    const { db, makeDevice } = makeTestWorld()
    expect(getDbLogin(db).userTextBox).equals(undefined)

    const device1 = await makeDevice({ cleanDevice: true })
    await device1.context.loginWithPassword(username, password, {
      otpKey: 'HELLO'
    })
    expect(getStash(device1).username).equals('js test 0')
    await device1.context.loginWithPIN(username, pin)

    const device2 = await makeDevice({ cleanDevice: true })
    await device2.context.loginWithRecovery2(
      recovery2Key,
      username,
      recovery2Answers,
      { otpKey: 'HELLO' }
    )
    expect(getStash(device2).username).equals('js test 0')
    await device2.context.loginWithPIN(username, pin)
  })

  it('a new child keeps its keys if a sync comes first', async function () {
    const { db, device } = await setup()
    const { stashTree } = getStashById(device.ai, rootKey.loginId)
    const findNew = (stash?: LoginStash): LoginStash | undefined =>
      stash?.children?.find(child => child.appId === 'new-app')

    const answer = holdAnswer('/v2/login/create')
    const creation = ensureAccountExists(
      device.ai,
      stashTree,
      rootKey,
      'new-app'
    )
    await answer.arrived
    const { keyBoxes = [], loginId } = findNew(getStash(device).wipChange) ?? {}
    expect(keyBoxes.length).equals(1)
    if (loginId == null) throw new Error('No child')

    // The sync brings the child, but not its key:
    getDbLogin(db, loginId).keyBoxes = []
    await syncLogin(device.ai, rootKey)
    expect(findNew(getStash(device))?.keyBoxes ?? []).deep.equals([])
    answer.release()
    await creation

    for (const stash of [getStash(device), await readStash(device.disklet)]) {
      expect(stash.wipChange).equals(undefined)
      const child = findNew(stash)
      expect(child?.keyBoxes?.map(getBoxId)).deep.equals(keyBoxes.map(getBoxId))
      expect(child?.asideBoxes).equals(undefined)
      expectNoRepeats(stash)
    }
  })

  it('keeps a key if its login leaves during the change', async function () {
    const { device } = await setup()
    const childKey = getAppKey(device, 'test-child')
    const answer = holdAnswer('/v2/login/keys')
    const creation = applyWallet(device, 1, childKey)
    await answer.arrived
    const { children = [], wipChange } = getStash(device)
    const wipChild = wipChange?.children?.find(
      child => child.appId === 'test-child'
    )
    const lastBox = wipChild?.keyBoxes?.slice(-1)[0]
    if (lastBox == null) throw new Error('No key')
    await changeStash(device, {
      asideChildren: children.filter(child => child.appId === 'test-child'),
      children: children.filter(child => child.appId !== 'test-child')
    })
    answer.release()
    await creation

    const { asideChildren = [], ...stash } = await readStash(device.disklet)
    expect(stash.wipChange).equals(undefined)
    expect(asideChildren[0].asideBoxes?.map(getBoxId)).deep.equals([
      getBoxId(lastBox)
    ])
  })

  it('a late creation keeps the login that is there', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice({ cleanDevice: true })
    const opts = { username: newUsername, password: 'some password 1' }

    // A login finds the new account before its creation has finished:
    const answer = holdAnswer('/v2/login/create')
    const creation = device.context.createAccount(opts)
    await answer.arrived
    const account = await device.context.loginWithPassword(
      opts.username,
      opts.password
    )
    const id = await addWallet(account, 1)
    answer.release()
    const created = await creation
    expect(created.allKeys.map(info => info.id)).includes(id)
    const files = await listLoginFiles(device.disklet)
    expect(files.length).equals(1)
    const loginId = base58.parse(files[0].replace(/^logins\/|\.json$/g, ''))
    const stash = await readStash(device.disklet, loginId)
    expect(stash.keyBoxes?.length).equals(2)
    expectNoRepeats(stash)
  })

  it('a late creation leaves the next context alone', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice({ cleanDevice: true })
    const opts = { username: newUsername, password: 'some password 1' }
    closeConfig.waitMs = 20

    const answer = holdAnswer('/v2/login/create')
    const creation = device.context.createAccount(opts)
    creation.catch(() => {})
    await answer.arrived
    const device2 = await restartDevice(world, device, {
      cleanDevice: true
    })
    const account2 = await device2.context.loginWithPassword(
      opts.username,
      opts.password
    )
    await addWallet(account2, 1)
    const [file] = await listLoginFiles(device2.disklet)
    const before = await device2.disklet.getText(file)

    answer.release()
    await creation.catch(() => {})
    expect(await listLoginFiles(device2.disklet)).deep.equals([file])
    expect(await device2.disklet.getText(file)).equals(before)

    // The login we did not store is still there as a copy:
    const copies = await device2.disklet.list('loginsUnread')
    expect(Object.keys(copies).length).equals(1)
  })

  it('does not create a login once the context is closed', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice({ cleanDevice: true })
    closeConfig.waitMs = 0
    const requests = watchRequests()
    const creation = device.context.createAccount({
      username: newUsername,
      password: 'some password 1'
    })
    creation.catch(() => {})
    await device.context.close()
    await expectRejection(
      creation,
      'Error: Cannot save a login after closing the context'
    )
    expect(requests).not.includes('/v2/login/create')
  })

  it('finishes every part of a change after logging out', async function () {
    const world = await setup()
    const { account, device } = world
    await account.deletePassword() // Makes this much faster
    const oldChildren = getStash(device).children ?? []
    expect(oldChildren.some(child => child.pin2Key != null)).equals(true)

    const requests = watchRequests()
    const answer = holdAnswer('/v2/login/username')
    const change = account.changeUsername({ username: newUsername })
    await answer.arrived
    await account.logout()
    answer.release()
    await change
    expect(requests.length).greaterThan(1)
    expect(getStash(device).username).equals(newUsername)
    expect(getStash(device).wipChange).equals(undefined)
  })

  it('closing a context waits for every part of a change', async function () {
    const { account, device } = await setup()
    await account.deletePassword() // Makes this much faster
    const answer = holdAnswer('/v2/login/username')
    const change = account.changeUsername({ username: newUsername })
    await answer.arrived
    const closing = device.context.close()
    answer.release()
    await closing
    await change
    const stash = await readStash(device.disklet)
    expect(stash.username).equals(newUsername)
    expect(stash.wipChange).equals(undefined)
  })

  it('deletes the login from the server', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice({ deviceDescription: 'test device' })
    const account = await device.context.loginWithPIN(username, pin)
    const before = await readStash(device.disklet)
    const requests = watchRequests()

    // The fake server does not have this route:
    await expectRejection(account.deleteRemoteAccount())
    expect(requests).includes('/v2/login/delete')
    expect(await readStash(device.disklet)).deep.equals(before)
  })

  it('only an answer that covers a change can settle it', async function () {
    const { device } = await setup()
    const { stashTree } = getStashById(device.ai, rootKey.loginId)
    const { children = [], keyBoxes = [], passwordAuthBox: box } = stashTree
    const child = children.find(child => child.appId === 'test-child')
    if (child == null || box == null) throw new Error('Missing test data')
    const bytes = new Uint8Array(32).fill(9)
    const newBox = { ...box, created: undefined, iv_hex: bytes }
    const newChild = { ...child, loginId: bytes }

    // Nothing to settle:
    expect(canSettleWipChange(stashTree, rootKey.loginId)).equals(false)

    // Changes to the root:
    const changes: Array<Partial<LoginStash>> = [
      { children: [...children, newChild] },
      { fakePinDisabled: true },
      { keyBoxes: [...keyBoxes, newBox] },
      { loginAuthBox: newBox },
      { otpKey: bytes },
      { passwordBox: newBox },
      { pin2Key: bytes },
      { recovery2Key: bytes },
      { username: newUsername }
    ]
    for (const change of changes) {
      const name = Object.keys(change)[0]
      const changed = { ...stashTree, wipChange: { ...stashTree, ...change } }
      expect(coversWipChange(changed, child), name).equals(false)
      expect(coversWipChange(changed, stashTree), name).equals(true)
      expect(canSettleWipChange(changed, child.loginId), name).equals(false)
      expect(canSettleWipChange(changed, rootKey.loginId), name).equals(true)
    }

    // A change to the child itself:
    const changedChild = { ...child, keyBoxes: [newBox] }
    const changed = {
      ...stashTree,
      wipChange: {
        ...stashTree,
        children: children.map(old => (old === child ? changedChild : old))
      }
    }
    expect(canSettleWipChange(changed, child.loginId)).equals(true)
    expect(canSettleWipChange(changed, bytes)).equals(false)
  })

  it('an answer for a child leaves a new root key alone', async function () {
    const { account, db, device } = await setup()
    const childKey = getAppKey(device, 'test-child')
    const stops = ['/v2/login/keys', '/v2/login', '/v2/sync'].map(loseAnswers)
    await expectRejection(addWallet(account, 1))
    await expectRejection(syncLogin(device.ai, rootKey))
    for (const stop of stops) stop()

    touchServer(db, childKey.loginId)
    await syncLogin(device.ai, childKey)
    expect(getStash(device).wipChange).not.equals(undefined)
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).wipChange).equals(undefined)
    const { id } = makeKeyInfo('wallet:test', makeTestKeys(1))
    expect(listKeys(device)).includes(id)
  })

  it('settles a change after a sync that ran too early', async function () {
    const { account, device, world } = await setup()
    const answer = holdAnswer('/v2/login/keys')
    const creating = addWallet(account, 1)
    await answer.arrived

    // This answer has the change, but the request could still fail:
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).wipChange).not.equals(undefined)
    await world.goOffline(true)
    answer.lose()
    await expectRejection(creating)
    await expectRejection(syncLogin(device.ai, rootKey))
    await world.goOffline(false)
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).wipChange).equals(undefined)
  })

  it('a slow answer does not hide a newer change', async function () {
    const world = await setup()
    const { account, device } = world
    const other = await world.makeDevice()
    const otherAccount = await other.context.loginWithPIN(username, pin)

    // The server has our change, and then a newer one:
    const answer = holdAnswer('/v2/login/otp')
    const changing = account.enableOtp(1000)
    await answer.arrived
    await otherAccount.enableOtp(2000)
    await syncLogin(device.ai, rootKey)
    answer.release()
    await changing
    await syncLogin(device.ai, rootKey)
    expect(getDbLogin(world.db).otpTimeout).equals(2000)
    expect(getStash(device).otpTimeout).equals(2000)
  })

  it('a slow answer does not hide a newer change to a child', async function () {
    const { account, db, device } = await setup()
    await account.deletePassword() // Makes this much faster
    await account.changePin({ pin: '0000', forDuressAccount: true })
    const childKey = getAppKey(device, '.duress')
    const child = getDbLogin(db, childKey.loginId)
    const { pin2TextBox } = child

    // The main login has an unfinished change:
    const stops = ['/v2/login/keys', '/v2/login', '/v2/sync'].map(loseAnswers)
    await expectRejection(addWallet(account, 1))
    await expectRejection(syncLogin(device.ai, rootKey))
    for (const stop of stops) stop()

    // The server has our change to the child, and then a newer one:
    const duress = await device.context.loginWithPIN(username, '0000')
    for (const sessionKey of [childKey, rootKey]) {
      const answer = holdAnswer('/v2/login/pin2')
      const changing = duress.changePin({ pin: '1111' })
      await answer.arrived
      expect(child.pin2TextBox).not.deep.equals(pin2TextBox)
      child.pin2TextBox = pin2TextBox
      await syncLogin(device.ai, sessionKey)
      expect(getStash(device).wipChange).not.equals(undefined)
      answer.release()
      await changing

      await syncLogin(device.ai, childKey)
      const stash = getStash(device).children?.find(
        child => child.appId === '.duress'
      )
      expect(stash?.pin2TextBox).deep.equals(pin2TextBox)
    }
  })

  it('a PIN login with an unfinished change makes one voucher', async function () {
    const world = await setup()
    const { account, db, device } = world
    await world.world.goOffline(true)
    await expectRejection(addWallet(account, 1))
    await expectRejection(syncLogin(device.ai, rootKey))
    await account.logout()
    await world.world.goOffline(false)
    expect(getStash(device).wipChange).not.equals(undefined)

    // Another device has changed the 2FA key:
    getDbLogin(db).otpKey = new Uint8Array(10).fill(5)
    await expectRejection(
      device.context.loginWithPIN(username, pin),
      'OtpError: Invalid OTP token'
    )
    const { vouchers } = getDbLogin(db)
    expect(vouchers.length).equals(1)
    expect(getStash(device).voucherId).equals(vouchers[0].voucherId)
  })

  it('a wrong PIN is sent once with an unfinished change', async function () {
    const world = await setup()
    const { account, device } = world
    await world.world.goOffline(true)
    await expectRejection(addWallet(account, 1))
    await expectRejection(syncLogin(device.ai, rootKey))
    await account.logout()
    await world.world.goOffline(false)
    expect(getStash(device).wipChange).not.equals(undefined)

    const requests = watchRequests()
    await expectRejection(
      device.context.loginWithPIN(username, 'wrong'),
      'PasswordError: Invalid password'
    )
    expect(requests).deep.equals(['/v2/login'])
    await device.context.loginWithPIN(username, pin)
  })

  it('a PIN login works if the first try gets no answer', async function () {
    const world = await setup()
    const { account, device } = world
    await world.world.goOffline(true)
    await expectRejection(addWallet(account, 1))
    await expectRejection(syncLogin(device.ai, rootKey))
    await account.logout()
    await world.world.goOffline(false)
    expect(getStash(device).wipChange).not.equals(undefined)

    // Lose one answer from each login server:
    let count = 0
    fakeWorldTestConfig.onFetched = async (method, uri) => {
      if (uri.endsWith('/v2/login') && ++count <= 2) {
        throw new Error('The answer was lost')
      }
    }
    await device.context.loginWithPIN(username, pin)
    expect(count).greaterThan(2)
  })

  it('a PIN login works with an unfinished username change', async function () {
    for (const isSent of [true, false]) {
      const world = await setup()
      const { account, device } = world
      const accountId = device.ai.props.state.lastAccountId
      await account.deletePassword() // Makes this much faster
      await account.changePin({ pin: '0000', forDuressAccount: true })

      // The server may or may not hear about the change:
      const stops = isSent
        ? ['/v2/login/username', '/v2/login', '/v2/sync'].map(loseAnswers)
        : []
      if (!isSent) await world.world.goOffline(true)
      await expectRejection(
        changeUsername(device.ai, accountId, { username: newUsername })
      )
      await expectRejection(syncLogin(device.ai, rootKey))
      for (const stop of stops) stop()
      await world.world.goOffline(false)
      await account.logout()
      expect(getStash(device).wipChange?.username).equals(newUsername)

      // If the server knows the new username, its answer about the PIN is
      // final, so only the duress PIN is left to try. If it does not,
      // we try the PIN with the stored username as well:
      const requests = watchRequests()
      await expectRejection(
        device.context.loginWithPIN(username, 'wrong'),
        'PasswordError: Invalid password'
      )
      const logins = requests.filter(route => route === '/v2/login')
      expect(logins.length).equals(isSent ? 2 : 3)

      const duress = await device.context.loginWithPIN(username, '0000')
      expect(duress.appId).equals('.duress')
      await duress.logout()
      const main = await device.context.loginWithPIN(username, pin)
      expect(main.appId).equals('')
      await device.context.close()
    }
  })

  it('a PIN login works with an unfinished new child', async function () {
    const world = await setup()
    const { account, device } = world
    const { stashTree } = getStashById(device.ai, rootKey.loginId)
    await world.world.goOffline(true)
    await expectRejection(
      ensureAccountExists(device.ai, stashTree, rootKey, 'new-app')
    )
    await expectRejection(syncLogin(device.ai, rootKey))
    await account.logout()
    await world.world.goOffline(false)
    const children = getStash(device).wipChange?.children ?? []
    expect(children.map(child => child.appId)).includes('new-app')
    await device.context.loginWithPIN(username, pin)
  })

  it('does not sync if a change could not be stored', async function () {
    const { account, device } = await setup()
    await syncLogin(device.ai, rootKey)
    const { disklet } = device.ai.props.io
    const { setText } = disklet
    disklet.setText = async () => {
      throw new Error('Disk full')
    }
    const requests = watchRequests()
    await expectRejection(addWallet(account, 1), 'Error: Disk full')
    await snooze(20)
    disklet.setText = setText
    expect(requests).deep.equals([])
  })

  it('closing a context waits for changes that start meanwhile', async function () {
    const world = await setup()
    const { device } = world
    const answer = holdAnswer('/v2/login/keys')
    const first = applyWallet(device, 1)
    await answer.arrived
    const closing = device.context.close()
    const answer2 = holdAnswer('/v2/login/keys')
    const second = applyWallet(device, 2)
    await answer2.arrived
    answer.release()
    await first
    await snooze(20)
    answer2.release()
    await second
    await closing
    expect((await readStash(device.disklet)).wipChange).equals(undefined)
  })

  it('a closed context leaves the file alone', async function () {
    const world = await setup()
    const { db, device } = world
    touchServer(db)
    const sync = holdAnswer('/v2/login')
    const syncing = syncLogin(device.ai, rootKey)
    await sync.arrived

    // The next context uses the same files:
    const device2 = await restartDevice(world, device)
    const account2 = await device2.context.loginWithPIN(username, pin)
    const id = await addWallet(account2, 1)
    const before = await readStash(device2.disklet)

    sync.release()
    await expectRejection(
      syncing,
      'Error: Cannot save a login after closing the context'
    )
    expect(await readStash(device2.disklet)).deep.equals(before)
    expect(listKeys(device2)).includes(id)
  })

  it('closing a context finishes saving', async function () {
    const { device } = await setup()
    const { ai, context, disklet } = device
    const { disklet: innerDisklet } = ai.props.io
    const { setText } = innerDisklet
    let finish: () => void = () => {}
    const waiting = new Promise<void>(resolve => {
      finish = resolve
    })
    let started = false
    innerDisklet.setText = async (path, text) => {
      started = true
      await waiting
      await setText(path, text)
    }

    const saving = updateStash(ai, rootKey.loginId, stashTree =>
      stashTree == null ? undefined : { ...stashTree, username: newUsername }
    )
    await waitUntil(() => started)
    let closed = false
    const closing = context.close().then(() => {
      closed = true
    })
    await snooze(20)
    expect(closed).equals(false)

    finish()
    await closing
    expect((await readStash(disklet)).username).equals(newUsername)
    await saving
  })

  it('closing a context waits for changes', async function () {
    const world = await setup()
    const { account, device } = world
    await account.disableOtp()
    const answer = holdAnswer('/v2/login/keys')
    const creating = addWallet(account, 1)
    await answer.arrived
    const otpAnswer = holdAnswer('/v2/login/otp')
    const enabling = account.enableOtp()
    await otpAnswer.arrived
    let closed = false
    const closing = device.context.close().then(() => {
      closed = true
    })
    await snooze(20)
    expect(closed).equals(false)

    answer.release()
    otpAnswer.release()
    await closing
    await creating.catch(() => {})
    await enabling.catch(() => {})
    const stash = await readStash(device.disklet)
    expect(stash.wipChange).equals(undefined)
    expect(stash.otpKey).not.equals(undefined)

    const { id } = makeKeyInfo('wallet:test', makeTestKeys(1))
    const device2 = await restartDevice(world, device)
    await device2.context.loginWithPIN(username, pin)
    expect(listKeys(device2)).includes(id)
  })

  it('closing a context waits for a voucher change', async function () {
    const world = await setup()
    const { account, db, device } = world
    const other = await world.makeDevice({ cleanDevice: true })
    await expectRejection(other.context.loginWithPassword(username, password))
    const [{ voucherId }] = getDbLogin(db).vouchers
    touchServer(db)
    await syncLogin(device.ai, rootKey)
    expect(getStash(device).pendingVouchers.length).equals(1)
    const { loginTree } =
      device.ai.props.state.accounts[device.ai.props.state.lastAccountId]

    const answer = holdAnswer('/v2/login/vouchers')
    const rejecting = account.rejectVoucher(voucherId)
    await answer.arrived
    const closing = device.context.close()
    await snooze(20)
    answer.release()
    await closing
    await rejecting
    expect((await readStash(device.disklet)).pendingVouchers).deep.equals([])

    // Once the context is closed, nothing reaches the server:
    const requests = watchRequests()
    await expectRejection(
      changeVoucherStatus(device.ai, loginTree, {
        approvedVouchers: [voucherId]
      }),
      'Error: Cannot save a login after closing the context'
    )
    expect(requests).deep.equals([])
  })

  it('closing a context waits for a new login key', async function () {
    // Another open account must not take the place of this one:
    for (const hasOther of [false, true]) {
      const world = makeTestWorld()
      const device = await world.makeDevice()
      if (hasOther) {
        await device.context.createAccount({ username: 'another one', pin })
      }
      getDbLogin(world.db).loginAuthBox = undefined
      const answer = holdAnswer('/v2/login/secret')
      const login = device.context.loginWithPIN(username, pin)
      const failing = expectRejection(
        login,
        'Error: The account closed before the login finished'
      )
      await answer.arrived
      const closing = device.context.close()
      await snooze(20)
      answer.release()
      await closing
      await failing
      const { loginAuthBox } = await readStash(device.disklet)
      expect(loginAuthBox).not.equals(undefined)
      expect(loginAuthBox).deep.equals(getDbLogin(world.db).loginAuthBox)
    }
  })

  it('a closing context does not send a new login key', async function () {
    const world = makeTestWorld()
    const device = await world.makeDevice()
    const { disklet } = device
    getDbLogin(world.db).loginAuthBox = undefined

    // Close while the login answer is on its way to the disk:
    const { setText } = disklet
    let onWriting = (): void => {}
    let release = (): void => {}
    const writing = new Promise<void>(resolve => (onWriting = resolve))
    const gate = new Promise<void>(resolve => (release = resolve))
    disklet.setText = async (path, text) => {
      if (path.startsWith('logins/')) {
        onWriting()
        await gate
      }
      await setText(path, text)
    }
    const requests = watchRequests()
    const failing = expectRejection(
      device.context.loginWithPIN(username, pin),
      'Error: Cannot save a login after closing the context'
    )
    await writing
    const closing = device.context.close()
    await snooze(20)
    release()
    await closing
    await failing
    expect(requests).deep.equals(['/v2/login'])
  })

  it('closing a context does not wait forever', async function () {
    const world = await setup()
    const { device } = world
    const device1 = await world.makeDevice({ cleanDevice: true })
    closeConfig.waitMs = 20

    const answer = holdAnswer('/v2/login/keys')
    const creating = applyWallet(device, 1)
    await answer.arrived
    const createAnswer = holdAnswer('/v2/login/create')
    const newAccount = device1.context.createAccount({ pin })
    newAccount.catch(() => {})
    await createAnswer.arrived
    await Promise.all([device.context.close(), device1.context.close()])

    // The change stays unfinished on disk, so the next context settles it:
    answer.release()
    await expectRejection(creating)
    expect((await readStash(device.disklet)).wipChange).not.equals(undefined)
    const device2 = await restartDevice(world, device)
    await device2.context.loginWithPIN(username, pin)
    const { id } = makeKeyInfo('wallet:test', makeTestKeys(1))
    expect(listKeys(device2)).includes(id)
    expect(getStash(device2).wipChange).equals(undefined)

    // No other context has found the new login yet, so this one saves it:
    createAnswer.release()
    await newAccount.catch(() => {})
    expect((await listLoginFiles(device1.disklet)).length).equals(1)
  })

  it('a closed context stays quiet', async function () {
    const world = await setup()
    const { account, db, device } = world
    const { context } = device
    const loginKey = await account.getLoginKey()
    await account.logout()
    touchServer(db)
    const answer = holdAnswer('/v2/login')
    const account2 = await context.loginWithKey(username, loginKey)
    await answer.arrived
    await account2.logout()
    await context.close()

    const errors: unknown[] = []
    const onError = (error: unknown): void => {
      errors.push(error)
    }
    process.on('unhandledRejection', onError)
    answer.release()
    await snooze(50)
    process.off('unhandledRejection', onError)
    expect(errors).deep.equals([])

    // It leaves the files alone:
    await expectRejection(
      removeStash(device.ai, rootKey.loginId),
      'Error: Cannot save a login after closing the context'
    )
    expect((await listLoginFiles(device.disklet)).length).equals(1)
  })
})
