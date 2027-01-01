import { expect } from 'chai'
import { describe, it } from 'mocha'
import { base64 } from 'rfc4648'

import { makeNativeFetchResponse } from '../../src/io/react-native/native-fetch-response'

describe('makeNativeFetchResponse', function () {
  it('reads a body that is not UTF-8 as text', async function () {
    // "Café" in latin-1, where 0xe9 on its own is not valid UTF-8:
    const bytes = Uint8Array.from([0x43, 0x61, 0x66, 0xe9])
    const response = makeNativeFetchResponse({
      status: 502,
      headers: { 'content-type': 'text/html' },
      body: base64.stringify(bytes),
      bodyIsBase64: true
    })
    expect(response.ok).equals(false)
    expect(response.status).equals(502)
    expect(response.headers.get('content-type')).equals('text/html')
    expect(await response.text()).equals('Caf\ufffd')
    const buffer = await response.arrayBuffer()
    expect(buffer).instanceOf(ArrayBuffer)
    expect(buffer.byteLength).equals(bytes.length)
    expect(new DataView(buffer).getUint8(3)).equals(0xe9)
  })

  it('finds a header in any case', function () {
    const { headers } = makeNativeFetchResponse({
      status: 429,
      headers: { 'Retry-After': '30', 'x-empty': '' },
      body: '',
      bodyIsBase64: false
    })
    expect(headers.get('retry-after')).equals('30')
    expect(headers.get('RETRY-AFTER')).equals('30')
    expect(headers.has('Retry-after')).equals(true)
    expect(headers.get('x-empty')).equals('')
    expect(headers.get('etag')).equals(null)
    expect(headers.has('etag')).equals(false)

    const listed: string[] = []
    headers.forEach((value, name) => {
      listed.push(`${name}: ${value}`)
    })
    expect(listed).deep.equals(['retry-after: 30', 'x-empty: '])
  })

  it('reads JSON with a bad byte in it', async function () {
    const response = makeNativeFetchResponse({
      status: 400,
      headers: {},
      body: base64.stringify(Buffer.from('{"message":"Caf\xe9"}', 'latin1')),
      bodyIsBase64: true
    })
    expect(await response.json()).deep.equals({ message: 'Caf\ufffd' })
  })

  it('passes a text body along', async function () {
    const response = makeNativeFetchResponse({
      status: 200,
      headers: {},
      body: '{"message":"Café"}',
      bodyIsBase64: false
    })
    expect(response.ok).equals(true)
    expect(await response.text()).equals('{"message":"Café"}')
    expect(await response.json()).deep.equals({ message: 'Café' })
  })

  it('gives a text body as exactly its own bytes', async function () {
    for (const body of ['', '{"a":1}', 'Café']) {
      const response = makeNativeFetchResponse({
        status: 200,
        headers: {},
        body,
        bodyIsBase64: false
      })
      const buffer = await response.arrayBuffer()
      expect(buffer).instanceOf(ArrayBuffer)
      expect(Buffer.from(buffer)).deep.equals(Buffer.from(body, 'utf8'))
    }
  })

  it('drops a byte order mark from text, but not from bytes', async function () {
    const text = '\ufeff{"a":1}'
    for (const bodyIsBase64 of [false, true]) {
      const response = makeNativeFetchResponse({
        status: 200,
        headers: {},
        body: bodyIsBase64 ? base64.stringify(Buffer.from(text)) : text,
        bodyIsBase64
      })
      expect(await response.text()).equals('{"a":1}')
      expect(await response.json()).deep.equals({ a: 1 })
      expect((await response.arrayBuffer()).byteLength).equals(10)
    }
  })

  it('names the field a native reply got wrong', function () {
    expect(() =>
      makeNativeFetchResponse({ status: 200, headers: {}, body: 'Q2Fm6Q==' })
    ).throws('bodyIsBase64')
  })
})
