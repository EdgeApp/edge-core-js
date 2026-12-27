import { expect } from 'chai'
import { describe, it } from 'mocha'

import { makeNativeBridge } from '../../src/io/react-native/native-bridge'

describe('makeNativeBridge', function () {
  it('ignores replies meant for a page that died', async function () {
    const oldIds: number[] = []
    const oldPage = makeNativeBridge(id => oldIds.push(id))
    oldPage.call('diskletGetText', 'old').catch(() => 'Never settles')

    const newIds: number[] = []
    const newPage = makeNativeBridge(id => newIds.push(id))
    const reply = newPage.call('diskletGetText', 'new')

    // Native code sends both replies to the page that is running now:
    newPage.resolve(oldIds[0], 'old text')
    newPage.resolve(newIds[0], 'new text')
    expect(await reply).equals('new text')
  })
})
