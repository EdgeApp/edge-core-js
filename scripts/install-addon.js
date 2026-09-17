const { execFileSync } = require('child_process')
const { existsSync } = require('fs')
const { join } = require('path')

/**
 * Makes the Node addon available after an install, and never fails one.
 *
 * Only Node uses the addon: an app that bundles this package for React Native
 * has its own copy of the same code. So a machine with a prebuilt addon uses
 * that, one without tries to compile it, and one with no compiler loses SQL
 * in Node rather than the whole install.
 *
 * npm compiles any package with a `binding.gyp` itself, and fails the install
 * if it cannot, unless the package has an `install` script. This is that
 * script.
 */
const root = join(__dirname, '..')
const prebuilt = join(
  root,
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'edge_sql.node'
)

if (!existsSync(prebuilt)) {
  try {
    // npm says where its own copy of node-gyp is:
    const nodeGyp = process.env.npm_config_node_gyp
    if (nodeGyp != null) {
      execFileSync(process.execPath, [nodeGyp, 'rebuild'], {
        cwd: root,
        stdio: 'pipe'
      })
    } else {
      execFileSync('node-gyp', ['rebuild'], { cwd: root, stdio: 'pipe' })
    }
    require('./copy-prebuild.js')
  } catch (error) {
    const { message, stderr } = error
    const lines = String(stderr || message)
      .trim()
      .split('\n')
    // The compiler's own errors come long before the end of the output:
    const errors = lines.filter(line => /\berror:/.test(line))
    const summary = errors.length > 0 ? errors.slice(0, 10) : lines.slice(-10)
    console.log(
      'edge-core-js: cannot build the SQL addon, so SQL is off in Node on this machine:\n' +
        summary.join('\n')
    )
  }
}
