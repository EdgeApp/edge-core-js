import { Disklet, makeMemoryDisklet } from 'disklet'
import { base16, base64 } from 'rfc4648'
import { makeFetchFunction } from 'serverlet'
import { bridgifyObject, close } from 'yaob'

import { fixUsername } from '../../client-side'
import {
  asEdgeLoginDump,
  asEdgeRepoDump,
  EdgeRepoDump,
  wasEdgeLoginDump,
  wasEdgeRepoDump
} from '../../types/fake-types'
import { asLoginPayload } from '../../types/server-cleaners'
import {
  EdgeAccount,
  EdgeContext,
  EdgeFakeContextOptions,
  EdgeFakeUser,
  EdgeFakeWorld,
  EdgeFetchFunction,
  EdgeIo
} from '../../types/types'
import { base58 } from '../../util/encoding'
import { SqlDriverFactory } from '../db/db-driver'
import { LogBackend } from '../log/log'
import { applyLoginPayload } from '../login/login'
import { wasLoginStash } from '../login/login-stash'
import { PluginIos } from '../plugins/plugins-actions'
import { makeContext } from '../root'
import { makeRepoPaths, saveChanges } from '../storage/repo'
import { FakeDb } from './fake-db'
import { makeFakeServer } from './fake-server'

/**
 * Account infrastructure hosts that stay on the in-memory fake server when
 * `allowNetworkAccess` is enabled. Change servers and everything else use
 * real `io.fetch`. The login, info and sync hosts of a test stack, such as
 * login.p07.edgetest.co, count too, because validateServer accepts them. A
 * change to either host pattern should revisit the other.
 */
export function isFakeAccountInfrastructure(uri: string): boolean {
  try {
    const { hostname } = new URL(uri)
    return /^(login|info|sync)[a-z0-9-]*\.(edge(test)?\.app|([a-z0-9-]+\.)*edgetest\.co)$/i.test(
      hostname
    )
  } catch {
    return false
  }
}

async function saveLogin(io: EdgeIo, user: EdgeFakeUser): Promise<void> {
  const { lastLogin, server } = user
  const loginId = base64.parse(user.loginId)
  const loginKey = base64.parse(user.loginKey)
  const username =
    user.username == null ? undefined : fixUsername(user.username)

  // Save the stash:
  const stash = applyLoginPayload(
    {
      appId: '',
      lastLogin,
      loginId,
      pendingVouchers: [],
      username
    },
    loginKey,
    // The correct cleaner is `asEdgeLoginDump`,
    // but the format is close enough that the other cleaner kinda fits:
    asLoginPayload(server)
  )
  const path = `logins/${base58.stringify(loginId)}.json`
  await io.disklet
    .setText(path, JSON.stringify(wasLoginStash(stash)))
    .catch(() => {})
}

async function saveRepo(
  io: EdgeIo,
  syncKey: Uint8Array,
  repo: EdgeRepoDump
): Promise<void> {
  const paths = makeRepoPaths(io, {
    dataKey: new Uint8Array(0),
    syncKey
  })
  await saveChanges(paths.dataDisklet, repo)
  await paths.baseDisklet.setText(
    'status.json',
    JSON.stringify({ lastSync: 1, lastHash: null })
  )
}

/**
 * Creates a fake Edge server for unit testing.
 */
/**
 * Test hooks for the fake world's disk, following the same
 * mutable-config pattern as `accountCacheSaverConfig`. `readGate` holds
 * `getText`, and `writeGate` holds `setText`, AFTER it has done its work
 * and before it returns, so a test can park a loader on the value it
 * already read, or a writer on the file it already wrote, and interleave
 * something else in that window.
 */
export const fakeWorldTestConfig: {
  readGate?: Promise<void>
  writeGate?: Promise<void>
  /** Told each database name a fake device is asked to delete. */
  onDeleteSqlDatabase?: (name: string) => void
  /** Makes the fake disk refuse a write to any path it matches. */
  failWrite?: (path: string) => boolean
  /** Told the path of every read. Throwing fails the read. */
  onRead?: (path: string) => void
  /** Told the path of every write the fake disk serves. */
  onWrite?: (path: string) => void
} = {}

function makeGatedDisklet(disklet: Disklet): Disklet {
  return {
    ...disklet,
    async getData(path: string): Promise<Uint8Array> {
      fakeWorldTestConfig.onRead?.(path)
      return await disklet.getData(path)
    },
    async getText(path: string): Promise<string> {
      fakeWorldTestConfig.onRead?.(path)
      const out = await disklet.getText(path)
      if (fakeWorldTestConfig.readGate != null) {
        await fakeWorldTestConfig.readGate
      }
      return out
    },
    async setText(path: string, text: string): Promise<unknown> {
      if (fakeWorldTestConfig.failWrite?.(path) === true) {
        throw new Error(`The fake disk refuses to write ${path}`)
      }
      fakeWorldTestConfig.onWrite?.(path)
      const out = await disklet.setText(path, text)
      if (fakeWorldTestConfig.writeGate != null) {
        await fakeWorldTestConfig.writeGate
      }
      return out
    }
  }
}

export function makeFakeWorld(
  ios: PluginIos,
  logBackend: LogBackend,
  users: EdgeFakeUser[],
  makeSqlDriverFactory?: () => SqlDriverFactory
): EdgeFakeWorld {
  const { io, nativeIo } = ios
  const fakeDb = new FakeDb()
  const fakeServer = makeFakeServer(fakeDb)

  // Each named fake device keeps its disk and its databases for the life of
  // the world, the way a phone keeps both between runs of the app:
  const devices = new Map<string, SqlDriverFactory>()
  const deviceDisklets = new Map<string, Disklet>()

  /**
   * A context's SQL binding. Only a world given a constructor has any say:
   * elsewhere the context keeps whatever binding its io already has.
   */
  function makeSqlIo(
    device: string | undefined,
    mode: 'memory' | 'none' | 'failing'
  ): SqlDriverFactory {
    if (makeSqlDriverFactory == null) return {}
    if (mode === 'none') {
      return { makeSqlDriver: undefined, deleteSqlDatabase: undefined }
    }

    let factory: SqlDriverFactory
    if (mode === 'failing') {
      factory = {
        async makeSqlDriver() {
          throw new Error('The fake SQL driver refuses to open anything')
        },
        async deleteSqlDatabase() {}
      }
    } else if (device == null) {
      factory = makeSqlDriverFactory()
    } else {
      factory = devices.get(device) ?? makeSqlDriverFactory()
      devices.set(device, factory)
    }

    const { deleteSqlDatabase } = factory
    return {
      makeSqlDriver: factory.makeSqlDriver,
      deleteSqlDatabase:
        deleteSqlDatabase == null
          ? undefined
          : async name => {
              fakeWorldTestConfig.onDeleteSqlDatabase?.(name)
              await deleteSqlDatabase(name)
            }
    }
  }

  // Populate the fake database:
  for (const user of users) {
    fakeDb.setupLogin(asEdgeLoginDump(user.server))
    for (const syncKey of Object.keys(user.repos)) {
      fakeDb.setupRepo(syncKey, asEdgeRepoDump(user.repos[syncKey]))
    }
  }

  const contexts: EdgeContext[] = []

  const out = {
    async close() {
      await Promise.all(contexts.map(context => context.close()))
      close(out)
    },

    async makeEdgeContext(opts: EdgeFakeContextOptions): Promise<EdgeContext> {
      const {
        allowNetworkAccess = false,
        cleanDevice = false,
        device,
        extraFiles = {},
        sqlDriver = 'memory'
      } = opts

      const fakeFetch = makeFetchFunction(fakeServer)
      const fetch: EdgeFetchFunction = !allowNetworkAccess
        ? fakeFetch
        : (uri, opts) => {
            if (isFakeAccountInfrastructure(uri)) {
              return fakeFetch(uri, opts)
            }
            return io.fetch(uri, opts)
          }

      const knownDisklet =
        device == null ? undefined : deviceDisklets.get(device)
      const disklet = knownDisklet ?? makeGatedDisklet(makeMemoryDisklet())
      if (device != null) deviceDisklets.set(device, disklet)

      const fakeIo = {
        ...io,
        ...makeSqlIo(device, sqlDriver),
        disklet,
        fetch
      }

      // Populate the fake disk, unless this device already has one:
      if (!cleanDevice && knownDisklet == null) {
        for (const user of users) {
          await saveLogin(fakeIo, user)
          for (const syncKey of Object.keys(user.repos)) {
            await saveRepo(
              fakeIo,
              base16.parse(syncKey),
              asEdgeRepoDump(user.repos[syncKey])
            )
          }
        }
      }

      if (extraFiles != null) {
        for (const path of Object.keys(extraFiles)) {
          await fakeIo.disklet.setText(path, extraFiles[path])
        }
      }

      const out = await makeContext({ io: fakeIo, nativeIo }, logBackend, {
        ...opts
      })
      contexts.push(out)
      return out
    },

    async goOffline(offline: boolean = true): Promise<void> {
      fakeServer.offline = offline
    },

    async dumpFakeUser(account: EdgeAccount): Promise<EdgeFakeUser> {
      if (account.appId !== '') {
        throw new Error('Only root logins are dumpable.')
      }
      const loginId = base58.parse(account.rootLoginId)
      const loginKey = base58.parse(await account.getLoginKey())

      // Find the data on the server:
      const login = fakeDb.getLoginById(loginId)
      if (login == null) {
        throw new Error(`Cannot find user ${account.rootLoginId}`)
      }

      // Figure out which repos to use:
      const syncKeys: string[] = []
      for (const info of account.allKeys) {
        const keys = await account.getRawPrivateKey(info.id)
        if (keys.syncKey == null) continue
        syncKeys.push(
          base16.stringify(base64.parse(keys.syncKey)).toLowerCase()
        )
      }
      const repos: EdgeFakeUser['repos'] = {}
      for (const syncKey of syncKeys) {
        const repo = fakeDb.repos.get(syncKey)
        if (repo != null) repos[syncKey] = wasEdgeRepoDump(repo)
      }

      return {
        lastLogin: account.lastLogin,
        loginId: base64.stringify(loginId),
        loginKey: base64.stringify(loginKey),
        repos,
        server: wasEdgeLoginDump(fakeDb.dumpLogin(login)),
        username: account.username
      }
    }
  }
  bridgifyObject(out)

  return out
}
