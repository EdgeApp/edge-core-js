import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  asTransactionFile,
  TransactionAsset,
  TransactionFile
} from '../../../../src/core/currency/wallet/currency-wallet-cleaners'
import {
  addRowParts,
  mergeUnsavedFile
} from '../../../../src/core/currency/wallet/currency-wallet-files'
import { TxMetaEdits } from '../../../../src/core/db/meta-writer'

/**
 * Which of the user's words survive when an edit that never reached its file
 * meets the file another device has since synced.
 */

function makeFile(raw: object = {}): TransactionFile {
  return asTransactionFile({
    txid: 'a',
    internal: true,
    creationDate: 1500000000,
    currencies: {},
    tokens: {},
    ...raw
  })
}

/** Merges one asset's edited copy into its synced copy. */
function mergeAsset(
  synced: object,
  edited: object,
  fields: string[]
): TransactionAsset | undefined {
  const edits: TxMetaEdits = { tokens: { '': fields }, savedAction: false }
  return mergeUnsavedFile(
    makeFile({ tokens: { '': synced } }),
    makeFile({ tokens: { '': edited } }),
    edits
  )?.tokens.get(null)
}

describe('mergeUnsavedFile', function () {
  const theirs = {
    bizId: 1,
    category: 'Expense:Theirs',
    exchangeAmount: { 'iso:EUR': 3, 'iso:USD': 4 },
    name: 'Theirs',
    notes: 'Their notes'
  }
  const mine = {
    bizId: 2,
    category: 'Income:Mine',
    exchangeAmount: { 'iso:EUR': 5, 'iso:USD': 6 },
    name: 'Mine',
    notes: 'My notes'
  }

  it('takes whichever file there is', function () {
    const file = makeFile()
    expect(mergeUnsavedFile(undefined, undefined)).equals(undefined)
    expect(mergeUnsavedFile(file, undefined)).equals(file)
    expect(mergeUnsavedFile(undefined, file)).equals(file)
  })

  for (const field of ['bizId', 'category', 'name', 'notes'] as const) {
    it(`sets and clears an edited ${field}`, function () {
      const set = mergeAsset({ metadata: theirs }, { metadata: mine }, [field])
      expect(set?.metadata).deep.equals({ ...theirs, [field]: mine[field] })

      const cleared = mergeAsset({ metadata: theirs }, { metadata: {} }, [
        field
      ])
      expect(cleared?.metadata).deep.equals({ ...theirs, [field]: undefined })
    })
  }

  it('sets and clears an edited fiat amount', function () {
    const fields = ['exchangeAmount.iso:USD']
    const set = mergeAsset({ metadata: theirs }, { metadata: mine }, fields)
    expect(set?.metadata).deep.equals({
      ...theirs,
      exchangeAmount: { 'iso:EUR': 3, 'iso:USD': 6 }
    })

    const cleared = mergeAsset({ metadata: theirs }, { metadata: {} }, fields)
    expect(cleared?.metadata).deep.equals({
      ...theirs,
      exchangeAmount: { 'iso:EUR': 3 }
    })
  })

  it('sets an edited asset action', function () {
    const merged = mergeAsset(
      { assetAction: { assetActionType: 'swap' }, metadata: theirs },
      { assetAction: { assetActionType: 'stake' }, metadata: mine },
      ['assetAction']
    )
    expect(merged?.assetAction).deep.equals({ assetActionType: 'stake' })
    expect(merged?.metadata).deep.equals(theirs)
  })

  it('takes the saved action from the side that edited it', function () {
    const makeAction = (pluginId: string): object => ({
      savedAction: { actionType: 'stake', pluginId, stakeAssets: [] }
    })
    const merge = (savedAction: boolean): unknown =>
      mergeUnsavedFile(
        makeFile(makeAction('theirs')),
        makeFile(makeAction('mine')),
        { tokens: {}, savedAction }
      )?.savedAction
    expect(merge(true)).deep.includes({ pluginId: 'mine' })
    expect(merge(false)).deep.includes({ pluginId: 'theirs' })
  })

  it('puts a row with no list of edits on top as a whole', function () {
    const merged = mergeUnsavedFile(
      makeFile({
        currencies: { OLD: { metadata: { name: 'Old' } } },
        deviceDescription: 'tablet',
        secret: 'theirs',
        tokens: { '': { metadata: theirs }, theirs: { metadata: theirs } }
      }),
      makeFile({
        secret: 'mine',
        tokens: { '': { metadata: { name: 'Mine' } }, mine: { metadata: mine } }
      })
    )
    expect(merged?.secret).equals('mine')
    // The unsaved row says nothing about this one:
    expect(merged?.deviceDescription).equals('tablet')
    expect([...(merged?.currencies.keys() ?? [])]).deep.equals(['OLD'])
    expect(merged?.tokens.get(null)?.metadata).includes({
      name: 'Mine',
      notes: undefined
    })
    expect(merged?.tokens.get('theirs')?.metadata).deep.equals(theirs)
    expect(merged?.tokens.get('mine')?.metadata).deep.equals(mine)
  })
})

describe('addRowParts', function () {
  const savedAction = { actionType: 'stake', pluginId: 'mine', stakeAssets: [] }
  const row = makeFile({
    feeRateUsed: { satPerVByte: 1 },
    savedAction,
    secret: 'mine',
    tokens: {
      '': { metadata: { name: 'Mine' } },
      mine: { metadata: { name: 'My token' } }
    }
  })

  it('returns the same file when it has every part', function () {
    const file = makeFile({
      feeRateUsed: {},
      savedAction: { ...savedAction, pluginId: 'theirs' },
      secret: 'theirs',
      tokens: {
        '': { metadata: {} },
        mine: { metadata: {} },
        theirs: { metadata: {} }
      }
    })
    expect(addRowParts(file, row)).equals(file)
    expect(addRowParts(file, makeFile())).equals(file)
    expect(addRowParts(file, undefined)).equals(file)
  })

  it('adds only the missing parts', function () {
    const file = makeFile({
      feeRateUsed: { satPerVByte: 2 },
      tokens: { '': { metadata: { name: 'Theirs' } } }
    })
    const out = addRowParts(file, row)
    expect(out.feeRateUsed).deep.equals({ satPerVByte: 2 })
    expect(out.secret).equals('mine')
    expect(out.savedAction).deep.equals(row.savedAction)
    expect(out.tokens.get(null)?.metadata.name).equals('Theirs')
    expect(out.tokens.get('mine')?.metadata.name).equals('My token')
  })

  it('adds an asset when nothing else is missing', function () {
    const file = makeFile({ feeRateUsed: {}, savedAction, secret: 'theirs' })
    const out = addRowParts(file, row)
    expect([...out.tokens.keys()]).deep.equals([null, 'mine'])
    expect(out.secret).equals('theirs')
  })

  it('leaves the assets of a legacy file as they are', function () {
    const raw = {
      currencies: { ETH: { metadata: { name: 'Theirs' } } },
      feeRateUsed: {},
      savedAction,
      tokens: { mine: { metadata: {} } }
    }
    const file = makeFile({ ...raw, secret: 'theirs' })
    expect(addRowParts(file, row)).equals(file)

    // Other parts do not bring the row's copy of an asset along:
    const out = addRowParts(makeFile(raw), row)
    expect(out.secret).equals('mine')
    expect([...out.tokens.keys()]).deep.equals(['mine'])
  })
})
