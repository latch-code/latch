import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { LiveStyles } from './LiveStyles.tsx'
import { ArrowLeft, ArrowRight, ArrowDown, ArrowUp, ChevronDown, ChevronRight, Code2, Trash2 } from 'lucide-react'
import { Button, CloseGlyph, Icon, IconButton, Spinner } from '@latch-code/ui'
import type { BrowserScroll, BrowserStylePatch, BrowserBoxModel, BrowserHitTarget, BrowserRect, ShellBrowser } from '../../core/shell.ts'
import { defineCopy, formatNumber } from '../../core/i18n.ts'
import { PICK_LIMIT, cssSizeOf, formatStyles, measureDistance, placePopover, sourceBadge, styleSummary, type DesignPin } from './model.ts'

const COPY = defineCopy(
  {
    selectAria: '选取元素或拖框选区：点按元素，拖动画框选区，按住 ⌥ 量间距，Esc 结束',
    region: '区域',
    previous: '上一个同级元素 (←)',
    next: '下一个同级元素 (→)',
    stepUp: '选父元素 (↑)',
    stepDown: '选子元素 (↓)',
    close: '取消',
    sensitive: '敏感字段：已省略正文与值',
    styles: '样式与结构',
    notePlaceholder: '想怎么改？（可选，↵ 记下，⌘↵ 加入对话）',
    notePlaceholderFull: '想怎么改？（可选，⌘↵ 加入对话）',
    stage: '记为锚点',
    update: '更新锚点',
    remove: '移除',
    addToChat: '加入对话',
    addAllToChat: (count: number) => `加入对话 (${formatNumber(count)})`,
    pinBadge: (index: number) => `锚点 ${formatNumber(index)}`,
    selectorLabel: '选择器',
    classesLabel: '类名',
  },
  {
    selectAria: 'Inspect elements or drag a region. Hold Option to measure distances. Press Esc to finish.',
    region: 'Region',
    previous: 'Previous sibling (←)',
    next: 'Next sibling (→)',
    stepUp: 'Select parent (↑)',
    stepDown: 'Select child (↓)',
    close: 'Cancel',
    sensitive: 'Sensitive field: text and values omitted',
    styles: 'Styles & structure',
    notePlaceholder: 'What should change? (optional, ↵ pin, ⌘↵ add)',
    notePlaceholderFull: 'What should change? (optional, ⌘↵ add)',
    stage: 'Pin',
    update: 'Update pin',
    remove: 'Remove',
    addToChat: 'Add to chat',
    addAllToChat: (count: number) => `Add to chat (${formatNumber(count)})`,
    pinBadge: (index: number) => `Pin ${formatNumber(index)}`,
    selectorLabel: 'Selector',
    classesLabel: 'Classes',
  },
)

const HIT_EVERY_MS = 60
const DRAG_THRESHOLD_PX = 8
const MIN_MOVE_SQ = 4

export interface DesignOverlayProps {
  shell: ShellBrowser
  tabId: string
  viewRect: BrowserRect
  scale: number
  busy: boolean
  pins: readonly DesignPin[]
  active: DesignPin | null
  editingExisting: boolean
  onPickPoint: (point: { x: number; y: number }) => void
  onPickRegion: (rect: BrowserRect) => void
  onStepAncestor: (delta: 1 | -1, sibling?: boolean) => void
  onScroll: (scroll: BrowserScroll) => void
  onStyle: (patch: BrowserStylePatch) => void
  onOpenPin: (pinId: number) => void
  onChangeNote: (note: string) => void
  onStageActive: () => void
  onDeleteActive: () => void
  onDismissActive: () => void
  onCommit: () => void
}

function pointOf(event: ReactMouseEvent<HTMLElement>): { x: number; y: number } {
  const box = event.currentTarget.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(box.width, event.clientX - box.left)),
    y: Math.max(0, Math.min(box.height, event.clientY - box.top)),
  }
}

function rectFromDrag(start: { x: number; y: number }, end: { x: number; y: number }): BrowserRect {
  const x = Math.min(start.x, end.x)
  const y = Math.min(start.y, end.y)
  return { x, y, width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y) }
}

function pinRect(pin: DesignPin): BrowserRect {
  return pin.kind === 'element' ? pin.target.rect : pin.rect
}

function pinTitle(pin: DesignPin): string {
  if (pin.kind === 'region') return COPY.region
  const comp = pin.target.source?.components?.at(-1)
  return comp ? `${comp} <${pin.target.tag}>` : pin.target.label || pin.target.tag
}

/** Monochrome margin & padding guides for a hovered or locked element, clipped to the view. */
function BoxModelOverlay({ rect, box }: { rect: BrowserRect; box: BrowserBoxModel }) {
  const [mt, mr, mb, ml] = box.margin
  const [pt, pr, pb, pl] = box.padding
  const hasMargin = mt > 0 || mr > 0 || mb > 0 || ml > 0
  const hasPadding = pt > 0 || pr > 0 || pb > 0 || pl > 0
  return (
    <>
      {hasMargin && (
        <span
          className="browser-box-margin"
          style={{
            left: rect.x - Math.max(0, ml),
            top: rect.y - Math.max(0, mt),
            width: rect.width + Math.max(0, ml) + Math.max(0, mr),
            height: rect.height + Math.max(0, mt) + Math.max(0, mb),
            borderTopWidth: Math.max(0, mt),
            borderRightWidth: Math.max(0, mr),
            borderBottomWidth: Math.max(0, mb),
            borderLeftWidth: Math.max(0, ml),
          }}
        />
      )}
      {hasPadding && (
        <span
          className="browser-box-padding"
          style={{
            left: rect.x,
            top: rect.y,
            width: rect.width,
            height: rect.height,
            borderTopWidth: Math.min(rect.height, pt),
            borderRightWidth: Math.min(rect.width, pr),
            borderBottomWidth: Math.min(rect.height, pb),
            borderLeftWidth: Math.min(rect.width, pl),
          }}
        />
      )}
    </>
  )
}

/**
 * Interactive inspection & annotation layer rendered over the browser's live inspection frames: live HUD + box model,
 * Option-held spacing rulers, drag marquee region capture, numbered pin badges, and in-place floating inspector card.
 */
export function DesignOverlay({
  shell,
  tabId,
  viewRect,
  scale,
  busy,
  pins,
  active,
  editingExisting,
  onPickPoint,
  onPickRegion,
  onStepAncestor,
  onStyle,
  onScroll,
  onOpenPin,
  onChangeNote,
  onStageActive,
  onDeleteActive,
  onDismissActive,
  onCommit,
}: DesignOverlayProps) {
  const [hover, setHover] = useState<BrowserHitTarget>()
  const [altHeld, setAltHeld] = useState(false)
  const [drag, setDrag] = useState<{ start: { x: number; y: number }; current: { x: number; y: number }; moved: boolean } | null>(null)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const lastHitAt = useRef(0)
  const lastHitPt = useRef<{ x: number; y: number } | null>(null)
  const hitInFlight = useRef(false)
  const hitSeq = useRef(0)
  const noteInput = useRef<HTMLTextAreaElement>(null)

  // Reset expanded details and focus the inline note input whenever a new element/region locks.
  const activeKey = active ? `${active.id}:${active.kind === 'element' ? (active.target.step ?? 0) : 'r'}` : ''
  useEffect(() => {
    setDetailsOpen(false)
    if (active) {
      requestAnimationFrame(() => noteInput.current?.focus())
    }
  }, [activeKey])

  // Track Option / Alt key for spacing measurement guides.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key === 'Alt') setAltHeld(true)
    }
    const up = (event: KeyboardEvent) => {
      if (event.key === 'Alt') setAltHeld(false)
    }
    const clear = () => setAltHeld(false)
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', clear)
    }
  }, [])

  // Discard stale hover responses on unmount or tab change.
  useEffect(() => {
    hitSeq.current += 1
    setHover(undefined)
    setDrag(null)
  }, [tabId])

  const requestHit = (point: { x: number; y: number }) => {
    const now = performance.now()
    if (now - lastHitAt.current < HIT_EVERY_MS || hitInFlight.current) return
    const prev = lastHitPt.current
    if (prev) {
      const dx = point.x - prev.x
      const dy = point.y - prev.y
      if (dx * dx + dy * dy < MIN_MOVE_SQ) return
    }
    lastHitAt.current = now
    lastHitPt.current = point
    hitInFlight.current = true
    const seq = ++hitSeq.current
    void shell
      .hitTest(tabId, point)
      .then(answer => {
        if (seq !== hitSeq.current) return
        if (answer.ok) setHover(answer.target)
      })
      .finally(() => {
        hitInFlight.current = false
      })
  }

  const handleMouseDown = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.button !== 0 || busy) return
    if ((event.target as HTMLElement).closest('.browser-popover, .browser-pin-badge')) return
    const point = pointOf(event)
    setDrag({ start: point, current: point, moved: false })
  }

  const handleMouseMove = (event: ReactMouseEvent<HTMLElement>) => {
    if (event.altKey !== altHeld) setAltHeld(event.altKey)
    if ((event.target as HTMLElement).closest('.browser-popover')) {
      setHover(undefined)
      return
    }
    const point = pointOf(event)
    if (drag) {
      const dx = point.x - drag.start.x
      const dy = point.y - drag.start.y
      const moved = drag.moved || Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX
      setDrag({ start: drag.start, current: point, moved })
      if (moved) {
        hitSeq.current += 1
        setHover(undefined)
        return
      }
    }
    requestHit(point)
  }

  const handleMouseUp = (event: ReactMouseEvent<HTMLElement>) => {
    if (!drag) return
    const current = pointOf(event)
    const wasMoved = drag.moved || Math.hypot(current.x - drag.start.x, current.y - drag.start.y) >= DRAG_THRESHOLD_PX
    const start = drag.start
    setDrag(null)
    if (busy) return
    if (wasMoved) {
      const rect = rectFromDrag(start, current)
      if (rect.width >= DRAG_THRESHOLD_PX && rect.height >= DRAG_THRESHOLD_PX) onPickRegion(rect)
      return
    }
    onPickPoint(current)
  }

  const handleNoteKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (
      active?.kind === 'element'
      && active.target.handle
      && (event.altKey || !active.note)
      && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    ) {
      event.preventDefault()
      onStepAncestor(event.key === 'ArrowLeft' ? -1 : 1, true)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onDismissActive()
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      onCommit()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault()
      if (editingExisting || pins.length < PICK_LIMIT) onStageActive()
      else onCommit()
      return
    }
    if (active?.kind === 'element' && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      const empty = active.note.length === 0
      if (event.altKey || empty) {
        event.preventDefault()
        onStepAncestor(event.key === 'ArrowUp' ? 1 : -1)
      }
    }
  }

  const dragRect = drag?.moved ? rectFromDrag(drag.start, drag.current) : null
  const activeRect = active ? pinRect(active) : null
  const measureAnchor = activeRect ?? (pins.length > 0 ? pinRect(pins.at(-1)!) : null)
  const guides = useMemo(() => {
    if (!altHeld || !measureAnchor || !hover || dragRect) return []
    const same =
      Math.abs(measureAnchor.x - hover.rect.x) < 0.5
      && Math.abs(measureAnchor.y - hover.rect.y) < 0.5
      && Math.abs(measureAnchor.width - hover.rect.width) < 0.5
      && Math.abs(measureAnchor.height - hover.rect.height) < 0.5
    return same ? [] : measureDistance(measureAnchor, hover.rect, scale)
  }, [altHeld, measureAnchor, hover, dragRect, scale])

  const popoverWidth = Math.min(300, Math.max(180, viewRect.width - 16))
  const popoverHeight = detailsOpen ? 290 : 186
  const popoverPos = useMemo(
    () =>
      activeRect
        ? placePopover(activeRect, { width: viewRect.width, height: viewRect.height }, { width: popoverWidth, height: popoverHeight })
        : null,
    [activeRect, viewRect.width, viewRect.height, popoverWidth, popoverHeight],
  )

  const hoverSize = hover ? cssSizeOf(hover.rect, scale) : null
  const hoverLabelY = hover ? (hover.rect.y >= 24 ? hover.rect.y - 22 : hover.rect.y + hover.rect.height + 4) : 0
  const hoverLabelX = hover ? Math.min(Math.max(4, hover.rect.x), Math.max(4, viewRect.width - 180)) : 0
  const dragSize = dragRect ? cssSizeOf(dragRect, scale) : null

  const activeTarget = active?.kind === 'element' ? active.target : undefined
  const activeSize = activeRect ? cssSizeOf(activeRect, scale) : null
  const activeSummary = styleSummary(activeTarget?.styles)
  const activeStyleLines = useMemo(() => formatStyles(activeTarget?.styles), [activeTarget?.styles])
  const activeSource = sourceBadge(activeTarget?.source)
  const canStepUp = active?.kind === 'element' && (active.target.step ?? 0) < (active.target.depth ?? 0)
  const canStepDown = active?.kind === 'element' && (active.target.step ?? 0) > 0
  const canStageMore = editingExisting || pins.length < PICK_LIMIT
  const totalIfCommit = editingExisting ? pins.length : pins.length + (active ? 1 : 0)

  return (
    <div
      className="browser-pick"
      role="application"
      aria-label={COPY.selectAria}
      style={{ left: viewRect.x, top: viewRect.y, width: viewRect.width, height: viewRect.height }}
      onWheel={event => {
        if (drag || (event.target as HTMLElement).closest('.browser-popover')) return
        hitSeq.current++
        lastHitPt.current = null
        setHover(undefined)
        const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewRect.height : 1
        onScroll({ ...pointOf(event), dx: event.deltaX * factor, dy: event.deltaY * factor })
      }}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={() => {
        hitSeq.current += 1
        setHover(undefined)
        setDrag(null)
      }}>
      {/* Hover box-model + outline + monochrome HUD pill */}
      {hover && !dragRect && (
        <>
          {hover.box && <BoxModelOverlay rect={hover.rect} box={hover.box} />}
          <span
            className="browser-pick-box"
            data-hover=""
            style={{ left: hover.rect.x, top: hover.rect.y, width: hover.rect.width, height: hover.rect.height }}
          />
          {hoverSize && (
            <span className="browser-hud-pill" style={{ left: hoverLabelX, top: Math.min(viewRect.height - 22, Math.max(4, hoverLabelY)) }}>
              <span className="browser-hud-tag">{hover.label || hover.tag}</span>
              <span className="browser-hud-size">
                {hoverSize.width} × {hoverSize.height}
              </span>
            </span>
          )}
        </>
      )}

      {/* Staged numbered pin frames & badges */}
      {pins.map((pin, index) => {
        const rect = pinRect(pin)
        const isCurrent = editingExisting && active?.id === pin.id
        return (
          <div key={pin.id} className="browser-pin-layer">
            <span
              className="browser-pick-box"
              data-active={isCurrent ? '' : undefined}
              data-region={pin.kind === 'region' ? '' : undefined}
              style={{ left: rect.x, top: rect.y, width: rect.width, height: rect.height }}
            />
            <button
              type="button"
              className="browser-pin-badge"
              data-active={isCurrent ? '' : undefined}
              aria-label={COPY.pinBadge(index + 1)}
              style={{
                left: Math.min(Math.max(2, rect.x - 6), Math.max(2, viewRect.width - 22)),
                top: Math.min(Math.max(2, rect.y - 10), Math.max(2, viewRect.height - 22)),
              }}
              onClick={event => {
                event.stopPropagation()
                onOpenPin(pin.id)
              }}>
              {index + 1}
            </button>
          </div>
        )
      })}

      {/* Currently locked unsaved element/region box + box model */}
      {active && activeRect && !editingExisting && (
        <>
          {activeTarget?.box && <BoxModelOverlay rect={activeRect} box={activeTarget.box} />}
          <span
            className="browser-pick-box"
            data-active=""
            data-region={active.kind === 'region' ? '' : undefined}
            style={{ left: activeRect.x, top: activeRect.y, width: activeRect.width, height: activeRect.height }}
          />
        </>
      )}

      {/* Drag marquee box */}
      {dragRect && dragSize && (
        <>
          <span
            className="browser-pick-box"
            data-marquee=""
            style={{ left: dragRect.x, top: dragRect.y, width: dragRect.width, height: dragRect.height }}
          />
          <span
            className="browser-hud-pill"
            style={{
              left: Math.min(Math.max(4, dragRect.x), Math.max(4, viewRect.width - 120)),
              top: Math.max(4, dragRect.y >= 24 ? dragRect.y - 22 : dragRect.y + dragRect.height + 4),
            }}>
            <span className="browser-hud-tag">{COPY.region}</span>
            <span className="browser-hud-size">
              {dragSize.width} × {dragSize.height}
            </span>
          </span>
        </>
      )}

      {/* Option-held spacing rulers (pure geometry, monochrome ink) */}
      {guides.length > 0 && (
        <svg className="browser-guides" width={viewRect.width} height={viewRect.height} aria-hidden="true">
          {guides.map((guide, index) => {
            const mx = (guide.x1 + guide.x2) / 2
            const my = (guide.y1 + guide.y2) / 2
            return (
              <g key={index}>
                <line className="browser-guide-halo" x1={guide.x1} y1={guide.y1} x2={guide.x2} y2={guide.y2} />
                <line className="browser-guide-line" x1={guide.x1} y1={guide.y1} x2={guide.x2} y2={guide.y2} />
                {guide.axis === 'x' ? (
                  <>
                    <line className="browser-guide-line" x1={guide.x1} y1={guide.y1 - 4} x2={guide.x1} y2={guide.y1 + 4} />
                    <line className="browser-guide-line" x1={guide.x2} y1={guide.y2 - 4} x2={guide.x2} y2={guide.y2 + 4} />
                  </>
                ) : (
                  <>
                    <line className="browser-guide-line" x1={guide.x1 - 4} y1={guide.y1} x2={guide.x1 + 4} y2={guide.y1} />
                    <line className="browser-guide-line" x1={guide.x2 - 4} y1={guide.y2} x2={guide.x2 + 4} y2={guide.y2} />
                  </>
                )}
                <rect className="browser-guide-bg" x={mx - 15} y={my - 8} width={30} height={16} rx={4} />
                <text className="browser-guide-text" x={mx} y={my + 0.5}>
                  {guide.distance}
                </text>
              </g>
            )
          })}
        </svg>
      )}

      {/* Floating in-place inspector & annotation card */}
      {active && popoverPos && (
        <div
          className="browser-popover"
          role="dialog"
          aria-label={pinTitle(active)}
          style={{ left: popoverPos.x, top: popoverPos.y, width: popoverWidth }}
          onMouseDown={event => event.stopPropagation()}
          onClick={event => event.stopPropagation()}>
          <div className="browser-popover-head">
            <span className="browser-popover-title" title={pinTitle(active)}>
              {pinTitle(active)}
            </span>
            {activeSize && (
              <span className="browser-popover-size">
                {activeSize.width} × {activeSize.height}
              </span>
            )}
            <span className="browser-space" />
            {active.kind === 'element' && (
              <span className="browser-popover-steps">
                {active.target.handle && (
                  <>
                    <IconButton size="xs" icon={ArrowLeft} label={COPY.previous} disabled={busy} onClick={() => onStepAncestor(-1, true)} />
                    <IconButton size="xs" icon={ArrowRight} label={COPY.next} disabled={busy} onClick={() => onStepAncestor(1, true)} />
                  </>
                )}
                <IconButton size="xs" icon={ArrowUp} label={COPY.stepUp} disabled={!canStepUp || busy} onClick={() => onStepAncestor(1)} />
                <IconButton
                  size="xs"
                  icon={ArrowDown}
                  label={COPY.stepDown}
                  disabled={!canStepDown || busy}
                  onClick={() => onStepAncestor(-1)}
                />
              </span>
            )}
            <IconButton size="xs" icon={CloseGlyph} label={COPY.close} onClick={onDismissActive} />
          </div>

          {activeSource && (
            <div className="browser-popover-source" title={activeSource}>
              <Icon icon={Code2} size={12} />
              <span>{activeSource}</span>
            </div>
          )}

          {activeTarget?.sensitive ? (
            <p className="browser-popover-sensitive">{COPY.sensitive}</p>
          ) : activeSummary ? (
            <div className="browser-popover-meta">
              <button
                type="button"
                className="browser-popover-summary"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen(value => !value)}>
                <Icon icon={detailsOpen ? ChevronDown : ChevronRight} size={12} />
                <span>{activeSummary}</span>
              </button>
              {detailsOpen && (
                <div className="browser-popover-details" aria-label={COPY.styles}>
                  <div className="browser-popover-detail-row">
                    <span>{COPY.selectorLabel}</span>
                    <code>{activeTarget?.selector}</code>
                  </div>
                  {activeTarget?.classes && (
                    <div className="browser-popover-detail-row">
                      <span>{COPY.classesLabel}</span>
                      <code>{activeTarget.classes}</code>
                    </div>
                  )}
                  {activeStyleLines.map((line, idx) => (
                    <div key={idx} className="browser-popover-detail-line">
                      {line}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : null}

          {active?.kind === 'element' && active.target.canStyle && shell.previewStyle && !active.target.sensitive && (
            <LiveStyles key={active.target.handle} target={active.target} changes={active.changes} onChange={onStyle} />
          )}
          <textarea
            ref={noteInput}
            className="browser-popover-note"
            rows={2}
            value={active.note}
            placeholder={canStageMore ? COPY.notePlaceholder : COPY.notePlaceholderFull}
            onChange={event => onChangeNote(event.target.value)}
            onKeyDown={handleNoteKeyDown}
          />

          <div className="browser-popover-actions">
            {editingExisting && <IconButton size="xs" icon={Trash2} label={COPY.remove} onClick={onDeleteActive} />}
            {canStageMore && (
              <Button size="xs" variant="secondary" disabled={busy} onClick={onStageActive}>
                {editingExisting ? COPY.update : COPY.stage}
              </Button>
            )}
            <span className="browser-space" />
            <Button size="xs" variant="primary" disabled={busy} onClick={onCommit}>
              {totalIfCommit > 1 ? COPY.addAllToChat(totalIfCommit) : COPY.addToChat}
            </Button>
          </div>
        </div>
      )}

      {busy && <Spinner size={14} className="browser-pick-busy" />}
    </div>
  )
}
