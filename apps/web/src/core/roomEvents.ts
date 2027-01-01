import { AGENT_ROOM_LIMITS, type AgentRoomLiveEvent } from '@latch-code/protocol'
import type { HostSource } from './hostEvents.ts'

type RoomLiveListener = (event: AgentRoomLiveEvent) => void

/** By Host and room: another computer's stream speaks only for its own rooms. */
const byRoom = new Map<string, Set<RoomLiveListener>>()

/** Subscribes to ephemeral `agent-room.live` SSE frames for a single room (O(1) dispatch, zero snapshot churn). */
export function onAgentRoomLive(host: HostSource, roomId: string, listener: RoomLiveListener): () => void {
  const key = host.scope + roomId
  let set = byRoom.get(key)
  if (!set) {
    set = new Set()
    byRoom.set(key, set)
  }
  set.add(listener)
  return () => {
    const current = byRoom.get(key)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) byRoom.delete(key)
  }
}

/** Parses an `agent-room.live` SSE frame for this Host instance and fans it out to subscribed room views. */
export function publishAgentRoomLive(host: HostSource, data: string, instanceId: string | undefined): void {
  if (byRoom.size === 0) return
  try {
    const event = JSON.parse(data) as Partial<AgentRoomLiveEvent>
    if (
      event.type !== 'agent-room.live'
      || event.instanceId !== instanceId
      || typeof event.roomId !== 'string'
      || !Number.isSafeInteger(event.revision)
      || !Number.isSafeInteger(event.liveRevision)
      || !Array.isArray(event.activeSpeakers)
      || (event.savingAgentIds !== undefined
        && (!Array.isArray(event.savingAgentIds)
          || event.savingAgentIds.length > AGENT_ROOM_LIMITS.members
          || !event.savingAgentIds.every(id => typeof id === 'string' && id.length > 0 && !id.includes(','))))
      || !Array.isArray(event.messages)
    )
      return
    const valid = event as AgentRoomLiveEvent
    const roomSet = byRoom.get(host.scope + valid.roomId)
    if (roomSet) {
      for (const listener of roomSet) listener(valid)
    }
  } catch {
    /* Malformed events never mutate room view state. */
  }
}
