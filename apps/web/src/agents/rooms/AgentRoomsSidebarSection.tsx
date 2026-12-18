import { useMemo, useState } from 'react'
import { Laptop, MessageSquare } from 'lucide-react'
import { AlertGlyph, Button, Count, Icon, IconButton, PlusGlyph, RunningGlyph, StatusGlyph, WaitingGlyph } from '@latch-code/ui'
import { VisibleText } from '../../components/VisibleText.tsx'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { reachesHost } from '../connection.ts'
import { readsAgents } from '../model.ts'
import { AgentRoomCreateDialog } from './AgentRoomCreateDialog.tsx'
import { ROOM_COPY, roomAgentsOf, roomInboxItems, roomsEnabled } from './roomsModel.ts'

export function AgentRoomsSidebarSection({ shell, page = false }: { shell: ShellState; page?: boolean }) {
  const { snapshot, route, connection } = shell
  const [creating, setCreating] = useState(false)
  const enabled = roomsEnabled(snapshot) && readsAgents(snapshot)
  const frozen = !reachesHost(connection)
  const canCreate = shell.access.scopes.has('run') && !frozen
  const roomAgents = useMemo(() => roomAgentsOf(snapshot), [snapshot])
  const rooms = useMemo(() => (snapshot.agentRooms ?? []).filter(r => !r.archived), [snapshot.agentRooms])
  const inbox = useMemo(() => roomInboxItems(snapshot), [snapshot])

  if (!enabled) return null

  const activeRoomId = route.entry === 'agents' ? route.roomId : undefined

  return (
    <>
      {inbox.length > 0 && (
        <section className="space-group agent-rooms-inbox-group" aria-label={ROOM_COPY.inbox}>
          <h2 className="space-head agent-rooms-head">
            <span>{ROOM_COPY.inbox}</span>
            <Count tone="warn" value={inbox.length} />
          </h2>
          <ul className="agent-rooms-inbox-list">
            {inbox.map(item => (
              <li key={`${item.roomId}:${item.kind}`}>
                <button
                  type="button"
                  className="agent-room-inbox-row"
                  data-tone={item.kind === 'failed' ? 'failed' : 'warn'}
                  onClick={() => shell.openAgentRoom(item.roomId)}>
                  <Icon icon={item.kind === 'failed' ? AlertGlyph : WaitingGlyph} size={14} />
                  <span className="agent-room-inbox-body">
                    <span className="agent-room-inbox-title">
                      <VisibleText text={item.roomTitle} />
                    </span>
                    <span className="agent-room-inbox-meta">{item.label}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="space-group agent-rooms-group" aria-label={ROOM_COPY.rooms}>
        <div className="space-head agent-rooms-head">
          <span>{ROOM_COPY.rooms}</span>
          {canCreate && roomAgents.length > 0 && (
            <IconButton size="xs" icon={PlusGlyph} label={ROOM_COPY.newRoom} onClick={() => setCreating(true)} />
          )}
        </div>
        {rooms.length > 0 ? (
          <ul>
            {rooms.map(room => {
              const current = activeRoomId === room.id
              const state = room.attention
                ? room.attention.kind === 'failed'
                  ? 'failed'
                  : 'waiting'
                : room.pausedReason === 'relay-limit'
                  ? 'waiting'
                  : room.activeSpeaker
                    ? 'running'
                    : 'idle'
              return (
                <li key={room.id}>
                  <button
                    type="button"
                    className="space-agent agent-room-nav-row"
                    aria-current={current ? 'page' : undefined}
                    data-current={current ? '' : undefined}
                    data-page={page ? '' : undefined}
                    onClick={() => shell.openAgentRoom(room.id)}>
                    <span className="agent-room-nav-icon" aria-hidden="true">
                      <Icon icon={MessageSquare} size={14} />
                    </span>
                    <span className="space-agent-name">
                      <VisibleText text={room.title} />
                    </span>
                    {room.remoteHosts && room.remoteHosts.length > 0 && (
                      <span className="agent-room-nav-remote" title={ROOM_COPY.dispatchMultiHost(room.remoteHosts.length + 1)}>
                        <Icon icon={Laptop} size={12} />
                      </span>
                    )}
                    {state !== 'idle' ? (
                      <span className="agent-mark" data-tone={frozen ? 'neutral' : state}>
                        <StatusGlyph running={state === 'running' && !frozen} state={frozen ? `frozen:${state}` : state} size={14}>
                          <Icon icon={state === 'waiting' ? WaitingGlyph : state === 'failed' ? AlertGlyph : RunningGlyph} size={14} />
                        </StatusGlyph>
                      </span>
                    ) : (
                      <span className="agent-room-nav-count">{room.memberIds.length}</span>
                    )}
                  </button>
                </li>
              )
            })}
          </ul>
        ) : (
          canCreate
          && roomAgents.length > 0 && (
            <div className="agent-rooms-empty-row">
              <Button variant="ghost" size="sm" icon={PlusGlyph} onClick={() => setCreating(true)}>
                {ROOM_COPY.newRoom}
              </Button>
            </div>
          )
        )}
      </section>

      {creating && (
        <AgentRoomCreateDialog
          shell={shell}
          onClose={() => setCreating(false)}
          onCreated={roomId => {
            setCreating(false)
            shell.openAgentRoom(roomId)
          }}
        />
      )}
    </>
  )
}
