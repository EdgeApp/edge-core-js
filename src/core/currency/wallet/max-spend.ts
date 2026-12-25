import { abs, add, div, gt, lt, lte, sub } from 'biggystring'

import { upgradeCurrencyCode } from '../../../types/type-helpers'
import {
  DestroyNotSupportedError,
  EdgeCurrencyEngine,
  EdgeCurrencyInfo,
  EdgeCurrencyPlugin,
  EdgeEnginePrivateKeyOptions,
  EdgeMaxSpendInfo,
  EdgeSpendInfo,
  EdgeSpendTarget,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTransaction,
  EdgeWalletInfo,
  InsufficientFundsError
} from '../../../types/types'
import { applyCustomFee } from './custom-fee'
import { upgradeMemos } from './upgrade-memos'

export interface MaxSpendOptions {
  allTokens: EdgeTokenMap
  engine: EdgeCurrencyEngine
  plugin: EdgeCurrencyPlugin
  walletInfo: EdgeWalletInfo
}

/**
 * Builds a max-spend transaction, using the engine's own `makeMaxSpend`
 * when it has one, or the core fallback otherwise.
 * Only the first spend target is maxed; any other targets keep their amounts.
 * The transaction's `spendTargets` record what each target receives.
 */
export const makeMaxSpendInner = async (
  spendInfo: EdgeMaxSpendInfo,
  opts: MaxSpendOptions
): Promise<EdgeTransaction> => {
  const { allTokens, engine, plugin, walletInfo } = opts
  const { destroy = false, ...baseSpendInfo } = spendInfo
  checkMaxSpendTarget(baseSpendInfo.spendTargets)

  // Figure out which asset this is:
  const upgradedCurrency = upgradeCurrencyCode({
    allTokens,
    currencyInfo: plugin.currencyInfo,
    tokenId: baseSpendInfo.tokenId
  })

  // Only provide wallet info if currency requires it:
  const unsafeMakeSpend = plugin.currencyInfo.unsafeMakeSpend ?? false
  const privateKeys = unsafeMakeSpend ? walletInfo.keys : undefined

  // The first target's amount is a result, so the caller's value is ignored:
  const cleanSpendInfo: EdgeSpendInfo = {
    ...applyCustomFee(upgradeMemos(baseSpendInfo, plugin.currencyInfo)),
    ...upgradedCurrency
  }
  const spendTargets = setFirstAmount(cleanSpendInfo.spendTargets, '0')

  let tx: EdgeTransaction
  let maxNativeAmount: string
  if (engine.makeMaxSpend != null) {
    // Engines are classes that need `this`, so call this as a method:
    tx = await engine.makeMaxSpend(
      { ...cleanSpendInfo, destroy, spendTargets },
      { privateKeys }
    )
    maxNativeAmount =
      tx.spendTargets?.[0]?.nativeAmount ??
      getMaxSpendAmount(tx, upgradedCurrency.tokenId, spendTargets)
    checkMaxAmount(maxNativeAmount, upgradedCurrency.tokenId)
  } else {
    // Fallback for engines without a native `makeMaxSpend`:
    // find the maximum amount, then build a normal spend for it.
    if (destroy) throw new DestroyNotSupportedError()
    // The engine's own method can leave the other targets out of its answer.
    // Searching instead would build many transactions, which some of these
    // engines keep until the user picks one, pushing out the older ones:
    if (engine.getMaxSpendable != null && spendTargets.length > 1) {
      throw new Error('This wallet cannot max spend with more than one target')
    }
    maxNativeAmount =
      engine.getMaxSpendable != null
        ? await engine.getMaxSpendable(
            { ...cleanSpendInfo, spendTargets },
            { privateKeys }
          )
        : await findMaxSpend(
            makeSpendProbe({ ...cleanSpendInfo, spendTargets }, engine, {
              privateKeys
            }),
            engine.getBalance(upgradedCurrency)
          )
    // An empty balance gives zero, and so can the engine's own method.
    // Some engines accept a spend of zero, so never ask for one:
    checkMaxAmount(maxNativeAmount, upgradedCurrency.tokenId)

    tx = await engine.makeSpend(
      {
        ...cleanSpendInfo,
        spendTargets: setFirstAmount(spendTargets, maxNativeAmount)
      },
      { privateKeys }
    )

    // An engine can lower the amount while it builds, even to zero,
    // such as when the node reports a smaller balance:
    if (spendTargets.length === 1) {
      const sentAmount = getSentAmount(tx, upgradedCurrency.tokenId)
      const isFeeOnly =
        lte(sentAmount, '0') &&
        canReportFeeOnly(tx, spendInfo, plugin.currencyInfo)
      if (!isFeeOnly && lt(sentAmount, maxNativeAmount)) {
        checkMaxAmount(sentAmount, upgradedCurrency.tokenId)
        maxNativeAmount = sentAmount
      }
    }
  }

  // Record the amounts, so `spendTargets[0].nativeAmount` is the
  // recipient's amount on every wallet type:
  tx.spendTargets = setFirstAmount(spendTargets, maxNativeAmount).map(
    ({ memo, nativeAmount, publicAddress = '' }) => ({
      currencyCode: upgradedCurrency.currencyCode,
      memo,
      nativeAmount,
      publicAddress,
      uniqueIdentifier: memo
    })
  )

  return tx
}

/**
 * Finds the biggest amount the first target can receive.
 * If the wallet cannot send anything, the core's search returns '0',
 * but an engine with its own `getMaxSpendable` can also reject.
 */
export const getMaxSpendableInner = async (
  spendInfo: EdgeSpendInfo,
  plugin: EdgeCurrencyPlugin,
  engine: EdgeCurrencyEngine,
  allTokens: EdgeTokenMap,
  walletInfo: EdgeWalletInfo
): Promise<string> => {
  spendInfo = applyCustomFee(upgradeMemos(spendInfo, plugin.currencyInfo))
  // Figure out which asset this is:
  const upgradedCurrency = upgradeCurrencyCode({
    allTokens,
    currencyInfo: plugin.currencyInfo,
    tokenId: spendInfo.tokenId
  })

  // Only provide wallet info if currency requires it:
  const unsafeMakeSpend = plugin.currencyInfo.unsafeMakeSpend ?? false
  const privateKeys = unsafeMakeSpend ? walletInfo.keys : undefined

  if (engine.getMaxSpendable != null) {
    return await engine.getMaxSpendable(
      { ...spendInfo, ...upgradedCurrency },
      { privateKeys }
    )
  }

  const probe = makeSpendProbe({ ...spendInfo, ...upgradedCurrency }, engine, {
    privateKeys
  })
  const balance = engine.getBalance(upgradedCurrency)
  const { maxNativeAmount } = await searchMaxSpend(
    probe,
    '0',
    add(balance, '1')
  )
  return maxNativeAmount
}

/**
 * The first target receives the maximum, so it needs an address.
 * Dropping it would send the maximum to some other target.
 */
export function checkMaxSpendTarget(spendTargets: EdgeSpendTarget[]): void {
  if (spendTargets[0]?.publicAddress == null) {
    throw new Error('A max spend needs an address on its first spend target')
  }
}

/**
 * A max spend has to send something.
 */
function checkMaxAmount(maxNativeAmount: string, tokenId: EdgeTokenId): void {
  if (lte(maxNativeAmount, '0')) throw new InsufficientFundsError({ tokenId })
}

/**
 * True if a transaction can report just the fee and still move the amount
 * the core asked for:
 *
 * - UTXO engines leave the wallet's own outputs out of the total.
 *   They list a target that belongs to the wallet in `ourReceiveAddresses`.
 * - `otherParams` can ask for something else than a plain transfer,
 *   such as FIO staking or a move between Zcash pools.
 *   The amount stays in the wallet, and nothing on the transaction says so.
 *   This does not go for EVM chains. Their totals always have the amount,
 *   and swaps set `otherParams` on plain transfers there.
 */
function canReportFeeOnly(
  tx: EdgeTransaction,
  spendInfo: EdgeSpendInfo,
  currencyInfo: EdgeCurrencyInfo
): boolean {
  const { otherParams = {}, spendTargets } = spendInfo
  const { publicAddress } = spendTargets[0]
  return (
    (currencyInfo.evmChainId == null && Object.keys(otherParams).length > 0) ||
    (publicAddress != null && tx.ourReceiveAddresses.includes(publicAddress))
  )
}

/**
 * Asks the engine for a spend, and returns the error if it refuses.
 */
type SpendProbe = (
  nativeAmount: string
) => Promise<{ error: unknown } | undefined>

interface MaxSpendSearch {
  maxNativeAmount: string

  /**
   * Why the engine refused the amount right above the maximum.
   * Missing if the search never had to go lower.
   */
  refusal?: { error: unknown }
}

/**
 * Makes a function that tries amounts for the first spend target.
 * Everything else in the spend info (the other targets, memos, otherParams,
 * pendingTxs, RBF, and so on) reaches the engine, so the probes price
 * the same transaction the caller will build.
 */
function makeSpendProbe(
  spendInfo: EdgeSpendInfo,
  engine: EdgeCurrencyEngine,
  opts: EdgeEnginePrivateKeyOptions
): SpendProbe {
  return async nativeAmount => {
    try {
      await engine.makeSpend(
        {
          ...spendInfo,
          spendTargets: setFirstAmount(spendInfo.spendTargets, nativeAmount),
          // The search relies on the engine rejecting unaffordable amounts:
          skipChecks: undefined
        },
        opts
      )
    } catch (error: unknown) {
      return { error }
    }
  }
}

/**
 * Searches for the biggest amount the engine accepts.
 * The range of possible values includes `min`, but not `max`.
 */
async function searchMaxSpend(
  probe: SpendProbe,
  min: string,
  max: string
): Promise<MaxSpendSearch> {
  let refusal: MaxSpendSearch['refusal']
  while (gt(sub(max, min), '1')) {
    // Try the average:
    const mid = add(min, div(sub(max, min), '2'))
    const result = await probe(mid)
    if (result == null) {
      min = mid
    } else {
      max = mid
      refusal = result
    }
  }
  return { maxNativeAmount: min, refusal }
}

/**
 * Searches for the biggest amount the engine accepts, and proves it.
 *
 * The search reads every refusal as "too much", but an engine can also refuse
 * an affordable amount, such as when its fee lookup fails. That would lower
 * the result, so try the next amount up once more. If the engine now
 * accepts it, search the rest of the range again.
 *
 * Returns '0' for an empty balance, where there is nothing to try.
 * Otherwise, throws the engine's own error if there is no amount it accepts,
 * or if it keeps on changing its answers.
 */
async function findMaxSpend(
  probe: SpendProbe,
  balance: string
): Promise<string> {
  let min = '0'
  for (let attempt = 0; ; ++attempt) {
    const search = await searchMaxSpend(probe, min, add(balance, '1'))
    const { maxNativeAmount, refusal } = search
    // The engine never refused, so this is the whole balance:
    if (refusal == null) return maxNativeAmount

    const nextAmount = add(maxNativeAmount, '1')
    const confirmation = await probe(nextAmount)
    if (confirmation != null) {
      if (maxNativeAmount === '0') throw confirmation.error
      return maxNativeAmount
    }
    if (attempt > 0) throw refusal.error
    min = nextAmount
  }
}

/**
 * Copies the spend targets, changing the amount of the first one.
 * Any others keep their amounts, where a missing amount means zero.
 */
function setFirstAmount(
  spendTargets: EdgeSpendTarget[],
  firstAmount: string
): Array<EdgeSpendTarget & { nativeAmount: string }> {
  return spendTargets.map((spendTarget, index) => ({
    ...spendTarget,
    nativeAmount: index === 0 ? firstAmount : spendTarget.nativeAmount ?? '0'
  }))
}

/**
 * Derives the total that all targets receive from a transaction,
 * using the engine sign convention: a native-currency send has
 * `nativeAmount = -(sent + networkFee)`, and a token send has
 * `nativeAmount = -sent`.
 */
function getSentAmount(tx: EdgeTransaction, tokenId: EdgeTokenId): string {
  const amount = abs(tx.nativeAmount)
  return tokenId == null ? sub(amount, tx.networkFee) : amount
}

/**
 * Derives the amount the first spend target receives from a max-spend
 * transaction. Any other targets keep their fixed amounts.
 */
function getMaxSpendAmount(
  tx: EdgeTransaction,
  tokenId: EdgeTokenId,
  spendTargets: EdgeSpendTarget[]
): string {
  let amount = getSentAmount(tx, tokenId)
  for (const spendTarget of spendTargets.slice(1)) {
    amount = sub(amount, spendTarget.nativeAmount ?? '0')
  }
  if (lt(amount, '0')) {
    throw new Error('The max-spend transaction does not cover its targets')
  }
  return amount
}
