import { useState } from 'react'
import { roomQuestions, type AgentRoomDetail, type AgentRoomSummary, type AppSnapshot } from '@latch-code/protocol'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { roomAddress } from './roomAddress.ts'

type Mode = 'decision' | 'clarify'
type Draft = { id: string; kind: Mode; text: string }

function responseScope(snapshot: AppSnapshot, room?: AgentRoomSummary) {
  if (!room || room.archived || !room.decision) return ''
  return JSON.stringify([snapshotAuthority(snapshot), roomAddress(room)])
}

/** Only keep explicitly parked text in the open room. Never carry over an approval, responder or destination. */
export function useResponseDrafts(snapshot: AppSnapshot, room: AgentRoomSummary | undefined, detail: AgentRoomDetail | undefined) {
  const scope = responseScope(snapshot, room)
  const [stored, set] = useState<{ scope: string; drafts: Draft[] }>({ scope, drafts: [] })
  const matches = scope && detail?.room.id === room?.id && scope === responseScope(snapshot, detail?.room)
  const retained = matches && scope === stored.scope ? stored.drafts : []
  const pending = retained.length && detail ? new Set(roomQuestions(detail.messages).map(m => m.id)) : undefined
  const drafts = pending ? retained.filter(d => pending.has(d.id)) : retained
  if (stored.scope !== scope || drafts.length !== stored.drafts.length) set({ scope, drafts })
  return {
    get: (id: string, kind: Mode) => drafts.find(d => d.id === id && d.kind === kind)?.text,
    save: (id: string, kind: Mode, text: string) => {
      if (!matches || !detail || (text && !roomQuestions(detail.messages).some(m => m.id === id))) return false
      const next = drafts.filter(d => d.id !== id || d.kind !== kind)
      if (text.trim()) next.push({ id, kind, text })
      set({ scope, drafts: next })
      return true
    },
  }
}

export type RoomResponseDrafts = ReturnType<typeof useResponseDrafts>
