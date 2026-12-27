import { expect } from 'chai'
import { describe, it } from 'mocha'

import { getReleaseInfo, main } from '../../scripts/releaseInfo'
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

describe('releaseInfo main', function () {
  const env = { GITHUB_REF_TYPE: 'tag', GITHUB_REF_NAME: 'v2.10.0' }
  const neverWrite = (): void => {
    throw new Error('Nothing should be written')
  }

  it('writes the lines the workflow reads', async function () {
    const urls: string[] = []
    const output: string[] = []
    await main({
      env,
      fetch: async url => {
        urls.push(url)
        return { json: async () => registry, ok: true, status: 200 }
      },
      version: '2.10.0',
      write: text => output.push(text)
    })
    expect(urls).deep.equals([
      'https://registry.npmjs.org/edge-core-js?write=true'
    ])
    expect(output.join('')).equals('dist-tag=latest\npublished=false\n')
  })

  it('writes a backport npm already has', async function () {
    const output: string[] = []
    await main({
      env: { ...env, GITHUB_REF_NAME: 'v2.8.0' },
      fetch: async () => ({
        json: async () => registry,
        ok: true,
        status: 200
      }),
      version: '2.8.0',
      write: text => output.push(text)
    })
    expect(output.join('')).equals('dist-tag=backport\npublished=true\n')
  })

  it('refuses a tag that does not match', async function () {
    await expectRejection(
      main({
        env: { ...env, GITHUB_REF_NAME: 'v9.9.9' },
        fetch: async () => ({
          json: async () => registry,
          ok: true,
          status: 200
        }),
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

  it('rejects when the registry returns an error', async function () {
    await expectRejection(
      main({
        env,
        fetch: async () => ({ json: async () => ({}), ok: false, status: 500 }),
        version: '2.10.0',
        write: neverWrite
      }),
      'Error: https://registry.npmjs.org/edge-core-js?write=true returned status 500'
    )
  })
})
