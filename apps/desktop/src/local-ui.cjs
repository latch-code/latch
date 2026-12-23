'use strict'
// Serves Mac Desktop's own static workspace UI (`dist/web`) into remote computer partitions (`latch://h-<hostId>/`)
// and verified fixed frame bootstraps (`latch-frame://h-<hostId>/...`) without fetching HTML/JS/CSS over SSH or WAN.
// Every file access is allowlisted, opened with O_NOFOLLOW inside the real uiDir root, size-bounded, and for frame
// bootstraps checked against its build-time SHA-256 script hash. Remote computers NEVER receive `html-script.html`.
const { createHash } = require('node:crypto')
const { constants: fsConstants, existsSync } = require('node:fs')
const { open, readdir, realpath, stat } = require('node:fs/promises')
const { extname, join, resolve, sep } = require('node:path')
const { promisify } = require('node:util')
const { brotliDecompress, gunzip } = require('node:zlib')
const { HTML_CSP, acceptsEncoding, appFrameCsp, errorResponse, isAppFrameUrl, previewFrameCsp, previewFrameName } = require('./proxy.cjs')

const brotliDecompressAsync = promisify(brotliDecompress)
const gunzipAsync = promisify(gunzip)

const WORKER_CSP = "default-src 'none'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'"
const HASH_PATTERN = /^sha256-[A-Za-z0-9+/]{43}=$/u
/** Directories strictly served via `serveFrame` (SHA-256 verified bootstraps), never as plain static assets. */
const FRAME_ROOT_DIRS = new Set(['preview-frame', 'app-frame'])
const COMPRESSED_ASSET_EXTS = new Set(['.js', '.mjs', '.css', '.svg', '.json', '.webmanifest'])
const MAX_STATIC_BYTES = 32 * 1024 * 1024
const MAX_FRAME_META_BYTES = 1024
const MAX_PREVIEW_FRAME_BYTES = 32 * 1024 * 1024
const MAX_APP_FRAME_BYTES = 16 * 1024 * 1024
const ASSET_CACHE_MAX_BYTES = 24 * 1024 * 1024
const ASSET_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024
const MAX_MANIFEST_DEPTH = 8
const MAX_MANIFEST_FILES = 4096

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
}

/** Normalizes a `/link/...` pathname into a relative path without traversal, backslashes or control characters. */
function normalizeStaticRelativePath(pathname) {
  if (typeof pathname !== 'string') return undefined
  if (pathname === '/link' || pathname === '/link/' || pathname === '/link/index.html') return 'index.html'
  if (!pathname.startsWith('/link/')) return undefined
  let relative
  try {
    relative = decodeURIComponent(pathname.slice('/link/'.length))
  } catch {
    return undefined
  }
  if (!relative || relative.startsWith('/') || relative.includes('\0') || relative.includes('\\')) return undefined
  if (/[\u0000-\u001f\u007f]/u.test(relative)) return undefined
  const parts = relative.split('/')
  if (parts.some(part => part === '' || part === '.' || part === '..')) return undefined
  if (FRAME_ROOT_DIRS.has(parts[0])) return undefined
  if (relative.endsWith('.br') || relative.endsWith('.gz')) return undefined
  return relative
}

/** Builds a bounded allowlist directly from the real regular files in `dist/web`, never following symlinks. */
async function scanUiManifest(rootReal) {
  /** @type {Set<string>} */
  const files = new Set()
  async function walk(relPrefix, depth) {
    if (depth > MAX_MANIFEST_DEPTH || files.size >= MAX_MANIFEST_FILES) return
    const dirPath = relPrefix ? join(rootReal, relPrefix) : rootReal
    let entries
    try {
      entries = await readdir(dirPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (files.size >= MAX_MANIFEST_FILES) break
      const name = entry.name
      if (!name || name === '.' || name === '..' || name.startsWith('.')) continue
      if (entry.isSymbolicLink()) continue
      const rel = relPrefix ? `${relPrefix}/${name}` : name
      if (entry.isDirectory()) {
        if (depth === 0 && FRAME_ROOT_DIRS.has(name)) continue
        await walk(rel, depth + 1)
      } else if (entry.isFile()) {
        if (name.endsWith('.br') || name.endsWith('.gz')) continue
        files.add(rel)
      }
    }
  }
  await walk('', 0)
  return files
}

async function readRegularFileInside(rootReal, relativePath, maxBytes) {
  const candidate = resolve(rootReal, relativePath)
  if (!candidate.startsWith(rootReal + sep)) return undefined
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
  let handle
  try {
    handle = await open(candidate, flags)
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.size > BigInt(maxBytes)) return undefined
    const real = await realpath(candidate)
    if (!real.startsWith(rootReal + sep)) return undefined
    const data = await handle.readFile()
    if (data.length > maxBytes) return undefined
    const sig = `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    return { data, sig, file: real }
  } catch {
    return undefined
  } finally {
    await handle?.close()
  }
}

function createLocalUi({ uiDir }) {
  const resolvedDir = typeof uiDir === 'string' && uiDir ? resolve(uiDir) : undefined
  /** @type {Promise<string | undefined> | undefined} */
  let realRootPromise
  /** @type {{ sig: string, files: Set<string> } | undefined} */
  let manifestCache
  /** @type {Promise<{ sig: string, files: Set<string> } | undefined> | undefined} */
  let manifestReading
  /** @type {Map<string, { data: Buffer, encoding?: string, contentType: string, csp: string, immutable: boolean }>} */
  const assetCache = new Map()
  let assetCacheBytes = 0
  /** @type {Map<string, { sig: string, data: Buffer, hash: string, etag: string, file: string, compressed: Map<string, { sig: string, data: Buffer | undefined }> }>} */
  const frameCache = new Map()

  function getRealRoot() {
    if (!resolvedDir) return Promise.resolve(undefined)
    realRootPromise ??= (async () => {
      try {
        const root = await realpath(resolvedDir)
        const indexStat = await stat(join(root, 'index.html'))
        return indexStat.isFile() ? root : undefined
      } catch {
        return undefined
      }
    })()
    return realRootPromise
  }

  async function getManifest(rootReal) {
    let indexStat
    try {
      indexStat = await stat(join(rootReal, 'index.html'), { bigint: true })
    } catch {
      return undefined
    }
    if (!indexStat.isFile()) return undefined
    const sig = `${indexStat.dev}:${indexStat.ino}:${indexStat.size}:${indexStat.mtimeNs}:${indexStat.ctimeNs}`
    if (manifestCache && manifestCache.sig === sig) return manifestCache.files
    if (!manifestReading) {
      manifestReading = (async () => {
        const files = await scanUiManifest(rootReal)
        const next = { sig, files }
        if (manifestCache && manifestCache.sig !== sig) {
          assetCache.clear()
          assetCacheBytes = 0
        }
        manifestCache = next
        return next
      })().finally(() => {
        manifestReading = undefined
      })
    }
    const built = await manifestReading
    return built?.files
  }

  function available() {
    if (!resolvedDir) return false
    try {
      return existsSync(join(resolvedDir, 'index.html'))
    } catch {
      return false
    }
  }

  function putAssetCache(key, entry) {
    if (entry.data.length > ASSET_CACHE_MAX_ENTRY_BYTES) return
    const existing = assetCache.get(key)
    if (existing) {
      assetCacheBytes -= existing.data.length
      assetCache.delete(key)
    }
    while (assetCacheBytes + entry.data.length > ASSET_CACHE_MAX_BYTES && assetCache.size > 0) {
      const oldestKey = assetCache.keys().next().value
      if (oldestKey === undefined) break
      const oldest = assetCache.get(oldestKey)
      if (oldest) assetCacheBytes -= oldest.data.length
      assetCache.delete(oldestKey)
    }
    assetCache.set(key, entry)
    assetCacheBytes += entry.data.length
  }

  function preferredEncoding(request) {
    const header = request.headers?.get?.('accept-encoding') ?? ''
    if (acceptsEncoding(header, 'br')) return 'br'
    if (acceptsEncoding(header, 'gzip')) return 'gzip'
    return undefined
  }

  function localMissingResponse() {
    const res = errorResponse(404, 'local-ui-missing', '本机桌面端缺少页面资源，请重新加载或修复桌面端')
    res.headers.set('x-latch-ui-source', 'local')
    return res
  }

  /** Serves a static UI asset (`index.html`, `recovery.js`, `assets/*`, `preview-assets/*`, `licenses/*`) directly from local `dist/web`. */
  async function serveAsset(request, pathname) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return errorResponse(405, 'method-not-allowed', '不支持此操作')
    const relative = normalizeStaticRelativePath(pathname)
    if (!relative) return localMissingResponse()
    const rootReal = await getRealRoot()
    if (!rootReal) return localMissingResponse()
    const manifest = await getManifest(rootReal)
    if (!manifest || !manifest.has(relative)) return localMissingResponse()
    const immutable = relative.startsWith('assets/')
    const canCompress = immutable && COMPRESSED_ASSET_EXTS.has(extname(relative))
    const wantedEncoding = canCompress ? preferredEncoding(request) : undefined
    const cacheKey = `${relative}\0${wantedEncoding ?? 'identity'}`
    if (immutable) {
      const cached = assetCache.get(cacheKey)
      if (cached) {
        assetCache.delete(cacheKey)
        assetCache.set(cacheKey, cached)
        return assetResponse(request.method, cached)
      }
    }
    let data
    let encoding
    if (wantedEncoding) {
      const suffix = wantedEncoding === 'br' ? '.br' : '.gz'
      const compressed = await readRegularFileInside(rootReal, relative + suffix, MAX_STATIC_BYTES)
      if (compressed) {
        data = compressed.data
        encoding = wantedEncoding
      }
    }
    if (!data) {
      const raw = await readRegularFileInside(rootReal, relative, MAX_STATIC_BYTES)
      if (!raw) return localMissingResponse()
      data = raw.data
    }
    const contentType = MIME[extname(relative)] ?? 'application/octet-stream'
    const csp = /\.worker(?:\.min)?-[A-Za-z0-9_~-]+\.m?js$/u.test(relative) ? WORKER_CSP : HTML_CSP
    const entry = { data, ...(encoding ? { encoding } : {}), contentType, csp, immutable }
    if (immutable) putAssetCache(cacheKey, entry)
    return assetResponse(request.method, entry)
  }

  function assetResponse(method, entry) {
    const headers = new Headers({
      'content-type': entry.contentType,
      'content-security-policy': entry.csp,
      'x-content-type-options': 'nosniff',
      'x-latch-ui-source': 'local',
      'cache-control': entry.immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'content-length': String(entry.data.length),
    })
    if (entry.encoding) {
      headers.set('content-encoding', entry.encoding)
      headers.set('vary', 'accept-encoding')
    } else if (entry.immutable) {
      headers.set('vary', 'accept-encoding')
    }
    return new Response(method === 'HEAD' ? null : entry.data, { status: 200, headers })
  }

  async function readVerifiedFrame(rootReal, subDir, name, maxBytes) {
    const metaRel = `${subDir}/${name}.json`
    const htmlRel = `${subDir}/${name}.html`
    const [metaStat, htmlStat] = await Promise.all([
      stat(join(rootReal, metaRel), { bigint: true }).catch(() => undefined),
      stat(join(rootReal, htmlRel), { bigint: true }).catch(() => undefined),
    ])
    if (!metaStat?.isFile() || !htmlStat?.isFile()) return undefined
    const sig = `${metaStat.dev}:${metaStat.ino}:${metaStat.size}:${metaStat.mtimeNs}:${metaStat.ctimeNs}|${htmlStat.dev}:${htmlStat.ino}:${htmlStat.size}:${htmlStat.mtimeNs}:${htmlStat.ctimeNs}`
    const cached = frameCache.get(htmlRel)
    if (cached && cached.sig === sig) return cached
    const [metaFile, htmlFile] = await Promise.all([
      readRegularFileInside(rootReal, metaRel, MAX_FRAME_META_BYTES),
      readRegularFileInside(rootReal, htmlRel, maxBytes),
    ])
    if (!metaFile || !htmlFile) return undefined
    let meta
    try {
      meta = JSON.parse(metaFile.data.toString('utf8'))
    } catch {
      return undefined
    }
    if (
      !meta
      || typeof meta !== 'object'
      || meta.file !== `${name}.html`
      || typeof meta.scriptHash !== 'string'
      || !HASH_PATTERN.test(meta.scriptHash)
    )
      return undefined
    const scripts = [...htmlFile.data.toString('utf8').matchAll(/<script>([\s\S]*?)<\/script>/gu)]
    if (scripts.length !== 1 || `sha256-${createHash('sha256').update(scripts[0][1]).digest('base64')}` !== meta.scriptHash)
      return undefined
    const etag = `"${createHash('sha256').update(meta.scriptHash).update('\0').update(htmlFile.data).digest('hex').slice(0, 32)}"`
    const entry = { sig, data: htmlFile.data, hash: meta.scriptHash, etag, file: htmlRel, compressed: new Map() }
    frameCache.set(htmlRel, entry)
    return entry
  }

  async function readVerifiedCompressedFrame(rootReal, frame, encoding) {
    const suffix = encoding === 'br' ? '.br' : '.gz'
    const rel = frame.file + suffix
    const copy = await readRegularFileInside(rootReal, rel, frame.data.length)
    if (!copy) return undefined
    const cached = frame.compressed.get(encoding)
    if (cached && cached.sig === copy.sig) return cached.data
    try {
      const roundTripped =
        encoding === 'br'
          ? await brotliDecompressAsync(copy.data, { maxOutputLength: frame.data.length + 1 })
          : await gunzipAsync(copy.data, { maxOutputLength: frame.data.length + 1 })
      const valid = Buffer.isBuffer(roundTripped) && roundTripped.equals(frame.data) ? copy.data : undefined
      frame.compressed.set(encoding, { sig: copy.sig, data: valid })
      return valid
    } catch {
      frame.compressed.set(encoding, { sig: copy.sig, data: undefined })
      return undefined
    }
  }

  /** Serves verified local `preview-frame` (`office`, `diagram`, `html` only — NEVER `html-script`) or `app-frame` for `home`. */
  async function serveFrame(request, home, ancestorHome = home) {
    if (request.method !== 'GET' && request.method !== 'HEAD') return errorResponse(404, 'not-found', '页面不存在')
    const isApp = isAppFrameUrl(request.url, home)
    const previewName = isApp ? undefined : previewFrameName(request.url, home)
    // Extra defense-in-depth: remote homes can never obtain `html-script`.
    if (!isApp && (previewName === undefined || previewName === 'html-script')) return errorResponse(404, 'not-found', '页面不存在')
    const rootReal = await getRealRoot()
    if (!rootReal) return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
    const frame = isApp
      ? await readVerifiedFrame(rootReal, 'app-frame', 'runtime', MAX_APP_FRAME_BYTES)
      : await readVerifiedFrame(rootReal, 'preview-frame', previewName, MAX_PREVIEW_FRAME_BYTES)
    if (!frame) return errorResponse(404, 'preview-unavailable', '文档预览器不可用')
    const encoding = preferredEncoding(request)
    const compressed = encoding ? await readVerifiedCompressedFrame(rootReal, frame, encoding) : undefined
    const payload = compressed ?? frame.data
    const headers = new Headers({
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-latch-ui-source': 'local',
      'referrer-policy': 'no-referrer',
      'content-security-policy': isApp ? appFrameCsp(frame.hash, ancestorHome) : previewFrameCsp(previewName, frame.hash, ancestorHome),
      'content-length': String(payload.length),
      vary: 'accept-encoding',
    })
    if (compressed && encoding) headers.set('content-encoding', encoding)
    return new Response(request.method === 'HEAD' ? null : payload, { status: 200, headers })
  }

  async function hasAsset(pathname) {
    if (!available()) return false
    const relative = normalizeStaticRelativePath(pathname)
    if (!relative) return false
    const rootReal = await getRealRoot()
    if (!rootReal) return false
    const manifest = await getManifest(rootReal)
    return Boolean(manifest?.has(relative))
  }

  return {
    available,
    hasAsset,
    serveAsset,
    serveFrame,
    clearCache() {
      assetCache.clear()
      assetCacheBytes = 0
      frameCache.clear()
      manifestCache = undefined
      manifestReading = undefined
      realRootPromise = undefined
    },
  }
}

module.exports = { createLocalUi, normalizeStaticRelativePath, scanUiManifest }
