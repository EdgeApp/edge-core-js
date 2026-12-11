import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  makeEndpointCorsStates,
  MAX_CORS_ENDPOINTS
} from '../../src/io/react-native/endpoint-cors-state'

describe('makeEndpointCorsStates', function () {
  it('remembers an endpoint whatever its query', function () {
    const getState = makeEndpointCorsStates()
    getState('https://example.com/quotes?amount=1').nativeSuccess = true
    expect(getState('https://example.com/quotes?amount=2')).deep.equals({
      windowSuccess: false,
      nativeSuccess: true
    })
    expect(getState('https://example.com/tokens').nativeSuccess).equals(false)
  })

  it('forgets the endpoint used longest ago', function () {
    const getState = makeEndpointCorsStates()
    getState('https://example.com/idle').nativeSuccess = true
    getState('https://example.com/busy').nativeSuccess = true
    for (let i = 0; i < MAX_CORS_ENDPOINTS; ++i) {
      getState(`https://example.com/tx/${i}`)
      getState('https://example.com/busy')
    }
    expect(getState('https://example.com/busy').nativeSuccess).equals(true)
    expect(getState('https://example.com/idle').nativeSuccess).equals(false)
  })

  it('remembers as many endpoints as the limit allows', function () {
    const fill = (others: number): boolean => {
      const getState = makeEndpointCorsStates()
      getState('https://example.com/first').nativeSuccess = true
      for (let i = 0; i < others; ++i) getState(`https://example.com/tx/${i}`)
      return getState('https://example.com/first').nativeSuccess
    }
    expect(fill(MAX_CORS_ENDPOINTS - 1)).equals(true)
    expect(fill(MAX_CORS_ENDPOINTS)).equals(false)
  })
})
