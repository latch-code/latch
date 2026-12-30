import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromium, type Browser, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type {
  AppSnapshot,
  Automation,
  BoardGroup,
  CustomAgent,
  TaskDetail,
  TaskSummary,
  WorkItemAnswer,
  WorkspaceInfo,
} from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { latchEnv } from '@latch-code/host/env'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, settleShell } from './helpers/layout.ts'
import { stillMotion } from './helpers/visual.ts'
import { switchView } from './helpers/workbench.ts'

const OUT = 'test-results/board'
type Column = 'todo' | BoardGroup
const GROUPS: readonly Column[] = ['todo', 'attention', 'running', 'deliver', 'done']
const LABELS: Record<Column, string> = { todo: '未开始', attention: '需要你', running: '进行中', deliver: '可交付', done: '已结束' }

/** The 「对话 | 看板」 switch in the title row (or the phone's heading): the one way onto the board. */
async function openBoard(page: Page): Promise<void> {
  await switchView(page, 'board')
  await page.locator('.work-board').waitFor()
}

const board = (page: Page) => page.locator('.work-board')
const column = (page: Page, group: Column) => board(page).getByRole('region', { name: LABELS[group], exact: true })
const card = (page: Page, id: string) => board(page).locator(`.work-board-card[data-work-session="${id}"]`)

async function shot(page: Page, name: string, width: number, theme: 'light' | 'dark') {
  await page.setViewportSize({ width, height: width < 768 ? 844 : 900 })
  await page.emulateMedia({ colorScheme: theme })
  await page.evaluate(() => document.fonts.ready)
  await settleShell(page)
  await noHorizontalOverflow(page)
  await page.screenshot({ path: `${OUT}/${name}--${theme}--${width}.png`, animations: 'disabled', caret: 'hide' })
}

/** Each column's box, left to right as the page draws them. */
async function cells(page: Page) {
  return page.locator('.work-board-columns > *').evaluateAll(items =>
    items.map(item => {
      const box = item.getBoundingClientRect()
      return { name: item.getAttribute('aria-label'), x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width) }
    }),
  )
}

/** Rows of cells, top to bottom, each left to right: how the board is laid out at this width. */
async function rows(page: Page): Promise<number[]> {
  const boxes = await cells(page)
  const tops = [...new Set(boxes.map(box => box.y))].toSorted((a, b) => a - b)
  return tops.map(top => boxes.filter(box => box.y === top).length)
}

// A local scripted model that asks to write one file: an ordinary R1 request, answered on the card.
const boardPlugin: HarnessPlugin = {
  id: 'board-states',
  name: '看板状态',
  version: '1',
  description: 'Local scripted provider only.',
  activate(context) {
    context.registerProvider({
      id: 'board-model',
      name: '本地看板模型',
      model: 'fixture',
      async *stream({ messages }) {
        if (messages.at(-1)?.role !== 'tool') {
          yield { type: 'text', text: '需要写入配置。' }
          yield {
            type: 'tool-call',
            call: { id: randomUUID(), name: 'write_file', arguments: { path: 'settings.ts', content: 'export const keep = true\n' } },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield { type: 'text', text: '已写入。' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}

it('lays the Host’s groups out as a board that reflows by its own width, and works its cards', async () => {
  const host = await startTestHost({
    uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web'),
    demo: false,
    plugins: [boardPlugin],
    providerId: 'board-model',
    hostName: '看板电脑',
  })
  let browser: Browser | undefined
  try {
    await mkdir(OUT, { recursive: true })
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', { body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT] } })
    // Mounting Latch's MCP servers keeps a background run within the level a schedule may use.
    await owner.confirmedJson('agents', {
      body: { id: 'fake-agent', name: 'Fake Agent', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
    })
    const repo = join(host.root, 'release')
    await mkdir(repo)
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: repo, stdio: 'pipe' })
    git('init', '-q', '-b', 'main')
    await writeFile(join(repo, 'tracked.txt'), 'committed\n')
    git('add', '.')
    git('commit', '-q', '-m', 'first')
    const notes = join(host.root, 'notes')
    await mkdir(notes)
    await writeFile(join(notes, 'settings.ts'), 'export const keep = false\n')
    await owner.addFolders({ name: '发版仓库', paths: [repo] })
    await owner.addFolders({ name: '笔记', paths: [notes] })
    const { workspaces } = await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')
    const repoProject = workspaces.find(item => item.name === '发版仓库')!
    const notesProject = workspaces.find(item => item.name === '笔记')!

    // Devices connect first: a confirmation waits while an external Harness runs.
    browser = await chromium.launch(browserLaunchOptions())
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    await enrollBrowser(page, host, { name: '看板设备', scopes: ['admin'] })
    const devices = (await owner.json<{ devices: Array<{ id: string; name: string }> }>('devices')).devices
    await owner.confirmedJson(`devices/${devices.find(item => item.name === '看板设备')!.id}`, {
      method: 'PATCH',
      body: { dataScope: 'all' },
    })
    const workContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const work = await workContext.newPage()
    work.setDefaultTimeout(20_000)
    await enrollBrowser(work, host, { name: '工作设备', scopes: ['view', 'run', 'approve:standard'], dataScope: 'work' })
    const phoneContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
      isMobile: true,
      hasTouch: true,
    })
    await stillMotion(phoneContext)
    const phone = await phoneContext.newPage()
    phone.setDefaultTimeout(20_000)
    await enrollBrowser(phone, host, { name: '看板手机', scopes: ['view', 'run'] })
    const start = async (prompt: string, workspaceId: string, extra: object = { mode: 'agent', harnessId: 'fake' }) =>
      (await owner.confirmedJson<{ sessionId: string }>('tasks', { body: { prompt, requestId: randomUUID(), workspaceId, ...extra } }))
        .sessionId
    const summaryOf = async (id: string) => (await owner.json<AppSnapshot>('snapshot')).tasks.find(task => task.id === id)
    const groupOf = async (id: string) => (await summaryOf(id))?.board?.group
    const done1 = await start('echo 整理发布说明', notesProject.id)
    const done2 = await start('echo 解释注册顺序', notesProject.id)
    await expect.poll(() => groupOf(done2), { timeout: 20_000 }).toBe('done')
    const delivered = await start('shell-edit 加上健康检查', repoProject.id)
    await expect.poll(() => groupOf(delivered), { timeout: 20_000 }).toBe('deliver')
    const failed = await start('crash 升级依赖', notesProject.id)
    const asking = await start('elicit 选一个发布日期', notesProject.id)
    const stuck = await start('unknownhang 清理远端分支', notesProject.id)
    const running = await start('hang 重写设置页', notesProject.id)
    const approval = await start('保存配置', notesProject.id, { model: { providerId: 'board-model', model: 'fixture' } })
    await expect.poll(() => groupOf(failed), { timeout: 20_000 }).toBe('attention')
    await expect.poll(async () => (await summaryOf(asking))?.board?.reason, { timeout: 20_000 }).toBe('question')
    await expect.poll(async () => (await summaryOf(stuck))?.board?.reason, { timeout: 20_000 }).toBe('unrecognized')
    await expect.poll(async () => (await summaryOf(approval))?.board?.reason, { timeout: 20_000 }).toBe('approval')
    await expect.poll(() => groupOf(running), { timeout: 20_000 }).toBe('running')
    // A scheduled run of one of 我的 Agent: a card, and private, so a 「work」 device never sees it or counts it.
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '巡检',
        description: '每天看一眼',
        harnessId: 'fake-agent',
        mode: 'agent',
        defaultProjectId: notesProject.id,
      },
    })
    const schedule = await owner.json<Automation>('automations', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '早间巡检',
        customAgentId: agent.id,
        projectId: notesProject.id,
        prompt: 'hang 巡检',
        schedule: { kind: 'daily', time: '08:00' },
        enabled: false,
        notify: false,
      },
    })
    await owner.json(`automations/${schedule.id}/run`, { method: 'POST', body: { requestId: randomUUID() } })
    let scheduled: TaskSummary | undefined
    await expect
      .poll(
        async () => {
          scheduled = (await owner.json<AppSnapshot>('snapshot')).tasks.find(task => task.automationId === schedule.id)
          return scheduled?.board?.card
        },
        { timeout: 20_000 },
      )
      .toBe(true)
    await owner.json(`tasks/${done1}`, { method: 'PATCH', body: { tags: ['发版', '文档'], priority: 'high' } })
    await owner.json(`tasks/${done2}`, { method: 'PATCH', body: { priority: 'low' } })

    await page.reload()
    await connected(page)
    await openBoard(page)

    // Every card stands in the column of the Host's group, and nothing else is a card.
    const snapshot = await owner.json<AppSnapshot>('snapshot')
    for (const task of snapshot.tasks.filter(item => item.board?.card)) {
      const where = column(page, task.board!.group).locator(`.work-board-card[data-work-session="${task.id}"]`)
      await where.waitFor()
    }
    expect(await board(page).locator('.work-board-card').count()).toBe(snapshot.tasks.filter(item => item.board?.card).length)
    for (const group of GROUPS) {
      const count = snapshot.tasks.filter(task => task.board?.card && task.board.group === group).length
      expect(await column(page, group).locator('.work-board-column-head').textContent()).toContain(String(count))
    }
    // A quiet column is still present and labeled.
    const columnFill = (group: Column) => column(page, group).evaluate(el => getComputedStyle(el).backgroundColor)
    expect(await column(page, 'todo').getAttribute('data-empty')).toBe('')
    expect(await column(page, 'attention').getAttribute('data-empty')).toBeNull()
    expect(await columnFill('todo')).toBe('rgba(0, 0, 0, 0)')
    // Priority first within a column: 高 above the rest of 已结束.
    const doneOrder = await column(page, 'done')
      .locator('.work-board-card')
      .evaluateAll(items => items.map(item => item.getAttribute('data-work-session')))
    expect(doneOrder.indexOf(done1)).toBe(0)
    expect(doneOrder.at(-1)).toBe(done2)
    await card(page, scheduled!.id).getByText('定时 早间巡检').waitFor()
    await card(page, failed)
      .getByText(/^失败/u)
      .waitFor()
    // The board has the stage to itself: the list stays beside it, and where the input would be there is the board.
    const covers = (x: number, y: number) =>
      page.evaluate(([px, py]) => !!document.elementFromPoint(px!, py!)?.closest('.work-board'), [x, y] as const)
    expect(await covers(120, 400)).toBe(false)
    expect(await page.locator('#session-navigation').isVisible()).toBe(true)
    expect(await covers(720, 850)).toBe(true)
    await shot(page, 'board', 1440, 'light')
    expect(await columnFill('attention')).not.toBe(await columnFill('todo'))
    await shot(page, 'board', 1440, 'dark')
    // Dark monochrome keeps both columns on the same canvas. Hover lifts the entire card, including its footer.
    expect(await columnFill('attention')).toBe(await columnFill('todo'))
    const ordinaryCard = card(page, done1)
    const mainButton = ordinaryCard.locator('.work-board-card-main')
    const cardFill = () => ordinaryCard.evaluate(el => getComputedStyle(el).backgroundColor)
    expect(await cardFill()).toBe('rgb(30, 30, 30)')
    await mainButton.hover()
    await expect.poll(cardFill).toBe('rgb(34, 34, 34)')
    expect(await mainButton.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
    await page.mouse.move(0, 0)

    // Reflow by the board's own width: five in a row, 3 + 2, 2 + 2 + 1, then the narrow list. Order never changes, and
    // an empty 未开始 keeps its cell.
    for (const [width, expected] of [
      [1600, [5]],
      [1440, [5]],
      [1360, [3, 2]],
      [1100, [3, 2]],
      [900, [3, 2]],
      [600, [2, 2, 1]],
    ] as const) {
      await page.setViewportSize({ width, height: 900 })
      await expect.poll(() => rows(page)).toEqual(expected)
      expect((await cells(page)).map(item => item.name)).toEqual(GROUPS.map(group => LABELS[group]))
      for (const item of await cells(page)) expect(item.width).toBeGreaterThanOrEqual(expected.length === 1 ? 204 : 240)
    }
    // Beside either rail the title row belongs to the page: its computer starts where the board does, in reach of the
    // pointer, and no view switch stands in it.
    for (const width of [768, 900, 1023, 1100, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      await settleShell(page)
      const starts = await page.evaluate(() =>
        ['.titlebar .titlebar-board-computer', '.board-surface'].map(selector =>
          Math.round(document.querySelector(selector)!.getBoundingClientRect().left),
        ),
      )
      expect(starts[0]).toBe(starts[1])
      expect(starts[1]).toBeGreaterThanOrEqual(60)
      await page.locator('.titlebar .titlebar-board-computer button').first().click({ trial: true })
      expect(await page.locator('.shell-view-switch').count()).toBe(0)
    }
    await page.mouse.move(0, 0)
    await page.setViewportSize({ width: 900, height: 900 })
    await shot(page, 'board-3x2', 900, 'light')
    await shot(page, 'board-3x2', 900, 'dark')
    await page.setViewportSize({ width: 400, height: 844 })
    await board(page).locator('.work-board-phone').waitFor()
    // A short board keeps every cell at least 180px tall and scrolls as a whole; each cell still scrolls its own cards.
    await page.setViewportSize({ width: 900, height: 400 })
    await page.locator('.work-board-columns').waitFor()
    for (const cell of await page.locator('.work-board-column').all())
      expect((await cell.boundingBox())!.height).toBeGreaterThanOrEqual(180)
    expect(
      await board(page)
        .locator('.work-board-body')
        .evaluate(body => body.scrollHeight > body.clientHeight),
    ).toBe(true)
    await page.setViewportSize({ width: 1440, height: 900 })

    // A project beside the board leaves it for that project's start page, and its heading for the project list.
    const beside = page.locator('#session-navigation')
    await beside.getByRole('button', { name: '在 发版仓库 中新建会话', exact: true }).click()
    await board(page).waitFor({ state: 'hidden' })
    await page.locator('.workbench-home').waitFor()
    await switchView(page, 'board')
    await beside.locator('.project-browser-link').click()
    const projects = page.getByRole('dialog').first()
    await projects.waitFor()
    await board(page).waitFor({ state: 'hidden' })
    await page.keyboard.press('Escape')
    await projects.waitFor({ state: 'hidden' })
    await switchView(page, 'board')
    await page.locator('.work-board-columns').waitFor()
    await page.reload()
    await connected(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await board(page).waitFor()

    // The first ordinary request is answered on its card.
    await openBoard(work)
    const ordinary = card(work, approval).locator('.approval-panel[data-file-review]')
    await ordinary.getByText('写入文件 settings.ts', { exact: true }).waitFor()
    await ordinary.locator('.approval-preview .argument-list').getByText('settings.ts', { exact: true }).waitFor()
    expect(await ordinary.locator('.diff-view').count()).toBe(0)
    await expect.poll(() => ordinary.getByRole('button', { name: '允许', exact: true }).isEnabled()).toBe(true)
    await shot(work, 'ordinary-file-work-scope', 1440, 'light')
    await shot(work, 'ordinary-file-work-scope', 1440, 'dark')
    const decision = card(page, approval)
    await decision.locator('.approval-panel').waitFor()
    await expect.poll(() => decision.locator('.approval-panel[data-arming]').count()).toBe(0)
    await decision.getByRole('button', { name: '允许', exact: true }).click()
    await expect.poll(() => readFile(join(notes, 'settings.ts'), 'utf8'), { timeout: 20_000 }).toContain('keep = true')
    await expect.poll(() => groupOf(approval), { timeout: 20_000 }).not.toBe('attention')

    // A card opens its session in 对话; back on the board the card is marked and in view.
    await card(page, done2).locator('.work-board-card-main').click()
    await page.locator('main.workspace .topbar').getByText('echo 解释注册顺序').first().waitFor()
    expect(await covers(720, 400)).toBe(false)
    await openBoard(page)
    await expect.poll(() => card(page, done2).getAttribute('data-marked')).toBe('')
    expect(await card(page, done2).isVisible()).toBe(true)

    // Priority and tags from the card's menu (its ⋯; a right click opens the same menu).
    await card(page, running).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '高', exact: true }).click()
    await expect.poll(async () => (await summaryOf(running))?.priority).toBe('high')
    await card(page, running).getByRole('img', { name: '优先级高' }).waitFor()
    await card(page, running).hover()
    await card(page, running)
      .getByRole('button', { name: /^更多操作/u })
      .click()
    await page.getByRole('menuitem', { name: '标签…', exact: true }).click()
    // The session menu's own tag dialog: tags typed one after another or picked from other sessions, saved at once.
    const tags = page.getByRole('dialog', { name: '标签' })
    const field = tags.getByRole('textbox', { name: '新标签' })
    await field.fill('设置页')
    await field.press('Enter')
    await expect.poll(() => field.inputValue()).toBe('')
    await field.fill('前端')
    await field.press('Enter')
    await tags.getByRole('button', { name: '发版', exact: true }).click()
    await shot(page, 'board-tags', 1440, 'light')
    await shot(page, 'board-tags', 1440, 'dark')
    await tags.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(async () => (await summaryOf(running))?.tags).toEqual(['设置页', '前端', '发版'])
    await tags.waitFor({ state: 'hidden' })
    await card(page, running).getByText('设置页', { exact: true }).waitFor()

    // Filters: by tag, remembered on this device.
    await board(page)
      .getByRole('button', { name: /^标签/u })
      .click()
    await page.getByRole('checkbox', { name: '发版' }).check()
    await page.keyboard.press('Escape')
    await expect.poll(() => board(page).locator('.work-board-card').count()).toBe(2)
    expect(await column(page, 'done').locator('.work-board-column-head').textContent()).toMatch(/1 \/ \d/u)
    await board(page).getByRole('button', { name: '常用筛选' }).click()
    await page.getByRole('menuitem', { name: '保存当前筛选…' }).click()
    const saveFilters = page.getByRole('dialog', { name: '保存到此设备' })
    await saveFilters.getByRole('textbox').fill('我的发版任务')
    await saveFilters.getByRole('button', { name: '保存', exact: true }).click()
    await saveFilters.waitFor({ state: 'hidden' })
    await page.reload()
    await connected(page)
    await expect.poll(() => board(page).locator('.work-board-card').count()).toBe(2)
    await board(page)
      .getByRole('button', { name: /^项目/u })
      .click()
    await page.getByRole('checkbox', { name: '发版仓库', exact: true }).check()
    await page.keyboard.press('Escape')
    await expect.poll(() => board(page).locator('.work-board-card').count()).toBe(0)
    await board(page).getByText('没有符合筛选条件的卡片', { exact: true }).waitFor()
    const clear = board(page).getByRole('button', { name: '清除筛选', exact: true })
    expect(await clear.count()).toBe(1)
    await clear.click()
    await expect.poll(() => board(page).locator('.work-board-card').count()).toBeGreaterThan(2)
    expect(await board(page).getByText('没有符合筛选条件的卡片', { exact: true }).count()).toBe(0)

    await board(page).getByRole('button', { name: '常用筛选' }).click()
    await page.getByRole('menuitem', { name: '我的发版任务' }).getByText('2 项', { exact: true }).waitFor()
    await page.screenshot({ path: `${OUT}/saved-filters.png`, animations: 'disabled' })
    await page.getByRole('menuitem', { name: '我的发版任务' }).click()
    await expect.poll(() => board(page).locator('.work-board-card').count()).toBe(2)
    await board(page).locator('.work-board-chip-remove').click()

    // The list: every session by group, the same menu, a state filter.
    await board(page).getByRole('radio', { name: '表', exact: true }).click()
    await board(page).locator('.work-board-table').waitFor()
    await shot(page, 'list', 1440, 'light')
    await shot(page, 'list', 1440, 'dark')
    const viewSwitch = board(page).getByRole('radiogroup', { name: '看法', exact: true })
    expect(await viewSwitch.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(13, 13, 13)')
    await expect
      .poll(() => viewSwitch.getByRole('radio', { name: '表', checked: true }).evaluate(el => getComputedStyle(el).backgroundColor))
      .toBe('rgb(30, 30, 30)')
    await board(page)
      .getByRole('button', { name: /^已结束/u })
      .click()
    const ended = (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.board?.card && task.board.group === 'done')
    await expect.poll(() => board(page).locator('.work-board-row').count()).toBe(ended.length)
    await board(page).getByRole('radio', { name: '板', exact: true }).click()

    // 新建 with a session open behind the board: a new session starts, the open one gets nothing, the board stays.
    const before = (await owner.json<TaskDetail>(`tasks/${done2}`)).messages.length
    await board(page).getByRole('button', { name: '新建', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '新建' })
    await dialog.locator('.composer-input [role="textbox"]').fill('echo 从看板开始')
    await shot(page, 'board-new', 1440, 'light')
    await shot(page, 'board-new', 1440, 'dark')
    await dialog.getByRole('button', { name: '发送', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    let fresh: TaskSummary | undefined
    await expect
      .poll(async () => {
        fresh = (await owner.json<AppSnapshot>('snapshot')).tasks.find(task => task.title.includes('从看板开始'))
        return fresh?.id
      })
      .toBeTruthy()
    await expect.poll(() => card(page, fresh!.id).getAttribute('data-marked')).toBe('')
    expect((await owner.json<TaskDetail>(`tasks/${done2}`)).messages.length).toBe(before)
    await board(page).waitFor()

    // A device that may not read private sessions: no card, no count, no filter choice for them. The session just
    // started finishes on its own time and each device hears of it on its own stream: the counts are the Host's once it
    // has settled, and the other device's page reaches them.
    await openBoard(work)
    await expect.poll(async () => (await summaryOf(fresh!.id))?.status, { timeout: 20_000 }).toBe('idle')
    const ownerCards = (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.board?.card)
    await card(work, running).getByText('设置页', { exact: true }).waitFor()
    expect(await card(work, scheduled!.id).count()).toBe(0)
    const visible = ownerCards.filter(task => !task.agent)
    await expect.poll(() => board(work).locator('.work-board-card').count()).toBe(visible.length)
    for (const group of GROUPS) {
      const count = visible.filter(task => task.board!.group === group).length
      await expect
        .poll(() => column(work, group).locator('.work-board-column-head').textContent())
        .toMatch(new RegExp(`${LABELS[group]}${count}$`, 'u'))
    }
    await board(work)
      .getByRole('button', { name: /^谁在做/u })
      .click()
    expect(await work.getByRole('checkbox', { name: '巡检' }).count()).toBe(0)
    await work.keyboard.press('Escape')
    // A failed run opened (and its unknown results checked) on another device leaves 需要你 here; 失败 stays red on the card.
    const failedPlace = (await summaryOf(failed))!.board!
    expect(failedPlace.group).toBe('attention')
    await owner.json(`tasks/${failed}/attend`, { method: 'POST', body: { settle: failedPlace.settle, opened: true, checked: true } })
    await expect.poll(async () => (await summaryOf(failed))?.board?.group).not.toBe('attention')
    const settled = card(work, failed)
    await expect.poll(() => settled.evaluate(item => item.closest('section')?.getAttribute('data-group'))).not.toBe('attention')
    await settled
      .locator('.work-board-card-state[data-tone="failed"]')
      .getByText(/^失败/u)
      .waitFor()
    await workContext.close()

    // A run the Host says has gone quiet: no fixture Harness goes silent within a test, so the Host's snapshot is
    // answered once with that one fact changed, which is all the board reads.
    await page.route('**/link/api/snapshot', async route => {
      const response = await fetchUnconditional(route)
      const body = (await response.json()) as AppSnapshot
      const quiet = new Date(Date.now() - 4 * 60_000).toISOString()
      for (const task of body.tasks)
        if (task.id === running && task.live) {
          task.live = { ...task.live, silent: true, lastEventAt: quiet }
        }
      await fulfillModifiedJson(route, response, body)
    })
    await page.reload()
    await connected(page)
    await column(page, 'running').locator(`.work-board-card[data-work-session="${running}"]`).waitFor()
    expect(await column(page, 'attention').locator(`[data-work-session="${running}"]`).count()).toBe(0)
    await shot(page, 'board-silent', 1440, 'light')
    await shot(page, 'board-silent', 1440, 'dark')
    await page.unroute('**/link/api/snapshot')

    // Phone: one list under a state filter, 需要你 first.
    await openBoard(phone)
    const states = board(phone).getByRole('group', { name: '状态' })
    await expect.poll(async () => states.getByRole('button', { pressed: true }).textContent()).toMatch(/^需要你/u)
    await board(phone).getByRole('list', { name: '需要你' }).locator(`[data-work-session="${asking}"]`).waitFor()
    await shot(phone, 'phone', 390, 'light')
    await shot(phone, 'phone', 390, 'dark')
    await states.getByRole('button', { name: /^进行中/u }).click()
    await board(phone).getByRole('list', { name: '进行中' }).locator(`[data-work-session="${running}"]`).waitFor()
    await phoneContext.close()
  } finally {
    await browser?.close()
    await host.close()
  }
})

/** What a card's column is too narrow for: a part standing past its card, or a button whose words are cut. */
async function squeezed(page: Page): Promise<string[]> {
  return page.locator('.work-board-card').evaluateAll(cards =>
    cards.flatMap(card => {
      const edge = card.getBoundingClientRect()
      return [...card.querySelectorAll<HTMLElement>('*')].flatMap(node => {
        const box = node.getBoundingClientRect()
        if (!box.width || !node.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return []
        const name = `${node.className} ${node.textContent?.slice(0, 24)}`
        const scrolled = node.parentElement?.closest('pre, [class*="diff"], [class*="code"]')
        const past = !scrolled && (box.right > edge.right + 1 || box.left < edge.left - 1)
        const cut = node.matches('button.ui-button') && node.scrollWidth > node.clientWidth + 1
        return past || cut ? [`${past ? 'past' : 'cut'}: ${name}`] : []
      })
    }),
  )
}

it('keeps five filled columns side by side at the usual window with the list open', async () => {
  const host = await startTestHost({
    uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web'),
    demo: false,
    plugins: [boardPlugin],
    providerId: 'board-model',
    hostName: '看板电脑',
  })
  let browser: Browser | undefined
  try {
    await mkdir(OUT, { recursive: true })
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', { body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT] } })
    browser = await chromium.launch(browserLaunchOptions())
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    await enrollBrowser(page, host, { name: '看板设备', scopes: ['admin'] })
    const repos = ['发版仓库', '结算服务', '支付网关与对账平台']
    for (const [index, name] of repos.entries()) {
      const folder = join(host.root, `repo-${index}`)
      await mkdir(folder)
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: folder, stdio: 'pipe' })
      git('init', '-q', '-b', index === 2 ? 'feature/reconcile-refunds' : 'main')
      await writeFile(join(folder, 'tracked.txt'), 'committed\n')
      await writeFile(join(folder, 'settings.ts'), 'export const keep = false\n')
      git('add', '.')
      git('commit', '-q', '-m', 'first')
      await owner.addFolders({ name, paths: [folder] })
    }
    const { workspaces } = await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')
    const [release, billing, gateway] = repos.map(name => workspaces.find(item => item.name === name)!.id) as [string, string, string]
    const start = async (prompt: string, workspaceId: string, extra: object = { mode: 'agent', harnessId: 'fake' }) =>
      (await owner.confirmedJson<{ sessionId: string }>('tasks', { body: { prompt, requestId: randomUUID(), workspaceId, ...extra } }))
        .sessionId
    const keep = (title: string, prompt: string, projectId: string, extra: object = {}) =>
      owner.json<WorkItemAnswer>('work/items', {
        method: 'POST',
        body: { requestId: randomUUID(), title, prompt, projectId, harnessId: 'fake', ...extra },
      })
    const groupOf = async (id: string) => (await owner.json<AppSnapshot>('snapshot')).tasks.find(task => task.id === id)?.board?.group
    const becomes = (id: string, group: BoardGroup) => expect.poll(() => groupOf(id), { timeout: 30_000 }).toBe(group)

    await keep('整理发布说明', 'echo 整理发布说明', release)
    await keep('把退款对账从每日批处理改为逐笔核对，并补上断点续跑与失败重试的说明', 'echo 逐笔核对', gateway, {
      priority: 'high',
      tags: ['对账', '迁移'],
    })
    await keep('给 README 加一节安装步骤', 'echo 安装步骤', billing, { priority: 'low' })
    const finished = [
      await start('echo 解释插件的注册顺序', release),
      await start('echo 核对本月账单里金额为零的条目，并说明每一条的来源与处理办法', billing),
      await start('echo 列出过期的特性开关', gateway),
    ]
    for (const id of finished) await becomes(id, 'done')
    await owner.json(`tasks/${finished[0]!}`, { method: 'PATCH', body: { tags: ['发版', '文档'], priority: 'high' } })
    const changed = [
      await start('shell-edit 加上健康检查', release),
      await start('shell-edit 为结算回调补上签名校验和重放保护，并更新接口文档', billing),
      await start('shell-edit 收敛重复的重试逻辑', gateway),
    ]
    for (const id of changed) await becomes(id, 'deliver')
    const asking = [
      await start('elicit 选一个发布日期', release),
      await start('crash 升级依赖', billing),
      await start('保存配置', gateway, { model: { providerId: 'board-model', model: 'fixture' } }),
    ]
    for (const id of asking) await becomes(id, 'attention')
    const waiting = (await keep('确认支付网关的灰度比例与回滚窗口', 'elicit 确认灰度比例', gateway)).item
    await owner.json(`work/items/${waiting.id}/start`, {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: waiting.revision },
    })
    const busy = [
      await start('hang 重写设置页', release),
      await start('hang 把历史对账数据按商户和月份重新归档，完成后给出每个商户的条数', billing),
      await start('hang 迁移旧的回调地址', gateway),
    ]
    for (const id of busy) await becomes(id, 'running')
    await expect
      .poll(async () => (await owner.json<AppSnapshot>('snapshot')).items?.find(item => item.id === waiting.id)?.board.group, {
        timeout: 30_000,
      })
      .toBe('attention')

    await page.reload()
    await connected(page)
    await openBoard(page)
    const seen = async (name: string, width: number, height: number, expected: number[]) => {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      await expect.poll(() => rows(page)).toEqual(expected)
      await noHorizontalOverflow(page, board(page))
      // Every group holds several cards, and each is drawn before it is measured.
      for (const group of GROUPS) {
        const cards = column(page, group).locator('.work-board-card')
        expect(await cards.count()).toBeGreaterThanOrEqual(3)
        for (const one of await cards.all()) await one.scrollIntoViewIfNeeded()
        expect(await squeezed(page)).toEqual([])
        await column(page, group)
          .locator('.work-board-cards')
          .evaluate(list => list.scrollTo(0, 0))
      }
      await board(page)
        .locator('.work-board-body')
        .evaluate(body => body.scrollTo(0, 0))
      await page.mouse.move(0, 0)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await settleShell(page)
        await page.screenshot({ path: `${OUT}/filled-${name}-${colorScheme}.png`, animations: 'disabled', caret: 'hide' })
      }
      return (await cells(page)).map(item => item.width)
    }
    const widths = {
      open: await seen('1440x900-list-open', 1440, 900, [5]),
      small: await seen('1024x560', 1024, 560, [2, 2, 1]),
      tablet: await seen('768x1024', 768, 1024, [2, 2, 1]),
    }
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    const shut = await seen('1440x900-list-shut', 1440, 900, [5])
    await writeFile(`${OUT}/filled.json`, `${JSON.stringify({ ...widths, shut }, null, 2)}\n`)
  } finally {
    await browser?.close()
    await host.close()
  }
})
