import type {
  EdgeApiSigner,
  EdgeContext,
  EdgeContextOptions,
  EdgeCorePlugins,
  EdgeCorePluginsInit,
  EdgeCrashReporter,
  EdgeFakeUser,
  EdgeFakeWorld,
  EdgeFakeWorldOptions,
  EdgeIo,
  EdgeLoginMessage,
  EdgeLogSettings,
  EdgeNativeIo,
  EdgeOnLog,
  EdgeTxDatabase
} from './types'

export * from './types'

export declare function addEdgeCorePlugins(plugins: EdgeCorePlugins): void
export declare function lockEdgeCorePlugins(): void
export declare function closeEdge(): void
export declare function makeFakeIo(): EdgeIo

// System-specific io exports:
export declare function makeBrowserIo(): EdgeIo
export declare function makeNodeIo(path: string): EdgeIo

/**
 * Initializes the Edge core library,
 * automatically selecting the appropriate platform.
 */
export declare function makeEdgeContext(
  opts: EdgeContextOptions
): Promise<EdgeContext>

export declare function makeFakeEdgeWorld(
  users?: EdgeFakeUser[],
  opts?: EdgeFakeWorldOptions
): Promise<EdgeFakeWorld>

// ---------------------------------------------------------------------
// react-native
// ---------------------------------------------------------------------

interface CommonProps {
  // Allows the Chrome debugger to attach to the Android WebView.
  // This is mainly useful for debugging plugins,
  // since the `debug` prop also activates Chrome debugging.
  allowDebugging?: boolean

  // Enable core debugging.
  // You must call `yarn start` in the edge-core-js project for this to work:
  debug?: boolean

  // React Native modules to pass over the bridge to the plugins:
  nativeIo?: EdgeNativeIo

  // Extra JavaScript files to load into the core as plugins.
  // Relative URL's resolve to the app's default asset location:
  pluginUris?: string[]

  // Called if something goes wrong when starting the core:
  // This will change to `(error: unknown) => void`
  onError?: (error: any) => unknown
}

export interface EdgeContextProps extends CommonProps {
  /**
   * Called once the core finishes loading.
   * The return type will change to `=> void`
   */
  onLoad: (context: EdgeContext) => unknown

  // EdgeFakeWorldOptions:
  crashReporter?: EdgeCrashReporter
  onLog?: EdgeOnLog

  // EdgeContextOptions:
  airbitzSupport?: boolean
  apiKey?: string
  apiSecret?: Uint8Array
  apiSigner?: EdgeApiSigner
  appId?: string
  appVersion?: string
  osType?: string
  osVersion?: string
  changeServer?: string | string[]
  infoServer?: string | string[]
  loginServer?: string | string[] // Do not include `/api` in the path
  ratesServer?: string
  syncServer?: string | string[]
  deviceDescription?: string
  hideKeys?: boolean
  logSettings?: Partial<EdgeLogSettings>
  plugins?: EdgeCorePluginsInit
  skipBlockHeight?: boolean
  temporaryDatabase?: boolean

  /** @deprecated Use `loginServer` instead */
  authServer?: string
}

export interface EdgeFakeWorldProps extends CommonProps {
  /**
   * Called once the core finishes loading.
   * The return type will change to `=> void`
   */
  onLoad: (world: EdgeFakeWorld) => unknown
  users?: EdgeFakeUser[]

  // EdgeFakeWorldOptions:
  crashReporter?: EdgeCrashReporter
  onLog?: EdgeOnLog
}

/**
 * We don't want this library to depend on `@types/react`,
 * since that isn't relevant for our Node or browser builds.
 */
type ComponentType<Props> = (props: Props) => {
  type: any
  props: any
  key: string | null
}

/**
 * React Native component for creating an EdgeContext.
 */
export declare const MakeEdgeContext: ComponentType<EdgeContextProps>

/**
 * React Native component for creating an EdgeFakeWorld for testing.
 */
export declare const MakeFakeEdgeWorld: ComponentType<EdgeFakeWorldProps>

/**
 * React Native function for getting login alerts without a context:
 */
export declare function fetchLoginMessages(
  apiKey: string,
  apiSecret?: Uint8Array,
  apiSigner?: EdgeApiSigner
): Promise<EdgeLoginMessage[]>

/**
 * What `damageAccountDatabases` does to each file: write over its first 4096
 * bytes, write over everything after them, or only look.
 */
export type EdgeDatabaseDamage = 'header' | 'pages' | 'check'

export interface EdgeDatabaseDamageResult {
  /** How many account databases are on this device. */
  files: number

  /** How many of them hold the damage this call writes. */
  marked: number
}

/**
 * React Native function for damaging the account databases on this device,
 * so a test can check that the next login recovers.
 *
 * Rejects unless the app's native code was built with `EDGE_CORE_TESTING`,
 * which is off by default. Log out first: `header` and `pages` also reject
 * while a database has writes that are not in its file yet.
 */
export declare function damageAccountDatabases(
  mode: EdgeDatabaseDamage
): Promise<EdgeDatabaseDamageResult>

/**
 * A transaction database backed by memory, for testing a plugin.
 *
 * Node only. A plugin moving onto `EdgeTxDatabase` has to be able to test
 * against the real schema, triggers and authorizer without standing up an
 * account.
 */
export declare function makeMemoryTxDatabase(opts: {
  walletId: string
  pluginId: string
}): Promise<EdgeTxDatabase>
