import { expect } from 'chai'
import { rmSync } from 'fs'
import { describe, it } from 'mocha'
import { tmpdir } from 'os'
import { join } from 'path'

import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { prepareDatabase } from '../../../src/core/db/db-open'
import {
  materializeFiat,
  saveTokens,
  writeDefaultIsoFiat
} from '../../../src/core/db/fiat-materialize'
import {
  openRateCache,
  RATE_DATABASE_NAME,
  RATE_SCHEMA,
  saveRates
} from '../../../src/core/db/rate-cache'
import {
  asRatesRequest,
  fetchRates,
  rateBucket,
  rateRequestDate,
  RATES_BATCH_SIZE
} from '../../../src/core/db/rate-client'
import {
  fillFiatAmounts,
  FillResult,
  findRateGaps
} from '../../../src/core/db/rate-fill'
import { saveTxs } from '../../../src/core/db/tx-writer'
import { makeNodeIo } from '../../../src/index'
import { EdgeFetchFunction, EdgeTx } from '../../../src/types/types'

/**
 * The fill path.
 *
 * Its whole job is to not be one fetch per transaction. What the cache needs
 * is coverage of the timeline, so a transaction close enough to a rate already
 * held asks for nothing -- and the cost tracks the age of a wallet rather than
 * how busy it was.
 */

const NOON = 1717243200
const HOUR = 60 * 60
const DAY = 24 * HOUR

let counter = 0

interface Fixture {
  driver: EdgeSqlDriver
  rateDriver: EdgeSqlDriver
  path: string
  close: () => void
}

function makeTx(txid: string, date: number): EdgeTx {
  return {
    walletId: 'W1',
    txid,
    pluginId: 'bitcoin',
    date: new Date(date * 1000).toISOString(),
    blockHeight: 1,
    isSend: true,
    nativeAmounts: new Map([[null, '100000000']]),
    networkFees: new Map(),
    ourReceiveAddresses: [],
    memos: [],
    tokenData: new Map()
  }
}

async function setup(): Promise<Fixture> {
  const path = join(tmpdir(), `edge-fill-${process.pid}-${counter++}`)
  const io = makeNodeIo(path)
  if (io.makeSqlDriver == null) throw new Error('No SQL driver')

  const cache = await openRateCache(io)
  if (cache == null) throw new Error('No rate cache')

  const driver = await io.makeSqlDriver('account', new Uint8Array(32).fill(1))
  await prepareDatabase(driver)
  await driver.attach(RATE_DATABASE_NAME, RATE_SCHEMA)
  await saveTokens(driver, [
    {
      pluginId: 'bitcoin',
      tokenId: null,
      currencyCode: 'BTC',
      multiplier: '100000000'
    }
  ])
  await writeDefaultIsoFiat(driver, 'iso:USD')

  return {
    driver,
    rateDriver: cache.driver,
    path,
    close: () => {
      rmSync(path, { force: true, recursive: true })
    }
  }
}

/**
 * Answers the way the live `/v3/rates` does: under `crypto`, echoing each
 * question, with the `rate` left out when there is none. A currency spelled
 * `iso:USD` is one it has no rates for.
 */
function makeRatesReply(
  request: ReturnType<typeof asRatesRequest>,
  unpriced: string[] = []
): unknown {
  const { crypto, targetFiat } = request
  return {
    targetFiat,
    crypto: crypto.map(({ asset, isoDate }) => {
      const hasRate =
        /^[A-Z]{3}$/.test(targetFiat) && !unpriced.includes(asset.pluginId)
      return hasRate ? { isoDate, asset, rate: 68000 } : { isoDate, asset }
    }),
    fiat: []
  }
}

interface FakeServer {
  fetch: EdgeFetchFunction
  requests: number
  assets: number
  dates: string[]
}

/** A rate server that counts what it is asked. */
function makeFakeServer(opts: { unpriced?: string[] } = {}): FakeServer {
  const state = { requests: 0, assets: 0, dates: new Array<string>() }
  const fetch: EdgeFetchFunction = async (uri, fetchOpts) => {
    state.requests++
    const body = asRatesRequest(String(fetchOpts?.body))
    state.assets += body.crypto.length
    state.dates.push(...body.crypto.map(entry => entry.isoDate.toISOString()))
    return {
      ok: true,
      status: 200,
      json: async () => makeRatesReply(body, opts.unpriced)
    } as any
  }
  return {
    fetch,
    dates: state.dates,
    get requests() {
      return state.requests
    },
    get assets() {
      return state.assets
    }
  }
}

describe('rate buckets', function () {
  it('floors the way the server does', function () {
    // The server buckets to one minute inside five minutes and to five
    // minutes after that, and floors rather than rounding. Keying our cache
    // differently would make two fetches for 14:03 and 14:04 into two rows
    // holding the same number.
    const now = 1717243500
    expect(rateBucket(1717243499, now)).equals(1717243440)
    expect(rateBucket(1717000000, now)).equals(1717000000 - (1717000000 % 300))
  })

  it('asks about a rounded time, not the transaction time', function () {
    const date = NOON + 2 * HOUR + 1234
    expect(rateRequestDate(date, date + HOUR)).equals(date - (date % 300))
    expect(rateRequestDate(date, date + 2 * DAY)).equals(NOON + 2 * HOUR)
    // 14:20 is nearer to noon than to midnight:
    expect(rateRequestDate(date, date + 60 * DAY)).equals(NOON)
  })
})

describe('rate fill', function () {
  it('asks for nothing when the cache already covers a transaction', async function () {
    const fixture = await setup()
    try {
      await saveRates(fixture.rateDriver, [
        {
          pluginId: 'bitcoin',
          tokenId: null,
          fiatCode: 'iso:USD',
          bucket: NOON,
          rate: 68000
        }
      ])
      // A year old, so the tolerance is twelve hours, and this rate is two
      // hours away.
      await saveTxs(fixture.driver, [makeTx('tx1', NOON + 2 * HOUR)])

      expect(
        await findRateGaps(fixture.driver, { now: NOON + 365 * DAY })
      ).deep.equals([])
    } finally {
      await fixture.driver.close()
      await fixture.rateDriver.close()
      fixture.close()
    }
  })

  it('collapses many transactions into few requests', async function () {
    const fixture = await setup()
    try {
      // Two hundred transactions across one afternoon, all old enough to
      // share a twelve-hour tolerance. The point of coverage is that this is
      // not two hundred fetches.
      const txs: EdgeTx[] = []
      for (let i = 0; i < 200; ++i) {
        txs.push(makeTx(`tx${i}`, NOON + i * 60))
      }
      await saveTxs(fixture.driver, txs)

      const server = makeFakeServer()
      const result = await fillFiatAmounts({
        driver: fixture.driver,
        rateDriver: fixture.rateDriver,
        fetch: server.fetch,
        server: 'https://rates.example',
        now: NOON + 365 * DAY
      })

      expect(server.assets).is.below(20)
      expect(result.rates).is.above(0)

      // And every one of them ended up with an amount:
      expect(
        await fixture.driver.query(
          'SELECT count(*) AS n FROM tx_asset_idx WHERE fiat_amount IS NULL'
        )
      ).deep.equals([{ n: 0 }])
    } finally {
      await fixture.driver.close()
      await fixture.rateDriver.close()
      fixture.close()
    }
  })

  it('reports which transactions changed, not that something did', async function () {
    const fixture = await setup()
    try {
      await saveTxs(fixture.driver, [
        makeTx('tx1', NOON),
        makeTx('tx2', NOON + 60)
      ])

      const server = makeFakeServer()
      const result = await fillFiatAmounts({
        driver: fixture.driver,
        rateDriver: fixture.rateDriver,
        fetch: server.fetch,
        server: 'https://rates.example',
        now: NOON + 365 * DAY
      })

      // Only the core knows which rows a batch of rates covered, which is why
      // this is its job and not the reader's.
      expect(new Set(result.changed.map(row => row.txid))).deep.equals(
        new Set(['tx1', 'tx2'])
      )
    } finally {
      await fixture.driver.close()
      await fixture.rateDriver.close()
      fixture.close()
    }
  })

  it('reports a transaction whose other asset only paid a fee', async function () {
    const fixture = await setup()
    try {
      // The fee is in the chain's own asset, which has no amount of its own
      // and so never gets a fiat one:
      await saveTokens(fixture.driver, [
        {
          pluginId: 'bitcoin',
          tokenId: 'token',
          currencyCode: 'TOKEN',
          multiplier: '100'
        }
      ])
      await saveTxs(fixture.driver, [
        {
          ...makeTx('tx1', NOON),
          nativeAmounts: new Map([['token', '-100']]),
          networkFees: new Map([[null, '10']])
        }
      ])
      const fill = async (): Promise<string[]> => {
        const result = await fillFiatAmounts({
          driver: fixture.driver,
          rateDriver: fixture.rateDriver,
          fetch: makeFakeServer().fetch,
          server: 'https://rates.example',
          now: NOON + 365 * DAY
        })
        return result.changed.map(row => row.txid)
      }
      expect(await fill()).deep.equals(['tx1'])
      expect(await fill()).deep.equals([])
      // Nothing is left that a rate could fill:
      expect(
        await materializeFiat(fixture.driver, { now: NOON + 365 * DAY })
      ).deep.equals({ fromRates: 0 })
    } finally {
      await fixture.driver.close()
      await fixture.rateDriver.close()
      fixture.close()
    }
  })

  it('is done once only fees are left without an amount', async function () {
    await withFixture(async fixture => {
      const token = { currencyCode: 'TOKEN', multiplier: '100' }
      await saveTokens(fixture.driver, [
        { pluginId: 'bitcoin', tokenId: 'token', ...token }
      ])
      await saveTxs(fixture.driver, [
        {
          ...makeTx('tx1', NOON),
          nativeAmounts: new Map([['token', '-100']]),
          networkFees: new Map([[null, '10']])
        }
      ])
      const server = makeFakeServer()
      await fill(fixture, server)
      // Nor is there a rate to ask for that only the fee would use:
      expect(server.assets).equals(1)

      const queries: string[] = []
      const driver: EdgeSqlDriver = {
        ...fixture.driver,
        async exec() {
          throw new Error('Nothing to write')
        },
        async query(sql: string, params?: any): Promise<any> {
          queries.push(sql)
          return await fixture.driver.query(sql, params)
        }
      }
      const result = await fill({ ...fixture, driver }, server)
      expect(result).deep.equals({ rates: 0, changed: [], complete: true })
      // The currency, and what is blank:
      expect(queries.length).equals(2)
    })
  })

  it('gives up on a server that never answers', async function () {
    const errors: unknown[] = []
    const rates = await fetchRates(
      (async () => await new Promise(() => {})) as any,
      {
        server: 'https://rates.example',
        targetFiat: 'iso:USD',
        requests: [{ pluginId: 'bitcoin', tokenId: null, date: NOON }],
        timeoutMs: 5,
        onError: error => errors.push(error)
      }
    )
    expect(rates).deep.equals([])
    expect(errors.map(String)).deep.equals(['Error: Timeout of 5ms exceeded'])
  })

  it('survives a server that refuses', async function () {
    const fixture = await setup()
    try {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])

      const errors: unknown[] = []
      const result = await fillFiatAmounts({
        driver: fixture.driver,
        rateDriver: fixture.rateDriver,
        fetch: (async () => ({
          ok: false,
          status: 503,
          text: async () => 'Down for repairs'
        })) as any,
        server: 'https://rates.example',
        now: NOON + 365 * DAY,
        onError: error => errors.push(error)
      })

      // A missing rate is a blank amount, which the next pass retries. It is
      // never an error the user sees.
      expect(result.rates).equals(0)
      expect(errors.map(String)).deep.equals([
        'Error: Rate server said 503 for requests 1 to 1 of 1: Down for repairs'
      ])
      expect(result.complete).equals(false)
      expect(
        await fixture.driver.query('SELECT fiat_amount FROM tx_asset_idx')
      ).deep.equals([{ fiat_amount: null }])
    } finally {
      await fixture.driver.close()
      await fixture.rateDriver.close()
      fixture.close()
    }
  })

  it('does nothing before a currency is chosen', async function () {
    const path = join(tmpdir(), `edge-fill-${process.pid}-${counter++}`)
    try {
      const io = makeNodeIo(path)
      if (io.makeSqlDriver == null) throw new Error('No SQL driver')
      const cache = await openRateCache(io)
      if (cache == null) throw new Error('No rate cache')
      const driver = await io.makeSqlDriver('a', new Uint8Array(32).fill(1))
      await prepareDatabase(driver)
      await driver.attach(RATE_DATABASE_NAME, RATE_SCHEMA)
      await saveTxs(driver, [makeTx('tx1', NOON)])

      const server = makeFakeServer()
      expect(
        await fillFiatAmounts({
          driver,
          rateDriver: cache.driver,
          fetch: server.fetch,
          server: 'https://rates.example'
        })
      ).deep.equals({ rates: 0, changed: [], complete: true })
      expect(server.requests).equals(0)

      await driver.close()
      await cache.close()
    } finally {
      rmSync(path, { force: true, recursive: true })
    }
  })

  it('batches large backfills', async function () {
    const fixture = await setup()
    try {
      // Spread far enough apart that coverage cannot collapse them, so the
      // batching is what is being measured.
      const txs: EdgeTx[] = []
      for (let i = 0; i < 150; ++i) {
        txs.push(makeTx(`tx${i}`, NOON - i * 2 * DAY))
      }
      await saveTxs(fixture.driver, txs)

      const server = makeFakeServer()
      await fillFiatAmounts({
        driver: fixture.driver,
        rateDriver: fixture.rateDriver,
        fetch: server.fetch,
        server: 'https://rates.example',
        now: NOON + 365 * DAY
      })

      expect(server.assets).is.above(RATES_BATCH_SIZE)
      expect(server.requests).is.above(1)
      // Bulk and per-date, which is what makes years of history affordable:
      expect(server.requests).is.below(
        Math.ceil(server.assets / RATES_BATCH_SIZE) + 1
      )
    } finally {
      await fixture.driver.close()
      await fixture.rateDriver.close()
      fixture.close()
    }
  })

  async function fill(
    fixture: Fixture,
    server: FakeServer,
    opts: Partial<Parameters<typeof fillFiatAmounts>[0]> = {}
  ): ReturnType<typeof fillFiatAmounts> {
    return await fillFiatAmounts({
      driver: fixture.driver,
      rateDriver: fixture.rateDriver,
      fetch: server.fetch,
      server: 'https://rates.example',
      now: NOON + 365 * DAY,
      ...opts
    })
  }

  async function withFixture(
    f: (fixture: Fixture) => Promise<void>
  ): Promise<void> {
    const fixture = await setup()
    try {
      await f(fixture)
    } finally {
      await fixture.driver.close()
      await fixture.rateDriver.close()
      fixture.close()
    }
  }

  const readAmounts = async (
    fixture: Fixture
  ): Promise<Array<number | null>> => {
    const rows = await fixture.driver.query<{ fiat_amount: number | null }>(
      'SELECT fiat_amount FROM tx_asset_idx ORDER BY txid'
    )
    return rows.map(row => row.fiat_amount)
  }

  it('fills from rates another account already fetched', async function () {
    await withFixture(async fixture => {
      await saveRates(fixture.rateDriver, [
        {
          pluginId: 'bitcoin',
          tokenId: null,
          fiatCode: 'iso:USD',
          bucket: NOON,
          rate: 68000
        }
      ])
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])

      const server = makeFakeServer()
      expect(await fill(fixture, server)).deep.equals({
        rates: 0,
        changed: [{ walletId: 'W1', txid: 'tx1' }],
        complete: true
      })
      expect(server.requests).equals(0)
      expect(await readAmounts(fixture)).deep.equals([68000])
    })
  })

  it('never sends or stores the time of an old transaction', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON + 1234)])
      const server = makeFakeServer()
      await fill(fixture, server)

      expect(server.dates).deep.equals([new Date(NOON * 1000).toISOString()])
      expect(
        await fixture.rateDriver.query('SELECT bucket FROM fiat_rate')
      ).deep.equals([{ bucket: NOON }])
      expect(await readAmounts(fixture)).deep.equals([68000])
    })
  })

  it('registers an asset nobody has registered', async function () {
    await withFixture(async fixture => {
      const tx = makeTx('tx1', NOON)
      tx.pluginId = 'litecoin'
      await saveTxs(fixture.driver, [tx])

      const server = makeFakeServer()
      await fill(fixture, server)
      // An amount cannot be worked out without the multiplier, so asking for
      // the rate would be a wasted request:
      expect(server.requests).equals(0)

      const asked: unknown[] = []
      const result = await fill(fixture, server, {
        lookupToken(pluginId, tokenId) {
          asked.push([pluginId, tokenId])
          return { currencyCode: 'LTC', multiplier: '10000000' }
        }
      })
      expect(asked).deep.equals([['litecoin', null]])
      expect(result.changed.length).equals(1)
      expect(await readAmounts(fixture)).deep.equals([680000])
    })
  })

  it('reports what a corrected multiplier changes', async function () {
    await withFixture(async fixture => {
      const server = makeFakeServer()
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      await fill(fixture, server)
      expect(await readAmounts(fixture)).deep.equals([68000])

      // Another blank amount makes the next pass look at the asset:
      await saveTxs(fixture.driver, [makeTx('tx2', NOON)])
      const result = await fill(fixture, server, {
        lookupToken: () => ({ currencyCode: 'BTC', multiplier: '10000000' })
      })
      expect(await readAmounts(fixture)).deep.equals([680000, 680000])
      expect(result.changed.map(row => row.txid)).members(['tx1', 'tx2'])
    })
  })

  it('corrects a multiplier when no amount is blank', async function () {
    await withFixture(async fixture => {
      const server = makeFakeServer()
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      await fill(fixture, server)

      const result = await fill(fixture, server, {
        checkTokens: true,
        lookupToken: () => ({ currencyCode: 'BTC', multiplier: '10000000' })
      })
      expect(await readAmounts(fixture)).deep.equals([680000])
      expect(result.changed).deep.equals([{ walletId: 'W1', txid: 'tx1' }])
    })
  })

  it('reports an amount it blanks and cannot fill again', async function () {
    await withFixture(async fixture => {
      const lookupToken = (): { currencyCode: string; multiplier: string } => ({
        currencyCode: 'BTC',
        multiplier: '10000000'
      })
      const blankTx = { ...makeTx('tx2', NOON), walletId: 'W2' }
      for (const checkTokens of [true, false]) {
        await saveTokens(fixture.driver, [
          {
            pluginId: 'bitcoin',
            tokenId: null,
            currencyCode: 'BTC',
            multiplier: '100000000'
          }
        ])
        await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
        await fill(fixture, makeFakeServer())
        await fixture.rateDriver.exec([{ sql: 'DELETE FROM fiat_rate' }])

        // Without the check, it takes a blank amount to look at the asset:
        if (!checkTokens) await saveTxs(fixture.driver, [blankTx])
        const server = makeFakeServer({ unpriced: ['bitcoin'] })
        const opts = { checkTokens, lookupToken }
        const result = await fill(fixture, server, opts)
        expect(result.changed).deep.equals([{ walletId: 'W1', txid: 'tx1' }])

        // Only once, since the next pass finds nothing to correct:
        const next = await fill(fixture, server, opts)
        expect(next.changed).deep.equals([])
      }
    })
  })

  it('reports what it changed before a write that fails', async function () {
    await withFixture(async fixture => {
      const server = makeFakeServer()
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      await fill(fixture, server)
      await saveTxs(fixture.driver, [
        makeTx('tx2', NOON),
        makeTx('tx3', NOON - 300 * DAY)
      ])

      // The cache covers one, and the rate for the other cannot be saved:
      let failures = 1
      const rateDriver: EdgeSqlDriver = {
        ...fixture.rateDriver,
        async batch(statements) {
          if (failures-- > 0) throw new Error('Disk full')
          return await fixture.rateDriver.batch(statements)
        }
      }
      const errors: string[] = []
      const pass = async (): Promise<FillResult> =>
        await fill({ ...fixture, rateDriver }, server, {
          onError: error => errors.push(String(error))
        })
      const result = await pass()
      expect(errors).deep.equals(['Error: Disk full'])
      expect(result).deep.equals({
        rates: 0,
        changed: [{ walletId: 'W1', txid: 'tx2' }],
        complete: false
      })

      const next = await pass()
      expect(errors.length).equals(1)
      expect(next.changed).deep.equals([{ walletId: 'W1', txid: 'tx3' }])
      expect(next.complete).equals(true)
    })
  })

  it('stops asking about an asset with no rate', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      const server = makeFakeServer({ unpriced: ['bitcoin'] })
      const missing = new Set<string>()

      const first = await fill(fixture, server, { missing })
      expect(first).deep.equals({ rates: 0, changed: [], complete: true })
      expect(server.requests).equals(1)
      await fill(fixture, server, { missing })
      expect(server.requests).equals(1)

      // Another currency is another question:
      await writeDefaultIsoFiat(fixture.driver, 'iso:EUR')
      await fill(fixture, server, { missing })
      expect(server.requests).equals(2)
    })
  })

  it('asks again about a rate that may only be late', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      const server = makeFakeServer({ unpriced: ['bitcoin'] })
      const missing = new Set<string>()
      await fill(fixture, server, { missing, now: NOON + HOUR })
      await fill(fixture, server, { missing, now: NOON + HOUR })
      expect(server.requests).equals(2)
    })
  })

  it('says when there is more to fill', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [
        makeTx('tx1', NOON),
        makeTx('tx2', NOON - 10 * DAY)
      ])
      const server = makeFakeServer()
      let fetches = 0
      const opts = { limit: 1, onFetch: () => ++fetches }

      // Newest first, one question at a time:
      expect((await fill(fixture, server, opts)).complete).equals(false)
      expect(await readAmounts(fixture)).deep.equals([68000, null])
      await fill(fixture, server, opts)
      expect(await readAmounts(fixture)).deep.equals([68000, 68000])
      expect((await fill(fixture, server, opts)).complete).equals(true)
      expect(fetches).equals(2)
    })
  })

  it('is not done when the currency changes under it', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      const server = makeFakeServer()
      const result = await fill(fixture, server, {
        async fetch(uri, opts) {
          await writeDefaultIsoFiat(fixture.driver, 'iso:EUR')
          return await server.fetch(uri, opts)
        }
      })
      // The dollar rates that came back must not become euro amounts:
      expect(result.complete).equals(false)
      expect(await readAmounts(fixture)).deep.equals([null])
    })
  })

  it('is not done when the currency changes on its last read', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      let blankReads = 0
      const driver: EdgeSqlDriver = {
        ...fixture.driver,
        async query(sql: string, params?: any): Promise<any> {
          const isBlankRead = sql.includes('SELECT wallet_id, txid, token_id')
          if (isBlankRead && ++blankReads === 2) {
            await writeDefaultIsoFiat(fixture.driver, 'iso:EUR')
          }
          return await fixture.driver.query(sql, params)
        }
      }
      const server = makeFakeServer()
      const result = await fill({ ...fixture, driver }, server)
      expect(blankReads).equals(2)
      expect(result.complete).equals(false)
    })
  })

  it('reports a reply it cannot read', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      const errors: unknown[] = []
      const result = await fill(fixture, makeFakeServer(), {
        fetch: (async () => ({
          ok: true,
          status: 200,
          json: async () => ({ data: [] })
        })) as any,
        onError: error => errors.push(error)
      })
      expect(errors.length).equals(1)
      expect(result.complete).equals(false)
    })
  })

  it('starts each page of gaps where the last one ended', async function () {
    this.timeout(15000)
    await withFixture(async fixture => {
      // Dense enough that one rate covers a page and more:
      await saveTxs(
        fixture.driver,
        Array.from({ length: 1100 }, (_, i) => makeTx(`tx${i}`, NOON - i))
      )
      const pages: Array<{ sql: string; params: any }> = []
      const driver: EdgeSqlDriver = {
        ...fixture.driver,
        async query(sql: string, params?: any): Promise<any> {
          if (sql.includes('LIMIT ?')) pages.push({ sql, params })
          return await fixture.driver.query(sql, params)
        }
      }
      const gaps = await findRateGaps(driver, { now: NOON + 365 * DAY })
      expect(gaps.length).equals(1)
      expect(pages.length).equals(3)
      const plan = await fixture.driver.query<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${pages[1].sql}`,
        pages[1].params
      )
      expect(plan.map(row => row.detail).join()).matches(
        /SEARCH i USING INDEX tx_asset_date_idx/
      )
    })
  })

  it('reports a transaction that arrives during the fetch', async function () {
    await withFixture(async fixture => {
      await saveTxs(fixture.driver, [makeTx('tx1', NOON)])
      const server = makeFakeServer()
      const result = await fill(fixture, server, {
        async fetch(uri, opts) {
          await saveTxs(fixture.driver, [makeTx('tx2', NOON + 60)])
          return await server.fetch(uri, opts)
        }
      })
      expect(await readAmounts(fixture)).deep.equals([68000, 68000])
      expect(result.changed.map(row => row.txid)).deep.equals(['tx1', 'tx2'])
    })
  })

  it('sends the request the way the server spells it', async function () {
    const bodies: unknown[] = []
    await fetchRates(
      (async (_uri: string, opts: any) => {
        bodies.push(JSON.parse(opts.body))
        return { ok: true, status: 200, json: async () => ({ crypto: [] }) }
      }) as any,
      {
        server: 'https://rates.example',
        targetFiat: 'iso:USD',
        requests: [
          { pluginId: 'bitcoin', tokenId: null, date: NOON },
          { pluginId: 'ethereum', tokenId: 'a0b8', date: NOON }
        ]
      }
    )
    const isoDate = new Date(NOON * 1000).toISOString()
    expect(bodies).deep.equals([
      {
        targetFiat: 'USD',
        crypto: [
          { isoDate, asset: { pluginId: 'bitcoin', tokenId: null } },
          { isoDate, asset: { pluginId: 'ethereum', tokenId: 'a0b8' } }
        ],
        fiat: []
      }
    ])
  })
})
