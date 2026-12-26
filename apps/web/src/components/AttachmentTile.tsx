import { forwardRef, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AudioLines, FileArchive, FileCode, FileSpreadsheet, FileText, Film, Image as ImageGlyph, Play } from 'lucide-react'
import { Icon, FileGlyph, type IconComponent } from '@latch-code/ui'
import { ATTACHMENT_FILE_BYTES, type AttachmentRef } from '@latch-code/protocol'
import {
  invalidateMediaUrl,
  isImageLoaded,
  markImageLoaded,
  peekVideoFrame,
  rememberVideoFrame,
  unmarkImageLoaded,
  useMediaLoadSlot,
} from '../preview/mediaCache.ts'
import { VisibleText } from './VisibleText.tsx'

/** What a tile shows: the media itself where a browser can draw it, else a typed tile with the file's extension. */
export type TileType = 'image' | 'video' | 'audio' | 'pdf' | 'code' | 'text' | 'sheet' | 'doc' | 'archive' | 'file'
export type DraftDocumentKind = 'pdf' | 'csv' | 'docx' | 'xlsx' | 'pptx'

const CODE = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'swift',
  'c',
  'cpp',
  'h',
  'cs',
  'php',
  'sh',
  'css',
  'html',
  'json',
  'yaml',
  'yml',
  'toml',
  'xml',
  'sql',
  'svg',
])
export const extOf = (name: string) => (name.includes('.') ? name.split('.').at(-1)!.toLowerCase() : '')
const baseMime = (mime?: string) => (mime ?? '').split(';')[0]!.trim().toLowerCase()
/** Pictures a browser decodes everywhere; HEIC and the like get a typed tile. */
const DRAWN = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/avif'])

export function isMarkdownFile(input: { name: string; mime?: string }): boolean {
  const ext = extOf(input.name),
    mime = baseMime(input.mime)
  return mime === 'text/markdown' || ['md', 'markdown', 'mdx'].includes(ext)
}

export function draftDocumentKind(input: { name: string; mime?: string; size: number }): DraftDocumentKind | undefined {
  const ext = extOf(input.name),
    mime = baseMime(input.mime)
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (mime === 'text/csv' || mime === 'text/tab-separated-values' || ext === 'csv' || ext === 'tsv') return 'csv'
  if (input.size > 0 && input.size <= 50 * 1024 * 1024) {
    if (mime.endsWith('wordprocessingml.document') || ext === 'docx') return 'docx'
    if (mime.endsWith('spreadsheetml.sheet') || ext === 'xlsx') return 'xlsx'
    if (mime.endsWith('presentationml.presentation') || ext === 'pptx') return 'pptx'
  }
  return undefined
}

/** Large files stay out of media prefetch, local preview caches and automatic decoding. */
export function tileType(input: { name: string; mime?: string; kind?: AttachmentRef['kind']; size?: number }): TileType {
  if (input.size !== undefined && input.size > ATTACHMENT_FILE_BYTES) return 'file'
  const ext = extOf(input.name),
    mime = baseMime(input.mime)
  if (input.kind === 'image' || DRAWN.has(mime)) return 'image'
  // Browsers call a .ts file MPEG-TS video; it is far more often source.
  if (CODE.has(ext) && input.kind !== 'file') return 'code'
  if (mime.startsWith('video/') || ['mp4', 'mov', 'webm', 'm4v'].includes(ext)) return 'video'
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac'].includes(ext)) return 'audio'
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (mime.includes('spreadsheet') || ['xlsx', 'xls', 'csv', 'tsv', 'numbers'].includes(ext)) return 'sheet'
  if (mime.includes('wordprocessing') || mime.includes('presentation') || ['docx', 'doc', 'pptx', 'ppt', 'pages', 'key'].includes(ext))
    return 'doc'
  if (mime === 'application/zip' || ['zip', 'gz', 'tgz', 'rar', '7z', 'tar'].includes(ext)) return 'archive'
  if (CODE.has(ext)) return 'code'
  if (input.kind === 'text' || ['txt', 'md', 'markdown', 'mdx', 'log', 'rtf'].includes(ext)) return 'text'
  return DRAWN.has(mime) || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'].includes(ext) ? 'image' : 'file'
}

const GLYPH: Record<TileType, IconComponent> = {
  image: ImageGlyph,
  video: Film,
  audio: AudioLines,
  pdf: FileText,
  code: FileCode,
  text: FileText,
  sheet: FileSpreadsheet,
  doc: FileText,
  archive: FileArchive,
  file: FileGlyph,
}
/** 12:04, or 1:02:03. */
export const durationText = (seconds: number) => {
  const whole = Math.max(0, Math.round(seconds)),
    h = Math.floor(whole / 3600),
    m = Math.floor((whole % 3600) / 60),
    s = String(whole % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}
/** A name cut in its middle, so the end that tells files apart (`报告…版）.pdf`) stays: its extension and two more. */
export function nameParts(name: string): { head: string; tail: string } {
  const chars = [...name],
    ext = name.includes('.') ? [...name.split('.').at(-1)!].length + 1 : 0,
    keep = Math.min(ext + 2, 10)
  if (chars.length <= keep + 1) return { head: name, tail: '' }
  return { head: chars.slice(0, -keep).join(''), tail: chars.slice(-keep).join('') }
}

function Media({
  type,
  src,
  fallbackSrc,
  placeholderSrc,
  loading = false,
  name,
  caption,
  onDuration,
  onBroken,
}: {
  type: TileType
  src?: string
  /** Original full-resolution URL to try if a Host thumbnail (`?variant=thumb`) is unavailable. */
  fallbackSrc?: string
  /** Already-decoded local object URL held behind `<img>` while the Host handle loads, preventing a skeleton flash. */
  placeholderSrc?: string
  /** Media handle is resolving: show a calm breathing skeleton instead of flashing a file-type icon first. */
  loading?: boolean
  name: string
  /** Under the glyph instead of the extension: a sound's length. */
  caption?: string
  onDuration(value: number): void
  onBroken?(): void
}) {
  const [fallbackFor, setFallbackFor] = useState<string>()
  const [broken, setBroken] = useState<string>()
  const activeSrc = src && fallbackFor === src && fallbackSrc ? fallbackSrc : src
  const safePlaceholder = placeholderSrc && placeholderSrc.startsWith('blob:') && placeholderSrc !== activeSrc ? placeholderSrc : undefined
  const cachedReady = type === 'image' && !!activeSrc && (typeof window === 'undefined' || isImageLoaded(activeSrc))
  const [loadedSrc, setLoadedSrc] = useState<string>()
  const [videoReadySrc, setVideoReadySrc] = useState<string>()
  const imgRef = useRef<HTMLImageElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const elementLoaded = !!activeSrc && loadedSrc === activeSrc
  const loaded = cachedReady || elementLoaded
  const { src: imageSrc, done } = useMediaLoadSlot(
    type === 'image' && activeSrc && broken !== activeSrc ? activeSrc : undefined,
    loaded || Boolean(safePlaceholder),
    imgRef,
  )
  const ready = Boolean(imageSrc) && loaded

  useEffect(() => {
    setBroken(undefined)
    setFallbackFor(undefined)
  }, [src])

  useLayoutEffect(() => {
    if (type === 'image' && activeSrc && !elementLoaded && imageSrc) {
      const element = imgRef.current
      if (element?.complete && element.naturalWidth > 0) {
        markImageLoaded(activeSrc)
        done()
        setLoadedSrc(activeSrc)
      }
    } else if (type === 'video' && activeSrc && videoReadySrc !== activeSrc) {
      const element = videoRef.current
      if (element && element.readyState >= 2) setVideoReadySrc(activeSrc)
    }
  }, [type, activeSrc, elementLoaded, imageSrc, done, videoReadySrc])

  if (activeSrc && broken !== activeSrc && type === 'image')
    return (
      <>
        {!ready
          && (safePlaceholder ? (
            <span className="attachment-tile-placeholder" style={{ backgroundImage: `url("${safePlaceholder}")` }} aria-hidden="true" />
          ) : (
            <span className="attachment-tile-skeleton ui-skeleton" aria-hidden="true" />
          ))}
        <img
          ref={imgRef}
          data-loaded={ready ? '' : undefined}
          data-instant={cachedReady || Boolean(safePlaceholder) ? '' : undefined}
          src={imageSrc}
          alt=""
          decoding={cachedReady ? 'sync' : 'async'}
          loading={elementLoaded ? 'lazy' : 'eager'}
          draggable={false}
          onLoad={() => {
            markImageLoaded(activeSrc)
            done()
            setLoadedSrc(activeSrc)
          }}
          onError={() => {
            unmarkImageLoaded(activeSrc)
            done()
            if (src && fallbackSrc && activeSrc === src && fallbackSrc !== src) {
              setFallbackFor(src)
              return
            }
            invalidateMediaUrl(activeSrc)
            setBroken(activeSrc)
            onBroken?.()
          }}
        />
      </>
    )
  if (activeSrc && broken !== activeSrc && type === 'video') {
    // The frame this tile drew before stands in until the video has it again: no skeleton on the way back to a session.
    const poster = peekVideoFrame(activeSrc)?.poster
    const videoLoaded = videoReadySrc === activeSrc
    return (
      <>
        {poster ? (
          // An image decodes with the frame that draws it; a video's own poster would come a frame later.
          <img data-loaded="" data-instant="" src={poster} alt="" decoding="sync" draggable={false} />
        ) : (
          !videoLoaded && <span className="attachment-tile-skeleton ui-skeleton" aria-hidden="true" />
        )}
        <video
          ref={videoRef}
          data-loaded={videoReadySrc === activeSrc ? '' : undefined}
          src={activeSrc}
          muted
          playsInline
          preload="metadata"
          tabIndex={-1}
          aria-hidden="true"
          onLoadedMetadata={event => {
            const video = event.currentTarget
            if (Number.isFinite(video.duration)) onDuration(video.duration)
            // The first frame, drawn once the browser has it.
            video.currentTime = Math.min(0.1, video.duration / 2 || 0)
          }}
          onLoadedData={() => setVideoReadySrc(activeSrc)}
          onSeeked={event => {
            // The frame the tile settles on, not the one at zero it may pass through.
            rememberVideoFrame(activeSrc, event.currentTarget)
            setVideoReadySrc(activeSrc)
          }}
          onError={() => {
            invalidateMediaUrl(activeSrc)
            setBroken(activeSrc)
            onBroken?.()
          }}
        />
      </>
    )
  }
  if (loading && !activeSrc && (type === 'image' || type === 'video')) {
    return <span className="attachment-tile-skeleton ui-skeleton" aria-hidden="true" />
  }
  const ext = extOf(name)
  return (
    <span className="attachment-tile-type">
      <Icon icon={GLYPH[type === 'file' && caption ? tileType({ name }) : type]} size={20} />
      {caption ? (
        <span className="attachment-tile-ext" data-caption="">
          {caption}
        </span>
      ) : (
        ext && ext.length <= 5 && <span className="attachment-tile-ext">{ext.toUpperCase()}</span>
      )}
    </span>
  )
}

/** The duration of a sound, read from its metadata only. */
function useAudioDuration(src: string | undefined, enabled: boolean, onDuration: (value: number) => void) {
  useEffect(() => {
    if (!src || !enabled) return
    const audio = new Audio()
    audio.preload = 'metadata'
    const done = () => Number.isFinite(audio.duration) && onDuration(audio.duration)
    audio.addEventListener('loadedmetadata', done)
    audio.src = src
    return () => {
      audio.removeEventListener('loadedmetadata', done)
      audio.removeAttribute('src')
      audio.load()
    }
  }, [src, enabled])
}

export interface AttachmentTileProps {
  name: string
  type: TileType
  /** Shown instead of the extension for a large file. */
  caption?: string
  /** The bytes as a URL the page may draw: an object URL of the draft, or the attachment's preview content. */
  src?: string
  /** Full-resolution fallback URL when `src` is a Host thumbnail. */
  fallbackSrc?: string
  /** Local draft object URL painted behind `<img>` while the Host preview handle loads. */
  placeholderSrc?: string
  /** Whether the tile is actively resolving its visual preview handle. */
  loading?: boolean
  /** Upload progress, 0–1, while it goes. */
  progress?: number
  /** Busy without a measurable progress (shrinking, retrieving). */
  busy?: boolean
  failed?: boolean
  /** On hover: size, and how it goes to the agent when that is not native. */
  title?: string
  /** The button that opens it; without it the tile only shows. */
  onOpen?(): void
  /** Fired when the drawn media fails to load so the caller may renew its handle once. */
  onBroken?(): void
  disabled?: boolean
  /** Its accessible name. */
  label: string
  /** The remove ×, on the tile's corner. */
  corner?: ReactNode
}

/** A compact square of the attachment itself (a picture, a video's first frame, a typed tile) with its name under it. */
export const AttachmentTile = forwardRef<HTMLButtonElement, AttachmentTileProps>(function AttachmentTile(
  {
    name,
    type,
    caption,
    src,
    fallbackSrc,
    placeholderSrc,
    loading,
    progress,
    busy,
    failed,
    title,
    onOpen,
    onBroken,
    disabled,
    label,
    corner,
  },
  ref,
) {
  const [read, setDuration] = useState<number>()
  // A video's length is known from the last time this tile was drawn, before its metadata is read again.
  const duration = read ?? (type === 'video' ? peekVideoFrame(src)?.duration : undefined)
  useAudioDuration(src, type === 'audio', setDuration)
  const { head, tail } = nameParts(name)
  const face = (
    <>
      <Media
        type={type}
        src={src}
        {...(fallbackSrc ? { fallbackSrc } : {})}
        {...(placeholderSrc ? { placeholderSrc } : {})}
        {...(loading ? { loading } : {})}
        name={name}
        caption={type === 'audio' && duration !== undefined ? durationText(duration) : caption}
        onDuration={setDuration}
        {...(onBroken ? { onBroken } : {})}
      />
      {type === 'video' && src && duration !== undefined && (
        <span className="attachment-tile-play" aria-hidden="true">
          <Icon icon={Play} size={12} />
        </span>
      )}
      {duration !== undefined && type === 'video' && <span className="attachment-tile-duration">{durationText(duration)}</span>}
      {(progress !== undefined || busy) && (
        <span className="attachment-tile-progress" aria-hidden="true">
          <span style={progress !== undefined && !busy ? { inlineSize: `${Math.round(progress * 100)}%` } : undefined} />
        </span>
      )}
    </>
  )
  return (
    <span className="attachment-tile" data-type={type} data-failed={failed ? '' : undefined} title={title}>
      {onOpen ? (
        <button ref={ref} type="button" className="attachment-tile-face" aria-label={label} disabled={disabled} onClick={onOpen}>
          {face}
        </button>
      ) : (
        <span className="attachment-tile-face" role="img" aria-label={label}>
          {face}
        </span>
      )}
      {corner}
      <span className="attachment-tile-name" aria-hidden="true">
        <span className="attachment-tile-head">
          <VisibleText text={head} />
        </span>
        {tail && (
          <span className="attachment-tile-tail">
            <VisibleText text={tail} />
          </span>
        )}
      </span>
    </span>
  )
})
