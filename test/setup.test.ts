import { after, afterEach, before } from 'mocha'

import {
  addEdgeCorePlugins,
  closeEdge,
  lockEdgeCorePlugins
} from '../src/index'
import { allPlugins } from './fake/fake-plugins'

afterEach(function () {
  closeEdge()
})

/**
 * Every context asks the info server with the global `fetch`, which a fake
 * world does not replace, so the tests would depend on the real server. Its
 * failures would also reach `context.on('error')` in the middle of a test.
 */
const { fetch } = globalThis
before(function () {
  globalThis.fetch = async (uri, opts) =>
    /^https:\/\/info[^/]*\.edge\.app\//.test(String(uri))
      ? new Response('', { status: 404 })
      : await fetch(uri, opts)
})
after(function () {
  globalThis.fetch = fetch
})

addEdgeCorePlugins(allPlugins)
lockEdgeCorePlugins()
