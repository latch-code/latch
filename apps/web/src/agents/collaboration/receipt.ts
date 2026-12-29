import type { CollaborationCheck } from '@latch-code/protocol'
import type { projectRequestStorage } from '../../core/projectRequestStorage.ts'

type Storage = Pick<ReturnType<typeof projectRequestStorage>, 'read' | 'save'>

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const room = /^rm_[A-Za-z0-9_-]{22}$/u
const message = /^rmsg_[A-Za-z0-9_-]{16,32}$/u
const item = /^itm_[A-Za-z0-9_-]{22}$/u

/** Rebuild from a closed list of IDs. Neither saved text nor a URL from browser storage can become a request. */
function decode(raw: string | null): CollaborationCheck | undefined {
  if (!raw || raw.length > 1024) return undefined
  const value: unknown = JSON.parse(raw)
  if (
    !value
    || typeof value !== 'object'
    || !('requestId' in value)
    || typeof value.requestId !== 'string'
    || !uuid.test(value.requestId)
    || !('kind' in value)
  )
    return undefined
  const { requestId, kind } = value
  if (kind === 'follow') return { requestId, kind }
  if (
    (kind === 'review' || kind === 'rework' || kind === 'proofReview')
    && 'itemId' in value
    && typeof value.itemId === 'string'
    && item.test(value.itemId)
  )
    return { requestId, kind, itemId: value.itemId }
  if (!('roomId' in value) || typeof value.roomId !== 'string' || !room.test(value.roomId)) return undefined
  const { roomId } = value
  if (
    (kind === 'task' || kind === 'ignore-question' || kind === 'restore-question')
    && 'messageId' in value
    && typeof value.messageId === 'string'
    && message.test(value.messageId)
  )
    return { requestId, kind, roomId, messageId: value.messageId }
  if (kind !== 'post' || !('mode' in value)) return undefined
  const { mode } = value
  if (mode !== 'single' && mode !== 'parallel' && mode !== 'relay' && mode !== 'clarify' && mode !== 'decision' && mode !== 'answer')
    return undefined
  if ('replyToId' in value) {
    if (typeof value.replyToId !== 'string' || !message.test(value.replyToId)) return undefined
    return { requestId, kind, roomId, mode, replyToId: value.replyToId }
  }
  if (mode === 'decision' || mode === 'clarify' || mode === 'answer') return undefined
  return { requestId, kind, roomId, mode }
}

/** One collaboration action owns the write until it finishes or releases it for receipt-only recovery. */
export class CollaborationPending {
  private record: CollaborationCheck | undefined
  private heldByForm = false
  private listeners = new Set<() => void>()
  constructor(private readonly storage: Storage) {
    try {
      this.record = decode(storage.read())
    } catch {
      /* Browser storage is optional. */
    }
  }
  read = () => (this.heldByForm ? undefined : this.record)
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private save() {
    try {
      this.storage.save(this.record ? JSON.stringify(this.record) : null)
    } catch {
      /* The form retains its original request in memory. */
    }
  }
  begin(check: CollaborationCheck) {
    if (this.record) return false
    const projected = decode(JSON.stringify(check))
    if (!projected) return false
    this.record = projected
    this.heldByForm = true
    this.save()
    return true
  }
  release(requestId: string) {
    if (this.record?.requestId !== requestId || !this.heldByForm) return
    this.heldByForm = false
    for (const notify of this.listeners) notify()
  }
  finish(requestId: string) {
    if (this.record?.requestId !== requestId) return
    this.record = undefined
    this.heldByForm = false
    this.save()
    for (const notify of this.listeners) notify()
  }
}
