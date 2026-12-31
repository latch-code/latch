import { chromium } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentDetail, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { motionEnded, noHorizontalOverflow, openAgentSettingsGroup, reachable } from './helpers/layout.ts'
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

it('aligns project skills select chevron, gap and action button across breakpoints and themes', async () => {
  const host = await startTestHost({ hostName: '本机' })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const registerWs = async (name: string) => {
      const dir = join(host.workspaceRoot, name)
      await mkdir(dir, { recursive: true })
      const created = await owner.addFolders({ name, paths: [dir] })
      expect(created.status).toBe(201)
      const { workspace }: { workspace: WorkspaceInfo } = await created.json()
      return workspace
    }
    const primary = await registerWs('agent_eval')
    const longProjectName = 'agent_eval_extremely_long_monorepo_governance_verification_project_2026_suite'
    const secondary = await registerWs(longProjectName)
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '评测同事', harnessId: 'standard', mode: 'agent', skills: [] },
    })
    for (const ws of [primary, secondary]) {
      await owner.json(`workspaces/${ws.id}/coordinator`, {
        method: 'PUT',
        body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id },
      })
    }
    await mkdir('test-results/agent-skills', { recursive: true })

    const specs = [
      { label: 'desktop', width: 1440, height: 900, touch: false, en: false },
      { label: 'tablet', width: 768, height: 1024, touch: true, en: false },
      { label: 'phone', width: 390, height: 844, touch: true, en: false },
      { label: 'phone-320-en', width: 320, height: 740, touch: true, en: true },
    ] as const

    for (const spec of specs) {
      const context = await browser.newContext({
        viewport: { width: spec.width, height: spec.height },
        deviceScaleFactor: 2,
        isMobile: spec.touch && spec.width < 768,
        hasTouch: spec.touch,
        locale: spec.en ? 'en-US' : 'zh-CN',
        reducedMotion: 'reduce',
      })
      await stillMotion(context)
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(12_000)
        if (spec.en) {
          await page.addInitScript(() => {
            Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['en-US'] })
          })
        }
        const deviceName = `项目技能-${spec.label}`
        await enrollBrowser(page, host, { name: deviceName, followSystemLanguage: spec.en })
        const device = host.host.security.devices.list().find(item => item.name === deviceName)!
        await owner.confirmedJson(`devices/${device.id}`, { method: 'PATCH', body: { scopes: ['view', 'run'], dataScope: 'all' } })
        await page.reload()
        await connected(page)

        if (spec.width < 768) {
          await page
            .getByRole('navigation', { name: spec.en ? 'Main navigation' : '主导航', exact: true })
            .getByRole('button', { name: spec.en ? 'Agents & chats' : 'Agent 与聊天室', exact: true })
            .click()
          await page.locator(`[data-agent-id="${agent.id}"]`).first().click()
        } else if (spec.width < 1024) {
          await page
            .getByRole('navigation', { name: spec.en ? 'Workbench navigation' : '工作台导航', exact: true })
            .getByRole('button', { name: spec.en ? 'Agents & chats' : 'Agent 与聊天室', exact: true })
            .click()
          await page
            .getByRole('dialog', { name: spec.en ? 'Session navigation' : '会话导航', exact: true })
            .locator(`[data-agent-id="${agent.id}"]`)
            .first()
            .click()
        } else {
          await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
          await page.locator(`[data-agent-id="${agent.id}"]`).first().click()
        }

        await page
          .getByRole('button', { name: spec.en ? '评测同事’s profile' : '评测同事 的资料', exact: true })
          .filter({ visible: true })
          .first()
          .click()
        const profile = page.locator('.agent-profile').filter({ visible: true })
        await profile.getByRole('tab', { name: spec.en ? 'Skill history' : '技能记录', exact: true }).click()

        const row = profile.locator('.agent-project-skills').filter({ visible: true }).first()
        const select = row.getByRole('combobox', { name: spec.en ? 'Choose a project' : '选择项目', exact: true })
        const button = row.getByRole('button', { name: spec.en ? 'Review and try rules' : '查看与试用规则', exact: true })
        await reachable(select, { touchTarget: true })
        await reachable(button, { touchTarget: true })

        const readMetrics = () =>
          row.evaluate(element => {
            const sel = element.querySelector('select')!.getBoundingClientRect()
            const chev = element.querySelector('.agent-select-chevron')!.getBoundingClientRect()
            const btn = element.querySelector('button')!.getBoundingClientRect()
            return {
              selectHeight: sel.height,
              buttonHeight: btn.height,
              sameRow: Math.abs(sel.top - btn.top) < 4,
              topDelta: Math.abs(sel.top - btn.top),
              gap: btn.left - sel.right,
              rowGap: btn.top - sel.bottom,
              chevronInsetRight: sel.right - chev.right,
            }
          })

        const checkGeometry = async (expectSingleRow: boolean) => {
          const metrics = await readMetrics()
          expect(Math.abs(metrics.selectHeight - metrics.buttonHeight)).toBeLessThanOrEqual(1)
          expect(metrics.chevronInsetRight).toBeGreaterThanOrEqual(9)
          expect(metrics.chevronInsetRight).toBeLessThanOrEqual(11)
          if (expectSingleRow) {
            expect(metrics.sameRow).toBe(true)
            expect(metrics.topDelta).toBeLessThanOrEqual(1)
            expect(metrics.gap).toBeGreaterThanOrEqual(9)
            expect(metrics.gap).toBeLessThanOrEqual(11)
          } else if (!metrics.sameRow) {
            expect(metrics.rowGap).toBeGreaterThanOrEqual(9)
            expect(metrics.rowGap).toBeLessThanOrEqual(11)
          }
        }

        await checkGeometry(!spec.en)

        // Selecting an 80-char unbroken project name must truncate cleanly without pushing the button or overflowing.
        await select.selectOption(secondary.id)
        await checkGeometry(!spec.en)
        await noHorizontalOverflow(page)
        await select.selectOption(primary.id)

        for (const scheme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme: scheme })
          await motionEnded(page)
          await noHorizontalOverflow(page)
          const contrast = await row.evaluate(element => {
            const parse = (color: string): [number, number, number, number] => {
              const nums = color.match(/[\d.]+/gu)?.map(Number) ?? [0, 0, 0, 1]
              return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1]
            }
            const blend = (
              fg: [number, number, number, number],
              bg: [number, number, number, number],
            ): [number, number, number, number] => {
              const a = fg[3]
              return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]
            }
            const bgOf = (node: Element | null): [number, number, number, number] => {
              const layers: Array<[number, number, number, number]> = []
              for (let cur = node; cur; cur = cur.parentElement) {
                const c = parse(getComputedStyle(cur).backgroundColor)
                if (c[3] > 0) layers.push(c)
                if (c[3] >= 1) break
              }
              let base: [number, number, number, number] = layers.at(-1) ?? [255, 255, 255, 1]
              for (let i = layers.length - 2; i >= 0; i--) base = blend(layers[i]!, base)
              return base
            }
            const lum = ([r, g, b]: [number, number, number, number]) => {
              const ch = (v: number) => {
                const s = v / 255
                return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
              }
              return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b)
            }
            const ratio = (a: [number, number, number, number], b: [number, number, number, number]) => {
              const l1 = lum(a)
              const l2 = lum(b)
              return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
            }
            const sel = element.querySelector('select')!
            const chev = element.querySelector('.agent-select-chevron')!
            const btn = element.querySelector('button')!
            const selBg = bgOf(sel)
            const btnBg = bgOf(btn)
            return {
              selectText: ratio(parse(getComputedStyle(sel).color), selBg),
              chevron: ratio(parse(getComputedStyle(chev).color), selBg),
              buttonText: ratio(parse(getComputedStyle(btn).color), btnBg),
            }
          })
          expect(contrast.selectText).toBeGreaterThanOrEqual(4.5)
          expect(contrast.buttonText).toBeGreaterThanOrEqual(4.5)
          expect(contrast.chevron).toBeGreaterThanOrEqual(3)

          await row.locator('xpath=..').screenshot({
            path: `test-results/agent-skills/project-skills-card--${spec.label}--${scheme}.png`,
            animations: 'disabled',
          })
          await page.screenshot({
            path: `test-results/agent-skills/project-skills--${spec.label}--${scheme}.png`,
            animations: 'disabled',
          })
        }

        if (spec.label === 'desktop') {
          // Keyboard Tab focus flow: select -> action button.
          await select.focus()
          expect(await select.evaluate(el => el === document.activeElement)).toBe(true)
          await page.keyboard.press('Tab')
          expect(await button.evaluate(el => el === document.activeElement)).toBe(true)

          // Verify layout & 4x CPU throttled switch performance in 设置 › 技能与 MCP.
          await profile.getByRole('tab', { name: '记忆', exact: true }).click()
          await profile.getByRole('button', { name: '设置', exact: true }).click()
          await openAgentSettingsGroup(profile, 'skills')
          const settingsRow = profile.locator('.agent-settings-view .agent-project-skills').filter({ visible: true }).first()
          await settingsRow.waitFor({ state: 'visible' })
          expect(await settingsRow.locator('select').isDisabled()).toBe(false)

          const cdp = await context.newCDPSession(page)
          await cdp.send('Performance.enable')
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
          const metricMap = (metrics: Array<{ name: string; value: number }>) =>
            Object.fromEntries(metrics.map(item => [item.name, item.value]))
          const before = metricMap((await cdp.send('Performance.getMetrics')).metrics)
          const t0 = performance.now()
          const settingsSelect = settingsRow.getByRole('combobox', { name: '选择项目', exact: true })
          for (let i = 0; i < 40; i++) {
            await settingsSelect.selectOption(i % 2 === 0 ? secondary.id : primary.id)
          }
          const wallMs = performance.now() - t0
          const after = metricMap((await cdp.send('Performance.getMetrics')).metrics)
          await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 })
          const recalcCountPerSwitch = ((after.RecalcStyleCount ?? 0) - (before.RecalcStyleCount ?? 0)) / 40
          const recalcMsPerSwitch = (((after.RecalcStyleDuration ?? 0) - (before.RecalcStyleDuration ?? 0)) * 1000) / 40
          const layoutMsPerSwitch = (((after.LayoutDuration ?? 0) - (before.LayoutDuration ?? 0)) * 1000) / 40
          await writeFile(
            'test-results/agent-skills/perf-and-ui.json',
            JSON.stringify(
              {
                cpuThrottle: 4,
                switches: 40,
                recalcCountPerSwitch,
                recalcMsPerSwitch: Math.round(recalcMsPerSwitch * 1000) / 1000,
                layoutMsPerSwitch: Math.round(layoutMsPerSwitch * 1000) / 1000,
                avgWallMsPerSwitch: Math.round((wallMs / 40) * 100) / 100,
              },
              null,
              2,
            ),
          )
          expect(recalcMsPerSwitch).toBeLessThan(4)
          expect(layoutMsPerSwitch).toBeLessThan(4)
          expect(wallMs / 40).toBeLessThan(50)

          // Return to main profile before tightening scopes so the drawer stays open, then verify read-only disabled styling in 设置.
          await profile.getByRole('button', { name: '评测同事', exact: true }).click()
          await owner.json(`devices/${device.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
          await profile.getByRole('button', { name: '设置', exact: true }).click()
          await openAgentSettingsGroup(profile, 'skills')
          await expect.poll(() => settingsRow.locator('select').isDisabled()).toBe(true)
          expect(await settingsRow.locator('.agent-select-chevron').evaluate(el => getComputedStyle(el).opacity)).toBe('0.45')
          expect(await settingsRow.locator('button').getAttribute('aria-disabled')).toBe('true')

          // Even in view-only mode, 技能记录 lets the reader switch projects and open 查看与试用规则.
          await profile.getByRole('button', { name: '评测同事', exact: true }).click()
          await profile.getByRole('tab', { name: '技能记录', exact: true }).click()
          await select.selectOption(secondary.id)
          await button.click()
          await page.locator('.pj-governance').waitFor({ state: 'visible' })
          expect(await page.locator('.titlebar').textContent()).toContain(longProjectName)
          expect(await page.locator('.pj-governance select').first().inputValue()).toBe(agent.id)
        }
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
    await host.close()
  }
})
