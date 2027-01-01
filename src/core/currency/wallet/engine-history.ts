import { asArray, asJSON, asMaybe, asString } from 'cleaners'

import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTransaction
} from '../../../types/types'
import { snooze } from '../../../util/snooze'
import { findAccountDatabase } from '../../db/account-database'
import { EdgeSqlDriver } from '../../db/db-driver'
import { settingStatement } from '../../db/db-schema'
import { TxWriteQueue } from '../../db/tx-write-queue'
import { upsertWalletRow } from '../../db/wallet-store'
import { walletQueue } from './currency-wallet-callbacks'
import { CurrencyWalletInput } from './currency-wallet-pixie'
import { isTakingReports } from './tx-report-queue'

/** What history reads wait for. */
export interface EngineHistoryStatus {
  /** Every asset that was asked about is in. */
  imported: boolean
  /** Why it is not imported, while the import keeps failing. */
  error?: unknown
  /** The assets that are whole. Left out of an import that covers them all. */
  storedTokenIds?: EdgeTokenId[]
}

/**
 * Adds what one import found to what the ones before it did.
 *
 * Returns the same object if that is nothing, since a new one is a new output
 * and runs the pixies of every wallet.
 */
export function mergeHistoryStatus(
  last: EngineHistoryStatus | undefined,
  status: EngineHistoryStatus
): EngineHistoryStatus {
  if (status.imported && status.storedTokenIds == null) {
    return last?.imported === true && last.storedTokenIds == null
      ? last
      : status
  }
  const storedTokenIds = [
    ...new Set([
      ...(last?.storedTokenIds ?? []),
      ...(status.storedTokenIds ?? [])
    ])
  ]
  if (
    status.imported &&
    last?.imported === true &&
    last.storedTokenIds?.length === storedTokenIds.length
  ) {
    return last
  }
  return { ...status, storedTokenIds }
}

/** True once a read of this asset has nothing left to wait for. */
export function isAssetImported(
  status: EngineHistoryStatus,
  tokenId: EdgeTokenId
): boolean {
  const { imported, storedTokenIds } = status
  return storedTokenIds == null ? imported : storedTokenIds.includes(tokenId)
}

export const engineHistoryConfig = {
  firstRetryMs: 1000,
  maxRetryMs: 30000
}

/** The custom tokens each engine has been given. */
const engineTokens = new WeakMap<EdgeCurrencyEngine, EdgeTokenMap>()

/** Remembers what an engine was given, and returns the tokens it lacked. */
export function noteEngineTokens(
  engine: EdgeCurrencyEngine,
  customTokens: EdgeTokenMap
): string[] {
  const last = engineTokens.get(engine) ?? {}
  if (last === customTokens) return []
  engineTokens.set(engine, customTokens)
  return Object.keys(customTokens).filter(tokenId => last[tokenId] == null)
}

/**
 * The enabled tokens an engine can answer for.
 *
 * A token enabled on another device can arrive before its definition does.
 * Until the engine has that too, it could only answer that there is nothing.
 */
export function findAskableTokenIds(
  input: CurrencyWalletInput,
  engine: EdgeCurrencyEngine
): string[] {
  const { accountId, allEnabledTokenIds, pluginId } = input.props.walletState
  const { allTokens, builtinTokens } = input.props.state.accounts[accountId]
  return allEnabledTokenIds.filter(
    tokenId =>
      allTokens[pluginId]?.[tokenId] != null &&
      (builtinTokens[pluginId]?.[tokenId] != null ||
        engineTokens.get(engine)?.[tokenId] != null)
  )
}

/** The last resync of each wallet, by its queue. They run one at a time. */
const lastResyncs = new WeakMap<TxWriteQueue, Promise<unknown>>()

/** Makes the import wait for a resync, however it ends. */
export function noteResync(
  queue: TxWriteQueue,
  resync: Promise<unknown>
): void {
  lastResyncs.set(
    queue,
    resync.catch(() => {})
  )
}

/**
 * Copying the history an engine already holds into the database.
 *
 * An engine reports a transaction when it changes, so one that keeps its own
 * storage never mentions what it stored before the database existed, or
 * before the database was rebuilt. Without this the wallet would show only
 * what arrives from now on.
 *
 * An engine that has declared tables keeps its transactions in the database
 * and brings its own older files across while it is being created. An engine
 * exists by the time this runs, so all there is to do is note that.
 *
 * This asks again at every start, even once everything is in. A report still
 * waiting for its write at logout is lost, the engine will not repeat it, and
 * comparing the two lists is what finds it. It only adds. An engine may still
 * be loading its list, so an absence proves nothing, and one that drops a
 * transaction reports it as dropped.
 *
 * A resync makes the answers out of date, or puts the rows back if the engine
 * refuses, so this waits for it to end and asks again.
 *
 * Says which assets are in when the engine cannot answer for all of them, and
 * rejects when what it answered has not reached the database.
 */
export async function importEngineHistory(
  input: CurrencyWalletInput,
  engine: EdgeCurrencyEngine,
  callbacks: EdgeCurrencyEngineCallbacks,
  tokenIds: EdgeTokenId[]
): Promise<EngineHistoryStatus> {
  const { walletId } = input.props
  const { accountId, currencyInfo, pluginId } = input.props.walletState
  const { allTokens } = input.props.state.accounts[accountId]

  const database = findAccountDatabase(input, accountId)
  if (database == null) return { imported: true }
  const { driver } = database
  const queue = walletQueue(input)
  let resync: Promise<unknown> | undefined
  while (resync !== lastResyncs.get(queue)) {
    resync = lastResyncs.get(queue)
    await resync
  }
  const { resetCount } = queue
  const startOver = async (): Promise<EngineHistoryStatus> =>
    await importEngineHistory(input, engine, callbacks, tokenIds)

  const row = await readHistoryRow(driver, walletId)
  const answeredTokenIds: EdgeTokenId[] = []
  if (row?.table_version == null) {
    const reported: Array<[EdgeTokenId, EdgeTransaction[]]> = []
    const errors: unknown[] = []
    for (const tokenId of tokenIds) {
      const currencyCode =
        tokenId == null
          ? currencyInfo.currencyCode
          : allTokens[pluginId]?.[tokenId]?.currencyCode
      if (currencyCode == null) continue

      // Older engines look the asset up by `currencyCode`:
      const upgradedCurrency = { currencyCode, tokenId }
      try {
        const txs = await engine.getTransactions(upgradedCurrency)
        if (txs.length > 0) reported.push([tokenId, txs])
        answeredTokenIds.push(tokenId)
      } catch (error: unknown) {
        // The other assets can still be stored:
        errors.push(error)
      }
    }

    // After the engine's answers, so nothing it reported in the meantime
    // looks missing:
    const stored =
      reported.length > 0
        ? await readStoredTxs(driver, walletId)
        : new Map<string, StoredTx>()

    // Part of a long report may not have reached Redux yet:
    while (isTakingReports(queue)) await snooze(0)

    // These lists are older than anything the engine has reported since, and
    // a resync makes all of them out of date:
    if (queue.resetCount !== resetCount) return await startOver()
    const { txs: liveTxs } = input.props.walletState
    for (const [tokenId, txs] of reported) {
      const missing = txs.filter(tx => {
        if (liveTxs[tx.txid]?.nativeAmount.has(tokenId)) return false
        const storedTx = stored.get(tx.txid)
        if (storedTx == null || !storedTx.assets.has(tokenId ?? '')) return true
        // The confirmation itself can be the report that was lost:
        return storedTx.blockHeight <= 0 && tx.blockHeight > 0
      })
      if (missing.length === 0) continue
      callbacks.onTransactions(
        missing.map(transaction => ({ isNew: false, transaction }))
      )
    }

    const storedKeys = asMaybe(asAssetKeys)(row?.imported_assets) ?? []
    const newKeys = answeredTokenIds
      .map(tokenId => tokenId ?? '')
      .filter(key => !storedKeys.includes(key))
    if (
      errors.length === 0 &&
      newKeys.length === 0 &&
      row?.history_imported === 1
    ) {
      return { imported: true, storedTokenIds: answeredTokenIds }
    }
    const settled = await queue.settled()
    if (errors.length > 0) {
      return {
        imported: false,
        error: errors[0],
        storedTokenIds: settled ? answeredTokenIds : []
      }
    }
    if (!settled) {
      throw new Error('The wallet history could not be stored yet')
    }
    if (queue.resetCount !== resetCount) return await startOver()

    // Before the flag, which says that this list can be trusted:
    if (newKeys.length > 0) {
      await driver.exec([
        settingStatement(
          importedAssetsKey(walletId),
          JSON.stringify([...storedKeys, ...newKeys])
        )
      ])
    }
  }

  if (row?.history_imported !== 1) {
    await upsertWalletRow(driver, walletId, { pluginId, historyImported: true })
  }
  return row?.table_version == null
    ? { imported: true, storedTokenIds: answeredTokenIds }
    : { imported: true }
}

interface StoredTx {
  assets: Set<string>
  blockHeight: number
}

/** What the database holds for a wallet, in one pass over its rows. */
async function readStoredTxs(
  driver: EdgeSqlDriver,
  walletId: string
): Promise<Map<string, StoredTx>> {
  const rows = await driver.query<{
    txid: string
    block_height: number | null
    assets: string
  }>(
    `SELECT txid, doc ->> '$.blockHeight' AS block_height,
            (SELECT json_group_array(key)
               FROM json_each(tx_chain.doc, '$.nativeAmounts')) AS assets
       FROM tx_chain
      WHERE wallet_id = ?`,
    [walletId]
  )
  return new Map(
    rows.map(row => [
      row.txid,
      {
        assets: new Set(asAssetKeys(row.assets)),
        blockHeight: row.block_height ?? 0
      }
    ])
  )
}

/**
 * True once the database can answer for the whole history of an asset.
 *
 * Before that, a reader has to wait for the engine, or it would take an
 * import that has not happened yet for a wallet with no transactions. An
 * engine that declares tables does so before it imports, so the tables being
 * there proves nothing. Once it has imported, it has every asset. Any other
 * engine is asked about each token as the user enables it.
 */
export async function isHistoryStored(
  driver: EdgeSqlDriver,
  walletId: string,
  tokenId: EdgeTokenId
): Promise<boolean> {
  const row = await readHistoryRow(driver, walletId)
  if (row?.history_imported !== 1) return false
  if (row.table_version != null) return true
  const assetKeys = asMaybe(asAssetKeys)(row.imported_assets) ?? []
  return assetKeys.includes(tokenId ?? '')
}

/** The setting that lists the assets a wallet's engine has answered for. */
function importedAssetsKey(walletId: string): string {
  return `importedAssets:${walletId}`
}

const asAssetKeys = asJSON(asArray(asString))

interface HistoryRow {
  table_version: number | null
  history_imported: number
  imported_assets: string | null
}

async function readHistoryRow(
  driver: EdgeSqlDriver,
  walletId: string
): Promise<HistoryRow | undefined> {
  const [row] = await driver.query<HistoryRow>(
    `SELECT table_version, history_imported,
            (SELECT value FROM setting WHERE key = ?) AS imported_assets
       FROM wallet WHERE wallet_id = ?`,
    [importedAssetsKey(walletId), walletId]
  )
  return row
}
