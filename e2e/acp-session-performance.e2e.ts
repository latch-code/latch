import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { Session } from 'node:inspector/promises'
import { arch, platform, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { monitorEventLoopDelay, performance as hostClock } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSession } from './helpers/layout.ts'
import { acpStoreIndex, editStoredTask } from './helpers/stored-sessions.ts'

const enabled = process.env.LATCH_ACP_SESSION_BENCH === '1'
const profile = process.env.LATCH_ACP_SESSION_PROFILE === '1'
const label = process.env.LATCH_ACP_SESSION_LABEL ?? 'current'
const output = join('test-results', 'acp-session-performance', /^[a-z0-9-]{1,48}$/u.test(label) ? label : 'current')
const samples = Number(process.env.LATCH_ACP_SESSION_SAMPLES ?? '20')
const uiDir = resolve(process.env.LATCH_E2E_UI_DIR ?? 'dist/web')
const harnessId = 'acp-perf-fixture'
const tickMs = 5
const text =
  'Synthetic project notes describe a search through the fixture, the observed matches, the next checks and their expected results. '

function history(turns: number): Message[] {
  const startAt = Date.UTC(2026, 2, 1)
  return Array.from({ length: turns }, (_, index) => {
    const started = new Date(startAt + index * 60_000).toISOString()
    const finished = new Date(startAt + index * 60_000 + 1_800).toISOString()
    const usage = { inputTokens: 128 + index, outputTokens: 100 }
    return [
      {
        id: `fixture-user-${index}`,
        role: 'user',
        text: `Review fixture part ${index}. ${text.repeat(2)}`,
        createdAt: started,
        requestId: `fixture-request-${index}`,
        turn: { endedAt: finished, activeMs: 1_800, waitMs: 0, usage },
      },
      {
        id: `fixture-tool-${index}`,
        role: 'tool',
        toolName: 'Read fixture',
        text: text.repeat(7),
        state: 'completed',
        createdAt: started,
        startedAt: started,
        completedAt: finished,
      },
      {
        id: `fixture-assistant-${index}`,
        role: 'assistant',
        text: `Fixture part ${index} checked.\n\n${text.repeat(6)}`,
        reasoning: text,
        createdAt: started,
        completedAt: finished,
        usage,
        model: 'small',
      },
    ] satisfies Message[]
  }).flat()
}

function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const percentile = (p: number) => sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? null
  return { count: sorted.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: sorted.at(-1) ?? null }
}

async function storageSize(directory: string) {
  const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(file => file.isFile())
  const sizes = await Promise.all(files.map(file => stat(join(file.parentPath, file.name))))
  return { files: files.length, bytes: sizes.reduce((sum, file) => sum + file.size, 0) }
}

async function lag<T>(work: () => Promise<T>) {
  const histogram = monitorEventLoopDelay({ resolution: tickMs })
  histogram.enable()
  const start = hostClock.now()
  try {
    const result = await work()
    const rawMs = {
      p50: histogram.percentile(50) / 1e6,
      p95: histogram.percentile(95) / 1e6,
      p99: histogram.percentile(99) / 1e6,
      max: histogram.max / 1e6,
    }
    return {
      result,
      elapsedMs: hostClock.now() - start,
      count: histogram.count,
      resolutionMs: tickMs,
      rawMs,
      // Node measures the time between scheduled samples, including their normal interval.
      excessMs: {
        p50: Math.max(0, rawMs.p50 - tickMs),
        p95: Math.max(0, rawMs.p95 - tickMs),
        p99: Math.max(0, rawMs.p99 - tickMs),
        max: Math.max(0, rawMs.max - tickMs),
      },
    }
  } finally {
    histogram.disable()
  }
}

interface BrowserTiming {
  clickedAtMs: number
  feedbackFrameMs: number
}
declare global {
  interface Window {
    latchAcpBenchTiming?: BrowserTiming
  }
}

/** First animation frame showing this outgoing message or its running/sending control after the real click. */
async function send(page: Page, prompt: string): Promise<BrowserTiming> {
  await page.getByRole('textbox', { name: '继续对话', exact: true }).fill(prompt)
  const button = page.getByRole('button', { name: '发送', exact: true })
  await button.evaluate((element, prompt) => {
    window.latchAcpBenchTiming = undefined
    element.addEventListener(
      'click',
      event => {
        const click = event.timeStamp
        const visible = (item: Element | null) => item !== null && item.getClientRects().length > 0
        const sample = () => {
          const outgoing = document.querySelector('.sending-message')
          const sending = document.querySelector('form.composer .send-button[aria-busy="true"],form.composer .stop-button')
          const sent = [...document.querySelectorAll('.transcript .user-bubble-text')].find(row => row.textContent === prompt)
          if ((visible(outgoing) && outgoing?.textContent?.includes(prompt)) || visible(sending) || visible(sent ?? null)) {
            window.latchAcpBenchTiming = {
              clickedAtMs: performance.timeOrigin + click,
              feedbackFrameMs: performance.now() - click,
            }
          } else if (performance.now() - click < 5000) requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
      },
      { capture: true, once: true },
    )
  }, prompt)
  await button.click()
  // A short turn can show and hide its stop control between Playwright polls. Wait for this turn's durable reply.
  const turn = page.locator('.transcript .turn').filter({ has: page.getByText(prompt, { exact: true }) })
  await turn
    .locator('.message-text')
    .filter({ hasText: /21 22 23/u })
    .waitFor()
  await page.locator('form.composer button.stop-button').waitFor({ state: 'hidden' })
  const timing = await page.evaluate(() => window.latchAcpBenchTiming)
  if (!timing) throw new Error('The sent turn did not show feedback in an animation frame')
  return timing
}

interface Traffic {
  kinds: Record<string, { count: number; bytes: number }>
}

async function collectArm(browser: Browser, turns: number) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-acp-bench-')))
  const options = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace'), uiDir }
  const log = join(root, 'agent.jsonl')
  let host: TestHost | undefined
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  try {
    host = await startTestHost(options)
    let owner: TestDevice = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      body: {
        id: harnessId,
        name: 'ACP benchmark fixture',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_LOG: log, FAKE_ACP_BENCHMARK_CLOCK: '1', FAKE_ACP_CAPS: 'load', FAKE_ACP_STATE: join(root, 'fake-state.json') },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId, prompt: 'echo prepare benchmark', mode: 'agent', requestId: randomUUID() },
    })
    const endpoint = `tasks/${sessionId}`
    await expect.poll(async () => (await owner.json<TaskDetail>(endpoint)).summary.status).toBe('idle')
    await host.close()
    host = undefined
    const rows = history(turns)
    const digest = (value: string | string[]) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
    await editStoredTask(options.dataDir, sessionId, (task, state) => {
      state.receipts = Object.fromEntries(
        rows.flatMap(message =>
          message.role === 'user' && message.requestId
            ? [[digest(['prompt', sessionId, message.requestId]), { taskId: sessionId, payloadHash: digest(message.text), kind: 'prompt' }]]
            : [],
        ),
      )
      task.messages = rows
      task.revision = turns * 3
      const acp = task.acp as { turnSeq: number }
      acp.turnSeq = turns
    })
    const store = dirname(acpStoreIndex(options.dataDir, harnessId))
    const beforeStartup = await storageSize(store)

    const startup = hostClock.now()
    host = await startTestHost(options)
    const startupMs = hostClock.now() - startup
    owner = await host.enroll({ listener: 'unix' })
    const page = await context.newPage()
    await enrollBrowser(page, host, { name: 'ACP benchmark browser' })
    const tailResponse = page.waitForResponse(
      response =>
        response.ok()
        && new URL(response.url()).pathname === `/link/api/${endpoint}`
        && new URL(response.url()).searchParams.get('history') === 'tail',
    )
    void tailResponse.catch(() => {})
    const opening = hostClock.now()
    await openSession(page, sessionId)
    const openingMs = hostClock.now() - opening
    const response = await tailResponse
    const payload = await response.body()
    const tail = JSON.parse(payload.toString()) as TaskDetail
    expect(tail.history?.total ?? tail.messages.length).toBe(rows.length)
    if (turns > 20) expect(tail.messages.length).toBeLessThan(rows.length)

    // A first real browser turn launches the retained fake ACP session. Timed sends thereafter are warm.
    await send(page, 'count 24 single-warmup')
    await delay(500)
    const idle = await lag(() => delay(1_000))
    const before = await storageSize(store)
    const trafficBefore = await owner.json<Traffic>('traffic')
    const inspector = profile ? new Session() : undefined
    let cpu: { name: string; hits: number }[] | undefined
    const burst = await (async () => {
      try {
        inspector?.connect()
        if (inspector) {
          await inspector.post('Profiler.enable')
          await inspector.post('Profiler.start')
        }
        return await lag(async () => {
          const timings: BrowserTiming[] = []
          for (let index = 0; index < samples; index++) timings.push(await send(page, `count 24 benchmark-${index}`))
          await delay(500) // Include final asynchronous writes.
          return timings
        })
      } finally {
        if (inspector) {
          const result = await inspector.post('Profiler.stop')
          const hits = new Map<string, number>()
          for (const node of result.profile.nodes) {
            const name = `${node.callFrame.functionName || '(anonymous)'} [${basename(node.callFrame.url)}]`
            hits.set(name, (hits.get(name) ?? 0) + (node.hitCount ?? 0))
          }
          cpu = [...hits]
            .map(([name, hits]) => ({ name, hits }))
            .toSorted((a, b) => b.hits - a.hits)
            .slice(0, 50)
          inspector.disconnect()
        }
      }
    })()
    const after = await storageSize(store)
    const trafficAfter = await owner.json<Traffic>('traffic')
    const agentLog = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map(
        line =>
          JSON.parse(line) as {
            event: string
            method?: string
            atMs?: number
            params?: { prompt?: Array<{ text?: string }> }
          },
      )
    const agentReceives = agentLog
      .filter(event => event.event === 'recv' && event.method === 'session/prompt')
      .filter(event => event.params?.prompt?.some(part => part.text?.includes('count 24 benchmark-')))
    expect(agentReceives).toHaveLength(samples)
    const agentDelayMs = agentReceives.map((event, index) => {
      expect(event.params?.prompt?.some(part => part.text === `count 24 benchmark-${index}`)).toBe(true)
      const elapsed = event.atMs! - burst.result[index]!.clickedAtMs
      expect(Number.isFinite(elapsed)).toBe(true)
      return elapsed
    })
    const { result: timings, ...burstLag } = burst
    const { result: _idle, ...idleLag } = idle
    const final = await owner.json<TaskDetail>(endpoint)
    expect(final.summary.status).toBe('idle')
    expect(final.summary.harnessId).toBe(harnessId)
    expect(final.messages[0]?.id).toBe('fixture-user-0')
    expect(final.messages[rows.length - 1]?.id).toBe(`fixture-assistant-${turns - 1}`)
    // The genuine runtime must recognize a seeded receipt and leave the recorded messages intact.
    const first = rows[0]!
    await host.host.bridge.prompt(sessionId, first.text, first.requestId!)
    expect((await owner.json<TaskDetail>(endpoint)).messages).toHaveLength(final.messages.length)
    expect(final.messages.filter(message => message.role === 'user')).toHaveLength(turns + samples + 1)
    return {
      turns,
      seedMessages: rows.length,
      startupMs,
      selectedFirstTranscriptMs: openingMs,
      tail: { rows: tail.messages.length, total: tail.history?.total ?? tail.messages.length, bytes: payload.byteLength },
      idleLag,
      burstLag,
      clickToFeedbackFrameMs: distribution(timings.map(timing => timing.feedbackFrameMs)),
      clickToFakeAgentReceivesMs: distribution(agentDelayMs),
      storage: { beforeStartup, before, after, seededPromptReceipts: turns },
      traffic: Object.fromEntries(
        Object.entries(trafficAfter.kinds).map(([kind, after]) => [
          kind,
          { count: after.count - (trafficBefore.kinds[kind]?.count ?? 0), bytes: after.bytes - (trafficBefore.kinds[kind]?.bytes ?? 0) },
        ]),
      ),
      ...(cpu ? { cpu } : {}),
    }
  } finally {
    await context.close()
    await host?.close()
    await rm(root, { recursive: true, force: true })
  }
}

it.skipIf(!enabled)(
  'measures click-to-send, Host lag and storage for short and 5,000-turn ACP histories',
  async () => {
    expect(samples).toBeGreaterThanOrEqual(2)
    expect(samples).toBeLessThanOrEqual(100)
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const result = {
        system: { platform: platform(), arch: arch(), node: process.version, chromium: browser.version() },
        samples,
        profiled: profile,
        arms: [await collectArm(browser, 20), await collectArm(browser, 5_000)],
      }
      await mkdir(output, { recursive: true })
      await writeFile(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n')
      console.log(JSON.stringify(result, null, 2))
    } finally {
      await browser.close()
    }
  },
  240_000,
)
