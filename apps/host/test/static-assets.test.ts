import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { precompressAssets } from '../src/static-assets.ts'
import { startTestHost } from './helpers/host.ts'

const clean: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close()
})

const SCRIPT = `export const rows = [${Array.from({ length: 400 }, (_, i) => `'row ${i}'`).join(', ')}]\n`

async function build() {
  const root = await mkdtemp(join(tmpdir(), 'latch-assets-'))
  clean.push(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, 'index.html'), '<!doctype html><title>Latch</title>')
  await writeFile(join(root, 'assets/index-abcdefgh.js'), SCRIPT)
  await writeFile(join(root, 'assets/tiny-abcdefgh.js'), 'export {}\n')
  await writeFile(join(root, 'assets/logo-abcdefgh.png'), Buffer.alloc(4096, 7))
  return root
}

describe('the page build’s compressed copies', () => {
  it('are written once at build time next to each hashed text asset that they make smaller', async () => {
    const root = await build()
    const totals = await precompressAssets(root)
    expect(totals.files).toBe(1)
    expect((await readdir(join(root, 'assets'))).sort()).toEqual([
      'index-abcdefgh.js',
      'index-abcdefgh.js.br',
      'index-abcdefgh.js.gz',
      'logo-abcdefgh.png',
      'tiny-abcdefgh.js',
    ])
    expect(brotliDecompressSync(await readFile(join(root, 'assets/index-abcdefgh.js.br'))).toString()).toBe(SCRIPT)
    expect(gunzipSync(await readFile(join(root, 'assets/index-abcdefgh.js.gz'))).toString()).toBe(SCRIPT)
  })

  it('are served to a browser that takes them, Brotli first, and the file itself otherwise', async () => {
    const root = await build()
    await precompressAssets(root)
    const host = await startTestHost({ uiDir: root })
    clean.push(() => host.close())
    const path = 'assets/index-abcdefgh.js'

    const br = await host.raw('loopback-tcp', path, { headers: { 'accept-encoding': 'gzip, br' } })
    expect(br.status).toBe(200)
    expect(br.headers.get('content-encoding')).toBe('br')
    expect(br.headers.get('vary')).toBe('accept-encoding')
    expect(br.headers.get('cache-control')).toContain('immutable')
    expect(br.headers.get('content-type')).toBe('text/javascript')
    expect(await br.text()).toBe(SCRIPT)

    const gzip = await host.raw('loopback-tcp', path, { headers: { 'accept-encoding': 'gzip, br;q=0' } })
    expect(gzip.headers.get('content-encoding')).toBe('gzip')
    expect(await gzip.text()).toBe(SCRIPT)

    const plain = await host.raw('loopback-tcp', path, { headers: { 'accept-encoding': 'identity' } })
    expect(plain.headers.get('content-encoding')).toBeNull()
    expect(plain.headers.get('vary')).toBe('accept-encoding')
    expect(await plain.text()).toBe(SCRIPT)

    // An asset the build left as it is, and one with no copies at all (an older build), are the file itself.
    const tiny = await host.raw('loopback-tcp', 'assets/tiny-abcdefgh.js', { headers: { 'accept-encoding': 'br' } })
    expect(tiny.headers.get('content-encoding')).toBeNull()
    expect(await tiny.text()).toBe('export {}\n')
    const page = await host.raw('loopback-tcp', '', { headers: { 'accept-encoding': 'br' } })
    expect(page.headers.get('content-encoding')).toBeNull()
    expect(page.headers.get('vary')).toBeNull()
  })

  it('also precompresses preview-frame and app-frame HTML files while skipping their JSON manifests', async () => {
    const root = await build()
    await mkdir(join(root, 'preview-frame'))
    await mkdir(join(root, 'app-frame'))
    const html = `<!doctype html><html><body><script>${'const x = 1;\n'.repeat(200)}</script></body></html>`
    for (const name of ['office', 'diagram', 'html', 'html-script']) {
      await writeFile(join(root, `preview-frame/${name}.html`), html)
      await writeFile(join(root, `preview-frame/${name}.json`), JSON.stringify({ file: `${name}.html`, scriptHash: 'sha256-abc' }))
    }
    await writeFile(join(root, 'app-frame/runtime.html'), html)
    await writeFile(join(root, 'app-frame/runtime.json'), JSON.stringify({ file: 'runtime.html', scriptHash: 'sha256-abc' }))

    const totals = await precompressAssets(root)
    expect(totals.files).toBe(6)
    const previewFiles = (await readdir(join(root, 'preview-frame'))).sort()
    expect(previewFiles).toContain('diagram.html.br')
    expect(previewFiles).toContain('diagram.html.gz')
    expect(previewFiles).toContain('office.html.br')
    expect(previewFiles).not.toContain('office.json.br')
    const appFiles = (await readdir(join(root, 'app-frame'))).sort()
    expect(appFiles).toEqual(['runtime.html', 'runtime.html.br', 'runtime.html.gz', 'runtime.json'])
    expect(brotliDecompressSync(await readFile(join(root, 'preview-frame/diagram.html.br'))).toString()).toBe(html)
    expect(gunzipSync(await readFile(join(root, 'app-frame/runtime.html.gz'))).toString()).toBe(html)
  })
})
