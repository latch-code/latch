import {
  looksSecret,
  splitChangeNote,
  type AppSnapshot,
  type AttachmentRef,
  type TaskDetail,
  type WorkItemStartAnswer,
} from '@latch-code/protocol'
import { errorMessage, inlineError, isUncertain, removePendingEntry, type PendingSubmission } from './api.ts'
import { CONNECTION_COPY } from './hostState.ts'

/** Client presentation only. The Host's messages and receipt remain the authority. */
export interface SendingMessage {
  submission: PendingSubmission
  sessionId: string | null
  state: 'sending' | 'unknown' | 'accepted'
  startedAt: number
  /** Attachment metadata known in this window, so tiles draw immediately before the Host confirms the message. */
  attachments?: AttachmentRef[]
  /** The Host started the session and reported that it could not join its task. */
  itemOutside?: WorkItemStartAnswer['outside']
}

function sameStrings(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = a ?? []
  const right = b ?? []
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function sameFileRefs(
  a: readonly { root: string; path: string; directory?: true }[] | undefined,
  b: readonly { root: string; path: string; directory?: true }[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  return (
    left.length === right.length
    && left.every(
      (ref, index) =>
        ref.root === right[index]!.root && ref.path === right[index]!.path && Boolean(ref.directory) === Boolean(right[index]!.directory),
    )
  )
}

export function sendingMessageFor(
  snapshot: AppSnapshot,
  view: SendingMessage | null,
  selectedId: string | null,
  detail: TaskDetail | null,
): SendingMessage | null {
  if (!view || !snapshot.catalog?.features?.messageIdentity || view.submission.queue || view.sessionId !== selectedId) return null
  return detail?.summary.id === selectedId && confirmsSubmission(detail, view.submission) ? null : view
}

/** Whether the Host's displayed or receipted page contains this exact user submission. */
export function confirmsSubmission(detail: TaskDetail, submission: PendingSubmission): boolean {
  return detail.messages.some(message => {
    if (message.role !== 'user' || message.requestId !== submission.requestId) return false
    // After a fork's, a text rebuild's or an account move's carried record (`ownTextStart`).
    const text = message.text.slice(
      message.forkContext?.prefixLength ?? message.importContext?.prefixLength ?? message.accountSeed?.prefixLength ?? 0,
    )
    return (
      // The Host puts the note about an undo in front of what the person wrote.
      (text === submission.prompt || splitChangeNote(text).text === submission.prompt)
      && sameStrings(
        message.attachments?.map(ref => ref.id),
        submission.attachmentIds,
      )
      && sameFileRefs(message.fileRefs, submission.fileRefs)
    )
  })
}

/**
 * The Host already lists this submission as a user message of its session, so it was delivered whatever the last retry
 * heard. Only a submission to an existing session can be checked: a new session's ID comes with the answer.
 */
export function deliveredSubmission(pending: PendingSubmission | null, detail: TaskDetail | null): boolean {
  return (
    pending?.sessionId !== undefined
    && detail?.summary.id === pending.sessionId
    && detail.messages.some(message => message.role === 'user' && message.requestId === pending.requestId)
  )
}

/**
 * The session read as evidence for a pending submission: its newest whole turns (`?history=tail`) when they tell, because
 * they list it or are the whole record, else the whole record as before. When only the tail could be read it is returned
 * (it proves nothing delivered, but holds the queue). Null when nothing could be read.
 */
export async function readDeliveryEvidence(
  pending: PendingSubmission,
  read: (path: string) => Promise<TaskDetail | null>,
): Promise<TaskDetail | null> {
  if (pending.sessionId === undefined) return null
  const path = `tasks/${encodeURIComponent(pending.sessionId)}`
  const tail = await read(`${path}?history=tail`)
  if (tail && (deliveredSubmission(pending, tail) || tail.history === undefined || !tail.history.hasOlder)) return tail
  return (await read(path)) ?? tail
}

/** Why a submission is still unconfirmed after a send or retry, or null when the Host answered and it is settled. */
export function unconfirmedReason(cause: unknown, online = typeof navigator === 'undefined' || navigator.onLine !== false): string | null {
  if (!isUncertain(cause)) return null
  // No answer while this device has no network says nothing about the computer.
  return online ? inlineError(cause) || errorMessage(cause) : CONNECTION_COPY.offline
}

/**
 * Gives up one unconfirmed submission: storage lets go of it (unless another window already replaced it), and
 * its text goes back to where it was written. The Host's record, if it got it, stays as it is.
 */
export function abandonSubmission(
  key: string,
  submission: PendingSubmission,
  slotOf?: (submission: PendingSubmission) => string,
): { sessionId: string | null; text: string } {
  releaseStored(key, submission.requestId, slotOf)
  return { sessionId: submission.sessionId ?? null, text: submission.prompt }
}

/** Removes the stored submission only while it is still this one: another window of this device may have stored a newer one. */
export function releaseStored(key: string, requestId: string, slotOf?: (submission: PendingSubmission) => string): void {
  removePendingEntry(key, requestId, slotOf)
  if (readPendingReason(key, requestId) !== '') writePendingReason(key, requestId, '')
}

const reasonKey = (key: string) => `${key}.reason`
const MAX_STORED_REASONS = 64

function readPendingReasons(key: string): Map<string, string> {
  const result = new Map<string, string>()
  try {
    const value: unknown = JSON.parse(localStorage.getItem(reasonKey(key)) ?? 'null')
    if (typeof value !== 'object' || value === null) return result
    const item = value as Record<string, unknown>
    if (item.version === 2 && typeof item.reasons === 'object' && item.reasons !== null && !Array.isArray(item.reasons)) {
      for (const [id, reason] of Object.entries(item.reasons as Record<string, unknown>)) {
        if (typeof reason === 'string' && reason) result.set(id, reason.slice(0, 500))
        if (result.size >= MAX_STORED_REASONS) break
      }
      return result
    }
    if (typeof item.requestId === 'string' && typeof item.reason === 'string' && item.reason)
      result.set(item.requestId, item.reason.slice(0, 500))
  } catch {
    /* Corrupted storage reads as empty. */
  }
  return result
}

/**
 * Why the stored submission is still unconfirmed, as its last try heard it, so a reload says the same and not the
 * fallback 没有收到电脑的答复. '' when none was kept, or it was kept for another request.
 */
export function readPendingReason(key: string, requestId: string): string {
  return readPendingReasons(key).get(requestId) ?? ''
}

/** Keeps, or with '' drops, the reason; one that looks like a secret stays in memory only, as a draft would. */
export function writePendingReason(key: string, requestId: string, reason: string): void {
  try {
    const reasons = readPendingReasons(key)
    if (!reason || looksSecret(reason)) reasons.delete(requestId)
    else reasons.set(requestId, reason.slice(0, 500))
    while (reasons.size > MAX_STORED_REASONS) reasons.delete(reasons.keys().next().value!)
    if (reasons.size === 0) localStorage.removeItem(reasonKey(key))
    else if (reasons.size === 1) {
      const [id, text] = reasons.entries().next().value!
      localStorage.setItem(reasonKey(key), JSON.stringify({ requestId: id, reason: text }))
    } else localStorage.setItem(reasonKey(key), JSON.stringify({ version: 2, reasons: Object.fromEntries(reasons) }))
  } catch {
    /* Storage unavailable: the reason lives in memory only. */
  }
}

/**
 * A queue item of the session with the same text as this queued submission: `waiting` goes out by itself when the turn
 * ends (`sending` is shown as waiting), `parked` only when someone sends it. The queue lists neither request IDs nor
 * devices, so the item may be another device's: this says only that the same text is there and never keeps 放弃 away.
 */
export function queuedTwin(pending: PendingSubmission | null, detail: TaskDetail | null): 'waiting' | 'parked' | null {
  if (!(pending?.queue === true || pending?.steer === true) || pending.sessionId === undefined || detail?.summary.id !== pending.sessionId)
    return null
  const items = (detail.queue ?? []).filter(item => item.text === pending.prompt)
  return items.some(item => item.state === 'waiting') ? 'waiting' : items.some(item => item.state === 'parked') ? 'parked' : null
}

/** How long a window's send or retry is taken to be in flight: past the 15 s request timeout, so a closed window holds nothing. */
export const FLIGHT_MS = 20_000
const flightKey = (key: string) => `${key}.sending`
const MAX_FLIGHTS = 64

function readRawFlights(key: string): Map<string, number> {
  const result = new Map<string, number>()
  try {
    const value: unknown = JSON.parse(localStorage.getItem(flightKey(key)) ?? 'null')
    if (typeof value !== 'object' || value === null) return result
    const record = value as Record<string, unknown>
    if (record.version === 2 && typeof record.flights === 'object' && record.flights !== null && !Array.isArray(record.flights)) {
      for (const [id, until] of Object.entries(record.flights as Record<string, unknown>)) {
        if (typeof until === 'number') result.set(id, until)
        if (result.size >= MAX_FLIGHTS) break
      }
      return result
    }
    const { requestId, until } = record
    if (typeof requestId === 'string' && typeof until === 'number') result.set(requestId, until)
  } catch {
    /* Corrupted storage reads as empty. */
  }
  return result
}

/** Active in-flight sends or retries across windows of this device, keyed by requestId. */
export function readFlights(key: string, now = Date.now()): Map<string, number> {
  const result = new Map<string, number>()
  for (const [id, until] of readRawFlights(key)) {
    if (until > now && until <= now + FLIGHT_MS) result.set(id, until)
  }
  return result
}

function writeFlights(key: string, flights: Map<string, number>): void {
  if (flights.size === 0) localStorage.removeItem(flightKey(key))
  else if (flights.size === 1) {
    const [requestId, until] = flights.entries().next().value!
    localStorage.setItem(flightKey(key), JSON.stringify({ requestId, until }))
  } else localStorage.setItem(flightKey(key), JSON.stringify({ version: 2, flights: Object.fromEntries(flights) }))
}

/** A window of this device is sending or retrying a submission now; other windows do not offer 放弃 meanwhile. */
export function readFlight(key: string, now = Date.now(), requestId?: string): { requestId: string; until: number } | null {
  const flights = readFlights(key, now)
  if (requestId !== undefined) {
    const until = flights.get(requestId)
    return until === undefined ? null : { requestId, until }
  }
  const first = flights.entries().next().value
  return first ? { requestId: first[0], until: first[1] } : null
}

export function markFlight(key: string, requestId: string, now = Date.now()): void {
  try {
    const flights = readFlights(key, now)
    flights.set(requestId, now + FLIGHT_MS)
    while (flights.size > MAX_FLIGHTS) flights.delete(flights.keys().next().value!)
    writeFlights(key, flights)
  } catch {
    /* Without storage there is no other window to tell. */
  }
}

export function endFlight(key: string, requestId: string): void {
  try {
    const flights = readRawFlights(key)
    if (!flights.delete(requestId)) return
    writeFlights(key, flights)
  } catch {
    /* Nothing was marked. */
  }
}

export const isFlightKey = (key: string | null, pendingKey: string) => key === flightKey(pendingKey)
