import { expect } from 'chai'
import { describe, it } from 'mocha'

import { getReleaseInfo, main, runMain } from '../../scripts/releaseInfo'
import { expectRejection } from '../expect-rejection'

const registry = {
  'dist-tags': { beta: '2.42.1-beta.0', latest: '2.9.0' },
  versions: { '2.8.0': {}, '2.9.0': {}, '2.42.1-beta.0': {} }
}

describe('getReleaseInfo', function () {
  it('tags a version above latest as latest', function () {
    expect(getReleaseInfo({ version: '2.9.1', registry })).deep.equals({
      distTag: 'latest',
      published: false
    })
    expect(getReleaseInfo({ version: '3.0.0', registry }).distTag).equals(
      'latest'
    )
  })

  it('compares version parts as numbers', function () {
    expect(getReleaseInfo({ version: '2.10.0', registry }).distTag).equals(
      'latest'
    )
  })

  it('tags a version below latest as a backport', function () {
    expect(getReleaseInfo({ version: '2.8.5', registry })).deep.equals({
      distTag: 'backport',
      published: false
    })
    expect(getReleaseInfo({ version: '1.10.10', registry }).distTag).equals(
      'backport'
    )
  })

  it('tags a prerelease as beta', function () {
    expect(getReleaseInfo({ version: '2.10.0-beta.0', registry })).deep.equals({
      distTag: 'beta',
      published: false
    })
    expect(getReleaseInfo({ version: '2.8.0-1', registry }).distTag).equals(
      'beta'
    )
  })

  it('reports versions npm already has', function () {
    expect(getReleaseInfo({ version: '2.8.0', registry })).deep.equals({
      distTag: 'backport',
      published: true
    })
    expect(getReleaseInfo({ version: '2.9.0', registry })).deep.equals({
      distTag: 'latest',
      published: true
    })
    expect(getReleaseInfo({ version: '2.42.1-beta.0', registry })).deep.equals({
      distTag: 'beta',
      published: true
    })
  })

  it('accepts the matching tag', function () {
    const info = getReleaseInfo({
      version: '2.10.0',
      refType: 'tag',
      refName: 'v2.10.0',
      registry
    })
    expect(info.distTag).equals('latest')
  })

  it('refuses a different tag', function () {
    for (const refName of ['v9.9.9', '2.10.0', 'v2.10.0-beta.0', undefined]) {
      expect(() =>
        getReleaseInfo({ version: '2.10.0', refType: 'tag', refName, registry })
      ).throws(
        `The tag ${
          refName ?? ''
        } does not match the package.json version 2.10.0`
      )
    }
  })

  it('skips the tag check on a branch', function () {
    const info = getReleaseInfo({
      version: '2.10.0',
      refType: 'branch',
      refName: 'master',
      registry
    })
    expect(info.distTag).equals('latest')
  })

  it('refuses malformed versions', function () {
    for (const version of ['2.10', 'v2.10.0', '2.10.0-', '2.10.0+1', '']) {
      expect(() => getReleaseInfo({ version, registry })).throws(
        `"${version}" is not an x.y.z or x.y.z-prerelease version`
      )
    }
  })
})

const env = { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.10.0' }
const url = 'https://registry.npmjs.org/edge-core-js?write=true'

type Fetch = Parameters<typeof main>[0]['fetch']

function fakeFetch(body: string, status: number = 200): Fetch {
  return async () => ({
    json: async () => JSON.parse(body),
    ok: status === 200,
    status,
    text: async () => body
  })
}

const neverWrite = (): void => {
  throw new Error('Nothing should be written')
}

describe('releaseInfo main', function () {
  it('writes the lines the workflow reads', async function () {
    const urls: string[] = []
    const output: string[] = []
    await main({
      env,
      fetch: async url => {
        urls.push(url)
        return await fakeFetch(JSON.stringify(registry))(url)
      },
      version: '2.10.0',
      write: text => output.push(text)
    })
    expect(urls).deep.equals([url])
    expect(output.join('')).equals('dist-tag=latest\npublished=false\n')
  })

  it('writes a backport npm already has', async function () {
    const output: string[] = []
    await main({
      env: { ...env, GITHUB_REF_NAME: 'v2.8.0' },
      fetch: fakeFetch(JSON.stringify(registry)),
      version: '2.8.0',
      write: text => output.push(text)
    })
    expect(output.join('')).equals('dist-tag=backport\npublished=true\n')
  })

  it('refuses a tag that does not match', async function () {
    await expectRejection(
      main({
        env: { ...env, GITHUB_REF_NAME: 'v9.9.9' },
        fetch: fakeFetch(JSON.stringify(registry)),
        version: '2.10.0',
        write: neverWrite
      }),
      'Error: The tag v9.9.9 does not match the package.json version 2.10.0'
    )
  })

  it('rejects when the request fails', async function () {
    await expectRejection(
      main({
        env,
        fetch: async () => {
          throw new Error('Offline')
        },
        version: '2.10.0',
        write: neverWrite
      }),
      'Error: Offline'
    )
  })

  it('reports what the registry says when it returns an error', async function () {
    await expectRejection(
      main({
        env,
        fetch: fakeFetch('Slow down', 429),
        version: '2.10.0',
        write: neverWrite
      }),
      `Error: ${url} returned status 429: Slow down`
    )
  })

  it('refuses a registry reply with missing parts', async function () {
    const { versions } = registry
    const replies: Array<[unknown, string]> = [
      [{}, 'TypeError: Expected an object, got undefined at .dist-tags'],
      [
        { 'dist-tags': { beta: '2.42.1-beta.0' }, versions },
        'TypeError: Expected a string, got undefined at .dist-tags.latest'
      ],
      [
        { 'dist-tags': { latest: '2.9.0' } },
        'TypeError: Expected an object, got undefined at .versions'
      ]
    ]
    for (const [reply, message] of replies) {
      await expectRejection(
        main({
          env,
          fetch: fakeFetch(JSON.stringify(reply)),
          version: '2.10.0',
          write: neverWrite
        }),
        message
      )
    }
  })
})

describe('releaseInfo runMain', function () {
  it('leaves the exit code alone when it works', async function () {
    const process = {}
    await runMain({
      env,
      fetch: fakeFetch(JSON.stringify(registry)),
      logError: error => {
        throw error
      },
      process,
      version: '2.10.0',
      write: () => {}
    })
    expect(process).deep.equals({})
  })

  it('fails the process when main rejects', async function () {
    const errors: string[] = []
    const process = {}
    await runMain({
      env,
      fetch: async () => {
        throw new Error('Offline')
      },
      logError: error => errors.push(String(error)),
      process,
      version: '2.10.0',
      write: neverWrite
    })
    expect(process).deep.equals({ exitCode: 1 })
    expect(errors).deep.equals(['Error: Offline'])
  })
})
