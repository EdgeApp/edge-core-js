import '../../client-side'

import * as React from 'react'
import { requireNativeComponent } from 'react-native'

import { LogBackend } from '../../core/log/log'
import { EdgeLogSettings } from '../../types/types'
import { EdgeCoreWebView, WorkerApi } from './react-native-types'
import { makeReloadLogger } from './reload-logger'
import { makeYaobCallbacks, YaobCallbacks } from './yaob-callbacks'

interface Props {
  allowDebugging?: boolean
  debug?: boolean
  logBackend: LogBackend
  logSettings?: Partial<EdgeLogSettings>
  onError: (error: unknown) => void
  onLoad: (root: WorkerApi, onReady: () => void) => Promise<void>
}

/**
 * Launches the Edge core worker in a WebView and returns its API.
 */
export class EdgeCoreBridge extends React.Component<Props> {
  callbacks: YaobCallbacks

  constructor(props: Props) {
    super(props)
    const { logBackend, logSettings, onError, onLoad } = props

    // Set up the YAOB bridge:
    this.callbacks = makeYaobCallbacks<WorkerApi>({
      ...makeReloadLogger(logBackend, logSettings),
      onError,
      onRoot: onLoad
    })
  }

  render(): JSX.Element {
    const { allowDebugging = false, debug = false, onError } = this.props

    return (
      <NativeWebView
        ref={this.callbacks.setRef}
        allowDebugging={debug || allowDebugging}
        source={debug ? 'http://localhost:8080/' : null}
        style={{ opacity: 0, position: 'absolute', height: 1, width: 1 }}
        onMessage={this.callbacks.handleMessage}
        onScriptError={event => {
          if (onError != null) {
            onError(new Error(`Cannot load "${event.nativeEvent.source}"`))
          }
        }}
      />
    )
  }
}

const NativeWebView: EdgeCoreWebView = requireNativeComponent('EdgeCoreWebView')
