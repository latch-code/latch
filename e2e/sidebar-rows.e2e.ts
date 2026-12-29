import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { latchEnv } from '@latch-code/host/env'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { showShelvesWhole, showTooltip, tooltipText } from './helpers/layout.ts'

const OUT = 'test-results/sidebar-rows'
const LONG_MODEL = 'a-very-long-model-identifier-from-a-model-service-2026-11-11-preview'

/** Every row is its lead, its title and one cell for its state, on the same lines and of one height. */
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
      const snapshot = (await response.json()) as AppSnapshot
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
              const words = item.querySelector('.session-title, .shelf-label, .project-browser-link, span') ?? item
              const text = document.createTreeWalker(words, NodeFilter.SHOW_TEXT).nextNode()!
              const range = document.createRange()
              range.selectNodeContents(text)
              const box = item.getBoundingClientRect()
              const cell = item.querySelector('.row-end')?.getBoundingClientRect()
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
                noted: item.querySelector('.session-meta') !== null,
              }
            })
        })
      const rows = await measure()
      expect(rows.length).toBeGreaterThan(20)
      for (const { name, kind, text, height, noted } of rows) {
        // A member of a session's team stands one step in from its own.
        expect(kind === 'heading' ? [68] : kind === 'member' ? [132] : [88, 110], name).toContain(text)
        if (noted) expect(name).toBe('断开过的会话')
        else expect(height, name).toBe(kind === 'heading' ? 24 : 30)
      }
      const lost = row(page, 'own-lost')
      expect(await lost.locator('.session-meta').isVisible()).toBe(true)
      expect(await lost.locator('.session-meta').textContent()).toBe('2 条结果未知')
      expect(await lost.locator('.state-mark').getAttribute('data-state')).toBe('waiting')
      // One cell at one place whatever a row is, wide enough for a mark.
      expect(new Set(rows.flatMap(item => (item.cell && item.kind !== 'heading' ? [item.cell.join('-')] : [])))).toEqual(
        new Set(['234-250']),
      )
      // Rows touch; the tasks, then the person's own sessions, stand 6 apart, and an open project leaves 4 before the next.
      const gap = (item: (typeof rows)[number]) => {
        const at = rows.indexOf(item)
        return rows[at]!.top - rows[at - 1]!.top - rows[at - 1]!.height
      }
      expect(gap(rows.find(item => item.name.startsWith('把任务画成'))!)).toBe(0)
      expect(gap(rows.find(item => item.name === '置顶的会话' && item.text === 110)!)).toBe(6)
      expect(gap(rows.find(item => item.name === 'beacon')!)).toBe(4)
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/project--1440--light.png`, animations: 'disabled' })

      const head = page.locator('.shelf-head', { hasText: 'atlas-workbench' })
      const place = (item: Locator) =>
        item.evaluate(element => {
          const box = (part: Element) => {
            const { left, right, top } = part.getBoundingClientRect()
            return [left, right, top]
          }
          return { title: box(element.querySelector('.session-title, .shelf-label')!), cell: box(element.querySelector('.row-end')!) }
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
          expect(shown, `${name} ${width}`).toEqual(name === 'project' ? [true, true] : [true])
        }
      }
      await steady('default')
      const separator = page.getByRole('separator', { name: '调整侧栏宽度', exact: true })
      const column = () => page.locator('.sidebar-body').evaluate(item => Math.round(item.getBoundingClientRect().width))
      await separator.focus()
      await page.keyboard.press('Home')
      await expect
        .poll(() => page.locator('#session-navigation').evaluate(item => Math.round(item.getBoundingClientRect().width)))
        .toBe(220)
      expect(await column()).toBeLessThanOrEqual(170)
      await steady('narrowest')
      await page.mouse.move(900, 20)
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/project--narrow--light.png`, animations: 'disabled' })
      await separator.focus()
      await page.keyboard.press('End')
      await steady('widest')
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
        const preview = await showTooltip(page, task.locator('.session-item-main'))
        expect(await preview.tip.textContent()).toMatch(
          /^把任务画成一行，状态收进行尾进行中 · 1 小时前? · codex · 工作树 · latch\/20261221-rows$/u,
        )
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
        await page.locator('#session-navigation').screenshot({ path: `${OUT}/project-task--${theme}.png`, animations: 'disabled' })
      } finally {
        await page.context().close()
      }
    },
  )

  it('draws the Harness at the front and the state at the end while keeping model and branch accessible', async () => {
    const page = await open(1440, 900, 'light')
    try {
      for (const id of [realId, 'command', 'routed', 'approval', 'asking', 'failed', 'read', 'unread', 'unreported', 'long']) {
        const item = row(page, id)
        expect(await item.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(30)
        expect(await item.locator('.session-line .brand-tile, .session-line .ui-tile').first().isVisible()).toBe(true)
        expect(await item.locator('.session-meta').count()).toBe(0)
      }
      // The leading icon is each session's Harness, 16 wide; its state is one mark in the cell at the end.
      const marks: Record<string, RegExp> = { routed: /codex/u, approval: /claude/u, failed: /qwen/u, asking: /opencode/u }
      for (const [id, file] of Object.entries(marks))
        expect(await row(page, id).locator('.session-line img').first().getAttribute('src')).toMatch(file)
      expect(
        Math.round((await row(page, 'routed').locator('.session-line .brand-tile, .session-line .ui-tile').first().boundingBox())!.height),
      ).toBe(16)
      const states = { command: 'running', approval: 'waiting', asking: 'waiting', failed: 'failed', unread: 'unread' }
      for (const [id, state] of Object.entries(states))
        expect(await row(page, id).locator('.row-end .state-mark').getAttribute('data-state'), id).toBe(state)
      expect(Math.round((await row(page, 'routed').locator('.state-mark .ui-spinner').boundingBox())!.height)).toBe(10)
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
  })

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
      expect(await item.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(30)
      await page.screenshot({ path: `${OUT}/return-${theme}.png`, animations: 'disabled' })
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
      // A row has the one ⋯; 置顶 and 归档 are in its menu.
      const real = row(page, realId)
      const pinned = page.locator('.session-group[data-shelf="pinned"]')
      const choose = async (item: Locator, name: string) => {
        await item.hover()
        await item.getByRole('button', { name: '更多操作：选中的会话', exact: true }).click()
        await page.getByRole('menuitem', { name, exact: true }).click()
      }
      await choose(real, '置顶')
      await pinned.waitFor()
      expect(await real.last().locator('.session-item-main').ariaSnapshot()).toContain('已置顶')
      await choose(pinned.locator('.session-item'), '取消置顶')
      await pinned.waitFor({ state: 'detached' })

      await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).focus()
      await page.keyboard.press('Home')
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
      expect(await reachable(long)).toEqual(['session-item-more'])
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
      expect(before.row.bottom - before.row.top).toBe(30)
      expect(await main.ariaSnapshot()).toContain('工作树 · latch/20261221-b71d-review-sidebar')
      expect(await tooltipText(page, main)).toMatch(/工作树 · latch\/20261221-b71d-review-sidebar$/u)
      await main.hover({ position: { x: 12, y: 12 } })
      await expect.poll(() => actions.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
      await item.screenshot({ path: `${OUT}/worktree-hover--dark.png`, animations: 'disabled' })
      expect(await geometry(item)).toEqual(before)
      expect(await reachable(item)).toEqual(['session-item-more'])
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

  it("keeps a lead session's fold in reach just before the actions, without moving the row", async () => {
    const page = await open(1440, 900, 'light')
    try {
      const lead = row(page, 'lead')
      const fold = lead.locator('.team-fold')
      await fold.waitFor()
      const before = await geometry(lead)
      // Idle, the title runs to the fold: the actions keep no place of their own.
      expect(before.title.right).toBe(before.line.right)
      await lead.locator('.session-title').hover({ position: { x: 8, y: 8 } })
      await expect.poll(() => lead.locator('.session-actions').evaluate(item => getComputedStyle(item).opacity)).toBe('1')
      expect(await geometry(lead)).toEqual(before)
      // The action lies on the end cell; the fold before it stays in view and in reach.
      const [actionsLeft, foldRight] = await Promise.all([
        lead.locator('.session-actions').evaluate(item => item.getBoundingClientRect().left),
        fold.evaluate(item => item.getBoundingClientRect().right),
      ])
      expect(foldRight).toBeLessThanOrEqual(actionsLeft)
      expect(await reachable(lead)).toEqual(['team-fold', 'session-item-more'])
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
})
