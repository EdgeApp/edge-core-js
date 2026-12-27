import { gt, lt } from 'biggystring'
import { bridgifyObject, close } from 'yaob'

import { upgradeSwapQuote } from '../../types/type-helpers'
import {
  asMaybeInsufficientFundsError,
  asMaybePendingFundsError,
  asMaybeSwapAboveLimitError,
  asMaybeSwapAddressError,
  asMaybeSwapBelowLimitError,
  asMaybeSwapCurrencyError,
  asMaybeSwapPermissionError,
  EdgePluginMap,
  EdgeSwapPlugin,
  EdgeSwapQuote,
  EdgeSwapRequest,
  EdgeSwapRequestOptions,
  EdgeSwapSendRequest
} from '../../types/types'
import { fuzzyTimeout, timeout } from '../../util/promise'
import { ApiInput } from '../root-pixie'
import { makeSyntheticDestinationWallet } from './synthetic-wallet'

/**
 * Fetch quotes from all plugins, and sorts the best ones to the front.
 */
export async function fetchSwapQuotes(
  ai: ApiInput,
  accountId: string,
  request: EdgeSwapRequest | EdgeSwapSendRequest,
  opts: EdgeSwapRequestOptions = {}
): Promise<EdgeSwapQuote[]> {
  const {
    disabled = {},
    forceEnabled = {},
    noResponseMs,
    preferPluginId,
    promoCodes = {},
    slowResponseMs = 20000
  } = opts
  const { log, state } = ai.props

  const account = state.accounts[accountId]
  const { swapSettings, userSettings } = account
  const swapPlugins = state.plugins.swap

  // Resolve the destination. A normal swap provides `toWallet`; a send
  // request provides a destination address instead, and the core builds a
  // synthetic destination wallet from it so plugins receive an
  // `EdgeCurrencyWallet` unchanged.
  const swapRequest = resolveSwapRequest(ai, accountId, request)

  // A send request builds ONE synthetic destination wallet, shared
  // by every quote this call produces. It is bridgified, so yaob keeps it in
  // the account's object table until something closes it, and the caller
  // reaches it through `quote.request.toWallet`. Release it once the LAST
  // quote carrying it has been closed, and right away when no quote survives
  // to carry it: without that, every quote refresh on a send screen
  // leaves another wallet in the table for the life of the account. (The same
  // reasoning is why `resolveSwapRequest` reuses the account's long-lived
  // `currencyConfig` rather than building one per request.)
  const syntheticToWallet =
    'toWallet' in request ? undefined : swapRequest.toWallet
  let openQuoteCount = 0
  const releaseSyntheticToWallet = (): void => {
    if (syntheticToWallet == null) return
    if (--openQuoteCount > 0) return
    close(syntheticToWallet)
  }

  log.warn(
    'Requesting swap quotes for: ',
    {
      ...swapRequest,
      fromWallet: swapRequest.fromWallet.id,
      toWallet: swapRequest.toWallet.id
    },
    { preferPluginId, promoCodes }
  )

  // Invoke all the active swap plugins:
  const pendingIds = new Set<string>()
  const promises: Array<Promise<EdgeSwapQuote>> = []
  for (const pluginId of Object.keys(swapPlugins)) {
    const { enabled = true } =
      swapSettings[pluginId] != null ? swapSettings[pluginId] : {}
    if (
      !isSwapPluginQueryable({
        enabled,
        forceEnabled: forceEnabled[pluginId],
        disabled: disabled[pluginId]
      })
    ) {
      continue
    }

    // Start request:
    pendingIds.add(pluginId)
    promises.push(
      swapPlugins[pluginId]
        .fetchSwapQuote(swapRequest, userSettings[pluginId], {
          infoPayload: state.infoCache.corePlugins?.[pluginId] ?? {},
          promoCode: promoCodes[pluginId]
        })
        .then(
          quote => {
            upgradeSwapQuote(quote)
            const { fromWallet, toWallet, ...request } = quote.request ?? {}
            const cleaned = { ...quote, request }
            pendingIds.delete(pluginId)
            log.warn(`${pluginId} gave swap quote:`, cleaned)
            return quote
          },
          error => {
            pendingIds.delete(pluginId)
            log.warn(`${pluginId} gave swap error: ${String(error)}`)
            // Log unknown errors:
            if (isUnknownSwapError(error)) {
              log.crash(`Unknown swap error: ${String(error)}`, {
                error,
                swapPluginId: pluginId,
                request: {
                  // Stringify to include "null"
                  fromToken: String(swapRequest.fromTokenId),
                  fromWalletType: swapRequest.fromWallet.type,
                  // Stringify to include "null"
                  toToken: String(swapRequest.toTokenId),
                  toWalletType: swapRequest.toWallet.type,
                  quoteFor: swapRequest.quoteFor
                }
              })
            }
            throw error
          }
        )
    )
  }

  // Wait for the results, with error handling:
  const promise = fuzzyTimeout(promises, slowResponseMs).then(
    ({ results: quotes, errors }) => {
      for (const pluginId of pendingIds) {
        log.warn(`${pluginId} gave swap timeout`)
      }

      // Find the cheapest price:
      const sorted = sortQuotes(quotes, opts)
      log.warn(
        `${promises.length} swap quotes requested, ${quotes.length} resolved, ${
          errors.length
        } failed, sorted ${sorted.map(quote => quote.pluginId).join(', ')}.`
      )

      // Prepare quotes for the bridge:
      openQuoteCount = quotes.length
      if (syntheticToWallet != null && quotes.length === 0) {
        close(syntheticToWallet)
      }
      return quotes.map(quote =>
        wrapQuote(swapPlugins, swapRequest, quote, releaseSyntheticToWallet)
      )
    },
    (errors: unknown[]) => {
      log.warn(`All ${promises.length} swap quotes rejected.`)
      if (syntheticToWallet != null) close(syntheticToWallet)
      throw pickBestError(errors)
    }
  )

  if (noResponseMs == null) return await promise
  return await timeout(promise, noResponseMs)
}

/**
 * Whether one swap plugin should be queried for a request.
 *
 * `forceEnabled` reaches a plugin the user switched off in their swap settings,
 * for a caller whose feature is powered by that one named provider: the setting
 * answers which providers the aggregator may choose among, not whether a
 * feature built on a specific provider may work at all. An explicit `disabled`
 * entry from the same call always wins, since that is the caller narrowing its
 * own request rather than the user stating a preference.
 */
export function isSwapPluginQueryable(opts: {
  enabled: boolean
  /**
   * Optional because both flags are read out of an `EdgePluginMap`, where an
   * absent plugin reads as `undefined` rather than `false`.
   */
  forceEnabled?: boolean
  disabled?: boolean
}): boolean {
  const { enabled, forceEnabled = false, disabled = false } = opts
  if (disabled) return false
  return enabled || forceEnabled
}

/**
 * Resolves a swap request to the shape swap plugins take, which always carries
 * a `toWallet`. A send request's destination address becomes a synthetic
 * destination wallet, built core-side.
 */
function resolveSwapRequest(
  ai: ApiInput,
  accountId: string,
  request: EdgeSwapRequest | EdgeSwapSendRequest
): EdgeSwapRequest {
  if ('toWallet' in request) {
    if ('toAddresses' in request) {
      throw new Error('Swap request cannot have both toWallet and toAddresses')
    }
    return request
  }

  const { toPluginId, toAddresses, toMemos, ...base } = request
  const { toTokenId } = base
  if (ai.props.state.plugins.currency[toPluginId] == null) {
    throw new Error(
      `Cannot build swap destination: no currency plugin "${toPluginId}"`
    )
  }
  if (toAddresses.length === 0) {
    throw new Error('Cannot build swap destination: no address')
  }
  // The account's own long-lived config, not a fresh one. A per-request
  // `new CurrencyConfig` would be bridgified into the synthetic wallet and ride
  // back to the caller inside `quote.request.toWallet`, and nothing closes it,
  // so every send quote would add a duplicate entry to yaob's object table
  // for the lifetime of the account.
  const { accountApi } = ai.props.output.accounts[accountId]
  const currencyConfig = accountApi.currencyConfig[toPluginId]
  if (toTokenId != null && currencyConfig.allTokens[toTokenId] == null) {
    throw new Error(
      `Cannot build swap destination: no token "${toTokenId}" on plugin "${toPluginId}"`
    )
  }

  return {
    ...base,
    toWallet: makeSyntheticDestinationWallet(
      currencyConfig,
      toAddresses,
      toMemos
    )
  }
}

/**
 * Wraps a plugin's quote in a bridgeable object the caller can hold.
 *
 * `onClose` fires exactly once per wrapper, however many times the caller
 * calls `close`, so a caller that double-closes cannot release a shared
 * resource (the synthetic destination wallet) early. Exported for testing.
 */
export function wrapQuote(
  swapPlugins: EdgePluginMap<EdgeSwapPlugin>,
  request: EdgeSwapRequest,
  quote: EdgeSwapQuote,
  onClose: () => void = () => {}
): EdgeSwapQuote {
  // A caller may close the same quote twice. `onClose` releases a shared
  // resource by reference count, so it must fire exactly once per wrapper.
  let closed = false
  const out = bridgifyObject<EdgeSwapQuote>({
    canBePartial: quote.canBePartial,
    expirationDate: quote.expirationDate,
    fromNativeAmount: quote.fromNativeAmount,
    isEstimate: quote.isEstimate,
    maxFulfillmentSeconds: quote.maxFulfillmentSeconds,
    networkFee: quote.networkFee,
    pluginId: quote.pluginId,
    request: quote.request ?? request,
    swapInfo: quote.swapInfo ?? swapPlugins[quote.pluginId].swapInfo,
    toNativeAmount: quote.toNativeAmount,
    minReceiveAmount: quote.minReceiveAmount,

    async approve(opts) {
      return await quote.approve(opts)
    },

    async close() {
      // The release runs even when the plugin's own close throws, so a failed
      // close cannot hold the shared destination open.
      try {
        await quote.close()
      } finally {
        if (!closed) {
          closed = true
          onClose()
        }
      }
      close(out)
    }
  })
  return out
}

/**
 * Sorts the best quotes first.
 */
export function sortQuotes(
  quotes: EdgeSwapQuote[],
  opts: EdgeSwapRequestOptions
): EdgeSwapQuote[] {
  const { preferPluginId, preferType, promoCodes } = opts
  return quotes.sort((a, b) => {
    // Prioritize transfer plugin:
    if (a.pluginId === 'transfer') return -1
    if (b.pluginId === 'transfer') return 1

    // Always return quotes from the preferred provider:
    if (a.pluginId === preferPluginId) return -1
    if (b.pluginId === preferPluginId) return 1

    // Prefer based on plugin but always allow `transfer` plugins:
    if (preferType != null) {
      const aMatchesType =
        (a.swapInfo.isDex === true && preferType === 'DEX') ||
        (a.swapInfo.isDex !== true && preferType === 'CEX')
      const bMatchesType =
        (b.swapInfo.isDex === true && preferType === 'DEX') ||
        (b.swapInfo.isDex !== true && preferType === 'CEX')
      if (aMatchesType && !bMatchesType) return -1
      if (!aMatchesType && bMatchesType) return 1
    }

    // Prioritize providers with active promo codes:
    if (promoCodes != null) {
      const aHasPromo = promoCodes[a.pluginId] != null
      const bHasPromo = promoCodes[b.pluginId] != null
      if (aHasPromo && !bHasPromo) return -1
      if (!aHasPromo && bHasPromo) return 1
    }

    // Prioritize accurate quotes over estimates:
    const { isEstimate: aIsEstimate = true } = a
    const { isEstimate: bIsEstimate = true } = b
    if (!aIsEstimate && bIsEstimate) return -1
    if (aIsEstimate && !bIsEstimate) return 1

    // Prefer the best rate:
    const aRate = Number(a.toNativeAmount) / Number(a.fromNativeAmount)
    const bRate = Number(b.toNativeAmount) / Number(b.fromNativeAmount)
    if (aRate > bRate) return -1
    if (bRate > aRate) return 1
    return 0
  })
}

/**
 * Picks the best error out of the available choices.
 */
export function pickBestError(errors: unknown[]): unknown {
  if (errors.length === 0) {
    return new Error('No enabled swap provider can quote this request')
  }

  return errors.reduce((a, b) => {
    // Return the highest-ranked error:
    const diff = rankError(a) - rankError(b)
    if (diff > 0) return a
    if (diff < 0) return b

    // Same ranking, so use amounts to distinguish:
    // Only stated limits on the same side are comparable, since the two sides
    // are in the units of different assets.
    const aBelow = asMaybeSwapBelowLimitError(a)
    const bBelow = asMaybeSwapBelowLimitError(b)
    if (
      aBelow != null &&
      bBelow != null &&
      aBelow.direction === bBelow.direction &&
      isStatedLimit(aBelow.nativeMin)
    ) {
      return lt(aBelow.nativeMin, bBelow.nativeMin) ? aBelow : bBelow
    }
    const aAbove = asMaybeSwapAboveLimitError(a)
    const bAbove = asMaybeSwapAboveLimitError(b)
    if (
      aAbove != null &&
      bAbove != null &&
      aAbove.direction === bAbove.direction &&
      isStatedLimit(aAbove.nativeMax)
    ) {
      return gt(aAbove.nativeMax, bAbove.nativeMax) ? aAbove : bAbove
    }

    // Otherwise, just pick one:
    return a
  })
}

/**
 * Ranks different error codes by priority.
 */
function rankError(error: unknown): number {
  if (error == null) return 0
  if (asMaybeInsufficientFundsError(error) != null) return 6
  if (asMaybePendingFundsError(error) != null) return 6
  // An unknown limit tells the user less than any stated one:
  const below = asMaybeSwapBelowLimitError(error)
  if (below != null) return isStatedLimit(below.nativeMin) ? 5 : 3.8
  const above = asMaybeSwapAboveLimitError(error)
  if (above != null) return isStatedLimit(above.nativeMax) ? 4 : 3.6
  if (asMaybeSwapAddressError(error) != null) return 3.5
  if (asMaybeSwapPermissionError(error) != null) return 3
  if (asMaybeSwapCurrencyError(error) != null) return 2
  return 1
}

/**
 * A plugin that does not know its limit leaves the amount blank, and some pass
 * along whatever the provider sent: a zero, which limits nothing, or text that
 * is not a number.
 */
function isStatedLimit(nativeAmount: string): boolean {
  return /^\d+(\.\d+)?$/.test(nativeAmount) && gt(nativeAmount, '0')
}

function isUnknownSwapError(error: unknown): boolean {
  const isKnownError = rankError(error) > 1
  // NOTE: Add more error filtering here as we decide to filter out noise.
  return !isKnownError
}
