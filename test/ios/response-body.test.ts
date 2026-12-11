import { expect } from 'chai'
import { describe, it } from 'mocha'

import { encodeBodies, hasSwift } from './run-swift'

describe('ResponseBody', function () {
  this.timeout(60000)

  it('states a body for every reply, even one without any', async function () {
    if (!hasSwift()) this.skip()

    expect(await encodeBodies()).deep.equals([
      'false ',
      'false ',
      'false Café',
      'true Q2Fm6Q=='
    ])
  })
})
