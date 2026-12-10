import { useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { AttachmentRef } from '@latch-code/protocol'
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
  resolveAttachmentMedia,
  type ResolvedAttachmentMedia,
} from '../preview/mediaCache.ts'
import { useSeen } from '../preview/viewportGate.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    attachments: '消息附件',
  },
  {
    attachments: 'Message attachments',
  },
)

const sizeText = (bytes: number) =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

/**
 * A stored attachment as a tile of the file itself. A picture, video or sound asks for its preview handle once the tile
 * nears the view (batched and cached in memory per authority) and draws from it; nothing that may hold a secret is drawn.
 * Pressing a drawn picture shows it large over the page, from where it can open in the file pane; anything else opens
 * the file pane.
 */
export function MessageAttachment({
  attachment,
  inline = false,
  sessionId: sourceSessionId,
  corner,
}: {
  attachment: AttachmentRef
  inline?: boolean
  sessionId?: string
  corner?: ReactNode
}) {
  const fileSession = useContext(FileSession),
    open = useContext(FileOpenContext),
    viewport = useContext(ReplyViewport)
  const sessionId = sourceSessionId ?? fileSession?.id
  const anchor = useRef<HTMLElement>(null)
  const type = tileType(attachment)
  const drawn = type === 'image' || type === 'video' || type === 'audio'
  const key = `${sessionId ?? ''}\n${attachment.id}\n${attachment.sha256}`
  const [media, setMedia] = useState<{ key: string; resolved: ResolvedAttachmentMedia }>()
  const [failed, setFailed] = useState<string>()
  // Its preview handle lapses (10 minutes): the first failure asks the Host once more and resumes where playback stood.
  const [retry, setRetry] = useState<{ key: string; at?: number }>()
  const seen = useSeen(anchor, viewport)
  const cached =
    drawn && sessionId && open && retry?.key !== key ? peekAttachmentMedia(sessionId, attachment.id, attachment.sha256) : undefined
  const resolved = failed === key ? undefined : media?.key === key ? media.resolved : cached && cached !== 'failed' ? cached : undefined
  const localSrc = drawn && !inline && failed !== key ? peekLocalAttachmentPreview(attachment.id, attachment.sha256, sessionId) : undefined
  const picture = type === 'image' ? (resolved ? resolved.url : localSrc) : undefined
  const needsResolve = drawn && !!sessionId && !!open && (retry?.key === key || (!resolved && failed !== key && cached !== 'failed'))

  useEffect(() => {
    const again = retry?.key === key
    if (!needsResolve || !sessionId || (!seen && !again && !localSrc)) return
    const controller = new AbortController()
    void resolveAttachmentMedia(sessionId, attachment, type as MediaKind, controller.signal, again ? { force: true } : undefined)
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
  }, [needsResolve, seen, localSrc, key, sessionId, attachment, type, retry])

  const openPane = () => {
    if (sessionId) open?.({ sessionId, reference: attachment.name, attachmentId: attachment.id })
  }
  const renewHandle = (at?: number) => {
    if (sessionId) invalidateAttachmentMedia(sessionId, attachment.id, attachment.sha256)
    setMedia(undefined)
    if (retry?.key === key) setFailed(key)
    else setRetry({ key, ...(at ? { at } : {}) })
  }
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
            {...(type === 'image' ? { openInFiles: openPane } : {})}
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
  const canOpen = Boolean(picture || (sessionId && open))
  return (
    <div className={corner ? 'attachment-draft' : 'message-attachment'} data-state={corner ? 'ready' : undefined} data-type={type}>
      <AttachmentTile
        ref={anchor as RefObject<HTMLButtonElement>}
        name={attachment.name}
        type={type}
        {...(tileSrc ? { src: tileSrc } : {})}
        {...(tileFallback ? { fallbackSrc: tileFallback } : {})}
        {...(tilePlaceholder ? { placeholderSrc: tilePlaceholder } : {})}
        loading={tileLoading}
        label={`${attachment.name} ${sizeText(attachment.size)}`}
        title={`${attachment.name} · ${sizeText(attachment.size)}`}
        disabled={!canOpen}
        corner={corner}
        onBroken={() => renewHandle()}
        onOpen={() => {
          // A picture is looked at where it is, large; any other file opens in the file pane.
          if (picture) large.open()
          else openPane()
        }}
      />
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
  const list = (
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
