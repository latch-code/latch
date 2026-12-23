import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CloseGlyph, FolderOpenGlyph, IconButton, Modal, Spinner } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { drawableMedia, trustedMediaUrl, type ResolvedMedia } from '../preview/fileImages.ts'
import { invalidateMediaUrl } from '../preview/mediaCache.ts'
import { PicturePreview } from './PictureViewer.tsx'

const COPY = defineCopy(
  {
    files: '在文件中打开',
    close: '关闭',
    loading: '正在重新加载',
    failed: '无法播放，请检查文件或换个浏览器重试。',
  },
  {
    files: 'Open in Files',
    close: 'Close',
    loading: 'Reloading',
    failed: 'Could not play this file. Check the file or try another browser.',
  },
)

interface PreviewProps {
  media: ResolvedMedia
  name: string
  previewUrl?: string
  openInFiles?: () => void
  onClose: () => void
  refresh?: (signal: AbortSignal) => Promise<ResolvedMedia>
  /** A playing inline element, to hand off playback without two soundtracks. */
  source?: HTMLMediaElement
}

/** One selected file, using the same stage for a draft, a sent attachment and an authorized file reference. */
export function MediaPreview(props: PreviewProps) {
  const { name, previewUrl, openInFiles, onClose, refresh } = props
  const [retry, setRetry] = useState<ResolvedMedia | 'loading' | 'failed'>()
  const request = useRef<AbortController | null>(null)
  useLasting(() => () => request.current?.abort(), [])
  // A lapsed handle belongs to this preview. Keep the original tile and the playback position while replacing it.
  const media = typeof retry === 'object' ? retry : props.media
  const renew = () => {
    if (request.current || !refresh) return
    const controller = new AbortController()
    request.current = controller
    setRetry('loading')
    void refresh(controller.signal).then(
      next => {
        if (!controller.signal.aborted) setRetry(next.kind === media.kind && drawableMedia(next, location.href) ? next : 'failed')
      },
      () => {
        if (!controller.signal.aborted) setRetry('failed')
      },
    )
  }
  if (!drawableMedia(media, location.href)) return null
  return createPortal(
    media.kind === 'image' ? (
      <PicturePreview
        picture={{
          ...media,
          name,
          ...(media.name ? { fileName: media.name } : {}),
          ...(previewUrl && trustedMediaUrl(previewUrl, location.href) ? { previewUrl } : {}),
          download: media.download === true,
          ...(openInFiles ? { openInFiles } : {}),
          ...(refresh ? { renew } : {}),
          element: () => null,
        }}
        onClose={onClose}
      />
    ) : (
      <Playback {...props} media={media} retry={retry} renew={renew} />
    ),
    document.body,
  )
}

function Playback({
  media,
  name,
  source,
  openInFiles,
  onClose,
  refresh,
  renew,
  retry,
}: PreviewProps & {
  retry: ResolvedMedia | 'loading' | 'failed' | undefined
  renew: () => void
}) {
  const pressed = useRef(false)
  const player = useRef<HTMLMediaElement | null>(null)
  const position = useRef(source?.currentTime ?? 0)
  const [failed, setFailed] = useState(false)
  const ready = !failed && retry !== 'loading' && retry !== 'failed'
  useLayoutEffect(() => {
    const current = player.current
    if (!ready || !current) return undefined
    if (source) {
      source.pause()
      current.muted = source.muted
      current.volume = source.volume
      current.playbackRate = source.playbackRate
    }
    return () => {
      current.pause()
      if (source?.isConnected && Number.isFinite(source.duration) && current.readyState > 0)
        source.currentTime = Math.min(source.duration, current.currentTime)
    }
  }, [source, ready])
  const controls = {
    controls: true,
    autoPlay: true,
    'aria-label': name,
    controlsList: media.download ? '' : 'nodownload',
    ref: (node: HTMLMediaElement | null) => {
      player.current = node
    },
    onLoadedMetadata: ({ currentTarget }: { currentTarget: HTMLMediaElement }) => {
      if (position.current && Number.isFinite(currentTarget.duration))
        currentTarget.currentTime = Math.min(position.current, currentTarget.duration)
    },
    onError: ({ currentTarget }: { currentTarget: HTMLMediaElement }) => {
      invalidateMediaUrl(media.url)
      if (!refresh || retry) return setFailed(true)
      if (currentTarget.currentTime > 0) position.current = currentTarget.currentTime
      renew()
    },
  }
  return (
    <Modal label={name} onClose={onClose} className="picture-viewer attachment-preview">
      <div
        className="picture-viewer-frame"
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key === 'Escape') event.stopPropagation()
        }}>
        <div
          className="picture-viewer-stage attachment-preview-stage"
          data-media={media.kind}
          tabIndex={-1}
          data-autofocus=""
          onPointerDown={event => {
            pressed.current = event.target === event.currentTarget
          }}
          onClick={event => {
            if (pressed.current && event.target === event.currentTarget) onClose()
            pressed.current = false
          }}>
          {retry === 'loading' ? (
            <span className="media-preview-error">
              <Spinner label={COPY.loading} />
            </span>
          ) : !ready ? (
            <span className="media-preview-error" role="alert">
              {COPY.failed}
            </span>
          ) : media.kind === 'video' ? (
            <video key={media.url} className="attachment-preview-video-player" src={media.url} playsInline {...controls} />
          ) : (
            <audio key={media.url} className="attachment-preview-audio-player" src={media.url} {...controls} />
          )}
        </div>
        <div className="picture-viewer-actions">
          {openInFiles && (
            <IconButton
              label={COPY.files}
              icon={FolderOpenGlyph}
              size="md"
              onClick={() => {
                onClose()
                openInFiles()
              }}
            />
          )}
          <IconButton label={COPY.close} icon={CloseGlyph} size="md" data-layer-close="" onClick={onClose} />
        </div>
      </div>
    </Modal>
  )
}
