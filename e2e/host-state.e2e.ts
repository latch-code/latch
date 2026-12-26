import { chromium, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { latchEnv } from '@latch-code/host/env'
import { documentFixtures } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { MAC_HOST, startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSection, openSettings, reachable, showTooltip } from './helpers/layout.ts'
import { recordClipboardWrites } from './helpers/clipboard.ts'
import { promptValue } from './helpers/prompt.ts'
import { homeInput } from './helpers/workbench.ts'

declare global {
  interface Window {
    quickReconnect: {
      cut: () => Promise<void>
      reading: () => boolean
      snapshots: number
      release?: () => void
    }
  }
}

/** The widths the banner is checked at besides the desktop one; each is a separately enrolled browser. */
const NARROW = [
  { label: 'phone', viewport: { width: 375, height: 812 }, touch: true },
  { label: 'tablet', viewport: { width: 768, height: 1024 }, touch: true },
] as const

async function openPage(browser: Browser, viewport: { width: number; height: number }, touch: boolean) {
  const context = await browser.newContext({
    viewport,
    hasTouch: touch,
    isMobile: touch,
    deviceScaleFactor: 1,
    colorScheme: 'light',
    locale: 'zh-CN',
  })
  context.setDefaultTimeout(20_000)
  return { context, page: await context.newPage() }
}

/** Captures `page` in light and then dark mode; the banner must stay inside the width in both. */
async function captureBothThemes(page: Page, name: string, banner: string) {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.locator('.banner-region').filter({ visible: true }).getByText(banner, { exact: true }).waitFor()
    // Before the tablet media query changes, the covered phone list must already have released its copy.
    expect(await page.locator('.app-shell[data-start] .phone-list').getByText(banner, { exact: true }).count()).toBe(0)
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `test-results/${name}-${scheme}.png`, animations: 'disabled' })
  }
  await page.emulateMedia({ colorScheme: 'light' })
}

describe('the Host announcing it stops answering', () => {
  let browser: Browser
  let page: Page
  let testHost: TestHost
  const contexts: BrowserContext[] = []
  const narrow: Array<{ label: string; page: Page }> = []
  const requests: string[] = []

  beforeAll(async () => {
    testHost = await startTestHost({ demo: true, hostName: 'studio-mini' })
    browser = await chromium.launch(browserLaunchOptions())
    const desktop = await openPage(browser, { width: 1440, height: 900 }, false)
    contexts.push(desktop.context)
    page = desktop.page
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path === '/link/api/events' || path === '/link/api/snapshot') requests.push(`${Date.now()} ${path}`)
    })
    await mkdir('test-results', { recursive: true })
    await enrollBrowser(page, testHost, { name: '状态测试浏览器' })
    for (const { label, viewport, touch } of NARROW) {
      const opened = await openPage(browser, viewport, touch)
      contexts.push(opened.context)
      await enrollBrowser(opened.page, testHost, { name: `状态测试 ${label}` })
      narrow.push({ label, page: opened.page })
    }
  }, 90_000)

  afterAll(async () => {
    for (const context of contexts) await context.close().catch(() => {})
    await browser?.close()
    await testHost?.close()
  })

  it('shows why and since when, reconnects when the Host said to, and clears the line once it answers', async () => {
    const report = (body: unknown) => testHost.raw('unix', 'api/host/state', { method: 'POST', body })
    const banner = page.locator('.banner-region').filter({ visible: true })

    // The computer goes to sleep: the page drops its stream at once and tries again after the announced 10 seconds.
    requests.length = 0
    const announced = Date.now()
    expect((await report({ state: 'sleeping' })).status).toBe(200)
    const asleep = banner.getByText(/^studio-mini 已休眠（\d{2}:\d{2} 起）$/u)
    await asleep.waitFor()
    await banner.getByText('唤醒后自动重连').waitFor()
    expect(await page.locator('.app-shell').getAttribute('data-connection')).toBe('reconnecting')
    await page.screenshot({ path: 'test-results/host-state-sleeping.png', animations: 'disabled' })
    // This Host never slept, so the first attempt after the wait connects and the line goes away.
    await connected(page)
    await asleep.waitFor({ state: 'detached' })
    const first = requests.find(line => line.endsWith('/link/api/events'))
    expect(Number(first!.split(' ')[0]) - announced).toBeGreaterThanOrEqual(8_000)

    // The same line on a phone, a tablet and the desktop, light and dark. Each report holds every page off for another
    // ten seconds, so each page is captured right after one.
    for (const target of [...narrow, { label: 'desktop', page }]) {
      expect((await report({ state: 'sleeping' })).status).toBe(200)
      const title = await target.page
        .locator('.banner-region')
        .filter({ visible: true })
        .getByText(/^studio-mini 已休眠（\d{2}:\d{2} 起）$/u)
        .textContent()
      await captureBothThemes(target.page, `host-state-sleeping-${target.label}`, title!)
    }
    // Every page dropped its stream, so each clears the line once its next attempt after the announced wait connects.
    for (const target of [page, ...narrow.map(item => item.page)]) {
      await connected(target)
      await target
        .locator('.banner-region')
        .filter({ visible: true })
        .getByText(/^电脑已休眠/u)
        .waitFor({ state: 'detached' })
    }

    // A restart said ahead: the Host's last frame names it, and the page says so instead of a generic line.
    expect((await report({ state: 'stopping', reason: 'restart' })).status).toBe(200)
    await testHost.host.close()
    await banner.getByText('studio-mini 上的 Latch 正在重启', { exact: true }).waitFor()
    await banner.getByText('几秒后自动重连').waitFor()
    expect(await banner.getByText('连接已中断，正在重连…', { exact: true }).count()).toBe(0)
    await page.screenshot({ path: 'test-results/host-state-restarting.png', animations: 'disabled' })
    // This Host does not come back, so the line stays while each page is captured.
    for (const target of [...narrow, { label: 'desktop', page }])
      await captureBothThemes(target.page, `host-state-restarting-${target.label}`, 'studio-mini 上的 Latch 正在重启')
  }, 120_000)
})

describe('the connection line without an announcement', () => {
  it('reads one snapshot after a fast reopen and stays reconnecting until it arrives without losing the draft', async () => {
    const testHost = await startTestHost({ demo: true })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const { page } = await openPage(browser, { width: 1440, height: 900 }, false)
      await page.addInitScript(() => {
        const fetch = window.fetch.bind(window)
        const cut = new AbortController()
        let retry: Response | undefined
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href)
          if (url.pathname === '/link/api/events') {
            if (cut.signal.aborted) {
              const response = retry
              retry = undefined
              return response ?? fetch(input, init)
            }
            window.quickReconnect = {
              snapshots: 0,
              reading: () => false,
              async cut() {
                // Give the first retry an already authorized response, independent of loopback latency.
                const response = await fetch(input, { ...init, signal: null })
                if (!response.ok || !response.body) throw new Error('Could not open a replacement stream')
                retry = response
                this.reading = () => response.body?.locked === true
                cut.abort()
              },
            }
            return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, cut.signal]) : cut.signal })
          }
          if (cut.signal.aborted && url.pathname === '/link/api/snapshot') {
            const probe = window.quickReconnect
            const first = ++probe.snapshots === 1
            const response = await fetch(input, init)
            if (first && (response.ok || response.status === 304)) {
              await new Promise<void>(resolve => {
                probe.release = resolve
              })
            }
            return response
          }
          return fetch(input, init)
        }
      })
      await enrollBrowser(page, testHost)
      const input = homeInput(page)
      const send = page.locator('.workbench-home').getByRole('button', { name: '发送', exact: true })
      await input.fill('等同步完成后发送')
      await expect.poll(() => send.isEnabled()).toBe(true)
      try {
        await page.evaluate(() => window.quickReconnect.cut())
        await page.waitForFunction(() => window.quickReconnect.reading() && !!window.quickReconnect.release)
        await page.locator('.app-shell[data-connection="reconnecting"]').waitFor()
        expect(await input.isEditable()).toBe(true)
        expect(await promptValue(input)).toBe('等同步完成后发送')
        expect(await page.evaluate(() => window.quickReconnect.snapshots)).toBe(1)
      } finally {
        await page.evaluate(() => window.quickReconnect.release?.())
      }
      await connected(page)
      expect(await page.evaluate(() => window.quickReconnect.snapshots)).toBe(1)
      expect(await promptValue(input)).toBe('等同步完成后发送')
      expect(await send.isEnabled()).toBe(true)
      const settings = await openSettings(page)
      await openSection(settings, '关于')
      const copy = settings.getByRole('button', { name: '复制重连诊断', exact: true })
      const copied = await recordClipboardWrites(page)
      await copy.click()
      await expect.poll(copied).toEqual([expect.stringMatching(/^reconnect ms: open \d+, synced \d+, live -, reason read-error$/u)])
      for (const { label, viewport } of [{ label: 'desktop', viewport: { width: 1440, height: 900 } }, ...NARROW]) {
        await page.setViewportSize(viewport)
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await reachable(copy)
          await noHorizontalOverflow(page, settings)
          await page.screenshot({ path: `test-results/reconnect-diagnostics-${label}-${colorScheme}.png`, animations: 'disabled' })
        }
      }
    } finally {
      await browser.close()
      await testHost.close()
    }
  })

  it('distinguishes an interrupted stream from a failed snapshot and recovers each without a manual retry', async () => {
    const testHost = await startTestHost({ demo: true, hostName: 'studio-mini' })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const desktop = { label: 'desktop', viewport: { width: 1440, height: 900 } }
      const { page } = await openPage(browser, desktop.viewport, false)
      await page.addInitScript(() => {
        // Interrupt just the open fetch reader. The browser stays online and still reads snapshots from the Host.
        const fetch = window.fetch.bind(window)
        let cut = new AbortController()
        window.addEventListener('fixture-cut-stream', () => {
          cut.abort()
          cut = new AbortController()
        })
        window.fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href)
          if (url.pathname !== '/link/api/events') return fetch(input, init)
          return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, cut.signal]) : cut.signal })
        }
      })
      await enrollBrowser(page, testHost, { name: '同步测试浏览器' })
      await mkdir('test-results', { recursive: true })
      const capture = async (name: string, title: string) => {
        for (const { label, viewport } of [desktop, ...NARROW]) {
          await page.setViewportSize(viewport)
          await captureBothThemes(page, `connection-${name}-${label}`, title)
        }
      }
      const banner = page.locator('.banner-region').filter({ visible: true })
      const events = '**/link/api/events*'
      const snapshot = '**/link/api/snapshot'
      const streamTitle = '实时更新已中断，正在重连…'
      const syncTitle = '会话状态同步失败，正在重试…'
      await page.route(events, route => route.abort('connectionreset'))
      const freshSnapshot = page.waitForResponse(
        response => response.url().endsWith('/link/api/snapshot') && (response.ok() || response.status() === 304),
      )
      // The retry starts after the first one-second backoff. Observe its new request separately from the cut reader.
      const retriedStream = page.waitForRequest(request => new URL(request.url()).pathname === '/link/api/events', { timeout: 5_000 })
      await Promise.all([freshSnapshot, retriedStream, page.evaluate(() => window.dispatchEvent(new Event('fixture-cut-stream')))])
      await capture('stream-interrupted', streamTitle)
      await page.unroute(events)
      await connected(page)
      await banner.getByText(streamTitle, { exact: true }).waitFor({ state: 'hidden' })

      // A real frame now asks for a fresh snapshot on the healthy stream. Only the snapshot read fails.
      let streamRequests = 0
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/link/api/events') streamRequests++
      })
      await page.route(snapshot, route => route.abort('connectionreset'))
      expect((await testHost.raw('unix', 'api/host/state', { method: 'POST', body: { state: 'awake' } })).status).toBe(200)
      await capture('sync-failed', syncTitle)
      await page.unroute(snapshot)
      await connected(page)
      await banner.getByText(syncTitle, { exact: true }).waitFor({ state: 'hidden' })
      expect(streamRequests).toBe(0)
    } finally {
      await browser.close()
      await testHost.close()
    }
  }, 90_000)

  it('says this device has no network only when the browser says so, and otherwise names the computer it cannot reach', async () => {
    const testHost = await startTestHost({ demo: true, hostName: 'studio-mini' })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const { context, page } = await openPage(browser, { width: 1440, height: 900 }, false)
      await enrollBrowser(page, testHost, { name: '断网测试浏览器' })
      const banner = page.locator('.banner-region').filter({ visible: true })
      await context.setOffline(true)
      await banner.getByText('这台设备没有联网', { exact: true }).waitFor()
      // Back on the network, but the computer does not answer and never said why.
      await page.route('**/link/api/**', route => route.abort('connectionrefused'))
      await context.setOffline(false)
      await banner.getByText('连不上 studio-mini，正在重连…', { exact: true }).waitFor()
      expect(await banner.getByText(/没有联网|已离线|检查网络/u).count()).toBe(0)
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await page.screenshot({ path: `test-results/connection-unreachable-${scheme}.png`, animations: 'disabled' })
      }
      // The computer answers, but with an error of its own: that is not 连不上.
      await page.unroute('**/link/api/**')
      await page.route('**/link/api/**', route => route.fulfill({ status: 503, json: { error: 'unavailable', message: '暂时不可用' } }))
      await banner.getByText('studio-mini 上的 Latch 出错（HTTP 503）', { exact: true }).waitFor()
      await page.screenshot({ path: 'test-results/connection-host-error-light.png', animations: 'disabled' })
      await page.unroute('**/link/api/**')
      await connected(page)
      await context.close()
    } finally {
      await browser.close()
      await testHost.close()
    }
  }, 60_000)
})

describe('a Host refusing the device after it announced a stop', () => {
  let browser: Browser
  let testHost: TestHost

  beforeAll(async () => {
    testHost = await startTestHost({ demo: true, hostName: 'studio-mini' })
    browser = await chromium.launch(browserLaunchOptions())
  })

  afterAll(async () => {
    await browser?.close()
    await testHost?.close()
  })

  it('leaves the announcement for the enrollment page when the next stream attempt is refused', async () => {
    const { context, page } = await openPage(browser, { width: 1440, height: 900 }, false)
    try {
      await enrollBrowser(page, testHost, { name: '撤销测试浏览器' })
      const device = testHost.host.security.devices.list().find(item => item.name === '撤销测试浏览器')!
      expect((await testHost.raw('unix', 'api/host/state', { method: 'POST', body: { state: 'sleeping' } })).status).toBe(200)
      const asleep = page
        .locator('.banner-region')
        .filter({ visible: true })
        .getByText(/^studio-mini 已休眠（\d{2}:\d{2} 起）$/u)
      await asleep.waitFor()
      // Revoked while the page waits out the announced ten seconds: the next stream attempt gets 401 device-revoked.
      expect((await testHost.raw('unix', `api/devices/${device.id}`, { method: 'DELETE' })).status).toBe(200)
      await page.getByRole('heading', { name: '连接到 Latch', exact: true }).waitFor({ timeout: 30_000 })
      await page.getByText('这台设备已被移除。要继续使用，请重新连接。', { exact: true }).first().waitFor()
      expect(await asleep.count()).toBe(0)
    } finally {
      await context.close()
    }
  }, 60_000)
})

describe('a Host older than the page', () => {
  let browser: Browser
  let testHost: TestHost
  let ui: string
  let currentBuild: string
  const previousBuild = '20261107T080000Z-0a1b2c'
  const builtUi = resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web')

  beforeAll(async () => {
    // The page as just built, beside a Host that started with an earlier build of it.
    ui = await mkdtemp(join(tmpdir(), 'latch-old-host-'))
    await cp(builtUi, ui, { recursive: true })
    const { build } = JSON.parse(await readFile(join(ui, 'build.json'), 'utf8')) as { build: string }
    expect(build).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{6}$/u)
    currentBuild = build
    await writeFile(join(ui, 'build.json'), JSON.stringify({ build: previousBuild }))
    testHost = await startTestHost({ demo: true, hostName: 'studio-mini', uiDir: ui })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir('test-results', { recursive: true })
  })

  afterAll(async () => {
    await browser?.close()
    await testHost?.close()
    await rm(ui, { recursive: true, force: true })
  })

  it('says once, in amber, that the computer’s Latch needs a restart, with how behind ⓘ and no restart button off the Mac', async () => {
    for (const { label, viewport, touch } of [{ label: 'desktop', viewport: { width: 1440, height: 900 }, touch: false }, NARROW[0]]) {
      const { context, page } = await openPage(browser, viewport, touch)
      try {
        await enrollBrowser(page, testHost, { name: `旧版本 ${label}` })
        const title = 'studio-mini 上的 Latch 还是旧版本'
        const notice = page.locator('.banner-region .ui-notice', { hasText: title }).filter({ visible: true })
        await notice.waitFor()
        expect(await notice.getAttribute('data-tone')).toBe('warn')
        expect(await page.getByText(title, { exact: true }).filter({ visible: true }).count()).toBe(1)
        await notice.getByText('重启 Latch 后才能用新功能', { exact: true }).waitFor()
        expect(await notice.getByRole('button', { name: '重启 Latch' }).count()).toBe(0)
        // The ⓘ is a mark whose tooltip is the detail (00d98cb1), held on touch.
        const hint = await showTooltip(page, notice.getByRole('img', { name: '怎么重启' }), touch)
        // A Host on Linux is restarted by its command; only one on macOS has a confirmation component to pin again.
        await hint.tip
          .getByText(
            MAC_HOST
              ? '在 studio-mini 上重启 Latch 服务。仅当「关于」提示开发组件签名已变，才需在停机后运行 pnpm latch presence repin。'
              : '在 studio-mini 上运行 pnpm latch host restart（或停止 Latch 服务后重新启动）。',
            { exact: true },
          )
          .waitFor()
        await captureBothThemes(page, `old-host-${label}`, title)
        await hint.close()
      } finally {
        await context.close()
      }
    }
  }, 90_000)

  it('loads the current page and keeps drafts from both the update checker and a retired PDF module', async () => {
    // Two versions of the real page. A separate URL space for the first graph gives each old import its own module URL.
    const htmlPath = join(ui, 'index.html')
    const html = await readFile(htmlPath, 'utf8')
    const entry = /<script\b[^>]*\bsrc="\/link\/assets\/([^"/]+\.js)"/u.exec(html)?.[1]
    if (!entry) throw new Error('The built page has no module entry')
    const oldAssets = join(ui, 'assets', 'previous')
    await cp(join(builtUi, 'assets'), oldAssets, { recursive: true })
    let sawBuild = false
    for (const file of await readdir(oldAssets)) {
      if (!file.endsWith('.js')) continue
      const target = join(oldAssets, file)
      const code = await readFile(target, 'utf8')
      const hasBuild = code.includes(currentBuild)
      const isEntry = file === entry
      if (!hasBuild && !isEntry) continue
      if (hasBuild) sawBuild = true
      const next = hasBuild ? code.replaceAll(currentBuild, previousBuild) : code
      await writeFile(target, isEntry ? next.replaceAll('"assets/', '"assets/previous/') : next)
      // Browsers negotiate a precompressed copy first. This fixture changed the old chunk's bytes after the build.
      await Promise.all(['.br', '.gz'].map(suffix => rm(target + suffix, { force: true })))
    }
    expect(sawBuild).toBe(true)
    await writeFile(htmlPath, html.replaceAll('/link/assets/', '/link/assets/previous/'))

    const viewport = { width: 1440, height: 900 }
    const [first, second] = await Promise.all([openPage(browser, viewport, false), openPage(browser, viewport, false)])
    const checker = first.page,
      stale = second.page
    const draft = (target: Page) => target.getByRole('textbox', { name: '新会话消息', exact: true })
    const reopen = async (target: Page, reload: Locator, text: string) => {
      await reload.waitFor()
      await Promise.all([target.waitForEvent('framenavigated', frame => frame === target.mainFrame()), reload.click()])
      await connected(target)
      await expect.poll(() => promptValue(draft(target))).toBe(text)
      await target
        .locator('.banner-region')
        .filter({ visible: true })
        .getByText('studio-mini 上的 Latch 还是旧版本', { exact: true })
        .waitFor()
      const settings = await openSettings(target)
      await settings.getByText('界面语言', { exact: true }).first().waitFor()
    }
    const warmed = stale.waitForResponse(
      response => /\/assets\/previous\/DocumentPreview-[^/]+\.js$/u.test(new URL(response.url()).pathname) && response.ok(),
    )
    try {
      for (const [target, text] of [
        [checker, '更新前的草稿'],
        [stale, '预览出错前的草稿'],
      ] as const) {
        await enrollBrowser(target, testHost, { name: text, scopes: ['admin'] })
        await draft(target).fill(text)
      }
      // A PDF opens in two optional chunks. The outer one is warmed while the page is idle, before publication; the PDF
      // reader is first asked for when a PDF is opened, and by then the Host no longer has it.
      expect((await (await warmed).finished()) ?? 'loaded').toBe('loaded')
      const attachment = 'report.pdf'
      await stale.getByLabel('选择附件', { exact: true }).setInputFiles({
        name: attachment,
        mimeType: 'application/pdf',
        buffer: Buffer.from(documentFixtures(() => []).pdf()),
      })
      const tile = stale.getByLabel('消息附件', { exact: true }).getByRole('button', { name: attachment, exact: true })
      await stale.locator('.attachment-draft[data-state="ready"]').waitFor()
      // The Host stays up across publication. Its new index and assets are complete, and old optional imports now return 404.
      await writeFile(htmlPath, html)
      await writeFile(join(ui, 'build.json'), JSON.stringify({ build: currentBuild }))
      await rm(oldAssets, { recursive: true })
      await checker.getByRole('button', { name: '检查更新', exact: true }).filter({ visible: true }).first().click()
      const check = checker.getByRole('dialog', { name: '检查更新', exact: true })
      await check.getByText('有新版页面', { exact: true }).waitFor()
      await reopen(checker, check.getByRole('button', { name: '重新载入', exact: true }), '更新前的草稿')

      const [missing] = await Promise.all([
        stale.waitForResponse(response => /\/assets\/previous\/PdfPreview-[^/]+\.js$/u.test(new URL(response.url()).pathname)),
        tile.click(),
      ])
      expect(missing.status()).toBe(404)
      const viewer = stale.getByRole('dialog', { name: attachment, exact: true })
      await viewer.getByText('页面版本已更新，请重新载入后打开PDF。', { exact: true }).waitFor()
      await stale.screenshot({ path: 'test-results/retired-module.png', animations: 'disabled' })
      await reopen(stale, viewer.getByRole('button', { name: '重新载入', exact: true }), '预览出错前的草稿')
    } finally {
      await Promise.all([first.context.close(), second.context.close()])
    }
  })
})
