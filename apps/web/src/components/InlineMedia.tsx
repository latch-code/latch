import { useLayoutEffect, useRef, useState } from 'react'
import { IconButton } from '@latch-code/ui'
import { Maximize2 } from 'lucide-react'
import { MediaPreview } from './MediaPreview.tsx'
import type { ResolvedMedia } from '../preview/fileImages.ts'
import { invalidateMediaUrl, isImageLoaded, markImageLoaded, unmarkImageLoaded, useMediaLoadSlot } from '../preview/mediaCache.ts'
import { defineCopy } from '../core/i18n.ts'
import { usePictureViewer } from './PictureViewer.tsx'

const COPY = defineCopy(
  {
    expand: (name: string) => `放大播放：${name}`,
    open: (name: string) => `预览图片：${name}`,
    image: '图片',
    video: '视频',
    audio: '音频',
  },
  {
    expand: (name: string) => `Expand player: ${name}`,
    open: (name: string) => `Preview image: ${name}`,
    image: 'Image',
    video: 'Video',
    audio: 'Audio',
  },
)

/** The tallest an inline picture is drawn; a portrait one is narrowed to keep its shape, never cropped. */
const IMAGE_MAX_HEIGHT = 320

/** Width cap that keeps a picture of this shape within the height cap, never wider than the reply column. */
export function inlineImageWidth(width: number, height: number): string {
  return `min(100%, ${Math.max(1, Math.min(width, Math.round((IMAGE_MAX_HEIGHT * width) / height)))}px)`
}

/**
 * A picture, video or sound in a reply, drawn from a handle the Host authorized. Its size is reserved from the Host's
 * metadata before the bytes arrive. A picture is looked at large over the page when pressed (with its turn's other pictures
 * a step away), and in the file pane only from there; its context gesture offers 复制图片 and 保存图片. Video and sound
 * keep the browser's own controls. `onFail`
 * lets the caller fall back to its chip when the bytes cannot be drawn.
 */
export function InlineMedia({
  media,
  label,
  openInFiles,
  onFail,
  refresh,
  startAt,
}: {
  media: ResolvedMedia
  label: string
  /** The viewer's 在文件中打开, where the file pane can open this picture. */
  openInFiles?: () => void
  /** The bytes could not be read; for video and sound, where playback stood. */
  onFail?: (position?: number) => void
  refresh?: (signal: AbortSignal) => Promise<ResolvedMedia>
  /** Where a video or sound resumes after its handle was renewed. */
  startAt?: number
}) {
  const name = label || COPY[media.kind]
  const button = useRef<HTMLButtonElement>(null)
  const [player, setPlayer] = useState<HTMLMediaElement>()
  const imageRef = useRef<HTMLImageElement>(null)
  const isImage = media.kind === 'image'
  const cachedReady = isImage && (typeof window === 'undefined' || isImageLoaded(media.url))
  const [loadedUrl, setLoadedUrl] = useState<string | undefined>(cachedReady ? media.url : undefined)
  const [videoReadyUrl, setVideoReadyUrl] = useState<string>()
  const loaded = cachedReady || loadedUrl === media.url
  // This element has the picture, which a URL loaded before does not say: an element made anew (a session opened again)
  // is empty until it has decoded, and its box is held for it until then.
  const [drawnUrl, setDrawnUrl] = useState<string>()
  const drawn = drawnUrl === media.url
  const { src: imageSrc, done } = useMediaLoadSlot(isImage ? media.url : undefined, loaded, imageRef)
  const ready = Boolean(imageSrc) && drawn
  const hideSkeleton = Boolean(imageSrc) && loaded

  useLayoutEffect(() => {
    if (!isImage || drawn || !imageSrc) return
    const element = imageRef.current
    if (element?.complete && element.naturalWidth > 0) {
      markImageLoaded(media.url)
      done()
      setLoadedUrl(media.url)
      setDrawnUrl(media.url)
    }
  }, [isImage, drawn, imageSrc, media.url, done])

  const { open, viewer, menu } = usePictureViewer(
    isImage
      ? {
          url: media.url,
          name,
          ...(media.name ? { fileName: media.name } : {}),
          ...(media.width && media.height ? { width: media.width, height: media.height } : {}),
          download: media.download === true,
          ...(openInFiles ? { openInFiles } : {}),
          ...(onFail ? { renew: () => onFail() } : {}),
          element: () => button.current,
        }
      : undefined,
  )
  if (media.kind === 'video' || media.kind === 'audio') {
    const events = {
      onError: (event: { currentTarget: HTMLMediaElement }) => {
        invalidateMediaUrl(media.url)
        onFail?.(event.currentTarget.currentTime)
      },
      onLoadedMetadata: (event: { currentTarget: HTMLMediaElement }) => {
        const node = event.currentTarget
        if (media.kind === 'video') setVideoReadyUrl(media.url)
        if (startAt && Number.isFinite(node.duration)) node.currentTime = Math.min(startAt, node.duration)
      },
    }
    return (
      <span className="inline-media inline-player" data-kind={media.kind}>
        {media.kind === 'video' ? (
          <video
            className={`inline-media inline-media-video${videoReadyUrl === media.url ? '' : ' ui-skeleton'}`}
            src={media.url}
            controls
            preload="metadata"
            playsInline
            aria-label={name}
            {...events}
          />
        ) : (
          <audio className="inline-media inline-media-audio" src={media.url} controls preload="metadata" aria-label={name} {...events} />
        )}
        <IconButton
          className="inline-player-expand"
          icon={Maximize2}
          label={COPY.expand(name)}
          size="md"
          aria-haspopup="dialog"
          onClick={event => {
            const element = event.currentTarget.parentElement?.querySelector<HTMLMediaElement>('audio, video')
            if (element) setPlayer(element)
          }}
        />
        {player && (
          <MediaPreview
            media={media}
            name={name}
            source={player}
            onClose={() => setPlayer(undefined)}
            {...(openInFiles ? { openInFiles } : {})}
            {...(refresh ? { refresh } : {})}
          />
        )}
      </span>
    )
  }
  const picture = (
    <img
      ref={imageRef}
      className="inline-media-image"
      data-loaded={ready ? '' : undefined}
      data-instant={cachedReady ? '' : undefined}
      src={imageSrc}
      alt={name}
      width={media.width}
      height={media.height}
      loading={loaded ? 'lazy' : 'eager'}
      decoding="async"
      onLoad={() => {
        markImageLoaded(media.url)
        done()
        setLoadedUrl(media.url)
        setDrawnUrl(media.url)
      }}
      onError={() => {
        unmarkImageLoaded(media.url)
        invalidateMediaUrl(media.url)
        done()
        onFail?.()
      }}
    />
  )
  const style =
    media.width && media.height
      ? {
          maxWidth: inlineImageWidth(media.width, media.height),
          ...(!ready ? { aspectRatio: `${media.width} / ${media.height}` } : {}),
        }
      : undefined
  return (
    <>
      <button
        ref={button}
        type="button"
        className="inline-media inline-media-open"
        data-loading={!ready ? '' : undefined}
        style={style}
        aria-label={COPY.open(name)}
        aria-haspopup="dialog"
        onClick={open}>
        {!hideSkeleton && <span className="inline-media-skeleton ui-skeleton" aria-hidden="true" />}
        {picture}
      </button>
      {viewer}
      {menu}
    </>
  )
}
