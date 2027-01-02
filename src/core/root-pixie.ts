import { SyncClient } from 'edge-sync-client'
import { combinePixies, PixieInput, ReduxProps, TamePixie } from 'redux-pixies'

import { EdgeApiSigner, EdgeIo, EdgeLog } from '../types/types'
import { AccountOutput, accounts } from './account/account-pixie'
import { Dispatch } from './actions'
import { context, ContextOutput } from './context/context-pixie'
import { currency, CurrencyOutput } from './currency/currency-pixie'
import { LogBackend } from './log/log'
import { LoginState } from './login/login-reducer'
import { RootState } from './root-reducer'
import { scrypt, ScryptOutput } from './scrypt/scrypt-pixie'

// The top-level pixie output structure:
export interface RootOutput {
  readonly accounts: { [accountId: string]: AccountOutput }
  readonly context: ContextOutput
  readonly currency: CurrencyOutput
  readonly scrypt: ScryptOutput
}

// Props passed to the root pixie:
export interface RootProps extends ReduxProps<RootState, Dispatch> {
  readonly apiSigner?: EdgeApiSigner
  /** Stops everything, and waits for logins to finish saving. */
  readonly close: () => Promise<void>

  /**
   * The newest login state. An account's `state` stops updating
   * once it logs out, so anything that waits for a request
   * needs to read the logins from here.
   */
  readonly getLogin: () => LoginState

  /** True if the device is in duress mode now, even if we are closing. */
  readonly inDuressMode: () => boolean

  /** True once we can no longer save logins. */
  readonly isClosed: () => boolean
  readonly io: EdgeIo
  readonly log: EdgeLog
  readonly logBackend: LogBackend
  readonly onError: (error: unknown) => void
  readonly output: RootOutput
  readonly syncClient: SyncClient
}

export type ApiInput = PixieInput<RootProps>

/**
 * Downstream pixies take props that extend from `RootProps`,
 * so this casts those back down if necessary.
 */
export const toApiInput = (input: PixieInput<any>): ApiInput => input

export const rootPixie: TamePixie<RootProps> = combinePixies({
  accounts,
  context,
  currency,
  scrypt
})
