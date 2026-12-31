import { expect } from 'chai'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { tmpdir } from 'os'
import { basename, join } from 'path'

import { SqlDriverFactory } from '../../../src/core/db/db-driver'
import { makeFakeWorld } from '../../../src/core/fake/fake-world'
import {
  EdgeAccount,
  EdgeContext,
  EdgeCurrencyWallet,
  EdgeFakeWorld,
  EdgeLogEvent,
  makeNodeIo
} from '../../../src/index'
import { makeNodeSqlDriverFactory } from '../../../src/io/node/node-sql-driver'
import { damageFile, hasJournal, isDamaged } from '../../fake/damage-file'
import { fakePluginTestConfig } from '../../fake/fake-currency-plugin'
import { fakeUser } from '../../fake/fake-user'
import { findTestDatabase } from '../../fake/wallet-cache-rows'

/**
 * Real logins over real encrypted files, damaged on disk between or during
 * them. `account-database.test.ts` covers the same policy with the errors
 * faked.
 */
describe('damaged database file', function () {
  this.timeout(20000)

  let path: string
  let world: EdgeFakeWorld
  let logs: EdgeLogEvent[]

  /** Where the fake device's databases are. A test can move them. */
  let devicePath: string

  function makeDriverFactory(): SqlDriverFactory {
    return {
      async makeSqlDriver(name, key) {
        const { makeSqlDriver } = makeNodeSqlDriverFactory(devicePath)
        if (makeSqlDriver == null) throw new Error('No addon')
        return await makeSqlDriver(name, key)
      },
      async deleteSqlDatabase(name) {
        await makeNodeSqlDriverFactory(devicePath).deleteSqlDatabase?.(name)
      }
    }
  }

  beforeEach(function () {
    path = mkdtempSync(join(tmpdir(), 'edge-damaged-'))
    devicePath = path
    logs = []
    world = makeFakeWorld(
      { io: makeNodeIo(path), nativeIo: {} },
      { onLog: event => logs.push(event) },
      [fakeUser],
      makeDriverFactory
    )
    fakePluginTestConfig.engineHistory = [
      { txid: 'old1', nativeAmount: '10', date: 1600000000 },
      { txid: 'old2', nativeAmount: '20', date: 1600000100 }
    ]
  })

  afterEach(async function () {
    fakePluginTestConfig.engineHistory = undefined
    await world.close()
    rmSync(path, { force: true, recursive: true })
  })

  async function makeContext(): Promise<EdgeContext> {
    return await world.makeEdgeContext({
      apiKey: '',
      appId: '',
      // One device, so its disk and its databases last between logins:
      device: 'phone',
      plugins: { fakecoin: true }
    })
  }

  async function login(): Promise<{
    account: EdgeAccount
    wallet: EdgeCurrencyWallet
  }> {
    const context = await makeContext()
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const walletInfo = account.getFirstWalletInfo('wallet:fakecoin')
    if (walletInfo == null) throw new Error('Broken test account')
    const wallet = await account.waitForCurrencyWallet(walletInfo.id)
    return { account, wallet }
  }

  async function waitUntil(
    what: string,
    check: () => Promise<boolean> | boolean
  ): Promise<void> {
    for (let i = 0; i < 500; ++i) {
      if (await check()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`Timed out waiting for ${what}`)
  }

  /** Each transaction with its note, oldest first. */
  async function readHistory(wallet: EdgeCurrencyWallet): Promise<string[]> {
    const txs = await wallet.getTransactions({ tokenId: null })
    return txs
      .map(tx => `${tx.txid}:${tx.metadata?.notes ?? ''}`)
      .sort((a, b) => a.localeCompare(b))
  }

  async function waitForHistory(
    wallet: EdgeCurrencyWallet,
    history: string[]
  ): Promise<void> {
    await waitUntil(
      `the history ${history.join()}`,
      async () => (await readHistory(wallet)).join() === history.join()
    )
  }

  async function databaseFile(account: EdgeAccount): Promise<string> {
    const { name, storage } = await findTestDatabase(account)
    if (name == null || storage !== 'file') throw new Error('Not on a file')
    return join(devicePath, 'databases', `${name}.db`)
  }

  /** Logs out, and waits for the connection to finish closing. */
  async function logout(account: EdgeAccount, file: string): Promise<void> {
    await account.logout()
    await waitUntil('the file to close', () => !hasJournal(file))
  }

  /** Logs in for the first time, and leaves a history with one note. */
  async function setUp(): Promise<{ file: string }> {
    const { account, wallet } = await login()
    await waitForHistory(wallet, ['old1:', 'old2:'])
    await wallet.saveTxMetadata({
      txid: 'old2',
      tokenId: null,
      metadata: { notes: 'a note' }
    })
    await waitForHistory(wallet, history)
    const file = await databaseFile(account)
    await logout(account, file)
    return { file }
  }

  const history = ['old1:', 'old2:a note']

  function countWarnings(text: string): number {
    return logs.filter(
      ({ message, type }) => type === 'warn' && message.includes(text)
    ).length
  }

  const recreated = 'recreating a damaged database'

  for (const mode of ['header', 'pages'] as const) {
    it(`recovers from damage to the ${mode} between logins`, async function () {
      const { file } = await setUp()
      damageFile(file, mode)
      expect(isDamaged(file)).equals(true)

      const { account, wallet } = await login()
      expect(await databaseFile(account)).equals(file)
      await waitForHistory(wallet, history)
      expect(countWarnings(recreated)).equals(1)
      await logout(account, file)
      expect(isDamaged(file)).equals(false)

      // The new file is a good one:
      const again = await login()
      await waitForHistory(again.wallet, history)
      expect(countWarnings(recreated)).equals(1)
      await logout(again.account, file)
    })
  }

  it('recovers on the next login when the file breaks during one', async function () {
    const { file } = await setUp()
    const { account, wallet } = await login()
    await waitForHistory(wallet, history)
    const { driver } = await findTestDatabase(account)

    // Moves everything into the file. `main`, since the rates are attached:
    await driver.query('PRAGMA main.wal_checkpoint(TRUNCATE)')
    damageFile(file, 'pages')

    // SQLite answers from the pages it holds in memory, but cannot write:
    expect(await readHistory(wallet)).deep.equals(history)
    const write = driver.exec([
      {
        sql: `INSERT INTO tx_meta (wallet_id, txid, doc)
                VALUES ('w', 'late', jsonb('{"tokens":{}}'))`
      }
    ])
    expect(await errorOf(write)).includes('database disk image is malformed')

    // Without those pages, reads fail too, as ordinary rejections:
    await driver.query('PRAGMA shrink_memory')
    expect(await errorOf(wallet.getTransactions({ tokenId: null }))).not.equals(
      ''
    )
    expect(account.loggedIn).equals(true)
    await account.logout()
    await new Promise(resolve => setTimeout(resolve, 100))

    const next = await login()
    await waitForHistory(next.wallet, history)
    expect(await databaseFile(next.account)).equals(file)
    expect(countWarnings(recreated)).equals(1)
    await logout(next.account, file)
    expect(isDamaged(file)).equals(false)
  })

  it("leaves another account's file alone", async function () {
    const { file } = await setUp()
    const context = await makeContext()
    const other = await context.createAccount({ pin: '1111' })
    await other.createCurrencyWallet('wallet:fakecoin')
    const { name } = await findTestDatabase(other)
    const otherFile = join(devicePath, 'databases', `${name ?? ''}.db`)
    expect(otherFile).not.equals(file)
    await logout(other, otherFile)
    const before = readFileSync(otherFile)

    damageFile(file, 'header')
    const { account, wallet } = await login()
    await waitForHistory(wallet, history)
    await logout(account, file)
    expect(isDamaged(file)).equals(false)
    expect(readFileSync(otherFile).equals(before)).equals(true)
  })

  it('logs in over a damaged rates file', async function () {
    const { file } = await setUp()
    const ratesFile = join(devicePath, 'databases', 'rates.db')
    await waitUntil('the rates to close', () => !hasJournal(ratesFile))
    damageFile(ratesFile, 'header')

    const { account, wallet } = await login()
    expect(await readHistory(wallet)).deep.equals(history)
    expect(await databaseFile(account)).equals(file)
    expect(countWarnings(recreated)).equals(0)
    await logout(account, file)
    await waitUntil('the rates to close', () => !hasJournal(ratesFile))
    expect(isDamaged(ratesFile)).equals(false)
  })

  it('keeps the last writes of a login that never closed', async function () {
    const { file } = await setUp()
    const { account, wallet } = await login()
    await wallet.saveTxMetadata({
      txid: 'old1',
      tokenId: null,
      metadata: { notes: 'the last write' }
    })
    await waitForHistory(wallet, ['old1:the last write', 'old2:a note'])
    expect(hasJournal(file)).equals(true)

    // What a crash leaves is the files as they are now, journal and all:
    const crashed = join(path, 'crashed')
    cpSync(join(path, 'databases'), join(crashed, 'databases'), {
      recursive: true
    })
    await account.logout()
    devicePath = crashed

    // The engine has nothing to give, so the rows can only be the file's:
    fakePluginTestConfig.engineHistory = undefined
    const next = await login()
    expect(await readHistory(next.wallet)).deep.equals([
      'old1:the last write',
      'old2:a note'
    ])
    expect(countWarnings(recreated)).equals(0)
    await logout(next.account, join(crashed, 'databases', basename(file)))
  })
})

/** The text of a rejection, or nothing if there was none. */
async function errorOf(promise: Promise<unknown>): Promise<string> {
  return await promise.then(
    () => '',
    error => String(error)
  )
}
