import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { loadavg } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { AgentRoomDetail, AppSnapshot, CustomAgent, TaskDetail } from '@latch-code/protocol'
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
async function measureTyping(page: Page, editor = page.locator('.composer-stack .cm-content:visible').first()) {
  await editor.focus()
  await expect
    .poll(() => editor.evaluate(node => node instanceof HTMLElement && node === document.activeElement && node.isContentEditable))
    .toBe(true)
  const text = 'abcdefghijklmnopqrstuvwx'
  const probe = await editor.evaluateHandle(element => {
    const samples: number[] = []
    const onKey = (event: Event) => {
      const at = event.timeStamp
      requestAnimationFrame(() => setTimeout(() => samples.push(performance.now() - at), 0))
    }
    element.addEventListener('keydown', onKey)
    return {
      samples,
      finish: () => element.removeEventListener('keydown', onKey),
    }
  })
  try {
    await page.keyboard.type(text, { delay: 80 })
    await expect.poll(() => editor.textContent()).toBe(text)
    await expect.poll(() => probe.evaluate(record => record.samples.length)).toBe(text.length)
    return await probe.evaluate(record => record.samples)
  } finally {
    await probe.evaluate(record => record.finish())
    await probe.dispose()
  }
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
      const label = process.env.LATCH_SPACE_LABEL ?? 'local'
      if (!/^[a-z0-9-]{1,48}$/u.test(label)) throw new Error('Invalid benchmark label')
      const output = 'test-results/space-performance'
      await page.keyboard.press('Meta+Shift+Digit1')
      await transcript.getByText(codePrompt, { exact: true }).first().waitFor()
      let keys: number[]
      try {
        keys = await measureTyping(page)
      } catch (error) {
        // A lost keystroke fails the run, but the earlier, complete switching measurements are
        // still useful for diagnosis. Never replace a successful run or persist the input.
        if (soak) {
          await mkdir(output, { recursive: true })
          await writeFile(join(output, label + '-switches-only.json'), JSON.stringify({ samples, heap }, null, 2) + '\n')
        }
        throw error
      }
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

// Opt in with LATCH_ROOM_BENCH=1. Two Code streams remain active while typing into a streaming room.
// A high-DPI browser viewport exercises rendering. It cannot measure the window compositor or display power.
it.skipIf(process.env.LATCH_ROOM_BENCH !== '1')('measures room input beside two simultaneous Code streams', async () => {
  const label = process.env.LATCH_SPACE_LABEL ?? 'local'
  if (!/^[a-z0-9-]{1,48}$/u.test(label)) throw new Error('Invalid benchmark label')
  const cpu = Number(process.env.LATCH_ROOM_CPU ?? '1')
  const model = { providerId: 'room-benchmark', model: 'fixture' }
  const stopStreams = new AbortController()
  let active = 0
  const plugin: HarnessPlugin = {
    id: model.providerId,
    name: 'Room fixture',
    version: '1',
    description: 'Local streams',
    activate(ctx) {
      ctx.registerProvider({
        id: model.providerId,
        name: 'Room fixture',
        model: model.model,
        async *stream({ signal }) {
          active++
          try {
            for (let index = 0; !stopStreams.signal.aborted && !signal.aborted && index < 1600; index++) {
              yield { type: 'text', text: '核对第 ' + (index + 1) + ' 项。' + (index % 12 === 11 ? '\n\n' : '') }
              await delay(45)
            }
            yield { type: 'finish', reason: 'stop' }
          } finally {
            active--
          }
        },
      })
    },
  }
  const host = await startTestHost({ demo: false, providerId: model.providerId, plugins: [plugin] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '验收助手', harnessId: 'standard', mode: 'agent', skills: [], model },
    })
    const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '并行验收', memberIds: [agent.id] },
    })
    const page = await browser.newPage({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 2, locale: 'zh-CN' })
    await enrollBrowser(page, host, { name: 'Room bench' })
    const device = host.host.security.devices.list().find(item => item.name === 'Room bench')!
    expect((await owner.confirmed('devices/' + device.id, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await page.locator('#session-navigation .agent-room-nav-row').filter({ hasText: '并行验收' }).click()
    const editor = page.locator('.agent-room-input-wrap .cm-content:visible')
    await editor.waitFor()
    const cdp = await page.context().newCDPSession(page)
    if (cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu })
    await owner.json('agent-rooms/' + room.room.id + '/messages', {
      method: 'POST',
      body: { requestId: randomUUID(), targetAgentId: agent.id, text: '逐项复核' },
    })
    for (let i = 1; i <= 2; i++) {
      await host.host.bridge.createTask({ prompt: '代码会话 ' + i, mode: 'chat', model, requestId: randomUUID() })
    }
    await expect.poll(() => active, { timeout: 10000 }).toBe(3)
    const output = page.locator('.agent-room-msg-agent').last()
    await expect.poll(() => output.textContent()).toContain('核对第')
    const results = []
    // Counterbalance order: a longer reply should not systematically penalise either mode.
    for (const reduce of [false, true, true, false]) {
      await cdp.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-transparency', value: reduce ? 'reduce' : 'no-preference' }],
      })
      await editor.fill('')
      await delay(400)
      const before = await output.textContent()
      const probe = await page.evaluateHandle(() => {
        const gaps: number[] = []
        const long: number[] = []
        const observer = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) long.push(entry.duration)
        })
        observer.observe({ type: 'longtask' })
        let previous = 0
        let frame = 0
        const sample = (at: number) => {
          if (previous) gaps.push(at - previous)
          previous = at
          frame = requestAnimationFrame(sample)
        }
        frame = requestAnimationFrame(sample)
        return () => {
          cancelAnimationFrame(frame)
          observer.disconnect()
          const rail = getComputedStyle(document.querySelector('.work-rail')!)
          return { gaps, long, sheen: rail.boxShadow !== 'none', filter: rail.backdropFilter, scale: devicePixelRatio }
        }
      })
      const keys = await measureTyping(page, editor)
      const metrics = await probe.evaluate(stop => stop())
      await probe.dispose()
      expect(metrics.filter).toBe('none')
      expect(metrics.scale).toBe(2)
      expect(keys).toHaveLength(24)
      expect(await output.textContent()).not.toBe(before)
      expect(active).toBe(3)
      results.push({ reduce, cpu, load: loadavg()[0], keys, ...metrics })
    }
    stopStreams.abort()
    await expect.poll(() => active).toBe(0)
    const directory = 'test-results/space-performance'
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, label + '-room.json'), JSON.stringify(results, null, 2) + '\n')
  } finally {
    stopStreams.abort()
    await browser.close()
    await host.close()
  }
})
