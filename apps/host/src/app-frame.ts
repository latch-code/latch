import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'

const manifest = z.strictObject({ file: z.literal('runtime.html'), scriptHash: z.string().regex(/^sha256-[A-Za-z0-9+/]{43}=$/u) })

/**
 * The plugin page frame's policy: an opaque origin (no `allow-same-origin`), the runtime's one inline script by hash and
 * page code only from the Blob the runtime made after checking its hash; no network, workers, subframes, forms or
 * navigation targets. `ancestors`: who may frame it (`'self'` on the Host, `latch://app` in the desktop app).
 */
export function appFrameCsp(scriptHash: string, ancestors = "'self'"): string {
  return `sandbox allow-scripts; default-src 'none'; script-src '${scriptHash}' blob:; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data:; connect-src 'none'; media-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors ${ancestors}`
}

export interface VerifiedAppFrame {
  data: Buffer
  hash: string
  csp: string
  etag: string
  file: string
}

const APP_FRAME_CACHE = new Map<string, { sig: string; frame: VerifiedAppFrame }>()
const APP_FRAME_CACHE_LIMIT = 8

/** The fixed page runtime (`app-frame/runtime.html` in the built UI) with its script hash, checked against the file. */
export async function readAppFrame(uiDir: string): Promise<VerifiedAppFrame> {
  try {
    const directory = join(uiDir, 'app-frame')
    const metaFile = join(directory, 'runtime.json')
    const file = join(directory, 'runtime.html')
    const [metaStat, fileStat] = await Promise.all([stat(metaFile, { bigint: true }), stat(file, { bigint: true })])
    if (metaStat.size > 1024n || fileStat.size > 16n * 1024n * 1024n) throw new Error('oversized')
    const sig = `${metaStat.dev}:${metaStat.ino}:${metaStat.size}:${metaStat.mtimeNs}:${metaStat.ctimeNs}|${fileStat.dev}:${fileStat.ino}:${fileStat.size}:${fileStat.mtimeNs}:${fileStat.ctimeNs}`
    const cached = APP_FRAME_CACHE.get(file)
    if (cached && cached.sig === sig) return cached.frame
    const meta = manifest.parse(JSON.parse(await readFile(metaFile, 'utf8')))
    const data = await readFile(file)
    const scripts = [...data.toString('utf8').matchAll(/<script>([\s\S]*?)<\/script>/gu)]
    if (scripts.length !== 1 || `sha256-${createHash('sha256').update(scripts[0]![1]!).digest('base64')}` !== meta.scriptHash)
      throw new Error('mismatch')
    const etag = `"${createHash('sha256').update(meta.scriptHash).update('\0').update(data).digest('hex').slice(0, 32)}"`
    const frame: VerifiedAppFrame = { data, hash: meta.scriptHash, csp: appFrameCsp(meta.scriptHash), etag, file }
    APP_FRAME_CACHE.delete(file)
    APP_FRAME_CACHE.set(file, { sig, frame })
    while (APP_FRAME_CACHE.size > APP_FRAME_CACHE_LIMIT) {
      const oldest = APP_FRAME_CACHE.keys().next().value
      if (oldest === undefined) break
      APP_FRAME_CACHE.delete(oldest)
    }
    return frame
  } catch {
    throw new AppError(404, 'app-frame-unavailable', '插件页面运行环境不可用，请重新构建 Latch')
  }
}
