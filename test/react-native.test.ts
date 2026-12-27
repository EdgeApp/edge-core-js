import { expect } from 'chai'
import { describe, it } from 'mocha'
import { Bridge, bridgifyObject } from 'yaob'

import type { YaobCallbacks } from '../src/io/react-native/yaob-callbacks'
import type { EdgeLogSettings } from '../src/types/types'
import { snooze } from '../src/util/snooze'
import { requireWithFakes } from './fake/fake-modules'

interface FakeElement {
  props: {
    onLoad: (root: object, onReady: () => void) => Promise<void>
  }
  type: new (props: object) => { callbacks: YaobCallbacks }
}

interface ReactNativeModule {
  MakeEdgeContext: (props: object) => FakeElement
  MakeFakeEdgeWorld: (props: object) => FakeElement
}

const fakeReact = {
  Component: function () {},
  createElement: (type: unknown, props: object) => ({ type, props })
}
const fakeReactNative = {
  NativeModules: {
    EdgeCoreModule: {
      getConstants: () => ({
        bundleBaseUri: 'edgebundle://edge.bundle',
        rootBaseUri: 'file:///Edge.app/'
      })
    }
  },
  requireNativeComponent: (name: string) => name
}

const { MakeEdgeContext, MakeFakeEdgeWorld } =
  requireWithFakes<ReactNativeModule>(require.resolve('../src/react-native'), {
    react: fakeReact,
    'react-native': fakeReactNative
  })

/** Runs a component's `onLoad` callback, and lists what happened. */
async function runOnLoad(
  Component: (props: object) => FakeElement
): Promise<string[]> {
  const order: string[] = []
  const load = async (): Promise<object> => {
    order.push('core')
    return {}
  }
  const element = Component({
    async onLoad() {
      order.push('host')
    }
  })
  await element.props.onLoad(
    { makeEdgeContext: load, makeFakeEdgeWorld: load },
    () => order.push('ready')
  )
  return order
}

/** Loads two pages in a row, and counts the messages that the host sees. */
async function countReloadLogs(
  logSettings?: Partial<EdgeLogSettings>
): Promise<number> {
  let count = 0
  const element = MakeEdgeContext({
    logSettings,
    onLoad() {},
    onLog() {
      ++count
    }
  })
  const { type: EdgeCoreBridge, props } = element
  const { callbacks } = new EdgeCoreBridge(props)
  for (let i = 0; i < 2; ++i) {
    const page = new Bridge({
      sendMessage(message) {
        callbacks.handleMessage({
          nativeEvent: { message: JSON.stringify(message) }
        })
      }
    })
    page.sendRoot(bridgifyObject({}))
    await snooze(10)
  }
  return count
}

describe('react-native', function () {
  it('is ready once the core loads, before the host runs', async function () {
    const order = ['core', 'ready', 'host']
    expect(await runOnLoad(MakeEdgeContext)).deep.equals(order)
    expect(await runOnLoad(MakeFakeEdgeWorld)).deep.equals(order)
  })

  it('logs reloads using the log settings', async function () {
    expect(await countReloadLogs(undefined)).equals(1)
    expect(await countReloadLogs({ defaultLogLevel: 'silent' })).equals(0)
  })
})
