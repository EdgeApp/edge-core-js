# Wallet cache v2: instant wallet UI at login

| | |
|---|---|
| Status | Implemented (phases 1-7 in review) |
| Author | Jon Tzeng |
| Reviewer | William Swanson |
| Last updated | 2026-12-25 |
| Repos | [EdgeApp/edge-core-js](https://github.com/EdgeApp/edge-core-js), [EdgeApp/edge-react-gui](https://github.com/EdgeApp/edge-react-gui) |
| Implementation | [edge-core-js#733](https://github.com/EdgeApp/edge-core-js/pull/733), [edge-react-gui#6080](https://github.com/EdgeApp/edge-react-gui/pull/6080) |
| Supersedes | [edge-core-js#703](https://github.com/EdgeApp/edge-core-js/pull/703) (Cache and restore wallets) |
| Related | [edge-core-js#709](https://github.com/EdgeApp/edge-core-js/pull/709) (Reduce UI lag, tabled), [architecture comparison vs #703](https://gist.github.com/j0ntz/7ea32da5dc8d23a1fd46d16fd121cda1), [write-path audit](https://gist.github.com/j0ntz/94c3e64779a92e8a1ae1896f4d7d3d6f), Asana: [Login Perf - Wallet Cache v2](https://app.asana.com/1/9976422036640/project/1213843652804305/task/1216673467164267) |

<!-- tdd-code-fingerprint: 92fd22ccb4cffa2ea0d4e77618167cf8f7472408 -->

[Section 1](#1-problem) through [section 5](#5-testing) describe the implementation as it stands on the branch; every code block is captioned with the file and commit it was pulled from. Line references to unchanged code are to edge-core-js `master` at v2.47.0 (1b2a25e7) and to edge-react-gui `develop`. The architectural direction comes from the William x Jon call of 2026-07-17. How the design moved between that call and the current shape is in [section 6](#6-phase-history-and-709-disposition), the rationale behind each contested choice is in [section 7](#7-decisions), and what the document got wrong is in [section 10](#10-post-implementation-retrospective).

## Contents

1. [Problem](#1-problem)
2. [Why #703 is not the implementation](#2-why-703-is-not-the-implementation)
3. [Goals and non-goals](#3-goals-and-non-goals)
4. [Design overview](#4-design-overview)
    1. [Detailed design: edge-core-js](#41-detailed-design-edge-core-js)
    2. [GUI integration: edge-react-gui](#42-gui-integration-edge-react-gui)
5. [Testing](#5-testing)
6. [Phase history and #709 disposition](#6-phase-history-and-709-disposition)
7. [Decisions](#7-decisions)
8. [Glossary](#8-glossary)
9. [References](#9-references)
10. [Post-implementation retrospective](#10-post-implementation-retrospective)

## 1. Problem

Measured from the last [PIN](#pin) digit to a usable wallet list, login is slow because the GUI cannot render balances until currency engines exist. The chain on master:

1. The GUI gets no `EdgeAccount` until plugins load, account repos sync, and key files load (`src/core/account/account-pixie.ts:52-118`).
2. Each wallet's `walletApi` [pixie](#pixie) refuses to emit until `engine != null && publicWalletInfo != null && nameLoaded` (`src/core/currency/wallet/currency-wallet-pixie.ts:209`).
3. In the engine pixie, `plugin.makeCurrencyEngine` sits behind repo sync, `loadTxFileNames`, and key derivation, and the name/fiat file loads are sequenced after engine creation (`currency-wallet-pixie.ts:78-201`, name/fiat at 186-187).
4. Core never persists balances. They live only in Redux (`balanceMap`), populated by engine callbacks after startup.

So even the wallet's name waits behind engine creation, and balances wait behind engine startup plus network. QA measured the caching approach in #703 at roughly a 5x login improvement. William confirmed the finding on the 2026-07-17 call: the cost of one extra disk read per wallet is far below the cost of loading engines up front.

Engine loading also causes visible jank after login (disk, key derivation, network on the JS thread). The startup queue in [section 6](#6-phase-history-and-709-disposition) is what addresses that.

## 2. Why #703 is not the implementation

#703 proved the concept and is the reason we know the win is real. It was rejected on architecture, not on results:

- It builds a second, parallel implementation of `EdgeCurrencyWallet` and `EdgeCurrencyConfig` (543-line `cached-currency-wallet.ts` plus config, loader, saver, delegation utilities; ~3,200 lines total). Two implementations of the same interface means every future API change must be made twice, and each copy has its own bugs. Review findings bore this out: stale Redux snapshots in the loader, an initial save that wiped token definitions, non-bridgified `otherMethods`, pollers that outlive logout.
- The merged `currencyWallets` getter allocated a fresh object per read. [yaob](#yaob) diffs by `===`, so unstable references cause superfluous or missing bridge updates (William's inline review comment, 2026-02-26).
- Cached wallets delegate to real ones through a 500 ms poll with a 60 s timeout, and four setters must remember to call `update()` by hand or the GUI wedges (the paused-state variant causes an infinite boot loop, per the PR's own design doc).

Direction agreed on the call: keep one wallet implementation. Feed cached data into the existing Redux state and the existing `walletApi` object, and make the engine an awaitable dependency inside that object instead of a construction parameter.

## 3. Goals and non-goals

Goals:

- Wallet list with names, fiat codes, enabled tokens, and last-known balances renders as soon as per-wallet cache files load, before any engine exists.
- One `EdgeCurrencyWallet` implementation. No parallel objects, no delegation layer, no polling.
- Engine-dependent methods keep working: they wait for the engine internally and reject if it fails or the wallet is deleted.
- First login (no cache) behaves exactly as it does on master.
- The GUI changes required by the new wallet-readiness semantics ship in the same phase ([section 4.2](#42-gui-integration-edge-react-gui)). A core change that breaks [FIO](#fio) refresh or action-queue checks is not done.
- Target size: a few hundred core lines plus two small GUI patches, not 3,000 (size actuals below).

Non-goals, as scoped on the call:

- Deferring or reordering engine creation. The engine [pixie](#pixie)'s imperative block was to run when it runs on master, with only the GUI's wait for it removed. This one was taken back up and shipped as the startup queue ([section 6](#6-phase-history-and-709-disposition)).
- The #709 bridge-churn work. Tabled; see [section 6](#6-phase-history-and-709-disposition) for the one commit worth salvaging.
- [yaob](#yaob) changes. Any diffing improvements belong in the yaob repo, not shimmed around in core.

The call's size target was "a few hundred core lines plus two small GUI patches, not 3,000", set against [#703](https://github.com/EdgeApp/edge-core-js/pull/703)'s ~3,200. The branch is larger than that target and still well under the anchor it argued against; the estimate covered one phase of source and excluded tests, which are more than half the diff. Numbers are in the [retrospective](#10-post-implementation-retrospective).

## 4. Design overview

The login path caches what the GUI renders and moves everything else behind it:

- **One cache file.** `encryptedAccountCache.json`, sealed in the account's local [disklet](#disklet) under a key of the account's own, holds the account boot state and, per wallet, its name, fiat code, enabled tokens, last-known balances, receive addresses, `otherMethods` names, and public keys ([section 4.1.1](#411-cache-file)).
- **One read, one dispatch pair.** A bulk loader reads that file right after the plugins load and seeds Redux with two actions, one for the account and one carrying every wallet ([section 4.1.2](#412-load-path)). The account repo sync and the authoritative file loads run deferred behind the emit.
- **A gate that no longer waits for engines.** The `walletApi` gate drops its `engine != null` condition. A wallet object emits as soon as its state is in Redux ([section 4.1.3](#413-gate-change)).
- **The engine as an awaitable dependency.** `makeCurrencyWalletApi` loses its `engine` and `tools` constructor parameters; methods that need them await internal waiters, and methods that read Redux are unchanged because the cache seeded that Redux ([section 4.1.4](#414-makecurrencywalletapi-changes)).
- **One writer.** A single throttled account-level saver owns the file. One sync window costs one write, however many wallets changed ([section 4.1.5](#415-save-path)).
- **A queue in front of engine startup.** Engine creation drains 8 wallets at a time, with the wallet the user opened moved to the front ([section 6](#6-phase-history-and-709-disposition)).

The wallet object is created once and never replaced. When the engine lands, the same object starts answering engine-backed calls. [yaob](#yaob) reference stability is preserved by construction: the [pixie](#pixie) output map and the `walletApi` object are the same ones master already uses.

Work splits across two repos:

| Repo | Deliverable | Scope |
|---|---|---|
| edge-core-js | [#733](https://github.com/EdgeApp/edge-core-js/pull/733) | Cache file and cleaners, bulk load path, gate change, API waiters, account cache saver ([section 4.1](#41-detailed-design-edge-core-js)), engine startup scheduler ([section 6](#6-phase-history-and-709-disposition)) |
| edge-react-gui | [#6080](https://github.com/EdgeApp/edge-react-gui/pull/6080) | Engine-readiness gates for action-queue balance effects and [FIO](#fio) refresh, `waitForWalletOtherMethods` helper ([section 4.2](#42-gui-integration-edge-react-gui)) |

How a cache-window method call resolves once both land (symbols as shipped):

```mermaid
sequenceDiagram
    box edge-react-gui (RN main thread)
        participant GUI
    end
    box edge-core-js (WebView, across the yaob bridge)
        participant W as walletApi (single object)
        participant R as Redux
        participant Q as engine-scheduler
        participant E as engine
    end

    GUI->>W: balanceMap getter
    W->>R: read balanceMap (cache-seeded)
    R-->>GUI: last-known balance, instantly
    GUI->>W: makeSpend()
    W->>Q: bumpEngineQueue(walletId)
    Note over W: await getEngine() via ai.waitFor
    Q->>E: makeCurrencyEngine (front of queue)
    E-->>W: engine in pixie output
    W->>E: engine.makeSpend()
    E-->>GUI: EdgeTransaction
```

### 4.1 Detailed design: edge-core-js

A first login with no cache on disk must run exactly the code it ran before this design, which is a standing requirement of this section and is guarded by [test case 1](#5-testing).

#### 4.1.1 Cache file

One file in the account's local [disklet](#disklet) holds the account boot state and every wallet's cached UI state, public keys included. Storing per-wallet data in one account-level file rather than a file per wallet is [decision 7.6](#76-one-account-cache-file-not-per-wallet-files).

The file is written to two alternating slots, `encryptedAccountCache.json` and `encryptedAccountCache.2.json`, each carrying a monotonic `sequence`; the reader takes the newest slot that decrypts and parses, which is the torn-write defense ([decision 7.10](#710-two-slot-alternation-because-the-disklet-has-no-rename)).

Both slots are sealed with core's `encryptDisklet` over the account's plain local folder (`makeAccountCacheDisklet` in `src/core/account/account-cache-file.ts`), under the account cache key. `makeAccountCacheKey` derives that key from the account repo's `dataKey`, taken from the stash's full wallet info: `hmacSha256(dataKey, utf8.parse('edge-core-js account cache'))`, with the fixed label as the HMAC key and the `dataKey` as the message. Every other HMAC core computes from a `dataKey` is keyed with that `dataKey` (repo file names, data store ids, split-wallet keys, and the wallet ids `makeKeyInfo` derives, the account repo's own id included, whose base58 form names the folder the slots sit in). The cache key is therefore the account's own: it equals none of those values, and nothing sealed with the plain `dataKey` (the synced repo, a wallet's local encrypted disklet) opens as a cache slot. The folder itself stays the plain one `EdgeAccount.localDisklet` exposes; only the two sealed names are core's. The slot names and the label are on-disk format: changing either opens no existing slot, so every device boots cold once, and a rename also strands the old slots, so either change needs a migration.

A slot that is missing, is not an `EdgeBox`, fails the SHA-256 checksum `decrypt` keeps inside the ciphertext (changed bytes, or a slot sealed for another account), has bad padding, or fails its [cleaner](#cleaner) is skipped the way a torn slot is. The boot logs one `warn` line per skipped slot, `Login: account cache slot <name> skipped: <reason>`. `loadAccountCache` reads a slot in the steps `encryptDisklet.getText` takes (read the text, parse the `EdgeBox`, decrypt, run the [cleaner](#cleaner)), and the reason is a fixed text for the step that failed: the file is missing or cannot be read, the text is not JSON or not an `EdgeBox`, the decrypt failed (checksum, padding or encryption parameters), or the decrypted file fails its cleaner. No text from the error itself reaches the log, since a parse or decode error can quote the slot's text and a cleaner error quotes the rejected value and a field path whose keys can be wallet and token ids. With both slots skipped, the boot takes its cold path. Why the whole cache is sealed is [decision 7.2](#72-privacy-coins-the-whole-cache-moves-to-the-encrypted-disklet); the move itself is [section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed).

Schema, unchanged at version 2 apart from the `plainFilesDeleted` flag the plain-file pass adds ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)):

[`src/core/account/account-cleaners.ts`](https://github.com/EdgeApp/edge-core-js/blob/master/src/core/account/account-cleaners.ts)
```ts
export interface AccountCacheFile {
  version: 2
  customTokens: EdgePluginMap<EdgeTokenMap>
  /**
   * True when the account has legacy Airbitz-repo wallets. Their
   * wallet infos cannot be cached (they contain private keys), so
   * such accounts boot cold rather than briefly hiding wallets.
   */
  legacyWallets: boolean
  walletStates: EdgeWalletStates
  /**
   * Each plugin's `otherMethods` names, so `CurrencyConfig` can
   * expose delegating stubs even if the plugin has not loaded yet.
   */
  configOtherMethodNames: EdgePluginMap<string[]>

  /**
   * Every wallet's cached boot state, keyed by wallet id, so that a
   * warm boot reads one file for the whole account. A wallet with no
   * entry boots cold and derives its public keys.
   */
  wallets: { [walletId: string]: AccountCacheWallet }

  /**
   * True once the plain-file pass (`deletePlainCacheFiles`) has
   * completed for this account on this device. Because it lives
   * inside the seal, a later login skips the pass unless the account
   * folder lists a plain slot again.
   */
  plainFilesDeleted: boolean

  /**
   * Increases on every write. Two slots hold alternating generations,
   * so the reader can take the newest one that still decrypts and
   * parses; see `loadAccountCache`.
   */
  sequence: number
}

export interface AccountCacheWallet {
  walletInfo: { id: string; keys: object; type: string }
  name: string | null
  fiatCurrencyCode: string
  enabledTokenIds: string[]

  /** Integer strings. The `null` tokenId is spelled '' here. */
  balances: { [tokenId: string]: string }

  /** Per tokenId, without balances (`null` tokenId spelled ''). */
  addresses: {
    [tokenIdKey: string]: Array<{ addressType: string; publicAddress: string }>
  }

  otherMethodNames: string[]
}
```

The cleaner fills a missing `plainFilesDeleted` with `false`. A version-1 file (no `wallets`) fails the cleaner like any other unknown shape. Balances are last-known values and are explicitly allowed to be stale.

#### 4.1.2 Load path

The read happens once, at the account level, in the account [pixie](#pixie)'s boot block. Right after `waitForPlugins`, the boot reads both sealed slots of the account cache and takes the newest that decrypts and parses; on a hit it seeds the account slice, emits the account API, and seeds every wallet from the same file it just read. The account repo sync and the authoritative file loads then run deferred behind that emit, with bounded retries because the GUI already holds the account.

```mermaid
flowchart TD
    A[account pixie boot] --> B[waitForPlugins]
    B --> C[read encryptedAccountCache.json<br/>newest slot that decrypts and parses]
    C -->|hit, no legacy wallets| D[dispatch ACCOUNT_CACHE_LOADED<br/>emit the account API]
    C -->|miss, does not decrypt, corrupt,<br/>or legacy wallets| E[cold path: repo sync, then loadAllFiles]
    D --> G[seedWalletCachesFromAccount<br/>one CURRENCY_WALLETS_CACHE_LOADED]
    G --> I{walletApi gate<br/>publicWalletInfo + nameLoaded}
    I -->|opens| J[every EdgeCurrencyWallet emitted<br/>GUI renders from cache]
    D -. deferred, overwrites the seeded state .-> K[repo sync, loadAllFiles, builtin tokens]
    K --> L[engine startup drains through engine-scheduler]
    E --> I
    K -->|Login: complete| P[background: plain-file pass]
    E -->|Login: complete| P
```

The whole boot rides on two seeding actions. `ACCOUNT_CACHE_LOADED` seeds wallet states, custom tokens, and the per-plugin `otherMethods` names, and sets `keysLoaded` so wallet pixies spawn. `CURRENCY_WALLETS_CACHE_LOADED` carries one seed per wallet, and the wallet reducer's filter hands each wallet its own; a warm login therefore costs two seeding dispatches rather than two per wallet, and every pixie and watcher evaluates once against fully-seeded state. This is batching, not notification suppression: every consumer is still notified, once, with the final state, so it carries none of the missed-update risk that tabled [#709](https://github.com/EdgeApp/edge-core-js/pull/709) ([section 6](#6-phase-history-and-709-disposition)).

Each wallet's seed populates its Redux slice:

- `balanceMap` from cached balances, with a dirty-wins guard: the reducer ignores a cached value for any token the engine or a user action has already touched, so the cache never overwrites live data.
- `name`, setting `nameLoaded`, and `fiatCurrencyCode`, setting `fiatLoaded`, which is what opens the gate in [section 4.1.3](#413-gate-change).
- `enabledTokenIds`, the per-[tokenId](#tokenid) receive addresses, the `otherMethods` names, and `publicWalletInfo`.

The later `loadNameFile` / `loadFiatFile` / `loadTokensFile` dispatches overwrite the cached values with the authoritative synced-repo values, exactly as they overwrite initial state on master. One of those loads needs a gate of its own: `loadTokensFile`'s legacy branch names currency codes rather than [tokenIds](#tokenid), and converting them against the builtin definitions that are still loading in parallel would map every code to nothing, so it waits for those definitions before converting. If the user renamed the wallet on another device, the cache shows the old name for a second or two, then corrects. Same class of staleness the GUI already tolerates for balances.

The account cache is the only cache a wallet reads. A wallet activated after login misses the bulk seed, and its own pixie looks its entry up in the same account cache (the session's memo of it, or both sealed slots when there is no memo). A wallet with no entry there boots cold: `getPublicWalletInfo` derives its public keys with `tools.derivePublicKey`, and its name and tokens come from the synced repo. No per-wallet file is read on any path.

If neither slot decrypts and passes its [cleaner](#cleaner), or the account holds legacy Airbitz wallets whose infos cannot be cached, the boot skips the seed entirely and runs the cold path: repo sync, then `loadAllFiles`, then the gate opens on the conditions master uses. Cold-start behavior is unchanged, guarded by [test case 1](#5-testing).

After `Login: complete`, which on the cache-seeded path follows the deferred loads and on the cold path follows `makeAccountApi`, the boot starts the plain-file pass in the background without awaiting it. It deletes the plain cache files earlier versions wrote, unless the loaded sealed cache records a completed pass and the account folder lists no plain slot ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)). The boot reads that record from any slot that decrypts and parses, a `legacyWallets` slot included, before choosing its path.

#### 4.1.3 Gate change

The `walletApi` pixie's gate, before and after:

```ts
// before
if (engine == null || publicWalletInfo == null || !nameLoaded) return
// after
if (publicWalletInfo == null || !nameLoaded) return
```

With the cache present, `publicWalletInfo` and `nameLoaded` are satisfied by the [load path](#412-load-path) and the wallet emits within one pixie tick of the cache read. Without the cache, `nameLoaded` flips only after `loadNameFile`, which still sits after engine creation, so the no-cache path runs exactly master's code.

`engineStarted` (`currency-wallet-pixie.ts:224-285`) keeps its own conditions; the creation block it guards runs through the startup queue ([section 6](#6-phase-history-and-709-disposition)).

#### 4.1.4 makeCurrencyWalletApi changes

`makeCurrencyWalletApi` (`src/core/currency/wallet/currency-wallet-api.ts:93`) drops `engine` and `tools` as parameters; the [cross-repo sequence diagram](#4-design-overview) shows how a GUI call rides these waiters across the [yaob](#yaob) boundary. Internal waiters replace them:

[`src/core/currency/currency-selectors.ts`](https://github.com/EdgeApp/edge-core-js/blob/9f28c9ffcbd7f647e0832ca482d480dc5203274c/src/core/currency/currency-selectors.ts)
```ts
/**
 * Waits for a wallet's engine to exist. The wallet API object can
 * exist before its engine does (a cache-seeded login), so
 * engine-backed methods wait here instead of throwing. Bails out if
 * the wallet is deleted mid-wait, and re-throws `engineFailure` so a
 * broken plugin surfaces as a rejection instead of a hang.
 */
export function waitForCurrencyEngine(
  ai: ApiInput,
  walletId: string
): Promise<EdgeCurrencyEngine> {
  // The caller needs this engine now, so skip the startup queue:
  bumpEngineQueue(ai, walletId)

  return ai.waitFor((props: RootProps): EdgeCurrencyEngine | undefined => {
    checkCurrencyWallet(props, walletId)
    return props.output.currency.wallets[walletId]?.engine
  })
}
```

The wallet API holds one waiter per dependency class: the engine, the plugin tools, and the storage repo.

[`src/core/currency/wallet/currency-wallet-api.ts`](https://github.com/EdgeApp/edge-core-js/blob/9f28c9ffcbd7f647e0832ca482d480dc5203274c/src/core/currency/wallet/currency-wallet-api.ts)
```ts
  function getEngine(): Promise<EdgeCurrencyEngine> {
    return waitForCurrencyEngine(ai, walletId)
  }

  async function getTools(): Promise<EdgeCurrencyTools> {
    return await getCurrencyTools(ai, pluginId)
  }

  /**
   * Methods that write synced-repo files need the storage wallet,
   * not the engine. The repo loads well before the engine,
   * so this wait is much shorter than `getEngine`.
   * A ready repo always wins: an unrelated engine failure must not
   * break storage-backed methods, so the failure check only matters
   * while the repo is still missing (the engine pixie died before
   * `addStorageWallet`, so the repo is never coming).
   */
  function getStorage(): Promise<true> {
    // The repo loads inside the queued startup work, so a caller
    // waiting on storage wants this wallet at the front too:
    bumpEngineQueue(ai, walletId)

    return ai.waitFor((props: RootProps): true | undefined => {
      if (props.state.storageWallets[walletId] != null) return true
      checkCurrencyWallet(props, walletId)
    })
  }
```

This is the `waitForCurrencyWallet` pattern (`src/core/currency/currency-selectors.ts:31-53`) with `walletApi` swapped for `engine`, keeping both of its guards (`checkCurrencyWallet` throws for a deleted wallet or an `engineFailure`). `waitForCurrencyEngine` lives in `currency-selectors.ts` because the account-level engine methods (`getActivationAssets`, `activateWallet`, `getDisplayPrivateKey`, `getDisplayPublicKey`) now ride the same waiter instead of throwing pre-engine, reading the account's wallet list only after the wait so wallets that finish loading during it are included ([`987632ca`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/987632ca7d487b15ea71e851f14d5b6888ad209b)). The `bumpEngineQueue` calls are the startup queue's priority hook ([section 6](#6-phase-history-and-709-disposition)).

Method classification. Everything that reads Redux state on master keeps its current body and works pre-engine because the cache seeded that state. Everything that touches `engine.` gains an `await getEngine()`:

| Serves from Redux (no code change) | Engine-gated (`await getEngine()`) |
|---|---|
| `balanceMap` / `balances` | `makeSpend`, `signTx`, `broadcastTx`, `saveTx` |
| `name`, `renameWallet`* | `sweepPrivateKeys`, `signMessage`, key export |
| `fiatCurrencyCode`, `setFiatCurrencyCode`* | `getMaxSpendable`, fee/quote paths |
| `enabledTokenIds`, `currencyConfig` accessors | `resyncBlockchain`, `dumpData`, staking actions |
| `stakingStatus`, served from the cache because the GUI subtracts locked stake from the balance, so an empty stake over a cached balance reports more spendable than the wallet holds | |
| `paused`, `changePaused`** | `getTransactions`, `getTransactionCount` ([decision 7.3](#73-gettransactions-stays-engine-gated)) |
| | `getAddresses`, `getReceiveAddress` (cache-assisted: served pre-engine from the per-tokenId address cache on any chain, then reconciled against the engine, [decision 7.4](#74-getaddresses-serves-the-cache-pre-engine-and-reconciles)) |
| | `otherMethods` (delegating stubs from cached names, [section 4.1.6](#416-yaob-and-reference-stability)) |

\* Mutations that write synced-repo files (`renameWallet`, `setFiatCurrencyCode`, `changeWalletSettings`) gate on `getStorage()`, not the engine. They dispatch to Redux the way master does, so the GUI sees the change immediately through the normal update path; no manual `update()` calls, because the one wallet object flows through the existing pixie watcher. `changeEnabledTokenIds` instead waits for the builtin-token definitions (its filter would otherwise silently drop builtin ids on a warm boot), bumps the wallet up the startup queue (the token file writer gates on `tokenFileLoaded`, which the queued startup block sets, so an unbumped toggle could sit in Redux unwritten for as long as the queue takes) and, since the write-path followup, applies the caller's change as toggles over the current list rather than replacing it, so a call built against a stale cached list cannot erase enablement changes synced from another device ([`3bbc97fd`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/3bbc97fdde7fc8ad550c778f3a0ac921038c4e3c)). `changeWalletStates` at the account level waits for `walletStatesLoaded` for the same reason: a change diffed against cache-seeded records could no-op and then be silently reverted by the load ([`dc1cb707`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/dc1cb70763ef04ac7f030faa80983650c1abdb32)). The plugin/swap settings writers wait for `pluginSettingsLoaded`, merge into the freshly read file rather than rebuilding it from Redux, and serialize per account, so neither a racing load nor a concurrent local write can drop another plugin's settings ([`e9027da6`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/e9027da6eeff15ef4e993d621d0d169af1b98099)).

\** `changePaused` before the engine exists reduces to updating Redux pause state that `engineStarted` already consults. The GUI's WalletLifecycle tolerates this ([section 4.2.1](#421-walletlifecycle-no-change-required)).

The pre-engine serve gate is `opts.forceIndex == null && cachedAddresses.length > 0 && engineFailure == null && engine == null`, and a serve also bumps the wallet to the front of the startup queue, since a caller on an address screen wants this engine early. Every chain serves the cache and no caller opts in; the `allowCached` option and the `hasStableAddresses` hint that once gated this are gone ([decision 7.9](#79-the-provisional-receive-affordance-reverted)). Correctness moved from a gate to a reconcile: a query answered from the cache is recorded, re-asked of the engine in the background once it loads, and `rememberAddresses` emits `addressChanged` when the engine's first answer differs, so every consumer re-queries. An engine that confirms the cached answer emits nothing. Review turned up three details the mechanism depends on:

- At most one reconcile runs per token query. Several consumers can be served the same cached answer before the engine lands (the receive scene alone asks twice, since `getReceiveAddress` goes through `getAddresses`), and only the first engine reply can settle the correction. A second reply would find the correction already consumed and would then overwrite the stored addresses through the same dispatch WITHOUT emitting, which is precisely the silent staleness this mechanism exists to prevent.
- The cache is not served once `engineFailure` is set. A failed engine leaves `walletOutput.engine` null forever, so an unguarded cache serve would answer this method happily for the rest of the session and make a broken wallet indistinguishable from a healthy one on the one method that never reaches `getEngine()`. With the guard the query falls through and rejects with the engine's real error, matching every other engine-backed method.
- The reconcile's engine wait is not an app-visible error at teardown. A logout destroys the pixie under the pending wait and a wallet deletion drops it from the state, so an unguarded rejection would reach `onError` and surface a shutdown or wallet-missing error after the user has left the account. Both are swallowed, because the correction they were going to deliver is moot once the wallet is gone (test case 44).

The rationale and its accepted tradeoff are [decision 7.4](#74-getaddresses-serves-the-cache-pre-engine-and-reconciles).

The method bodies were mechanical as predicted; the getter surface was not (~160 lines the first draft's "mostly mechanical" claim never covered): `disklet`/`localDisklet` are backed by storage-wallet state that does not exist yet when a wallet emits from cache (fixed with lazily-built bridgified fallback disklets), `otherMethods` needed a stable bridgified `{}` plus post-engine caching for yaob reference rules, `publicWalletInfo` needed a Redux-backed getter for the [decision 7.1](#71-ui-state-stays-out-of-the-public-key-cache) upgrade seam, and `getStorage`'s failure ordering (a ready repo wins over an unrelated `engineFailure`) was unspecified until review forced it.

#### 4.1.5 Save path

One `cacheSaver` sub-pixie at the ACCOUNT level is the only writer of the cache ([decision 7.6](#76-one-account-cache-file-not-per-wallet-files)):

- On each pixie update, compare the account slices against the last-saved snapshot, plus a stamp of every active wallet's cache-relevant Redux references (`addresses`, `balanceMap`, `enabledTokenIds`, `fiat`, `name`, `otherMethodNames`, `publicWalletInfo`). The slices are immutable, so an unchanged reference means unchanged content and this stays a reference scan.
- On change, write the next slot, throttled to at most one write per 5 s for the whole account, trailing edge. A sync window where 194 engines all report balances costs one write, not 194. Each write is sealed under the account cache key ([section 4.1.1](#411-cache-file)), one encrypt of the whole file. Each session's first save also re-reads both slots to pick the slot it starts from, so it pays two decrypts as well, about 5 s after login while the engines drain.
- The snapshot also carries the Redux `plainCacheFilesDeleted` flag, and a change of it marks the cache dirty: the save after a completed plain-file pass writes `plainFilesDeleted: true` ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)).
- A cold start never caches placeholder values: a wallet that has not finished loading its authoritative files is skipped.
- Wallets that are not running this session keep the entry they already had, so an archived wallet stays warm when it is turned back on. Entries for wallets the account no longer has are dropped, which is what bounds the file's size.
- Guard writes against post-logout, and stop after 3 consecutive failures. The logout guard is a destroy flag on the saver, not the account's presence in Redux: redux-pixies serves a destroyed pixie its last props, so a state read still reports the account as present and would let a write already on the chain through.
- Each completed write logs its generation, the wallet count it carried, and how long it took, at `info`; a write slower than 5 s (`accountCacheSaverConfig.slowWriteMs`, above every measured value except the one 11.4 s outlier in [section 6.5](#65-followup-write-cost-visibility-landed)) logs at `warn` so it reaches the log server. The write is the design's whole cost and nothing else reports it, but unlike the one-shot `Login:` breadcrumbs the throttle bounds this line per window for the whole session, so the default level cannot carry every write.

Staleness containment is structural: the cache is only ever read for wallet IDs that exist in the account's encrypted key state. A stale entry is dead data, never a resurrected wallet in the UI.

Write-path staleness ([audit trail in section 6.2](#62-followup-write-path-staleness-fixes-landed)): every load that can race an in-window user change merges per field instead of whole-value. Enabled tokens keep a per-toggled-id dirty set that a racing token-file load merges over the loaded list, cleared once the token file write lands ([`3bbc97fd`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/3bbc97fdde7fc8ad550c778f3a0ac921038c4e3c)); account-level custom tokens keep a per-token-id dirty set with the same merge, cleared by a new `ACCOUNT_CUSTOM_TOKENS_SAVED` dispatch once the saver writes ([`7a809228`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/7a80922884fe4f8621764b56785d125efa9ee0fc)); plugin and swap settings track dirty plugin ids per map ([`e9027da6`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/e9027da6eeff15ef4e993d621d0d169af1b98099)). The account-level token saver never writes before `customTokensLoaded`, because it rebuilds the whole file from Redux and a cache-seeded map would delete tokens another device added ([`d8c48b20`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/d8c48b200a2c2b0e67331cda043c81979dab10dd)), and the account cache saver ref-compares `currencyWalletIds`, from which it derives its `legacyWallets` flag at write time ([`9b4fe78b`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/9b4fe78be5c9a8c0e219f3e4fb78650732573ef7)). The whole-value wallet files (name, fiat, wallet settings) use write generations instead of a dirty flag: each user change bumps the wallet's generation for that file, each loader captures the generation before its disk read and dispatches it as `loadGen`, and the reducer applies a loaded value only when the generations match. A load that began before the change read the disk too early and is dropped; a load that began after it saw the write and applies, so a rename pulled from another device lands without waiting for the sync server to echo the local write.

#### 4.1.6 yaob and reference stability

Nothing new crosses the bridge. The GUI sees the same `EdgeCurrencyWallet` object with the same property surface; the pixie watcher's existing `update()` calls (`currency-wallet-pixie.ts:490-492`) propagate cached-then-live value changes the same way live-only changes propagate on master. The account's `currencyWallets` map remains the pixie output object (`src/core/account/account-api.ts:650`), so William's `===` stability requirement holds without any merge getter.

One visible seam: `wallet.otherMethods` ([decision 7.8](#78-othermethods-names-are-cached-and-served-as-delegating-stubs)). It is an object of delegating stubs, one per known method name: each stub awaits the engine and forwards through the source object (preserving the plugin's `this`), resolving against the live engine on every call so a resync never leaves a stale capture, and rejecting cleanly when the loaded engine lacks the method. Names come from the cache on a warm login (before the engine exists) and from the live engine otherwise, and they persist in the account cache on every save. The object keeps its identity as long as the known name set is unchanged, which is the common warm-boot case; when a name first appears (a cold login's engine landing, an upgraded cache with no names yet, a plugin adding methods) the getter rebuilds it as a new bridgified object, because yaob only serializes the properties an object had when it first crossed the bridge (verified empirically during review: `update()` cannot add properties to an existing facade). The pixie watcher's `update()` then delivers the swapped value, exactly how the old engine-swap propagated. Pre-engine with no cached names this is `{}`, the original guarantee, so property probes like `wallet.otherMethods.foo == null` stay safe. `currencyConfig.otherMethods` keeps the plugin's own object verbatim whenever the plugin is loaded (always the case in the shipped app); the account cache's per-plugin name list only builds fallback stubs if plugin loading ever defers past the account emit. The GUI call sites patched in [section 4.2.3](#423-othermethods-one-patch-required) keep working, and on warm logins the FioActions TypeError class retires because the stub exists before the engine does.

#### 4.1.7 waitForCurrencyWallet semantics

`waitForCurrencyWallet` resolves when `walletApi` exists. After this change that is pre-engine, so its meaning shifts from "wallet fully ready" to "wallet object exists," and `waitForAllWallets` shifts with it. Internal core callers (`src/core/login/keys.ts:383`, `account-api.ts:726`) want the object, not the engine, so they are unaffected. The GUI call sites were audited individually; findings and required patches are in [section 4.2](#42-gui-integration-edge-react-gui). This call and the internal waiters are both priority hooks into the engine queue ([section 6](#6-phase-history-and-709-disposition)).

#### 4.1.8 Boot outcomes

What a login does is the product of what is on disk and what the account holds, and the individual rules are in [4.1.1](#411-cache-file), [4.1.2](#412-load-path), and [4.1.5](#415-save-path). Those sections are the source of truth; this table is an index into them and loses on any disagreement. Rows are the configurations a real device can reach.

| On disk | Account emits | Wallet state comes from | Boot disk reads | Next write |
|---|---|---|---|---|
| No sealed slot (first login, or the first login after the update on a device with only plain files from 2.55.1 or older) | after repo sync and `loadAllFiles`, as on master | the authoritative files, public keys derived | today's reads | a version-2 file, once the loads land |
| Version-2 file, no legacy wallets | right after `waitForPlugins` | the same file, one dispatch for every wallet | both slots, each decrypted | version 2, next slot |
| Version-1 file (no `wallets`) | after repo sync and `loadAllFiles` | the authoritative files | both slots, the cleaner rejects them | a fresh version-2 file |
| Any file, but the account has legacy Airbitz wallets | after repo sync and `loadAllFiles` | the authoritative files | today's reads | a version-2 file with `legacyWallets: true`, which keeps the next boot cold |
| Newest slot torn or changed, older slot decrypts and parses | right after `waitForPlugins`, from the older generation | the older generation | both slots, one failing | the damaged slot, which repairs it |
| Neither slot decrypts and parses (both damaged, sealed for another account, or not sealed at all) | after repo sync and `loadAllFiles` | the authoritative files | both slots, both failing | a fresh version-2 file |
| A wallet activated after the seed | already emitted | the session's memo of the account cache, or both slots when there is none; a wallet with no entry derives its keys | none with the memo, else both slots | the whole account, next throttle window |

Every row then runs the plain-file pass in the background after `Login: complete`: one `list` of the account folder, plus the deletes when the loaded cache has no completed pass or a plain slot is listed ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)).

The archived case cuts across every row: a wallet that is not running keeps whatever entry it already had, so turning it back on is warm, and entries for wallets the account no longer has are dropped so the file cannot grow without bound ([section 4.1.5](#415-save-path)).

### 4.2 GUI integration: edge-react-gui

Every GUI surface that consumes wallet readiness was audited against the new semantics; the [cross-repo sequence diagram](#4-design-overview) shows what these surfaces observe from the far side of the [yaob](#yaob) boundary during the cache window. Findings, with the required patches marked (the audit turned out incomplete: one caller surfaced only at runtime, [section 4.2.3](#423-othermethods-one-patch-required)):

#### 4.2.1 WalletLifecycle: no change required

`src/components/services/WalletLifecycle.ts` batches wallet boot (8 concurrent on iOS, 3 on Android; line 27) by walking the sorted list and calling `wallet.changePaused(false)` on paused wallets (119-134, 180). Its only engine-dependent wait is a `watch('syncRatio')` bounded by a 5-second timeout per boot slot (190-200), so wallets that appear pre-engine degrade to "unpause batch, 5 s, next batch" in the worst case; no loop, no stall. The dedup set at line 129 prevents re-queueing while a boot is in flight. Pre-existing (not introduced by this change): a rejected `changePaused` leaks its boot slot (202-204); worth fixing opportunistically, not a blocker.

#### 4.2.2 waitForCurrencyWallet call sites: one patch required

- `controllers/action-queue/runtime/checkActionEffect.ts:122-123` reads `wallet.balanceMap` immediately after awaiting the wallet. Pre-engine it now sees cached (possibly stale) balances instead of live ones, which could mis-evaluate a balance effect. **Patch: while `wallet.syncStatus.totalRatio` is under `DONE_THRESHOLD` (0.999), the effect reports itself not-yet-effective with a 15 s retry delay, so the balance comparison only ever runs against a synced engine.** A retry suits the action queue, which already re-checks effects on a delay; the loan flow's [`syncRatio`](#syncratio) watch (`waitForLoanAccountSync.ts:8-13`) is the same gate written as a wait. Cached data cannot satisfy it because sync status is excluded from the cache file ([section 4.1.1](#411-cache-file)).
- `controllers/action-queue/runtime/evaluateAction.ts:204-326,489` and `controllers/loan-manager/redux/actions.ts:126,229` feed the wallet into borrow engines and `broadcastTx`/`makeSpend`. Those calls now pend on `getEngine()` internally and then complete; correct behavior, just later. No change.
- `controllers/action-queue/display.ts`, `push.ts`, `CreateWalletCompletionScene.tsx:145` read only config/info or set UI status. Engine-free. No change.

#### 4.2.3 otherMethods: one patch required

No wallet-list-render path touches `otherMethods`. All uses sit inside specific flows ([FIO](#fio), migrate/sweep, staking adapters, WalletConnect, resync menu). The call sites that can race the cache window:

- `Services.tsx:84-94` runs `refreshAllFioAddresses` after `await account.waitForAllWallets()`, and `FioActions.tsx:39` then calls `fioWallet.otherMethods.fetchFioAddresses(...)`. With `waitForAllWallets` now resolving pre-engine, that is a method call on `{}`. **Patch: await `waitForWalletOtherMethods` on each FIO wallet before those refreshes.** The helper (47 lines, added in #6080) resolves as soon as the wallet's `otherMethods` carries names, which on a warm login is immediate, and rejects after a 10-minute bound sized for a 194-wallet account. Each wait is caught per wallet so one wallet that never loads cannot reject the whole gate, and the block returns without refreshing if the account logged out while it waited.
- `FioService.ts`'s periodic expired-domain check was not in the original audit and surfaced as a live red-alert crash on the sim. **Patch: skip FIO wallets whose `otherMethods.getFioAddresses` is still absent and let the next cycle retry them.** The check already runs on a timer, so skipping costs one cycle where a wait would hold a promise open. The fix also exposed a pre-existing stuck latch: `expiredChecking` was cleared only on the path that found names, so any other outcome disabled the check for the rest of the session. It now clears in a `finally`. "Two small GUI patches" was an audit result, and the audit was incomplete.
- `WalletConnectService.tsx:51-54` only null-probes `wallet.otherMethods.parseWalletConnectV2Payload`, which is safe against the stable `{}` guaranteed in [section 4.1.6](#416-yaob-and-reference-stability). No change.

#### 4.2.4 Sync indicators: no change required

`WalletSyncCircle.tsx` clamps `syncRatio` below 0.05 to a minimum ring (34-36) and hides it only above 0.999 (75), so a cached-balance wallet at ratio 0 renders as a normal syncing wallet, balances visible, ring spinning. `useAccountSyncRatio.tsx:54` treats missing ratio as 0 for the account progress bar. `BuyCrypto.tsx:90` and `useIsAccountFunded.ts:21` already treat `< 1` as unsynced, which remains the right conservatism for spend paths.

#### 4.2.5 Receive scene: no change required

`RequestScene.tsx` calls `wallet.getAddresses({ tokenId })` on mount and subscribes to the wallet's `addressChanged` event, re-running that query whenever it fires. That is exactly the contract [decision 7.4](#74-getaddresses-serves-the-cache-pre-engine-and-reconciles) provides: the first call is answered from the cache so the QR renders immediately on a warm login, and if the engine goes on to derive a different address the wallet emits `addressChanged` and this handler picks it up. A provisional affordance and an `allowCached` opt-in were tried here and reverted ([decision 7.9](#79-the-provisional-receive-affordance-reverted)); no scene code replaced them.

#### 4.2.6 Wallet-scoped scenes: one patch required

Opening a wallet-scoped scene is the clearest "the user wants this wallet" signal the GUI has, and the queue in [section 6](#6-phase-history-and-709-disposition) can only act on a signal it is given. `withWallet.tsx` therefore calls `account.waitForCurrencyWallet(walletId)` on mount purely for its side effect: the call moves that wallet's engine startup to the front of the core's post-login queue, and its result is discarded because the existing effect below it already handles a deleted or broken wallet. The null check keeps the patch working against a core that predates the method.

## 5. Testing

Adopt the two determinism mechanisms from #703's test suite (the tests are the strongest part of that PR, though the harness credit was optimistic: the fake plugin still needed the engine gate, a creation-order hook, a public-key check gate, and latent fixes before these cases could exist):

- An engine gate on the fake plugin (`createEngineGate`): block `makeCurrencyEngine` until the test releases it, so "during the cache window" is a controlled state, not a race.
- Saver throttle override (50 ms in tests).

Cases:

1. Cold login, no cache files: wallet emits only after engine + name load; identical to master (regression guard).
2. Warm login, engine gated: wallet emits with cached name, fiat, enabled tokens, balances; balance reads match the cache.
3. Engine released: live balances overwrite cached ones; no flicker back to cached values; the wallet object reference is unchanged.
4. `makeSpend` called during the window: pends, then completes after engine release.
5. Engine failure during the window: pending engine-gated calls reject with `engineFailure`.
6. Wallet deleted during the window: pending calls reject with the does-not-exist error; no dangling promise.
7. `renameWallet` during the window: Redux updates, GUI-visible name changes, cache file re-saves with the new name.
8. Logout during a pending throttled save: no write after logout.
9. Corrupt / old-version cache file: [cleaner](#cleaner) rejects, cold path runs, file is overwritten on next save.
10. Balance change after engine start: cache file updates within one throttle window (checks the saver actually fires).
11. `otherMethods` is `{}` pre-engine and carries the engine's methods (callable through the bridge) post-engine.

All 11 live in `test/core/currency/wallet/wallet-cache.test.ts`, alongside 11 scheduler cases in `engine-scheduler.test.ts`. The numbered cases here are design scenarios, and several take more than one assertion apiece: the three suites hold 87 `it()` blocks in total (41 in `wallet-cache.test.ts`, 34 in `account-cache.test.ts`, 12 in `engine-scheduler.test.ts`).

In `test/core/account/account-cache.test.ts` ([section 6.1](#61-phase-3-account-startup-cache)):

12. Cache-coverage exhaustiveness: enumerate the `EdgeCurrencyWallet` properties the wallet-list scene renders pre-engine and assert each is either seeded by the wallet's account cache entry (`AccountCacheWallet`) or present in the documented engine-gated set from [section 4.1.4](#414-makecurrencywalletapi-changes). A newly added wallet property fails the test until it is classified. This is the single-implementation replacement for the compile-time forcing function #703 got from its typed mirror object: there, TypeScript forced a caching decision per property; here, this test does.
13. Warm account login with the account cache present: `makeAccountApi` emits before `loadAllFiles` completes, wallet pixies start immediately, and the cold path (no account cache) runs master's account boot unchanged.
14. Bulk seed dispatch count: a warm login with N wallets fires exactly two seeding dispatches (one `ACCOUNT_CACHE_LOADED`, one `CURRENCY_WALLETS_CACHE_LOADED`), every wallet gate opens from the bulk tick, and a wallet activated after login still seeds through its [pixie](#pixie)'s fallback read.

Same file, one case per two-device sequence the write-path audit found ([section 6.2](#62-followup-write-path-staleness-fixes-landed)), with the repo-ahead-of-cache divergence produced deterministically by stalling the cache saver for a session:

15. Custom token added in the boot window: the account token saver never writes the cache-seeded map, and the racing load merges per token id, so a token synced from another device and the in-window addition both reach disk and Redux.
16. Enabled-token toggle against a stale cached list: the call pends on the builtin definitions, lands as a toggle, and the racing token-file load preserves both the toggle and the other device's enablement.
17. Wallet-state change equal to the stale cache: the call waits for the wallet-state load and applies against the loaded record instead of silently no-oping and being reverted.
18. Settings write while Redux is behind the synced file: the writer merges into the freshly read file, so another device's settings survive on disk and a fresh login sees both.

Same files, for the address and `otherMethods` caches:

19. Pre-engine address serve: a warm wallet answers `getAddresses`/`getReceiveAddress` from the cache while its engine is still loading; the cached file carries the addresses per [tokenId](#tokenid) with balances stripped.
20. Rotating chains still gate: without the hint, a warm-login address query pends until the engine is released, exactly the pre-cache behavior.
21. A cached otherMethods name is callable before the engine exists; the call pends and then forwards.
22. A stale cached name rejects cleanly when the loaded engine lacks the method.
23. Retired with the version-1 upgrade ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)): a version-1 file now boots cold (test case 49), and the per-wallet files it fell back to are ignored (test case 48).
24. Config-level names persist in the account cache while the live plugin surface stays verbatim.
25. The cache-coverage classification gains a cache-assisted set (`getAddresses`, `getReceiveAddress`, `otherMethods`), so the exhaustiveness guard still forces a decision for new properties.

Same file, for the address reconcile ([section 6.3](#63-phase-6-provisional-receive-address-for-rotating-chains-landed)):

26. Address reconcile: on a warm login with the engine gated, `getAddresses({})` returns the cached address immediately and emits nothing; once the engine is released and derives a DIFFERENT address, the wallet emits `addressChanged` exactly once and the next query returns the engine's address.
27. Reconcile stays quiet on agreement: an engine that derives the same address the cache served emits no `addressChanged`.
28. `forceIndex` bypasses the cache: `getAddresses({ forceIndex: 0 })` on a gated wallet still waits for the engine, since a forced-index query wants a specific fresh address.
29. Torn-slot recovery: a boot whose newest slot is truncated part-way reads the older generation, emits from it, and targets the damaged slot on the next write.

Same file, for the startup window's own teardown:

30. Logout during engine startup: a wallet parked mid-startup (inside the public-key check, after the account API has emitted) surfaces no error when the account logs out and the block then resumes. The engine-startup block reads the account's tokens and settings after several awaits, and what makes that read safe is not a guard but redux-pixies handing a destroyed pixie its last cached props, so the account it reads is still there. The engine it goes on to build is killed by the post-creation `destroyed` check ([test case 6](#5-testing) covers the wallet-deletion path into the same kill).

In `account-cache.test.ts`, for the write generations ([section 6.7](#67-followup-the-post-review-followups-landed)):

31. A rename from another device applies after a local rename, because the load that the sync starts began after the local write.

In `engine-scheduler.test.ts` and `wallet-cache.test.ts`, for the reviewer-bot findings in the same section:

32. Logout releases in-flight startup slots for the next login: with one slot held open inside engine creation, a logout followed by a new login reaches engine creation while the old session's gate is still held.
33. Logout during engine startup swallows a late startup failure: an engine creation that fails after the account logged out emits no error.
34. A token toggle made before the token file loads reaches the cache once the load lands, even though the merged list is unchanged.
35. A name load that began before a local rename is dropped: with the fake disk's read gate parking the load on the value it already read, a rename in that window wins and the stale load does not apply.
36. A cache write left in flight by a logout lands before the next login writes: with the fake disk's write gate parking session A's write, session B's first write waits behind it and the two slots hold consecutive generations.
37. A wallet whose files have not loaded keeps its cache entry across a write: the saver's retention is keyed on the account's wallet list, not on the sparse `walletStates`.
38. A wallet keeps reaching the cache after a resync: the engine clear resets `tokenFileLoaded`, but the saver gates on a sticky `tokenFileEverLoaded`, so a rename made after the resync is written.
39. Adding a custom token to a legacy plugin (tools without `getTokenId`) while the engines are still queued waits for one of that plugin's engines instead of failing with "a wallet must exist".
40. That wait skips a wallet whose engine already failed: with the plugin's first wallet failed and its second still queued, the add waits for the second instead of rejecting with the first one's error.
41. A fallback read that outlives its logout does not seed the next session: with the loader's gate parking session A's pixie on the seed it read for an unarchived wallet, session B renames that wallet, and the parked read resumes into a destroyed pixie without touching B's name.
42. A wallet created after boot seeds from the cache when unarchived: the saver's write put it in the memo, so with the engine gated the unarchive emits the wallet from its entry, the same as a wallet the boot seeded.
43. Startup loads that outlive a logout do not touch the next session: with session A's fiat-file load parked past its read and the account logged out, a fiat code pushed from another device survives the parked load's release in the next session, because the startup block's dispatches go quiet at destroy.
44. A reconcile that outlives its logout stays silent: with the engine gated, a cached-address query parks its background reconcile on the engine wait, and logging out rejects that wait without reaching the context's `error` event.
45. An engine callback fired after its logout leaves the next session alone: the first session's callbacks are kept, and the balance one is called once the next login's wallet is up under the same id; that wallet keeps its own balance.
46. A staking query that outlives its logout reports no error: the engine's `getStakingStatus` is parked past the logout, and its rejection reaches nobody.
47. A token list survives an unreadable token file: with both token files corrupted on disk, the startup load keeps the cache-seeded list, and the next cache write still carries it.

For the move to the encrypted disklet ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)), each of these fails on v2.55.1 except 60, which passes there as a guard of this change's own reads, and 63 through 68, which cannot run there, since they need the account cache key:

48. A wallet missing from the account cache ignores its own files (`wallet-cache.test.ts`): with the wallet's entry removed from both sealed slots and a `publicKey.json` and `walletCache.json` written into its folder, the next login does not emit the wallet while its engine is held, and once released the engine receives the derived key, the wallet shows its synced name, and its engine methods work.
49. A version-1 account slot boots cold (`account-cache.test.ts`): both slots hold the version-1 shape, sealed, and a login with the builtin tokens held has not settled.
50. `getRawPublicKey` ignores `publicKey.json` (`account.test.ts`): an active and an archived wallet each hold one, the login's plain-file pass is held off both files so they are still listed at the calls, and both calls return the derived key.
51. `getDisplayPublicKey` ignores `publicKey.json` (`account.test.ts`): with the same files held on disk, the plugin's tools receive the derived key for both wallets.
52. Plain 2.55.1 slots are ignored on the first login after the update (`wallet-cache.test.ts`): with the sealed slots removed and `accountCache.json` and `accountCache.2.json` written with other keys, addresses, balance, tokens and name, the wallet does not emit while its engine and the builtin tokens are held; once released, every value is the engine's or the synced one, and the saver seals the derived key.
53. A sealed slot with changed bytes is skipped (`account-cache.test.ts`): one character changed inside the newest slot's ciphertext leaves the login warm from the older slot and logs one `warn` line naming the skipped slot and a failed decrypt, without its contents; with both slots changed, the login boots cold.
54. A slot sealed for another account is ignored (`account-cache.test.ts`): a second account on the same device, with the first account's sealed text copied into both of its slot names, boots cold.
55. The saver writes sealed slots under the account cache key (`account-cache.test.ts`): each slot is an `EdgeBox` whose raw text holds neither the wallet's name nor its id, it decrypts under the account cache key to a version-2 file holding both, it does not decrypt under the plain `dataKey`, and no plain slot exists.
56. Plain files are deleted after login (`account-cache.test.ts`, one case for a cache-seeded login and one for a cold login): both plain slots and the per-wallet pair of an active, an archived and a deleted wallet are gone, the folders' other files stay, files under the per-wallet names in the account folder included, and the next save records `plainFilesDeleted: true`.
57. An interrupted pass runs again (`account-cache.test.ts`): with one per-wallet delete failing on a first pass, the login completes, every other plain file goes, the plain slots included, and only the failed file stays listed; the next login removes everything.
58. No deletes once a pass has completed (`account-cache.test.ts`): with the flag saved and no plain slot listed, a `walletCache.json` written into a wallet's folder survives the next login, which deletes nothing under `local/`.
59. The 2.48.1 layout is cleaned (`account-cache.test.ts`): a device holding only per-wallet `publicKey.json` files and no account slot of either kind loses them after its cold login, and `getRawPublicKey` returns the derived keys.
60. An unsealed version-2 file at a sealed name boots cold (`account-cache.test.ts`): plain JSON written to `encryptedAccountCache.json` and `encryptedAccountCache.2.json` is not read.
61. A `legacyWallets` cache keeps its completed pass (`account-cache.test.ts`): a slot with `legacyWallets: true` and `plainFilesDeleted: true` sends the boot down its cold path, and that login deletes nothing under `local/`.
62. A listed plain slot runs the pass again (`account-cache.test.ts`): with `plainFilesDeleted: true` sealed and a plain `accountCache.json` plus a wallet's plain pair written back, as a downgrade to 2.49.0 through 2.55.1 leaves them, the next login deletes every wallet's pair and both plain slots, and the login after it deletes nothing under `local/`.
63. The account cache key is pinned (`account-cache.test.ts`): `makeAccountCacheKey` of a fixed `dataKey` equals the HMAC-SHA256 keyed by the label over that `dataKey`, and differs from the swapped form.
64. Sealed public keys are used (`wallet-cache.test.ts`): with keys the private keys do not derive sealed into every entry and the engine held, `getRawPublicKey` and `getDisplayPublicKey` answer the loaded wallet with the sealed keys and derive for an archived one, and the engine starts with the sealed keys.
65. An entry with empty keys derives (`wallet-cache.test.ts`): with the plugin's `checkPublicKey` left out, a sealed entry whose `keys` is `{}` makes the engine start with the derived key and `getRawPublicKey` return it, and the saver then seals the derived key.
66. Each skipped slot is logged by a fixed reason, without its contents (`account-cache.test.ts`): the first login, with neither slot on disk, logs one `warn` line per slot saying the file is missing. Then, with a string sealed where the newest slot's schema wants a wallet's `sortIndex` number, and the other slot holding that box with a character outside the base64 alphabet, the boot logs one `warn` line per slot, naming it and the step that failed (the cleaner, the `EdgeBox`); neither line holds `sortIndex`, `walletStates`, `data_base64`, the character or a wallet id, and no log line holds the string.
67. A pass that ends after the login's other saves is still recorded (`account-cache.test.ts`): with the pass's deletes held until the saver has settled, the newest slot holds `plainFilesDeleted: false`; once the deletes finish, the flag change alone makes the saver write `plainFilesDeleted: true`.
68. A recorded pass that fails a delete keeps the plain slot listed (`account-cache.test.ts`): with `plainFilesDeleted: true` sealed, a plain `accountCache.json` and a wallet's `publicKey.json` written back, and that one delete failing, the next login leaves `accountCache.json` listed; the login after it, with deletes working, removes both files.

Verification. Performance is graded on physical hardware only; sim timings are not evidence. Measured on a Galaxy S9 (Android 10, release builds, the 194-wallet account, warm login; full method and raw tables in the [physical-device findings doc](https://gist.github.com/j0ntz/63c36e14285a638bc8874cb74e11d58e), [pinned](https://gist.github.com/j0ntz/63c36e14285a638bc8874cb74e11d58e/42ab2ddacf097d093ee8315f5fe750b7cc947d9f)): v2 seeds balances in 341 ms mean from [PIN](#pin) entry to the account-cache emit (range 305-411 ms over five iterations) with zero per-wallet file reads (the bulk loader), and the dispatch/store-transit epsilon is below measurement resolution; develop on the same device pays a ~57 s serial gap after account login plus ~23 s reading the 194 wallet files before balances render; #703 seeds in the same sub-second envelope as v2. Functional behavior (no timing claims) was verified in-app on the iOS sim, evidence on the PRs ([phases 1-2](https://github.com/EdgeApp/edge-core-js/pull/733#issuecomment-5015250816), [gui screenshots](https://github.com/EdgeApp/edge-react-gui/pull/6080), [phase 4](https://github.com/EdgeApp/edge-core-js/pull/733#issuecomment-5040277532), [phase 5](https://github.com/EdgeApp/edge-core-js/pull/733#issuecomment-5052051090)): the full wallet list renders from cache before any engine exists; wallets drain through the concurrency-8 startup queue with tap-to-front prioritization taking effect mid-drain; an in-app enabled-token round trip wrote through the toggle path and persisted through a cache-seeded relaunch; the receive scene's address query lands in the wallet's cache file keyed by tokenId; and the FioActions warm-boot TypeError (17 occurrences per session on phase-4 builds) dropped to zero once cached names exposed pre-engine stubs. The consolidation's own device evidence, which is write-side, is in [section 6.4](#64-phase-7-revert-the-provisional-surface-consolidate-the-cache-file-landed).

## 6. Phase history and #709 disposition

Phase 2 candidates as designed, followed by how the shipped mechanism diverged:

- Gentle engine scheduling: stagger or defer engine startup, and prioritize a wallet's engine when the user taps it (via the waiter hooks from [section 4.1.4](#414-makecurrencywalletapi-changes) and [section 4.1.7](#417-waitforcurrencywallet-semantics)). Every engine still starts eventually; wallets must sync, receive, and update balances without being opened. What changes is only how aggressively starts are packed into the seconds after login.
- The one #709 commit worth keeping: the `balanceMap` reducer returning the existing `Map` when the value is unchanged. William called this one correct on the call. Land it as its own small PR.
- The rest of #709 (throttle 50 to 200 ms, 300 ms debounce, `hasYaobVisibleChange` field lists) is tabled. William's assessment: it duplicates [yaob](#yaob)'s own `===` diffing, and aggressive "nothing changed" suppression has previously caused stale-balance support tickets. Re-measure after phase 1 lands; most of the churn it fights should be gone once engines are not racing the login render.
- If bridge traffic still hurts, improve diffing in yaob itself rather than shimming around it in core.

What actually shipped diverged in mechanism, not intent:

- The sketch said "stagger or defer `engineStarted`", but the login jank lives in engine creation (the heavy [pixie](#pixie) block), so the shipped design queues that block instead (`engine-scheduler.ts`, concurrency 8), with a cold-bypass invariant keeping first login unchanged.
- "waitForCurrencyWallet becomes the natural hook" assumed one hook point; `account.waitForCurrencyWallet` is a watch-based reimplementation separate from the internal selector, so the hook landed in both, and the queue interacts with [section 4.1.4](#414-makecurrencywalletapi-changes)'s own waiters (a rename or spend during the window would otherwise wait behind the whole queue), which forced priority bumps in `getEngine`, `getStorage`, and `changePaused(false)` as well.
- Pooling created failure classes the first draft never had to discuss: slot starvation (one wedged wallet permanently shrinking the pool; fixed with a 30s watchdog that force-releases and temporarily over-admits, degrading to master's unbounded behavior) and lost one-shot priority signals (a bump arriving before the wallet reaches the queue; fixed with sticky bumps carrying a 30s [TTL](#ttl), since post-startup engine calls bump constantly and would otherwise mark every wallet "asked for" by the next login). Both came out of adversarial review, not this spec.
- redux-pixies' `waitFor` evaluates against a stale `propsCache` after pixie destroy, so deletion-while-queued needed the engine pixie converted to `{update, destroy}` form with a destroy flag; most of the phase 2 diffstat is that re-indent.

### 6.1 Phase 3: account startup cache

Shipped as designed below, with the deferred loads hardened in review (bounded retry, terminal-failure plumbing for every repo waiter, and pre-storage fallbacks for the account disklets). The finding: v2 never captured #703's account-level win. On this branch the account boot matches master exactly, and no wallet can even read its `walletCache.json` until the whole chain completes: `waitForPlugins` then `loadBuiltinTokens` then account repo `addStorageWallet` then `loadAllFiles` (`loadAllWalletStates` + `loadCustomTokens` + `reloadPluginSettings`) then `makeAccountApi` (`account-pixie.ts:93-107`), because wallet pixies spawn from `currencyWalletIds`, which stays empty until `ACCOUNT_KEYS_LOADED` fires inside `loadAllWalletStates` (`currency-pixie.ts:36-38`, `account-reducer.ts:164-190`, `account-files.ts:104,134`). #703 proved the bypass works: its cache path awaits only `waitForPlugins` and the account repo sync, emits the account, and runs `loadBuiltinTokens` + `loadAllFiles` fire-and-forget (#703 `account-pixie.ts:178-202`). A large share of #703's measured 5x plausibly lives in this bypass, not in its wallet mirroring.

The port, v2-style (same seed-then-overwrite pattern as [section 4.1.2](#412-load-path), no mirror objects):

- One account-level cache file, per #703's one-file layout: the per-wallet files stay for wallet UI state, but the account boot inputs are cached in a single `accountCache.json` on the account's local [disklet](#disklet), holding what `ACCOUNT_KEYS_LOADED` and its siblings would produce: wallet states (archived/hidden/sortIndex), the wallet-info list needed to populate `currencyWalletIds`, custom token definitions, and plugin settings. Constraint carried from [decision 7.2](#72-privacy-coins-the-whole-cache-moves-to-the-encrypted-disklet)'s analysis: nothing beyond what the plain disklet already exposes; private key material never enters the file.
- A new `ACCOUNT_CACHE_LOADED` action seeds that state (including `keysLoaded`) immediately after `waitForPlugins`, so `makeAccountApi` emits and wallet pixies start their cache reads without waiting for repo sync or file loads.
- `loadBuiltinTokens` and `loadAllFiles` then run deferred and overwrite the seeded state authoritatively, with the same dirty-wins guards the wallet reducer already uses, and the account cache re-saves through a throttled saver watching the relevant account slices (learning from #703's custom-token bug: the saver's dirty set must include account-level `customTokens`, the exact source its saver missed).
- Cold path (no account cache): master's boot, unchanged, regression-guarded by [test case 13](#5-testing).
- Bulk seeding, one store tick for all wallets: the per-wallet cache reads move out of the individual wallet pixies into one loader that runs as soon as the account cache seeds `currencyWalletIds`. It reads every wallet's `publicKey.json` + `walletCache.json` concurrently and dispatches a single `CURRENCY_WALLETS_CACHE_LOADED` action carrying all seeds (public info + UI state per wallet), so a warm login costs two seeding dispatches total (account, then bulk wallet) instead of two per wallet, and every pixie and watcher evaluates once against fully-seeded state instead of ~2N times. This is batching, not notification suppression: every consumer is still notified, once, with the final state, so it carries none of the missed-update risk that tabled #709 ([section 6](#6-phase-history-and-709-disposition)). The per-wallet read inside the wallet pixie stays as the fallback for wallets activated after login and for the no-account-cache cold path. Per-wallet files remain the write targets; the file-layout tradeoffs and the trigger for revisiting them are [decision 7.6](#76-one-account-cache-file-not-per-wallet-files). The one store transit that remains after bulk seeding is pinned to this architecture, not tunable: the wallet object's getters read Redux, and feeding them from a second non-Redux path would reintroduce a shadow copy. Its plausible ceiling is one reducer pass plus one watcher evaluation for a single batched action.
- Housekeeping in the same phase: drop the duplicate `publicKey.json` read inside the queued engine block (`currency-wallet-pixie.ts:752`), and add [test cases 12-14](#5-testing).
- Validation, ran 2026-07-21 on a physical Galaxy S9 ([findings doc](https://gist.github.com/j0ntz/63c36e14285a638bc8874cb74e11d58e)): the cross-build A/B against #703 and develop on the same 194-wallet account measured v2's warm seed at 341 ms mean ([PIN](#pin) entry to account-cache emit), the file-read window at zero (so [decision 7.6](#76-one-account-cache-file-not-per-wallet-files)'s revisit trigger did not fire), and the dispatch window below measurement resolution; v2 and #703 are within noise of each other, versus develop's ~57 s gap plus ~23 s of file reads.

```mermaid
flowchart LR
    subgraph now[v2 today]
        A1[waitForPlugins] --> B1[loadBuiltinTokens] --> C1[account repo sync] --> D1[loadAllFiles] --> E1[makeAccountApi] --> F1[wallet cache reads begin]
    end
    subgraph p3[with phase 3, warm login]
        A2[waitForPlugins] --> B2[read accountCache.json<br/>ACCOUNT_CACHE_LOADED] --> E2[makeAccountApi] --> F2[bulk read all wallets' cache files<br/>one CURRENCY_WALLETS_CACHE_LOADED] --> G2[every wallet gate opens<br/>from a single store tick]
        B2 -. deferred, overwrites seeded state .-> D2[repo sync + loadAllFiles + builtinTokens]
    end
```

### 6.2 Followup: write-path staleness fixes (landed)

The [write-path audit](https://gist.github.com/j0ntz/94c3e64779a92e8a1ae1896f4d7d3d6f) confirmed four gaps where a load racing an in-window user change could lose data. All fixes reuse existing patterns ([decision 7.7](#77-per-concern-load-gates-not-one-loadallfiles-promise)); no new surfaces:

1. The account token saver is gated on `customTokensLoaded`, closing the missing gate that could permanently delete a cross-device custom token ([`d8c48b20`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/d8c48b200a2c2b0e67331cda043c81979dab10dd)).
2. Whole-valued dirty guards became per-field merges: custom tokens per token id, cleared once the saver writes them to disk ([`7a809228`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/7a80922884fe4f8621764b56785d125efa9ee0fc)); enabled tokens per toggled id, with `changeEnabledTokenIds` applying the caller's change as toggles over the current list ([`3bbc97fd`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/3bbc97fdde7fc8ad550c778f3a0ac921038c4e3c)); plugin/swap settings per plugin id, with the writers merging into the freshly read file instead of rebuilding it from Redux, serialized per account ([`e9027da6`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/e9027da6eeff15ef4e993d621d0d169af1b98099)).
3. `changeWalletStates` gates on `walletStatesLoaded`, so the written record bases on loaded state ([`dc1cb707`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/dc1cb70763ef04ac7f030faa80983650c1abdb32)).
4. The account-level engine methods (`getActivationAssets`, `activateWallet`, `getDisplayPrivateKey`, `getDisplayPublicKey`) wait via the shared `waitForCurrencyEngine` selector instead of throwing pre-engine, reading the wallet list after the wait ([`987632ca`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/987632ca7d487b15ea71e851f14d5b6888ad209b)).
5. `currencyWalletIds` joined the account-cache saver's ref-compare set (theoretical, one line; [`9b4fe78b`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/9b4fe78be5c9a8c0e219f3e4fb78650732573ef7)).

The four audit scenarios are regression-guarded by [test cases 15-18](#5-testing) ([`16ff1fef`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/16ff1fefdacb79059edd74138b66dfc538284246)); reaching them deterministically needed the fake sync server to accept the hash-suffixed store routes it hands out ([`1e2d4808`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/1e2d48086311ed27db5b8aed251085ba629668e5)).

### 6.3 Phase 6: provisional receive address for rotating chains (landed)

The receive path always waited on the engine, which is slow on rotating chains. This landed across three repos: the core `allowCached` opt-in ([section 4.1.4](#414-makecurrencywalletapi-changes)), the receive-scene provisional UI (since reverted, [section 4.2.5](#425-receive-scene-no-change-required)), and the plugin flags in edge-currency-accountbased. It is a deliberate product change: it accepts informed address reuse for a user who acts within the pre-engine window in exchange for an instant receive screen, made visible by the affordance rather than silent ([decision 7.9](#79-the-provisional-receive-affordance-reverted)). Coverage: unit tests assert the rotating-chain `allowCached` serve, the programmatic gate (a plain query still waits), that `forceIndex` bypasses the cache even with `allowCached`, and (gui side) that the affordance row renders on a rotating chain once the grace window elapses while the engine-confirmed query stays pending ([test cases 26-28](#5-testing)). Also folded in a review finding one step removed from phase 6: a terminal deferred-boot failure left `bulkWalletSeedPending` stuck true, wedging every wallet pixie ([`c532ebee`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/c532ebee), clearing the flag on `ACCOUNT_LOAD_FAILED` alongside the existing `ACCOUNT_KEYS_LOADED` backstop).

### 6.4 Phase 7: revert the provisional surface, consolidate the cache file (landed)

Two ordered parts, the revert first so the storage change landed on a smaller surface.

Reverted: the receive-scene provisional affordance, the core `allowCached` opt-in, and the `EdgeCurrencyInfo.hasStableAddresses` gate; [edge-currency-accountbased#1076](https://github.com/EdgeApp/edge-currency-accountbased/pull/1076) was closed and dropped from scope. Serving a cached address silently is now an accepted edge case ([decision 7.9](#79-the-provisional-receive-affordance-reverted)). The commits were dropped from the branches rather than reverted on top, so the history never contains the add-then-remove cycle.

The revert exposed a gap the design had assumed away. The surviving requirement was that consumers pick up a changed address once the engine loads, and nothing did: `addressChanged` is only emitted when a running engine reports a rotation, and the cached serve returned before the engine was ever asked, so `rememberAddresses` never ran either. A consumer would have held the cached address indefinitely. Phase 7 therefore added core-side reconciliation ([section 4.1.4](#414-makecurrencywalletapi-changes)) rather than only deleting code, which fixes every consumer instead of the one scene the affordance covered.

Consolidated: `accountCache.json` absorbed every wallet's cache and its `publicKey.json`, reversing [decision 7.6](#76-one-account-cache-file-not-per-wallet-files). What the measurements said:

| | Before | After |
| --- | --- | --- |
| Boot reads (194-wallet account) | 389 files, 93.8 KiB | 1 file, 105.5 KiB |
| Throttled writers | one per wallet (194) | one per account |
| Writes per 5 s sync window | up to 194 by structure, 100 measured | 1 |
| On-disk cache | 1387 files, 330.1 KiB | 2 slots, 211.0 KiB |

The read-side reduction is structural, not a latency win: [section 6.1](#61-phase-3-account-startup-cache)'s S9 A/B had already measured the per-wallet read window at zero, so those 389 reads were never on the critical path. The write-side consolidation is the actual benefit. The tradeoff is that every write is now the whole account rather than one wallet's ~276 B.

Torn writes needed a different answer than the design assumed: the disklet exposes no rename on either platform, so write-temp-then-rename is not implementable. iOS already writes atomically; Android does not. Generations therefore alternate between two slots ([decision 7.10](#710-two-slot-alternation-because-the-disklet-has-no-rename)). Migration, as shipped in this phase: a version-1 file sent a device to the per-wallet reads once, and the saver folded them into the consolidated file, with the old per-wallet files left in place as a recovery net. Both the version-1 migration and the per-wallet recovery net were removed when the cache moved to the encrypted disklet ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)). Coverage: [test cases 26-28](#5-testing) for the reconcile and the `forceIndex` bypass, plus a torn-write recovery case and a pre-consolidation upgrade case.

#### Physical-device validation of the consolidation

The consolidation's claims are write-side, so the evidence that decides them is on hardware: what a post-login sync window actually costs in writes, what one write costs at full account size, and whether a damaged slot degrades to the other one rather than to a cold boot. Four attempts were needed to produce it. The three that produced nothing failed on device access, never on the design, and are recorded here once rather than run by run:

| Attempt | Outcome |
| --- | --- |
| 2026-08-01 | No measurement. Reported at the time as "an Android build did not fit alongside the iOS verification", which was a prediction rather than a check. The real reason is the next row. |
| 2026-08-01 | The device's Edge install carried no login stash (`files/local` absent, no `accountCache*.json`), so there was no account to warm-boot. Seeding one needs a full password login, and the account password is not available to an automated run. |
| 2026-08-03 | Seeding by QR (the account-less phone mints an edge-login lobby and a logged-in iOS sim approves it) validated everywhere except the one step that needs the phone's UI: the device sits behind a lock-screen PIN, a third credential distinct from both the account password and the account PIN. Proven on the way: `edge://edge/<lobbyId>` routes through the GUI's deep-link parser into the approver scene's `fetchLobby`, and the QR decodes off an `adb` screenshot with Core Image alone, so the approving simulator needs no camera. |
| 2026-08-04 | PIN supplied, device seeded over that QR path, measurements below. One further obstacle worth recording: the APK on the device was a debug build with no reachable Metro, so an unlocked phone was still un-drivable until a release APK carrying this branch's core replaced it, and `run-as` needs that release build marked debuggable or the cache files cannot be read at all. |

Measured on a Galaxy S9 running Android 10 and a release build of this branch, account `edge-funds`, 146 to 156 currency wallets:

| | |
| --- | --- |
| Consolidated file on disk | two slots, 89.6 KiB each at 146 wallets, 101.9 KiB at 156 |
| Writes across a warm login plus a 3-minute sync window | 22 |
| One full-account write under sync-window load | 1.3 to 3.5 s, median 2.1 s (n=12) |
| One full-account write once the window quiets | 76 ms |
| Warm account emit | same second as key decryption, and 12 to 14 s ahead of the deferred loads finishing |
| Boot with the newest slot truncated | still emits from cache off the older slot, no crash, and the next write targets the damaged slot |

The result that matters is not the count but what dominates a write. Payload size does not: during the first-login window, writes carrying no wallets at all (a few hundred bytes) took up to 11.4 s, while a full 89.6 KiB write took 76 ms once engine startup quieted down. What a write costs is JS-thread and bridge contention during engine startup, not the number of bytes. So [decision 7.6](#76-one-account-cache-file-not-per-wallet-files)'s write-amplification tradeoff is real in bytes and close to irrelevant in time on this hardware, which strengthens the consolidation rather than qualifying it: collapsing N throttles into one removes work from exactly the window where each unit of work is most expensive.

The per-wallet counterpart was then measured directly, on the same device and the same account, from a release build at `cae1f073`, the last commit before the consolidation. Its saver logs one line per write, the same instrumentation shape the consolidated numbers above came from, so the two sides are counted the same way. Both builds were driven through the same two logins: a first login with no cache on disk, then a warm login measured over its first 180 seconds.

| Per 180 s window | Pre-consolidation (a file and a throttle per wallet) | Consolidated (one file, one throttle) |
| --- | --- | --- |
| Writes, first login with no cache | 317 | 18 |
| Writes, warm login | 363 | 22 |
| Most writes in any 5 s span, first login | 100 | 1 by construction |
| Most writes in any 5 s span, warm login | 48 | 1 by construction |
| One write, warm login | 675 ms median, 3.6 s worst (n=453) | 2.1 s median, 3.5 s worst (n=12) |
| Distinct wallets writing in the window | 196 | n/a, one writer |

The consolidated column is the 2026-08-04 run's numbers. Re-installing the branch build over the pre-consolidation layout in the same session and repeating the warm login reproduced them: 12 writes in the window, 540 ms median, and the migration path folded the per-wallet files back into the consolidated file without a cold boot.

So the design claim holds in direction and lands well short of its stated ceiling in magnitude: the account never had all 194 wallets dirty inside one 5 s window, and the worst span observed was 100 writes. A per-wallet write is also individually cheaper than a full-account write, which the byte counts already implied. What the consolidation removes is the count, and the count is what the JS thread and the bridge are paying for during engine startup: 363 writes became 22 across the same warm window, and the peak second-by-second pressure dropped from 48 concurrent writers to one.

One limit remains. The torn-slot recovery was produced by truncating the newest slot by hand rather than by catching a real kill mid-write: three force-stops timed into the write window all landed between writes and left both slots intact, which is evidence about how narrow the window is, not evidence that the tear cannot happen.

### 6.5 Followup: write-cost visibility (landed)

Both items came out of [section 6.4](#64-phase-7-revert-the-provisional-surface-consolidate-the-cache-file-landed)'s own gaps.

| Gap | Disposition |
| --- | --- |
| The per-wallet write count was derived from code structure, not measured | Measured, on the same S9 and account, from a release build at `cae1f073`. Numbers and what they change are in [section 6.4](#64-phase-7-revert-the-provisional-surface-consolidate-the-cache-file-landed). |
| Getting the consolidated write numbers needed a patched build, so the next reader would pay for one too | The saver now logs each write ([section 4.1.5](#415-save-path)). Both sides of the table above were counted off that line's shape, so reproducing the comparison needs no patch on the current build. |

The measurement also settled a question the design left open in the other direction. [Decision 7.6](#76-one-account-cache-file-not-per-wallet-files) worried about write amplification in bytes, and the byte cost is real: a full-account write carries the whole 89.6 KiB where a per-wallet write carried ~276 B, and a single per-wallet write is correspondingly quicker (675 ms median against 2.1 s). It does not matter, because the count moves by an order of magnitude more than the per-write cost does, in the exact window where the JS thread is most contended.

### 6.6 Followup: first human review (landed)

The first full human review of both branches produced six core findings and one gui finding. Four core findings and the gui finding changed the design; two were answered and left as they stood.

| Finding | Shipped as |
| --- | --- |
| Engine created with empty `userSettings`, because nothing ordered the deferred `reloadPluginSettings` ahead of it | Engine startup waits for the whole deferred account load (custom tokens, plugin settings, builtin tokens) before `makeCurrencyEngine`, rejecting on `ACCOUNT_LOAD_FAILED` ([decision 7.7](#77-per-concern-load-gates-not-one-loadallfiles-promise)) |
| `getFallbackDisklets` in the wallet API duplicated `makeStorageWalletApi`'s own pre-repo fallback | Deleted; both getters delegate to `storageWalletApi` |
| A wallet outside the bulk seed re-read both cache slots, ~2 x 105 KiB each | The account pixie keeps the parsed boot file for the session; a miss goes straight to the per-wallet files ([section 4.1.2](#412-load-path)) |
| `stakingStatus` was uncached while the classification table called it engine-gated | Cached, and the table corrected ([section 4.1.4](#414-makecurrencywalletapi-changes)) |
| A cached wallet whose engine failed rendered as a healthy row, since the loading row that carried the error is unreachable once the wallet object exists | The shared wallet row shows the engine error in the overlay slot that paused and disabled wallets already use, so the row and its balances stay |

Two findings were answered rather than changed, both because the proposed fix costs more than the behavior it corrects:

- **A batch of bumps runs in reverse of the order it was asked for.** Making the insert preserve call order requires walking past entries already marked bumped, and those marks accumulate from incidental startup bumps, so a live user bump lands behind them. At batch sizes within the concurrency of 8 the ordering is unobservable.
- **`nameDirty` and its siblings clear only on a `fromFile` load.** The writers dispatch after the file write is durable, so the flag exists to beat a load that started before that write. Clearing it in the save path would hand that in-flight load the win. Removing the dependency on the sync server's echo needs a per-file load generation, which is deferred.

The review also moved one invariant. Engine startup is now a reader that gates on the deferred account load, where the per-concern gates previously covered only writers.

### 6.7 Followup: the post-review followups (landed)

The three follow-ups the post-review runs recorded, each shipped or dispositioned.

| Follow-up | Shipped as |
| --- | --- |
| Whole-value wallet files kept a dirty flag that cleared only on a `fromFile` load, so correctness rested on the sync server echoing the local write | Write generations ([section 4.1.5](#415-save-path)): a load applies only when the generation it began under is still current. Test case 31 |
| `saveTxAction` and `saveTxMetadata` wait for the engine although they write repo files | Left engine-gated on purpose: the write also needs the transaction in Redux (`walletState.txs[txid]`), and every reducer case that fills that map is an engine action, so a file-scan gate would turn a pending call into a "missing tx" error rather than let the write through |
| The per-write log line shipped at `warn` for the whole session | `info`, with `warn` only above 5 s. A product call, made here rather than deferred again: the line exists to make the write cost visible, and a warm login's normal writes are the baseline, not the signal |
| Reviewer-bot findings on the pushed heads | A wallet pixie's `destroy` releases its engine-startup slot, so a logout mid-startup no longer makes the next login queue behind the old session's awaits (scheduler test `logout releases in-flight startup slots for the next login`); the startup catch returns when the pixie is destroyed, so a failure that lands after logout is teardown rather than a wallet error; the per-session boot-file memo remembers a miss too, so a cold login goes straight to the per-wallet files instead of re-reading both empty slots per wallet; and the saver's change stamp leaves out wallets still loading their files, so a token toggle made in that window reaches the cache once the load lands (test case 34). Accepted risk, with its trigger: a toggle made on a cache-seeded wallet and followed by a logout before that wallet's queue slot is lost, because the repo write must wait for the authoritative load; reopen if support reports token toggles vanishing right after login. And the saver's write chain is keyed per account at module level, so a write a logout leaves in flight is awaited by the next login's saver before it resolves its starting slot, rather than the two racing for one slot (test case 36). The fake world's disk gained read and write gates for these cases (test cases 35 and 36). Found by this segment's own tests and fixed: the saver kept a not-yet-loaded wallet's entry only when `walletStates` listed the wallet, and that map only lists wallets with an explicit state, so a plain wallet that was merely not loaded lost its entry; retention is now keyed on the account's wallet list (test case 37). A later bot finding: a resync clears `tokenFileLoaded` for the rest of the session, which froze the wallet's cache entry; the saver now gates on a sticky `tokenFileEverLoaded` and the token saver keeps master's flag (test case 38). Another: a legacy token plugin validates tokens through a running engine, and with wallets emitted before their engines `getTokenId` threw during the queue window; it now waits until any of that plugin's wallets has an engine, bumping a healthy one to the front, and rejects only once none of them can still start (test cases 39 and 40). A later Bugbot round on the pushed head: a pixie destroyed by a logout during its fallback cache read still dispatched its seed, and the next login's pixie under the same wallet id took that as its name, fiat and token list; the read now returns on a destroyed pixie before seeding or re-adding the [storage wallet](#storage-wallet) (test case 41). And the per-session memo of the account cache file held only the boot snapshot, so a wallet created after boot and later unarchived missed its entry and fell to per-wallet files this version no longer writes; the saver now replaces the memo with each generation it writes (test case 42). A Bugbot round on the re-split head: the claim that a warm login now starts the engine before `loadAddressFiles` feeds it the legacy `Addresses/` rows was answered without a change, because master already queued `startEngine` from the name-file dispatch before those files were read, and the [UTXO](#utxo) engine's `addGapLimitAddresses` saves the rows as used and re-runs its processor whenever they arrive. Accepted risk, with its trigger: a wallet created after boot and archived before the throttled saver's next write is in neither the file nor the active set, so its first unarchive boots on the cold path and its entry lands with the next write; reopen if support reports a just-created wallet showing no cached balances after an archive and restore. A second round on that head: file loads in the wallet startup block kept dispatching after a logout, and the next login's pixie under the same wallet id took those reads as its own, so a fiat code or name synced from another device in between was reverted and the saver would have cached it; every dispatch of the startup block now goes through a wrapper that goes quiet at destroy (test case 43). The account-level bulk loader needs no change: the account pixie's destroy blanks its stale props' account map, so its presence check already fails after a logout. A later round on the same head: the background address reconcile forwarded its own teardown rejection to the app, so a logout during the pre-engine window emitted a shutdown error from a correction nobody was waiting for; it now returns on a destroyed pixie or a missing wallet (test case 44). A further round on that head covered the rest of the teardown surface: the engine's callbacks were built from the raw pixie input rather than the guarded one, so a balance, token or sync report that arrived between `destroy` and the end of `killEngine` wrote into the next login's wallet under the same id (test case 45), and the engine startup's staking query forwarded its own rejection to the app after a logout the same way the reconcile did (test case 46). The same round's claim that the account cache saver's memo can overwrite the next login's was answered without that consequence, because account ids never repeat (`login${n}`), so no later session can read a memo an earlier one left; the saver skips the memo write when it is destroyed anyway, which keeps a logged-out session's file from sitting in the map for an id that can never log in again. A round on the autosquashed head read the two `waitForCurrencyWallet` implementations as disagreeing, since the internal one in `currency-selectors.ts` throws `engineFailure` even once `walletApi` exists while the account-level one resolves the object first. Answered without a change: both orderings are master's, `checkCurrencyWallet` is a pure extraction of the guards master already ran in that order, and the two waiters have different callers by design. The internal one is reached only from `splitting.ts` and `keys.ts`, which have just created or split a wallet and need one whose engine came up, while the public waiter is how the GUI gets the wallet API object for a row it may have to render an engine error on. What this work changes is how wide the window is in which the difference shows, since a cache-emitted wallet has a `walletApi` long before its engine, and neither internal caller runs inside that window. A round on the land-ready head: when neither token file could be read, the startup load replaced the cache-seeded enabled list with an empty one and the saver cached the loss, the same hazard the legacy-file branch already waits out; that load now leaves the list as it is, still marking the file loaded (test case 47) |

### 6.8 Followup: the cache moves to the encrypted disklet (landed)

What moved. The account cache now lives only in the two sealed slots of [section 4.1.1](#411-cache-file), `encryptedAccountCache.json` and `encryptedAccountCache.2.json`, under the account cache key. Core no longer reads `accountCache.json`, `accountCache.2.json`, or any wallet's `publicKey.json` or `walletCache.json`, on any login, the first one after the update included. Removed with them: the version-1 upgrade (`asStoredAccountCacheFile`), `bulkLoadWalletCaches`, `loadWalletFilesSeed`, and the `publicKey.json` read inside `getPublicWalletInfo`, which lost its disklet parameter. `getRawPublicKey` and `getDisplayPublicKey` answer a loaded wallet with the `publicWalletInfo` its engine uses and derive the keys for any other wallet. `getPublicWalletInfo` treats a cached info with empty keys as none, so a derive that failed once and was cached runs again at the next engine startup, even for a plugin with no `checkPublicKey`. The reasoning is [decision 7.2](#72-privacy-coins-the-whole-cache-moves-to-the-encrypted-disklet).

The first login after the update is a cold login, like a new device. No wallet is seeded, which bounds its cost:

- Each of the N active wallets runs one `tools.derivePublicKey` (BIP32 per address format, the Monero and Zcash viewing keys).
- Unseeded wallets skip the engine scheduler (`if (cacheSeeded)` in `currency-wallet-pixie.ts`): all N engine startups (`addStorageWallet`, `loadTxFileNames`, the derive, the file loads, `makeCurrencyEngine`) begin together instead of 8 at a time.

That is the cost of a new-device login of the same account. Every upgrading device pays it once, and pays it again after any login whose two sealed slots both fail. On v2.55.1 the same login was warm, with no derivation.

The plain-file pass. `deletePlainCacheFiles` (`src/core/account/account-cache-file.ts`) removes the plain files earlier versions wrote. The account pixie starts it without awaiting it right after `Login: complete`, on the cache-seeded path and the cold path alike, with the id of every currency wallet in the stash tree (the `wallet:` types in `allWalletInfosFull`: active, archived and deleted wallets, legacy ones included). The per-wallet names only ever lived in currency wallet folders, so the account repos' folders, which `EdgeAccount.localDisklet` hands the app, are left alone.

- It lists the account folder once. When the loaded sealed cache records a completed pass and neither plain slot is listed, it stops there.
- Otherwise it deletes `publicKey.json` and `walletCache.json` from each currency wallet's local folder, one call in flight at a time to leave the disk bridge to engine startup, and deletes `accountCache.json` and `accountCache.2.json` last. A pass is therefore 1 list plus 2 × (currency wallets in `allWalletInfosFull`) + 2 sequential deletes, paid once per account on each device.
- Every per-wallet delete is attempted, and each one that throws logs a `warn` line, so one file that cannot be deleted does not keep the files after it. A pass with a failure returns `false` without setting the flag. Once a pass is recorded, the plain slots are deleted only when every per-wallet delete resolved, so a failure leaves them listed and the next login runs the pass again. Before that, the unset flag already makes the next login run the pass, so the plain slots are deleted even after a failure, and a per-wallet file that can never be deleted does not keep them on disk. A completed pass logs `Wallet cache: deleted plain cache files for <n> wallets in <ms>ms` at `info`.
- On completion the pixie dispatches `ACCOUNT_PLAIN_CACHE_FILES_DELETED` only when Redux does not hold the flag yet (a recorded pass already set it at boot), and the saver's next write records `plainFilesDeleted: true` inside the seal. A logout mid-pass does not stop the deletes, since the files belong to the device, but the flag is then not written and the next login runs the pass again.
- The boot reads the flag from any slot that decrypts and parses, a `legacyWallets` slot included, even though that slot still sends the boot down its cold path.

The pass runs again after any login where no slot decrypts and parses, and after a downgrade to 2.49.0 through 2.55.1: those versions write a plain slot again, and the next login on this version finds it listed.

Known limit. A device that ran this version, was then downgraded to 2.48.1 or older, and was later upgraded again keeps the `publicKey.json` files that older version wrote. That version writes no account slot and leaves the sealed slots alone. The sealed flag is therefore still set, no plain slot is listed, and the pass does not run. This change adds no mechanism for that case.

Measurements. Crypto cost of one 194-wallet, 101.6 KiB account cache file, with core's own `encrypt` and `decryptText`:

| | M4 Max, node | Chrome 4x CPU throttle | 6x | 10x |
| --- | --- | --- | --- | --- |
| Plain `JSON.parse` | 0.2 ms | 0.5 ms | 0.9 ms | 1.3 ms |
| Decrypt and parse | 6.9 ms | 26 ms | 39 ms | 65 ms |
| Encrypt (one write) | 10.3 ms | 37 ms | 56 ms | 97 ms |

Warm login on the fake world, 200 fakecoin wallets, 7 warm logins per checkout on an M4 Max, the production 5 s throttle inside the timed window (medians):

| | v2.55.1 (c79340bd) | This change |
| --- | --- | --- |
| Boot cache read (`loadAccountCache`, both slots) | 0.68 ms | 13.3 ms |
| Login start to account seeded from cache | 39.0 ms | 56.5 ms |
| Login start to all 200 wallets loaded | 27.3 s | 25.6 s |
| Cold login, no slot on disk, to all 200 wallets loaded (fakecoin's `derivePublicKey` is a constant: excludes real derivation) | 24.9 s | 24.2 s |

The boot cache read grows by the two decrypts the crypto table predicts, about 13 ms here and about 130 ms at 10x CPU throttling. The first login after the update is the cold row on this change, against the warm rows on v2.55.1. On a phone it also pays one `derivePublicKey` per active wallet, and its engine startups skip the scheduler's queue, the same as a new-device login of that account. The whole-login rows are dominated by Redux dispatch cost in the fake world, which grows with the square of the wallet count (0.39 s at 25 wallets, 5.7 s at 100). They show no difference between the checkouts and do not measure what the cache saves on a phone.

Disklet backends. Each backend was read at v2.55.1 before relying on `list` and `delete`. `list` of a missing folder returns `{}` on node (`getType` resolves `''`), memory and localStorage, iOS (`Disklet.swift` returns `[:]` when `isDirectory` is nil) and Android (`Disklet.java` returns an empty map when the file does not exist), and `navigateDisklet` strips its prefix, which is why the listed keys come back as `accountCache.json`. `delete` of a missing path resolves on all five: node's `deepDelete` does nothing for `''`, memory and localStorage skip absent keys, iOS catches `fileNoSuchFile`, and Android's `AtomicFile.delete` ignores a missing file and also removes its `.bak`. The per-wallet deletes therefore need no listing. Android's backend also reports no other failure: `Disklet.java` calls `new AtomicFile(file).delete()`, which drops the result of `File.delete()`, and `diskletDelete` resolves either way. A pass's `true` therefore means every delete resolved, and on Android a per-wallet file whose delete did not take counts as gone; a plain slot that stays is still listed, so that case runs the pass again.

Coverage: test cases 48-68 ([section 5](#5-testing)).

## 7. Decisions

Each entry carries what was chosen, the evidence behind it, the alternatives and why they lost, and the trigger that would reopen it. Three review rounds attacked stale cached balances, the `publicKey.json` seam, and the `otherMethods` contract, and every rejection cited this section. Four entries have moved since they were written: [decision 7.1](#71-ui-state-stays-out-of-the-public-key-cache)'s file layout was folded into the phase-7 consolidation, [decision 7.4](#74-getaddresses-serves-the-cache-pre-engine-and-reconciles) dropped its per-chain gate, and [decision 7.5](#75-the-account-path-was-scoped-out-then-taken-up-in-phase-3) and [decision 7.2](#72-privacy-coins-the-whole-cache-moves-to-the-encrypted-disklet) were reversed outright. The rest stand as written.

### 7.1 UI state stays out of the public-key cache

The call weighed extending `publicKey.json` to carry the cached UI state against giving that state a file of its own.

- **Chosen: a file of its own.** `asPublicKeyFile` (`currency-wallet-cleaners.ts:397`) is tied to a re-derivation upgrade path, where `getPublicWalletInfo` ignores the cached value once `tools.checkPublicKey` rejects it, re-derives, and overwrites the record. UI state sharing that record would go with it on every key-format upgrade, and any UI-state schema change would put the key cache at risk.
- **What the separation buys.** A versioned [cleaner](#cleaner) of its own turns UI-state schema evolution into a one-line version bump with a defined fall-through ([section 4.1.2](#412-load-path), [test case 9](#5-testing)).
- **Where it stands after phase 7.** The account cache (sealed since [section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed), which also retired `publicKey.json` and `asPublicKeyFile`) holds the cached `walletInfo` and the UI state in one file ([decision 7.6](#76-one-account-cache-file-not-per-wallet-files)), and the property that mattered survives the merge: the file carries its own version and cleaner, and a rejected `checkPublicKey` replaces one wallet's `walletInfo` value rather than discarding the file, so an upgrade never costs the cached names and balances.
- **Rejected, extend `publicKey.json`.** It saves one read and one cleaner, and ties UI-state schema evolution to key-cache invalidation. The read it saves later measured at zero on device ([decision 7.6](#76-one-account-cache-file-not-per-wallet-files)), so that saving was never the deciding term.
- **Reopen if** a `checkPublicKey` rejection becomes a file-level discard rather than a value-level one, which would put the cached UI state back inside the key cache's blast radius.

### 7.2 Privacy coins: the whole cache moves to the encrypted disklet

Balances for Monero, Zcash, and Pirate Chain are not derivable from public on-chain data, and the per-wallet `publicKey.json` files earlier versions kept on the plain `walletLocalDisklet` held each Monero wallet's private view key (`moneroViewKeyPrivate`, edge-currency-monero `MoneroTools.ts:72-88`) and each Zcash and Pirate Chain wallet's unified viewing key (edge-currency-accountbased `ZcashTools.ts:142-160`, `PiratechainTools.ts:133`). The decision as first written kept the cache plain for every chain on the grounds that those keys were already there, and named the reopen trigger: once the viewing keys moved, this cache would move with them.

- **Chosen: the whole cache sealed, for every chain.** The account cache lives only in the two slots of [section 4.1.1](#411-cache-file), sealed with `encryptDisklet` under the account's own cache key, and core reads no plain cache file. Once the plain-file pass has run ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)), the Monero private view keys and the Zcash and Pirate Chain viewing keys are off the plain disklet along with every other chain's cached keys, names and balances. There is still no per-chain branching: one file, one key, one code path.
- **The cost.** Two decrypts on every warm boot, two more on each session's first save, which re-reads both slots about 5 s after login while the engines drain, and one encrypt per throttled write (measured in [section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed): 6.9 ms per decrypt on an M4 Max, 26 to 65 ms under 4x to 10x CPU throttling), and one cold login per upgrading device.
- **What still holds.** A device downgraded to 2.48.1 or older and then upgraded again keeps the `publicKey.json` files that version wrote (the known limit in [section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)). An older generation sealed for the same account decrypts and can stand in for the newer one, the same way the older slot does after a torn write ([decision 7.10](#710-two-slot-alternation-because-the-disklet-has-no-rename)). Deleting the slots sends the next login down the cold path.
- **Rejected, seal only for chains that declare a privacy flag.** It needs a per-chain branch in the reader and the writer and leaves every other chain's cached state plain, while sealing everything costs the same two decrypts.
- **Rejected, keep the cache plain and re-derive each wallet's keys on every login to check the cached ones.** That is one derivation per wallet per login, on the login path, and it covers only the keys, not the names, balances and addresses.
- **Reopen if** the decrypt cost shows on device timings of a warm login, or the engines' own databases in `walletLocalDisklet` are judged to need the same treatment, which is each plugin's concern and outside this cache.

### 7.3 getTransactions stays engine-gated

Transaction history is not in the cache file.

- **Chosen: leave history behind the engine.** The tx list state loads from per-tx disk files inside the engine [pixie](#pixie) (`loadTxFileNames`, `currency-wallet-pixie.ts:104`), after repo sync. Serving it pre-engine means either caching history, a large and fast-growing file duplicating what the tx files already persist, or reordering those loads. Both are well beyond a few hundred lines.
- **Why the login path can afford it.** The wallet list renders names and balances. History renders after tapping into a wallet, by which time the engine is loading anyway, and the queue's tap-prioritization shrinks that wait further ([section 6](#6-phase-history-and-709-disposition)).
- **Deferred, not rejected, caching the most recent N transactions** for an instant detail-scene paint.
- **Reopen if** device timings show the detail-scene wait is noticeable after a tap. That measurement is what would justify the extra file.

### 7.4 getAddresses serves the cache pre-engine, and reconciles

Addresses started uncached, because address correctness is engine policy: [UTXO](#utxo) chains rotate fresh addresses, and a cached "last known fresh address" can silently promote address reuse. Phase 5 cached them behind an `EdgeCurrencyInfo.hasStableAddresses` hint, so only chains declaring that their addresses never rotate served the cache. Phase 7 removed the hint.

- **Chosen: every chain serves its cached address pre-engine.** What changed is the product decision, not the analysis. Serving a possibly-superseded address silently was reviewed and accepted as a tolerable edge case, which removes the reason for both the per-chain gate and the plugin-side flag work.
- **What bounds the reuse.** Reconciliation rather than a flag. Any query answered from the cache is re-asked of the engine in the background, and the wallet emits `addressChanged` when the answers differ, so consumers re-query and land on the engine's address. An engine that agrees stays silent, which is the common case.
- **What still waits for the engine.** `forceIndex` queries, since a caller naming an index wants a freshly derived address only the engine can produce, and wallets whose engine has already failed ([section 4.1.4](#414-makecurrencywalletapi-changes)).
- **Blast radius.** The cache is keyed per [tokenId](#tokenid) and stores no balances, so a token's answer can never masquerade as the parent chain's.
- **Rejected, the `hasStableAddresses` per-chain gate.** It needed a flag on every plugin ([edge-currency-accountbased#1076](https://github.com/EdgeApp/edge-currency-accountbased/pull/1076), closed) to cover a case the reconcile handles for every chain at once.
- **Reopen if** address reuse from the pre-engine window turns up in support tickets, or a chain appears whose rotation the reconcile cannot correct fast enough to matter.

### 7.5 The account path was scoped out, then taken up in phase 3

- **Chosen at design time: leave the account path alone.** The 5x QA measurement came from the wallet path, and the account path's blockers looked like login cryptography and encrypted-repo sync, neither of which a file cache speeds up without a security design of its own.
- **Reversed in phase 3.** The blocker was neither. No wallet could read its cache until `waitForPlugins`, `loadBuiltinTokens`, the account repo's `addStorageWallet`, and `loadAllFiles` had all finished, because wallet pixies spawn from `currencyWalletIds`, which stays empty until `ACCOUNT_KEYS_LOADED` fires inside `loadAllWalletStates`. That is file loading and repo sync, not cryptography, so the same seed-then-overwrite pattern applied ([section 6.1](#61-phase-3-account-startup-cache)). A warm boot now emits the account API immediately after `waitForPlugins`; a cold boot still runs master's ordering.
- **What remains out of scope.** Login cryptography and the encrypted-repo sync themselves. Nothing here makes key decryption or the sync faster; the win is in no longer waiting on the file loads behind them.
- **Reopen if** device timings show key decryption or repo sync dominating a warm login. That is a security-design investigation rather than a caching one.

### 7.6 One account cache file, not per-wallet files

The login read path could be one account-level file, N per-wallet files, or a hybrid. Originally chosen: per-wallet `walletCache.json` files as the write targets, with [section 6.1](#61-phase-3-account-startup-cache)'s bulk loader as the only login-path reader. Reversed in phase 7: one account cache file holds the account boot state and every wallet's, public keys included (plain `accountCache.json` until [section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed) sealed it).

- **The read path is not what reversed it, and the original reasoning here was sound.** [Section 6.1](#61-phase-3-account-startup-cache)'s S9 A/B measured the per-wallet file-read window at zero, so this decision's own revisit trigger never fired. Those reads run after the account has already emitted. Collapsing 389 of them into 1 removes work that was never on the critical path, and anyone expecting the consolidation to shorten warm login should read that measurement first.
- **The write path reversed it.** Per-wallet files imply per-wallet savers, so a 194-wallet account carries 194 independent 5 s throttles, and the post-login sync window (every engine reporting balances at once) has all of them writing concurrently. One file means one throttle for the whole account: at most one write per window, however many wallets changed.
- **The three costs this decision cited against a blob are real, and were addressed rather than argued away.** Write amplification: each write is now the whole account (105.5 KiB measured on the 194-wallet account) instead of ~276 B per changed wallet, traded for roughly 194x fewer bridge calls per window, and device timings later showed the byte cost is not what a write actually pays for ([section 6.4](#64-phase-7-revert-the-provisional-surface-consolidate-the-cache-file-landed)). Corruption blast radius: generations alternate between two slots and the reader takes the newest that still decrypts and parses ([decision 7.10](#710-two-slot-alternation-because-the-disklet-has-no-rename)), so an interrupted write costs one generation of staleness rather than every wallet's warm boot. Dirty-set breadth, the deepest objection: the saver's change stamp is derived mechanically from the same wallet fields the writer serializes, so the enumeration cannot silently drift the way #703's hand-maintained global dirty set did.
- **Retained from the original: staleness containment is still structural.** The file only carries wallets the account still has, and entries for deleted wallets are pruned on each write, so a consolidated file cannot resurrect a wallet any more than a leftover per-wallet file could.
- **Rejected, the hybrid fold this decision designated** (keep per-wallet write targets, periodically folding them into a read-optimized blob). It optimizes the read path, which measured at zero, and leaves the per-wallet write storm untouched.
- **Reopen if** a full-account write becomes the dominant cost rather than the write count: a much larger account, or a platform where write time tracks bytes rather than JS-thread contention. The hybrid fold is the answer that fits that shape.

### 7.7 Per-concern load gates, not one loadAllFiles promise

With authoritative loads deferred behind cache seeding ([section 6.1](#61-phase-3-account-startup-cache)), writes to core-owned state must not race their own loads. Two shapes were considered: save the `loadAllFiles` promise and block every write until it resolves (proposed in the 2026-07-21 design discussion), or gate each write on exactly the load it depends on.

- **Chosen: per-concern gates.** Engine startup is the one reader that gates too: it waits for the deferred account load (custom tokens, plugin settings, builtin tokens) before `makeCurrencyEngine`, because an engine built with empty `userSettings` opens connections before a `networkPrivacy` setting can apply. Each write awaits only its dependency. Wallet-file writes await the wallet repo, token file writes await `tokenFileLoaded`, settings writes await `pluginSettingsLoaded`, wallet-state writes await the account repo. A rename never waits on custom tokens.
- **Failure behavior.** Every waiter rejects terminally when the deferred boot loads fail repeatedly (`ACCOUNT_LOAD_FAILED` after 3 retries), so a broken disk produces errors rather than hangs.
- **Rejected, one global gate.** Correct but strictly coarser, and it re-creates the old "wait for everything" model on the write path. It also needs the same terminal-failure plumbing, so it does not even buy simplicity there.
- **Evidence after the fact.** The [write-path audit](https://gist.github.com/j0ntz/94c3e64779a92e8a1ae1896f4d7d3d6f) found that where gaps existed they were individual missing gates or wrong-granularity merges, never the per-concern structure itself; the fixes landed with the write-path followup ([section 6.2](#62-followup-write-path-staleness-fixes-landed)).
- **Reopen if** a write appears that genuinely depends on two or more loads at once, since one gate per concern stops expressing its precondition.

### 7.8 otherMethods names are cached and served as delegating stubs

Supersedes the original [section 4.1.6](#416-yaob-and-reference-stability) choice, a bridgified `{}` swapped for the engine's methods when it lands.

- **Chosen with the phase-5 followup: cache the method names** per wallet (and per plugin at the account level) and expose one delegating stub per name ([`e1f7c428`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/e1f7c428e9d5dfc6bf4cb3de87ba0655a3a4a8ab), hardened in [`bb3a1690`](https://github.com/EdgeApp/edge-core-js/pull/733/commits/bb3a16903a63493cff631009f100c0c5501ca3d0)). The [section 4.1.4](#414-makecurrencywalletapi-changes) waiters made stubs nearly free: a stub is `await getEngine()` plus a property lookup, the same shape every engine-backed method already has. A warm login therefore exposes a callable method surface before the engine exists, and the FioService/FioActions crash class (calling a method on the pre-engine `{}`) retires on warm boots.
- **Names-only is deliberate.** Caching method names leaks nothing (they are plugin code, not user data), needs no schema per method, and a stale name degrades to a clean rejection at call time.
- **Config level.** The live plugin object stays exposed verbatim (identical `this` and non-function properties); cached names only feed fallback stubs if plugin loading ever defers past the account emit.
- **Rejected, keep the swap model and patch each GUI caller.** The phase-1 GUI audit already missed a caller once ([section 4.2.3](#423-othermethods-one-patch-required)). Making the surface callable-by-name removes the whole class instead of chasing call sites.
- **Rejected, one truly permanent mutable object.** [yaob](#yaob) facades cannot gain properties after first crossing (verified empirically during review), so growth requires an object swap. The shipped model swaps only when the name set grows, which keeps identity in the common warm case.
- **Reopen if** yaob gains property-addition support, which retires the growth swap, or a plugin ships `otherMethods` whose names change per session, which would make the cache churn. No plugin does.

### 7.9 The provisional receive affordance, reverted

Phase 6 shipped a visible affordance on the receive scene: on a rotating chain the cached address rendered immediately with an inline "checking for your latest address" row and a spinner, reconciling once the engine confirmed. The reasoning was that informed reuse beats a spinner, and that the tradeoff should be visible rather than silent.

- **Reverted in phase 7**, along with the `allowCached` opt-in that fed it and the plugin flags in [edge-currency-accountbased#1076](https://github.com/EdgeApp/edge-currency-accountbased/pull/1076) (closed). The product call went the other way: serving the cached address silently was accepted as a tolerable edge case, which removes the thing the affordance existed to disclose.
- **What survives is the requirement the affordance was one way of meeting**, that a consumer must end up on the engine's address when it differs. That now lives in the core for every consumer rather than in one scene ([decision 7.4](#74-getaddresses-serves-the-cache-pre-engine-and-reconciles)). The receive scene already subscribes to `addressChanged` and needed no change.
- **Worth recording, because the revert makes it easy to lose.** Without the reconcile the revert would have been a silent bug. Nothing emitted `addressChanged` when an engine finished loading and disagreed with the cache, and the cached serve returned before the engine was ever asked, so a consumer would have latched the cached address indefinitely. The check that found this is why phase 7 added core-side reconciliation rather than only deleting code.
- **Reopen if** the silent serve proves to cost users real address reuse, which puts disclosure back on the table. The core-side reconcile stays either way; the affordance would return as a scene surface on top of it.

### 7.10 Two-slot alternation, because the disklet has no rename

A single boot-critical file needs a torn-write defense. The design called for the usual write-temp-then-rename. The [disklet](#disklet) cannot do it: its interface is `delete`, `getData`, `getText`, `list`, `setData`, `setText`, and the native modules expose exactly those six (`ios/Disklet.m`, `android/.../DiskletModule.java`). There is no rename to call.

- **Only Android needs the defense.** iOS `writeFile` uses `[data writeToFile:options:NSDataWritingAtomic]`, which already writes to a temporary file and renames, so a kill mid-write cannot tear the file there. Android's `writeFile` opens a plain `FileOutputStream` over the target, truncating it first, and a kill part-way through leaves a short file.
- **Chosen: alternate generations** between `encryptedAccountCache.json` and `encryptedAccountCache.2.json` (`accountCache.json` and `accountCache.2.json` before [section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)), each stamped with a monotonic `sequence`, reading the newest slot that decrypts and parses. A torn write only ever damages the slot being written, so the other slot is a complete previous generation. This needs no rename and costs one extra file on disk.
- **Rejected, add a rename to the disklet package.** Correct, and worth doing eventually, but it means publishing a dependency for a defense the two-slot scheme already provides.
- **Rejected, accept the tear and fall back to the per-wallet files.** That was the migration fallback, not a defense, and it decayed as those files aged, since they were no longer written. Core no longer reads them at all ([section 6.8](#68-followup-the-cache-moves-to-the-encrypted-disklet-landed)).
- **Reopen if** the disklet package gains a rename, which lets the cache collapse back to one slot.

## 8. Glossary

### Bridgify

Marking a JavaScript object so yaob will expose it across the bridge, capturing its property surface at that moment. It matters here because `otherMethods` is rebuilt as a new bridgified object whenever its known name set grows: yaob only serializes the properties an object had when it first crossed, so a name added later would otherwise be invisible to the GUI. See the [yaob README](https://github.com/EdgeApp/yaob#readme).

### Cleaner

A small validating function that takes unknown JSON and returns a typed value or throws. Every cache file read here goes through one, which is what lets a corrupt or older-schema file fall back to the cold path instead of seeding garbage. See [cleaners](https://cleaners.js.org/).

### Disklet

Edge's minimal file-system abstraction, with native implementations on iOS and Android. Its whole interface is `delete`, `getData`, `getText`, `list`, `setData`, and `setText`, and the absence of a rename is why the cache alternates between two slots rather than writing to a temporary file ([decision 7.10](#710-two-slot-alternation-because-the-disklet-has-no-rename)). See [disklet](https://github.com/EdgeApp/disklet).

### FIO

The Foundation for Interwallet Operability protocol, which gives a wallet a human-readable address and a request/approve flow on top of it. It appears here only as a consumer: FIO's refresh runs off `waitForAllWallets` and reaches for `otherMethods`, both of which this design changed the timing of ([section 4.2.3](#423-othermethods-one-patch-required)). See [FIO](https://fio.net/).

### Legacy Airbitz wallet

A wallet from the pre-Edge Airbitz app, whose wallet info is reconstructed from a legacy repo rather than the account's key list. Their infos contain private keys, so they are never cached, and an account holding one boots cold ([section 4.1.8](#418-boot-outcomes)). Defined in [`src/core/login/keys.ts`](https://github.com/EdgeApp/edge-core-js/blob/master/src/core/login/keys.ts).

### Pixie

A unit in [redux-pixies](https://github.com/swansontec/redux-pixies), the effect layer this codebase uses instead of thunks or sagas: a pixie watches Redux state and produces output the rest of the system consumes. The account and each wallet are pixies, and "the wallet emits" throughout this document means its pixie published a `walletApi` object.

### PIN

The short numeric code that unlocks an Edge account on a device that has already logged in once with the full password. Every login timing in this document is measured from the last digit of that code, because that is the moment the user expects the wallet list. Defined by the login stash written on first password login, in [`src/core/login/login-stash.ts`](https://github.com/EdgeApp/edge-core-js/blob/master/src/core/login/login-stash.ts).

### QR code

The two-dimensional barcode the receive scene renders for a wallet's deposit address. It is what makes the cached-address serve visible to a user: the code has to be drawn from some address the moment the scene opens, and before this design that meant waiting for the engine ([decision 7.4](#74-getaddresses-serves-the-cache-pre-engine-and-reconciles)). See [ISO/IEC 18004](https://www.iso.org/standard/83389.html).

### Storage wallet

The synced, encrypted repo behind an account or a wallet, holding the files the user's other devices also see (names, fiat codes, token settings, transaction metadata). It exists well before a currency engine does, which is why repo-writing methods wait on it rather than on the engine ([section 4.1.4](#414-makecurrencywalletapi-changes)). Defined in [`src/core/storage/storage-actions.ts`](https://github.com/EdgeApp/edge-core-js/blob/master/src/core/storage/storage-actions.ts).

### syncRatio

A per-wallet number from 0 to 1 reporting how far its engine has progressed through its initial blockchain sync. Cached wallets report 0 until their engine starts, which is why the GUI's spend-path checks treat anything below 1 as unsynced and why the cache deliberately does not store it. Reported through [`EdgeCurrencyWallet.syncRatio`](https://github.com/EdgeApp/edge-core-js/blob/master/src/types/types.ts).

### tokenId

The identifier for one asset inside a wallet, `null` for the chain's own currency and a contract-derived string for a token. The cache file spells the `null` id as `''` because JSON object keys must be strings, and the address map is keyed the same way. Defined as `EdgeTokenId` in [`src/types/types.ts`](https://github.com/EdgeApp/edge-core-js/blob/master/src/types/types.ts).

### TTL

Time to live, the age after which a cached value is discarded. The engine queue stamps a priority bump with one, because post-startup engine calls bump constantly and a permanent mark would leave every wallet flagged as asked-for by the next login ([section 6](#6-phase-history-and-709-disposition)). The queue's own implementation is [`src/core/currency/wallet/engine-scheduler.ts`](https://github.com/EdgeApp/edge-core-js/blob/jon/wallet-cache-v2/src/core/currency/wallet/engine-scheduler.ts).

### UTXO

Unspent transaction output, the accounting model Bitcoin-style chains use: a wallet's balance is the sum of the outputs it can spend rather than a stored number. It matters to [decision 7.3](#73-gettransactions-stays-engine-gated) because deriving anything spendable on such a chain needs the engine's own index, which is not cacheable state. See [Bitcoin developer documentation](https://developer.bitcoin.org/devguide/transactions.html).

### yaob

"Yet another object bridge", the RPC layer that carries objects between the React Native app and the core's WebView. It diffs by reference identity, so keeping the same `walletApi` object across the cache-to-engine transition is what stops this design from flooding the bridge ([section 4.1.6](#416-yaob-and-reference-stability)). See [yaob](https://github.com/EdgeApp/yaob).

## 9. References

- Physical-device performance findings (Galaxy S9, 3-way vs develop and #703): [findings doc](https://gist.github.com/j0ntz/63c36e14285a638bc8874cb74e11d58e).
- Prior implementation: [edge-core-js#703](https://github.com/EdgeApp/edge-core-js/pull/703), design doc at `docs/wallet-cache.md` on branch `paul/cacheWallets`.
- Tabled follow-up: [edge-core-js#709](https://github.com/EdgeApp/edge-core-js/pull/709).
- Architectural direction: William's Signal messages (screenshots on Asana subtask "Login perf - Check William's Willingness", 1214006460304787) and the William x Jon call of 2026-07-17.
- Asana: [Login Perf - Wallet Cache v2](https://app.asana.com/1/9976422036640/project/1213843652804305/task/1216673467164267), predecessor [core: wallet cache (PR)](https://app.asana.com/1/9976422036640/project/1200382638405084/task/1213598116503346), parent [Login - Get Halloumi Reviewed](https://app.asana.com/1/9976422036640/project/1213843652804305/task/1214006460304785).



## 10. Post-implementation retrospective

### Estimate vs. actuals

| | Estimated on the call | Actual |
|---|---|---|
| Core source | a few hundred lines | +2,515 / -293 across 21 files |
| Core tests | not estimated | +2,298 / -10 across 4 files, 50 deterministic cases |
| GUI | two small patches | 4 patched files plus a 47-line helper, +137 / -29 |
| Phases | one | seven, the last one reversing a file-layout decision from the first |
| Repos | two | two, after a third was opened and closed ([decision 7.9](#79-the-provisional-receive-affordance-reverted)) |

### Where this document was wrong or silent

1. **The file layout.** [Decision 7.6](#76-one-account-cache-file-not-per-wallet-files) chose a file per wallet and named the trigger that would reopen it. The trigger never fired: the read window measured at zero on device, so the reason to consolidate turned out to be the write side, which the original decision treated as the cheaper half. The reversal is in [section 6.4](#64-phase-7-revert-the-provisional-surface-consolidate-the-cache-file-landed).
2. **"Mostly mechanical" method bodies.** [Section 4.1.4](#414-makecurrencywalletapi-changes) predicted the API changes would be a mechanical `await getEngine()` insertion. The method bodies were; the getter surface was not, and cost roughly 160 lines the estimate never covered (fallback disklets, a stable bridgified `otherMethods`, a Redux-backed `publicWalletInfo`).
3. **The GUI audit was incomplete.** [Section 4.2](#42-gui-integration-edge-react-gui) enumerated the `waitForCurrencyWallet` and `otherMethods` call sites and concluded two small patches. `FioService.ts`'s periodic expired-domain check was not in the list and surfaced as a live crash on the simulator ([section 4.2.3](#423-othermethods-one-patch-required)).
4. **Torn writes were assumed solvable by rename.** The design reached for write-temp-then-rename without checking that the [disklet](#disklet) exposes one. It does not, on either platform, and Android truncates in place ([decision 7.10](#710-two-slot-alternation-because-the-disklet-has-no-rename)).
5. **The dirty-wins guard was unstated.** [Section 4.1.2](#412-load-path) described the cache seeding Redux and the loads overwriting it, and said nothing about a cached value racing a live engine value. The reducers need that guard. Every write-path fix in [section 6.2](#62-followup-write-path-staleness-fixes-landed) is the same omission found in another field.
6. **Test harness credit was optimistic.** [Section 5](#5-testing) proposed adopting two determinism mechanisms from #703. The fake plugin also needed a creation-order hook, a public-key check gate, an engine-kill hook, and several latent fixes before the cases could be written at all.
7. **The write cost was invisible.** Nothing reported what a cache write cost until [section 6.5](#65-followup-write-cost-visibility-landed) added the log line, which is why the first three attempts at device measurement produced numbers only for the read side.

### What held

- One `EdgeCurrencyWallet` implementation, no mirror object and no delegation layer, which is the whole reason this design was chosen over [#703](https://github.com/EdgeApp/edge-core-js/pull/703). Three review rounds attacked stale balances, the `publicKey.json` seam, and the `otherMethods` contract, and each rejection cited this document rather than reopening the architecture.
- Cold-start equivalence. Every phase kept the no-cache path identical to master, and [test case 1](#5-testing) has guarded it from the first commit.
- [yaob](#yaob) reference stability by construction ([section 4.1.6](#416-yaob-and-reference-stability)). The [pixie](#pixie) output map and the `walletApi` object stayed the ones master already used, so no merge getter or diffing shim was ever needed.
- Staleness containment. The cache is only read for wallet ids in the account's encrypted key state, so no stale entry has ever been able to resurrect a wallet in the UI.

### Verification highlights

- Warm login on a physical Galaxy S9, 194-wallet account: balances seeded 341 ms after the last [PIN](#pin) digit (305-411 ms over five iterations), against develop's ~57 s serial gap plus ~23 s of per-wallet file reads ([section 5](#5-testing)).
- Write-side, same device and account, against a build at the last pre-consolidation commit: 363 per-wallet writes across a warm login's first 3 minutes became 22, and the worst 5-second span went from 100 writes to 1 ([section 6.4](#64-phase-7-revert-the-provisional-surface-consolidate-the-cache-file-landed)).
- Torn-slot recovery on device: the newest slot truncated by hand, the boot still emitting from the older generation with no crash, and the next write repairing the damaged slot.
- 50 deterministic cases across three suites, all driving ordering through a test-controlled gate rather than sleeping ([section 5](#5-testing)).
