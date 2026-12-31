import { asObject, asString } from 'cleaners'
import { makeReactNativeDisklet } from 'disklet'
import * as React from 'react'
import { NativeModules } from 'react-native'
import { base64 } from 'rfc4648'
import { bridgifyObject } from 'yaob'

import { defaultOnLog, LogBackend } from './core/log/log'
import {
  makeLoginAuthorization,
  makeLoginRequestText,
  parseReply
} from './core/login/login-fetch'
import { damageDatabases } from './io/react-native/damage-databases'
import { EdgeCoreBridge } from './io/react-native/react-native-webview'
import {
  EdgeContextProps,
  EdgeDatabaseDamage,
  EdgeDatabaseDamageResult,
  EdgeFakeWorldProps
} from './types/exports'
import { asMessagesPayload } from './types/server-cleaners'
import {
  EdgeApiSigner,
  EdgeFetchOptions,
  EdgeLoginMessage,
  EdgeNativeIo,
  NetworkError
} from './types/types'
import { timeout } from './util/promise'

export { makeFakeIo } from './core/fake/fake-io'
export * from './types/types'

const { EdgeCoreModule } = NativeModules

/**
 * Constants exported from native:
 * - bundleBaseUri: iOS "edgebundle://edge.bundle", Android "https://edge.bundle"
 * - rootBaseUri: iOS "file:///path/to/Edge.app/", Android "file:///android_asset/"
 */
const { bundleBaseUri, rootBaseUri } = EdgeCoreModule.getConstants()

function defaultOnError(error: unknown): void {
  console.error(error)
}

export function MakeEdgeContext(props: EdgeContextProps): JSX.Element {
  const {
    allowDebugging,
    crashReporter,
    debug,
    nativeIo,
    pluginUris = [],
    onError = defaultOnError,
    onLoad,
    onLog = defaultOnLog,

    // Inner context options:
    airbitzSupport = false,
    apiKey,
    apiSecret,
    apiSigner,
    appId = '',
    appVersion,
    authServer,
    changeServer,
    deviceDescription,
    hideKeys,
    infoServer,
    loginServer,
    logSettings,
    osType,
    osVersion,
    plugins,
    ratesServer,
    skipBlockHeight,
    syncServer,
    temporaryDatabase
  } = props
  if (onLoad == null) {
    throw new TypeError('No onLoad passed to MakeEdgeContext')
  }

  return (
    <EdgeCoreBridge
      allowDebugging={allowDebugging}
      debug={debug}
      onError={onError}
      onLoad={async root => {
        const context = await root.makeEdgeContext(
          bridgifyNativeIo(nativeIo),
          bridgifyLogBackend({ crashReporter, onLog }),
          pluginUris.map(normalizePluginUri),
          {
            airbitzSupport,
            apiKey,
            apiSecret,
            appId,
            appVersion,
            authServer,
            changeServer,
            deviceDescription,
            hideKeys,
            infoServer,
            loginServer,
            logSettings,
            osType,
            osVersion,
            plugins,
            ratesServer,
            skipBlockHeight,
            syncServer,
            temporaryDatabase
          },
          apiSigner == null ? undefined : bridgifyObject(apiSigner)
        )
        await onLoad(context)
      }}
    />
  )
}

export function MakeFakeEdgeWorld(props: EdgeFakeWorldProps): JSX.Element {
  const {
    allowDebugging,
    crashReporter,
    debug,
    nativeIo,
    pluginUris = [],

    onError = defaultOnError,
    onLoad,
    onLog = defaultOnLog
  } = props
  if (onLoad == null) {
    throw new TypeError('No onLoad passed to MakeFakeEdgeWorld')
  }

  return (
    <EdgeCoreBridge
      allowDebugging={allowDebugging}
      debug={debug}
      onError={onError}
      onLoad={async root => {
        const fakeWorld = await root.makeFakeEdgeWorld(
          bridgifyNativeIo(nativeIo),
          bridgifyLogBackend({ crashReporter, onLog }),
          pluginUris.map(normalizePluginUri),
          props.users
        )
        await onLoad(fakeWorld)
      }}
    />
  )
}

function bridgifyNativeIo(nativeIo: EdgeNativeIo = {}): EdgeNativeIo {
  const out: EdgeNativeIo = {}
  for (const key of Object.keys(nativeIo)) {
    out[key] = bridgifyObject(nativeIo[key])
  }
  return out
}

function bridgifyLogBackend(backend: LogBackend): LogBackend {
  if (backend.crashReporter != null) bridgifyObject(backend.crashReporter)
  return bridgifyObject(backend)
}

/** Just the parts of LoginStash that `fetchLoginMessages` needs. */
const asUsernameStash = asObject({
  loginId: asString,
  username: asString
})

/**
 * Fetches any login-related messages for all the users on this device.
 */
export async function fetchLoginMessages(
  apiKey: string,
  apiSecret?: Uint8Array,
  apiSigner?: EdgeApiSigner
): Promise<EdgeLoginMessage[]> {
  const disklet = makeReactNativeDisklet()

  // Load the login stashes from disk:
  const loginMap: { [loginId: string]: string } = {} // loginId -> username
  const listing = await disklet.list('logins')
  const files: string[] = await Promise.all(
    Object.keys(listing)
      .filter(path => listing[path] === 'file')
      .map(path => disklet.getText(path).catch(() => '{}'))
  )
  for (const text of files) {
    try {
      const { username, loginId } = asUsernameStash(JSON.parse(text))
      loginMap[loginId] = username
    } catch (error: unknown) {}
  }

  const bodyText = JSON.stringify({ loginIds: Object.keys(loginMap) })

  // Authorization:
  const requestText = makeLoginRequestText('POST', '/v2/messages', bodyText)
  const authorization = await makeLoginAuthorization({
    apiSigner,
    apiKey,
    apiSecret,
    requestText
  })

  const uri = 'https://login.edge.app/api/v2/messages'
  const opts: EdgeFetchOptions = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
      authorization
    },
    body: bodyText
  }

  return await timeout(
    window.fetch(uri, opts),
    30000,
    new NetworkError('Could not reach the auth server: timeout')
  ).then(response => {
    if (!response.ok) {
      throw new Error(`${uri} return status code ${response.status}`)
    }

    return response.json().then(json => {
      const clean = asMessagesPayload(parseReply(json))
      const out: EdgeLoginMessage[] = []
      for (const message of clean) {
        const { loginId, ...rest } = message
        const id = base64.stringify(loginId)
        const username = loginMap[id]
        if (username == null) continue
        out.push({ ...rest, loginId: id, username })
      }
      return out
    })
  })
}

/**
 * Damages the account databases on this device, for tests.
 * Rejects unless the app was built with the native `EDGE_CORE_TESTING` flag.
 */
export async function damageAccountDatabases(
  mode: EdgeDatabaseDamage
): Promise<EdgeDatabaseDamageResult> {
  return await damageDatabases(EdgeCoreModule, mode)
}

/**
 * Convert a legacy plugin URI to an absolute URL that can be loaded by the WebView.
 *
 * Handles `file://` URIs by replacing the rootBaseUri prefix with bundleBaseUri:
 * - `file:///android_asset/folder/file.js` → `{bundleBaseUri}/folder/file.js`
 * - `file:///path/to/Edge.app/name.bundle/file.js` → `{bundleBaseUri}/name.bundle/file.js`
 * - `edge-core/plugin-bundle.js` → `{bundleBaseUri}/edge-core/plugin-bundle.js`
 *
 * Full URLs are returned unchanged (http, https, edgebundle).
 */
function normalizePluginUri(uri: string): string {
  // Handle file:// URIs that start with our root base URI
  if (uri.startsWith(rootBaseUri)) {
    const relativePath = uri.slice(rootBaseUri.length)
    return `${bundleBaseUri}/${relativePath}`
  }

  // Handle relative paths (no schema) like "edge-core/plugin-bundle.js"
  if (!uri.includes('://') && uri.match(/^[^/]+\/[^/]+\.(js)$/) != null) {
    // Relative paths are return as absolute paths
    return `${bundleBaseUri}/${uri}`
  }

  // Full URLs and anything else pass through unchanged
  return uri
}
