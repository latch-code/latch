import { memo, useState } from 'react'
import { ChevronDown, ChevronUp, PinOff } from 'lucide-react'
import { EditGlyph, Icon, TrashGlyph } from '@latch-code/ui'
import { Menu, rowOf } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { RoomAvatarCollage } from './RoomAvatarCollage.tsx'
import type { AvatarState } from './avatarFace.ts'
import { UNIFIED_COPY, type UnifiedChatItem } from './unifiedFeed.ts'
import { ROOM_COPY } from './rooms/roomsModel.ts'

const COLLAPSED_LIMIT = 8

interface PinnedTileProps {
  item: UnifiedChatItem
  active: boolean
  frozen: boolean
  canWrite: boolean
  onOpen: (item: UnifiedChatItem) => void
  onUnpin: (item: UnifiedChatItem) => void
  onRenameRoom?: (item: UnifiedChatItem) => void
  onDeleteRoom?: (item: UnifiedChatItem) => void
}

const PinnedTile = memo(function PinnedTile({
  item,
  active,
  frozen,
  canWrite,
  onOpen,
  onUnpin,
  onRenameRoom,
  onDeleteRoom,
}: PinnedTileProps) {
  const badgeTone =
    !frozen && item.state === 'waiting'
      ? 'waiting'
      : !frozen && item.state === 'failed'
        ? 'failed'
        : !frozen && item.state === 'running'
          ? 'running'
          : item.unread
            ? 'unread'
            : undefined

  const faceState: AvatarState =
    frozen && (item.state === 'waiting' || item.state === 'running')
      ? 'idle'
      : item.state === 'idle' && item.row?.unavailable
        ? 'resting'
        : item.state

  return (
    <li className="unified-pin-cell" data-current={active ? '' : undefined}>
      <button
        type="button"
        className="unified-pin-btn"
        data-current={active ? '' : undefined}
        title={item.title}
        onClick={() => onOpen(item)}>
        <span className="unified-pin-avatar-wrap">
          {item.kind === 'room' ? (
            <RoomAvatarCollage avatars={item.memberAvatars ?? []} signature={item.memberSignature ?? ''} size={36} />
          ) : (
            <AgentAvatar avatar={item.row?.avatar ?? 'unknown'} size={36} state={faceState} still />
          )}
          {badgeTone && <span className="unified-pin-dot" data-tone={badgeTone} aria-hidden="true" />}
        </span>
        <span className="unified-pin-label">
          <VisibleText text={item.title} />
        </span>
      </button>
      {canWrite && (
        <Menu
          label={item.title}
          placement="bottom-end"
          context={rowOf('.unified-pin-cell')}
          sections={[
            {
              id: 'pin',
              items: [
                {
                  id: 'unpin',
                  label: UNIFIED_COPY.unpin,
                  leading: <Icon icon={PinOff} size={14} />,
                  onSelect: () => onUnpin(item),
                },
                ...(item.kind === 'room' && onRenameRoom
                  ? [
                      {
                        id: 'rename',
                        label: ROOM_COPY.renameRoom,
                        leading: <Icon icon={EditGlyph} size={14} />,
                        onSelect: () => onRenameRoom(item),
                      },
                    ]
                  : []),
                ...(item.kind === 'room' && onDeleteRoom
                  ? [
                      {
                        id: 'delete',
                        label: ROOM_COPY.deleteRoom,
                        danger: true,
                        leading: <Icon icon={TrashGlyph} size={14} />,
                        onSelect: () => onDeleteRoom(item),
                      },
                    ]
                  : []),
              ],
            },
          ]}
          trigger={props => <button {...props} type="button" tabIndex={-1} className="unified-pin-context-anchor" aria-hidden="true" />}
        />
      )}
    </li>
  )
})

export function UnifiedPinnedGrid({
  items,
  activeKey,
  frozen,
  canWrite,
  onOpen,
  onUnpin,
  onRenameRoom,
  onDeleteRoom,
}: {
  items: readonly UnifiedChatItem[]
  activeKey?: string
  frozen: boolean
  canWrite: boolean
  onOpen: (item: UnifiedChatItem) => void
  onUnpin: (item: UnifiedChatItem) => void
  onRenameRoom?: (item: UnifiedChatItem) => void
  onDeleteRoom?: (item: UnifiedChatItem) => void
}) {
  const [expanded, setExpanded] = useState(false)
  if (items.length === 0) return null
  const overflow = items.length > COLLAPSED_LIMIT
  const shown = expanded || !overflow ? items : items.slice(0, COLLAPSED_LIMIT)

  return (
    <section className="space-group unified-pins-section" aria-label={UNIFIED_COPY.pinned}>
      <ul className="unified-pins-grid">
        {shown.map(item => (
          <PinnedTile
            key={item.key}
            item={item}
            active={activeKey === item.key}
            frozen={frozen}
            canWrite={canWrite}
            onOpen={onOpen}
            onUnpin={onUnpin}
            onRenameRoom={onRenameRoom}
            onDeleteRoom={onDeleteRoom}
          />
        ))}
      </ul>
      {overflow && (
        <button type="button" className="unified-pins-toggle" onClick={() => setExpanded(v => !v)}>
          <Icon icon={expanded ? ChevronUp : ChevronDown} size={12} />
          <span>{expanded ? UNIFIED_COPY.collapsePins : UNIFIED_COPY.expandPins(items.length)}</span>
        </button>
      )}
    </section>
  )
}
