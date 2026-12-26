import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { brotliCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { HOST_API_VERSION } from '@latch-code/protocol'

const require = createRequire(import.meta.url)
const { createLocalUi } = require('../src/local-ui.cjs') as {
  createLocalUi(options: { uiDir: string }): {
    available(): boolean
    serveAsset(request: Request, pathname: string): Promise<Response>
    serveFrame(request: Request, home: string): Promise<Response>
    clearCache(): void
  }
}
const { LOCAL_API_VERSION, createRemoteProxy } = require('../src/remote-proxy.cjs') as {
  LOCAL_API_VERSION: number
  createRemoteProxy(options: Record<string, unknown>): {
    handle(
      request: Request,
      signal?: AbortSignal,
      options?: { sameApiOnly?: boolean; pluginAdmin?: () => Promise<Response | undefined> },
    ): Promise<Response>
    previewFrame(request: Request): Promise<Response>
    state(): { uiSource?: string; apiVersion?: number; uiMode?: string; uiReloadRequired?: boolean }
    close(): void
  }
}

const HOST_B = 'b'.repeat(52)
const PIN_B = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, '0').toUpperCase()).join(':')
const dirs: string[] = []

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

async function makeUiFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'latch-local-ui-'))
  dirs.push(dir)
  await mkdir(join(dir, 'assets'), { recursive: true })
  await mkdir(join(dir, 'preview-assets/pdf/cmaps'), { recursive: true })
  await mkdir(join(dir, 'licenses'), { recursive: true })
  await mkdir(join(dir, 'preview-frame'), { recursive: true })
  await mkdir(join(dir, 'app-frame'), { recursive: true })
  await writeFile(join(dir, 'index.html'), '<!doctype html><html><body>local-ui</body></html>')
  await writeFile(join(dir, 'recovery.js'), 'console.log("recovery")')
  await writeFile(join(dir, 'build.json'), JSON.stringify({ build: '20261222T000000Z-abcdef' }))
  const js = Buffer.from('console.log("hello-from-mac-local-ui")\n'.repeat(80))
  await writeFile(join(dir, 'assets/app-12345678.js'), js)
  await writeFile(join(dir, 'assets/app-12345678.js.br'), brotliCompressSync(js))
  await writeFile(join(dir, 'assets/shared~AgentsPage~AuthenticatedShell-abc123.js'), 'export const shared = 1;')
  await writeFile(join(dir, 'preview-assets/pdf/cmaps/UniGB-UTF16-H.bcmap'), 'cmap-bytes')
  await writeFile(join(dir, 'licenses/README.txt'), 'licenses')
  const officeScript = 'window.__office = true;'
  const officeHash = `sha256-${createHash('sha256').update(officeScript).digest('base64')}`
  await writeFile(join(dir, 'preview-frame/office.html'), `<!doctype html><script>${officeScript}</script>`)
  await writeFile(join(dir, 'preview-frame/office.json'), JSON.stringify({ file: 'office.html', scriptHash: officeHash }))
  const runtimeScript = 'window.__runtime = true;'
  const runtimeHash = `sha256-${createHash('sha256').update(runtimeScript).digest('base64')}`
  await writeFile(join(dir, 'app-frame/runtime.html'), `<!doctype html><script>${runtimeScript}</script>`)
  await writeFile(join(dir, 'app-frame/runtime.json'), JSON.stringify({ file: 'runtime.html', scriptHash: runtimeHash }))
  const outsideDir = await mkdtemp(join(tmpdir(), 'latch-local-ui-outside-'))
  dirs.push(outsideDir)
  const secretFile = join(outsideDir, 'secret.txt')
  await writeFile(secretFile, 'should-never-be-read')
  await symlink(secretFile, join(dir, 'assets/leak.js'))
  return { dir, officeHash, runtimeHash }
}

function jsonExchange(status: number, body: unknown, certificate: string | undefined = PIN_B) {
  const response = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    statusCode: status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    complete: true,
  })
  return Promise.resolve({
    request: Object.assign(new EventEmitter(), { destroy() {} }),
    response,
    ...(certificate ? { certificate } : {}),
  })
}

function fakeStore(credential: string | null = 'cred-1') {
  let current = credential ? { deviceId: 'dev_1', credential } : undefined
  return {
    hostId: HOST_B,
    binding: () => ({ origin: 'https://remote.example:4318', certificate: PIN_B }),
    current: () => current,
    clear: async () => {
      current = undefined
    },
    sign: () => 'sig',
    setCredential: async (next: string) => {
      current = { deviceId: 'dev_1', credential: next }
    },
  }
}

describe('Mac local UI decoupling for remote Hosts', () => {
  it('keeps desktop LOCAL_API_VERSION aligned with protocol HOST_API_VERSION', () => {
    expect(LOCAL_API_VERSION).toBe(HOST_API_VERSION)
  })

  it('serves allowlisted local assets with br compression and rejects traversal, symlinks, and html-script', async () => {
    const { dir, officeHash, runtimeHash } = await makeUiFixture()
    const ui = createLocalUi({ uiDir: dir })
    expect(ui.available()).toBe(true)

    const asset = await ui.serveAsset(
      new Request('latch://h-test/link/assets/app-12345678.js', { headers: { 'accept-encoding': 'br, gzip' } }),
      '/link/assets/app-12345678.js',
    )
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-encoding')).toBe('br')
    expect(asset.headers.get('x-latch-ui-source')).toBe('local')

    // Rolldown tilde-separated shared chunks, recovery.js, PDF assets, and licenses must all be served.
    for (const rel of [
      '/link/assets/shared~AgentsPage~AuthenticatedShell-abc123.js',
      '/link/recovery.js',
      '/link/preview-assets/pdf/cmaps/UniGB-UTF16-H.bcmap',
      '/link/licenses/README.txt',
    ]) {
      const res = await ui.serveAsset(new Request(`latch://h-test${rel}`), rel)
      expect(res.status, rel).toBe(200)
      expect(res.headers.get('x-latch-ui-source')).toBe('local')
    }

    // Frame directories must NEVER be exposed through serveAsset.
    const rawFrame = await ui.serveAsset(new Request('latch://h-test/link/preview-frame/office.html'), '/link/preview-frame/office.html')
    expect(rawFrame.status).toBe(404)

    // Symlink inside assets/ must be rejected via manifest scan and O_NOFOLLOW.
    const symlinkRes = await ui.serveAsset(new Request('latch://h-test/link/assets/leak.js'), '/link/assets/leak.js')
    expect(symlinkRes.status).toBe(404)
    expect(symlinkRes.headers.get('x-latch-ui-source')).toBe('local')

    // Traversal and unknown paths are blocked.
    const traversal = await ui.serveAsset(new Request('latch://h-test/link/../secret.txt'), '/link/../secret.txt')
    expect(traversal.status).toBe(404)

    // When the real dist/web build is present, verify tilde chunks and recovery.js are served from it.
    const realDistWeb = resolve(import.meta.dirname, '../../../dist/web')
    if (existsSync(join(realDistWeb, 'index.html'))) {
      const realUi = createLocalUi({ uiDir: realDistWeb })
      expect((await realUi.serveAsset(new Request('latch://h-test/link/recovery.js'), '/link/recovery.js')).status).toBe(200)
      expect(
        (await realUi.serveAsset(new Request('latch://h-test/link/preview-frame/office.html'), '/link/preview-frame/office.html')).status,
      ).toBe(404)
    }

    // Verified preview and app frames carry strict CSP bound to the remote home.
    const home = `h-${HOST_B}`
    const office = await ui.serveFrame(new Request(`latch-frame://${home}/preview/office.html`), home)
    expect(office.status).toBe(200)
    expect(office.headers.get('content-security-policy')).toContain(`'${officeHash}'`)
    expect(office.headers.get('content-security-policy')).toContain(`frame-ancestors latch://${home}`)

    const appFrame = await ui.serveFrame(new Request(`latch-frame://${home}/app/runtime.html`), home)
    expect(appFrame.status).toBe(200)
    expect(appFrame.headers.get('content-security-policy')).toContain(`'${runtimeHash}'`)

    // Remote computers must never receive html-script.
    const blocked = await ui.serveFrame(new Request(`latch-frame://${home}/preview/html-script.html`), home)
    expect(blocked.status).toBe(404)
  })

  it('serves Mac local UI for compatible headless remote Hosts with zero remote static fetches, only after auth + pin check', async () => {
    const { dir } = await makeUiFixture()
    const localUi = createLocalUi({ uiDir: dir })
    const asked: string[] = []
    const proxy = createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://remote.example:4318',
      store: fakeStore(),
      localUi,
      request: (_origin: string, init: { method?: string; path: string }) => {
        asked.push(`${init.method ?? 'GET'} ${init.path}`)
        if (init.path === '/link/api/health')
          return jsonExchange(200, { ok: true, hostId: HOST_B, apiVersion: HOST_API_VERSION, uiMode: 'headless' })
        return jsonExchange(404, { error: 'not-found' })
      },
    })

    const doc = await proxy.handle(new Request(`latch://h-${HOST_B}/link/`))
    expect(doc.status).toBe(200)
    expect(doc.headers.get('x-latch-ui-source')).toBe('local')
    expect(await doc.text()).toContain('local-ui')
    expect(proxy.state().uiSource).toBe('local')

    const management = await proxy.handle(new Request(`latch://h-${HOST_B}/link/api/plugin-packages`), undefined, {
      pluginAdmin: async () => Response.json({ packages: [] }),
    })
    expect(await management.json()).toEqual({ packages: [] })

    const asset = await proxy.handle(new Request(`latch://h-${HOST_B}/link/assets/app-12345678.js`))
    expect(asset.status).toBe(200)
    expect(asset.headers.get('x-latch-ui-source')).toBe('local')

    const frame = await proxy.previewFrame(new Request(`latch-frame://h-${HOST_B}/preview/office.html`))
    expect(frame.status).toBe(200)
    expect(frame.headers.get('x-latch-ui-source')).toBe('local')

    // Only `/link/api/health` was sent to the remote Host; zero static assets or frames traversed the network.
    expect(asked).toEqual(['GET /link/api/health'])
    proxy.close()
  })

  it('never renders a local UI shell when credentials are revoked or when the remote Host fails identity verification', async () => {
    const { dir } = await makeUiFixture()
    const localUi = createLocalUi({ uiDir: dir })

    const revokedProxy = createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://remote.example:4318',
      store: fakeStore(null),
      localUi,
      request: () => jsonExchange(200, { ok: true, hostId: HOST_B, apiVersion: HOST_API_VERSION, uiMode: 'headless' }),
    })
    const revokedRes = await revokedProxy.handle(new Request(`latch://h-${HOST_B}/link/`))
    expect(revokedRes.headers.get('x-latch-ui-source')).toBeNull()
    expect(await revokedRes.text()).not.toContain('local-ui')
    revokedProxy.close()

    const wrongHostProxy = createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://remote.example:4318',
      store: fakeStore(),
      localUi,
      request: () => jsonExchange(200, { ok: true, hostId: 'c'.repeat(52), apiVersion: HOST_API_VERSION, uiMode: 'headless' }),
    })
    const wrongRes = await wrongHostProxy.handle(new Request(`latch://h-${HOST_B}/link/`))
    expect(wrongRes.status).toBe(502)
    expect(wrongRes.headers.get('x-latch-ui-source')).toBeNull()
    expect(wrongHostProxy.state().uiSource).toBeUndefined()
    wrongHostProxy.close()
  })

  it('handles newer remote headless protocol gracefully and keeps legacy Hosts on remote UI', async () => {
    const { dir } = await makeUiFixture()
    const localUi = createLocalUi({ uiDir: dir })

    const futureHeadless = createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://remote.example:4318',
      store: fakeStore(),
      localUi,
      request: () => jsonExchange(200, { ok: true, hostId: HOST_B, apiVersion: HOST_API_VERSION + 1, uiMode: 'headless' }),
    })
    const futureRes = await futureHeadless.handle(new Request(`latch://h-${HOST_B}/link/`))
    expect(futureRes.status).toBe(502)
    expect(await futureRes.text()).toContain('更新这台 Mac 上的 Latch 桌面端')
    futureHeadless.close()

    const askedLegacy: string[] = []
    const legacyProxy = createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://remote.example:4318',
      store: fakeStore(),
      localUi,
      request: (_origin: string, init: { path: string }) => {
        askedLegacy.push(init.path)
        if (init.path === '/link/api/health') return jsonExchange(200, { ok: true, hostId: HOST_B })
        const response = Object.assign(Readable.from([Buffer.from('<!doctype html><html><body>legacy-remote-ui</body></html>')]), {
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          complete: true,
        })
        return Promise.resolve({ request: Object.assign(new EventEmitter(), { destroy() {} }), response, certificate: PIN_B })
      },
    })
    const legacyDoc = await legacyProxy.handle(new Request(`latch://h-${HOST_B}/link/`))
    expect(legacyDoc.status).toBe(200)
    expect(legacyDoc.headers.get('x-latch-ui-source')).toBeNull()
    expect(await legacyDoc.text()).toContain('legacy-remote-ui')
    expect(legacyProxy.state().uiSource).toBe('remote')
    expect(askedLegacy).toEqual(['/link/api/health', '/link/'])
    legacyProxy.close()
  })

  it("forwards this Mac's page only to a computer that speaks this build's API", async () => {
    const proxyFor = (health: Record<string, unknown>, asked: string[]) =>
      createRemoteProxy({
        hostId: HOST_B,
        origin: 'https://remote.example:4318',
        store: fakeStore(),
        request: (_origin: string, init: { path: string }) => {
          asked.push(init.path)
          if (init.path === '/link/api/health') return jsonExchange(200, { ok: true, hostId: HOST_B, ...health })
          return jsonExchange(200, { tasks: [] })
        },
      })
    const write = () =>
      new Request(`latch://h-${HOST_B}/link/api/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'latch://app' },
        body: '{}',
      })

    const plugins = () => new Request(`latch://h-${HOST_B}/link/api/plugin-packages`)
    let intercepted = 0
    const pluginAdmin = async () => {
      intercepted++
      return Response.json({ packages: [] })
    }

    // Another version, or none at all (the Host predates the field): refused on the health answer, nothing else is sent.
    for (const health of [
      { apiVersion: HOST_API_VERSION + 1, uiMode: 'headless' },
      { apiVersion: HOST_API_VERSION + 1, uiMode: 'bundled' },
      {},
    ]) {
      const asked: string[] = []
      const proxy = proxyFor(health, asked)
      const refused = await proxy.handle(write(), undefined, { sameApiOnly: true })
      expect(refused.status).toBe(409)
      expect(await refused.json()).toMatchObject({ error: 'computer-update-required' })
      expect((await proxy.handle(plugins(), undefined, { sameApiOnly: true, pluginAdmin })).status).toBe(409)
      expect(intercepted).toBe(0)
      expect(asked).toEqual(['/link/api/health'])
      proxy.close()
    }

    const asked: string[] = []
    const same = proxyFor({ apiVersion: HOST_API_VERSION, uiMode: 'headless' }, asked)
    const forwarded = await same.handle(write(), undefined, { sameApiOnly: true })
    expect(forwarded.status).toBe(200)
    expect(await (await same.handle(plugins(), undefined, { sameApiOnly: true, pluginAdmin })).json()).toEqual({ packages: [] })
    expect(intercepted).toBe(1)
    expect(asked).toEqual(['/link/api/health', '/link/api/tasks'])
    same.close()

    // The computer's own window keeps working with its own page whatever the version.
    const own: string[] = []
    const other = proxyFor({ apiVersion: HOST_API_VERSION + 1, uiMode: 'bundled' }, own)
    expect((await other.handle(write())).status).toBe(200)
    await other.handle(plugins(), undefined, { pluginAdmin })
    expect(intercepted).toBe(1)
    expect(own).toEqual(['/link/api/health', '/link/api/tasks', '/link/api/plugin-packages'])
    other.close()

    const remote = proxyFor({ apiVersion: HOST_API_VERSION, uiMode: 'bundled' }, [])
    await remote.handle(new Request(`latch://h-${HOST_B}/link/`))
    expect(remote.state().uiSource).toBe('remote')
    await remote.handle(plugins(), undefined, { pluginAdmin })
    expect(intercepted).toBe(1)
    remote.close()
  })

  it('preserves local UI source across relogin proxy replacement so open documents keep loading lazy chunks and frames', async () => {
    const { dir } = await makeUiFixture()
    const localUi = createLocalUi({ uiDir: dir })
    const asked: string[] = []
    const replaced = createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://remote.example:4318',
      store: fakeStore(),
      localUi,
      initialUiSource: 'local',
      request: (_origin: string, init: { path: string }) => {
        asked.push(init.path)
        if (init.path === '/link/api/health')
          return jsonExchange(200, { ok: true, hostId: HOST_B, apiVersion: HOST_API_VERSION, uiMode: 'headless' })
        return jsonExchange(404, { error: 'not-found' })
      },
    })
    const lazyChunk = await replaced.handle(new Request(`latch://h-${HOST_B}/link/assets/shared~AgentsPage~AuthenticatedShell-abc123.js`))
    expect(lazyChunk.status).toBe(200)
    expect(lazyChunk.headers.get('x-latch-ui-source')).toBe('local')
    const frame = await replaced.previewFrame(new Request(`latch-frame://h-${HOST_B}/preview/office.html`))
    expect(frame.status).toBe(200)
    expect(frame.headers.get('x-latch-ui-source')).toBe('local')
    expect(asked).toEqual(['/link/api/health'])
    replaced.close()
  })

  it('bridges bundled -> headless remote upgrade for open documents without mixing mismatched chunks', async () => {
    const { dir } = await makeUiFixture()
    const localUi = createLocalUi({ uiDir: dir })
    const proxy = createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://remote.example:4318',
      store: fakeStore(),
      localUi,
      initialUiSource: 'remote',
      request: (_origin: string, init: { path: string }) => {
        if (init.path === '/link/api/health') {
          return jsonExchange(200, { ok: true, hostId: HOST_B, apiVersion: HOST_API_VERSION, uiMode: 'headless' })
        }
        // Upgraded headless Host returns 404 for all remote static assets and preview frames.
        return jsonExchange(404, { error: 'not-found' })
      },
    })

    // Exact-path asset matching local dist/web is bridged from Mac local UI.
    const matchedAsset = await proxy.handle(new Request(`latch://h-${HOST_B}/link/assets/app-12345678.js`))
    expect(matchedAsset.status).toBe(200)
    expect(matchedAsset.headers.get('x-latch-ui-source')).toBe('local')

    // Sandboxed preview frames are bridged from Mac local UI.
    const frame = await proxy.previewFrame(new Request(`latch-frame://h-${HOST_B}/preview/office.html`))
    expect(frame.status).toBe(200)
    expect(frame.headers.get('x-latch-ui-source')).toBe('local')

    // Mismatched old remote hashed chunk is NEVER mixed with a wrong bundle; returns 410 + reload signal.
    const oldChunk = await proxy.handle(new Request(`latch://h-${HOST_B}/link/assets/old-remote-chunk-deadbeef.js`))
    expect(oldChunk.status).toBe(410)
    expect(oldChunk.headers.get('x-latch-ui-reload-required')).toBe('1')
    expect(proxy.state().uiReloadRequired).toBe(true)

    // Reloading the top-level document cleanly transitions the view to Mac local UI and clears the reload flag.
    const reloadedDoc = await proxy.handle(new Request(`latch://h-${HOST_B}/link/`))
    expect(reloadedDoc.status).toBe(200)
    expect(reloadedDoc.headers.get('x-latch-ui-source')).toBe('local')
    expect(proxy.state().uiSource).toBe('local')
    expect(proxy.state().uiReloadRequired).toBe(false)
    proxy.close()
  })
})
