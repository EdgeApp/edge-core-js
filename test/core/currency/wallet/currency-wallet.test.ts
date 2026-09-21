import { makeAssertLog } from 'assert-log'
import { add } from 'biggystring'
import { expect } from 'chai'
import { justFiles } from 'disklet'
import { describe, it } from 'mocha'

import { applyCustomFee } from '../../../../src/core/currency/wallet/custom-fee'
import {
  EdgeAccount,
  EdgeAssetAction,
  EdgeContext,
  EdgeCurrencyConfig,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyWallet,
  EdgeMetadata,
  EdgeSpendInfo,
  EdgeToken,
  EdgeTransaction,
  EdgeTxAction,
  EdgeTxSwap,
  makeFakeEdgeWorld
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
    plugins: { 'broken-engine': true, fakecoin: true }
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
    expect(tx.nativeAmount).equals('50')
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
    expect(txs[0].nativeAmount).equals('50')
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
      plugins: { fakecoin: true, keycoin: true }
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
