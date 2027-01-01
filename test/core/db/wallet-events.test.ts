import { expect } from 'chai'
import { afterEach, describe, it } from 'mocha'

import { accountCacheSaverConfig } from '../../../src/core/account/account-cache-saver'
import { TX_SLICE_SIZE } from '../../../src/core/currency/wallet/tx-report-queue'
import { openAccountDatabases } from '../../../src/core/db/account-database'
import { EdgeSqlValue } from '../../../src/core/db/db-driver'
import { txMetaMirrorConfig } from '../../../src/core/db/tx-meta-mirror'
import { MAX_LIMIT } from '../../../src/core/db/tx-query'
import { txWriteQueueConfig } from '../../../src/core/db/tx-write-queue'
import { fakeServerTestConfig } from '../../../src/core/fake/fake-server'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import {
  EdgeAccount,
  EdgeContext,
  EdgeCurrencyWallet,
  EdgeFakeWorld,
  EdgeLogEvent,
  EdgeMetadataChange,
  EdgeTokenMap,
  EdgeTransaction,
  makeFakeEdgeWorld
} from '../../../src/index'
import {
  createEngineGate,
  fakeCurrencyPlugin,
  fakePluginTestConfig
} from '../../fake/fake-currency-plugin'
import { fakeUser } from '../../fake/fake-user'
import { findTestDatabase } from '../../fake/wallet-cache-rows'
import { waitFor } from './db-fixtures'

/**
 * What a wallet tells its listeners, now that it reads its transactions from
 * the database.
 *
 * An event carries the transaction as a query would return it, so it carries
 * the user's metadata the way a page of the list does. A reader that overlays
 * a changed transaction on its list would otherwise blank the name it was
 * already showing.
 */

const logs: string[] = []
const quiet = {
  onLog(event: EdgeLogEvent) {
    logs.push(event.message)
  }
}
const contextOptions = {
  apiKey: '',
  appId: '',
  plugins: { fakecoin: true }
}

interface Fixture {
  world: EdgeFakeWorld
  context: EdgeContext
  account: EdgeAccount
  wallet: EdgeCurrencyWallet
  events: EdgeTransaction[]
  changeSettings: (settings: object) => Promise<void>
}

async function setup(world?: EdgeFakeWorld, device?: string): Promise<Fixture> {
  world ??= await makeFakeEdgeWorld([fakeUser], quiet)
  const context = await world.makeEdgeContext({ ...contextOptions, device })
  const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
  const walletInfo = account.getFirstWalletInfo('wallet:fakecoin')
  if (walletInfo == null) throw new Error('Broken test account')
  const wallet = await account.waitForCurrencyWallet(walletInfo.id)

  const events: EdgeTransaction[] = []
  wallet.on('transactionsChanged', txs => events.push(...txs))
  wallet.on('newTransactions', txs => events.push(...txs))

  return {
    world,
    context,
    account,
    wallet,
    events,
    changeSettings: async settings =>
      await account.currencyConfig.fakecoin.changeUserSettings(settings)
  }
}

async function waitForTx(
  wallet: EdgeCurrencyWallet,
  txid: string
): Promise<EdgeTransaction> {
  let found: EdgeTransaction | undefined
  await waitFor(async () => {
    const txs = await wallet.getTransactions({ tokenId: null })
    found = txs.find(tx => tx.txid === txid)
    return found != null
  }, `transaction ${txid}`)
  return found as EdgeTransaction
}

function lastEventFor(
  events: EdgeTransaction[],
  txid: string
): EdgeTransaction | undefined {
  return events.filter(tx => tx.txid === txid).pop()
}

async function metaRow(
  account: EdgeAccount,
  walletId: string,
  txid: string
): Promise<{ name?: string; fileDirty?: number } | undefined> {
  const { driver } = await findTestDatabase(account)
  const rows = await driver.query<{ doc: string }>(
    'SELECT json(doc) AS doc FROM tx_meta WHERE wallet_id = ? AND txid = ?',
    [walletId, txid]
  )
  if (rows.length === 0) return
  const doc = JSON.parse(rows[0].doc)
  return {
    name: doc.tokens?.['']?.metadata?.name,
    fileDirty: doc.fileDirty
  }
}

/** What the row of transaction `a` holds, and whether its file has it. */
async function readNames(
  account: EdgeAccount,
  walletId: string
): Promise<{ name: unknown; notes: unknown; dirty: number } | undefined> {
  const { driver } = await findTestDatabase(account)
  const [row] = await driver.query<{
    name: string | null
    notes: string | null
    dirty: number
  }>(
    `SELECT doc ->> '$.tokens."".metadata.name' AS name,
            doc ->> '$.tokens."".metadata.notes' AS notes,
            file_dirty AS dirty
       FROM tx_meta WHERE wallet_id = ? AND txid = 'a'`,
    [walletId]
  )
  return row
}

describe('wallet events', function () {
  afterEach(function () {
    txWriteQueueConfig.firstRetryMs = 1000
    txWriteQueueConfig.beforeSave = undefined
    fakeServerTestConfig.omitChange = undefined
    fakeWorldTestConfig.failWrite = undefined
    txMetaMirrorConfig.chunkSize = 50
    txMetaMirrorConfig.beforeChunk = undefined
    fakePluginTestConfig.engineGate = undefined
    fakePluginTestConfig.engineHeight = undefined
    fakePluginTestConfig.onEngineCallbacks = undefined
    accountCacheSaverConfig.throttleMs = 5000
  })

  it('carries the saved metadata on an engine update', async function () {
    const fixture = await setup()
    const { wallet, events } = fixture
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Bob', category: 'Income:Salary' }
      })
      await waitFor(
        () => lastEventFor(events, 'a')?.metadata?.name === 'Bob',
        'the edit event'
      )

      // The engine's own update carries nothing but the chain's view:
      events.length = 0
      await fixture.changeSettings({
        txs: { a: { nativeAmount: '1', blockHeight: 5 } }
      })
      await waitFor(() => lastEventFor(events, 'a') != null, 'the update')
      const event = lastEventFor(events, 'a')
      expect(event?.blockHeight).equals(5)
      expect(event?.metadata?.name).equals('Bob')
      expect(event?.metadata?.category).equals('Income:Salary')
    } finally {
      await fixture.account.logout()
    }
  })

  it('reports a batch still retrying only once it lands', async function () {
    const fixture = await setup()
    const { wallet, events } = fixture
    try {
      txWriteQueueConfig.firstRetryMs = 30
      let failures = 3
      txWriteQueueConfig.beforeSave = () => {
        if (failures-- > 0) throw new Error('Disk is busy')
      }

      await fixture.changeSettings({ txs: { late: { nativeAmount: '7' } } })
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(lastEventFor(events, 'late')).equals(undefined)

      await waitFor(() => lastEventFor(events, 'late') != null, 'the event')
      expect(lastEventFor(events, 'late')?.nativeAmount).equals('7')
      expect((await waitForTx(wallet, 'late')).nativeAmount).equals('7')
    } finally {
      await fixture.account.logout()
    }
  })

  it('re-reports a transaction when a block confirms it', async function () {
    const fixture = await setup()
    const { wallet, events } = fixture
    try {
      await fixture.changeSettings({ blockHeight: 50 })
      await fixture.changeSettings({
        txs: { h: { nativeAmount: '1', blockHeight: 100 } }
      })
      expect((await waitForTx(wallet, 'h')).confirmations).equals('syncing')
      await wallet.saveTxMetadata({
        txid: 'h',
        tokenId: null,
        metadata: { name: 'Height' }
      })
      await waitFor(
        () => lastEventFor(events, 'h')?.metadata?.name === 'Height',
        'the edit event'
      )

      events.length = 0
      await fixture.changeSettings({ blockHeight: 100 })
      await waitFor(
        () => lastEventFor(events, 'h')?.confirmations === 'confirmed',
        'the confirmation'
      )
      expect(lastEventFor(events, 'h')?.metadata?.name).equals('Height')
    } finally {
      await fixture.account.logout()
    }
  })

  it('reports a new confirmation count once per block', async function () {
    const { currencyInfo } = fakeCurrencyPlugin
    currencyInfo.requiredConfirmations = 10
    const fixture = await setup()
    const { wallet, events } = fixture
    const makeTx = (confirmations: number): object => ({
      nativeAmount: '1',
      blockHeight: 96,
      confirmations
    })
    try {
      await fixture.changeSettings({ blockHeight: 100, txs: { a: makeTx(5) } })
      await waitFor(
        async () => (await waitForTx(wallet, 'a')).confirmations === 5,
        'the first count'
      )
      await new Promise(resolve => setTimeout(resolve, 100))

      // The engine announces the block and the transaction together:
      events.length = 0
      await fixture.changeSettings({ blockHeight: 101, txs: { a: makeTx(6) } })
      await waitFor(() => events.length > 0, 'the event')
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(events.map(tx => tx.confirmations)).deep.equals([6])

      // Nothing it would store has changed, so the count alone is not written:
      let writes = 0
      txWriteQueueConfig.beforeSave = () => {
        ++writes
      }
      await fixture.changeSettings({ txs: { a: makeTx(7) } })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(writes).equals(0)

      // Nor is it with a detail that Redux does not hold, except the first
      // time, which readers hear about:
      const networkFees = [{ tokenId: null, nativeAmount: '3' }]
      events.length = 0
      await fixture.changeSettings({
        txs: { a: { ...makeTx(8), networkFees, txSecret: 'open sesame' } }
      })
      const { driver } = await findTestDatabase(fixture.account)
      await waitFor(async () => {
        const [row] = await driver.query<{ fee: string; secret: string }>(
          `SELECT doc ->> '$.networkFees.""' AS fee,
                  doc ->> '$.txSecret' AS secret
             FROM tx_chain WHERE txid = 'a' AND wallet_id = ?`,
          [wallet.id]
        )
        return row.fee === '3' && row.secret === 'open sesame'
      }, 'the details')
      await waitFor(() => events.length > 0, 'the event with the details')
      expect(events.map(tx => tx.txSecret)).deep.equals(['open sesame'])
      expect(events[0].networkFees).deep.equals(networkFees)
      writes = 0
      events.length = 0
      await fixture.changeSettings({
        txs: { a: { ...makeTx(9), networkFees, txSecret: 'open sesame' } }
      })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(writes).equals(0)
      expect(events).deep.equals([])

      // Anything else that changes is still reported:
      events.length = 0
      await fixture.changeSettings({
        txs: { a: { ...makeTx(6), networkFee: '7' } }
      })
      await waitFor(() => events.length > 0, 'the fee')
      expect(events.map(tx => tx.networkFee)).deep.equals(['7'])
      expect(writes).greaterThan(0)
    } finally {
      currencyInfo.requiredConfirmations = undefined
      await fixture.account.logout()
    }
  })

  it('announces a report that changes only the details', async function () {
    const fixture = await setup()
    const { events } = fixture
    const tx = { nativeAmount: '1', blockHeight: 50 }
    try {
      await fixture.changeSettings({ blockHeight: 100, txs: { a: tx } })
      await waitFor(() => events.length > 0, 'the first event')
      await new Promise(resolve => setTimeout(resolve, 100))

      events.length = 0
      await fixture.changeSettings({
        txs: { a: { ...tx, txSecret: 'open sesame' } }
      })
      await waitFor(() => events.length > 0, 'the event with the details')
      expect(events.map(tx => tx.txSecret)).deep.equals(['open sesame'])
    } finally {
      await fixture.account.logout()
    }
  })

  it('reports a higher count for a transaction no reader waits on', async function () {
    const { currencyInfo } = fakeCurrencyPlugin
    currencyInfo.requiredConfirmations = 10
    const fixture = await setup()
    const { events, wallet } = fixture

    // Old enough for the core to call it confirmed, so no later height
    // announces it:
    const makeTx = (confirmations: number): object => ({
      nativeAmount: '1',
      blockHeight: 50,
      confirmations
    })
    try {
      await fixture.changeSettings({ blockHeight: 100 })
      await waitFor(() => wallet.blockHeight === 100, 'the height')
      await fixture.changeSettings({ txs: { a: makeTx(5) } })
      await waitFor(() => events.length > 0, 'the first event')
      expect(events.map(tx => tx.confirmations)).deep.equals(['confirmed'])
      await new Promise(resolve => setTimeout(resolve, 100))

      events.length = 0
      await fixture.changeSettings({ txs: { a: makeTx(6) } })
      await waitFor(() => events.length > 0, 'the higher count')
      expect(events.map(tx => tx.txid)).deep.equals(['a'])
    } finally {
      currencyInfo.requiredConfirmations = undefined
      await fixture.account.logout()
    }
  })

  it('says nothing about a read that a logout cuts off', async function () {
    this.timeout(15000)
    const changes = {
      transaction: { txs: { late: { nativeAmount: '1' } } },
      height: { blockHeight: 100 }
    }
    for (const change of Object.values(changes)) {
      const fixture = await setup()
      const { account, context, wallet } = fixture
      const errors: string[] = []
      context.on('error', error => errors.push(String(error)))
      await fixture.changeSettings({
        blockHeight: 50,
        txs: { a: { nativeAmount: '1', blockHeight: 100 } }
      })
      await waitForTx(wallet, 'a')
      await waitFor(
        () => lastEventFor(fixture.events, 'a') != null,
        'the first event'
      )

      const { driver } = await findTestDatabase(account)
      const { query } = driver
      let cutOff: ((error: Error) => void) | undefined
      driver.query = async (sql, params) => {
        if (!sql.includes('tx_chain')) return await query(sql, params)
        return await new Promise((resolve, reject) => {
          cutOff = reject
        })
      }
      await fixture.changeSettings(change)
      await waitFor(() => cutOff != null, 'the read')
      await account.logout()
      cutOff?.(new Error('The database is closed'))
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(errors).deep.equals([])
    }
  })

  it('reports every transaction of a batch larger than a page', async function () {
    this.timeout(20000)
    const fixture = await setup()
    const { events } = fixture
    try {
      const count = MAX_LIMIT + 1
      const txs: { [txid: string]: object } = {}
      for (let i = 0; i < count; ++i) txs[`t${i}`] = { nativeAmount: '1' }
      await fixture.changeSettings({ txs })

      await waitFor(
        () => new Set(events.map(tx => tx.txid)).size >= count,
        `${count} events`
      )
      expect(new Set(events.map(tx => tx.txid)).size).equals(count)
    } finally {
      await fixture.account.logout()
    }
  })

  it('announces a long report in parts, once each is stored', async function () {
    this.timeout(20000)
    const fixture = await setup()
    const { account, wallet } = fixture
    const { driver } = await findTestDatabase(account)
    try {
      const count = 2 * TX_SLICE_SIZE + 1
      const sizes: number[] = []
      const missing: Array<Promise<number>> = []
      wallet.on('newTransactions', txs => {
        sizes.push(txs.length)
        const txids = JSON.stringify(txs.map(tx => tx.txid))
        missing.push(
          driver
            .query<{ count: number }>(
              `SELECT count(*) AS count FROM json_each(?)
                WHERE value NOT IN
                  (SELECT txid FROM tx_chain WHERE wallet_id = ?)`,
              [txids, wallet.id]
            )
            .then(rows => rows[0].count)
        )
      })
      const txs: { [txid: string]: object } = {}
      for (let i = 0; i < count; ++i) txs[`t${i}`] = { nativeAmount: '1' }
      await fixture.changeSettings({ txs })

      const total = (): number => sizes.reduce((sum, size) => sum + size, 0)
      await waitFor(() => total() >= count, `${count} new transactions`)
      expect(total()).equals(count)
      expect(Math.max(...sizes)).equals(TX_SLICE_SIZE)
      expect(Math.max(...(await Promise.all(missing)))).equals(0)
    } finally {
      await account.logout()
    }
  })

  /**
   * Reports a long history as `save` reaches its file, and checks that the
   * end of it stays. `save` has to name the transaction Bob.
   */
  async function checkReportDuringSave(
    save: (wallet: EdgeCurrencyWallet, tx: EdgeTransaction) => Promise<void>
  ): Promise<void> {
    let report = (_txs: EdgeTransaction[]): void => {}
    let engineWalletId = ''
    fakePluginTestConfig.onEngineCallbacks = (walletId, callbacks) => {
      if (engineWalletId !== '') return
      engineWalletId = walletId
      report = txs => callbacks.onTransactionsChanged(txs)
    }
    const { account, changeSettings } = await setup()
    try {
      const wallet = await account.waitForCurrencyWallet(engineWalletId)
      await changeSettings({ txs: { a: { nativeAmount: '1' } } })
      const tx = await waitForTx(wallet, 'a')

      // The news that this transaction was mined comes last:
      const txs: EdgeTransaction[] = []
      for (let i = 0; i < 5 * TX_SLICE_SIZE; ++i) {
        txs.push({ ...tx, metadata: undefined, txid: `t${i}` })
      }
      txs.push({ ...tx, blockHeight: 100, metadata: undefined })
      fakeWorldTestConfig.failWrite = path => {
        if (path.includes('transaction/')) {
          fakeWorldTestConfig.failWrite = undefined
          report(txs)
        }
        return false
      }
      await save(wallet, tx)
      expect(fakeWorldTestConfig.failWrite).equals(undefined)

      const { driver } = await findTestDatabase(account)
      const read = async (): Promise<number> => {
        const [row] = await driver.query<{ count: number }>(
          'SELECT count(*) AS count FROM tx_chain WHERE wallet_id = ?',
          [wallet.id]
        )
        return row.count
      }
      for (let i = 0; i < 1000 && (await read()) < txs.length; ++i) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      await new Promise(resolve => setTimeout(resolve, 200))
      const edited = await waitForTx(wallet, 'a')
      expect(edited.blockHeight).equals(100)
      expect(edited.metadata?.name).equals('Bob')
    } finally {
      await account.logout()
    }
  }

  it('does not undo a long report that lands during an edit', async function () {
    this.timeout(60000)
    await checkReportDuringSave(async wallet => {
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Bob' }
      })
    })
  })

  it('does not undo a long report that lands during a save', async function () {
    this.timeout(60000)
    await checkReportDuringSave(async (wallet, tx) => {
      await wallet.saveTx({ ...tx, metadata: { name: 'Bob' } })
    })
  })

  it('shows an edit at once, and keeps it when the file write fails', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet, events } = fixture
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Bob' }
      })
      expect((await metaRow(account, wallet.id, 'a'))?.name).equals('Bob')

      // No sync in between -- the row is written before the event:
      events.length = 0
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Alice' }
      })
      await waitFor(
        () => lastEventFor(events, 'a')?.metadata?.name === 'Alice',
        'the event'
      )
      expect((await waitForTx(wallet, 'a')).metadata?.name).equals('Alice')

      // A file that will not write still leaves the edit in the row, flagged:
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      let rejected = false
      await wallet
        .saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Carol' }
        })
        .catch(() => (rejected = true))
      expect(rejected).equals(true)
      expect(await metaRow(account, wallet.id, 'a')).deep.equals({
        name: 'Carol',
        fileDirty: 1
      })
      fakeWorldTestConfig.failWrite = undefined

      // The next reload writes the file. A change from another device is
      // what makes a sync reload:
      const other = await fixture.world.makeEdgeContext(contextOptions)
      const otherAccount = await other.loginWithPIN(
        fakeUser.username,
        fakeUser.pin
      )
      const otherWallet = await otherAccount.waitForCurrencyWallet(wallet.id)
      await otherWallet.renameWallet('Renamed Elsewhere')
      await otherWallet.sync()
      await otherAccount.logout()

      await wallet.sync()
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'a'))?.fileDirty === 0,
        'the flush'
      )
      expect((await metaRow(account, wallet.id, 'a'))?.name).equals('Carol')
    } finally {
      await account.logout()
    }
  })

  it('retries a failed file on a sync that brings no changes', async function () {
    this.timeout(15000)
    const { account, changeSettings, wallet } = await setup()
    try {
      await changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      await wallet.sync()
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      let rejected = false
      await wallet
        .saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Carol' }
        })
        .catch(() => (rejected = true))
      expect(rejected).equals(true)
      fakeWorldTestConfig.failWrite = undefined

      await wallet.sync()
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'a'))?.fileDirty === 0,
        'the flush'
      )
      expect((await metaRow(account, wallet.id, 'a'))?.name).equals('Carol')
    } finally {
      await account.logout()
    }
  })

  /** Saves an edit whose file is written and whose row is not. */
  async function saveWithoutRow(fixture: Fixture): Promise<void> {
    const { account, wallet } = fixture
    await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
    await waitForTx(wallet, 'a')
    const save = async (name: string): Promise<void> => {
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name }
      })
    }
    await save('Old')
    await wallet.sync()

    const { driver } = await findTestDatabase(account)
    const { batch } = driver
    let failures = 0
    driver.batch = async statements => {
      if (statements.some(({ sql }) => sql.includes('INTO tx_meta'))) {
        ++failures
        throw new Error('The disk is full')
      }
      return await batch(statements)
    }
    try {
      await save('New')
    } finally {
      driver.batch = batch
    }
    expect(failures).equals(1)
    expect((await metaRow(account, wallet.id, 'a'))?.name).equals('Old')
  }

  it('copies a saved file whose row failed on the next sync', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    try {
      await saveWithoutRow(fixture)
      const changed: string[] = []
      account.transactions.on('transactionsChanged', refs =>
        changed.push(...refs.map(ref => ref.txid))
      )
      await wallet.sync()
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'a'))?.name === 'New',
        'the row'
      )
      await waitFor(() => changed.includes('a'), 'the event')
      expect((await waitForTx(wallet, 'a')).metadata?.name).equals('New')
    } finally {
      await account.logout()
    }
  })

  it('copies a saved file whose row failed on the next login', async function () {
    this.timeout(15000)
    const first = await setup(undefined, 'phone')
    try {
      await saveWithoutRow(first)
    } finally {
      await first.account.logout()
    }

    const next = await setup(first.world, 'phone')
    try {
      await waitFor(
        async () =>
          (await metaRow(next.account, next.wallet.id, 'a'))?.name === 'New',
        'the row'
      )
    } finally {
      await next.account.logout()
    }
  })

  it('logs a retry of an unsaved edit that fails again', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet } = fixture
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      let rejected = false
      await wallet
        .saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Private Name' }
        })
        .catch(() => (rejected = true))
      expect(rejected).equals(true)

      // Any change from another device makes a sync reload:
      const other = await setup(fixture.world, 'tablet')
      await other.wallet.renameWallet('Renamed Elsewhere')
      await other.wallet.sync()
      await other.account.logout()

      logs.length = 0
      const findWarning = (): string | undefined =>
        logs.find(message => message.includes('cannot save the metadata file'))
      await wallet.sync()
      await waitFor(() => findWarning() != null, 'the warning')
      expect(findWarning()).includes(`${wallet.id.slice(0, 2)}: `)
      expect(findWarning()).includes(' a: Error: ')
      expect(logs.join()).not.includes('Private Name')
      expect((await metaRow(account, wallet.id, 'a'))?.fileDirty).equals(1)
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()
    }
  })

  it('keeps an edit made while an older one is being written', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet } = fixture
    const edit = async (name: string): Promise<boolean> =>
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata: { name } })
        .then(
          () => true,
          () => false
        )
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      expect(await edit('Carol')).equals(false)

      // The flush gets its write. The edit that arrives during it does not:
      let later: Promise<boolean> | undefined
      fakeWorldTestConfig.failWrite = path => {
        if (!path.includes('transaction/')) return false
        if (later != null) return true
        later = edit('Dave')
        return false
      }

      const other = await fixture.world.makeEdgeContext(contextOptions)
      const otherAccount = await other.loginWithPIN(
        fakeUser.username,
        fakeUser.pin
      )
      const otherWallet = await otherAccount.waitForCurrencyWallet(wallet.id)
      await otherWallet.renameWallet('Renamed Elsewhere')
      await otherWallet.sync()
      await otherAccount.logout()

      await wallet.sync()
      await waitFor(() => later != null, 'the flush')
      expect(await later).equals(false)
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(await metaRow(account, wallet.id, 'a')).deep.equals({
        name: 'Dave',
        fileDirty: 1
      })
    } finally {
      await account.logout()
    }
  })

  it('keeps the newer edit when its row cannot be stored', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet } = fixture
    const edit = async (name: string): Promise<boolean> =>
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata: { name } })
        .then(
          () => true,
          () => false
        )
    const { driver } = await findTestDatabase(account)
    const { batch } = driver
    const other = await fixture.world.makeEdgeContext(contextOptions)
    const otherAccount = await other.loginWithPIN(
      fakeUser.username,
      fakeUser.pin
    )
    const otherWallet = await otherAccount.waitForCurrencyWallet(wallet.id)
    const readRow = async (): Promise<unknown> => {
      const [row] = await driver.query<{ name: string; dirty: number }>(
        `SELECT doc ->> '$.tokens."".metadata.name' AS name,
                file_dirty AS dirty
           FROM tx_meta WHERE wallet_id = ? AND txid = 'a'`,
        [wallet.id]
      )
      return row
    }
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')

      // Whichever of the edit's row writes is the one that fails:
      for (const failAt of [1, 2]) {
        fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
        expect(await edit('Carol')).equals(false)
        fakeWorldTestConfig.failWrite = undefined

        let writes = 0
        driver.batch = async statements => {
          if (
            statements.some(({ sql }) => sql.includes('INTO tx_meta')) &&
            ++writes === failAt
          ) {
            throw new Error('The disk is full')
          }
          return await batch(statements)
        }
        const saved = await edit('Dave')
        driver.batch = batch

        // The next reload flushes the row:
        await otherWallet.renameWallet(`Renamed ${failAt}`)
        await otherWallet.sync()
        await wallet.sync()
        await new Promise(resolve => setTimeout(resolve, 100))

        // An edit that was accepted stays, and only a refused one is lost:
        const name = saved ? 'Dave' : 'Carol'
        expect(await readRow(), `failing write ${failAt}`).deep.equals({
          name,
          dirty: 0
        })
      }
    } finally {
      driver.batch = batch
      await otherAccount.logout()
      await account.logout()
    }
  })

  it('builds an edit on one that never reached its file', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      await wallet
        .saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Carol' }
        })
        .catch(() => {})
      fakeWorldTestConfig.failWrite = undefined

      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { notes: 'Rent' }
      })
      const { metadata } = await waitForTx(wallet, 'a')
      expect(metadata?.name).equals('Carol')
      expect(metadata?.notes).equals('Rent')
      expect((await metaRow(account, wallet.id, 'a'))?.fileDirty).equals(0)
    } finally {
      await account.logout()
    }
  })

  it('keeps an unsaved edit that this version cannot read', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    const edit = async (name: string): Promise<string> =>
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata: { name } })
        .then(() => 'saved', String)
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      const tx = await waitForTx(wallet, 'a')
      await wallet.sync()
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      expect(await edit('Private Name')).includes('refuses to write')
      fakeWorldTestConfig.failWrite = undefined

      // Another version of the app left a document this one refuses:
      const { driver } = await findTestDatabase(account)
      await driver.exec([
        {
          sql: `UPDATE tx_meta SET doc = jsonb_set(doc, '$.internal', 'maybe')
                 WHERE txid = 'a' AND wallet_id = ?`,
          params: [wallet.id]
        }
      ])
      const readRow = async (): Promise<unknown> =>
        await driver.query(
          `SELECT json(doc) AS doc FROM tx_meta
            WHERE txid = 'a' AND wallet_id = ?`,
          [wallet.id]
        )
      const before = await readRow()

      // The flush says so, and leaves it:
      logs.length = 0
      const findWarning = (): string | undefined =>
        logs.find(line => line.includes('cannot read the unsaved metadata'))
      await wallet.sync()
      await waitFor(() => findWarning() != null, 'the warning')
      expect(findWarning()).includes(' a: TypeError: ')
      expect(logs.join()).not.includes('Private Name')
      expect(await readRow()).deep.equals(before)

      // An edit does not take its place:
      expect(await edit('Newer')).includes('an earlier edit cannot be read')
      expect(await readRow()).deep.equals(before)

      // The transaction itself can still be saved, and saved again:
      const writes: string[] = []
      fakeWorldTestConfig.onWrite = path => {
        if (path.includes('transaction/')) writes.push(path)
      }
      await wallet.saveTx(tx)
      expect(writes.length).equals(1)
      await wallet.saveTx(tx)
      expect(writes.length).equals(1)
      expect(await readRow()).deep.equals(before)

      // A version that can read the row then knows that the file is newer:
      const { savedEdits } = await findTestDatabase(account)
      expect(savedEdits.has(wallet.id, 'a')).equals(true)
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onWrite = undefined
      await account.logout()
    }
  })

  it('saves a transaction while its metadata row cannot be read', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, context, wallet } = fixture
    const errors: string[] = []
    context.on('error', error => errors.push(String(error)))
    const { driver } = await findTestDatabase(account)
    const { query } = driver
    const writes: string[] = []
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      const tx = await waitForTx(wallet, 'a')

      fakeWorldTestConfig.onWrite = path => {
        if (path.includes('transaction/')) writes.push(path)
      }
      driver.query = async (sql: string, params?: any): Promise<any> => {
        if (sql.includes('FROM tx_meta')) {
          throw new Error('database disk image is malformed')
        }
        return await query.call(driver, sql, params)
      }
      await wallet.saveTx({ ...tx, txSecret: 'open sesame' })
      expect(writes.length).equals(1)
      expect(errors.join()).includes('malformed')

      // An edit is refused instead, since an older one may be waiting:
      const edit = wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Bob' }
      })
      expect(await edit.then(() => 'saved', String)).includes('malformed')
      expect(writes.length).equals(1)

      driver.query = query
      expect((await waitForTx(wallet, 'a')).txSecret).equals('open sesame')
    } finally {
      driver.query = query
      fakeWorldTestConfig.onWrite = undefined
      await account.logout()
    }
  })

  it('does not lay an older edit over a transaction saved past it', async function () {
    this.timeout(30000)
    // Whether the app stays open until the database works again:
    for (const isRestarted of [false, true]) {
      const fixture = await setup(undefined, 'phone')
      const { wallet, world } = fixture
      let { account } = fixture
      let isBroken = false
      const { driver } = await findTestDatabase(account)
      const { batch, query } = driver
      try {
        await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
        const tx = await waitForTx(wallet, 'a')
        await wallet.sync()

        // An edit that only the row has:
        fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
        const edit = wallet.saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Older', notes: 'Older' }
        })
        expect(await edit.then(() => 'saved', String)).includes('refuses')
        fakeWorldTestConfig.failWrite = undefined

        // The database stops working, so nothing can say it is there:
        const check = (sql: string): void => {
          if (isBroken && sql.includes('tx_meta')) {
            throw new Error('disk I/O error')
          }
        }
        driver.query = async (sql: string, params?: any): Promise<any> => {
          check(sql)
          return await query.call(driver, sql, params)
        }
        driver.batch = async statements => {
          for (const { sql } of statements) check(sql)
          return await batch.call(driver, statements)
        }
        isBroken = true
        await wallet.saveTx({ ...tx, metadata: { name: 'Newer' } })
        isBroken = false

        let next = wallet
        if (isRestarted) {
          await account.logout()
          const login = await setup(world, 'phone')
          account = login.account
          next = login.wallet
        }
        await next.sync()
        await waitFor(async () => {
          const row = await metaRow(account, wallet.id, 'a')
          return row?.name === 'Newer' && row.fileDirty === 0
        }, 'the newer row')
        const { metadata } = await waitForTx(next, 'a')
        expect(metadata?.notes).equals(undefined)

        // The next edit is newer than all of it, and stays that way:
        fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
        const last = next.saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Newest' }
        })
        expect(await last.then(() => 'saved', String)).includes('refuses')
        fakeWorldTestConfig.failWrite = undefined
        await account.logout()
        account = (await setup(world, 'phone')).account
        await waitFor(async () => {
          const row = await metaRow(account, wallet.id, 'a')
          return row?.name === 'Newest' && row.fileDirty === 0
        }, 'the newest row')
      } finally {
        isBroken = false
        fakeWorldTestConfig.failWrite = undefined
        await account.logout()
      }
    }
  })

  /** Runs a query that meets damage, so the next login rebuilds the file. */
  async function meetDamage(account: EdgeAccount): Promise<void> {
    const { driver } = await findTestDatabase(account)
    await driver.exec([
      { sql: 'CREATE TABLE broken (id)' },
      {
        sql: `CREATE TRIGGER damage BEFORE INSERT ON broken BEGIN
                SELECT RAISE(ABORT, 'database disk image is malformed');
              END`
      }
    ])
    const damage = driver.exec([{ sql: 'INSERT INTO broken VALUES (1)' }])
    expect(await damage.then(() => 'saved', String)).includes('malformed')
  }

  async function checkRescuedEdit(isListBusy: boolean): Promise<void> {
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const edit = async (
      wallet: EdgeCurrencyWallet,
      metadata: EdgeMetadataChange
    ): Promise<string> =>
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata })
        .then(() => 'saved', String)
    const waitForRow = async (name: string): Promise<void> => {
      await waitFor(async () => {
        const row = await metaRow(account, walletId, 'a')
        return row?.name === name && row.fileDirty === 0
      }, `the row for ${name}`)
    }
    try {
      await first.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      await wallet.sync()
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      expect(await edit(wallet, { name: 'Older', notes: 'Older' })).includes(
        'refuses'
      )
      fakeWorldTestConfig.failWrite = undefined

      // A query meets damage, so the next login wants to replace the file:
      await meetDamage(account)
      await account.logout()

      // It cannot, so the edit goes into its file from a temporary one:
      fakeWorldTestConfig.onDeleteSqlDatabase = name => {
        if (!name.includes('temporary')) throw new Error('Not permitted')
      }
      const second = await setup(world, 'phone')
      account = second.account
      expect((await findTestDatabase(account)).storage).equals('temporary')
      await second.wallet.sync()
      await waitForRow('Older')
      await second.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(second.wallet, 'a')
      expect(await edit(second.wallet, { name: 'Newer' })).equals('saved')
      await second.wallet.sync()

      // The damaged file still has it, now and once it can be replaced:
      for (const storage of ['temporary', 'file']) {
        await account.logout()
        if (storage === 'file') {
          fakeWorldTestConfig.onDeleteSqlDatabase = undefined
        }
        const list =
          isListBusy && storage === 'temporary' ? holdSavedEdits() : undefined
        const next = await setup(world, 'phone')
        account = next.account
        expect((await findTestDatabase(account)).storage).equals(storage)
        if (list != null) {
          await list.waitForSync(next.wallet)
          expect((await metaRow(account, walletId, 'a'))?.fileDirty).equals(1)
          fakeWorldTestConfig.onRead = undefined
        }
        await next.wallet.sync()
        await waitForRow('Newer')
      }
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onDeleteSqlDatabase = undefined
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  }

  it('does not lay a rescued edit over a newer one', async function () {
    this.timeout(30000)
    await checkRescuedEdit(false)
  })

  it('holds a rescued edit until the list of newer ones reads', async function () {
    this.timeout(30000)
    await checkRescuedEdit(true)
  })

  /** Makes the device refuse to read the list of saved edits. */
  function holdSavedEdits(): {
    waitForSync: (wallet: EdgeCurrencyWallet) => Promise<void>
  } {
    let reads = 0
    fakeWorldTestConfig.onRead = path => {
      if (!path.startsWith('savedEdits/')) return
      ++reads
      throw new Error('EIO')
    }
    return {
      /** Waits until a sync has looked for the list, and had time to act. */
      async waitForSync(wallet) {
        const last = reads
        await wallet.sync()
        await waitFor(async () => reads > last, 'a read of the saved edits')
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    }
  }

  /** What the log says about a list of saved edits that will not read. */
  function findWarnings(): string[] {
    return logs.filter(line => line.includes('cannot read the saved edits'))
  }

  /** Logs in on a temporary database, leaving the account file alone. */
  async function loginTemporary(
    world: EdgeFakeWorld,
    walletId: string,
    txs: object
  ): Promise<{ account: EdgeAccount; wallet: EdgeCurrencyWallet }> {
    const context = await world.makeEdgeContext({
      ...contextOptions,
      device: 'phone',
      temporaryDatabase: true
    })
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.waitForCurrencyWallet(walletId)
    expect((await findTestDatabase(account)).storage).equals('temporary')
    await account.currencyConfig.fakecoin.changeUserSettings({ txs })
    await waitForTx(wallet, 'a')
    return { account, wallet }
  }

  async function checkOutOfReach(
    isListBusy: boolean,
    /** Runs while the list will not read. */
    whileBusy?: (
      wallet: EdgeCurrencyWallet,
      account: EdgeAccount,
      world: EdgeFakeWorld
    ) => Promise<void>,
    expected: object = { name: 'Newer', notes: 'Older', dirty: 0 },
    /** Gives the file something newer while the older edit is out of reach. */
    saveNewer: (
      wallet: EdgeCurrencyWallet,
      account: EdgeAccount
    ) => Promise<unknown> = async wallet => {
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Newer' }
      })
    }
  ): Promise<void> {
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    try {
      await first.changeSettings({
        txs: { a: { nativeAmount: '1' }, b: { nativeAmount: '1' } }
      })
      await waitForTx(wallet, 'a')
      await wallet.sync()
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const older = wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Older', notes: 'Older' }
      })
      expect(await older.then(() => 'saved', String)).includes('refuses')
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()

      // This login knows nothing about the edit before its own:
      const second = await loginTemporary(world, walletId, {
        a: { nativeAmount: '1' },
        b: { nativeAmount: '1' }
      })
      account = second.account
      await saveNewer(second.wallet, account)
      await second.wallet.sync()
      await account.logout()

      // Only what it did not change is left of the older one:
      const list = isListBusy ? holdSavedEdits() : undefined
      const next = await setup(world, 'phone')
      account = next.account
      expect((await findTestDatabase(account)).storage).equals('file')
      if (list != null) {
        // The older edit waits for the list, however often the wallet syncs:
        for (let i = 0; i < 2; ++i) await list.waitForSync(next.wallet)
        expect((await metaRow(account, walletId, 'a'))?.fileDirty).equals(1)

        // Another edit does not, and does not give up on the list either:
        await next.wallet.saveTxMetadata({
          txid: 'b',
          tokenId: null,
          metadata: { name: 'Other' }
        })
        expect(await metaRow(account, walletId, 'b')).deep.equals({
          name: 'Other',
          fileDirty: 0
        })
        await list.waitForSync(next.wallet)
        await whileBusy?.(next.wallet, account, world)
        fakeWorldTestConfig.onRead = undefined
      }
      await next.wallet.sync()
      await waitFor(
        async () =>
          JSON.stringify(await readNames(account, walletId)) ===
          JSON.stringify(expected),
        'the merged row'
      )
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  }

  /** Whether the app stays open until the list reads again. */
  async function checkMissedFile(isRestarted: boolean): Promise<void> {
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const txs = { a: { nativeAmount: '1' } }
    try {
      await first.changeSettings({ txs })
      await waitForTx(wallet, 'a')
      await wallet.sync()
      await account.logout()

      // An edit that the account file has not seen goes on the list:
      const second = await loginTemporary(world, walletId, txs)
      account = second.account
      await second.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Listed' }
      })
      await second.wallet.sync()
      await account.logout()

      // The next one reaches only its row, and the list will not read:
      const list = holdSavedEdits()
      const next = await setup(world, 'phone')
      account = next.account
      expect((await findTestDatabase(account)).storage).equals('file')
      await list.waitForSync(next.wallet)
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const newer = next.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Newer' }
      })
      expect(await newer.then(() => 'saved', String)).includes('refuses')
      fakeWorldTestConfig.failWrite = undefined
      expect(await metaRow(account, walletId, 'a')).deep.equals({
        name: 'Newer',
        fileDirty: 1
      })

      // Once the list reads again, it has nothing older to put back:
      let { wallet: last } = next
      if (isRestarted) await account.logout()
      fakeWorldTestConfig.onRead = undefined
      if (isRestarted) {
        const login = await setup(world, 'phone')
        account = login.account
        last = login.wallet
      }
      await last.sync()
      await waitFor(
        async () => (await metaRow(account, walletId, 'a'))?.fileDirty === 0,
        'the flush'
      )
      expect((await metaRow(account, walletId, 'a'))?.name).equals('Newer')
      expect((await waitForTx(last, 'a')).metadata?.name).equals('Newer')
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  }

  it('keeps a newer edit that misses its file while the list will not read', async function () {
    this.timeout(30000)
    await checkMissedFile(false)
  })

  it('keeps that edit past a logout too', async function () {
    this.timeout(30000)
    await checkMissedFile(true)
  })

  it('saves a waiting row whose transaction has no file', async function () {
    this.timeout(30000)
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const txs = { a: { nativeAmount: '1' }, b: { nativeAmount: '1' } }
    try {
      await first.changeSettings({ txs })
      const tx = await waitForTx(wallet, 'a')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const sent = wallet.saveTx({
        ...tx,
        metadata: { name: 'Sent' },
        txSecret: 'open sesame'
      })
      expect(await sent.then(() => 'saved', String)).includes('refuses')
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()

      // Something else is on the list, which then will not read:
      const second = await loginTemporary(world, walletId, txs)
      account = second.account
      await second.wallet.saveTxMetadata({
        txid: 'b',
        tokenId: null,
        metadata: { name: 'Other' }
      })
      await second.wallet.sync()
      await account.logout()

      const list = holdSavedEdits()
      const next = await setup(world, 'phone')
      account = next.account
      await list.waitForSync(next.wallet)
      await waitFor(
        async () => (await metaRow(account, walletId, 'a'))?.fileDirty === 0,
        'the flush'
      )
      expect((await metaRow(account, walletId, 'a'))?.name).equals('Sent')
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  })

  it('saves a sent name beside what another device has saved', async function () {
    this.timeout(30000)
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const txs = { a: { nativeAmount: '1' } }
    try {
      await first.changeSettings({ txs })
      const tx = await waitForTx(wallet, 'a')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const sent = wallet.saveTx({ ...tx, metadata: { name: 'Sent' } })
      expect(await sent.then(() => 'saved', String)).includes('refuses')
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()

      // The tablet makes the file, with a name for a token only:
      const tablet = await setup(world, 'tablet')
      account = tablet.account
      await tablet.changeSettings({ txs })
      await waitForTx(tablet.wallet, 'a')
      await tablet.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: 'badf00d5',
        metadata: { name: 'Token' }
      })
      await tablet.wallet.sync()
      await account.logout()

      const last = await setup(world, 'phone')
      account = last.account
      await last.wallet.sync()
      const readRow = async (): Promise<object | undefined> => {
        const { driver } = await findTestDatabase(account)
        const [row] = await driver.query<{ names: string; dirty: number }>(
          `SELECT json_array(doc ->> '$.tokens."".metadata.name',
                             doc ->> '$.tokens.badf00d5.metadata.name') AS names,
                  file_dirty AS dirty
             FROM tx_meta WHERE wallet_id = ? AND txid = 'a'`,
          [walletId]
        )
        return row
      }
      await waitFor(
        async () => (await readNames(account, walletId))?.dirty === 0,
        'the flush'
      )
      expect(await readRow()).deep.equals({
        names: '["Sent","Token"]',
        dirty: 0
      })
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()
    }
  })

  it('leaves the edits of a synced file out of a waiting row', async function () {
    this.timeout(30000)
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const txs = { a: { nativeAmount: '1' } }
    try {
      await first.changeSettings({ txs })
      const tx = await waitForTx(wallet, 'a')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const sent = wallet.saveTx({ ...tx, metadata: { name: 'Sent' } })
      expect(await sent.then(() => 'saved', String)).includes('refuses')
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()

      // The file is made without that, and with a token's name:
      const second = await loginTemporary(world, walletId, txs)
      account = second.account
      await second.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: 'badf00d5',
        metadata: { name: 'Token' }
      })
      await second.wallet.sync()
      await account.logout()

      const list = holdSavedEdits()
      const next = await setup(world, 'phone')
      account = next.account
      await list.waitForSync(next.wallet)
      await next.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { notes: 'Mine' }
      })
      const { driver } = await findTestDatabase(account)
      const [row] = await driver.query<{ tokens: string }>(
        `SELECT doc ->> '$.edits.tokens' AS tokens
           FROM tx_meta WHERE wallet_id = ? AND txid = 'a'`,
        [walletId]
      )
      expect(JSON.parse(row.tokens)).deep.equals({ '': ['name'] })
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  })

  it('keeps the secret of a transaction whose edits are replaced', async function () {
    this.timeout(30000)
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const txs = { a: { nativeAmount: '1' } }
    try {
      await first.changeSettings({ txs })
      const tx = await waitForTx(wallet, 'a')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const sent = wallet.saveTx({
        ...tx,
        metadata: { name: 'Sent' },
        txSecret: 'open sesame'
      })
      expect(await sent.then(() => 'saved', String)).includes('refuses')

      // Saving it again without the secret does not lose that:
      const again = wallet.saveTx({ ...tx, metadata: { name: 'Again' } })
      expect(await again.then(() => 'saved', String)).includes('refuses')
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()

      // The file is made by a login that knows of none of it:
      const second = await loginTemporary(world, walletId, txs)
      account = second.account
      await second.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: 'badf00d5',
        metadata: { name: 'Token' }
      })
      await second.wallet.sync()
      await account.logout()

      // This replaces the only edit that the row has:
      const list = holdSavedEdits()
      const third = await setup(world, 'phone')
      account = third.account
      await list.waitForSync(third.wallet)
      await third.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Mine' }
      })
      expect(await readNames(account, walletId)).deep.equals({
        name: 'Mine',
        notes: null,
        dirty: 1
      })
      await account.logout()
      fakeWorldTestConfig.onRead = undefined

      const fourth = await setup(world, 'phone')
      account = fourth.account
      await fourth.wallet.sync()
      await waitFor(
        async () => (await readNames(account, walletId))?.dirty === 0,
        'the flush'
      )
      await fourth.wallet.sync()
      await account.logout()

      // Another device only has the file:
      const last = await setup(world, 'tablet')
      account = last.account
      await last.changeSettings({ txs })
      await waitFor(
        async () => (await readNames(account, walletId))?.name === 'Mine',
        'the synced file'
      )
      const { txSecret } = await waitForTx(last.wallet, 'a')
      expect(txSecret).equals('open sesame')
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  })

  it('leaves a newer name alone once its own edits are saved', async function () {
    this.timeout(30000)
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const txs = { a: { nativeAmount: '1' } }
    try {
      // The file has the secret, and the row an edit that misses the file:
      await first.changeSettings({ txs })
      const tx = await waitForTx(wallet, 'a')
      await wallet.saveTx({
        ...tx,
        metadata: { name: 'Sent' },
        txSecret: 'open sesame'
      })
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const older = wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Older' }
      })
      expect(await older.then(() => 'saved', String)).includes('refuses')
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()

      // A newer edit of the same field then reaches the file:
      const second = await loginTemporary(world, walletId, txs)
      account = second.account
      await second.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Newer' }
      })
      await second.wallet.sync()
      await account.logout()

      // Another device changes it before this one syncs again:
      const tablet = await setup(world, 'tablet')
      account = tablet.account
      await tablet.changeSettings({ txs })
      await waitFor(
        async () => (await readNames(account, walletId))?.name === 'Newer',
        'the file on the tablet'
      )
      await waitForTx(tablet.wallet, 'a')
      await tablet.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Theirs' }
      })
      await tablet.wallet.sync()
      await account.logout()

      // The file has all that the row holds, so nothing is left to upload:
      const uploads: string[] = []
      fakeWorldTestConfig.onWrite = path => {
        if (path.includes('changes/transaction/')) uploads.push(path)
      }
      const last = await setup(world, 'phone')
      account = last.account
      await last.wallet.sync()
      await waitFor(async () => {
        const row = await readNames(account, walletId)
        return row?.name === 'Theirs' && row.dirty === 0
      }, 'the newer name')
      await last.wallet.sync()
      expect((await readNames(account, walletId))?.name).equals('Theirs')
      expect(uploads).deep.equals([])
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onWrite = undefined
      await account.logout()
    }
  })

  it('notes an edit made past a rescued row', async function () {
    this.timeout(30000)
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    const { id: walletId } = wallet
    const txs = { a: { nativeAmount: '1' } }
    const edit = async (
      wallet: EdgeCurrencyWallet,
      metadata: EdgeMetadataChange
    ): Promise<string> =>
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata })
        .then(() => 'saved', String)
    try {
      await first.changeSettings({ txs })
      await waitForTx(wallet, 'a')
      await wallet.sync()
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      expect(await edit(wallet, { name: 'Older', notes: 'Older' })).includes(
        'refuses'
      )
      fakeWorldTestConfig.failWrite = undefined
      await meetDamage(account)
      await account.logout()

      const second = await loginTemporary(world, walletId, txs)
      account = second.account
      expect(await edit(second.wallet, { name: 'Newer' })).equals('saved')
      await second.wallet.sync()
      await account.logout()

      // The damaged file stays while its edit waits for the list, so it still
      // has the older notes after this:
      const list = holdSavedEdits()
      const third = await setup(world, 'phone')
      account = third.account
      expect((await findTestDatabase(account)).storage).equals('temporary')
      await list.waitForSync(third.wallet)
      await third.changeSettings({ txs })
      await waitForTx(third.wallet, 'a')
      expect(await edit(third.wallet, { notes: 'Mine' })).equals('saved')
      await account.logout()
      fakeWorldTestConfig.onRead = undefined

      const last = await setup(world, 'phone')
      account = last.account
      expect((await findTestDatabase(account)).storage).equals('file')
      await last.wallet.sync()
      await waitFor(
        async () => (await readNames(account, walletId))?.dirty === 0,
        'the clean row'
      )
      expect(await readNames(account, walletId)).deep.equals({
        name: 'Newer',
        notes: 'Mine',
        dirty: 0
      })
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  })

  it('leaves a row waiting when nothing takes its place', async function () {
    this.timeout(30000)
    await checkOutOfReach(
      true,
      async (wallet, account) => {
        // The list reads again, but the synced file does not:
        fakeWorldTestConfig.onRead = path => {
          if (path.includes('transaction/')) throw new Error('EIO')
        }
        await wallet.saveTxMetadata({ txid: 'a', tokenId: null } as any)
        expect(await readNames(account, wallet.id)).deep.equals({
          name: 'Older',
          notes: 'Older',
          dirty: 1
        })
      },
      { name: 'Newer', notes: 'Newer', dirty: 0 },
      async wallet => {
        await wallet.saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Newer', notes: 'Newer' }
        })
      }
    )
  })

  it('notes a transaction saved over a row it could not read', async function () {
    this.timeout(60000)
    const whole = { name: 'Newer', notes: null, dirty: 0 }

    // The read fails, or finds something this version cannot use:
    for (const isRowThere of [false, true]) {
      await checkOutOfReach(
        false,
        undefined,
        whole,
        async (wallet, account) => {
          const tx = await waitForTx(wallet, 'a')
          const { driver } = await findTestDatabase(account)
          const { query } = driver
          if (isRowThere) {
            await driver.exec([
              {
                sql: `INSERT OR REPLACE INTO tx_meta (wallet_id, txid, doc)
                      VALUES (?, 'a',
                              jsonb('{"internal":"maybe","fileDirty":1}'))`,
                params: [wallet.id]
              }
            ])
          } else {
            driver.query = async (sql: string, params?: any): Promise<any> => {
              if (sql.includes('FROM tx_meta')) {
                throw new Error('disk I/O error')
              }
              return await query.call(driver, sql, params)
            }
          }
          await wallet.saveTx({ ...tx, metadata: { name: 'Newer' } })
          driver.query = query
        }
      )
    }
  })

  it('notes an edit that reaches its file only later', async function () {
    this.timeout(30000)
    await checkOutOfReach(
      false,
      undefined,
      undefined,
      async (wallet, account) => {
        fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
        const edit = wallet.saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Newer' }
        })
        expect(await edit.then(() => 'saved', String)).includes('refuses')
        fakeWorldTestConfig.failWrite = undefined
        await wallet.sync()
        await waitFor(
          async () => (await metaRow(account, wallet.id, 'a'))?.fileDirty === 0,
          'the flush'
        )
      }
    )
  })

  it('lists an edit at the next sync when the list fails to save', async function () {
    this.timeout(30000)
    await checkOutOfReach(false, undefined, undefined, async wallet => {
      const isList = (path: string): boolean => path.startsWith('savedEdits/')
      let refusals = 0
      fakeWorldTestConfig.failWrite = path => {
        if (!isList(path)) return false
        ++refusals
        return true
      }
      const writes: string[] = []
      fakeWorldTestConfig.onWrite = path => {
        if (isList(path)) writes.push(path)
      }
      try {
        await wallet.saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Newer' }
        })
        expect(refusals).greaterThan(0)
        fakeWorldTestConfig.failWrite = undefined
        await wallet.sync()
        await waitFor(() => writes.length > 0, 'the list')
      } finally {
        fakeWorldTestConfig.failWrite = undefined
        fakeWorldTestConfig.onWrite = undefined
      }
    })
  })

  it('keeps what comes with a transaction when its file fails', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    const { driver } = await findTestDatabase(account)
    const { query } = driver
    const readRow = async (): Promise<unknown> => {
      const [row] = await query.call(
        driver,
        `SELECT doc ->> '$.secret' AS secret, file_dirty AS dirty
           FROM tx_meta WHERE txid = 'a' AND wallet_id = ?`,
        [wallet.id]
      )
      return row
    }
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      const tx = await waitForTx(wallet, 'a')
      let failures = 1
      driver.query = async (sql: string, params?: any): Promise<any> => {
        if (sql.includes('FROM tx_meta') && failures-- > 0) {
          throw new Error('disk I/O error')
        }
        return await query.call(driver, sql, params)
      }
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      const sent = wallet.saveTx({ ...tx, txSecret: 'open sesame' })
      expect(await sent.then(() => 'saved', String)).includes('refuses')
      expect(await readRow()).deep.equals({ secret: 'open sesame', dirty: 1 })

      // Saving it again without the secret does not lose what the row holds:
      failures = 1
      const again = wallet.saveTx({ ...tx, metadata: { name: 'Again' } })
      expect(await again.then(() => 'saved', String)).includes('refuses')
      expect(failures).lessThan(1)
      expect(await readRow()).deep.equals({ secret: 'open sesame', dirty: 1 })
      expect((await metaRow(account, wallet.id, 'a'))?.name).equals('Again')

      fakeWorldTestConfig.failWrite = undefined
      const writes: string[] = []
      fakeWorldTestConfig.onWrite = path => {
        if (path.includes('transaction/')) writes.push(path)
      }
      await wallet.sync()
      await waitFor(() => writes.length > 0, 'the file')
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'a'))?.fileDirty === 0,
        'the clean row'
      )
      expect(await readRow()).deep.equals({ secret: 'open sesame', dirty: 0 })
    } finally {
      driver.query = query
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onWrite = undefined
      await account.logout()
    }
  })

  it('keeps an edit made while the account file was out of reach', async function () {
    this.timeout(30000)
    await checkOutOfReach(false)
  })

  it('keeps that edit when the list of it reads only later', async function () {
    this.timeout(30000)
    await checkOutOfReach(true)
  })

  it('says so when the list turns out to be damaged only later', async function () {
    this.timeout(30000)
    logs.length = 0
    await checkOutOfReach(
      true,
      async (wallet, account, world) => {
        expect(findWarnings()).has.lengthOf(1)
        expect(findWarnings()[0]).includes('unsaved edits that wait for it: 1')

        // Another run of the app on this device puts the damage there:
        const { name = '' } = await findTestDatabase(account)
        await world.makeEdgeContext({
          ...contextOptions,
          device: 'phone',
          extraFiles: { [`savedEdits/${name}.json`]: '{' }
        })
      },
      // Nothing says any more that the file is newer:
      { name: 'Older', notes: 'Older', dirty: 0 }
    )
    expect(findWarnings()).has.lengthOf(2)
    expect(findWarnings()[1]).includes(
      'unsaved edits that may replace newer ones: 1'
    )
  })

  it('says so in a login on a temporary database too', async function () {
    this.timeout(30000)
    const first = await setup(undefined, 'phone')
    const { wallet, world } = first
    let { account } = first
    try {
      const { name = '' } = await findTestDatabase(account)
      await account.logout()
      await world.makeEdgeContext({
        ...contextOptions,
        device: 'phone',
        extraFiles: { [`savedEdits/${name}.json`]: '{' }
      })

      logs.length = 0
      holdSavedEdits()
      const second = await loginTemporary(world, wallet.id, {
        a: { nativeAmount: '1' }
      })
      account = second.account
      expect(findWarnings()).has.lengthOf(1)
      expect(findWarnings()[0]).includes('EIO')

      // Now the device reads the file, and there is no list in it:
      fakeWorldTestConfig.onRead = undefined
      await second.wallet.sync()
      await waitFor(() => findWarnings().length > 1, 'the second warning')
      expect(findWarnings()).has.lengthOf(2)
      expect(findWarnings()[1]).not.includes('EIO')
    } finally {
      fakeWorldTestConfig.onRead = undefined
      await account.logout()
    }
  })

  it('changes only what was edited in a file that may be newer', async function () {
    this.timeout(30000)
    await checkOutOfReach(
      true,
      async (wallet, account) => {
        const edit = async (notes: string): Promise<string> =>
          await wallet
            .saveTxMetadata({ txid: 'a', tokenId: null, metadata: { notes } })
            .then(() => 'saved', String)
        const waiting = { name: 'Older', notes: 'Older', dirty: 1 }

        // An edit that cannot reach the file is refused, not left in doubt:
        fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
        expect(await edit('Refused')).includes('refuses')
        fakeWorldTestConfig.failWrite = undefined
        const { onRead } = fakeWorldTestConfig
        fakeWorldTestConfig.onRead = path => {
          onRead?.(path)
          if (path.includes('transaction/')) throw new Error('EIO')
        }
        expect(await edit('Refused')).includes('Cannot read the metadata')
        fakeWorldTestConfig.onRead = onRead
        expect(await readNames(account, wallet.id)).deep.equals(waiting)

        // Readers see one that does, and the older name goes on waiting:
        expect(await edit('Mine')).equals('saved')
        expect(await readNames(account, wallet.id)).deep.equals({
          ...waiting,
          notes: 'Mine'
        })
        expect((await waitForTx(wallet, 'a')).metadata?.notes).equals('Mine')
      },
      { name: 'Newer', notes: 'Mine', dirty: 0 }
    )
  })

  it('ends a waiting row once all of its edits are replaced', async function () {
    this.timeout(30000)
    const metadata = { name: 'Mine', notes: 'Mine' }
    const saved = { ...metadata, dirty: 0 }
    await checkOutOfReach(
      true,
      async (wallet, account) => {
        await wallet.saveTxMetadata({ txid: 'a', tokenId: null, metadata })
        expect(await readNames(account, wallet.id)).deep.equals(saved)
      },
      saved
    )
  })

  it('keeps an edit apart from a row when the list reads meanwhile', async function () {
    this.timeout(30000)
    await checkOutOfReach(
      true,
      async wallet => {
        const [{ savedEdits }] = [...openAccountDatabases.values()]
        const { settle } = savedEdits
        savedEdits.settle = async (driver, ref) => {
          savedEdits.settle = settle
          await settle(driver, ref)
          fakeWorldTestConfig.onRead = undefined
          expect(await savedEdits.read()).has.lengthOf(1)
        }
        await wallet.saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { notes: 'Mine' }
        })
      },
      { name: 'Newer', notes: 'Mine', dirty: 0 }
    )
  })

  it('leaves a waiting row alone when a transaction is saved again', async function () {
    this.timeout(30000)
    await checkOutOfReach(true, async (wallet, account) => {
      const tx = await waitForTx(wallet, 'a')
      await wallet.saveTx({ ...tx, metadata: { name: 'Again' } })
      expect(await readNames(account, wallet.id)).deep.equals({
        name: 'Older',
        notes: 'Older',
        dirty: 1
      })
    })
  })

  it('keeps an unreadable edit when its row could not be read either', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    const { driver } = await findTestDatabase(account)
    const { query } = driver
    const readRow = async (): Promise<unknown> =>
      await query.call(
        driver,
        `SELECT json(doc) AS doc FROM tx_meta
          WHERE txid = 'a' AND wallet_id = ?`,
        [wallet.id]
      )
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      const tx = await waitForTx(wallet, 'a')
      await driver.exec([
        {
          sql: `INSERT INTO tx_meta (wallet_id, txid, doc) VALUES
                  (?, 'a', jsonb('{"internal":"maybe","fileDirty":1}'))`,
          params: [wallet.id]
        }
      ])
      const before = await readRow()

      // Only one read fails, so a write could replace the row:
      let failures = 1
      driver.query = async (sql: string, params?: any): Promise<any> => {
        if (sql.includes('FROM tx_meta') && failures-- > 0) {
          throw new Error('disk I/O error')
        }
        return await query.call(driver, sql, params)
      }
      const save = async (): Promise<string> =>
        await wallet
          .saveTx({ ...tx, metadata: { name: 'Newer' } })
          .then(() => 'saved', String)
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      expect(await save()).includes('refuses')
      expect(await readRow()).deep.equals(before)

      failures = 1
      fakeWorldTestConfig.failWrite = undefined
      expect(await save()).equals('saved')
      expect(await readRow()).deep.equals(before)
    } finally {
      driver.query = query
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()
    }
  })

  it('keeps an unsaved edit whose list of changes it cannot read', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    const edit = async (name: string): Promise<string> =>
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata: { name } })
        .then(() => 'saved', String)
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      expect(await edit('Synced')).equals('saved')
      await wallet.sync()
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      expect(await edit('Unsaved')).includes('refuses to write')
      fakeWorldTestConfig.failWrite = undefined

      const { driver } = await findTestDatabase(account)
      await driver.exec([
        {
          sql: `UPDATE tx_meta SET doc = jsonb_set(doc, '$.edits', 7)
                 WHERE txid = 'a' AND wallet_id = ?`,
          params: [wallet.id]
        }
      ])
      const writes: string[] = []
      fakeWorldTestConfig.onWrite = path => {
        if (path.includes('transaction/')) writes.push(path)
      }
      logs.length = 0
      await wallet.sync()
      await waitFor(
        () =>
          logs.some(line => line.includes('cannot read the unsaved metadata')),
        'the warning'
      )
      // Without the list, there is no telling which fields are newer:
      expect(await edit('Newer')).includes('an earlier edit cannot be read')
      expect(writes).deep.equals([])
      expect(await metaRow(account, wallet.id, 'a')).deep.equals({
        name: 'Unsaved',
        fileDirty: 1
      })
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onWrite = undefined
      await account.logout()
    }
  })

  it('never saves an unsaved edit over a synced file it cannot read', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet } = fixture
    const settings = { txs: { a: { nativeAmount: '1' } } }
    const save = async (
      target: EdgeCurrencyWallet,
      name: string
    ): Promise<void> => {
      await target.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name }
      })
    }
    try {
      await fixture.changeSettings(settings)
      await waitForTx(wallet, 'a')
      await save(wallet, 'Old')
      await wallet.sync()
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      await save(wallet, 'Mine').catch(() => {})
      fakeWorldTestConfig.failWrite = undefined

      const other = await setup(fixture.world, 'tablet')
      await other.changeSettings(settings)
      await waitForTx(other.wallet, 'a')
      await save(other.wallet, 'Theirs')
      await other.wallet.sync()
      await other.account.logout()

      let refused = false
      const writes: string[] = []
      fakeWorldTestConfig.onRead = path => {
        if (!path.includes('transaction/')) return
        refused = true
        throw new Error('The fake disk is busy')
      }
      fakeWorldTestConfig.onWrite = path => {
        if (/changes\/.*transaction\//.test(path)) writes.push(path)
      }
      await wallet.sync()
      await waitFor(() => refused, 'the reload')
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(writes).deep.equals([])
      expect((await metaRow(account, wallet.id, 'a'))?.fileDirty).equals(1)
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      fakeWorldTestConfig.onRead = undefined
      fakeWorldTestConfig.onWrite = undefined
      await account.logout()
    }
  })

  it('never saves an edit over a file it cannot read', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet } = fixture
    const isTxFile = (path: string): boolean => path.includes('transaction/')
    const edit = async (metadata: object): Promise<string> =>
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata })
        .then(() => 'saved', String)
    const expectEdited = async (): Promise<void> => {
      const { metadata, txSecret } = await waitForTx(wallet, 'a')
      expect(metadata).includes({ name: 'Bob', notes: 'Food' })
      expect(txSecret).equals('open sesame')
    }
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      const tx = await waitForTx(wallet, 'a')
      await wallet.saveTx({ ...tx, txSecret: 'open sesame' })
      expect(await edit({ name: 'Bob', notes: 'Rent' })).equals('saved')
      await wallet.sync()

      const writes: string[] = []
      fakeWorldTestConfig.onWrite = path => {
        if (isTxFile(path)) writes.push(path)
      }
      const busy = (path: string): void => {
        if (isTxFile(path)) throw new Error('The fake disk is busy')
      }
      fakeWorldTestConfig.onRead = busy
      expect(await edit({ notes: 'Food' })).includes('The fake disk is busy')

      // Readers see the edit, on top of everything the row had:
      await expectEdited()
      expect((await metaRow(account, wallet.id, 'a'))?.fileDirty).equals(1)

      // Saving the transaction again is no edit, and leaves the file alone:
      await wallet.saveTx(tx)
      expect(writes).deep.equals([])

      // The disk works again, so the flush merges the edit into the file:
      fakeWorldTestConfig.onRead = undefined
      await wallet.sync()
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'a'))?.fileDirty === 0,
        'the flush'
      )
      expect(writes.length).greaterThan(0)
      await expectEdited()
    } finally {
      fakeWorldTestConfig.onRead = undefined
      fakeWorldTestConfig.onWrite = undefined
      await account.logout()
    }
  })

  it('never saves an edit over a file from a newer version', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      const edit = async (name: string): Promise<void> => {
        await wallet.saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name }
        })
      }
      await edit('Bob')
      const [path] = Object.keys(await wallet.disklet.list('transaction'))
      const file = JSON.parse(await wallet.disklet.getText(path))
      const newer = JSON.stringify({
        ...file,
        savedAction: { actionType: '?' }
      })
      await wallet.disklet.setText(path, newer)

      const error = await edit('Alice').catch(String)
      expect(error).includes('Cannot read the metadata to change')
      expect(await wallet.disklet.getText(path)).equals(newer)
      expect(await metaRow(account, wallet.id, 'a')).deep.equals({
        name: 'Alice',
        fileDirty: 1
      })

      // The flush leaves it alone as well:
      await wallet.sync()
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(await wallet.disklet.getText(path)).equals(newer)
    } finally {
      await account.logout()
    }
  })

  it('keeps what another device synced under an unsaved edit', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet } = fixture
    const settings = {
      txs: {
        a: { nativeAmount: '1' },
        b: { nativeAmount: '5', tokenId: 'badf00d5' }
      }
    }
    try {
      await wallet.changeEnabledTokenIds(['badf00d5'])
      await fixture.changeSettings(settings)
      await waitForTx(wallet, 'a')
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Old', notes: 'Old notes' }
      })
      await wallet.sync()

      // This device's edits never reach the file:
      let failures = 0
      const countFailure = (): void => {
        ++failures
      }
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      await wallet
        .saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { exchangeAmount: { 'iso:USD': 2 }, name: 'Mine' }
        })
        .catch(countFailure)
      await wallet
        .saveTxMetadata({ txid: 'a', tokenId: null, metadata: { notes: null } })
        .catch(countFailure)
      await wallet
        .saveTxAction({
          txid: 'a',
          tokenId: null,
          assetAction: { assetActionType: 'stake' },
          savedAction: {
            actionType: 'stake',
            pluginId: 'fakecoin',
            stakeAssets: []
          }
        })
        .catch(countFailure)
      expect(failures).equals(3)
      fakeWorldTestConfig.failWrite = undefined

      // Another device changes the same file, for another asset:
      const other = await setup(fixture.world, 'tablet')
      await other.changeSettings(settings)
      await waitForTx(other.wallet, 'a')
      await other.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: 'badf00d5',
        metadata: { name: 'Theirs' }
      })
      // And other fields of the same asset:
      await other.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: {
          category: 'Expense:Theirs',
          exchangeAmount: { 'iso:EUR': 3 },
          name: 'Theirs',
          notes: 'Their notes'
        }
      })
      await other.wallet.sync()
      await other.account.logout()

      await wallet.sync()
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'a'))?.fileDirty === 0,
        'the flush'
      )
      const { driver } = await findTestDatabase(account)
      const [row] = await driver.query<{ doc: string }>(
        "SELECT json(doc) AS doc FROM tx_meta WHERE txid = 'a' AND wallet_id = ?",
        [wallet.id]
      )
      const { tokens } = JSON.parse(row.doc)
      expect(tokens[''].metadata).deep.equals({
        category: 'Expense:Theirs',
        exchangeAmount: { 'iso:EUR': 3, 'iso:USD': 2 },
        name: 'Mine'
      })
      expect(tokens[''].assetAction).deep.equals({ assetActionType: 'stake' })
      expect(tokens.badf00d5.metadata.name).equals('Theirs')

      // Nothing knows an amount for that asset, so the edit made none up:
      const rows = await driver.query(
        `SELECT token_id, native_amount_key IS NULL AS blank FROM tx_asset_idx
          WHERE txid = 'a' AND wallet_id = ? ORDER BY token_id`,
        [wallet.id]
      )
      expect(rows).deep.equals([
        { token_id: '', blank: 0 },
        { token_id: 'badf00d5', blank: 1 }
      ])
    } finally {
      await account.logout()
    }
  })

  /**
   * Lets an edit reach its file two syncs late, and checks that the last one
   * announces what the file had from another device.
   */
  async function checkLateFileWrite(
    beforeLastSync: (fixture: Fixture) => Promise<void>
  ): Promise<void> {
    const fixture = await setup(undefined, 'phone')
    const { account, events, wallet } = fixture
    const settings = { txs: { a: { nativeAmount: '1' } } }
    try {
      await fixture.changeSettings(settings)
      await waitForTx(wallet, 'a')
      await wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Old' }
      })
      await wallet.sync()

      // The edit cannot reach the file, and still cannot once the other
      // device's change has arrived:
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      await wallet
        .saveTxMetadata({
          txid: 'a',
          tokenId: null,
          metadata: { name: 'Mine' }
        })
        .catch(() => {})
      fakeWorldTestConfig.failWrite = undefined
      const other = await setup(fixture.world, 'tablet')
      await other.changeSettings(settings)
      await waitForTx(other.wallet, 'a')
      await other.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { category: 'Expense:Theirs' }
      })
      await other.wallet.sync()
      await other.account.logout()
      let failures = 0
      fakeWorldTestConfig.failWrite = path => {
        // Not the sync's own copy, which goes in the `data` folder:
        if (!path.includes('changes/transaction/')) return false
        ++failures
        return true
      }
      await wallet.sync()
      await waitFor(() => failures > 0, 'the failed flush')
      await new Promise(resolve => setTimeout(resolve, 200))
      expect((await waitForTx(wallet, 'a')).metadata?.category).equals(
        undefined
      )

      // The disk works again:
      fakeWorldTestConfig.failWrite = undefined
      await beforeLastSync(fixture)
      events.length = 0
      await wallet.sync()
      await waitFor(() => lastEventFor(events, 'a') != null, 'the event')
      const { metadata } = lastEventFor(events, 'a') ?? {}
      expect(metadata?.name).equals('Mine')
      expect(metadata?.category).equals('Expense:Theirs')
    } finally {
      fakeWorldTestConfig.failWrite = undefined
      await account.logout()
    }
  }

  it('reports what a late file write takes from another device', async function () {
    this.timeout(15000)
    await checkLateFileWrite(async () => {})
  })

  it('reports what a late file write takes as other files change', async function () {
    this.timeout(15000)
    await checkLateFileWrite(async ({ wallet, world }) => {
      const other = await setup(world, 'tablet')
      await other.wallet.renameWallet('Renamed Elsewhere')
      await other.wallet.sync()
      await other.account.logout()
      expect(wallet.name).not.equals('Renamed Elsewhere')
      fakeServerTestConfig.omitChange = path => path.startsWith('transaction/')
    })
  })

  it('shows older metadata once its token is added', async function () {
    this.timeout(15000)
    const { account, wallet } = await setup()
    try {
      const { driver } = await findTestDatabase(account)
      const doc = {
        txid: 'old',
        internal: true,
        creationDate: 1500000000,
        currencies: { LATE: { metadata: { name: 'Rent' } } },
        tokens: {},
        fileDirty: 0
      }
      await driver.exec([
        {
          sql: 'INSERT INTO tx_meta (wallet_id, txid, doc) VALUES (?, ?, jsonb(?))',
          params: [wallet.id, 'old', JSON.stringify(doc)]
        }
      ])
      const tokenId = await account.currencyConfig.fakecoin.addCustomToken({
        currencyCode: 'LATE',
        displayName: 'Late token',
        denominations: [{ multiplier: '1000', name: 'LATE' }],
        networkLocation: { contractAddress: '0x1a7e' }
      })
      await waitFor(async () => {
        const rows = await driver.query<{ name: string }>(
          `SELECT json_extract(doc, '$.tokens.' || json_quote(?) || '.metadata.name') AS name
             FROM tx_meta WHERE txid = 'old'`,
          [tokenId]
        )
        return rows[0].name === 'Rent'
      }, 'the metadata')
    } finally {
      await account.logout()
    }
  })

  it('shows older metadata once an update brings its token', async function () {
    this.timeout(15000)
    const first = await setup(undefined, 'phone')
    const { driver } = await findTestDatabase(first.account)
    await first.wallet.dumpData()
    const doc = {
      txid: 'old',
      internal: true,
      creationDate: 1500000000,
      currencies: { LATE: { metadata: { name: 'Rent' } } },
      tokens: {},
      fileDirty: 0
    }
    await driver.exec([
      {
        sql: 'INSERT INTO tx_meta (wallet_id, txid, doc) VALUES (?, ?, jsonb(?))',
        params: [first.wallet.id, 'old', JSON.stringify(doc)]
      }
    ])
    await first.account.logout()

    // The next version of the plugin knows the token, and the user has added
    // none of their own:
    const plugin: { getBuiltinTokens?: () => Promise<EdgeTokenMap> } =
      fakeCurrencyPlugin
    const { getBuiltinTokens } = plugin
    plugin.getBuiltinTokens = async () => ({
      ...(await getBuiltinTokens?.()),
      '1a7e': {
        currencyCode: 'LATE',
        displayName: 'Late token',
        denominations: [{ multiplier: '1000', name: 'LATE' }],
        networkLocation: { contractAddress: '0x1a7e' }
      }
    })
    try {
      const next = await setup(first.world, 'phone')
      const { driver } = await findTestDatabase(next.account)
      await waitFor(async () => {
        const [row] = await driver.query<{ name: string }>(
          `SELECT doc ->> '$.tokens.1a7e.metadata.name' AS name
             FROM tx_meta WHERE txid = 'old'`
        )
        return row.name === 'Rent'
      }, 'the metadata')
      await next.account.logout()
    } finally {
      plugin.getBuiltinTokens = getBuiltinTokens
    }
  })

  it('updates the wallet while older metadata is still filed', async function () {
    const fixture = await setup()
    const { account, wallet } = fixture
    const { driver } = await findTestDatabase(account)
    const { query } = driver
    let release = (): void => {}
    try {
      await wallet.dumpData()
      await new Promise(resolve => setTimeout(resolve, 100))
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      let held = false
      driver.query = async (sql, params) => {
        if (sql.includes('$.currencies')) {
          held = true
          await gate
        }
        return await query(sql, params)
      }
      await account.currencyConfig.fakecoin.addCustomToken({
        currencyCode: 'LATE',
        displayName: 'Late token',
        denominations: [{ multiplier: '1000', name: 'LATE' }],
        networkLocation: { contractAddress: '0x1a7e' }
      })
      await waitFor(() => held, 'the filing')
      await fixture.changeSettings({ balance: 77 })
      await waitFor(() => wallet.balanceMap.get(null) === '77', 'the balance')
    } finally {
      release()
      driver.query = query
      await account.logout()
    }
  })

  it('takes assets it did not edit from the synced file', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet } = fixture
    const settings = {
      txs: {
        a: { nativeAmount: '1' },
        b: { nativeAmount: '5', tokenId: 'badf00d5' }
      }
    }
    const save = async (
      target: EdgeCurrencyWallet,
      tokenId: string | null,
      name: string
    ): Promise<void> =>
      await target.saveTxMetadata({ txid: 'a', tokenId, metadata: { name } })
    try {
      await wallet.changeEnabledTokenIds(['badf00d5'])
      await fixture.changeSettings(settings)
      await waitForTx(wallet, 'a')
      await save(wallet, null, 'Old')
      await save(wallet, 'badf00d5', 'Old token')
      await wallet.sync()

      // This device's edit is to the chain's own asset, and stays unsaved:
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      await save(wallet, null, 'Mine').catch((error: unknown) => {
        expect(error).instanceOf(Error)
      })
      fakeWorldTestConfig.failWrite = undefined

      const other = await setup(fixture.world, 'tablet')
      await other.changeSettings(settings)
      await waitForTx(other.wallet, 'a')
      await save(other.wallet, 'badf00d5', 'Theirs')
      await other.wallet.sync()
      await other.account.logout()

      await wallet.sync()
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'a'))?.fileDirty === 0,
        'the flush'
      )
      const { driver } = await findTestDatabase(account)
      const [row] = await driver.query<{ doc: string }>(
        "SELECT json(doc) AS doc FROM tx_meta WHERE txid = 'a' AND wallet_id = ?",
        [wallet.id]
      )
      const { tokens } = JSON.parse(row.doc)
      expect(tokens[''].metadata.name).equals('Mine')
      expect(tokens.badf00d5.metadata.name).equals('Theirs')
    } finally {
      await account.logout()
    }
  })

  it('edits an asset the engine has not reported this session', async function () {
    this.timeout(15000)
    const first = await setup(undefined, 'phone')
    await first.wallet.changeEnabledTokenIds(['badf00d5'])
    await first.changeSettings({
      txs: { a: { nativeAmount: '-7', tokenId: 'badf00d5', blockHeight: 1 } }
    })
    await waitFor(
      async () =>
        (await first.wallet.getNumTransactions({ tokenId: 'badf00d5' })) === 1,
      'the token transaction'
    )
    await first.account.logout()

    // The engine now reports the same transaction for the chain's own asset:
    const next = await setup(first.world, 'phone')
    try {
      await next.changeSettings({
        txs: { a: { nativeAmount: '-2', blockHeight: 9 } }
      })
      await waitFor(
        async () => (await waitForTx(next.wallet, 'a')).blockHeight === 9,
        'the new report'
      )
      await next.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: 'badf00d5',
        metadata: { name: 'Token' }
      })
      await waitFor(
        () => lastEventFor(next.events, 'a')?.metadata?.name === 'Token',
        'the edit event'
      )
      const [tx] = await next.wallet.getTransactions({ tokenId: 'badf00d5' })
      expect(tx.nativeAmount).equals('-7')
      expect(tx.blockHeight).equals(9)
    } finally {
      await next.account.logout()
    }
  })

  it('edits an asset only the metadata knows about', async function () {
    this.timeout(15000)
    const first = await setup(undefined, 'phone')
    await first.changeSettings({
      txs: { a: { nativeAmount: '-7', tokenId: 'badf00d5', blockHeight: 1 } }
    })
    await waitFor(
      async () =>
        (await first.wallet.getNumTransactions({ tokenId: 'badf00d5' })) === 1,
      'the token transaction'
    )
    // The settings are saved, and the next engine would report from them:
    await first.changeSettings({ txs: {} })
    await first.account.logout()

    const next = await setup(first.world, 'phone')
    try {
      await next.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'Gas' }
      })
      expect((await metaRow(next.account, next.wallet.id, 'a'))?.name).equals(
        'Gas'
      )

      // No amount was made up for the chain's own asset, even once the
      // transaction is written again:
      await next.wallet.saveTxMetadata({
        txid: 'a',
        tokenId: 'badf00d5',
        metadata: { name: 'Token' }
      })
      await waitFor(
        () => lastEventFor(next.events, 'a')?.metadata?.name === 'Token',
        'the edit event'
      )
      expect(await next.wallet.getTransactions({ tokenId: null })).deep.equals(
        []
      )
      const { driver } = await findTestDatabase(next.account)
      const [row] = await driver.query<{ amounts: string }>(
        "SELECT doc ->> '$.nativeAmounts' AS amounts FROM tx_chain WHERE txid = 'a'"
      )
      expect(JSON.parse(row.amounts)).deep.equals({ badf00d5: '-7' })
    } finally {
      await next.account.logout()
    }
  })

  it('corrects a confirmation read before the height was known', async function () {
    this.timeout(15000)
    accountCacheSaverConfig.throttleMs = 50
    const first = await setup(undefined, 'phone')
    await first.wallet.changeEnabledTokenIds(['badf00d5'])
    await first.changeSettings({
      txs: {
        a: { nativeAmount: '1', blockHeight: 90 },
        b: { nativeAmount: '2', tokenId: 'badf00d5', blockHeight: 90 }
      }
    })
    await waitForTx(first.wallet, 'a')
    // The settings are saved, and the next engine would report from them:
    await first.changeSettings({ txs: {} })
    // Let the wallet cache save, so the next login shows it with no engine:
    await new Promise(resolve => setTimeout(resolve, 200))
    await first.account.logout()

    // The next engine reports neither of them:
    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    fakePluginTestConfig.engineHeight = 100
    const next = await setup(first.world, 'phone')
    try {
      expect((await waitForTx(next.wallet, 'a')).confirmations).equals(
        'syncing'
      )
      const [token] = await next.wallet.getTransactions({ tokenId: 'badf00d5' })
      expect(token.confirmations).equals('syncing')

      engineGate.release()
      await waitFor(
        () =>
          lastEventFor(next.events, 'a') != null &&
          lastEventFor(next.events, 'b') != null,
        'the corrected transactions'
      )
      expect(lastEventFor(next.events, 'a')?.confirmations).equals('confirmed')
      expect(lastEventFor(next.events, 'b')).includes({
        confirmations: 'confirmed',
        nativeAmount: '2',
        tokenId: 'badf00d5'
      })

      // Settled, so later blocks say nothing:
      next.events.length = 0
      await next.changeSettings({ blockHeight: 101 })
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(next.events).deep.equals([])
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  })

  it('announces no height at startup when nothing was read', async function () {
    const heights: number[] = []
    fakePluginTestConfig.engineHeight = 100
    fakePluginTestConfig.onEngineCallbacks = (walletId, callbacks) => {
      const { onBlockHeightChanged } = callbacks
      Object.assign(callbacks, {
        onBlockHeightChanged(height: number) {
          heights.push(height)
          onBlockHeightChanged(height)
        }
      })
    }
    const { account, wallet } = await setup()
    try {
      // This waits for the engine:
      await wallet.dumpData()
      await new Promise(resolve => setTimeout(resolve, 50))
      // The fake engine reports a height of its own as it is created:
      expect(heights).not.includes(100)
    } finally {
      await account.logout()
    }
  })

  it('does not undo a report that lands during an edit', async function () {
    const fixture = await setup()
    const { wallet } = fixture
    try {
      await fixture.changeSettings({ txs: { a: { nativeAmount: '1' } } })
      await waitForTx(wallet, 'a')
      // Hold the edit just after its file lands:
      let release: () => void = () => {}
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      const written = new Promise<void>(resolve => {
        fakeWorldTestConfig.onWrite = path => {
          if (!path.includes('transaction/')) return
          fakeWorldTestConfig.writeGate = gate
          resolve()
        }
      })
      const edit = wallet.saveTxMetadata({
        txid: 'a',
        tokenId: null,
        metadata: { name: 'One' }
      })
      await written
      await new Promise(resolve => setTimeout(resolve, 10))
      fakeWorldTestConfig.onWrite = undefined
      fakeWorldTestConfig.writeGate = undefined

      await fixture.changeSettings({
        txs: { a: { nativeAmount: '1', blockHeight: 9 } }
      })
      release()
      await edit
      await new Promise(resolve => setTimeout(resolve, 50))
      expect((await waitForTx(wallet, 'a')).blockHeight).equals(9)
    } finally {
      fakeWorldTestConfig.onWrite = undefined
      fakeWorldTestConfig.writeGate = undefined
      await fixture.account.logout()
    }
  })

  it('replaces only the rows a sync changed', async function () {
    this.timeout(15000)
    const fixture = await setup()
    const { account, wallet } = fixture
    try {
      await fixture.changeSettings({
        txs: { x: { nativeAmount: '1' }, y: { nativeAmount: '2' } }
      })
      await waitForTx(wallet, 'y')
      await wallet.saveTxMetadata({
        txid: 'x',
        tokenId: null,
        metadata: { name: 'X1' }
      })
      await wallet.saveTxMetadata({
        txid: 'y',
        tokenId: null,
        metadata: { name: 'Y1' }
      })
      await wallet.sync()

      const { driver } = await findTestDatabase(account)
      const readRow = async (txid: string): Promise<unknown> =>
        await driver.query(
          'SELECT rowid, json(doc) AS doc FROM tx_meta WHERE wallet_id = ? AND txid = ?',
          [wallet.id, txid]
        )
      const yBefore = await readRow('y')

      // Another device edits x only:
      const other = await fixture.world.makeEdgeContext(contextOptions)
      const otherAccount = await other.loginWithPIN(
        fakeUser.username,
        fakeUser.pin
      )
      const otherWallet = await otherAccount.waitForCurrencyWallet(wallet.id)
      await otherAccount.currencyConfig.fakecoin.changeUserSettings({
        txs: { x: { nativeAmount: '1' }, y: { nativeAmount: '2' } }
      })
      await otherWallet.sync()
      await waitForTx(otherWallet, 'x')
      await otherWallet.saveTxMetadata({
        txid: 'x',
        tokenId: null,
        metadata: { name: 'X2' }
      })
      await otherWallet.sync()
      await otherAccount.logout()

      // Let the events for the edits above go out first:
      await new Promise(resolve => setTimeout(resolve, 100))
      fixture.events.length = 0
      await wallet.sync()
      await waitFor(
        async () => (await metaRow(account, wallet.id, 'x'))?.name === 'X2',
        'the synced edit'
      )
      expect(await readRow('y')).deep.equals(yBefore)

      // A list on screen listens to its wallet, and hears about it:
      await waitFor(
        () => lastEventFor(fixture.events, 'x')?.metadata?.name === 'X2',
        'the wallet event'
      )
    } finally {
      await account.logout()
    }
  })
})

describe('one-shot metadata mirror', function () {
  afterEach(function () {
    txMetaMirrorConfig.chunkSize = 50
    txMetaMirrorConfig.beforeChunk = undefined
    fakeWorldTestConfig.failWrite = undefined
    fakeWorldTestConfig.onRead = undefined
    fakePluginTestConfig.engineGate = undefined
    accountCacheSaverConfig.throttleMs = 5000
  })

  /**
   * A device whose database is new while its repo is not: the files are on
   * its disk, and no sync will ever mention them again. That is an upgrade
   * from a build with no database, or a database rebuilt from scratch.
   */
  async function makeDeviceWithFiles(): Promise<{
    world: EdgeFakeWorld
    walletId: string
  }> {
    const first = await setup(undefined, 'phone')
    const { account, wallet } = first
    await first.changeSettings({
      txs: {
        m1: { nativeAmount: '1' },
        m2: { nativeAmount: '2' },
        m3: { nativeAmount: '3' }
      }
    })
    await waitForTx(wallet, 'm3')
    for (const txid of ['m1', 'm2', 'm3']) {
      await wallet.saveTxMetadata({
        txid,
        tokenId: null,
        metadata: { name: `Name ${txid}`, notes: `Notes ${txid}` }
      })
    }
    await wallet.sync()
    // The settings are saved, and the next engine would report from them:
    await first.changeSettings({ txs: {} })
    // Let the wallet cache save, so a login can show it with no engine:
    await new Promise(resolve => setTimeout(resolve, 200))

    // Forget every row, as a new database would:
    const { driver } = await findTestDatabase(account)
    await driver.exec([
      { sql: 'DELETE FROM tx_meta WHERE wallet_id = ?', params: [wallet.id] },
      // An edit goes back through the engine's report, which stores it too:
      {
        sql: `UPDATE tx_chain SET doc = jsonb_set(doc, '$.tokenData', jsonb('{}'))
               WHERE wallet_id = ?`,
        params: [wallet.id]
      },
      {
        sql: 'UPDATE wallet SET meta_hash = NULL WHERE wallet_id = ?',
        params: [wallet.id]
      }
    ])
    await account.logout()
    return { world: first.world, walletId: wallet.id }
  }

  async function mirrored(
    account: EdgeAccount,
    walletId: string
  ): Promise<number> {
    const { driver } = await findTestDatabase(account)
    const rows = await driver.query<{ meta_hash: string | null }>(
      'SELECT meta_hash FROM wallet WHERE wallet_id = ?',
      [walletId]
    )
    return rows[0]?.meta_hash == null ? 0 : 1
  }

  it('copies every file into the database once', async function () {
    this.timeout(15000)
    const { world, walletId } = await makeDeviceWithFiles()

    const chunks: number[] = []
    txMetaMirrorConfig.beforeChunk = index => chunks.push(index)
    const next = await setup(world, 'phone')
    const seen: string[] = []
    next.account.transactions.on('transactionsChanged', refs =>
      seen.push(...refs.map(ref => ref.txid))
    )
    try {
      await waitFor(
        async () => (await mirrored(next.account, walletId)) === 1,
        'the mirror'
      )
      for (const txid of ['m1', 'm2', 'm3']) {
        expect((await metaRow(next.account, walletId, txid))?.name).equals(
          `Name ${txid}`
        )
      }
      await waitFor(
        () => ['m1', 'm2', 'm3'].every(txid => seen.includes(txid)),
        'the change reports'
      )
      expect(chunks.length).greaterThan(0)
    } finally {
      await next.account.logout()
    }

    // The next start on this device reads no file:
    chunks.length = 0
    const again = await setup(world, 'phone')
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(chunks).deep.equals([])
    await again.account.logout()
  })

  it('writes nothing at a login that finds every file copied', async function () {
    this.timeout(15000)
    accountCacheSaverConfig.throttleMs = 50
    const { world, walletId } = await makeDeviceWithFiles()
    const first = await setup(world, 'phone')
    await waitFor(
      async () => (await mirrored(first.account, walletId)) === 1,
      'the mirror'
    )
    await first.account.logout()

    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    const next = await setup(world, 'phone')
    try {
      const { driver } = await findTestDatabase(next.account)
      const { exec, query } = driver
      let writes = 0
      driver.exec = async statements => {
        writes += statements.filter(({ sql }) =>
          sql.includes('meta_hash')
        ).length
        return await exec(statements)
      }
      let reads = 0
      driver.query = async (sql, params) => {
        if (sql.includes('SELECT meta_hash')) ++reads
        return await query(sql, params)
      }
      engineGate.release()
      await waitFor(() => reads > 0, 'the check')
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(writes).equals(0)
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  })

  it('tells a list it was read before the names arrived', async function () {
    this.timeout(15000)
    accountCacheSaverConfig.throttleMs = 50
    const { world } = await makeDeviceWithFiles()

    // The wallet shows from its cache, and nothing is copied yet:
    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    txMetaMirrorConfig.chunkSize = 1
    const next = await setup(world, 'phone')
    try {
      const page = await next.wallet.getTransactions({ tokenId: null })
      expect(page.map(tx => tx.metadata?.name)).deep.equals([
        undefined,
        undefined,
        undefined
      ])

      // The engine reports none of them again:
      engineGate.release()
      const txids = ['m1', 'm2', 'm3']
      await waitFor(
        () => txids.every(txid => lastEventFor(next.events, txid) != null),
        'the wallet events'
      )
      for (const txid of txids) {
        const tx = lastEventFor(next.events, txid)
        expect(tx?.metadata?.name).equals(`Name ${txid}`)
        expect(tx?.metadata?.notes).equals(`Notes ${txid}`)
        expect(tx?.tokenId).equals(null)
      }
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  })

  it('reports the names only for what was read before them', async function () {
    this.timeout(15000)
    accountCacheSaverConfig.throttleMs = 50
    const { world, walletId } = await makeDeviceWithFiles()

    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    const next = await setup(world, 'phone')
    try {
      // Only the first row of the list is read, and the copy starts while the
      // query for it is still running:
      const { driver } = await findTestDatabase(next.account)
      const { query } = driver
      let release = (): void => {}
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      let held = false
      driver.query = async <T>(sql: string, params?: EdgeSqlValue[]) => {
        const rows = await query<T>(sql, params)
        if (!held && /^\s*SELECT\s+page/.test(sql)) {
          held = true
          await gate
        }
        return rows
      }
      const stream = next.wallet.streamTransactions({
        tokenId: null,
        batchSize: 1,
        firstBatchSize: 1
      })
      const first = stream[Symbol.asyncIterator]().next()
      await waitFor(() => held, 'the read')
      engineGate.release()
      const rowCount = async (): Promise<number> => {
        const [row] = await query<{ n: number }>(
          'SELECT count(*) AS n FROM tx_meta WHERE wallet_id = ?',
          [walletId]
        )
        return row.n
      }
      await waitFor(async () => (await rowCount()) === 3, 'the rows')
      release()
      const { value } = await first
      expect(value.length).equals(1)
      const [{ txid, metadata }] = value
      expect(metadata?.name).equals(undefined)

      await waitFor(
        async () => (await mirrored(next.account, walletId)) === 1,
        'the mirror'
      )
      await waitFor(() => next.events.length > 0, 'the event')
      await new Promise(resolve => setTimeout(resolve, 200))
      expect(next.events.map(tx => tx.txid)).deep.equals([txid])
      expect(next.events[0].metadata?.name).equals(`Name ${String(txid)}`)
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  })

  it('tells a search about every name that arrives', async function () {
    this.timeout(15000)
    accountCacheSaverConfig.throttleMs = 50
    const { world } = await makeDeviceWithFiles()

    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    const next = await setup(world, 'phone')
    try {
      const page = await next.wallet.getTransactions({
        tokenId: null,
        searchString: 'Name m2'
      })
      expect(page).deep.equals([])

      engineGate.release()
      await waitFor(
        () => lastEventFor(next.events, 'm2') != null,
        'the wallet event'
      )
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  })

  it('comes back only for a file the disk would not read', async function () {
    this.timeout(15000)
    const { world, walletId } = await makeDeviceWithFiles()

    // One file will not read, from any layer of the repo:
    let refused: string | undefined
    let isBroken = true
    const reads = new Set<string>()
    fakeWorldTestConfig.onRead = path => {
      if (!path.includes('transaction/')) return
      const name = path.slice(path.lastIndexOf('/'))
      reads.add(name)
      refused ??= name
      if (isBroken && name === refused) throw new Error('The fake disk is busy')
    }
    const login = async (rowCount: number): Promise<void> => {
      reads.clear()
      logs.length = 0
      const { account } = await setup(world, 'phone')
      try {
        await waitFor(
          async () => (await mirrored(account, walletId)) === 1,
          'the mirror'
        )
        const { driver } = await findTestDatabase(account)
        const count = async (): Promise<number> => {
          const [row] = await driver.query<{ n: number }>(
            'SELECT count(*) AS n FROM tx_meta WHERE wallet_id = ?',
            [walletId]
          )
          return row.n
        }
        await waitFor(async () => (await count()) === rowCount, 'the rows')
        await new Promise(resolve => setTimeout(resolve, 100))
        expect(await count()).equals(rowCount)
      } finally {
        await account.logout()
      }
    }
    const warnings = (): string[] =>
      logs.filter(line => line.includes('would not read'))

    await login(2)
    expect(reads.size).equals(3)
    expect(warnings().length).equals(1)
    expect(warnings()[0]).includes('1 metadata files')
    expect(warnings()[0]).includes('The fake disk is busy')

    // For as long as it is broken, a login tries that file and no other:
    await login(2)
    expect([...reads]).deep.equals([refused])
    expect(warnings().length).equals(1)

    isBroken = false
    await login(3)
    expect([...reads]).deep.equals([refused])

    // Now that it is in, there is nothing to come back for:
    await login(3)
    expect(reads.size).equals(0)
  })

  it('reads each file once on a new device', async function () {
    this.timeout(15000)
    const { world, walletId } = await makeDeviceWithFiles()
    const reads: string[] = []
    fakeWorldTestConfig.onRead = path => {
      if (path.includes('data/transaction/')) reads.push(path)
    }
    const context = await world.makeEdgeContext({
      ...contextOptions,
      cleanDevice: true
    })
    const account = await context.loginWithPassword(
      fakeUser.username,
      fakeUser.password,
      { otpKey: 'HELLO' }
    )
    try {
      await account.waitForCurrencyWallet(walletId)
      await waitFor(
        async () => (await mirrored(account, walletId)) === 1,
        'the mirror'
      )
      // The sync's own pass runs beside the full copy:
      await new Promise(resolve => setTimeout(resolve, 300))
      for (const txid of ['m1', 'm2', 'm3']) {
        expect((await metaRow(account, walletId, txid))?.name).equals(
          `Name ${txid}`
        )
      }
      expect(reads.length).equals(3)
      expect(new Set(reads).size).equals(3)
    } finally {
      await account.logout()
    }
  })

  it('copies a large sync in chunks', async function () {
    this.timeout(15000)
    const { world, walletId } = await makeDeviceWithFiles()
    const next = await setup(world, 'phone')
    try {
      await waitFor(
        async () => (await mirrored(next.account, walletId)) === 1,
        'the mirror'
      )
      await new Promise(resolve => setTimeout(resolve, 200))
      const { driver } = await findTestDatabase(next.account)
      const { batch } = driver
      const sizes: number[] = []
      driver.batch = async statements => {
        const writes = statements.filter(({ sql, params = [] }) => {
          return sql.includes('INTO tx_meta') && params[0] === walletId
        })
        if (writes.length > 0) sizes.push(writes.length)
        return await batch(statements)
      }

      // The fake server sends the whole repo once it has something new:
      txMetaMirrorConfig.chunkSize = 1
      const other = await setup(world, 'tablet')
      await other.wallet.renameWallet('Renamed Elsewhere')
      await other.wallet.sync()
      await other.account.logout()
      sizes.length = 0
      await next.wallet.sync()
      await waitFor(() => sizes.length >= 3, 'the copy')
      expect(sizes).deep.equals([1, 1, 1])
    } finally {
      await next.account.logout()
    }
  })

  it('leaves a newer row alone', async function () {
    this.timeout(15000)
    const { world, walletId } = await makeDeviceWithFiles()

    // Hold the mirror back for one session, and make an edit whose file
    // write fails, so its row is both newer and dirty:
    txMetaMirrorConfig.beforeChunk = () => {
      throw new Error('Not this session')
    }
    const held = await setup(world, 'phone')
    try {
      await held.changeSettings({ txs: { m1: { nativeAmount: '1' } } })
      await waitForTx(held.wallet, 'm1')
      fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
      await held.wallet
        .saveTxMetadata({
          txid: 'm1',
          tokenId: null,
          metadata: { name: 'Newer' }
        })
        .catch(() => {})
      fakeWorldTestConfig.failWrite = undefined
      expect(await metaRow(held.account, walletId, 'm1')).deep.equals({
        name: 'Newer',
        fileDirty: 1
      })
    } finally {
      await held.account.logout()
    }

    // The next start mirrors the rest and keeps that row as it was. File
    // writes still fail, so the flush a sync runs cannot be what keeps it:
    txMetaMirrorConfig.beforeChunk = undefined
    fakeWorldTestConfig.failWrite = path => path.includes('transaction/')
    const next = await setup(world, 'phone')
    try {
      await waitFor(
        async () => (await mirrored(next.account, walletId)) === 1,
        'the mirror'
      )
      expect((await metaRow(next.account, walletId, 'm2'))?.name).equals(
        'Name m2'
      )
      expect(await metaRow(next.account, walletId, 'm1')).deep.equals({
        name: 'Newer',
        fileDirty: 1
      })
    } finally {
      await next.account.logout()
    }
  })

  it('copies again after a synced file misses its row', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet, world } = fixture
    const settings = { txs: { a: { nativeAmount: '1' } } }
    await fixture.changeSettings(settings)
    await waitForTx(wallet, 'a')
    await wallet.saveTxMetadata({
      txid: 'a',
      tokenId: null,
      metadata: { name: 'Old' }
    })
    await wallet.sync()
    await waitFor(
      async () => (await mirrored(account, wallet.id)) === 1,
      'the mirror'
    )

    const other = await setup(world, 'tablet')
    await other.changeSettings(settings)
    await waitForTx(other.wallet, 'a')
    await other.wallet.saveTxMetadata({
      txid: 'a',
      tokenId: null,
      metadata: { name: 'New' }
    })
    await other.wallet.sync()
    await other.account.logout()

    // The changed file will not read on this device, this time:
    let refused = false
    fakeWorldTestConfig.onRead = path => {
      if (!path.includes('transaction/')) return
      refused = true
      throw new Error('The fake disk is busy')
    }
    await wallet.sync()
    await waitFor(() => refused, 'the reload')
    await new Promise(resolve => setTimeout(resolve, 50))
    fakeWorldTestConfig.onRead = undefined
    expect((await metaRow(account, wallet.id, 'a'))?.name).equals('Old')

    // The next engine must not report the transaction, which reads its file:
    await fixture.changeSettings({ txs: {} })
    await account.logout()

    const next = await setup(world, 'phone')
    try {
      await waitFor(
        async () =>
          (await metaRow(next.account, wallet.id, 'a'))?.name === 'New',
        'the second copy'
      )
    } finally {
      await next.account.logout()
    }
  })

  it('copies again after two syncs land during one reload', async function () {
    this.timeout(15000)
    const fixture = await setup(undefined, 'phone')
    const { account, wallet, world } = fixture
    const txids = ['a', 'b', 'c']
    const settings = {
      txs: Object.fromEntries(txids.map(txid => [txid, { nativeAmount: '1' }]))
    }
    await fixture.changeSettings(settings)
    for (const txid of txids) {
      await waitForTx(wallet, txid)
      await wallet.saveTxMetadata({
        txid,
        tokenId: null,
        metadata: { name: 'Old' }
      })
    }
    await wallet.sync()
    await waitFor(
      async () => (await mirrored(account, wallet.id)) === 1,
      'the mirror'
    )

    // While this is the only database open:
    const { driver } = await findTestDatabase(account)
    const other = await setup(world, 'tablet')
    await other.changeSettings(settings)
    const editElsewhere = async (txid: string): Promise<void> => {
      await waitForTx(other.wallet, txid)
      await other.wallet.saveTxMetadata({
        txid,
        tokenId: null,
        metadata: { name: 'New' }
      })
      await other.wallet.sync()
    }

    // Hold the reload of the first sync while the other two land:
    const { batch, exec } = driver
    let held = false
    let release = (): void => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const hold =
      (method: typeof batch): typeof batch =>
      async statements => {
        if (statements.some(({ sql }) => sql.includes('tx_meta'))) {
          held = true
          await gate
        }
        return await method(statements)
      }
    driver.batch = hold(batch)
    driver.exec = hold(exec)
    await editElsewhere('a')
    await wallet.sync()
    await waitFor(() => held, 'the reload')
    await editElsewhere('b')
    await wallet.sync()
    await editElsewhere('c')
    await wallet.sync()
    await other.account.logout()
    release()
    // The watcher looks again at the next change to the app's state:
    await new Promise(resolve => setTimeout(resolve, 50))
    await wallet.renameWallet('Anything')
    await waitFor(
      async () => (await metaRow(account, wallet.id, 'c'))?.name === 'New',
      'the second reload'
    )
    await new Promise(resolve => setTimeout(resolve, 50))
    await account.logout()

    // The fake server sends the whole repo each time, so no row is behind
    // here. A real one sends the changes, and `b` was in none that were read:
    const chunks: number[] = []
    txMetaMirrorConfig.beforeChunk = index => chunks.push(index)
    const next = await setup(world, 'phone')
    try {
      await waitFor(() => chunks.length > 0, 'the second copy')
    } finally {
      await next.account.logout()
    }
  })

  it('finishes on the next start after stopping part-way', async function () {
    this.timeout(15000)
    const { world, walletId } = await makeDeviceWithFiles()

    txMetaMirrorConfig.chunkSize = 1
    let failed = false
    txMetaMirrorConfig.beforeChunk = index => {
      if (index === 1) {
        failed = true
        throw new Error('Killed')
      }
    }
    const killed = await setup(world, 'phone')
    try {
      await waitFor(() => failed, 'the second chunk')
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(await mirrored(killed.account, walletId)).equals(0)
    } finally {
      await killed.account.logout()
    }

    txMetaMirrorConfig.beforeChunk = undefined
    const next = await setup(world, 'phone')
    try {
      await waitFor(
        async () => (await mirrored(next.account, walletId)) === 1,
        'the finished mirror'
      )
      const { driver } = await findTestDatabase(next.account)
      const count = await driver.query<{ n: number }>(
        'SELECT count(*) AS n FROM tx_meta WHERE wallet_id = ?',
        [walletId]
      )
      expect(count).deep.equals([{ n: 3 }])
    } finally {
      await next.account.logout()
    }
  })

  /** Stops a login's copy, then syncs new names for the same files. */
  async function syncAfterFailedCopy(
    /** Makes the copy fail, and returns a check for whether it has. */
    breakCopy: (account: EdgeAccount) => Promise<() => boolean>
  ): Promise<void> {
    accountCacheSaverConfig.throttleMs = 50
    const { world, walletId } = await makeDeviceWithFiles()
    const txids = ['m1', 'm2', 'm3']

    const engineGate = createEngineGate()
    fakePluginTestConfig.engineGate = engineGate.gate
    const next = await setup(world, 'phone')
    try {
      const hasFailed = await breakCopy(next.account)
      engineGate.release()
      await waitFor(hasFailed, 'the failure')

      // While this is the only database open:
      const { driver } = await findTestDatabase(next.account)
      const other = await setup(world, 'tablet')
      await other.changeSettings({
        txs: Object.fromEntries(txids.map(id => [id, { nativeAmount: '1' }]))
      })
      for (const txid of txids) {
        await waitForTx(other.wallet, txid)
        await other.wallet.saveTxMetadata({
          txid,
          tokenId: null,
          metadata: { name: `New ${txid}` }
        })
      }
      await other.wallet.sync()
      await other.account.logout()

      await next.wallet.sync()
      const readNames = async (): Promise<string[]> => {
        const rows = await driver.query<{ name: string }>(
          `SELECT doc ->> '$.tokens."".metadata.name' AS name FROM tx_meta
            WHERE wallet_id = ? ORDER BY txid`,
          [walletId]
        )
        return rows.map(row => row.name)
      }
      const expected = txids.map(txid => `New ${txid}`)
      await waitFor(
        async () => (await readNames()).join() === expected.join(),
        'the new names'
      )
    } finally {
      engineGate.release()
      await next.account.logout()
    }
  }

  it('copies a synced file after a copy that never started', async function () {
    this.timeout(15000)
    await syncAfterFailedCopy(async account => {
      const { driver } = await findTestDatabase(account)
      const { query } = driver
      let failed = false
      driver.query = async (sql, params) => {
        if (!failed && sql.includes('SELECT meta_hash')) {
          failed = true
          throw new Error('Disk is busy')
        }
        return await query(sql, params)
      }
      return () => failed
    })
  })

  it('copies a synced file after a copy that stopped part-way', async function () {
    this.timeout(15000)
    txMetaMirrorConfig.chunkSize = 1
    await syncAfterFailedCopy(async () => {
      let failed = false
      txMetaMirrorConfig.beforeChunk = index => {
        if (index !== 1) return
        failed = true
        throw new Error('Killed')
      }
      return () => failed
    })
  })
})
