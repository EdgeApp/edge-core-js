import {
  defaultLogSettings,
  filterLogs,
  LogBackend,
  makeLog
} from '../../core/log/log'
import { EdgeLogSettings } from '../../types/types'
import { PageReloadInfo } from './yaob-callbacks'

export interface ReloadLogger {
  onReload: (info: PageReloadInfo) => void
  onStaleError: (error: unknown) => void
}

/**
 * Leaves a trace when the WebView page dies and starts over,
 * since the calls that were in progress fail at that point.
 * This runs outside the WebView, so it applies the log settings itself.
 */
export function makeReloadLogger(
  backend: LogBackend,
  logSettings: Partial<EdgeLogSettings> = {}
): ReloadLogger {
  const settings = { ...defaultLogSettings, ...logSettings }
  const log = makeLog(
    filterLogs(backend, () => settings),
    'edge-core'
  )
  return {
    onReload(info) {
      log.breadcrumb('The core WebView reloaded', info)
    },
    onStaleError(error) {
      log.breadcrumb('A replaced core WebView page failed to load', {
        error: error instanceof Error ? String(error) : JSON.stringify(error),
        stack: error instanceof Error ? error.stack : undefined
      })
    }
  }
}
