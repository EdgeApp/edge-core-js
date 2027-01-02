import { expect } from 'chai'
import elliptic from 'elliptic'
import { afterEach, describe, it } from 'mocha'

import { getInternalStuff } from '../../../src/core/context/internal-api'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import {
  decryptLobbyReply,
  encryptLobbyReply
} from '../../../src/core/login/lobby'
import { makeFakeEdgeWorld, makeFakeIo } from '../../../src/index'
import { wasEdgeLobbyReply } from '../../../src/types/server-cleaners'
import { snooze } from '../../../src/util/snooze'
import { expectRejection } from '../../expect-rejection'

const quiet = { onLog() {} }

const EC = elliptic.ec
const secp256k1 = new EC('secp256k1')
const contextOptions = { apiKey: '', appId: '' }

describe('edge login lobby', function () {
  afterEach(function () {
    fakeWorldTestConfig.onFetch = undefined
    fakeWorldTestConfig.onFetched = undefined
  })

  it('round-trip data', function () {
    const io = makeFakeIo()
    const keypair = secp256k1.genKeyPair({ entropy: io.random(32) })
    const pubkey = keypair.getPublic().encodeCompressed()
    const testReply = { testReply: 'This is a test' }

    const decrypted = decryptLobbyReply(
      keypair,
      encryptLobbyReply(io, Uint8Array.from(pubkey), testReply)
    )
    expect(decrypted).deep.equals(testReply)
  })

  it('lobby ping-pong', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context1 = await world.makeEdgeContext(contextOptions)
    const context2 = await world.makeEdgeContext(contextOptions)
    const i1 = getInternalStuff(context1)
    const i2 = getInternalStuff(context2)
    const testRequest = { loginRequest: { appId: 'some.test.app' } }
    const testReply = { testReply: 'This is a reply' }

    // Use 10 ms polling to really speed up the test:
    const lobby = await i1.makeLobby(testRequest, 10)
    const out: Promise<void> = new Promise((resolve, reject) => {
      lobby.on('error', reject)
      lobby.watch('replies', (replies: unknown[]) => {
        if (replies.length === 0) return
        expect(replies[0]).deep.equals(testReply)
        resolve(undefined)
      })
    })

    try {
      const request = await i2.fetchLobbyRequest(lobby.lobbyId)
      expect(request).to.deep.include(testRequest)
      await i2.sendLobbyReply(lobby.lobbyId, request, testReply)
      await out
    } finally {
      lobby.close()
    }
  })

  it('shuts once, whatever the result', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(contextOptions)
    const internals = getInternalStuff(context)

    let posts = 0
    fakeWorldTestConfig.onFetch = async method => {
      if (method === 'POST') ++posts
    }
    const lobby = await internals.makeLobby({}, 10)
    await Promise.all([lobby.shut(), lobby.shut()])
    await lobby.shut()
    expect(posts).equals(1)
    lobby.close()

    // A failure is shared too, instead of being tried again:
    const broken = await internals.makeLobby({}, 10)
    let failures = 0
    fakeWorldTestConfig.onFetch = async method => {
      if (method !== 'POST') return
      ++failures
      throw new Error('No signal')
    }
    await expectRejection(broken.shut())
    const failuresOnce = failures
    await expectRejection(broken.shut())
    expect(failures).equals(failuresOnce)
    broken.close()
  })

  it('waits while the context is paused', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(contextOptions)
    const lobby = await getInternalStuff(context).makeLobby({}, 10)
    await context.changePaused(true)
    await snooze(50)
    let polls = 0
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (method === 'GET' && uri.endsWith(lobby.lobbyId)) ++polls
    }
    await snooze(200)
    expect(polls).equals(0)
    await context.changePaused(false)
    await snooze(200)
    expect(polls).greaterThan(0)
    lobby.close()
  })

  it('polls less often while polls fail', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(contextOptions)
    const lobby = await getInternalStuff(context).makeLobby({}, 20)
    const errors: number[] = []
    lobby.on('error', () => {
      errors.push(Date.now())
    })
    fakeWorldTestConfig.onFetch = async (method, uri) => {
      if (uri.endsWith(lobby.lobbyId)) throw new Error('No signal')
    }
    await snooze(1200)
    lobby.close()

    // The gaps grow to 200 ms, where a steady 20 ms would give about 60:
    expect(errors.length).greaterThan(3)
    expect(errors.length).lessThan(15)
  })

  it('reports an unreadable reply as an error', async function () {
    const world = await makeFakeEdgeWorld([], quiet)
    const context = await world.makeEdgeContext(contextOptions)
    const internals = getInternalStuff(context)
    const lobby = await internals.makeLobby({}, 10)
    const error = new Promise<unknown>(resolve => {
      lobby.on('error', resolve)
    })

    // Encrypt to a key the lobby does not have:
    const io = makeFakeIo()
    const wrongKey = secp256k1.genKeyPair({ entropy: io.random(32) })
    const reply = encryptLobbyReply(
      io,
      Uint8Array.from(wrongKey.getPublic().encodeCompressed()),
      {}
    )
    await internals.authRequest('POST', `/v2/lobby/${lobby.lobbyId}`, {
      data: wasEdgeLobbyReply(reply)
    })
    expect(await error).not.equals(undefined)
    expect(lobby.replies).deep.equals([])
    lobby.close()
  })
})
