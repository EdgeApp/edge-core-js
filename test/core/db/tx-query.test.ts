import { expect } from 'chai'
import { describe, it } from 'mocha'

import { asTransactionFile } from '../../../src/core/currency/wallet/currency-wallet-cleaners'
import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { prepareDatabase } from '../../../src/core/db/db-open'
import { saveTxMetas } from '../../../src/core/db/meta-writer'
import {
  logUnreadableTxs,
  queryTxPage,
  readTx,
  streamTxPages
} from '../../../src/core/db/tx-query'
import { saveTxs } from '../../../src/core/db/tx-writer'
import { makeMemorySqlDriver } from '../../../src/io/node/node-sql-driver'
import { EdgeAccountTxQuery, EdgeTx } from '../../../src/types/types'
import { expectRejection } from '../../expect-rejection'

/**
 * The account-wide query.
 *
 * Every query is answered from `tx_asset_idx`, whose grain is one row per
 * (wallet, transaction, asset), and callers want transactions -- so the
 * interesting cases are the ones where those two differ.
 */

function makeTx(overrides: Partial<EdgeTx> = {}): EdgeTx {
  return {
    walletId: 'W1',
    txid: 'tx1',
    pluginId: 'bitcoin',
    date: '2024-06-01T12:00:00.000Z',
    blockHeight: 800000,
    isSend: true,
    nativeAmounts: new Map([[null, '-100']]),
    networkFees: new Map([[null, '10']]),
    ourReceiveAddresses: [],
    memos: [],
    tokenData: new Map(),
    ...overrides
  }
}

/** `n` transactions, one per day, newest last. */
function makeSeries(count: number, overrides: Partial<EdgeTx> = {}): EdgeTx[] {
  const out: EdgeTx[] = []
  for (let i = 0; i < count; ++i) {
    const date = new Date(Date.UTC(2024, 0, 1 + i)).toISOString()
    out.push(
      makeTx({ txid: `tx${String(i).padStart(3, '0')}`, date, ...overrides })
    )
  }
  return out
}

async function makeDb(txs: EdgeTx[] = []): Promise<EdgeSqlDriver> {
  const driver = makeMemorySqlDriver()
  await prepareDatabase(driver)
  if (txs.length > 0) await saveTxs(driver, txs)
  return driver
}

async function txids(
  driver: EdgeSqlDriver,
  query: EdgeAccountTxQuery
): Promise<string[]> {
  const page = await queryTxPage(driver, query)
  return page.transactions.map(tx => tx.txid)
}

describe('account transaction query', function () {
  it('returns transactions newest first', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      expect(await txids(driver, {})).deep.equals(['tx002', 'tx001', 'tx000'])
    } finally {
      await driver.close()
    }
  })

  it('returns one transaction per transaction, not per asset', async function () {
    const driver = await makeDb([
      makeTx({
        txid: 'swap',
        nativeAmounts: new Map([['abc', '50000000']]),
        networkFees: new Map([[null, '21000']])
      })
    ])
    try {
      // Two index rows, one transaction. This is the shape the project
      // exists to retire: a caller reads the asset out of `nativeAmounts`
      // rather than receiving the same transaction twice.
      expect(
        await driver.query('SELECT count(*) AS n FROM tx_asset_idx')
      ).deep.equals([{ n: 2 }])

      const page = await queryTxPage(driver, {})
      expect(page.transactions.length).equals(1)
      expect(page.transactions[0].nativeAmounts.get('abc')).equals('50000000')
      expect(page.transactions[0].networkFees.get(null)).equals('21000')
    } finally {
      await driver.close()
    }
  })

  it('pages by cursor without skipping or repeating', async function () {
    const driver = await makeDb(makeSeries(10))
    try {
      const seen: string[] = []
      let after: string | undefined
      for (let i = 0; i < 20; ++i) {
        const page = await queryTxPage(driver, { limit: 3, after })
        seen.push(...page.transactions.map(tx => tx.txid))
        if (page.cursor == null) break
        after = page.cursor
      }

      expect(seen).deep.equals(
        makeSeries(10)
          .map(tx => tx.txid)
          .reverse()
      )
    } finally {
      await driver.close()
    }
  })

  it('keeps one txid in several wallets apart across pages', async function () {
    const driver = await makeDb(
      ['W1', 'W2', 'W3'].map(walletId => makeTx({ walletId, txid: 'shared' }))
    )
    try {
      // Same date, same txid, same asset: only the wallet tells them apart.
      const seen: string[] = []
      let after: string | undefined
      do {
        const page = await queryTxPage(driver, { limit: 1, after })
        seen.push(...page.transactions.map(tx => tx.walletId))
        after = page.cursor
      } while (after != null)
      expect(seen).deep.equals(['W3', 'W2', 'W1'])
    } finally {
      await driver.close()
    }
  })

  for (const field of ['date', 'nativeAmount'] as const) {
    for (const direction of ['asc', 'desc'] as const) {
      it(`pages whole transactions by ${field} ${direction}`, async function () {
        const driver = await makeDb(
          makeSeries(5).map((tx, i) => ({
            ...tx,
            nativeAmounts: new Map([
              [null, String(-100 * (i + 1))],
              ['abc', String(1000 - i)]
            ])
          }))
        )
        try {
          const seen: string[] = []
          let after: string | undefined
          do {
            const page = await queryTxPage(driver, {
              walletIds: ['W1'],
              limit: 2,
              after,
              sort: { field, direction }
            })
            // The limit counts transactions, so only the end is short.
            if (page.cursor != null) {
              expect(page.transactions.length).equals(2)
            }
            for (const tx of page.transactions) {
              expect(tx.nativeAmounts.size).equals(2)
              seen.push(tx.txid)
            }
            after = page.cursor
          } while (after != null)

          expect(seen.length).equals(5)
          expect(new Set(seen).size).equals(5)
        } finally {
          await driver.close()
        }
      })
    }
  }

  it('walks an index instead of sorting for every date page', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      const plans: string[] = []
      const spy: EdgeSqlDriver = {
        ...driver,
        async query(sql: string, params?: any): Promise<any> {
          const rows: any[] = await driver.query(sql, params)
          if (sql.startsWith('EXPLAIN')) {
            plans.push(rows.map(row => row.detail).join('\n'))
          }
          return rows
        }
      }
      const { cursor } = await queryTxPage(spy, { limit: 1 })
      await queryTxPage(spy, { limit: 1, after: cursor })
      await queryTxPage(spy, { walletIds: ['W1'] })
      await queryTxPage(spy, { tokenIds: [null] })
      await queryTxPage(spy, { sort: { field: 'date', direction: 'asc' } })
      await queryTxPage(spy, { direction: 'send' })
      expect(plans.length).equals(6)
      for (const plan of plans) {
        expect(plan).matches(/tx_asset_(wallet_|token_)?date_idx/)
        expect(plan).does.not.include('TEMP B-TREE')
      }

      // The same query again is already known to be fine:
      await queryTxPage(spy, { limit: 1, after: cursor })
      expect(plans.length).equals(6)
    } finally {
      await driver.close()
    }
  })

  it('does not skip a row when one arrives mid-scroll', async function () {
    const driver = await makeDb(makeSeries(6))
    try {
      // The reason this pages by cursor and not by offset: an offset shifts
      // under an insert, so the reader would skip a transaction.
      const first = await queryTxPage(driver, { limit: 3 })
      expect(first.transactions.map(tx => tx.txid)).deep.equals([
        'tx005',
        'tx004',
        'tx003'
      ])

      await saveTxs(driver, [
        makeTx({ txid: 'newest', date: '2030-01-01T00:00:00.000Z' })
      ])

      const second = await queryTxPage(driver, {
        limit: 3,
        after: first.cursor
      })
      expect(second.transactions.map(tx => tx.txid)).deep.equals([
        'tx002',
        'tx001',
        'tx000'
      ])
    } finally {
      await driver.close()
    }
  })

  it('rejects a cursor from a different sort', async function () {
    const driver = await makeDb(makeSeries(5))
    try {
      const page = await queryTxPage(driver, { limit: 2 })
      await expectRejection(
        queryTxPage(driver, {
          limit: 2,
          after: page.cursor,
          sort: { field: 'nativeAmount', direction: 'desc' }
        })
      )
    } finally {
      await driver.close()
    }
  })

  it('rejects a cursor of the wrong shape', async function () {
    const driver = await makeDb(makeSeries(2))
    try {
      const after = Buffer.from(
        JSON.stringify({ sort: 'date', direction: 'desc', key: [1, 'tx000'] })
      ).toString('base64')
      await expectRejection(
        queryTxPage(driver, { after }),
        'TypeError: Invalid transaction query cursor'
      )
    } finally {
      await driver.close()
    }
  })

  it('rejects a cursor that is not one of ours', async function () {
    const driver = await makeDb(makeSeries(2))
    try {
      await expectRejection(queryTxPage(driver, { after: 'not-a-cursor' }))
    } finally {
      await driver.close()
    }
  })

  it('scopes by wallet, plugin and asset', async function () {
    const driver = await makeDb([
      makeTx({ walletId: 'W1', txid: 'btc', pluginId: 'bitcoin' }),
      makeTx({ walletId: 'W2', txid: 'eth', pluginId: 'ethereum' }),
      makeTx({
        walletId: 'W2',
        txid: 'token',
        pluginId: 'ethereum',
        nativeAmounts: new Map([['abc', '5']])
      })
    ])
    try {
      expect(await txids(driver, { walletIds: ['W1'] })).deep.equals(['btc'])
      expect(
        new Set(await txids(driver, { pluginIds: ['ethereum'] }))
      ).deep.equals(new Set(['eth', 'token']))
      expect(await txids(driver, { tokenIds: ['abc'] })).deep.equals(['token'])
      expect(
        await txids(driver, {
          assets: [{ pluginId: 'ethereum', tokenId: 'abc' }]
        })
      ).deep.equals(['token'])
    } finally {
      await driver.close()
    }
  })

  it('treats an empty scope as matching nothing', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      // Not the same as no scope at all: a caller filtering to a set that
      // turned out empty means "none of these", not "all of them".
      expect(await txids(driver, { walletIds: [] })).deep.equals([])
    } finally {
      await driver.close()
    }
  })

  it('filters by direction and date', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'sent', isSend: true, date: '2024-01-01T00:00:00.000Z' }),
      makeTx({
        txid: 'received',
        isSend: false,
        date: '2024-06-01T00:00:00.000Z'
      })
    ])
    try {
      expect(await txids(driver, { direction: 'send' })).deep.equals(['sent'])
      expect(await txids(driver, { direction: 'receive' })).deep.equals([
        'received'
      ])
      expect(
        await txids(driver, { afterDate: new Date('2024-03-01T00:00:00Z') })
      ).deep.equals(['received'])
      expect(
        await txids(driver, { beforeDate: new Date('2024-03-01T00:00:00Z') })
      ).deep.equals(['sent'])
    } finally {
      await driver.close()
    }
  })

  it('compares amounts as numbers, not as text', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'small', nativeAmounts: new Map([[null, '9']]) }),
      makeTx({ txid: 'large', nativeAmounts: new Map([[null, '10']]) }),
      makeTx({ txid: 'huge', nativeAmounts: new Map([[null, '1000000']]) })
    ])
    try {
      // Lexically "9" sorts above "10", so a text comparison would answer
      // this wrongly and look right on small numbers.
      expect(
        new Set(await txids(driver, { minNativeAmount: '10' }))
      ).deep.equals(new Set(['huge', 'large']))
      expect(await txids(driver, { maxNativeAmount: '9' })).deep.equals([
        'small'
      ])
    } finally {
      await driver.close()
    }
  })

  it('compares amounts by size, whichever way they went', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'sent', nativeAmounts: new Map([[null, '-200']]) }),
      makeTx({ txid: 'got', nativeAmounts: new Map([[null, '200']]) }),
      makeTx({ txid: 'small', nativeAmounts: new Map([[null, '-5']]) }),
      makeTx({ txid: 'zero', nativeAmounts: new Map([[null, '0']]) })
    ])
    try {
      expect(
        new Set(await txids(driver, { minNativeAmount: '150' }))
      ).deep.equals(new Set(['sent', 'got']))
      expect(
        new Set(await txids(driver, { maxNativeAmount: '5' }))
      ).deep.equals(new Set(['small', 'zero']))
      expect(
        await txids(driver, { minNativeAmount: '1', maxNativeAmount: '150' })
      ).deep.equals(['small'])
      expect((await txids(driver, { minNativeAmount: '0' })).length).equals(4)

      await driver.exec([
        {
          sql: `UPDATE tx_asset_idx SET fiat_amount = -30 WHERE txid = 'sent'`
        }
      ])
      expect(await txids(driver, { minFiatAmount: 20 })).deep.equals(['sent'])
      expect(await txids(driver, { maxFiatAmount: 20 })).deep.equals([])
    } finally {
      await driver.close()
    }
  })

  it('filters by network fee independently of amount', async function () {
    const driver = await makeDb([
      makeTx({
        txid: 'cheap',
        nativeAmounts: new Map([[null, '-100']]),
        networkFees: new Map([[null, '10']])
      }),
      makeTx({
        txid: 'dear',
        nativeAmounts: new Map([[null, '-100']]),
        networkFees: new Map([[null, '9000']])
      })
    ])
    try {
      expect(await txids(driver, { minNetworkFee: '1000' })).deep.equals([
        'dear'
      ])
    } finally {
      await driver.close()
    }
  })

  it('hides orphans unless asked', async function () {
    const driver = await makeDb(makeSeries(1))
    try {
      await driver.exec([
        {
          sql: `INSERT INTO tx_meta (wallet_id, txid, doc)
                VALUES ('W1', 'ghost', jsonb(?))`,
          params: [
            JSON.stringify({
              txid: 'ghost',
              creationDate: 1700000000,
              tokens: { '': { metadata: { name: 'Annotated elsewhere' } } }
            })
          ]
        }
      ])

      // An orphan has no amounts, so showing one looks like a transaction
      // that lost them:
      expect(await txids(driver, {})).deep.equals(['tx000'])
      expect(
        (
          await queryTxPage(driver, {
            includeOrphans: true,
            details: 'summary'
          })
        ).summary?.count
      ).equals(2)
    } finally {
      await driver.close()
    }
  })

  it('summarizes without returning transactions', async function () {
    const driver = await makeDb(makeSeries(5))
    try {
      const page = await queryTxPage(driver, { details: 'summary' })
      expect(page.transactions).deep.equals([])
      expect(page.summary?.count).equals(5)
      expect(page.summary?.earliestDate?.toISOString()).equals(
        '2024-01-01T00:00:00.000Z'
      )
      expect(page.summary?.latestDate?.toISOString()).equals(
        '2024-01-05T00:00:00.000Z'
      )
    } finally {
      await driver.close()
    }
  })

  it('answers a page and a summary in one call', async function () {
    const driver = await makeDb(makeSeries(5))
    try {
      // The point of `details`: counts and a page answer the same predicate,
      // so asking for both should not cost two bridge round trips.
      const page = await queryTxPage(driver, { details: 'all', limit: 2 })
      expect(page.transactions.length).equals(2)
      expect(page.summary?.count).equals(5)
    } finally {
      await driver.close()
    }
  })

  it('counts transactions rather than index rows', async function () {
    const driver = await makeDb([
      makeTx({
        txid: 'swap',
        nativeAmounts: new Map([['abc', '5']]),
        networkFees: new Map([[null, '21000']])
      })
    ])
    try {
      expect(
        (await queryTxPage(driver, { details: 'summary' })).summary?.count
      ).equals(1)
    } finally {
      await driver.close()
    }
  })

  it('sorts by amount within a bounded query', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'mid', nativeAmounts: new Map([[null, '10']]) }),
      makeTx({ txid: 'low', nativeAmounts: new Map([[null, '-100']]) }),
      makeTx({ txid: 'high', nativeAmounts: new Map([[null, '1000000']]) })
    ])
    try {
      expect(
        await txids(driver, {
          walletIds: ['W1'],
          sort: { field: 'nativeAmount', direction: 'asc' }
        })
      ).deep.equals(['low', 'mid', 'high'])
    } finally {
      await driver.close()
    }
  })

  it('refuses to sort the whole account by amount', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      // The three indexes lead with a date, a wallet or an asset, so nothing
      // orders the whole account by amount without reading all of it. Sorting
      // a *bounded* set is fine, which is the test above. Serving this one
      // means adding an index for it, deliberately.
      await expectRejection(
        queryTxPage(driver, {
          sort: { field: 'nativeAmount', direction: 'desc' }
        })
      )
    } finally {
      await driver.close()
    }
  })

  it('reads one transaction by identity', async function () {
    const driver = await makeDb([
      makeTx({ walletId: 'W1', txid: 'shared' }),
      makeTx({ walletId: 'W2', txid: 'shared', blockHeight: 42 })
    ])
    try {
      // The same txid in two wallets is ordinary -- a split wallet sees both.
      expect((await readTx(driver, 'W2', 'shared'))?.blockHeight).equals(42)
      expect(await readTx(driver, 'W3', 'shared')).equals(undefined)
    } finally {
      await driver.close()
    }
  })

  it('streams every page', async function () {
    const driver = await makeDb(makeSeries(7))
    try {
      const seen: string[] = []
      for await (const batch of streamTxPages(driver, { limit: 2 })) {
        seen.push(...batch.map(tx => tx.txid))
      }
      expect(seen.length).equals(7)
    } finally {
      await driver.close()
    }
  })

  it('names the plan when it refuses a query', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      // The guard reads the query plan rather than checking a list of allowed
      // fields, so it holds for whatever the builder grows into. The message
      // has to say what to do about it.
      let message = ''
      try {
        await queryTxPage(driver, {
          sort: { field: 'blockHeight', direction: 'desc' }
        })
      } catch (error) {
        message = String(error)
      }
      expect(message).includes('cannot use an index')
      expect(message).includes('SCAN')
    } finally {
      await driver.close()
    }
  })

  it('filters by block height', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'pending', blockHeight: 0 }),
      makeTx({ txid: 'shallow', blockHeight: 10 }),
      makeTx({ txid: 'deep', blockHeight: 900000 })
    ])
    try {
      // What re-heighting an unconfirmed transaction needs: everything the
      // chain has not buried yet.
      expect(
        new Set(await txids(driver, { walletIds: ['W1'], maxBlockHeight: 10 }))
      ).deep.equals(new Set(['pending', 'shallow']))
      expect(
        await txids(driver, { walletIds: ['W1'], minBlockHeight: 900000 })
      ).deep.equals(['deep'])
    } finally {
      await driver.close()
    }
  })

  it('applies an offset once while streaming', async function () {
    const driver = await makeDb(makeSeries(7))
    try {
      const seen: string[] = []
      for await (const batch of streamTxPages(driver, {
        limit: 2,
        offset: 1
      })) {
        seen.push(...batch.map(tx => tx.txid))
      }
      expect(seen).deep.equals([
        'tx005',
        'tx004',
        'tx003',
        'tx002',
        'tx001',
        'tx000'
      ])
    } finally {
      await driver.close()
    }
  })

  it('pages by offset for callers that index', async function () {
    const driver = await makeDb(makeSeries(5))
    try {
      // The cursor is the right way to page; this exists for callers that
      // genuinely index into a result set, and it can miss or repeat a row
      // when one arrives mid-scroll.
      expect(await txids(driver, { limit: 2, offset: 2 })).deep.equals([
        'tx002',
        'tx001'
      ])
    } finally {
      await driver.close()
    }
  })

  it('drops unknown values from a sort that could not rank them', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'moved', nativeAmounts: new Map([[null, '10']]) }),
      // A fee-only asset row: the transaction touched this asset by paying
      // its fee, so there is no amount to rank it by.
      makeTx({
        txid: 'feeOnly',
        nativeAmounts: new Map([['abc', '5']]),
        networkFees: new Map([[null, '21']])
      })
    ])
    try {
      // Both are in the index, and the fee-only row has no amount key:
      expect(
        await driver.query('SELECT count(*) AS n FROM tx_asset_idx')
      ).deep.equals([{ n: 3 }])

      // Ordering by amount would otherwise put the unknown first ascending
      // and last descending -- the same query, two answers.
      const ascending = await txids(driver, {
        walletIds: ['W1'],
        sort: { field: 'nativeAmount', direction: 'asc' }
      })
      const descending = await txids(driver, {
        walletIds: ['W1'],
        sort: { field: 'nativeAmount', direction: 'desc' }
      })
      expect(new Set(ascending)).deep.equals(new Set(descending))
      expect(new Set(ascending)).deep.equals(new Set(['moved', 'feeOnly']))
    } finally {
      await driver.close()
    }
  })

  it('keeps every row when sorting by date', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      // `effective_date` is NOT NULL, so the default sort drops nothing.
      expect(
        (
          await txids(driver, {
            sort: { field: 'date', direction: 'asc' }
          })
        ).length
      ).equals(3)
    } finally {
      await driver.close()
    }
  })

  it('caps the page size', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      // A caller asking for everything gets a page, not the account.
      const page = await queryTxPage(driver, { limit: 100000 })
      expect(page.transactions.length).equals(3)
    } finally {
      await driver.close()
    }
  })
})

describe('query metadata', function () {
  const file = (raw: object = {}): ReturnType<typeof asTransactionFile> =>
    asTransactionFile({
      txid: 'tx1',
      internal: false,
      creationDate: 1717243200,
      currencies: {},
      tokens: {},
      ...raw
    })

  it('returns what the user wrote, not only what the chain said', async function () {
    const driver = await makeDb([makeTx()])
    try {
      await saveTxMetas(driver, 'W1', { BTC: '' }, [
        {
          txid: 'tx1',
          file: file({
            tokens: {
              '': {
                metadata: { name: 'Alice', notes: 'rent', category: 'Expense' }
              }
            }
          })
        }
      ])

      // The halves are stored apart because either can arrive without the
      // other. A reader wants one transaction, so the query joins them.
      const [tx] = (await queryTxPage(driver, {})).transactions
      expect(tx.tokenData.get(null)?.metadata).deep.includes({
        name: 'Alice',
        notes: 'rent',
        category: 'Expense'
      })

      // And the same through the single-transaction read:
      const one = await readTx(driver, 'W1', 'tx1')
      expect(one?.tokenData.get(null)?.metadata?.name).equals('Alice')
    } finally {
      await driver.close()
    }
  })

  it('lets the user override what the plugin suggested', async function () {
    const driver = await makeDb([
      makeTx({
        tokenData: new Map([[null, { metadata: { name: 'From the chain' } }]])
      })
    ])
    try {
      await saveTxMetas(driver, 'W1', { BTC: '' }, [
        {
          txid: 'tx1',
          file: file({ tokens: { '': { metadata: { name: 'What I typed' } } } })
        }
      ])

      const [tx] = (await queryTxPage(driver, {})).transactions
      expect(tx.tokenData.get(null)?.metadata?.name).equals('What I typed')
    } finally {
      await driver.close()
    }
  })

  it('filters on the metadata a reader is shown', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'none' }),
      makeTx({
        txid: 'engine',
        tokenData: new Map([[null, { metadata: { name: 'From the chain' } }]])
      }),
      // The engine knows this one by an asset it reports no amount for:
      makeTx({
        txid: 'other',
        tokenData: new Map([['usdc', { metadata: { notes: 'Mint' } }]])
      }),
      makeTx({
        txid: 'cleared',
        tokenData: new Map([[null, { metadata: { name: 'From the chain' } }]])
      })
    ])
    const filter = async (hasMetadata: boolean): Promise<string[]> =>
      (await txids(driver, { hasMetadata, tokenIds: [null] })).sort((a, b) =>
        a.localeCompare(b)
      )
    try {
      // A user's document that says nothing replaces what the engine said:
      const cleared = file({
        txid: 'cleared',
        tokens: { '': { metadata: {} } }
      })
      await saveTxMetas(driver, 'W1', {}, [{ txid: 'cleared', file: cleared }])

      expect(await filter(true)).deep.equals(['engine'])
      expect(await filter(false)).deep.equals(['cleared', 'none', 'other'])
      expect(await txids(driver, { hasMetadata: true })).has.members([
        'engine',
        'other'
      ])
    } finally {
      await driver.close()
    }
  })

  it('reports the date it sorted on', async function () {
    const driver = await makeDb([makeTx({ date: '2024-06-01T12:00:00.000Z' })])
    try {
      // The index takes the earlier of the two dates, and every sort and
      // date predicate runs against that -- so returning the chain's date
      // would order a list by one number and label it with another.
      await saveTxMetas(driver, 'W1', { BTC: '' }, [
        { txid: 'tx1', file: file({ creationDate: 1717000000 }) }
      ])

      const [tx] = (await queryTxPage(driver, {})).transactions
      expect(tx.date).equals(new Date(1717000000 * 1000).toISOString())
    } finally {
      await driver.close()
    }
  })

  it('keeps the chain date when the metadata is later', async function () {
    const driver = await makeDb([makeTx({ date: '2024-06-01T12:00:00.000Z' })])
    try {
      await saveTxMetas(driver, 'W1', { BTC: '' }, [
        { txid: 'tx1', file: file({ creationDate: 1799999999 }) }
      ])

      const [tx] = (await queryTxPage(driver, {})).transactions
      expect(tx.date).equals('2024-06-01T12:00:00.000Z')
    } finally {
      await driver.close()
    }
  })

  it('carries the swap record and what the sender asked for', async function () {
    const driver = await makeDb([makeTx()])
    try {
      await saveTxMetas(driver, 'W1', { BTC: '' }, [
        {
          txid: 'tx1',
          file: file({
            feeRateRequested: 'high',
            payees: [
              { address: 'bc1qexample', amount: '100', currency: 'BTC' }
            ],
            secret: 'monero-key'
          })
        }
      ])

      const [tx] = (await queryTxPage(driver, {})).transactions
      expect(tx.makeTxParams?.networkFeeOption).equals('high')
      expect(tx.makeTxParams?.spendTargets?.[0].publicAddress).equals(
        'bc1qexample'
      )
      expect(tx.txSecret).equals('monero-key')
    } finally {
      await driver.close()
    }
  })

  it('starts at one bound and stops before the other', async function () {
    const driver = await makeDb([
      makeTx({ txid: 'early', date: '2024-06-01T00:00:00.000Z' }),
      makeTx({ txid: 'late', date: '2024-06-02T00:00:00.000Z' })
    ])
    try {
      expect(
        await txids(driver, {
          afterDate: new Date('2024-06-01T00:00:00.000Z'),
          beforeDate: new Date('2024-06-02T00:00:00.000Z')
        })
      ).deep.equals(['early'])
      expect(
        await txids(driver, { afterDate: new Date('2024-06-01T00:00:00.001Z') })
      ).deep.equals(['late'])
    } finally {
      await driver.close()
    }
  })

  it('lists the rest when one stored document is unreadable', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      const messages: string[] = []
      logUnreadableTxs(driver, message => messages.push(message))
      await driver.exec([
        {
          sql: `UPDATE tx_chain SET doc = jsonb_set(doc, '$.memos', 7)
                 WHERE txid = 'tx001'`
        }
      ])

      expect(await txids(driver, {})).deep.equals(['tx002', 'tx000'])
      expect(await txids(driver, {})).deep.equals(['tx002', 'tx000'])
      expect(messages.length).equals(1)
      expect(messages[0]).includes('tx001')
    } finally {
      await driver.close()
    }
  })

  it('lists a transaction whose metadata is unreadable', async function () {
    const driver = await makeDb(makeSeries(3))
    try {
      const messages: string[] = []
      logUnreadableTxs(driver, message => messages.push(message))
      await driver.exec([
        {
          sql: `INSERT INTO tx_meta (wallet_id, txid, doc)
                VALUES ('W1', 'tx001', jsonb(?))`,
          params: [
            JSON.stringify({
              txid: 'tx001',
              internal: 'maybe',
              creationDate: 1800000000,
              tokens: { '': { metadata: { name: 'Private Name' } } }
            })
          ]
        }
      ])

      expect(await txids(driver, {})).deep.equals(['tx002', 'tx001', 'tx000'])
      const tx = await readTx(driver, 'W1', 'tx001')
      expect(tx?.nativeAmounts).deep.equals(new Map([[null, '-100']]))
      expect(tx?.tokenData.size).equals(0)
      expect(messages.length).equals(1)
      expect(messages[0]).includes('metadata of transaction tx001')
      expect(messages[0]).not.includes('Private Name')
    } finally {
      await driver.close()
    }
  })
})
