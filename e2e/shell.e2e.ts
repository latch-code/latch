import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { AgentSettings, DeviceScope, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, seedLegacyAgents, type TestDevice } from '@latch-code/testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { homeInput, switchView, useClassicNavigation } from './helpers/workbench.ts'
import { MAC_HOST, startTestHost, type TestHost } from './helpers/host.ts'
import {
  backToPhoneSessions,
  noHorizontalOverflow,
  openEntry,
  openPanelTab,
  openSession,
  openSessions,
  phoneStartScreen,
  reachable,
  settleShell,
  showSidebarSpace,
  sidebarPlace,
} from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const CONNECTION_SHOTS = 'test-results/workbench-connection'

/** The frame of the shell at each width: the title row, the sidebar or the tab bar, and what moving to a page keeps. */
describe('the shell', () => {
  let host: TestHost
  let browser: Browser

  beforeAll(async () => {
    // 通用 is not built in: this data directory is one an earlier version left it in, so the schedule page has its row.
    host = await startTestHost({ hostName: '验收电脑', seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }) })
    browser = await chromium.launch(browserLaunchOptions())
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  async function open(
    width: number,
    height: number,
    name: string,
    admin = false,
    layout: 'default' | 'classic' = 'default',
  ): Promise<Page> {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', reducedMotion: 'reduce' })
    context.setDefaultTimeout(15_000)
    const page = await context.newPage()
    if (layout === 'classic') await useClassicNavigation(page)
    await enrollBrowser(page, host, { name, ...(admin ? { scopes: ['admin'] as const satisfies DeviceScope[] } : {}) })
    await connected(page)
    if (width >= 1024)
      expect(
        await page
          .locator('.app-shell')
          .first()
          .evaluate(el => el.classList.contains('v3-frame')),
      ).toBe(layout !== 'classic')
    return page
  }
  /** A device whose data scope is everything, which only this computer grants. */
  async function allData(page: Page): Promise<void> {
    const desktop = await host.enroll({ listener: 'unix' })
    const id = await page.evaluate(async () => (await (await fetch('/link/api/snapshot')).json()).device.id as string)
    expect((await desktop.confirmed('devices/' + id, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
    await page.reload()
    await connected(page)
  }
  const box = (page: Page, selector: string) =>
    page.locator(selector).evaluate(element => {
      const rect = element.getBoundingClientRect()
      return { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) }
    })

  it('lays out the 52px title row and the sidebar from the window edge, and lands a cold start on the start screen with its input', async () => {
    const page = await open(1440, 900, '壳层桌面', false, 'classic')
    expect(await box(page, '.titlebar')).toMatchObject({ left: 0, top: 0, width: 1440, height: 52 })
    expect(await box(page, '#session-navigation')).toMatchObject({ left: 0, top: 52, width: 264 })
    expect((await box(page, 'main.workspace')).left).toBe(264)
    // A browser knows its transport and the current computer. The desktop's computer list is absent.
    const foot = page.getByRole('navigation', { name: '主导航', exact: true })
    // One row of icons, named by their labels: 设置 and 额度与用量 at the left, 检查更新 at the right end.
    expect(await foot.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))).toEqual([
      '设置',
      '额度与用量',
      '检查更新',
    ])
    const connection = page.getByRole('group', { name: '连接状态', exact: true })
    const computer = connection.getByRole('button', { name: '验收电脑', exact: true })
    await computer.waitFor()
    expect(await connection.getByText('回环 HTTP', { exact: true }).count()).toBe(1)
    expect(await connection.getByText(/host\.sock|台在线/u).count()).toBe(0)
    const strip = await box(page, '.workbench-connection')
    expect(strip.top + strip.height).toBe(900)
    expect(await page.getByRole('button', { name: '验收电脑', exact: true }).count()).toBe(1)
    expect((await box(page, '#session-navigation .space-switch')).top).toBeGreaterThan(
      (await box(page, '#session-navigation .sidebar-top .sidebar-nav-row >> nth=0')).top,
    )
    await page.locator('.workbench-home').waitFor()
    expect(await page.locator('main.workspace').getAttribute('inert')).not.toBeNull()
    expect(await page.getByRole('textbox', { name: '新会话消息', exact: true }).count()).toBe(1)
    await mkdir(CONNECTION_SHOTS, { recursive: true })
    await page.emulateMedia({ colorScheme: 'light' })
    await page.screenshot({ path: `${CONNECTION_SHOTS}/start-1440-light.png`, animations: 'disabled' })
    // The start screen: the input in the middle, the count line under it keeping its height while it is empty.
    const composer = page.locator('.workbench-home-composer .composer')
    const before = (await composer.boundingBox())!
    const page1440 = (await page.locator('.workbench-home').boundingBox())!
    expect(Math.abs(before.x + before.width / 2 - (page1440.x + page1440.width / 2))).toBeLessThanOrEqual(2)
    expect((await page.locator('.start-counts').boundingBox())!.height).toBeGreaterThan(0)
    expect(await page.locator('.start-count').count()).toBe(0)
    // Without a rail the board covers the window, its list too. Its return control lives above it.
    await switchView(page, 'board')
    await page.locator('.board-surface').waitFor()
    expect(await box(page, '.board-surface')).toMatchObject({ left: 0, top: 52, width: 1440 })
    expect(await page.locator('#session-navigation').isVisible()).toBe(false)
    expect(await page.locator('.titlebar .shell-view-switch').isVisible()).toBe(true)
    expect(await page.getByRole('textbox', { name: '新会话消息', exact: true }).count()).toBe(0)
    expect(await page.locator('#session-navigation').evaluate(element => (element as HTMLElement).inert)).toBe(true)
    const title = page.locator('.titlebar')
    for (const name of ['设置', '额度与用量', '检查更新'])
      await title.getByRole('button', { name, exact: true }).filter({ visible: true }).first().waitFor()
    await computer.waitFor()
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${CONNECTION_SHOTS}/board-1440-dark.png`, animations: 'disabled' })
    const fill = (element: Element) => getComputedStyle(element).backgroundColor
    const checkTrack = async (group: Locator) => {
      expect(await group.evaluate(fill)).toBe('rgb(13, 13, 13)')
      await expect.poll(() => group.getByRole('radio', { checked: true }).evaluate(fill)).toBe('rgb(30, 30, 30)')
    }
    await checkTrack(page.locator('.shell-view-switch'))
    await switchView(page, 'chat')
    await checkTrack(page.locator('#session-navigation .space-switch'))
    // Back in 对话 the input stands exactly where it stood.
    expect(await composer.boundingBox()).toEqual(before)
    const boardBox = await box(page, '#session-navigation [aria-label="全局看板"]')
    expect(boardBox.left + boardBox.width).toBeLessThanOrEqual(264)
    expect(await page.locator('.titlebar .shell-view-switch').count()).toBe(0)
    await page.context().setOffline(true)
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-connection')).toMatch(/^(reconnecting|offline)$/u)
    await expect.poll(() => connection.locator('.ui-status-strip-fact').first().textContent()).toMatch(/(正在重连|离线)$/u)
    expect(await connection.locator('.ui-live-dot[data-live]').count()).toBe(0)
    expect(await connection.getByText('回环 HTTP', { exact: true }).count()).toBe(0)
    await page.screenshot({ path: `${CONNECTION_SHOTS}/offline-1440-dark.png`, animations: 'disabled' })
    await page.context().setOffline(false)
    await connection.getByText('回环 HTTP', { exact: true }).waitFor()
    await noHorizontalOverflow(page)
    await page.context().close()
  })

  it('keeps the board action in reach across a narrow sidebar, window controls, keyboard navigation and a collapsed sidebar', async () => {
    const page = await open(1440, 900, '左栏视图切换', false, 'classic')
    const board = page.getByRole('button', { name: '全局看板', exact: true })
    const toggle = page.getByRole('button', { name: '收起侧栏', exact: true })
    const sidebar = page.locator('#session-navigation')
    await board.waitFor()
    const node = await sidebar.elementHandle()
    const sw = page.locator('.titlebar-lead .shell-view-switch')
    await board.focus()
    await page.keyboard.press('Enter')
    await page.locator('.board-surface').waitFor()
    await expect.poll(() => page.evaluate(() => !!document.activeElement?.closest('.board-surface,.titlebar'))).toBe(true)
    await switchView(page, 'chat')
    expect(await node?.evaluate(el => el.isConnected)).toBe(true)
    await page.evaluate(() => {
      const bar = document.querySelector<HTMLElement>('.titlebar')!
      bar.dataset.lights = ''
      bar.style.setProperty('--lights-end', '76px')
    })
    for (const width of [220, 320]) {
      const handle = (await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).boundingBox())!
      await page.mouse.move(handle.x + handle.width / 2, handle.y + 200)
      await page.mouse.down()
      await page.mouse.move(width, handle.y + 200, { steps: 4 })
      await page.mouse.up()
      await settleShell(page)
      const lead = await box(page, '.titlebar-lead')
      expect(lead.width).toBe(width)
      expect((await toggle.boundingBox())!.x + (await toggle.boundingBox())!.width).toBeLessThanOrEqual(width)
      expect((await board.boundingBox())!.x + (await board.boundingBox())!.width).toBeLessThanOrEqual(width)
      const lens = sidebar.locator('.space-switch')
      expect(await lens.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      await board.click({ trial: true })
      await toggle.click({ trial: true })
      await noHorizontalOverflow(page)
    }
    await toggle.click()
    await sw.waitFor()
    const radio = sw.getByRole('radio', { name: /^看板/u })
    await radio.click()
    await page.locator('.board-surface').waitFor()
    expect(await radio.evaluate(el => el === document.activeElement)).toBe(true)
    await switchView(page, 'chat')
    await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
    await board.waitFor()
    await page.context().close()
  })

  it('switches cleanly between 我的 Agent and 看板 across desktop and tablet without leaving AgentsPage covering the board', async () => {
    const page = await open(1440, 900, 'Agent 看板切换')
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).click()
    await page.getByRole('button', { name: '总览', exact: true }).first().click()
    await page.locator('.agents-page').waitFor({ state: 'visible' })

    // Switching to 看板 from 我的 Agent hides and inerts AgentsPage so BoardSurface is visible and interactive on top.
    await switchView(page, 'board')
    await page.locator('.board-surface').waitFor({ state: 'visible' })
    const boardState = await page.evaluate(() => {
      const board = document.querySelector<HTMLElement>('.board-surface')!
      const agents = document.querySelector<HTMLElement>('.agents-page')!
      const rect = board.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return {
        agentsHidden: getComputedStyle(agents).visibility === 'hidden' && getComputedStyle(agents).opacity === '0',
        agentsInert: agents.hasAttribute('inert'),
        hitInsideBoard: Boolean(hit && board.contains(hit)),
      }
    })
    expect(boardState).toEqual({ agentsHidden: true, agentsInert: true, hitInsideBoard: true })
    // The rail leads there and away again: no switch stands beside it.
    expect(await page.locator('.shell-view-switch').count()).toBe(0)

    // The view's key brings 我的 Agent back immediately.
    await switchView(page, 'chat')
    await expect
      .poll(() => page.locator('.agents-page').evaluate(el => !el.hasAttribute('inert') && getComputedStyle(el).visibility === 'visible'))
      .toBe(true)

    // Tablet width: 我的 Agent's own list takes the rail's column, so the titlebar keeps the switch over it. 看板 brings the
    // rail back, and the switch goes.
    await page.setViewportSize({ width: 900, height: 820 })
    await settleShell(page)
    await page
      .locator('.titlebar-lead .shell-view-switch')
      .getByRole('radio', { name: /^看板/u })
      .click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-view')).toBe('board')
    const tabletHit = await page.evaluate(() => {
      const board = document.querySelector<HTMLElement>('.board-surface')!
      const rect = board.getBoundingClientRect()
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      return Boolean(hit && board.contains(hit))
    })
    expect(tabletHit).toBe(true)
    const rail = page.locator('.workbench-tablet-rail')
    await reachable(rail.getByRole('button', { name: '全局看板', exact: true }))
    expect(await rail.locator('[data-lit]').getAttribute('aria-label')).toBe('全局看板')
    expect(await page.locator('.shell-view-switch').count()).toBe(0)
    await switchView(page, 'chat')
    await expect.poll(() => page.locator('.agents-page').evaluate(el => !el.hasAttribute('inert'))).toBe(true)
    await page.context().close()
  })

  it('opens on 看板 a device that had chosen the old 顶栏 layout, and remembers 对话 once chosen', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    context.setDefaultTimeout(15_000)
    // The key and value an earlier build stored for 顶栏; written once, before the page first reads its preferences.
    await context.addInitScript(() => {
      if (localStorage.getItem('latch.preferences') === null)
        localStorage.setItem('latch.preferences', JSON.stringify({ workbenchLayout: 'triage', theme: 'dark' }))
    })
    const page = await context.newPage()
    await enrollBrowser(page, host, { name: '旧顶栏设备' })
    await connected(page)
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-view')).toBe('board')
    await page.locator('.board-surface').waitFor()
    await switchView(page, 'chat')
    await page.reload()
    await connected(page)
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-view')).toBe('chat')
    const stored = JSON.parse((await page.evaluate(() => localStorage.getItem('latch.preferences')))!) as Record<string, unknown>
    expect(stored).toMatchObject({ workView: 'chat', theme: 'dark' })
    expect(stored).not.toHaveProperty('workbenchLayout')
    await context.close()
  })

  it('keeps the same Home and draft under the settings modal, and returns focus with Escape', async () => {
    const page = await open(1440, 900, '壳层切换')
    const input = page.getByRole('textbox', { name: '新会话消息', exact: true })
    await input.fill('切换入口时保留的草稿')
    const retained = await input.elementHandle()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await openEntry(page, '设置')
    await settings.waitFor()
    expect(await retained?.evaluate(element => element.isConnected)).toBe(true)
    expect(
      await retained?.evaluate(element => {
        element.focus()
        return element === document.activeElement
      }),
    ).toBe(false)
    expect(await settings.locator('.settings-title').textContent()).toBe('通用')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('关闭设置')
    await page.keyboard.press('Escape')
    await settings.waitFor({ state: 'detached' })
    const opener = page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '设置', exact: true })
    expect(await opener.evaluate(element => element === document.activeElement)).toBe(true)
    expect(await promptValue(input)).toBe('切换入口时保留的草稿')
    await openEntry(page, '设置')
    await settings.waitFor()
    await page.reload()
    await connected(page)
    await settings.waitFor({ state: 'detached' })
    expect(await promptValue(input)).toBe('切换入口时保留的草稿')
    await page.context().close()
  })

  it('shuts the sidebar with its toggle, and a page still has its way back', async () => {
    const page = await open(1280, 800, '壳层收起', false, 'classic')
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    await page.getByRole('button', { name: '展开侧栏', exact: true }).waitFor()
    await page.locator('.titlebar').getByRole('button', { name: '新建会话', exact: true }).waitFor()
    expect((await box(page, 'main.workspace')).left).toBe(0)
    await page.keyboard.press('Alt+Comma')
    await page.locator('.settings-page').waitFor()
    await page.getByRole('tab', { name: '通用', exact: true }).waitFor()
    await openSessions(page)
    expect(await page.locator('.app-shell').getAttribute('data-sidebar')).toBe('collapsed')
    await page.context().close()
  })

  it('shows the managed pi update across widths and clears it after rechecking the active installation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-update-check-e2e-'))
    const bin = join(root, 'bin')
    const managed = join(root, '.pi', 'agent')
    const launcher = join(managed, 'bin', 'pi')
    const version = join(managed, 'install', 'current-version')
    const npmBin = join(root, 'npm', 'bin')
    const npmPackage = join(root, 'npm', 'lib', 'node_modules', '@earendil-works', 'pi-coding-agent')
    await mkdir(bin)
    await mkdir(join(managed, 'bin'), { recursive: true })
    await mkdir(join(managed, 'install'))
    await mkdir(npmBin, { recursive: true })
    await mkdir(npmPackage, { recursive: true })
    await writeFile(
      join(managed, 'install', 'managed-install.json'),
      '{"kind":"pi-managed-install","schemaVersion":1,"layout":"releases-v1"}',
    )
    await writeFile(version, '1.6.0\n')
    await writeFile(
      launcher,
      [
        '#!/bin/sh',
        '[ "$1" = --version ] || exit 1',
        'launcher=$0',
        'if [ -L "$launcher" ]; then launcher=$(readlink "$launcher"); fi',
        'cat "${launcher%/*}/../install/current-version"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    await writeFile(join(npmPackage, 'pi'), '#!/bin/sh\n[ "$1" = --version ] && echo 1.6.1\n', { mode: 0o755 })
    await symlink(join(npmPackage, 'pi'), join(npmBin, 'pi'))
    await symlink(launcher, join(bin, 'pi'))
    const updateHost = await startTestHost({
      hostName: '更新验收电脑',
      detectPreset: preset => (preset.id === 'pi' ? { found: true, path: join(bin, 'pi') } : { found: false }),
      loginPrograms: name => (existsSync(join(bin, name)) ? join(bin, name) : undefined),
      commandDirectories: () => [bin, npmBin],
      harnessUpdates: {
        home: '/nonexistent',
        claudeDir: join(root, 'claude'),
        // npm is ahead of pi.dev: a managed install follows the release its own updater installs.
        fetch: async url =>
          new Response(JSON.stringify(url === 'https://pi.dev/api/latest-version' ? { ok: true, version: '1.6.1' } : { latest: '1.7.0' }), {
            status: 200,
          }),
      },
    })
    try {
      const owner = await updateHost.enroll({ listener: 'unix' })
      await owner.confirmedJson('agents', {
        method: 'POST',
        body: { id: 'pi', name: 'pi', presetId: 'pi', command: 'pi', args: [], env: {} },
      })
      const { agents } = await owner.json<{ agents: AgentSettings[] }>('agents')
      expect(agents.find(agent => agent.id === 'pi')?.detected).toMatchObject({
        path: join(bin, 'pi'),
        update: { current: '1.6.0', latest: '1.6.1', command: 'pi update --self' },
      })

      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
      context.setDefaultTimeout(15_000)
      const page = await context.newPage()
      await enrollBrowser(page, updateHost, { name: '更新检查桌面', scopes: ['view', 'run', 'admin'] })
      await connected(page)

      const updateButton = (surface: Locator) => surface.getByRole('button', { name: '检查更新', exact: true })
      const trigger = updateButton(page.getByRole('navigation', { name: '主导航', exact: true }))
      await trigger.locator('.icon-dot').waitFor()
      await trigger.click()
      const dialog = page.getByRole('dialog', { name: '检查更新', exact: true })
      await dialog.getByText('pi', { exact: true }).waitFor()
      await dialog.getByText('1.6.0 → 1.6.1', { exact: true }).waitFor()
      await dialog.getByRole('button', { name: '复制升级命令', exact: true }).waitFor()

      await mkdir(CONNECTION_SHOTS, { recursive: true })
      await page.emulateMedia({ colorScheme: 'light' })
      await page.screenshot({ path: `${CONNECTION_SHOTS}/update-check-1440-light.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.screenshot({ path: `${CONNECTION_SHOTS}/update-check-1440-dark.png`, animations: 'disabled' })
      await noHorizontalOverflow(page)

      await dialog.getByRole('button', { name: '在设置中打开 pi', exact: true }).click()
      const settings = page.getByRole('dialog', { name: '设置', exact: true })
      await settings.getByText('有新版本', { exact: true }).waitFor()
      await settings.getByRole('button', { name: '复制升级命令', exact: true }).waitFor()
      expect(await settings.getByText('安装命令', { exact: true }).count()).toBe(0)
      await settings
        .getByRole('region', { name: '检测', exact: true })
        .screenshot({ path: `${CONNECTION_SHOTS}/pi-update-in-settings-dark.png`, animations: 'disabled' })
      await page.keyboard.press('Escape')
      await page.keyboard.press('Escape')
      await settings.waitFor({ state: 'detached' })

      // Tablet (820x1180) and phone (390x844) rendering.
      await page.setViewportSize({ width: 820, height: 1180 })
      const railTrigger = updateButton(page.getByRole('navigation', { name: '工作台导航', exact: true }))
      await railTrigger.locator('.icon-dot').waitFor()
      await railTrigger.click()
      await dialog.getByText('1.6.0 → 1.6.1', { exact: true }).waitFor()
      await page.screenshot({ path: `${CONNECTION_SHOTS}/update-check-820-dark.png`, animations: 'disabled' })
      await noHorizontalOverflow(page)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await context.close()

      const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', reducedMotion: 'reduce' })
      phone.setDefaultTimeout(15_000)
      try {
        const handset = await phone.newPage()
        await enrollBrowser(handset, updateHost, { name: '更新检查手机', scopes: ['view', 'run', 'admin'] })
        await connected(handset)
        await phoneStartScreen(handset)
        const phoneTrigger = handset.locator('.workbench-phone-heading').getByRole('button', { name: '检查更新', exact: true })
        await phoneTrigger.locator('.icon-dot').waitFor()
        await phoneTrigger.click()
        const updates = handset.getByRole('dialog', { name: '检查更新', exact: true })
        await updates.getByText('1.6.0 → 1.6.1', { exact: true }).waitFor()
        await handset.emulateMedia({ colorScheme: 'light' })
        await handset.screenshot({ path: `${CONNECTION_SHOTS}/update-check-390-light.png`, animations: 'disabled' })
        await noHorizontalOverflow(handset)
        await updates.getByRole('button', { name: '在设置中打开 pi', exact: true }).click()
        const harness = handset.getByRole('region', { name: 'pi', exact: true })
        await harness.getByText('有新版本', { exact: true }).waitFor()
        // The official updater switches the version behind the same launcher; npm's newer 1.7.0 is not its release.
        await writeFile(version, '1.6.1\n')
        await harness.getByRole('button', { name: '重新检测', exact: true }).click()
        await harness.getByText('有新版本', { exact: true }).waitFor({ state: 'detached' })
        await harness.getByText('已找到命令', { exact: true }).waitFor()
      } finally {
        await phone.close()
      }
    } finally {
      await updateHost.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it("downloads and installs the desktop app's update inside 检查更新, with its notes, without opening Settings", async () => {
    const page = await open(1440, 900, '应用更新桌面')
    // The desktop app's update bridge, stood in for: main's updater is covered by desktop-update.e2e.ts.
    await page.evaluate(() => {
      const mb = 1024 * 1024
      let view: Record<string, unknown> = {
        state: 'available',
        appVersion: '0.1.0',
        autoDownload: false,
        installAtQuit: false,
        heldPlugins: [],
        release: {
          version: '0.2.0',
          publishedAt: '2026-12-21T00:00:00.000Z',
          notes: {
            'zh-CN': '· 插件页面可以在更新后继续使用。\n· 在「检查更新」里直接下载并安装。\n· 修复通知里的若干问题。',
            en: '· Plugin pages keep working after an update.',
          },
          size: 52 * mb,
          plan: 'host',
          incompatiblePlugins: [],
        },
      }
      const listeners = new Set<(next: unknown) => void>()
      const push = (next: Record<string, unknown>, drop: string[] = []) => {
        view = { ...view, ...next }
        for (const key of drop) delete view[key]
        for (const listener of listeners) listener(view)
        return view
      }
      const waiting = { count: 2, running: 1, waiting: 1, unknown: 0, queued: 0, terminals: 0, services: 0 }
      Object.assign(window, {
        pushUpdate: push,
        latchShell: {
          kind: 'electron',
          updates: {
            get: async () => view,
            check: async () => view,
            download: async () => push({ state: 'downloading', progress: { received: 26 * mb, total: 52 * mb } }),
            install: async (when: string) => (when === 'at-quit' ? push({ installAtQuit: true }) : push({ state: 'waiting', waiting })),
            cancelWaiting: async () => push({ state: 'ready' }),
            setAutoDownload: async () => view,
            onChange: (callback: (next: unknown) => void) => {
              listeners.add(callback)
              return () => listeners.delete(callback)
            },
            onShow: () => () => {},
          },
        },
      })
    })
    const push = (next: Record<string, unknown>, drop: string[] = []) =>
      page.evaluate(
        ([value, keys]) => (window as unknown as { pushUpdate(value: unknown, keys: unknown): unknown }).pushUpdate(value, keys),
        [next, drop] as const,
      )
    const trigger = page.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '检查更新', exact: true })
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: '检查更新', exact: true })
    await dialog.getByText('Latch 0.2.0 可更新', { exact: true }).waitFor()
    await trigger.locator('.icon-dot').waitFor()
    const notes = dialog.getByRole('region', { name: '更新日志', exact: true })
    await notes.getByText('在「检查更新」里直接下载并安装。').waitFor()
    await dialog.getByText('包含 Latch 服务的更新', { exact: true }).waitFor()
    await mkdir(CONNECTION_SHOTS, { recursive: true })
    await page.emulateMedia({ colorScheme: 'light' })
    await page.screenshot({ path: `${CONNECTION_SHOTS}/app-update-available-1440-light.png`, animations: 'disabled' })

    // Each step happens where it was pressed: the layer stays, and Settings does not open.
    await dialog.getByRole('button', { name: '下载', exact: true }).click()
    await dialog.getByText('正在下载 0.2.0', { exact: true }).waitFor()
    await dialog.getByRole('meter', { name: '正在下载 0.2.0', exact: true }).waitFor()
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${CONNECTION_SHOTS}/app-update-downloading-1440-dark.png`, animations: 'disabled' })
    await push({ state: 'ready' })
    await dialog.getByText('0.2.0 已下载', { exact: true }).waitFor()
    await page.screenshot({ path: `${CONNECTION_SHOTS}/app-update-ready-1440-dark.png`, animations: 'disabled' })
    await dialog.getByRole('button', { name: '重启并安装', exact: true }).click()
    await dialog.getByText('等 2 项结束', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await dialog.getByRole('button', { name: '下次退出时安装', exact: true }).click()
    await dialog.getByText('将在下次退出 Latch 时安装', { exact: true }).waitFor()
    expect(await page.locator('.settings-page').count()).toBe(0)
    await noHorizontalOverflow(page)

    // What an install would turn off is said beside the button that starts it.
    await push({
      release: {
        version: '0.2.0',
        publishedAt: '2026-12-21T00:00:00.000Z',
        notes: { 'zh-CN': '· 修复通知里的若干问题。', en: '· Fixes.' },
        size: 52 * 1024 * 1024,
        plan: 'host',
        incompatiblePlugins: [{ id: 'daily', name: '日报' }],
      },
    })
    await dialog.getByText('这些插件与新版本不兼容，安装后会停用，资产保留：日报', { exact: true }).waitFor()
    await page.emulateMedia({ colorScheme: 'light' })
    await page.screenshot({ path: `${CONNECTION_SHOTS}/app-update-plugins-1440-light.png`, animations: 'disabled' })

    // A failed download keeps the release and offers the retry.
    await push({ state: 'failed', installAtQuit: false, failure: { stage: 'download', code: 'network' } })
    await dialog.getByText('下载中断，当前版本照常可用', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '重试', exact: true }).click()
    await dialog.getByText('正在下载 0.2.0', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    // Nothing newer: what the running version changed is one click away, on its release's own page.
    const held = { id: 'daily', name: '日报' }
    const release = {
      version: '0.2.0',
      publishedAt: '2026-12-21T00:00:00.000Z',
      notes: { 'zh-CN': '· 修复通知里的若干问题。', en: '· Fixes.' },
      size: 52 * 1024 * 1024,
      plan: 'host',
      incompatiblePlugins: [held],
    }
    await push({ state: 'up-to-date' }, ['release', 'progress', 'failure'])
    await trigger.click()
    await dialog.getByText('已是最新', { exact: true }).waitFor()
    expect(await dialog.getByRole('link', { name: '更新日志', exact: true }).getAttribute('href')).toBe(
      'https://github.com/latch-code/latch/releases/tag/v0.1.0',
    )
    await page.screenshot({ path: `${CONNECTION_SHOTS}/app-update-current-1440-light.png`, animations: 'disabled' })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    // A narrower window.
    await page.setViewportSize({ width: 820, height: 1180 })
    await push({ state: 'ready', release })
    await page.getByRole('navigation', { name: '工作台导航', exact: true }).getByRole('button', { name: '检查更新', exact: true }).click()
    await dialog.getByText('0.2.0 已下载', { exact: true }).waitFor()
    await page.screenshot({ path: `${CONNECTION_SHOTS}/app-update-ready-820-light.png`, animations: 'disabled' })
    await noHorizontalOverflow(page)
    // 关于 is the one way from here to Settings › 关于.
    await dialog.getByRole('button', { name: '关于', exact: true }).click()
    await page.locator('.settings-page').waitFor()
    await page.context().close()
  })

  it('slides the session list over on tablets, with 设置 at its foot', async () => {
    const page = await open(768, 1024, '壳层平板')
    const connection = page.getByRole('group', { name: '连接状态', exact: true })
    const computer = connection.getByRole('button', { name: '验收电脑', exact: true })
    expect((await computer.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await page.getByRole('button', { name: '打开会话列表', exact: true }).click()
    const list = page.getByRole('dialog', { name: '会话导航', exact: true })
    await list.waitFor()
    expect(await page.locator('.workbench-connection').evaluate(element => (element as HTMLElement).inert)).toBe(true)
    await list.getByRole('button', { name: '关闭会话列表', exact: true }).click()
    await computer.waitFor()
    await page.getByRole('button', { name: '打开会话列表', exact: true }).click()
    await list.getByRole('button', { name: '设置', exact: true }).click()
    await page.locator('.settings-page').waitFor()
    const panel = await box(page, '.settings-overlay')
    const categories = await box(page, '.settings-nav-pane')
    expect(panel.left).toBeGreaterThan(0)
    expect(categories.left).toBeGreaterThanOrEqual(panel.left)
    expect(categories.width).toBe(200)
    await openSessions(page)
    await list.waitFor()
    expect(await list.getByRole('button', { name: '设置', exact: true }).evaluate(element => element === document.activeElement)).toBe(true)
    await list.getByRole('button', { name: '关闭会话列表', exact: true }).click()
    await noHorizontalOverflow(page)
    await page.context().close()
  })

  it('gives a phone a tab bar of places only, and a full-screen settings stack', async () => {
    const page = await open(390, 844, '壳层手机')
    expect(await page.locator('.titlebar').count()).toBe(0)
    expect(await page.locator('.workbench-connection').count()).toBe(0)
    const tabs = page.getByRole('navigation', { name: '主导航', exact: true })
    // 额度与用量 is no place: it opens as a sheet from the home's header and from the composer.
    expect(await tabs.getByRole('button').allTextContents()).toEqual(['项目', 'Agent 与聊天室', '设置'])
    const bar = await box(page, '.phone-tabs')
    expect(bar.top + bar.height).toBe(844)
    await mkdir(CONNECTION_SHOTS, { recursive: true })
    await page.screenshot({ path: `${CONNECTION_SHOTS}/phone-tabs-390.png`, animations: 'disabled' })
    await tabs.getByRole('button', { name: '设置', exact: true }).click()
    await page.locator('.settings-page').waitFor()
    await page.getByRole('tab', { name: '通用', exact: true }).click()
    await page.locator('.settings-layout[data-level="section"]').waitFor()
    await page.goBack()
    await page.locator('.settings-layout[data-level="root"]').waitFor()
    expect(await box(page, '.settings-overlay')).toEqual({ left: 0, top: 0, width: 390, height: 844 })
    await page.goBack()
    await page.locator('.settings-page').waitFor({ state: 'detached' })
    expect(await tabs.getByRole('button', { name: '设置', exact: true }).evaluate(element => element === document.activeElement)).toBe(true)
    await page.context().close()
  })

  it('lists 设备 among the sections of 设置, with or without 管理此 Host', async () => {
    const tabsOf = async (page: Page) => {
      await openEntry(page, '设置')
      return page.locator('.settings-page').getByRole('tab').allTextContents()
    }
    const owner = await open(1440, 900, '壳层分区管理', true)
    await allData(owner)
    expect(await tabsOf(owner)).toEqual([
      '通用',
      '外观',
      '快捷键',
      '模型服务',
      'Harness',
      '团队编制',
      'MCP',
      '扩展',
      '插件',
      '项目',
      '数据',
      '设备',
      '连接转发',
      '关于',
    ])
    await owner.context().close()
    const guest = await open(1440, 900, '壳层分区只读')
    expect(await tabsOf(guest)).toEqual(['通用', '外观', '快捷键', '团队编制', '设备', '关于'])
    await guest.context().close()
  })

  it('keeps every rail button in place over both lists and lights only the one in use', async () => {
    const page = await open(1440, 900, '侧栏工具')
    try {
      await allData(page)
      const nav = page.locator('#session-navigation')
      const rail = nav.locator('.work-rail')
      const strip = nav.locator('.sidebar-body .sidebar-quick')
      const tool = (name: string) => rail.getByRole('button', { name, exact: true })
      const list = (name: string) => rail.getByRole('radio', { name, exact: true })
      const places = () =>
        rail
          .locator('button')
          .evaluateAll(nodes => nodes.map(node => [node.getAttribute('aria-label'), Math.round(node.getBoundingClientRect().top)]))
      const lit = () => rail.locator('[data-lit]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
      const checkTools = async () => {
        for (const name of ['设置', '检查更新', '额度与用量', '定时任务', '插件市场']) {
          expect(await nav.getByRole('button', { name, exact: true }).filter({ visible: true }).count()).toBe(1)
          await reachable(tool(name))
        }
        expect(await nav.getByRole('button', { name: '更多', exact: true }).count()).toBe(0)
        expect(await nav.locator('.sidebar-body .sidebar-foot').count()).toBe(0)
        await noHorizontalOverflow(page, rail)
      }
      const divider = () =>
        page.locator('.app-shell.v3-frame').evaluate(shell => {
          const style = getComputedStyle(shell, '::before')
          return style.content === 'none' ? null : [style.left, style.top, style.width]
        })
      const save = async (name: string) => {
        await mkdir(CONNECTION_SHOTS, { recursive: true })
        await settleShell(page)
        await page.mouse.move(700, 350)
        await nav.screenshot({ path: `${CONNECTION_SHOTS}/rail-${name}.png`, animations: 'disabled' })
      }
      await tool('插件市场').waitFor()
      expect(await strip.count()).toBe(0)
      await save('code-light')
      await checkTools()
      expect(await divider()).toEqual(['49px', '0px', '1px'])
      const leadGeometry = () =>
        page.evaluate(() => {
          const rect = (selector: string) => document.querySelector(selector)?.getBoundingClientRect()
          const railBox = rect('.work-rail')!
          const markBox = rect('.titlebar-lead .brand-mark')!
          const titleNode = document.querySelector<HTMLElement>('.titlebar-wordmark-text')
          const titleBox = titleNode?.getBoundingClientRect()
          const groupLabel = document.querySelector<HTMLElement>('#session-navigation .sidebar-group-label')
          const groupTextLeft = groupLabel
            ? groupLabel.getBoundingClientRect().left + Number.parseFloat(getComputedStyle(groupLabel).paddingLeft)
            : null
          return {
            railCenter: Math.round((railBox.left + railBox.width / 2) * 10) / 10,
            railRight: Math.round(railBox.right * 10) / 10,
            markLeft: Math.round(markBox.left * 10) / 10,
            markCenter: Math.round((markBox.left + markBox.width / 2) * 10) / 10,
            titleLeft: titleBox ? Math.round(titleBox.left * 10) / 10 : null,
            titleTruncated: titleNode ? titleNode.scrollWidth > titleNode.clientWidth + 0.5 : null,
            groupTextLeft: groupTextLeft === null ? null : Math.round(groupTextLeft * 10) / 10,
          }
        })
      const codeLead = await leadGeometry()
      expect(codeLead.markCenter).toBe(codeLead.railCenter)
      expect(codeLead.titleLeft).toBe(codeLead.railRight + 18)
      expect(codeLead.titleLeft).toBe(codeLead.groupTextLeft)
      expect(codeLead.titleTruncated).toBe(false)
      // The 50px rail stays pure icon-only: the lit button takes its solid variant and tooltips open to the right.
      expect(await rail.locator('[data-short]').count()).toBe(0)
      expect(await lit()).toEqual(['项目与代码'])
      expect(await rail.locator('.rail-commands svg.latch-glyph-solid').count()).toBe(1)
      await tool('定时任务').focus()
      const tip = page.locator('[role="tooltip"]:popover-open')
      await tip.waitFor()
      expect(await tip.getAttribute('data-side')).toBe('right')
      await page.keyboard.press('Escape')

      const stood = await places()
      await list('Agent 与聊天室').click()
      await strip.getByRole('button', { name: '总览', exact: true }).waitFor()
      expect(await places()).toEqual(stood)
      expect(await lit()).toEqual(['Agent 与聊天室'])
      const agentsLead = await leadGeometry()
      expect(agentsLead.titleLeft).toBe(codeLead.titleLeft)
      expect(agentsLead.titleTruncated).toBe(false)
      expect(
        await strip
          .locator('.sidebar-nav-row svg')
          .first()
          .evaluate(node => Math.round(node.getBoundingClientRect().left * 10) / 10),
      ).toBe(codeLead.titleLeft)
      await save('agents-light')

      // A page with its own button takes the light from the list, which stays the one in the column.
      await tool('定时任务').click()
      await page.locator('.agent-all-schedules').waitFor()
      await expect.poll(lit).toEqual(['定时任务'])
      expect(await list('Agent 与聊天室').getAttribute('aria-checked')).toBe('true')
      await tool('插件市场').click()
      const market = page.getByRole('region', { name: '插件市场', exact: true })
      await market.waitFor()
      await expect.poll(lit).toEqual(['插件市场'])
      expect(await tool('插件市场').getAttribute('aria-current')).toBe('page')
      await page.goBack()
      await market.waitFor({ state: 'hidden' })
      await expect.poll(lit).toEqual(['定时任务'])
      await tool('需要你').click()
      await expect.poll(lit).toEqual(['需要你'])

      // 全部对话 opens from the heading over the chats.
      await showSidebarSpace(page, 'Agent 与聊天室')
      await nav.getByRole('button', { name: '全部对话', exact: true }).filter({ visible: true }).click()
      await page.locator('.agents-page[data-view="topics"]').waitFor()
      await expect.poll(lit).toEqual(['Agent 与聊天室'])

      await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
      await settleShell(page)
      await checkTools()
      expect(await places()).toEqual(stood)
      expect(await divider()).toBeNull()
      expect((await leadGeometry()).markLeft).toBe(codeLead.markLeft)
      await list('项目与代码').hover()
      await page.locator('.work-peek-title').waitFor()
      expect(await page.locator('.work-peek-title').evaluate(node => Number.parseFloat(getComputedStyle(node).paddingLeft))).toBe(18)
      expect(await lit()).toEqual(['项目与代码'])
      await tool('全局看板').hover()
      await page.locator('.work-peek-title').waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
      await settleShell(page)
      await page.emulateMedia({ colorScheme: 'dark' })
      await save('agents-dark')

      await page.setViewportSize({ width: 1024, height: 600 })
      await settleShell(page)
      await checkTools()
      for (const target of ['新建会话', '需要你', '全局看板']) await reachable(tool(target))
      expect(await nav.locator('.rail-commands').evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
      await save('short-dark')
      // The desktop app's smallest window: the rail hides its scrollbar, so nothing may need one.
      await page.setViewportSize({ width: 1024, height: 560 })
      await settleShell(page)
      expect(await nav.locator('.rail-commands').evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
      for (const target of ['新建会话', '插件市场', '设置']) await reachable(tool(target))
      await save('smallest-dark')

      // The pointer resting on another button lights nothing more.
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.emulateMedia({ colorScheme: 'light' })
      await tool('需要你').click()
      await expect.poll(lit).toEqual(['需要你'])
      await tool('定时任务').hover()
      await settleShell(page)
      expect(await lit()).toEqual(['需要你'])
      expect(await rail.locator('.rail-commands svg.latch-glyph-solid').count()).toBe(1)
      await rail.screenshot({ path: `${CONNECTION_SHOTS}/rail-inbox-hover-light.png`, animations: 'disabled' })
      // 全局看板 is a page on the stage like the others: every button stays where it stood, and only it is lit.
      const beside = await places()
      await tool('全局看板').click()
      await page.locator('.board-surface').waitFor()
      await expect.poll(lit).toEqual(['全局看板'])
      expect(await tool('全局看板').getAttribute('aria-current')).toBe('page')
      expect(await rail.locator('.rail-commands svg.latch-glyph-solid').count()).toBe(1)
      expect(await places()).toEqual(beside)
      await checkTools()
    } finally {
      await page.context().close()
    }
  })

  it('keeps the rail and restores the original column after the inbox borrows its place', async () => {
    const page = await open(1440, 900, '入口都在右边')
    try {
      await allData(page)
      const nav = page.locator('#session-navigation')
      const rail = nav.locator('.work-rail')
      const tool = (name: string) => rail.getByRole('button', { name, exact: true })
      const list = (name: string) => rail.getByRole('radio', { name, exact: true })
      const lit = () => rail.locator('[data-lit]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
      const inColumn = () => rail.getByRole('radio', { checked: true }).getAttribute('aria-label')
      const frame = async () => {
        await settleShell(page)
        return page
          .locator('.app-shell')
          .first()
          .evaluate(shell => {
            const side = shell.querySelector('#session-navigation')!.getBoundingClientRect()
            const stage = shell.querySelector('main.workspace')!.getBoundingClientRect()
            return [shell.getAttribute('data-sidebar'), Math.round(side.width), Math.round(stage.left)]
          })
      }
      // The shell says what stands on its stage; a page that is kept mounted under another does not.
      const home = page.locator('.app-shell[data-entry="sessions"][data-start]:not([data-inbox])')
      const agents = page.locator('.app-shell[data-entry="agents"] .agents-page[data-view="home"]')
      const inbox = page.locator('.app-shell[data-inbox]')
      const schedules = page.locator('.agent-all-schedules')
      const input = page.getByRole('textbox', { name: '新会话消息', exact: true })
      await input.fill('换地方时留着的草稿')
      const stood = await frame()
      expect(stood[0]).toBe('open')
      expect(await lit()).toEqual(['项目与代码'])

      // A list's button shows its list and, on the stage, where that list was left: 我的 Agent's home the first time.
      await list('Agent 与聊天室').click()
      await agents.waitFor()
      await home.waitFor({ state: 'hidden' })
      await expect.poll(lit).toEqual(['Agent 与聊天室'])
      expect(await frame()).toEqual(stood)
      // The lit button again changes nothing: the column is shut by its own control, not by the rail.
      await list('Agent 与聊天室').click()
      expect(await frame()).toEqual(stood)
      await agents.waitFor()
      // Back in 项目与代码 the start screen still holds what was typed.
      await list('项目与代码').click()
      await home.waitFor()
      await agents.waitFor({ state: 'hidden' })
      expect(await promptValue(input)).toBe('换地方时留着的草稿')
      await expect.poll(lit).toEqual(['项目与代码'])
      expect(await frame()).toEqual(stood)

      // A page with a button of its own stands beside either list: it changes the stage and leaves the list.
      await tool('定时任务').click()
      await schedules.waitFor()
      await expect.poll(lit).toEqual(['定时任务'])
      expect(await inColumn()).toBe('项目与代码')
      expect(await frame()).toEqual(stood)
      // Neither list keeps it as its own place: 我的 Agent's button leads to its home, not back to 定时任务.
      await list('Agent 与聊天室').click()
      await schedules.waitFor({ state: 'hidden' })
      await agents.waitFor()
      await expect.poll(lit).toEqual(['Agent 与聊天室'])
      await tool('需要你').click()
      await inbox.waitFor()
      await expect.poll(lit).toEqual(['需要你'])
      expect(await inColumn()).toBe('Agent 与聊天室')
      expect(await frame()).toEqual(['collapsed', 50, 50])
      await list('Agent 与聊天室').click()
      await inbox.waitFor({ state: 'hidden' })
      await agents.waitFor()
      expect(await frame()).toEqual(stood)
      await expect.poll(lit).toEqual(['Agent 与聊天室'])
      // From 需要你, 项目与代码 is still where it was left, with its draft.
      await tool('需要你').click()
      await inbox.waitFor()
      await list('项目与代码').click()
      await inbox.waitFor({ state: 'hidden' })
      await home.waitFor()
      expect(await promptValue(input)).toBe('换地方时留着的草稿')
      await expect.poll(lit).toEqual(['项目与代码'])
      expect(await frame()).toEqual(stood)

      // A shut column opens for the list that is asked for; a page leaves it shut.
      await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
      await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
      await page.mouse.move(700, 350)
      await tool('定时任务').click()
      await schedules.waitFor()
      expect((await frame())[0]).toBe('collapsed')
      await list('Agent 与聊天室').click()
      await agents.waitFor()
      await schedules.waitFor({ state: 'hidden' })
      await page.locator('.app-shell[data-sidebar="open"]').waitFor()
      expect(await frame()).toEqual(stood)
    } finally {
      await page.context().close()
    }
  })

  it('lights one button on the tablet rail: the list in its drawer, or the page on stage', async () => {
    const page = await open(768, 1024, '平板导轨')
    try {
      await allData(page)
      const rail = page.locator('.workbench-tablet-rail')
      const lit = () => rail.locator('[data-lit]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
      const save = async (name: string) => {
        await mkdir(CONNECTION_SHOTS, { recursive: true })
        await settleShell(page)
        await page.mouse.move(500, 700)
        await rail.screenshot({ path: `${CONNECTION_SHOTS}/tablet-rail-${name}.png`, animations: 'disabled' })
      }
      await rail.getByRole('button', { name: '插件市场', exact: true }).waitFor()
      expect(await lit()).toEqual(['打开会话列表'])
      await save('code-light')

      await rail.getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
      const drawer = page.getByRole('dialog', { name: '会话导航', exact: true })
      await drawer.waitFor()
      expect(await lit()).toEqual(['Agent 与聊天室'])
      await drawer.getByRole('button', { name: '关闭会话列表', exact: true }).click()
      await drawer.waitFor({ state: 'hidden' })

      await rail.getByRole('button', { name: '插件市场', exact: true }).click()
      await page.getByRole('region', { name: '插件市场', exact: true }).waitFor()
      await expect.poll(lit).toEqual(['插件市场'])
      await save('market-light')
      await page.emulateMedia({ colorScheme: 'dark' })
      await save('market-dark')
      await noHorizontalOverflow(page)

      // The desktop app's smallest window is this wide and 560 tall: every button of the rail still fits.
      await page.setViewportSize({ width: 768, height: 560 })
      await settleShell(page)
      expect(await rail.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
      const fits = await rail.evaluate(el => {
        const frame = el.getBoundingClientRect()
        return [...el.querySelectorAll('button')].every(node => {
          const rect = node.getBoundingClientRect()
          return rect.top >= frame.top && rect.bottom <= frame.bottom
        })
      })
      expect(fits).toBe(true)
      await save('smallest-dark')

      // 全局看板 stands beside the rail as 插件市场 does.
      await rail.getByRole('button', { name: '全局看板', exact: true }).click()
      await page.locator('.board-surface').waitFor()
      await expect.poll(lit).toEqual(['全局看板'])
      await reachable(rail.getByRole('button', { name: '插件市场', exact: true }))
    } finally {
      await page.context().close()
    }
  })

  describe('全局看板 beside a rail', () => {
    /** What a place of the rail must leave where it stands: the rail, the column and the title row's first controls. */
    const frameOf = async (page: Page) => {
      await settleShell(page)
      return page
        .locator('.app-shell')
        .first()
        .evaluate(shell => {
          const at = (node: Element) => {
            const { left, top, width, height } = node.getBoundingClientRect()
            return [left, top, width, height].map(Math.round)
          }
          const lead = [...shell.querySelectorAll('.titlebar-lead :is(.brand-mark, .titlebar-wordmark-text, button)')]
          const list = shell.querySelector('#session-navigation .session-list')
          return {
            column: shell.getAttribute('data-sidebar'),
            sidebar: at(shell.querySelector('#session-navigation')!),
            rail: [...shell.querySelectorAll('.work-rail button, .workbench-tablet-rail button')].map(at),
            rows: [...shell.querySelectorAll('#session-navigation .session-list :is([data-task-id], .shelf-head)')].map(at),
            scroll: list?.scrollTop,
            lead: lead.map(node => [node.getAttribute('aria-label') ?? node.textContent, ...at(node)]),
            bell: at(shell.querySelector('.titlebar-views button[aria-label^="通知"]')!),
          }
        })
    }
    const litIn = (rail: Locator) => () =>
      rail.locator('[data-lit]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
    const inBoard = (page: Page) =>
      page.locator('.board-surface').evaluate(board => {
        const { left, right, top } = board.getBoundingClientRect()
        const columns = [...board.querySelectorAll('.work-board-column')].map(node => node.getBoundingClientRect())
        return {
          left: Math.round(left),
          top: Math.round(top),
          width: Math.round(right - left),
          columns: columns.map(rect => Math.round(rect.width)),
          clipped: columns.some(rect => rect.left < left || rect.right > right + 1),
        }
      })
    const save = async (page: Page, size: string, schemes: readonly ('light' | 'dark')[]) => {
      await mkdir(CONNECTION_SHOTS, { recursive: true })
      for (const colorScheme of schemes) {
        await page.emulateMedia({ colorScheme })
        await settleShell(page)
        await page.mouse.move(700, 350)
        await page.screenshot({ path: `${CONNECTION_SHOTS}/board-stage-${size}-${colorScheme}.png`, animations: 'disabled' })
      }
      await page.emulateMedia({ colorScheme: 'light' })
    }

    it('changes the stage and nothing around it, and leaves for any place that is asked for', async () => {
      const title = '看板旁的会话'
      const { sessionId } = await host.host.bridge.createTask({ prompt: title, requestId: randomUUID(), mode: 'agent' })
      const page = await open(1440, 900, '看板在舞台上', true)
      try {
        await allData(page)
        const nav = page.locator('#session-navigation')
        const rail = nav.locator('.work-rail')
        const tool = (name: string) => rail.getByRole('button', { name, exact: true })
        const list = (name: string) => rail.getByRole('radio', { name, exact: true })
        const lit = litIn(rail)
        const board = page.locator('.board-surface')
        const shell = page.locator('.app-shell').first()
        const enter = async () => {
          await tool('全局看板').click()
          await board.waitFor()
          await expect.poll(lit).toEqual(['全局看板'])
        }
        const left = async () => {
          await board.waitFor({ state: 'hidden' })
          expect(await shell.getAttribute('data-view')).toBe('chat')
        }
        const row = nav.locator(`[data-task-id="${sessionId}"]`).first()
        await row.waitFor()
        const stood = await frameOf(page)
        await tool('全局看板').focus()
        await page.keyboard.press('Enter')
        await board.waitFor()
        await expect.poll(lit).toEqual(['全局看板'])
        expect(await frameOf(page)).toEqual(stood)
        expect(await page.locator('.shell-view-switch').count()).toBe(0)
        expect(await tool('全局看板').evaluate(node => node === document.activeElement)).toBe(true)
        // The button again stays; the view's key goes back to what was under it, and the focus keeps its button.
        await tool('全局看板').click()
        expect(await board.isVisible()).toBe(true)
        await page.keyboard.press('Alt+Shift+KeyL')
        await left()
        await expect.poll(lit).toEqual(['项目与代码'])
        expect(await frameOf(page)).toEqual(stood)
        expect(await tool('全局看板').evaluate(node => node === document.activeElement)).toBe(true)

        // The column beside it is live: it shuts and opens by its own control and by the key.
        await enter()
        await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
        await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
        await page.mouse.move(700, 350)
        await settleShell(page)
        await list('项目与代码').hover()
        await page.locator('.work-peek-title').waitFor()
        expect(await lit()).toEqual(['全局看板'])
        await page.mouse.move(900, 350)
        await page.locator('.work-peek-title').waitFor({ state: 'hidden' })
        await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
        await page.locator('.app-shell[data-sidebar="open"]').waitFor()
        expect(await board.isVisible()).toBe(true)
        const handle = (await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).boundingBox())!
        await page.mouse.move(handle.x + handle.width / 2, 300)
        await page.mouse.down()
        await page.mouse.move(handle.x + handle.width / 2 + 40, 300, { steps: 4 })
        await page.mouse.up()
        await settleShell(page)
        expect((await inBoard(page)).left).toBe(stood.sidebar[2]! + 40)
        await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).dblclick()
        await expect.poll(async () => (await frameOf(page)).sidebar).toEqual(stood.sidebar)

        // 新建 on the board uses the page under it: no row and no list beside it moves, open or closed again.
        const beside = await frameOf(page)
        await page.locator('body').click({ position: { x: 900, y: 880 } })
        await page.keyboard.press('Alt+n')
        const start = page.getByRole('dialog').filter({ has: page.getByRole('textbox', { name: '新会话消息', exact: true }) })
        await start.waitFor()
        expect(await frameOf(page)).toEqual(beside)
        await page.keyboard.press('Escape')
        await start.waitFor({ state: 'hidden' })
        expect(await board.isVisible()).toBe(true)
        expect(await frameOf(page)).toEqual(beside)

        // A session's row opens it, the one already open under the board too.
        await row.click()
        await left()
        const heading = page.locator('main.workspace .topbar').getByText(title, { exact: true }).first()
        await heading.waitFor()
        await enter()
        expect(await row.getAttribute('aria-current')).toBeNull()
        await row.click()
        await left()
        await heading.waitFor()

        // The lists' buttons, the pages' and the rail's 新建会话 each put their own place in its stead.
        await enter()
        await list('项目与代码').click()
        await left()
        await heading.waitFor()
        await expect.poll(lit).toEqual(['项目与代码'])
        await enter()
        await list('Agent 与聊天室').click()
        await left()
        await page.locator('.app-shell[data-entry="agents"] .agents-page[data-view="home"]').waitFor()
        await enter()
        expect(await rail.getByRole('radio', { checked: true }).getAttribute('aria-label')).toBe('Agent 与聊天室')
        await nav.getByRole('button', { name: '总览', exact: true }).click()
        await left()
        await enter()
        await nav.locator('.space-agent[data-agent-id]').first().click()
        await left()
        await page.locator('.agents-page:not([data-view="home"])').waitFor()
        for (const [name, there] of [
          ['需要你', '.app-shell[data-inbox]'],
          ['定时任务', '.agent-all-schedules'],
        ] as const) {
          await enter()
          await tool(name).click()
          await page.locator(there).waitFor()
          await left()
          await expect.poll(lit).toEqual([name])
        }
        await enter()
        await tool('插件市场').click()
        await page.getByRole('region', { name: '插件市场', exact: true }).waitFor()
        await expect.poll(lit).toEqual(['插件市场'])
        await enter()
        await tool('新建会话').click()
        await left()
        await homeInput(page).waitFor()
        await expect.poll(() => homeInput(page).evaluate(input => input === document.activeElement)).toBe(true)
        await expect.poll(lit).toEqual(['项目与代码'])

        // Focus that stood on the board has nowhere to stay when it goes: the page in front takes it.
        await enter()
        await board.locator('button').filter({ visible: true }).first().focus()
        await page.keyboard.press('Alt+Shift+KeyL')
        await left()
        expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true)
      } finally {
        await page.context().close()
      }
    })

    it('keeps its columns whole beside the open list at the usual, the smallest and a tablet window', async () => {
      const page = await open(1440, 900, '看板的宽度', true)
      const measured: Record<string, Awaited<ReturnType<typeof inBoard>>> = {}
      try {
        const rail = page.locator('.work-rail, .workbench-tablet-rail')
        await rail.getByRole('button', { name: '全局看板', exact: true }).click()
        for (const [width, height, schemes] of [
          [1440, 900, ['light', 'dark']],
          [1024, 560, ['light', 'dark']],
          [768, 1024, ['light']],
        ] as const) {
          await page.setViewportSize({ width, height })
          await settleShell(page)
          await page.locator('.work-board-column').first().waitFor()
          const seen = await inBoard(page)
          measured[`${width}x${height}`] = seen
          expect(seen.clipped).toBe(false)
          expect(seen.columns).toHaveLength(5)
          // Five in a row at the usual window, two by two below it.
          expect(new Set(seen.columns.slice(0, 4)).size).toBe(1)
          for (const column of seen.columns) expect(column).toBeGreaterThanOrEqual(width === 1440 ? 204 : 240)
          expect(seen.columns.at(-1)! > seen.columns[0]!).toBe(width !== 1440)
          await noHorizontalOverflow(page, page.locator('.board-surface'))
          await save(page, `${width}x${height}`, schemes)
        }
        await writeFile(`${CONNECTION_SHOTS}/board-stage.json`, JSON.stringify(measured, null, 2) + '\n')
      } finally {
        await page.context().close()
      }
    })

    it('covers the window where no rail stands, its list and its switch as they were', async () => {
      const page = await open(1280, 800, '看板占满窗口', false, 'classic')
      try {
        const nav = page.locator('#session-navigation')
        await nav.getByRole('button', { name: '全局看板', exact: true }).click()
        await page.locator('.board-surface').waitFor()
        await settleShell(page)
        expect(await box(page, '.board-surface')).toMatchObject({ left: 0, top: 52, width: 1280 })
        expect(await nav.isVisible()).toBe(false)
        const back = page.locator('.titlebar-lead .shell-view-switch').getByRole('radio', { name: '对话', exact: true })
        await back.click()
        await page.locator('.board-surface').waitFor({ state: 'hidden' })
        expect(await nav.isVisible()).toBe(true)
        await noHorizontalOverflow(page)
      } finally {
        await page.context().close()
      }
    })

    it('keeps a tablet’s icons and its drawer at work', async () => {
      const page = await open(768, 1024, '平板看板', true)
      try {
        await allData(page)
        const rail = page.locator('.workbench-tablet-rail')
        const lit = litIn(rail)
        const board = page.locator('.board-surface')
        const press = (name: string) => rail.getByRole('button', { name, exact: true }).click()
        const stood = (await frameOf(page)).rail
        await press('全局看板')
        await board.waitFor()
        await expect.poll(lit).toEqual(['全局看板'])
        expect((await frameOf(page)).rail).toEqual(stood)
        expect(await page.locator('.shell-view-switch').count()).toBe(0)
        expect((await inBoard(page)).left).toBe(60)
        await press('打开会话列表')
        const drawer = page.getByRole('dialog', { name: '会话导航', exact: true })
        await drawer.waitFor()
        expect(await board.evaluate(node => (node as HTMLElement).inert)).toBe(true)
        await drawer.locator('[data-task-id]').first().click()
        await board.waitFor({ state: 'hidden' })
        await drawer.waitFor({ state: 'hidden' })
        await press('全局看板')
        await board.waitFor()
        await press('需要你')
        await page.locator('.app-shell[data-inbox]').waitFor()
        await expect.poll(lit).toEqual(['需要你'])
        await press('全局看板')
        await press('新建会话')
        await homeInput(page).waitFor()
      } finally {
        await page.context().close()
      }
    })
  })

  it('keeps global commands fixed while browsing either list in the classic layout', async () => {
    const page = await open(1440, 900, '经典侧栏', false, 'classic')
    await allData(page)
    const top = page.locator('#session-navigation')
    const rowLabels = () =>
      top.locator('.sidebar-nav-row').evaluateAll(elements =>
        elements.map(element =>
          [...element.childNodes]
            .filter(
              node =>
                !(
                  node instanceof HTMLElement
                  && (node.classList.contains('ui-button-keys') || node.classList.contains('work-inbox-count'))
                ),
            )
            .map(node => node.textContent ?? '')
            .join('')
            .trim(),
        ),
      )

    const commands = ['新会话', '搜索', '需要你', '全局看板']
    const pages = ['定时任务', '插件市场']
    const positions = async () => {
      const tools = await box(page, '#session-navigation .sidebar-quick')
      const list = await box(page, '#session-navigation .sidebar-space-pane:not([hidden])')
      const switcher = await box(page, '#session-navigation .space-switch')
      expect(switcher.top + switcher.height).toBeLessThanOrEqual(list.top + 1)
      expect(list.top + list.height).toBeLessThanOrEqual(tools.top + 1)
      return switcher.top
    }
    const switchTop = await positions()
    expect(await rowLabels()).toEqual([...commands, ...pages])
    const codeHeight = (await box(page, '#session-navigation .sidebar-top')).height
    const codeSearchTop = (await box(page, '#session-navigation .sidebar-top [aria-label="搜索"]')).top

    // The list changes without moving the commands or changing the stage.
    const codeRadio = top.getByRole('radio', { name: '项目与代码', exact: true })
    const agentsRadio = top.getByRole('radio', { name: 'Agent 与聊天室', exact: true })
    await agentsRadio.click()
    expect(await rowLabels()).toEqual([...commands, '总览', ...pages])
    expect(await positions()).toBe(switchTop)
    expect((await box(page, '#session-navigation .sidebar-top')).height).toBe(codeHeight)
    expect((await box(page, '#session-navigation .sidebar-top [aria-label="搜索"]')).top).toBe(codeSearchTop)

    // Time a warm list change.
    await codeRadio.click()
    const switchStarted = await page.evaluate(() => performance.now())
    await agentsRadio.click()
    await top.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).waitFor()
    const switchMs = await page.evaluate(start => performance.now() - start, switchStarted)
    // A shared runner's clock says nothing about it.
    if (!process.env.CI) expect(switchMs).toBeLessThan(150)

    const market = sidebarPlace(page, '插件市场')
    await market.click()
    await page.getByRole('region', { name: '插件市场', exact: true }).waitFor()
    expect(await market.getAttribute('aria-current')).toBe('page')
    await page.goBack()
    await page.getByRole('region', { name: '插件市场', exact: true }).waitFor({ state: 'hidden' })
    await top.getByRole('button', { name: '全部对话', exact: true }).filter({ visible: true }).click()
    await page.locator('.agents-page[data-view="topics"]').waitFor()

    // The tablet's rail holds both pages, so its drawer does not repeat them.
    await page.setViewportSize({ width: 768, height: 1024 })
    await page.keyboard.press('Meta+Shift+Digit1')
    const tablet = page.locator('.workbench-tablet-rail')
    for (const name of pages) await reachable(tablet.getByRole('button', { name, exact: true }))
    await page.getByRole('button', { name: '打开会话列表', exact: true }).click()
    await page.locator('#session-navigation.is-open').waitFor()
    expect(await rowLabels()).toEqual(commands)
    await page.context().close()
  })

  it('keeps focus in the composer entered on the first frame after a space shortcut', async () => {
    const page = await open(1440, 900, '切换后直接输入')
    try {
      await allData(page)
      await homeInput(page).waitFor()
      await page.keyboard.press('Meta+Shift+Digit2')
      await page.locator('.sidebar-body[data-space="agents"]').waitFor()
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-space-primary'))).toBe(true)
      // Move focus on the first frame of the destination, without depending on how quickly Playwright dispatches clicks.
      await page.evaluate(() => {
        window.addEventListener(
          'keydown',
          function focusEditor(event) {
            if (event.code !== 'Digit1') return
            window.removeEventListener('keydown', focusEditor, true)
            requestAnimationFrame(() => {
              const input = document.querySelector<HTMLElement>('.workbench-home [role="textbox"]')
              input?.focus()
              if (input && document.activeElement === input) input.setAttribute('data-entered-editor', '')
            })
          },
          true,
        )
      })
      await page.keyboard.press('Meta+Shift+Digit1')
      await page.locator('[data-entered-editor]').waitFor()
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      expect(await homeInput(page).evaluate(input => document.activeElement === input)).toBe(true)
      await page.keyboard.type('work')
      expect(await promptValue(homeInput(page))).toBe('work')
    } finally {
      await page.context().close()
    }
  })

  it('does not take focus back from an editor entered on the first frame after a space shortcut', async () => {
    const { sessionId } = await host.host.bridge.createTask({ prompt: '切换后继续输入', mode: 'chat', requestId: randomUUID() })
    const page = await open(1440, 900, '切换输入焦点')
    try {
      await allData(page)
      await openSession(page, sessionId)
      const field = page.locator('main.workspace .composer-stack .cm-content:visible').first()
      await field.waitFor()
      await page.keyboard.press('Meta+Shift+Digit2')
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-space-primary'))).toBe(true)
      // Enter the field before the delayed navigation fallback. No polling or key delay may hide this race.
      await page.evaluate(() => {
        const enter = (event: KeyboardEvent) => {
          if (event.code !== 'Digit1') return
          window.removeEventListener('keydown', enter, true)
          requestAnimationFrame(() => {
            const editor = Array.from(document.querySelectorAll<HTMLElement>('main.workspace .composer-stack .cm-content')).find(
              node => node.checkVisibility() && !node.closest('[inert]') && node.isContentEditable,
            )
            editor?.focus()
            if (editor && editor === document.activeElement) editor.dataset.focusedOnSwitch = ''
          })
        }
        window.addEventListener('keydown', enter, true)
      })
      await page.keyboard.press('Meta+Shift+Digit1')
      await field.waitFor()
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      expect(await field.getAttribute('data-focused-on-switch')).toBe('')
      expect(await field.evaluate(node => node === document.activeElement)).toBe(true)
      await page.keyboard.type('keep typing')
      await expect.poll(() => promptValue(field)).toBe('keep typing')
    } finally {
      await page.context().close()
    }
  })

  it('opens the implemented schedule page and keeps it out of settings sections', async () => {
    const page = await open(1440, 900, '壳层没有空页')
    await allData(page)
    const sidebar = page.locator('#session-navigation')
    await sidebar.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).click()
    await sidebarPlace(page, '定时任务').click()
    const schedules = page.locator('.agent-all-schedules')
    await schedules.waitFor()
    await schedules.getByRole('region', { name: '通用', exact: true }).getByText('没有定时任务', { exact: true }).waitFor()
    const box = await schedules.boundingBox()
    expect(box?.width).toBeGreaterThan(200)
    expect(box!.x + box!.width).toBeLessThanOrEqual(1440)
    await page.screenshot({ path: 'test-results/schedule-after-1440.png', animations: 'disabled' })
    await openEntry(page, '设置')
    const settings = page.locator('.settings-overlay:modal')
    await settings.getByRole('tab', { name: '通用', exact: true }).waitFor()
    expect(await settings.getByRole('tab', { name: 'Agent', exact: true }).count()).toBe(0)
    expect(await settings.getByRole('tab', { name: '定时任务', exact: true }).count()).toBe(0)
    await openSessions(page)
    await page.locator('.agents-page[data-view="schedules"]').waitFor()
    expect(await page.locator('.app-shell').getAttribute('data-entry')).toBe('agents')
    await page.context().close()
  })

  it('goes back within 设置 on a phone', async () => {
    const page = await open(390, 844, '壳层手机返回', true)
    await allData(page)
    const tabs = page.getByRole('navigation', { name: '主导航', exact: true })
    await tabs.getByRole('button', { name: '设置', exact: true }).click()
    await page.locator('.settings-page[data-entry="settings"] .settings-layout[data-level="root"]').waitFor()
    await page.getByRole('tab', { name: '关于', exact: true }).click()
    await page.locator('.settings-layout[data-level="section"]').waitFor()
    await page.locator('.settings-page').getByRole('button', { name: '返回', exact: true }).click()
    await page.locator('.settings-page[data-entry="settings"] .settings-layout[data-level="root"]').waitFor()
    await page.context().close()
  })

  describe('over a page entry', () => {
    async function openOnSettings(width: number, name: string): Promise<Page> {
      const { sessionId } = await host.host.bridge.createTask({ prompt: `${name} 的会话`, requestId: randomUUID(), mode: 'agent' })
      const page = await open(width, 900, name, true)
      if (width >= 1024) await page.locator(`[data-task-id="${sessionId}"]`).first().click()
      await openEntry(page, '设置')
      await page.locator('.settings-page').waitFor()
      return page
    }
    const findBar = (page: Page) => page.getByRole('search', { name: '会话内查找', exact: true })

    it('leaves the hidden session alone: its shortcuts do nothing and the page stays', async () => {
      const page = await openOnSettings(1440, '壳层快捷键')
      const selected = () => page.locator('#session-navigation [aria-current="true"], #session-navigation [aria-current="page"]').count()
      const before = await selected()
      const panelBefore = await page.locator('.app-shell').getAttribute('data-inspector')
      const findKey = await page.evaluateHandle(() => ({
        prevented: new Promise<boolean>(done => {
          const onFind = (event: KeyboardEvent) => {
            if (!event.ctrlKey || event.code !== 'KeyF') return
            window.removeEventListener('keydown', onFind)
            setTimeout(() => done(event.defaultPrevented))
          }
          window.addEventListener('keydown', onFind)
        }),
      }))
      await page.keyboard.press('Control+F')
      const prevented = await findKey.evaluate(result => result.prevented)
      await findKey.dispose()
      expect(prevented).toBe(false)
      for (const keys of ['Alt+]', 'Alt+Shift+B', 'Alt+Shift+E', 'Alt+P', 'Alt+W', 'Alt+L']) {
        await page.keyboard.press(keys)
        await page.locator('.settings-page').waitFor()
      }
      expect(await page.locator('dialog[open]').count()).toBe(1)
      expect(await page.locator('.app-shell').getAttribute('data-inspector')).toBe(panelBefore)
      expect(await selected()).toBe(before)
      await openSessions(page)
      expect(await findBar(page).count()).toBe(0)
      expect(await page.locator('.app-shell').getAttribute('data-inspector')).toBe(panelBefore)
      await page.context().close()
    })

    it('holds workbench shortcuts inside settings until it closes', async () => {
      const page = await openOnSettings(1440, '壳层快捷键入口')
      await page.keyboard.press('Alt+Digit4')
      await page.keyboard.press('Alt+KeyN')
      await page.locator('.settings-page[data-entry="settings"]').waitFor()
      expect(await page.locator('.workbench-home').count()).toBe(0)
      await page.keyboard.press('Escape')
      await page.locator('.settings-page').waitFor({ state: 'detached' })
      await page.keyboard.press('Alt+KeyN')
      // 新会话 is the home with its input focused; the session stays open under it.
      await page.locator('.workbench-home').waitFor()
      await expect.poll(() => homeInput(page).evaluate(element => element === document.activeElement)).toBe(true)
      expect(await page.locator('main.workspace').getAttribute('class')).toContain('has-task')
      expect(await page.locator('main.workspace').getAttribute('inert')).toBe('')
      await page.context().close()
    })

    it('keeps the palette behind settings and restores its shortcut after closing', async () => {
      const page = await openOnSettings(1440, '壳层面板')
      const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
      await page.keyboard.press('Control+K')
      expect(await palette.count()).toBe(0)
      await openSessions(page)
      const run = async (label: string) => {
        await page.keyboard.press('Control+K')
        const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
        await palette.getByRole('searchbox').fill(label)
        await palette.getByRole('option', { name: label }).first().click()
      }
      await run('在当前会话中查找')
      await page.locator('.settings-page').waitFor({ state: 'detached' })
      await findBar(page).waitFor()
      await findBar(page).getByRole('button', { name: '关闭查找' }).click()
      await page.context().close()
    })

    it('opens no drawer on a tablet, where the page has no session list to show', async () => {
      const page = await openOnSettings(800, '壳层平板页面')
      await page.keyboard.press('Alt+KeyB')
      await settleShell(page)
      expect(await page.locator('.drawer-backdrop').count()).toBe(0)
      await page.getByRole('tab', { name: '通用', exact: true }).click()
      await page.context().close()
    })

    it('shows the sent Home message while an older reading session stays retained', async () => {
      const page = await open(1440, 900, '首页已发消息')
      const { sessionId } = await host.host.bridge.createTask({ prompt: '保留阅读的会话', requestId: randomUUID(), mode: 'agent' })
      await page.locator(`[data-task-id="${sessionId}"]`).first().click()
      await page.locator('.transcript-content').waitFor()
      await page.locator('#session-navigation [data-space-primary]').click()
      let release: () => void = () => {}
      const held = new Promise<void>(done => {
        release = done
      })
      let starts = 0
      await page.route(
        url => url.pathname.endsWith('/tasks'),
        async route => {
          if (route.request().method() === 'POST') {
            starts++
            await held
          }
          await route.continue()
        },
      )
      const prompt = '从首页发送的新消息'
      await page.locator('.workbench-home').getByRole('textbox', { name: '新会话消息', exact: true }).fill(prompt)
      await page.locator('.workbench-home').getByRole('button', { name: '发送', exact: true }).click()
      const pending = page.locator('main.workspace[data-pending-start]:not([inert])')
      await pending.locator('.transcript .sending-message').getByText(prompt, { exact: true }).waitFor()
      expect(await pending.locator('.transcript').getByText('保留阅读的会话', { exact: true }).count()).toBe(0)
      expect(await page.locator('.workbench-home').count()).toBe(0)
      expect(starts).toBe(1)
      const created = page.waitForResponse(response => response.url().endsWith('/tasks') && response.request().method() === 'POST')
      release()
      await created
      await page.locator('main.workspace:not([inert]) .user-bubble').getByText(prompt, { exact: true }).waitFor()
      await page.locator('.sending-message').waitFor({ state: 'detached' })
      expect(starts).toBe(1)
      await page.context().close()
    })

    it('keeps focus on the workspace without a transcript focus ring when starting from Home with Enter', async () => {
      const page = await open(1440, 900, '首页回车聚焦')
      let release: () => void = () => {}
      const held = new Promise<void>(done => {
        release = done
      })
      await page.route(
        url => url.pathname.endsWith('/tasks'),
        async route => {
          if (route.request().method() === 'POST') await held
          await route.continue()
        },
      )
      const prompt = '第一次回车发送的消息'
      const input = page.locator('.workbench-home').getByRole('textbox', { name: '新会话消息', exact: true })
      await input.click()
      await input.fill(prompt)
      await page.keyboard.press('Enter')
      const pending = page.locator('main.workspace[data-pending-start]:not([inert])')
      await pending.locator('.transcript .sending-message').getByText(prompt, { exact: true }).waitFor()
      const state = await pending.evaluate(workspace => {
        const transcript = workspace.querySelector<HTMLElement>('.transcript')!
        const active = document.activeElement as HTMLElement | null
        return {
          focusedWorkspace: active === workspace,
          workspaceOutline: active ? getComputedStyle(active).outlineStyle : null,
          transcriptFocused: active === transcript,
          transcriptFocusVisible: transcript.matches(':focus-visible'),
          transcriptOutline: getComputedStyle(transcript).outlineStyle,
        }
      })
      expect(state).toEqual({
        focusedWorkspace: true,
        workspaceOutline: 'none',
        transcriptFocused: false,
        transcriptFocusVisible: false,
        transcriptOutline: 'none',
      })
      const created = page.waitForResponse(response => response.url().endsWith('/tasks') && response.request().method() === 'POST')
      release()
      await created
      await page.locator('main.workspace:not([inert]) .user-bubble').getByText(prompt, { exact: true }).waitFor()
      await page.locator('.sending-message').waitFor({ state: 'detached' })
      expect(
        await page.locator('main.workspace:not([inert]) .transcript').evaluate(transcript => ({
          focusVisible: transcript.matches(':focus-visible'),
          outline: getComputedStyle(transcript).outlineStyle,
        })),
      ).toEqual({ focusVisible: false, outline: 'none' })
      await page.context().close()
    })

    it('opens the accepted conversation when the person returned to the same pending Home input', async () => {
      const page = await open(1440, 900, '壳层回到待发送首页')
      let release: () => void = () => {}
      const held = new Promise<void>(done => {
        release = done
      })
      await page.route(
        url => url.pathname.endsWith('/tasks'),
        async route => {
          if (route.request().method() === 'POST') await held
          await route.continue()
        },
      )
      const input = page.getByRole('textbox', { name: '新会话消息', exact: true })
      await input.fill('回到原输入后接收结果')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await openEntry(page, '设置')
      await openSessions(page)
      const pending = page.locator('main.workspace[data-pending-start]:not([inert])')
      await pending.locator('.sending-message').waitFor()
      expect(await pending.locator('form.composer:not([hidden]) .composer-input [role="textbox"]').isDisabled()).toBe(true)
      const created = page.waitForResponse(response => response.url().endsWith('/tasks') && response.request().method() === 'POST')
      release()
      await created
      await page.locator('main.workspace:not([inert]) .transcript-content').waitFor()
      await page.locator('main.workspace .topbar-title-button', { hasText: '回到原输入后接收结果' }).waitFor()
      await page.locator('#session-navigation [data-space-primary]').click()
      expect(await promptValue(input)).toBe('')
      await page.context().close()
    })

    it.each(['settings', 'board'] as const)('stays on %s when a send settles after the person moved there', async destination => {
      const page = await open(1440, 900, `壳层发送 ${destination}`)
      let release: () => void = () => {}
      const held = new Promise<void>(done => {
        release = done
      })
      await page.route(
        url => url.pathname.endsWith('/tasks'),
        async route => {
          if (route.request().method() === 'POST') await held
          await route.continue()
        },
      )
      const prompt = `晚些才回来的消息 ${destination}`
      await page.getByRole('textbox', { name: '新会话消息', exact: true }).fill(prompt)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      if (destination === 'settings') await openEntry(page, '设置')
      else await switchView(page, 'board')
      const destinationPage = page.locator(destination === 'settings' ? '.settings-page' : '.board-surface')
      await destinationPage.waitFor()
      const created = page.waitForResponse(response => response.url().endsWith('/tasks') && response.request().method() === 'POST')
      release()
      await created
      await page.locator('[data-task-id]').first().waitFor({ state: 'attached' })
      await settleShell(page)
      await destinationPage.waitFor()
      if (destination === 'settings') {
        await page.locator('.settings-overlay:modal').waitFor()
        await openSessions(page)
        await page.locator('main.workspace .user-bubble').getByText(prompt, { exact: true }).waitFor()
      } else {
        // The accepted session is the one 对话 comes back to.
        expect(await page.locator('.app-shell').getAttribute('data-view')).toBe('board')
        await switchView(page, 'chat')
        await page.locator('main.workspace .user-bubble').getByText(prompt, { exact: true }).waitFor()
      }
      await page.context().close()
    })
  })

  // docs/DESIGN.md (区域划分): the panel narrows itself to leave the conversation 440px, and floats over it only where
  // even 360px will not fit beside it.
  it.skipIf(!MAC_HOST)(
    'classic navigation narrows a panel dragged wider to keep the conversation, and floats it only where it cannot fit',
    async () => {
      const page = await open(1200, 850, '壳层面板拖动', false, 'classic')
      await allData(page)
      await writeFile(resolve(host.workspaceRoot, '验收文档.txt'), '面板验收文件\n')
      const { sessionId } = await host.host.bridge.createTask({ prompt: '面板拖动的会话', requestId: randomUUID(), mode: 'agent' })
      await page.locator(`[data-task-id="${sessionId}"]`).first().click()
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBeNull()
      await page.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true }).click()
      await page.locator('.app-shell[data-inspector="open"]').waitFor()
      await settleShell(page)
      // An opened empty panel is a 400px column; drag it wider through its real handle than the conversation can give.
      const initialHandle = page.getByRole('separator', { name: '调整侧边面板宽度', exact: true })
      const divider = () => page.locator('.inspector-column-inner').evaluate(element => getComputedStyle(element).borderInlineStartWidth)
      const highlight = () => initialHandle.evaluate(element => getComputedStyle(element, '::after').opacity)
      expect(await divider()).toBe('1px')
      await expect.poll(highlight).toBe('0')
      await initialHandle.hover()
      await expect.poll(highlight).toBe('1')
      await page.mouse.move(0, 0)
      await expect.poll(highlight).toBe('0')
      expect(await initialHandle.getAttribute('aria-valuenow')).toBe('400')
      const initialEdge = (await initialHandle.boundingBox())!
      expect(Math.round(initialEdge.x + initialEdge.width / 2)).toBe(800)
      const initialY = initialEdge.y + initialEdge.height / 2
      await initialHandle.focus()
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => initialHandle.getAttribute('aria-valuenow')).toBe('392')
      await expect.poll(highlight).toBe('1')
      await page.keyboard.press('ArrowLeft')
      await expect.poll(() => initialHandle.getAttribute('aria-valuenow')).toBe('400')
      await settleShell(page)
      await page.mouse.move(initialEdge.x + initialEdge.width / 2, initialY)
      await page.mouse.down()
      expect(await initialHandle.getAttribute('data-dragging')).not.toBeNull()
      await expect.poll(highlight).toBe('1')
      await page.mouse.move(1200 - 520, initialY, { steps: 4 })
      await page.mouse.up()
      await settleShell(page)
      // 1200 less the 264 sidebar and the conversation's 440 leaves 496.
      expect({
        width: await initialHandle.getAttribute('aria-valuenow'),
        placement: await page.locator('.app-shell').getAttribute('data-inspector'),
        sidebar: await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).getAttribute('aria-valuenow'),
      }).toEqual({ width: '496', placement: 'open', sidebar: '264' })
      expect((await box(page, 'main.workspace')).width).toBe(440)
      expect(await divider()).toBe('1px')
      // Narrower than the rail, 360 and 440 together: the open panel floats over the conversation, with no divider.
      await page.setViewportSize({ width: 800, height: 850 })
      await page.locator('.app-shell[data-inspector="sheet"]').waitFor()
      await settleShell(page)
      expect(await divider()).toBe('0px')
      // Wide again, it stands beside the conversation once more.
      await page.setViewportSize({ width: 1200, height: 850 })
      await page.locator('.app-shell[data-inspector="open"]').waitFor()
      await settleShell(page)
      expect((await box(page, '.inspector-column')).width).toBeGreaterThanOrEqual(399)
      const output = 'test-results/session-title-icon'
      await mkdir(output, { recursive: true })
      await page.mouse.move(0, 0)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        expect(await divider()).toBe('1px')
        await page.screenshot({ path: `${output}/pane-${colorScheme}.png`, animations: 'disabled' })
      }
      await page.setViewportSize({ width: 1440, height: 900 })
      await openPanelTab(page, '文件')
      await page.getByRole('treeitem', { name: '验收文档.txt', exact: true }).waitFor()
      await page.locator('.app-shell[data-inspector="open"]').waitFor()
      const computer = page.locator('.workspace .topbar-computer .topbar-crumb-text')
      await computer.getByText('验收电脑', { exact: true }).waitFor()
      expect(await computer.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        expect(await divider()).toBe('1px')
        await page.screenshot({ path: `${output}/pane-files-1440-${colorScheme}.png`, animations: 'disabled' })
      }
      await page.context().close()
    },
  )

  it('keeps the rename pencil beside the Code title', async () => {
    const output = 'test-results/session-title-icon'
    await mkdir(output, { recursive: true })
    const owner = await host.enroll({ listener: 'unix' })
    const project = '标题验收项目'
    const branch = 'title-check'
    const folder = resolve(host.root, branch)
    await mkdir(folder)
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ],
        { cwd: folder, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'ignore' },
      )
    git('init', '--template=', `--initial-branch=${branch}`)
    git('commit', '--allow-empty', '-m', 'Title fixture')
    const added = await owner.addFolders({ name: project, paths: [folder] })
    expect(added.status).toBe(201)
    const { workspace } = (await added.json()) as { workspace: WorkspaceInfo }
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: '核对会话标题', requestId: randomUUID(), mode: 'agent', workspaceId: workspace.id },
    })
    const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    const short = '估算机评流程所需 TPM'
    const long = '这是一条很长的会话标题，仍然需要保留重命名入口。'.repeat(5)

    for (const [width, height] of [
      [1440, 900],
      [768, 1024],
      [390, 844],
    ] as const) {
      const phone = width === 390
      const context = await browser.newContext({
        viewport: { width, height },
        colorScheme: width === 768 ? 'light' : 'dark',
        locale: 'zh-CN',
        reducedMotion: 'reduce',
        ...(phone ? { isMobile: true, hasTouch: true } : {}),
      })
      context.setDefaultTimeout(15_000)
      try {
        const page = await context.newPage()
        await enrollBrowser(page, host, { name: `标题验收 ${width}` })
        await connected(page)
        if (!phone) await openSession(page, sessionId)
        await page.evaluate(() => document.fonts.ready)
        const header = page.locator('main.workspace .topbar')
        const heading = (name: string) => header.getByRole('heading', { name, exact: true })
        const pencil = header.getByRole('button', { name: '重命名会话', exact: true })
        const dialog = page.getByRole('dialog', { name: '重命名会话', exact: true })
        const field = dialog.getByRole('textbox', { name: '会话名称', exact: true })
        const shoot = async (name: string) => {
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme })
            await page.screenshot({ path: `${output}/${name}-${page.viewportSize()?.width}-${colorScheme}.png`, animations: 'disabled' })
          }
        }
        const checkLine = async (clipped: boolean) => {
          const rects = await header.evaluate(element => {
            const rect = ({ x, y, width, height, right, bottom }: DOMRect) => ({ x, y, width, height, right, bottom })
            const heading = element.querySelector('h1')!.getBoundingClientRect()
            const rename = element.querySelector('.topbar-rename')!.getBoundingClientRect()
            const text = element.querySelector('.topbar-title-text')!
            const meta = ['.topbar-crumb-button', '.topbar-session-branch', '.topbar-computer'].map(selector =>
              element.querySelector(selector)!.getBoundingClientRect(),
            )
            const centers = meta.map(item => item.y + item.height / 2)
            return {
              heading: rect(heading),
              rename: rect(rename),
              meta: meta.map(rect),
              secondLine: meta.every(item => item.top >= heading.bottom) && Math.max(...centers) - Math.min(...centers) <= 1,
              clipped: text.scrollWidth > text.clientWidth && getComputedStyle(text).textOverflow === 'ellipsis',
            }
          })
          expect(rects.secondLine, JSON.stringify({ width, meta: rects.meta, heading: rects.heading })).toBe(true)
          expect(rects.clipped).toBe(clipped)
          expect(rects.rename.y + rects.rename.height / 2).toBeCloseTo(rects.heading.y + rects.heading.height / 2, 0)
          expect(rects.rename.x - rects.heading.right).toBeGreaterThanOrEqual(0)
          expect(rects.rename.x - rects.heading.right).toBeLessThanOrEqual(8)
          expect(rects.rename.width).toBeGreaterThanOrEqual(24)
          return rects
        }

        for (const layout of ['chat'] as const) {
          await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title: short } })
          if (phone) await openSession(page, sessionId)
          await heading(short).waitFor()
          if (phone) {
            expect(await pencil.count()).toBe(0)
            // The branch is the button's name: a phone's line may leave no room for the word itself.
            await header
              .locator('.topbar-subline')
              .getByRole('button', { name: `分支：${branch}，切换分支`, exact: true })
              .waitFor()
            await shoot(`short-${layout}`)
            await heading(short).getByRole('button', { name: short, exact: true }).click()
            await page.getByRole('menuitem', { name: '重命名', exact: true }).click()
          } else {
            await header.getByRole('button', { name: `项目：${project}`, exact: true }).waitFor()
            await header.locator('.topbar-session-branch').getByText(branch, { exact: true }).waitFor()
            await header.locator('.topbar-computer').getByText('验收电脑', { exact: true }).waitFor()
            const initial = await checkLine(false)
            const title = heading(short).getByRole('button', { name: short, exact: true })
            const pencilOpacity = () => pencil.evaluate(element => getComputedStyle(element).opacity)
            const titleBackground = () => title.evaluate(element => getComputedStyle(element).backgroundColor)
            const record = async (state: string) => {
              if (width === 1440)
                await page.screenshot({ path: `${output}/title-${state}-${layout}-${width}-dark.png`, animations: 'disabled' })
            }
            await page.mouse.move(0, 0)
            await expect.poll(pencilOpacity).toBe('0')
            const atRest = await titleBackground()
            await record('rest')
            await header.locator('.topbar-computer').hover()
            expect(await titleBackground()).toBe(atRest)
            const metaPencil = await pencil.evaluate(async element => {
              await Promise.all(element.getAnimations().map(animation => animation.finished))
              return getComputedStyle(element).opacity
            })
            await record('metadata-hover')
            await title.hover()
            await expect.poll(pencilOpacity).toBe('1')
            await expect.poll(titleBackground).not.toBe(atRest)
            expect(await checkLine(false)).toEqual(initial)
            const titleGeometry = await title.evaluate(button => {
              const text = button.querySelector('.topbar-title-text')!
              const range = document.createRange()
              range.selectNodeContents(text)
              const line = range.getBoundingClientRect()
              const span = text.getBoundingClientRect()
              const box = button.getBoundingClientRect()
              return {
                buttonHeight: box.height,
                spanHeight: span.height,
                glyphHeight: line.height,
                spanFits: span.top >= box.top && span.bottom <= box.bottom,
                glyphFits: line.top >= box.top && line.bottom <= box.bottom,
                x: (line.left + line.right) / 2,
                edges: [line.top + 1, line.bottom - 1],
              }
            })
            await record('title-hover')
            expect.soft(metaPencil, `${width} ${layout} metadata hover`).toBe('0')
            expect.soft(titleGeometry, `${width} ${layout} title hit box ${JSON.stringify(titleGeometry)}`).toMatchObject({
              spanFits: true,
              glyphFits: true,
            })
            await shoot(`short-${layout}`)
            const menu = header.getByRole('menu').filter({ has: page.getByRole('menuitem', { name: '重命名', exact: true }) })
            for (const [edge, y] of titleGeometry.edges.entries()) {
              await page.mouse.move(titleGeometry.x, y)
              await expect.poll(() => title.evaluate(element => element.matches(':hover'))).toBe(true)
              const hit = await title.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), {
                x: titleGeometry.x,
                y,
              })
              expect(hit).toBe(true)
              await page.mouse.click(titleGeometry.x, y)
              await menu.waitFor()
              expect(await title.getAttribute('aria-expanded')).toBe('true')
              expect(await titleBackground()).not.toBe(atRest)
              if (edge === 0) await record('menu-open')
              await page.keyboard.press('Escape')
              await menu.waitFor({ state: 'hidden' })
              expect(await title.getAttribute('aria-expanded')).toBe('false')
              await expect.poll(() => title.evaluate(element => element === document.activeElement)).toBe(true)
            }
            await page.mouse.click(1, 1)
            await title.hover()
            await pencil.hover()
            expect(await title.evaluate(element => element.matches(':focus-visible'))).toBe(false)
            await expect.poll(pencilOpacity).toBe('1')
            await expect.poll(titleBackground).toBe(atRest)
            await expect
              .poll(() => pencil.evaluate(element => getComputedStyle(element, '::before').backgroundColor))
              .not.toBe('rgba(0, 0, 0, 0)')
            await record('pencil-hover')
            await page.mouse.move(0, 0)
            await title.focus()
            await record('title-focus')
            await page.keyboard.press('Tab')
            expect(await pencil.evaluate(element => element === document.activeElement)).toBe(true)
            await expect.poll(() => pencil.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
            expect(await checkLine(false)).toEqual(initial)
            expect(await pencil.evaluate(element => element.matches(':focus-visible'))).toBe(true)
            await record('pencil-focus')
            await page.keyboard.press('Enter')
            await field.waitFor()
            expect(await field.inputValue()).toBe(short)
            await field.fill('应当取消')
            await dialog.getByRole('button', { name: '取消', exact: true }).click()
            await dialog.waitFor({ state: 'hidden' })
            await heading(short).waitFor()
            expect((await detail()).summary.title).toBe(short)
            await header.locator('.topbar-crumb-button').focus()
            await expect.poll(pencilOpacity).toBe('0')
            await record('blur')
            await title.hover()
            await pencil.click()
          }
          await field.fill(long)
          await dialog.getByRole('button', { name: '保存', exact: true }).click()
          await dialog.waitFor({ state: 'hidden' })
          await heading(long).waitFor()
          expect((await detail()).summary.title).toBe(long)

          if (phone) {
            expect(await pencil.count()).toBe(0)
            expect(await header.locator('.topbar-title-text').evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true)
          } else {
            if (width === 1440) {
              await heading(long).hover()
              await expect.poll(() => pencil.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
              await shoot(`long-${layout}`)
              const panel = page.getByRole('button', { name: '侧边面板', exact: true })
              if ((await panel.getAttribute('aria-pressed')) !== 'true') await panel.click()
              await page.setViewportSize({ width: 1200, height })
              await page.locator('.app-shell[data-inspector="open"]').waitFor()
              await settleShell(page)
            }
            await checkLine(true)
            await heading(long).hover()
            await expect.poll(() => pencil.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
            await pencil.click()
            await field.waitFor()
            expect(await field.inputValue()).toBe(long)
            await dialog.getByRole('button', { name: '取消', exact: true }).click()
            await dialog.waitFor({ state: 'hidden' })
            expect((await detail()).summary.title).toBe(long)
          }
          await noHorizontalOverflow(page)
          await shoot(`long-${layout}`)
          if (width === 1440) {
            await page.setViewportSize({ width, height })
            await settleShell(page)
          }
        }
      } finally {
        await context.close()
      }
    }
  })
})

/**
 * The title row's ⋯ (and its title), a sidebar row's ⋯ and a phone row held down draw one menu: eight items for the open
 * session, seven for any other row. While a turn runs, 清空上下文 and 删除 stay, greyed, with today's reasons.
 */
describe('the session menu', () => {
  const OUTPUT = 'test-results/session-menu'
  // 标签… and the priorities follow the first group where the Host groups sessions (docs/DESIGN.md, 会话菜单).
  // 加入待办… since ace96eb7: a Host that keeps 待办 offers it on every Code session.
  const OPEN = [
    '重命名',
    '置顶',
    '标为未读',
    '标签…',
    '优先级',
    '加入待办…',
    '复制为 Markdown',
    '导出 Markdown',
    '清空上下文',
    '归档',
    '删除',
  ]
  const OTHER = OPEN.filter(name => name !== '清空上下文')
  let host: TestHost
  let owner: TestDevice
  let browser: Browser

  beforeAll(async () => {
    host = await startTestHost()
    owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: {
        id: 'fake-agent',
        name: 'Fake Agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume,close' },
      },
    })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  const status = async (id: string) => (await owner.json<TaskDetail>(`tasks/${id}`)).summary.status
  async function session(title: string): Promise<string> {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'fake-agent', prompt: `echo ${title}`, requestId: randomUUID() },
    })
    await expect.poll(() => status(sessionId), { timeout: 15_000 }).toBe('idle')
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title } })
    return sessionId
  }
  /** Each item's name, and the reason under it when it is greyed. */
  const items = (menu: Locator) =>
    menu
      .locator('[role="menuitem"]')
      .evaluateAll(elements =>
        elements.map(element =>
          element.getAttribute('aria-disabled') === 'true'
            ? `${element.getAttribute('data-label')}（${element.querySelector('.ui-menu-item-reason')?.textContent ?? ''}）`
            : element.getAttribute('data-label'),
        ),
      )
  const greyed = (names: string[]) =>
    names.map(name =>
      name === '清空上下文' ? `${name}（这一轮结束后才能清空上下文）` : name === '删除' ? `${name}（运行中的会话需要先停止）` : name,
    )

  for (const [width, height, theme] of [
    [1440, 900, 'light'],
    [768, 1024, 'dark'],
    [390, 844, 'light'],
  ] as const) {
    it(`draws the same menu from the title row, the sidebar row and a phone row held down at ${width} ${theme}`, async () => {
      const phone = width < 600
      const tablet = !phone && width < 1024
      const shown = `菜单 ${width} 打开的`
      const other = `菜单 ${width} 另一个`
      const shownId = await session(shown)
      const otherId = await session(other)
      const context = await browser.newContext({
        viewport: { width, height },
        colorScheme: theme,
        locale: 'zh-CN',
        reducedMotion: 'reduce',
        ...(phone ? { isMobile: true, hasTouch: true } : {}),
      })
      context.setDefaultTimeout(15_000)
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: `会话菜单 ${width}` })
      await connected(page)
      const list = async () => {
        if (!tablet) return page.locator('#session-navigation')
        const drawer = page.getByRole('button', { name: '打开会话列表', exact: true })
        if ((await drawer.getAttribute('aria-expanded')) !== 'true') await drawer.click()
        await page.locator('#session-navigation.is-open').waitFor()
        await settleShell(page)
        return page.locator('#session-navigation')
      }
      const shot = async (state: string) => {
        await settleShell(page)
        await page.screenshot({ path: `${OUTPUT}/${state}--${width}--${theme}.png` })
      }
      /** Opens a menu, reads it, shoots it and closes it again. */
      const read = async (trigger: Locator, name: string, state: string) => {
        await trigger.click()
        const menu = page.getByRole('menu', { name, exact: true })
        await menu.waitFor()
        const names = await items(menu)
        await shot(state)
        if (state === 'title-idle') {
          await menu.getByRole('menuitem', { name: '优先级', exact: true }).click()
          for (const name of ['高', '中', '低']) {
            const option = page.getByRole('menuitemradio', { name, exact: true })
            expect(await option.getAttribute('aria-checked')).toBe(String(name === '中'))
          }
          await page.keyboard.press('Escape')
          await menu.getByRole('menuitem', { name: '优先级', exact: true }).waitFor()
        }
        await page.keyboard.press('Escape')
        await menu.waitFor({ state: 'hidden' })
        return names
      }
      const menus = async (running: boolean) => {
        const state = running ? 'running' : 'idle'
        const open = running ? greyed(OPEN) : OPEN
        const rest = running ? greyed(OTHER) : OTHER
        expect(await read(page.locator('.topbar .topbar-title-button'), `会话：${shown}`, `title-${state}`)).toEqual(open)
        if (phone) {
          await backToPhoneSessions(page)
          // A row held down: the context-menu gesture is the hold's stand-in here.
          const held = async (id: string, title: string) => {
            await page.locator(`.phone-row[data-task-id="${id}"]`).click({ button: 'right' })
            const sheet = page.getByRole('menu', { name: title, exact: true })
            await sheet.waitFor()
            const names = await items(sheet)
            await shot(`held-${id === shownId ? 'open' : 'other'}-${state}`)
            await page.keyboard.press('Escape')
            await sheet.waitFor({ state: 'hidden' })
            return names
          }
          // Back on the list no session is open, so its own row has seven items too.
          expect(await page.locator(`.phone-row[data-task-id="${shownId}"]`).getAttribute('aria-current')).toBeNull()
          expect(await held(shownId, shown)).toEqual(rest)
          expect(await held(otherId, other)).toEqual(OTHER)
          await page.locator(`.phone-row[data-task-id="${shownId}"]`).click()
          await page.locator('.topbar[data-phone] .topbar-title-button').waitFor()
          return
        }
        expect(
          await read(page.locator('.topbar').getByRole('button', { name: '会话操作', exact: true }), '会话操作', `more-${state}`),
        ).toEqual(open)
        const row = async (title: string) => (await list()).getByRole('button', { name: `更多操作：${title}`, exact: true })
        expect(await read(await row(shown), `会话操作：${shown}`, `row-open-${state}`)).toEqual(open)
        expect(await read(await row(other), `会话操作：${other}`, `row-other-${state}`)).toEqual(OTHER)
        if (tablet) {
          await page.keyboard.press('Escape')
          await page.locator('#session-navigation.is-open').waitFor({ state: 'detached' })
        }
      }

      if (phone) {
        await backToPhoneSessions(page)
        await page.locator(`.phone-row[data-task-id="${shownId}"]`).click()
      } else await (await list()).locator(`[data-task-id="${shownId}"]`).click()
      await page.locator('.transcript').getByText(`echo: echo ${shown}`).waitFor()
      await menus(false)
      // The menu never had 同步最新状态: a healthy connection has nothing to retry.
      expect(await page.getByRole('menuitem', { name: '同步最新状态' }).count()).toBe(0)

      await owner.json(`tasks/${shownId}/prompt`, { method: 'POST', body: { prompt: 'count 3000', requestId: randomUUID() } })
      await expect.poll(() => status(shownId)).toBe('running')
      await page.getByRole('button', { name: '停止', exact: true }).waitFor()
      await menus(true)
      // Reading the menus left the session where it was: its transcript is the same element.
      await page.locator('.transcript').getByText(`echo: echo ${shown}`).waitFor()
      await owner.json(`tasks/${shownId}/cancel`, { method: 'POST', body: {} })
      await expect.poll(() => status(shownId), { timeout: 15_000 }).not.toBe('running')
      await context.close()
    })
  }
})
