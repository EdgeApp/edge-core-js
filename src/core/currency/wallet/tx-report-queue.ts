import { TxWriteQueue } from '../../db/tx-write-queue'

/**
 * Taking in what an engine reports, a slice at a time.
 *
 * A first sync can report an asset's whole history in one call. Hashing,
 * comparing and converting all of it at once would keep the core's one thread
 * from every other wallet, so only the first slice is handled right away. The
 * rest follow, one per turn of the event loop.
 *
 * Until the last slice is in, the newest word on a transaction may still be
 * waiting. So a later report waits behind them, and anything else that works
 * from what Redux holds first waits for `isTakingReports` to be false.
 */

/** How many transactions are handled before other work gets a turn. */
export const TX_SLICE_SIZE = 250

/** Part of a report. */
export interface TxReportSlice {
  /** How many transactions it holds, for the log. */
  count: number
  /** Sends them to Redux, and then to the queue. */
  run: () => void
}

interface TxReports {
  add: (slices: TxReportSlice[]) => void
  isBusy: () => boolean
}

/** What each live queue still has to take in. */
const reportsByQueue = new WeakMap<TxWriteQueue, TxReports>()

/** Cuts a list into the sizes that are handled at once. */
export function sliceTxs<T>(items: T[]): T[][] {
  const out: T[][] = []
  for (let start = 0; start < items.length; start += TX_SLICE_SIZE) {
    out.push(items.slice(start, start + TX_SLICE_SIZE))
  }
  return out
}

/** Runs a report's slices in order, after those of any earlier report. */
export function takeReport(queue: TxWriteQueue, slices: TxReportSlice[]): void {
  const reports = reportsByQueue.get(queue)
  if (reports != null) reports.add(slices)
  // A queue with no wallet drops what it is given, so order means nothing:
  else for (const slice of slices) slice.run()
}

/** True while part of a report has yet to reach Redux and the queue. */
export function isTakingReports(queue: TxWriteQueue): boolean {
  return reportsByQueue.get(queue)?.isBusy() ?? false
}

/**
 * Makes a wallet's write queue account for the slices still on their way to
 * it, as though each report had been pushed in one piece.
 */
export function makeTxReportQueue(
  queue: TxWriteQueue,
  opts: {
    onError: (error: unknown) => void
    warn: (message: string) => void
    walletId: string
  }
): TxWriteQueue {
  const { onError, walletId, warn } = opts
  let waiting: TxReportSlice[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  function runNext(): void {
    const slice = waiting.shift()
    try {
      slice?.run()
    } catch (error: unknown) {
      onError(error)
    }
  }

  function schedule(): void {
    if (timer != null || waiting.length === 0) return
    timer = setTimeout(() => {
      timer = undefined
      runNext()
      schedule()
    }, 0)
  }

  const out: TxWriteQueue = {
    get resetCount() {
      return queue.resetCount
    },

    push: async txs => await queue.push(txs),

    async settled() {
      // Slices added later do not extend the wait:
      if (waiting.length > 0) {
        await new Promise<void>(resolve => {
          waiting.push({ count: 0, run: resolve })
        })
      }
      return await queue.settled()
    },

    async reset(clear) {
      // The queue holds these until it knows how the resync went, so it has
      // to have all of them:
      while (waiting.length > 0) runNext()
      return await queue.reset(clear)
    },

    stop() {
      if (stopped) return
      stopped = true
      if (timer != null) clearTimeout(timer)
      queue.stop()

      const lost = waiting
      waiting = []
      const count = lost.reduce((sum, slice) => sum + slice.count, 0)
      if (count > 0) {
        warn(`${walletId}: logged out with ${count} transactions not taken in`)
      }
      // These are callers of `settled`, which the queue now answers:
      for (const slice of lost) if (slice.count === 0) slice.run()
    }
  }

  reportsByQueue.set(out, {
    add(slices) {
      if (stopped) return
      const isIdle = waiting.length === 0
      waiting.push(...slices)
      if (isIdle) {
        const first = waiting.shift()
        schedule()
        first?.run()
      }
    },
    isBusy: () => waiting.length > 0
  })
  return out
}
