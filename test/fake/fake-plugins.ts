import { brokenEnginePlugin } from './fake-broken-engine'
import {
  fakeCurrencyPlugin,
  FakeGetMaxCurrencyEngine,
  FakeMaxSpendCurrencyEngine,
  makeFakeCurrencyPlugin
} from './fake-currency-plugin'
import { fakeSwapPlugin } from './fake-swap-plugin'

export const allPlugins = {
  'broken-plugin': () => {
    throw new Error('Expect to fail')
  },
  'broken-engine': brokenEnginePlugin,
  fakecoin: fakeCurrencyPlugin,
  maxcoin: makeFakeCurrencyPlugin(
    {
      assetDisplayName: 'Max Coin',
      chainDisplayName: 'Max Chain',
      currencyCode: 'MAX',
      displayName: 'Max Coin',
      pluginId: 'maxcoin',
      unsafeMakeSpend: true,
      walletType: 'wallet:maxcoin'
    },
    FakeMaxSpendCurrencyEngine
  ),
  tulipcoin: makeFakeCurrencyPlugin({
    assetDisplayName: 'Tulip Coin',
    chainDisplayName: 'Tulip Chain',
    currencyCode: 'TULIP',
    displayName: 'Tulip Coin',
    pluginId: 'tulipcoin',
    walletType: 'wallet:tulipcoin'
  }),
  bitcoin: makeFakeCurrencyPlugin({
    assetDisplayName: 'Bitcoin',
    chainDisplayName: 'Bitcoin',
    currencyCode: 'BTC',
    displayName: 'Bitcoin',
    pluginId: 'bitcoin',
    walletType: 'wallet:bitcoin'
  }),
  ecashbitcoin: makeFakeCurrencyPlugin({
    assetDisplayName: 'eCash',
    chainDisplayName: 'eCash',
    currencyCode: 'ECX',
    displayName: 'eCash',
    pluginId: 'ecashbitcoin',
    walletType: 'wallet:ecashbitcoin'
  }),
  bitcoincash: makeFakeCurrencyPlugin({
    assetDisplayName: 'Bitcoin Cash',
    chainDisplayName: 'Bitcoin Cash',
    currencyCode: 'BCH',
    displayName: 'Bitcoin Cash',
    pluginId: 'bitcoincash',
    walletType: 'wallet:bitcoincash'
  }),
  bitcoinsv: makeFakeCurrencyPlugin({
    assetDisplayName: 'Bitcoin SV',
    chainDisplayName: 'Bitcoin SV',
    currencyCode: 'BSV',
    displayName: 'Bitcoin SV',
    pluginId: 'bitcoinsv',
    walletType: 'wallet:bitcoinsv'
  }),
  keycoin: makeFakeCurrencyPlugin(
    {
      assetDisplayName: 'Key Coin',
      chainDisplayName: 'Key Chain',
      currencyCode: 'KEY',
      displayName: 'Key Coin',
      pluginId: 'keycoin',
      unsafeBroadcastTx: true,
      unsafeMakeSpend: true,
      walletType: 'wallet:keycoin'
    },
    FakeGetMaxCurrencyEngine
  ),
  evmcoin: makeFakeCurrencyPlugin(
    {
      assetDisplayName: 'EVM Coin',
      chainDisplayName: 'EVM Chain',
      currencyCode: 'EVM',
      displayName: 'EVM Coin',
      evmChainId: 1,
      pluginId: 'evmcoin',
      walletType: 'wallet:evmcoin'
    },
    FakeGetMaxCurrencyEngine
  ),
  fakeswap: fakeSwapPlugin
}
