import type { AgentRoomSummary } from '@latch-code/protocol'

export type RoomAddress = Pick<AgentRoomSummary, 'id' | 'workspaceId' | 'memberIds' | 'remoteHosts'>

/** Compare who can take part, independently of display order or new messages. */
export function roomAddress(room: RoomAddress) {
  return JSON.stringify([room.id, room.workspaceId, room.memberIds.toSorted(), room.remoteHosts?.toSorted() ?? []])
}
