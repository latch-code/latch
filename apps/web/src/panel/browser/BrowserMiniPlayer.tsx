import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { MessageSquare, PanelRightOpen } from 'lucide-react'
import { BrowserControl } from './BrowserControl.tsx'
import { Button, CloseGlyph, GlobeGlyph, Icon, IconButton, Spinner } from '@latch-code/ui'
import type { BrowserRect, BrowserTabState, ShellBrowser } from '../../core/shell.ts'
import { defineCopy } from '../../core/i18n.ts'
import { useCanvasRect, useOverlay } from './surface.ts'
import { avoidMessages, dragMini, MINI_BAR, MINI_EDGES, MINI_GAP, miniLayout, type MiniHandle } from './miniLayout.ts'
import { hostLabel, isBlank, presetSize } from './model.ts'

const COPY = defineCopy(
  {
    pending: '网页等待确认',
    preview: '网页小窗',
    expand: '在侧边面板展开',
    dismiss: '收起网页小窗',
    background: '收起小窗，Agent 继续操作',
    waiting: '正在打开网页',
    failed: '无法显示网页，展开后重试',
    action: '处理提示',
    move: '移动网页小窗',
    keys: '方向键移动，按住 Shift 调整大小',
  },
  {
    pending: 'Website awaiting confirmation',
    preview: 'Floating preview',
    expand: 'Expand in side panel',
    dismiss: 'Hide floating preview',
    background: 'Hide preview and let the agent continue',
    waiting: 'Opening page',
    failed: 'Expand to retry loading this page',
    action: 'Review',
    move: 'Move floating preview',
    keys: 'Use arrow keys to move. Hold Shift to resize.',
  },
)

interface Drag {
  pointer: number
  x: number
  y: number
  start: BrowserRect
  edge: MiniHandle
}

/** This slot and the side panel place the same main-owned guest. No mirrored input, bitmap stream or URL reload. */
export function BrowserMiniPlayer({
  shell,
  tabId,
  onExpand,
  onDismiss,
}: {
  shell: ShellBrowser
  tabId: string
  onExpand(tabId: string): void
  onDismiss(): void
}) {
  const host = useRef<HTMLDivElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const area = useCanvasRect(host, true)
  const [tab, setTab] = useState<BrowserTabState>()
  const [wanted, setWanted] = useState<BrowserRect>()
  const drag = useRef<Drag | null>(null)
  const source = presetSize(tab?.viewport.preset ?? 'fit', !!tab?.viewport.rotated) ?? { width: 720, height: 460 }
  const aspect = source.width / source.height
  const [obstacles, setObstacles] = useState<BrowserRect[]>([])
  const initial = area && miniLayout(area, aspect, wanted)
  const frame = initial && area && !wanted ? avoidMessages(area, initial, obstacles) : initial
  useLayoutEffect(() => {
    const node = host.current
    const transcript = node?.parentElement?.querySelector('.transcript')
    if (!area || !node || !transcript || wanted) return
    const measure = () => {
      const blocked: BrowserRect[] = []
      for (const bubble of transcript.querySelectorAll<HTMLElement>('.user-bubble,.message-user .message-attachments')) {
        if (!bubble.checkVisibility({ contentVisibilityAuto: true })) continue
        const rect = bubble.getBoundingClientRect()
        if (rect.bottom > area.y && rect.y < area.y + area.height) {
          blocked.push({ x: rect.x - area.x, y: rect.y - area.y, width: rect.width, height: rect.height })
        }
      }
      setObstacles(blocked)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(transcript.querySelector('.transcript-content') ?? transcript)
    return () => observer.disconnect()
  }, [area, wanted])
  const ready = !!frame && !isBlank(tab) && !tab?.crashed && !tab?.error
  const covered = useOverlay(surface, ready)
  useEffect(() => {
    let fresh = true
    const off = shell.subscribe(event => {
      if (event.type === 'state' && event.tabId === tabId) {
        fresh = false
        setTab(event.state)
      }
    })
    void shell
      .state(tabId)
      .then(result => {
        if (fresh && result.ok) setTab(result.state)
      })
      .catch(() => {})
    return () => {
      fresh = false
      off()
    }
  }, [shell, tabId])

  const sent = useRef<string>('')
  useLayoutEffect(() => {
    const bounds =
      area && frame && ready && !covered
        ? {
            x: area.x + frame.x + MINI_GAP,
            y: area.y + frame.y + MINI_BAR,
            width: frame.width - MINI_GAP * 2,
            height: frame.height - MINI_BAR - MINI_GAP,
          }
        : null
    const key = JSON.stringify(bounds)
    if (sent.current === key) return
    sent.current = key
    void shell.setBounds(tabId, bounds, true)
  })
  useLayoutEffect(
    () => () => {
      sent.current = ''
      void shell.setBounds(tabId, null, true)
    },
    [shell, tabId],
  )

  function begin(event: PointerEvent<HTMLElement>, edge: MiniHandle) {
    if (!frame || event.button !== 0 || !event.isPrimary) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointer: event.pointerId, start: frame, edge, x: event.clientX, y: event.clientY }
  }
  const expand = () => onExpand(tabId)
  const title = hostLabel(tab?.url ?? '') || COPY.waiting
  return (
    <div className="browser-float-area" ref={host}>
      {frame && area && (
        <section
          className="browser-mini"
          aria-label={COPY.preview}
          data-control={tab?.control ?? undefined}
          data-compact={frame.width < 180 ? '' : undefined}
          style={{ left: frame.x, top: frame.y, width: frame.width, height: frame.height }}
          onPointerMove={event => {
            const d = drag.current
            if (d?.pointer !== event.pointerId) return
            setWanted(dragMini(area, aspect, d.start, d.edge, event.clientX - d.x, event.clientY - d.y))
          }}
          onLostPointerCapture={() => {
            drag.current = null
          }}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              onDismiss()
            }
          }}>
          <div className="browser-mini-bar">
            <button
              type="button"
              className="browser-mini-handle"
              aria-label={COPY.move}
              aria-description={`${title} · ${COPY.keys}`}
              onPointerDown={event => begin(event, 'move')}
              onDoubleClick={expand}
              onKeyDown={event => {
                const dx = event.key === 'ArrowRight' ? 12 : event.key === 'ArrowLeft' ? -12 : 0
                const dy = event.key === 'ArrowDown' ? 12 : event.key === 'ArrowUp' ? -12 : 0
                if (dx || dy) {
                  event.preventDefault()
                  event.stopPropagation()
                  setWanted(dragMini(area, aspect, frame, event.shiftKey ? (dx ? 'e' : 's') : 'move', dx, dy))
                } else if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  expand()
                }
              }}>
              {(frame.width >= 180 || !tab?.control || tab.dialog) && (
                <>
                  {tab?.loading ? <Spinner size={12} /> : <Icon icon={GlobeGlyph} size={14} />}
                  <bdi dir="ltr">{title}</bdi>
                </>
              )}
            </button>
            {tab?.dialog && frame.width < 180 ? (
              <IconButton size="xs" label={COPY.pending} icon={MessageSquare} onClick={expand} />
            ) : tab?.dialog ? (
              <Button size="xs" variant="secondary" aria-label={COPY.pending} onClick={expand}>
                {COPY.action}
              </Button>
            ) : tab?.control ? (
              <BrowserControl key={tab.control} shell={shell} tabId={tabId} state={tab} compact={frame.width < 248} />
            ) : null}
            <IconButton size="xs" label={COPY.expand} icon={PanelRightOpen} onClick={expand} />
            <IconButton size="xs" label={COPY.dismiss} tooltip={COPY.background} icon={CloseGlyph} onClick={onDismiss} />
          </div>
          <div ref={surface} className="browser-mini-viewport">
            {!ready
              && (tab?.crashed || tab?.error ? (
                <Button size="xs" variant="ghost" onClick={expand}>
                  {COPY.failed}
                </Button>
              ) : (
                <Spinner size={14} />
              ))}
          </div>
          {MINI_EDGES.map(edge => (
            <span
              key={edge}
              aria-hidden="true"
              className="browser-mini-edge"
              data-edge={edge}
              onPointerDown={event => begin(event, edge)}
            />
          ))}
        </section>
      )}
    </div>
  )
}
