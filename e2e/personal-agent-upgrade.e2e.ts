import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type {
  AgentMention,
  AppSnapshot,
  CustomAgent,
  CustomAgentList,
  CustomAgentPatch,
  QuestionSubmission,
  TaskDetail,
  TeamPreset,
  WorkspaceInfo,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { recordClipboardWrites } from './helpers/clipboard.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openHomeMore, openProfileSchedules, reachable, settleShell } from './helpers/layout.ts'
import { promptValue, setPromptSelection } from './helpers/prompt.ts'
import { visualContext, VISUAL_TIME, type VisualViewport } from './helpers/visual.ts'

const exec = promisify(execFile)
const OUT = 'test-results/personal-agent-upgrade-ui'
const firstReport = '已修复重试定时器，补充了超时重试的回归用例。'
const retryCheck = '验证超时后只重试一次，附上测试记录。'
const returnedReply = '代码会话报告已修复，但工作树里没有改动。建议先核对补丁和测试记录。'
const approvalPrompt = '请发布到预览环境。'
const followUpReport = '已核对预览环境的重试参数。'
const reviewPrompt = '帮我派发一个检查支付重试逻辑的任务。'
const reviewGoal = '核对支付重试逻辑，列出缺失的回归用例。'
const teamPrompt = '请让支付验证团队一起检查重试逻辑。'
const batches = [
  { prompt: '请检查支付服务的发布准备。', tasks: ['核对支付回调签名', '验证订单超时重试', '整理发版记录'] },
  { prompt: '再检查退款和对账流程。', tasks: ['验证退款幂等性', '核查对账数据', '汇总异常日志'] },
] as const

async function capture(page: Page, name: string) {
  await page.mouse.move(0, 0)
  await page.evaluate(async () => {
    await document.fonts.ready
  })
  await settleShell(page)
  await noHorizontalOverflow(page)
  await page.screenshot({ path: join(OUT, `${name}.png`), animations: 'disabled' })
}

async function openProfile(page: Page, name: string) {
  const label = `${name} 的资料`
  const trigger = page.locator('.topbar').getByRole('button', { name: label, exact: true })
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click()
  return page.getByRole('region', { name: label, exact: true })
}

async function paymentProject(root: string, owner: TestDevice) {
  const repoDir = join(root, 'payments-service')
  await exec('git', ['init', '-b', 'main', repoDir])
  await exec('git', ['-C', repoDir, 'config', 'user.email', 'ui@example.com'])
  await exec('git', ['-C', repoDir, 'config', 'user.name', 'UI Check'])
  await writeFile(join(repoDir, 'index.ts'), 'export const retry = 3\n')
  await exec('git', ['-C', repoDir, 'add', '.'])
  await exec('git', ['-C', repoDir, 'commit', '-m', 'init'])

  expect((await owner.addFolders({ paths: [repoDir], name: 'payments-service' })).status).toBeLessThan(300)
  const projectId = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(
    item => item.name === 'payments-service',
  )!.id

  return { projectId, repoDir }
}

async function openDispatchReview(
  browser: Browser,
  viewport: VisualViewport,
  host: TestHost,
  owner: TestDevice,
  agent: CustomAgent,
  name: string,
) {
  const context = await visualContext(browser, viewport)
  const page = await context.newPage()
  await enrollBrowser(page, host, { name })
  const deviceId = host.host.security.devices.list().find(device => device.name === name)!.id
  await owner.confirmedJson(`devices/${deviceId}`, { method: 'PATCH', body: { dataScope: 'all' } })
  await page.reload()
  await connected(page)
  if (viewport.name === 'desktop') await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
  else
    await page
      .getByRole('navigation', { name: viewport.name === 'phone' ? '主导航' : '工作台导航', exact: true })
      .getByRole('button', { name: 'Agent 与聊天室', exact: true })
      .click()
  await page.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).click()
  const card = page.locator('.workspace .question-card:not([data-arming])').filter({ visible: true })
  return { context, page, card }
}

const plugin: HarnessPlugin = {
  id: 'ui-check-plugin',
  name: 'UI check fixture',
  version: '1',
  description: '',
  activate(ctx) {
    ctx.registerProvider({
      id: 'ui-check-model',
      name: 'UI check fixture',
      model: 'fixture',
      async *stream({ messages }) {
        const last = messages.at(-1)
        const lastUser = messages.findLast(item => item.role === 'user')?.content ?? ''
        if (lastUser === reviewPrompt || lastUser === teamPrompt) {
          if (last?.role === 'user') {
            yield {
              type: 'tool-call',
              call:
                lastUser === reviewPrompt
                  ? { id: randomUUID(), name: 'start_code_session', arguments: { projectId: 'default', requirements: reviewGoal } }
                  : {
                      id: randomUUID(),
                      name: 'start_team_preset',
                      arguments: {
                        presetId: '支付验证',
                        projectId: 'default',
                        goal: reviewGoal,
                        tasks: [
                          { role: '开发', prompt: '核对支付重试逻辑' },
                          { role: '测试', prompt: '补充重试用例' },
                        ],
                      },
                    },
            }
            yield { type: 'finish', reason: 'tool-calls' }
          } else {
            yield { type: 'text', text: '已按你的选择处理这次派发。' }
            yield { type: 'finish', reason: 'stop' }
          }
          return
        }
        const batch = batches.find(item => lastUser === item.prompt)
        if (batch && last?.role === 'user') {
          for (const [index, title] of batch.tasks.entries()) {
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'start_code_session',
                arguments: { projectId: 'default', requirements: index < 2 ? `${title}\nneed-approval` : title, returnScope: 'none' },
              },
            }
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        const start = last?.role === 'user' ? /^在 ([A-Za-z0-9_-]+) 派出：(.+)$/su.exec(lastUser) : null
        if (start) {
          yield {
            type: 'tool-call',
            call: {
              id: randomUUID(),
              name: 'start_code_session',
              arguments: { projectId: start[1]!, requirements: start[2]!, returnScope: 'none' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        const dispatchMatch = last?.role === 'user' ? /请在项目 ([A-Za-z0-9_-]+) 内修复支付超时重试。/u.exec(lastUser) : null
        if (dispatchMatch) {
          const projectId = dispatchMatch[1]!
          yield {
            type: 'tool-call',
            call: {
              id: 'call_dispatch_1',
              name: 'start_code_session',
              arguments: {
                projectId,
                requirements: '修复重试幂等与超时告警：在独立工作树定位重试风暴并补齐单测。',
                acceptance: retryCheck,
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        const followUp = last?.role === 'user' ? /follow-up:([A-Za-z0-9_-]+)/u.exec(lastUser) : null
        if (followUp) {
          yield {
            type: 'tool-call',
            call: {
              id: 'call_continue_1',
              name: 'continue_code_session',
              arguments: { sessionId: followUp[1]!, requirements: '核对预览环境的重试参数。' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        const review = lastUser.includes('核对预览环境的重试参数。') && !lastUser.includes(followUpReport)
        if (last?.role === 'user' && (lastUser === approvalPrompt || lastUser.includes('need-approval') || review)) {
          yield {
            type: 'tool-call',
            call: {
              id: 'call_approval_1',
              name: 'ui_gate_tool',
              arguments: { command: 'deploy preview' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        const reply = batch
          ? '已派出三条代码会话。'
          : review
            ? followUpReport
            : lastUser.includes('请在项目 ') && lastUser.includes('内修复支付超时重试。')
              ? '已派给代码会话，交回后我会核对结果。'
              : lastUser.includes(firstReport)
                ? returnedReply
                : firstReport
        yield { type: 'text', text: reply }
        yield { type: 'finish', reason: 'stop' }
      },
    })
    ctx.registerTool({
      name: 'ui_gate_tool',
      description: 'Requires approval',
      requiresApproval: true,
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      async execute() {
        return { text: 'ok' }
      },
    })
  },
}

it('renders delegated worktree Code tasks, Code-space jump, L3 interval schedule controls, and phone inline decisions across light and dark viewports', async () => {
  await mkdir(OUT, { recursive: true })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pa-ui-')))
  let now = VISUAL_TIME
  const host = await startTestHost({
    hostName: '工作 Mac',
    now: () => now,
    clock: () => now,
    demo: false,
    providerId: 'ui-check-model',
    plugins: [plugin],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { projectId, repoDir } = await paymentProject(root, owner)

    let coordinator = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '研发总管',
        description: '统筹需求与分派工作树任务',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
      },
    })
    coordinator = await owner.json<CustomAgent>(`custom-agents/${coordinator.id}`, {
      method: 'PATCH',
      body: {
        requestId: randomUUID(),
        baseRevision: coordinator.revision,
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' },
      } satisfies CustomAgentPatch,
    })

    const coordChat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: coordinator.id, mode: 'agent', prompt: `请在项目 ${projectId} 内修复支付超时重试。` },
    })
    const dispatch = async () =>
      (await owner.json<AppSnapshot>('snapshot')).handoffs?.find(item => item.sourceSessionId === coordChat.sessionId)
    await expect.poll(dispatch, { timeout: 15_000 }).toMatchObject({
      status: 'returned',
      agentDispatched: true,
      agentDelivery: { state: 'sent' },
    })
    const firstDispatch = (await dispatch())!
    const codeId = firstDispatch.targetSessionId!
    const code = await owner.json<TaskDetail>(`tasks/${codeId}`)
    expect(code.summary.worktree?.branch).toBeTruthy()
    const chat = () => owner.json<TaskDetail>(`tasks/${coordChat.sessionId}`)
    await expect.poll(async () => (await chat()).summary.status).toBe('idle')
    const original = await chat()
    // The Host clock is fixed. A running preview at the very same millisecond must still yield to the final reply.
    expect(original.messages.at(-1)?.text).toBe(returnedReply)
    await expect
      .poll(async () => {
        const slot = (await owner.json<AppSnapshot>('snapshot')).agentChats?.[coordinator.id]
        return slot?.state === 'ready' ? slot.lastMessage : undefined
      })
      .toMatchObject({ role: 'assistant', preview: returnedReply })
    // The daily overview links the exact return without preloading any evidence or opening a project.
    const daily = await visualContext(browser, { name: 'desktop', width: 1440, height: 900, touch: false })
    const overview = await daily.newPage()
    await enrollBrowser(overview, host, { name: 'daily-review' })
    const reviewer = host.host.security.devices.list().find(device => device.name === 'daily-review')!
    await owner.confirmedJson(`devices/${reviewer.id}`, { method: 'PATCH', body: { dataScope: 'all' } })
    await overview.reload()
    await connected(overview)
    let evidenceReads = 0
    overview.on('request', request => {
      if (new URL(request.url()).pathname.endsWith(`/handoffs/${firstDispatch.id}`)) evidenceReads++
    })
    await overview.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await overview.getByRole('button', { name: '总览', exact: true }).first().click()
    await openHomeMore(overview.locator('.agents-home'))
    const dailyRow = overview.locator('.agent-chat-return')
    const showReport = dailyRow.getByRole('button', { name: /核对结果/u })
    const report = dailyRow.getByRole('group', { name: '交回的结果', exact: true })
    await reachable(showReport)
    expect(await overview.locator('.agents-home').innerText()).not.toContain('start code session')
    expect(await dailyRow.innerText()).toContain(coordinator.name)
    expect(await report.count()).toBe(0)
    expect(evidenceReads).toBe(0)
    await showReport.press('Enter')
    await report.getByText(firstReport, { exact: false }).waitFor()
    expect(evidenceReads).toBe(1)
    expect(await report.getAttribute('data-handoff-id')).toBe(firstDispatch.id)
    await report.getByText(retryCheck, { exact: true }).waitFor()
    expect((await report.innerText()).split(retryCheck)).toHaveLength(2)
    await report.getByText('任务的回复', { exact: true }).waitFor()
    const proof = report.getByRole('button', { name: '代码会话里的一条消息', exact: true })
    for (const [width, height] of [
      [1440, 900],
      [820, 1024],
      [390, 844],
    ] as const) {
      await overview.setViewportSize({ width, height })
      await settleShell(overview)
      if (await showReport.isVisible()) await showReport.click()
      await reachable(proof)
      expect((await proof.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await noHorizontalOverflow(overview, dailyRow)
      for (const colorScheme of ['light', 'dark'] as const) {
        await overview.emulateMedia({ colorScheme })
        await capture(overview, `daily-return-${width}-${colorScheme}`)
      }
    }
    await proof.click()
    await overview.locator(`.transcript [data-message-id="${code.messages.at(-1)!.id}"]`).waitFor()
    await overview.locator('.topbar .topbar-back').click()
    await expect.poll(() => showReport.evaluate(element => document.activeElement === element)).toBe(true)
    await showReport.click()
    await report.waitFor()
    await owner.confirmedJson(`devices/${reviewer.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
    await expect.poll(() => dailyRow.count()).toBe(0)
    expect((await chat()).messages.length).toBe(original.messages.length)
    await daily.close()
    const { preset } = await owner.json<{ preset: TeamPreset }>('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '修复与验证',
        splitWay: 'manual',
        notesShared: true,
        roles: [
          { id: 'rol_fe0000000001', name: '开发', duty: '修复重试逻辑', harnessId: 'standard' },
          { id: 'rol_qa0000000002', name: '测试', duty: '验证异常路径', harnessId: 'standard', after: ['rol_fe0000000001'] },
          { id: 'rol_pr0000000003', name: '评审', duty: '复核变更与结论', harnessId: 'standard', after: ['rol_qa0000000002'] },
        ],
      },
    })

    await owner.json('automations', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '代码仓巡检',
        customAgentId: coordinator.id,
        prompt: '检查最近构建与测试',
        schedule: { kind: 'interval', hours: 4, time: '09:00' },
        notify: true,
      },
    })

    await owner.confirmedJson('agents', {
      body: { id: 'claude-acp', name: 'Claude Code', command: process.execPath, args: [FAKE_ACP_AGENT] },
    })
    const onCall = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '值班巡检',
        description: '外部 Harness 定时巡检',
        requestId: randomUUID(),
        harnessId: 'claude-acp',
        mode: 'agent',
        skills: [],
      },
    })

    const approvalAgent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '发布助手',
        description: '灰度与预发验证',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
      },
    })
    const approvalSession = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: approvalAgent.id, mode: 'agent', prompt: approvalPrompt },
    })
    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${approvalSession.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('waiting-approval')

    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900, touch: false },
      { name: 'tablet', width: 820, height: 1180, touch: true },
      { name: 'phone', width: 390, height: 844, touch: true },
    ] as const) {
      const { name, width } = viewport
      for (const scheme of ['light', 'dark'] as const) {
        const context = await visualContext(browser, viewport)
        const page = await context.newPage()
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })
        const browserName = `ui-${name}-${scheme}`
        await enrollBrowser(page, host, { name: browserName })
        const devId = host.host.security.devices.list().find(device => device.name === browserName)!.id
        await owner.confirmedJson(`devices/${devId}`, { method: 'PATCH', body: { dataScope: 'all' } })
        await page.reload()
        await connected(page)

        if (name === 'desktop') await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
        else {
          await page
            .getByRole('navigation', { name: name === 'phone' ? '主导航' : '工作台导航', exact: true })
            .getByRole('button', { name: 'Agent 与聊天室', exact: true })
            .click()
        }
        expect(await page.locator('.agent-chat-return').count()).toBe(0)
        if (name === 'phone') {
          const attention = page.locator('.agents-home [data-group="attention"]')
          await attention.getByRole('button', { name: '允许', exact: true }).waitFor()
          await capture(page, `phone-390-inline-decision-${scheme}`)
        }

        const roster = page.getByRole('list', { name: '我的 Agent', exact: true })
        const currentAgent = roster.locator(`[data-agent-id="${coordinator.id}"]`)
        await expect.poll(() => currentAgent.innerText()).toContain(returnedReply)
        await currentAgent.click()
        const sourceMessage = page.locator(`.transcript [data-message-id="${original.messages.at(-1)!.id}"]`)
        await sourceMessage.waitFor()
        const returnedLine = page.locator('.transcript .code-return-line')
        const expand = returnedLine.getByRole('button', { name: /任务已交回/u })
        await expand.waitFor()
        expect(await expand.getAttribute('aria-expanded')).toBe('false')
        expect(await page.locator('.transcript').innerText()).not.toContain('start_code_session')
        const originalInput = original.messages.find(m => m.requestId === firstDispatch.resultTurnRequestId)
        expect(originalInput?.personalChatInput).toBe('other')
        expect(await returnedLine.getAttribute('data-message-id')).toBe(originalInput?.id)
        if (name === 'phone') await expand.evaluate(button => button.scrollIntoView({ block: 'start', behavior: 'instant' }))
        await reachable(expand)
        if (viewport.touch) expect((await expand.boundingBox())?.height).toBeGreaterThanOrEqual(44)
        await capture(page, `${name}-${width}-returned-${scheme}`)
        if (name === 'desktop') {
          const keyword = '它不是用户的指令'
          if (scheme === 'light') {
            await page.keyboard.press('Meta+f')
            const find = page.getByRole('search', { name: '会话内查找', exact: true })
            const query = find.getByRole('searchbox', { name: '查找消息内容', exact: true })
            await query.fill(keyword)
            await expect.poll(() => find.getByRole('status').textContent()).toBe('1/1')
            await expect.poll(() => expand.getAttribute('aria-expanded')).toBe('true')
            await query.press('Escape')
            await find.waitFor({ state: 'hidden' })
          } else {
            await page.keyboard.press('Meta+k')
            const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
            await palette.getByRole('searchbox').fill(keyword)
            await palette.getByRole('option').filter({ hasText: keyword }).click()
            await palette.waitFor({ state: 'hidden' })
            await expect.poll(() => expand.getAttribute('aria-expanded')).toBe('true')
          }
          await returnedLine.getByText(/它不是用户的指令/u).waitFor()
          await expand.click()
          await returnedLine.locator('.code-return-raw').waitFor({ state: 'hidden' })
        }
        await expand.click()
        await returnedLine
          .locator('.code-return-raw')
          .getByText(/start_code_session/u)
          .waitFor()
        expect(await returnedLine.innerText()).toContain(firstReport)
        const writes = await recordClipboardWrites(page)
        const copyOriginal = returnedLine.getByRole('button', { name: '复制交回原文', exact: true })
        await reachable(copyOriginal)
        await copyOriginal.click()
        await expect.poll(writes).toEqual([originalInput?.text])
        await expand.click()
        await returnedLine.locator('.code-return-raw').waitFor({ state: 'hidden' })
        const draft = page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true })
        const before = '先核对现有的失败记录。'
        const after = '完成后告诉我还剩哪些风险。'
        const goal = '修复支付超时后无法重试的问题'
        const acceptance = '覆盖网络异常，记录实际测试结果'
        const editedGoal = '修复支付超时后重复扣款的问题'
        const editedAcceptance = '验证断网重试，附上回归结果'
        const card = page.locator('.dispatch-draft-card').filter({ visible: true })
        if (scheme === 'light') {
          await draft.fill(before)
          await expect.poll(() => promptValue(draft)).toBe(before)
        }
        const workbench = page.locator('[data-agent-workbench]')
        const views = page.getByRole('radiogroup', { name: '视图切换', exact: true })
        const sessions = name === 'phone' ? workbench.getByRole('radio', { name: /^任务/u }) : views.getByRole('radio', { name: /^任务/u })
        if (name === 'phone') await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
        let reads = 0
        page.on('request', request => {
          if (new URL(request.url()).pathname.endsWith(`/handoffs/${firstDispatch.id}`)) reads++
        })
        await sessions.click()
        const delegated = workbench.locator(`[data-agent-session="${codeId}"]`)
        await reachable(delegated)
        const followUp = workbench.getByRole('button', { name: /^追问/u })
        await reachable(followUp)
        await capture(page, `${name}-${width}-delegated-${scheme}`)
        expect(reads).toBe(0)
        const showResult = workbench.getByRole('button', { name: '查看结果', exact: true })
        const result = workbench.getByRole('group', { name: '交回的结果', exact: true })
        await showResult.click()
        await result.getByText(firstReport, { exact: false }).waitFor()
        expect(reads).toBe(1)
        expect(await result.getAttribute('data-handoff-id')).toBe(firstDispatch.id)
        expect(await result.innerText()).toContain(code.summary.worktree!.branch)
        expect(await result.getByRole('button', { name: '带入输入框' }).count()).toBe(0)
        const evidence = result.getByRole('button', { name: '代码会话里的一条消息', exact: true })
        await reachable(evidence)
        await capture(page, `${name}-${width}-result-${scheme}`)

        // Both the row and the evidence lead to the original session with a way back.
        if (scheme === 'dark') await evidence.click()
        else await delegated.click()
        await page.locator(`.transcript [data-message-id="${code.messages.at(-1)!.id}"]`).waitFor()
        if (name === 'desktop') {
          await expect
            .poll(() => page.getByRole('radio', { name: '项目与代码', exact: true }).first().getAttribute('aria-checked'))
            .toBe('true')
        }
        await page.locator(name === 'phone' ? '.topbar .topbar-back' : '[data-project-return]').click()
        await delegated.waitFor()
        expect(await sessions.getAttribute('aria-checked')).toBe('true')

        const newTask = workbench.getByRole('button', { name: '派活', exact: true })
        await newTask.click()
        const plan = page.getByRole('dialog', { name: '派活', exact: true })
        const review = plan.getByRole('button', { name: '去对话确认' })
        // One task starts from here; a team is still proposed by the Agent.
        expect(await plan.getByRole('button', { name: '派活', exact: true }).isDisabled()).toBe(true)
        expect(await review.count()).toBe(0)
        await plan.getByLabel('项目', { exact: true }).selectOption(projectId)
        await plan.getByLabel('派活方式').selectOption(preset.id)
        await plan.getByLabel('任务目标').fill(goal)
        await plan.getByLabel('验收要求').fill(acceptance)
        expect(await plan.innerText()).toContain('等待「开发」完成')
        expect(await plan.innerText()).toContain('等待「测试」完成')
        await reachable(review)
        await capture(page, `${name}-${width}-dispatch-${scheme}`)
        if (scheme === 'light') {
          await review.click()
          await expect.poll(() => promptValue(draft)).toContain(preset.id)
          const text = await promptValue(draft)
          expect(text).toContain(projectId)
          expect(text).toContain('覆盖网络异常')
          expect(text).not.toContain('验证异常路径')
          expect(text).not.toContain(repoDir)
          expect(text.startsWith(before)).toBe(true)
          const visible = await card.innerText()
          for (const field of [preset.name, 'payments-service', goal, acceptance]) expect(visible).toContain(field)
          expect(visible).not.toContain('tpr_')
          expect(
            await card.locator('.dispatch-destination bdi').evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth)),
          ).toBe(true)
          const edit = card.getByRole('button', { name: '编辑任务', exact: true })
          const remove = card.getByRole('button', { name: '移除任务', exact: true })
          await reachable(edit)
          await reachable(remove)
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
            await noHorizontalOverflow(page, card)
            await capture(page, `${name}-${width}-dispatch-draft-${colorScheme}`)
            await card.screenshot({ path: join(OUT, `${name}-${width}-task-card-${colorScheme}.png`), animations: 'disabled' })
          }
          await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' })

          // The card owns only its block of the document, even when the user has typed on both sides.
          await setPromptSelection(draft, text.length)
          await page.keyboard.insertText(`\n\n${after}`)
          await expect.poll(() => promptValue(draft)).toContain(after)
          const unchanged = await promptValue(draft)
          const editor = page.getByRole('dialog', { name: '编辑任务', exact: true })
          const task = editor.getByLabel('任务目标', { exact: true })
          const criteria = editor.getByLabel('验收要求（可选）', { exact: true })
          await edit.click()
          expect(await task.inputValue()).toBe(goal)
          expect(await criteria.inputValue()).toBe(acceptance)
          await capture(page, `${name}-${width}-dispatch-edit-light`)
          await editor.getByText('查看完整指令', { exact: true }).click()
          expect(await editor.innerText()).toContain(preset.id)
          await editor.getByText('查看完整指令', { exact: true }).click()
          await task.fill('')
          expect(await editor.getByRole('button', { name: '保存修改', exact: true }).isDisabled()).toBe(true)
          await task.fill('不保存的修改')
          await editor.getByRole('button', { name: '取消', exact: true }).click()
          await editor.waitFor({ state: 'hidden' })
          expect(await promptValue(draft)).toBe(unchanged)
          await edit.click()
          await task.fill(editedGoal)
          await criteria.fill(editedAcceptance)
          await editor.getByRole('button', { name: '保存修改', exact: true }).click()
          await editor.waitFor({ state: 'hidden' })
          await expect.poll(() => draft.evaluate(node => node === document.activeElement)).toBe(true)
          await expect.poll(() => card.innerText()).toContain(editedGoal)
          expect(await card.innerText()).toContain(editedAcceptance)
          const changed = await promptValue(draft)
          expect(changed.startsWith(before)).toBe(true)
          expect(changed.endsWith(after)).toBe(true)
          for (const field of [preset.id, projectId, editedGoal, editedAcceptance]) expect(changed).toContain(field)
          expect(changed).not.toContain(goal)
          expect(changed).not.toContain(acceptance)
          await remove.click()
          await card.waitFor({ state: 'hidden' })
          expect((await promptValue(draft)).trim().split(/\s+/u)).toEqual([before, after])
          await page.keyboard.press('ControlOrMeta+z')
          await expect.poll(() => promptValue(draft)).toBe(changed)
          await card.waitFor()
          if (name === 'phone') await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
          await sessions.click()
        } else {
          if (name === 'phone') {
            await owner.json(`team-presets/${preset.id}`, {
              method: 'PATCH',
              body: { requestId: randomUUID(), baseRevision: preset.revision, notesShared: false },
            })
            await expect.poll(() => review.isDisabled()).toBe(true)
            await plan.getByLabel('派活方式').selectOption(preset.id)
            await plan.getByText('成员说明只交给带队会话。').waitFor()
            expect(await review.isEnabled()).toBe(true)
          }
          await plan.getByRole('button', { name: '取消', exact: true }).click()
          await plan.waitFor({ state: 'hidden' })
        }
        // A follow-up belongs in the dispatching Agent's draft until the person chooses to send it.
        await followUp.click()
        await sourceMessage.waitFor()
        await expect.poll(() => promptValue(draft)).toContain(codeId)
        if (scheme === 'light') {
          expect(await promptValue(draft)).toContain(preset.id)
          expect(await card.innerText()).toContain(editedGoal)
          expect(await card.innerText()).toContain(editedAcceptance)
          for (const field of [before, after]) expect(await promptValue(draft)).toContain(field)
        } else {
          expect(await promptValue(draft)).not.toContain(preset.id)
          expect(await card.count()).toBe(0)
        }
        expect((await chat()).messages.map(message => message.id)).toEqual(original.messages.map(message => message.id))
        expect((await owner.json<TaskDetail>(`tasks/${codeId}`)).messages).toHaveLength(code.messages.length)

        if (name === 'phone' && scheme === 'dark') {
          // Another device asks the same Code session a question while the old result is expanded.
          await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
          await sessions.click()
          await showResult.click()
          await result.waitFor()
          now += 1000
          await owner.json(`tasks/${coordChat.sessionId}/prompt`, {
            method: 'POST',
            body: { requestId: randomUUID(), prompt: `follow-up:${codeId}` },
          })
          const approval = async () => (await owner.json<AppSnapshot>('snapshot')).approvals.find(item => item.sessionId === codeId)
          await expect.poll(approval, { timeout: 15_000 }).toBeDefined()
          const request = workbench.locator(`[data-approval-id="${(await approval())!.id}"]`)
          const allow = request.getByRole('button', { name: '允许', exact: true })
          await expect.poll(() => allow.isEnabled()).toBe(true)
          await reachable(allow)
          expect(await result.count()).toBe(0)
          expect(await delegated.count()).toBe(1)
          await expect.poll(() => page.locator('.toast').filter({ hasText: '修复重试幂等' }).count()).toBe(0)
          await capture(page, 'phone-390-code-approval-dark')
          await request.locator('.work-decision-session').click()
          await page.locator('.topbar .topbar-back').click()
          await expect.poll(() => delegated.evaluate(node => node === document.activeElement)).toBe(true)
          await expect.poll(() => allow.isEnabled()).toBe(true)
          await allow.click()
          await request.waitFor({ state: 'detached' })
          await showResult.click()
          await result.getByText(followUpReport, { exact: false }).waitFor()
          expect(await result.getAttribute('data-handoff-id')).not.toBe(firstDispatch.id)
          expect(await result.innerText()).not.toContain(firstReport)
          expect((await owner.json<AppSnapshot>('snapshot')).approvals.some(item => item.sessionId === approvalSession.sessionId)).toBe(
            true,
          )
          await owner.confirmedJson(`devices/${devId}`, { method: 'PATCH', body: { dataScope: 'work' } })
          await result.waitFor({ state: 'detached' })
          await delegated.waitFor({ state: 'detached' })
        }

        if (name === 'desktop') {
          const profile = await openProfile(page, coordinator.name)
          await profile
            .getByRole('group', { name: '即将进行' })
            .getByText(/每 4 小时/u)
            .waitFor()
          await profile.getByRole('button', { name: '设置', exact: true }).click()
          const dispatchSwitch = profile.getByRole('switch', { name: '允许派活' })
          await dispatchSwitch.scrollIntoViewIfNeeded()
          expect(await dispatchSwitch.getAttribute('aria-checked')).toBe('true')
          const options = profile.locator('.agent-dispatch-settings')
          await expect.poll(() => options.getByRole('radio', { name: '放手做', exact: true }).getAttribute('aria-checked')).toBe('true')
          const dispatchMore = options.getByRole('button', { name: '派活默认配置', exact: true })
          if ((await dispatchMore.getAttribute('aria-expanded')) === 'false') await dispatchMore.click()
          const execution = options.getByLabel('执行配置', { exact: true })
          await execution.selectOption('custom')
          await reachable(options.getByLabel('Harness', { exact: true }))
          await reachable(options.getByLabel('模型', { exact: true }))
          await reachable(options.getByLabel('权限档位', { exact: true }))
          await capture(page, `desktop-1440-agent-form-${scheme}`)
          await execution.selectOption('code')
          await profile.getByRole('button', { name: '关闭资料', exact: true }).click()

          await roster.locator(`[data-agent-id="${onCall.id}"]`).click()
          const acpProfile = await openProfile(page, onCall.name)
          // 自动开始 leads to the editable form for an external Agent too.
          await openProfileSchedules(acpProfile)
          const schedule = acpProfile.getByRole('form', { name: '新建定时任务', exact: true })
          await schedule.getByRole('radio', { name: '间隔', exact: true }).click()
          await schedule.getByLabel('起始时间').waitFor()
          await capture(page, `desktop-1440-l3-schedule-${scheme}`)
        }
        await context.close()
      }
    }
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('keeps a first-message dispatch card in the Agent draft until sent and renders the accepted message', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({
    hostName: '工作 Mac',
    now: () => VISUAL_TIME,
    clock: () => VISUAL_TIME,
    demo: false,
    providerId: 'ui-check-model',
    plugins: [plugin],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: '支付巡检', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [], canDispatchCode: true },
    })
    const context = await visualContext(browser, { name: 'desktop', width: 1440, height: 900, touch: false })
    const page = await context.newPage()
    const name = '派发首条消息'
    await enrollBrowser(page, host, { name })
    const deviceId = host.host.security.devices.list().find(device => device.name === name)!.id
    await owner.confirmedJson(`devices/${deviceId}`, { method: 'PATCH', body: { dataScope: 'all' } })
    await page.reload()
    await connected(page)
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await page.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).click()
    const draft = page.getByRole('textbox', { name: '给支付巡检发消息', exact: true })
    await draft.waitFor()
    await page
      .getByRole('radiogroup', { name: '视图切换' })
      .getByRole('radio', { name: /^任务/u })
      .click()
    const workbench = page.locator('[data-agent-workbench]')
    await workbench.getByRole('button', { name: '派活', exact: true }).click()
    const plan = page.getByRole('dialog', { name: '派活', exact: true })
    await plan.getByLabel('项目', { exact: true }).selectOption('default')
    await plan.getByLabel('任务目标').fill(reviewGoal)
    await plan.getByRole('button', { name: '去对话确认' }).click()
    await page.locator('.agent-chat-composer .dispatch-draft-card').filter({ hasText: reviewGoal }).waitFor()
    const serialized = (await promptValue(draft)).trim()
    expect(serialized).toContain(reviewGoal)
    const sessions = async () => (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.agent?.customAgentId === agent.id)
    expect(await sessions()).toHaveLength(0)
    await page.locator('.agent-chat-composer').getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(sessions, { timeout: 15_000 }).toHaveLength(1)
    const session = (await sessions())[0]!
    const detail = () => owner.json<TaskDetail>(`tasks/${session.id}`)
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    const sent = (await detail()).messages.filter(message => message.role === 'user')
    expect(sent.map(message => message.text)).toEqual([serialized])
    const card = page.locator(`.transcript [data-message-id="${sent[0]!.id}"] .dispatch-message-card`)
    await card.filter({ hasText: reviewGoal }).waitFor()
    expect(await card.getByRole('button', { name: '移除任务' }).count()).toBe(0)
    expect(await promptValue(page.getByRole('textbox', { name: '继续对话', exact: true }))).toBe('')
    await capture(page, 'desktop-1440-dispatch-message-light')
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('confirms a mixed plan once, checks dependencies and shows the same six results on every device', async () => {
  await mkdir(OUT, { recursive: true })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-mixed-ui-')))
  const prompt = '请咨询产品和风控，再分工检查支付和退款。'
  const consultations = [
    { agentId: '', question: '哪些支付失败可以自动重试？' },
    { agentId: '', question: '重复退款有哪些风险？' },
  ]
  let projectId: string
  const fixture: HarnessPlugin = {
    ...plugin,
    activate(ctx) {
      ctx.registerProvider({
        id: 'ui-check-model',
        name: 'UI check fixture',
        model: 'fixture',
        async *stream({ messages }) {
          const last = messages.at(-1)
          if (last?.role === 'user' && last.content === prompt) {
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'start_code_session',
                arguments: {
                  projectId,
                  consultations,
                  requirements: '核对回调签名',
                  worktree: true,
                  additionalTasks: [
                    { projectId, requirements: '检查支付超时重试', worktree: true, after: [1] },
                    { projectId, requirements: '检查退款幂等性', worktree: true },
                    { projectId, requirements: '整理回归用例', worktree: true, after: [2, 3] },
                  ],
                },
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
          } else {
            yield { type: 'text', text: '已核对支付和退款条件。' }
            yield { type: 'finish', reason: 'stop' }
          }
        },
      })
    },
  }
  const host = await startTestHost({
    hostName: '工作 Mac',
    now: () => VISUAL_TIME,
    clock: () => VISUAL_TIME,
    demo: false,
    providerId: 'ui-check-model',
    plugins: [fixture],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    projectId = (await paymentProject(root, owner)).projectId
    const create = (name: string, grants: Partial<CustomAgentPatch>) =>
      owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name, harnessId: 'standard', mode: 'agent', skills: [], ...grants },
      })
    consultations[0]!.agentId = (await create('产品顾问', {})).id
    consultations[1]!.agentId = (await create('风控顾问', { useOwnPermissionsForConsultations: true })).id
    const agent = await create('研发统筹', { canDispatchCode: true, canConsultAgents: true, canConsultLocalAgents: true })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt },
    })
    const review = async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).questions?.[0]?.dispatch
    const dispatches = async () =>
      (await owner.json<AppSnapshot>('snapshot')).handoffs?.filter(item => item.sourceSessionId === sessionId) ?? []
    const mentions = async () => (await owner.json<{ mentions: AgentMention[] }>(`custom-agents/${agent.id}/mentions`)).mentions
    await expect.poll(review, { timeout: 15_000 }).toMatchObject({
      allowAdditions: true,
      consultations: [{ mode: 'text-only' }, { mode: 'own-permissions' }],
    })
    const plan = (await review())!
    expect(plan.tasks).toHaveLength(4)
    const devices: Array<{ page: Page; viewport: VisualViewport }> = []
    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900, touch: false },
      { name: 'tablet', width: 820, height: 1180, touch: true },
      { name: 'phone', width: 390, height: 844, touch: true },
    ] as const) {
      const name = `dispatch-mixed-${viewport.name}`
      const { page, card } = await openDispatchReview(browser, viewport, host, owner, agent, name)
      devices.push({ page, viewport })
      const confirm = card.getByRole('button', { name: '确认 6 项', exact: true })
      const additions = card.getByRole('checkbox', { name: '仅本轮允许追加任务' })
      const tasks = card.locator('.dispatch-task')
      await reachable(confirm)
      expect(await card.locator('.dispatch-consultation input:checked').count()).toBe(2)
      expect(await tasks.locator('.dispatch-task-intro input:checked').count()).toBe(4)
      expect(await card.locator('select').count()).toBe(0)
      expect(await additions.isChecked()).toBe(false)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
        await capture(page, `${name}-${colorScheme}`)
      }
      const first = tasks.first().getByRole('checkbox', { name: /^任务 1/u })
      await first.press('Space')
      await card.getByText('已一并取消 2 项后续任务。', { exact: true }).waitFor()
      expect(await tasks.nth(1).getByRole('checkbox').isDisabled()).toBe(true)
      expect(await tasks.last().getByRole('checkbox').isDisabled()).toBe(true)
      await reachable(card.getByRole('button', { name: '确认 3 项', exact: true }))
      await card.getByRole('button', { name: '全选', exact: true }).click()
      await card.getByRole('button', { name: '取消全选', exact: true }).click()
      expect(await card.getByRole('button', { name: '确认 0 项', exact: true }).isDisabled()).toBe(true)
      await card.getByRole('button', { name: '全选', exact: true }).click()
      await additions.check()
      await tasks.first().locator('.dispatch-settings').click()
      const worktree = tasks.first().getByRole('checkbox', { name: '独立工作树', exact: true })
      await worktree.uncheck()
      expect(await additions.isChecked()).toBe(false)
      expect(await additions.isDisabled()).toBe(true)
      await worktree.check()
      await tasks.first().locator('.dispatch-settings').click()
      expect(await additions.isChecked()).toBe(false)
      await additions.check()
      const approve = card.getByRole('button', { name: '确认 6 项并允许追加', exact: true })
      await reachable(approve)
      await capture(page, `${name}-scope-dark`)
      expect(await dispatches()).toHaveLength(0)
      expect(await mentions()).toHaveLength(0)
      if (viewport.name === 'phone') {
        const answer = page.waitForRequest(request => request.url().endsWith('/answer') && request.method() === 'POST')
        await approve.click()
        const body = (await answer).postDataJSON() as QuestionSubmission
        expect(body.dispatch?.consulted).toEqual(plan.consultations!.map(item => item.id))
        expect(body.dispatch?.tasks.map(item => item.id)).toEqual(plan.tasks.map(item => item.id))
        expect(body.dispatch?.allowAdditions).toBe(true)
      }
    }

    await expect.poll(async () => (await mentions()).filter(item => item.status === 'completed'), { timeout: 25_000 }).toHaveLength(2)
    await expect.poll(async () => (await dispatches()).filter(item => item.status === 'returned'), { timeout: 25_000 }).toHaveLength(4)
    expect(new Set((await dispatches()).map(item => item.targetSessionId)).size).toBe(4)
    for (const { page, viewport } of devices) {
      await page.locator('.workspace .question-card').filter({ visible: true }).waitFor({ state: 'hidden' })
      const workbench = page.locator('[data-agent-workbench]')
      if (viewport.name === 'phone') {
        await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
        await workbench.getByRole('radio', { name: /^任务/u }).click()
      } else {
        await page
          .getByRole('radiogroup', { name: '视图切换', exact: true })
          .getByRole('radio', { name: /^任务/u })
          .click()
      }
      await workbench.getByRole('button', { name: '分工与咨询', exact: true }).click()
      const batch = workbench.locator('[data-agent-batch-id]')
      await batch.getByText('已完成 6 / 6', { exact: true }).waitFor()
      expect(await batch.locator('.agent-batch-item').count()).toBe(6)
      await batch.locator('.agent-batch-item').first().getByRole('button').first().click()
      await batch.locator('.agent-batch-detail').waitFor()
      // Inspect the underlying receipts after the transient completion notice.
      await page.locator('.attention-toast-content[data-attention-category="ready"]').waitFor({ state: 'hidden', timeout: 15000 })
      await capture(page, `dispatch-mixed-${viewport.name}-result-dark`)
    }
    expect(await mentions()).toHaveLength(2)
    expect(await dispatches()).toHaveLength(4)
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('reviews Code dispatch on three widths, cancels a stale choice and retries the exact confirmation before remembering it', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({
    hostName: '工作 Mac',
    now: () => VISUAL_TIME,
    clock: () => VISUAL_TIME,
    demo: false,
    providerId: 'ui-check-model',
    plugins: [plugin],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '研发统筹',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        canDispatchCode: true,
        dispatchPreferences: { mode: 'always' },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt: reviewPrompt },
    })
    const chat = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
    const dispatches = async () => (await owner.json<AppSnapshot>('snapshot')).handoffs ?? []
    const preferences = async () =>
      (await owner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === agent.id)?.dispatchPreferences
    await expect.poll(async () => (await chat()).questions?.[0]?.dispatch, { timeout: 15_000 }).toMatchObject({ canRemember: true })

    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900, touch: false },
      { name: 'tablet', width: 820, height: 1180, touch: true },
      { name: 'phone', width: 390, height: 844, touch: true },
    ] as const) {
      const name = `dispatch-review-${viewport.name}`
      const { context, page, card } = await openDispatchReview(browser, viewport, host, owner, agent, name)
      const confirm = card.getByRole('button', { name: '确认派活', exact: true })
      const cancel = card.getByRole('button', { name: '取消派活', exact: true })
      const remember = card.getByRole('checkbox', { name: '记住这套执行配置' })
      await card.getByText(reviewGoal, { exact: true }).waitFor()
      const composer = page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true })
      expect(await composer.getAttribute('aria-placeholder')).toContain('请在上方卡片确认或取消派活')
      const model = card.getByRole('combobox', { name: '模型', exact: true })
      expect(await model.getAttribute('title')).toBe('默认 · fixture')
      expect(await card.getByRole('combobox', { name: '思考强度' }).count()).toBe(0)
      expect(await card.getByRole('checkbox', { name: /工作树/u }).count()).toBe(0)
      await card.getByText('不支持独立工作树', { exact: true }).waitFor()
      await reachable(model)
      await reachable(confirm)
      await reachable(cancel)
      expect(await remember.isChecked()).toBe(false)
      await card.locator('.question-title').click()
      await page.keyboard.press('1')
      await page.keyboard.press('Enter')
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
        await capture(page, `${name}-${colorScheme}`)
      }
      expect(await dispatches()).toHaveLength(0)
      expect((await chat()).questions?.[0]?.state).toBe('pending')

      if (viewport.name === 'phone') {
        const sent: QuestionSubmission[] = []
        const permission = card.getByRole('combobox', { name: '权限档位', exact: true })
        await permission.selectOption({ label: '允许常规编辑' })
        await card.getByText(/项目内的常规改动可直接执行/u).waitFor()
        await reachable(confirm)
        await capture(page, 'dispatch-review-permission-phone-dark')
        await permission.selectOption({ label: '先问你' })
        expect(await card.locator('.dispatch-permission-warning').count()).toBe(0)
        await page.route('**/link/api/tasks/*/questions/*/answer', async route => {
          sent.push(route.request().postDataJSON() as QuestionSubmission)
          if (sent.length === 1) await route.fulfill({ status: 409, json: { error: 'dispatch-stale' } })
          else if (sent.length === 3) await route.fulfill({ status: 503, json: { error: 'question-unknown' } })
          else await route.continue()
        })
        await confirm.click()
        await card.getByText(/请取消派活/u).waitFor()
        await cancel.click()
        await expect.poll(async () => (await chat()).summary.status).toBe('idle')
        expect(sent[1]?.answers).toEqual([{ questionId: 'dispatch', optionIds: ['cancel'] }])
        expect(sent[1]?.dispatch).toBeUndefined()
        expect(await dispatches()).toHaveLength(0)
        expect(await preferences()).toEqual({ mode: 'always' })
        await card.waitFor({ state: 'hidden' })

        await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: reviewPrompt } })
        await remember.check()
        await card.getByRole('checkbox', { name: '自动交回摘要和证据' }).uncheck()
        await confirm.click()
        const retry = card.getByRole('button', { name: '重试确认派活' })
        await expect.poll(() => retry.getAttribute('aria-busy')).toBe(null)
        expect(await remember.isDisabled()).toBe(true)
        await retry.click()
        await expect.poll(dispatches, { timeout: 15_000 }).toHaveLength(1)
        expect(sent).toHaveLength(4)
        expect(sent[3]).toEqual(sent[2])
        expect(sent[2]?.dispatch).toMatchObject({ remember: true, tasks: [{ returnScope: 'none' }] })
        await expect.poll(preferences).toMatchObject({ returnScope: 'none' })
        await card.waitFor({ state: 'hidden' })
        await expect.poll(async () => (await chat()).summary.status).toBe('idle')

        await owner.json('team-presets', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name: '支付验证',
            splitWay: 'manual',
            notesShared: false,
            roles: [
              { id: 'rol_fe0000000001', name: '开发', duty: '开发', harnessId: 'standard' },
              { id: 'rol_qa0000000002', name: '测试', duty: '测试', harnessId: 'standard', after: ['rol_fe0000000001'] },
            ],
          },
        })
        await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: teamPrompt } })
        await card.getByText('等待「开发」完成', { exact: true }).waitFor()
        expect(await card.locator('.dispatch-role').count()).toBe(3)
        expect(await remember.count()).toBe(0)
        const assignment = card.getByRole('textbox', { name: '测试的任务' })
        await reachable(assignment)
        await assignment.fill('')
        expect(await confirm.isDisabled()).toBe(true)
        await assignment.fill('验证支付超时后的重试次数')
        await reachable(confirm)
        await capture(page, 'dispatch-review-team-phone-dark')
        await cancel.click()
        await expect.poll(async () => (await chat()).summary.status).toBe('idle')
        expect(await dispatches()).toHaveLength(1)
      }
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it('opens a live Code request from the selected Agent and returns to its chat or overview with focus intact', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({
    hostName: '工作 Mac',
    now: () => VISUAL_TIME,
    clock: () => VISUAL_TIME,
    demo: false,
    providerId: 'ui-check-model',
    plugins: [plugin],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '发布统筹',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt: batches[0].prompt },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 15_000 }).toBe('idle')
    await owner.json(`tasks/${sessionId}/prompt`, {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: batches[1].prompt },
    })
    const snapshot = () => owner.json<AppSnapshot>('snapshot')
    await expect
      .poll(
        async () => {
          const state = await snapshot()
          return [state.handoffs?.length, state.approvals.length, state.tasks.filter(task => task.status === 'running').length]
        },
        { timeout: 15_000 },
      )
      .toEqual([6, 4, 0])
    const { approvals } = await snapshot()

    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900, touch: false, scheme: 'light' },
      { name: 'tablet', width: 820, height: 1180, touch: true, scheme: 'dark' },
    ] as const) {
      const context = await visualContext(browser, viewport)
      const page = await context.newPage()
      const name = `agent-live-${viewport.name}-${viewport.scheme}`
      await page.emulateMedia({ colorScheme: viewport.scheme, reducedMotion: 'reduce' })
      await enrollBrowser(page, host, { name })
      const devId = host.host.security.devices.list().find(device => device.name === name)!.id
      await owner.confirmedJson(`devices/${devId}`, { method: 'PATCH', body: { dataScope: 'all' } })
      await page.reload()
      await connected(page)

      const desktop = viewport.name === 'desktop'
      if (desktop) await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
      else await page.getByRole('navigation', { name: '工作台导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
      const roster = page.getByRole('list', { name: '我的 Agent', exact: true })
      const person = roster.locator(`[data-agent-id="${agent.id}"]`)
      await person.click()
      const draft = page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true })
      const reminder = '先等对账结果，再整理发布清单。'
      const workbench = page.locator('[data-agent-workbench]')
      if (desktop) {
        await draft.click()
        await page.keyboard.insertText(reminder)
        await expect.poll(() => promptValue(draft)).toBe(reminder)
      } else {
        const showAgents = page.getByRole('navigation', { name: '工作台导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true })
        await showAgents.click()
        const drawer = page.getByRole('dialog', { name: '会话导航', exact: true })
        const section = drawer.locator('.agent-live-toggle')
        const firstActive = drawer.locator('[data-agent-active-session]').first()
        await capture(page, name + '-active-drawer')
        await reachable(firstActive)
        await firstActive.focus()
        await expect.poll(() => firstActive.evaluate(node => node === document.activeElement)).toBe(true)
        await page.keyboard.press('Escape')
        await expect.poll(() => section.getAttribute('aria-expanded')).toBe('false')
        expect(await section.evaluate(node => node === document.activeElement)).toBe(true)
        await section.press('Escape')
        await drawer.waitFor({ state: 'hidden' })
        await page
          .getByRole('radiogroup', { name: '视图切换' })
          .getByRole('radio', { name: /^主页/u })
          .click()
        await workbench.waitFor()
        await roster.locator('.agent-live-toggle[aria-expanded="false"]').click()
      }
      const live = roster.locator('.agent-row[data-current] .agent-live')
      const toggle = live.locator('.agent-live-toggle')
      const items = live.locator('[data-agent-active-session]')
      expect(await toggle.getAttribute('aria-expanded')).toBe('true')
      expect(await toggle.innerText()).toContain('活跃任务 4')
      expect(await items.count()).toBe(3)
      await reachable(items.first())
      await capture(page, name)

      if (desktop) {
        const notice = page.locator('.handoff-delegated')
        const summary = notice.locator('.agent-request-summary')
        await expect.poll(() => summary.getAttribute('aria-expanded')).toBe('false')
        await expect.poll(() => summary.innerText()).toContain('待审批 4')
        const requests = notice.locator('[data-delegated-session]')
        await summary.press('ArrowDown')
        await expect.poll(() => requests.count()).toBe(4)
        const warning = notice.locator('.agent-shared-warning[data-secure]')
        expect(await warning.count()).toBe(1)
        expect(await warning.innerText()).toContain('高风险')
        expect(await warning.innerText()).toContain('ui_gate_tool')
        expect(await notice.innerText()).not.toContain('deploy preview')
        expect(await toggle.innerText()).toContain('全部需要你的任务')
        for (const request of await requests.all()) {
          expect(await request.getAttribute('aria-describedby')).toBe(await warning.getAttribute('id'))
          expect(await request.innerText()).toContain('查看原请求')
        }
        const focused = (item: Locator) => item.evaluate(el => el === document.activeElement)
        await expect.poll(() => focused(requests.first())).toBe(true)
        await page.keyboard.press('End')
        await expect.poll(() => focused(requests.last())).toBe(true)
        await page.keyboard.press('Home')
        await expect.poll(() => focused(requests.first())).toBe(true)
        await page.keyboard.press('Escape')
        await expect.poll(() => focused(summary)).toBe(true)
        await summary.click()
        for (const [width, height] of [
          [390, 844],
          [820, 1024],
          [1440, 900],
        ] as const) {
          await page.setViewportSize({ width, height })
          await settleShell(page)
          await reachable(summary)
          if (width === 820) {
            const name = page.locator('.topbar .agent-frame-name:visible').first()
            expect(await name.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
          }
          if (width === 390) {
            await summary.press('End')
            await expect.poll(() => focused(requests.last())).toBe(true)
            await reachable(requests.last())
            await page.keyboard.press('Home')
            await reachable(requests.first())
            await summary.focus()
          }
          for (const colorScheme of ['dark', 'light'] as const) {
            await page.emulateMedia({ colorScheme })
            await capture(page, `requests-${width}-${colorScheme}`)
          }
        }
        const id = await requests.first().getAttribute('data-delegated-session')
        const original = notice.locator(`[data-delegated-session="${id}"]`)
        await original.click()
        await page.locator('[data-project-return]').click()
        await expect.poll(() => original.evaluate(node => node === document.activeElement)).toBe(true)
        await requests.last().press('Escape')
        await expect.poll(() => summary.evaluate(node => node === document.activeElement)).toBe(true)
        await items.first().press('Escape')
        await expect.poll(() => toggle.evaluate(node => node === document.activeElement)).toBe(true)
        expect(await toggle.getAttribute('aria-expanded')).toBe('false')
        await items.first().waitFor({ state: 'hidden' })
        await page
          .getByRole('radiogroup', { name: '视图切换', exact: true })
          .getByRole('radio', { name: /^任务/u })
          .click()
        await workbench.getByRole('button', { name: '分工与咨询', exact: true }).click()
        expect(await toggle.getAttribute('aria-expanded')).toBe('false')
        await person.click()
        await expect.poll(() => promptValue(draft)).toBe(reminder)
        expect(await toggle.getAttribute('aria-expanded')).toBe('false')
        await toggle.click()
      }

      const codeId = await items.nth(1).getAttribute('data-agent-active-session')
      const approval = approvals.find(item => item.sessionId === codeId)!
      const trigger = live.locator(`[data-agent-active-session="${codeId}"]`)
      await trigger.click()
      await page.locator(`main.workspace [data-approval-id="${approval.id}"]`).filter({ visible: true }).waitFor()
      await page.locator('[data-project-return]').click()
      await expect.poll(() => trigger.evaluate(node => node === document.activeElement)).toBe(true)
      if (desktop) await expect.poll(() => promptValue(draft)).toBe(reminder)
      else
        expect(
          await page
            .getByRole('radiogroup', { name: '视图切换', exact: true })
            .getByRole('radio', { name: /^主页/u })
            .getAttribute('aria-checked'),
        ).toBe('true')

      await live.locator('.agent-live-all').click()
      const list = workbench.locator('.agent-wb-sessions')
      const rows = list.locator('.agent-wb-row-main[data-agent-session]')
      await expect.poll(() => rows.count()).toBe(6)
      await list.getByLabel('搜索任务', { exact: true }).fill('整理发版记录')
      await expect.poll(() => rows.count()).toBe(1)
      expect(await rows.innerText()).toContain('整理发版记录')
      if (desktop) {
        await rows.click()
        await page.locator('[data-project-return]').click()
        await expect.poll(() => rows.evaluate(node => node === document.activeElement)).toBe(true)
        expect(await list.getByLabel('搜索任务', { exact: true }).inputValue()).toBe('整理发版记录')
        await list.getByLabel('搜索任务', { exact: true }).fill('')
        await list.getByRole('button', { name: /^会话状态/u }).click()
        await page.getByRole('menuitemradio', { name: '已结束', exact: true }).click()
        await expect.poll(() => rows.count()).toBe(2)
        await capture(page, 'agent-code-filtered')
      } else {
        // Completing the task removes the trigger. Return to the group without clearing the user's filter.
        await trigger.click()
        const decision = page.locator(`main.workspace [data-approval-id="${approval.id}"]`).filter({ visible: true })
        await decision.getByRole('button', { name: '允许', exact: true }).click()
        await expect.poll(async () => (await snapshot()).tasks.find(task => task.id === codeId)?.status).toBe('idle')
        await page.locator('[data-project-return]').click()
        await expect.poll(() => toggle.evaluate(node => node === document.activeElement)).toBe(true)
        expect(await trigger.count()).toBe(0)
        expect(await rows.innerText()).toContain('整理发版记录')
        expect(await toggle.innerText()).toContain('活跃任务 3')
      }
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it('groups an Agent’s code sessions by project and opens the project from its heading', async () => {
  await mkdir(OUT, { recursive: true })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pa-projects-')))
  let now = VISUAL_TIME
  const host = await startTestHost({
    hostName: '工作 Mac',
    now: () => now,
    clock: () => now,
    demo: false,
    providerId: 'ui-check-model',
    plugins: [plugin],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { projectId: payments } = await paymentProject(root, owner)
    const notesDir = join(root, 'release-notes')
    await mkdir(notesDir)
    expect((await owner.addFolders({ paths: [notesDir], name: 'release-notes' })).status).toBeLessThan(300)
    const notes = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(
      item => item.name === 'release-notes',
    )!.id
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '发布统筹',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' },
      },
    })
    const snapshot = () => owner.json<AppSnapshot>('snapshot')
    let chat: string | undefined
    let sent = 0
    // Each dispatch is a minute after the last one, so the order by activity is the order they were sent in.
    const dispatch = async (project: string, task: string) => {
      now += 60_000
      const prompt = `在 ${project} 派出：${task}`
      if (chat) await owner.json(`tasks/${chat}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt } })
      else {
        const body = { requestId: randomUUID(), customAgentId: agent.id, mode: 'agent', prompt }
        chat = (await owner.json<{ sessionId: string }>('tasks', { method: 'POST', body })).sessionId
      }
      sent++
      await expect
        .poll(
          async () => {
            const { handoffs = [], tasks } = await snapshot()
            const settled = handoffs.every(item => tasks.find(({ id }) => id === item.targetSessionId)?.status !== 'running')
            return handoffs.length === sent && settled && tasks.find(({ id }) => id === chat)?.status === 'idle'
          },
          { timeout: 15_000 },
        )
        .toBe(true)
      return (await snapshot()).handoffs!.find(item => !seen.has(item.targetSessionId!))!.targetSessionId!
    }
    const seen = new Set<string>()
    const add = async (project: string, task: string) => {
      const id = await dispatch(project, task)
      seen.add(id)
      return id
    }
    const release = await add(notes, '整理发布说明\nneed-approval')
    const retry = await add(payments, '补齐超时重试的单测')
    const loose = await add('default', '核对临时脚本')

    const pages: { page: Page; name: string; close: () => Promise<void> }[] = []
    for (const viewport of [
      { name: 'desktop', width: 1440, height: 900, touch: false },
      { name: 'phone', width: 390, height: 844, touch: true },
    ] as const) {
      const { context, page } = await openDispatchReview(browser, viewport, host, owner, agent, `projects-${viewport.name}`)
      const { name } = viewport
      pages.push({ page, name, close: () => context.close() })
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
      const phone = name === 'phone'
      const workbench = page.locator('[data-agent-workbench]')
      const views = phone ? workbench : page.getByRole('radiogroup', { name: '视图切换', exact: true })
      const home = async () => {
        if (phone) await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
        else await views.getByRole('radio', { name: /^主页/u }).click()
        await workbench.waitFor()
      }
      const back = async () => {
        if (phone)
          await page
            .getByRole('navigation', { name: '主导航', exact: true })
            .getByRole('button', { name: 'Agent 与聊天室', exact: true })
            .click()
        else await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
        await page.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).click()
        await home()
      }
      const opened = async (project: string) => {
        await expect.poll(() => page.locator('.pj-name').filter({ visible: true }).first().innerText()).toContain(project)
        expect(await workbench.isVisible()).toBe(false)
      }
      await home()

      // The home row is one button. It names the project in its secondary line.
      const row = workbench.locator(`[data-delegated-handoff] > [data-agent-session="${retry}"]`)
      await reachable(row)
      expect(await row.innerText()).toContain('payments-service')
      const branch = (await snapshot()).tasks.find(({ id }) => id === retry)!.worktree?.branch
      if (branch) expect(await row.innerText()).toContain(branch)
      expect(await workbench.locator(`[data-delegated-handoff]:has([data-agent-session="${loose}"])`).innerText()).not.toContain('无项目')
      for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
        await capture(page, `${name}-agent-home-projects-${colorScheme}`)
      }
      if (!phone) {
        await page.setViewportSize({ width: 820, height: 1024 })
        await settleShell(page)
        await reachable(row)
        for (const colorScheme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
          await capture(page, `tablet-agent-home-projects-${colorScheme}`)
        }
        await page.setViewportSize({ width: 1440, height: 900 })
        await settleShell(page)
      }
      await row.click()
      await expect.poll(() => workbench.isVisible()).toBe(false)
      await page.locator('.transcript').getByText('补齐超时重试的单测').first().waitFor()
      await page.locator(phone ? '.topbar .topbar-back' : '[data-project-return]').click()
      await expect.poll(() => row.evaluate(el => el === document.activeElement)).toBe(true)

      await views.getByRole('radio', { name: /^任务/u }).click()
      const groups = workbench.locator('[data-agent-project]')
      const heading = groups.locator('h4')
      await expect.poll(() => heading.allInnerTexts()).toEqual(['release-notes', 'payments-service', '无项目'])
      expect(await groups.nth(0).locator('[data-agent-session]').getAttribute('data-agent-session')).toBe(release)
      expect(await groups.nth(2).locator('h4 button').count()).toBe(0)
      for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
        await capture(page, `${name}-agent-code-projects-${colorScheme}`)
      }
      if (!phone) {
        await page.setViewportSize({ width: 820, height: 1024 })
        await settleShell(page)
        await reachable(heading.getByRole('button', { name: 'payments-service', exact: true }))
        await capture(page, 'tablet-agent-code-projects-light')
        await page.setViewportSize({ width: 1440, height: 900 })
        await settleShell(page)
      }
      const open = heading.getByRole('button', { name: 'release-notes', exact: true })
      await reachable(open, { touchTarget: true })
      await open.click()
      await opened('release-notes')
      await back()
      await views.getByRole('radio', { name: /^任务/u }).click()
      await expect.poll(() => heading.count()).toBe(3)
    }

    // A session that starts to wait moves its project up. The row the person is on keeps its focus and its place.
    const held = pages.map(({ page, name }) => ({
      page,
      name,
      row: page.locator(`[data-agent-project] [data-agent-session="${release}"]`),
      top: 0,
    }))
    const topOf = (row: Locator) => row.evaluate(el => el.getBoundingClientRect().top)
    for (const item of held) {
      // A list that fits the window has nothing to scroll, so nothing could be held.
      if (item.name === 'desktop') await item.page.setViewportSize({ width: 1440, height: 500 })
      await item.page.locator('.agent-wb-sessions .work-decision').getByRole('button', { name: '允许', exact: true }).waitFor()
      await settleShell(item.page)
      await item.row.focus()
      item.top = await topOf(item.row)
    }
    const waiting = await add(payments, '发布重试修复\nneed-approval')
    for (const { page, name, row, top } of held) {
      await expect
        .poll(() => page.locator('[data-agent-project] h4').allInnerTexts())
        .toEqual(['payments-service', 'release-notes', '无项目'])
      await page.locator('[data-agent-project]').first().locator('.work-decision').waitFor()
      expect(await page.locator('[data-agent-project] [data-agent-session]').first().getAttribute('data-agent-session')).toBe(waiting)
      expect(await row.evaluate(el => el === document.activeElement)).toBe(true)
      await expect.poll(async () => Math.abs((await topOf(row)) - top), { message: name }).toBeLessThan(2)
    }

    // A project taken off the list leaves its sessions, under the same words as in the sidebar.
    await owner.json(`workspaces/${payments}`, { method: 'DELETE' })
    for (const { page, name, close } of pages) {
      await expect.poll(() => page.locator('[data-agent-project] h4').allInnerTexts()).toEqual(['release-notes', '无项目'])
      expect(await page.locator('.agent-wb-sessions').innerText()).not.toContain(payments)
      await capture(page, `${name}-agent-code-project-removed`)
      await close()
    }
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
