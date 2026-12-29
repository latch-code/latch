import { chromium, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AppSnapshot, AutomationDetail, AutomationList, CustomAgentList, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { promptValue } from './helpers/prompt.ts'
import {
  motionEnded,
  noHorizontalOverflow,
  openHomeMore,
  openProfileSchedules,
  reachable,
  showSidebarSpace,
  tooltipText,
} from './helpers/layout.ts'

const OUT = 'test-results/agent-schedules'

const scheduled: HarnessPlugin = {
  id: 'schedule-fixture',
  name: 'Schedule fixture',
  version: '1',
  description: '',
  activate(context) {
    context.registerProvider({
      id: 'schedule-fixture',
      name: 'Schedule fixture',
      model: 'fixture',
      async *stream({ messages }) {
        yield { type: 'text', text: `echo: ${messages.findLast(message => message.role === 'user')?.content ?? ''}` }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}

/** A browser with the full data scope, which Agents need; `scopes` narrows what it may do. */
async function agentBrowser(page: Page, host: TestHost, owner: TestDevice, name: string, scopes?: string[]) {
  await enrollBrowser(page, host, { name })
  const id = host.host.security.devices.list().find(device => device.name === name)!.id
  const body = { dataScope: 'all', ...(scopes ? { scopes } : {}) }
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body })).status).toBe(200)
  await page.reload()
  await connected(page)
}

const choice = (page: Page, name: RegExp) => page.getByRole('menuitemradio', { name }).or(page.getByRole('radio', { name })).first()
const pad = (value: number) => String(value).padStart(2, '0')

/** Opens the conversation with 资料助手 from the list that stands where the sidebar stands (or a phone's tab). */
async function openConversation(page: Page) {
  const tabs = page.locator('.phone-tabs')
  if (await tabs.isVisible().catch(() => false)) {
    await tabs.getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    await page
      .getByRole('list', { name: '我的 Agent', exact: true })
      .getByRole('button', { name: /^资料助手/u })
      .click()
    return
  }
  const place = page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first()
  await showSidebarSpace(page, 'Agent 与聊天室')
  await expect.poll(() => place.getAttribute('aria-checked')).toBe('true')
  // The list stands in 我的 Agent's drawer on tablets, or in the persistent sidebar on desktop.
  const pageNav = page.locator('.agents-page').getByRole('navigation', { name: '我的 Agent', exact: true })
  const nav =
    (await pageNav.count()) > 0 ? pageNav : page.locator('#session-navigation').getByRole('navigation', { name: '我的 Agent', exact: true })
  await nav
    .getByRole('region', { name: '对话', exact: true })
    .getByRole('button', { name: /^资料助手/u })
    .click()
}

/** The profile leads to the schedules through 自动开始, even before the first one exists. */
async function openSchedules(page: Page) {
  await openConversation(page)
  // A profile left open since stays open on the same Agent: it starts again from its top.
  const open = page.getByRole('region', { name: '资料助手 的资料', exact: true })
  if (await open.isVisible().catch(() => false)) await page.getByRole('button', { name: '资料助手 的资料', exact: true }).first().click()
  await open.waitFor({ state: 'detached' })
  await page.getByRole('button', { name: '资料助手 的资料', exact: true }).first().click()
  const profile = page.getByRole('region', { name: '资料助手 的资料', exact: true }).last()
  await openProfileSchedules(profile)
  return profile
}

it('creates, runs, pauses and resumes a schedule, shows a missed time, and delivers results to the only chat', async () => {
  await mkdir(OUT, { recursive: true })
  // The Host's clock, moved forward to pass a scheduled time while the Host is "asleep".
  let shift = 0
  const host = await startTestHost({ now: () => Date.now() + shift, plugins: [scheduled] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const folder = join(host.root, 'notes')
    await mkdir(folder)
    expect((await owner.addFolders({ paths: [folder], name: 'notes' })).status).toBeLessThan(300)
    const project = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'notes')!
    await owner.json('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '资料助手',
        description: '查资料',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'schedule-fixture', model: 'fixture' },
        defaultProjectId: project.id,
      },
    })
    const agent = (await owner.json<CustomAgentList>('custom-agents')).agents[0]!
    const automations = async () => (await owner.json<AutomationList>('automations')).automations
    const detailOf = (id: string) => owner.json<AutomationDetail>(`automations/${id}`)

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await agentBrowser(page, host, owner, '定时 1440')
    await openSchedules(page)
    const form = page.getByRole('form', { name: '新建定时任务' })
    await form.getByRole('button', { name: '取消', exact: true }).click()
    expect(await automations()).toHaveLength(0)
    await page.getByText('没有定时任务', { exact: true }).waitFor()
    await page.screenshot({ path: `${OUT}/empty-1440.png` })

    // 新建: the work location is chosen by hand before it can be saved.
    await page.getByRole('button', { name: '新建定时', exact: true }).click()
    const at = new Date(Date.now() + 5 * 60_000)
    const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`
    await form.getByLabel('名称').fill('汇率周报')
    await form.getByLabel('几点').fill(time)
    await form.getByLabel('每次的输入').fill('整理本周汇率')
    // A schedule starts at home even when topics use a default project; choosing notes is explicit.
    await form.getByRole('button', { name: /^项目.*默认文件夹/u }).waitFor()
    await form.getByRole('button', { name: /^项目/u }).click()
    await choice(page, /notes/u).click()
    await page.screenshot({ path: `${OUT}/form-1440.png` })
    await form.getByRole('button', { name: '创建并启用', exact: true }).click()
    await expect.poll(async () => (await automations()).length).toBe(1)
    const [saved] = await automations()
    expect(saved).toMatchObject({
      name: '汇率周报',
      customAgentId: agent.id,
      projectId: project.id,
      schedule: { kind: 'daily', time },
      enabled: true,
      state: 'ready',
    })
    const card = page.getByRole('listitem', { name: '汇率周报' })
    await card.getByRole('button', { name: '暂停', exact: true }).waitFor()
    await expect.poll(() => card.evaluate(row => row === document.activeElement)).toBe(true)
    await card.getByText('整理本周汇率').waitFor()
    await card.getByText(/下次 /u).waitFor()

    // Inject read-only run history in a second view. The real schedule below must still have no runs.
    const history = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    history.setDefaultTimeout(15_000)
    try {
      await history.route(`**/link/api/automations/${saved!.id}`, async route => {
        const detail = await detailOf(saved!.id)
        const runs = [1, 2, 3].map(days => ({
          at: new Date(Date.now() - days * 86_400_000).toISOString(),
          state: days === 3 ? 'completed' : 'failed',
          trigger: 'schedule',
        }))
        await route.fulfill({ json: { ...detail, runs } })
      })
      await agentBrowser(history, host, owner, '定时变化')
      await openSchedules(history)
      const row = history.getByRole('listitem', { name: '汇率周报' })
      await row.getByText('最近 2 次运行均失败').waitFor({ timeout: 10_000 })
      await row.screenshot({ path: `${OUT}/repeated-failure.png`, animations: 'disabled' })
      await row.getByRole('button', { name: /运行记录/u }).click()
      await row.getByText('最近 2 次运行均失败').waitFor()
      await row.screenshot({ path: `${OUT}/repeated-folded.png`, animations: 'disabled' })
    } finally {
      await history.close()
    }
    expect((await detailOf(saved!.id)).runs).toHaveLength(0)

    // 立即运行 starts a session, listed in the run record, which opens the conversation.
    const sent: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/run')) sent.push(request.postDataJSON().requestId)
    })
    await card.getByRole('button', { name: '立即运行', exact: true }).click()
    await expect.poll(async () => (await detailOf(saved!.id)).runs[0]?.state, { timeout: 20_000 }).toBe('completed')
    expect(sent).toHaveLength(1)
    const ran = (await detailOf(saved!.id)).runs[0]!
    expect(ran).toMatchObject({ trigger: 'manual', state: 'completed' })
    const runRow = card.getByRole('button', { name: /立即运行|完成，打开对话/u }).last()
    await card.getByRole('button', { name: /完成，打开对话/u }).waitFor()
    await page.screenshot({ path: `${OUT}/ran-1440.png` })
    await runRow.click()
    await page.getByText('整理本周汇率').first().waitFor()
    const run = await owner.json<TaskDetail>(`tasks/${ran.sessionId}`)
    expect(run.summary.automationId).toBe(saved!.id)

    // 暂停 and 继续: the Host says it is off, then on again.
    await openSchedules(page)
    // A pause whose answer is lost keeps the request; retrying sends the same requestId.
    const toggles: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/enabled'))
        toggles.push(request.postDataJSON().requestId)
    })
    await page.route('**/link/api/automations/*/enabled', route => route.abort('timedout'), { times: 1 })
    await card.getByRole('button', { name: '暂停', exact: true }).click()
    await card.getByText('结果未知').waitFor()
    await page.screenshot({ path: `${OUT}/unknown-1440.png` })
    await card.getByRole('button', { name: '重试同一请求', exact: true }).click()
    await card.getByRole('button', { name: '继续', exact: true }).waitFor()
    expect(toggles).toHaveLength(2)
    expect(new Set(toggles).size).toBe(1)
    expect((await automations())[0]).toMatchObject({ enabled: false, state: 'off' })
    await card.getByRole('button', { name: '继续', exact: true }).click()
    await card.getByRole('button', { name: '暂停', exact: true }).waitFor()
    const resumed = (await automations())[0]!
    expect(resumed).toMatchObject({ enabled: true, state: 'ready' })

    // The Mac "sleeps" past the time: the Host records a missed time, keeps it on and does not catch it up.
    shift = Date.parse(resumed.nextRunAt!) - Date.now() + 90_000
    await expect.poll(async () => (await detailOf(saved!.id)).runs[0]?.state, { timeout: 10_000 }).toBe('missed')
    await card.getByText('错过 1 次').waitFor()
    await card.getByText('没有运行', { exact: true }).waitFor()
    // When and why are the count's tooltip.
    expect(await tooltipText(page, card.locator('.agent-schedule-missed .ui-hint-label'))).toMatch(/关机、睡眠或 Latch 没有运行/u)
    expect((await automations())[0]).toMatchObject({ enabled: true, state: 'ready' })
    expect((await detailOf(saved!.id)).runs.filter(item => item.sessionId)).toHaveLength(1)
    await page.screenshot({ path: `${OUT}/missed-1440.png` })

    // 编辑 changes the time and nothing else.
    await card.getByRole('button', { name: '编辑', exact: true }).click()
    const edit = page.getByRole('form', { name: '编辑定时任务' })
    await edit.getByRole('radio', { name: '工作日' }).click()
    await edit.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(async () => (await automations())[0]?.schedule.kind).toBe('weekdays')
    await card.getByText(new RegExp(`工作日 ${time}`, 'u')).waitFor()

    // The first chat receives the result card; the run remains a separate session.
    await page.getByRole('button', { name: '关闭资料', exact: true }).click()
    await openConversation(page)
    const input = page.getByRole('textbox', { name: '给资料助手发消息', exact: true })
    await input.fill('比较三家汇率接口')
    await input.press('Meta+Enter')
    const chat = async () => (await owner.json<AppSnapshot>('snapshot')).agentChats?.[agent.id]
    await expect.poll(async () => (await chat())?.state, { timeout: 15_000 }).toBe('ready')
    const current = await chat()
    if (current?.state !== 'ready') throw new Error('No confirmed chat')
    expect(current.sessionId).not.toBe(ran.sessionId)
    await page.getByRole('button', { name: '打开运行' }).first().waitFor()
    await page.screenshot({ path: `${OUT}/result-card-1440.png` })
    const chatInput = page.locator('.composer .cm-content:visible')
    await chatInput.fill('保留这份草稿')
    await page.getByRole('button', { name: '打开运行' }).first().click()
    const resume = page.getByRole('button', { name: '打开当前对话', exact: true })
    await reachable(resume)
    await page.screenshot({ path: `${OUT}/run-history-1440.png` })
    await resume.press('Enter')
    await expect.poll(() => promptValue(chatInput)).toBe('保留这份草稿')
    await context.close()
    // Back to the real time, which a new browser's enrollment is checked against.
    shift = 0

    // A phone: the same tab in the pushed Agent page, the form and the picker fit.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', reducedMotion: 'reduce' })
    const narrow = await phone.newPage()
    narrow.setDefaultTimeout(15_000)
    await agentBrowser(narrow, host, owner, '定时 390')
    await openSchedules(narrow)
    await narrow.getByRole('listitem', { name: '汇率周报' }).getByText('错过 1 次').waitFor()
    await motionEnded(narrow)
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/schedules-390-dark.png`, fullPage: true })
    await narrow.getByRole('button', { name: '新建定时', exact: true }).click()
    await narrow.getByRole('form', { name: '新建定时任务' }).waitFor()
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/form-390-dark.png`, fullPage: true })
    await narrow.getByRole('button', { name: '取消', exact: true }).click()
    await narrow.locator('.agent-profile-sheet .ui-sheet-close').first().click()
    await narrow.getByRole('button', { name: '打开运行' }).first().waitFor()
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/result-card-390-dark.png` })
    await phone.close()

    // The tab at the other widths and themes: a tablet, the narrowest phone, and a dark desktop.
    for (const [width, height, scheme] of [
      [768, 1024, 'light'],
      [320, 640, 'light'],
      [1440, 900, 'dark'],
    ] as const) {
      const sized = await browser.newContext({ viewport: { width, height }, colorScheme: scheme, reducedMotion: 'reduce' })
      const view = await sized.newPage()
      view.setDefaultTimeout(15_000)
      await agentBrowser(view, host, owner, `定时 ${width} ${scheme}`)
      // A tablet keeps the sidebar in a drawer.
      if (width >= 768 && width < 1024) await view.getByRole('button', { name: '打开会话列表', exact: true }).click()
      await openSchedules(view)
      await view.getByRole('listitem', { name: '汇率周报' }).getByText('错过 1 次').waitFor()
      await motionEnded(view)
      await noHorizontalOverflow(view)
      await view.screenshot({ path: `${OUT}/schedules-${width}-${scheme}.png`, fullPage: true })
      if (width < 768) await view.locator('.agent-profile-sheet .ui-sheet-close').first().click()
      else await view.getByRole('button', { name: '关闭资料', exact: true }).click()
      await view.getByRole('button', { name: '打开运行' }).first().waitFor()
      await noHorizontalOverflow(view)
      await view.screenshot({ path: `${OUT}/chat-${width}-${scheme}.png` })
      await sized.close()
    }

    // A device that may only view sees the schedules and why it cannot change them, and no actions.
    const viewing = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const viewer = await viewing.newPage()
    viewer.setDefaultTimeout(15_000)
    await agentBrowser(viewer, host, owner, '只看 1440', ['view'])
    await openConversation(viewer)
    await viewer.getByRole('button', { name: '资料助手 的资料', exact: true }).first().click()
    await viewer.getByRole('group', { name: '即将进行' }).getByText('汇率周报').waitFor()
    // A device that may only view gets no 编辑; the switch says it cannot.
    expect(await viewer.getByRole('group', { name: '即将进行' }).getByRole('button', { name: '编辑' }).count()).toBe(0)
    expect(await viewer.getByRole('switch', { name: '汇率周报 开启' }).isDisabled()).toBe(true)
    expect(await viewer.getByRole('button', { name: '新建定时' }).count()).toBe(0)
    expect(await viewer.getByRole('button', { name: '立即运行' }).count()).toBe(0)
    await viewing.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('turns the last direct request into an editable schedule, preserving the original and requiring activation', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [scheduled] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<{ id: string }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '资料助手',
        description: '整理资料',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'schedule-fixture', model: 'fixture' },
      },
    })
    const prompt = '每次都核对当周版本的测试结果'
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt },
    })
    const current = () => owner.json<TaskDetail>('tasks/' + sessionId)
    await expect.poll(async () => (await current()).summary.status).toBe('idle')
    await expect.poll(async () => (await current()).messages.some(message => message.outputsPending)).toBe(false)
    const before = (await current()).messages
    const schedules = async () => (await owner.json<AutomationList>('automations')).automations
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    await agentBrowser(page, host, owner, '复用任务')
    await openSchedules(page)
    const form = page.getByRole('form', { name: '新建定时任务' })
    const input = form.getByLabel('每次的输入')
    const copy = form.getByRole('button', { name: '填入上次要求', exact: true })
    await copy.waitFor()
    await input.fill('我的草稿')
    expect(await copy.count()).toBe(0)
    await input.fill('')
    await copy.press('Enter')
    expect(await input.inputValue()).toBe(prompt)
    expect(await input.evaluate(el => el === document.activeElement)).toBe(true)
    await form.getByRole('radio', { name: '每周', exact: true }).click()
    await form.getByLabel('名称').fill('每周回归')
    await form.getByLabel('名称').press('Enter')
    expect(await schedules()).toEqual([])
    await input.fill(prompt + '，按风险排序')
    await page.screenshot({ path: OUT + '/review-last-input.png' })
    // A lost receipt must survive closing the profile, even when its schedule has already appeared.
    const requests: string[] = []
    await page.route('**/link/api/automations', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      requests.push(String(route.request().postDataJSON().requestId))
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      if (requests.length <= 2) return route.abort('timedout')
      return route.fulfill({ response })
    })
    await form.getByRole('button', { name: '创建并启用', exact: true }).click()
    const retry = page.getByRole('button', { name: '重试同一请求', exact: true })
    await retry.click()
    await expect.poll(() => requests.length).toBe(2)
    await form.getByText('结果未知', { exact: true }).waitFor()
    const profile = page.getByRole('region', { name: '资料助手 的资料', exact: true })
    await profile.getByRole('button', { name: '关闭资料', exact: true }).click()
    await profile.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '资料助手 的资料', exact: true }).first().click()
    await openProfileSchedules(profile)
    const create = profile.getByRole('button', { name: '新建定时', exact: true })
    await create.waitFor()
    expect(await create.isDisabled()).toBe(true)
    await page.setViewportSize({ width: 320, height: 700 })
    await retry.waitFor()
    await motionEnded(page)
    await noHorizontalOverflow(page, profile)
    await reachable(retry)
    const recovery = profile.locator('.agent-write-recovery')
    const stopWaiting = recovery.getByRole('button', { name: '放弃等待', exact: true })
    await reachable(stopWaiting)
    for (const button of [retry, stopWaiting]) {
      expect(await button.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44)
    }
    expect(
      await recovery.locator('.ui-notice-text').evaluate(el => el.clientWidth / el.closest('.agent-write-recovery')!.clientWidth),
    ).toBeGreaterThan(0.7)
    const id = recovery.locator('summary')
    await id.press('Enter')
    expect(await recovery.locator('.agent-request-id').innerText()).toBe(requests[0])
    await noHorizontalOverflow(page, recovery)
    await id.press('Enter')
    await id.blur()
    await page.screenshot({ path: OUT + '/recover-create-320.png' })
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    await expect.poll(() => create.isEnabled()).toBe(true)
    const recovered = profile.getByRole('listitem', { name: '每周回归', exact: true })
    await expect.poll(() => recovered.evaluate(row => row === document.activeElement)).toBe(true)
    expect(requests).toHaveLength(3)
    expect(new Set(requests).size).toBe(1)
    await expect.poll(async () => (await schedules()).length).toBe(1)
    const [row] = await schedules()
    expect(row.schedule).toMatchObject({ kind: 'weekly', day: 1, time: '09:00' })
    expect((await owner.json<AutomationDetail>('automations/' + row.id)).automation.prompt).toBe(prompt + '，按风险排序')
    expect((await current()).messages).toEqual(before)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('opens the exact scheduled result from the desktop and phone overviews', async () => {
  await mkdir(OUT, { recursive: true })
  let shift = 0
  const host = await startTestHost({ now: () => Date.now() + shift, plugins: [scheduled] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(15_000)
    await agentBrowser(page, host, owner, '回访结果')
    // Every schedule names its Agent: there is no built-in one to leave it to.
    const agent = await owner.json<{ id: string }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '回访', description: '', harnessId: 'standard', mode: 'agent', skills: [] },
    })
    const due = new Date(Date.now() + 120_000)
    due.setSeconds(0, 0)
    const scheduledFor = { kind: 'daily', time: `${pad(due.getHours())}:${pad(due.getMinutes())}` }
    for (const [name, prompt] of [
      ['周报摘要', '整理本周已经完成的三件事'],
      ['会议提纲', '整理明天例会的议题'],
    ]) {
      await owner.json('automations', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          customAgentId: agent.id,
          name,
          prompt,
          model: { providerId: 'schedule-fixture', model: 'fixture' },
          schedule: scheduledFor,
          notify: false,
          enabled: true,
        },
      })
    }
    shift = due.getTime() - Date.now()
    await expect
      .poll(
        async () =>
          (await owner.json<AutomationList>('automations')).automations.filter(
            row => row.lastRun?.state === 'completed' && row.lastRun?.trigger === 'schedule',
          ).length,
        { timeout: 20_000 },
      )
      .toBe(2)
    shift = 0
    await showSidebarSpace(page, 'Agent 与聊天室')
    await page.getByRole('button', { name: '总览', exact: true }).first().click()
    await openHomeMore(page.locator('.agents-home'))
    const results = page.getByRole('region', { name: '最近定时结果', exact: true })
    await results.getByRole('button', { name: /周报摘要.*查看这次结果/u }).waitFor()
    await page.screenshot({ path: `${OUT}/overview-results-1440.png`, animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/overview-results-390-dark.png`, animations: 'disabled' })
    await results.getByRole('button', { name: /会议提纲.*查看这次结果/u }).click()
    await page.locator('.transcript-shell').getByText('echo: 整理明天例会的议题', { exact: true }).waitFor()
    expect(await page.locator('.transcript-shell').getByText('echo: 整理本周已经完成的三件事', { exact: true }).count()).toBe(0)
    const back = page.getByRole('button', { name: '打开当前对话', exact: true })
    await reachable(back)
    expect((await back.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/run-history-390-dark.png` })
    await back.click()
    const fresh = page.getByRole('textbox', { name: '给回访发消息', exact: true })
    await fresh.waitFor()
    expect(await promptValue(fresh)).toBe('')
    expect((await owner.json<AppSnapshot>('snapshot')).agentChats?.[agent.id]?.state).toBe('empty')
    await page.close()

    // Only this second browser sees an unresolved start without a session and a confirmed quiet completion.
    const review = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
    review.setDefaultTimeout(10_000)
    await review.route('**/link/api/snapshot*', async route => {
      const response = await fetchUnconditional(route)
      if (!response.ok()) return route.fulfill({ response })
      const snapshot: AppSnapshot = await response.json()
      for (const record of snapshot.automations ?? []) {
        const run = record.lastRun
        if (!run || record.customAgentId !== agent.id) continue
        if (record.name === '周报摘要') {
          record.lastRun = { at: run.at, trigger: 'schedule', state: 'unknown' }
          record.state = 'paused'
          record.enabled = false
          delete record.nextRunAt
        } else if (record.name === '会议提纲') run.quiet = true
      }
      return fulfillModifiedJson(route, response, snapshot)
    })
    await agentBrowser(review, host, owner, '结果待核对')
    const writes: string[] = []
    review.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/run')) writes.push(request.method())
    })
    await review.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    // A result nobody can vouch for opens 「更多」 by itself.
    const unresolved = review.getByRole('region', { name: '最近定时结果', exact: true })
    const check = unresolved.getByRole('button', { name: /周报摘要.*结果未知.*查看定时记录/u })
    await check.waitFor()
    expect(await unresolved.getByRole('listitem').count()).toBe(1)
    await noHorizontalOverflow(review, unresolved)
    await check.click()
    await review.getByRole('region', { name: '回访 的资料', exact: true }).getByRole('listitem', { name: '周报摘要' }).waitFor()
    expect(writes).toEqual([])
    await review.close()
  } finally {
    await browser.close()
    await host.close()
  }
})
