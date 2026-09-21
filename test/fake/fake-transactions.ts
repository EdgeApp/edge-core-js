import { EdgeTransaction } from '../../types'

export const walletTxs: { [txid: string]: Partial<EdgeTransaction> } = {
  a: {
    blockHeight: 669865,
    date: 1612885126,
    ourReceiveAddresses: ['37aHjJ1SJozk6FgUm3rdNwJXBwS97WRnNU'],
    signedTx:
      '01000000000101f711774fe678ad8fd0bf4052197e5124676307baef06f537a1749034848687b74f000000171600140d5748cc84b7eae99ffa0f5cbbb0b5cf435bada2ffffffff02fed409000000000017a914408b09851f3fd867a3684f61f6074daec18710a38716a2150a0000000017a91451ba419ef82db3fbac23b9a0cb14ff445d9fc678870247304402201c6fa0231dc8f78d0471e187481976648b21a758f620d54492f6b35b58e864ae02204cb3e03c9b3b4162b08b02b80c597cab2a2648a5a080aab14b30e4fedb68b49f01210336e179620850999b87ecaea54159ef42e8bb51e2da1fae499276bbb394b9fe8500000000',
    txid: '83137fa6212eff80a819c58bd3d500e240603a2bec25dbb96dd29fe5f4b7f69b',
    nativeAmount: '644350',
    networkFee: '0',
    currencyCode: 'BTC',
    chainAssetAction: {
      assetActionType: 'sell'
    },
    metadata: {
      exchangeAmount: {
        'iso:USD': 304.8453034025
      }
    }
  },
  b: {
    blockHeight: 669562,
    date: 1612715855.572,
    ourReceiveAddresses: ['3HkSpeRgm5AWcLRmtJfMuEvUhjjknmgX5s'],
    signedTx:
      '0100000000010480edf3866b7474487430df55b92bd803730676cbb6fcbe8275d9b0fbeb464d9c00000000171600148c81ce9dcf78f56aee7c3c70c5e147a14e0c837cffffffff43f0e07133c724a4b260bb264662a2bf89d4d40eaa3283c851071ffe0e62bf96010000001716001467e65182b815559b4392354285eed189da454019ffffffff6d7be2e0ad0274c8bca8095ca00ed580dfdf59519895f9f90fd02291fcc55868010000001716001444041b157f773af7968b14962678e6914dbe3819ffffffffffa567d9a8962cc9e8bb7ee7afb9b271b06511104e8c13abb2dc934141883f0c0100000017160014df81d0a2974854b892bf16dd29d5a1d9758d0b81ffffffff02b8ce00000000000017a914d18e398cab04a1764e7de4bab093694dbfd4978f87081803000000000017a914b0280b63eb279049db519af08d640ac85770d416870247304402201df4cc5490c5f86c97ae622382ca7b716163bbde641d2bf0fd8f8acad0f6d02e02203e09509ffbdd2b83db796be8fd1efe11143f04868908e6e94060f1f8f172ae9e0121032eab7fad61876ced414a4e0ebb09529192cea154654ffb9997260517c77d69d00247304402200393947d997510d45613bd0f080d81dc10e20bb952243a358e84224420645807022076f97abac99adc585d0722aa8cc5a5888d753fb124a7ff14c87a01c3c283acc7012102a777c52a44ddcdd972c9e14db0e2b02dacf3dd3d5c4c4697dd67411e75d6d7f90247304402203c7bc738333012bcc818911d28e062c795fbd5e2c354897f36c7f5d234fab9f102206b13a2efb905b6709b28d16418a8a18e15230ab304e59f956038be68418f6ebe01210396ffb4185f8f1528157b278825d6ed485df3098d48406e83233a8f88d659782c02473044022061cba5c354dd8842e5066085f2bbca20649835f1bb6547da25cf1771d7c8cffb022010afe800d2f11e325cb20d1379e9ae2ce775fec3f39582cfa009666a777dcb4301210389c961e7cc0447ed4013e6cb19abc06c766141b746b029798695e7ca0f4a84ed00000000',
    txid: '7598fa35883ee1c4a53cd36717f1ab75064f52cd8e5f67699438f16e0a2246f0',
    nativeAmount: '-87522',
    networkFee: '34602',
    currencyCode: 'BTC',
    metadata: {
      bizId: 0,
      category: 'Expense:',
      exchangeAmount: {
        'iso:USD': 33
      },
      name: '',
      notes: ''
    },
    networkFeeOption: 'standard',
    feeRateUsed: {
      satPerVByte: 79
    },
    spendTargets: [
      {
        currencyCode: 'BTC',
        memo: '',
        nativeAmount: '52920',
        publicAddress: '3Lo3Xb786vseKyDoW9zZkPM2U7yYJTSnsg',
        uniqueIdentifier: ''
      }
    ]
  },
  c: {
    blockHeight: 669559,
    date: 1612714966.804,
    ourReceiveAddresses: ['3N9Bba3vGZA5GrjPwa3r5wGwDNM7zM9Ttk'],
    signedTx:
      '020000000001010d306c6effdf54e9f1f13a1bcb8d3c08857b5dea6a2eeda1e21671a56b5226220000000000feffffff023c985e000000000016001421a1185e2a101762f39c6afc833b1389c091a0f7840304000000000017a914e05567bac4738af4a0b7b20e5bd3922ed4ba50b8870247304402206dce541789655c7be5b85a80af214f19cc12a5e61dc97daf5f67910e3b61db1f02202a7b94a9b9431d0c251bc8329e489bca8554bb9800a2060de2dae82dcf85c06f012102ab98a3d6a1d74c13e6d31c6311e116a5a7d91409491c6e685fa98b9d352fd80f76370a00',
    txid: '0c3f88414193dcb2ab138c4e101165b071b2b9afe77ebbe8c92c96a8d967a5ff',
    nativeAmount: '263044',
    networkFee: '0',
    currencyCode: 'BTC',
    metadata: {
      exchangeAmount: {
        'iso:USD': 99.0848343576
      }
    }
  },
  d: {
    blockHeight: 669409,
    date: 1612632147.925,
    ourReceiveAddresses: ['36Lzev7im8E76GGtJkLsteLfCH531KCprM'],
    signedTx:
      '0100000000010180edf3866b7474487430df55b92bd803730676cbb6fcbe8275d9b0fbeb464d9c010000001716001400422f7178e06d1ef7c4a9b07119bf25b591dfebffffffff022ac100000000000017a914a57666d48dd5f4080949b6d61e9b27650fa61649871c3100000000000017a914330f4000dfaeaa8c73567c7a0dc6518470bd31ba870247304402206f4adcb8dede072655473a63d5df7d2e402b2cff4db464eb9398ab2095b5a41b022014fe81ccdfcaab97d5cde3813a2230157bcdbe5989d8f83932411577f3d6f5a8012102760a15858a1235c29cfa413625ab635717cc6a384e47e07ea9b42f5f9228feb000000000',
    txid: '96bf620efe1f0751c88332aa0ed4d489bfa2624626bb60b2a424c73371e0f043',
    nativeAmount: '-55225',
    networkFee: '5775',
    currencyCode: 'BTC',
    metadata: {
      bizId: 0,
      category: '',
      exchangeAmount: {
        'iso:USD': -22.40211237125
      },
      name: '',
      notes: ''
    },
    networkFeeOption: 'standard',
    feeRateUsed: {
      satPerVByte: 35
    },
    spendTargets: [
      {
        currencyCode: 'BTC',
        memo: '',
        nativeAmount: '49450',
        publicAddress: '3GmuFtW7Gmgj9biBQqPBU19Wq7wgscYWzK',
        uniqueIdentifier: ''
      }
    ]
  },
  e: {
    blockHeight: 669266,
    date: 1612546887.456,
    ourReceiveAddresses: ['3A4rhTsdtADzY3xUkDgR3NHMHvzgxDJ5Dp'],
    signedTx:
      '0100000000010188bf4e4ce058cef0a898fe58c177e28e1a274b343504928d299f427a8b4556a70000000017160014c4638b5bcc36cf501e42a44c08e627a0bc798d73ffffffff02a4ce00000000000017a91488f9b70e2fc73fd986fe718f2909c63d3ccf3e6387140600000000000017a9145be274d41724f73f062c33c9b879171692679aa68702483045022100861f09c3d06b67d8512cbf76b34d92d8166ce6ff60deb4ec725b81b841aaca1f02200efb125310129c17367a89ce53445a2a46423789890f4996a3dd75ad16a660d2012102d8502dd2b4774b30be54b7b229f7446ff6e511b5f7dbe903955918328c2530e200000000',
    txid: '6858c5fc9122d00ff9f995985159dfdf80d50ea05c09a8bcc87402ade0e27b6d',
    nativeAmount: '-69400',
    networkFee: '16500',
    currencyCode: 'BTC',
    metadata: {
      exchangeAmount: {
        'iso:USD': -26.32298625
      }
    }
  },
  f: {
    blockHeight: 669246,
    date: 1612539312,
    ourReceiveAddresses: [
      '36HAk4YqjbRQkZPWGwtKQcpEAn7T4Co5kc',
      '31x6MGHc2ZiLGxzJKHHxppPFnbBMnns9DD'
    ],
    signedTx:
      '01000000000101dc01aaa063d76ae3db30505296dbdda169fe3de34eaf3cf2a5c18c6b7d889ee30100000017160014f264142f2b1487d5606ea379c92c16ce2258825affffffff02363300000000000017a914325601ff3397f9b2c0ec44e2e696ff1fd3ea39d787d50801000000000017a91402d9ef2ad314050a80d58dd674b69ab5d6f08d748702483045022100af95c5ae6b1ecc548239064e11475163c0d06cb14994d4dfe434f333f09ecd29022035b09fe28bc9a5d0f986394ad15c506e4ab330f241aa1c50013183bfe1487cd4012103cecf5f0236d8dbd335c500bf5b300e2e0da9dc647f41fa42551d9fb26866640200000000',
    txid: '9c4d46ebfbb0d97582befcb6cb76067303d82bb955df30744874746b86f3ed80',
    nativeAmount: '-3300',
    networkFee: '3300',
    currencyCode: 'BTC',
    metadata: {
      exchangeAmount: {
        'iso:USD': -1.2516693749999999
      }
    }
  },
  g: {
    blockHeight: 668862,
    date: 1612329461.879,
    ourReceiveAddresses: ['33zRiHEfmpt9Hirga6GQb8Xp71veiq3NhJ'],
    signedTx:
      '01000000000102e7ea7cc91d741e486c9722d882ae9e590fd86f215bf22ff476a3b4a4b06171e20100000017160014c3138aee746ebc9053b8ec6f5dce29ffa41a9423ffffffffe7ea7cc91d741e486c9722d882ae9e590fd86f215bf22ff476a3b4a4b06171e2000000001716001443270edd13e1b597a8edef9ba76acc68cc40697dffffffff012c1501000000000017a914193b2e3ccb572f0a91e68306a5b7f36f551f2df28702473044022004b18c63af7b1c036fc04348c04e29ab74e40f5384a0f17c9a0259e09088640502203c5f83d6f0f26cbe574a5970cc2eb8812fda6d4366f44311c3ab57992862115e01210233e8491792b24ea88f0b339301468fc0989580ee9b69da77c6496d2a8105bb7f024830450221009e6ffa4ad2ea7fb480252f97db1feff1e39e2242b33a0dd813477af4b03b5fcf0220238a80c4b53b82002d72768e5f1c4bacf628be2df6e6c8a2ebee3f393e4e4995012102d0367cfa11347444d4614d8fca42fc730d4e38ff5546203ad6d020a2aaf7a45b00000000',
    txid: 'a756458b7a429f298d920435344b271a8ee277c158fe98a8f0ce58e04c4ebf88',
    nativeAmount: '70956',
    networkFee: '0',
    currencyCode: 'BTC',
    metadata: {
      exchangeAmount: {
        'iso:USD': 25.971432197400002
      }
    }
  },
  h: {
    blockHeight: 668862,
    date: 1612329445.434,
    ourReceiveAddresses: ['3C2Pepr8osnsupL1B9G4DoYzxjHvXBVFSr'],
    signedTx:
      '0100000000010245a726538a5b33e7321e64443179d242775e0a8e190805bce3bf85e9db5ac513010000001716001445d5f2dfe752ff8615176545c80d799fec95bca0ffffffff1ab4c3b84deb66308758cfbf6f0885c22053f66e1a851a4420bf6778cd2e44360100000017160014482561e972e9ff5b927531f946138ad8c35b2b50ffffffff02be8002000000000017a914ad6dd3d1278e8cb52a32784e6a698dc3a40127e987ef4801000000000017a914715b4cb07866b05ab529364e553237cab0dcda40870247304402207f82e0af8979ec895460792f44b856829cd009e522a7396182413ab9059aedbe022029216e0d5c71487148bbb941989435eabc5743da05232d7848e960f66358838a0121031b9fde43a543c7a046a2ef7cd65c4bc06044ba2e37274a64d2ef1cde3607812d02473044022026190e267c439d3d1f8769219617df343b6013f8fd81a473d6cbc818df81c18a02200173cd4bdfb88b9a0a4b68c40d6f02d99c5ba15a60f3f2c82a4ac7fedeeaf8250121034c2ccacc67a3946f8436efe1bf942f70b79015dd8dd8072d5e162c6ef5656b4c00000000',
    txid: 'e39e887d6b8cc1a5f23caf4ee33dfe69a1dddb96525030dbe36ad763a0aa01dc',
    nativeAmount: '-166334',
    networkFee: '2304',
    currencyCode: 'BTC',
    metadata: {
      exchangeAmount: {
        'iso:USD': -60.8818451311
      }
    }
  },
  i: {
    blockHeight: 668857,
    date: 1612327005.455,
    ourReceiveAddresses: ['31mWFH6CeqFTjEcBcg24UwCXTtMsjLw85F'],
    signedTx:
      '010000000001013b3784533dfe63ba0ac605cf5d1dbba9be46408350e8091c2f08464192bf499301000000171600143e4687f6ad6e8029eeb7fb10f499c4a61818084cffffffff027ad500000000000017a9148f6ca5a19ad51fc9fc9866782324c603e68207d18742b101000000000017a91400d94e84220e67212bdc03a105493d8d7d116a228702483045022100cbca3b2a89e41cd773ac6b6aa63093734026aae321ef70aa9cac03b50e2c623e02205d3601bd6da6c9627e05471ea5cae1c96d45208d6f1ac26491416138c7a1c81d012103b5df4f428b3003a2314f45db20d61d2a47e5d7996ec19a21a1b46b0f0a47634000000000',
    txid: '36442ecd7867bf20441a851a6ef65320c285086fbfcf58873066eb4db8c3b41a',
    nativeAmount: '-56135',
    networkFee: '1485',
    currencyCode: 'BTC',
    metadata: {
      bizId: 0,
      category: '',
      exchangeAmount: {
        'iso:USD': -20.63407803925
      },
      name: '',
      notes: ''
    },
    networkFeeOption: 'standard',
    feeRateUsed: {
      satPerVByte: 9
    },
    spendTargets: [
      {
        currencyCode: 'BTC',
        memo: '',
        nativeAmount: '54650',
        publicAddress: '3EmNhuDuweZ7jyKQqqzBZd1smp9sbiWps2',
        uniqueIdentifier: ''
      }
    ]
  },
  j: {
    blockHeight: 668662,
    date: 1612217576.323,
    ourReceiveAddresses: ['3Hm95PB3EwQpKWffpW5j8X2SaLXZane5EU'],
    signedTx:
      '01000000000101e0b3fd8a2d3b424bc9e00219db0876483f77752f8b7f149190b0568805e824bd0100000017160014efc00603ac3f7e641f84e131a8907525403d4f1affffffff02047400000000000017a914b1bc36cb0ea9cea3d49ffdad0a874fd13640564e87898c02000000000017a914b049a59c12455bf4f5be574f6dd935b19af88f8687024730440220134e81b1a714acaeb9daa909bda0b8eedf391f3fa313f5050a254e149189c8c90220133dcce14c89f82450cce9689240b662066995bcd4bd8df6b1a856ae7a4bcf470121028a67034a522d1b5540fd083bc77e6ac8ad02d44a84068ba2bdfdaf1366e8feb400000000',
    txid: '9349bf924146082f1c09e850834046bea9bb1d5dcf05c60aba63fe3d5384373b',
    nativeAmount: '-49170',
    networkFee: '19470',
    currencyCode: 'BTC',
    metadata: {
      bizId: 0,
      category: 'Expense:',
      exchangeAmount: {
        'iso:USD': 10
      },
      name: '',
      notes: ''
    },
    networkFeeOption: 'standard',
    feeRateUsed: {
      satPerVByte: 118
    },
    spendTargets: [
      {
        currencyCode: 'BTC',
        memo: '',
        nativeAmount: '29700',
        publicAddress: '3Htnzqa1JL8EGkGpZRkyyQFrCd544jLYt4',
        uniqueIdentifier: ''
      }
    ]
  },
  k: {
    blockHeight: 668395,
    date: 1612047853.409,
    ourReceiveAddresses: ['3FcvVbk6s8rXYRNDQozJ7maLBtmVhUZt1r'],
    signedTx:
      '01000000000102593041f3e4e34b8e3b6a62c7613593a08b2399a5d8aa26f5cdcb42f8ee93a6aa03000000171600142aba7b1fc62322865bd1cb78182df5186716c6d3ffffffffd4fb74d17addd9c7c8116f238a112890e7ec493f0e9db368e921440491cda24f0100000017160014ae755e8fd9a35ddc2a7ba5265fea4a8e8b22b154ffffffff023a4d05000000000017a914d38ea1ed7a4fa27bcf7821effee2a04606d38d70876b2102000000000017a91498cb90782ae0b812c7e289a457b730eb342ceec98702483045022100b2bce60bc14a5a4c127506f72deb7796573c34bb0a9a6d2f900ab6d802b8699c02201cd5de151d9a60a98122aa397e9694a2689160f88fc5eb50809557b115c1ef20012102ccdcaeb66bd86d8cc7a987a83c3d5304a336aeeff5caa54f6a46a8bda78b432a0247304402203660d20b0787d427eb31755a6286e114c76bb3a69380bbd6c56c51b9c740c68702204d7db691044afc8f5da92b8f2f1bfedf2912c278bb75e5fdf46555759845c3880121033115a31cade588685a5540486c8fb44b7e8ee716f3ce03e6b12a0272ededca3c00000000',
    txid: '13c55adbe985bfe3bc0508198e0a5e7742d2793144641e32e7335b8a5326a745',
    otherParams: {
      debugInfo: 'Inputs: 2\nOutputs: 2\nSize: 419\nWitness: 217'
    },
    nativeAmount: '-371258',
    networkFee: '23808',
    currencyCode: 'BTC',
    metadata: {
      category: 'exchange:BTC to ETH',
      exchangeAmount: {
        'iso:USD': -128.5454651311
      },
      name: 'SideShift.ai'
    },
    networkFeeOption: 'high',
    feeRateUsed: {
      satPerVByte: 93
    },
    spendTargets: [
      {
        currencyCode: 'BTC',
        nativeAmount: '347450',
        publicAddress: '3LydNJToQaDnsPf2uQ32AH8jgdRTo2mgdL',
        memo: undefined,
        uniqueIdentifier: undefined
      }
    ],
    swapData: {
      orderId: 'd4e61d1bcc051a36b231',
      isEstimate: false,
      plugin: {
        pluginId: 'sideshift',
        displayName: 'SideShift.ai',
        supportEmail: 'help@sideshift.ai'
      },
      payoutAddress: '0x1d21f26739b20caf898aa1d2c37007577309e466',
      payoutCurrencyCode: 'eth',
      payoutTokenId: null,
      payoutNativeAmount: '85486000000000000',
      payoutWalletId: '2D6BLbfk/Ex8jIt8wvy/uuD2rRjGklj00gW0gUfxrnc=',
      refundAddress: '33zRiHEfmpt9Hirga6GQb8Xp71veiq3NhJ'
    }
  },
  l: {
    blockHeight: 664676,
    date: 1609879482.102,
    ourReceiveAddresses: ['3NV1NcP5oRa4SpVfb9AQFdD8zCcsxMtfv6'],
    signedTx:
      '01000000000101b5afab430cbe6c6ab61b43d921afdb4fea2e4acdfa93d76f84cfee2dc21309d20100000017160014e055e4894cedf3e7a14146d7b579cc7558689dfcffffffff02e04002000000000017a914961b40eabfb6aa5c92a95bde8f93cbe3f07a439f87a4e005000000000017a914e41530b9472fa17bbcfa6e17f7036d5befc9f92a870247304402207c20587e791e27bfade41e0bd274826d05c90a5b13c521c0a621bebe28bdf4a7022003a952f031a995d3ebe2bf5e53a82ddf916580fabe3db3cf2c42b01e732ba0a7012103856dbe0f4667a6d2fdad62f0688618ee8fa61971311e49d537a2c859a0cd50d900000000',
    txid: '62055eb9a953769111cc4378740a53e3aebd205240bbce55d418d7ffb9866c66',
    otherParams: {
      debugInfo: 'Inputs: 1\nOutputs: 2\nSize: 247\nWitness: 109'
    },
    nativeAmount: '-162035',
    networkFee: '14355',
    currencyCode: 'BTC',
    metadata: {
      bizId: 0,
      category: 'Exchange:BTC to ETH',
      exchangeAmount: {
        'iso:USD': 54.88
      },
      name: 'SideShift.ai',
      notes: ''
    },
    networkFeeOption: 'high',
    feeRateUsed: {
      satPerVByte: 87
    },
    spendTargets: [
      {
        currencyCode: 'BTC',
        nativeAmount: '147680',
        publicAddress: '3FNhvvv5xQ3JVKiNyo7Py9wMZ15GGgBUFv',
        memo: undefined,
        uniqueIdentifier: undefined
      }
    ],
    swapData: {
      orderId: 'd85491ae04467fabbba6',
      isEstimate: false,
      plugin: {
        pluginId: 'sideshift',
        displayName: 'SideShift.ai',
        supportEmail: 'help@sideshift.ai'
      },
      payoutAddress: '0x1d21f26739b20caf898aa1d2c37007577309e466',
      payoutCurrencyCode: 'eth',
      payoutTokenId: null,
      payoutNativeAmount: '45188000000000000',
      payoutWalletId: '2D6BLbfk/Ex8jIt8wvy/uuD2rRjGklj00gW0gUfxrnc=',
      refundAddress: '33eFPT8vFvgCHMijNR7LpqNZBMR2utcq1P'
    }
  },
  m: {
    blockHeight: 664670,
    date: 1609875999,
    ourReceiveAddresses: ['39uf8KR3VxDkJKCAUy4b8UFeHgaGXvygbs'],
    signedTx:
      '01000000000104776abee86112e1a0c0709e5352c201b95916dc49cb96a3ae3f255b0d3ea3faeb01000000171600143675a649e7b28c67fcb0b9b4b8bfdd89b1b6a214ffffffffe316310a8ab36023226dff04879e1b8fe19d2e38b306e42a9acc1191fb1a016c010000001716001437f87e0568f2cbaa6e50bc98bbc9a495a1274812ffffffff6020314722ca124bc30dfebedd64d9b1735c75ad58d13561043f980569c7f1b801000000171600144a14f37681e97239782dbb89470ccabe184081ebffffffff6694f7ee38d4e961fcf32d10024a74364e2006d8196929d33a598f2acc514a2f0000000017160014c21629ff7eb20dcbc52f5378d55410d1f4bfd136ffffffff0286e700000000000017a914d042429a7b4301c315b8910f5893d559999053d587975908000000000017a9145a250da66367c23f05d5a744184a631f6430911787024730440220561f92c6d214d7728a0e889bc084d621f7f792ebd2c03b80016a8759742513c702201a0ff48e43795490c71332b1544e633181de9e102558cfe4f137b00332383af0012102f72cb567150d259b7ca1edb53b9f1756a90aed12e5e370096140fedbc1210a4c02483045022100a953f07c8946f563a8cbbad1da16777f8732502b2cdc75ed455a0e5c148be48502205f8687e401a02edd81cd29d7c4058ed4b72b976941f979907ab0af1eb4ca567801210347baf3d58af11de490ccaa36cabe8a3bfa5674fcf37b6d19152949352b31271b02483045022100de13b9dbc158a8f44ca4ef7f416464f702e855fe1b0d705829b99a0091c90cf102205b6e21219920c435e8fd163f05428359d71979b25c30fb55d57c082f1bacbcc5012103ed91cc692ce0ef67c28e556ebd2762ce3e4aebed2951bc67f777ee666978ffa00248304502210087570e1cc5ccf47a4b16aa1e22c1c039c8cd50cabb57e9c442097218c96c1b2c02203f5da8fa61943ed4a077e07b126554435cfc75c9fbcbccb49b66628cc4aefa660121023d1305f4df8702eaf8bfdfe4f3d17ff29e61f6ffb61fea855414d0ed13ab4f4000000000',
    txid: 'd20913c22deecf846fd793facd4a2eea4fdbaf21d9431bb66a6cbe0c43abafb5',
    otherParams: {
      debugInfo: 'Inputs: 4\nOutputs: 2\nSize: 763\nWitness: 433'
    },
    nativeAmount: '-100442',
    networkFee: '41172',
    currencyCode: 'BTC',
    metadata: {
      bizId: 0,
      category: 'Exchange:BTC to LTC',
      exchangeAmount: {
        'iso:USD': -31.8161636051
      },
      name: 'SideShift.ai',
      notes: ''
    },
    networkFeeOption: 'high',
    feeRateUsed: {
      satPerVByte: 94
    },
    spendTargets: [
      {
        currencyCode: 'BTC',
        nativeAmount: '59270',
        publicAddress: '3LgBrHJApTLyoD2PTaGNCP5YgrBtnyNVtA',
        memo: undefined,
        uniqueIdentifier: undefined
      }
    ],
    swapData: {
      orderId: '863b574fb6d11562f97e',
      isEstimate: false,
      plugin: {
        pluginId: 'sideshift',
        displayName: 'SideShift.ai',
        supportEmail: 'help@sideshift.ai'
      },
      payoutAddress: 'MKC9DxwFjXCSprj6HNXBvvqDGviMrTmV9q',
      payoutCurrencyCode: 'ltc',
      payoutTokenId: null,
      payoutNativeAmount: '12518100',
      payoutWalletId: 'aumm1+iQsXDXxiSYzuX8qToQpwQXX03CTVKomKPTLaQ=',
      refundAddress: '33eFPT8vFvgCHMijNR7LpqNZBMR2utcq1P'
    }
  }
}

export const moreTxs: { [txid: string]: EdgeTransaction } = {
  a: {
    blockHeight: 669865,
    date: 1612885126,
    ourReceiveAddresses: ['37aHjJ1SJozk6FgUm3rdNwJXBwS97WRnNU'],
    signedTx:
      '01000000000101f711774fe678ad8fd0bf4052197e5124676307baef06f537a1749034848687b74f000000171600140d5748cc84b7eae99ffa0f5cbbb0b5cf435bada2ffffffff02fed409000000000017a914408b09851f3fd867a3684f61f6074daec18710a38716a2150a0000000017a91451ba419ef82db3fbac23b9a0cb14ff445d9fc678870247304402201c6fa0231dc8f78d0471e187481976648b21a758f620d54492f6b35b58e864ae02204cb3e03c9b3b4162b08b02b80c597cab2a2648a5a080aab14b30e4fedb68b49f01210336e179620850999b87ecaea54159ef42e8bb51e2da1fae499276bbb394b9fe8500000000',
    txid: '83137fa6212eff80a819c58bd3d500e240603a2bec25dbb96dd29fe5f4b7f69b',
    nativeAmount: '10',
    networkFee: '0',
    networkFees: [],
    currencyCode: 'FAKE',
    tokenId: null,
    chainAssetAction: {
      assetActionType: 'sellNetworkFee'
    },
    metadata: {
      exchangeAmount: {
        'iso:USD': 304.8453034025
      }
    },
    memos: [],
    isSend: false,
    walletId: 'mywalletid'
  }
}

/**
 * Makes a bare-bones native-currency transaction,
 * such as a pending send that has not confirmed yet.
 */
export function makeFakeTx(nativeAmount: string): EdgeTransaction {
  return {
    blockHeight: 0,
    currencyCode: 'FAKE',
    date: 0,
    isSend: true,
    memos: [],
    nativeAmount,
    networkFee: '0',
    networkFees: [],
    ourReceiveAddresses: [],
    signedTx: '',
    tokenId: null,
    txid: 'pending',
    walletId: ''
  }
}
