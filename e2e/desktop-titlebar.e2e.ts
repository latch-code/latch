import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, TaskDetail } from '@latch-code/protocol'
import { writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openPanelTab, openSession, settleShell } from './helpers/layout.ts'
import { switchView } from './helpers/workbench.ts'

const OUT = 'test-results/desktop-titlebar'
const run = promisify(execFile)

async function launchDesktop(host: TestHost, root: string) {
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
      resolve('apps/desktop/src/main.cjs'),
      `--latch-host-state=${join(host.dataDir, 'host.json')}`,
      `--latch-user-data=${join(root, 'electron')}`,
      '--latch-onboarding=done',
      '--use-mock-keychain',
    ],
    cwd: process.cwd(),
    env: Object.fromEntries(
      Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    timeout: 30_000,
  })
}

interface Lights {
  /** Window points per captured pixel row and column. */
  scale: number
  centreY: number
  left: number
  right: number
}

/**
 * The traffic lights as macOS really drew them: the window is photographed by its window ID (no other window, no
 * shadow), and the lights are what stands out from the row's ground before the page's first thing. Null where this
 * process may not record the screen.
 */
/**
 * A window just shown can be photographed before the window server has drawn its lights (seen once under load), so a
 * photograph without them is taken again a few times; one that never shows them still reports null.
 */
async function nativeLights(app: ElectronApplication, file: string, corner: string, until: number): Promise<Lights | null> {
  for (let attempt = 0; ; attempt++) {
    const lights = await photographLights(app, file, corner, until)
    if (lights || attempt === 3) return lights
    await new Promise(done => setTimeout(done, 500))
  }
}

async function photographLights(app: ElectronApplication, file: string, corner: string, until: number): Promise<Lights | null> {
  const source = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]!
    window.show()
    window.focus()
    return window.getMediaSourceId()
  })
  const id = /^window:(\d+):/u.exec(source)?.[1]
  if (!id) return null
  await new Promise(done => setTimeout(done, 400))
  try {
    await run('/usr/sbin/screencapture', ['-x', '-o', `-l${id}`, file])
  } catch {
    return null
  }
  const found = await app.evaluate(
    ({ BrowserWindow, nativeImage, screen }, paths) => {
      const window = BrowserWindow.getAllWindows()[0]!
      const image = nativeImage.createFromPath(paths.file)
      const { width, height } = image.getSize()
      if (!width || !height) return null
      const bounds = window.getBounds()
      const scale = screen.getDisplayMatching(bounds).scaleFactor
      // WindowServer can return a scaled animation frame after a view change. Measure only at the display's actual scale.
      if (width !== Math.round(bounds.width * scale) || height !== Math.round(bounds.height * scale)) return null
      const pixels = image.toBitmap()
      const bytesPerRow = pixels.length / height
      // Whatever differs from the row's own ground left of the page's first thing is the lights, lit or (in a window
      // that is not the key one) grey. The window's rounded corner is left out.
      const at = (x: number, y: number) => y * bytesPerRow + x * 4
      const ground = at(Math.round(14 * scale), Math.round(48 * scale))
      let [left, right, top, bottom, count] = [Infinity, -Infinity, Infinity, -Infinity, 0]
      for (let y = Math.round(10 * scale); y < Math.round(50 * scale); y++)
        for (let x = Math.round(12 * scale); x < Math.round(paths.until * scale); x++) {
          const pixel = at(x, y)
          const differs = [0, 1, 2].some(channel => Math.abs(pixels[pixel + channel]! - pixels[ground + channel]!) > 5)
          if (!differs) continue
          left = Math.min(left, x)
          right = Math.max(right, x)
          top = Math.min(top, y)
          bottom = Math.max(bottom, y)
          count++
        }
      const found = count > 60
      // The corner the acceptance set shows, at the capture's own density.
      const cornerPng = image
        .crop({ x: 0, y: 0, width: Math.round(300 * scale), height: Math.round(120 * scale) })
        .toPNG()
        .toString('base64')
      if (!found) return { cornerPng, lights: null }
      return {
        cornerPng,
        lights: { scale, centreY: (top + bottom + 1) / 2 / scale, left: left / scale, right: (right + 1) / scale },
      }
    },
    { file, until },
  )
  if (!found) return null
  await writeFile(corner, Buffer.from(found.cornerPng, 'base64'))
  return found.lights
}

/** The top row's own line in the page: the middle of its mark, and where its first thing after the lights begins. */
async function rowLine(page: Page): Promise<{ centreY: number; start: number; drag: string; noDrag: string[] }> {
  return page.evaluate(() => {
    const shown = (selector: string) =>
      [...document.querySelectorAll<HTMLElement>(selector)].find(element => element.checkVisibility({ visibilityProperty: true }))
    const bar = shown('.titlebar')!
    const things = [
      ...bar.querySelectorAll<HTMLElement>(
        '.titlebar-wordmark, .titlebar-lead .shell-view-switch, .titlebar-lead .ui-icon-button, .space-buttons',
      ),
    ]
      .filter(element => element.checkVisibility({ visibilityProperty: true }))
      .map(element => element.getBoundingClientRect())
      .toSorted((a, b) => a.left - b.left)
    const first = things[0]!
    const region = (element: Element) => getComputedStyle(element).getPropertyValue('-webkit-app-region')
    // The strip's controls also occupy the draggable title row when the panel reaches the top.
    const panelControls = matchMedia('(min-width: 1280px)').matches
      ? ', .app-shell[data-inspector="open"] .inspector-column .session-panel-strip button'
      : ''
    return {
      centreY: first.top + first.height / 2,
      start: first.left,
      drag: region(bar),
      noDrag: [...document.querySelectorAll(`.titlebar button, .shell-view-switch${panelControls}`)]
        .filter(element => (element as HTMLElement).checkVisibility({ visibilityProperty: true }))
        .map(region),
    }
  })
}

it.skipIf(latchEnv(process.env, 'ELECTRON_E2E') !== '1' || process.platform !== 'darwin')(
  'draws the traffic lights on the top row’s own line in both views, clear of what follows them',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-electron-titlebar-'))
    const host = await startTestHost({ demo: true, hostName: '验收电脑' })
    let app: ElectronApplication | undefined
    try {
      await mkdir(OUT, { recursive: true })
      app = await launchDesktop(host, root)
      const page = await app.firstWindow()
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1200, 800))
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      const measured: Array<Record<string, unknown>> = []
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        for (const view of ['chat', 'board'] as const) {
          await switchView(page, view)
          await expect.poll(async () => (await page.evaluate(() => document.documentElement.dataset.viewSwitch)) ?? null).toBeNull()
          const name = `${view}--${theme}`
          // A tooltip over the row (the switch keeps the focus) stops it moving the window while it shows.
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
          await page.mouse.move(600, 400)
          await expect
            .poll(() => page.evaluate(() => [...document.querySelectorAll(':popover-open')].map(element => element.className)))
            .toEqual([])
          const line = await rowLine(page)
          const position = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getWindowButtonPosition())
          const lights = await nativeLights(app, join(root, `${name}.png`), resolve(OUT, `${name}@2x.png`), line.start - 2)
          measured.push({ name, row: line.centreY, start: line.start, position, lights })
          await writeFile(`${OUT}/measured.json`, JSON.stringify(measured, null, 2))
          // The row moves the window; its controls and the view switch do not.
          expect(line.drag).toBe('drag')
          expect(new Set(line.noDrag)).toEqual(new Set(['no-drag']))
          if (lights) {
            expect(Math.abs(lights.centreY - line.centreY)).toBeLessThanOrEqual(1)
            expect(Math.abs(line.start - lights.right - 12)).toBeLessThanOrEqual(1)
          }
        }
      }
      // Nothing of the row stands under the lights or closer than 12px to them: with the sidebar shut, and in 设置.
      const lightsEnd = (measured.at(-1)!.lights as Lights | null)?.right ?? 76
      const clear = async (state: string) => {
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
        await page.mouse.move(600, 400)
        const line = await rowLine(page)
        measured.push({ name: state, row: line.centreY, start: line.start })
        expect(line.start - lightsEnd, state).toBeGreaterThanOrEqual(11)
      }
      await switchView(page, 'chat')
      await page.keyboard.press('Meta+b')
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-sidebar')).toBe('collapsed')
      await clear('sidebar-shut')
      await page.keyboard.press('Meta+b')
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-sidebar')).toBe('open')
      await page.keyboard.press('Meta+,')
      await page.locator('.settings-page').waitFor({ state: 'visible' })
      await clear('settings-sidebar')
      // 设置 is a modal over the window: from 看板 it opens over 对话, which it comes back to.
      await page.keyboard.press('Escape')
      await page.locator('.settings-page').waitFor({ state: 'hidden' })
      await switchView(page, 'board')
      await page.keyboard.press('Meta+,')
      await page.locator('.settings-page').waitFor({ state: 'visible' })
      await clear('settings-from-board')
      expect(await page.locator('.app-shell').getAttribute('data-view')).toBe('chat')
      // Full screen hides the lights, and the row starts where it does without them; back out of it, it makes room again.
      // macOS carries a window to full screen only on a display that is awake and unlocked: the page is resized when it
      // does. On a locked screen the window never changes size, and this part has nothing to measure.
      const size = () => page.evaluate(() => `${innerWidth}x${innerHeight}`)
      const before = await size()
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setFullScreen(true))
      const entered = await expect
        .poll(size, { timeout: 15_000 })
        .not.toBe(before)
        .then(
          () => true,
          () => false,
        )
      if (entered) {
        await expect.poll(() => page.locator('.titlebar[data-lights]').count(), { timeout: 15_000 }).toBe(0)
        const full = await rowLine(page)
        measured.push({ name: 'full-screen-topbar', start: full.start })
        expect(full.start).toBeLessThanOrEqual(24)
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setFullScreen(false))
        await expect.poll(() => page.locator('.titlebar[data-lights]').count(), { timeout: 15_000 }).toBe(1)
        expect((await rowLine(page)).start - lightsEnd).toBeGreaterThanOrEqual(11)
      } else {
        measured.push({ name: 'full-screen-topbar', skipped: 'macOS did not take the window to full screen (display locked or asleep)' })
        console.warn('desktop-titlebar: full screen not entered by macOS; that part was not measured')
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setFullScreen(false))
      }
      await writeFile(`${OUT}/measured.json`, JSON.stringify(measured, null, 2))
      // The photograph is the proof; without it (no screen recording for this process) the run says so rather than pass.
      expect(measured.slice(0, 4).every(item => item.lights !== null)).toBe(true)
    } finally {
      await app?.close().catch(() => {})
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
  120_000,
)

it.skipIf(latchEnv(process.env, 'ELECTRON_E2E') !== '1' || process.platform !== 'darwin')(
  'reopens the profile before the first message and switches between the Agent chat and home while streaming',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-electron-agent-titlebar-'))
    let startReply!: () => void
    let finishReply!: () => void
    const waitingForText = new Promise<void>(resolve => {
      startReply = resolve
    })
    const waitingToFinish = new Promise<void>(resolve => {
      finishReply = resolve
    })
    let calls = 0
    const host = await startTestHost({
      demo: false,
      plugins: [
        {
          id: 'titlebar-model',
          name: 'Titlebar model',
          version: '1',
          description: '',
          activate(context) {
            context.registerProvider({
              id: 'titlebar-model',
              name: 'Titlebar model',
              model: 'fixture',
              async *stream() {
                calls++
                yield { type: 'reasoning', text: '正在整理来信。' }
                await waitingForText
                yield { type: 'text', text: '先列出已确认的事项。' }
                await waitingToFinish
                yield { type: 'text', text: '整理完毕。' }
                yield { type: 'finish', reason: 'stop' }
              },
            })
          },
        },
      ],
    })
    let app: ElectronApplication | undefined
    try {
      app = await launchDesktop(host, root)
      const page = await app.firstWindow()
      page.setDefaultTimeout(10000)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1200, 800))
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '文档助手',
          harnessId: 'standard',
          mode: 'agent',
          model: { providerId: 'titlebar-model', model: 'fixture' },
          skills: [],
        },
      })
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).click()
      await page
        .getByRole('navigation', { name: '我的 Agent', exact: true })
        .getByRole('button', { name: /文档助手/u })
        .first()
        .click()
      // The empty chat has its own header underneath the window controls until the first message.
      const profile = page.getByRole('region', { name: '文档助手 的资料', exact: true })
      const toggle = page.locator('.titlebar-views').getByRole('button', { name: '侧边面板', exact: true })
      await page.locator('.topbar').getByRole('button', { name: '文档助手 的资料', exact: true }).click()
      await profile.waitFor()
      await toggle.click()
      // The profile becomes inert before its column finishes sliding out from under the toggle.
      const column = page.locator('.agent-chat-profile-slot')
      await column.waitFor({ state: 'detached' })
      const clickable = { inTitlebar: true, titlebar: 'drag', excluded: true, topmost: true }
      expect(await dragExclusion(toggle)).toEqual(clickable)
      await toggle.click()
      await profile.waitFor()
      await toggle.click()
      await column.waitFor({ state: 'detached' })

      const input = page.getByRole('textbox', { name: '给文档助手发消息', exact: true })
      await input.fill('请整理来信。')
      await input.press('Meta+Enter')
      const views = page.getByRole('radiogroup', { name: '视图切换', exact: true }).filter({ visible: true })
      await page.locator('.agent-frame-actions').filter({ visible: true }).getByText('在想', { exact: true }).waitFor()
      const chat = (await owner.json<AppSnapshot>('snapshot')).agentChats?.[agent.id]
      if (chat?.state !== 'ready') throw new Error('Expected an active personal chat')
      expect(chat.lastMessage).toMatchObject({ role: 'user', preview: '请整理来信。' })
      const detail = () => owner.json<TaskDetail>(`tasks/${chat.sessionId}`)
      const home = views.getByRole('radio', { name: '主页', exact: true })
      expect(await dragExclusion(home)).toEqual(clickable)
      await home.hover()
      await page.mouse.down()
      startReply()
      await page
        .getByLabel('会话记录', { exact: true })
        .filter({ visible: true })
        .getByText('先列出已确认的事项。', { exact: false })
        .waitFor()
      await page.mouse.up()
      await page.locator('[data-agent-workbench]').waitFor()
      expect(await dragExclusion(toggle)).toEqual(clickable)
      await views.getByRole('radio', { name: '对话', exact: true }).click()
      const transcript = page.getByLabel('会话记录', { exact: true }).filter({ visible: true })
      await transcript.getByText('先列出已确认的事项。', { exact: false }).waitFor()
      expect((await detail()).summary.status).toBe('running')
      finishReply()
      await transcript.getByText('先列出已确认的事项。整理完毕。', { exact: false }).waitFor()
      await expect.poll(async () => (await detail()).summary.status).toBe('idle')
      const reply = (await detail()).messages.findLast(message => message.role === 'assistant')
      expect(reply).toBeDefined()
      // The fixed chat keeps its identity while its preview advances from the question to the completed reply.
      expect((await owner.json<AppSnapshot>('snapshot')).agentChats?.[agent.id]).toEqual({
        ...chat,
        lastMessage: { role: 'assistant', preview: '先列出已确认的事项。整理完毕。', at: reply?.completedAt ?? reply?.createdAt },
      })
      expect(calls).toBe(1)
    } finally {
      startReply()
      finishReply()
      await app?.close().catch(() => {})
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

/** CDP clicks bypass the window drag region. Check the control's centre before sending the click. */
async function dragExclusion(control: ReturnType<Page['locator']>) {
  return control.evaluate(element => {
    const bar = document.querySelector('.app-shell > .titlebar')!
    const area = bar.getBoundingClientRect()
    const bounds = element.getBoundingClientRect()
    const x = bounds.left + bounds.width / 2
    const y = bounds.top + bounds.height / 2
    const stack = document.elementsFromPoint(x, y)
    const hit = stack[0]
    const region = (node: Element) => getComputedStyle(node).getPropertyValue('-webkit-app-region')
    let excluded = false
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (region(node) === 'no-drag') excluded = true
    }
    // A later drag rectangle can reclaim the point for macOS even when the button wins DOM hit testing.
    const covered = stack.some(
      node => Boolean(element.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) && region(node) === 'drag',
    )
    return {
      inTitlebar: x >= area.left && x < area.right && y >= area.top && y < area.bottom,
      titlebar: region(bar),
      excluded: excluded && !covered,
      topmost: hit ? element === hit || element.contains(hit) : false,
    }
  })
}

it.skipIf(latchEnv(process.env, 'ELECTRON_E2E') !== '1' || process.platform !== 'darwin')(
  'keeps workspace header controls and a maximised panel’s 返回对话 clickable over the draggable title row',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-electron-panel-back-'))
    const host = await startTestHost({ demo: true, hostName: '面板返回电脑' })
    let app: ElectronApplication | undefined
    try {
      const sessionId = (
        await host.host.bridge.createTask({
          prompt: 'Open Latch Browser Baidu',
          requestId: randomUUID(),
          mode: 'agent',
        })
      ).sessionId
      app = await launchDesktop(host, root)
      const page = await app.firstWindow()
      page.setDefaultTimeout(10_000)
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(1360, 850))
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      await openSession(page, sessionId)
      await settleShell(page)

      const titleButton = page.locator('.workspace .topbar-title-button')
      await titleButton.waitFor({ state: 'visible' })
      expect(await dragExclusion(titleButton)).toEqual({
        inTitlebar: true,
        titlebar: 'drag',
        excluded: true,
        topmost: true,
      })

      // Wide desktop: opening 概要 in the side column; 铺满 turns it into the page over the conversation, and 返回对话
      // exits the page while keeping the side column open beside the conversation.
      const toggle = page.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true })
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBe('open')
      await openPanelTab(page, '概要')
      await page.getByRole('button', { name: '铺满', exact: true }).click()
      const infoPage = page.locator('.info-page')
      await infoPage.waitFor({ state: 'visible' })
      await infoPage.evaluate(async el => {
        await Promise.allSettled(el.getAnimations({ subtree: true }).map(animation => animation.finished))
      })
      const back = infoPage.getByRole('button', { name: '返回对话', exact: true })
      expect(await dragExclusion(back)).toEqual({
        inTitlebar: true,
        titlebar: 'drag',
        excluded: true,
        topmost: true,
      })
      await back.click()
      await infoPage.waitFor({ state: 'detached' })
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBe('open')
      await page.getByRole('button', { name: '铺满', exact: true }).waitFor({ state: 'visible' })

      // Narrow tablet width (floating sheet): 铺满 also puts 返回对话 in the title row, and 返回对话 returns to the
      // uncovered conversation rather than leaving a floating sheet over it.
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(820, 850))
      await settleShell(page)
      const sheetToggle = page.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true })
      if ((await sheetToggle.getAttribute('aria-pressed')) !== 'true') await sheetToggle.click()
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBe('sheet')
      await page.getByRole('button', { name: '铺满', exact: true }).click()
      await infoPage.waitFor({ state: 'visible' })
      await infoPage.evaluate(async el => {
        await Promise.allSettled(el.getAnimations({ subtree: true }).map(animation => animation.finished))
      })
      expect(await dragExclusion(back)).toEqual({
        inTitlebar: true,
        titlebar: 'drag',
        excluded: true,
        topmost: true,
      })
      await back.click()
      await infoPage.waitFor({ state: 'detached' })
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBeNull()
    } finally {
      await app?.close().catch(() => {})
      await host.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)
