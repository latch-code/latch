import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import type { CustomAgent } from '@latch-code/protocol'
import type { PluginAgentBridge } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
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
