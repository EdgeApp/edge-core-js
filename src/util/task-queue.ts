import { timeout } from './promise'

/**
 * Runs a task once the earlier ones with the same owner and key have ended,
 * whatever their result.
 */
export type TaskQueue = <T>(
  owner: object,
  key: string,
  task: () => Promise<T>
) => Promise<T>

/**
 * Creates a queue that runs the tasks for each key one after another.
 * Keys only need to be unique within their owner, such as a context's `io`.
 * @param maxWaitMs The longest a task waits for the one before it,
 * so one that never ends cannot hold up the rest for good.
 */
export function makeTaskQueue(maxWaitMs: number = 5 * 60 * 1000): TaskQueue {
  // The last task for each key:
  const owners = new WeakMap<object, Map<string, Promise<unknown>>>()

  return async function runTask(owner, key, task) {
    const tasks = owners.get(owner) ?? new Map<string, Promise<unknown>>()
    owners.set(owner, tasks)

    const last = tasks.get(key)
    const out =
      last == null
        ? task()
        : timeout(last, maxWaitMs)
            .catch(() => undefined)
            .then(task)
    tasks.set(key, out)
    try {
      return await out
    } finally {
      if (tasks.get(key) === out) tasks.delete(key)
    }
  }
}
