import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import {
  LINUX,
  MAC,
  PACK,
  applyPins,
  checkPackedMain,
  checkPinIntegrity,
  ensureCommands,
  installCommands,
  integrity,
  lockedIntegrities,
  packBuild,
  packUpload,
  parsePins,
  parsePinsIntegrity,
  pinUrl,
  pinsHash,
  printFailureLogs,
  refuseYarnPins,
  runTests,
  setup,
  sigV4Authorization,
  signedRequest,
  spaceErrorCode,
  spaceKey,
  tarballName,
  withPath
} from './Masonfile'

const COMMIT = '3fa9c2d1e0b4a5c6d7e8f90123456789abcdef01'
const KEY = {
  accessKeyId: 'DO00FIXTUREACCESSKEY',
  secretAccessKey: 'fixtureSecretAccessKeyValue0123456789abcdef'
}
const DEV_SPACE = JSON.stringify({
  ...KEY,
  bucket: 'fixture-bucket',
  region: 'fixture-1'
})

type Call = [string, ...any[]]

/** A pin, and its tarball's integrity. */
const PIN_URL = 'https://balls.edge.app/zcash-native-0.1.2-0123abcd.tgz'
const PIN_SUM = integrity(Buffer.from('pinned tarball'))

/** The package-lock.json npm writes, locking each URL to its integrity. */
function lockfileOf(locked: Record<string, string>): string {
  const packages: Record<string, unknown> = { '': { name: 'edge-fixture' } }
  Object.entries(locked).forEach(([url, sum], i) => {
    packages[`node_modules/dep${i}`] = { resolved: url, integrity: sum }
  })
  return JSON.stringify({ lockfileVersion: 3, packages })
}

/** A recording `Setup` for one set of params. */
function recordSetup(
  params: Record<string, unknown>
): {
  calls: Call[]
  m: any
} {
  const calls: Call[] = []
  const m = {
    branch: 'paul/masonPack',
    params,
    apiVersion: (...args: unknown[]) => calls.push(['apiVersion', ...args]),
    workflow: (name: string, options: unknown, declare: (w: any) => void) => {
      calls.push(['workflow', name, options])
      declare({
        stage: (...args: unknown[]) => calls.push(['stage', ...args])
      })
    }
  }
  return { calls, m }
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})

/** A checkout with a package.json, and a recording `Stage` on it. */
function recordStage(opts: {
  pkg?: Record<string, any>
  pins?: string
  pinsIntegrity?: string
  lockfile?: string
  secrets?: Record<string, string>
}): { ctx: any; calls: Call[]; logs: string[]; root: string } {
  const root = mkdtempSync(join(tmpdir(), 'masonfile-'))
  roots.push(root)
  const pkg = opts.pkg ?? {
    name: 'edge-fixture',
    version: '1.2.3',
    dependencies: { 'edge-sync-client': '^0.2.9', other: '1.0.0' },
    devDependencies: { 'zcash-native': '0.1.1' },
    peerDependencies: { 'zcash-native': '^0.1.1' },
    optionalDependencies: { 'zcash-native': '0.1.1' }
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg, null, 2))
  if (opts.lockfile != null) {
    writeFileSync(
      join(root, PACK.installer === 'yarn' ? 'yarn.lock' : 'package-lock.json'),
      opts.lockfile
    )
  }
  const calls: Call[] = []
  const logs: string[] = []
  const secrets = opts.secrets ?? {}
  const ctx = {
    workspace: root,
    run: {
      commit: COMMIT,
      params: {
        pack: true,
        pins: opts.pins ?? '{}',
        pinsIntegrity: opts.pinsIntegrity ?? '{}'
      }
    },
    log: {
      info: (s: string) => logs.push(s),
      warn: (s: string) => logs.push(s),
      error: (s: string) => logs.push(s),
      section: async (title: string, body: () => Promise<unknown>) => {
        logs.push(`## ${title}`)
        return await body()
      }
    },
    sh: async (cmd: string, options: any) => {
      calls.push(['sh', cmd, options])
      logs.push(`$ ${cmd}`)
      const m = /npm pack .*--pack-destination (\S+)$/.exec(cmd)
      if (m != null) {
        writeFileSync(
          join(root, m[1], 'edge-fixture-1.2.3.tgz'),
          'tarball bytes'
        )
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    secret: (name: string) => {
      calls.push(['secret', name])
      if (secrets[name] == null) throw new Error(`${name} not declared`)
      return secrets[name]
    },
    stash: async (...args: unknown[]) => calls.push(['stash', ...args]),
    unstash: async (...args: unknown[]) => calls.push(['unstash', ...args]),
    artifacts: {
      save: async (...args: unknown[]) => calls.push(['artifact', ...args])
    },
    describe: (s: string) => logs.push(s)
  }
  return { ctx, calls, logs, root }
}

/** A recording fetch: answers by method from `answers`. */
function recordFetch(
  answers: Record<string, { status: number; body?: string }>
): {
  http: any
  requests: Array<{
    url: string
    method: string
    headers: Record<string, string>
  }>
} {
  const requests: Array<{
    url: string
    method: string
    headers: Record<string, string>
  }> = []
  const http = async (url: string, init: any = {}) => {
    const method = init.method ?? 'GET'
    requests.push({ url, method, headers: init.headers ?? {} })
    const answer = answers[method] ?? { status: 500 }
    const body = Buffer.from(answer.body ?? '')
    return {
      status: answer.status,
      text: async () => answer.body ?? '',
      arrayBuffer: async () =>
        body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
    }
  }
  return { http, requests }
}

describe('Masonfile setup', () => {
  it('runs the tests on request when not packing', () => {
    const { calls, m } = recordSetup({ pack: false, pins: '{}' })
    setup(m)
    assert.deepEqual(calls[0], ['apiVersion', 1])
    const [, name, options] = calls[1]
    assert.equal(name, 'build')
    assert.deepEqual(options.triggers, [{ request: true }])
    assert.equal(options.timeout, '12h')
    assert.deepEqual(options.params.pack, {
      type: 'boolean',
      default: false,
      description: 'Pack this commit and upload it to balls.edge.app'
    })
    assert.equal(options.params.pins.type, 'text')
    assert.equal(options.params.pins.default, '{}')
    assert.equal(options.params.pinsIntegrity.type, 'text')
    assert.equal(options.params.pinsIntegrity.default, '{}')
    const stages = calls.filter(c => c[0] === 'stage')
    assert.deepEqual(
      stages.map(c => c[1]),
      ['test']
    )
    assert.deepEqual(stages[0][2].on, LINUX)
    assert.equal(stages[0][2].secrets, undefined)
  })

  it('builds where the module builds, and uploads with DEV_SPACE alone', () => {
    const { calls, m } = recordSetup({ pack: true, pins: '{}' })
    setup(m)
    const stages = calls.filter(c => c[0] === 'stage')
    assert.deepEqual(
      stages.map(c => c[1]),
      ['build', 'upload']
    )
    const build = stages[0][2]
    assert.deepEqual(build.on, PACK.native ? MAC : LINUX)
    // A library's every stage is on a Linux builder alone.
    if (!PACK.native) {
      for (const [, , options] of stages) assert.deepEqual(options.on, LINUX)
    }
    assert.deepEqual(build.tools, PACK.tools)
    assert.equal(build.secrets, undefined)
    assert.equal(build.run.name, 'packBuild')
    const upload = stages[1][2]
    assert.deepEqual(upload.secrets, ['DEV_SPACE'])
    assert.equal(upload.checkout, false)
    // The upload takes a Linux builder, never a Mac or the signing node.
    assert.deepEqual(upload.on, LINUX)
    assert.deepEqual(upload.retry, { attempts: 3, on: ['failed'] })
    assert.equal(build.activityTimeout, PACK.native ? '2h' : '30m')
    assert.equal(upload.run.name, 'packUpload')
  })

  it('asks for builders, on-prem before cloud, Linux on x64 alone', () => {
    const builder = (type: string, os: string, arch: string): object => ({
      type,
      os,
      arch,
      labels: ['builder']
    })
    assert.deepEqual(MAC, [
      builder('on-prem', 'macos', 'arm64'),
      builder('cloud', 'macos', 'arm64')
    ])
    assert.deepEqual(LINUX, [
      builder('on-prem', 'linux', 'x64'),
      builder('cloud', 'linux', 'x64')
    ])
  })
})

describe('this repository', () => {
  const here = __dirname
  it('installs with the tool its lockfile needs', () => {
    const yarn =
      existsSync(join(here, 'yarn.lock')) &&
      !existsSync(join(here, 'package-lock.json'))
    assert.equal(PACK.installer, yarn ? 'yarn' : 'npm')
  })

  it('builds natives on a Mac with the Rust the repository pins', () => {
    const toolchain = join(here, 'rust/rust-toolchain.toml')
    if (existsSync(toolchain)) {
      const channel = /channel\s*=\s*"([^"]+)"/.exec(
        readFileSync(toolchain, 'utf8')
      )
      assert.equal(PACK.tools.rust, channel?.[1])
    }
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    const natives = ['react-native-monero', 'react-native-zano', 'zcash-native']
    assert.equal(PACK.native, natives.includes(pkg.name))
  })

  it('checks every download against a pinned SHA-256', () => {
    for (const cmd of PACK.build) {
      for (const m of cmd.matchAll(/curl [^&|]*?(\S+)\.(zip|tar\.\w+)\b/g)) {
        const file = `${m[1].split('/').pop() ?? ''}.${m[2]}`
        assert.match(
          cmd,
          new RegExp(
            `echo "[0-9a-f]{64}  [^"]*${file.replace(
              /[.]/g,
              '\\.'
            )}" \\| shasum -a 256 -c -`
          ),
          `${file} is checked before use`
        )
      }
    }
  })

  it("sets git-lfs's filters when the build needs git-lfs", () => {
    const env = PACK.env ?? {}
    const count = Number(env.GIT_CONFIG_COUNT ?? '0')
    const config: Record<string, string> = {}
    for (let i = 0; i < count; ++i) {
      config[env[`GIT_CONFIG_KEY_${i}`]] = env[`GIT_CONFIG_VALUE_${i}`]
    }
    assert.equal(env[`GIT_CONFIG_KEY_${count}`], undefined)
    if (!(PACK.commands ?? []).includes('git-lfs')) return
    assert.equal(config['filter.lfs.clean'], 'git-lfs clean -- %f')
    assert.equal(config['filter.lfs.smudge'], 'git-lfs smudge -- %f')
    assert.equal(config['filter.lfs.required'], 'true')
  })

  it('builds react-native-monero and zcash-native with Xcode 26, which their iOS targets need', () => {
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    if (pkg.name === 'react-native-monero') {
      assert.equal(PACK.tools.xcode, '>=26 <27')
      // Host compiles use that Xcode's macOS SDK, not a newer one's.
      assert.ok(
        (PACK.prelude ?? []).includes(
          'export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"'
        )
      )
    } else if (pkg.name === 'zcash-native') {
      // A libzcash.a built with Xcode 27 fails the app's iOS link.
      assert.equal(PACK.tools.xcode, '>=26 <27')
    } else if (PACK.native) {
      assert.equal(PACK.tools.xcode, '>=26')
    } else {
      assert.equal(PACK.tools.xcode, undefined)
    }
  })

  it('names only scripts the repository has', () => {
    const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8'))
    for (const cmd of PACK.build) {
      for (const m of cmd.matchAll(/npm run ([\w:-]+)/g)) {
        assert.ok(pkg.scripts?.[m[1]] != null, `${m[1]} is in package.json`)
      }
    }
  })
})

describe('pins', () => {
  it('parses a map of names to https tarballs', () => {
    assert.deepEqual(parsePins(''), {})
    assert.deepEqual(parsePins(undefined), {})
    const scoped = 'https://balls.edge.app/scope-a-b-1.0.0-rc.1-0123abcd.tgz'
    assert.deepEqual(parsePins(JSON.stringify({ '@scope/a-b': scoped })), {
      '@scope/a-b': scoped
    })
    assert.throws(() => parsePins('{'), /not JSON/)
    assert.throws(() => parsePins('[]'), /JSON object/)
    assert.throws(() => parsePins('null'), /JSON object/)
    assert.throws(
      () => parsePins('{"Bad Name":"https://x/y.tgz"}'),
      /package name/
    )
    assert.throws(() => parsePins('{"a":3}'), /must map to a pack of a/)
  })

  it('takes only a pack of the same package on balls.edge.app', () => {
    const ok = [
      'https://balls.edge.app/zcash-native-0.1.2-0123abcd.tgz',
      'https://balls.edge.app/zcash-native-0.1.2-0123abcd-pa1b2c3.tgz',
      'https://balls.edge.app/zcash-native-1.0.0-rc.1-0123abcd.tgz',
      'https://registry.npmjs.org/zcash-native/-/zcash-native-0.1.1.tgz'
    ]
    for (const url of ok) assert.ok(pinUrl('zcash-native').test(url), url)
    assert.ok(
      pinUrl('@scope/a-b').test(
        'https://registry.npmjs.org/@scope/a-b/-/a-b-1.0.0.tgz'
      )
    )
    const refused = [
      'http://balls.edge.app/zcash-native-0.1.2-0123abcd.tgz',
      'https://evil.example/zcash-native-0.1.2-0123abcd.tgz',
      'https://balls.edge.app.evil.example/zcash-native-0.1.2-0123abcd.tgz',
      'https://ballsxedge.app/zcash-native-0.1.2-0123abcd.tgz',
      'https://balls.edge.app/rollup-4.0.0-0123abcd.tgz',
      'https://balls.edge.app/zcash-native-js-0.1.2-0123abcd.tgz',
      'https://balls.edge.app/sub/zcash-native-0.1.2-0123abcd.tgz',
      'https://balls.edge.app/zcash-native-0.1.2-0123abc.tgz',
      'https://balls.edge.app/zcash-native-0.1.2-0123abcd-pXYZ.tgz',
      'https://balls.edge.app/zcash-native-0.1.2-0123abcd.tgz?x=1',
      'https://registry.npmjs.org/rollup/-/rollup-4.0.0.tgz',
      'https://registry.npmjs.org/zcash-native/-/rollup-4.0.0.tgz',
      'https://registry.npmjs.org.evil.example/zcash-native/-/zcash-native-0.1.1.tgz'
    ]
    for (const url of refused) {
      assert.throws(
        () => parsePins(JSON.stringify({ 'zcash-native': url })),
        /must map to a pack of zcash-native/,
        url
      )
    }
  })

  it("takes a sha512 for each pin, and only the pins'", () => {
    const pins = { 'zcash-native': PIN_URL }
    assert.deepEqual(parsePinsIntegrity('', {}), {})
    assert.deepEqual(
      parsePinsIntegrity(JSON.stringify({ 'zcash-native': PIN_SUM }), pins),
      { 'zcash-native': PIN_SUM }
    )
    assert.throws(
      () => parsePinsIntegrity('{}', pins),
      /no sha512 for zcash-native/
    )
    assert.throws(
      () => parsePinsIntegrity(JSON.stringify({ other: PIN_SUM }), pins),
      /other is not pinned/
    )
    assert.throws(
      () =>
        parsePinsIntegrity(
          JSON.stringify({ 'zcash-native': 'sha1-abc' }),
          pins
        ),
      /sha512- integrity/
    )
    assert.throws(() => parsePinsIntegrity('{', pins), /not JSON/)
  })

  it('checks every locked copy of a pin against its sha512', () => {
    const pins = { 'zcash-native': PIN_URL }
    const sums = { 'zcash-native': PIN_SUM }
    const check = (locked: Record<string, string>): void =>
      checkPinIntegrity(lockedIntegrities(lockfileOf(locked)), pins, sums)
    check({ [PIN_URL]: PIN_SUM })
    assert.throws(() => check({}), /does not resolve zcash-native/)
    assert.throws(
      () => check({ [PIN_URL]: integrity(Buffer.from('other bytes')) }),
      /not the sha512-/
    )
    // A copy locked under npm's v1 form counts too.
    const v1 = JSON.stringify({
      lockfileVersion: 1,
      dependencies: {
        a: {
          version: '1.0.0',
          dependencies: {
            'zcash-native': { version: PIN_URL, integrity: 'sha1-x' }
          }
        }
      }
    })
    assert.throws(
      () => checkPinIntegrity(lockedIntegrities(v1), pins, sums),
      /no sha512/
    )
  })

  it('rewrites every section but peerDependencies', () => {
    const url = 'https://balls.edge.app/zcash-native-0.1.2-0123abcd.tgz'
    const pkg = {
      name: 'consumer',
      dependencies: { 'zcash-native': '0.1.1', a: '1' },
      devDependencies: { 'zcash-native': '0.1.1' },
      peerDependencies: { 'zcash-native': '^0.1.1' },
      optionalDependencies: { 'zcash-native': '0.1.1' }
    }
    const out = applyPins(pkg, { 'zcash-native': url })
    assert.equal(out.dependencies['zcash-native'], url)
    assert.equal(out.devDependencies['zcash-native'], url)
    assert.equal(out.optionalDependencies['zcash-native'], url)
    assert.equal(out.peerDependencies['zcash-native'], '^0.1.1')
    assert.equal(out.dependencies.a, '1')
    // The input is left as it was.
    assert.equal(pkg.dependencies['zcash-native'], '0.1.1')
  })

  it('refuses a pin no section but peerDependencies names', () => {
    assert.throws(
      () =>
        applyPins(
          { name: 'consumer', peerDependencies: { x: '1' } },
          { x: 'https://balls.edge.app/x.tgz' }
        ),
      /consumer does not depend on x/
    )
  })

  it('hashes the pins in any order', () => {
    const a = { a: 'https://x/a.tgz', b: 'https://x/b.tgz' }
    const b = { b: 'https://x/b.tgz', a: 'https://x/a.tgz' }
    assert.equal(pinsHash(a), pinsHash(b))
    assert.match(pinsHash(a), /^[0-9a-f]{6}$/)
    assert.notEqual(pinsHash(a), pinsHash({ a: 'https://x/a.tgz' }))
    const expected = createHash('sha256')
      .update(JSON.stringify({ a: 'https://x/a.tgz', b: 'https://x/b.tgz' }))
      .digest('hex')
      .slice(0, 6)
    assert.equal(pinsHash(b), expected)
  })
})

describe('tarball names', () => {
  it('follows <package>-<version>-<commit8>[-p<pinsHash6>].tgz', () => {
    assert.equal(
      tarballName('edge-core-js', '2.55.1', COMMIT, {}),
      'edge-core-js-2.55.1-3fa9c2d1.tgz'
    )
    const pins = { 'edge-sync-client': 'https://balls.edge.app/s.tgz' }
    assert.equal(
      tarballName('edge-core-js', '2.55.1', COMMIT, pins),
      `edge-core-js-2.55.1-3fa9c2d1-p${pinsHash(pins)}.tgz`
    )
    assert.equal(
      tarballName('@edge/thing', '1.0.0-rc.1', COMMIT, {}),
      'edge-thing-1.0.0-rc.1-3fa9c2d1.tgz'
    )
    assert.throws(() => tarballName('x', '1.0.0', 'HEAD', {}), /bad commit/)
    assert.throws(() => tarballName('x', '1.0.0 x', COMMIT, {}), /bad tarball/)
  })
})

describe('installs', () => {
  it('keeps the lockfile unless pins changed package.json', () => {
    const plain = installCommands(false)
    const pinned = installCommands(true)
    if (PACK.installer === 'yarn') {
      // A yarn repository takes no pins, so it always keeps the lockfile.
      assert.deepEqual(pinned, plain)
      assert.match(
        plain[0],
        /yarn@1\.\d+\.\d+ install --frozen-lockfile --ignore-scripts/
      )
    } else {
      assert.deepEqual(plain, ['npm ci --ignore-scripts --no-audit --no-fund'])
      assert.match(
        pinned[0],
        /^npm install --package-lock-only --ignore-scripts/
      )
      assert.equal(pinned[1], plain[0])
    }
  })
})

describe('the build stage', () => {
  it('refuses pins in a yarn repository before it installs', async () => {
    const pins = { 'zcash-native': PIN_URL }
    assert.throws(() => refuseYarnPins(pins, 'yarn'), /installs with yarn 1/)
    refuseYarnPins(pins, 'npm')
    refuseYarnPins({}, 'yarn')
    if (PACK.installer !== 'yarn') return
    const { ctx, calls } = recordStage({
      pins: JSON.stringify(pins),
      pinsIntegrity: JSON.stringify({ 'zcash-native': PIN_SUM })
    })
    await assert.rejects(packBuild(ctx), /installs with yarn 1/)
    assert.equal(calls.filter(c => c[0] === 'sh').length, 0)
  })

  it('pins, installs, builds, packs and stashes the named tarball', async () => {
    // A yarn repository takes no pins; the rest of the stage is the same.
    const pinned = PACK.installer === 'npm'
    const pins: Record<string, string> = pinned
      ? { 'zcash-native': PIN_URL }
      : {}
    const { ctx, calls, logs, root } = recordStage({
      pins: JSON.stringify(pins),
      pinsIntegrity: JSON.stringify(pinned ? { 'zcash-native': PIN_SUM } : {}),
      lockfile: lockfileOf({ [PIN_URL]: PIN_SUM })
    })
    const result = await packBuild(ctx)
    if (pinned) {
      assert.ok(
        logs.indexOf('every pin matches its pinsIntegrity in the lockfile') <
          logs.indexOf('## build')
      )
      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
      assert.equal(pkg.dependencies.other, '1.0.0')
      assert.equal(pkg.devDependencies['zcash-native'], PIN_URL)
      assert.equal(pkg.optionalDependencies['zcash-native'], PIN_URL)
      assert.equal(pkg.peerDependencies['zcash-native'], '^0.1.1')
    }

    const commands = calls
      .filter(c => c[0] === 'sh' && !c[1].includes('command -v'))
      .map(c => c[1])
    assert.deepEqual(commands, [
      ...installCommands(pinned),
      ...PACK.build.map(cmd => withPath(cmd)),
      withPath('npm pack --ignore-scripts=false --pack-destination .mason-pack')
    ])
    for (const [, , options] of calls.filter(c => c[0] === 'sh')) {
      assert.equal(options.env.HUSKY, '0')
      assert.equal(options.env.DEV_SPACE, undefined)
    }
    assert.equal(
      calls.some(c => c[0] === 'secret'),
      false
    )

    const name = pinned
      ? `edge-fixture-1.2.3-3fa9c2d1-p${pinsHash(pins)}.tgz`
      : 'edge-fixture-1.2.3-3fa9c2d1.tgz'
    assert.equal(result.name, name)
    assert.equal(result.version, '1.2.3')
    assert.equal(result.commit, COMMIT)
    assert.deepEqual(result.pins, pins)
    assert.equal(result.sha512, integrity(Buffer.from('tarball bytes')))
    assert.ok(existsSync(join(root, '.mason-pack', name)))
    const stash = calls.find(c => c[0] === 'stash')
    assert.deepEqual(stash, [
      'stash',
      'pack',
      [`.mason-pack/${name}`, '.mason-pack/build.json']
    ])
    assert.deepEqual(
      JSON.parse(readFileSync(join(root, '.mason-pack/build.json'), 'utf8')),
      result
    )
  })

  it("stashes nothing when the tarball lacks package.json's main", async () => {
    const { ctx, calls } = recordStage({
      pkg: { name: 'edge-fixture', version: '1.2.3', main: 'lib/index.js' }
    })
    const sh = ctx.sh
    ctx.sh = async (cmd: string, options: any) => {
      const result = await sh(cmd, options)
      return cmd.startsWith('tar -tzf ')
        ? { code: 1, stdout: '', stderr: 'tar: not found in archive\n' }
        : result
    }
    await assert.rejects(
      packBuild(ctx),
      /no readable lib\/index.js, package.json's main: tar: not found in archive$/
    )
    assert.ok(
      calls.some(
        c =>
          c[1] ===
          "tar -tzf .mason-pack/edge-fixture-1.2.3.tgz 'package/lib/index.js'"
      )
    )
    assert.equal(
      calls.some(c => c[0] === 'stash'),
      false
    )
  })

  it('builds nothing when a pin does not match its sha512', async t => {
    if (PACK.installer === 'yarn')
      return t.skip('a yarn repository takes no pins')
    const { ctx, calls } = recordStage({
      pins: JSON.stringify({ 'zcash-native': PIN_URL }),
      pinsIntegrity: JSON.stringify({ 'zcash-native': PIN_SUM }),
      lockfile: lockfileOf({ [PIN_URL]: integrity(Buffer.from('swapped')) })
    })
    await assert.rejects(packBuild(ctx), /not the sha512-/)
    const commands = calls.filter(c => c[0] === 'sh').map(c => c[1])
    assert.deepEqual(commands, installCommands(true))
  })

  it('installs nothing for a pin without its sha512', async t => {
    if (PACK.installer === 'yarn')
      return t.skip('a yarn repository takes no pins')
    const { ctx, calls } = recordStage({
      pins: JSON.stringify({ 'zcash-native': PIN_URL })
    })
    await assert.rejects(packBuild(ctx), /no sha512 for zcash-native/)
    assert.equal(calls.filter(c => c[0] === 'sh').length, 0)
  })

  it('leaves package.json alone without pins', async () => {
    const { ctx, root } = recordStage({})
    const before = readFileSync(join(root, 'package.json'), 'utf8')
    const result = await packBuild(ctx)
    assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), before)
    assert.equal(result.name, 'edge-fixture-1.2.3-3fa9c2d1.tgz')
  })

  it("prints the module's build logs when the pack fails", async () => {
    const { ctx, calls } = recordStage({})
    const sh = ctx.sh
    ctx.sh = async (cmd: string, options: any) => {
      if (cmd.includes('npm pack')) throw new Error('pack failed')
      return await sh(cmd, options)
    }
    await assert.rejects(packBuild(ctx), /pack failed/)
    const tails = calls.filter(
      c => c[0] === 'sh' && String(c[1]).includes('tail -n 80')
    )
    assert.equal(tails.length, (PACK.failureLogs ?? []).length)
    for (const [, , options] of tails) assert.equal(options.allowFailure, true)

    const seen: Call[] = []
    const fake: any = {
      sh: async (...args: unknown[]) => {
        seen.push(['sh', ...args])
        return { code: 0, stdout: '', stderr: '' }
      }
    }
    await printFailureLogs(fake, ['tmp/logs/*.log'])
    assert.match(
      String(seen[0][1]),
      /^for f in tmp\/logs\/\*\.log; do .*tail -n 80/
    )
  })

  it('fails when npm pack leaves no single tarball', async () => {
    const { ctx } = recordStage({})
    ctx.sh = async () => ({ code: 0, stdout: '', stderr: '' })
    await assert.rejects(packBuild(ctx), /left 0 tarballs/)
  })
})

describe('build commands', () => {
  it('puts the config directories first on PATH', () => {
    assert.equal(withPath('make', [], []), 'make')
    assert.equal(
      withPath('make', ['$ANDROID_HOME/cmake/3.22.1/bin', '/x'], []),
      'export PATH="$ANDROID_HOME/cmake/3.22.1/bin:/x:$PATH"; make'
    )
    assert.equal(
      withPath('make', ['/x'], ['export A="$(b)"']),
      'export A="$(b)"; export PATH="/x:$PATH"; make'
    )
  })

  it('checks each command the build needs, installing none', async () => {
    const run = (missing: string[]) => {
      const seen: string[] = []
      const ctx: any = {
        sh: async (cmd: string) => {
          seen.push(cmd)
          const absent = missing.some(m => cmd.endsWith(`command -v ${m}`))
          return { code: absent ? 1 : 0, stdout: '', stderr: '' }
        }
      }
      return { ctx, seen }
    }
    const found = run([])
    await ensureCommands(found.ctx, {}, ['cmake', 'llvm-objcopy'])
    assert.equal(found.seen.length, 2)
    assert.ok(found.seen.every(cmd => cmd.includes('command -v ')))

    const missing = run(['autoreconf'])
    await assert.rejects(
      ensureCommands(missing.ctx, {}, ['cmake', 'autoreconf', 'automake']),
      /the build needs autoreconf, which is not on PATH/
    )
    assert.equal(missing.seen.length, 3)

    const several = run(['autoreconf', 'automake'])
    await assert.rejects(
      ensureCommands(several.ctx, {}, ['cmake', 'autoreconf', 'automake']),
      /the build needs autoreconf, automake, which are not on PATH/
    )
  })

  it("fails a pack whose tarball lacks package.json's main", async () => {
    const answer = (code: number) => {
      const seen: string[] = []
      const ctx: any = {
        sh: async (cmd: string) => {
          seen.push(cmd)
          return { code, stdout: '', stderr: '' }
        }
      }
      return { ctx, seen }
    }
    const held = answer(0)
    await checkPackedMain(held.ctx, { main: './lib/index.js' }, 'out/a.tgz')
    assert.deepEqual(held.seen, ["tar -tzf out/a.tgz 'package/lib/index.js'"])
    const lacking = answer(1)
    await assert.rejects(
      checkPackedMain(lacking.ctx, { main: 'lib/index.js' }, 'out/a.tgz'),
      /the tarball has no readable lib\/index.js, package.json's main$/
    )
    const none = answer(1)
    await checkPackedMain(none.ctx, {}, 'out/a.tgz')
    assert.deepEqual(none.seen, [])
  })
})

describe('the test stage', () => {
  it('installs without scripts and runs the tests', async () => {
    const { ctx, calls } = recordStage({})
    await runTests(ctx)
    const commands = calls.filter(c => c[0] === 'sh').map(c => c[1])
    assert.deepEqual(commands, [
      ...installCommands(false),
      PACK.installer === 'yarn' ? 'npx --yes yarn@1.22.22 test' : 'npm test'
    ])
    for (const [, , options] of calls.filter(c => c[0] === 'sh')) {
      assert.equal(options.env.HUSKY, '0')
    }
    assert.equal(
      calls.some(c => c[0] === 'secret'),
      false
    )
  })

  it('applies the patches a scripted install would', async () => {
    const { ctx, calls, root } = recordStage({})
    mkdirSync(join(root, 'patches'))
    await runTests(ctx)
    const commands = calls.filter(c => c[0] === 'sh').map(c => c[1])
    assert.equal(
      commands[commands.length - 2],
      'npx --no-install patch-package'
    )
  })
})

/** A build stage's output in a fresh checkout, as the upload stage unstashes it. */
function stashed(root: string, bytes = 'tarball bytes'): string {
  const name = 'edge-fixture-1.2.3-3fa9c2d1.tgz'
  mkdirSync(join(root, '.mason-pack'), { recursive: true })
  writeFileSync(join(root, '.mason-pack', name), bytes)
  writeFileSync(
    join(root, '.mason-pack/build.json'),
    JSON.stringify({
      name,
      version: '1.2.3',
      commit: COMMIT,
      pins: {},
      sha512: integrity(Buffer.from('tarball bytes'))
    })
  )
  return name
}

/** Everything a run would show: its log, its description, its pack.json. */
function shown(logs: string[], root: string): string {
  const pack = existsSync(join(root, 'pack.json'))
    ? readFileSync(join(root, 'pack.json'), 'utf8')
    : ''
  return [...logs, pack].join('\n')
}

describe('the upload stage', () => {
  it('uploads a new name world-readable and records pack.json', async () => {
    const { ctx, calls, logs, root } = recordStage({
      secrets: { DEV_SPACE }
    })
    const name = stashed(root)
    const { http, requests } = recordFetch({
      HEAD: { status: 404 },
      PUT: { status: 200 }
    })
    const pack = await packUpload(ctx, http)
    assert.deepEqual(
      requests.map(r => `${r.method} ${r.url}`),
      [
        `HEAD https://fixture-bucket.fixture-1.digitaloceanspaces.com/${name}`,
        `PUT https://fixture-bucket.fixture-1.digitaloceanspaces.com/${name}`
      ]
    )
    const put = requests[1].headers
    assert.equal(put['x-amz-acl'], 'public-read')
    assert.equal(put['content-type'], 'application/octet-stream')
    assert.match(
      put.authorization,
      /^AWS4-HMAC-SHA256 Credential=DO00FIXTUREACCESSKEY\/\d{8}\/fixture-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-acl;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
    )
    assert.equal(put.host, undefined)
    assert.match(
      requests[0].headers.authorization,
      /SignedHeaders=host;x-amz-content-sha256;x-amz-date,/
    )
    assert.deepEqual(pack, {
      url: `https://balls.edge.app/${name}`,
      sha512: integrity(Buffer.from('tarball bytes')),
      version: '1.2.3',
      commit: COMMIT,
      pins: {},
      uploaded: true
    })
    assert.deepEqual(
      JSON.parse(readFileSync(join(root, 'pack.json'), 'utf8')),
      pack
    )
    assert.deepEqual(
      calls.find(c => c[0] === 'artifact'),
      ['artifact', 'pack.json', 'pack.json', { kind: 'data' }]
    )
    assert.deepEqual(
      calls.filter(c => c[0] === 'secret'),
      [['secret', 'DEV_SPACE']]
    )
    const text = shown(logs, root)
    assert.equal(text.includes(KEY.accessKeyId), false)
    assert.equal(text.includes(KEY.secretAccessKey), false)
  })

  it('never uploads over an existing name, and records what it serves', async () => {
    const { ctx, logs, root } = recordStage({ secrets: { DEV_SPACE } })
    const name = stashed(root)
    const { http, requests } = recordFetch({
      HEAD: { status: 200 },
      GET: { status: 200, body: 'the bytes already served' }
    })
    const pack = await packUpload(ctx, http)
    assert.deepEqual(
      requests.map(r => r.method),
      ['HEAD', 'GET']
    )
    assert.equal(requests[1].url, `https://balls.edge.app/${name}`)
    assert.equal(pack.uploaded, false)
    assert.equal(
      pack.sha512,
      integrity(Buffer.from('the bytes already served'))
    )
    assert.ok(logs.some(l => l.includes('not uploading')))
  })

  it("names the Space's error code, and never the key it echoes", async () => {
    const body = `<Error><Code>SignatureDoesNotMatch</Code><AWSAccessKeyId>${KEY.accessKeyId}</AWSAccessKeyId></Error>`
    const refused = { status: 403, body }
    const cases: Array<
      [Record<string, { status: number; body?: string }>, RegExp]
    > = [
      // A HEAD's answer has no body, so a signed GET asks for the code:
      [{ HEAD: { status: 403 }, GET: refused }, /^HEAD /],
      [{ HEAD: { status: 404 }, PUT: refused }, /^upload of /],
      [{ HEAD: { status: 200 }, GET: refused }, /^GET /]
    ]
    for (const [answers, start] of cases) {
      const { ctx, root } = recordStage({ secrets: { DEV_SPACE } })
      stashed(root)
      const { http } = recordFetch(answers)
      const error: Error = await packUpload(ctx, http).then(
        () => assert.fail('resolved'),
        (error: Error) => error
      )
      assert.match(error.message, start)
      assert.match(error.message, /answered 403 \(SignatureDoesNotMatch\)$/)
      assert.equal(error.message.includes(KEY.accessKeyId), false)
    }
  })

  it('asks for the code of a refused HEAD at the same object, signed', async () => {
    const { ctx, root } = recordStage({ secrets: { DEV_SPACE } })
    stashed(root)
    const { http, requests } = recordFetch({ HEAD: { status: 403 } })
    await assert.rejects(packUpload(ctx, http), /answered 403$/)
    assert.deepEqual(
      requests.map(r => r.method),
      ['HEAD', 'GET']
    )
    assert.equal(requests[1].url, requests[0].url)
    assert.match(requests[1].headers.authorization, /^AWS4-HMAC-SHA256 /)
  })

  it('leaves out the code when the GET answers another status than the HEAD', async () => {
    const { ctx, root } = recordStage({ secrets: { DEV_SPACE } })
    stashed(root)
    const { http } = recordFetch({
      HEAD: { status: 503 },
      GET: { status: 404, body: '<Error><Code>NoSuchKey</Code></Error>' }
    })
    await assert.rejects(packUpload(ctx, http), /^Error: HEAD .* answered 503$/)
  })

  it('keeps the status when the body gives no code or cannot be read', async () => {
    assert.equal(
      await spaceErrorCode({ text: async () => '<Code>bad code!</Code>' }),
      ''
    )
    assert.equal(
      await spaceErrorCode({
        text: async () => {
          throw new Error('connection reset')
        }
      }),
      ''
    )
  })

  it('fails without leaking the key when the Space refuses', async () => {
    const cases: Array<Record<string, { status: number }>> = [
      { HEAD: { status: 403 } },
      { HEAD: { status: 404 }, PUT: { status: 403 } },
      { HEAD: { status: 200 }, GET: { status: 404 } }
    ]
    for (const answers of cases) {
      const { ctx, logs, root } = recordStage({ secrets: { DEV_SPACE } })
      stashed(root)
      const { http } = recordFetch(answers)
      const error: Error = await packUpload(ctx, http).then(
        () => assert.fail('resolved'),
        (e: Error) => e
      )
      assert.match(error.message, /answered (403|404)/)
      const text = shown(logs, root) + error.message
      assert.equal(text.includes(KEY.accessKeyId), false)
      assert.equal(text.includes(KEY.secretAccessKey), false)
    }
  })

  it('refuses a tarball that changed between the stages', async () => {
    const { ctx, root } = recordStage({ secrets: { DEV_SPACE } })
    stashed(root, 'other bytes')
    const { http } = recordFetch({})
    await assert.rejects(packUpload(ctx, http), /changed between the stages/)
  })
})

describe('the Space key', () => {
  it('reads the key, bucket and region from DEV_SPACE alone', () => {
    const space = { bucket: 'fixture-bucket', region: 'fixture-1' }
    assert.deepEqual(spaceKey(DEV_SPACE), { ...KEY, ...space })
    for (const bad of [
      'nope',
      '{}',
      'null',
      '{"accessKeyId":1}',
      JSON.stringify(KEY),
      JSON.stringify({ ...KEY, bucket: 'fixture-bucket' }),
      JSON.stringify({ ...KEY, region: 'fixture-1' })
    ]) {
      let message = ''
      try {
        spaceKey(bad)
      } catch (error) {
        message = (error as Error).message
      }
      assert.match(message, /DEV_SPACE/)
    }
    assert.throws(
      () =>
        spaceKey(JSON.stringify({ ...KEY, ...space, bucket: 'Bad Bucket' })),
      /bad bucket/
    )
  })

  it('signs as AWS SigV4 does (AWS S3 examples)', () => {
    const k = {
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'
    }
    assert.match(
      sigV4Authorization({
        ...k,
        method: 'GET',
        path: '/test.txt',
        headers: {
          Host: 'examplebucket.s3.amazonaws.com',
          Range: 'bytes=0-9',
          'x-amz-content-sha256':
            'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          'x-amz-date': '20130524T000000Z'
        }
      }),
      /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/
    )
    assert.match(
      sigV4Authorization({
        ...k,
        method: 'PUT',
        path: '/test$file.text',
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          date: 'Fri, 24 May 2013 00:00:00 GMT',
          'x-amz-storage-class': 'REDUCED_REDUNDANCY',
          'x-amz-content-sha256':
            '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072',
          'x-amz-date': '20130524T000000Z'
        }
      }),
      /Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd$/
    )
    assert.throws(
      () =>
        sigV4Authorization({ ...k, method: 'GET', path: '/x', headers: {} }),
      /x-amz-date/
    )
  })

  it('dates its requests in the x-amz-date form', () => {
    const headers = signedRequest(
      { ...KEY, bucket: 'fixture-bucket', region: 'fixture-1' },
      'HEAD',
      'x.tgz',
      new Uint8Array(),
      new Date('2026-11-30T19:50:04.123Z')
    )
    assert.equal(headers['x-amz-date'], '20261130T195004Z')
    assert.equal(
      headers['x-amz-content-sha256'],
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
    assert.match(
      headers.authorization,
      /Credential=DO00FIXTUREACCESSKEY\/20261130\/fixture-1\/s3\/aws4_request/
    )
    assert.equal(headers['x-amz-acl'], undefined)
  })
})
