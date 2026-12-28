import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { createServer as httpsServer } from 'node:https'
import { makeTestTls } from '@latch-code/testkit'
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { expectUnmovedByInjectedStyles } from './helpers/security.ts'
import type { HarnessPlugin } from '@latch-code/sdk'
import type { TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { queryHostInfo, writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import type { ServerOptions } from '@latch-code/host'
import { startTestHost } from './helpers/host.ts'
import { promptValue, setPromptSelection } from './helpers/prompt.ts'

type Launch = NonNullable<NonNullable<ServerOptions['terminal']>['launch']>

/** A stand-in for latch-pty that only announces a local service, as a dev server's first lines do. */
function serviceShell(port: () => number): Launch {
  return (_spec, emit) => {
    emit({ type: 'started', pid: 1 })
    setTimeout(() => emit({ type: 'output', data: Buffer.from(`  VITE ready\r\n  ➜  Local:   http://127.0.0.1:${port()}/\r\n$ `) }), 10)
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      emit({ type: 'exit', signal: 1 })
      emit({ type: 'gone' })
    }
    return {
      pendingInput: 0,
      input() {},
      resize() {},
      signal() {},
      pauseOutput() {},
      resumeOutput() {},
      close: () => (end(), Promise.resolve()),
    }
  }
}

const electronE2E = latchEnv(process.env, 'ELECTRON_E2E') === '1'
const CAPTURES = 'test-results/desktop-browser'

function shellEnvironment(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
  )
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition')
    await new Promise(done => setTimeout(done, 100))
  }
}

async function listen(server: Server, port = 0) {
  await new Promise<void>(done => server.listen(port, '127.0.0.1', done))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected a TCP address')
  return {
    port: address.port,
    close: () =>
      new Promise<void>(done => {
        server.closeAllConnections()
        server.close(() => done())
      }),
  }
}

/** The page under test: a button to pick, a console error and warning, a request that fails, and what the page sees. */
const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><title>浏览器夹具</title>
<meta name="viewport" content="width=device-width">
<style>body{font:14px/1.5 system-ui;margin:0;padding:24px;min-height:220vh;color:#20242c;background:#fafbfc}
h1{margin:6px 0 0;font-size:22px;line-height:30px;letter-spacing:-.5px}
button{appearance:none;cursor:pointer;font:600 14px system-ui;position:absolute;left:24px;top:80px;width:160px;height:40px;border:1px solid #d4dbe4;color:inherit;background:white;border-radius:4px}
#save{background:#246754;color:white;border-color:transparent}
#facts{border-top:1px solid #80808033;padding-block:16px;font-family:ui-monospace,monospace}
@media (prefers-color-scheme: dark){body{background:#181a1e;color:#eee}button{border-color:#3a414c;background:#25292f}}</style></head>
<body><h1>本地开发页</h1><button id="save">保存设置</button><p id="facts" style="margin-top:96px"></p>
<script>
console.error('fixture error')
console.warn('fixture warning')
fetch('/api/missing?ref=never-shown')
const signIn=document.createElement('button')
signIn.textContent="登录项目"
signIn.style.top='245px'
signIn.onclick=()=>window.open('/login','project-sign-in','popup,width=440,height=540')
document.body.append(signIn)
window.addEventListener('message',event=>{if(event.origin===location.origin&&event.data==='fixture-signed-in')document.body.dataset.received='yes'})
const facts = () => { document.getElementById('facts').textContent = innerWidth + ' · ' + (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') }
facts(); addEventListener('resize', facts); matchMedia('(prefers-color-scheme: dark)').addEventListener('change', facts)
</script></body></html>`

function fixtureSite(onLogin?: (release: () => void) => void) {
  return createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname
    if (path === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(FIXTURE)
    } else if (path === '/frame') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(
        '<style>body{margin:0;background:cyan}</style><input type="password"><script>parent.postMessage("fixture-frame-ready","*")</script>',
      )
    } else if (path === '/login') {
      const send = () => {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end(
          '<title>不可信的页面标题</title><p>仅测试登录</p><script>window.opener?.postMessage("fixture-signed-in",location.origin)</script>',
        )
      }
      if (onLogin) onLogin(send)
      else send()
    } else if (path === '/slow') {
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end('<title>慢页面</title><p>到了</p>')
      }, 4_000)
    } else {
      response.writeHead(404, { 'content-type': 'text/plain' })
      response.end('missing')
    }
  })
}

/**
 * A capture of the window as a person sees it: the page, with each visible preview view painted where main placed it
 * (a page screenshot alone cannot show the native views).
 */
async function capture(app: ElectronApplication, page: Page, name: string) {
  await mkdir(CAPTURES, { recursive: true })
  const base = (await page.screenshot({ animations: 'disabled' })).toString('base64')
  const views = await app.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!
    const shown = window.contentView.children.filter((view): view is Electron.WebContentsView => 'webContents' in view && view.getVisible())
    return Promise.all(
      shown.map(async view => ({ bounds: view.getBounds(), png: (await view.webContents.capturePage()).toPNG().toString('base64') })),
    )
  })
  const data = await page.evaluate(
    async ([shot, layers]) => {
      const load = (png: string) =>
        new Promise<HTMLImageElement>(done => {
          const image = new Image()
          image.onload = () => done(image)
          image.src = `data:image/png;base64,${png}`
        })
      const background = await load(shot)
      const canvas = document.createElement('canvas')
      canvas.width = background.naturalWidth
      canvas.height = background.naturalHeight
      const context = canvas.getContext('2d')!
      context.drawImage(background, 0, 0)
      const ratio = background.naturalWidth / innerWidth
      for (const layer of layers) {
        const image = await load(layer.png)
        const { x, y, width, height } = layer.bounds
        context.drawImage(image, x * ratio, y * ratio, width * ratio, height * ratio)
      }
      return canvas.toDataURL('image/png').split(',')[1]!
    },
    [base, views] as const,
  )
  await writeFile(join(CAPTURES, `${name}.png`), Buffer.from(data, 'base64'))
}

/** Light and dark captures of the page as it stands. */
async function captureThemes(app: ElectronApplication, page: Page, name: string) {
  await capture(app, page, `${name}--light`)
  await page.emulateMedia({ colorScheme: 'dark' })
  await new Promise(done => setTimeout(done, 150))
  await capture(app, page, `${name}--dark`)
  await page.emulateMedia({ colorScheme: 'light' })
}

describe.skipIf(!electronE2E || process.platform !== 'darwin')('native desktop shell: the 浏览器 tab', () => {
  it('opens a local site, sets viewport and appearance, puts a screenshot and a picked element into the draft, shows logs, keeps tabs across a reload and refuses the gateway', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-electron-browser-ui-'))
    const plugin: HarnessPlugin = {
      id: 'e2e-browser',
      name: '浏览器测试模型',
      version: '1.0.0',
      description: '只在测试中使用。',
      activate(context) {
        context.registerProvider({
          id: 'e2e-browser',
          name: '浏览器测试模型',
          model: 'fixture',
          modelCapabilities: { fixture: { vision: true } },
          async *stream() {
            yield { type: 'text', text: '好的。' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    let sitePort = 0
    const testHost = await startTestHost({
      demo: false,
      uiDir: resolve('dist/web'),
      presenceMode: 'manual',
      plugins: [plugin],
      terminal: { launch: serviceShell(() => sitePort), shell: { file: '/bin/sh', argv: ['sh'] } },
    })
    const { host } = testHost
    let releaseLogin: (() => void) | undefined
    const site = await listen(
      fixtureSite(release => {
        releaseLogin = release
      }),
    )
    sitePort = site.port
    const tls = await makeTestTls(join(root, 'tls'))
    let secureHits = 0
    const secure = await listen(
      httpsServer({ key: await readFile(tls.keyPath), cert: await readFile(tls.certPath) }, (request, response) => {
        if (request.url === '/') secureHits++
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        response.end('<title>本机单次预览</title><p>本机开发页</p>')
      }),
    )
    // A port with nothing on it yet: the dev server that is still starting.
    const later = await listen(createServer())
    const laterPort = later.port
    await later.close()
    let starting: { close(): Promise<void> } | undefined
    let application: ElectronApplication | undefined
    try {
      await writeHostState(testHost.dataDir, {
        version: 2,
        pid: process.pid,
        hostId: host.hostId,
        instanceId: host.instanceId,
        socketPath: host.socketPath,
        loopbackOrigin: host.loopbackOrigin,
        tlsOrigin: host.tlsOrigin ?? null,
        startedAt: new Date().toISOString(),
        dataDir: testHost.dataDir,
      })
      const info = await queryHostInfo(host.socketPath)
      expect(info.modelGatewayPort).toEqual(expect.any(Number))
      const launch = () =>
        _electron.launch({
          args: [
            resolve('apps/desktop/src/main.cjs'),
            `--latch-host-state=${join(testHost.dataDir, 'host.json')}`,
            `--latch-user-data=${join(root, 'electron')}`,
            '--latch-onboarding=done',
            '--use-mock-keychain',
          ],
          cwd: process.cwd(),
          env: shellEnvironment(),
          timeout: 30_000,
        })
      application = await launch()
      let app = application
      const page = await app.firstWindow()
      page.setDefaultTimeout(20_000)
      const resize = (width: number, height = 900) =>
        app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!), [width, height])
      await resize(1440)
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      const owner = await testHost.enroll({ listener: 'unix', name: 'Other' })
      const folder = join(root, 'project')
      await mkdir(folder, { recursive: true })
      const added = await owner.addFolders({ name: '浏览器项目', paths: [folder] })
      expect(added.status).toBe(201)
      const project = ((await added.json()) as { workspace: WorkspaceInfo }).workspace
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          prompt: '看看页面',
          mode: 'agent',
          workspaceId: project.id,
          model: { providerId: 'e2e-browser', model: 'fixture' },
        },
      })
      await waitFor(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status === 'idle')

      await page.locator(`[data-task-id="${sessionId}"]`).click()

      const guests = () =>
        app.evaluate(({ webContents, session }) =>
          webContents
            .getAllWebContents()
            .filter(contents => contents.session !== session.defaultSession && !contents.getURL().startsWith('devtools:'))
            .map(contents => ({ id: contents.id, url: contents.getURL() })),
        )
      const inGuest = <T = unknown>(id: number, code: string) =>
        app.evaluate(({ webContents }, [target, source]) => webContents.fromId(target)!.executeJavaScript(source), [
          id,
          code,
        ] as const) as Promise<T>
      const viewOf = (id: number) =>
        app.evaluate(
          ({ BrowserWindow }, target) =>
            BrowserWindow.getAllWindows()[0]!
              .contentView.children.filter(view => 'webContents' in view && (view as Electron.WebContentsView).webContents.id === target)
              .map(view => ({ bounds: view.getBounds(), visible: view.getVisible() }))[0],
          id,
        )

      // The terminal's local service, clicked before the 浏览器 tab was ever shown, opens there on the first click.
      await page.keyboard.press('Meta+j')
      const service = page.getByRole('link', { name: `127.0.0.1:${site.port}`, exact: true })
      await service.click()
      const panel = page.getByRole('region', { name: '浏览器', exact: true })
      await panel.getByRole('tab', { name: '浏览器夹具', exact: true }).waitFor()
      await waitFor(async () => (await guests()).length === 1)
      await panel.getByRole('tab', { name: '浏览器夹具', exact: true }).focus()
      await page.keyboard.press('Delete')
      await waitFor(async () => (await guests()).length === 0)

      // No tab now: the blank page lists the terminal's service.
      await panel.getByRole('button', { name: `127.0.0.1:${site.port}`, exact: true }).waitFor()
      expect(await guests()).toEqual([])
      await captureThemes(app, page, 'blank--1440')

      // The address field opens a tab of this session on the local site, laid over the canvas.
      const local = `http://127.0.0.1:${site.port}/`
      const address = panel.getByRole('textbox', { name: '地址', exact: true })
      await address.fill(`127.0.0.1:${site.port}`)
      await address.press('Enter')
      await panel.getByRole('tab', { name: '浏览器夹具', exact: true }).waitFor()
      await waitFor(async () => (await guests()).some(guest => guest.url === local))
      const guestId = (await guests()).find(guest => guest.url === local)!.id
      const canvas = (await panel.locator('.browser-canvas').boundingBox())!
      await waitFor(async () => (await viewOf(guestId))?.visible === true)
      const placed = (await viewOf(guestId))!.bounds
      expect(placed.x).toBeCloseTo(canvas.x, -1)
      expect(placed.width).toBeCloseTo(canvas.width, -1)
      // The page's console error and warning and its failed request, in their tones; the query never shows.
      const foot = panel.locator('.browser-foot-logs')
      // Exactly what the page logged: Latch's own sandbox warning and Electron's CSP warning are left out.
      await expect.poll(() => foot.innerText(), { timeout: 10_000 }).toMatch(/^控制台\s*1 个错误\s*1 个警告\s*·\s*网络\s*1 个失败$/u)
      expect(await foot.locator('[data-tone="error"]').count()).toBe(2)
      expect(await foot.locator('[data-tone="warn"]').count()).toBe(1)
      await captureThemes(app, page, 'loaded--1440')

      // In-page search belongs to this guest. The transcript and the composer do not receive search text.
      await panel.getByRole('button', { name: '更多', exact: true }).click()
      await page.getByRole('menuitem', { name: /在网页中查找/u }).click()
      const find = panel.getByRole('searchbox', { name: '在网页中查找' })
      await inGuest(guestId, 'document.getElementById("save").textContent="保存设置 设置";true')
      await find.fill('设置')
      await panel.getByRole('search').getByText('1 / 2').waitFor()
      await find.press('Enter')
      await panel.getByRole('search').getByText('2 / 2').waitFor()
      await find.press('Shift+Enter')
      await panel.getByRole('search').getByText('1 / 2').waitFor()
      await inGuest(guestId, 'document.getElementById("save").textContent="保存设置";true')
      await find.fill('本地开发页')
      await panel.getByRole('search').getByText('1 / 1').waitFor()
      await find.fill('不存在的句子')
      await panel.getByRole('search').getByText('无匹配').waitFor()
      await find.fill('保存设置')
      await panel.getByRole('search').getByText('1 / 1').waitFor()
      await captureThemes(app, page, 'find--1440')
      await find.press('Escape')
      await find.waitFor({ state: 'hidden' })

      // Viewport presets, in ⋯: the page lays out at the preset's width, scaled into the panel; rotated; and back. A
      // viewport or appearance that is not the default shows as one tag at the end of the address.
      const width = () => inGuest<number>(guestId, 'innerWidth')
      const tag = panel.locator('.browser-address-tag')
      const more = panel.locator('.browser-toolbar').getByRole('button', { name: '更多', exact: true })
      const choose = async (entry: '视口' | '外观', option: string | RegExp) => {
        await more.click()
        await page.getByRole('menuitem', { name: entry }).click()
        await page.getByRole('menuitemradio', { name: option }).click()
      }
      const rotate = async () => {
        await more.click()
        await page.getByRole('menuitem', { name: '旋转', exact: true }).click()
      }
      expect(await tag.count()).toBe(0)
      await choose('视口', /^手机/u)
      await waitFor(async () => (await width()) === 390)
      await panel.getByText(/^390 × 844 @3x · \d+%$/u).waitFor()
      expect(await tag.innerText()).toBe('手机')
      // A phone has Latch's frame around it, outside the page.
      await panel.locator('.browser-phone-frame').waitFor()
      const phone = (await viewOf(guestId))!.bounds
      expect(phone.width).toBeLessThan(placed.width)
      expect(phone.height / phone.width).toBeCloseTo(844 / 390, 1)
      await captureThemes(app, page, 'phone--1440')
      await rotate()
      await waitFor(async () => (await width()) === 844)
      await choose('视口', /^Android 手机/u)
      // A fractional pixel ratio may round the layout width by one pixel.
      await waitFor(async () => Math.abs((await width()) - 915) <= 1)
      // The panel has the new preset before it turns it.
      await expect.poll(() => tag.innerText()).toBe('Android 手机')
      await rotate()
      await waitFor(async () => Math.abs((await width()) - 412) <= 1)
      expect(await inGuest<number>(guestId, 'devicePixelRatio')).toBeCloseTo(2.625, 2)
      await captureThemes(app, page, 'android--1440')
      for (const [label, size] of [
        ['小屏手机', 375],
        ['大屏手机', 440],
      ] as const) {
        await choose('视口', new RegExp(`^${label}`, 'u'))
        await waitFor(async () => (await width()) === size)
        await expect.poll(() => tag.innerText()).toBe(label)
        await captureThemes(app, page, `${size === 375 ? 'phone-small' : 'phone-large'}--1440`)
      }
      await choose('视口', '适应面板')
      await waitFor(async () => (await width()) === placed.width)
      await tag.waitFor({ state: 'detached' })

      // Appearance: the page's prefers-color-scheme follows the choice.
      const dark = () => inGuest<boolean>(guestId, `matchMedia('(prefers-color-scheme: dark)').matches`)
      // Playwright emulates light on every page it attaches to, the views too: the starting value is that.
      const systemDark = await dark()
      await choose('外观', systemDark ? '浅色' : '深色')
      await waitFor(async () => (await dark()) === !systemDark)
      await expect.poll(() => tag.innerText()).toBe(systemDark ? '浅色' : '深色')
      await choose('外观', '跟随系统')
      // Back to the system's own scheme (Playwright's own emulation of the page goes with the override).
      const nativeDark = await app.evaluate(({ nativeTheme }) => nativeTheme.shouldUseDarkColors)
      await waitFor(async () => (await dark()) === nativeDark)
      await tag.waitFor({ state: 'detached' })

      // 截图 puts the visible page into the draft's attachments; nothing is sent.
      const draft = page.locator('.composer .composer-input [role="textbox"]').first()
      await panel.getByRole('button', { name: '截图', exact: true }).click()
      const shotName = `截图-127.0.0.1-${site.port}.png`
      await page.getByRole('button', { name: shotName, exact: true }).waitFor()

      // The live inspection frame follows scrolling while keeping pointer hits inside the overlay. Hover shows HUD + box model,
      // click opens the in-place inspector popover with ancestor stepping, multi-pin staging and drag region capture.
      await panel.getByRole('button', { name: '选取元素', exact: true }).click()
      const frame = panel.locator('img.browser-frame')
      await frame.waitFor()
      await waitFor(async () => (await viewOf(guestId))?.visible === false)
      const pick = panel.getByRole('application', { name: /^选取元素/u })
      const firstFrame = await frame.getAttribute('src')
      await pick.hover({ position: { x: 120, y: 160 } })
      await page.mouse.wheel(0, 160)
      await expect.poll(() => inGuest<number>(guestId, 'scrollY')).toBeGreaterThan(100)
      await expect.poll(() => frame.getAttribute('src')).not.toEqual(firstFrame)
      await page.mouse.wheel(0, -300)
      await expect.poll(() => inGuest<number>(guestId, 'scrollY')).toEqual(0)
      await pick.hover({ position: { x: 100, y: 100 } })
      await panel.locator('.browser-pick-box').first().waitFor()
      await expect.poll(() => panel.locator('.browser-hud-pill').innerText()).toContain('button#save')
      await captureThemes(app, page, 'picking--1440')
      await pick.click({ position: { x: 100, y: 100 } })
      const popover = panel.locator('.browser-popover')
      await popover.waitFor()
      await expect.poll(() => popover.locator('.browser-popover-title').innerText()).toContain('button#save')
      // Step up to parent (body) and step back down to button#save.
      await popover.getByRole('button', { name: '选父元素 (↑)', exact: true }).click()
      await expect.poll(() => popover.locator('.browser-popover-title').innerText()).toContain('body')
      await popover.getByRole('button', { name: '选子元素 (↓)', exact: true }).click()
      await expect.poll(() => popover.locator('.browser-popover-title').innerText()).toContain('button#save')
      await popover.getByRole('button', { name: '下一个同级元素 (→)', exact: true }).click()
      await expect.poll(() => popover.locator('.browser-popover-title').innerText()).toContain('p#facts')
      await popover.getByRole('button', { name: '上一个同级元素 (←)', exact: true }).click()
      await expect.poll(() => popover.locator('.browser-popover-title').innerText()).toContain('button#save')
      const radius = () => inGuest<string>(guestId, 'document.getElementById("save").style.borderTopLeftRadius')
      const originalRadius = await radius()
      await popover.getByText('预览样式', { exact: true }).click()
      await popover.getByRole('spinbutton', { name: '圆角' }).fill('8')
      await expect.poll(radius).toBe('8px')
      await expect.poll(() => popover.locator('.browser-style-change').innerText()).toContain('→ 8px')
      await captureThemes(app, page, 'styles--1440')
      await popover.locator('.browser-popover-note').fill('把圆角调大到 8px')
      await captureThemes(app, page, 'popover--1440')
      // Pin #1 and drag a marquee region for #2, then commit both into the draft.
      await popover.getByRole('button', { name: '记为锚点', exact: true }).click()
      await panel.locator('.browser-pin-badge').first().waitFor()
      const pickBox = (await pick.boundingBox())!
      await page.mouse.move(pickBox.x + 20, pickBox.y + 150)
      await page.mouse.down()
      await page.mouse.move(pickBox.x + 180, pickBox.y + 230, { steps: 6 })
      await page.mouse.up()
      await popover.waitFor()
      await popover.locator('.browser-popover-note').fill('这里间距对齐')
      await popover.getByRole('button', { name: '加入对话 (2)', exact: true }).click()
      await expect.poll(() => promptValue(draft)).toContain('选择器：#save')
      const composed = await promptValue(draft)
      expect(composed).toContain('元素 · #1 button「保存设置」（页面提供的内容）')
      expect(composed).toContain('结构：<button id="save">保存设置</button>')
      expect(composed).toContain('#1 把圆角调大到 8px')
      expect(composed).toContain('页面区域 · #2 ')
      expect(composed).toContain('#2 这里间距对齐')
      expect(composed).toContain('样式预览：border-radius')
      const anchors = draft.locator('.prompt-chip[data-kind="element"]')
      await expect.poll(() => anchors.count()).toBe(2)
      await expect.poll(() => anchors.first().evaluate(chip => chip.closest('.cm-line')?.textContent)).toContain('#1 把圆角调大到 8px')
      await expect.poll(() => anchors.last().evaluate(chip => chip.closest('.cm-line')?.textContent)).toContain('#2 这里间距对齐')
      expect(await radius()).toBe('8px')
      await captureThemes(app, page, 'anchors--1440')
      const end = composed.indexOf('\n```', composed.indexOf('```text') + 7) + 4
      await setPromptSelection(draft, end)
      await draft.press('Backspace')
      await expect.poll(() => anchors.count()).toBe(1)
      await expect.poll(radius).toBe(originalRadius)
      expect(await promptValue(draft)).toContain('#2 这里间距对齐')
      await page.getByRole('button', { name: `标注总览-127.0.0.1-${site.port}.png`, exact: true }).waitFor()
      await page.getByRole('button', { name: `元素-127.0.0.1-${site.port}.png`, exact: true }).waitFor()
      await page.getByRole('button', { name: `区域-127.0.0.1-${site.port}.png`, exact: true }).waitFor()
      await frame.waitFor({ state: 'detached' })
      await waitFor(async () => (await viewOf(guestId))?.visible === true)
      expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.filter(message => message.role === 'user')).toHaveLength(1)
      await draft.fill('')

      // The console and network drawer: the error goes into the draft; requests show without their query.
      await panel.getByRole('button', { name: /^控制台/u }).click()
      const list = panel.getByRole('listbox', { name: '控制台', exact: true })
      await list.getByText(/fixture error/u).waitFor()
      expect(await list.locator('.browser-log').allInnerTexts()).toEqual([
        expect.stringContaining('fixture error'),
        expect.stringContaining('fixture warning'),
      ])
      await captureThemes(app, page, 'drawer--1440')
      await panel.getByRole('button', { name: '加入对话', exact: true }).click()
      await expect.poll(() => promptValue(draft)).toContain(`浏览器控制台 · 127.0.0.1:${site.port}（页面提供的内容）`)
      expect(await promptValue(draft)).toContain('[error] fixture error')
      expect(await promptValue(draft)).not.toContain('fixture warning')
      await draft.fill('')
      // A chosen entry stays chosen while the page logs more.
      await list.getByText(/fixture warning/u).click()
      await inGuest(guestId, `for (let i = 0; i < 5; i++) console.log('later ' + i); true`)
      await list.getByText('[info] later 4', { exact: true }).waitFor()
      await panel.getByRole('button', { name: '加入对话', exact: true }).click()
      await expect.poll(() => promptValue(draft)).toContain('[warn] fixture warning')
      expect(await promptValue(draft)).not.toContain('later')
      expect(await promptValue(draft)).not.toContain('fixture error')
      await draft.fill('')
      await panel.getByRole('radio', { name: '网络', exact: true }).click()
      const requests = panel.getByRole('listbox', { name: '网络', exact: true })
      await requests.getByText(`http://127.0.0.1:${site.port}/api/missing`, { exact: true }).waitFor()
      expect(await requests.innerText()).not.toContain('never-shown')

      // The model gateway's loopback port is refused to the page like the Host's own.
      const gateway = await inGuest<string>(
        guestId,
        `fetch('http://127.0.0.1:${info.modelGatewayPort}/v1/models', { mode: 'no-cors' }).then(() => 'reached', () => 'blocked')`,
      )
      expect(gateway).toBe('blocked')
      await requests.getByText(`http://127.0.0.1:${info.modelGatewayPort}/v1/models`, { exact: true }).waitFor()
      await panel.getByRole('button', { name: /^控制台/u }).click()

      // Both an opaque frame and a transformed frame with an input that switched to plain text must be covered.
      const layout = await inGuest<{ width: number; height: number }>(
        guestId,
        `(async()=>{
        const make = left => {
          const frame = document.createElement('iframe')
          frame.style.cssText='position:fixed;border:0;top:35px;left:'+left+'px;width:140px;height:60px;z-index:100'
          frame.className='mask-test'
          return frame
        }
        const other = make(12)
        const arrived = new Promise(resolve=>window.addEventListener('message',event=>{
          if(event.data==='fixture-frame-ready' && event.source===other.contentWindow)resolve()
        }))
        other.src='http://localhost:${site.port}/frame'
        document.body.append(other)
        const local = make(220)
        local.style.transform='scale(1.2)'
        local.srcdoc='<style>body{margin:0;background:yellow}</style><input type=password>'
        const loaded = new Promise(resolve=>local.onload=resolve)
        document.body.append(local)
        await Promise.all([arrived,loaded])
        return {width:innerWidth,height:innerHeight}
      })()`,
      )
      const maskSample = (transformed = false) =>
        page.evaluate(
          async ({ width, height, transformed }) => {
            type Shell = {
              browser: {
                list(): Promise<{ tabs: Array<{ tabId: string }> }>
                capture(tabId: string): Promise<{ ok: boolean; image?: { data: Uint8Array } }>
              }
            }
            const api = (window as unknown as { latchShell: Shell }).latchShell.browser
            const shot = await api.capture((await api.list()).tabs[0]!.tabId)
            if (!shot.ok || !shot.image) return []
            const bitmap = await createImageBitmap(new Blob([new Uint8Array(shot.image.data)], { type: 'image/png' }))
            const canvas = document.createElement('canvas')
            canvas.width = bitmap.width
            canvas.height = bitmap.height
            const context = canvas.getContext('2d')!
            context.drawImage(bitmap, 0, 0)
            bitmap.close()
            return [[18, 40], [145, 89], transformed ? [224, 39] : [210, 35], transformed ? [356, 91] : [367, 95], [190, 55]].map(
              ([x, y]) =>
                Array.from(
                  context.getImageData(Math.floor((x! * canvas.width) / width), Math.floor((y! * canvas.height) / height), 1, 1).data,
                ).join(','),
            )
          },
          { ...layout, transformed },
        )
      const checkMasks = async (transformed = false) => {
        const sampled = await maskSample(transformed)
        expect(sampled.slice(0, 4)).toEqual(Array(4).fill('50,52,56,255'))
        expect(sampled[4]).not.toBe('50,52,56,255')
      }
      await checkMasks()
      await inGuest(guestId, `document.querySelectorAll('.mask-test')[1].contentDocument.querySelector('input').type='text';true`)
      await checkMasks()
      // A half turn or reflection preserves the frame's bounding box. Both distant corners must be masked.
      for (const css of ['rotate:180deg', 'scale:-1 1']) {
        await inGuest(
          guestId,
          `(()=>{const f=document.querySelectorAll('.mask-test')[1]; f.style.cssText='position:fixed;top:35px;left:220px;width:140px;height:60px;border:0;z-index:100;${css}';return true})()`,
        )
        await checkMasks(true)
      }
      await inGuest(
        guestId,
        `new Promise(resolve=>{
        const f=document.querySelectorAll('.mask-test')[1]
        const wrap=document.createElement('section')
        wrap.style.cssText='position:fixed;left:220px;top:35px;width:140px;height:60px;transform:rotate(180deg);z-index:100'
        document.body.append(wrap)
        f.style.cssText='position:absolute;inset:0;width:140px;height:60px;border:0'
        f.onload=()=>resolve(true)
        wrap.append(f)
      })`,
      )
      await checkMasks(true)
      await inGuest(guestId, `document.querySelectorAll('.mask-test').forEach(frame=>frame.remove());true`)

      // An overlay of the page over the canvas: the view hides and its last frame stands in.
      await panel.getByRole('button', { name: '更多', exact: true }).click()
      await frame.waitFor()
      await waitFor(async () => (await viewOf(guestId))?.visible === false)
      await captureThemes(app, page, 'occluded--1440')
      await page.keyboard.press('Escape')
      await frame.waitFor({ state: 'detached' })
      await waitFor(async () => (await viewOf(guestId))?.visible === true)

      // Loading: the tab turns, and reload becomes stop.
      await address.fill(`127.0.0.1:${site.port}/slow`)
      await address.press('Enter')
      await panel.getByRole('button', { name: '停止', exact: true }).waitFor()
      await captureThemes(app, page, 'loading--1440')
      await panel.getByRole('tab', { name: '慢页面', exact: true }).waitFor({ timeout: 10_000 })

      // A local address with nothing on it yet: 等待…, tried again every two seconds until the server answers.
      await address.fill(`127.0.0.1:${laterPort}`)
      await address.press('Enter')
      await panel.getByText(`等待 127.0.0.1:${laterPort}…`, { exact: true }).waitFor()
      await waitFor(async () => (await viewOf(guestId))?.visible === false)
      await captureThemes(app, page, 'waiting--1440')
      starting = await listen(fixtureSite(), laterPort)
      await panel.getByRole('tab', { name: '浏览器夹具', exact: true }).waitFor({ timeout: 10_000 })
      await waitFor(async () => (await viewOf(guestId))?.visible === true)

      // A failure that waiting cannot fix says why, with 重新载入.
      await address.fill(`https://127.0.0.1:${site.port}/`)
      await address.press('Enter')
      await panel.getByText(new RegExp(`^连不上 127\\.0\\.0\\.1:${site.port}（ERR_`, 'u')).waitFor()
      await captureThemes(app, page, 'failed--1440')
      await address.fill(`127.0.0.1:${site.port}`)
      await address.press('Enter')
      await waitFor(async () => (await viewOf(guestId))?.visible === true)

      const secureAddress = `https://latch-test.localhost:${secure.port}/`
      await address.fill(secureAddress)
      await address.press('Enter')
      const review = panel.getByRole('button', { name: '查看本机证书…' })
      await review.click()
      expect(secureHits).toBe(0)
      const consent = page.getByRole('dialog', { name: '仅为这次访问接受自签证书？' })
      expect(await consent.innerText()).toContain(new URL(secureAddress).origin)
      await captureThemes(app, page, 'certificate--1440')
      await consent.getByRole('button', { name: '仅打开一次' }).click()
      const isolated = panel.getByRole('tab', { name: '本机单次预览', exact: true })
      await isolated.waitFor()
      await expect.poll(() => secureHits).toBe(1)
      const exceptionId = (await guests()).find(item => item.id !== guestId && item.url === secureAddress)!.id
      expect(
        await app.evaluate(
          ({ webContents }, [a, b]) => {
            const temporary = webContents.fromId(a!)!.session
            return !temporary.isPersistent() && temporary !== webContents.fromId(b!)!.session
          },
          [exceptionId, guestId],
        ),
      ).toBe(true)
      await isolated.focus()
      await page.keyboard.press('Delete')
      await waitFor(async () => (await guests()).length === 1)
      await address.fill(secureAddress)
      await address.press('Enter')
      await review.waitFor()
      expect(secureHits).toBe(1)
      await address.fill(local)
      await address.press('Enter')
      await waitFor(async () => (await viewOf(guestId))?.visible === true)

      // 1024: the same states fit a narrower panel.
      await resize(1024)
      await new Promise(done => setTimeout(done, 400))
      await captureThemes(app, page, 'loaded--1024')
      await panel.getByRole('button', { name: /^控制台/u }).click()
      await captureThemes(app, page, 'drawer--1024')
      await panel.getByRole('button', { name: /^控制台/u }).click()
      await resize(1440)

      // A page request stays inline. The isolated dialog preload exposes no general-purpose IPC or shell API.
      await inGuest(
        guestId,
        `document.querySelector('#save').onclick=()=>{document.body.dataset.response=prompt('为这份设置取个名字')};true`,
      )
      await app.evaluate(({ webContents }, id) => {
        const guest = webContents.fromId(id)!
        guest.focus()
        for (const type of ['mouseDown', 'mouseUp'] as const) guest.sendInputEvent({ type, button: 'left', clickCount: 1, x: 80, y: 100 })
      }, guestId)
      const question = panel.getByRole('group', { name: '来自网页的提示' })
      await question.getByText('为这份设置取个名字').waitFor()
      expect(await question.innerText()).toContain(new URL(local).origin)
      for (const name of ['选取元素', '截图']) expect(await panel.getByRole('button', { name, exact: true }).isDisabled()).toBe(true)
      await page.keyboard.press('Meta+Shift+s')
      expect(await panel.locator('[data-picking]').count()).toBe(0)
      await more.click()
      await expect.poll(async () => (await viewOf(guestId))?.visible, { timeout: 1400 }).toBe(false)
      await page.keyboard.press('Escape')
      await waitFor(async () => (await viewOf(guestId))?.visible === true)
      await expectUnmovedByInjectedStyles(page, [
        '.browser-page-dialog',
        '.browser-page-dialog strong',
        '.browser-page-dialog bdi',
        '.browser-page-dialog p',
        '.browser-page-dialog input',
      ])
      // The DOM prompt suspends the guest's renderer until answered. Capture the actual shell controls independently.
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await question.screenshot({ path: join(CAPTURES, `dialog--1440--${scheme}.png`), animations: 'disabled' })
      }
      await page.emulateMedia({ colorScheme: 'light' })
      await question.getByLabel('回复网页').fill('本地')
      await question.getByRole('button', { name: '确定' }).click()
      await expect.poll(() => inGuest(guestId, 'document.body.dataset.response')).toBe('本地')

      // A reload of the page keeps the tab: listed again and placed when the tab shows. The open session, its panel and
      // the panel's tabs come back with the page (remembered on this device since 382abe25), a moment after it connects:
      // the shortcut pressed in between would shut the panel again.
      await page.reload()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      expect((await guests()).map(guest => guest.id)).toContain(guestId)
      // A prompt reply protects the document. Reloading the shell must retain that protection as well as the tab.
      await panel.getByRole('tab', { name: new URL(local).host, exact: true }).waitFor()
      expect(await panel.getByRole('tab', { name: '浏览器夹具', exact: true }).count()).toBe(0)
      await waitFor(async () => (await viewOf(guestId))?.visible === true)

      await panel.getByRole('button', { name: '新标签', exact: true }).click()
      await panel.getByRole('tab', { name: '新标签', exact: true }).waitFor()
      await captureThemes(app, page, 'blank-tab--1440')

      // Only an explicit, confirmed tab can retain a site's login. Test a harmless marker, never an account.
      const newSaved = async () => {
        await more.click()
        await page.getByText('新建保留登录的标签…', { exact: true }).click()
        const confirm = page.getByRole('button', { name: '新建并保留登录', exact: true })
        await confirm.waitFor()
        await confirm.click()
        await panel.getByRole('img', { name: '保留登录' }).waitFor()
        await address.fill(local)
        await address.press('Enter')
        await waitFor(async () => (await guests()).filter(item => item.url === local).length >= 2)
        const savedId = (await guests()).find(item => item.id !== guestId && item.url === local)!.id
        await waitFor(async () => (await viewOf(savedId))?.visible === true)
        return savedId
      }
      await inGuest(guestId, `document.cookie='theme=temporary; Path=/';true`)
      const saved = await newSaved()
      expect(await inGuest(saved, 'document.cookie.includes("theme=temporary")')).toBe(false)
      await inGuest(saved, `document.cookie = 'theme=saved; Max-Age=3600; Path=/';true`)
      expect(await inGuest(guestId, 'document.cookie.includes("theme=saved")')).toBe(false)
      await captureThemes(app, page, 'saved--1440')
      // An actual native click may open a sandboxed, origin-labelled child. Its opener is the page, never the app.
      await app.evaluate(({ webContents }, id) => {
        const guest = webContents.fromId(id)!
        guest.focus()
        guest.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: 80, y: 262 })
        guest.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: 80, y: 262 })
      }, saved)
      // Hold the HTTP response until Chromium has created the initial blank document and the origin strip has loaded.
      await waitFor(() => !!releaseLogin)
      const pendingPopup = () =>
        app.evaluate(({ BaseWindow, WebContentsView }) => {
          const child = BaseWindow.getAllWindows().find(window =>
            window.contentView.children.some(
              view =>
                view instanceof WebContentsView
                && view.webContents.getURL().endsWith('/browser-origin.html')
                && !view.webContents.isLoading(),
            ),
          )
          if (!child) return undefined
          return {
            shown: child.isVisible(),
            title: child.getTitle(),
            visibleViews: child.contentView.children.filter(view => view.getVisible()).length,
          }
        })
      await expect.poll(pendingPopup).toEqual({ shown: false, title: '', visibleViews: 0 })
      releaseLogin!()
      const popup = () =>
        app.evaluate(({ BaseWindow }, origin) => {
          const child = BaseWindow.getAllWindows().find(window => window.getTitle() === origin)
          return child?.contentView.children.map(view => ({
            y: view.getBounds().y,
            h: view.getBounds().height,
            visible: view.getVisible(),
          }))
        }, new URL(local).origin)
      await expect
        .poll(popup)
        .toEqual(expect.arrayContaining([expect.objectContaining({ y: 0, h: 34 }), expect.objectContaining({ y: 34, visible: true })]))
      await expect.poll(() => inGuest(saved, 'document.body.dataset.received')).toBe('yes')
      const strip = await app.evaluate(async ({ BaseWindow, WebContentsView }, origin) => {
        const child = BaseWindow.getAllWindows().find(window => window.getTitle() === origin)
        const bar = child?.contentView.children.find(view => view.getBounds().y === 0)
        if (!(bar instanceof WebContentsView)) throw new Error('Missing location strip')
        const ui = bar.webContents
        // JavaScript is disabled in the strip. Read what accessibility exposes, without running any page code.
        ui.debugger.attach()
        try {
          const tree = (await ui.debugger.sendCommand('Accessibility.getFullAXTree')) as { nodes: Array<{ name?: { value?: string } }> }
          return {
            location: ui.getURL().split('/').at(-1),
            display: tree.nodes.map(node => node.name?.value).filter(Boolean),
            image: (await ui.capturePage()).toPNG().toString('base64'),
          }
        } finally {
          ui.debugger.detach()
        }
      }, new URL(local).origin)
      expect(strip.location).toBe('browser-origin.html')
      await writeFile(join(CAPTURES, 'popup-origin.png'), Buffer.from(strip.image, 'base64'))
      expect(strip.display).toContain(new URL(local).origin)
      expect(strip.display).not.toContain('不可信的页面标题')
      const auth = (await guests()).find(item => item.url === local + 'login')!.id
      expect(await inGuest(auth, '[typeof require,typeof process,typeof window.latchShell,!!window.opener]')).toEqual([
        'undefined',
        'undefined',
        'undefined',
        true,
      ])
      expect(
        await inGuest(auth, `fetch('http://127.0.0.1:${info.modelGatewayPort}/v1/models',{mode:'no-cors'}).then(()=>false,()=>true)`),
      ).toBe(true)
      await app.evaluate(
        ({ BaseWindow }, origin) =>
          BaseWindow.getAllWindows()
            .find(window => window.getTitle() === origin)
            ?.close(),
        new URL(local).origin,
      )
      await expect.poll(popup).toBeUndefined()
      await panel.getByRole('tab', { name: '浏览器夹具', exact: true }).last().focus()
      await page.keyboard.press('Delete')
      await waitFor(async () => (await guests()).length === 2)
      const next = await newSaved()
      expect(await inGuest(next, 'document.cookie.includes("theme=saved")')).toBe(true)
      // Relaunch against the same temporary data directory. Default remains ephemeral across app restarts.
      await app.close()
      application = await launch()
      app = application
      const after = await app.firstWindow()
      after.setDefaultTimeout(20_000)
      await resize(1440)
      const resume = after.getByRole('button', { name: '继续', exact: true })
      const connected = after.locator('.app-shell[data-connection="connected"]')
      await resume.or(connected).first().waitFor()
      if (await resume.isVisible()) await resume.click()
      await connected.waitFor()
      await after.locator(`[data-task-id="${sessionId}"]`).click()
      const again = after.getByRole('region', { name: '浏览器', exact: true })
      if (!(await again.isVisible())) await after.keyboard.press('Meta+Shift+b')
      await again.waitFor()
      const newAddress = again.getByRole('textbox', { name: '地址', exact: true })
      const newMenu = again.locator('.browser-toolbar').getByRole('button', { name: '更多', exact: true })
      const loadGuest = async (savedSignIn = false) => {
        if (savedSignIn) {
          await newMenu.click()
          await after.getByText('新建保留登录的标签…', { exact: true }).click()
          await after.getByRole('button', { name: '新建并保留登录', exact: true }).click()
          await again.getByRole('img', { name: '保留登录' }).waitFor()
        }
        const openIds = (await guests()).filter(item => item.url === local).map(item => item.id)
        await newAddress.fill(local)
        await newAddress.press('Enter')
        await waitFor(async () => (await guests()).some(item => item.url === local && !openIds.includes(item.id)))
        const id = (await guests()).filter(item => item.url === local).sort((a, b) => b.id - a.id)[0]!.id
        await waitFor(async () => (await viewOf(id))?.visible === true)
        return id
      }
      const normal = await loadGuest()
      expect(await inGuest(normal, 'document.cookie.includes("theme=")')).toBe(false)
      const restored = await loadGuest(true)
      expect(await inGuest(restored, 'document.cookie.includes("theme=saved")')).toBe(true)
      await newMenu.click()
      await after.getByText('清除这个项目的浏览数据…', { exact: true }).click()
      const clear = after.getByRole('button', { name: '清除', exact: true })
      await clear.click()
      await clear.waitFor({ state: 'hidden' })
      await waitFor(async () => (await guests()).length === 0)
      const cleanSaved = await loadGuest(true)
      expect(await inGuest(cleanSaved, 'document.cookie.includes("theme=")')).toBe(false)
      await again.getByRole('button', { name: '新标签', exact: true }).click()
      await waitFor(async () => (await guests()).length === 2)
      // Archiving the session, on any device, closes its tabs.
      expect((await guests()).length).toBe(2)
      const archived = await owner.request('tasks/batch', { body: { action: 'archive', ids: [sessionId] } })
      expect(archived.status).toBe(200)
      await waitFor(async () => (await guests()).length === 0)
    } finally {
      await application?.close()
      await starting?.close()
      await secure.close()
      await site.close()
      await testHost.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})
