import { chromium } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentDetail, TaskDetail } from '@latch-code/protocol'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openAgentSettingsGroup, reachable } from './helpers/layout.ts'
import { stillMotion, VISUAL_VIEWPORTS } from './helpers/visual.ts'

it('saves a Markdown procedure for one Agent without putting its contents in the overview', async () => {
  const host = await startTestHost()
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const create = (name: string) =>
      owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name, harnessId: 'standard', mode: 'agent', skills: [] },
      })
    const agent = await create('文档助手')
    const other = await create('会议助手')
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(12_000)
    await enrollBrowser(page, host, { name: '技能编辑' })
    const device = host.host.security.devices.list().find(item => item.name === '技能编辑')!
    await owner.confirmedJson(`devices/${device.id}`, { method: 'PATCH', body: { dataScope: 'all' } })
    await page.reload()
    await connected(page)
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
    await page
      .getByRole('navigation', { name: '我的 Agent', exact: true })
      .getByRole('button', { name: /文档助手/u })
      .first()
      .click()
    const input = page.locator('.composer-input [role="textbox"]').filter({ visible: true }).first()
    await input.fill('请列出整理周会纪要的步骤。')
    await input.press('Meta+Enter')
    const fixedChat = async () => (await owner.json<AppSnapshot>('snapshot')).agentChats?.[agent.id]
    await expect.poll(async () => (await fixedChat())?.state).toBe('ready')
    const chat = await fixedChat()
    if (chat?.state !== 'ready') throw new Error('Expected a personal chat')
    const answer = async () =>
      (await owner.json<TaskDetail>(`tasks/${chat.sessionId}`)).messages.findLast(
        message => message.role === 'assistant' && message.state === 'completed' && message.text.trim(),
      )
    await expect.poll(async () => Boolean(await answer())).toBe(true)
    const original = (await answer())!
    await page.getByRole('button', { name: '文档助手 的资料', exact: true }).filter({ visible: true }).click()
    const panel = page.locator('.agent-profile').filter({ visible: true })
    await panel.getByRole('button', { name: '设置', exact: true }).click()
    const form = panel.getByRole('form', { name: /的设置$/u })
    await openAgentSettingsGroup(panel, 'skills')
    const skills = form.getByRole('group', { name: '这个 Agent 的专属技能' })
    const body = '汇总已定事项，在每项后列出负责人和截止日期。'
    await skills.locator('input[type=file]').setInputFiles({ name: '周报整理.md', mimeType: 'text/markdown', buffer: Buffer.from(body) })
    await skills.getByLabel('适用时机').fill('写每周的项目进展时')
    await expect.poll(() => skills.getByRole('textbox', { name: '工作步骤', exact: true }).inputValue()).toBe(body)
    await mkdir('test-results/agent-skills', { recursive: true })
    for (const view of VISUAL_VIEWPORTS) {
      await page.setViewportSize({ width: view.width, height: view.height })
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await skills.getByRole('textbox', { name: '工作步骤', exact: true }).scrollIntoViewIfNeeded()
        await reachable(skills.getByRole('textbox', { name: '工作步骤', exact: true }))
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `test-results/agent-skills/skills--${view.name}--${scheme}.png`, animations: 'disabled' })
      }
    }
    await form.getByRole('button', { name: '保存', exact: true }).click()
    const detail = (id: string) => owner.json<CustomAgentDetail>(`custom-agents/${id}`)
    await expect.poll(async () => (await detail(agent.id)).agent.ownSkills?.[0]?.content).toBe(body)
    expect((await detail(other.id)).agent.ownSkills).toBeUndefined()
    const snapshot = await owner.json<AppSnapshot>('snapshot')
    expect(snapshot.customAgents?.find(item => item.id === agent.id)?.skillCount).toBe(1)
    expect(JSON.stringify(snapshot)).not.toContain(body)

    await page.setViewportSize({ width: 1440, height: 900 })
    const fromChat = skills.getByRole('button', { name: '从对话选取', exact: true })
    await fromChat.click()
    const picker = skills.getByRole('combobox', { name: '从当前对话选答复' })
    await picker.selectOption(original.id)
    const editing = skills.locator('details[open]')
    expect(await editing.getByRole('textbox', { name: '工作步骤', exact: true }).inputValue()).toBe(original.text)
    expect(await editing.getByLabel('技能名称').evaluate(input => input === document.activeElement)).toBe(true)
    expect((await detail(agent.id)).agent.ownSkills).toHaveLength(1)

    await owner.json(`devices/${device.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
    await expect.poll(() => fromChat.count()).toBe(0)
    await expect.poll(() => picker.count()).toBe(0)
    await expect.poll(() => editing.count()).toBe(0)
    await owner.confirmedJson(`devices/${device.id}`, { method: 'PATCH', body: { scopes: device.scopes } })
    await fromChat.click()
    await picker.selectOption(original.id)
    await editing.getByLabel('技能名称').fill('周会整理')
    await editing.getByLabel('适用时机').fill('整理周会纪要时')
    await editing.getByRole('textbox', { name: '工作步骤', exact: true }).fill('从答复摘取并核对负责人。')
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(async () => (await detail(agent.id)).agent.ownSkills?.[1]?.content).toBe('从答复摘取并核对负责人。')
    expect((await detail(other.id)).agent.ownSkills).toBeUndefined()
  } finally {
    await browser.close()
    await host.close()
  }
})
