import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { chromium, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentPatch, TaskDetail, TeamPreset, WorkspaceInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, reachable, settleShell } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'
import { visualContext, VISUAL_TIME } from './helpers/visual.ts'

const exec = promisify(execFile)
const OUT = 'test-results/personal-agent-upgrade-ui'
const firstReport = '已修复重试定时器，补充了超时重试的回归用例。'
const followUpReport = '已核对预览环境的重试参数。'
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
        const dispatchMatch = last?.role === 'user' ? /dispatch:([A-Za-z0-9_-]+)/u.exec(lastUser) : null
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
        if (last?.role === 'user' && (lastUser.includes('need-approval') || review)) {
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
        yield { type: 'text', text: batch ? '已派出三条代码会话。' : review ? followUpReport : firstReport }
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
      body: { requestId: randomUUID(), baseRevision: coordinator.revision, canDispatchCode: true } satisfies CustomAgentPatch,
    })

    const coordChat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: coordinator.id, mode: 'agent', prompt: `dispatch:${projectId}` },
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
      body: { requestId: randomUUID(), customAgentId: approvalAgent.id, mode: 'agent', prompt: 'need-approval' },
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

        if (name === 'desktop') await page.getByRole('radio', { name: '我的 Agent', exact: true }).first().click()
        else {
          await page
            .getByRole('navigation', { name: name === 'phone' ? '主导航' : '工作台导航', exact: true })
            .getByRole('button', { name: '我的 Agent', exact: true })
            .click()
        }
        if (name === 'phone') {
          const attention = page.locator('.agents-home [data-group="attention"]')
          await attention.getByRole('button', { name: '允许', exact: true }).waitFor()
          await capture(page, `phone-390-inline-decision-${scheme}`)
        }

        const roster = page.getByRole('list', { name: '我的 Agent', exact: true })
        await roster.locator(`[data-agent-id="${coordinator.id}"]`).click()
        const sourceMessage = page.locator(`.transcript [data-message-id="${original.messages.at(-1)!.id}"]`)
        await sourceMessage.waitFor()
        if (name === 'phone') await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
        else {
          await page.getByRole('radiogroup', { name: '视图切换', exact: true }).getByRole('radio', { name: '主页', exact: true }).click()
        }
        const workbench = page.locator('[data-agent-workbench]')
        const sessions = workbench.getByRole('radio', { name: /^代码会话/u })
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
          await expect.poll(() => page.getByRole('radio', { name: 'Code', exact: true }).first().getAttribute('aria-checked')).toBe('true')
        }
        await page.locator(name === 'phone' ? '.topbar .topbar-back' : '[data-project-return]').click()
        await delegated.waitFor()
        expect(await sessions.getAttribute('aria-checked')).toBe('true')

        const newTask = workbench.getByRole('button', { name: '派发任务', exact: true })
        await newTask.click()
        const plan = page.getByRole('dialog', { name: '派发任务', exact: true })
        const review = plan.getByRole('button', { name: '去对话确认' })
        expect(await review.isDisabled()).toBe(true)
        await plan.getByLabel('项目', { exact: true }).selectOption(projectId)
        await plan.getByLabel('执行方式').selectOption(preset.id)
        await plan.getByLabel('任务目标').fill('修复支付超时后无法重试的问题')
        await plan.getByLabel('验收要求').fill('覆盖网络异常，记录实际测试结果')
        expect(await plan.innerText()).toContain('等待「开发」完成')
        expect(await plan.innerText()).toContain('等待「测试」完成')
        await reachable(review)
        await capture(page, `${name}-${width}-dispatch-${scheme}`)
        const draft = page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true })
        if (scheme === 'light') {
          await review.click()
          await expect.poll(() => promptValue(draft)).toContain(preset.id)
          const text = await promptValue(draft)
          expect(text).toContain(projectId)
          expect(text).toContain('覆盖网络异常')
          expect(text).not.toContain('验证异常路径')
          expect(text).not.toContain(repoDir)
          if (name === 'phone') await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
          else
            await page.getByRole('radiogroup', { name: '视图切换', exact: true }).getByRole('radio', { name: '主页', exact: true }).click()
          await sessions.click()
        } else {
          if (name === 'phone') {
            await owner.json(`team-presets/${preset.id}`, {
              method: 'PATCH',
              body: { requestId: randomUUID(), baseRevision: preset.revision, notesShared: false },
            })
            await expect.poll(() => review.isDisabled()).toBe(true)
            await plan.getByLabel('执行方式').selectOption(preset.id)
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
        if (scheme === 'light') expect(await promptValue(draft)).toContain(preset.id)
        else expect(await promptValue(draft)).not.toContain(preset.id)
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
          const dispatchSwitch = profile.getByRole('switch', { name: '允许派出代码会话' })
          await dispatchSwitch.scrollIntoViewIfNeeded()
          expect(await dispatchSwitch.getAttribute('aria-checked')).toBe('true')
          await capture(page, `desktop-1440-agent-form-${scheme}`)
          await profile.getByRole('button', { name: '关闭资料', exact: true }).click()

          await roster.locator(`[data-agent-id="${onCall.id}"]`).click()
          const acpProfile = await openProfile(page, onCall.name)
          // The empty profile first opens the schedule list, then its creation form.
          await acpProfile.getByRole('button', { name: '新建定时', exact: true }).click()
          await acpProfile.getByRole('button', { name: '新建定时', exact: true }).click()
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
      body: { name: '发布统筹', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [], canDispatchCode: true },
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
      if (desktop) await page.getByRole('radio', { name: '我的 Agent', exact: true }).first().click()
      else await page.getByRole('navigation', { name: '工作台导航' }).getByRole('button', { name: '我的 Agent', exact: true }).click()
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
        await page.getByRole('button', { name: '打开会话列表', exact: true }).click()
        const drawer = page.getByRole('dialog', { name: '会话导航', exact: true })
        const section = drawer.locator('.agent-live-toggle')
        await drawer.locator('[data-agent-active-session]').first().press('Escape')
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
        await summary.click()
        const requests = notice.locator('[data-delegated-session]')
        await expect.poll(() => requests.count()).toBe(4)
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
        await roster.getByRole('button', { name: '协作', exact: true }).click()
        await workbench.waitFor()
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
      else expect(await workbench.getByRole('radio', { name: /^总览/u }).getAttribute('aria-checked')).toBe('true')

      await live.locator('.agent-live-all').click()
      const list = workbench.locator('.agent-wb-sessions')
      const rows = list.locator('.agent-wb-row-main[data-agent-session]')
      await expect.poll(() => rows.count()).toBe(6)
      await list.getByLabel('搜索代码会话', { exact: true }).fill('整理发版记录')
      await expect.poll(() => rows.count()).toBe(1)
      expect(await rows.innerText()).toContain('整理发版记录')
      if (desktop) {
        await rows.click()
        await page.locator('[data-project-return]').click()
        await expect.poll(() => rows.evaluate(node => node === document.activeElement)).toBe(true)
        expect(await list.getByLabel('搜索代码会话', { exact: true }).inputValue()).toBe('整理发版记录')
        await list.getByLabel('搜索代码会话', { exact: true }).fill('')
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
