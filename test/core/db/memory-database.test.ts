import { expect } from 'chai'
import { describe, it } from 'mocha'

import { makeMemoryTxDatabase } from '../../../src/index'
import { EdgeTx } from '../../../src/types/types'
import { expectRejection } from '../../expect-rejection'

/**
 * The handle a plugin's own tests get.
 *
 * A plugin moving onto `EdgeTxDatabase` has to be able to test against the
 * real schema, triggers and authorizer without standing up an account. If
 * this is awkward to use, every plugin migration gets a hand-rolled fake
 * instead -- and then the tests stop saying anything about the real thing.
 */
describe('memory transaction database', function () {
  it('gives a plugin working storage', async function () {
    const db = await makeMemoryTxDatabase({
      walletId: Buffer.alloc(32, 0x11).toString('base64'),
      pluginId: 'bitcoin'
    })

    await db.defineTables({
      version: 1,
      tables: {
        utxo: { key: ['id'], indexes: { spendable: { paths: ['$.spent'] } } }
      }
    })
    await db.putRows([
      { table: 'utxo', rows: [{ id: 'u1', spent: false }] },
      { table: 'utxo', rows: [{ id: 'u2', spent: true }] }
    ])

    expect(
      (await db.findRows('utxo', { equals: { '$.spent': false } })).length
    ).equals(1)
  })

  it('stores transactions and reads them back', async function () {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const db = await makeMemoryTxDatabase({ walletId, pluginId: 'bitcoin' })

    await db.saveTxs([
      {
        walletId,
        txid: 'tx1',
        pluginId: 'bitcoin',
        date: '2024-06-01T12:00:00.000Z',
        blockHeight: 800000,
        isSend: true,
        nativeAmounts: new Map([[null, '-100']]),
        networkFees: new Map([[null, '10']]),
        ourReceiveAddresses: [],
        memos: [],
        tokenData: new Map()
      }
    ])

    const txs = await db.getTxs()
    expect(txs.length).equals(1)
    expect(txs[0].nativeAmounts.get(null)).equals('-100')
  })

  it('pages past the limit', async function () {
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const db = await makeMemoryTxDatabase({ walletId, pluginId: 'bitcoin' })

    // An engine loading its own history is the case `getTxs` cannot serve: a
    // page is capped, so without the cursor the rows past the cap are
    // unreachable and the engine silently forgets the older half of a wallet.
    const txs: EdgeTx[] = []
    for (let i = 0; i < 120; ++i) {
      txs.push({
        walletId,
        txid: `tx${i}`,
        pluginId: 'bitcoin',
        date: new Date(1717243200000 + i * 60000).toISOString(),
        blockHeight: 800000 + i,
        isSend: true,
        nativeAmounts: new Map([[null, '-100']]),
        networkFees: new Map([[null, '10']]),
        ourReceiveAddresses: [],
        memos: [],
        tokenData: new Map()
      })
    }
    await db.saveTxs(txs)

    const seen = new Set<string>()
    let after: string | undefined
    for (let guard = 0; guard < 10; ++guard) {
      const page = await db.getTxPage({ limit: 50, after })
      for (const tx of page.transactions) seen.add(tx.txid)
      after = page.cursor
      if (after == null) break
    }

    expect(after).equals(undefined)
    expect(seen.size).equals(120)
  })

  it('is fenced like the real thing', async function () {
    const db = await makeMemoryTxDatabase({
      walletId: Buffer.alloc(32, 0x11).toString('base64'),
      pluginId: 'bitcoin'
    })

    // A plugin testing against this has to hit the same wall it will hit in
    // production, or the test is a fake that agrees with itself.
    let failed = false
    try {
      await db.runSql`SELECT * FROM tx_chain`
    } catch (error) {
      failed = true
    }
    expect(failed).equals(true)
  })

  it('opens a scratch database with tables of its own', async function () {
    const db = await makeMemoryTxDatabase({
      walletId: Buffer.alloc(32, 0x11).toString('base64'),
      pluginId: 'bitcoin'
    })
    if (db.makeScratch == null) throw new Error('No scratch database')
    const scratch = await db.makeScratch()
    await scratch.defineTables({
      version: 1,
      tables: { utxo: { key: ['id'] } }
    })
    await scratch.putRows([{ table: 'utxo', rows: [{ id: 'u1' }] }])
    expect(
      await scratch.runSql`SELECT count(*) AS n FROM ${scratch.utxo}`
    ).deep.equals([{ n: 1 }])

    await scratch.close()
    await expectRejection(scratch.getTxs())
    expect(await db.getTxs()).deep.equals([])
  })

  it('returns a whole history unless told to stop', async function () {
    // Saving this many transactions takes about two seconds on a small server:
    this.timeout(15000)
    const walletId = Buffer.alloc(32, 0x11).toString('base64')
    const db = await makeMemoryTxDatabase({ walletId, pluginId: 'bitcoin' })
    const txs: EdgeTx[] = []
    for (let i = 0; i < 1100; ++i) {
      txs.push({
        walletId,
        txid: `tx${i}`,
        pluginId: 'bitcoin',
        date: '2024-06-01T12:00:00.000Z',
        blockHeight: 800000,
        isSend: true,
        nativeAmounts: new Map([[null, '-100']]),
        networkFees: new Map(),
        ourReceiveAddresses: [],
        memos: [],
        tokenData: new Map()
      })
    }
    await db.saveTxs(txs)

    const txids = (await db.getTxs()).map(tx => tx.txid)
    expect(new Set(txids).size).equals(1100)
    expect(txids.length).equals(1100)
    expect((await db.getTxs({ limit: 700 })).length).equals(700)
    expect((await db.getTxs({ limit: 3 })).length).equals(3)
    // The offset counts from the start of the history, not of each page:
    expect((await db.getTxs({ offset: 10 })).length).equals(1090)
  })
})
