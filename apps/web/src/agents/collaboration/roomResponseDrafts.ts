import { useState } from 'react'
import type { AgentRoomDetail, AgentRoomMessage, AgentRoomSummary, AppSnapshot } from '@latch-code/protocol'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { roomAddress } from './roomAddress.ts'

type Mode = 'decision' | 'clarify' | 'answer'
type Draft = { id: string; kind: Mode; text: string }

function eligibleReplyIds(messages: readonly AgentRoomMessage[], ignoredIds?: readonly string[]): Set<string> {
  const excluded = new Set(ignoredIds ?? [])
  for (const msg of messages) {
    if (msg.author.kind === 'person' && (msg.plan?.mode === 'decision' || msg.plan?.mode === 'answer') && msg.replyToId) {
      excluded.add(msg.replyToId)
    }
  }
  const ids = new Set<string>()
  for (const msg of messages) {
    if (msg.author.kind === 'agent' && (!msg.status || msg.status === 'completed') && !excluded.has(msg.id)) {
      ids.add(msg.id)
    }
  }
  return ids
}

function responseScope(snapshot: AppSnapshot, room?: AgentRoomSummary, detail?: AgentRoomDetail) {
  if (!room || room.archived || !detail || detail.room.archived || detail.room.id !== room.id) return ''
  const address = roomAddress(room)
  if (room !== detail.room && address !== roomAddress(detail.room)) return ''
  return JSON.stringify([snapshotAuthority(snapshot), address])
}

/** Keep the text of a closed answer while its room stays open. Never carry over an approval, responder or destination. */
export function useResponseDrafts(snapshot: AppSnapshot, room: AgentRoomSummary | undefined, detail: AgentRoomDetail | undefined) {
  const [stored, set] = useState<{ scope: string; drafts: Draft[] }>({ scope: '', drafts: [] })
  const scope = stored.drafts.length ? responseScope(snapshot, room, detail) : ''
  const retained = scope && scope === stored.scope ? stored.drafts : []
  const pending = retained.length && detail ? eligibleReplyIds(detail.messages) : undefined
  const drafts = pending ? retained.filter(d => pending.has(d.id)) : retained
  if (drafts.length !== stored.drafts.length) set({ scope, drafts })
  return {
    get: (id: string, kind: Mode) => drafts.find(d => d.id === id && d.kind === kind)?.text,
    save: (id: string, kind: Mode, text: string, fromOpenEditor = false) => {
      const current = responseScope(snapshot, room, detail)
      if (
        !current
        || !detail
        || (text && !eligibleReplyIds(detail.messages, fromOpenEditor ? undefined : detail.ignoredQuestionIds).has(id))
      )
        return false
      const next = drafts.filter(d => d.id !== id || d.kind !== kind)
      if (text.trim()) next.push({ id, kind, text })
      set({ scope: current, drafts: next })
      return true
    },
  }
}

export type RoomResponseDrafts = ReturnType<typeof useResponseDrafts>
