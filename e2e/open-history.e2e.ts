import { randomUUID } from 'node:crypto'
import { chromium, type Browser } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSession } from './helpers/layout.ts'

interface HistoryFrame {
  turns: number
  opacity: number
  /** The watched prompt's top in the viewport. */
  top: number
  /** Space above the first prompt that could be occupied by the preceding page. */
  gap: number
}

declare global {
  interface Window {
    historyFrames: HistoryFrame[]
    unreadableHistoryFrames: number
  }
}

const afterPaint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))

/** Sample only frames that actually draw the conversation, including any partial page before the previous turns arrive. */
function watchHistoryFrames(promptId: string) {
  window.historyFrames = []
  window.unreadableHistoryFrames = 0
  const channel = new MessageChannel()
  const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
  channel.port1.onmessage = () => {
    let drawn = false
    const scroller = document.querySelector('main.workspace:not([inert]) .transcript')
    const turns = scroller?.querySelectorAll('.message-user[data-message-id], [data-message-id] .message-user')
    const first = turns?.[0]
    const row = scroller?.querySelector(`[data-message-id="${CSS.escape(promptId)}"]`)
    const prompt = row?.matches('.message-user') ? row : row?.querySelector('.message-user')
    if (scroller && turns && first && prompt?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      const pane = scroller.getBoundingClientRect()
      const box = prompt.getBoundingClientRect()
      // A sibling loading surface can cover rows already mounted for measurement. Only a legible row counts.
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      if (hit && prompt.contains(hit)) {
        drawn = true
        window.historyFrames.push({
          turns: turns.length,
          opacity: Number(getComputedStyle(prompt.closest('.transcript-content')!).opacity),
          top: Math.round(box.top),
          gap: Math.round(Math.max(0, first.getBoundingClientRect().top - pane.top)),
        })
      }
    }
    if (!drawn) window.unreadableHistoryFrames++
    next()
  }
  next()
}

describe('opening a session on a short newest page', () => {
  let host: TestHost
  let browser: Browser
  let sessionId: string
  let otherSessionId: string
  let firstPromptId: string
  let lastPromptId: string
  const turns = 22
  beforeAll(async () => {
    host = await startTestHost()
    browser = await chromium.launch(browserLaunchOptions())
    const owner = await host.enroll({ listener: 'unix' })
    const ask = (path: string, prompt: string) =>
      owner.json<{ sessionId: string }>(path, { method: 'POST', body: { prompt, mode: 'chat', requestId: randomUUID() } })
    sessionId = (await ask('tasks', '第 0 问')).sessionId
    const idle = () => vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle'))
    await idle()
    for (let turn = 1; turn < turns; turn++) {
      await ask(`tasks/${sessionId}/prompt`, `第 ${turn} 问`)
      await idle()
    }
    const history = await owner.json<TaskDetail>(`tasks/${sessionId}`)
    firstPromptId = history.messages.find(message => message.role === 'user')!.id
    lastPromptId = history.messages.findLast(message => message.role === 'user')!.id
    otherSessionId = (await ask('tasks', '另一条记录')).sessionId
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  async function setup(height: number, promptId = lastPromptId) {
    const page = await browser.newPage({ viewport: { width: 1440, height }, locale: 'zh-CN', reducedMotion: 'no-preference' })
    await page.addInitScript(watchHistoryFrames, promptId)
    await enrollBrowser(page, host, { name: '短页', scopes: ['admin'] })
    const row = page.locator(`#session-navigation [data-task-id="${sessionId}"]`)
    return {
      page,
      open: () => row.click(),
      frames: () => page.evaluate(() => window.historyFrames),
      filled: () => page.waitForFunction(count => window.historyFrames.filter(frame => frame.turns === count).length >= 4, turns),
    }
  }

  const aligned = (samples: HistoryFrame[]) => {
    const last = samples.at(-1)!
    expect(last.turns).toBe(turns)
    expect(samples.every(frame => frame.opacity === 1)).toBe(true)
    // Before the first turn scrolls out of view, only the transcript's normal top padding may precede it.
    expect(Math.max(...samples.map(frame => frame.gap))).toBeLessThan(32)
    expect(samples.every(frame => Math.abs(frame.top - last.top) <= 1)).toBe(true)
  }
  it('shows a filled first frame when switching to a cold or warm session', async () => {
    const { page, open, frames, filled } = await setup(3200)
    try {
      // Let the short page commit and paint twice if it can. A response on loopback alone can beat the next paint.
      await page.route(
        '**/history?before=*',
        async route => {
          await page.evaluate(afterPaint)
          await route.fallback()
        },
        { times: 1 },
      )
      await open()
      await filled()
      const quick = await frames()
      aligned(quick)

      await page.locator(`#session-navigation [data-task-id="${otherSessionId}"]`).click()
      await page.locator('.transcript').getByText('另一条记录', { exact: true }).first().waitFor()
      await page.evaluate(() => void (window.historyFrames.length = 0))
      await open()
      await filled()
      const cached = await frames()
      aligned(cached)
      expect(cached.every(frame => frame.turns === turns && frame.top === quick.at(-1)!.top)).toBe(true)

      // The active row can be revalidated without removing the earlier page already being read.
      await page.evaluate(() => {
        window.historyFrames.length = 0
        window.unreadableHistoryFrames = 0
      })
      const refresh = page.waitForResponse('**/api/snapshot*')
      await open()
      await refresh
      await filled()
      expect((await frames()).every(frame => frame.turns === turns)).toBe(true)
      expect(await page.evaluate(() => window.unreadableHistoryFrames)).toBe(0)
    } finally {
      await page.close()
    }
  })

  it('keeps the reader on the first prompt while the new stream refreshes an earlier reply', async () => {
    const { page, open, frames, filled } = await setup(900, firstPromptId)
    const { bridge } = host.host
    const read = bridge.detail.bind(bridge)
    const details = vi.spyOn(bridge, 'detail')
    try {
      await openSession(page, sessionId)
      const pane = page.locator('main.workspace:not([inert]) .transcript')
      await pane.hover()
      await page.mouse.wheel(0, -10_000)
      await pane.locator(`[data-message-id="${firstPromptId}"]`).waitFor({ state: 'attached' })
      // The newly prepended page keeps the previous top row in place. Scroll through that page too.
      await page.mouse.wheel(0, -10_000)
      await filled()
      const top = (await frames()).at(-1)!.top
      await openSession(page, otherSessionId)
      await page.evaluate(() => void (window.historyFrames.length = 0))
      const connected = page.waitForResponse(`**/api/events?*sessionId=${sessionId}*`)
      await open()
      await connected
      await filled()
      await page.evaluate(() => void (window.unreadableHistoryFrames = 0))

      // An update to an old row (e.g. a subagent's output) is absent from the new subscription's first full tail.
      const text = '早期回复有了新进展'
      const reply = (await read(sessionId)).messages.find(message => message.role === 'assistant')!
      const changed = Object.freeze({ ...reply, text })
      details.mockImplementation(async id => {
        const detail = await read(id)
        if (id !== sessionId) return detail
        return { ...detail, messages: detail.messages.map(row => (row.id === reply.id ? changed : row)) }
      })
      let reads = 0
      await page.route('**/history?before=*', async route => {
        const response = await route.fetch()
        reads++
        // Even a fast local reply must leave time to paint a partially discarded transcript.
        await page.evaluate(afterPaint)
        await route.fulfill({ response })
      })
      await bridge.updateMeta(sessionId, {}) // Notify the Host without changing anything else on the page.
      await pane.getByText(text, { exact: true }).waitFor()
      await page.evaluate(afterPaint)
      expect(reads).toBe(1)
      expect(await page.evaluate(() => window.unreadableHistoryFrames)).toBe(0)
      expect((await frames()).every(frame => frame.turns === turns && Math.abs(frame.top - top) <= 1)).toBe(true)
    } finally {
      details.mockRestore()
      await page.close()
    }
  })

  it('keeps a visible loading state until a slow first read fills the pane', async () => {
    const { page, open, frames, filled } = await setup(3200)
    let release = () => {}
    try {
      const held = new Promise<void>(done => (release = done))
      let readStarted = () => {}
      const reading = new Promise<void>(done => (readStarted = done))
      await page.route('**/history?before=*', async route => {
        readStarted()
        await held
        await route.fallback()
      })
      await open()
      await reading
      await page.waitForTimeout(350)
      expect(await frames()).toHaveLength(0)
      // The wait remains visible and announced until there is enough to draw.
      expect(await page.getByRole('status', { name: '正在读取会话记录' }).isVisible()).toBe(true)
      release()
      await filled()
      aligned(await frames())
    } finally {
      release()
      await page.close()
    }
  })

  it('reads no more than a newest page that already fills its pane, with the overview beside it', async () => {
    const { page, open, frames } = await setup(900)
    try {
      let reads = 0
      page.on('request', request => {
        if (request.url().includes('/history?before=')) reads++
      })
      await open()
      await page.locator('.session-overview').waitFor()
      await expect.poll(async () => (await frames()).length).toBeGreaterThan(3)
      await page.waitForTimeout(300)
      expect((await frames()).every(frame => frame.turns === 10 && frame.gap < 32)).toBe(true)
      expect(reads).toBe(0)
      // It is read once the reader nears the top.
      const pane = page.locator('main.workspace:not([inert]) .transcript')
      await pane.hover()
      await page.mouse.wheel(0, -10_000)
      await pane.locator(`[data-message-id="${firstPromptId}"]`).waitFor({ state: 'attached' })
    } finally {
      await page.close()
    }
  })

  it('starts the complete history at the normal top inset when even all pages are short', async () => {
    const { page, open, filled, frames } = await setup(6000)
    try {
      await open()
      await filled()
      const samples = await frames()
      expect(samples.every(frame => frame.turns === turns && frame.gap < 32)).toBe(true)
    } finally {
      await page.close()
    }
  })

  it('offers the available page and retries when an earlier page fails during opening', async () => {
    const { page, open, filled, frames } = await setup(3200)
    try {
      await page.route('**/history?before=*', route => route.fulfill({ status: 500, json: { message: 'fixture read failed' } }), {
        times: 1,
      })
      await open()
      const retry = page.getByRole('button', { name: '重试', exact: true }).and(page.locator('.older-history-action'))
      await retry.waitFor()
      await expect.poll(async () => (await frames()).at(-1)?.turns).toBe(10)
      await retry.click()
      await filled()
      await retry.waitFor({ state: 'detached' })
    } finally {
      await page.close()
    }
  })
})
