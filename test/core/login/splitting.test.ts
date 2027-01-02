import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { describe, it } from 'mocha'

import {
  resumeEcxProtection,
  saveEcxProtectionPending
} from '../../../src/core/login/ecx-protection'
import { fixWalletInfo } from '../../../src/core/login/keys'
import { makeSplitWalletInfo } from '../../../src/core/login/splitting'
import { EdgeCurrencyWallet } from '../../../src/index'

describe('splitWalletInfo', function () {
  it('handles bitcoin to bitcoin cash', function () {
    expect(
      makeSplitWalletInfo(
        fixWalletInfo({
          id: 'MPo9EF5krFQNYkxn2I0elOc0XPbs2x7GWjSxtb5c1WU=',
          type: 'wallet:bitcoin',
          keys: {
            bitcoinKey: '6p2cW62FeO1jQrbex/oTJ8R856bEnpZqPYxiRYV4fL8=',
            dataKey: 'zm6w4Q0mNpeZJXrhYRoXiiV2xgONxvmq2df42/2M40A=',
            syncKey: 'u8EIdKgxEG8j7buEt96Mq9usQ+k='
          }
        }),
        'wallet:bitcoincash'
      )
    ).deep.equals({
      id: 'SEsXNQxGL/D+8/vsBHJgwf7bAK6/OyR2BfescT7u/i4=',
      type: 'wallet:bitcoincash',
      keys: {
        bitcoincashKey: '6p2cW62FeO1jQrbex/oTJ8R856bEnpZqPYxiRYV4fL8=',
        dataKey: 'zm6w4Q0mNpeZJXrhYRoXiiV2xgONxvmq2df42/2M40A=',
        syncKey: 'w3AiUfoTk8vQfAwPayHy/sJDH7E=',
        format: 'bip32'
      }
    })
  })

  it('handles bitcoin cash to bitcoin', function () {
    expect(
      makeSplitWalletInfo(
        {
          id: 'MPo9EF5krFQNYkxn2I0elOc0XPbs2x7GWjSxtb5c1WU=',
          type: 'wallet:bitcoincash',
          keys: {
            bitcoincashKey: '6p2cW62FeO1jQrbex/oTJ8R856bEnpZqPYxiRYV4fL8=',
            dataKey: 'zm6w4Q0mNpeZJXrhYRoXiiV2xgONxvmq2df42/2M40A=',
            syncKey: 'u8EIdKgxEG8j7buEt96Mq9usQ+k=',
            format: 'bip44',
            coinType: 145
          }
        },
        'wallet:bitcoin'
      )
    ).deep.equals({
      id: 'SEsXNQxGL/D+8/vsBHJgwf7bAK6/OyR2BfescT7u/i4=',
      type: 'wallet:bitcoin',
      keys: {
        bitcoinKey: '6p2cW62FeO1jQrbex/oTJ8R856bEnpZqPYxiRYV4fL8=',
        dataKey: 'zm6w4Q0mNpeZJXrhYRoXiiV2xgONxvmq2df42/2M40A=',
        syncKey: 'w3AiUfoTk8vQfAwPayHy/sJDH7E=',
        format: 'bip44',
        coinType: 145
      }
    })
  })

  it('passes on public keys only without private ones', function () {
    const info = {
      id: 'MPo9EF5krFQNYkxn2I0elOc0XPbs2x7GWjSxtb5c1WU=',
      type: 'wallet:bitcoin',
      keys: {
        dataKey: 'zm6w4Q0mNpeZJXrhYRoXiiV2xgONxvmq2df42/2M40A=',
        syncKey: 'u8EIdKgxEG8j7buEt96Mq9usQ+k=',
        publicKeys: { bip49: 'ypub' }
      }
    }
    const viewOnly = makeSplitWalletInfo(info, 'wallet:bitcoincash')
    expect(viewOnly.keys.publicKeys).deep.equals({ bip49: 'ypub' })

    const spend = makeSplitWalletInfo(
      { ...info, keys: { ...info.keys, bitcoinKey: 'AAAA' } },
      'wallet:bitcoincash'
    )
    expect(spend.keys.publicKeys).equals(undefined)
    expect(spend.keys.bitcoincashKey).equals('AAAA')
  })
})

describe('ECX protection', function () {
  it('leaves wallets that cannot sign alone', async function () {
    const disklet = makeMemoryDisklet()
    const makeWallet = (canSign: boolean): EdgeCurrencyWallet => {
      const wallet: any = { canSign, disklet, id: 'test' }
      return wallet
    }
    const file = 'EcxProtection.json'
    await saveEcxProtectionPending(makeWallet(false))
    expect(await disklet.list()).deep.equals({})

    // A wallet that can sign starts waiting for its sync:
    await saveEcxProtectionPending(makeWallet(true))
    expect(await disklet.list()).deep.equals({ [file]: 'file' })
    let waits = 0
    const ai: any = {
      props: { log: { warn() {} } },
      async waitFor() {
        ++waits
        return false
      }
    }
    await resumeEcxProtection(ai, makeWallet(false))
    expect(waits).equals(0)
    await resumeEcxProtection(ai, makeWallet(true))
    expect(waits).equals(1)
  })
})
