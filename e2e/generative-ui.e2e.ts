import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'

const OUTPUT = 'test-results/generative-ui'

const agentSource = (gatePath: string) => `
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const gatePath = ${JSON.stringify(gatePath)}
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } })
const wait = ms => new Promise(done => setTimeout(done, ms))
const gate = () => { try { return readFileSync(gatePath, 'utf8').trim() } catch { return '' } }

async function turn(sessionId, promptText) {
  const say = value => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
  if (promptText.includes('stream-ui')) {
    const full = JSON.stringify({
      title: 'Capacity Planner',
      subtitle: 'Live streaming card',
      state: { replicas: 4, ha: false },
      blocks: [
        {
          type: 'controls',
          items: [
            { type: 'slider', bind: 'replicas', label: 'Replicas', min: 1, max: 16, step: 1, unit: 'pods' },
            { type: 'switch', bind: 'ha', label: 'Multi-AZ' },
          ],
        },
        {
          type: 'metrics',
          items: [
            { label: 'Throughput', value: '{{ fmt(replicas * 250) }} rps', delta: '+{{ replicas * 10 }}%', trend: 'up' },
            { label: 'Topology', value: '{{ ha ? "Active-Active" : "Single-AZ" }}' },
          ],
        },
        { type: 'facts', items: [{ label: 'Pending', value: 'Ready' }] },
        { type: 'progress', items: [{ label: 'Cluster Headroom', value: 25, valueExpr: 'replicas * 6', max: 100 }] },
      ],
    })
    const cut = full.indexOf('Pending') + 4
    say('Here is the live estimator:\\n\\n\`\`\`latch-ui\\n' + full.slice(0, cut))
    while (gate() !== 'finish') await wait(25)
    say(full.slice(cut) + '\\n\`\`\`\\n\\nDone.')
    return { stopReason: 'end_turn' }
  }

  const rich = [
    'Reviewing the service rollout across regions:',
    '',
    '\`\`\`latch-ui',
    JSON.stringify({
      id: 'release-readiness',
      title: 'Release Readiness',
      subtitle: 'Interactive metrics, reactive charts, row-linked table, diff, and safe actions',
      state: { budget: 40, canary: true, env: 'staging', pickedCheck: 'auth-smoke' },
      blocks: [
        {
          type: 'controls',
          items: [
            { type: 'slider', bind: 'budget', label: 'Traffic Slice', min: 10, max: 100, step: 10, unit: '%' },
            { type: 'switch', bind: 'canary', label: 'Canary guardrails' },
            { type: 'segmented', bind: 'env', label: 'Environment', options: [{ value: 'staging', label: 'Staging' }, { value: 'prod', label: 'Prod' }] },
          ],
        },
        {
          type: 'metrics',
          items: [
            { label: 'Routed Share', value: '{{ budget }}%', delta: '+{{ budget / 2 }}%', trend: 'up' },
            { label: 'Target', value: '{{ env }}', detail: '{{ canary ? "Guarded" : "Direct" }}' },
            { label: 'Error Budget', value: '99.96%', trend: 'up' },
          ],
        },
        {
          type: 'chart',
          variant: 'bar-rows',
          title: 'Projected Load by Region ({{ budget }}% slice)',
          unit: 'rps',
          rows: [
            { label: 'us-west', value: 400, valueExpr: 'budget * 10', detail: 'p95' },
            { label: 'eu-central', value: 280, valueExpr: 'budget * 7', detail: 'p95' },
            { label: 'ap-east', value: 200, valueExpr: 'budget * 5', detail: 'p95' },
          ],
        },
        {
          type: 'table',
          caption: 'Canary Checks',
          searchable: true,
          selectBind: 'pickedCheck',
          selectKey: 'check',
          columns: [
            { key: 'check', label: 'Check' },
            { key: 'ms', label: 'Duration', numeric: true },
            { key: 'status', label: 'Status' },
          ],
          rows: [
            { check: 'auth-smoke', ms: 180, status: 'Passed' },
            { check: 'api-contract', ms: 95, status: 'Passed' },
            { check: 'db-migration', ms: 340, status: 'Passed' },
          ],
        },
        {
          type: 'callout',
          when: 'pickedCheck == "db-migration"',
          tone: 'warn',
          text: 'Selected **db-migration** (\`340 ms\`) — review schema lock duration before promoting.',
        },
        {
          type: 'diff',
          path: 'deploy/rollout.yaml',
          oldText: 'canaryWeight: 10\\nmaxSurge: 1',
          newText: 'canaryWeight: 40\\nmaxSurge: 2',
        },
        {
          type: 'actions',
          items: [
            { id: 'draft', label: 'Draft follow-up', action: { type: 'fill-prompt', prompt: 'Summarize canary metrics for {{ env }}' } },
            { id: 'ship', label: 'Promote release', variant: 'primary', action: { type: 'send-prompt', prompt: 'Promote build 2026.12 to {{ env }} at {{ budget }}% traffic' } },
          ],
        },
      ],
    }),
    '\`\`\`',
    '',
    '\`\`\`latch-widget',
    JSON.stringify({
      title: 'Interactive Topology Canvas',
      summary: 'Visualizes live request flow across gateways (scripts run on Mac desktop).',
      html: '<main><h3>Topology Preview</h3><p>3 healthy edges</p></main>',
    }),
    '\`\`\`',
  ].join('\\n')
  say(rich)
  return { stopReason: 'end_turn' }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async line => {
  const message = JSON.parse(line)
  if (message.id === undefined || message.method === undefined) return
  const reply = result => send({ id: message.id, result })
  if (message.method === 'initialize')
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [], agentInfo: { name: 'GenUI Agent', version: '1.0.0' } })
  if (message.method === 'session/new')
    return reply({ sessionId: 'genui-' + Math.random().toString(36).slice(2) })
  if (message.method === 'session/prompt') {
    const promptText = Array.isArray(message.params.prompt) ? message.params.prompt.map(part => part?.text ?? '').join('') : ''
    return reply(await turn(message.params.sessionId, promptText))
  }
  send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
})
rl.on('close', () => process.exit(0))
`

describe('generative UI end-to-end rendering, streaming state and visual layout', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let scratch = ''
  let gatePath = ''
  let page: Page

  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)

  async function poll(check: () => Promise<boolean>, what: string): Promise<void> {
    for (let tries = 0; !(await check()); tries++) {
      if (tries > 400) throw new Error(`timed out waiting for ${what}`)
      await new Promise(done => setTimeout(done, 50))
    }
  }

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'latch-genui-e2e-'))
    gatePath = join(scratch, 'gate')
    const agent = join(scratch, 'genui-agent.mjs')
    await writeFile(agent, agentSource(gatePath))
    host = await startTestHost({ hostName: '开发电脑' })
    owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'genui-agent', name: 'GenUI Agent', command: process.execPath, args: [agent] },
    })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' })
    page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { name: 'GenUI E2E Browser' })
    await connected(page)
  })

  afterAll(async () => {
    await browser?.close()
    await host?.close()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  async function openSession(title: string) {
    await page.keyboard.press('Meta+k')
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    await palette.getByRole('searchbox').fill(title)
    await palette.getByRole('option', { name: title, exact: true }).click()
  }

  it('streams progressive latch-ui blocks and preserves user slider edits across later streaming chunks', async () => {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'genui-agent', prompt: 'stream-ui', requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title: '流式生成视图测试' } })
    await openSession('流式生成视图测试')
    const card = page.locator('.genui-card').first()
    await card.waitFor({ state: 'visible', timeout: 15_000 })
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('Capacity Planner')
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('1,000 rps')

    // Adjust slider while still streaming: 4 -> 12 replicas (3,000 rps).
    const slider = card.locator('input[type="range"]').first()
    await slider.fill('12')
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 5_000 }).toContain('3,000 rps')

    // Release the rest of the streaming JSON.
    await writeFile(gatePath, 'finish')
    await poll(async () => (await detail(sessionId)).summary.status === 'idle', 'streaming turn to settle')

    // User's slider value (3,000 rps) must survive while the newly streamed progress block appears!
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('3,000 rps')
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('Cluster Headroom')
  })

  it('renders full declarative cards and widget fallback cleanly across desktop, tablet, and phone in light and dark themes', async () => {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'genui-agent', prompt: 'rich-ui', requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title: '完整交互视图测试' } })
    await poll(async () => (await detail(sessionId)).summary.status === 'idle', 'rich ui session to settle')

    await openSession('完整交互视图测试')
    const cards = page.locator('.genui-card')
    await cards.nth(1).waitFor({ state: 'visible', timeout: 15_000 })

    // Verify reactive chart updates live on slider drag, table sort + selectBind cross-filtering, diff block, and Split Stage docking!
    const firstCard = cards.first()
    await expect.poll(async () => (await firstCard.textContent()) ?? '').toContain('400 rps')
    await firstCard.locator('input[type="range"]').first().fill('80')
    await expect.poll(async () => (await firstCard.textContent()) ?? '').toContain('800 rps')
    await firstCard.locator('input[type="range"]').first().fill('40')

    await firstCard.locator('.genui-sort-btn').nth(1).click()
    await expect.poll(async () => (await firstCard.locator('.genui-table tbody tr').first().textContent()) ?? '').toContain('api-contract')
    await firstCard.locator('.genui-table tbody tr').last().click()
    await expect.poll(async () => (await firstCard.textContent()) ?? '').toContain('review schema lock duration')
    await expect.poll(async () => (await firstCard.locator('.genui-diff-path').textContent()) ?? '').toContain('deploy/rollout.yaml')

    await firstCard.getByRole('button', { name: 'Promote release' }).click()
    await expect
      .poll(async () => (await firstCard.locator('.genui-confirm-strip').textContent()) ?? '')
      .toContain('Promote build 2026.12 to staging at 40% traffic')
    await firstCard
      .locator('.genui-confirm-strip')
      .getByRole('button', { name: /取消|Cancel/ })
      .click()

    // Dock card into the Split Interactive Stage: verify docked overlay at 1280px AND side-by-side split at 1520px.
    await firstCard.locator('.genui-pin-btn').click()
    const stage = page.locator('[data-genui-stage]')
    await stage.waitFor({ state: 'visible', timeout: 5_000 })
    await expect.poll(async () => (await stage.textContent()) ?? '').toContain('Release Readiness')
    await page.waitForTimeout(150)
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUTPUT, 'desktop-split-stage-sheet.png'), fullPage: false })
    await page.setViewportSize({ width: 1520, height: 860 })
    await page.waitForTimeout(150)
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUTPUT, 'desktop-split-stage-wide.png'), fullPage: false })
    await page.setViewportSize({ width: 1280, height: 860 })
    await stage.getByRole('button', { name: /关闭侧边视图|Close side stage/ }).click()
    await expect.poll(async () => await stage.count()).toBe(0)

    // Widget card over TCP browser must stay on Mac-only notice without auto-mounting a script iframe.
    await expect.poll(async () => (await cards.nth(1).textContent()) ?? '').toContain('Interactive Topology Canvas')
    expect(await cards.nth(1).locator('iframe').count()).toBe(0)

    const matrix = [
      { name: 'desktop-light', width: 1280, height: 860, dark: false },
      { name: 'desktop-dark', width: 1280, height: 860, dark: true },
      { name: 'tablet-light', width: 820, height: 1024, dark: false },
      { name: 'phone-light', width: 390, height: 844, dark: false },
      { name: 'phone-dark', width: 390, height: 844, dark: true },
    ] as const

    for (const view of matrix) {
      await page.setViewportSize({ width: view.width, height: view.height })
      await page.emulateMedia({ colorScheme: view.dark ? 'dark' : 'light' })
      await page.evaluate(dark => {
        document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      }, view.dark)
      await page.waitForTimeout(150)
      await noHorizontalOverflow(page)
      if (view.name === 'desktop-light') {
        await cards.first().scrollIntoViewIfNeeded()
        await page.waitForTimeout(100)
        await page.screenshot({ path: join(OUTPUT, 'desktop-light-top.png'), fullPage: false })
      }
      await page.screenshot({ path: join(OUTPUT, `${view.name}.png`), fullPage: false })
    }
  })
})
