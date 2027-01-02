/**
 * Functions for working with login data in its on-disk format.
 */

import { asBoolean } from 'cleaners'
import { base64 } from 'rfc4648'

import {
  asLoginPayload,
  wasCreateKeysPayload
} from '../../types/server-cleaners'
import { LoginPayload, LoginRequestBody } from '../../types/server-types'
import {
  asMaybeOtpError,
  EdgeAccountOptions,
  OtpError
} from '../../types/types'
import { decrypt, decryptText } from '../../util/crypto/crypto'
import { totp } from '../../util/crypto/hotp'
import { verifyData } from '../../util/crypto/verify'
import { utf8 } from '../../util/encoding'
import { softCat } from '../../util/util'
import { ApiInput } from '../root-pixie'
import { findUsableBoxes } from './keys'
import {
  coversWipChange,
  endKit,
  hasRunningKit,
  isSameMethod,
  keepWipChange,
  loginMethods,
  startKit
} from './login-changes'
import { loginFetch } from './login-fetch'
import { makeSecretKit } from './login-secret'
import {
  findLogin,
  findStashTree,
  getChildStash,
  getEmptyStash,
  getStashById
} from './login-selectors'
import {
  checkOpen,
  LoginStash,
  runLoginChange,
  updateStash
} from './login-stash'
import { LoginKit, LoginTree, SessionKey } from './login-types'
import { getStashOtp } from './otp'
import {
  addKeyBoxes,
  countLeftOutKeys,
  findDueBoxes,
  findStoredChild,
  findUnlistedType,
  getBoxId,
  hasContents,
  mergeCreatedStash,
  mergeKeyBoxes,
  renameStash,
  setChildrenAside,
  setFieldsAside,
  setOtpKeyAside,
  setWipKeysAside,
  UnlistedKeyBox
} from './stored-keys'

/**
 * Returns the login that satisfies the given predicate,
 * or undefined if nothing matches.
 */
export function searchTree<T>(
  node: T,
  predicate: (node: T) => boolean
): T | undefined {
  if (predicate(node)) return node

  const flowHack: any = node
  if (flowHack.children != null) {
    for (const child of flowHack.children) {
      const out = searchTree(child, predicate)
      if (out != null) return out
    }
  }
}

/**
 * Walks a tree, building a new tree.
 * The `predicate` callback returns true when we reach the node to replace,
 * and the `update` callback replaces that node.
 * The `clone` callback updates the `children` on the non-replaced nodes.
 */
function updateTree<Node extends { readonly children?: any[] }, Output>(
  node: Node,
  predicate: (node: Node) => boolean,
  update: (node: Node) => Output,
  clone: (node: Node, children: Output[]) => Output
): Output {
  if (predicate(node)) return update(node)

  const children: Output[] =
    node.children != null
      ? node.children.map(child => updateTree(child, predicate, update, clone))
      : []

  return clone(node, children)
}

/**
 * The versions of a login we have when the server's answer arrives.
 */
interface LoginVersions {
  /** The login we used to authenticate. */
  given?: LoginStash

  /** The stored login when the request started. */
  start?: LoginStash

  /** The stored login now. */
  stored?: LoginStash

  /** True if the device is in duress mode. */
  inDuressMode: boolean
}

function applyLoginPayloadInner(
  versions: LoginVersions,
  loginKey: Uint8Array,
  loginReply: LoginPayload
): { stash: LoginStash; keptNew: boolean } {
  const { given, inDuressMode, start, stored } = versions

  // Things the server marks as unchanged come from here:
  const known = given ?? stored

  const {
    appId,
    created,
    loginId,
    loginAuthBox,
    userId,
    otpKey,
    otpResetDate,
    otpTimeout,
    pendingVouchers,
    parentBox,
    passwordAuthBox,
    passwordAuthSnrp,
    passwordBox,
    passwordKeySnrp,
    pin2TextBox,
    children = [],
    mnemonicBox,
    rootKeyBox,
    syncKeyBox,
    syncToken
  } = loginReply

  // The server's answer describes the login as it was during the request.
  // If anything has been stored since then, we need to keep that:
  const merged = mergeKeyBoxes(
    loginReply.keyBoxes ?? [],
    start,
    stored,
    loginKey
  )
  let { keptNew } = merged

  const out: LoginStash = {
    appId,
    created,
    loginId,
    loginAuthBox,
    userId,
    otpKey: otpKey === true ? known?.otpKey : otpKey,
    otpResetDate,
    otpTimeout,
    pendingVouchers,
    parentBox,
    passwordAuthBox,
    passwordAuthSnrp,
    passwordBox: passwordBox === true ? known?.passwordBox : passwordBox,
    passwordKeySnrp,
    pin2TextBox,
    keyBoxes: merged.keyBoxes,
    leftOutKeys: countLeftOutKeys(loginReply),
    mnemonicBox: mnemonicBox ?? stored?.mnemonicBox,
    rootKeyBox: rootKeyBox ?? stored?.rootKeyBox,
    syncKeyBox: syncKeyBox ?? stored?.syncKeyBox,
    syncToken,
    unlistedKeyBoxes: merged.unlistedKeyBoxes
  }

  // Keys can change, but the old ones stay on disk:
  const asideBoxes = addKeyBoxes(
    setFieldsAside(out, stored),
    merged.coveredBoxes
  )
  if (asideBoxes.length > 0) out.asideBoxes = asideBoxes

  // Preserve client-only data:
  const lastLogin = stored?.lastLogin ?? given?.lastLogin
  if (lastLogin != null) out.lastLogin = lastLogin
  const username = given?.username ?? stored?.username
  if (username != null) out.username = username
  if (known?.userId != null && out.userId == null) out.userId = known.userId
  if (inDuressMode && stored?.fakePinDisabled != null) {
    out.fakePinDisabled = stored.fakePinDisabled
  }

  // Store the pin key unencrypted:
  if (loginReply.pin2KeyBox != null) {
    out.pin2Key = decrypt(loginReply.pin2KeyBox, loginKey)
  }

  // Store the recovery key unencrypted:
  if (loginReply.recovery2KeyBox != null) {
    out.recovery2Key = decrypt(loginReply.recovery2KeyBox, loginKey)
  }

  // Store the username unencrypted:
  if (loginReply.userTextBox != null) {
    out.username = utf8.stringify(decrypt(loginReply.userTextBox, loginKey))
  }

  // Keep login methods that have changed since the request started:
  if (stored != null) {
    for (const method of loginMethods) {
      if (isSameMethod(method, start, stored)) continue
      for (const key of method) Object.assign(out, { [key]: stored[key] })
      keptNew = true
    }
  }

  // The 2FA key can change too:
  out.asideOtpKeys = setOtpKeyAside(out, stored)

  // Sort children oldest to newest:
  children.sort((a, b) => a.created.valueOf() - b.created.valueOf())

  // Recurse into children:
  out.children = children.map(child => {
    // Read the decryption key:
    if (child.parentBox == null) {
      throw new Error('Key integrity violation: No parentBox on child login.')
    }
    const childKey = decrypt(child.parentBox, loginKey)

    const inner = applyLoginPayloadInner(
      {
        given: findChild(given, child.loginId),
        inDuressMode,
        start: findStoredChild(start, child.loginId),
        stored: findStoredChild(stored, child.loginId)
      },
      childKey,
      child
    )
    if (inner.keptNew) keptNew = true
    return inner.stash
  })

  // Check for missing children:
  for (const { loginId } of given?.children ?? []) {
    if (findChild(loginReply, loginId) == null) {
      throw new Error('The server has lost children!')
    }
  }

  // Keep children that have been added since the request started:
  for (const child of stored?.children ?? []) {
    if (
      findChild(loginReply, child.loginId) == null &&
      findStoredChild(start, child.loginId) == null
    ) {
      out.children.push(child)
      keptNew = true
    }
  }

  // Other children we have stored are not in use, but they stay on disk:
  out.asideChildren = setChildrenAside(
    out.children,
    stored?.children,
    stored?.asideChildren
  )

  // If the server's answer is out of date, the next sync needs a new one:
  if (keptNew) out.syncToken = undefined

  return { stash: out, keptNew }
}

function findChild<T extends { loginId: Uint8Array }>(
  parent: { children?: T[] } | undefined,
  loginId: Uint8Array
): T | undefined {
  return parent?.children?.find(child => verifyData(child.loginId, loginId))
}

/**
 * Updates a login stash object with fields from the auth server.
 * TODO: We don't trust the auth server 100%, so be picky about what we copy.
 * @param givenTree The login we used to authenticate.
 * This may be a `wipChange`, an empty login with just the username,
 * or a different account with the same username.
 * @param startTree The stored login when the request started.
 * @param storedTree The stored login now, which receives the changes.
 * @param inDuressMode True to keep the PIN setting of duress mode.
 * The setting ends with duress mode, so other answers drop it.
 */
export function applyLoginPayload(
  givenTree: LoginStash,
  loginKey: Uint8Array,
  loginReply: LoginPayload,
  startTree?: LoginStash,
  storedTree?: LoginStash,
  inDuressMode: boolean = false
): LoginStash {
  const { appId, loginId } = loginReply
  const given = findLogin(givenTree, loginId)

  const { stash } = applyLoginPayloadInner(
    {
      // An empty login or a different account can only tell us about
      // the username. It has no children to compare with the server's answer,
      // so any that the answer leaves out are set aside:
      given: given ?? {
        ...(findLogin(storedTree, loginId) ?? {
          appId,
          loginId,
          pendingVouchers: []
        }),
        children: [],
        username: givenTree.username
      },
      inDuressMode,
      start: findLogin(startTree, loginId),
      stored: findLogin(storedTree, loginId)
    },
    loginKey,
    loginReply
  )

  // Logins above the one in the reply stay the same:
  return updateLogin(
    storedTree ?? (given != null ? givenTree : stash),
    loginId,
    node =>
      node.wipChange != null ? { ...stash, wipChange: node.wipChange } : stash
  )
}

/**
 * Applies the server's answer to the newest stored version of its login.
 * @param opts.lastLogin The login date, unless this is just a sync.
 * @param opts.requestStart What `startLoginRequest` returned for this request.
 */
export async function saveLoginPayload(
  ai: ApiInput,
  opts: {
    givenTree: LoginStash
    lastLogin?: Date
    loginKey: Uint8Array
    loginReply: LoginPayload
    requestStart: LoginRequestStart
  }
): Promise<void> {
  const { givenTree, lastLogin, loginKey, loginReply, requestStart } = opts
  const { loginId } = loginReply
  const rootLoginId = findRootId(ai, requestStart, loginId) ?? loginId

  await updateAnswered(ai, requestStart, rootLoginId, loginId, versions => {
    const { startTree, storedTree } = versions
    const out = applyLoginPayload(
      givenTree,
      loginKey,
      loginReply,
      startTree,
      storedTree,
      ai.props.inDuressMode()
    )
    if (lastLogin != null) out.lastLogin = lastLogin

    // Did a change run at the same time as this request?
    const isChanging =
      requestStart.hasRunningKit(rootLoginId) || hasRunningKit(ai, rootLoginId)

    // If we hear back from the server, it is authoritative,
    // so we can discard our local work-in-progress change.
    // This only works if the server had already seen that change,
    // and if this answer is about the logins it affects:
    if (
      storedTree?.wipChange != null &&
      storedTree.wipChange === startTree?.wipChange &&
      !isChanging &&
      coversWipChange(storedTree, loginReply)
    ) {
      return setWipKeysAside(
        { ...out, wipChange: undefined },
        storedTree.wipChange
      )
    }

    // The change can still replace what this answer has told us. The answer
    // could also have settled an older change if nothing was running.
    // Either way, make sure the next sync gets another full one:
    if (
      isChanging ||
      (storedTree?.wipChange != null && coversWipChange(storedTree, loginReply))
    ) {
      return updateLogin(out, loginId, clearSyncTokens)
    }
    return out
  })
}

/**
 * Makes sure the next sync of a login, or any login below it, is a full one.
 */
function clearSyncTokens(stash: LoginStash): LoginStash {
  return {
    ...stash,
    children: stash.children?.map(clearSyncTokens),
    syncToken: undefined
  }
}

function makeLoginTreeInner(
  stash: LoginStash,
  loginKey: Uint8Array
): LoginTree {
  const {
    appId,
    created,
    lastLogin = new Date(),
    loginId,
    otpKey,
    otpResetDate,
    otpTimeout,
    pendingVouchers,
    userId,
    username,
    children: stashChildren = []
  } = stash

  const login: LoginTree = {
    appId,
    created,
    isRoot: stash.parentBox == null,
    lastLogin,
    loginId,
    loginKey,
    otpKey,
    otpResetDate,
    otpTimeout,
    pendingVouchers,
    userId,
    username,
    children: []
  }

  // Server authentication:
  if (stash.loginAuthBox != null) {
    login.loginAuth = decrypt(stash.loginAuthBox, loginKey)
  }
  if (stash.passwordAuthBox != null) {
    if (login.userId == null) login.userId = loginId
    login.passwordAuth = decrypt(stash.passwordAuthBox, loginKey)
  }
  if (login.loginAuth == null && login.passwordAuth == null) {
    throw new Error('No server authentication methods on login')
  }

  // PIN v2:
  login.pin2Key = stash.pin2Key
  if (stash.pin2TextBox != null) {
    login.pin = decryptText(stash.pin2TextBox, loginKey)
  }

  // Recovery v2:
  login.recovery2Key = stash.recovery2Key

  // Recurse into children:
  for (const child of stashChildren) {
    // An edge login can bring the name of a login we can't open yet:
    if (child.parentBox == null) continue
    const childKey = decrypt(child.parentBox, loginKey)
    login.children.push(makeLoginTreeInner(child, childKey))
  }

  return login
}

/**
 * Converts a login stash into an in-memory login object.
 */
export function makeLoginTree(
  stashTree: LoginStash,
  sessionKey: SessionKey
): LoginTree {
  return updateTree(
    stashTree,
    stash => verifyData(stash.loginId, sessionKey.loginId),
    stash => makeLoginTreeInner(stash, sessionKey.loginKey),
    (stash, children): LoginTree => {
      const {
        appId,
        lastLogin = new Date(),
        loginId,
        otpKey,
        pendingVouchers,
        username
      } = stash

      // Hack: The types say this must be present,
      // but we don't actually have a root key for child logins.
      // This affects everybody, so fixing it will be quite hard:
      const loginKey: any = undefined

      return {
        appId,
        children,
        isRoot: stash.parentBox == null,
        lastLogin,
        loginId,
        loginKey,
        otpKey,
        pendingVouchers,
        username
      }
    }
  )
}

/**
 * Prepares a login stash for edge login,
 * stripping out any information that the target app is not allowed to see.
 */
export function sanitizeLoginStash(
  stashTree: LoginStash,
  appId: string
): LoginStash {
  return updateTree(
    stashTree,
    stash => stash.appId === appId,
    removePrivateData,
    (stash, children): LoginStash => {
      const { appId, loginId, username } = stash
      return {
        appId,
        children,
        loginId,
        pendingVouchers: [],
        username
      }
    }
  )
}

/**
 * Unfinished changes, and things we have set aside, never leave this device.
 */
function removePrivateData(stash: LoginStash): LoginStash {
  return {
    ...stash,
    asideBoxes: undefined,
    asideChildren: undefined,
    asideOtpKeys: undefined,
    children: stash.children?.map(removePrivateData),
    wipChange: undefined
  }
}

/**
 * Logs a user in, using the auth server to retrieve information.
 * The various login methods (password / PIN / recovery, etc.) share
 * common logic, which all lives in here.
 *
 * The things tha differ between the methods are the server payloads
 * and the decryption steps, so this function accepts those two things
 * as parameters, plus the ordinary login options.
 *
 * @param isSync True to leave the login date alone,
 * since the user is not logging in.
 */
export async function serverLogin(
  ai: ApiInput,
  stashTree: LoginStash,
  stash: LoginStash,
  opts: EdgeAccountOptions,
  serverAuth: LoginRequestBody,
  decrypt: (reply: LoginPayload) => Promise<Uint8Array>,
  isSync: boolean = false
): Promise<SessionKey> {
  const { now = new Date() } = opts
  const { deviceDescription } = ai.props.getLogin().deviceInfo

  // Only a real login changes the date:
  const lastLogin = isSync ? undefined : now

  const request: LoginRequestBody = {
    challengeId: opts.challengeId,
    otp: getStashOtp(stash, opts),
    voucherId: stash.voucherId,
    voucherAuth: stash.voucherAuth,
    ...serverAuth
  }
  if (deviceDescription != null) request.deviceDescription = deviceDescription

  const requestStart = startLoginRequest(ai)
  const loginReply = asLoginPayload(
    await loginFetch(ai, 'POST', '/v2/login', request).catch(
      async (error: unknown) => {
        // Save the username / voucher if we get an OTP error:
        const otpError = asMaybeOtpError(error)
        if (otpError != null) {
          await saveOtpError(ai, {
            givenTree: stashTree,
            lastLogin,
            loginId: stash.loginId,
            otpError,
            requestStart
          }).catch((error: unknown) =>
            ai.props.log.warn(`Could not save the OTP error: ${String(error)}`)
          )
        }
        throw error
      }
    )
  )

  // Try decrypting the reply:
  const { loginId } = loginReply
  const loginKey = await decrypt(loginReply)

  // Save the latest data:
  await saveLoginPayload(ai, {
    givenTree: stashTree,
    lastLogin,
    loginKey,
    loginReply,
    requestStart
  })

  // Ensure the account has secret-key login enabled,
  // unless the user has removed it from this device:
  const savedTree = findStashTree(ai.props.getLogin().stashes, loginId)
  if (loginReply.loginAuthBox == null && savedTree != null) {
    const stash = getChildStash(savedTree, loginId)
    const secretKit = makeSecretKit(ai, { loginId, loginKey })
    const request: LoginRequestBody = {
      ...serverAuth,
      otp: getStashOtp(stash, opts),
      data: secretKit.server
    }
    await runLoginChange(ai, async () => {
      checkOpen(ai)
      const requestStart = startLoginRequest(ai)
      const secretReply = asLoginPayload(
        await loginFetch(ai, 'POST', secretKit.serverPath, request)
      )
      await saveLoginPayload(ai, {
        givenTree: savedTree,
        loginKey,
        loginReply: secretReply,
        requestStart
      })
    })
  }

  return { loginId, loginKey }
}

/**
 * Saves what we learn from a one-time-code error,
 * so the login can find its voucher the next time it tries.
 */
async function saveOtpError(
  ai: ApiInput,
  opts: {
    givenTree: LoginStash
    lastLogin?: Date
    loginId: Uint8Array
    otpError: OtpError
    requestStart: LoginRequestStart
  }
): Promise<void> {
  const { givenTree, lastLogin, otpError, requestStart } = opts
  const { voucherAuth, voucherId } = otpError
  const voucher =
    voucherId != null && voucherAuth != null
      ? { voucherId, voucherAuth: base64.parse(voucherAuth) }
      : undefined

  const loginId =
    otpError.loginId != null ? base64.parse(otpError.loginId) : opts.loginId

  // Is this the login we have asked with, or one below it?
  const isKnown = findLogin(givenTree, loginId) != null

  // Is it on this device at all?
  const storedRootId = findRootId(ai, requestStart, loginId)

  // If the username belongs to a different login than the one we have asked
  // with, then a login that is just a name has no more use for its voucher.
  // A login with contents can still need it, since PIN logins and syncs find
  // that login whoever has the username now:
  if (!isKnown && givenTree.voucherId != null) {
    await updateStash(ai, givenTree.loginId, stash =>
      stash == null ||
      hasContents(stash) ||
      stash.voucherId !== givenTree.voucherId
        ? undefined
        : { ...stash, voucherAuth: undefined, voucherId: undefined }
    )
  }

  // Without a voucher, we save two things. The first login with a username
  // saves that name. If the name has moved to a login that is already stored,
  // saving that one makes it the newest, so the next try uses it:
  const isFirst = givenTree.loginId.length === 0
  const hasMoved = !isKnown && storedRootId != null
  if (voucher == null && !isFirst && !hasMoved) return

  // Without a login id, we have nothing to attach the voucher to:
  if (loginId.length === 0) return

  const rootLoginId = storedRootId ?? (isKnown ? givenTree.loginId : loginId)

  await updateAnswered(ai, requestStart, rootLoginId, loginId, versions => {
    const { storedTree } = versions
    const out = updateLogin(
      storedTree ??
        (isKnown
          ? givenTree
          : { ...getEmptyStash(givenTree.username), loginId }),
      loginId,
      stash => ({ ...stash, ...voucher })
    )
    if (lastLogin != null) out.lastLogin = lastLogin

    // The server has just accepted this username:
    if (!isKnown && givenTree.username != null) {
      return renameStash(out, givenTree.username)
    }
    return out
  })
}

/**
 * Finds the root of a stored login, either now or when the request started.
 */
function findRootId(
  ai: ApiInput,
  requestStart: LoginRequestStart,
  loginId: Uint8Array
): Uint8Array | undefined {
  const stashTree =
    findStashTree(ai.props.getLogin().stashes, loginId) ??
    findStashTree(requestStart.stashes, loginId)
  return stashTree?.loginId
}

/**
 * Changes a stored login once the server has answered a request.
 * If the login was stored when the request started, but isn't now,
 * then the user has removed it, so this does nothing.
 */
async function updateAnswered(
  ai: ApiInput,
  requestStart: LoginRequestStart,
  rootLoginId: Uint8Array,
  loginId: Uint8Array,
  update: (versions: {
    startTree?: LoginStash
    storedTree?: LoginStash
  }) => LoginStash
): Promise<void> {
  const startTree = findStashTree(requestStart.stashes, loginId)
  await updateStash(ai, rootLoginId, storedTree => {
    if (startTree != null && findLogin(storedTree, loginId) == null) return
    return update({ startTree, storedTree })
  })
}

/**
 * The state of the stored logins when a request starts.
 */
export interface LoginRequestStart {
  hasRunningKit: (rootLoginId: Uint8Array) => boolean
  stashes: LoginStash[]
}

/**
 * Call this right before sending a request that returns a login payload.
 */
export function startLoginRequest(ai: ApiInput): LoginRequestStart {
  const stashes = ai.props.getLogin().stashes
  const running = stashes.filter(stashTree =>
    hasRunningKit(ai, stashTree.loginId)
  )
  return {
    hasRunningKit: rootLoginId =>
      running.some(stashTree => verifyData(stashTree.loginId, rootLoginId)),
    stashes
  }
}

/**
 * Changing a login involves updating the server, the in-memory login,
 * and the on-disk stash. A login kit contains all three elements,
 * and this function knows how to apply them all.
 */
export async function applyKit(
  ai: ApiInput,
  sessionKey: SessionKey,
  kit: LoginKit
): Promise<LoginStash> {
  return await runLoginChange(ai, () => applyKitInner(ai, sessionKey, kit))
}

async function applyKitInner(
  ai: ApiInput,
  sessionKey: SessionKey,
  kit: LoginKit
): Promise<LoginStash> {
  const { serverMethod = 'POST', serverPath } = kit

  const { stashTree } = getStashById(ai, kit.loginId)
  const rootLoginId = stashTree.loginId
  const { deviceDescription } = ai.props.getLogin().deviceInfo

  // Don't make server-side changes if the server path is faked:
  if (serverPath === '') {
    const out = await updateStash(ai, rootLoginId, storedTree =>
      storedTree == null ? undefined : applyKitStash(storedTree, kit)
    )
    return out ?? applyKitStash(stashTree, kit)
  }

  const childKey = decryptChildKey(stashTree, sessionKey, kit.loginId)
  const request = makeAuthJson(stashTree, childKey)
  if (deviceDescription != null) request.deviceDescription = deviceDescription
  request.data = kit.server

  // Save the WIP change to disk:
  let sent = false
  let started = false
  try {
    await updateStash(ai, rootLoginId, storedTree => {
      startKit(ai, rootLoginId, storedTree)
      started = true
      if (storedTree == null) return
      const { wipChange, ...rest } = storedTree
      return {
        ...storedTree,
        wipChange: applyKitStash(addMissingLogins(wipChange, rest), kit)
      }
    })
    sent = true
    await loginFetch(ai, serverMethod, serverPath, request)
  } catch (error) {
    if (started) endKit(ai, rootLoginId, false)

    // On network failure, immediately trigger a sync to check if our
    // change made it to the server. This runs in the background:
    if (sent) syncLogin(ai, sessionKey).catch(() => {})
    throw error
  }

  // Save the finished change:
  const out = await updateStash(
    ai,
    rootLoginId,
    storedTree => {
      const isFinished = endKit(ai, rootLoginId, true)
      if (storedTree == null) return
      const out = applyKitStash(storedTree, kit)
      if (!isFinished) return out
      return setWipKeysAside({ ...out, wipChange: undefined }, out.wipChange)
    },
    () => keepWipChange(ai, rootLoginId)
  )
  return out ?? applyKitStash(stashTree, kit)
}

/**
 * Copies any logins the unfinished change does not know about yet,
 * such as ones a sync has delivered, so we can apply kits to them.
 */
function addMissingLogins(
  wipChange: LoginStash | undefined,
  stash: LoginStash
): LoginStash {
  if (wipChange == null) return stash
  const { children = [] } = wipChange
  return {
    ...wipChange,
    children: [
      ...children.map(child => {
        const stored = findChild(stash, child.loginId)
        return stored == null ? child : addMissingLogins(child, stored)
      }),
      ...(stash.children ?? []).filter(
        child => findChild(wipChange, child.loginId) == null
      )
    ]
  }
}

/**
 * Changes the login with the given id, and copies the ones above it.
 */
function updateLogin(
  stashTree: LoginStash,
  loginId: Uint8Array,
  update: (stash: LoginStash) => LoginStash
): LoginStash {
  return updateTree<LoginStash, LoginStash>(
    stashTree,
    stash => verifyData(stash.loginId, loginId),
    update,
    (stash, children) => ({ ...stash, children })
  )
}

/**
 * Applies the stash portion of a login kit.
 */
function applyKitStash(stashTree: LoginStash, kit: LoginKit): LoginStash {
  const { children: kitChildren = [] } = kit.stash

  return updateLogin(stashTree, kit.loginId, stash => ({
    ...stash,
    ...kit.stash,
    // A sync may have already delivered some of these,
    // and another login may have set them aside since then:
    asideChildren: stash.asideChildren?.filter(
      child => findChild(kit.stash, child.loginId) == null
    ),
    children: softCat(
      stash.children?.map(child =>
        mergeCreatedStash(child, findChild(kit.stash, child.loginId))
      ),
      kitChildren
        .filter(child => findChild(stash, child.loginId) == null)
        .map(child => {
          const aside = findStoredChild(stash, child.loginId)
          return aside == null ? child : mergeCreatedStash(aside, child)
        })
    ),
    keyBoxes: addKeyBoxes(stash.keyBoxes, kit.stash.keyBoxes),
    asideOtpKeys: setOtpKeyAside({ ...stash, ...kit.stash }, stash)
  }))
}

/**
 * Applies an array of kits to a login, one after another.
 * We don't use `Promise.all`, since we want to stop if there are errors
 * (such as failing to change the root username).
 */
export async function applyKits(
  ai: ApiInput,
  sessionKey: SessionKey,
  kits: Array<LoginKit | undefined>
): Promise<void> {
  await runLoginChange(ai, async () => {
    for (const kit of kits) {
      if (kit == null) continue
      await applyKit(ai, sessionKey, kit)
    }
  })
}

/**
 * Refreshes a login with data from the server, and then sends any stored
 * keys the server does not list. Sending can fail without failing the sync.
 */
export async function syncLogin(
  ai: ApiInput,
  sessionKey: SessionKey
): Promise<void> {
  await fetchLoginChanges(ai, sessionKey)
  await sendUnlistedKeys(ai, sessionKey)
}

/**
 * Refreshes a login with data from the server, without sending the stored
 * keys it does not list. Use this if the user is waiting.
 * The account's next sync sends those keys.
 */
export async function fetchLoginChanges(
  ai: ApiInput,
  sessionKey: SessionKey
): Promise<void> {
  const { stash: syncStash } = getStashById(ai, sessionKey.loginId)
  const { syncToken } = syncStash

  // Only a full answer ends the PIN setting of duress mode:
  const isOutdated = !ai.props.inDuressMode() && hasFakePin(syncStash)

  // First, hit the fast endpoint to see if we even need to sync:
  if (syncToken != null && !isOutdated) {
    try {
      const reply = await loginFetch(ai, 'POST', '/v2/sync', {
        loginId: sessionKey.loginId,
        syncToken
      })
      if (asBoolean(reply)) return
    } catch (error) {
      // We can fall back on a full sync if we fail here.
    }
  }

  // The user may have removed the account while we were waiting:
  const stashTree = findStashTree(
    ai.props.getLogin().stashes,
    sessionKey.loginId
  )
  if (stashTree == null) return

  // If we do need to sync, prepare for a full login:
  const stash = getChildStash(stashTree, sessionKey.loginId)
  const request = makeAuthJson(stashTree, sessionKey)
  await serverLogin(
    ai,
    stashTree,
    stash,
    {},
    request,
    async () => sessionKey.loginKey,
    true
  )
}

/**
 * Returns true if a login, or one below it, has a PIN setting from duress mode.
 */
function hasFakePin(stash: LoginStash): boolean {
  const { children = [], fakePinDisabled } = stash
  return fakePinDisabled != null || children.some(hasFakePin)
}

/**
 * Sends any stored keys that the server has left out of its list.
 * This covers the session's own login and the ones below it.
 */
async function sendUnlistedKeys(
  ai: ApiInput,
  sessionKey: SessionKey
): Promise<void> {
  const { log } = ai.props
  const now = new Date()

  // Find the logins that have something to send:
  const loginIds: Uint8Array[] = []
  function findLogins(stash: LoginStash): void {
    if (findDueBoxes(stash, now).length > 0) loginIds.push(stash.loginId)
    for (const child of stash.children ?? []) findLogins(child)
  }
  const stashTree = findStashTree(
    ai.props.getLogin().stashes,
    sessionKey.loginId
  )
  if (stashTree == null) return
  findLogins(getChildStash(stashTree, sessionKey.loginId))

  for (const loginId of loginIds) {
    await sendLoginKeys(
      ai,
      stashTree.loginId,
      sessionKey,
      loginId,
      findDueBoxes
    ).catch((error: unknown) => {
      // The sync itself is fine, and we will try this again later:
      log.warn(`Could not send unlisted keys: ${String(error)}`)
    })
  }
}

/**
 * Sends a login's unlisted keys of one type right away, without the usual
 * waits. If this fails, a later sync sends them.
 */
export async function sendUnlistedType(
  ai: ApiInput,
  sessionKey: SessionKey,
  loginId: Uint8Array,
  keyType: string
): Promise<void> {
  const { stashTree } = getStashById(ai, sessionKey.loginId)
  const stash = getChildStash(stashTree, loginId)
  const { loginKey } = decryptChildKey(stashTree, sessionKey, loginId)

  const findBoxes = (stash: LoginStash): UnlistedKeyBox[] =>
    findUnlistedType(stash, loginKey, keyType)
  if (findBoxes(stash).length === 0) return

  await sendLoginKeys(
    ai,
    stashTree.loginId,
    sessionKey,
    loginId,
    findBoxes
  ).catch((error: unknown) => {
    ai.props.log.warn(`Could not send unlisted keys: ${String(error)}`)
  })
}

/**
 * Sends unlisted keys for a single login.
 * @param findBoxes Picks the boxes to send from the newest stored login.
 */
async function sendLoginKeys(
  ai: ApiInput,
  rootLoginId: Uint8Array,
  sessionKey: SessionKey,
  loginId: Uint8Array,
  findBoxes: (stash: LoginStash, now: Date) => UnlistedKeyBox[]
): Promise<void> {
  const { log } = ai.props
  const { deviceDescription } = ai.props.getLogin().deviceInfo

  // Mark the boxes first, so another sync does not send them at the same time.
  // An approval does not wait for that, since a repeat does no harm:
  let boxes: UnlistedKeyBox[] = []
  const stashTree = await updateStash(ai, rootLoginId, storedTree => {
    const stash = findLogin(storedTree, loginId)
    if (storedTree == null || stash == null) return

    // Another sync may have marked these while we were waiting:
    const now = new Date()
    boxes = findBoxes(stash, now)
    if (boxes.length === 0) return
    return updateUnlistedBoxes(storedTree, loginId, boxes, box => ({
      ...box,
      attempts: box.attempts + 1,
      lastAttempt: now
    }))
  })
  if (stashTree == null) return

  // Boxes that do not fit stay here, and we check them again later:
  const usable = findUsableBoxes(stashTree, sessionKey, error =>
    log.warn(`Skipping a key that does not fit: ${String(error)}`)
  )
  boxes = boxes.filter(box => usable.has(getBoxId(box)))
  if (boxes.length === 0) return

  const childKey = decryptChildKey(stashTree, sessionKey, loginId)
  const request = makeAuthJson(stashTree, childKey)
  if (deviceDescription != null) request.deviceDescription = deviceDescription
  request.data = wasCreateKeysPayload({
    allowExisting: true,
    keyBoxes: boxes,
    newSyncKeys: []
  })

  // A closing context does not wait for this. The keys stay stored,
  // so at worst a later sync sends them again:
  await loginFetch(ai, 'POST', '/v2/login/keys', request)

  // The boxes stay unlisted until the server lists them:
  await updateStash(ai, rootLoginId, storedTree => {
    if (findLogin(storedTree, loginId) == null || storedTree == null) return
    return updateUnlistedBoxes(storedTree, loginId, boxes, box => ({
      ...box,
      accepted: box.accepted + 1
    }))
  })
}

function updateUnlistedBoxes(
  stashTree: LoginStash,
  loginId: Uint8Array,
  boxes: UnlistedKeyBox[],
  update: (box: UnlistedKeyBox) => UnlistedKeyBox
): LoginStash {
  const ids = new Set(boxes.map(getBoxId))
  return updateLogin(stashTree, loginId, stash => ({
    ...stash,
    unlistedKeyBoxes: stash.unlistedKeyBoxes?.map(box =>
      ids.has(getBoxId(box)) ? update(box) : box
    )
  }))
}

/**
 * Finds the session key for a child login.
 */
export function decryptChildKey(
  stashTree: LoginStash,
  sessionKey: SessionKey,
  loginId: Uint8Array
): SessionKey {
  function searchChildren(
    childList: LoginStash[],
    loginKey: Uint8Array
  ): SessionKey | undefined {
    for (const child of childList) {
      // An edge login can bring the name of a login we can't open yet:
      if (child.parentBox == null) continue

      // If this is the right one, return it:
      if (verifyData(child.loginId, loginId)) {
        return {
          loginId: child.loginId,
          loginKey: decrypt(child.parentBox, loginKey)
        }
      }

      // We can skip the next decryption if there are no children:
      const { children = [] } = child
      if (children.length === 0) continue

      // Otherwise, we need to decrypt the child's key, and recurse in:
      const out = searchChildren(children, decrypt(child.parentBox, loginKey))
      if (out != null) return out
    }
  }

  // If this is already the right session key, do nothing:
  if (verifyData(loginId, sessionKey.loginId)) return sessionKey

  // Find the stash this key goes with:
  const stash = getChildStash(stashTree, sessionKey.loginId)

  // Recurse into its children:
  const out = searchChildren(stash?.children ?? [], sessionKey.loginKey)
  if (out == null) {
    throw new Error(
      `Cannot decrypt child login '${base64.stringify(sessionKey.loginId)}'`
    )
  }
  return out
}

/**
 * Sets up a login v2 server authorization JSON.
 */
export function makeAuthJson(
  stashTree: LoginStash,
  sessionKey: SessionKey
): LoginRequestBody {
  const stash = getChildStash(stashTree, sessionKey.loginId)

  const {
    loginAuthBox,
    otpKey,
    passwordAuthBox,
    syncToken,
    userId,
    voucherAuth,
    voucherId
  } = stash
  const otp = otpKey != null ? totp(otpKey) : undefined

  if (loginAuthBox != null) {
    return {
      loginAuth: decrypt(loginAuthBox, sessionKey.loginKey),
      loginId: sessionKey.loginId,
      otp,
      syncToken,
      voucherAuth,
      voucherId
    }
  }
  if (passwordAuthBox != null && userId != null) {
    return {
      passwordAuth: decrypt(passwordAuthBox, sessionKey.loginKey),
      userId,
      otp,
      syncToken,
      voucherAuth,
      voucherId
    }
  }
  throw new Error('No server authentication methods available')
}
