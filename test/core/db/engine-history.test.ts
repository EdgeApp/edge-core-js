import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'

import { accountCacheSaverConfig } from '../../../src/core/account/account-cache-saver'
import {
  engineHistoryConfig,
  EngineHistoryStatus,
  isAssetImported,
  mergeHistoryStatus
} from '../../../src/core/currency/wallet/engine-history'
import { TX_SLICE_SIZE } from '../../../src/core/currency/wallet/tx-report-queue'
import { txWriteQueueConfig } from '../../../src/core/db/tx-write-queue'
import {
  EdgeAccount,
  EdgeContext,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyWallet,
  EdgeFakeWorld,
  EdgeTransaction,
  makeFakeEdgeWorld
} from '../../../src/index'
import {
  createEngineGate,
  fakePluginTestConfig,
  fakeTxDatabases
} from '../../fake/fake-currency-plugin'
import { fakeUser } from '../../fake/fake-user'
import { findTestDatabase } from '../../fake/wallet-cache-rows'
import { waitFor } from './db-fixtures'

/**
 * An engine with its own storage reports a transaction when it changes, so
 * what it stored before the database existed has to be asked for.
 */

const quiet = { onLog() {} }

async function login(
  world: EdgeFakeWorld,
  device: string
): Promise<{
  account: EdgeAccount
  context: EdgeContext
  wallet: EdgeCurrencyWallet
}> {
  const context = await world.makeEdgeContext({
    apiKey: '',
    appId: '',
    device,
    plugins: { fakecoin: true }
  })
  const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
  const walletInfo = account.getFirstWalletInfo('wallet:fakecoin')
  if (walletInfo == null) throw new Error('Broken test account')
  const wallet = await account.waitForCurrencyWallet(walletInfo.id)
  return { account, context, wallet }
}

async function waitForTxids(
  wallet: EdgeCurrencyWallet,
  txids: string[],
  tokenId: string | null = null
): Promise<void> {
  let seen: string[] = []
  for (let i = 0; i < 300; ++i) {
    const txs = await wallet.getTransactions({ tokenId })
    seen = txs.map(tx => tx.txid).sort((a, b) => a.localeCompare(b))
    if (seen.join() === txids.join()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  expect(seen).deep.equals(txids)
}

async function historyImported(
  account: EdgeAccount,
  walletId: string
): Promise<boolean> {
  const { driver } = await findTestDatabase(account)
  const [row] = await driver.query<{ history_imported: number }>(
    'SELECT history_imported FROM wallet WHERE wallet_id = ?',
    [walletId]
  )
  return row?.history_imported === 1
}

/** What a read has done after a moment: still waiting, an error, or txids. */
async function peek(
  wallet: EdgeCurrencyWallet,
  tokenId: string | null = null
): Promise<string> {
  return await Promise.race([
    wallet.getTransactions({ tokenId }).then(
      txs => txs.map(tx => tx.txid).join(),
      (error: unknown) => String(error)
    ),
    new Promise<string>(resolve => setTimeout(() => resolve('waiting'), 200))
  ])
}

describe('mergeHistoryStatus', function () {
  const first: EngineHistoryStatus = { imported: true, storedTokenIds: [null] }

  it('keeps the same object when an import finds nothing new', function () {
    const history = mergeHistoryStatus(undefined, first)
    const again = { imported: true, storedTokenIds: [null] }
    expect(mergeHistoryStatus(history, again)).equals(history)

    const all = mergeHistoryStatus(undefined, { imported: true })
    expect(mergeHistoryStatus(all, { imported: true })).equals(all)
  })

  it('adds a new asset to the ones before it', function () {
    const next = mergeHistoryStatus(first, {
      imported: true,
      storedTokenIds: ['badf00d5']
    })
    expect(next).not.equals(first)
    expect(next.storedTokenIds).deep.equals([null, 'badf00d5'])
  })

  it('passes on a failure, and the recovery after it', function () {
    const error = new Error('Offline')
    const failed = mergeHistoryStatus(first, { imported: false, error })
    expect(failed).deep.equals({
      imported: false,
      error,
      storedTokenIds: [null]
    })
    expect(isAssetImported(failed, null)).equals(true)
    expect(isAssetImported(failed, 'badf00d5')).equals(false)

    const recovered = mergeHistoryStatus(failed, first)
    expect(recovered).not.equals(failed)
    expect(recovered).deep.equals(first)
  })
})

describe('engine history', function () {
  beforeEach(function () {
    accountCacheSaverConfig.throttleMs = 50
  })

  afterEach(function () {
    accountCacheSaverConfig.throttleMs = 5000
    fakePluginTestConfig.changeCustomTokensGate = undefined
    fakePluginTestConfig.engineGate = undefined
    fakePluginTestConfig.engineHistory = undefined
    fakePluginTestConfig.failEngineFor = undefined
    fakePluginTestConfig.failGetTransactions = undefined
    fakePluginTestConfig.getTransactionsGate = undefined
    fakePluginTestConfig.onEngineCallbacks = undefined
    fakePluginTestConfig.onEngineOptions = undefined
    fakePluginTestConfig.onGetTransactions = undefined
    fakePluginTestConfig.onResync = undefined
    fakePluginTestConfig.resyncHistory = undefined
    engineHistoryConfig.firstRetryMs = 1000
    txWriteQueueConfig.beforeSave = undefined
    txWriteQueueConfig.firstRetryMs = 1000
    txWriteQueueConfig.maxRetryMs = 30000
  })

  it('stores what the engine already held', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10', date: 1600000000 },
      { txid: 'old2', nativeAmount: '20', date: 1600000100 },
      { txid: 'old3', nativeAmount: '5', tokenId: 'badf00d5' }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    const added: string[] = []
    wallet.on('newTransactions', txs => added.push(...txs.map(tx => tx.txid)))
    try {
      await waitForTxids(wallet, ['old1', 'old2'])

      // Old history is not news, so nothing should announce it:
      expect(added).deep.equals([])

      // An asset is only asked about once it is enabled:
      await wallet.changeEnabledTokenIds(['badf00d5'])
      await waitForTxids(wallet, ['old3'], 'badf00d5')
    } finally {
      await account.logout()
    }
  })

  it('makes the first read wait for the history', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    expect(await first.wallet.getNumTransactions({ tokenId: null })).equals(1)
    const txs = await first.wallet.getTransactions({ tokenId: null })
    expect(txs.map(tx => tx.txid)).deep.equals(['old1'])
    await new Promise(resolve => setTimeout(resolve, 200))
    await first.account.logout()

    // Once stored, a read needs no engine at all:
    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    const next = await login(world, 'phone')
    try {
      const stored = await next.wallet.getTransactions({ tokenId: null })
      expect(stored.map(tx => tx.txid)).deep.equals(['old1'])
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  })

  it('forgets every stored transaction on a resync', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await waitForTxids(wallet, ['old1'])
      await wallet.resyncBlockchain()
      expect(await wallet.getTransactions({ tokenId: null })).deep.equals([])
    } finally {
      await account.logout()
    }
  })

  it('keeps every transaction when the engine refuses to resync', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await waitForTxids(wallet, ['old1'])
      const before = await wallet.getTransactions({ tokenId: null })

      fakePluginTestConfig.failResync = true
      const error = await wallet.resyncBlockchain().then(
        () => undefined,
        (error: unknown) => error
      )
      expect(String(error)).contains('not implemented')
      const after = await wallet.getTransactions({ tokenId: null })
      expect(after.map(tx => tx.txid)).deep.equals(['old1'])
      expect(after[0].nativeAmount).equals(before[0].nativeAmount)

      // A resync that works afterwards leaves nothing behind to put back:
      fakePluginTestConfig.failResync = undefined
      await wallet.resyncBlockchain()
      fakePluginTestConfig.failResync = true
      await wallet.resyncBlockchain().catch((error: unknown) => {
        expect(String(error)).contains('not implemented')
      })
      expect(await wallet.getTransactions({ tokenId: null })).deep.equals([])
    } finally {
      fakePluginTestConfig.failResync = undefined
      await account.logout()
    }
  })

  it('keeps a waiting report when the engine refuses to resync', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await waitForTxids(wallet, ['old1'])
      let failures = 0
      txWriteQueueConfig.beforeSave = () => {
        ++failures
        throw new Error('Disk full')
      }
      await account.currencyConfig.fakecoin.changeUserSettings({
        txs: { new1: { nativeAmount: '25' } }
      })
      await waitFor(async () => failures > 0)
      const added: string[] = []
      wallet.on('newTransactions', txs => added.push(...txs.map(tx => tx.txid)))

      // The database works again by the time the engine refuses:
      txWriteQueueConfig.beforeSave = undefined
      fakePluginTestConfig.failResync = true
      expect(await wallet.resyncBlockchain().catch(String)).contains(
        'not implemented'
      )
      await waitForTxids(wallet, ['new1', 'old1'])
      await waitFor(async () => added.includes('new1'))
    } finally {
      fakePluginTestConfig.failResync = undefined
      await account.logout()
    }
  })

  it('runs overlapping resyncs one after another', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await waitForTxids(wallet, ['old1'])

      // The first works and the second refuses. Interleaved, the first would
      // throw away the rows the second has to put back:
      const events: string[] = []
      const gate = createEngineGate()
      let count = 0
      fakePluginTestConfig.onResync = async () => {
        const id = ++count
        events.push(`start ${id}`)
        if (id === 1) {
          await gate.gate
          await account.currencyConfig.fakecoin.changeUserSettings({
            txs: { new1: { nativeAmount: '25' } }
          })
        }
        events.push(`end ${id}`)
        if (id === 2) throw new Error('Refused')
      }
      const first = wallet.resyncBlockchain()
      const second = wallet.resyncBlockchain().catch(String)
      await waitFor(async () => events.length > 0)
      await new Promise(resolve => setTimeout(resolve, 50))
      gate.release()
      await first
      expect(await second).includes('Refused')
      expect(events).deep.equals(['start 1', 'end 1', 'start 2', 'end 2'])
      await waitForTxids(wallet, ['new1'])
    } finally {
      await account.logout()
    }
  })

  /** Makes the next deletes of the rows a resync set aside fail. */
  async function failAsideDeletes(
    account: EdgeAccount,
    count: number
  ): Promise<{ failed: () => number; rows: () => Promise<string[]> }> {
    const { driver } = await findTestDatabase(account)
    const { batch } = driver
    let failed = 0
    driver.batch = async statements => {
      const isDelete =
        statements.length === 1 &&
        statements[0].sql.includes('DELETE FROM tx_aside')
      if (isDelete && failed < count) {
        ++failed
        throw new Error('The fake disk is full')
      }
      return await batch(statements)
    }
    return {
      failed: () => failed,
      rows: async () => {
        const rows = await driver.query<{ txid: string }>(
          'SELECT txid FROM tx_aside'
        )
        return rows.map(row => row.txid)
      }
    }
  }

  it('drops the old rows later if a resync could not', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    await waitForTxids(first.wallet, ['old1'])
    const walletId = first.wallet.id
    await waitFor(
      async () => await historyImported(first.account, walletId),
      'the history import'
    )

    // The first try and one retry both fail:
    txWriteQueueConfig.firstRetryMs = 20
    const aside = await failAsideDeletes(first.account, 2)
    await first.wallet.resyncBlockchain()
    expect(await aside.rows()).deep.equals(['old1'])
    await waitFor(
      async () => (await aside.rows()).length === 0,
      'the old rows to go'
    )
    expect(aside.failed()).equals(2)
    await new Promise(resolve => setTimeout(resolve, 200))
    await first.account.logout()

    // So the next login has nothing to put back:
    fakePluginTestConfig.engineHistory = undefined
    const next = await login(world, 'phone')
    try {
      expect(await next.wallet.getTransactions({ tokenId: null })).deep.equals(
        []
      )
    } finally {
      await next.account.logout()
    }
  })

  it('stops trying to drop the old rows at logout', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    await waitForTxids(wallet, ['old1'])

    txWriteQueueConfig.firstRetryMs = 10
    txWriteQueueConfig.maxRetryMs = 10
    const aside = await failAsideDeletes(account, Infinity)
    await wallet.resyncBlockchain()
    await waitFor(() => aside.failed() > 2, 'some retries')
    await account.logout()

    // One may have been under way already:
    await new Promise(resolve => setTimeout(resolve, 50))
    const failed = aside.failed()
    await new Promise(resolve => setTimeout(resolve, 200))
    expect(aside.failed()).equals(failed)
  })

  it('does not put back rows an earlier resync left', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await waitForTxids(wallet, ['old1'])
      txWriteQueueConfig.firstRetryMs = 5000
      const aside = await failAsideDeletes(account, 1)
      await wallet.resyncBlockchain()
      expect(await aside.rows()).deep.equals(['old1'])

      // The next one is refused, and restores only what it took itself:
      fakePluginTestConfig.failResync = true
      expect(await wallet.resyncBlockchain().catch(String)).contains(
        'not implemented'
      )
      expect(await wallet.getTransactions({ tokenId: null })).deep.equals([])
      expect(await aside.rows()).deep.equals([])
    } finally {
      fakePluginTestConfig.failResync = undefined
      await account.logout()
    }
  })

  it('reports rows that only a second refused resync puts back', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await waitForTxids(wallet, ['old1'])
      const database = await findTestDatabase(account)
      const { driver } = database
      const { batch } = driver
      driver.batch = async statements => {
        if (statements[0].sql.includes('FROM tx_aside')) {
          driver.batch = batch
          throw new Error('CHECK constraint failed: doc')
        }
        return await batch(statements)
      }
      fakePluginTestConfig.failResync = true
      await wallet.resyncBlockchain().catch(() => {})
      expect(await wallet.getTransactions({ tokenId: null })).deep.equals([])

      // The first one tells its listeners of the rows it took, after a moment:
      const changed: string[] = []
      database.onChanged(refs => changed.push(...refs.map(ref => ref.txid)))
      await waitFor(() => changed.includes('old1'), 'the first change')
      changed.length = 0
      await wallet.resyncBlockchain().catch(() => {})
      await waitForTxids(wallet, ['old1'])
      await waitFor(() => changed.includes('old1'), 'the change')
    } finally {
      fakePluginTestConfig.failResync = undefined
      await account.logout()
    }
  })

  it('puts the rows back after the app stops during a resync', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    await waitForTxids(first.wallet, ['old1'])
    const walletId = first.wallet.id
    await waitFor(async () => await historyImported(first.account, walletId))

    // The engine never gets as far as forgetting anything:
    let started = false
    fakePluginTestConfig.onResync = async () => {
      started = true
      await new Promise(() => {})
    }
    first.wallet.resyncBlockchain().catch(() => {})
    await waitFor(async () => started)
    expect(await peek(first.wallet)).equals('')
    await new Promise(resolve => setTimeout(resolve, 200))
    await first.account.logout()

    // It has nothing new to say about the transaction either:
    fakePluginTestConfig.engineHistory = undefined
    fakePluginTestConfig.onResync = undefined
    const next = await login(world, 'phone')
    try {
      expect(await peek(next.wallet)).equals('old1')
      const { driver } = await findTestDatabase(next.account)
      expect(await driver.query('SELECT txid FROM tx_aside')).deep.equals([])
    } finally {
      await next.account.logout()
    }
  })

  it('drops a list the engine made before a resync', async function () {
    this.timeout(15000)
    const list = createEngineGate()
    fakePluginTestConfig.getTransactionsGate = list.gate
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      expect(await peek(wallet)).equals('waiting')
      await wallet.resyncBlockchain()
      list.release()
      await new Promise(resolve => setTimeout(resolve, 200))
      const { driver } = await findTestDatabase(account)
      expect(
        await driver.query('SELECT txid FROM tx_chain WHERE wallet_id = ?', [
          wallet.id
        ])
      ).deep.equals([])
    } finally {
      list.release()
      await account.logout()
    }
  })

  it('stores the list after a resync the engine refuses', async function () {
    this.timeout(15000)
    const list = createEngineGate()
    fakePluginTestConfig.getTransactionsGate = list.gate
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    const refusal = createEngineGate()
    try {
      expect(await peek(wallet)).equals('waiting')

      // The list arrives while the engine is still deciding:
      let started = false
      fakePluginTestConfig.onResync = async () => {
        started = true
        await refusal.gate
      }
      const resync = wallet.resyncBlockchain().catch(String)
      await waitFor(() => started, 'the resync')
      list.release()
      expect(await peek(wallet)).equals('waiting')
      expect(await historyImported(account, wallet.id)).equals(false)

      refusal.fail(new Error('Refused'))
      expect(await resync).includes('Refused')
      const txs = await wallet.getTransactions({ tokenId: null })
      expect(txs.map(tx => tx.txid)).deep.equals(['old1'])
    } finally {
      list.release()
      await account.logout()
    }
  })

  for (const refuses of [false, true]) {
    const outcome = refuses ? 'the engine refuses' : 'works'
    it(`asks again after a resync during its write that ${outcome}`, async function () {
      this.timeout(15000)
      const list = createEngineGate()
      const write = createEngineGate()
      fakePluginTestConfig.getTransactionsGate = list.gate
      const tokenId = 'badf00d5'
      fakePluginTestConfig.engineHistory = [
        { txid: 'old1', nativeAmount: '10', tokenId }
      ]
      fakePluginTestConfig.resyncHistory = [
        { txid: 'new1', nativeAmount: '25', tokenId }
      ]
      const asked = new Map<string, number>()
      const countAsked = (): number => asked.get(wallet.id) ?? 0
      fakePluginTestConfig.onGetTransactions = walletId => {
        asked.set(walletId, (asked.get(walletId) ?? 0) + 1)
      }
      let resyncing = false
      const world = await makeFakeEdgeWorld([fakeUser], {
        onLog(event) {
          if (event.message.includes('resyncBlockchain')) resyncing = true
        }
      })
      const { account, wallet } = await login(world, 'phone')
      try {
        // The engine starts during the first import, which makes for a second.
        // After that, only a new token does, so nothing else can ask again:
        expect(await peek(wallet)).equals('waiting')
        expect(countAsked()).equals(1)
        list.release()
        await waitFor(() => countAsked() === 2, 'the second import')

        // The import of a new token waits for its list to be written:
        const { driver } = await findTestDatabase(account)
        const { batch } = driver
        let writing = false
        driver.batch = async statements => {
          const isImport = statements.some(
            ({ params, sql }) =>
              sql.includes('INTO tx_chain') &&
              Array.isArray(params) &&
              params[0] === wallet.id
          )
          if (isImport && !writing) {
            writing = true
            await write.gate
          }
          return await batch(statements)
        }
        await wallet.changeEnabledTokenIds([tokenId])
        await waitFor(() => writing, 'the write')
        expect(countAsked()).equals(3)
        fakePluginTestConfig.onResync = async () => {
          if (refuses) throw new Error('Refused')
        }
        const resync = wallet.resyncBlockchain().then(() => 'done', String)
        await waitFor(() => resyncing, 'the resync')
        write.release()
        expect(await resync).includes(refuses ? 'Refused' : 'done')

        await waitForTxids(wallet, [refuses ? 'old1' : 'new1'], tokenId)
        expect(countAsked()).equals(4)
      } finally {
        list.release()
        write.release()
        await account.logout()
      }
    })
  }

  it('keeps a live report over the older list', async function () {
    this.timeout(15000)
    const list = createEngineGate()
    fakePluginTestConfig.getTransactionsGate = list.gate
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10', blockHeight: 100 }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      expect(await peek(wallet)).equals('waiting')

      // The chain drops the block, and the engine says so before its list,
      // which still has the transaction confirmed, arrives:
      await account.currencyConfig.fakecoin.changeUserSettings({
        txs: { old1: { nativeAmount: '25', blockHeight: 0 } }
      })
      const { driver } = await findTestDatabase(account)
      await waitFor(async () => {
        const rows = await driver.query(
          'SELECT txid FROM tx_chain WHERE wallet_id = ?',
          [wallet.id]
        )
        return rows.length === 1
      })
      list.release()
      await waitFor(async () => await historyImported(account, wallet.id))
      const [tx] = await wallet.getTransactions({ tokenId: null })
      expect(tx.nativeAmount).equals('25')
      expect(tx.blockHeight).equals(0)
    } finally {
      list.release()
      await account.logout()
    }
  })

  it('keeps the end of a long report over the older list', async function () {
    this.timeout(60000)
    const list = createEngineGate()
    fakePluginTestConfig.getTransactionsGate = list.gate
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10', blockHeight: 100 }
    ]
    const engines = new Map<string, EdgeCurrencyEngineCallbacks>()
    fakePluginTestConfig.onEngineCallbacks = (walletId, callbacks) => {
      engines.set(walletId, callbacks)
    }
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      expect(await peek(wallet)).equals('waiting')

      // The news about the transaction is still on its way to Redux when the
      // list arrives:
      const makeTx = (txid: string, nativeAmount: string): EdgeTransaction => ({
        blockHeight: 0,
        currencyCode: 'FAKE',
        date: 1600000000,
        isSend: false,
        memos: [],
        nativeAmount,
        networkFee: '0',
        networkFees: [],
        ourReceiveAddresses: [],
        signedTx: '',
        tokenId: null,
        txid,
        walletId: wallet.id
      })
      const txs: EdgeTransaction[] = []
      for (let i = 0; i < 5 * TX_SLICE_SIZE; ++i) txs.push(makeTx(`t${i}`, '1'))
      txs.push(makeTx('old1', '25'))
      engines.get(wallet.id)?.onTransactionsChanged(txs)
      list.release()
      for (let i = 0; i < 3000; ++i) {
        if (await historyImported(account, wallet.id)) break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const found = await wallet.getTransactions({ tokenId: null })
      const tx = found.find(tx => tx.txid === 'old1')
      expect(found.length).equals(txs.length)
      expect(tx?.nativeAmount).equals('25')
      expect(tx?.blockHeight).equals(0)
    } finally {
      list.release()
      await account.logout()
    }
  })

  it('returns the details an engine keeps in memory', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10', otherParams: { nonce: 7 } }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      const [tx] = await wallet.getTransactions({ tokenId: null })
      expect(tx.otherParams).deep.equals({ nonce: 7 })
    } finally {
      await account.logout()
    }
  })

  it('remembers only the explorer path across logins', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [
      {
        txid: 'old1',
        nativeAmount: '10',
        otherParams: { explorerPath: 'transfer/1-2', secret: 'key' }
      }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    await waitForTxids(first.wallet, ['old1'])
    const walletId = first.wallet.id
    await waitFor(async () => await historyImported(first.account, walletId))
    await first.account.logout()

    const next = await login(world, 'phone')
    try {
      const [tx] = await next.wallet.getTransactions({ tokenId: null })
      expect(tx.otherParams).deep.equals({ explorerPath: 'transfer/1-2' })
    } finally {
      await next.account.logout()
    }
  })

  it('leaves transactions already stored alone', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    await waitForTxids(first.wallet, ['old1'])
    await first.account.logout()

    // The next engine claims something else about it. The row wins, since an
    // engine reports its real changes:
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '999' },
      { txid: 'old2', nativeAmount: '20' }
    ]
    const next = await login(world, 'phone')
    try {
      await waitForTxids(next.wallet, ['old1', 'old2'])
      const txs = await next.wallet.getTransactions({ tokenId: null })
      expect(txs.find(tx => tx.txid === 'old1')?.nativeAmount).equals('10')
    } finally {
      await next.account.logout()
    }
  })

  it('does not ask an engine that keeps its own tables', async function () {
    this.timeout(15000)
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    const txDatabase = fakeTxDatabases.get(first.wallet.id)
    await txDatabase?.defineTables({
      version: 1,
      tables: { thing: { key: ['id'] } }
    })
    await first.account.logout()

    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const next = await login(world, 'phone')
    try {
      await new Promise(resolve => setTimeout(resolve, 200))
      const { driver } = await findTestDatabase(next.account)
      expect(
        await driver.query('SELECT txid FROM tx_chain WHERE wallet_id = ?', [
          next.wallet.id
        ])
      ).deep.equals([])
    } finally {
      await next.account.logout()
    }
  })
  it('waits for the import of an engine that keeps its own tables', async function () {
    this.timeout(15000)
    const world = await makeFakeEdgeWorld([fakeUser], quiet)

    // A login that caches the wallet, but cannot store its history:
    fakePluginTestConfig.failGetTransactions = true
    const cold = await login(world, 'phone')
    await new Promise(resolve => setTimeout(resolve, 200))
    await cold.account.logout()
    fakePluginTestConfig.failGetTransactions = undefined

    // The engine declares its tables, then is still importing its files:
    const importing = createEngineGate()
    fakePluginTestConfig.engineGate = importing.gate
    const declared: Array<Promise<unknown>> = []
    fakePluginTestConfig.onEngineOptions = (walletId, opts) => {
      if (opts.txDatabase == null) return
      declared.push(
        opts.txDatabase.defineTables({
          version: 1,
          tables: { thing: { key: ['id'] } }
        })
      )
    }
    const first = await login(world, 'phone')
    const walletId = first.wallet.id
    await waitFor(async () => declared.length > 0)
    await Promise.all(declared)
    expect(await peek(first.wallet)).equals('waiting')
    expect(await historyImported(first.account, walletId)).equals(false)

    // An import that fails leaves the history unread, now and next time:
    importing.fail(new Error('Import exploded'))
    expect(await peek(first.wallet)).includes('Import exploded')
    expect(await historyImported(first.account, walletId)).equals(false)
    await new Promise(resolve => setTimeout(resolve, 200))
    await first.account.logout()

    // An engine that loads has finished its import:
    fakePluginTestConfig.engineGate = undefined
    const second = await login(world, 'phone')
    expect(await peek(second.wallet)).equals('')
    expect(await historyImported(second.account, walletId)).equals(true)
    await new Promise(resolve => setTimeout(resolve, 200))
    await second.account.logout()

    // From then on a read needs no engine, even one that never loads:
    fakePluginTestConfig.failEngineFor = walletId
    const third = await login(world, 'phone')
    try {
      expect(await peek(third.wallet)).equals('')
    } finally {
      await third.account.logout()
    }
  })

  it('rejects a read while the engine cannot answer, then recovers', async function () {
    this.timeout(15000)
    engineHistoryConfig.firstRetryMs = 20
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    fakePluginTestConfig.failGetTransactions = true
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      expect(await peek(wallet)).includes('cannot list its transactions')
      expect(await historyImported(account, wallet.id)).equals(false)

      fakePluginTestConfig.failGetTransactions = undefined
      await waitFor(async () => await historyImported(account, wallet.id))
      expect(await peek(wallet)).equals('old1')
    } finally {
      await account.logout()
    }
  })

  it('reads the other assets while the engine cannot answer for one', async function () {
    this.timeout(15000)
    engineHistoryConfig.firstRetryMs = 20
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10' },
      { txid: 'old2', nativeAmount: '5', tokenId: 'badf00d5' }
    ]
    fakePluginTestConfig.failGetTransactions = true
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    const readToken = async (): Promise<string> =>
      await wallet.getTransactions({ tokenId: 'badf00d5' }).then(
        txs => txs.map(tx => tx.txid).join(),
        (error: unknown) => String(error)
      )
    try {
      await wallet.changeEnabledTokenIds(['badf00d5'])
      fakePluginTestConfig.failGetTransactions = { tokenId: 'badf00d5' }
      await waitFor(async () => (await peek(wallet)) === 'old1')
      expect(await wallet.getNumTransactions({ tokenId: null })).equals(1)

      // The one that failed is an error, not an empty list, and the import
      // is not done:
      expect(await readToken()).includes('cannot list its transactions')
      expect(await historyImported(account, wallet.id)).equals(false)

      fakePluginTestConfig.failGetTransactions = undefined
      await waitFor(async () => await historyImported(account, wallet.id))
      expect(await readToken()).equals('old2')
    } finally {
      await account.logout()
    }
  })

  it('makes the first read of a new token wait for its history', async function () {
    this.timeout(15000)
    engineHistoryConfig.firstRetryMs = 20
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10' },
      { txid: 'old2', nativeAmount: '5', tokenId: 'badf00d5' }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    await waitForTxids(first.wallet, ['old1'])

    // A token the engine is never asked about has nothing to wait for:
    expect(await peek(first.wallet, 'badf00d5')).equals('')

    // The engine takes a while to answer for the new token, and the rest of
    // the wallet reads as before:
    const list = createEngineGate()
    fakePluginTestConfig.getTransactionsGate = list.gate
    await first.wallet.changeEnabledTokenIds(['badf00d5'])
    expect(await peek(first.wallet, 'badf00d5')).equals('waiting')
    expect(await peek(first.wallet)).equals('old1')
    list.release()
    await waitFor(
      async () => (await peek(first.wallet, 'badf00d5')) === 'old2',
      'the token history'
    )
    await new Promise(resolve => setTimeout(resolve, 200))
    await first.account.logout()

    // Once stored, neither needs an engine:
    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    const next = await login(world, 'phone')
    try {
      expect(await peek(next.wallet)).equals('old1')
      expect(await peek(next.wallet, 'badf00d5')).equals('old2')
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  })

  it('asks about a token again once it has a definition', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10' },
      { txid: 'old2', nativeAmount: '5', tokenId: 'c0ffee' }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    const config = account.currencyConfig.fakecoin
    const coffee = {
      currencyCode: 'COFFEE',
      denominations: [{ multiplier: '1000', name: 'COFFEE' }],
      displayName: 'Coffee Token',
      networkLocation: { contractAddress: '0xC0FFEE' }
    }
    try {
      await waitForTxids(wallet, ['old1'])

      // Enabled from another device, whose definition has yet to arrive:
      await config.changeAlwaysEnabledTokenIds(['c0ffee'])
      await new Promise(resolve => setTimeout(resolve, 100))

      // The engine only has an answer once it has the definition as well:
      const tokens = createEngineGate()
      fakePluginTestConfig.changeCustomTokensGate = tokens.gate
      await config.addCustomToken(coffee)
      expect(await peek(wallet, 'c0ffee')).equals('waiting')
      expect(await peek(wallet)).equals('old1')

      // A read stops waiting if the definition goes away again:
      const stopped = wallet.getNumTransactions({ tokenId: 'c0ffee' })
      await config.removeCustomToken('c0ffee')
      expect(await stopped).equals(0)

      await config.addCustomToken(coffee)
      tokens.release()
      await waitFor(
        async () => (await peek(wallet, 'c0ffee')) === 'old2',
        'the token history'
      )
    } finally {
      await account.logout()
    }
  })

  for (const refused of ['settings', 'tokens']) {
    it(`reads a new token after the engine refuses ${refused}`, async function () {
      this.timeout(15000)
      fakePluginTestConfig.engineHistory = [
        { txid: 'old1', nativeAmount: '10' }
      ]
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const { account, context, wallet } = await login(world, 'phone')
      const errors: string[] = []
      context.on('error', error => errors.push(String(error)))
      const config = account.currencyConfig.fakecoin
      const tokens = createEngineGate()
      try {
        await waitForTxids(wallet, ['old1'])
        if (refused === 'settings') {
          await config.changeUserSettings({ balance: 'not a number' })
        } else {
          tokens.gate.catch(() => {})
          tokens.fail(new Error('Cannot take the tokens'))
          fakePluginTestConfig.changeCustomTokensGate = tokens.gate
        }
        const tokenId = await config.addCustomToken({
          currencyCode: 'COFFEE',
          denominations: [{ multiplier: '1000', name: 'COFFEE' }],
          displayName: 'Coffee Token',
          networkLocation: { contractAddress: '0xC0FFEE' }
        })
        await wallet.changeEnabledTokenIds([tokenId])
        await waitFor(
          async () => (await peek(wallet, tokenId)) === '',
          'the token history'
        )
        // Once for each wallet that has an engine for this coin:
        const { length } = Object.values(account.currencyWallets).filter(
          wallet => wallet.currencyInfo.pluginId === 'fakecoin'
        )
        expect(errors).has.lengthOf(length)
      } finally {
        await account.logout()
      }
    })
  }

  for (const isRefused of [false, true]) {
    const outcome = isRefused ? 'is refused' : 'lands'
    it(`asks again about a token with no definition as a resync ${outcome}`, async function () {
      this.timeout(15000)
      fakePluginTestConfig.engineHistory = [
        { txid: 'old1', nativeAmount: '10' },
        { txid: 'old2', nativeAmount: '5', tokenId: 'c0ffee' }
      ]
      fakePluginTestConfig.resyncHistory = fakePluginTestConfig.engineHistory
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const { account, wallet } = await login(world, 'phone')
      const config = account.currencyConfig.fakecoin
      const coffee = {
        currencyCode: 'COFFEE',
        denominations: [{ multiplier: '1000', name: 'COFFEE' }],
        displayName: 'Coffee Token',
        networkLocation: { contractAddress: '0xC0FFEE' }
      }
      const list = createEngineGate()
      const resync = createEngineGate()
      try {
        await waitForTxids(wallet, ['old1'])
        await waitFor(async () => await historyImported(account, wallet.id))
        fakePluginTestConfig.getTransactionsGate = list.gate
        await config.addCustomToken(coffee)
        // The import ends one way with a new answer to store, and another
        // way without:
        await wallet.changeEnabledTokenIds(
          isRefused ? ['c0ffee'] : ['badf00d5', 'c0ffee']
        )
        expect(await peek(wallet, 'c0ffee')).equals('waiting')

        // A resync makes the import start over, just as the definition goes:
        let isStarted = false
        fakePluginTestConfig.onResync = async () => {
          isStarted = true
          await resync.gate
          if (isRefused) throw new Error('Cannot resync')
        }
        const done = wallet.resyncBlockchain().then(() => 'done', String)
        await waitFor(() => isStarted, 'the resync')
        await config.removeCustomToken('c0ffee')
        fakePluginTestConfig.getTransactionsGate = undefined
        list.release()
        await new Promise(resolve => setTimeout(resolve, 100))

        // It is back before the import has ended:
        await config.addCustomToken(coffee)
        resync.release()
        expect(await done).equals(isRefused ? 'Error: Cannot resync' : 'done')
        await waitFor(
          async () => (await peek(wallet, 'c0ffee')) === 'old2',
          'the token history'
        )
      } finally {
        list.release()
        resync.release()
        await account.logout()
      }
    })
  }

  it('forgets the error of a token that is disabled', async function () {
    this.timeout(15000)
    engineHistoryConfig.firstRetryMs = 20
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10' },
      { txid: 'old2', nativeAmount: '5', tokenId: 'badf00d5' }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, context, wallet } = await login(world, 'phone')
    const errors: unknown[] = []
    context.on('error', error => errors.push(error))
    const list = createEngineGate()
    try {
      await waitForTxids(wallet, ['old1'])
      fakePluginTestConfig.failGetTransactions = { tokenId: 'badf00d5' }

      // The retries start over each time, so each first failure is reported:
      for (const count of [1, 2]) {
        await wallet.changeEnabledTokenIds(['badf00d5'])
        expect(await peek(wallet, 'badf00d5')).includes(
          'cannot list its transactions'
        )
        expect(errors).has.lengthOf(count)
        await wallet.changeEnabledTokenIds([])
        await new Promise(resolve => setTimeout(resolve, 200))
      }

      // The next token waits for an answer of its own:
      fakePluginTestConfig.failGetTransactions = undefined
      fakePluginTestConfig.getTransactionsGate = list.gate
      await wallet.changeEnabledTokenIds(['badf00d5'])
      expect(await peek(wallet, 'badf00d5')).equals('waiting')
      list.release()
      await waitFor(
        async () => (await peek(wallet, 'badf00d5')) === 'old2',
        'the token history'
      )
    } finally {
      list.release()
      await account.logout()
    }
  })

  it('rejects a read of a new token the engine cannot answer for', async function () {
    this.timeout(15000)
    engineHistoryConfig.firstRetryMs = 20
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10' },
      { txid: 'old2', nativeAmount: '5', tokenId: 'badf00d5' }
    ]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await waitForTxids(wallet, ['old1'])
      fakePluginTestConfig.failGetTransactions = { tokenId: 'badf00d5' }
      await wallet.changeEnabledTokenIds(['badf00d5'])
      expect(await peek(wallet, 'badf00d5')).includes(
        'cannot list its transactions'
      )
      expect(await peek(wallet)).equals('old1')

      fakePluginTestConfig.failGetTransactions = undefined
      await waitFor(
        async () => (await peek(wallet, 'badf00d5')) === 'old2',
        'the token history'
      )
    } finally {
      await account.logout()
    }
  })

  it('does not call the history stored while its write is failing', async function () {
    this.timeout(15000)
    engineHistoryConfig.firstRetryMs = 20
    txWriteQueueConfig.firstRetryMs = 20
    txWriteQueueConfig.beforeSave = () => {
      throw new Error('Disk is full')
    }
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      expect(await peek(wallet)).includes('could not be stored yet')
      expect(await historyImported(account, wallet.id)).equals(false)

      txWriteQueueConfig.beforeSave = undefined
      await waitFor(async () => await historyImported(account, wallet.id))
      expect(await peek(wallet)).equals('old1')
    } finally {
      await account.logout()
    }
  })

  it('does not call one asset stored when another has no answer either', async function () {
    this.timeout(15000)
    engineHistoryConfig.firstRetryMs = 20
    txWriteQueueConfig.firstRetryMs = 20
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10' },
      { txid: 'old2', nativeAmount: '5', tokenId: 'badf00d5' }
    ]
    fakePluginTestConfig.failGetTransactions = true
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      await wallet.changeEnabledTokenIds(['badf00d5'])

      // The engine answers for one asset, which cannot be written:
      let failures = 0
      txWriteQueueConfig.beforeSave = () => {
        ++failures
        throw new Error('Disk is full')
      }
      fakePluginTestConfig.failGetTransactions = { tokenId: 'badf00d5' }
      await waitFor(() => failures > 2, 'the failing write')
      expect(await peek(wallet)).includes('cannot list its transactions')

      txWriteQueueConfig.beforeSave = undefined
      await waitFor(
        async () => (await peek(wallet)) === 'old1',
        'the stored history'
      )
    } finally {
      await account.logout()
    }
  })

  it('stores a confirmation whose report was lost', async function () {
    this.timeout(15000)
    fakePluginTestConfig.engineHistory = [{ txid: 'old1', nativeAmount: '10' }]
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const first = await login(world, 'phone')
    await waitForTxids(first.wallet, ['old1'])
    await first.account.logout()

    // The engine knows it was mined, and has no reason to say so again:
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10', blockHeight: 7 }
    ]
    const next = await login(world, 'phone')
    try {
      await waitFor(async () => {
        const [tx] = await next.wallet.getTransactions({ tokenId: null })
        return tx.blockHeight === 7
      })
    } finally {
      await next.account.logout()
    }
  })

  it('announces what a plugin saves through its own handle', async function () {
    this.timeout(15000)
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const { account, wallet } = await login(world, 'phone')
    try {
      const txDatabase = fakeTxDatabases.get(wallet.id)
      if (txDatabase == null) throw new Error('The engine has no database')
      const { changed } = await findTestDatabase(account)
      expect(changed).a('function')
      const heard: string[] = []
      const remove = account.transactions.on('transactionsChanged', refs => {
        for (const { txid } of refs) heard.push(txid)
      })
      const tx = {
        walletId: wallet.id,
        txid: 'handmade',
        pluginId: 'fakecoin',
        date: '2024-06-01T12:00:00.000Z',
        blockHeight: 0,
        isSend: false,
        nativeAmounts: new Map([[null, '1']]),
        networkFees: new Map(),
        ourReceiveAddresses: [],
        memos: [],
        tokenData: new Map()
      }
      await txDatabase.saveTxs([tx])
      await waitFor(async () => heard.length === 1)
      await txDatabase.batchWrite({
        patchTxs: [{ txid: 'handmade', blockHeight: 5 }]
      })
      await waitFor(async () => heard.length === 2)
      expect(heard).deep.equals(['handmade', 'handmade'])
      remove()
    } finally {
      await account.logout()
    }
  })
})
