import * as path from 'path'

import { hasCompiler, runCommands } from '../run-program'

const shippedSwift = path.join(__dirname, '../../ios')
const testSwift = path.join(__dirname, 'swift')

export const hasSwift = (): boolean => hasCompiler('swiftc', '--version')

/**
 * Encodes the bodies in `swift/main.swift` with the code that ships in the iOS
 * app, on a desktop Mac. Returns a line for each one.
 */
export async function encodeBodies(): Promise<string[]> {
  return await runCommands(out => {
    const program = path.join(out, 'response-body')
    return [
      [
        'swiftc',
        '-o',
        program,
        path.join(shippedSwift, 'ResponseBody.swift'),
        path.join(testSwift, 'main.swift')
      ],
      [program]
    ]
  })
}
