/** What the CORS bouncer has learned about one endpoint. */
export interface EndpointCorsState {
  /** The `window.fetch` worked. */
  windowSuccess: boolean

  /** The native fetch worked. */
  nativeSuccess: boolean
}

/**
 * Endpoints include their path, and some paths name an address or a
 * transaction, so the list is bounded. Forgetting one costs its next request
 * another `window.fetch` attempt.
 */
export const MAX_CORS_ENDPOINTS = 1000

/**
 * Remembers the CORS state of each URI endpoint, dropping the oldest ones.
 */
export function makeEndpointCorsStates(): (uri: string) => EndpointCorsState {
  const states = new Map<string, EndpointCorsState>()

  return uri => {
    const { protocol, host, pathname } = new URL(uri)
    const endpoint = `${protocol}//${host}${pathname}`
    const state = states.get(endpoint) ?? {
      windowSuccess: false,
      nativeSuccess: false
    }

    // A `Map` iterates in insertion order, so an endpoint in use moves to the
    // back of the line:
    states.delete(endpoint)
    states.set(endpoint, state)
    if (states.size > MAX_CORS_ENDPOINTS) {
      const [oldest] = states.keys()
      states.delete(oldest)
    }
    return state
  }
}
