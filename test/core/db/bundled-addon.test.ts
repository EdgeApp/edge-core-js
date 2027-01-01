import { expect } from 'chai'
import { execFileSync } from 'child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'fs'
import { describe, it } from 'mocha'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * The addon has to load from the *built* bundle, not only from source.
 *
 * Everything else in this suite runs the TypeScript through sucrase, so it
 * reads the addon from `src/io/node`. A consumer reads it from `lib/node`,
 * one directory shallower -- and a relative path that works from one resolves
 * outside the package from the other, silently, leaving every SQL feature
 * switched off with no error anywhere. That is how this was found: by a
 * plugin, not by a test.
 *
 * It runs in a child process because loading the bundle beside the source
 * registers the same yaob names twice.
 */
describe('bundled addon', function () {
  it('loads from the built bundle', function () {
    const bundle = join(__dirname, '../../../lib/node/index.js')
    if (!existsSync(bundle)) {
      // `npm run prepare` has not run yet. `npm run verify` builds first.
      this.skip()
      return
    }

    const out = execFileSync(
      process.execPath,
      [
        '-e',
        `require(${JSON.stringify(bundle)})
           .makeMemoryTxDatabase({
             walletId: Buffer.alloc(32, 0x11).toString('base64'),
             pluginId: 'bitcoin'
           })
           .then(db => db.getTxs())
           .then(txs => console.log('ok ' + String(txs.length)))
           .catch(error => {
             console.log('failed', error.message)
             process.exit(1)
           })`
      ],
      { encoding: 'utf8' }
    )
    expect(out.trim()).equals('ok 0')
  })
})

/**
 * Installing the package must not depend on a compiler.
 *
 * npm compiles any package with a `binding.gyp` and fails the install when it
 * cannot, unless the package has an `install` script of its own.
 */
describe('addon install script', function () {
  /** Runs the script in a package of its own, with a stand-in `node-gyp`. */
  function install(nodeGyp: string, prebuilt?: Buffer): string {
    const root = mkdtempSync(join(tmpdir(), 'edge-addon-'))
    try {
      const prebuilds = join(
        root,
        'prebuilds',
        `${process.platform}-${process.arch}`
      )
      mkdirSync(join(root, 'scripts'))
      for (const name of ['install-addon.js', 'copy-prebuild.js']) {
        copyFileSync(
          join(__dirname, '../../../scripts', name),
          join(root, 'scripts', name)
        )
      }
      if (prebuilt != null) {
        mkdirSync(prebuilds, { recursive: true })
        writeFileSync(join(prebuilds, 'edge_sql.node'), prebuilt)
      }
      writeFileSync(join(root, 'node-gyp.js'), nodeGyp)
      execFileSync(process.execPath, [join(root, 'scripts/install-addon.js')], {
        env: { ...process.env, npm_config_node_gyp: join(root, 'node-gyp.js') },
        stdio: 'ignore'
      })
      const out = join(prebuilds, 'edge_sql.node')
      if (!existsSync(out)) return 'none'
      const found = readFileSync(out)
      return prebuilt?.equals(found) === true ? 'prebuilt' : String(found)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  }

  const compiles = `
    const { mkdirSync, writeFileSync } = require('fs')
    mkdirSync('build/Release', { recursive: true })
    writeFileSync('build/Release/edge_sql.node', 'compiled')`

  it('uses the prebuilt addon', function () {
    const addon = join(__dirname, '../../../build/Release/edge_sql.node')
    expect(install(compiles, readFileSync(addon))).equals('prebuilt')
  })

  it('compiles one when the prebuilt addon does not load here', function () {
    const foreign = Buffer.from('for another C library')
    expect(install(compiles, foreign)).equals('compiled')
    // With no compiler either, the install still succeeds:
    expect(install('process.exit(1)', foreign)).equals('prebuilt')
  })

  it('compiles one when there is none for this machine', function () {
    expect(install(compiles)).equals('compiled')
  })

  it('succeeds without one when it cannot compile', function () {
    expect(install('process.exit(1)')).equals('none')
  })

  it('replaces the compile npm would run by itself', function () {
    const packageJson = JSON.parse(
      readFileSync(join(__dirname, '../../../package.json'), 'utf8')
    )
    expect(packageJson.scripts.install).equals('node scripts/install-addon.js')
    expect(packageJson.files).includes('/scripts/install-addon.js')
    expect(packageJson.files).includes('/scripts/copy-prebuild.js')
  })
})
