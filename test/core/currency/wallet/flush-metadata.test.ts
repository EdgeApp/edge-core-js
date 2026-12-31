import { expect } from 'chai'
import { describe, it } from 'mocha'

import { flushDirtyTxMeta } from '../../../../src/core/currency/wallet/currency-wallet-files'
import {
  closeAccountDatabase,
  openAccountDatabaseOnce
} from '../../../../src/core/db/account-database'

describe('flushDirtyTxMeta', function () {
  it('does nothing in a login with no storage', async function () {
    const bytes = Buffer.alloc(32, 7).toString('base64')
    const accountWalletInfo = {
      id: bytes,
      type: 'account-repo:co.airbitz.wallet',
      keys: { dataKey: bytes, syncKey: bytes }
    }
    // A platform with no SQL binding:
    const input: any = {
      props: {
        io: { random: (size: number) => new Uint8Array(size) },
        walletId: 'wallet',
        walletState: { accountId: 'login0' }
      }
    }
    const database = await openAccountDatabaseOnce(
      input,
      accountWalletInfo,
      'login0'
    )
    try {
      expect(database?.storage).equals('none')
      // Every query is refused, so asking one would reject:
      await flushDirtyTxMeta(input, () => {})
    } finally {
      closeAccountDatabase(input, 'login0')
    }
  })
})
