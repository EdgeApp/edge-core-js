import { EdgeTx } from '../../types/types'
import { EdgeTxRef } from './account-database'
import { EdgeSqlDriver, isDamagedDatabaseError } from './db-driver'
import { saveTxs } from './tx-writer'

/**
 * One wallet's transaction writes, in order, until each one lands.
 *
 * An engine reports a transaction again only when it changes, so a batch
 * this queue drops is a transaction the database never sees. A failed write
 * is therefore retried rather than logged and forgotten: reported once, then
 * tried again after a second, doubling to thirty. The batches behind it
 * wait, so the rows always land in the order the engine reported them.
 *
 * Waiting only helps when the write could succeed later. A transaction the
 * database refuses for what it contains fails the same way every time, and
 * would hold up everything behind it for good. So a batch refused that way is
 * written one transaction at a time, and the refused ones are reported and
 * left out.
 *
 * A damaged file cannot take the write later either. The next login rebuilds
 * it, and the engines fill it again, so a batch that meets damage is given up.
 * The ones behind it still get their turn, since they may land elsewhere in
 * the file.
 *
 * `push` resolves once the queue is done with its batch. That is normally when
 * it has committed, which lets a caller read the batch back before telling
 * anyone about it. A batch that was given up resolves too, with nothing stored,
 * and so does one whose refused transactions were left out. Once a damaged file
 * has cost a batch, or the rows of a refused resync, `settled` always returns
 * false.
 */

export const txWriteQueueConfig = {
  firstRetryMs: 1000,
  maxRetryMs: 30000,
  /** Test hook: runs before every write attempt; throwing fails it. */
  beforeSave: undefined as (() => void) | undefined,
  /** Test hook: told each retry delay as it starts. */
  onRetry: undefined as ((delayMs: number) => void) | undefined
}

export interface TxWriteQueue {
  push: (txs: EdgeTx[]) => Promise<void>

  /**
   * Waits until everything pushed so far is stored, or has failed once.
   * Returns false when a batch is still not stored, when the rows of a refused
   * resync still have to go back, or once a damaged file has cost either.
   * Batches pushed later do not extend the wait.
   *
   * A caller that wants its write visible waits here. One that is retrying
   * could take minutes, and the caller's own work must not hang on that.
   */
  settled: () => Promise<boolean>

  /**
   * Forgets the batches still waiting, then runs `clear` after the write
   * under way.
   *
   * For a resync: a batch reported before it would otherwise land after the
   * rows are gone, and bring back a transaction the chain has since dropped.
   * If `clear` fails, they go back in the queue. Otherwise they wait for the
   * caller to say how the resync went, since the engine can still refuse.
   */
  reset: (clear: () => Promise<void>) => Promise<TxWriteReset>

  /** How many times `reset` has run, so a slow reader can tell. */
  readonly resetCount: number

  /**
   * Stops the queue for good, at logout.
   *
   * Pending pushes never settle: nothing may run for a wallet that is gone.
   * A batch still unwritten is logged, not reported as an error, since after
   * logout an error has nobody left to go to.
   */
  stop: () => void
}

/** What becomes of the batches a `reset` took out of the queue. */
export interface TxWriteReset {
  /**
   * The engine started over, so the batches are gone for good. Their pushes
   * resolve, and find nothing when they read back.
   */
  finish: () => void

  /**
   * The engine did not start over, and will not report these again, so they
   * go back in the queue, once `putBack` has restored the rows `clear` took.
   *
   * What has landed since is newer than all of it, so `putBack` has to keep
   * that. Rejects the first time `putBack` does, and the batches go back either
   * way. It is then tried again until it lands, so it must be safe to repeat.
   * That holds up no writes, since it keeps whatever they stored. Another reset
   * has to wait for it, and fails if it does. A damaged database, or data that
   * it refuses, ends the tries, and leaves the rows aside for the next login.
   */
  undo: (putBack: () => Promise<void>) => Promise<void>
}

/** What a queue that has stopped answers, since it has nothing to settle. */
const noReset: TxWriteReset = { finish() {}, async undo() {} }

export interface TxWriteQueueOptions {
  driver: EdgeSqlDriver
  changed: (refs: EdgeTxRef[]) => void
  onError: (error: unknown) => void
  warn: (message: string) => void
  walletId: string
}

interface Job {
  txs: EdgeTx[]
  resolve: () => void
  /** Clears the rows in place of a write, once, with no retry. */
  clear?: () => Promise<void>
  /** Restores the rows in place of a write. */
  putBack?: () => Promise<void>
  /** Settles a task that `stop` threw away. */
  cancel?: () => void
  /** Settles a `clear` that cannot run, leaving its batches in its place. */
  refuse?: (error: unknown) => void
  /** How it failed, how many times, and how long to wait after the next. */
  error?: unknown
  failures: number
  delayMs: number
  /** Set by `reset`, which then settles the job unless it has landed. */
  dropped: boolean
  /** The write is over, so there is nothing left to try. */
  landed: boolean
}

/**
 * True when a write failed for what it contained, so a retry cannot help.
 *
 * Anything else -- a full disk, a busy file -- may pass, and is retried.
 */
function isDataError(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof RangeError) return true
  return /constraint failed|malformed JSON|bad JSON path|datatype mismatch|string or blob too big/i.test(
    String(error)
  )
}

export function makeTxWriteQueue(opts: TxWriteQueueOptions): TxWriteQueue {
  const { driver, changed, onError, warn, walletId } = opts
  const jobs: Job[] = []
  let running = false
  // An object, because `stop` flips it while `run` is awaiting:
  const state = { stopped: false }
  let retrying = false
  /** Set once something was given up because the file is damaged. */
  let damaged = false
  let resetCount = 0
  /** What has landed since each reset the caller has yet to settle. */
  const landedSince = new Set<EdgeTx[]>()
  let waiters: Array<{ jobs: Job[]; resolve: (stored: boolean) => void }> = []
  let wake: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Rows that could not go back yet, and when each tries again. */
  const owed = new Map<Job, ReturnType<typeof setTimeout>>()

  function makeJob(opts: Partial<Job>): Job {
    return {
      txs: [],
      resolve() {},
      dropped: false,
      landed: false,
      failures: 0,
      delayMs: txWriteQueueConfig.firstRetryMs,
      ...opts
    }
  }

  /** Puts batches that a reset took out back in line. */
  function requeue(index: number, removed: number, held: Job[]): void {
    const unwritten = held.filter(job => !job.landed)
    for (const job of unwritten) job.dropped = false
    // The one whose write was under way may not have left:
    const gone = unwritten.filter(job => !jobs.includes(job))
    jobs.splice(index, removed, ...gone)
  }

  /** Puts rows back next, without waiting for a write that keeps failing. */
  function startPutBack(job: Job): void {
    const retry = owed.get(job)
    if (retry != null) clearTimeout(retry)
    owed.delete(job)

    // The first job may be in the middle of its write:
    const isWriting = running && wake == null
    jobs.splice(isWriting ? 1 : 0, 0, job)
    if (timer != null) clearTimeout(timer)
    if (wake != null) wake()
    run().catch((error: unknown) => onError(error))
  }

  /** Returns how long to wait before trying a job again. */
  function nextDelay(job: Job): number {
    const { delayMs } = job
    job.delayMs = Math.min(delayMs * 2, txWriteQueueConfig.maxRetryMs)
    txWriteQueueConfig.onRetry?.(delayMs)
    return delayMs
  }

  /**
   * Fails the resets that wait on what has just failed. Their rows cannot be
   * set aside before it lands, so they fail like one that cannot clear.
   */
  function refuseClears(error: unknown): void {
    for (const job of [...jobs]) job.refuse?.(error)
  }

  /** Waits out a retry delay, or less if the queue is stopped meanwhile. */
  async function sleep(ms: number): Promise<void> {
    await new Promise<void>(resolve => {
      wake = resolve
      timer = setTimeout(resolve, ms)
    })
    wake = undefined
    timer = undefined
  }

  function wakeWaiters(stored: boolean): void {
    const woken = waiters
    waiters = []
    for (const waiter of woken) waiter.resolve(stored)
  }

  /** Wakes whoever was waiting only for jobs that have left the queue. */
  function wakeSettled(): void {
    const woken = waiters.filter(
      waiter => !waiter.jobs.some(job => jobs.includes(job))
    )
    waiters = waiters.filter(waiter => !woken.includes(waiter))
    for (const waiter of woken) waiter.resolve(!damaged)
  }

  /** Writes one batch, returning the transactions that landed. */
  async function write(txs: EdgeTx[]): Promise<EdgeTx[]> {
    try {
      txWriteQueueConfig.beforeSave?.()
      await saveTxs(driver, txs)
      return txs
    } catch (error: unknown) {
      if (!isDataError(error)) throw error
    }

    // One by one, to leave out only what the database refuses:
    const out: EdgeTx[] = []
    const refused = new Map<string, { error: unknown; txids: string[] }>()
    for (const tx of txs) {
      if (state.stopped) break
      try {
        await saveTxs(driver, [tx])
        out.push(tx)
      } catch (error: unknown) {
        if (!isDataError(error)) throw error
        const cause = String(error)
        const group = refused.get(cause) ?? { error, txids: [] }
        group.txids.push(tx.txid)
        refused.set(cause, group)
      }
    }
    if (state.stopped) return out
    for (const [cause, { error, txids }] of refused) {
      warn(
        `${walletId}: the database refused ${
          txids.length
        } transactions (${txids.join(', ')}): ${cause}`
      )
      onError(error)
    }
    return out
  }

  /**
   * Tries a job once. Returns the transactions that landed, or undefined if the
   * job has to be tried again.
   */
  async function attempt(job: Job): Promise<EdgeTx[] | undefined> {
    if (job.clear != null) {
      await job.clear()
      return []
    }
    if (job.putBack != null) {
      await job.putBack()
      return []
    }
    if (job.dropped) return []
    try {
      const written = await write(job.txs)
      job.landed = true
      if (job.failures > 0) {
        warn(
          `${walletId}: stored a transaction write after ${job.failures} failures`
        )
      }
      return written
    } catch (error: unknown) {
      // After a logout nobody is left to tell, and a reset that is waiting
      // for this write needs its turn, not a retry:
      if (state.stopped || job.dropped) return []
      if (isDamagedDatabaseError(error)) {
        job.landed = true
        // Once, since every later batch can meet the same damage:
        if (!damaged) {
          damaged = true
          onError(error)
          warn(
            `${walletId}: giving up transaction writes that meet a damaged database: ${String(
              error
            )}`
          )
        }
        wakeWaiters(false)
        return []
      }
      job.error = error
      // Once per batch. The same cause would say the same thing at every
      // retry, for as long as a disk stays full:
      if (job.failures++ === 0) {
        onError(error)
        warn(
          `${walletId}: retrying a transaction write until it is stored: ${String(
            error
          )}`
        )
      }
    }
  }

  async function run(): Promise<void> {
    if (running) return
    running = true
    while (jobs.length > 0 && !state.stopped) {
      const job = jobs[0]
      const written = await attempt(job)
      if (state.stopped) break
      if (written == null) {
        // A reset may have dropped it since it failed:
        if (job.dropped) continue
        retrying = true
        wakeWaiters(false)
        // Rows waiting to go back do not wait for a write that keeps failing:
        const next = jobs.findIndex(job => job.putBack != null)
        if (next > 0) {
          jobs.unshift(...jobs.splice(next, 1))
          continue
        }
        refuseClears(job.error)
        await sleep(nextDelay(job))
        continue
      }
      retrying = false
      jobs.shift()
      for (const landed of landedSince) landed.push(...written)
      if (written.length > 0) {
        changed(written.map(tx => ({ walletId: tx.walletId, txid: tx.txid })))
      }
      if (job.landed) job.resolve()
      wakeSettled()
    }
    running = false
    wakeWaiters(!state.stopped && !damaged)
  }

  return {
    get resetCount() {
      return resetCount
    },

    async push(txs) {
      if (state.stopped) return await new Promise<void>(() => {})
      return await new Promise<void>(resolve => {
        jobs.push(makeJob({ txs, resolve }))
        run().catch(onError)
      })
    },

    async settled() {
      if (state.stopped || retrying || damaged || owed.size > 0) return false
      if (jobs.length === 0) return true
      return await new Promise<boolean>(resolve => {
        waiters.push({ jobs: [...jobs], resolve })
      })
    },

    async reset(clear) {
      if (state.stopped) return noReset
      ++resetCount

      // An earlier reset still has its own clear to run, so only writes go.
      // The first job may be in the middle of its write, and the loop takes
      // that one off the list itself:
      const kept: Job[] = []
      const held: Job[] = []
      for (const job of jobs) {
        const isWrite = job.clear == null && job.putBack == null
        if (isWrite) {
          job.dropped = true
          held.push(job)
        }
        if (!isWrite || (running && job === jobs[0])) kept.push(job)
      }
      jobs.splice(0, jobs.length, ...kept)
      if (timer != null) clearTimeout(timer)
      if (wake != null) wake()

      const landed: EdgeTx[] = []
      await new Promise<void>((resolve, reject) => {
        const job = makeJob({
          async clear() {
            try {
              await clear()
            } catch (error: unknown) {
              // The rows are still there, so the writes behind them still
              // count. They go right after this task, which is first in line:
              if (!state.stopped) requeue(1, 0, held)
              reject(error)
              return
            }
            landedSince.add(landed)
            resolve()
          },
          cancel() {
            reject(new Error('The wallet has logged out'))
          },
          refuse(error) {
            requeue(jobs.indexOf(job), 1, held)
            reject(error)
          }
        })
        // Rows an earlier reset still has aside go back first. Later than this
        // reset's `clear`, they would return while the engine starts over:
        for (const putBack of [...owed.keys()]) startPutBack(putBack)
        jobs.push(job)
        run().catch(onError)
      })

      return {
        finish() {
          landedSince.delete(landed)
          if (state.stopped) return
          for (const job of held) job.resolve()
        },

        async undo(putBack) {
          if (state.stopped) return
          await new Promise<void>((resolve, reject) => {
            const requeueHeld = (): void => {
              landedSince.delete(landed)
              // Writes merge, so the older reports go in first, and then the
              // newer ones for the same transactions again:
              const txids = new Set(
                held
                  .filter(job => !job.landed)
                  .flatMap(job => job.txs.map(tx => tx.txid))
              )
              const txs = landed.filter(tx => txids.has(tx.txid))
              // Right after this task, which is first in line:
              if (txs.length > 0) jobs.splice(1, 0, makeJob({ txs }))
              requeue(1, 0, held)
            }
            const job = makeJob({
              async putBack() {
                let failure: { error: unknown } | undefined
                try {
                  await putBack()
                } catch (error: unknown) {
                  failure = { error }
                }
                if (state.stopped) return resolve()
                const isFirst = job.failures === 0
                if (isFirst) requeueHeld()
                if (failure == null) {
                  if (!isFirst) {
                    warn(
                      `${walletId}: put the transactions back after ${job.failures} failures`
                    )
                  }
                  return resolve()
                }

                const { error } = failure
                ++job.failures
                if (isFirst) {
                  warn(
                    `${walletId}: could not put the transactions back: ${String(
                      error
                    )}`
                  )
                  reject(error)
                }
                // The next login puts back what cannot land in this one:
                const isDamage = isDamagedDatabaseError(error)
                if (isDamage || isDataError(error)) {
                  if (isDamage) damaged = true
                  if (!isFirst) onError(error)
                  warn(
                    `${walletId}: leaving the transactions aside until the next login: ${String(
                      error
                    )}`
                  )
                  return
                }
                refuseClears(error)
                owed.set(
                  job,
                  setTimeout(() => startPutBack(job), nextDelay(job))
                )
                wakeWaiters(false)
              },
              // The next login puts the rows back:
              cancel: resolve
            })
            startPutBack(job)
          })
        }
      }
    },

    stop() {
      if (state.stopped) return
      state.stopped = true
      for (const retry of owed.values()) clearTimeout(retry)
      owed.clear()
      if (timer != null) clearTimeout(timer)
      if (wake != null) wake()
      wakeWaiters(false)
      const count = jobs.reduce((sum, job) => sum + job.txs.length, 0)
      if (count > 0) {
        warn(
          `${walletId}: logged out with ${count} transactions not yet written`
        )
      }
      for (const job of jobs) {
        if (job.cancel != null) job.cancel()
      }
      jobs.length = 0
    }
  }
}

/**
 * The live queues, per context and then per wallet.
 *
 * A wallet has two callback objects -- the engine's, and the one its API
 * uses for its own writes -- and both must feed one queue, or the same
 * transaction could land out of order. Per context first, because a test
 * process can have the same wallet logged in twice.
 */
const liveQueues = new WeakMap<object, Map<string, TxWriteQueue>>()

export function walletTxWriteQueue(
  io: object,
  walletId: string,
  make: () => TxWriteQueue
): TxWriteQueue {
  let queues = liveQueues.get(io)
  if (queues == null) {
    queues = new Map()
    liveQueues.set(io, queues)
  }
  let queue = queues.get(walletId)
  if (queue == null) {
    queue = make()
    queues.set(walletId, queue)
  }
  return queue
}

/** What a wallet has between its engine going away and the next one. */
const stoppedQueue: TxWriteQueue = {
  push: async () => await new Promise<void>(() => {}),
  settled: async () => false,
  reset: async () => noReset,
  resetCount: 0,
  stop() {}
}

/**
 * Stops a wallet's queue, when the wallet goes away.
 *
 * A stopped queue stays in its place. The engine can keep reporting until it
 * has finished shutting down, and a report that found nothing here would open
 * a new queue on a database that is closing.
 */
export function stopWalletTxWriteQueue(io: object, walletId: string): void {
  const queues = liveQueues.get(io) ?? new Map<string, TxWriteQueue>()
  liveQueues.set(io, queues)
  queues.get(walletId)?.stop()
  queues.set(walletId, stoppedQueue)
}

/** Lets a wallet have a queue again, when it comes back. */
export function reviveWalletTxWriteQueue(io: object, walletId: string): void {
  const queues = liveQueues.get(io)
  if (queues?.get(walletId) === stoppedQueue) queues.delete(walletId)
}
