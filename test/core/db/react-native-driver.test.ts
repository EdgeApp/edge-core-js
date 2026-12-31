import { expect } from 'chai'
import { describe, it } from 'mocha'

import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { UNKEYED_DATABASE_NAMES } from '../../../src/core/db/db-open'
import { makeReactNativeSqlDriverFactory } from '../../../src/io/react-native/react-native-sql-driver'
import { expectRejection } from '../../expect-rejection'

/**
 * The React Native driver, against a bridge that records what it is asked.
 *
 * Everything crosses as JSON text, so what matters here is the encoding and
 * that a handle is never used after it closes: the native side frees it.
 */
describe('React Native SQL driver', function () {
  async function setup(): Promise<{
    calls: unknown[][]
    driver: EdgeSqlDriver
  }> {
    const calls: unknown[][] = []
    const bridge: any = {
      async call(...args: unknown[]) {
        calls.push(args)
        return args[0] === 'sqlOpen' ? 7 : '[]'
      }
    }
    const { makeSqlDriver } = makeReactNativeSqlDriverFactory(bridge)
    const driver = await makeSqlDriver('name', new Uint8Array([1, 2, 3]))
    return { calls, driver }
  }

  it('encodes a key, statements and parameters', async function () {
    const { calls, driver } = await setup()
    await driver.query('SELECT ?', ['a', 1, null, true])
    await driver.query('SELECT 1')
    await driver.batch([{ sql: 'A', params: [1] }, { sql: 'B' }])

    expect(calls[0]).deep.equals(['sqlOpen', 'name', 'AQID'])
    const [, handle, sql, params] = calls[1]
    expect([handle, sql]).deep.equals([7, 'SELECT ?'])
    expect(JSON.parse(params as string)).deep.equals(['a', 1, null, true])
    expect(calls[2][3]).equals(undefined)
    expect(
      JSON.parse(calls[3][2] as string).map((row: any) => row.sql)
    ).deep.equals(['A', 'B'])
  })

  it('passes the fence of a plugin query in the order the bridge reads it', async function () {
    const { calls, driver } = await setup()
    const scope = { pluginId: 'bitcoin', walletPrefix: 'p_abc_' }
    await driver.queryScoped({ ...scope, walletId: 'W1' }, 'SELECT ?', [5])
    await driver.queryScoped({ ...scope, walletId: null }, 'SELECT 1')

    expect(calls.slice(1)).deep.equals([
      ['sqlQueryScoped', 7, 'bitcoin', 'p_abc_', 'W1', 'SELECT ?', '[5]'],
      ['sqlQueryScoped', 7, 'bitcoin', 'p_abc_', null, 'SELECT 1', undefined]
    ])
  })

  it('opens only the device-wide databases without a key', async function () {
    const opened: unknown[] = []
    const bridge: any = {
      async call(_method: string, name: string) {
        opened.push(name)
        return 7
      }
    }
    const { makeSqlDriver } = makeReactNativeSqlDriverFactory(bridge)
    await expectRejection(
      makeSqlDriver('account', new Uint8Array(0)),
      'Error: Refusing to open a database file without a key'
    )
    for (const name of UNKEYED_DATABASE_NAMES) {
      await makeSqlDriver(name, new Uint8Array(0))
    }
    expect(opened).deep.equals(UNKEYED_DATABASE_NAMES)
  })

  it('closes once, and refuses everything after', async function () {
    const { calls, driver } = await setup()
    await driver.close()
    await driver.close()
    expect(calls.map(call => call[0])).deep.equals(['sqlOpen', 'sqlClose'])
    for (const use of [
      async () => await driver.query('SELECT 1'),
      async () => await driver.exec([]),
      async () => await driver.batch([]),
      async () => await driver.attach('a', 'b'),
      async () =>
        await driver.queryScoped(
          { pluginId: 'a', walletPrefix: 'p_a_', walletId: null },
          'SELECT 1'
        )
    ]) {
      await expectRejection(use(), 'Error: This database is closed')
    }
    expect(calls.length).equals(2)
  })
})
