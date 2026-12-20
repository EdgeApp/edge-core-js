import { expect } from 'chai'
import { beforeEach, describe, it } from 'mocha'
import Module from 'module'
import { runInNewContext } from 'vm'
import { Bridge, bridgifyObject } from 'yaob'

import {
  EdgeCoreWebViewRef,
  YAOB_THROTTLE_MS
} from '../../src/io/react-native/react-native-types'
import type {
  makeYaobCallbacks as MakeYaobCallbacks,
  PageReloadInfo
} from '../../src/io/react-native/yaob-callbacks'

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

// The page inside the WebView. Starting a new page kills the old one:
let currentPage: FakePage | undefined

/**
 * `yaob-callbacks.ts` imports `react-native`, which this repo does not install.
 * This stub runs the JavaScript meant for the WebView against the fake page.
 */
const fakeReactNative = {
  findNodeHandle: () => 1,
  UIManager: {
    dispatchViewManagerCommand(
      tag: number,
      command: string,
      [js]: [string]
    ): void {
      const window = { reactBridge: currentPage?.bridge }
      runInNewContext(js, { window })
    }
  }
}

const fakeWebView = {} as unknown as EdgeCoreWebViewRef

const unmountedError = 'Error: edge-core: The WebView has been unmounted.'

function loadMakeYaobCallbacks(): typeof MakeYaobCallbacks {
  const loader = Module as unknown as {
    _load: (request: string, ...rest: unknown[]) => unknown
  }
  const originalLoad = loader._load
  loader._load = function (request, ...rest) {
    if (request === 'react-native') return fakeReactNative
    return originalLoad.call(this, request, ...rest)
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../../src/io/react-native/yaob-callbacks').makeYaobCallbacks
  } finally {
    loader._load = originalLoad
  }
}
const makeYaobCallbacks = loadMakeYaobCallbacks()

/**
 * Waits for promises that are ready to settle.
 */
async function flushPromises(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve))
}

/**
 * Waits for something to happen on the other side of the bridge.
 * Mocha's own timeout ends the test if it never does.
 */
async function waitFor(check: () => boolean): Promise<void> {
  while (!check()) await new Promise(resolve => setTimeout(resolve, 1))
  await flushPromises()
}

describe('makeYaobCallbacks', function () {
  let errors: string[]
  let loaded: string[]
  let reloads: PageReloadInfo[]

  beforeEach(function () {
    currentPage = undefined
    errors = []
    loaded = []
    reloads = []
  })

  function onError(error: unknown): void {
    errors.push(String(error))
  }

  function onReload(info: PageReloadInfo): void {
    reloads.push(info)
  }

  async function onRoot(root: FakeApi): Promise<void> {
    loaded.push(await root.load())
  }

  /**
   * Starts a page that sends its root object to the host.
   */
  function startPage(
    callbacks: ReturnType<typeof makeYaobCallbacks>,
    name: string
  ): FakePage {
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
        if (currentPage?.bridge !== bridge) return
        callbacks.handleMessage({
          nativeEvent: { message: JSON.stringify(message) }
        })
      },
      throttleMs: YAOB_THROTTLE_MS
    })
    const page: FakePage = { bridge, failLoad, finishLoad, loadStarted }
    currentPage = page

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

  it('loads once the page and the WebView are both ready', async function () {
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      onRoot
    })
    let started = false
    const page = startPage(callbacks, 'first')
    page.loadStarted.then(() => {
      started = true
    }, onError)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(started).equals(false)

    callbacks.setRef(fakeWebView)
    await page.loadStarted
    page.finishLoad()
    await waitFor(() => loaded.length > 0)
    expect(loaded).deep.equals(['first'])
    expect(errors).deep.equals([])
  })

  it('reports a load failure', async function () {
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      onRoot
    })
    callbacks.setRef(fakeWebView)
    const page = startPage(callbacks, 'first')
    await page.loadStarted
    page.failLoad(new Error('No disk space'))
    await waitFor(() => errors.length > 0)
    expect(errors).deep.equals(['Error: No disk space'])
    expect(loaded).deep.equals([])
  })

  it('loads the new page if the old one dies while loading', async function () {
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      onRoot
    })
    callbacks.setRef(fakeWebView)
    await startPage(callbacks, 'first').loadStarted

    const page = startPage(callbacks, 'second')
    await page.loadStarted
    await flushPromises()
    expect(errors).deep.equals([])

    page.finishLoad()
    await waitFor(() => loaded.length > 0)
    expect(loaded).deep.equals(['second'])
    expect(errors).deep.equals([])
    expect(reloads).deep.equals([{ loading: true, pendingCalls: { load: 1 } }])
  })

  it('describes a page that dies after loading', async function () {
    let api: FakeApi | undefined
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      async onRoot(root) {
        loaded.push(await root.load())
        api = root
      }
    })
    callbacks.setRef(fakeWebView)
    const page = startPage(callbacks, 'first')
    await page.loadStarted
    page.finishLoad()
    await waitFor(() => api != null)

    // Leave two calls hanging:
    const calls = [api?.hang(), api?.hang()]
    const settled = Promise.allSettled(calls)
    await startPage(callbacks, 'second').loadStarted
    expect(reloads).deep.equals([{ loading: false, pendingCalls: { hang: 2 } }])
    expect((await settled).map(result => result.status)).deep.equals([
      'rejected',
      'rejected'
    ])
    expect(errors).deep.equals([])
  })

  it('describes the last reload before reporting an error', async function () {
    const order: string[] = []
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError: () => order.push('error'),
      onReload: () => order.push('reload'),
      onRoot
    })
    callbacks.setRef(fakeWebView)
    for (const name of ['first', 'second', 'third', 'fourth']) {
      await startPage(callbacks, name).loadStarted
    }
    expect(order).deep.equals(['reload', 'reload', 'reload', 'error'])
  })

  it('reports an error once if three pages in a row die', async function () {
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      onRoot
    })
    callbacks.setRef(fakeWebView)
    await startPage(callbacks, 'first').loadStarted
    await startPage(callbacks, 'second').loadStarted
    await startPage(callbacks, 'third').loadStarted
    await flushPromises()
    expect(errors).deep.equals([])

    await startPage(callbacks, 'fourth').loadStarted
    await flushPromises()
    expect(errors).deep.equals([unmountedError])

    // The count starts over:
    await startPage(callbacks, 'fifth').loadStarted
    await flushPromises()
    expect(errors).deep.equals([unmountedError])
  })

  it('reports dying pages even if onRoot never settles', async function () {
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      async onRoot(root) {
        root.load().catch(() => {}) // Rejects when the page dies
        await new Promise(() => {})
      }
    })
    callbacks.setRef(fakeWebView)
    for (const name of ['first', 'second', 'third', 'fourth']) {
      expect(errors).deep.equals([])
      await startPage(callbacks, name).loadStarted
    }
    expect(errors).deep.equals([unmountedError])
  })

  it('forgets dead pages once a load finishes', async function () {
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      onRoot
    })
    callbacks.setRef(fakeWebView)
    for (const name of ['a', 'b']) {
      await startPage(callbacks, name).loadStarted
      await startPage(callbacks, name).loadStarted
      const page = startPage(callbacks, name)
      await page.loadStarted
      page.finishLoad()
      await waitFor(() => loaded.includes(name))
    }
    expect(loaded).deep.equals(['a', 'b'])
    expect(errors).deep.equals([])
  })

  it('does not count a page that dies after its load failed', async function () {
    const callbacks = makeYaobCallbacks<FakeApi>({
      onError,
      onReload,
      onRoot
    })
    callbacks.setRef(fakeWebView)
    const failure = 'Error: No disk space'
    for (let i = 1; i <= 4; ++i) {
      const page = startPage(callbacks, 'page')
      await page.loadStarted
      page.failLoad(new Error('No disk space'))
      await waitFor(() => errors.length === i)
    }
    expect(errors).deep.equals([failure, failure, failure, failure])
  })

  it('keeps the new page running if the host throws', async function () {
    const originalError = console.error
    const logged: string[] = []
    console.error = (error: unknown) => {
      logged.push(String(error))
    }
    try {
      const callbacks = makeYaobCallbacks<FakeApi>({
        onError() {
          throw new Error('Bad host')
        },
        onReload() {
          throw new Error('Bad logger')
        },
        onRoot
      })
      callbacks.setRef(fakeWebView)
      await startPage(callbacks, 'first').loadStarted
      await startPage(callbacks, 'second').loadStarted
      await startPage(callbacks, 'third').loadStarted
      const page = startPage(callbacks, 'fourth')
      await page.loadStarted
      page.finishLoad()
      await waitFor(() => loaded.length > 0)
    } finally {
      console.error = originalError
    }
    expect(loaded).deep.equals(['fourth'])
    expect(logged).deep.equals([
      'Error: Bad logger',
      'Error: Bad logger',
      'Error: Bad logger',
      'Error: Bad host'
    ])
  })
})
