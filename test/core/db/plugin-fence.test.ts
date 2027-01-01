import { expect } from 'chai'
import { readFileSync } from 'fs'
import { describe, it } from 'mocha'
import { join } from 'path'

import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { prepareDatabase } from '../../../src/core/db/db-open'
import { ensureOwnerPrefix } from '../../../src/core/db/plugin-tables'
import {
  EdgeTableHandle,
  makeTxDatabase
} from '../../../src/core/db/tx-database-api'
import { saveTxs } from '../../../src/core/db/tx-writer'
import { makeMemorySqlDriver } from '../../../src/io/node/node-sql-driver'
import { EdgeTableSpec, EdgeTx, EdgeTxDatabase } from '../../../src/types/types'
import { expectRejection } from '../../expect-rejection'

/**
 * The plugin fence.
 *
 * `runSql` is the one place a plugin's own text reaches SQLite, so it is the
 * one place the authorizer has to hold. Everything here is the negative case:
 * what a plugin cannot do, checked by trying it.
 *
 * The policy is compiled into the native shim, which is why these tests run
 * against the real amalgamation rather than a simulation -- a fence that
 * worked in a mock and not on device would be worse than none.
 */

const WALLET_A = Buffer.alloc(32, 0x11).toString('base64')
const WALLET_B = Buffer.alloc(32, 0x22).toString('base64')

const spec: EdgeTableSpec = {
  version: 1,
  tables: { utxo: { key: ['id'], indexes: { byTxid: { paths: ['$.txid'] } } } }
}

function makeTx(walletId: string, txid: string): EdgeTx {
  return {
    walletId,
    txid,
    pluginId: 'bitcoin',
    date: '2024-06-01T12:00:00.000Z',
    blockHeight: 800000,
    isSend: true,
    nativeAmounts: new Map([[null, '-100']]),
    networkFees: new Map([[null, '10']]),
    ourReceiveAddresses: [],
    memos: [],
    tokenData: new Map()
  }
}

/** Plugin text with nothing spliced into it. */
function asTemplate(sql: string): TemplateStringsArray {
  return Object.assign([sql], { raw: [sql] })
}

interface Fixture {
  driver: EdgeSqlDriver
  a: EdgeTxDatabase
  b: EdgeTxDatabase
  prefixB: string
}

async function setup(): Promise<Fixture> {
  const driver = makeMemorySqlDriver()
  await prepareDatabase(driver)

  const make = async (walletId: string): Promise<[EdgeTxDatabase, string]> => {
    const prefix = await ensureOwnerPrefix(
      driver,
      'wallet',
      walletId,
      'bitcoin'
    )
    const db = makeTxDatabase({
      driver,
      walletId,
      pluginId: 'bitcoin',
      prefix
    })
    // The real flow: an engine gets its handle, then declares its tables.
    await db.defineTables(spec)
    return [db, prefix]
  }

  const [a] = await make(WALLET_A)
  const [b, prefixB] = await make(WALLET_B)

  await saveTxs(driver, [makeTx(WALLET_A, 'mine'), makeTx(WALLET_B, 'theirs')])
  await a.putRows([{ table: 'utxo', rows: [{ id: 'ua', txid: 'mine' }] }])
  await b.putRows([{ table: 'utxo', rows: [{ id: 'ub', txid: 'theirs' }] }])

  return { driver, a, b, prefixB }
}

describe('plugin SQL fence', function () {
  it('reads its own tables', async function () {
    const { driver, a } = await setup()
    try {
      const rows = await a.runSql<{ doc: string }>`
        SELECT json(doc) AS doc FROM ${a.utxo}`
      expect(rows.length).equals(1)
      expect(JSON.parse(rows[0].doc).id).equals('ua')
    } finally {
      await driver.close()
    }
  })

  it('joins its tables to its own transactions', async function () {
    const { driver, a } = await setup()
    try {
      // The reason `runSql` exists: this is one round trip, where looking up
      // each output's transaction would be one per output.
      const rows = await a.runSql<{ txid: string }>`
        SELECT t.txid FROM ${a.tx_chain} t
          JOIN ${a.utxo} u ON u.doc ->> '$.txid' = t.txid
         WHERE t.block_height > ${1}`
      expect(rows.map(row => row.txid)).deep.equals(['mine'])
    } finally {
      await driver.close()
    }
  })

  it('sees only its own wallet through the scoped view', async function () {
    const { driver, a } = await setup()
    try {
      // Both transactions are in `tx_chain`; the view shows one. The wallet
      // never comes from the plugin's SQL, so there is nothing to get wrong.
      expect(
        await driver.query('SELECT count(*) AS n FROM tx_chain')
      ).deep.equals([{ n: 2 }])

      const rows = await a.runSql<{ txid: string }>`
        SELECT txid FROM ${a.tx_chain}`
      expect(rows.map(row => row.txid)).deep.equals(['mine'])
    } finally {
      await driver.close()
    }
  })

  it('cannot name the base transaction table', async function () {
    const { driver, a } = await setup()
    try {
      await expectRejection(a.runSql`SELECT * FROM tx_chain`)
      await expectRejection(a.runSql`SELECT * FROM tx_meta`)
      await expectRejection(a.runSql`SELECT * FROM tx_asset_idx`)
      await expectRejection(a.runSql`SELECT * FROM wallet`)
      await expectRejection(a.runSql`SELECT * FROM tx_aside`)
      await expectRejection(a.runSql`DELETE FROM tx_aside`)
    } finally {
      await driver.close()
    }
  })

  it('cannot reach another wallet tables', async function () {
    const { driver, a, b, prefixB } = await setup()
    try {
      // A real handle naming wallet B's table, which is the strongest form
      // of the attack: the authorizer compares the prefix against the scope
      // rather than trusting the handle it was given.
      const forged = new EdgeTableHandle(`${prefixB}utxo`)
      await expectRejection(a.runSql`SELECT * FROM ${forged}`)

      // ...and the same table is readable by the wallet that owns it, so the
      // denial above is about the scope and not about the name:
      expect(
        (await b.runSql<{ key: string }>`SELECT key FROM ${b.utxo}`).length
      ).equals(1)
    } finally {
      await driver.close()
    }
  })

  it('reads the token table but cannot write it', async function () {
    const { driver, a } = await setup()
    try {
      await driver.exec([
        {
          sql: `INSERT INTO token (plugin_id, token_id, currency_code, multiplier)
                VALUES ('bitcoin', '', 'BTC', '100000000')`
        }
      ])

      // Plugins need currency codes and denominations, so this one table is
      // readable -- and only readable. A plugin that could rewrite a
      // multiplier could change what every amount in the account appears to
      // be worth.
      expect(
        await a.runSql<{ currency_code: string }>`
          SELECT currency_code FROM token`
      ).deep.equals([{ currency_code: 'BTC' }])

      await expectRejection(a.runSql`UPDATE token SET multiplier = '1'`)
      await expectRejection(a.runSql`DELETE FROM token`)
    } finally {
      await driver.close()
    }
  })

  it('cannot see the account settings', async function () {
    const { driver, a } = await setup()
    try {
      // Which currency the user picked is the account's business, not a
      // plugin's -- and the deny here comes from the policy's default rather
      // than from a rule about this table, which is the property worth
      // holding onto as the schema grows.
      await expectRejection(a.runSql`SELECT value FROM setting`)
      await expectRejection(
        a.runSql`INSERT INTO setting (key, value) VALUES ('x', 'y')`
      )
    } finally {
      await driver.close()
    }
  })

  it('cannot discover what exists', async function () {
    const { driver, a } = await setup()
    try {
      // The catalog names every other table, so reading it would defeat the
      // point of not being able to name them.
      await expectRejection(a.runSql`SELECT name FROM sqlite_schema`)
      await expectRejection(a.runSql`SELECT name FROM sqlite_master`)
    } finally {
      await driver.close()
    }
  })

  it('cannot reach the codec', async function () {
    const { driver, a } = await setup()
    try {
      // Not a scoping slip -- a plugin that can rekey the file owns the
      // account's entire local cache.
      await expectRejection(a.runSql`PRAGMA key = "x'00'"`)
      await expectRejection(a.runSql`PRAGMA cipher`)
      await expectRejection(a.runSql`PRAGMA journal_mode`)
    } finally {
      await driver.close()
    }
  })

  /*
   * SQLite tells the fence which view or trigger is behind each table it
   * reads, and passes a `WITH` name the same way. The filter of a write
   * through the view also runs under the view's name. Neither may count as
   * the core reading on the plugin's behalf.
   */
  const laundered = [
    'WITH x AS (SELECT * FROM tx_chain) SELECT * FROM x',
    'WITH tx_chain_scoped AS (SELECT * FROM tx_chain) SELECT * FROM tx_chain_scoped',
    'WITH tx_chain_ins_idx AS (SELECT * FROM tx_meta) SELECT * FROM tx_chain_ins_idx',
    'WITH tx_chain_scoped AS (SELECT * FROM wallet) SELECT * FROM tx_chain_scoped',
    'WITH x AS (SELECT name FROM sqlite_schema) SELECT * FROM x',
    'WITH x AS (SELECT * FROM "main"."TX_CHAIN") SELECT * FROM x',
    'WITH x AS (SELECT * FROM tx_search_fts_idx) SELECT * FROM x',
    'WITH x AS (SELECT name FROM pragma_table_list) SELECT * FROM x',
    'WITH tx_chain_scoped AS (SELECT edge_wallet() AS w) SELECT * FROM tx_chain_scoped',
    'DELETE FROM tx_chain_scoped WHERE EXISTS (SELECT 1 FROM tx_chain)',
    'DELETE FROM tx_chain_scoped WHERE EXISTS (SELECT 1 FROM wallet)',
    'UPDATE tx_chain_scoped SET doc = doc WHERE EXISTS (SELECT 1 FROM tx_meta)',
    'DELETE FROM tx_chain_scoped WHERE EXISTS (SELECT 1 FROM sqlite_schema)',
    'DELETE FROM tx_chain_scoped RETURNING (SELECT count(*) FROM wallet)',
    'UPDATE tx_chain_scoped SET doc = doc RETURNING (SELECT doc FROM tx_chain)'
  ]
  for (const sql of laundered) {
    it(`refuses ${sql}`, async function () {
      const { driver, a } = await setup()
      try {
        await expectRejection(a.runSql(asTemplate(sql)))
        expect(
          await driver.query('SELECT count(*) AS n FROM tx_chain')
        ).deep.equals([{ n: 2 }])
      } finally {
        await driver.close()
      }
    })
  }

  it('trusts the triggers the schema has, and no others', async function () {
    // The native side holds its own list of the core's triggers. One missing
    // from it would refuse a plugin's writes, and an extra one would be a
    // name a plugin could borrow.
    const source = readFileSync(
      join(__dirname, '../../../android/src/main/cpp/edge-sql.c'),
      'utf8'
    )
    const start = source.indexOf('gCoreTriggers[] = {')
    const list = source.slice(start, source.indexOf('};', start))
    const trusted = [...list.matchAll(/"(\w+)"/g)].map(match => match[1])

    const { driver } = await setup()
    try {
      const rows = await driver.query<{ name: string }>(
        `SELECT name FROM sqlite_schema WHERE type = 'trigger'`
      )
      expect(trusted).to.have.members(rows.map(row => row.name))
    } finally {
      await driver.close()
    }
  })

  it('refuses another wallet table inside a WITH', async function () {
    const { driver, a, prefixB } = await setup()
    try {
      const forged = new EdgeTableHandle(`${prefixB}utxo`)
      await expectRejection(
        a.runSql`WITH x AS (SELECT * FROM ${forged}) SELECT * FROM x`
      )
      await expectRejection(
        a.runSql`DELETE FROM ${a.tx_chain}
                  WHERE EXISTS (SELECT 1 FROM ${forged})`
      )
    } finally {
      await driver.close()
    }
  })

  it('allows a WITH over what the plugin may read', async function () {
    const { driver, a } = await setup()
    try {
      expect(
        await a.runSql<{ txid: string }>`
          WITH mine AS (
            SELECT t.txid FROM ${a.tx_chain} t
              JOIN ${a.utxo} u ON u.doc ->> '$.txid' = t.txid
          )
          SELECT txid FROM mine`
      ).deep.equals([{ txid: 'mine' }])

      // A write's filter may read the plugin's own tables too:
      await a.runSql`
        DELETE FROM ${a.tx_chain}
         WHERE txid IN (SELECT doc ->> '$.txid' FROM ${a.utxo})`
      expect(await driver.query('SELECT txid FROM tx_chain')).deep.equals([
        { txid: 'theirs' }
      ])
    } finally {
      await driver.close()
    }
  })

  it('refuses a second statement rather than dropping it', async function () {
    const { driver, a } = await setup()
    try {
      await expectRejection(
        a.runSql`SELECT 1; DELETE FROM ${a.utxo}`,
        'Error: a query is one statement, and this has more after it'
      )
      expect(await a.runSql`SELECT 1 AS n; -- done`).deep.equals([{ n: 1 }])
    } finally {
      await driver.close()
    }
  })

  it('cannot attach another file', async function () {
    const { driver, a } = await setup()
    try {
      await expectRejection(a.runSql`ATTACH DATABASE ':memory:' AS other`)
    } finally {
      await driver.close()
    }
  })

  it('cannot create schema that would launder access', async function () {
    const { driver, a } = await setup()
    try {
      // A view or trigger over a base table would read it on the plugin's
      // behalf, and `arg4` handling means the core trusts its own schema.
      await expectRejection(
        a.runSql`CREATE VIEW sneaky AS SELECT * FROM tx_chain`
      )
      await expectRejection(a.runSql`CREATE TABLE mine (a TEXT)`)
      await expectRejection(a.runSql`DROP TABLE tx_chain`)
    } finally {
      await driver.close()
    }
  })

  it('cannot open its own transaction', async function () {
    const { driver, a } = await setup()
    try {
      // A batch is already one transaction; an open one would span statements
      // the core did not compose.
      await expectRejection(a.runSql`BEGIN`)
      await expectRejection(a.runSql`SAVEPOINT s`)
    } finally {
      await driver.close()
    }
  })

  it('cannot read back the scope it is fenced by', async function () {
    const { driver, a } = await setup()
    try {
      // The view and its triggers call this on the plugin's behalf; the
      // plugin's own SQL may not.
      await expectRejection(a.runSql`SELECT edge_wallet()`)
    } finally {
      await driver.close()
    }
  })

  it('cannot reach what the search index reaches on its behalf', async function () {
    const { driver, a } = await setup()
    try {
      // Both are allowed only while a statement that passed the fence runs,
      // for the index's own use. Named by the plugin, they are refused.
      await expectRejection(a.runSql`PRAGMA data_version`)
      await expectRejection(a.runSql`SELECT * FROM tx_search_fts_idx_data`)
      await expectRejection(a.runSql`SELECT * FROM tx_search_fts_idx_config`)
    } finally {
      await driver.close()
    }
  })

  it('writes its own transactions through the view', async function () {
    const { driver, a } = await setup()
    try {
      await a.runSql`
        INSERT INTO ${a.tx_chain} (txid, doc)
        VALUES (${'fresh'}, jsonb(${JSON.stringify({
          walletId: 'ignored',
          txid: 'fresh',
          pluginId: 'bitcoin',
          date: '2024-06-02T00:00:00.000Z',
          blockHeight: 1,
          isSend: false,
          nativeAmounts: { '': '5' },
          networkFees: {},
          ourReceiveAddresses: [],
          memos: [],
          tokenData: {}
        })}))`

      // The trigger substituted the handle's wallet, whatever the document
      // said -- and the index followed inside the same statement.
      expect(
        await driver.query(
          `SELECT wallet_id FROM tx_chain WHERE txid = 'fresh'`
        )
      ).deep.equals([{ wallet_id: WALLET_A }])
      expect(
        await driver.query(
          `SELECT wallet_id FROM tx_asset_idx WHERE txid = 'fresh'`
        )
      ).deep.equals([{ wallet_id: WALLET_A }])
    } finally {
      await driver.close()
    }
  })

  it('merges a second insert the way a saved transaction merges', async function () {
    const { driver, a } = await setup()
    try {
      const base = {
        date: '2024-06-02T00:00:00.000Z',
        blockHeight: 1,
        isSend: false,
        ourReceiveAddresses: [],
        memos: []
      }
      const savedAction = {
        actionType: 'fiat',
        orderId: 'order',
        isEstimate: false,
        fiatPlugin: { providerId: 'p', providerDisplayName: 'P' },
        fiatAsset: { fiatCurrencyCode: 'iso:USD', fiatAmount: '1' },
        cryptoAsset: { pluginId: 'bitcoin', tokenId: null },
        payinAddress: 'address'
      }
      const insert = async (doc: object): Promise<void> => {
        await a.runSql`
          INSERT INTO ${a.tx_chain} (txid, doc)
          VALUES (${'fresh'}, jsonb(${JSON.stringify(doc)}))`
      }
      await insert({
        ...base,
        chainStatus: 'dropped',
        signedTx: 'signed',
        nativeAmounts: { '': '5' },
        networkFees: { '': '1' },
        tokenData: { 'a.b"c': { metadata: { name: 'Alice' } } }
      })
      await insert({
        ...base,
        blockHeight: 2,
        savedAction,
        nativeAmounts: { 'a.b"c': '7' },
        networkFees: {},
        tokenData: { 'a.b"c': { assetAction: { assetActionType: 'swap' } } }
      })

      const [row] = await driver.query<{ doc: string }>(
        `SELECT json(doc) AS doc FROM tx_chain WHERE txid = 'fresh'`
      )
      const doc = JSON.parse(row.doc)
      // A null inside an action is a value, not a request to delete the key:
      expect(doc.savedAction).deep.equals(savedAction)
      expect(doc.blockHeight).equals(2)
      expect(doc.signedTx).equals('signed')
      // A report without a verdict takes the last one away:
      expect(doc).not.has.property('chainStatus')
      expect(doc.nativeAmounts).deep.equals({ '': '5', 'a.b"c': '7' })
      expect(doc.networkFees).deep.equals({ '': '1' })
      expect(doc.tokenData).deep.equals({
        'a.b"c': {
          metadata: { name: 'Alice' },
          assetAction: { assetActionType: 'swap' }
        }
      })
      expect(doc.walletId).equals(WALLET_A)
    } finally {
      await driver.close()
    }
  })

  it('cannot write another wallet transaction through the view', async function () {
    const { driver, a } = await setup()
    try {
      await a.runSql`
        UPDATE ${a.tx_chain} SET doc = jsonb('{"blockHeight":999}')
         WHERE txid = ${'theirs'}`

      // The view had no such row to update, so nothing happened -- rather
      // than the update reaching wallet B:
      const rows = await driver.query<{ block_height: number }>(
        `SELECT block_height FROM tx_chain WHERE txid = 'theirs'`
      )
      expect(rows[0].block_height).equals(800000)
    } finally {
      await driver.close()
    }
  })

  it('binds interpolated values rather than splicing them', async function () {
    const { driver, a } = await setup()
    try {
      // Everything that is not a table handle becomes a parameter, so a
      // plugin cannot build SQL out of a value it controls.
      const attack = "' OR 1=1 --"
      const rows = await a.runSql<{ txid: string }>`
        SELECT txid FROM ${a.tx_chain} WHERE txid = ${attack}`
      expect(rows).deep.equals([])
    } finally {
      await driver.close()
    }
  })

  it('leaves the core unfenced once the call is over', async function () {
    const { driver, a } = await setup()
    try {
      await expectRejection(a.runSql`SELECT * FROM tx_chain`)

      // The core has to be able to read its own tables afterwards, or one
      // failed plugin query would wedge the account:
      expect(
        await driver.query('SELECT count(*) AS n FROM tx_chain')
      ).deep.equals([{ n: 2 }])
    } finally {
      await driver.close()
    }
  })

  it('keeps the driver own plumbing out of the fence', async function () {
    const { driver, a } = await setup()
    try {
      // The driver prepares its parameter binding against `json_each`, and
      // the authorizer cannot tell that apart from the caller's SQL. Passing
      // parameters at all is the test.
      const rows = await a.runSql<{ txid: string }>`
        SELECT txid FROM ${a.tx_chain} WHERE block_height > ${1}`
      expect(rows.map(row => row.txid)).deep.equals(['mine'])
    } finally {
      await driver.close()
    }
  })

  it('reaches the search index on a connection that has not yet', async function () {
    // A fresh connection, where nothing has touched the full-text index. The
    // delete fires its trigger, and connecting the index reads its shadow
    // tables -- which must not be the plugin's statement doing it.
    const driver = makeMemorySqlDriver()
    try {
      await prepareDatabase(driver)
      const prefix = await ensureOwnerPrefix(
        driver,
        'wallet',
        WALLET_A,
        'bitcoin'
      )
      const a = makeTxDatabase({
        driver,
        walletId: WALLET_A,
        pluginId: 'bitcoin',
        prefix
      })
      await a.runSql`DELETE FROM ${a.tx_chain}`
    } finally {
      await driver.close()
    }
  })

  it('runs nothing else inside the fence', async function () {
    const { driver, a } = await setup()
    try {
      // Started together, the core's batch lands in the queue between the
      // fence going on and the plugin's query -- unless the fence and the
      // query are one unit. A batch opens a transaction, which the fence
      // refuses.
      await Promise.all([
        a.runSql`SELECT count(*) AS n FROM ${a.utxo}`,
        driver.batch([{ sql: 'SELECT 1' }]),
        a.runSql`SELECT count(*) AS n FROM ${a.utxo}`,
        saveTxs(driver, [makeTx(WALLET_A, 'later')])
      ])
    } finally {
      await driver.close()
    }
  })

  it('files a document under its own wallet and plugin', async function () {
    const { driver, a } = await setup()
    try {
      const forged = JSON.stringify({
        walletId: WALLET_B,
        pluginId: 'monero',
        txid: 'other',
        blockHeight: 5
      })
      await a.runSql`
        INSERT INTO ${a.tx_chain} (txid, doc)
        VALUES (${'mine'}, jsonb(${forged}))`
      const inserted = await a.getTxs({ txids: ['mine'] })
      expect(inserted[0].blockHeight).equals(5)

      const replacement = JSON.stringify({
        ...makeTx(WALLET_B, 'other'),
        pluginId: 'monero',
        nativeAmounts: { '': '9' },
        networkFees: {},
        tokenData: {}
      })
      await a.runSql`
        UPDATE ${a.tx_chain} SET doc = jsonb(${replacement})
         WHERE txid = ${'mine'}`
      const [updated] = await a.getTxs({ txids: ['mine'] })
      expect(updated.nativeAmounts.get(null)).equals('9')

      for (const tx of [inserted[0], updated]) {
        expect(tx.walletId).equals(WALLET_A)
        expect(tx.pluginId).equals('bitcoin')
        expect(tx.txid).equals('mine')
      }
    } finally {
      await driver.close()
    }
  })

  it('stops a query that would never finish', async function () {
    this.timeout(30000)
    const { driver, a } = await setup()
    try {
      const rows: unknown[] = []
      for (let i = 0; i < 500; ++i) rows.push({ id: `u${i}`, txid: 'mine' })
      await a.putRows([{ table: 'utxo', rows }])
      const error: unknown = await a.runSql`
        SELECT count(*) AS n
          FROM ${a.utxo} a, ${a.utxo} b, ${a.utxo} c, ${a.utxo} d
         WHERE a.key || b.key || c.key || d.key = ${'x'}`.then(
        () => undefined,
        error => error
      )
      expect(String(error)).includes('too much work')

      // The connection still works, for the plugin and for the core:
      expect(await a.runSql`SELECT count(*) AS n FROM ${a.utxo}`).deep.equals([
        { n: 501 }
      ])
      await saveTxs(driver, [makeTx(WALLET_A, 'later')])
    } finally {
      await driver.close()
    }
  })

  it('stops a query that would return too much', async function () {
    const { driver, a } = await setup()
    try {
      await expectRejection(
        a.runSql`SELECT hex(zeroblob(${60 * 1024 * 1024})) AS big`
      )
      // The core's own limit is back afterwards:
      expect(
        await driver.query('SELECT length(zeroblob(70000000)) AS n')
      ).deep.equals([{ n: 70000000 }])
    } finally {
      await driver.close()
    }
  })

  it('refuses a value too large to bind', async function () {
    this.timeout(15000)
    const { driver, a } = await setup()
    try {
      // Dropping the value would run the query with a NULL in its place:
      const error: unknown = await a.runSql`
        SELECT ${'x'.repeat(65 * 1024 * 1024)} IS NULL AS lost`.then(
        rows => rows,
        error => error
      )
      expect(String(error)).includes('too big')
      expect(await a.runSql`SELECT ${'x'} AS x`).deep.equals([{ x: 'x' }])
    } finally {
      await driver.close()
    }
  })

  it('refuses an answer with too many rows', async function () {
    this.timeout(30000)
    const { driver, a } = await setup()
    const max = 200000
    try {
      const seed: unknown[] = []
      for (let i = 0; i < 500; ++i) seed.push({ id: `u${i}`, txid: 'mine' })
      await a.putRows([{ table: 'utxo', rows: seed }])

      const read = async (limit: number): Promise<unknown[]> =>
        await a.runSql`
          SELECT 1 AS x FROM ${a.utxo} a, ${a.utxo} b LIMIT ${limit}`
      expect((await read(max)).length).equals(max)
      const error: unknown = await read(max + 1).then(
        () => undefined,
        error => error
      )
      expect(String(error)).includes('too many rows')

      // A refused write leaves nothing behind:
      const refused: unknown = await a.runSql`
        INSERT INTO ${a.utxo} (key, doc)
        SELECT a.key || b.key, jsonb('{}') FROM ${a.utxo} a, ${a.utxo} b
         LIMIT ${max + 1} RETURNING 1 AS x`.then(
        () => undefined,
        error => error
      )
      expect(String(refused)).includes('too many rows')
      expect(await a.runSql`SELECT count(*) AS n FROM ${a.utxo}`).deep.equals([
        { n: 501 }
      ])

      // The core has no such limit:
      const rows = await driver.query(
        `WITH RECURSIVE c(n) AS (
           SELECT 1 UNION ALL SELECT n + 1 FROM c LIMIT ?
         ) SELECT n FROM c`,
        [max + 1]
      )
      expect(rows.length).equals(max + 1)
    } finally {
      await driver.close()
    }
  })

  it('undoes a write whose answer is too large', async function () {
    const { driver, a } = await setup()
    try {
      const error: unknown = await a.runSql`
        INSERT INTO ${a.utxo} (key, doc)
        VALUES (${'one'}, jsonb('{}')), (${'two'}, jsonb('{}'))
        RETURNING hex(zeroblob(${20 * 1024 * 1024})) AS big`.then(
        () => undefined,
        error => error
      )
      expect(String(error)).includes('too much data')
      expect(await a.runSql`SELECT count(*) AS n FROM ${a.utxo}`).deep.equals([
        { n: 1 }
      ])
    } finally {
      await driver.close()
    }
  })

  it('cannot call a function that is not plain SQL', async function () {
    const { driver, a } = await setup()
    const calls = [
      `sqlite3mc_config('cipher')`,
      `sqlite3mc_config('sqlcipher', 'hmac_check', 0)`,
      `sqlite3mc_codec_data('cipher_salt')`,
      `sqlite3mc_version()`,
      `sqlite_version()`,
      `sqlite_compileoption_get(0)`,
      `sqlite_log(1, 'x')`,
      `last_insert_rowid()`,
      `total_changes()`,
      `fts5_source_id()`
    ]
    const split = (before: string, after: string): TemplateStringsArray =>
      Object.assign([before, after], { raw: [before, after] })
    try {
      const allowed: string[] = []
      const attempt = async (
        name: string,
        query: Promise<unknown>
      ): Promise<void> => {
        const error: unknown = await query.then(
          () => undefined,
          error => error
        )
        if (!String(error).includes('not authorized')) {
          allowed.push(`${name}: ${String(error)}`)
        }
      }
      for (const call of calls) {
        await attempt(
          `read ${call}`,
          a.runSql(asTemplate(`SELECT ${call} AS x`))
        )
        // The filter of a write through the view compiles under the view's
        // own name:
        for (const table of [a.utxo, a.tx_chain]) {
          const name = table === a.utxo ? 'table' : 'view'
          await attempt(
            `delete ${name} ${call}`,
            a.runSql(split('DELETE FROM ', ` WHERE ${call} IS NOT 'x'`), table)
          )
          await attempt(
            `update ${name} ${call}`,
            a.runSql(split('UPDATE ', ` SET doc = jsonb_array(${call})`), table)
          )
        }
      }
      expect(allowed).deep.equals([])
    } finally {
      await driver.close()
    }
  })

  it('can call the functions plain SQL needs', async function () {
    const { driver, a } = await setup()
    try {
      const rows = await a.runSql`
        SELECT count(*) AS n, max(t.block_height) AS height,
               json_extract(json(t.doc), '$.txid') AS txid,
               upper(substr(t.txid, 1, 2)) AS start,
               coalesce(NULL, round(1.5), abs(-1)) AS number,
               t.txid LIKE 'mi%' AS matches,
               date(0, 'unixepoch') AS day
          FROM ${a.tx_chain} t`
      expect(rows).deep.equals([
        {
          n: 1,
          height: 800000,
          txid: 'mine',
          start: 'MI',
          number: 2,
          matches: 1,
          day: '1970-01-01'
        }
      ])
      expect(
        await a.runSql`
          SELECT row_number() OVER (ORDER BY key) AS n FROM ${a.utxo}`
      ).deep.equals([{ n: 1 }])
    } finally {
      await driver.close()
    }
  })

  it('refuses a table named after part of the handle', async function () {
    const { driver, a } = await setup()
    try {
      for (const name of ['getRows', 'saveTxs', 'toString', 'tx_chain']) {
        const before = a[name]
        let error: unknown
        await a
          .defineTables({ version: 2, tables: { [name]: { key: ['id'] } } })
          .catch((e: unknown) => (error = e))
        expect(String(error), name).includes('is already part of the database')
        expect(a[name], name).equals(before)
      }
      await a.defineTables(spec)
    } finally {
      await driver.close()
    }
  })
})
