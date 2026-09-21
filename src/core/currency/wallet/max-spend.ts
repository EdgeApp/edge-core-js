import { add, div, lte, sub } from 'biggystring'

import { upgradeCurrencyCode } from '../../../types/type-helpers'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyPlugin,
  EdgeSpendInfo,
  EdgeTokenMap,
  EdgeWalletInfo
} from '../../../types/types'
import { applyCustomFee } from './custom-fee'
import { upgradeMemos } from './upgrade-memos'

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

  if (typeof engine.getMaxSpendable === 'function') {
    return await engine.getMaxSpendable(
      { ...spendInfo, ...upgradedCurrency },
      { privateKeys }
    )
  }

  const balance = engine.getBalance(upgradedCurrency)

  // Search the first target's amount. Any other targets keep their amounts,
  // where a missing amount means zero. Everything else in the spend info
  // (memos, otherParams, pendingTxs, RBF, and so on) reaches the engine,
  // so the probes price the same transaction the caller will build:
  const spendTargets = spendInfo.spendTargets.map((spendTarget, index) => ({
    ...spendTarget,
    nativeAmount: index === 0 ? '0' : spendTarget.nativeAmount ?? '0'
  }))

  // The range of possible values includes `min`, but not `max`.
  function getMax(min: string, max: string): Promise<string> {
    const diff = sub(max, min)
    if (lte(diff, '1')) {
      return Promise.resolve(min)
    }
    const mid = add(min, div(diff, '2'))

    // Try the average:
    spendTargets[0].nativeAmount = mid

    return engine
      .makeSpend(
        {
          ...spendInfo,
          ...upgradedCurrency,
          spendTargets,
          // The search relies on the engine rejecting unaffordable amounts:
          skipChecks: undefined
        },
        { privateKeys }
      )
      .then(() => getMax(mid, max))
      .catch(() => getMax(min, mid))
  }

  return await getMax('0', add(balance, '1'))
}
