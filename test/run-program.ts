import { execFile, spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

/** Stops a stuck compiler or program, which would keep the tests running. */
const TIMEOUT_MS = 50000

/** Whether a compiler is installed, asked with its own version flag. */
export function hasCompiler(compiler: string, versionFlag: string): boolean {
  return spawnSync(compiler, [versionFlag]).status === 0
}

/**
 * Runs a list of commands in order, handing each one a temporary directory for
 * its output. Returns the lines the last one printed.
 */
export async function runCommands(
  makeCommands: (out: string) => string[][]
): Promise<string[]> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-core-test-'))
  try {
    let printed = ''
    for (const [file, ...args] of makeCommands(out)) {
      const { stdout } = await execFileAsync(file, args, {
        timeout: TIMEOUT_MS
      })
      printed = stdout
    }
    return printed.replace(/\r?\n$/, '').split(/\r?\n/)
  } finally {
    fs.rmSync(out, { recursive: true })
  }
}
