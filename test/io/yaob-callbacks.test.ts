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

  /** Never returns. */
  hang: () => Promise<void>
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
  reloads: YaobCallbacks.PageReloadInfo[]
  staleErrors: string[]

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

const unmountedError = 'Error: edge-core: The WebView has been unmounted.'
const limitError =
  'Error: edge-core: The WebView died 3 times in a row while loading.'

const { countPendingCalls, makeYaobCallbacks } = requireWithFakes<
  typeof YaobCallbacks
>(require.resolve('../../src/io/react-native/yaob-callbacks'), {
  'react-native': fakeReactNative
})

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
  const reloads: YaobCallbacks.PageReloadInfo[] = []
  const staleErrors: string[] = []

  const callbacks = makeYaobCallbacks<FakeApi>({
    onError(error) {
      errors.push(String(error))
    },
    onReload(info) {
      reloads.push(info)
    },
    async onRoot(root) {
      loaded.push(await root.load())
    },
    onStaleError(error) {
      staleErrors.push(String(error))
    },
    ...overrides
  })

  const host: FakeHost = {
    errors,
    loaded,
    reloads,
    staleErrors,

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
        },
        hang: async () => {
          await new Promise(() => {})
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

  it('loads the new page if the old one dies while loading', async function () {
    const host = makeFakeHost()
    await host.startPage('first').loadStarted

    const page = host.startPage('second')
    await page.loadStarted
    await flushPromises()
    expect(host.errors).deep.equals([])

    page.finishLoad()
    await waitFor(() => host.loaded.length > 0)
    expect(host.loaded).deep.equals(['second'])
    expect(host.errors).deep.equals([])
    expect(host.staleErrors).deep.equals([])
    expect(host.reloads).deep.equals([
      { loading: true, pendingCalls: { load: 1 } }
    ])
  })

  it('describes a page that dies after loading', async function () {
    let api: FakeApi | undefined
    const host = makeFakeHost({
      async onRoot(root) {
        await root.load()
        api = root
      }
    })
    const page = host.startPage('first')
    await page.loadStarted
    page.finishLoad()
    await waitFor(() => api != null)

    // Leave two calls hanging:
    const calls = [api?.hang(), api?.hang()]
    const settled = Promise.allSettled(calls)
    await host.startPage('second').loadStarted
    expect(host.reloads).deep.equals([
      { loading: false, pendingCalls: { hang: 2 } }
    ])
    expect((await settled).map(result => result.status)).deep.equals([
      'rejected',
      'rejected'
    ])
    expect(host.errors).deep.equals([])
  })

  it('describes the last reload before reporting an error', async function () {
    const order: string[] = []
    const host = makeFakeHost({
      onError: () => order.push('error'),
      onReload: () => order.push('reload')
    })
    for (const name of ['first', 'second', 'third', 'fourth']) {
      await host.startPage(name).loadStarted
    }
    expect(order).deep.equals(['reload', 'reload', 'reload', 'error'])
  })

  it('reports an error once if three pages in a row die', async function () {
    const host = makeFakeHost()
    await host.startPage('first').loadStarted
    await host.startPage('second').loadStarted
    await host.startPage('third').loadStarted
    await flushPromises()
    expect(host.errors).deep.equals([])

    await host.startPage('fourth').loadStarted
    await flushPromises()
    expect(host.errors).deep.equals([limitError])

    // Later pages stay quiet, even if they die too:
    for (const name of ['fifth', 'sixth', 'seventh', 'eighth']) {
      await host.startPage(name).loadStarted
    }
    await flushPromises()
    expect(host.errors).deep.equals([limitError])
  })

  it('reports dying pages even if onRoot never settles', async function () {
    const loadErrors: string[] = []
    const host = makeFakeHost({
      async onRoot(root) {
        root.load().catch((error: unknown) => {
          loadErrors.push(String(error))
        })
        await new Promise(() => {})
      }
    })
    for (const name of ['first', 'second', 'third', 'fourth']) {
      expect(host.errors).deep.equals([])
      await host.startPage(name).loadStarted
    }
    expect(host.errors).deep.equals([limitError])
    expect(loadErrors).deep.equals([
      unmountedError,
      unmountedError,
      unmountedError
    ])
  })

  it('forgets dead pages once a load finishes', async function () {
    const host = makeFakeHost()
    for (const name of ['a', 'b']) {
      await host.startPage(name).loadStarted
      await host.startPage(name).loadStarted
      const page = host.startPage(name)
      await page.loadStarted
      page.finishLoad()
      await waitFor(() => host.loaded.includes(name))
    }
    expect(host.loaded).deep.equals(['a', 'b'])
    expect(host.errors).deep.equals([])
  })

  it('forgets dead pages once a load fails', async function () {
    const host = makeFakeHost()
    await host.startPage('first').loadStarted
    await host.startPage('second').loadStarted
    const page = host.startPage('third')
    await page.loadStarted
    page.failLoad(new Error('No disk space'))
    await waitFor(() => host.errors.length > 0)

    // Only one more page dies while loading:
    await host.startPage('fourth').loadStarted
    await host.startPage('fifth').loadStarted
    await flushPromises()
    expect(host.errors).deep.equals(['Error: No disk space'])
  })

  it('does not let a replaced page reset the count', async function () {
    const finishers: Array<() => void> = []
    const host = makeFakeHost({
      async onRoot(root, onReady) {
        root.load().catch(() => 'The page died, as expected')
        await new Promise<void>(resolve => finishers.push(resolve))
        onReady()
      }
    })
    await host.startPage('first').loadStarted
    await host.startPage('second').loadStarted
    await host.startPage('third').loadStarted
    finishers[0]()
    await flushPromises()

    await host.startPage('fourth').loadStarted
    expect(host.errors).deep.equals([limitError])
  })

  it('does not count a page that dies after its load failed', async function () {
    const host = makeFakeHost()
    const failure = 'Error: No disk space'
    for (let i = 1; i <= 4; ++i) {
      const page = host.startPage('page')
      await page.loadStarted
      page.failLoad(new Error('No disk space'))
      await waitFor(() => host.errors.length === i)
    }
    expect(host.errors).deep.equals([failure, failure, failure, failure])
  })

  it('does not count a page that dies once it is ready', async function () {
    let ready = 0
    const host = makeFakeHost({
      async onRoot(root, onReady) {
        await root.load()
        onReady()
        ++ready
        await new Promise(() => {}) // The host is still busy
      }
    })
    for (let i = 1; i <= 4; ++i) {
      const page = host.startPage('page')
      await page.loadStarted
      page.finishLoad()
      await waitFor(() => ready === i)
    }
    expect(host.errors).deep.equals([])
    expect(host.reloads.map(info => info.loading)).deep.equals([
      false,
      false,
      false
    ])
  })

  it('logs a failure that has nothing to do with the reload', async function () {
    let failHost: (error: Error) => void = () => {}
    const host = makeFakeHost({
      async onRoot(root) {
        root.load().catch(() => 'The page died, as expected')
        await new Promise((resolve, reject) => {
          failHost = reject
        })
      }
    })
    await host.startPage('first').loadStarted
    const failFirst = failHost
    await host.startPage('second').loadStarted
    failFirst(new Error('Bad setup'))
    await flushPromises()
    expect(host.staleErrors).deep.equals(['Error: Bad setup'])
    expect(host.errors).deep.equals([])
  })

  it('reports a host failure after the page was ready', async function () {
    let failHost: (error: Error) => void = () => {}
    const host = makeFakeHost({
      async onRoot(root, onReady) {
        onReady()
        root.load().catch(() => 'The page died, as expected')
        await new Promise((resolve, reject) => {
          failHost = reject
        })
      }
    })
    await host.startPage('first').loadStarted
    const failFirst = failHost
    await host.startPage('second').loadStarted
    failFirst(new Error('Bad host'))
    await flushPromises()
    expect(host.errors).deep.equals(['Error: Bad host'])
    expect(host.staleErrors).deep.equals([])
  })

  it('ignores calls to a dead page once it was ready', async function () {
    const calls: Array<Promise<unknown>> = []
    let continueHost: () => void = () => {}
    const host = makeFakeHost({
      async onRoot(root, onReady) {
        const isFirst = calls.length === 0
        onReady()
        const call = root.load()
        calls.push(call)
        if (isFirst) {
          await new Promise<void>(resolve => {
            continueHost = resolve
          })
          call.catch(() => 'The page died, as expected')
          await root.hang() // This starts after the page died
        }
        await call
      }
    })
    await host.startPage('first').loadStarted
    calls[0].catch(() => 'The page died, as expected')
    await host.startPage('second').loadStarted
    continueHost()

    // This page dies during a call:
    await host.startPage('third').loadStarted
    await flushPromises()
    expect(calls.length).equals(3)
    expect(host.errors).deep.equals([])
    expect(host.staleErrors).deep.equals([])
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

  it('counts no pending calls if YAOB changes its internals', function () {
    const bridge = { _state: {} } as unknown as Bridge
    expect(countPendingCalls(bridge)).deep.equals({})
  })

  it('keeps the new page running if the host throws', async function () {
    const originalError = console.error
    const logged: string[] = []
    console.error = (error: unknown) => {
      logged.push(String(error))
    }
    let host: FakeHost
    try {
      host = makeFakeHost({
        onError() {
          throw new Error('Bad host')
        },
        onReload() {
          throw new Error('Bad logger')
        },
        async onRoot(root) {
          try {
            host.loaded.push(await root.load())
          } catch {
            throw new Error('Bad setup')
          }
        },
        onStaleError() {
          throw new Error('Bad stale logger')
        }
      })
      await host.startPage('first').loadStarted
      await host.startPage('second').loadStarted
      await host.startPage('third').loadStarted
      const page = host.startPage('fourth')
      await page.loadStarted
      page.finishLoad()
      await waitFor(() => host.loaded.length > 0)
    } finally {
      console.error = originalError
    }
    expect(host.loaded).deep.equals(['fourth'])
    const stale = 'Error: Bad stale logger'
    expect(logged.filter(line => line === stale).length).equals(3)
    expect(logged.filter(line => line !== stale)).deep.equals([
      'Error: Bad logger',
      'Error: Bad logger',
      'Error: Bad logger',
      'Error: Bad host'
    ])
  })
})
