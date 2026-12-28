import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSection, openSettings } from './helpers/layout.ts'

interface Fixture {
  shown: Array<{ title: string; body: string }>
  opened: string[]
  picked: number
}

/*
 * The bootstrap swaps three things of Electron before main loads: Notification (nothing reaches macOS), shell.openExternal
 * (System Settings never opens) and the open panel (it answers "canceled"); ipcMain only counts the folder-panel asks.
 * Main, its gesture checks and the real preload are unchanged.
 */
async function bootstrap(directory: string): Promise<string> {
  const path = join(directory, 'onboarding-main.cjs')
  await writeFile(
    path,
    `
'use strict'
const Module = require('node:module'), { EventEmitter } = require('node:events')
const originalLoad = Module._load, electron = require('electron')
const fixture = globalThis.onboardingFixture = { shown: [], opened: [], picked: 0 }
class FixtureNotification extends EventEmitter {
  constructor(options) { super(); this.options = { title: options.title, body: options.body } }
  static isSupported() { return true }
  show() { fixture.shown.push(this.options) }
  close() {}
}
const shell = Object.create(electron.shell)
Object.defineProperty(shell, 'openExternal', { value: async url => { fixture.opened.push(url) } })
const dialog = Object.create(electron.dialog)
Object.defineProperty(dialog, 'showOpenDialog', { value: async () => ({ canceled: true, filePaths: [] }) })
// Counts the page's asks for the folder panel; main may still decline to open it over an unfocused window.
const ipcMain = new Proxy(electron.ipcMain, {
  get(target, key) {
    if (key === 'handle')
      return (channel, handler) =>
        target.handle(channel, channel === 'latch:folders:pick' ? (...args) => { fixture.picked++; return handler(...args) } : handler)
    const value = Reflect.get(target, key)
    return typeof value === 'function' ? value.bind(target) : value
  },
})
const facade = Object.create(electron)
Object.defineProperty(facade, 'Notification', { value: FixtureNotification })
Object.defineProperty(facade, 'shell', { value: shell })
Object.defineProperty(facade, 'dialog', { value: dialog })
Object.defineProperty(facade, 'ipcMain', { value: ipcMain })
Module._load = function(request, parent, main) {
  return request === 'electron' ? facade : Reflect.apply(originalLoad, this, [request, parent, main])
}
try { require(${JSON.stringify(resolve('apps/desktop/src/main.cjs'))}) }
finally { Module._load = originalLoad }
`,
    { mode: 0o600 },
  )
  return path
}

async function launch(host: TestHost, directory: string): Promise<ElectronApplication> {
  await writeHostState(host.dataDir, {
    version: 2,
    pid: process.pid,
    hostId: host.host.hostId,
    instanceId: host.host.instanceId,
    socketPath: host.host.socketPath,
    loopbackOrigin: host.host.loopbackOrigin,
    tlsOrigin: null,
    startedAt: new Date().toISOString(),
    dataDir: host.dataDir,
  })
  return _electron.launch({
    args: [
      await bootstrap(directory),
      '--latch-host-state=' + join(host.dataDir, 'host.json'),
      '--latch-user-data=' + join(directory, 'electron'),
      '--use-mock-keychain',
    ],
    cwd: process.cwd(),
    env: Object.fromEntries(
      Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    timeout: 30_000,
  })
}

const fixture = (application: ElectronApplication) => application.evaluate(() => Reflect.get(globalThis, 'onboardingFixture') as Fixture)

const SHOTS = 'test-results/desktop-onboarding'
async function shoot(application: ElectronApplication, page: Page, name: string) {
  await mkdir(SHOTS, { recursive: true })
  for (const [width, label] of [
    [1280, 'desktop'],
    [390, 'phone'],
  ] as const) {
    await application.evaluate(({ BrowserWindow }, width) => {
      const window = BrowserWindow.getAllWindows()[0]!
      window.setMinimumSize(320, 400)
      window.setContentSize(width, 820)
    }, width)
    await page.waitForFunction(width => innerWidth === width, width)
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
      await page.screenshot({ path: `${SHOTS}/${name}-${label}-${scheme}.png`, animations: 'disabled' })
    }
  }
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 820))
  await page.waitForFunction(() => innerWidth === 1280)
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
}

describe.skipIf(latchEnv(process.env, 'ELECTRON_E2E') !== '1' || process.platform !== 'darwin')('desktop first-run flow', () => {
  it('shows once on a Host with no session, applies each choice where it is made and records the end in main', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-onboarding-'))
    const host = await startTestHost({
      detectPreset: preset => (preset.id === 'codex' ? { found: true, path: '/opt/fixture/bin/codex-acp' } : { found: false }),
    })
    let application: ElectronApplication | undefined
    try {
      application = await launch(host, directory)
      const page = await application.firstWindow()
      page.setDefaultTimeout(20_000)
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      const flow = page.getByRole('dialog', { name: '开始使用 Latch', exact: true })
      await flow.waitFor()
      await flow.getByText('1 / 5', { exact: true }).waitFor()

      // Step 1: the found preset is a choice for the draft; the rest show how to install them.
      await flow.getByRole('heading', { name: '默认用哪个 Harness？' }).waitFor()
      const codex = flow.getByRole('radio', { name: /Codex/ })
      await codex.click()
      expect(await codex.getAttribute('aria-checked')).toBe('true')
      // With one ready, the install list stays folded until asked for.
      const install = flow.getByRole('button', { name: /^还没装/ })
      expect(await install.getAttribute('aria-expanded')).toBe('false')
      await shoot(application, page, '1-harness')
      await install.click()
      expect(await install.getAttribute('aria-expanded')).toBe('true')
      await flow
        .getByRole('link', { name: /官方说明$/ })
        .first()
        .waitFor()
      await shoot(application, page, '1-harness-install')
      // Esc does not close it; ⌘↵ is the primary action.
      await page.keyboard.press('Escape')
      await flow.waitFor()
      await page.keyboard.down('Meta')
      await page.keyboard.press('Enter')
      await page.keyboard.up('Meta')
      await flow.getByText('2 / 5', { exact: true }).waitFor()

      // Step 2: the theme applies at once.
      await flow.getByRole('heading', { name: '选一个外观' }).waitFor()
      await flow.getByRole('radio', { name: '深色' }).click()
      await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
      await flow.getByRole('radio', { name: '跟随系统' }).click()
      await shoot(application, page, '2-appearance')
      await flow.getByRole('button', { name: /^继续/ }).click()

      // Step 3: unasked shows as it will act; the test notification has main's own words and says only that it was sent.
      await flow.getByRole('heading', { name: '需要你时提醒你' }).waitFor()
      for (const name of ['需要我决策时通知', '会话完成时通知', '会话异常或失败时通知'])
        expect(await flow.getByRole('switch', { name }).getAttribute('aria-checked')).toBe('true')
      // Without a real press a moment before, main refuses.
      await page.waitForTimeout(1_100)
      expect(await page.evaluate(() => window.latchShell!.notifications!.test!())).toBe(false)
      await flow.getByRole('button', { name: '发送测试通知' }).click()
      await flow.getByText('已发送', { exact: true }).waitFor()
      expect((await fixture(application)).shown).toEqual([{ title: 'Latch', body: '这是一条测试通知。' }])
      await flow.getByRole('button', { name: '打开系统设置' }).click()
      await expect
        .poll(async () => (await fixture(application!)).opened)
        .toEqual(['x-apple.systempreferences:com.apple.Notifications-Settings.extension'])
      await shoot(application, page, '3-notifications')
      // A switch saves at once, as in 设置 › 通用, and the switches shown are what is saved.
      await flow.getByRole('switch', { name: '系统通知中显示会话标题与消息预览' }).click()
      await expect
        .poll(() => page.evaluate(() => window.latchShell!.notifications!.get()))
        .toMatchObject({ consent: 'accepted', completion: true, failure: true, approval: true, title: true })
      await flow.getByRole('button', { name: /^继续/ }).click()
      await flow.getByText('4 / 5', { exact: true }).waitFor()
      expect(await page.evaluate(() => window.latchShell!.notifications!.get())).toMatchObject({
        consent: 'accepted',
        completion: true,
        failure: true,
        approval: true,
        title: true,
      })

      // Step 4: one button to the pairing sheet.
      await flow.getByRole('heading', { name: '在手机上接着用' }).waitFor()
      await flow.getByRole('button', { name: '连接手机' }).waitFor()
      await shoot(application, page, '4-phone')
      await flow.getByRole('button', { name: /^继续/ }).click()

      // Step 5, only while there is no Agent: the empty state's starters. The primary creates one; the first project
      // beside it opens the folder panel after the record is written.
      await flow.getByText('5 / 5', { exact: true }).waitFor()
      await flow.getByRole('heading', { name: '第一位 Agent' }).waitFor()
      expect(await flow.locator('[data-onboard-template]').count()).toBe(5)
      await flow.getByRole('button', { name: '从空白开始', exact: true }).waitFor()
      await flow.getByRole('button', { name: '稍后', exact: true }).waitFor()
      await flow.getByRole('button', { name: /^创建第一位 Agent/ }).waitFor()
      await shoot(application, page, '5-agent')
      await flow.getByRole('button', { name: /^选择第一个项目/ }).click()
      await flow.waitFor({ state: 'detached' })
      await expect.poll(async () => (await fixture(application!)).picked).toBe(1)
      expect(JSON.parse(await readFile(join(directory, 'electron', 'onboarding.json'), 'utf8'))).toEqual({ version: 1, done: true })

      await page.reload()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      await page.waitForTimeout(500)
      expect(await flow.count()).toBe(0)

      // 设置 › 通用 opens it again; 稍后设置 closes it and leaves the notification choice as it was.
      await openSection(await openSettings(page), '通用')
      await page.getByRole('button', { name: '重新查看引导', exact: true }).click()
      await flow.getByText('1 / 5', { exact: true }).waitFor()
      expect(await page.locator('.settings-overlay').count()).toBe(0)
      await flow.getByRole('button', { name: '稍后设置', exact: true }).click()
      await flow.waitFor({ state: 'detached' })

      // A starter on the last step closes the flow and opens the ordinary creation page, filled in; nothing is created.
      await openSection(await openSettings(page), '通用')
      await page.getByRole('button', { name: '重新查看引导', exact: true }).click()
      await flow.getByRole('button', { name: '第 5 步 · 第一位 Agent', exact: true }).click()
      await flow.locator('[data-onboard-template="standup"]').click()
      await flow.waitFor({ state: 'detached' })
      await page.getByRole('form', { name: '新建 Agent' }).waitFor()
      expect((await fixture(application)).picked).toBe(1)
    } finally {
      await application?.close()
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('writes the record without showing on a Host that already has a session', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-onboarding-'))
    const host = await startTestHost()
    let application: ElectronApplication | undefined
    try {
      await host.host.bridge.createTask({
        prompt: '已有的会话',
        requestId: randomUUID(),
        mode: 'chat',
        model: { providerId: 'demo', model: 'demo' },
      })
      application = await launch(host, directory)
      const page = await application.firstWindow()
      page.setDefaultTimeout(20_000)
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      await vi.waitFor(
        async () =>
          expect(JSON.parse(await readFile(join(directory, 'electron', 'onboarding.json'), 'utf8'))).toEqual({ version: 1, done: true }),
        { timeout: 15_000 },
      )
      expect(await page.getByRole('dialog', { name: '开始使用 Latch', exact: true }).count()).toBe(0)
    } finally {
      await application?.close()
      await host.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
})
