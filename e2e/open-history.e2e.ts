import { randomUUID } from 'node:crypto'
import { chromium, type Browser } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSession, settleShell } from './helpers/layout.ts'

/** A session whose newest page (ten turns) is shorter than a tall window, opened while the page before it is on its way. */
describe('opening a session on a short newest page', () => {
  let host: TestHost
  let browser: Browser
  beforeAll(async () => {
    host = await startTestHost()
    browser = await chromium.launch(browserLaunchOptions())
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  it('draws it filled when the earlier page is quick, and at the end of the window when it is slow', async () => {
    const owner = await host.enroll({ listener: 'unix' })
    const ask = async (path: string, prompt: string) =>
      owner.json<{ sessionId: string }>(path, { method: 'POST', body: { prompt, mode: 'chat', requestId: randomUUID() } })
    const { sessionId } = await ask('tasks', '第 0 问')
    const idle = () => expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await idle()
    for (let turn = 1; turn < 14; turn++) {
      await ask(`tasks/${sessionId}/prompt`, `第 ${turn} 问`)
      await idle()
    }
    const context = await browser.newContext({ viewport: { width: 1280, height: 2400 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    try {
      await enrollBrowser(page, host, { name: '短页', scopes: ['admin'] })
      await settleShell(page)
      // Every painted frame: whether the transcript is drawn, and where its last turn and the note of earlier rows are.
      await page.evaluate(() => {
        const frames: Array<{ drawn: boolean; turns: number; top: number; older: boolean }> = []
        ;(window as unknown as { frames: typeof frames }).frames = frames
        const read = () => {
          const scroller = document.querySelector<HTMLElement>('main.workspace:not([inert]) .transcript')
          const turns = scroller
            ? [...scroller.querySelectorAll<HTMLElement>('.message-user[data-message-id], [data-message-id] .message-user')]
            : []
          const last = turns.at(-1)
          if (scroller && last)
            frames.push({
              drawn: !scroller.hasAttribute('data-filling'),
              turns: turns.length,
              top: Math.round(last.getBoundingClientRect().top),
              older: scroller.querySelector('[data-older-history]') !== null,
            })
        }
        // Read after each frame is laid out and its scroll position settled, not before.
        const channel = new MessageChannel()
        const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
        channel.port1.onmessage = () => {
          read()
          next()
        }
        next()
      })
      // A read can fall between a commit and the frame that lays it out, so only what two reads in a row saw counts.
      const frames = async () => {
        const all = await page.evaluate(
          () => (window as unknown as { frames: Array<{ drawn: boolean; turns: number; top: number; older: boolean }> }).frames,
        )
        return all.filter((frame, index) => index > 0 && JSON.stringify(all[index - 1]) === JSON.stringify(frame))
      }

      // Quick: no frame shows the short page; the first one drawn already holds the earlier turns.
      await openSession(page, sessionId)
      await expect.poll(async () => (await frames()).some(frame => frame.drawn && frame.turns === 14)).toBe(true)
      const quick = (await frames()).filter(frame => frame.drawn)
      expect(quick[0]!.turns).toBe(14)
      expect(new Set(quick.map(frame => frame.top)).size).toBe(1)

      // Opened again, the turns read before are still held: it is drawn whole at once.
      await page.keyboard.press('Alt+KeyN')
      await page.locator('.workbench-home').waitFor()
      await page.evaluate(() => void ((window as unknown as { frames: unknown[] }).frames.length = 0))
      await openSession(page, sessionId)
      await expect.poll(async () => (await frames()).length > 3).toBe(true)
      expect((await frames()).every(frame => frame.drawn && frame.turns === 14 && frame.top === quick[0]!.top)).toBe(true)

      // Slow: after a moment the short page is drawn at the end of the window, and the earlier turns go in above it.
      let release = () => {}
      const held = new Promise<void>(done => (release = done))
      await page.route('**/history?before=*', async route => {
        await held
        await route.fallback()
      })
      await page.reload()
      await settleShell(page)
      await page.evaluate(() => {
        const frames: Array<{ drawn: boolean; turns: number; top: number; older: boolean }> = []
        ;(window as unknown as { frames: typeof frames }).frames = frames
        const read = () => {
          const scroller = document.querySelector<HTMLElement>('main.workspace:not([inert]) .transcript')
          const turns = scroller
            ? [...scroller.querySelectorAll<HTMLElement>('.message-user[data-message-id], [data-message-id] .message-user')]
            : []
          const last = turns.at(-1)
          if (scroller && last)
            frames.push({
              drawn: !scroller.hasAttribute('data-filling'),
              turns: turns.length,
              top: Math.round(last.getBoundingClientRect().top),
              older: scroller.querySelector('[data-older-history]') !== null,
            })
        }
        // Read after each frame is laid out and its scroll position settled, not before.
        const channel = new MessageChannel()
        const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
        channel.port1.onmessage = () => {
          read()
          next()
        }
        next()
      })
      await openSession(page, sessionId)
      await expect.poll(async () => (await frames()).some(frame => frame.drawn && frame.turns === 10)).toBe(true)
      await page.waitForTimeout(200)
      release()
      await expect.poll(async () => (await frames()).some(frame => frame.drawn && frame.turns === 14)).toBe(true)
      await page.waitForTimeout(200)
      const slow = (await frames()).filter(frame => frame.drawn)
      expect(new Set(slow.map(frame => frame.top)).size).toBe(1)
    } finally {
      await context.close()
    }
  })
})
