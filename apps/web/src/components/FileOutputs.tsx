import { useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from 'react'
import { FileAudio, FileImage, FileVideo, Presentation, Sheet } from 'lucide-react'
import type { FileChange, FileObservationReason } from '@latch-code/protocol'
import {
  Button,
  ChevronDownGlyph,
  Collapse,
  Hint,
  ICON_STROKE,
  Icon,
  Tooltip,
  type IconComponent,
  PageGlyph,
  GlobeGlyph,
  WarningGlyph,
} from '@latch-code/ui'
import { FileOpenContext } from '../preview/fileContext.ts'
import {
  invalidateFileMedia,
  isImageLoaded,
  markImageLoaded,
  peekFileMediaThumb,
  resolveFileImageCached,
  unmarkImageLoaded,
  useMediaLoadSlot,
} from '../preview/mediaCache.ts'
import { useSeen } from '../preview/viewportGate.ts'
import { OutputsOpenContext } from '../conversation/changesLink.ts'
import { FileSession } from './FileChip.tsx'
import { FileMediaContext } from './FileReferences.tsx'
import { VisibleText } from './VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useApi } from '../core/hostScope.tsx'

const INLINE_LIMIT = 12

const COPY = defineCopy(
  {
    previewImage: (value1: string) => `预览产物图片：${value1}`,
    incomplete: '记录不完整',
    partial: '只记录了部分文件变化，可在项目目录中核对。',
    unavailable: '本轮未能完整观察文件变化，请在项目目录中核对结果。',
    outputs: '这一轮生成的文件',
    generated: '生成了 ',
    files: ' 个文件',
    allIgnored: '临时产物',
    someIgnored: (count: number) => `含 ${formatNumber(count)} 个忽略文件`,
    manageFiles: '查看与清理',
    moreInPanel: (count: number) => `另有 ${formatNumber(count)} 个文件 · 在侧栏查看与清理`,
    showFiles: '显示文件',
    bytes: (value1: string) => `${value1} 字节`,
    openFile: (value1: string) => `打开 ${value1}`,
    open: '打开',
  },
  {
    previewImage: (value1: string) => `Preview output image ${value1}`,
    incomplete: 'Incomplete record',
    partial: 'Only some file changes were recorded. Check the project folder for results.',
    unavailable: 'File changes could not be fully tracked this turn. Check the project folder for results.',
    outputs: 'Files created this turn',
    generated: 'Created ',
    files: ' files',
    allIgnored: 'temporary outputs',
    someIgnored: (count: number) => plural(count, { one: '{n} ignored', other: '{n} ignored' }),
    manageFiles: 'View & clean up',
    moreInPanel: (count: number) =>
      plural(count, { one: '{n} more file · View & clean up in panel', other: '{n} more files · View & clean up in panel' }),
    showFiles: 'Show files',
    bytes: (value1: string) => `${value1} bytes`,
    openFile: (value1: string) => `Open ${value1}`,
    open: 'Open',
  },
)

const INCOMPLETE_REASONS = defineCopy<Record<FileObservationReason, string>>(
  {
    'scan-time': '扫描达到时间上限，部分文件变化可能漏记。',
    'entry-limit': '扫描达到目录条目上限，部分文件变化可能漏记。',
    'depth-limit': '部分子目录超过扫描层数上限，其中的变化可能漏记。',
    'path-limit': '本轮变化涉及的路径超过记录上限。',
    unreadable: '有文件或目录无法读取，其中的变化可能漏记。',
    'watch-gap': '文件监听缺少完整的变化通知，部分变化可能漏记。',
    interrupted: '文件观察提前结束，只保留了已经记录的变化。',
  },
  {
    'scan-time': 'The scan reached its time limit. Some file changes may be missing.',
    'entry-limit': 'The scan reached its directory entry limit. Some file changes may be missing.',
    'depth-limit': 'Some folders were nested too deeply to scan. Changes inside them may be missing.',
    'path-limit': 'Changed paths exceeded the recording limit for this turn.',
    unreadable: 'Some files or folders could not be read. Their changes may be missing.',
    'watch-gap': 'The file watcher missed change notifications. Some changes may be missing.',
    interrupted: 'File observation ended early. Only changes recorded up to that point are available.',
  },
)

const outputSize = (size: number) =>
  size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.ceil(size / 1024)} KB` : `${(size / (1024 * 1024)).toFixed(1)} MB`
const KIND_ICONS: Record<string, IconComponent> = {
  pptx: Presentation,
  xlsx: Sheet,
  csv: Sheet,
  html: GlobeGlyph,
  svg: FileImage,
  image: FileImage,
  audio: FileAudio,
  video: FileVideo,
}
function OutputThumbnail({ file, active, onOpen }: { file: FileChange; active: boolean; onOpen: MouseEventHandler<HTMLButtonElement> }) {
  const api = useApi()
  const session = useContext(FileSession),
    open = useContext(FileOpenContext)
  const anchor = useRef<HTMLSpanElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const key = `${session?.id ?? ''}\n${file.root}\n${file.path}`
  const [value, setValue] = useState<{ key: string; url: string; thumbUrl?: string; width: number; height: number }>()
  const [fallbackKey, setFallbackKey] = useState('')
  const [loadedSrc, setLoadedSrc] = useState<string>()
  const [failureKey, setFailureKey] = useState('')
  const seen = useSeen(anchor)
  const cached = session && open ? peekFileMediaThumb(api, session.id, file.path, file.root, 360) : undefined
  const resolved = value?.key === key ? value : cached ? { key, ...cached } : undefined
  const displaySrc = resolved ? (fallbackKey === key || !resolved.thumbUrl ? resolved.url : resolved.thumbUrl) : undefined
  const cachedReady = !!displaySrc && (typeof window === 'undefined' || isImageLoaded(displaySrc))
  const loaded = cachedReady || (!!displaySrc && loadedSrc === displaySrc)
  const { src: imageSrc, done } = useMediaLoadSlot(active && failureKey !== key ? displaySrc : undefined, loaded, imgRef)

  useEffect(() => {
    if (!active || !session || !open || !seen || resolved || failureKey === key) return
    const controller = new AbortController()
    void resolveFileImageCached(api, session.id, file.path, file.root, controller.signal, { thumbMax: 360 }).then(
      image => {
        if (!controller.signal.aborted) setValue({ key, ...image })
      },
      () => {
        if (!controller.signal.aborted) setFailureKey(key)
      },
    )
    return () => {
      controller.abort()
    }
  }, [active, seen, resolved, failureKey, key, session, open, file.path, file.root, api])

  useLayoutEffect(() => {
    if (!imageSrc || loaded) return
    const element = imgRef.current
    if (element?.complete && element.naturalWidth > 0) {
      markImageLoaded(imageSrc)
      done()
      setLoadedSrc(imageSrc)
    }
  }, [loaded, imageSrc, done])

  if (failureKey === key || !session || !open) return null
  return (
    <span ref={anchor} className={resolved ? 'file-output-picture' : 'file-output-picture-pending ui-skeleton'}>
      {resolved && (
        <Button
          size="xs"
          variant="ghost"
          className="file-output-thumbnail"
          aria-label={COPY.previewImage(file.path)}
          aria-haspopup="dialog"
          onClick={onOpen}>
          {!loaded && <span className="file-output-thumbnail-skeleton ui-skeleton" aria-hidden="true" />}
          <img
            ref={imgRef}
            data-loaded={loaded ? '' : undefined}
            data-instant={cachedReady ? '' : undefined}
            src={imageSrc}
            alt=""
            width={resolved.width}
            height={resolved.height}
            loading={loaded ? 'lazy' : 'eager'}
            decoding="async"
            onLoad={() => {
              if (!imageSrc) return
              markImageLoaded(imageSrc)
              done()
              setLoadedSrc(imageSrc)
            }}
            onError={() => {
              if (!imageSrc) return
              unmarkImageLoaded(imageSrc)
              done()
              if (resolved.thumbUrl && fallbackKey !== key) {
                setFallbackKey(key)
                return
              }
              invalidateFileMedia(api, session.id, file.path, file.root)
              setFailureKey(key)
            }}
          />
        </Button>
      )}
    </span>
  )
}
/** What the watch over the folders could not vouch for. */
export function OutputNotes({
  truncated,
  unavailable,
  reason,
}: {
  truncated?: boolean | undefined
  unavailable?: boolean | undefined
  reason?: FileObservationReason | undefined
}) {
  if (!truncated && !unavailable) return null
  return (
    <div className="output-notes">
      <Hint inline lead={<WarningGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />} label={COPY.incomplete}>
        {(reason && INCOMPLETE_REASONS[reason]) ?? (unavailable ? COPY.unavailable : COPY.partial)}
      </Hint>
    </div>
  )
}

export function FileListToggle({ expanded, onToggle }: { expanded: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="changed-files-toggle" aria-label={COPY.showFiles} aria-expanded={expanded} onClick={onToggle}>
      <span className="changed-files-toggle-word">{COPY.showFiles}</span>
      <ChevronDownGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
    </button>
  )
}

/**
 * 「生成了 2 个文件」: what the turn made for the person to open. These come from watching the folders, which sees other
 * writers too, so the card says what exists rather than who wrote it.
 */
export function ProducedFiles({
  files,
  actions,
  turnId,
  messageId,
}: {
  files: FileChange[]
  actions?: ReactNode
  turnId?: string | undefined
  messageId?: string | undefined
}) {
  const session = useContext(FileSession)
  const open = useContext(FileOpenContext)
  const openOutputs = useContext(OutputsOpenContext)
  const preview = useContext(FileMediaContext)
  const [expanded, setExpanded] = useState(false)
  if (!files.length) return null
  const ignoredCount = files.filter(file => file.gitIgnored === true).length
  const inlineFiles = openOutputs && files.length > INLINE_LIMIT ? files.slice(0, INLINE_LIMIT) : files
  const remaining = files.length - inlineFiles.length
  const openPanel = () => {
    openOutputs?.({
      ...(turnId ? { turnId } : {}),
      ...(messageId ? { messageId } : {}),
    })
  }
  return (
    <section className="file-outputs" aria-label={COPY.outputs} data-open={expanded ? '' : undefined}>
      <div className="changed-files-head">
        <span className="changed-files-title">
          {COPY.generated}
          {files.length}
          {COPY.files}
        </span>
        {ignoredCount > 0 && (
          <span className="file-outputs-note">{ignoredCount === files.length ? COPY.allIgnored : COPY.someIgnored(ignoredCount)}</span>
        )}
        <FileListToggle expanded={expanded} onToggle={() => setExpanded(!expanded)} />
        <span className="process-fill" />
        {actions}
        {openOutputs && (
          <Button size="xs" variant="outline" className="file-outputs-panel-open" onClick={openPanel}>
            {COPY.manageFiles}
          </Button>
        )}
      </div>
      <Collapse
        open={expanded}
        onReveal={() => {
          setExpanded(true)
        }}>
        <ul>
          {inlineFiles.map(file => {
            const Glyph = KIND_ICONS[file.kind ?? ''] ?? PageGlyph
            const name = file.path.slice(file.path.lastIndexOf('/') + 1)
            const onOpen: MouseEventHandler<HTMLButtonElement> = event => {
              if (session && open)
                preview(event.currentTarget, file, () => open({ sessionId: session.id, reference: file.path, rootId: file.root }))
            }
            return (
              <li key={`${file.root}\n${file.path}`}>
                {file.kind === 'image' ? (
                  <OutputThumbnail file={file} active={expanded} onOpen={onOpen} />
                ) : (
                  <Icon icon={Glyph} size={16} className="file-output-icon" />
                )}
                <span className="file-output-name" title={file.path}>
                  <VisibleText text={name} />
                </span>
                {file.size !== undefined && (
                  <Tooltip content={COPY.bytes(file.size.toLocaleString())}>
                    <span className="file-output-size" tabIndex={0}>
                      {outputSize(file.size)}
                    </span>
                  </Tooltip>
                )}
                {session && open && (
                  <Button size="xs" variant="secondary" className="file-output-open" aria-label={COPY.openFile(name)} onClick={onOpen}>
                    {COPY.open}
                  </Button>
                )}
              </li>
            )
          })}
          {remaining > 0 && openOutputs && (
            <li className="file-outputs-more">
              <button type="button" className="file-outputs-more-action" onClick={openPanel}>
                {COPY.moreInPanel(remaining)}
              </button>
            </li>
          )}
        </ul>
      </Collapse>
    </section>
  )
}
