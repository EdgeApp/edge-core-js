import { expect } from 'chai'
import { existsSync, readdirSync, readFileSync } from 'fs'
import { describe, it } from 'mocha'
import { dirname, join, relative } from 'path'
import { transform } from 'sucrase'

import { damageDatabases } from '../../../src/io/react-native/damage-databases'

const rootDir = join(__dirname, '../../..')
const javaDir = 'android/src/main/java/app/edge/reactnative/core'
const marker = 'EDGE-CORE-TEST-DAMAGED-DATABASE'
const refusal = 'Database damage is not in this build'

function read(path: string): string {
  return readFileSync(join(rootDir, path), 'utf8')
}

function listFiles(path: string, extensions: RegExp): string[] {
  return readdirSync(join(rootDir, path), { recursive: true })
    .map(file => join(path, String(file)))
    .filter(file => extensions.test(file))
}

describe('damageDatabases', function () {
  function fakeModule(reply: unknown): {
    calls: string[]
    damageAccountDatabases: (mode: string) => Promise<unknown>
  } {
    const calls: string[] = []
    return {
      calls,
      async damageAccountDatabases(mode) {
        calls.push(mode)
        if (reply instanceof Error) throw reply
        return reply
      }
    }
  }

  async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
    return await promise.then(
      () => {
        throw new Error('Expected a rejection')
      },
      error => error
    )
  }

  it('passes each mode to the native module', async function () {
    const native = fakeModule({ files: 2, marked: 1 })
    for (const mode of ['header', 'pages', 'check'] as const) {
      expect(await damageDatabases(native, mode)).deep.equals({
        files: 2,
        marked: 1
      })
    }
    expect(native.calls).deep.equals(['header', 'pages', 'check'])
  })

  it('refuses an unknown mode without calling native', async function () {
    const native = fakeModule({ files: 0, marked: 0 })
    const mode: any = 'everything'
    const error = await rejectionOf(damageDatabases(native, mode))
    expect(error).instanceOf(TypeError)
    expect(native.calls).deep.equals([])
  })

  it('refuses a malformed reply', async function () {
    const native = fakeModule({ files: 1 })
    const error = await rejectionOf(damageDatabases(native, 'check'))
    expect(error).instanceOf(TypeError)
  })

  it('passes a native rejection through', async function () {
    const native = fakeModule(new Error(refusal))
    const error = await rejectionOf(damageDatabases(native, 'check'))
    expect(String(error)).equals(`Error: ${refusal}`)
  })
})

/**
 * Damaging a user's databases must be impossible in a production build, and
 * out of reach of a plugin in any build. No unit test runs the native code,
 * so these read it.
 */
describe('database damage containment', function () {
  /** What follows an opening brace, up to the one that matches it. */
  function readBlock(text: string, start: number): string {
    const open = text.indexOf('{', start)
    let depth = 0
    for (let i = open; i < text.length; ++i) {
      if (text[i] === '{') ++depth
      if (text[i] === '}' && --depth === 0) return text.slice(open + 1, i)
    }
    throw new Error('Unbalanced braces')
  }

  it('compiles the Android bodies only under the flag', function () {
    const java = read(`${javaDir}/DatabaseDamage.java`)
    const guard = 'if (BuildConfig.EDGE_CORE_TESTING) {'
    const methods = [...java.matchAll(/^ {2}(?:private )?static [^=;]*?\(/gm)]
    expect(methods.length).equals(5)

    for (const { 0: name, index = 0 } of methods) {
      const body = readBlock(java, index)
      const at = body.indexOf(guard)
      expect(at, `${name} has no guard`).not.equals(-1)

      // Outside the guard there is only an empty answer, or the refusal:
      const outside =
        body.slice(0, at) +
        body.slice(at + guard.length + readBlock(body, at).length + 1)
      for (const line of outside.split('\n').map(line => line.trim())) {
        if (line === '') continue
        expect(line).matches(
          /^(List<File> out = new ArrayList<>\(\);|return (out|false|new byte\[0\]);|throw new UnsupportedOperationException\("Database damage is not in this build"\);)$/
        )
      }
      expect(outside).does.not.include(marker)
    }

    // The compiler would keep a field, whether or not anything reads it:
    expect(java).does.not.match(/static final/)
    expect(java.split(marker).length).equals(2)
  })

  it('compiles the iOS bodies only under the flag', function () {
    const swift = read('ios/EdgeCoreModule.swift')
    let inside = ''
    let outside = ''
    let guarded = false
    for (const line of swift.split('\n')) {
      const directive = line.trim()
      if (directive === '#if EDGE_CORE_TESTING') guarded = true
      else if (directive === '#else' || directive === '#endif') guarded = false
      else if (guarded) inside += line + '\n'
      else outside += line + '\n'
    }
    expect(inside).includes(marker)
    expect(inside).includes('enum DatabaseDamage')
    expect(outside).includes(refusal)
    expect(outside).does.not.include(marker)
    expect(outside).does.not.include('DatabaseDamage.')
    expect(outside).does.not.match(/\.write\(|replaceSubrange/)
  })

  it('keeps the marker and the class out of every other source', function () {
    const sources = [
      ...listFiles('android/src/main/java', /\.java$/),
      ...listFiles('android/src/main/cpp', /edge-[^/]*\.[ch]$/),
      ...listFiles('ios', /\.(swift|m|h)$/),
      ...listFiles('src', /\.tsx?$/)
    ]
    const filesWith = (text: string): string[] =>
      sources.filter(file => read(file).includes(text))

    expect(filesWith(marker)).has.members([
      `${javaDir}/DatabaseDamage.java`,
      'ios/EdgeCoreModule.swift'
    ])
    expect(filesWith('DatabaseDamage.')).has.members([
      `${javaDir}/EdgeCoreModule.java`,
      'ios/EdgeCoreModule.swift'
    ])

    // In particular, not in the bridge the WebView calls:
    expect(filesWith('damageAccountDatabases')).has.members([
      `${javaDir}/EdgeCoreModule.java`,
      'ios/EdgeCoreModule.m',
      'ios/EdgeCoreModule.swift',
      'src/io/react-native/damage-databases.ts',
      'src/libs.d.ts',
      'src/react-native.tsx',
      'src/types/exports.ts'
    ])
  })

  it('is off unless the app turns it on', function () {
    expect(read('android/build.gradle')).includes(
      `buildConfigField "boolean", "EDGE_CORE_TESTING", "\${safeExtGet('edgeCoreTesting', false)}"`
    )
    expect(read('edge-core-js.podspec')).does.not.include('EDGE_CORE_TESTING')
  })

  it('is not in the code the WebView loads', function () {
    // Follows the imports that are left once the types are gone:
    const reached = new Set<string>()
    const visit = (file: string): void => {
      if (reached.has(file)) return
      reached.add(file)
      const { code } = transform(readFileSync(file, 'utf8'), {
        transforms: ['typescript', 'jsx', 'imports'],
        filePath: file
      })
      for (const [, path] of code.matchAll(/require\(['"](\.[^'"]*)['"]\)/g)) {
        const base = join(dirname(file), path)
        const found = ['', '.ts', '.tsx', '/index.ts']
          .map(suffix => base + suffix)
          .find(path => /\.tsx?$/.test(path) && existsSync(path))
        if (found == null) throw new Error(`Cannot find ${path} from ${file}`)
        visit(found)
      }
    }
    visit(join(rootDir, 'src/io/react-native/react-native-worker.ts'))
    const files = [...reached].map(file => relative(rootDir, file))

    // Proof that the walk works:
    expect(files).includes('src/io/react-native/native-bridge.ts')
    expect(files).includes('src/core/db/account-database.ts')

    expect(files).does.not.include('src/io/react-native/damage-databases.ts')
    expect(files).does.not.include('src/react-native.tsx')
  })
})
