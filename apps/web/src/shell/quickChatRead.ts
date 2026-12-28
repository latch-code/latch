import { reviewedReply, type TaskDetail, type TaskSummary, type CustomAgentSummary, type PersonalAgentChat } from '@latch-code/protocol'
import type { SessionDrafts } from '../core/sessionDrafts.ts'
import { topicOwner } from '../agents/chat.ts'
import type { NotificationCenterEntry } from '../core/notificationCenter.ts'

export const QUICK_CHAT_PREVIEW = 2400

/** The side pane can acknowledge only a complete, unabridged reply to this exact personal turn. */
export function quickChatCompletion(task: TaskSummary, detail: TaskDetail, entries: readonly NotificationCenterEntry[]) {
  const current = detail.summary
  if (
    !task.runId
    || task.status !== 'idle'
    || task.runOutcome !== 'completed'
    || task.pendingQuestions
    || task.archived
    || task.roomOf
    || task.reviewOf
    || task.projectCoordinatorOf
    || task.automationId
    || task.teamOf
    || task.board?.reason === 'unknown'
    || !topicOwner(task)
    || topicOwner(task) !== topicOwner(current)
    || detail.liveText
    || current.id !== task.id
    || current.runId !== task.runId
    || current.updatedAt !== task.updatedAt
  )
    return
  const reply = reviewedReply(detail)
  if (
    !reply
    || reply.interrupted
    || reply.text.length > QUICK_CHAT_PREVIEW
    || reply.clipped?.length
    || reply.attachments?.length
    || reply !== detail.messages.findLast(m => (m.role === 'user' || m.role === 'assistant') && !!m.text.trim())
  )
    return
  const id = 'rdy:' + task.id + ':' + task.runId
  return entries.find(
    entry =>
      entry.eventId === id
      && entry.kind === 'completed'
      && entry.category === 'ready'
      && entry.sessionId === task.id
      && !entry.hostId
      && !entry.itemId
      && !entry.roomId
      && !entry.teamId
      && !entry.automationId
      && entry.active,
  )
}

// A new segment can use the same harness after a round trip or home change.
export function quickDestination(peer: Pick<CustomAgentSummary, 'harnessId' | 'model'>, slot?: PersonalAgentChat) {
  return JSON.stringify([
    peer.harnessId,
    peer.model?.providerId,
    peer.model?.model,
    slot?.history?.at(-1)?.sessionId,
    slot?.state === 'ready' ? slot.sessionId : null,
  ])
}

export interface QuickSend {
  owner: string
  session: `session:${string}` | undefined
  text: string
}

/** One instance per device and permission scope. A send owns the draft across panel remounts. */
export class QuickDrafts {
  private readonly sending = new Map<string, QuickSend>()
  private readonly destinations = new Map<string, string>()
  private readonly failed = new Set<string>()
  private readonly listeners = new Set<() => void>()
  private version = 0
  private readonly drafts: SessionDrafts

  constructor(drafts: SessionDrafts) {
    this.drafts = drafts
  }

  subscribe = (listen: () => void) => {
    this.listeners.add(listen)
    return () => this.listeners.delete(listen)
  }
  revision = () => this.version

  private notify() {
    this.version++
    for (const listen of this.listeners) listen()
  }

  read(owner: string) {
    return { text: this.drafts.peek('quick:' + owner, true), sending: this.sending.has(owner), failure: this.failed.has(owner) }
  }

  changed(owner: string, destination: string) {
    return !!this.read(owner).text.trim() && this.destinations.get(owner) !== destination
  }

  confirm(owner: string, destination: string) {
    this.destinations.set(owner, destination)
    this.notify()
  }

  edit(owner: string, text: string, destination = '') {
    if (!text.trim() || !this.read(owner).text.trim()) this.destinations.set(owner, destination)
    this.drafts.save('quick:' + owner, text, true)
    this.failed.delete(owner)
    this.sending.delete(owner)
    this.notify()
  }

  begin(owner: string, session: QuickSend['session'], destination = '') {
    const { text, sending } = this.read(owner)
    if (sending || !text.trim() || this.changed(owner, destination)) return
    const send = { owner, session, text }
    this.sending.set(owner, send)
    this.failed.delete(owner)
    this.drafts.remove('quick:' + owner)
    this.notify()
    return send
  }

  settle(send: QuickSend, result: 'accepted' | 'unknown' | 'refused') {
    const { owner, text } = send
    if (this.sending.get(owner) !== send) return
    this.sending.delete(owner)
    if (result !== 'refused') this.destinations.delete(owner)
    if (result === 'refused' && !this.read(owner).text) {
      this.drafts.save('quick:' + owner, text, true)
      this.failed.add(owner)
    }
    this.notify()
  }
}
