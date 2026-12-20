import { expect } from 'chai'
import { describe, it } from 'mocha'
import { runInNewContext } from 'vm'
import { Bridge, bridgifyObject } from 'yaob'

import {
  EdgeCoreWebViewRef,
  YAOB_THROTTLE_MS
} from '../../src/io/react-native/react-native-types'
import type * as YaobCallbacks from '../../src/io/react-native/yaob-callbacks'
import { snooze } from '../../src/util/snooze'
import { requireWithFakes } from '../fake/fake-modules'

/**
 * The API a page sends over as its root object.
 */
interface FakeApi {
  load: () => Promise<string>
}

/**
 * Stands in for the HTML page inside the WebView.
 */
interface FakePage {
  bridge: Bridge
  finishLoad: () => void
  failLoad: (error: Error) => void

  /** Resolves once the host has called `load`. */
  loadStarted: Promise<void>
}

/**
 * Stands in for the native WebView component.
 */
interface FakeWebView {
  page?: FakePage
}

/**
 * The React Native side of the bridge, along with everything it reported.
 */
interface FakeHost {
  errors: string[]
  loaded: string[]

  /** Connects the WebView component to the bridge. */
  mount: () => void

  /** Starts a page that sends its root object, killing the previous page. */
  startPage: (name: string) => FakePage
}

/**
 * `yaob-callbacks.ts` imports `react-native`, which this repo does not install.
 * This stub runs the JavaScript meant for the WebView against the fake page.
 */
const fakeReactNative = {
  findNodeHandle: (webview: FakeWebView) => webview,
  UIManager: {
    dispatchViewManagerCommand(
      webview: FakeWebView,
      command: string,
      [js]: [string]
    ): void {
      const window = { reactBridge: webview.page?.bridge }
      runInNewContext(js, { window })
    }
  }
}

const { makeYaobCallbacks } = requireWithFakes<typeof YaobCallbacks>(
  require.resolve('../../src/io/react-native/yaob-callbacks'),
  {
    'react-native': fakeReactNative
  }
)

/**
 * Waits for promises that are ready to settle.
 */
async function flushPromises(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
}

/**
 * Waits for something to happen on the other side of the bridge.
 * Gives up before Mocha does, since Mocha would leave this loop running.
 */
async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1500
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting')
    await snooze(1)
  }
  await flushPromises()
}

/**
 * Sets up the bridge callbacks. Mounts the WebView by default.
 */
function makeFakeHost(
  opts: Partial<YaobCallbacks.YaobCallbackOptions<FakeApi>> & {
    mounted?: boolean
  } = {}
): FakeHost {
  const { mounted = true, ...overrides } = opts
  const webview: FakeWebView = {}
  const errors: string[] = []
  const loaded: string[] = []

  const callbacks = makeYaobCallbacks<FakeApi>({
    onError(error) {
      errors.push(String(error))
    },
    async onRoot(root) {
      loaded.push(await root.load())
    },
    ...overrides
  })

  const host: FakeHost = {
    errors,
    loaded,

    mount() {
      callbacks.setRef(webview as unknown as EdgeCoreWebViewRef)
    },

    startPage(name) {
      let finishLoad: () => void = () => {}
      let failLoad: (error: Error) => void = () => {}
      let startLoad: () => void = () => {}
      const loadStarted = new Promise<void>(resolve => {
        startLoad = resolve
      })
      const result = new Promise<string>((resolve, reject) => {
        finishLoad = () => resolve(name)
        failLoad = reject
      })
      const bridge = new Bridge({
        sendMessage(message) {
          // A dead page cannot send anything:
          if (webview.page?.bridge !== bridge) return
          callbacks.handleMessage({
            nativeEvent: { message: JSON.stringify(message) }
          })
        },
        throttleMs: YAOB_THROTTLE_MS
      })
      const page: FakePage = { bridge, failLoad, finishLoad, loadStarted }
      webview.page = page

      const api: FakeApi = {
        load: async () => {
          startLoad()
          return await result
        }
      }
      bridge.sendRoot(bridgifyObject(api))
      return page
    }
  }
  if (mounted) host.mount()
  return host
}

describe('makeYaobCallbacks', function () {
  it('loads once the page and the WebView are both ready', async function () {
    const host = makeFakeHost({ mounted: false })
    let started = false
    const page = host.startPage('first')
    const watcher = page.loadStarted.then(() => {
      started = true
    })
    await snooze(10)
    expect(started).equals(false)

    host.mount()
    await watcher
    page.finishLoad()
    await waitFor(() => host.loaded.length > 0)
    expect(host.loaded).deep.equals(['first'])
    expect(host.errors).deep.equals([])
  })

  it('reports a load failure', async function () {
    const host = makeFakeHost()
    const page = host.startPage('first')
    await page.loadStarted
    page.failLoad(new Error('No disk space'))
    await waitFor(() => host.errors.length > 0)
    expect(host.errors).deep.equals(['Error: No disk space'])
    expect(host.loaded).deep.equals([])
  })

  it('reports a failure without an error object', async function () {
    const host = makeFakeHost({
      async onRoot() {
        // eslint-disable-next-line @typescript-eslint/no-throw-literal
        throw undefined
      }
    })
    host.startPage('first')
    await waitFor(() => host.errors.length > 0)
    expect(host.errors).deep.equals(['undefined'])
  })
})
