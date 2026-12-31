import { asNumber, asObject, asValue } from 'cleaners'

import {
  EdgeDatabaseDamage,
  EdgeDatabaseDamageResult
} from '../../types/exports'

/** The one method of the native `EdgeCoreModule` this file calls. */
export interface DatabaseDamageModule {
  damageAccountDatabases: (mode: string) => Promise<unknown>
}

const asDatabaseDamage = asValue('header', 'pages', 'check')

const asDatabaseDamageResult = asObject({
  files: asNumber,
  marked: asNumber
})

/**
 * Damages the account databases on this device, for tests.
 *
 * This runs on the React Native side of the core, which plugins cannot reach.
 * Do not import it from anything the WebView loads, and do not add it to
 * `NativeMethods`: either would hand it to them.
 */
export async function damageDatabases(
  nativeModule: DatabaseDamageModule,
  mode: EdgeDatabaseDamage
): Promise<EdgeDatabaseDamageResult> {
  return asDatabaseDamageResult(
    await nativeModule.damageAccountDatabases(asDatabaseDamage(mode))
  )
}
