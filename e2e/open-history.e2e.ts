import { randomUUID } from 'node:crypto'
import { chromium, type Browser } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openPanelTab, openSession } from './helpers/layout.ts'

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
    loadingDrawn: boolean
    loadingFlashed: boolean
  }
}

const afterPaint = () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))

/** Sample only frames that actually draw the conversation, including any partial page before the previous turns arrive. */
function watchHistoryFrames(promptId: string) {
  window.historyFrames = []
  window.unreadableHistoryFrames = 0
  window.loadingDrawn = false
  window.loadingFlashed = false
  const channel = new MessageChannel()
  const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
  channel.port1.onmessage = () => {
    let drawn = false
    const scroller = document.querySelector('main.workspace:not([inert]) .transcript')
    const loader = scroller?.querySelector('.transcript-loading')
    if (loader) {
      const opacity = Number(getComputedStyle(loader).opacity)
      if (window.loadingDrawn && opacity < 1) window.loadingFlashed = true
      if (opacity === 1) window.loadingDrawn = true
    }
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
  it('reads the earlier page only when a query needs it and finds the first turn', async () => {
    const { page, open } = await setup(540)
    try {
      const loads: string[] = []
      page.on('request', request => {
        if (new URL(request.url()).pathname.endsWith('/' + sessionId + '/history')) loads.push(request.method())
      })
      await open()
      await page.locator(`[data-message-id="${lastPromptId}"]`).waitFor()
      await page.evaluate(afterPaint)
      expect(loads).toHaveLength(0)
      await page.keyboard.press('Meta+f')
      const search = page.getByRole('search', { name: '会话内查找', exact: true })
      const field = search.getByRole('searchbox')
      await field.waitFor()
      await page.evaluate(afterPaint)
      expect(loads).toHaveLength(0)
      await field.fill('第 0 问')
      await expect.poll(() => loads.length).toBe(1)
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              [...(CSS.highlights.get('latch-find-current') ?? [])][0]?.startContainer.parentElement?.closest<HTMLElement>(
                '[data-message-id]',
              )?.dataset.messageId,
          ),
        )
        .toBe(firstPromptId)
      await field.press('Escape')
      await search.waitFor({ state: 'hidden' })
      expect(loads).toHaveLength(1)
    } finally {
      await page.close()
    }
  })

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
      // The page waits 120 ms for the earlier turns, then shows the ones it has. Two slow paints alone can take that
      // long, so the deadline is held: this case is about a read that arrives before it.
      const restoreTimers = await page.evaluateHandle(() => {
        const original = window.setTimeout
        window.setTimeout = new Proxy(original, {
          apply(run, context, args: [TimerHandler, number?, ...unknown[]]) {
            if (args[1] === 120) args[1] = 60_000
            return Reflect.apply(run, context, args)
          },
        })
        return () => (window.setTimeout = original)
      })
      await open()
      await filled()
      await restoreTimers.evaluate(restore => restore())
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

  it.each([3200, 6000])('lets the reader use a short tail while a slow page fills in above it at %i px', async height => {
    const { page, open, frames, filled } = await setup(height)
    let release!: () => void
    let releaseTail!: () => void
    let readStarted!: () => void
    const tail = new Promise<void>(done => (releaseTail = done))
    const held = new Promise<void>(done => (release = done))
    const reading = new Promise<void>(done => (readStarted = done))
    try {
      await page.route(`**/tasks/${sessionId}?history=tail`, async route => {
        await tail
        await route.fallback()
      })
      await page.route('**/history?before=*', async route => {
        readStarted()
        await held
        await route.fallback()
      })
      await open()
      // A slow detail and a slow fill page share one loading surface, even through the pre-paint measurement.
      await page.waitForFunction(() => window.loadingDrawn)
      releaseTail()
      await reading
      // A stalled older read must not keep an authorized, already mounted answer hidden.
      await page.waitForFunction(() => window.historyFrames.length >= 3, undefined, { timeout: 1500 })
      const first = await frames()
      expect(first.every(frame => frame.turns === 10 && frame.opacity === 1)).toBe(true)
      expect(await page.evaluate(() => window.loadingFlashed)).toBe(false)
      expect(await page.getByRole('status', { name: '正在读取会话记录' }).count()).toBe(0)
      expect(await page.locator('.older-history[role="status"]').isVisible()).toBe(true)
      // No placeholder turns stand above the tail while the page is read: only the row's spinner.
      expect(await page.locator('.older-history .ui-skeleton').count()).toBe(0)
      expect(await page.locator('.transcript-content').getAttribute('inert')).toBeNull()
      await page.evaluate(() => void (window.unreadableHistoryFrames = 0))
      release()
      await filled()
      const samples = await frames()
      expect(samples.at(-1)!.turns).toBe(turns)
      expect(samples.every(frame => Math.abs(frame.top - first[0].top) <= 1)).toBe(true)
      expect(await page.evaluate(() => window.unreadableHistoryFrames)).toBe(0)
    } finally {
      releaseTail()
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
      const toggle = page.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true })
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
      await openPanelTab(page, '概要')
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

  it('restores a reader without treating all history as new after a scope change cleared the cached detail', async () => {
    const { page, open } = await setup(900)
    let release!: () => void
    const held = new Promise<void>(done => (release = done))
    try {
      await openSession(page, sessionId)
      const pane = page.locator('main.workspace:not([inert]) .transcript')
      await pane.hover()
      await page.mouse.wheel(0, -220)
      const latest = page.getByRole('button', { name: '回到最新', exact: true })
      await latest.waitFor()
      await openSession(page, otherSessionId)
      await page.mouse.move(800, 450)
      const owner = await host.enroll({ listener: 'unix' })
      const device = await page.evaluate(async () => {
        const snapshot: AppSnapshot = await (await fetch('/link/api/snapshot')).json()
        return { id: snapshot.device.id, dataScope: snapshot.device.dataScope }
      })
      const dataScope = device.dataScope === 'all' ? 'work' : 'all'
      const changed = page.waitForResponse(async res => {
        if (new URL(res.url()).pathname !== '/link/api/snapshot' || !res.ok()) return false
        const snapshot: AppSnapshot = await res.json()
        return snapshot.device.dataScope === dataScope
      })
      expect((await owner.confirmed(`devices/${device.id}`, { method: 'PATCH', body: { dataScope } })).status).toBe(200)
      await changed
      await page.evaluate(afterPaint)
      await page.route(`**/tasks/${sessionId}?history=tail`, async route => {
        await held
        await route.fallback()
      })
      await open()
      await page.getByRole('status', { name: '正在读取会话记录' }).waitFor()
      await page.evaluate(afterPaint)
      expect(await page.locator('.jump-latest').count()).toBe(0)
      release()
      await pane.locator(`[data-message-id="${lastPromptId}"]`).first().waitFor()
      await latest.waitFor()
      expect(await page.locator('.jump-latest').textContent()).toBe('回到最新')
    } finally {
      release()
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

  it('ends the loading announcement on a refused detail and retries in place', async () => {
    const { page, open, filled } = await setup(3200)
    let refused = true
    try {
      await page.route(`**/tasks/${sessionId}?history=tail`, route =>
        refused ? route.fulfill({ status: 403, json: { error: 'forbidden', message: '拒绝读取' } }) : route.fallback(),
      )
      await open()
      const retry = page.locator('main.workspace:not([inert]) .banner-region').getByRole('button', { name: '重试', exact: true })
      await retry.waitFor()
      expect(await page.getByRole('status', { name: '正在读取会话记录' }).count()).toBe(0)
      refused = false
      await retry.click()
      await filled()
      await retry.waitFor({ state: 'detached' })
    } finally {
      await page.close()
    }
  })
})
