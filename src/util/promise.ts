/**
 * Waits for the first successful promise.
 * If no promise succeeds, returns the last failure.
 */
export function anyPromise<T>(promises: Array<Promise<T>>): Promise<T> {
  return new Promise((resolve, reject) => {
    let failed = 0
    for (const promise of promises) {
      promise.then(resolve, error => {
        if (++failed >= promises.length) reject(error)
      })
    }
  })
}

/**
 * If the promise doesn't resolve in the given time,
 * reject it with the provided error, or a generic error if none is provided.
 */
export function timeout<T>(
  promise: Promise<T>,
  ms: number,
  error: Error = new Error(`Timeout of ${ms}ms exceeded`)
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(error), ms)
    promise.then(
      ok => {
        clearTimeout(timer)
        resolve(ok)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * Waits for a collection of promises.
 * Returns all the promises that manage to resolve within the timeout.
 * If no promises mange to resolve within the timeout,
 * returns the first promise that resolves.
 * If all promises reject, rejects an array of errors.
 */
export function fuzzyTimeout<T>(
  promises: Array<Promise<T>>,
  timeoutMs: number
): Promise<{ results: T[]; errors: unknown[] }> {
  return new Promise((resolve, reject) => {
    let done = false
    const results: T[] = []
    const errors: unknown[] = []

    // Set up the timer:
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
      timer = undefined
      if (results.length > 0) {
        done = true
        resolve({ results, errors })
      }
    }, timeoutMs)

    function checkEnd(): void {
      const allDone = results.length + errors.length === promises.length
      if (allDone && timer != null) {
        clearTimeout(timer)
      }
      if (allDone || (timer == null && results.length > 0)) {
        done = true
        if (results.length > 0) resolve({ results, errors })
        else reject(errors)
      }
    }
    checkEnd() // Handle empty lists

    // Attach to the promises:
    for (const promise of promises) {
      promise.then(
        result => {
          if (done) return
          results.push(result)
          checkEnd()
        },
        failure => {
          if (done) return
          errors.push(failure)
          checkEnd()
        }
      )
    }
  })
}

/**
 * Runs `run` once every earlier run queued under the same key has
 * settled, whether it resolved or threw. Runs under different keys
 * go side by side. A key's entry is removed once its queue drains.
 */
export function runQueued<T>(
  queues: Map<string, Promise<unknown>>,
  key: string,
  run: () => Promise<T>
): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve()
  const out = prev.then(async () => await run())
  const tail = out.then(
    () => undefined,
    () => undefined
  )
  queues.set(key, tail)
  tail
    .then(() => {
      if (queues.get(key) === tail) queues.delete(key)
    })
    .catch(() => undefined)
  return out
}
