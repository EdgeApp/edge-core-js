import type {
  Duration,
  NodeSelector,
  Setup,
  Stage,
  Tools
} from '@edge.app/mason-types'
import { createHash, createHmac } from 'node:crypto'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Packs this library for Edge's end-to-end runner. A run requested with
// `pack: true` checks out the requested commit, pins the deeper modules the
// composition names (`pins`, a JSON map of package to tarball URL) in every
// dependency section of package.json except peerDependencies, installs with
// lifecycle scripts off, builds, and packs. A pin is only ever another pack
// on balls.edge.app of the package it pins, or that package's own tarball on
// the npm registry, and `pinsIntegrity` carries each
// one's sha512, which the lockfile the install used must match before any
// build command runs. The tarball is named
// <package>-<version>-<commit8>[-p<pinsHash6>].tgz and uploaded to the Edge
// dev Space, served at https://balls.edge.app/<name>; a name already there is
// never uploaded again. The run's pack.json artifact (and the upload stage's
// return value) says what was packed: { url, sha512, version, commit, pins }.
//
// The work is two stages, so the Space key never reaches npm, the module's
// own scripts or a native toolchain: `build` declares no secret, and
// `upload` takes only the stashed tarball (no checkout) and alone declares
// DEV_SPACE, a value secret holding JSON { accessKeyId, secretAccessKey,
// bucket, region } for the Space. It signs its requests itself, so the key
// is never on a command line, and prints neither key field.
//
// A run without `pack` runs the repository's tests. Nothing is published to
// npm, and nothing builds on push: every run is requested.
//
// This file is one of nine copies, one in each library the runner packs, and
// Masonfile.test.ts beside it is the same in all of them. Only PACK, and
// what PACK alone uses, is a repository's own (zcash-native also imports
// Node's modules without `node:`, which its older types do not know). Change
// the rest in all nine. A repository that installs with yarn 1 refuses pins
// (refuseYarnPins).

/** How this repository installs and builds before `npm pack`. */
interface PackConfig {
  /** `yarn` for a repository with yarn.lock and no package-lock.json. */
  installer: 'npm' | 'yarn'
  /** Native modules build their binaries on a Mac; libraries on Linux. */
  native: boolean
  /** Commands run after the install, before the command check and `npm pack` (which runs prepare and prepack). */
  build: string[]
  /** What the build stage installs. */
  tools: Tools
  /** Directories put first on PATH for every build command; the shell expands them ($ANDROID_HOME). */
  path?: string[]
  /** Shell statements run before every build command (exports the shell must compute). */
  prelude?: string[]
  /** Commands the build needs on PATH, checked before `npm pack`. */
  commands?: string[]
  /** Environment for the install, build, pack and test commands (a larger Node heap). */
  env?: Record<string, string>
  /** Logs the module's own build writes (globs); their tails are printed when the pack fails. */
  failureLogs?: string[]
  /** The build stage's limit. */
  timeout: Duration
  /**
   * How long the build stage may print nothing before Mason stops it. A
   * native build is quiet while it compiles. Default 30m.
   */
  activityTimeout?: Duration
}

/** A JavaScript library: packed on a Linux node, where `npm pack` builds it. */
export const PACK: PackConfig = {
  installer: 'npm',
  native: false,
  build: [],
  tools: { node: '22' },
  timeout: '1h'
}

/**
 * Where the stages run: Macs for Xcode, Linux x64 for the rest. A node's
 * type says where it runs (on-prem or cloud), and the builder label marks a
 * machine that builds, which the Linux signing node is not. Mason tries a
 * list in order: a stage takes an on-prem machine before a cloud one.
 */
export const MAC: NodeSelector[] = [
  { type: 'on-prem', os: 'macos', arch: 'arm64', labels: ['builder'] },
  { type: 'cloud', os: 'macos', arch: 'arm64', labels: ['builder'] }
]
export const LINUX: NodeSelector[] = [
  { type: 'on-prem', os: 'linux', arch: 'x64', labels: ['builder'] },
  { type: 'cloud', os: 'linux', arch: 'x64', labels: ['builder'] }
]

/** The Edge dev Space's public address; objects go to the origin DEV_SPACE names. */
export const PUBLIC_BASE = 'https://balls.edge.app'
/** Where the build stage leaves the tarball and its record. */
const OUT = '.mason-pack'
const STASH = 'pack'

export function setup(m: Setup): void {
  m.apiVersion(1)
  m.workflow(
    'build',
    {
      triggers: [{ request: true }],
      // Mason starts this clock when the run is requested, queueing included,
      // so it leaves room for a busy builder on top of the longest build
      // stage (4h) and the upload.
      timeout: '12h',
      params: {
        pack: {
          type: 'boolean',
          default: false,
          description: 'Pack this commit and upload it to balls.edge.app'
        },
        pins: {
          type: 'text',
          default: '{}',
          description:
            PACK.installer === 'yarn'
              ? 'Not accepted: this repository installs with yarn 1, which cannot check a pin'
              : 'JSON map of package name to tarball URL, pinned before packing'
        },
        pinsIntegrity: {
          type: 'text',
          default: '{}',
          description:
            "JSON map of each pinned package to its tarball's sha512 integrity"
        }
      }
    },
    w => {
      if (m.params.pack === true) {
        w.stage('build', {
          on: PACK.native ? MAC : LINUX,
          tools: PACK.tools,
          timeout: PACK.timeout,
          activityTimeout: PACK.activityTimeout ?? '30m',
          run: packBuild
        })
        w.stage('upload', {
          on: LINUX,
          checkout: false,
          secrets: ['DEV_SPACE'],
          timeout: '30m',
          activityTimeout: '10m',
          // Safe to repeat: a name already in the Space is reused, never
          // replaced.
          retry: { attempts: 3, on: ['failed'] },
          run: packUpload
        })
      } else {
        w.stage('test', {
          on: LINUX,
          tools: { node: PACK.tools.node ?? '22' },
          timeout: '1h',
          activityTimeout: '20m',
          run: runTests
        })
      }
    }
  )
}

// ---- pins -----------------------------------------------------------------

/** Every dependency section a pin rewrites; peerDependencies keeps its range. */
export const PINNED_SECTIONS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies'
] as const

/** The `pins` param, checked: package names to https tarball URLs. */
export function parsePins(text: unknown): Record<string, string> {
  const raw = typeof text === 'string' && text.trim() !== '' ? text : '{}'
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('pins is not JSON')
  }
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('pins must be a JSON object of package name to URL')
  }
  const pins: Record<string, string> = {}
  for (const [name, url] of Object.entries(value)) {
    if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)) {
      throw new Error(`pins: ${name} is not a package name`)
    }
    if (typeof url !== 'string' || !pinUrl(name).test(url)) {
      throw new Error(
        `pins: ${name} must map to a pack of ${name}, ${PUBLIC_BASE}/${tarballBase(
          name
        )}-<version>-<commit8>[-p<pinsHash6>].tgz, or its npm registry tarball`
      )
    }
    pins[name] = url
  }
  return pins
}

/** Where npm serves a published version's tarball. */
export const NPM_REGISTRY = 'https://registry.npmjs.org'

/**
 * The URLs a pin of a package may name: a tarball this workflow packed from
 * that same package, served from balls.edge.app, or a published version of
 * it on the npm registry.
 */
export function pinUrl(name: string): RegExp {
  const escape = (text: string): string =>
    text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
  const version = '\\d+\\.\\d+\\.\\d+[0-9A-Za-z.+-]*'
  const pack = `${escape(PUBLIC_BASE)}/${escape(
    tarballBase(name)
  )}-${version}-[0-9a-f]{8}(-p[0-9a-f]{6})?\\.tgz`
  const published = `${escape(NPM_REGISTRY)}/${escape(name)}/-/${escape(
    name.replace(/^@[^/]+\//, '')
  )}-${version}\\.tgz`
  return new RegExp(`^(${pack}|${published})$`)
}

/**
 * The `pinsIntegrity` param, checked: npm's sha512 integrity for each pin,
 * and nothing else.
 */
export function parsePinsIntegrity(
  text: unknown,
  pins: Record<string, string>
): Record<string, string> {
  const raw = typeof text === 'string' && text.trim() !== '' ? text : '{}'
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('pinsIntegrity is not JSON')
  }
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      'pinsIntegrity must be a JSON object of package name to sha512'
    )
  }
  const sums: Record<string, string> = {}
  for (const [name, sum] of Object.entries(value)) {
    if (pins[name] == null) {
      throw new Error(`pinsIntegrity: ${name} is not pinned`)
    }
    if (typeof sum !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(sum)) {
      throw new Error(`pinsIntegrity: ${name} must map to a sha512- integrity`)
    }
    sums[name] = sum
  }
  for (const name of Object.keys(pins)) {
    if (sums[name] == null) {
      throw new Error(`pinsIntegrity has no sha512 for ${name}`)
    }
  }
  return sums
}

/**
 * Each tarball URL package-lock.json resolves to, with the integrities it
 * records for it: its packages, and a v1 lockfile's nested dependencies. A
 * yarn repository takes no pins (refuseYarnPins), so yarn.lock is never read.
 */
export function lockedIntegrities(lockfile: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  const add = (resolved: unknown, sum: unknown): void => {
    if (typeof resolved !== 'string') return
    const url = resolved.replace(/#.*$/, '')
    const list = out.get(url) ?? []
    list.push(typeof sum === 'string' ? sum : '')
    out.set(url, list)
  }
  const lock = JSON.parse(lockfile)
  for (const entry of Object.values<any>(lock.packages ?? {})) {
    add(entry?.resolved, entry?.integrity)
  }
  const walk = (deps: Record<string, any> | undefined): void => {
    for (const entry of Object.values<any>(deps ?? {})) {
      add(entry?.version, entry?.integrity)
      walk(entry?.dependencies)
    }
  }
  walk(lock.dependencies)
  return out
}

/**
 * Fails unless the lockfile resolves every pin to its URL, and every copy it
 * locks carries the pinned sha512, so the install used the bytes the
 * composition named.
 */
export function checkPinIntegrity(
  locked: Map<string, string[]>,
  pins: Record<string, string>,
  sums: Record<string, string>
): void {
  for (const [name, url] of Object.entries(sortedPins(pins))) {
    const found = locked.get(url)
    if (found == null || found.length === 0) {
      throw new Error(`pins: the lockfile does not resolve ${name} to ${url}`)
    }
    for (const sum of found) {
      const sha512 = sum.split(/\s+/).find(part => part.startsWith('sha512-'))
      if (sha512 !== sums[name]) {
        throw new Error(
          `pins: the lockfile locks ${url} as ${
            sha512 ?? 'no sha512'
          }, not the ${sums[name]} pinsIntegrity names`
        )
      }
    }
  }
}

/** The lockfile npm wrote. */
export async function readLockfile(workspace: string): Promise<string> {
  return await readFile(join(workspace, 'package-lock.json'), 'utf8')
}

/** The pins in a stable order, as the hash and pack.json carry them. */
export function sortedPins(
  pins: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of Object.keys(pins).sort(byCodeUnit)) out[name] = pins[name]
  return out
}

/** Code-unit order, so the runner and this file sort names alike. */
export function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** The first six hex digits of the SHA-256 of the sorted pins' JSON. */
export function pinsHash(pins: Record<string, string>): string {
  return createHash('sha256')
    .update(JSON.stringify(sortedPins(pins)))
    .digest('hex')
    .slice(0, 6)
}

/**
 * Rewrites each pinned package in every section that names it, except
 * peerDependencies. A pin no section names is a mistake in the composition.
 */
export function applyPins(
  pkg: Record<string, any>,
  pins: Record<string, string>
): Record<string, any> {
  const out = { ...pkg }
  for (const [name, url] of Object.entries(pins)) {
    let found = false
    for (const section of PINNED_SECTIONS) {
      const deps = out[section]
      if (deps == null || deps[name] == null) continue
      out[section] = { ...deps, [name]: url }
      found = true
    }
    if (!found) {
      throw new Error(
        `pins: ${String(
          pkg.name
        )} does not depend on ${name} outside peerDependencies`
      )
    }
  }
  return out
}

// ---- names ----------------------------------------------------------------

/** A package's name as its tarballs start: a scoped name's @ dropped, its / turned to -. */
export function tarballBase(name: string): string {
  return name.replace(/^@/, '').replace(/\//g, '-')
}

/**
 * <package>-<version>-<commit8>[-p<pinsHash6>].tgz, the package named as
 * tarballBase names it.
 */
export function tarballName(
  name: string,
  version: string,
  commit: string,
  pins: Record<string, string>
): string {
  if (!/^[0-9a-f]{8,40}$/.test(commit)) throw new Error(`bad commit ${commit}`)
  const base = tarballBase(name)
  const suffix = Object.keys(pins).length > 0 ? `-p${pinsHash(pins)}` : ''
  const out = `${base}-${version}-${commit.slice(0, 8)}${suffix}.tgz`
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*\.tgz$/.test(out)) {
    throw new Error(`bad tarball name ${out}`)
  }
  return out
}

/** npm's integrity form: sha512-<base64>. */
export function integrity(data: Uint8Array): string {
  return `sha512-${createHash('sha512').update(data).digest('base64')}`
}

// ---- the stages -----------------------------------------------------------

/**
 * What the build stage hands the upload stage. A type rather than an
 * interface, so it is the Json a stage may return.
 */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions
export type PackBuild = {
  name: string
  version: string
  commit: string
  pins: Record<string, string>
  sha512: string
}

/** The environment every command gets: the config's, no git hooks, a CI build. */
export function buildEnv(): Record<string, string> {
  return { ...PACK.env, HUSKY: '0', CI: 'true' }
}

/**
 * Fails when a yarn repository is given pins. Yarn 1 locks a tarball URL with
 * its sha1 and no integrity line, so a pin's sha512 has nothing to be checked
 * against.
 */
export function refuseYarnPins(
  pins: Record<string, string>,
  installer: 'npm' | 'yarn' = PACK.installer
): void {
  if (installer === 'yarn' && Object.keys(pins).length > 0) {
    throw new Error(
      'pins: this repository installs with yarn 1, whose lockfile records no sha512 for a tarball URL to check a pin against, so its pack takes no pins'
    )
  }
}

/** The install that fits the lockfile, refreshed first when pins changed package.json. */
export function installCommands(pinned: boolean): string[] {
  if (PACK.installer === 'yarn') {
    // refuseYarnPins keeps pins away from a yarn install.
    return [
      'npx --yes yarn@1.22.22 install --frozen-lockfile --ignore-scripts --non-interactive'
    ]
  }
  return pinned
    ? [
        'npm install --package-lock-only --ignore-scripts --no-audit --no-fund',
        'npm ci --ignore-scripts --no-audit --no-fund'
      ]
    : ['npm ci --ignore-scripts --no-audit --no-fund']
}

/**
 * A command after the config's prelude, with its directories first on PATH,
 * as the shell expands them.
 */
export function withPath(
  cmd: string,
  dirs: string[] = PACK.path ?? [],
  prelude: string[] = PACK.prelude ?? []
): string {
  const path = dirs.length > 0 ? [`export PATH="${dirs.join(':')}:$PATH"`] : []
  return [...prelude, ...path, cmd].join('; ')
}

/**
 * Checks that each command the build needs is on PATH, so a Mac missing any
 * fails at once, naming every one missing, rather than deep inside a native
 * build. Mason installs Homebrew packages from the stage's tools.brew; this
 * installs nothing.
 */
export async function ensureCommands(
  ctx: Stage,
  env: Record<string, string>,
  commands: string[] = PACK.commands ?? []
): Promise<void> {
  const missing: string[] = []
  for (const cmd of commands) {
    const opts = { env, allowFailure: true, quiet: true }
    if ((await ctx.sh(withPath(`command -v ${cmd}`), opts)).code !== 0) {
      missing.push(cmd)
    }
  }
  if (missing.length > 0) {
    const verb = missing.length === 1 ? 'is' : 'are'
    throw new Error(
      `the build needs ${missing.join(', ')}, which ${verb} not on PATH`
    )
  }
}

/**
 * Prints the last lines of each log the module's build wrote, since a native
 * build leaves the real error in its own files on the node.
 */
export async function printFailureLogs(
  ctx: Stage,
  globs: string[] = PACK.failureLogs ?? []
): Promise<void> {
  for (const glob of globs) {
    await ctx.sh(
      `for f in ${glob}; do [ -f "$f" ] && { echo "== $f"; tail -n 80 "$f"; }; done; true`,
      { allowFailure: true }
    )
  }
}

/**
 * Fails unless the tarball holds package.json's main, so a pack whose build
 * never ran (prepare skipped, say) is never uploaded.
 */
export async function checkPackedMain(
  ctx: Stage,
  pkg: Record<string, any>,
  tarball: string
): Promise<void> {
  if (typeof pkg.main !== 'string' || pkg.main === '') return
  const main = pkg.main.replace(/^\.\//, '')
  const result = await ctx.sh(`tar -tzf ${tarball} 'package/${main}'`, {
    allowFailure: true,
    quiet: true
  })
  if (result.code !== 0) {
    const said = result.stderr.trim()
    throw new Error(
      `the tarball has no readable ${main}, package.json's main${
        said === '' ? '' : `: ${said}`
      }`
    )
  }
}

export async function packBuild(ctx: Stage): Promise<PackBuild> {
  const pins = parsePins(ctx.run.params.pins)
  refuseYarnPins(pins)
  const sums = parsePinsIntegrity(ctx.run.params.pinsIntegrity, pins)
  const pkgPath = join(ctx.workspace, 'package.json')
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'))
  const pinned = Object.keys(pins).length > 0
  if (pinned) {
    const next = applyPins(pkg, pins)
    await writeFile(pkgPath, JSON.stringify(next, null, 2) + '\n')
    for (const [name, url] of Object.entries(sortedPins(pins))) {
      ctx.log.info(`pinned ${name} to ${url}`)
    }
  }
  const env = buildEnv()
  await ctx.log.section('install', async () => {
    for (const cmd of installCommands(pinned)) await ctx.sh(cmd, { env })
  })
  // The install ran no scripts; nothing the pins brought in has run yet.
  if (pinned) {
    checkPinIntegrity(
      lockedIntegrities(await readLockfile(ctx.workspace)),
      pins,
      sums
    )
    ctx.log.info('every pin matches its pinsIntegrity in the lockfile')
  }
  // The build commands come first, so one can provide a command (a link to
  // the NDK's llvm-objcopy) before the check looks for it.
  await ctx.log.section('build', async () => {
    for (const cmd of PACK.build) await ctx.sh(withPath(cmd), { env })
    await ensureCommands(ctx, env)
  })
  const out = join(ctx.workspace, OUT)
  await mkdir(out, { recursive: true })
  await ctx.log.section('pack', async () => {
    try {
      // prepare and prepack build the library, and an npmrc on the builder
      // may turn scripts off, which npm pack would obey without an error.
      await ctx.sh(
        withPath(`npm pack --ignore-scripts=false --pack-destination ${OUT}`),
        { env }
      )
    } catch (error) {
      await printFailureLogs(ctx)
      throw error
    }
  })
  const packed = (await readdir(out)).filter(f => f.endsWith('.tgz'))
  if (packed.length !== 1) {
    throw new Error(`npm pack left ${packed.length} tarballs in ${OUT}`)
  }
  await checkPackedMain(ctx, pkg, `${OUT}/${packed[0]}`)
  const name = tarballName(pkg.name, pkg.version, ctx.run.commit, pins)
  await rename(join(out, packed[0]), join(out, name))
  const result: PackBuild = {
    name,
    version: pkg.version,
    commit: ctx.run.commit,
    pins: sortedPins(pins),
    sha512: integrity(await readFile(join(out, name)))
  }
  await writeFile(
    join(out, 'build.json'),
    JSON.stringify(result, null, 2) + '\n'
  )
  await ctx.stash(STASH, [`${OUT}/${name}`, `${OUT}/build.json`])
  ctx.describe(`packed ${name}`)
  return result
}

/** The pack record: what consumers pin. A type, so it is Json too. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions
export type PackJson = {
  url: string
  sha512: string
  version: string
  commit: string
  pins: Record<string, string>
  uploaded: boolean
}

export async function packUpload(
  ctx: Stage,
  http: typeof fetch = fetch
): Promise<PackJson> {
  await ctx.unstash(STASH)
  const dir = join(ctx.workspace, OUT)
  const build: PackBuild = JSON.parse(
    await readFile(join(dir, 'build.json'), 'utf8')
  )
  const data = await readFile(join(dir, build.name))
  if (integrity(data) !== build.sha512) {
    throw new Error(`${build.name} changed between the stages`)
  }
  const key = spaceKey(ctx.secret('DEV_SPACE'))
  const origin = `https://${key.bucket}.${key.region}.digitaloceanspaces.com`
  const url = `${PUBLIC_BASE}/${build.name}`

  let uploaded = false
  let sha512 = build.sha512
  // Signed, so a missing object answers 404 rather than an anonymous 403.
  const head = await http(`${origin}/${build.name}`, {
    method: 'HEAD',
    headers: signedRequest(
      key,
      'HEAD',
      build.name,
      new Uint8Array(),
      new Date()
    )
  })
  if (head.status === 200) {
    // Never overwrite a name: record what is already served under it.
    ctx.log.info(`${build.name} is already in the Space; not uploading`)
    const got = await http(url)
    if (got.status !== 200) {
      throw new Error(
        `GET ${url} answered ${got.status}${await spaceErrorCode(got)}`
      )
    }
    sha512 = integrity(new Uint8Array(await got.arrayBuffer()))
  } else if (head.status === 404) {
    const headers = signedRequest(key, 'PUT', build.name, data, new Date())
    const put = await http(`${origin}/${build.name}`, {
      method: 'PUT',
      headers,
      body: data
    })
    if (put.status !== 200) {
      throw new Error(
        `upload of ${build.name} answered ${put.status}${await spaceErrorCode(
          put
        )}`
      )
    }
    uploaded = true
    ctx.log.info(`uploaded ${url}`)
  } else {
    const code = await refusalCode(http, key, origin, build.name, head.status)
    throw new Error(`HEAD ${build.name} answered ${head.status}${code}`)
  }

  const pack: PackJson = {
    url,
    sha512,
    version: build.version,
    commit: build.commit,
    pins: build.pins,
    uploaded
  }
  await writeFile(
    join(ctx.workspace, 'pack.json'),
    JSON.stringify(pack, null, 2) + '\n'
  )
  await ctx.artifacts.save('pack.json', 'pack.json', { kind: 'data' })
  ctx.describe(`${uploaded ? 'uploaded' : 'reused'} ${build.name}`)
  return pack
}

export async function runTests(ctx: Stage): Promise<void> {
  const env = buildEnv()
  for (const cmd of installCommands(false)) await ctx.sh(cmd, { env })
  // The install ran no scripts, so apply the repository's patch-package
  // patches, as its own prepare would, before the tests.
  if ((await readdir(ctx.workspace)).includes('patches')) {
    await ctx.sh('npx --no-install patch-package', { env })
  }
  await ctx.sh(
    PACK.installer === 'yarn' ? 'npx --yes yarn@1.22.22 test' : 'npm test',
    { env }
  )
}

// ---- the Space ------------------------------------------------------------

/**
 * The S3 error code a refusal's XML body names (` (AccessDenied)`), or
 * nothing. Only the <Code> element is kept: a signature error's body also
 * carries the access key id.
 */
export async function spaceErrorCode(
  response: Pick<Response, 'text'>
): Promise<string> {
  let body = ''
  try {
    body = await response.text()
  } catch {
    // The status is the error; an unreadable body must not replace it.
    return ''
  }
  const code = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(body)?.[1]
  return code == null ? '' : ` (${code})`
}

/**
 * Why the Space refused a HEAD, whose answer has no body to say: the error
 * code of the same request made as a GET, or nothing when the GET answers
 * another status, whose code is about something else (a 503 that has passed,
 * then NoSuchKey for a name not uploaded yet).
 */
async function refusalCode(
  http: typeof fetch,
  key: SpaceKey,
  origin: string,
  name: string,
  status: number
): Promise<string> {
  const headers = signedRequest(key, 'GET', name, new Uint8Array(), new Date())
  try {
    const got = await http(`${origin}/${name}`, { headers })
    return got.status === status ? await spaceErrorCode(got) : ''
  } catch {
    // The HEAD's status is the error; this only adds to it.
    return ''
  }
}

export interface SpaceKey {
  accessKeyId: string
  secretAccessKey: string
  bucket: string
  region: string
}

/** DEV_SPACE's JSON, checked: the key, and the Space's bucket and region. */
export function spaceKey(text: string): SpaceKey {
  let value: any
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('DEV_SPACE is not JSON')
  }
  const { accessKeyId, secretAccessKey } = value ?? {}
  if (typeof accessKeyId !== 'string' || typeof secretAccessKey !== 'string') {
    throw new Error('DEV_SPACE needs accessKeyId and secretAccessKey')
  }
  const { bucket, region } = value
  if (typeof bucket !== 'string' || typeof region !== 'string') {
    throw new Error('DEV_SPACE needs bucket and region')
  }
  if (!/^[a-z0-9.-]+$/.test(bucket) || !/^[a-z0-9-]+$/.test(region)) {
    throw new Error('DEV_SPACE has a bad bucket or region')
  }
  return { accessKeyId, secretAccessKey, bucket, region }
}

/**
 * The headers of a request for one object, signed with AWS SigV4. A PUT
 * stores it world-readable.
 */
export function signedRequest(
  key: SpaceKey,
  method: 'GET' | 'HEAD' | 'PUT',
  name: string,
  body: Uint8Array,
  now: Date
): Record<string, string> {
  const headers: Record<string, string> = {
    host: `${key.bucket}.${key.region}.digitaloceanspaces.com`,
    'x-amz-content-sha256': createHash('sha256').update(body).digest('hex'),
    'x-amz-date': amzDate(now)
  }
  if (method === 'PUT') {
    // Set explicitly: a .tgz stored with a guessed Content-Encoding: gzip is
    // gunzipped in transit by the CDN, and npm then rejects it.
    headers['content-type'] = 'application/octet-stream'
    headers['x-amz-acl'] = 'public-read'
  }
  // host is signed, and fetch sends it from the URL.
  const { host, ...sent } = headers
  return {
    ...sent,
    authorization: sigV4Authorization({
      method,
      path: `/${name}`,
      headers,
      region: key.region,
      accessKeyId: key.accessKeyId,
      secretAccessKey: key.secretAccessKey
    })
  }
}

/** 20130524T000000Z */
export function amzDate(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}

/** S3's URI encoding of one path segment. */
function encodeSegment(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

/**
 * The Authorization header of an S3 request with no query string. Every
 * header given is signed, and `x-amz-date` and `x-amz-content-sha256` must
 * be among them.
 */
export function sigV4Authorization(request: {
  method: string
  path: string
  headers: Record<string, string>
  region: string
  accessKeyId: string
  secretAccessKey: string
}): string {
  const { method, path, region, accessKeyId, secretAccessKey } = request
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(request.headers)) {
    headers[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ')
  }
  const date = headers['x-amz-date']
  const payload = headers['x-amz-content-sha256']
  if (date == null || payload == null) {
    throw new Error('sign x-amz-date and x-amz-content-sha256')
  }
  const names = Object.keys(headers).sort(byCodeUnit)
  const canonical = [
    method,
    path.split('/').map(encodeSegment).join('/'),
    '',
    ...names.map(n => `${n}:${headers[n]}`),
    '',
    names.join(';'),
    payload
  ].join('\n')
  const scope = `${date.slice(0, 8)}/${region}/s3/aws4_request`
  const toSign = [
    'AWS4-HMAC-SHA256',
    date,
    scope,
    createHash('sha256').update(canonical).digest('hex')
  ].join('\n')
  const hmac = (k: string | Buffer, s: string): Buffer =>
    createHmac('sha256', k).update(s).digest()
  let signing = hmac(`AWS4${secretAccessKey}`, date.slice(0, 8))
  for (const part of [region, 's3', 'aws4_request']) {
    signing = hmac(signing, part)
  }
  const signature = createHmac('sha256', signing).update(toSign).digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(
    ';'
  )}, Signature=${signature}`
}
