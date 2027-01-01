import { chromium, type Browser, type BrowserContextOptions, type Locator, type Page } from '@playwright/test'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { browserLaunchOptions } from './helpers/browser.ts'
import { recordClipboardWrites } from './helpers/clipboard.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'

/**
 * The transcript under a long session and a stream, on the real worker and the real reading position, with no Host: a
 * frame is `window.showDetail`. Budgets are counts (renders, spans, coloured blocks), which load does not change.
 */

const FN = (index: number) =>
  `export function value${index}(input: string): string {\n  const answer = "text ${index}" // note\n  return answer + input\n}`
const block = (index: number) => `\`\`\`ts\n${FN(index)}\n\`\`\``
const SESSION = 'session-fixture'

function history(turns: number, blocksPerTurn = 2): Message[] {
  const messages: Message[] = []
  for (let turn = 0; turn < turns; turn++) {
    messages.push({ id: `user-${turn}`, role: 'user', text: `问题 ${turn}` })
    messages.push({
      id: `reply-${turn}`,
      role: 'assistant',
      model: 'fixture',
      text: Array.from(
        { length: blocksPerTurn },
        (_, index) => `第 ${turn} 轮说明 ${index}\n\n${block(turn * blocksPerTurn + index)}`,
      ).join('\n\n'),
    })
  }
  return messages
}
/** Replies of plain paragraphs, as tall as `paragraphs` makes them: no code, so nothing colours and moves them later. */
function prose(turns: number, paragraphs: number, prefix = ''): Message[] {
  const messages: Message[] = []
  for (let turn = 0; turn < turns; turn++) {
    messages.push({ id: `${prefix}user-${turn}`, role: 'user', text: `问题 ${turn}` })
    messages.push({
      id: `${prefix}reply-${turn}`,
      role: 'assistant',
      model: 'fixture',
      text: Array.from({ length: paragraphs }, (_, index) => `第 ${turn} 轮第 ${index} 段 word${turn}x${index} 说明文字。`).join('\n\n'),
    })
  }
  return messages
}
function detail(
  messages: Message[],
  options: { liveText?: string; running?: boolean; cursor?: number; liveId?: string; id?: string } = {},
): TaskDetail {
  return {
    summary: {
      id: options.id ?? SESSION,
      title: '夹具',
      status: options.running ? 'running' : 'idle',
      updatedAt: '2026-10-31T00:00:00.000Z',
    },
    messages,
    liveText: options.liveText ?? '',
    ...(options.liveId ? { liveMessageId: options.liveId } : {}),
    cursor: options.cursor ?? 1,
  } as unknown as TaskDetail
}

// React calls this hook on every commit. A fiber that rendered this commit has the PerformedWork flag; a subtree a memo
// bailed out of keeps its old child pointer and is not walked. The test also asserts the live turn counted, so a React
// that stopped reporting this would fail rather than pass with zero.
const COUNT_RENDERS = () => {
  const renders: Record<string, number> = {}
  const redraws: Record<string, number> = {}
  const walk = (fiber: FiberNode | null) => {
    for (let node = fiber; node; node = node.sibling) {
      const label = node.type?.name
      if (label && node.flags & 1) {
        renders[label] = (renders[label] ?? 0) + 1
        if (node.alternate) redraws[label] = (redraws[label] ?? 0) + 1
      }
      if (!node.alternate || node.child !== node.alternate.child) walk(node.child)
    }
  }
  interface FiberNode {
    type?: { name?: string }
    flags: number
    sibling: FiberNode | null
    child: FiberNode | null
    alternate: FiberNode | null
  }
  Object.assign(window, {
    renders,
    redraws,
    __REACT_DEVTOOLS_GLOBAL_HOOK__: {
      supportsFiber: true,
      isDisabled: false,
      inject: () => 1,
      onCommitFiberUnmount: () => {},
      onCommitFiberRoot: (_id: number, root: { current: FiberNode }) => {
        walk(root.current.child)
      },
      checkDCE: () => {},
    },
  })
}
declare global {
  interface Window {
    renders: Record<string, number>
    /** The renders of what was drawn before. A turn that the transcript mounts later, as it makes room, is not one. */
    redraws: Record<string, number>
    transcriptActions: string[]
    transcriptEdits: Array<{ messageId: string; before: string | undefined }>
    placedTurnKeys: string[]
    bubbleHeightReads: number
  }
}

describe('streaming render', () => {
  let server: ViteDevServer, browser: Browser, page: Page

  const open = async (width = 1000, height = 900, options?: Pick<BrowserContextOptions, 'isMobile' | 'hasTouch' | 'colorScheme'>) => {
    await page?.close()
    page = await browser.newPage({ viewport: { width, height }, reducedMotion: 'reduce', ...options })
    page.setDefaultTimeout(30_000)
    await page.addInitScript(COUNT_RENDERS)
    await page.goto(`${server.resolvedUrls!.local[0]!}test/transcript-harness.html`)
    await page.waitForFunction(() => typeof window.showDetail === 'function')
  }
  const show = (value: TaskDetail) => page.evaluate(next => window.showDetail(next), value)
  // Virtual turns exchange estimated heights for measured ones after the first paint. Take the
  // baseline only once both frames agree, before issuing the input whose effect is being measured.
  const settleTranscript = (view: Locator) =>
    view.evaluate(async element => {
      await document.fonts.ready
      let height: number
      do {
        height = element.scrollHeight
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      } while (element.scrollHeight !== height)
    })
  const scrollTop = (top: number) =>
    page.evaluate(value => {
      const element = document.querySelector('.transcript')!
      element.dispatchEvent(new WheelEvent('wheel', { deltaY: value - element.scrollTop, bubbles: true }))
      element.scrollTop = value
    }, top)

  beforeAll(async () => {
    server = await createServer({
      configFile: false,
      root: resolve('apps/web'),
      server: { host: '127.0.0.1', port: 0 },
      logLevel: 'error',
      // Its own: the other Vite fixtures prebundle other sets, and would make each other's runs cold.
      cacheDir: resolve('node_modules/.vite-streaming-render'),
      optimizeDeps: {
        entries: ['test/transcript-harness.tsx'],
        include: [
          '@shikijs/core',
          '@shikijs/engine-javascript',
          ...new Set((await readFile(resolve('apps/web/src/preview/highlight.worker.ts'), 'utf8')).match(/@shikijs\/langs\/[a-z]+/gu)),
        ],
      },
    })
    await server.listen()
    browser = await chromium.launch(browserLaunchOptions())
    // On a cold cache Vite finds dependencies as they load and reloads the page, which would lose a fixture mid-test.
    await open()
    for (let tries = 0; tries < 90; tries++) {
      await show(detail(history(2))).catch(() => {})
      if (
        (await page
          .locator('.syn-keyword')
          .count()
          .catch(() => 0)) > 0
      )
        return
      await new Promise(done => setTimeout(done, 1000))
    }
    throw new Error('The harness never coloured a block')
  })
  afterAll(async () => {
    await page?.close()
    await browser?.close()
    await server?.close()
  })

  it('colours the newest block of a 600-block session, only what is near the view, and the rest as they come', async () => {
    await open()
    const viewport = await page.evaluateHandle(() => {
      const counts = { lookups: 0, observed: 0, wrongRoot: 0 }
      const scrollport = document.querySelector('.transcript')
      const computedStyle = window.getComputedStyle.bind(window)
      const observe = IntersectionObserver.prototype.observe
      window.getComputedStyle = (element, pseudo) => {
        if (new Error().stack?.includes('/preview/viewportGate.ts')) counts.lookups++
        return computedStyle(element, pseudo)
      }
      IntersectionObserver.prototype.observe = function (this: IntersectionObserver, element) {
        if (element.matches('.message-code > pre')) {
          counts.observed++
          if (this.root !== scrollport) counts.wrongRoot++
        }
        return observe.call(this, element)
      }
      return counts
    })
    await show(detail(history(300)))
    const last = page.locator('.message-code').last()
    await last.locator('.syn-keyword').first().waitFor()
    const coloured = () => page.locator('.message-code:has(.syn-keyword)').count()
    // A screen and the margin around it, out of 600 blocks.
    await expect.poll(coloured).toBeGreaterThan(0)
    const near = await coloured()
    expect(near).toBeLessThan(40)
    expect(await page.locator('[class^="syn-"]').count()).toBeLessThan(40 * 60)
    const initial = await viewport.jsonValue()
    expect(initial.observed).toBeGreaterThanOrEqual(near)
    expect(initial.observed).toBeLessThan(600)
    expect(await page.locator('[data-turn-slot="user-0"]').count()).toBe(1)
    for (const top of [0, 60_000, 30_000]) {
      await scrollTop(top)
      if (top === 0) await page.locator('[data-message-id="reply-0"] .syn-keyword').first().waitFor()
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const view = document.querySelector('.transcript')!.getBoundingClientRect()
              const visible = [...document.querySelectorAll('.message-code')].filter(code => {
                const rect = code.getBoundingClientRect()
                return rect.bottom > view.top && rect.top < view.bottom
              })
              return visible.length > 0 && visible.every(code => code.querySelector('.syn-keyword'))
            }),
          { timeout: 45_000 },
        )
        .toBe(true)
    }
    expect(await coloured()).toBeLessThan(600)
    const counts = await viewport.jsonValue()
    expect(counts.observed).toBeGreaterThan(initial.observed)
    expect(counts.observed).toBeLessThan(600)
    expect(counts.wrongRoot).toBe(0)
    expect(counts.lookups).toBe(0)
    await viewport.dispose()
  })

  it('keeps settled turns from rendering during a stream, and spans bounded as a block grows', async () => {
    await open()
    const past = history(30)
    await show(detail(past, { running: true, cursor: 0 }))
    await page.locator('.message-code').last().locator('.syn-keyword').first().waitFor()
    await page.evaluate(() => {
      for (const key of Object.keys(window.renders)) delete window.renders[key]
    })
    const frames = 40
    const stream = Array.from({ length: frames * 5 }, (_, index) => `const line${index} = ${index} // comment`)
    const liveId = 'reply-live'
    const spans: number[] = []
    for (let frame = 1; frame <= frames; frame++) {
      const liveText = `说明\n\n\`\`\`ts\n${stream.slice(0, frame * 5).join('\n')}\nconst par`
      await show(detail([...past, { id: 'user-live', role: 'user', text: '继续' }], { running: true, liveText, liveId, cursor: frame }))
      if (frame % 10 === 0) spans.push(await page.locator('.message-code.is-open [class^="syn-"]').count())
    }
    const live = page.locator('[data-message-id="reply-live"]')
    await live.locator('.message-code .syn-keyword').first().waitFor()
    const renders = await page.evaluate(() => window.renders)
    // Each frame draws the live turn and its row, and no other. The new prompt's turn is the one added, once.
    expect(renders.TurnView).toBeGreaterThanOrEqual(frames)
    expect(renders.TurnView).toBeLessThanOrEqual(frames + 2)
    expect(renders.MessageContent).toBeLessThanOrEqual(frames + 2)
    // 200 lines arrived; the tail draws 17 of them, about ten spans each.
    expect(Math.max(...spans)).toBeLessThanOrEqual(17 * 12)
    expect(await live.locator('pre code').textContent()).not.toContain('line0 ')
  })

  it('does not revisit settled history fields when only the live tail grows', async () => {
    await open()
    const past = prose(300, 1)
    const value = detail([...past, { id: 'user-live', role: 'user', text: '继续' }], {
      running: true,
      liveText: '正在回复',
      liveId: 'reply-live',
    })
    await page.evaluate(({ value, count }) => window.watchHistory(value, count), { value, count: past.length })
    const live = page.locator('[data-message-id="reply-live"]')
    await expect.poll(() => live.textContent()).toContain('正在回复')
    const mounted = page.locator('[data-message-id]')
    await settleTranscript(page.locator('.transcript'))
    // Far history stays in slots. The settled row beside the active turn is mounted throughout.
    expect(await page.locator('[data-turn-slot="user-0"]').count()).toBe(1)
    expect(await mounted.count()).toBeLessThan(past.length)
    const settled = page.locator('[data-message-id="reply-299"]')
    await settled.evaluate(element => element.setAttribute('data-owned-node', 'history'))
    expect(await page.evaluate(() => window.takeHistoryReads())).toBeGreaterThan(0)
    const railRenders = await page.evaluate(() => window.renders.ConversationRail)
    expect(railRenders).toBeGreaterThan(0)
    const counts: number[] = []
    for (let frame = 1; frame <= 3; frame++) {
      await page.evaluate(text => window.appendLive(text), ` 新片段${frame}`)
      await expect.poll(() => live.textContent()).toContain(`新片段${frame}`)
      counts.push(await page.evaluate(() => window.takeHistoryReads()))
    }
    expect(await settled.getAttribute('data-owned-node')).toBe('history')
    expect(await mounted.count()).toBeLessThan(past.length)
    expect(await settled.textContent()).toContain('word299x0')
    expect(counts, 'settled history field reads in three actual DOM commits').toEqual([0, 0, 0])
    expect(await page.evaluate(() => window.renders.ConversationRail)).toBe(railRenders)
    for (let frame = 1; frame <= 3; frame++) {
      const liveText = `旧 Host 发送完整帧 ${frame}`
      await show({ ...value, cursor: value.cursor + frame, liveText })
      await expect.poll(() => live.textContent()).toContain(liveText)
    }
    expect(await page.evaluate(() => window.renders.ConversationRail)).toBe(railRenders)
  })

  it.each(['Code', 'personal Agent'])(
    'keeps a large folded section out of the DOM while prose grows in the same turn (%s)',
    async surface => {
      await open()
      const person = surface === 'personal Agent' ? { name: '夹具助手', avatar: 'unknown' as const } : undefined
      if (person) await page.evaluate(speaker => window.showTranscriptOptions({ speaker }), person)
      const count = 240
      const output = '唯一的编译输出标记'
      const tools: Message[] = Array.from({ length: count }, (_, index) => ({
        id: `tool-${index}`,
        role: 'tool',
        state: 'completed',
        text: '',
        toolName: 'execute',
        tool: { kind: 'execute', input: JSON.stringify({ command: `echo step-${index}` }), output: index === count - 1 ? output : '' },
      }))
      const value = detail([{ id: 'user', role: 'user', text: '检查编译结果。' }, ...tools], {
        running: true,
        liveId: 'reply-live',
        liveText: '正在整理编译结果。',
      })
      const section = page.locator('.steps-row')
      const heading = section.locator('> .process-row')
      const cards = section.locator('.tool-card')
      // An untouched fold also defers its body when tools arrive one at a time on a live turn.
      for (const received of [1, 12]) {
        await show(detail(value.messages.slice(0, received + 1), { running: true, cursor: received }))
        await expect.poll(() => heading.innerText()).toBe(`运行 ${received} 条命令`)
        expect(await heading.getAttribute('aria-expanded')).toBe('false')
        expect(await cards.count()).toBe(received)
      }
      await heading.evaluate(button => button.setAttribute('data-owned-node', 'section'))

      await page.evaluate(next => window.watchHistory(next, next.messages.length), {
        ...value,
        cursor: count,
        ...(person ? { liveReasoning: '先核对每条命令的结果。', liveReasoningMs: 4000 } : {}),
      })
      const summary = section.getByRole('button', { name: `运行 ${count} 条命令`, exact: true })
      const answer = page.locator('[data-message-id="reply-live"]')
      await summary.waitFor()
      await expect.poll(() => answer.textContent()).toContain('正在整理编译结果。')
      if (person) await page.locator('.assistant-meta-person').getByText(person.name, { exact: true }).waitFor()
      expect(await cards.count()).toBe(0)
      expect(await summary.getAttribute('data-owned-node')).toBe('section')
      expect(await page.evaluate(() => window.takeHistoryReads())).toBeGreaterThan(0)
      const reads: number[] = []
      for (let frame = 1; frame <= 3; frame++) {
        const text = ` 第 ${frame} 条结果。`
        await page.evaluate(chunk => window.appendLive(chunk), text)
        await expect.poll(() => answer.textContent()).toContain(text)
        reads.push(await page.evaluate(() => window.takeHistoryReads()))
      }
      expect(Math.max(...reads), `committed fields read in three prose updates: ${reads.join(', ')}`).toBeLessThanOrEqual(16)
      expect(await summary.getAttribute('data-owned-node')).toBe('section')
      expect(await summary.getAttribute('aria-expanded')).toBe('false')
      expect(await cards.count()).toBe(0)

      await summary.click()
      const rest = section.getByRole('button', { name: `显示其余 ${count - 8} 步`, exact: true })
      await rest.waitFor()
      expect(await cards.count()).toBe(8)
      const first = cards.first().locator('.tool-card-header')
      await first.click()
      await summary.click()
      await section.locator('> .ui-collapse[data-state="closed"]').waitFor({ state: 'attached' })
      expect(await cards.filter({ visible: true }).count()).toBe(0)
      await summary.click()
      expect(await first.getAttribute('aria-expanded')).toBe('true')
      await summary.click()
      await section.locator('> .ui-collapse[data-state="closed"]').waitFor({ state: 'attached' })

      await page.evaluate(() => window.openFind())
      await page.getByRole('searchbox').fill(output)
      await expect.poll(() => page.getByRole('search').getByRole('status').textContent()).toBe('1/1')
      const match = section.locator(`[data-message-id="tool-${count - 1}"] .tool-output`)
      await match.waitFor()
      expect(await match.textContent()).toBe(output)
      expect(await summary.getAttribute('aria-expanded')).toBe('true')
      expect(await section.locator('.steps-rest').getAttribute('aria-expanded')).toBe('true')
      await expect
        .poll(() => page.evaluate(() => [...(CSS.highlights.get('latch-find-current') ?? [])].map(range => range.toString())))
        .toEqual([output])
    },
  )

  it('keeps only the open head mounted when more steps arrive behind the other disclosure', async () => {
    await open()
    const start: Message[] = [
      { id: 'user', role: 'user', text: '检查每一步的编译结果。' },
      ...Array.from({ length: 36 }, (_, index): Message => ({
        id: `tool-${index}`,
        role: 'tool',
        state: index === 35 ? 'running' : 'completed',
        text: '',
        toolName: 'execute',
        tool: { kind: 'execute', input: JSON.stringify({ command: `echo step-${index}` }), output: `step-${index}` },
      })),
    ]
    await show(detail(start.slice(0, 13), { running: true }))
    const section = page.locator('.steps-row')
    const heading = section.locator('> .process-row')
    await heading.click()
    const rest = section.locator('.steps-rest')
    await expect.poll(() => rest.innerText()).toBe('显示其余 4 步')
    const cards = section.locator('.tool-card')
    expect(await cards.count()).toBe(12)
    expect(await cards.filter({ visible: true }).count()).toBe(8)
    const first = cards.first().locator('.tool-card-header')
    await first.click()
    await cards.first().locator('.tool-output').waitFor()
    expect(await first.getAttribute('aria-expanded')).toBe('true')
    await rest.focus()

    await show(detail(start, { running: true, cursor: 2 }))
    await expect.poll(() => rest.innerText()).toBe('显示其余 28 步')
    expect(await heading.innerText()).toContain('echo step-35')
    expect(await cards.count()).toBe(8)
    expect(await first.getAttribute('aria-expanded')).toBe('true')
    expect(await rest.evaluate(button => button === document.activeElement)).toBe(true)
    await rest.press('Enter')
    const latest = section.locator('[data-message-id="tool-35"]')
    await latest.waitFor()
    expect(await latest.locator('.ui-spinner').isVisible()).toBe(true)
    expect(await cards.count()).toBe(36)
    expect(await rest.evaluate(button => button === document.activeElement)).toBe(true)
  })

  it.each(['leading step', 'middle step', 'leading step with more open'] as const)(
    'keeps the next displayed work steps visible when a %s fails',
    async scenario => {
      const split = scenario === 'middle step'
      const more = scenario === 'leading step with more open'
      await open(split ? 390 : more ? 768 : 1440, 900, { colorScheme: split ? 'dark' : 'light' })
      const command = (id: string, state: Message['state']): Message => ({
        id,
        role: 'tool',
        text: '',
        state,
        toolName: 'execute',
        tool: { kind: 'execute', input: JSON.stringify({ command: `echo ${id}` }) },
      })
      const user: Message = { id: 'user', role: 'user', text: '检查这两条命令。' }
      const unrelated = [command('unrelated-command', 'completed'), command('earlier-failure', 'failed')]
      const earlier = split ? [command('earlier-command', 'completed')] : []
      const first = command('active-command', 'running')
      const upcoming = Array.from({ length: more ? 10 : 1 }, (_, index) => command(`next-command-${index}`, 'queued'))
      const next = upcoming[more ? 7 : 0]!
      const before = [user, ...unrelated, ...earlier]
      await show(detail([...before, first], { running: true }))
      const folds = page.locator('.steps-row > .process-row')
      await folds.last().click()
      await show(detail([...before, first, ...upcoming], { running: true, cursor: 2 }))
      const rest = page.locator('.steps-rest')
      if (more) {
        await rest.click()
        await page.locator(`.steps-rest-body [data-message-id="${next.id}"]`).waitFor()
      }
      const nextRow = page.locator(`[data-message-id="${next.id}"]`)
      await nextRow.waitFor()
      const nextControl = nextRow.locator('.tool-card-header')
      await nextControl.focus()
      await nextControl.evaluate(button => button.setAttribute('data-owned-node', 'next-command'))

      // While the turn keeps running, the failed command moves to the visible exception row. This must not close the
      // disclosure the reader just opened for the neighbouring work.
      await show(detail([...before, { ...first, state: 'failed' }, ...upcoming], { running: true, cursor: 3 }))
      await page.locator('.work-rows > [data-message-id="active-command"].tool-failed').waitFor()
      expect(await nextRow.isVisible()).toBe(true)
      if (more) {
        expect(await rest.getAttribute('aria-expanded')).toBe('true')
        expect(await page.locator(`.steps-rest-body [data-message-id="${next.id}"]`).count()).toBe(0)
      } else {
        expect(await nextControl.getAttribute('data-owned-node')).toBe('next-command')
        expect(await nextControl.evaluate(button => button === document.activeElement)).toBe(true)
      }
      expect(await folds.first().getAttribute('aria-expanded')).toBe('false')
      const workRows = page.locator('.work-rows .tool-card').filter({ visible: true })
      expect(await workRows.evaluateAll(rows => rows.map(row => row.getAttribute('data-message-id')))).toEqual([
        'earlier-failure',
        ...earlier.map(message => message.id),
        'active-command',
        ...upcoming.map(message => message.id),
      ])
    },
  )

  it("stands a thinking mark where the live turn's text will be, and takes it away when text arrives", async () => {
    await open()
    const past = [
      { id: 'prior', role: 'user', text: '上一条提问', turnId: 'run-prior' },
      { id: 'prior-reply', role: 'assistant', text: '上一轮已经答复' },
    ] satisfies Message[]
    const user: Message = { id: 'user-wait', role: 'user', text: '继续', turnId: 'run-wait' }
    const since = new Date(Date.now() - 12_000).toISOString()
    const preparing = detail(past, { running: true })
    preparing.summary.live = { runId: 'run-wait', activity: 'starting', since, runStartedAt: since, lastEventAt: since }
    await show(preparing)
    const old = page.locator('[data-turn="prior"]')
    await old.getByText('上一轮已经答复').waitFor()
    expect(await old.locator('.thinking-line').count()).toBe(0)
    const messages = [...past, user]
    const current = page.locator('[data-turn="user-wait"]')
    const status = current.locator('.thinking-line')
    await mkdir('test-results/reply-waiting', { recursive: true })
    const tracking = detail(messages, { running: true, liveId: 'reply-wait' })
    tracking.summary.live = preparing.summary.live
    tracking.activity = { phase: 'tracking' }
    await show(tracking)
    await expect.poll(() => status.textContent()).toMatch(/^正在记录项目文件…0:1\d$/u)
    await page.screenshot({ path: 'test-results/reply-waiting/tracking.png', animations: 'disabled' })
    await show({ ...tracking, activity: { phase: 'starting' } })
    await expect.poll(() => status.textContent()).toMatch(/^正在启动 夹具…0:1\d$/u)
    await page.screenshot({ path: 'test-results/reply-waiting/starting.png', animations: 'disabled' })
    const waitingOnModel = detail(messages, { running: true, liveId: 'reply-wait', cursor: 2 })
    waitingOnModel.summary.live = { ...preparing.summary.live, activity: 'model' }
    await show(waitingOnModel)
    await expect.poll(() => status.textContent()).toMatch(/^思考中0:1\d$/u)
    // Under the author's line, where the reply's first words will start; the author's line itself says nothing.
    const [line, word] = await Promise.all([page.locator('.assistant-meta').last().boundingBox(), status.boundingBox()])
    expect(word!.y).toBeGreaterThanOrEqual(line!.y + line!.height - 1)
    expect(word!.x).toBeLessThan(line!.x + 8)
    expect(await page.locator('.assistant-meta-status').count()).toBe(0)
    await page.screenshot({ path: 'test-results/reply-waiting/waiting.png', animations: 'disabled' })
    const writing = detail(messages, { running: true, liveId: 'reply-wait', liveText: '开始回答', cursor: 3 })
    writing.summary.live = waitingOnModel.summary.live
    await show(writing)
    await page.locator('[data-message-id="reply-wait"]').getByText('开始回答').waitFor()
    await expect.poll(() => status.count()).toBe(0)
    await page.screenshot({ path: 'test-results/reply-waiting/writing.png', animations: 'disabled' })
    const committed = detail([...messages, { id: 'reply-wait', role: 'assistant', text: '回复已记录' }], { running: true, cursor: 4 })
    committed.summary.live = waitingOnModel.summary.live
    await show(committed)
    await current.getByText('回复已记录').waitFor()
    expect(await page.locator('.thinking-line').count()).toBe(0)
  })

  it('keeps history settled while a new run locks and restores editing', async () => {
    await open()
    await page.evaluate(() => {
      window.transcriptEdits = []
      window.showTranscriptOptions({
        onEditFrom: (message, before) => window.transcriptEdits.push({ messageId: message.id, before }),
      })
    })
    const past = prose(300, 1)
    await show(detail(past))
    const oldPrompt = page.locator('[data-message-id="user-298"]')
    const edit = oldPrompt.getByRole('button', { name: '从这里编辑', exact: true })
    await edit.waitFor()
    await settleTranscript(page.locator('.transcript'))
    expect(await edit.isEnabled()).toBe(true)
    const countTurns = () => page.evaluate(() => window.redraws.TurnView ?? 0)
    const user: Message = { id: 'user-live', role: 'user', text: '继续' }
    const before = await countTurns()
    await show(detail([...past, user], { running: true, liveId: 'reply-live', liveText: '开始', cursor: 2 }))
    const reply = page.locator('[data-message-id="reply-live"]')
    await reply.waitFor()
    expect(await edit.isDisabled()).toBe(true)
    expect(await page.evaluate(() => window.transcriptEdits)).toEqual([])
    const running = await countTurns()
    expect(running - before).toBeLessThanOrEqual(6)

    await show(detail([...past, user, { id: 'reply-live', role: 'assistant', text: '完成' }], { cursor: 3 }))
    await expect.poll(() => reply.textContent()).toContain('完成')
    await expect.poll(() => edit.isEnabled()).toBe(true)
    expect((await countTurns()) - running).toBeLessThanOrEqual(6)
    await oldPrompt.hover()
    await edit.click()
    expect(await page.evaluate(() => window.transcriptEdits)).toEqual([{ messageId: 'user-298', before: 'reply-297' }])
  })

  it('keeps each work segment at its own paragraph as tools arrive and the turn finishes', async () => {
    // Tall enough that the running turn, the place kept for its status line included, still fits when the fold is opened.
    await open(768, 680)
    const command = (id: string, state: Message['state'] = 'completed'): Message => ({
      id,
      role: 'tool',
      text: '',
      state,
      toolName: 'execute',
      tool: { kind: 'execute', input: JSON.stringify({ command: `echo ${id}` }) },
    })
    const current: Message[] = [
      { id: 'user', role: 'user', text: '检查最近的改动。' },
      { id: 'intro', role: 'assistant', text: '我先查看改动记录。' },
      ...Array.from({ length: 18 }, (_, index) => command(`first-${index}`)),
      { id: 'update', role: 'assistant', text: '记录已经核对，接下来检查工作区。' },
      command('second', 'running'),
    ]
    const since = new Date(Date.now() - 10_000).toISOString()
    const live = { runId: 'run', activity: 'command' as const, since, runStartedAt: since, lastEventAt: since }
    const workingTurn = detail(current, { running: true })
    workingTurn.summary.live = live
    await show(workingTurn)
    const groups = page.locator('.steps-row > .process-row')
    await expect.poll(() => groups.count()).toBe(2)
    expect(await groups.first().getAttribute('aria-expanded')).toBe('false')
    expect(await groups.last().innerText()).toContain('second')
    const working = groups.last().locator('.ui-spinner')
    await working.waitFor()
    await expect.poll(() => groups.last().locator('.thinking-clock').innerText()).toMatch(/^本轮 0:\d{2}$/u)
    expect(await page.locator('.thinking-line').count()).toBe(0)
    expect(await groups.first().locator('.ui-spinner').count()).toBe(0)
    await groups.last().click()
    await page.locator('[data-message-id="second"] .ui-spinner').waitFor()
    expect(await working.count()).toBe(0)
    expect(await groups.last().locator('.thinking-clock').isVisible()).toBe(true)
    await groups.last().click()
    await working.waitFor()
    await page.locator('[data-message-id="second"]').waitFor({ state: 'hidden' })
    await page.locator('[data-message-id="update"]').waitFor()
    const y = () => groups.first().evaluate(button => button.getBoundingClientRect().top)
    const transcript = page.locator('.transcript')
    const scrolled = () => transcript.evaluate(element => element.scrollTop)
    const before = await y()
    const scrolledBefore = await scrolled()
    await groups.first().focus()
    await groups.first().press('Enter')
    await page.locator('[data-message-id="first-0"]').waitFor()
    await expect.poll(y).toBeCloseTo(before, 0)
    const finished: Message[] = [
      ...current.slice(0, -1),
      command('second'),
      command('check-failed', 'failed'),
      { id: 'answer', role: 'assistant', text: '有一项检查需要处理。' },
    ]
    await show(detail(finished, { cursor: 2 }))
    await page.locator('[data-message-id="answer"]').waitFor()
    expect(await groups.first().getAttribute('aria-expanded')).toBe('true')
    expect(await groups.last().getAttribute('aria-expanded')).toBe('false')
    expect(await groups.locator('.ui-spinner').count()).toBe(0)
    expect(await page.locator('[data-message-id="check-failed"]').isVisible()).toBe(true)
    expect(await page.locator('[data-message-id="second"]').isVisible()).toBe(false)
    expect(await groups.first().evaluate(button => button === document.activeElement)).toBe(true)
    // Opened while the transcript still fit, the fold keeps following the bottom as the answer arrives: the view moves by
    // exactly that scroll, nothing above the fold shifts, and its heading stays in view.
    expect(await transcript.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThanOrEqual(1)
    expect(await y()).toBeCloseTo(before - ((await scrolled()) - scrolledBefore), 0)
    expect(await y()).toBeGreaterThanOrEqual(await transcript.evaluate(element => element.getBoundingClientRect().top))
  })

  it('animates the current folded thought only while its turn is live and motion is allowed', async () => {
    await open()
    const user: Message = { id: 'user', role: 'user', text: '核对改动。' }
    const read: Message = { id: 'read', role: 'tool', text: 'done', state: 'completed', toolName: 'read' }
    const thought = { ...detail([user], { running: true, liveId: 'reply' }), liveReasoning: '正在核对。' }
    await show(thought)
    const heading = page.locator('.steps-row > .process-row').filter({ hasText: '思考中' })
    const spinner = heading.locator('.ui-spinner')
    const hasLoop = () =>
      spinner.evaluate(element =>
        element
          .getAnimations()
          .some(animation => animation.playState === 'running' && animation.effect?.getTiming().iterations === Infinity),
      )
    await spinner.waitFor()
    expect(await heading.evaluate(button => document.getElementById(button.getAttribute('aria-controls') ?? '')?.textContent)).toContain(
      '正在核对。',
    )
    expect(await spinner.getAttribute('aria-hidden')).toBe('true')
    expect(await hasLoop()).toBe(false)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(hasLoop).toBe(true)
    await page.evaluate(() => document.documentElement.setAttribute('data-motion', 'reduce'))
    await expect.poll(hasLoop).toBe(false)
    await page.evaluate(() => document.documentElement.removeAttribute('data-motion'))
    await expect.poll(hasLoop).toBe(true)
    await heading.click()
    await page.getByText('正在核对。', { exact: true }).waitFor()
    expect(await spinner.count()).toBe(1)

    // In a mixed segment the same summary can say 思考中 after an earlier tool has finished.
    await show({ ...thought, messages: [user, read] })
    await expect.poll(() => heading.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(hasLoop).toBe(true)
    await page.evaluate(() => window.showTranscriptOptions({ frozenAt: Date.now() }))
    await expect.poll(() => spinner.count()).toBe(0)
    await page.evaluate(() => window.showTranscriptOptions({}))
    await expect.poll(hasLoop).toBe(true)
    // A stale running tool in a settled snapshot also has no live activity to animate.
    await show(
      detail([user, { ...read, state: 'running' }, { id: 'reply', role: 'assistant', reasoning: '正在核对。', text: '核对完毕。' }]),
    )
    await page.getByText('核对完毕。', { exact: true }).waitFor()
    expect(await page.locator('.steps-row > .process-row .ui-spinner').count()).toBe(0)
  })

  it.each([2, 23])('keeps the old tail DOM, work expansion and text selection after %i earlier turns', async rounds => {
    await open()
    // The second case starts a new group when the old tail becomes history.
    const past = prose(rounds, 1)
    const current: Message[] = [
      ...past,
      { id: 'user-tail', role: 'user', text: '尾轮问题' },
      {
        id: 'tool:tail',
        role: 'tool',
        text: 'done',
        toolName: 'execute',
        state: 'completed',
        tool: { kind: 'execute', input: '{"command":"echo done"}' },
      },
      { id: 'reply-tail', role: 'assistant', text: '保留这段选择', state: 'completed' },
    ]
    await show(detail(current))
    const turn = page.locator('[data-turn="user-tail"]')
    const fold = turn.locator('.steps-row > .process-row')
    await fold.click()
    expect(await fold.getAttribute('aria-expanded')).toBe('true')
    await page.locator('[data-message-id="reply-tail"]').evaluate(element => {
      element.setAttribute('data-owned-node', 'tail')
      const range = document.createRange()
      range.selectNodeContents(element.querySelector('.message-content')!)
      const selection = document.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    const selected = await page.evaluate(() => document.getSelection()?.toString())
    expect(selected).toContain('保留这段选择')
    const next: Message[] = [...current, { id: 'next-user', role: 'user', text: '继续' }]
    const live = { running: true, liveId: 'next-reply', liveText: '新轮回复' }
    await show(detail(next, live))
    await expect.poll(() => page.locator('[data-message-id="next-reply"]').textContent()).toContain('新轮回复')
    expect(await page.locator('[data-message-id="reply-tail"]').getAttribute('data-owned-node')).toBe('tail')
    expect(await fold.getAttribute('aria-expanded')).toBe('true')
    expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selected)

    await show(detail([...prose(1, 1, 'earlier-'), ...next], { ...live, cursor: 2 }))
    await expect.poll(() => page.locator('[data-message-id]').first().getAttribute('data-message-id')).toBe('earlier-user-0')
    expect(await page.locator('[data-message-id="reply-tail"]').getAttribute('data-owned-node')).toBe('tail')
    expect(await fold.getAttribute('aria-expanded')).toBe('true')
    expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(selected)
  })

  it('invalidates shared history display and new props while actions read their latest callback', async () => {
    await open()
    const past = prose(2, 1)
    const value = detail([...past, { id: 'user-live', role: 'user', text: '继续' }], {
      running: true,
      liveId: 'reply-live',
      liveText: '新轮',
    })
    await page.evaluate(({ value, count }) => window.watchHistory(value, count), { value, count: past.length })
    const first = page.locator('[data-turn="user-0"]')
    await first.locator('.assistant-meta').waitFor()
    await page.evaluate(() => {
      window.transcriptActions = []
      window.showTranscriptOptions({ harnessName: '更新的执行端', onFork: id => window.transcriptActions.push(`old:${id}`) })
    })
    await expect.poll(() => first.locator('.assistant-meta').textContent()).toContain('更新的执行端')
    const fork = first.getByRole('button', { name: '从这里分叉', exact: true })
    await fork.waitFor()
    await page.evaluate(() =>
      window.showTranscriptOptions({ harnessName: '更新的执行端', onFork: id => window.transcriptActions.push(`new:${id}`) }),
    )
    await first.hover()
    await fork.click()
    expect(await page.evaluate(() => window.transcriptActions)).toEqual(['new:reply-0'])
    await page.evaluate(() => window.showTranscriptOptions({ harnessName: '更新的执行端', speaker: { name: '小雨', avatar: 'unknown' } }))
    await expect.poll(() => first.locator('.assistant-meta').textContent()).toBe('小雨')
    expect(await fork.count()).toBe(0)
    expect(await first.locator('.assistant-meta-model').count()).toBe(0)
    await page.evaluate(() => window.showTranscriptOptions({ harnessName: '更新的执行端' }))
    await expect.poll(() => first.locator('.assistant-meta').textContent()).toContain('fixture')
    await page.evaluate(() => window.takeHistoryReads())
    const before = await page.evaluate(() => window.renders.Transcript ?? 0)
    await page.evaluate(() => {
      const next = { harnessName: '更新的执行端', futureDisplay: { revision: 1 } }
      window.showTranscriptOptions(next)
    })
    await expect.poll(() => page.evaluate(() => window.renders.Transcript ?? 0)).toBeGreaterThan(before)
    expect(await page.evaluate(() => window.takeHistoryReads())).toBeGreaterThan(0)
    await page.evaluate(() =>
      window.showTranscriptOptions({
        harnessName: '更新的执行端',
        coarse: true,
        frozenAt: Date.now(),
        changes: { enabled: false, undo: 'read-only', offline: true },
      }),
    )
    await expect.poll(() => page.locator('.status-line').count()).toBe(0)
    expect(await page.evaluate(() => window.takeHistoryReads())).toBeGreaterThan(0)
    expect(await fork.count()).toBe(0)
  })

  it('updates historical approval and question rows without replacing the message list', async () => {
    await open()
    const messages: Message[] = [
      { id: 'old-user', role: 'user', text: '先前问题' },
      { id: 'tool:approval', role: 'tool', toolName: 'write_file', text: '', state: 'awaiting-approval' },
      { id: 'tool:question', role: 'tool', toolName: 'ask_user', text: '等待选择', state: 'awaiting-approval' },
      { id: 'next-user', role: 'user', text: '继续' },
    ]
    await show(detail(messages, { running: true, liveId: 'next-reply', liveText: '新轮' }))
    const row = page.locator('[data-message-id="tool:approval"]')
    await row.waitFor()
    await page.evaluate(() =>
      window.showTranscriptOptions({
        approvals: [
          {
            id: 'approval',
            sessionId: 'session-fixture',
            toolCallId: 'approval',
            toolName: 'write_file',
            arguments: '{}',
            requestedAt: '2026-10-31T00:00:00.000Z',
            reason: '需要确认',
            tool: { toolTitle: '更新的待批准工具' },
          },
        ],
      }),
    )
    await expect.poll(() => row.textContent()).toContain('更新的待批准工具')
    await page.evaluate(() => window.showTranscriptOptions({ approvals: [] }))
    await expect.poll(() => row.textContent()).not.toContain('更新的待批准工具')
    const question = page.locator('[data-message-id="tool:question"]')
    expect(await question.count()).toBe(1)
    await page.evaluate(() =>
      window.patchDetail({
        questions: [
          {
            id: 'question',
            toolCallId: 'question',
            prompt: '现在选择',
            state: 'pending',
            questions: [],
          },
        ],
      }),
    )
    await expect.poll(() => question.count()).toBe(0)
    await page.evaluate(() => window.patchDetail({ questions: [] }))
    await expect.poll(() => question.count()).toBe(1)
  })

  it('refreshes historical file records and withdraws their actions when access changes', async () => {
    await open()
    let files = 1
    let recordReads = 0
    await page.route('**/api/tasks/**/changes/turns', route => {
      recordReads++
      return route.fulfill({ json: { turns: [{ turnId: 'old-run', startedAt: '2026-10-31T00:00:00.000Z', state: 'settled', files }] } })
    })
    await page.route('**/api/tasks/**/changes?**', route =>
      route.fulfill({
        json: {
          scope: 'turn',
          turnId: 'old-run',
          files: Array.from({ length: files }, (_, index) => ({ root: 'root', path: `file-${index}.txt`, status: 'A', add: 1, del: 0 })),
          totals: { files, add: files, del: 0 },
          undo: { available: true },
        },
      }),
    )
    await page.evaluate(() => window.showTranscriptOptions({ changes: { enabled: true, undo: 'open', offline: false } }))
    const messages: Message[] = [
      { id: 'old-user', role: 'user', text: '先前问题', createdAt: '2026-10-31T00:00:00.000Z' },
      { id: 'old-answer', role: 'assistant', text: '已有结果' },
      { id: 'new-user', role: 'user', text: '新问题', createdAt: '2026-10-31T01:00:00.000Z' },
      { id: 'new-answer', role: 'assistant', text: '新结果' },
    ]
    await show(detail(messages))
    const card = page.locator('[data-turn="old-user"]').getByRole('region', { name: '这一轮改动的文件' })
    await expect.poll(() => card.textContent()).toContain('改动了 1 个文件')
    files = 2
    await page.evaluate(() => window.refreshTurnRecords())
    await expect.poll(() => recordReads).toBeGreaterThan(1)
    await expect.poll(() => card.textContent()).toContain('改动了 2 个文件')
    const undo = card.getByRole('button', { name: '撤销本轮', exact: true })
    expect(await undo.count()).toBe(1)
    await page.evaluate(() => window.showTranscriptOptions({ changes: { enabled: true, undo: 'read-only', offline: false } }))
    await expect.poll(() => undo.count()).toBe(0)
    // Read-only is explained at the composer; the historical card withdraws the action without inventing another reason.
    await page.evaluate(() => window.showTranscriptOptions({ changes: { enabled: false, undo: 'read-only', offline: true } }))
    await expect.poll(() => card.count()).toBe(0)
  })

  it('keeps a synthetic leading reply indexed for placed content and its final file record', async () => {
    await open()
    await page.route('**/api/tasks/**/changes/turns', route =>
      route.fulfill({
        json: {
          turns: [
            {
              turnId: 'lead-run',
              startedAt: '2026-10-31T00:00:00.000Z',
              state: 'settled',
              files: 1,
            },
          ],
        },
      }),
    )
    await page.route('**/api/tasks/**/changes?**', route =>
      route.fulfill({
        json: {
          scope: 'turn',
          turnId: 'lead-run',
          files: [{ root: 'root', path: 'result.txt', status: 'A', add: 1, del: 0 }],
          totals: { files: 1, add: 1, del: 0 },
          undo: { available: true },
        },
      }),
    )
    await page.evaluate(() =>
      window.showTranscriptOptions({
        changes: { enabled: true, undo: 'open', offline: false },
        placed: turns => {
          window.placedTurnKeys = turns.map(turn => turn.key)
          return new Map()
        },
      }),
    )
    const initial = detail([], { liveId: 'lead-reply', liveText: '未提交的末段' })
    initial.summary.runId = 'lead-run'
    await show(initial)
    const row = page.locator('[data-message-id="lead-reply"]')
    await row.waitFor()
    expect(await page.evaluate(() => window.placedTurnKeys)).toEqual(['lead:lead-reply'])
    await row.evaluate(element => element.setAttribute('data-owned-node', 'lead'))
    await expect.poll(() => page.getByRole('region', { name: '这一轮改动的文件' }).textContent()).toContain('改动了 1 个文件')
    await show({ ...initial, messages: [{ id: 'lead-reply', role: 'assistant', text: '未提交的末段', state: 'completed' }], liveText: '' })
    await expect.poll(() => row.getAttribute('data-owned-node')).toBe('lead')
    expect(await page.evaluate(() => window.placedTurnKeys)).toEqual(['lead:lead-reply'])
  })

  it('rechecks a committed historical live ID when text appears and is cleared', async () => {
    await open()
    const past = prose(2, 1)
    const value = detail([...past, { id: 'current-user', role: 'user', text: '继续' }], { running: true, liveId: 'reply-0' })
    await page.evaluate(({ value, count }) => window.watchHistory(value, count), { value, count: past.length })
    const row = page.locator('[data-message-id="reply-0"]')
    await row.waitFor()
    expect(await row.getAttribute('class')).not.toContain('is-live')
    await page.evaluate(() => window.patchDetail({ liveText: 'legacy live fragment' }))
    await expect.poll(() => row.getAttribute('class')).toContain('is-live')
    await page.evaluate(() => window.patchDetail({ liveText: '' }))
    await expect.poll(() => row.getAttribute('class')).not.toContain('is-live')
    expect(await row.textContent()).toContain('word0x0')
    expect(await page.locator('[data-message-id="reply-0"]').count()).toBe(1)
  })

  it('displays a sent terminal excerpt as literal diagnostics and copies the full original message', async () => {
    const fence = '`'.repeat(3)
    const label = '终端 1 · 最近报错'
    const notes = '（较早的输出未包含）'
    const diagnostic = 'TypeError: Cannot read properties of undefined'
    const stack = '    at render (src/views/ConversationPanel.tsx:83:17)'
    const literal = '<img src=x onerror=alert(1)>'
    const body = [diagnostic, stack, literal, '[引用回复 session-fixture/answer@0]', '> log output'].join('\n')
    const text = ['帮我看一下这个错误', label + notes, fence + 'text', body, fence, '只改出错的地方'].join('\n')
    await open()
    await show(detail([{ id: 'user-terminal', role: 'user', text }]))
    const row = page.locator('[data-message-id="user-terminal"]')
    const card = row.locator('figure')
    await card.waitFor()
    expect(await card.locator('figcaption').innerText()).toContain(label)
    expect(await card.locator('small').innerText()).toBe(notes)
    expect(await card.locator('pre').textContent()).toBe(body)
    expect(await card.locator('pre img, pre a, pre button, .user-reply-quote').count()).toBe(0)
    expect(await row.locator('.user-bubble-text').innerText()).not.toContain(fence)
    expect(await card.locator('.sent-terminal-stack').innerText()).toBe(stack)
    const copied = await recordClipboardWrites(page)
    await row.hover()
    await row.getByRole('button', { name: '复制', exact: true }).click()
    await expect.poll(copied).toEqual([text])
    const visible = [diagnostic, stack, '    at update (src/ui.ts:12:5)'].join('\n')
    await open()
    await show(detail([{ id: 'user-terminal', role: 'user', text: text.replace(body, visible) }]))
    const preview = page.locator('[data-message-id="user-terminal"] figure')
    await preview.waitFor()
    expect(await preview.locator('pre').textContent()).toBe(visible)
    await mkdir('test-results/sent-terminal', { recursive: true })
    for (const [width, colorScheme] of [
      [390, 'dark'],
      [820, 'light'],
      [1440, 'light'],
    ] as const) {
      await page.setViewportSize({ width, height: 820 })
      await page.emulateMedia({ colorScheme })
      expect(await preview.evaluate(el => el.getBoundingClientRect().right <= innerWidth)).toBe(true)
      expect(await preview.locator('pre').evaluate(el => getComputedStyle(el).overflowX)).toBe('auto')
      if (width === 390) expect(await preview.locator('pre').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.screenshot({ path: `test-results/sent-terminal/${width}-${colorScheme}.png`, animations: 'disabled' })
    }
  })

  it('clamps a long prompt and keeps its expand control in sync when the column resizes', async () => {
    await open(320, 720)
    const prompt = '在同一个输入框里继续编辑。'.repeat(14)
    await show(detail([{ id: 'bubble', role: 'user', text: prompt }]))
    const bubble = page.locator('.user-bubble')
    const text = bubble.locator('.user-bubble-text')
    const more = bubble.locator('.user-bubble-more')
    await text.waitFor()
    expect(await text.evaluate(el => el.clientHeight)).toBe(176)
    // Reproduce Electron's first zoom-out step. An occasional expanded frame moves every reply below it.
    const expandedFrames = await bubble.evaluate(async el => {
      document.documentElement.style.zoom = String(1 / 1.2)
      let expanded = 0
      for (let frame = 0; frame < 50; frame++) {
        await new Promise(requestAnimationFrame)
        if (!el.hasAttribute('data-clamped')) expanded++
      }
      document.documentElement.style.zoom = ''
      return expanded
    })
    expect(expandedFrames).toBe(0)
    await more.click()
    expect(await text.evaluate(el => el.clientHeight)).toBeGreaterThan(176)
    await more.click()
    await expect.poll(() => text.evaluate(el => el.clientHeight)).toBe(176)
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect.poll(() => more.count()).toBe(0)
    expect(await text.evaluate(el => getComputedStyle(el).overflow)).toBe('visible')
    expect(await text.innerText()).toBe(prompt)
    await page.setViewportSize({ width: 320, height: 720 })
    await more.waitFor()
    expect(await text.evaluate(el => el.clientHeight)).toBe(176)
  })

  it('wraps a highlighted URL in a sent message and preserves bold quotes and PR links in the reply', async () => {
    const url = 'https://review.example.org/regression/sets/00000000-1111-4222-8333-444444444444'
    const pull = 'https://github.com/latch-code/latch/pull/176'
    const prompt = `请用 ${url} 重新评估界面。`
    const quote = '“界面规整，但交互仍需调整”'
    const turn = detail([
      { id: 'user-url', role: 'user', text: prompt },
      {
        id: 'reply-quote',
        role: 'assistant',
        text: `这次评估呈现出明显的**${quote}**的特征。\n\n链接：**${pull}**（分支 \`latch/test\`）`,
      },
    ])
    await mkdir('test-results/message-links', { recursive: true })
    for (const [width, height] of [
      [390, 844],
      [768, 1024],
      [1440, 900],
    ] as const) {
      await open(width, height, { isMobile: width < 1000, hasTouch: width < 1000 })
      await show(turn)
      const bubble = page.locator('.user-bubble-text')
      const link = bubble.getByRole('link', { name: url, exact: true })
      const reply = page.locator('[data-message-id="reply-quote"] .message-content')
      expect(await link.getAttribute('href')).toBe(url)
      expect(await link.locator('.message-link-compact').innerText()).toBe('review.example.org/…/00000000-11…333-444444444444')
      expect(await link.locator('.prompt-chip-token').textContent()).toBe(url)
      if (width === 1440) {
        await link.focus()
        expect(await link.evaluate(element => element.matches(':focus-visible'))).toBe(true)
        expect(await bubble.evaluate(element => getComputedStyle(element).overflow)).toBe('visible')
        await link.blur()
      }
      expect(await reply.locator('strong').first().innerText()).toBe(quote)
      const pr = reply.getByRole('link')
      expect(await pr.getAttribute('href')).toBe(pull)
      expect(await reply.locator('strong').getByRole('link', { name: pull, exact: true }).count()).toBe(1)
      expect(await pr.locator('.message-link-icon').getAttribute('data-kind')).toBe('pull')
      expect(await pr.locator('.message-link-compact').innerText()).toBe('latch-code/latch#176')
      expect(await reply.innerText()).not.toContain('**')
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.evaluate(() => document.fonts.ready)
        expect(await link.evaluate(element => getComputedStyle(element).textDecorationLine)).toBe('underline')
        await noHorizontalOverflow(page, bubble)
        await noHorizontalOverflow(page, reply)
        if (width === 390) expect(await link.evaluate(element => element.getClientRects().length)).toBeGreaterThan(1)
        await page.screenshot({ path: `test-results/message-links/${width}-${colorScheme}.png`, animations: 'disabled' })
      }
      if (width === 1440) {
        const copied = await recordClipboardWrites(page)
        await pr.hover()
        await page.getByRole('button', { name: '复制链接', exact: true }).click()
        await expect.poll(copied).toEqual([pull])
      }
    }
  })

  const longPressLink = async (link: Locator, card: Locator) => {
    const box = (await link.boundingBox())!
    const client = await page.context().newCDPSession(page)
    try {
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }],
      })
      await card.waitFor()
      await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await client.detach()
    }
  }

  it.each([390, 1440])('keeps a bold PR link and its preview as punctuation streams in and the reply settles at %dpx', async width => {
    const touch = width === 390
    await open(width, 844, { isMobile: touch, hasTouch: touch })
    const external: string[] = []
    await page.context().route(/^https?:\/\/(?!127\.0\.0\.1:)/u, route => {
      external.push(route.request().url())
      return route.fulfill({ contentType: 'text/plain', body: 'PR fixture' })
    })
    const user: Message = { id: 'question', role: 'user', text: 'PR 准备好了吗？' }
    const pull = 'https://github.com/latch-code/latch/pull/176'
    const start = `链接：**${pull}**`
    const tail = '（分支 `latch/test`）'
    await show(detail([user], { running: true, liveText: start, liveId: 'pr' }))
    const reply = page.locator('[data-message-id="pr"] .message-content')
    const link = reply.getByRole('link')
    const card = page.locator('.message-link-preview')
    await settleTranscript(reply)
    expect(await reply.getAttribute('aria-busy')).toBe('true')
    if (touch) await longPressLink(link, card)
    else await link.focus()
    const checkLink = async () => {
      expect(await link.getAttribute('href')).toBe(pull)
      expect(await reply.locator('strong a').count()).toBe(1)
      if (!touch) expect(await link.evaluate(el => el.matches(':focus-visible'))).toBe(true)
      expect(await card.innerText()).toContain('latch-code/latch · PR #176')
    }
    await checkLink()
    await page.evaluate(text => window.appendLive(text), tail)
    await reply.getByText('latch/test', { exact: true }).waitFor()
    await checkLink()
    await show(detail([user, { id: 'pr', role: 'assistant', text: start + tail }], { cursor: 2 }))
    await expect.poll(() => reply.getAttribute('aria-busy')).toBeNull()
    await checkLink()
    expect(external).toEqual([])
    expect(page.context().pages()).toHaveLength(1)
    if (!touch) {
      await page.keyboard.press('Escape')
      const [popup] = await Promise.all([page.waitForEvent('popup'), link.click()])
      await popup.waitForLoadState('domcontentloaded')
      expect(popup.url()).toBe(pull)
      await popup.close()
    }
  })

  it('previews message links without a request, changing the text or following a long press', async () => {
    const pull = 'https://github.com/latch-code/latch/pull/80'
    const turn = detail([
      { id: 'question', role: 'user', text: '改动和相关资料在哪？' },
      {
        id: 'links',
        role: 'assistant',
        text: [
          '[更新说明](https://docs.example.org/releases?channel=sample#notes) · [选版源码](https://github.com/acme/project/blob/main/src/picker.ts) · [菜单源码](https://github.com/acme/project/blob/main/src/menu.ts)',
          `相关改动在 [latch-code/latch#80](${pull} "让 Linux CI 更稳定")，讨论见 [Issue #79](https://github.com/latch-code/latch/issues/79)。`,
        ].join('\n\n'),
      },
    ])
    await mkdir('test-results/message-links', { recursive: true })
    for (const width of [320, 390, 768, 1440]) {
      const touch = width < 1000
      await open(width, width === 768 ? 1024 : 844, { isMobile: touch, hasTouch: touch })
      const external: string[] = []
      await page.context().route(/^https?:\/\/(?!127\.0\.0\.1:)/u, route => {
        external.push(new URL(route.request().url()).host)
        return route.abort()
      })
      await show(turn)
      const body = page.locator('[data-message-id="links"] .message-content')
      const link = body.getByRole('link', { name: 'latch-code/latch#80', exact: true })
      const card = page.locator('.message-link-preview')
      await link.waitFor()
      const original = await body.textContent()
      expect(await link.getAttribute('href')).toBe(pull)
      expect(await link.getAttribute('title')).toBeNull()
      expect(await body.locator('.message-link-icon').count()).toBe(4)
      const issue = body.getByRole('link', { name: 'Issue #79' })
      expect(
        await issue.evaluate(el => {
          const text = document.createRange()
          text.selectNodeContents(el.lastChild!)
          const icon = el.querySelector('.message-link-icon')!.getBoundingClientRect()
          return Math.abs(icon.y + icon.height / 2 - text.getBoundingClientRect().y - text.getBoundingClientRect().height / 2)
        }),
      ).toBeLessThan(3)
      const before = await body.boundingBox()
      if (touch) await longPressLink(link, card)
      else await link.hover()
      await card.getByText('让 Linux CI 更稳定').waitFor()
      expect(await card.innerText()).toContain('latch-code/latch · PR #80')
      expect(await card.locator('.message-link-state').count()).toBe(0)
      expect(await body.textContent()).toBe(original)
      expect(await body.boundingBox()).toEqual(before)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await noHorizontalOverflow(page, card)
        expect(
          await page.locator('.ui-tooltip[data-variant="preview"]:popover-open').evaluate(element => {
            const rect = element.getBoundingClientRect()
            return rect.left >= 7 && rect.right <= innerWidth - 7 && rect.top >= 7 && rect.bottom <= innerHeight - 7
          }),
        ).toBe(true)
        await page.screenshot({ path: `test-results/message-links/preview-${width}-${colorScheme}.png`, animations: 'disabled' })
      }
      if (touch) await page.touchscreen.tap(8, 8)
      else await page.keyboard.press('Escape')
      await card.waitFor({ state: 'detached' })
      if (!touch) {
        await link.focus()
        await page.keyboard.press('Tab')
        await card.getByText('latch-code/latch · Issue #79').waitFor()
        await page.keyboard.press('Escape')
        expect(await issue.evaluate(el => el === document.activeElement)).toBe(true)
        await body.getByRole('link', { name: '更新说明' }).hover()
        await card.getByText('docs.example.org').waitFor()
        expect(await card.innerText()).toContain('/releases')
        expect(await card.innerText()).not.toMatch(/sample|notes/u)
      }
      expect(external).toEqual([])
      expect(page.context().pages()).toHaveLength(1)
    }
  })

  it('copies the current raw Markdown during streaming and retains the same reply and copy control when it settles', async () => {
    await open(390)
    const user: Message = { id: 'user-copy', role: 'user', text: '平安夜会放假吗？' }
    const date = '12 月 24 日（平安夜）'
    const start = `不少公司还会给 **${date}**`
    const rest = '放半天或全天假。'
    const reply = page.locator('[data-message-id="reply-copy"]')
    const first = reply.locator('.message-content p').first()
    const stream = (liveText: string, cursor: number) => show(detail([user], { running: true, liveText, liveId: 'reply-copy', cursor }))
    await stream(start, 1)
    expect(await first.locator('strong').innerText()).toBe(date)
    await stream(start + rest, 2)
    await expect.poll(() => first.textContent()).toBe(`不少公司还会给 ${date}${rest}`)
    expect(await first.locator('strong').innerText()).toBe(date)
    const text = `${start}${rest}\n\n说明：**未闭合重点`
    await stream(text, 3)
    await reply.getByText('未闭合重点', { exact: true }).waitFor()
    await reply.evaluate(element => element.setAttribute('data-owned-node', 'reply'))
    const copied = await recordClipboardWrites(page)
    const copy = page.locator('.turn-footer').getByRole('button', { name: '复制', exact: true })
    expect(await copy.count()).toBe(1)
    expect(await page.locator('.turn-footer .turn-facts').count()).toBe(0)
    expect(await page.locator('.turn-footer button:not(.ui-copy-button)').count()).toBe(0)
    await reply.click()
    const tip = page.locator('.turn-footer').getByRole('tooltip', { name: '复制', exact: true })
    const feedback = page.locator('.turn-footer .ui-copied')
    const button = (await copy.boundingBox())!
    await copy.hover()
    await tip.waitFor()
    expect((await tip.boundingBox())!.y).toBeGreaterThanOrEqual(button.y + button.height)
    await copy.press('Enter')
    await expect.poll(copied).toEqual([text])
    await feedback.waitFor()
    expect((await feedback.boundingBox())!.y).toBeGreaterThanOrEqual(button.y + button.height)
    expect(await tip.isVisible()).toBe(false)
    expect(await copy.boundingBox()).toEqual(button)
    await copy.evaluate(element => element.setAttribute('data-owned-node', 'copy'))
    const next = text + '继续到达'
    await stream(next, 4)
    await reply.getByText('未闭合重点继续到达', { exact: true }).waitFor()
    await copy.click()
    await expect.poll(copied).toEqual([text, next])
    expect(await copy.getAttribute('data-owned-node')).toBe('copy')
    await mkdir('test-results/stream-copy', { recursive: true })
    for (const width of [320, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await reply.hover()
        await copy.click({ trial: true })
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        await page.screenshot({ path: `test-results/stream-copy/live-${width}-${colorScheme}.png`, animations: 'disabled' })
      }
    }
    const settled: Message = { id: 'reply-copy', role: 'assistant', text: next }
    await show(detail([user, settled], { cursor: 5 }))
    await expect.poll(() => reply.locator('.message-content').getAttribute('aria-busy')).toBe(null)
    expect(await reply.getAttribute('data-owned-node')).toBe('reply')
    expect(await first.textContent()).toBe(`不少公司还会给 ${date}${rest}`)
    expect(await first.locator('strong').innerText()).toBe(date)
    expect(await reply.innerText()).toContain('**未闭合重点')
    expect(await copy.getAttribute('data-owned-node')).toBe('copy')
    await reply.click()
    await copy.click()
    await expect.poll(copied).toEqual([text, next, next])
    await feedback.waitFor()
    await show(detail([user, settled, { id: 'follow-up', role: 'user', text: '元旦呢？' }], { running: true, cursor: 6 }))
    await page.getByText('元旦呢？', { exact: true }).waitFor()
    await feedback.waitFor({ state: 'hidden', timeout: 3000 })
  })

  it('does not rerender completed Markdown blocks while only the live tail changes', async () => {
    await open()
    const user: Message = { id: 'user-blocks', role: 'user', text: '写一段说明' }
    const prefix = '```ts\nconst fixed = 1\n```\n\n'
    await show(detail([user], { running: true, liveText: prefix + '尾部', liveId: 'reply-blocks', cursor: 1 }))
    // Initial viewport activation renders the code block once, independently of live updates.
    await page.locator('[data-message-id="reply-blocks"] .syn-keyword', { hasText: 'const' }).waitFor()
    await page.evaluate(() => {
      for (const key of Object.keys(window.renders)) delete window.renders[key]
    })
    for (let frame = 2; frame <= 12; frame++) {
      await show(detail([user], { running: true, liveText: prefix + '尾部'.repeat(frame), liveId: 'reply-blocks', cursor: frame }))
      await expect.poll(() => page.locator('.message-content p').last().textContent()).toBe('尾部'.repeat(frame))
    }
    const renders = await page.evaluate(() => window.renders)
    expect(renders.MessageContent).toBeGreaterThanOrEqual(11)
    expect(renders.ClosedCode ?? 0).toBe(0)
    expect(renders.CodeBlock ?? 0).toBe(0)
  })

  it('shows the tail of an open fence, its finished lines coloured, its unfinished line plain, without moving when it closes', async () => {
    await open()
    const liveId = 'reply-live'
    const user: Message = { id: 'user-live', role: 'user', text: '写代码' }
    const lines = Array.from({ length: 40 }, (_, index) => `const line${index} = ${index}`)
    await show(detail([user], { running: true, liveText: `\`\`\`ts\n${lines.slice(0, 3).join('\n')}`, liveId, cursor: 1 }))
    const code = page.locator(`[data-message-id="${liveId}"] .message-code`)
    // Short: everything is there; the last line may still change, so it stays plain.
    await code.locator('.syn-keyword', { hasText: 'const' }).nth(1).waitFor()
    expect(await code.locator('.syn-keyword', { hasText: 'const' }).count()).toBe(2)
    const box = code.locator('.message-code-tail-note')
    expect(await box.count()).toBe(0)
    await show(detail([user], { running: true, liveText: `\`\`\`ts\n${lines.slice(0, 18).join('\n')}`, liveId, cursor: 2 }))
    await show(detail([user], { running: true, liveText: `\`\`\`ts\n${lines.join('\n')}`, liveId, cursor: 3 }))
    await expect.poll(() => box.textContent()).toBe('前 23 行已收起')
    await code.locator('.syn-keyword', { hasText: 'const' }).nth(15).waitFor()
    const shown = (await code.locator('pre code').textContent())!
    expect(shown.startsWith('const line23 = 23\n')).toBe(true)
    expect(shown.trimEnd().endsWith('const line39 = 39')).toBe(true)
    expect(await code.getByRole('button', { name: '展开全部 40 行', exact: true }).count()).toBe(1)
    // The last line is visible, with no scroll position written.
    const visible = await code.locator('pre').evaluate(pre => ({ top: pre.scrollTop, overflow: pre.scrollHeight - pre.clientHeight }))
    expect(visible.top).toBe(0)
    expect(visible.overflow).toBeLessThanOrEqual(0)
    const height = await code.evaluate(element => element.getBoundingClientRect().height)
    await show(detail([user], { running: true, liveText: `\`\`\`ts\n${lines.join('\n')}\n\`\`\`\n`, liveId, cursor: 4 }))
    await expect.poll(() => box.count()).toBe(0)
    expect(await code.evaluate(element => element.getBoundingClientRect().height)).toBe(height)
    expect((await code.locator('pre code').textContent())!.startsWith('const line0 = 0\n')).toBe(true)
    await code.locator('.syn-keyword', { hasText: 'const' }).first().waitFor()
    // Colours reach the first lines shown, not all forty.
    expect(await code.locator('.syn-keyword', { hasText: 'const' }).count()).toBeLessThanOrEqual(19)
    // Keep the bottom inset outside the clipping edge. Padding inside a scroller reveals half of line 19.
    const visibleLines = await code.locator('pre').evaluate(pre => {
      const style = getComputedStyle(pre)
      return (pre.clientHeight - parseFloat(style.paddingTop)) / parseFloat(style.lineHeight)
    })
    expect(visibleLines).toBeCloseTo(18, 1)
  })

  it('keeps a finished line’s DOM nodes as more arrive and when the block closes, and the reply’s ID throughout', async () => {
    await open()
    const liveId = 'reply-live'
    const user: Message = { id: 'user-live', role: 'user', text: '写代码' }
    const text = (count: number, close = '') =>
      `\`\`\`ts\n${Array.from({ length: count }, (_, index) => `const line${index} = ${index}`).join('\n')}${close}`
    await show(detail([user], { running: true, liveText: text(4), liveId, cursor: 1 }))
    const code = page.locator(`[data-message-id="${liveId}"] pre code`)
    await code.locator('.syn-keyword').nth(2).waitFor()
    const first = await code.locator('.syn-keyword').first().elementHandle()
    const row = await page.locator(`[data-message-id="${liveId}"]`).elementHandle()
    await show(detail([user], { running: true, liveText: text(8), liveId, cursor: 2 }))
    await code.locator('.syn-keyword').nth(6).waitFor()
    expect(await first!.evaluate(element => element.isConnected)).toBe(true)
    await show(detail([user, { id: liveId, role: 'assistant', text: text(8, '\n```\n') }], { cursor: 3 }))
    await code.locator('.syn-keyword').nth(7).waitFor()
    await page.waitForTimeout(50)
    expect(await first!.evaluate(element => element.isConnected)).toBe(true)
    expect(await row!.evaluate(element => element.isConnected)).toBe(true)
  })

  it('reads a block spanning grammar state across lines, as the whole block would', async () => {
    await open()
    const liveId = 'reply-live'
    const user: Message = { id: 'user-live', role: 'user', text: '写代码' }
    await show(
      detail([user], { running: true, liveText: '```ts\n/* opened\nstill a comment\n*/ const after = 1\nconst tail', liveId, cursor: 1 }),
    )
    const code = page.locator(`[data-message-id="${liveId}"] pre code`)
    await code.locator('.syn-keyword', { hasText: 'const' }).first().waitFor()
    expect(await code.locator('.syn-comment').allTextContents()).toEqual(
      expect.arrayContaining([expect.stringContaining('still a comment')]),
    )
    expect(await code.locator('.syn-keyword', { hasText: 'still' }).count()).toBe(0)
  })

  it('colours past a Python docstring and through a shell pipe', async () => {
    await open()
    const python = '```python\ndef f(x):\n    """doc"""\n    return x + 1\n```'
    const shell = '```bash\necho "x" | grep y\n```'
    await show(
      detail([
        { id: 'u', role: 'user', text: '代码' },
        { id: 'a', role: 'assistant', text: `${python}\n\n${shell}` },
      ]),
    )
    const blocks = page.locator('.message-code')
    await blocks.nth(0).locator('.syn-keyword', { hasText: 'return' }).waitFor()
    expect(await blocks.nth(0).locator('.syn-comment').allTextContents()).toEqual(['"""doc"""'])
    await blocks.nth(1).locator('.syn-string', { hasText: '"x"' }).waitFor()
    await blocks.nth(1).locator('.syn-keyword', { hasText: '|' }).waitFor()
  })

  it('colours a CRLF fence, the shell and console labels, and both sides of a diff', async () => {
    await open()
    await show(
      detail([
        { id: 'u', role: 'user', text: '代码' },
        {
          id: 'a',
          role: 'assistant',
          text: [
            '```ts\r\nconst a = 1\r\nconst b = 2\r\n```',
            '```shell\necho "x"\n```',
            '```console\necho "y"\n```',
            '```diff\n+added\n-removed\n```',
          ].join('\n\n'),
        },
      ]),
    )
    const blocks = page.locator('.message-code')
    await blocks.nth(0).locator('.syn-keyword', { hasText: 'const' }).first().waitFor()
    expect(await blocks.nth(0).locator('code').textContent()).toContain('const a = 1\nconst b = 2')
    await blocks.nth(1).locator('.syn-string', { hasText: '"x"' }).waitFor()
    await blocks.nth(2).locator('.syn-string', { hasText: '"y"' }).waitFor()
    await blocks.nth(3).locator('.syn-string', { hasText: 'added' }).waitFor()
    await blocks.nth(3).locator('.syn-constant', { hasText: 'removed' }).waitFor()
  })

  it.each([
    [320, 700],
    [768, 1024],
    [1440, 900],
  ])('lets a long code line be read to its end at %dpx, and the page stays in place', async (width, height) => {
    await open(width, height)
    const long = `const ${'veryLongIdentifier'.repeat(20)}_END = 1`
    await show(
      detail([
        { id: 'u', role: 'user', text: '长行' },
        { id: 'a', role: 'assistant', text: `\`\`\`ts\n${long}\n\`\`\`\n\n行内 \`${long}\`` },
      ]),
    )
    const pre = page.locator('.message-code pre')
    await pre.locator('.syn-keyword').first().waitFor()
    const copy = page.locator('.message-code-copy')
    await copy.focus()
    await pre.hover()
    await page.mouse.wheel(await pre.evaluate(element => element.scrollWidth), 0)
    await expect.poll(() => pre.evaluate(element => element.scrollLeft + element.clientWidth >= element.scrollWidth - 1)).toBe(true)
    const measured = await pre.evaluate(element => {
      const style = getComputedStyle(element)
      const before = {
        client: element.clientWidth,
        scroll: element.scrollWidth,
        overflow: style.overflowX,
        hint: style.backgroundAttachment,
        tabIndex: element.tabIndex,
      }
      const range = document.createRange()
      range.selectNodeContents(element.querySelector('code')!)
      const text = range.getBoundingClientRect(),
        box = element.getBoundingClientRect()
      return {
        ...before,
        left: element.scrollLeft,
        endInView: text.right <= box.right + 1 && text.right > box.left,
      }
    })
    expect(measured.overflow).toBe('auto')
    expect(measured.hint).toContain('local')
    expect(measured.scroll).toBeGreaterThan(measured.client)
    expect(measured.left).toBeGreaterThan(0)
    expect(measured.endInView).toBe(true)
    expect(measured.tabIndex).toBe(-1)
    expect(await pre.getAttribute('tabindex')).toBeNull()
    expect(await copy.evaluate(element => document.activeElement === element)).toBe(true)
    const page_ = await page.evaluate(() => {
      const transcript = document.querySelector('.transcript')!
      return { doc: document.documentElement.scrollWidth - window.innerWidth, transcript: transcript.scrollWidth - transcript.clientWidth }
    })
    expect(page_.doc).toBeLessThanOrEqual(0)
    expect(page_.transcript).toBeLessThanOrEqual(0)
  })

  it('finds text across coloured tokens and in blocks not coloured yet, and keeps the match when a block colours', async () => {
    await open()
    await show(detail(history(120)))
    await page.locator('.message-code').last().locator('.syn-keyword').first().waitFor()
    await page.evaluate(() => window.openFind())
    await page.getByRole('searchbox').fill('value3(input')
    // Spans three tokens once coloured, in a block far above the view.
    await expect.poll(() => page.getByRole('search').getByRole('status').textContent()).toBe('1/1')
    await page.locator('[data-message-id="reply-1"] .message-code .syn-keyword').first().waitFor()
    await expect
      .poll(() =>
        page.evaluate(() => {
          const current = CSS.highlights.get('latch-find-current')
          const range = current ? ([...current.values()][0] as Range | undefined) : undefined
          return range && !range.collapsed ? range.toString() : ''
        }),
      )
      .toBe('value3(input')
    const inView = await page.evaluate(() => {
      const code = document.querySelector('[data-message-id="reply-1"]')!.getBoundingClientRect(),
        view = document.querySelector('.transcript')!.getBoundingClientRect()
      return code.bottom > view.top && code.top < view.bottom
    })
    expect(inView).toBe(true)
  })

  it.each(['preview', 'expanded'])('scrolls the conversation past either edge of a tool output (%s)', async mode => {
    await open()
    const output = Array.from({ length: 80 }, (_, line) => `match ${line}`).join('\n')
    await show(
      detail([
        ...prose(1, 20),
        { id: 'search', role: 'user', text: '搜索文件' },
        { id: 'result', role: 'tool', state: 'completed', toolName: 'rg', text: output, tool: { kind: 'search', output } },
        ...prose(1, 20, 'later-'),
      ]),
    )
    await page.evaluate(() => window.revealMessage('search'))
    await page.locator('[data-turn="search"] .steps-row > .process-row').click()
    const row = page.locator('[data-message-id="result"]')
    await row.locator('.tool-card-header').click()
    if (mode === 'expanded') await row.getByRole('button', { name: /展开全部/u }).click()
    const box = row.locator('.tool-output-scroll')
    const chatTop = () => page.locator('.transcript').evaluate(element => element.scrollTop)
    await box.hover()
    const before = await chatTop()
    await page.mouse.wheel(0, -60)
    await expect.poll(chatTop).toBeLessThan(before)

    await box.hover()
    const reading = await chatTop()
    const extent = await box.evaluate(element => element.scrollHeight - element.clientHeight)
    expect(extent).toBeGreaterThan(60)
    await page.mouse.wheel(0, extent)
    await expect.poll(() => box.evaluate(element => element.scrollTop)).toBeCloseTo(extent, 0)
    expect(await chatTop()).toBe(reading)
    await page.mouse.wheel(0, 60)
    await expect.poll(chatTop).toBeGreaterThan(reading)
  })

  it('reveals a match past both edges of a folded code block and restores the preview after search', async () => {
    await open(390, 844)
    const lines = Array.from({ length: 42 }, (_, n) => (n === 33 ? 'x'.repeat(114) + ' hidden-token' : 'line ' + n))
    await show(
      detail([
        { id: 'u', role: 'user', text: '代码' },
        { id: 'a', role: 'assistant', text: '```text\n' + lines.join('\n') + '\n```' },
      ]),
    )
    const pre = page.locator('.message-code.is-collapsed pre')
    await pre.waitFor()
    const height = await pre.evaluate(el => el.getBoundingClientRect().height)
    await page.evaluate(() => window.openFind())
    const search = page.getByRole('searchbox')
    await search.fill('hidden-token')
    await expect.poll(() => page.getByRole('search').getByRole('status').textContent()).toBe('1/1')
    await expect
      .poll(() =>
        pre.evaluate(node => {
          const hit = CSS.highlights.get('latch-find-current')?.values().next().value
          if (!(hit instanceof Range)) return false
          const rect = hit.getBoundingClientRect()
          const surface = node.getBoundingClientRect()
          const x = surface.left + node.clientLeft,
            y = surface.top + node.clientTop
          return rect.left >= x && rect.right <= x + node.clientWidth && rect.top >= y && rect.bottom <= y + node.clientHeight
        }),
      )
      .toBe(true)
    expect(await pre.evaluate(el => el.getBoundingClientRect().height)).toBe(height)
    expect(await search.evaluate(el => el === document.activeElement)).toBe(true)
    await search.press('Escape')
    await expect.poll(() => pre.evaluate(el => [el.scrollLeft, el.scrollTop])).toEqual([0, 0])
    await page.evaluate(() => window.openFind())
    await search.fill('hidden-token')
    await expect.poll(() => pre.evaluate(el => el.scrollLeft)).toBeGreaterThan(100)
    await pre.evaluate(el => {
      el.scrollLeft = 50
    })
    await search.press('Escape')
    await expect.poll(() => pre.evaluate(el => [el.scrollLeft, el.scrollTop])).toEqual([50, 0])
    await page.getByRole('button', { name: /展开全部/u }).click()
    await expect.poll(() => page.locator('.message-code pre').evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(height)
    expect(await page.locator('.message-code code').textContent()).toContain('hidden-token')
  })

  it('finds the lines a plain open block brings back when expanded', async () => {
    await open()
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\n')
    await show(
      detail([{ id: 'u', role: 'user', text: '继续' }], {
        running: true,
        liveId: 'a',
        liveText: `\`\`\`text\nhiddenword\n${lines}\nmore`,
      }),
    )
    await page.getByRole('button', { name: /展开全部/u }).waitFor()
    await page.evaluate(() => window.openFind())
    const status = page.getByRole('search').getByRole('status')
    await page.getByRole('searchbox').fill('hiddenword')
    await expect.poll(() => status.textContent()).toBe('0/0')
    await page.getByRole('button', { name: /展开全部/u }).click()
    await expect.poll(() => status.textContent()).toBe('1/1')
  })

  it('follows each observed growth of the live reply before paint', async () => {
    await open(390, 844)
    await show(
      detail([...prose(30, 5), { id: 'user-live', role: 'user', text: '继续' }], {
        running: true,
        liveText: '正在回复',
        liveId: 'reply-live',
      }),
    )
    const transcript = page.locator('.transcript')
    await expect
      .poll(() => transcript.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop))
      .toBeLessThanOrEqual(2)
    const paintGaps = await transcript.evaluate(
      element =>
        new Promise<number[]>(done => {
          const content = element.querySelector('.transcript-content')!
          let extent = element.scrollHeight
          const gaps: number[] = []
          const grow = () => window.appendLive(`\n\n第 ${gaps.length + 1} 段回复增加两行。先看已有证据，再把差异说清楚。`)
          const finished = () => {
            clearTimeout(timeout)
            observer.disconnect()
            done(gaps)
          }
          // The hook already observes this box. Sample each actual resize in the same notification, before the next paint.
          const observer = new ResizeObserver(() => {
            const next = element.scrollHeight
            if (next === extent) return
            extent = next
            gaps.push(next - element.clientHeight - element.scrollTop)
            if (gaps.length >= 6) finished()
            else requestAnimationFrame(grow)
          })
          const timeout = setTimeout(finished, 5000)
          observer.observe(content, { box: 'border-box' })
          requestAnimationFrame(grow)
        }),
    )
    expect(paintGaps).toHaveLength(6)
    expect(Math.max(...paintGaps.map(Math.abs))).toBeLessThanOrEqual(2)
  })

  it('keeps following the conversation while scrolling within live tool output', async () => {
    await open()
    const output = 'still running\n'.repeat(80)
    await show(
      detail(
        [
          ...prose(8, 5),
          { id: 'user-live', role: 'user', text: '运行命令' },
          {
            id: 'tool-live',
            role: 'tool',
            state: 'running',
            text: '',
            toolName: 'execute',
            tool: { kind: 'execute', input: '{"command":"run"}', output },
          },
        ],
        { running: true },
      ),
    )
    await page.locator('.steps-row > .process-row').click()
    await page.locator('[data-message-id="tool-live"] .tool-card-header').click()
    const box = page.locator('.tool-output-scroll.is-live')
    const latest = page.getByRole('button', { name: /回到最新/u })
    // Opening the work section pauses following; rejoin the stream before scrolling its command output.
    if (await latest.isVisible()) await latest.click()
    await box.hover()
    await page.mouse.wheel(0, -100)
    await expect.poll(() => box.evaluate(element => element.scrollTop)).toBeLessThan(0)
    expect(await latest.isVisible()).toBe(false)

    await box.evaluate(element => {
      element.scrollTop = -element.scrollHeight
    })
    await page.mouse.wheel(0, -100)
    await latest.waitFor()
  })

  it('holds the reader’s place above a stream, and jumps back to the latest', async () => {
    await open()
    const past = history(30)
    const liveId = 'reply-live'
    await show(detail(past, { running: true, cursor: 0 }))
    await page.locator('.message-code').last().waitFor()
    const transcript = page.locator('.transcript')
    await transcript.hover()
    await page.mouse.wheel(0, -2000)
    await page.getByRole('button', { name: /回到最新/u }).waitFor()
    const anchor = page.locator('[data-message-id="reply-27"]')
    const before = await anchor.evaluate(element => element.getBoundingClientRect().top)
    await page.waitForTimeout(300)
    for (let frame = 1; frame <= 20; frame++) {
      const liveText = `\`\`\`ts\n${Array.from({ length: frame * 3 }, (_, index) => `const line${index} = ${index}`).join('\n')}\nconst x`
      await show(detail([...past, { id: 'user-live', role: 'user', text: '继续' }], { running: true, liveText, liveId, cursor: frame }))
    }
    const after = await anchor.evaluate(element => element.getBoundingClientRect().top)
    expect(Math.abs(after - before)).toBeLessThan(400)
    const settled = await anchor.evaluate(element => element.getBoundingClientRect().top)
    await show(detail([...past, { id: 'user-live', role: 'user', text: '继续' }], { running: true, liveText: '`x`', liveId, cursor: 21 }))
    expect(Math.abs((await anchor.evaluate(element => element.getBoundingClientRect().top)) - settled)).toBeLessThanOrEqual(1)
    await page.getByRole('button', { name: /回到最新/u }).click()
    await expect
      .poll(() => transcript.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop))
      .toBeLessThanOrEqual(2)
  })

  const turnOffset = (id: string) =>
    page.locator(`[data-message-id="${id}"]`).evaluate(element => {
      const view = document.querySelector('.transcript')!.getBoundingClientRect()
      return element.getBoundingClientRect().top - view.top
    })
  const markerInView = (marker: Locator) =>
    marker.evaluate(element => {
      const row = element.getBoundingClientRect()
      const track = element.parentElement!.getBoundingClientRect()
      return row.top >= track.top - 1 && row.bottom <= track.bottom + 1
    })

  it('remeasures the rail for a different marker order, and not for a reply settling in the same turn', async () => {
    await open()
    const messages = [...prose(299, 1), { id: 'user-live', role: 'user', text: '继续检查' }] satisfies Message[]
    const liveId = 'reply-live'
    const liveText = '当前回复的文本'
    await show(detail(messages, { running: true, liveText, liveId }))
    const reply = page.locator(`[data-message-id="${liveId}"] .message-content`)
    await expect.poll(() => reply.getAttribute('aria-busy')).toBe('true')
    const track = page.locator('.conversation-rail-track')
    const current = track.locator('[aria-current="true"]')
    await expect.poll(() => markerInView(current)).toBe(true)
    expect(await current.getAttribute('value')).toBe('user-live')
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    const measures = await track.evaluateHandle(element => {
      const reads = { count: 0 }
      const original = element.getBoundingClientRect.bind(element)
      element.getBoundingClientRect = () => {
        reads.count++
        return original()
      }
      return reads
    })

    const settled: Message[] = [...messages, { id: liveId, role: 'assistant', text: liveText }]
    await show(detail(settled, { cursor: 2 }))
    await expect.poll(() => reply.getAttribute('aria-busy')).toBeNull()
    expect((await measures.jsonValue()).count).toBe(0)
    expect(await current.getAttribute('value')).toBe('user-live')
    expect(await markerInView(current)).toBe(true)

    // The target index and the number of marks stay the same when earlier turns are reordered.
    await track.evaluate(element => {
      element.scrollTop = 0
    })
    await show(detail([...settled.slice(2, 4), ...settled.slice(0, 2), ...settled.slice(4)], { cursor: 3 }))
    await expect.poll(() => track.getByRole('button').first().getAttribute('value')).toBe('user-1')
    // The rail measures its marks after the next layout.
    await expect.poll(async () => (await measures.jsonValue()).count).toBeGreaterThan(1)
    expect(await current.getAttribute('value')).toBe('user-live')
    await expect.poll(() => markerInView(current)).toBe(true)
    await measures.dispose()
  })

  it('scrolls to the oldest turn without taking focus, previews independently, and restores each session’s marker', async () => {
    await open()
    const rail = page.getByRole('navigation', { name: '会话定位' })
    await show(detail(prose(5, 2)))
    await page.locator('[data-message-id="user-4"]').waitFor()
    expect(await rail.count()).toBe(0)

    const messages = prose(300, 8)
    messages[0]!.text = '核对改动的来龙去脉。\n再看每一步的结果。\n<示例内容>\u202E不可见方向符。\n最后记录验证。'
    const value = detail(messages, { running: true, liveText: '正在处理', liveId: 'reply-live' })
    await show(value)
    const markers = rail.getByRole('button')
    const current = rail.locator('[aria-current="true"]')
    const oldest = markers.first()
    const newest = markers.last()
    const preview = page.locator('.conversation-rail-preview')
    await expect.poll(() => markers.count()).toBe(300)
    await expect.poll(() => markerInView(newest)).toBe(true)
    expect(await newest.getAttribute('aria-current')).toBe('true')
    expect(await rail.locator('button[tabindex="-1"]').count()).toBe(300)

    const track = rail.locator('.conversation-rail-track')
    const transcript = page.locator('.transcript')
    const reading = () =>
      transcript.evaluate(element => ({
        top: element.scrollTop,
        height: element.scrollHeight,
        anchor: element.querySelector('[data-message-id="reply-live"]')!.getBoundingClientRect().top - element.getBoundingClientRect().top,
      }))
    const trackTop = () => track.evaluate(element => element.scrollTop)
    await settleTranscript(transcript)
    const initial = await reading()
    await newest.hover()
    await page.mouse.wheel(0, -800)
    await expect.poll(() => markerInView(newest)).toBe(false)
    expect(await reading()).toEqual(initial)
    const browsingTop = await trackTop()
    await page.evaluate(() => window.appendLive('，仍在处理'))
    await expect.poll(() => page.locator('[data-message-id="reply-live"]').textContent()).toContain('仍在处理')
    expect(await trackTop()).toBe(browsingTop)
    await transcript.hover()
    await expect.poll(() => markerInView(newest)).toBe(true)

    await page.keyboard.press('Tab')
    expect(await rail.locator('button:focus').count()).toBe(0)
    const focused = await page.evaluateHandle(() => document.activeElement)
    await newest.hover()
    await page.mouse.wheel(0, -(await track.evaluate(element => element.scrollHeight)))
    await expect.poll(() => markerInView(oldest)).toBe(true)
    await oldest.hover()
    await expect.poll(() => preview.textContent()).toContain('核对改动的来龙去脉。\n再看每一步的结果。\n<示例内容>\\u{202E}')
    expect(await current.getAttribute('value')).toBe('user-299')
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'detached' })
    await markers.nth(1).hover()
    await expect.poll(() => preview.textContent()).toContain('问题 1')
    expect(await focused.evaluate(element => element === document.activeElement)).toBe(true)
    await focused.dispose()
    await oldest.click()
    await expect.poll(() => turnOffset('user-0')).toBeGreaterThanOrEqual(0)
    const oldestOffset = await turnOffset('user-0')
    expect(oldestOffset).toBeLessThanOrEqual(24)
    expect(await current.getAttribute('value')).toBe('user-0')
    await preview.waitFor({ state: 'detached' })

    await markers.nth(2).hover()
    await expect.poll(() => preview.textContent()).toContain('问题 2')
    await preview.hover()
    expect(await preview.textContent()).toContain('问题 2')
    await page.evaluate(() => window.appendLive('，新的流式片段'))
    await expect.poll(() => page.locator('[data-message-id="reply-live"]').textContent()).toContain('新的流式片段')
    expect(await turnOffset('user-0')).toBeCloseTo(oldestOffset, 0)
    expect(await current.getAttribute('value')).toBe('user-0')
    expect(await preview.textContent()).toContain('问题 2')

    await show(detail(prose(7, 2, 'other-'), { id: 'other' }))
    await expect.poll(() => current.getAttribute('value')).toBe('other-user-6')
    expect(await preview.count()).toBe(0)
    await show(value)
    await expect.poll(() => current.getAttribute('value')).toBe('user-0')
    await expect.poll(() => markerInView(oldest)).toBe(true)

    await transcript.hover()
    await page.mouse.wheel(0, 1_200)
    await expect.poll(() => current.getAttribute('value')).not.toBe('user-0')
    await expect.poll(() => markerInView(current)).toBe(true)
    await page.getByRole('button', { name: /回到最新/u }).click()
    await expect.poll(() => current.getAttribute('value')).toBe('user-299')
    await expect.poll(() => markerInView(newest)).toBe(true)
  })

  it('leaves the current mark empty while reading an imported note before the first marked turn', async () => {
    await open()
    const messages: Message[] = [
      { id: 'import-note', role: 'system', text: '导入时仅保留最近的会话记录。' },
      { id: 'import-tool', role: 'tool', text: '', toolName: 'read_file', state: 'completed' },
      ...prose(8, 4),
    ]
    const liveId = 'import-live'
    const liveText = '仍在检查刚导入的工作记录。\n\n'.repeat(45)
    await show(detail(messages, { running: true, liveId, liveText }))
    const rail = page.getByRole('navigation', { name: '会话定位' })
    const current = rail.locator('[aria-current="true"]')
    await expect.poll(() => current.getAttribute('value')).toBe('user-7')
    await page.evaluate(() => window.revealMessage('import-note'))
    await expect.poll(() => current.count()).toBe(0)
    expect(await rail.getByRole('button').count()).toBe(8)
    const first = rail.getByRole('button').first()
    expect(await first.getAttribute('value')).toBe('user-0')
    expect(await rail.locator('button[tabindex="-1"]').count()).toBe(8)
    await first.click()
    await expect.poll(() => current.getAttribute('value')).toBe('user-0')
    await page.evaluate(id => window.revealMessage(id), liveId)
    await expect.poll(() => turnOffset(liveId)).toBeCloseTo(24, 0)
    expect(await current.getAttribute('value')).toBe('user-7')
  })

  it.each(['dialog', 'popover', 'inert'] as const)('leaves Escape to the active UI when the hovered rail is under %s', async kind => {
    await open()
    await show(detail(prose(8, 4)))
    const marker = page.locator('.conversation-rail [aria-current="true"]')
    await marker.hover()
    const preview = page.locator('.conversation-rail-preview')
    await preview.waitFor()
    await page.evaluate(layer => {
      const control = document.createElement(layer === 'dialog' ? 'dialog' : 'button')
      control.id = 'escape-target'
      document.body.append(control)
      if (layer === 'dialog') (control as HTMLDialogElement).showModal()
      else if (layer === 'popover') {
        control.popover = 'auto'
        control.showPopover()
        control.focus()
      } else {
        document.querySelector<HTMLElement>('.conversation-rail')!.inert = true
        control.focus()
        control.addEventListener('keydown', event => {
          if (event instanceof KeyboardEvent && event.key === 'Escape') control.remove()
        })
      }
    }, kind)
    // The browser clears hover when a layer changes hit testing, on its own time: a real move makes it say so now, so
    // the hover put back below is not taken away after it. The rail is then hovered under the layer, as in the race.
    const spot = (await marker.boundingBox())!
    await page.mouse.move(spot.x + spot.width / 2 + 1, spot.y + spot.height / 2)
    await marker.dispatchEvent('pointerover', { pointerType: 'mouse' })
    await preview.waitFor()
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'detached' })
    await expect.poll(() => page.locator(kind === 'inert' ? '#escape-target' : '#escape-target:is([open], :popover-open)').count()).toBe(0)
  })

  it('keeps the preview dismissed when Escape closes a dialog under a stationary pointer', async () => {
    await open()
    await show(detail(prose(8, 4)))
    const marker = page.locator('.conversation-rail [aria-current="true"]')
    await marker.hover()
    const preview = page.locator('.conversation-rail-preview')
    const previousPreview = await preview.evaluateHandle(element => element)
    await page.evaluate(() => {
      const dialog = document.createElement('dialog')
      dialog.id = 'rail-dialog'
      document.body.append(dialog)
      dialog.showModal()
    })
    await page.keyboard.press('Escape')
    await page.locator('#rail-dialog').waitFor({ state: 'hidden' })
    const target = (await marker.boundingBox())!
    const x = target.x + target.width / 2
    const y = target.y + target.height / 2
    await marker.dispatchEvent('pointerover', { pointerType: 'mouse', clientX: x, clientY: y })
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    expect(await previousPreview.evaluate(element => element.isConnected)).toBe(false)
    expect(await preview.count()).toBe(0)
    await page.mouse.move(x + 2, y)
    await preview.waitFor()
  })

  it('dismisses a hovered preview before downstream Escape handlers and leaves IME in control', async () => {
    await open(390, 710)
    const value = detail(prose(100, 4))
    await show(value)
    await page.evaluate(() => window.openFind())
    const searchbox = page.getByRole('searchbox')
    await searchbox.waitFor()
    const marker = page.getByRole('navigation', { name: '会话定位' }).locator('[aria-current]')
    await expect.poll(() => markerInView(marker)).toBe(true)
    await marker.hover()
    const preview = page.locator('.conversation-rail-preview')
    await preview.waitFor()
    expect(await searchbox.evaluate(element => element === document.activeElement)).toBe(true)
    const previewBox = (await preview.boundingBox())!
    const findBox = (await page.getByRole('search').boundingBox())!
    expect(previewBox.y).toBeGreaterThanOrEqual(findBox.y + findBox.height)
    expect(previewBox.x + previewBox.width).toBeLessThanOrEqual(390)
    await searchbox.evaluate(element => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    })
    expect(await preview.count()).toBe(1)
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'detached' })
    expect(await searchbox.count()).toBe(1)
    expect(await searchbox.evaluate(element => element === document.activeElement)).toBe(true)
    await page.keyboard.press('Escape')
    await searchbox.waitFor({ state: 'detached' })
  })

  it('leaves the touch rail where the reader swiped when a new turn arrives', async () => {
    await open(390, 844, { isMobile: true, hasTouch: true })
    const messages = prose(100, 4)
    await show(detail(messages))
    const rail = page.getByRole('navigation', { name: '会话定位' })
    const current = rail.locator('[aria-current="true"]')
    await expect.poll(() => markerInView(current)).toBe(true)
    const track = rail.locator('.conversation-rail-track')
    const top = () => track.evaluate(element => element.scrollTop)
    const bottom = await top()
    const box = (await track.boundingBox())!
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    const client = await page.context().newCDPSession(page)
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + 160 }] })
    await expect.poll(top).toBeLessThan(bottom - 40)
    await show(detail(prose(101, 4), { running: true, liveText: '新一轮正在进行', cursor: 2 }))
    await expect.poll(() => current.getAttribute('value')).toBe('user-100')
    expect(await markerInView(current)).toBe(false)
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await page.touchscreen.tap(200, 300)
    await expect.poll(() => markerInView(current)).toBe(true)
    expect(await page.locator('.conversation-rail-preview').count()).toBe(0)
  })

  it.each([
    { width: 390, height: 844, touch: true },
    { width: 768, height: 1024, touch: true },
    { width: 1440, height: 900, touch: false },
  ])('shows 100-turn markers and keeps the text clear at $width in both themes', async ({ width, height, touch }) => {
    await mkdir('test-results/conversation-rail', { recursive: true })
    for (const colorScheme of ['light', 'dark'] as const) {
      await open(width, height, { isMobile: touch, hasTouch: touch, colorScheme })
      const messages = prose(100, 8)
      messages[192]!.text = '从文件列表里的改动继续。\n先核对读取位置，再用本地夹具确认结果。\n把结果记在这段会话里，回到最新查看新的输出。'
      await show(detail(messages, { running: true, liveText: '正在检查最后一轮的结果。', liveId: 'reply-live' }))
      const rail = page.getByRole('navigation', { name: '会话定位' })
      const marker = rail.getByRole('button').nth(96)
      const preview = page.locator('.conversation-rail-preview')
      await expect.poll(() => markerInView(marker)).toBe(true)
      const box = (await marker.boundingBox())!
      if (touch) {
        expect(box.width).toBeGreaterThanOrEqual(44)
        expect(box.height).toBeGreaterThanOrEqual(44)
        await marker.tap()
        expect(await preview.count()).toBe(0)
        await expect.poll(() => turnOffset('user-96')).toBeCloseTo(24, 0)
      } else {
        await marker.hover()
        await expect.poll(() => preview.textContent()).toContain('从文件列表里的改动继续。\n先核对读取位置')
        const surface = (await preview.boundingBox())!
        expect(surface.x).toBeGreaterThanOrEqual(box.x + box.width)
        expect(surface.x + surface.width).toBeLessThanOrEqual(width)
        expect(surface.y).toBeGreaterThanOrEqual(0)
        expect(surface.y + surface.height).toBeLessThanOrEqual(height)
      }
      expect(
        await page.locator('.transcript-content').evaluate(element => {
          const { left } = element.getBoundingClientRect()
          return left + Number.parseFloat(getComputedStyle(element).paddingInlineStart)
        }),
      ).toBeGreaterThanOrEqual(box.x + box.width)
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
      await page.screenshot({ path: `test-results/conversation-rail/${width}-${colorScheme}.png`, animations: 'disabled' })
      if (!touch) {
        await marker.click()
        await expect.poll(() => turnOffset('user-96')).toBeCloseTo(24, 0)
        expect(await preview.count()).toBe(0)
      }
    }
  })

  // Far turns are placeholders of a guessed height, and a turn's rows measure in full whether it is drawn or not.
  describe.each([
    ['barely taller than the placeholder', 10],
    ['several times the placeholder', 25],
    ['taller than the view', 60],
  ])('with turns %s', (_name, paragraphs) => {
    it('reveals a far row exactly where it asked, and it stays there', async () => {
      await open()
      await show(detail(prose(40, paragraphs)))
      const at = () =>
        page.evaluate(() => {
          const row = document.querySelector('[data-message-id="user-5"]')!.getBoundingClientRect()
          return row.top - document.querySelector('.transcript')!.getBoundingClientRect().top
        })
      await page.waitForTimeout(300)
      await page.evaluate(() => window.revealMessage('user-5'))
      await expect.poll(at).toBeCloseTo(24, 0)
      await page.waitForTimeout(800)
      expect(await at()).toBeCloseTo(24, 0)
    })

    it('reveals a far row near the end, though the turns after it are not drawn', async () => {
      await open()
      await show(detail(prose(40, paragraphs)))
      await page.waitForTimeout(300)
      await page.locator('.transcript').hover()
      await page.evaluate(() => {
        const view = document.querySelector('.transcript')!
        view.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        view.scrollTop = 0
      })
      await page.waitForTimeout(500)
      await page.evaluate(() => window.revealMessage('user-38'))
      const at = () =>
        page.evaluate(() => {
          const row = document.querySelector('[data-message-id="user-38"]')!.getBoundingClientRect()
          return row.top - document.querySelector('.transcript')!.getBoundingClientRect().top
        })
      await page.waitForTimeout(800)
      expect(await at()).toBeLessThan(900)
    })

    it('finds a word in a far turn and lands on it', async () => {
      await open()
      await show(detail(prose(72, paragraphs)))
      await page.waitForTimeout(300)
      const first = page.locator('[data-turn-slot="user-0"]')
      expect(await first.count()).toBe(1)
      await page.evaluate(() => window.openFind())
      await page.getByRole('searchbox').waitFor()
      expect(await first.count()).toBe(1)
      await page.getByRole('searchbox').fill('word5x0')
      await expect.poll(() => page.getByRole('search').getByRole('status').textContent()).toBe('1/1')
      const seen = () =>
        page.evaluate(() => {
          const current = [...CSS.highlights.get('latch-find-current')!.values()][0] as Range,
            view = document.querySelector('.transcript')!.getBoundingClientRect(),
            top = current.getBoundingClientRect().top
          // A distant match is positioned one third down the pane, including its offset within the message.
          return Math.abs(top - (view.top + view.height / 3)) <= 1
        })
      await expect.poll(seen).toBe(true)
      await page.waitForTimeout(800)
      expect(await seen()).toBe(true)
    })

    it('returns to the same paragraph on the first frame after visiting another session', async () => {
      await open()
      const past = detail(prose(40, paragraphs))
      await show(past)
      await page.waitForTimeout(300)
      await page.locator('.transcript').hover()
      for (let step = 0; step < 6; step++) {
        await page.mouse.wheel(0, -900)
        await page.waitForTimeout(200)
      }
      await page.waitForTimeout(1000)
      const reading = () => {
        const view = document.querySelector('.transcript')!.getBoundingClientRect()
        for (let y = 300; y < 600; y += 20) {
          const paragraph = document.elementFromPoint(view.left + view.width / 2, view.top + y)?.closest('.message-content p')
          if (paragraph) return { text: paragraph.textContent, at: Math.round(paragraph.getBoundingClientRect().top - view.top) }
        }
        return null
      }
      const before = await page.evaluate(reading)
      expect(before).not.toBeNull()
      await show(detail(prose(3, 5, 'other-'), { id: 'other' }))
      await page.locator('[data-message-id="other-user-2"]').waitFor()
      // Earlier history arrived while away. A saved pixel offset alone would now show another paragraph.
      const earlier = prose(3, paragraphs, 'older-')
      const samples = await page.evaluate(
        async value => {
          const frames: (number | null)[] = []
          const channel = new MessageChannel()
          const next = () => requestAnimationFrame(() => channel.port2.postMessage(0))
          return new Promise<(number | null)[]>(done => {
            channel.port1.onmessage = () => {
              if (!document.querySelector('[data-message-id="other-user-2"]')) {
                const view = document.querySelector('.transcript')!.getBoundingClientRect()
                const paragraph = document.elementFromPoint(view.left + view.width / 2, view.top + value.y)?.closest('.message-content p')
                frames.push(paragraph?.textContent === value.text ? Math.round(paragraph.getBoundingClientRect().top - view.top) : null)
              }
              if (frames.length < 12) next()
              else {
                channel.port1.close()
                channel.port2.close()
                done(frames)
              }
            }
            window.showDetail(value.detail)
            next()
          })
        },
        { detail: detail([...earlier, ...past.messages]), text: before!.text, y: before!.at + 2 },
      )
      expect(
        samples.every(at => at !== null && Math.abs(at - before!.at) <= 1),
        JSON.stringify(samples),
      ).toBe(true)
    })
  })

  it('locates the visible turns in a long transcript without measuring every preceding turn', async () => {
    await open()
    await page.evaluate(() => {
      const height = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')!
      window.bubbleHeightReads = 0
      Object.defineProperty(Element.prototype, 'scrollHeight', {
        ...height,
        get(this: Element) {
          if (this.classList.contains('user-bubble-text')) window.bubbleHeightReads++
          return height.get!.call(this)
        },
      })
    })
    await show(detail(prose(300, 10)))
    await page.locator('[data-message-id="reply-299"]').waitFor()
    expect(await page.evaluate(() => window.bubbleHeightReads)).toBe(0)
    const reads = await page.locator('.transcript').evaluate(view => {
      const measure = Element.prototype.getBoundingClientRect
      const reads = { messages: 0, turns: 0 }
      Element.prototype.getBoundingClientRect = function (this: Element) {
        if (this.hasAttribute('data-message-id')) reads.messages++
        if (this.hasAttribute('data-turn')) reads.turns++
        return measure.call(this)
      }
      try {
        view.dispatchEvent(new WheelEvent('wheel', { deltaY: -900, bubbles: true }))
        return reads
      } finally {
        Element.prototype.getBoundingClientRect = measure
      }
    })
    expect(reads.messages).toBeGreaterThan(0)
    expect(reads.messages).toBeLessThan(32)
    expect(reads.turns).toBeLessThan(32)
  })

  it('moves by what the wheel asks when scrolling up through turns not drawn yet, and prints every turn', async () => {
    await open()
    await show(detail(history(80)))
    await page.locator('.message-code').last().locator('.syn-keyword').first().waitFor()
    await page.locator('.transcript').hover()
    const top = () => page.locator('.transcript').evaluate(element => element.scrollTop)
    const row = (id: string) => page.locator(`[data-message-id="${id}"]`).evaluate(element => element.getBoundingClientRect().top)
    const jumps: number[] = []
    for (let step = 0; step < 12; step++) {
      const before = await page.evaluate(() => {
        const view = document.querySelector('.transcript')!.getBoundingClientRect()
        const first = [...document.querySelectorAll<HTMLElement>('[data-message-id]')].find(
          element => element.getBoundingClientRect().bottom > view.top,
        )!
        return { id: first.dataset.messageId!, at: first.getBoundingClientRect().top }
      })
      await page.mouse.wheel(0, -900)
      await expect.poll(async () => (await row(before.id)) - before.at).toBeGreaterThan(0)
      await page.waitForTimeout(120)
      jumps.push((await row(before.id)) - before.at)
    }
    expect(
      jumps.every(jump => Math.abs(jump - 900) <= 2),
      jumps.join(','),
    ).toBe(true)
    expect(await top()).toBeGreaterThan(0)
    await page.emulateMedia({ media: 'print' })
    const printed = await page.evaluate(() => getComputedStyle(document.querySelector('.turn')!).contentVisibility)
    expect(printed).toBe('visible')
    await page.emulateMedia({ media: 'screen' })
  })

  it.each(['light', 'dark'] as const)('draws syntax in readable colours from the tokens in %s', async colorScheme => {
    await open()
    await page.emulateMedia({ colorScheme })
    await show(detail(history(2)))
    await page.locator('.message-code .syn-comment').last().waitFor()
    const ratios = await page.evaluate(() => {
      const channels = (value: string) => value.match(/[\d.]+/gu)!.map(Number)
      const linear = (value: number) => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4)
      const luminance = ([r = 0, g = 0, b = 0]: number[]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
      const ground = channels(getComputedStyle(document.querySelector('.message-code')!).backgroundColor)
      return Object.fromEntries(
        ['keyword', 'string', 'comment', 'plain'].flatMap(role => {
          const token = document.querySelector(`.message-code .syn-${role}`)
          if (!token) return []
          const a = luminance(channels(getComputedStyle(token).color)),
            b = luminance(ground)
          return [[role, (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)]]
        }),
      )
    })
    expect(Object.keys(ratios).sort()).toEqual(['comment', 'keyword', 'plain', 'string'])
    for (const [role, ratio] of Object.entries(ratios)) expect(ratio, role).toBeGreaterThanOrEqual(role === 'comment' ? 3 : 4.5)
    await page.emulateMedia({ colorScheme: 'light' })
  })

  it('offers to keep waiting during silence, identifies unsupported requests, and reports unknown results after exit', async () => {
    await open()
    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
    const live = { runId: 'r', activity: 'model', since: ago(5), lastEventAt: ago(3) }
    const withSummary = (extra: object, running: boolean, messages = prose(1, 2)): TaskDetail => {
      const base = detail(messages, { running })
      return { ...base, summary: { ...base.summary, ...extra } } as TaskDetail
    }

    await show(withSummary({ live: { ...live, silent: true, silenceThresholdMs: 120_000 } }, true))
    const line = page.locator('.status-line')
    await line.filter({ hasText: /等模型回应 · 3 分钟没有新内容/ }).waitFor()
    expect(await line.getByRole('button').allTextContents()).toEqual(['继续等'])
    expect(await line.getAttribute('class')).toContain('is-plain')

    await show(
      withSummary({ live: { ...live, unrecognized: { count: 1, at: ago(0), method: 'terminal/create', messageId: 'user-0' } } }, true),
    )
    await line.filter({ hasText: '发来不支持的请求 terminal/create' }).waitFor()
    await line.getByRole('button', { name: '查看', exact: true }).waitFor()
    expect(await line.getByRole('button').allTextContents()).toEqual(['查看'])

    const command = (id: string, cmd: string, state: Message['state'], output: string): Message => ({
      id,
      role: 'tool',
      text: '',
      state,
      toolName: 'execute',
      tool: { kind: 'execute', input: JSON.stringify({ command: cmd }), output },
    })
    await show(
      withSummary({ runEnd: { reason: 'process-exited', unknownResultCount: 1, unknownResults: [{ name: 'pnpm test' }] } }, false, [
        { id: 'user-0', role: 'user', text: '运行测试' },
        command('done', 'pwd', 'completed', '/workspace'),
        command('unknown', 'pnpm test', 'failed', '已开始运行\nTOOL_OUTCOME_UNKNOWN'),
      ]),
    )
    const end = page.locator('.run-end')
    await end.filter({ hasText: '已退出 · 这一轮没有完成 · 这 1 条命令结果未知，请核对' }).waitFor()
    await end.getByText('pnpm test', { exact: true }).waitFor()
    const ordinary = page.locator('.steps-row > .process-row')
    expect(await ordinary.getAttribute('aria-expanded')).toBe('false')
    const unknown = page.locator('[data-message-id="unknown"].tool-unknown')
    await unknown.locator('.tool-card-state', { hasText: '结果未知' }).waitFor()
    await unknown.locator('.tool-card-header').click()
    await expect.poll(() => unknown.locator('.tool-output').textContent()).toContain('已开始运行')
    expect(await ordinary.getAttribute('aria-expanded')).toBe('false')
  })

  it('collapses long tool outputs and code blocks smoothly without one-frame scroll or scrollbar flicker', async () => {
    await open(1005, 748)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const codeLines = Array.from({ length: 120 }, (_, i) => `const value_${i} = ${i} * 2`).join('\n')
    const toolLines = [
      'Showing lines 1980-2070 of 2857',
      ...Array.from({ length: 91 }, (_, i) => `${1980 + i}: const line_${1980 + i} = Promise.resolve(${i})`),
    ].join('\n')
    await show(
      detail(
        [
          { id: 'u0', role: 'user', text: '检查代码块和工具输出折叠' },
          { id: 'a0', role: 'assistant', text: `示例代码：\n\n\`\`\`ts\n${codeLines}\n\`\`\`` },
          { id: 'u1', role: 'user', text: '继续检查读取输出' },
          ...Array.from({ length: 12 }, (_, idx) => {
            const i = idx + 1
            return {
              id: i === 8 ? 'target-read' : `step-${i}`,
              role: 'tool' as const,
              state: 'completed' as const,
              toolName: 'read_file',
              text: i === 8 ? toolLines : 'const ok = true\n',
              tool: {
                kind: 'read' as const,
                input: JSON.stringify({ Path: `/repo/file-${i}.ts` }),
                output: i === 8 ? toolLines : 'const ok = true\n',
              },
            }
          }),
        ],
        { running: true },
      ),
    )

    const tracePaintedFrames = (buttonSelector: string, anchorSelector: string, boxSelector: string) =>
      page.evaluate(
        async ({ buttonSelector, anchorSelector, boxSelector }) => {
          const transcript = document.querySelector<HTMLElement>('.transcript')!
          const button = document.querySelector<HTMLElement>(buttonSelector)!
          const anchor = document.querySelector<HTMLElement>(anchorSelector)!
          const box = document.querySelector<HTMLElement>(boxSelector)!
          const frames: Array<{ top: number; anchorY: number; btnY: number; overflowY: string }> = []
          const sample = () => {
            const tr = transcript.getBoundingClientRect()
            const ar = anchor.getBoundingClientRect()
            const br = button.getBoundingClientRect()
            frames.push({
              top: Math.round(transcript.scrollTop * 10) / 10,
              anchorY: Math.round((ar.top - tr.top) * 10) / 10,
              btnY: Math.round((br.top - tr.top) * 10) / 10,
              overflowY: getComputedStyle(box).overflowY,
            })
          }
          sample()
          button.click()
          await new Promise<void>(done => {
            let count = 0
            const step = () => {
              requestAnimationFrame(() => {
                const channel = new MessageChannel()
                channel.port1.onmessage = () => {
                  sample()
                  if (++count < 16) step()
                  else done()
                }
                channel.port2.postMessage(null)
              })
            }
            step()
          })
          return frames
        },
        { buttonSelector, anchorSelector, boxSelector },
      )

    const countReversals = (values: number[]) => {
      let reversals = 0
      let direction = 0
      for (let i = 1; i < values.length; i++) {
        const delta = values[i]! - values[i - 1]!
        if (Math.abs(delta) <= 1) continue
        const sign = Math.sign(delta)
        if (direction !== 0 && sign !== direction) reversals++
        direction = sign
      }
      return reversals
    }

    // 1. Expand and collapse a tall CodeBlock whose top is scrolled above the viewport in read mode.
    await page.evaluate(() => window.revealMessage('a0'))
    await page.locator('.message-code-expand').click()
    await expect.poll(() => page.locator('.message-code-expand').getAttribute('aria-expanded')).toBe('true')
    await page.waitForTimeout(260)
    await page.evaluate(() => {
      const transcript = document.querySelector<HTMLElement>('.transcript')!
      const button = document.querySelector<HTMLElement>('.message-code-expand')!
      const next = transcript.scrollTop + button.getBoundingClientRect().bottom - transcript.getBoundingClientRect().bottom + 40
      transcript.dispatchEvent(new WheelEvent('wheel', { deltaY: -10, bubbles: true }))
      transcript.scrollTop = next
    })
    await page.waitForTimeout(50)
    const codeFrames = await tracePaintedFrames('.message-code-expand', '.message-code', '.message-code pre')
    expect(countReversals(codeFrames.map(frame => frame.anchorY))).toBe(0)
    expect(countReversals(codeFrames.map(frame => frame.top))).toBe(0)

    // 2. Open the trailing read ToolCard, expand its 92-line output, scroll to the bottom and inside the output, then collapse.
    await page.locator('.steps-row > .process-row[aria-expanded="false"]').click()
    const target = page.locator('[data-message-id="target-read"]')
    await target.locator('.tool-card-header').click()
    await target.locator('.tool-output-more').waitFor()
    await page.waitForTimeout(260)

    await page.evaluate(() => {
      const transcript = document.querySelector<HTMLElement>('.transcript')!
      transcript.dispatchEvent(new WheelEvent('wheel', { deltaY: 2000, bubbles: true }))
      transcript.scrollTop = transcript.scrollHeight
      transcript.dispatchEvent(new Event('scroll'))
    })
    const expandFrames = await tracePaintedFrames(
      '[data-message-id="target-read"] .tool-output-more',
      '[data-message-id="target-read"] .tool-card-header',
      '[data-message-id="target-read"] .tool-output-scroll',
    )
    expect(countReversals(expandFrames.map(frame => frame.anchorY))).toBe(0)
    expect(expandFrames.every(frame => frame.overflowY === 'auto')).toBe(true)

    await page.evaluate(() => {
      const transcript = document.querySelector<HTMLElement>('.transcript')!
      const inner = document.querySelector<HTMLElement>('[data-message-id="target-read"] .tool-output-scroll')!
      transcript.dispatchEvent(new WheelEvent('wheel', { deltaY: 2000, bubbles: true }))
      transcript.scrollTop = transcript.scrollHeight
      transcript.dispatchEvent(new Event('scroll'))
      inner.scrollTop = 250
    })
    await page.waitForTimeout(50)
    const collapseFrames = await tracePaintedFrames(
      '[data-message-id="target-read"] .tool-output-more',
      '[data-message-id="target-read"] .tool-card-header',
      '[data-message-id="target-read"] .tool-output-scroll',
    )
    expect(countReversals(collapseFrames.map(frame => frame.anchorY))).toBe(0)
    expect(countReversals(collapseFrames.map(frame => frame.top))).toBe(0)
    // Both capped and expanded states overflow vertically, so overflowY stays auto without hiding/re-showing the scrollbar.
    expect(collapseFrames.every(frame => frame.overflowY === 'auto')).toBe(true)
  })

  it('shows the in-flow 新内容 divider only after qualifying absences that overflow one viewport, without overlap or delayed ambushes', async () => {
    await open(1005, 560)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const now = new Date().toISOString()
    const preamble: Message[] = Array.from({ length: 6 }, (_, index) => [
      { id: `pre-u-${index}`, role: 'user' as const, text: `前置问题 ${index}\n\n${'内容 '.repeat(24)}` },
      { id: `pre-a-${index}`, role: 'assistant' as const, text: `前置回答 ${index}\n\n${'说明 '.repeat(28)}` },
    ]).flat()
    const baseUser: Message = { id: 'u-latest', role: 'user', text: '帮我分析这 25 个模块并启动子 Agent' }
    await show(detail([...preamble, baseUser], { running: false }))

    // 1. Leave while following and receive 25 folded steps (> DEFER_WORK_STEPS = 24, so StepsRow is lazy-unmounted).
    // Because the collapsed row fits easily within one viewport, no divider appears and the reader stays in follow.
    await page.evaluate(() => window.setMarkPresent(false))
    const lazySteps: Message[] = Array.from({ length: 25 }, (_, index) => ({
      id: `lazy-tool-${index}`,
      role: 'tool' as const,
      state: 'completed' as const,
      toolName: index < 19 ? 'read_file' : 'run_command',
      text: `line ${index}`,
      tool:
        index < 19
          ? { kind: 'read' as const, input: JSON.stringify({ Path: `/repo/mod-${index}.ts` }), output: `line ${index}` }
          : { kind: 'execute' as const, command: `echo step-${index}`, output: `line ${index}` },
    }))
    await show(detail([...preamble, baseUser, ...lazySteps], { running: true }))
    await page.evaluate(() => window.setMarkPresent(true))

    const mark = page.locator('.new-mark')
    expect(await mark.count()).toBe(0)
    expect(await page.locator('.jump-latest').count()).toBe(0)

    // 2. While the user stays present watching the session, 4 running subagents spawn: zero delayed ambush!
    const subagents: Message[] = Array.from({ length: 4 }, (_, index) => ({
      id: `sub-${index}`,
      role: 'tool' as const,
      state: 'running' as const,
      toolName: 'invoke_subagent',
      text: '',
      createdAt: now,
      startedAt: now,
      subagent: {
        title: index === 0 ? 'Shell Home Evaluators UI Reviewer' : `Module Reviewer ${index}`,
        role: 'research',
        status: 'running' as const,
        steps: [],
        stats: { startedAt: now, steps: 36 },
        lastText: '读取 ui.css:4000',
      },
    }))
    await show(detail([...preamble, baseUser, ...lazySteps, ...subagents], { running: true }))
    expect(await mark.count()).toBe(0)
    expect(await page.locator('.jump-latest').count()).toBe(0)

    // 3. Brief tab hide (< 10s) with > 1 viewport of new content does not interrupt follow mode.
    const longReply = (id: string, prefix: string): Message => ({
      id,
      role: 'assistant',
      text: Array.from({ length: 32 }, (_, i) => `${prefix} 段落 ${i}：详细说明架构设计、验证结果与后续建议。`).join('\n\n'),
    })
    await page.evaluate(() => window.setMarkState({ hidden: true }))
    await page.evaluate(() => window.advanceMarkClock(3_000))
    const briefReply = longReply('brief-reply', '短切期间')
    await show(detail([...preamble, baseUser, ...lazySteps, ...subagents, briefReply], { running: false }))
    await page.evaluate(() => window.setMarkState({}))
    expect(await mark.count()).toBe(0)
    expect(await page.locator('.jump-latest').count()).toBe(0)

    // 4. Long tab hide (>= 10s) with > 1 viewport of new content DOES show the in-flow divider and lands cleanly on it.
    const nextUser: Message = { id: 'u-overflow', role: 'user', text: '继续审查子 Agent 并总结' }
    await show(
      detail(
        [...preamble, baseUser, ...lazySteps, ...subagents, briefReply, nextUser, ...lazySteps.map(m => ({ ...m, id: `r2-${m.id}` }))],
        { running: true },
      ),
    )
    await page.evaluate(() => window.setMarkState({ hidden: true }))
    await page.evaluate(() => window.advanceMarkClock(12_000))
    const r2Subagents = subagents.map(m => ({ ...m, id: `r2-${m.id}` }))
    const r2Reply = longReply('r2-reply', '长时间离开后')
    await show(
      detail(
        [
          ...preamble,
          baseUser,
          ...lazySteps,
          ...subagents,
          briefReply,
          nextUser,
          ...lazySteps.map(m => ({ ...m, id: `r2-${m.id}` })),
          ...r2Subagents,
          r2Reply,
        ],
        { running: false },
      ),
    )
    await page.evaluate(() => window.setMarkState({}))
    await mark.waitFor({ state: 'visible' })

    const groupMetrics = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.transcript')!
      const content = document.querySelector<HTMLElement>('.transcript-content')!
      const divider = document.querySelector<HTMLElement>('.new-mark')!
      const lastTurn = content.querySelectorAll<HTMLElement>('.turn')
      const turn = lastTurn[lastTurn.length - 1]!
      const stepsToggle = turn.querySelector<HTMLElement>('.steps-row > .process-row')!
      const group = turn.querySelector<HTMLElement>('.subagent-group')!
      const groupHead = group.querySelector<HTMLElement>('.subagent-group-head')!
      const chevron = groupHead.querySelector<HTMLElement>('.process-chevron')!
      const dividerRect = divider.getBoundingClientRect()
      const stepsRect = stepsToggle.getBoundingClientRect()
      const headRect = groupHead.getBoundingClientRect()
      const chevronRect = chevron.getBoundingClientRect()
      const scrollerRect = scroller.getBoundingClientRect()
      return {
        position: getComputedStyle(divider).position,
        insideSubagentRows: divider.closest('.subagent-group-rows') !== null,
        beforeGroup: divider.nextElementSibling === group,
        scrollHeight: scroller.scrollHeight,
        contentHeight: Math.round(content.getBoundingClientRect().height),
        viewportOffset: Math.round(dividerRect.top - scrollerRect.top),
        gapAboveSteps: Math.round(dividerRect.top - stepsRect.bottom),
        gapBelowToHead: Math.round(headRect.top - dividerRect.bottom),
        gapBelowToChevron: Math.round(chevronRect.top - dividerRect.bottom),
      }
    })
    expect(groupMetrics.position).not.toBe('absolute')
    expect(groupMetrics.insideSubagentRows).toBe(false)
    expect(groupMetrics.beforeGroup).toBe(true)
    expect(groupMetrics.scrollHeight).toBeLessThanOrEqual(groupMetrics.contentHeight + 2)
    expect(groupMetrics.viewportOffset).toBeGreaterThanOrEqual(16)
    expect(groupMetrics.viewportOffset).toBeLessThanOrEqual(36)
    expect(groupMetrics.gapAboveSteps).toBeGreaterThanOrEqual(4)
    expect(groupMetrics.gapBelowToHead).toBeGreaterThanOrEqual(4)
    expect(groupMetrics.gapBelowToChevron).toBeGreaterThanOrEqual(4)

    // 5. Clicking 回到最新 returns to follow and immediately dismisses 新内容.
    await page.locator('.jump-latest').click()
    await expect.poll(() => mark.count()).toBe(0)
    await expect.poll(() => page.locator('.jump-latest').count()).toBe(0)

    // 6. Returning from an in-app surface switch when new steps start with an unmounted ThinkingRow + closed StepsRow
    // + >1 viewport answer places 新内容 cleanly above the reply, and scrolling past it in read mode dismisses it.
    const foldUser: Message = { id: 'u-fold', role: 'user', text: '再分析 12 个模块并给出长报告' }
    const baseTail = [
      ...preamble,
      baseUser,
      ...lazySteps,
      ...subagents,
      briefReply,
      nextUser,
      ...lazySteps.map(m => ({ ...m, id: `r2-${m.id}` })),
      ...r2Subagents,
      r2Reply,
      foldUser,
    ]
    await show(detail(baseTail, { running: false }))
    await page.evaluate(() => window.setMarkPresent(false))
    const foldedSteps: Message[] = Array.from({ length: 12 }, (_, index) => [
      { id: `think-${index}`, role: 'assistant' as const, text: '', reasoning: `分析步骤 ${index}`, reasoningMs: 1200 },
      {
        id: `tool-${index}`,
        role: 'tool' as const,
        state: 'completed' as const,
        toolName: 'read_file',
        text: `line ${index}`,
        tool: { kind: 'read' as const, input: JSON.stringify({ Path: `/repo/fold-${index}.ts` }), output: `line ${index}` },
      },
    ]).flat()
    const trailingAnswer = longReply('final-answer', '最终结论')
    await show(detail([...baseTail, ...foldedSteps, trailingAnswer], { running: false }))
    await page.evaluate(() => window.setMarkPresent(true))
    await mark.waitFor({ state: 'visible' })

    // Opening and closing the closed StepsRow never inflates scrollHeight.
    const foldTurn = page.locator('[data-turn="u-fold"]')
    await foldTurn.locator('.steps-row > .process-row').click()
    await expect.poll(() => foldTurn.locator('.steps-row > .process-row').getAttribute('aria-expanded')).toBe('true')
    await foldTurn.locator('.steps-row > .process-row').click()
    await expect.poll(() => foldTurn.locator('.steps-row > .process-row').getAttribute('aria-expanded')).toBe('false')
    expect(
      await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.transcript')!
        const content = document.querySelector<HTMLElement>('.transcript-content')!
        return scroller.scrollHeight - Math.round(content.getBoundingClientRect().height)
      }),
    ).toBeLessThanOrEqual(2)

    // Scrolling past the divider (still in read mode, not at bottom) dismisses 新内容 with zero visible jump.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.transcript')!
      const divider = document.querySelector<HTMLElement>('.new-mark')!
      const delta = divider.getBoundingClientRect().bottom - scroller.getBoundingClientRect().top + 120
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true }))
      scroller.scrollTop += delta
      scroller.dispatchEvent(new Event('scroll'))
    })
    await expect.poll(() => mark.count()).toBe(0)

    // Scrolling near the closed StepsRow never anchors reading position onto a folded tool inside it.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('.transcript')!
      const toggle = document.querySelector<HTMLElement>('[data-turn="u-fold"] .steps-row > .process-row')!
      const top = scroller.scrollTop + toggle.getBoundingClientRect().top - scroller.getBoundingClientRect().top
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -200, bubbles: true }))
      scroller.scrollTop = Math.max(0, top - 10)
      scroller.dispatchEvent(new Event('scroll'))
    })
    const anchor = await page.evaluate(() => window.getReadingMessageId())
    expect(anchor).not.toMatch(/^tool-/u)
  })

  it('does not show stale 思考中 or overlapping status while waiting on running subagents', async () => {
    await open(1005, 560)
    const now = new Date().toISOString()
    const subagent = (id: string, title: string): Message => ({
      id,
      role: 'tool',
      state: 'running',
      text: title,
      subagent: {
        title,
        role: 'research',
        status: 'running',
        observability: 'streamed',
        steps: [
          {
            id: `${id}-step`,
            role: 'tool',
            toolName: 'run_command',
            state: 'running',
            text: '',
            tool: { kind: 'execute', input: JSON.stringify({ command: 'git status' }) },
          },
        ],
      },
    })
    const baseMessages: Message[] = [
      { id: 'u-sub', role: 'user', text: '并发排查两个模块' },
      subagent('sub-1', 'Backend Auditor'),
      subagent('sub-2', 'iOS Auditor'),
      { id: 't-settled', role: 'assistant', text: '', reasoning: '已派发两个子 Agent。', reasoningMs: 4_000 },
    ]
    const liveBase = {
      runId: 'run-sub',
      activity: 'tool' as const,
      since: now,
      lastEventAt: now,
      runStartedAt: now,
    }

    // 1. Waiting on 2 subagents: settled thought stays 思考了 4 秒 (no spinner, no 思考中), only 等待 2 个子 Agent 返回结果… shows.
    const waitingDetail: TaskDetail = {
      ...detail(baseMessages, { running: true }),
      summary: {
        ...detail(baseMessages, { running: true }).summary,
        live: { ...liveBase, awaitingSubagents: 2 },
      },
    }
    await show(waitingDetail)
    await page.locator('.status-line', { hasText: '等待 2 个子 Agent 返回结果…' }).waitFor({ state: 'visible' })
    expect(await page.locator('.thinking-line').count()).toBe(0)
    expect(await page.locator('.steps-row.thinking').textContent()).toContain('思考了 4 秒')
    expect(await page.locator('.steps-row.thinking').textContent()).not.toContain('思考中')
    expect(await page.locator('.steps-row.thinking .ui-spinner').count()).toBe(0)

    // 2. Parent resumes active reasoning: 等待 2 个子 Agent 返回结果… clears immediately (no 1s overlap with live 思考中).
    const resumedDetail: TaskDetail = {
      ...detail(baseMessages, { running: true }),
      summary: {
        ...detail(baseMessages, { running: true }).summary,
        live: { ...liveBase, activity: 'model' },
      },
      liveReasoning: '继续汇总子 Agent 结果…',
      liveReasoningStartedAt: now,
      liveMessageId: 'live-reason',
    }
    await show(resumedDetail)
    expect(await page.locator('.status-line').count()).toBe(0)
    await page.locator('.steps-row', { hasText: '思考中' }).waitFor({ state: 'visible' })
    expect(await page.locator('.steps-row .ui-spinner').count()).toBeGreaterThan(0)

    // 3. Running subagents alone (without a prior settled thought) suppress ThinkingLine while waiting, and show live lone thought on resume.
    const subagentsOnlyWaiting: TaskDetail = {
      ...detail(baseMessages.slice(0, 3), { running: true }),
      summary: {
        ...detail(baseMessages.slice(0, 3), { running: true }).summary,
        live: { ...liveBase, awaitingSubagents: 2 },
      },
    }
    await show(subagentsOnlyWaiting)
    await page.locator('.status-line', { hasText: '等待 2 个子 Agent 返回结果…' }).waitFor({ state: 'visible' })
    expect(await page.locator('.thinking-line').count()).toBe(0)

    const subagentsOnlyResumed: TaskDetail = {
      ...detail(baseMessages.slice(0, 3), { running: true }),
      summary: {
        ...detail(baseMessages.slice(0, 3), { running: true }).summary,
        live: { ...liveBase, activity: 'model' },
      },
      liveReasoning: '收到部分回报，继续思考…',
      liveReasoningStartedAt: now,
      liveMessageId: 'live-lone',
    }
    await show(subagentsOnlyResumed)
    expect(await page.locator('.status-line').count()).toBe(0)
    await page.locator('.steps-row.thinking.is-live', { hasText: '思考中' }).waitFor({ state: 'visible' })
  })
})
