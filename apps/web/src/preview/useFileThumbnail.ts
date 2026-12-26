import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from 'react'
import { useApi } from '../core/hostScope.tsx'
import {
  invalidateFileMedia,
  isImageLoaded,
  markImageLoaded,
  peekFileMediaThumb,
  resolveFileImageCached,
  unmarkImageLoaded,
  useMediaLoadSlot,
} from './mediaCache.ts'
import { useSeen } from './viewportGate.ts'

export interface FileThumbnailState {
  anchorRef: RefObject<HTMLSpanElement | null>
  resolved: { width: number; height: number } | undefined
  failed: boolean
  ready: boolean
  imgProps: ComponentProps<'img'> & { 'data-loaded'?: ''; 'data-instant'?: '' }
}

/**
 * Shared lifecycle for session file image thumbnails (inline `ProducedFiles` rows and `GeneratedFilesPanel` tiles).
 *
 * - Defers Host handle resolution and concurrency-slot acquisition until `enabled && active` and near the scrollport.
 * - Releases in-flight load slots immediately if folded mid-download, while keeping already-loaded (or memory-cached
 *   once opened) `src` bindings intact across `<Collapse>` exit animations and re-expansions so `no-store` handles are
 *   neither stripped mid-transition nor re-fetched from the Host.
 * - Enforces the DOM invariant that `data-loaded` (`opacity: 1`) is set only while `src` is live on the `<img>`.
 */
export function useFileThumbnail({
  sessionId,
  root,
  path,
  enabled = true,
  active = true,
}: {
  sessionId: string | undefined
  root: string
  path: string
  enabled?: boolean
  active?: boolean
}): FileThumbnailState {
  const api = useApi()
  const anchorRef = useRef<HTMLSpanElement>(null)
  const imgRef = useRef<HTMLImageElement>(null)
  const key = `${api.scope}\n${sessionId ?? ''}\n${root}\n${path}`
  const [value, setValue] = useState<{ key: string; url: string; thumbUrl?: string; width: number; height: number }>()
  const [fallbackKey, setFallbackKey] = useState('')
  const [loadedSrc, setLoadedSrc] = useState<string>()
  const [failureKey, setFailureKey] = useState('')
  const [openedKey, setOpenedKey] = useState('')
  if (enabled && active && openedKey !== key) setOpenedKey(key)

  const seen = useSeen(anchorRef)
  const failed = failureKey === key
  const cached = enabled && sessionId ? peekFileMediaThumb(api, sessionId, path, root, 360) : undefined
  const resolved = value?.key === key ? value : cached ? { key, ...cached } : undefined
  const displaySrc = resolved ? (fallbackKey === key || !resolved.thumbUrl ? resolved.url : resolved.thumbUrl) : undefined
  const cachedReady = !!displaySrc && (typeof window === 'undefined' || isImageLoaded(displaySrc))
  const elementLoaded = !!displaySrc && loadedSrc === displaySrc
  const loaded = cachedReady || elementLoaded
  const retain = active || elementLoaded || (openedKey === key && cachedReady)
  const { src: imageSrc, done } = useMediaLoadSlot(enabled && retain && !failed ? displaySrc : undefined, loaded, imgRef)
  const ready = Boolean(imageSrc) && loaded

  useEffect(() => {
    if (!enabled || !active || !sessionId || !seen || resolved || failed) return
    const controller = new AbortController()
    void resolveFileImageCached(api, sessionId, path, root, controller.signal, { thumbMax: 360 }).then(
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
  }, [api, enabled, active, seen, resolved, failed, key, sessionId, path, root])

  useLayoutEffect(() => {
    if (!imageSrc || elementLoaded) return
    const element = imgRef.current
    if (element?.complete && element.naturalWidth > 0) {
      markImageLoaded(imageSrc)
      done()
      setLoadedSrc(imageSrc)
    }
  }, [elementLoaded, imageSrc, done])

  return {
    anchorRef,
    resolved: resolved ? { width: resolved.width, height: resolved.height } : undefined,
    failed,
    ready,
    imgProps: {
      ref: imgRef,
      ...(ready ? { 'data-loaded': '' } : {}),
      ...(cachedReady ? { 'data-instant': '' } : {}),
      ...(imageSrc !== undefined ? { src: imageSrc } : {}),
      alt: '',
      ...(resolved ? { width: resolved.width, height: resolved.height } : {}),
      loading: elementLoaded ? 'lazy' : 'eager',
      decoding: cachedReady ? 'sync' : 'async',
      onLoad: () => {
        if (!imageSrc) return
        markImageLoaded(imageSrc)
        done()
        setLoadedSrc(imageSrc)
      },
      onError: () => {
        if (!imageSrc) return
        unmarkImageLoaded(imageSrc)
        done()
        if (resolved?.thumbUrl && fallbackKey !== key) {
          setFallbackKey(key)
          return
        }
        if (sessionId) invalidateFileMedia(api, sessionId, path, root)
        setFailureKey(key)
      },
    },
  }
}
