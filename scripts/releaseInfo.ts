// Tells the npm-publish workflow how to stage the version in package.json.
// Prints `dist-tag=` and `published=` lines for $GITHUB_OUTPUT.

import { asJSON, asObject, asString, asUnknown } from 'cleaners'
import { readFileSync } from 'fs'
import { join } from 'path'

// The plain URL comes from a cache, and can be 5 minutes old. npm's own client
// adds `write=true` to skip that cache when it is about to change a package:
const REGISTRY_URL = 'https://registry.npmjs.org/edge-core-js?write=true'

const asPackageJson = asJSON(asObject({ version: asString }))
const packageJson = asPackageJson(
  readFileSync(join(__dirname, '../package.json'), 'utf8')
)

const asRegistryInfo = asObject({
  'dist-tags': asObject({ latest: asString }),
  versions: asObject(asUnknown)
})
type RegistryInfo = ReturnType<typeof asRegistryInfo>

export interface ReleaseInfo {
  distTag: 'backport' | 'beta' | 'latest'
  published: boolean
}

interface FetchResponse {
  json: () => Promise<unknown>
  ok: boolean
  status: number
  text: () => Promise<string>
}

interface MainOptions {
  env: { [name: string]: string | undefined }
  fetch: (url: string) => Promise<FetchResponse>
  version: string
  write: (text: string) => void
}

interface ParsedVersion {
  numbers: number[]
  prerelease: boolean
}

function parseVersion(version: string): ParsedVersion {
  const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/.exec(version)
  if (match == null) {
    throw new Error(`"${version}" is not an x.y.z or x.y.z-prerelease version`)
  }
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] != null
  }
}

function isHigher(a: number[], b: number[]): boolean {
  const index = a.findIndex((number, i) => number !== b[i])
  return index >= 0 && a[index] > b[index]
}

/**
 * Picks the npm dist-tag, and checks whether the version is already published.
 * A version that is staged but not approved does not count as published.
 * Throws if the version is malformed, or if a pushed tag does not match it.
 */
export function getReleaseInfo(opts: {
  version: string
  refType?: string
  refName?: string
  registry: RegistryInfo
}): ReleaseInfo {
  const { version, refType, refName = '', registry } = opts

  const { numbers, prerelease } = parseVersion(version)
  if (refType === 'tag' && refName !== `v${version}`) {
    throw new Error(
      `The tag ${refName} does not match the package.json version ${version}`
    )
  }

  const latest = parseVersion(registry['dist-tags'].latest)
  const published = Object.keys(registry.versions).includes(version)
  if (prerelease) return { distTag: 'beta', published }

  // npm's current latest is not a backport of itself:
  const isBackport = isHigher(latest.numbers, numbers)
  return { distTag: isBackport ? 'backport' : 'latest', published }
}

/**
 * Looks the package up on npm, and writes the workflow's output lines.
 */
export async function main(opts: MainOptions): Promise<void> {
  const { env, fetch, version, write } = opts

  const response = await fetch(REGISTRY_URL)
  if (!response.ok) {
    const text = await response.text()
    throw new Error(
      `${REGISTRY_URL} returned status ${response.status}: ${text}`
    )
  }
  const { distTag, published } = getReleaseInfo({
    version,
    refType: env.GITHUB_REF_TYPE,
    refName: env.GITHUB_REF_NAME,
    registry: asRegistryInfo(await response.json())
  })
  write(`dist-tag=${distTag}\npublished=${String(published)}\n`)
}

/**
 * Runs `main`, and makes the process fail if it rejects. If the process exited
 * with 0, the workflow would skip the publish job and still pass.
 */
export async function runMain(
  opts: MainOptions & {
    logError: (error: unknown) => void
    process: { exitCode?: number | string | null }
  }
): Promise<void> {
  try {
    await main(opts)
  } catch (error: unknown) {
    opts.process.exitCode = 1
    opts.logError(error)
  }
}

if (require.main === module) {
  // `runMain` handles its own errors:
  // eslint-disable-next-line @typescript-eslint/no-floating-promises
  runMain({
    env: process.env,
    fetch,
    logError: error => console.error(error),
    process,
    version: packageJson.version,
    write: text => process.stdout.write(text)
  })
}
