import { memo, useMemo, useState } from 'react'
import { ChevronDown, ChevronUp, Pin, PinOff } from 'lucide-react'
import { ChevronRightGlyph, Collapse, EditGlyph, ICON_STROKE, Icon, Tooltip, TrashGlyph } from '@latch-code/ui'
import { FoldMark } from '../components/ProjectNavigation.tsx'
import { Menu, rowOf } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { formatNumber, useLocale } from '../core/i18n.ts'
import { AgentAvatar } from './AgentAvatar.tsx'
import { RoomAvatarCollage } from './RoomAvatarCollage.tsx'
import type { AvatarState } from './avatarFace.ts'
import { UNIFIED_COPY, unifiedPinsFoldSummary, type UnifiedChatItem } from './unifiedFeed.ts'
import { ROOM_COPY } from './rooms/roomsModel.ts'

const COLLAPSED_LIMIT = 4

interface PinnedTileProps {
  item: UnifiedChatItem
  active: boolean
  frozen: boolean
  canWrite: boolean
  onOpen: (item: UnifiedChatItem) => void
  onPrefetch?: (item: UnifiedChatItem) => void
  onUnpin: (item: UnifiedChatItem) => void
  onRenameRoom?: (item: UnifiedChatItem) => void
  onDeleteRoom?: (item: UnifiedChatItem) => void
}

function sameAvatar(a: UnifiedChatItem['row'], b: UnifiedChatItem['row']): boolean {
  const av1 = a?.avatar
  const av2 = b?.avatar
  if (av1 === av2) return true
  if (!av1 || !av2 || av1 === 'unknown' || av2 === 'unknown') return false
  if (av1.kind !== av2.kind || av1.hue !== av2.hue || av1.bracket !== av2.bracket || av1.eyes !== av2.eyes) return false
  if (av1.kind === 'matrix' && av2.kind === 'matrix') return av1.icon === av2.icon && av1.tone === av2.tone
  if (av1.kind === 'image' && av2.kind === 'image') return av1.image === av2.image
  return true
}

function samePinnedTileProps(prev: PinnedTileProps, next: PinnedTileProps): boolean {
  return (
    prev.active === next.active
    && prev.frozen === next.frozen
    && prev.canWrite === next.canWrite
    && prev.item.key === next.item.key
    && prev.item.kind === next.item.kind
    && prev.item.title === next.item.title
    && prev.item.state === next.item.state
    && prev.item.unread === next.item.unread
    && prev.item.pinnedAt === next.item.pinnedAt
    && prev.item.revision === next.item.revision
    && prev.item.memberSignature === next.item.memberSignature
    && prev.item.room?.liveRevision === next.item.room?.liveRevision
    && (prev.item.room?.activeSpeakers?.length ?? 0) === (next.item.room?.activeSpeakers?.length ?? 0)
    && prev.item.room?.attention?.kind === next.item.room?.attention?.kind
    && prev.item.room?.attention?.count === next.item.room?.attention?.count
    && (prev.item.room?.memberIds.join(',') ?? '') === (next.item.room?.memberIds.join(',') ?? '')
    && prev.item.row?.unavailable === next.item.row?.unavailable
    && sameAvatar(prev.item.row, next.item.row)
    && prev.onOpen === next.onOpen
    && prev.onPrefetch === next.onPrefetch
    && prev.onUnpin === next.onUnpin
    && prev.onRenameRoom === next.onRenameRoom
    && prev.onDeleteRoom === next.onDeleteRoom
  )
}

const PinnedTile = memo(function PinnedTile({
  item,
  active,
  frozen,
  canWrite,
  onOpen,
  onPrefetch,
  onUnpin,
  onRenameRoom,
  onDeleteRoom,
}: PinnedTileProps) {
  useLocale()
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
        onClick={() => onOpen(item)}
        onMouseEnter={() => onPrefetch?.(item)}
        onFocus={() => onPrefetch?.(item)}>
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
}, samePinnedTileProps)

export const UnifiedPinnedGrid = memo(function UnifiedPinnedGrid({
  items,
  activeKey,
  frozen,
  canWrite,
  folded: controlledFolded,
  onToggleFold,
  onOpen,
  onPrefetch,
  onUnpin,
  onRenameRoom,
  onDeleteRoom,
}: {
  items: readonly UnifiedChatItem[]
  activeKey?: string
  frozen: boolean
  canWrite: boolean
  folded?: boolean
  onToggleFold?: () => void
  onOpen: (item: UnifiedChatItem) => void
  onPrefetch?: (item: UnifiedChatItem) => void
  onUnpin: (item: UnifiedChatItem) => void
  onRenameRoom?: (item: UnifiedChatItem) => void
  onDeleteRoom?: (item: UnifiedChatItem) => void
}) {
  useLocale()
  const [localFolded, setLocalFolded] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const folded = controlledFolded ?? localFolded
  const handleToggleFold = onToggleFold ?? (() => setLocalFolded(v => !v))
  const hidden = useMemo(() => (folded ? unifiedPinsFoldSummary(items, frozen) : undefined), [folded, items, frozen])
  if (items.length === 0) return null
  const overflow = items.length > COLLAPSED_LIMIT
  const shown = expanded || !overflow ? items : items.slice(0, COLLAPSED_LIMIT)

  return (
    <section className="space-group unified-pins-section" aria-label={UNIFIED_COPY.pinned} data-folded={folded ? '' : undefined}>
      <div className="shelf-head unified-pins-head" data-folded={folded ? '' : undefined}>
        <Tooltip content={hidden?.words || undefined}>
          <button type="button" className="shelf-toggle unified-pins-head-btn" aria-expanded={!folded} onClick={handleToggleFold}>
            <Icon icon={Pin} size={12} className="unified-pins-lead" />
            <span className="shelf-label">{UNIFIED_COPY.pinned}</span>
            <ChevronRightGlyph className="shelf-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
            <span className="unified-pins-tail">
              {hidden && <FoldMark mark={hidden.mark} />}
              <span className="shelf-count">{formatNumber(items.length)}</span>
            </span>
          </button>
        </Tooltip>
      </div>
      <Collapse open={!folded}>
        <ul className="unified-pins-grid">
          {shown.map(item => (
            <PinnedTile
              key={item.key}
              item={item}
              active={activeKey === item.key}
              frozen={frozen}
              canWrite={canWrite}
              onOpen={onOpen}
              onPrefetch={onPrefetch}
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
      </Collapse>
    </section>
  )
})
