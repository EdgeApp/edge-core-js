import { expect } from 'chai'
import { describe, it } from 'mocha'

import { wrapQuote } from '../../src/core/swap/swap-api'
import {
  EdgePluginMap,
  EdgeSwapApproveOptions,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest
} from '../../src/types/types'

const swapInfo = { pluginId: 'fake', displayName: 'Fake', isDex: false }
const swapPlugins = {
  fake: { swapInfo }
} as unknown as EdgePluginMap<EdgeSwapPlugin>

const makeQuote = (): EdgeSwapQuote =>
  ({
    pluginId: 'fake',
    swapInfo,
    fromNativeAmount: '1',
    toNativeAmount: '1',
    isEstimate: false,
    async approve() {
      throw new Error('not used')
    },
    async close() {}
  }) as unknown as EdgeSwapQuote

const request = {} as unknown as EdgeSwapRequest

describe('wrapQuote close', function () {
  it('releases the shared destination once every quote is closed', async function () {
    // The synthetic destination wallet is shared by every quote one
    // `fetchSwapQuotes` call returns, so it may only be released after the
    // last of them is closed.
    let released = 0
    const release = (): void => {
      released++
    }
    const wrapped = [makeQuote(), makeQuote()].map(quote =>
      wrapQuote(swapPlugins, request, quote, release)
    )

    await wrapped[0].close()
    expect(released).equals(1)
    await wrapped[1].close()
    expect(released).equals(2)
  })

  it('releases once per quote, however many times it is closed', async function () {
    // The release is reference-counted, so a caller that closes the same quote
    // twice must not decrement twice and free the shared wallet early.
    let released = 0
    const wrapped = wrapQuote(swapPlugins, request, makeQuote(), () => {
      released++
    })

    await wrapped.close()
    await wrapped.close()
    expect(released).equals(1)
  })

  it('releases even when the plugin close throws', async function () {
    let released = 0
    const quote: EdgeSwapQuote = {
      ...makeQuote(),
      async close() {
        throw new Error('close failed')
      }
    }
    const wrapped = wrapQuote(swapPlugins, request, quote, () => {
      released++
    })

    const error = await wrapped.close().then(
      () => undefined,
      (error: unknown) => error
    )
    expect(error).instanceOf(Error)
    expect(released).equals(1)
  })
})

describe('wrapQuote approve', function () {
  it('passes an expired-quote error through without resubmitting (#781120)', async function () {
    // The core has no expiry check of its own. Checking `expirationDate` and
    // fetching a new quote are the app's job, so the core must approve only
    // once and hand back the plugin's error untouched.
    const expirationDate = new Date('2022-01-21T04:35:22.033Z')
    const expiredError = new Error('Quote expired')
    const approveCalls: Array<EdgeSwapApproveOptions | undefined> = []
    const quote: EdgeSwapQuote = {
      ...makeQuote(),
      expirationDate,
      async approve(opts) {
        approveCalls.push(opts)
        throw expiredError
      }
    }
    const wrapped = wrapQuote(swapPlugins, request, quote)
    expect(wrapped.expirationDate).equals(expirationDate)

    const opts: EdgeSwapApproveOptions = { metadata: { name: 'Fake swap' } }
    const error = await wrapped.approve(opts).then(
      () => undefined,
      (error: unknown) => error
    )
    expect(error).equals(expiredError)
    expect(approveCalls).deep.equals([opts])
  })
})
