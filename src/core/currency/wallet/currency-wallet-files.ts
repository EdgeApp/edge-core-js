import { number as currencyFromNumber } from 'currency-codes'
import { Disklet, justFiles, navigateDisklet } from 'disklet'

import { fromEdgeTx } from '../../../types/tx-convert'
import {
  EdgeAssetAction,
  EdgeCurrencyEngineCallbacks,
  EdgeMetadata,
  EdgeMetadataChange,
  EdgeSubscribedAddress,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxAction,
  JsonObject
} from '../../../types/types'
import { makeJsonFile } from '../../../util/file-helpers'
import { filterUndefined } from '../../../util/filter-undefined'
import { snooze } from '../../../util/snooze'
import { fetchAppIdInfo } from '../../account/lobby-api'
import {
  EdgeAccountDatabase,
  findAccountDatabase,
  getAccountDatabase,
  takeSavedEditsWarning
} from '../../db/account-database'
import { EdgeSqlDriver, makeSerializer } from '../../db/db-driver'
import {
  LegacyAssetKeys,
  readDirtyTxMeta,
  readTxMetaDoc,
  readTxMetaEdits,
  saveSyncedTxMetas,
  saveTxMetas,
  TxMetaEdits,
  TxMetaExtras,
  TxMetaWrite
} from '../../db/meta-writer'
import { isEmptyEdits, listFixedParts } from '../../db/saved-edits'
import { findUncopiedFiles, txMetaMirrorConfig } from '../../db/tx-meta-mirror'
import { readTx } from '../../db/tx-query'
import { toApiInput } from '../../root-pixie'
import { RootState } from '../../root-reducer'
import {
  getStorageWalletDisklet,
  getStorageWalletLocalDisklet,
  hashStorageWalletFilename
} from '../../storage/storage-selectors'
import { walletQueue } from './currency-wallet-callbacks'
import {
  asLegacyAddressFile,
  asLegacyMapFile,
  asLegacyTokensFile,
  asLegacyTransactionFile,
  asSeenCheckpointFile,
  asTokensFile,
  asTransactionFile,
  asWalletFiatFile,
  asWalletNameFile,
  asWalletSettingsFile,
  LegacyTransactionFile,
  TransactionAsset,
  TransactionFile
} from './currency-wallet-cleaners'
import { CurrencyWalletInput } from './currency-wallet-pixie'
import { MergedTransaction, TxFileNames } from './currency-wallet-reducer'
import { currencyCodesToTokenIds, uniqueStrings } from './enabled-tokens'
import {
  copySimpleField,
  EXCHANGE_AMOUNT_FIELD,
  listAssetFields,
  mergeMetadata
} from './metadata'
import { isTakingReports } from './tx-report-queue'

const CURRENCY_FILE = 'Currency.json'
const LEGACY_MAP_FILE = 'fixedLegacyFileNames.json'
const LEGACY_TOKENS_FILE = 'EnabledTokens.json'
const SEEN_TX_CHECKPOINT_FILE = 'seenTxCheckpoint.json'
const TOKENS_FILE = 'Tokens.json'
const WALLET_NAME_FILE = 'WalletName.json'
const WALLET_SETTINGS_FILE = 'WalletSettings.json'

const legacyAddressFile = makeJsonFile(asLegacyAddressFile)
const legacyMapFile = makeJsonFile(asLegacyMapFile)
const legacyTokensFile = makeJsonFile(asLegacyTokensFile)
const legacyTransactionFile = makeJsonFile(asLegacyTransactionFile)
const seenCheckpointFile = makeJsonFile(asSeenCheckpointFile)
const tokensFile = makeJsonFile(asTokensFile)
const transactionFile = makeJsonFile(asTransactionFile)
const walletFiatFile = makeJsonFile(asWalletFiatFile)
const walletNameFile = makeJsonFile(asWalletNameFile)
const walletSettingsFile = makeJsonFile(asWalletSettingsFile)

/**
 * Updates the enabled tokens on a wallet.
 */
export async function writeTokensFile(
  input: CurrencyWalletInput,
  detectedTokenIds: string[],
  enabledTokenIds: string[]
): Promise<void> {
  const { state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  await tokensFile.save(disklet, TOKENS_FILE, {
    detectedTokenIds,
    enabledTokenIds
  })
}

/**
 * Converts a LegacyTransactionFile to a TransactionFile.
 */
function fixLegacyFile(
  file: LegacyTransactionFile,
  walletCurrency: string,
  walletFiat: string
): TransactionFile {
  const out: TransactionFile = {
    creationDate: file.state.creationDate,
    currencies: new Map(),
    tokens: new Map(),
    internal: file.state.internal,
    txid: file.state.malleableTxId
  }
  const exchangeAmount: { [currencyCode: string]: number } = {}
  exchangeAmount[walletFiat] = file.meta.amountCurrency
  out.currencies.set(walletCurrency, {
    metadata: {
      bizId: file.meta.bizId,
      category: file.meta.category,
      exchangeAmount,
      name: file.meta.name,
      notes: file.meta.notes
    },
    providerFeeSent: file.meta.amountFeeAirBitzSatoshi.toFixed()
  })

  return out
}

export function deriveFileNameFields(
  state: RootState,
  walletId: string,
  txid: string,
  txDate: number
): { creationDate: number; fileName: string; txidHash: string } {
  const fileNames = state.currency.wallets[walletId].fileNames
  const txidHash: string = hashStorageWalletFilename(state, walletId, txid)
  // Set up the new file:
  const { creationDate = Math.min(txDate, Date.now() / 1000) } =
    fileNames[txidHash] ?? {}
  // Should match `fileNames[txidHash].fileName` if `fileNames[txidHash] != null`:
  const fileName = `${creationDate.toFixed(0)}-${txidHash}.json`
  return {
    creationDate,
    fileName,
    txidHash
  }
}

/**
 * Changes a wallet's name.
 */
export async function renameCurrencyWallet(
  input: CurrencyWalletInput,
  name: string | null
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  await walletNameFile.save(disklet, WALLET_NAME_FILE, {
    walletName: name
  })

  dispatch({
    type: 'CURRENCY_WALLET_NAME_CHANGED',
    payload: { name, walletId }
  })
}

/**
 * Changes a wallet's fiat currency code.
 */
export async function setCurrencyWalletFiat(
  input: CurrencyWalletInput,
  fiatCurrencyCode: string
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  if (!/^iso:/.test(fiatCurrencyCode)) {
    throw new TypeError('Fiat currency codes must start with `iso:`')
  }

  await walletFiatFile.save(disklet, CURRENCY_FILE, {
    fiat: fiatCurrencyCode,
    num: undefined
  })

  dispatch({
    type: 'CURRENCY_WALLET_FIAT_CHANGED',
    payload: { fiatCurrencyCode, walletId }
  })
}

/**
 * Loads the wallet fiat currency file.
 */
export async function loadFiatFile(input: CurrencyWalletInput): Promise<void> {
  const { dispatch, state, walletId, walletState } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  // Taken before the read, so the reducer can tell whether a user
  // change wrote the file after this load had already read it:
  const loadGen = walletState.fiatGen
  const clean = await walletFiatFile.load(disklet, CURRENCY_FILE)
  let fiatCurrencyCode = 'iso:USD'
  if (clean != null) {
    if (clean.fiat != null) {
      fiatCurrencyCode = clean.fiat
    } else if (clean.num != null) {
      const code = currencyFromNumber(`000${clean.num}`.slice(-3))
      if (code != null) fiatCurrencyCode = `iso:${code.code}`
    }
  }

  dispatch({
    type: 'CURRENCY_WALLET_FIAT_CHANGED',
    payload: { fiatCurrencyCode, loadGen, walletId }
  })
}

/**
 * Loads the wallet name file.
 */
export async function loadNameFile(input: CurrencyWalletInput): Promise<void> {
  const { dispatch, state, walletId, walletState } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  // Taken before the read, so the reducer can tell whether a rename
  // wrote the file after this load had already read it:
  const loadGen = walletState.nameGen
  const clean = await walletNameFile.load(disklet, WALLET_NAME_FILE)
  let name: string | null = null
  if (clean == null || clean.walletName == null) {
    // If a wallet has no name file, try to pick a name based on the appId:
    const { appIds = [] } = input.props.walletState.walletInfo

    const appId = appIds.find(appId => appId !== '')
    if (appId != null) {
      const { appName } = await fetchAppIdInfo(toApiInput(input), appId)
      name = appName
    }
  } else {
    name = clean.walletName
  }

  dispatch({
    type: 'CURRENCY_WALLET_NAME_CHANGED',
    payload: {
      name: typeof name === 'string' ? name : null,
      loadGen,
      walletId
    }
  })
}

/**
 * Load the enabled tokens file, with fallback to the legacy file.
 */
export async function loadTokensFile(
  input: CurrencyWalletInput
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  const clean = await tokensFile.load(disklet, TOKENS_FILE)
  if (clean != null) {
    const shortId = walletId.slice(0, 2)
    input.props.log.warn(`enabledTokenIds: ${shortId} loaded modern file`)
    dispatch({
      type: 'CURRENCY_WALLET_LOADED_TOKEN_FILE',
      payload: { walletId: input.props.walletId, ...clean }
    })
    return
  }

  const legacyCurrencyCodes = await legacyTokensFile.load(
    disklet,
    LEGACY_TOKENS_FILE
  )
  if (legacyCurrencyCodes != null) {
    const { accountId, currencyInfo, pluginId } = input.props.walletState

    // This file names currency codes, so converting it needs the token
    // definitions. On a warm login the builtin definitions load in
    // parallel with this block, and an empty map converts every code to
    // nothing: the dispatch below would then replace the cache-seeded
    // list with an empty one and the saver would persist the loss.
    // Wait, exactly as `changeEnabledTokenIds` does:
    const accountState = await toApiInput(input).waitFor(props => {
      if (props.state.currency.wallets[walletId] == null) {
        throw new Error(`Wallet id ${walletId} does not exist in this account`)
      }
      const accountState = props.state.accounts[accountId]
      if (accountState?.builtinTokens[pluginId] != null) return accountState

      // A terminal boot failure means the definitions never arrive:
      if (accountState?.loadFailure != null) throw accountState.loadFailure
    })

    const tokenIds = currencyCodesToTokenIds(
      accountState.builtinTokens[pluginId],
      accountState.customTokens[pluginId],
      currencyInfo,
      legacyCurrencyCodes
    )

    const shortId = walletId.slice(0, 2)
    input.props.log.warn(`enabledTokenIds: ${shortId} loaded legacy file`)
    dispatch({
      type: 'CURRENCY_WALLET_LOADED_TOKEN_FILE',
      payload: {
        walletId: input.props.walletId,
        detectedTokenIds: [],
        enabledTokenIds: tokenIds
      }
    })
    return
  }

  // Both the new and old files are missing or unreadable, so the disk
  // has no list to offer. Leave the enabled list as it is, since it may
  // hold the cache-seeded tokens:
  const shortId = walletId.slice(0, 2)
  input.props.log.warn(`enabledTokenIds: ${shortId} loaded neither file`)
  dispatch({
    type: 'CURRENCY_WALLET_LOADED_TOKEN_FILE',
    payload: {
      walletId: input.props.walletId,
      detectedTokenIds: [],
      enabledTokenIds: undefined
    }
  })
}

/**
 * Loads wallet-specific settings.
 */
export async function loadWalletSettingsFile(
  input: CurrencyWalletInput
): Promise<void> {
  const { dispatch, state, walletId, walletState } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  // Taken before the read, so the reducer can tell whether a user
  // change wrote the file after this load had already read it:
  const loadGen = walletState.walletSettingsGen
  const clean = await walletSettingsFile.load(disklet, WALLET_SETTINGS_FILE)
  dispatch({
    type: 'CURRENCY_WALLET_LOADED_WALLET_SETTINGS_FILE',
    payload: {
      loadGen,
      walletId,
      walletSettings: clean?.walletSettings ?? {}
    }
  })
}

/**
 * Persists wallet settings to disk.
 */
export async function saveWalletSettingsFile(
  input: CurrencyWalletInput,
  walletSettings: JsonObject
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  await saveWalletSettings(disklet, walletSettings)

  dispatch({
    type: 'CURRENCY_WALLET_CHANGED_WALLET_SETTINGS',
    payload: { walletId, walletSettings }
  })
}

export async function saveWalletSettings(
  disklet: Disklet,
  walletSettings: JsonObject
): Promise<void> {
  await walletSettingsFile.save(disklet, WALLET_SETTINGS_FILE, {
    walletSettings
  })
}

/**
 * Loads transaction metadata files.
 */
export async function loadTxFiles(
  input: CurrencyWalletInput,
  txIdHashes: string[]
): Promise<{ [txidHash: string]: TransactionFile }> {
  const { walletId } = input.props
  const disklet = getStorageWalletDisklet(input.props.state, walletId)
  const walletCurrency = input.props.walletState.currencyInfo.currencyCode
  const fileNames = input.props.walletState.fileNames
  const walletFiat = input.props.walletState.fiat

  const out: { [filename: string]: TransactionFile } = {}
  await Promise.all(
    txIdHashes.map(async txidHash => {
      if (fileNames[txidHash] == null) return
      const path = `Transactions/${fileNames[txidHash].fileName}`
      const clean = await legacyTransactionFile.load(disklet, path)
      if (clean == null) return
      out[txidHash] = fixLegacyFile(clean, walletCurrency, walletFiat)
    })
  )
  await Promise.all(
    txIdHashes.map(async txidHash => {
      if (fileNames[txidHash] == null) return
      const path = `transaction/${fileNames[txidHash].fileName}`
      const clean = await transactionFile.load(disklet, path)
      if (clean == null) return
      out[txidHash] = clean
    })
  )

  return out
}

/**
 * Why the disk would not read a transaction's metadata file, if it has one
 * that failed.
 *
 * `loadTxFiles` skips this file the same way it skips one with broken
 * contents, but trying again later can only help with this one.
 */
export async function findTxFileError(
  input: CurrencyWalletInput,
  txidHash: string
): Promise<string | undefined> {
  const { walletId } = input.props
  const disklet = getStorageWalletDisklet(input.props.state, walletId)
  const fileName = input.props.walletState.fileNames[txidHash]?.fileName
  if (fileName == null) return

  for (const path of [`transaction/${fileName}`, `Transactions/${fileName}`]) {
    try {
      const listing = await disklet.list(path)
      if (listing[path] !== 'file') continue
      await disklet.getText(path)
    } catch (error: unknown) {
      return `${path}: ${String(error)}`
    }
  }
}

/**
 * Reads a transaction's metadata file before it is replaced.
 *
 * `error` means there is a file that must not be written over: the disk would
 * not read it, or it holds something this version does not understand. A file
 * that is not even JSON holds nothing to keep, and counts as missing.
 */
async function loadSyncedTxFile(
  input: CurrencyWalletInput,
  fileName: string,
  txidHash: string
): Promise<{ file?: TransactionFile; error?: string }> {
  const { state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)
  const path = `transaction/${fileName}`

  try {
    const listing = await disklet.list(path)
    if (listing[path] !== 'file') {
      return { error: await findTxFileError(input, txidHash) }
    }
    const raw = parseJson(await disklet.getText(path))
    return raw == null ? {} : { file: asTransactionFile(raw) }
  } catch (error: unknown) {
    return { error: `${path}: ${String(error)}` }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (error: unknown) {}
}

/** Says once per copy that some metadata files did not reach their rows. */
export function logTxFileErrors(
  input: CurrencyWalletInput,
  fileErrors: string[]
): void {
  if (fileErrors.length === 0) return
  const { log, walletId } = input.props
  log.warn(
    `${walletId}: ${fileErrors.length} metadata files would not read, starting with ${fileErrors[0]}`
  )
}

/**
 * One queue per wallet for changes to its metadata files, in each context.
 *
 * An edit reads a file, merges into it and writes it back, and the flush
 * writes a file from a row. Two of those at once would each put back what the
 * other had just replaced.
 */
const metadataQueues = new WeakMap<
  object,
  Map<string, ReturnType<typeof makeSerializer>>
>()

export async function queueMetadataChange<T>(
  input: CurrencyWalletInput,
  task: () => Promise<T>
): Promise<T> {
  const { io, walletId } = input.props
  const queues =
    metadataQueues.get(io) ??
    new Map<string, ReturnType<typeof makeSerializer>>()
  metadataQueues.set(io, queues)
  const queue = queues.get(walletId) ?? makeSerializer()
  queues.set(walletId, queue)
  return await queue(task)
}

/**
 * The asset behind each currency code this wallet's older files may use.
 *
 * Two tokens can share a code, and a file keyed by code cannot say which it
 * meant, so an enabled token is preferred and the chain's own asset wins
 * over both.
 */
export function legacyAssetKeys(input: CurrencyWalletInput): LegacyAssetKeys {
  const { accountId, allEnabledTokenIds, currencyInfo, pluginId } =
    input.props.walletState
  const allTokens =
    input.props.state.accounts[accountId]?.allTokens[pluginId] ?? {}

  const out: LegacyAssetKeys = {}
  for (const tokenId of [...Object.keys(allTokens), ...allEnabledTokenIds]) {
    const token = allTokens[tokenId]
    if (token != null) out[token.currencyCode] = tokenId
  }
  out[currencyInfo.currencyCode] = ''
  return out
}

/**
 * Copies metadata files into the database.
 *
 * The sync repo stays authoritative, so a copy that fails is reported and
 * leaves a query with older rows until the next login. Returns false when the
 * rows were not written.
 */
async function mirrorTxMeta(
  input: CurrencyWalletInput,
  writes: TxMetaWrite[]
): Promise<boolean> {
  if (writes.length === 0) return true
  const { accountId } = input.props.walletState

  // A sync can finish after logout, with nothing left to write to:
  const database = findAccountDatabase(input, accountId)
  if (database == null) return false

  const walletId = input.props.walletId
  try {
    await saveSyncedTxMetas(
      database.driver,
      walletId,
      legacyAssetKeys(input),
      writes
    )
    database.changed(writes.map(write => ({ walletId, txid: write.txid })))
    return true
  } catch (error: unknown) {
    input.props.onError(error)
    return false
  }
}

/**
 * Puts edits that never reached a file on top of the file.
 *
 * Another device may have synced its own changes into the file since, so only
 * the fields the edits touched come from here. A field the user cleared is on
 * that list and missing from the edited asset, which clears it in the file.
 */
export function mergeUnsavedFile(
  file: TransactionFile | undefined,
  unsaved: TransactionFile | undefined,
  /** What the unsaved file changed, if that is not all of it. */
  edits?: TxMetaEdits
): TransactionFile | undefined {
  if (file == null) return unsaved
  if (unsaved == null) return file
  if (edits != null) {
    const tokens = new Map([...unsaved.tokens, ...file.tokens])
    for (const [key, fields] of Object.entries(edits.tokens)) {
      const tokenId = key === '' ? null : key
      const asset = unsaved.tokens.get(tokenId)
      if (asset == null) continue
      const synced = file.tokens.get(tokenId)
      tokens.set(
        tokenId,
        synced == null ? asset : copyAssetFields(synced, asset, fields)
      )
    }
    return {
      ...unsaved,
      ...filterUndefined(file),
      savedAction: edits.savedAction
        ? unsaved.savedAction
        : file.savedAction ?? unsaved.savedAction,
      tokens
    }
  }
  return {
    ...file,
    ...filterUndefined(unsaved),
    currencies: new Map([...file.currencies, ...unsaved.currencies]),
    tokens: new Map([...file.tokens, ...unsaved.tokens])
  }
}

/**
 * Adds the fixed parts, the saved action and the assets that a row holds to a
 * file that lacks them. What nobody can edit, such as the secret of a
 * transaction, may be nowhere else. Nor does a list with no edit left prove
 * that the file has the rest, since a save over a row that would not read
 * leaves that out.
 *
 * The file can be newer, so an asset it has stays as it is: a name missing
 * there can be one the user cleared. A legacy file names its assets by currency
 * code. The row has copies of those under token ids, and nothing here can tell
 * them from an asset the file really lacks, so such a file gets none.
 *
 * Returns the same file if it lacks nothing.
 */
export function addRowParts(
  file: TransactionFile,
  row: TransactionFile | undefined
): TransactionFile {
  if (row == null) return file
  const { savedAction } = row
  const parts = { ...listFixedParts(row), ...filterUndefined({ savedAction }) }
  const missing = Object.entries(parts).filter(
    ([name]) => file[name as keyof TransactionFile] == null
  )
  const hasAssets =
    file.currencies.size > 0 ||
    [...row.tokens.keys()].every(tokenId => file.tokens.has(tokenId))
  if (missing.length === 0 && hasAssets) return file
  return {
    ...file,
    ...Object.fromEntries(missing),
    tokens: hasAssets ? file.tokens : new Map([...row.tokens, ...file.tokens])
  }
}

/**
 * Reads the file a metadata row holds, and what the row changed in it, if
 * there is a row.
 *
 * An unsaved row that is gone has nothing left to save. One this version
 * cannot read still holds an edit that exists nowhere else, so it has to stay
 * as it is.
 */
function readRowFile(doc: unknown): {
  file?: TransactionFile
  edits?: TxMetaEdits
  error?: unknown
} {
  if (doc == null) return {}
  try {
    return { file: asTransactionFile(doc), edits: readTxMetaEdits(doc) }
  } catch (error: unknown) {
    return { error }
  }
}

function logUnreadableRow(
  input: CurrencyWalletInput,
  txid: string,
  error: unknown
): void {
  const { log, walletId } = input.props
  log.warn(
    `${walletId.slice(0, 2)}: cannot read the unsaved metadata for ` +
      `${txid}: ${String(error)}`
  )
}

/** Takes the listed fields of one asset from an edited copy of it. */
function copyAssetFields(
  synced: TransactionAsset,
  edited: TransactionAsset,
  fields: string[]
): TransactionAsset {
  const from: EdgeMetadata = edited.metadata ?? {}
  const amounts = new Map(Object.entries(synced.metadata?.exchangeAmount ?? {}))
  const metadata: EdgeMetadata = { ...synced.metadata }
  const out: TransactionAsset = { ...synced, metadata }

  for (const field of fields) {
    if (copySimpleField(metadata, from, field)) continue
    if (field === 'assetAction') out.assetAction = edited.assetAction
    else if (field.startsWith(EXCHANGE_AMOUNT_FIELD)) {
      const fiatCode = field.slice(EXCHANGE_AMOUNT_FIELD.length)
      const amount = from.exchangeAmount?.[fiatCode]
      if (amount == null) amounts.delete(fiatCode)
      else amounts.set(fiatCode, amount)
    }
  }
  metadata.exchangeAmount = Object.fromEntries(amounts)
  return out
}

/**
 * Return the legacy file names in the new format.
 * If they in the legacy format, convert them to the new format
 * and cache them on disk
 */
async function getLegacyFileNames(
  state: RootState,
  walletId: string,
  disklet: Disklet
): Promise<TxFileNames> {
  // Load the cache, if it exists:
  const localDisklet = getStorageWalletLocalDisklet(state, walletId)
  const legacyMap =
    (await legacyMapFile.load(localDisklet, LEGACY_MAP_FILE)) ?? {}

  // Get the real legacy file names:
  const legacyFileNames = justFiles(await disklet.list())

  const newFormatFileNames: TxFileNames = {}
  const missingLegacyFiles: string[] = []
  for (let i = 0; i < legacyFileNames.length; i++) {
    const fileName = legacyFileNames[i]
    const fileNameMap = legacyMap[fileName]
    // If we haven't converted it, then open the legacy file and convert it to the new format
    if (fileNameMap != null) {
      const { timestamp, txidHash } = fileNameMap
      newFormatFileNames[txidHash] = { creationDate: timestamp, fileName }
    } else {
      missingLegacyFiles.push(fileName)
    }
  }
  const convertFileNames = missingLegacyFiles.map(async legacyFileName => {
    const clean = await legacyTransactionFile.load(disklet, legacyFileName)
    if (clean == null) return
    const { creationDate, malleableTxId } = clean.state
    const fileName = legacyFileName
    const txidHash = hashStorageWalletFilename(state, walletId, malleableTxId)
    newFormatFileNames[txidHash] = { creationDate, fileName }
    legacyMap[fileName] = { timestamp: creationDate, txidHash }
  })

  if (convertFileNames.length > 0) {
    await Promise.all(convertFileNames)
    // Cache the new results
    await legacyMapFile
      .save(localDisklet, LEGACY_MAP_FILE, legacyMap)
      .catch(() => {})
  }
  return newFormatFileNames
}

/**
 * Loads transaction metadata file names.
 */
export async function loadTxFileNames(
  input: CurrencyWalletInput
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  // Legacy transactions files:
  const txFileNames: TxFileNames = await getLegacyFileNames(
    state,
    walletId,
    navigateDisklet(disklet, 'Transactions')
  )

  // New transactions files:
  const listing = await navigateDisklet(disklet, 'transaction').list()
  for (const fileName of justFiles(listing)) {
    const prefix = fileName.split('.json')[0]
    const split: string[] = prefix.split('-')
    const [creationDatePart, txidHash] = split
    const creationDate = parseInt(creationDatePart)

    // Create entry in the txFileNames for the txidHash if it doesn't exist
    // or the creation date is older than the existing one
    if (
      txFileNames[txidHash] == null ||
      creationDate < txFileNames[txidHash].creationDate
    ) {
      txFileNames[txidHash] = { creationDate, fileName }
    }
  }

  dispatch({
    type: 'CURRENCY_WALLET_FILE_NAMES_LOADED',
    payload: { txFileNames, walletId }
  })
}

/**
 * Loads address metadata files.
 */
export async function loadAddressFiles(
  input: CurrencyWalletInput
): Promise<void> {
  const { state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  // Save the results to our state:
  const out: string[] = []
  const paths = justFiles(await disklet.list('Addresses'))
  await Promise.all(
    paths.map(async path => {
      const clean = await legacyAddressFile.load(disklet, path)
      if (clean == null) return
      if (clean.address === '' || clean.state.recycleable) return
      out.push(clean.address)
    })
  )

  // Load these addresses into the engine:
  const engine = input.props.walletOutput?.engine
  if (engine != null) await engine.addGapLimitAddresses(out)
}

/**
 * Changes a wallet's metadata.
 */
export async function updateCurrencyWalletTxMetadata(
  input: CurrencyWalletInput,
  txid: string,
  tokenId: EdgeTokenId,
  fakeCallbacks: EdgeCurrencyEngineCallbacks,
  metadataChange?: EdgeMetadataChange,
  assetAction?: EdgeAssetAction,
  savedAction?: EdgeTxAction
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const database = getAccountDatabase(input, input.props.walletState.accountId)
  const { driver } = database

  // Find the currency code:
  const { accountId, currencyInfo, pluginId } = input.props.walletState
  const allTokens = input.props.state.accounts[accountId].allTokens[pluginId]
  const { currencyCode } = tokenId == null ? currencyInfo : allTokens[tokenId]

  // Find the tx:
  if (!hasAsset(input.props.walletState.txs[txid], tokenId)) {
    await loadStoredTx(input, driver, txid, tokenId, currencyCode)
  }
  const tx = input.props.walletState.txs[txid]
  if (tx == null) {
    throw new Error(`Setting metatdata for missing tx ${txid}`)
  }

  // Derive the file name:
  const { creationDate, fileName, txidHash } = deriveFileNameFields(
    state,
    walletId,
    tx.txid,
    tx.date
  )

  const hasChange =
    metadataChange != null || assetAction != null || savedAction != null
  const newFile = await queueMetadataChange(input, async () => {
    const synced = await loadSyncedTxFile(input, fileName, txidHash)
    // Before `settle`, which can end a row that then needs the file's copy:
    if (synced.error != null && !hasChange) return

    // Get the old data if it exists, without what its file has since replaced:
    await database.savedEdits.settle(driver, { walletId, txid })
    const [unsaved] = await readDirtyTxMeta(driver, walletId, txid)
    const {
      file: unsavedFile,
      edits: unsavedEdits,
      error: unsavedError
    } = readRowFile(unsaved?.doc)
    if (unsavedError != null) {
      // This edit would take the place of one that is nowhere else:
      logUnreadableRow(input, txid, unsavedError)
      if (!hasChange) return
      throw new Error(
        `Cannot edit transaction ${txid}: an earlier edit cannot be read`
      )
    }
    let oldFile = mergeUnsavedFile(synced.file, unsavedFile, unsavedEdits)
    if (synced.error != null) {
      // The row has a copy of the file, for readers to see until the edit can
      // be merged into the file itself:
      oldFile ??= readRowFile(await readTxMetaDoc(driver, walletId, txid)).file
    }

    const changeFile = (oldFile?: TransactionFile): TransactionFile => {
      // Merge with old file
      const newFile: TransactionFile = {
        ...oldFile,
        creationDate,
        currencies: new Map(oldFile?.currencies ?? []),
        internal: true,
        tokens: new Map(oldFile?.tokens ?? []),
        txid
      }

      // Migrate the asset data from currencyCode to tokenId:
      const assetData: TransactionAsset = {
        metadata: {},
        ...newFile.currencies.get(currencyCode),
        ...newFile.tokens.get(tokenId)
      }
      newFile.tokens.set(tokenId, assetData)
      newFile.currencies.delete(currencyCode)

      // Make the change:
      if (metadataChange != null) {
        assetData.metadata = mergeMetadata(
          assetData.metadata ?? {},
          metadataChange
        )
      }
      if (assetAction != null) assetData.assetAction = assetAction
      if (savedAction != null) newFile.savedAction = savedAction
      return newFile
    }
    const newFile = changeFile(oldFile)
    const newEdits: TxMetaEdits = {
      tokens: {
        [tokenId ?? '']: listAssetFields(metadataChange, assetAction)
      },
      savedAction: savedAction != null
    }

    // Save the new file, and its row before any event:
    dispatch({
      type: 'CURRENCY_WALLET_FILES_NAMED',
      payload: {
        txFileNames: { [txidHash]: { creationDate, fileName } },
        walletId
      }
    })
    // The list may have been read since the row was settled above:
    const { savedEdits } = database
    const isDoubtful =
      savedEdits.has(walletId, txid) || !savedEdits.isKnown(walletId, txid)
    if (
      unsavedFile != null &&
      isDoubtful &&
      (synced.file != null || synced.error != null)
    ) {
      // The file may be newer than the row, so it gets this change alone:
      return await writeEditPastRow(input, fileName, {
        edits: newEdits,
        file: changeFile(synced.file),
        fileError: synced.error,
        rowEdits: unsavedEdits,
        unsavedFile
      })
    }
    // An unsaved row with no edits listed is new as a whole, and stays so:
    const edits: TxMetaEdits | undefined =
      unsaved != null && unsavedEdits == null
        ? undefined
        : {
            tokens: {
              ...unsavedEdits?.tokens,
              [tokenId ?? '']: uniqueStrings([
                ...(unsavedEdits?.tokens[tokenId ?? ''] ?? []),
                ...newEdits.tokens[tokenId ?? '']
              ])
            },
            savedAction:
              newEdits.savedAction || unsavedEdits?.savedAction === true
          }
    await writeTxMetadataFile(
      input,
      fileName,
      newFile,
      false,
      edits,
      synced.error
    )
    return newFile
  })
  if (newFile == null) return

  // The engine may have reported this transaction again during the save, and
  // part of a long report may not have reached Redux yet:
  const queue = walletQueue(input)
  while (isTakingReports(queue)) await snooze(0)
  const liveTx = input.props.walletState.txs[txid] ?? tx
  if (!hasAsset(liveTx, tokenId)) {
    // Nothing knows an amount for this asset, and reporting one would store
    // it, so only announce the edit:
    database.changed([{ walletId, txid }])
    return
  }
  fakeCallbacks.onTransactions([
    // This method is used to update metadata for existing/seen transactions,
    // so we should always mark the transaction as not new.
    {
      isNew: false,
      transaction: withSavedFile(input, liveTx, newFile, tokenId, currencyCode)
    }
  ])
}

/** True if Redux knows what a transaction did to an asset. */
function hasAsset(
  tx: MergedTransaction | undefined,
  tokenId: EdgeTokenId
): boolean {
  return tx?.nativeAmount.has(tokenId) === true
}

/**
 * Brings one asset of a stored transaction into Redux.
 *
 * Redux only holds what the engine reported this session. An older
 * transaction is in the database alone, and is just as editable. When Redux
 * has the transaction without this asset, the engine's report is the newer
 * one, so only the asset's amounts come from the row.
 */
async function loadStoredTx(
  input: CurrencyWalletInput,
  driver: EdgeSqlDriver,
  txid: string,
  tokenId: EdgeTokenId,
  currencyCode: string
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const stored = await readTx(driver, walletId, txid)
  if (stored == null) return

  const liveTx = input.props.walletState.txs[txid]
  if (!stored.nativeAmounts.has(tokenId)) {
    // The row has no amount for this asset either, and making one up would
    // store it. An asset it does have is enough for the edit to be saved:
    if (liveTx != null || stored.nativeAmounts.size === 0) return
    const [storedId] = stored.nativeAmounts.keys()
    const { accountId, currencyInfo, pluginId } = input.props.walletState
    const allTokens = state.accounts[accountId].allTokens[pluginId]
    const storedInfo = storedId == null ? currencyInfo : allTokens[storedId]
    tokenId = storedId
    currencyCode = storedInfo?.currencyCode ?? storedId ?? ''
  }

  const storedTx = fromEdgeTx(stored, tokenId, currencyCode)
  const tx =
    liveTx == null
      ? storedTx
      : {
          ...toCallbackTransaction(input, liveTx, tokenId, currencyCode),
          chainAssetAction: storedTx.chainAssetAction,
          nativeAmount: storedTx.nativeAmount,
          networkFee: storedTx.networkFee,
          parentNetworkFee: storedTx.parentNetworkFee
        }
  dispatch({
    type: 'CURRENCY_ENGINE_CHANGED_TXS',
    payload: {
      txs: [tx],
      walletId
    }
  })
}

/**
 * The transaction the engine reported, carrying a file just saved for it.
 *
 * Events are read back from the database, where the file's row wins; what
 * goes in here only has to be the engine's transaction with the edit on it,
 * so the change check lets it through and the chain half stays the engine's.
 */
export function withSavedFile(
  input: CurrencyWalletInput,
  tx: MergedTransaction,
  txFile: TransactionFile,
  tokenId: EdgeTokenId,
  currencyCode: string
): EdgeTransaction {
  const callbackTx = toCallbackTransaction(input, tx, tokenId, currencyCode)
  const asset = txFile.tokens.get(tokenId)
  callbackTx.metadata = asset?.metadata ?? {}
  if (asset?.assetAction != null) callbackTx.assetAction = asset.assetAction
  if (txFile.savedAction != null) callbackTx.savedAction = txFile.savedAction
  return callbackTx
}

/** One asset's view of a transaction as Redux holds it. */
function toCallbackTransaction(
  input: CurrencyWalletInput,
  tx: MergedTransaction,
  tokenId: EdgeTokenId,
  currencyCode: string
): EdgeTransaction {
  const { currencyInfo } = input.props.walletState
  return {
    blockHeight: tx.blockHeight,
    chainAction: tx.chainAction,
    chainAssetAction: tx.chainAssetAction.get(tokenId),
    confirmations: tx.confirmations,
    currencyCode,
    date: tx.date,
    feeRateUsed: tx.feeRateUsed,
    isSend: tx.isSend,
    memos: tx.memos,
    metadata: {},
    nativeAmount: tx.nativeAmount.get(tokenId) ?? '0',
    networkFee: tx.networkFee.get(tokenId) ?? '0',
    networkFees: [],
    otherParams: { ...tx.otherParams },
    ourReceiveAddresses: tx.ourReceiveAddresses,
    parentNetworkFee:
      currencyInfo.currencyCode === currencyCode
        ? undefined
        : tx.networkFee.get(null) ?? '0',
    signedTx: tx.signedTx,
    tokenId,
    txid: tx.txid,
    walletId: input.props.walletId
  }
}

/**
 * Sets up metadata for a transaction in-memory without persisting the
 * metadata to disk.
 */
export async function setupNewTxMetadata(
  input: CurrencyWalletInput,
  tx: EdgeTransaction
): Promise<{ txFile: TransactionFile; fileName: string }> {
  const { dispatch, state, walletId } = input.props

  const { creationDate, fileName, txidHash } = deriveFileNameFields(
    state,
    walletId,
    tx.txid,
    tx.date
  )

  // Basic file template:
  const txFile: TransactionFile = {
    txid: tx.txid,
    internal: true,
    creationDate,
    currencies: new Map(),
    feeRateUsed: tx.feeRateUsed,
    tokens: new Map(),
    savedAction: tx.savedAction,
    swap: tx.swapData
  }
  txFile.tokens.set(tx.tokenId, {
    assetAction: tx.assetAction,
    metadata: tx.metadata ?? {},
    nativeAmount: tx.nativeAmount
  })

  // Set up the fee metadata:
  if (tx.networkFeeOption != null) {
    txFile.feeRateRequested =
      tx.networkFeeOption === 'custom'
        ? tx.requestedCustomFee
        : tx.networkFeeOption
  }

  // Set up payees:
  if (tx.spendTargets != null) {
    txFile.payees = tx.spendTargets.map(target => ({
      currency: target.currencyCode,
      address: target.publicAddress,
      amount: target.nativeAmount,
      tag: target.memo
    }))

    // Only write device description if it's a spend
    if (tx.deviceDescription != null)
      txFile.deviceDescription = tx.deviceDescription
  }
  if (typeof tx.txSecret === 'string') txFile.secret = tx.txSecret

  // Save the new file:
  dispatch({
    type: 'CURRENCY_WALLET_FILES_NAMED',
    payload: {
      txFileNames: { [txidHash]: { creationDate, fileName } },
      walletId
    }
  })

  return { fileName, txFile }
}

/**
 * Returns true if a transaction's metadata is on disk,
 * as opposed to only being set up in memory, or not at all.
 */
export async function isTxFileSaved(
  input: CurrencyWalletInput,
  txid: string
): Promise<boolean> {
  const { state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  // We list the files on disk at startup,
  // so a transaction we have no name for has no file:
  const txidHash = hashStorageWalletFilename(state, walletId, txid)
  const fileName = input.props.walletState.fileNames[txidHash]?.fileName
  if (fileName == null) return false

  // A file that will not read is still there, and must not be replaced:
  const { file, error } = await loadSyncedTxFile(input, fileName, txidHash)
  if (file != null || error != null) return true

  // Older wallets keep this name in the legacy folder:
  const legacyFile = await legacyTransactionFile.load(
    disklet,
    `Transactions/${fileName}`
  )
  return legacyFile != null
}

/**
 * Persists metadata for a transaction to disk.
 */
export async function saveTxMetadataFile(
  input: CurrencyWalletInput,
  fileName: string,
  txFile: TransactionFile
): Promise<void> {
  await queueMetadataChange(
    input,
    async () => await writeTxMetadataFile(input, fileName, txFile, true)
  )
}

/**
 * The wallets known to have no metadata waiting for its file, so a quiet sync
 * does not have to search for some.
 *
 * Keyed by the open database, since an earlier login may have left some.
 */
const flushedWallets = new WeakMap<EdgeSqlDriver, Set<string>>()

function getFlushedWallets(driver: EdgeSqlDriver): Set<string> {
  const out = flushedWallets.get(driver) ?? new Set<string>()
  flushedWallets.set(driver, out)
  return out
}

/**
 * Notes what a file has just been given, in a login that cannot use the
 * account's own database. An older edit in there would otherwise replace it.
 */
async function noteOwnSavedEdits(
  input: CurrencyWalletInput,
  database: EdgeAccountDatabase,
  txid: string,
  /** Left out when the file was written as a whole. */
  edits?: TxMetaEdits
): Promise<void> {
  const { walletId } = input.props
  await database.ownSavedEdits
    ?.note({ walletId, txid, edits })
    .catch(error => input.props.onError(error))
}

/** Writes a metadata file and its row, from inside the wallet's queue. */
async function writeTxMetadataFile(
  input: CurrencyWalletInput,
  fileName: string,
  txFile: TransactionFile,
  /** True for a transaction saved as a whole, false for an edit. */
  isWhole: boolean,
  /** What changed in the file, if it is not new as a whole. */
  edits?: TxMetaEdits,
  /** Why the file there now must stay, which leaves the edit in its row. */
  fileError?: string
): Promise<void> {
  const { state, walletId } = input.props
  const { accountId } = input.props.walletState
  const disklet = getStorageWalletDisklet(state, walletId)
  const database = getAccountDatabase(input, accountId)
  const { driver, savedEdits } = database
  const { txid } = txFile

  const saveRow = async (
    file: TransactionFile,
    extras: TxMetaExtras
  ): Promise<void> => {
    if (extras.fileDirty) getFlushedWallets(driver).delete(walletId)
    await saveTxMetas(
      driver,
      walletId,
      legacyAssetKeys(input),
      [{ txid, file }],
      extras
    )
    // Only a row that has the newer edit may stop waiting for the list:
    if (extras.fileDirty) {
      await savedEdits
        .forget({ walletId, txid })
        .catch(error => input.props.onError(error))
    }
  }

  /**
   * Saves a whole transaction when nothing can say what its row holds, which
   * could be an older edit, or one that this version cannot read.
   */
  const saveOverUnknownRow = async (): Promise<void> => {
    const { onError } = input.props
    try {
      await transactionFile.save(disklet, 'transaction/' + fileName, txFile)
    } catch (error: unknown) {
      // The row is the only place left, if what it holds can be read, and so
      // kept:
      const row = await readUnsaved().then(
        doc => readRowFile(doc),
        (error: unknown) => ({ error, file: undefined })
      )
      if (row.error == null) {
        await saveRow(addRowParts(txFile, row.file), {
          fileDirty: true
        }).catch(error => onError(error))
      }
      throw error
    }

    await noteOwnSavedEdits(input, database, txid)
    // Whatever edit is waiting is older than this, now and at the next login:
    getFlushedWallets(driver).delete(walletId)
    await savedEdits.note({ walletId, txid }).catch(error => onError(error))
    await savedEdits
      .settle(driver, { walletId, txid })
      .catch(error => onError(error))
    // This leaves the row alone if it still has something to save:
    await saveSyncedTxMetas(driver, walletId, legacyAssetKeys(input), [
      { txid, file: txFile }
    ]).catch(error => onError(error))
  }

  // `flushDirtyTxMeta` merges the edit into the file once it can be read:
  if (fileError != null) {
    await saveRow(txFile, { fileDirty: true, edits })
    throw new Error(`Cannot read the metadata to change: ${fileError}`)
  }

  // An older edit still waiting for its file has to give way before the file
  // is written. If it stayed, `flushDirtyTxMeta` would later write it over
  // this one, so an edit that cannot replace it is refused:
  const readUnsaved = async (): Promise<unknown> => {
    await savedEdits.settle(driver, { walletId, txid })
    const [unsaved] = await readDirtyTxMeta(driver, walletId, txid)
    return unsaved?.doc
  }
  let unsaved: unknown
  try {
    unsaved = await readUnsaved()
  } catch (error: unknown) {
    // The user can make an edit again, but what comes with a transaction that
    // has been sent is nowhere else, so that has to reach its file:
    if (!isWhole) throw error
    input.props.onError(error)
    await saveOverUnknownRow()
    return
  }
  const { error: unsavedError, file: unsavedFile } = readRowFile(unsaved)
  if (unsavedError != null) {
    // Only a transaction saved as a whole gets here. It has to reach its file,
    // and the row keeps the edit that nothing can read yet:
    logUnreadableRow(input, txid, unsavedError)
    await transactionFile.save(disklet, 'transaction/' + fileName, txFile)
    await noteOwnSavedEdits(input, database, txid)
    await savedEdits
      .note({ walletId, txid })
      .catch(error => input.props.onError(error))
    return
  }
  const file = addRowParts(txFile, unsavedFile)
  if (unsaved != null) await saveRow(file, { fileDirty: true, edits })

  try {
    await transactionFile.save(disklet, 'transaction/' + fileName, file)
  } catch (error) {
    // The database keeps the edit and `flushDirtyTxMeta` retries the file.
    // Losing a user's annotation because a disk write failed once is the
    // outcome worth spending a row on.
    if (unsaved == null) {
      await saveRow(file, { fileDirty: true, edits }).catch(databaseError =>
        input.props.onError(databaseError)
      )
    }
    throw error
  }

  await noteOwnSavedEdits(input, database, txid, edits)
  // If this fails, the next sync brings the file back and writes the row:
  await saveRow(file, { fileDirty: false }).catch(error =>
    input.props.onError(error)
  )
}

/**
 * Saves an edit while nothing can say whether the unsaved row of its
 * transaction is older than the file. The row keeps the rest of its edits,
 * and goes on waiting for the list that says so.
 *
 * An edit that cannot reach the file is refused. In the row, it would have the
 * same doubt over it as the older ones. Returns what readers should see.
 */
async function writeEditPastRow(
  input: CurrencyWalletInput,
  fileName: string,
  opts: {
    edits: TxMetaEdits
    /** The synced file with nothing but this edit made to it. */
    file: TransactionFile
    /** Why the synced file could not be read. */
    fileError?: string
    /** What the row still had to save, if that is not all of it. */
    rowEdits?: TxMetaEdits
    /** What the row holds on its own. */
    unsavedFile: TransactionFile
  }
): Promise<TransactionFile> {
  const { edits, file, fileError, rowEdits, unsavedFile } = opts
  if (fileError != null) {
    throw new Error(`Cannot read the metadata to change: ${fileError}`)
  }
  const { state, walletId } = input.props
  const { txid } = file
  const disklet = getStorageWalletDisklet(state, walletId)
  const database = getAccountDatabase(input, input.props.walletState.accountId)
  const { driver, savedEdits } = database
  const { onError } = input.props

  await transactionFile.save(disklet, 'transaction/' + fileName, file)
  await noteOwnSavedEdits(input, database, txid, edits)

  // This only has to last until the row is done, so it may fail to be stored.
  // A row that is new as a whole has no list of its edits, and what is only in
  // the synced file is not one of them:
  await savedEdits.note({ walletId, txid, edits }).catch(() => undefined)
  const left = savedEdits.subtract(walletId, txid, unsavedFile, rowEdits)
  const out =
    left == null
      ? file
      : mergeUnsavedFile(file, unsavedFile, left.edits) ?? file
  await saveTxMetas(
    driver,
    walletId,
    legacyAssetKeys(input),
    [{ txid, file: out }],
    { fileDirty: left != null, edits: left?.edits }
  ).catch(error => onError(error))
  await savedEdits
    .settle(driver, { walletId, txid })
    .catch(error => onError(error))
  return out
}

/**
 * Retries metadata files whose write failed.
 *
 * Runs after every sync, including one that brings no changes, since that is
 * when the disk is most likely to be working again.
 */
export async function flushDirtyTxMeta(
  input: CurrencyWalletInput,
  /** Called with the transactions that took changes from a synced file. */
  reportMetadata: (txids: string[]) => void
): Promise<void> {
  const { walletId } = input.props
  const { accountId } = input.props.walletState

  // A sync can finish after logout, with nothing left to flush from:
  const database = findAccountDatabase(input, accountId)
  if (database == null) return

  // A list the login could not read may be readable by now:
  const { driver, ownSavedEdits = database.savedEdits } = database
  await ownSavedEdits.read()
  // Or it may be damaged, and then the edits that waited for it go ahead:
  const warning = await takeSavedEditsWarning(ownSavedEdits, driver)
  if (warning != null) input.props.log.warn(warning)

  // With no storage there are no unsaved rows, and asking for some would
  // report the failed open again at every sync:
  if (database.storage === 'none') return

  const flushed = getFlushedWallets(driver)
  if (flushed.has(walletId)) return

  // Marked first, so an edit that fails in the meantime unmarks it again:
  flushed.add(walletId)
  try {
    if (!(await flushTxMetaFiles(input, database, reportMetadata))) {
      flushed.delete(walletId)
    }
  } catch (error: unknown) {
    flushed.delete(walletId)
    throw error
  }
}

/** Returns false if an edit is still waiting for its file. */
async function flushTxMetaFiles(
  input: CurrencyWalletInput,
  database: EdgeAccountDatabase,
  reportMetadata: (txids: string[]) => void
): Promise<boolean> {
  const { state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)
  let saved = true
  // Rows from a damaged database need the account's own list too:
  await database.savedEdits.read()
  for (const { txid } of await readDirtyTxMeta(database.driver, walletId)) {
    await queueMetadataChange(input, async () => {
      // An edit ahead of this one in the queue may have changed the row, or
      // saved the file itself:
      const [row] = await readDirtyTxMeta(database.driver, walletId, txid)
      const {
        file: unsaved,
        edits,
        error: unsavedError
      } = readRowFile(row?.doc)
      // Trying this row again cannot help until the app is updated:
      if (unsavedError != null) logUnreadableRow(input, txid, unsavedError)
      if (unsaved == null) return
      const { fileName, txidHash } = deriveFileNameFields(
        state,
        walletId,
        txid,
        unsaved.creationDate
      )

      // A file that is there but will not read may hold another device's
      // changes, so leave it for a later try:
      const synced = await loadSyncedTxFile(input, fileName, txidHash)
      if (synced.error != null) {
        saved = false
        return
      }
      // The file can be the newer one, for some or all of the edits:
      const { driver, savedEdits } = database
      if (synced.file != null && !savedEdits.isKnown(walletId, txid)) {
        // Nothing says which is newer, so the row waits for a later sync:
        saved = false
        return
      }
      const left = savedEdits.subtract(walletId, txid, unsaved, edits)
      const isSaved =
        left == null || (left.edits != null && isEmptyEdits(left.edits))
      const file =
        isSaved && synced.file != null
          ? addRowParts(synced.file, unsaved)
          : mergeUnsavedFile(synced.file, unsaved, left?.edits) ?? unsaved
      try {
        if (file !== synced.file) {
          await transactionFile.save(disklet, 'transaction/' + fileName, file)
        }
      } catch (error: unknown) {
        // Still broken. The row stays dirty and the next sync tries again.
        saved = false
        input.props.log.warn(
          `${walletId.slice(0, 2)}: cannot save the metadata file for ` +
            `${txid}: ${String(error)}`
        )
        return
      }
      if (!isSaved) {
        await noteOwnSavedEdits(input, database, txid, left?.edits)
      }
      await saveTxMetas(driver, walletId, legacyAssetKeys(input), [
        { txid, file }
      ])
      await savedEdits
        .settle(driver, { walletId, txid })
        .catch(error => input.props.onError(error))
      database.changed([{ walletId, txid }])
      // Readers were told of the edit, but not of what the file adds to it:
      if (synced.file != null) reportMetadata([txid])
    })
  }
  return saved
}

/**
 * Loads the seen transaction checkpoint file for a specific wallet.
 */
export async function loadSeenTxCheckpointFile(
  input: CurrencyWalletInput
): Promise<{
  checkpoint: string | undefined
  subscribedAddresses: EdgeSubscribedAddress[]
}> {
  const { dispatch, state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)
  const rawFileData = await seenCheckpointFile.load(
    disklet,
    SEEN_TX_CHECKPOINT_FILE
  )
  const fileData = rawFileData ?? {
    checkpoint: undefined,
    subscribedAddresses: []
  }
  const checkpoint = fileData.checkpoint
  const subscribedAddresses = fileData.subscribedAddresses ?? []

  if (checkpoint != null) {
    dispatch({
      type: 'CURRENCY_ENGINE_SEEN_TX_CHECKPOINT_CHANGED',
      payload: { checkpoint, walletId }
    })
  }

  if (subscribedAddresses.length > 0) {
    // Convert EdgeSubscribedAddress[] to ChangeServiceSubscription[]
    const subscriptions = subscribedAddresses.map(
      ({ address, checkpoint }) => ({
        address,
        checkpoint,
        status: 'subscribing' as const
      })
    )
    dispatch({
      type: 'CURRENCY_WALLET_LOADED_SUBSCRIBED_ADDRESSES',
      payload: {
        subscribedAddresses: subscriptions,
        walletId
      }
    })
  }

  return { checkpoint, subscribedAddresses }
}

/**
 * Save's the seen transaction checkpoint file for a specific wallet.
 */
export async function saveSeenTxCheckpointFile(
  input: CurrencyWalletInput,
  checkpoint?: string,
  subscribedAddresses?: EdgeSubscribedAddress[]
): Promise<void> {
  const { dispatch, state, walletId } = input.props
  const disklet = getStorageWalletDisklet(state, walletId)

  // Load existing file to preserve subscribed addresses if not provided
  const rawExistingFile = await seenCheckpointFile.load(
    disklet,
    SEEN_TX_CHECKPOINT_FILE
  )
  const existingFile = rawExistingFile ?? {
    checkpoint: undefined,
    subscribedAddresses: []
  }
  const fileData = {
    checkpoint,
    subscribedAddresses:
      subscribedAddresses ?? existingFile.subscribedAddresses ?? []
  }

  if (checkpoint != null) {
    dispatch({
      type: 'CURRENCY_ENGINE_SEEN_TX_CHECKPOINT_CHANGED',
      payload: { checkpoint, walletId }
    })
  }

  await seenCheckpointFile.save(disklet, SEEN_TX_CHECKPOINT_FILE, fileData)
}

/**
 * The transactions whose metadata files a sync changed.
 *
 * This exists because `reloadWalletFiles` used to reload file *names* and
 * never the contents, and `loadTxFiles` is only asked for files the core has
 * no copy of -- so a metadata edit made on another device stayed invisible
 * until the core restarted.
 *
 * Legacy `Transactions/` files are deliberately not matched: they are
 * read-only history, rewritten into the modern path on first load.
 */
export function changedTxidHashes(changes: string[]): string[] {
  const out: string[] = []
  for (const path of changes) {
    const match = /^transaction\/\d+-([^/.]+)\.json$/.exec(path)
    if (match != null) out.push(match[1])
  }
  return out
}

/**
 * Reads the files a sync changed.
 *
 * Returns false when a metadata file did not reach the database.
 */
export async function reloadWalletFiles(
  input: CurrencyWalletInput,
  changes: string[],
  /** Called with the transactions whose metadata changed. */
  reportMetadata: (txids: string[]) => void
): Promise<boolean> {
  if (changes.includes(TOKENS_FILE) || changes.includes(LEGACY_TOKENS_FILE)) {
    await loadTokensFile(input)
  }
  const { hasWalletSettings = false } = input.props.walletState.currencyInfo
  if (hasWalletSettings && changes.includes(WALLET_SETTINGS_FILE)) {
    await loadWalletSettingsFile(input)
  }
  if (changes.includes(CURRENCY_FILE)) {
    await loadFiatFile(input)
  }
  if (changes.includes(WALLET_NAME_FILE)) {
    await loadNameFile(input)
  }
  await loadTxFileNames(input)

  // Re-read the *contents* of changed transaction files, not just their
  // names, and mirror them. A file a sync changed is newer than its row --
  // except where the row is a local edit that never reached a file, which
  // no file can be newer than, and which `flushDirtyTxMeta` below writes
  // out instead:
  const changed = changedTxidHashes(changes)
  const changedTxids: string[] = []
  const fileErrors: string[] = []
  let copied = true
  const { chunkSize } = txMetaMirrorConfig
  for (let start = 0; start < changed.length; start += chunkSize) {
    const chunk = await findUncopiedFiles(
      input,
      changes,
      changed.slice(start, start + chunkSize)
    )
    if (chunk.length === 0) continue

    // In the queue, or an edit saved between the read and the write would
    // have its row replaced by the file from before it. One chunk at a time,
    // so an edit does not wait for all of them:
    await queueMetadataChange(input, async () => {
      const files = await loadTxFiles(input, chunk)
      for (const txidHash of chunk) {
        if (files[txidHash] != null) continue
        const fileError = await findTxFileError(input, txidHash)
        if (fileError != null) fileErrors.push(fileError)
      }
      const writes = Object.keys(files).map(txidHash => ({
        txid: files[txidHash].txid,
        file: files[txidHash]
      }))
      if (await mirrorTxMeta(input, writes)) {
        changedTxids.push(...writes.map(write => write.txid))
      } else {
        copied = false
      }
    })
  }
  logTxFileErrors(input, fileErrors)
  if (fileErrors.length > 0) copied = false

  await loadAddressFiles(input)
  await flushDirtyTxMeta(input, txids => {
    changedTxids.push(...txids)
  }).catch(error => input.props.onError(error))
  reportMetadata(changedTxids)
  return copied
}
