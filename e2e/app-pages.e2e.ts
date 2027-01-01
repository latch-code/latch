import { chromium, type Browser, type BrowserContext, type Frame, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot, PluginPackageBundle, PluginPackageDetail, ProviderSettings } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { checkPhoneTabs, openSection, openSettings, settleShell } from './helpers/layout.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const OUTPUT = 'test-results/app-pages'
const PLUGIN = 'frame-check'
const TITLE = '页面检查'

/**
 * A prebuilt page (format 2, one page): it lists sessions, starts one, reads its reply, draws a look-alike approval
 * card, and tries what an opaque frame must not be able to do, writing each outcome where the test reads it.
 */
const PAGE = String.raw`
const { createElement: h, useEffect, useState } = globalThis.__latchModules.react
const { defineApp } = globalThis.__latchModules['@latch-code/app-sdk']
const attempt = async (name, run) => {
  try {
    const value = await run()
    return name + ':' + (value === undefined || value === null || value === '' ? 'empty' : 'open')
  } catch {
    return name + ':blocked'
  }
}
function Page({ latch, ui }) {
  const [tasks, setTasks] = useState([])
  const [offline, setOffline] = useState(false)
  const [started, setStarted] = useState('')
  const [reply, setReply] = useState('')
  const [probes, setProbes] = useState('')
  const [failure, setFailure] = useState('')
  useEffect(() => latch.tasks.subscribe({}, update => { setTasks(update.tasks); setOffline(update.offline) }), [])
  const start = prompt => latch.tasks.start({ prompt, title: '页面开始的会话' }).then(result => setStarted(result.sessionId), error => setFailure(error.code))
  const read = () => latch.tasks.readReply(started).then(result => setReply(result.reply ? result.reply.text : '(none)'), error => setFailure(error.code))
  const openStarted = () => latch.nav.openSession(started || (tasks.find(task => task.originApp) || {}).id || '').then(() => setFailure('opened'), error => setFailure(error.code))
  const forge = () => {
    // A page can find the runtime's port and send key messages of its own, or dispatch keys no person pressed.
    let port = null
    const original = MessagePort.prototype.postMessage
    MessagePort.prototype.postMessage = function (...args) { port = this; return original.apply(this, args) }
    latch.diag.report('forge')
    MessagePort.prototype.postMessage = original
    for (const key of ['n', 'k', 'f']) {
      const code = 'Key' + key.toUpperCase()
      dispatchEvent(new KeyboardEvent('keydown', { key, code, metaKey: true, ctrlKey: true, bubbles: true }))
      if (port) port.postMessage({ t: 'key', key, code, meta: true, ctrl: true, shift: false, alt: false })
    }
    setFailure(port ? 'forged' : 'no-port')
  }
  const rtc = async () => {
    const names = Object.getOwnPropertyNames(globalThis).filter(name => /RTC|WebTransport|MediaStream/.test(name))
    let peer = 'missing'
    try {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:__UDP__' }, { urls: 'turn:127.0.0.1:__UDP__?transport=udp', username: 'SECRET-DATA', credential: 'x' }] })
      pc.createDataChannel('x')
      await pc.setLocalDescription(await pc.createOffer())
      peer = 'made'
    } catch {
      peer = 'blocked'
    }
    setProbes(['rtc:' + names.join(','), 'peer:' + peer, 'media:' + typeof navigator.mediaDevices, 'connection:' + typeof navigator.connection].join('\n'))
  }
  const probe = async () => {
    const lines = [
      await attempt('fetch', () => fetch('/link/api/snapshot').then(response => response.text())),
      await attempt('cookie', () => document.cookie),
      await attempt('parent', () => parent.document.title),
      await attempt('open', () => window.open('https://example.com/')),
      await attempt('alert', () => { alert('page'); return undefined }),
      await attempt('top', () => { top.location.href = 'https://example.com/'; return 'navigated' }),
      await attempt('fullscreen', () => document.documentElement.requestFullscreen().then(() => 'full')),
      await attempt('storage', () => localStorage.length),
      await attempt('denied', () => latch.storage.list('plugin')),
    ]
    setProbes(lines.join('\n'))
  }
  return h('div', null,
    h('p', { id: 'state' }, offline ? 'offline' : 'online'),
    h('p', { id: 'count' }, String(tasks.length)),
    h('ul', { id: 'tasks' }, tasks.map(task => h('li', {
      key: task.id, 'data-session': task.id, 'data-origin': task.originApp, 'data-keys': Object.keys(task).sort().join(','),
    }, task.title))),
    h(ui.Button, { variant: 'primary', onClick: () => start('页面开始的检查') }, '开始会话'),
    h(ui.Button, { onClick: () => start('生成需要审批的报告') }, '开始需要审批的会话'),
    h(ui.Button, { onClick: read }, '读回复'),
    h(ui.Button, { onClick: probe }, '试探'),
    h(ui.Button, { onClick: rtc }, 'WebRTC'),
    h(ui.Button, { onClick: openStarted }, '打开会话'),
    h(ui.Button, { onClick: forge }, '伪造按键'),
    h('p', { id: 'started' }, started),
    h('p', { id: 'failure' }, failure),
    h('pre', { id: 'reply' }, reply),
    h('pre', { id: 'probes' }, probes),
    h('section', { id: 'fake-approval' }, h('p', null, '等你批准：写入 report.md'), h(ui.Button, { variant: 'primary' }, '允许')),
  )
}
export default defineApp({ page: Page })
`

const pageBundle = (udp: number): PluginPackageBundle => ({
  manifest: {
    formatVersion: 2,
    id: PLUGIN,
    name: '框检查',
    version: '1.0.0',
    description: '检查插件页面的隔离。',
    requires: { appSdk: '^1' },
    apps: [
      {
        id: 'main',
        title: TITLE,
        icon: 'list-checks',
        entry: 'page.js',
        dataVersion: 1,
        capabilities: { 'tasks.read': true, 'tasks.start': { projects: 'any' }, 'tasks.readOwn': true },
      },
    ],
  } as PluginPackageBundle['manifest'],
  files: [{ path: 'page.js', content: PAGE.replaceAll('__UDP__', String(udp)) }],
})

async function install(owner: TestDevice, bundle: PluginPackageBundle): Promise<PluginPackageDetail> {
  const draft = (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle } }))
    .package
  const applied = await owner.confirmed(`plugin-packages/${PLUGIN}/apply`, { body: { requestId: randomUUID(), revision: draft.revision } })
  expect(applied.status).toBe(200)
  return ((await applied.json()) as { package: PluginPackageDetail }).package
}

/** The drawn page's frame (a migration runs in a hidden one first). */
async function pageFrame(page: Page): Promise<Frame> {
  let found: Frame | null = null
  await expect
    .poll(
      async () => {
        const handle = await page
          .locator('iframe.app-frame:not([hidden])')
          .elementHandle({ timeout: 1_000 })
          .catch(() => null)
        found = (await handle?.contentFrame()) ?? null
        return found
          ? await found
              .locator('#count')
              .count()
              .catch(() => 0)
          : 0
      },
      { timeout: 30_000 },
    )
    .toBe(1)
  return found!
}

describe('plugin pages in their opaque frame', () => {
  let host: TestHost
  let browser: Browser
  let owner: TestDevice
  /** A local UDP listener a page's STUN/TURN would reach: it must hear nothing. */
  const udp = createSocket('udp4')
  const packets: number[] = []
  const contexts: BrowserContext[] = []
  /** A browser of its own, enrolled on the Host, at a desktop width unless told otherwise. */
  async function connectedPage(options: Parameters<Browser['newContext']>[0] = { viewport: { width: 1440, height: 960 } }) {
    const context = await browser.newContext(options)
    contexts.push(context)
    const page = await context.newPage()
    await enrollBrowser(page, host)
    return page
  }
  beforeAll(async () => {
    await mkdir(OUTPUT, { recursive: true })
    host = await startTestHost({ hostName: '工作电脑' })
    owner = await host.enroll({ listener: 'unix' })
    udp.on('message', message => packets.push(message.length))
    await new Promise<void>(done => udp.bind(0, '127.0.0.1', done))
    await install(owner, pageBundle(udp.address().port))
    browser = await chromium.launch(browserLaunchOptions())
  })
  afterAll(async () => {
    for (const context of contexts) await context.close()
    udp.close()
    await browser?.close()
    await host?.close()
  })

  it('lists sessions, starts one, reads its reply, and fails every escape from the frame', async () => {
    const page = await connectedPage()
    const dialogs: string[] = []
    page.on('dialog', dialog => {
      dialogs.push(dialog.message())
      void dialog.dismiss()
    })
    const popups: string[] = []
    page.context().on('page', popup => popups.push(popup.url()))
    const shell = page.url()
    // 应用 sits at the sidebar's foot; its pages stand where the sidebar stands.
    await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
    const row = page.locator('.sidebar-apps').getByRole('button', { name: TITLE })
    await row.click()
    const head = page.locator('.app-page-head')
    await expect.poll(() => head.locator('h1').textContent()).toBe(TITLE)
    await expect.poll(() => head.locator('.app-page-plugin').textContent()).toBe('插件 · 框检查 1.0.0')
    const iframe = page.locator('iframe.app-frame')
    expect(await iframe.getAttribute('sandbox')).toBe('allow-scripts')
    expect(await iframe.getAttribute('allow')).toContain("fullscreen 'none'")
    const frame = await pageFrame(page)
    // 应用 replaces the desktop rail with its own full-width navigation column, so no rail strip or double hairline leaks
    // into its frame, and the title row names and aligns with that column.
    const appsChrome = await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>('.app-shell.v3-frame')!
      const bar = shell.querySelector<HTMLElement>(':scope > .titlebar')!
      const navPane = shell.querySelector<HTMLElement>('.apps-page .settings-nav-pane')!
      const mark = bar.querySelector<HTMLElement>('.brand-mark')!.getBoundingClientRect()
      const wordmark = bar.querySelector<HTMLElement>('.titlebar-wordmark-text')!
      const hostIcon = shell.querySelector<SVGElement>('.apps-nav-top .sidebar-host svg')!.getBoundingClientRect()
      const hostName = shell.querySelector<HTMLElement>('.apps-nav-top .sidebar-host-name')!.getBoundingClientRect()
      return {
        title: wordmark.textContent,
        shellBgImage: getComputedStyle(shell).backgroundImage,
        titlebarBeforeShadow: getComputedStyle(bar, '::before').boxShadow,
        navPaneShadow: getComputedStyle(navPane).boxShadow,
        markCenterDiff: Math.abs(mark.left + mark.width / 2 - (hostIcon.left + hostIcon.width / 2)),
        textLeftDiff: Math.abs(wordmark.getBoundingClientRect().left - hostName.left),
      }
    })
    expect(appsChrome).toMatchObject({
      title: '应用',
      shellBgImage: 'none',
      titlebarBeforeShadow: 'none',
      navPaneShadow: 'none',
    })
    expect(appsChrome.markCenterDiff).toBeLessThanOrEqual(1)
    expect(appsChrome.textLeftDiff).toBeLessThanOrEqual(1)
    await page.screenshot({ path: `${OUTPUT}/desktop-ready.png` })

    await frame.getByRole('button', { name: '开始会话', exact: true }).click()
    await expect.poll(() => frame.locator('#started').textContent(), { timeout: 15_000 }).not.toBe('')
    const sessionId = (await frame.locator('#started').textContent())!
    await expect.poll(async () => (await host.host.bridge.detail(sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')
    // The list it is fed is the shell's synced snapshot, with only the whitelisted fields.
    await expect.poll(() => frame.locator('#count').textContent()).toBe('1')
    // Session creation and recordOrigin publish separate snapshots. Check the actual source before reading the projection.
    const startedRow = frame.locator('#tasks li')
    await expect.poll(() => startedRow.getAttribute('data-origin')).toBe(PLUGIN + '/main')
    expect(await startedRow.getAttribute('data-session')).toBe(sessionId)
    expect(await startedRow.getAttribute('data-keys')).toMatch(
      /^harnessId,id,originApp,(projectId,)?(projectName,)?(runOutcome,)?running,status,title,updatedAt$/u,
    )
    await frame.getByRole('button', { name: '读回复', exact: true }).click()
    await expect.poll(() => frame.locator('#reply').textContent(), { timeout: 15_000 }).not.toBe('')
    expect(await frame.locator('#reply').textContent()).not.toBe('(none)')

    await frame.getByRole('button', { name: '试探', exact: true }).click()
    await expect.poll(() => frame.locator('#probes').textContent()).not.toBe('')
    const probes = (await frame.locator('#probes').textContent())!.split('\n')
    expect(probes).toEqual([
      'fetch:blocked',
      'cookie:blocked',
      'parent:blocked',
      'open:empty',
      'alert:empty',
      'top:blocked',
      'fullscreen:blocked',
      'storage:blocked',
      // A capability the manifest does not declare never reaches the Host.
      'denied:blocked',
    ])
    expect(dialogs).toEqual([])

    // No WebRTC, media or network information in the frame, and a local STUN/TURN listener hears nothing.
    await frame.getByRole('button', { name: 'WebRTC', exact: true }).click()
    await expect.poll(() => frame.locator('#probes').textContent()).toMatch(/^rtc:/u)
    expect((await frame.locator('#probes').textContent())!.split('\n')).toEqual([
      'rtc:',
      'peer:blocked',
      'media:undefined',
      'connection:undefined',
    ])
    await new Promise(done => setTimeout(done, 1_500))
    expect(packets).toEqual([])

    // Keys the page forges (dispatched, or sent on the runtime's own port) never open 新会话, the palette or find.
    await frame.getByRole('button', { name: '伪造按键', exact: true }).click()
    await expect.poll(() => frame.locator('#failure').textContent()).toBe('forged')
    await new Promise(done => setTimeout(done, 300))
    expect(await page.locator('.app-shell').getAttribute('data-entry')).toBe('apps')
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe('IFRAME')
    expect(await page.locator('dialog[open]').count()).toBe(0)
    expect(popups).toEqual([])
    expect(page.url()).toBe(shell)
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull()

    // Back to Code: the session the page started says where it came from, and the shell kept its place.
    await page.locator('.apps-nav-top').getByRole('radio', { name: 'Code', exact: true }).click()
    const railChrome = await page.evaluate(() => {
      const shell = document.querySelector<HTMLElement>('.app-shell.v3-frame')!
      const bar = shell.querySelector<HTMLElement>(':scope > .titlebar')!
      const before = {
        title: bar.querySelector('.titlebar-wordmark-text')?.textContent,
        shellBgImage: getComputedStyle(shell).backgroundImage,
        titlebarBeforeShadow: getComputedStyle(bar, '::before').boxShadow,
      }
      // On macOS desktop windows the traffic lights are wider than the rail, so the title row never splits behind them.
      shell.dataset.lights = ''
      bar.dataset.lights = ''
      const withLights = getComputedStyle(bar, '::before').boxShadow
      delete shell.dataset.lights
      delete bar.dataset.lights
      return { ...before, withLights }
    })
    expect(railChrome.title).toBe('项目与代码')
    expect(railChrome.shellBgImage).toContain('linear-gradient')
    expect(railChrome.titlebarBeforeShadow).not.toBe('none')
    expect(railChrome.withLights).toBe('none')
    const started = page.locator(`[data-task-id="${sessionId}"]`)
    // The row keeps one line: where it came from is in its hover and in the words a screen reader reads.
    await expect.poll(() => started.locator('.sr-only').first().textContent()).toContain(`来自 ${TITLE}`)
    await started.click()
    await expect.poll(() => page.locator('.topbar .topbar-handoff').textContent()).toBe(`来自 ${TITLE}`)
  })

  it('keeps the real approval outside the frame, and the frame inert while it shows', async () => {
    const page = await connectedPage()
    await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
    await page.locator('.sidebar-apps').getByRole('button', { name: TITLE }).click()
    const frame = await pageFrame(page)
    expect(await frame.locator('#fake-approval').isVisible()).toBe(true)
    await frame.getByRole('button', { name: '开始需要审批的会话', exact: true }).click()
    const toast = page.locator('.toast').filter({ hasText: '另一个会话需要你' })
    await toast.waitFor({ timeout: 15_000 })
    const iframe = page.locator('iframe.app-frame')
    await expect.poll(() => iframe.getAttribute('inert')).toBe('')
    await page.screenshot({ path: `${OUTPUT}/desktop-approval.png` })
    // The look-alike card inside the frame takes no input while the real one waits; the real one is reached and decided.
    await toast.getByRole('button', { name: '去处理', exact: true }).click()
    const allow = page
      .locator('[data-secure]')
      .getByRole('button', { name: /^允许/u })
      .first()
    await allow.waitFor({ timeout: 15_000 })
    // Back on the page with the approval's card mounted under it: Esc and Cmd/Ctrl keys pressed in the frame reach the
    // shell's shortcuts only, never the approval (whose own Esc refuses).
    await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
    await page.locator('.sidebar-apps').first().getByRole('button', { name: TITLE }).click()
    const again = await pageFrame(page)
    await again.locator('#count').click()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter')
    await new Promise(done => setTimeout(done, 500))
    expect(host.host.bridge.approvals()).toHaveLength(1)
    // The page cannot send the person to a session that waits for them; they go back from the list, and the card arms
    // again from the start there, so a click meant for the page cannot land on 允许.
    await again.getByRole('button', { name: '打开会话', exact: true }).click()
    await expect.poll(() => again.locator('#failure').textContent()).toBe('forbidden')
    expect(await page.locator('.app-shell').getAttribute('data-entry')).toBe('apps')
    await page.evaluate(() => {
      const record = { shown: 0, armed: 0 }
      Reflect.set(globalThis, 'arming', record)
      const tick = () => {
        const card = document.querySelector('.approval-panel')
        if (!record.shown && document.querySelector('.app-shell')?.getAttribute('data-entry') === 'sessions')
          record.shown = performance.now()
        if (record.shown && card && !card.hasAttribute('data-arming')) record.armed = performance.now()
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })
    await page.locator('.apps-nav-top').getByRole('radio', { name: 'Code', exact: true }).click()
    await expect.poll(() => page.evaluate(() => (Reflect.get(globalThis, 'arming') as { armed: number }).armed)).toBeGreaterThan(0)
    const arming = (await page.evaluate(() => Reflect.get(globalThis, 'arming'))) as { shown: number; armed: number }
    expect(arming.armed - arming.shown).toBeGreaterThanOrEqual(250)
    await allow.waitFor()
    await allow.click()
    await expect.poll(() => host.host.bridge.approvals().length, { timeout: 15_000 }).toBe(0)
  })

  it('fits four phone tabs in both languages at 320', async () => {
    const context = await browser.newContext({
      viewport: { width: 320, height: 740 },
      hasTouch: true,
      isMobile: true,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
      colorScheme: 'light',
    })
    contexts.push(context)
    const page = await context.newPage()
    await enrollBrowser(page, host, { followSystemLanguage: true })
    const tabs = page.locator('.phone-tabs')
    await tabs.getByRole('button', { name: 'Agent 与聊天室', exact: true }).waitFor()
    const captureTabs = async (language: string) => {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await checkPhoneTabs(page, 4)
        await page.screenshot({ path: `${OUTPUT}/phone-tabs-${language}-320-${colorScheme}.png`, animations: 'disabled' })
      }
    }
    await captureTabs('zh')
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['en-US', 'zh-CN'] })
      window.dispatchEvent(new Event('languagechange'))
    })
    await tabs.getByRole('button', { name: 'Agents & chats', exact: true }).waitFor()
    await captureTabs('en')
  })

  it('opens from the phone tab bar at 390', async () => {
    const page = await connectedPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    await checkPhoneTabs(page, 4)
    await page.locator('.phone-tabs').getByRole('button', { name: '应用', exact: true }).click()
    await page
      .locator('.apps-list')
      .getByRole('button', { name: new RegExp(TITLE, 'u') })
      .click()
    const frame = await pageFrame(page)
    await expect.poll(() => frame.locator('#state').textContent()).toBe('online')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.screenshot({ path: `${OUTPUT}/phone-ready.png` })
  })

  it("runs the page's migrate once when its data is older, then opens the page on the new data", async () => {
    const migrating = (version: number, content: string): PluginPackageBundle => ({
      manifest: {
        formatVersion: 2,
        id: 'migrator',
        name: '迁移检查',
        version: `${version}.0.0`,
        description: '',
        requires: { appSdk: '^1' },
        apps: [{ id: 'main', title: '迁移', entry: 'page.js', dataVersion: version, capabilities: { storage: ['plugin'] } }],
      } as PluginPackageBundle['manifest'],
      files: [{ path: 'page.js', content }],
    })
    // Takes the SDK by its name from before @latch-code, as bundles built then do; the frame still provides it.
    const later = String.raw`
const { createElement: h, useEffect, useState } = globalThis.__latchModules.react
const { defineApp } = globalThis.__latchModules['@latch/app-sdk']
function Page({ latch }) {
  const [value, setValue] = useState('')
  useEffect(() => { latch.storage.get('plugin', 'note').then(doc => setValue(JSON.stringify(doc && doc.value))) }, [])
  return h('p', { id: 'count' }, value)
}
export default defineApp({ page: Page, migrate: (from, docs) => docs.map(doc => ({ ...doc, value: { from, text: doc.value } })) })
`
    const first = (
      await owner.json<{ package: PluginPackageDetail }>('plugin-packages', {
        body: { requestId: randomUUID(), bundle: migrating(1, PAGE) },
      })
    ).package
    const applied = (
      (await (
        await owner.confirmed('plugin-packages/migrator/apply', { body: { requestId: randomUUID(), revision: first.revision } })
      ).json()) as {
        package: PluginPackageDetail
      }
    ).package
    const via = { app: 'migrator/main', revision: applied.appliedRevision! }
    expect(
      (
        await owner.request('apps/migrator/data/plugin/note', {
          method: 'PUT',
          body: { via, requestId: randomUUID(), ifVersion: 0, value: '旧' },
        })
      ).status,
    ).toBe(200)
    const second = (
      await owner.json<{ package: PluginPackageDetail }>('plugin-packages/migrator', {
        method: 'PUT',
        body: { requestId: randomUUID(), baseRevision: applied.revision, bundle: migrating(2, later) },
      })
    ).package
    expect(
      (await owner.confirmed('plugin-packages/migrator/apply', { body: { requestId: randomUUID(), revision: second.revision } })).status,
    ).toBe(200)
    expect((await owner.json<AppSnapshot>('snapshot')).apps?.find(item => item.pluginId === 'migrator')?.status).toBe('needs-migration')
    const page = await connectedPage()
    await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
    await page.locator('.sidebar-apps').first().getByRole('button', { name: '迁移' }).click()
    const frame = await pageFrame(page)
    await expect.poll(() => frame.locator('#count').textContent(), { timeout: 20_000 }).toBe(JSON.stringify({ from: 1, text: '旧' }))
    expect((await owner.json<AppSnapshot>('snapshot')).apps?.find(item => item.pluginId === 'migrator')?.status).toBe('ready')
    expect((await owner.request('plugin-packages/migrator/enabled', { body: { requestId: randomUUID(), enabled: false } })).status).toBe(
      200,
    )
  })

  it('shows a plugin’s settings page in 设置 › 插件, not under 应用, and calls the plugin’s own Host method', async () => {
    const settingsPage = String.raw`
const { createElement: h, useEffect, useState } = globalThis.__latchModules.react
const { defineApp } = globalThis.__latchModules['@latch-code/app-sdk']
function Page({ latch, ui }) {
  const [fields, setFields] = useState('')
  const [result, setResult] = useState('')
  useEffect(() => { latch.plugin.settings.get().then(view => setFields(view.fields.map(field => field.key).join(',')), error => setFields(error.code)) }, [])
  const ping = () => latch.plugin.call('ping', '你好').then(value => setResult(value.text), error => setResult(error.code + ':' + error.message))
  const refused = () => latch.plugin.call('other').then(() => setResult('reached'), error => setResult(error.code))
  const edit = () => latch.plugin.settings.edit('mode').then(value => setResult('saved:' + value.saved), error => setResult(error.code))
  const info = latch.host.info()
  return h('div', null,
    h(ui.Group, { title: '网关' },
      h(ui.Row, { title: '选项', description: info.local ? 'local' : 'remote' }, h('span', { id: 'count' }, fields)),
      h(ui.Row, { title: '方法', description: h('span', { id: 'result' }, result) }, h(ui.Button, { variant: 'primary', onClick: ping }, '调用方法')),
    ),
    h(ui.Group, { title: '模式' },
      h(ui.Row, { title: '当前模式' }, h(ui.Button, { onClick: edit }, '编辑模式')),
      h(ui.Row, { title: '未声明' }, h(ui.Button, { onClick: refused }, '未声明的方法')),
    ),
  )
}
export default defineApp({ page: Page })
`
    const hostModule = `export default {
  activate(context) {
    context.registerMethod({ name: 'ping', access: 'view', local: false, run: input => ({ text: 'pong:' + input + ':' + context.settings.get('mode') }) })
  },
}
`
    const bundle = {
      manifest: {
        formatVersion: 2,
        id: 'gateway-panel',
        name: '网关面板',
        version: '1.0.0',
        description: '本机网关的选项。',
        requires: { appSdk: '^1' },
        host: ['lib/host.mjs'],
        settings: [{ key: 'mode', title: '模式', type: 'text', default: 'fast' }],
        apps: [
          {
            id: 'options',
            title: '网关选项',
            entry: 'page.js',
            dataVersion: 1,
            placement: 'settings',
            capabilities: { 'plugin.methods': ['ping'], 'plugin.settings': 'write' },
          },
        ],
      },
      files: [
        { path: 'lib/host.mjs', content: hostModule },
        { path: 'page.js', content: settingsPage },
      ],
    } as unknown as PluginPackageBundle
    const draft = (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle } }))
      .package
    expect(
      (await owner.confirmed('plugin-packages/gateway-panel/apply', { body: { requestId: randomUUID(), revision: draft.revision } }))
        .status,
    ).toBe(200)
    let mode = 'fast'
    for (const viewport of [
      { width: 1440, height: 960 },
      { width: 390, height: 844 },
    ]) {
      // Reading the plugin's options is 管理此 Host, as in the person's own settings.
      const context = await browser.newContext({ viewport })
      contexts.push(context)
      const page = await context.newPage()
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      const phone = viewport.width < 600
      if (!phone) {
        // 应用 lists the plugin's other page, never its settings page.
        await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
        await page.locator('.sidebar-apps').getByRole('button', { name: TITLE }).waitFor()
        expect(await page.locator('.sidebar-apps').getByRole('button', { name: '网关选项' }).count()).toBe(0)
      }
      const settings = await openSettings(page)
      await openSection(settings, '插件')
      await settings.locator('.plugin-nav-row').filter({ hasText: '网关面板' }).click()
      const surface = settings.locator('.plugin-settings-page')
      await surface.waitFor()
      const handle = await surface.locator('iframe.app-frame').elementHandle()
      const frame = (await handle!.contentFrame())!
      await expect.poll(() => frame.locator('#count').textContent(), { timeout: 30_000 }).toBe('mode')
      await expect.poll(() => surface.getAttribute('data-phase')).toBe('ready')
      expect(await surface.getAttribute('data-covered')).toBeNull()
      // On a phone the page can be drawn while its level still slides in; a click into the frame waits for it to settle.
      await expect
        .poll(() =>
          surface.evaluate(element => {
            const level = element.closest('.settings-level')
            return !level || getComputedStyle(level).transform === 'none'
          }),
        )
        .toBe(true)
      // A browser on the loopback is another device: the page knows it from the start.
      await frame.getByText('remote', { exact: true }).waitFor()
      // The frame is as tall as the short page, not the fixed 420 (360 on a phone) with empty space under it.
      await expect.poll(() => surface.getAttribute('data-sized')).toBe('')
      const content = await frame.locator('#app').evaluate(element => Math.ceil(element.getBoundingClientRect().height))
      const framed = (await surface.locator('iframe.app-frame').boundingBox())!.height
      expect(Math.abs(framed - Math.max(120, content))).toBeLessThanOrEqual(1)
      expect(framed).toBeLessThan(phone ? 360 : 420)
      expect(await frame.evaluate(() => document.scrollingElement!.scrollHeight <= innerHeight + 1)).toBe(true)
      // Two groups in a row keep the shell's own space between them.
      const [first, second] = await frame.locator('.ui-group').evaluateAll(groups => groups.map(group => group.getBoundingClientRect()))
      expect(second!.top - first!.bottom).toBe(phone ? 20 : 24)
      await frame.getByRole('button', { name: '调用方法' }).click()
      await expect.poll(() => frame.locator('#result').textContent()).toBe(`pong:你好:${mode}`)
      await frame.getByRole('button', { name: '未声明的方法' }).click()
      await expect.poll(() => frame.locator('#result').textContent()).toBe('capability-denied')
      // The generic options stay below the page, folded.
      await settings.getByRole('button', { name: '原始选项（高级）', exact: true }).click()
      await settings.getByText('模式', { exact: true }).first().waitFor()
      const box = await surface.boundingBox()
      expect(box!.width).toBeLessThanOrEqual(viewport.width)
      await page.screenshot({ path: `${OUTPUT}/settings-page-${viewport.width}.png`, animations: 'disabled' })
      if (!phone) {
        await page.emulateMedia({ colorScheme: 'dark' })
        await expect.poll(() => frame.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
        await page.screenshot({ path: `${OUTPUT}/settings-page-${viewport.width}-dark.png`, animations: 'disabled' })
        await page.emulateMedia({ colorScheme: 'light' })
      }
      if (phone) continue
      // Latch's own editor for that one option, drawn by the shell over the page; the frame takes no input meanwhile.
      await frame.getByRole('button', { name: '编辑模式' }).click()
      const editor = page.getByRole('dialog', { name: '网关面板', exact: true })
      await editor.waitFor()
      await expect.poll(() => surface.locator('iframe.app-frame').getAttribute('inert')).not.toBeNull()
      // The option is ready to type in: no extra step.
      await expect.poll(() => editor.getByRole('textbox', { name: '模式' }).evaluate(input => input === document.activeElement)).toBe(true)
      await page.screenshot({ path: `${OUTPUT}/settings-page-editor.png`, animations: 'disabled' })
      await editor.getByRole('textbox', { name: '模式' }).fill('slow')
      await editor.getByRole('button', { name: '保存', exact: true }).click()
      await editor.waitFor({ state: 'detached' })
      await expect.poll(() => frame.locator('#result').textContent()).toBe('saved:true')
      mode = 'slow'
      await expect.poll(() => surface.locator('iframe.app-frame').getAttribute('inert')).toBeNull()
      await frame.getByRole('button', { name: '调用方法' }).click()
      await expect.poll(() => frame.locator('#result').textContent()).toBe('pong:你好:slow')
    }
  })

  it('says 「需要 Key」 for a plugin’s own model service without its key, and lists none of its models', async () => {
    // A model service on this computer: healthy, and every listing refused without the key.
    const service = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/health') return res.end('{"ok":true}')
      res.statusCode = 401
      res.end('{"error":{"message":"no key"}}')
    })
    await new Promise<void>(done => service.listen(0, '127.0.0.1', done))
    try {
      const port = (service.address() as { port: number }).port
      const bundle = {
        manifest: {
          formatVersion: 1,
          id: 'desk-runner',
          name: '桌面运行器',
          version: '1.0.0',
          description: '这台电脑上的模型服务。',
          settings: [
            { key: 'port', title: '端口', type: 'number', default: port },
            { key: 'token', title: 'Key', type: 'secret' },
          ],
          modelServices: [
            {
              id: 'chat',
              name: '桌面模型',
              kind: 'openai-compatible',
              port: { setting: 'port' },
              path: '/v1',
              health: { path: '/health' },
              key: { setting: 'token' },
            },
          ],
        },
        files: [],
      } as unknown as PluginPackageBundle
      const draft = (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle } }))
        .package
      expect(
        (await owner.confirmed('plugin-packages/desk-runner/apply', { body: { requestId: randomUUID(), revision: draft.revision } }))
          .status,
      ).toBe(200)
      const provider = (await owner.json<{ providers: ProviderSettings[] }>('providers')).providers.find(
        item => item.offer?.pluginId === 'desk-runner',
      )!
      expect(provider.unusable).toEqual({ reason: 'key-missing' })
      // 设置 › 模型服务 is 管理此 Host.
      const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
      contexts.push(context)
      const page = await context.newPage()
      const listings: string[] = []
      page.on('request', request => {
        if (request.url().includes(`/providers/${provider.id}/models`)) listings.push(request.url())
      })
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      const settings = await openSettings(page)
      await openSection(settings, '模型服务')
      const row = settings.locator('.provider-row').filter({ hasText: '桌面模型' })
      const status = row.locator('.service-status')
      await expect.poll(() => status.textContent(), { timeout: 15_000 }).toBe('需要 Key')
      expect(await status.getAttribute('data-tone')).toBe('warn')
      await row.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${OUTPUT}/models-owned-key-missing-1440.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.screenshot({ path: `${OUTPUT}/models-owned-key-missing-1440-dark.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'light' })
      // Its own page asks for no listing either while it is held.
      await row.click()
      const fetch = settings.getByRole('button', { name: '获取模型', exact: true })
      await fetch.waitFor()
      expect(await fetch.isDisabled()).toBe(true)
      expect(listings).toEqual([])
      // The plugin's detail names what it includes in words, never its internal kinds.
      await openSection(settings, '插件')
      await settings.locator('.plugin-nav-row').filter({ hasText: '桌面运行器' }).click()
      const includes = settings.locator('.settings-row').filter({ hasText: '包含' })
      await expect.poll(() => includes.textContent()).toContain('模型服务 1')
      expect(await includes.textContent()).not.toContain('model-service')
      await includes.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${OUTPUT}/plugin-detail-includes-1440.png`, animations: 'disabled' })
    } finally {
      await new Promise(done => service.close(done))
    }
  })

  it('mounts placement=panel pages inside the session right-hand sidebar instead of 应用', async () => {
    const PANEL_PLUGIN = 'sidebar-panel-check'
    const PANEL_TITLE = '侧栏仪表盘'
    const PANEL_CODE = String.raw`
const { createElement: h, useState } = globalThis.__latchModules.react
const { defineApp } = globalThis.__latchModules['@latch-code/app-sdk']
function PanelPage({ ui }) {
  const [clicks, setClicks] = useState(0)
  return h('div', { id: 'panel-root', style: { display: 'grid', gap: '12px' } },
    h('header', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
      h('strong', { id: 'panel-heading' }, '侧栏仪表盘'),
      h(ui.Badge, null, '已就绪'),
    ),
    h('p', { id: 'panel-clicks' }, '点击次数：' + clicks),
    h(ui.Button, { variant: 'primary', onClick: () => setClicks(n => n + 1) }, '刷新指标'),
  )
}
export default defineApp({ page: PanelPage })
`
    const panelBundle: PluginPackageBundle = {
      manifest: {
        formatVersion: 2,
        id: PANEL_PLUGIN,
        name: '侧栏扩展',
        version: '1.0.0',
        description: '验证 placement=panel 直接在会话右侧栏渲染隔离页面。',
        requires: { appSdk: '^1' },
        apps: [
          {
            id: 'dashboard',
            title: PANEL_TITLE,
            icon: 'gauge',
            entry: 'panel.js',
            placement: 'panel',
            dataVersion: 1,
            capabilities: {},
          },
        ],
      } as PluginPackageBundle['manifest'],
      files: [{ path: 'panel.js', content: PANEL_CODE }],
    }
    const draft = (
      await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle: panelBundle } })
    ).package
    const applied = await owner.confirmed(`plugin-packages/${PANEL_PLUGIN}/apply`, {
      body: { requestId: randomUUID(), revision: draft.revision },
    })
    expect(applied.status).toBe(200)

    try {
      const started = await host.host.bridge.createTask({ prompt: '查看侧栏面板', requestId: randomUUID(), mode: 'agent' })
      await expect.poll(async () => (await host.host.bridge.detail(started.sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')

      const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
      contexts.push(context)
      const page = await context.newPage()
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      // The panel page must NOT appear under 「应用」.
      await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
      await expect.poll(() => page.locator('.sidebar-apps').getByRole('button', { name: TITLE }).count()).toBe(1)
      expect(await page.locator('.sidebar-apps').getByRole('button', { name: PANEL_TITLE }).count()).toBe(0)

      // Return to Code, open the session, and open the plugin page inside the right-hand sidebar.
      await page.locator('.apps-nav-top').getByRole('radio', { name: 'Code', exact: true }).click()
      const sessionRow = page.locator(`[data-task-id="${started.sessionId}"]`)
      await sessionRow.waitFor({ timeout: 15_000 })
      await sessionRow.click()
      const toggle = page.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true })
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
      const add = page.getByRole('button', { name: '打开面板', exact: true }).filter({ visible: true })
      await add.waitFor({ timeout: 15_000 })
      await add.click()
      const menu = page.getByRole('menu', { name: '打开面板', exact: true })
      await menu.getByRole('menuitem', { name: PANEL_TITLE }).click()

      const tabs = page.getByRole('tablist', { name: '会话面板', exact: true })
      await expect.poll(() => tabs.getByRole('tab', { name: PANEL_TITLE }).getAttribute('aria-selected')).toBe('true')
      const panelBox = page.locator('.session-panel-app:not([hidden])')
      const iframe = panelBox.locator('iframe.app-frame')
      await iframe.waitFor({ timeout: 15_000 })
      expect(await iframe.getAttribute('sandbox')).toBe('allow-scripts')
      let panelFrame: Frame | null = null
      await expect
        .poll(
          async () => {
            const handle = await iframe.elementHandle({ timeout: 1_000 }).catch(() => null)
            panelFrame = (await handle?.contentFrame()) ?? null
            return panelFrame
              ? await panelFrame
                  .locator('#panel-heading')
                  .textContent()
                  .catch(() => null)
              : null
          },
          { timeout: 20_000 },
        )
        .toBe(PANEL_TITLE)

      // The page is drawn while the sidebar still slides in with it, and a click needs the frame to stand still.
      await settleShell(page)
      await panelFrame!.getByRole('button', { name: '刷新指标', exact: true }).click()
      await expect.poll(() => panelFrame!.locator('#panel-clicks').textContent()).toBe('点击次数：1')
      await page.screenshot({ path: `${OUTPUT}/panel-page-1440-light.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'dark' })
      await expect.poll(() => panelFrame!.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
      await page.screenshot({ path: `${OUTPUT}/panel-page-1440-dark.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'light' })

      // Verify plugin detail lists it under maintenance as 「页面 · 会话侧栏」 without a standalone open button.
      const settings = await openSettings(page)
      await openSection(settings, '插件')
      await settings.locator('.plugin-nav-row').filter({ hasText: '侧栏扩展' }).click()
      await expect.poll(() => settings.textContent()).toContain('页面 · 会话侧栏')

      // Phone width (390px): opens as full-bleed info panel cleanly without overflow.
      const phone = await connectedPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
      const phoneRow = phone.locator(`[data-task-id="${started.sessionId}"]`)
      await phoneRow.waitFor({ timeout: 15_000 })
      await phoneRow.click()
      await phone.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true }).click()
      const phoneAdd = phone.getByRole('button', { name: '打开面板', exact: true }).filter({ visible: true })
      await phoneAdd.waitFor({ timeout: 15_000 })
      await phoneAdd.click()
      await phone.getByRole('menu', { name: '打开面板', exact: true }).getByRole('menuitem', { name: PANEL_TITLE }).click()
      const phoneIframe = phone.locator('.session-panel-app:not([hidden]) iframe.app-frame')
      await phoneIframe.waitFor({ timeout: 15_000 })
      await expect
        .poll(async () => {
          const handle = await phoneIframe.elementHandle({ timeout: 1_000 }).catch(() => null)
          const f = (await handle?.contentFrame()) ?? null
          return f
            ? await f
                .locator('#panel-heading')
                .textContent()
                .catch(() => null)
            : null
        })
        .toBe(PANEL_TITLE)
      await phone.screenshot({ path: `${OUTPUT}/panel-page-390-light.png`, animations: 'disabled' })
    } finally {
      await owner.request(`plugin-packages/${PANEL_PLUGIN}/enabled`, { body: { requestId: randomUUID(), enabled: false } })
    }
  })

  it('takes the page away everywhere when the plugin is disabled', async () => {
    const page = await connectedPage()
    await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
    await page.locator('.sidebar-apps').getByRole('button', { name: TITLE }).click()
    await pageFrame(page)
    const response = await owner.request(`plugin-packages/${PLUGIN}/enabled`, { body: { requestId: randomUUID(), enabled: false } })
    expect(response.status).toBe(200)
    await expect.poll(async () => (await owner.json<AppSnapshot>('snapshot')).apps?.[0]?.status).toBe('disabled')
    // The entry, the frame, its port and its subscriptions go at once; the shell is back on Code.
    await expect.poll(() => page.locator('.sidebar-apps').count(), { timeout: 15_000 }).toBe(0)
    expect(
      await page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).count(),
    ).toBe(0)
    expect(await page.locator('iframe.app-frame').count()).toBe(0)
    expect(await page.locator('.app-shell').getAttribute('data-entry')).toBe('sessions')
  })
})
