import elliptic from 'elliptic'
import { Events, makeEvents, OnEvents } from 'yavent'

import {
  asLobbyPayload,
  wasEdgeLobbyReply,
  wasEdgeLobbyRequest
} from '../../types/server-cleaners'
import {
  EdgeLobbyReply,
  EdgeLobbyRequest,
  LobbyPayload
} from '../../types/server-types'
import {
  asMaybeUsernameError,
  EdgeIo,
  WalletShareError
} from '../../types/types'
import { decryptText, encrypt } from '../../util/crypto/crypto'
import { hmacSha256, sha256 } from '../../util/crypto/hashes'
import { verifyData } from '../../util/crypto/verify'
import { base58, utf8 } from '../../util/encoding'
import { makePeriodicTask } from '../../util/periodic-task'
import { timeout } from '../../util/promise'
import { snooze } from '../../util/snooze'
import { ApiInput } from '../root-pixie'
import { loginFetch } from './login-fetch'

const EC = elliptic.ec
const secp256k1 = new EC('secp256k1')

type KeyPair = elliptic.ec.KeyPair

// How many times to read a lobby back after replying to it, and how far apart:
const READ_BACK_TRIES = 3

// A lobby that keeps failing gets polled less often, down to this fraction:
const MAX_POLL_SLOWDOWN = 10

/** Mutable, so tests do not have to wait as long as a person would. */
export const lobbyConfig = {
  // How long to wait between looking for replies:
  pollPeriodMs: 1000,

  // How long to wait before trying to read a lobby back again:
  readBackGapMs: 1000,

  // How long to keep trying to read a lobby back, all tries together:
  readBackLimitMs: 10000
}

interface LobbyEvents {
  // A reply arrived that we cannot decrypt or parse.
  // The same problem also goes out as an `error`, right after this.
  badReply: unknown
  error: unknown
  reply: unknown
}

// Use this to subscribe to lobby events:
export interface LobbyInstance {
  readonly close: () => void
  readonly on: OnEvents<LobbyEvents>

  /**
   * Stops listening, and answers our own request. The server still takes
   * replies after that, so this only ends the lobby for senders that use
   * `sendFirstLobbyReply`, which refuse one that has any reply at all.
   * Nobody reads what the answer says.
   * Only the first call sends anything; later ones share its result.
   */
  readonly shut: () => Promise<void>

  readonly replies: unknown[]
  readonly lobbyId: string
}

/**
 * Derives a shared secret from the given secret key and public key.
 */
function deriveSharedKey(keypair: KeyPair, pubkey: Uint8Array): Uint8Array {
  const secretX = keypair
    .derive(secp256k1.keyFromPublic(pubkey).getPublic())
    .toArray('be')

  // From NIST.SP.800-56Ar2 section 5.8.1:
  return hmacSha256(
    Uint8Array.from([0, 0, 0, 1, ...secretX]),
    utf8.parse('dataKey')
  )
}

/**
 * Decrypts a lobby reply using the request's secret key.
 */
export function decryptLobbyReply(
  keypair: KeyPair,
  lobbyReply: EdgeLobbyReply
): unknown {
  const { publicKey } = lobbyReply
  const sharedKey = deriveSharedKey(keypair, publicKey)
  return JSON.parse(decryptText(lobbyReply.box, sharedKey))
}

/**
 * Encrypts a lobby reply JSON replyData, and returns a reply
 * suitable for sending to the server.
 */
export function encryptLobbyReply(
  io: EdgeIo,
  publicKey: Uint8Array,
  replyData: unknown
): EdgeLobbyReply {
  const keypair = secp256k1.genKeyPair({ entropy: io.random(32) })
  const sharedKey = deriveSharedKey(keypair, publicKey)
  return {
    publicKey: Uint8Array.from(keypair.getPublic().encodeCompressed()),
    box: encrypt(io, utf8.parse(JSON.stringify(replyData)), sharedKey)
  }
}

/**
 * Creates a new lobby on the auth server holding the given request.
 * @return A lobby watcher object that will check for incoming replies.
 */
export async function makeLobby(
  ai: ApiInput,
  lobbyRequest: Partial<EdgeLobbyRequest>,
  period: number = lobbyConfig.pollPeriodMs
): Promise<LobbyInstance> {
  const { io } = ai.props
  const { timeout = 10 * 60 } = lobbyRequest

  // Create the keys:
  const keypair = secp256k1.genKeyPair({ entropy: io.random(32) })
  const publicKey = Uint8Array.from(keypair.getPublic().encodeCompressed())
  const lobbyId = base58.stringify(sha256(sha256(publicKey)).slice(0, 10))

  const fullRequest: EdgeLobbyRequest = { ...lobbyRequest, publicKey, timeout }
  await loginFetch(ai, 'PUT', `/v2/lobby/${lobbyId}`, {
    data: wasEdgeLobbyRequest(fullRequest)
  })

  // Create the task:
  const [on, emit]: Events<LobbyEvents> = makeEvents()
  const replies: unknown[] = []
  let failures = 0
  const pollLobby = async (): Promise<void> => {
    // The app is in the background, so wait until it comes back:
    if (ai.props.state.paused) return

    const clean = asLobbyPayload(
      await loginFetch(ai, 'GET', '/v2/lobby/' + lobbyId)
    )

    // Process any new replies that have arrived on the server:
    while (replies.length < clean.replies.length) {
      const newReply = clean.replies[replies.length]
      let fixedReply: unknown
      try {
        fixedReply = decryptLobbyReply(keypair, newReply)
      } catch (error: unknown) {
        emit('badReply', error)
        throw error
      }
      emit('reply', fixedReply)
      replies.push(fixedReply)
    }
    failures = 0
    task.setDelay(period)
  }
  const task = makePeriodicTask(pollLobby, period, {
    onError(error) {
      task.setDelay(period * Math.min(2 ** failures, MAX_POLL_SLOWDOWN))
      ++failures
      emit('error', error)
    }
  })
  task.start({ wait: false })

  let shutPromise: Promise<void> | undefined
  const shut = (): Promise<void> => {
    task.stop()
    if (shutPromise == null) {
      shutPromise = sendLobbyReply(ai, lobbyId, fullRequest, { closed: true })
    }
    return shutPromise
  }

  // Create the return object:
  return {
    close: () => task.stop(),
    lobbyId,
    on,
    replies,
    shut
  }
}

/**
 * Fetches a lobby from the auth server, and checks its public key.
 */
async function fetchLobby(
  ai: ApiInput,
  lobbyId: string
): Promise<LobbyPayload> {
  const clean = asLobbyPayload(
    await loginFetch(ai, 'GET', '/v2/lobby/' + lobbyId)
  )

  // Verify the public key:
  const { publicKey } = clean.request
  const checksum = sha256(sha256(publicKey))
  const idBytes = base58.parse(lobbyId)
  if (!verifyData(idBytes, checksum.subarray(0, idBytes.length))) {
    throw new Error('Lobby ECDH integrity error')
  }

  return clean
}

/**
 * Fetches a lobby request from the auth server.
 * @return A promise of the lobby request JSON.
 */
export async function fetchLobbyRequest(
  ai: ApiInput,
  lobbyId: string
): Promise<EdgeLobbyRequest> {
  const { request } = await fetchLobby(ai, lobbyId)
  return request
}

/**
 * Fetches a lobby that a wallet share link names.
 * Throws a `WalletShareError` if the server does not have it.
 */
export async function fetchShareLobby(
  ai: ApiInput,
  lobbyId: string
): Promise<LobbyPayload> {
  return await fetchLobby(ai, lobbyId).catch((error: unknown) => {
    // The server has one status code for every kind of missing thing:
    if (asMaybeUsernameError(error) == null) throw error
    throw new WalletShareError('notFound')
  })
}

/**
 * Encrypts and sends a reply to a lobby request.
 */
export async function sendLobbyReply(
  ai: ApiInput,
  lobbyId: string,
  lobbyRequest: EdgeLobbyRequest,
  replyData: unknown
): Promise<void> {
  const { io } = ai.props
  const { publicKey } = lobbyRequest
  await postLobbyReply(ai, lobbyId, encryptLobbyReply(io, publicKey, replyData))
}

async function postLobbyReply(
  ai: ApiInput,
  lobbyId: string,
  reply: EdgeLobbyReply
): Promise<void> {
  await loginFetch(ai, 'POST', '/v2/lobby/' + lobbyId, {
    data: wasEdgeLobbyReply(reply)
  })
}

/**
 * Encrypts and sends a reply to a lobby that takes only one.
 * Throws if the lobby already has a reply, or if another reply beats ours.
 * @param onSend Runs right before the reply goes out, and can throw to stop it.
 */
export async function sendFirstLobbyReply(
  ai: ApiInput,
  lobbyId: string,
  replyData: unknown,
  onSend: () => void = () => {}
): Promise<void> {
  const { io } = ai.props

  const { replies, request } = await fetchShareLobby(ai, lobbyId)
  if (replies.length > 0) throw new WalletShareError('closed')

  const reply = encryptLobbyReply(io, request.publicKey, replyData)
  onSend()
  let failure: { error: unknown } | undefined
  try {
    await postLobbyReply(ai, lobbyId, reply)
  } catch (error: unknown) {
    // The reply may still have arrived, if only the server's answer got lost:
    failure = { error }
  }

  // The server keeps every reply, in order, so see whose came first:
  const first = await readFirstReply(ai, lobbyId)
  if (first != null && !verifyData(first.publicKey, reply.publicKey)) {
    throw new WalletShareError('closed')
  }
  if (first == null && failure != null) throw failure.error
}

/**
 * Reads the first reply in a lobby we have just replied to, if any.
 * If the lobby stays unreadable, returns undefined instead of failing:
 * our reply is already there, so the other side may well have it.
 */
async function readFirstReply(
  ai: ApiInput,
  lobbyId: string
): Promise<EdgeLobbyReply | undefined> {
  const deadline = Date.now() + lobbyConfig.readBackLimitMs
  for (let i = 0; i < READ_BACK_TRIES && Date.now() < deadline; ++i) {
    if (i > 0) await snooze(lobbyConfig.readBackGapMs)
    try {
      const { replies } = await timeout(
        fetchLobby(ai, lobbyId),
        deadline - Date.now()
      )
      return replies[0]
    } catch (error: unknown) {
      ai.props.log.warn('Could not read the lobby back:', error)
    }
  }
}
