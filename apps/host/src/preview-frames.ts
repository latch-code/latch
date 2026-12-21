import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'

const manifest = z
  .object({
    file: z.enum(['office.html', 'diagram.html', 'html.html', 'html-script.html', 'widget.html']),
    scriptHash: z.string().regex(/^sha256-[A-Za-z0-9+/]{43}=$/u),
  })
  .strict()
export const WORKER_CSP = "default-src 'none'; script-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'"

export interface VerifiedFrame {
  data: Buffer
  hash: string
  csp: string
  etag: string
  file: string
}

const PREVIEW_FRAME_CACHE = new Map<string, { sig: string; frame: VerifiedFrame }>()
const PREVIEW_FRAME_CACHE_LIMIT = 16

/** A renderer gets one fixed application bootstrap, never arbitrary HTML from the workspace. */
export async function readPreviewFrame(uiDir: string, name: string): Promise<VerifiedFrame> {
  if (!['office', 'diagram', 'html', 'html-script', 'widget'].includes(name))
    throw new AppError(404, 'preview-unavailable', '没有这个文档预览器')
  try {
    const directory = join(uiDir, 'preview-frame')
    const metaFile = join(directory, `${name}.json`)
    const file = join(directory, `${name}.html`)
    const [metaStat, fileStat] = await Promise.all([stat(metaFile, { bigint: true }), stat(file, { bigint: true })])
    if (metaStat.size > 1024n || fileStat.size > 32n * 1024n * 1024n) throw new Error('oversized')
    const sig = `${metaStat.dev}:${metaStat.ino}:${metaStat.size}:${metaStat.mtimeNs}:${metaStat.ctimeNs}|${fileStat.dev}:${fileStat.ino}:${fileStat.size}:${fileStat.mtimeNs}:${fileStat.ctimeNs}`
    const cached = PREVIEW_FRAME_CACHE.get(file)
    if (cached && cached.sig === sig) return cached.frame
    const meta = manifest.parse(JSON.parse(await readFile(metaFile, 'utf8')))
    if (meta.file !== `${name}.html`) throw new Error('mismatch')
    const data = await readFile(file)
    const source = data.toString('utf8')
    const scripts = [...source.matchAll(/<script>([\s\S]*?)<\/script>/gu)]
    if (scripts.length !== 1 || `sha256-${createHash('sha256').update(scripts[0]![1]!).digest('base64')}` !== meta.scriptHash)
      throw new Error('mismatch')
    const scriptsPolicy = name === 'html-script' || name === 'widget' ? "'unsafe-inline' 'unsafe-eval'" : `'${meta.scriptHash}'`
    const csp = `sandbox allow-scripts; default-src 'none'; script-src ${scriptsPolicy}; style-src 'unsafe-inline'; img-src blob: data:; font-src blob: data:; media-src blob: data:; worker-src 'none'; frame-src 'none'; object-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'`
    const etag = `"${createHash('sha256').update(meta.scriptHash).update('\0').update(data).digest('hex').slice(0, 32)}"`
    const frame: VerifiedFrame = { data, hash: meta.scriptHash, csp, etag, file }
    PREVIEW_FRAME_CACHE.delete(file)
    PREVIEW_FRAME_CACHE.set(file, { sig, frame })
    while (PREVIEW_FRAME_CACHE.size > PREVIEW_FRAME_CACHE_LIMIT) {
      const oldest = PREVIEW_FRAME_CACHE.keys().next().value
      if (oldest === undefined) break
      PREVIEW_FRAME_CACHE.delete(oldest)
    }
    return frame
  } catch {
    throw new AppError(404, 'preview-unavailable', '文档预览器不可用，请重新构建 Latch')
  }
}
