import { execFile } from 'node:child_process'
import type { ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { sha256Hex } from '@latch-code/core/node-kit'
import type { AttachmentRef } from '@latch-code/protocol'

const execFileAsync = promisify(execFile)

export type ThumbnailSize = 360 | 960 | 1600

const ALLOWED_SIZES = new Set<number>([360, 960, 1600])
const ALLOWED_MIMES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}
export const THUMBNAIL_SOURCE_BYTES = 20 * 1024 * 1024
const MAX_THUMB_BYTES = 1024 * 1024
/**
 * What a picture on its way to a Harness or a model may be: its longest side, and its bytes, which base64 makes 4.5 MiB.
 * Some services refuse a larger one, and with it every later turn of the session, whose history then holds it.
 */
const MODEL_IMAGE_PIXELS = 2000
/** The longest side of a picture that goes as it is because nothing here makes it smaller: no service takes more. */
export const MODEL_IMAGE_MOST_PIXELS = 8000
const MODEL_IMAGE_BYTES = (4.5 * 1024 * 1024 * 3) / 4
const CACHE_MAX_ENTRIES = 160
const CACHE_MAX_BYTES = 24 * 1024 * 1024
const MAX_CONCURRENCY = 3
const SIPS_PATH = '/usr/bin/sips'
const SIPS_TIMEOUT_MS = 5_000

const cache = new Map<string, Buffer>()
let cacheBytes = 0
const inflight = new Map<string, Promise<Buffer | undefined>>()
let active = 0
const waiters: Array<() => void> = []

function acquireSlot(): Promise<void> {
  if (active < MAX_CONCURRENCY) {
    active += 1
    return Promise.resolve()
  }
  return new Promise(resolve => {
    waiters.push(() => {
      active += 1
      resolve()
    })
  })
}

function releaseSlot(): void {
  active = Math.max(0, active - 1)
  const next = waiters.shift()
  if (next) next()
}

function cacheGet(key: string): Buffer | undefined {
  const hit = cache.get(key)
  if (!hit) return undefined
  cache.delete(key)
  cache.set(key, hit)
  return hit
}

function cachePut(key: string, value: Buffer): void {
  const existing = cache.get(key)
  if (existing) {
    cacheBytes -= existing.length
    cache.delete(key)
  }
  cache.set(key, value)
  cacheBytes += value.length
  while (cache.size > CACHE_MAX_ENTRIES || cacheBytes > CACHE_MAX_BYTES) {
    const oldest = cache.keys().next().value
    if (!oldest) break
    const dropped = cache.get(oldest)
    cache.delete(oldest)
    if (dropped) cacheBytes -= dropped.length
  }
}

export function clearThumbnailCache(): void {
  cache.clear()
  cacheBytes = 0
}

/** Parses `?variant=thumb&max=360|960|1600`. Returns undefined for normal (full) reads or invalid params. */
export function parseThumbnailRequest(url: string | undefined): ThumbnailSize | undefined {
  if (!url || !url.includes('variant=thumb')) return undefined
  const params = new URL(url, 'http://latch.invalid').searchParams
  if (params.get('variant') !== 'thumb') return undefined
  const raw = Number(params.get('max') ?? '960')
  return ALLOWED_SIZES.has(raw) ? (raw as ThumbnailSize) : undefined
}

function isJpeg(bytes: Buffer): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
}

interface Rendering {
  maxPixels: number
  quality: number
  maxBytes: number
}

async function renderWithSips(source: Buffer, ext: string, { maxPixels, quality, maxBytes }: Rendering): Promise<Buffer | undefined> {
  if (process.platform !== 'darwin' || source.length === 0 || source.length > THUMBNAIL_SOURCE_BYTES) return undefined
  const base = join(tmpdir(), 'latch-thumb-')
  const dir = await mkdtemp(base)
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const inputPath = join(dir, `in.${ext}`)
    const outputPath = join(dir, 'out.jpg')
    await writeFile(inputPath, source, { mode: 0o600 })
    const encode = async (formatOptions: number): Promise<Buffer | undefined> => {
      await execFileAsync(
        SIPS_PATH,
        ['-Z', String(maxPixels), '-s', 'format', 'jpeg', '-s', 'formatOptions', String(formatOptions), inputPath, '--out', outputPath],
        { env: {}, timeout: SIPS_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      )
      const out = await readFile(outputPath)
      return isJpeg(out) && out.length > 0 ? out : undefined
    }
    let out = await encode(quality)
    if (out && out.length > maxBytes) out = await encode(60)
    return out && out.length <= maxBytes ? out : undefined
  } catch {
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Produces a bounded, cached JPEG thumbnail in an isolated `/usr/bin/sips` subprocess (empty env, private temp dir,
 * strict byte caps). Returns undefined if unavailable so callers can gracefully fall back.
 */
export function thumbnailOf(options: {
  etag: string
  mime: string
  maxPixels: ThumbnailSize
  readSource: () => Promise<Buffer | undefined>
}): Promise<Buffer | undefined> {
  const { maxPixels } = options
  return rendered(options, { maxPixels, quality: maxPixels <= 360 ? 72 : 78, maxBytes: MAX_THUMB_BYTES })
}

/** Whether a Harness or a model gets this picture as it is; with `most`, one that cannot be made smaller. */
export function fitsModel({ size, width = 0, height = 0 }: AttachmentRef, most = MODEL_IMAGE_PIXELS): boolean {
  return size <= MODEL_IMAGE_BYTES && Math.max(width, height) <= most
}

/** The JPEG a Harness or a model gets in place of a picture that does not fit; undefined where none can be made. */
export function modelImage(ref: AttachmentRef, readSource: () => Promise<Buffer | undefined>): Promise<Buffer | undefined> {
  // `sips -Z` also enlarges, which a small but heavy picture must not be.
  const longest = Math.max(ref.width ?? 0, ref.height ?? 0) || MODEL_IMAGE_PIXELS
  return rendered(
    { etag: ref.sha256, mime: ref.mime, readSource },
    { maxPixels: Math.min(MODEL_IMAGE_PIXELS, longest), quality: 85, maxBytes: MODEL_IMAGE_BYTES },
  )
}

async function rendered(
  options: { etag: string; mime: string; readSource: () => Promise<Buffer | undefined> },
  rendering: Rendering,
): Promise<Buffer | undefined> {
  const ext = ALLOWED_MIMES[options.mime.toLowerCase()]
  if (!ext || process.platform !== 'darwin') return undefined
  const key = sha256Hex(`${options.etag}:${rendering.maxPixels}:${rendering.maxBytes}:${ext}`)
  const hit = cacheGet(key)
  if (hit) return hit
  const existing = inflight.get(key)
  if (existing) return existing
  const work = (async () => {
    await acquireSlot()
    try {
      const again = cacheGet(key)
      if (again) return again
      const source = await options.readSource()
      if (!source || source.length === 0 || source.length > THUMBNAIL_SOURCE_BYTES) return undefined
      const rendered = await renderWithSips(source, ext, rendering)
      if (rendered) cachePut(key, rendered)
      return rendered
    } finally {
      releaseSlot()
      inflight.delete(key)
    }
  })()
  inflight.set(key, work)
  return work
}

export function sendThumbnail(res: ServerResponse, bytes: Buffer, etag: string): void {
  res.writeHead(200, {
    'content-type': 'image/jpeg',
    'content-length': bytes.length,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox; default-src 'none'",
    'cross-origin-resource-policy': 'same-origin',
    'cache-control': 'private, no-store',
    'x-latch-thumbnail': '1',
    etag,
  })
  res.end(bytes)
}
