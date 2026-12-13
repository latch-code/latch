import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail, TeamAnswer, TeamSummary } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSection, openSessions, openSettings, settleShell } from './helpers/layout.ts'

const OUTPUT = 'test-results/team-presets'
const VIEWS = [
  [1440, 900, 'light'],
  [1440, 900, 'dark'],
  [768, 1024, 'light'],
  [768, 1024, 'dark'],
  [390, 844, 'light'],
  [390, 844, 'dark'],
] as const

describe('team presets: configure once, dispatch by role, loop reuse', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let page: Page
  let state = ''

  const poll = <T>(read: () => T) => expect.poll(read, { timeout: 15_000 })
  const snapshot = () => owner.json<AppSnapshot>('snapshot')
  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)
  const teamOf = async (id: string) => (await owner.json<TeamAnswer>(`teams/${id}`)).team
  const settled = async (id: string) => {
    await vi.waitFor(async () => expect(['idle', 'failed', 'cancelled']).toContain((await detail(id)).summary.status), {
      timeout: 20_000,
    })
  }
  const teamIn = async (id: string, wanted: TeamSummary['state']) => {
    await expect.poll(async () => (await teamOf(id)).state, { timeout: 20_000 }).toBe(wanted)
    return teamOf(id)
  }

  async function captureResponsive(name: string, ready?: (view: Page) => Promise<void>): Promise<void> {
    for (const [width, height, theme] of VIEWS) {
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ colorScheme: theme })
      await settleShell(page)
      if (ready) await ready(page)
      await page.mouse.move(width - 2, 2)
      await page.evaluate(() => document.fonts.ready)
      await settleShell(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUTPUT}/${name}--${width}--${theme}.png`, animations: 'disabled', caret: 'hide' })
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ colorScheme: 'light' })
    await settleShell(page)
  }

  beforeAll(async () => {
    await mkdir(OUTPUT, { recursive: true })
    state = await mkdtemp(join(tmpdir(), 'latch-e2e-team-presets-'))
    host = await startTestHost({ demo: false })
    owner = await host.enroll({ listener: 'unix' })
    for (const [id, name, extraEnv] of [
      ['alpha', 'Alpha', {}],
      ['beta', 'Beta', { FAKE_ACP_CONFIG: 'options', FAKE_ACP_EFFORT_BY_MODEL: '1' }],
    ] as const) {
      await owner.confirmedJson('agents', {
        method: 'POST',
        body: {
          id,
          name,
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_STATE: join(state, `${id}.json`), FAKE_ACP_CAPS: 'load,resume', ...extraEnv },
        },
      })
      const warmup = await owner.confirmedJson<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt: `echo warmup-${id}`, harnessId: id, mode: 'agent' },
      })
      await settled(warmup.sessionId)
    }

    // Create one Personal Agent so the Settings editor can verify dual-track Agent binding.
    await owner.json('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '首席安全官',
        description: '专注审查鉴权、密钥脱敏与输入边界',
        harnessId: 'beta',
        mode: 'agent',
      },
    })

    browser = await chromium.launch(browserLaunchOptions())
    page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => console.error('pageerror', error.stack ?? error.message))
    await enrollBrowser(page, host, { dataScope: 'all' })
    await connected(page)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await host?.close()
    if (state) await rm(state, { recursive: true, force: true })
  })

  it('creates a reusable team preset in 设置 › 团队编制, dispatches by @角色 in 1 click, and saves a running team as preset', async () => {
    // 1. Open 设置 › 团队编制 and create a preset from the 代码多维会诊 template, binding 首席安全官 + thinking/speed.
    const settings = await openSettings(page)
    await openSection(settings, '团队编制')
    await settings.locator('.team-presets-page').waitFor()

    const reviewTemplateCard = settings.locator('.team-preset-card.is-template').filter({ hasText: '代码多维会诊' })
    await reviewTemplateCard.getByRole('button', { name: '以此创建', exact: true }).click()

    const editor = settings.locator('form.team-preset-editor')
    await editor.waitFor()
    const nameInput = editor.getByLabel('编制名称')
    await nameInput.fill('双路核心会诊')

    // Bind the second role (@安全边界) to our Personal Agent 首席安全官.
    const secondRoleCard = editor.locator('.team-preset-role-card').nth(1)
    await secondRoleCard.locator('.team-role-bind-btn').click()
    await page.getByRole('menuitemradio', { name: /首席安全官/u }).click()
    await poll(() => secondRoleCard.locator('.team-role-bind-btn').innerText()).toContain('首席安全官')

    await captureResponsive('settings-editor', async () => {
      await openSettings(page)
      await settings.locator('form.team-preset-editor').waitFor()
    })

    await editor.getByRole('button', { name: '创建编制', exact: true }).click()
    const savedCard = settings.locator('.team-preset-card:not(.is-template)').filter({ hasText: '双路核心会诊' })
    await savedCard.waitFor()
    expect(await savedCard.innerText()).toContain('@正确性')
    expect(await savedCard.innerText()).toContain('@安全边界')
    expect(await savedCard.innerText()).toContain('最高思考')

    await captureResponsive('settings-list', async () => {
      await openSettings(page)
      await settings.locator('.team-presets-page').waitFor()
    })

    await openSessions(page)

    // 2. Enter Code Team start mode, select 双路核心会诊 in 1 click, and dispatch via @角色 directives in the single prompt box.
    await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first().click()
    const modeBtn = page.getByRole('button', { name: /^模式：/u }).filter({ visible: true })
    await modeBtn.click()
    await page.getByRole('menuitemradio', { name: /^团队/u }).click()

    const startForm = page.locator('form.team-start-box')
    await startForm.waitFor()
    const presetPill = startForm.locator('.team-preset-pill').filter({ hasText: '双路核心会诊' })
    await presetPill.waitFor()
    await presetPill.click()
    expect(await presetPill.getAttribute('aria-pressed')).toBe('true')

    // Role mention chips appear automatically below the main input box.
    const roleMentions = startForm.locator('.team-role-mentions')
    await roleMentions.waitFor()
    expect(await roleMentions.innerText()).toContain('正确性')
    expect(await roleMentions.innerText()).toContain('安全边界')

    await captureResponsive('composer-preset', async () => {
      if (!(await startForm.isVisible())) {
        await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first().click()
        await startForm.waitFor()
      }
    })

    // Address @正确性 and @安全边界 directly in the single main prompt box (leaving @测试体验 unaddressed so only 2 roles run!).
    const leadInput = startForm.getByRole('textbox', { name: '要做的事', exact: true })
    await leadInput.fill('echo 会诊登录鉴权 @正确性 echo 状态机核对通过 @安全边界 echo 凭据边界核对通过')
    await startForm.getByRole('button', { name: '开始', exact: true }).click()

    // 3. Verify the Team Card shows `编制 · 双路核心会诊`, launches only the 2 addressed roles, and returns cleanly.
    await poll(async () => (await snapshot()).teams?.length ?? 0).toBe(1)
    const launchedTeam = (await snapshot()).teams![0]!
    expect(launchedTeam.presetName).toBe('双路核心会诊')
    expect(launchedTeam.members.map(m => m.name)).toEqual(['正确性', '安全边界'])

    const card = page.locator(`.team-card[data-team="${launchedTeam.id}"]`)
    await card.waitFor()
    await poll(() => card.locator('.team-preset-tag').innerText()).toBe('编制 · 双路核心会诊')
    await teamIn(launchedTeam.id, 'returned')
    await settled(launchedTeam.leadSessionId)

    await captureResponsive('team-card-returned', async () => {
      await card.waitFor()
      await card.evaluate(node => node.scrollIntoView({ block: 'center' }))
    })

    // 4. Save the completed 2-member team card as a new reusable preset via `⋯ › 存为团队编制…`.
    await card.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '存为团队编制…', exact: true }).click()
    const saveDialog = page.getByRole('dialog', { name: '存为团队编制', exact: true })
    await saveDialog.waitFor()
    await saveDialog.getByLabel('编制名称').fill('双人快速会诊')
    await saveDialog.getByRole('button', { name: '保存编制', exact: true }).click()

    await poll(async () => (await snapshot()).teamPresets?.map(p => p.name) ?? []).toEqual(['双路核心会诊', '双人快速会诊'])
  }, 180_000)
})
