import { expect } from 'chai'
import { afterEach, describe, it } from 'mocha'

import { EdgeTxRef } from '../../../src/core/db/account-database'
import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { prepareDatabase } from '../../../src/core/db/db-open'
import {
  moveTxsAside,
  putTxsBackUnder,
  restoreTxsAside
} from '../../../src/core/db/tx-aside'
import {
  makeTxWriteQueue,
  reviveWalletTxWriteQueue,
  stopWalletTxWriteQueue,
  TxWriteQueue,
  txWriteQueueConfig,
  walletTxWriteQueue
} from '../../../src/core/db/tx-write-queue'
import { saveTxs } from '../../../src/core/db/tx-writer'
import { makeMemorySqlDriver } from '../../../src/io/node/node-sql-driver'
import { EdgeTx } from '../../../src/types/types'
import { expectRejection } from '../../expect-rejection'
import { waitFor } from './db-fixtures'

/**
 * A wallet's transaction writes.
 *
 * An engine reports a transaction again only when it changes, so a write this
 * queue gave up on would be a transaction the database never has. These lock
 * the retry, the order, and what stopping at logout does and does not do.
 */

function makeTx(txid: string): EdgeTx {
  return {
    walletId: 'wallet',
    txid,
    pluginId: 'fakecoin',
    date: new Date('2026-01-01T00:00:00Z').toISOString(),
    blockHeight: 1,
    isSend: false,
    nativeAmounts: new Map([[null, '1']]),
    networkFees: new Map([[null, '0']]),
    ourReceiveAddresses: [],
    memos: [],
    tokenData: new Map()
  } as unknown as EdgeTx
}

interface Harness {
  driver: EdgeSqlDriver
  queue: TxWriteQueue
  changed: EdgeTxRef[][]
  errors: unknown[]
  warnings: string[]
}

async function setup(): Promise<Harness> {
  const driver = makeMemorySqlDriver()
  await prepareDatabase(driver)
  const changed: EdgeTxRef[][] = []
  const errors: unknown[] = []
  const warnings: string[] = []
  const queue = makeTxWriteQueue({
    driver,
    changed: refs => changed.push(refs),
    onError: error => errors.push(error),
    warn: message => warnings.push(message),
    walletId: 'wallet'
  })
  return { driver, queue, changed, errors, warnings }
}

async function storedTxids(driver: EdgeSqlDriver): Promise<string[]> {
  const rows = await driver.query<{ txid: string }>(
    'SELECT txid FROM tx_chain ORDER BY rowid'
  )
  return rows.map(row => row.txid)
}

describe('transaction write queue', function () {
  afterEach(function () {
    txWriteQueueConfig.firstRetryMs = 1000
    txWriteQueueConfig.maxRetryMs = 30000
    txWriteQueueConfig.beforeSave = undefined
    txWriteQueueConfig.onRetry = undefined
  })

  it('waits a second, doubling to thirty, by default', function () {
    expect(txWriteQueueConfig.firstRetryMs).equals(1000)
    expect(txWriteQueueConfig.maxRetryMs).equals(30000)
  })

  it('resolves a push once its batch has landed, and reports it', async function () {
    const { driver, queue, changed } = await setup()
    await queue.push([makeTx('a'), makeTx('b')])
    expect(await storedTxids(driver)).deep.equals(['a', 'b'])
    expect(changed).deep.equals([
      [
        { walletId: 'wallet', txid: 'a' },
        { walletId: 'wallet', txid: 'b' }
      ]
    ])
    queue.stop()
  })

  it('reports a failed write once and retries it until it lands', async function () {
    const { driver, queue, errors, warnings } = await setup()
    txWriteQueueConfig.firstRetryMs = 1
    txWriteQueueConfig.maxRetryMs = 8
    const delays: number[] = []
    txWriteQueueConfig.onRetry = delayMs => delays.push(delayMs)
    let failures = 6
    txWriteQueueConfig.beforeSave = () => {
      if (failures-- > 0) throw new Error('Disk is full')
    }

    await queue.push([makeTx('a')])

    // Reported once, however many times it failed:
    expect(errors.length).equals(1)
    expect(String(errors[0])).includes('Disk is full')
    // Doubling, and holding at the cap:
    expect(delays).deep.equals([1, 2, 4, 8, 8, 8])
    // The log says when it started and how it ended, not each attempt:
    expect(warnings.length).equals(2)
    expect(warnings[0]).includes('Disk is full')
    expect(warnings[1]).includes('after 6 failures')
    expect(await storedTxids(driver)).deep.equals(['a'])
    queue.stop()
  })

  it('leaves out only the transaction the database refuses', async function () {
    const { driver, queue, changed, errors, warnings } = await setup()
    try {
      const retries: number[] = []
      txWriteQueueConfig.onRetry = delay => retries.push(delay)

      // A date SQLite cannot read has nowhere to go in the index:
      const bad = { ...makeTx('bad'), date: 'not a date' }
      const first = queue.push([makeTx('a'), bad, makeTx('b')])
      const second = queue.push([makeTx('c')])
      const third = queue.push([bad])
      await Promise.all([first, second, third])

      expect(await storedTxids(driver)).deep.equals(['a', 'b', 'c'])
      expect(changed.map(refs => refs.map(ref => ref.txid))).deep.equals([
        ['a', 'b'],
        ['c']
      ])
      expect(retries).deep.equals([])
      expect(errors.length).equals(2)
      expect(warnings.length).equals(2)
      expect(warnings[0]).includes('bad')

      // One cause is one report, however many it covers:
      const bads = ['x', 'y', 'z'].map(txid => ({ ...bad, txid }))
      await queue.push([...bads, makeTx('d')])
      expect(await storedTxids(driver)).deep.equals(['a', 'b', 'c', 'd'])
      expect(errors.length).equals(3)
      expect(warnings.length).equals(3)
      expect(warnings[2]).includes('refused 3 transactions (x, y, z)')
    } finally {
      queue.stop()
      await driver.close()
    }
  })

  it('lands batches in the order they were pushed', async function () {
    const { driver, queue } = await setup()
    txWriteQueueConfig.firstRetryMs = 1
    let failures = 3
    txWriteQueueConfig.beforeSave = () => {
      if (failures-- > 0) throw new Error('Busy')
    }

    // The second batch waits behind the first, which is retrying:
    const first = queue.push([makeTx('first')])
    const second = queue.push([makeTx('second')])
    await Promise.all([first, second])
    expect(await storedTxids(driver)).deep.equals(['first', 'second'])
    queue.stop()
  })

  it('stops retrying at logout, leaving the push unsettled', async function () {
    const { driver, queue, errors, warnings } = await setup()
    txWriteQueueConfig.firstRetryMs = 5
    txWriteQueueConfig.beforeSave = () => {
      throw new Error('Never works')
    }
    let settled = false
    queue
      .push([makeTx('a'), makeTx('b')])
      .then(() => (settled = true))
      .catch(() => (settled = true))
    await waitFor(() => errors.length === 1)

    queue.stop()
    const attempts: number[] = []
    txWriteQueueConfig.onRetry = delayMs => attempts.push(delayMs)
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(settled).equals(false)
    expect(attempts).deep.equals([])
    // Logged rather than reported: after logout nobody is left to tell:
    expect(errors.length).equals(1)
    const [lost] = warnings.slice(-1)
    expect(lost).includes('2 transactions')
    expect(warnings[0]).includes('Never works')
    expect(await storedTxids(driver)).deep.equals([])
  })

  it('never settles a push made after stopping', async function () {
    const { queue } = await setup()
    queue.stop()
    queue.stop()
    let settled = false
    queue.push([makeTx('a')]).then(
      () => (settled = true),
      () => (settled = true)
    )
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(settled).equals(false)
  })

  it('gives one wallet one queue, until it stops', async function () {
    const io = {}
    let made = 0
    const make = (): TxWriteQueue => {
      ++made
      return {
        push: async () => {},
        settled: async () => true,
        reset: async () => ({ finish() {}, async undo() {} }),
        resetCount: 0,
        stop: () => {}
      }
    }
    const a = walletTxWriteQueue(io, 'wallet', make)
    const b = walletTxWriteQueue(io, 'wallet', make)
    expect(a).equals(b)
    expect(made).equals(1)

    // Another context has its own:
    walletTxWriteQueue({}, 'wallet', make)
    expect(made).equals(2)

    stopWalletTxWriteQueue(io, 'wallet')
    stopWalletTxWriteQueue(io, 'wallet')
    stopWalletTxWriteQueue({}, 'missing')

    // An engine still shutting down gets no new queue, until the wallet
    // comes back:
    const late = walletTxWriteQueue(io, 'wallet', make)
    late.stop()
    await late.settled()
    await late.reset(async () => {
      throw new Error('Must not run')
    })
    expect(made).equals(2)
    reviveWalletTxWriteQueue(io, 'wallet')
    walletTxWriteQueue(io, 'wallet', make)
    expect(made).equals(3)
    reviveWalletTxWriteQueue(io, 'wallet')
    walletTxWriteQueue(io, 'wallet', make)
    expect(made).equals(3)
  })

  it('settles once its writes land, or have failed once', async function () {
    const { driver, queue } = await setup()
    await queue.settled()
    const push = queue.push([makeTx('a')])
    expect(await queue.settled()).equals(true)
    expect(await storedTxids(driver)).deep.equals(['a'])
    await push

    txWriteQueueConfig.beforeSave = () => {
      throw new Error('Never works')
    }
    queue.push([makeTx('b')]).catch(() => {})
    expect(await queue.settled()).equals(false)
    expect(await queue.settled()).equals(false)
    expect(await storedTxids(driver)).deep.equals(['a'])
    queue.stop()
  })

  it('settles without waiting for what is pushed later', async function () {
    const { driver, queue } = await setup()
    const { batch } = driver
    driver.batch = async statements => {
      await new Promise(resolve => setTimeout(resolve, 5))
      return await batch(statements)
    }

    // A sync that always has another batch behind the one being written:
    const state = { syncing: true }
    let count = 0
    const sync = async (): Promise<void> => {
      while (state.syncing) await queue.push([makeTx(`sync${count++}`)])
    }
    const syncs = Promise.all([sync(), sync(), sync()])

    const push = queue.push([makeTx('mine')])
    expect(await queue.settled()).equals(true)
    expect(count).lessThan(10)
    expect(await storedTxids(driver)).includes('mine')
    await push
    state.syncing = false
    await syncs
    queue.stop()
  })

  it('leaves a write that fails during a reset or after a logout', async function () {
    const { driver, queue, errors } = await setup()
    const retries: number[] = []
    txWriteQueueConfig.onRetry = delayMs => retries.push(delayMs)

    // A driver whose writes fail when the test says:
    let fail: () => void = () => {}
    const { batch } = driver
    driver.batch = async () =>
      await new Promise((resolve, reject) => {
        fail = () => reject(new Error('Disk full'))
      })

    // The reset runs as soon as the write under way is over:
    const push = queue.push([makeTx('a')])
    let cleared = false
    const reset = queue.reset(async () => {
      cleared = true
    })
    fail()
    ;(await reset).finish()
    await push
    expect(cleared).equals(true)
    expect(retries).deep.equals([])
    expect(errors).deep.equals([])

    queue.push([makeTx('b')]).catch(() => {})
    queue.stop()
    fail()
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(retries).deep.equals([])
    expect(errors).deep.equals([])
    driver.batch = batch
    await driver.close()
  })

  it('fails a reset that logout overtakes', async function () {
    const { driver, queue } = await setup()
    await driver.exec([{ sql: 'SELECT 1', params: [] }])
    const push = queue.push([makeTx('a')])
    const reset = queue
      .reset(async () => {})
      .then(
        () => 'done',
        (error: unknown) => String(error)
      )
    queue.stop()
    // Neither waits forever, though the write was thrown away:
    expect(await reset).includes('logged out')
    push.catch(() => {})
  })

  it('resets by dropping what waits, then clearing in order', async function () {
    const { driver, queue } = await setup()
    const clear = async (): Promise<void> => {
      await driver.exec([{ sql: 'DELETE FROM tx_chain', params: [] }])
    }

    // One write under way and one behind it, both from before the reset:
    const before = [queue.push([makeTx('a')]), queue.push([makeTx('b')])]
    const reset = queue.reset(clear)
    const after = queue.push([makeTx('c')])
    ;(await reset).finish()
    await Promise.all([...before, after])
    expect(await storedTxids(driver)).deep.equals(['c'])
    expect(queue.resetCount).equals(1)

    // A write waiting for its retry is dropped too:
    txWriteQueueConfig.beforeSave = () => {
      throw new Error('Never works')
    }
    const stuck = queue.push([makeTx('d')])
    await queue.settled()
    txWriteQueueConfig.beforeSave = undefined
    const second = await queue.reset(clear)
    second.finish()
    await stuck
    expect(await storedTxids(driver)).deep.equals([])

    // A second reset leaves the first one's clear in place:
    const events: string[] = []
    const slowClear = (name: string) => async (): Promise<void> => {
      await new Promise(resolve => setTimeout(resolve, 5))
      events.push(`clear ${name}`)
    }
    await Promise.all(
      ['1', '2', '3'].map(
        async name =>
          await queue.reset(slowClear(name)).then(() => {
            events.push(`done ${name}`)
          })
      )
    )
    expect(events).deep.equals(
      ['1', '2', '3'].flatMap(name => [`clear ${name}`, `done ${name}`])
    )

    // A clear that fails says so, and the queue carries on:
    let message = ''
    await queue
      .reset(async () => {
        throw new Error('Disk full')
      })
      .catch((error: unknown) => {
        message = String(error)
      })
    expect(message).includes('Disk full')
    await queue.push([makeTx('e')])
    expect(await storedTxids(driver)).deep.equals(['e'])
    queue.stop()
  })

  it('keeps what waits when a reset cannot clear', async function () {
    const { driver, queue } = await setup()

    // One write stuck in its retry, and one behind it:
    txWriteQueueConfig.beforeSave = () => {
      throw new Error('Disk full')
    }
    const before = [queue.push([makeTx('a')]), queue.push([makeTx('b')])]
    await queue.settled()
    const reset = queue.reset(async () => {
      txWriteQueueConfig.beforeSave = undefined
      throw new Error('Disk full')
    })
    const after = queue.push([makeTx('c')])
    await expectRejection(reset, 'Error: Disk full')
    await Promise.all([...before, after])
    expect(await storedTxids(driver)).deep.equals(['a', 'b', 'c'])
    queue.stop()
  })

  it('puts back what waited when a reset is undone', async function () {
    const { driver, errors, queue } = await setup()
    const amounts = async (): Promise<unknown[]> => {
      const rows = await driver.query<{ txid: string; amounts: string }>(
        `SELECT txid, doc ->> '$.nativeAmounts' AS amounts
           FROM tx_chain ORDER BY txid`
      )
      return rows.map(row => [row.txid, JSON.parse(row.amounts)])
    }
    const report = (
      txid: string,
      tokenId: string | null,
      amount: string
    ): EdgeTx => ({
      ...makeTx(txid),
      nativeAmounts: new Map([[tokenId, amount]])
    })
    await queue.push([report('a', null, '1'), report('a', 'token', '2')])

    // Reports that cannot be written yet when the resync starts:
    txWriteQueueConfig.beforeSave = () => {
      throw new Error('Disk full')
    }
    const held = queue.push([
      report('b', null, '3'),
      report('b', 'token', '4'),
      report('c', null, '5')
    ])
    await queue.settled()
    txWriteQueueConfig.beforeSave = undefined
    const reset = await queue.reset(async () => {
      await driver.batch(moveTxsAside('wallet'))
    })
    let heldDone = false
    held.then(
      () => {
        heldDone = true
      },
      () => {}
    )

    // The engine reports one asset of two of them again, then refuses:
    await queue.push([report('a', null, '10'), report('b', null, '30')])
    expect(heldDone).equals(false)
    await reset.undo(async () => {
      await driver.batch(putTxsBackUnder('wallet'))
    })
    await held
    await queue.settled()
    expect(await amounts()).deep.equals([
      ['a', { '': '10', token: '2' }],
      ['b', { '': '30', token: '4' }],
      ['c', { '': '5' }]
    ])
    expect(errors.map(String)).deep.equals(['Error: Disk full'])
    queue.stop()
  })

  it('undoes a reset while a write is under way', async function () {
    const { driver, queue } = await setup()
    await queue.push([makeTx('old')])
    const reset = await queue.reset(async () => {
      await driver.batch(moveTxsAside('wallet'))
    })

    // The engine reports something, and refuses before that is written:
    const { batch } = driver
    let release = (): void => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let writing = false
    driver.batch = async statements => {
      writing = true
      await gate
      return await batch.call(driver, statements)
    }
    const pushed = queue.push([makeTx('new')])
    await waitFor(() => writing, 'the write')
    const undone = reset.undo(async () => {
      await driver.batch(putTxsBackUnder('wallet'))
    })
    release()
    await pushed
    await undone
    expect(await storedTxids(driver)).members(['new', 'old'])
    queue.stop()
  })

  it('keeps what the engine wrote itself when a reset is undone', async function () {
    const { driver, queue } = await setup()
    await queue.push([{ ...makeTx('a'), blockHeight: 800000 }, makeTx('b')])
    const reset = await queue.reset(async () => {
      await driver.batch(moveTxsAside('wallet'))
    })

    // One report through the queue, and a newer one through the handle an
    // engine has of its own, which covers another asset:
    await queue.push([{ ...makeTx('a'), blockHeight: 850000 }])
    await saveTxs(driver, [
      {
        ...makeTx('a'),
        blockHeight: 900000,
        nativeAmounts: new Map([['token', '7']])
      }
    ])
    await reset.undo(async () => {
      await driver.batch(putTxsBackUnder('wallet'))
    })
    expect(
      await driver.query(
        `SELECT txid, block_height, doc ->> '$.nativeAmounts' AS amounts
           FROM tx_chain ORDER BY txid`
      )
    ).deep.equals([
      { txid: 'a', block_height: 900000, amounts: '{"":"1","token":"7"}' },
      { txid: 'b', block_height: 1, amounts: '{"":"1"}' }
    ])
    expect(await driver.query('SELECT txid FROM tx_aside')).deep.equals([])
    queue.stop()
  })

  it('merges what landed before the app stopped mid-resync', async function () {
    this.timeout(15000)
    const { driver, queue } = await setup()
    const report = (
      txid: string,
      tokenId: string | null,
      amount: string
    ): EdgeTx => ({
      ...makeTx(txid),
      nativeAmounts: new Map([[tokenId, amount]])
    })
    // More than one restore batch holds:
    const txids = Array.from({ length: 210 }, (_, i) => `tx${1000 + i}`)
    await queue.push(
      txids.flatMap(txid => [
        report(txid, null, '1'),
        report(txid, 'token', '2')
      ])
    )
    await driver.batch(moveTxsAside('wallet'))

    // The engine reports one asset of all but the last, plus a new one:
    await queue.push([
      ...txids.slice(0, -1).map(txid => report(txid, null, '10')),
      report('new', null, '5')
    ])
    queue.stop()

    // One stored row nothing can read, which must not hold up the others:
    await driver.exec([
      {
        sql: `UPDATE tx_chain SET doc = jsonb('{"broken":true}')
               WHERE txid = 'tx1000'`
      }
    ])

    // The next login:
    await restoreTxsAside(driver)
    const rows = await driver.query<{ txid: string; amounts: string }>(
      `SELECT txid, doc ->> '$.nativeAmounts' AS amounts
         FROM tx_chain ORDER BY txid`
    )
    expect(rows.map(row => [row.txid, JSON.parse(row.amounts)])).deep.equals([
      ['new', { '': '5' }],
      ['tx1000', { '': '1', token: '2' }],
      ...txids.slice(1, -1).map(txid => [txid, { '': '10', token: '2' }]),
      ['tx1209', { '': '1', token: '2' }]
    ])
    expect(await driver.query('SELECT txid FROM tx_aside')).deep.equals([])
  })

  it('puts back what waited even if the rows cannot return', async function () {
    const { driver, queue } = await setup()
    txWriteQueueConfig.beforeSave = () => {
      throw new Error('Disk full')
    }
    const held = queue.push([makeTx('a')])
    await queue.settled()
    txWriteQueueConfig.beforeSave = undefined
    const reset = await queue.reset(async () => {})
    await expectRejection(
      reset.undo(async () => {
        throw new Error('Disk full')
      }),
      'Error: Disk full'
    )
    await held
    expect(await storedTxids(driver)).deep.equals(['a'])

    // Logout leaves nothing to undo, and nothing waiting on it:
    const last = await queue.reset(async () => {})
    queue.stop()
    await last.undo(async () => {
      throw new Error('Must not run')
    })
    last.finish()
  })
})
