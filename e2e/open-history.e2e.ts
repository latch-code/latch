import { randomUUID } from 'node:crypto'
import { chromium, type Browser } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSession, settleShell } from './helpers/layout.ts'

interface HistoryFrame {
  drawn: boolean
  turns: number
  top: number
}

declare global {
  interface Window {
    historyFrames: HistoryFrame[]
  }
}

/** Sample what is actually drawn after layout and scrolling, including the frames before earlier turns arrive. */
function watchHistoryFrames() {
  window.historyFrames = []
  const channel = new MessageChannel()
  const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
  channel.port1.onmessage = () => {
    const content = document.querySelector('main.workspace:not([inert]) .transcript-content')
    const turns = content?.querySelectorAll('.message-user[data-message-id], [data-message-id] .message-user')
    const last = turns?.[turns.length - 1]
    if (content && turns && last) {
      const style = getComputedStyle(content)
      window.historyFrames.push({
        drawn: style.visibility === 'visible' && Number(style.opacity) === 1,
        turns: turns.length,
        top: Math.round(last.getBoundingClientRect().top),
      })
    }
    next()
  }
  next()
}

/** A session whose newest page (ten turns) is shorter than a tall window. */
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

  it('draws the newest turns immediately and keeps them in place when earlier turns arrive', async () => {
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
    const context = await browser.newContext({ viewport: { width: 1280, height: 2400 }, locale: 'zh-CN', reducedMotion: 'no-preference' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const frames = () => page.evaluate(() => window.historyFrames)
    const shown = async (turns: number) =>
      expect.poll(async () => (await frames()).filter(frame => frame.turns === turns).length).toBeGreaterThan(3)
    const staysInPlace = (samples: HistoryFrame[]) => {
      expect(samples.every(frame => frame.drawn)).toBe(true)
      const tops = samples.map(frame => frame.top)
      expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(1)
    }
    let release = () => {}
    try {
      await page.addInitScript(watchHistoryFrames)
      await enrollBrowser(page, host, { name: '短页', scopes: ['admin'] })
      await settleShell(page)

      await openSession(page, sessionId)
      await shown(14)
      const quick = await frames()
      staysInPlace(quick)

      // Opening the cached detail must draw the turns already read, at the same position.
      await page.keyboard.press('Alt+KeyN')
      await page.locator('.workbench-home').waitFor()
      await page.evaluate(() => void (window.historyFrames.length = 0))
      await openSession(page, sessionId)
      await shown(14)
      const cached = await frames()
      staysInPlace(cached)
      expect(cached.every(frame => frame.turns === 14 && frame.top === quick.at(-1)!.top)).toBe(true)

      // Hold the real earlier page. All ten newest turns must be legible while waiting, even on the first frame.
      const held = new Promise<void>(done => (release = done))
      await page.route('**/history?before=*', async route => {
        await held
        await route.fallback()
      })
      await page.reload()
      await settleShell(page)
      await openSession(page, sessionId)
      await shown(10)
      release()
      await shown(14)
      staysInPlace(await frames())
    } finally {
      release()
      await context.close()
    }
  })
})
