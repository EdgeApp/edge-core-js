import { base64 } from 'rfc4648'
import { makeFetchResponse } from 'serverlet'

import { EdgeFetchResponse } from '../../types/types'
import { asNativeFetchResponse } from './native-bridge'

/**
 * Turns a reply from the native side into a fetch-style response.
 *
 * The native side sends a body as base64 when its bytes are not valid UTF-8.
 * Reading that as text replaces the bad bytes, as `window.fetch` does, so an
 * error page in another encoding still reaches the caller with its status.
 */
export function makeNativeFetchResponse(raw: unknown): EdgeFetchResponse {
  const { status, headers, body, bodyIsBase64 } = asNativeFetchResponse(raw)

  // The native side keeps the server's spelling of a header name, such as
  // `Retry-After`. Like `window.fetch`, this lists names in lower case and
  // finds them in any case:
  const lowerHeaders: { [name: string]: string } = {}
  for (const name of Object.keys(headers)) {
    lowerHeaders[name.toLowerCase()] = headers[name]
  }
  const out = makeFetchResponse({ status, headers: lowerHeaders, body })
  const { get, has } = out.headers
  out.headers.get = name => get(name.toLowerCase())
  out.headers.has = name => has(name.toLowerCase())

  // `serverlet` can return a buffer longer than the body. These two give
  // exactly the body's bytes:
  out.arrayBuffer = async () => {
    const bytes = bodyIsBase64
      ? base64.parse(body)
      : new TextEncoder().encode(body)
    return bytes.buffer
  }

  // The response's own `json` method calls this one. Both branches drop a
  // leading byte order mark, as `window.fetch` does:
  out.text = async () =>
    bodyIsBase64
      ? new TextDecoder().decode(base64.parse(body))
      : body.replace(/^\ufeff/, '')
  return out
}
