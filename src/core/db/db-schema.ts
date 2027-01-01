import { EdgeSqlStatement } from './db-driver'

/**
 * The transaction schema.
 *
 * Design:
 * https://github.com/EdgeApp/edge-plans/blob/master/2026-09/edge-core-transaction-database.md
 *
 * Two document tables hold the only authoritative bytes -- `tx_chain` for what
 * the blockchain says, `tx_meta` for what the user said -- and everything else
 * is derived from them by trigger. The two are separate because their rebuild
 * costs differ by orders of magnitude: `tx_meta` comes back from the sync repo
 * in seconds, `tx_chain` needs a network resync.
 *
 * Anything whose name ends in `_idx` is derived, and can be dropped and
 * rebuilt offline from the documents alone. Nothing else can.
 */

/**
 * Bumped whenever the shape of a table, index, view or trigger below changes.
 * A file already at this version runs none of these statements again.
 *
 * There is no migration path and there does not need to be one: a version
 * mismatch drops the schema and recreates it, rather than trying to move data
 * that can be reconstructed. The one thing that cannot be is a `tx_meta` row
 * marked `fileDirty`, whose edit never reached the sync repo, so
 * `prepareDatabase` carries those across.
 *
 * A change to how a derived table is computed, in `reindexAssets` or
 * `reindexSearch`, has versions of its own in `db-index.ts`. Those rebuild the
 * rows and replace the triggers from local data, where bumping this costs every
 * wallet a network resync.
 */
export const SCHEMA_VERSION = 7

const documentTables = `
CREATE TABLE tx_chain (
  wallet_id    TEXT NOT NULL,
  txid         TEXT NOT NULL,
  doc          BLOB NOT NULL,                                       -- an EdgeTx
  plugin_id    TEXT    GENERATED ALWAYS AS (doc ->> '$.pluginId')          VIRTUAL,
  date         INTEGER GENERATED ALWAYS AS (unixepoch(doc ->> '$.date'))   VIRTUAL,
  block_height INTEGER GENERATED ALWAYS AS (doc ->> '$.blockHeight')       VIRTUAL,
  is_send      INTEGER GENERATED ALWAYS AS (doc ->> '$.isSend')            VIRTUAL,
  PRIMARY KEY (wallet_id, txid)
);

-- An engine asks for its unsettled transactions at every start, and without
-- this the answer means parsing every document the wallet has.
CREATE INDEX tx_chain_height_idx ON tx_chain (wallet_id, block_height);

-- The rows of a wallet whose engine is starting over, until it has.
--
-- Empty except during a resync. Rows found here when the file opens belong to
-- a resync that never finished, and go back into tx_chain.
CREATE TABLE tx_aside (
  wallet_id TEXT NOT NULL,
  txid      TEXT NOT NULL,
  doc       BLOB NOT NULL,
  PRIMARY KEY (wallet_id, txid)
);

-- The account's own settings, as the database needs to see them.
--
-- Only the default fiat code so far, and it is here rather than only in the
-- core's memory, because the fiat materialization has to know which currency
-- a stored amount is in.
CREATE TABLE setting (
  key   TEXT NOT NULL PRIMARY KEY,
  value TEXT
);

-- Currency codes and denominations, per asset, and the account's custom tokens.
--
-- The multiplier is what turns a native amount into a display one, and is the
-- missing term in every fiat calculation: a rate is quoted per whole coin, and
-- a native amount is in the chain's smallest unit.
--
-- A custom token is a row with is_custom set and its three custom columns
-- filled, so this is the one answer to "what assets exist". A row can be both
-- at once -- the running plugins record every token they know, custom ones
-- included -- which is why removing a custom token clears the flag and those
-- columns rather than deleting the row.
--
-- This is also the one core table a plugin may read, since plugins need
-- currency codes and denominations of their own.
CREATE TABLE token (
  plugin_id        TEXT NOT NULL,
  token_id         TEXT NOT NULL,      -- '' is the chain's own asset
  currency_code    TEXT NOT NULL,
  multiplier       TEXT NOT NULL,      -- '100000000' for BTC
  display_name     TEXT,
  denominations    TEXT CONSTRAINT token_denominations_json
                   CHECK (denominations IS NULL OR json_valid(denominations)),
  network_location TEXT CONSTRAINT token_network_location_json
                   CHECK (network_location IS NULL OR json_valid(network_location)),
  is_custom        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plugin_id, token_id)
);

-- One row per wallet the account knows anything about.
--
-- The prefix column is what names that wallet's plugin tables. The wallet is
-- in the table name rather than in a column, so this is the only place a
-- prefix can be mapped back to a wallet -- which someone reading the schema
-- during support will want.
--
-- The rest is the wallet's boot state: what the account shows for it before
-- its engine exists. cached is the one word for "this row can seed a
-- wallet", and is set only in the transaction that writes every column a seed
-- needs -- a row that plugin tables or a wallet state created has it clear.
--
-- wallet_state is the account's EdgeWalletState for this wallet, and NULL
-- means the account has none, which is most wallets. plugin_id is NULL when
-- no loaded plugin claims the wallet's type, which is how a removed coin's
-- archived wallet still keeps its state.
CREATE TABLE wallet (
  wallet_id          TEXT NOT NULL PRIMARY KEY,
  prefix             TEXT NOT NULL UNIQUE,
  plugin_id          TEXT,
  table_version      INTEGER,
  cached             INTEGER NOT NULL DEFAULT 0,
  wallet_info        TEXT CONSTRAINT wallet_info_json
                     CHECK (wallet_info IS NULL OR json_valid(wallet_info)),
  name               TEXT,
  fiat_code          TEXT,
  enabled_token_ids  TEXT CONSTRAINT enabled_token_ids_json
                     CHECK (enabled_token_ids IS NULL OR json_valid(enabled_token_ids)),
  other_method_names TEXT CONSTRAINT other_method_names_json
                     CHECK (other_method_names IS NULL OR json_valid(other_method_names)),
  staking_status     TEXT CONSTRAINT staking_status_json
                     CHECK (staking_status IS NULL OR json_valid(staking_status)),
  wallet_state       TEXT CONSTRAINT wallet_state_json
                     CHECK (wallet_state IS NULL OR json_valid(wallet_state)),
  meta_hash          TEXT,              -- the repo version tx_meta matches
  history_imported   INTEGER NOT NULL DEFAULT 0
);

-- A wallet's balances, one row per asset.
--
-- One row per asset is the point: a balance arriving for one token is one
-- update of one row, not a rewrite of every balance the account holds.
CREATE TABLE wallet_balance (
  wallet_id     TEXT NOT NULL,
  token_id      TEXT NOT NULL,      -- '' is the chain's own asset
  native_amount TEXT NOT NULL,
  PRIMARY KEY (wallet_id, token_id)
);

-- A wallet's receive addresses, per asset, in the order the engine gave them.
--
-- The order is the contract -- the GUI takes the first address as the receive
-- address -- so it is kept in ordinal and is also the key, which leaves an
-- engine free to report two addresses of the same type.
CREATE TABLE wallet_address (
  wallet_id      TEXT NOT NULL,
  token_id       TEXT NOT NULL,     -- '' is the chain's own asset
  ordinal        INTEGER NOT NULL,
  address_type   TEXT NOT NULL,
  public_address TEXT NOT NULL,
  PRIMARY KEY (wallet_id, token_id, ordinal)
);

-- Which version of its rebuild SQL each derived table was last built with.
-- Not derived itself: it is the record of what the derived tables are, so
-- losing it would mean rebuilding all of them.
CREATE TABLE index_version (
  name    TEXT NOT NULL PRIMARY KEY,
  version INTEGER NOT NULL
);

CREATE TABLE tx_meta (
  wallet_id     TEXT NOT NULL,
  txid          TEXT NOT NULL,
  doc           BLOB NOT NULL,                        -- the sync-repo metadata
  creation_date INTEGER GENERATED ALWAYS AS (doc ->> '$.creationDate') VIRTUAL,
  file_dirty    INTEGER GENERATED ALWAYS AS (doc ->> '$.fileDirty')    VIRTUAL,
  PRIMARY KEY (wallet_id, txid)
);
`

/**
 * The satellite table every account-wide query is answered from, at the grain
 * the GUI reads: one row per (wallet, transaction, asset). A transaction
 * touching two assets produces two rows, which is what lets an amount be
 * indexed at all -- a single row could hold only one of each amount, fee and
 * fiat value.
 *
 * `effective_date` is why this is a table rather than an index on `tx_chain`:
 * it spans both documents, so it cannot be a generated column on either.
 */
const assetIndex = `
CREATE TABLE tx_asset_idx (
  wallet_id         TEXT NOT NULL,
  txid              TEXT NOT NULL,
  token_id          TEXT NOT NULL,      -- '' is the chain's own asset
  has_chain         INTEGER NOT NULL DEFAULT 0,
  has_meta          INTEGER NOT NULL DEFAULT 0,
  effective_date    INTEGER NOT NULL,   -- min(chain date, metadata creation)
  plugin_id         TEXT,
  block_height      INTEGER,
  is_send           INTEGER,
  native_amount_key TEXT,               -- sortable; see edge_native_amount_key
  network_fee_key   TEXT,               -- same encoding, this asset's fee
  fiat_amount       REAL,               -- in the account's defaultIsoFiat
  fiat_is_user      INTEGER NOT NULL DEFAULT 0,
  has_metadata      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (wallet_id, txid, token_id)
);

-- Three indexes over overlapping columns, because each puts a different
-- column first, and those are the three ways the GUI asks for a page. Drop
-- any one and the query it served falls back to a scan and a sort.

-- Each ends in what identifies a transaction, so a page can group its rows
-- and seek to a cursor in index order.

-- Account-wide: every wallet, newest first.
CREATE INDEX tx_asset_date_idx
  ON tx_asset_idx (effective_date DESC, txid DESC, wallet_id DESC, token_id DESC);

-- One wallet's page, which is the commonest query in the app.
CREATE INDEX tx_asset_wallet_date_idx
  ON tx_asset_idx (wallet_id, effective_date DESC, txid DESC, token_id DESC);

-- One asset's page. Its cost scales with how *rare* the asset is, since a
-- scan would run until it had found enough matches.
CREATE INDEX tx_asset_token_date_idx
  ON tx_asset_idx (token_id, effective_date DESC, txid DESC, wallet_id DESC);
`

/** Writes one of the account's settings. */
export function settingStatement(key: string, value: string): EdgeSqlStatement {
  return {
    sql: `INSERT INTO setting (key, value) VALUES (?, ?)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    params: [key, value]
  }
}

/** The account's fiat currency, or NULL before anything has chosen one. */
export const DEFAULT_FIAT_SQL = `(SELECT value FROM setting WHERE key = 'defaultIsoFiat')`

/**
 * What the user typed for one asset, in the account's currency.
 *
 * `EdgeMetadata.exchangeAmount` is keyed by fiat code. The code is quoted
 * inside the JSON path because SQLite reads an unquoted dot as another level
 * of nesting, and would return NULL for a currency whose code contains one.
 */
export const userFiatAmount = (assetDoc: string): string =>
  `json_extract(
    ${assetDoc}, '$.metadata.exchangeAmount."' || ${DEFAULT_FIAT_SQL} || '"'
  )`

/** True where one asset of either document says something about it. */
const hasMetadata = (assetDoc: string): string =>
  `(${['name', 'notes', 'category', 'bizId']
    .map(field => `${assetDoc} ->> '$.metadata.${field}' IS NOT NULL`)
    .join(' OR ')})`

/**
 * Every asset a transaction touches, from both documents.
 *
 * The union matters. A token transfer moves the token but pays its fee in the
 * chain's own asset, so it produces a token row with an amount and no fee, and
 * a chain-asset row with a fee and no amount. Metadata adds a third source:
 * the user can annotate an asset the chain data has not arrived for yet. The
 * plugin's own metadata counts as well, for an asset the user's document has
 * none for, since `mergeTxMeta` shows it to readers then.
 *
 * `max()` picks the one non-NULL contribution per column, since each source
 * row fills exactly one of them.
 *
 * `scope` narrows this to one transaction, which is what the triggers want.
 * Without it the same SQL covers every transaction in the database, which is
 * what a reindex wants -- and the two cannot drift, because there is only one
 * of them.
 */
function assetRows(scope?: ReindexScope): string {
  const chainWhere =
    scope == null
      ? ''
      : `WHERE c.wallet_id = ${scope.wallet} AND c.txid = ${scope.txid}`
  const metaWhere =
    scope == null
      ? ''
      : `WHERE m.wallet_id = ${scope.wallet} AND m.txid = ${scope.txid}`

  return `
    SELECT
      wallet_id, txid, token_id,
      max(native_amount) AS native_amount,
      max(network_fee)   AS network_fee,
      max(has_metadata)  AS has_metadata,
      max(user_fiat)     AS user_fiat
    FROM (
      SELECT c.wallet_id, c.txid, key AS token_id, value AS native_amount,
             NULL AS network_fee, 0 AS has_metadata, NULL AS user_fiat
        FROM tx_chain c, json_each(c.doc, '$.nativeAmounts')
       ${chainWhere}
      UNION ALL
      SELECT c.wallet_id, c.txid, key, NULL, value, 0, NULL
        FROM tx_chain c, json_each(c.doc, '$.networkFees')
       ${chainWhere}
      UNION ALL
      SELECT m.wallet_id, m.txid, key, NULL, NULL,
             CASE WHEN ${hasMetadata('value')} THEN 1 ELSE 0 END,
             ${userFiatAmount('value')}
        FROM tx_meta m, json_each(m.doc, '$.tokens')
       ${metaWhere}
      UNION ALL
      SELECT c.wallet_id, c.txid, asset.key, NULL, NULL, 1, NULL
        FROM tx_chain c, json_each(c.doc, '$.tokenData') asset
       ${chainWhere === '' ? 'WHERE' : `${chainWhere} AND`}
             ${hasMetadata('asset.value')}
         AND NOT EXISTS (
           SELECT 1 FROM tx_meta m, json_each(m.doc, '$.tokens') user
            WHERE m.wallet_id = c.wallet_id AND m.txid = c.txid
              AND user.key = asset.key
              AND user.value -> '$.metadata' IS NOT NULL
         )
    )
    GROUP BY wallet_id, txid, token_id`
}

/** One transaction, named by whatever expressions the caller has to hand. */
interface ReindexScope {
  wallet: string
  txid: string
}

/** Every asset key one transaction's documents name. */
const assetKeys = (scope: ReindexScope): string => {
  const chainKeys = (path: string): string => `
      SELECT key FROM tx_chain c, json_each(c.doc, '${path}')
       WHERE c.wallet_id = ${scope.wallet} AND c.txid = ${scope.txid}`
  return `${chainKeys('$.nativeAmounts')}
      UNION ALL ${chainKeys('$.networkFees')}
      UNION ALL ${chainKeys('$.tokenData')} AND ${hasMetadata('value')}
      UNION ALL
      SELECT key FROM tx_meta m, json_each(m.doc, '$.tokens')
       WHERE m.wallet_id = ${scope.wallet} AND m.txid = ${scope.txid}`
}

/**
 * Rebuilds satellite rows from whichever documents currently exist.
 *
 * Recomputing the whole set rather than patching it is what makes the six
 * triggers below correct without six different bodies. An update that drops an
 * asset, a delete that leaves metadata behind as an orphan, and a first insert
 * are all the same operation from here -- and so is rebuilding the entire
 * table, which is the same SQL with the scope left off.
 *
 * The one column the documents cannot supply is a looked-up `fiat_amount`.
 * A row keeps it for as long as the amount and date it was worked out from
 * stay the same, so an ordinary write, such as a new confirmation, does not
 * blank a figure the rate cache would only have to fill in again. A figure the
 * user typed is in the metadata document, so that one is read from there.
 */
export function reindexAssets(scope?: ReindexScope): string[] {
  const clear =
    scope == null
      ? 'DELETE FROM tx_asset_idx;'
      : `DELETE FROM tx_asset_idx
          WHERE wallet_id = ${scope.wallet} AND txid = ${scope.txid}
            AND token_id NOT IN (${assetKeys(scope)});`

  return [
    clear,
    `INSERT INTO tx_asset_idx (
       wallet_id, txid, token_id,
       has_chain, has_meta, effective_date,
       plugin_id, block_height, is_send,
       native_amount_key, network_fee_key, has_metadata,
       fiat_amount, fiat_is_user
     )
     SELECT
       asset.wallet_id, asset.txid, asset.token_id,
       chain.txid IS NOT NULL,
       meta.txid IS NOT NULL,
       min(
         coalesce(chain.date, meta.creation_date),
         coalesce(meta.creation_date, chain.date)
       ),
       chain.plugin_id, chain.block_height, chain.is_send,
       edge_native_amount_key(asset.native_amount),
       edge_native_amount_key(asset.network_fee),
       asset.has_metadata,
       asset.user_fiat,
       asset.user_fiat IS NOT NULL
     FROM (${assetRows(scope)}) asset
     LEFT JOIN tx_chain chain
            ON chain.wallet_id = asset.wallet_id AND chain.txid = asset.txid
     LEFT JOIN tx_meta meta
            ON meta.wallet_id = asset.wallet_id AND meta.txid = asset.txid
     WHERE true
     ON CONFLICT (wallet_id, txid, token_id) DO UPDATE SET
       has_chain = excluded.has_chain,
       has_meta = excluded.has_meta,
       effective_date = excluded.effective_date,
       plugin_id = excluded.plugin_id,
       block_height = excluded.block_height,
       is_send = excluded.is_send,
       native_amount_key = excluded.native_amount_key,
       network_fee_key = excluded.network_fee_key,
       has_metadata = excluded.has_metadata,
       fiat_amount = CASE
         WHEN excluded.fiat_is_user THEN excluded.fiat_amount
         WHEN NOT tx_asset_idx.fiat_is_user
          AND tx_asset_idx.native_amount_key IS excluded.native_amount_key
          AND tx_asset_idx.effective_date IS excluded.effective_date
          AND tx_asset_idx.plugin_id IS excluded.plugin_id
         THEN tx_asset_idx.fiat_amount
       END,
       fiat_is_user = excluded.fiat_is_user;`
  ]
}

/**
 * The document a plugin wrote, with its identity filled in by the core.
 *
 * The index and the returned `EdgeTx` read these fields from the document, so
 * a wrong one would file the transaction under another wallet or plugin.
 */
const scopedDocument = (txid: string): string =>
  `jsonb_set(NEW.doc,
    '$.walletId', edge_wallet(),
    '$.pluginId', edge_plugin(),
    '$.txid', ${txid})`

/**
 * A JSON object with `incoming`'s fields laid over `stored`'s.
 *
 * `jsonb_patch` reads a null as "delete this key", at any depth, so it would
 * drop `tokenId: null` from inside an action. Here a null is a value. `entry`
 * says how one field merges, given the row of `incoming` it is on.
 */
function mergeObjects(
  stored: string,
  incoming: string,
  depth: number,
  entry: (row: string) => string
): string {
  const row = `new${depth}`
  return `(SELECT json_group_object(key, json(value)) FROM (
    SELECT key, ${stored} -> fullkey AS value FROM json_each(${stored})
     WHERE key NOT IN (SELECT key FROM json_each(${incoming}))
    UNION ALL
    SELECT ${row}.key, ${entry(row)} FROM json_each(${incoming}) ${row}))`
}

/**
 * Merges one document into another the way `saveTxs` does.
 *
 * That includes `chainStatus`: a report without one takes the last one away.
 */
export function mergeDocuments(stored: string, incoming: string): string {
  const amounts = (map: string): string =>
    mergeObjects(
      `(${stored} -> '$.${map}')`,
      `(${incoming} -> '$.${map}')`,
      2,
      row => `${incoming} -> '$.${map}' -> ${row}.fullkey`
    )
  const tokenData = mergeObjects(
    `(${stored} -> '$.tokenData')`,
    `(${incoming} -> '$.tokenData')`,
    2,
    asset => {
      const next = `(${incoming} -> '$.tokenData' -> ${asset}.fullkey)`
      return mergeObjects(
        `(${stored} -> '$.tokenData' -> ${asset}.fullkey)`,
        next,
        3,
        row => `${next} -> ${row}.fullkey`
      )
    }
  )
  return `jsonb(${mergeObjects(
    `jsonb_remove(${stored}, '$.chainStatus')`,
    incoming,
    1,
    row => `CASE ${row}.key
      WHEN 'nativeAmounts' THEN ${amounts('nativeAmounts')}
      WHEN 'networkFees' THEN ${amounts('networkFees')}
      WHEN 'tokenData' THEN ${tokenData}
      ELSE ${incoming} -> ${row}.fullkey END`
  )})`
}

/**
 * The only door a plugin has onto the core's transactions.
 *
 * `edge_wallet()` is a native function returning the wallet the current call
 * is scoped to, so the wallet id never comes from the plugin's SQL. The view
 * filters reads; the INSTEAD OF triggers substitute the wallet on write. A
 * plugin cannot reach another wallet's rows even by naming them, because it
 * has no way to name them.
 *
 * The trigger names matter: the authorizer allows `edge_wallet()` and
 * `edge_plugin()` only inside this view and the triggers `gCoreTriggers` lists
 * in `edge-sql.c`. Any trigger a plugin's write can fire has to be on that
 * list, so adding or renaming one here means changing it there.
 */
const scopedView = `
CREATE VIEW tx_chain_scoped AS
  SELECT * FROM tx_chain WHERE wallet_id = edge_wallet();

CREATE TRIGGER tx_chain_scoped_ins INSTEAD OF INSERT ON tx_chain_scoped
BEGIN
  INSERT INTO tx_chain (wallet_id, txid, doc)
  VALUES (edge_wallet(), NEW.txid, ${scopedDocument('NEW.txid')})
  ON CONFLICT (wallet_id, txid)
  DO UPDATE SET doc = ${mergeDocuments('tx_chain.doc', 'excluded.doc')};
END;

CREATE TRIGGER tx_chain_scoped_upd INSTEAD OF UPDATE ON tx_chain_scoped
BEGIN
  UPDATE tx_chain SET doc = ${scopedDocument('OLD.txid')}
   WHERE wallet_id = edge_wallet() AND txid = OLD.txid;
END;

CREATE TRIGGER tx_chain_scoped_del INSTEAD OF DELETE ON tx_chain_scoped
BEGIN
  DELETE FROM tx_chain
   WHERE wallet_id = edge_wallet() AND txid = OLD.txid;
END;
`

const SEARCH_COLUMNS = ['name', 'notes', 'category', 'identifiers', 'amounts']

const searchColumns = (prefix: string = ''): string =>
  SEARCH_COLUMNS.map(column => `${prefix}${column}`).join(', ')

/**
 * Search over a transaction's words, identifiers and amounts.
 *
 * Two objects, not one. `tx_search_idx` holds the text, keyed by transaction,
 * so an edit finds its old row by primary key. `tx_search_fts_idx` is the FTS5
 * index over it, maintained by the external-content triggers FTS5 documents --
 * because FTS5's own columns cannot be deleted by anything but a rowid, and
 * finding the rowid for a transaction would mean scanning the whole index on
 * every write.
 *
 * `identifiers` is what a user pastes rather than remembers: the txid,
 * addresses, memos, and the names of any swap or fiat provider. `amounts` is
 * apart from it because a search for a number is rewritten to match digits.
 *
 * The tokenizer is `trigram`, which matches anywhere inside a word rather than
 * only at its start. That is what users expect of a search box, and it is why
 * a query shorter than three characters cannot use the index at all -- those
 * fall back to `LIKE` over the text table.
 */
const searchIndex = `
CREATE TABLE tx_search_idx (
  wallet_id   TEXT NOT NULL,
  txid        TEXT NOT NULL,
  name        TEXT,
  notes       TEXT,
  category    TEXT,
  identifiers TEXT,
  amounts     TEXT,
  PRIMARY KEY (wallet_id, txid)
);

CREATE VIRTUAL TABLE tx_search_fts_idx USING fts5(
  ${searchColumns()},
  content = 'tx_search_idx',
  content_rowid = 'rowid',
  tokenize = 'trigram'
);

CREATE TRIGGER tx_search_ins_fts AFTER INSERT ON tx_search_idx BEGIN
  INSERT INTO tx_search_fts_idx (rowid, ${searchColumns()})
  VALUES (new.rowid, ${searchColumns('new.')});
END;

CREATE TRIGGER tx_search_del_fts AFTER DELETE ON tx_search_idx BEGIN
  INSERT INTO tx_search_fts_idx (tx_search_fts_idx, rowid, ${searchColumns()})
  VALUES ('delete', old.rowid, ${searchColumns('old.')});
END;

CREATE TRIGGER tx_search_upd_fts AFTER UPDATE ON tx_search_idx BEGIN
  INSERT INTO tx_search_fts_idx (tx_search_fts_idx, rowid, ${searchColumns()})
  VALUES ('delete', old.rowid, ${searchColumns('old.')});
  INSERT INTO tx_search_fts_idx (rowid, ${searchColumns()})
  VALUES (new.rowid, ${searchColumns('new.')});
END;
`

/** Everything in a JSON array, or one field of each entry, as one string. */
function listText(doc: string, path: string, field?: string): string {
  const value = field == null ? 'value' : `value ->> '$.${field}'`
  return `(SELECT group_concat(${value}, ' ') FROM json_each(${doc}, '${path}'))`
}

/** The provider and assets an action names, whichever kind of action it is. */
function actionText(doc: string, path: string): string[] {
  return [
    'swapInfo.pluginId',
    'swapInfo.displayName',
    'swapInfo.supportEmail',
    'fromAsset.pluginId',
    'toAsset.pluginId',
    'payoutAddress',
    'fiatPlugin.providerId',
    'fiatPlugin.providerDisplayName',
    'fiatPlugin.supportEmail',
    'pluginId',
    'orderId'
  ].map(field => `${doc} ->> '${path}.${field}'`)
}

function swapText(doc: string, path: string): string[] {
  return [
    'plugin.pluginId',
    'plugin.displayName',
    'plugin.supportEmail',
    'payoutAddress',
    'orderId'
  ].map(field => `${doc} ->> '${path}.${field}'`)
}

/** What the user typed as a fiat value, as digits. */
function exchangeAmountText(doc: string, path: string): string {
  return `(
    SELECT group_concat(replace(amount.value, '.', ''), ' ')
      FROM json_each(${doc}, '${path}') asset,
           json_each(asset.value, '$.metadata.exchangeAmount') amount
  )`
}

const identifierText = [
  'id.txid',
  listText('c.doc', '$.ourReceiveAddresses'),
  listText('c.doc', '$.memos', 'value'),
  listText('c.doc', '$.makeTxParams.spendTargets', 'publicAddress'),
  listText('c.doc', '$.makeTxParams.spendTargets', 'memo'),
  listText('m.doc', '$.payees', 'address'),
  listText('m.doc', '$.payees', 'tag'),
  ...swapText('c.doc', '$.swapData'),
  ...swapText('m.doc', '$.swap'),
  ...actionText('c.doc', '$.chainAction'),
  ...actionText('c.doc', '$.savedAction'),
  ...actionText('m.doc', '$.savedAction')
]

const amountText = [
  listText('c.doc', '$.nativeAmounts'),
  exchangeAmountText('c.doc', '$.tokenData'),
  exchangeAmountText('m.doc', '$.tokens')
]

/**
 * Rebuilds the searchable text for a transaction.
 *
 * One row per transaction rather than per asset: a search returns
 * transactions, and a user who labelled one asset of a swap expects to find
 * the swap. `group_concat` and `concat_ws` skip NULLs, so an asset with no
 * note contributes nothing rather than a gap.
 *
 * Each asset's words are the ones a reader is shown for it: the user's
 * metadata where the sync-repo document has that asset, and the plugin's
 * otherwise -- the same rule `mergeTxMeta` applies when it joins the two. A
 * transaction the user never touched is still found by the name its plugin
 * gave it.
 *
 * A row whose text did not change is left alone. Most writes only move a
 * block height, and re-tokenizing every address for those would make the
 * search index the most expensive part of a sync.
 */
export function reindexSearch(scope?: ReindexScope): string[] {
  const where = (alias: string): string =>
    scope == null
      ? ''
      : `AND ${alias}wallet_id = ${scope.wallet} AND ${alias}txid = ${scope.txid}`

  const clear =
    scope == null
      ? 'DELETE FROM tx_search_idx;'
      : `DELETE FROM tx_search_idx
          WHERE wallet_id = ${scope.wallet} AND txid = ${scope.txid}
            AND NOT EXISTS (SELECT 1 FROM tx_chain WHERE 1 ${where('')})
            AND NOT EXISTS (SELECT 1 FROM tx_meta WHERE 1 ${where('')});`

  return [
    clear,
    `INSERT INTO tx_search_idx (wallet_id, txid, ${searchColumns()})
     SELECT
       id.wallet_id, id.txid, words.name, words.notes, words.category,
       concat_ws(' ', ${identifierText.join(',\n         ')}),
       concat_ws(' ', ${amountText.join(',\n         ')})
     FROM (
       SELECT wallet_id, txid FROM tx_chain WHERE 1 ${where('')}
       UNION
       SELECT wallet_id, txid FROM tx_meta WHERE 1 ${where('')}
     ) id
     LEFT JOIN tx_chain c ON c.wallet_id = id.wallet_id AND c.txid = id.txid
     LEFT JOIN tx_meta m ON m.wallet_id = id.wallet_id AND m.txid = id.txid
     LEFT JOIN (
       SELECT
         wallet_id, txid,
         group_concat(metadata ->> '$.name', ' ') AS name,
         group_concat(metadata ->> '$.notes', ' ') AS notes,
         group_concat(metadata ->> '$.category', ' ') AS category
       FROM (
         SELECT m1.wallet_id, m1.txid, j.value -> '$.metadata' AS metadata
           FROM tx_meta m1, json_each(m1.doc, '$.tokens') j
          WHERE j.value -> '$.metadata' IS NOT NULL ${where('m1.')}
         UNION ALL
         SELECT c1.wallet_id, c1.txid, j.value -> '$.metadata' AS metadata
           FROM tx_chain c1, json_each(c1.doc, '$.tokenData') j
          WHERE j.value -> '$.metadata' IS NOT NULL ${where('c1.')}
            AND NOT EXISTS (
              SELECT 1 FROM tx_meta m2, json_each(m2.doc, '$.tokens') j2
               WHERE m2.wallet_id = c1.wallet_id AND m2.txid = c1.txid
                 AND j2.key = j.key AND j2.value -> '$.metadata' IS NOT NULL
            )
       )
       GROUP BY wallet_id, txid
     ) words ON words.wallet_id = id.wallet_id AND words.txid = id.txid
     WHERE 1
     ON CONFLICT (wallet_id, txid) DO UPDATE SET
       ${SEARCH_COLUMNS.map(c => `${c} = excluded.${c}`).join(', ')}
     WHERE ${SEARCH_COLUMNS.map(
       c => `tx_search_idx.${c} IS NOT excluded.${c}`
     ).join(' OR ')};`
  ]
}

function makeTrigger(
  name: string,
  event: 'INSERT' | 'UPDATE' | 'DELETE',
  table: 'tx_chain' | 'tx_meta'
): string {
  const row = event === 'DELETE' ? 'OLD' : 'NEW'
  const scope = { wallet: `${row}.wallet_id`, txid: `${row}.txid` }
  // Both documents carry words -- the user's, and the plugin's own -- so
  // either one changing rebuilds the transaction's text:
  const body = [...reindexAssets(scope), ...reindexSearch(scope)]
  return `
CREATE TRIGGER ${name} AFTER ${event} ON ${table} BEGIN
  ${body.join('\n  ')}
END;`
}

const triggers = {
  tx_chain_ins_idx: makeTrigger('tx_chain_ins_idx', 'INSERT', 'tx_chain'),
  tx_chain_upd_idx: makeTrigger('tx_chain_upd_idx', 'UPDATE', 'tx_chain'),
  tx_chain_del_idx: makeTrigger('tx_chain_del_idx', 'DELETE', 'tx_chain'),
  tx_meta_ins_idx: makeTrigger('tx_meta_ins_idx', 'INSERT', 'tx_meta'),
  tx_meta_upd_idx: makeTrigger('tx_meta_upd_idx', 'UPDATE', 'tx_meta'),
  tx_meta_del_idx: makeTrigger('tx_meta_del_idx', 'DELETE', 'tx_meta')
}

/**
 * Replaces the triggers that keep the derived tables current.
 *
 * They hold a copy of the reindex SQL, so a database whose rows are rebuilt
 * with a newer version of it needs newer triggers too.
 */
export const replaceTriggers: string[] = Object.entries(triggers).flatMap(
  ([name, sql]) => [`DROP TRIGGER IF EXISTS ${name}`, sql]
)

/** The statements that build a fresh database, in order. */
export const schemaStatements: string[] = [
  documentTables,
  assetIndex,
  searchIndex,
  Object.values(triggers).join('\n'),
  scopedView
]
