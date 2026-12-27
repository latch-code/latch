import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { AppSnapshot, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, reachable, settleShell } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'
import { stillMotion } from './helpers/visual.ts'

const output = 'test-results/agent-project-sessions'
const projectName = '结算台'
const firstName = '值班搭档'
const recipientName = '发布协调'
const askRecipient = '问' + recipientName
const waitingTitle = '退款入口 · 核对重试规则'
const finishedTitle = '订单列表 · 修复筛选'
const otherTitle = '归档报表 · 校对标题'
const privateTitle = '发布前和我核对重要改动'
const runningTitle = '支付回调 · 验证重复通知'
const question = '结算台项目哪些 session 需要我处理？'
const answer = '退款入口还在等你确认重试规则。'

async function enroll(page: Page, host: TestHost, owner: TestDevice) {
  const name = '项目会话验收'
  await enrollBrowser(page, host, { name })
  const id = host.host.security.devices.list().find(device => device.name === name)!.id
  expect((await owner.confirmed('devices/' + id, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
  await page.reload()
  await connected(page)
  return id
}

async function project(host: TestHost, owner: TestDevice, name: string) {
  const folder = join(host.root, name)
  await mkdir(folder)
  expect((await owner.addFolders({ paths: [folder], name })).ok).toBe(true)
  return (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(row => row.name === name)!.id
}

/** A workbench value picker: its trigger is named 「label：value」. */
const pickerOf = (scope: Locator | Page, label: string) =>
  scope.getByRole('button', { name: new RegExp('^' + label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '：', 'u') })

/** Opens the picker and chooses `value` with the pointer. */
async function choose(page: Page, picker: Locator, value: string) {
  await picker.click()
  await page.getByRole('menuitemradio', { name: value, exact: true }).filter({ visible: true }).click()
}

async function capture(page: Page, name: string) {
  await noHorizontalOverflow(page)
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', caret: 'hide' })
}

it('goes from the project overview or a personal chat to the exact Code session and back, using only visible evidence', async () => {
  const toolResults: string[] = []
  let finishRunning!: () => void
  const running = new Promise<void>(resolve => {
    finishRunning = resolve
  })
  const model: HarnessPlugin = {
    id: 'project-helper',
    name: 'Project helper',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider({
        id: 'project-helper',
        name: 'Project helper',
        model: 'fixture',
        async *stream({ messages }) {
          const prompt = messages.findLast(row => row.role === 'user')?.content ?? ''
          const last = messages.at(-1)
          if (last?.role === 'tool' && prompt === question) {
            toolResults.push(String(last.content))
            yield { type: 'text', text: answer }
          } else if (prompt === question) {
            yield {
              type: 'tool-call',
              call: { id: randomUUID(), name: 'list_project_sessions', arguments: { project: projectName, view: 'attention' } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          } else if (prompt === runningTitle) {
            yield { type: 'text', text: '正在核对重复通知。' }
            await running
          } else if (prompt === waitingTitle && last?.role !== 'tool') {
            yield {
              type: 'tool-call',
              call: { id: randomUUID(), name: 'write_file', arguments: { path: 'retry.md', content: 'Review retry limit.' } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          } else {
            yield { type: 'text', text: '已记录。' }
          }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ demo: false, providerId: 'project-helper', plugins: [model] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const projectId = await project(host, owner, projectName)
    const otherId = await project(host, owner, '报表项目')
    const agent = await owner.json<{ id: string; revision: number }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: firstName,
        harnessId: 'standard',
        mode: 'agent',
        defaultProjectId: projectId,
        model: { providerId: 'project-helper', model: 'fixture' },
      },
    })
    const start = async (prompt: string, workspaceId: string, status: string, customAgentId?: string) => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt, workspaceId, mode: 'agent', ...(customAgentId ? { customAgentId } : {}) },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status).toBe(status)
      return sessionId
    }
    const waitingId = await start(waitingTitle, projectId, 'waiting-approval')
    await start(finishedTitle, projectId, 'idle')
    await start(runningTitle, projectId, 'running')
    await start(otherTitle, otherId, 'idle')
    await start(privateTitle, projectId, 'idle', agent.id)
    const approval = (await owner.json<TaskDetail>('tasks/' + waitingId)).approvals[0]!
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    await stillMotion(page.context())
    const deviceId = await enroll(page, host, owner)
    await mkdir(output, { recursive: true })
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('button', { name: '总览', exact: true }).first().click()
    const home = page.locator('.agents-home').filter({ visible: true })
    await home.waitFor()
    expect(await home.getByRole('region', { name: '项目会话', exact: true }).count()).toBe(0)
    expect(await home.getByText(waitingTitle, { exact: true }).count()).toBe(0)
    await home.getByText(privateTitle, { exact: true }).first().waitFor()
    const pending = home.getByRole('button', { name: /结算台.*梳理 1 项待办/u })
    const draft = home.getByRole('textbox', { name: '任务草稿' })
    await pending.waitFor()
    await capture(page, 'agent-home')
    for (const [width, height] of [
      [320, 700],
      [390, 844],
      [820, 1024],
      [1440, 900],
    ] as const) {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      await pending.waitFor()
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await reachable(pending)
        expect(await home.locator('.agent-draft-owner > span:last-child').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
        await capture(page, `project-draft-${width}-${colorScheme}`)
      }
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await pending.click()
    const proposal = await draft.inputValue()
    expect(proposal).toContain(projectName)
    expect(proposal).toContain('先不要审批')
    for (const text of [waitingTitle, otherTitle, privateTitle, projectId, waitingId]) expect(proposal).not.toContain(text)
    expect(toolResults).toEqual([])
    expect((await owner.json<TaskDetail>('tasks/' + waitingId)).approvals[0]?.id).toBe(approval.id)
    await draft.fill('保留另一个计划')
    expect(await pending.count()).toBe(0)
    await draft.fill('')
    await pending.waitFor()
    await page.getByRole('radio', { name: '项目与代码', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('button', { name: '查看项目会话', exact: true }).filter({ visible: true }).first().click()
    const region = page.getByRole('region', { name: '项目会话', exact: true })
    const picker = pickerOf(region, '项目')
    await choose(page, picker, projectName)
    const row = region.getByRole('button', { name: new RegExp(waitingTitle, 'u') })
    await row.waitFor()
    expect(await region.getByText(otherTitle, { exact: true }).count()).toBe(0)
    expect(await region.getByText(privateTitle, { exact: true }).count()).toBe(0)
    // The user should be able to read a real project and get back to the same row on every layout.
    for (const [width, height] of [
      [1440, 900],
      [834, 1112],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height })
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await row.scrollIntoViewIfNeeded()
        await capture(page, 'overview-' + width + '-' + theme)
      }
    }
    // The same project browser stays mounted when moving from phone to wide layout.
    await row.focus()
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect.poll(() => row.evaluate(el => document.activeElement === el)).toBe(true)
    await page.keyboard.press('Enter')
    await page
      .locator('[data-approval-id="' + approval.id + '"]')
      .filter({ visible: true })
      .first()
      .waitFor()
    await page.getByRole('button', { name: '返回项目会话', exact: true }).click()
    expect(await picker.getAttribute('aria-label')).toBe('项目：' + projectName)
    await expect.poll(() => row.evaluate(el => document.activeElement === el)).toBe(true)

    await region.getByRole('button', { name: '最近', exact: true }).click()
    await region.getByRole('button', { name: '标记已查看', exact: true }).click()
    await choose(page, pickerOf(region, '时间范围'), '上次标记后')
    const mark = region.locator('time[datetime]').filter({ hasText: '已标记至' })
    await mark.waitFor()
    await capture(page, 'reading-mark')
    // Choosing whom to ask is a keyboard path: the picker opens with the keys in its menu, Escape closes it back onto
    // the picker, ↓ reopens it, and Enter chooses. The only Agent, once chosen, is plain text, so 问 takes the keys.
    await region.getByRole('button', { name: '问助手', exact: true }).click()
    const recipient = pickerOf(region, '提问对象')
    expect(await recipient.getAttribute('aria-label')).toBe('提问对象：请选择')
    expect(await region.getByRole('button', { name: '问助手', exact: true }).isDisabled()).toBe(true)
    const focusedRole = () => page.evaluate(() => document.activeElement?.getAttribute('role'))
    await expect.poll(focusedRole).toBe('menuitemradio')
    await page.keyboard.press('Escape')
    await expect.poll(() => recipient.evaluate(el => document.activeElement === el)).toBe(true)
    await page.keyboard.press('ArrowDown')
    await expect.poll(focusedRole).toBe('menuitemradio')
    for (let step = 0; step < 4; step++) {
      if ((await page.evaluate(() => document.activeElement?.textContent ?? '')).includes(firstName)) break
      await page.keyboard.press('ArrowDown')
    }
    await page.keyboard.press('Enter')
    const askChosen = region.getByRole('button', { name: '问' + firstName, exact: true })
    await expect.poll(() => askChosen.evaluate(el => document.activeElement === el)).toBe(true)
    expect(await region.locator('.project-work-recipient').textContent()).toBe('提问对象：' + firstName)
    // A second device renames the chosen assistant. The project retains its ID and displays the current name.
    await owner.json('custom-agents/' + agent.id, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, name: recipientName },
    })
    const selected = region.getByRole('button', { name: askRecipient, exact: true })
    await selected.waitFor()
    await capture(page, 'ask-selected')
    expect(toolResults).toEqual([])
    await selected.click()
    const input = page.locator('.composer .cm-content:visible')
    await expect.poll(() => promptValue(input)).toContain(projectName)
    const suggested = await promptValue(input)
    expect(suggested).toContain('自我上次标记')
    expect(suggested).toContain('也包括标记之前留下的事项')
    expect(suggested).not.toContain(projectId)
    expect(toolResults).toEqual([])
    await input.fill('保留我的草稿。')
    await page.getByRole('button', { name: askRecipient, exact: true }).click()
    await choose(page, pickerOf(page, '要问哪个项目？'), projectName)
    await page.getByRole('button', { name: '填入项目问题', exact: true }).click()
    const combined = await promptValue(input)
    expect(combined).toMatch(/^保留我的草稿。/u)
    expect(combined).toContain(projectName)
    expect(toolResults).toEqual([])
    await input.fill(question)
    await input.press('Meta+Enter')
    // The settled answer belongs both to the transcript and to the renamed Agent's list preview.
    await page.getByLabel('会话记录', { exact: true }).getByText(answer, { exact: true }).waitFor()
    await page
      .getByRole('navigation', { name: '我的 Agent', exact: true })
      .getByRole('button', { name: new RegExp('^' + recipientName, 'u') })
      .getByText(answer, { exact: true })
      .waitFor()
    expect(toolResults).toHaveLength(1)
    expect(toolResults[0]).toContain(waitingId)
    expect(toolResults[0]).not.toContain(otherTitle)
    expect(toolResults[0]).not.toContain(privateTitle)
    const sources = page.getByRole('region', { name: '项目会话结果', exact: true })
    const source = sources.getByRole('button', { name: new RegExp(waitingTitle, 'u') })
    await source.waitFor()
    await input.fill('我正在整理下一条问题。')
    await source.scrollIntoViewIfNeeded()
    await capture(page, 'chat-sources')
    await source.click()
    await page
      .locator('[data-approval-id="' + approval.id + '"]')
      .filter({ visible: true })
      .first()
      .waitFor()
    await page.getByRole('button', { name: '返回 Agent 聊天', exact: true }).filter({ visible: true }).first().click()
    await source.waitFor()
    expect(await promptValue(input)).toBe('我正在整理下一条问题。')
    expect((await owner.confirmed('devices/' + deviceId, { method: 'PATCH', body: { dataScope: 'work' } })).ok).toBe(true)
    await expect.poll(() => source.count()).toBe(0)
  } finally {
    finishRunning()
    await browser.close()
    await host.close()
  }
})

// The picker and list run against the normal Host snapshot. Only the extra summary rows are synthetic.
it('keeps project filtering local and the project list bounded with a thousand Code sessions', async () => {
  const host = await startTestHost()
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const a = await project(host, owner, '结算台')
    const b = await project(host, owner, '工单台')
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '准备历史样本', mode: 'chat', workspaceId: a },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status).toBe('idle')
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const asOf = new Date(Date.now() - 60_000).toISOString()
    let complete = true
    await page.route('**/link/api/snapshot*', async route => {
      const response = await fetchUnconditional(route)
      const snapshot = (await response.json()) as AppSnapshot
      const original = snapshot.tasks?.find(task => task.id === sessionId)
      if (!original) return route.fulfill({ response })
      const tasks = Array.from({ length: 1000 }, (_, n) => ({
        ...original,
        id: 'project-perf-' + n,
        workspaceId: n % 2 ? b : a,
        title: (n % 2 ? '工单' : '结算') + ' ' + n,
        updatedAt: n === 872 ? asOf : new Date(Date.parse(asOf) - 1).toISOString(),
      }))
      return fulfillModifiedJson(route, response, { ...snapshot, tasks, tasksComplete: complete, tasksAsOf: complete ? asOf : undefined })
    })
    await enroll(page, host, owner)
    await page.getByRole('radio', { name: '项目与代码', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('button', { name: '查看项目会话', exact: true }).filter({ visible: true }).first().click()
    const section = page.getByRole('region', { name: '项目会话', exact: true })
    const picker = pickerOf(section, '项目')
    await choose(page, picker, '结算台')
    await section.getByRole('button', { name: '最近', exact: true }).click()
    const rows = section.locator('[data-project-session-link]')
    await rows.first().waitFor()
    const details = new Set<string>()
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (/^\/link\/api\/tasks\/[^/]+(?:\/|$)/u.test(path) && request.method() === 'GET') details.add(path)
    })
    const timings: number[] = []
    for (let i = 0; i < 18; i++) {
      const name = i % 2 ? '结算' : '工单'
      await picker.click()
      const option = page.getByRole('menuitemradio', { name: i % 2 ? '结算台' : '工单台', exact: true }).filter({ visible: true })
      await option.waitFor()
      // Start on the choice and stop on the frame after the new project's entries render.
      const elapsed = await option.evaluate(
        async (element, { name }) => {
          const parent = element.closest('section.project-work')!
          const start = performance.now()
          ;(element as HTMLElement).click()
          return new Promise<number>((resolve, reject) => {
            const rendered = () => {
              if (parent.querySelector('[data-project-session-link]')?.textContent?.includes(name)) {
                requestAnimationFrame(() => resolve(performance.now() - start))
              } else if (performance.now() - start > 5000) {
                reject(new Error('The selected project did not render'))
              } else requestAnimationFrame(rendered)
            }
            requestAnimationFrame(rendered)
          })
        },
        { name },
      )
      if (i >= 2) timings.push(elapsed)
      expect(await rows.count()).toBeLessThanOrEqual(5)
    }
    await section.getByRole('button', { name: '查看更多会话' }).click()
    const expandedRows = await rows.count()
    expect(expandedRows).toBeGreaterThan(5)
    expect(expandedRows).toBeLessThanOrEqual(12)
    const search = section.getByRole('searchbox', { name: '筛选会话标题' })
    await search.fill('结算 872')
    await expect.poll(() => rows.count()).toBe(1)
    expect(await rows.first().innerText()).toContain('结算 872')
    await search.fill('工单 871')
    await expect.poll(() => rows.count()).toBe(0)
    await search.fill('')
    const range = pickerOf(section, '时间范围')
    const mark = section.getByRole('button', { name: '标记已查看' })
    await mark.click()
    await choose(page, range, '上次标记后')
    await expect.poll(() => rows.count()).toBe(1)
    expect(await rows.first().innerText()).toContain('结算 872')
    expect(await section.locator('time').filter({ hasText: '已标记至' }).getAttribute('datetime')).toBe(asOf)
    await choose(page, picker, '工单台')
    await range.click()
    await page.getByRole('menuitemradio', { name: '全部时间', exact: true }).filter({ visible: true }).waitFor()
    expect(await page.getByRole('menuitemradio', { name: '上次标记后', exact: true }).filter({ visible: true }).count()).toBe(0)
    await page.keyboard.press('Escape')
    expect([...details]).toEqual([])
    complete = false
    await page.reload()
    await connected(page)
    await page.getByRole('radio', { name: '项目与代码', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('button', { name: '查看项目会话', exact: true }).filter({ visible: true }).first().click()
    await choose(page, picker, '结算台')
    await section.getByRole('button', { name: '最近', exact: true }).click()
    await choose(page, range, '上次标记后')
    expect(await mark.isDisabled()).toBe(true)
    expect(await section.locator('time').filter({ hasText: '已标记至' }).getAttribute('datetime')).toBe(asOf)
    await mkdir(output, { recursive: true })
    const ordered = timings.toSorted((x, y) => x - y)
    const percentile = (p: number) => Math.round(ordered[Math.ceil(ordered.length * p) - 1]! * 10) / 10
    await writeFile(
      join(output, 'project-filter.json'),
      JSON.stringify(
        {
          sessions: 1000,
          samples: timings.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
          expandedRows,
          detailRequests: details.size,
        },
        null,
        2,
      ) + '\n',
    )
  } finally {
    await browser.close()
    await host.close()
  }
})
