import { brokenEnginePlugin } from './fake-broken-engine'
import {
  fakeCurrencyPlugin,
  makeFakeCurrencyPlugin
} from './fake-currency-plugin'
import { fakeSwapPlugin } from './fake-swap-plugin'

export const allPlugins = {
  'broken-plugin': () => {
    throw new Error('Expect to fail')
  },
  'broken-engine': brokenEnginePlugin,
  fakecoin: fakeCurrencyPlugin,
  unsafecoin: makeFakeCurrencyPlugin({
    assetDisplayName: 'Unsafe Coin',
    chainDisplayName: 'Unsafe Chain',
    currencyCode: 'UNSAFE',
    displayName: 'Unsafe Coin',
    pluginId: 'unsafecoin',
    walletType: 'wallet:unsafecoin',
    unsafeSyncNetwork: true
  }),
  // Needs private keys to build and to broadcast transactions:
  signcoin: makeFakeCurrencyPlugin({
    assetDisplayName: 'Sign Coin',
    chainDisplayName: 'Sign Chain',
    currencyCode: 'SIGN',
    displayName: 'Sign Coin',
    pluginId: 'signcoin',
    walletType: 'wallet:signcoin',
    unsafeBroadcastTx: true,
    unsafeMakeSpend: true
  }),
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
  fakeswap: fakeSwapPlugin
}
