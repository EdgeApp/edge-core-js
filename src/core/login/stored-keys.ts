import { base64 } from 'rfc4648'

import { EdgeBox, EdgeKeyBox } from '../../types/server-types'
import { LoginStash } from './login-stash'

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

export interface MergedKeyBoxes {
  keyBoxes: EdgeKeyBox[]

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
  storedStash: LoginStash | undefined
): MergedKeyBoxes {
  const listed = addKeyBoxes([], replyBoxes)

  // Anything stored during the request is newer than the server's answer:
  const oldIds = new Set(startStash?.keyBoxes?.map(getBoxId))
  const newBoxes = (storedStash?.keyBoxes ?? []).filter(
    box => !oldIds.has(getBoxId(box))
  )
  const keyBoxes = addKeyBoxes(listed, newBoxes)
  return {
    keyBoxes,
    keptNew: keyBoxes.length > listed.length
  }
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
 * Finishes creating a login that a sync or another login
 * has already delivered, perhaps without its new keys.
 */
export function mergeCreatedStash(
  stored: LoginStash,
  created: LoginStash | undefined
): LoginStash {
  if (created == null) return stored

  return {
    ...stored,
    keyBoxes: addKeyBoxes(stored.keyBoxes, created.keyBoxes)
  }
}
