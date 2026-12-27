import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { chromium, type Locator, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import { seedLegacyAgents } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { showShelvesWhole } from './helpers/layout.ts'

/** Shortcuts restore a conversation in both versions. A sidebar segment changes only the list now. */
async function switchConversation(page: Page, control: Locator, text: string, code: boolean) {
  const timed = control.evaluate(
    (button, message) =>
      new Promise<{ switchMs: number; transcriptMs: number }>((resolve, reject) => {
        function pressed(event: KeyboardEvent) {
          if (event.code !== 'Digit1' && event.code !== 'Digit2') return
          document.removeEventListener('keydown', pressed, true)
          const start = event.timeStamp
          let selectedAt: number | undefined
          function measure() {
            const elapsed = performance.now() - start
            if (selectedAt === undefined && button.getAttribute('aria-checked') === 'true') selectedAt = elapsed
            if (selectedAt !== undefined && document.querySelector('.transcript-shell')?.textContent?.includes(message)) {
              const switchMs = selectedAt
              requestAnimationFrame(() => resolve({ switchMs, transcriptMs: performance.now() - start }))
            } else if (elapsed > 10_000) reject(new Error('The destination conversation did not appear'))
            else requestAnimationFrame(measure)
          }
          requestAnimationFrame(measure)
        }
        document.addEventListener('keydown', pressed, true)
        button.setAttribute('data-measuring-switch', '')
      }),
    text,
  )
  await page.locator('[data-measuring-switch]').waitFor({ state: 'attached' })
  await page.keyboard.press(code ? 'Meta+Shift+Digit1' : 'Meta+Shift+Digit2')
  const result = await timed
  await control.evaluate(button => button.removeAttribute('data-measuring-switch'))
  return result
}

/** A sidebar row: from the click to the frame where the row is current and its transcript shows `text`. */
async function openRow(page: Page, row: Locator, text: string) {
  const timed = row.evaluate(
    (button, message) =>
      new Promise<number>((resolve, reject) => {
        button.addEventListener(
          'click',
          event => {
            const start = event.timeStamp
            function measure() {
              const elapsed = performance.now() - start
              if (
                button.getAttribute('aria-current') === 'page'
                && document.querySelector('.transcript-shell')?.textContent?.includes(message)
              )
                requestAnimationFrame(() => resolve(performance.now() - start))
              else if (elapsed > 10_000) reject(new Error('The opened conversation did not appear'))
              else requestAnimationFrame(measure)
            }
            requestAnimationFrame(measure)
          },
          { capture: true, once: true },
        )
        button.setAttribute('data-measuring-open', '')
      }),
    text,
  )
  await page.locator('[data-measuring-open]').waitFor({ state: 'attached' })
  await row.click()
  const result = await timed
  await row.evaluate(button => button.removeAttribute('data-measuring-open'))
  return result
}

/** Keydown to the task after the next animation frame, as in the backdrop benchmark. */
async function measureTyping(page: Page) {
  const editor = page.locator('.composer-stack .cm-content:visible').first()
  await editor.focus()
  const text = 'abcdefghijklmnopqrstuvwx'
  const measured = editor.evaluate(
    (element, count) =>
      new Promise<number[]>(resolve => {
        const samples: number[] = []
        const onKey = (event: Event) => {
          const at = event.timeStamp
          requestAnimationFrame(() =>
            setTimeout(() => {
              samples.push(performance.now() - at)
              if (samples.length === count) {
                element.removeEventListener('keydown', onKey)
                resolve(samples)
              }
            }, 0),
          )
        }
        element.addEventListener('keydown', onKey)
        element.setAttribute('data-measuring-typing', '')
      }),
    text.length,
  )
  await page.locator('[data-measuring-typing]').waitFor({ state: 'attached' })
  await page.keyboard.type(text, { delay: 80 })
  await expect.poll(() => editor.textContent()).toBe(text)
  return measured
}

it.skipIf(process.env.LATCH_SPACE_BENCH !== '1')(
  'measures switching between two open conversations and typing beside 60 Code sessions',
  async () => {
    // The sample conversation is 通用's, which only a data directory an earlier version left still has.
    const host = await startTestHost({ seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }) })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const codePrompt = '性能样本 Code 会话'
      const generalPrompt = '性能样本通用会话'
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt: codePrompt, mode: 'chat' },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status, { timeout: 20_000 }).toBe('idle')
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' })
      let snapshots = 0,
        details = 0
      page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path === '/link/api/snapshot') snapshots++
        if (/^\/link\/api\/tasks\/[^/]+$/u.test(path) && request.method() === 'GET') details++
      })
      // Only the filler sidebar rows are synthesized. Both open chats, reads, writes and event streams use the test Host.
      await page.route('**/link/api/snapshot*', async route => {
        const response = await fetchUnconditional(route)
        const snapshot = (await response.json()) as AppSnapshot
        const source = snapshot.tasks?.find(task => task.id === sessionId)
        if (!source) return route.fulfill({ response })
        const rows = Array.from({ length: 59 }, (_, i) => ({ ...source, id: 'fixture-' + i, title: '已完成的会话 ' + i }))
        return fulfillModifiedJson(route, response, { ...snapshot, tasks: [...snapshot.tasks, ...rows] })
      })
      await enrollBrowser(page, host, { name: '交互验收' })
      const device = host.host.security.devices.list().find(device => device.name === '交互验收')!
      expect((await owner.confirmed('devices/' + device.id, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await page.reload()
      await connected(page)
      // Sixty rows on one shelf: shown whole, as the measurement means them all.
      await page.locator('#session-navigation button.session-more').waitFor()
      await showShelvesWhole(page)
      await page.locator('#session-navigation [data-task-id="' + sessionId + '"]').click()
      const transcript = page.locator('.transcript-shell')
      await transcript.getByText(codePrompt, { exact: true }).first().waitFor()
      const control = (name: string) => page.locator('#session-navigation .space-switch [role="radio"]').nth(name === 'Code' ? 0 : 1)
      await page.keyboard.press('Meta+Shift+Digit2')
      await page.getByRole('navigation', { name: '我的 Agent', exact: true }).locator('[data-agent-id="general"]').first().click()
      const input = page.getByRole('textbox', { name: '给通用发消息', exact: true })
      await input.fill(generalPrompt)
      await input.press('Meta+Enter')
      await transcript.getByText(generalPrompt, { exact: true }).first().waitFor()
      await expect.poll(async () => (await owner.json<AppSnapshot>('snapshot')).tasks.find(task => task.generalChat)?.status).toBe('idle')

      const samples = []
      const heap = []
      const soak = process.env.LATCH_SPACE_SOAK === '1'
      const cdp = soak ? await page.context().newCDPSession(page) : undefined
      for (let i = 0; i < (soak ? 112 : 16); i++) {
        const code = i % 2 === 0
        const space = code ? 'Code' : '我的 Agent'
        await page.waitForTimeout(250)
        snapshots = 0
        details = 0
        const result = await switchConversation(page, control(space), code ? codePrompt : generalPrompt, code)
        await page.waitForTimeout(250)
        const rows = page.locator('#session-navigation .session-item')
        if (code) expect(await rows.count()).toBe(60)
        samples.push({ space, ...result, snapshots, details, hiddenMenuItems: await rows.locator('[role^="menuitem"]').count() })
        // Sample on the same space after warm-up. Explicit GC keeps garbage awaiting collection out of the comparison.
        if (cdp && (i + 1) % 32 === 16) {
          await cdp.send('HeapProfiler.collectGarbage')
          const { usedSize } = await cdp.send('Runtime.getHeapUsage')
          const { nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters')
          heap.push({ switches: i + 1, usedSize, nodes, jsEventListeners })
        }
      }
      await page.keyboard.press('Meta+Shift+Digit1')
      await transcript.getByText(codePrompt, { exact: true }).first().waitFor()
      const keys = await measureTyping(page)
      const label = process.env.LATCH_SPACE_LABEL ?? 'local'
      if (!/^[a-z0-9-]{1,48}$/u.test(label)) throw new Error('Invalid benchmark label')
      const output = 'test-results/space-performance'
      await mkdir(output, { recursive: true })
      await writeFile(join(output, label + '.json'), JSON.stringify({ keys, samples, ...(soak ? { heap } : {}) }, null, 2) + '\n')
    } finally {
      await browser.close()
      await host.close()
    }
  },
  process.env.LATCH_SPACE_SOAK === '1' ? 300_000 : 120_000,
)

// Opening sessions this page has never shown: a click on arrival against a click after the pointer rested on the row.
it.skipIf(process.env.LATCH_SPACE_BENCH !== '1')(
  'measures opening a never-opened session from the sidebar, clicked at once or after resting on its row',
  async () => {
    const paragraph = '这是一段固定的历史回复，用来让每个会话的正文有实际的读取与绘制成本。'
    const plugin: HarnessPlugin = {
      id: 'space-benchmark',
      name: '固定会话夹具',
      version: '1',
      description: 'Local deterministic provider; no model network',
      activate(ctx) {
        ctx.registerProvider({
          id: 'space-benchmark',
          name: '固定会话夹具',
          model: 'fixture',
          async *stream() {
            yield { type: 'text', text: paragraph.repeat(60) }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host = await startTestHost({ demo: false, plugins: [plugin] })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      await host.enroll({ listener: 'unix' })
      const bridge = host.host.bridge
      const sessions: Array<{ id: string; marker: string }> = []
      for (let i = 0; i < 25; i++) {
        const marker = `预读样本 ${i} 号`
        const { sessionId } = await bridge.createTask({
          prompt: marker,
          requestId: randomUUID(),
          mode: 'chat',
          model: { providerId: 'space-benchmark', model: 'fixture' },
        })
        const settle = () =>
          expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { interval: 5, timeout: 20_000 }).toBe('idle')
        await settle()
        for (let turn = 1; turn < 6; turn++) {
          await bridge.prompt(sessionId, `${marker} 第 ${turn} 轮`, randomUUID())
          await settle()
        }
        sessions.push({ id: sessionId, marker })
      }
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' })
      await enrollBrowser(page, host, { name: '预读验收', scopes: ['view', 'run'] })
      await connected(page)
      const row = (id: string) => page.locator('#session-navigation [data-task-id="' + id + '"]')
      const first = sessions[0]!
      await page.locator('#session-navigation button.session-more').waitFor()
      await showShelvesWhole(page)
      await row(first.id).click()
      await page.locator('.transcript-shell').getByText(first.marker, { exact: true }).first().waitFor()
      const throttle = Number(process.env.LATCH_SPACE_THROTTLE ?? '1')
      const cdp = await page.context().newCDPSession(page)
      if (throttle > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle })
      const samples: Array<{ arm: 'click' | 'rest'; ms: number }> = []
      for (const [index, session] of sessions.slice(1).entries()) {
        const arm = index % 2 === 0 ? 'click' : 'rest'
        // Away from the list, so the next row is entered only by the click or the rest below.
        await page.mouse.move(900, 450)
        await delay(300)
        const target = row(session.id)
        await target.scrollIntoViewIfNeeded()
        if (arm === 'rest') {
          await target.hover()
          await delay(400)
        }
        samples.push({ arm, ms: await openRow(page, target, session.marker) })
        await delay(300)
      }
      const summary = (arm: 'click' | 'rest') => {
        const values = samples
          .filter(sample => sample.arm === arm)
          .map(sample => sample.ms)
          .toSorted((a, b) => a - b)
        return { count: values.length, p50: values[Math.floor(values.length / 2)], max: values.at(-1), values }
      }
      const label = process.env.LATCH_SPACE_LABEL ?? 'local'
      if (!/^[a-z0-9-]{1,48}$/u.test(label)) throw new Error('Invalid benchmark label')
      const output = 'test-results/space-performance'
      await mkdir(output, { recursive: true })
      await writeFile(
        join(output, label + '-open.json'),
        JSON.stringify({ throttle, click: summary('click'), rest: summary('rest'), samples }, null, 2) + '\n',
      )
    } finally {
      await browser.close()
      await host.close()
    }
  },
  300_000,
)
