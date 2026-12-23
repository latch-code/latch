import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ATTACHMENT_FILE_BYTES, type AttachmentRef } from '@latch-code/protocol'
import { IconButton, ChevronLeftGlyph, ChevronRightGlyph } from '@latch-code/ui'
import { MediaPreview } from './MediaPreview.tsx'
import { FileSession } from './FileChip.tsx'
import { FileOpenContext } from '../preview/fileContext.ts'
import { ReplyViewport } from '../MessageContent.tsx'
import { AttachmentTile, tileType } from './AttachmentTile.tsx'
import { InlineMedia, inlineImageWidth } from './InlineMedia.tsx'
import { PictureGroup, useInPictureGroup, usePictureViewer } from './PictureViewer.tsx'
import { drawableMedia, type MediaKind, type ResolvedMedia } from '../preview/fileImages.ts'
import {
  invalidateAttachmentMedia,
  isImageLoaded,
  peekAttachmentMedia,
  peekLocalAttachmentPreview,
  preloadImage,
  resolveAttachmentMedia,
  type ResolvedAttachmentMedia,
} from '../preview/mediaCache.ts'
import { useSeen } from '../preview/viewportGate.ts'
import { defineCopy } from '../core/i18n.ts'
import { useApi } from '../core/hostScope.tsx'
import { formatSize } from '../format.ts'

const COPY = defineCopy(
  {
    attachments: '消息附件',
    back: '查看前面的附件',
    forward: '查看后面的附件',
  },
  {
    attachments: 'Message attachments',
    back: 'Earlier attachments',
    forward: 'Later attachments',
  },
)

const sizeText = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

/**
 * A stored attachment as a tile of the file itself. A picture, video or sound asks for its preview handle once the tile
 * nears the view (batched and cached in memory per authority) and draws from it; nothing that may hold a secret is drawn.
 * The file pane is a secondary action for playable media.
 */
export function MessageAttachment({
  attachment,
  inline = false,
  sessionId: sourceSessionId,
  queued = false,
  corner,
  stripSeen,
}: {
  attachment: AttachmentRef
  inline?: boolean
  sessionId?: string
  queued?: boolean
  corner?: ReactNode
  stripSeen?: boolean
}) {
  const api = useApi()
  const fileSession = useContext(FileSession),
    open = useContext(FileOpenContext),
    viewport = useContext(ReplyViewport)
  const sessionId = sourceSessionId ?? fileSession?.id
  const anchor = useRef<HTMLElement>(null)
  const type = tileType(attachment)
  const largeFile = attachment.size > ATTACHMENT_FILE_BYTES
  const size = largeFile ? formatSize(attachment.size) : sizeText(attachment.size)
  const drawn = type === 'image' || type === 'video' || type === 'audio'
  const key = `${sessionId ?? ''}\n${attachment.id}\n${attachment.sha256}`
  const [media, setMedia] = useState<{ key: string; resolved: ResolvedAttachmentMedia }>()
  const [failed, setFailed] = useState<string>()
  // Its preview handle lapses (10 minutes): the first failure asks the Host once more and resumes where playback stood.
  const [retry, setRetry] = useState<{ key: string; at?: number }>()
  const [playing, setPlaying] = useState<{ key: string; value: ResolvedMedia }>()
  const visible = useSeen(anchor, viewport)
  // Resolve a strip's handles together for keyboard navigation. The tiles still load bytes only when visible.
  const seen = visible || stripSeen
  const cached =
    !queued && drawn && sessionId && open && retry?.key !== key
      ? peekAttachmentMedia(api, sessionId, attachment.id, attachment.sha256)
      : undefined
  const resolved = failed === key ? undefined : media?.key === key ? media.resolved : cached && cached !== 'failed' ? cached : undefined
  const localSrc =
    drawn && !inline && failed !== key ? peekLocalAttachmentPreview(api, attachment.id, attachment.sha256, sessionId) : undefined
  const picture = type === 'image' ? (resolved ? resolved.url : localSrc) : undefined
  const needsResolve = drawn && !!sessionId && !!open && !resolved && failed !== key && cached !== 'failed'

  useEffect(() => {
    const again = retry?.key === key
    if (!needsResolve || !sessionId || (!seen && !again && !localSrc)) return
    const controller = new AbortController()
    void resolveAttachmentMedia(api, sessionId, attachment, type, controller.signal, { force: again, queued })
      .then(found => {
        if (!controller.signal.aborted) {
          setFailed(undefined)
          setMedia({ key, resolved: found })
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(key)
      })
    return () => {
      controller.abort()
    }
  }, [needsResolve, seen, localSrc, key, sessionId, attachment, type, retry, queued, api])

  const openPane = () => {
    if (sessionId) open?.({ sessionId, reference: attachment.name, attachmentId: attachment.id })
  }
  const renewHandle = (at?: number) => {
    if (sessionId && !queued) invalidateAttachmentMedia(api, sessionId, attachment.id, attachment.sha256)
    setMedia(undefined)
    if (retry?.key === key) setFailed(key)
    else setRetry({ key, ...(at ? { at } : {}) })
  }
  const refresh =
    sessionId && open && drawn
      ? (signal: AbortSignal) => resolveAttachmentMedia(api, sessionId, attachment, type, signal, { force: true, queued })
      : undefined
  // An agent's picture, video or sound is drawn in its reply at its own size, as media a reply links to is; until the
  // Host answers, it holds its place with a calm breathing skeleton, and what cannot be drawn is the tile.
  const drawnInline = inline && drawn && failed !== key && cached !== 'failed' && !!sessionId && !!open
  const width = resolved?.width ?? attachment.width
  const height = resolved?.height ?? attachment.height
  const shown: ResolvedMedia | undefined =
    drawnInline && resolved
      ? {
          kind: type as MediaKind,
          url: resolved.url,
          name: attachment.name,
          size: resolved.size,
          download: resolved.download,
          ...(type === 'image' && width && height ? { width, height } : {}),
        }
      : undefined
  const here = typeof location === 'undefined' ? 'http://localhost/' : location.href
  const asMedia = !!shown && drawableMedia(shown, here)
  const holding = drawnInline && !shown
  // A sent picture drawn on its tile is shown large over the page the same way.
  const previewUrl =
    resolved?.thumbUrl && (localSrc === undefined || isImageLoaded(resolved.thumbUrl))
      ? resolved.thumbUrl
      : localSrc && localSrc !== picture
        ? localSrc
        : resolved?.thumbUrl
  const large = usePictureViewer(
    picture && !asMedia && !holding
      ? {
          url: picture,
          ...(previewUrl ? { previewUrl } : {}),
          name: attachment.name,
          fileName: attachment.name,
          ...(width && height ? { width, height } : {}),
          download: resolved ? resolved.download === true : false,
          ...(sessionId && open ? { openInFiles: openPane } : {}),
          ...(resolved ? { renew: () => renewHandle() } : {}),
          element: () => anchor.current,
        }
      : undefined,
  )
  if (drawnInline) {
    if (shown && asMedia)
      return (
        <div className="message-attachment-media" data-type={type}>
          <InlineMedia
            media={shown}
            label={attachment.name}
            onFail={at => renewHandle(at)}
            {...(retry?.key === key && retry.at ? { startAt: retry.at } : {})}
            openInFiles={openPane}
            {...(refresh ? { refresh } : {})}
          />
        </div>
      )
    if (holding) {
      const hasDimensions = type === 'image' && !!(attachment.width && attachment.height)
      return (
        <div className="message-attachment-media" data-type={type}>
          <span
            ref={anchor as RefObject<HTMLSpanElement>}
            className={`inline-media inline-media-frame ui-skeleton${type === 'image' && !hasDimensions ? ' inline-media-pending' : ''}`}
            data-type={type}
            {...(hasDimensions
              ? {
                  style: {
                    maxWidth: inlineImageWidth(attachment.width!, attachment.height!),
                    aspectRatio: `${attachment.width} / ${attachment.height}`,
                  },
                }
              : {})}
          />
        </div>
      )
    }
  }
  const tileLoading = drawn && !!sessionId && !!open && failed !== key && cached !== 'failed' && !resolved && !localSrc
  const tileSrc = resolved ? (type === 'image' && resolved.thumbUrl ? resolved.thumbUrl : resolved.url) : localSrc
  const tileFallback = resolved && type === 'image' && resolved.thumbUrl ? resolved.url : undefined
  const tilePlaceholder = resolved && type === 'image' && localSrc && localSrc !== tileSrc ? localSrc : undefined
  const playable = type === 'video' || type === 'audio'
  const canOpen = !tileLoading && Boolean(tileSrc || (sessionId && open))
  const warmLarge = picture && tileSrc !== picture ? () => preloadImage(picture) : undefined
  return (
    <div
      className={corner ? 'attachment-draft' : 'message-attachment'}
      data-state={corner ? 'ready' : undefined}
      data-type={type}
      onPointerEnter={warmLarge}
      onFocus={warmLarge}>
      <AttachmentTile
        ref={anchor as RefObject<HTMLButtonElement>}
        name={attachment.name}
        type={type}
        caption={largeFile ? size : undefined}
        {...(tileSrc && (!playable || visible) ? { src: tileSrc } : {})}
        {...(tileFallback ? { fallbackSrc: tileFallback } : {})}
        {...(tilePlaceholder ? { placeholderSrc: tilePlaceholder } : {})}
        loading={tileLoading}
        label={`${attachment.name} ${size}`}
        title={`${attachment.name} · ${size}`}
        disabled={!canOpen}
        corner={corner}
        onBroken={() => renewHandle()}
        onOpen={() => {
          if (picture) large.open()
          else if (playable && tileSrc) setPlaying({ key, value: resolved ?? { kind: type, url: tileSrc } })
          else openPane()
        }}
      />
      {playing?.key === key && playable && (
        <MediaPreview
          media={playing.value}
          name={attachment.name}
          onClose={() => setPlaying(undefined)}
          {...(refresh ? { openInFiles: openPane, refresh } : {})}
        />
      )}
      {large.viewer}
      {large.menu}
    </div>
  )
}

/**
 * A message's attachments. What a person sent is a row of tiles; what an agent or a tool made (`output`) is mostly
 * pictures to look at, drawn larger and without their generated names.
 */
export function MessageAttachments({
  attachments,
  output = false,
  inline = false,
}: {
  attachments?: AttachmentRef[]
  output?: boolean
  /** An agent's reply: its pictures, videos and sounds drawn at their own size rather than as tiles. */
  inline?: boolean
}) {
  const grouped = useInPictureGroup()
  if (!attachments?.length) return null
  const strip =
    !inline
    && attachments.length > 1
    && attachments.every(ref => {
      const kind = tileType(ref)
      return kind === 'image' || kind === 'video' || kind === 'audio'
    })
  const list = strip ? (
    <AttachmentStrip attachments={attachments} output={output} />
  ) : (
    <div
      className="message-attachments"
      data-output={output ? '' : undefined}
      data-inline={inline ? '' : undefined}
      aria-label={COPY.attachments}>
      {attachments.map(ref => (
        <MessageAttachment key={ref.id} attachment={ref} inline={inline} />
      ))}
    </div>
  )
  // An agent's pictures step with the rest of its turn's; what a person sent is looked through on its own.
  return inline && grouped ? list : <PictureGroup>{list}</PictureGroup>
}

/** Only the strip scrolls. A wheel or vertical swipe is left to the transcript. */
function AttachmentStrip({ attachments, output }: { attachments: AttachmentRef[]; output: boolean }) {
  const row = useRef<HTMLDivElement>(null)
  const seen = useSeen(row)
  const [edges, setEdges] = useState({ before: false, after: false })
  useLayoutEffect(() => {
    if (!seen) return undefined
    const element = row.current!
    const measure = () => {
      const before = element.scrollLeft > 1
      const after = element.scrollWidth - element.clientWidth - element.scrollLeft > 1
      setEdges(last => (last.before === before && last.after === after ? last : { before, after }))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    observer.observe(element.firstElementChild!)
    element.addEventListener('scroll', measure, { passive: true })
    return () => {
      observer.disconnect()
      element.removeEventListener('scroll', measure)
    }
  }, [seen, attachments.length])
  const move = (direction: number) => {
    const element = row.current!
    element.scrollBy({ left: direction * element.clientWidth * 0.8 })
  }
  return (
    <div className="attachment-strip" data-before={edges.before ? '' : undefined} data-after={edges.after ? '' : undefined}>
      <div
        ref={row}
        className="message-attachments"
        data-output={output ? '' : undefined}
        data-strip=""
        role="group"
        aria-label={COPY.attachments}
        onKeyDown={event => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          const tiles = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button.attachment-tile-face:enabled'))
          const index = tiles.findIndex(tile => tile === event.target)
          if (index < 0) return
          event.preventDefault()
          event.stopPropagation()
          tiles[index + (event.key === 'ArrowRight' ? 1 : -1)]?.focus()
        }}>
        {attachments.map(ref => (
          <MessageAttachment key={ref.id} attachment={ref} stripSeen={seen} />
        ))}
      </div>
      {edges.before && (
        <IconButton label={COPY.back} className="attachment-strip-back" icon={ChevronLeftGlyph} size="sm" onClick={() => move(-1)} />
      )}
      {edges.after && (
        <IconButton label={COPY.forward} className="attachment-strip-forward" icon={ChevronRightGlyph} size="sm" onClick={() => move(1)} />
      )}
    </div>
  )
}
