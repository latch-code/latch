import type { IncomingMessage, ServerResponse } from 'node:http'
import { sep } from 'node:path'
import { brotliCompress, brotliCompressSync, constants as zlibConstants, gzip, gzipSync } from 'node:zlib'
import { promisify } from 'node:util'
import { timedSync } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'

const brotliCompressAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

export const KIB = 1024

export type ResponseEncoding = 'br' | 'gzip'

const COMPRESS_MIN_BYTES = 1024
/** Auth, enrollment, pairing, device-credential, provider and MCP config routes stay uncompressed (BREACH hygiene). */
const NO_COMPRESS_PREFIXES = [
  '/link/api/enrollments',
  '/link/api/enrollment-info',
  '/link/api/credentials',
  '/link/api/native/',
  '/link/api/devices',
  '/link/api/providers',
  '/link/api/mcp',
]

export function canCompressPath(url: string | undefined): boolean {
  if (!url) return false
  const path = url.split('?', 1)[0] ?? ''
  return !NO_COMPRESS_PREFIXES.some(prefix => path === prefix || path.startsWith(prefix))
}

/** The encodings `accept-encoding` takes, of the two the Host writes, ignoring disabled (`q=0`) tokens. */
export function acceptedEncodings(req: IncomingMessage | undefined): ReadonlySet<ResponseEncoding> {
  const accepted = new Set<ResponseEncoding>()
  const raw = req?.headers['accept-encoding']
  if (typeof raw !== 'string' || !raw) return accepted
  for (const part of raw.split(',')) {
    const [tokenRaw, ...params] = part.split(';')
    const token = tokenRaw?.trim().toLowerCase()
    if (token !== 'br' && token !== 'gzip') continue
    let disabled = false
    for (const param of params) {
      const [key, value] = param.split('=')
      if (key?.trim().toLowerCase() === 'q') {
        const q = Number(value?.trim())
        if (Number.isFinite(q) && q <= 0) disabled = true
      }
    }
    if (!disabled) accepted.add(token)
  }
  return accepted
}

/** Negotiates `br` over `gzip` from `accept-encoding`, ignoring disabled (`q=0`) tokens. */
export function chooseEncoding(req: IncomingMessage | undefined): ResponseEncoding | undefined {
  const accepted = acceptedEncodings(req)
  return accepted.has('br') ? 'br' : accepted.has('gzip') ? 'gzip' : undefined
}

/**
 * Below this size a body is compressed on the event loop; from it on, every other request would wait for it as it
 * grows, so `jsonText` compresses it off the loop.
 */
const SYNC_MAX_BYTES = 8 * KIB

function compressBuffer(raw: Buffer, encoding: ResponseEncoding): Buffer {
  if (encoding === 'br') {
    return brotliCompressSync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 2,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })
  }
  return gzipSync(raw, { level: 4 })
}

export async function compressBufferAsync(raw: Buffer, encoding: ResponseEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return (await brotliCompressAsync(raw, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 2,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
      },
    })) as Buffer
  }
  return (await gzipAsync(raw, { level: 4 })) as Buffer
}

function isUnixSocketRequest(req: IncomingMessage | undefined): boolean {
  return req?.headers?.host === 'latch.unix'
}

export async function jsonBody(req: IncomingMessage, limit = 32 * KIB): Promise<unknown> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new AppError(415, 'content-type', '请使用 JSON 请求')
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > limit) throw new AppError(413, 'body-too-large', '请求内容过长')
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new AppError(400, 'invalid-json', '请求不是有效的 JSON')
  }
}

/** Like `jsonBody`, but an empty body (or none) reads as `{}`. */
export async function optionalJsonBody(req: IncomingMessage, limit = 32 * KIB): Promise<unknown> {
  const length = req.headers['content-length']
  if (!req.headers['content-type'] && (length === undefined || length === '0')) {
    for await (const _chunk of req) throw new AppError(415, 'content-type', '请使用 JSON 请求')
    return {}
  }
  return jsonBody(req, limit)
}

/** Returns the body's size in bytes. */
export function json(res: ServerResponse, value: unknown, status = 200): number {
  return jsonText(
    res,
    timedSync(
      'response.json',
      () => JSON.stringify(value),
      text => text.length,
    ),
    status,
  )
}

/** Writes an already serialized JSON response without a second pass over its contents, compressing eligible payloads when requested. */
export function jsonText(res: ServerResponse, body: string, status = 200): number {
  const bytes = Buffer.byteLength(body, 'utf8')
  const req = res.req
  if (
    status >= 200
    && status < 300
    && bytes >= COMPRESS_MIN_BYTES
    && req?.method !== 'HEAD'
    && !isUnixSocketRequest(req)
    && canCompressPath(req?.url)
  ) {
    const encoding = chooseEncoding(req)
    if (encoding && bytes >= SYNC_MAX_BYTES) {
      // Off the event loop, as `jsonTextAsync` does, for a caller that does not wait. The headers go now, so the response
      // counts as answered at once (a later failure destroys it instead of writing a second answer); its length is not
      // known yet, so the body goes chunked. JSON this large always comes out smaller.
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-encoding': encoding,
        vary: 'accept-encoding',
      })
      compressBufferAsync(Buffer.from(body, 'utf8'), encoding).then(
        compressed => {
          if (!res.destroyed && !res.writableEnded) res.end(compressed)
        },
        () => res.destroy(),
      )
      return bytes
    }
    if (encoding) {
      const compressed = compressBuffer(Buffer.from(body, 'utf8'), encoding)
      if (compressed.length + 32 < bytes) {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-encoding': encoding,
          vary: 'accept-encoding',
          'content-length': compressed.length,
        })
        res.end(compressed)
        return compressed.length
      }
    }
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
  return bytes
}

/**
 * Async variant of `jsonText` for large responses (`snapshot`, `tasks/:id`): offloads Brotli/gzip compression to
 * libuv's threadpool so the Host event loop never freezes, and skips compression on local sockets (`host.sock`/loopback).
 */
export async function jsonTextAsync(
  res: ServerResponse,
  body: string,
  status = 200,
  options: { skipCompression?: boolean; beforeSend?: () => void } = {},
): Promise<number> {
  const bytes = Buffer.byteLength(body, 'utf8')
  const req = res.req
  if (
    !options.skipCompression
    && status >= 200
    && status < 300
    && bytes >= COMPRESS_MIN_BYTES
    && req?.method !== 'HEAD'
    && !isUnixSocketRequest(req)
    && canCompressPath(req?.url)
  ) {
    const encoding = chooseEncoding(req)
    if (encoding) {
      const raw = timedSync('response.send', () => Buffer.from(body, 'utf8'), bytes)
      const compressed = await compressBufferAsync(raw, encoding)
      if (res.destroyed || res.writableEnded) return 0
      if (compressed.length + 32 < bytes) {
        options.beforeSend?.()
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-encoding': encoding,
          vary: 'accept-encoding',
          'content-length': compressed.length,
        })
        res.end(compressed)
        return compressed.length
      }
    }
  }
  if (res.destroyed || res.writableEnded) return 0
  options.beforeSend?.()
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  timedSync('response.send', () => res.end(body), bytes)
  return bytes
}

export function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new AppError(400, 'invalid-path', '请求路径编码无效')
  }
}

export function isWithin(path: string, parent: string): boolean {
  return path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep)
}

/** Either path contains the other. */
export function overlaps(a: string, b: string): boolean {
  return isWithin(a, b) || isWithin(b, a)
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function codeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined
}

export const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

export const UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; frame-src 'self' blob:; object-src 'none'; require-trusted-types-for 'script'; trusted-types latch-runtime; frame-ancestors 'none'; base-uri 'none'"
