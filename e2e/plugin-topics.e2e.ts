import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import type { CustomAgent, PluginReplySummary } from '@latch-code/protocol'
import type { PluginAgentBridge } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { recordClipboardWrites } from './helpers/clipboard.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openHomeMore, reachable, showSidebarSpace } from './helpers/layout.ts'
import { stillMotion, VISUAL_VIEWPORTS } from './helpers/visual.ts'

it('shows a receive-only external conversation on the Agents overview as soon as a message arrives', async () => {
  let bridge: PluginAgentBridge | undefined
  let finish!: () => void
  const pending = new Promise<void>(resolve => {
    finish = resolve
  })
  const host = await startTestHost({
    providerId: 'inbound-fixture',
    plugins: [
      {
        id: 'lark',
        name: '飞书',
        version: '1',
        description: '',
        activate(context) {
          bridge = context.agents
          context.registerProvider({
            id: 'inbound-fixture',
            name: 'Inbound fixture',
            model: 'local',
            async *stream() {
              await pending
              yield { type: 'text', text: '周会纪要已归档。' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '文档助手', harnessId: 'standard', mode: 'agent', skills: [] },
    })
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    await enrollBrowser(page, host, { name: '外部消息查看' })
    const device = host.host.security.devices.list().find(item => item.name === '外部消息查看')!
    expect((await owner.confirmed(`devices/${device.id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
    await page.reload()
    await connected(page)
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
    await page.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).click()

    const title = '飞书私聊 · 周会纪要'
    const message = '请把昨天的周会纪要放进本周的文档。'
    await bridge!.trigger({
      requestId: 'receive-only-0001',
      threadKey: 'meeting-notes',
      agentId: agent.id,
      title,
      prompt: message,
    })
    const incoming = page.getByRole('region', { name: '外部消息', exact: true })
    const topic = incoming.getByRole('button', { name: /飞书私聊 · 周会纪要/u })
    const home = page.locator('.agents-home')
    // Work that runs is said above the fold, wherever it came from; the fold keeps every outside message.
    await home.getByText('1 项进行中', { exact: true }).waitFor()
    await home.getByRole('region', { name: '正在做', exact: true }).getByText(title, { exact: true }).waitFor()
    await openHomeMore(home)
    await topic.waitFor()
    const running = topic.getByText('运行中', { exact: true })
    await running.waitFor()
    await mkdir('test-results/plugin-topics', { recursive: true })
    await topic.focus()
    const focused = await topic.elementHandle()
    for (const viewport of VISUAL_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await page.locator(`.app-shell[data-viewport="${viewport.name}"]`).waitFor()
      expect(await topic.evaluate((button, initial) => button === initial && button === document.activeElement, focused)).toBe(true)
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await reachable(topic)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `test-results/plugin-topics/inbound--${viewport.name}--${scheme}.png`, animations: 'disabled' })
      }
    }
    finish()
    await running.waitFor({ state: 'detached' })
    expect(await topic.evaluate((button, initial) => button === initial && button === document.activeElement, focused)).toBe(true)
    await focused.dispose()
    await topic.click()
    await page.getByLabel('会话记录', { exact: true }).locator('.message-user', { hasText: message }).waitFor()
  } finally {
    finish()
    await browser.close()
    await host.close()
  }
})

it('groups Lark topics by chat, opens the original exchange, and keeps edited deliveries separate from pending replies', async () => {
  let bridge: PluginAgentBridge | undefined
  const draft = '已经记下本次交接。'
  const answer = [
    '交接已确认，明早九点见。',
    '',
    '1. **编辑组**负责整理本周的反馈。',
    '2. **值班组**复核两项待办。',
    '',
    '```text',
    '交接时间 = 09:00',
    '```',
  ].join('\n')
  const incoming = '请确认交接时间。'
  const sent: string[] = []
  const host = await startTestHost({
    providerId: 'inbox-fixture',
    plugins: [
      {
        id: 'lark',
        name: '飞书',
        version: 'fixture',
        description: '',
        activate(context) {
          bridge = context.agents
          bridge!.registerReplyHandler!(
            async call => {
              call.authorize()
              sent.push(call.text)
              return { status: 'sent', receipt: 'fixture-confirmed', format: 'markdown' }
            },
            { outboundTools: [] },
          )
          context.registerProvider({
            id: 'inbox-fixture',
            name: 'Inbox fixture',
            model: 'local',
            async *stream() {
              yield { type: 'text', text: ['```latch-reply', draft, '```'].join('\n') }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const limited = await host.enroll({ listener: 'loopback-tcp', dataScope: 'work' })
    expect((await limited.request('lark-conversations')).status).toBe(403)
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '值班助手', harnessId: 'standard', mode: 'agent', skills: [] },
    })
    const binding = {
      account: '测试机器人',
      destination: '已绑定群聊',
      conversation: { kind: 'group-mention' as const, key: 'c'.repeat(64) },
    }
    const target = { app: 'fixture-app', bot: 'fixture-bot', chat: 'fixture-chat' }
    const previous = await bridge!.trigger({
      agentId: agent.id,
      requestId: 'inbox-receive-previous',
      threadKey: 'shift:roster',
      title: '下周排班',
      prompt: '请安排下周的值班。',
      reply: {
        ...binding,
        chat: { kind: 'group', title: '编辑组', sender: '小周', body: '请安排下周的值班。' },
        message: '请安排下周的值班。',
        target: { ...target, message: 'fixture-previous', thread: 'true' },
      },
    })
    await expect
      .poll(
        async () =>
          (await owner.json<{ replies: PluginReplySummary[] }>(`tasks/${previous.sessionId}/source-replies?summary=1`)).replies[0]?.status,
      )
      .toBe('draft')
    const { sessionId } = await bridge!.trigger({
      agentId: agent.id,
      requestId: 'inbox-receive-001',
      threadKey: 'shift',
      title: '测试交接',
      prompt: '夹具路由字段，勿展示。\n' + incoming,
      reply: {
        chat: { kind: 'group', title: '编辑组', sender: '值班编辑', body: incoming },
        ...binding,
        message: incoming,
        target: { ...target, message: 'fixture-original' },
      },
    })
    const base = 'tasks/' + sessionId + '/source-replies'
    const read = async () => (await owner.json<{ replies: PluginReplySummary[] }>(base + '?summary=1')).replies[0]
    await expect.poll(async () => (await read())?.status).toBe('draft')
    const row = (await read())!
    const path = base + '/' + row.id
    const edit = await owner.json<{ reply: PluginReplySummary }>(path + '/draft', {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: row.revision, text: answer },
    })
    await owner.json(path + '/decision', {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: edit.reply.revision, decision: 'allow' },
    })
    expect(sent).toEqual([answer])
    const snapshot = await owner.json<Record<string, unknown>>('snapshot')
    expect(JSON.stringify(snapshot)).not.toContain(answer)
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    let inboxReads = 0
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/link/api/lark-conversations') inboxReads++
    })
    await enrollBrowser(page, host, { name: '对话查看' })
    const device = host.host.security.devices.list().find(item => item.name === '对话查看')!
    await owner.confirmedJson('devices/' + device.id, { method: 'PATCH', body: { dataScope: 'all' } })
    await page.reload()
    await connected(page)
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
    await page.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).click()
    await openHomeMore(page.locator('.agents-home'))
    const topic = page.getByRole('region', { name: '飞书对话', exact: true }).getByRole('button', { name: /编辑组/u })
    await topic.getByText(/^回复 · 交接已确认/u).waitFor()
    expect(await topic.count()).toBe(1)
    await topic.getByText('2 个话题', { exact: true }).waitFor()
    await topic.getByText('待审', { exact: true }).waitFor()
    expect(inboxReads).toBe(1)
    const shots = 'test-results/plugin-topics'
    await mkdir(shots, { recursive: true })
    await page.emulateMedia({ colorScheme: 'dark' })
    await reachable(topic)
    await page.screenshot({ path: shots + '/lark-inbox--desktop--dark.png', animations: 'disabled' })
    const switcher = page.locator('.agent-source-toggle').filter({ visible: true }).first()
    await switcher.click()
    const side = page.locator('.agent-source-row').filter({ hasText: '编辑组', visible: true })
    await side.click()
    await page.locator('.agent-source-row[aria-current="page"]').filter({ hasText: '编辑组', visible: true }).waitFor()
    const source = page.getByRole('region', { name: '飞书群', exact: true })
    await source.getByText('编辑组', { exact: true }).waitFor()
    const picker = source.getByRole('button', { name: /切换话题/u })
    await picker.click()
    await page.getByRole('menuitemradio', { name: /下周排班/u }).click()
    await page.locator('.source-chat-incoming').getByText('请安排下周的值班。', { exact: true }).waitFor()
    await page.locator('.source-chat-delivery').getByRole('button', { name: '审阅回复' }).waitFor()
    expect(sent).toEqual([answer])
    expect(inboxReads).toBe(1)
    await page.getByRole('button', { name: '主页', exact: true }).filter({ visible: true }).first().click()
    // An outside conversation that waits for nobody is under the Agent's 更多.
    await openHomeMore(page.locator('[data-agent-workbench]'))
    await topic.getByText('2 个话题', { exact: true }).waitFor()
    expect(inboxReads).toBe(1)
    // Reopen with the first topic unread. An inaccessible source body cannot count as having read it.
    const seenKey = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('latch.external-seen.')))
    expect(seenKey).toBeTruthy()
    await page.evaluate(
      ({ key, other }) =>
        localStorage.setItem(key, JSON.stringify({ baseline: '2000-01-01T00:00:00.000Z', seen: { [other]: '2100-01-01T00:00:00.000Z' } })),
      { key: seenKey!, other: previous.sessionId },
    )
    await page.reload()
    await connected(page)
    await page.getByRole('button', { name: '主页', exact: true }).filter({ visible: true }).first().click()
    // An outside conversation that waits for nobody is under the Agent's 更多.
    await openHomeMore(page.locator('[data-agent-workbench]'))
    await topic.getByText('2 个话题', { exact: true }).waitFor()
    const failSummary = (url: URL) => url.pathname === '/link/api/' + base && url.search === '?summary=1'
    await page.route(failSummary, route =>
      route.fulfill({ status: 503, contentType: 'application/json', json: { error: { code: 'fixture-busy', message: '稍后重试。' } } }),
    )
    await topic.click()
    await page.getByText('暂时无法读取发送状态。', { exact: true }).waitFor()
    expect(
      await page
        .getByLabel('会话记录', { exact: true })
        .getByText(/夹具路由字段|latch-reply|fixture-original/u)
        .filter({ visible: true })
        .count(),
    ).toBe(0)
    const unread = page.locator('.agent-source-row[aria-current="page"]').getByLabel('未读')
    await unread.waitFor()
    await page.unroute(failSummary)
    const failBody = (url: URL) => url.pathname === '/link/api/' + path
    await page.route(failBody, route =>
      route.fulfill({
        status: 404,
        contentType: 'application/json',
        json: { error: { code: 'fixture-missing', message: '消息已更新。' } },
      }),
    )
    await page.getByRole('button', { name: '重新读取', exact: true }).click()
    const retry = page.getByRole('button', { name: '重新读取来信', exact: true })
    await retry.waitFor()
    expect(await unread.isVisible()).toBe(true)
    expect(await page.locator('.source-chat-original, .source-chat-local').count()).toBe(0)
    await page.unroute(failBody)
    await retry.click()
    await page.getByText('在飞书的原对话中继续聊天', { exact: true }).waitFor()
    const transcript = page.getByLabel('会话记录', { exact: true })
    const delivery = transcript.locator('.source-chat-delivery')
    await transcript.locator('.source-chat-incoming').getByText(incoming, { exact: true }).waitFor()
    const outgoing = transcript.locator('.source-chat-outgoing')
    await outgoing.getByText('交接已确认，明早九点见。', { exact: true }).waitFor()
    expect(await outgoing.locator('ol > li strong').allTextContents()).toEqual(['编辑组', '值班组'])
    expect(await outgoing.locator('pre code').innerText()).toContain('交接时间 = 09:00')
    await delivery.getByText('已发送到飞书', { exact: true }).waitFor()
    await unread.waitFor({ state: 'hidden' })
    expect(
      await transcript
        .getByText(/夹具路由字段|latch-reply|fixture-original/u)
        .filter({ visible: true })
        .count(),
    ).toBe(0)
    expect(await transcript.getByText(draft, { exact: true }).filter({ visible: true }).count()).toBe(0)
    for (const viewport of VISUAL_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await reachable(delivery.getByRole('button', { name: /发送详情/u }))
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${shots}/lark--${viewport.name}--${scheme}.png`, animations: 'disabled' })
      }
    }
    const copied = await recordClipboardWrites(page)
    await transcript.locator('.turn-footer').getByRole('button', { name: '复制', exact: true }).click()
    await expect.poll(copied).toEqual([answer])
    await delivery.getByRole('button', { name: /发送详情/u }).click()
    const detail = page.getByRole('dialog', { name: '发送详情' })
    expect(await detail.locator('.source-reply-content p').textContent()).toBe(answer)
    await detail.getByText('发送账号与回执', { exact: true }).click()
    await detail.getByText(/fixture-confirmed/u).waitFor()
    await page.keyboard.press('Escape')
    await detail.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '私下聊', exact: true }).click()
    await page.locator('.agent-chat-composer').getByRole('textbox').waitFor()
    expect(await page.locator('.external-conversation:visible').count()).toBe(0)
    expect(sent).toEqual([answer])
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    await openHomeMore(page.locator('.agents-home'))
    await topic.getByText('2 个话题', { exact: true }).waitFor()

    // Deletion on another device must retire even a warm inbox, without losing the original receipt.
    await owner.json(`custom-agents/${agent.id}`, { method: 'DELETE', body: { requestId: randomUUID() } })
    const home = page.locator('.agents-home')
    await topic.waitFor({ state: 'hidden' })
    await home.getByRole('button', { name: /1 条待审回复/u }).waitFor()
    expect(await home.locator('.agents-external-section').count()).toBe(0)
    expect(await side.count()).toBe(0)
    expect(await home.getByText('已删除的 Agent', { exact: true }).count()).toBe(0)
    expect((await read())?.status).toBe('sent')
    // The older topic's draft is still actionable even though the grouped conversation is gone.
    const previousBase = `tasks/${previous.sessionId}/source-replies`
    const pending = (await owner.json<{ replies: PluginReplySummary[] }>(previousBase + '?summary=1')).replies[0]!
    expect(pending.status).toBe('draft')
    await owner.json(previousBase + '/' + pending.id + '/decision', {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: pending.revision, decision: 'reject' },
    })
    await home.locator('[data-empty="agents"]').waitFor()
    expect(sent).toEqual([answer])

    const readsBeforeReload = inboxReads
    let historyReads = 0
    page.on('request', request => {
      const { pathname } = new URL(request.url())
      if (pathname === '/link/api/tasks/' + sessionId || pathname === '/link/api/tasks/' + previous.sessionId) historyReads++
    })
    await page.reload()
    await connected(page)
    // A reload keeps the place it was on: pressing the place again would shut its list.
    await showSidebarSpace(page, 'Agent 与聊天室')
    await page.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).click()
    for (const viewport of VISUAL_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      await home.locator('[data-empty="agents"]').waitFor()
      expect(await home.locator('.agents-external-section').count()).toBe(0)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${shots}/deleted--${viewport.name}--dark.png`, animations: 'disabled' })
    }
    expect(inboxReads).toBe(readsBeforeReload)
    expect(historyReads).toBe(0)
  } finally {
    await browser.close()
    await host.close()
  }
})
