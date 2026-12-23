import { isFileMetadata, type FileContext } from '@latch-code/protocol'
import type { HostApi } from '../core/api.ts'
import { fileContextBody, fileRoute } from './fileContext.ts'
import { DRAWING_LIMITS } from './diagram-svg.ts'

export type MediaKind = 'image' | 'video' | 'audio'

/** A picture, video or sound drawn from an authorized, same-origin handle. */
export interface ResolvedMedia {
  kind: MediaKind
  url: string
  width?: number
  height?: number
  /** The file's own name, for a download. */
  name?: string
  /** The file's size in bytes, as the Host reports it. */
  size?: number
  /** The Host lets this device download the file. */
  download?: boolean
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp'])
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'webm'])
const AUDIO_EXTENSIONS = new Set(['mp3', 'm4a', 'wav', 'aac', 'flac', 'ogg', 'oga', 'opus'])

/**
 * What a reference's extension suggests it is, only to decide whether asking the Host is worth it: the Host's answer,
 * from the file's own bytes, decides what is drawn.
 */
export function mediaTypeOf(reference: string): MediaKind | undefined {
  const name = reference.split(/[\\/]/u).at(-1) ?? ''
  const dot = name.lastIndexOf('.')
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
  return IMAGE_EXTENSIONS.has(ext) ? 'image' : VIDEO_EXTENSIONS.has(ext) ? 'video' : AUDIO_EXTENSIONS.has(ext) ? 'audio' : undefined
}

/**
 * A media URL the page may draw: a blob of this page, or a file handle of this Host (`/link/api/files/<22>`, optionally
 * bound to a version with `?v=`), or an attachment's content handle. Nothing else, whatever a resolver answers.
 */
export function trustedMediaUrl(value: string, here: string): boolean {
  if (value.length > 4096) return false
  let url: URL, page: URL
  try {
    url = new URL(value, here)
    page = new URL(here)
  } catch {
    return false
  }
  if (url.protocol === 'blob:') return url.origin === page.origin
  return (
    url.protocol === page.protocol
    && url.host === page.host
    && !url.hash
    && ((/^\/link\/(?:hosts\/[a-z2-7]{52}\/)?api\/files\/[A-Za-z0-9_-]{22}$/u.test(url.pathname)
      && (!url.search
        || /^\?(?:v=[a-f0-9]{32}(?:&variant=thumb&max=(?:360|960|1600))?|variant=thumb&max=(?:360|960|1600))$/u.test(url.search)))
      || (/^\/link\/(?:hosts\/[a-z2-7]{52}\/)?api\/attachments\/[A-Za-z0-9_-]{22}\/content$/u.test(url.pathname)
        && (!url.search || /^\?variant=thumb&max=(?:360|960|1600)$/u.test(url.search))))
  )
}

export type ThumbnailMax = 360 | 960 | 1600

/** Minimum byte size or pixel edge where requesting a Host JPEG thumbnail beats transferring the full original. */
const THUMB_MIN_BYTES = 128 * 1024
const THUMB_MAX_SOURCE_BYTES = 8 * 1024 * 1024
const THUMB_MIN_EDGE = 960

/**
 * Returns a Host thumbnail URL (`?variant=thumb&max=...`) when the picture is large enough to benefit from downscaling
 * and is not an animated GIF or SVG. Returns `undefined` when the original should be drawn directly.
 */
export function thumbnailUrlFor(
  url: string,
  meta: { mime?: string; name?: string; size?: number; width?: number; height?: number; max: ThumbnailMax },
): string | undefined {
  const mime = meta.mime?.toLowerCase() ?? ''
  if (mime === 'image/gif' || mime === 'image/svg+xml' || /\.gif$/iu.test(meta.name ?? '')) return undefined
  if (meta.size !== undefined && meta.size > THUMB_MAX_SOURCE_BYTES) return undefined
  const largeBytes = meta.size !== undefined && meta.size > THUMB_MIN_BYTES
  const largePixels = Math.max(meta.width ?? 0, meta.height ?? 0) > THUMB_MIN_EDGE
  if (!largeBytes && !largePixels) return undefined
  if (/^\/link\/(?:hosts\/[a-z2-7]{52}\/)?api\/files\/[A-Za-z0-9_-]{22}\?v=[a-f0-9]{32}$/u.test(url))
    return `${url}&variant=thumb&max=${meta.max}`
  if (/^\/link\/(?:hosts\/[a-z2-7]{52}\/)?api\/attachments\/[A-Za-z0-9_-]{22}\/content$/u.test(url))
    return `${url}?variant=thumb&max=${meta.max}`
  return undefined
}

const dimension = (value: number | undefined) => value === undefined || (Number.isFinite(value) && value > 0 && value <= 40_000)

/** Whether a resolver's answer may be drawn: a trusted URL and sane dimensions. */
export function drawableMedia(value: ResolvedMedia, here: string): boolean {
  return (
    ['image', 'video', 'audio'].includes(value.kind)
    && trustedMediaUrl(value.url, here)
    && dimension(value.width)
    && dimension(value.height)
    && (value.kind !== 'image' || (value.width !== undefined && value.height !== undefined))
  )
}

/**
 * The Host's answer for one reference as media to draw, or why not. Only a regular file the Host would preview, that
 * may not hold a secret, whose bytes say picture, video or sound and are served with that type; a picture needs its
 * size from its header and a bounded pixel count. Anything else stays a path chip.
 */
export function mediaFromAnswer(api: HostApi, answer: { status?: string; file?: unknown } | undefined): ResolvedMedia | undefined {
  const file = answer?.file
  if (answer?.status !== 'ok' || !isFileMetadata(file) || file.secret || !file.actions.preview || file.size > file.limit) return undefined
  const url = api.url(`files/${file.handle}?v=${file.etag.slice(1, -1)}`)
  if (file.kind === 'image') {
    if (
      !file.mime.startsWith('image/')
      || !file.width
      || !file.height
      || file.width > 40_000
      || file.height > 40_000
      || file.width * file.height > 50_000_000
    )
      return undefined
    return {
      kind: 'image',
      url,
      width: file.width,
      height: file.height,
      name: file.name,
      size: file.size,
      download: file.actions.download,
    }
  }
  if (file.kind === 'video' && file.mime.startsWith('video/')) return { kind: 'video', url }
  if (file.kind === 'audio' && file.mime.startsWith('audio/')) return { kind: 'audio', url }
  return undefined
}

/**
 * The bytes behind a media URL the page may draw, read through the same authorized handle (a file handle bound to its
 * version, or an attachment's content handle), for a download. Anything else, a URL of another Host than `api` included,
 * is refused before a request is made.
 */
export function mediaBytes(api: HostApi, url: string, here: string, signal?: AbortSignal): Promise<ArrayBuffer> {
  if (!trustedMediaUrl(url, here)) return Promise.reject(new Error('media-unavailable'))
  const { pathname, search } = new URL(url, here)
  const base = api.url('')
  if (!pathname.startsWith(base)) return Promise.reject(new Error('media-unavailable'))
  const path = pathname.slice(base.length)
  const attachment = /^attachments\/([A-Za-z0-9_-]{22})\/content$/u.exec(path)
  if (attachment) return api.fileBytes(attachment[1]!, undefined, undefined, signal, undefined, 'attachment')
  const file = /^files\/([A-Za-z0-9_-]{22})$/u.exec(path)
  if (!file) return Promise.reject(new Error('media-unavailable'))
  const rawVersion = new URLSearchParams(search).get('v')
  const version = rawVersion && /^[a-f0-9]{32}$/u.test(rawVersion) ? rawVersion : undefined
  return api.fileBytes(file[1]!, undefined, undefined, signal, version ? `"${version}"` : undefined)
}

/**
 * A picture's bytes, for copying or saving: a blob this page made (a draft) is read as it is; anything else only through
 * the authorized handle it is drawn from (`mediaBytes`).
 */
export async function pictureBlob(api: HostApi, url: string, here: string, signal?: AbortSignal): Promise<Blob> {
  if (!trustedMediaUrl(url, here)) throw new Error('media-unavailable')
  if (new URL(url, here).protocol === 'blob:') return (await fetch(url, signal ? { signal } : {})).blob()
  return new Blob([await mediaBytes(api, url, here, signal)])
}

/** The picture as PNG, the one picture type every clipboard takes. */
export async function pngBlob(picture: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(picture)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('picture-unavailable')
    context.drawImage(bitmap, 0, 0)
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('picture-unavailable'))), 'image/png')
    })
  } finally {
    bitmap.close()
  }
}

/** Resolve a reference as media through the same session authorization as a clicked file reference. */
export async function resolveFileMedia(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId: string | undefined,
  signal: AbortSignal,
): Promise<ResolvedMedia> {
  const context: FileContext = typeof scope === 'string' ? { kind: 'session', sessionId: scope } : scope
  const result = await api<{ files?: Array<{ status?: string; file?: unknown }> }>(fileRoute(context, 'resolve'), {
    method: 'POST',
    body: { ...fileContextBody(context), paths: [reference], ...(rootId ? { rootId } : {}) },
    signal,
  })
  const media = mediaFromAnswer(api, result.files?.[0])
  if (!media) throw new Error('media-unavailable')
  return media
}

/** Resolve an image through the same session authorization as a clicked file reference. */
export async function resolveFileImage(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId: string | undefined,
  signal: AbortSignal,
) {
  const media = await resolveFileMedia(api, scope, reference, rootId, signal)
  if (media.kind !== 'image') throw new Error('image-unavailable')
  return { url: media.url, width: media.width!, height: media.height! }
}

/** An SVG file a reply names, to draw through the same checks as a ```svg fence; never drawn from its handle directly. */
export interface FileDrawing {
  url: string
  name: string
}

/** Whether a reference's extension says SVG, only to decide whether asking the Host for a drawing is worth it. */
export const drawingTypeOf = (reference: string): boolean => /\.svg$/iu.test(reference.split(/[\\/]/u).at(-1) ?? '')

/**
 * The Host's answer for one reference as a drawing: a regular SVG file the Host would preview, that may not hold a
 * secret, small enough for a drawing's source. Its bytes are read through the same version-bound handle.
 */
export function drawingFromAnswer(api: HostApi, answer: { status?: string; file?: unknown } | undefined): FileDrawing | undefined {
  const file = answer?.file
  if (answer?.status !== 'ok' || !isFileMetadata(file) || file.secret || !file.actions.preview || file.size > file.limit) return undefined
  if (file.kind !== 'svg' || file.mime !== 'image/svg+xml' || file.size > DRAWING_LIMITS.sourceBytes) return undefined
  return { url: api.url(`files/${file.handle}?v=${file.etag.slice(1, -1)}`), name: file.name }
}

/** Resolve a reference as a drawing through the same session authorization as a clicked file reference, and read its text. */
export async function resolveFileDrawing(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId: string | undefined,
  signal: AbortSignal,
): Promise<{ source: string; name: string }> {
  const context: FileContext = typeof scope === 'string' ? { kind: 'session', sessionId: scope } : scope
  const result = await api<{ files?: Array<{ status?: string; file?: unknown }> }>(fileRoute(context, 'resolve'), {
    method: 'POST',
    body: { ...fileContextBody(context), paths: [reference], ...(rootId ? { rootId } : {}) },
    signal,
  })
  const drawing = drawingFromAnswer(api, result.files?.[0])
  if (!drawing) throw new Error('drawing-unavailable')
  const bytes = await mediaBytes(api, drawing.url, location.href, signal)
  if (bytes.byteLength > DRAWING_LIMITS.sourceBytes) throw new Error('drawing-unavailable')
  return { source: new TextDecoder('utf-8', { fatal: true }).decode(bytes), name: drawing.name }
}
