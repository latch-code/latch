import { chromium, type Browser, type Page, type Request } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AttachmentRef, Device, TaskDetail } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const OUTPUT = 'test-results/session-entry'
const label = /^[a-z0-9-]{1,48}$/u.test(process.env.LATCH_ENTRY_LABEL ?? '') ? process.env.LATCH_ENTRY_LABEL! : 'run'
/** `LATCH_ENTRY_BENCH=1` only measures, with the two settings below; without it the run asserts on a quiet loopback Host. */
const bench = process.env.LATCH_ENTRY_BENCH === '1'
/** Holds each detail read this long, as a busy Host or a remote one does; a loopback read can beat the first paint. */
const readDelay = bench ? Number(process.env.LATCH_ENTRY_DELAY ?? '0') : 0
/** `LATCH_ENTRY_BUSY=1`: another session writes without pause, so every listing and subscription sees a newer revision. */
const busy = bench && process.env.LATCH_ENTRY_BUSY === '1'
/** How long the button stays down when measuring: about what a hand takes. The asserting run waits for the read instead. */
const PRESS = 90
/** How long each entry is watched. Measuring has many runs to make, and all an entry sets off has landed well within it. */
const WATCH = bench ? 1200 + 2 * readDelay : 2500
/** `LATCH_ENTRY_CPU=4`: the page's main thread runs that many times slower, in either kind of run. */
const cpu = Number(process.env.LATCH_ENTRY_CPU ?? '1')

/** Paths the fixture agent writes into its project, so the reply's references to them resolve to files. */
const FILES = [
  'package.json',
  'CONTRIBUTING.md',
  'src/settings/store.ts',
  'src/plugin-pages/PluginPanelPage.tsx',
  'docs/APP-PAGES.md',
  'examples/release-check/latch-app.json',
  'e2e/desktop-plugins.e2e.ts',
  'scripts/check.py',
]

/**
 * A local ACP agent for this file only. Every turn reads a few files, reports a plan and writes a long reply that names
 * project files, as a real coding turn does. A prompt naming 持续运行 then keeps working: one more command and one more
 * plan step each time the test raises the number in `control`, until it reads `done`. It speaks only the few ACP methods
 * a turn needs and sends nothing anywhere else. A prompt naming 背景输出 writes a short chunk every 40 ms until then.
 */
const agentSource = (control: string) => `
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
const control = ${JSON.stringify(control)}
const files = ${JSON.stringify(FILES)}
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } })
const text = value => ({ type: 'content', content: { type: 'text', text: value } })
const wait = ms => new Promise(done => setTimeout(done, ms))
const allowed = () => { try { return readFileSync(control, 'utf8').trim() } catch { return '0' } }
const cancelled = new Set()
const cwds = new Map()
let calls = 0
const report = round => [
  '### 第 ' + round + ' 轮核对结果',
  '',
  '这一轮按计划逐项核对了实现、验证和结果，相关文件都在项目目录里，位置和结论如下，后面的表格给出每一项的状态。',
  '',
  '- **清单与文档**：\`package.json\` 与 \`CONTRIBUTING.md\` 已同步，说明在 \`docs/APP-PAGES.md\`。',
  '- **页面与存储**：\`src/plugin-pages/PluginPanelPage.tsx\` 读取 \`src/settings/store.ts\` 的结果，示例在 \`examples/release-check/latch-app.json\`。',
  '- **测试与脚本**：\`e2e/desktop-plugins.e2e.ts\` 覆盖面板位置，\`scripts/check.py\` 负责核对清单。',
  '',
  '| 项目 | 位置 | 结果 |',
  '| --- | --- | --- |',
  '| 清单 | \`package.json\` | 已核对 |',
  '| 面板 | \`src/plugin-pages/PluginPanelPage.tsx\` | 已核对 |',
  '| 示例 | \`examples/release-check/latch-app.json\` | 已核对 |',
  '',
  '\`\`\`ts',
  'export function total(values: number[]): number {',
  '  return values.reduce((sum, value) => sum + value, 0)',
  '}',
  '\`\`\`',
  '',
  '以上各项的身份与顺序在后续更新里保持不变，后面的步骤只会接在这一轮之后。'.repeat(3),
].join('\\n')
async function turn(sessionId, promptText) {
  const cwd = cwds.get(sessionId)
  for (const path of files) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true })
    writeFileSync(join(cwd, path), 'fixture\\n')
  }
  const say = value => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
  const think = value => update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } })
  const tool = (value, kind = 'tool_call') => update(sessionId, { sessionUpdate: kind, ...value })
  const plan = done => update(sessionId, {
    sessionUpdate: 'plan',
    entries: ['核对清单与文档', '核对页面与存储', '补充布局断言', '运行验证', '检查真实截图', '整理结论'].map((content, index) => ({
      content, priority: 'medium', status: index < done ? 'completed' : index === done ? 'in_progress' : 'pending',
    })),
  })
  const read = path => tool({ toolCallId: 'read_' + ++calls, title: 'Read ' + path, kind: 'read', status: 'completed', locations: [{ path: join(cwd, path) }] })
  const run = command => tool({ toolCallId: 'run_' + ++calls, title: command, kind: 'execute', status: 'completed', rawInput: { command }, content: [text('ok')] })
  const round = Number(/第 (\\d+) 轮/u.exec(promptText)?.[1] ?? '1')
  // Something changes in every turn, by a command and not by an edit tool: its card comes from the Host's record alone.
  writeFileSync(join(cwd, 'scripts/check.py'), 'round ' + round + ' ' + Date.now() + '\\n')
  think('先看清单和现有的页面。')
  for (const path of files.slice(0, 5)) read(path)
  run('git status --short')
  plan(1)
  await wait(10)
  for (const path of files.slice(5)) read(path)
  run('pnpm exec vitest run tests/settings.test.ts')
  plan(2)
  say(report(round))
  if (promptText.includes('背景输出')) {
    // Another session that never rests: every chunk moves the Host's revision on, as a busy Host does.
    for (let chunk = 0; allowed() !== 'done' && !cancelled.has(sessionId); chunk++) {
      say(' 输出' + chunk)
      await wait(40)
    }
    return { stopReason: 'end_turn' }
  }
  if (!promptText.includes('持续运行')) return { stopReason: 'end_turn' }
  think('继续补充断言并运行验证。')
  let steps = 0
  for (;;) {
    if (cancelled.has(sessionId)) return { stopReason: 'cancelled' }
    const may = allowed()
    if (may === 'done') break
    while (steps < Number(may)) {
      steps++
      read(files[steps % files.length])
      tool({ toolCallId: 'edit_' + ++calls, title: 'Edit store.ts', kind: 'edit', status: 'completed', content: [{ type: 'diff', path: join(cwd, 'src/settings/store.ts'), oldText: 'fixture\\n', newText: 'fixture ' + steps + '\\n' }] })
      run('pnpm exec vitest run tests/settings.test.ts --reporter=dot # ' + steps)
      plan(Math.min(5, 2 + steps))
      say('\\n\\n第 ' + steps + ' 步已完成：补上了这一处断言，并重新运行了相关用例，结果与预期一致。')
    }
    await wait(30)
  }
  say('\\n\\n验证都通过了。')
  return { stopReason: 'end_turn' }
}
const rl = createInterface({ input: process.stdin })
rl.on('line', async line => {
  const message = JSON.parse(line)
  if (message.method === 'session/cancel') return void cancelled.add(message.params.sessionId)
  if (message.id === undefined || message.method === undefined) return
  const reply = result => send({ id: message.id, result })
  if (message.method === 'initialize')
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: { image: true } }, authMethods: [], agentInfo: { name: 'Entry agent', version: '1.0.0' } })
  if (message.method === 'session/new') {
    const sessionId = 'entry-' + Math.random().toString(36).slice(2)
    cwds.set(sessionId, message.params.cwd)
    return reply({ sessionId })
  }
  if (message.method === 'session/prompt') {
    const promptText = Array.isArray(message.params.prompt) ? message.params.prompt.map(part => part?.text ?? '').join('') : ''
    return reply(await turn(message.params.sessionId, promptText))
  }
  send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
})
rl.on('close', () => process.exit(0))
`

interface EntryFrame {
  /** Milliseconds since the page's time origin. */
  at: number
  /** The session the sidebar marks as open. */
  current: string | null
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  /** Each row in view: its message ID, top and height in the viewport. */
  rows: Array<[id: string, top: number, height: number]>
  /** Blocks inside those rows (paragraphs, lists, tables, code, tiles, work rows): a path of tags and its top. */
  blocks: Array<[key: string, top: number, height: number]>
  /** File-type marks: how many stand in the transcript, and how many of them have art to draw. */
  icons: [marks: number, drawn: number]
  /** Attachment tiles: name, top, height, and whether its picture or first frame is drawn. */
  tiles: Array<[name: string, top: number, height: number, drawn: boolean]>
  /** Each turn as its parts and their heights, for telling what a later frame added. */
  shape: string[]
  /** Replies drawn as having just arrived, which fade in. */
  arrived: number
  skeleton: boolean
}
interface EntryShift {
  at: number
  value: number
  recentInput: boolean
  sources: Array<{ node: string; from: number[]; to: number[] }>
}
declare global {
  interface Window {
    entryFrames: EntryFrame[]
    entryShifts: EntryShift[]
    entryResources: Array<{ at: number; end: number; name: string }>
  }
}

/** Samples what the transcript draws on every frame, after layout, and what the browser itself reports as shifted. */
function watchEntry() {
  window.entryFrames = []
  window.entryShifts = []
  window.entryResources = []
  const describe = (node: Node | null) => {
    if (!(node instanceof Element)) return node?.nodeName ?? 'gone'
    const classes = (node.getAttribute('class') ?? '').trim().split(/\s+/u).slice(0, 2).join('.')
    const row = node.closest('[data-message-id]')?.getAttribute('data-message-id')
    return `${node.tagName.toLowerCase()}${classes ? '.' + classes : ''}${row ? ' @' + row.slice(-10) : ''}`
  }
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries() as Array<
        PerformanceEntry & {
          value: number
          hadRecentInput: boolean
          sources?: Array<{ node: Node | null; previousRect: DOMRect; currentRect: DOMRect }>
        }
      >)
        window.entryShifts.push({
          at: entry.startTime,
          value: entry.value,
          recentInput: entry.hadRecentInput,
          sources: (entry.sources ?? []).map(source => ({
            node: describe(source.node),
            from: [source.previousRect.x, source.previousRect.y, source.previousRect.width, source.previousRect.height].map(Math.round),
            to: [source.currentRect.x, source.currentRect.y, source.currentRect.width, source.currentRect.height].map(Math.round),
          })),
        })
    }).observe({ type: 'layout-shift', buffered: true })
    new PerformanceObserver(list => {
      for (const entry of list.getEntries() as PerformanceResourceTiming[])
        window.entryResources.push({ at: entry.startTime, end: entry.responseEnd, name: entry.name.replace(location.origin, '') })
    }).observe({ type: 'resource', buffered: true })
  } catch {
    // The frames alone still tell what moved.
  }
  const channel = new MessageChannel()
  const tasks = (window as { scheduler?: { postTask?: (run: () => void, options: { priority: 'user-blocking' }) => Promise<void> } })
    .scheduler
  // Read right after the frame was drawn and ahead of the page's own queued work: a commit that is waiting in the queue
  // would otherwise be measured before the frame that lays it out, as a state no frame ever showed.
  const next = () =>
    requestAnimationFrame(() => {
      if (tasks?.postTask) void tasks.postTask(sample, { priority: 'user-blocking' })
      else channel.port2.postMessage(0)
    })
  channel.port1.onmessage = () => sample()
  const sample = () => {
    const scroller = document.querySelector<HTMLElement>('main.workspace:not([inert]) .transcript')
    const current = document.querySelector('#session-navigation [aria-current="page"][data-task-id]')?.getAttribute('data-task-id') ?? null
    if (scroller) {
      const pane = scroller.getBoundingClientRect()
      const inView = (box: DOMRect) => box.bottom > pane.top && box.top < pane.bottom && box.height > 0
      const rows: EntryFrame['rows'] = []
      const blocks: EntryFrame['blocks'] = []
      for (const row of scroller.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const box = row.getBoundingClientRect()
        if (!inView(box)) continue
        const id = row.getAttribute('data-message-id')!
        rows.push([id, Math.round(box.top * 10) / 10, Math.round(box.height * 10) / 10])
        const seen = new Map<string, number>()
        for (const block of row.querySelectorAll<HTMLElement>(
          'p, li, pre, table, h1, h2, h3, h4, .attachment-tile, .process-row, .plan-card, .tool-card, .message-attachments',
        )) {
          // Counted among all of the row's blocks, in view or not: a block keeps its name as the row scrolls.
          const name = `${block.tagName.toLowerCase()}${block.classList[0] ? '.' + block.classList[0] : ''}`
          const index = seen.get(name) ?? 0
          seen.set(name, index + 1)
          const rect = block.getBoundingClientRect()
          if (!inView(rect)) continue
          blocks.push([`${id.slice(-10)}/${name}#${index}`, Math.round(rect.top * 10) / 10, Math.round(rect.height * 10) / 10])
        }
      }
      let drawn = 0
      const marks = scroller.querySelectorAll<SVGSVGElement>('svg[data-file-icon]')
      for (const mark of marks) {
        const use = mark.querySelector('use:last-of-type') as SVGGraphicsElement | null
        try {
          if (use && use.getBBox().width > 0) drawn++
        } catch {
          // Not drawable yet.
        }
      }
      const tiles: EntryFrame['tiles'] = []
      for (const tile of scroller.querySelectorAll<HTMLElement>('.attachment-tile')) {
        const box = tile.getBoundingClientRect()
        if (!inView(box)) continue
        const media = tile.querySelector<HTMLImageElement | HTMLVideoElement>('.attachment-tile-face > :is(img, video)')
        const shown =
          media instanceof HTMLImageElement
            ? media.complete && media.naturalWidth > 0
            : media instanceof HTMLVideoElement
              ? media.readyState >= 2
              : false
        tiles.push([tile.querySelector('.attachment-tile-name')?.textContent ?? '', Math.round(box.top), Math.round(box.height), shown])
      }
      window.entryFrames.push({
        at: performance.now(),
        current,
        scrollTop: Math.round(scroller.scrollTop),
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        rows,
        blocks,
        icons: [marks.length, drawn],
        tiles,
        shape: Array.from(scroller.querySelectorAll<HTMLElement>('.turn'), turn => {
          const parts = Array.from(turn.querySelectorAll<HTMLElement>(':scope > *, :scope > .turn-reply > *'))
          return parts
            .map(part => `${part.classList[0] ?? part.tagName.toLowerCase()}:${Math.round(part.getBoundingClientRect().height)}`)
            .join(' ')
        }),
        arrived: scroller.querySelectorAll('.message-assistant[data-arrived]').length,
        skeleton: !!scroller.querySelector('.transcript-skeleton'),
      })
    } else
      window.entryFrames.push({
        at: performance.now(),
        current,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        rows: [],
        blocks: [],
        icons: [0, 0],
        tiles: [],
        shape: [],
        arrived: 0,
        skeleton: false,
      })
    next()
  }
  next()
}

interface Move {
  /** Milliseconds after the first frame that drew the destination. */
  after: number
  /** The largest change of a block's top between this frame and the one before, among blocks in both. */
  moved: number
  /** How many blocks moved by more than half a pixel. */
  blocks: number
  example: string
  scrollTop: number
  scrollHeight: number
}

/** What happened on screen after the click: when the destination was first drawn, and every later frame that moved it. */
function analyse(frames: EntryFrame[], sessionId: string, clickedAt: number) {
  const after = frames.filter(frame => frame.at >= clickedAt)
  const firstIndex = after.findIndex(frame => frame.current === sessionId && frame.rows.length > 0 && !frame.skeleton)
  if (firstIndex < 0)
    return { firstFrameMs: -1, moves: [] as Move[], maxMove: -1, arrived: -1, iconFrames: 0, tileFrames: 0, frames: after.length }
  const first = after[firstIndex]!
  const moves: Move[] = []
  let iconFrames = 0
  let tileFrames = 0
  for (let index = firstIndex + 1; index < after.length; index++) {
    const before = new Map(after[index - 1]!.blocks.map(block => [block[0], block]))
    const frame = after[index]!
    if (frame.current !== sessionId) break
    let moved = 0
    let count = 0
    let example = ''
    for (const [key, top, height] of frame.blocks) {
      const last = before.get(key)
      if (!last) continue
      const delta = Math.max(Math.abs(top - last[1]), Math.abs(height - last[2]))
      if (delta > 0.5) count++
      if (delta > moved) {
        moved = delta
        example = `${key} top ${last[1]}→${top} height ${last[2]}→${height}`
      }
    }
    if (moved > 0.5)
      moves.push({
        after: Math.round(frame.at - first.at),
        moved,
        blocks: count,
        example,
        scrollTop: frame.scrollTop,
        scrollHeight: frame.scrollHeight,
      })
    if (frame.icons[0] > 0 && frame.icons[1] < frame.icons[0]) iconFrames++
    if (frame.tiles.some(tile => !tile[3])) tileFrames++
  }
  return {
    firstFrameMs: Math.round(first.at - clickedAt),
    firstFrame: { rows: first.rows.length, icons: first.icons, tiles: first.tiles, scrollHeight: first.scrollHeight },
    moves,
    maxMove: moves.reduce((max, move) => Math.max(max, move.moved), 0),
    /** The most replies any frame drew as just arrived. Nothing arrives while an entry is watched. */
    arrived: after.slice(firstIndex).reduce((max, frame) => (frame.current === sessionId ? Math.max(max, frame.arrived) : max), 0),
    /** Frames after the first that still had a file-type mark with nothing drawn, or a tile without its picture. */
    iconFrames,
    tileFrames,
    frames: after.length - firstIndex,
    /** The frames around the first one, for reading what a move was made of. */
    around: after.slice(Math.max(0, firstIndex - 3), firstIndex + 8).map(frame => ({
      at: Math.round(frame.at - clickedAt),
      current: frame.current === sessionId,
      skeleton: frame.skeleton,
      scrollTop: frame.scrollTop,
      scrollHeight: frame.scrollHeight,
      clientHeight: frame.clientHeight,
      rows: frame.rows,
      shape: frame.shape,
    })),
  }
}

interface Painted {
  /** Milliseconds after the click. */
  at: number
  /** Share of the transcript's pixels that differ from the frame painted before. */
  changed: number
  /** The box holding every changed pixel, in CSS pixels. */
  box: [left: number, top: number, right: number, bottom: number]
}

/** How much of `rect` differs between each PNG and the one before it, decoded by the browser itself, each once. */
async function paintedChanges(
  worker: Page,
  shots: ReadonlyArray<{ data: string; at: number }>,
  clickedAt: number,
  rect: { x: number; y: number; width: number; height: number },
): Promise<Painted[]> {
  const held = await worker.evaluateHandle(() => ({ pixels: null as Uint8ClampedArray | null }))
  const painted: Painted[] = []
  for (const shot of shots) {
    const change = await worker.evaluate(
      async ({ held, data, rect }) => {
        const bitmap = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob())
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
        const ctx = canvas.getContext('2d')!
        ctx.drawImage(bitmap, 0, 0)
        const b = ctx.getImageData(rect.x, rect.y, rect.width, rect.height).data
        const a = held.pixels
        held.pixels = b
        if (!a) return null
        let changed = 0
        let left = rect.width,
          top = rect.height,
          right = 0,
          bottom = 0
        for (let y = 0; y < rect.height; y++)
          for (let x = 0; x < rect.width; x++) {
            const i = (y * rect.width + x) * 4
            if (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!) <= 48) continue
            changed++
            if (x < left) left = x
            if (x > right) right = x
            if (y < top) top = y
            if (y > bottom) bottom = y
          }
        return {
          changed: changed / (rect.width * rect.height),
          box: [rect.x + left, rect.y + top, rect.x + right, rect.y + bottom] as [number, number, number, number],
        }
      },
      { held, data: shot.data, rect },
    )
    if (change && change.changed > 0) painted.push({ at: Math.round(shot.at - clickedAt), ...change })
  }
  await held.dispose()
  return painted
}

describe('entering a session from the sidebar', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let page: Page
  let worker: Page
  let scratch = ''
  let control = ''
  const ids = { history: '', running: '', short: '' }

  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)
  const idle = (id: string) =>
    vi.waitFor(async () => expect((await detail(id)).summary.status).toBe('idle'), { timeout: 30_000, interval: 50 })
  const start = async (prompt: string, title: string) => {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'entry-agent', prompt, requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title } })
    return sessionId
  }
  const ask = (id: string, prompt: string, attachmentIds?: string[]) =>
    owner.json(`tasks/${id}/prompt`, {
      method: 'POST',
      body: { prompt, requestId: randomUUID(), ...(attachmentIds ? { attachmentIds } : {}) },
    })

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'latch-entry-'))
    control = join(scratch, 'steps')
    await writeFile(control, '2')
    const agent = join(scratch, 'entry-agent.mjs')
    await writeFile(agent, agentSource(control))
    host = await startTestHost({ hostName: '开发电脑' })
    owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'entry-agent', name: 'Entry Agent', command: process.execPath, args: [agent] },
    })
    // The browser connects before any external Harness runs: while one runs or waits, the Host confirms no new device.
    browser = await chromium.launch(browserLaunchOptions())
    const context = await browser.newContext({
      // The recording this reproduces: a tall dark desktop window.
      viewport: { width: 1414, height: 2083 },
      colorScheme: 'dark',
      reducedMotion: 'no-preference',
      locale: 'zh-CN',
    })
    page = await context.newPage()
    page.setDefaultTimeout(20_000)
    worker = await (await browser.newContext()).newPage()
    await page.addInitScript(watchEntry)
    await enrollBrowser(page, host, { name: '进入会话', dataScope: 'work' })
    const device = (await owner.json<{ devices: Device[] }>('devices')).devices.find(item => item.name === '进入会话')!
    expect((await owner.confirmed(`devices/${device.id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
    await mkdir(OUTPUT, { recursive: true })

    ids.history = await start('第 1 轮：核对清单', '历史与附件')
    await idle(ids.history)
    for (let round = 2; round <= 4; round++) {
      // Turns start further apart than the two seconds within which a record is matched to its turn by time.
      await new Promise(done => setTimeout(done, 2100))
      await ask(ids.history, `第 ${round} 轮：继续核对`)
      await idle(ids.history)
    }
    await new Promise(done => setTimeout(done, 2100))
    // A picture and a short video drawn by the page itself, sent as the person's attachments to the last turn.
    const media = await page.evaluate(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 400
      const ctx = canvas.getContext('2d')!
      const paint = (shift: number) => {
        ctx.fillStyle = `hsl(${210 + shift} 60% 40%)`
        ctx.fillRect(0, 0, 640, 400)
        ctx.fillStyle = 'white'
        ctx.fillRect(40 + shift * 4, 160, 200, 24)
      }
      paint(0)
      const png = canvas.toDataURL('image/png').split(',')[1]!
      const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm' })
      const parts: Blob[] = []
      recorder.ondataavailable = event => parts.push(event.data)
      const stopped = new Promise(resolve => (recorder.onstop = resolve))
      recorder.start()
      for (let frame = 0; frame < 30; frame++) {
        paint(frame)
        await new Promise(resolve => setTimeout(resolve, 33))
      }
      recorder.stop()
      await stopped
      const bytes = new Uint8Array(await new Blob(parts, { type: 'video/webm' }).arrayBuffer())
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      return { png, webm: btoa(binary) }
    })
    const upload = async (name: string, bytes: Buffer) => {
      const metadata = {
        requestId: randomUUID(),
        sessionId: ids.history,
        name,
        size: bytes.length,
        selection: { harnessId: 'entry-agent' },
      }
      const { attachment } = await owner.json<{ attachment: AttachmentRef }>('attachments', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-latch-attachment': Buffer.from(JSON.stringify(metadata)).toString('base64url'),
        },
        rawBody: bytes,
      })
      return attachment.id
    }
    const attached = [
      await upload('screen-recording.webm', Buffer.from(media.webm, 'base64')),
      await upload('image.png', Buffer.from(media.png, 'base64')),
    ]
    await ask(ids.history, '第 5 轮：点击的时候一直会抖动，请按截图和录屏核对', attached)
    await idle(ids.history)

    ids.short = await start('第 1 轮：短对话', '短对话')
    await idle(ids.short)

    ids.running = await start('第 1 轮：先核对', '运行中的会话')
    await idle(ids.running)
    await ask(ids.running, '第 2 轮：继续核对')
    await idle(ids.running)
    await ask(ids.running, '第 3 轮：持续运行并补充断言')
    await vi.waitFor(async () => expect((await detail(ids.running)).summary.status).toBe('running'), { timeout: 30_000, interval: 50 })
    const settled = (await detail(ids.running)).messages.length
    await vi.waitFor(async () => expect((await detail(ids.running)).messages.length).toBeGreaterThan(settled), {
      timeout: 30_000,
      interval: 50,
    })
    if (busy) {
      const noise = await start('背景输出', '另一个忙碌的会话')
      await vi.waitFor(async () => expect((await detail(noise)).summary.status).toBe('running'), { timeout: 30_000, interval: 50 })
    }
    await page.reload()
    await connected(page)
  }, 240_000)

  afterAll(async () => {
    if (control) await writeFile(control, 'done').catch(() => {})
    await page?.context().close()
    await browser?.close()
    await host?.close()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  /**
   * Presses the session's row and returns every frame of the next `watchMs`, with what the browser fetched meanwhile.
   * `rest`: how long the pointer lies on the row first. `press`: how long the button stays down, about 90 ms for a hand.
   */
  async function enter(
    name: keyof typeof ids,
    how: { rest?: number; press?: number; beforeRelease?: () => Promise<void> } = {},
    watchMs = WATCH,
  ) {
    const id = ids[name]
    const row = page.locator(`#session-navigation [data-task-id="${id}"]`).first()
    await row.scrollIntoViewIfNeeded()
    // The listing and the session's own reads, each with how it ended: a status, or the browser's word for an abort.
    const reads: Array<{ name: 'snapshot' | 'detail'; at: number; end: number; outcome: string }> = []
    const open = new Map<Request, (typeof reads)[number]>()
    const began = (request: Request) => {
      const path = new URL(request.url()).pathname
      const name = path === '/link/api/snapshot' ? 'snapshot' : path === `/link/api/tasks/${id}` ? 'detail' : null
      if (!name || request.method() !== 'GET') return
      const read = { name, at: Date.now(), end: -1, outcome: 'open' } as (typeof reads)[number]
      reads.push(read)
      open.set(request, read)
    }
    const ended = (request: Request, outcome: string) => {
      const read = open.get(request)
      if (read) Object.assign(read, { end: Date.now(), outcome })
    }
    // The page ends a pass by aborting its requests, answered or not: only one that never answered counts as given up.
    const answered = (request: Request, status: number) => ended(request, String(status))
    const failed = (request: Request) => {
      if (open.get(request)?.outcome === 'open') ended(request, 'aborted')
    }
    const responded = (response: { request(): Request; status(): number }) => answered(response.request(), response.status())
    page.on('request', began)
    page.on('response', responded)
    page.on('requestfailed', failed)
    // What the compositor actually presented, as a screen recording has it.
    const cdp = await page.context().newCDPSession(page)
    const shots: Array<{ data: string; at: number }> = []
    cdp.on('Page.screencastFrame', frame => {
      shots.push({ data: frame.data, at: (frame.metadata.timestamp ?? 0) * 1000 })
      void cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {})
    })
    await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 })
    const clicked = row.evaluate(
      button =>
        new Promise<number>(resolve => {
          button.addEventListener('click', event => resolve(event.timeStamp), { capture: true, once: true })
          button.setAttribute('data-measuring-entry', '')
        }),
    )
    await page.locator('[data-measuring-entry]').waitFor({ state: 'attached' })
    if (how.rest === undefined && how.press === undefined) await row.click()
    else {
      // The asserting run holds each step until the read it starts has answered, however slow the machine is: what it
      // checks is what the page does with that read, not how fast a hand is. A step that starts none waits a second.
      const answer = () => {
        const from = reads.length
        return async (atMost: number) => {
          if (bench) return page.waitForTimeout(atMost)
          const started = () => reads.slice(from).find(item => item.name === 'detail')
          for (let waited = 0; waited < 1000 && !started(); waited += 20) await page.waitForTimeout(20)
          for (let waited = 0; waited < 5000 && started()?.outcome === 'open'; waited += 20) await page.waitForTimeout(20)
          // The answer is in the browser; the page still has to take it in.
          await page.waitForTimeout(80)
        }
      }
      const rested = answer()
      await row.hover()
      if (how.rest) await rested(how.rest)
      const pressed = answer()
      await page.mouse.down()
      await pressed(how.press ?? 0)
      await how.beforeRelease?.()
      await page.mouse.up()
    }
    const clickedAt = await clicked
    await row.evaluate(button => button.removeAttribute('data-measuring-entry'))
    await page.waitForTimeout(watchMs)
    await cdp.send('Page.stopScreencast')
    await cdp.detach()
    page.off('request', began)
    page.off('response', responded)
    page.off('requestfailed', failed)
    const clickedWall = await page.evaluate(at => performance.timeOrigin + at, clickedAt)
    const pane = await page.locator('main.workspace:not([inert]) .transcript').first().boundingBox()
    const rect = pane
      ? { x: Math.round(pane.x), y: Math.round(pane.y), width: Math.round(pane.width), height: Math.round(pane.height) }
      : { x: 0, y: 0, width: 1414, height: 2083 }
    const later = shots.filter(shot => shot.at >= clickedWall)
    const painted = await paintedChanges(worker, later, clickedWall, rect)
    const captured = await page.evaluate(
      since => ({
        frames: window.entryFrames.filter(frame => frame.at >= since - 50),
        shifts: window.entryShifts.filter(shift => shift.at >= since),
        resources: window.entryResources
          .filter(resource => resource.end >= since)
          .map(resource => ({
            ...resource,
            at: Math.round(resource.at - since),
            end: Math.round(resource.end - since),
          })),
      }),
      clickedAt,
    )
    const result = analyse(captured.frames, id, clickedAt)
    return {
      session: name,
      ...result,
      painted,
      shifts: captured.shifts.map(shift => ({ ...shift, at: Math.round(shift.at - clickedAt) })),
      resources: captured.resources,
      reads: reads.map(read => ({
        ...read,
        at: Math.round(read.at - clickedWall),
        end: read.end < 0 ? -1 : Math.round(read.end - clickedWall),
      })),
    }
  }

  it.skipIf(bench)('asks about no file for a session merely rested on', async () => {
    const asked: string[] = []
    const watch = (request: Request) => {
      const path = new URL(request.url()).pathname
      if (path.includes('/tasks/')) asked.push(path.slice(path.lastIndexOf('/') + 1))
    }
    page.on('request', watch)
    const row = page.locator(`#session-navigation [data-task-id="${ids.short}"]`).first()
    await row.hover()
    await expect.poll(() => asked).toContain(ids.short)
    await page.waitForTimeout(400)
    // The Host records each file it tells a device about: only a press, which opens the session, asks.
    expect(asked).not.toContain('resolve')
    await page.mouse.down()
    await expect.poll(() => asked).toContain('resolve')
    // Let go elsewhere: nothing opens, and the sessions below are still opened for the first time.
    await page.mouse.move(900, 1000)
    await page.mouse.up()
    page.off('request', watch)
    await page.reload()
    await connected(page)
  })

  it('draws a session reached by hand once: nothing moves after the first frame that shows it', async () => {
    if (readDelay > 0)
      await page.route(/\/link\/api\/tasks\/[^/?]+(\?.*)?$/u, async route => {
        if (route.request().method() !== 'GET') return route.fallback()
        await new Promise(done => setTimeout(done, readDelay))
        await route.fallback()
      })
    if (cpu > 1) await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: cpu })
    const entries = []
    entries.push({ kind: 'cold', ...(await enter('history')) })
    const conversation = await page.evaluateHandle(
      parts => parts.map(part => ({ part, element: document.querySelector(`main.workspace ${part}`) })),
      ['.conversation', '.transcript', '.composer [role="textbox"]'],
    )
    entries.push({ kind: 'cold', ...(await enter('running')) })
    entries.push({ kind: 'cold', ...(await enter('short')) })
    // The running session moves on while the page looks at another one.
    const before = (await detail(ids.running)).messages.length
    await writeFile(control, '4')
    await expect.poll(async () => (await detail(ids.running)).messages.length, { timeout: 20_000 }).toBeGreaterThan(before)
    await page.waitForTimeout(400)
    // Let the listing announce the extra steps before the detail brings them, past the ordinary first-frame hold. The
    // detail waits for that listing however slow the machine is: the order is what is checked, not the speed.
    if (!bench)
      await page.route(
        `**/tasks/${ids.running}?history=tail`,
        async route => {
          await Promise.all([
            new Promise(done => setTimeout(done, 220)),
            page.waitForResponse(response => new URL(response.url()).pathname === '/link/api/snapshot'),
          ])
          await route.fallback()
        },
        { times: 1 },
      )
    entries.push({ kind: 'warm-stale', ...(await enter('running')) })
    entries.push({ kind: 'warm', ...(await enter('history')) })
    entries.push({ kind: 'warm', ...(await enter('short')) })
    entries.push({ kind: 'warm', ...(await enter('running')) })
    entries.push({ kind: 'warm', ...(await enter('history')) })
    // The same, as a hand does it: the pointer comes to rest on the row, and the button stays down a moment.
    const advance = async (steps: number) => {
      const held = (await detail(ids.running)).messages.length
      await writeFile(control, String(steps))
      await expect.poll(async () => (await detail(ids.running)).messages.length, { timeout: 20_000 }).toBeGreaterThan(held)
      await page.waitForTimeout(400)
    }
    await advance(6)
    entries.push({ kind: 'warm-stale rested', ...(await enter('running', { rest: 100 + readDelay + 250, press: PRESS })) })
    entries.push({ kind: 'warm', ...(await enter('short', { rest: 150, press: PRESS })) })
    await advance(8)
    entries.push({ kind: 'warm-stale pressed', ...(await enter('running', { rest: 0, press: PRESS })) })
    const rebuilt = await conversation.evaluate(parts =>
      parts.filter(({ element }) => !element?.isConnected || element.closest('[inert]')).map(({ part }) => part),
    )
    // A page opened again holds nothing: each session's first entry, as a hand does it.
    await page.reload()
    await connected(page)
    await page.waitForTimeout(600)
    entries.push({ kind: 'cold rested', ...(await enter('history', { rest: 100 + readDelay + 250, press: PRESS })) })
    entries.push({ kind: 'cold pressed', ...(await enter('short', { rest: 0, press: PRESS })) })
    await page.screenshot({ path: join(OUTPUT, `${label}.png`) })
    await writeFile(join(OUTPUT, `${label}.json`), JSON.stringify({ readDelay, busy, rebuilt, entries }, null, 2) + '\n')
    const summary = entries.map(entry => ({
      session: entry.session,
      kind: entry.kind,
      firstFrameMs: entry.firstFrameMs,
      maxMove: entry.maxMove,
      moves: entry.moves.length,
      iconFrames: entry.iconFrames,
      tileFrames: entry.tileFrames,
      painted: entry.painted.length,
    }))
    console.info(JSON.stringify(summary, null, 2))
    expect(entries.every(entry => entry.firstFrameMs >= 0)).toBe(true)
    if (bench) return
    // Another session is another content of the same conversation and composer. Rebuilding them is what flashed.
    expect(rebuilt).toEqual([])
    // Include a click that beats even pointerdown prefetch when the running conversation has changed. Its cached
    // table used to be drawn and jump by the height of the new steps a frame later.
    const stable = entries.filter(entry => entry.kind !== 'cold')
    expect(stable.map(entry => [entry.kind, entry.session, entry.maxMove])).toEqual(stable.map(entry => [entry.kind, entry.session, 0]))
    // However it was reached, what a session already held is not drawn as arriving: a reply being written when the
    // session is opened stands there, and only what comes in under the reader's eyes fades in.
    expect(entries.map(entry => [entry.kind, entry.session, entry.arrived])).toEqual(entries.map(entry => [entry.kind, entry.session, 0]))
  }, 240_000)

  it.skipIf(bench)('keeps a first reply still when the pressed row has its detail before its file references', async () => {
    // Start a fresh page away from the short conversation, even when the preceding test ended there.
    await page.locator(`#session-navigation [data-task-id="${ids.history}"]`).first().click()
    await page.reload()
    await connected(page)
    const id = ids.short
    let ready = false
    await page.route(
      `**/tasks/${id}/files/resolve`,
      async route => {
        const response = await route.fetch()
        ready = true
        // The file answer is ready before the click. Deliver it only after one frame has selected the row.
        await page.waitForFunction(target => window.entryFrames.at(-1)?.current === target, id)
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    const entry = await enter('short', {
      rest: 0,
      press: PRESS,
      beforeRelease: async () => {
        await expect.poll(() => ready).toBe(true)
      },
    })
    expect(entry.firstFrameMs).toBeGreaterThanOrEqual(0)
    expect(entry.maxMove).toBe(0)
    expect(entry.firstFrame?.icons[0]).toBeGreaterThan(0)
  })
})
