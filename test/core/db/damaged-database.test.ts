import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  accountDatabaseKey,
  accountDatabaseName,
  closeAccountDatabase,
  deleteAccountDatabaseOnLogout,
  EdgeAccountDatabase,
  openAccountDatabase,
  openAccountDatabaseOnce
} from '../../../src/core/db/account-database'
import { EdgeInternalIo, EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { ensureOwnerPrefix } from '../../../src/core/db/plugin-tables'
import { makeTxDatabase } from '../../../src/core/db/tx-database-api'
import { makeTxWriteQueue } from '../../../src/core/db/tx-write-queue'
import { saveTxs } from '../../../src/core/db/tx-writer'
import { makeNodeSqlDriverFactory } from '../../../src/io/node/node-sql-driver'
import { EdgeWalletInfo } from '../../../src/types/types'
import { expectRejection } from '../../expect-rejection'
import { makeTx } from './db-fixtures'

/**
 * An account file whose pages are damaged past the ones an open reads.
 *
 * These run on real encrypted files with bytes flipped on disk, since how far
 * SQLite gets with one is the whole question.
 */

const PAGE_SIZE = 4096
const DAMAGE = 'database disk image is malformed'

const dataKey = Buffer.alloc(32, 0x41).toString('base64')
const walletInfo: EdgeWalletInfo = {
  id: Buffer.alloc(32, 9).toString('base64'),
  type: 'account-repo:co.airbitz.wallet',
  keys: { dataKey, syncKey: dataKey }
}
const name = accountDatabaseName(walletInfo.id)
const markPath = `damagedDatabases/${name}.txt`

describe('damaged account database', function () {
  this.timeout(15000)

  let path: string
  let file: string
  let io: EdgeInternalIo
  let deleted: string[]

  beforeEach(function () {
    path = mkdtempSync(join(tmpdir(), 'edge-damage-'))
    file = join(path, 'databases', `${name}.db`)
    deleted = []
    const factory = makeNodeSqlDriverFactory(path)
    const fake: any = {
      disklet: makeMemoryDisklet(),
      random: (bytes: number) => new Uint8Array(bytes).fill(5),
      makeSqlDriver: factory.makeSqlDriver,
      async deleteSqlDatabase(name: string) {
        deleted.push(name)
        await factory.deleteSqlDatabase?.(name)
      }
    }
    io = fake
  })

  afterEach(function () {
    rmSync(path, { force: true, recursive: true })
  })

  const hasMark = async (): Promise<boolean> =>
    await io.disklet.getText(markPath).then(
      () => true,
      () => false
    )

  /** Writes metadata that never reached the sync repo, over many pages. */
  async function addUnsavedMetadata(
    database: EdgeAccountDatabase,
    count: number
  ): Promise<void> {
    const notes = 'n'.repeat(300)
    await database.driver.batch(
      Array.from({ length: count }, (_, i) => ({
        sql: `INSERT INTO tx_meta (wallet_id, txid, doc)
              VALUES ('wallet', ?, jsonb(?))`,
        params: [
          `tx${i}`,
          JSON.stringify({ tokens: {}, fileDirty: true, notes })
        ]
      }))
    )
  }

  /** Flips a byte in each page, counted from one. */
  function damagePages(bytes: Buffer, pages: number[]): void {
    const copy = Buffer.from(bytes)
    for (const page of pages) copy[(page - 1) * PAGE_SIZE + 100] ^= 0xff
    writeFileSync(file, copy)
  }

  /** The pages a statement cannot do without, found by damaging each one. */
  async function pagesBehind(sql: string): Promise<number[]> {
    const bytes = readFileSync(file)
    const out: number[] = []
    for (let page = 2; page <= bytes.length / PAGE_SIZE; ++page) {
      damagePages(bytes, [page])
      // A page of the schema stops the file from opening at all:
      const driver = await openRaw().catch(() => undefined)
      if (driver == null) continue
      await driver.query(sql).catch(() => out.push(page))
      await driver.close()
    }
    writeFileSync(file, bytes)
    return out
  }

  async function openRaw(): Promise<EdgeSqlDriver> {
    if (io.makeSqlDriver == null) throw new Error('No addon')
    return await io.makeSqlDriver(name, accountDatabaseKey(walletInfo))
  }

  const readTxids = async (driver: EdgeSqlDriver): Promise<string[]> => {
    const rows = await driver.query<{ txid: string }>(
      'SELECT txid FROM tx_meta ORDER BY rowid'
    )
    return rows.map(row => row.txid)
  }

  /** A login that opens the file, then meets the damage in a query. */
  async function meetDamage(): Promise<void> {
    const database = await openAccountDatabase(io, walletInfo)
    expect(database.storage).equals('file')
    expect(database.openWarnings).deep.equals([])
    await expectRejection(
      database.driver.query('SELECT sum(length(doc)) FROM tx_chain'),
      `Error: ${DAMAGE}`
    )
    await database.close()
  }

  it('is rebuilt at the login after a query meets the damage', async function () {
    const database = await openAccountDatabase(io, walletInfo)
    await saveTxs(
      database.driver,
      Array.from({ length: 200 }, (_, i) => makeTx({ txid: `tx${i}` }))
    )
    await addUnsavedMetadata(database, 3)
    await database.close()
    const pages = await pagesBehind('SELECT sum(length(doc)) FROM tx_chain')
    damagePages(readFileSync(file), pages.slice(-1))

    await meetDamage()
    expect(deleted, 'the file was still in use').deep.equals([])
    expect(await hasMark()).equals(true)

    const next = await openAccountDatabase(io, walletInfo)
    expect(next.storage).equals('file')
    expect(next.openWarnings.join()).includes('3 metadata edits rescued')
    expect(deleted).deep.equals([name])
    expect(await readTxids(next.driver)).deep.equals(['tx0', 'tx1', 'tx2'])
    await saveTxs(next.driver, [makeTx({ txid: 'new' })])
    expect(
      await next.driver.query(
        'SELECT txid, length(doc) > 0 AS ok FROM tx_chain'
      )
    ).deep.equals([{ txid: 'new', ok: 1 }])
    await next.close()

    // Once is enough:
    expect(await hasMark()).equals(false)
    const last = await openAccountDatabase(io, walletInfo)
    expect(last.openWarnings).deep.equals([])
    expect(deleted).deep.equals([name])
    await last.close()
  })

  it('is marked when a plugin query meets the damage', async function () {
    const database = await openAccountDatabase(io, walletInfo)
    await saveTxs(
      database.driver,
      Array.from({ length: 200 }, (_, i) => makeTx({ txid: `tx${i}` }))
    )
    const prefix = await ensureOwnerPrefix(
      database.driver,
      'wallet',
      'wallet',
      'fakecoin'
    )
    await database.close()
    const pages = await pagesBehind('SELECT sum(length(doc)) FROM tx_chain')
    damagePages(readFileSync(file), pages.slice(-1))

    // An engine's own SQL reaches the file by another way than the core's:
    const damaged = await openAccountDatabase(io, walletInfo)
    const txDatabase = makeTxDatabase({
      driver: damaged.driver,
      walletId: 'wallet',
      pluginId: 'fakecoin',
      prefix
    })
    await expectRejection(
      txDatabase.runSql`SELECT sum(length(doc)) FROM ${txDatabase.tx_chain}`,
      `Error: ${DAMAGE}`
    )
    await damaged.close()
    expect(await hasMark()).equals(true)
  })

  it('is marked again when the rebuilt file is damaged too', async function () {
    let failing = false
    failStatements(sql =>
      failing && sql.includes('probe') ? DAMAGE : undefined
    )
    await (await openAccountDatabase(io, walletInfo)).close()
    await io.disklet.setText(markPath, '')

    const rebuilt = await openAccountDatabase(io, walletInfo)
    expect(deleted).deep.equals([name])
    expect(await hasMark()).equals(false)
    failing = true
    await expectRejection(
      rebuilt.driver.query('SELECT 1 AS probe'),
      `Error: ${DAMAGE}`
    )
    await rebuilt.close()
    expect(await hasMark()).equals(true)
  })

  it('rescues the metadata around the pages that are damaged', async function () {
    const count = 300
    const database = await openAccountDatabase(io, walletInfo)
    await saveTxs(
      database.driver,
      Array.from({ length: 200 }, (_, i) => makeTx({ txid: `chain${i}` }))
    )
    await addUnsavedMetadata(database, count)
    await database.close()
    const chainPages = await pagesBehind(
      'SELECT sum(length(doc)) FROM tx_chain NOT INDEXED'
    )
    // The first is the root, which every read goes through:
    const [, ...leaves] = await pagesBehind(
      'SELECT sum(length(doc)) FROM tx_meta NOT INDEXED'
    )
    expect(leaves.length).greaterThan(10)

    // One in the middle, and the last, which also says where the rows end:
    const lost = [leaves[5], leaves[leaves.length - 1]]
    damagePages(readFileSync(file), [...chainPages.slice(-1), ...lost])
    await meetDamage()

    const next = await openAccountDatabase(io, walletInfo)
    const txids = await readTxids(next.driver)
    expect(txids.length).lessThan(count)
    expect(txids.length).greaterThan(count - 40)
    expect(txids).includes('tx0')
    // Some from beyond the damage in the middle:
    expect(txids).includes('tx200')
    expect(next.openWarnings.join()).includes('cannot rescue all the metadata')
    await next.close()
  })

  it('is rebuilt even when no metadata can be read', async function () {
    const database = await openAccountDatabase(io, walletInfo)
    await addUnsavedMetadata(database, 100)
    await database.close()
    const pages = await pagesBehind(
      'SELECT sum(length(doc)) FROM tx_meta NOT INDEXED'
    )
    // Every page of the table, so each read there is fails:
    damagePages(readFileSync(file), pages)
    await io.disklet.setText(markPath, '')

    const next = await openAccountDatabase(io, walletInfo)
    expect(next.storage).equals('file')
    expect(await readTxids(next.driver)).deep.equals([])
    expect(next.openWarnings.join()).includes('0 metadata edits rescued')
    await next.close()
  })

  it('is rebuilt when nothing can say how many rows there were', async function () {
    const database = await openAccountDatabase(io, walletInfo)
    await addUnsavedMetadata(database, 100)
    await database.close()
    // The last row's id is in the table and in the index of its key:
    const pages = [
      ...(await pagesBehind(
        'SELECT sum(length(doc)) FROM tx_meta NOT INDEXED'
      )),
      ...(await pagesBehind(
        `SELECT max(rowid), count(txid)
           FROM tx_meta INDEXED BY sqlite_autoindex_tx_meta_1`
      ))
    ]
    damagePages(readFileSync(file), [...new Set(pages)])
    await io.disklet.setText(markPath, '')

    let reads = 0
    failStatements(sql => {
      if (sql.includes('rowid BETWEEN')) ++reads
      return undefined
    })
    const next = await openAccountDatabase(io, walletInfo)
    // The search gives up, where halving every range would take hours:
    expect(reads).equals(5000)
    expect(next.storage).equals('file')
    expect(await readTxids(next.driver)).deep.equals([])
    expect(next.openWarnings.join()).includes('0 metadata edits rescued')
    await next.close()
  })

  it('does not hold up the writes behind one that meets it', async function () {
    const database = await openAccountDatabase(io, walletInfo)
    await saveTxs(
      database.driver,
      Array.from({ length: 200 }, (_, i) => makeTx({ txid: `tx${i}` }))
    )
    await database.close()
    // A write to an old transaction reads its document:
    const pages = await pagesBehind(
      `SELECT length(doc) FROM tx_chain WHERE txid = 'tx0'`
    )
    damagePages(readFileSync(file), pages.slice(-1))

    const next = await openAccountDatabase(io, walletInfo)
    const errors: unknown[] = []
    const warnings: string[] = []
    const queue = makeTxWriteQueue({
      driver: next.driver,
      changed() {},
      onError: error => errors.push(error),
      warn: message => warnings.push(message),
      walletId: 'wallet'
    })
    const pushes = Promise.all([
      queue.push([makeTx({ txid: 'tx0' })]),
      queue.push([makeTx({ txid: 'tx0' })])
    ])
    expect(await queue.settled()).equals(false)
    await pushes
    expect(errors.map(String)).deep.equals([`Error: ${DAMAGE}`])
    expect(warnings.length).equals(1)
    queue.stop()
    await next.close()
    expect(await hasMark()).equals(true)
  })

  /** Makes statements on the account's file fail while `failing` says so. */
  function failStatements(failing: (sql: string) => string | undefined): void {
    const { makeSqlDriver } = io
    if (makeSqlDriver == null) throw new Error('No addon')
    io.makeSqlDriver = async (file, key) => {
      const driver = await makeSqlDriver(file, key)
      if (!file.startsWith(name)) return driver
      return {
        ...driver,
        async query(sql, params) {
          const message = failing(sql)
          if (message != null) throw new Error(message)
          return await driver.query(sql, params)
        }
      }
    }
  }

  it('is not blamed for other failures', async function () {
    let message = ''
    failStatements(sql => (sql.includes('probe') ? message : undefined))
    const database = await openAccountDatabase(io, walletInfo)
    for (const [text, sql] of [
      ['database is locked', 'SELECT 1 AS probe'],
      ['disk I/O error', 'SELECT 1 AS probe'],
      ['database or disk is full', 'SELECT 1 AS probe'],
      // Damage in the attached rate cache, which is another file:
      [DAMAGE, 'SELECT rate AS probe FROM rates.fiat_rate']
    ]) {
      message = text
      await expectRejection(database.driver.query(sql), `Error: ${text}`)
    }
    await database.close()
    expect(await hasMark()).equals(false)

    // Nor does a temporary file say anything about the account's own:
    const temporary = await openAccountDatabase(io, walletInfo, {
      temporary: true
    })
    message = DAMAGE
    await expectRejection(
      temporary.driver.query('SELECT 1 AS probe'),
      `Error: ${DAMAGE}`
    )
    await temporary.close()
    expect(await hasMark()).equals(false)
    expect(deleted).does.not.include(name)
  })

  it('stays while its metadata only cannot be read right now', async function () {
    const database = await openAccountDatabase(io, walletInfo)
    await addUnsavedMetadata(database, 3)
    await database.close()
    await io.disklet.setText(markPath, '')

    let busy = true
    failStatements(sql =>
      busy && sql.includes('tx_meta') ? 'database is locked' : undefined
    )
    const next = await openAccountDatabase(io, walletInfo)
    expect(next.storage).equals('temporary')
    expect(String(next.openError)).includes('database is locked')
    expect(deleted).does.not.include(name)
    await next.close()

    busy = false
    const last = await openAccountDatabase(io, walletInfo)
    expect(last.storage).equals('file')
    expect(await readTxids(last.driver)).deep.equals(['tx0', 'tx1', 'tx2'])
    await last.close()
  })

  it('takes its mark with it when the account is deleted', async function () {
    const log: any = Object.assign(() => {}, { warn() {}, error() {} })
    const ai = { props: { io, log } }
    await openAccountDatabaseOnce(ai, walletInfo, 'login0')
    await io.disklet.setText(markPath, '')
    deleteAccountDatabaseOnLogout(ai, 'login0', walletInfo)
    closeAccountDatabase(ai, 'login0')
    for (let i = 0; i < 100 && (await hasMark()); ++i) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    expect(await hasMark()).equals(false)
    expect(deleted).deep.equals([name])
  })
})
