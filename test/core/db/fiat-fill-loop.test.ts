import { expect } from 'chai'
import { mkdtempSync, rmSync } from 'fs'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { tmpdir } from 'os'
import { join } from 'path'
import { makeLocalBridge } from 'yaob'

import { accountCacheSaverConfig } from '../../../src/core/account/account-cache-saver'
import { fiatFillConfig } from '../../../src/core/account/account-pixie'
import { makeFakeWorld } from '../../../src/core/core'
import { saveRates } from '../../../src/core/db/rate-cache'
import { saveTxs } from '../../../src/core/db/tx-writer'
import { EdgeAccount, EdgeContext, makeNodeIo } from '../../../src/index'
import { hideProperties } from '../../../src/io/hidden-properties'
import { makeNodeSqlDriverFactory } from '../../../src/io/node/node-sql-driver'
import {
  createEngineGate,
  fakePluginTestConfig
} from '../../fake/fake-currency-plugin'
import { fakeUser } from '../../fake/fake-user'
import { findTestDatabase } from '../../fake/wallet-cache-rows'
import { makeTx, waitFor } from './db-fixtures'

/**
 * The loop that fills fiat amounts while an account is logged in.
 *
 * An in-memory database cannot attach the rate cache, so these run on real
 * files, with a rate server that answers however each test says.
 */
describe('fiat fill loop', function () {
  this.timeout(60000)

  let path: string
  let requests: number
  let requestTimes: number[]
  let reply: (body: any) => any

  beforeEach(function () {
    path = mkdtempSync(join(tmpdir(), 'edge-fill-'))
    requests = 0
    requestTimes = []
    fiatFillConfig.interval = 20
    fiatFillConfig.maxInterval = 640
  })

  afterEach(function () {
    rmSync(path, { force: true, recursive: true })
    fiatFillConfig.interval = 30 * 1000
    fiatFillConfig.maxInterval = 10 * 60 * 1000
    accountCacheSaverConfig.throttleMs = 5000
    fakePluginTestConfig.builtinTokensGate = undefined
  })

  async function setup(): Promise<{
    context: EdgeContext
    errors: string[]
    warnings: string[]
  }> {
    const errors: string[] = []
    const warnings: string[] = []
    const io = {
      ...makeNodeIo(path),
      async fetch(uri: string, opts: any): Promise<any> {
        if (!uri.includes('/v3/rates')) throw new Error('Offline')
        ++requests
        requestTimes.push(Date.now())
        const body = await reply(JSON.parse(opts.body))
        return {
          ok: true,
          status: 200,
          json: async () => body,
          text: async () => JSON.stringify(body)
        }
      }
    }
    const world = makeLocalBridge(
      makeFakeWorld(
        { io, nativeIo: {} },
        {
          onLog(event) {
            if (event.type === 'warn' && event.message.includes('Fiat rates')) {
              warnings.push(event.message)
            }
          }
        },
        [fakeUser],
        () => makeNodeSqlDriverFactory(path)
      ),
      {
        cloneMessage: message => JSON.parse(JSON.stringify(message)),
        hideProperties
      }
    )
    const context = await world.makeEdgeContext({
      apiKey: '',
      appId: '',
      allowNetworkAccess: true,
      device: 'phone',
      plugins: { fakecoin: true }
    })
    context.on('error', error => errors.push(String(error)))
    return { context, errors, warnings }
  }

  async function login(context: EdgeContext): Promise<EdgeAccount> {
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const walletInfo = account.getFirstWalletInfo('wallet:fakecoin')
    if (walletInfo == null) throw new Error('Broken test account')
    await account.waitForCurrencyWallet(walletInfo.id)
    return account
  }

  const wait = async (ms: number): Promise<void> =>
    await new Promise(resolve => setTimeout(resolve, ms))

  /** Reads the amount of the one transaction a test has stored. */
  async function readAmount(account: EdgeAccount): Promise<number | null> {
    const { driver } = await findTestDatabase(account)
    const [row] = await driver.query<{ fiat_amount: number | null }>(
      'SELECT fiat_amount FROM tx_asset_idx'
    )
    return row.fiat_amount
  }

  /** Waits until the next login can start before the builtin tokens load. */
  async function waitForCache(account: EdgeAccount): Promise<void> {
    await account.waitForAllWallets()
    const { driver } = await findTestDatabase(account)
    await waitFor(async () => {
      const [row] = await driver.query<{ count: number }>(
        'SELECT count(*) AS count FROM wallet WHERE cached = 1'
      )
      return row.count === account.activeWalletIds.length
    }, 'the wallet cache')
  }

  /** Waits for one whole pass that starts after this call. */
  async function waitForPass(account: EdgeAccount): Promise<void> {
    const { driver } = await findTestDatabase(account)
    const { query } = driver
    let passes = 0
    driver.query = async (sql, params) => {
      // The first thing a pass reads:
      if (sql.includes("key = 'defaultIsoFiat'")) ++passes
      return await query(sql, params)
    }
    // A pass can read it twice, so the third read belongs to another one:
    await waitFor(() => passes >= 3, 'a pass')
    driver.query = query
  }

  it('prices a transaction, and knows the currency at the next login', async function () {
    reply = body => ({
      ...body,
      crypto: body.crypto.map((row: any) => ({ ...row, rate: 2 }))
    })
    const { context } = await setup()
    const account = await login(context)
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await account.currencyConfig.fakecoin.changeUserSettings({
      txs: { a: { nativeAmount: '100' } }
    })

    await waitFor(async () => {
      const page = await account.transactions.queryTxs({})
      return page.transactions[0]?.fiatAmounts?.get(null) != null
    }, 'the amount')
    await account.logout()

    const next = await login(context)
    expect(next.transactions.localSettings.defaultIsoFiat).equals('iso:USD')
    await next.logout()
  })

  it('corrects an old multiplier at the next login', async function () {
    reply = body => ({
      ...body,
      crypto: body.crypto.map((row: any) => ({ ...row, rate: 2 }))
    })
    const { context } = await setup()
    const account = await login(context)
    await addTxs(account, 1)
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await waitFor(async () => (await readAmount(account)) != null, 'the amount')
    const right = await readAmount(account)

    // As if the plugin had said something else until now:
    const { driver } = await findTestDatabase(account)
    await driver.batch([
      { sql: "UPDATE token SET multiplier = '7'" },
      { sql: 'UPDATE tx_asset_idx SET fiat_amount = 12345' }
    ])
    await account.logout()

    const next = await login(context)
    await waitFor(async () => (await readAmount(next)) === right, 'the fix')
    await next.logout()
  })

  it('corrects an old token multiplier once the builtin tokens load', async function () {
    accountCacheSaverConfig.throttleMs = 50
    reply = body => ({
      ...body,
      crypto: body.crypto.map((row: any) => ({ ...row, rate: 2 }))
    })
    const { context } = await setup()
    const account = await login(context)
    await addTxs(account, 1, 'badf00d5')
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await waitFor(async () => (await readAmount(account)) != null, 'the amount')
    const right = await readAmount(account)
    await waitForCache(account)
    const { driver } = await findTestDatabase(account)
    await driver.batch([
      { sql: "UPDATE token SET multiplier = '7' WHERE token_id = 'badf00d5'" },
      { sql: 'UPDATE tx_asset_idx SET fiat_amount = 12345' }
    ])
    await account.logout()

    // The first passes cannot tell that the multiplier is wrong:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const next = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    await waitForPass(next)
    expect(await readAmount(next)).equals(12345)

    release()
    await waitFor(async () => (await readAmount(next)) === right, 'the fix')
    await next.logout()
  })

  it('prices a repeated token as the builtin one before that loads', async function () {
    accountCacheSaverConfig.throttleMs = 50
    reply = body => ({
      ...body,
      crypto: body.crypto.map((row: any) => ({ ...row, rate: 2 }))
    })
    const { context } = await setup()
    const account = await login(context)
    const tokenId = await account.currencyConfig.fakecoin.addCustomToken({
      currencyCode: 'MINE',
      displayName: 'My Token',
      denominations: [{ multiplier: '10', name: 'MINE' }],
      networkLocation: { contractAddress: '0xBADF00D5' }
    })
    expect(tokenId).equals('badf00d5')
    const readToken = async (account: EdgeAccount): Promise<unknown> => {
      const { driver } = await findTestDatabase(account)
      const [row] = await driver.query(
        'SELECT multiplier, is_custom FROM token WHERE token_id = ?',
        [tokenId]
      )
      return row
    }
    const expected = { multiplier: '1000', is_custom: 1 }
    await waitFor(async () => (await readToken(account)) != null, 'the token')
    expect(await readToken(account)).deep.equals(expected)
    await addTxs(account, 1, tokenId)
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await waitFor(async () => (await readAmount(account)) != null, 'the amount')
    expect(await readAmount(account)).equals(0.2)
    await waitForCache(account)
    await account.logout()

    // The custom token is all this login knows of until the builtin ones load:
    const { gate, release } = createEngineGate()
    fakePluginTestConfig.builtinTokensGate = gate
    const next = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const { allTokens } = next.currencyConfig.fakecoin
    expect(allTokens[tokenId].denominations[0].multiplier).equals('10')
    await waitForPass(next)
    expect(await readToken(next)).deep.equals(expected)
    expect(await readAmount(next)).equals(0.2)

    release()
    await waitForPass(next)
    expect(await readAmount(next)).equals(0.2)
    await next.logout()
  })

  it('slows down when idle, and wakes for a new transaction', async function () {
    fiatFillConfig.maxInterval = 60 * 1000
    reply = body => ({
      ...body,
      crypto: body.crypto.map((row: any) => ({ ...row, rate: 2 }))
    })
    const { context } = await setup()
    const account = await login(context)
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })

    const { driver } = await findTestDatabase(account)
    const { query } = driver
    const passes: number[] = []
    driver.query = async (sql, params) => {
      // The first thing a pass reads:
      if (sql.includes("key = 'defaultIsoFiat'")) passes.push(Date.now())
      return await query(sql, params)
    }
    await waitFor(() => passes.length >= 6, 'six idle passes')
    // Each wait is twice the one before, and a timer is never early:
    expect(passes[5] - passes[4]).greaterThan(8 * fiatFillConfig.interval)

    // Puts the next pass an hour away, so only the transaction can bring it:
    fiatFillConfig.interval = fiatFillConfig.maxInterval = 60 * 60 * 1000
    const count = passes.length
    await waitFor(() => passes.length > count, 'another pass')
    await wait(50)
    fiatFillConfig.interval = 20
    await account.currencyConfig.fakecoin.changeUserSettings({
      txs: { a: { nativeAmount: '100' } }
    })
    await waitFor(async () => {
      const page = await account.transactions.queryTxs({})
      return page.transactions[0]?.fiatAmounts?.get(null) != null
    }, 'the amount')
    await account.logout()
  })

  it('backs off from a server that fails, and reports it once', async function () {
    reply = () => ({ wrong: true })
    const { context, errors, warnings } = await setup()
    const account = await login(context)
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await account.currencyConfig.fakecoin.changeUserSettings({
      txs: { a: { nativeAmount: '100' } }
    })
    await waitFor(() => requests >= 5, 'five requests')

    // Each wait is twice the one before, and a timer is never early:
    expect(requestTimes[4] - requestTimes[3]).greaterThan(
      8 * fiatFillConfig.interval
    )
    expect(warnings).deep.equals([])
    expect(errors.length, errors.join()).equals(1)

    // A new cause is worth a line, and so is the end of the trouble:
    reply = () => {
      throw new Error('Server on fire')
    }
    await waitFor(() => warnings.length >= 1, 'the new cause')
    expect(warnings[0]).includes('Server on fire')
    reply = body => ({
      ...body,
      crypto: body.crypto.map((row: any) => ({ ...row, rate: 2 }))
    })
    await waitFor(() => warnings.length >= 2, 'the end of the trouble')
    expect(warnings[1]).matches(/working again after \d+ failures/)
    expect(errors.length).equals(1)

    await account.logout()
    const before = requests
    await wait(700)
    expect(requests).equals(before)
  })

  /** Stores transactions two days apart, so each needs a rate of its own. */
  async function addTxs(
    account: EdgeAccount,
    count: number,
    tokenId: string | null = null
  ): Promise<void> {
    const { driver } = await findTestDatabase(account)
    const now = Date.now()
    await saveTxs(
      driver,
      Array.from({ length: count }, (_, i) => ({
        walletId: account.activeWalletIds[0],
        txid: `old${i}`,
        pluginId: 'fakecoin',
        date: new Date(now - (i + 40) * 48 * 60 * 60 * 1000).toISOString(),
        blockHeight: 1,
        isSend: false,
        nativeAmounts: new Map([[tokenId, '100']]),
        networkFees: new Map(),
        ourReceiveAddresses: [],
        memos: [],
        tokenData: new Map()
      }))
    )
  }

  it('backs off from a server that refuses part of a pass', async function () {
    let accepted = 0
    reply = body => {
      // After this pass the next one is an hour away:
      fiatFillConfig.interval = fiatFillConfig.maxInterval = 60 * 60 * 1000
      // One batch in five gets through:
      if (requests % 5 !== 1) throw new Error('Too many requests')
      accepted += Number(body.crypto.length)
      return {
        ...body,
        crypto: body.crypto.map((row: any) => ({ ...row, rate: 2 }))
      }
    }
    const { context, errors } = await setup()
    const account = await login(context)
    await addTxs(account, 450)
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await waitFor(() => errors.length >= 1, 'the error')
    await wait(200)

    // One pass of five batches, and not another at once for the progress:
    expect(accepted).equals(100)
    expect(requests).equals(5)
    await account.logout()
  })

  it('has nothing to backfill in an empty account', async function () {
    const { context } = await setup()
    const account = await login(context)
    const changes: boolean[] = []
    account.transactions.on('fiatBackfilling', backfilling => {
      changes.push(backfilling)
    })
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    expect(account.transactions.fiatBackfilling).equals(false)
    await wait(100)
    expect(changes).deep.equals([])
    await account.logout()
  })

  it('fills from the cache while it backs off from the server', async function () {
    reply = () => {
      if (requests < 3) throw new Error('Server on fire')
      // After this failure the server is left alone for an hour:
      fiatFillConfig.interval = fiatFillConfig.maxInterval = 60 * 60 * 1000
      throw new Error('Server gone')
    }
    const { context, warnings } = await setup()
    const account = await login(context)
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await addTxs(account, 2)
    const { changed, driver, rateDriver } = await findTestDatabase(account)
    if (rateDriver == null) throw new Error('No rate cache')
    changed([{ walletId: account.activeWalletIds[0], txid: 'old0' }])
    await waitFor(() => warnings.length >= 1, 'the last failure')
    expect(requests).equals(3)
    fiatFillConfig.interval = 20

    // Another account on this device fetched the rate for one of the two:
    const [{ date }] = await driver.query<{ date: number }>(
      "SELECT effective_date AS date FROM tx_asset_idx WHERE txid = 'old0'"
    )
    await saveRates(rateDriver, [
      {
        pluginId: 'fakecoin',
        tokenId: null,
        fiatCode: 'iso:USD',
        bucket: date,
        rate: 2
      }
    ])
    changed([{ walletId: account.activeWalletIds[0], txid: 'old0' }])
    await waitFor(async () => {
      const filled = await driver.query(
        'SELECT txid FROM tx_asset_idx WHERE fiat_amount IS NOT NULL'
      )
      return filled.length > 0
    }, 'the amount')
    // The other one has to wait for the server:
    await wait(200)
    expect(requests).equals(3)
    await account.logout()
  })

  it('comes back soon for a change during a pass', async function () {
    fiatFillConfig.interval = 1234
    fiatFillConfig.maxInterval = 60 * 1000
    let release = (): void => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    // The server knows no rate, so each pass comes to nothing:
    reply = async body => {
      if (requests === 1) await gate
      return body
    }
    const { context } = await setup()
    const account = await login(context)
    const { driver } = await findTestDatabase(account)
    await saveTxs(driver, [
      makeTx({
        walletId: account.activeWalletIds[0],
        // Too recent for the answer to be final, so each pass asks again:
        date: new Date().toISOString()
      })
    ])
    await account.transactions.changeLocalSettings({
      defaultIsoFiat: 'iso:USD'
    })
    await waitFor(() => requests === 1, 'the held pass')

    const { changed } = await findTestDatabase(account)
    changed([{ walletId: account.activeWalletIds[0], txid: 'tx' }])
    await wait(500)
    expect(requests).equals(1)

    const delays: unknown[] = []
    const { setTimeout } = globalThis
    globalThis.setTimeout = ((run: () => void, delay?: number) => {
      delays.push(delay)
      return setTimeout(run, delay)
    }) as typeof setTimeout
    try {
      release()
      await waitFor(() => requests === 2, 'the next pass')
    } finally {
      globalThis.setTimeout = setTimeout
    }
    // An idle pass would have doubled the wait:
    expect(delays.find(ms => ms === 1234 || ms === 2468)).equals(1234)
    await account.logout()
  })
})
