import type { AgentRoomLiveEvent } from '@latch-code/protocol'

type RoomLiveListener = (event: AgentRoomLiveEvent) => void

const byRoom = new Map<string, Set<RoomLiveListener>>()
const anyListeners = new Set<RoomLiveListener>()

/** Subscribes to ephemeral `agent-room.live` SSE frames for a single room (O(1) dispatch, zero snapshot churn). */
export function onAgentRoomLive(roomId: string, listener: RoomLiveListener): () => void {
  let set = byRoom.get(roomId)
  if (!set) {
    set = new Set()
    byRoom.set(roomId, set)
  }
  set.add(listener)
  return () => {
    const current = byRoom.get(roomId)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) byRoom.delete(roomId)
  }
}

/** Subscribes to all `agent-room.live` frames (used by side drawers tracking active backing sessions). */
export function onAnyAgentRoomLive(listener: RoomLiveListener): () => void {
  anyListeners.add(listener)
  return () => {
    anyListeners.delete(listener)
  }
}

/** Parses an `agent-room.live` SSE frame for this Host instance and fans it out to subscribed room views. */
export function publishAgentRoomLive(data: string, instanceId: string | undefined): void {
  if (byRoom.size === 0 && anyListeners.size === 0) return
  try {
    const event = JSON.parse(data) as Partial<AgentRoomLiveEvent>
    if (
      event.type !== 'agent-room.live'
      || event.instanceId !== instanceId
      || typeof event.roomId !== 'string'
      || !Number.isSafeInteger(event.revision)
      || !Number.isSafeInteger(event.liveRevision)
      || !Array.isArray(event.activeSpeakers)
      || !Array.isArray(event.messages)
    )
      return
    const valid = event as AgentRoomLiveEvent
    const roomSet = byRoom.get(valid.roomId)
    if (roomSet) {
      for (const listener of roomSet) listener(valid)
    }
    for (const listener of anyListeners) listener(valid)
  } catch {
    /* Malformed events never mutate room view state. */
  }
}
