import '../../client-side'

import { findNodeHandle, UIManager } from 'react-native'
import { Bridge, onMethod } from 'yaob'

import { hideProperties } from '../hidden-properties'
import {
  EdgeCoreMessageEvent,
  EdgeCoreWebViewRef,
  YAOB_THROTTLE_MS
} from './react-native-types'

export interface YaobCallbacks {
  handleMessage: (event: EdgeCoreMessageEvent) => void
  setRef: (element: EdgeCoreWebViewRef | null) => void
}

/**
 * How many pages in a row can die while loading before we report an error.
 * The WebView reloads a dead page on its own, so one that always dies
 * would otherwise keep the app on its splash screen forever.
 */
const MAX_INTERRUPTED_LOADS = 3

/**
 * One run of the inner HTML, from its first message until it restarts.
 */
interface PageSession {
  bridge: Bridge

  /** True until the `onRoot` promise settles. */
  loading: boolean
}

export interface YaobCallbackOptions<Root> {
  /** A message prefix. Enables debugging if present. */
  debug?: string

  /**
   * Called if `onRoot` rejects, or if several pages in a row die while loading.
   * If a page dies while loading, its own `onRoot` rejection is not an error,
   * since the next page gets a fresh `onRoot` call.
   */
  onError: (error: unknown) => void

  /**
   * Called when the inner HTML sends a root object.
   * May be called multiple times if the inner HTML reloads.
   */
  onRoot: (root: Root) => Promise<void>
}

/**
 * Sets up a YAOB bridge for use with a React Native WebView.
 * The returned callbacks should be passed to the `onMessage` and `ref`
 * properties of the WebView. Handles WebView reloads and related
 * race conditions.
 */
export function makeYaobCallbacks<Root>(
  opts: YaobCallbackOptions<Root>
): YaobCallbacks {
  const { debug, onError, onRoot } = opts
  let session: PageSession | undefined
  let interruptedLoads = 0
  let gatedRoot: Root | undefined
  let webview: EdgeCoreWebViewRef | null = null

  // Gate the root object on the WebView being ready:
  function tryReleasingRoot(): void {
    if (gatedRoot == null || webview == null || session == null) return
    const root = gatedRoot
    const rootSession = session
    gatedRoot = undefined

    onRoot(root).then(
      () => {
        if (session !== rootSession) return
        rootSession.loading = false
        interruptedLoads = 0
      },
      (error: unknown) => {
        if (session !== rootSession) return
        rootSession.loading = false
        onError(error)
      }
    )
  }

  // Feed incoming messages into the YAOB bridge (if any):
  function handleMessage(event: EdgeCoreMessageEvent): void {
    const message = JSON.parse(event.nativeEvent.message)
    if (debug != null) console.info(`${debug} →`, message)

    // This is a terrible hack. We are using our inside knowledge
    // of YAOB's message format to determine when the client has restarted.
    let restartError: Error | undefined
    if (
      session != null &&
      message.events != null &&
      message.events.find((event: any) => event.localId === 0) != null
    ) {
      restartError = new Error('edge-core: The WebView has been unmounted.')
      if (session.loading) ++interruptedLoads
      session.bridge.close(restartError)
      session = undefined
    }

    // If we have no bridge, start one:
    if (session == null) {
      let firstMessage = true
      const bridge = new Bridge({
        hideProperties,
        sendMessage: message => {
          if (debug != null) console.info(`${debug} ←`, message)
          if (webview == null) return

          const messageJs = JSON.stringify(message)
            .replace(/\u2028/g, '\\u2028')
            .replace(/\u2029/g, '\\u2029')
          const js = `if (window.reactBridge != null) {${
            firstMessage
              ? 'window.reactBridge.inSync = true;'
              : 'window.reactBridge.inSync && '
          } window.reactBridge.handleMessage(${messageJs})}`
          firstMessage = false

          UIManager.dispatchViewManagerCommand(
            findNodeHandle(webview),
            'runJs',
            [js]
          )
        },
        throttleMs: YAOB_THROTTLE_MS
      })
      session = { bridge, loading: true }

      // Use our inside knowledge of YAOB to directly
      // subscribe to the root object appearing:
      // @ts-expect-error
      onMethod.call(bridge._state, 'root', root => {
        gatedRoot = root
        tryReleasingRoot()
      })
    }

    // Finally, pass the message to the bridge:
    session.bridge.handleMessage(message)

    // Only call the host once the new page is running:
    if (restartError != null && interruptedLoads >= MAX_INTERRUPTED_LOADS) {
      interruptedLoads = 0
      try {
        onError(restartError)
      } catch (error: unknown) {
        console.error(error)
      }
    }
  }

  // Listen for the WebView component to mount:
  function setRef(element: EdgeCoreWebViewRef | null): void {
    webview = element
    tryReleasingRoot()
  }

  return { handleMessage, setRef }
}
