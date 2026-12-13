import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import type { CustomAgent, PluginReplySummary } from '@latch-code/protocol'
import type { PluginAgentBridge } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { recordClipboardWrites } from './helpers/clipboard.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, reachable } from './helpers/layout.ts'
import { stillMotion, VISUAL_VIEWPORTS } from './helpers/visual.ts'

it('shows a receive-only external conversation on the Agents overview as soon as a message arrives', async () => {
  let bridge: PluginAgentBridge | undefined
  const host = await startTestHost({
    plugins: [
      {
        id: 'lark',
        name: '飞书',
        version: '1',
        description: '',
        activate(context) {
          bridge = context.agents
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
    await page.getByRole('radio', { name: '我的 Agent', exact: true }).filter({ visible: true }).first().click()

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
    await topic.waitFor()
    await mkdir('test-results/plugin-topics', { recursive: true })
    for (const viewport of VISUAL_VIEWPORTS) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height })
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await reachable(topic)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `test-results/plugin-topics/inbound--${viewport.name}--${scheme}.png`, animations: 'disabled' })
      }
    }
    await topic.click()
    await page.getByLabel('会话记录', { exact: true }).locator('.message-user', { hasText: message }).waitFor()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('opens a Lark inbox preview into the original exchange and shows the edited text actually delivered', async () => {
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
    const { sessionId } = await bridge!.trigger({
      agentId: agent.id,
      requestId: 'inbox-receive-001',
      threadKey: 'shift',
      title: '测试交接',
      prompt: '夹具路由字段，勿展示。\n' + incoming,
      reply: {
        chat: { kind: 'group', title: '编辑组', sender: '值班编辑', body: incoming },
        account: '测试机器人',
        destination: '已绑定群聊',
        message: incoming,
        target: { original: 'fixture-original' },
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
    await enrollBrowser(page, host, { name: '对话查看' })
    const device = host.host.security.devices.list().find(item => item.name === '对话查看')!
    await owner.confirmedJson('devices/' + device.id, { method: 'PATCH', body: { dataScope: 'all' } })
    await page.reload()
    await connected(page)
    await page.getByRole('radio', { name: '我的 Agent', exact: true }).filter({ visible: true }).first().click()
    const topic = page.getByRole('region', { name: '飞书对话', exact: true }).getByRole('button', { name: /编辑组/u })
    await topic.getByText(/^回复 · 交接已确认/u).waitFor()
    const shots = 'test-results/plugin-topics'
    await mkdir(shots, { recursive: true })
    await page.emulateMedia({ colorScheme: 'dark' })
    await reachable(topic)
    await page.screenshot({ path: shots + '/lark-inbox--desktop--dark.png', animations: 'disabled' })
    const failSummary = (url: URL) => url.pathname === '/link/api/' + base && url.search === '?summary=1'
    await page.route(failSummary, route =>
      route.fulfill({ status: 503, contentType: 'application/json', json: { error: { code: 'fixture-busy', message: '稍后重试。' } } }),
    )
    await topic.click()
    await page.getByText('暂时无法读取发送状态。', { exact: true }).waitFor()
    await page.unroute(failSummary)
    await page.getByRole('button', { name: '重新读取', exact: true }).click()
    await page.getByText('在飞书的原对话中继续聊天', { exact: true }).waitFor()
    const transcript = page.getByLabel('会话记录', { exact: true })
    const delivery = transcript.locator('.source-chat-delivery')
    await transcript.locator('.source-chat-incoming').getByText(incoming, { exact: true }).waitFor()
    const outgoing = transcript.locator('.source-chat-outgoing')
    await outgoing.getByText('交接已确认，明早九点见。', { exact: true }).waitFor()
    expect(await outgoing.locator('ol > li strong').allTextContents()).toEqual(['编辑组', '值班组'])
    expect(await outgoing.locator('pre code').innerText()).toContain('交接时间 = 09:00')
    await delivery.getByText('已发送到飞书', { exact: true }).waitFor()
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
  } finally {
    await browser.close()
    await host.close()
  }
})
