import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { MoveHorizontal } from 'lucide-react'
import type { ChangedImageSide } from '@latch-code/protocol'
import { Icon, SegmentedControl } from '@latch-code/ui'
import { PictureGroup, usePictureViewer } from '../../components/PictureViewer.tsx'
import { isSafeDrawingSvg, validDrawingSource, viewBoxOf } from '../../preview/diagram-svg.ts'
import { unmarkImageLoaded } from '../../preview/mediaCache.ts'
import { formatSize } from '../../format.ts'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    compareMode: '图片对比方式',
    sideBySide: '并排对比',
    swipe: '滑动对比',
    before: '修改前',
    after: '修改后',
    slider: '滑动调整修改前后显示比例',
    sliderValue: (before: number) => `修改前 ${before}%，修改后 ${100 - before}%`,
    enlarge: (side: string) => `放大查看${side}`,
    viewMode: 'SVG 查看方式',
    visual: '视觉对比',
    code: '代码差异',
  },
  {
    compareMode: 'Image comparison mode',
    sideBySide: 'Side by side',
    swipe: 'Swipe',
    before: 'Before',
    after: 'After',
    slider: 'Drag to compare before and after',
    sliderValue: (before: number) => `Before ${before}%, after ${100 - before}%`,
    enlarge: (side: string) => `View ${side.toLowerCase()} larger`,
    viewMode: 'SVG review mode',
    visual: 'Visual',
    code: 'Code diff',
  },
)

export interface VisualSide {
  url: string
  bytes: number
}

export type SvgReviewTab = 'visual' | 'code'

const SVG_PROLOG = /^\uFEFF?(?:\s|<\?xml[^>]*\?>|<!--(?:(?!-->)[\s\S])*-->)*/u

/**
 * Normalizes a repository `.svg` root tag (supplying `xmlns` or matching `width`/`height` <-> `viewBox` when one pair
 * is present) and validates the whole document through Latch's strict `isSafeDrawingSvg` lexer before creating an
 * isolated `<img>` data URL. Anything outside the drawing subset returns undefined so the caller shows code instead.
 */
export function safeSvgComparisonSide(source: string): VisualSide | undefined {
  const trimmed = source.trim()
  if (!trimmed || !validDrawingSource(trimmed)) return undefined
  const bytes = new TextEncoder().encode(trimmed).length
  const withoutComments = trimmed
    .replace(SVG_PROLOG, '')
    .replace(/<!--(?:(?!-->)[\s\S])*-->/gu, '')
    .trim()
  const openMatch = /^<svg(?=[\s>/])([^>]*?)(\/?)>/u.exec(withoutComments)
  if (!openMatch) return undefined
  let attrs = openMatch[1] ?? ''
  const selfClosing = openMatch[2] ?? ''
  const readAttr = (name: string) =>
    new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'u')
      .exec(attrs)
      ?.slice(1)
      .find(v => v !== undefined)
  if (readAttr('xmlns') === undefined) attrs += ' xmlns="http://www.w3.org/2000/svg"'
  const box = viewBoxOf(readAttr('viewBox'))
  const numAttr = (name: string) => {
    const raw = readAttr(name)
    const parsed = raw ? /^(\d+(?:\.\d+)?)(?:px)?$/u.exec(raw.trim()) : null
    return parsed ? Number(parsed[1]) : undefined
  }
  const width = numAttr('width')
  const height = numAttr('height')
  if (box && (width === undefined || height === undefined)) {
    if (readAttr('width') === undefined) attrs += ` width="${box.width}"`
    if (readAttr('height') === undefined) attrs += ` height="${box.height}"`
  } else if (!box && width !== undefined && height !== undefined && width > 0 && height > 0) {
    attrs += ` viewBox="0 0 ${width} ${height}"`
  }
  const candidate = `<svg${attrs}${selfClosing}>${withoutComments.slice(openMatch[0].length)}`
  if (!isSafeDrawingSvg(candidate)) return undefined
  return {
    url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(candidate)}`,
    bytes,
  }
}

type ChangedImages = { before?: ChangedImageSide; after?: ChangedImageSide }

export function rasterComparisonSides(images: ChangedImages): {
  before?: VisualSide
  after?: VisualSide
} {
  const side = (image: ChangedImageSide | undefined): VisualSide | undefined =>
    image?.base64 === undefined ? undefined : { url: `data:${image.mime};base64,${image.base64}`, bytes: image.bytes }
  const before = side(images.before)
  const after = side(images.after)
  return { ...(before ? { before } : {}), ...(after ? { after } : {}) }
}

/** The digests of the image sides a row holds with their bytes, to name on its next read. */
export function heldImageDigests(held: ChangedImages | undefined): string[] | undefined {
  const digests = [held?.before, held?.after].flatMap(side => (side?.digest && side.base64 !== undefined ? [side.digest] : []))
  return digests.length > 0 ? [...new Set(digests)] : undefined
}

/**
 * A read's image sides with the bytes the Host left out filled in from the sides the row held. An unchanged side
 * stays the object it was, and an unchanged pair the pair it was, so nothing decodes the same image again.
 * `'missing'`: a side came without bytes and the row no longer holds them.
 */
export function carriedImages(answered: ChangedImages | undefined, held: ChangedImages | undefined): ChangedImages | undefined | 'missing' {
  if (!answered) return undefined
  const known = [held?.before, held?.after].filter(side => side?.digest !== undefined && side.base64 !== undefined)
  let missing = false
  const carry = (side: ChangedImageSide | undefined): ChangedImageSide | undefined => {
    if (!side) return undefined
    const same = side.digest === undefined ? undefined : known.find(item => item!.digest === side.digest && item!.mime === side.mime)
    if (same) return same
    if (side.base64 === undefined) missing = true
    return side
  }
  const before = carry(answered.before)
  const after = carry(answered.after)
  if (missing) return held ? 'missing' : undefined
  if (held && before === held.before && after === held.after) return held
  if (before === answered.before && after === answered.after) return answered
  return { ...(before ? { before } : {}), ...(after ? { after } : {}) }
}

export function SvgReviewToggle({ value, onChange }: { value: SvgReviewTab; onChange: (next: SvgReviewTab) => void }) {
  return (
    <SegmentedControl<SvgReviewTab>
      label={COPY.viewMode}
      size="xs"
      value={value}
      options={[
        { value: 'visual', label: COPY.visual },
        { value: 'code', label: COPY.code },
      ]}
      onValueChange={onChange}
    />
  )
}

function sideFacts(bytes: number, dims: { w: number; h: number } | undefined): string {
  const size = formatSize(bytes)
  return dims && dims.w > 0 && dims.h > 0 ? `${dims.w} × ${dims.h} · ${size}` : size
}

type CompareMode = 'side' | 'swipe'
type Dims = { w: number; h: number }

/** The comparison a person last chose on this page: the next image opens the same way. */
let lastCompareMode: CompareMode = 'side'

/**
 * One side of the comparison, inside the pair's `PictureGroup`. A press shows it large in the group's viewer, where
 * ← → flip between the two sides at the same fit: the panel's own frame is too small to read a screenshot in.
 */
function DiffSide({
  side,
  label,
  dims,
  onDims,
}: {
  side: VisualSide
  label: string
  dims: Dims | undefined
  onDims: (dims: Dims) => void
}) {
  const frame = useRef<HTMLButtonElement>(null)
  const picture = usePictureViewer({ url: side.url, name: label, download: false, element: () => frame.current })
  // The viewer remembers which pictures it has drawn by their address, and these addresses are the images themselves.
  useEffect(() => () => unmarkImageLoaded(side.url), [side.url])
  return (
    <figure className="visual-diff-card">
      <button ref={frame} type="button" className="visual-diff-frame" aria-label={COPY.enlarge(label)} onClick={picture.open}>
        <img
          src={side.url}
          alt=""
          onLoad={event => onDims({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
        />
      </button>
      <figcaption className="visual-diff-caption">
        <span>{label}</span>
        <span className="visual-diff-meta">{sideFacts(side.bytes, dims)}</span>
      </figcaption>
    </figure>
  )
}

export function VisualImageDiff({
  before,
  after,
  extraControls,
}: {
  before?: VisualSide | undefined
  after?: VisualSide | undefined
  extraControls?: ReactNode
}) {
  const both = Boolean(before && after)
  const [mode, showMode] = useState<CompareMode>(() => lastCompareMode)
  const setMode = (next: CompareMode) => {
    lastCompareMode = next
    showMode(next)
  }
  const [split, setSplit] = useState(50)
  const [beforeDims, setBeforeDims] = useState<Dims>()
  const [afterDims, setAfterDims] = useState<Dims>()
  const stageRef = useRef<HTMLDivElement>(null)
  const sliderRef = useRef<HTMLDivElement>(null)
  const activeMode = both ? mode : 'side'

  const updateFromClientX = (clientX: number) => {
    const rect = stageRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    const pct = Math.round(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)))
    setSplit(pct)
  }

  const onSliderKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 15 : 5
    const moves: Record<string, (current: number) => number> = {
      ArrowLeft: current => current - step,
      ArrowDown: current => current - step,
      ArrowRight: current => current + step,
      ArrowUp: current => current + step,
      PageDown: current => current - 25,
      PageUp: current => current + 25,
      Home: () => 0,
      End: () => 100,
    }
    const move = moves[event.key]
    if (!move) return
    event.preventDefault()
    setSplit(current => Math.min(100, Math.max(0, move(current))))
  }

  return (
    <div className="visual-diff" data-testid="visual-image-diff">
      {(both || extraControls) && (
        <div className="visual-diff-bar">
          {extraControls}
          {both && (
            <SegmentedControl<CompareMode>
              label={COPY.compareMode}
              size="xs"
              value={activeMode}
              options={[
                { value: 'side', label: COPY.sideBySide },
                { value: 'swipe', label: COPY.swipe },
              ]}
              onValueChange={setMode}
            />
          )}
          {both && before && after && (
            <span className="visual-diff-delta">
              {sideFacts(before.bytes, beforeDims)} → {sideFacts(after.bytes, afterDims)}
            </span>
          )}
        </div>
      )}

      {activeMode === 'swipe' && before && after ? (
        <div
          ref={stageRef}
          className="visual-diff-swipe"
          // A press anywhere on the stage leaves focus on the line, so the keys carry on from where the pointer left it.
          onMouseDown={event => {
            if (event.button === 0) event.preventDefault()
          }}
          onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
            if (event.button !== 0) return
            event.currentTarget.setPointerCapture(event.pointerId)
            updateFromClientX(event.clientX)
            sliderRef.current?.focus({ preventScroll: true })
          }}
          onPointerMove={event => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) updateFromClientX(event.clientX)
          }}
          onDoubleClick={() => setSplit(50)}>
          <div className="visual-diff-swipe-layer">
            <img
              src={after.url}
              alt={COPY.after}
              onLoad={event => setAfterDims({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
            />
          </div>
          <div className="visual-diff-swipe-layer visual-diff-swipe-before" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}>
            <img
              src={before.url}
              alt={COPY.before}
              onLoad={event => setBeforeDims({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
            />
          </div>
          <span className="visual-diff-corner" data-side="before">
            {COPY.before}
          </span>
          <span className="visual-diff-corner" data-side="after">
            {COPY.after}
          </span>
          <div
            ref={sliderRef}
            className="visual-diff-divider"
            style={{ insetInlineStart: `${split}%` }}
            role="slider"
            tabIndex={0}
            aria-label={COPY.slider}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={split}
            aria-valuetext={COPY.sliderValue(split)}
            onKeyDown={onSliderKey}>
            <span className="visual-diff-handle" aria-hidden="true">
              <Icon icon={MoveHorizontal} size={12} />
            </span>
          </div>
        </div>
      ) : (
        <PictureGroup>
          <div className="visual-diff-grid" data-single={!both ? '' : undefined}>
            {before && <DiffSide side={before} label={COPY.before} dims={beforeDims} onDims={setBeforeDims} />}
            {after && <DiffSide side={after} label={COPY.after} dims={afterDims} onDims={setAfterDims} />}
          </div>
        </PictureGroup>
      )}
    </div>
  )
}
