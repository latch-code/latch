import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { chromium, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, PluginReplySummary, TaskDetail } from '@latch-code/protocol'
import type { PluginAgentBridge } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openHomeMore, reachable, showSidebarSpace } from './helpers/layout.ts'
import { stillMotion, VISUAL_VIEWPORTS } from './helpers/visual.ts'

async function openReply(page: Page) {
  await showSidebarSpace(page, 'Agent 与聊天室')
  await page
    .getByRole('navigation', { name: '我的 Agent', exact: true })
    .getByRole('button', { name: /^文档助手/u })
    .first()
    .click()
  await page
    .getByRole('radiogroup', { name: '视图切换', exact: true })
    .filter({ visible: true })
    .getByRole('radio', { name: /^主页/u })
    .click()
  const workbench = page.locator('[data-agent-workbench]')
  const review = workbench.getByRole('button', { name: /审阅外部消息回复/u })
  await review.click()
  return page.getByRole('dialog', { name: '回复原消息' })
}

it('reviews the full reply to one bound message and checks an unknown delivery without sending again', async () => {
  const sends: Array<{ text: string; to: string | undefined }> = []
  let bridge: PluginAgentBridge | undefined
  const conversation = { key: 'a'.repeat(64), kind: 'private' as const }
  const body = '上午的周报已经整理完成。'.repeat(70) + '最后一项尚未定。'
  const internal = '已整理内部资料，等待你决定。'
  let answer = body
  let suggest = true
  const host = await startTestHost({
    providerId: 'source-model',
    plugins: [
      {
        id: 'source-chat',
        name: '消息连接器',
        version: '1',
        description: '',
        activate(context) {
          bridge = context.agents
          context.agents!.registerReplyHandler!(
            async call => {
              call.authorize()
              sends.push({ text: call.text, to: call.target.original })
              return call.target.original === 'third' ? { status: 'sent', receipt: 'fixture-delivered' } : { status: 'unknown' }
            },
            { outboundTools: [] },
          )
          context.registerProvider({
            id: 'source-model',
            name: 'Source fixture',
            model: 'local',
            async *stream() {
              yield { type: 'text', text: suggest ? ['```latch-reply', answer, '```'].join('\n') : internal }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  const shots = 'test-results/source-replies'
  try {
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '文档助手', harnessId: 'standard', mode: 'agent', skills: [] },
    })
    const { sessionId } = await bridge!.trigger({
      requestId: 'event-1000001',
      threadKey: 'thread-1',
      agentId: agent.id,
      title: '文档组私聊',
      prompt: '请整理今天的周报。',
      reply: {
        conversation,
        account: '文档机器人',
        destination: '文档组私聊',
        message: '请整理今天的周报。',
        target: { original: 'first' },
      },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await expect
      .poll(
        async () => (await owner.json<{ replies: PluginReplySummary[] }>(`tasks/${sessionId}/source-replies?summary=1`)).replies[0]?.status,
      )
      .toBe('draft')
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const listQueries = new Set<string>()
    let detailReads = 0
    page.on('request', request => {
      const url = new URL(request.url())
      if (request.method() === 'GET' && url.pathname.startsWith(`/link/api/tasks/${sessionId}/source-replies/`)) detailReads++
      if (request.method() === 'GET' && url.pathname === `/link/api/tasks/${sessionId}/source-replies`) listQueries.add(url.search)
    })
    await enrollBrowser(page, host, { name: '回复审阅' })
    const device = host.host.security.devices.list().find(item => item.name === '回复审阅')!
    expect(
      (
        await owner.confirmed(`devices/${device.id}`, {
          method: 'PATCH',
          body: { dataScope: 'all', scopes: ['view', 'run', 'approve:standard', 'approve:elevated', 'admin'] },
        })
      ).status,
    ).toBe(200)
    await page.reload()
    await connected(page)
    const workbench = page.locator('[data-agent-workbench]')
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await page.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).click()
    const home = page.locator('.agents-home:visible')
    const quick = home.getByRole('button', { name: /1 条待审回复.*审阅草稿/u })
    const dialog = page.getByRole('dialog', { name: '回复原消息' })
    await quick.waitFor()
    expect(detailReads).toBe(0)
    await quick.press('Enter')
    await dialog.getByText('文档机器人', { exact: true }).waitFor()
    await dialog.getByText('文档组私聊', { exact: true }).waitFor()
    await dialog.getByText(body, { exact: true }).waitFor()
    expect(detailReads).toBe(1)
    expect(sends).toEqual([])
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await expect.poll(() => quick.evaluate(button => document.activeElement === button)).toBe(true)
    // The overview must never guess between drafts to different recipients.
    const second = await bridge!.trigger({
      requestId: 'event-1000099',
      threadKey: 'thread-2',
      agentId: agent.id,
      title: '设计组私聊',
      prompt: '请整理设计稿。',
      reply: {
        conversation: { ...conversation, key: 'b'.repeat(64) },
        account: '文档机器人',
        destination: '设计组私聊',
        message: '请整理设计稿。',
        target: { original: 'other' },
      },
    })
    await home.getByRole('button', { name: /2 条待审回复.*去主页处理/u }).click()
    const review = workbench.getByRole('button', { name: /审阅外部消息回复/u })
    await expect.poll(() => review.count()).toBe(2)
    expect(await dialog.count()).toBe(0)
    const path = `tasks/${second.sessionId}/source-replies`
    const other = (await owner.json<{ replies: PluginReplySummary[] }>(path + '?summary=1')).replies[0]
    await owner.json(path + '/' + other.id + '/decision', {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: other.revision, decision: 'reject' },
    })
    expect(sends).toEqual([])
    await expect.poll(() => review.count()).toBe(1)
    await review.click()
    await dialog.getByText('文档机器人', { exact: true }).waitFor()
    await dialog.getByText('文档组私聊', { exact: true }).waitFor()
    await dialog.getByText(body, { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '编辑草稿' }).click()
    const changed = body.replace('最后一项尚未定。', '最后一项已确认。')
    await dialog.getByRole('textbox', { name: '将发送的完整正文' }).fill(changed)
    await dialog.getByRole('button', { name: '保存草稿' }).click()
    await dialog.getByText(changed, { exact: true }).waitFor()
    expect(sends).toHaveLength(0)
    // Keep unsaved edits visible when another device revises the draft. The next approval must review that revision.
    await dialog.getByRole('button', { name: '编辑草稿' }).click()
    await dialog.getByRole('textbox', { name: '将发送的完整正文' }).fill('本机未保存的草稿。')
    const pending = (await owner.json<{ replies: PluginReplySummary[] }>(`tasks/${sessionId}/source-replies?summary=1`)).replies[0]!
    await owner.json(`tasks/${sessionId}/source-replies/${pending.id}/draft`, {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: pending.revision, text: '另一个设备提供了时间更新。' },
    })
    await dialog.getByText('草稿已在别处更新。请核对最新内容后再修改。').waitFor()
    expect(await dialog.getByRole('textbox', { name: '将发送的完整正文' }).inputValue()).toBe('本机未保存的草稿。')
    await dialog.getByRole('button', { name: '查看最新内容' }).click()
    await dialog.getByText('另一个设备提供了时间更新。', { exact: true }).waitFor()
    const approved = '今天的周报已整理完成。最后一项的负责人已经确认，请在原文档中查看本周决策和明日安排。'
    await dialog.getByRole('button', { name: '编辑草稿' }).click()
    await dialog.getByRole('textbox', { name: '将发送的完整正文' }).fill(approved)
    await dialog.getByRole('button', { name: '保存草稿' }).click()
    await dialog.getByText(approved, { exact: true }).waitFor()
    const settings = dialog.locator('details.source-reply-policy')
    await dialog.getByText('后续消息 · 先审后发').click()
    await dialog.getByText('可在运行这个 Agent 的电脑上开启直接回复。').waitFor()
    expect(await dialog.getByRole('button', { name: '开启直接回复' }).count()).toBe(0)
    const desktop = await context.newPage()
    await desktop.addInitScript(() => {
      Object.defineProperty(window, 'latchShell', { value: { kind: 'electron', devMode: false, platform: 'darwin' } })
    })
    // Mirror the local desktop transport for this page; the Host still checks the device over its real socket.
    await desktop.route('**/link/api/snapshot*', async route => {
      const response = await fetchUnconditional(route)
      const snapshot: AppSnapshot = await response.json()
      await fulfillModifiedJson(route, response, { ...snapshot, device: { ...snapshot.device, listener: 'unix' } })
    })
    for (const pattern of ['**/source-replies/*/policy', '**/link/api/confirmations/*']) {
      await desktop.route(pattern, async route => {
        const req = route.request()
        const confirmation = req.headers()['x-latch-confirmation']
        const result = await owner.request(new URL(req.url()).pathname.replace('/link/api/', ''), {
          method: req.method(),
          ...(req.postData() ? { body: req.postDataJSON() } : {}),
          ...(confirmation ? { headers: { 'x-latch-confirmation': confirmation } } : {}),
        })
        await route.fulfill({ status: result.status, contentType: 'application/json', body: await result.text() })
      })
    }
    await desktop.goto(page.url())
    await connected(desktop)
    desktop.setDefaultTimeout(10_000)
    const local = await openReply(desktop)
    await local.getByText('后续消息 · 先审后发').click()
    await local.getByRole('button', { name: '开启直接回复' }).click()
    if (host.presence.mode === 'manual') {
      await host.presence.waitForRequest()
      host.presence.approveNext()
    }
    await local.getByText('后续消息 · 直接回复').waitFor()
    await desktop.close()
    await dialog.getByText('后续消息 · 直接回复').waitFor()
    if ((await settings.getAttribute('open')) === null) await dialog.getByText('后续消息 · 直接回复').click()
    await dialog.getByText('这份草稿仍需审阅。').waitFor()
    expect(sends).toHaveLength(0)
    await mkdir(shots, { recursive: true })
    for (const viewport of VISUAL_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await reachable(dialog.getByRole('button', { name: '批准并发送' }))
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${shots}/review--${viewport.name}--${scheme}.png`, animations: 'disabled' })
      }
    }
    await dialog.getByRole('button', { name: '恢复先审后发' }).click()
    await dialog.getByText('后续消息 · 先审后发').waitFor()
    await dialog.getByRole('button', { name: '批准并发送' }).click()
    await dialog.getByText('发送结果未知', { exact: true }).waitFor()
    await dialog.getByRole('button', { name: '核对发送状态' }).click()
    expect(await dialog.getByRole('button', { name: '批准并发送' }).count()).toBe(0)
    await dialog.getByText('已核对，仍未收到可确认送达的回执。').waitFor()
    expect(sends).toEqual([{ text: approved, to: 'first' }])

    // A second event in the same thread gets its own target. Ordinary assistant prose is offered only when the person selects it.
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    suggest = false
    const next = await bridge!.trigger({
      requestId: 'event-1000002',
      threadKey: 'thread-1',
      agentId: agent.id,
      prompt: '周报有更新吗？',
      reply: {
        receivedAt: new Date().toISOString(),
        conversation,
        account: '文档机器人',
        destination: '文档组私聊',
        message: '周报有更新吗？',
        target: { original: 'second' },
      },
    })
    expect(next.sessionId).toBe(sessionId)
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await openHomeMore(workbench)
    await workbench.getByRole('region', { name: '外部消息', exact: true }).locator(`[data-workbench-topic="${sessionId}"]`).click()
    const sourceCard = page.locator('.source-reply-entry').filter({ has: page.getByRole('button', { name: '起草回复' }) })
    await sourceCard.getByRole('button', { name: '起草回复' }).click()
    await dialog.getByText('周报有更新吗？', { exact: true }).waitFor()
    const text = dialog.getByRole('textbox', { name: '将发送的完整正文' })
    expect(await text.inputValue()).toBe('')
    await dialog.getByRole('combobox').selectOption({ label: internal })
    expect(await text.inputValue()).toBe(internal)
    await text.fill('本周进展已经更新。')
    await dialog.getByRole('button', { name: '保存草稿' }).click()
    await dialog.getByRole('button', { name: '拒绝', exact: true }).click()
    await dialog.getByText('已拒绝', { exact: true }).waitFor()
    expect([...listQueries]).toEqual(['?summary=1'])
    expect(sends).toHaveLength(1)
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await owner.confirmedJson(`tasks/${sessionId}/source-replies/${pending.id}/policy`, {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: 2, mode: 'direct' },
    })
    suggest = true
    answer = '收到，我会按刚才确认的格式整理周报。'
    await bridge!.trigger({
      requestId: 'event-1000003',
      threadKey: 'thread-1',
      agentId: agent.id,
      prompt: '请回复到原会话。',
      reply: {
        receivedAt: new Date().toISOString(),
        conversation,
        account: '文档机器人',
        destination: '文档组私聊',
        message: '请回复到原会话。',
        target: { original: 'third' },
      },
    })
    const directCard = page.locator('.source-reply-entry').filter({ hasText: '已直接回复' })
    await directCard.getByRole('button', { name: '查看回复' }).click()
    await dialog.getByText('已直接回复', { exact: true }).waitFor()
    expect(await dialog.getByRole('button', { name: '批准并发送' }).count()).toBe(0)
    expect(sends.at(-1)).toEqual({ text: answer, to: 'third' })
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.emulateMedia({ colorScheme: 'light' })
    await page.screenshot({ path: shots + '/direct--desktop--light.png', animations: 'disabled' })
  } finally {
    await browser.close()
    await host.close()
  }
})
