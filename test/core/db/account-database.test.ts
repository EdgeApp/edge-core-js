import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { describe, it } from 'mocha'

import {
  accountDatabaseKey,
  accountDatabaseName,
  closeAccountDatabase,
  deleteAccountDatabaseOnLogout,
  findAccountDatabase,
  getAccountDatabase,
  openAccountDatabase,
  openAccountDatabaseOnce,
  openAccountDatabases
} from '../../../src/core/db/account-database'
import {
  EdgeInternalIo,
  EdgeSqlDriver,
  isDamagedDatabaseError
} from '../../../src/core/db/db-driver'
import { savedEditsConfig } from '../../../src/core/db/saved-edits'
import { fakeWorldTestConfig } from '../../../src/core/fake/fake-world'
import { EdgeLog, EdgeWalletInfo, makeFakeEdgeWorld } from '../../../src/index'
import {
  makeMemorySqlDriver,
  makeMemorySqlDriverFactory
} from '../../../src/io/node/node-sql-driver'
import { hmacSha256 } from '../../../src/util/crypto/hashes'
import { utf8 } from '../../../src/util/encoding'
import { fakeUser } from '../../fake/fake-user'

const plugins = { fakecoin: true }
const quiet = { onLog() {} }
const contextOptions = { apiKey: '', appId: '', plugins }

/** A storage wallet info, with the base64 keys `asEdgeStorageKeys` wants. */
function fakeStorageWallet(fill: number): EdgeWalletInfo {
  const bytes = Buffer.alloc(32, fill).toString('base64')
  return {
    id: Buffer.alloc(32, 7).toString('base64'),
    type: 'account-repo:co.airbitz.wallet',
    keys: { dataKey: bytes, syncKey: bytes }
  }
}

/** A log that keeps its errors. */
function fakeLog(): { log: EdgeLog; errors: string[] } {
  const errors: string[] = []
  const log: any = () => {}
  log.warn = () => {}
  log.error = (message: string) => errors.push(message)
  return { log, errors }
}

describe('account database', function () {
  it('derives a key from the account data key', function () {
    const key = accountDatabaseKey(fakeStorageWallet(0x11))

    expect(key.length).equals(32)
    // Same input, same key -- or a reboot cannot reopen the file:
    expect([...accountDatabaseKey(fakeStorageWallet(0x11))]).deep.equals([
      ...key
    ])
    // And it is a derivation, not the data key itself. The data key protects
    // the sync repo, and reusing it here would widen what one leak costs.
    expect([...key]).does.not.deep.equal([...Buffer.alloc(32, 0x11)])
  })

  it('is not a file name a plugin could publish', function () {
    // `hashStorageWalletFilename` turns a string a plugin chooses into the
    // name of a synced file, using this same data key:
    const walletInfo = fakeStorageWallet(0x11)
    const dataKey = Buffer.alloc(32, 0x11)
    const published = hmacSha256(utf8.parse('txDatabase'), dataKey)
    expect([...accountDatabaseKey(walletInfo)]).does.not.deep.equal([
      ...published
    ])
  })

  it('gives different accounts different keys', function () {
    expect([
      ...accountDatabaseKey(fakeStorageWallet(0x11))
    ]).does.not.deep.equal([...accountDatabaseKey(fakeStorageWallet(0x12))])
  })

  it('names the file after the storage wallet', function () {
    // base58 of the wallet id, matching how the account's disklet folder is
    // named, so the two sit together on disk.
    expect(accountDatabaseName('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='))
      .is.a('string')
      .with.length.greaterThan(0)
  })

  it('opens on login and closes on logout', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext(contextOptions)
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)

    // The pixie opens the database off the login path, so give it a turn:
    await account.waitForAllWallets()
    const open = [...openAccountDatabases.values()]
    expect(open.length, 'no database was opened').equals(1)

    // It is a working database, not just a handle:
    expect(await open[0].driver.query('SELECT 1 AS n')).deep.equals([{ n: 1 }])

    await account.logout()
    expect(openAccountDatabases.size, 'the database outlived the login').equals(
      0
    )
  })

  it('logs in with no storage on a platform with no SQL driver', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      sqlDriver: 'none'
    })
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const [database] = [...openAccountDatabases.values()]
    expect(database.storage).equals('none')
    expect(String(database.openError)).to.include('no SQL driver')

    // The keys are what a user in this state needs:
    const walletInfo = account.getFirstWalletInfo('wallet:fakecoin')
    if (walletInfo == null) throw new Error('Broken test account')
    const keys = await account.getRawPrivateKey(walletInfo.id)
    expect(Object.keys(keys)).to.include('syncKey')

    // Reading transactions says what is wrong instead of looking empty:
    const error = await rejectionOf(account.transactions.queryTxs({}))
    expect(String(error)).to.include('Cannot open the account database')
    await account.logout()
  })

  it('logs in with no storage when nothing will open', async function () {
    const deleted: string[] = []
    fakeWorldTestConfig.onDeleteSqlDatabase = name => deleted.push(name)
    try {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const context = await world.makeEdgeContext({
        ...contextOptions,
        sqlDriver: 'failing'
      })
      const account = await context.loginWithPIN(
        fakeUser.username,
        fakeUser.pin
      )
      const [database] = [...openAccountDatabases.values()]
      expect(database.storage).equals('none')

      // The account's own file says nothing is wrong with it, so it stays:
      expect(deleted.filter(name => !name.includes('-temporary'))).deep.equals(
        []
      )
      await account.logout()
    } finally {
      fakeWorldTestConfig.onDeleteSqlDatabase = undefined
    }
  })

  it('leaves the stored file alone when told to use a temporary one', async function () {
    const deleted: string[] = []
    fakeWorldTestConfig.onDeleteSqlDatabase = name => deleted.push(name)
    try {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const context = await world.makeEdgeContext({
        ...contextOptions,
        temporaryDatabase: true
      })
      const account = await context.loginWithPIN(
        fakeUser.username,
        fakeUser.pin
      )
      await account.waitForAllWallets()
      const [database] = [...openAccountDatabases.values()]
      expect(database.storage).equals('temporary')
      expect(database.openError).equals(undefined)
      expect(await database.driver.query('SELECT 1 AS n')).deep.equals([
        { n: 1 }
      ])
      await account.logout()
      expect(deleted.length).greaterThan(0)
      expect(deleted.every(name => name.includes('-temporary'))).equals(true)
    } finally {
      fakeWorldTestConfig.onDeleteSqlDatabase = undefined
    }
  })
})

describe('account database of a deleted account', function () {
  it('goes away at logout', async function () {
    const deleted: string[] = []
    fakeWorldTestConfig.onDeleteSqlDatabase = name => deleted.push(name)
    try {
      const world = await makeFakeEdgeWorld([fakeUser], quiet)
      const context = await world.makeEdgeContext(contextOptions)
      const account = await context.loginWithPIN(
        fakeUser.username,
        fakeUser.pin
      )
      const [{ name }] = [...openAccountDatabases.values()]
      await account.deleteRemoteAccount()
      expect(deleted).deep.equals([])
      await account.logout()
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(deleted).deep.equals([name])
    } finally {
      fakeWorldTestConfig.onDeleteSqlDatabase = undefined
    }
  })
})

describe('account database open policy', function () {
  const walletInfo = fakeStorageWallet(0x31)
  const name = accountDatabaseName(walletInfo.id)
  const savedPath = `savedEdits/${name}.json`

  /** A device whose account file fails its first `failures` opens. */
  function makeIo(opts: { error: string; failures: number }): {
    io: EdgeInternalIo
    deleted: string[]
  } {
    const factory = makeMemorySqlDriverFactory()
    const deleted: string[] = []
    let remaining = opts.failures
    const io: any = {
      disklet: makeMemoryDisklet({ '/logins/user.json': '{}' }),
      random: (bytes: number) => new Uint8Array(bytes),
      async makeSqlDriver(file: string, key: Uint8Array) {
        if (file === name && remaining > 0) {
          --remaining
          throw new Error(opts.error)
        }
        return await factory.makeSqlDriver?.(file, key)
      },
      async deleteSqlDatabase(file: string) {
        deleted.push(file)
        await factory.deleteSqlDatabase?.(file)
      }
    }
    return { io, deleted }
  }

  it('recreates a file that is not a database', async function () {
    const { io, deleted } = makeIo({
      error: 'file is not a database',
      failures: 1
    })
    const database = await openAccountDatabase(io, walletInfo)
    expect(database.storage).equals('file')
    expect(deleted).deep.equals([name])
    await database.close()
  })

  it('keeps the file through a failure that says nothing about it', async function () {
    const { io, deleted } = makeIo({
      error: 'database or disk is full',
      failures: 1
    })
    const database = await openAccountDatabase(io, walletInfo)
    expect(database.storage).equals('temporary')
    expect(String(database.openError)).to.include('disk is full')
    expect(deleted).does.not.include(name)
    await database.close()

    // The next login is back on it:
    const next = await openAccountDatabase(io, walletInfo)
    expect(next.storage).equals('file')
    await next.close()
  })

  it('records why the temporary database would not open either', async function () {
    const { io } = makeIo({ error: 'database or disk is full', failures: 1 })
    const { makeSqlDriver } = io
    io.makeSqlDriver = async (file, key) => {
      if (file !== name) throw new Error('no room for a temporary file')
      if (makeSqlDriver == null) throw new Error('No addon')
      return await makeSqlDriver(file, key)
    }
    const database = await openAccountDatabase(io, walletInfo)
    expect(database.storage).equals('none')
    expect(String(database.openError)).includes('disk is full')
    expect(database.openWarnings.join()).includes('no room for a temporary')
    await database.close()
  })

  it('carries unsaved metadata into a rebuilt file', async function () {
    const { io } = makeIo({ error: '', failures: 0 })
    const database = await openAccountDatabase(io, walletInfo)
    await database.driver.exec([
      {
        sql: `INSERT INTO tx_meta (wallet_id, txid, doc) VALUES
                ('w', 'unsaved', jsonb('{"tokens":{},"fileDirty":true}')),
                ('w', 'saved', jsonb('{"tokens":{}}'))`
      },
      { sql: 'PRAGMA user_version = 1' }
    ])
    await database.close()

    // The saved row comes back from the sync repo; the other has no copy:
    const next = await openAccountDatabase(io, walletInfo)
    expect(next.storage).equals('file')
    expect(await next.driver.query('SELECT txid FROM tx_meta')).deep.equals([
      { txid: 'unsaved' }
    ])
    await next.close()
  })

  it('keeps what went wrong for the log once one is there', async function () {
    const { io } = makeIo({ error: 'file is not a database', failures: 1 })
    const database = await openAccountDatabase(io, walletInfo)
    expect(database.openWarnings.length).greaterThan(0)
    expect(database.openWarnings.join()).includes('not a database')
    await database.close()

    const next = await openAccountDatabase(io, walletInfo)
    expect(next.openWarnings.join()).does.not.include('not a database')
    await next.close()
  })

  it('says that the saved edits could not be read', async function () {
    const broken = { error: 'file is not a database', failures: 1 }
    const full = { error: 'database or disk is full', failures: 1 }
    const cases = [
      { storage: 'file', opts: { error: '', failures: 0 } },
      { storage: 'file', opts: broken },
      { storage: 'temporary', opts: full },
      { storage: 'none', opts: { ...full, failures: Infinity } }
    ]
    for (const { storage, opts } of cases) {
      const { io } = makeIo(opts)
      if (storage === 'none') {
        io.makeSqlDriver = async () => {
          throw new Error(opts.error)
        }
      }
      await io.disklet.setText(savedPath, 'garbage')
      const database = await openAccountDatabase(io, walletInfo)
      expect(database.storage).equals(storage)
      const warnings = database.openWarnings.filter(warning =>
        warning.includes('cannot read the saved edits')
      )
      expect(warnings, storage).has.lengthOf(1)
      expect(await io.disklet.getText(savedPath)).equals('garbage')
      await database.close()
    }
  })

  it('counts the edits that may be older than their files', async function () {
    const { io } = makeIo({ error: '', failures: 0 })
    const database = await openAccountDatabase(io, walletInfo)
    await database.driver.exec([
      {
        sql: `INSERT INTO tx_meta (wallet_id, txid, doc) VALUES
                ('wallet', 'unsaved', jsonb('{"tokens":{},"fileDirty":true}')),
                ('wallet', 'synced', jsonb('{"tokens":{}}'))`
      }
    ])
    await database.close()

    await io.disklet.setText(savedPath, 'garbage')
    const next = await openAccountDatabase(io, walletInfo)
    expect(next.openWarnings.join()).includes(
      'unsaved edits that may replace newer ones: 1'
    )
    await next.close()

    // A list that may be readable later is worth waiting for:
    const { getData, getText } = io.disklet
    const disklet = {
      ...io.disklet,
      async getData(path: string) {
        if (path === savedPath) throw new Error('EIO')
        return await getData(path)
      },
      async getText(path: string) {
        if (path === savedPath) throw new Error('EIO')
        return await getText(path)
      }
    }
    const last = await openAccountDatabase({ ...io, disklet }, walletInfo)
    expect(last.openWarnings.join()).includes(
      'cannot read the saved edits: Error: EIO; unsaved edits that wait for it: 1'
    )
    expect(last.savedEdits.isKnown('wallet', 'unsaved')).equals(false)
    await last.close()
  })

  it('settles the rows before anyone reads them', async function () {
    const { io } = makeIo({ error: '', failures: 0 })
    const { makeSqlDriver } = io
    if (makeSqlDriver == null) throw new Error('No addon')
    const prepare = async (): Promise<void> => {
      const database = await openAccountDatabase(io, walletInfo)
      await database.driver.exec([
        {
          sql: `INSERT OR REPLACE INTO tx_meta (wallet_id, txid, doc)
                VALUES ('w', 'a', jsonb(?))`,
          params: [
            JSON.stringify({
              txid: 'a',
              internal: true,
              creationDate: 1500000000,
              currencies: {},
              tokens: { '': { metadata: { name: 'Older' } } },
              edits: { tokens: { '': ['name'] }, savedAction: false },
              fileDirty: 1
            })
          ]
        }
      ])
      await database.savedEdits.note({ walletId: 'w', txid: 'a' })
      await database.close()
    }

    await prepare()
    const database = await openAccountDatabase(io, walletInfo)
    expect(
      await database.driver.query('SELECT txid, file_dirty FROM tx_meta')
    ).deep.equals([{ txid: 'a', file_dirty: 0 }])
    expect(database.savedEdits.has('w', 'a')).equals(false)
    await database.close()

    // A failure leaves the file in use, unless it is damage:
    for (const error of [
      'disk I/O error',
      'database disk image is malformed'
    ]) {
      await prepare()
      let failures = 1
      io.makeSqlDriver = async (file, key) => {
        const driver = await makeSqlDriver(file, key)
        return {
          ...driver,
          async query(sql, params) {
            if (sql.includes('AND txid = ?') && failures-- > 0) {
              throw new Error(error)
            }
            return await driver.query(sql, params)
          }
        }
      }
      const next = await openAccountDatabase(io, walletInfo)
      io.makeSqlDriver = makeSqlDriver
      const isDamage = error.includes('malformed')
      const warnings = next.openWarnings.join()
      expect(next.storage).equals('file')
      expect(warnings.includes('cannot drop outdated edits')).equals(!isDamage)
      expect(warnings.includes('recreating a damaged')).equals(isDamage)
      expect(next.savedEdits.has('w', 'a')).equals(!isDamage)
      await next.close()
    }
  })

  it('does not warn about a list that reads while opening', async function () {
    const { io } = makeIo({ error: '', failures: 0 })
    const { disklet, makeSqlDriver } = io
    if (makeSqlDriver == null) throw new Error('No addon')
    const first = await openAccountDatabase(io, walletInfo)
    await first.savedEdits.note({ walletId: 'w', txid: 'a' })
    await first.close()

    let isBusy = true
    const check = (): void => {
      if (isBusy) throw new Error('EIO')
    }
    const next = await openAccountDatabase(
      {
        ...io,
        disklet: {
          ...disklet,
          async getData(path) {
            check()
            return await disklet.getData(path)
          },
          async getText(path) {
            check()
            return await disklet.getText(path)
          }
        },
        async makeSqlDriver(file, key) {
          isBusy = false
          return await makeSqlDriver(file, key)
        }
      },
      walletInfo
    )
    expect(next.openWarnings.join()).not.includes('saved edits')
    await next.close()
  })

  it('keeps a damaged file while its edits wait for the list', async function () {
    const { io, deleted } = makeIo({ error: '', failures: 0 })
    const { disklet, makeSqlDriver } = io
    if (makeSqlDriver == null) throw new Error('No addon')
    const first = await openAccountDatabase(io, walletInfo)
    await first.driver.exec([
      {
        sql: `INSERT INTO tx_meta (wallet_id, txid, doc) VALUES
                ('w', 'unsaved', jsonb('{"tokens":{},"fileDirty":true}'))`
      }
    ])
    await first.savedEdits.note({ walletId: 'w', txid: 'other' })
    await first.close()

    // From here on, neither the file nor the list ever gets better:
    const check = (path: string): void => {
      if (path === savedPath) throw new Error('EIO')
    }
    const broken: EdgeInternalIo = {
      ...io,
      disklet: {
        ...disklet,
        async getData(path) {
          check(path)
          return await disklet.getData(path)
        },
        async getText(path) {
          check(path)
          return await disklet.getText(path)
        }
      },
      async makeSqlDriver(file, key) {
        const driver = await makeSqlDriver(file, key)
        if (file !== name || deleted.includes(name)) return driver
        let queries = 0
        return {
          ...driver,
          async query(sql, params) {
            if (++queries > 1) return await driver.query(sql, params)
            throw new Error('database disk image is malformed')
          }
        }
      }
    }
    for (let i = 1; i <= savedEditsConfig.maxFailures; ++i) {
      const isLast = i === savedEditsConfig.maxFailures
      const next = await openAccountDatabase(broken, walletInfo)
      expect(next.storage).equals(isLast ? 'file' : 'temporary')
      expect(deleted.includes(name)).equals(isLast)
      expect(next.savedEdits.isKnown('w', 'unsaved')).equals(isLast)
      expect(next.openWarnings.join()).includes(
        isLast ? 'may replace newer ones: 1' : 'wait for it: 1'
      )
      expect(await next.driver.query('SELECT txid FROM tx_meta')).deep.equals([
        { txid: 'unsaved' }
      ])
      await next.close()
    }
  })

  it('removes the file of a deleted account at logout', async function () {
    const { io, deleted } = makeIo({ error: '', failures: 0 })
    const ai = { props: { io, log: fakeLog().log } }
    await openAccountDatabaseOnce(ai, walletInfo, 'login0')
    deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(deleted, 'the file is still in use').deep.equals([])

    closeAccountDatabase(ai, 'login0')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(deleted).deep.equals([name])
  })

  it('removes that file even from a login that was not using it', async function () {
    for (const failures of [1, Infinity]) {
      const { io, deleted } = makeIo({ error: 'disk is full', failures })
      if (failures === Infinity) {
        io.makeSqlDriver = async () => {
          throw new Error('disk is full')
        }
      }
      const ai = { props: { io, log: fakeLog().log } }
      const database = await openAccountDatabaseOnce(ai, walletInfo, 'login0')
      expect(database?.storage).not.equals('file')
      deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
      expect(deleted).does.not.include(name)
      closeAccountDatabase(ai, 'login0')
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(deleted).includes(name)
    }
  })

  it('removes that file at once if the account has logged out', async function () {
    const { io, deleted } = makeIo({ error: '', failures: 0 })
    const { log, errors } = fakeLog()
    const ai = { props: { io, log } }
    await openAccountDatabaseOnce(ai, walletInfo, 'login0')

    // The server takes a moment to delete the login, and the user leaves:
    closeAccountDatabase(ai, 'login0')
    deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(deleted).deep.equals([name])
    expect(errors).deep.equals([])

    io.deleteSqlDatabase = async () => {
      throw new Error('Operation not permitted')
    }
    deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(errors.join()).includes('Operation not permitted')
  })

  it('removes the saved edits along with that file', async function () {
    const cases = [
      { storage: 'file', failures: 0 },
      { storage: 'temporary', failures: 1 },
      { storage: 'none', failures: Infinity }
    ]
    // A list that will not read has two more files beside it:
    const pendingPath = `savedEdits/${name}.pending.json`
    const failuresPath = `savedEdits/${name}.failures.json`
    for (const { storage, failures } of cases) {
      for (const isLoggedOut of [false, true]) {
        const { io } = makeIo({ error: 'disk is full', failures })
        await io.disklet.setText(savedPath, '')
        const { getData, getText } = io.disklet
        io.disklet.getData = async path => {
          if (path === savedPath) throw new Error('EIO')
          return await getData(path)
        }
        io.disklet.getText = async path => {
          if (path === savedPath) throw new Error('EIO')
          return await getText(path)
        }
        if (storage === 'none') {
          io.makeSqlDriver = async () => {
            throw new Error('disk is full')
          }
        }
        const { log, errors } = fakeLog()
        const ai = { props: { io, log } }
        const database = await openAccountDatabaseOnce(ai, walletInfo, 'login0')
        if (database == null) throw new Error('The account logged out')
        expect(database.storage).equals(storage)
        const { ownSavedEdits = database.savedEdits } = database
        await ownSavedEdits.note({ walletId: 'wallet', txid: 'a' })
        const other = 'savedEdits/other.json'
        await io.disklet.setText(other, '')
        expect(await io.disklet.list('savedEdits')).has.keys(
          savedPath,
          pendingPath,
          failuresPath,
          other
        )

        // The server can finish deleting the login before or after a logout:
        if (isLoggedOut) closeAccountDatabase(ai, 'login0')
        deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
        if (!isLoggedOut) closeAccountDatabase(ai, 'login0')
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(
          await io.disklet.list('savedEdits'),
          `${storage}, logged out first: ${String(isLoggedOut)}`
        ).deep.equals({ [other]: 'file' })
        expect(errors).deep.equals([])
      }
    }
  })

  it('removes the saved edits when the database will not go', async function () {
    for (const failing of ['close', 'delete', 'delete after a logout']) {
      const { io } = makeIo({ error: '', failures: 0 })
      const { log, errors } = fakeLog()
      const ai = { props: { io, log } }
      const database = await openAccountDatabaseOnce(ai, walletInfo, 'login0')
      if (database == null) throw new Error('The account logged out')
      await database.savedEdits.note({ walletId: 'wallet', txid: 'a' })
      const fail = async (): Promise<never> => {
        throw new Error('Operation not permitted')
      }
      if (failing === 'close') database.close = fail
      else io.deleteSqlDatabase = fail

      const isLoggedOut = failing === 'delete after a logout'
      if (isLoggedOut) closeAccountDatabase(ai, 'login0')
      deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
      if (!isLoggedOut) closeAccountDatabase(ai, 'login0')
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(await io.disklet.list('savedEdits'), failing).deep.equals({})
      expect(errors.join(), failing).includes('Operation not permitted')
    }
  })

  it('says so if neither the file nor its saved edits go', async function () {
    const { io } = makeIo({ error: '', failures: 0 })
    io.deleteSqlDatabase = async () => {
      throw new Error('Operation not permitted')
    }
    const { log, errors } = fakeLog()
    const ai = { props: { io, log } }
    await openAccountDatabaseOnce(ai, walletInfo, 'login0')
    io.disklet.delete = async () => {
      throw new Error('Read only')
    }
    deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
    closeAccountDatabase(ai, 'login0')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(errors).has.lengthOf(2)
    expect(errors.join()).includes('Operation not permitted')
    expect(errors.join()).includes('Read only')
  })

  it('logs a file it could not remove at logout', async function () {
    const { io } = makeIo({ error: '', failures: 0 })
    io.deleteSqlDatabase = async () => {
      throw new Error('Operation not permitted')
    }
    const { log, errors } = fakeLog()
    const ai = { props: { io, log } }
    await openAccountDatabaseOnce(ai, walletInfo, 'login0')
    deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
    closeAccountDatabase(ai, 'login0')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(errors.length).equals(1)
    expect(errors[0]).includes('Operation not permitted')
  })

  it('carries unsaved metadata into a temporary file when a rebuild fails', async function () {
    const { io } = makeIo({ error: '', failures: 0 })
    const database = await openAccountDatabase(io, walletInfo)
    await database.driver.exec([
      {
        sql: `INSERT INTO tx_meta (wallet_id, txid, doc) VALUES
                ('w', 'unsaved', jsonb('{"tokens":{},"fileDirty":true}'))`
      }
    ])
    await database.close()

    // The file opens, turns out to be damaged, and cannot be made again:
    const { makeSqlDriver } = io
    if (makeSqlDriver == null) throw new Error('No addon')
    let opens = 0
    io.makeSqlDriver = async (file, key) => {
      if (file !== name) return await makeSqlDriver(file, key)
      if (++opens > 1) throw new Error('database or disk is full')
      const driver = await makeSqlDriver(file, key)
      let queries = 0
      return {
        ...driver,
        async query(sql, params) {
          if (++queries > 1) return await driver.query(sql, params)
          throw new Error('database disk image is malformed')
        }
      }
    }
    const next = await openAccountDatabase(io, walletInfo)
    expect(opens).equals(2)
    expect(next.storage).equals('temporary')
    expect(String(next.openError)).includes('disk is full')
    expect(next.openWarnings.join()).includes('1 metadata edits rescued')
    expect(await next.driver.query('SELECT txid FROM tx_meta')).deep.equals([
      { txid: 'unsaved' }
    ])
    await next.close()

    // The damaged file is gone, and so is the temporary one, but not the edit.
    // While the device will not read it, the account's own file has to wait:
    const rescuedPath = `savedEdits/${name}.rescued.json`
    expect(await io.disklet.getText(rescuedPath)).not.includes('unsaved')
    io.makeSqlDriver = makeSqlDriver
    const { disklet } = io
    const readTxids = async (io: EdgeInternalIo): Promise<unknown[]> => {
      const database = await openAccountDatabase(io, walletInfo)
      const out = await database.driver.query('SELECT txid FROM tx_meta')
      await database.close()
      return [database.storage, ...out]
    }
    const check = (path: string): void => {
      if (path === rescuedPath) throw new Error('EIO')
    }
    const unread: EdgeInternalIo = {
      ...io,
      disklet: {
        ...disklet,
        async getData(path) {
          check(path)
          return await disklet.getData(path)
        },
        async getText(path) {
          check(path)
          return await disklet.getText(path)
        }
      }
    }
    expect(await readTxids(unread)).deep.equals(['temporary'])
    const copy = await disklet.getText(rescuedPath)
    for (let i = 0; i < 2; ++i) {
      expect(await readTxids(io)).deep.equals(['file', { txid: 'unsaved' }])
      expect(await disklet.list(rescuedPath)).deep.equals({})
    }

    // A file that is there has the rows already, so it need not wait:
    await disklet.setText(rescuedPath, copy)
    expect(await readTxids(unread)).deep.equals(['file', { txid: 'unsaved' }])
    expect(await disklet.getText(rescuedPath)).equals(copy)
    expect(await readTxids(io)).deep.equals(['file', { txid: 'unsaved' }])

    // It does not wait for good, nor for a copy that means nothing:
    for (const [broken, text, waits] of [
      [unread, copy, savedEditsConfig.maxFailures - 1],
      [io, '{"torn', 0]
    ] as const) {
      await io.deleteSqlDatabase?.(name)
      await disklet.setText(rescuedPath, text)
      for (let i = 0; i < waits; ++i) {
        expect(await readTxids(broken)).deep.equals(['temporary'])
      }
      expect(await readTxids(broken)).deep.equals(['file'])
      expect(await disklet.list('savedEdits')).deep.equals({})
    }
  })

  it('knows damage from other failures', function () {
    expect(
      isDamagedDatabaseError(new Error('database disk image is malformed'))
    ).equals(true)
    expect(isDamagedDatabaseError(new Error('file is not a database'))).equals(
      true
    )
    expect(isDamagedDatabaseError(new Error('database is locked'))).equals(
      false
    )

    // One bad value inside a healthy file is no reason to delete the file:
    expect(isDamagedDatabaseError(new Error('malformed JSON'))).equals(false)
  })
})

describe('account database handle', function () {
  const walletInfo = fakeStorageWallet(0x21)

  /** An io whose opens wait for `release`, over real in-memory drivers. */
  function gatedIo(): {
    ai: { props: { io: EdgeInternalIo; log: EdgeLog } }
    drivers: EdgeSqlDriver[]
    closed: EdgeSqlDriver[]
    release: () => void
  } {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const drivers: EdgeSqlDriver[] = []
    const closed: EdgeSqlDriver[] = []
    const io: any = {
      disklet: makeMemoryDisklet({ '/logins/user.json': '{}' }),
      async makeSqlDriver() {
        await gate
        const driver = makeMemorySqlDriver()
        const close = driver.close
        driver.close = async () => {
          closed.push(driver)
          await close()
        }
        drivers.push(driver)
        return driver
      }
    }
    return {
      ai: { props: { io, log: fakeLog().log } },
      drivers,
      closed,
      release
    }
  }

  it('opens once however many ask', async function () {
    const { ai, release } = gatedIo()
    const a = openAccountDatabaseOnce(ai, walletInfo, 'login0')
    const b = openAccountDatabaseOnce(ai, walletInfo, 'login0')
    expect(a).equals(b)
    release()
    const database = await a
    expect(database).not.equals(null)
    expect(getAccountDatabase(ai, 'login0')).equals(database)
    closeAccountDatabase(ai, 'login0')
  })

  it('throws for an account whose database is not open', async function () {
    const { ai, release } = gatedIo()
    expect(() => getAccountDatabase(ai, 'login0')).throws(
      'Account database is not open'
    )

    // Still opening is not open either:
    const opening = openAccountDatabaseOnce(ai, walletInfo, 'login0')
    expect(() => getAccountDatabase(ai, 'login0')).throws(
      'Account database is not open'
    )
    expect(findAccountDatabase(ai, 'login0')).equals(undefined)
    release()
    await opening
    expect(findAccountDatabase(ai, 'login0')).not.equals(undefined)
    closeAccountDatabase(ai, 'login0')
    expect(findAccountDatabase(ai, 'login0')).equals(undefined)
  })

  it('closes what it opened when the account logged out meanwhile', async function () {
    const { ai, drivers, closed, release } = gatedIo()
    const opening = openAccountDatabaseOnce(ai, walletInfo, 'login0')
    closeAccountDatabase(ai, 'login0')
    release()

    expect(await opening).equals(null)
    expect(drivers.length).greaterThan(0)
    expect(closed).includes(drivers[0])
    expect(() => getAccountDatabase(ai, 'login0')).throws(
      'Account database is not open'
    )
  })

  it('keeps each context to its own accounts', async function () {
    const one = gatedIo()
    const two = gatedIo()
    one.release()
    two.release()
    const a = await openAccountDatabaseOnce(one.ai, walletInfo, 'login0')
    const b = await openAccountDatabaseOnce(two.ai, walletInfo, 'login0')

    // Both contexts count their logins from zero:
    expect(a).not.equals(b)
    expect(getAccountDatabase(one.ai, 'login0')).equals(a)
    expect(getAccountDatabase(two.ai, 'login0')).equals(b)
    closeAccountDatabase(one.ai, 'login0')
    closeAccountDatabase(two.ai, 'login0')
  })
})

/** The error a promise rejects with, failing if it resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then(
    () => {
      throw new Error('Expecting this promise to reject')
    },
    (error: unknown) => error
  )
}
