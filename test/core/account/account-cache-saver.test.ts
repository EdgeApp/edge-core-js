import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'

import {
  AccountCacheSaver,
  accountCacheSaverConfig,
  makeAccountCacheSaver
} from '../../../src/core/account/account-cache-saver'
import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { prepareDatabase } from '../../../src/core/db/db-open'
import { makeMemorySqlDriver } from '../../../src/io/node/node-sql-driver'
import { EdgeToken } from '../../../src/types/types'
import { snooze } from '../../../src/util/snooze'
import { fakeCurrencyPlugin } from '../../fake/fake-currency-plugin'
import { waitFor } from '../db/db-fixtures'

/**
 * The saver on its own, with an account whose state each test sets.
 *
 * What it does over a whole login is in `account-cache.test.ts`.
 */
describe('account cache saver', function () {
  const accountId = 'login0'
  const token: EdgeToken = {
    currencyCode: 'MINE',
    displayName: 'My Token',
    denominations: [{ multiplier: '10', name: 'MINE' }],
    networkLocation: { contractAddress: '0xBADF00D5' }
  }
  const builtinToken: EdgeToken = {
    ...token,
    currencyCode: 'TOKEN',
    denominations: [{ multiplier: '1000', name: 'TOKEN' }]
  }

  let driver: EdgeSqlDriver
  let input: any
  let saver: AccountCacheSaver

  function setAccountState(accountState: object): void {
    input.props = {
      ...input.props,
      accountState,
      state: { ...input.props.state, accounts: { [accountId]: accountState } }
    }
    saver.update()
  }

  beforeEach(async function () {
    accountCacheSaverConfig.throttleMs = 10
    driver = makeMemorySqlDriver()
    await prepareDatabase(driver)
    input = {
      props: {
        accountId,
        log: Object.assign(() => {}, { error() {}, warn() {} }),
        onError() {},
        state: {
          currency: { wallets: {} },
          plugins: { currency: { fakecoin: fakeCurrencyPlugin } }
        }
      }
    }
    saver = makeAccountCacheSaver(input, () => ({ changed() {}, driver }))
  })

  afterEach(async function () {
    accountCacheSaverConfig.onSave = undefined
    accountCacheSaverConfig.throttleMs = 5000
    saver.destroy()
    await driver.close()
  })

  it('saves a custom token once the builtin ones load', async function () {
    const readTokens = async (): Promise<unknown[]> =>
      await driver.query('SELECT token_id, multiplier, is_custom FROM token')
    let saves = 0
    accountCacheSaverConfig.onSave = () => {
      ++saves
    }
    const accountState = {
      activeWalletIds: [],
      allTokens: { fakecoin: { badf00d5: token } },
      builtinTokens: {},
      currencyWalletIds: [],
      customTokens: { fakecoin: { badf00d5: token } },
      customTokensLoaded: true,
      legacyWalletInfos: [],
      walletCacheImportFailed: false,
      walletInfos: {},
      walletStates: {},
      walletStatesLoaded: true
    }
    setAccountState(accountState)
    await waitFor(() => saves > 0, 'the first pass')
    await snooze(50)
    expect(await readTokens()).deep.equals([])

    // Nothing else about the account changes:
    setAccountState({
      ...accountState,
      allTokens: { fakecoin: { badf00d5: builtinToken } },
      builtinTokens: { fakecoin: { badf00d5: builtinToken } }
    })
    await waitFor(async () => (await readTokens()).length > 0, 'the token')
    expect(await readTokens()).deep.equals([
      { token_id: 'badf00d5', multiplier: '1000', is_custom: 1 }
    ])
  })
})
