'use strict'

/** How long a click waits to learn which API a computer speaks before the main window's page takes it over. */
const PROBE_WAIT_MS = 3_000
const NOT_FOUND = Object.freeze({ ok: false, error: 'computer-not-found', message: '找不到这台电脑。' })
const SWITCH_FAILED = Object.freeze({ ok: false, error: 'computer-switch-failed', message: '无法切换到这台电脑，请稍后再试。' })
/** The person asked for another place meanwhile: nothing failed, and nothing was opened. */
const SUPERSEDED = Object.freeze({ ok: false, error: 'superseded', message: '' })
/** This device was removed there, or another Host answers at the address: nothing new starts on it. */
const REFUSING_STATES = new Set(['revoked', 'wrong-host'])

/**
 * Whether a computer speaks this build's API. The pinned health answer decides once there is one (a Host that names no
 * version there is older than versions are); before it, what the computer's last directory said.
 * @param {{ verified: boolean, apiVersion?: number }} seen
 * @param {number | undefined} listedVersion
 * @param {number} localVersion
 * @returns {'same' | 'other' | 'unknown'}
 */
function apiOf(seen, listedVersion, localVersion) {
  if (!seen.verified && listedVersion === undefined) return 'unknown'
  return (seen.verified ? seen.apiVersion : listedVersion) === localVersion ? 'same' : 'other'
}

/**
 * Which window shows a computer. The main window's page drives this Mac and every computer that speaks this build's API,
 * and shows one that does not answer as connecting or offline. Only a computer known to speak another version needs its
 * own window. Whether the main window is open now does not matter: it is opened for this.
 * @param {{ local: boolean, ownWindow: boolean, api: 'same' | 'other' | 'unknown', probed: boolean }} computer
 * @returns {'main' | 'own' | 'probe'}
 */
function windowFor({ local, ownWindow, api, probed }) {
  if (local) return 'main'
  if (ownWindow) return 'own'
  if (api === 'unknown' && !probed) return 'probe'
  return api === 'other' ? 'own' : 'main'
}

function settledWithin(promise, ms) {
  let timer
  const elapsed = new Promise(resolve => {
    timer = setTimeout(resolve, ms)
  })
  return Promise.race([promise, elapsed]).finally(() => clearTimeout(timer))
}

/**
 * Goes to a place on a computer, for the tray, notifications, 新会话 and work Agents. `begin` marks this request as the
 * latest and answers whether it still is, so a slow probe never pulls a window forward over a newer click.
 * @typedef {{ destination?: { kind: string, taskId?: string, messageId?: string, agentId?: string, roomId?: string }, draft?: string }} Place
 * @param {{
 *   localHostId: string,
 *   computers: { isListed(): boolean, whenListed(): Promise<unknown>, proxyFor(hostId: string): any, stateOf(hostId: string): string | undefined, probe(hostId: string): Promise<unknown> },
 *   begin: () => () => boolean,
 *   hasOwnWindow: (hostId: string) => boolean,
 *   api: (hostId: string, proxy: any) => 'same' | 'other' | 'unknown',
 *   showInMain: (hostId: string, place: Place) => any,
 *   showInOwn: (hostId: string, place: Place) => any,
 *   probeWaitMs?: number,
 * }} options
 */
function createPlaceOpener({ localHostId, computers, begin, hasOwnWindow, api, showInMain, showInOwn, probeWaitMs = PROBE_WAIT_MS }) {
  /** @param {string} hostId @param {Place} [place] */
  return async function goTo(hostId, place = {}) {
    const isLatest = begin()
    if (hostId === localHostId) return showInMain(hostId, place)
    // The window opens before the saved list is read: a click on the tray or a notification that early waits for it.
    if (!computers.isListed()) await computers.whenListed()
    const proxy = computers.proxyFor(hostId)
    if (!proxy) return NOT_FOUND
    const choose = probed => windowFor({ local: false, ownWindow: hasOwnWindow(hostId), api: api(hostId, proxy), probed })
    let target = choose(false)
    if (target === 'probe') {
      await settledWithin(computers.probe(hostId), probeWaitMs)
      target = choose(true)
    }
    if (computers.proxyFor(hostId) !== proxy) return NOT_FOUND
    if (!isLatest()) return SUPERSEDED
    const starts = place.destination !== undefined && place.destination.kind !== 'session'
    if (starts && REFUSING_STATES.has(computers.stateOf(hostId) ?? '')) return SWITCH_FAILED
    return target === 'own' ? showInOwn(hostId, place) : showInMain(hostId, place)
  }
}

module.exports = { apiOf, windowFor, createPlaceOpener }
