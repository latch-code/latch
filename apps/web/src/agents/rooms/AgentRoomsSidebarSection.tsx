import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Laptop, MessageSquare } from 'lucide-react'
import { AGENT_ROOM_LIMITS, type AgentRoomSummary } from '@latch-code/protocol'
import {
  AlertGlyph,
  Button,
  ConfirmDialog,
  Count,
  EditGlyph,
  Icon,
  IconButton,
  MoreGlyph,
  PlusGlyph,
  RunningGlyph,
  StatusGlyph,
  TrashGlyph,
  WaitingGlyph,
} from '@latch-code/ui'
import { Menu, rowOf } from '../../components/overlays.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import { errorMessage } from '../../core/api.ts'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { reachesHost } from '../connection.ts'
import { readsAgents } from '../model.ts'
import { AgentRoomCreateDialog } from './AgentRoomCreateDialog.tsx'
import { deleteAgentRoom, renameAgentRoom, ROOM_COPY, roomAgentsOf, roomInboxItems, roomsEnabled } from './roomsModel.ts'

/**
 * In-place room title editor matching Code session's `RowTitleField`: Enter or blur saves, Esc cancels
 * (`data-own-escape` keeps sidebar drawers open), IME composition keys never prematurely commit.
 */
function RoomRowTitleField({ title, onDone }: { title: string; onDone: (next: string | null, refocus: boolean) => void }) {
  const field = useRef<HTMLInputElement>(null)
  const settled = useRef(false)
  useEffect(() => {
    field.current?.focus({ preventScroll: true })
    field.current?.select()
  }, [])
  const settle = (next: string | null, refocus: boolean) => {
    if (settled.current) return
    settled.current = true
    onDone(next, refocus)
  }
  return (
    <input
      ref={field}
      className="session-title-field"
      aria-label={ROOM_COPY.roomTitleField}
      defaultValue={title}
      maxLength={AGENT_ROOM_LIMITS.titleChars}
      autoComplete="off"
      spellCheck={false}
      data-own-escape=""
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key !== 'Enter' && event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        settle(event.key === 'Enter' ? event.currentTarget.value : null, true)
      }}
      onBlur={event => {
        settle(event.currentTarget.value, false)
      }}
    />
  )
}

const AgentRoomNavItem = memo(function AgentRoomNavItem({
  room,
  current,
  page,
  frozen,
  canWrite,
  onOpen,
  onRename,
  onRequestDelete,
}: {
  room: AgentRoomSummary
  current: boolean
  page: boolean
  frozen: boolean
  canWrite: boolean
  onOpen: (roomId: string) => void
  onRename: (room: AgentRoomSummary, title: string) => Promise<void>
  onRequestDelete: (room: AgentRoomSummary) => void
}) {
  const [editing, setEditing] = useState(false)
  const [saving, setSaving] = useState<string | null>(null)
  const flight = useRef(0)
  const mainRef = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  const renaming = editing && canWrite

  useEffect(() => {
    if (renaming || !refocus.current) return
    refocus.current = false
    mainRef.current?.focus({ preventScroll: true })
  }, [renaming])

  const finishRename = useStableCallback((next: string | null, back: boolean) => {
    refocus.current = back
    setEditing(false)
    const value = next?.trim()
    if (!canWrite || !value || value === room.title) return
    const mine = ++flight.current
    setSaving(value)
    void onRename(room, value).finally(() => {
      if (flight.current === mine) setSaving(null)
    })
  })

  const state = room.attention
    ? room.attention.kind === 'failed'
      ? 'failed'
      : 'waiting'
    : room.pausedReason === 'relay-limit'
      ? 'waiting'
      : room.activeSpeaker
        ? 'running'
        : 'idle'

  const shownTitle = saving ?? room.title

  return (
    <li className="agent-row agent-room-nav-item" data-current={current ? '' : undefined} data-renaming={renaming ? '' : undefined}>
      {renaming ? (
        <div
          className="space-agent agent-room-nav-row agent-room-nav-editing"
          data-current={current ? '' : undefined}
          data-page={page ? '' : undefined}>
          <span className="agent-room-nav-icon" aria-hidden="true">
            <Icon icon={MessageSquare} size={14} />
          </span>
          <RoomRowTitleField title={room.title} onDone={finishRename} />
        </div>
      ) : (
        <button
          ref={mainRef}
          type="button"
          className="space-agent agent-room-nav-row"
          aria-current={current ? 'page' : undefined}
          data-current={current ? '' : undefined}
          data-page={page ? '' : undefined}
          onClick={() => onOpen(room.id)}
          onDoubleClick={() => {
            if (canWrite) setEditing(true)
          }}
          onKeyDown={event => {
            if (event.key !== 'F2' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            if (!canWrite) return
            event.preventDefault()
            setEditing(true)
          }}>
          <span className="agent-room-nav-icon" aria-hidden="true">
            <Icon icon={MessageSquare} size={14} />
          </span>
          <span className="space-agent-name">
            <VisibleText text={shownTitle} />
          </span>
          <span className="agent-room-nav-tail">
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
          </span>
        </button>
      )}
      {canWrite && (
        <Menu
          label={ROOM_COPY.roomActions(room.title)}
          placement="bottom-end"
          context={rowOf('.agent-room-nav-item')}
          sections={[
            {
              id: 'room',
              items: [
                {
                  id: 'rename',
                  label: ROOM_COPY.renameRoom,
                  leading: <Icon icon={EditGlyph} size={14} />,
                  onSelect: () => setEditing(true),
                },
                {
                  id: 'delete',
                  label: ROOM_COPY.deleteRoom,
                  danger: true,
                  leading: <Icon icon={TrashGlyph} size={14} />,
                  onSelect: () => onRequestDelete(room),
                },
              ],
            },
          ]}
          trigger={props => (
            <IconButton
              {...props}
              className="agent-room-nav-more"
              icon={MoreGlyph}
              label={ROOM_COPY.moreRoomActions(room.title)}
              size="xs"
            />
          )}
        />
      )}
    </li>
  )
})

export function AgentRoomsSidebarSection({ shell, page = false }: { shell: ShellState; page?: boolean }) {
  const { snapshot, route, connection } = shell
  const [creating, setCreating] = useState(false)
  const [deleting, setDeleting] = useState<AgentRoomSummary | null>(null)
  const enabled = roomsEnabled(snapshot) && readsAgents(snapshot)
  const frozen = !reachesHost(connection)
  const canWrite = shell.access.scopes.has('run') && !frozen
  const roomAgents = useMemo(() => roomAgentsOf(snapshot), [snapshot])
  const rooms = useMemo(() => (snapshot.agentRooms ?? []).filter(r => !r.archived), [snapshot.agentRooms])
  const inbox = useMemo(() => roomInboxItems(snapshot), [snapshot])

  const handleOpen = useStableCallback((roomId: string) => {
    shell.openAgentRoom(roomId)
  })

  const handleRename = useStableCallback(async (room: AgentRoomSummary, title: string) => {
    try {
      await renameAgentRoom(room.id, room.revision, title)
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })

  const handleRequestDelete = useStableCallback((room: AgentRoomSummary) => {
    setDeleting(room)
  })

  const confirmDelete = useStableCallback(async () => {
    if (!deleting) return
    const target = deleting
    try {
      await deleteAgentRoom(target.id)
      setDeleting(null)
      shell.setToast({ text: ROOM_COPY.roomDeleted, tone: 'ok' })
      if (shell.route.entry === 'agents' && shell.route.roomId === target.id) {
        shell.setRoute({ entry: 'agents', myAgent: undefined, roomId: undefined })
      }
      void shell.refresh()
    } catch (cause) {
      shell.setToast({ text: errorMessage(cause), tone: 'error' })
    }
  })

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
          {canWrite && roomAgents.length > 0 && (
            <IconButton size="xs" icon={PlusGlyph} label={ROOM_COPY.newRoom} onClick={() => setCreating(true)} />
          )}
        </div>
        {rooms.length > 0 ? (
          <ul className="agent-rooms-list" data-page={page ? '' : undefined}>
            {rooms.map(room => (
              <AgentRoomNavItem
                key={room.id}
                room={room}
                current={activeRoomId === room.id}
                page={page}
                frozen={frozen}
                canWrite={canWrite}
                onOpen={handleOpen}
                onRename={handleRename}
                onRequestDelete={handleRequestDelete}
              />
            ))}
          </ul>
        ) : (
          canWrite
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

      {deleting && (
        <ConfirmDialog
          danger
          title={ROOM_COPY.deleteRoomTitle(deleting.title)}
          message={ROOM_COPY.deleteRoomMessage}
          confirmLabel={ROOM_COPY.deleteRoom}
          onClose={() => setDeleting(null)}
          onConfirm={confirmDelete}
        />
      )}
    </>
  )
}
