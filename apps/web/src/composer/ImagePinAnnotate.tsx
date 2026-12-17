import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react'
import { Trash2, Undo2 } from 'lucide-react'
import { Button, IconButton, InlineNotice, Modal, ModalHeader } from '@latch-code/ui'
import { useViewport } from '../breakpoints.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { onMac } from '../core/securityCopy.ts'
import { ANNOTATED_LIMIT, annotatedName, lineWidth, toImagePoint, type Point } from '../panel/device/annotate.ts'

const COPY = defineCopy(
  {
    title: '标注图片',
    hint: '点按打点，拖动框选（最多 9 处），说明会随编号写入输入框',
    canvasLabel: '在图片上点按或拖动添加编号批注',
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
    hint: 'Click to drop a numbered pin or drag a box (up to 9). Notes are inserted into your message.',
    canvasLabel: 'Click or drag on the image to add numbered pins',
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

export function pinBadgeRadius(natural: { width: number; height: number }): number {
  return Math.max(14, Math.min(36, Math.round(Math.min(natural.width, natural.height) / 28)))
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

export function drawPinMarks(
  ctx: PinCanvasContext,
  marks: readonly Pick<PinMark, 'point' | 'box'>[],
  palette: { fill: string; ink: string; ring: string },
  natural: { width: number; height: number },
): void {
  const stroke = lineWidth(natural)
  const radius = pinBadgeRadius(natural)
  const ringWidth = Math.max(2, Math.round(stroke * 0.75))
  const pad = radius + ringWidth
  const clampX = (x: number) => (natural.width <= pad * 2 ? Math.round(natural.width / 2) : Math.min(natural.width - pad, Math.max(pad, x)))
  const clampY = (y: number) =>
    natural.height <= pad * 2 ? Math.round(natural.height / 2) : Math.min(natural.height - pad, Math.max(pad, y))

  marks.forEach((mark, index) => {
    if (mark.box) {
      const x = Math.min(mark.box.from[0], mark.box.to[0])
      const y = Math.min(mark.box.from[1], mark.box.to[1])
      const w = Math.abs(mark.box.to[0] - mark.box.from[0])
      const h = Math.abs(mark.box.to[1] - mark.box.from[1])
      ctx.strokeStyle = palette.ring
      ctx.lineWidth = stroke + ringWidth * 2
      ctx.strokeRect(x, y, w, h)
      ctx.strokeStyle = palette.fill
      ctx.lineWidth = stroke
      ctx.strokeRect(x, y, w, h)
    }
    const cx = clampX(mark.point[0])
    const cy = clampY(mark.point[1])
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
  })
}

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
  /** The box being dragged, with the picture pixels that make a drag at the zoom it started at. Not state: a pointer move draws, it does not render. */
  const draftRef = useRef<{ from: Point; to: Point; minDrag: number }>(undefined)
  const frameRef = useRef(0)
  /** The mark keys last drawn: a note typed beside a mark changes none of them. */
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
    }
  }

  const drawMarks = useCallback(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx || !natural) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    const draft = draftRef.current
    const shown = draft ? [...marksRef.current, createPinMark('draft', draft.from, draft.to, draft.minDrag)] : marksRef.current
    drawPinMarks(ctx, shown, paletteNow(), natural)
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
    if (!natural) return
    const keys = marks.map(mark => mark.key).join(' ')
    if (drawnRef.current === keys) return
    drawnRef.current = keys
    drawMarks()
  }, [natural, marks, drawMarks])

  const pointOf = (event: PointerEvent<HTMLCanvasElement>): Point | undefined =>
    natural ? toImagePoint({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect(), natural) : undefined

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
        <p className="pin-annotate-hint">{COPY.hint}</p>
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
                data-testid="pin-annotate-canvas"
                width={natural.width}
                height={natural.height}
                tabIndex={0}
                aria-label={COPY.canvasLabel}
                style={{ aspectRatio: `${natural.width} / ${natural.height}` }}
                onPointerDown={event => {
                  if (event.button !== 0 || marks.length >= MAX_PIN_MARKS || saving) return
                  const pt = pointOf(event)
                  if (!pt) return
                  event.currentTarget.setPointerCapture(event.pointerId)
                  const shownWidth = event.currentTarget.getBoundingClientRect().width
                  const zoom = shownWidth > 0 ? natural.width / shownWidth : 1
                  draftRef.current = { from: pt, to: pt, minDrag: MIN_BOX_DRAG_PX * zoom }
                  setDiscardAsked(false)
                  scheduleDraw()
                }}
                onPointerMove={event => {
                  const draft = draftRef.current
                  if (!draft) return
                  const pt = pointOf(event)
                  if (!pt || (pt[0] === draft.to[0] && pt[1] === draft.to[1])) return
                  draftRef.current = { ...draft, to: pt }
                  scheduleDraw()
                }}
                onPointerUp={event => {
                  const draft = draftRef.current
                  if (!draft) return
                  draftRef.current = undefined
                  const pt = pointOf(event) ?? draft.to
                  const key = `pin-${nextIdRef.current++}`
                  const created = createPinMark(key, draft.from, pt, draft.minDrag)
                  if (marksRef.current.length >= MAX_PIN_MARKS) {
                    scheduleDraw()
                    return
                  }
                  setMarks(current => (current.length >= MAX_PIN_MARKS ? current : [...current, created]))
                  setFocusKey(key)
                }}
                onPointerCancel={() => {
                  if (!draftRef.current) return
                  draftRef.current = undefined
                  scheduleDraw()
                }}
              />
            )}
          </div>
          <div className="pin-annotate-notes">
            {marks.length === 0 ? (
              <p className="pin-annotate-empty">{COPY.empty}</p>
            ) : (
              marks.map((mark, index) => (
                <div key={mark.key} className="pin-annotate-row">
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
