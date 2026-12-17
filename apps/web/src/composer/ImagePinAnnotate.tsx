import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { Trash2, Undo2 } from 'lucide-react'
import { Button, IconButton, InlineNotice, Modal, ModalHeader } from '@latch-code/ui'
import { useViewport } from '../breakpoints.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { onMac } from '../core/securityCopy.ts'
import { ANNOTATED_LIMIT, annotatedName, lineWidth, toImagePoint, type Point } from '../panel/device/annotate.ts'

const COPY = defineCopy(
  {
    title: '标注图片',
    hint: '点按打点，拖动框选（最多 9 处），拖动编号可以挪位置，说明会随编号写入输入框',
    full: '已到 9 处上限，删掉一处才能再加。拖动编号仍可挪位置。',
    canvasLabel: '在图片上点按或拖动添加编号批注。按回车在中央添加一处，方向键移动选中的一处',
    undo: '撤销上一处',
    clear: '清空',
    cancel: '取消',
    done: '完成标注',
    discardAsk: (count: number) => `放弃这 ${formatNumber(count)} 处标注？`,
    discard: '放弃标注',
    keep: '继续标注',
    notePlaceholder: (index: number) => `第 ${formatNumber(index)} 处要改什么…`,
    noteLabel: (index: number) => `第 ${formatNumber(index)} 处说明`,
    removeMark: (index: number) => `删除第 ${formatNumber(index)} 处标注`,
    empty: '在图片上点按或拖动即可添加第 1 处标注。',
    noImage: '没有生成标注图片。',
    tooLarge: '标注后的图片超过 5 MB。',
    unreadable: '无法读取这张图片。',
    notAdded: '标注后的图片没能放进草稿，原图还在。',
  },
  {
    title: 'Annotate image',
    hint: 'Click to drop a numbered pin or drag a box (up to 9). Drag a number to move it. Notes are inserted into your message.',
    full: 'All 9 marks are placed. Remove one to add another. You can still drag a number to move it.',
    canvasLabel: 'Click or drag on the image to add numbered pins. Enter adds one at the centre, arrow keys move the selected one',
    undo: 'Undo last mark',
    clear: 'Clear',
    cancel: 'Cancel',
    done: 'Apply annotations',
    discardAsk: (count: number) => (count === 1 ? 'Discard this mark?' : `Discard these ${formatNumber(count)} marks?`),
    discard: 'Discard',
    keep: 'Keep annotating',
    notePlaceholder: (index: number) => `What should change at #${formatNumber(index)}…`,
    noteLabel: (index: number) => `Note for mark #${formatNumber(index)}`,
    removeMark: (index: number) => `Remove mark #${formatNumber(index)}`,
    empty: 'Click or drag on the image to place mark #1.',
    noImage: 'Could not generate the annotated image.',
    tooLarge: 'The annotated image exceeds 5 MB.',
    unreadable: 'Could not read this image.',
    notAdded: 'The annotated image could not be added to the draft. The original is still there.',
  },
)

export const MAX_PIN_MARKS = 9
/** How far the pointer travels on screen before a press is a box and not a pin. */
const MIN_BOX_DRAG_PX = 12
/** How far a press on a number travels on screen before it moves the mark instead of choosing it. */
const MIN_MOVE_DRAG_PX = 4
/** How near a number a press counts as on it, on screen: a finger covers more than a cursor points at. */
const TOUCH_REACH_PX = 20
const POINTER_REACH_PX = 10
const ARROW_STEPS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
}

type Size = { width: number; height: number }

export interface PinMark {
  key: string
  point: Point
  box?: { from: Point; to: Point }
  note: string
}

export interface PinCanvasContext {
  beginPath(): void
  arc(x: number, y: number, radius: number, startAngle: number, endAngle: number): void
  fill(): void
  stroke(): void
  strokeRect(x: number, y: number, width: number, height: number): void
  fillText(text: string, x: number, y: number): void
  lineWidth: number
  strokeStyle: string | CanvasGradient | CanvasPattern
  fillStyle: string | CanvasGradient | CanvasPattern
  font: string
  textAlign: CanvasTextAlign
  textBaseline: CanvasTextBaseline
}

export function pinBadgeRadius(natural: Size): number {
  return Math.max(14, Math.min(36, Math.round(Math.min(natural.width, natural.height) / 28)))
}

function pinRingWidth(natural: Size): number {
  return Math.max(2, Math.round(lineWidth(natural) * 0.75))
}

/** Where a mark's number is drawn: its point, pulled inside the picture so the circle never clips. */
export function pinBadgeCenter(point: Point, natural: Size): Point {
  const pad = pinBadgeRadius(natural) + pinRingWidth(natural)
  const inside = (value: number, size: number) => (size <= pad * 2 ? Math.round(size / 2) : Math.min(size - pad, Math.max(pad, value)))
  return [inside(point[0], natural.width), inside(point[1], natural.height)]
}

/** The topmost mark whose number lies within `reach` picture pixels of the point, or -1. */
export function pinMarkAt(marks: readonly Pick<PinMark, 'point'>[], point: Point, natural: Size, reach = pinBadgeRadius(natural)): number {
  for (let index = marks.length - 1; index >= 0; index--) {
    const [cx, cy] = pinBadgeCenter(marks[index]!.point, natural)
    if (Math.hypot(point[0] - cx, point[1] - cy) <= reach) return index
  }
  return -1
}

/**
 * The mark moved by a distance in picture pixels and stopped at the picture's edges. A box moves whole; a pin moves
 * from where its number is drawn, so one placed at an edge follows the pointer from the first pixel.
 */
export function movePinMark<T extends Pick<PinMark, 'point' | 'box'>>(mark: T, dx: number, dy: number, natural: Size): T {
  if (!mark.box) {
    const [cx, cy] = pinBadgeCenter(mark.point, natural)
    return { ...mark, point: pinBadgeCenter([Math.round(cx + dx), Math.round(cy + dy)], natural) }
  }
  const { from, to } = mark.box
  const within = (delta: number, low: number, high: number, size: number) => Math.round(Math.min(size - high, Math.max(-low, delta)))
  const moveX = within(dx, Math.min(from[0], to[0]), Math.max(from[0], to[0]), natural.width)
  const moveY = within(dy, Math.min(from[1], to[1]), Math.max(from[1], to[1]), natural.height)
  const shift = (point: Point): Point => [point[0] + moveX, point[1] + moveY]
  return { ...mark, point: shift(mark.point), box: { from: shift(from), to: shift(to) } }
}

/** A place for a pin added from the keyboard: the centre, or the first spot down its diagonal with no number on it. */
export function freePinPoint(marks: readonly Pick<PinMark, 'point'>[], natural: Size): Point {
  const step = pinBadgeRadius(natural) * 2 + pinRingWidth(natural)
  let point = pinBadgeCenter([Math.round(natural.width / 2), Math.round(natural.height / 2)], natural)
  for (let tries = 0; tries < MAX_PIN_MARKS && pinMarkAt(marks, point, natural) >= 0; tries++) {
    const next = pinBadgeCenter([point[0] + step, point[1] + step], natural)
    if (next[0] === point[0] && next[1] === point[1]) break
    point = next
  }
  return point
}

/**
 * A pin where the press ended, or a box when it travelled `minDrag` of the picture's own pixels. The caller scales
 * `minDrag` by the zoom the picture is shown at: a large screenshot fitted to the dialog has several of its pixels
 * under one on screen, and a tap that wobbles would otherwise come out as a tiny box.
 */
export function createPinMark(key: string, from: Point, to: Point, minDrag = MIN_BOX_DRAG_PX): PinMark {
  const dragged = Math.hypot(to[0] - from[0], to[1] - from[1]) >= minDrag
  if (!dragged) return { key, point: to, note: '' }
  const left = Math.min(from[0], to[0])
  const top = Math.min(from[1], to[1])
  return {
    key,
    point: [left, top],
    box: { from, to },
    note: '',
  }
}

export function formatPinNotes(marks: readonly Pick<PinMark, 'note'>[]): string {
  const lines: string[] = []
  marks.forEach((mark, index) => {
    const trimmed = mark.note.trim()
    if (trimmed) lines.push(`${index + 1}. ${trimmed}`)
  })
  return lines.join('\n')
}

/**
 * `active` is the chosen mark, ringed in `palette.accent` while the dialog is open. The saved picture is drawn without
 * one.
 */
export function drawPinMarks(
  ctx: PinCanvasContext,
  marks: readonly Pick<PinMark, 'point' | 'box'>[],
  palette: { fill: string; ink: string; ring: string; accent?: string },
  natural: Size,
  active = -1,
): void {
  const stroke = lineWidth(natural)
  const radius = pinBadgeRadius(natural)
  const ringWidth = pinRingWidth(natural)

  marks.forEach((mark, index) => {
    const chosen = index === active && palette.accent !== undefined
    if (mark.box) {
      const x = Math.min(mark.box.from[0], mark.box.to[0])
      const y = Math.min(mark.box.from[1], mark.box.to[1])
      const w = Math.abs(mark.box.to[0] - mark.box.from[0])
      const h = Math.abs(mark.box.to[1] - mark.box.from[1])
      ctx.strokeStyle = palette.ring
      ctx.lineWidth = stroke + ringWidth * 2
      ctx.strokeRect(x, y, w, h)
      ctx.strokeStyle = chosen ? palette.accent! : palette.fill
      ctx.lineWidth = stroke
      ctx.strokeRect(x, y, w, h)
    }
    const [cx, cy] = pinBadgeCenter(mark.point, natural)
    ctx.beginPath()
    ctx.arc(cx, cy, radius, 0, Math.PI * 2)
    ctx.fillStyle = palette.fill
    ctx.fill()
    ctx.lineWidth = ringWidth
    ctx.strokeStyle = palette.ring
    ctx.stroke()

    ctx.fillStyle = palette.ink
    ctx.font = `600 ${Math.round(radius * 1.1)}px ui-monospace, SFMono-Regular, Menlo, monospace`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(String(index + 1), cx, cy + Math.round(radius * 0.04))

    if (chosen) {
      ctx.beginPath()
      ctx.arc(cx, cy, radius + ringWidth * 1.5, 0, Math.PI * 2)
      ctx.lineWidth = ringWidth
      ctx.strokeStyle = palette.accent!
      ctx.stroke()
    }
  })
}

/** What the marks layer shows: every mark's place and the chosen one. A note typed beside a mark is no part of it. */
function drawnSignature(marks: readonly PinMark[], activeKey: string | undefined): string {
  return `${activeKey ?? ''}|${marks.map(mark => `${mark.key}:${mark.point.join(',')}:${mark.box ? [...mark.box.from, ...mark.box.to].join(',') : ''}`).join(' ')}`
}

type Gesture =
  /** A new mark: a pin where the press ends, or a box once it has travelled `minDrag`. */
  | { kind: 'draw'; from: Point; to: Point; minDrag: number }
  /** A press on a mark's number: it chooses the mark, and moves it once it has travelled `minDrag`. */
  | { kind: 'move'; key: string; from: Point; to: Point; minDrag: number; moved: boolean }

function encodeCanvas(canvas: HTMLCanvasElement, type: 'image/png' | 'image/jpeg'): Promise<Blob | null> {
  return new Promise(resolve => canvas.toBlob(resolve, type, type === 'image/jpeg' ? 0.9 : undefined))
}

export function ImagePinAnnotateModal({
  file,
  previewUrl,
  onClose,
  onApply,
}: {
  file: File
  previewUrl: string
  onClose(): void
  /** False when the draft did not take the annotated image: the dialog stays open and says so. */
  onApply(annotatedFile: File, notesText: string): boolean
}) {
  const phone = useViewport() === 'phone'
  const [natural, setNatural] = useState<{ width: number; height: number }>()
  const [marks, setMarks] = useState<PinMark[]>([])
  const [focusKey, setFocusKey] = useState<string>()
  /** The mark last placed, pressed or written beside: ringed on the picture and moved by the arrow keys. */
  const [activeKey, setActiveKey] = useState<string>()
  const [error, setError] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [discardAsked, setDiscardAsked] = useState(false)
  /** The picture, drawn once. */
  const baseRef = useRef<HTMLCanvasElement>(null)
  /** The marks over it: the only layer a drag or a new pin draws again. */
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const paletteRef = useRef<HTMLSpanElement>(null)
  const imageRef = useRef<HTMLImageElement | null>(null)
  const inputRefs = useRef(new Map<string, HTMLInputElement>())
  const nextIdRef = useRef(1)
  const marksRef = useRef(marks)
  const activeKeyRef = useRef(activeKey)
  /** The press under way, in picture pixels at the zoom it started at. Not state: a pointer move draws, it does not render. */
  const gestureRef = useRef<Gesture>(undefined)
  const frameRef = useRef(0)
  /** What the marks layer last drew (`drawnSignature`). */
  const drawnRef = useRef<string>(undefined)

  useEffect(() => {
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled) return
      imageRef.current = img
      setNatural({ width: Math.max(1, img.naturalWidth), height: Math.max(1, img.naturalHeight) })
    }
    img.onerror = () => {
      if (!cancelled) setError(COPY.unreadable)
    }
    img.src = previewUrl
    return () => {
      cancelled = true
      imageRef.current = null
    }
  }, [previewUrl])

  useEffect(() => {
    if (!focusKey) return
    const field = inputRefs.current.get(focusKey)
    if (field) {
      field.focus()
      setFocusKey(undefined)
    }
  }, [focusKey, marks.length])

  const paletteNow = () => {
    const probe = paletteRef.current ?? canvasRef.current
    const computed = probe ? getComputedStyle(probe) : undefined
    return {
      fill: computed?.color || '#18181b',
      ink: computed?.backgroundColor || '#ffffff',
      ring: computed?.backgroundColor || '#ffffff',
      accent: computed?.borderTopColor || '#2563eb',
    }
  }

  const drawMarks = useCallback(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx || !natural) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const gesture = gestureRef.current
    let shown: readonly PinMark[] = marksRef.current
    let chosen = activeKeyRef.current
    if (gesture?.kind === 'draw') {
      shown = [...shown, createPinMark('draft', gesture.from, gesture.to, gesture.minDrag)]
      chosen = 'draft'
    } else if (gesture) {
      chosen = gesture.key
      if (gesture.moved) {
        const [dx, dy] = [gesture.to[0] - gesture.from[0], gesture.to[1] - gesture.from[1]]
        shown = shown.map(mark => (mark.key === gesture.key ? movePinMark(mark, dx, dy, natural) : mark))
      }
    }
    drawPinMarks(
      ctx,
      shown,
      paletteNow(),
      natural,
      shown.findIndex(mark => mark.key === chosen),
    )
  }, [natural])

  /** At most one drawing per frame, however many pointer moves arrive in it. */
  const scheduleDraw = useCallback(() => {
    if (frameRef.current) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = 0
      drawMarks()
    })
  }, [drawMarks])

  useEffect(
    () => () => {
      if (frameRef.current) cancelAnimationFrame(frameRef.current)
      frameRef.current = 0
    },
    [],
  )

  useEffect(() => {
    const canvas = baseRef.current
    const img = imageRef.current
    if (!canvas || !natural || !img) return
    canvas.getContext('2d')?.drawImage(img, 0, 0, canvas.width, canvas.height)
    drawnRef.current = undefined
  }, [natural])

  useEffect(() => {
    marksRef.current = marks
    activeKeyRef.current = activeKey
    if (!natural) return
    const signature = drawnSignature(marks, activeKey)
    if (drawnRef.current === signature) return
    drawnRef.current = signature
    drawMarks()
  }, [natural, marks, activeKey, drawMarks])

  const pointOf = (event: PointerEvent<HTMLCanvasElement>): Point | undefined =>
    natural ? toImagePoint({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect(), natural) : undefined
  /** How many of the picture's pixels lie under one on screen. */
  const zoomOf = (canvas: HTMLCanvasElement): number => {
    const shownWidth = canvas.getBoundingClientRect().width
    return natural && shownWidth > 0 ? natural.width / shownWidth : 1
  }

  // The picture can be marked without a pointer: Enter places a pin, the arrow keys move the chosen mark.
  const onCanvasKey = (event: KeyboardEvent<HTMLCanvasElement>) => {
    if (!natural || saving || gestureRef.current || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (marksRef.current.length >= MAX_PIN_MARKS) return
      const key = `pin-${nextIdRef.current++}`
      setMarks(current =>
        current.length >= MAX_PIN_MARKS ? current : [...current, { key, point: freePinPoint(current, natural), note: '' }],
      )
      setActiveKey(key)
      setFocusKey(key)
      setDiscardAsked(false)
      return
    }
    const step = ARROW_STEPS[event.key]
    if (!step || !marksRef.current.some(mark => mark.key === activeKey)) return
    event.preventDefault()
    const unit = Math.max(1, Math.round(Math.min(natural.width, natural.height) / 100)) * (event.shiftKey ? 10 : 1)
    setMarks(current => current.map(mark => (mark.key === activeKey ? movePinMark(mark, step[0] * unit, step[1] * unit, natural) : mark)))
  }

  const save = async () => {
    const base = baseRef.current
    const overlay = canvasRef.current
    if (!base || !overlay || !natural || !marks.length || saving) return
    setSaving(true)
    setError(undefined)
    try {
      // The picture and its marks become one image only now, off screen.
      const canvas = document.createElement('canvas')
      canvas.width = natural.width
      canvas.height = natural.height
      const ctx = canvas.getContext('2d')
      if (!ctx) {
        setError(COPY.noImage)
        return
      }
      ctx.drawImage(base, 0, 0)
      drawPinMarks(ctx, marks, paletteNow(), natural)
      let type: 'image/png' | 'image/jpeg' = 'image/png'
      let blob = await encodeCanvas(canvas, type)
      if (blob && blob.size > ANNOTATED_LIMIT) {
        type = 'image/jpeg'
        blob = await encodeCanvas(canvas, type)
      }
      if (!blob) {
        setError(COPY.noImage)
        return
      }
      if (blob.size > ANNOTATED_LIMIT) {
        setError(COPY.tooLarge)
        return
      }
      if (!onApply(new File([blob], annotatedName(file.name, type), { type }), formatPinNotes(marks))) setError(COPY.notAdded)
    } finally {
      setSaving(false)
    }
  }

  // Esc, the backdrop and both close buttons ask once before marks and their notes are thrown away.
  const requestClose = () => {
    if (saving) return
    if (marks.length === 0 || discardAsked) onClose()
    else setDiscardAsked(true)
  }
  const undo = () => setMarks(current => current.slice(0, -1))
  const full = marks.length >= MAX_PIN_MARKS

  return (
    <Modal label={COPY.title} variant={phone ? 'sheet' : 'dialog'} size="xl" onClose={requestClose} className="pin-annotate-modal">
      <ModalHeader
        title={COPY.title}
        onClose={requestClose}
        actions={
          <>
            <IconButton
              size="xs"
              icon={Undo2}
              label={COPY.undo}
              shortcut={onMac() ? '⌘Z' : 'Ctrl Z'}
              disabled={marks.length === 0 || saving}
              onClick={undo}
            />
            {marks.length > 1 && (
              <Button size="xs" variant="ghost" disabled={saving} onClick={() => setMarks([])}>
                {COPY.clear}
              </Button>
            )}
          </>
        }
      />
      <span ref={paletteRef} className="pin-annotate-palette" aria-hidden="true" />
      <div
        className="pin-annotate-body"
        onKeyDown={event => {
          if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z' && !(event.target instanceof HTMLInputElement)) {
            event.preventDefault()
            if (!saving) undo()
          }
        }}>
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
        <p className="pin-annotate-hint" role="status">
          {full ? COPY.full : COPY.hint}
        </p>
        <div className="pin-annotate-layout">
          <div className="pin-annotate-stage">
            {natural && (
              <canvas
                ref={baseRef}
                className="pin-annotate-canvas"
                width={natural.width}
                height={natural.height}
                aria-hidden="true"
                style={{ aspectRatio: `${natural.width} / ${natural.height}` }}
              />
            )}
            {natural && (
              <canvas
                ref={canvasRef}
                className="pin-annotate-canvas"
                data-marks=""
                data-full={full ? '' : undefined}
                data-testid="pin-annotate-canvas"
                width={natural.width}
                height={natural.height}
                tabIndex={0}
                aria-label={COPY.canvasLabel}
                style={{ aspectRatio: `${natural.width} / ${natural.height}` }}
                onPointerDown={event => {
                  if (event.button !== 0 || saving) return
                  const pt = pointOf(event)
                  if (!pt) return
                  const zoom = zoomOf(event.currentTarget)
                  const reach = Math.max(
                    pinBadgeRadius(natural),
                    (event.pointerType === 'touch' ? TOUCH_REACH_PX : POINTER_REACH_PX) * zoom,
                  )
                  const pressed = marksRef.current[pinMarkAt(marksRef.current, pt, natural, reach)]
                  if (!pressed && marksRef.current.length >= MAX_PIN_MARKS) return
                  event.currentTarget.setPointerCapture(event.pointerId)
                  gestureRef.current = pressed
                    ? { kind: 'move', key: pressed.key, from: pt, to: pt, minDrag: MIN_MOVE_DRAG_PX * zoom, moved: false }
                    : { kind: 'draw', from: pt, to: pt, minDrag: MIN_BOX_DRAG_PX * zoom }
                  if (pressed) event.currentTarget.style.cursor = 'grabbing'
                  setDiscardAsked(false)
                  scheduleDraw()
                }}
                onPointerMove={event => {
                  const gesture = gestureRef.current
                  const pt = pointOf(event)
                  if (!pt) return
                  if (!gesture) {
                    // A cursor over a number shows it can be picked up. Set on the element: hovering renders nothing.
                    if (event.pointerType !== 'mouse') return
                    const reach = Math.max(pinBadgeRadius(natural), POINTER_REACH_PX * zoomOf(event.currentTarget))
                    event.currentTarget.style.cursor = pinMarkAt(marksRef.current, pt, natural, reach) >= 0 ? 'grab' : ''
                    return
                  }
                  if (pt[0] === gesture.to[0] && pt[1] === gesture.to[1]) return
                  gestureRef.current =
                    gesture.kind === 'move'
                      ? {
                          ...gesture,
                          to: pt,
                          moved: gesture.moved || Math.hypot(pt[0] - gesture.from[0], pt[1] - gesture.from[1]) >= gesture.minDrag,
                        }
                      : { ...gesture, to: pt }
                  scheduleDraw()
                }}
                onPointerUp={event => {
                  const gesture = gestureRef.current
                  if (!gesture) return
                  gestureRef.current = undefined
                  const pt = pointOf(event) ?? gesture.to
                  if (gesture.kind === 'move') {
                    event.currentTarget.style.cursor = event.pointerType === 'mouse' ? 'grab' : ''
                    setActiveKey(gesture.key)
                    if (gesture.moved) {
                      const [dx, dy] = [pt[0] - gesture.from[0], pt[1] - gesture.from[1]]
                      setMarks(current => current.map(mark => (mark.key === gesture.key ? movePinMark(mark, dx, dy, natural) : mark)))
                    } else {
                      // A press that stayed put chooses the mark: its note takes the typing.
                      setFocusKey(gesture.key)
                    }
                    scheduleDraw()
                    return
                  }
                  const key = `pin-${nextIdRef.current++}`
                  const created = createPinMark(key, gesture.from, pt, gesture.minDrag)
                  if (marksRef.current.length >= MAX_PIN_MARKS) {
                    scheduleDraw()
                    return
                  }
                  setMarks(current => (current.length >= MAX_PIN_MARKS ? current : [...current, created]))
                  setActiveKey(key)
                  setFocusKey(key)
                }}
                onPointerCancel={event => {
                  if (!gestureRef.current) return
                  gestureRef.current = undefined
                  event.currentTarget.style.cursor = ''
                  scheduleDraw()
                }}
                onKeyDown={onCanvasKey}
              />
            )}
          </div>
          <div className="pin-annotate-notes">
            {marks.length === 0 ? (
              <p className="pin-annotate-empty">{COPY.empty}</p>
            ) : (
              marks.map((mark, index) => (
                <div
                  key={mark.key}
                  className="pin-annotate-row"
                  data-active={mark.key === activeKey ? '' : undefined}
                  onFocus={() => setActiveKey(mark.key)}>
                  <span className="pin-annotate-badge" aria-hidden="true">
                    {index + 1}
                  </span>
                  <input
                    ref={element => {
                      if (element) inputRefs.current.set(mark.key, element)
                      else inputRefs.current.delete(mark.key)
                    }}
                    type="text"
                    className="ui-input pin-annotate-input"
                    aria-label={COPY.noteLabel(index + 1)}
                    placeholder={COPY.notePlaceholder(index + 1)}
                    value={mark.note}
                    maxLength={400}
                    disabled={saving}
                    onChange={event => {
                      const next = event.target.value
                      setMarks(current => current.map(entry => (entry.key === mark.key ? { ...entry, note: next } : entry)))
                    }}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault()
                        void save()
                      }
                    }}
                  />
                  <IconButton
                    size="xs"
                    icon={Trash2}
                    label={COPY.removeMark(index + 1)}
                    disabled={saving}
                    onClick={() => setMarks(current => current.filter(entry => entry.key !== mark.key))}
                  />
                </div>
              ))
            )}
          </div>
        </div>
      </div>
      {discardAsked && marks.length > 0 ? (
        <footer className="ui-modal-footer">
          <span className="pin-annotate-discard" role="alert">
            {COPY.discardAsk(marks.length)}
          </span>
          <Button variant="ghost" autoFocus onClick={() => setDiscardAsked(false)}>
            {COPY.keep}
          </Button>
          <Button variant="danger" onClick={onClose}>
            {COPY.discard}
          </Button>
        </footer>
      ) : (
        <footer className="ui-modal-footer">
          <Button variant="ghost" disabled={saving} onClick={requestClose}>
            {COPY.cancel}
          </Button>
          <Button variant="primary" disabled={marks.length === 0} loading={saving} onClick={() => void save()}>
            {COPY.done}
          </Button>
        </footer>
      )}
    </Modal>
  )
}
