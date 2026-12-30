import type { AgentRoomFileRef, AgentRoomMessage, AgentRoomPost } from '@latch-code/protocol'
import { registerAuthorityHandler } from './authorityRegistry.ts'
import { storageDeviceCurrent } from './deviceStorageScope.ts'
import { joinDraft } from './draftHandoff.ts'

/** Keep private content in this tab's memory. Only an opaque request ID can survive a page reload. */
const ROOM_DRAFT_LIMIT = 48
const drafts = new Map<string, RoomDraft>()
const prefix = (origin: string) => 'latch.room-send.' + origin + '.'
const keyOf = (origin: string, deviceId: string, roomId: string) => prefix(origin) + deviceId + '.' + roomId

interface RoomEditor {
  text: string
  sessionRefs: Array<{ id: string; title: string }>
  fileRefs: AgentRoomFileRef[]
  picks: Map<string, string>
}
const emptyEditor = (): RoomEditor => ({ text: '', sessionRefs: [], fileRefs: [], picks: new Map() })

export type RoomPostAddress = Pick<AgentRoomPost, 'targetAgentId' | 'targetAgentIds' | 'expectedResponders' | 'expectedMentions' | 'plan'>
/** Once bound, keep just the immutable routing fields, without retaining the old editor or roster. */
export function resolvedRoomAddress(targets: RoomPostAddress) {
  return () => Promise.resolve(targets)
}
export interface RoomSend {
  input: AgentRoomPost
  address: () => Promise<RoomPostAddress>
  message: AgentRoomMessage
  audience: string
}
interface Pending {
  requestId: string
  /** After a reload the body is gone. The person can still check or explicitly give up the original send. */
  send?: RoomSend
  sending: boolean
}

export interface RoomReading {
  top: number
  firstId: string
  block?: { key: string; offset: number }
}

function savedId(key: string, origin: string, deviceId: string) {
  try {
    if (!storageDeviceCurrent(origin, deviceId)) return undefined
    const id = sessionStorage.getItem(key)
    if (id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(id)) return id
  } catch {
    // Storage is optional.
  }
  return undefined
}

/** A room owns a send until a receipt, a definite initial refusal or explicit abandonment. The editor may unmount. */
export class RoomDraft {
  private editor = emptyEditor()
  private quote: AgentRoomMessage | null = null
  private pending: Pending | null = null
  private listeners = new Set<() => void>()
  private position: RoomReading | undefined

  constructor(
    readonly key: string,
    private readonly origin: string,
    private readonly deviceId: string,
    readonly authority: string,
  ) {
    const requestId = savedId(key, origin, deviceId)
    if (requestId) this.pending = { requestId, sending: false }
  }
  current = () => drafts.get(this.key) === this
  read = () => this.editor
  readQuote = () => this.quote
  readPending = () => this.pending
  readPosition = () => this.position
  savePosition(position: RoomReading | undefined) {
    if (this.current()) this.position = position
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  private emit() {
    for (const listener of this.listeners) listener()
  }
  private field<K extends keyof RoomEditor>(key: K) {
    return (next: RoomEditor[K] | ((previous: RoomEditor[K]) => RoomEditor[K])) => {
      if (!this.current()) return
      const value = typeof next === 'function' ? next(this.editor[key]) : next
      if (value === this.editor[key]) return
      this.editor = { ...this.editor, [key]: value }
      this.emit()
    }
  }
  edit = this.field('text')
  setSessionRefs = this.field('sessionRefs')
  setFileRefs = this.field('fileRefs')
  setPicks = this.field('picks')
  setQuote = (message: AgentRoomMessage | null) => {
    if (!this.current() || this.pending) return
    this.quote = message
    this.emit()
  }
  private mark(requestId: string | null) {
    try {
      if (!storageDeviceCurrent(this.origin, this.deviceId)) return
      if (requestId) sessionStorage.setItem(this.key, requestId)
      else sessionStorage.removeItem(this.key)
    } catch {
      // The exact payload remains available in memory.
    }
  }
  start(send: RoomSend, retry: boolean) {
    if (!this.current() || (retry ? this.pending?.send !== send || this.pending.sending : this.pending)) return false
    if (!retry) this.editor = emptyEditor()
    this.pending = { requestId: send.input.requestId, send, sending: true }
    this.mark(send.input.requestId)
    this.emit()
    return true
  }
  uncertain(send: RoomSend) {
    if (!this.current() || this.pending?.send !== send) return
    this.pending = { ...this.pending, send: { ...send, message: { ...send.message, status: 'unknown' } }, sending: false }
    this.emit()
  }
  finish(requestId: string, refused?: RoomEditor) {
    if (!this.current() || this.pending?.requestId !== requestId) return false
    this.pending = null
    this.mark(null)
    if (refused) {
      const now = this.editor
      this.editor = {
        text: joinDraft(refused.text, now.text),
        sessionRefs: [...refused.sessionRefs, ...now.sessionRefs.filter(ref => !refused.sessionRefs.some(old => old.id === ref.id))],
        fileRefs: [
          ...refused.fileRefs,
          ...now.fileRefs.filter(ref => !refused.fileRefs.some(old => old.root === ref.root && old.path === ref.path)),
        ],
        picks: new Map([...refused.picks, ...now.picks]),
      }
    } else this.quote = null
    this.emit()
    return true
  }
  get evictable() {
    return (
      !this.pending
      && !this.listeners.size
      && !this.quote
      && !this.editor.text
      && !this.editor.sessionRefs.length
      && !this.editor.fileRefs.length
    )
  }
}

/** Bind by computer, device and room. Rebinding the same device with a new authority cannot revive private drafts. */
export function roomDraftFor(origin: string, deviceId: string, roomId: string, authority = ''): RoomDraft {
  const key = keyOf(origin, deviceId, roomId)
  const previous = drafts.get(key)
  if (previous?.authority === authority) {
    drafts.delete(key)
    drafts.set(key, previous)
    return previous
  }
  const draft = new RoomDraft(key, origin, deviceId, authority)
  drafts.set(key, draft)
  if (drafts.size > ROOM_DRAFT_LIMIT) {
    for (const [id, candidate] of drafts) {
      if (candidate !== draft && candidate.evictable) {
        drafts.delete(id)
        break
      }
    }
  }
  return draft
}

// A permission change can happen while the person is on another page. Retire stale editors immediately,
// including in-flight closures. Keep only the request ID for a later receipt check by the same device.
export function retainRoomAuthority(origin: string, deviceId: string, authority: string) {
  const start = prefix(origin) + deviceId + '.'
  for (const [key, draft] of drafts) {
    if (key.startsWith(start) && draft.authority !== authority) drafts.delete(key)
  }
}

function forget(matches: (key: string) => boolean) {
  for (const key of drafts.keys()) if (matches(key)) drafts.delete(key)
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (key && matches(key)) sessionStorage.removeItem(key)
    }
  } catch {
    // Storage may be disabled.
  }
}

export function forgetRoomDraft(origin: string, roomId: string): void {
  forget(key => key.startsWith(prefix(origin)) && key.endsWith('.' + roomId))
}

export function forgetRoomDrafts(origin: string, keep?: string): void {
  const start = prefix(origin)
  forget(key => key.startsWith(start) && (keep === undefined || !key.startsWith(start + keep + '.')))
}

registerAuthorityHandler(authority => {
  if (authority === null) drafts.clear()
})
