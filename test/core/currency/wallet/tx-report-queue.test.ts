import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  isTakingReports,
  makeTxReportQueue,
  sliceTxs,
  takeReport,
  TX_SLICE_SIZE,
  TxReportSlice
} from '../../../../src/core/currency/wallet/tx-report-queue'
import { TxWriteQueue } from '../../../../src/core/db/tx-write-queue'
import { snooze } from '../../../../src/util/snooze'

interface Fixture {
  errors: unknown[]
  log: string[]
  queue: TxWriteQueue
  warnings: string[]
  /** A report whose slices log their names as they run. */
  report: (...names: string[]) => TxReportSlice[]
}

function setup(): Fixture {
  const errors: unknown[] = []
  const log: string[] = []
  const warnings: string[] = []
  const inner: TxWriteQueue = {
    push: async () => {},
    async settled() {
      log.push('settled')
      return true
    },
    async reset() {
      log.push('reset')
      return { finish() {}, async undo() {} }
    },
    resetCount: 0,
    stop() {
      log.push('stop')
    }
  }
  return {
    errors,
    log,
    queue: makeTxReportQueue(inner, {
      onError: error => errors.push(error),
      walletId: 'wallet',
      warn: message => warnings.push(message)
    }),
    warnings,
    report: (...names) =>
      names.map(name => ({ count: 1, run: () => log.push(name) }))
  }
}

describe('tx report queue', function () {
  it('cuts a list into slices', function () {
    const items = Array.from({ length: TX_SLICE_SIZE + 1 }, (_, i) => i)
    const slices = sliceTxs(items)
    expect(slices.map(slice => slice.length)).deep.equals([TX_SLICE_SIZE, 1])
    expect(slices.flat()).deep.equals(items)
    expect(sliceTxs([])).deep.equals([])
  })

  it('runs one slice per turn, and later reports after them', async function () {
    const { log, queue, report } = setup()
    takeReport(queue, report('a1', 'a2', 'a3'))
    expect(log).deep.equals(['a1'])
    expect(isTakingReports(queue)).equals(true)
    setTimeout(() => log.push('other work'), 0)

    takeReport(queue, report('b1'))
    expect(log).deep.equals(['a1'])
    while (isTakingReports(queue)) await snooze(0)
    expect(log.filter(name => name !== 'other work')).deep.equals([
      'a1',
      'a2',
      'a3',
      'b1'
    ])
    expect(log.indexOf('other work')).lessThan(log.indexOf('b1'))

    // With nothing waiting, a report runs at once again:
    takeReport(queue, report('c1'))
    expect(log[log.length - 1]).equals('c1')
  })

  it('goes on after a slice that fails', async function () {
    const { errors, log, queue, report } = setup()
    const failing: TxReportSlice = {
      count: 1,
      run() {
        throw new Error('Broken slice')
      }
    }
    takeReport(queue, [...report('a1'), failing, ...report('a3')])
    await queue.settled()
    expect(errors.map(String)).deep.equals(['Error: Broken slice'])
    expect(log).deep.equals(['a1', 'a3', 'settled'])
  })

  it('settles once the slices there are in, and not later ones', async function () {
    const { log, queue, report } = setup()
    takeReport(queue, report('a1', 'a2'))
    const settled = queue.settled()
    takeReport(queue, report('b1', 'b2', 'b3'))
    expect(await settled).equals(true)
    expect(log.slice(0, 3)).deep.equals(['a1', 'a2', 'settled'])
    expect(isTakingReports(queue)).equals(true)
    queue.stop()
  })

  it('hands every slice to the queue before a reset', async function () {
    const { log, queue, report } = setup()
    takeReport(queue, report('a1', 'a2', 'a3'))
    await queue.reset(async () => {})
    expect(log).deep.equals(['a1', 'a2', 'a3', 'reset'])
    await snooze(10)
    expect(log.length).equals(4)
  })

  it('drops what is left at logout', async function () {
    const { log, queue, report, warnings } = setup()
    takeReport(queue, report('a1', 'a2', 'a3'))
    const settled = queue.settled()
    queue.stop()
    await settled
    takeReport(queue, report('b1'))
    await snooze(10)
    expect(log).deep.equals(['a1', 'stop', 'settled'])
    expect(isTakingReports(queue)).equals(false)
    expect(warnings).deep.equals([
      'wallet: logged out with 2 transactions not taken in'
    ])
  })
})
