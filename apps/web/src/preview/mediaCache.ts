import { useCallback, useContext, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { isFileMetadata, type AttachmentRef, type FileContext, type FileMetadata } from '@latch-code/protocol'
import { ApiError, ApiTimeoutError, NoAnswerError, type HostApi } from '../core/api.ts'
import { registerAuthorityHandler } from '../core/authorityRegistry.ts'
import { fileContextBody, fileRoute } from './fileContext.ts'
import { DRAWING_LIMITS } from './diagram-svg.ts'
import { drawingFromAnswer, mediaBytes, mediaFromAnswer, thumbnailUrlFor, type MediaKind, type ResolvedMedia } from './fileImages.ts'
import { onceNearViewport, ReplyViewport } from './viewportGate.ts'

/** Resolved preview handle for an attachment, cached in memory for the current authority only. */
export interface ResolvedAttachmentMedia {
  kind: MediaKind
  url: string
  thumbUrl?: string
  download: boolean
  width?: number
  height?: number
  size: number
  mime: string
}

const MAX_FILE_MEDIA = 512
const MAX_ATTACHMENTS = 512
const MAX_LOCAL_PREVIEWS = 64
const MAX_DRAWINGS = 64
const MAX_DRAWING_BYTES = 4 * 1024 * 1024
const MAX_LOADED_URLS = 1024
const MAX_VIDEO_FRAMES = 64
const VIDEO_FRAME_EDGE = 512
const BATCH_LIMIT = 64
const BATCH_DELAY_MS = 12
// Keep TTLs comfortably below Host handle expirations (15 min file handles, 10 min attachment handles).
const FILE_MEDIA_TTL_MS = 10 * 60_000
const PLAIN_TTL_MS = 30_000
const ATTACHMENT_TTL_MS = 8 * 60_000
const FAILED_ATTACHMENT_TTL_MS = 15_000
const DRAWING_TTL_MS = 10 * 60_000
// Stay strictly below Host's per-device FileReadQuota concurrency limit (8) to leave headroom for video/audio/previews.
const MAX_CONCURRENT_MEDIA_LOADS = 6
const MAX_INFLIGHT_PRELOADS = 2
const LOAD_SLOT_SAFETY_MS = 12_000

type FileMediaEntry = {
  sessionId?: string
  value: ResolvedMedia | 'plain'
  mime?: string
  expiresAt: number
}
type AttachmentEntry = {
  sessionId: string
  value: ResolvedAttachmentMedia | 'failed'
  expiresAt: number
}
type LocalAttachmentEntry = {
  ref: AttachmentRef
  url?: string
  sessionId?: string
}
type DrawingEntry = {
  sessionId?: string
  value: { source: string; name: string }
  bytes: number
  expiresAt: number
}

let currentAuthority: string | null | undefined = undefined
let authorityEpoch = 0
/** The Hosts (by `api.scope`) that answered they have no batch route. */
const batchAttachmentUnsupported = new Set<string>()

const fileMediaCache = new Map<string, FileMediaEntry>()
const attachmentCache = new Map<string, AttachmentEntry>()
const draftFilePreviewUrls = new Map<File, string>()
const localAttachmentEntries = new Map<string, LocalAttachmentEntry>()
const drawingCache = new Map<string, DrawingEntry>()
let drawingCacheBytes = 0
const loadedImageUrls = new Set<string>()
/**
 * A drawn video tile's first frame (an object URL of this page) and length, by the URL it was drawn from. Kept only
 * for a URL one of the caches above holds for a session, and dropped with that session.
 */
const videoFrames = new Map<string, { sessionId: string; poster?: string; duration?: number }>()
const preloadingImages = new Map<string, HTMLImageElement>()
const resetHooks = new Set<() => void>()

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function storeDrawing(key: string, entry: DrawingEntry): void {
  if (entry.bytes > MAX_DRAWING_BYTES) return
  const existing = drawingCache.get(key)
  if (existing) {
    drawingCacheBytes -= existing.bytes
    drawingCache.delete(key)
  }
  drawingCache.set(key, entry)
  drawingCacheBytes += entry.bytes
  while (drawingCache.size > MAX_DRAWINGS || drawingCacheBytes > MAX_DRAWING_BYTES) {
    const oldest = drawingCache.keys().next().value
    if (oldest === undefined) break
    const dropped = drawingCache.get(oldest)
    drawingCache.delete(oldest)
    if (dropped) drawingCacheBytes -= dropped.bytes
  }
}

function toContext(scope: string | FileContext): FileContext {
  return typeof scope === 'string' ? { kind: 'session', sessionId: scope } : scope
}

function scopeKey(api: HostApi, context: FileContext): string {
  return api.scope + (context.kind === 'session' ? `s:${context.sessionId}` : `w:${context.workspaceId}:${context.harnessId ?? ''}`)
}

function fileCacheKey(api: HostApi, scope: string | FileContext, reference: string, rootId: string | undefined): string {
  return `${scopeKey(api, toContext(scope))}\0${rootId ?? ''}\0${reference}`
}

function attachmentCacheKey(api: HostApi, sessionId: string, attachmentId: string, sha256: string): string {
  return `${api.scope}${sessionId}\0${attachmentId}\0${sha256}`
}

function abortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

function withCallerAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, onAbort?: () => void): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    onAbort?.()
    return Promise.reject(abortError())
  }
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      onAbort?.()
      reject(abortError())
    }
    signal.addEventListener('abort', aborted, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', aborted)
        resolve(value)
      },
      cause => {
        signal.removeEventListener('abort', aborted)
        reject(cause)
      },
    )
  })
}

// --- Batch queues (cleared on authority change) ---

interface FileBatchItem {
  reference: string
  waiters: number
  resolve: (answer: { status?: string; file?: unknown } | undefined) => void
  reject: (cause: unknown) => void
}
interface FileBatchBucket {
  api: HostApi
  epoch: number
  context: FileContext
  rootId: string | undefined
  timer: ReturnType<typeof setTimeout> | undefined
  items: Map<string, FileBatchItem>
}
const pendingFileBatches = new Map<string, FileBatchBucket>()
const inflightFileRequests = new Map<
  string,
  { epoch: number; promise: Promise<ResolvedMedia | 'plain'>; waiters: number; controller: AbortController }
>()

interface AttachmentBatchItem {
  id: string
  waiters: number
  resolve: (file: FileMetadata | undefined) => void
  reject: (cause: unknown) => void
}
interface AttachmentBatch {
  api: HostApi
  epoch: number
  timer: ReturnType<typeof setTimeout> | undefined
  items: Map<string, AttachmentBatchItem>
}
/** One batch per Host, by `api.scope`. */
const pendingAttachmentBatches = new Map<string, AttachmentBatch>()
const inflightAttachments = new Map<
  string,
  { epoch: number; promise: Promise<ResolvedAttachmentMedia | 'failed'>; waiters: number; controller: AbortController }
>()
const inflightDrawings = new Map<string, { epoch: number; promise: Promise<{ source: string; name: string }> }>()

// --- Client-side media load concurrency gate ---

let activeMediaLoads = 0
const mediaLoadWaiters: Array<() => void> = []

function drainMediaLoadQueue(): void {
  while (activeMediaLoads < MAX_CONCURRENT_MEDIA_LOADS && mediaLoadWaiters.length > 0) {
    // LIFO prioritizes newly visible / bottom-of-transcript images when scrolling fast.
    const next = mediaLoadWaiters.pop()
    if (next) {
      activeMediaLoads++
      next()
    }
  }
}

/** Registers a callback to purge companion in-memory caches (e.g. rendered diagrams) when authority changes. */
export function registerMediaCacheReset(hook: () => void): () => void {
  resetHooks.add(hook)
  return () => {
    resetHooks.delete(hook)
  }
}

function purgeAllCaches(): void {
  authorityEpoch++
  batchAttachmentUnsupported.clear()
  fileMediaCache.clear()
  attachmentCache.clear()
  clearLocalAttachments()
  drawingCache.clear()
  drawingCacheBytes = 0
  loadedImageUrls.clear()
  clearVideoFrames()
  cancelAllPreloads()
  for (const bucket of pendingFileBatches.values()) {
    if (bucket.timer !== undefined) clearTimeout(bucket.timer)
    for (const item of bucket.items.values()) item.reject(abortError())
  }
  pendingFileBatches.clear()
  for (const inflight of inflightFileRequests.values()) inflight.controller.abort()
  inflightFileRequests.clear()
  for (const batch of pendingAttachmentBatches.values()) {
    if (batch.timer !== undefined) clearTimeout(batch.timer)
    for (const item of batch.items.values()) item.reject(abortError())
  }
  pendingAttachmentBatches.clear()
  for (const inflight of inflightAttachments.values()) inflight.controller.abort()
  inflightAttachments.clear()
  inflightDrawings.clear()
  for (const hook of resetHooks) hook()
}

/**
 * Binds all in-memory media/attachment/diagram caches to the current Host & device authority. Any authority change or
 * sign-out immediately wipes cached handles, metadata, diagrams and pending batches.
 */
export function bindMediaAuthority(authority: string | null): void {
  if (currentAuthority === authority) return
  const hadAuthority = currentAuthority !== undefined
  currentAuthority = authority
  if (hadAuthority || authority === null) purgeAllCaches()
}
registerAuthorityHandler(bindMediaAuthority)

/** Purges cached media handles for a session that was removed or forgotten. */
export function forgetSessionMedia(sessionId: string): void {
  for (const [url, entry] of [...videoFrames]) if (entry.sessionId === sessionId) dropVideoFrame(url)
  for (const [key, entry] of fileMediaCache) if (entry.sessionId === sessionId) fileMediaCache.delete(key)
  for (const [key, entry] of attachmentCache) if (entry.sessionId === sessionId) attachmentCache.delete(key)
  for (const [id, entry] of localAttachmentEntries) {
    if (entry.sessionId === sessionId) {
      localAttachmentEntries.delete(id)
      revokeIfUnreferenced(entry.url)
    }
  }
  for (const [key, entry] of drawingCache) {
    if (entry.sessionId === sessionId) {
      drawingCacheBytes -= entry.bytes
      drawingCache.delete(key)
    }
  }
}

/** Drops negative ('plain') file-media entries for a session once a turn settles, so newly written files resolve. */
export function clearPlainFileMedia(sessionId: string): void {
  for (const [key, entry] of fileMediaCache) {
    if (entry.sessionId === sessionId && entry.value === 'plain') fileMediaCache.delete(key)
  }
}

/** Clears every in-memory media cache and resets the load gate (for unit tests). */
export function resetMediaCaches(): void {
  currentAuthority = undefined
  purgeAllCaches()
  activeMediaLoads = 0
  mediaLoadWaiters.length = 0
}

// --- Loaded/decoded image state ---

export function markImageLoaded(url: string): void {
  if (!url) return
  if (loadedImageUrls.has(url)) {
    loadedImageUrls.delete(url)
    loadedImageUrls.add(url)
    return
  }
  loadedImageUrls.add(url)
  while (loadedImageUrls.size > MAX_LOADED_URLS) {
    const oldest = loadedImageUrls.values().next().value
    if (oldest === undefined) break
    loadedImageUrls.delete(oldest)
  }
}

export function isImageLoaded(url: string | undefined): boolean {
  return !!url && loadedImageUrls.has(url)
}

function cancelPreload(url: string): void {
  const img = preloadingImages.get(url)
  if (!img) return
  preloadingImages.delete(url)
  img.onload = null
  img.onerror = null
  img.removeAttribute('src')
}

function cancelAllPreloads(): void {
  for (const img of preloadingImages.values()) {
    img.onload = null
    img.onerror = null
    img.removeAttribute('src')
  }
  preloadingImages.clear()
}

export function unmarkImageLoaded(url: string): void {
  loadedImageUrls.delete(url)
  cancelPreload(url)
}

function dropVideoFrame(url: string): void {
  const poster = videoFrames.get(url)?.poster
  videoFrames.delete(url)
  if (poster && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(poster)
}

function clearVideoFrames(): void {
  for (const url of [...videoFrames.keys()]) dropVideoFrame(url)
}

/** The session a drawn media URL was resolved for, while one of the caches still holds it. */
function sessionOfMediaUrl(url: string): string | undefined {
  for (const entry of attachmentCache.values()) if (entry.value !== 'failed' && entry.value.url === url) return entry.sessionId
  for (const entry of fileMediaCache.values()) if (entry.value !== 'plain' && entry.value.url === url) return entry.sessionId
  for (const entry of localAttachmentEntries.values()) if (entry.url === url) return entry.sessionId
  return undefined
}

/** What a video tile drew from `url` before: drawn again, it starts from that frame and length instead of a skeleton. */
export function peekVideoFrame(url: string | undefined): { poster?: string; duration?: number } | undefined {
  return url ? videoFrames.get(url) : undefined
}

/**
 * Keeps the frame a video tile shows and its length, once per URL. The frame is drawn from this origin's own video, at
 * most `VIDEO_FRAME_EDGE` on its long side, and goes with its session's other cached media: when the session is
 * forgotten, when the URL lapses, and on a change of authority.
 */
export function rememberVideoFrame(url: string, video: HTMLVideoElement): void {
  if (!url) return
  const known = videoFrames.get(url)
  const sessionId = known?.sessionId ?? sessionOfMediaUrl(url)
  if (sessionId === undefined) return
  const duration = Number.isFinite(video.duration) ? video.duration : known?.duration
  videoFrames.delete(url)
  videoFrames.set(url, { sessionId, ...(known?.poster ? { poster: known.poster } : {}), ...(duration !== undefined ? { duration } : {}) })
  while (videoFrames.size > MAX_VIDEO_FRAMES) {
    const oldest = videoFrames.keys().next().value
    if (oldest === undefined) break
    dropVideoFrame(oldest)
  }
  if (known?.poster || !video.videoWidth || !video.videoHeight || typeof document === 'undefined') return
  const scale = Math.min(1, VIDEO_FRAME_EDGE / Math.max(video.videoWidth, video.videoHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale))
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale))
  const epoch = authorityEpoch
  try {
    const context = canvas.getContext('2d')
    if (!context) return
    context.drawImage(video, 0, 0, canvas.width, canvas.height)
    canvas.toBlob(blob => {
      // Dropped or replaced meanwhile: the frame belongs to an entry that is no longer kept.
      const entry = videoFrames.get(url)
      if (!blob || epoch !== authorityEpoch || !entry || entry.poster) return
      entry.poster = URL.createObjectURL(blob)
    }, 'image/png')
  } catch {
    // A frame that cannot be read back (a tainted or unsupported source) is simply drawn anew next time.
  }
}

/**
 * Quietly warms and off-thread decodes an image URL in the browser (e.g. adjacent pictures in PictureViewer or a
 * hovered attachment tile), staying within the FileReadQuota headroom.
 */
export function preloadImage(url: string | undefined): void {
  if (!url || typeof Image === 'undefined' || loadedImageUrls.has(url) || preloadingImages.has(url)) return
  if (activeMediaLoads >= MAX_CONCURRENT_MEDIA_LOADS) return
  while (preloadingImages.size >= MAX_INFLIGHT_PRELOADS) {
    const oldest = preloadingImages.keys().next().value
    if (oldest === undefined) break
    cancelPreload(oldest)
  }
  const epoch = authorityEpoch
  const img = new Image()
  img.decoding = 'async'
  preloadingImages.set(url, img)
  const finish = (ok: boolean) => {
    if (preloadingImages.get(url) === img) preloadingImages.delete(url)
    img.onload = null
    img.onerror = null
    if (ok && authorityEpoch === epoch) markImageLoaded(url)
  }
  img.onload = () => {
    if (typeof img.decode === 'function') {
      img.decode().then(
        () => finish(true),
        () => finish(true),
      )
    } else finish(true)
  }
  img.onerror = () => finish(false)
  img.src = url
}

// --- Local draft & optimistic attachment preview cache ---

function revokeLocalUrl(url: string): void {
  loadedImageUrls.delete(url)
  cancelPreload(url)
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return
  try {
    URL.revokeObjectURL(url)
  } catch {
    /* Ignored in test environments without full Blob URL registries. */
  }
}

function isLocalUrlReferenced(url: string): boolean {
  for (const held of draftFilePreviewUrls.values()) if (held === url) return true
  for (const entry of localAttachmentEntries.values()) if (entry.url === url) return true
  return false
}

function revokeIfUnreferenced(url: string | undefined): void {
  if (url && !isLocalUrlReferenced(url)) revokeLocalUrl(url)
}

/** Clears all remembered local draft/uploaded attachment metadata and revokes their object URLs. */
export function clearLocalAttachments(): void {
  const urls = new Set<string>(draftFilePreviewUrls.values())
  for (const entry of localAttachmentEntries.values()) if (entry.url) urls.add(entry.url)
  draftFilePreviewUrls.clear()
  localAttachmentEntries.clear()
  for (const url of urls) revokeLocalUrl(url)
}

/** Returns a stable object URL for a draft media `File` so composer, sending, and confirmed tiles share one decoded bitmap. */
export function acquireDraftFilePreview(file: File): string | undefined {
  if (!file.size || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined
  const existing = draftFilePreviewUrls.get(file)
  if (existing) {
    draftFilePreviewUrls.delete(file)
    draftFilePreviewUrls.set(file, existing)
    return existing
  }
  let url: string
  try {
    url = URL.createObjectURL(file)
  } catch {
    return undefined
  }
  draftFilePreviewUrls.set(file, url)
  while (draftFilePreviewUrls.size > MAX_LOCAL_PREVIEWS) {
    const oldest = draftFilePreviewUrls.keys().next().value
    if (oldest === undefined) break
    const evictedUrl = draftFilePreviewUrls.get(oldest)
    draftFilePreviewUrls.delete(oldest)
    revokeIfUnreferenced(evictedUrl)
  }
  return url
}

/** Records an uploaded or reused attachment in this window so sending and confirmed rows draw immediately without flashing. */
export function rememberLocalAttachment(
  api: HostApi,
  ref: AttachmentRef,
  file: File,
  options?: { drawable?: boolean; image?: boolean; secret?: boolean },
): void {
  const canPreview =
    options?.drawable === true
    && !options.secret
    && file.size > 0
    && (options.image !== true || ref.kind === 'image' || Boolean(ref.width && ref.height))
  const url = canPreview ? acquireDraftFilePreview(file) : undefined
  const key = api.scope + ref.id
  const previous = localAttachmentEntries.get(key)
  localAttachmentEntries.delete(key)
  localAttachmentEntries.set(key, {
    ref: { ...ref },
    ...(url ? { url } : {}),
    ...(previous?.sessionId ? { sessionId: previous.sessionId } : {}),
  })
  if (previous?.url && previous.url !== url) revokeIfUnreferenced(previous.url)
  while (localAttachmentEntries.size > MAX_LOCAL_PREVIEWS) {
    const oldest = localAttachmentEntries.keys().next().value
    if (oldest === undefined) break
    const evicted = localAttachmentEntries.get(oldest)
    localAttachmentEntries.delete(oldest)
    revokeIfUnreferenced(evicted?.url)
  }
}

/** Drops the draft `File` key once its tray has been submitted, while keeping any bound attachment preview alive. */
export function releasePublishedDraftFile(file: File): void {
  const url = draftFilePreviewUrls.get(file)
  if (!url) return
  draftFilePreviewUrls.delete(file)
  revokeIfUnreferenced(url)
}

/** Revokes local preview state for an unsent draft attachment that was removed or discarded. */
export function forgetDraftFilePreview(api: HostApi, file: File, attachmentId?: string): void {
  const fileUrl = draftFilePreviewUrls.get(file)
  draftFilePreviewUrls.delete(file)
  const entry = attachmentId ? localAttachmentEntries.get(api.scope + attachmentId) : undefined
  if (attachmentId) localAttachmentEntries.delete(api.scope + attachmentId)
  revokeIfUnreferenced(fileUrl)
  if (entry?.url && entry.url !== fileUrl) revokeIfUnreferenced(entry.url)
}

export function peekLocalAttachmentRef(api: HostApi, attachmentId: string): AttachmentRef | undefined {
  const key = api.scope + attachmentId
  const entry = localAttachmentEntries.get(key)
  if (!entry) return undefined
  localAttachmentEntries.delete(key)
  localAttachmentEntries.set(key, entry)
  return entry.ref
}

export function peekLocalAttachmentRefs(api: HostApi, attachmentIds: readonly string[] | undefined): AttachmentRef[] {
  if (!attachmentIds?.length) return []
  const out: AttachmentRef[] = []
  for (const id of attachmentIds) {
    const ref = peekLocalAttachmentRef(api, id)
    if (ref) out.push(ref)
  }
  return out
}

export function peekLocalAttachmentPreview(api: HostApi, attachmentId: string, sha256: string, sessionId?: string): string | undefined {
  const key = api.scope + attachmentId
  const entry = localAttachmentEntries.get(key)
  if (!entry || entry.ref.sha256 !== sha256 || !entry.url) return undefined
  if (sessionId && !entry.sessionId) entry.sessionId = sessionId
  localAttachmentEntries.delete(key)
  localAttachmentEntries.set(key, entry)
  return entry.url
}

// --- File media cache & micro-batcher ---

export function peekFileMedia(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId?: string,
): ResolvedMedia | 'plain' | undefined {
  const key = fileCacheKey(api, scope, reference, rootId)
  const entry = fileMediaCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    fileMediaCache.delete(key)
    return undefined
  }
  touchLru(fileMediaCache, key, entry, MAX_FILE_MEDIA)
  return entry.value
}

export function peekFileMediaThumb(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId: string | undefined,
  max: 360 | 960 = 360,
): { url: string; thumbUrl?: string; width: number; height: number } | undefined {
  const key = fileCacheKey(api, scope, reference, rootId)
  const entry = fileMediaCache.get(key)
  if (!entry || entry.expiresAt <= Date.now()) {
    if (entry) fileMediaCache.delete(key)
    return undefined
  }
  if (entry.value === 'plain' || entry.value.kind !== 'image' || !entry.value.width || !entry.value.height) return undefined
  const thumbUrl = thumbnailUrlFor(entry.value.url, {
    ...(entry.mime ? { mime: entry.mime } : {}),
    ...(entry.value.name ? { name: entry.value.name } : {}),
    ...(entry.value.size !== undefined ? { size: entry.value.size } : {}),
    width: entry.value.width,
    height: entry.value.height,
    max,
  })
  return {
    url: entry.value.url,
    ...(thumbUrl ? { thumbUrl } : {}),
    width: entry.value.width,
    height: entry.value.height,
  }
}

export function invalidateFileMedia(api: HostApi, scope: string | FileContext, reference: string, rootId?: string): void {
  const key = fileCacheKey(api, scope, reference, rootId)
  const entry = fileMediaCache.get(key)
  if (entry && entry.value !== 'plain') unmarkImageLoaded(entry.value.url)
  fileMediaCache.delete(key)
}

/** Evicts any cached file or attachment entry matching a drawn URL (used when an `<img>`/`<video>` handle lapses). */
export function invalidateMediaUrl(url: string): void {
  unmarkImageLoaded(url)
  dropVideoFrame(url)
  for (const [key, entry] of fileMediaCache) {
    if (entry.value !== 'plain' && entry.value.url === url) fileMediaCache.delete(key)
  }
  for (const [key, entry] of attachmentCache) {
    if (entry.value !== 'failed' && (entry.value.url === url || entry.value.thumbUrl === url)) {
      unmarkImageLoaded(entry.value.url)
      if (entry.value.thumbUrl) unmarkImageLoaded(entry.value.thumbUrl)
      attachmentCache.delete(key)
    }
  }
}

function flushFileBatch(bucketKey: string): void {
  const bucket = pendingFileBatches.get(bucketKey)
  if (!bucket) return
  pendingFileBatches.delete(bucketKey)
  if (bucket.timer !== undefined) clearTimeout(bucket.timer)
  const entries = [...bucket.items.values()]
  if (entries.length === 0) return
  if (bucket.epoch !== authorityEpoch) {
    for (const item of entries) item.reject(abortError())
    return
  }
  const paths = entries.map(item => item.reference)
  void bucket
    .api<{ files?: Array<{ input?: string; status?: string; file?: unknown }> }>(fileRoute(bucket.context, 'resolve'), {
      method: 'POST',
      body: { ...fileContextBody(bucket.context), paths, ...(bucket.rootId ? { rootId: bucket.rootId } : {}) },
    })
    .then(
      result => {
        if (bucket.epoch !== authorityEpoch) {
          for (const item of entries) item.reject(abortError())
          return
        }
        const list = result.files ?? []
        const byInput = new Map<string, { status?: string; file?: unknown }>()
        for (const answer of list) {
          if (typeof answer.input === 'string') byInput.set(answer.input, answer)
        }
        entries.forEach((item, index) => {
          item.resolve(byInput.get(item.reference) ?? list[index])
        })
      },
      cause => {
        for (const item of entries) item.reject(cause)
      },
    )
}

function queueFileAnswer(
  api: HostApi,
  context: FileContext,
  reference: string,
  rootId: string | undefined,
  epoch: number,
): Promise<{ status?: string; file?: unknown } | undefined> {
  const bucketKey = `${epoch}\0${scopeKey(api, context)}\0${rootId ?? ''}`
  let bucket = pendingFileBatches.get(bucketKey)
  if (!bucket) {
    bucket = { api, epoch, context, rootId, timer: undefined, items: new Map() }
    pendingFileBatches.set(bucketKey, bucket)
  }
  const existing = bucket.items.get(reference)
  if (existing) {
    return new Promise((resolve, reject) => {
      const prevResolve = existing.resolve
      const prevReject = existing.reject
      existing.resolve = value => {
        prevResolve(value)
        resolve(value)
      }
      existing.reject = cause => {
        prevReject(cause)
        reject(cause)
      }
    })
  }
  return new Promise((resolve, reject) => {
    bucket!.items.set(reference, { reference, waiters: 1, resolve, reject })
    if (bucket!.items.size >= BATCH_LIMIT) flushFileBatch(bucketKey)
    else if (bucket!.timer === undefined) {
      bucket!.timer = setTimeout(() => flushFileBatch(bucketKey), BATCH_DELAY_MS)
    }
  })
}

/**
 * Resolves a session or workspace file reference as media, using the authority-scoped in-memory cache and micro-batching
 * concurrent resolves (up to 64 paths per Host request).
 */
export async function resolveFileMediaCached(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId: string | undefined,
  signal?: AbortSignal,
  options?: { force?: boolean },
): Promise<ResolvedMedia> {
  const context = toContext(scope)
  const key = fileCacheKey(api, context, reference, rootId)
  if (options?.force) invalidateFileMedia(api, context, reference, rootId)
  else {
    const cached = peekFileMedia(api, context, reference, rootId)
    if (cached === 'plain') throw new Error('media-unavailable')
    if (cached) return cached
  }
  const epoch = authorityEpoch
  const inflightKey = `${epoch}\0${key}`
  let inflight = options?.force ? undefined : inflightFileRequests.get(inflightKey)
  if (!inflight) {
    const controller = new AbortController()
    const promise = (async (): Promise<ResolvedMedia | 'plain'> => {
      const answer = options?.force
        ? (
            await api<{ files?: Array<{ status?: string; file?: unknown }> }>(fileRoute(context, 'resolve'), {
              method: 'POST',
              body: { ...fileContextBody(context), paths: [reference], ...(rootId ? { rootId } : {}) },
              signal: controller.signal,
            })
          ).files?.[0]
        : await queueFileAnswer(api, context, reference, rootId, epoch)
      const media = mediaFromAnswer(api, answer)
      const mime = answer?.status === 'ok' && isFileMetadata(answer.file) ? answer.file.mime : undefined
      if (epoch === authorityEpoch) {
        const now = Date.now()
        touchLru(
          fileMediaCache,
          key,
          {
            ...(context.kind === 'session' ? { sessionId: context.sessionId } : {}),
            value: media ?? 'plain',
            ...(mime ? { mime } : {}),
            expiresAt: now + (media ? FILE_MEDIA_TTL_MS : PLAIN_TTL_MS),
          },
          MAX_FILE_MEDIA,
        )
      }
      return media ?? 'plain'
    })().finally(() => {
      if (inflightFileRequests.get(inflightKey)?.promise === promise) inflightFileRequests.delete(inflightKey)
    })
    inflight = { epoch, promise, waiters: 0, controller }
    if (!options?.force) inflightFileRequests.set(inflightKey, inflight)
  }
  inflight.waiters++
  const entry = inflight
  const resolved = await withCallerAbort(entry.promise, signal, () => {
    entry.waiters--
    if (entry.waiters <= 0 && options?.force) entry.controller.abort()
  })
  if (resolved === 'plain') throw new Error('media-unavailable')
  return resolved
}

/** Resolves an image file reference via the shared cache & batcher, optionally returning a Host thumbnail URL for tiles. */
export async function resolveFileImageCached(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId: string | undefined,
  signal?: AbortSignal,
  options?: { force?: boolean; thumbMax?: 360 | 960 },
): Promise<{ url: string; thumbUrl?: string; width: number; height: number }> {
  const media = await resolveFileMediaCached(api, scope, reference, rootId, signal, options)
  if (media.kind !== 'image' || !media.width || !media.height) throw new Error('image-unavailable')
  const cached = fileMediaCache.get(fileCacheKey(api, scope, reference, rootId))
  const thumbUrl = options?.thumbMax
    ? thumbnailUrlFor(media.url, {
        ...(cached?.mime ? { mime: cached.mime } : {}),
        ...(media.name ? { name: media.name } : {}),
        ...(media.size !== undefined ? { size: media.size } : {}),
        width: media.width,
        height: media.height,
        max: options.thumbMax,
      })
    : undefined
  return {
    url: media.url,
    ...(thumbUrl ? { thumbUrl } : {}),
    width: media.width,
    height: media.height,
  }
}

/** Fire-and-forget batch pre-warming for session file media references. */
export function prewarmFileMedia(api: HostApi, scope: string | FileContext, references: readonly string[], rootId?: string): void {
  const context = toContext(scope)
  const seen = new Set<string>()
  for (const reference of references) {
    if (!reference || seen.has(reference)) continue
    seen.add(reference)
    if (seen.size > BATCH_LIMIT) break
    if (peekFileMedia(api, context, reference, rootId) !== undefined) continue
    void resolveFileMediaCached(api, context, reference, rootId).catch(() => undefined)
  }
}

// --- Attachment media cache & micro-batcher ---

function attachmentFromMetadata(
  api: HostApi,
  attachment: Pick<AttachmentRef, 'id' | 'mime' | 'size' | 'width' | 'height' | 'name'>,
  type: MediaKind,
  file: unknown,
): ResolvedAttachmentMedia | undefined {
  if (
    !isFileMetadata(file)
    || file.source !== 'attachment'
    || file.attachmentId !== attachment.id
    || file.kind !== type
    || file.secret
    || !file.actions.preview
    || (type === 'image' && (!file.width || !file.height))
  )
    return undefined
  const url = api.url(`attachments/${encodeURIComponent(file.handle)}/content`)
  const width = file.width ?? attachment.width
  const height = file.height ?? attachment.height
  const mime = file.mime || attachment.mime
  const size = file.size || attachment.size
  const thumbUrl =
    type === 'image'
      ? thumbnailUrlFor(url, { mime, name: attachment.name, size, ...(width ? { width } : {}), ...(height ? { height } : {}), max: 360 })
      : undefined
  return {
    kind: type,
    url,
    ...(thumbUrl ? { thumbUrl } : {}),
    download: file.actions.download,
    ...(width && height ? { width, height } : {}),
    size,
    mime,
  }
}

export function peekAttachmentMedia(
  api: HostApi,
  sessionId: string,
  attachmentId: string,
  sha256: string,
): ResolvedAttachmentMedia | 'failed' | undefined {
  const key = attachmentCacheKey(api, sessionId, attachmentId, sha256)
  const entry = attachmentCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    attachmentCache.delete(key)
    return undefined
  }
  touchLru(attachmentCache, key, entry, MAX_ATTACHMENTS)
  return entry.value
}

export function invalidateAttachmentMedia(api: HostApi, sessionId: string, attachmentId: string, sha256: string): void {
  const key = attachmentCacheKey(api, sessionId, attachmentId, sha256)
  const entry = attachmentCache.get(key)
  if (entry && entry.value !== 'failed') {
    unmarkImageLoaded(entry.value.url)
    if (entry.value.thumbUrl) unmarkImageLoaded(entry.value.thumbUrl)
  }
  attachmentCache.delete(key)
}

function resolveSingleAttachment(api: HostApi, id: string, signal?: AbortSignal): Promise<FileMetadata | undefined> {
  return api<{ file: unknown }>(`attachments/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
  }).then(({ file }) => (isFileMetadata(file) ? file : undefined))
}

function flushAttachmentBatch(scope: string): void {
  const batch = pendingAttachmentBatches.get(scope)
  if (!batch) return
  pendingAttachmentBatches.delete(scope)
  const { api } = batch
  if (batch.timer !== undefined) clearTimeout(batch.timer)
  const entries = [...batch.items.values()]
  if (entries.length === 0) return
  if (batch.epoch !== authorityEpoch) {
    for (const item of entries) item.reject(abortError())
    return
  }
  if (batchAttachmentUnsupported.has(scope) || entries.length === 1) {
    for (const item of entries) {
      void resolveSingleAttachment(api, item.id).then(
        file => {
          if (batch.epoch !== authorityEpoch) item.reject(abortError())
          else item.resolve(file)
        },
        cause => item.reject(cause),
      )
    }
    return
  }
  const ids = entries.map(item => item.id)
  void api<{ files?: Array<{ id?: string; status?: string; file?: unknown }> }>('attachments/resolve', {
    method: 'POST',
    body: { ids },
  }).then(
    result => {
      if (batch.epoch !== authorityEpoch) {
        for (const item of entries) item.reject(abortError())
        return
      }
      const byId = new Map<string, FileMetadata>()
      for (const entry of result.files ?? []) {
        if (entry.status === 'ok' && typeof entry.id === 'string' && isFileMetadata(entry.file)) byId.set(entry.id, entry.file)
      }
      for (const item of entries) item.resolve(byId.get(item.id))
    },
    cause => {
      if (cause instanceof ApiError && (cause.status === 404 || cause.status === 405)) {
        if (batch.epoch === authorityEpoch) batchAttachmentUnsupported.add(scope)
        for (const item of entries) {
          void resolveSingleAttachment(api, item.id).then(
            file => {
              if (batch.epoch !== authorityEpoch) item.reject(abortError())
              else item.resolve(file)
            },
            err => item.reject(err),
          )
        }
        return
      }
      for (const item of entries) item.reject(cause)
    },
  )
}

function queueAttachmentMetadata(api: HostApi, id: string, epoch: number): Promise<FileMetadata | undefined> {
  let batch = pendingAttachmentBatches.get(api.scope)
  if (!batch || batch.epoch !== epoch) {
    batch = { api, epoch, timer: undefined, items: new Map() }
    pendingAttachmentBatches.set(api.scope, batch)
  }
  const existing = batch.items.get(id)
  if (existing) {
    return new Promise((resolve, reject) => {
      const prevResolve = existing.resolve
      const prevReject = existing.reject
      existing.resolve = value => {
        prevResolve(value)
        resolve(value)
      }
      existing.reject = cause => {
        prevReject(cause)
        reject(cause)
      }
    })
  }
  return new Promise((resolve, reject) => {
    batch.items.set(id, { id, waiters: 1, resolve, reject })
    if (batch.items.size >= BATCH_LIMIT) flushAttachmentBatch(api.scope)
    else if (batch.timer === undefined) {
      batch.timer = setTimeout(() => flushAttachmentBatch(api.scope), BATCH_DELAY_MS)
    }
  })
}

/** Batch misses and a single 404 can both be transient when another device's image is published. */
async function attachmentMetadata(api: HostApi, id: string, epoch: number, signal: AbortSignal, image: boolean) {
  try {
    const file = await queueAttachmentMetadata(api, id, epoch)
    if (file || !image) return file
  } catch (cause) {
    const transient =
      cause instanceof NoAnswerError
      || cause instanceof ApiTimeoutError
      || (cause instanceof ApiError && (cause.status === 404 || cause.status >= 500))
    if (!image || !transient) throw cause
  }
  await new Promise<void>(resolve => setTimeout(resolve, 250))
  if (epoch !== authorityEpoch || signal.aborted) throw abortError()
  return queueAttachmentMetadata(api, id, epoch)
}

/** The editor's shorter-lived previews must not seed (or inherit) the transcript's handles and misses. */
export async function resolveAttachmentMedia(
  api: HostApi,
  sessionId: string,
  attachment: Pick<AttachmentRef, 'id' | 'sha256' | 'name' | 'mime' | 'size' | 'width' | 'height'>,
  type: MediaKind,
  signal?: AbortSignal,
  options?: { force?: boolean; queued?: boolean },
): Promise<ResolvedAttachmentMedia> {
  const key = attachmentCacheKey(api, sessionId, attachment.id, attachment.sha256)
  const shared = !options?.queued
  if (shared && options?.force) invalidateAttachmentMedia(api, sessionId, attachment.id, attachment.sha256)
  else if (shared) {
    const cached = peekAttachmentMedia(api, sessionId, attachment.id, attachment.sha256)
    if (cached === 'failed') throw new Error('attachment-unavailable')
    if (cached) return cached
  }
  const epoch = authorityEpoch
  const inflightKey = `${epoch}\0${key}`
  const coalesce = shared && !options?.force
  let inflight = coalesce ? inflightAttachments.get(inflightKey) : undefined
  if (!inflight) {
    const controller = new AbortController()
    const promise = (async (): Promise<ResolvedAttachmentMedia | 'failed'> => {
      const file = options?.force
        ? await resolveSingleAttachment(api, attachment.id, controller.signal)
        : await attachmentMetadata(api, attachment.id, epoch, controller.signal, type === 'image')
      if (epoch !== authorityEpoch || controller.signal.aborted) throw abortError()
      const resolved = attachmentFromMetadata(api, attachment, type, file)
      if (shared) {
        const now = Date.now()
        touchLru(
          attachmentCache,
          key,
          {
            sessionId,
            value: resolved ?? 'failed',
            expiresAt: now + (resolved ? ATTACHMENT_TTL_MS : FAILED_ATTACHMENT_TTL_MS),
          },
          MAX_ATTACHMENTS,
        )
      }
      return resolved ?? 'failed'
    })().finally(() => {
      if (inflightAttachments.get(inflightKey)?.promise === promise) inflightAttachments.delete(inflightKey)
    })
    inflight = { epoch, promise, waiters: 0, controller }
    if (coalesce) inflightAttachments.set(inflightKey, inflight)
  }
  inflight.waiters++
  const entry = inflight
  const resolved = await withCallerAbort(entry.promise, signal, () => {
    entry.waiters--
    if (entry.waiters <= 0 && !coalesce) entry.controller.abort()
  })
  if (resolved === 'failed') throw new Error('attachment-unavailable')
  return resolved
}

/** Fire-and-forget batch pre-warming for message attachments. */
export function prewarmAttachments(
  api: HostApi,
  sessionId: string,
  items: ReadonlyArray<{ attachment: AttachmentRef; type: MediaKind }>,
): void {
  const seen = new Set<string>()
  for (const { attachment, type } of items) {
    if (seen.has(attachment.id)) continue
    seen.add(attachment.id)
    if (seen.size > BATCH_LIMIT) break
    if (peekAttachmentMedia(api, sessionId, attachment.id, attachment.sha256) !== undefined) continue
    void resolveAttachmentMedia(api, sessionId, attachment, type).catch(() => undefined)
  }
}

// --- SVG file drawing cache ---

export function peekFileDrawing(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId?: string,
): { source: string; name: string } | undefined {
  const key = fileCacheKey(api, scope, reference, rootId)
  const entry = drawingCache.get(key)
  if (!entry) return undefined
  if (entry.expiresAt <= Date.now()) {
    drawingCacheBytes -= entry.bytes
    drawingCache.delete(key)
    return undefined
  }
  drawingCache.delete(key)
  drawingCache.set(key, entry)
  return entry.value
}

export async function resolveFileDrawingCached(
  api: HostApi,
  scope: string | FileContext,
  reference: string,
  rootId: string | undefined,
  signal?: AbortSignal,
): Promise<{ source: string; name: string }> {
  const context = toContext(scope)
  const key = fileCacheKey(api, context, reference, rootId)
  const cached = peekFileDrawing(api, context, reference, rootId)
  if (cached) return cached
  const epoch = authorityEpoch
  const inflightKey = `${epoch}\0${key}`
  let inflight = inflightDrawings.get(inflightKey)
  if (!inflight) {
    const promise = (async () => {
      const answer = await queueFileAnswer(api, context, reference, rootId, epoch)
      const drawing = drawingFromAnswer(api, answer)
      if (!drawing) throw new Error('drawing-unavailable')
      const bytes = await mediaBytes(api, drawing.url, location.href)
      if (bytes.byteLength > DRAWING_LIMITS.sourceBytes) throw new Error('drawing-unavailable')
      const value = { source: new TextDecoder('utf-8', { fatal: true }).decode(bytes), name: drawing.name }
      if (epoch === authorityEpoch) {
        storeDrawing(key, {
          ...(context.kind === 'session' ? { sessionId: context.sessionId } : {}),
          value,
          bytes: value.source.length * 2,
          expiresAt: Date.now() + DRAWING_TTL_MS,
        })
      }
      return value
    })().finally(() => {
      if (inflightDrawings.get(inflightKey)?.promise === promise) inflightDrawings.delete(inflightKey)
    })
    inflight = { epoch, promise }
    inflightDrawings.set(inflightKey, inflight)
  }
  return withCallerAbort(inflight.promise, signal)
}

// --- Concurrency-gated image loading hook ---

const NOOP = () => {}

/**
 * Only pictures near their scrollport compete for the six Host reads. Once admitted the image loads eagerly, so native
 * lazy loading cannot hold a slot without making a request if the person scrolls away.
 */
export function useMediaLoadSlot(
  url: string | undefined,
  immediate: boolean,
  image: RefObject<HTMLImageElement | null>,
): { src: string | undefined; done: () => void } {
  const viewport = useContext(ReplyViewport)
  const bypass = typeof window === 'undefined' || !url || immediate || url.startsWith('blob:') || isImageLoaded(url)
  const [grantedUrl, setGrantedUrl] = useState<string | undefined>(bypass ? url : undefined)
  const releaseRef = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    if (bypass || !url || !image.current) return
    let active = true
    let held = false
    let safetyTimer: ReturnType<typeof setTimeout> | undefined
    const release = () => {
      if (!held) return
      held = false
      if (safetyTimer !== undefined) {
        clearTimeout(safetyTimer)
        safetyTimer = undefined
      }
      if (releaseRef.current === release) releaseRef.current = null
      activeMediaLoads = Math.max(0, activeMediaLoads - 1)
      drainMediaLoadQueue()
    }
    const grant = () => {
      if (!active) {
        activeMediaLoads = Math.max(0, activeMediaLoads - 1)
        drainMediaLoadQueue()
        return
      }
      held = true
      releaseRef.current = release
      safetyTimer = setTimeout(release, LOAD_SLOT_SAFETY_MS)
      setGrantedUrl(url)
    }
    const stop = onceNearViewport(image.current, viewport?.current, () => {
      mediaLoadWaiters.push(grant)
      drainMediaLoadQueue()
    })
    return () => {
      active = false
      setGrantedUrl(undefined)
      stop()
      const idx = mediaLoadWaiters.indexOf(grant)
      if (idx >= 0) mediaLoadWaiters.splice(idx, 1)
      release()
    }
  }, [url, bypass, image, viewport])

  const done = useCallback(() => {
    releaseRef.current?.()
  }, [])

  return { src: bypass || grantedUrl === url ? url : undefined, done: bypass ? NOOP : done }
}
