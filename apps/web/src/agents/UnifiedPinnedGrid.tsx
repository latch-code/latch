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
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { ArrowUpToLine, ChevronDown, ChevronUp, Laptop, Pin, PinOff, Users } from 'lucide-react'
import { ChevronRightGlyph, Collapse, EditGlyph, ICON_STROKE, Icon, Tooltip, TrashGlyph, motionAllowed } from '@latch-code/ui'
import { StateMark } from '../components/SessionStatus.tsx'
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
const DRAG_THRESHOLD = 5
const SLOT_HYSTERESIS = 4

/** Computes how many pinned tiles fit per row for a given container width so widening the sidebar reveals more pins. */
export function computePinGridColumns(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return 4
  const inner = Math.max(0, containerWidth - 4)
  const raw = Math.floor((inner + PIN_COL_GAP) / (PIN_TILE_MIN_WIDTH + PIN_COL_GAP))
  return Math.max(PIN_COLS_MIN, Math.min(PIN_COLS_MAX, raw))
}

/**
 * Visual column count for the pinned grid: never expands past the actual pin count (with a minimum of 3) so small
 * pinned lists stay visually steady and readable while widening the sidebar instead of jumping into cramped left tracks.
 */
export function computePinDisplayColumns(containerWidth: number, itemCount: number): number {
  const capacity = computePinGridColumns(containerWidth)
  return Math.min(capacity, Math.max(PIN_COLS_MIN, itemCount))
}

function moveKeyInList(list: readonly string[], key: string, toIndex: number): string[] {
  const fromIndex = list.indexOf(key)
  if (fromIndex < 0 || fromIndex === toIndex || toIndex < 0 || toIndex >= list.length) return [...list]
  const next = list.slice()
  const [moved] = next.splice(fromIndex, 1)
  if (moved !== undefined) next.splice(toIndex, 0, moved)
  return next
}

interface SlotBox {
  left: number
  top: number
  right: number
  bottom: number
  cx: number
  cy: number
}

interface PinnedTileProps {
  item: UnifiedChatItem
  index: number
  active: boolean
  frozen: boolean
  canWrite: boolean
  canReorder: boolean
  cellRef: (key: string, el: HTMLLIElement | null) => void
  onPointerDown?: (event: ReactPointerEvent<HTMLButtonElement>, itemKey: string) => void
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
    && prev.item.key === next.item.key
    && prev.item.kind === next.item.kind
    && prev.item.title === next.item.title
    && prev.item.state === next.item.state
    && prev.item.unread === next.item.unread
    && prev.item.unreadMention === next.item.unreadMention
    && prev.item.muted === next.item.muted
    && prev.item.pinnedAt === next.item.pinnedAt
    && prev.item.revision === next.item.revision
    && prev.item.memberSignature === next.item.memberSignature
    && (prev.item.room?.activeSpeakers?.length ?? 0) === (next.item.room?.activeSpeakers?.length ?? 0)
    && prev.item.room?.attention?.kind === next.item.room?.attention?.kind
    && prev.item.room?.attention?.count === next.item.room?.attention?.count
    && (prev.item.room?.memberIds.join(',') ?? '') === (next.item.room?.memberIds.join(',') ?? '')
    && prev.item.row?.unavailable === next.item.row?.unavailable
    && prev.item.remoteComputer?.hostId === next.item.remoteComputer?.hostId
    && prev.item.remoteComputer?.live === next.item.remoteComputer?.live
    && prev.item.remoteComputer?.name === next.item.remoteComputer?.name
    && sameAvatar(prev.item.row, next.item.row)
    && prev.cellRef === next.cellRef
    && prev.onPointerDown === next.onPointerDown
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
  cellRef,
  onPointerDown,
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
        : item.unreadMention
          ? 'mention'
          : !frozen && item.state === 'running'
            ? 'running'
            : item.unread
              ? item.muted
                ? 'muted'
                : 'unread'
              : undefined

  const faceState: AvatarState =
    frozen && (item.state === 'waiting' || item.state === 'running')
      ? 'idle'
      : item.state === 'idle' && item.row?.unavailable
        ? 'resting'
        : item.state

  const remote = item.remoteComputer
  const labelHint = remote ? `${item.title} · ${remote.name}` : item.title

  return (
    <li ref={el => cellRef(item.key, el)} className="unified-pin-cell" data-pin-key={item.key} data-current={active ? '' : undefined}>
      <button
        type="button"
        className="unified-pin-btn"
        data-current={active ? '' : undefined}
        aria-keyshortcuts={canReorder ? 'Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown' : undefined}
        title={canReorder ? `${labelHint} · ${UNIFIED_COPY.reorderPinHint}` : labelHint}
        onPointerDown={onPointerDown ? event => onPointerDown(event, item.key) : undefined}
        onKeyDown={onKeyDown ? event => onKeyDown(event, item.key) : undefined}
        onClick={() => onOpen(item)}
        onMouseEnter={() => {
          if (!document.documentElement.hasAttribute('data-pin-dragging')) onPrefetch?.(item)
        }}
        onFocus={() => onPrefetch?.(item)}>
        <span className="unified-pin-avatar-wrap">
          {remote ? (
            item.kind === 'room' ? (
              <span className="unified-pin-remote-room" aria-hidden="true">
                <Icon icon={Users} size={16} />
              </span>
            ) : remote.avatar ? (
              <AgentAvatar avatar={remote.avatar} size={32} state={!remote.live ? 'resting' : faceState} still />
            ) : (
              <span className="remote-agent-monogram" data-size="32" data-state={!remote.live ? 'resting' : faceState} aria-hidden="true">
                {Array.from(item.title.trim())[0]?.toUpperCase() || 'A'}
              </span>
            )
          ) : item.kind === 'room' ? (
            <RoomAvatarCollage avatars={item.memberAvatars ?? []} signature={item.memberSignature ?? ''} size={32} />
          ) : (
            <AgentAvatar avatar={item.row?.avatar ?? 'unknown'} size={32} state={faceState} still />
          )}
          {remote && (
            <span className="unified-pin-remote-badge" title={remote.name} aria-hidden="true">
              <Icon icon={Laptop} size={12} />
            </span>
          )}
          {badgeTone && <span className="unified-pin-dot" data-tone={badgeTone} aria-hidden="true" />}
        </span>
        <span className="unified-pin-label">
          <VisibleText text={item.title} />
        </span>
      </button>
      {(canWrite || Boolean(remote) || (canReorder && index > 0 && onMoveFirst)) && (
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
                ...(canWrite || Boolean(remote)
                  ? [
                      {
                        id: 'unpin',
                        label: UNIFIED_COPY.unpin,
                        leading: <Icon icon={PinOff} size={14} />,
                        onSelect: () => onUnpin(item),
                      },
                    ]
                  : []),
                ...(canWrite && !remote && item.kind === 'room' && onRenameRoom
                  ? [
                      {
                        id: 'rename',
                        label: ROOM_COPY.renameRoom,
                        leading: <Icon icon={EditGlyph} size={14} />,
                        onSelect: () => onRenameRoom(item),
                      },
                    ]
                  : []),
                ...(canWrite && !remote && item.kind === 'room' && onDeleteRoom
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
  expanded,
  onExpand,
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
  expanded: boolean
  onExpand: (expanded: boolean) => void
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
  const [capacity, setCapacity] = useState(4)
  const [undo, setUndo] = useState<{ previous: string[]; expected: string; key: string }>()

  const sectionRef = useRef<HTMLElement>(null)
  const gridRef = useRef<HTMLUListElement>(null)
  const cellRefs = useRef(new Map<string, HTMLLIElement>())
  const prevRectsRef = useRef<Map<string, DOMRect> | null>(null)
  const clearTransformsOnCommitRef = useRef(false)
  const refocusKeyRef = useRef<string | null>(null)
  const cancelDragRef = useRef<(() => void) | null>(null)

  const folded = controlledFolded ?? localFolded
  const handleToggleFold = onToggleFold ?? (() => setLocalFolded(v => !v))
  const hidden = useMemo(() => (folded ? unifiedPinsFoldSummary(items, frozen) : undefined), [folded, items, frozen])

  const hasItems = items.length > 0
  // Track section inline width from ResizeObserverEntry directly (zero forced reflow during sidebar drags).
  useLayoutEffect(() => {
    const node = sectionRef.current
    if (!node) return undefined
    const applyWidth = (rawWidth: number) => {
      const width = Math.round(rawWidth)
      if (width > 0) {
        const next = computePinGridColumns(width)
        setCapacity(prev => (prev === next ? prev : next))
      }
    }
    applyWidth(node.getBoundingClientRect().width)
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(entries => {
      const width = entries[0]?.contentRect.width
      if (width !== undefined) applyWidth(width)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasItems])

  const allKeys = useMemo(() => items.map(item => item.key), [items])
  const allKeysRef = useRef(allKeys)
  allKeysRef.current = allKeys
  const onReorderRef = useRef(onReorder)
  onReorderRef.current = onReorder

  const displayColumns = Math.min(capacity, Math.max(PIN_COLS_MIN, items.length))
  const displayColumnsRef = useRef(displayColumns)
  displayColumnsRef.current = displayColumns

  // Cancel any active drag cleanly if the pinned set changes externally or component unmounts.
  const keysSignature = allKeys.join('\0')
  useEffect(() => {
    return () => {
      cancelDragRef.current?.()
    }
  }, [keysSignature, displayColumns, folded, expanded])
  if (undo && keysSignature !== undo.expected) setUndo(undefined)
  useEffect(() => {
    if (!undo) return undefined
    const expiry = setTimeout(() => setUndo(undefined), 8000)
    return () => clearTimeout(expiry)
  }, [undo])

  const overflow = items.length > capacity
  const shown = useMemo(() => (expanded || !overflow ? items : items.slice(0, capacity)), [expanded, overflow, items, capacity])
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

  // Handle focus restoration, seamless post-drag transform clearing (0px drop jump), and FLIP animation for keyboard/menu moves.
  useLayoutEffect(() => {
    if (clearTransformsOnCommitRef.current) {
      clearTransformsOnCommitRef.current = false
      for (const el of cellRefs.current.values()) {
        el.style.transition = 'none'
        el.style.transform = ''
        delete el.dataset.dragSource
      }
      if (sectionRef.current) delete sectionRef.current.dataset.reordering
      requestAnimationFrame(() => {
        for (const el of cellRefs.current.values()) {
          if (el.style.transition === 'none') el.style.transition = ''
        }
      })
    }
    const refocusKey = refocusKeyRef.current
    if (refocusKey) {
      refocusKeyRef.current = null
      const btn = cellRefs.current.get(refocusKey)?.querySelector<HTMLButtonElement>('.unified-pin-btn')
      if (btn?.isConnected) btn.focus({ preventScroll: true })
    }
    const prev = prevRectsRef.current
    prevRectsRef.current = null
    if (!prev || !motionAllowed()) return
    const moves: { el: HTMLLIElement; dx: number; dy: number }[] = []
    for (const [k, el] of cellRefs.current) {
      const oldRect = prev.get(k)
      if (!oldRect) continue
      const newRect = el.getBoundingClientRect()
      const dx = oldRect.left - newRect.left
      const dy = oldRect.top - newRect.top
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
      moves.push({ el, dx, dy })
    }
    for (const { el, dx, dy } of moves) {
      el.animate([{ transform: `translate3d(${dx}px, ${dy}px, 0)` }, { transform: 'none' }], {
        duration: 180,
        easing: 'cubic-bezier(0.2, 0.9, 0.2, 1)',
      })
    }
  }, [shownSignature])

  const commitVisibleOrder = useCallback((nextVisible: readonly string[], key: string) => {
    const save = onReorderRef.current
    if (!save) return
    const visibleSet = new Set(nextVisible)
    const rest = allKeysRef.current.filter(key => !visibleSet.has(key))
    const next = [...nextVisible, ...rest]
    setUndo({ previous: allKeysRef.current, expected: next.join('\0'), key })
    save(next)
  }, [])

  const handleMoveFirst = useCallback(
    (item: UnifiedChatItem) => {
      if (!onReorderRef.current) return
      const next = moveKeyInList(allKeysRef.current, item.key, 0)
      if (next.join('\0') === allKeysRef.current.join('\0')) return
      captureRects()
      refocusKeyRef.current = item.key
      commitVisibleOrder(next, item.key)
    },
    [captureRects, commitVisibleOrder],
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
      const section = sectionRef.current
      if (!grid || !section) return

      const { pointerId, clientX: startX, clientY: startY } = event
      const initialRect = button.getBoundingClientRect()
      const grabOffsetX = startX - initialRect.left
      const grabOffsetY = startY - initialRect.top

      const controller = new AbortController()
      const { signal } = controller

      let ghost: HTMLElement | undefined
      let initialOrder: string[] | undefined
      let activeOrder: string[] | undefined
      let slotBoxes: SlotBox[] = []
      let gridBounds: DOMRect | undefined
      let sourceCell: HTMLLIElement | undefined
      let currentIndex = -1
      let x = startX
      let y = startY

      const clearAllTransforms = (instant: boolean) => {
        for (const el of cellRefs.current.values()) {
          if (instant) el.style.transition = 'none'
          el.style.transform = ''
          delete el.dataset.dragSource
        }
        delete section.dataset.reordering
        if (instant) {
          requestAnimationFrame(() => {
            for (const el of cellRefs.current.values()) {
              if (el.style.transition === 'none') el.style.transition = ''
            }
          })
        }
      }

      const applyGpuDisplacements = (order: readonly string[]) => {
        if (!initialOrder || slotBoxes.length !== initialOrder.length) return
        const rank = new Map(order.map((key, index) => [key, index]))
        for (let origIdx = 0; origIdx < initialOrder.length; origIdx += 1) {
          const key = initialOrder[origIdx]!
          const el = cellRefs.current.get(key)
          if (!el) continue
          const newIdx = rank.get(key)
          if (newIdx === undefined) continue
          const fromBox = slotBoxes[origIdx]!
          const toBox = slotBoxes[newIdx]!
          const dx = Math.round(toBox.left - fromBox.left)
          const dy = Math.round(toBox.top - fromBox.top)
          el.style.transform = dx === 0 && dy === 0 ? '' : `translate3d(${dx}px, ${dy}px, 0)`
        }
      }

      const targetIndexAt = (px: number, py: number): number => {
        if (!gridBounds || !initialOrder || slotBoxes.length === 0) return currentIndex
        // Clamp pointer into the grid bounds so fast flicks past the left/right edges land cleanly on edge slots.
        const cx = Math.min(Math.max(px, gridBounds.left), gridBounds.right)
        const cy = Math.min(Math.max(py, gridBounds.top), gridBounds.bottom)
        // Direct hit inside a frozen slot box wins immediately with zero oscillation.
        for (let i = 0; i < slotBoxes.length; i += 1) {
          const box = slotBoxes[i]!
          if (cx >= box.left && cx <= box.right && cy >= box.top && cy <= box.bottom) return i
        }
        // Over the 4px gap between tiles: pick nearest center with slight hysteresis so seams never jitter.
        let bestIdx = currentIndex
        let bestDist = Infinity
        let currentDist = Infinity
        for (let i = 0; i < slotBoxes.length; i += 1) {
          const box = slotBoxes[i]!
          const dist = Math.hypot(cx - box.cx, cy - box.cy)
          if (i === currentIndex) currentDist = dist
          if (dist < bestDist) {
            bestDist = dist
            bestIdx = i
          }
        }
        return bestIdx !== currentIndex && bestDist + SLOT_HYSTERESIS < currentDist ? bestIdx : currentIndex
      }

      const suppressNextClick = () => {
        const block = (click: MouseEvent) => {
          click.preventDefault()
          click.stopPropagation()
        }
        window.addEventListener('click', block, { capture: true, once: true })
        setTimeout(() => window.removeEventListener('click', block, { capture: true }), 0)
      }

      const stop = (commit: boolean) => {
        controller.abort()
        cancelDragRef.current = null
        const wasDragging = Boolean(ghost)
        ghost?.remove()
        ghost = undefined
        delete document.documentElement.dataset.pinDragging
        try {
          if (grid.hasPointerCapture?.(pointerId)) grid.releasePointerCapture(pointerId)
        } catch {
          // Ignore if capture was already released.
        }
        if (wasDragging) suppressNextClick()

        const startOrder = initialOrder
        const finalOrder = activeOrder
        initialOrder = undefined
        activeOrder = undefined
        slotBoxes = []
        gridBounds = undefined
        if (sourceCell) {
          delete sourceCell.dataset.dragSource
          sourceCell = undefined
        }

        const changed = Boolean(commit && startOrder && finalOrder && finalOrder.join('\0') !== startOrder.join('\0'))
        if (changed && finalOrder) {
          // Keep cells positioned visually until React commits the new DOM order in useLayoutEffect for a 0px drop jump.
          clearTransformsOnCommitRef.current = true
          commitVisibleOrder(finalOrder, itemKey)
          // Safety cleanup if an external store rejected or deferred the commit.
          requestAnimationFrame(() => {
            if (!clearTransformsOnCommitRef.current) return
            clearTransformsOnCommitRef.current = false
            clearAllTransforms(true)
          })
        } else if (wasDragging) {
          clearAllTransforms(!motionAllowed())
        }
      }

      cancelDragRef.current = () => stop(false)

      // Listen on window (not the moving button!) so DOM layout never triggers lostpointercapture or auto-ends drags.
      window.addEventListener(
        'pointermove',
        moved => {
          if (moved.pointerId !== pointerId) return
          x = moved.clientX
          y = moved.clientY
          if (!ghost) {
            if (Math.hypot(x - startX, y - startY) < DRAG_THRESHOLD) return
            const order = shownKeysRef.current.slice()
            const boxes: SlotBox[] = []
            for (const key of order) {
              const el = cellRefs.current.get(key)
              if (!el) return
              const rect = el.getBoundingClientRect()
              boxes.push({
                left: rect.left,
                top: rect.top,
                right: rect.right,
                bottom: rect.bottom,
                cx: rect.left + rect.width / 2,
                cy: rect.top + rect.height / 2,
              })
            }
            const startIdx = order.indexOf(itemKey)
            if (startIdx < 0) return
            initialOrder = order
            activeOrder = order.slice()
            slotBoxes = boxes
            currentIndex = startIdx
            gridBounds = grid.getBoundingClientRect()
            sourceCell = cellRefs.current.get(itemKey)

            try {
              // Capture on the stationary <ul> container so cursor stays tracked outside the window without ever detaching.
              grid.setPointerCapture(pointerId)
            } catch {
              // Window listeners continue tracking seamlessly even if capture is unavailable.
            }

            const clone = button.cloneNode(true) as HTMLElement
            clone.removeAttribute('id')
            clone.setAttribute('aria-hidden', 'true')
            clone.tabIndex = -1
            clone.className = 'unified-pin-btn unified-pin-drag-ghost'
            clone.style.width = `${Math.round(initialRect.width)}px`
            clone.style.height = `${Math.round(initialRect.height)}px`
            clone.style.transform = `translate3d(${Math.round(x - grabOffsetX)}px, ${Math.round(y - grabOffsetY)}px, 0) scale(1.05)`
            ghost = clone
            document.documentElement.dataset.pinDragging = ''
            section.dataset.reordering = ''
            if (sourceCell) sourceCell.dataset.dragSource = ''
            document.body.append(clone)
          }
          // Update ghost transform synchronously inside pointermove for 0ms 1:1 cursor tracking.
          ghost.style.transform = `translate3d(${Math.round(x - grabOffsetX)}px, ${Math.round(y - grabOffsetY)}px, 0) scale(1.05)`
          const target = targetIndexAt(x, y)
          if (target >= 0 && target !== currentIndex && activeOrder) {
            activeOrder = moveKeyInList(activeOrder, itemKey, target)
            currentIndex = target
            applyGpuDisplacements(activeOrder)
          }
        },
        { signal },
      )

      window.addEventListener(
        'pointerup',
        released => {
          if (released.pointerId !== pointerId) return
          if (ghost && activeOrder) {
            const target = targetIndexAt(released.clientX, released.clientY)
            if (target >= 0 && target !== currentIndex) activeOrder = moveKeyInList(activeOrder, itemKey, target)
          }
          stop(Boolean(ghost))
        },
        { signal },
      )
      window.addEventListener(
        'pointercancel',
        cancelled => {
          if (cancelled.pointerId !== pointerId) return
          stop(false)
        },
        { signal },
      )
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
    [commitVisibleOrder],
  )

  const handleKeyDown = useCallback(
    (event: ReactKeyEvent<HTMLButtonElement>, itemKey: string) => {
      if (!onReorderRef.current || cancelDragRef.current) return
      if (!event.altKey || event.shiftKey || event.ctrlKey || event.metaKey) return
      const cols = displayColumnsRef.current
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
      commitVisibleOrder(moveKeyInList(visible, itemKey, to), itemKey)
    },
    [captureRects, commitVisibleOrder],
  )

  if (items.length === 0) return null

  return (
    <section
      ref={sectionRef}
      className="space-group unified-pins-section"
      aria-label={UNIFIED_COPY.pinned}
      data-folded={folded ? '' : undefined}>
      <div className="shelf-head unified-pins-head" data-folded={folded ? '' : undefined}>
        <Tooltip content={hidden?.words || undefined}>
          <button type="button" className="shelf-toggle unified-pins-head-btn" aria-expanded={!folded} onClick={handleToggleFold}>
            <Icon icon={Pin} size={12} className="unified-pins-lead" />
            <span className="shelf-label">{UNIFIED_COPY.pinned}</span>
            <ChevronRightGlyph className="shelf-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
            <span className="unified-pins-tail">
              {hidden && <StateMark state={hidden.mark} />}
              <span className="shelf-count">{formatNumber(items.length)}</span>
            </span>
          </button>
        </Tooltip>
        {undo && undo.expected === keysSignature && onReorder && !folded && (
          <button
            type="button"
            className="unified-pins-undo"
            onClick={() => {
              captureRects()
              refocusKeyRef.current = undo.key
              onReorder(undo.previous)
              setUndo(undefined)
            }}>
            {UNIFIED_COPY.undoOrder}
          </button>
        )}
      </div>
      <Collapse open={!folded}>
        <ul
          ref={gridRef}
          className="unified-pins-grid"
          data-cols={displayColumns}
          style={{ '--pin-cols': String(displayColumns) } as CSSProperties}>
          {shown.map((item, index) => (
            <PinnedTile
              key={item.key}
              item={item}
              index={index}
              active={activeKey === item.key}
              frozen={frozen}
              canWrite={canWrite}
              canReorder={canReorder}
              cellRef={registerCell}
              onPointerDown={canReorder ? handlePointerDown : undefined}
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
          <button type="button" className="unified-pins-toggle" aria-expanded={expanded} onClick={() => onExpand(!expanded)}>
            <Icon icon={expanded ? ChevronUp : ChevronDown} size={12} />
            <span>{expanded ? UNIFIED_COPY.collapsePins : UNIFIED_COPY.expandPins(items.length)}</span>
          </button>
        )}
      </Collapse>
    </section>
  )
})
