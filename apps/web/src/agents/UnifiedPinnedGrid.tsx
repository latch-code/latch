import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { ArrowUpToLine, ChevronDown, ChevronUp, Pin, PinOff } from 'lucide-react'
import { ChevronRightGlyph, Collapse, EditGlyph, ICON_STROKE, Icon, Tooltip, TrashGlyph, motionAllowed } from '@latch-code/ui'
import { FoldMark } from '../components/ProjectNavigation.tsx'
import { Menu, rowOf } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { formatNumber, useLocale } from '../core/i18n.ts'
import { AgentAvatar } from './AgentAvatar.tsx'
import { RoomAvatarCollage } from './RoomAvatarCollage.tsx'
import type { AvatarState } from './avatarFace.ts'
import { UNIFIED_COPY, unifiedPinsFoldSummary, type UnifiedChatItem } from './unifiedFeed.ts'
import { ROOM_COPY } from './rooms/roomsModel.ts'

const PIN_TILE_MIN_WIDTH = 56
const PIN_COL_GAP = 4
const PIN_COLS_MIN = 3
const PIN_COLS_MAX = 8
const DRAG_THRESHOLD = 6
const GRID_DRAG_PAD = 28

/** Computes how many pinned tiles fit cleanly per row for a given container width so widening the sidebar reveals more pins. */
export function computePinGridColumns(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 4
  const inner = Math.max(0, containerWidth - 4)
  const raw = Math.floor((inner + PIN_COL_GAP) / (PIN_TILE_MIN_WIDTH + PIN_COL_GAP))
  return Math.max(PIN_COLS_MIN, Math.min(PIN_COLS_MAX, raw))
}

function moveKeyInList(list: readonly string[], key: string, toIndex: number): string[] {
  const fromIndex = list.indexOf(key)
  if (fromIndex < 0 || fromIndex === toIndex || toIndex < 0 || toIndex >= list.length) return [...list]
  const next = list.slice()
  const [moved] = next.splice(fromIndex, 1)
  if (moved !== undefined) next.splice(toIndex, 0, moved)
  return next
}

interface PinnedTileProps {
  item: UnifiedChatItem
  index: number
  active: boolean
  frozen: boolean
  canWrite: boolean
  canReorder: boolean
  dragging: boolean
  cellRef: (key: string, el: HTMLLIElement | null) => void
  onPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>, itemKey: string) => void
  onClickCapture?: (event: ReactMouseEvent<HTMLButtonElement>, itemKey: string) => void
  onKeyDown?: (event: ReactKeyEvent<HTMLButtonElement>, itemKey: string) => void
  onOpen: (item: UnifiedChatItem) => void
  onPrefetch?: (item: UnifiedChatItem) => void
  onUnpin: (item: UnifiedChatItem) => void
  onMoveFirst?: (item: UnifiedChatItem) => void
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
    prev.index === next.index
    && prev.active === next.active
    && prev.frozen === next.frozen
    && prev.canWrite === next.canWrite
    && prev.canReorder === next.canReorder
    && prev.dragging === next.dragging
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
    && prev.cellRef === next.cellRef
    && prev.onPointerDown === next.onPointerDown
    && prev.onClickCapture === next.onClickCapture
    && prev.onKeyDown === next.onKeyDown
    && prev.onOpen === next.onOpen
    && prev.onPrefetch === next.onPrefetch
    && prev.onUnpin === next.onUnpin
    && prev.onMoveFirst === next.onMoveFirst
    && prev.onRenameRoom === next.onRenameRoom
    && prev.onDeleteRoom === next.onDeleteRoom
  )
}

const PinnedTile = memo(function PinnedTile({
  item,
  index,
  active,
  frozen,
  canWrite,
  canReorder,
  dragging,
  cellRef,
  onPointerDown,
  onClickCapture,
  onKeyDown,
  onOpen,
  onPrefetch,
  onUnpin,
  onMoveFirst,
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
    <li
      ref={el => cellRef(item.key, el)}
      className="unified-pin-cell"
      data-pin-key={item.key}
      data-current={active ? '' : undefined}
      data-drag-source={dragging ? '' : undefined}>
      <button
        type="button"
        className="unified-pin-btn"
        data-current={active ? '' : undefined}
        aria-keyshortcuts={canReorder ? 'Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown' : undefined}
        title={canReorder ? `${item.title} · ${UNIFIED_COPY.reorderPinHint}` : item.title}
        onPointerDown={onPointerDown ? event => onPointerDown(event, item.key) : undefined}
        onClickCapture={onClickCapture ? event => onClickCapture(event, item.key) : undefined}
        onKeyDown={onKeyDown ? event => onKeyDown(event, item.key) : undefined}
        onClick={() => onOpen(item)}
        onMouseEnter={() => {
          if (!dragging) onPrefetch?.(item)
        }}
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
      {(canWrite || (canReorder && index > 0 && onMoveFirst)) && (
        <Menu
          label={item.title}
          placement="bottom-end"
          context={rowOf('.unified-pin-cell')}
          sections={[
            {
              id: 'pin',
              items: [
                ...(canReorder && index > 0 && onMoveFirst
                  ? [
                      {
                        id: 'move-first',
                        label: UNIFIED_COPY.movePinFirst,
                        leading: <Icon icon={ArrowUpToLine} size={14} />,
                        onSelect: () => onMoveFirst(item),
                      },
                    ]
                  : []),
                ...(canWrite
                  ? [
                      {
                        id: 'unpin',
                        label: UNIFIED_COPY.unpin,
                        leading: <Icon icon={PinOff} size={14} />,
                        onSelect: () => onUnpin(item),
                      },
                    ]
                  : []),
                ...(canWrite && item.kind === 'room' && onRenameRoom
                  ? [
                      {
                        id: 'rename',
                        label: ROOM_COPY.renameRoom,
                        leading: <Icon icon={EditGlyph} size={14} />,
                        onSelect: () => onRenameRoom(item),
                      },
                    ]
                  : []),
                ...(canWrite && item.kind === 'room' && onDeleteRoom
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
  onReorder,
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
  onReorder?: (orderedKeys: string[]) => void
  onOpen: (item: UnifiedChatItem) => void
  onPrefetch?: (item: UnifiedChatItem) => void
  onUnpin: (item: UnifiedChatItem) => void
  onRenameRoom?: (item: UnifiedChatItem) => void
  onDeleteRoom?: (item: UnifiedChatItem) => void
}) {
  useLocale()
  const [localFolded, setLocalFolded] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [columns, setColumns] = useState(4)
  const [dragPreview, setDragPreview] = useState<{ key: string; order: string[] } | null>(null)

  const sectionRef = useRef<HTMLElement>(null)
  const gridRef = useRef<HTMLUListElement>(null)
  const cellRefs = useRef(new Map<string, HTMLLIElement>())
  const prevRectsRef = useRef<Map<string, DOMRect> | null>(null)
  const draggedKeyRef = useRef<string | null>(null)
  const refocusKeyRef = useRef<string | null>(null)
  const cancelDragRef = useRef<(() => void) | null>(null)

  const folded = controlledFolded ?? localFolded
  const handleToggleFold = onToggleFold ?? (() => setLocalFolded(v => !v))
  const hidden = useMemo(() => (folded ? unifiedPinsFoldSummary(items, frozen) : undefined), [folded, items, frozen])

  // Track section width via ResizeObserver so widening the sidebar adds columns and reveals more pinned items in row 1.
  useLayoutEffect(() => {
    const node = sectionRef.current
    if (!node) return undefined
    const sync = () => {
      const width = Math.round(node.getBoundingClientRect().width)
      if (width > 0) setColumns(prev => (prev === computePinGridColumns(width) ? prev : computePinGridColumns(width)))
    }
    sync()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(sync)
    observer.observe(node)
    return () => observer.disconnect()
  }, [items.length])

  const itemsByKey = useMemo(() => {
    const map = new Map<string, UnifiedChatItem>()
    for (const item of items) map.set(item.key, item)
    return map
  }, [items])

  const allKeys = useMemo(() => items.map(item => item.key), [items])
  const allKeysRef = useRef(allKeys)
  allKeysRef.current = allKeys
  const onReorderRef = useRef(onReorder)
  onReorderRef.current = onReorder
  const columnsRef = useRef(columns)
  columnsRef.current = columns

  // Cancel active drag cleanly if the pinned set changes externally or component unmounts.
  const keysSignature = allKeys.join('\0')
  useEffect(() => {
    return () => {
      cancelDragRef.current?.()
    }
  }, [keysSignature])

  const overflow = items.length > columns
  const baseShown = expanded || !overflow ? items : items.slice(0, columns)
  const shown = useMemo(() => {
    if (!dragPreview) return baseShown
    const ordered: UnifiedChatItem[] = []
    for (const key of dragPreview.order) {
      const found = itemsByKey.get(key)
      if (found) ordered.push(found)
    }
    return ordered.length === baseShown.length ? ordered : baseShown
  }, [dragPreview, baseShown, itemsByKey])

  const shownKeys = useMemo(() => shown.map(item => item.key), [shown])
  const shownKeysRef = useRef(shownKeys)
  shownKeysRef.current = shownKeys
  const shownSignature = shownKeys.join('\0')

  const registerCell = useCallback((key: string, el: HTMLLIElement | null) => {
    if (el) cellRefs.current.set(key, el)
    else cellRefs.current.delete(key)
  }, [])

  const captureRects = useCallback(() => {
    if (!motionAllowed()) return
    const map = new Map<string, DOMRect>()
    for (const [k, el] of cellRefs.current) map.set(k, el.getBoundingClientRect())
    prevRectsRef.current = map
  }, [])

  // Smooth FLIP slide animation whenever visible tile positions change during drag or keyboard reorder.
  useLayoutEffect(() => {
    const refocusKey = refocusKeyRef.current
    if (refocusKey) {
      refocusKeyRef.current = null
      const btn = cellRefs.current.get(refocusKey)?.querySelector<HTMLButtonElement>('.unified-pin-btn')
      if (btn?.isConnected) btn.focus({ preventScroll: true })
    }
    const prev = prevRectsRef.current
    prevRectsRef.current = null
    if (!prev || !motionAllowed()) return
    for (const [k, el] of cellRefs.current) {
      if (dragPreview?.key === k) continue
      const oldRect = prev.get(k)
      if (!oldRect) continue
      const newRect = el.getBoundingClientRect()
      const dx = oldRect.left - newRect.left
      const dy = oldRect.top - newRect.top
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
      el.style.transition = 'none'
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`
      void el.offsetWidth
      el.style.transition = 'transform 180ms cubic-bezier(0.2, 0.9, 0.2, 1)'
      el.style.transform = ''
      const clear = () => {
        el.style.transition = ''
      }
      el.addEventListener('transitionend', clear, { once: true })
    }
  }, [shownSignature, dragPreview?.key])

  const commitVisibleOrder = useCallback((nextVisible: readonly string[]) => {
    const save = onReorderRef.current
    if (!save) return
    const visibleSet = new Set(nextVisible)
    const rest = allKeysRef.current.filter(key => !visibleSet.has(key))
    save([...nextVisible, ...rest])
  }, [])

  const handleMoveFirst = useCallback(
    (item: UnifiedChatItem) => {
      if (!onReorderRef.current) return
      const next = moveKeyInList(allKeysRef.current, item.key, 0)
      if (next.join('\0') === allKeysRef.current.join('\0')) return
      captureRects()
      onReorderRef.current(next)
    },
    [captureRects],
  )

  const canReorder = Boolean(onReorder) && items.length > 1

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, itemKey: string) => {
      if (!onReorderRef.current || shownKeysRef.current.length <= 1 || cancelDragRef.current) return
      if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return
      // Leave touch vertical scroll untouched on mobile; touch users can still promote via context menu.
      if (event.pointerType === 'touch') return
      const button: HTMLButtonElement = event.currentTarget
      const grid = gridRef.current
      if (!grid) return

      const { pointerId, clientX: startX, clientY: startY } = event
      const initialRect = button.getBoundingClientRect()
      const grabOffsetX = startX - initialRect.left
      const grabOffsetY = startY - initialRect.top

      draggedKeyRef.current = null
      const controller = new AbortController()
      const { signal } = controller

      let ghost: HTMLElement | undefined
      let initialOrder: string[] | undefined
      let activeOrder: string[] | undefined
      let frame = 0
      let x = startX
      let y = startY

      const stop = (commit: boolean) => {
        controller.abort()
        cancelDragRef.current = null
        cancelAnimationFrame(frame)
        ghost?.remove()
        delete document.documentElement.dataset.pinDragging
        if (button.hasPointerCapture(pointerId)) button.releasePointerCapture(pointerId)
        const startOrder = initialOrder
        const finalOrder = activeOrder
        initialOrder = undefined
        activeOrder = undefined
        if (commit && startOrder && finalOrder && finalOrder.join('\0') !== startOrder.join('\0')) {
          commitVisibleOrder(finalOrder)
        }
        setDragPreview(null)
      }

      const targetIndexAt = (px: number, py: number, order: readonly string[]): number => {
        const gridRect = grid.getBoundingClientRect()
        if (
          px < gridRect.left - GRID_DRAG_PAD
          || px > gridRect.right + GRID_DRAG_PAD
          || py < gridRect.top - GRID_DRAG_PAD
          || py > gridRect.bottom + GRID_DRAG_PAD
        ) {
          return order.indexOf(itemKey)
        }
        // Use untransformed offsetLeft/offsetTop relative to grid so in-flight FLIP transforms never cause oscillation.
        let bestIdx = order.indexOf(itemKey)
        let bestDist = Infinity
        for (let i = 0; i < order.length; i += 1) {
          const el = cellRefs.current.get(order[i]!)
          if (!el) continue
          const left = gridRect.left + el.offsetLeft
          const top = gridRect.top + el.offsetTop
          const width = el.offsetWidth
          const height = el.offsetHeight
          if (px >= left && px <= left + width && py >= top && py <= top + height) return i
          const cx = left + width / 2
          const cy = top + height / 2
          const dist = Math.hypot(px - cx, py - cy)
          if (dist < bestDist) {
            bestDist = dist
            bestIdx = i
          }
        }
        return bestIdx
      }

      const paint = () => {
        frame = 0
        if (!ghost || !activeOrder) return
        ghost.style.transform = `translate3d(${Math.round(x - grabOffsetX)}px, ${Math.round(y - grabOffsetY)}px, 0) scale(1.06)`
        const target = targetIndexAt(x, y, activeOrder)
        const current = activeOrder.indexOf(itemKey)
        if (target >= 0 && target !== current) {
          const next = moveKeyInList(activeOrder, itemKey, target)
          activeOrder = next
          captureRects()
          setDragPreview({ key: itemKey, order: next })
        }
      }

      const schedule = () => {
        if (ghost && !frame) frame = requestAnimationFrame(paint)
      }

      button.setPointerCapture(pointerId)
      cancelDragRef.current = () => stop(false)

      button.addEventListener(
        'pointermove',
        moved => {
          if (moved.pointerId !== pointerId) return
          x = moved.clientX
          y = moved.clientY
          if (!ghost) {
            if (Math.hypot(x - startX, y - startY) < DRAG_THRESHOLD) return
            draggedKeyRef.current = itemKey
            initialOrder = shownKeysRef.current.slice()
            activeOrder = initialOrder.slice()
            const clone = button.cloneNode(true) as HTMLElement
            clone.removeAttribute('id')
            clone.setAttribute('aria-hidden', 'true')
            clone.tabIndex = -1
            clone.className = 'unified-pin-btn unified-pin-drag-ghost'
            clone.style.width = `${Math.round(initialRect.width)}px`
            clone.style.height = `${Math.round(initialRect.height)}px`
            clone.style.transform = `translate3d(${Math.round(x - grabOffsetX)}px, ${Math.round(y - grabOffsetY)}px, 0) scale(1.06)`
            ghost = clone
            document.documentElement.dataset.pinDragging = ''
            document.body.append(clone)
            setDragPreview({ key: itemKey, order: activeOrder })
          }
          schedule()
        },
        { signal },
      )

      button.addEventListener(
        'pointerup',
        released => {
          if (released.pointerId !== pointerId) return
          stop(Boolean(ghost))
        },
        { signal },
      )
      button.addEventListener('lostpointercapture', () => stop(false), { signal })
      button.addEventListener('pointercancel', () => stop(false), { signal })
      window.addEventListener('blur', () => stop(false), { signal })
      window.addEventListener(
        'keydown',
        key => {
          if (key.key !== 'Escape') return
          key.preventDefault()
          key.stopPropagation()
          stop(false)
        },
        { capture: true, signal },
      )
    },
    [captureRects, commitVisibleOrder],
  )

  const handleClickCapture = useCallback((event: ReactMouseEvent<HTMLButtonElement>, itemKey: string) => {
    if (event.detail && draggedKeyRef.current === itemKey) {
      event.preventDefault()
      event.stopPropagation()
    }
    draggedKeyRef.current = null
  }, [])

  const handleKeyDown = useCallback(
    (event: ReactKeyEvent<HTMLButtonElement>, itemKey: string) => {
      if (!onReorderRef.current || cancelDragRef.current) return
      if (!event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return
      const cols = columnsRef.current
      const delta =
        event.key === 'ArrowLeft'
          ? -1
          : event.key === 'ArrowRight'
            ? 1
            : event.key === 'ArrowUp'
              ? -cols
              : event.key === 'ArrowDown'
                ? cols
                : 0
      if (delta === 0) return
      const visible = shownKeysRef.current
      const from = visible.indexOf(itemKey)
      const to = from + delta
      if (from < 0 || to < 0 || to >= visible.length) return
      event.preventDefault()
      refocusKeyRef.current = itemKey
      captureRects()
      commitVisibleOrder(moveKeyInList(visible, itemKey, to))
    },
    [captureRects, commitVisibleOrder],
  )

  if (items.length === 0) return null

  return (
    <section
      ref={sectionRef}
      className="space-group unified-pins-section"
      aria-label={UNIFIED_COPY.pinned}
      data-folded={folded ? '' : undefined}
      data-reordering={dragPreview ? '' : undefined}>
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
        <ul ref={gridRef} className="unified-pins-grid" data-cols={columns} style={{ '--pin-cols': String(columns) } as CSSProperties}>
          {shown.map((item, index) => (
            <PinnedTile
              key={item.key}
              item={item}
              index={index}
              active={activeKey === item.key}
              frozen={frozen}
              canWrite={canWrite}
              canReorder={canReorder}
              dragging={dragPreview?.key === item.key}
              cellRef={registerCell}
              onPointerDown={canReorder ? handlePointerDown : undefined}
              onClickCapture={canReorder ? handleClickCapture : undefined}
              onKeyDown={canReorder ? handleKeyDown : undefined}
              onOpen={onOpen}
              onPrefetch={onPrefetch}
              onUnpin={onUnpin}
              onMoveFirst={canReorder ? handleMoveFirst : undefined}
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
