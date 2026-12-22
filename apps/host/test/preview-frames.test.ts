import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { readPreviewFrame } from '../src/preview-frames.ts'
import { precompressAssets } from '../src/static-assets.ts'
import { startTestHost } from './helpers/host.ts'

const clean: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close()
})
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'latch-frame-'))
  clean.push(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'index.html'), '<!doctype html><title>Latch</title>')
  await mkdir(join(root, 'preview-frame'))
  await mkdir(join(root, 'assets'))
  const script = 'parent.postMessage({type:"fixture"},"*")'
  const hash = `sha256-${createHash('sha256').update(script).digest('base64')}`
  const html = `<!doctype html><html><body><script>${script}</script></body></html>`
  await writeFile(join(root, 'preview-frame/office.html'), html)
  await writeFile(join(root, 'preview-frame/office.json'), JSON.stringify({ file: 'office.html', scriptHash: hash }))
  for (const name of ['html', 'html-script', 'widget']) {
    await writeFile(join(root, `preview-frame/${name}.html`), html)
    await writeFile(join(root, `preview-frame/${name}.json`), JSON.stringify({ file: `${name}.html`, scriptHash: hash }))
  }
  await writeFile(join(root, 'assets/csv.worker-abcdefgh.js'), 'postMessage(1)')
  return { root, html, hash }
}
describe('document frame static boundary', () => {
  it('binds the final bootstrap bytes to one digest and rejects altered scripts and unknown renderers', async () => {
    const { root, html, hash } = await fixture()
    expect(await readPreviewFrame(root, 'office')).toMatchObject({ data: Buffer.from(html), hash })
    await expect(readPreviewFrame(root, '../index')).rejects.toMatchObject({ code: 'preview-unavailable' })
    await writeFile(join(root, 'preview-frame/office.html'), html.replace('fixture', 'changed'))
    await expect(readPreviewFrame(root, 'office')).rejects.toMatchObject({ code: 'preview-unavailable' })
  })
  it('serves public bootstrap HTML with its own CSP, closes manifest routes and removes network from workers', async () => {
    const { root, hash } = await fixture()
    const host = await startTestHost({ uiDir: root })
    clean.push(() => host.close())
    const frame = await host.raw('unix', 'preview-frame/office.html')
    expect(frame.status).toBe(200)
    expect(frame.headers.get('content-security-policy')).toContain(`script-src '${hash}'`)
    expect(frame.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(frame.headers.get('content-security-policy')).toContain("frame-src 'none'")
    expect(frame.headers.get('content-security-policy')).not.toContain('allow-same-origin')
    expect(frame.headers.get('x-frame-options')).toBeNull()
    expect((await host.raw('unix', 'preview-frame/office.json')).status).toBe(404)
    const worker = await host.raw('unix', 'assets/csv.worker-abcdefgh.js')
    expect(worker.status).toBe(200)
    expect(worker.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(worker.headers.get('content-security-policy')).not.toContain("connect-src 'self'")
  })
  it('refuses top-level browser frame navigation and never serves the script variant over TCP', async () => {
    const { root, hash } = await fixture()
    const host = await startTestHost({ uiDir: root })
    clean.push(() => host.close())
    expect((await host.raw('loopback-tcp', 'preview-frame/html.html')).status).toBe(403)
    const staticFrame = await host.raw('loopback-tcp', 'preview-frame/html.html', { headers: { 'sec-fetch-dest': 'iframe' } })
    expect(staticFrame.status).toBe(200)
    expect(staticFrame.headers.get('content-security-policy')).toContain(`script-src '${hash}'`)
    expect((await host.raw('loopback-tcp', 'preview-frame/html-script.html', { headers: { 'sec-fetch-dest': 'iframe' } })).status).toBe(403)
    expect((await host.raw('loopback-tcp', 'preview-frame/widget.html', { headers: { 'sec-fetch-dest': 'iframe' } })).status).toBe(403)
    const desktop = await host.raw('unix', 'preview-frame/html-script.html')
    expect(desktop.status).toBe(200)
    expect(desktop.headers.get('content-security-policy')).toContain("script-src 'unsafe-inline' 'unsafe-eval'")
    expect(desktop.headers.get('content-security-policy')).toContain("connect-src 'none'")
    const widget = await host.raw('unix', 'preview-frame/widget.html')
    expect(widget.status).toBe(200)
    expect(widget.headers.get('content-security-policy')).toContain("script-src 'unsafe-inline' 'unsafe-eval'")
    expect(widget.headers.get('content-security-policy')).toContain("connect-src 'none'")
    expect(widget.headers.get('content-security-policy')).toContain("frame-src 'none'")
  })

  it('serves precompressed preview frames with ETag and 304 revalidation, rejecting tampered .br and tampered .html', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-frame-br-'))
    clean.push(() => rm(root, { recursive: true, force: true }))
    await writeFile(join(root, 'index.html'), '<!doctype html><title>Latch</title>')
    await mkdir(join(root, 'preview-frame'))
    const script = `parent.postMessage({type:"fixture",pad:"${'a'.repeat(1_500)}"},"*")`
    const hash = `sha256-${createHash('sha256').update(script).digest('base64')}`
    const html = `<!doctype html><html><body><script>${script}</script></body></html>`
    await writeFile(join(root, 'preview-frame/office.html'), html)
    await writeFile(join(root, 'preview-frame/office.json'), JSON.stringify({ file: 'office.html', scriptHash: hash }))
    await precompressAssets(root)

    const host = await startTestHost({ uiDir: root })
    clean.push(() => host.close())

    const br = await host.raw('unix', 'preview-frame/office.html', { headers: { 'accept-encoding': 'gzip, br' } })
    expect(br.status).toBe(200)
    expect(br.headers.get('content-encoding')).toBe('br')
    expect(br.headers.get('vary')).toBe('accept-encoding')
    expect(br.headers.get('cache-control')).toBe('private, no-cache')
    expect(br.headers.get('x-latch-frame-hash')).toBe(hash)
    expect(br.headers.get('content-security-policy')).toContain(`script-src '${hash}'`)
    const etag = br.headers.get('etag')
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/u)
    expect(await br.text()).toBe(html)

    const gz = await host.raw('unix', 'preview-frame/office.html', { headers: { 'accept-encoding': 'gzip' } })
    expect(gz.status).toBe(200)
    expect(gz.headers.get('content-encoding')).toBe('gzip')
    expect(gz.headers.get('etag')).toBe(etag)
    expect(await gz.text()).toBe(html)

    // Matching If-None-Match returns 304 Not Modified with empty body and preserves CSP + ETag.
    const notModified = await host.raw('unix', 'preview-frame/office.html', {
      headers: { 'accept-encoding': 'br', 'if-none-match': etag! },
    })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('etag')).toBe(etag)
    expect(notModified.headers.get('content-security-policy')).toContain(`script-src '${hash}'`)
    expect(await notModified.text()).toBe('')

    // A tampered .br copy must never be served: Host falls back to verified raw HTML.
    await writeFile(join(root, 'preview-frame/office.html.br'), brotliCompressSync(Buffer.from('<html>TAMPERED</html>')))
    const fallback = await host.raw('unix', 'preview-frame/office.html', { headers: { 'accept-encoding': 'br' } })
    expect(fallback.status).toBe(200)
    expect(fallback.headers.get('content-encoding')).toBeNull()
    expect(await fallback.text()).toBe(html)

    // A tampered .html must fail verification (404) even if the client sends a stale If-None-Match.
    await writeFile(join(root, 'preview-frame/office.html'), html.replace('fixture', 'tampered'))
    const rejected = await host.raw('unix', 'preview-frame/office.html', { headers: { 'if-none-match': etag! } })
    expect(rejected.status).toBe(404)
  })
})
