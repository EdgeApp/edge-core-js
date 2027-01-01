import { asMaybe } from 'cleaners'
import { base16, base64 } from 'rfc4648'

import { wasCreateKeysPayload } from '../../types/server-cleaners'
import {
  EdgeCreateCurrencyWalletOptions,
  EdgeCurrencyWallet,
  EdgeWalletInfo,
  EdgeWalletInfoFull,
  EdgeWalletStates
} from '../../types/types'
import { decrypt, decryptText, encrypt } from '../../util/crypto/crypto'
import { hmacSha256 } from '../../util/crypto/hashes'
import { utf8 } from '../../util/encoding'
import { changeWalletStates } from '../account/account-files'
import { waitForCurrencyWallet } from '../currency/currency-selectors'
import {
  findCurrencyPluginId,
  getCurrencyTools
} from '../plugins/plugins-selectors'
import { ApiInput } from '../root-pixie'
import { getChildStash } from './login-selectors'
import { LoginStash } from './login-stash'
import { LoginKit, SessionKey, wasEdgeWalletInfo } from './login-types'
import {
  asEdgeStorageKeys,
  createStorageKeys,
  wasEdgeStorageKeys
} from './storage-keys'
import {
  DecryptBox,
  decryptKeyBox,
  getBoxId,
  UnlistedKeyBox
} from './stored-keys'

/**
 * Returns the first keyInfo with a matching type.
 */
export function findFirstKey(
  keyInfos: EdgeWalletInfo[],
  type: string
): EdgeWalletInfo | undefined {
  return keyInfos.find(info => info.type === type)
}

export function makeAccountType(appId: string): string {
  return appId === ''
    ? 'account-repo:co.airbitz.wallet'
    : `account-repo:${appId}`
}

/**
 * Assembles the key metadata structure that is encrypted within a keyBox.
 * @param idKey Used to derive the wallet id. It's usually `dataKey`.
 */
export function makeKeyInfo(
  type: string,
  keys: object,
  idKey?: Uint8Array
): EdgeWalletInfo {
  const hash = hmacSha256(
    utf8.parse(type),
    idKey ?? asEdgeStorageKeys(keys).dataKey
  )
  return { id: base64.stringify(hash), type, keys }
}

/**
 * Assembles all the resources needed to attach new keys to the account.
 * @param allowExisting True if the sync keys were derived deterministically,
 * which implies that duplicate sync keys on the server are not errors,
 * but leftovers from an earlier failed splitting attempt.
 */
export function makeKeysKit(
  ai: ApiInput,
  sessionKey: SessionKey,
  keyInfos: EdgeWalletInfo[],
  allowExisting: boolean = false
): LoginKit {
  // For crash errors:
  ai.props.log.breadcrumb('makeKeysKit', {})

  const { io } = ai.props
  const keyBoxes = keyInfos.map(info => ({
    created: new Date(),
    ...encrypt(
      io,
      utf8.parse(JSON.stringify(wasEdgeWalletInfo(info))),
      sessionKey.loginKey
    )
  }))

  const newSyncKeys: string[] = []
  for (const info of keyInfos) {
    const storageKeys = asMaybe(asEdgeStorageKeys)(info.keys)
    if (storageKeys == null) continue
    newSyncKeys.push(base16.stringify(storageKeys.syncKey).toLowerCase())
  }

  return {
    loginId: sessionKey.loginId,
    server: wasCreateKeysPayload({ allowExisting, keyBoxes, newSyncKeys }),
    serverPath: '/v2/login/keys',
    stash: { keyBoxes }
  }
}

/**
 * Flattens an array of key structures, removing duplicates.
 */
export function mergeKeyInfos(keyInfos: EdgeWalletInfo[]): EdgeWalletInfo[] {
  const out = new Map<string, EdgeWalletInfo>()
  for (const keyInfo of keyInfos) addKeyInfo(out, keyInfo)
  return [...out.values()]
}

/**
 * Adds a key to a collection, or throws if it doesn't agree with what's there.
 */
function addKeyInfo(
  keyInfos: Map<string, EdgeWalletInfo>,
  keyInfo: EdgeWalletInfo
): void {
  const { id, keys, type } = keyInfo
  if (id == null || base64.parse(id).length !== 32) {
    throw new Error(`Key integrity violation: invalid id ${id}`)
  }

  const old = keyInfos.get(id)
  if (old == null) {
    // We haven't seen this id, so insert it:
    keyInfos.set(id, keyInfo)
    return
  }

  // We have already seen this id, so check for conflicts:
  if (old.type !== type) {
    throw new Error(
      `Key integrity violation for ${id}: type ${type} does not match ${old.type}`
    )
  }
  for (const key of Object.keys(keys)) {
    if (old.keys[key] != null && old.keys[key] !== keys[key]) {
      throw new Error(
        `Key integrity violation for ${id}: ${key} keys do not match`
      )
    }
  }

  // Do the update:
  keyInfos.set(id, { id, keys: { ...old.keys, ...keys }, type })
}

/**
 * Decrypts the private keys contained in a login.
 * @param onSkip Receives the reason for each key that does not fit.
 */
export function decryptKeyInfos(
  stash: LoginStash,
  loginKey: Uint8Array,
  decryptBox?: DecryptBox,
  onSkip?: (error: unknown) => void
): EdgeWalletInfo[] {
  const keyInfos = decryptListedKeys(
    stash,
    loginKey,
    decryptBox,
    undefined,
    onSkip
  )
  addUnlistedKeys(
    [{ keyInfos, loginKey, stash }],
    [],
    decryptBox,
    undefined,
    onSkip
  )
  return [...keyInfos.values()].map(fixWalletInfo)
}

/**
 * Decrypts the keys the server has listed, and the ones in the older fields.
 * These still need to go through `fixWalletInfo`.
 * Throws if there is a problem with any of them, except for a mnemonic
 * that does not match its root key, which it skips.
 */
function decryptListedKeys(
  stash: LoginStash,
  loginKey: Uint8Array,
  decryptBox?: DecryptBox,
  onDate: (walletId: string, date?: Date) => void = () => {},
  onSkip: (error: unknown) => void = () => {}
): Map<string, EdgeWalletInfo> {
  const { appId, keyBoxes = [] } = stash

  const legacyKeys: EdgeWalletInfo[] = []

  // BitID wallet:
  const { mnemonicBox, rootKeyBox } = stash
  if (mnemonicBox != null && rootKeyBox != null) {
    const rootKey = decrypt(rootKeyBox, loginKey)
    const infoKey = hmacSha256(rootKey, utf8.parse('infoKey'))
    let mnemonic: string | undefined
    try {
      mnemonic = decryptText(mnemonicBox, infoKey)
    } catch (error: unknown) {
      // The boxes can come from different answers, so they may not match:
      onSkip(error)
    }
    if (mnemonic != null) {
      const keys = { mnemonic, rootKey: base64.stringify(rootKey) }
      legacyKeys.push(makeKeyInfo('wallet:bitid', keys, rootKey))
    }
  }

  // Account settings:
  if (stash.syncKeyBox != null) {
    const syncKey = decrypt(stash.syncKeyBox, loginKey)
    const type = makeAccountType(appId)
    const keys = wasEdgeStorageKeys({ dataKey: loginKey, syncKey })
    legacyKeys.push(makeKeyInfo(type, keys, loginKey))
  }

  // Keys:
  const out = new Map<string, EdgeWalletInfo>()
  for (const info of legacyKeys) addKeyInfo(out, info)
  for (const box of keyBoxes) {
    const info = decryptKeyBox(box, loginKey, decryptBox)
    onDate(info.id, box.created)
    addKeyInfo(out, info)
  }
  return out
}

interface DecryptedLogin {
  /** The keys as they are in the boxes, before `fixWalletInfo`. */
  keyInfos: Map<string, EdgeWalletInfo>
  loginKey: Uint8Array
  stash: LoginStash
}

/**
 * Adds the keys that are not in the server's list to each login.
 * The listed keys always win, so this skips any key that doesn't decrypt,
 * or that doesn't agree with the ones that are already there.
 */
function addUnlistedKeys(
  logins: DecryptedLogin[],
  legacyWalletInfos: EdgeWalletInfo[],
  decryptBox?: DecryptBox,
  onAdd: (
    walletId: string,
    box: UnlistedKeyBox,
    stash: LoginStash
  ) => void = () => {},
  onSkip: (error: unknown) => void = () => {}
): void {
  for (const login of logins) {
    const { keyInfos, loginKey, stash } = login
    for (const box of stash.unlistedKeyBoxes ?? []) {
      try {
        const info = decryptKeyBox(box, loginKey, decryptBox)
        const { id } = info

        // A login can have several boxes for one key, each with a part of it,
        // so merge those before adding any missing values:
        const old = keyInfos.get(id)
        const [merged] = mergeKeyInfos(old == null ? [info] : [old, info])

        // Make sure the result agrees with the other logins. A value can replace
        // `null`, but not the other way around, so the order needs to be
        // the same as in `decryptAllWalletInfos`:
        const copies = legacyWalletInfos.filter(legacy => legacy.id === id)
        for (const other of logins) {
          const copy = other === login ? merged : other.keyInfos.get(id)
          if (copy != null) copies.push(fixWalletInfo(copy))
        }
        mergeKeyInfos(copies)

        keyInfos.set(id, merged)
        onAdd(id, box, stash)
      } catch (error: unknown) {
        onSkip(error)
      }
    }
  }
}

/**
 * Returns all the wallet infos accessible from this login object.
 */
export function decryptAllWalletInfos(
  stashTree: LoginStash,
  sessionKey: SessionKey,
  legacyWalletInfos: EdgeWalletInfo[],
  walletStates: EdgeWalletStates,
  decryptBox?: DecryptBox,
  onUnlisted?: (box: UnlistedKeyBox) => void,
  onSkip?: (error: unknown) => void
): EdgeWalletInfoFull[] {
  // Maps from walletId's to appId's:
  const dates = new Map<string, Date>()
  const appIdMap = new Map<string, string[]>()
  const walletInfos: EdgeWalletInfo[] = [...legacyWalletInfos]

  function addDate(walletId: string, date?: Date): void {
    const created = mergeKeyDate(date, dates.get(walletId))
    if (created != null) dates.set(walletId, created)
  }

  function addAppId(walletId: string, appId: string): void {
    const appIds = appIdMap.get(walletId)
    if (appIds != null) appIds.push(appId)
    else appIdMap.set(walletId, [appId])
  }

  // Navigate to the starting node:
  const stash = getChildStash(stashTree, sessionKey.loginId)

  // Add the legacy wallets first:
  for (const info of legacyWalletInfos) {
    walletInfos.push(info)
    addAppId(info.id, stash.appId)
  }

  const logins: DecryptedLogin[] = []
  function getAllWalletInfosLoop(
    stash: LoginStash,
    loginKey: Uint8Array
  ): void {
    // Add our own walletInfos:
    const keyInfos = decryptListedKeys(
      stash,
      loginKey,
      decryptBox,
      addDate,
      onSkip
    )
    for (const id of keyInfos.keys()) addAppId(id, stash.appId)
    logins.push({ keyInfos, loginKey, stash })

    // Add our children's walletInfos:
    for (const child of stash.children ?? []) {
      if (child.parentBox == null) continue
      getAllWalletInfosLoop(child, decrypt(child.parentBox, loginKey))
    }
  }
  getAllWalletInfosLoop(stash, sessionKey.loginKey)

  // Add the unlisted keys last, once we know all the listed ones:
  addUnlistedKeys(
    logins,
    legacyWalletInfos,
    decryptBox,
    (id, box, stash) => {
      onUnlisted?.(box)
      addDate(id, box.created)
      if (appIdMap.get(id)?.includes(stash.appId) !== true) {
        addAppId(id, stash.appId)
      }
    },
    onSkip
  )
  // This needs to be in the same order as the check in `addUnlistedKeys`:
  for (const { keyInfos } of logins) {
    walletInfos.push(...[...keyInfos.values()].map(fixWalletInfo))
  }

  return mergeKeyInfos(walletInfos).map(info => {
    return {
      appId: getLast(appIdMap.get(info.id) ?? []),
      appIds: appIdMap.get(info.id) ?? [],

      // Defaults to be overwritten:
      archived: false,
      created: dates.get(info.id),
      deleted: false,
      hidden: false,
      sortIndex: walletInfos.length,

      // Copy the `imported` field from the raw keys if it exists
      imported: info.keys.imported,

      // Actual info:
      ...walletStates[info.id],
      ...info
    }
  })
}

/**
 * Finds the unlisted boxes that decrypt, and that agree with the other keys
 * in the login. Listing any other box would stop the login from loading.
 * @param onSkip Receives the reason for each key that does not fit.
 * @returns The ids of the boxes.
 */
export function findUsableBoxes(
  stashTree: LoginStash,
  sessionKey: SessionKey,
  onSkip: (error: unknown) => void
): Set<string> {
  const out = new Set<string>()
  decryptAllWalletInfos(
    stashTree,
    sessionKey,
    [],
    {},
    undefined,
    box => out.add(getBoxId(box)),
    onSkip
  )
  return out
}

/**
 * Upgrades legacy wallet info structures into the new format.
 *
 * Wallets normally have `wallet:pluginId` as their type,
 * but some legacy wallets also put format information into the wallet type.
 * This routine moves the information out of the wallet type into the keys.
 *
 * It also provides some other default values as a historical accident,
 * but the bitcoin plugin can just provide its own fallback values if
 * `format` or `coinType` are missing. Please don't make the problem worse
 * by adding more code here!
 */
export function fixWalletInfo(walletInfo: EdgeWalletInfo): EdgeWalletInfo {
  const { id, keys, type } = walletInfo

  // Wallet types we need to fix:
  const defaults: { [type: string]: object } = {
    // BTC:
    'wallet:bitcoin-bip44': { format: 'bip44', coinType: 0 },
    'wallet:bitcoin-bip49': { format: 'bip49', coinType: 0 },
    // BCH:
    'wallet:bitcoincash-bip32': { format: 'bip32' },
    'wallet:bitcoincash-bip44': { format: 'bip44', coinType: 145 },
    // BCH testnet:
    'wallet:bitcoincash-bip44-testnet': { format: 'bip44', coinType: 1 },
    // BTC testnet:
    'wallet:bitcoin-bip44-testnet': { format: 'bip44', coinType: 1 },
    'wallet:bitcoin-bip49-testnet': { format: 'bip49', coinType: 1 },
    // DASH:
    'wallet:dash-bip44': { format: 'bip44', coinType: 5 },
    // DOGE:
    'wallet:dogecoin-bip44': { format: 'bip44', coinType: 3 },
    // LTC:
    'wallet:litecoin-bip44': { format: 'bip44', coinType: 2 },
    'wallet:litecoin-bip49': { format: 'bip49', coinType: 2 },
    // FTC:
    'wallet:feathercoin-bip49': { format: 'bip49', coinType: 8 },
    'wallet:feathercoin-bip44': { format: 'bip44', coinType: 8 },
    // QTUM:
    'wallet:qtum-bip44': { format: 'bip44', coinType: 2301 },
    // UFO:
    'wallet:ufo-bip49': { format: 'bip49', coinType: 202 },
    'wallet:ufo-bip84': { format: 'bip84', coinType: 202 },
    // XZC:
    'wallet:zcoin-bip44': { format: 'bip44', coinType: 136 },

    // The plugin itself could handle these lines, but they are here
    // as a historical accident. Please don't add more:
    'wallet:bitcoin-testnet': { format: 'bip32' },
    'wallet:bitcoin': { format: 'bip32' },
    'wallet:bitcoincash-testnet': { format: 'bip32' },
    'wallet:litecoin': { format: 'bip32', coinType: 2 },
    'wallet:zcoin': { format: 'bip32', coinType: 136 }
  }

  if (defaults[type] != null) {
    return {
      id,
      keys: { ...defaults[type], ...keys },
      type: type.replace(/-bip[0-9]+/, '')
    }
  }

  return walletInfo
}

export async function makeCurrencyWalletKeys(
  ai: ApiInput,
  walletType: string,
  opts: EdgeCreateCurrencyWalletOptions
): Promise<EdgeWalletInfo> {
  const { importText, keyOptions, keys } = opts

  // Helper function to bundle up the keys:
  function finalizeKeys(newKeys: object, imported?: boolean): EdgeWalletInfo {
    if (imported != null) newKeys = { ...newKeys, imported }
    return fixWalletInfo(
      makeKeyInfo(walletType, {
        ...wasEdgeStorageKeys(createStorageKeys(ai)),
        ...newKeys
      })
    )
  }

  // If we have raw keys, just return those:
  if (keys != null) return finalizeKeys(keys)

  // Grab the currency tools:
  const pluginId = findCurrencyPluginId(
    ai.props.state.plugins.currency,
    walletType
  )
  const tools = await getCurrencyTools(ai, pluginId)

  // If we have text to import, use that:
  if (importText != null) {
    if (tools.importPrivateKey == null) {
      throw new Error('This wallet does not support importing keys')
    }
    return finalizeKeys(
      await tools.importPrivateKey(importText, keyOptions),
      true
    )
  }

  // Derive fresh keys:
  return finalizeKeys(
    await tools.createPrivateKey(walletType, keyOptions),
    false
  )
}

export async function finishWalletCreation(
  ai: ApiInput,
  accountId: string,
  walletId: string,
  opts: EdgeCreateCurrencyWalletOptions
): Promise<EdgeCurrencyWallet> {
  const { enabledTokenIds, fiatCurrencyCode, migratedFromWalletId, name } = opts
  const wallet = await waitForCurrencyWallet(ai, walletId)

  // Write ancillary files to disk:
  if (migratedFromWalletId != null) {
    await changeWalletStates(ai, accountId, {
      [walletId]: { migratedFromWalletId }
    })
  }
  if (name != null) {
    await wallet.renameWallet(name)
  }
  if (fiatCurrencyCode != null) {
    await wallet.setFiatCurrencyCode(fiatCurrencyCode)
  }
  if (enabledTokenIds != null && enabledTokenIds.length > 0) {
    await wallet.changeEnabledTokenIds(enabledTokenIds)
  }

  return wallet
}

function getLast<T>(array: T[]): T {
  return array[array.length - 1]
}

/**
 * Returns the earliest date, or undefined if neither date exists.
 */
function mergeKeyDate(
  a: Date | undefined,
  b: Date | undefined
): Date | undefined {
  if (a == null) return b
  if (b == null) return a
  return new Date(Math.min(a.valueOf(), b.valueOf()))
}
