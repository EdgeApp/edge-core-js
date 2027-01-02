import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  checkWalletType,
  classifyWalletType,
  fixWalletInfo,
  mergeKeyInfos,
  mergeStoredKeyInfos
} from '../../../src/core/login/keys'
import { allPlugins } from '../../fake/fake-plugins'

const ID_1 = 'PPptx6SBfwGXM+FZURMvYnsOfHpIKZBbqXTCbYmFd44='
const ID_2 = 'y14MYFMP6vnip2hUBP7aqB6Ut0d4UNqHV9a/2vgE9eQ='

describe('classifyWalletType', function () {
  const { fakecoin } = allPlugins
  const plugins = { fakecoin }
  const invalid = 'Invalid wallet type'

  it('classifies types', function () {
    const cases: Array<[string, string]> = [
      ['wallet:fakecoin', 'currency'],
      ['wallet:tulipcoin', 'unsupported'],
      ['wallet:', 'unsupported'],
      ['', 'reserved'],
      ['account:repo:co.airbitz.wallet', 'reserved'],
      ['account-repo:co.airbitz.wallet', 'reserved'],
      ['account-repo:', 'reserved'],
      ['example-vault', 'storage'],
      ['accounting', 'storage'],
      ['my vault & more/größe 金庫', 'storage'],
      ['constructor', 'storage'],
      ['x'.repeat(100), 'storage'],
      ['🔑'.repeat(100), 'storage'],
      ['x'.repeat(101), 'malformed'],
      ['wallet:' + 'x'.repeat(100), 'malformed'],
      ['a\u0000b', 'malformed'],
      ['a\nb', 'malformed'],
      ['a\u007fb', 'malformed'],
      ['a\u0085b', 'malformed'],
      ['a\u061cb', 'malformed'],
      ['a\u200eb', 'malformed'],
      ['a\u202eb', 'malformed'],
      ['a\u2066b', 'malformed']
    ]
    for (const [type, kind] of cases) {
      expect(classifyWalletType(plugins, type), JSON.stringify(type)).equals(
        kind
      )
    }
  })

  it('refuses types that cannot be used', function () {
    expect(checkWalletType(plugins, 'wallet:fakecoin')).equals('currency')
    expect(checkWalletType(plugins, 'example-vault')).equals('storage')
    expect(() => checkWalletType(plugins, 'account:x')).throws(invalid)
    expect(() => checkWalletType(plugins, 'a\nb')).throws(invalid)
    expect(() => checkWalletType(plugins, 'wallet:tulipcoin')).throws(
      'Cannot find a currency plugin for wallet type wallet:tulipcoin'
    )
  })
})

describe('mergeKeyInfos', function () {
  it('merge separate keys', function () {
    const key1 = { id: ID_1, type: 'foo', keys: { a: 1 } }
    const key2 = { id: ID_2, type: 'bar', keys: { a: 2 } }
    const out = mergeKeyInfos([key1, key2])

    expect(out.length).equals(2)
    expect(out[0]).deep.equals(key1)
    expect(out[1]).deep.equals(key2)
  })

  it('merge overlapping keys', function () {
    const key1 = { id: ID_1, type: 'foo', keys: { a: 1 } }
    const key2 = { id: ID_1, type: 'foo', keys: { b: 2 } }
    const key3 = { id: ID_1, type: 'foo', keys: { a: 1, b: 2 } }
    const out = mergeKeyInfos([key1, key2])

    expect(out.length).equals(1)
    expect(out[0]).deep.equals(key3)
    expect(key1.keys).deep.equals({ a: 1 })
    expect(key2.keys).deep.equals({ b: 2 })
  })

  it('merge conflicting types', function () {
    expect(() =>
      mergeKeyInfos([
        { id: ID_1, type: 'foo', keys: { a: 1 } },
        { id: ID_1, type: 'bar', keys: { b: 2 } }
      ])
    ).throws('Key integrity violation')
  })

  it('merge conflicting keys', function () {
    expect(() =>
      mergeKeyInfos([
        { id: ID_1, type: 'foo', keys: { a: 1 } },
        { id: ID_1, type: 'foo', keys: { a: 2 } }
      ])
    ).throws('Key integrity violation')
  })

  it('merge equal nested publicKeys objects', function () {
    const publicKeys = {
      publicKeys: { bip49: 'ypub1', bip84: 'zpub1' }
    }
    const key1 = {
      id: ID_1,
      type: 'wallet:bitcoin',
      keys: {
        syncKey: 'sync',
        dataKey: 'data',
        publicKeys: { ...publicKeys }
      }
    }
    const key2 = {
      id: ID_1,
      type: 'wallet:bitcoin',
      keys: {
        syncKey: 'sync',
        dataKey: 'data',
        publicKeys: { ...publicKeys }
      }
    }
    const out = mergeKeyInfos([key1, key2])
    expect(out.length).equals(1)
    expect(out[0].keys.publicKeys).deep.equals(publicKeys)

    // Different ones do not merge:
    const key3 = {
      ...key2,
      keys: { ...key2.keys, publicKeys: { publicKeys: { bip49: 'ypub2' } } }
    }
    expect(() => mergeKeyInfos([key1, key3])).throws('Key integrity violation')
  })
})

describe('mergeStoredKeyInfos', function () {
  it('keeps the first of two keys that disagree', function () {
    const viewOnly = { id: ID_1, type: 'foo', keys: { a: 1 } }
    const errors: unknown[] = []
    const out = mergeStoredKeyInfos(
      [
        viewOnly,
        { id: ID_1, type: 'foo', keys: { a: 2, secret: 'hidden' } },
        { id: ID_1, type: 'bar', keys: { a: 1 } },
        { id: 'AAAA', type: 'foo', keys: {} },
        { id: '?', type: 'foo', keys: {} },
        { id: ID_1, type: 'foo', keys: { a: 1, b: 2 } }
      ],
      error => errors.push(error)
    )
    expect(out).deep.equals([{ id: ID_1, type: 'foo', keys: { a: 1, b: 2 } }])
    expect(viewOnly.keys).deep.equals({ a: 1 })
    expect(errors.length).equals(4)
    expect(errors.map(String).join()).not.includes('hidden')
  })
})

describe('fixWalletInfo', function () {
  it('handles legacy keys', function () {
    expect(
      fixWalletInfo({
        id: 'id',
        keys: { bitcoinKey: 'bitcoinKey' },
        type: 'wallet:bitcoin'
      })
    ).deep.equals({
      id: 'id',
      keys: { bitcoinKey: 'bitcoinKey', format: 'bip32' },
      type: 'wallet:bitcoin'
    })

    expect(
      fixWalletInfo({
        id: 'id',
        keys: { bitcoinKey: 'bitcoinKey' },
        type: 'wallet:bitcoin-bip44-testnet'
      })
    ).deep.equals({
      id: 'id',
      keys: { bitcoinKey: 'bitcoinKey', format: 'bip44', coinType: 1 },
      type: 'wallet:bitcoin-testnet'
    })
  })

  it('leaves modern formats unchanged', function () {
    expect(
      fixWalletInfo({
        id: 'id',
        keys: { bitcoinKey: 'bitcoinKey', format: 'bip32' },
        type: 'wallet:bitcoin'
      })
    ).deep.equals({
      id: 'id',
      keys: { bitcoinKey: 'bitcoinKey', format: 'bip32' },
      type: 'wallet:bitcoin'
    })

    expect(
      fixWalletInfo({
        id: 'id',
        keys: {
          bitcoinKey: 'bitcoinKey',
          format: 'bip44',
          coinType: 145 // Split from BCH
        },
        type: 'wallet:bitcoin'
      })
    ).deep.equals({
      id: 'id',
      keys: { bitcoinKey: 'bitcoinKey', format: 'bip44', coinType: 145 },
      type: 'wallet:bitcoin'
    })
  })
})
