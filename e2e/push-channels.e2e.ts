import { chromium, type Browser, type Page } from '@playwright/test'
import { createServer, request as httpRequest, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { latchEnv } from '@latch-code/host/env'
import { browserLaunchOptions, connected } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { motionEnded, noHorizontalOverflow, openSection, openSettings, tooltipText } from './helpers/layout.ts'

const OUTPUT = 'test-results/push-channels-ui'

async function startUnixBridge(socketPath: string, credential: string): Promise<{ origin: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const headers: Record<string, string | string[] | undefined> = { ...req.headers }
    delete headers.host
    headers.authorization = `Latch-Device ${credential}`
    const upstream = httpRequest(
      {
        socketPath,
        method: req.method,
        path: req.url,
        headers,
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>(done => {
        server.closeAllConnections?.()
        server.close(() => done())
      }),
  }
}

async function openLocalPage(
  browser: Browser,
  origin: string,
  options: { width: number; height: number; touch: boolean; colorScheme: 'light' | 'dark' },
) {
  const context = await browser.newContext({
    viewport: { width: options.width, height: options.height },
    hasTouch: options.touch,
    isMobile: options.width < 768,
    colorScheme: options.colorScheme,
    deviceScaleFactor: 2,
    locale: 'zh-CN',
    reducedMotion: 'reduce',
  })
  context.setDefaultTimeout(15_000)
  const page = await context.newPage()
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['zh-CN'] })
    Object.assign(window, { latchShell: { kind: 'electron' } })
  })
  await page.goto(`${origin}/link/`)
  await connected(page)
  return { context, page }
}

describe('low-power push channels settings and dialog UI', () => {
  let testHost: TestHost
  let bridge: { origin: string; close: () => Promise<void> }
  let browser: Browser

  beforeAll(async () => {
    testHost = await startTestHost({
      uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web'),
      detectPreset: () => ({ found: false }),
    })
    const owner = await testHost.enroll({ listener: 'unix', dataScope: 'all' })
    bridge = await startUnixBridge(testHost.host.socketPath, owner.credential)
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })

  afterAll(async () => {
    await browser?.close()
    await bridge?.close()
    await testHost?.close()
  })

  it('renders aligned section rows, properly inset dialog switch groups, and responsive populated channels across light/dark and viewports', async () => {
    // 1. Desktop light & dark: verify section alignment + dialog geometry + real channel create/delete.
    for (const colorScheme of ['light', 'dark'] as const) {
      const { context, page } = await openLocalPage(browser, bridge.origin, {
        width: 1440,
        height: 900,
        touch: false,
        colorScheme,
      })
      try {
        // Sidebar toggle in the titlebar stays transparent at rest (only highlights on hover/press).
        const sidebarToggle = page.locator('.titlebar-lead .ui-icon-button[aria-controls="session-navigation"]')
        await sidebarToggle.waitFor({ state: 'visible' })
        expect(await sidebarToggle.getAttribute('aria-expanded')).toBe('true')
        const restBg = await sidebarToggle.evaluate(element => getComputedStyle(element, '::before').backgroundColor)
        expect(restBg).toBe('rgba(0, 0, 0, 0)')
        await page.locator('.titlebar-lead').screenshot({ path: `${OUTPUT}/desktop-${colorScheme}-titlebar-rest.png` })
        await sidebarToggle.hover()
        await expect
          .poll(() => sidebarToggle.evaluate(element => getComputedStyle(element, '::before').backgroundColor))
          .not.toBe('rgba(0, 0, 0, 0)')
        await page.mouse.move(0, 0)

        const settings = await openSettings(page)
        const section = settings.locator('[data-settings-anchor="mobile-push"]')
        await section.waitFor({ state: 'visible' })
        await section.scrollIntoViewIfNeeded()
        await section.getByText('Bark · ntfy · Webhook', { exact: true }).waitFor()
        // What the section is for is its heading's tooltip, read on keyboard focus; no line stands under the card.
        expect(await section.locator('.settings-caption').count()).toBe(0)
        expect(await page.getByText('通过推送通道即时送达').isVisible()).toBe(false)
        const heading = section.getByRole('heading', { name: '手机推送', exact: true })
        expect(await heading.getAttribute('tabindex')).toBe('0')
        expect(await tooltipText(page, heading)).toContain('通过推送通道即时送达')

        // Both rows inside the low-power push card share an icon tile column so titles align cleanly.
        const rowAlignment = await section.evaluate(element => {
          const titles = Array.from(element.querySelectorAll<HTMLElement>('.settings-row-title')).map(node => ({
            text: node.textContent?.trim() ?? '',
            left: Math.round(node.getBoundingClientRect().left),
          }))
          return titles
        })
        expect(rowAlignment.length).toBeGreaterThanOrEqual(2)
        expect(Math.abs(rowAlignment[0]!.left - rowAlignment[1]!.left)).toBeLessThanOrEqual(1)

        await noHorizontalOverflow(page, settings)
        await motionEnded(page)
        await page.screenshot({ path: `${OUTPUT}/desktop-${colorScheme}-section-empty.png` })

        // Open the Add Push Channel dialog and verify headings sit outside cards and switch rows have full horizontal inset.
        await section.getByRole('button', { name: '添加推送通道', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '添加推送通道', exact: true })
        await dialog.waitFor({ state: 'visible' })
        await dialog.getByRole('heading', { name: '触发提醒的事件', exact: true }).waitFor()
        await dialog.getByRole('heading', { name: '隐私与网络', exact: true }).waitFor()

        const formGeometry = await dialog.evaluate(element => {
          const groups = Array.from(element.querySelectorAll<HTMLElement>('.push-channel-form > .settings-group'))
          return groups.map(group => {
            const heading = group.querySelector<HTMLElement>('.settings-group-head h3')
            const card = group.querySelector<HTMLElement>('.settings-card')
            const rows = Array.from(group.querySelectorAll<HTMLElement>('.settings-card > .ui-switch-row'))
            const cardRect = card!.getBoundingClientRect()
            const headingRect = heading!.getBoundingClientRect()
            return {
              heading: heading!.textContent?.trim() ?? '',
              headingAboveCard: headingRect.bottom <= cardRect.top + 1,
              headingLeftDelta: Math.abs(Math.round(headingRect.left - cardRect.left)),
              rowCount: rows.length,
              minLeftInset: Math.min(...rows.map(row => Math.round(row.getBoundingClientRect().left - cardRect.left))),
              minRightInset: Math.min(...rows.map(row => Math.round(cardRect.right - row.getBoundingClientRect().right))),
            }
          })
        })
        expect(formGeometry).toEqual([
          {
            heading: '触发提醒的事件',
            headingAboveCard: true,
            headingLeftDelta: expect.any(Number),
            rowCount: 4,
            minLeftInset: expect.any(Number),
            minRightInset: expect.any(Number),
          },
          {
            heading: '隐私与网络',
            headingAboveCard: true,
            headingLeftDelta: expect.any(Number),
            rowCount: 2,
            minLeftInset: expect.any(Number),
            minRightInset: expect.any(Number),
          },
        ])
        for (const group of formGeometry) {
          expect(group.headingLeftDelta).toBeLessThanOrEqual(2)
          expect(group.minLeftInset).toBeGreaterThanOrEqual(14)
          expect(group.minRightInset).toBeGreaterThanOrEqual(14)
        }

        await noHorizontalOverflow(page, dialog)
        await motionEnded(page)
        if (colorScheme === 'light') {
          await page.screenshot({ path: `${OUTPUT}/desktop-light-dialog-top.png` })
        }

        // Scroll inside dialog body so both switch groups are fully visible in screenshot.
        await dialog.locator('.ui-dialog-body').evaluate(body => {
          body.scrollTop = body.scrollHeight
        })
        await motionEnded(page)
        await page.screenshot({ path: `${OUTPUT}/desktop-${colorScheme}-dialog-switches.png` })

        if (colorScheme === 'light') {
          // Create a real channel via form submit to verify populated row layout & footer divider.
          await dialog.locator('.ui-dialog-body').evaluate(body => {
            body.scrollTop = 0
          })
          await dialog.getByLabel('名称', { exact: true }).fill('测试手机')
          await dialog.getByLabel('Device Key', { exact: true }).fill('fixture-bark-key-123456')
          await dialog.getByRole('button', { name: '保存', exact: true }).click()
          await dialog.waitFor({ state: 'hidden' })
          await section.getByTestId('push-channel-row').waitFor({ state: 'visible' })
          await noHorizontalOverflow(page, settings)
          await motionEnded(page)
          await page.screenshot({ path: `${OUTPUT}/desktop-light-section-populated.png` })
        } else {
          await dialog.getByRole('button', { name: '取消', exact: true }).click()
          await dialog.waitFor({ state: 'hidden' })
        }
      } finally {
        await context.close()
      }
      // Clean up channel created in light run before dark run checks empty state.
      if (colorScheme === 'light') {
        const list = (await (
          await testHost.raw('unix', 'api/native/push/status', {
            headers: { authorization: `Latch-Device ${(await testHost.enroll({ listener: 'unix', dataScope: 'all' })).credential}` },
          })
        ).json()) as { channels: Array<{ id: string }> }
        const cleaner = await testHost.enroll({ listener: 'unix', dataScope: 'all' })
        for (const ch of list.channels) {
          await cleaner.request(`native/push-channels/${ch.id}`, { method: 'DELETE' })
        }
      }
    }

    // 2. Tablet & Phone: verify populated row wraps cleanly with zero overflow + dialog bottom sheet renders properly.
    const seedOwner = await testHost.enroll({ listener: 'unix', dataScope: 'all' })
    const seeded = await seedOwner.json<{ channel: { id: string } }>('native/push-channels', {
      method: 'POST',
      body: {
        kind: 'bark',
        name: '我的 iPhone 16 Pro',
        serverUrl: 'https://api.day.app',
        deviceKey: 'fixture-mobile-key-123456',
        events: { approval: true, question: true, completed: true, failed: true },
        includeTitle: false,
        allowPrivate: false,
      },
    })
    try {
      for (const viewport of [
        { name: 'tablet', width: 768, height: 1024, touch: true },
        { name: 'phone', width: 390, height: 844, touch: true },
      ] as const) {
        const { context, page } = await openLocalPage(browser, bridge.origin, {
          ...viewport,
          colorScheme: 'light',
        })
        try {
          const settings = await openSettings(page)
          if (viewport.name === 'phone') await openSection(settings, '通用')
          const section = settings.locator('[data-settings-anchor="mobile-push"]')
          await section.waitFor({ state: 'visible' })
          await section.scrollIntoViewIfNeeded()
          await section.getByTestId('push-channel-row').waitFor({ state: 'visible' })
          await noHorizontalOverflow(page, settings)
          await motionEnded(page)
          await page.screenshot({ path: `${OUTPUT}/${viewport.name}-light-section-populated.png` })

          await section.getByRole('button', { name: '添加推送通道', exact: true }).click()
          const dialog = page.getByRole('dialog', { name: '添加推送通道', exact: true })
          await dialog.waitFor({ state: 'visible' })
          await dialog.locator('.ui-dialog-body').evaluate(body => {
            body.scrollTop = body.scrollHeight
          })
          await noHorizontalOverflow(page, dialog)
          await motionEnded(page)
          await page.screenshot({ path: `${OUTPUT}/${viewport.name}-light-dialog-switches.png` })
        } finally {
          await context.close()
        }
      }
    } finally {
      await seedOwner.request(`native/push-channels/${seeded.channel.id}`, { method: 'DELETE' })
    }
  })
})
