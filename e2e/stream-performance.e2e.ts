import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { cpus, arch, platform, loadavg } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type CDPSession, type Page } from '@playwright/test'
import { describe, expect, it } from 'vitest'
import type { WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { openSession } from './helpers/layout.ts'
import { startTestHost } from './helpers/host.ts'

// Explicit performance run only: this uses long conversations and DevTools instrumentation, never a real model.
const enabled = process.env.LATCH_STREAM_BENCH === '1'
// Same built page and Host for both arms. Only the test's fixed capability advertisement changes.
const transport = process.env.LATCH_STREAM_TRANSPORT === 'full' ? 'full' : 'delta'
const label = process.env.LATCH_STREAM_LABEL ?? 'baseline'
const output = join('test-results', 'stream-performance', /^[a-z0-9-]{1,48}$/u.test(label) ? label : 'baseline')
const uiDir = resolve(process.env.LATCH_E2E_UI_DIR ?? 'dist/web')
// With motion the page paces the reply's newest text every animation frame; the default keeps the earlier runs comparable.
const motion = process.env.LATCH_STREAM_MOTION === '1'
// The phone width keeps the earlier runs comparable; desktop draws the sidebar, title row and panels beside the reply.
const viewport = process.env.LATCH_STREAM_VIEWPORT === 'desktop' ? { width: 1440, height: 900 } : { width: 390, height: 844 }
// Counts React commits and which components rendered in each, through the DevTools hook. It walks the committed tree, so
// its run's script times are not comparable with a run without it.
const countRenders = process.env.LATCH_STREAM_RENDERS === '1'
// Types into the composer while the reply streams and records keydown to the task after the next frame. The keys add script
// work of their own, so this run's script times are not comparable with a run without it.
const typing = process.env.LATCH_STREAM_TYPING === '1'
const typedText = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn'
const paragraph = '这是一段固定的中文分析，说明实现、验证和结果。内容需要完整保留，消息身份不随流式更新改变。'
// Each section also carries a drawing fence: `svg` (drawn), `xml` (the same text, never drawn) or `mermaid`.
const drawing = (['svg', 'xml', 'mermaid'] as const).find(name => name === process.env.LATCH_STREAM_DRAWING)
const boxes = Array.from(
  { length: 4 },
  (_, i) =>
    `<rect x="${20 + i * 165}" y="30" width="150" height="56" rx="10" fill="var(--latch-surface)" stroke="var(--latch-border)"/>\n<text x="${95 + i * 165}" y="63" text-anchor="middle" fill="var(--latch-text)">步骤 ${i + 1}</text>\n`,
).join('')
const fence = !drawing
  ? ''
  : drawing === 'mermaid'
    ? '```mermaid\nflowchart LR\n  A[步骤 1] --> B[步骤 2] --> C[步骤 3] --> D[步骤 4]\n```\n\n'
    : `\`\`\`${drawing}\n<svg viewBox="0 0 680 120" xmlns="http://www.w3.org/2000/svg">\n${boxes}</svg>\n\`\`\`\n\n`
const section = `### 可重复的工作记录\n\n${paragraph.repeat(8)}\n\n- 检查输入与上下文\n- 保留原始内容\n- 验证实际结果\n\n| 项目 | 结果 |\n| --- | --- |\n| 身份 | 稳定 |\n| 状态 | 已核对 |\n\n\`\`\`ts\nconst value = 1\nconst twice = value * 2\nconsole.log(twice)\n\`\`\`\n\n${fence}${paragraph.repeat(4)}\n\n`
// Vary every prose, heading, list, table and code block without changing block boundaries or payload size.
const distinct = process.env.LATCH_STREAM_DISTINCT === '1'
const projectAgents = process.env.LATCH_STREAM_PROJECTS === 'agent'
const projectCount = projectAgents || process.env.LATCH_STREAM_PROJECTS === '1' ? 24 : 0
const mode = projectAgents ? 'agent' : 'chat'
const liveText = Array.from({ length: Math.ceil(20_000 / section.length) }, (_, index) => {
  if (!distinct) return section
  const digits = String(10 + index)
  const sequence = digits
    .split('')
    .map(n => '零一二三四五六七八九'[Number(n)])
    .join('')
  const varied = section
    .replace('可重复的', '编号' + sequence)
    .replaceAll('一段固定', '编号' + sequence)
    .replace('检查输入与上下文', '核对' + sequence + '组上下文')
    .replace('| 稳定 |', '| ' + sequence + ' |')
    .replaceAll('value', 'val' + digits)
  if (varied.length !== section.length || Buffer.byteLength(varied) !== Buffer.byteLength(section))
    throw new Error('Unmatched fixture size')
  return varied
})
  .join('')
  .slice(0, 20_000)
const historyText = `${paragraph.repeat(18)}\n\n完成了本轮固定任务。`
const chunkSize = 160
const intervalMs = 40

interface Probe {
  active: boolean
  start: number
  end: number
  frames: number[]
  parses: Array<{ at: number; ms: number; chars: number; live: number; type: 'task-state' | 'task-delta' }>
  longTasks: Array<{ at: number; ms: number }>
  /** Commits while active, and per component (named by its first element's first class) the commits it rendered in. */
  react?: { commits: number; fibers: number; components: Record<string, number>; withoutShell: Record<string, number> }
}
declare global {
  interface Window {
    latchStreamProbe?: Probe
  }
}
interface TraceEvent {
  name: string
  ph: string
  ts: number
  dur?: number
  pid: number
  tid: number
}
interface Count {
  count: number
  bytes: number
  histogram: number[]
}
interface Traffic {
  kinds: Record<string, Count>
  connections: Array<{ id: number; closedAt?: string }>
}

function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const quantile = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
  return {
    count: values.length,
    min: sorted[0] ?? 0,
    p50: quantile(0.5),
    p95: quantile(0.95),
    max: sorted.at(-1) ?? 0,
    mean: values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length),
  }
}

/**
 * A minimal DevTools hook: React hands it every committed root. A component rendered in a commit when it was mounted or
 * performed work; a subtree whose child list was reused untouched is skipped, as React itself skipped it. Production
 * builds rename components, so each is named by the first class of the first element it draws.
 */
function countReactRenders() {
  type Fiber = {
    tag: number
    flags: number
    child: Fiber | null
    sibling: Fiber | null
    alternate: Fiber | null
    stateNode: unknown
  }
  const probe = () => window.latchStreamProbe
  const nameOf = (fiber: Fiber) => {
    let node: Fiber | null = fiber.child
    while (node && node.tag !== 5) node = node.child
    const element = node?.stateNode
    if (!(element instanceof Element)) return '(none)'
    const className = element.getAttribute('class')?.trim().split(/\s+/u)[0]
    return className ? `${element.localName}.${className}` : element.localName
  }
  const walk = (root: Fiber, seen: Set<string>, count: { fibers: number }) => {
    const stack: Fiber[] = [root]
    while (stack.length > 0) {
      const fiber = stack.pop()!
      // Function, forwardRef, memo and simple memo components.
      if (fiber.tag === 0 || fiber.tag === 11 || fiber.tag === 14 || fiber.tag === 15) {
        if (fiber.alternate === null || (fiber.flags & 1) === 1) {
          count.fibers++
          seen.add(nameOf(fiber))
        }
      }
      if (fiber.sibling) stack.push(fiber.sibling)
      if (fiber.child && (fiber.alternate === null || fiber.child !== fiber.alternate.child)) stack.push(fiber.child)
    }
  }
  let next = 1
  Object.defineProperty(window, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
    configurable: true,
    value: {
      supportsFiber: true,
      isDisabled: false,
      renderers: new Map(),
      inject() {
        return next++
      },
      checkDCE() {},
      onScheduleFiberRoot() {},
      onCommitFiberUnmount() {},
      onPostCommitFiberRoot() {},
      onCommitFiberRoot(_id: number, root: { current: Fiber }) {
        const current = probe()
        if (!current?.active) return
        current.react ??= { commits: 0, fibers: 0, components: {}, withoutShell: {} }
        const seen = new Set<string>()
        const count = { fibers: 0 }
        walk(root.current, seen, count)
        current.react.commits++
        current.react.fibers += count.fibers
        for (const name of seen) current.react.components[name] = (current.react.components[name] ?? 0) + 1
        // Commits the shell took no part in: what else draws on its own while a reply streams.
        if (!seen.has('div.app-shell'))
          for (const name of seen) current.react.withoutShell[name] = (current.react.withoutShell[name] ?? 0) + 1
      },
    },
  })
}

async function instrument(page: Page) {
  if (countRenders) await page.addInitScript(countReactRenders)
  await page.addInitScript(transport => {
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href)
      if (url.pathname !== '/link/api/events' || transport !== 'full') return fetch(input, init)
      const headers = new Headers(init?.headers)
      headers.delete('x-latch-state')
      return fetch(input, { ...init, headers })
    }
    const probe: Probe = { active: false, start: 0, end: 0, frames: [], parses: [], longTasks: [] }
    window.latchStreamProbe = probe
    const parse = JSON.parse.bind(JSON)
    const lengths = new Map<string, number>()
    JSON.parse = (text, reviver) => {
      const start = performance.now()
      const result: unknown = parse(text, reviver)
      const elapsed = performance.now() - start
      if (result && typeof result === 'object' && 'type' in result && (result.type === 'task-state' || result.type === 'task-delta')) {
        const event = result as {
          type: 'task-state' | 'task-delta'
          sessionId: string
          detail?: { liveText?: string }
          text?: { append: string }
          stream?: { subscriptionId: string }
        }
        const key = `${event.sessionId}:${event.stream?.subscriptionId ?? 'full'}`
        const live =
          event.type === 'task-state' ? (event.detail?.liveText?.length ?? 0) : (lengths.get(key) ?? 0) + (event.text?.append.length ?? 0)
        lengths.set(key, live)
        if (probe.active) probe.parses.push({ at: start, ms: elapsed, chars: text.length, live, type: event.type })
      }
      return result
    }
    const observer = new PerformanceObserver(list => {
      if (!probe.active) return
      for (const entry of list.getEntries()) probe.longTasks.push({ at: entry.startTime, ms: entry.duration })
    })
    observer.observe({ type: 'longtask', buffered: false })
    const frame = () => {
      if (probe.active && probe.frames.length < 30_000) probe.frames.push(performance.now())
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  }, transport)
}

async function metrics(cdp: CDPSession) {
  const [{ metrics }, dom] = await Promise.all([
    cdp.send('Performance.getMetrics') as Promise<{ metrics: Array<{ name: string; value: number }> }>,
    cdp.send('Memory.getDOMCounters') as Promise<{ documents: number; nodes: number; jsEventListeners: number }>,
  ])
  const wanted = ['ScriptDuration', 'TaskDuration', 'LayoutDuration', 'RecalcStyleDuration', 'JSHeapUsedSize', 'JSHeapTotalSize']
  return { ...Object.fromEntries(metrics.filter(item => wanted.includes(item.name)).map(item => [item.name, item.value])), ...dom }
}

/** Union nested script intervals; a React callback inside a microtask must count only once. */
function scriptFrames(trace: TraceEvent[], probe: Probe) {
  const mark = trace.find(event => event.name === 'latch-stream-start')
  if (!mark) throw new Error('The renderer timing marker is missing')
  const offset = mark.ts / 1000 - probe.start
  const names = new Set(['FunctionCall', 'EvaluateScript', 'RunMicrotasks', 'FireAnimationFrame', 'EventDispatch', 'TimerFire'])
  const intervals = trace
    .filter(event => event.pid === mark.pid && event.tid === mark.tid && event.ph === 'X' && event.dur && names.has(event.name))
    .map(event => [event.ts / 1000 - offset, (event.ts + event.dur!) / 1000 - offset] as [number, number])
    .sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const interval of intervals) {
    const last = merged.at(-1)
    if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1])
    else merged.push([...interval])
  }
  const frames = [probe.start, ...probe.frames, probe.end]
  const values: number[] = []
  let cursor = 0
  for (let i = 1; i < frames.length; i++) {
    const from = frames[i - 1]!,
      to = frames[i]!
    while (cursor < merged.length && merged[cursor]![1] <= from) cursor++
    let value = 0
    for (let j = cursor; j < merged.length && merged[j]![0] < to; j++)
      value += Math.max(0, Math.min(to, merged[j]![1]) - Math.max(from, merged[j]![0]))
    values.push(value)
  }
  return values.map((ms, i) => ({ at: frames[i]!, until: frames[i + 1]!, ms }))
}

/** Each long task with what it spent recalculating style, on layout and collecting garbage, from the same trace. */
function longTaskParts(trace: TraceEvent[], probe: Probe) {
  const mark = trace.find(event => event.name === 'latch-stream-start')
  if (!mark) return probe.longTasks
  const offset = mark.ts / 1000 - probe.start
  const kinds: Record<string, 'style' | 'layout' | 'gc'> = { UpdateLayoutTree: 'style', Layout: 'layout', MinorGC: 'gc', MajorGC: 'gc' }
  const events = trace.filter(
    event => event.pid === mark.pid && event.tid === mark.tid && event.ph === 'X' && event.dur && kinds[event.name],
  )
  return probe.longTasks.map(task => {
    const parts = { style: 0, layout: 0, gc: 0 }
    for (const event of events) {
      const from = event.ts / 1000 - offset
      const overlap = Math.min(task.at + task.ms, from + event.dur! / 1000) - Math.max(task.at, from)
      if (overlap > 0) parts[kinds[event.name]!] += overlap
    }
    return { ...task, style: Math.round(parts.style), layout: Math.round(parts.layout), gc: Math.round(parts.gc) }
  })
}

/** Exact SSE frame bytes from the browser's own connection, decoded in the test process, never in the timed page. */
async function wireMeter(cdp: CDPSession) {
  let active = false,
    supported = true
  const frames: number[] = []
  const full: number[] = [],
    delta: number[] = []
  const streams = new Map<string, { decoder: StringDecoder; text: string }>()
  const accept = (id: string, data: string) => {
    const stream = streams.get(id)
    if (!stream) return
    stream.text += stream.decoder.write(Buffer.from(data, 'base64'))
    if (stream.text.length > 8 * 1024 * 1024) throw new Error('Performance fixture frame exceeded its bounded buffer')
    for (;;) {
      const at = stream.text.indexOf('\n\n')
      if (at < 0) break
      const frame = stream.text.slice(0, at + 2)
      stream.text = stream.text.slice(at + 2)
      if (active) {
        const head = frame.slice(0, 200)
        const group = head.includes('event: task-state\n') ? full : head.includes('event: task-delta\n') ? delta : undefined
        if (group) {
          const bytes = Buffer.byteLength(frame)
          frames.push(bytes)
          group.push(bytes)
        }
      }
    }
  }
  cdp.on('Network.responseReceived', event => {
    const parsed = new URL(event.response.url)
    if (parsed.pathname !== '/link/api/events') return
    streams.set(event.requestId, { decoder: new StringDecoder('utf8'), text: '' })
    void cdp
      .send('Network.streamResourceContent', { requestId: event.requestId })
      .then(result => {
        if (result.bufferedData) accept(event.requestId, result.bufferedData)
      })
      .catch(() => {
        supported = false
      })
  })
  cdp.on('Network.dataReceived', event => {
    if (event.data) accept(event.requestId, event.data)
  })
  await cdp.send('Network.enable')
  return {
    begin: () => {
      active = true
    },
    end: () => {
      active = false
      return { supported, frames, full, delta }
    },
  }
}

describe.runIf(enabled)('stream performance baseline', () => {
  it.each([10, 100, 300])(
    '%i history turns and a 20000-character reply at CPU 4x',
    async rounds => {
      const plugin: HarnessPlugin = {
        id: 'stream-benchmark',
        name: '固定流式性能夹具',
        version: '1',
        description: 'Local deterministic provider; no model network',
        activate(ctx) {
          ctx.registerProvider({
            id: 'stream-benchmark',
            name: '固定流式夹具',
            model: 'fixture',
            async *stream({ messages, signal }) {
              const prompt = messages.findLast(message => message.role === 'user')?.content
              if (prompt === 'benchmark-live') {
                for (let at = 0; at < liveText.length; at += chunkSize) {
                  signal.throwIfAborted()
                  yield { type: 'text', text: liveText.slice(at, at + chunkSize) }
                  await delay(intervalMs, undefined, { signal })
                }
              } else yield { type: 'text', text: historyText }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      }
      const host = await startTestHost({ demo: false, plugins: [plugin], hostName: '性能基线', uiDir })
      const browser = await chromium.launch(browserLaunchOptions())
      const context = await browser.newContext({
        viewport,
        locale: 'zh-CN',
        reducedMotion: motion ? 'no-preference' : 'reduce',
      })
      const page = await context.newPage()
      page.setDefaultTimeout(30_000)
      let tracing = false
      try {
        const owner = await host.enroll({ listener: 'unix' })
        const bridge = host.host.bridge
        // Fix the older Code workload as well as what surrounds it. The same directory can be prepared on older Hosts.
        const folders: string[] = []
        for (let i = 0; i < projectCount; i++) {
          const name = '开发项目 ' + (i + 1)
          const path = join(host.root, name)
          await mkdir(path)
          const registration = await owner.addFolders({ name, paths: [path] })
          expect(registration.status).toBe(201)
          const { workspace }: { workspace: WorkspaceInfo } = await registration.json()
          folders.push(workspace.id)
          for (let j = 0; j < 2; j++) {
            const item = await bridge.createTask({
              prompt: name + ' 记录 ' + (j + 1),
              requestId: randomUUID(),
              workspaceId: workspace.id,
              cwd: workspace.path,
              folders: workspace.folders,
              mode,
              model: { providerId: 'stream-benchmark', model: 'fixture' },
            })
            await expect
              .poll(async () => (await bridge.detail(item.sessionId)).summary.status, { interval: 10, timeout: 20_000 })
              .toBe('idle')
          }
        }
        const seed = {
          prompt: 'history-0',
          requestId: randomUUID(),
          mode: projectAgents ? ('agent' as const) : ('chat' as const),
          model: { providerId: 'stream-benchmark', model: 'fixture' },
        }
        const { sessionId } = folders.length
          ? await owner.json<{ sessionId: string }>('tasks', { method: 'POST', body: { ...seed, workspaceId: folders[0] } })
          : await bridge.createTask(seed)
        const settle = async () => {
          await expect.poll(async () => (await bridge.detail(sessionId)).summary.status, { interval: 5, timeout: 20_000 }).toBe('idle')
        }
        await settle()
        for (let i = 1; i < rounds; i++) {
          await bridge.prompt(sessionId, `history-${i}`, randomUUID())
          await settle()
        }
        expect((await bridge.detail(sessionId)).messages.filter(message => message.role === 'assistant')).toHaveLength(rounds)
        await instrument(page)
        const cdp = await context.newCDPSession(page)
        await cdp.send('Performance.enable')
        const meter = await wireMeter(cdp)
        await enrollBrowser(page, host, { name: '流式性能', scopes: ['view', 'run'] })
        await openSession(page, sessionId)
        if (projectCount && viewport.width >= 1024) {
          expect(await page.locator('.project-group-heading').count()).toBeGreaterThanOrEqual(projectCount)
          if (projectAgents) {
            const shelves = page.locator('#session-navigation [data-shelf^="project:"]')
            expect(await shelves.filter({ has: page.locator('[data-task-id]') }).count()).toBe(projectCount)
            expect(await shelves.locator('[data-task-id]').count()).toBe(projectCount * 2 + 1)
          }
        }
        const input = page.getByRole('textbox', { name: '继续对话', exact: true })
        await input.waitFor()
        await page.evaluate(() => document.fonts.ready)
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
        const loadBefore = loadavg()
        const before = await metrics(cdp)
        const trafficBefore = await owner.json<Traffic>('traffic')
        const trace: TraceEvent[] = []
        cdp.on('Tracing.dataCollected', event => {
          for (const value of event.value as unknown as TraceEvent[])
            if (trace.length < 250_000)
              trace.push({ name: value.name, ph: value.ph, ts: value.ts, dur: value.dur, pid: value.pid, tid: value.tid })
        })
        await cdp.send('Tracing.start', { categories: 'devtools.timeline,blink.user_timing', transferMode: 'ReportEvents' })
        tracing = true
        const profiling = process.env.LATCH_STREAM_PROFILE === '1'
        if (profiling) {
          await cdp.send('Profiler.enable')
          await cdp.send('Profiler.setSamplingInterval', { interval: 1000 })
          await cdp.send('Profiler.start')
        }
        meter.begin()
        await page.evaluate(() => {
          const probe = window.latchStreamProbe!
          probe.start = performance.now()
          performance.mark('latch-stream-start')
          probe.active = true
        })
        // The page sends through its normal composer; Host authority, stream parser and message identity stay real.
        await input.fill('benchmark-live')
        if (projectCount) {
          const [response] = await Promise.all([
            page.waitForResponse(
              r => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/tasks/' + sessionId + '/prompt'),
            ),
            input.press('Meta+Enter'),
          ])
          expect(response.status()).toBe(200)
        } else await input.press('Meta+Enter')
        let keys: number[] | undefined
        if (typing) {
          await page.waitForFunction(() => (window.latchStreamProbe?.parses.at(-1)?.live ?? 0) >= 2_000, undefined, { timeout: 60_000 })
          // On the document: the input may be drawn anew as the turn starts.
          const measured = page.evaluate(
            count =>
              new Promise<number[]>(resolve => {
                const samples: number[] = []
                const onKey = (event: Event) => {
                  if (!(event.target instanceof Element) || !event.target.closest('.cm-content')) return
                  const at = event.timeStamp
                  requestAnimationFrame(() =>
                    setTimeout(() => {
                      samples.push(performance.now() - at)
                      if (samples.length === count) {
                        document.removeEventListener('keydown', onKey, true)
                        resolve(samples)
                      }
                    }, 0),
                  )
                }
                document.addEventListener('keydown', onKey, true)
              }),
            typedText.length,
          )
          await page.locator('.composer-stack .cm-content:visible').first().focus()
          await page.keyboard.type(typedText, { delay: 50 })
          keys = await Promise.race([
            measured,
            delay(30_000).then(() => {
              throw new Error('The typed keys did not reach the input')
            }),
          ])
        }
        await expect
          .poll(async () => (await bridge.detail(sessionId)).messages.filter(message => message.role === 'assistant').length, {
            timeout: 90_000,
          })
          .toBe(rounds + 1)
        // A long history is read from its end, so how many turns the page holds changes as the reply grows: the reply
        // is found by its ID.
        const reply = (await bridge.detail(sessionId)).messages.findLast(message => message.role === 'assistant')!.id
        const content = page.locator(`.turn-reply [data-message-id="${reply}"] .message-content`)
        await content.waitFor({ state: 'attached', timeout: 90_000 })
        await expect.poll(() => content.getAttribute('aria-busy'), { timeout: 90_000 }).toBe(null)
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
        const probe = await page.evaluate(() => {
          const probe = window.latchStreamProbe!
          probe.end = performance.now()
          probe.active = false
          performance.mark('latch-stream-end')
          return probe
        })
        const wire = meter.end()
        const ended = new Promise<void>(resolve => cdp.once('Tracing.tracingComplete', () => resolve()))
        await cdp.send('Tracing.end')
        await ended
        tracing = false
        if (profiling) {
          const { profile } = await cdp.send('Profiler.stop')
          await mkdir(output, { recursive: true })
          await writeFile(
            join(output, `${rounds}-turns-profile.json`),
            JSON.stringify({
              timing: {
                startTime: profile.startTime,
                endTime: profile.endTime,
                marker: trace.find(event => event.name === 'latch-stream-start')?.ts,
                probeStart: probe.start,
                lateStart: probe.parses.find(item => item.live >= 15_000)?.at,
                lastLive: probe.parses.findLast(item => item.live > 0)?.at,
              },
              nodes: profile.nodes.map(node => ({
                id: node.id,
                children: node.children,
                functionName: node.callFrame.functionName,
                file: node.callFrame.url.split('/').at(-1)?.split('?')[0],
                line: node.callFrame.lineNumber,
                column: node.callFrame.columnNumber,
              })),
              samples: profile.samples,
              timeDeltas: profile.timeDeltas,
            }),
          )
        }
        const after = await metrics(cdp)
        const trafficAfter = await owner.json<Traffic>('traffic')
        const perKind = (kind: string) => {
          const first = trafficBefore.kinds[kind],
            last = trafficAfter.kinds[kind]
          return {
            frames: (last?.count ?? 0) - (first?.count ?? 0),
            bytes: (last?.bytes ?? 0) - (first?.bytes ?? 0),
            histogram: (last?.histogram ?? []).map((value, i) => value - (first?.histogram[i] ?? 0)),
          }
        }
        const fullTraffic = perKind('task-state'),
          deltaTraffic = perKind('task-delta')
        const frameCount = fullTraffic.frames + deltaTraffic.frames,
          frameBytes = fullTraffic.bytes + deltaTraffic.bytes
        const scripts = scriptFrames(trace, probe)
        const lateStart = probe.parses.find(item => item.live >= 15_000)?.at ?? probe.end
        const lastLive = probe.parses.findLast(item => item.live > 0)?.at ?? probe.start
        const durationMs = probe.end - probe.start
        const lateScripts = distribution(scripts.filter(item => item.at >= lateStart && item.until <= lastLive).map(item => item.ms))
        // A fixed sequence of real wheel input also exercises content-visibility while reading older turns.
        const transcript = page.locator('.transcript').filter({ visible: true })
        const scrollBefore = await transcript.evaluate(element => element.scrollTop)
        await transcript.hover()
        await page.evaluate(() => {
          const probe = window.latchStreamProbe!
          probe.frames = []
          probe.longTasks = []
          probe.parses = []
          probe.start = performance.now()
          probe.active = true
        })
        for (let i = 0; i < 24; i++) {
          await page.mouse.wheel(0, -1000)
          await delay(64)
        }
        const scrollProbe = await page.evaluate(() => {
          const probe = window.latchStreamProbe!
          probe.end = performance.now()
          probe.active = false
          return probe
        })
        const scrollAfter = await transcript.evaluate(element => element.scrollTop)
        const afterScroll = await metrics(cdp)
        const report = {
          schema: 1,
          label,
          transport,
          rounds,
          baseCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
          uiIndexSha256: createHash('sha256')
            .update(await readFile(join(uiDir, 'index.html')))
            .digest('hex'),
          sourceRendererSha256: createHash('sha256')
            .update(await readFile('apps/web/src/MessageContent.tsx'))
            .digest('hex'),
          sourceTransportSha256: createHash('sha256')
            .update(await readFile('packages/protocol/src/task-delta.ts'))
            .update(await readFile('apps/host/src/task-delta.ts'))
            .update(await readFile('apps/web/src/core/taskStream.ts'))
            .update(await readFile('apps/web/src/core/eventStream.ts'))
            .update(await readFile('apps/web/src/core/useHarness.ts'))
            .digest('hex'),
          browser: browser.version(),
          platform: platform(),
          arch: arch(),
          cpu: cpus()[0]?.model,
          viewport,
          cpuSlowdown: 4,
          reducedMotion: !motion,
          concurrentLoad: { coordinatedQuietWindow: process.env.LATCH_STREAM_QUIET === '1', loadBefore, loadAfter: loadavg() },
          fixture: {
            drawing: drawing ?? null,
            distinct,
            projectCount,
            mode,
            surroundingSessions: projectCount * 2,
            liveCharacters: liveText.length,
            liveSha256: createHash('sha256').update(liveText).digest('hex'),
            historyCharactersPerReply: historyText.length,
            chunkSize,
            intervalMs,
          },
          durationMs,
          hostTraffic: {
            frames: frameCount,
            bytes: frameBytes,
            bytesPerFrame: frameBytes / Math.max(1, frameCount),
            histogram: fullTraffic.histogram.map((value, i) => value + (deltaTraffic.histogram[i] ?? 0)),
            framesPerSecond: (frameCount / durationMs) * 1000,
            full: fullTraffic,
            delta: deltaTraffic,
            connectionsOpened: trafficAfter.connections.length - trafficBefore.connections.length,
          },
          wire: {
            supported: wire.supported,
            bytes: distribution(wire.frames),
            samples: wire.frames,
            full: distribution(wire.full),
            delta: distribution(wire.delta),
            firstFullFrameBytes: wire.full[0] ?? null,
            finalFullFrameBytes: wire.full.at(-1) ?? null,
            fullSamples: wire.full,
            deltaSamples: wire.delta,
          },
          jsonParseMs: distribution(probe.parses.map(item => item.ms)),
          parseSamples: probe.parses,
          scriptMsPerAnimationFrame: distribution(scripts.map(item => item.ms)),
          ...(keys ? { keyToNextFrameMs: distribution(keys), keySamples: keys } : {}),
          lateStreamingScriptMs: lateScripts,
          budget: {
            maxLateScriptMs: 8,
            noLongTasks: true,
            passed: lateScripts.count > 0 && lateScripts.max <= 8 && probe.longTasks.length === 0,
          },
          scriptFrameSamples: scripts,
          animationFrameMs: distribution(probe.frames.slice(1).map((at, i) => at - probe.frames[i]!)),
          longTasks: longTaskParts(trace, probe),
          react: probe.react
            ? {
                commits: probe.react.commits,
                commitsPerSecond: (probe.react.commits / durationMs) * 1000,
                componentRendersPerCommit: probe.react.fibers / Math.max(1, probe.react.commits),
                // Commits per second in which a component drawing this element rendered, busiest first.
                perSecond: Object.fromEntries(
                  Object.entries(probe.react.components)
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 60)
                    .map(([name, count]) => [name, Math.round((count / durationMs) * 10_000) / 10]),
                ),
                withoutShellPerSecond: Object.fromEntries(
                  Object.entries(probe.react.withoutShell)
                    .sort((a, b) => b[1] - a[1])
                    .slice(0, 30)
                    .map(([name, count]) => [name, Math.round((count / durationMs) * 10_000) / 10]),
                ),
              }
            : null,
          before,
          after,
          scroll: {
            requestedPixels: 24_000,
            actualPixels: scrollBefore - scrollAfter,
            durationMs: scrollProbe.end - scrollProbe.start,
            framesPerSecond: (scrollProbe.frames.length / (scrollProbe.end - scrollProbe.start)) * 1000,
            frameMs: distribution(scrollProbe.frames.slice(1).map((at, i) => at - scrollProbe.frames[i]!)),
            longTasks: scrollProbe.longTasks,
            after: afterScroll,
          },
          notes: [
            'Both transport arms use the same built page and Host; full removes only the fixed capability header inside the test browser.',
            'JSON.parse is timed around the real parser; validation remains included in renderer script time.',
            'Script intervals are unioned on the timing-marker renderer thread and split at observed animation-frame callbacks; this includes probe overhead.',
            'Host bytes exclude HTTP/TLS overhead; the optional CDP stream meter records exact SSE text-frame sizes in the test process.',
            'No performance budget assertion in a baseline run; missing evidence or a changed final response fails the test.',
          ],
        }
        expect(probe.parses.length).toBeGreaterThan(0)
        expect(scripts.length).toBeGreaterThan(0)
        expect((await bridge.detail(sessionId)).messages.filter(message => message.role === 'assistant').at(-1)?.text).toBe(liveText)
        await mkdir(output, { recursive: true })
        await writeFile(join(output, `${rounds}-turns.json`), JSON.stringify(report, null, 2) + '\n')
        await page.screenshot({ path: join(output, `${rounds}-turns.png`) })
        if (transport === 'full') expect(deltaTraffic.frames).toBe(0)
        else expect(deltaTraffic.frames).toBeGreaterThan(0)
        if (process.env.LATCH_STREAM_ENFORCE_BUDGET === '1') expect(report.budget.passed).toBe(true)
      } finally {
        if (tracing) await (await context.newCDPSession(page)).send('Tracing.end').catch(() => {})
        await context.close()
        await browser.close()
        await host.close()
      }
    },
    240_000,
  )
})
