import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppSnapshot, PluginPackageBundle, PluginPackageDetail } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { appFrameCsp, readAppFrame } from '../src/app-frame.ts'
import { precompressAssets } from '../src/static-assets.ts'
import { startTestHost } from './helpers/host.ts'

const clean: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of clean.splice(0).reverse()) await close()
})

async function uiFixture() {
  const root = await mkdtemp(join(tmpdir(), 'latch-app-frame-'))
  clean.push(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'app-frame'))
  const script = 'parent.postMessage({type:"ready"},"*")'
  const hash = `sha256-${createHash('sha256').update(script).digest('base64')}`
  const html = `<!doctype html><html><body><div id="app"></div><script>${script}</script></body></html>`
  await writeFile(join(root, 'app-frame/runtime.html'), html)
  await writeFile(join(root, 'app-frame/runtime.json'), JSON.stringify({ file: 'runtime.html', scriptHash: hash }))
  return { root, html, hash }
}

const MODULE = 'export default globalThis.__latchModules["@latch-code/app-sdk"].defineApp({ page: () => null })\n'
function pageBundle(entry: string, content: string): PluginPackageBundle {
  return {
    manifest: {
      formatVersion: 2,
      id: 'pages',
      name: '页面',
      version: '1.0.0',
      description: '',
      apps: [{ id: 'main', title: '页面', entry, dataVersion: 1, capabilities: { 'tasks.read': true } }],
    },
    files: [{ path: entry, content }],
  }
}
async function install(owner: TestDevice, bundle: PluginPackageBundle): Promise<PluginPackageDetail> {
  const existing = await owner.request(`plugin-packages/${bundle.manifest.id}`)
  const draft =
    existing.status === 404
      ? (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle } })).package
      : (
          await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${bundle.manifest.id}`, {
            method: 'PUT',
            body: {
              requestId: randomUUID(),
              baseRevision: ((await existing.json()) as { package: PluginPackageDetail }).package.revision,
              bundle,
            },
          })
        ).package
  const applied = await owner.confirmed(`plugin-packages/${draft.id}/apply`, {
    body: { requestId: randomUUID(), revision: draft.revision },
  })
  expect(applied.status).toBe(200)
  return ((await applied.json()) as { package: PluginPackageDetail }).package
}

describe('the plugin page runtime', () => {
  it('binds the runtime bytes to the script hash in its policy and refuses a changed file', async () => {
    const { root, html, hash } = await uiFixture()
    const frame = await readAppFrame(root)
    expect(frame).toMatchObject({ data: Buffer.from(html), hash })
    expect(frame.csp).toBe(appFrameCsp(hash))
    for (const directive of [
      'sandbox allow-scripts;',
      `script-src '${hash}' blob:;`,
      "connect-src 'none'",
      "worker-src 'none'",
      "frame-src 'none'",
      "form-action 'none'",
      "frame-ancestors 'self'",
    ])
      expect(frame.csp).toContain(directive)
    expect(frame.csp).not.toContain('allow-same-origin')
    await writeFile(join(root, 'app-frame/runtime.html'), html.replace('ready', 'other'))
    await expect(readAppFrame(root)).rejects.toMatchObject({ code: 'app-frame-unavailable' })
  })

  it('serves the runtime without a credential, only as a frame from another device, and nothing else under app-frame/', async () => {
    const { root, hash } = await uiFixture()
    const host = await startTestHost({ uiDir: root })
    clean.push(() => host.close())
    const local = await host.raw('unix', 'app-frame/runtime.html')
    expect(local.status).toBe(200)
    expect(local.headers.get('content-security-policy')).toBe(appFrameCsp(hash))
    expect(local.headers.get('cache-control')).toBe('private, no-cache')
    expect(local.headers.get('etag')).toMatch(/^"[a-f0-9]{32}"$/u)
    expect(local.headers.get('vary')).toBe('accept-encoding')
    expect(local.headers.get('x-frame-options')).toBeNull()
    expect(local.headers.get('set-cookie')).toBeNull()
    expect((await host.raw('unix', 'app-frame/runtime.json')).status).toBe(404)
    expect((await host.raw('loopback-tcp', 'app-frame/runtime.html')).status).toBe(403)
    expect((await host.raw('loopback-tcp', 'app-frame/runtime.html', { headers: { 'sec-fetch-dest': 'iframe' } })).status).toBe(200)
  })

  it('serves precompressed app-frame runtime with ETag 304 while preserving TCP sec-fetch-dest and integrity guards', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-app-frame-br-'))
    clean.push(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'app-frame'))
    const script = `parent.postMessage({type:"ready",pad:"${'b'.repeat(1_500)}"},"*")`
    const hash = `sha256-${createHash('sha256').update(script).digest('base64')}`
    const html = `<!doctype html><html><body><div id="app"></div><script>${script}</script></body></html>`
    await writeFile(join(root, 'app-frame/runtime.html'), html)
    await writeFile(join(root, 'app-frame/runtime.json'), JSON.stringify({ file: 'runtime.html', scriptHash: hash }))
    await precompressAssets(root)

    const host = await startTestHost({ uiDir: root })
    clean.push(() => host.close())

    const br = await host.raw('loopback-tcp', 'app-frame/runtime.html', {
      headers: { 'sec-fetch-dest': 'iframe', 'accept-encoding': 'gzip, br' },
    })
    expect(br.status).toBe(200)
    expect(br.headers.get('content-encoding')).toBe('br')
    expect(br.headers.get('vary')).toBe('accept-encoding')
    expect(br.headers.get('cache-control')).toBe('private, no-cache')
    expect(br.headers.get('content-security-policy')).toBe(appFrameCsp(hash))
    const etag = br.headers.get('etag')!
    expect(etag).toMatch(/^"[a-f0-9]{32}"$/u)
    expect(await br.text()).toBe(html)

    // Matching If-None-Match returns 304 when sec-fetch-dest is iframe, but still 403 for top-level navigation.
    const notModified = await host.raw('loopback-tcp', 'app-frame/runtime.html', {
      headers: { 'sec-fetch-dest': 'iframe', 'accept-encoding': 'br', 'if-none-match': etag },
    })
    expect(notModified.status).toBe(304)
    expect(notModified.headers.get('etag')).toBe(etag)
    expect(await notModified.text()).toBe('')
    expect((await host.raw('loopback-tcp', 'app-frame/runtime.html', { headers: { 'if-none-match': etag } })).status).toBe(403)

    // Tampering with runtime.html still fails with 404 even when the client sends the old ETag.
    await writeFile(join(root, 'app-frame/runtime.html'), html.replace('ready', 'tampered'))
    const tampered = await host.raw('unix', 'app-frame/runtime.html', { headers: { 'if-none-match': etag } })
    expect(tampered.status).toBe(404)
  })
})

describe('page modules', () => {
  it('serves the applied prebuilt module by its hash to a device that can view, and nothing for an old hash', async () => {
    const host = await startTestHost()
    clean.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' })
    await install(owner, pageBundle('page.js', MODULE))
    const hash = createHash('sha256').update(MODULE).digest('hex')
    const summary = (await owner.json<AppSnapshot>('snapshot')).apps?.[0]
    expect(summary?.bundleHash).toBe(hash)

    const served = await owner.request(`app-modules/pages/main/${hash}.js`)
    expect(served.status).toBe(200)
    expect(served.headers.get('content-type')).toBe('application/octet-stream')
    expect(served.headers.get('x-content-type-options')).toBe('nosniff')
    // Never as a script, frame or document on the shell's origin.
    for (const dest of ['script', 'iframe', 'document'])
      expect((await owner.request(`app-modules/pages/main/${hash}.js`, { headers: { 'sec-fetch-dest': dest } })).status).toBe(403)
    expect((await owner.request(`app-modules/pages/main/${hash}.js`, { headers: { 'sec-fetch-dest': 'empty' } })).status).toBe(200)
    expect(served.headers.get('cache-control')).toBe('no-store')
    expect(await served.text()).toBe(MODULE)
    expect((await host.raw('loopback-tcp', `api/app-modules/pages/main/${hash}.js`)).status).toBe(401)
    expect((await owner.request(`app-modules/pages/other/${hash}.js`)).status).toBe(404)

    // A new version: the one applied just before stays available for a frame to fall back to; older ones are gone.
    await install(owner, pageBundle('page.js', `${MODULE}// 2\n`))
    expect((await owner.request(`app-modules/pages/main/${hash}.js`)).status).toBe(200)
    const next = (await owner.json<AppSnapshot>('snapshot')).apps?.[0]?.bundleHash
    expect(next).toBe(createHash('sha256').update(`${MODULE}// 2\n`).digest('hex'))
    await install(owner, pageBundle('page.js', `${MODULE}// 3\n`))
    const old = await owner.request(`app-modules/pages/main/${hash}.js`)
    expect([old.status, ((await old.json()) as { error: string }).error]).toEqual([404, 'app-module-not-found'])
    expect((await owner.request(`app-modules/pages/main/${next}.js`)).status).toBe(200)

    // A disabled plugin serves nothing.
    expect((await owner.request('plugin-packages/pages/enabled', { body: { requestId: randomUUID(), enabled: false } })).status).toBe(200)
    const current = (await owner.json<AppSnapshot>('snapshot')).apps?.[0]?.bundleHash
    const disabled = await owner.request(`app-modules/pages/main/${current}.js`)
    expect([disabled.status, ((await disabled.json()) as { error: string }).error]).toEqual([409, 'app-disabled'])
  })

  it('applies a source entry only once it is built, and refuses other entry kinds', async () => {
    const host = await startTestHost()
    clean.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix' })
    const draft = (
      await owner.json<{ package: PluginPackageDetail }>('plugin-packages', {
        body: { requestId: randomUUID(), bundle: pageBundle('src/index.tsx', 'export default null') },
      })
    ).package
    const unbuilt = await owner.request(`plugin-packages/${draft.id}/apply`, {
      body: { requestId: randomUUID(), revision: draft.revision },
    })
    expect([unbuilt.status, ((await unbuilt.json()) as { error: string }).error]).toEqual([409, 'plugin-package-not-built'])
    expect((await owner.json<AppSnapshot>('snapshot')).apps ?? []).toEqual([])
    const refused = await owner.request('plugin-packages', {
      body: {
        requestId: randomUUID(),
        bundle: { ...pageBundle('page.mjs', MODULE), manifest: { ...pageBundle('page.mjs', MODULE).manifest, id: 'other' } },
      },
    })
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, 'plugin-package-app-entry'])
  })
})
