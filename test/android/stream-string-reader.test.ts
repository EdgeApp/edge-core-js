import { expect } from 'chai'
import * as http from 'http'
import { describe, it } from 'mocha'
import * as net from 'net'

import { hasJdk, readResponses } from './run-java'

/** The replies a local server gives, by path. */
const replies: { [path: string]: { status: number; body?: string } } = {
  '/ok': { status: 200, body: '{"quotes":[]}' },
  '/refused': { status: 400, body: '{"code":"VALIDATION_ERROR"}' },
  '/missing': { status: 404 },
  '/broken': { status: 500 },
  '/down': { status: 503, body: 'Service Unavailable' }
}

describe('StreamStringReader', function () {
  this.timeout(60000)

  it('reads the body of a reply whatever its status', async function () {
    if (!hasJdk()) this.skip()

    const server = http.createServer((request, response) => {
      const { status, body = '' } = replies[request.url ?? '']
      response.writeHead(status, { 'Content-Length': Buffer.byteLength(body) })
      response.end(body)
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    try {
      const { port } = server.address() as net.AddressInfo
      const lines = await readResponses(
        Object.keys(replies).map(uri => `http://127.0.0.1:${port}${uri}`)
      )
      expect(lines).deep.equals([
        '200 {"quotes":[]}',
        '400 {"code":"VALIDATION_ERROR"}',
        '404 ',
        '500 ',
        '503 Service Unavailable'
      ])
    } finally {
      server.close()
    }
  })
})
