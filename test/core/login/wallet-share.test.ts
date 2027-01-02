import { expect } from 'chai'
import elliptic from 'elliptic'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'

import { accountCacheSaverConfig } from '../../../src/core/account/account-cache-file'
import {
  EdgeInternalStuff,
  getInternalStuff
} from '../../../src/core/context/internal-api'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import { lobbyConfig } from '../../../src/core/login/lobby'
import {
  asWalletShareHandshake,
  asWalletSharePayload,
  isViewOnlyWalletKeys,
  makeWalletShareUri,
  parseWalletShareUri,
  REQUEST_WALLETS_URI_PREFIX,
  SHARE_WALLETS_URI_PREFIX,
  walletShareConfig
} from '../../../src/core/login/wallet-share'
import {
  EdgeAccount,
  EdgeContext,
  EdgeFakeWorld,
  EdgePendingWalletShare,
  makeFakeEdgeWorld,
  makeFakeIo
} from '../../../src/index'
import { wasEdgeLobbyReply } from '../../../src/types/server-cleaners'
import { encrypt, getMaxEncryptedSize } from '../../../src/util/crypto/crypto'
import { hmacSha256 } from '../../../src/util/crypto/hashes'
import { utf8 } from '../../../src/util/encoding'
import { snooze } from '../../../src/util/snooze'
import { expectRejection } from '../../expect-rejection'
import { fakePluginTestConfig } from '../../fake/fake-currency-plugin'
import { fakeUser } from '../../fake/fake-user'

const EC = elliptic.ec
const secp256k1 = new EC('secp256k1')

const quiet = { onLog() {} }
const contextOptions = {
  apiKey: '',
  appId: '',
  plugins: { fakecoin: true, signcoin: true, unsafecoin: true }
}

// Every share waits for its lobby, so look more often than the app does:
const normalLobbyConfig = { ...lobbyConfig }
const normalShareConfig = { ...walletShareConfig }
before(function () {
  Object.assign(lobbyConfig, { pollPeriodMs: 50, readBackGapMs: 50 })
})
beforeEach(function () {
  walletShareConfig.saveGapMs = 50
})
after(function () {
  Object.assign(lobbyConfig, normalLobbyConfig)
  Object.assign(walletShareConfig, normalShareConfig)
})

async function waitForShare(
  pending: EdgePendingWalletShare
): Promise<EdgePendingWalletShare> {
  // The share may have ended before we got here:
  if (pending.state === 'done') return pending
  if (pending.state === 'error') throw pending.error
  if (pending.state === 'closed') throw new Error('share closed')
  return await new Promise((resolve, reject) => {
    pending.watch('state', state => {
      if (state === 'done') resolve(pending)
      if (state === 'error') reject(pending.error)
      if (state === 'closed') reject(new Error('share closed'))
    })
  })
}

/** Resolves once the share leaves the pending state for good. */
async function waitForEnd(
  pending: EdgePendingWalletShare
): Promise<EdgePendingWalletShare> {
  await waitForShare(pending).catch(() => {})
  return pending
}

/** Polls until the condition holds, or fails after a few seconds. */
async function waitUntil(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 100; ++i) {
    if (condition()) return
    await snooze(50)
  }
  throw new Error('Timed out waiting for a condition')
}

interface ShareWorld {
  world: EdgeFakeWorld
  contextA: EdgeContext
  contextB: EdgeContext
  accountA: EdgeAccount
  accountB: EdgeAccount
  internals: EdgeInternalStuff
}

/**
 * Logs in the sharer (A) and a new receiver (B), each on its own device.
 * The receiver only gets a password if asked, since hashing one is slow.
 */
async function makeShareWorld(password?: string): Promise<ShareWorld> {
  const world = await makeFakeEdgeWorld([fakeUser], quiet)
  const contextA = await world.makeEdgeContext(contextOptions)
  const contextB = await world.makeEdgeContext({
    ...contextOptions,
    cleanDevice: true
  })
  const accountA = await contextA.loginWithPIN(fakeUser.username, fakeUser.pin)
  const accountB = await contextB.createAccount({
    username: 'share-receiver',
    password,
    pin: '4321'
  })
  return {
    world,
    contextA,
    contextB,
    accountA,
    accountB,
    internals: getInternalStuff(contextA)
  }
}

/** Encrypts text for a lobby, without requiring it to be JSON. */
function makeTextReply(publicKey: Uint8Array, text: string): unknown {
  const io = makeFakeIo()
  const keypair = secp256k1.genKeyPair({ entropy: io.random(32) })
  const secretX = keypair
    .derive(secp256k1.keyFromPublic(publicKey).getPublic())
    .toArray('be')
  const sharedKey = hmacSha256(
    Uint8Array.from([0, 0, 0, 1, ...secretX]),
    utf8.parse('dataKey')
  )
  return wasEdgeLobbyReply({
    publicKey: Uint8Array.from(keypair.getPublic().encodeCompressed()),
    box: encrypt(io, utf8.parse(text), sharedKey)
  })
}

type BadReplyKind = 'malformed' | 'undecryptable' | 'not JSON'
const badReplyKinds: BadReplyKind[] = ['malformed', 'undecryptable', 'not JSON']

/** Answers a lobby with something no share can use. */
async function sendBadReply(
  internals: EdgeInternalStuff,
  lobbyId: string,
  kind: BadReplyKind
): Promise<void> {
  const request = await internals.fetchLobbyRequest(lobbyId)
  if (kind === 'malformed') {
    await internals.sendLobbyReply(lobbyId, request, { version: 99 })
    return
  }
  // Encrypting to the wrong key makes the reply impossible to decrypt:
  const io = makeFakeIo()
  const wrongKey = secp256k1
    .genKeyPair({ entropy: io.random(32) })
    .getPublic()
    .encodeCompressed()
  const data =
    kind === 'not JSON'
      ? makeTextReply(request.publicKey, 'not json')
      : makeTextReply(Uint8Array.from(wrongKey), '{}')
  await internals.authRequest('POST', `/v2/lobby/${lobbyId}`, { data })
}

const closedShare = 'WalletShareError: This request is no longer open'
const missingLobby = 'WalletShareError: This share link has expired'
const loggedOut = 'Error: The account was logged out'

/** A promise somebody else can resolve. */
function makeGate(): { gate: Promise<void>; release: () => void } {
  let release: () => void = () => {}
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  return { gate, release }
}

/** Shares one wallet through a request. */
async function shareWallet(
  from: EdgeAccount,
  to: EdgeAccount,
  walletId: string,
  mode: 'viewOnly' | 'spend'
): Promise<void> {
  const pending = await to.requestWalletShare()
  const done = waitForShare(pending)
  await from.approveWalletShare(pending.id, [{ walletId, mode }])
  await done
}

/** Answers a request with wallets of our own making. */
async function sendWallets(
  internals: EdgeInternalStuff,
  lobbyId: string,
  wallets: unknown[]
): Promise<void> {
  const request = await internals.fetchLobbyRequest(lobbyId)
  await internals.sendLobbyReply(lobbyId, request, { version: 1, wallets })
}

describe('wallet share cleaners', function () {
  it('round-trips payload', function () {
    const raw = {
      version: 1,
      senderName: 'alice',
      wallets: [
        {
          id: 'PPptx6SBfwGXM+FZURMvYnsOfHpIKZBbqXTCbYmFd44=',
          type: 'wallet:fakecoin',
          keys: {
            syncKey: 'sync',
            dataKey: 'data',
            publicKeys: { fakeAddress: 'addr' }
          },
          mode: 'viewOnly'
        }
      ]
    }
    const clean = asWalletSharePayload(raw)
    expect(clean.wallets[0].mode).equals('viewOnly')
    expect(clean.wallets[0].keys.publicKeys).deep.equals({
      fakeAddress: 'addr'
    })
  })

  it('rejects bad version', function () {
    expect(() =>
      asWalletSharePayload({
        version: 2,
        wallets: []
      })
    ).throws()
  })

  it('round-trips handshake', function () {
    const clean = asWalletShareHandshake({
      version: 1,
      lobbyId: 'abc123'
    })
    expect(clean.lobbyId).equals('abc123')
  })

  it('takes only lobby ids in a handshake', function () {
    for (const lobbyId of ['', '../login', 'a/b', 'abc?x=1', 'O0']) {
      expect(() => asWalletShareHandshake({ version: 1, lobbyId })).throws()
    }
  })

  it('round-trips the share uri', function () {
    const uri = makeWalletShareUri('request', 'abc123', 'Ada Lovelace')
    expect(uri).equals(
      `${REQUEST_WALLETS_URI_PREFIX}abc123?name=Ada%20Lovelace`
    )
    expect(parseWalletShareUri(uri)).deep.equals({
      direction: 'request',
      lobbyId: 'abc123',
      displayName: 'Ada Lovelace'
    })

    // The offer half, and the deep-link scheme the GUI normalizes to:
    expect(parseWalletShareUri(makeWalletShareUri('offer', 'xyz'))).deep.equals(
      { direction: 'offer', lobbyId: 'xyz', displayName: undefined }
    )
    expect(
      parseWalletShareUri('edge://share-wallets/xyz?name=Bob')
    ).deep.equals({ direction: 'offer', lobbyId: 'xyz', displayName: 'Bob' })

    // A name is optional, and a blank one is the same as none:
    expect(
      parseWalletShareUri('edge://request-wallets/xyz?name=').displayName
    ).equals(undefined)
    expect(
      parseWalletShareUri('edge://request-wallets/xyz?name=Ada+L').displayName
    ).equals('Ada L')

    // A name we cannot read does not break the link:
    expect(
      parseWalletShareUri('edge://request-wallets/xyz?name=%E0%A4%A')
    ).deep.equals({
      direction: 'request',
      lobbyId: 'xyz',
      displayName: undefined
    })
    expect(() => parseWalletShareUri('https://example.com/nope')).throws(
      SyntaxError
    )
  })

  it('detects view-only keys', function () {
    expect(
      isViewOnlyWalletKeys({
        syncKey: 's',
        dataKey: 'd',
        publicKeys: { fakeAddress: 'a' }
      })
    ).equals(true)
    expect(
      isViewOnlyWalletKeys({
        syncKey: 's',
        dataKey: 'd',
        publicKeys: { fakeAddress: 'a' },
        format: 'bip32',
        coinType: 0
      })
    ).equals(true)
    expect(
      isViewOnlyWalletKeys({
        syncKey: 's',
        dataKey: 'd',
        publicKeys: { fakeAddress: 'a' },
        fakeKey: 'secret'
      })
    ).equals(false)
  })
})

describe('wallet share flows', function () {
  this.timeout(60000)

  it('flow 1: receiver shows QR, view-only share', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(contextOptions)
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      cleanDevice: true
    })

    const accountA = await contextA.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const accountB = await contextB.createAccount({
      username: 'share-receiver',
      password: 'Password123!',
      pin: '4321'
    })

    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin', {
      name: 'Shared FAKE abc123'
    })
    await wallet.sync()

    const pending = await accountB.requestWalletShare({ displayName: 'Bob' })
    expect(pending.uri.startsWith(REQUEST_WALLETS_URI_PREFIX)).equals(true)

    // The sharer reads who is asking straight off the scanned link:
    const scanned = parseWalletShareUri(pending.uri)
    expect(scanned.direction).equals('request')
    expect(scanned.lobbyId).equals(pending.id)
    expect(scanned.displayName).equals('Bob')

    const done = waitForShare(pending)
    await accountA.approveWalletShare(
      scanned.lobbyId,
      [{ walletId: wallet.id, mode: 'viewOnly' }],
      { displayName: 'Alice', counterpartyName: scanned.displayName }
    )
    const finished = await done

    expect(finished.state).equals('done')
    expect(finished.sharedWallets?.[0].mode).equals('viewOnly')
    expect(finished.receivedWalletIds).deep.equals([wallet.id])
    expect(finished.counterpartyName).equals('Alice')

    const rawKeys = await accountB.getRawPrivateKey(wallet.id)
    expect(Object.keys(rawKeys).sort((a, b) => a.localeCompare(b))).deep.equals(
      ['dataKey', 'publicKeys', 'syncKey'].sort((a, b) => a.localeCompare(b))
    )
    expect(rawKeys.fakeKey).equals(undefined)
    expect(isViewOnlyWalletKeys(rawKeys)).equals(true)
    const walletB = await accountB.waitForCurrencyWallet(wallet.id)
    expect(walletB.canSign).equals(false)
    expect(walletB.viewOnly).equals(true)
    expect(wallet.canSign).equals(true)
    expect(wallet.viewOnly).equals(false)

    // Both sides recorded the exchange against the wallet:
    expect(walletB.sharingState?.sharedFrom).deep.equals([
      {
        name: 'Alice',
        shareType: 'viewOnly',
        sharingDate: walletB.sharingState?.sharedFrom[0].sharingDate
      }
    ])
    expect(walletB.sharingState?.sharedWith).deep.equals([])
    expect(wallet.sharingState?.sharedWith[0].name).equals('Bob')
    expect(wallet.sharingState?.sharedWith[0].shareType).equals('viewOnly')
    expect(
      new Date(
        wallet.sharingState?.sharedWith[0].sharingDate ?? ''
      ).getFullYear()
    ).greaterThan(2000)

    // Same wallet id and public keys:
    expect(accountB.listWalletIds()).includes(wallet.id)
    const publicA = await accountA.getRawPublicKey(wallet.id)
    const publicB = await accountB.getRawPublicKey(wallet.id)
    expect(publicB).deep.equals(publicA)

    // Apply the same view-only share again (mergeKeyInfos deep compare):
    const pending2 = await accountB.requestWalletShare({ displayName: 'Bob' })
    const done2 = waitForShare(pending2)
    await accountA.approveWalletShare(
      pending2.id,
      [{ walletId: wallet.id, mode: 'viewOnly' }],
      { displayName: 'Alice', counterpartyName: 'Bob' }
    )
    await done2

    // A repeat of the same share from the same party adds no audit noise:
    expect(walletB.sharingState?.sharedFrom.length).equals(1)
    expect(wallet.sharingState?.sharedWith.length).equals(1)
  })

  it('records each party separately and never downgrades', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(contextOptions)
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      cleanDevice: true
    })

    const accountA = await contextA.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const accountB = await contextB.createAccount({
      username: 'share-audit-receiver',
      password: 'Password123!',
      pin: '4321'
    })

    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin', {
      name: 'Audited FAKE'
    })
    await wallet.sync()

    // Alice shares it to spend:
    const first = await accountB.requestWalletShare({ displayName: 'Bob' })
    const firstDone = waitForShare(first)
    await accountA.approveWalletShare(
      first.id,
      [{ walletId: wallet.id, mode: 'spend' }],
      { displayName: 'Alice', counterpartyName: 'Bob' }
    )
    await firstDone

    const walletB = await accountB.waitForCurrencyWallet(wallet.id)
    expect(walletB.viewOnly).equals(false)
    expect(walletB.canSign).equals(true)

    // The same party re-shares it view-only. The keys must not regress, and
    // the differing capability earns its own audit entry:
    const second = await accountB.requestWalletShare({ displayName: 'Bob' })
    const secondDone = waitForShare(second)
    await accountA.approveWalletShare(
      second.id,
      [{ walletId: wallet.id, mode: 'viewOnly' }],
      { displayName: 'Alice', counterpartyName: 'Bob' }
    )
    await secondDone

    expect(walletB.canSign).equals(true)
    expect(walletB.viewOnly).equals(false)
    const keys = await accountB.getRawPrivateKey(wallet.id)
    expect(keys.fakeKey).equals('FakePrivateKey')

    const sharedFrom = walletB.sharingState?.sharedFrom ?? []
    expect(sharedFrom.length).equals(2)
    expect(sharedFrom.map(record => record.shareType)).deep.equals([
      'spend',
      'viewOnly'
    ])
    expect(sharedFrom.every(record => record.name === 'Alice')).equals(true)
  })

  for (const state of ['archived', 'deleted'] as const) {
    it(`brings back a wallet the receiver had ${state}`, async function () {
      const { accountA, accountB } = await makeShareWorld()
      const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
      await wallet.sync()
      const walletId = wallet.id

      const share = async (mode: 'spend' | 'viewOnly'): Promise<void> => {
        const pending = await accountB.requestWalletShare()
        const done = waitForShare(pending)
        await accountA.approveWalletShare(pending.id, [{ walletId, mode }], {
          counterpartyName: 'Bob'
        })
        expect((await done).receivedWalletIds).deep.equals([walletId])
      }

      await share('viewOnly')
      await accountB.waitForCurrencyWallet(walletId)

      // The same share again adds no keys and no history, only the wallet:
      await accountB.changeWalletStates({ [walletId]: { [state]: true } })
      await waitUntil(() => accountB.currencyWallets[walletId] == null)
      await share('viewOnly')
      const viewOnly = await accountB.waitForCurrencyWallet(walletId)
      expect(viewOnly.canSign).equals(false)
      expect(viewOnly.sharingState?.sharedFrom.length).equals(1)
      expect(accountB.activeWalletIds).to.include(walletId)

      // So does one that adds spending:
      await accountB.changeWalletStates({ [walletId]: { [state]: true } })
      await waitUntil(() => accountB.currencyWallets[walletId] == null)
      await share('spend')
      await waitUntil(() => accountB.currencyWallets[walletId]?.canSign)
      expect(accountB.activeWalletIds).to.include(walletId)
    })
  }

  it('shares two wallets at independent modes in one share', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(contextOptions)
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      cleanDevice: true
    })

    const accountA = await contextA.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const accountB = await contextB.createAccount({
      username: 'share-mixed-receiver',
      password: 'Password123!',
      pin: '4321'
    })

    const viewWallet = await accountA.createCurrencyWallet('wallet:fakecoin', {
      name: 'Mixed view-only'
    })
    const spendWallet = await accountA.createCurrencyWallet('wallet:fakecoin', {
      name: 'Mixed spend'
    })
    await viewWallet.sync()
    await spendWallet.sync()

    const pending = await accountB.requestWalletShare()
    const done = waitForShare(pending)
    await accountA.approveWalletShare(pending.id, [
      { walletId: viewWallet.id, mode: 'viewOnly' },
      { walletId: spendWallet.id, mode: 'spend' }
    ])
    const finished = await done

    expect(finished.state).equals('done')
    const byName = (a: string, b: string): number => a.localeCompare(b)
    expect(finished.receivedWalletIds?.slice().sort(byName)).deep.equals(
      [viewWallet.id, spendWallet.id].sort(byName)
    )

    // Each wallet arrived in its own mode:
    const viewKeys = await accountB.getRawPrivateKey(viewWallet.id)
    expect(isViewOnlyWalletKeys(viewKeys)).equals(true)
    expect(viewKeys.fakeKey).equals(undefined)

    const spendKeys = await accountB.getRawPrivateKey(spendWallet.id)
    expect(isViewOnlyWalletKeys(spendKeys)).equals(false)
    expect(spendKeys.fakeKey).equals(
      (await accountA.getRawPrivateKey(spendWallet.id)).fakeKey
    )

    const viewWalletB = await accountB.waitForCurrencyWallet(viewWallet.id)
    const spendWalletB = await accountB.waitForCurrencyWallet(spendWallet.id)
    expect(viewWalletB.canSign).equals(false)
    expect(spendWalletB.canSign).equals(true)
  })

  it('flow 2: sharer shows QR, spend share + upgrade', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(contextOptions)
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      cleanDevice: true
    })

    const accountA = await contextA.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const accountB = await contextB.createAccount({
      username: 'share-receiver-2',
      password: 'Password123!',
      pin: '4321'
    })

    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')

    // First view-only via offer/accept:
    const offer = await accountA.offerWalletShare(
      [{ walletId: wallet.id, mode: 'viewOnly' }],
      { displayName: 'Alice' }
    )
    expect(offer.uri.startsWith(SHARE_WALLETS_URI_PREFIX)).equals(true)

    // The receiver sees who is offering before accepting:
    const scanned = parseWalletShareUri(offer.uri)
    expect(scanned.direction).equals('offer')
    expect(scanned.lobbyId).equals(offer.id)
    expect(scanned.displayName).equals('Alice')

    const accept = await accountB.acceptWalletShare(scanned.lobbyId, {
      displayName: 'Bob',
      counterpartyName: scanned.displayName
    })
    const finishedOffer = await waitForShare(offer)
    expect(finishedOffer.state).equals('done')
    expect(finishedOffer.counterpartyName).equals('Bob')
    const finishedAccept = await waitForShare(accept)
    expect(finishedAccept.state).equals('done')
    expect(finishedAccept.sharedWallets?.[0].mode).equals('viewOnly')
    expect(finishedAccept.counterpartyName).equals('Alice')

    // Names land on the wallet from both directions:
    const walletB = await accountB.waitForCurrencyWallet(wallet.id)
    expect(walletB.sharingState?.sharedFrom[0].name).equals('Alice')
    expect(wallet.sharingState?.sharedWith[0].name).equals('Bob')

    let keys = await accountB.getRawPrivateKey(wallet.id)
    expect(keys.fakeKey).equals(undefined)

    // Upgrade to spend:
    const offerSpend = await accountA.offerWalletShare([
      { walletId: wallet.id, mode: 'spend' }
    ])
    const acceptSpend = await accountB.acceptWalletShare(offerSpend.id)
    await waitForShare(offerSpend)
    await waitForShare(acceptSpend)

    keys = await accountB.getRawPrivateKey(wallet.id)
    expect(keys.fakeKey).equals('FakePrivateKey')
    const keysA = await accountA.getRawPrivateKey(wallet.id)
    expect(keys.fakeKey).equals(keysA.fakeKey)
  })

  it('rejects view-only for unsafeSyncNetwork plugins', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const contextA = await world.makeEdgeContext(contextOptions)
    const contextB = await world.makeEdgeContext({
      ...contextOptions,
      cleanDevice: true
    })

    const accountA = await contextA.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const accountB = await contextB.createAccount({
      username: 'share-receiver-3',
      password: 'Password123!',
      pin: '4321'
    })

    const wallet = await accountA.createCurrencyWallet('wallet:unsafecoin')
    const pending = await accountB.requestWalletShare()

    try {
      await accountA.approveWalletShare(pending.id, [
        { walletId: wallet.id, mode: 'viewOnly' }
      ])
      throw new Error('expected view-only share of unsafecoin to fail')
    } catch (error: unknown) {
      expect(String(error)).includes('unsafecoin')
      expect(String(error)).includes('viewOnly')
    }
    await pending.cancelRequest()
  })
})

describe('wallet share cancel and refusal', function () {
  this.timeout(60000)

  afterEach(function () {
    fakeWorldTestConfig.onFetch = undefined
  })

  it('a cancelled request can no longer be answered', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')

    const pending = await accountB.requestWalletShare()
    const { id } = pending
    await pending.cancelRequest()

    await expectRejection(
      accountA.approveWalletShare(id, [{ walletId: wallet.id, mode: 'spend' }]),
      closedShare
    )
    expect(wallet.sharingState?.sharedWith ?? []).deep.equals([])
    expect(accountB.allKeys.map(info => info.id)).not.includes(wallet.id)
  })

  it('a cancelled accept leaves nothing on the offering side', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')

    // Hold the sharer's polling, so the handshake waits until the cancel:
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const offer = await accountA.offerWalletShare([
      { walletId: wallet.id, mode: 'spend' }
    ])
    let holding = true
    let held = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (!holding || method !== 'GET' || !uri.endsWith(offer.id)) return
      ++held
      await gate
    }
    // Once a poll is parked, the sharer sends no other until it returns:
    await waitUntil(() => held > 0)
    holding = false
    const accept = await accountB.acceptWalletShare(offer.id)
    await accept.cancelRequest()
    release()

    await waitForEnd(offer)
    expect(offer.state).equals('error')
    expect(String(offer.error)).equals(closedShare)
    expect(wallet.sharingState?.sharedWith ?? []).deep.equals([])
    expect(accountB.allKeys.map(info => info.id)).not.includes(wallet.id)
  })

  it('cancels while a poll is in flight', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const { id } = pending

    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let held = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method !== 'GET' || !uri.endsWith(id)) return
      ++held
      await gate
    }
    await waitUntil(() => held > 0)
    await pending.cancelRequest()
    release()
    await snooze(100)

    expect(pending.state).equals('closed')
    expect(pending.error).equals(undefined)
    await expectRejection(
      accountA.approveWalletShare(id, [{ walletId: wallet.id, mode: 'spend' }]),
      closedShare
    )
  })

  it('closes the share even when the cancel cannot be sent', async function () {
    const { accountB } = await makeShareWorld()
    const pending = await accountB.requestWalletShare()
    const { id } = pending

    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method === 'POST' && uri.endsWith(id)) throw new Error('No signal')
    }
    await expectRejection(pending.cancelRequest())
    expect(pending.state).equals('closed')
    expect(pending.error).equals(undefined)
  })

  it('refuses a second cancel, or one after the share is done', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')

    let posts = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method === 'POST' && uri.includes('/lobby/')) ++posts
    }

    const cancelled = await accountB.requestWalletShare()
    await cancelled.cancelRequest()
    expect(posts).equals(1)
    await expectRejection(
      cancelled.cancelRequest(),
      "TypeError: Cannot call method 'cancelRequest' of closed proxy"
    )
    expect(posts).equals(1)

    const pending = await accountB.requestWalletShare()
    const done = waitForShare(pending)
    await accountA.approveWalletShare(pending.id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await done
    expect(posts).equals(2)
    await expectRejection(
      pending.cancelRequest(),
      "TypeError: Cannot call method 'cancelRequest' of closed proxy"
    )
    expect(posts).equals(2)
    expect(accountB.allKeys.map(info => info.id)).includes(wallet.id)
  })

  it('takes one approver only', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const first = await accountA.createCurrencyWallet('wallet:fakecoin')
    const second = await accountA.createCurrencyWallet('wallet:fakecoin')

    const pending = await accountB.requestWalletShare()
    const { id } = pending
    const done = waitForShare(pending)
    await accountA.approveWalletShare(id, [
      { walletId: first.id, mode: 'viewOnly' }
    ])
    await expectRejection(
      accountA.approveWalletShare(id, [
        { walletId: second.id, mode: 'viewOnly' }
      ]),
      closedShare
    )
    await done

    expect(first.sharingState?.sharedWith.length).equals(1)
    expect(second.sharingState?.sharedWith ?? []).deep.equals([])
    expect(accountB.allKeys.map(info => info.id)).not.includes(second.id)
  })

  it('refuses an approval that lands after the cancel', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const { id } = pending

    // Slip the cancel in between the approver's check and its reply:
    let raced = false
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (raced || method !== 'POST' || !uri.endsWith(id)) return
      raced = true
      await pending.cancelRequest()
    }
    await expectRejection(
      accountA.approveWalletShare(id, [{ walletId: wallet.id, mode: 'spend' }]),
      closedShare
    )
    expect(raced).equals(true)
    expect(wallet.sharingState?.sharedWith ?? []).deep.equals([])
    expect(accountB.allKeys.map(info => info.id)).not.includes(wallet.id)
  })

  for (const failures of [1, 3]) {
    it(`succeeds when reading the reply back fails ${failures} of 3 times`, async function () {
      const { accountA, accountB } = await makeShareWorld()
      const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
      const pending = await accountB.requestWalletShare()
      const { id } = pending

      // Hold the receiver's own polling, so only the approver reads:
      let release: () => void = () => {}
      const receiverGate = new Promise<void>(resolve => {
        release = resolve
      })
      let approving = false
      let held = 0
      let posted = false
      let failed = 0
      fakeWorldTestConfig.onFetch = async (method, uri) => {
        if (!uri.endsWith(id)) return
        if (method === 'POST') {
          posted = true
        } else if (!approving) {
          ++held
          await receiverGate
        } else if (posted && failed < failures) {
          ++failed
          throw new Error('No signal')
        }
      }
      await waitUntil(() => held > 0)
      approving = true
      await accountA.approveWalletShare(id, [
        { walletId: wallet.id, mode: 'spend' }
      ])
      expect(failed).equals(failures)
      expect(wallet.sharingState?.sharedWith.length).equals(1)

      const done = waitForShare(pending)
      release()
      await done
      expect(pending.receivedWalletIds).deep.equals([wallet.id])
    })
  }

  for (const kind of badReplyKinds) {
    it(`ends the share on a reply that is ${kind}`, async function () {
      const { accountA, accountB, internals } = await makeShareWorld()
      const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
      const keyCount = accountB.allKeys.length

      const pending = await accountB.requestWalletShare()
      const offer = await accountA.offerWalletShare([
        { walletId: wallet.id, mode: 'spend' }
      ])
      await Promise.all([
        sendBadReply(internals, pending.id, kind),
        sendBadReply(internals, offer.id, kind)
      ])
      await Promise.all([waitForEnd(pending), waitForEnd(offer)])

      expect(pending.state).equals('error')
      expect(pending.error).not.equals(undefined)
      expect(accountB.allKeys.length).equals(keyCount)
      expect(offer.state).equals('error')
      expect(offer.error).not.equals(undefined)
      expect(wallet.sharingState?.sharedWith ?? []).deep.equals([])
    })
  }

  it('keeps waiting after a failed poll', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const { id } = pending

    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method === 'GET' && uri.endsWith(id)) throw new Error('No signal')
    }
    await waitUntil(() => pending.error != null)
    expect(pending.state).equals('pending')

    fakeWorldTestConfig.onFetch = undefined
    const done = waitForShare(pending)
    await accountA.approveWalletShare(id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await done
    expect(pending.receivedWalletIds).deep.equals([wallet.id])
    expect(pending.error).equals(undefined)
  })

  it('leaves Edge login waiting after an unreadable reply', async function () {
    const { contextB, internals } = await makeShareWorld()
    const login = await contextB.requestEdgeLogin()

    await sendBadReply(internals, login.id, 'undecryptable')
    await waitUntil(() => login.error != null)
    expect(login.state).equals('pending')
    await login.cancelRequest()
  })
})

describe('wallet share rules', function () {
  this.timeout(60000)

  afterEach(function () {
    fakeWorldTestConfig.onFetch = undefined
    fakePluginTestConfig.onBroadcast = undefined
  })

  it('knows how large encrypted data can get', function () {
    const io = makeFakeIo()
    const key = io.random(32)
    for (const size of [0, 1, 11, 12, 13, 1000]) {
      const max = getMaxEncryptedSize(size)
      // The first two random calls pick the header and footer sizes:
      const biggest = encrypt(
        { ...io, random: count => new Uint8Array(count).fill(0xff) },
        new Uint8Array(size),
        key
      )
      expect(biggest.data_base64.length).equals(max)
      const actual = encrypt(io, new Uint8Array(size), key)
      expect(actual.data_base64.length).most(max)
    }
  })

  it('refuses a share too large for the server', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')

    // The payload repeats this entry, with commas in between:
    const entry = JSON.stringify({
      id: wallet.id,
      type: wallet.type,
      keys: await accountA.getRawPrivateKey(wallet.id),
      mode: 'spend'
    })
    // The longest text whose encrypted form always stays below the limit:
    const maxText = 65403
    expect(getMaxEncryptedSize(maxText) + 16).lessThan(65536)
    expect(getMaxEncryptedSize(maxText + 1) + 16).equals(65536)

    const overhead = '{"version":1,"senderName":"","wallets":[]}'.length
    const count = Math.floor((maxText - overhead) / (entry.length + 1))
    const specs = Array.from({ length: count }, () => ({
      walletId: wallet.id,
      mode: 'spend' as const
    }))
    const nameLength = maxText - overhead - count * (entry.length + 1) + 1
    const fits = 'x'.repeat(nameLength)
    const tooLong = 'x'.repeat(nameLength + 1)
    const message = 'WalletShareError: Too many wallets to share at once'

    const pending = await accountB.requestWalletShare()
    const { id } = pending
    const done = waitForShare(pending)
    let writes = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method !== 'GET' && uri.includes('/lobby/')) ++writes
    }
    await expectRejection(
      accountA.approveWalletShare(id, specs, { displayName: tooLong }),
      message
    )
    await expectRejection(
      accountA.offerWalletShare(specs, { displayName: tooLong }),
      message
    )
    expect(writes).equals(0)
    expect(wallet.sharingState?.sharedWith ?? []).deep.equals([])

    // One byte less goes through both ways:
    await accountA.approveWalletShare(id, specs, { displayName: fits })
    await done
    expect(accountB.allKeys.map(info => info.id)).includes(wallet.id)
    const offer = await accountA.offerWalletShare(specs, { displayName: fits })
    await offer.cancelRequest()
  })

  it('signs only when shared with spending', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    let broadcasts = 0
    fakePluginTestConfig.onBroadcast = () => {
      ++broadcasts
    }

    const share = async (mode: 'viewOnly' | 'spend'): Promise<void> => {
      const pending = await accountB.requestWalletShare()
      const done = waitForShare(pending)
      await accountA.approveWalletShare(pending.id, [
        { walletId: wallet.id, mode }
      ])
      await done
    }
    await share('viewOnly')
    const walletB = await accountB.waitForCurrencyWallet(wallet.id)

    // Reading works, and so does building a transaction:
    await accountB.currencyConfig.fakecoin.changeUserSettings({ balance: 30 })
    await waitUntil(() => walletB.balanceMap.get(null) === '30')
    const addresses = await walletB.getAddresses({ tokenId: null })
    expect(addresses.length).greaterThan(0)
    const unsigned = await walletB.makeSpend({
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere', nativeAmount: '20' }]
    })
    expect(unsigned.nativeAmount).equals('20')
    expect(unsigned.signedTx).equals('')

    // Signing does not:
    const refusal =
      'ReadOnlyWalletError: Cannot spend or sign with a view-only wallet'
    const bytes = Uint8Array.from([1, 2, 3])
    await expectRejection(walletB.signTx(unsigned), refusal)
    await expectRejection(walletB.signBytes(bytes), refusal)

    // The same wallet signs once it is shared with spending:
    await share('spend')
    await waitUntil(() => walletB.canSign)
    const signed = await walletB.signTx(unsigned)
    expect(signed.txSecret).equals('open sesame')
    expect(await walletB.signBytes(bytes)).equals(
      'FakePrivateKey signed 3 bytes'
    )
    expect(broadcasts).equals(0)
  })

  it('refuses payloads that do not match their mode', async function () {
    const { accountA, accountB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const { id, type } = wallet
    const spendKeys = await accountA.getRawPrivateKey(id)
    const viewKeys = {
      syncKey: spendKeys.syncKey,
      dataKey: spendKeys.dataKey,
      publicKeys: { fakeAddress: 'FakePublicAddress' }
    }

    const cases = [
      { wallet: { id, type, keys: spendKeys, mode: 'viewOnly' } },
      { wallet: { id, type, keys: viewKeys, mode: 'spend' } },
      { wallet: { id, type, keys: spendKeys, mode: 'admin' } },
      { wallet: { id, type, mode: 'spend' } },
      { wallet: undefined }
    ]
    for (const { wallet: entry } of cases) {
      const pending = await accountB.requestWalletShare()
      const request = await internals.fetchLobbyRequest(pending.id)
      await internals.sendLobbyReply(pending.id, request, {
        version: 1,
        senderName: 'Mallory',
        wallets: entry == null ? [] : [entry]
      })
      await waitForEnd(pending)
      expect(pending.state).equals('error')
      expect(accountB.allKeys.map(info => info.id)).not.includes(id)
    }

    // Nothing was left in the history either, once the wallet does arrive:
    const pending = await accountB.requestWalletShare()
    const done = waitForShare(pending)
    await accountA.approveWalletShare(
      pending.id,
      [{ walletId: id, mode: 'viewOnly' }],
      { displayName: 'Alice' }
    )
    await done
    const walletB = await accountB.waitForCurrencyWallet(id)
    expect(
      walletB.sharingState?.sharedFrom.map(record => record.name)
    ).deep.equals(['Alice'])
  })

  it('validates the wallet type of a share', async function () {
    const { accountA, accountB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const { id } = wallet
    const keys = await accountA.getRawPrivateKey(id)
    const viewKeys = {
      syncKey: keys.syncKey,
      dataKey: keys.dataKey,
      publicKeys: { fakeAddress: 'FakePublicAddress' }
    }
    const before = accountB.allKeys.map(info => info.id)

    const cases = [
      { id, type: 'account-repo:co.airbitz.wallet', keys, mode: 'spend' },
      {
        id,
        type: 'account-repo:co.airbitz.wallet',
        keys: viewKeys,
        mode: 'viewOnly'
      },
      { id, type: 'account-repo:com.example', keys, mode: 'spend' },
      { id, type: 'account:repo:co.airbitz.wallet', keys, mode: 'spend' },
      { id, type: '', keys, mode: 'spend' }
    ]
    const results: string[] = []
    for (const entry of cases) {
      const pending = await accountB.requestWalletShare()
      const request = await internals.fetchLobbyRequest(pending.id)
      await internals.sendLobbyReply(pending.id, request, {
        version: 1,
        senderName: 'Mallory',
        wallets: [entry]
      })
      await waitForEnd(pending)
      results.push(pending.state)
    }
    expect(results).deep.equals(cases.map(() => 'error'))
    expect(accountB.allKeys.map(info => info.id)).deep.equals(before)
  })

  const invalidShares: Array<{ name: string; ids: string[]; types: string[] }> =
    [
      { name: 'short id', ids: ['AAAA'], types: ['wallet:fakecoin'] },
      { name: 'unreadable id', ids: ['?'], types: ['wallet:fakecoin'] },
      {
        name: 'two types',
        ids: ['', ''],
        types: ['wallet:fakecoin', 'wallet:unsafecoin']
      }
    ]
  for (const { name, ids, types } of invalidShares) {
    it(`validates the wallets of a share: ${name}`, async function () {
      const { accountA, accountB, contextB, internals } = await makeShareWorld()
      const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
      const keys = await accountA.getRawPrivateKey(wallet.id)
      const before = accountB.allKeys.map(info => info.id)

      const pending = await accountB.requestWalletShare()
      const request = await internals.fetchLobbyRequest(pending.id)
      await internals.sendLobbyReply(pending.id, request, {
        version: 1,
        wallets: types.map((type, i) => ({
          id: ids[i] === '' ? wallet.id : ids[i],
          type,
          keys,
          mode: 'spend'
        }))
      })
      await waitForEnd(pending)
      expect(pending.state).equals('error')

      await accountB.logout()
      const again = await contextB.loginWithPIN('share-receiver', '4321')
      expect(again.allKeys.map(info => info.id)).deep.equals(before)
    })
  }

  it('validates the wallets of a share: another key', async function () {
    const { accountA, accountB, contextB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const other = await accountA.createCurrencyWallet('wallet:fakecoin')
    const keys = await accountA.getRawPrivateKey(other.id)

    const first = await accountB.requestWalletShare()
    const done = waitForShare(first)
    await accountA.approveWalletShare(first.id, [
      { walletId: wallet.id, mode: 'viewOnly' }
    ])
    await done

    const pending = await accountB.requestWalletShare()
    const request = await internals.fetchLobbyRequest(pending.id)
    await internals.sendLobbyReply(pending.id, request, {
      version: 1,
      wallets: [{ id: wallet.id, type: wallet.type, keys, mode: 'spend' }]
    })
    await waitForEnd(pending)
    expect(pending.state).equals('error')

    await accountB.logout()
    const again = await contextB.loginWithPIN('share-receiver', '4321')
    const walletB = await again.waitForCurrencyWallet(wallet.id)
    expect(walletB.canSign).equals(false)
  })

  it('validates the storage keys of a share', async function () {
    const { accountA, accountB, internals } =
      await makeShareWorld('Password123!')
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const keys = await accountA.getRawPrivateKey(wallet.id)
    const before = accountB.allKeys.map(info => info.id)

    const cases = [
      { ...keys, syncKey: undefined, dataKey: undefined },
      { ...keys, syncKey: '?' },
      { ...keys, syncKey: 'AAAA' },
      { ...keys, dataKey: '?' },
      { ...keys, dataKey: 'AAAA' }
    ]
    const results = await Promise.all(
      cases.map(async keys => {
        const pending = await accountB.requestWalletShare()
        const request = await internals.fetchLobbyRequest(pending.id)
        await internals.sendLobbyReply(pending.id, request, {
          version: 1,
          wallets: [{ id: wallet.id, type: wallet.type, keys, mode: 'spend' }]
        })
        await waitForEnd(pending)
        return pending.state
      })
    )
    expect(results).deep.equals(cases.map(() => 'error'))
    expect(accountB.allKeys.map(info => info.id)).deep.equals(before)

    // A good share of the same wallet still arrives:
    const pending = await accountB.requestWalletShare()
    await accountA.approveWalletShare(pending.id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await waitForShare(pending)
    const walletB = await accountB.waitForCurrencyWallet(wallet.id)
    expect(walletB.canSign).equals(true)
  })

  for (const place of ['one device', 'two logins', 'two devices']) {
    it(`saves shares one after another on ${place}`, async function () {
      const { world, accountA, accountB, contextB, internals } =
        await makeShareWorld('Password123!')
      const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
      const other = await accountA.createCurrencyWallet('wallet:fakecoin')
      const accountB2 =
        place === 'one device'
          ? accountB
          : place === 'two logins'
          ? await contextB.loginWithPIN('share-receiver', '4321')
          : await (
              await world.makeEdgeContext({
                ...contextOptions,
                cleanDevice: true
              })
            ).loginWithPassword('share-receiver', 'Password123!')

      const shares = [
        await accountB.requestWalletShare(),
        await accountB2.requestWalletShare()
      ]
      const send = async (i: number, walletId: string): Promise<void> => {
        const request = await internals.fetchLobbyRequest(shares[i].id)
        const keys = await accountA.getRawPrivateKey(walletId)
        await internals.sendLobbyReply(shares[i].id, request, {
          version: 1,
          wallets: [{ id: wallet.id, type: wallet.type, keys, mode: 'spend' }]
        })
      }
      // On one device, both replies arrive before either one is saved.
      // On two, the second device finds the first share when it syncs:
      fakeWorldTestConfig.onFetch = async (method, uri) => {
        if (uri.endsWith('/v2/login/keys')) await snooze(1500)
      }
      const first = send(0, wallet.id)
      if (place === 'two devices') {
        await first
        await waitForEnd(shares[0])
      }
      await Promise.all([first, send(1, other.id)])
      await Promise.all(shares.map(waitForEnd))

      // The share that comes second does not fit the first one:
      expect(shares.map(share => share.state)).to.have.members([
        'done',
        'error'
      ])

      const contextC = await world.makeEdgeContext({
        ...contextOptions,
        cleanDevice: true
      })
      const again = await contextC.loginWithPassword(
        'share-receiver',
        'Password123!'
      )
      expect(await again.getRawPrivateKey(wallet.id)).deep.equals(
        await accountB.getRawPrivateKey(wallet.id)
      )
    })
  }

  it('accepts a wallet type that no plugin knows', async function () {
    const { accountA, accountB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const keys = await accountA.getRawPrivateKey(wallet.id)
    const pending = await accountB.requestWalletShare()
    const done = waitForShare(pending)
    const request = await internals.fetchLobbyRequest(pending.id)
    await internals.sendLobbyReply(pending.id, request, {
      version: 1,
      wallets: [{ id: wallet.id, type: 'wallet:unknown', keys, mode: 'spend' }]
    })
    await done
    const info = accountB.allKeys.find(info => info.id === wallet.id)
    expect(info?.type).equals('wallet:unknown')
  })

  it('shares wallets only', async function () {
    const { accountA } = await makeShareWorld()
    const repos = accountA.allKeys.filter(info =>
      info.type.startsWith('account')
    )
    expect(repos.length).greaterThan(0)
    for (const { id: walletId } of repos) {
      for (const mode of ['viewOnly', 'spend'] as const) {
        await expectRejection(
          accountA.offerWalletShare([{ walletId, mode }]),
          `Error: Invalid wallet id ${walletId}`
        )
      }
    }
  })

  it('refuses shares it cannot make', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const viewOnly = [{ walletId: wallet.id, mode: 'viewOnly' as const }]
    const spend = [{ walletId: wallet.id, mode: 'spend' as const }]

    const pending = await accountB.requestWalletShare()
    const { id } = pending
    await expectRejection(
      accountA.approveWalletShare('missing', viewOnly),
      missingLobby
    )
    await expectRejection(
      accountA.approveWalletShare(id, [{ walletId: 'wrong', mode: 'spend' }]),
      'Error: Invalid wallet id wrong'
    )
    await expectRejection(
      accountA.approveWalletShare(id, []),
      'Error: Must share at least one wallet'
    )
    expect(wallet.sharingState?.sharedWith ?? []).deep.equals([])

    // A view-only wallet can be passed on, but never with spending:
    const done = waitForShare(pending)
    await accountA.approveWalletShare(id, viewOnly)
    await done
    const walletB = await accountB.waitForCurrencyWallet(wallet.id)
    const refusal = `Error: Cannot share wallet ${wallet.id} in spend mode: this account only has view-only keys`
    const pendingA = await accountA.requestWalletShare()
    await expectRejection(
      accountB.approveWalletShare(pendingA.id, spend),
      refusal
    )
    await expectRejection(accountB.offerWalletShare(spend), refusal)
    expect(walletB.sharingState?.sharedWith).deep.equals([])

    const doneA = waitForShare(pendingA)
    await accountB.approveWalletShare(pendingA.id, viewOnly)
    await doneA
    expect(wallet.canSign).equals(true)
  })

  it('rejects an accept whose offer is gone', async function () {
    const { accountB } = await makeShareWorld()
    await expectRejection(accountB.acceptWalletShare('missing'), missingLobby)
  })

  it('keeps wallets, modes, names and history after a new login', async function () {
    const { accountA, accountB, contextA, contextB } = await makeShareWorld()
    const viewed = await accountA.createCurrencyWallet('wallet:fakecoin', {
      name: 'Rent'
    })
    const spent = await accountA.createCurrencyWallet('wallet:fakecoin', {
      name: 'Groceries'
    })
    await Promise.all([viewed.sync(), spent.sync()])

    const pending = await accountB.requestWalletShare({ displayName: 'Bob' })
    const done = waitForShare(pending)
    await accountA.approveWalletShare(
      pending.id,
      [
        { walletId: viewed.id, mode: 'viewOnly' },
        { walletId: spent.id, mode: 'spend' }
      ],
      { displayName: 'Alice', counterpartyName: 'Bob' }
    )
    await done

    const read = async (account: EdgeAccount): Promise<unknown[]> => {
      const wallets = await Promise.all(
        [viewed.id, spent.id].map(id => account.waitForCurrencyWallet(id))
      )
      await waitUntil(() => wallets.every(wallet => wallet.name != null))
      return wallets.map(({ canSign, name, sharingState }) => ({
        canSign,
        name,
        sharingState
      }))
    }
    const beforeA = await read(accountA)
    const beforeB = await read(accountB)

    await Promise.all([accountA.logout(), accountB.logout()])
    const [againA, againB] = await Promise.all([
      contextA.loginWithPIN(fakeUser.username, fakeUser.pin),
      contextB.loginWithPIN('share-receiver', '4321')
    ])
    expect(await read(againA)).deep.equals(beforeA)
    expect(await read(againB)).deep.equals(beforeB)
    expect(beforeB).deep.equals([
      {
        canSign: false,
        name: 'Rent',
        sharingState: {
          sharedWith: [],
          sharedFrom: [
            {
              name: 'Alice',
              shareType: 'viewOnly',
              sharingDate:
                againB.currencyWallets[viewed.id].sharingState?.sharedFrom[0]
                  .sharingDate
            }
          ]
        }
      },
      {
        canSign: true,
        name: 'Groceries',
        sharingState: {
          sharedWith: [],
          sharedFrom: [
            {
              name: 'Alice',
              shareType: 'spend',
              sharingDate:
                againB.currencyWallets[spent.id].sharingState?.sharedFrom[0]
                  .sharingDate
            }
          ]
        }
      }
    ])
  })
})

describe('wallet share saving', function () {
  this.timeout(60000)

  beforeEach(function () {
    accountCacheSaverConfig.throttleMs = 50
  })

  afterEach(function () {
    accountCacheSaverConfig.throttleMs = 5000
    fakeWorldTestConfig.onFetch = undefined
    fakeWorldTestConfig.onFetched = undefined
    fakeWorldTestConfig.writeGate = undefined
    fakePluginTestConfig.builtinTokensGate = undefined
    fakePluginTestConfig.derivePublicKeyGate = undefined
    fakePluginTestConfig.onBroadcast = undefined
  })

  const isKeySave = (method: string, uri: string): boolean =>
    method === 'POST' && uri.endsWith('/v2/login/keys')

  it('refuses a cancel while the keys are being saved', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()

    const { gate, release } = makeGate()
    let saving = false
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (!isKeySave(method, uri)) return
      saving = true
      await gate
    }
    await accountA.approveWalletShare(pending.id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await waitUntil(() => saving)
    const done = waitForShare(pending)
    await expectRejection(pending.cancelRequest(), closedShare)
    expect(pending.state).equals('started')

    release()
    await done
    expect(pending.receivedWalletIds).deep.equals([wallet.id])
  })

  it('stops for a cancel before the keys are saved', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()

    // Hold the sync that comes before saving:
    const { gate, release } = makeGate()
    let held = false
    let saves = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (isKeySave(method, uri)) ++saves
      if (!uri.endsWith('/v2/login')) return
      held = true
      await gate
    }
    await accountA.approveWalletShare(pending.id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await waitUntil(() => held)
    await pending.cancelRequest()
    release()
    await snooze(200)

    expect(pending.state).equals('closed')
    expect(saves).equals(0)
    expect(accountB.allKeys.map(info => info.id)).not.includes(wallet.id)
  })

  it('refuses to cancel an offer whose keys are being sent', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const offer = await accountA.offerWalletShare([
      { walletId: wallet.id, mode: 'spend' }
    ])
    const offerId = offer.id

    const { gate, release } = makeGate()
    let sending = false
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method !== 'POST' || !uri.includes('/v2/lobby/')) return
      if (uri.endsWith(offerId)) return
      sending = true
      await gate
    }
    const accept = await accountB.acceptWalletShare(offerId)
    await waitUntil(() => sending)
    const ends = Promise.all([waitForShare(offer), waitForShare(accept)])
    await expectRejection(offer.cancelRequest(), closedShare)
    release()
    await ends
    expect(wallet.sharingState?.sharedWith.length).equals(1)
  })

  it('refuses a second answer to an offer', async function () {
    const { accountA, accountB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const offer = await accountA.offerWalletShare([
      { walletId: wallet.id, mode: 'viewOnly' }
    ])
    const { id } = offer
    await sendBadReply(internals, id, 'malformed')
    await expectRejection(accountB.acceptWalletShare(id), closedShare)
    await waitForEnd(offer)
  })

  for (const kind of badReplyKinds) {
    it(`ends an accepted share on a reply that is ${kind}`, async function () {
      const { accountB, internals } = await makeShareWorld()
      const keyCount = accountB.allKeys.length
      const lobby = await internals.makeLobby({}, 10)
      const accept = await accountB.acceptWalletShare(lobby.lobbyId)
      await sendBadReply(internals, accept.id, kind)
      await waitForEnd(accept)
      expect(accept.state).equals('error')
      expect(accountB.allKeys.length).equals(keyCount)
      lobby.close()
    })
  }

  it('reports a failed poll of an accepted share', async function () {
    const { accountB, internals } = await makeShareWorld()
    const lobby = await internals.makeLobby({}, 10)
    const accept = await accountB.acceptWalletShare(lobby.lobbyId)
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (uri.endsWith(accept.id)) throw new Error('No signal')
    }
    await waitUntil(() => accept.error != null)
    expect(accept.state).equals('pending')
    fakeWorldTestConfig.onFetch = undefined
    await accept.cancelRequest()
    lobby.close()
  })

  it('tries again when the network fails', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const done = waitForShare(pending)

    // The network comes back before the next try:
    walletShareConfig.saveGapMs = normalShareConfig.saveGapMs

    // One failed try asks every server once:
    let failing = true
    let failures = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (!failing || !isKeySave(method, uri)) return
      ++failures
      setTimeout(() => {
        failing = false
      }, 500)
      throw new Error('No signal')
    }
    await accountA.approveWalletShare(pending.id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await done
    expect(failures).greaterThan(0)
    expect(pending.receivedWalletIds).deep.equals([wallet.id])
  })

  it('accepts a save whose answer was lost', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    let saves = 0
    fakeWorldTestConfig.onFetched = async (method, uri) => {
      if (!isKeySave(method, uri)) return
      ++saves
      throw new Error('No signal')
    }
    await shareWallet(accountA, accountB, wallet.id, 'spend')
    expect(saves).greaterThan(0)
    const walletB = await accountB.waitForCurrencyWallet(wallet.id)
    expect(walletB.canSign).equals(true)
  })

  it('accepts a reply whose answer was lost', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    fakeWorldTestConfig.onFetched = async (method, uri) => {
      if (method === 'POST' && uri.includes('/v2/lobby/')) {
        throw new Error('No signal')
      }
    }
    await shareWallet(accountA, accountB, wallet.id, 'spend')
    expect(wallet.sharingState?.sharedWith.length).equals(1)
  })

  it('stops waiting to read a reply back', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const { id } = pending
    const { gate, release } = makeGate()
    let posted = false
    fakeWorldTestConfig.onFetched = async (method, uri) => {
      if (!uri.endsWith(id)) return
      if (method === 'POST') posted = true
      else if (posted) await gate
    }
    lobbyConfig.readBackLimitMs = 300
    await accountA
      .approveWalletShare(id, [{ walletId: wallet.id, mode: 'spend' }])
      .finally(() => {
        lobbyConfig.readBackLimitMs = 10000
      })
    expect(posted).equals(true)
    const done = waitForShare(pending)
    release()
    await done
  })

  it('ends open shares at logout', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const request = await accountB.requestWalletShare()
    const offer = await accountA.offerWalletShare([
      { walletId: wallet.id, mode: 'spend' }
    ])
    await Promise.all([accountA.logout(), accountB.logout()])
    await Promise.all([waitForEnd(request), waitForEnd(offer)])
    for (const share of [request, offer]) {
      expect(share.state).equals('error')
      expect(String(share.error)).equals(loggedOut)
    }
  })

  it('reports a logout during a share', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const { id } = pending

    // Log the receiver out while its login syncs:
    let out = false
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (out || !uri.endsWith('/v2/login')) return
      out = true
      await accountB.logout()
    }
    await accountA.approveWalletShare(id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await waitForEnd(pending)
    expect(out).equals(true)
    expect(String(pending.error)).equals(loggedOut)
  })

  it('sends nothing once the sharer has logged out', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const { id } = pending

    // Hold the first look at the request, whoever takes it:
    const { gate, release } = makeGate()
    let posts = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (!uri.endsWith(id)) return
      if (method === 'POST') ++posts
      await gate
    }
    const offer = await accountA.offerWalletShare([
      { walletId: wallet.id, mode: 'spend' }
    ])
    const approval = accountA
      .approveWalletShare(id, [{ walletId: wallet.id, mode: 'spend' }])
      .then(
        () => 'sent',
        (error: unknown) => String(error)
      )
    await snooze(500)
    await accountA.logout()
    release()
    await Promise.race([approval, waitForEnd(offer).then(() => snooze(500))])
    expect(posts).equals(0)
  })

  it('keeps a wallet created while a share is saved', async function () {
    const { accountA, accountB, contextB } =
      await makeShareWorld('Password123!')
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const done = waitForShare(pending)

    const { gate, release } = makeGate()
    let saves = 0
    fakeWorldTestConfig.onFetched = async (method, uri) => {
      if (isKeySave(method, uri) && ++saves === 1) await gate
    }
    await accountA.approveWalletShare(pending.id, [
      { walletId: wallet.id, mode: 'spend' }
    ])
    await waitUntil(() => saves > 0)
    await accountB.createCurrencyWallet('wallet:fakecoin').then(async own => {
      release()
      await done
      const ids = accountB.allKeys.map(info => info.id)
      expect(ids).includes(own.id)
      expect(ids).includes(wallet.id)

      // The copy on disk has both too:
      fakeWorldTestConfig.onFetch = async (method, uri) => {
        if (uri.includes('/v2/')) throw new Error('No signal')
      }
      await accountB.logout()
      const again = await contextB.loginWithPassword(
        'share-receiver',
        'Password123!'
      )
      expect(again.allKeys.map(info => info.id)).to.include.members([
        own.id,
        wallet.id
      ])
    })
  })

  it('records shares made at the same time', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const requests = [
      await accountB.requestWalletShare(),
      await accountB.requestWalletShare()
    ]
    const names = ['Bob', 'x'.repeat(100)]
    await Promise.all(
      requests.map((request, i) =>
        accountA.approveWalletShare(
          request.id,
          [{ walletId: wallet.id, mode: 'viewOnly' }],
          { counterpartyName: names[i] }
        )
      )
    )
    const records = wallet.sharingState?.sharedWith ?? []
    expect(records.map(record => record.name)).to.have.members([
      'Bob',
      'x'.repeat(64)
    ])
    await Promise.all(requests.map(waitForEnd))
  })

  it('checks a view-only share against the wallet it has', async function () {
    const { accountA, accountB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const { id, type } = wallet
    const { dataKey, syncKey } = await accountA.getRawPrivateKey(id)
    const publicKeys = { fakeAddress: 'FakePublicAddress' }
    const send = async (keys: object): Promise<string> => {
      const pending = await accountB.requestWalletShare()
      await sendWallets(internals, pending.id, [
        { id, type, keys, mode: 'viewOnly' }
      ])
      return (await waitForEnd(pending)).state
    }

    // The optional fields need their proper types:
    const keys = { dataKey, syncKey, publicKeys }
    expect(await send({ ...keys, format: 7 })).equals('error')
    expect(await send({ ...keys, imported: 'yes' })).equals('error')
    expect(await send({ ...keys, publicKeys: {} })).equals('error')
    expect(await send({ ...keys, format: 'bip49' })).equals('done')
    expect(await accountB.getRawPrivateKey(id)).deep.equals({
      ...keys,
      format: 'bip49'
    })

    // A repeat is fine, but not one for another wallet:
    expect(await send(keys)).equals('done')
    const other = { fakeAddress: 'OtherAddress' }
    expect(await send({ ...keys, publicKeys: other })).equals('error')
    expect(await send({ ...keys, dataKey: syncKey })).equals('error')
  })

  it('sends the format of a wallet in a view-only share', async function () {
    const { world, accountA, accountB, internals } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:fakecoin')
    const { dataKey, syncKey } = await accountA.getRawPrivateKey(id)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { bitcoin: true },
      cleanDevice: true
    })
    const sharer = await context.createAccount({
      username: 'format-sharer',
      pin: '4321'
    })
    const details = { format: 'bip49', coinType: 2 }
    const keys = { dataKey, syncKey, bitcoinKey: 'AAAA', ...details }
    const pending = await sharer.requestWalletShare()
    await sendWallets(internals, pending.id, [
      { id, type: 'wallet:bitcoin', keys, mode: 'spend' }
    ])
    await waitForShare(pending)

    await shareWallet(sharer, accountB, id, 'viewOnly')
    expect(await accountB.getRawPrivateKey(id)).deep.equals({
      dataKey,
      syncKey,
      publicKeys: { fakeAddress: 'FakePublicAddress' },
      ...details
    })
  })

  it('uses derived public keys once a wallet can sign', async function () {
    const { accountA, accountB, contextB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const { id, type } = wallet
    const { dataKey, syncKey } = await accountA.getRawPrivateKey(id)

    const pending = await accountB.requestWalletShare()
    const publicKeys = { fakeAddress: 'OldAddress' }
    await sendWallets(internals, pending.id, [
      { id, type, keys: { dataKey, syncKey, publicKeys }, mode: 'viewOnly' }
    ])
    await waitForShare(pending)
    const viewOnly = await accountB.waitForCurrencyWallet(id)
    expect((await accountB.getRawPublicKey(id)).fakeAddress).equals(
      'OldAddress'
    )

    // The wallet starts over, since its public keys are different:
    await shareWallet(accountA, accountB, id, 'spend')
    await waitUntil(() => {
      const walletB = accountB.currencyWallets[id]
      return walletB != null && walletB !== viewOnly
    })
    const expected = { fakeAddress: 'FakePublicAddress' }
    expect(await accountB.getRawPublicKey(id)).deep.equals(expected)
    await accountB.waitForCurrencyWallet(id)

    await accountB.logout()
    const again = await contextB.loginWithPIN('share-receiver', '4321')
    const walletB = await again.waitForCurrencyWallet(id)
    expect(walletB.canSign).equals(true)
    expect(await again.getRawPublicKey(id)).deep.equals(expected)
  })

  it('uses derived public keys when the caches are older', async function () {
    const { accountA, accountB, contextB, internals } = await makeShareWorld()
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const { id, type } = wallet
    const { dataKey, syncKey } = await accountA.getRawPrivateKey(id)
    const pending = await accountB.requestWalletShare()
    const publicKeys = { fakeAddress: 'OldAddress' }
    await sendWallets(internals, pending.id, [
      { id, type, keys: { dataKey, syncKey, publicKeys }, mode: 'viewOnly' }
    ])
    await waitForShare(pending)
    await accountB.waitForCurrencyWallet(id)
    await snooze(500)

    // Log out before the caches see the upgrade:
    accountCacheSaverConfig.throttleMs = 60000
    await shareWallet(accountA, accountB, id, 'spend')
    await accountB.logout()

    // The next login must not show the cached address meanwhile:
    const { gate, release } = makeGate()
    fakePluginTestConfig.derivePublicKeyGate = gate
    const after = await contextB.loginWithPIN('share-receiver', '4321')
    await snooze(500)
    expect(after.currencyWallets[id]).equals(undefined)
    release()
    const walletB = await after.waitForCurrencyWallet(id)
    expect(walletB.canSign).equals(true)
    expect(walletB.publicWalletInfo.keys.fakeAddress).equals(
      'FakePublicAddress'
    )
  })

  it('records the name on the link if the sharer sends none', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:fakecoin')
    const offer = await accountA.offerWalletShare([
      { walletId: id, mode: 'viewOnly' }
    ])
    const accept = await accountB.acceptWalletShare(offer.id, {
      counterpartyName: 'Alice'
    })
    await Promise.all([waitForShare(offer), waitForShare(accept)])
    const walletB = await accountB.waitForCurrencyWallet(id)
    expect(walletB.sharingState?.sharedFrom[0].name).equals('Alice')
  })

  it('returns a share that ends before the handshake answer', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:fakecoin')
    const offer = await accountA.offerWalletShare([
      { walletId: id, mode: 'viewOnly' }
    ])
    const offerId = offer.id
    fakeWorldTestConfig.onFetched = async (method, uri) => {
      if (method !== 'POST' || !uri.endsWith(offerId)) return
      await waitUntil(() => accountB.currencyWallets[id] != null)
      await snooze(200)
      throw new Error('No signal')
    }
    const accept = await accountB.acceptWalletShare(offerId)
    expect(accept).not.equals(null)
    await waitForShare(accept)
    expect(accept.receivedWalletIds).deep.equals([id])
  })

  it('ends its own lobby when the handshake fails', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:fakecoin')
    const offer = await accountA.offerWalletShare([
      { walletId: id, mode: 'viewOnly' }
    ])
    const offerId = offer.id
    let others = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method !== 'POST' || !uri.includes('/v2/lobby/')) return
      if (uri.endsWith(offerId)) throw new Error('No signal')
      ++others
    }
    await expectRejection(accountB.acceptWalletShare(offerId))
    await waitUntil(() => others > 0)
    await offer.cancelRequest()
  })

  it('finishes a share whose history cannot be written', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:fakecoin')
    const pending = await accountB.requestWalletShare()
    const pendingId = pending.id
    const broken = Promise.reject(new Error('Disk full'))
    broken.catch(() => {})
    fakeWorldTestConfig.onFetched = async (method, uri) => {
      if (method === 'POST' && uri.endsWith(pendingId)) {
        fakeWorldTestConfig.writeGate = broken
      }
    }
    await accountA.approveWalletShare(pendingId, [
      { walletId: id, mode: 'viewOnly' }
    ])
    fakeWorldTestConfig.writeGate = undefined
    const wallet = await accountA.waitForCurrencyWallet(id)
    expect(wallet.sharingState?.sharedWith ?? []).deep.equals([])
    await waitForEnd(pending)
  })

  it("waits for the account's own files before saving", async function () {
    const { accountA, accountB, contextB } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:fakecoin')
    const own = await accountB.createCurrencyWallet('wallet:fakecoin')
    await accountB.waitForCurrencyWallet(own.id)
    await snooze(accountCacheSaverConfig.throttleMs + 500)
    await accountB.logout()

    // This login comes from the cache, before the files load:
    const { gate, release } = makeGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const again = await contextB.loginWithPIN('share-receiver', '4321')
    const pending = await again.requestWalletShare()
    let saves = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (isKeySave(method, uri)) ++saves
    }
    await accountA.approveWalletShare(pending.id, [
      { walletId: id, mode: 'viewOnly' }
    ])
    await waitUntil(() => pending.state === 'started')
    await snooze(500)
    expect(saves).equals(0)
    const done = waitForShare(pending)
    release()
    await done
    expect(saves).equals(1)
  })

  it('keeps the wallet object if the public keys stay the same', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:fakecoin')
    await shareWallet(accountA, accountB, id, 'viewOnly')
    const walletB = await accountB.waitForCurrencyWallet(id)
    await shareWallet(accountA, accountB, id, 'spend')
    await waitUntil(() => walletB.canSign)
    await snooze(200)
    expect(accountB.currencyWallets[id]).equals(walletB)
  })

  it('splits a view-only wallet unless that needs a signature', async function () {
    const { world } = await makeShareWorld()
    const plugins = {
      bitcoin: true,
      ecashbitcoin: true,
      fakecoin: true,
      tulipcoin: true
    }
    const context = await world.makeEdgeContext({ ...contextOptions, plugins })
    const receiving = await world.makeEdgeContext({
      ...contextOptions,
      plugins,
      cleanDevice: true
    })
    const from = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const to = await receiving.createAccount({
      username: 'split-receiver',
      pin: '4321'
    })
    const coin = await from.createCurrencyWallet('wallet:fakecoin')
    const bitcoin = await from.createCurrencyWallet('wallet:bitcoin')
    await shareWallet(from, to, coin.id, 'viewOnly')
    await shareWallet(from, to, bitcoin.id, 'viewOnly')
    const coinB = await to.waitForCurrencyWallet(coin.id)
    const bitcoinB = await to.waitForCurrencyWallet(bitcoin.id)

    expect(await from.listSplittableWalletTypes(bitcoin.id)).deep.equals([
      'wallet:ecashbitcoin'
    ])
    expect(await to.listSplittableWalletTypes(bitcoin.id)).deep.equals([])
    const before = to.allKeys.length
    const results = await bitcoinB
      .split([{ walletType: 'wallet:ecashbitcoin' }])
      .then(
        () => 'split',
        (error: unknown) => String(error)
      )
    expect(results).includes('ReadOnlyWalletError')
    expect(to.allKeys.length).equals(before)

    expect(await to.listSplittableWalletTypes(coin.id)).deep.equals([
      'wallet:tulipcoin'
    ])
    const [split] = await coinB.split([{ walletType: 'wallet:tulipcoin' }])
    expect(split.ok).equals(true)
    if (split.ok) expect(split.result.canSign).equals(false)

    // The wallet object splits with the keys it has now:
    await shareWallet(from, to, bitcoin.id, 'spend')
    await waitUntil(() => to.currencyWallets[bitcoin.id]?.canSign)
    const [ecash] = await to.currencyWallets[bitcoin.id].split([
      { walletType: 'wallet:ecashbitcoin' }
    ])
    expect(ecash.ok).equals(true)
    if (ecash.ok) {
      expect(ecash.result.canSign).equals(true)
      const keys = await to.getRawPrivateKey(ecash.result.id)
      expect(keys.publicKeys).equals(undefined)
    }
  })

  it('refuses every way to sign with a view-only wallet', async function () {
    const { accountA, accountB } = await makeShareWorld()
    const { id } = await accountA.createCurrencyWallet('wallet:signcoin')
    await shareWallet(accountA, accountB, id, 'viewOnly')
    const wallet = await accountB.waitForCurrencyWallet(id)
    const spendInfo = {
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere', nativeAmount: '0' }]
    }
    const unsigned = await accountA
      .waitForCurrencyWallet(id)
      .then(wallet => wallet.makeSpend(spendInfo))
    let broadcasts = 0
    fakePluginTestConfig.onBroadcast = () => {
      ++broadcasts
    }

    const refusal =
      'ReadOnlyWalletError: Cannot spend or sign with a view-only wallet'
    await expectRejection(wallet.makeSpend(spendInfo), refusal)
    await expectRejection(wallet.broadcastTx(unsigned), refusal)
    await expectRejection(wallet.signMessage('hello'), refusal)
    expect(broadcasts).equals(0)
    expect(await wallet.otherMethods.testKeys()).equals('undefined')

    // The same object works once it can sign:
    await shareWallet(accountA, accountB, id, 'spend')
    await waitUntil(() => wallet.canSign)
    await wallet.makeSpend(spendInfo)
    await wallet.broadcastTx(unsigned)
    expect(broadcasts).equals(1)
    expect(await wallet.signMessage('hello')).equals(
      'FakePrivateKey signed hello'
    )
    expect(await wallet.otherMethods.testKeys()).equals('FakePrivateKey')
  })

  it('reports keys by account, and sorts a new wallet last', async function () {
    const { world, accountA } = await makeShareWorld()
    const context = await world.makeEdgeContext(contextOptions)
    const from = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const to = await context.createAccount({
      username: 'same-device',
      pin: '1'
    })
    const { id } = await from.createCurrencyWallet('wallet:fakecoin')
    const own = await to.createCurrencyWallet('wallet:fakecoin')
    await to.changeWalletStates({ [own.id]: { sortIndex: 0 } })
    await shareWallet(from, to, id, 'viewOnly')

    const find = (account: EdgeAccount): EdgeAccount['allKeys'][number] => {
      const info = account.allKeys.find(info => info.id === id)
      if (info == null) throw new Error('Missing wallet')
      return info
    }
    expect(find(from).viewOnly).equals(false)
    expect(find(from).sharing?.sharedWith.length).equals(1)
    expect(find(to).viewOnly).equals(true)
    expect(find(to).sharing?.sharedFrom.length).equals(1)
    expect(find(to).sortIndex).greaterThan(0)
    for (const { type, viewOnly } of to.allKeys) {
      if (type.startsWith('account')) expect(viewOnly).equals(undefined)
    }

    // The wallet follows the strongest keys on the device:
    const wallet = await to.waitForCurrencyWallet(id)
    expect(wallet.canSign).equals(true)
    await accountA.logout()
  })

  it('logs in with two stored keys that disagree', async function () {
    const { world, accountA, accountB, internals } =
      await makeShareWorld('Password123!')
    const wallet = await accountA.createCurrencyWallet('wallet:fakecoin')
    const other = await accountA.createCurrencyWallet('wallet:fakecoin')
    const makeDevice = async (): Promise<EdgeAccount> => {
      const context = await world.makeEdgeContext({
        ...contextOptions,
        cleanDevice: true
      })
      return await context.loginWithPassword('share-receiver', 'Password123!')
    }
    const accounts = [accountB, await makeDevice()]
    const shares = await Promise.all(
      accounts.map(account => account.requestWalletShare())
    )

    // Neither device has seen what the other is saving:
    const { gate, release } = makeGate()
    let saves = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (!isKeySave(method, uri)) return
      if (++saves === 2) release()
      await gate
    }
    await Promise.all(
      [wallet.id, other.id].map(async (walletId, i) => {
        const keys = await accountA.getRawPrivateKey(walletId)
        await sendWallets(internals, shares[i].id, [
          { id: wallet.id, type: wallet.type, keys, mode: 'spend' }
        ])
      })
    )
    await Promise.all(shares.map(waitForEnd))
    expect(saves).equals(2)
    fakeWorldTestConfig.onFetch = undefined

    // Every later login agrees on one of them:
    const again = [await makeDevice(), await makeDevice()]
    const keys = await Promise.all(
      again.map(account => account.getRawPrivateKey(wallet.id))
    )
    expect(keys[0]).deep.equals(keys[1])
  })
})
