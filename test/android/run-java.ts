import * as path from 'path'

import { hasCompiler, runCommands } from '../run-program'

const core = 'app/edge/reactnative/core'
const shippedJava = path.join(__dirname, '../../android/src/main/java')
const testJava = path.join(__dirname, 'java')

export const hasJdk = (): boolean => hasCompiler('javac', '-version')

/**
 * Fetches each URL with the reply reader that ships in the Android app, on a
 * desktop JVM. Returns a line with the status and body of each one.
 */
export async function readResponses(uris: string[]): Promise<string[]> {
  return await runCommands(classes => [
    [
      'javac',
      '-d',
      classes,
      path.join(shippedJava, core, 'StreamStringReader.java'),
      path.join(testJava, core, 'ReadResponse.java'),
      path.join(testJava, 'android/util/Base64.java'),
      path.join(testJava, 'androidx/annotation/NonNull.java'),
      path.join(testJava, 'androidx/annotation/Nullable.java')
    ],
    ['java', '-cp', classes, 'app.edge.reactnative.core.ReadResponse', ...uris]
  ])
}
