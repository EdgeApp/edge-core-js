import { expect } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import { describe, it } from 'mocha'

import { asTransactionFile } from '../../../src/core/currency/wallet/currency-wallet-cleaners'
import { EdgeSqlDriver } from '../../../src/core/db/db-driver'
import { prepareDatabase } from '../../../src/core/db/db-open'
import { TxMetaEdits } from '../../../src/core/db/meta-writer'
import {
  deleteSavedEdits,
  loadSavedEdits,
  makeSavedEdits,
  openSavedEdits,
  SavedEdit,
  savedEditsConfig,
  SavedEditsStore
} from '../../../src/core/db/saved-edits'
import { upsertWalletRow } from '../../../src/core/db/wallet-store'
import { makeMemorySqlDriver } from '../../../src/io/node/node-sql-driver'
import { utf8 } from '../../../src/util/encoding'
import { expectRejection } from '../../expect-rejection'

/**
 * Which part of an unsaved row still counts once its file has been given
 * something newer.
 */

const ref = { walletId: 'w', txid: 'a' }

/** Where changes wait while the list of `makeStore` cannot be read. */
const pendingPath = 'saved/list.pending.json'

function makeDoc(raw: object = {}): object {
  return {
    txid: 'a',
    internal: true,
    creationDate: 1500000000,
    currencies: {},
    tokens: { '': { metadata: { name: 'Row', notes: 'Row' } } },
    fileDirty: 1,
    ...raw
  }
}

function edit(savedAction: boolean, ...fields: string[]): TxMetaEdits {
  return { tokens: { '': fields }, savedAction }
}

async function makeDb(docs: {
  [txid: string]: object
}): Promise<EdgeSqlDriver> {
  const driver = makeMemorySqlDriver()
  await prepareDatabase(driver)
  await driver.exec([
    ...Object.keys(docs).map(txid => ({
      sql: `INSERT INTO tx_meta (wallet_id, txid, doc)
            VALUES ('w', ?, jsonb(?))`,
      params: [txid, JSON.stringify(docs[txid])]
    }))
  ])
  await upsertWalletRow(driver, 'w', { pluginId: 'fakecoin', metaHash: 'hash' })
  return driver
}

async function readRow(
  driver: EdgeSqlDriver,
  txid: string = 'a'
): Promise<{ edits?: TxMetaEdits; dirty: number }> {
  const [row] = await driver.query<{ doc: string }>(
    'SELECT json(doc) AS doc FROM tx_meta WHERE txid = ?',
    [txid]
  )
  const { edits, fileDirty } = JSON.parse(row.doc)
  return { edits, dirty: fileDirty }
}

async function readHash(driver: EdgeSqlDriver): Promise<unknown> {
  const [row] = await driver.query<{ meta_hash: string | null }>(
    'SELECT meta_hash FROM wallet'
  )
  return row.meta_hash
}

function makeStore(): SavedEditsStore {
  const io: any = { random: (bytes: number) => new Uint8Array(bytes) }
  return {
    dataKey: new Uint8Array(32),
    disklet: makeMemoryDisklet({ '/logins/user.json': '{}' }),
    io,
    path: 'saved/list.json'
  }
}

async function loadList(store: SavedEditsStore): Promise<SavedEdit[]> {
  const { damage, list } = await loadSavedEdits(store)
  expect(damage).equals(undefined)
  return list
}

describe('saved edits', function () {
  it('takes only the saved fields out of a row', async function () {
    const driver = await makeDb({
      a: makeDoc({ edits: edit(true, 'name', 'notes') })
    })
    const saved = makeSavedEdits()
    await saved.note({ ...ref, edits: edit(true, 'name') })
    await saved.settle(driver)
    expect(await readRow(driver)).deep.equals({
      edits: edit(false, 'notes'),
      dirty: 1
    })
    expect(await readHash(driver)).equals('hash')
    expect(saved.has('w', 'a')).equals(false)
    await driver.close()
  })

  it('ends a row whose edits are all saved', async function () {
    for (const edits of [undefined, edit(false, 'notes', 'name')]) {
      const driver = await makeDb({
        a: makeDoc({ edits: edit(false, 'name') })
      })
      const saved = makeSavedEdits([{ ...ref, edits }])
      await saved.settle(driver)
      expect(await readRow(driver)).deep.equals({ edits: undefined, dirty: 0 })

      // Its other fields may be out of date, so the files are copied again:
      expect(await readHash(driver)).equals(null)
      await driver.close()
    }
  })

  it('keeps the rest of a row that is new as a whole', async function () {
    const driver = await makeDb({
      a: makeDoc({
        savedAction: { actionType: 'stake', pluginId: 'p', stakeAssets: [] },
        tokens: {
          '': {
            assetAction: { assetActionType: 'swap' },
            metadata: { name: 'Row', notes: 'Row' }
          }
        }
      }),
      b: makeDoc({ txid: 'b' })
    })
    const saved = makeSavedEdits([
      { ...ref, edits: edit(false, 'name', 'notes') },
      { walletId: 'w', txid: 'b' }
    ])
    await saved.settle(driver)
    expect(await readRow(driver)).deep.equals({
      edits: edit(true, 'assetAction'),
      dirty: 1
    })
    expect((await readRow(driver, 'b')).dirty).equals(0)
    await driver.close()
  })

  it('keeps what nobody can edit until a file has it', async function () {
    const parts: object[] = [
      { secret: 'open sesame' },
      { payees: [{ address: 'x', amount: '1', currency: 'FAKE' }] },
      { feeRateRequested: 'high' }
    ]
    // The file was written for an edit, or as a whole without this:
    const lists = [edit(false, 'name', 'notes'), undefined]
    for (const part of parts) {
      for (const edits of lists) {
        const driver = await makeDb({ a: makeDoc(part) })
        const store = makeStore()
        const saved = makeSavedEdits([], { store })
        await saved.note({ ...ref, edits })

        // The row changes before its entry goes, so it can settle again:
        const { disklet } = store
        store.disklet = {
          ...disklet,
          delete: async () => {
            throw new Error('Read only')
          }
        }
        for (let i = 0; i < 2; ++i) {
          await expectRejection(saved.settle(driver), 'Error: Read only')
        }
        store.disklet = disklet
        await saved.settle(driver)
        expect(saved.has('w', 'a')).equals(false)

        // So does an edit of another field that reached the file:
        await saved.note({ ...ref, edits: edit(false, 'category') })
        await saved.settle(driver)
        expect(await readRow(driver)).deep.equals({
          edits: { savedAction: false, tokens: {} },
          dirty: 1
        })
        await driver.close()
      }
    }
  })

  it('leaves a row it cannot read, and remembers it', async function () {
    const driver = await makeDb({ a: makeDoc({ internal: 'maybe' }) })
    const store = makeStore()
    const saved = makeSavedEdits([], { store })
    await saved.note(ref)
    await saved.settle(driver, ref)
    expect((await readRow(driver)).dirty).equals(1)
    expect(saved.has('w', 'a')).equals(true)
    expect(await loadList(store)).deep.equals([{ ...ref, edits: undefined }])
    await driver.close()
  })

  it('lasts until it is settled', async function () {
    const driver = await makeDb({ a: makeDoc() })
    const store = makeStore()
    expect(await loadList(store)).deep.equals([])

    const first = makeSavedEdits([], { store })
    await first.note({ ...ref, edits: edit(false, 'name') })
    await first.note({ ...ref, edits: edit(true, 'notes', 'name') })
    await first.note({ walletId: 'w', txid: 'other' })
    const list = await loadList(store)
    expect(list).deep.equals([
      { ...ref, edits: edit(true, 'name', 'notes') },
      { walletId: 'w', txid: 'other', edits: undefined }
    ])

    // One transaction at a time, or all of them:
    const next = makeSavedEdits(list, { store })
    await next.settle(driver, ref)
    expect((await loadList(store)).map(({ txid }) => txid)).deep.equals([
      'other'
    ])
    await next.settle(driver)
    expect(await loadList(store)).deep.equals([])

    // What a file has stays noted, whatever is saved after it:
    await next.note({ ...ref, edits: edit(true, 'name') })
    await next.note({ ...ref, edits: edit(false, 'notes') })
    expect(await loadList(store)).deep.equals([
      { ...ref, edits: edit(true, 'name', 'notes') }
    ])
    await next.note(ref)
    await next.note({ ...ref, edits: edit(false, 'name') })
    expect(await loadList(store)).deep.equals([{ ...ref, edits: undefined }])

    await deleteSavedEdits(store)
    await deleteSavedEdits(store)
    expect(await loadList(store)).deep.equals([])
    await driver.close()
  })

  it('does not forget what it cannot settle or store', async function () {
    const driver = await makeDb({ a: makeDoc() })
    const store = makeStore()
    const saved = makeSavedEdits([], { store })
    await saved.note(ref)

    // A row that is settled again by mistake would lose its next edit:
    const { disklet } = store
    store.disklet = {
      ...disklet,
      delete: async () => {
        throw new Error('Read only')
      },
      setText: async () => {
        throw new Error('Read only')
      }
    }
    await expectRejection(saved.settle(driver, ref), 'Error: Read only')
    expect(saved.has('w', 'a')).equals(true)
    await expectRejection(
      saved.note({ walletId: 'w', txid: 'b' }),
      'Error: Read only'
    )
    expect(saved.has('w', 'b')).equals(true)

    store.disklet = disklet
    await saved.settle(driver, ref)
    expect((await loadList(store)).map(({ txid }) => txid)).deep.equals(['b'])
    await driver.close()
  })

  it('keeps a note that comes while it settles', async function () {
    const driver = await makeDb({
      a: makeDoc({ edits: edit(false, 'name', 'notes') })
    })
    const store = makeStore()
    const saved = makeSavedEdits([], { store })
    await saved.note({ ...ref, edits: edit(false, 'name') })

    let noted: Promise<void> | undefined
    const { batch } = driver
    driver.batch = async statements => {
      const out = await batch(statements)
      noted = saved.note({ ...ref, edits: edit(false, 'notes') })
      return out
    }
    await saved.settle(driver, ref)
    expect(saved.has('w', 'a')).equals(true)
    await noted
    const [last] = await loadList(store)
    expect(last.edits?.tokens['']).includes('notes')
    await driver.close()
  })

  it('goes on trying to store what it could not', async function () {
    const store = makeStore()
    const saved = makeSavedEdits([], { store })
    await saved.note(ref)
    const { disklet } = store
    const refuse = async (): Promise<never> => {
      throw new Error('Disk is full')
    }
    store.disklet = { ...disklet, delete: refuse, setText: refuse }
    for (let i = 0; i < 2; ++i) {
      await expectRejection(saved.forget(ref), 'Error: Disk is full')
    }
    await saved.read()
    store.disklet = disklet
    expect(await loadList(store)).has.lengthOf(1)
    await saved.read()
    expect(await loadList(store)).deep.equals([])
  })

  it('finds a list that the device does not show', async function () {
    const store = makeStore()
    await makeSavedEdits([], { store }).note(ref)
    const { disklet } = store
    store.disklet = {
      ...disklet,
      list: async path => (path === '' ? await disklet.list('') : {})
    }
    expect(await loadList(store)).has.lengthOf(1)

    // A device that lists nothing at all is failing, not empty:
    store.disklet = { ...disklet, list: async () => ({}) }
    await expectRejection(
      loadSavedEdits(store),
      'Error: The device does not list its files'
    )
  })

  /** A stored list for `a` and `other`, whose file will not read for now. */
  async function makeUnread(): Promise<{
    store: ReturnType<typeof makeStore>
    /** Changes which files will not read. */
    refuse: (...paths: string[]) => void
    repair: () => void
  }> {
    const store = makeStore()
    const last = makeSavedEdits([], { store })
    await last.note({ ...ref, edits: edit(false, 'name') })
    await last.note({ walletId: 'w', txid: 'other' })
    const { disklet } = store
    let refused = [store.path]
    const check = (path: string): void => {
      if (refused.includes(path)) throw new Error('EIO')
    }
    store.disklet = {
      ...disklet,
      getData: async path => {
        check(path)
        return await disklet.getData(path)
      },
      getText: async path => {
        check(path)
        return await disklet.getText(path)
      }
    }
    return {
      store,
      refuse: (...paths) => (refused = paths),
      repair: () => (store.disklet = disklet)
    }
  }

  it('reads a list again before it is needed', async function () {
    const driver = await makeDb({
      a: makeDoc({ edits: edit(false, 'name', 'notes') })
    })
    const { store, repair } = await makeUnread()
    const saved = makeSavedEdits([], { problem: 'unread', store })
    await saved.read()
    expect(saved.has('w', 'a')).equals(false)

    repair()
    await saved.read()
    expect(saved.has('w', 'a')).equals(true)
    await saved.settle(driver, ref)
    expect((await readRow(driver)).edits).deep.equals(edit(false, 'notes'))
    expect((await loadList(store)).map(({ txid }) => txid)).deep.equals([
      'other'
    ])
    await driver.close()
  })

  it('settles an edit with a list it can read by now', async function () {
    const driver = await makeDb({
      a: makeDoc({ edits: edit(false, 'name', 'notes') })
    })
    const { store, repair } = await makeUnread()
    const saved = makeSavedEdits([], { problem: 'unread', store })
    repair()
    await saved.settle(driver, ref)
    expect((await readRow(driver)).edits).deep.equals(edit(false, 'notes'))
    await driver.close()
  })

  it('adds a note to a list it could not read before', async function () {
    const { store, repair } = await makeUnread()
    const saved = makeSavedEdits([], { problem: 'unread', store })
    repair()
    await saved.note({ ...ref, edits: edit(false, 'notes') })
    const list = await loadList(store)
    expect(list).has.lengthOf(2)
    expect(list).deep.includes({ ...ref, edits: edit(false, 'name', 'notes') })
    expect(list).deep.includes({
      walletId: 'w',
      txid: 'other',
      edits: undefined
    })
  })

  it('takes a row off a list it could not read before', async function () {
    const { store, repair } = await makeUnread()
    const saved = makeSavedEdits([], { problem: 'unread', store })
    repair()
    await saved.forget(ref)
    expect((await loadList(store)).map(({ txid }) => txid)).deep.equals([
      'other'
    ])
  })

  it('keeps a list that the device will not read', async function () {
    const driver = await makeDb({ a: makeDoc() })
    const { store, repair } = await makeUnread()
    const saved = makeSavedEdits([], { problem: 'unread', store })
    const last = { walletId: 'w', txid: 'last', edits: undefined }
    await saved.note(last)
    await saved.settle(driver)
    await saved.settle(driver, ref)
    expect(await saved.read()).equals(undefined)
    expect(saved.isKnown('w', 'a')).equals(false)
    expect((await readRow(driver)).dirty).equals(1)

    repair()
    await saved.note(last)
    expect(await saved.read()).has.lengthOf(3)
    expect(saved.isKnown('w', 'a')).equals(true)
    const txids = (await loadList(store)).map(({ txid }) => txid)
    expect(txids.sort((a, b) => a.localeCompare(b))).deep.equals([
      'a',
      'last',
      'other'
    ])
    await driver.close()
  })

  it('remembers what changes while no login can read it', async function () {
    const { store, repair } = await makeUnread()
    const first = await openSavedEdits(store)
    await first.forget(ref)
    await first.note({ walletId: 'w', txid: 'last' })

    // The next login knows as much, and adds to it:
    const second = await openSavedEdits(store)
    expect(second.takeTrouble()?.problem).equals('unread')
    expect(second.isKnown('w', 'a')).equals(true)
    expect(second.has('w', 'last')).equals(true)
    expect(second.isKnown('w', 'other')).equals(false)
    expect(second.copy().isKnown('w', 'a')).equals(true)
    await second.note({ ...ref, edits: edit(false, 'notes') })

    // The app can stop halfway through joining the two:
    repair()
    const { disklet } = store
    store.disklet = {
      ...disklet,
      delete: async () => {
        throw new Error('Read only')
      }
    }
    const third = await openSavedEdits(store)
    expect(third.takeTrouble()).equals(undefined)
    expect(await disklet.list('saved')).has.property(pendingPath)
    const list = await third.read()
    expect(list).has.lengthOf(3)
    expect(list).deep.includes({ ...ref, edits: edit(false, 'notes') })
    expect(await loadList(store)).deep.equals(list)

    // What is left of the second file must not bring back a dropped note:
    await expectRejection(third.forget(ref), 'Error: Read only')
    store.disklet = disklet
    const last = (await (await openSavedEdits(store)).read()) ?? []
    expect(last.map(({ txid }) => txid)).members(['other', 'last'])
    expect(await loadList(store)).deep.equals(last)
    expect(await disklet.list('saved')).deep.equals({ [store.path]: 'file' })
  })

  it('says when what waited for the list is damaged', async function () {
    // The list itself may read right away, or only later in the login:
    for (const isLate of [false, true]) {
      const { store, repair } = await makeUnread()
      await store.disklet.setText(pendingPath, '{')
      if (!isLate) repair()
      const saved = await openSavedEdits(store)
      if (isLate) {
        expect(saved.takeTrouble()?.problem).equals('unread')
        expect(saved.takeTrouble()).equals(undefined)
        repair()
        await saved.read()
      }
      expect(saved.takeTrouble()?.problem).equals('damaged')
      expect(saved.takeTrouble()).equals(undefined)

      expect(saved.has('w', 'a')).equals(true)
      await saved.note({ walletId: 'w', txid: 'last' })
      const txids = (await loadList(store)).map(({ txid }) => txid)
      expect(txids).members(['a', 'other', 'last'])
      expect(await store.disklet.list('saved')).deep.equals({
        [store.path]: 'file'
      })
      expect((await openSavedEdits(store)).takeTrouble()).equals(undefined)
    }
  })

  it('replaces nothing while neither file reads', async function () {
    const { store, repair } = await makeUnread()
    await (await openSavedEdits(store)).forget(ref)
    const refuse = async (): Promise<never> => {
      throw new Error('EIO')
    }
    store.disklet = { ...store.disklet, getData: refuse, getText: refuse }
    const saved = await openSavedEdits(store)
    await expectRejection(
      saved.note({ walletId: 'w', txid: 'last' }),
      'Error: Cannot read the saved edits to change them'
    )
    expect(saved.isKnown('w', 'a')).equals(false)

    repair()
    const list = (await saved.read()) ?? []
    expect(list.map(({ txid }) => txid)).members(['other', 'last'])
    expect(await loadList(store)).has.lengthOf(2)
  })

  it('gives up a list that never reads again', async function () {
    const { store } = await makeUnread()
    const { disklet } = store
    for (let i = 1; i < savedEditsConfig.maxFailures; ++i) {
      const saved = await openSavedEdits(store)
      await saved.read()
      expect(saved.takeTrouble()?.problem).equals('unread')
    }
    const saved = await openSavedEdits(store)
    expect(saved.takeTrouble()?.problem).equals('damaged')
    expect(saved.isKnown('w', 'other')).equals(true)

    // The next change takes its place:
    await saved.note(ref)
    expect(await disklet.list('saved')).not.has.property(
      'saved/list.pending.json'
    )
    const next = await openSavedEdits(store)
    expect(next.takeTrouble()?.problem).equals('damaged')
  })

  it('gives up two files that never read again', async function () {
    const { store, refuse, repair } = await makeUnread()
    await makeSavedEdits([], { problem: 'unread', store }).forget(ref)
    expect(await store.disklet.list('saved')).has.property(pendingPath)
    refuse(store.path, pendingPath)
    const last = { walletId: 'w', txid: 'last', edits: undefined }
    for (let i = 1; i < savedEditsConfig.maxFailures; ++i) {
      const saved = await openSavedEdits(store)
      expect(saved.takeTrouble()?.problem).equals('unread')
    }
    const saved = await openSavedEdits(store)
    expect(saved.takeTrouble()?.problem).equals('damaged')
    await saved.note(last)

    repair()
    expect(await (await openSavedEdits(store)).read()).deep.equals([last])
  })

  it('keeps the list when only the second file never reads', async function () {
    const { store, refuse, repair } = await makeUnread()
    await (await openSavedEdits(store)).note({ walletId: 'w', txid: 'lost' })
    refuse(pendingPath)
    for (let i = 1; i < savedEditsConfig.maxFailures; ++i) {
      const saved = await openSavedEdits(store)
      expect(saved.takeTrouble()?.problem).equals('unread')
      expect(saved.isKnown('w', 'a')).equals(false)
    }
    const saved = await openSavedEdits(store)
    expect(saved.takeTrouble()?.problem).equals('damaged')
    expect(saved.has('w', 'a')).equals(true)
    expect(saved.has('w', 'other')).equals(true)

    // The next change adds to the list instead of taking its place:
    await saved.note({ walletId: 'w', txid: 'last' })
    repair()
    const last = await openSavedEdits(store)
    expect(last.takeTrouble()).equals(undefined)
    const list = (await last.read()) ?? []
    expect(list.map(({ txid }) => txid)).members(['a', 'other', 'last'])
    expect(list).deep.includes({ ...ref, edits: edit(false, 'name') })
  })

  it('keeps the second file when only the list never reads', async function () {
    const { store, repair } = await makeUnread()
    const first = await openSavedEdits(store)
    await first.forget(ref)
    await first.note({ walletId: 'w', txid: 'last' })
    for (let i = 2; i < savedEditsConfig.maxFailures; ++i) {
      await openSavedEdits(store)
    }
    const saved = await openSavedEdits(store)
    expect(saved.takeTrouble()?.problem).equals('damaged')
    expect(saved.has('w', 'a')).equals(false)
    expect(saved.has('w', 'last')).equals(true)

    // Nothing has replaced the list yet, so it still counts if it reads:
    repair()
    const list = (await (await openSavedEdits(store)).read()) ?? []
    expect(list.map(({ txid }) => txid)).members(['other', 'last'])
  })

  it('counts the failures of each file apart', async function () {
    const last = { walletId: 'w', txid: 'last', edits: undefined }
    const { maxFailures } = savedEditsConfig
    for (const isListFirst of [false, true]) {
      const { store, refuse } = await makeUnread()
      await (await openSavedEdits(store)).note(last)
      const [first, second] = isListFirst
        ? [store.path, pendingPath]
        : [pendingPath, store.path]

      // One of them fails from the start, and the other joins at the end:
      await store.disklet.delete('saved/list.failures.json')
      refuse(first)
      for (let i = 1; i < maxFailures; ++i) await openSavedEdits(store)
      refuse(first, second)
      const saved = await openSavedEdits(store)
      expect(saved.takeTrouble()?.problem).equals('unread')
      expect(saved.isKnown('w', 'a')).equals(false)
      if (!isListFirst) await saved.note({ ...last, txid: 'later' })

      // So the one that failed once is still there when it reads again:
      refuse(first)
      const next = await openSavedEdits(store)
      const trouble = next.takeTrouble()
      if (isListFirst) {
        expect(trouble?.problem).equals('damaged')
        expect((await next.read())?.map(({ txid }) => txid)).members(['last'])
      } else {
        // The note has taken the place of the file that was given up:
        refuse()
        const list = (await (await openSavedEdits(store)).read()) ?? []
        expect(list.map(({ txid }) => txid)).members(['a', 'other', 'later'])
      }
    }
  })

  it('starts over from a count in an older form', async function () {
    const { store } = await makeUnread()
    const { maxFailures } = savedEditsConfig
    await store.disklet.setText(
      'saved/list.failures.json',
      JSON.stringify({ failures: maxFailures })
    )
    for (let i = 1; i < maxFailures; ++i) {
      const saved = await openSavedEdits(store)
      expect(saved.takeTrouble()?.problem).equals('unread')
    }
    const saved = await openSavedEdits(store)
    expect(saved.takeTrouble()?.problem).equals('damaged')
  })

  it('counts only logins in a row before it gives up', async function () {
    const { store, repair } = await makeUnread()
    const { disklet } = store
    for (let i = 0; i <= savedEditsConfig.maxFailures; ++i) {
      store.disklet = disklet
      expect((await openSavedEdits(store)).takeTrouble()?.problem).equals(
        'unread'
      )
      repair()
      expect((await openSavedEdits(store)).takeTrouble()).equals(undefined)
    }
  })

  it('leaves out a row that has a newer edit by then', async function () {
    const { store, repair } = await makeUnread()
    const saved = makeSavedEdits([], { problem: 'unread', store })
    await saved.forget(ref)
    expect(saved.isKnown('w', 'a')).equals(true)
    expect(saved.isKnown('w', 'other')).equals(false)

    repair()
    await saved.read()
    expect(saved.has('w', 'a')).equals(false)
    expect(saved.has('w', 'other')).equals(true)
    expect((await loadList(store)).map(({ txid }) => txid)).deep.equals([
      'other'
    ])
  })

  it('does without a damaged list, and replaces it', async function () {
    const store = makeStore()
    for (const text of ['', '{', '{"encryptionType":0}']) {
      await store.disklet.setText(store.path, text)
      const { damage, list } = await loadSavedEdits(store)
      expect(damage, text).is.instanceOf(Error)
      expect(list).deep.equals([])

      const saved = makeSavedEdits([], { problem: 'damaged', store })
      expect(saved.isKnown('w', 'a')).equals(true)
      await saved.note({ ...ref, edits: undefined })
      expect(await loadList(store)).deep.equals([{ ...ref, edits: undefined }])
    }

    // One that turns out to be damaged is not waited for either:
    await store.disklet.setText(store.path, '{')
    const saved = makeSavedEdits([], { problem: 'unread', store })
    expect(await saved.read()).deep.equals([])
    expect(saved.isKnown('w', 'a')).equals(true)
    await saved.forget(ref)
    expect(await store.disklet.list('saved')).deep.equals({})
  })

  it('knows damage from a disk that will not read', async function () {
    const { repair, store } = await makeUnread()
    await expectRejection(loadSavedEdits(store), 'Error: EIO')

    // This is how a device refuses bytes that are not text:
    repair()
    let data = utf8.parse(await store.disklet.getText(store.path))
    store.disklet = {
      ...store.disklet,
      getData: async () => data,
      getText: async () => {
        throw new Error('Not text')
      }
    }
    // A failure that has passed by the second try does no harm either:
    expect(await loadList(store)).has.lengthOf(2)
    data = Uint8Array.from([0xff, 0xfe, 0x80])
    const { damage, list } = await loadSavedEdits(store)
    expect(damage).is.instanceOf(Error)
    expect(list).deep.equals([])
  })

  it('copies a list that it leaves as it is', async function () {
    const driver = await makeDb({ a: makeDoc() })
    const { store, repair } = await makeUnread()
    const source = makeSavedEdits([], { problem: 'unread', store })
    const saved = makeSavedEdits([], { problem: 'unread', source })
    await saved.read()
    expect(saved.isKnown('w', 'a')).equals(false)

    repair()
    await saved.settle(driver, ref)
    expect(saved.isKnown('w', 'other')).equals(true)
    expect(saved.has('w', 'a')).equals(false)
    expect(source.has('w', 'a')).equals(true)
    expect(await loadList(store)).has.lengthOf(2)
    await driver.close()
  })

  it('says what is left without changing the row', function () {
    const file = asTransactionFile(makeDoc())
    const saved = makeSavedEdits([{ ...ref, edits: edit(false, 'name') }])
    const edits = edit(false, 'name', 'notes')
    expect(saved.subtract('w', 'a', file, edits)).deep.equals({
      edits: edit(false, 'notes')
    })
    expect(saved.subtract('w', 'b', file, edits)).deep.equals({ edits })
    expect(saved.subtract('w', 'a', file, edit(false, 'name'))).equals(
      undefined
    )

    // The action alone is something left to save:
    expect(saved.subtract('w', 'a', file, edit(true, 'name'))).deep.equals({
      edits: { savedAction: true, tokens: {} }
    })
  })
})
