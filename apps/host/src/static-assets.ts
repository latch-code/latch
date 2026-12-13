import { readdir, readFile, writeFile } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { extname, join } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib'
import { acceptedEncodings, type ResponseEncoding } from './http-util.ts'

const brotliAsync = promisify(brotliCompress)
const gzipAsync = promisify(gzip)

/** What the page build carries compressed next to itself (`.br`, `.gz`): its hashed text assets. */
const COMPRESSED_KINDS = new Set(['.js', '.mjs', '.css', '.svg', '.json', '.webmanifest'])
const SUFFIX: Record<ResponseEncoding, string> = { br: '.br', gzip: '.gz' }
/** Smaller files are served as they are: their compressed form saves less than a round of headers. */
const MIN_BYTES = 1024

/** Whether `relativePath` under the page build may have compressed copies, so its answer varies by `accept-encoding`. */
export const compressedKind = (relativePath: string): boolean =>
  relativePath.startsWith('assets/') && COMPRESSED_KINDS.has(extname(relativePath))

/**
 * Writes `name.br` (Brotli at its best) and `name.gz` next to each hashed text asset of a page build, once, when the
 * build is made, so a Host serves them as files and never compresses the page while a browser waits. A copy that is
 * not smaller is not written.
 */
export async function precompressAssets(buildDir: string): Promise<{ files: number; raw: number; br: number; gzip: number }> {
  const directory = join(buildDir, 'assets')
  const totals = { files: 0, raw: 0, br: 0, gzip: 0 }
  for (const name of await readdir(directory)) {
    if (!compressedKind(`assets/${name}`)) continue
    const path = join(directory, name)
    const data = await readFile(path)
    if (data.length < MIN_BYTES) continue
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
