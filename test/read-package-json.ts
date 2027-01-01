import { asJSON, asObject, asString } from 'cleaners'
import { readFileSync } from 'fs'
import { join } from 'path'

const asPackageJson = asJSON(asObject({ scripts: asObject(asString) }))

/**
 * Loads this repository's own package.json.
 */
export function readPackageJson(): ReturnType<typeof asPackageJson> {
  return asPackageJson(readFileSync(join(__dirname, '../package.json'), 'utf8'))
}
