import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TEAM_RETURN_HEADING, type AppSnapshot, type CustomAgent, type TaskDetail, type TeamSummary } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, reachable, settleShell } from './helpers/layout.ts'

const OUTPUT = join('test-results', 'team-auto')
const CODE = '检查桌面端和手机端的交付'
const PERSONAL = '核对文档并检查界面'
const FOLLOWUP = '再分别核对一次'
const REVIEW = '只起草供人工确认的名单'
const PRIVATE_CODE = '私有 Code 会话里的检查'
const GOALS = [CODE, PERSONAL, FOLLOWUP, REVIEW, PRIVATE_CODE]
const SPECIALIST_INSTRUCTIONS = '验收夹具中按《编辑检查单》核对标点。'
const WRITE_REVIEW = '请将检查结论写进 review.md。'

let specialistRuns = 0
const model: HarnessPlugin = {
  id: 'team-auto-model',
  name: 'Team fixture',
  version: '1',
  description: 'Local scripted model.',
  activate(context) {
    context.registerProvider({
      id: 'team-auto-model',
      name: 'Team fixture',
      model: 'test',
      async *stream({ messages, tools }) {
        const last = messages.at(-1)
        const goal =
          last?.role === 'user' && !last.content.includes(TEAM_RETURN_HEADING) ? GOALS.find(goal => last.content.includes(goal)) : undefined
        if (goal && tools.some(tool => tool.name === 'propose_todos')) {
          yield {
            type: 'tool-call',
            call: {
              id: randomUUID(),
              name: 'propose_todos',
              arguments: {
                goal: '模型拟定的任务标题',
                items: [
                  {
                    name: '编辑',
                    title: '检查文档',
                    prompt: goal === PRIVATE_CODE || goal === FOLLOWUP ? `核对文档的标点。${WRITE_REVIEW}` : '核对文档的标点。',
                    ...(goal === PERSONAL || goal === PRIVATE_CODE ? { specialist: 's1' } : {}),
                  },
                  { name: '评审', title: '检查界面', prompt: '核对界面的操作。', ...(goal === FOLLOWUP ? { after: ['编辑'] } : {}) },
                ],
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (
          last?.role === 'user'
          && last.content.includes('核对文档的标点。')
          && messages.some(message => message.content.includes(SPECIALIST_INSTRUCTIONS))
        )
          specialistRuns++
        if (last?.role === 'user' && last.content.includes(WRITE_REVIEW) && !last.content.includes(TEAM_RETURN_HEADING)) {
          yield {
            type: 'tool-call',
            call: { id: randomUUID(), name: 'write_file', arguments: { path: 'review.md', content: '检查完成。\n' } },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield { type: 'text', text: '已完成核对。' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}

let host: TestHost
let owner: TestDevice
let browser: Browser
let page: Page
let editor: CustomAgent
const snapshot = () => owner.json<AppSnapshot>('snapshot')
const teamFor = async (goal: string): Promise<TeamSummary | undefined> => (await snapshot()).teams?.find(team => team.goal === goal)
const panel = () => page.getByRole('dialog', { name: '让 Agent 自行组队', exact: true })
const autoAction = () => page.getByRole('button', { name: '让 Agent 自行组队', exact: true }).filter({ visible: true })
const authorizedSend = (scope: Page | Locator) => scope.getByRole('button', { name: '组队并发送', exact: true })
const consent = (scope: Page | Locator) => scope.getByText(/^仅授权这一次任务/u)
const allowEdits = (scope: Page | Locator) => scope.getByRole('checkbox', { name: '允许常规项目编辑', exact: true })

async function screenshots(name: string, ready: () => Promise<Locator>): Promise<void> {
  for (const width of [1440, 820, 390]) {
    if (await panel().isVisible()) {
      await page.keyboard.press('Escape')
      await panel().waitFor({ state: 'hidden' })
    }
    await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 })
    await settleShell(page)
    const target = await ready()
    await reachable(target)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.mouse.move(0, 0)
      await page.evaluate(() => document.fonts.ready)
      await settleShell(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUTPUT, `${name}--${width}--${colorScheme}.png`), animations: 'disabled', caret: 'hide' })
    }
  }
  if (await panel().isVisible()) {
    await page.keyboard.press('Escape')
    await panel().waitFor({ state: 'hidden' })
  }
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.emulateMedia({ colorScheme: 'light' })
  await settleShell(page)
}

async function seesResults(goal: string, leadId: string) {
  await expect
    .poll(
      async () => {
        const team = await teamFor(goal)
        const detail = await owner.json<TaskDetail>(`tasks/${leadId}`)
        if (!team)
          return detail.messages
            .map(message => message.text)
            .filter(Boolean)
            .join(' / ')
        return [team.state, detail.summary.status]
      },
      { timeout: 20_000 },
    )
    .toEqual(['returned', 'idle'])
  const team = (await teamFor(goal))!
  expect(team.members.map(member => member.title)).toEqual(['检查文档', '检查界面'])
  expect(team.members.map(member => member.harnessId)).toEqual(['standard', 'standard'])
  const card = page.locator(`.team-card[data-team="${team.id}"]`)
  await card.getByText('已交回', { exact: true }).waitFor()
  return team
}

beforeAll(async () => {
  await mkdir(OUTPUT, { recursive: true })
  host = await startTestHost({
    demo: false,
    plugins: [model],
    providerId: 'team-auto-model',
    sessionFolders: true,
    hostName: '团队测试电脑',
  })
  owner = await host.enroll({ listener: 'unix' })
  const base = { harnessId: 'standard', mode: 'agent', skills: [] }
  const lead = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { ...base, requestId: randomUUID(), name: '带队助手', description: '安排交付', instructions: '' },
  })
  await owner.json(`custom-agents/${lead.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: lead.revision, canDispatchCode: true },
  })
  editor = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { ...base, requestId: randomUUID(), name: '文字编辑', description: '核对标点', instructions: SPECIALIST_INSTRUCTIONS },
  })
  browser = await chromium.launch(browserLaunchOptions())
  page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
  page.setDefaultTimeout(10_000)
  await enrollBrowser(page, host, { name: '团队夹具' })
  const device = host.host.security.devices.list().find(item => item.name === '团队夹具')!
  await owner.confirmedJson(`devices/${device.id}`, { method: 'PATCH', body: { dataScope: 'all' } })
  await page.reload()
  await connected(page)
})

afterAll(async () => {
  await browser?.close()
  await host?.close()
})

it('Code starts a real team only when the person authorizes this task; the roster review remains available', async () => {
  await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first().click()
  await page
    .getByRole('button', { name: /^模式：/u })
    .filter({ visible: true })
    .click()
  await page.getByRole('menuitemradio', { name: /^团队/u }).click()
  const form = page.locator('form.team-start-box')
  await form
    .locator('.team-start-lead-row')
    .getByRole('button', { name: /选择 Harness|Harness/u })
    .first()
    .click()
  await page
    .getByRole('menuitemradio', { name: /Latch 内置/u })
    .first()
    .click()
  const defaultReview = form.getByRole('radio', { name: '带队起草', exact: true })
  expect(await defaultReview.getAttribute('aria-checked')).toBe('true')
  await form.getByRole('radio', { name: '自行组队', exact: true }).click()
  await form.getByRole('textbox', { name: '要做的事', exact: true }).fill(CODE)
  expect(await teamFor(CODE)).toBeUndefined()
  await screenshots('code-authorize', async () => {
    await consent(form).waitFor()
    expect(await allowEdits(form).isChecked()).toBe(false)
    return authorizedSend(form)
  })
  await allowEdits(form).check()
  await page.route(
    '**/link/api/teams',
    async route => {
      const response = await route.fetch()
      if (!response.ok()) return route.fulfill({ response })
      await route.abort('failed')
    },
    { times: 1 },
  )
  const nextStart = () =>
    page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/link/api/teams')
  const sent = nextStart()
  await authorizedSend(form).click()
  const original = (await sent).postDataJSON()
  expect(original).toMatchObject({ autoTeam: true, autoTeamEdits: true, lead: { prompt: CODE } })
  const retry = form.getByRole('button', { name: '重试', exact: true })
  await retry.waitFor()
  expect(await allowEdits(form).isChecked()).toBe(true)
  expect(await allowEdits(form).isDisabled()).toBe(true)
  const resent = nextStart()
  await retry.click()
  const request = await resent
  expect(request.postDataJSON()).toEqual(original)
  const response = (await request.response())!
  expect(response.ok(), await response.text()).toBe(true)
  const { leadSessionId } = (await response.json()) as { leadSessionId: string }
  await seesResults(CODE, leadSessionId)
  expect((await snapshot()).teams?.filter(team => team.goal === CODE)).toHaveLength(1)

  const composer = page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true })
  await composer.fill(REVIEW)
  await page.getByRole('button', { name: '用团队分工', exact: true }).filter({ visible: true }).click()
  const team = page.getByRole('dialog', { name: '团队分工', exact: true })
  await team.getByRole('radio', { name: '自行组队', exact: true }).click()
  expect(await team.getByText('借用 Agent 指令', { exact: true }).count()).toBe(0)
  await team.getByRole('radio', { name: '带队起草', exact: true }).click()
  await team.getByRole('button', { name: '让带队起草名单', exact: true }).click()
  await page.getByRole('region', { name: '团队名单（草稿）', exact: true }).waitFor()
  expect(await teamFor(REVIEW)).toBeUndefined()
})

it('a personal first message borrows only selected instructions, and a follow-up has its own authorization', async () => {
  await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).click()
  const agents = page.getByRole('navigation', { name: '我的 Agent', exact: true }).filter({ visible: true })
  await agents.getByRole('button', { name: /^带队助手/u }).click()
  await page.getByRole('textbox', { name: '给带队助手发消息', exact: true }).fill(PERSONAL)
  await screenshots('personal-authorize', async () => {
    if (!(await panel().isVisible())) await autoAction().click()
    await consent(panel()).waitFor()
    expect(await allowEdits(panel()).isChecked()).toBe(false)
    await allowEdits(panel()).check()
    if (!(await panel().getByRole('checkbox', { name: '文字编辑', exact: true }).isVisible()))
      await panel().getByText('借用 Agent 指令', { exact: true }).click()
    return authorizedSend(panel())
  })
  if (!(await panel().isVisible())) await autoAction().click()
  if (!(await panel().getByRole('checkbox', { name: '文字编辑', exact: true }).isVisible()))
    await panel().getByText('借用 Agent 指令', { exact: true }).click()
  const checked = panel().getByRole('checkbox', { name: '文字编辑', exact: true })
  expect(await checked.isChecked()).toBe(false)
  expect(await panel().getByRole('checkbox', { name: '带队助手', exact: true }).count()).toBe(0)
  await checked.check()
  expect(await allowEdits(panel()).isChecked()).toBe(false)
  await allowEdits(panel()).check()
  await panel()
    .getByRole('button', { name: /^验收要求/u })
    .click()
  await panel().getByRole('textbox', { name: '验收要求', exact: true }).fill('检查完成后说明各做了什么。')
  const sent = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === '/link/api/tasks')
  await authorizedSend(panel()).click()
  const request = await sent
  expect(request.postDataJSON()).toMatchObject({
    prompt: PERSONAL,
    autoTeam: true,
    autoTeamAgents: [editor.id],
    autoTeamEdits: true,
    acceptance: '检查完成后说明各做了什么。',
  })
  const firstResponse = (await request.response())!
  expect(firstResponse.ok(), await firstResponse.text()).toBe(true)
  const { sessionId } = (await firstResponse.json()) as { sessionId: string }
  const first = await seesResults(PERSONAL, sessionId)
  expect(specialistRuns).toBe(1)
  expect(first.members[0]?.name).toBe('文字编辑')
  await page.locator(`.team-card[data-team="${first.id}"]`).getByText('文字编辑', { exact: true }).waitFor()
  await page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true }).fill(FOLLOWUP)
  await autoAction().click()
  await panel().getByText('借用 Agent 指令', { exact: true }).click()
  expect(await panel().getByRole('checkbox', { name: '文字编辑', exact: true }).isChecked()).toBe(false)
  expect(await allowEdits(panel()).isChecked()).toBe(false)
  const later = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/prompt'))
  const reply = page.waitForResponse(
    response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/prompt'),
  )
  await authorizedSend(panel()).click()
  expect((await later).postDataJSON()).toMatchObject({ prompt: FOLLOWUP, autoTeam: true })
  expect((await later).postDataJSON()).not.toHaveProperty('autoTeamAgents')
  expect((await later).postDataJSON()).not.toHaveProperty('autoTeamEdits')
  const response = await reply
  expect(response.ok(), await response.text()).toBe(true)
  const readDetail = () => owner.json<TaskDetail>(`tasks/${first.leadSessionId}`)
  await expect.poll(async () => (await readDetail()).messages.findLast(message => message.role === 'user')?.text).toBe(FOLLOWUP)
  // The second team has no edit grant. The reviewer waits for the editor's real approval in its own session.
  await expect
    .poll(async () => (await teamFor(FOLLOWUP))?.members.map(member => member.state), { timeout: 20_000 })
    .toEqual(['waiting', 'queued'])
  const pending = (await teamFor(FOLLOWUP))!
  const pendingId = pending.members[0]!.sessionId!
  const approval = (await snapshot()).approvals.find(row => row.sessionId === pendingId)!
  const currentMember = page.locator(`.handoff-delegated [data-delegated-session="${pendingId}"]`)
  await currentMember.waitFor()
  await currentMember.click()
  await page.locator(`[data-approval-id="${approval.id}"]`).filter({ visible: true }).first().waitFor()
  await page.locator('[data-project-return]').click()
  await expect.poll(() => currentMember.evaluate(node => node === document.activeElement)).toBe(true)
  await page
    .getByRole('radiogroup', { name: '视图切换' })
    .getByRole('radio', { name: /^主页/u })
    .click()
  const overview = page.locator(`[data-agent-workbench] [data-delegated-session="${pendingId}"]`)
  await overview.waitFor()
  expect(await overview.innerText()).toContain('编辑')
  await overview.click()
  await page.locator('[data-project-return]').click()
  await expect.poll(() => overview.evaluate(node => node === document.activeElement)).toBe(true)
  const tasks = page
    .getByRole('radiogroup', { name: '视图切换' })
    .getByRole('radio', { name: /^任务/u })
    .filter({ visible: true })
  await tasks.click()
  const workbench = page.locator('[data-agent-workbench]')
  await workbench.getByRole('button', { name: '分工与咨询', exact: true }).click()
  const pendingTeam = workbench.locator(`[data-agent-team="${pending.id}"]`)
  const waiting = pendingTeam.locator(`[data-agent-session="${pendingId}"]`)
  await waiting.getByText('待审批', { exact: true }).waitFor()
  await pendingTeam.getByText('已结束 0/2', { exact: true }).waitFor()
  await pendingTeam.getByText('等「编辑」', { exact: true }).waitFor()
  expect(await pendingTeam.locator('[data-state="queued"] button').count()).toBe(0)
  await screenshots('agent-team-waiting', async () => {
    await waiting.scrollIntoViewIfNeeded()
    return waiting
  })
  await waiting.click()
  const approve = page
    .locator(`[data-approval-id="${approval.id}"]`)
    .filter({ visible: true })
    .getByRole('button', { name: '允许', exact: true })
  await approve.click()
  await page.locator('[data-project-return]').click()
  await expect.poll(() => waiting.evaluate(node => node === document.activeElement)).toBe(true)
  await pendingTeam.locator(`[data-agent-session="${first.leadSessionId}"]`).click()
  await seesResults(FOLLOWUP, first.leadSessionId)
  expect((await readDetail()).messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(
    expect.arrayContaining([PERSONAL, FOLLOWUP]),
  )
  expect(specialistRuns).toBe(1)
  await tasks.click()
  await workbench.getByRole('button', { name: '分工与咨询', exact: true }).click()
  const team = workbench.locator(`[data-agent-team="${first.id}"]`)
  const memberId = first.members[0]!.sessionId!
  const member = team.locator(`[data-agent-session="${memberId}"]`)
  await team.getByText('已结束 2/2', { exact: true }).waitFor()
  expect(await member.count()).toBe(0)
  await team.getByRole('button', { expanded: false }).click()
  await member.waitFor()
  await member.getByText('已完成核对。', { exact: true }).waitFor()
  expect(await workbench.locator('[data-agent-team]').count()).toBe(2)
  expect(await member.textContent()).toContain('文字编辑')
  await screenshots('agent-team', async () => {
    await member.scrollIntoViewIfNeeded()
    return member
  })
  const memberReply = (await owner.json<TaskDetail>(`tasks/${memberId}`)).messages.at(-1)!
  await member.click()
  await page.locator(`.transcript [data-message-id="${memberReply.id}"]`).waitFor()
  await page.locator('[data-project-return]').click()
  await expect.poll(() => member.evaluate(node => node === document.activeElement)).toBe(true)
  await team.locator(`[data-agent-session="${first.leadSessionId}"]`).click()
  await page.locator(`.team-card[data-team="${first.id}"]`).waitFor()
})

it('borrows instructions and allows a real project edit in a private Code session', async () => {
  // A Code session that names no Agent carries nothing of any Agent and is not private. A private Code session comes
  // from a private source: this one is forked from an Agent's own chat, so it is private and belongs to no Agent.
  const solo = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      harnessId: 'standard',
      mode: 'agent',
      skills: [],
      requestId: randomUUID(),
      name: '私密来源',
      description: '私有对话',
    },
  })
  const chat = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), customAgentId: solo.id, prompt: '记录此会话的入口' },
  })
  await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${chat.sessionId}`)).summary.status).toBe('idle')
  const source = await owner.json<TaskDetail>(`tasks/${chat.sessionId}`)
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      harnessId: 'standard',
      mode: 'agent',
      workspaceId: 'default',
      prompt: '记录此会话的入口',
      forkOf: { taskId: chat.sessionId, upToMessageId: source.messages.at(-1)!.id },
    },
  })
  const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
  await expect.poll(async () => (await detail()).summary).toMatchObject({ status: 'idle', agentPrivate: true })
  expect((await detail()).summary.agent).toBeUndefined()
  await page.getByRole('radio', { name: '项目与代码', exact: true }).filter({ visible: true }).click()
  await openSession(page, sessionId)
  await page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true }).fill(PRIVATE_CODE)
  await page.getByRole('button', { name: '用团队分工', exact: true }).filter({ visible: true }).click()
  const team = page.getByRole('dialog', { name: '团队分工', exact: true })
  await team.getByRole('radio', { name: '自行组队', exact: true }).click()
  await team.getByText('借用 Agent 指令', { exact: true }).click()
  await team.getByRole('checkbox', { name: '文字编辑', exact: true }).check()
  expect(await allowEdits(team).isChecked()).toBe(false)
  await allowEdits(team).check()
  const sent = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/prompt'))
  await authorizedSend(team).click()
  expect((await sent).postDataJSON()).toMatchObject({
    prompt: PRIVATE_CODE,
    autoTeam: true,
    autoTeamAgents: [editor.id],
    autoTeamEdits: true,
  })
  const finished = await seesResults(PRIVATE_CODE, sessionId)
  const edited = finished.members[0]!
  expect(edited).toMatchObject({ name: '文字编辑', state: 'done' })
  const worker = await owner.json<TaskDetail>(`tasks/${edited.sessionId}`)
  expect(await readFile(join(worker.summary.cwd!, 'review.md'), 'utf8')).toBe('检查完成。\n')
})

it('offers 自行组队 on capable ACP Harnesses in both Code and 我的 Agent while keeping 允许常规项目编辑 scoped to Latch 内置', async () => {
  await owner.confirmedJson('agents', {
    body: {
      id: 'acp-auto-ui',
      name: 'Fake ACP Lead',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_MCP: 'dsh' },
    },
  })
  const acpAgent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { requestId: randomUUID(), name: '外部统筹', description: '使用 ACP 带队', harnessId: 'acp-auto-ui', mode: 'agent', skills: [] },
  })
  await owner.json(`custom-agents/${acpAgent.id}`, {
    method: 'PATCH',
    body: { requestId: randomUUID(), baseRevision: acpAgent.revision, canDispatchCode: true },
  })

  await page.reload()
  await connected(page)

  // 1. Code › 团队 composer with ACP Harness selected
  await page.getByRole('radio', { name: '项目与代码', exact: true }).filter({ visible: true }).click()
  await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first().click()
  await page
    .getByRole('button', { name: /^模式：/u })
    .filter({ visible: true })
    .click()
  await page.getByRole('menuitemradio', { name: /^团队/u }).click()
  const form = page.locator('form.team-start-box')
  await form
    .locator('.team-start-lead-row')
    .getByRole('button', { name: /选择 Harness|Harness/u })
    .first()
    .click()
  await page
    .getByRole('menuitemradio', { name: /Fake ACP Lead/u })
    .first()
    .click()
  await form.getByRole('radio', { name: '自行组队', exact: true }).click()
  expect(await form.getByRole('radio', { name: '自行组队', exact: true }).getAttribute('aria-checked')).toBe('true')
  await consent(form).waitFor()
  expect(await allowEdits(form).count()).toBe(0)

  // 2. 我的 Agent with ACP Personal Agent (`canDispatchCode: true`)
  await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).click()
  const agents = page.getByRole('navigation', { name: '我的 Agent', exact: true }).filter({ visible: true })
  await agents.getByRole('button', { name: /^外部统筹/u }).click()
  await page.getByRole('textbox', { name: '给外部统筹发消息', exact: true }).fill('用外部 Harness 自行组队')
  await autoAction().click()
  await consent(panel()).waitFor()
  expect(await allowEdits(panel()).count()).toBe(0)
  await page.keyboard.press('Escape')
  await panel().waitFor({ state: 'hidden' })
})
