import { expect } from 'chai'
import { describe, it } from 'mocha'

import { isFakeAccountInfrastructure } from '../../../src/core/fake/fake-world'

describe('isFakeAccountInfrastructure', function () {
  it('keeps login, info and sync hosts on the fake server', function () {
    for (const uri of [
      'https://login.edge.app/api/v2/login',
      'https://login2.edge.app/api',
      'https://info1.edgetest.app/v1/coreRollup',
      'https://sync-eu.edge.app/api/v2/store',
      'https://login.p07.edgetest.co/api/v2/login',
      'https://info.p07.edgetest.co/v1/coreRollup',
      'https://sync.edgetest.co/api/v2/store'
    ]) {
      expect(isFakeAccountInfrastructure(uri)).equals(true, uri)
    }
  })

  it('sends everything else to the network', function () {
    for (const uri of [
      'https://change.p07.edgetest.co',
      'https://rates.p07.edgetest.co/v2/exchangeRates',
      'https://login.example.com/api',
      'https://login.edgetest.co.example.com/api',
      'https://evil-login.edge.app/api',
      'not a url'
    ]) {
      expect(isFakeAccountInfrastructure(uri)).equals(false, uri)
    }
  })
})
