import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { buildReducer } from 'redux-keto'

import { RootAction } from '../../../../src/core/actions'
import { makeCurrencyWalletCallbacks } from '../../../../src/core/currency/wallet/currency-wallet-callbacks'
import {
  currencyWalletReducer,
  CurrencyWalletState,
  TxFileNames
} from '../../../../src/core/currency/wallet/currency-wallet-reducer'
import {
  closeAccountDatabase,
  openAccountDatabaseOnce
} from '../../../../src/core/db/account-database'
import { stopWalletTxWriteQueue } from '../../../../src/core/db/tx-write-queue'
import { hashStorageWalletFilename } from '../../../../src/core/storage/storage-selectors'
import { EdgeTransactionEvent } from '../../../../src/types/types'
import { fakeCurrencyPlugin } from '../../../fake/fake-currency-plugin'

/**
 * What an engine's report does to one wallet's Redux state, action by action,
 * since every action runs the reducers and pixies of all the wallets.
 */

const accountId = 'login0'
const walletId = 'wallet'
const dataKey = new Uint8Array(32).fill(7)

function makeRoot(): any {
  return {
    accounts: {
      [accountId]: {
        allTokens: {},
        alwaysEnabledTokenIds: {},
        pauseWallets: false,
        walletInfos: { [walletId]: {} }
      }
    },
    login: { walletInfos: { [walletId]: { type: 'wallet:fakecoin' } } },
    plugins: { currency: { fakecoin: fakeCurrencyPlugin } },
    storageWallets: { [walletId]: { paths: { dataKey } } }
  }
}

/** One wallet's reducer, with the parts of the root it looks at. */
function makeReducer(
  root: any
): (
  state: { wallet: CurrencyWalletState } | undefined,
  action: RootAction
) => { wallet: CurrencyWalletState } {
  // The types leave out the function that makes each child's `next`:
  const build: any = buildReducer
  return build(
    { wallet: currencyWalletReducer },
    (_next: unknown, children: { wallet: CurrencyWalletState }) => ({
      id: walletId,
      root,
      get self() {
        return children.wallet
      }
    })
  )
}

function makeEvent(txid: string, date: number): EdgeTransactionEvent {
  return {
    isNew: true,
    transaction: {
      blockHeight: 0,
      currencyCode: 'FAKE',
      date,
      isSend: false,
      memos: [],
      nativeAmount: '1',
      networkFee: '0',
      networkFees: [],
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId: null,
      txid,
      walletId
    }
  }
}

describe('engine reports', function () {
  const actions: RootAction[] = []
  let input: any

  beforeEach(async function () {
    actions.length = 0
    const root = makeRoot()
    const init: any = { type: 'UPDATE_NEXT' }
    const reducer = makeReducer(root)
    let state = reducer(undefined, init)
    root.currency = { wallets: { [walletId]: state.wallet } }
    input = {
      props: {
        dispatch(action: RootAction) {
          actions.push(action)
          state = reducer(state, action)
          root.currency.wallets[walletId] = state.wallet
          input.props.walletState = state.wallet
        },
        io: { random: (size: number) => new Uint8Array(size) },
        log: { warn() {} },
        // With no storage, no write gets anywhere:
        onError() {},
        state: root,
        walletId,
        walletState: state.wallet
      }
    }
    const key = Buffer.alloc(32, 7).toString('base64')
    await openAccountDatabaseOnce(
      input,
      {
        id: key,
        type: 'account-repo:co.airbitz.wallet',
        keys: { dataKey: key, syncKey: key }
      },
      accountId
    )
  })

  afterEach(function () {
    stopWalletTxWriteQueue(input.props.io, walletId)
    closeAccountDatabase(input, accountId)
  })

  it('names every transaction of a report in one action', function () {
    const callbacks = makeCurrencyWalletCallbacks(input)
    const events = [
      makeEvent('a', 1500000000),
      makeEvent('b', 1500000100),
      makeEvent('c', 1500000200)
    ]
    callbacks.onTransactions(events)

    const expected: TxFileNames = {}
    for (const { transaction } of events) {
      const { date, txid } = transaction
      const hash = hashStorageWalletFilename(input.props.state, walletId, txid)
      expected[hash] = { creationDate: date, fileName: `${date}-${hash}.json` }
    }
    expect(input.props.walletState.fileNames).deep.equals(expected)
    expect(actions.map(action => action.type)).deep.equals([
      'CURRENCY_WALLET_FILES_NAMED',
      'CURRENCY_ENGINE_CHANGED_TXS'
    ])

    // They have their names now, so another report names nothing:
    actions.length = 0
    callbacks.onTransactions([makeEvent('a', 1500000000)])
    expect(actions.map(action => action.type)).deep.equals([
      'CURRENCY_ENGINE_CHANGED_TXS'
    ])
  })

  it('keeps the oldest name of a transaction', function () {
    const { dispatch } = input.props
    const name = (creationDate: number, fileName: string): void => {
      dispatch({
        type: 'CURRENCY_WALLET_FILES_NAMED',
        payload: { txFileNames: { hash: { creationDate, fileName } }, walletId }
      })
    }
    const read = (): string => input.props.walletState.fileNames.hash.fileName

    name(200, 'first')
    expect(read()).equals('first')
    name(300, 'later')
    expect(read()).equals('first')
    name(100, 'earlier')
    expect(read()).equals('earlier')
  })
})
