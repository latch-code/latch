import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, brotliDecompress, constants as zlibConstants, gunzip, gzip } from 'node:zlib'
import { acceptedEncodings, type ResponseEncoding } from './http-util.ts'

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)
const brotliDecompressAsync = promisify(brotliDecompress)
const gunzipAsync = promisify(gunzip)

/** What the page build carries compressed next to itself (`.br`, `.gz`): its hashed text assets and fixed frame HTML. */
const COMPRESSED_KINDS = new Set(['.js', '.mjs', '.css', '.svg', '.json', '.webmanifest'])
const FRAME_HTML = /^(?:preview-frame\/(?:office|diagram|html|html-script|widget)|app-frame\/runtime)\.html$/u
const SUFFIX: Record<ResponseEncoding, string> = { br: '.br', gzip: '.gz' }
/** Smaller files are served as they are: their compressed form saves less than a round of headers. */
const MIN_BYTES = 1024

/** Whether `relativePath` under the page build may have compressed copies, so its answer varies by `accept-encoding`. */
export const compressedKind = (relativePath: string): boolean =>
  (relativePath.startsWith('assets/') && COMPRESSED_KINDS.has(extname(relativePath))) || FRAME_HTML.test(relativePath)

async function compressFile(path: string, totals: { files: number; raw: number; br: number; gzip: number }): Promise<void> {
  const data = await readFile(path)
  if (data.length < MIN_BYTES) return
  const [br, gz] = await Promise.all([
    brotliAsync(data, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: data.length,
      },
    }),
    gzipAsync(data, { level: 9 }),
  ])
  totals.files++
  totals.raw += data.length
  if (br.length < data.length) {
    await writeFile(path + SUFFIX.br, br)
    totals.br += br.length
  }
  if (gz.length < data.length) {
    await writeFile(path + SUFFIX.gzip, gz)
    totals.gzip += gz.length
  }
}

/**
 * Writes `name.br` (Brotli at its best) and `name.gz` next to each hashed text asset and fixed preview/app frame HTML
 * of a page build, once, when the build is made, so a Host serves them as files and never compresses them while a
 * browser waits. A copy that is not smaller is not written.
 */
export async function precompressAssets(buildDir: string): Promise<{ files: number; raw: number; br: number; gzip: number }> {
  const totals = { files: 0, raw: 0, br: 0, gzip: 0 }
  const assetsDir = join(buildDir, 'assets')
  for (const name of await readdir(assetsDir).catch(() => [] as string[])) {
    if (!compressedKind(`assets/${name}`)) continue
    await compressFile(join(assetsDir, name), totals)
  }
  for (const sub of ['preview-frame', 'app-frame'] as const) {
    const dir = join(buildDir, sub)
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (!FRAME_HTML.test(`${sub}/${name}`)) continue
      await compressFile(join(dir, name), totals)
    }
  }
  return totals
}

/**
 * The compressed copy of a built asset that the request accepts, Brotli first: its bytes and encoding, or undefined
 * when the request takes none or the build has none (an older build, or a copy that would not have been smaller).
 */
export async function compressedAsset(
  req: IncomingMessage,
  file: string,
  relativePath: string,
): Promise<{ data: Buffer; encoding: ResponseEncoding } | undefined> {
  if (!compressedKind(relativePath)) return undefined
  const accepted = acceptedEncodings(req)
  for (const encoding of ['br', 'gzip'] as const) {
    if (!accepted.has(encoding)) continue
    const copy = file + SUFFIX[encoding]
    // Asset names carry their content's hash, so a copy under the name is of that content.
    try {
      return { data: await readFile(copy), encoding }
    } catch {
      continue
    }
  }
  return undefined
}

interface VerifiedFrameCopy {
  sig: string
  data: Buffer | undefined
}
const VERIFIED_FRAME_COPIES = new Map<string, VerifiedFrameCopy>()
const FRAME_COPY_CACHE_LIMIT = 32

/**
 * Serves a precompressed `.br`/`.gz` copy of a fixed frame HTML only after verifying (once per file stat pair) that
 * decompressing it produces the exact hash-verified `raw` HTML bytes.
 */
export async function verifiedCompressedFrame(
  req: IncomingMessage,
  file: string,
  raw: Buffer,
  rawEtag: string,
): Promise<{ data: Buffer; encoding: ResponseEncoding } | undefined> {
  const accepted = acceptedEncodings(req)
  for (const encoding of ['br', 'gzip'] as const) {
    if (!accepted.has(encoding)) continue
    const copy = file + SUFFIX[encoding]
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(copy, { bigint: true })
      if (!info.isFile()) continue
    } catch {
      continue
    }
    const sig = `${rawEtag}\0${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
    const cached = VERIFIED_FRAME_COPIES.get(copy)
    if (cached && cached.sig === sig) {
      if (cached.data) return { data: cached.data, encoding }
      continue
    }
    try {
      const compressed = await readFile(copy)
      const roundTripped =
        encoding === 'br'
          ? ((await brotliDecompressAsync(compressed, { maxOutputLength: raw.length + 1 })) as Buffer)
          : ((await gunzipAsync(compressed, { maxOutputLength: raw.length + 1 })) as Buffer)
      const valid = roundTripped.equals(raw) ? compressed : undefined
      VERIFIED_FRAME_COPIES.delete(copy)
      VERIFIED_FRAME_COPIES.set(copy, { sig, data: valid })
      while (VERIFIED_FRAME_COPIES.size > FRAME_COPY_CACHE_LIMIT) {
        const oldest = VERIFIED_FRAME_COPIES.keys().next().value
        if (oldest === undefined) break
        VERIFIED_FRAME_COPIES.delete(oldest)
      }
      if (valid) return { data: valid, encoding }
    } catch {
      VERIFIED_FRAME_COPIES.delete(copy)
      VERIFIED_FRAME_COPIES.set(copy, { sig, data: undefined })
    }
  }
  return undefined
}
