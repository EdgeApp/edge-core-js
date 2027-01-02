import {
  asDate,
  asJSON,
  asNumber,
  asObject,
  asOptional,
  asString,
  Cleaner
} from 'cleaners'
import { base64 } from 'rfc4648'

import {
  asBase16,
  asBase32,
  asBase64,
  asEdgeKeyBox
} from '../../types/server-cleaners'
import { EdgeBox, EdgeKeyBox, LoginPayload } from '../../types/server-types'
import { EdgeWalletInfo } from '../../types/types'
import { compare } from '../../util/compare'
import { decryptText } from '../../util/crypto/crypto'
import { verifyData } from '../../util/crypto/verify'
import { LoginStash } from './login-stash'
import { asEdgeWalletInfo } from './login-types'

/**
 * A key box as we store it.
 */
export interface StoredKeyBox extends EdgeKeyBox {
  /** When the key was first created, if the server has a later date. */
  firstCreated?: Date
}

/**
 * A stored key box that is not in the server's list.
 */
export interface UnlistedKeyBox extends StoredKeyBox {
  /** When the server's answer first left this out. */
  since: Date

  /** How many times we have sent this, or found that it does not fit. */
  attempts: number
  lastAttempt?: Date

  /** How many times the server has accepted this. */
  accepted: number
}

/** The parts of a login that hold a single key. */
const keyFields = [
  'mnemonicBox',
  'parentBox',
  'rootKeyBox',
  'syncKeyBox'
] as const

/**
 * A key box that is no longer part of the login.
 * These stay on disk, but nothing uses or sends them.
 */
export interface AsideBox extends EdgeBox {
  /** When the server created the box, if it ever did. */
  created?: Date

  /** Where the box comes from in the `LoginStash`. */
  field: string

  /** When we set this aside. */
  since: Date
}

/**
 * A 2FA key that is no longer part of the login.
 * These stay on disk, but nothing uses or sends them.
 */
export interface AsideOtpKey {
  otpKey: Uint8Array

  /** When we set this aside. */
  since: Date
}

/**
 * Limits for sending unlisted keys. Tests override these to run quickly.
 */
export const sendKeysConfig = {
  /**
   * How long a key must be unlisted before we send it.
   * This gives the server's next answer a chance to list it.
   */
  firstWaitMs: 30 * 1000,

  /** The time between attempts. The last one repeats. */
  waitsMs: [1, 4, 16, 64, 256, 24 * 60].map(minutes => minutes * 60 * 1000),

  /**
   * Stop once the server has accepted a key this many times,
   * since it may never list some keys.
   */
  maxAccepted: 5,

  /** The most keys to put in one request. */
  maxBoxes: 50
}

export const asStoredKeyBox = asObject<StoredKeyBox>({
  ...asEdgeKeyBox.shape,
  firstCreated: asOptional(asDate)
})

export const asUnlistedKeyBox = asObject<UnlistedKeyBox>({
  ...asStoredKeyBox.shape,
  since: asDate,
  attempts: asNumber,
  lastAttempt: asOptional(asDate),
  accepted: asNumber
})

export const asAsideBox: Cleaner<AsideBox> = asObject({
  created: asOptional(asDate),
  data_base64: asBase64,
  encryptionType: asNumber,
  field: asString,
  iv_hex: asBase16,
  since: asDate
})

export const asAsideOtpKey: Cleaner<AsideOtpKey> = asObject({
  otpKey: asBase32,
  since: asDate
})

const asKeyBoxText = asJSON(asEdgeWalletInfo)

/** Decrypts the text in a box. Tests can replace this to count calls. */
export type DecryptBox = (box: EdgeBox, key: Uint8Array) => string

/**
 * Identifies a key box by its encrypted contents.
 * The server picks the `created` date, so that can differ between copies.
 */
export function getBoxId(box: EdgeBox): string {
  return `${base64.stringify(box.iv_hex)}:${base64.stringify(box.data_base64)}`
}

/**
 * Adds key boxes to a list, skipping the ones that are already there.
 */
export function addKeyBoxes<T extends EdgeBox>(
  keyBoxes: T[] = [],
  newBoxes: T[] = []
): T[] {
  const out = [...keyBoxes]
  const ids = new Set(keyBoxes.map(getBoxId))
  for (const box of newBoxes) {
    const id = getBoxId(box)
    if (ids.has(id)) continue
    ids.add(id)
    out.push(box)
  }
  return out
}

/**
 * Keeps the first date of each box that has been unlisted before.
 * The server dates a box when it arrives, which is later for those.
 * @param boxes The boxes to return, with the dates changed as needed.
 * @param stored A login that can have earlier dates for the same boxes.
 */
function keepDates<T extends StoredKeyBox>(
  boxes: T[],
  stored: Partial<LoginStash>
): T[] {
  const { keyBoxes = [], unlistedKeyBoxes = [] } = stored
  const dates = new Map<string, Date>()
  const addDate = (box: StoredKeyBox, date?: Date): void => {
    const id = getBoxId(box)
    const first = mergeKeyDate(date, dates.get(id))
    if (first != null) dates.set(id, first)
  }
  // The server's date replaces the one this device has picked for a new key,
  // in case its clock is wrong. So listed boxes only count with a first date:
  for (const box of keyBoxes) {
    if (box.firstCreated != null) addDate(box, box.firstCreated)
  }
  for (const box of unlistedKeyBoxes) addDate(box, getKeyDate(box))
  if (dates.size === 0) return boxes

  return boxes.map(box => {
    const first = mergeKeyDate(dates.get(getBoxId(box)), box.firstCreated)
    if (first == null) return box
    if (box.created != null && box.created <= first) return box
    return { ...box, firstCreated: first }
  })
}

/**
 * Returns the date to show for a key.
 */
export function getKeyDate(box: StoredKeyBox): Date | undefined {
  return mergeKeyDate(box.created, box.firstCreated)
}

/**
 * Returns the earliest date, or undefined if neither date exists.
 */
export function mergeKeyDate(
  a: Date | undefined,
  b: Date | undefined
): Date | undefined {
  if (a == null) return b
  if (b == null) return a
  return new Date(Math.min(a.valueOf(), b.valueOf()))
}

export function decryptKeyBox(
  box: EdgeBox,
  loginKey: Uint8Array,
  decryptBox: DecryptBox = decryptText
): EdgeWalletInfo {
  return asKeyBoxText(decryptBox(box, loginKey))
}

export interface MergedKeyBoxes {
  keyBoxes: StoredKeyBox[]

  /** Boxes that the ones in `keyBoxes` replace, if there are any. */
  coveredBoxes?: AsideBox[]

  /** Missing if there are none. */
  unlistedKeyBoxes?: UnlistedKeyBox[]

  /** True if we kept a box that was stored while the request was running. */
  keptNew: boolean
}

/**
 * Merges the server's list of key boxes with the stored ones.
 * @param replyBoxes The boxes in the server's answer.
 * @param startStash The login as it was stored when the request started.
 * @param storedStash The login as it is stored now.
 */
export function mergeKeyBoxes(
  replyBoxes: EdgeKeyBox[],
  startStash: LoginStash | undefined,
  storedStash: LoginStash | undefined,
  loginKey: Uint8Array,
  opts: { decryptBox?: DecryptBox; now?: Date } = {}
): MergedKeyBoxes {
  const { decryptBox, now = new Date() } = opts
  const listed = keepDates(addKeyBoxes([], replyBoxes), storedStash ?? {})

  // Anything stored during the request is newer than the server's answer:
  const oldIds = new Set([
    ...(startStash?.keyBoxes ?? []).map(getBoxId),
    ...(storedStash?.unlistedKeyBoxes ?? []).map(getBoxId)
  ])
  const oldBoxes: StoredKeyBox[] = []
  const newBoxes: StoredKeyBox[] = []
  for (const box of storedStash?.keyBoxes ?? []) {
    if (oldIds.has(getBoxId(box))) oldBoxes.push(box)
    else newBoxes.push(box)
  }
  const replaced = findReplacedBoxes(listed, newBoxes, loginKey, decryptBox)
  const keyBoxes = addKeyBoxes(
    listed.filter(box => !replaced.includes(box)),
    newBoxes
  )

  // Everything else stays too, but separately:
  const unlisted = unlistKeyBoxes(
    listed,
    storedStash?.unlistedKeyBoxes,
    oldBoxes,
    now
  )
  const coveredIds = findCoveredBoxes(listed, unlisted, loginKey, decryptBox)
  const isCovered = (box: EdgeBox): boolean => coveredIds.has(getBoxId(box))
  const coveredBoxes = [...unlisted.filter(isCovered), ...replaced].map(
    (box): AsideBox => ({
      created: box.created,
      data_base64: box.data_base64,
      encryptionType: box.encryptionType,
      field: 'keyBoxes',
      iv_hex: box.iv_hex,
      since: now
    })
  )
  const unlistedKeyBoxes = unlisted.filter(box => !isCovered(box))
  return {
    coveredBoxes: coveredBoxes.length > 0 ? coveredBoxes : undefined,
    keyBoxes,
    keptNew: addKeyBoxes(listed, newBoxes).length > listed.length,
    unlistedKeyBoxes: unlistedKeyBoxes.length > 0 ? unlistedKeyBoxes : undefined
  }
}

/**
 * Collects the stored boxes that a list leaves out.
 * @param unlisted Boxes that were already unlisted, which keep their details.
 * @param stored Boxes that were listed until now.
 */
function unlistKeyBoxes(
  listed: EdgeKeyBox[],
  unlisted: UnlistedKeyBox[] = [],
  stored: EdgeKeyBox[] = [],
  now: Date
): UnlistedKeyBox[] {
  const listedIds = new Set(listed.map(getBoxId))
  return addKeyBoxes(
    addKeyBoxes([], unlisted),
    stored.map(box => ({ ...box, since: now, attempts: 0, accepted: 0 }))
  ).filter(box => !listedIds.has(getBoxId(box)))
}

/**
 * Finds the unlisted boxes that we no longer need to use or send,
 * since the listed ones hold everything inside them.
 * @returns The ids of the boxes.
 */
function findCoveredBoxes(
  listed: EdgeKeyBox[],
  unlisted: UnlistedKeyBox[],
  loginKey: Uint8Array,
  decryptBox?: DecryptBox
): Set<string> {
  // This is the normal case, so avoid decrypting anything:
  if (unlisted.length === 0) return new Set()

  const infos = new Map<string, EdgeWalletInfo>()
  for (const box of listed) {
    const info = tryDecryptKeyBox(box, loginKey, decryptBox)
    if (info == null) continue
    const old = infos.get(info.id)
    if (old == null) infos.set(info.id, info)
    else if (old.type === info.type) {
      infos.set(info.id, { ...info, keys: { ...info.keys, ...old.keys } })
    }
  }

  const covered = unlisted.filter(box => {
    const info = tryDecryptKeyBox(box, loginKey, decryptBox)
    if (info == null) return false
    const { id, keys, type } = info
    const match = infos.get(id)
    return (
      match?.type === type &&
      Object.keys(keys).every(key => compare(match.keys[key], keys[key]))
    )
  })
  return new Set(covered.map(getBoxId))
}

/**
 * Finds the boxes in a late answer that don't agree with what we have stored
 * since the request started. Using both would be a key integrity violation.
 */
function findReplacedBoxes(
  listed: EdgeKeyBox[],
  newBoxes: EdgeKeyBox[],
  loginKey: Uint8Array,
  decryptBox?: DecryptBox
): EdgeKeyBox[] {
  // This is the normal case, so avoid decrypting anything:
  if (newBoxes.length === 0) return []

  const listedIds = new Set(listed.map(getBoxId))
  const newInfos = newBoxes
    .filter(box => !listedIds.has(getBoxId(box)))
    .map(box => tryDecryptKeyBox(box, loginKey, decryptBox))
  return listed.filter(box => {
    const old = tryDecryptKeyBox(box, loginKey, decryptBox)
    return newInfos.some(
      info => old != null && info?.id === old.id && !canMergeKeys(old, info)
    )
  })
}

function tryDecryptKeyBox(
  box: EdgeKeyBox,
  loginKey: Uint8Array,
  decryptBox?: DecryptBox
): EdgeWalletInfo | undefined {
  try {
    return decryptKeyBox(box, loginKey, decryptBox)
  } catch (error: unknown) {}
}

/**
 * This needs to accept the same things as `addKeyInfo`.
 */
function canMergeKeys(old: EdgeWalletInfo, info: EdgeWalletInfo): boolean {
  return (
    old.type === info.type &&
    Object.keys(info.keys).every(
      key => old.keys[key] == null || old.keys[key] === info.keys[key]
    )
  )
}

/**
 * Finds out how many keys the server has, but leaves out of its answer.
 * The sync token ends with a count that includes those keys,
 * the keys of any children, and any repeats.
 * @returns `undefined` if there are none, or if there is no way to tell.
 */
export function countLeftOutKeys(loginReply: LoginPayload): number | undefined {
  const { children = [], keyBoxes = [], syncToken } = loginReply

  let out = readKeyCount(syncToken) - keyBoxes.length
  for (const child of children) out -= readKeyCount(child.syncToken)
  return out > 0 ? out : undefined
}

function readKeyCount(syncToken: string = ''): number {
  const match = syncToken.match(/,(\d+)$/)
  return match == null ? NaN : Number(match[1])
}

/**
 * Picks the unlisted boxes it is time to send, up to the limit.
 */
export function findDueBoxes(stash: LoginStash, now: Date): UnlistedKeyBox[] {
  const { firstWaitMs, maxAccepted, maxBoxes, waitsMs } = sendKeysConfig

  // If the server counts more keys than it lists, we can't tell which ones,
  // so don't send any:
  if (stash.leftOutKeys != null) return []

  const due = (stash.unlistedKeyBoxes ?? []).filter(box => {
    const { accepted, attempts, lastAttempt, since } = box
    if (accepted >= maxAccepted) return false

    const [start, waitMs] =
      lastAttempt == null
        ? [since, firstWaitMs]
        : [lastAttempt, waitsMs[Math.min(attempts, waitsMs.length) - 1]]
    const elapsedMs = now.valueOf() - start.valueOf()

    // If the clock has moved backwards, the wait could take forever:
    return elapsedMs < 0 || elapsedMs >= waitMs
  })

  // The ones we haven't tried yet go first:
  return [
    ...due.filter(box => box.attempts === 0),
    ...due.filter(box => box.attempts > 0)
  ].slice(0, maxBoxes)
}

/**
 * Picks the unlisted boxes that hold a certain type of key,
 * even if it is not time to send them yet.
 */
export function findUnlistedType(
  stash: LoginStash,
  loginKey: Uint8Array,
  keyType: string
): UnlistedKeyBox[] {
  // The same limits as in `findDueBoxes`, but without the waits:
  if (stash.leftOutKeys != null) return []
  return (stash.unlistedKeyBoxes ?? []).filter(
    box =>
      box.accepted < sendKeysConfig.maxAccepted &&
      tryDecryptKeyBox(box, loginKey)?.type === keyType
  )
}

/**
 * Finds a child login, including ones we have set aside.
 */
export function findStoredChild(
  stash: LoginStash | undefined,
  loginId: Uint8Array
): LoginStash | undefined {
  const isMatch = (child: LoginStash): boolean =>
    verifyData(child.loginId, loginId)
  return stash?.children?.find(isMatch) ?? stash?.asideChildren?.find(isMatch)
}

/**
 * Collects the children to set aside.
 * @param inUse The children that belong in the login tree.
 * @param lists Children that might need a place, with the best copies first.
 */
export function setChildrenAside(
  inUse: LoginStash[],
  ...lists: Array<LoginStash[] | undefined>
): LoginStash[] | undefined {
  const ids = new Set(inUse.map(child => base64.stringify(child.loginId)))
  const out: LoginStash[] = []
  for (const list of lists) {
    for (const child of list ?? []) {
      const id = base64.stringify(child.loginId)
      if (ids.has(id)) continue
      ids.add(id)
      out.push(child)
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * Sets aside any key fields that are about to change.
 * @returns The new `asideBoxes`.
 */
export function setFieldsAside(
  next: Partial<LoginStash>,
  stored: LoginStash | undefined,
  now: Date = new Date()
): AsideBox[] | undefined {
  const boxes: AsideBox[] = []
  for (const field of keyFields) {
    const box = stored?.[field]
    if (box == null) continue
    const nextBox = next[field]
    if (nextBox != null && getBoxId(nextBox) === getBoxId(box)) continue
    boxes.push({ ...box, field, since: now })
  }
  const out = addKeyBoxes(stored?.asideBoxes, boxes)
  return out.length > 0 ? out : undefined
}

/**
 * Sets aside the stored 2FA key if it is about to change.
 * The server's answer can leave this key out, so we keep the stored one.
 * @returns The new `asideOtpKeys`.
 */
export function setOtpKeyAside(
  next: Partial<LoginStash>,
  stored: LoginStash | undefined,
  now: Date = new Date()
): AsideOtpKey[] | undefined {
  const out = [...(next.asideOtpKeys ?? [])]
  const add = (row: AsideOtpKey): void => {
    if (out.some(old => verifyData(old.otpKey, row.otpKey))) return
    out.push(row)
  }

  stored?.asideOtpKeys?.forEach(add)
  const otpKey = stored?.otpKey
  if (otpKey != null && !compare(otpKey, next.otpKey)) {
    add({ otpKey, since: now })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Updates the username of a stored login. An unfinished change
 * to something else gets the new name too, so it can still settle.
 */
export function renameStash(
  stash: LoginStash,
  username: string | undefined
): LoginStash {
  const { wipChange } = stash
  const out: LoginStash = { ...stash, username }
  if (
    wipChange != null &&
    username !== stash.username &&
    wipChange.username === stash.username
  ) {
    out.wipChange = { ...wipChange, username }
  }
  return out
}

/**
 * Call this when removing the `wipChange` from a login.
 * If the change holds any keys that are not in the login itself,
 * this sets them aside.
 */
export function setWipKeysAside(
  stash: LoginStash,
  wipChange: LoginStash | undefined,
  now: Date = new Date()
): LoginStash {
  if (wipChange == null) return stash

  const ids = new Set(
    [...(stash.keyBoxes ?? []), ...(stash.unlistedKeyBoxes ?? [])].map(getBoxId)
  )
  const boxes = [
    ...(wipChange.keyBoxes ?? []),
    ...(wipChange.unlistedKeyBoxes ?? [])
  ]
    .filter(box => !ids.has(getBoxId(box)))
    .map((box): AsideBox => ({ ...box, field: 'keyBoxes', since: now }))
  const asideBoxes = addKeyBoxes(
    addKeyBoxes(stash.asideBoxes, setFieldsAside(stash, wipChange, now)),
    boxes
  )

  const updateChild = (child: LoginStash): LoginStash =>
    setWipKeysAside(child, findStoredChild(wipChange, child.loginId), now)
  const children = stash.children?.map(updateChild)
  return {
    ...stash,
    asideBoxes: asideBoxes.length > 0 ? asideBoxes : undefined,
    asideChildren: setChildrenAside(
      children ?? [],
      stash.asideChildren?.map(updateChild),
      wipChange.children,
      wipChange.asideChildren
    ),
    asideOtpKeys: setOtpKeyAside(stash, wipChange, now),
    children
  }
}

/**
 * Finishes creating a login that a sync or another login
 * has already delivered, perhaps without its new keys.
 */
export function mergeCreatedStash(
  stored: LoginStash,
  created: LoginStash | undefined
): LoginStash {
  if (created == null) return stored

  const unlisted = new Set(stored.unlistedKeyBoxes?.map(getBoxId))
  const newBoxes = created.keyBoxes?.filter(box => !unlisted.has(getBoxId(box)))
  return {
    ...stored,
    keyBoxes: addKeyBoxes(stored.keyBoxes, newBoxes)
  }
}

/**
 * Merges two files that hold the same login. The newer one wins,
 * unless it only has the login's name. Every key in either file
 * is still somewhere in the result.
 */
export function mergeOlderStash(
  newer: LoginStash,
  older: LoginStash | undefined,
  now: Date = new Date()
): LoginStash {
  if (older == null) return newer

  // The result can only have one unfinished change, so it keeps the one
  // that belongs to the login it uses, and sets the other one's keys aside:
  const merged = addOlderKeys(newer, older, now)
  let out = merged
  let unused = older.wipChange
  if (isNameOnly(newer) && !isNameOnly(older)) {
    out = useOlderStash(merged, newer, older, now)
    unused = newer.wipChange
  } else if (isNameOnly(newer)) {
    const { username = older.username } = newer
    const { wipChange } = renameStash(older, username)
    out = {
      ...renameStash(merged, username),
      ...useOlderChildren(merged, older)
    }

    // The older change may still be waiting for an answer. If the newer file
    // has a login of its own, that would be newer than the change:
    if (newer.wipChange == null && !hasContents(newer)) {
      out.wipChange = wipChange
      unused = undefined
    }
  }
  return checkSyncToken(setWipKeysAside(out, unused, now))
}

/**
 * Puts the older children back into use if the newer login is just a name,
 * since a name can't tell us which children the login has.
 * @param merged The newer login, where `addOlderKeys` has set them aside.
 */
function useOlderChildren(
  merged: LoginStash,
  older: LoginStash
): Pick<LoginStash, 'asideChildren' | 'children'> {
  const ids = new Set(
    older.children?.map(child => base64.stringify(child.loginId))
  )
  const children = [
    ...(isNameOnly(older)
      ? merged.children ?? []
      : findUsableChildren(merged.children)),
    ...(merged.asideChildren ?? []).filter(child =>
      ids.has(base64.stringify(child.loginId))
    )
  ]
  return {
    asideChildren: setChildrenAside(
      children,
      merged.asideChildren,
      merged.children
    ),
    children: children.length > 0 ? children : undefined
  }
}

/**
 * Puts an older login back into use if the newer one is just a name.
 * This includes its unfinished change.
 * @param merged The newer login from `addOlderKeys`.
 */
function useOlderStash(
  merged: LoginStash,
  newer: LoginStash,
  older: LoginStash,
  now: Date
): LoginStash {
  const { lastLogin = older.lastLogin, username = older.username } = newer
  const { voucherAuth, voucherId } = newer.voucherId != null ? newer : older

  const keyBoxes = keepDates(addKeyBoxes([], older.keyBoxes), newer)
  const unlistedKeyBoxes = unlistKeyBoxes(
    keyBoxes,
    merged.unlistedKeyBoxes,
    merged.keyBoxes,
    now
  )
  const out: LoginStash = {
    ...older,
    ...useOlderChildren(merged, older),
    asideOtpKeys: merged.asideOtpKeys,
    keyBoxes,
    lastLogin,
    // These need the older login's keys, so the older ones come first:
    mnemonicBox: older.mnemonicBox ?? newer.mnemonicBox,
    rootKeyBox: older.rootKeyBox ?? newer.rootKeyBox,
    syncKeyBox: older.syncKeyBox ?? newer.syncKeyBox,
    unlistedKeyBoxes:
      unlistedKeyBoxes.length > 0 ? unlistedKeyBoxes : undefined,
    voucherAuth,
    voucherId
  }
  const asideBoxes = addKeyBoxes(
    merged.asideBoxes,
    setFieldsAside(out, newer, now)
  )
  out.asideBoxes = asideBoxes.length > 0 ? asideBoxes : undefined
  out.asideOtpKeys = setOtpKeyAside(out, newer, now)
  return renameStash(out, username)
}

/**
 * Adds the keys from an older file to a newer login,
 * except for the ones in an unfinished change.
 */
function addOlderKeys(
  newer: LoginStash,
  older: LoginStash,
  now: Date
): LoginStash {
  const mergeChild = (child: LoginStash): LoginStash =>
    mergeOlderStash(child, findStoredChild(older, child.loginId), now)
  const children = newer.children?.map(mergeChild)
  const unlistedKeyBoxes = keepDates(
    unlistKeyBoxes(
      newer.keyBoxes ?? [],
      addKeyBoxes(newer.unlistedKeyBoxes, older.unlistedKeyBoxes),
      older.keyBoxes,
      now
    ),
    older
  )
  const out: LoginStash = {
    ...newer,
    asideChildren: setChildrenAside(
      children ?? [],
      newer.asideChildren?.map(mergeChild),
      older.children,
      older.asideChildren
    ),
    children,
    keyBoxes:
      newer.keyBoxes == null ? undefined : keepDates(newer.keyBoxes, older),
    mnemonicBox: newer.mnemonicBox ?? older.mnemonicBox,
    rootKeyBox: newer.rootKeyBox ?? older.rootKeyBox,
    syncKeyBox: newer.syncKeyBox ?? older.syncKeyBox,
    unlistedKeyBoxes: unlistedKeyBoxes.length > 0 ? unlistedKeyBoxes : undefined
  }
  const asideBoxes = addKeyBoxes(
    newer.asideBoxes,
    setFieldsAside(out, older, now)
  )
  out.asideBoxes = asideBoxes.length > 0 ? asideBoxes : undefined
  out.asideOtpKeys = setOtpKeyAside(out, older, now)
  return out
}

/**
 * Merges a login tree from another device with the one we have stored.
 * A full login replaces any unfinished change this device has, and the other
 * device's unfinished change is not ours to finish, so we set their keys aside.
 */
export function mergeReceivedStash(
  received: LoginStash,
  stored: LoginStash | undefined,
  now: Date = new Date()
): LoginStash {
  const { wipChange, ...rest } = received
  const out = mergeReceivedLogin(rest, stored, now)

  // This is still there if the other device only sent a name:
  if (out.wipChange != null) return out
  return setWipKeysAside(
    setWipKeysAside(out, stored?.wipChange, now),
    wipChange,
    now
  )
}

/**
 * Returns true if all we know about a login is that it exists,
 * from another device or from the server.
 */
function isNameOnly(stash: LoginStash): boolean {
  return stash.loginAuthBox == null && stash.passwordAuthBox == null
}

/**
 * Returns true if this device can open the login, or one below it.
 */
export function hasContents(stash: LoginStash): boolean {
  const { children = [] } = stash
  return !isNameOnly(stash) || children.some(hasContents)
}

/**
 * A full login can't use a child that is just a name, since there is
 * no key to open it with. The next sync will bring the rest.
 */
function findUsableChildren(children: LoginStash[] = []): LoginStash[] {
  return children.filter(child => child.parentBox != null || hasContents(child))
}

function mergeReceivedLogin(
  received: LoginStash,
  stored: LoginStash | undefined,
  now: Date
): LoginStash {
  const children = (received.children ?? []).map(child =>
    mergeReceivedLogin(child, findStoredChild(stored, child.loginId), now)
  )
  if (stored == null) return { ...received, children }

  // If the other device has only sent us the login's name, keep what we have:
  const { username = stored.username } = received
  if (isNameOnly(received)) {
    const usable = isNameOnly(stored) ? children : findUsableChildren(children)
    const allChildren = [
      ...usable,
      ...(setChildrenAside(usable, stored.children) ?? [])
    ]
    return checkSyncToken({
      ...renameStash(stored, username),
      asideChildren: setChildrenAside(
        allChildren,
        stored.asideChildren,
        received.asideChildren
      ),
      children: allChildren
    })
  }

  const keyBoxes = keepDates(addKeyBoxes([], received.keyBoxes), stored)
  const unlisted = unlistKeyBoxes(
    keyBoxes,
    addKeyBoxes(stored.unlistedKeyBoxes, received.unlistedKeyBoxes),
    stored.keyBoxes,
    now
  )
  const unlistedKeyBoxes = keepDates(keepDates(unlisted, stored), received)
  const out: LoginStash = {
    ...received,
    asideChildren: setChildrenAside(
      children,
      stored.children,
      stored.asideChildren,
      received.asideChildren
    ),
    children,
    // This is only about the device it is on. The next answer drops it,
    // unless the device is in duress mode:
    fakePinDisabled: stored.fakePinDisabled,
    keyBoxes,
    leftOutKeys: received.leftOutKeys ?? stored.leftOutKeys,
    mnemonicBox: received.mnemonicBox ?? stored.mnemonicBox,
    rootKeyBox: received.rootKeyBox ?? stored.rootKeyBox,
    syncKeyBox: received.syncKeyBox ?? stored.syncKeyBox,
    unlistedKeyBoxes: unlistedKeyBoxes.length > 0 ? unlistedKeyBoxes : undefined
  }
  out.asideBoxes = setFieldsAside(out, stored, now)
  out.asideOtpKeys = setOtpKeyAside(out, stored, now)
  return checkSyncToken(out)
}

/**
 * Makes sure the next sync gets a full answer if the login has unlisted keys,
 * since only that can tell us if the server counts them.
 */
function checkSyncToken(login: LoginStash): LoginStash {
  const hasUnlistedKeys = (login: LoginStash): boolean =>
    login.unlistedKeyBoxes != null ||
    login.children?.some(hasUnlistedKeys) === true
  return hasUnlistedKeys(login) ? { ...login, syncToken: undefined } : login
}
