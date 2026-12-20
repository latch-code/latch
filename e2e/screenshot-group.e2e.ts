import { chromium, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import type { TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { afterEach, expect, it } from 'vitest'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, reachable, settleShell } from './helpers/layout.ts'
import { VISUAL_TIME, VISUAL_VIEWPORTS, visualContext } from './helpers/visual.ts'

const OUTPUT = 'test-results/screenshot-group'
const TAB = `brw_${'A'.repeat(22)}`
const COUNT = 9
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** The active column and the pixel width identify each frame independently of the viewer counter. */
async function frames(page: Page) {
  return page.evaluate(count => {
    const canvas = document.createElement('canvas')
    canvas.height = 600
    const ctx = canvas.getContext('2d')!
    return Array.from({ length: count }, (_, frame) => {
      canvas.width = 960 + frame
      ctx.fillStyle = '#182229'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#ffffff'
      ctx.font = 'bold 40px system-ui'
      ctx.fillText(`Week ${frame + 1}`, 72, 94)
      for (let i = 0; i < count; i++) {
        ctx.fillStyle = i === frame ? '#a7efca' : '#42586a'
        ctx.fillRect(72 + i * 92, 532, 72, -(125 + ((i * 113) % 245)))
      }
      return canvas.toDataURL('image/png').split(',')[1]!
    })
  }, COUNT)
}

/** The actual browser tool dispatches each request to the test desktop over the provider stream. */
async function screenshotSession(images: string[]) {
  let ready!: () => void
  const registered = new Promise<void>(resolve => {
    ready = resolve
  })
  const plugin: HarnessPlugin = {
    id: 'screenshots',
    name: '截图验收',
    version: '1.0.0',
    description: '测试',
    activate(context) {
      context.registerProvider({
        id: 'screenshots',
        name: '截图验收',
        model: 'fixture',
        modelCapabilities: { fixture: { vision: true } },
        async *stream({ messages }) {
          if (messages.some(message => message.role === 'tool')) {
            yield { type: 'text', text: '9 周的图表都检查过了。' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          await registered
          yield { type: 'text', text: '我会逐周检查图表里的高亮列。' }
          for (let i = 0; i < COUNT; i++) {
            yield { type: 'tool-call', call: { id: `shot-${i}`, name: 'browser_screenshot', arguments: { tabId: TAB } } }
          }
          yield { type: 'finish', reason: 'tool-calls' }
        },
      })
    },
  }
  const host = await startTestHost({
    demo: false,
    plugins: [plugin],
    providerId: 'screenshots',
    hostName: '工作电脑',
    now: () => VISUAL_TIME,
    clock: () => VISUAL_TIME,
  })
  cleanups.push(() => host.close(), ready)
  const desktop = await host.enroll({ listener: 'unix' })
  const registration = await desktop.registerBrowserProvider()
  expect(registration.status).toBe(201)
  const { providerId } = (await registration.json()) as { providerId: string }
  const stop = new AbortController()
  cleanups.push(() => stop.abort())
  const stream = await desktop.request('browser-provider/stream', {
    method: 'POST',
    body: { providerId },
    signal: AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]),
  })
  expect(stream.status).toBe(200)
  const { sessionId } = await desktop.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      prompt: '检查周报图表的高亮。',
      mode: 'agent',
      model: { providerId: 'screenshots', model: 'fixture' },
    },
  })
  await desktop.json('browser-provider/tabs', {
    method: 'POST',
    body: {
      providerId,
      tabs: [{ tabId: TAB, sessionId, title: '周报', url: 'http://127.0.0.1:5173/', loading: false, control: null, opener: 'agent' }],
    },
  })
  ready()
  const reader = stream.body!.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  for (const image of images) {
    let callId: string | undefined
    while (!callId) {
      const end = pending.indexOf('\n\n')
      if (end < 0) {
        const chunk = await reader.read()
        if (chunk.done) throw new Error('Browser provider closed before receiving the screenshot request')
        pending += decoder.decode(chunk.value, { stream: true })
        continue
      }
      const event = pending.slice(0, end)
      pending = pending.slice(end + 2)
      if (!/^event: call$/mu.test(event)) continue
      const call = JSON.parse(/^data: (.+)$/mu.exec(event)![1]!) as { callId: string; tool: string; sessionId: string }
      expect(call).toMatchObject({ tool: 'browser_screenshot', sessionId })
      callId = call.callId
    }
    const result = await desktop.json(`browser-provider/results/${callId}/image`, {
      method: 'PUT',
      rawBody: Buffer.from(image, 'base64'),
      headers: { 'content-type': 'image/png' },
    })
    expect(result).toEqual({ accepted: true })
    await desktop.json('browser-provider/results', {
      method: 'POST',
      body: { callId, ok: true, dispatched: false, text: '周报图表', image: true },
    })
  }
  await expect.poll(async () => (await desktop.json<TaskDetail>(`tasks/${sessionId}`)).messages.at(-1)?.text).toBe('9 周的图表都检查过了。')
  stop.abort()
  return { host, sessionId }
}

it('keeps nine real tool screenshots on one line and lets the viewer reach a thumbnail never scrolled into view', async () => {
  const browser = await chromium.launch(browserLaunchOptions())
  cleanups.push(() => browser.close())
  const source = await browser.newPage()
  const { host, sessionId } = await screenshotSession(await frames(source))
  await source.close()
  await mkdir(OUTPUT, { recursive: true })
  for (const viewport of VISUAL_VIEWPORTS) {
    const context = await visualContext(browser, viewport)
    const page = await context.newPage()
    await enrollBrowser(page, host, { name: `截图预览 ${viewport.name}` })
    await openSession(page, sessionId)
    const group = page.locator('.screenshot-group')
    const toggle = group.locator('.screenshot-toggle')
    const rail = group.locator('.tool-images .message-attachments[data-strip]')
    const buttons = rail.locator('.message-attachment .attachment-tile button')
    const viewer = page.locator('dialog.picture-viewer')
    const count = viewer.locator('.picture-viewer-count')
    await reachable(toggle)
    expect(await toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await toggle.textContent()).toContain('9 张')
    expect(await buttons.count()).toBe(COUNT)
    const ready = () =>
      rail.evaluate(row => {
        const { left, right } = row.getBoundingClientRect()
        return [...row.querySelectorAll('button')].every(button => {
          const box = button.getBoundingClientRect()
          return box.right <= left || box.left >= right || !!button.querySelector('img')?.naturalWidth
        })
      })
    await expect.poll(ready).toBe(true)
    // Offscreen images are already part of the group, but the browser hasn't fetched their bytes.
    expect(await buttons.last().locator('img[src]').count()).toBe(0)
    await noHorizontalOverflow(page, group)
    expect(await rail.evaluate(el => el.scrollWidth > el.clientWidth && el.scrollLeft === 0)).toBe(true)
    expect(await buttons.evaluateAll(items => new Set(items.map(item => item.getBoundingClientRect().top)).size)).toBe(1)
    const top = () => toggle.evaluate(el => el.getBoundingClientRect().top)
    const before = await top()
    await buttons.first().click()
    expect(await count.textContent()).toBe('1 / 9')
    for (let index = 2; index <= COUNT; index++) {
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => count.textContent()).toBe(`${index} / 9`)
    }
    await expect.poll(() => viewer.locator('img.picture-viewer-image').evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(968)
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'detached' })
    await expect.poll(() => buttons.last().evaluate(el => document.activeElement === el)).toBe(true)
    await expect.poll(() => rail.evaluate(el => el.scrollWidth - el.clientWidth - el.scrollLeft)).toBeLessThanOrEqual(2)
    expect(Math.abs((await top()) - before)).toBeLessThan(2)

    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => buttons.nth(COUNT - 2).evaluate(el => document.activeElement === el)).toBe(true)
    await rail.evaluate(el => el.scrollTo({ left: el.scrollLeft / 2, behavior: 'instant' }))
    await expect.poll(ready).toBe(true)
    await page.mouse.move(0, 0)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await settleShell(page)
      await noHorizontalOverflow(page, group)
      await page.screenshot({ path: `${OUTPUT}/screenshots--${viewport.name}--${colorScheme}.png`, animations: 'disabled' })
    }
    const left = await rail.evaluate(el => el.scrollLeft)
    expect(left).toBeGreaterThan(0)
    expect(Math.abs((await top()) - before)).toBeLessThan(2)
    await toggle.click()
    await rail.waitFor({ state: 'hidden' })
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')
    await toggle.click()
    await rail.waitFor()
    await expect.poll(() => rail.evaluate(el => el.scrollLeft)).toBe(left)
    await group.locator('.screenshot-details-toggle').click()
    await group.locator('.tool-card').first().waitFor()
    expect(await group.locator('.tool-card').count()).toBe(COUNT)
    await group.locator('.tool-card').first().locator('.tool-card-header').click()
    await group.locator('.tool-card').first().getByText('周报图表', { exact: false }).first().waitFor()
    expect(await group.locator('.message-attachment').count()).toBe(COUNT)
    await context.close()
  }
})
