import {
  asArray,
  asBoolean,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  Cleaner,
  uncleaner
} from 'cleaners'
import { base64 } from 'rfc4648'
import { bridgifyObject, close, update, watchMethod } from 'yaob'

import {
  asMaybeNetworkError,
  asMaybeWalletShareNoAnswerError,
  EdgePendingWalletShare,
  EdgeWalletInfo,
  EdgeWalletShareDetails,
  EdgeWalletShareMode,
  EdgeWalletShareOptions,
  EdgeWalletShareRecord,
  EdgeWalletShareSpec,
  EdgeWalletSharingState,
  EdgeWalletStates,
  EdgeWalletTypeKind,
  JsonObject,
  WalletShareError,
  WalletShareNoAnswerError
} from '../../types/types'
import { getMaxEncryptedSize } from '../../util/crypto/crypto'
import { base58, utf8 } from '../../util/encoding'
import { timeout } from '../../util/promise'
import { snooze } from '../../util/snooze'
import { makeTaskQueue } from '../../util/task-queue'
import {
  changeWalletStates,
  waitForWalletStates
} from '../account/account-files'
import { AccountState } from '../account/account-reducer'
import {
  getSharedPublicKeys,
  walletCanSign
} from '../currency/wallet/currency-wallet-api'
import { getPublicWalletInfo } from '../currency/wallet/currency-wallet-pixie'
import {
  findCurrencyPluginId,
  getCurrencyTools
} from '../plugins/plugins-selectors'
import { ApiInput } from '../root-pixie'
import { makeLocalDisklet } from '../storage/repo'
import {
  checkWalletType,
  classifyWalletType,
  fixWalletInfo,
  makeWalletShareKeysKit,
  mergeKeyInfos
} from './keys'
import {
  fetchShareLobby,
  LobbyInstance,
  makeLobby,
  sendFirstLobbyReply,
  sendLobbyReply
} from './lobby'
import { applyKit, decryptChildKey, syncLogin } from './login'
import { asEdgeWalletInfo, wasEdgeWalletInfo } from './login-types'
import { asEdgeStorageKeys } from './storage-keys'

export const REQUEST_WALLETS_URI_PREFIX =
  'https://deep.edge.app/request-wallets/'
export const SHARE_WALLETS_URI_PREFIX = 'https://deep.edge.app/share-wallets/'

/**
 * Builds the link to show as a QR code.
 *
 * The identity rides in the link rather than the lobby request, because the
 * login server keeps only `publicKey`, `timeout` and `loginRequest.appId` and
 * discards everything else. Putting it here also keeps the name off the
 * server entirely: it travels in the QR, to the one person looking at it.
 *
 * @param hasDetails True if whoever scans a request link must ask its lobby
 * for the details, using a handshake, instead of sending wallets there.
 */
export function makeWalletShareUri(
  direction: 'request' | 'offer',
  lobbyId: string,
  displayName?: string,
  hasDetails: boolean = false
): string {
  const prefix =
    direction === 'request'
      ? REQUEST_WALLETS_URI_PREFIX
      : SHARE_WALLETS_URI_PREFIX
  const params: string[] = []
  if (displayName != null && displayName !== '') {
    params.push(`name=${encodeURIComponent(displayName)}`)
  }
  if (hasDetails) params.push('details=1')
  const suffix = params.length > 0 ? `?${params.join('&')}` : ''
  return `${prefix}${lobbyId}${suffix}`
}

/** A wallet-share link, taken apart. */
interface ParsedWalletShareUri {
  /**
   * Which side created the link, and therefore what the scanner must do:
   * `request` wants wallets and is answered with `approveWalletShare`,
   * `offer` is handing them out and is answered with `acceptWalletShare`.
   */
  direction: 'request' | 'offer'
  lobbyId: string
  /** The link creator's chosen identity, if they gave one we can read. */
  displayName?: string
  /**
   * True if the request is for one type of wallet. Use
   * `fetchWalletShareDetails` to find out which, and where to send them.
   */
  hasDetails: boolean
}

/**
 * Takes a wallet-share link apart. Accepts the `https://deep.edge.app` form
 * and the `edge://` scheme, with or without parameters.
 */
export function parseWalletShareUri(uri: string): ParsedWalletShareUri {
  const match =
    /^(?:https:\/\/deep\.edge\.app\/|edge:\/\/)(request-wallets|share-wallets)\/([^/?#]+)(\?[^#]*)?/.exec(
      uri.trim()
    )
  if (match == null) {
    throw new SyntaxError(`Not a wallet share link: ${uri}`)
  }
  const [, path, lobbyId, query = ''] = match

  let displayName: string | undefined
  const nameMatch = /[?&]name=([^&]*)/.exec(query)
  if (nameMatch != null) {
    try {
      displayName = decodeURIComponent(nameMatch[1].replace(/\+/g, ' '))
    } catch (error: unknown) {
      // The link works without a name, so ignore a broken one.
    }
    if (displayName === '') displayName = undefined
  }

  const direction = path === 'request-wallets' ? 'request' : 'offer'
  return {
    direction,
    lobbyId,
    displayName,
    hasDetails: direction === 'request' && /[?&]details=1(&|$)/.test(query)
  }
}

/** A lobby ID becomes part of a server path, so it has to be base58. */
const asLobbyId: Cleaner<string> = raw => {
  const clean = asString(raw)
  if (base58.parse(clean).length === 0) {
    throw new TypeError('Expected a lobby ID')
  }
  return clean
}

const asShareMode: Cleaner<EdgeWalletShareMode> = asValue('viewOnly', 'spend')

/** A shared wallet's key material plus the mode it was shared in. */
export type WalletShareEntry = ReturnType<typeof asWalletShareEntry>
export const asWalletShareEntry = asObject({
  ...asEdgeWalletInfo.shape,
  mode: asShareMode
})

export type WalletSharePayload = ReturnType<typeof asWalletSharePayload>
export const asWalletSharePayload = asObject({
  version: asValue(1),
  /** The sharer's chosen identity, shown to the receiver. */
  senderName: asOptional(asString),
  wallets: asArray(asWalletShareEntry)
})

export type WalletShareHandshake = ReturnType<typeof asWalletShareHandshake>
export const asWalletShareHandshake = asObject({
  version: asValue(1),
  lobbyId: asLobbyId,
  /** The receiver's chosen identity, shown to the sharer. */
  displayName: asOptional(asString),
  /** Asks for wallets of this type only. */
  walletType: asOptional(asString)
})

const wasWalletSharePayload = uncleaner(asWalletSharePayload)
const wasWalletShareHandshake = uncleaner(asWalletShareHandshake)

// The login server only takes a lobby reply if its ciphertext and 16-byte IV
// add up to less than this, once decoded from base64 and hex:
const MAX_REPLY_SIZE = 65536
const IV_SIZE = 16

// How many devices can ask for the details of one request:
const MAX_HANDSHAKES = 10

// The longest name to keep, in characters:
const MAX_NAME_LENGTH = 64

// How many times to try saving a share we have received:
const SAVE_TRIES = 3

/** Mutable, so tests do not have to wait as long as a person would. */
export const walletShareConfig = {
  // How long to wait for the details of a request:
  detailsTimeoutMs: 15000,

  // How long to wait before trying to save a share again:
  saveGapMs: 1000
}

/** The types of the optional fields in a view-only wallet. */
const asViewOnlyDetails = asObject({
  imported: asOptional(asBoolean),
  format: asOptional(asString),
  coinType: asOptional(asNumber)
})

/** True if the keys can open a wallet's sync repo. */
function hasStorageKeys(keys: JsonObject): boolean {
  const storageKeys = asMaybe(asEdgeStorageKeys)(keys)
  return (
    storageKeys != null &&
    storageKeys.dataKey.length === 32 &&
    storageKeys.syncKey.length === 20
  )
}

type WritablePendingWalletShare = {
  -readonly [P in keyof EdgePendingWalletShare]: EdgePendingWalletShare[P]
}

function makePendingShare(
  lobbyId: string,
  uri: string,
  cancelRequest: () => Promise<void>,
  counterpartyName?: string
): WritablePendingWalletShare {
  return {
    id: lobbyId,
    uri,
    cancelRequest,
    watch: watchMethod,
    state: 'pending',
    receivedWalletIds: undefined,
    sharedWallets: undefined,
    counterpartyName: trimName(counterpartyName),
    error: undefined
  }
}

/**
 * Shortens the name another party gave us to what we are willing to store.
 */
function trimName(name: string): string
function trimName(name: string | undefined): string | undefined
function trimName(name: string | undefined): string | undefined {
  if (name == null) return
  return Array.from(name).slice(0, MAX_NAME_LENGTH).join('')
}

/**
 * Finds an account, or throws an error that says it is gone.
 * Logging out can happen during any `await`.
 */
function getAccountState(ai: ApiInput, accountId: string): AccountState {
  const accountState = ai.props.state.accounts[accountId]
  if (accountState == null) throw new Error('The account was logged out')
  return accountState
}

/**
 * Logging out breaks whatever is still running in all sorts of ways,
 * so this finds the error to report instead.
 */
function fixShareError(
  ai: ApiInput,
  accountId: string,
  error: unknown
): unknown {
  return ai.props.state.accounts[accountId] == null
    ? new Error('The account was logged out')
    : error
}

/**
 * Creates a lobby for a share, unless the account logs out first.
 */
async function makeShareLobby(
  ai: ApiInput,
  accountId: string,
  opts: EdgeWalletShareOptions
): Promise<LobbyInstance> {
  const lobby = await makeLobby(ai, { timeout: opts.timeout }).catch(
    (error: unknown) => {
      throw fixShareError(ai, accountId, error)
    }
  )
  try {
    getAccountState(ai, accountId)
  } catch (error: unknown) {
    lobby.close()
    throw error
  }
  return lobby
}

/** Decides between a cancel and the keys that are about to move. */
interface ShareGuard {
  readonly cancelled: boolean

  /** Cancels the share, or throws if `commit` came first. */
  readonly cancel: () => void

  /** Throws if the share is cancelled, or if its account has logged out. */
  readonly check: () => void

  /** Runs `check` right before the keys move. It is too late to cancel then. */
  readonly commit: () => void
}

function makeShareGuard(ai: ApiInput, accountId: string): ShareGuard {
  let committed = false
  const out = {
    cancelled: false,
    cancel() {
      if (committed) throw new WalletShareError('closed')
      out.cancelled = true
    },
    check() {
      getAccountState(ai, accountId)
      if (out.cancelled) throw new WalletShareError('closed')
    },
    commit() {
      out.check()
      committed = true
    }
  }
  return out
}

// Work that starts from an account's stored data, one at a time:
const attachQueue = makeTaskQueue()
const recordQueue = makeTaskQueue()

/**
 * Identifies the login a share writes to,
 * which several sessions in the same context can have open.
 */
function getQueueKey(ai: ApiInput, accountId: string): string {
  return base64.stringify(getAccountState(ai, accountId).rootLoginId)
}

/**
 * Appends share records to the wallets' sharing history in the account repo.
 *
 * A repeat of a share we already recorded - same name, same capability -
 * adds nothing, so re-scanning a QR does not pad the audit trail. The name is
 * all we know about a party, so two parties with one name count as the same.
 *
 * The keys have already moved by the time this runs,
 * so it logs any problem instead of failing the share.
 */
async function recordShares(
  ai: ApiInput,
  accountId: string,
  side: 'sharedWith' | 'sharedFrom',
  specs: EdgeWalletShareSpec[],
  name: string
): Promise<void> {
  try {
    // The history might still be loading:
    await waitForWalletStates(ai, accountId)
    await recordQueue(
      ai.props.io,
      getQueueKey(ai, accountId),
      async () =>
        await recordSharesInner(ai, accountId, side, specs, trimName(name))
    )
  } catch (error: unknown) {
    ai.props.log.warn(
      'Could not record a wallet share:',
      fixShareError(ai, accountId, error)
    )
  }
}

async function recordSharesInner(
  ai: ApiInput,
  accountId: string,
  side: 'sharedWith' | 'sharedFrom',
  specs: EdgeWalletShareSpec[],
  name: string
): Promise<void> {
  const { walletStates } = getAccountState(ai, accountId)
  const sharingDate = new Date().toISOString()

  const newStates: EdgeWalletStates = {}
  for (const { walletId, mode } of specs) {
    const old: EdgeWalletSharingState = walletStates[walletId]?.sharing ?? {
      sharedWith: [],
      sharedFrom: []
    }
    const records = old[side]
    if (
      records.some(record => record.name === name && record.shareType === mode)
    ) {
      continue
    }
    const record: EdgeWalletShareRecord = {
      name,
      shareType: mode,
      sharingDate
    }
    newStates[walletId] = {
      sharing: {
        sharedWith: [...old.sharedWith],
        sharedFrom: [...old.sharedFrom],
        [side]: [...records, record]
      }
    }
  }

  if (Object.keys(newStates).length === 0) return
  await changeWalletStates(ai, accountId, newStates)
}

/**
 * Builds the keys object to send for one wallet in the chosen mode.
 */
async function buildSharedWalletInfo(
  ai: ApiInput,
  accountId: string,
  walletId: string,
  mode: EdgeWalletShareMode
): Promise<WalletShareEntry> {
  const info = getAccountState(ai, accountId).allWalletInfosFull.find(
    key => key.id === walletId
  )
  if (info == null) throw new Error(`Invalid wallet id ${walletId}`)

  const kind = classifyWalletType(ai.props.state.plugins.currency, info.type)
  if (kind === 'reserved' || kind === 'malformed') {
    throw new Error(`Invalid wallet id ${walletId}`)
  }

  if (kind === 'storage') {
    if (mode === 'viewOnly') {
      throw new Error(
        `Cannot share wallet ${walletId} in viewOnly mode: it is a storage wallet`
      )
    }
    if (!hasStorageKeys(info.keys)) {
      throw new Error(`Wallet ${walletId} is missing sync storage keys`)
    }
    return { id: info.id, type: info.type, keys: { ...info.keys }, mode }
  }

  const pluginId = findCurrencyPluginId(
    ai.props.state.plugins.currency,
    info.type
  )
  const plugin = ai.props.state.plugins.currency[pluginId]
  if (mode === 'viewOnly' && plugin.currencyInfo.unsafeSyncNetwork === true) {
    throw new Error(
      `Cannot share wallet ${walletId} (${pluginId}) in viewOnly mode: this currency requires a private key to sync`
    )
  }

  if (!hasStorageKeys(info.keys)) {
    throw new Error(`Wallet ${walletId} is missing sync storage keys`)
  }

  if (mode === 'spend') {
    if (!walletCanSign(info.keys)) {
      throw new Error(
        `Cannot share wallet ${walletId} in spend mode: this account only has view-only keys`
      )
    }
    return { ...removePublicKeys(info), mode }
  }

  // viewOnly: storage keys + already-derived public keys.
  const { syncKey, dataKey, imported } = info.keys
  const cachedInfo = ai.props.state.currency.wallets[walletId]?.publicWalletInfo
  const tools = await getCurrencyTools(ai, pluginId)
  const disklet = makeLocalDisklet(ai.props.io, walletId)
  const publicInfo = await getPublicWalletInfo(
    info,
    disklet,
    tools,
    cachedInfo ?? undefined
  )
  if (Object.keys(publicInfo.keys).length === 0) {
    throw new Error(
      `Wallet ${walletId} has no public keys available for viewOnly sharing`
    )
  }

  const keys: JsonObject = {
    syncKey,
    dataKey,
    publicKeys: publicInfo.keys
  }
  if (imported === true) keys.imported = true
  // Preserve UTXO metadata so fixWalletInfo does not invent bip32 defaults.
  if (typeof info.keys.format === 'string') keys.format = info.keys.format
  if (typeof info.keys.coinType === 'number') keys.coinType = info.keys.coinType

  return { id: info.id, type: info.type, keys, mode }
}

async function buildSharePayload(
  ai: ApiInput,
  accountId: string,
  specs: EdgeWalletShareSpec[],
  displayName?: string
): Promise<WalletSharePayload> {
  if (specs.length === 0) {
    throw new Error('Must share at least one wallet')
  }
  const wallets: WalletShareEntry[] = []
  for (const { walletId, mode } of specs) {
    wallets.push(await buildSharedWalletInfo(ai, accountId, walletId, mode))
  }
  const payload: WalletSharePayload = {
    version: 1,
    senderName: displayName,
    wallets
  }

  // Check the size before any link exists or any key leaves the device:
  const text = JSON.stringify(wasWalletSharePayload(payload))
  const replySize = getMaxEncryptedSize(utf8.parse(text).length) + IV_SIZE
  if (replySize >= MAX_REPLY_SIZE) {
    throw new WalletShareError('tooLarge')
  }
  return payload
}

/**
 * Saves the shares an account receives one after another,
 * so each one is compared with the wallets the others have added.
 * The sharer has no reason to send the wallets again,
 * so this also tries again if the network fails.
 */
async function attachSharedWallets(
  ai: ApiInput,
  accountId: string,
  payload: WalletSharePayload,
  guard: ShareGuard,
  walletType?: string
): Promise<string[]> {
  // Legacy wallets only show up once the account's files load:
  await waitForWalletStates(ai, accountId)

  for (let i = 1; ; ++i) {
    try {
      return await attachQueue(
        ai.props.io,
        getQueueKey(ai, accountId),
        async () =>
          await attachWalletsInner(ai, accountId, payload, guard, walletType)
      )
    } catch (error: unknown) {
      if (i >= SAVE_TRIES || asMaybeNetworkError(error) == null) throw error
      ai.props.log.warn('Could not save a wallet share yet:', error)
    }
    await snooze(walletShareConfig.saveGapMs)
  }
}

/**
 * Attaches received wallet keyBoxes to the account login tree.
 * Does not create sync repos — shared syncKeys already exist server-side.
 * @param walletType If present, refuses wallets of any other type.
 */
async function attachWalletsInner(
  ai: ApiInput,
  accountId: string,
  payload: WalletSharePayload,
  guard: ShareGuard,
  walletType?: string
): Promise<string[]> {
  if (payload.wallets.length === 0) {
    throw new Error('Wallet share payload contained no wallets')
  }

  // The round-trip through the wallet-info cleaner drops `mode`, which is
  // transport metadata and must never reach the key store.
  const shared = payload.wallets.map((entry): ReceivedWallet => {
    const info = fixWalletInfo(asEdgeWalletInfo(wasEdgeWalletInfo(entry)))
    const kind = classifyWalletType(ai.props.state.plugins.currency, info.type)
    return {
      // Storage wallets arrive whole:
      info:
        entry.mode === 'spend' && kind !== 'storage'
          ? removePublicKeys(info)
          : info,
      kind,
      mode: entry.mode
    }
  })

  for (const { info, kind, mode } of shared) {
    if (kind === 'reserved' || kind === 'malformed') {
      throw new Error(`Cannot receive ${info.id}: it is not a wallet`)
    }
    if (walletType != null && info.type !== walletType) {
      throw new Error(`Cannot receive ${info.id}: it is not the requested type`)
    }
    if (!hasStorageKeys(info.keys)) {
      throw new Error(`Cannot receive ${info.id}: it has no storage keys`)
    }
    if (kind === 'storage') {
      if (mode !== 'spend') {
        throw new Error(
          `Cannot receive ${info.id}: storage wallets need spend mode`
        )
      }
    } else if (mode === 'viewOnly') {
      if (walletCanSign(info.keys)) {
        throw new Error(
          `Wallet share mode is viewOnly but wallet ${info.id} includes spend keys`
        )
      }
      if (
        !isViewOnlyWalletKeys(info.keys) ||
        asMaybe(asViewOnlyDetails)(info.keys) == null
      ) {
        throw new Error(`Cannot receive ${info.id}: it has no usable keys`)
      }
    } else if (!walletCanSign(info.keys)) {
      throw new Error(
        `Wallet share mode is spend but wallet ${info.id} has no spend keys`
      )
    }
  }

  // Another device may have added wallets that we have not seen yet:
  guard.check()
  await syncLogin(ai, getAccountState(ai, accountId).sessionKey)

  // A repeat share must never cost us capability. Wallets we already hold are
  // only re-applied when the incoming keys can spend and ours cannot.
  const accountState = getAccountState(ai, accountId)
  const existing = accountState.allWalletInfosFull
  const walletInfos = findMissingWallets(existing, shared)

  // Validate the ids and keys together with the ones we have:
  for (const { info } of shared) checkHeldWallet(existing, info)
  mergeKeyInfos([...existing, ...walletInfos])

  // This is the last chance to stop:
  guard.commit()
  if (walletInfos.length > 0) {
    const { login, sessionKey, stashTree } = accountState
    const childKey = decryptChildKey(stashTree, sessionKey, login.loginId)
    try {
      await applyKit(
        ai,
        sessionKey,
        makeWalletShareKeysKit(ai, childKey, walletInfos)
      )
    } catch (error: unknown) {
      // The keys may have arrived, if only the server's answer got lost:
      await syncLogin(ai, sessionKey).catch(() => {})
      const { allWalletInfosFull } = getAccountState(ai, accountId)
      if (findMissingWallets(allWalletInfosFull, shared).length > 0) throw error
    }
  }

  // Bring back wallets we had archived or deleted, as splitting does, since
  // the user just asked for them:
  const restored: EdgeWalletStates = {}
  for (const { info } of shared) {
    const old = existing.find(key => key.id === info.id)
    if (old != null && (old.archived || old.deleted)) {
      restored[info.id] = { archived: false, deleted: false }
    }
  }
  await changeWalletStates(ai, accountId, restored).catch((error: unknown) => {
    // We have the keys already, so this is no reason to fail the share:
    ai.props.log.warn(
      'Could not restore a shared wallet:',
      fixShareError(ai, accountId, error)
    )
  })

  // Report every wallet the sharer sent, including ones we already had, so
  // the caller can show what the exchange covered.
  return shared.map(entry => entry.info.id)
}

/** A wallet from a share we have received. */
interface ReceivedWallet {
  info: EdgeWalletInfo
  kind: EdgeWalletTypeKind
  mode: EdgeWalletShareMode
}

/**
 * Finds the wallets in a share that would add something to the account.
 * A storage wallet has one capability, so one we already hold adds nothing.
 */
function findMissingWallets(
  existing: EdgeWalletInfo[],
  shared: ReceivedWallet[]
): EdgeWalletInfo[] {
  return shared
    .filter(({ info, kind, mode }) => {
      const old = existing.find(key => key.id === info.id)
      if (old == null) return true
      if (kind === 'storage') return false
      return mode === 'spend' && !walletCanSign(old.keys)
    })
    .map(entry => entry.info)
}

/**
 * Throws if the account holds a different wallet under the same id.
 */
function checkHeldWallet(
  existing: EdgeWalletInfo[],
  info: EdgeWalletInfo
): void {
  const old = existing.find(key => key.id === info.id)
  if (old == null) return

  // A wallet that can sign derives its own public keys, so skip those:
  const { dataKey, publicKeys, syncKey } = info.keys
  const keys: JsonObject = { dataKey, syncKey }
  if (!walletCanSign(old.keys) && publicKeys != null) {
    keys.publicKeys = publicKeys
  }
  mergeKeyInfos([old, { id: info.id, type: info.type, keys }])
}

/**
 * A wallet that can sign derives its public keys, so it never needs any.
 */
function removePublicKeys(info: EdgeWalletInfo): EdgeWalletInfo {
  const keys = { ...info.keys }
  delete keys.publicKeys
  return { id: info.id, type: info.type, keys }
}

/**
 * Claims the first lobby reply for a one-shot share flow.
 * Returns false if another reply (or cancel) already claimed the pending share.
 */
function claimPendingShare(out: WritablePendingWalletShare): boolean {
  if (out.state !== 'pending') return false
  out.state = 'started'
  update(out)
  return true
}

/**
 * Receiver shows a QR: creates a lobby and waits for a WalletSharePayload.
 *
 * If the options name a wallet type, the lobby in the QR takes handshakes
 * instead, and answers each one with the type and the ID of a second lobby,
 * which waits for the WalletSharePayload. The type only ever travels encrypted.
 */
export async function requestWalletShare(
  ai: ApiInput,
  accountId: string,
  opts: EdgeWalletShareOptions = {}
): Promise<EdgePendingWalletShare> {
  ai.props.log.breadcrumb('requestWalletShare', {})
  const { displayName, walletType } = opts
  if (walletType != null) {
    checkWalletType(ai.props.state.plugins.currency, walletType)
  }
  const guard = makeShareGuard(ai, accountId)

  async function cancelRequest(): Promise<void> {
    guard.cancel()
    for (const cleanup of cleanups) cleanup()
    out.state = 'closed'
    update(out)
    close(out)
    await Promise.all([lobby.shut(), handshakeLobby?.shut()]).catch(
      (error: unknown) => {
        throw fixShareError(ai, accountId, error)
      }
    )
  }

  function handleSoftError(error: unknown): void {
    // Nobody is left to receive anything, so stop polling:
    if (ai.props.state.accounts[accountId] == null) {
      handleError(error)
      return
    }
    out.error = error
    update(out)
  }

  function handleError(error: unknown): void {
    if (guard.cancelled) return
    for (const cleanup of cleanups) cleanup()
    out.state = 'error'
    out.error = fixShareError(ai, accountId, error)
    update(out)
    close(out)
  }

  function handleBadReply(error: unknown): void {
    if (claimPendingShare(out)) handleError(error)
  }

  async function handleReply(reply: unknown): Promise<void> {
    if (!claimPendingShare(out)) return

    for (const cleanup of cleanups) cleanup()
    const payload = asWalletSharePayload(reply)
    const specs = payload.wallets.map(entry => ({
      walletId: entry.id,
      mode: entry.mode
    }))
    out.sharedWallets = specs
    out.counterpartyName = trimName(payload.senderName)
    out.error = undefined
    update(out)

    const receivedWalletIds = await attachSharedWallets(
      ai,
      accountId,
      payload,
      guard,
      walletType
    )
    await recordShares(
      ai,
      accountId,
      'sharedFrom',
      specs,
      payload.senderName ?? ''
    )
    out.state = 'done'
    out.receivedWalletIds = receivedWalletIds
    out.error = undefined
    update(out)
    close(out)
  }

  // Tells another device what we want, and where to send it:
  async function answerHandshake(
    handshake: WalletShareHandshake
  ): Promise<void> {
    await sendFirstLobbyReply(
      ai,
      handshake.lobbyId,
      wasWalletShareHandshake({
        version: 1,
        lobbyId: lobby.lobbyId,
        displayName,
        walletType
      }),
      guard.check
    )
  }

  let handshakes = 0
  function handleHandshake(reply: unknown): void {
    let handshake: WalletShareHandshake
    try {
      handshake = asWalletShareHandshake(reply)
    } catch (error: unknown) {
      handleBadHandshake(error)
      return
    }
    if (++handshakes >= MAX_HANDSHAKES) {
      for (const cleanup of handshakeCleanups) cleanup()
    }

    // The other device may have given up, which does not affect the rest:
    answerHandshake(handshake).catch((error: unknown) => {
      if (out.state === 'pending') handleSoftError(error)
    })
  }

  function handleBadHandshake(error: unknown): void {
    if (!claimPendingShare(out)) return
    handleError(error)
    // Devices we have already answered must not send their wallets now:
    lobby.shut().catch((error: unknown) => {
      ai.props.log.warn('Could not shut the lobby:', error)
    })
  }

  const lobby = await makeShareLobby(ai, accountId, opts)
  let handshakeLobby: LobbyInstance | undefined
  if (walletType != null) {
    try {
      handshakeLobby = await makeShareLobby(ai, accountId, opts)
    } catch (error: unknown) {
      lobby.close()
      throw error
    }
  }

  const handshakeCleanups =
    handshakeLobby == null
      ? []
      : [
          handshakeLobby.close,
          handshakeLobby.on('badReply', handleBadHandshake),
          handshakeLobby.on('error', handleSoftError),
          handshakeLobby.on('reply', handleHandshake)
        ]
  const cleanups = [
    lobby.close,
    lobby.on('badReply', handleBadReply),
    lobby.on('error', handleSoftError),
    lobby.on('reply', reply => {
      handleReply(reply).catch(handleError)
    }),
    ...handshakeCleanups
  ]

  const { lobbyId } = handshakeLobby ?? lobby
  const out = makePendingShare(
    lobbyId,
    makeWalletShareUri('request', lobbyId, displayName, handshakeLobby != null),
    cancelRequest
  )
  return bridgifyObject(out)
}

/**
 * Sharer shows a QR: creates a lobby, waits for a handshake lobby id,
 * then posts the WalletSharePayload to the receiver's lobby.
 */
export async function offerWalletShare(
  ai: ApiInput,
  accountId: string,
  specs: EdgeWalletShareSpec[],
  opts: EdgeWalletShareOptions = {}
): Promise<EdgePendingWalletShare> {
  ai.props.log.breadcrumb('offerWalletShare', {})
  const guard = makeShareGuard(ai, accountId)

  // Build payload early so viewOnly guards fail before showing a QR.
  const payload = await buildSharePayload(
    ai,
    accountId,
    specs,
    opts.displayName
  ).catch((error: unknown) => {
    throw fixShareError(ai, accountId, error)
  })
  const replyData = wasWalletSharePayload(payload)

  async function cancelRequest(): Promise<void> {
    guard.cancel()
    for (const cleanup of cleanups) cleanup()
    out.state = 'closed'
    update(out)
    close(out)
  }

  function handleSoftError(error: unknown): void {
    // Nobody is left to receive anything, so stop polling:
    if (ai.props.state.accounts[accountId] == null) {
      handleError(error)
      return
    }
    out.error = error
    update(out)
  }

  function handleError(error: unknown): void {
    if (guard.cancelled) return
    for (const cleanup of cleanups) cleanup()
    out.state = 'error'
    out.error = fixShareError(ai, accountId, error)
    update(out)
    close(out)
  }

  function handleBadReply(error: unknown): void {
    if (claimPendingShare(out)) handleError(error)
  }

  async function handleReply(reply: unknown): Promise<void> {
    if (!claimPendingShare(out)) return

    for (const cleanup of cleanups) cleanup()
    const handshake = asWalletShareHandshake(reply)
    out.counterpartyName = trimName(handshake.displayName)
    out.error = undefined
    update(out)

    await sendFirstLobbyReply(ai, handshake.lobbyId, replyData, guard.commit)
    await recordShares(
      ai,
      accountId,
      'sharedWith',
      specs,
      handshake.displayName ?? ''
    )

    out.state = 'done'
    out.sharedWallets = specs
    out.receivedWalletIds = specs.map(spec => spec.walletId)
    out.error = undefined
    update(out)
    close(out)
  }

  const lobby = await makeShareLobby(ai, accountId, opts)
  const cleanups = [
    lobby.close,
    lobby.on('badReply', handleBadReply),
    lobby.on('error', handleSoftError),
    lobby.on('reply', reply => {
      handleReply(reply).catch(handleError)
    })
  ]

  const out = makePendingShare(
    lobby.lobbyId,
    makeWalletShareUri('offer', lobby.lobbyId, opts.displayName),
    cancelRequest
  )
  return bridgifyObject(out)
}

/**
 * Sharer scanned a request-wallets URI that has details: sends a handshake to
 * that lobby, and waits for the one that says which wallets to send, and where.
 */
export async function fetchWalletShareDetails(
  ai: ApiInput,
  accountId: string,
  requestLobbyId: string
): Promise<EdgeWalletShareDetails> {
  ai.props.log.breadcrumb('fetchWalletShareDetails', {})
  const guard = makeShareGuard(ai, accountId)

  // Create our own lobby first so the receiver can reply to it.
  const lobby = await makeShareLobby(ai, accountId, {})
  const reply = new Promise<unknown>((resolve, reject) => {
    lobby.on('badReply', reject)
    lobby.on('reply', resolve)
  })
  // We might fail before we get around to waiting for this:
  reply.catch(() => {})

  try {
    // A request with details takes several handshakes,
    // so unlike a share, ours does not have to be the first:
    const { request } = await fetchShareLobby(ai, requestLobbyId)
    guard.check()
    await sendLobbyReply(
      ai,
      requestLobbyId,
      request,
      wasWalletShareHandshake({
        version: 1,
        lobbyId: lobby.lobbyId,
        displayName: undefined,
        walletType: undefined
      })
    )

    const { lobbyId, walletType } = asWalletShareHandshake(
      await timeout(
        reply,
        walletShareConfig.detailsTimeoutMs,
        new WalletShareNoAnswerError()
      )
    )
    if (walletType == null) {
      throw new Error('The request does not name a wallet type')
    }
    const kind = classifyWalletType(ai.props.state.plugins.currency, walletType)
    return { walletType, kind, lobbyId }
  } catch (error: unknown) {
    // Without a network, we cannot know whether anybody answered,
    // so let that error through instead:
    if (asMaybeWalletShareNoAnswerError(error) != null) {
      await lobby.shut().catch((error: unknown) => {
        throw fixShareError(ai, accountId, error)
      })
    }
    throw fixShareError(ai, accountId, error)
  } finally {
    // This only sends something the first time:
    lobby.shut().catch((error: unknown) => {
      ai.props.log.warn('Could not shut the lobby:', error)
    })
  }
}

/**
 * Sharer scanned a request-wallets URI: posts the payload to that lobby.
 */
export async function approveWalletShare(
  ai: ApiInput,
  accountId: string,
  lobbyId: string,
  specs: EdgeWalletShareSpec[],
  opts: EdgeWalletShareOptions = {}
): Promise<void> {
  ai.props.log.breadcrumb('approveWalletShare', {})

  try {
    const payload = await buildSharePayload(
      ai,
      accountId,
      specs,
      opts.displayName
    )
    await sendFirstLobbyReply(
      ai,
      lobbyId,
      wasWalletSharePayload(payload),
      makeShareGuard(ai, accountId).commit
    )
  } catch (error: unknown) {
    throw fixShareError(ai, accountId, error)
  }
  await recordShares(
    ai,
    accountId,
    'sharedWith',
    specs,
    opts.counterpartyName ?? ''
  )
}

/**
 * Receiver scanned a share-wallets URI: creates a reply lobby, posts a
 * handshake to the offer lobby, and waits for the WalletSharePayload.
 */
export async function acceptWalletShare(
  ai: ApiInput,
  accountId: string,
  offerLobbyId: string,
  opts: EdgeWalletShareOptions = {}
): Promise<EdgePendingWalletShare> {
  ai.props.log.breadcrumb('acceptWalletShare', {})
  const guard = makeShareGuard(ai, accountId)

  // The bridge cannot send a closed object, so the share stays open
  // until the caller has it, however soon it ends:
  let markReturned: () => void = () => {}
  const returned = new Promise<void>(resolve => {
    markReturned = resolve
  })

  // Create our own lobby first so the sharer can reply to it.
  const receiverLobby = await makeShareLobby(ai, accountId, opts)

  async function cancelRequest(): Promise<void> {
    guard.cancel()
    for (const cleanup of cleanups) cleanup()
    out.state = 'closed'
    update(out)
    close(out)
    await receiverLobby.shut().catch((error: unknown) => {
      throw fixShareError(ai, accountId, error)
    })
  }

  function handleSoftError(error: unknown): void {
    // Nobody is left to receive anything, so stop polling:
    if (ai.props.state.accounts[accountId] == null) {
      handleError(error)
      return
    }
    out.error = error
    update(out)
  }

  function handleError(error: unknown): void {
    if (guard.cancelled) return
    for (const cleanup of cleanups) cleanup()
    const shareError = fixShareError(ai, accountId, error)
    returned
      .then(() => {
        if (guard.cancelled) return
        out.state = 'error'
        out.error = shareError
        update(out)
        close(out)
      })
      .catch(() => {})
  }

  function handleBadReply(error: unknown): void {
    if (claimPendingShare(out)) handleError(error)
  }

  async function handleReply(reply: unknown): Promise<void> {
    if (!claimPendingShare(out)) return

    for (const cleanup of cleanups) cleanup()
    const payload = asWalletSharePayload(reply)
    const specs = payload.wallets.map(entry => ({
      walletId: entry.id,
      mode: entry.mode
    }))
    out.sharedWallets = specs
    if (payload.senderName != null) {
      out.counterpartyName = trimName(payload.senderName)
    }
    out.error = undefined
    update(out)

    const receivedWalletIds = await attachSharedWallets(
      ai,
      accountId,
      payload,
      guard
    )
    await recordShares(
      ai,
      accountId,
      'sharedFrom',
      specs,
      out.counterpartyName ?? ''
    )
    await returned
    out.state = 'done'
    out.receivedWalletIds = receivedWalletIds
    out.error = undefined
    update(out)
    close(out)
  }

  const cleanups = [
    receiverLobby.close,
    receiverLobby.on('badReply', handleBadReply),
    receiverLobby.on('error', handleSoftError),
    receiverLobby.on('reply', reply => {
      handleReply(reply).catch(handleError)
    })
  ]

  const out = makePendingShare(
    receiverLobby.lobbyId,
    makeWalletShareUri('request', receiverLobby.lobbyId),
    cancelRequest,
    opts.counterpartyName
  )

  // The reply can arrive as soon as the handshake is out:
  bridgifyObject(out)

  // Handshake: tell the offer lobby where to send the encrypted payload.
  // An offer takes one answer, so this fails if somebody else was first.
  try {
    await sendFirstLobbyReply(
      ai,
      offerLobbyId,
      wasWalletShareHandshake({
        version: 1,
        lobbyId: receiverLobby.lobbyId,
        displayName: opts.displayName,
        walletType: undefined
      }),
      guard.check
    )
  } catch (error: unknown) {
    // If we have an answer, the handshake did arrive, so carry on:
    if (out.state === 'pending') {
      guard.cancel()
      for (const cleanup of cleanups) cleanup()
      receiverLobby.shut().catch(() => {})
      throw fixShareError(ai, accountId, error)
    }
  }

  // Let the return value cross the bridge first:
  setTimeout(markReturned, 0)
  return out
}

/**
 * True when keys look like a view-only share (no private spend material).
 */
export function isViewOnlyWalletKeys(keys: JsonObject): boolean {
  return getSharedPublicKeys(keys) != null
}
