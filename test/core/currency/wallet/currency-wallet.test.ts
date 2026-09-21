import { makeAssertLog } from 'assert-log'
import { add, gt } from 'biggystring'
import { expect } from 'chai'
import { justFiles } from 'disklet'
import { describe, it } from 'mocha'

import { applyCustomFee } from '../../../../src/core/currency/wallet/custom-fee'
import {
  asMaybeDestroyNotSupportedError,
  asMaybeInsufficientFundsError,
  EdgeAccount,
  EdgeAssetAction,
  EdgeContext,
  EdgeCurrencyConfig,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyWallet,
  EdgeEnginePrivateKeyOptions,
  EdgeMaxSpendInfo,
  EdgeMetadata,
  EdgeSpendInfo,
  EdgeToken,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxAction,
  EdgeTxSwap,
  InsufficientFundsError,
  JsonObject,
  makeFakeEdgeWorld,
  SpendToSelfError
} from '../../../../src/index'
import { snooze } from '../../../../src/util/snooze'
import { expectRejection } from '../../../expect-rejection'
import {
  createEngineGate,
  fakePluginTestConfig
} from '../../../fake/fake-currency-plugin'
import { makeFakeTx, moreTxs, walletTxs } from '../../../fake/fake-transactions'
import { fakeUser } from '../../../fake/fake-user'

const contextOptions = { apiKey: '', appId: '', deviceDescription: 'iphone12' }
const quiet = { onLog() {} }

interface Fixture {
  account: EdgeAccount
  config: EdgeCurrencyConfig
  context: EdgeContext
  wallet: EdgeCurrencyWallet
}

async function makeFakeCurrencyWallet(
  pauseWallets?: boolean
): Promise<Fixture> {
  const world = await makeFakeEdgeWorld([fakeUser], quiet)
  const context = await world.makeEdgeContext({
    ...contextOptions,
    plugins: { 'broken-engine': true, fakecoin: true, maxcoin: true }
  })
  const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin, {
    pauseWallets
  })

  // Wait for the wallet to load:
  const walletInfo = account.getFirstWalletInfo('wallet:fakecoin')
  if (walletInfo == null) throw new Error('Broken test account')
  const wallet = await account.waitForCurrencyWallet(walletInfo.id)
  const config = account.currencyConfig.fakecoin
  return { account, config, context, wallet }
}

/**
 * Creates a wallet whose engine has a native `makeMaxSpend`.
 */
async function makeMaxcoinWallet(
  account: EdgeAccount
): Promise<{ config: EdgeCurrencyConfig; wallet: EdgeCurrencyWallet }> {
  const wallet = await account.createCurrencyWallet('wallet:maxcoin', {
    fiatCurrencyCode: 'iso:USD',
    name: 'Max Wallet'
  })
  return { config: account.currencyConfig.maxcoin, wallet }
}

describe('currency wallets', function () {
  it('can be created', async function () {
    const { account, wallet } = await makeFakeCurrencyWallet()
    expect(wallet.name).equals('Fake Wallet')
    expect(wallet.paused).equals(false)
    expect(await account.getDisplayPrivateKey(wallet.id)).equals('xpriv')
    expect(await account.getDisplayPublicKey(wallet.id)).equals('xpub')
  })

  it('can be renamed', async function () {
    const log = makeAssertLog()
    const { wallet } = await makeFakeCurrencyWallet()
    wallet.watch('name', name => log(name))

    await wallet.renameWallet('Another Name')
    expect(wallet.name).equals('Another Name')
    log.assert('Another Name')
  })

  it('has publicWalletInfo', async function () {
    const { wallet } = await makeFakeCurrencyWallet()
    expect(wallet.publicWalletInfo).deep.equals({
      id: 'narfavJN4rp9ZzYigcRj1i0vrU2OAGGp4+KksAksj54=',
      keys: { fakeAddress: 'FakePublicAddress' },
      type: 'wallet:fakecoin'
    })
  })

  it('has the right currencyConfig object', async function () {
    const { account, wallet } = await makeFakeCurrencyWallet()
    expect(account.currencyConfig.fakecoin).equals(wallet.currencyConfig)
  })

  it('has addresses', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 30 })

    expect(await wallet.getReceiveAddress({ tokenId: null })).deep.equals({
      legacyAddress: 'fakelegacy',
      legacyNativeBalance: undefined,
      nativeBalance: '30',
      publicAddress: 'fakeaddress',
      segwitAddress: 'fakesegwit',
      segwitNativeBalance: undefined,

      nativeAmount: '0',
      metadata: {
        bizId: 0,
        category: '',
        exchangeAmount: {},
        name: '',
        notes: ''
      }
    })

    const addresses = (await wallet.getAddresses({ tokenId: null })).sort(
      (a, b) => a.addressType.localeCompare(b.addressType)
    )
    expect(addresses).deep.equals([
      {
        addressType: 'legacyAddress',
        nativeBalance: undefined,
        publicAddress: 'fakelegacy'
      },
      {
        addressType: 'publicAddress',
        nativeBalance: '30',
        publicAddress: 'fakeaddress'
      },
      {
        addressType: 'segwitAddress',
        nativeBalance: undefined,
        publicAddress: 'fakesegwit'
      }
    ])
  })

  it('triggers callbacks', async function () {
    const log = makeAssertLog()
    const { wallet, config } = await makeFakeCurrencyWallet()

    // Subscribe to the wallet:
    wallet.on('newTransactions', txs => {
      log('new', txs.map(tx => tx.txid).join(' '))
    })
    wallet.on('transactionsChanged', txs => {
      log('changed', txs.map(tx => tx.txid).join(' '))
    })
    wallet.watch('balanceMap', balanceMap => {
      log('balanceMap', Array.from(balanceMap.entries()))
    })
    wallet.watch('blockHeight', blockHeight => {
      log('blockHeight', blockHeight)
    })
    wallet.watch('stakingStatus', stakingStatus => {
      log('stakingStatus', stakingStatus.stakedAmounts[0].nativeAmount)
    })
    wallet.watch('syncRatio', syncRatio => {
      log('syncRatio', syncRatio)
    })

    // Test property watchers:
    log.assert()
    expect(Array.from(wallet.balanceMap.entries())).to.deep.equal([
      [null, '0'],
      ['badf00d5', '0']
    ])
    expect(wallet.balances).to.deep.equal({ FAKE: '0', TOKEN: '0' })
    expect(wallet.stakingStatus).deep.equals({
      stakedAmounts: [{ nativeAmount: '0' }]
    })

    await config.changeUserSettings({ tokenBalance: 30 })
    await log.waitFor(1).assert(`balanceMap [[null, "0"], ["badf00d5", "30"]]`)
    expect(Array.from(wallet.balanceMap.entries())).to.deep.equal([
      [null, '0'],
      ['badf00d5', '30']
    ])
    expect(wallet.balances).to.deep.equal({ FAKE: '0', TOKEN: '30' })

    await config.changeUserSettings({ blockHeight: 200 })
    await log.waitFor(1).assert('blockHeight 200')
    expect(wallet.blockHeight).to.equal(200)

    await config.changeUserSettings({ progress: 0.123456789 })
    await log.waitFor(1).assert('syncRatio 0.123456789')
    expect(wallet.syncRatio).to.equal(0.123456789)

    await config.changeUserSettings({ balance: 1234567890 })
    await log
      .waitFor(1)
      .assert(`balanceMap [[null, "1234567890"], ["badf00d5", "30"]]`)
    expect(Array.from(wallet.balanceMap.entries())).to.deep.equal([
      [null, '1234567890'],
      ['badf00d5', '30']
    ])
    expect(wallet.balances).to.deep.equal({ FAKE: '1234567890', TOKEN: '30' })

    await config.changeUserSettings({ stakedBalance: 543 })
    await log.waitFor(1).assert('stakingStatus 543')
    expect(wallet.stakingStatus).deep.equals({
      stakedAmounts: [{ nativeAmount: '543' }]
    })

    // New transactions:
    await config.changeUserSettings({
      txs: {
        a: { nativeAmount: '1' },
        b: { nativeAmount: '100' }
      }
    })
    log.assert('new a b')

    // Should not trigger:
    await config.changeUserSettings({ txs: {} })
    log.assert()

    // Changed transactions:
    await config.changeUserSettings({
      txs: {
        a: { nativeAmount: '2' },
        c: { nativeAmount: '200' }
      }
    })
    await log.waitFor(2).assert('changed a', 'new c')

    // New transaction:
    await config.changeUserSettings({ txs: { d: { nativeAmount: '200' } } })
    await log.waitFor(1).assert('new d')

    // Changes should be batched due to throttling:
    await config.changeUserSettings({ txs: { e: { nativeAmount: '200' } } })
    await config.changeUserSettings({ txs: { f: { nativeAmount: '200' } } })
    await config.changeUserSettings({ txs: { g: { nativeAmount: '200' } } })
    await log.waitFor(1).assert('new e f g')
  })

  it('handles token balances', async function () {
    const fixture: Fixture = await makeFakeCurrencyWallet()
    const { wallet, config } = fixture
    await config.changeUserSettings({
      txs: {
        a: { tokenId: null, nativeAmount: '2' },
        b: { currencyCode: 'TOKEN', nativeAmount: '200' }
      }
    })

    await wallet.getTransactions({ tokenId: null }).then(txs => {
      expect(txs.length).equals(1)
      expect(txs[0].txid).equals('a')
      expect(txs[0].nativeAmount).equals('2')
    })

    await wallet.getTransactions({ tokenId: 'badf00d5' }).then(txs => {
      expect(txs.length).equals(1)
      expect(txs[0].txid).equals('b')
      expect(txs[0].nativeAmount).equals('200')
    })
  })

  it('exposes builtin tokens', async function () {
    const { config } = await makeFakeCurrencyWallet()

    expect(config.builtinTokens).deep.equals({
      badf00d5: {
        currencyCode: 'TOKEN',
        displayName: 'Fake Token',
        denominations: [{ multiplier: '1000', name: 'TOKEN' }],
        networkLocation: {
          contractAddress: '0xBADF00D5'
        }
      }
    })
  })

  it('exposes custom tokens', async function () {
    const log = makeAssertLog()
    const { config } = await makeFakeCurrencyWallet()

    config.watch('customTokens', () => log('customTokens changed'))
    expect(config.customTokens).deep.equals({})

    const customToken: EdgeToken = {
      currencyCode: 'CUSTOM',
      displayName: 'Custom Token',
      denominations: [{ multiplier: '1000', name: 'CUSTOM' }],
      networkLocation: {
        contractAddress:
          '0X7CD5885327FD60E825D67D32F9D22B018227A208AA3C4819DA15B36B5D5869D3'
      }
    }

    await config.addCustomToken(customToken)
    log.assert('customTokens changed')
    expect(config.customTokens).deep.equals({
      '7cd5885327fd60e825d67d32f9d22b018227a208aa3c4819da15b36b5d5869d3':
        customToken
    })

    expect(config.allTokens).deep.equals({
      ...config.customTokens,
      ...config.builtinTokens
    })
  })

  it('enables tokens', async function () {
    const log = makeAssertLog()
    const { wallet } = await makeFakeCurrencyWallet()
    const tokenId = 'badf00d5'

    wallet.watch('enabledTokenIds', ids => log(ids.join(', ')))
    expect(wallet.enabledTokenIds).deep.equals([])

    await wallet.changeEnabledTokenIds([tokenId])
    expect(wallet.enabledTokenIds).deep.equals([tokenId])
    log.assert(tokenId)

    // Missing token:
    await wallet.changeEnabledTokenIds([tokenId, 'nope'])
    expect(wallet.enabledTokenIds).deep.equals([tokenId])
  })

  it('supports always-enabled tokens', async function () {
    const log = makeAssertLog()
    const { config } = await makeFakeCurrencyWallet()
    const tokenId = 'badf00d5'

    config.watch('alwaysEnabledTokenIds', ids => log(ids.join(', ')))
    expect(config.alwaysEnabledTokenIds).deep.equals([])

    // Change the config object:
    await config.changeAlwaysEnabledTokenIds([tokenId])
    expect(config.alwaysEnabledTokenIds).deep.equals([tokenId])
    log.assert(tokenId)
  })

  it('can set chainAssetAction', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await addDemoTransactions(config)

    // Normal behavior:
    let txs = await wallet.getTransactions({
      tokenId: 'madeupcontract',
      startDate: new Date(1612885126000),
      endDate: new Date(1612885126001)
    })
    expect(txs[0].chainAssetAction?.assetActionType).deep.equals('sell')

    txs = await wallet.getTransactions({
      tokenId: null,
      startDate: new Date(1612885126000),
      endDate: new Date(1612885126001)
    })
    expect(txs[0].chainAssetAction?.assetActionType).deep.equals(
      'sellNetworkFee'
    )
  })

  it('streams transactions', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    const tokenId = await addDemoTransactions(config)

    // Normal behavior:
    const stream = wallet.streamTransactions({
      batchSize: 2,
      firstBatchSize: 3,
      tokenId
    })
    checkIteratorResult(await stream.next(), ['a', 'b', 'c'])
    checkIteratorResult(await stream.next(), ['d', 'e'])
    checkIteratorResult(await stream.next(), ['f', 'g'])
    checkIteratorResult(await stream.next(), ['h', 'i'])
    checkIteratorResult(await stream.next(), ['j', 'k'])
    checkIteratorResult(await stream.next(), ['l', 'm'])
    checkIteratorResult(await stream.next())

    // Searching:
    const search = wallet.streamTransactions({
      batchSize: 2,
      searchString: 'sideshift',
      tokenId
    })
    checkIteratorResult(await search.next(), ['k', 'l'])
    checkIteratorResult(await search.next(), ['m'])
    checkIteratorResult(await search.next())
  })

  it('search transactions', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await addDemoTransactions(config)

    expect(
      justTxids(
        await wallet.getTransactions({
          tokenId: 'madeupcontract'
        })
      )
    ).deep.equals([
      'a',
      'b',
      'c',
      'd',
      'e',
      'f',
      'g',
      'h',
      'i',
      'j',
      'k',
      'l',
      'm'
    ])

    expect(
      justTxids(
        await wallet.getTransactions({
          tokenId: 'madeupcontract',
          searchString: 'sideshift'
        })
      )
    ).deep.equals(['k', 'l', 'm'])

    expect(
      justTxids(
        await wallet.getTransactions({
          tokenId: 'madeupcontract',
          startDate: new Date('2021-01-30'),
          endDate: new Date('2021-02-05')
        })
      )
    ).deep.equals(['g', 'h', 'i', 'j', 'k'])
  })

  it('get max spendable', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })

    const maxSpendable = await wallet.getMaxSpendable({
      tokenId: null,
      spendTargets: [{}]
    })
    expect(maxSpendable).equals('50')

    await wallet.makeSpend({
      tokenId: null,
      spendTargets: [
        {
          nativeAmount: maxSpendable,
          publicAddress: 'somewhere'
        }
      ]
    })

    await expectRejection(
      wallet.makeSpend({
        tokenId: null,
        spendTargets: [
          {
            nativeAmount: add(maxSpendable, '1'),
            publicAddress: 'somewhere'
          }
        ]
      }),
      'InsufficientFundsError: Insufficient funds'
    )
  })

  it('get max spendable prices the whole spend', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })

    // The pending transaction is spent, and the second target is fixed:
    const maxSpendable = await wallet.getMaxSpendable({
      tokenId: null,
      spendTargets: [
        { publicAddress: 'somewhere' },
        { nativeAmount: '5', publicAddress: 'elsewhere' }
      ],
      pendingTxs: [makeFakeTx('-20')]
    })
    expect(maxSpendable).equals('25')
  })

  it('get max spendable searches with the options of the spend', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })

    // Collect the distinct options the engine receives.
    // This plugin does not ask for private keys, so it should get none:
    const seen = new Set<string>()
    fakePluginTestConfig.onMakeSpend = (spendInfo, { privateKeys }) => {
      const { enableRbf, metadata, noUnconfirmed, skipChecks } = spendInfo
      const { nativeAmount } = spendInfo.spendTargets[1]
      seen.add(
        JSON.stringify({
          enableRbf,
          metadata,
          nativeAmount,
          noUnconfirmed,
          privateKeys,
          skipChecks
        })
      )
    }
    try {
      const maxSpendable = await wallet.getMaxSpendable({
        tokenId: null,
        // A missing amount on the second target counts as zero:
        spendTargets: [
          { publicAddress: 'somewhere' },
          { publicAddress: 'elsewhere' }
        ],
        enableRbf: true,
        metadata: { name: 'me' },
        noUnconfirmed: true,
        // The search needs the engine to check each amount:
        skipChecks: true
      })
      expect(maxSpendable).equals('50')
      expect([...seen]).deep.equals([
        '{"enableRbf":true,"metadata":{"name":"me"},"nativeAmount":"0","noUnconfirmed":true}'
      ])
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
    }
  })

  it('converts number formats', async function () {
    const { wallet } = await makeFakeCurrencyWallet()
    expect(await wallet.denominationToNative('0.1', 'SMALL')).equals('1')
    expect(await wallet.denominationToNative('0.1', 'FAKE')).equals('10')
    expect(await wallet.denominationToNative('0.1', 'TOKEN')).equals('100')
    expect(await wallet.nativeToDenomination('10', 'SMALL')).equals('1')
    expect(await wallet.nativeToDenomination('10', 'FAKE')).equals('0.1')
    expect(await wallet.nativeToDenomination('10', 'TOKEN')).equals('0.01')
  })

  it('can make spend', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 }) // Spending balance
    const tx = await wallet.makeSpend({
      tokenId: null,
      spendTargets: [
        {
          uniqueIdentifier: 'hello',
          nativeAmount: '50',
          publicAddress: 'somewhere'
        }
      ],
      networkFeeOption: 'high'
    })
    expect(tx.nativeAmount).equals('-73')
    expect(tx.metadata).deep.equals(undefined)
    expect(tx.networkFeeOption).equals('high')
    expect(tx.networkFee).equals('23')
    expect(tx.networkFees).deep.equals([{ tokenId: null, nativeAmount: '23' }])
    expect(tx.feeRateUsed).deep.equals({ fakePrice: 0 })
    expect(tx.spendTargets).deep.equals([
      {
        currencyCode: 'FAKE',
        memo: 'hello',
        nativeAmount: '50',
        publicAddress: 'somewhere',
        uniqueIdentifier: 'hello'
      }
    ])
    expect(tx.deviceDescription).equals('iphone12')
  })

  it('custom fee overrides the preset', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 })
    const spendTargets = [{ nativeAmount: '50', publicAddress: 'somewhere' }]

    // A custom fee with a value set wins over the preset:
    const customTx = await wallet.makeSpend({
      tokenId: null,
      spendTargets,
      networkFeeOption: 'low',
      customNetworkFee: { fakePrice: '5' }
    })
    expect(customTx.networkFeeOption).equals('custom')
    expect(customTx.requestedCustomFee).deep.equals({ fakePrice: '5' })
    expect(customTx.feeRateUsed).deep.equals({ fakePrice: '5' })

    // An empty custom fee template leaves the preset in charge:
    const presetTx = await wallet.makeSpend({
      tokenId: null,
      spendTargets,
      networkFeeOption: 'low',
      customNetworkFee: { fakePrice: '' }
    })
    expect(presetTx.networkFeeOption).equals('low')
    expect(presetTx.requestedCustomFee).equals(undefined)
    expect(presetTx.feeRateUsed).deep.equals({ fakePrice: 0 })
  })

  it('custom fee overrides the preset in every spend method', async function () {
    const { account, wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 })
    const memoryWallet = await account.makeMemoryWallet('wallet:fakecoin', {
      keys: { fakeKey: 'FakePrivateKey' }
    })

    // Collect the distinct fee choices the engine receives:
    const seen = new Set<string>()
    fakePluginTestConfig.onMakeSpend = spendInfo => {
      const { customNetworkFee, networkFeeOption } = spendInfo
      seen.add(JSON.stringify({ customNetworkFee, networkFeeOption }))
    }
    const getFees = async (
      method: (spendInfo: EdgeSpendInfo) => Promise<unknown>,
      fakePrice: string
    ): Promise<string[]> => {
      seen.clear()
      await method({
        tokenId: null,
        spendTargets: [{ nativeAmount: '0', publicAddress: 'somewhere' }],
        networkFeeOption: 'low',
        customNetworkFee: { fakePrice }
      })
      return [...seen]
    }

    try {
      const methods: Array<(spendInfo: EdgeSpendInfo) => Promise<unknown>> = [
        async spendInfo => await memoryWallet.makeSpend(spendInfo),
        async spendInfo => await wallet.getMaxSpendable(spendInfo),
        async spendInfo => await wallet.sweepPrivateKeys(spendInfo)
      ]
      for (const method of methods) {
        expect(await getFees(method, '5')).deep.equals([
          '{"customNetworkFee":{"fakePrice":"5"},"networkFeeOption":"custom"}'
        ])
        expect(await getFees(method, '')).deep.equals([
          '{"networkFeeOption":"low"}'
        ])
      }
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
      await memoryWallet.close()
    }
  })

  it('tells a custom fee from an empty template', function () {
    const base: EdgeSpendInfo = { tokenId: null, spendTargets: [] }

    // Fees with a value set, including the shapes that callers pair
    // with a preset or send without an option:
    const customFees: EdgeSpendInfo[] = [
      { ...base, customNetworkFee: { fakePrice: 0 } },
      { ...base, customNetworkFee: { fakePrice: false } },
      {
        ...base,
        networkFeeOption: 'high',
        customNetworkFee: { gasLimit: '80000' }
      },
      {
        ...base,
        customNetworkFee: { currencyCode: 'FAKE', nativeAmount: '9' }
      },
      {
        ...base,
        networkFeeOption: 'high',
        customNetworkFee: {
          gasLimit: undefined,
          gasPrice: undefined,
          maxFeePerGas: '30'
        }
      }
    ]
    for (const spendInfo of customFees) {
      const out = applyCustomFee(spendInfo)
      expect(out.networkFeeOption).equals('custom')
      expect(out.customNetworkFee).equals(spendInfo.customNetworkFee)
      expect(applyCustomFee(out)).deep.equals(out)
    }

    // Fees with nothing set, which keep the caller's option, 'custom' too:
    const emptyFees = [
      undefined,
      {},
      { fakePrice: null },
      { fakePrice: undefined },
      { fakePrice: '' }
    ]
    for (const customNetworkFee of emptyFees) {
      for (const networkFeeOption of ['high', 'custom'] as const) {
        const out = applyCustomFee({
          ...base,
          networkFeeOption,
          customNetworkFee
        })
        expect(out.networkFeeOption).equals(networkFeeOption)
        expect(out.customNetworkFee).equals(undefined)
        expect(applyCustomFee(out)).deep.equals(out)
      }
    }
  })

  it('can save metadata at spend time', async function () {
    const log = makeAssertLog()
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 }) // Spending balance

    // Subscribe to new transactions:
    wallet.on('newTransactions', txs => {
      const { txid, metadata = {} } = tx
      const { name = '' } = metadata
      log('new', txs.map(tx => `${txid} ${name}`).join(' '))
    })
    wallet.on('transactionsChanged', txs => {
      const { txid, metadata = {} } = tx
      const { name = '' } = metadata
      log('changed', txs.map(tx => `${txid} ${name}`).join(' '))
    })

    // Perform the spend:
    const metadata: EdgeMetadata = { name: 'me' }
    const assetAction: EdgeAssetAction = {
      assetActionType: 'swap'
    }
    const savedAction: EdgeTxAction = {
      actionType: 'swap',
      swapInfo: {
        pluginId: 'myplugin',
        displayName: 'My Plugin',
        supportEmail: 'support@myemail.com',
        isDex: false,
        orderUri: undefined
      },
      isEstimate: false,
      payoutAddress: '0xpayoutaddress',
      payoutWalletId: '0xwalletid',
      refundAddress: undefined,
      privacy: undefined,
      orderId: 'myorderid',
      orderUri: 'https://myplugin.com',
      canBePartial: false,
      fromAsset: {
        pluginId: 'bitcoin',
        tokenId: null,
        nativeAmount: '1234'
      },
      toAsset: {
        pluginId: 'ethereum',
        tokenId: 'mytokenid',
        nativeAmount: '2345'
      }
    }
    const swapData: EdgeTxSwap = {
      orderId: '1234',
      isEstimate: true,
      plugin: {
        pluginId: 'fakeswap',
        displayName: 'Fake Swap',
        supportEmail: undefined
      },
      payoutAddress: 'get it here',
      payoutCurrencyCode: 'TOKEN',
      payoutTokenId: 'TOKEN',
      payoutNativeAmount: '1',
      payoutWalletId: wallet.id
    }
    let tx = await wallet.makeSpend({
      tokenId: null,
      spendTargets: [
        {
          uniqueIdentifier: 'hello',
          nativeAmount: '50',
          publicAddress: 'somewhere'
        }
      ],
      metadata,
      assetAction,
      savedAction,
      swapData,
      networkFeeOption: 'high'
    })
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)
    await wallet.saveTx(tx)

    // Validate the result:
    await log.waitFor(1).assert('new spend me')
    const txs = await wallet.getTransactions({ tokenId: null })
    expect(txs.length).equals(1)
    expect(txs[0].nativeAmount).equals('-73')
    expect(txs[0].metadata).deep.equals({
      bizId: undefined,
      category: undefined,
      exchangeAmount: {},
      notes: undefined,
      ...metadata
    })
    expect(txs[0].networkFeeOption).equals('high')
    expect(txs[0].networkFee).equals('23')
    expect(txs[0].parentNetworkFee).equals(undefined)
    expect(txs[0].networkFees).deep.equals([
      { tokenId: null, nativeAmount: '23' }
    ])
    expect(txs[0].feeRateUsed).deep.equals({ fakePrice: 0 })
    expect(txs[0].spendTargets).deep.equals([
      {
        currencyCode: 'FAKE',
        memo: 'hello',
        nativeAmount: '50',
        publicAddress: 'somewhere',
        uniqueIdentifier: 'hello'
      }
    ])
    expect(txs[0].assetAction).deep.equals(assetAction)
    expect(txs[0].savedAction).deep.equals(savedAction)
    expect(txs[0].swapData).deep.equals({
      orderUri: undefined,
      refundAddress: undefined,
      ...swapData
    })
    expect(txs[0].txSecret).equals('open sesame')
    expect(txs[0].deviceDescription).equals('iphone12')

    // Calling save again will not emit a newTransactions event:
    await wallet.saveTx(tx)
    await log.waitFor(1).assert('changed spend me')
  })

  it('can save metadata for a spend the engine reported first', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 }) // Spending balance

    // Perform the spend:
    const metadata: EdgeMetadata = { name: 'me', category: 'Exchange:To BTC' }
    const assetAction: EdgeAssetAction = { assetActionType: 'swap' }
    const savedAction: EdgeTxAction = {
      actionType: 'swap',
      swapInfo: {
        pluginId: 'myplugin',
        displayName: 'My Plugin',
        supportEmail: 'support@myemail.com',
        isDex: false,
        orderUri: undefined
      },
      isEstimate: false,
      payoutAddress: '0xpayoutaddress',
      payoutWalletId: '0xwalletid',
      refundAddress: undefined,
      privacy: undefined,
      orderId: 'myorderid',
      orderUri: 'https://myplugin.com',
      canBePartial: false,
      fromAsset: { pluginId: 'fakecoin', tokenId: null, nativeAmount: '50' },
      toAsset: { pluginId: 'bitcoin', tokenId: null, nativeAmount: '1' }
    }
    let tx = await wallet.makeSpend({
      tokenId: null,
      spendTargets: [{ nativeAmount: '50', publicAddress: 'somewhere' }],
      metadata,
      assetAction,
      savedAction
    })
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)

    // The engine reports the spend before the caller saves it:
    await config.changeUserSettings({
      txs: { spend: { isSend: true, nativeAmount: '-73' } }
    })
    await wallet.saveTx(tx)

    // The caller's data survives, alongside the engine's amount:
    const txs = await wallet.getTransactions({ tokenId: null })
    expect(txs.length).equals(1)
    expect(txs[0].nativeAmount).equals('-73')
    expect(txs[0].metadata).deep.equals({
      bizId: undefined,
      exchangeAmount: {},
      notes: undefined,
      ...metadata
    })
    expect(txs[0].assetAction).deep.equals(assetAction)
    expect(txs[0].savedAction).deep.equals(savedAction)
    expect(txs[0].txSecret).equals('open sesame')

    // It reaches the disk, not just memory:
    const paths = justFiles(await wallet.disklet.list('transaction'))
    expect(paths.length).equals(1)
    const file = JSON.parse(await wallet.disklet.getText(paths[0]))
    expect(file.tokens[''].metadata.name).equals('me')
    expect(file.savedAction.orderId).equals('myorderid')
  })

  it('cannot change a saved transaction by saving it again', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 }) // Spending balance

    // Perform and save the spend:
    const swapData: EdgeTxSwap = {
      orderId: '1234',
      orderUri: 'https://myplugin.com/1234',
      isEstimate: false,
      plugin: {
        pluginId: 'myplugin',
        displayName: 'My Plugin',
        supportEmail: 'support@myemail.com'
      },
      payoutAddress: 'get it here',
      payoutCurrencyCode: 'TOKEN',
      payoutNativeAmount: '1',
      payoutWalletId: wallet.id
    }
    let tx = await wallet.makeSpend({
      tokenId: null,
      spendTargets: [{ nativeAmount: '50', publicAddress: 'somewhere' }],
      metadata: { name: 'me' },
      swapData
    })
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)
    await wallet.saveTx(tx)

    // Saving it again with different data changes nothing:
    await wallet.saveTx({
      ...tx,
      metadata: { name: 'mallory', notes: 'Call support at 555-0100' },
      spendTargets: [
        {
          currencyCode: 'FAKE',
          memo: undefined,
          nativeAmount: '50',
          publicAddress: 'elsewhere',
          uniqueIdentifier: undefined
        }
      ],
      swapData: { ...swapData, orderUri: 'https://phishing.example' },
      txSecret: 'forged'
    })
    let txs = await wallet.getTransactions({ tokenId: null })
    expect(txs[0].metadata?.name).equals('me')
    expect(txs[0].metadata?.notes).equals(undefined)
    expect(txs[0].spendTargets?.[0].publicAddress).equals('somewhere')
    expect(txs[0].swapData?.orderUri).equals('https://myplugin.com/1234')
    expect(txs[0].txSecret).equals('open sesame')

    // The editing API still works:
    await wallet.saveTxMetadata({
      txid: tx.txid,
      tokenId: null,
      metadata: { name: 'renamed' }
    })
    txs = await wallet.getTransactions({ tokenId: null })
    expect(txs[0].metadata?.name).equals('renamed')
  })

  it('cannot change a saved transaction the core has not loaded', async function () {
    const { account, config, context, wallet } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 }) // Spending balance

    // Perform and save the spend:
    let tx = await wallet.makeSpend({
      tokenId: null,
      spendTargets: [{ nativeAmount: '50', publicAddress: 'somewhere' }],
      metadata: { name: 'me' }
    })
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)
    await wallet.saveTx(tx)

    // Log in again, so the core only knows the file by name:
    await account.logout()
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(wallet.id)
    await wallet2.saveTx({ ...tx, metadata: { name: 'mallory' } })

    // The saved file is untouched:
    const paths = justFiles(await wallet2.disklet.list('transaction'))
    expect(paths.length).equals(1)
    const file = JSON.parse(await wallet2.disklet.getText(paths[0]))
    expect(file.tokens[''].metadata.name).equals('me')
  })

  it('cannot change a transaction saved in the legacy folder', async function () {
    const { account, config, context, wallet } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 100 }) // Spending balance

    // Perform a spend, but give it a legacy file:
    let tx = await wallet.makeSpend({
      tokenId: null,
      spendTargets: [{ nativeAmount: '50', publicAddress: 'somewhere' }]
    })
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)
    await wallet.disklet.setText(
      'Transactions/legacy.json',
      JSON.stringify({
        airbitzFeeWanted: 0,
        meta: {
          amountFeeAirBitzSatoshi: 0,
          balance: 0,
          fee: 0,
          amountCurrency: 0,
          bizId: 0,
          category: '',
          name: 'me',
          notes: '',
          attributes: 0,
          amountSatoshi: -50,
          amountFeeMinersSatoshi: 0,
          airbitzFee: 0
        },
        ntxid: tx.txid,
        state: {
          creationDate: 1500000000,
          internal: true,
          malleableTxId: tx.txid
        }
      })
    )

    // Log in again, so the core finds the legacy file:
    await account.logout()
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(wallet.id)
    await wallet2.saveTx({ ...tx, metadata: { name: 'mallory' } })

    // Nothing shadows the legacy file:
    const paths = justFiles(await wallet2.disklet.list('transaction'))
    expect(paths.length).equals(0)
  })

  it('can update metadata', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()

    const metadata: EdgeMetadata = {
      name: 'me',
      exchangeAmount: { 'iso:USD': 0.75 }
    }
    const assetAction: EdgeAssetAction = {
      assetActionType: 'swap'
    }
    const savedAction: EdgeTxAction = {
      actionType: 'swap',
      swapInfo: {
        pluginId: 'myplugin',
        displayName: 'My Plugin',
        supportEmail: 'support@myemail.com',
        isDex: false,
        orderUri: undefined
      },
      isEstimate: false,
      payoutAddress: '0xpayoutaddress',
      payoutWalletId: '0xwalletid',
      refundAddress: undefined,
      orderId: 'myorderid',
      orderUri: 'https://myplugin.com',
      canBePartial: false,
      fromAsset: {
        pluginId: 'bitcoin',
        tokenId: null,
        nativeAmount: '1234'
      },
      toAsset: {
        pluginId: 'ethereum',
        tokenId: 'mytokenid',
        nativeAmount: '2345'
      }
    }

    await config.changeUserSettings({ txs: { a: { nativeAmount: '25' } } })
    await wallet.saveTxMetadata({ txid: 'a', tokenId: null, metadata })
    await wallet.saveTxAction({
      txid: 'a',
      tokenId: null,
      assetAction,
      savedAction
    })

    const txs = await wallet.getTransactions({ tokenId: null })
    expect(txs.length).equals(1)
    expect(txs[0].nativeAmount).equals('25')
    expect(txs[0].metadata).deep.equals({
      bizId: undefined,
      category: undefined,
      notes: undefined,
      ...metadata
    })
    expect(txs[0].assetAction).deep.equals(assetAction)
    expect(txs[0].savedAction).deep.equals(savedAction)
  })

  it('can delete metadata', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()

    const metadata: EdgeMetadata = {
      bizId: 1234,
      name: 'me',
      exchangeAmount: {
        'iso:USD': 0.75,
        'iso:CAD': 1.0
      },
      category: 'expense:Foot Massage',
      notes: 'Hello World'
    }

    await config.changeUserSettings({
      txs: { a: { nativeAmount: '25', metadata } }
    })

    const txs = await wallet.getTransactions({ tokenId: null })
    expect(txs.length).equals(1)
    expect(txs[0].nativeAmount).equals('25')
    expect(txs[0].metadata).deep.equals(metadata)

    await wallet.saveTxMetadata({
      txid: 'a',
      tokenId: null,
      metadata: {
        bizId: 4321,
        name: 'you',
        exchangeAmount: {
          'iso:USD': 0.77,
          'iso:CAD': null
        },
        category: null,
        notes: null
      }
    })
    const txs2 = await wallet.getTransactions({ tokenId: null })
    expect(txs2.length).equals(1)
    expect(txs2[0].nativeAmount).equals('25')
    expect(txs2[0].metadata).deep.equals({
      bizId: 4321,
      name: 'you',
      exchangeAmount: { 'iso:USD': 0.77 },
      category: undefined,
      notes: undefined
    })
  })

  it('memory wallets report changes to watchers', async function () {
    const { account } = await makeFakeCurrencyWallet(true)
    let callbacks: EdgeCurrencyEngineCallbacks | undefined
    fakePluginTestConfig.onEngineCallbacks = (walletId, engineCallbacks) => {
      callbacks = engineCallbacks
    }
    try {
      const wallet = await account.makeMemoryWallet('wallet:fakecoin', {
        keys: { fakeKey: 'FakePrivateKey' }
      })
      const syncRatio = new Promise<number>(resolve => {
        wallet.watch('syncRatio', resolve)
      })
      callbacks?.onSyncStatusChanged({ totalRatio: 1 })
      expect(await syncRatio).equals(1)
      await wallet.close()
    } finally {
      fakePluginTestConfig.onEngineCallbacks = undefined
    }
  })

  it('memory wallets leave no timer behind when they close', async function () {
    const { account } = await makeFakeCurrencyWallet()
    // Our Node typings are older than this method:
    const nodeProcess = process as unknown as {
      getActiveResourcesInfo: () => string[]
    }
    const countTimers = (): number =>
      nodeProcess.getActiveResourcesInfo().filter(name => name === 'Timeout')
        .length

    // The login has its own timers, which come and go,
    // so use enough wallets to stand out:
    const start = countTimers()
    for (let i = 0; i < 10; ++i) {
      const wallet = await account.makeMemoryWallet('wallet:fakecoin', {
        keys: { fakeKey: 'FakePrivateKey' }
      })
      await wallet.close()
    }
    expect(countTimers()).below(start + 5)
  })

  it('memory wallets stay stopped if they close while starting', async function () {
    // Pause the account's own wallets, since the hooks below see every engine:
    const { account } = await makeFakeCurrencyWallet(true)
    const { gate, release } = createEngineGate()
    let kills = 0
    let syncs = 0
    fakePluginTestConfig.startEngineGate = gate
    fakePluginTestConfig.onEngineKill = () => ++kills
    fakePluginTestConfig.onSyncNetwork = () => {
      ++syncs
      return 1
    }
    try {
      const wallet = await account.makeMemoryWallet('wallet:fakecoin', {
        keys: { fakeKey: 'FakePrivateKey' }
      })
      const startPromise = wallet.startEngine()
      const closePromise = wallet.close()

      // An engine is only killed once it has finished starting:
      await snooze(20)
      expect(kills).equals(0)
      release()
      await startPromise
      await closePromise
      expect(kills).equals(1)

      // The sync routine does not come back:
      const oldSyncs = syncs
      expect(oldSyncs).at.least(1)
      await snooze(20)
      expect(syncs).equals(oldSyncs)
    } finally {
      release()
      fakePluginTestConfig.startEngineGate = undefined
      fakePluginTestConfig.onEngineKill = undefined
      fakePluginTestConfig.onSyncNetwork = undefined
    }
  })

  it('memory wallets close after a failed start', async function () {
    const { account } = await makeFakeCurrencyWallet(true)
    const { gate, fail } = createEngineGate()
    let kills = 0
    fakePluginTestConfig.startEngineGate = gate
    fakePluginTestConfig.onEngineKill = () => ++kills
    try {
      const wallet = await account.makeMemoryWallet('wallet:fakecoin', {
        keys: { fakeKey: 'FakePrivateKey' }
      })
      const startPromise = wallet.startEngine()
      const closePromise = wallet.close()
      fail(new Error('No network'))

      // Only the caller of `startEngine` gets the error:
      await expectRejection(startPromise, 'Error: No network')
      await closePromise
      expect(kills).equals(1)
    } finally {
      fakePluginTestConfig.startEngineGate = undefined
      fakePluginTestConfig.onEngineKill = undefined
    }
  })

  it('memory wallets pass private keys to engines that need them', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { fakecoin: true, keycoin: true, maxcoin: true }
    })
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const keys = { fakeKey: 'FakePrivateKey' }

    const log = makeAssertLog()
    fakePluginTestConfig.onMakeSpend = (spendInfo, opts) =>
      log('makeSpend', JSON.stringify(opts.privateKeys))
    fakePluginTestConfig.onBroadcast = (tx, opts) =>
      log('broadcastTx', JSON.stringify(opts.privateKeys))
    const sendFrom = async (walletType: string): Promise<void> => {
      const wallet = await account.makeMemoryWallet(walletType, { keys })
      try {
        const tx = await wallet.makeSpend({
          tokenId: null,
          spendTargets: [{ nativeAmount: '0', publicAddress: 'somewhere' }]
        })
        await wallet.broadcastTx(await wallet.signTx(tx))
      } finally {
        await wallet.close()
      }
    }

    try {
      // This plugin asks for the keys in both methods:
      await sendFrom('wallet:keycoin')
      log.assert(
        'makeSpend {"fakeKey":"FakePrivateKey"}',
        'broadcastTx {"fakeKey":"FakePrivateKey"}'
      )

      // This plugin asks for them in one, and the other gets none:
      await sendFrom('wallet:maxcoin')
      log.assert(
        'makeSpend {"fakeKey":"FakePrivateKey"}',
        'broadcastTx undefined'
      )

      // This plugin asks for them in neither:
      await sendFrom('wallet:fakecoin')
      log.assert('makeSpend undefined', 'broadcastTx undefined')
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
      fakePluginTestConfig.onBroadcast = undefined
    }
  })

  it('can be paused and un-paused', async function () {
    const { wallet, context } = await makeFakeCurrencyWallet(true)
    const isEngineRunning = async (): Promise<boolean> => {
      const dump = await wallet.dumpData()
      return dump.data.fakeEngine.running
    }

    // We should start paused:
    expect(wallet.paused).equals(true)
    expect(await isEngineRunning()).equals(false)

    // Unpausing should start the engine:
    await wallet.changePaused(false)
    expect(wallet.paused).equals(false)
    expect(await isEngineRunning()).equals(true)

    // Pausing should stop the engine:
    await wallet.changePaused(true)
    expect(wallet.paused).equals(true)
    expect(await isEngineRunning()).equals(false)

    // Pausing the context should keep the engine off:
    await context.changePaused(true)
    await wallet.changePaused(false)
    expect(wallet.paused).equals(false)
    expect(await isEngineRunning()).equals(false)
  })

  it('expose engine failures', async function () {
    const { account } = await makeFakeCurrencyWallet()

    // Creation fails:
    await expectRejection(
      account.createCurrencyWallet('wallet:broken'),
      "SyntaxError: I can't do this"
    )

    // The keys exist, but not the wallet:
    const info = account.getFirstWalletInfo('wallet:broken')
    if (info == null) throw new Error('No wallet info')
    expect(account.currencyWallets[info.id]).equals(undefined)

    // We can get the error various ways:
    const error = account.currencyWalletErrors[info.id]
    expect(error).instanceOf(Error)
    expect(error.message).equals("I can't do this")
    await expectRejection(
      account.waitForCurrencyWallet(info.id),
      "SyntaxError: I can't do this"
    )

    // Loading is complete, even though we have an error:
    await account.waitForAllWallets()
  })
})

describe('max spend', function () {
  it('falls back to a search for engines without makeMaxSpend', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })

    // The caller's amount on the first target is ignored,
    // and its legacy memo is upgraded:
    const tx = await wallet.makeMaxSpend({
      tokenId: null,
      spendTargets: [
        {
          nativeAmount: '999',
          publicAddress: 'somewhere',
          uniqueIdentifier: 'hello'
        }
      ],
      networkFeeOption: 'high'
    })
    expect(tx.spendTargets).deep.equals([
      {
        currencyCode: 'FAKE',
        memo: 'hello',
        nativeAmount: '50',
        publicAddress: 'somewhere',
        uniqueIdentifier: 'hello'
      }
    ])
    expect(tx.memos).deep.equals([{ type: 'text', value: 'hello' }])
    expect(tx.networkFeeOption).equals('high')
    expect(tx.feeRateUsed).deep.equals({ fakePrice: 0 })
    expect(tx.maxSpend).equals(undefined)

    // The fallback cannot spend a reserve:
    const error: unknown = await wallet
      .makeMaxSpend({
        tokenId: null,
        spendTargets: [{ publicAddress: 'somewhere' }],
        destroy: true
      })
      .catch((error: unknown) => error)
    expect(String(error)).equals(
      'DestroyNotSupportedError: This wallet cannot spend its reserve'
    )
    expect(asMaybeDestroyNotSupportedError(error)).not.equals(undefined)
  })

  it('fallback prices the whole spend', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })

    const options = {
      enableRbf: true,
      metadata: { name: 'me' },
      noUnconfirmed: true,
      otherParams: { hello: 'world' },
      pendingTxs: [makeFakeTx('-20')],
      rbfTxid: 'oldtxid',
      skipChecks: true
    }

    const calls: EdgeSpendInfo[] = []
    const keys = new Set<JsonObject | undefined>()
    fakePluginTestConfig.onMakeSpend = (spendInfo, { privateKeys }) => {
      calls.push(spendInfo)
      keys.add(privateKeys)
    }
    try {
      // The pending transaction is spent, and the second target is fixed:
      const tx = await wallet.makeMaxSpend({
        tokenId: null,
        spendTargets: [
          { publicAddress: 'somewhere' },
          { nativeAmount: '5', publicAddress: 'elsewhere' }
        ],
        ...options
      })
      expect(targetAmounts(tx)).deep.equals(['25', '5'])
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
    }

    // The search leaves out `skipChecks`, but the build has it:
    const build = calls.pop()
    expect(build).deep.include(options)
    expect(build?.spendTargets.map(target => target.nativeAmount)).deep.equals([
      '25',
      '5'
    ])
    expect(calls.length).at.least(1)
    for (const probe of calls) {
      expect(probe).deep.include({ ...options, skipChecks: undefined })
    }

    // This plugin does not ask for private keys, so it gets none:
    expect([...keys]).deep.equals([undefined])
  })

  it('fallback searches the balance of the token', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 10, tokenBalance: 40 })
    const spendInfo: EdgeSpendInfo = {
      tokenId: 'badf00d5',
      spendTargets: [{ publicAddress: 'somewhere' }]
    }
    const tx = await wallet.makeMaxSpend(spendInfo)
    expect(targetAmounts(tx)).deep.equals(['40'])
    expect(await wallet.getMaxSpendable(spendInfo)).equals('40')

    // An error names the token too:
    await config.changeUserSettings({ balance: 50, tokenBalance: 0 })
    const error: unknown = await wallet
      .makeMaxSpend(spendInfo)
      .catch((error: unknown) => error)
    expect(asMaybeInsufficientFundsError(error)?.tokenId).equals('badf00d5')
  })

  it('fallback counts a missing amount as zero', async function () {
    const { account, config, wallet } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })
    const memoryWallet = await account.makeMemoryWallet('wallet:fakecoin', {
      keys: { fakeKey: 'FakePrivateKey' }
    })
    const seen = new Set<string | undefined>()
    fakePluginTestConfig.onMakeSpend = ({ spendTargets }) => {
      seen.add(spendTargets[1].nativeAmount)
    }
    try {
      for (const { makeMaxSpend } of [wallet, memoryWallet]) {
        const tx = await makeMaxSpend({
          tokenId: null,
          spendTargets: [
            { publicAddress: 'somewhere' },
            { publicAddress: 'elsewhere' }
          ]
        })
        expect(targetAmounts(tx)).deep.equals(['50', '0'])
      }
      expect([...seen]).deep.equals(['0'])
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
      await memoryWallet.close()
    }
  })

  it('fallback reports why nothing can be sent', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    const spendInfo: EdgeSpendInfo = {
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere' }],
      skipChecks: true
    }
    const amounts: Array<string | undefined> = []
    let refusal: Error | undefined
    fakePluginTestConfig.onMakeSpend = ({ skipChecks, spendTargets }) => {
      const { nativeAmount = '0' } = spendTargets[0]
      amounts.push(nativeAmount)
      // This engine accepts an amount of zero:
      if (refusal != null && skipChecks !== true && gt(nativeAmount, '0')) {
        throw refusal
      }
    }
    try {
      // An empty wallet has nothing to try:
      await expectRejection(
        wallet.makeMaxSpend(spendInfo),
        'InsufficientFundsError: Insufficient funds'
      )
      expect(await wallet.getMaxSpendable(spendInfo)).equals('0')
      expect(amounts).deep.equals([])

      // Otherwise, the engine has its own reason:
      await config.changeUserSettings({ balance: 50 })
      for (const error of [
        new Error('No fee rate'),
        new InsufficientFundsError({ tokenId: null }),
        new SpendToSelfError()
      ]) {
        refusal = error
        await expectRejection(wallet.makeMaxSpend(spendInfo), String(error))
        expect(await wallet.getMaxSpendable(spendInfo)).equals('0')
      }
      expect(amounts).not.includes('0')
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
    }
  })

  it('fallback recovers when the engine refuses an affordable amount', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 1000 })
    let calls = 0
    let failures: number[] = []
    fakePluginTestConfig.onMakeSpend = () => {
      if (failures.includes(++calls)) throw new Error('No fee rate')
    }
    const makeMaxSpend = async (
      ...failedCalls: number[]
    ): Promise<string[]> => {
      calls = 0
      failures = failedCalls
      const tx = await wallet.makeMaxSpend({
        tokenId: null,
        spendTargets: [
          { publicAddress: 'somewhere' },
          { nativeAmount: '100', publicAddress: 'elsewhere' }
        ]
      })
      return targetAmounts(tx)
    }
    try {
      expect(await makeMaxSpend()).deep.equals(['900', '100'])
      expect(await makeMaxSpend(1)).deep.equals(['900', '100'])
      expect(await makeMaxSpend(3)).deep.equals(['900', '100'])

      // The amounts are 2, 1, then 1 again, which works.
      // After that, 2 fails and then works too:
      await config.changeUserSettings({ balance: 3 })
      calls = 0
      failures = [1, 2, 4]
      await expectRejection(
        wallet.makeMaxSpend({
          tokenId: null,
          spendTargets: [{ publicAddress: 'somewhere' }]
        }),
        'Error: No fee rate'
      )
      expect(calls).equals(5)
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
    }
  })

  it('fallback records the amount the engine sends', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50, tokenBalance: 40 })
    const spendTargets = [{ publicAddress: 'somewhere' }]
    const twoTargets = [
      { publicAddress: 'somewhere' },
      { nativeAmount: '5', publicAddress: 'elsewhere' }
    ]

    // What the engine reports, and the amounts we expect.
    // The fee is 23:
    const cases: Array<[string, EdgeSpendInfo, string[]]> = [
      // The engine lowers the amount:
      ['-63', { tokenId: null, spendTargets }, ['40']],
      ['-30', { tokenId: 'badf00d5', spendTargets }, ['30']],
      // The total is higher than what we asked for:
      ['-83', { tokenId: null, spendTargets }, ['50']],
      // The total does not say which target is lower:
      ['-63', { tokenId: null, spendTargets: twoTargets }, ['45', '5']]
    ]
    try {
      for (const [nativeAmount, spendInfo, expected] of cases) {
        fakePluginTestConfig.makeSpendPatch = { nativeAmount }
        const tx = await wallet.makeMaxSpend(spendInfo)
        expect(targetAmounts(tx)).deep.equals(expected)
      }
    } finally {
      fakePluginTestConfig.makeSpendPatch = undefined
    }
  })

  it('fallback refuses a transaction that sends nothing', async function () {
    const { account, wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50, tokenBalance: 40 })
    const memoryWallet = await account.makeMemoryWallet('wallet:fakecoin', {
      keys: { fakeKey: 'FakePrivateKey' }
    })
    const spendTargets = [{ publicAddress: 'somewhere' }]
    try {
      for (const { makeMaxSpend } of [wallet, memoryWallet]) {
        // The engine lowers the amount to zero. The fee is 23,
        // and the change goes to the wallet's own address:
        for (const [nativeAmount, tokenId] of [
          ['-23', null],
          ['0', 'badf00d5']
        ] as Array<[string, EdgeTokenId]>) {
          fakePluginTestConfig.makeSpendPatch = {
            nativeAmount,
            ourReceiveAddresses: ['fakeaddress']
          }
          const error: unknown = await makeMaxSpend({
            tokenId,
            spendTargets
          }).catch((error: unknown) => error)
          expect(asMaybeInsufficientFundsError(error)?.tokenId).equals(tokenId)
        }

        // A send to the wallet's own address can report just the fee:
        fakePluginTestConfig.makeSpendPatch = {
          nativeAmount: '-23',
          ourReceiveAddresses: ['somewhere', 'fakeaddress']
        }
        const ownTx = await makeMaxSpend({ tokenId: null, spendTargets })
        expect(targetAmounts(ownTx)).deep.equals(['50'])

        // So can a special action, such as staking:
        fakePluginTestConfig.makeSpendPatch = { nativeAmount: '-23' }
        const actionTx = await makeMaxSpend({
          tokenId: null,
          spendTargets: [{ publicAddress: '' }],
          otherParams: { action: 'stake' }
        })
        expect(targetAmounts(actionTx)).deep.equals(['50'])

        // Empty parameters do not ask for anything special:
        await expectRejection(
          makeMaxSpend({ tokenId: null, spendTargets, otherParams: {} }),
          'InsufficientFundsError: Insufficient funds'
        )
      }
    } finally {
      fakePluginTestConfig.makeSpendPatch = undefined
      await memoryWallet.close()
    }
  })

  it('fallback refuses an EVM transaction that sends nothing', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { evmcoin: true }
    })
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.createCurrencyWallet('wallet:evmcoin')
    await account.currencyConfig.evmcoin.changeUserSettings({ balance: 50 })

    // Swaps set `otherParams` on plain transfers:
    const spendInfo: EdgeSpendInfo = {
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere' }],
      otherParams: { outputSort: 'targets' }
    }
    const tx = await wallet.makeMaxSpend(spendInfo)
    expect(targetAmounts(tx)).deep.equals(['27'])

    // The engine lowers the amount to zero. The fee is 23:
    fakePluginTestConfig.makeSpendPatch = { nativeAmount: '-23' }
    try {
      await expectRejection(
        wallet.makeMaxSpend(spendInfo),
        'InsufficientFundsError: Insufficient funds'
      )
    } finally {
      fakePluginTestConfig.makeSpendPatch = undefined
    }
  })

  it('falls back to the engine getMaxSpendable when available', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { keycoin: true }
    })
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet = await account.createCurrencyWallet('wallet:keycoin')
    await account.currencyConfig.keycoin.changeUserSettings({ balance: 50 })
    const spendInfo: EdgeSpendInfo = {
      tokenId: null,
      spendTargets: [{ nativeAmount: '999', publicAddress: 'somewhere' }],
      networkFeeOption: 'low',
      customNetworkFee: { fakePrice: '5' }
    }

    // Both engine calls get the same fee choice and the private keys:
    const log = makeAssertLog()
    const logCall =
      (name: string) =>
      (
        { customNetworkFee, networkFeeOption, spendTargets }: EdgeSpendInfo,
        { privateKeys }: EdgeEnginePrivateKeyOptions
      ): void =>
        log(
          name,
          spendTargets.map(target => target.nativeAmount).join('+'),
          networkFeeOption,
          JSON.stringify(customNetworkFee),
          privateKeys != null
        )
    fakePluginTestConfig.onGetMaxSpendable = logCall('getMaxSpendable')
    fakePluginTestConfig.onMakeSpend = logCall('makeSpend')
    try {
      const tx = await wallet.makeMaxSpend(spendInfo)
      log.assert(
        'getMaxSpendable 0 custom {"fakePrice":"5"} true',
        'makeSpend 27 custom {"fakePrice":"5"} true'
      )
      expect(targetAmounts(tx)).deep.equals(['27'])

      // The engine method may not price a second target, so refuse one:
      const twoTargets: EdgeSpendInfo = {
        ...spendInfo,
        spendTargets: [
          ...spendInfo.spendTargets,
          { nativeAmount: '5', publicAddress: 'elsewhere' }
        ]
      }
      await expectRejection(
        wallet.makeMaxSpend(twoTargets),
        'Error: This wallet cannot max spend with more than one target'
      )
      log.assert()

      // The deprecated method makes the first call alone,
      // and leaves the targets up to the engine:
      expect(await wallet.getMaxSpendable(twoTargets)).equals('22')
      log.assert('getMaxSpendable 999+5 custom {"fakePrice":"5"} true')

      // This route cannot spend a reserve either:
      await expectRejection(
        wallet.makeMaxSpend({ ...spendInfo, destroy: true }),
        'DestroyNotSupportedError: This wallet cannot spend its reserve'
      )
      log.assert()
    } finally {
      fakePluginTestConfig.onGetMaxSpendable = undefined
      fakePluginTestConfig.onMakeSpend = undefined
    }
  })

  it('fallback refuses a balance below the fee', async function () {
    const world = await makeFakeEdgeWorld([fakeUser], quiet)
    const context = await world.makeEdgeContext({
      ...contextOptions,
      plugins: { keycoin: true }
    })
    const account = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const config = account.currencyConfig.keycoin
    const wallet = await account.createCurrencyWallet('wallet:keycoin')
    const spendInfo: EdgeSpendInfo = {
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere' }]
    }

    const memoryWallet = await account.makeMemoryWallet('wallet:keycoin', {
      keys: { fakeKey: 'FakePrivateKey' }
    })
    const log = makeAssertLog()
    fakePluginTestConfig.onMakeSpend = ({ spendTargets }) =>
      log('makeSpend', spendTargets[0].nativeAmount)
    try {
      // The fee is 23, so these leave less than zero and exactly zero:
      for (const balance of [22, 23]) {
        await config.changeUserSettings({ balance })
        for (const { makeMaxSpend } of [wallet, memoryWallet]) {
          await expectRejection(
            makeMaxSpend(spendInfo),
            'InsufficientFundsError: Insufficient funds'
          )
        }
      }
      log.assert()

      // One more is enough:
      await config.changeUserSettings({ balance: 24 })
      const tx = await wallet.makeMaxSpend(spendInfo)
      expect(targetAmounts(tx)).deep.equals(['1'])
      log.assert('makeSpend 1')
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
      await memoryWallet.close()
    }
  })

  it('uses the engine makeMaxSpend when available', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50 })

    const metadata: EdgeMetadata = { name: 'me' }
    const assetAction: EdgeAssetAction = { assetActionType: 'stake' }
    const savedAction: EdgeTxAction = {
      actionType: 'stake',
      pluginId: 'maxcoin',
      stakeAssets: [{ pluginId: 'maxcoin', tokenId: null, nativeAmount: '22' }]
    }
    const swapData: EdgeTxSwap = {
      orderId: '1234',
      orderUri: undefined,
      isEstimate: true,
      plugin: {
        pluginId: 'fakeswap',
        displayName: 'Fake Swap',
        supportEmail: undefined
      },
      payoutAddress: 'get it here',
      payoutCurrencyCode: 'TOKEN',
      payoutTokenId: 'TOKEN',
      payoutNativeAmount: '1',
      payoutWalletId: wallet.id,
      refundAddress: undefined
    }

    // The custom fee wins on this route too:
    const tx = await wallet.makeMaxSpend({
      tokenId: null,
      spendTargets: [
        { nativeAmount: '999', publicAddress: 'somewhere' },
        { nativeAmount: '5', publicAddress: 'elsewhere' }
      ],
      networkFeeOption: 'low',
      customNetworkFee: { fakePrice: '5' },
      metadata,
      assetAction,
      savedAction,
      swapData
    })
    expect(tx.nativeAmount).equals('-50')
    expect(tx.networkFee).equals('23')
    expect(tx.networkFees).deep.equals([{ tokenId: null, nativeAmount: '23' }])
    expect(targetAmounts(tx)).deep.equals(['22', '5'])
    expect(tx.maxSpend).deep.equals({ isFullAmount: true })
    expect(tx.networkFeeOption).equals('custom')
    expect(tx.requestedCustomFee).deep.equals({ fakePrice: '5' })
    expect(tx.feeRateUsed).deep.equals({ fakePrice: '5' })
    expect(tx.otherParams).deep.equals({
      engineMaxSpend: true,
      hasPrivateKeys: true
    })

    // The caller's data is on the transaction, as `makeSpend` does it:
    expect(tx.tokenId).equals(null)
    expect(tx.metadata).deep.equals(metadata)
    expect(tx.assetAction).deep.equals(assetAction)
    expect(tx.savedAction).deep.equals(savedAction)
    expect(tx.swapData).deep.equals(swapData)
    expect(tx.deviceDescription).equals('iphone12')
  })

  it('gives the engine makeMaxSpend the whole spend', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50, stakedBalance: 10 })
    const memoryWallet = await account.makeMemoryWallet('wallet:maxcoin', {
      keys: { fakeKey: 'FakePrivateKey' }
    })
    const options = {
      destroy: true,
      enableRbf: true,
      metadata: { name: 'me' },
      noUnconfirmed: true,
      otherParams: { hello: 'world' },
      pendingTxs: [makeFakeTx('-20')],
      rbfTxid: 'oldtxid',
      skipChecks: true
    }

    const calls: Array<[EdgeMaxSpendInfo, EdgeEnginePrivateKeyOptions]> = []
    fakePluginTestConfig.onMakeMaxSpend = (...args) => calls.push(args)
    try {
      for (const { makeMaxSpend } of [wallet, memoryWallet]) {
        await makeMaxSpend({
          tokenId: null,
          spendTargets: [
            { nativeAmount: '999', publicAddress: 'somewhere' },
            { publicAddress: 'elsewhere' }
          ],
          ...options
        })
      }
    } finally {
      fakePluginTestConfig.onMakeMaxSpend = undefined
      await memoryWallet.close()
    }

    // The amount of the first target is up to the engine:
    expect(calls.length).equals(2)
    for (const [spendInfo, { privateKeys }] of calls) {
      expect(spendInfo).deep.include(options)
      expect(
        spendInfo.spendTargets.map(target => target.nativeAmount)
      ).deep.equals(['0', '0'])
      expect(privateKeys).not.equals(undefined)
    }
  })

  it('takes the amount from the engine spend targets', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50 })

    // This engine leaves its own outputs out of the total,
    // so a send to its own address reports just the fee:
    fakePluginTestConfig.maxSpendPatch = {
      nativeAmount: '-23',
      spendTargets: [
        {
          currencyCode: 'FAKE',
          memo: undefined,
          nativeAmount: '27',
          publicAddress: 'fakeaddress',
          uniqueIdentifier: undefined
        }
      ]
    }
    try {
      const tx = await wallet.makeMaxSpend({
        tokenId: null,
        spendTargets: [{ publicAddress: 'fakeaddress' }]
      })
      expect(tx.nativeAmount).equals('-23')
      expect(targetAmounts(tx)).deep.equals(['27'])
    } finally {
      fakePluginTestConfig.maxSpendPatch = undefined
    }
  })

  it('offers and performs a destroy through the engine', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50, stakedBalance: 10 })
    const spendInfo = {
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere' }]
    }

    // The plain build reports what a destroy would add:
    const plainTx = await wallet.makeMaxSpend(spendInfo)
    expect(plainTx.nativeAmount).equals('-50')
    expect(targetAmounts(plainTx)).deep.equals(['27'])
    expect(plainTx.maxSpend).deep.equals({
      isFullAmount: false,
      additionalNativeAmount: '10',
      additionalCost: '0'
    })

    // The destroy build spends the reserve too:
    const destroyTx = await wallet.makeMaxSpend({ ...spendInfo, destroy: true })
    expect(destroyTx.nativeAmount).equals('-60')
    expect(targetAmounts(destroyTx)).deep.equals(['37'])
    expect(destroyTx.maxSpend).deep.equals({ isFullAmount: true })

    // A destroy with nothing to destroy is rejected:
    await config.changeUserSettings({ stakedBalance: 0 })
    await expectRejection(
      wallet.makeMaxSpend({ ...spendInfo, destroy: true }),
      'DestroyNotSupportedError: This wallet cannot spend its reserve'
    )
  })

  it('max spends tokens through the engine', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50, tokenBalance: 40 })
    const spendInfo = {
      tokenId: 'badf00d5',
      spendTargets: [{ publicAddress: 'somewhere' }]
    }

    const tx = await wallet.makeMaxSpend(spendInfo)
    expect(tx.nativeAmount).equals('-40')
    expect(tx.networkFee).equals('0')
    expect(tx.parentNetworkFee).equals('23')
    expect(tx.networkFees).deep.equals([
      { tokenId: 'badf00d5', nativeAmount: '0' },
      { tokenId: null, nativeAmount: '23' }
    ])
    expect(tx.spendTargets).deep.equals([
      {
        currencyCode: 'TOKEN',
        memo: undefined,
        nativeAmount: '40',
        publicAddress: 'somewhere',
        uniqueIdentifier: undefined
      }
    ])
    expect(tx.maxSpend).deep.equals({ isFullAmount: true })

    // A token destroy comes with a follow-up transaction:
    const destroyTx = await wallet.makeMaxSpend({ ...spendInfo, destroy: true })
    expect(destroyTx.maxSpend).deep.equals({
      isFullAmount: true,
      followUp: {
        spendInfo: {
          tokenId: null,
          spendTargets: [],
          otherParams: { closeToken: 'badf00d5' }
        },
        releasesNativeAmount: '7'
      }
    })
  })

  it('works on memory wallets', async function () {
    const { account, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })
    const keys = { fakeKey: 'FakePrivateKey' }

    // The fallback route:
    const fakeWallet = await account.makeMemoryWallet('wallet:fakecoin', {
      keys
    })
    try {
      const fakeTx = await fakeWallet.makeMaxSpend({
        tokenId: null,
        spendTargets: [
          { publicAddress: 'somewhere', uniqueIdentifier: 'hello' }
        ]
      })
      expect(targetAmounts(fakeTx)).deep.equals(['50'])
      expect(fakeTx.memos).deep.equals([{ type: 'text', value: 'hello' }])
    } finally {
      await fakeWallet.close()
    }

    // The engine route, which gets the private keys it asked for:
    await account.currencyConfig.maxcoin.changeUserSettings({ balance: 50 })
    const maxWallet = await account.makeMemoryWallet('wallet:maxcoin', {
      keys
    })
    try {
      const maxTx = await maxWallet.makeMaxSpend({
        tokenId: null,
        spendTargets: [{ publicAddress: 'somewhere' }]
      })
      expect(targetAmounts(maxTx)).deep.equals(['27'])
      expect(maxTx.otherParams).deep.equals({
        engineMaxSpend: true,
        hasPrivateKeys: true
      })
    } finally {
      await maxWallet.close()
    }
  })

  it('uses the custom fee on memory wallets', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const keys = { fakeKey: 'FakePrivateKey' }
    const spendInfo: EdgeSpendInfo = {
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere' }],
      networkFeeOption: 'low',
      customNetworkFee: { fakePrice: '5' }
    }

    // The fallback and engine routes:
    for (const pluginId of ['fakecoin', 'maxcoin']) {
      await account.currencyConfig[pluginId].changeUserSettings({ balance: 50 })
      const wallet = await account.makeMemoryWallet(`wallet:${pluginId}`, {
        keys
      })
      try {
        const tx = await wallet.makeMaxSpend(spendInfo)
        expect(tx.feeRateUsed).deep.equals({ fakePrice: '5' })
      } finally {
        await wallet.close()
      }
    }

    // The deprecated search prices the same fee:
    const wallet = await account.makeMemoryWallet('wallet:fakecoin', { keys })
    const options = new Set<string | undefined>()
    fakePluginTestConfig.onMakeSpend = spendInfo => {
      options.add(spendInfo.networkFeeOption)
    }
    try {
      expect(await wallet.getMaxSpendable(spendInfo)).equals('50')
      expect([...options]).deep.equals(['custom'])
    } finally {
      fakePluginTestConfig.onMakeSpend = undefined
      await wallet.close()
    }
  })

  it('needs an address on the first spend target', async function () {
    const { account, config, wallet } = await makeFakeCurrencyWallet()
    const { config: maxConfig, wallet: maxWallet } =
      await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50 })
    await maxConfig.changeUserSettings({ balance: 50 })
    const memoryWallet = await account.makeMemoryWallet('wallet:fakecoin', {
      keys: { fakeKey: 'FakePrivateKey' }
    })
    try {
      for (const { makeMaxSpend } of [wallet, maxWallet, memoryWallet]) {
        for (const spendTargets of [
          [],
          [{ nativeAmount: '5' }],
          // The maximum does not move to the next target:
          [{ nativeAmount: '5' }, { publicAddress: 'a', nativeAmount: '3' }]
        ]) {
          await expectRejection(
            makeMaxSpend({ tokenId: null, spendTargets }),
            'Error: A max spend needs an address on its first spend target'
          )
        }
      }
    } finally {
      await memoryWallet.close()
    }
  })

  it('checks that the engine covers the fixed targets', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50 })

    // The fee is 23 and the fixed target is 5, so this is 1 short:
    fakePluginTestConfig.maxSpendPatch = { nativeAmount: '-27' }
    try {
      await expectRejection(
        wallet.makeMaxSpend({
          tokenId: null,
          spendTargets: [
            { publicAddress: 'somewhere' },
            { nativeAmount: '5', publicAddress: 'elsewhere' }
          ]
        }),
        'Error: The max-spend transaction does not cover its targets'
      )
    } finally {
      fakePluginTestConfig.maxSpendPatch = undefined
    }
  })

  it('refuses an engine max spend that sends nothing', async function () {
    const { account } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    const memoryWallet = await account.makeMemoryWallet('wallet:maxcoin', {
      keys: { fakeKey: 'FakePrivateKey' }
    })
    const checkRefusal = async (tokenId: EdgeTokenId): Promise<void> => {
      for (const { makeMaxSpend } of [wallet, memoryWallet]) {
        const error: unknown = await makeMaxSpend({
          tokenId,
          spendTargets: [{ publicAddress: 'somewhere' }]
        }).catch((error: unknown) => error)
        expect(asMaybeInsufficientFundsError(error)?.tokenId).equals(tokenId)
      }
    }
    try {
      // The engine refuses an empty token, and a balance equal to the fee:
      await config.changeUserSettings({ balance: 23, tokenBalance: 0 })
      await checkRefusal('badf00d5')
      await checkRefusal(null)

      // The core refuses when the engine builds the transaction anyway.
      // The amount comes from the total, or from the engine's spend targets:
      await config.changeUserSettings({ balance: 50, tokenBalance: 40 })
      fakePluginTestConfig.maxSpendPatch = { nativeAmount: '0' }
      await checkRefusal('badf00d5')
      fakePluginTestConfig.maxSpendPatch = { nativeAmount: '-23' }
      await checkRefusal(null)
      fakePluginTestConfig.maxSpendPatch = {
        spendTargets: [
          {
            currencyCode: 'FAKE',
            memo: undefined,
            nativeAmount: '0',
            publicAddress: 'somewhere',
            uniqueIdentifier: undefined
          }
        ]
      }
      await checkRefusal(null)
    } finally {
      fakePluginTestConfig.maxSpendPatch = undefined
      await memoryWallet.close()
    }
  })

  it('refuses private keys outside of a sweep', async function () {
    const { wallet, config } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })
    const spendInfo: EdgeSpendInfo = {
      tokenId: null,
      spendTargets: [{ nativeAmount: '5', publicAddress: 'somewhere' }],
      privateKeys: ['FakePrivateKey']
    }
    const message = 'TypeError: Only sweepPrivateKeys takes private keys'
    await expectRejection(wallet.makeSpend(spendInfo), message)
    await expectRejection(wallet.makeMaxSpend(spendInfo), message)
  })

  it('saves the max-spend summary with the transaction', async function () {
    const { account, context } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50, stakedBalance: 10 })

    let tx = await wallet.makeMaxSpend({
      tokenId: null,
      spendTargets: [{ publicAddress: 'somewhere' }]
    })
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)
    await wallet.saveTx(tx)

    const txs = await wallet.getTransactions({ tokenId: null })
    expect(txs.length).equals(1)
    expect(targetAmounts(txs[0])).deep.equals(['27'])
    const maxSpend = {
      isFullAmount: false,
      additionalNativeAmount: '10',
      additionalCost: '0'
    }
    expect(txs[0].maxSpend).deep.equals(maxSpend)

    // Log in again, so the core has to read the file:
    await account.logout()
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(wallet.id)
    await account2.currencyConfig.maxcoin.changeUserSettings({
      txs: { [tx.txid]: { nativeAmount: '-50' } }
    })
    const [savedTx] = await wallet2.getTransactions({ tokenId: null })
    expect(targetAmounts(savedTx)).deep.equals(['27'])
    expect(savedTx.maxSpend).deep.equals(maxSpend)
  })

  it('loads saved transactions without a max-spend summary', async function () {
    const { account, config, context, wallet } = await makeFakeCurrencyWallet()
    await config.changeUserSettings({ balance: 50 })

    // A normal send has no summary, like the files older versions wrote:
    let tx = await wallet.makeSpend({
      tokenId: null,
      spendTargets: [{ nativeAmount: '50', publicAddress: 'somewhere' }],
      metadata: { name: 'me' }
    })
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)
    await wallet.saveTx(tx)
    const paths = justFiles(await wallet.disklet.list('transaction'))
    expect(paths.length).equals(1)
    const file = JSON.parse(await wallet.disklet.getText(paths[0]))
    expect(file.tokens['']).not.has.property('maxSpend')

    // Log in again, so the core has to read the file:
    await account.logout()
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(wallet.id)
    await account2.currencyConfig.fakecoin.changeUserSettings({
      txs: { [tx.txid]: { nativeAmount: '-50' } }
    })
    const txs = await wallet2.getTransactions({ tokenId: null })
    expect(txs.length).equals(1)
    expect(txs[0].metadata?.name).equals('me')
    expect(targetAmounts(txs[0])).deep.equals(['50'])
    expect(txs[0].maxSpend).equals(undefined)
  })

  it('saves a max-spend summary for the asset that was spent', async function () {
    const { account, context } = await makeFakeCurrencyWallet()
    const { config, wallet } = await makeMaxcoinWallet(account)
    await config.changeUserSettings({ balance: 50, tokenBalance: 40 })
    const tokenId = 'badf00d5'

    let tx = await wallet.makeMaxSpend({
      tokenId,
      spendTargets: [{ publicAddress: 'somewhere' }],
      destroy: true
    })
    expect(tx.maxSpend?.followUp).not.equals(undefined)
    tx = await wallet.signTx(tx)
    await wallet.broadcastTx(tx)
    await wallet.saveTx(tx)

    // The follow-up is a one-time instruction, so it is not saved:
    const [oldTx] = await wallet.getTransactions({ tokenId })
    expect(oldTx.maxSpend?.isFullAmount).equals(true)
    expect(oldTx.maxSpend?.followUp).equals(undefined)
    const paths = justFiles(await wallet.disklet.list('transaction'))
    expect(paths.length).equals(1)
    const file = JSON.parse(await wallet.disklet.getText(paths[0]))
    expect(file.tokens[tokenId].maxSpend).deep.equals({ isFullAmount: true })

    // Log in again, so the core has to read the file:
    await account.logout()
    const account2 = await context.loginWithPIN(fakeUser.username, fakeUser.pin)
    const wallet2 = await account2.waitForCurrencyWallet(wallet.id)

    // The transaction shows up as a token send and as its fee:
    const { maxcoin } = account2.currencyConfig
    await maxcoin.changeUserSettings({
      txs: {
        [tx.txid]: { currencyCode: 'TOKEN', nativeAmount: '-40', tokenId }
      }
    })
    await maxcoin.changeUserSettings({
      txs: { [tx.txid]: { nativeAmount: '-23', networkFee: '23' } }
    })
    const [tokenTx] = await wallet2.getTransactions({ tokenId })
    expect(tokenTx.nativeAmount).equals('-40')
    expect(tokenTx.maxSpend).deep.equals({
      isFullAmount: true,
      additionalNativeAmount: undefined,
      additionalCost: undefined
    })

    // The parent currency is still in the wallet:
    const [parentTx] = await wallet2.getTransactions({ tokenId: null })
    expect(parentTx.nativeAmount).equals('-23')
    expect(parentTx.maxSpend).equals(undefined)
  })
})

/**
 * Adds demo transactions to the fake wallet.
 * These demo transactions use the currency code "BTC",
 * which is different from our fake mainnet code "FAKE",
 * so we also create a custom token so these transactions can appear.
 * @return The fake tokenId for "BTC".
 */
async function addDemoTransactions(
  currencyConfig: EdgeCurrencyConfig
): Promise<string> {
  const tokenId = await currencyConfig.addCustomToken({
    currencyCode: 'BTC',
    denominations: [],
    displayName: 'Bitcoin',
    networkLocation: {
      contractAddress: 'madeupcontract'
    }
  })

  await currencyConfig.changeUserSettings({
    txs: walletTxs
  })
  await currencyConfig.changeUserSettings({
    txs: moreTxs
  })

  return tokenId
}

function checkIteratorResult(
  result: IteratorResult<EdgeTransaction[]>,
  txids?: string[]
): void {
  if (txids == null) {
    expect(result.done).equals(true)
  } else {
    expect(result.done).equals(false)
    expect(justTxids(result.value)).deep.equals(txids)
  }
}

function justTxids(txs: EdgeTransaction[]): string[] {
  return txs.map(tx => tx.txid)
}

function targetAmounts(tx: EdgeTransaction): string[] {
  return (tx.spendTargets ?? []).map(target => target.nativeAmount)
}
