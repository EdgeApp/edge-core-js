import { Bridgeable, bridgifyObject, emit, update } from 'yaob'

import { InternalStream, streamTxs } from '../../client-side'
import {
  EdgeAccountTxPage,
  EdgeAccountTxQuery,
  EdgeLocalSettings,
  EdgeTransactionStore,
  EdgeTransactionStoreEvents,
  EdgeTx
} from '../../types/types'
import { determineConfirmations } from '../currency/wallet/currency-wallet-callbacks'
import { ApiInput } from '../root-pixie'
import {
  EdgeAccountDatabase,
  findAccountDatabase,
  getAccountDatabase
} from './account-database'
import { writeDefaultIsoFiat } from './fiat-materialize'
import { queryTxPage, readTx, streamTxPages } from './tx-query'

/**
 * The account-wide transaction API.
 *
 * A `Bridgeable`, because on React Native this crosses the yaob bridge into
 * the GUI. That is also why the query surface is page-at-a-time rather than
 * an open cursor: a handle the reader holds would pin native resources across
 * arbitrary GUI code, and a bridge cannot promise to hear about its release.
 */
export class EdgeTransactionStoreApi
  extends Bridgeable<EdgeTransactionStore, EdgeTransactionStoreEvents>
  implements EdgeTransactionStore
{
  _ai: ApiInput
  _accountId: string
  _unsubscribe: (() => void) | undefined

  constructor(ai: ApiInput, accountId: string) {
    super()
    this._ai = ai
    this._accountId = accountId
  }

  /**
   * Starts forwarding change reports.
   *
   * Separate from the constructor because the database is opened after the
   * account API is built, and a listener attached to a database that is not
   * there yet would quietly never fire.
   */
  _watch(database: EdgeAccountDatabase): void {
    if (this._unsubscribe != null) return
    this._unsubscribe = database.onChanged(refs => {
      emit(this, 'transactionsChanged', refs)
    })
    database.fiatBackfill.onChange(backfilling => {
      update(this)
      emit(this, 'fiatBackfilling', backfilling)
    })
  }

  get _database(): EdgeAccountDatabase {
    // The API is only exposed once the database is open, so a throw here is
    // a logout racing a query rather than a missing capability:
    return getAccountDatabase(this._ai, this._accountId)
  }

  get localSettings(): EdgeLocalSettings {
    const database = findAccountDatabase(this._ai, this._accountId)
    return { defaultIsoFiat: database?.defaultIsoFiat }
  }

  get fiatBackfilling(): boolean {
    const database = findAccountDatabase(this._ai, this._accountId)
    return database?.fiatBackfill.get() ?? false
  }

  async changeLocalSettings(
    settings: Partial<EdgeLocalSettings>
  ): Promise<void> {
    const { defaultIsoFiat } = settings
    if (defaultIsoFiat == null) return

    const changed = await writeDefaultIsoFiat(
      this._database.driver,
      defaultIsoFiat
    )
    if (!changed) return

    this._database.defaultIsoFiat = defaultIsoFiat
    update(this)

    // Everything is blank now, so say so: a reader showing amounts needs to
    // stop showing the old currency's.
    const rows = await this._database.driver.query<{
      wallet_id: string
      txid: string
    }>('SELECT DISTINCT wallet_id, txid FROM tx_asset_idx')

    // Without a rate cache or a transaction there is no fill to wait for, and
    // nothing would wake the one that clears this:
    if (this._database.rateDriver != null && rows.length > 0) {
      this._database.fiatBackfill.set(true)
    }
    this._database.changed(
      rows.map(row => ({ walletId: row.wallet_id, txid: row.txid }))
    )
  }

  async queryTxs(query: EdgeAccountTxQuery): Promise<EdgeAccountTxPage> {
    const page = await queryTxPage(this._database.driver, query)
    this._addConfirmations(page.transactions)
    return page
  }

  /** Works out how confirmed each transaction is, from its wallet's height. */
  _addConfirmations(txs: EdgeTx[]): void {
    for (const tx of txs) {
      const wallet = this._ai.props.state.currency.wallets[tx.walletId]
      if (tx.chainStatus != null) {
        tx.confirmations = tx.chainStatus
      } else if (wallet != null) {
        tx.confirmations = determineConfirmations(
          tx,
          wallet.height,
          wallet.currencyInfo.requiredConfirmations
        )
      }
    }
  }

  readonly streamTxs = streamTxs

  async $internalStreamTxs(
    query: EdgeAccountTxQuery
  ): Promise<InternalStream<EdgeTx[]>> {
    const addConfirmations = (txs: EdgeTx[]): void =>
      this._addConfirmations(txs)
    const pages = streamTxPages(this._database.driver, query)
    return bridgifyObject({
      async next() {
        const { done = false, value = [] } = await pages.next()
        addConfirmations(value)
        return { done, value }
      }
    })
  }

  async getTx(walletId: string, txid: string): Promise<EdgeTx | undefined> {
    const tx = await readTx(this._database.driver, walletId, txid)
    if (tx != null) this._addConfirmations([tx])
    return tx
  }
}
