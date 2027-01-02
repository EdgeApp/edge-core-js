import { asObject, asOptional, asString, uncleaner } from 'cleaners'
import { bridgifyObject, close } from 'yaob'

import { EdgeLobbyRequest } from '../../types/server-types'
import { EdgeLobby, EdgeLoginRequest } from '../../types/types'
import { shuffle } from '../../util/shuffle'
import { asLobbyLoginPayload } from '../login/edge'
import { makeAccountType } from '../login/keys'
import { fetchLobbyRequest, sendLobbyReply } from '../login/lobby'
import {
  decryptChildKey,
  fetchLoginChanges,
  sanitizeLoginStash,
  searchTree,
  syncLogin
} from '../login/login'
import { getStashById } from '../login/login-selectors'
import { LoginStash } from '../login/login-stash'
import { SessionKey } from '../login/login-types'
import { decryptKeyBox, findDueBoxes } from '../login/stored-keys'
import { ApiInput } from '../root-pixie'
import { ensureAccountExists } from './account-init'

const wasLobbyLoginPayload = uncleaner(asLobbyLoginPayload)

interface AppIdInfo {
  appName: string
  darkImageUrl?: string
  lightImageUrl?: string

  // Deprecated. Newer servers will return dark & light images:
  imageUrl?: string
}

const asAppIdInfo = asObject<AppIdInfo>({
  appName: asString,
  darkImageUrl: asOptional(asString),
  lightImageUrl: asOptional(asString),
  imageUrl: asOptional(asString)
})

/**
 * Translate an appId into a user-presentable icon and string.
 */
export async function fetchAppIdInfo(
  ai: ApiInput,
  appId: string
): Promise<AppIdInfo> {
  try {
    const [infoServerUri] = shuffle(ai.props.state.infoServers)
    const url = `${infoServerUri}/v1/appIdInfo/${appId}`
    const response = await ai.props.io.fetch(url, { corsBypass: 'never' })
    if (response.status === 404) {
      return { appName: appId }
    }
    if (!response.ok) {
      throw new Error(`Fetching ${url} returned ${response.status}`)
    }
    const clean = asAppIdInfo(await response.json())

    // Upgrade legacy responses:
    if (clean.lightImageUrl == null) clean.lightImageUrl = clean.imageUrl
    if (clean.darkImageUrl == null) clean.darkImageUrl = clean.imageUrl

    return clean
  } catch (error: unknown) {
    // Log failures, but still return the appId as a fallback:
    ai.props.onError(error)
    return { appName: appId }
  }
}

/**
 * Performs an edge login, approving the request in the provided lobby JSON.
 */
async function approveLoginRequest(
  ai: ApiInput,
  accountId: string,
  appId: string,
  lobbyId: string,
  lobbyJson: EdgeLobbyRequest
): Promise<void> {
  const { sessionKey } = ai.props.state.accounts[accountId]

  // For crash errors:
  ai.props.log.breadcrumb('approveLoginRequest', {})

  // Ensure that the login object & account repo exist:
  await fetchLoginChanges(ai, sessionKey)
  const { stashTree } = getStashById(ai, sessionKey.loginId)

  const newStashTree = await ensureAccountExists(
    ai,
    stashTree,
    sessionKey,
    appId
  )
  const appStash = searchTree(newStashTree, stash => stash.appId === appId)
  if (appStash == null) {
    throw new Error('Failed to create the requested login object')
  }
  const appKey = decryptChildKey(newStashTree, sessionKey, appStash.loginId)

  // An older version on the other device only sees what the server lists,
  // and needs the account repo right away. So that one goes first:
  if (isAccountRepoDue(appStash, appKey)) await syncLogin(ai, sessionKey)

  // Send the reply:
  const replyData = wasLobbyLoginPayload({
    appId,
    loginKey: appKey.loginKey,
    loginStash: sanitizeLoginStash(newStashTree, appId)
  })
  await sendLobbyReply(ai, lobbyId, lobbyJson, replyData)

  // Send any other keys the server does not list. The reply has them too, but
  // older versions ignore those. The user does not wait for this, and can log out:
  syncLogin(ai, sessionKey).catch(error => ai.props.onError(error))

  // Look for changes from the other device later on:
  let timeout: ReturnType<typeof setTimeout> | undefined
  const accountApi = ai.props.output.accounts[accountId].accountApi
  if (accountApi != null) {
    accountApi.on('close', () => {
      if (timeout != null) clearTimeout(timeout)
    })
  }

  timeout = setTimeout(() => {
    timeout = undefined
    syncLogin(ai, sessionKey)
      .then(() => {
        timeout = setTimeout(() => {
          timeout = undefined
          syncLogin(ai, sessionKey).catch(error => ai.props.onError(error))
        }, 20000)
      })
      .catch(error => ai.props.onError(error))
  }, 10000)
}

/**
 * Returns true if it is time to send the login's account repo to the server.
 */
function isAccountRepoDue(appStash: LoginStash, appKey: SessionKey): boolean {
  const accountType = makeAccountType(appStash.appId)
  return findDueBoxes(appStash, new Date()).some(box => {
    try {
      return decryptKeyBox(box, appKey.loginKey).type === accountType
    } catch (error) {
      return false // We never send a box that does not fit.
    }
  })
}

/**
 * Fetches the contents of a lobby and returns them as an EdgeLobby API.
 */
export async function makeLobbyApi(
  ai: ApiInput,
  accountId: string,
  lobbyId: string
): Promise<EdgeLobby> {
  // Look up the lobby on the server:
  const lobbyJson = await fetchLobbyRequest(ai, lobbyId)

  // If the lobby has a login request, set up that API:
  let loginRequest: EdgeLoginRequest | undefined
  if (lobbyJson.loginRequest != null) {
    loginRequest = await unpackLoginRequest(
      ai,
      accountId,
      lobbyId,
      lobbyJson,
      lobbyJson.loginRequest.appId
    )
  }

  const out: EdgeLobby = {
    loginRequest
  }
  bridgifyObject(out)

  return out
}

async function unpackLoginRequest(
  ai: ApiInput,
  accountId: string,
  lobbyId: string,
  lobbyJson: EdgeLobbyRequest,
  appId: string
): Promise<EdgeLoginRequest> {
  // For crash errors:
  ai.props.log.breadcrumb('unpackLoginRequest', {})

  const info = await fetchAppIdInfo(ai, appId)

  // Make the API:
  const out: EdgeLoginRequest = {
    appId,
    displayName: info.appName,
    displayImageDarkUrl: info.darkImageUrl,
    displayImageLightUrl: info.lightImageUrl,

    approve(): Promise<void> {
      return approveLoginRequest(ai, accountId, appId, lobbyId, lobbyJson)
    },

    async close(): Promise<void> {
      close(out)
    }
  }
  bridgifyObject(out)
  return out
}
