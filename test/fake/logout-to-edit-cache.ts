import { Disklet } from 'disklet'

import { EdgeAccount } from '../../src/index'

/**
 * Logs out, and returns the disklet with the account cache files, so a test
 * can edit them. The logout has to come first. It cancels the saver's pending
 * save, and a save that is already running ends at once on the fake world's
 * in-memory disklet, so nothing rewrites the files afterwards.
 */
export async function logoutToEditCache(
  account: EdgeAccount
): Promise<Disklet> {
  const { localDisklet } = account
  await account.logout()
  return localDisklet
}
