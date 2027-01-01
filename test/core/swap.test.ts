import { expect } from 'chai'
import { describe, it } from 'mocha'

import {
  isSwapPluginQueryable,
  pickBestError,
  sortQuotes
} from '../../src/core/swap/swap-api'
import {
  EdgeSwapInfo,
  EdgeSwapQuote,
  EdgeSwapRequest,
  SwapAboveLimitError,
  SwapAddressError,
  SwapBelowLimitError
} from '../../src/index'

const typeHack: any = {}

const request: EdgeSwapRequest = typeHack
const dummySwapInfo: EdgeSwapInfo = {
  pluginId: '',
  displayName: '',
  supportEmail: ''
}

const quotes: EdgeSwapQuote[] = [
  {
    request,
    swapInfo: dummySwapInfo,
    fromNativeAmount: '51734472727286000',
    toNativeAmount: '347987',
    networkFee: {
      currencyCode: 'ETH',
      nativeAmount: '3492187272714000'
    } as any,
    pluginId: 'changenow',
    expirationDate: new Date('2022-01-21T04:35:22.033Z'),
    isEstimate: false,
    approve: async () => typeHack,
    close: async () => undefined
  },
  {
    request,
    swapInfo: dummySwapInfo,
    isEstimate: false,
    fromNativeAmount: '51734472727286000',
    toNativeAmount: '321913.5410141837507493644',
    networkFee: {
      currencyCode: 'ETH',
      nativeAmount: '3492187272714000'
    } as any,
    expirationDate: new Date('2022-01-21T04:35:18.000Z'),
    pluginId: 'switchain',
    approve: async () => typeHack,
    close: async () => undefined
  },
  {
    request,
    swapInfo: dummySwapInfo,
    fromNativeAmount: '51734472727286000',
    toNativeAmount: '327854',
    networkFee: {
      currencyCode: 'ETH',
      nativeAmount: '3492187272714000'
    } as any,
    pluginId: 'godex',
    expirationDate: new Date('2022-01-21T04:53:22.097Z'),
    isEstimate: false,
    approve: async () => typeHack,
    close: async () => undefined
  },
  {
    request,
    swapInfo: { ...dummySwapInfo, isDex: true },
    fromNativeAmount: '51734472727286000',
    toNativeAmount: '326854',
    networkFee: {
      currencyCode: 'ETH',
      nativeAmount: '3492187272714000'
    },
    pluginId: 'thorchain',
    expirationDate: new Date('2022-01-21T04:53:22.097Z'),
    isEstimate: false,
    approve: async () => typeHack,
    close: async () => undefined
  }
]

describe('swap', function () {
  const getIds = (quotes: EdgeSwapQuote[]): string =>
    quotes.map(quote => quote.pluginId).join(', ')

  it('picks the best quote', function () {
    const sorted = sortQuotes(quotes, {})
    expect(getIds(sorted)).equals('changenow, godex, thorchain, switchain')
  })

  it('picks the preferred swap provider', function () {
    const sorted = sortQuotes(quotes, { preferPluginId: 'switchain' })
    expect(getIds(sorted)).equals('switchain, changenow, godex, thorchain')
  })

  it('picks the preferred swap type DEX', function () {
    const sorted = sortQuotes(quotes, { preferType: 'DEX' })
    expect(getIds(sorted)).equals('thorchain, changenow, godex, switchain')
  })

  it('picks the preferred swap type CEX', function () {
    const sorted = sortQuotes(quotes, { preferType: 'CEX' })
    expect(getIds(sorted)).equals('changenow, godex, switchain, thorchain')
  })

  it('picks the swap provider with an active promo code', function () {
    const sorted = sortQuotes(quotes, {
      promoCodes: {
        switchain: 'deal10'
      }
    })
    expect(getIds(sorted)).equals('switchain, changenow, godex, thorchain')
  })

  it('ranks a better-rate DEX quote before a fixed CEX quote (#780423)', function () {
    // Both quotes are firm. With no preferred provider, preferred type, or
    // promo code, the core ranks firm quotes ahead of estimates on purpose,
    // so a DEX estimate beating a fixed quote in that case is the app's
    // `pickBestQuote`, not this test.
    //
    // `sortQuotes` sorts in place, so the tests above reorder `quotes`.
    // Look fixtures up by id, not index, and sort fresh arrays.
    const findQuote = (pluginId: string): EdgeSwapQuote => {
      const quote = quotes.find(quote => quote.pluginId === pluginId)
      if (quote == null) throw new Error(`No ${pluginId} quote`)
      return quote
    }
    const cexQuote: EdgeSwapQuote = {
      ...findQuote('changenow'),
      fromNativeAmount: '51734472727286000',
      toNativeAmount: '347987',
      isEstimate: false
    }
    const dexQuote: EdgeSwapQuote = {
      ...findQuote('thorchain'),
      fromNativeAmount: '51734472727286000',
      toNativeAmount: '357987',
      isEstimate: false
    }
    expect(cexQuote.swapInfo.isDex).not.equals(true)
    expect(dexQuote.swapInfo.isDex).equals(true)

    expect(getIds(sortQuotes([cexQuote, dexQuote], {}))).equals(
      'thorchain, changenow'
    )
    expect(getIds(sortQuotes([dexQuote, cexQuote], {}))).equals(
      'thorchain, changenow'
    )

    // The same DEX rate as an estimate ranks behind the firm CEX quote:
    const dexEstimate: EdgeSwapQuote = { ...dexQuote, isEstimate: true }
    expect(getIds(sortQuotes([cexQuote, dexEstimate], {}))).equals(
      'changenow, thorchain'
    )
    expect(getIds(sortQuotes([dexEstimate, cexQuote], {}))).equals(
      'changenow, thorchain'
    )
  })
})

describe('swap plugin selection', function () {
  // The whole truth table, because the interesting cases are the corners: a
  // caller must be able to reach a provider the user switched off, and must
  // never be able to reach one it disabled itself in the same call.
  const cases: Array<{
    enabled: boolean
    forceEnabled: boolean
    disabled: boolean
    queryable: boolean
  }> = [
    { enabled: true, forceEnabled: false, disabled: false, queryable: true },
    { enabled: true, forceEnabled: true, disabled: false, queryable: true },
    { enabled: false, forceEnabled: false, disabled: false, queryable: false },
    // The send scene's stealth path: Houdini powers the feature, so the swap
    // setting does not get to switch the feature off.
    { enabled: false, forceEnabled: true, disabled: false, queryable: true },
    { enabled: true, forceEnabled: false, disabled: true, queryable: false },
    // `disabled` beats `forceEnabled`. Stealth sends disable every other
    // plugin and force-enable Houdini in the same call, so a bug here would
    // let the aggregator answer a request that demanded one provider.
    { enabled: true, forceEnabled: true, disabled: true, queryable: false },
    { enabled: false, forceEnabled: false, disabled: true, queryable: false },
    { enabled: false, forceEnabled: true, disabled: true, queryable: false }
  ]

  for (const { queryable, ...flags } of cases) {
    it(`${JSON.stringify(flags)} -> ${String(queryable)}`, function () {
      expect(isSwapPluginQueryable(flags)).equals(queryable)
    })
  }
})

describe('pick best swap error', function () {
  const below = (
    nativeMin?: string,
    direction?: 'from' | 'to'
  ): SwapBelowLimitError =>
    new SwapBelowLimitError(dummySwapInfo, nativeMin, direction)
  const above = (
    nativeMax?: string,
    direction?: 'from' | 'to'
  ): SwapAboveLimitError =>
    new SwapAboveLimitError(dummySwapInfo, nativeMax, direction)

  /** The winner must not depend on which provider answered first. */
  const expectBest = (best: unknown, other: unknown): void => {
    expect(pickBestError([best, other])).equals(best)
    expect(pickBestError([other, best])).equals(best)
  }

  it('picks the easiest limit to meet', function () {
    expectBest(below('5000'), below('9000'))
    expectBest(above('9000'), above('5000'))
  })

  it('does not compare limits in different assets', function () {
    // The smaller number is not the smaller amount here, so the first one
    // stands:
    const wei = below('9000')
    const sats = below('5000', 'to')
    expect(pickBestError([wei, sats])).equals(wei)
    expect(pickBestError([sats, wei])).equals(sats)
    const maxWei = above('5000')
    const maxSats = above('9000', 'to')
    expect(pickBestError([maxWei, maxSats])).equals(maxWei)
    expect(pickBestError([maxSats, maxWei])).equals(maxSats)
  })

  it('treats a limit that states no amount as unknown', function () {
    for (const amount of ['', '0', 'NaN', 'null', '1,000', '-1']) {
      for (const unknown of [below(amount), above(amount)]) {
        // Even when the unknown limit is in the other direction:
        for (const stated of ['5000', '5000.5']) {
          expectBest(below(stated), unknown)
          expectBest(above(stated), unknown)
        }
      }

      // An unknown maximum does not outrank an unknown minimum either:
      expectBest(below(), above(amount))

      // Two unknown limits have no amounts to compare:
      for (const makeLimit of [below, above]) {
        const first = makeLimit(amount)
        expect(pickBestError([first, makeLimit()])).equals(first)
      }
    }
  })

  it('prefers an unknown limit over an address problem', function () {
    const address = new SwapAddressError(dummySwapInfo, { reason: 'mustMatch' })
    for (const limit of [below(), above()]) expectBest(limit, address)
  })

  it('explains an empty list', function () {
    expect(String(pickBestError([]))).equals(
      'Error: No enabled swap provider can quote this request'
    )
  })
})
