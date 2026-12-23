import { mkdir } from 'node:fs/promises'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSection, openSettings } from './helpers/layout.ts'

const OUTPUT = 'test-results/plugin-tool-trust'

const fixturePlugin: HarnessPlugin = {
  id: 'ext-notify',
  name: '外部消息通道',
  version: '1.0.0',
  description: '用于验证第三方插件工具权限设置。',
  activate(ctx) {
    ctx.registerTool({
      name: 'ext_reply_message',
      title: '回复外部消息',
      description: '回复一条收到的外部消息',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      requiresApproval: true,
      async execute() {
        return { text: 'replied' }
      },
    })
    ctx.registerTool({
      name: 'ext_send_message',
      title: '发送外部消息',
      description: '向指定会话发送一条消息',
      parameters: { type: 'object', properties: { text: { type: 'string' } } },
      requiresApproval: true,
      async execute() {
        return { text: 'sent' }
      },
    })
    ctx.registerTool({
      name: 'ext_list_messages',
      title: '读取外部消息列表',
      description: '列出最近收到的消息',
      parameters: { type: 'object', properties: {} },
      requiresApproval: false,
      async execute() {
        return { text: '[]' }
      },
    })
  },
}

async function routeAsLocalDesktop(context: BrowserContext, host: TestHost): Promise<void> {
  await context.addInitScript(() => {
    ;(window as unknown as { latchShell: unknown }).latchShell = { kind: 'electron', platform: 'darwin', windowFocused: () => true }
  })
  await context.route('**/link/api/snapshot*', async route => {
    const response = await fetchUnconditional(route)
    const snapshot = (await response.json()) as AppSnapshot
    await fulfillModifiedJson(route, response, { ...snapshot, device: { ...snapshot.device, listener: 'unix' } })
  })
  const local = await host.enroll({ listener: 'unix', dataScope: 'all' })
  await context.route('**/link/api/plugins/*/tool-trust', async route => {
    const req = route.request()
    if (req.method() !== 'PUT') return route.continue()
    const rel = new URL(req.url()).pathname.replace(/^\/link\/api\//u, '')
    const confirmation = req.headers()['x-latch-confirmation']
    const res = await local.request(rel, {
      method: 'PUT',
      body: JSON.parse(req.postData() ?? '{}'),
      ...(confirmation ? { confirmation } : {}),
    })
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
  await context.route('**/link/api/confirmations/*', async route => {
    const rel = new URL(route.request().url()).pathname.replace(/^\/link\/api\//u, '')
    const res = await local.request(rel)
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() })
  })
}

async function openPluginDetail(page: Page) {
  const settings = await openSettings(page)
  await openSection(settings, '插件')
  await page.getByRole('button', { name: /外部消息通道/u }).click()
  await page.getByRole('heading', { name: '工具权限', exact: true }).waitFor({ timeout: 10_000 })
}

describe('plugin tool approval trust settings', () => {
  let host: TestHost
  let browser: Browser

  beforeAll(async () => {
    host = await startTestHost({ demo: true, hostName: '工作电脑', plugins: [fixturePlugin] })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })

  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  it('widens tool trust on local desktop with confirmation, renders light/dark cleanly, and lets remote phone tighten back to default', async () => {
    const errors: string[] = []

    // 1. Desktop light: widen first tool to 不再询问 and second tool to 按会话.
    const desktopLight = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'light', locale: 'zh-CN' })
    try {
      const page = await desktopLight.newPage()
      page.on('pageerror', err => errors.push(String(err)))
      await enrollBrowser(page, host, { name: '桌面浅色', scopes: ['view', 'run', 'approve:standard', 'admin'] })
      await routeAsLocalDesktop(desktopLight, host)
      await page.reload()
      await connected(page)
      await openPluginDetail(page)
      const group = page.locator('section.settings-group', { hasText: '工具权限' })
      await group.scrollIntoViewIfNeeded()
      // Token-locked (data-lock) rather than data-secure so sibling plugin settings iframes stay interactive.
      expect(await group.getAttribute('data-lock')).toBe('')
      expect(await group.getAttribute('data-secure')).toBeNull()
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUTPUT}/01-desktop-light-default.png` })

      const first = group.locator('button.ui-select-button').first()
      await first.click()
      const autoOption = page.getByRole('menuitemradio', { name: /不再询问/u })
      await autoOption.waitFor({ timeout: 5_000 })
      await page.screenshot({ path: `${OUTPUT}/02-desktop-light-menu.png` })
      await autoOption.click()

      await group.getByText('不先问你', { exact: true }).waitFor({ timeout: 10_000 })
      await group.getByRole('button', { name: '全部恢复每次确认', exact: true }).waitFor({ timeout: 5_000 })
      await page.screenshot({ path: `${OUTPUT}/03-desktop-light-auto.png` })

      const second = group.locator('button.ui-select-button').nth(1)
      await second.click()
      await page.getByRole('menuitemradio', { name: /按会话/u }).click()
      await expect.poll(() => second.textContent()).toContain('按会话')
    } finally {
      await desktopLight.close()
    }

    // 2. Desktop dark: verify all 3 tiers render clearly in dark theme.
    const desktopDark = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'dark', locale: 'zh-CN' })
    try {
      const page = await desktopDark.newPage()
      page.on('pageerror', err => errors.push(String(err)))
      await enrollBrowser(page, host, { name: '桌面深色', scopes: ['view', 'run', 'approve:standard', 'admin'] })
      await routeAsLocalDesktop(desktopDark, host)
      await page.reload()
      await connected(page)
      await openPluginDetail(page)
      const group = page.locator('section.settings-group', { hasText: '工具权限' })
      await group.scrollIntoViewIfNeeded()
      // Token-locked (data-lock) rather than data-secure so sibling plugin settings iframes stay interactive.
      expect(await group.getAttribute('data-lock')).toBe('')
      expect(await group.getAttribute('data-secure')).toBeNull()
      await noHorizontalOverflow(page)
      await group.getByText('不先问你', { exact: true }).waitFor({ timeout: 5_000 })
      await page.screenshot({ path: `${OUTPUT}/04-desktop-dark-mixed.png` })
    } finally {
      await desktopDark.close()
    }

    // 3. Phone (390px, remote listener): widening is disabled, while tightening / reset works with zero overflow.
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: 'light',
      locale: 'zh-CN',
    })
    try {
      const page = await phone.newPage()
      page.on('pageerror', err => errors.push(String(err)))
      await enrollBrowser(page, host, { name: '手机远程', scopes: ['view', 'run', 'approve:standard', 'admin'] })
      await openPluginDetail(page)
      const group = page.locator('section.settings-group', { hasText: '工具权限' })
      await group.scrollIntoViewIfNeeded()
      // Token-locked (data-lock) rather than data-secure so sibling plugin settings iframes stay interactive.
      expect(await group.getAttribute('data-lock')).toBe('')
      expect(await group.getAttribute('data-secure')).toBeNull()
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUTPUT}/05-phone-remote-mixed.png` })

      // Opening menu for third tool (at 每次确认) on remote phone shows widening disabled.
      const third = group.locator('button.ui-select-button').nth(2)
      await third.click()
      const remoteAuto = page.getByRole('menuitemradio', { name: /不再询问/u })
      await remoteAuto.waitFor({ timeout: 5_000 })
      expect(await remoteAuto.getAttribute('aria-disabled')).toBe('true')
      await page.keyboard.press('Escape')

      // Tightening all back to 每次确认 works directly from the remote phone without confirmation!
      await group.getByRole('button', { name: '全部恢复每次确认', exact: true }).click()
      await group.getByText('不先问你', { exact: true }).waitFor({ state: 'detached', timeout: 10_000 })
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUTPUT}/06-phone-remote-reset.png` })
    } finally {
      await phone.close()
    }

    expect(errors).toEqual([])
  }, 60_000)
})
