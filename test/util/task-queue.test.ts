import { expect } from 'chai'
import { describe, it } from 'mocha'

import { snooze } from '../../src/util/snooze'
import { makeTaskQueue } from '../../src/util/task-queue'
import { expectRejection } from '../expect-rejection'

describe('makeTaskQueue', function () {
  const makeTask =
    (log: string[], name: string, ms: number) => async (): Promise<string> => {
      log.push(`start ${name}`)
      await snooze(ms)
      log.push(`end ${name}`)
      return name
    }

  it('runs the tasks for one key in order', async function () {
    const queue = makeTaskQueue()
    const owner = {}
    const log: string[] = []
    const out = await Promise.all([
      queue(owner, 'a', makeTask(log, '1', 20)),
      queue(owner, 'a', makeTask(log, '2', 1))
    ])
    expect(out).deep.equals(['1', '2'])
    expect(log).deep.equals(['start 1', 'end 1', 'start 2', 'end 2'])
  })

  it('does not hold up other keys or owners', async function () {
    const queue = makeTaskQueue()
    const owner = {}
    const log: string[] = []
    await Promise.all([
      queue(owner, 'a', makeTask(log, '1', 20)),
      queue(owner, 'b', makeTask(log, '2', 1)),
      queue({}, 'a', makeTask(log, '3', 1))
    ])
    expect(log.slice(0, 3)).deep.equals(['start 1', 'start 2', 'start 3'])
  })

  it('goes on after a task that fails or never ends', async function () {
    const queue = makeTaskQueue(20)
    const owner = {}
    const failed = queue(owner, 'a', async () => {
      throw new Error('broken')
    })
    const next = queue(owner, 'a', async () => 'next')
    await expectRejection(failed, 'Error: broken')
    expect(await next).equals('next')

    queue(owner, 'a', async () => await new Promise(() => {})).catch(() => {})
    expect(await queue(owner, 'a', async () => 'last')).equals('last')
  })
})
