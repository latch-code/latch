import { chromium, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentDetail, CustomAgentList, Handoff, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, installFakeGh, seedLegacyAgents, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { MAC_HOST, startTestHost, type TestHost } from './helpers/host.ts'
import {
  closeSettings,
  noHorizontalOverflow,
  openHomeMore,
  openSession,
  reachable,
  settleShell,
  showSidebarSpace,
  sidebarPlace,
} from './helpers/layout.ts'
import { stillMotion, VISUAL_TIME } from './helpers/visual.ts'
import { promptValue } from './helpers/prompt.ts'
import { homeInput } from './helpers/workbench.ts'

const OUT = 'test-results/my-agents'

/** A local model service, so the built-in Harness answers without the demo model. */
const fixture: HarnessPlugin = {
  id: 'agents-fixture',
  name: 'Agents fixture',
  version: '1',
  description: '',
  activate(context) {
    context.registerProvider({
      id: 'agents-fixture',
      name: 'Agents fixture',
      model: 'fixture',
      async *stream({ messages }) {
        const last = messages.at(-1)
        if (last?.role === 'user' && last.content.includes('整理支付回归清单')) {
          yield {
            type: 'tool-call',
            call: {
              id: randomUUID(),
              name: 'propose_todo',
              arguments: { title: '复核支付重试的耗时变化', prompt: '核对失败用例并比较前后耗时。' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield {
          type: 'text',
          text: last?.role === 'tool' && last.content.includes('复核支付重试') ? '重试场景还需对照上次的耗时。' : '已收到。',
        }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}

/** A browser with the full data scope, which Agents need. */
async function fullScopeBrowser(page: Page, host: TestHost, owner: TestDevice, name: string) {
  await enrollBrowser(page, host, { name })
  const id = host.host.security.devices.list().find(device => device.name === name)!.id
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
  await page.reload()
  await connected(page)
  return id
}

/** The page has stopped moving: a pushed level has slid (or faded) in. */
const settled = (page: Page) =>
  page
    .locator('.agents-page')
    .evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished.catch(() => undefined))))

/** Picks one dot-matrix icon, tone, or color from the header's picker; the Host's answer is what the picker then shows. */
async function pickAvatar(page: Page, owner: TestDevice, agentId: string, row: '点阵' | '着色' | '颜色', name: string) {
  const option = page.getByRole('radiogroup', { name: row }).getByRole('radio', { name, exact: true })
  const saved = page.waitForResponse(
    response => response.request().method() === 'PATCH' && response.url().includes(`/custom-agents/${agentId}`) && response.ok(),
  )
  await option.click()
  await expect.poll(() => option.getAttribute('aria-checked')).toBe('true')
  await saved
  const { agents } = await owner.json<CustomAgentList>('custom-agents')
  return agents.find(agent => agent.id === agentId)!.avatar
}

/** Browsing either list leaves the foreground alone. Open 总览 explicitly when that is the destination. */
const place = (page: Page, name: 'Code' | '我的 Agent') =>
  page.getByRole('radio', { name: name === 'Code' ? '项目与代码' : 'Agent 与聊天室', exact: true }).first()
const openAgentHome = async (page: Page) => {
  await place(page, '我的 Agent').click()
  await page.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).click()
}
/**
 * ⇧⌘1 and ⇧⌘2 switch the page and the list. With no further input, the destination's primary action takes focus.
 */
const goByKey = async (page: Page, name: 'Code' | '我的 Agent') => {
  await page.keyboard.press(name === 'Code' ? 'Meta+Shift+Digit1' : 'Meta+Shift+Digit2')
  await expect.poll(() => place(page, name).getAttribute('aria-checked')).toBe('true')
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
    .toBe(name === 'Code' ? '新建会话' : '总览')
}
/** 我的 Agent's list in the sidebar. */
const agentsNav = (page: Page) => page.getByRole('navigation', { name: '我的 Agent', exact: true })
const agentRow = (page: Page, id: string) => agentsNav(page).locator(`[data-agent-id="${id}"]`)

async function checkAgentMenu(page: Page, name: string, neighbor: Locator) {
  const menu = agentsNav(page).getByRole('button', { name: `更多操作：${name}`, exact: true })
  await reachable(menu)
  const item = (await neighbor.boundingBox())!
  const button = (await menu.boundingBox())!
  expect(item.x + item.width).toBeLessThanOrEqual(button.x)
  expect(Math.abs(item.y + item.height / 2 - (button.y + button.height / 2))).toBeLessThan(1)
}

const choice = (page: Page, name: RegExp) => page.getByRole('menuitemradio', { name }).or(page.getByRole('radio', { name })).first()

it('opens an Agent profile from the header with mouse, keyboard, and touch, including over Find on a tablet', async () => {
  await mkdir(OUT, { recursive: true })
  // Latch has no built-in 通用: this data directory is one an earlier version left one in.
  const host = await startTestHost({
    hostName: '工作 Mac',
    now: () => VISUAL_TIME,
    clock: () => VISUAL_TIME,
    seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }),
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const name = '跨团队资料整理和供应商每日动态观察助手'
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name, description: '整理产品动态', harnessId: 'standard', mode: 'chat' },
    })
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await desktop.clock.setFixedTime(VISUAL_TIME)
    await stillMotion(desktop)
    const page = await desktop.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '资料入口桌面')
    await place(page, '我的 Agent').click()
    await agentRow(page, agent.id).click()

    const trigger = (view: Page, person: string) => view.locator('.topbar').getByRole('button', { name: `${person} 的资料`, exact: true })
    const arrow = (view: Page, person: string) => trigger(view, person).locator('.agent-frame-profile-action')
    const profile = (view: Page, person: string) => view.getByRole('region', { name: `${person} 的资料`, exact: true })
    const arrowPoint = async (view: Page, person: string) => {
      const icon = arrow(view, person)
      await icon.waitFor({ state: 'visible' })
      return icon.evaluate(element => {
        const bounds = element.getBoundingClientRect()
        const x = bounds.x + bounds.width / 2
        const y = bounds.y + bounds.height / 2
        const button = element.closest('button')
        if (!button?.contains(document.elementFromPoint(x, y))) throw new Error('The profile arrow is outside the header hit target')
        return { x, y }
      })
    }
    const hint = page.getByRole('tooltip', { name: '查看记忆、技能记录、资料库和设置', exact: true })
    await reachable(trigger(page, name))
    const firstArrow = await arrowPoint(page, name)
    await page.mouse.move(firstArrow.x, firstArrow.y)
    await hint.waitFor()
    await page.screenshot({ path: `${OUT}/profile-trigger-hover-1440.png`, animations: 'disabled' })
    await page.mouse.click(firstArrow.x, firstArrow.y)
    await expect.poll(() => trigger(page, name).getAttribute('aria-expanded')).toBe('true')
    await profile(page, name).getByRole('button', { name: '设置', exact: true }).waitFor()
    await page.mouse.move(0, 0)
    await profile(page, name).getByRole('button', { name: '关闭资料', exact: true }).press('Escape')
    await profile(page, name).waitFor({ state: 'hidden' })
    await expect.poll(() => trigger(page, name).evaluate(element => element === document.activeElement)).toBe(true)
    await hint.waitFor()
    await trigger(page, name).press('Enter')
    await profile(page, name).getByRole('button', { name: '关闭资料', exact: true }).click()

    const send = async (person: string) => {
      const input = page.getByRole('textbox', { name: `给${person}发消息`, exact: true })
      await input.fill('记录今天的验收结果')
      await input.press('Meta+Enter')
      await page.locator('.transcript-shell').getByText('记录今天的验收结果', { exact: true }).first().waitFor()
    }
    await send(name)
    // A long name must give way to the menu without moving it down into the shortcut row.
    const handle = page.getByRole('separator', { name: '调整侧栏宽度', exact: true })
    {
      const box = (await handle.boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2 - 44, box.y + box.height / 2, { steps: 4 })
      await page.mouse.up()
    }
    await expect.poll(() => handle.getAttribute('aria-valuenow')).toBe('220')
    await settleShell(page)
    const label = agentRow(page, agent.id).locator('.space-agent-name')
    await checkAgentMenu(page, name, label)
    expect(await label.evaluate(item => item.clientWidth > 0 && item.scrollWidth > item.clientWidth)).toBe(true)
    await handle.dblclick()
    await agentRow(page, 'general').click()
    await send('通用')

    const find = page.getByRole('search', { name: '会话内查找', exact: true })
    for (const width of [1440, 768]) {
      await page.setViewportSize({ width, height: 900 })
      await page.locator(`.app-shell[data-viewport="${width === 768 ? 'tablet' : 'desktop'}"]`).waitFor()
      await settleShell(page)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await reachable(trigger(page, '通用'))
        await arrowPoint(page, '通用')
        await noHorizontalOverflow(page)
        await page.mouse.move(0, 0)
        await page.screenshot({ path: `${OUT}/general-trigger-${width}-${colorScheme}.png`, animations: 'disabled' })
      }
    }
    await page.keyboard.press('Meta+f')
    await find.getByRole('searchbox', { name: '查找消息内容', exact: true }).fill('今天')
    await trigger(page, '通用').getByText('通用', { exact: true }).click()
    await profile(page, '通用').getByRole('button', { name: '设置', exact: true }).waitFor()
    await find.waitFor({ state: 'hidden' })
    await desktop.close()

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', hasTouch: true })
    await phone.clock.setFixedTime(VISUAL_TIME)
    await stillMotion(phone)
    const narrow = await phone.newPage()
    narrow.setDefaultTimeout(15_000)
    await fullScopeBrowser(narrow, host, owner, '资料入口手机')
    await narrow.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    await narrow.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).click()
    for (const [width, height] of [
      [390, 844],
      [320, 740],
    ] as const) {
      await narrow.setViewportSize({ width, height })
      await settleShell(narrow)
      for (const colorScheme of ['light', 'dark'] as const) {
        await narrow.emulateMedia({ colorScheme })
        await reachable(trigger(narrow, name))
        await arrowPoint(narrow, name)
        await noHorizontalOverflow(narrow)
        await narrow.mouse.move(0, 0)
        await narrow.getByRole('tooltip', { name: '查看记忆、技能记录、资料库和设置', exact: true }).waitFor({ state: 'hidden' })
        await narrow.screenshot({ path: `${OUT}/profile-trigger-long-name-${width}-${colorScheme}.png`, animations: 'disabled' })
      }
    }
    const more = narrow.locator('.topbar').getByRole('button', { name: '会话操作', exact: true })
    await more.tap()
    await narrow.getByRole('menu', { name: '会话操作', exact: true }).waitFor()
    await narrow.keyboard.press('Escape')
    const phoneArrow = await arrowPoint(narrow, name)
    await narrow.touchscreen.tap(phoneArrow.x, phoneArrow.y)
    const sheet = narrow.getByRole('dialog', { name, exact: true })
    await sheet.getByRole('region', { name: `${name} 的资料`, exact: true }).waitFor()
    await phone.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('creates an Agent, continues its one chat, keeps its profile, talks with 通用, and says when a start is refused or unknown', async () => {
  await mkdir(OUT, { recursive: true })
  // Latch has no built-in 通用: this data directory is one an earlier version left one in.
  const host = await startTestHost({ plugins: [fixture], seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }) })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: {
        id: 'fake-agent',
        name: 'Fake Agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_LOG: join(host.root, 'acp.log') },
      },
    })
    const folder = join(host.root, 'notes')
    await mkdir(folder)
    expect((await owner.addFolders({ paths: [folder], name: 'notes' })).status).toBeLessThan(300)
    const project = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'notes')!

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '我的 Agent 1440')

    // 我的 Agent is the other place beside Code; its list holds the 通用 kept here and nothing of the person's own yet.
    await place(page, '我的 Agent').click()
    await page.getByRole('list', { name: '我的 Agent', exact: true }).locator('[data-agent-id="general"]').waitFor()
    await page.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).click()
    const overview = page.locator('.agents-home')
    await overview.getByRole('button', { name: '开始对话' }).waitFor()
    expect(await overview.getByRole('textbox').count()).toBe(0)
    expect(await page.getByRole('button', { name: '新建 Agent', exact: true }).filter({ visible: true }).count()).toBe(1)
    await page.screenshot({ path: `${OUT}/list-empty-1440.png` })
    await overview.getByRole('button', { name: '开始对话' }).click()
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('给通用发消息')
    expect((await owner.json<AppSnapshot>('snapshot')).tasks.some(item => item.generalChat)).toBe(false)
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()

    // The first use shows what the Agent it addresses is for through at most three starters; one fills its draft and opens the chat, and
    // nothing is sent until the person sends it.
    const starters = overview.getByRole('group', { name: '可以这样开始', exact: true }).getByRole('button')
    expect(await starters.count()).toBeGreaterThan(0)
    expect(await starters.count()).toBeLessThanOrEqual(3)
    expect(await overview.locator('.agents-first-task p').count()).toBe(0)
    expect(await overview.locator('[data-starter="remember"]').count()).toBe(0)
    await overview.locator('[data-starter="steps"]').click()
    const firstInput = page.getByRole('textbox', { name: '给通用发消息', exact: true })
    await expect.poll(() => promptValue(firstInput)).toBe('帮我把这件事拆成三个可以开始的步骤：')
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('给通用发消息')
    expect((await owner.json<AppSnapshot>('snapshot')).tasks.some(item => item.generalChat)).toBe(false)
    await firstInput.fill('')
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()

    // Create one on the fake ACP Harness, working in the project, from the sidebar's own 新建 Agent: first who, then
    // its name and duty, with the project on step 2.
    await page.getByRole('button', { name: '新建 Agent', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('heading', { name: '运行方式', exact: true }).waitFor()
    await page.getByRole('list', { name: '候选' }).getByRole('button', { name: 'Fake Agent', exact: true }).click()
    const form = page.getByRole('form', { name: '新建 Agent' })
    await form.getByLabel('名字').fill('资料助手')
    await form.getByLabel('它是谁、做什么').fill('查资料，写成一页摘要')
    await form.getByLabel('指令').fill('只用中文回答。')
    await form.getByRole('button', { name: '下一步', exact: true }).click()
    await form.getByRole('button', { name: /^项目：/u }).click()
    await choice(page, /notes/u).click()
    await form.getByRole('button', { name: '创建', exact: true }).click()
    // Created, it opens as a conversation with no topic yet: its frame on top, the input ready at the bottom.
    const input = page.getByRole('textbox', { name: '给资料助手发消息', exact: true })
    await input.waitFor()
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('给资料助手发消息')
    const who = page.getByRole('button', { name: '资料助手 的资料', exact: true })
    await who.waitFor()
    const stage = await page.locator('.agent-chat-main').boundingBox()
    const header = await page.locator('.agent-chat-main > .topbar-frame').boundingBox()
    const field = await input.boundingBox()
    expect(header!.height).toBeLessThan(160)
    expect(header!.y).toBeLessThan(90)
    expect(stage!.y + stage!.height - (field!.y + field!.height)).toBeLessThan(144)
    const examples = page.getByRole('group', { name: '可以这样开始' })
    expect(await examples.getByRole('button').allTextContents()).toEqual(['查资料，写成一页摘要', '联网调研一个问题', '对比几份材料'])
    await page.screenshot({ path: `${OUT}/chat-empty-1440.png` })
    const extra = page.getByRole('button', { name: '更多建议', exact: true })
    await extra.click()
    await page.locator('.agent-opening-more-body [data-opening="dispatch-code"]').waitFor()
    await extra.click()
    const { agents } = await owner.json<CustomAgentList>('custom-agents')
    expect(agents).toHaveLength(1)
    const agent = agents[0]!
    expect(agent).toMatchObject({
      name: '资料助手',
      harnessId: 'fake-agent',
      defaultProjectId: project.id,
      // The kept 通用 already wears the first colour & starter icon, so a new Agent takes the next ones.
      avatar: { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'slate', icon: 'shiba', tone: 'spark' },
    })

    // The avatar opens the profile; its big avatar opens the dot-matrix picker (with no classic face tab), and a choice is the Host's at once.
    await who.click()
    const profile = page.getByRole('region', { name: '资料助手 的资料', exact: true })
    await profile.getByText('查资料，写成一页摘要').waitFor()
    await profile.getByRole('button', { name: '资料助手 的头像', exact: true }).click()
    expect(await page.getByRole('tab', { name: '经典小脸' }).count()).toBe(0)
    expect(await pickAvatar(page, owner, agent.id, '点阵', '小狐狸')).toEqual({
      kind: 'matrix',
      bracket: 'round',
      eyes: 'dot',
      hue: 'slate',
      icon: 'fox',
      tone: 'spark',
    })
    expect(await pickAvatar(page, owner, agent.id, '颜色', '藤')).toEqual({
      kind: 'matrix',
      bracket: 'round',
      eyes: 'dot',
      hue: 'wisteria',
      icon: 'fox',
      tone: 'spark',
    })
    // The keyboard: arrows move focus across the dot-matrix grid (twice in a row), Space picks it, Tab moves out to the next controls.
    const focusedLabel = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))
    await page.getByRole('radiogroup', { name: '点阵' }).getByRole('radio', { name: '小奶猫', exact: true }).focus()
    await page.keyboard.press('ArrowRight')
    await expect.poll(focusedLabel).toBe('小柴犬')
    await page.keyboard.press('ArrowRight')
    await expect.poll(focusedLabel).toBe('团子熊')
    await page.screenshot({ path: `${OUT}/avatar-picker-1440.png` })
    const iconSaved = page.waitForResponse(
      response => response.request().method() === 'PATCH' && response.url().includes(`/custom-agents/${agent.id}`) && response.ok(),
    )
    await page.keyboard.press('Space')
    const bear = page.getByRole('radiogroup', { name: '点阵' }).getByRole('radio', { name: '团子熊', exact: true })
    await expect.poll(() => bear.getAttribute('aria-checked')).toBe('true')
    await iconSaved
    const updatedAvatar = (await owner.json<CustomAgentList>('custom-agents')).agents[0]!.avatar
    expect(updatedAvatar.kind === 'matrix' ? updatedAvatar.icon : null).toBe('bear')
    await page.keyboard.press('Escape')
    await expect.poll(() => profile.locator('.agent-head-avatar .agent-avatar').getAttribute('data-hue')).toBe('wisteria')
    await expect.poll(() => profile.locator('.agent-head-avatar .agent-avatar').getAttribute('data-matrix')).toBe('bear')
    await page.screenshot({ path: `${OUT}/chat-profile-1440.png` })
    // Escape closes the profile and gives focus back to the face that opened it.
    await page.keyboard.press('Escape')
    await profile.waitFor({ state: 'detached' })
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('资料助手 的资料')
    await who.click()
    await profile.waitFor()

    // The first message starts its first topic: a real session of the Agent, on its Harness and in its project.
    const delegated = async () => (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.agent?.customAgentId === agent.id)
    await input.fill('比较三家汇率接口')
    await input.press('Meta+Enter')
    await expect.poll(async () => (await delegated()).length, { timeout: 15_000 }).toBe(1)
    const [first] = await delegated()
    expect(first).toMatchObject({ harnessId: 'fake-agent', cwd: project.path })
    // The topic opens in place: the same frame, the session's own composer saying whom it talks to.
    await page.locator('.topbar .agent-frame').waitFor()
    await page.locator('.transcript-shell').getByText('比较三家汇率接口', { exact: true }).waitFor()
    await expect.poll(() => page.locator(`[data-agent-id="${agent.id}"][aria-current="page"]`).filter({ visible: true }).count()).toBe(1)
    expect(await place(page, '我的 Agent').getAttribute('aria-checked')).toBe('true')
    await page.screenshot({ path: `${OUT}/topic-1440.png` })

    // After a reload, the Agent's row opens the same topic.
    await page.reload()
    await connected(page)
    await agentsNav(page).locator(`[data-agent-id="${agent.id}"]`).first().click()
    await expect.poll(() => page.locator(`[data-agent-id="${agent.id}"][aria-current="page"]`).filter({ visible: true }).count()).toBe(1)
    await page.locator('.topbar .agent-frame').waitFor()

    const detail = async () => owner.json<TaskDetail>(`tasks/${first!.id}`)
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    const replyInput = page.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true })
    await replyInput.fill('再查一下手续费')
    await replyInput.press('Meta+Enter')
    await expect
      .poll(async () => (await detail()).messages.filter(message => message.role === 'user').map(message => message.text))
      .toEqual(['比较三家汇率接口', '再查一下手续费'])
    expect(await delegated()).toHaveLength(1)
    expect(await page.locator('.topbar').getByRole('button', { name: '对话', exact: true }).count()).toBe(0)
    expect(await agentsNav(page).locator('.agent-tree').count()).toBe(0)

    // The row ends with a state icon, never a word, and chrome outside live message previews names no Harness or model.
    const navChromeText = await agentsNav(page).evaluate(node => {
      const clone = node.cloneNode(true) as HTMLElement
      for (const el of clone.querySelectorAll('.unified-im-preview')) el.remove()
      return clone.textContent ?? ''
    })
    expect(navChromeText).not.toMatch(/Fake Agent|Harness|模型|内置/u)
    await place(page, 'Code').click()
    await page.getByRole('navigation', { name: '会话列表' }).waitFor()
    expect(await page.getByRole('navigation', { name: '会话列表' }).locator(`[data-task-id="${first!.id}"]`).count()).toBe(0)
    await place(page, '我的 Agent').click()
    await page.locator('.topbar .agent-frame').waitFor()

    // Native tasks can be saved closed; enabled by default under the L3 ceiling, and disabled once tightened to L1.
    const automation = await owner.json<{ id: string }>('automations', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '每周汇率',
        customAgentId: agent.id,
        prompt: '汇总本周汇率',
        schedule: { kind: 'weekly', day: 1, time: '09:00' },
        notify: false,
        enabled: false,
      },
    })
    await page.locator('.topbar').getByRole('button', { name: '资料助手 的资料', exact: true }).click()
    const panel = page.getByRole('region', { name: '资料助手 的资料', exact: true })
    const toggle = panel.getByRole('switch', { name: '每周汇率 开启' })
    await expect.poll(() => toggle.getAttribute('aria-checked')).toBe('false')
    expect(await toggle.isDisabled()).toBe(false)
    await owner.json('policy', { method: 'PATCH', body: { unattended: { maxLevel: 'L1' } } })
    await expect.poll(() => toggle.isDisabled()).toBe(true)
    expect((await owner.json<AppSnapshot>('snapshot')).automations?.find(item => item.id === automation.id)?.enabled).toBe(false)
    await panel.getByRole('tab', { name: '记忆', exact: true }).click()
    await panel.getByText('还没有记忆').waitFor()
    await panel.getByRole('button', { name: '添加', exact: true }).click()
    await panel.getByLabel('新记忆').fill('摘要不超过一页。')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    const memories = panel.getByRole('list', { name: '记忆' })
    await memories.getByText('摘要不超过一页。').waitFor()
    await memories.getByRole('button', { name: '修改', exact: true }).click()
    await panel.getByLabel('修改记忆').fill('摘要不超过一页，结论放最前。')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await memories.getByText('摘要不超过一页，结论放最前。').waitFor()
    await memories.getByText('已保存').waitFor()
    const saved = await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)
    expect(saved.memories.map(memory => memory.content)).toEqual(['摘要不超过一页，结论放最前。'])
    await page.screenshot({ path: `${OUT}/profile-memory-1440.png` })
    // 设置 opens the edit form in the profile.
    await panel.getByRole('button', { name: '设置', exact: true }).click()
    const instructions = panel.getByLabel('指令')
    await instructions.fill('只用中文回答，结论放最前。')
    // A new face chosen elsewhere keeps the unsaved edit: the avatar is not part of the form.
    const current = (await owner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === agent.id)!
    await owner.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: current.revision, avatar: { ...current.avatar, hue: 'plum' } },
    })
    await expect
      .poll(async () => (await owner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === agent.id)!.avatar.hue)
      .toBe('plum')
    await expect.poll(() => page.locator('.topbar .agent-frame-who .agent-avatar').getAttribute('data-hue')).toBe('plum')
    expect(await instructions.inputValue()).toBe('只用中文回答，结论放最前。')
    expect(await page.getByText('已在别处修改').count()).toBe(0)
    expect((await owner.json<CustomAgentDetail>(`custom-agents/${agent.id}`)).agent.instructions).toBe('只用中文回答。')
    // Close stays reachable under the window controls in the sheet, the separate column and the shared title row.
    const closeProfile = panel.getByRole('button', { name: '关闭资料', exact: true })
    const closeOnTop = () =>
      closeProfile.evaluate(button => {
        const box = button.getBoundingClientRect()
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)?.closest('button') === button
      })
    for (const width of [1024, 1100, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      await expect.poll(closeOnTop, { message: `${width}` }).toBe(true)
      await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
      await expect.poll(closeOnTop, { message: `${width}, sidebar shut` }).toBe(true)
      await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
    }
    await closeProfile.click()
    await panel.waitFor({ state: 'detached' })

    const cannotArchive = await owner.request('tasks/' + first!.id, { method: 'PATCH', body: { archived: true } })
    expect(cannotArchive.status).toBe(409)
    expect(await cannotArchive.json()).toMatchObject({ error: 'agent-chat-retained' })

    // The fake ACP asks for approval so the snapshot and event stream agree through reload.
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    await replyInput.fill('permission')
    await replyInput.press('Meta+Enter')
    await expect.poll(async () => (await detail()).approvals.length, { timeout: 15_000 }).toBe(1)
    const pendingApproval = (await detail()).approvals[0]!.id
    // The keys: ⇧⌘1 to Code, ⇧⌘2 back.
    await page.keyboard.press('Meta+Shift+Digit1')
    await expect.poll(() => place(page, 'Code').getAttribute('aria-checked')).toBe('true')
    await page.reload()
    await connected(page)
    await expect.poll(() => place(page, '我的 Agent').locator('.space-dot').count()).toBe(1)
    expect(await place(page, 'Code').locator('.space-dot').count()).toBe(0)
    await page.screenshot({ path: `${OUT}/waiting-dot-1440.png` })
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
    // The rail stays when its list is shut: it keeps the way to both places, and the dot, in sight.
    const listState = () => page.locator('.app-shell').getAttribute('data-sidebar')
    await expect.poll(listState).toBe('collapsed')
    await settleShell(page)
    await reachable(place(page, 'Code'))
    await reachable(place(page, '我的 Agent'))
    expect(await place(page, '我的 Agent').locator('.space-dot').filter({ visible: true }).count()).toBe(1)
    expect(await place(page, 'Code').locator('.space-dot').count()).toBe(0)
    await page.screenshot({ path: `${OUT}/shut-1440.png` })
    // Choosing a place there opens its list, and the dot goes from the place shown.
    await place(page, '我的 Agent').click()
    await expect.poll(listState).not.toBe('collapsed')
    await expect.poll(() => place(page, '我的 Agent').getAttribute('aria-checked')).toBe('true')
    await agentRow(page, agent.id).waitFor()
    expect(await place(page, '我的 Agent').locator('.space-dot').count()).toBe(0)
    // The classic layout has no rail: with its sidebar shut, the title row keeps the two places and the same dot.
    const classicLayout = async (on: boolean) => {
      await page.evaluate(classicNavigation => {
        const saved = JSON.parse(localStorage.getItem('latch.preferences') ?? '{}') as Record<string, unknown>
        localStorage.setItem('latch.preferences', JSON.stringify({ ...saved, classicNavigation }))
      }, on)
      await page.reload()
      await connected(page)
      await expect.poll(() => page.locator('.work-rail').count()).toBe(on ? 0 : 1)
    }
    await page.keyboard.press('Meta+Shift+Digit1')
    await expect.poll(() => place(page, 'Code').getAttribute('aria-checked')).toBe('true')
    await classicLayout(true)
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
    const shut = page.locator('.titlebar').getByRole('group', { name: 'Code 与我的 Agent' })
    const shutAgents = shut.getByRole('button', { name: '我的 Agent', exact: true })
    await expect.poll(() => shutAgents.locator('.space-dot').count()).toBe(1)
    await shutAgents.click()
    await expect.poll(() => shutAgents.getAttribute('aria-pressed')).toBe('true')
    await settleShell(page)
    await page.screenshot({ path: `${OUT}/shut-classic-1440.png` })
    await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
    await classicLayout(false)
    await page.keyboard.press('Meta+Shift+Digit1')
    await expect.poll(() => place(page, 'Code').getAttribute('aria-checked')).toBe('true')
    await page.keyboard.press('Meta+Shift+Digit2')
    await expect.poll(() => place(page, '我的 Agent').getAttribute('aria-checked')).toBe('true')
    // Focus lands on the place's primary, never on the page.
    await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-space-primary'))).toBe(true)
    await page.keyboard.press('Escape')

    await agentRow(page, agent.id).click()
    const approval = page.locator(`[data-approval-id="${pendingApproval}"]`).filter({ visible: true })
    await approval.getByRole('button', { name: '拒绝', exact: true }).click()
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')

    // 通用: its row opens a conversation without a project, which belongs to 我的 Agent and not to Code.
    await agentsNav(page).locator('[data-agent-id="general"]').click()
    const generalInput = page.getByRole('textbox', { name: '给通用发消息', exact: true })
    await generalInput.fill('今天先做什么？')
    await generalInput.press('Meta+Enter')
    const generalChats = async () => (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.generalChat)
    await expect.poll(async () => (await generalChats()).length, { timeout: 15_000 }).toBe(1)
    const [talk] = await generalChats()
    expect(talk).not.toHaveProperty('agent')
    await expect.poll(() => page.locator('[data-agent-id="general"][aria-current="page"]').filter({ visible: true }).count()).toBe(1)
    await page.locator('.topbar').getByRole('button', { name: '通用 的资料', exact: true }).waitFor()
    const generalMessage = page.locator('.transcript-shell').getByText('今天先做什么？', { exact: true })
    await generalMessage.waitFor()
    await page.screenshot({ path: `${OUT}/general-1440.png` })
    // 定时任务 is offered beside either list. It opens every Agent's schedules grouped by Agent and leaves General's chat as
    // it was.
    await place(page, 'Code').click()
    await sidebarPlace(page, '定时任务').waitFor()
    await place(page, '我的 Agent').click()
    await sidebarPlace(page, '定时任务').click()
    const schedulePage = page.locator('.agent-all-schedules')
    await schedulePage.getByRole('region', { name: '通用', exact: true }).getByText('没有定时任务', { exact: true }).waitFor()
    await expect.poll(async () => (await schedulePage.boundingBox())?.width ?? 0).toBeGreaterThan(0)
    expect((await owner.json<AppSnapshot>('snapshot')).agentChats?.general).toMatchObject({ state: 'ready', sessionId: talk!.id })
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/general-from-code-schedule-1440.png` })
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()

    const fresh = async (name: string) =>
      owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name, description: '', harnessId: 'fake-agent', mode: 'agent' },
      })
    const retryAgent = await fresh('核对助手')
    await expect.poll(() => agentRow(page, retryAgent.id).count()).toBe(1)
    // 新会话 opens the direct session's input from this place too, ready to type. From 总览, the sidebar opens another
    // Agent's chat.
    await page.keyboard.press('Alt+KeyN')
    await homeInput(page).waitFor()
    await expect.poll(() => homeInput(page).evaluate(input => input.contains(document.activeElement))).toBe(true)
    expect(await page.locator('.agents-page').filter({ visible: true }).count()).toBe(0)
    expect(await page.locator('.agent-frame').filter({ visible: true }).count()).toBe(0)
    await expect.poll(() => place(page, 'Code').getAttribute('aria-checked')).toBe('true')
    await openAgentHome(page)
    await expect.poll(() => page.locator('.agents-page').getAttribute('data-view')).toBe('home')
    await agentRow(page, retryAgent.id).click()
    const retryInput = page.getByRole('textbox', { name: '给核对助手发消息', exact: true })
    await retryInput.fill('写了一半')
    await page.screenshot({ path: `${OUT}/home-1440.png` })

    // A refusal says so and keeps what was written.
    await page.route(
      '**/link/api/tasks',
      route => route.fulfill({ status: 409, json: { error: 'agent-unavailable', message: '这个 Harness 暂时不可用' } }),
      {
        times: 1,
      },
    )
    await retryInput.fill('第一条核对消息')
    await retryInput.press('Meta+Enter')
    await page.getByText(/没有开始/u).waitFor()
    expect(await promptValue(retryInput)).toBe('第一条核对消息')
    await page.screenshot({ path: `${OUT}/refused-1440.png` })

    // An unknown result keeps the request; retrying sends the same requestId and starts exactly one session.
    const sent: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/api/tasks')) sent.push(request.postDataJSON().requestId)
    })
    await page.route('**/link/api/tasks', route => route.abort('timedout'), { times: 1 })
    await retryInput.press('Meta+Enter')
    await page.getByText('未确认送达').waitFor()
    await page.screenshot({ path: `${OUT}/unknown-1440.png` })
    const chat = async () => (await owner.json<AppSnapshot>('snapshot')).agentChats?.[retryAgent.id]
    expect(await chat()).toEqual({ state: 'empty' })
    await page.getByRole('button', { name: '重试这次提交', exact: true }).click()
    await expect.poll(async () => (await chat())?.state).toBe('ready')
    expect(sent).toHaveLength(2)
    expect(new Set(sent).size).toBe(1)
    await page.locator('.topbar').getByRole('button', { name: '核对助手 的资料', exact: true }).waitFor()

    const another = await fresh('暂存助手')
    await agentRow(page, another.id).click()
    const laterInput = page.getByRole('textbox', { name: '给暂存助手发消息', exact: true })
    await page.route('**/link/api/tasks', route => route.abort('timedout'), { times: 1 })
    await laterInput.fill('保留这份草稿')
    await laterInput.press('Meta+Enter')
    const card = page.locator('.pending-submission')
    await card.getByText('未确认送达').waitFor()
    expect((await card.locator('.pending-submission-reason').textContent())?.trim()).not.toBe('')
    await card.getByRole('button', { name: '放弃这次提交', exact: true }).click()
    await card.waitFor({ state: 'detached' })
    await expect.poll(() => promptValue(laterInput)).toBe('保留这份草稿')
    expect((await owner.json<AppSnapshot>('snapshot')).agentChats?.[another.id]).toEqual({ state: 'empty' })

    await context.close()

    // A phone: 我的 Agent is a tab; an Agent opens its current topic, and its face opens the profile as a sheet.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', reducedMotion: 'reduce' })
    await stillMotion(phone)
    const narrow = await phone.newPage()
    narrow.setDefaultTimeout(15_000)
    await fullScopeBrowser(narrow, host, owner, '我的 Agent 390')
    const tabs = narrow.getByRole('navigation', { name: '主导航' })
    await tabs.getByRole('button', { name: '项目', exact: true }).waitFor()
    await tabs.getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    await narrow.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).waitFor()
    await settled(narrow)
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/list-390-dark.png` })
    await narrow.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).click()
    const phoneWho = narrow.locator('.topbar').getByRole('button', { name: '资料助手 的资料', exact: true })
    await phoneWho.waitFor()
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/topic-390-dark.png`, animations: 'disabled' })
    await phoneWho.click()
    const sheet = narrow.getByRole('dialog', { name: '资料助手' })
    await sheet.getByRole('region', { name: '资料助手 的资料' }).waitFor()
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/profile-390-dark.png` })
    // On a phone the picker is a sheet too; the choice is the Host's and survives a reload.
    await sheet.getByRole('button', { name: '资料助手 的头像', exact: true }).click()
    const picked = await pickAvatar(narrow, owner, agent.id, '点阵', '小虎鲸')
    expect(picked.kind === 'matrix' ? picked.icon : null).toBe('orca')
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/avatar-picker-390-dark.png` })
    const pickerDone = narrow.getByRole('dialog', { name: '头像', exact: true }).getByRole('button', { name: '关闭', exact: true })
    await pickerDone.click()
    await pickerDone.waitFor({ state: 'hidden' })
    await sheet.getByRole('banner').getByRole('button', { name: '关闭', exact: true }).click()
    await sheet.waitFor({ state: 'hidden' })
    await narrow.reload()
    await connected(narrow)
    await phoneWho.click()
    await expect.poll(() => sheet.locator('.agent-head-avatar .agent-avatar').getAttribute('data-matrix')).toBe('orca')
    await sheet.getByRole('banner').getByRole('button', { name: '关闭', exact: true }).click()
    await sheet.waitFor({ state: 'hidden' })
    await narrow.getByRole('button', { name: '返回', exact: true }).first().click()
    // Back from the pushed topic to the root page, the roster, where its row opens it again.
    await narrow.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`).waitFor()
    await expect.poll(() => narrow.locator('.app-shell').getAttribute('data-entry')).toBe('agents')
    await phone.close()

    // A device without the full data scope is told it cannot see Agents, not shown an empty list.
    const scoped = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const limited = await scoped.newPage()
    await enrollBrowser(limited, host, { name: `工作范围 ${randomUUID().slice(0, 4)}` })
    await openAgentHome(limited)
    await limited.locator('.agents-home').getByText('这台设备看不到 Agent').waitFor()
    await agentsNav(limited).getByText('这台设备看不到 Agent').waitFor()
    expect(await limited.getByText('还没有自己的 Agent').count()).toBe(0)
    await scoped.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('delegates from an Agent with no default project into its fixed home', async () => {
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'fake-agent', name: 'Fake Agent', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const agent = await owner.json<{ id: string }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '随手助手', harnessId: 'fake-agent', mode: 'agent', instructions: '', skills: [] },
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '无项目 Agent')
    await place(page, '我的 Agent').click()
    await agentsNav(page)
      .getByRole('button', { name: /^随手助手/u })
      .click()
    const sent: unknown[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/api/tasks')) sent.push(request.postDataJSON())
    })
    const input = page.getByRole('textbox', { name: '给随手助手发消息', exact: true })
    await input.fill('列一下待办')
    await input.press('Meta+Enter')
    const delegated = async () => (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.agent?.customAgentId === agent.id)
    await expect.poll(async () => (await delegated()).length, { timeout: 15_000 }).toBe(1)
    expect(sent).toEqual([expect.objectContaining({ customAgentId: agent.id, workspaceId: 'default' })])
    // The Host fills in where it works after the row first appears: wait for the whole of it.
    await expect
      .poll(async () => (await delegated())[0], { timeout: 15_000 })
      .toMatchObject({ harnessId: 'fake-agent', workspaceId: 'default', cwd: join(host.workspaceRoot, 'helpers', agent.id) })
    await page.locator('.topbar .agent-frame').waitFor()
    expect(await page.getByText(/没有开始/u).count()).toBe(0)
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps the Agent, the topic and what was typed through a layout change, and pushes a topic over the roster on a phone', async () => {
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'fake-agent', name: 'Fake Agent', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const agent = await owner.json<{ id: string }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '晨报', harnessId: 'fake-agent', mode: 'agent', instructions: '', skills: [] },
    })
    await mkdir(OUT, { recursive: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '名册与队列')
    expect(await page.locator('.sidebar-top').getByRole('button', { name: '团队编制', exact: true }).count()).toBe(0)
    await openAgentHome(page)
    // The space's own 总览 is where the place opens; the roster stands beside it. 团队编制 waits in 「更多」 until the
    // overview has a header with actions.
    await expect.poll(() => page.locator('.agents-page').getAttribute('data-view')).toBe('home')
    await openHomeMore(page.locator('.agents-home'))
    const presets = page.locator('.agents-home').getByRole('button', { name: '团队编制', exact: true })
    await reachable(presets)
    await presets.click()
    const settings = page.locator('.settings-page')
    await settings.locator('.team-presets-page').waitFor()
    await closeSettings(settings)
    await agentsNav(page)
      .getByRole('button', { name: /^晨报/u })
      .click()
    const input = page.getByRole('textbox', { name: '给晨报发消息', exact: true })
    await input.fill('整理一下今天的事')
    await input.press('Meta+Enter')
    const topics = async () => (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.agent?.customAgentId === agent.id)
    await expect.poll(async () => (await topics()).length, { timeout: 15_000 }).toBe(1)
    const [topic] = await topics()
    const current = page.locator(`[data-agent-id="${agent.id}"][aria-current="page"]`).filter({ visible: true })
    await expect.poll(() => current.count()).toBe(1)
    await page.locator('.topbar .agent-frame').waitFor()
    // 侧栏: the roster, the topic on its Agent's tree, and the switcher named by the topic.
    expect(await agentsNav(page).getAttribute('data-people')).toBe('roster')
    expect(await agentsNav(page).locator('.agent-tree').count()).toBe(0)
    // The open topic's own input (the new topic's is gone with its page).
    const draft = page.locator('main.workspace .composer-input [role="textbox"]:visible').first()
    await draft.fill('写到一半的话')
    await page.screenshot({ path: `${OUT}/layout-roster-1440.png` })

    // Chat and home share one persistent sidebar on desktop. Switching must not move the roster under the pointer.
    const rosterTop = async () => {
      await settleShell(page)
      return (await agentRow(page, agent.id).boundingBox())!.y
    }
    const chatTop = await rosterTop()

    // Clicking an Agent row in the sidebar must NEVER expand jarring sub-links underneath it; instead, the Agent's own
    // top bar offers a single calm segmented switcher (`对话 | 主页 | 任务`), keeping the roster rock-steady.
    expect(await agentsNav(page).locator('.agent-work-links').count()).toBe(0)
    const switcher = () => page.getByRole('radiogroup', { name: '视图切换' }).filter({ visible: true }).first()
    expect(await switcher().getByRole('radio').count()).toBe(3)
    for (const name of ['主页', '任务']) {
      const tab = switcher().getByRole('radio', { name, exact: true })
      await reachable(tab)
      await tab.click()
      await expect.poll(() => tab.getAttribute('aria-checked')).toBe('true')
      expect(Math.abs((await rosterTop()) - chatTop)).toBeLessThan(1)
      expect(await current.count()).toBe(1)
      expect(await agentsNav(page).locator('.agent-work-links').count()).toBe(0)
    }
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await settleShell(page)
      await agentsNav(page)
        .locator('.space-group')
        .screenshot({ path: `${OUT}/agent-selection-${colorScheme}.png`, animations: 'disabled' })
      await page.screenshot({ path: `${OUT}/agent-header-views-${colorScheme}.png`, animations: 'disabled' })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await agentRow(page, agent.id).click()
    await expect.poll(() => current.count()).toBe(1)
    expect(await promptValue(draft)).toBe('写到一半的话')
    expect(Math.abs((await rosterTop()) - chatTop)).toBeLessThan(1)

    // 我的 Agent's own 总览 from the sidebar; the helper's row there, with what it last worked on, leads back to the same
    // topic and the same words.
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    await expect.poll(() => page.locator('.agents-page').getAttribute('data-view')).toBe('home')
    await agentRow(page, agent.id).click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-entry')).toBe('sessions')
    await expect.poll(() => current.count()).toBe(1)
    expect(await promptValue(draft)).toBe('写到一半的话')
    // The overview never passes a draft between recipients, even when live activity reorders the list.
    const other = await owner.json<{ id: string }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '校对', harnessId: 'fake-agent', mode: 'agent', instructions: '', skills: [] },
    })
    await agentRow(page, other.id).waitFor()
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    const overview = page.getByRole('group', { name: '任务草稿', exact: true }).filter({ visible: true }).first()
    await expect.poll(() => page.locator('.agents-home [data-agent-overview-draft]').count()).toBe(1)
    // The compose key reaches the draft in the shut fold.
    expect(await overview.count()).toBe(0)
    await page.keyboard.press('Alt+l')
    await overview.waitFor()
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().focus()
    const actions = page.getByRole('button', { name: '总览操作', exact: true })
    await actions.press('Enter')
    for (const name of ['新建聊天室', '团队编制']) {
      await page.getByRole('menuitem', { name, exact: true }).waitFor()
    }
    // 新建 Agent is in the sidebar beside this page, so the menu does not repeat it.
    expect(await page.getByRole('menuitem', { name: '新建 Agent', exact: true }).count()).toBe(0)
    await page.getByRole('button', { name: '新建 Agent', exact: true }).filter({ visible: true }).first().waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => actions.evaluate(node => document.activeElement === node)).toBe(true)
    await actions.click()
    await page.getByRole('menuitem', { name: '团队编制', exact: true }).click()
    await settings.locator('.team-presets-page').waitFor()
    await closeSettings(settings)
    const target = overview.locator('.ui-value-picker')
    const task = overview.getByRole('textbox', { name: '任务草稿', exact: true })
    await expect.poll(() => target.textContent()).toContain('晨报')
    expect(await task.getAttribute('aria-description')).toBe('写给晨报')
    // The original chat and overview use independent drafts. The roster never exposes unsent text.
    const lastChat = page.locator('[data-overview-agent][data-resume]')
    await lastChat.getByRole('button', { name: /晨报.*继续草稿/u }).waitFor()
    expect(await overview.getByRole('button', { name: '梳理上次对话', exact: true }).count()).toBe(0)
    expect(await lastChat.innerText()).not.toContain('写到一半的话')
    expect(await page.locator(`[data-overview-agent="${agent.id}"]`).count()).toBe(1)
    await task.fill('列出今天要确认的三件事')
    await task.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(2, 4))
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().focus()
    await page.keyboard.press('Alt+l')
    await expect
      .poll(() => task.evaluate((el: HTMLTextAreaElement) => [document.activeElement === el, el.selectionStart, el.selectionEnd]))
      .toEqual([true, 2, 4])
    await target.click()
    await page.getByRole('menuitemradio', { name: /校对/u }).click()
    expect(await task.inputValue()).toBe('')
    expect(await task.getAttribute('aria-description')).toBe('写给校对')
    await task.fill('只留给校对')
    await target.click()
    await page.getByRole('menuitemradio', { name: /晨报/u }).click()
    expect(await task.inputValue()).toBe('列出今天要确认的三件事')
    const resume = overview.getByRole('button', { name: '继续写给校对的草稿', exact: true })
    await resume.waitFor()
    expect(await overview.innerText()).not.toContain('只留给校对')
    await resume.click()
    await expect.poll(() => task.evaluate(el => el === document.activeElement)).toBe(true)
    expect(await task.inputValue()).toBe('只留给校对')
    await overview.getByRole('button', { name: '继续写给晨报的草稿', exact: true }).click()
    expect(await task.inputValue()).toBe('列出今天要确认的三件事')
    expect(await task.getAttribute('aria-description')).toBe('写给晨报')
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      for (const [width, height] of [
        [1440, 900],
        [820, 1024],
        [390, 844],
      ] as const) {
        await page.setViewportSize({ width, height })
        await settleShell(page)
        await task.waitFor()
        if (width === 390) {
          for (const control of [target, task, overview.getByRole('button', { name: '去对话确认', exact: true })]) {
            expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44)
          }
        }
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUT}/overview-draft-${width}-${colorScheme}.png`, animations: 'disabled' })
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ colorScheme: 'light' })
    // The larger target opens the existing chat, leaving this overview draft intact on return.
    await lastChat.getByRole('button', { name: /晨报.*继续草稿/u }).click()
    await expect.poll(() => promptValue(draft)).toBe('写到一半的话')
    await expect.poll(() => draft.evaluate(el => el === document.activeElement)).toBe(true)
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    await expect.poll(() => task.inputValue()).toBe('列出今天要确认的三件事')
    await overview.getByRole('button', { name: '去对话确认', exact: true }).click()
    await expect.poll(() => promptValue(draft)).toContain('列出今天要确认的三件事')
    expect(await promptValue(draft)).toContain('写到一半的话')
    expect(await promptValue(draft)).not.toContain('只留给校对')
    expect((await topics()).length).toBe(1)
    expect((await owner.json<AppSnapshot>('snapshot')).tasks.some(task => task.agent?.customAgentId === other.id)).toBe(false)
    // The other draft is available on return. A shortcut only opens the selected conversation, even after an IME commit.
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    await resume.click()
    expect(await task.inputValue()).toBe('只留给校对')
    expect(await overview.getByRole('button', { name: '继续写给晨报的草稿' }).count()).toBe(0)
    await task.dispatchEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true })
    await task.press('End')
    await task.press('Enter')
    await task.pressSequentially('A')
    expect(await task.inputValue()).toBe('只留给校对\nA')
    await task.press('Control+Enter')
    const otherDraft = page.getByRole('textbox', { name: '给校对发消息', exact: true })
    await expect.poll(() => promptValue(otherDraft)).toBe('只留给校对\nA')
    expect((await owner.json<AppSnapshot>('snapshot')).tasks.some(task => task.agent?.customAgentId === other.id)).toBe(false)
    await agentRow(page, agent.id).click()
    await expect.poll(() => promptValue(draft)).toContain('列出今天要确认的三件事')
    // With a long list a local query narrows the visible roster. Only a unique match opens with Enter.
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    for (const name of ['发布统筹', '测试搭档', '值班助手', '每日简报']) {
      await owner.json('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          harnessId: 'fake-agent',
          mode: 'agent',
          description: name === '测试搭档' ? 'Release QA 回归检查' : '整理事项',
          instructions: '',
          skills: [],
        },
      })
    }
    const finder = page.getByRole('searchbox', { name: '查找 Agent', exact: true })
    const rows = page.locator('[data-overview-agent]')
    const captureRoster = async (state: string) => {
      for (const [width, height] of [
        [820, 1024],
        [1440, 900],
      ] as const) {
        await page.setViewportSize({ width, height })
        await settleShell(page)
        await noHorizontalOverflow(page)
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await page.screenshot({ path: `${OUT}/${state}-${width}-${colorScheme}.png`, animations: 'disabled' })
        }
      }
    }
    const showAll = page.getByRole('button', { name: '全部 Agent · 6', exact: true })
    await showAll.waitFor()
    await expect.poll(() => rows.count()).toBe(5)
    await captureRoster('roster-search')
    await showAll.click()
    await expect.poll(() => rows.count()).toBe(6)
    await captureRoster('roster-expanded')
    await page.getByRole('button', { name: '收起名单', exact: true }).click()
    await expect.poll(() => rows.count()).toBe(5)
    await finder.fill('  ＲＥＬＥＡＳＥ qa  ')
    await expect.poll(() => rows.count()).toBe(1)
    expect(await rows.first().innerText()).toContain('测试搭档')
    await finder.press('ArrowDown')
    await expect
      .poll(() =>
        rows
          .first()
          .locator('.agent-overview-chat')
          .evaluate(el => el === document.activeElement),
      )
      .toBe(true)
    await page.keyboard.press('Escape')
    expect(await finder.evaluate(el => el === document.activeElement)).toBe(true)
    await finder.press('Escape')
    await expect.poll(() => rows.count()).toBe(5)
    await finder.fill('并无此人')
    await page.getByText('没有匹配的 Agent。换个关键词或清空搜索。', { exact: true }).waitFor()
    await finder.fill('整理事项')
    await finder.press('Enter')
    expect(await rows.count()).toBe(3)
    await captureRoster('roster-filtered')
    await finder.fill('校对')
    expect(await rows.first().innerText()).toContain('继续草稿')
    await finder.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    expect(await finder.isVisible()).toBe(true)
    await finder.press('Enter')
    await expect.poll(() => promptValue(otherDraft)).toBe('只留给校对\nA')
    // A newer conversation changes the default addressee, not the owner or focus of the existing draft.
    await otherDraft.press('Meta+Enter')
    await expect
      .poll(async () => (await owner.json<AppSnapshot>('snapshot')).tasks.find(item => item.agent?.customAgentId === other.id)?.status)
      .toBe('idle')
    await page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    await openHomeMore(page.locator('.agents-home'))
    await expect.poll(() => target.textContent()).toContain('校对')
    await expect.poll(() => rows.first().getAttribute('data-overview-agent')).toBe(agent.id)
    await rows
      .first()
      .getByRole('button', { name: /晨报.*继续草稿/u })
      .click()
    await expect.poll(() => promptValue(draft)).toContain('列出今天要确认的三件事')
    await expect.poll(() => draft.evaluate(el => el === document.activeElement)).toBe(true)
    // On tablet width in English, the header view switcher keeps its targets on one clean line with zero overflow.
    await switcher().getByRole('radio', { name: '任务', exact: true }).click()
    await page.setViewportSize({ width: 820, height: 1024 })
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['en-US'] })
      window.dispatchEvent(new Event('languagechange'))
    })
    const enSwitcher = page.getByRole('radiogroup', { name: 'Switch view' }).filter({ visible: true }).first()
    const home = enSwitcher.getByRole('radio', { name: 'Home', exact: true })
    const tasks = enSwitcher.getByRole('radio', { name: 'Tasks', exact: true })
    await reachable(home)
    await reachable(tasks)
    expect((await home.boundingBox())!.y).toBe((await tasks.boundingBox())!.y)
    expect(await enSwitcher.evaluate(item => item.scrollWidth <= item.clientWidth)).toBe(true)
    await context.close()

    // A phone: the roster is the root page; a topic is pushed over it and the way back returns to the roster.
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
    const narrow = await phone.newPage()
    narrow.setDefaultTimeout(15_000)
    await fullScopeBrowser(narrow, host, owner, '名册 390')
    await narrow.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    const row = narrow.getByRole('list', { name: '我的 Agent', exact: true }).getByRole('button', { name: /^晨报/u })
    await row.waitFor()
    expect(await narrow.locator('.agents-root .agent-work-links').count()).toBe(0)
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/roster-390.png` })
    await row.click()
    await narrow.locator('.topbar').getByRole('button', { name: '晨报 的资料', exact: true }).waitFor()
    await expect.poll(() => narrow.locator('.app-shell').getAttribute('data-entry')).toBe('sessions')
    const phoneDraft = narrow.locator('main.workspace .composer-input [role="textbox"]:visible').first()
    await phoneDraft.fill('手机未发草稿')
    await narrow.getByRole('button', { name: '返回', exact: true }).first().click()
    await expect.poll(() => narrow.locator('.app-shell').getAttribute('data-entry')).toBe('agents')
    await row.waitFor()
    await row.getByText('草稿 ·').waitFor()
    expect(await row.innerText()).not.toContain('手机未发草稿')
    for (const colorScheme of ['light', 'dark'] as const) {
      await narrow.emulateMedia({ colorScheme })
      await noHorizontalOverflow(narrow)
      await narrow.screenshot({ path: `${OUT}/roster-search-390-${colorScheme}.png`, animations: 'disabled' })
    }
    const mobileFinder = narrow.getByRole('searchbox', { name: '查找 Agent 或聊天室', exact: true })
    await mobileFinder.fill('  ＲＥＬＥＡＳＥ qa  ')
    const matches = narrow.locator('.agent-roster[data-page] [data-agent-id]')
    await expect.poll(() => matches.count()).toBe(1)
    expect(await matches.first().innerText()).toContain('测试搭档')
    await mobileFinder.fill('没有这一位')
    await narrow.getByText('没有匹配的 Agent 或聊天室。', { exact: true }).waitFor()
    await mobileFinder.press('Escape')
    await expect.poll(() => matches.count()).toBe(6)
    await mobileFinder.fill('整理事项')
    await mobileFinder.press('Enter')
    expect(await matches.count()).toBe(3)
    for (const colorScheme of ['light', 'dark'] as const) {
      await narrow.emulateMedia({ colorScheme })
      await noHorizontalOverflow(narrow)
      await narrow.screenshot({ path: `${OUT}/roster-filtered-390-${colorScheme}.png`, animations: 'disabled' })
    }
    await mobileFinder.fill('晨报')
    await mobileFinder.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    expect(await mobileFinder.isVisible()).toBe(true)
    await mobileFinder.press('Enter')
    await expect.poll(() => promptValue(phoneDraft)).toBe('手机未发草稿')
    await narrow.getByRole('button', { name: '返回', exact: true }).first().click()
    await row.waitFor()
    // 全部对话 is pushed the same way, and comes back to the roster.
    await openHomeMore(narrow.locator('.agents-home'))
    await narrow.getByRole('button', { name: '全部对话', exact: true }).click()
    await narrow.getByRole('region', { name: '全部对话', exact: true }).locator(`[data-task-id="${topic!.id}"]`).waitFor()
    await narrow.getByRole('region', { name: '全部对话', exact: true }).getByRole('button', { name: '返回', exact: true }).click()
    await row.waitFor()
    await phone.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('decides a topic’s approval from the space’s 总览, raises the toast only where no card shows, and hides a covered card', async () => {
  // A local model that asks to write a file whenever it is told to note something, and otherwise answers.
  const approving: HarnessPlugin = {
    id: 'agents-approving',
    name: 'Agents approving fixture',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider({
        id: 'agents-approving',
        name: 'Agents approving fixture',
        model: 'fixture',
        async *stream({ messages }) {
          const prompt = String(messages.findLast(message => message.role === 'user')?.content ?? '')
          if (prompt.includes('记下来') && messages.at(-1)?.role !== 'tool') {
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'write_file',
                arguments: { path: `notes/${randomUUID().slice(0, 6)}.md`, content: '# 记下\n' },
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text', text: '已收到。' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ demo: false, plugins: [approving], providerId: 'agents-approving' })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const model = { providerId: 'agents-approving', model: 'fixture' }
    const agent = await owner.json<{ id: string }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '小满', harnessId: 'standard', mode: 'agent', instructions: '', skills: [] },
    })
    const start = async (prompt: string, status: string, customAgentId?: string): Promise<string> => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt, mode: 'agent', model, ...(customAgentId ? { customAgentId } : {}) },
      })
      await expect
        .poll(async () => (await owner.json<AppSnapshot>('snapshot')).tasks.find(task => task.id === sessionId)?.status, {
          timeout: 15_000,
        })
        .toBe(status)
      return sessionId
    }
    const approvalOf = async (sessionId: string) =>
      (await owner.json<AppSnapshot>('snapshot')).approvals.find(approval => approval.sessionId === sessionId)!.id
    // A Code session that waits for an approval, opened so that its card is the conversation's.
    const code = await start('把这件事记下来', 'waiting-approval')
    const codeApproval = await approvalOf(code)
    await mkdir(OUT, { recursive: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '总览里的审批')
    await page.locator(`#session-navigation [data-task-id="${code}"]`).click()
    const covered = page.locator(`main.workspace [data-approval-id="${codeApproval}"]`)
    await covered.waitFor()

    // (c) From 我的 Agent the Code conversation is covered: its protected card is inert and cannot be seen through the page.
    // Its list's button alone puts the place on the stage over it.
    await place(page, '我的 Agent').click()
    const hidden = () =>
      covered.evaluate(card => {
        let lowest = 1
        for (let node: Element | null = card; node; node = node.parentElement)
          lowest = Math.min(lowest, Number(getComputedStyle(node).opacity))
        return { inert: card.closest('[inert]') !== null, opacity: lowest }
      })
    await expect.poll(hidden).toEqual({ inert: true, opacity: 0 })
    await page.locator('.sidebar-quick').getByRole('button', { name: '总览', exact: true }).click()
    await expect.poll(() => page.locator('.agents-page').getAttribute('data-view')).toBe('home')
    expect(await hidden()).toEqual({ inert: true, opacity: 0 })
    // The covered Code card is nowhere on the 总览 of 我的 Agent.
    expect(await page.locator('.agents-page').locator(`[data-approval-id="${codeApproval}"]`).count()).toBe(0)

    // (a), (b) A topic asks: its card is on the 总览 with the same approval, so no toast says it a second time there.
    const waiting = await start('把今天的事记下来', 'waiting-approval', agent.id)
    const approval = await approvalOf(waiting)
    const home = page.locator('.agents-home')
    const card = home.locator(`[data-approval-id="${approval}"]`)
    await card.waitFor()
    expect(await home.getByRole('region', { name: '需要你', exact: true }).innerText()).toContain('小满')
    await page.waitForTimeout(1_000)
    const toast = page.locator('.toast').filter({ hasText: '另一条对话需要你' })
    expect(await toast.count()).toBe(0)
    expect(await hidden()).toEqual({ inert: true, opacity: 0 })
    await page.screenshot({ path: `${OUT}/home-approval-1440.png` })
    // In Code no card shows it, so the toast does.
    // Its list's button goes back to the session Code was left on.
    await place(page, 'Code').click()
    await card.waitFor({ state: 'hidden' })
    await expect.poll(hidden).toEqual({ inert: false, opacity: 1 })
    await toast.waitFor()
    await place(page, '我的 Agent').click()
    const overview = () => page.getByRole('button', { name: '总览', exact: true }).filter({ visible: true }).first().click()
    await overview()
    await card.waitFor()

    // The Agent row keeps its canonical chat while the approval is pending.
    await agentRow(page, agent.id).click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-entry')).toBe('sessions')
    await page.locator(`main.workspace [data-approval-id="${approval}"]`).waitFor()
    expect(await page.locator(`main.workspace [data-approval-id="${codeApproval}"]`).count()).toBe(0)
    await checkAgentMenu(page, '小满', agentRow(page, agent.id).locator('.agent-mark[data-tone="waiting"]'))

    // (a) Deciding on the 总览 is the same request: the Host settles that approval and the card leaves.
    await overview()
    await card.waitFor()
    const allow = card.getByRole('button', { name: '允许', exact: true })
    await expect.poll(() => allow.isDisabled()).toBe(false)
    const decided = page.waitForRequest(
      request => request.method() === 'POST' && new URL(request.url()).pathname.includes(`/approvals/${approval}`),
    )
    await allow.click()
    await decided
    await expect
      .poll(async () => (await owner.json<AppSnapshot>('snapshot')).approvals.some(item => item.id === approval), { timeout: 15_000 })
      .toBe(false)
    await card.waitFor({ state: 'detached' })
    // The Code session's own approval was never touched from here.
    expect((await owner.json<AppSnapshot>('snapshot')).approvals.some(item => item.id === codeApproval)).toBe(true)

    const child = await owner.json<Handoff>('handoffs', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        sourceSessionId: waiting,
        target: { kind: 'new-session', mode: 'agent', model },
        requirements: '把任务结论记下来',
        decisions: [],
        materials: [],
        returnScope: 'summary',
      },
    })
    const childId = child.targetSessionId!
    await expect.poll(async () => (await owner.json<AppSnapshot>('snapshot')).approvals.some(item => item.sessionId === childId)).toBe(true)
    const childApproval = await approvalOf(childId)
    // The 运行中 row of the same session carries the attribute too; the approval is on the request row.
    const notice = page.locator(`.agent-request-row[data-delegated-session="${childId}"]`).filter({ visible: true })
    await notice.waitFor()
    expect(await notice.innerText()).toContain('小满派出的任务')
    const requestTitle = notice.locator('.agent-request-title')
    expect(await requestTitle.innerText()).toMatch(/写入文件 notes\/[a-f0-9]{6}\.md/u)
    const captureNotice = async (place: 'overview' | 'chat') => {
      for (const width of [390, 820, 1440]) {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await notice.waitFor()
          // The title of a short, structured file operation must fit beside the disclosure at phone width.
          expect(await requestTitle.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(
            true,
          )
          if (place === 'chat' && width === 390) {
            const fold = await page.locator('.handoff-delegated .agent-request-summary').boundingBox()
            expect(Math.min(fold!.width, fold!.height)).toBeGreaterThanOrEqual(44)
          }
          if (place === 'overview') expect(await page.locator('.toast').filter({ hasText: '另一个会话需要你' }).count()).toBe(0)
          await noHorizontalOverflow(page)
          await page.screenshot({ path: `${OUT}/delegated-approval-${place}-${width}-${colorScheme}.png`, animations: 'disabled' })
        }
      }
    }
    const emptyDraft = page.getByRole('group', { name: '任务草稿', exact: true }).filter({ visible: true }).first()
    await openHomeMore(page.locator('.agents-home'))
    await emptyDraft.getByRole('textbox').waitFor()
    expect(await emptyDraft.getByRole('button', { name: '去对话确认' }).count()).toBe(0)
    await captureNotice('overview')
    const original = page.locator(`main.workspace [data-approval-id="${childApproval}"]`).filter({ visible: true })
    // A round trip through the real approval must keep it pending and put focus back on the same request.
    const backToOverview = page.getByRole('button', { name: '返回总览', exact: true })
    for (const width of [390, 1440]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
      await settleShell(page)
      if (width === 390) await notice.click()
      else await notice.press('Enter')
      await original.waitFor()
      await backToOverview.click()
      await expect.poll(() => notice.evaluate(el => document.activeElement === el)).toBe(true)
      expect(await approvalOf(childId)).toBe(childApproval)
    }
    // The original chat has the same route back to it.
    await agentRow(page, agent.id).click()
    await captureNotice('chat')
    await notice.press('Escape')
    const fold = page.locator('.handoff-delegated .agent-request-summary')
    await expect.poll(() => fold.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => fold.evaluate(el => document.activeElement === el)).toBe(true)
    await fold.click()
    await notice.waitFor()
    await notice.click()
    await original.getByRole('button', { name: '允许', exact: true }).click()
    await expect.poll(async () => (await owner.json<AppSnapshot>('snapshot')).approvals.some(item => item.id === childApproval)).toBe(false)
    await place(page, '我的 Agent').click()
    await overview()
    expect(await notice.count()).toBe(0)
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it.skipIf(!MAC_HOST)(
  'opens the Agent row actions by keyboard and retries a lost deletion response after navigation and scope changes',
  async () => {
    await mkdir(OUT, { recursive: true })
    // Latch has no built-in 通用: this data directory is one an earlier version left one in.
    const host = await startTestHost({ plugins: [fixture], seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }) })
    const browser = await chromium.launch(browserLaunchOptions())
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '行操作夹具',
          description: '',
          harnessId: 'standard',
          mode: 'agent',
          model: { providerId: 'agents-fixture', model: 'fixture' },
        },
      })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { customAgentId: agent.id, prompt: '原聊天永久保留', requestId: randomUUID() },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      const page = await context.newPage()
      const deviceId = await fullScopeBrowser(page, host, owner, 'Agent 行操作')
      await place(page, '我的 Agent').click()
      const more = (name: string) =>
        agentsNav(page)
          .getByRole('button', { name: `更多操作：${name}`, exact: true })
          .filter({ visible: true })
      await more('通用').focus()
      await page.keyboard.press('Enter')
      const general = page.getByRole('menu', { name: '通用 的操作' })
      await general.getByRole('menuitem', { name: '设置' }).waitFor()
      // A kept 通用 is deleted like any other Agent.
      expect(await general.getByRole('menuitem', { name: '删除 Agent' }).count()).toBe(1)
      await page.keyboard.press('Escape')

      const writes: string[] = []
      const previous = (await owner.json<AppSnapshot>('snapshot')).customAgents!.find(row => row.id === agent.id)!
      let holdOldList = true
      await page.route('**/link/api/snapshot', async route => {
        const response = await fetchUnconditional(route)
        if (holdOldList && response.ok()) {
          const snapshot = (await response.json()) as AppSnapshot
          if (snapshot.customAgents?.every(row => row.id !== agent.id)) {
            await fulfillModifiedJson(route, response, { ...snapshot, customAgents: [...snapshot.customAgents, previous] })
            return
          }
        }
        await route.fulfill({ response })
      })
      await page.route(`**/link/api/custom-agents/${agent.id}`, async route => {
        if (route.request().method() !== 'DELETE') return route.continue()
        writes.push(String(route.request().postDataJSON().requestId))
        if (writes.length === 2) holdOldList = false
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        await route.abort('failed')
      })
      await more(agent.name).focus()
      await page.keyboard.press('Enter')
      const menu = page.getByRole('menu', { name: `${agent.name} 的操作` })
      await menu.getByRole('menuitem', { name: '删除 Agent' }).waitFor()
      await page.screenshot({ path: `${OUT}/agent-menu-1440.png`, animations: 'disabled' })
      await menu.getByRole('menuitem', { name: '删除 Agent' }).click()
      const confirm = page.getByRole('dialog', { name: `删除「${agent.name}」？` })
      await confirm.getByText('它的记忆和空文件夹会删除，对话记录保留。').waitFor()
      await page.screenshot({ path: `${OUT}/agent-delete-1440.png` })
      await confirm.getByRole('button', { name: '取消', exact: true }).click()
      await confirm.waitFor({ state: 'hidden' })
      expect(writes).toEqual([])
      await more(agent.name).click()
      await menu.getByRole('menuitem', { name: '删除 Agent' }).click()
      await confirm.getByRole('button', { name: '删除', exact: true }).click()
      await confirm.getByRole('button', { name: '重试同一请求', exact: true }).waitFor()
      await confirm.getByRole('button', { name: '取消', exact: true }).click()
      await confirm.waitFor({ state: 'hidden' })
      await place(page, 'Code').click()
      await agentsNav(page).waitFor({ state: 'hidden' })
      await place(page, '我的 Agent').click()
      const retry = agentsNav(page).getByRole('button', { name: '重试同一请求', exact: true }).filter({ visible: true })
      await retry.waitFor({ timeout: 6000 })
      const abandon = agentsNav(page).getByRole('button', { name: '放弃等待', exact: true }).filter({ visible: true })
      await abandon.waitFor()
      expect((await owner.confirmed(`devices/${deviceId}`, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
      await agentsNav(page).getByText('这台设备看不到 Agent', { exact: true }).first().waitFor()
      await retry.waitFor({ state: 'hidden' })
      await abandon.waitFor({ state: 'hidden' })
      expect((await owner.confirmed(`devices/${deviceId}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await retry.click()
      await more(agent.name).waitFor({ state: 'hidden' })
      await retry.waitFor({ state: 'hidden' })
      expect(writes).toHaveLength(2)
      expect(writes[1]).toBe(writes[0])
      expect((await owner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === agent.id)).toBeUndefined()
      expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.find(message => message.role === 'user')?.text).toBe(
        '原聊天永久保留',
      )
    } finally {
      await context.close()
      await browser.close()
      await host.close()
    }
  },
)

it('keeps the second device’s first-message draft and explicitly opens the shared chat', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true })
  let proceed = () => {}
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '接续夹具',
        description: '在同一聊天里接续',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'agents-fixture', model: 'fixture' },
      },
    })
    const first = await desktop.newPage()
    const second = await phone.newPage()
    await fullScopeBrowser(first, host, owner, '首发设备')
    await fullScopeBrowser(second, host, owner, '草稿保留设备')
    await place(first, '我的 Agent').click()
    await second.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    const row = (page: Page) => page.locator(`[data-agent-id="${agent.id}"]`).filter({ visible: true })
    await row(first).click()
    await row(second).click()
    const input = (page: Page) => page.getByRole('textbox', { name: '给接续夹具发消息', exact: true }).filter({ visible: true })
    await input(second).fill('手机的未送出草稿')
    const blocked = new Promise<void>(resolve => {
      proceed = resolve
    })
    let seen = () => {}
    const ready = new Promise<void>(resolve => {
      seen = resolve
    })
    await second.route('**/link/api/tasks', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      seen()
      await blocked
      await route.continue()
    })
    await second.getByRole('button', { name: '发送', exact: true }).filter({ visible: true }).click()
    await ready
    await input(first).fill('桌面的唯一首条消息')
    await input(first).press('Meta+Enter')
    const state = async () => (await owner.json<AppSnapshot>('snapshot')).agentChats?.[agent.id]
    await expect.poll(async () => (await state())?.state).toBe('ready')
    const confirmed = await state()
    if (confirmed?.state !== 'ready') throw new Error('No confirmed chat')
    proceed()
    const continueChat = second.getByRole('button', { name: '带上草稿打开对话', exact: true })
    await continueChat.waitFor()
    expect(await promptValue(input(second))).toBe('手机的未送出草稿')
    await noHorizontalOverflow(second)
    await second.screenshot({ path: `${OUT}/second-first-draft-390-dark.png`, animations: 'disabled' })
    await continueChat.click()
    await second.locator('.transcript-shell').getByText('桌面的唯一首条消息', { exact: true }).waitFor()
    const continued = second.getByRole('textbox', { name: '继续对话', exact: true }).filter({ visible: true })
    await expect.poll(() => promptValue(continued)).toBe('手机的未送出草稿')
    const detail = await owner.json<TaskDetail>(`tasks/${confirmed.sessionId}`)
    expect(detail.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['桌面的唯一首条消息'])
    const tasks = (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.agent?.customAgentId === agent.id)
    expect(tasks.map(task => task.id)).toEqual([confirmed.sessionId])
    await second.screenshot({ path: `${OUT}/shared-chat-draft-390-dark.png`, animations: 'disabled' })
  } finally {
    proceed()
    await desktop.close()
    await phone.close()
    await browser.close()
    await host.close()
  }
})

it('gives a Host with no Agents one way on, 新建 Agent, on a phone, a tablet and a desktop, light and dark', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const shots = async (page: Page, width: number) => {
      const empty = page.locator('[data-empty="agents"]').filter({ visible: true })
      await empty.waitFor()
      await empty.getByRole('button', { name: '新建 Agent', exact: true }).waitFor()
      expect(await empty.locator('[data-onboard-template]').count()).toBeGreaterThanOrEqual(5)
      expect(await page.locator('[data-agent-id]').count()).toBe(0)
      expect(await page.getByText('通用', { exact: true }).count()).toBe(0)
      await settled(page)
      await noHorizontalOverflow(page)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: `${OUT}/no-agents-${width}-${colorScheme}.png`, animations: 'disabled' })
      }
      return empty
    }

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '我的 Agent 空')
    await openAgentHome(page)
    const desktopEmpty = await shots(page, 1440)
    const moreTemplates = desktopEmpty.getByRole('button', { name: '再看 4 个模板' })
    await moreTemplates.focus()
    await page.keyboard.press('Enter')
    const examples = desktopEmpty.locator('[data-onboard-template]')
    await expect.poll(() => examples.count()).toBe(9)
    await expect.poll(() => examples.nth(5).evaluate(el => el === document.activeElement)).toBe(true)
    await desktopEmpty.getByRole('button', { name: '收起更多模板' }).click()
    expect(await examples.count()).toBe(5)
    await page.setViewportSize({ width: 768, height: 1024 })
    await page.locator('.app-shell[data-viewport="tablet"]').waitFor()
    await settleShell(page)
    const empty = await shots(page, 768)
    await page.emulateMedia({ colorScheme: 'light' })
    await empty.getByRole('button', { name: '新建 Agent', exact: true }).click()
    const tabletForm = page.getByRole('form', { name: '新建 Agent' })
    await tabletForm.waitFor()
    await tabletForm.getByRole('button', { name: '选择模板', exact: true }).click()
    const galleryDialog = page.getByRole('dialog', { name: '从角色模板开始', exact: true })
    await galleryDialog.waitFor()
    await galleryDialog.locator('[data-template-id="deps-upgrade"]').click()
    const tabletMetrics = await galleryDialog.evaluate(el => {
      const dialog = el.getBoundingClientRect()
      const nav = el.querySelector('.helper-tpl-nav')?.getBoundingClientRect()
      const detail = el.querySelector('.helper-tpl-detail')?.getBoundingClientRect()
      return {
        dialogBottom: dialog.bottom,
        navBottom: nav?.bottom ?? 0,
        detailBottom: detail?.bottom ?? 0,
      }
    })
    expect(Math.abs(tabletMetrics.navBottom - tabletMetrics.detailBottom)).toBeLessThanOrEqual(1)
    expect(Math.abs(tabletMetrics.navBottom - tabletMetrics.dialogBottom)).toBeLessThanOrEqual(1)
    await page.screenshot({ path: `${OUT}/template-gallery-popover-768-light.png`, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${OUT}/template-gallery-popover-768-dark.png`, animations: 'disabled' })
    await page.setViewportSize({ width: 1280, height: 600 })
    await settled(page)
    const shortMetrics = await galleryDialog.evaluate(el => {
      const dialog = el.getBoundingClientRect()
      const nav = el.querySelector<HTMLElement>('.helper-tpl-nav')!
      const detail = el.querySelector<HTMLElement>('.helper-tpl-detail')!
      const useBtn = el.querySelector<HTMLElement>('[data-template-use]')?.getBoundingClientRect()
      nav.scrollTop = 80
      return {
        dialogBottom: dialog.bottom,
        navBottom: nav.getBoundingClientRect().bottom,
        detailBottom: detail.getBoundingClientRect().bottom,
        useBottom: useBtn?.bottom ?? 0,
        navScrollable: nav.scrollHeight > nav.clientHeight,
        navScrollTop: nav.scrollTop,
      }
    })
    expect(Math.abs(shortMetrics.navBottom - shortMetrics.detailBottom)).toBeLessThanOrEqual(1)
    expect(Math.abs(shortMetrics.navBottom - shortMetrics.dialogBottom)).toBeLessThanOrEqual(1)
    expect(shortMetrics.useBottom).toBeGreaterThan(0)
    expect(shortMetrics.useBottom).toBeLessThanOrEqual(shortMetrics.dialogBottom + 1)
    if (shortMetrics.navScrollable) {
      await galleryDialog.locator('[data-template-id="oncall-handoff"]').hover()
      await settled(page)
      const afterHoverScrollTop = await galleryDialog.locator('.helper-tpl-nav').evaluate(el => el.scrollTop)
      expect(afterHoverScrollTop).toBeGreaterThan(0)
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await page.screenshot({ path: `${OUT}/template-gallery-popover-short-light.png`, animations: 'disabled' })
    await context.close()

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
    await stillMotion(phone)
    const narrow = await phone.newPage()
    narrow.setDefaultTimeout(15_000)
    await fullScopeBrowser(narrow, host, owner, '我的 Agent 空 390')
    await narrow.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    const narrowEmpty = await shots(narrow, 390)
    await narrow.emulateMedia({ colorScheme: 'light' })
    await narrowEmpty.getByRole('button', { name: '再看 4 个模板' }).click()
    await narrowEmpty.locator('[data-onboard-template="oncall-handoff"]').scrollIntoViewIfNeeded()
    await noHorizontalOverflow(narrow)
    await narrowEmpty.getByRole('button', { name: '收起更多模板' }).click()
    await narrowEmpty.getByRole('button', { name: '新建 Agent', exact: true }).click()
    const phoneForm = narrow.getByRole('form', { name: '新建 Agent' })
    await phoneForm.waitFor()
    await phoneForm.getByRole('button', { name: '选择模板', exact: true }).click()
    await narrow.getByRole('dialog', { name: '从角色模板开始', exact: true }).waitFor()
    await narrow.screenshot({ path: `${OUT}/template-gallery-sheet-390-light.png`, animations: 'disabled' })
    await narrow.emulateMedia({ colorScheme: 'dark' })
    await narrow.screenshot({ path: `${OUT}/template-gallery-sheet-390-dark.png`, animations: 'disabled' })
    const sheet = narrow.getByRole('dialog', { name: '从角色模板开始', exact: true })
    await sheet.getByRole('button', { name: '信息', exact: true }).click()
    const template = sheet.locator('[data-template-id="standup"]')
    await template.click()
    const preview = sheet.locator('[data-template-preview="standup"]')
    const back = sheet.getByRole('button', { name: '返回模板列表', exact: true })
    await expect.poll(() => back.evaluate(el => el === document.activeElement)).toBe(true)
    const use = preview.locator('[data-template-use]')
    await reachable(use)
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: OUT + '/template-preview-390-dark.png' })
    await back.click()
    await expect.poll(() => template.evaluate(el => el === document.activeElement)).toBe(true)
    expect(await sheet.getByRole('button', { name: '信息', exact: true }).getAttribute('aria-pressed')).toBe('true')
    await template.press('Enter')
    await use.click()
    await sheet.waitFor({ state: 'hidden' })
    const name = phoneForm.getByLabel('名字')
    await expect.poll(() => name.inputValue()).toBe('每日简报')
    await name.fill('工作日早报')
    await phoneForm.getByRole('button', { name: '换模板', exact: true }).click()
    await sheet.locator('[data-template-id="research"]').click()
    await sheet.locator('[data-template-use="research"]').click()
    const overwrite = narrow.getByRole('dialog', { name: '替换已编辑的内容？' })
    await overwrite.getByRole('button', { name: '取消', exact: true }).click()
    expect(await name.inputValue()).toBe('工作日早报')
    await phoneForm.getByRole('button', { name: '改用空白', exact: true }).click()
    await overwrite.getByRole('button', { name: '改用空白', exact: true }).click()
    await expect.poll(() => name.inputValue()).toBe('')
    await phone.close()
    expect((await owner.json<CustomAgentList>('custom-agents')).agents).toEqual([])
  } finally {
    await browser.close()
    await host.close()
  }
})

it('creates an Agent from a template with core capabilities and navigates its Per-Agent Home across desktop, tablet, and phone', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.json('team-presets', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '双角色攻坚',
        description: '架构先行与实现验证',
        splitWay: 'manual',
        notesShared: true,
        roles: [
          { id: 'rol_arch00000001', name: '架构', duty: '梳理模块接口', harnessId: 'standard', owns: ['src/core'] },
          { id: 'rol_impl00000002', name: '实现', duty: '编写代码与测试', harnessId: 'standard', owns: ['src/app'] },
        ],
      },
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '模板与主页')
    await openAgentHome(page)

    // Start from the empty state by clicking the 「研发统筹」 scenario pill directly into the single-screen creation form.
    const templateCard = page.locator('[data-onboard-template="chief"]').filter({ visible: true })
    await templateCard.waitFor()
    await templateCard.click()
    const form = page.getByRole('form', { name: '新建 Agent' })
    const builtinCard = page.getByRole('list', { name: '候选' }).getByRole('button', { name: 'Latch 内置', exact: true })
    await builtinCard.waitFor()
    expect(await builtinCard.getAttribute('aria-pressed')).toBe('true')
    await expect.poll(() => form.getByLabel('名字').inputValue()).toBe('研发统筹')
    await form.getByText('已套用：研发统筹', { exact: true }).waitFor()
    await form.getByText('默认已开启', { exact: true }).waitFor()
    await page.screenshot({ path: `${OUT}/template-create-1440-light.png`, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${OUT}/template-create-1440-dark.png`, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'light' })
    // Open the progressive template gallery popover to inspect master-detail preview without pushing the form down.
    await form.getByRole('button', { name: '换模板', exact: true }).click()
    const gallery = page.getByRole('dialog', { name: '从角色模板开始', exact: true })
    await gallery.waitFor()
    await gallery.locator('[data-template-id="pr-review"]').hover()
    await gallery.getByText('指令预览', { exact: true }).waitFor()
    await page.screenshot({ path: `${OUT}/template-gallery-popover-1440-light.png`, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${OUT}/template-gallery-popover-1440-dark.png`, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'light' })
    await page.keyboard.press('Escape')
    await gallery.waitFor({ state: 'hidden' })
    await form.getByRole('button', { name: '创建并开始对话', exact: true }).waitFor()
    await form.getByRole('button', { name: '调整模型与权限', exact: true }).click()
    await form.getByRole('switch', { name: '允许派活' }).waitFor()
    expect(await form.getByRole('switch', { name: '允许派活' }).getAttribute('aria-checked')).toBe('true')
    await form.getByRole('button', { name: '上一步', exact: true }).click()
    await form.getByRole('button', { name: '创建并开始对话', exact: true }).click()

    // The fresh chat offers the saved TeamPreset and tailored starters.
    await page.getByRole('textbox', { name: '给研发统筹发消息', exact: true }).waitFor()
    const created = (await owner.json<CustomAgentList>('custom-agents')).agents[0]!
    expect(created).toMatchObject({ name: '研发统筹', canDispatchCode: true, canSearchWeb: true, canUseGitHub: true })
    await page.locator('[data-opening^="preset:"]').first().waitFor()
    const openingActions = page.getByRole('group', { name: '可以这样开始' })
    for (const [width, height] of [
      [390, 844],
      [820, 1024],
      [1440, 900],
    ] as const) {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      await noHorizontalOverflow(page)
      const input = page.getByRole('textbox', { name: '给研发统筹发消息', exact: true })
      const offers = (await openingActions.boundingBox())!
      const composer = (await input.boundingBox())!
      // Nobody has talked with it yet: the 上手 steps stand in the open, between the suggestions and the input.
      const steps = (await page.locator('.agent-opening-turn > [data-opening-steps]').boundingBox())!
      expect(steps.y).toBeGreaterThanOrEqual(offers.y + offers.height)
      expect(composer.y - steps.y - steps.height).toBeLessThan(220)
      expect(composer.y).toBeGreaterThan(offers.y + offers.height)
      for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: `${OUT}/template-chat-${width}-${colorScheme}.png`, animations: 'disabled' })
      }
      const starter = openingActions.getByRole('button').first()
      await starter.click()
      await expect.poll(() => starter.getAttribute('title')).toBe('已填入草稿')
      const inserted = await promptValue(input)
      expect(inserted.trim()).not.toBe('')
      await starter.click()
      expect(await promptValue(input)).toBe(inserted)
      await settleShell(page)
      await page.screenshot({ path: `${OUT}/starter-filled-${width}.png`, animations: 'disabled' })
      const more = page.getByRole('button', { name: '更多建议', exact: true })
      // On a phone the steps of a first day leave this row under the fold: bring it in before measuring what a click moves.
      await more.scrollIntoViewIfNeeded()
      const before = (await more.boundingBox())!
      const bottom = (await input.boundingBox())!
      await more.click()
      const additional = page.locator('.agent-opening-more-body')
      await additional.waitFor()
      await settleShell(page)
      expect(Math.abs((await more.boundingBox())!.y - before.y)).toBeLessThanOrEqual(1)
      expect(Math.abs((await input.boundingBox())!.y - bottom.y)).toBeLessThanOrEqual(1)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUT}/starter-expanded-${width}.png`, animations: 'disabled' })
      await additional.scrollIntoViewIfNeeded()
      await page.screenshot({ path: `${OUT}/starter-settings-${width}.png`, animations: 'disabled' })
      await more.click()
      await additional.waitFor({ state: 'hidden' })
      expect(await promptValue(input)).toBe(inserted)
      await input.fill('')
      await expect.poll(() => starter.getAttribute('title')).toBe('点击填入草稿')
      expect((await owner.json<AppSnapshot>('snapshot')).tasks.some(task => task.agent?.customAgentId === created.id)).toBe(false)
    }

    // Switch to Per-Agent Home via the header segmented control.
    const viewSwitch = page.getByRole('radiogroup', { name: '视图切换', exact: true }).filter({ visible: true })
    await viewSwitch.getByRole('radio', { name: '主页', exact: true }).click()
    const workbench = page.locator('[data-agent-workbench]')
    await workbench.waitFor()
    // Nothing needs anyone yet: one calm line, and what waits for nobody in one shut fold.
    await workbench.locator('.agent-wb-calm').getByText('现在没有需要你的事。', { exact: true }).waitFor()
    expect(await workbench.locator('[data-group="more"] > .ui-fold-header').getAttribute('aria-expanded')).toBe('false')
    await openHomeMore(workbench)
    await noHorizontalOverflow(page)
    for (const [width, height, colorScheme] of [
      [1440, 900, 'light'],
      [1440, 900, 'dark'],
      [820, 1024, 'light'],
      [820, 1024, 'dark'],
      [390, 844, 'light'],
      [390, 844, 'dark'],
    ] as const) {
      await page.setViewportSize({ width, height })
      await page.emulateMedia({ colorScheme })
      await noHorizontalOverflow(page)
      // Verify workbench cards stay strictly inside the viewport (no inner scroll clipping).
      const overflow = await workbench.evaluate((root, vw) => {
        const cards = [...root.querySelectorAll('.agent-wb-card, .agent-wb-calm')]
        return cards.some(card => card.getBoundingClientRect().right > vw + 1)
      }, width)
      expect(overflow).toBe(false)
      await page.screenshot({ path: `${OUT}/agent-workbench-${width}-${colorScheme}.png`, animations: 'disabled' })
    }
    const prepare = workbench.getByRole('button', { name: '起草第一件事', exact: true })
    await reachable(prepare)
    await prepare.click()
    const firstDraft = page.getByRole('textbox', { name: '给研发统筹发消息', exact: true })
    await expect.poll(() => promptValue(firstDraft)).not.toBe('')
    const unfinished = await promptValue(firstDraft)
    await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
    await workbench.getByRole('button', { name: '继续草稿', exact: true }).click()
    await expect.poll(() => promptValue(firstDraft)).toBe(unfinished)
    expect((await owner.json<AppSnapshot>('snapshot')).tasks).toHaveLength(0)
    await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
    // On phone width, the header uses a compact toggle button to return to chat without crowding the name.
    await page.locator('.topbar').getByRole('button', { name: '对话', exact: true }).click()
    await page.getByRole('textbox', { name: '给研发统筹发消息', exact: true }).waitFor()
    await page.locator('.topbar').getByRole('button', { name: '主页', exact: true }).click()
    await workbench.waitFor()
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('opens the role’s GitHub settings and waits for an explicit choice before watching', async () => {
  await mkdir(OUT, { recursive: true })
  const root = await mkdtemp(join(tmpdir(), 'latch-wake-'))
  const gh = await installFakeGh(root, {
    repo: 'github.com/example/docs',
    login: 'fixture',
    headChecks: { sha: 'a'.repeat(40), runs: [{ name: 'test', conclusion: 'failure' }] },
  })
  const host = await startTestHost({
    plugins: [fixture],
    githubCli: { shell: gh.shell, hostEnv: { HOME: root, PATH: '/usr/bin:/bin', TMPDIR: root } },
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    for (const ready of [false, true]) {
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: ready ? '构建助手' : '审阅助手',
          harnessId: 'standard',
          mode: 'agent',
          canUseGitHub: true,
          ...(ready ? { githubRepos: ['example/docs'] } : {}),
          description: ready
            ? '排查构建与测试失败，区分偶发波动与真实回归并给出修复方案'
            : '审阅仓库 PR、跟踪评审意见与失败检查，并按需派发修复任务',
        },
      })
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
      page.setDefaultTimeout(10_000)
      await stillMotion(page.context())
      await fullScopeBrowser(page, host, owner, agent.name)
      let patches = 0
      page.on('request', req => {
        if (req.method() === 'PATCH' && new URL(req.url()).pathname.endsWith('/custom-agents/' + agent.id)) patches++
      })
      await place(page, '我的 Agent').click()
      await agentRow(page, agent.id).click()
      const actions = page.locator('.agent-opening-turn .agent-opening-actions')
      const setup = actions.getByRole('button', { name: ready ? '设置 CI 失败跟进' : '设置 PR 邀审跟进', exact: true })
      await setup.waitFor()
      expect(await actions.getByRole('button').count()).toBeLessThanOrEqual(3)
      if (ready) await actions.locator('[data-opening-schedule]').waitFor()
      await page.screenshot({ path: OUT + (ready ? '/wake-setup-ci.png' : '/wake-setup-pr.png') })
      await setup.press('Enter')
      const target = ready
        ? page.getByRole('switch', { name: '默认分支 CI 失败', exact: true })
        : page.getByRole('textbox', { name: '直接读取的仓库', exact: true })
      await expect.poll(() => target.evaluate(el => document.activeElement === el)).toBe(true)
      if (ready) expect(await target.getAttribute('aria-checked')).toBe('false')
      else expect(await target.inputValue()).toBe('')
      await noHorizontalOverflow(page)
      await page.screenshot({ path: OUT + (ready ? '/wake-settings-ci.png' : '/wake-settings-pr.png') })
      expect(patches).toBe(0)
      const saved = (await owner.json<CustomAgentDetail>('custom-agents/' + agent.id)).agent
      expect(saved.wakeOn).toBeUndefined()
      expect(saved.githubRepos ?? []).toEqual(ready ? ['example/docs'] : [])
      expect((await gh.calls()).some(args => args.includes('api'))).toBe(false)
      if (ready) {
        await target.click()
        const settings = async () => (await owner.json<CustomAgentDetail>('custom-agents/' + agent.id)).agent.wakeOn
        await expect.poll(settings).toEqual({ ciFailed: true })
        await expect
          .poll(async () => (await gh.calls()).some(args => args.some(arg => arg.includes('/check-runs'))), { timeout: 12_000 })
          .toBe(true)
        expect((await owner.json<AppSnapshot>('snapshot')).tasks.some(task => task.wake)).toBe(false)
        await target.click()
        await expect.poll(settings).toBeUndefined()
      }
      await page.close()
    }
    expect(await gh.violations()).toEqual([])
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('reuses only the visible role and requires an explicit new Harness without mutating the source', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'fake-agent', name: 'Fake Agent', command: process.execPath, args: [FAKE_ACP_AGENT] },
    })
    const source = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '发布审阅',
        harnessId: 'standard',
        mode: 'agent',
        description: '审阅发版报告并核对关键路径',
        instructions: '仅限原助手的补充规则',
        canDispatchCode: true,
        canUseGitHub: true,
        canSearchWeb: true,
        ownSkills: [{ id: randomUUID(), name: '发布核对', description: '发版前', content: '原助手的核对细项' }],
      },
    })
    const readSource = () => owner.json<CustomAgentDetail>('custom-agents/' + source.id)
    const before = await readSource()
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    await fullScopeBrowser(page, host, owner, '同一职责')
    await place(page, '我的 Agent').click()
    await agentRow(page, source.id).click()
    const title = page.getByRole('button', { name: '发布审阅 的资料', exact: true })
    await title.click()
    const panel = page.getByRole('region', { name: '发布审阅 的资料', exact: true })
    await panel.getByRole('button', { name: '设置', exact: true }).click()
    const reuse = panel.getByRole('button', { name: '照此新建', exact: true })
    await reuse.waitFor()
    await panel.getByLabel('指令', { exact: true }).fill('未保存的指令')
    await expect.poll(() => reuse.isDisabled()).toBe(true)
    await panel.getByLabel('指令', { exact: true }).fill('仅限原助手的补充规则')
    await expect.poll(() => reuse.isDisabled()).toBe(false)
    await reuse.press('Enter')
    const form = page.getByRole('form', { name: '新建 Agent', exact: true })
    await expect.poll(() => form.getByLabel('它是谁、做什么').inputValue()).toBe(source.description)
    expect(await form.getByLabel('名字').inputValue()).toBe('')
    expect(await form.getByLabel('指令', { exact: true }).inputValue()).toBe('')
    expect(await form.locator('.helper-card[aria-pressed=true]').count()).toBe(0)
    await form.getByText('原 Agent 使用', { exact: true }).waitFor()
    const runner = (name: string) => form.getByRole('list', { name: '候选' }).getByRole('button', { name, exact: true })
    await runner('Fake Agent').click()
    expect(await form.getByLabel('名字').inputValue()).toBe('发布审阅 · Fake Agent')
    await form.getByText('建议名字', { exact: true }).waitFor()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: OUT + '/reuse-suggested.png' })
    await runner('Latch 内置').click()
    expect(await form.getByLabel('名字').inputValue()).toBe('发布审阅 · Latch 内置')
    await form.getByLabel('名字').fill('')
    await runner('Fake Agent').click()
    expect(await form.getByLabel('名字').inputValue()).toBe('')
    expect(await form.getByRole('button', { name: '直接创建', exact: true }).isDisabled()).toBe(true)
    await form.getByRole('button', { name: '取消', exact: true }).click()
    await reuse.waitFor()
    expect((await owner.json<CustomAgentList>('custom-agents')).agents).toHaveLength(1)
    await reuse.click()
    await form.getByLabel('名字').fill('新发布审阅')
    const create = form.getByRole('button', { name: '直接创建', exact: true })
    expect(await create.isDisabled()).toBe(true)
    await runner('Fake Agent').click()
    expect(await form.getByLabel('名字').inputValue()).toBe('新发布审阅')
    await noHorizontalOverflow(page)
    await page.screenshot({ path: OUT + '/reuse-role.png' })
    await create.click()
    await page.getByRole('textbox', { name: '给新发布审阅发消息', exact: true }).waitFor()
    const list = (await owner.json<CustomAgentList>('custom-agents')).agents
    expect(list).toHaveLength(2)
    const other = list.find(row => row.id !== source.id)!
    const detail = await owner.json<CustomAgentDetail>('custom-agents/' + other.id)
    expect(detail.agent).toMatchObject({ name: '新发布审阅', description: source.description, harnessId: 'fake-agent', instructions: '' })
    for (const value of [
      detail.agent.canDispatchCode,
      detail.agent.canUseGitHub,
      detail.agent.canConsultAgents,
      detail.agent.canSearchWeb,
      detail.agent.defaultProjectId,
    ])
      expect(value).toBeFalsy()
    expect(detail.memories).toEqual([])
    expect(detail.agent.ownSkills ?? []).toEqual([])
    expect(detail.sessions).toEqual([])
    expect((await readSource()).agent).toEqual(before.agent)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('links one accepted follow-up to its real to-do, supports undo and never starts it', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '专业 Reviewer',
        description: '核对支付链路的发版风险',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'agents-fixture', model: 'fixture' },
      },
    })
    const read = () => owner.json<AppSnapshot>('snapshot')
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: '整理支付回归清单' },
    })
    await expect.poll(async () => (await read()).tasks.find(row => row.id === sessionId)?.status).toBe('idle')
    const proposal = (await read()).workProposals?.find(row => row.from.sessionId === sessionId)
    if (!proposal) throw new Error('Expected one personal proposal')
    await owner.json(`work/proposals/${proposal.id}/accept`, {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: proposal.revision, entries: [{ index: 0 }] },
    })
    const item = (await read()).items!.find(row => row.from?.proposalId === proposal.id)!
    expect(item.board.group).toBe('todo')
    // Accepted work inherits the private personal chat's scope. Only the same chat on a full device may receive a draft.
    expect(item).toMatchObject({ private: true, from: { customAgentId: agent.id, sessionId } })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    const deviceId = await fullScopeBrowser(page, host, owner, '待办回访')
    const listPage = page.locator('.agents-page')
    expect(await listPage.count()).toBe(0)
    await openAgentHome(page)
    const home = page.locator('.agents-home')
    await openHomeMore(home)
    const group = page.getByRole('group', { name: '建议跟进' })
    const open = group.getByRole('button', { name: /查看待办/u })
    await open.waitFor()
    expect(await open.innerText()).toContain(item.title)
    expect(await group.innerText()).not.toContain('核对失败用例并比较前后耗时')
    expect(await page.getByRole('button', { name: '梳理上次对话' }).count()).toBe(0)
    const hide = group.getByRole('button', { name: '暂时忽略这条建议' })
    await hide.press('Enter')
    const undo = group.getByRole('button', { name: '撤销' })
    await expect.poll(() => undo.evaluate(el => el === document.activeElement)).toBe(true)
    expect(await open.count()).toBe(0)
    // Leaving 总览 for Code and coming back keeps the suggestion dismissed: by the lists' buttons, then by their keys.
    await place(page, 'Code').click()
    await expect.poll(() => place(page, 'Code').getAttribute('aria-checked')).toBe('true')
    await expect.poll(() => listPage.evaluate(el => el.matches('[hidden][inert]'))).toBe(true)
    await place(page, '我的 Agent').click()
    await undo.waitFor()
    expect(await open.count()).toBe(0)
    await goByKey(page, 'Code')
    await expect.poll(() => listPage.evaluate(el => el.matches('[hidden][inert]'))).toBe(true)
    await goByKey(page, '我的 Agent')
    await undo.waitFor()
    expect(await open.count()).toBe(0)
    await undo.press('Enter')
    await expect.poll(() => open.evaluate(el => el === document.activeElement)).toBe(true)
    const follow = group.getByRole('button', { name: '起草跟进' })
    await open.press('Tab')
    await expect.poll(() => follow.evaluate(el => el === document.activeElement)).toBe(true)
    await follow.press('Tab')
    await expect.poll(() => hide.evaluate(el => el === document.activeElement)).toBe(true)
    await hide.press('Escape')
    await hide.blur()
    await page.mouse.move(0, 0)
    await page.locator('.ui-tooltip:popover-open').waitFor({ state: 'hidden' })
    for (const [width, height] of [
      [320, 700],
      [390, 844],
      [768, 1024],
      [1440, 900],
    ] as const) {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      await noHorizontalOverflow(page)
      await reachable(open)
      await reachable(follow)
      await reachable(hide)
      const targets = await Promise.all([open, follow, hide].map(control => control.boundingBox()))
      for (const box of targets) {
        if (width <= 390) expect(Math.min(box!.height, box!.width)).toBeGreaterThanOrEqual(44)
        for (const other of targets)
          if (other !== box)
            expect(
              box!.x + box!.width <= other!.x
                || other!.x + other!.width <= box!.x
                || box!.y + box!.height <= other!.y
                || other!.y + other!.height <= box!.y,
            ).toBe(true)
      }
      expect(
        await open
          .locator('.agent-follow-origin')
          .evaluate(el => [...el.children].every(child => child.scrollWidth <= child.clientWidth + 1)),
      ).toBe(true)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: `${OUT}/follow-up-${width}-${colorScheme}.png` })
      }
    }
    // On a long roster a real follow-up stays in reach, without narrowing search or losing a draft.
    for (const name of ['日报', '周报', '项目跟进', '测试搭档', '编辑', '纪要', '排期助理']) {
      await owner.json('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name, description: '协作', harnessId: 'standard', mode: 'agent' },
      })
    }
    const sidebar = agentsNav(page)
    await expect.poll(() => sidebar.locator('.agent-row [data-agent-id]').count()).toBe(8)
    const menus = page.locator('.agent-row [role^="menuitem"], .agent-today [role^="menuitem"], .agent-overview-draft [role^="menuitem"]')
    // Closed menus must not mount a full set of actions and picker rows per Agent.
    expect(await menus.count()).toBe(0)
    const actions = sidebar.getByRole('button', { name: '更多操作：专业 Reviewer', exact: true })
    await actions.press('ArrowDown')
    const actionMenu = page.getByRole('menu', { name: '专业 Reviewer 的操作', exact: true })
    for (const name of ['主页', '任务', '设置', '删除 Agent']) await actionMenu.getByRole('menuitem', { name, exact: true }).waitFor()
    await expect.poll(() => actionMenu.evaluate(menu => menu.contains(document.activeElement))).toBe(true)
    await page.keyboard.press('Escape')
    await expect.poll(() => actions.evaluate(button => document.activeElement === button)).toBe(true)
    await expect.poll(() => menus.count()).toBe(0)
    await agentRow(page, agent.id).click({ button: 'right' })
    await actionMenu.getByRole('menuitem', { name: '主页', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => menus.count()).toBe(0)
    const recipient = page.locator('.agent-overview-draft .ui-value-picker')
    await recipient.press('ArrowDown')
    await page.getByRole('menuitemradio', { name: /排期助理/u }).waitFor()
    await page.keyboard.press('Escape')
    await expect.poll(() => recipient.evaluate(button => document.activeElement === button)).toBe(true)
    await expect.poll(() => menus.count()).toBe(0)
    // Desktop Code keeps the existing overview inert. Its scroll position, expanded list and draft survive together.
    await page.setViewportSize({ width: 1440, height: 550 })
    const fullRoster = page.getByRole('button', { name: '收起名单', exact: true })
    await page.getByRole('button', { name: '全部 Agent · 8', exact: true }).click()
    const overviewField = listPage.locator('[data-agent-overview-draft]')
    await overviewField.fill('待核对')
    const overviewArea = listPage.locator('.workbench-home.agents-home')
    await settleShell(page)
    const scrollAt = await overviewArea.evaluate(el => {
      el.scrollTop = 120
      return el.scrollTop
    })
    expect(scrollAt).toBeGreaterThan(0)
    await goByKey(page, 'Code')
    await expect.poll(() => listPage.evaluate(el => el.matches('[hidden][inert]'))).toBe(true)
    await goByKey(page, '我的 Agent')
    await fullRoster.waitFor()
    await settleShell(page)
    expect(await overviewArea.evaluate(el => el.scrollTop)).toBeCloseTo(scrollAt, 0)
    expect(await overviewField.inputValue()).toBe('待核对')
    await overviewField.fill('')
    await fullRoster.click()
    await page.setViewportSize({ width: 390, height: 844 })
    await settleShell(page)
    const roster = page.getByRole('list', { name: '我的 Agent', exact: true })
    const people = roster.locator('[data-agent-id]')
    const expandChats = page.getByRole('button', { name: '再看 7 个对话', exact: true })
    await expandChats.waitFor()
    expect(await people.count()).toBe(1)
    await reachable(expandChats)
    expect(await expandChats.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44)
    expect(await open.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(740)
    // A long recipient must leave both the disclosure and the task placeholder clear.
    const draft = page.locator('.agent-overview-draft')
    for (const [width, height] of [
      [320, 700],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      await noHorizontalOverflow(page, page.locator('.agents-root'))
      await reachable(hide)
      await reachable(follow)
      await reachable(roster.locator('.agent-row-more').first())
      await reachable(draft.locator('.ui-value-picker'))
      const label = draft.locator('.ui-value-picker-text[data-shown]')
      expect(await label.innerText()).toBe(agent.name)
      const [text, arrow, field] = await Promise.all([
        label.boundingBox(),
        draft.locator('.ui-value-picker-chevron').boundingBox(),
        draft.locator('.ui-field').boundingBox(),
      ])
      expect(text!.x + text!.width).toBeLessThanOrEqual(arrow!.x)
      expect(arrow!.x + arrow!.width).toBeLessThanOrEqual(field!.x)
      expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      await page.screenshot({ path: OUT + '/daily-phone-' + width + '-dark.png', animations: 'disabled' })
    }
    await expandChats.press('Enter')
    await expect.poll(() => people.count()).toBe(8)
    const collapse = page.getByRole('button', { name: '收起对话列表', exact: true })
    await collapse.press('Enter')
    await expect.poll(() => people.count()).toBe(1)
    const find = page.getByRole('searchbox', { name: '查找 Agent 或聊天室', exact: true })
    await find.fill('排期助理')
    await expect.poll(() => people.count()).toBe(1)
    const match = roster.getByRole('button', { name: /^排期助理/u })
    await reachable(match)
    await expect.poll(() => people.first().innerText()).toContain('排期助理')
    await find.press('ArrowDown')
    await expect.poll(() => match.evaluate(el => el === document.activeElement)).toBe(true)
    await page.keyboard.press('Escape')
    await expect.poll(() => find.evaluate(el => el === document.activeElement)).toBe(true)
    await find.press('Escape')
    await expect.poll(() => people.count()).toBe(1)
    await find.fill('排期助理')
    await find.press('Enter')
    await page.getByRole('textbox', { name: '给排期助理发消息', exact: true }).fill('保留我的排期草稿')
    await page.getByRole('button', { name: '返回', exact: true }).first().click()
    await expect.poll(() => people.count()).toBe(2)
    await roster.getByRole('button', { name: /排期助理.*草稿 ·/u }).waitFor()
    expect(await roster.innerText()).not.toContain('保留我的排期草稿')
    await page.getByRole('button', { name: '再看 6 个对话', exact: true }).waitFor()
    // A background roster refresh must not move a draft under the user's fingers or undo a dismissed suggestion.
    await openHomeMore(home)
    await hide.click()
    const editor = draft.getByRole('textbox', { name: '任务草稿', exact: true })
    await editor.fill('明天继续核对')
    await editor.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(2, 4))
    await settleShell(page)
    const before = await editor.boundingBox()
    await owner.json('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '联调助手', description: '协作', harnessId: 'standard', mode: 'agent' },
    })
    await page.getByRole('button', { name: '再看 7 个对话', exact: true }).waitFor()
    await settleShell(page)
    expect((await editor.boundingBox())!.y).toBeCloseTo(before!.y, 0)
    expect(
      await editor.evaluate((field: HTMLTextAreaElement) => [field === document.activeElement, field.selectionStart, field.selectionEnd]),
    ).toEqual([true, 2, 4])
    expect(await editor.inputValue()).toBe('明天继续核对')
    expect(await people.count()).toBe(2)
    await undo.waitFor()
    await page.screenshot({ path: OUT + '/daily-draft-stable-390.png', animations: 'disabled' })
    // Crossing the phone breakpoint must not reset the editor, its selection or the dismissed suggestion.
    for (const [width, height] of [
      [820, 1024],
      [1440, 900],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      expect(
        await editor.evaluate((field: HTMLTextAreaElement) => [
          field === document.activeElement,
          field.selectionStart,
          field.selectionEnd,
          field.value,
        ]),
      ).toEqual([true, 2, 4, '明天继续核对'])
      await undo.waitFor()
    }
    await editor.fill('')
    await undo.press('Enter')
    const beforeFollow = (await read()).tasks.find(task => task.id === sessionId)
    await follow.press('Enter')
    await expect.poll(() => listPage.count()).toBe(0)
    const followInput = page.locator('main.workspace .composer-input [role="textbox"]:visible').first()
    await expect.poll(() => promptValue(followInput)).toContain(JSON.stringify(item.title))
    const followText = await promptValue(followInput)
    expect(followText).toContain('先不要执行')
    expect(followText).not.toContain('核对失败用例并比较前后耗时')
    expect(followText).not.toContain('保留我的排期草稿')
    await expect.poll(() => followInput.evaluate(el => el === document.activeElement)).toBe(true)
    expect((await read()).tasks.find(task => task.id === sessionId)?.runId).toBe(beforeFollow?.runId)
    await page.screenshot({ path: OUT + '/follow-draft-390.png', animations: 'disabled' })
    await page.getByRole('button', { name: '返回', exact: true }).first().click()
    await roster.getByRole('button', { name: /专业 Reviewer.*草稿 ·/u }).waitFor()
    await openHomeMore(home)
    expect(await follow.count()).toBe(0)
    await roster.getByRole('button', { name: /专业 Reviewer.*草稿 ·/u }).click()
    await expect.poll(() => promptValue(followInput)).toBe(followText)
    await followInput.fill('')
    await page.getByRole('button', { name: '返回', exact: true }).first().click()
    await openHomeMore(home)
    await follow.waitFor()
    await page.setViewportSize({ width: 1440, height: 900 })
    await settleShell(page)
    await open.press('Enter')
    await page.locator(`.item-page[data-item-id="${item.id}"]`).waitFor()
    expect((await read()).items!.find(row => row.id === item.id)).toEqual(item)
    expect((await read()).tasks.map(row => row.id)).toEqual([sessionId])
    const reader = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', hasTouch: true })
    reader.setDefaultTimeout(10_000)
    const readerId = await fullScopeBrowser(reader, host, owner, '只读操作')
    await openAgentHome(reader)
    await reader.setViewportSize({ width: 820, height: 1024 })
    await settleShell(reader)
    await openHomeMore(reader.locator('.agents-home'))
    const tabletFollow = reader.getByRole('button', { name: '起草跟进', exact: true })
    await tabletFollow.waitFor()
    for (const control of [
      tabletFollow,
      reader.getByRole('searchbox', { name: '查找 Agent', exact: true }),
      reader.getByRole('button', { name: '全部 Agent · 9', exact: true }),
    ]) {
      await reachable(control)
      expect(await control.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44)
    }
    // In a narrow touch sidebar a timestamp used to leave room only for the shared prefix of the Agent's name.
    const contact = agentRow(reader, agent.id)
    const tabletMenu = agentsNav(reader).getByRole('button', { name: '更多操作：专业 Reviewer', exact: true })
    await reachable(tabletMenu)
    const title = contact.locator('.unified-im-title')
    const clock = contact.locator('.unified-im-time')
    await clock.waitFor()
    const [nameBox, timeBox, menuBox] = await Promise.all([title.boundingBox(), clock.boundingBox(), tabletMenu.boundingBox()])
    expect(nameBox!.width).toBeGreaterThanOrEqual(78)
    expect(timeBox!.y + timeBox!.height).toBeLessThanOrEqual(menuBox!.y)
    expect(Math.min(menuBox!.width, menuBox!.height)).toBeGreaterThanOrEqual(44)
    await tabletMenu.tap()
    await reader.getByRole('menu', { name: '专业 Reviewer 的操作', exact: true }).waitFor()
    await reader.keyboard.press('Escape')
    await expect.poll(() => tabletMenu.evaluate(el => el === document.activeElement)).toBe(true)
    await tabletFollow.tap()
    const tabletInput = reader.locator('main.workspace .composer-input [role="textbox"]:visible').first()
    await expect.poll(() => promptValue(tabletInput)).toBe(followText)
    await settleShell(reader)
    expect(await tabletInput.evaluate(el => el === document.activeElement)).toBe(false)
    await reader.setViewportSize({ width: 1440, height: 900 })
    await owner.json(`devices/${readerId}`, { method: 'PATCH', body: { scopes: ['view'] } })
    await reader.reload()
    await connected(reader)
    await showSidebarSpace(reader, 'Agent 与聊天室')
    await agentsNav(reader).getByRole('button', { name: '更多操作：专业 Reviewer', exact: true }).press('Enter')
    expect(await reader.getByRole('button', { name: '起草跟进' }).count()).toBe(0)
    const readOnlyMenu = reader.getByRole('menu', { name: '专业 Reviewer 的操作', exact: true })
    await readOnlyMenu.getByRole('menuitem', { name: '设置', exact: true }).waitFor()
    expect(await readOnlyMenu.getByRole('menuitem', { name: '删除 Agent', exact: true }).count()).toBe(0)
    await reader.close()
    // Tightening this test device's data scope removes both the open item and its retained overview suggestion.
    expect((await owner.confirmed('devices/' + deviceId, { method: 'PATCH', body: { dataScope: 'work' } })).status).toBe(200)
    await expect.poll(() => page.locator('.agent-follow').count()).toBe(0)
    await expect.poll(() => page.getByText(item.title, { exact: true }).count()).toBe(0)
    expect(await page.locator('.agents-home [data-agent-overview-draft]').count()).toBe(0)
    expect((await read()).items!.find(row => row.id === item.id)).toEqual(item)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('reviews a weekday template directly from chat without scheduling or sending until explicit confirmation', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    await fullScopeBrowser(page, host, owner, '模板定时')
    await openAgentHome(page)
    await page.locator('[data-onboard-template="standup"]:visible').click()
    await page.getByRole('button', { name: '创建并开始对话', exact: true }).click()
    const open = page.locator('[data-opening-schedule]')
    await open.waitFor()
    const read = () => owner.json<AppSnapshot>('snapshot')
    expect((await read()).automations).toEqual([])
    const editor = page.getByRole('textbox', { name: '给每日简报发消息', exact: true })
    await editor.fill('保留这一条草稿')
    expect(await open.innerText()).toContain('09:00')
    expect(await page.locator('.agent-opening-turn .agent-opening-action').count()).toBeLessThanOrEqual(3)
    await page.mouse.move(0, 0)
    await page.screenshot({ path: OUT + '/standup-opening.png' })
    await open.press('Enter')
    const form = page.getByRole('form', { name: '新建定时任务' })
    const name = form.getByLabel('名称')
    await expect.poll(() => name.inputValue()).toBe('工作日晨报')
    expect(await form.getByLabel('每次的输入').inputValue()).toContain('今日重点')
    expect(await form.getByLabel('几点').inputValue()).toBe('09:00')
    expect(await form.getByRole('radio', { name: '工作日' }).getAttribute('aria-checked')).toBe('true')
    await name.press('Enter')
    await form.getByText('模板建议 · 尚未启用', { exact: true }).waitFor()
    expect((await read()).automations).toEqual([])
    await form.getByLabel('几点').fill('09:45')
    const setLanguage = (language: string) =>
      page.evaluate(locale => {
        Object.defineProperty(navigator, 'languages', { configurable: true, get: () => [locale] })
        window.dispatchEvent(new Event('languagechange'))
      }, language)
    for (const [width, height] of [
      [320, 700],
      [390, 844],
      [768, 1024],
      [1440, 900],
    ] as const) {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      await noHorizontalOverflow(page)
      await expect.poll(() => form.getByLabel('几点').inputValue()).toBe('09:45')
      const choices = form.getByRole('radiogroup', { name: '重复' }).getByRole('radio')
      expect(await choices.count()).toBe(4)
      for (const radio of await choices.all()) {
        await reachable(radio)
        expect(
          await radio.evaluate(button => {
            const bounds = button.getBoundingClientRect()
            const frame = button.closest('form')!.getBoundingClientRect()
            const label = button.querySelector('.ui-segmented-label')!
            return (
              bounds.left >= frame.left
              && bounds.right <= frame.right
              && bounds.width >= 44
              && (window.innerWidth >= 768 || bounds.height >= 44)
              && label.scrollWidth <= label.clientWidth + 1
            )
          }),
        ).toBe(true)
      }
      if (width === 320) {
        await setLanguage('en-US')
        const english = page.getByRole('form', { name: 'New scheduled task', exact: true })
        await english.waitFor()
        const intervals = english.getByRole('radiogroup', { name: 'Repeat', exact: true })
        await expect.poll(() => intervals.getByRole('radio').count()).toBe(4)
        for (const radio of await intervals.getByRole('radio').all()) {
          await reachable(radio)
          expect(
            await radio.evaluate(button => {
              const label = button.querySelector('.ui-segmented-label')
              const frame = button.getBoundingClientRect()
              return !!label && label.clientWidth + 1 >= label.scrollWidth && frame.width >= 44 && frame.height >= 44
            }),
          ).toBe(true)
        }
        await noHorizontalOverflow(page)
        expect(await english.getByLabel('Time of day').inputValue()).toBe('09:45')
        await page.screenshot({ path: OUT + '/weekday-english-320.png', animations: 'disabled' })
        await setLanguage('zh-CN')
        await expect.poll(() => form.getByLabel('几点').inputValue()).toBe('09:45')
      }
      expect(await form.innerText()).not.toContain('的时间 的时间')
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: OUT + '/standup-form-' + width + '-' + colorScheme + '.png' })
      }
    }
    await form.getByRole('button', { name: '取消', exact: true }).click()
    const newButton = page.getByRole('button', { name: '新建定时', exact: true })
    await expect.poll(() => newButton.evaluate(el => el === document.activeElement)).toBe(true)
    expect((await read()).automations).toEqual([])
    await page.getByRole('button', { name: '关闭资料', exact: true }).click()
    expect(await promptValue(editor)).toBe('保留这一条草稿')
    await open.click()
    await expect.poll(() => form.getByLabel('几点').inputValue()).toBe('09:00')
    await form.getByLabel('几点').fill('10:45')
    // Lose a real successful response. A second submission would create another schedule.
    const requests: string[] = []
    await page.route('**/link/api/automations', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      requests.push(String(route.request().postDataJSON().requestId))
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      if (requests.length === 1) return route.abort('timedout')
      return route.fulfill({ response })
    })
    await form.getByRole('button', { name: '创建并启用', exact: true }).click()
    await form.getByText('结果未知', { exact: true }).waitFor()
    expect(await form.getByRole('button', { name: '创建并启用', exact: true }).count()).toBe(0)
    expect(await form.locator('button[type="submit"]:enabled').count()).toBe(0)
    expect(await form.getByLabel('名称').isDisabled()).toBe(true)
    await form.getByRole('button', { name: '放弃等待', exact: true }).click()
    const abandon = page.getByRole('dialog', { name: '放弃等待保存结果？' })
    await abandon.getByRole('button', { name: '取消', exact: true }).click()
    await form.getByRole('button', { name: '重试同一请求', exact: true }).click()
    await form.waitFor({ state: 'hidden' })
    expect(requests).toHaveLength(2)
    expect(requests[0]).toBe(requests[1])
    await expect
      .poll(async () => (await read()).automations)
      .toMatchObject([{ name: '工作日晨报', enabled: true, schedule: { kind: 'weekdays', time: '10:45' } }])
    await page.getByRole('button', { name: '关闭资料', exact: true }).click()
    await expect.poll(() => open.count()).toBe(0)
    expect((await read()).tasks).toHaveLength(0)
    expect(await promptValue(editor)).toBe('保留这一条草稿')
  } finally {
    await browser.close()
    await host.close()
  }
})

it('shows in-message loading and keeps the personal Agent composer rock-steady through first-send handoff', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '值班交接',
        description: '把这一班发生的事、处理到哪一步和留给下一班的事写成一页交接',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: 'agents-fixture', model: 'fixture' },
        skills: [],
        canConsultAgents: true,
        canConsultLocalAgents: true,
      },
    })
    await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: '架构师', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
    })

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' })
    const page = await context.newPage()
    await fullScopeBrowser(page, host, owner, '首条发送稳定态')

    let releaseStart: (() => void) | undefined
    const startHeld = new Promise<void>(resolve => {
      releaseStart = resolve
    })
    let startIntercepted = false
    let releaseDetail: (() => void) | undefined
    let detailReleased = false
    const detailHeld = new Promise<void>(resolve => {
      releaseDetail = () => {
        detailReleased = true
        resolve()
      }
    })
    let detailIntercepted = false
    await page.route('**/link/api/tasks', async route => {
      if (route.request().method() === 'POST' && !startIntercepted) {
        startIntercepted = true
        await startHeld
      }
      await route.continue()
    })
    await page.route(/\/link\/api\/tasks\/[^/?]+(?:\/history)?(?:\?.*)?$/u, async route => {
      if (route.request().method() === 'GET' && !detailReleased) {
        detailIntercepted = true
        await detailHeld
      }
      await route.continue()
    })

    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await agentsNav(page).locator(`[data-agent-id="${agent.id}"]`).click()
    const input = page.getByRole('textbox', { name: '给值班交接发消息', exact: true })
    await input.waitFor()
    await input.fill('你好呀')
    await input.press('Meta+Enter')

    // Stage 1: in-flight POST /tasks on AgentChat — loading appears in the message area at the top; composer stays steady.
    const sending = page.locator('.sending-message').filter({ visible: true })
    await sending.getByText('你好呀', { exact: true }).waitFor()
    await sending.locator('.sending-message-reply').getByText('在准备', { exact: true }).waitFor()
    const inFlight = await page.evaluate(() => {
      const bubble = document.querySelector<HTMLElement>('.sending-message .user-bubble')!
      const composer = document.querySelector<HTMLElement>('.agent-chat-composer .composer')!
      const modelChip = composer.querySelector<HTMLElement>('.model-picker')
      const viewSwitch = document.querySelector<HTMLElement>('#session-navigation [aria-label="全局看板"]')!
      const leadToggleEl = document.querySelector<HTMLElement>('.titlebar-lead button[aria-label="收起侧栏"]')
      const paneSidebarToggle = document.querySelectorAll('.workbench-pane-controls button[aria-label="收起侧栏"]').length
      const leadRect = leadToggleEl?.getBoundingClientRect()
      const leadClickable = Boolean(
        leadToggleEl
        && leadRect
        && document.elementFromPoint(leadRect.x + leadRect.width / 2, leadRect.y + leadRect.height / 2)?.closest('button') === leadToggleEl,
      )
      return {
        bubbleTop: Math.round(bubble.getBoundingClientRect().top),
        readOnly: composer.getAttribute('data-variant'),
        peerBtn: composer.querySelectorAll('.composer-peer-trigger').length,
        controls: composer.querySelectorAll('.composer-control').length,
        modelText: modelChip?.textContent?.trim() ?? '',
        boardActionLeft: Math.round(viewSwitch.getBoundingClientRect().left),
        leadSidebarToggle: leadToggleEl ? 1 : 0,
        paneSidebarToggle,
        leadClickable,
      }
    })
    expect(inFlight.bubbleTop).toBeLessThan(160)
    expect(inFlight.readOnly).toBeNull()
    expect(inFlight.peerBtn).toBe(1)
    expect(inFlight.controls).toBeGreaterThanOrEqual(2)
    expect(inFlight.modelText).toContain('fixture')
    expect(inFlight.leadSidebarToggle).toBe(1)
    expect(inFlight.paneSidebarToggle).toBe(0)
    expect(inFlight.leadClickable).toBe(true)
    await page.screenshot({ path: `${OUT}/agent-first-send-in-flight-dark.png`, animations: 'disabled' })

    // Stage 2: POST /tasks settles -> ConversationView opens while GET /tasks/:id is still in flight.
    // No TranscriptSkeleton flash, no dashed lock, no vanished @peer/model/permission controls, and bubble stays at top.
    releaseStart?.()
    await expect.poll(() => detailIntercepted, { timeout: 10_000 }).toBe(true)
    await page.locator('.app-shell[data-entry="sessions"] main.workspace .composer').filter({ visible: true }).waitFor()
    await page.screenshot({ path: `${OUT}/agent-first-send-handoff-dark.png`, animations: 'disabled' })
    const handoff = await page.evaluate(() => {
      const bubble = document.querySelector<HTMLElement>('main.workspace .user-bubble')
      const skeleton = document.querySelectorAll('main.workspace .transcript-skeleton').length
      const composer = document.querySelector<HTMLElement>('main.workspace .composer')!
      const modelChip = composer.querySelector<HTMLElement>('.model-picker')
      const viewSwitch = document.querySelector<HTMLElement>('#session-navigation [aria-label="全局看板"]')!
      const leadSidebarToggle = document.querySelectorAll('.titlebar-lead button[aria-label="收起侧栏"]').length
      const paneSidebarToggle = document.querySelectorAll('.workbench-pane-controls button[aria-label="收起侧栏"]').length
      const topbar = document.querySelector<HTMLElement>('main.workspace .topbar.topbar-frame')
      const topbarActions = topbar?.querySelector<HTMLElement>('.topbar-actions')
      const tabs = topbar?.querySelector<HTMLElement>('.agent-view-switch')
      const views = document.querySelector<HTMLElement>('.titlebar .titlebar-views')
      const topbarRect = topbar?.getBoundingClientRect()
      const actionsRect = topbarActions?.getBoundingClientRect()
      const tabsRect = tabs?.getBoundingClientRect()
      const viewsRect = views?.getBoundingClientRect()
      return {
        bubbleTop: bubble ? Math.round(bubble.getBoundingClientRect().top) : -1,
        skeleton,
        readOnly: composer.getAttribute('data-variant'),
        peerBtn: composer.querySelectorAll('.composer-peer-trigger').length,
        controls: composer.querySelectorAll('.composer-control').length,
        modelText: modelChip?.textContent?.trim() ?? '',
        boardActionLeft: Math.round(viewSwitch.getBoundingClientRect().left),
        leadSidebarToggle,
        paneSidebarToggle,
        topbarHeight: topbarRect ? Math.round(topbarRect.height) : -1,
        actionsMidY: actionsRect ? Math.round(actionsRect.top + actionsRect.height / 2) : -1,
        tabsMidY: tabsRect ? Math.round(tabsRect.top + tabsRect.height / 2) : -1,
        viewsMidY: viewsRect ? Math.round(viewsRect.top + viewsRect.height / 2) : -1,
      }
    })
    expect(handoff.skeleton).toBe(0)
    expect(Math.abs(handoff.bubbleTop - inFlight.bubbleTop)).toBeLessThanOrEqual(8)
    expect(handoff.readOnly).toBeNull()
    expect(handoff.peerBtn).toBe(1)
    expect(handoff.controls).toBeGreaterThanOrEqual(2)
    expect(Math.abs(handoff.topbarHeight - 52)).toBeLessThanOrEqual(2)
    expect(Math.abs(handoff.actionsMidY - handoff.viewsMidY)).toBeLessThanOrEqual(3)
    expect(Math.abs(handoff.tabsMidY - handoff.viewsMidY)).toBeLessThanOrEqual(3)
    expect(handoff.modelText).toBe(inFlight.modelText)
    expect(handoff.leadSidebarToggle).toBe(1)
    expect(handoff.paneSidebarToggle).toBe(0)
    expect(handoff.boardActionLeft).toBe(inFlight.boardActionLeft)

    // Stage 3: GET /tasks/:id completes and the real reply arrives.
    releaseDetail?.()
    await page.locator('.transcript').getByText('已收到。', { exact: true }).waitFor({ timeout: 10_000 })
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('collapses and expands the 我的 Agent 置顶 dock and persists across reload on desktop and phone', async () => {
  const host = await startTestHost({ hostName: '工作 Mac', plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const doc = await owner.json<{ id: string; revision: number }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '文档助手',
        description: '整理仓库文档',
        harnessId: 'standard',
        mode: 'agent',
        instructions: '',
        skills: [],
      },
    })
    const rev = await owner.json<{ id: string; revision: number }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '专业 Reviewer',
        description: '审阅代码与方案',
        harnessId: 'standard',
        mode: 'agent',
        instructions: '',
        skills: [],
      },
    })
    await owner.json(`custom-agents/${doc.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: doc.revision, pinned: true },
    })
    await owner.json(`custom-agents/${rev.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: rev.revision, pinned: true },
    })

    await mkdir(OUT, { recursive: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '置顶折叠桌面')
    await place(page, '我的 Agent').click()

    const pinsSection = agentsNav(page).locator('.unified-pins-section')
    const toggleBtn = pinsSection.locator('.unified-pins-head-btn')
    await toggleBtn.waitFor()
    expect(await toggleBtn.getAttribute('aria-expanded')).toBe('true')
    await expect.poll(() => pinsSection.locator('.unified-pin-btn').count()).toBe(2)
    await page.screenshot({ path: `${OUT}/agent-pins-expanded-1440-dark.png`, animations: 'disabled' })

    // Collapse the pinned dock.
    await toggleBtn.click()
    await expect.poll(() => toggleBtn.getAttribute('aria-expanded')).toBe('false')
    expect(await pinsSection.getAttribute('data-folded')).toBe('')
    await expect.poll(() => pinsSection.locator('.ui-collapse').evaluate(el => Math.round(el.getBoundingClientRect().height))).toBe(0)
    await page.screenshot({ path: `${OUT}/agent-pins-collapsed-1440-dark.png`, animations: 'disabled' })

    // Reloading preserves the collapsed preference per host + device.
    await page.reload()
    await connected(page)
    // The list comes back as the one being browsed.
    await showSidebarSpace(page, 'Agent 与聊天室')
    await toggleBtn.waitFor()
    expect(await toggleBtn.getAttribute('aria-expanded')).toBe('false')
    expect(await pinsSection.getAttribute('data-folded')).toBe('')

    // Expanding restores the tiles smoothly.
    await toggleBtn.click()
    await expect.poll(() => toggleBtn.getAttribute('aria-expanded')).toBe('true')
    await expect
      .poll(() => pinsSection.locator('.ui-collapse').evaluate(el => Math.round(el.getBoundingClientRect().height)))
      .toBeGreaterThan(40)
    await context.close()

    // Phone layout (390px light, touch): full-width 44px header button folds and unfolds without horizontal overflow.
    const phone = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      colorScheme: 'light',
      reducedMotion: 'reduce',
    })
    const narrow = await phone.newPage()
    narrow.setDefaultTimeout(15_000)
    await fullScopeBrowser(narrow, host, owner, '置顶折叠手机')
    await narrow.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).click()
    const phonePins = narrow.locator('.unified-pins-section').filter({ visible: true }).first()
    const phoneToggle = phonePins.locator('.unified-pins-head-btn')
    await phoneToggle.waitFor()
    expect(await phoneToggle.evaluate(el => Math.round(el.getBoundingClientRect().height))).toBeGreaterThanOrEqual(44)
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/agent-pins-expanded-390-light.png`, animations: 'disabled' })
    await phoneToggle.click()
    await expect.poll(() => phoneToggle.getAttribute('aria-expanded')).toBe('false')
    await expect.poll(() => phonePins.locator('.ui-collapse').evaluate(el => Math.round(el.getBoundingClientRect().height))).toBe(0)
    await noHorizontalOverflow(narrow)
    await narrow.screenshot({ path: `${OUT}/agent-pins-collapsed-390-light.png`, animations: 'disabled' })
    await phone.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('scales 置顶 columns as the sidebar widens and supports drag-and-drop & keyboard reordering across reloads', async () => {
  const host = await startTestHost({ hostName: '工作 Mac', plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const names = ['甲一', '乙二', '丙三', '丁四', '戊五', '己六']
    for (const name of names) {
      const created = await owner.json<{ id: string; revision: number }>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          description: `${name}助手`,
          harnessId: 'standard',
          mode: 'agent',
          instructions: '',
          skills: [],
        },
      })
      await owner.json(`custom-agents/${created.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: created.revision, pinned: true },
      })
    }

    await mkdir(OUT, { recursive: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await fullScopeBrowser(page, host, owner, '置顶调宽与拖拽')
    await place(page, '我的 Agent').click()

    const pinsSection = agentsNav(page).locator('.unified-pins-section')
    const grid = pinsSection.locator('.unified-pins-grid')
    await grid.waitFor()
    // The rail takes 50px of the 264px sidebar, so the dock has room for 3 columns, each tile at least 56px wide. It shows
    // the first 3 pins and the toggle for all 6.
    const sidebar = page.locator('#session-navigation')
    const widthOf = async (locator: Locator) => Math.round((await locator.boundingBox())!.width)
    const narrowestPin = () =>
      grid.locator('.unified-pin-btn').evaluateAll(pins => Math.min(...pins.map(pin => pin.getBoundingClientRect().width)))
    await settleShell(page)
    expect(await widthOf(sidebar)).toBe(264)
    expect(await widthOf(page.locator('.work-rail'))).toBe(50)
    await expect.poll(() => grid.getAttribute('data-cols')).toBe('3')
    await expect.poll(() => grid.locator('.unified-pin-btn').count()).toBe(3)
    expect(await narrowestPin()).toBeGreaterThanOrEqual(56)
    await pinsSection.locator('.unified-pins-toggle').waitFor({ state: 'visible' })
    const expandPins = pinsSection.locator('.unified-pins-toggle')
    expect(await expandPins.getAttribute('aria-expanded')).toBe('false')
    await expandPins.press('Enter')
    await expect.poll(() => grid.locator('.unified-pin-btn').count()).toBe(6)
    expect(await expandPins.getAttribute('aria-expanded')).toBe('true')
    await expandPins.press('Space')
    await expect.poll(() => grid.locator('.unified-pin-btn').count()).toBe(3)
    expect(await expandPins.getAttribute('aria-expanded')).toBe('false')
    await expandPins.blur()
    await page.screenshot({ path: `${OUT}/agent-pins-sidebar-default-light.png`, animations: 'disabled' })

    // Drag the sidebar handle wider: 5 columns at 394px, then 6 at 444px, which puts all 6 pins on one row and removes the
    // overflow toggle.
    const sidebarHandle = page.getByRole('separator', { name: '调整侧栏宽度', exact: true })
    const widen = async (by: number) => {
      const box = (await sidebarHandle.boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2 + by, box.y + box.height / 2, { steps: 6 })
      await page.mouse.up()
    }
    await widen(130)
    await expect.poll(() => widthOf(sidebar)).toBe(394)
    await expect.poll(() => grid.getAttribute('data-cols')).toBe('5')
    await expect.poll(() => grid.locator('.unified-pin-btn').count()).toBe(5)
    expect(await narrowestPin()).toBeGreaterThanOrEqual(56)
    await pinsSection.locator('.unified-pins-toggle').waitFor({ state: 'visible' })

    await widen(50)
    await expect.poll(() => widthOf(sidebar)).toBe(444)
    await expect.poll(() => grid.getAttribute('data-cols')).toBe('6')
    await expect.poll(() => grid.locator('.unified-pin-btn').count()).toBe(6)
    expect(await narrowestPin()).toBeGreaterThanOrEqual(56)
    await expect.poll(() => pinsSection.locator('.unified-pins-toggle').count()).toBe(0)
    await page.screenshot({ path: `${OUT}/agent-pins-sidebar-wide-light.png`, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${OUT}/agent-pins-sidebar-wide-dark.png`, animations: 'disabled' })
    await page.emulateMedia({ colorScheme: 'light' })

    const pinLabels = () => grid.locator('.unified-pin-label').allTextContents()
    const chatRows = () => agentsNav(page).locator('.unified-chats-section .unified-im-title').allTextContents()
    expect(await pinLabels()).toEqual(names)
    const timeline = await chatRows()
    expect(timeline).toEqual(expect.arrayContaining(names))

    // Drag the 6th pin (`己六`) onto the 1st pin (`甲一`) and verify instant reorder without falsely opening `己六`.
    const fromBox = (await grid.locator('.unified-pin-btn').nth(5).boundingBox())!
    const toBox = (await grid.locator('.unified-pin-btn').nth(0).boundingBox())!
    await page.mouse.move(fromBox.x + fromBox.width / 2, fromBox.y + fromBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(toBox.x + toBox.width / 2, toBox.y + toBox.height / 2, { steps: 8 })
    await page.mouse.up()

    const expectedAfterDrag = ['己六', '甲一', '乙二', '丙三', '丁四', '戊五']
    await expect.poll(pinLabels).toEqual(expectedAfterDrag)
    await page.screenshot({ path: `${OUT}/agent-pins-reordered-light.png`, animations: 'disabled' })

    // Realistic slow left-to-right drag across multiple slots must never lose pointer capture or auto-cancel.
    const slowFrom = (await grid.locator('.unified-pin-btn').nth(0).boundingBox())!
    const slowTo = (await grid.locator('.unified-pin-btn').nth(3).boundingBox())!
    await page.mouse.move(slowFrom.x + slowFrom.width / 2, slowFrom.y + slowFrom.height / 2)
    await page.mouse.down()
    for (let step = 1; step <= 8; step += 1) {
      const nextX = slowFrom.x + slowFrom.width / 2 + ((slowTo.x - slowFrom.x) * step) / 8
      await page.mouse.move(nextX, slowFrom.y + slowFrom.height / 2)
      await page.waitForTimeout(20)
    }
    expect(await page.locator('.unified-pin-drag-ghost').count()).toBe(1)
    await page.mouse.up()
    const expectedAfterRightDrag = ['甲一', '乙二', '丙三', '己六', '丁四', '戊五']
    await expect.poll(pinLabels).toEqual(expectedAfterRightDrag)

    // Reloading preserves the dragged pin order.
    await page.reload()
    await connected(page)
    await showSidebarSpace(page, 'Agent 与聊天室')
    await grid.waitFor()
    await expect.poll(pinLabels).toEqual(expectedAfterRightDrag)

    // Keyboard reorder: Alt+ArrowRight moves focused first pin (`甲一`) one slot right.
    const firstPin = grid.locator('.unified-pin-btn').nth(0)
    await firstPin.focus()
    await page.keyboard.press('Alt+ArrowRight')
    await expect.poll(pinLabels).toEqual(['乙二', '甲一', '丙三', '己六', '丁四', '戊五'])
    await pinsSection.getByRole('button', { name: '撤销排序' }).click()
    await expect.poll(pinLabels).toEqual(expectedAfterRightDrag)
    await firstPin.hover()
    await page.mouse.down()
    await page.mouse.move(slowTo.x + slowTo.width / 2, slowTo.y + slowTo.height / 2)
    await page.locator('.unified-pin-drag-ghost').waitFor()
    await page.keyboard.press('Escape')
    await page.mouse.up()
    await expect.poll(pinLabels).toEqual(expectedAfterRightDrag)
    expect(await page.locator('.unified-pin-drag-ghost').count()).toBe(0)
    expect(await chatRows()).toEqual(timeline)

    // The shortcut indicates the same conversation, while only its original row gets a selected surface.
    await firstPin.click()
    await page.mouse.move(800, 550)
    const original = agentsNav(page).locator('.unified-im-row').filter({ hasText: '甲一' })
    await expect.poll(() => original.getAttribute('aria-current')).toBe('page')
    await expect.poll(() => original.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgb(255, 255, 255)')
    const avatar = firstPin.locator('.unified-pin-avatar-wrap')
    expect(await widthOf(avatar)).toBe(32)
    expect(await avatar.evaluate(node => getComputedStyle(node).boxShadow)).not.toBe('none')
    expect(await firstPin.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
    await page.getByRole('textbox', { name: '给甲一发消息', exact: true }).click()
    expect(await avatar.evaluate(node => getComputedStyle(node).boxShadow)).not.toBe('none')
    await page.screenshot({ path: `${OUT}/agent-pins-selected-light.png`, animations: 'disabled' })
    // Re-pin from the lower list with an overflowing dock. The previous sequence stays in place.
    await widen(-180)
    await expect.poll(() => widthOf(sidebar)).toBe(264)
    await original.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
    await expect.poll(pinLabels).toEqual(['乙二', '丙三', '己六'])
    await original.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
    await expect.poll(pinLabels).toEqual(['乙二', '丙三', '己六', '丁四', '戊五', '甲一'])
    expect(await original.count()).toBe(1)

    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps Code on stage while quick chat uses the fixed private chat and separate peer drafts', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ demo: false, hostName: '工作 Mac', plugins: [fixture], providerId: 'agents-fixture' })
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1560, height: 920 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8500)
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const folder = join(host.root, '交付工作台')
    await mkdir(folder)
    const added = await owner.addFolders({ paths: [folder], name: '交付工作台' })
    const { workspace } = (await added.json()) as { workspace: WorkspaceInfo }
    const create = (name: string, canDispatchCode = false) =>
      owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          mode: 'agent',
          harnessId: 'standard',
          canDispatchCode,
          skills: [],
          instructions: '核对重试逻辑。',
        },
      })
    const first = await create('阿澈', true)
    const second = await create('小满')
    const { sessionId: code } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '检查断线后的重试策略', workspaceId: workspace.id, mode: 'agent' },
    })
    const detail = (id: string) => owner.json<TaskDetail>('tasks/' + id)
    await expect.poll(async () => (await detail(code)).summary.status).toBe('idle')
    const device = await fullScopeBrowser(page, host, owner, '同屏私聊验收')
    await openSession(page, code)
    const editor = page.locator('main.workspace .cm-content:visible').first()
    const draft = '待补充离线回执测试'
    await editor.fill(draft)
    await expect.poll(() => promptValue(editor)).toBe(draft)
    const launch = page.getByRole('button', { name: '同事快聊', exact: true })
    await launch.click()
    const pane = page.locator('.quick-chat')
    const select = async (name: string) => {
      await pane.getByRole('button', { name, exact: true }).click()
      return pane.getByRole('textbox', { name: '给' + name + '发消息' })
    }
    const held = '这一句只留给小满'
    await (await select(second.name)).fill(held)
    const input = await select(first.name)
    expect(await input.inputValue()).toBe('')
    const prompt = '回执不明确时，应该保留原请求号吗？'
    await input.fill(prompt)
    const chats = async () => (await owner.json<AppSnapshot>('snapshot')).agentChats
    await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true })
    expect((await chats())?.[first.id]?.state).toBe('empty')
    await input.press('Enter')
    await pane.getByText('已收到。', { exact: true }).first().waitFor()
    const current = (await chats())?.[first.id]
    if (current?.state !== 'ready') throw new Error('Expected the fixed private chat')
    expect((await detail(current.sessionId)).messages.some(m => m.role === 'user' && m.text === prompt)).toBe(true)
    const acknowledged = async () => {
      const turn = (await detail(current.sessionId)).summary.runId
      return page.evaluate(
        ({ device, eventId }) => {
          const ledger = localStorage.getItem('latch.notif-ledger.' + location.origin + '.' + device)
          return !!ledger && JSON.parse(ledger).readIds.includes(eventId)
        },
        { device, eventId: 'rdy:' + current.sessionId + ':' + turn },
      )
    }
    await expect.poll(acknowledged).toBe(true)
    expect((await chats())?.[second.id]?.state).toBe('empty')
    expect(await (await select(second.name)).inputValue()).toBe(held)
    const follow = await select(first.name)
    const more = '请再核对长期离线的边界。'
    await follow.fill(more)
    await pane.getByRole('button', { name: '发送快聊消息', exact: true }).click()
    await expect.poll(async () => (await detail(current.sessionId)).messages.some(m => m.role === 'user' && m.text === more)).toBe(true)
    await expect.poll(() => pane.getByText('已收到。', { exact: true }).count()).toBe(2)
    await expect.poll(acknowledged).toBe(true)
    await expect
      .poll(() => page.locator('.attention-toast-content[data-attention-kind="completed"]:visible').filter({ hasText: first.name }).count())
      .toBe(0)
    expect(await pane.locator('.qc-author time').count()).toBeGreaterThan(0)
    expect(await promptValue(editor)).toBe(draft)
    await pane.getByRole('button', { name: '摘录到项目', exact: true }).last().click()
    const dialog = page.getByRole('dialog').last()
    await expect.poll(() => dialog.getByRole('textbox', { name: '核对摘录' }).inputValue()).toBe('已收到。')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await pane.getByRole('textbox').focus()
    await page.mouse.move(0, 0)
    const checkFormAlignment = async (target: Page, withDispatch = true) => {
      const scope = target.locator('.quick-chat')
      const field = await scope.locator('.qc-form textarea').boundingBox()
      const send = await scope.getByRole('button', { name: '发送快聊消息', exact: true }).boundingBox()
      if (!field || !send) throw new Error('Expected quick-chat form controls to have layout boxes')
      const fieldCenter = field.y + field.height / 2
      const sendCenter = send.y + send.height / 2
      expect(Math.abs(sendCenter - fieldCenter)).toBeLessThanOrEqual(0.5)
      if (withDispatch) {
        const dispatch = await scope.getByRole('button', { name: '派活', exact: true }).boundingBox()
        if (!dispatch) throw new Error('Expected quick-chat dispatch button to have layout box')
        expect(Math.abs(dispatch.y + dispatch.height / 2 - fieldCenter)).toBeLessThanOrEqual(0.5)
        expect(field.x + field.width).toBeLessThanOrEqual(dispatch.x + 0.5)
        expect(dispatch.x + dispatch.width).toBeLessThanOrEqual(send.x + 0.5)
      } else {
        expect(field.x + field.width).toBeLessThanOrEqual(send.x + 0.5)
      }
      return field.height
    }
    for (const width of [1560, 820, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 920 })
      await settleShell(page)
      await pane.getByText(more, { exact: true }).waitFor()
      await noHorizontalOverflow(page, pane)
      await checkFormAlignment(page)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({
          path: join(OUT, 'quick-chat-' + width + '-' + colorScheme + '.png'),
          animations: 'disabled',
          caret: 'hide',
        })
      }
    }
    await page.setViewportSize({ width: 1560, height: 920 })
    await settleShell(page)
    const singleHeight = await checkFormAlignment(page)
    const box = pane.locator('.qc-form textarea')
    for (const lines of [3, 8]) {
      await box.fill(Array.from({ length: lines }, (_, index) => `第 ${index + 1} 行`).join('\n'))
      const grown = await box.boundingBox()
      const footer = await pane.locator('.qc-footer').boundingBox()
      const dispatchBox = await pane.getByRole('button', { name: '派活', exact: true }).boundingBox()
      const sendBox = await pane.getByRole('button', { name: '发送快聊消息', exact: true }).boundingBox()
      if (!grown || !footer || !dispatchBox || !sendBox) throw new Error('Expected multi-line quick-chat controls to have layout boxes')
      expect(grown.height).toBeGreaterThan(singleHeight)
      if (lines === 8) expect(grown.height).toBeLessThanOrEqual(124.5)
      const bottomLineCenter = grown.y + grown.height - singleHeight / 2
      expect(Math.abs(dispatchBox.y + dispatchBox.height / 2 - bottomLineCenter)).toBeLessThanOrEqual(0.5)
      expect(Math.abs(sendBox.y + sendBox.height / 2 - bottomLineCenter)).toBeLessThanOrEqual(0.5)
      expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(footer.y + footer.height + 0.5)
    }
    await box.fill('')

    // Peer without canDispatchCode (no 派活 button) also keeps send centred on the field.
    await select(second.name)
    await checkFormAlignment(page, false)
    await select(first.name)

    // Large text customisation (--lh-ui-para: 24px) shifts single-line height and keeps controls centred automatically.
    const baseCustomization = (await owner.json<AppSnapshot>('snapshot')).customization!
    const customized = await owner.json<{ revision: number }>('customization', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        baseRevision: baseCustomization.revision,
        doc: { schema: 1, appearance: { textSize: 'large' } },
      },
    })
    await expect.poll(async () => (await box.boundingBox())?.height).toBeGreaterThan(singleHeight)
    await checkFormAlignment(page)
    await owner.json('customization/reset', {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: customized.revision },
    })
    await expect.poll(async () => (await box.boundingBox())?.height).toBe(singleHeight)

    const touch = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', reducedMotion: 'reduce', hasTouch: true })
    try {
      touch.setDefaultTimeout(8500)
      await fullScopeBrowser(touch, host, owner, '触屏快聊验收')
      await openSession(touch, code)
      await touch.getByRole('button', { name: '同事快聊', exact: true }).click()
      const touchHeight = await checkFormAlignment(touch)
      expect(touchHeight).toBeGreaterThanOrEqual(44)
    } finally {
      await touch.close()
    }
    await pane.getByRole('textbox').press('Escape')
    await pane.waitFor({ state: 'hidden' })
    expect(await promptValue(editor)).toBe(draft)
    await launch.click()
    expect(await (await select(second.name)).inputValue()).toBe(held)
    await pane.getByRole('button', { name: '打开主对话', exact: true }).first().click()
    await pane.waitFor({ state: 'hidden' })
    await expect.poll(() => promptValue(page.getByRole('textbox', { name: '给' + second.name + '发消息', exact: true }))).toBe(held)
  } finally {
    await browser.close()
    await host.close()
  }
}, 45000)
