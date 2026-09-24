import {
  EdgeCurrencyTools,
  EdgeIo,
  EdgeLog,
  EdgeWalletInfo
} from '../../../types/types'
import { loadPublicKeyFile } from './wallet-cache-import'

/**
 * A wallet's public keys.
 *
 * The account database holds them with the rest of the wallet's boot state,
 * so a seeded wallet already has them and only needs the plugin to confirm
 * they are still current. A wallet with nothing seeded may still have the
 * key file of an older build, which gets the same check. A plugin that
 * rejects the keys -- a format it has since upgraded -- gets them derived
 * again, as does a wallet with neither.
 *
 * Nothing is written here. The keys reach Redux through
 * `CURRENCY_WALLET_PUBLIC_INFO`, and the cache saver carries them to the
 * wallet's row on its next pass.
 */
export async function getPublicWalletInfo(
  io: EdgeIo,
  log: EdgeLog,
  walletInfo: EdgeWalletInfo,
  tools: EdgeCurrencyTools,
  seededWalletInfo?: EdgeWalletInfo
): Promise<EdgeWalletInfo> {
  const cached =
    seededWalletInfo ?? (await loadPublicKeyFile(io, walletInfo.id))
  if (cached != null) {
    if (
      tools.checkPublicKey == null ||
      (await tools.checkPublicKey(cached.keys))
    ) {
      return cached
    }
  }

  let publicKeys = {}
  try {
    publicKeys = await tools.derivePublicKey(walletInfo)
  } catch (error: unknown) {
    // A wallet still opens without them. The message stays out of the log,
    // because a plugin can quote the key it was given:
    log.warn(
      `Cannot derive public keys for a ${walletInfo.type} wallet: ${
        error instanceof Error ? error.name : typeof error
      }`
    )
  }
  return { id: walletInfo.id, type: walletInfo.type, keys: publicKeys }
}
