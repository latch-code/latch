import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { HarnessPlugin } from '@latch-code/sdk'
import { chromium, type Locator } from '@playwright/test'
import { expect, it } from 'vitest'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { openSession, showShelvesWhole } from './helpers/layout.ts'
import { loadEveryStylesheet } from './helpers/usedApp.ts'

const uiDir = resolve(process.env.LATCH_E2E_UI_DIR ?? 'dist/web')
const phone = process.env.LATCH_EVERYDAY_VIEWPORT === 'phone'
const cpu = Number(process.env.LATCH_EVERYDAY_CPU ?? '4')
/** The step whose whole trace is kept, with what restyled each element and the script's samples, to open in DevTools. */
const traced = process.env.LATCH_EVERYDAY_TRACE
/** What the page may take: a movement followed frame by frame, and a press until the page has answered it. */
const BUDGET = { follow: 50, press: 200 }

interface Watch {
  frames: number[]
  long: [at: number, ms: number][]
  presses: [at: number, ms: number][]
}
interface Step {
  name: string
  kind: keyof typeof BUDGET
  /** Longest time between two frames. */
  gap: number
  /** From an input to the frame that shows its answer, the slowest of the step (Event Timing). */
  answer: number
  longTasks: number[]
  /** Style passes and layouts: the largest pass, and what they took together. */
  elements: number
  styleMs: number
  layoutMs: number
}
interface TraceEvent {
  name: string
  ts: number
  dur?: number
  args: { elementCount?: number }
}

const reply = Array.from(
  { length: 8 },
  (_, part) =>
    `### 小节 ${part + 1}\n\n这一段说明第 ${part + 1} 步怎么做，涉及 \`packages/core/src/runtime.ts\` 与 **三个** 要点：\n\n`
    + `- 先读配置\n- 再写入 \`config.json\`\n- 最后核对结果\n\n\`\`\`ts\nconst value${part} = await read('a-${part}')\nconsole.log(value${part})\n\`\`\`\n`,
).join('\n')

const plugin: HarnessPlugin = {
  id: 'everyday-benchmark',
  name: '日常操作夹具',
  version: '1',
  description: 'Local deterministic provider; no model network',
  activate(ctx) {
    ctx.registerProvider({
      id: 'everyday-benchmark',
      name: '日常操作夹具',
      model: 'fixture',
      async *stream({ messages }) {
        yield { type: 'text', text: messages.findLast(message => message.role === 'user')?.content?.startsWith('长') ? reply : '好的。' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}

// One everyday action after another in an app that has been used for a while: a hundred sessions listed, two of them
// long, and every stylesheet loaded. Playwright's own queries run on the page's main thread, and one by role lays out
// what the browser skips: each step finds what it presses by CSS before its time starts, then only moves, presses and types.
it.skipIf(process.env.LATCH_EVERYDAY_BENCH !== '1')(
  'measures the everyday actions in an app that has been used',
  async () => {
    const label = process.env.LATCH_EVERYDAY_LABEL ?? 'local'
    if (!/^[a-z0-9-]{1,48}$/u.test(label)) throw new Error('Invalid benchmark label')
    const host = await startTestHost({ demo: false, plugins: [plugin], uiDir })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      await host.enroll({ listener: 'unix' })
      const bridge = host.host.bridge
      const model = { providerId: 'everyday-benchmark', model: 'fixture' }
      const start = async (prompt: string) => (await bridge.createTask({ prompt, requestId: randomUUID(), mode: 'chat', model })).sessionId
      const settled = (id: string) =>
        expect.poll(async () => (await bridge.detail(id)).summary.status, { interval: 5, timeout: 20_000 }).toBe('idle')
      const long = async (name: string) => {
        const id = await start(`长会话 ${name} 0`)
        await settled(id)
        for (let turn = 1; turn < 10; turn++) {
          await bridge.prompt(id, `长会话 ${name} ${turn}`, randomUUID())
          await settled(id)
        }
        return id
      }
      for (let index = 0; index < 98; index++) await start(`其他会话 ${index}`)
      const [first, second] = await Promise.all([long('甲'), long('乙')])
      const context = await browser.newContext({
        viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        ...(phone ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}),
      })
      const page = await context.newPage()
      page.setDefaultTimeout(8_000)
      await enrollBrowser(page, host, { name: '日常操作', scopes: ['view', 'run'] })
      if (!phone) await showShelvesWhole(page)
      await openSession(page, first)
      await loadEveryStylesheet(page, uiDir)
      await page.evaluate(() => {
        const watch: Watch = { frames: [], long: [], presses: [] }
        Object.assign(window, { everyday: watch })
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) watch.long.push([entry.startTime, entry.duration])
        }).observe({ type: 'longtask' })
        new PerformanceObserver(list => {
          for (const entry of list.getEntries())
            if ((entry as PerformanceEventTiming).interactionId) watch.presses.push([entry.startTime, entry.duration])
        }).observe({ type: 'event', durationThreshold: 16 } as PerformanceObserverInit)
        const tick = () => {
          watch.frames.push(performance.now())
          requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      const cdp = await context.newCDPSession(page)
      if (cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu })
      let trace: TraceEvent[] = []
      cdp.on('Tracing.dataCollected', event => {
        trace.push(...(event.value as unknown as TraceEvent[]))
      })
      const output = 'test-results/everyday-performance'
      await mkdir(output, { recursive: true })
      await delay(1_500)

      const steps: Step[] = []
      const step = async (name: string, kind: Step['kind'], act: () => Promise<unknown>, rest = 700) => {
        trace = []
        const whole = ',disabled-by-default-devtools.timeline.invalidationTracking,disabled-by-default-v8.cpu_profiler'
        const categories = `devtools.timeline${name === traced ? whole : ''}`
        await cdp.send('Tracing.start', { categories, transferMode: 'ReportEvents' })
        const from = await page.evaluate(() => performance.now())
        await act()
        await delay(rest)
        const seen = await page.evaluate(from => {
          const { frames, long, presses } = (window as unknown as { everyday: Watch }).everyday
          const at = frames.filter(frame => frame >= from)
          const since = (entries: [number, number][]) => entries.filter(([start]) => start >= from).map(([, ms]) => Math.round(ms))
          return {
            gap: Math.round(Math.max(0, ...at.slice(1).map((frame, index) => frame - at[index]!))),
            longTasks: since(long),
            answer: Math.max(0, ...since(presses)),
          }
        }, from)
        const ended = new Promise<void>(done => cdp.once('Tracing.tracingComplete', () => done()))
        await cdp.send('Tracing.end')
        await ended
        if (name === traced) await writeFile(join(output, `${label}.trace.json`), JSON.stringify({ traceEvents: trace }))
        const sum = (event: string) => Math.round(trace.reduce((ms, item) => ms + (item.name === event ? (item.dur ?? 0) / 1000 : 0), 0))
        const elements = Math.max(0, ...trace.map(item => item.args.elementCount ?? 0))
        steps.push({ name, kind, ...seen, elements, styleMs: sum('UpdateLayoutTree'), layoutMs: sum('Layout') })
        await delay(300)
      }
      const centre = async (locator: Locator) => {
        const box = await locator.filter({ visible: true }).first().boundingBox()
        if (!box) throw new Error('Nothing to press')
        return [box.x + box.width / 2, box.y + box.height / 2] as const
      }
      const press = async (name: string, locator: Locator, rest?: number) => {
        const [x, y] = await centre(locator)
        if (!phone) await page.mouse.move(x, y)
        await delay(200)
        await step(name, 'press', () => (phone ? page.touchscreen.tap(x, y) : page.mouse.click(x, y, { delay: 80 })), rest)
      }
      const scroll = async (name: string, locator: Locator, distance: number) => {
        const [x, y] = await centre(locator)
        await step(name, 'follow', async () => {
          if (phone)
            await cdp.send('Input.synthesizeScrollGesture', { x, y, yDistance: -distance, speed: 1200, gestureSourceType: 'touch' })
          else {
            await page.mouse.move(x, y)
            for (let turn = 0; turn < 8; turn++) {
              await page.mouse.wheel(0, distance / 8)
              await delay(30)
            }
          }
        })
      }
      const named = (within: string, name: string) => page.locator(`${within} button[aria-label="${name}"]`)
      const row = (id: string) => page.locator(`${phone ? '.phone-list' : '.sidebar'} [data-task-id="${id}"]`)
      const typing = async () => {
        await page.locator('.composer-stack .cm-content:visible').first().focus()
        await step('type', 'follow', () => page.keyboard.type('abcdefghijklmnopqrst', { delay: 40 }))
      }

      if (phone) {
        const back = named('.topbar', '返回会话列表')
        await scroll('scroll transcript', page.locator('.transcript'), -900)
        await typing()
        await press('back to the list', back)
        await scroll('scroll list', page.locator('.phone-list-scroll'), 900)
        await scroll('scroll list back', page.locator('.phone-list-scroll'), -1200)
        await press('open another long session', row(second), 1_000)
        await press('back again', back)
        await press('reopen the first long session', row(first), 1_000)
        await press('open the model menu', page.locator('.composer-stack button[aria-haspopup]:visible'))
        await page.keyboard.press('Escape')
        await delay(600)
        await press('leave the session', back)
        await press('open settings', page.locator('.phone-tab[data-entry="settings"]'), 1_000)
        await press('back to sessions', page.locator('.phone-tab[data-entry="sessions"]'), 1_000)
      } else {
        const list = page.locator('.sidebar .session-list')
        await list.evaluate(element => (element.scrollTop = 0))
        await scroll('scroll list', list, 480)
        await list.evaluate(element => (element.scrollTop = 0))
        await scroll('scroll transcript', page.locator('.transcript'), -640)
        const rows: (readonly [number, number])[] = []
        for (let index = 3; index < 15; index++)
          rows.push(await centre(page.locator('.sidebar .session-item').filter({ visible: true }).nth(index)))
        await step('hover twelve rows', 'follow', async () => {
          for (const [x, y] of rows) {
            await page.mouse.move(x, y)
            await delay(30)
          }
        })
        await press('open another long session', row(second), 1_000)
        await press('reopen the first long session', row(first), 1_000)
        await typing()
        await press('shut the sidebar', named('.titlebar', '收起侧栏'))
        await press('open the sidebar', named('.titlebar', '展开侧栏'))
        const [edge, middle] = await centre(page.locator('.sidebar-resize'))
        await step('drag the sidebar', 'follow', async () => {
          await page.mouse.move(edge, middle)
          await page.mouse.down()
          for (let move = 1; move <= 24; move++) {
            await page.mouse.move(edge + move * 3, middle)
            await delay(16)
          }
          await page.mouse.up()
        })
        const panel = named('.titlebar-views', '侧边面板')
        await press('open the side panel', panel, 1_000)
        await press('shut the side panel', panel, 1_000)
        await press('open the model menu', page.locator('.composer-stack button[aria-haspopup]:visible'))
        await step('shut the model menu', 'press', () => page.keyboard.press('Escape'))
        await press('open settings', page.getByTestId('open-settings'), 1_000)
        await step('shut settings', 'press', () => page.keyboard.press('Escape'), 1_000)
        await press('new session page', named('.sidebar', '新建会话'), 1_000)
        await press('back to the session', row(first), 1_000)
        const views = page.locator('.titlebar .shell-view-switch [role="radio"]')
        const board = named('.sidebar', '全局看板').or(views.nth(1)).filter({ visible: true }).first()
        await press('open the board', board, 1_200)
        // Beside a rail 看板 is left for another place; without one its switch leads back.
        const code = page.locator('.work-rail').getByRole('radio', { name: '项目与代码', exact: true })
        await press('leave the board', code.or(views.nth(0)).filter({ visible: true }).first(), 1_200)
      }

      const over = steps.filter(item => (item.kind === 'follow' ? item.gap > BUDGET.follow : item.answer > BUDGET.press))
      const report = { cpu, viewport: phone ? 'phone' : 'desktop', budget: BUDGET, over: over.map(item => item.name), steps }
      await writeFile(join(output, `${label}.json`), JSON.stringify(report, null, 2) + '\n')
      if (process.env.LATCH_EVERYDAY_ENFORCE_BUDGET === '1') expect(over).toEqual([])
    } finally {
      await browser.close()
      await host.close()
    }
  },
  180_000,
)

// Use the same enrolled device and saved folders on every navigation. Count only entry resources, leaving
// idle preloads and the Host's background traffic out of the startup transfer measurement.
it.skipIf(process.env.LATCH_EVERYDAY_ENTRY !== '1')(
  'measures the first usable composer with and without the HTTP cache',
  async () => {
    const label = process.env.LATCH_EVERYDAY_LABEL ?? 'local'
    if (!/^[a-z0-9-]{1,48}$/u.test(label)) throw new Error('Invalid benchmark label')
    const host = await startTestHost({ demo: false, plugins: [plugin], uiDir })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      for (let i = 0; i < 12; i++) {
        const name = '项目 ' + (i + 1)
        const path = join(host.root, name)
        await mkdir(path)
        expect((await owner.addFolders({ paths: [path], name })).status).toBe(201)
      }
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      page.setDefaultTimeout(10_000)
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.name))
      await enrollBrowser(page, host, { name: '首屏测量', scopes: ['view', 'run'] })
      const field = page.locator('.workbench-home').getByRole('textbox', { name: '新会话消息', exact: true })
      await field.waitFor()
      const cdp = await context.newCDPSession(page)
      await cdp.send('Network.enable')
      await cdp.send('Performance.enable')
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu })
      await page.addInitScript(() => {
        const input = '.app-shell[data-connection="connected"] .workbench-home form.composer'
        const ready = () => {
          const form = document.querySelector(input)
          if (!form?.querySelector('[contenteditable="true"], textarea:enabled') || form.closest('[inert]')) {
            requestAnimationFrame(ready)
            return
          }
          requestAnimationFrame(() => performance.mark('composer-ready'))
        }
        requestAnimationFrame(ready)
      })
      const html = await readFile(join(uiDir, 'index.html'), 'utf8')
      const entryAssets = [...html.matchAll(/(?:src|href)="(\/link\/assets\/[^"]+\.(?:js|css))"/gu)].map(match => match[1])
      expect(entryAssets.length).toBeGreaterThan(0)
      const samples = []
      for (let i = 0; i < 12; i++) {
        await cdp.send('Network.clearBrowserCache')
        for (const cached of [false, true]) {
          await page.reload()
          await page.waitForFunction(() => performance.getEntriesByName('composer-ready').length > 0)
          const { metrics } = await cdp.send('Performance.getMetrics')
          const sample = await page.evaluate(files => {
            const navigation = performance.getEntriesByType('navigation')[0]
            if (!(navigation instanceof PerformanceNavigationTiming)) throw new Error('No navigation timing')
            const assets = new Set(files.map(file => new URL(file, location.origin).href))
            const requests = performance
              .getEntriesByType('resource')
              .filter((item): item is PerformanceResourceTiming => item instanceof PerformanceResourceTiming && assets.has(item.name))
            return {
              readyMs: performance.getEntriesByName('composer-ready')[0].startTime,
              htmlMs: navigation.responseEnd,
              elements: document.getElementsByTagName('*').length,
              listElements: document.querySelectorAll('#session-navigation *').length,
              projectRows: document.querySelectorAll('.project-group-heading').length,
              domMs: navigation.domContentLoadedEventEnd,
              bundleMs: Math.max(...requests.map(entry => entry.responseEnd)),
              resources: requests.length,
              transferred: requests.reduce((size, entry) => size + entry.transferSize, 0),
              decoded: requests.reduce((size, entry) => size + entry.decodedBodySize, 0),
            }
          }, entryAssets)
          expect(sample.resources).toBe(entryAssets.length)
          expect(await field.isEditable()).toBe(true)
          const paintMs = await page.evaluate(() => performance.getEntriesByName('first-contentful-paint')[0]?.startTime)
          samples.push({
            cached,
            ...sample,
            paintMs,
            timing: Object.fromEntries(
              metrics
                .filter(item => /Duration$|^(?:Nodes|LayoutCount|RecalcStyleCount)$/u.test(item.name))
                .map(item => [item.name, item.value]),
            ),
          })
        }
      }
      const output = resolve('test-results/everyday-performance')
      await mkdir(output, { recursive: true })
      await writeFile(join(output, label + '-entry.json'), JSON.stringify({ cpu, samples, errors }, null, 2) + '\n')
      expect(errors).toEqual([])
    } finally {
      await browser.close()
      await host.close()
    }
  },
  180_000,
)
