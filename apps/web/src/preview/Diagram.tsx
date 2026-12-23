import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Maximize2 } from 'lucide-react'
import {
  Button,
  CodeGlyph,
  DownloadGlyph,
  EyeGlyph,
  IconButton,
  InlineNotice,
  Menu,
  Modal,
  ModalHeader,
  MoreGlyph,
  Spinner,
  UI_COPY,
  useCopy,
  type MenuItem,
} from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { DiagramCanvas, surfaceStyle } from './DiagramCanvas.tsx'
import { peekDiagramCache, storeDiagramCache, updateDiagramSize } from './diagramCache.ts'
import { HighlightedCode } from './HighlightedCode.tsx'
import { drawingSizeHint, isSafeDiagramSvg, isSafeDrawingSvg, validDiagramSource, validDrawingSource } from './diagram-svg.ts'
import { isFrameEvent, type FrameInput } from './types.ts'
import { useSeen } from './viewportGate.ts'

const COPY = defineCopy(
  {
    actions: '图表操作',
    source: '查看源码',
    diagram: '显示图表',
    expand: '展开图表',
    copy: '复制为代码',
    download: '下载图像',
    drawing: '正在绘制图表…',
    retry: '重试',
    unavailable: '图表暂时无法显示，可查看下方源码。',
    mermaid: 'Mermaid 图表',
    svg: 'SVG 图',
    asCode: '按代码显示',
  },
  {
    actions: 'Diagram actions',
    source: 'View source',
    diagram: 'Show diagram',
    expand: 'Expand diagram',
    copy: 'Copy as code',
    download: 'Download image',
    drawing: 'Rendering diagram…',
    retry: 'Retry',
    unavailable: 'The diagram could not be shown. Its source is below.',
    mermaid: 'Mermaid diagram',
    svg: 'SVG drawing',
    asCode: 'Shown as code',
  },
)

type DiagramKind = 'mermaid' | 'svg'
type DiagramProps = {
  source: string
  renderFrame: (input: FrameInput) => ReactNode
  /** A Mermaid diagram, or a drawing an agent wrote as SVG. */
  kind?: DiagramKind
  /** What stands in for a drawing that cannot be drawn, given a short note for its header. */
  fallback?: (note: string) => ReactNode
}

function DiagramSource({ source, kind }: { source: string; kind: DiagramKind }) {
  return (
    <pre>
      <code>
        <HighlightedCode code={source} language={kind} enabled={false} />
      </code>
    </pre>
  )
}

/** Whether a diagram draws as soon as it shows: not on a touch screen or in WebKit, where it waits to be asked. */
export const drawsOnOpen = (): boolean =>
  typeof window !== 'undefined'
  && !window.matchMedia('(pointer: coarse)').matches
  && !(/AppleWebKit/u.test(navigator.userAgent) && !/Chrome|Chromium/u.test(navigator.userAgent))

export function Diagram(props: DiagramProps) {
  const kind = props.kind ?? 'mermaid'
  if (kind === 'svg' ? !validDrawingSource(props.source) : !validDiagramSource(props.source))
    return props.fallback ? props.fallback(COPY.asCode) : <DiagramSource source={props.source} kind={kind} />
  return <DiagramPreview key={props.source} {...props} kind={kind} />
}

function DiagramPreview({ source, renderFrame, kind, fallback }: DiagramProps & { kind: DiagramKind }) {
  const theme = useShellTheme()
  const [show, setShow] = useState(drawsOnOpen)
  const box = useRef<HTMLDivElement>(null)
  // A drawing's frame is made only as it nears the view.
  const seen = useSeen(box)
  const [expanded, setExpanded] = useState(false)
  const cached = peekDiagramCache(kind, theme, source)
  const [rendered, setRendered] = useState<
    { theme: typeof theme; svg: string; label?: string; size?: { width: number; height: number } } | undefined
  >(() =>
    cached
      ? { theme, svg: cached.svg, ...(cached.label ? { label: cached.label } : {}), ...(cached.size ? { size: cached.size } : {}) }
      : undefined,
  )
  const activeRendered =
    rendered?.theme === theme
      ? rendered
      : cached
        ? { theme, svg: cached.svg, ...(cached.label ? { label: cached.label } : {}), ...(cached.size ? { size: cached.size } : {}) }
        : undefined
  const [url, setUrl] = useState('')
  const [failedTheme, setFailedTheme] = useState<typeof theme>()
  // The frame or the parent refused it, as opposed to running out of time: retrying cannot change that.
  const [refusedTheme, setRefusedTheme] = useState<typeof theme>()
  const { state: copyState, copy } = useCopy()
  const data = useMemo(() => new TextEncoder().encode(source).buffer, [source])
  const options = useMemo(() => ({ theme }), [theme])
  const hint = useMemo(
    () => activeRendered?.size ?? cached?.size ?? (kind === 'svg' ? drawingSizeHint(source) : undefined),
    [activeRendered?.size, cached?.size, kind, source],
  )
  const failed = failedTheme === theme
  const rendering = show && !failed && !activeRendered && (kind !== 'svg' || seen)
  const visible = show && !failed && !!url
  useEffect(() => {
    if (!rendering) return
    const timer = setTimeout(() => {
      setFailedTheme(theme)
      setExpanded(false)
    }, 5000)
    return () => clearTimeout(timer)
  }, [rendering, theme])
  useLayoutEffect(() => {
    if (!activeRendered) {
      setUrl('')
      return undefined
    }
    const blob = URL.createObjectURL(new Blob([activeRendered.svg], { type: 'image/svg+xml' }))
    setUrl(blob)
    return () => URL.revokeObjectURL(blob)
  }, [activeRendered?.svg])
  const fail = () => {
    setFailedTheme(theme)
    setExpanded(false)
  }
  const refuse = () => {
    setRefusedTheme(theme)
    fail()
  }
  const message = (value: unknown) => {
    if (!isFrameEvent(value)) return
    if (value.type === 'diagram') {
      if (kind === 'svg' ? isSafeDrawingSvg(value.svg) : isSafeDiagramSvg(value.svg)) {
        const size = drawingSizeHint(value.svg)
        const entry = {
          svg: value.svg,
          ...(kind === 'svg' && value.label ? { label: value.label } : {}),
          ...(size ? { size } : {}),
        }
        storeDiagramCache(kind, theme, source, entry)
        setRendered({ theme, ...entry })
      } else refuse()
    }
    if (value.type === 'error') refuse()
  }
  const items: MenuItem[] = [{ id: 'copy', icon: CodeGlyph, label: COPY.copy, onSelect: () => void copy(source) }]
  if (visible)
    items.push({
      id: 'download',
      icon: DownloadGlyph,
      label: COPY.download,
      meta: 'SVG',
      onSelect: () => {
        const link = document.createElement('a')
        link.href = url
        link.download = kind === 'svg' ? 'drawing.svg' : 'diagram.svg'
        link.click()
      },
    })
  if (show && !failed) items.push({ id: 'source', icon: EyeGlyph, label: COPY.source, onSelect: () => setShow(false) })
  // A drawing that cannot be drawn is the code it was written as, said once in its header.
  if (failed && refusedTheme === theme && fallback) return fallback(COPY.asCode)
  const name = kind === 'svg' ? (activeRendered?.label ?? COPY.svg) : COPY.mermaid
  return (
    <div ref={box} className="message-diagram">
      <div className="message-diagram-controls">
        {(!show || failed) && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (failed) {
                setFailedTheme(undefined)
                setRendered(undefined)
                setUrl('')
              }
              setShow(true)
            }}>
            {failed ? COPY.retry : COPY.diagram}
          </Button>
        )}
        {show && !failed && !url && (
          <span className="diagram-render-status" role="status">
            <Spinner size={14} /> {COPY.drawing}
          </span>
        )}
        <span className="diagram-copy-status" role="status">
          {copyState === 'copied' ? UI_COPY.copied : copyState === 'failed' ? UI_COPY.copyUnavailable : ''}
        </span>
        <Menu
          label={COPY.actions}
          align="end"
          sections={[{ id: 'diagram', items }]}
          trigger={props => <IconButton {...props} round label={COPY.actions} icon={MoreGlyph} />}
        />
        {visible && (
          <IconButton
            round
            label={COPY.expand}
            icon={Maximize2}
            aria-haspopup="dialog"
            onClick={event => {
              event.currentTarget.focus({ preventScroll: true })
              setExpanded(true)
            }}
          />
        )}
      </div>
      {rendering && (
        <div className="document-parser-frame">
          {renderFrame({ kind, data, versionKey: `${source}\n${theme}`, options, onMessage: message })}
        </div>
      )}
      {show && !failed && !url && (
        <div className="diagram-canvas" aria-hidden="true">
          <div className="diagram-surface ui-skeleton" style={hint ? surfaceStyle(hint) : { aspectRatio: '16 / 9' }} />
        </div>
      )}
      {failed && <InlineNotice>{COPY.unavailable}</InlineNotice>}
      {visible && (
        <DiagramCanvas
          url={url}
          onError={kind === 'svg' ? refuse : fail}
          onMeasured={measured => updateDiagramSize(kind, theme, source, measured)}
          label={name}
          hint={hint}
        />
      )}
      {(!show || failed) && <DiagramSource source={source} kind={kind} />}
      {expanded
        && visible
        && createPortal(
          <Modal label={name} onClose={() => setExpanded(false)} className="diagram-viewer">
            <ModalHeader title={name} onClose={() => setExpanded(false)} />
            <DiagramCanvas expanded url={url} onError={fail} label={name} />
          </Modal>,
          document.body,
        )}
    </div>
  )
}
