import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { latchEnv } from '@latch-code/host/env'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { closeSettings, openSection, openSettings, showShelvesWhole, showTooltip, tooltipText } from './helpers/layout.ts'

const OUT = 'test-results/sidebar-rows'
const LONG_MODEL = 'a-very-long-model-identifier-from-a-model-service-2026-11-11-preview'

/** Titles share a starting line and a status lane, even as the shortcuts appear. */
describe('sidebar rows', () => {
  let host: TestHost
  let browser: Browser
  let realId = ''

  const now = () => new Date().toISOString()
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
  const base = { updatedAt: ago(3_600_000), harnessId: 'standard', mode: 'agent' as const }
  const fakes = () => [
    {
      ...base,
      id: 'command',
      title: '跑测试的会话',
      status: 'running',
      model: 'deepseek-chat',
      live: { runId: 'r1', activity: 'command', since: ago(1000), runStartedAt: ago(42_000), lastEventAt: now() },
    },
    {
      ...base,
      id: 'routed',
      title: '经服务的会话',
      harnessId: 'codex',
      status: 'running',
      model: 'gpt-5.5',
      modelRoute: { providerId: 'moonshot', model: 'kimi-k2.5' },
      live: { runId: 'r2', activity: 'model', since: ago(1000), runStartedAt: ago(4000), lastEventAt: now() },
    },
    {
      ...base,
      id: 'approval',
      title: '等批准的会话',
      harnessId: 'claude-agent',
      status: 'waiting-approval',
      cwd: '/Users/me/secret-place',
      model: 'claude-sonnet-5-5',
    },
    { ...base, id: 'asking', title: '有问题的会话', harnessId: 'opencode', status: 'running', pendingQuestions: 2 },
    { ...base, id: 'failed', title: '失败的会话', harnessId: 'qwen', status: 'failed', model: 'qwen3-coder' },
    { ...base, id: 'read', title: '已读的会话', status: 'idle', model: 'deepseek-chat', branch: 'main' },
    { ...base, id: 'unread', title: '有新内容的会话', status: 'idle', model: 'deepseek-chat', updatedAt: now() },
    { ...base, id: 'returning', title: '等待交回的会话', status: 'idle' },
    { ...base, id: 'unreported', title: '还没报告模型的会话', harnessId: 'qwen', status: 'idle' },
    { ...base, id: 'long', title: '模型名很长的会话，包含完整的服务与实验分支名称', status: 'idle', model: LONG_MODEL },
    {
      ...base,
      id: 'worktree',
      title: '调研 review 我们当前方案的可行性和性能表现',
      status: 'idle',
      worktree: { branch: 'latch/20261221-b71d-review-sidebar' },
    },
    { ...base, id: 'lead', title: '带成员的会话，标题同样很长需要在行尾截断', status: 'idle' },
    { ...base, id: 'member-a', title: '成员甲', status: 'idle', teamOf: { teamId: 'tem_rows', leadSessionId: 'lead' } },
    { ...base, id: 'member-b', title: '成员乙', status: 'idle', teamOf: { teamId: 'tem_rows', leadSessionId: 'lead' } },
  ]

  /** A project with dispatched tasks, the person's own sessions, a pinned one and one whose results nobody can vouch for. */
  const project = () => {
    const own = (id: string, title: string, board: object, extra: object = {}) => ({
      ...base,
      harnessId: 'codex',
      workspaceId: 'atlas',
      id,
      title,
      status: 'idle',
      board: { card: true, ...board },
      ...extra,
    })
    const item = (id: string, title: string, sessionId: string, board: object) => ({
      id,
      projectId: 'atlas',
      title,
      sessionIds: [sessionId],
      dispatchedSessionIds: [sessionId],
      revision: 1,
      board,
      createdAt: base.updatedAt,
      updatedAt: base.updatedAt,
    })
    const busy = { group: 'running' }
    const asks = { group: 'attention', reason: 'approval' }
    return {
      workspaces: [
        { id: 'atlas', name: 'atlas-workbench-with-a-long-name', path: '/work/atlas' },
        { id: 'beacon', name: 'beacon', path: '/work/beacon' },
      ],
      tasks: [
        own('work-run', '子任务甲', busy, { status: 'running', worktree: { branch: 'latch/20261221-rows' } }),
        own('work-ask', '子任务乙', asks, { status: 'waiting-approval' }),
        own('own-run', '把侧栏里的项目列表重画成每一行同高', busy, { status: 'running' }),
        own(
          'own-lost',
          '断开过的会话',
          { group: 'attention', reason: 'unknown' },
          { status: 'cancelled', runEnd: { unknownResultCount: 2 } },
        ),
        own('own-pin', '置顶的会话', { group: 'done' }, { pinned: true }),
        own('own-lead', '带成员的项目会话，标题很长', { group: 'done' }),
        own('own-member', '项目里的成员', { group: 'done' }, { teamOf: { teamId: 'tem_atlas', leadSessionId: 'own-lead' } }),
        own('beacon-read', '另一个项目的会话', { group: 'done' }, { workspaceId: 'beacon' }),
      ],
      items: [item('itm-run', '把任务画成一行，状态收进行尾', 'work-run', busy), item('itm-ask', '等批准的任务', 'work-ask', asks)],
    }
  }

  beforeAll(async () => {
    host = await startTestHost({ uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web'), hostName: '验收电脑' })
    browser = await chromium.launch({ ...browserLaunchOptions(), ignoreDefaultArgs: ['--hide-scrollbars'] })
    const owner = await host.enroll({ listener: 'unix' })
    realId = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: '选中的会话', mode: 'chat', requestId: randomUUID() },
      })
    ).sessionId
    for (let tries = 0; (await owner.json<TaskDetail>('tasks/' + realId)).summary.status !== 'idle'; tries++) {
      if (tries > 200) throw new Error('the demo reply did not settle')
      await new Promise(done => setTimeout(done, 50))
    }
    await owner.json('tasks/' + realId, { method: 'PATCH', body: { title: '选中的会话' } })
    await mkdir(OUT, { recursive: true })
  })

  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  async function open(width: number, height: number, colorScheme: 'light' | 'dark', attention = false, atlas = false): Promise<Page> {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', reducedMotion: 'reduce', colorScheme })
    context.setDefaultTimeout(15_000)
    const page = await context.newPage()
    await page.route('**/link/api/snapshot*', async route => {
      const response = await fetchUnconditional(route)
      const snapshot: AppSnapshot = await response.json()
      // Before the page has connected the Host answers with an error, which goes through as it is.
      if (!Array.isArray(snapshot.tasks)) return route.fulfill({ response })
      const added = atlas ? project() : undefined
      await fulfillModifiedJson(route, response, {
        ...snapshot,
        ...(added && {
          catalog: { ...snapshot.catalog!, workspaces: [...snapshot.catalog!.workspaces, ...added.workspaces] },
          items: [...(snapshot.items ?? []), ...added.items],
        }),
        ...(attention
          ? {
              approvals: [
                ...snapshot.approvals,
                {
                  sessionId: 'approval',
                  id: 'example-approval',
                  requestedAt: now(),
                  risk: 'R2',
                  toolName: 'run',
                  reason: 'sensitive fixture body',
                },
              ],
            }
          : {}),
        tasks: [
          ...snapshot.tasks,
          ...(added?.tasks ?? []),
          ...fakes().map(task =>
            attention && task.id === 'asking' ? { ...task, board: { group: 'attention', reason: 'question' } } : task,
          ),
        ],
        handoffs: [
          ...(snapshot.handoffs ?? []),
          {
            id: 'handoff-return',
            sourceSessionId: realId,
            targetSessionId: 'returning',
            status: 'started',
            returnScope: 'summary',
            updatedAt: now(),
          },
        ],
      })
    })
    await enrollBrowser(page, host, { name: `侧栏行 ${width} ${colorScheme}` })
    // The first visit sets this device's reading baseline; after a reload the session updated since is unread.
    await page.reload()
    await connected(page)
    // A dozen sessions on one shelf: these cases read rows past its first five, so the shelf is shown whole.
    await page.locator('.session-list button.session-more').waitFor()
    await showShelvesWhole(page)
    await page.locator('[data-task-id="read"]').waitFor()
    return page
  }

  const row = (page: Page, id: string) => page.locator(`.session-item:has(:is([data-task-id="${id}"], [data-work-item="${id}"]))`)
  /** Where a row, its line and its title stand, whole pixels, and whether the title is cut short. */
  const geometry = (item: Locator) =>
    item.evaluate(element => {
      const box = (selector: string) => {
        const { left, right, top, bottom } = element.querySelector(selector)!.getBoundingClientRect()
        return { left: Math.round(left), right: Math.round(right), top: Math.round(top), bottom: Math.round(bottom) }
      }
      const title = element.querySelector('.session-title')!
      const { left, right, top, bottom } = element.getBoundingClientRect()
      return {
        row: { left: Math.round(left), right: Math.round(right), top: Math.round(top), bottom: Math.round(bottom) },
        line: box('.session-line'),
        title: box('.session-title'),
        clipped: title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis',
      }
    })
  /** The row's visible end buttons that the pointer reaches at their centres, by class. */
  const reachable = (item: Locator) =>
    item.evaluate(element =>
      [...element.querySelectorAll<HTMLElement>('.session-actions button, .team-fold')]
        .filter(button => button.getClientRects().length > 0)
        .filter(button => {
          const { left, top, width, height } = button.getBoundingClientRect()
          return button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
        })
        .map(button => [...button.classList].find(name => name.startsWith('session-item-') || name === 'team-fold')!),
    )

  it.each(['light', 'dark'] as const)('keeps both spaces in reach across computers and folded projects in %s', async colorScheme => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 916 },
      deviceScaleFactor: 2,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
      colorScheme,
    })
    context.setDefaultTimeout(8000)
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '多电脑列表验收', dataScope: 'all', scopes: ['admin'] })
      const remote = 'desktop-test-remote'
      await page.addInitScript(hostId => {
        const local = { hostId: 'desktop-test-here', name: '本机', local: true, state: 'online' }
        // One time for both sessions: two readings of the clock can differ, and the newer session is listed first.
        const updatedAt = new Date().toISOString()
        const other = {
          hostId,
          name: 'devbox',
          managed: true,
          local: false,
          state: 'online',
          directoryVersion: 1,
          sessions: [
            {
              taskId: 'other-task',
              title: '检查构建产物',
              mark: 'codex',
              status: 'running',
              project: { id: 'ui', name: 'pc-studio' },
              updatedAt,
            },
            {
              taskId: 'other-idle',
              title: '更新测试环境',
              mark: 'codex',
              status: 'idle',
              project: { id: 'ui', name: 'pc-studio' },
              updatedAt,
            },
          ],
          agents: [{ id: 'design', name: '设计助手', status: 'running', available: true }],
        }
        Object.assign(window, {
          latchShell: {
            kind: 'electron',
            platform: 'darwin',
            devMode: false,
            computers: {
              list: async () => ({ computers: [local, other] }),
              add: async () => {},
              subscribe: (update: (next: unknown) => void) => {
                const offline = () => update({ computers: [local, { ...other, state: 'offline' }] })
                const rename = () => update({ computers: [local, { ...other, name: 'devbox-with-a-long-name' }] })
                const add = () =>
                  update({
                    computers: [
                      local,
                      other,
                      { ...other, hostId: 'third', name: 'another-development-computer-with-a-long-host-name', agents: [] },
                    ],
                  })
                window.addEventListener('fixture-offline', offline)
                window.addEventListener('fixture-rename', rename)
                window.addEventListener('fixture-add', add)
                return () => {
                  window.removeEventListener('fixture-offline', offline)
                  window.removeEventListener('fixture-rename', rename)
                  window.removeEventListener('fixture-add', add)
                }
              },
            },
          },
        })
      }, remote)
      await page.route('**/link/api/snapshot*', async route => {
        const response = await fetchUnconditional(route)
        const snapshot: AppSnapshot = await response.json()
        if (!snapshot.catalog) return route.fulfill({ response })
        const titles = [
          '修复侧栏滚动问题',
          'Review PR #125',
          'Mac 远程连接方案',
          '更新命令行工具',
          '整理项目文档',
          '切换电脑后保留长会话的阅读位置与输入框里的草稿',
          '检查构建配置',
          '评测流程优化',
          'Review Lark 文档',
        ]
        await fulfillModifiedJson(route, response, {
          ...snapshot,
          catalog: {
            ...snapshot.catalog,
            workspaces: [
              ...snapshot.catalog.workspaces,
              { id: 'latch', name: 'latch', path: '/work/latch' },
              { id: 'eval', name: 'agent_eval', path: '/work/eval' },
            ],
          },
          tasks: titles.map((title, i) => ({
            ...base,
            id: i === 0 ? realId : 'side-' + i,
            title,
            updatedAt: ago(1000 * (i + 1)),
            workspaceId: i < 7 ? 'latch' : 'eval',
            status: i === 0 ? 'running' : i === 2 ? 'waiting-approval' : 'idle',
            harnessId: i % 2 === 0 ? 'codex' : 'claude-agent',
          })),
        })
      })
      await page.reload()
      await connected(page)
      const side = page.locator('#session-navigation')
      const remoteRow = side.locator('[data-other-task="other-task"]')
      await remoteRow.waitFor()
      expect(await remoteRow.locator('.session-lead img').getAttribute('src')).toMatch(/codex/u)
      const work = side.locator('.sidebar-running')
      const code = side.getByRole('radio', { name: '项目与代码', exact: true })
      const chats = side.getByRole('radio', { name: 'Agent 与聊天室', exact: true })
      await expect.poll(() => work.getAttribute('aria-label')).toMatch(/Code 2.*Agent 1/u)
      expect(await code.getAttribute('aria-description')).toContain('2 个运行中')
      expect(await chats.getAttribute('aria-description')).toContain('1 个运行中')
      await page.mouse.move(800, 750)
      await side.screenshot({ path: `${OUT}/computers--${colorScheme}.png`, animations: 'disabled' })
      const local = row(page, 'side-1')
      expect(await local.locator('.session-lead img').getAttribute('src')).toMatch(/claude/u)
      // A saved, wider list gives the extra space to titles, including on another computer.
      const separator = page.getByRole('separator', { name: '调整侧栏宽度', exact: true })
      const widths = () => Promise.all([local, remoteRow].map(item => item.locator('.session-title').boundingBox()))
      const initial = await widths()
      const handle = (await separator.boundingBox())!
      const x = handle.x + handle.width / 2
      const y = handle.y + handle.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 102, y, { steps: 6 })
      await page.mouse.up()
      await expect.poll(() => separator.getAttribute('aria-valuenow')).toBe('366')
      await page.reload()
      await connected(page)
      await remoteRow.waitFor()
      await expect.poll(() => separator.getAttribute('aria-valuenow')).toBe('366')
      expect(await widths()).toEqual(initial.map(box => ({ ...box, width: box!.width + 102 })))
      await showShelvesWhole(page)
      expect((await geometry(row(page, 'side-5'))).clipped).toBe(true)
      await page.mouse.move(800, 750)
      await side.screenshot({ path: `${OUT}/computers-wide--${colorScheme}.png`, animations: 'disabled' })
      await separator.dblclick()
      await expect.poll(() => separator.getAttribute('aria-valuenow')).toBe('264')
      await local.hover()
      await local.locator('.session-item-pin').waitFor()
      await side.screenshot({ path: `${OUT}/computers-hover--${colorScheme}.png`, animations: 'disabled' })
      await remoteRow.hover()
      const remoteActions = remoteRow.locator('..').locator('.session-actions')
      await remoteActions.locator('.session-item-pin').waitFor()
      expect(await remoteActions.locator('.session-item-archive').count()).toBe(0)
      await chats.click()
      await side.locator('.sidebar-body[data-space="agents"]').waitFor()
      await page.mouse.move(800, 750)
      await side.screenshot({ path: `${OUT}/chats--${colorScheme}.png`, animations: 'disabled' })
      await code.click()
      await side.locator('.sidebar-body[data-space="code"]').waitFor()
      await side.locator('.local-computer-bar .device-fold').click()
      await work.press('Enter')
      const menu = page.getByRole('menu', { name: '查看运行中的会话' })
      await menu.waitFor()
      expect(await menu.getByRole('menuitem').count()).toBe(3)
      expect(await menu.getByRole('menuitem', { name: '修复侧栏滚动问题', exact: true }).count()).toBe(1)
      await expect.poll(() => menu.evaluate(element => element.closest(':popover-open')?.getAnimations().length ?? 0)).toBe(0)
      await page.screenshot({
        animations: 'disabled',
        path: `${OUT}/running--${colorScheme}.png`,
        clip: { x: 0, y: 0, width: 470, height: 916 },
      })
      await page.keyboard.press('Escape')
      await expect.poll(() => work.evaluate(button => button === document.activeElement)).toBe(true)
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-add')))
      await expect.poll(() => work.getAttribute('aria-label')).toMatch(/Code 3.*Agent 1/u)
      await work.click()
      const last = menu.getByRole('menuitem').filter({ hasText: 'another-development-computer' })
      expect
        .soft(await last.locator('.ui-menu-item-title').evaluate(node => node.clientWidth >= node.scrollWidth && node.clientWidth > 0))
        .toBe(true)
      expect.soft(await menu.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
      await page.keyboard.press('Escape')
      const scope = side.getByRole('button', { name: '电脑范围', exact: true })
      await scope.click()
      await page.getByRole('menuitemradio', { name: /another-development-computer/u }).click()
      await expect.poll(() => work.getAttribute('aria-label')).toMatch(/Code 1$/u)
      await scope.click()
      await page.getByRole('menuitemradio', { name: '全部', exact: true }).click()
      // A long name yields to the two tools and elides inside its own button, with its complete accessible name.
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-rename')))
      const choices = side.getByRole('group', { name: '电脑范围' })
      const remoteName = choices.getByRole('button', { name: 'devbox-with-a-long-name', exact: true })
      await remoteName.waitFor()
      expect(await choices.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
      expect(
        await remoteName
          .locator('span')
          .last()
          .evaluate(element => element.scrollWidth > element.clientWidth && getComputedStyle(element).textOverflow === 'ellipsis'),
      ).toBe(true)
      // At the minimum size the computer selector is a menu, with space for both tools and the fold.
      {
        const narrow = (await separator.boundingBox())!
        const nx = narrow.x + narrow.width / 2
        const ny = narrow.y + narrow.height / 2
        await page.mouse.move(nx, ny)
        await page.mouse.down()
        await page.mouse.move(nx - 100, ny, { steps: 6 })
        await page.mouse.up()
      }
      await scope.waitFor()
      await expect.poll(() => side.evaluate(element => Math.round(element.getBoundingClientRect().width))).toBe(220)
      const localName = side.locator('.local-computer-bar .device-name')
      expect(await localName.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
      const head = side.locator('.other-computer .device-head')
      const arrow = head.locator('.device-fold')
      const left = () => arrow.evaluate(element => element.getBoundingClientRect().left)
      await head.getByText('devbox-with-a-long-name', { exact: true }).waitFor()
      const before = await left()
      await head.hover()
      expect(await left()).toBe(before)
      await arrow.click()
      await expect.poll(() => arrow.getAttribute('aria-expanded')).toBe('false')
      await arrow.click()
      await page.mouse.move(800, 750)
      await side.screenshot({ path: `${OUT}/computers-narrow--${colorScheme}.png`, animations: 'disabled' })
      await scope.press('Enter')
      await page.getByRole('menuitemradio', { name: /devbox-with-a-long-name/u }).click()
      await expect.poll(() => work.getAttribute('aria-label')).toMatch(/Code 1.*Agent 1/u)
      await scope.click()
      await page.getByRole('menuitemradio', { name: '全部', exact: true }).click()
      await expect.poll(() => work.getAttribute('aria-label')).toMatch(/Code 2.*Agent 1/u)
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-offline')))
      await expect.poll(() => work.getAttribute('aria-label')).toMatch(/Code 1$/u)
      expect(await chats.locator('.space-running').count()).toBe(0)
      await page.mouse.move(800, 750)
      const state = head.locator('.device-state')
      await state.waitFor()
      expect(await state.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
      await side.screenshot({ path: `${OUT}/offline--${colorScheme}.png`, animations: 'disabled' })
      await work.click()
      await menu.getByRole('menuitem', { name: '修复侧栏滚动问题', exact: true }).click()
      // The stage opens the real conversation. Keep the user's fold just as a visit from search does.
      await page.locator('[data-message-id]').filter({ hasText: '选中的会话' }).first().waitFor()
      const fold = side.locator('.local-computer-bar .device-fold')
      expect(await fold.getAttribute('aria-expanded')).toBe('false')
      await fold.click()
      await page.locator('.session-item-main[data-task-id="' + realId + '"][aria-current="page"]').waitFor()
    } finally {
      await context.close()
    }
  })

  it('hands keyboard focus between the dispatch and session controls as a pin moves the row', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const sessionId = realId
      await page.route('**/link/api/snapshot*', async route => {
        const response = await fetchUnconditional(route)
        const snapshot: AppSnapshot = await response.json()
        if (!snapshot.catalog) return route.fulfill({ response })
        // Only the project and dispatch association are fixtures. Both pin writes go to the Host.
        const { items, workspaces } = project()
        await fulfillModifiedJson(route, response, {
          ...snapshot,
          catalog: { ...snapshot.catalog, workspaces: [...snapshot.catalog.workspaces, ...workspaces] },
          tasks: snapshot.tasks.map(task => (task.id === sessionId ? { ...task, workspaceId: 'atlas' } : task)),
          items: [{ ...items[0], sessionIds: [sessionId], dispatchedSessionIds: [sessionId] }],
        })
      })
      await enrollBrowser(page, host, { name: '派活移焦', scopes: ['admin'] })
      const side = page.locator('#session-navigation')
      const dispatch = side.locator('[data-dispatch-session="' + sessionId + '"]')
      const pin = side.locator('[data-shelf="pinned"] [data-task-id="' + sessionId + '"]')
      await dispatch.focus()
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await pin.waitFor()
      await expect.poll(() => pin.evaluate(node => node === document.activeElement)).toBe(true)
      await page.keyboard.press('Tab')
      await page.keyboard.press('Enter')
      await pin.waitFor({ state: 'detached' })
      await expect.poll(() => dispatch.evaluate(node => node === document.activeElement)).toBe(true)
      expect((await owner.json<TaskDetail>('tasks/' + sessionId)).summary.pinned).toBeFalsy()
    } finally {
      await page.close()
    }
  })

  it('tracks permission changes without requiring a focused session to be hovered again', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const reader = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
      for (const body of [{ pinned: true }, { archived: true }]) {
        expect((await reader.request('tasks/' + realId, { method: 'PATCH', body })).status).toBe(403)
      }
      const name = '侧栏权限切换'
      await enrollBrowser(page, host, { name, scopes: ['view', 'run'] })
      const id = host.host.security.devices.list().find(device => device.name === name)!.id
      const item = row(page, realId)
      const actions = item.locator('.session-item-pin, .session-item-archive')
      await item.locator('.session-item-main').focus()
      await expect.poll(() => actions.count()).toBe(2)
      for (const focused of ['title', 'pin']) {
        if (focused === 'pin') {
          await page.keyboard.press('Tab')
          expect(await item.locator('.session-item-pin:focus').count()).toBe(1)
        }
        await owner.json('devices/' + id, { method: 'PATCH', body: { scopes: ['view'] } })
        await expect.poll(() => actions.count()).toBe(0)
        expect(await item.locator('.session-item-more').count()).toBe(1)
        await expect.poll(() => item.locator('.session-item-main:focus').count()).toBe(1)
        expect((await owner.confirmed('devices/' + id, { method: 'PATCH', body: { scopes: ['view', 'run'] } })).ok).toBe(true)
        await expect.poll(() => actions.count()).toBe(2)
        expect(await item.locator('.session-item-main:focus').count()).toBe(1)
      }
    } finally {
      await page.close()
    }
  })

  it('waits for pointer movement before offering actions on a row under a space shortcut', async () => {
    const page = await open(1440, 900, 'light')
    try {
      const item = row(page, 'read')
      const title = (await item.locator('.session-title').boundingBox())!
      const x = title.x + 12
      const y = title.y + title.height / 2
      await page.keyboard.press('Meta+Shift+Digit2')
      await page.locator('.sidebar-body[data-space="agents"]').waitFor()
      await page.mouse.move(x, y)
      let reads = 0
      page.on('request', request => {
        if (request.method() === 'GET' && new URL(request.url()).pathname === '/link/api/tasks/read') reads++
      })
      await page.keyboard.press('Meta+Shift+Digit1')
      await page.locator('.sidebar-body[data-space="code"]').waitFor()
      await expect.poll(() => item.evaluate(el => el.matches(':hover'))).toBe(true)
      // Stay longer than the 100 ms rest timer without a single pointer move.
      await page.waitForTimeout(250)
      const actions = item.locator('.session-item-pin, .session-item-archive')
      expect(await actions.count()).toBe(0)
      expect(reads).toBe(0)
      await page.mouse.move(x + 2, y)
      await expect.poll(() => actions.count()).toBe(2)
      await expect.poll(() => reads).toBe(1)
    } finally {
      await page.context().close()
    }
  })

  it('keeps a slim thumb and lets a drag start in its transparent edge', async () => {
    const page = await open(1280, 420, 'dark')
    try {
      const list = page.locator('nav.session-list')
      const { right, top, viewportWidth, target, ink, length } = await list.evaluate(element => {
        const bar = getComputedStyle(element, '::-webkit-scrollbar')
        const thumb = getComputedStyle(element, '::-webkit-scrollbar-thumb')
        const box = element.getBoundingClientRect()
        const target = Number.parseFloat(bar.width)
        return {
          right: box.right,
          top: box.top,
          viewportWidth: element.clientWidth,
          target,
          ink: target - Number.parseFloat(thumb.borderLeftWidth) - Number.parseFloat(thumb.borderRightWidth),
          length: element.clientHeight ** 2 / element.scrollHeight,
        }
      })
      expect(target).toBe(10)
      expect(ink).toBe(4)
      const x = right - target + 1
      const y = top + length / 2
      await page.mouse.move(x, y)
      expect(await list.evaluate(element => element.clientWidth)).toBe(viewportWidth)
      await page.mouse.down()
      await page.mouse.move(x, y + 40, { steps: 5 })
      await page.mouse.up()
      await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeGreaterThan(0)
    } finally {
      await page.context().close()
    }
  })

  it('starts its words on three lines, gives every row one height and lets hover move nothing', async () => {
    // Tall enough for the whole list: a scrollbar would take its width from every row.
    const page = await open(1440, 1300, 'light', false, true)
    try {
      const measure = () =>
        page.locator('nav.session-list').evaluate(list => {
          const drawn = [
            ...list.querySelectorAll<HTMLElement>('.sidebar-group-label, .shelf-head, .session-item, .session-more, .project-child'),
          ]
          return drawn
            .filter(item => item.getClientRects().length > 0 && item.closest(".ui-collapse:not([data-state='open'])") === null)
            .map(item => {
              const words = item.querySelector('.session-title, .shelf-label, .project-browser-link') ?? item.querySelector('span') ?? item
              const text = document.createTreeWalker(words, NodeFilter.SHOW_TEXT).nextNode()!
              const range = document.createRange()
              range.selectNodeContents(text)
              const box = item.getBoundingClientRect()
              const cell = item.querySelector('.row-end')?.getBoundingClientRect()
              const lead = item.querySelector('.session-lead')?.getBoundingClientRect()
              const fold = item.querySelector('.team-fold')?.getBoundingClientRect()
              return {
                name: words.textContent!,
                kind: item.matches('.sidebar-group-label, .shelf-heading')
                  ? 'heading'
                  : item.closest('[data-team-member]')
                    ? 'member'
                    : 'row',
                text: Math.round(range.getBoundingClientRect().left),
                top: Math.round(box.top),
                height: Math.round(box.height),
                cell: cell && [Math.round(cell.left), Math.round(cell.right)],
                lead: lead?.width ? [Math.round(lead.left), Math.round(lead.right)] : undefined,
                foldEnd: fold && Math.round(fold.right),
                noted: item.querySelector('.session-meta') !== null,
              }
            })
        })
      const rows = await measure()
      expect(rows.length).toBeGreaterThan(20)
      for (const { name, kind, text, height, noted, foldEnd } of rows) {
        // A member of a session's team stands one step in from its own.
        if (foldEnd) expect(text, name).toBe(foldEnd + 2)
        else expect(text, name).toBe(kind === 'heading' ? 68 : kind === 'member' ? 104 : 88)
        if (noted) expect(name).toBe('断开过的会话')
        else expect(height, name).toBe(kind === 'heading' ? 24 : 34)
      }
      const lost = row(page, 'own-lost')
      expect(await lost.locator('.session-meta').isVisible()).toBe(true)
      expect(await lost.locator('.session-meta').textContent()).toBe('2 条结果未知')
      expect(await lost.locator('.state-mark').getAttribute('data-state')).toBe('waiting')
      // Session marks line up before the titles. Project totals keep their own trailing cell.
      expect(new Set(rows.flatMap(item => (item.lead ? [item.lead.join('-')] : [])))).toEqual(new Set(['68-82', '84-98']))
      expect(new Set(rows.flatMap(item => (item.cell && item.kind !== 'heading' ? [item.cell.join('-')] : [])))).toEqual(
        new Set(['234-250']),
      )
      // Rows touch; the tasks, then the person's own sessions, stand 6 apart, and an open project leaves 8 before the next.
      const gap = (item: (typeof rows)[number]) => {
        const at = rows.indexOf(item)
        return rows[at]!.top - rows[at - 1]!.top - rows[at - 1]!.height
      }
      expect(gap(rows.find(item => item.name.startsWith('把任务画成'))!)).toBe(0)
      expect(gap(rows.findLast(item => item.name === '置顶的会话')!)).toBe(6)
      expect(gap(rows.find(item => item.name === 'beacon')!)).toBe(8)
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/project--1440--light.png`, animations: 'disabled' })

      const head = page.locator('.shelf-head', { hasText: 'atlas-workbench' })
      const place = (item: Locator) =>
        item.evaluate(element => {
          const box = (part: Element) => {
            const { left, right, top } = part.getBoundingClientRect()
            return [left, right, top]
          }
          return {
            title: box(element.querySelector('.session-title, .shelf-label')!),
            cell: box(element.querySelector('.row-end, .session-lead')!),
          }
        })
      const steady = async (width: string) => {
        for (const [name, item] of [
          ['project', head],
          ['session', row(page, 'own-run')],
          ['task', row(page, 'itm-run')],
        ] as const) {
          await page.mouse.move(900, 20)
          const before = await place(item)
          await item.hover({ position: { x: 60, y: 15 } })
          const actions = item.locator('.shelf-actions, .session-actions')
          await expect.poll(() => actions.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
          expect(await place(item), `${name} ${width}`).toEqual(before)
          const shown = await actions.locator('button').evaluateAll(buttons =>
            buttons.map(button => {
              const { left, top, width, height } = button.getBoundingClientRect()
              return button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
            }),
          )
          expect(shown, `${name} ${width}`).toEqual(name === 'project' ? [true, true] : [true, true, true])
        }
      }
      await steady('default')
      const separator = page.getByRole('separator', { name: '调整侧栏宽度', exact: true })
      const dragSidebar = async (dx: number) => {
        const box = (await separator.boundingBox())!
        const x = box.x + box.width / 2
        const y = box.y + box.height / 2
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + dx, y, { steps: 6 })
        await page.mouse.up()
      }
      const column = () => page.locator('.sidebar-body').evaluate(item => Math.round(item.getBoundingClientRect().width))
      await dragSidebar(-44)
      await expect
        .poll(() => page.locator('#session-navigation').evaluate(item => Math.round(item.getBoundingClientRect().width)))
        .toBe(220)
      expect(await column()).toBeLessThanOrEqual(170)
      await steady('narrowest')
      await page.mouse.move(900, 20)
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/project--narrow--light.png`, animations: 'disabled' })
      await dragSidebar(900)
      await steady('widest')

      // Fit more rows, with the same click targets at the end and room for a second line when a result is unknown.
      await separator.dblclick()
      const settings = await openSettings(page)
      await openSection(settings, '外观')
      await settings.getByRole('radiogroup', { name: '密度' }).getByRole('radio', { name: '紧凑' }).click()
      await closeSettings(settings)
      const compact = await measure()
      expect(compact.map(item => item.name)).toEqual(rows.map(item => item.name))
      for (const { name, kind, height, noted } of compact) {
        if (noted) expect(height, name).toBeGreaterThan(34)
        else expect(height, name).toBe(kind === 'heading' ? 24 : 28)
      }
      await steady('compact')
      await page.mouse.move(900, 20)
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/project--compact--light.png`, animations: 'disabled' })
    } finally {
      await page.context().close()
    }
  })

  it.each(['light', 'dark'] as const)(
    'counts a project’s waiting rows, opens the first by pointer and opens its menu beside it in %s',
    async theme => {
      const page = await open(1440, 900, theme, false, true)
      try {
        const head = page.locator('.shelf-head', { hasText: 'atlas-workbench' })
        const number = head.locator('.shelf-jump')
        expect(await number.textContent()).toBe('2')
        expect(await number.getAttribute('aria-label')).toBe('atlas-workbench-with-a-long-name · 2 项需要你')
        await head.hover({ position: { x: 60, y: 15 } })
        // The number stays, with the project's own actions before it, and takes the pointer.
        const onTop = await number.evaluate(button => {
          const { left, top, width, height } = button.getBoundingClientRect()
          return button.contains(document.elementFromPoint(left + width / 2, top + height / 2))
        })
        expect(onTop).toBe(true)
        const more = head.getByRole('button', { name: /的项目操作$/u })
        await more.click()
        const menu = page.getByRole('menu', { name: /的项目操作$/u })
        await menu.waitFor()
        expect((await menu.boundingBox())!.x).toBeGreaterThanOrEqual((await more.boundingBox())!.x - 8)
        await page.screenshot({
          path: `${OUT}/project-menu--${theme}.png`,
          animations: 'disabled',
          clip: { x: 0, y: 0, width: 620, height: 900 },
        })
        await page.keyboard.press('Escape')
        await menu.waitFor({ state: 'hidden' })
        const task = row(page, 'itm-run')
        expect(await task.locator('.session-lead img').getAttribute('src')).toMatch(/codex/u)
        const pinned = row(page, 'own-pin').locator('.session-lead img')
        expect(await pinned.evaluateAll(images => images.map(image => image.getAttribute('src')))).toEqual([
          expect.stringMatching(/codex/u),
          expect.stringMatching(/codex/u),
        ])
        const preview = await showTooltip(page, task.locator('.session-item-main'))
        // The one-hour-old fixture belongs to yesterday during the first hour of the browser's day.
        const age = await page.evaluate(
          at => (new Date(at).toDateString() === new Date().toDateString() ? '1 小时' : '昨天'),
          base.updatedAt,
        )
        expect(await preview.tip.textContent()).toBe(`把任务画成一行，状态收进行尾进行中 · ${age} · codex · 工作树 · latch/20261221-rows`)
        // Beside the list, over none of its rows.
        expect((await preview.tip.boundingBox())!.x).toBeGreaterThanOrEqual(
          (await task.boundingBox())!.x + (await task.boundingBox())!.width,
        )
        await page.screenshot({
          path: `${OUT}/project-hover--${theme}.png`,
          animations: 'disabled',
          clip: { x: 0, y: 0, width: 620, height: 900 },
        })
        await preview.close()
        await number.click()
        await expect.poll(() => row(page, 'itm-ask').locator('.session-item-main').getAttribute('aria-current')).toBe('page')
        expect(await head.getAttribute('data-active')).toBeNull()
        // A selected row keeps its cutout on --selected without stacking --hover while hovered.
        await row(page, 'itm-ask').locator('.session-title').hover()
        await expect
          .poll(() =>
            row(page, 'itm-ask')
              .locator('.session-lead > .state-mark')
              .evaluate(element => {
                const probe = document.createElement('span')
                probe.style.backgroundImage = 'linear-gradient(var(--selected) 0 0)'
                element.parentElement!.append(probe)
                const expected = getComputedStyle(probe).backgroundImage
                probe.remove()
                return getComputedStyle(element).backgroundImage === expected
              }),
          )
          .toBe(true)
        await page.mouse.move(0, 0)
        await page.locator('#session-navigation').screenshot({ path: `${OUT}/project-task--${theme}.png`, animations: 'disabled' })
      } finally {
        await page.context().close()
      }
    },
  )

  it.each(['light', 'dark'] as const)(
    'keeps the Harness visible in every state and names it with the model and branch on hover in %s',
    async theme => {
      const page = await open(1440, 900, theme)
      try {
        for (const id of [realId, 'command', 'routed', 'approval', 'asking', 'failed', 'read', 'unread', 'unreported', 'long']) {
          const item = row(page, id)
          expect(await item.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(34)
          const lead = item.locator('.session-lead')
          expect(await lead.getAttribute('aria-hidden')).toBe('true')
          const icon = lead.locator('.brand-tile, .ui-tile')
          expect(await icon.count(), id).toBe(1)
          expect(await icon.evaluate(element => [element.clientWidth, element.clientHeight]), id).toEqual([14, 14])
          const slot = (await lead.boundingBox())!
          expect(Math.round((await item.locator('.session-title').boundingBox())!.x - slot.x - slot.width), id).toBe(6)
          expect(await item.locator('.session-meta').count()).toBe(0)
        }
        // Both surfaces use the session's own Harness, even when the model is routed elsewhere.
        const marks: Record<string, RegExp> = { routed: /codex/u, approval: /claude/u, failed: /qwen/u, asking: /opencode/u }
        for (const [id, file] of Object.entries(marks)) {
          const image = row(page, id).locator('.session-lead img').filter({ visible: true })
          const src = await image.getAttribute('src')
          expect(src).toMatch(file)
          if (id === 'asking') expect(src).toContain('opencode-' + theme)
          await expect.poll(() => image.evaluate(element => element instanceof HTMLImageElement && element.naturalWidth > 0)).toBe(true)
          const { tip, close } = await showTooltip(page, row(page, id).locator('.session-item-main'))
          expect(await tip.locator('.session-peek-title img').filter({ visible: true }).getAttribute('src')).toBe(src)
          expect(Math.round((await tip.locator('.session-peek-title .ui-tile').first().boundingBox())!.height)).toBe(14)
          await close()
        }
        const states = {
          command: 'running',
          routed: 'running',
          approval: 'waiting',
          asking: 'waiting',
          failed: 'failed',
          unread: 'unread',
        }
        for (const [id, state] of Object.entries(states)) {
          const item = row(page, id)
          const mark = item.locator('.session-lead .state-mark')
          expect(await mark.getAttribute('data-state'), id).toBe(state)
          // Keep every state badge on the lower right with a 3px clearance to the title.
          const badge = (await mark.boundingBox())!
          const tile = (await item.locator('.session-lead').boundingBox())!
          const title = (await item.locator('.session-title').boundingBox())!
          expect([badge.width, badge.height], id).toEqual(state === 'unread' ? [9, 9] : [11, 11])
          expect(badge.x + badge.width - (tile.x + tile.width), id).toBe(3)
          expect(badge.y + badge.height - (tile.y + tile.height), id).toBe(state === 'unread' ? 4 : state === 'running' ? 5 : 6)
          expect(title.x - (badge.x + badge.width), id).toBe(3)
          if (state === 'running') {
            const spinner = mark.locator('.ui-spinner')
            const box = (await spinner.boundingBox())!
            expect([box.width, box.height], id).toEqual([9, 9])
            expect([box.x - badge.x, box.y - badge.y], id).toEqual([1, 1])
            const metrics = await spinner.evaluate(element => {
              const style = getComputedStyle(element)
              return {
                border: parseFloat(style.borderTopWidth),
                arc: style.borderTopColor === style.borderRightColor,
                track: style.borderTopColor !== style.borderBottomColor,
              }
            })
            expect(metrics, id).toEqual({ border: 2, arc: true, track: true })
          } else if (state !== 'unread') {
            expect(await mark.locator('svg').boundingBox(), id).toEqual(badge)
          }
        }
        // Corner cutouts follow hover, open menus and the lit rail button without inheriting variables into descendants.
        const running = row(page, 'routed')
        const cutoutMatches = (target: Locator, token: '--hover' | '--selected' | null) =>
          target.evaluate((element, name) => {
            const actual = getComputedStyle(element).backgroundImage
            if (!name) return actual === 'none'
            const probe = document.createElement('span')
            probe.style.backgroundImage = `linear-gradient(var(${name}) 0 0)`
            element.parentElement!.append(probe)
            const expected = getComputedStyle(probe).backgroundImage
            probe.remove()
            return actual === expected
          }, token)
        const runningMark = running.locator('.session-lead > .state-mark')
        expect(await cutoutMatches(runningMark, null)).toBe(true)
        await running.locator('.session-title').hover()
        await expect.poll(() => cutoutMatches(runningMark, '--hover')).toBe(true)
        // Keeping the row's menu open keeps both the row background and badge cutout on --hover when the pointer leaves.
        await running.locator('.session-item-more').click()
        await page.getByRole('menu').waitFor()
        await page.mouse.move(0, 0)
        await expect.poll(() => cutoutMatches(runningMark, '--hover')).toBe(true)
        await page.keyboard.press('Escape')
        await page.getByRole('menu').waitFor({ state: 'hidden' })
        await expect.poll(() => cutoutMatches(runningMark, null)).toBe(true)
        const railRunning = page.locator('.rail-space[data-lit] > .space-running')
        await expect.poll(() => cutoutMatches(railRunning, '--selected')).toBe(true)
        // Live motion keeps concurrent corner spinners phase-aligned; reduced motion freezes them cleanly.
        await page.emulateMedia({ reducedMotion: 'no-preference' })
        await expect
          .poll(() =>
            page.locator('.session-lead[data-overlay] .state-mark[data-state="running"] .ui-spinner').evaluateAll(nodes =>
              nodes.map(node => {
                const anim = node.getAnimations().find(item => item instanceof CSSAnimation && item.animationName === 'ui-spin')
                return anim && anim.playState === 'running' && typeof anim.startTime === 'number' ? anim.startTime % 800 : -1
              }),
            ),
          )
          .toEqual([0, 0])
        await page.emulateMedia({ reducedMotion: 'reduce' })
        expect(await row(page, 'read').locator('.state-mark').count()).toBe(0)
        // A routed model is authoritative over the Harness-reported default, including in the accessible row name.
        expect(await row(page, 'routed').locator('.session-item-main').ariaSnapshot()).toContain('kimi-k2.5')
        expect(await row(page, 'routed').locator('.session-item-main').ariaSnapshot()).not.toContain('gpt-5.5')
        expect(await row(page, 'read').locator('.session-item-main').ariaSnapshot()).toContain('deepseek-chat')
        // A session that reported no model names none, anywhere: no guess, not even 默认模型.
        expect(await row(page, 'unreported').locator('.session-item-main').ariaSnapshot()).not.toContain('默认模型')
        const hover = (id: string) => tooltipText(page, row(page, id).locator('.session-item-main'))
        expect(await hover('unreported')).toMatch(/^还没报告模型的会话[^·]+ · qwen$/u)
        // The hover shows the full title, the state and time the row leaves out, the Harness, the current model and its
        // route or branch.
        expect(await hover('routed')).toMatch(/^经服务的会话在等模型 · [^·]+ · codex · kimi-k2\.5 · 经 Latch 网关$/u)
        expect(await hover('approval')).toMatch(/^等批准的会话需要你 · 审批 · [^·]+ · claude-agent · claude-sonnet-5-5$/u)
        expect(await hover('asking')).toMatch(/^有问题的会话需要你 · 2 个问题 · [^·]+ · opencode$/u)
        expect(await row(page, 'asking').locator('.session-item-main').ariaSnapshot()).toContain('2 个问题')
        expect(await row(page, 'asking').locator('.session-item-main').getAttribute('aria-current')).toBeNull()
        expect(await hover('read')).toMatch(/^已读的会话[^·]+ · Latch 内置 · deepseek-chat · main$/u)
        expect(await row(page, 'command').locator('.sr-only').textContent()).toMatch(/^，Latch 内置，deepseek-chat，在跑命令，/u)
        expect(await row(page, 'approval').locator('.session-item-main').ariaSnapshot()).toContain('claude-agent')
      } finally {
        await page.context().close()
      }
    },
  )

  it.each(['light', 'dark'] as const)('keeps a pending handoff return visible in the compact tree in %s', async theme => {
    const page = await open(1440, 900, theme)
    try {
      const item = row(page, 'returning')
      const label = item.locator('.session-line .session-handoff')
      expect(await label.isVisible()).toBe(true)
      expect(await label.textContent()).toBe('待交回')
      const line = (await item.locator('.session-line').boundingBox())!
      const box = (await label.boundingBox())!
      expect(box.x + box.width).toBeLessThanOrEqual(line.x + line.width)
      expect(box.y + box.height).toBeLessThanOrEqual(line.y + line.height)
      expect(await item.locator('.session-item-main').ariaSnapshot()).toContain('待交回')
      expect(await item.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(34)
      await page.screenshot({ path: `${OUT}/return-${theme}.png`, animations: 'disabled' })

      // At minimum width, reserve room for either the return label or the actions, never both.
      {
        const box = (await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).boundingBox())!
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(box.x + box.width / 2 - 44, box.y + box.height / 2, { steps: 4 })
        await page.mouse.up()
      }
      const sidebar = page.locator('#session-navigation')
      await expect.poll(() => sidebar.evaluate(element => Math.round(element.getBoundingClientRect().width))).toBe(220)
      const main = item.locator('.session-item-main')
      const before = await geometry(item)
      const checkEnd = async () => {
        const current = await geometry(item)
        expect(current.row).toEqual(before.row)
        expect(current.title.left).toBe(before.title.left)
        expect(current.title.right).toBe(current.line.right)
        expect(await main.ariaSnapshot()).toContain('待交回')
      }
      await main.hover()
      await expect.poll(() => reachable(item)).toEqual(['session-item-pin', 'session-item-archive', 'session-item-more'])
      await checkEnd()
      await sidebar.screenshot({ path: `${OUT}/return-narrow--${theme}.png`, animations: 'disabled' })
      await page.mouse.move(0, 0)
      await main.focus()
      await page.keyboard.press('Tab')
      await expect.poll(() => item.locator('.session-item-pin:focus').count()).toBe(1)
      await checkEnd()
      await page.keyboard.press('Shift+Tab')
      await main.blur()
      await expect.poll(() => label.isVisible()).toBe(true)
    } finally {
      await page.context().close()
    }
  })

  // The 总览 home that listed sessions went in cae787a4 (docs/DESIGN.md 起始页: one input and a line of counts); the
  // same words stand on the session's row.
  it('says what the run is doing from the activity in the summary', async () => {
    const page = await open(1440, 900, 'light')
    try {
      const words = (id: string) => row(page, id).locator('.sr-only').textContent()
      await expect.poll(() => words('command')).toContain('，在跑命令')
      await expect.poll(() => words('routed')).toContain('，在等模型')
      expect(await tooltipText(page, row(page, 'command').locator('.session-item-main'))).toMatch(/^跑测试的会话在跑命令 · /u)
    } finally {
      await page.context().close()
    }
  })

  // The 总览 home's request list went in cae787a4 (看板 shows the Host's groups now, board.e2e): the rows keep the
  // attention, and no unverified summary path becomes evidence anywhere on the page.
  it('keeps attention on the rows, and never turns an unverified summary path into request evidence', async () => {
    const page = await open(1440, 900, 'light', true)
    try {
      expect(await page.locator('body').innerText()).not.toContain('secret-place')
      expect(await row(page, 'approval').locator('.session-item-main').ariaSnapshot()).toContain('需要你')
      expect(await row(page, 'asking').locator('.session-item-main').ariaSnapshot()).toContain('需要你')
      expect(await row(page, 'approval').locator('.state-mark').getAttribute('data-state')).toBe('waiting')
      expect(await row(page, 'approval').evaluate(item => item.classList.contains('is-strong'))).toBe(true)
      const tooltip = await showTooltip(page, row(page, 'approval').locator('.session-item-main'))
      expect(await tooltip.tip.innerText()).toContain('高风险审批需要你确认')
      expect(await tooltip.tip.innerText()).not.toContain('sensitive fixture body')
      await tooltip.close()
      const group = page
        .locator('.session-group')
        .filter({ has: row(page, 'asking') })
        .last()
      await group.locator('.shelf-toggle').first().press('Enter')
      const jump = page.locator('#session-navigation .shelf-jump').first()
      await jump.waitFor()
      // The request and the question: what the list holds of this shelf. It opens the first of their rows.
      expect(await jump.getAttribute('aria-label')).toBe('无项目 · 2 项需要你')
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/shelf-jump.png`, animations: 'disabled' })
      await jump.focus()
      expect(await jump.evaluate(node => node === document.activeElement)).toBe(true)
      const reached = page.waitForRequest(req => new URL(req.url()).pathname.endsWith('/tasks/approval') && req.method() === 'GET')
      await jump.press('Enter')
      await reached
    } finally {
      await page.context().close()
    }
  })

  it('keeps long names within the narrowest tree while preserving the full model in its accessible name', async () => {
    const page = await open(1440, 900, 'light')
    try {
      // The hover shortcuts and the menu act on the same session, including its pinned copy.
      const real = row(page, realId)
      const pinned = page.locator('.session-group[data-shelf="pinned"]')
      const choose = async (item: Locator, name: string) => {
        await item.hover()
        await item.getByRole('button', { name: '更多操作：选中的会话', exact: true }).click()
        await page.getByRole('menuitem', { name, exact: true }).click()
      }
      await real.hover()
      await real.getByRole('button', { name: '置顶：选中的会话', exact: true }).click()
      await pinned.waitFor()
      expect(await real.last().locator('.session-item-main').ariaSnapshot()).toContain('已置顶')
      await pinned.locator('.session-item').hover()
      await pinned.getByRole('button', { name: '取消置顶：选中的会话', exact: true }).click()
      await pinned.waitFor({ state: 'detached' })
      await choose(real, '置顶')
      await pinned.waitFor()
      await choose(pinned.locator('.session-item'), '取消置顶')
      await pinned.waitFor({ state: 'detached' })
      // Removing a shortcut with the keyboard should return to the same session in the project.
      await choose(real, '置顶')
      await pinned.locator('.session-item-main').focus()
      await page.keyboard.press('Tab')
      await expect.poll(() => pinned.locator('.session-item-pin').evaluate(button => button === document.activeElement)).toBe(true)
      await page.keyboard.press('Enter')
      await pinned.waitFor({ state: 'detached' })
      await expect.poll(() => real.locator('.session-item-main').evaluate(button => button === document.activeElement)).toBe(true)

      {
        const box = (await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).boundingBox())!
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(box.x + box.width / 2 - 44, box.y + box.height / 2, { steps: 4 })
        await page.mouse.up()
      }
      await expect
        .poll(() => page.locator('#session-navigation').evaluate(item => Math.round(item.getBoundingClientRect().width)))
        .toBe(220)
      expect(await row(page, 'long').locator('.session-model').isVisible()).toBe(false)
      expect(await row(page, 'long').locator('.session-item-main').ariaSnapshot()).toContain(LONG_MODEL)
      const long = row(page, 'long')
      expect(await tooltipText(page, long.locator('.session-item-main'))).toMatch(
        new RegExp(`^模型名很长的会话，包含完整的服务与实验分支名称[^·]+ · Latch 内置 · ${LONG_MODEL}$`, 'u'),
      )
      const actions = long.locator('.session-actions')
      const before = await geometry(long)
      expect(before.clipped).toBe(true)
      // Idle, the title runs to the end of the row's line: the actions keep no place of their own.
      expect(before.title.right).toBe(before.line.right)
      await long.hover()
      await expect.poll(() => actions.evaluate(item => getComputedStyle(item).opacity)).toBe('1')
      // Shown, they lie over the title's end and move nothing; each takes the pointer at its own centre.
      expect(await geometry(long)).toEqual(before)
      expect(await reachable(long)).toEqual(['session-item-pin', 'session-item-archive', 'session-item-more'])
      await long.click({ button: 'right' })
      const contextMenu = page.getByRole('menu', { name: /^会话操作：模型名很长的会话/u })
      await contextMenu.waitFor()
      await page.keyboard.press('Escape')
      await contextMenu.waitFor({ state: 'hidden' })
      await page.mouse.move(0, 0)
      await long.locator('.session-item-main').focus()
      await page.keyboard.press('Tab')
      expect(await actions.evaluate(item => item.contains(document.activeElement))).toBe(true)
      await expect.poll(() => actions.evaluate(item => getComputedStyle(item).opacity)).toBe('1')
      expect(await geometry(long)).toEqual(before)
      const [right, list] = await Promise.all([
        row(page, 'long').evaluate(item => item.getBoundingClientRect().right),
        page.locator('nav.session-list').evaluate(item => item.getBoundingClientRect().right),
      ])
      expect(right).toBeLessThanOrEqual(list)
      expect(await page.locator('nav.session-list').evaluate(item => item.scrollWidth <= item.clientWidth)).toBe(true)
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/narrow--1440--light.png`, animations: 'disabled' })
    } finally {
      await page.context().close()
    }
  })

  it('says a worktree and its branch in the hover and the row’s words, and lets a click through beside the action', async () => {
    const page = await open(1440, 900, 'dark')
    try {
      const item = row(page, 'worktree')
      const main = item.locator('.session-item-main')
      const actions = item.locator('.session-actions')
      await item.scrollIntoViewIfNeeded()
      const before = await geometry(item)
      expect(before.clipped).toBe(true)
      expect(before.row.bottom - before.row.top).toBe(34)
      expect(await main.ariaSnapshot()).toContain('工作树 · latch/20261221-b71d-review-sidebar')
      expect(await tooltipText(page, main)).toMatch(/工作树 · latch\/20261221-b71d-review-sidebar$/u)
      await main.hover({ position: { x: 12, y: 12 } })
      await expect.poll(() => actions.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
      await item.screenshot({ path: `${OUT}/worktree-hover--dark.png`, animations: 'disabled' })
      expect(await geometry(item)).toEqual(before)
      expect(await reachable(item)).toEqual(['session-item-pin', 'session-item-archive', 'session-item-more'])
      const overlay = (await actions.boundingBox())!
      expect(
        await main.evaluate((button, { x, y }) => button.contains(document.elementFromPoint(x, y)), {
          x: overlay.x - 3,
          y: before.title.top + 2,
        }),
      ).toBe(true)
    } finally {
      await page.context().close()
    }
  })

  it("keeps a lead session's fold in reach beside the actions, without moving the row", async () => {
    const page = await open(1440, 900, 'light')
    try {
      const lead = row(page, 'lead')
      const fold = lead.locator('.team-fold')
      await fold.waitFor()
      const before = await geometry(lead)
      // The disclosure stays before the title. At rest the title runs to the end of the line.
      expect(before.title.right).toBe(before.line.right)
      await lead.locator('.session-title').hover({ position: { x: 8, y: 8 } })
      await expect.poll(() => lead.locator('.session-actions').evaluate(item => getComputedStyle(item).opacity)).toBe('1')
      expect(await geometry(lead)).toEqual(before)
      // The team fold and all three shortcuts must be separate hit targets.
      const [actionsLeft, foldRight] = await Promise.all([
        lead.locator('.session-actions').evaluate(item => item.getBoundingClientRect().left),
        fold.evaluate(item => item.getBoundingClientRect().right),
      ])
      expect(foldRight).toBeLessThanOrEqual(actionsLeft)
      expect(await reachable(lead)).toEqual(['team-fold', 'session-item-pin', 'session-item-archive', 'session-item-more'])
      {
        const box = (await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).boundingBox())!
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
        await page.mouse.down()
        await page.mouse.move(box.x + box.width / 2 - 44, box.y + box.height / 2, { steps: 4 })
        await page.mouse.up()
      }
      await lead.hover()
      await expect.poll(() => lead.locator('.session-actions').evaluate(item => getComputedStyle(item).opacity)).toBe('1')
      expect(
        await lead.evaluate(item => {
          const box = item.getBoundingClientRect()
          return !!document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('.session-item-main')
        }),
      ).toBe(true)
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/team-narrow.png`, animations: 'disabled' })
    } finally {
      await page.context().close()
    }
  })

  for (const [width, height] of [
    [1440, 900],
    [1024, 768],
  ] as const)
    for (const theme of ['light', 'dark'] as const)
      it(`draws running, waiting, failed, read, unread, selected and hovered rows at ${width} in ${theme}`, async () => {
        const page = await open(width, height, theme)
        try {
          await page.locator(`[data-task-id="${realId}"]`).click()
          await page.locator(`[data-task-id="${realId}"][aria-current="page"]`).waitFor()
          await expect.poll(() => row(page, 'unread').getAttribute('class')).toMatch(/\bis-unread\b/u)
          await row(page, 'read').hover()
          await expect
            .poll(() =>
              row(page, 'read')
                .locator('.session-actions')
                .evaluate(item => getComputedStyle(item).opacity),
            )
            .toBe('1')
          await page.locator('#session-navigation').screenshot({ path: `${OUT}/sidebar--${width}--${theme}.png`, animations: 'disabled' })
          const preview = await showTooltip(page, row(page, 'asking').locator('.session-item-main'))
          expect(await preview.tip.textContent()).toContain('2 个问题')
          await page.screenshot({
            path: `${OUT}/session-peek--${width}--${theme}.png`,
            animations: 'disabled',
            clip: { x: 0, y: 0, width: 520, height },
          })
          await preview.close()
          expect(await row(page, realId).locator('.session-item-main').getAttribute('aria-current')).toBe('page')
        } finally {
          await page.context().close()
        }
      })

  it('opens the new-session dialog in a saved project without inserting a draft row or shifting sidebar rows', async () => {
    const page = await open(1440, 900, 'light', false, true)
    try {
      const shelf = (id: string) => page.locator(`[data-shelf="project:${id}"]`)
      const rowTops = () =>
        page
          .locator('#session-navigation .session-item-main[data-task-id]')
          .evaluateAll(elements =>
            elements.map(element => [element.getAttribute('data-task-id'), Math.round(element.getBoundingClientRect().top)]),
          )
      await page.locator(`[data-task-id="${realId}"]`).click()
      await page.locator(`[data-task-id="${realId}"][aria-current="page"]`).waitFor()
      const before = await rowTops()

      await shelf('atlas').locator('.shelf-head').hover()
      await page.getByRole('button', { name: '在 atlas-workbench-with-a-long-name 中新建会话', exact: true }).click()
      await page.locator('.workbench-home').waitFor()
      await expect.poll(() => page.locator('.workbench-home .home-headline').textContent()).toContain('atlas-workbench-with-a-long-name')
      expect(await page.locator('#session-navigation .project-draft').count()).toBe(0)
      expect(await page.locator('#session-navigation [aria-current="page"]').count()).toBe(0)
      expect(await rowTops()).toEqual(before)
      await page.screenshot({ path: `${OUT}/new-session-no-draft-row--light.png`, animations: 'disabled' })

      await shelf('beacon').locator('.shelf-head').hover()
      await page.getByRole('button', { name: '在 beacon 中新建会话', exact: true }).click()
      await expect.poll(() => page.locator('.workbench-home .home-headline').textContent()).toContain('beacon')
      expect(await page.locator('#session-navigation .project-draft').count()).toBe(0)
      expect(await rowTops()).toEqual(before)

      // Leaving without writing anything returns to the previous session with zero vertical shift.
      await page.locator(`[data-task-id="${realId}"]`).click()
      await page.locator(`[data-task-id="${realId}"][aria-current="page"]`).waitFor()
      expect(await page.locator('.workbench-home').count()).toBe(0)
      expect(await page.locator('#session-navigation .project-draft').count()).toBe(0)
      expect(await rowTops()).toEqual(before)
    } finally {
      await page.context().close()
    }
  })
})
