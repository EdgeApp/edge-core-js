import { expect } from 'chai'
import { describe, it } from 'mocha'
import { bridgifyObject, onMethod } from 'yaob'

import { streamTransactions } from '../../src/client-side'
import { EdgeTransaction } from '../../src/index'

describe('streamTransactions', function () {
  it('closes a stream that was given up while it opened', async function () {
    let reads = 0
    let closed = 0
    const stream = bridgifyObject({
      on: onMethod,
      async next() {
        ++reads
        const value: EdgeTransaction[] = []
        return { done: false, value }
      }
    })
    stream.on('close', () => ++closed)
    let finishOpen: () => void = () => {}
    const opened = new Promise<void>(resolve => {
      finishOpen = resolve
    })
    const core = {
      async $internalStreamTransactions() {
        await opened
        return stream
      }
    }

    const iterator = streamTransactions.call(core, { tokenId: null })
    const done = { done: true, value: undefined }
    const pending = iterator.next()
    expect(await iterator.return?.()).deep.equals(done)
    finishOpen()

    // Nothing is read for a list nobody shows:
    expect(await pending).deep.equals(done)
    expect(reads).equals(0)
    expect(closed).equals(1)
    expect(await iterator.next()).deep.equals(done)
  })
})
