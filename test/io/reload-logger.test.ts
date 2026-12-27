import { expect } from 'chai'
import { describe, it } from 'mocha'

import { makeReloadLogger } from '../../src/io/react-native/reload-logger'
import { EdgeLogSettings } from '../../src/types/types'

const reload = { loading: true, pendingCalls: { makeEdgeContext: 1 } }

/** Returns the messages that reach a host without a crash reporter. */
function captureLogs(logSettings?: Partial<EdgeLogSettings>): string[] {
  const out: string[] = []
  const logger = makeReloadLogger(
    { onLog: event => out.push(`${event.type} ${event.message}`) },
    logSettings
  )
  logger.onReload(reload)
  logger.onStaleError({ code: 'EIO' })
  return out.map(line => line.replace(/\s+/g, ' '))
}

const messages = [
  'warn The core WebView reloaded { "loading": true, "pendingCalls": { "makeEdgeContext": 1 } }',
  'warn A replaced core WebView page failed to load { "error": "{\\"code\\":\\"EIO\\"}" }'
]

describe('makeReloadLogger', function () {
  it('logs with the default settings', function () {
    expect(captureLogs()).deep.equals(messages)
  })

  it('logs with the settings the Edge app uses', function () {
    expect(
      captureLogs({ defaultLogLevel: 'warn', sources: { 'edge-core': 'warn' } })
    ).deep.equals(messages)
  })

  it('respects quieter log settings', function () {
    expect(captureLogs({ defaultLogLevel: 'silent' })).deep.equals([])
    expect(captureLogs({ sources: { 'edge-core': 'error' } })).deep.equals([])
  })

  it('sends breadcrumbs to the crash reporter', function () {
    const crumbs: unknown[] = []
    const logger = makeReloadLogger({
      crashReporter: {
        logBreadcrumb: ({ message, metadata, source }) =>
          crumbs.push({ message, metadata, source }),
        logCrash() {}
      },
      onLog() {}
    })
    const error = new Error('Bad setup')
    logger.onReload(reload)
    logger.onStaleError(error)
    expect(crumbs).deep.equals([
      {
        message: 'The core WebView reloaded',
        metadata: reload,
        source: 'edge-core'
      },
      {
        message: 'A replaced core WebView page failed to load',
        metadata: { error: 'Error: Bad setup', stack: error.stack },
        source: 'edge-core'
      }
    ])
  })
})
