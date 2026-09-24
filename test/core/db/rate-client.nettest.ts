/**
 * Live contract test: the rate server's `/v3/rates` reply.
 *
 * Service: Edge's rates server, at the core's own default address.
 * Env vars: none.
 * Catalog: "Edge rates server: a currency spelled `iso:USD`".
 */
import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  EdgeRateRequest,
  fetchRates,
  rateRequestDate
} from '../../../src/core/db/rate-client'
import { makeNodeIo } from '../../../src/index'

const RATES_SERVER = 'https://rates2.edge.app'

const DAY = 24 * 60 * 60
const now = Math.floor(Date.now() / 1000)
const date = rateRequestDate(now - 60 * DAY, now)

const BITCOIN = { pluginId: 'bitcoin', tokenId: null, date }
const USDC = {
  pluginId: 'ethereum',
  tokenId: 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  date
}
const UNKNOWN = { pluginId: 'nosuchchain', tokenId: null, date }

describe('/v3/rates', function () {
  this.timeout(30000)

  const { fetch } = makeNodeIo('.')

  it('prices what the core asks for, and keeps the date', async function () {
    const errors: unknown[] = []
    const missing: EdgeRateRequest[] = []
    const rates = await fetchRates(fetch, {
      server: RATES_SERVER,
      targetFiat: 'iso:USD',
      requests: [BITCOIN, USDC, UNKNOWN],
      now,
      onError: error => errors.push(error),
      onMissing: request => missing.push(request)
    })

    expect(errors).deep.equals([])
    expect(missing).deep.equals([UNKNOWN])
    expect(rates.map(({ rate, ...row }) => row)).deep.equals([
      {
        pluginId: 'bitcoin',
        tokenId: null,
        fiatCode: 'iso:USD',
        bucket: date
      },
      {
        pluginId: 'ethereum',
        tokenId: USDC.tokenId,
        fiatCode: 'iso:USD',
        bucket: date
      }
    ])
    expect(rates[0].rate).is.above(1000)
    expect(rates[1].rate).is.within(0.9, 1.1)
  })
})
