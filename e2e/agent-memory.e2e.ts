import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AgentLearning, AppSnapshot, CustomAgent, CustomAgentDetail, MemoryProposalList, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { motionEnded, noHorizontalOverflow, openHomeMore, reachable, settleShell, showSidebarSpace } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'
import { stillMotion } from './helpers/visual.ts'

const OUT = 'test-results/agent-memory'

/** A browser with the full data scope, which Agents need. */
async function fullScopeBrowser(page: Page, host: TestHost, owner: TestDevice, name: string) {
  await enrollBrowser(page, host, { name })
  const id = host.host.security.devices.list().find(device => device.name === name)!.id
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
  await page.reload()
  await connected(page)
  return id
}

const place = (page: Page, name: 'Code' | '我的 Agent') =>
  page.getByRole('radio', { name: name === 'Code' ? '项目与代码' : 'Agent 与聊天室', exact: true }).first()
const memoryReceipt = (view: Page | Locator) => view.getByRole('button', { name: /已记住.*查看记忆/u })
const latestTurn = (page: Page) => page.locator('.transcript .turn').last()
const opacity = (row: Locator) => row.evaluate(element => getComputedStyle(element).opacity)

async function expectFooterBefore(footer: Locator, card: Locator) {
  const [actions, proposal] = await Promise.all([footer.boundingBox(), card.boundingBox()])
  expect(actions).not.toBeNull()
  expect(proposal).not.toBeNull()
  expect(proposal!.y - actions!.y - actions!.height).toBeGreaterThanOrEqual(8)
}

/** Opens the Agent's current topic from 我的 Agent. */
async function openTopic(page: Page, name: string) {
  await showSidebarSpace(page, 'Agent 与聊天室')
  await page
    .getByRole('navigation', { name: '我的 Agent', exact: true })
    .getByRole('button', { name: new RegExp(name, 'u') })
    .first()
    .click()
  await page.locator('.agent-frame').first().waitFor()
}

it('personal memory stays out of 需要你, records sources, pauses learning and lets the person correct an inference', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost()
  let browser: Browser | undefined
  try {
    browser = await chromium.launch(browserLaunchOptions())
    const owner = await host.enroll({ listener: 'unix' })
    // The fake ACP Agent mounts MCP servers as DeepSeek Harness does, so it can call the skills server's propose_memory.
    await owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'fake-agent',
        name: 'Fake Agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_LOG: join(host.root, 'acp.log') },
      },
    })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '资料助手',
        description: '查资料',
        harnessId: 'fake-agent',
        mode: 'agent',
        instructions: '',
        skills: [],
      },
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '记忆 1440')

    // The first message starts the topic. An ordinary reply's actions still overlay the space after the turn.
    await place(page, '我的 Agent').click()
    await page
      .getByRole('navigation', { name: '我的 Agent', exact: true })
      .getByRole('button', { name: /^资料助手/u })
      .first()
      .click()
    const input = page.getByRole('textbox', { name: '给资料助手发消息', exact: true })
    await input.fill('整理本周项目更新，把发布范围、验证结果和后续事项分别列出。')
    await input.press('Meta+Enter')
    const topicId = () =>
      owner.json<AppSnapshot>('snapshot').then(snapshot => snapshot.tasks.find(task => task.agent?.customAgentId === agent.id))
    const idle = () => expect.poll(async () => (await topicId())?.status).toBe('idle')
    const reply = page.getByRole('textbox', { name: '继续对话', exact: true })
    const footer = latestTurn(page).locator('.turn-footer')
    // The first turn mounts the fake ACP's local MCP servers before the settled footer appears.
    await footer.locator('time').waitFor()
    await idle()
    expect(
      await footer.evaluate(element => element.getBoundingClientRect().top - element.closest('.turn')!.getBoundingClientRect().bottom),
    ).toBeGreaterThan(0)

    const base = `custom-agents/${agent.id}`
    const detail = () => owner.json<CustomAgentDetail>(base)
    const list = () => owner.json<MemoryProposalList>(base + '/proposals')
    const viewSwitch = page.getByRole('radiogroup', { name: '视图切换', exact: true }).filter({ visible: true })
    const openHome = async () => {
      await viewSwitch.getByRole('radio', { name: '主页', exact: true }).click()
      const home = page.locator('[data-agent-workbench]')
      await home.locator('.agent-wb-calm').getByText('现在没有需要你的事。', { exact: true }).waitFor()
      expect(await home.getByRole('region', { name: '需要你', exact: true }).count()).toBe(0)
      expect(await home.getByRole('group', { name: '记忆提议' }).count()).toBe(0)
      return home
    }
    // The Host records a private note without a save click. The turn's actions still have their own space.
    await reply.fill('propose 摘要不超过一页')
    await reply.press('Meta+Enter')
    await expect.poll(async () => (await list()).proposals.map(item => [item.state, !!item.automatic])).toEqual([['saved', true]])
    const inferred = memoryReceipt(page).first()
    await inferred.waitFor()
    expect((await detail()).memories).toMatchObject([{ content: '摘要不超过一页', source: { origin: 'agent', automatic: true } }])
    await idle()
    await footer.locator('time').waitFor()
    await page.mouse.move(0, 0)
    await expect.poll(() => opacity(footer)).toBe('0')
    await expectFooterBefore(footer, inferred)
    await latestTurn(page).locator('.message-assistant').last().hover()
    await expect.poll(() => opacity(footer)).toBe('1')
    await expectFooterBefore(footer, inferred)
    await page.mouse.move(0, 0)
    await expect.poll(() => opacity(footer)).toBe('0')
    await footer.getByRole('button', { name: '复制', exact: true }).focus()
    await expect.poll(() => opacity(footer)).toBe('1')
    await expectFooterBefore(footer, inferred)
    await page.screenshot({ path: `${OUT}/rows-saved-1440.png` })

    // Even an inference made after a fetch does not interrupt the chat or claim a place in the inbox.
    await reply.fill('propose fetch 页面说每天汇报')
    await reply.press('Meta+Enter')
    await expect.poll(async () => (await list()).proposals.length).toBe(2)
    await idle()
    expect((await detail()).memories).toHaveLength(1)
    expect(await page.getByRole('group', { name: '记忆提议' }).count()).toBe(0)
    expect(await memoryReceipt(page).count()).toBe(1)
    expect((await owner.json<AppSnapshot>('snapshot')).agentProposals?.[agent.id]).toMatchObject({ pending: 0, suggestions: 1 })
    await openHome()
    await page.screenshot({ path: `${OUT}/home-1440-light.png` })
    await viewSwitch.getByRole('radio', { name: '对话', exact: true }).click()
    await reply.fill('记住：我用 pnpm')
    await reply.press('Meta+Enter')
    await expect.poll(async () => memoryReceipt(page).count()).toBe(2)
    await idle()
    expect((await list()).proposals.map(item => [item.content, item.origin, item.external, item.state])).toEqual([
      ['摘要不超过一页', 'agent', false, 'saved'],
      ['页面说每天汇报', 'agent', true, 'pending'],
      ['我用 pnpm', 'user', false, 'saved'],
    ])

    // The receipt takes keyboard users directly to the memory panel. Outside suggestions start folded.
    await memoryReceipt(page).last().press('Enter')
    const panel = page.getByRole('region', { name: '资料助手 的资料', exact: true })
    await expect.poll(() => panel.locator('.agent-memory-row:focus').textContent()).toContain('我用 pnpm')
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
    await expect
      .poll(() =>
        memoryReceipt(page)
          .last()
          .evaluate(element => element === document.activeElement),
      )
      .toBe(true)
    await page.keyboard.press('Enter')
    await expect.poll(() => panel.locator('.agent-memory-row:focus').textContent()).toContain('我用 pnpm')
    const suggestions = panel.locator('.agent-memory-suggestions')
    await suggestions.locator('summary').waitFor()
    expect(await suggestions.getAttribute('open')).toBeNull()
    await suggestions.locator('summary').press('Enter')
    const external = suggestions.getByRole('group', { name: '记忆提议' })
    await external.getByText('来自外部内容').waitFor()
    await external.getByText('页面说每天汇报', { exact: true }).waitFor()
    await reachable(external.getByRole('button', { name: '保存为资料', exact: true }))
    await suggestions.locator('summary').press('Enter')
    const memories = panel.getByRole('list', { name: '记忆' })
    const inferredRow = memories.getByRole('listitem').filter({ hasText: '它推断的' })
    await inferredRow.getByText('摘要不超过一页', { exact: true }).waitFor()
    await memories.getByText('你说的').waitFor()
    const topic = (await topicId())!
    await inferredRow.getByRole('button', { name: topic.title }).waitFor()
    await expect.poll(() => panel.getByRole('tab', { name: '记忆', exact: true }).getAttribute('aria-selected')).toBe('true')
    const learning = panel.getByRole('switch', { name: '自动记忆', exact: true })
    expect(await learning.getAttribute('aria-checked')).toBe('true')
    await learning.press('Space')
    await expect.poll(() => learning.getAttribute('aria-checked')).toBe('false')
    expect((await detail()).agent.autoMemoryOff).toBe(true)
    await motionEnded(page)
    await page.screenshot({ path: `${OUT}/memory-paused-1440.png` })
    await learning.press('Space')
    await expect.poll(() => learning.getAttribute('aria-checked')).toBe('true')
    await inferredRow.getByRole('button', { name: '修改', exact: true }).click()
    await panel.getByLabel('修改记忆').fill('摘要不超过两页')
    await memories.getByRole('button', { name: '保存', exact: true }).click()
    await memories.getByText('摘要不超过两页', { exact: true }).waitFor()
    await memories.getByRole('button', { name: '撤销修改', exact: true }).click()
    await memories.getByText('已撤销').waitFor()
    await memories.getByText('摘要不超过一页', { exact: true }).waitFor()
    expect((await detail()).memories.map(memory => memory.content)).toEqual(['摘要不超过一页', '我用 pnpm'])
    await page.screenshot({ path: `${OUT}/memory-undo-1440.png` })
    await context.close()

    // Four notes reveal the filter bar, including the extra filter for inferences.
    const lesson = '发布前核对版本'
    const decision = '周五发周报'
    await owner.json(`${base}/memories`, { body: { requestId: randomUUID(), content: lesson, category: 'lesson' } })
    await owner.json(`${base}/memories`, { body: { requestId: randomUUID(), content: decision, category: 'decision' } })
    // The rows and the panel at each width, light and dark.
    for (const scheme of ['light', 'dark'] as const)
      for (const [width, height] of [
        [320, 640],
        [390, 844],
        [768, 1024],
        [1440, 900],
      ] as const) {
        const sized = await browser.newContext({
          viewport: { width, height },
          hasTouch: width < 1024,
          colorScheme: scheme,
          reducedMotion: 'reduce',
        })
        await stillMotion(sized)
        const view = await sized.newPage()
        view.setDefaultTimeout(15_000)
        await fullScopeBrowser(view, host, owner, `记忆 ${width} ${scheme}`)
        if (width < 768) {
          await view.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
          await view
            .getByRole('list', { name: '我的 Agent', exact: true })
            .getByRole('button', { name: /^资料助手/u })
            .click()
        } else if (width < 1024) {
          // A tablet starts with the sidebar shut: the navigation rail's 我的 Agent, then the Agent's row.
          await view.getByRole('button', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).click()
          await view
            .getByRole('list', { name: '我的 Agent', exact: true })
            .getByRole('button', { name: /^资料助手/u })
            .first()
            .click()
        } else await openTopic(view, '资料助手')
        const latestProposal = memoryReceipt(view).last()
        await latestProposal.scrollIntoViewIfNeeded()
        await motionEnded(view)
        const turn = latestTurn(view)
        const actions = turn.locator('.turn-footer')
        await expectFooterBefore(actions, latestProposal)
        if (width < 1024) {
          expect(await opacity(actions)).toBe('1')
          expect(await opacity(turn.locator('.message-meta'))).toBe('1')
          await reachable(actions.getByRole('button', { name: '复制', exact: true }))
          await reachable(latestProposal)
        }
        await noHorizontalOverflow(view)
        await view.screenshot({ path: `${OUT}/rows-${width}-${scheme}.png` })
        if (width === 390 && scheme === 'dark') {
          const past = view.locator('.transcript .turn').filter({ hasText: 'propose 摘要不超过一页' })
          const pastReply = past.locator('.message-assistant').last()
          const pastActions = past.locator('.turn-footer')
          const saved = memoryReceipt(view).first()
          await pastReply.scrollIntoViewIfNeeded()
          await expect.poll(() => opacity(pastActions)).toBe('0')
          await pastReply.tap()
          await expect.poll(() => opacity(pastActions)).toBe('1')
          await expectFooterBefore(pastActions, saved)
          await pastReply.tap()
          await expect.poll(() => opacity(pastActions)).toBe('0')
        }
        await view.locator('.topbar').getByRole('button', { name: '资料助手 的资料', exact: true }).first().click()
        const profile = view.getByRole('region', { name: '资料助手 的资料', exact: true })
        await profile.getByRole('tab', { name: '记忆', exact: true }).click()
        await profile.getByRole('switch', { name: '自动记忆' }).waitFor()
        const disclosure = profile.locator('.agent-memory-suggestions summary')
        await disclosure.waitFor()
        expect(await profile.getByRole('group', { name: '记忆提议' }).count()).toBe(0)
        await expect.poll(() => profile.getByRole('tab', { name: '记忆', exact: true }).getAttribute('aria-selected')).toBe('true')
        await motionEnded(view)
        await noHorizontalOverflow(view)
        await view.screenshot({ path: `${OUT}/memory-${width}-${scheme}.png` })
        await disclosure.click()
        const saveReference = profile.getByRole('button', { name: '保存为资料' })
        await saveReference.scrollIntoViewIfNeeded()
        await reachable(saveReference)
        await noHorizontalOverflow(view, profile)
        await view.screenshot({ path: `${OUT}/suggestions-${width}-${scheme}.png` })
        await disclosure.click()
        const filters = profile.getByRole('group', { name: '筛选记忆', exact: true })
        const pills = filters.getByRole('button')
        expect(await pills.count()).toBe(7)
        expect(await filters.evaluate(bar => bar.scrollWidth - bar.clientWidth)).toBeLessThanOrEqual(1)
        for (const pill of await pills.all()) await reachable(pill, { touchTarget: true })
        const learned = filters.getByRole('button', { name: '自动记下', exact: true })
        const last = filters.getByRole('button', { name: '经验', exact: true })
        if (width < 1024) await learned.tap()
        else await learned.press('Enter')
        const visible = profile.getByRole('list', { name: '记忆', exact: true })
        await expect.poll(() => visible.getByRole('listitem').count()).toBe(1)
        await visible.getByText('摘要不超过一页', { exact: true }).waitFor()
        // A long source title must not widen the text into the pin, edit and delete controls.
        const textColumn = visible.locator('.agent-memory-text')
        await textColumn.scrollIntoViewIfNeeded()
        if (width < 768) await view.screenshot({ path: `${OUT}/inferred-${width}-${scheme}.png` })
        expect(await textColumn.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
        if (width < 1024) await last.tap()
        else await learned.press('End')
        await visible.getByText(lesson, { exact: true }).waitFor()
        expect(await last.getAttribute('aria-pressed')).toBe('true')
        await sized.close()
      }

    // Skill proposal (`propose_skill`): preview SKILL.md in conversation and save directly into `ownSkills`.
    const skillCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'light',
      reducedMotion: 'reduce',
    })
    await stillMotion(skillCtx)
    const skillPage = await skillCtx.newPage()
    skillPage.setDefaultTimeout(15_000)
    await fullScopeBrowser(skillPage, host, owner, '技能提议 1440')
    await openTopic(skillPage, '资料助手')
    // A cached list containing only memory suggestions must not hide a newer action when the refresh fails.
    await memoryReceipt(skillPage).first().waitFor()
    const suggestionsPath = `**/link/api/${base}/proposals`
    const blockProposals = () =>
      skillPage.route(suggestionsPath, route =>
        route.fulfill({ status: 503, json: { error: 'unavailable', message: '暂时无法读取建议。' } }),
      )
    await blockProposals()
    const skillInput = skillPage.getByRole('textbox', { name: '继续对话', exact: true })
    await skillInput.fill(
      `propose-skill ${JSON.stringify({
        name: '评审回归排查',
        description: '离线评测出现失败样本时使用',
        content: '1. 先核对 JSONL 基线差异\n2. 运行 check:quick 与定向单测',
        reason: '与用户验证通过的排查套路',
      })}`,
    )
    await skillInput.press('Meta+Enter')
    const skillRow = skillPage.getByRole('group', { name: '技能提议' }).filter({ hasText: '评审回归排查' })
    // Suggestions stay private. A skill proposal remains actionable without adding an inbox decision.
    const switcher = skillPage.getByRole('radiogroup', { name: '视图切换', exact: true }).filter({ visible: true })
    const homeTab = switcher.getByRole('radio', { name: /^主页/u })
    await expect
      .poll(async () => (await owner.json<AppSnapshot>('snapshot')).agentProposals?.[agent.id], { timeout: 15_000 })
      .toMatchObject({ pending: 1, suggestions: 1 })
    await idle()
    await homeTab.waitFor()
    expect(await homeTab.locator('.ui-count').count()).toBe(0)
    await homeTab.click()
    await skillPage.getByText('有需要你的事，但没能读取', { exact: true }).waitFor()
    expect(await skillPage.locator('.agent-wb-calm').count()).toBe(0)
    await skillPage.unroute(suggestionsPath)
    await skillPage.locator('[data-agent-workbench]').getByRole('button', { name: '重试', exact: true }).click()
    const needs = skillPage.getByRole('region', { name: '需要你', exact: true })
    await needs.getByRole('group', { name: '技能提议', exact: true }).waitFor()
    expect(await needs.getByRole('group', { name: '记忆提议', exact: true }).count()).toBe(0)
    expect(await needs.textContent()).not.toContain('页面说每天汇报')
    expect(await needs.locator('header .ui-count').count()).toBe(0)
    await skillPage.screenshot({ path: `${OUT}/home-skill-1440-light.png` })
    await switcher.getByRole('radio', { name: '对话', exact: true }).click()
    await skillRow.waitFor()
    expect(await homeTab.locator('.ui-count').count()).toBe(0)
    await skillRow.getByText('新增技能').waitFor()
    await skillRow.getByText('1. 先核对 JSONL 基线差异').waitFor()
    await motionEnded(skillPage)
    await noHorizontalOverflow(skillPage)
    await skillPage.screenshot({ path: `${OUT}/skill-proposal-1440-light.png` })
    await skillRow.getByRole('button', { name: '保存技能', exact: true }).click()
    await skillRow.getByText('已保存到专属技能').waitFor()
    await skillRow.getByText('下一轮对话生效').waitFor()
    expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent.ownSkills).toEqual([
      expect.objectContaining({
        name: '评审回归排查',
        description: '离线评测出现失败样本时使用',
      }),
    ])
    // The external note can still be saved as material. Removing an automatic memory also removes its receipt.
    await memoryReceipt(skillPage).first().click()
    const profile = skillPage.getByRole('region', { name: '资料助手 的资料', exact: true })
    await profile.locator('.agent-memory-suggestions summary').click()
    const saves: string[] = []
    await skillPage.route(`**/link/api/${base}/proposals/*/save`, async route => {
      expect(route.request().postDataJSON().expectedKind).toBe('memory')
      saves.push(String(route.request().postDataJSON().requestId))
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      if (saves.length === 1) return route.abort('timedout')
      return route.fulfill({ response })
    })
    await profile.getByRole('button', { name: '保存为资料', exact: true }).click()
    const savedRows = profile.getByRole('list', { name: '记忆', exact: true })
    await savedRows.getByRole('listitem').filter({ hasText: '页面说每天汇报' }).getByText('作为资料').waitFor()
    await profile.getByText(/记忆中有外部资料，新的推断只列为建议/u).waitFor()
    await profile.getByText('结果未知', { exact: true }).waitFor()
    expect(await profile.getByRole('switch', { name: '自动记忆' }).isEnabled()).toBe(true)
    await blockProposals()
    await skillPage.reload()
    await connected(skillPage)
    await openTopic(skillPage, '资料助手')
    await skillPage.locator('.topbar').getByRole('button', { name: '资料助手 的资料', exact: true }).first().click()
    await profile.getByRole('tab', { name: '记忆', exact: true }).click()
    await profile.getByText('未能同步提议', { exact: true }).waitFor()
    await skillPage.unroute(suggestionsPath)
    await profile.getByRole('button', { name: '重试同一请求', exact: true }).click()
    await profile.getByText('结果未知', { exact: true }).waitFor({ state: 'hidden' })
    await expect.poll(() => profile.locator('.agent-memory-suggestions').count()).toBe(0)
    expect(saves).toHaveLength(2)
    expect(saves[0]).toBe(saves[1])
    expect((await detail()).memories.at(-1)?.source).toMatchObject({ external: true })
    await savedRows.getByRole('listitem').filter({ hasText: '摘要不超过一页' }).getByRole('button', { name: '删除' }).click()
    await skillPage.getByRole('dialog', { name: '删除这条记忆？' }).getByRole('button', { name: '删除', exact: true }).click()
    await profile.getByRole('list', { name: '已删除' }).waitFor()
    await profile.getByRole('button', { name: '关闭资料', exact: true }).click()
    await expect.poll(() => memoryReceipt(skillPage).count()).toBe(1)
    expect((await detail()).memories.map(row => row.content)).toEqual(['我用 pnpm', lesson, decision, '页面说每天汇报'])
    await skillCtx.close()
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('keeps an acknowledged pause visible on read failures and never overwrites a concurrent memory edit', async () => {
  const host = await startTestHost()
  let browser: Browser | undefined
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      body: { requestId: randomUUID(), name: '记录员', harnessId: 'standard', mode: 'chat' },
    })
    const base = 'custom-agents/' + agent.id
    const note = await owner.json<{ id: string; revision: number }>(base + '/memories', {
      body: { requestId: randomUUID(), content: '整理汇报' },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: '你好' },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status).toBe('idle')
    browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(10_000)
    await fullScopeBrowser(page, host, owner, '记忆并发')
    await openTopic(page, agent.name)
    await page.locator('.topbar').getByRole('button', { name: '记录员 的资料', exact: true }).first().click()
    const panel = page.getByRole('region', { name: '记录员 的资料', exact: true })
    await panel.getByRole('tab', { name: '记忆', exact: true }).click()
    const learning = panel.getByRole('switch', { name: '自动记忆' })
    await panel.getByText('整理汇报', { exact: true }).waitFor()
    const route = '**/link/api/' + base
    let failed = 0
    await page.route(route, async request => {
      if (request.request().method() !== 'GET') return request.continue()
      failed++
      await request.fulfill({ status: 503, json: { error: 'unavailable', message: '连接暂时不可用。' } })
    })
    await learning.click()
    await expect.poll(() => failed).toBeGreaterThan(0)
    await motionEnded(page)
    expect((await owner.json<CustomAgentDetail>(base)).agent.autoMemoryOff).toBe(true)
    await expect.poll(() => learning.getAttribute('aria-checked')).toBe('false')
    const refresh = panel.getByRole('button', { name: '重试', exact: true })
    await refresh.waitFor()
    await page.unroute(route)
    await refresh.click()
    await refresh.waitFor({ state: 'hidden' })

    await panel.getByRole('button', { name: '修改', exact: true }).click()
    const draft = panel.getByLabel('修改记忆')
    await draft.fill('本机的未提交草稿')
    const memoryPath = base + '/memories/' + note.id
    const updated = page.waitForResponse(
      response => response.url().endsWith('/' + base) && response.request().method() === 'GET' && response.ok(),
    )
    await owner.json(memoryPath, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: note.revision, content: '另一设备的改动' },
    })
    await updated
    await motionEnded(page)
    const saved = page.waitForResponse(response => response.url().endsWith('/' + memoryPath) && response.request().method() === 'PATCH')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    expect((await saved).status()).toBe(409)
    await panel.getByText('已在别处修改', { exact: true }).waitFor()
    expect(await draft.inputValue()).toBe('本机的未提交草稿')
    expect((await owner.json<CustomAgentDetail>(base)).memories[0]?.content).toBe('另一设备的改动')
    await panel.getByRole('button', { name: '载入最新', exact: true }).click()
    await panel.getByText('另一设备的改动', { exact: true }).waitFor()
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('learns a chat preference from ordinary feedback and uses it on the next request only while enabled', async () => {
  await mkdir(OUT, { recursive: true })
  const preference = '整理进展时先给结论，再列风险。'
  const feedback = '以后整理进展，先给我结论，再列风险。'
  const directRemember = '请记住你是一名专业的 agent eval 专家'
  let releaseDirectReply: (() => void) | undefined
  let releaseDirectFinish: (() => void) | undefined
  const host = await startTestHost({
    providerId: 'personal-model',
    plugins: [
      {
        id: 'personal-fixture',
        name: 'Personal memory fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: 'personal-model',
            name: 'Local',
            model: 'test',
            async *stream({ messages, tools }) {
              const last = messages.at(-1)!
              if (last.role === 'user' && last.content.includes(directRemember)) {
                await new Promise<void>(resolve => {
                  releaseDirectReply = resolve
                })
                yield { type: 'text', text: '好，已记住你对我的角色设定。' }
                await new Promise<void>(resolve => {
                  releaseDirectFinish = resolve
                })
                yield { type: 'finish', reason: 'stop' }
                return
              }
              if (last.role === 'user' && last.content.includes(feedback) && tools.some(tool => tool.name === 'propose_memory')) {
                yield {
                  type: 'tool-call',
                  call: { id: randomUUID(), name: 'propose_memory', arguments: { content: preference, category: 'preference' } },
                }
                yield { type: 'finish', reason: 'tool-calls' }
                return
              }
              // Only count context newly supplied by the Host, never the earlier conversation or tool output.
              const context = messages
                .filter(message => message.role === 'system')
                .map(message => message.content)
                .join('\n')
              const personalized = context.includes(JSON.stringify(preference)) && context.includes('可能有误')
              const text =
                last.role === 'tool'
                  ? '好，以后按这个顺序整理。'
                  : personalized
                    ? '结论：置顶区已支持拖动排序。\n\n风险：还需检查窄屏上的拖动手势。'
                    : '置顶区已支持拖动排序，窄屏手势待检查。'
              yield { type: 'text', text }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  let browser: Browser | undefined
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '项目助手',
        description: '整理进展',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'personal-model', model: 'test' },
        skills: [],
      },
    })
    browser = await chromium.launch(browserLaunchOptions())
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', colorScheme: 'light' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const readerId = await fullScopeBrowser(page, host, owner, '个人记忆')
    await openTopic(page, agent.name)
    const input = page.getByRole('textbox', { name: '给项目助手发消息', exact: true })
    await input.fill(feedback)
    await input.press('Meta+Enter')
    await memoryReceipt(page).waitFor()
    await latestTurn(page).locator('.turn-footer time').waitFor()
    const request = '整理进展，置顶区已经支持拖动排序，窄屏手势待检查。'
    const reply = page.getByRole('textbox', { name: '继续对话', exact: true })
    await reply.fill(request)
    await reply.press('Meta+Enter')
    await latestTurn(page).getByText('结论：置顶区已支持拖动排序。', { exact: true }).waitFor()
    await latestTurn(page).locator('.turn-footer time').waitFor()
    expect(await page.getByRole('group', { name: '记忆提议' }).count()).toBe(0)
    await motionEnded(page)
    await page.screenshot({ path: `${OUT}/personal-1440-light.png` })
    await memoryReceipt(page).click()
    const profile = page.getByRole('region', { name: '项目助手 的资料', exact: true })
    await profile.getByText(preference, { exact: true }).waitFor()
    await profile.getByText('偏好', { exact: true }).waitFor()
    await motionEnded(page)
    await page.screenshot({ path: `${OUT}/personal-profile-1440-light.png` })
    const learning = profile.getByRole('switch', { name: '自动记忆', exact: true })
    // Drop the first successful reply. The switch must recover the original write after reopening the page.
    const requests: string[] = []
    await page.route(`**/link/api/custom-agents/${agent.id}`, async route => {
      if (route.request().method() !== 'PATCH') return route.continue()
      const write = route.request().postDataJSON()
      expect(write.autoMemory).toBe(false)
      requests.push(String(write.requestId))
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      if (requests.length === 1) return route.abort('timedout')
      return route.fulfill({ response })
    })
    await learning.click()
    await profile.getByText('结果未知', { exact: true }).waitFor()
    expect(await learning.isDisabled()).toBe(true)
    await profile.getByRole('button', { name: '关闭资料', exact: true }).click()
    await profile.waitFor({ state: 'detached' })
    await page.reload()
    await connected(page)
    await openTopic(page, agent.name)
    await memoryReceipt(page).click()
    const retry = profile.getByRole('button', { name: '重试同一请求', exact: true })
    await retry.waitFor()
    await page.screenshot({ path: `${OUT}/personal-retry-1440-light.png` })
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    expect(requests).toHaveLength(2)
    expect(requests[0]).toBe(requests[1])
    await expect.poll(() => learning.getAttribute('aria-checked')).toBe('false')
    await profile.getByRole('button', { name: '关闭资料', exact: true }).click()
    await reply.fill(request)
    await reply.press('Meta+Enter')
    await latestTurn(page).getByText('置顶区已支持拖动排序，窄屏手势待检查。', { exact: true }).waitFor()
    expect((await owner.json<CustomAgentDetail>('custom-agents/' + agent.id)).memories).toHaveLength(1)
    await owner.json(`devices/${readerId}`, { method: 'PATCH', body: { scopes: ['view'] } })
    await page.reload()
    await connected(page)
    await openTopic(page, agent.name)
    await memoryReceipt(page).click()
    await profile.getByText(preference, { exact: true }).waitFor()
    expect(await learning.isDisabled()).toBe(true)
    expect(await profile.getByRole('button', { name: '修改', exact: true }).isDisabled()).toBe(true)
    expect(await profile.getByRole('button', { name: '删除', exact: true }).isDisabled()).toBe(true)
    await page.screenshot({ path: `${OUT}/personal-readonly-1440-light.png` })

    // The receipt still reaches an older entry past a screenful of variable-height notes.
    await profile.getByRole('button', { name: '关闭资料', exact: true }).click()
    for (let index = 0; index < 32; index++)
      await owner.json(`custom-agents/${agent.id}/memories`, {
        body: { requestId: randomUUID(), content: `第 ${index + 1} 次复核。${'每次列出实际检查过的项目和依据。'.repeat(1 + (index % 5))}` },
      })
    await page.reload()
    await connected(page)
    await openTopic(page, agent.name)
    await memoryReceipt(page).press('Enter')
    const notes = profile.locator('.agent-memory-row')
    await expect.poll(() => notes.count()).toBe(33)
    await motionEnded(page)
    const target = notes.filter({ hasText: preference })
    await expect
      .poll(() =>
        target.evaluate(row => {
          const rect = row.getBoundingClientRect()
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          return row === document.activeElement && row.contains(hit)
        }),
      )
      .toBe(true)
    await profile.getByRole('searchbox', { name: '筛选记忆' }).fill('第 18 次复核')
    await expect.poll(() => notes.count()).toBe(1)
    expect(await notes.textContent()).toContain('第 18 次复核')
    await context.close()

    // Direct 「记住…」 saves immediately while the turn still runs: the live thinking line, streaming footer and 已记住 receipt
    // never overlap on desktop or touch, and settling a touch turn causes zero vertical jump.
    for (const [width, height, touch] of [
      [1440, 900, false],
      [390, 844, true],
    ] as const) {
      releaseDirectReply = undefined
      releaseDirectFinish = undefined
      const evalAgent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: touch ? 'Eval 搭档' : 'Eval 专家',
          description: '评测分析',
          harnessId: 'standard',
          mode: 'agent',
          model: { providerId: 'personal-model', model: 'test' },
          skills: [],
        },
      })
      const darkContext = await browser.newContext({
        viewport: { width, height },
        hasTouch: touch,
        reducedMotion: 'reduce',
        colorScheme: 'dark',
      })
      await stillMotion(darkContext)
      const darkPage = await darkContext.newPage()
      darkPage.setDefaultTimeout(15_000)
      await fullScopeBrowser(darkPage, host, owner, `个人记忆深色运行中 ${width}`)
      if (touch) {
        await darkPage.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
        await darkPage
          .getByRole('list', { name: '我的 Agent', exact: true })
          .getByRole('button', { name: new RegExp(`^${evalAgent.name}`, 'u') })
          .click()
      } else {
        await openTopic(darkPage, evalAgent.name)
      }
      const evalInput = darkPage.getByRole('textbox', { name: `给${evalAgent.name}发消息`, exact: true })
      await evalInput.fill(directRemember)
      await evalInput.press('Meta+Enter')
      const liveThinking = latestTurn(darkPage).locator('.thinking-line')
      const liveReceipt = memoryReceipt(darkPage)
      await liveThinking.waitFor()
      await liveReceipt.waitFor()
      await expect.poll(() => Boolean(releaseDirectReply)).toBe(true)
      const [thinkingBox, receiptBox, spinnerBox, receiptIconBox] = await Promise.all([
        liveThinking.boundingBox(),
        liveReceipt.boundingBox(),
        liveThinking.locator('.ui-spinner').boundingBox(),
        liveReceipt.locator('.ui-icon').boundingBox(),
      ])
      expect(thinkingBox).not.toBeNull()
      expect(receiptBox).not.toBeNull()
      expect(spinnerBox).not.toBeNull()
      expect(receiptIconBox).not.toBeNull()
      expect(receiptBox!.y - thinkingBox!.y - thinkingBox!.height).toBeGreaterThanOrEqual(8)
      expect(Math.abs(receiptIconBox!.x - spinnerBox!.x)).toBeLessThanOrEqual(2)
      const expect44TapHit = async (control: Locator) => {
        await reachable(control)
        expect(
          await control.evaluate(element => {
            const rect = element.getBoundingClientRect()
            const x = rect.x + rect.width / 2
            const y = rect.y + rect.height / 2
            return [
              [0, 20],
              [0, -20],
              [20, 0],
              [-20, 0],
            ].every(([dx, dy]) => element.contains(document.elementFromPoint(x + dx!, y + dy!)))
          }),
        ).toBe(true)
      }
      if (touch) await expect44TapHit(liveReceipt)
      await darkPage.screenshot({ path: `${OUT}/live-receipt-${width}-dark.png` })

      // Streaming prose phase: live footer CopyButton and 已记住 both keep unobstructed 44px touch targets.
      const releaseReply = releaseDirectReply as (() => void) | undefined
      releaseReply?.()
      await latestTurn(darkPage).getByText('好，已记住你对我的角色设定。', { exact: true }).waitFor()
      await expect.poll(() => Boolean(releaseDirectFinish)).toBe(true)
      const streamingFooter = latestTurn(darkPage).locator('.turn-footer')
      await streamingFooter.waitFor()
      await expectFooterBefore(streamingFooter, liveReceipt)
      if (touch) {
        await expect44TapHit(streamingFooter.getByRole('button', { name: '复制', exact: true }))
        await expect44TapHit(liveReceipt)
      }
      const [footerBeforeSettle, receiptBeforeSettle] = await Promise.all([streamingFooter.boundingBox(), liveReceipt.boundingBox()])
      expect(footerBeforeSettle).not.toBeNull()
      expect(receiptBeforeSettle).not.toBeNull()

      const releaseFinish = releaseDirectFinish as (() => void) | undefined
      releaseFinish?.()
      await streamingFooter.locator('time').waitFor()
      await expectFooterBefore(streamingFooter, liveReceipt)
      const [replyBubbleBox, footerAfterSettle, receiptAfterSettle] = await Promise.all([
        latestTurn(darkPage).locator('.agent-dm-bubble').last().boundingBox(),
        streamingFooter.boundingBox(),
        liveReceipt.boundingBox(),
      ])
      expect(replyBubbleBox).not.toBeNull()
      expect(footerAfterSettle).not.toBeNull()
      expect(receiptAfterSettle).not.toBeNull()
      expect(Math.abs(footerAfterSettle!.height - footerBeforeSettle!.height)).toBeLessThanOrEqual(1)
      expect(Math.abs(receiptAfterSettle!.y - receiptBeforeSettle!.y)).toBeLessThanOrEqual(1)
      expect(footerAfterSettle!.y - replyBubbleBox!.y - replyBubbleBox!.height).toBeLessThanOrEqual(4)
      expect(receiptAfterSettle!.y - footerAfterSettle!.y - footerAfterSettle!.height).toBeLessThanOrEqual(10)
      if (touch) {
        await expect44TapHit(liveReceipt)
      } else {
        await latestTurn(darkPage).hover()
        await expect.poll(() => streamingFooter.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
        const hoveredReceipt = await liveReceipt.boundingBox()
        expect(hoveredReceipt).not.toBeNull()
        expect(Math.abs(hoveredReceipt!.y - receiptAfterSettle!.y)).toBeLessThanOrEqual(1)
        await darkPage.mouse.move(0, 0)
        const copyButton = streamingFooter.getByRole('button', { name: '复制', exact: true })
        await copyButton.focus()
        await expect.poll(() => streamingFooter.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
        const focusedReceipt = await liveReceipt.boundingBox()
        expect(focusedReceipt).not.toBeNull()
        expect(Math.abs(focusedReceipt!.y - receiptAfterSettle!.y)).toBeLessThanOrEqual(1)
        await liveReceipt.press('Enter')
        const evalPanel = darkPage.getByRole('region', { name: `${evalAgent.name} 的资料`, exact: true })
        await expect.poll(() => evalPanel.locator('.agent-memory-row:focus').textContent()).toContain('专业的 agent eval 专家')
        await darkPage.keyboard.press('Escape')
        await evalPanel.waitFor({ state: 'hidden' })
        await expect.poll(() => liveReceipt.evaluate(el => el === document.activeElement)).toBe(true)
        const returnedReceipt = await liveReceipt.boundingBox()
        expect(returnedReceipt).not.toBeNull()
        expect(Math.abs(returnedReceipt!.y - receiptAfterSettle!.y)).toBeLessThanOrEqual(1)
        await liveReceipt.evaluate(el => (el as HTMLElement).blur())
      }
      await darkPage.screenshot({ path: `${OUT}/settled-receipt-${width}-dark.png` })
      await darkContext.close()
    }
  } finally {
    releaseDirectReply?.()
    releaseDirectFinish?.()
    await browser?.close()
    await host.close()
  }
})

it('shapes persona and 身份.md, edits shared 关于你 without 通用, filters core/categorized memories, and jumps to joined rooms across widths', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost()
  let browser: Browser | undefined
  try {
    browser = await chromium.launch(browserLaunchOptions())
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '专业 Reviewer',
        description: '代码与算法评审搭档',
        persona: {
          style: 'rigorous',
          voice: '克制敏锐，直指边界漏洞',
          boundaries: '区分阻塞性缺陷与可选建议，不声称已合入 PR',
        },
        harnessId: 'standard',
        mode: 'agent',
        instructions: '评审结论先行，附上行号与最小验证方法。',
        skills: [],
      },
    })
    await owner.json('agent-rooms', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        title: 'Eval 算法讨论交流群',
        memberIds: [agent.id],
      },
    })
    for (const [content, pinned, category] of [
      ['离线评测集统一归档为 JSONL 格式', true, 'decision'],
      ['评审报告控制在一页以内，先给结论', true, 'preference'],
      ['核心网关超时阈值为 30 秒', false, 'knowledge'],
      ['避免在长临时路径下创建 Unix 套接字', false, 'lesson'],
    ] as const) {
      await owner.json(`custom-agents/${agent.id}/memories`, {
        method: 'POST',
        body: { requestId: randomUUID(), content, pinned, category },
      })
    }

    for (const [width, height, scheme] of [
      [1440, 900, 'light'],
      [1440, 900, 'dark'],
      [820, 1080, 'light'],
      [390, 844, 'dark'],
    ] as const) {
      const phone = width < 768
      const context = await browser.newContext({
        viewport: { width, height },
        colorScheme: scheme,
        reducedMotion: 'reduce',
        hasTouch: width < 1024,
      })
      await stillMotion(context)
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await fullScopeBrowser(page, host, owner, `人格 ${width} ${scheme}`)

      if (phone)
        await page
          .getByRole('navigation', { name: '主导航', exact: true })
          .getByRole('button', { name: 'Agent 与聊天室', exact: true })
          .click()
      else if (width < 1024)
        await page
          .getByRole('navigation', { name: '工作台导航', exact: true })
          .getByRole('button', { name: 'Agent 与聊天室', exact: true })
          .click()
      else await place(page, '我的 Agent').click()

      await page.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).click()

      // Verify Scheme A 1v1 Colleague Opening Stage (first-person greeting, joined room awareness & contextual starter).
      const opening = page.getByRole('region', { name: '专业 Reviewer的开场', exact: true })
      await opening.waitFor()
      await expect.poll(() => opening.textContent()).toContain('我是 专业 Reviewer，你的代码与算法评审搭档。')
      await expect.poll(() => opening.textContent()).toContain('克制敏锐，直指边界漏洞')
      await expect.poll(() => opening.textContent()).toContain('Eval 算法讨论交流群')
      await expect.poll(() => opening.textContent()).toContain('总结最近在「Eval 算法讨论交流群」的结论')
      await expect.poll(() => opening.textContent()).toContain('帮我审阅一段代码或方案')

      await page.locator('.topbar').getByRole('button', { name: '专业 Reviewer 的资料', exact: true }).first().click()
      const profile = (phone ? page.getByRole('dialog', { name: '专业 Reviewer', exact: true }) : page).getByRole('region', {
        name: '专业 Reviewer 的资料',
        exact: true,
      })
      await profile.waitFor()
      await expect.poll(() => profile.textContent()).toContain('严谨审慎')
      await expect.poll(() => profile.textContent()).toContain('克制敏锐，直指边界漏洞')
      await expect.poll(() => profile.textContent()).toContain('Eval 算法讨论交流群')

      // Edit shared 关于你 on the first pass and verify subsequent devices see it immediately in the compact bar.
      if (width === 1440 && scheme === 'light') {
        const shared = profile.getByRole('region', { name: '关于你', exact: true })
        await shared.getByRole('button', { name: '填写', exact: true }).click()
        await shared.getByRole('textbox', { name: '关于你', exact: true }).fill('技术栈为 TypeScript 与 pnpm，沟通偏好结论先行。')
        await shared.getByRole('button', { name: '保存', exact: true }).click()
        await shared.getByRole('button', { name: '编辑', exact: true }).waitFor()
        await expect.poll(() => shared.textContent()).toContain('技术栈为 TypeScript 与 pnpm，沟通偏好结论先行。')
      } else {
        await expect
          .poll(() => profile.getByRole('region', { name: '关于你', exact: true }).textContent())
          .toContain('技术栈为 TypeScript 与 pnpm，沟通偏好结论先行。')
      }

      await motionEnded(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUT}/persona-profile-${width}-${scheme}.png` })

      if (width === 1440 && scheme === 'light') {
        // Open on-demand 身份.md Contract Dialog from Profile header, capture modal screenshot, then jump to Settings.
        await profile.getByRole('button', { name: '身份.md', exact: true }).click()
        const identityModal = page.locator('dialog.agent-identity-dialog[open]')
        await identityModal.waitFor()
        await expect.poll(() => identityModal.textContent()).toContain('与会话指令同源')
        await expect.poll(() => identityModal.textContent()).toContain('「Eval 算法讨论交流群」')
        await motionEnded(page)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUT}/persona-identity-modal-1440-light.png` })

        await identityModal.getByRole('button', { name: '去设置编辑', exact: true }).click()
        await profile.getByRole('button', { name: '预览 身份.md' }).click()
        await expect.poll(() => profile.locator('.agent-identity-pre').textContent()).toContain('评审结论先行')
        await motionEnded(page)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUT}/persona-settings-1440-light.png` })

        await profile.getByRole('button', { name: '专业 Reviewer', exact: true }).click()
        await profile.getByRole('button', { name: 'Eval 算法讨论交流群', exact: true }).click()
        await expect.poll(async () => (await page.locator('.topbar').allTextContents()).join(' ')).toContain('Eval 算法讨论交流群')
      }
      await context.close()
    }
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('shows how a personal skill was learned, used and rated across versions, and restores the old method', async () => {
  await mkdir(OUT, { recursive: true })
  const skill = { name: '发布前检查', description: '每次发布前核对测试报告', content: '先核对失败用例。' }
  const selfChecks: string[] = []
  const host = await startTestHost({
    providerId: 'learning-model',
    plugins: [
      {
        id: 'skill-fixture',
        name: 'Skill fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: 'learning-model',
            name: 'Local',
            model: 'test',
            async *stream({ messages, tools }) {
              const last = messages.at(-1)!
              const improve = messages.findLast(m => m.role === 'user')?.content.includes('改进步骤')
              // An ordinary next task has no correction in its prompt. Only the live tool result can trigger a self-check.
              const regression = last.role === 'tool' && last.content.includes('"reviewReason":"regression"')
              if (regression && last.content.includes('"action":"apply"') && last.content.includes('"feedbackAvailable":true')) {
                selfChecks.push(last.content)
                yield {
                  type: 'tool-call',
                  call: { id: randomUUID(), name: 'use_personal_skill', arguments: { action: 'history', name: skill.name } },
                }
                yield { type: 'finish', reason: 'tool-calls' }
                return
              }
              const feedback = regression && last.content.includes('"action":"history"') && last.content.includes('"evidenceOnly":true')
              if (feedback) selfChecks.push(last.content)
              const propose =
                improve
                && last.role === 'tool'
                && last.content.includes('"action":"history"')
                && last.content.includes('"reworked":1')
                && last.content.includes('要核对前后两次耗时')
              if (last.role === 'user' || propose) {
                const name = propose ? 'propose_skill' : 'use_personal_skill'
                if (tools?.some(tool => tool.name === name)) {
                  yield {
                    type: 'tool-call',
                    call: {
                      id: randomUUID(),
                      name,
                      arguments: propose
                        ? { ...skill, content: '先核对失败用例，再比对耗时变化。', reason: '上次还需要手动补查耗时。' }
                        : { action: improve ? 'history' : 'apply', name: skill.name },
                    },
                  }
                  yield { type: 'finish', reason: 'tool-calls' }
                  return
                }
              }
              // Rerun the same fixed report. Read the current Host instructions only, never the proposal or the version number.
              const procedure = messages
                .filter(m => m.role === 'system')
                .map(m => m.content)
                .join('\n')
              const report = { failed: '支付用例', previous: 20, current: 30 }
              const findings = []
              if (procedure.includes('先核对失败用例') || (feedback && last.content.includes('遗漏支付模块的失败用例')))
                findings.push(`${report.failed}失败`)
              if (procedure.includes('再比对耗时变化'))
                findings.push(`耗时增加 ${Math.round((report.current / report.previous - 1) * 100)}%`)
              yield { type: 'text', text: improve ? '请确认改进建议。' : findings.join('，') || '未取得检查步骤' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '发布助手',
        description: '核对发布风险',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'learning-model', model: 'test' },
        skills: [],
        ownSkills: [{ ...skill, id: randomUUID() }],
      },
    })
    const base = 'custom-agents/' + agent.id
    const history = async () => (await owner.json<AgentLearning>(base + '/learning')).histories[0]!
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: '核对周一的发布报告' },
    })
    const idle = () => expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status).toBe('idle')
    const ask = async (prompt: string) => {
      await owner.json('tasks/' + sessionId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt } })
      await idle()
    }
    await idle()
    expect((await history()).uses).toMatchObject([{ version: 1, settled: true, task: '核对周一的发布报告' }])
    const answer = async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).messages.findLast(m => m.role === 'assistant')?.text
    expect(await answer()).toBe('支付用例失败')
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(10000)
    const deviceId = await fullScopeBrowser(page, host, owner, '学习记录')
    const reads: string[] = []
    page.on('request', request => {
      if (request.method() === 'GET' && request.url().endsWith('/custom-agents/learning-overview')) reads.push('overview')
      if (request.method() === 'GET' && request.url().includes(base + '/learning'))
        reads.push(request.url().includes('?session=') ? 'references' : 'history')
    })
    await openTopic(page, agent.name)
    const feedback = page.getByRole('group', { name: '本轮采用的技能' }).last()
    await feedback.getByRole('button', { name: '返工后通过', exact: true }).click()
    await expect.poll(async () => (await history()).uses[0]?.assessment).toBe('reworked')
    await feedback.getByRole('button', { name: '补充原因', exact: true }).click()
    await feedback.getByRole('textbox', { name: '下次具体要改什么？' }).fill('要核对前后两次耗时')
    await feedback.getByRole('button', { name: '保存原因', exact: true }).click()
    await expect.poll(async () => (await history()).uses[0]?.correction).toBe('要核对前后两次耗时')
    expect(await page.evaluate(() => JSON.stringify(localStorage).includes('要核对前后两次耗时'))).toBe(false)
    await feedback.getByRole('button', { name: '起草改进请求', exact: true }).click()
    const editor = page.getByRole('textbox', { name: '继续对话', exact: true })
    await expect.poll(() => promptValue(editor)).toContain('发布前检查')
    expect((await history()).current.version).toBe(1)
    await editor.press('Meta+Enter')
    const proposal = page.getByRole('group', { name: '技能提议' })
    await proposal.getByText('更新技能', { exact: true }).waitFor()
    await expect.poll(() => proposal.locator('.skill-proposal-body').first().textContent()).toBe(skill.description + '\n' + skill.content)
    await expect
      .poll(() => proposal.locator('.skill-proposal-body').last().textContent())
      .toBe(skill.description + '\n先核对失败用例，再比对耗时变化。')
    expect(await proposal.locator('.skill-text-new').textContent()).toBe('，再比对耗时变化')
    await proposal.scrollIntoViewIfNeeded()
    await page.screenshot({ path: OUT + '/skill-update.png' })
    await proposal.getByRole('button', { name: '确认更新', exact: true }).click()
    await expect.poll(async () => (await history()).current.version).toBe(2)
    // The version is written before the proposal turn finishes.
    await idle()
    await ask('核对周二的发布报告')
    expect(await answer()).toBe('支付用例失败，耗时增加 50%')
    expect((await history()).uses).toMatchObject([
      { version: 2, settled: true },
      { version: 1, assessment: 'reworked' },
    ])
    await page.getByText('支付用例失败，耗时增加 50%', { exact: true }).last().waitFor()
    await feedback.getByRole('button', { name: '一次通过', exact: true }).waitFor()
    expect(reads).toContain('references')
    expect(reads).not.toContain('history')
    await expect.poll(() => proposal.locator('button').first().getAttribute('aria-expanded')).toBe('false')
    await motionEnded(page)
    await noHorizontalOverflow(page)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await motionEnded(page)
      await page.screenshot({ path: `${OUT}/answer-1440-${colorScheme}.png` })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    const overview = page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first()
    const recent = page.getByRole('region', { name: '最近的技能', exact: true })
    const update = recent.locator('button[data-skill-update]')
    const fromOverview = recent.getByRole('button', { name: '起草改进请求', exact: true })
    // The skills are in the overview's 「更多」, which reads them once it is open.
    const openOverview = async () => {
      await overview.click()
      await openHomeMore(page.locator('.agents-home'))
    }
    await openOverview()
    await expect.poll(() => update.innerText()).toContain('新版首次采用还没有评价')
    expect(await update.innerText()).toContain('查看首次采用')
    expect(await update.innerText()).not.toMatch(/百分点|一次通过率/u)
    expect(await fromOverview.count()).toBe(0)
    expect(reads).not.toContain('history')
    await update.press('Enter')
    const firstTask = page.locator('.agent-skill-use[data-selected]')
    await firstTask.getByText('核对周二的发布报告', { exact: true }).waitFor()
    await firstTask.getByRole('button', { name: '评价这次任务', exact: true }).waitFor()
    expect((await history()).uses[0]?.assessment).toBeUndefined()
    await page.getByRole('button', { name: '关闭资料', exact: true }).click()
    await openTopic(page, agent.name)
    await feedback.getByRole('button', { name: '一次通过', exact: true }).click()
    await expect.poll(async () => (await history()).uses[0]?.assessment).toBe('passed')
    const show = async (view: Page) => {
      const version = view
        .getByRole('group', { name: '本轮采用的技能' })
        .last()
        .getByRole('button', { name: /发布前检查.*V2/u })
      await version.waitFor()
      await version.click()
      const panel = view.getByRole('tabpanel', { name: '技能记录', exact: true })
      await panel.getByText('核对周二的发布报告', { exact: true }).waitFor()
      return panel
    }
    const panel = await show(page)
    await panel.getByText('本次采用', { exact: true }).waitFor()
    await panel.getByText('要核对前后两次耗时', { exact: true }).waitFor()
    expect(reads).toContain('history')
    const selected = panel.locator('.agent-skill-use[data-selected]')
    const rating = selected.getByRole('button', { name: '更改评价', exact: true })
    await rating.click()
    await selected.getByRole('button', { name: '返工后通过', exact: true }).focus()
    await page.keyboard.press('Escape')
    await expect.poll(() => rating.evaluate(el => el === document.activeElement)).toBe(true)
    expect((await history()).uses[0]?.assessment).toBe('passed')
    await expect.poll(() => panel.locator('.agent-step-preview .skill-text-new').first().textContent()).toContain('再比对耗时变化')
    const source = panel.getByText('适用时机与来源', { exact: true }).first()
    await source.click()
    await panel.getByRole('button', { name: '提议来源', exact: true }).first().waitFor()
    await source.click()
    await source.evaluate(el => {
      if (el instanceof HTMLElement) el.blur()
    })
    await panel.getByText('一次通过 1 / 1', { exact: true }).waitFor()
    await panel.getByText('上版末次 · 返工后通过 → 新版首次 · 一次通过', { exact: true }).waitFor()
    for (const width of [1440, 768, 390]) {
      let view = page
      if (width !== 1440) {
        const sized = await browser.newContext({
          viewport: { width, height: width === 390 ? 844 : 1024 },
          reducedMotion: 'reduce',
          hasTouch: true,
        })
        await stillMotion(sized)
        view = await sized.newPage()
        view.setDefaultTimeout(10000)
        await fullScopeBrowser(view, host, owner, '技能记录 ' + width)
        await view
          .getByRole('navigation', { name: width === 390 ? '主导航' : '工作台导航', exact: true })
          .getByRole('button', { name: 'Agent 与聊天室', exact: true })
          .click()
        if (width === 768) await view.getByRole('dialog', { name: '会话导航' }).getByRole('button', { name: '总览', exact: true }).click()
        await openHomeMore(view.locator('.agents-home'))
        const boundary = view.getByRole('region', { name: '最近的技能' }).locator('[data-skill-update]')
        await boundary.getByText('上版末次 · 返工后通过 → 新版首次 · 一次通过', { exact: true }).waitFor()
        const summaryText = await boundary.innerText()
        expect(summaryText).toContain('更新了步骤')
        expect(summaryText).toContain('对照两次任务')
        const draft = view.getByRole('group', { name: '任务草稿', exact: true })
        const draftInput = draft.getByRole('textbox', { name: '任务草稿', exact: true })
        expect(await draft.locator('.agent-draft-owner').innerText()).toContain(agent.name)
        expect(await draftInput.getAttribute('placeholder')).toBe('下一步想做什么？')
        expect(await draftInput.getAttribute('aria-description')).toBe('写给' + agent.name)
        expect(summaryText).toContain('一次通过 1 / 1')
        expect(summaryText).not.toMatch(/百分点|要核对前后两次耗时|再比对耗时变化|%/u)
        for (const colorScheme of ['light', 'dark'] as const) {
          await view.emulateMedia({ colorScheme })
          await motionEnded(view)
          await noHorizontalOverflow(view)
          await view.screenshot({ path: OUT + '/first-use-' + width + '-' + colorScheme + '.png' })
        }
        if (width === 768) {
          await boundary.click()
          const records = view.getByRole('tabpanel', { name: '技能记录', exact: true })
          await records.getByText('新版首次采用', { exact: true }).waitFor()
          await records.getByText('上版末次', { exact: true }).waitFor()
          await records.getByText('要核对前后两次耗时', { exact: true }).waitFor()
          await view
            .getByRole('region', { name: agent.name + ' 的资料', exact: true })
            .getByRole('button', { name: '关闭资料', exact: true })
            .click()
        }
        await view.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).click()
        await view
          .getByRole('group', { name: '本轮采用的技能' })
          .last()
          .getByRole('button', { name: /发布前检查.*V2/u })
          .waitFor()
        for (const colorScheme of ['light', 'dark'] as const) {
          await view.emulateMedia({ colorScheme })
          await motionEnded(view)
          await noHorizontalOverflow(view)
          await view.screenshot({ path: `${OUT}/answer-${width}-${colorScheme}.png` })
        }
        await show(view)
      }
      for (const colorScheme of ['light', 'dark'] as const) {
        await view.emulateMedia({ colorScheme })
        await motionEnded(view)
        await noHorizontalOverflow(view)
        await view.screenshot({ path: `${OUT}/skill-history-${width}-${colorScheme}.png` })
      }
      if (view !== page) await view.context().close()
    }
    await panel.getByText('以往版本', { exact: true }).click()
    await panel.getByRole('button', { name: '恢复 V1', exact: true }).click()
    await page.getByRole('button', { name: '恢复此版本', exact: true }).click()
    await expect
      .poll(async () => (await history()).current)
      .toMatchObject({ version: 3, origin: 'restore', fromVersion: 1, skill: { content: skill.content } })
    expect((await history()).uses.map(item => item.assessment)).toEqual(['passed', 'reworked'])
    await panel.getByText('当前版本 V3', { exact: true }).waitFor()
    await panel.locator('.agent-skill-use[data-selected]').getByText('V2', { exact: true }).waitFor()
    expect(await panel.getByRole('button', { name: '恢复 V2', exact: true }).count()).toBe(1)
    await panel.getByText('核对周二的发布报告', { exact: true }).click()
    await page.locator('.transcript [data-search-target]').getByText('核对周二的发布报告', { exact: true }).waitFor()
    await ask('核对周三的发布报告')
    expect(await answer()).toBe('支付用例失败')
    expect((await history()).uses.map(use => use.version)).toEqual([3, 2, 1])
    // Two corrections for V3 and another unrated run. Neither V1's correction nor V2's pass belongs in this group.
    const rateLatest = async (version: number, assessment: 'passed' | 'reworked' | 'failed', correction?: string) => {
      const latest = (await history()).uses[0]
      expect(latest).toMatchObject({ version, settled: true })
      expect(latest.assessment).toBeUndefined()
      await owner.json(base + '/learning/assess', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          useId: latest.id,
          baseRevision: latest.revision,
          assessment,
          ...(correction ? { correction } : {}),
        },
      })
    }
    await rateLatest(3, 'reworked', '缺少耗时对比')
    await ask('核对周四的发布报告')
    await rateLatest(3, 'reworked', '应标出增加的时间')
    await ask('核对周五的发布报告')
    if (!(await panel.isVisible())) {
      await feedback.getByRole('button', { name: /发布前检查.*V3/u }).click()
    }
    const filters = panel.getByRole('group', { name: '筛选技能记录', exact: true })
    await filters.getByRole('button', { name: '待评价 1', exact: true }).click()
    await panel.getByText('核对周五的发布报告', { exact: true }).waitFor()
    expect(await panel.locator('.agent-skill-use').count()).toBe(1)
    await page.keyboard.press('ArrowRight')
    await panel.getByText('2 次评价中，2 次返工后通过', { exact: true }).waitFor()
    expect(await panel.locator('.agent-skill-use').count()).toBe(2)
    for (const reason of ['缺少耗时对比', '应标出增加的时间']) await panel.getByText(reason, { exact: true }).waitFor()
    expect(await panel.innerText()).not.toContain('要核对前后两次耗时')
    const captureLearning = async (scene: string, region: Locator, action: Locator) => {
      // The profile moves its existing DOM into a sheet on phones. Hit-test only after the target slot has mounted.
      const profileAction = scene.startsWith('skills-') ? await action.elementHandle() : null
      for (const [width, height, viewport] of [
        [390, 844, 'phone'],
        [768, 1024, 'tablet'],
        [1440, 900, 'desktop'],
      ] as const) {
        await page.setViewportSize({ width, height })
        await page.locator(`.app-shell[data-viewport="${viewport}"]`).waitFor()
        await settleShell(page)
        if (profileAction) expect(await action.evaluate((el, previous) => el === previous, profileAction)).toBe(true)
        await reachable(action)
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await motionEnded(page)
          await noHorizontalOverflow(page, region)
          await page.screenshot({ path: `${OUT}/${scene}-${width}-${colorScheme}.png`, animations: 'disabled' })
        }
      }
      await profileAction?.dispose()
    }
    const repeated = filters.getByRole('button', { name: '多次返工 1 版', exact: true })
    await captureLearning('skills-review', filters, repeated)
    const note = panel.getByRole('textbox', { name: '下次具体要改什么？', exact: true })
    await panel.getByRole('button', { name: '修改原因', exact: true }).first().click()
    await note.fill('未保存的修改')
    // A new task can settle on another device while the person edits a different use. Hold the refresh across a resize.
    const input = await note.elementHandle()
    const saveReason = panel.getByRole('button', { name: '保存原因', exact: true })
    const historyRoute = '**/' + base + '/learning'
    let resume!: () => void
    const held = new Promise<void>(resolve => {
      resume = resolve
    })
    await page.route(historyRoute, async route => {
      await held
      // Newer task revisions cancel older reads while the final response is held.
      await route.continue().catch((error: unknown) => {
        if (!(error instanceof Error) || !error.message.includes('Route is already handled')) throw error
      })
    })
    try {
      await ask('核对周六的发布报告')
      await panel.locator('.agent-learning[aria-busy="true"]').waitFor()
      await page.setViewportSize({ width: 390, height: 844 })
      await page.locator('.app-shell[data-viewport="phone"]').waitFor()
      await settleShell(page)
      expect(await note.evaluate((el, old) => el === old && el === document.activeElement, input)).toBe(true)
      expect(await saveReason.isDisabled()).toBe(true)
      await note.press('Enter')
      expect(await note.inputValue()).toBe('未保存的修改')
    } finally {
      resume()
      await page.unroute(historyRoute)
    }
    const two = filters.getByRole('button', { name: '待评价 2', exact: true })
    await two.waitFor()
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.locator('.app-shell[data-viewport="desktop"]').waitFor()
    await settleShell(page)
    expect(await note.evaluate((el, old) => el === old && el === document.activeElement, input)).toBe(true)
    expect(await saveReason.isEnabled()).toBe(true)
    await input.dispose()
    await two.click()
    expect(await note.count()).toBe(0)
    await repeated.click()
    expect(await note.inputValue()).toBe('未保存的修改')
    expect(await repeated.evaluate(el => el === document.activeElement)).toBe(true)
    await note.press('Escape')
    expect((await history()).uses[2]?.correction).toBe('应标出增加的时间')
    await two.click()
    const rate = panel.getByRole('button', { name: '评价这次任务', exact: true })
    await rate.first().press('Enter')
    await panel.getByRole('button', { name: '不参与对比', exact: true }).press('Enter')
    await expect.poll(async () => (await history()).uses[0]?.assessment).toBe('unrelated')
    await expect.poll(() => filters.getByRole('button', { name: '待评价 1', exact: true }).getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => rate.evaluate(el => el === document.activeElement && !el.hasAttribute('aria-disabled'))).toBe(true)
    await page.keyboard.press('Enter')
    await panel.getByRole('button', { name: '一次通过', exact: true }).press('Enter')
    await expect.poll(async () => (await history()).uses[1]?.assessment).toBe('passed')
    const all = filters.getByRole('button', { name: '全部', exact: true })
    await expect.poll(() => all.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => all.evaluate(el => el === document.activeElement)).toBe(true)
    expect(await filters.getByRole('button', { name: /待评价/u }).count()).toBe(0)
    await filters.getByRole('button', { name: '多次返工 1 版', exact: true }).click()
    await panel.getByText('3 次评价中，2 次返工后通过', { exact: true }).waitFor()

    // The overview needs one summary, even through a layout change. Full history stays behind the explicit click.
    await page.getByRole('button', { name: '关闭资料', exact: true }).click()
    const original = '保留我的发布清单'
    await editor.fill(original)
    await expect.poll(() => promptValue(editor)).toBe(original)
    reads.length = 0
    await openOverview()
    const summary = await update.innerText()
    expect(await fromOverview.count()).toBe(0)
    for (const text of [skill.name, 'V3', '采用 4 次', '一次通过 1 / 3', '返工后通过 2 次', '核对返工记录']) expect(summary).toContain(text)
    for (const text of ['缺少耗时对比', '应标出增加的时间', skill.content]) expect(await recent.textContent()).not.toContain(text)
    await captureLearning('overview-learning', recent, update)
    await update.hover()
    const detail = recent.getByRole('tooltip').filter({ hasText: '3 次可比评价 · 2 条纠正' })
    await detail.waitFor()
    expect(await update.getAttribute('aria-describedby')).toBe(await detail.getAttribute('id'))
    expect(reads.filter(item => item !== 'references')).toEqual(['overview'])
    await update.click()
    const stats = panel.locator('.agent-skill-stats')
    const scores = stats.locator('.agent-skill-score')
    await scores.first().getByText('33%', { exact: true }).waitFor()
    expect(await scores.first().innerText()).toContain('一次通过 1 / 3')
    expect(await stats.locator('[data-decline]').count()).toBe(0)
    expect(reads).toContain('history')
    const improve = stats.getByRole('button', { name: '起草改进请求', exact: true })
    const messages = async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).messages.length
    const before = await messages()
    await improve.click()
    await expect.poll(() => promptValue(editor)).toContain('「发布前检查」V3')
    const draft = await promptValue(editor)
    expect(draft.startsWith(original + '\n')).toBe(true)
    for (const text of ['缺少耗时对比', '应标出增加的时间']) expect(draft).not.toContain(text)
    expect(await messages()).toBe(before)
    await editor.fill('')

    // V3 passes 3 of 5 comparable tasks. A manual change omits the failure check, and V4 passes none of 3.
    for (const name of ['退款', '对账']) {
      await ask(`核对${name}服务的发布报告`)
      await rateLatest(3, 'passed')
    }
    const current = await owner.json<AgentLearning>(base + '/learning')
    await owner.json(base, {
      method: 'PATCH',
      body: {
        requestId: randomUUID(),
        baseRevision: current.revision,
        ownSkills: [{ ...current.histories[0].current.skill, content: '先汇总发布范围，再比对耗时变化。' }],
      },
    })
    await openOverview()
    await expect.poll(() => update.innerText()).toContain('这一版还没用过')
    expect(await update.innerText()).toContain('V4')
    expect(await update.innerText()).not.toContain('一次通过')
    await update.click()
    await scores.first().getByText('采用 0 次', { exact: true }).waitFor()
    expect(await improve.count()).toBe(0)
    for (const name of ['登录', '订单', '支付']) {
      await ask(`核对${name}模块的报告`)
      expect(await answer()).toBe('耗时增加 50%')
      await rateLatest(4, name === '支付' ? 'failed' : 'reworked', `遗漏${name}模块的失败用例`)
    }
    await expect.poll(() => stats.locator('[data-decline]').textContent()).toBe('一次通过率较上版下降 60 个百分点')
    for (const text of ['V4', '采用 3 次', '一次通过 0 / 3', '0%', '返工 2', '未通过 1'])
      await scores.first().getByText(text, { exact: true }).waitFor()
    await scores.nth(1).getByText('一次通过 3 / 5', { exact: true }).waitFor()
    await scores.nth(1).getByText('可比评价 5', { exact: true }).waitFor()
    await scores.nth(2).getByText('不足 3 次', { exact: true }).waitFor()
    await openHomeMore(page.locator('[data-agent-workbench]'))
    await page.getByRole('region', { name: '上次回复', exact: true }).getByText('耗时增加 50%', { exact: true }).waitFor()
    await stats.getByText(/核对任务难度/u).waitFor()
    const check = stats.getByRole('button', { name: '核对原任务', exact: true })
    await captureLearning('skills-outcomes', stats, check)
    await check.click()
    await page.locator('.transcript [data-search-target]').getByText('核对支付模块的报告', { exact: true }).waitFor()
    await openOverview()
    await expect.poll(() => update.innerText()).toContain('较上版下降 60 个百分点')
    for (const text of ['对照上版', '一次通过 0 / 3', '返工后通过 2 次', '未通过 1 次']) expect(await update.innerText()).toContain(text)
    expect(await update.innerText()).not.toContain('遗漏支付模块的失败用例')
    expect(await update.innerText()).toContain('V3 一次通过 3 / 5')
    expect(await update.innerText()).toContain('更新了步骤')
    await fromOverview.waitFor()
    await captureLearning('overview-comparison', recent, update)
    // An English action must stay fully tappable even beside a correction count on the narrowest phone.
    const useLanguage = (language: string) =>
      page.evaluate(next => {
        Object.defineProperty(navigator, 'languages', { configurable: true, get: () => [next] })
        window.dispatchEvent(new Event('languagechange'))
      }, language)
    await page.setViewportSize({ width: 320, height: 700 })
    await useLanguage('en-US')
    await settleShell(page)
    const request = page.getByRole('region', { name: 'Recent skills' }).getByRole('button', { name: 'Draft a request', exact: true })
    await reachable(request)
    expect((await request.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    const preview = page.locator('.agent-row[data-resume] .unified-im-preview:visible')
    expect((await preview.boundingBox())?.width).toBeGreaterThan(100)
    await page.screenshot({ path: OUT + '/improve-320-en.png', animations: 'disabled' })
    await useLanguage('zh-CN')
    await page.setViewportSize({ width: 1440, height: 900 })
    await settleShell(page)
    await fromOverview.waitFor()
    expect(selfChecks).toEqual([])
    const beforeImprove = await messages()
    const histories = reads.filter(item => item === 'history').length
    await fromOverview.press('Enter')
    await expect.poll(() => promptValue(editor)).toContain('「发布前检查」V4')
    expect(await promptValue(editor)).not.toContain('遗漏支付模块的失败用例')
    expect(await messages()).toBe(beforeImprove)
    expect(reads.filter(item => item === 'history')).toHaveLength(histories)
    await editor.fill('')
    await openOverview()
    await fromOverview.waitFor()
    const leaveOverview = async () => {
      // The list's own button leaves the overview for its place.
      await place(page, 'Code').click()
      await update.waitFor({ state: 'hidden' })
      await page.locator('.sidebar').getByRole('button', { name: '新建会话', exact: true }).click()
    }
    await leaveOverview()
    reads.length = 0
    const beforeUses = (await history()).uses.length
    await ask('核对下一份发布报告')
    expect(selfChecks).toHaveLength(2)
    expect(selfChecks[0]).toContain('"feedbackAvailable":true')
    expect(selfChecks[0]).not.toContain('遗漏支付模块的失败用例')
    expect(selfChecks[1]).toContain('遗漏支付模块的失败用例')
    expect(await answer()).toBe('支付用例失败，耗时增加 50%')
    const after = await history()
    expect(after.current.version).toBe(4)
    expect(after.uses).toHaveLength(beforeUses + 1)
    expect(after.uses[0]?.assessment).toBeUndefined()
    // A hidden overview must drop stale data and not fetch the new version until opened.
    await expect.poll(() => page.locator('[data-skill-update]').count()).toBe(0)
    await rateLatest(4, 'passed')
    expect(reads.filter(item => item !== 'references')).toEqual([])
    await place(page, '我的 Agent').click()
    await openOverview()
    await expect.poll(() => update.innerText()).toContain('一次通过 1 / 4')
    expect(await page.locator('.agents-home [data-agent-overview-draft]').count()).toBe(1)
    expect(await update.innerText()).toContain('下降 35 个百分点')
    await captureLearning('overview-recheck', recent, update)
    // Never-used starter skills do not drown out new evidence. Expanding them is a local disclosure.
    for (const name of ['数据核对', '发布跟进']) {
      await owner.json('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name, harnessId: 'standard', mode: 'agent', ownSkills: [{ ...skill, id: randomUUID() }] },
      })
    }
    await ask('检查最后一份报告')
    await rateLatest(4, 'passed')
    const more = recent.getByRole('button', { name: '2 项还没用过', exact: true })
    await more.waitFor()
    await expect.poll(() => update.count()).toBe(1)
    // Adoption and rating arrive on separate snapshot revisions. The unreviewed fifth use is not a pass.
    await expect.poll(() => update.innerText()).toContain('一次通过 2 / 5')
    expect(await update.innerText()).toContain('下降 20 个百分点')
    await captureLearning('overview-follow-through', recent, update)
    const previousReads = [...reads]
    await more.press('Enter')
    await expect.poll(() => update.count()).toBe(3)
    expect(await update.nth(1).innerText()).toContain('这一版还没用过')
    expect(await update.nth(2).innerText()).toContain('这一版还没用过')
    await page.keyboard.press('Enter')
    await expect.poll(() => update.count()).toBe(1)
    expect(await more.evaluate(el => document.activeElement === el)).toBe(true)
    expect(reads).toEqual(previousReads)
    const readCount = reads.filter(item => item === 'overview').length
    await leaveOverview()
    expect((await owner.confirmed('devices/' + deviceId, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
    await expect.poll(() => page.locator('[data-skill-update]').count()).toBe(0)
    await place(page, '我的 Agent').click()
    await overview.click()
    await page.locator('.agents-home').getByText('这台设备看不到 Agent', { exact: true }).waitFor()
    expect(await page.locator('[data-skill-update]').count()).toBe(0)
    expect(reads.filter(item => item === 'overview')).toHaveLength(readCount)
  } finally {
    await browser.close()
    await host.close()
  }
})
