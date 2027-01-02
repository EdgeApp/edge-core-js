import { base64 } from 'rfc4648'

import { EdgeLoginDump, EdgeRepoDump } from '../../types/fake-types'
import { wasLoginPayload } from '../../types/server-cleaners'
import {
  EdgeKeyBox,
  EdgeLobbyReply,
  EdgeLobbyRequest,
  LoginPayload
} from '../../types/server-types'
import { EdgePendingVoucher } from '../../types/types'
import { sha256 } from '../../util/crypto/hashes'
import { verifyData } from '../../util/crypto/verify'
import { utf8 } from '../../util/encoding'

/**
 * A barcode-login lobby stored in the fake database.
 */
export interface DbLobby {
  expires: string // date
  request: EdgeLobbyRequest
  replies: EdgeLobbyReply[]
}

/**
 * A login object stored in the fake database.
 */
export interface DbLogin extends Omit<EdgeLoginDump, 'children'> {
  /** Keys the server counts in its sync token, but does not list. */
  leftOutKeyBoxes?: EdgeKeyBox[]
}

/**
 * Emulates the Airbitz login server database.
 */
export class FakeDb {
  lobbies: Map<string, DbLobby>
  logins: DbLogin[]
  repos: Map<string, EdgeRepoDump>

  constructor() {
    this.lobbies = new Map()
    this.logins = []
    this.repos = new Map()
  }

  getLoginById(loginId: Uint8Array): DbLogin | undefined {
    return this.logins.find(login => verifyData(login.loginId, loginId))
  }

  getLoginByUserId(userId: Uint8Array): DbLogin | undefined {
    return this.logins.find(login =>
      login.userId == null
        ? verifyData(login.loginId, userId)
        : verifyData(login.userId, userId)
    )
  }

  getLoginByPin2Id(pin2Id: Uint8Array): DbLogin | undefined {
    return this.logins.find(
      login => login.pin2Id != null && verifyData(login.pin2Id, pin2Id)
    )
  }

  getLoginByRecovery2Id(recovery2Id: Uint8Array): DbLogin | undefined {
    return this.logins.find(
      login =>
        login.recovery2Id != null && verifyData(login.recovery2Id, recovery2Id)
    )
  }

  getLoginsByParent(parent: DbLogin): DbLogin[] {
    return this.logins.filter(child => child.parentId === parent.loginId)
  }

  insertLogin(login: DbLogin): void {
    this.logins.push(login)
  }

  // Dumping & restoration --------------------------------------------

  setupLogin(dump: EdgeLoginDump): void {
    const { children, ...rest } = dump
    this.insertLogin(rest)
    for (const child of children) {
      child.parentId = dump.loginId
      this.setupLogin(child)
    }
  }

  setupRepo(syncKey: string, repo: EdgeRepoDump): void {
    this.repos.set(syncKey, repo)
  }

  dumpLogin(login: DbLogin): EdgeLoginDump {
    const makeTree = (login: DbLogin): EdgeLoginDump => ({
      ...login,
      children: this.getLoginsByParent(login).map(login => makeTree(login))
    })
    return makeTree(login)
  }
}

/**
 * Recursively builds up a login reply tree,
 * which the server sends back in response to a v2 login request.
 */
export function makeLoginPayload(db: FakeDb, login: DbLogin): LoginPayload {
  const { payload } = makeLoginPayloadInner(db, login)
  return payload
}

/**
 * Builds a login payload, along with the number of keys the server has
 * for that login and its children. The count is part of the sync token.
 */
function makeLoginPayloadInner(
  db: FakeDb,
  login: DbLogin
): { keyCount: number; payload: LoginPayload } {
  const children = db
    .getLoginsByParent(login)
    .map(child => makeLoginPayloadInner(db, child))
  const keyCount = children.reduce(
    (total, child) => total + child.keyCount,
    login.keyBoxes.length + (login.leftOutKeyBoxes?.length ?? 0)
  )

  const payload: LoginPayload = {
    // Identity:
    appId: login.appId,
    created: login.created,
    loginId: login.loginId,

    // Nested logins:
    children: children.map(child => child.payload),
    parentBox: login.parentBox,

    // Login methods:
    passwordAuthBox: login.passwordAuthBox,
    passwordAuthSnrp: login.passwordAuthSnrp,
    passwordBox: login.passwordBox,
    passwordKeySnrp: login.passwordKeySnrp,
    pin2Box: login.pin2Box,
    pin2KeyBox: login.pin2KeyBox,
    pin2TextBox: login.pin2TextBox,
    question2Box: login.question2Box,
    recovery2Box: login.recovery2Box,
    recovery2KeyBox: login.recovery2KeyBox,
    otpKey: login.otpKey,
    otpResetDate: login.otpResetDate,
    otpTimeout: login.otpTimeout,
    pendingVouchers: makePendingVouchers(login),
    loginAuthBox: login.loginAuthBox,

    // Username:
    userId: login.userId,
    userTextBox: login.userTextBox,

    // Resources:
    keyBoxes: login.keyBoxes,
    mnemonicBox: login.mnemonicBox,
    rootKeyBox: login.rootKeyBox,
    syncKeyBox: login.syncKeyBox
  }

  // The real server uses a date here, but a hash works for any change:
  const hash = sha256(utf8.parse(JSON.stringify(wasLoginPayload(payload))))
  payload.syncToken = `${base64.stringify(hash)},${keyCount}`

  return { keyCount, payload }
}

export function makePendingVouchers(login: DbLogin): EdgePendingVoucher[] {
  return login.vouchers
    .filter(voucher => voucher.status === 'pending')
    .map(voucher => ({
      activates: voucher.activates,
      created: voucher.created,
      deviceDescription: voucher.deviceDescription,
      ip: voucher.ip,
      ipDescription: voucher.ipDescription,
      voucherId: voucher.voucherId
    }))
}
