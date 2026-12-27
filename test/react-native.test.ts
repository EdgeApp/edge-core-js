import { expect } from 'chai'
import { describe, it } from 'mocha'

import { requireWithFakes } from './fake/fake-modules'

interface FakeElement {
  props: {
    onLoad: (root: object, onReady: () => void) => Promise<void>
  }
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

describe('react-native', function () {
  it('is ready once the core loads, before the host runs', async function () {
    const order = ['core', 'ready', 'host']
    expect(await runOnLoad(MakeEdgeContext)).deep.equals(order)
    expect(await runOnLoad(MakeFakeEdgeWorld)).deep.equals(order)
  })
})
