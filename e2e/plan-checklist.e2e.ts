import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { latchEnv } from '@latch-code/host/env'
import type { TaskDetail } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, reachable } from './helpers/layout.ts'

const OUTPUT = 'test-results/plan-checklist'

const agentSource = (control: string) => `
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const control = ${JSON.stringify(control)}
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } })
const wait = ms => new Promise(done => setTimeout(done, ms))
const phase = () => { try { return readFileSync(control, 'utf8').trim() } catch { return 'hold' } }
const cancelled = new Set()
let turnCount = 0

async function runTurn(sessionId) {
  turnCount += 1
  const say = text => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  if (turnCount > 1) {
    say('无需额外计划，端口配置保持默认即可。')
    return { stopReason: 'end_turn' }
  }

  const children = [
    ['child-1', '链路调研', '梳理附件与产物数据流'],
    ['child-2', '后端接口调研', '检查存储与鉴权接口'],
    ['child-3', '前端展示调研', '核对现有卡片与响应式布局'],
  ]
  for (const [id, title, line] of children) {
    const childId = sessionId + ':' + id
    update(sessionId, { sessionUpdate: 'subagent_update', sessionId: childId, title, state: { state: 'running' } })
    update(childId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: line } })
  }

  say('三个只读调研已并行启动，分别梳理附件与产物链路、后端存储接口以及前端现有展示能力。结果回来后我再核实链接时效与访问权限，然后给出可行性结论和分期建议。')

  update(sessionId, {
    sessionUpdate: 'plan',
    entries: [
      { content: '梳理 Agent 侧附件与产物的数据链路', status: 'in_progress', priority: 'high' },
      { content: '梳理评测后端对附件的存储与接口', status: 'pending' },
      { content: '梳理评测前端现有展示能力', status: 'pending' },
      { content: '核实链接时效与访问权限', status: 'pending' },
      { content: '给出可行性结论与分期建议', status: 'pending' },
    ],
  })

  while (phase() === 'hold') {
    if (cancelled.has(sessionId)) return { stopReason: 'cancelled' }
    await wait(30)
  }

  for (const [id] of children) {
    const childId = sessionId + ':' + id
    update(sessionId, { sessionUpdate: 'subagent_update', sessionId: childId, state: { state: 'idle', stopReason: 'end_turn' } })
  }

  update(sessionId, {
    sessionUpdate: 'plan',
    entries: [
      { content: '梳理 Agent 侧附件与产物的数据链路', status: 'completed', priority: 'high' },
      { content: '梳理评测后端对附件的存储与接口', status: 'completed' },
      { content: '梳理评测前端现有展示能力', status: 'completed' },
      { content: '核实链接时效与访问权限', status: 'skipped', note: '复用现有鉴权句柄' },
      { content: '给出可行性结论与分期建议', status: 'completed' },
    ],
  })

  say('\\n\\n全部调研与方案梳理已完成。')
  return { stopReason: 'end_turn' }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async line => {
  const message = JSON.parse(line)
  if (message.method === 'session/cancel') return void cancelled.add(message.params.sessionId)
  if (message.id === undefined || message.method === undefined) return
  const reply = result => send({ id: message.id, result })
  if (message.method === 'initialize') {
    return reply({
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, promptCapabilities: {} },
      authMethods: [],
      agentInfo: { name: 'Checklist Agent', version: '1.0.0' },
    })
  }
  if (message.method === 'session/new') {
    return reply({ sessionId: 'plan-' + Math.random().toString(36).slice(2) })
  }
  if (message.method === 'session/prompt') {
    return reply(await runTurn(message.params.sessionId))
  }
  send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
})
rl.on('close', () => process.exit(0))
`

describe('agent checklist inline card and turn lifecycle', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let scratch = ''
  let control = ''
  let sessionId = ''
  let phone: Page
  let wide: Page

  const setPhase = (value: 'hold' | 'settle') => writeFile(control, value)
  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)

  async function poll(check: () => Promise<boolean>, what: string): Promise<void> {
    for (let tries = 0; !(await check()); tries++) {
      if (tries > 400) throw new Error(`timed out waiting for ${what}`)
      await new Promise(done => setTimeout(done, 40))
    }
  }

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'latch-plan-e2e-'))
    control = join(scratch, 'phase')
    await setPhase('hold')
    const agentPath = join(scratch, 'checklist-agent.mjs')
    await writeFile(agentPath, agentSource(control))

    host = await startTestHost({ uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web') })
    owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'checklist-agent', name: 'Checklist Agent', command: process.execPath, args: [agentPath] },
    })

    // Enroll browsers before starting an L3 external Harness run.
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
    phone = await enrolledPage(true)
    wide = await enrolledPage(false)

    sessionId = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'checklist-agent', prompt: '并行调研附件与产物支持方案', requestId: randomUUID() },
      })
    ).sessionId
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title: '调研附件与产物方案' } })
    await poll(async () => {
      const current = await detail(sessionId)
      return (current.plan?.length ?? 0) === 5 && current.messages.filter(item => item.subagent).length === 3
    }, 'running subagents and 5-step checklist')
  })

  afterAll(async () => {
    await setPhase('settle').catch(() => {})
    await phone?.context().close()
    await wide?.context().close()
    await browser?.close()
    await host?.close()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  async function enrolledPage(touch: boolean): Promise<Page> {
    const context = await browser.newContext({
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      isMobile: touch,
      hasTouch: touch,
      reducedMotion: 'reduce',
      locale: 'zh-CN',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { name: touch ? '清单手机' : '清单桌面' })
    await connected(page)
    return page
  }

  async function openSession(width: number, height: number, theme: 'light' | 'dark'): Promise<Page> {
    const page = width < 768 ? phone : wide
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme: theme })
    await page.reload()
    await connected(page)
    if (width < 768) {
      const row = page.locator('.phone-list:not([inert])').getByText('调研附件与产物方案', { exact: true })
      if ((await row.count()) > 0 && (await row.isVisible())) await row.click()
    } else {
      await page.keyboard.press('Meta+k')
      const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
      await palette.getByRole('searchbox').fill('调研附件与产物方案')
      await palette
        .getByRole('option', { name: /调研附件与产物方案/u })
        .first()
        .click()
    }
    await page.locator('.plan-card').first().waitFor()
    return page
  }

  it('renders the open inline checklist card with subagent activity across desktop, tablet and phone in light and dark themes', async () => {
    for (const { label, width, height } of [
      { label: 'desktop', width: 1440, height: 900 },
      { label: 'tablet', width: 820, height: 1180 },
      { label: 'phone', width: 390, height: 844 },
    ]) {
      for (const theme of ['light', 'dark'] as const) {
        const page = await openSession(width, height, theme)
        const card = page.locator('.plan-card').first()
        const head = card.locator('.plan-card-head')
        await reachable(head)
        await expect.poll(async () => head.getAttribute('aria-expanded')).toBe('true')
        await card.getByText('梳理 Agent 侧附件与产物的数据链路', { exact: true }).waitFor()
        await card.getByText('3 个子 Agent 运行中', { exact: true }).waitFor()
        await card.getByText('给出可行性结论与分期建议', { exact: true }).waitFor()
        expect(await card.locator('.plan-card-count').textContent()).toBe('0/5')

        if (width < 768) {
          const box = (await head.boundingBox())!
          expect(box.height).toBeGreaterThanOrEqual(44)
        }
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUTPUT}/live-${label}-${theme}.png`, animations: 'disabled' })
      }
    }

    // Keyboard & click toggle on the live card collapses and re-expands cleanly.
    const head = wide.locator('.plan-card-head').first()
    await head.focus()
    await wide.keyboard.press('Enter')
    await expect.poll(async () => head.getAttribute('aria-expanded')).toBe('false')
    await wide.keyboard.press('Enter')
    await expect.poll(async () => head.getAttribute('aria-expanded')).toBe('true')

    // In a scrollable viewport with motion enabled, closing and re-expanding the trailing checklist stays at the bottom
    // with no jump-to-latest pill and no overflow jump from hidden screen-reader labels.
    await wide.emulateMedia({ reducedMotion: 'no-preference' })
    await wide.setViewportSize({ width: 1200, height: 600 })
    await wide.waitForTimeout(150)
    const measureScroll = () =>
      wide.evaluate(() => {
        const transcript = document.querySelector<HTMLElement>('.transcript')!
        const content = document.querySelector<HTMLElement>('.transcript-content')!
        const card = document.querySelector<HTMLElement>('.plan-card')!
        const tr = transcript.getBoundingClientRect()
        const cr = card.getBoundingClientRect()
        return {
          scrollHeight: transcript.scrollHeight,
          contentHeight: Math.round(content.getBoundingClientRect().height),
          distBottom: Math.round(transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop),
          cardTop: Math.round(cr.top - tr.top),
          cardBottom: Math.round(cr.bottom - tr.top),
          viewportHeight: Math.round(tr.height),
          jumpVisible: document.querySelector('.jump-latest') !== null,
        }
      })
    await expect.poll(async () => (await measureScroll()).distBottom).toBeLessThanOrEqual(4)
    expect((await measureScroll()).scrollHeight).toBeGreaterThan((await measureScroll()).viewportHeight)
    await head.click()
    await expect.poll(async () => head.getAttribute('aria-expanded')).toBe('false')
    await wide.waitForTimeout(260)
    const collapsed = await measureScroll()
    expect(collapsed.distBottom).toBeLessThanOrEqual(4)
    expect(collapsed.jumpVisible).toBe(false)

    await head.click()
    await expect.poll(async () => head.getAttribute('aria-expanded')).toBe('true')
    await wide.waitForTimeout(320)
    const reopened = await measureScroll()
    expect(reopened.distBottom).toBeLessThanOrEqual(4)
    expect(reopened.jumpVisible).toBe(false)
    expect(reopened.cardTop).toBeGreaterThanOrEqual(0)
    expect(reopened.cardBottom).toBeLessThanOrEqual(reopened.viewportHeight)
    await wide.emulateMedia({ reducedMotion: 'reduce' })
    await wide.setViewportSize({ width: 1440, height: 900 })
  })

  it('retains the settled checklist on its own turn and folds it once a later plain turn arrives', async () => {
    await setPhase('settle')
    await poll(async () => (await detail(sessionId)).summary.status === 'idle', 'first turn settled')

    const page = await openSession(1440, 900, 'light')
    const firstCard = page.locator('.plan-card').first()
    await expect.poll(async () => firstCard.locator('.plan-card-count').textContent()).toBe('4/5')
    await firstCard.getByText('复用现有鉴权句柄', { exact: true }).waitFor()
    expect(await firstCard.getByText('3 个子 Agent 运行中').count()).toBe(0)
    await page.screenshot({ path: `${OUTPUT}/settled-latest-desktop-light.png`, animations: 'disabled' })

    // Send a plain follow-up turn through the conversation composer that emits no checklist.
    const composer = page.locator('main:not([inert])').getByRole('textbox').first()
    await composer.fill('补充问一下端口配置')
    await page.locator('main:not([inert])').getByRole('button', { name: '发送', exact: true }).click()
    await poll(async () => {
      const current = await detail(sessionId)
      return current.summary.status === 'idle' && current.messages.filter(item => item.role === 'user').length === 2
    }, 'second turn settled')

    // Host clears top-level detail.plan for Turn 2 while retaining Turn 1's turn.plan.
    const afterSecond = await detail(sessionId)
    expect(afterSecond.plan).toBeUndefined()
    expect(afterSecond.messages.filter(item => item.role === 'user')[0]?.turn?.plan).toHaveLength(5)
    expect(afterSecond.messages.filter(item => item.role === 'user')[1]?.turn?.plan).toBeUndefined()

    // Live transition before reload: Turn 1 keeps its already-open checklist without jumping, and Turn 2 has no ghost checklist.
    await page.locator('.turn').nth(1).getByText('无需额外计划，端口配置保持默认即可。').waitFor()
    expect(await page.locator('.plan-card').count()).toBe(1)
    expect(await page.locator('.turn').nth(1).locator('.plan-card').count()).toBe(0)
    expect(await page.locator('.turn').nth(0).locator('.plan-card-head').getAttribute('aria-expanded')).toBe('true')

    await page.reload()
    await connected(page)
    await page.locator('.turn').nth(1).getByText('无需额外计划，端口配置保持默认即可。').waitFor()

    // After reload: only Turn 1 has a plan card (folded by default now that Turn 2 is latest); Turn 2 has no ghost checklist.
    expect(await page.locator('.plan-card').count()).toBe(1)
    expect(await page.locator('.turn').nth(1).locator('.plan-card').count()).toBe(0)
    const historicalHead = page.locator('.turn').nth(0).locator('.plan-card-head')
    await expect.poll(async () => historicalHead.getAttribute('aria-expanded')).toBe('false')
    await historicalHead.click()
    await expect.poll(async () => historicalHead.getAttribute('aria-expanded')).toBe('true')
    await page.locator('.turn').nth(0).getByText('梳理 Agent 侧附件与产物的数据链路', { exact: true }).waitFor()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUTPUT}/multi-turn-expanded-desktop-light.png`, animations: 'disabled' })
  })
})
