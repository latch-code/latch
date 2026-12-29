import { useState } from 'react'
import { roomQuestions, type AgentRoomDetail, type AgentRoomSummary, type AppSnapshot } from '@latch-code/protocol'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { roomAddress } from './roomAddress.ts'

type Mode = 'decision' | 'clarify' | 'answer'
type Draft = { id: string; kind: Mode; text: string }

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
  // Ignoring a reminder leaves its text available for undo in the same open room.
  const pending = retained.length && detail ? new Set(roomQuestions(detail.messages).map(m => m.id)) : undefined
  const drafts = pending ? retained.filter(d => pending.has(d.id)) : retained
  if (drafts.length !== stored.drafts.length) set({ scope, drafts })
  return {
    get: (id: string, kind: Mode) => drafts.find(d => d.id === id && d.kind === kind)?.text,
    save: (id: string, kind: Mode, text: string, fromOpenEditor = false) => {
      const current = responseScope(snapshot, room, detail)
      // An ignore may race a reply being typed. Keep that edit for undo without reopening the question.
      if (
        !current
        || !detail
        || (text && !roomQuestions(detail.messages, fromOpenEditor ? undefined : detail.ignoredQuestionIds).some(m => m.id === id))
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
