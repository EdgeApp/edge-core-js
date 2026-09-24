import {
  EdgeAccountTxPage,
  EdgeBatchWrite,
  EdgePluginStore,
  EdgeScratchDatabase,
  EdgeTableKeys,
  EdgeTableQuery,
  EdgeTableRows,
  EdgeTableSpec,
  EdgeTx,
  EdgeTxDatabase
} from '../../types/types'
import { EdgeTxRef } from './account-database'
import { batchWrite } from './batch-write'
import { EdgeSqlDriver, EdgeSqlValue } from './db-driver'
import {
  findRows,
  getRows,
  putRows,
  putRowsIfAbsent,
  removeRows
} from './plugin-rows'
import { defineTables, tableName, TableOwner } from './plugin-tables'
import { MAX_LIMIT, queryTxPage } from './tx-query'
import { saveTxs } from './tx-writer'

/**
 * The handle an engine is given: its own tables and its own transactions,
 * and nothing else.
 */

/**
 * A table, as a plugin refers to one.
 *
 * A plugin never writes a table name. It writes `${db.address}`, and the core
 * resolves that against the call's scope -- so a plugin cannot spell another
 * wallet's table because it never spells any table.
 */
export class EdgeTableHandle {
  readonly sql: string

  constructor(sql: string) {
    this.sql = sql
  }

  toString(): string {
    return this.sql
  }
}

export interface TxDatabaseOptions {
  driver: EdgeSqlDriver
  walletId: string
  pluginId: string
  prefix: string
  /** What the plugin declared last time, if the core still knows. */
  spec?: EdgeTableSpec
  /**
   * Opens an isolated throwaway database. Absent where the platform cannot.
   *
   * A plugin sometimes needs storage for a wallet that is not the user's --
   * sweeping a private key builds one, syncs it and drops it. It cannot share
   * this database, because the imported key's transactions would land in the
   * user's own history.
   */
  makeScratch?: () => Promise<EdgeScratchDatabase>
  /**
   * Told which transactions `saveTxs` and `batchWrite` stored, so the
   * account's readers hear about them. Absent for a throwaway database, which
   * has no readers.
   */
  changed?: (refs: EdgeTxRef[]) => void
}

export interface TableStoreOptions {
  driver: EdgeSqlDriver
  /** Whose tables, and under which registry id. */
  owner: TableOwner
  ownerId: string
  pluginId: string
  prefix: string
  /**
   * The wallet the fence scopes `runSql` to, which the index triggers read
   * through `edge_wallet()`. `null` for a plugin's own tables, which belong
   * to no wallet.
   */
  fenceWalletId: string | null
  /** What the plugin declared last time, if the core still knows. */
  spec?: EdgeTableSpec
}

/**
 * The table half of a handle: declared tables, rows, and fenced SQL.
 *
 * A wallet's handle adds its transactions to this; a plugin's own storage is
 * this and nothing more. `getHandle` returns the finished handle, which is the
 * object the plugin holds rather than this part of it. Each declared table's
 * handle goes there, so a table cannot take the name of anything already on it.
 */
export function makeTableStore(
  opts: TableStoreOptions,
  getHandle: () => EdgePluginStore
): EdgePluginStore {
  const { driver, owner, ownerId, pluginId, prefix, fenceWalletId } = opts

  // The declaration is mutable because `defineTables` is a method on the
  // handle: a plugin gets its handle first and declares its tables second.
  let spec: EdgeTableSpec = opts.spec ?? { version: 0, tables: {} }
  const attached = new Set<string>()

  return {
    async defineTables(next: EdgeTableSpec): Promise<void> {
      const handle = getHandle()
      for (const table of Object.keys(next.tables)) {
        if (table in handle && !attached.has(table)) {
          throw new Error(
            `Invalid table name: "${table}" is already part of the database`
          )
        }
      }

      await defineTables(driver, {
        owner,
        walletId: ownerId,
        pluginId,
        spec: next
      })
      spec = next
      for (const table of Object.keys(next.tables)) {
        handle[table] = new EdgeTableHandle(tableName(prefix, table))
        attached.add(table)
      }
    },

    async getRows(requests: EdgeTableKeys[]): Promise<EdgeTableRows[]> {
      return await getRows(driver, prefix, spec, requests)
    },

    async putRows(writes: EdgeTableRows[]): Promise<void> {
      await putRows(driver, prefix, spec, writes)
    },

    async putRowsIfAbsent(writes: EdgeTableRows[]): Promise<void> {
      await putRowsIfAbsent(driver, prefix, spec, writes)
    },

    async removeRows(removals: EdgeTableKeys[]): Promise<void> {
      await removeRows(driver, prefix, spec, removals)
    },

    async findRows(table: string, query: EdgeTableQuery): Promise<unknown[]> {
      return await findRows(driver, prefix, spec, table, query)
    },

    async batchWrite(ops: EdgeBatchWrite): Promise<void> {
      await batchWrite(
        { driver, walletId: ownerId, pluginId, prefix, spec },
        ops
      )
    },

    async runSql<T>(
      strings: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<T[]> {
      let sql = ''
      const params: EdgeSqlValue[] = []
      strings.forEach((part, i) => {
        sql += part
        if (i >= values.length) return
        const value = values[i]
        // A table handle is spliced in as a name; everything else is bound,
        // so a plugin cannot build SQL out of a value it controls.
        if (value instanceof EdgeTableHandle) sql += value.sql
        else {
          sql += '?'
          params.push(value as EdgeSqlValue)
        }
      })

      /*
       * Only this call is fenced. Every other method composes its own SQL
       * from validated inputs and never interpolates plugin text, so there is
       * nothing in it for the authorizer to check -- and a batch cannot run
       * fenced at all, since the fence refuses the transaction it opens.
       */
      return await driver.queryScoped<T>(
        { pluginId, walletPrefix: prefix, walletId: fenceWalletId },
        sql,
        params
      )
    }
  }
}

export function makeTxDatabase(opts: TxDatabaseOptions): EdgeTxDatabase {
  const { changed, driver, walletId, pluginId, prefix } = opts

  function announce(txs: Array<{ txid: string }>): void {
    if (changed == null || txs.length === 0) return
    changed(txs.map(tx => ({ walletId, txid: tx.txid })))
  }

  const store = makeTableStore(
    {
      driver,
      owner: 'wallet',
      ownerId: walletId,
      pluginId,
      prefix,
      fenceWalletId: walletId,
      spec: opts.spec
    },
    () => out
  )

  const out: EdgeTxDatabase = {
    ...store,
    ...(opts.makeScratch == null ? {} : { makeScratch: opts.makeScratch }),

    // The scoped view, not the base table: this is the only door a plugin has
    // onto the core's transactions.
    tx_chain: new EdgeTableHandle('tx_chain_scoped'),

    async getTxs(query = {}): Promise<EdgeTx[]> {
      const { limit = Infinity } = query
      const transactions: EdgeTx[] = []
      let { after, offset } = query
      while (transactions.length < limit) {
        const page = await out.getTxPage({
          ...query,
          after,
          limit: Math.min(limit - transactions.length, MAX_LIMIT),
          offset
        })
        transactions.push(...page.transactions)
        if (page.cursor == null) break
        after = page.cursor
        // The cursor already sits past the skipped rows:
        offset = undefined
      }
      return transactions
    },

    async getTxPage(query = {}): Promise<EdgeAccountTxPage> {
      // Scoped to this wallet from the handle, never from the query:
      return await queryTxPage(driver, {
        ...query,
        walletIds: [walletId]
      })
    },

    async batchWrite(ops: EdgeBatchWrite): Promise<void> {
      await store.batchWrite(ops)
      announce([...(ops.saveTxs ?? []), ...(ops.patchTxs ?? [])])
    },

    async saveTxs(txs: EdgeTx[]): Promise<void> {
      // Identity comes from the handle, never from the object:
      await saveTxs(
        driver,
        txs.map(tx => ({ ...tx, walletId, pluginId }))
      )
      announce(txs)
    }
  }
  return out
}
