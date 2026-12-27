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
 * Describes an inner HTML page that went away.
 */
export interface PageReloadInfo {
  /** True if the page was still loading. */
  loading: boolean

  /** How many calls the page never answered, by method name. */
  pendingCalls: { [methodName: string]: number }
}

export interface YaobCallbackOptions<Root> {
  /** A message prefix. Enables debugging if present. */
  debug?: string

  /**
   * Called if `onRoot` rejects, or once if several pages in a row die while
   * loading. If a page dies while loading, its own `onRoot` rejection goes to
   * `onStaleError` instead, since the next page gets a fresh `onRoot` call.
   */
  onError: (error: unknown) => void

  /** Called when a new page replaces an old one, for logging. */
  onReload: (info: PageReloadInfo) => void

  /**
   * Called when the inner HTML sends a root object.
   * May be called multiple times if the inner HTML reloads.
   * Call `onReady` once the page has done its part, so that a page dying
   * during any later host work does not count as an interrupted load.
   */
  onRoot: (root: Root, onReady: () => void) => Promise<void>

  /**
   * Called if `onRoot` rejects for a page that was replaced while loading,
   * for logging. Skips the error that the replacement itself causes.
   */
  onStaleError: (error: unknown) => void
}

/**
 * One run of the inner HTML, from its first message until it restarts.
 */
interface PageSession {
  bridge: Bridge

  /** What we told the pending calls when the page went away. */
  closeError?: Error

  /** True until `onRoot` calls `onReady` or settles. */
  loading: boolean
}

/**
 * How many pages in a row can die while loading before we report an error.
 * The WebView reloads a dead page on its own, so one that always dies
 * would otherwise keep the app on its splash screen forever.
 */
const MAX_INTERRUPTED_LOADS = 3

/**
 * Sets up a YAOB bridge for use with a React Native WebView.
 * The returned callbacks should be passed to the `onMessage` and `ref`
 * properties of the WebView. Handles WebView reloads and related
 * race conditions.
 */
export function makeYaobCallbacks<Root>(
  opts: YaobCallbackOptions<Root>
): YaobCallbacks {
  const { debug, onError, onReload, onRoot, onStaleError } = opts
  let session: PageSession | undefined
  let interruptedLoads = 0
  let gatedRoot: Root | undefined
  let webview: EdgeCoreWebViewRef | null = null

  // Stop counting dead pages, unless a newer page has taken over:
  function finishLoad(finished: PageSession): void {
    if (session !== finished) return
    finished.loading = false
    interruptedLoads = 0
  }

  // Gate the root object on the WebView being ready:
  function tryReleasingRoot(): void {
    if (gatedRoot == null || webview == null || session == null) return
    const root = gatedRoot
    const rootSession = session
    gatedRoot = undefined

    const handleReady = (): void => finishLoad(rootSession)
    onRoot(root, handleReady).then(handleReady, (error: unknown) => {
      // The replacement page gets its own `onRoot` call:
      const { closeError, loading } = rootSession
      if (closeError != null && isCloseError(error, closeError)) return
      if (session !== rootSession && loading) {
        callHost(onStaleError, error)
        return
      }
      finishLoad(rootSession)
      onError(error)
    })
  }

  // Feed incoming messages into the YAOB bridge (if any):
  function handleMessage(event: EdgeCoreMessageEvent): void {
    const message = JSON.parse(event.nativeEvent.message)
    if (debug != null) console.info(`${debug} →`, message)

    // This is a terrible hack. We are using our inside knowledge
    // of YAOB's message format to determine when the client has restarted.
    let restart: { error: Error; info: PageReloadInfo } | undefined
    if (
      session != null &&
      message.events != null &&
      message.events.find((event: any) => event.localId === 0) != null
    ) {
      restart = {
        error: new Error('edge-core: The WebView has been unmounted.'),
        info: {
          loading: session.loading,
          pendingCalls: countPendingCalls(session.bridge)
        }
      }
      if (session.loading) ++interruptedLoads
      session.closeError = restart.error
      session.bridge.close(restart.error)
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
    if (restart == null) return
    callHost(onReload, restart.info)
    if (restart.info.loading && interruptedLoads === MAX_INTERRUPTED_LOADS) {
      callHost(
        onError,
        new Error(
          `edge-core: The WebView died ${MAX_INTERRUPTED_LOADS} times in a row while loading.`
        )
      )
    }
  }

  // Listen for the WebView component to mount:
  function setRef(element: EdgeCoreWebViewRef | null): void {
    webview = element
    tryReleasingRoot()
  }

  return { handleMessage, setRef }
}

/**
 * Calls a host function, so that a failure there cannot stop the bridge.
 */
function callHost<T>(callback: (arg: T) => void, arg: T): void {
  try {
    callback(arg)
  } catch (error: unknown) {
    console.error(error)
  }
}

/**
 * Returns true if an error comes from closing a bridge. Calls that were
 * waiting get the error we passed to `close`, but YAOB makes its own error
 * for calls that start later.
 */
function isCloseError(error: unknown, closeError: Error): boolean {
  if (error === closeError) return true
  return (
    error instanceof TypeError && error.message.includes(' of closed proxy')
  )
}

/**
 * Uses our inside knowledge of YAOB to find the calls awaiting a reply.
 */
export function countPendingCalls(
  bridge: Bridge
): PageReloadInfo['pendingCalls'] {
  // This is only for logging, so a YAOB change must not break the reload:
  const calls: { [callId: string]: { name: string } } =
    // @ts-expect-error
    bridge._state.pendingCalls ?? {}

  const out: PageReloadInfo['pendingCalls'] = {}
  for (const { name } of Object.values(calls)) {
    out[name] = (out[name] ?? 0) + 1
  }
  return out
}
