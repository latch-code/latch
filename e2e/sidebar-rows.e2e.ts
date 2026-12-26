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

/** The v8 project tree keeps a complete status glyph and title; Home carries live words and attention evidence. */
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

  async function open(width: number, height: number, colorScheme: 'light' | 'dark', attention = false): Promise<Page> {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', reducedMotion: 'reduce', colorScheme })
    context.setDefaultTimeout(15_000)
    const page = await context.newPage()
    await page.route('**/link/api/snapshot*', async route => {
      const response = await fetchUnconditional(route)
      const snapshot = (await response.json()) as AppSnapshot
      // Before the page has connected the Host answers with an error, which goes through as it is.
      if (!Array.isArray(snapshot.tasks)) return route.fulfill({ response })
      await fulfillModifiedJson(route, response, {
        ...snapshot,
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

  const row = (page: Page, id: string) => page.locator(`.session-item:has([data-task-id="${id}"])`)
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

  it('draws complete compact status glyphs while keeping Harness, model and branch accessible', async () => {
    const page = await open(1440, 900, 'light')
    try {
      for (const id of [realId, 'command', 'routed', 'approval', 'asking', 'failed', 'read', 'unread', 'unreported', 'long']) {
        const item = row(page, id)
        expect(await item.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(34)
        expect(await item.locator('.session-row-glyph').isVisible()).toBe(true)
        expect(await item.locator('.session-meta').isVisible()).toBe(false)
        expect(await item.locator('.session-status').isVisible()).toBe(false)
      }
      // The leading icon is each session's Harness; its state is a 10px mark on the icon's corner.
      const marks: Record<string, RegExp> = { routed: /codex/u, approval: /claude/u, failed: /qwen/u, asking: /opencode/u }
      for (const [id, file] of Object.entries(marks))
        expect(await row(page, id).locator('.session-row-glyph img').first().getAttribute('src')).toMatch(file)
      expect(await row(page, 'read').locator('.session-row-glyph .brand-tile').isVisible()).toBe(true)
      expect(
        Math.round(
          (await row(page, 'routed').locator('.session-row-glyph .brand-tile, .session-row-glyph .ui-tile').first().boundingBox())!.height,
        ),
      ).toBe(16)
      const glyph = row(page, 'routed').locator('.session-row-glyph .session-row-state .ui-spinner')
      expect(Math.round((await glyph.boundingBox())!.height)).toBe(10)
      expect(await row(page, 'failed').locator('.session-row-glyph').getAttribute('data-tone')).toBe('failed')
      expect(await row(page, 'read').locator('.session-row-state').count()).toBe(0)
      // A routed model is authoritative over the Harness-reported default, including in the accessible row name.
      expect(await row(page, 'routed').locator('.session-item-main').ariaSnapshot()).toContain('kimi-k2.5')
      expect(await row(page, 'routed').locator('.session-item-main').ariaSnapshot()).not.toContain('gpt-5.5')
      expect(await row(page, 'read').locator('.session-item-main').ariaSnapshot()).toContain('deepseek-chat')
      // A session that reported no model names none, anywhere: no guess, not even 默认模型.
      expect(await row(page, 'unreported').locator('.session-item-main').ariaSnapshot()).not.toContain('默认模型')
      const hover = (id: string) => tooltipText(page, row(page, id).locator('.session-item-main'))
      expect(await hover('unreported')).toMatch(/^还没报告模型的会话 · [^·]+ · qwen$/u)
      // The hover shows the full title, the state and time the row leaves out, the Harness, the current model and its
      // route or branch.
      expect(await hover('routed')).toMatch(/^经服务的会话 · [^·]+ · [^·]+ · codex · kimi-k2\.5 · 经 Latch 网关$/u)
      expect(await hover('approval')).toMatch(/^等你处理 · 审批等批准的会话[^·]+ · claude-agent · claude-sonnet-5-5$/u)
      expect(await hover('asking')).toMatch(/^等你处理 · 2 个问题有问题的会话[^·]+ · opencode$/u)
      expect(await row(page, 'asking').locator('.session-item-main').ariaSnapshot()).toContain('2 个问题')
      expect(await row(page, 'asking').locator('.session-item-main').getAttribute('aria-current')).toBeNull()
      expect(await hover('read')).toMatch(/^已读的会话 · [^·]+ · Latch 内置 · deepseek-chat · main$/u)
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
      expect(await item.evaluate(element => Math.round(element.getBoundingClientRect().height))).toBe(34)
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
      const command = row(page, 'command')
      const routed = row(page, 'routed')
      await expect.poll(() => command.locator('.ui-status-word').textContent()).toMatch(/^在跑命令 0:4\d$/u)
      await expect.poll(() => routed.locator('.ui-status-word').textContent()).toMatch(/^在等模型 0:0\d$/u)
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
      expect(await row(page, 'approval').locator('.session-item-main').ariaSnapshot()).toContain('等你处理')
      expect(await row(page, 'asking').locator('.session-item-main').ariaSnapshot()).toContain('等你处理')
      expect(await row(page, 'approval').locator('.session-row-glyph').getAttribute('data-tone')).toBe('waiting')
      expect(await row(page, 'approval').evaluate(item => item.classList.contains('is-strong'))).toBe(true)
      const tooltip = await showTooltip(page, row(page, 'approval').locator('.session-item-main'))
      expect(await tooltip.tip.innerText()).toContain('高风险审批等你确认')
      expect(await tooltip.tip.innerText()).not.toContain('sensitive fixture body')
      await tooltip.close()
      const group = page
        .locator('.session-group')
        .filter({ has: row(page, 'asking') })
        .last()
      await group.locator('.shelf-toggle').first().press('Enter')
      const jump = page.locator('#session-navigation .shelf-jump').first()
      await jump.waitFor()
      expect(await jump.getAttribute('aria-label')).toContain('有问题的会话')
      await page.locator('#session-navigation').screenshot({ path: `${OUT}/shelf-jump.png`, animations: 'disabled' })
      await jump.focus()
      expect(await jump.evaluate(node => node === document.activeElement)).toBe(true)
      const reached = page.waitForRequest(req => new URL(req.url()).pathname.endsWith('/tasks/asking') && req.method() === 'GET')
      await jump.press('Enter')
      await reached
    } finally {
      await page.context().close()
    }
  })

  it('keeps long names within the narrowest tree while preserving the full model in its accessible name', async () => {
    const page = await open(1440, 900, 'light')
    try {
      // With room for all three icons, hovering a row shows 置顶, 归档 and ⋯, and 置顶 toggles in place.
      const real = row(page, realId)
      await real.hover()
      const pin = real.getByRole('button', { name: '置顶：选中的会话', exact: true })
      await expect.poll(() => pin.isVisible()).toBe(true)
      await expect.poll(() => real.getByRole('button', { name: '归档：选中的会话', exact: true }).isVisible()).toBe(true)
      await expect.poll(() => real.getByRole('button', { name: '更多操作：选中的会话', exact: true }).isVisible()).toBe(true)
      await pin.click()
      const pinnedShelf = page.locator('.session-group[data-shelf="pinned"]')
      const unpin = pinnedShelf.getByRole('button', { name: '取消置顶：选中的会话', exact: true })
      await unpin.waitFor()
      await pinnedShelf.locator('.session-item').hover()
      await unpin.click()
      await pinnedShelf.waitFor({ state: 'detached' })

      await page.getByRole('separator', { name: '调整侧栏宽度', exact: true }).focus()
      await page.keyboard.press('Home')
      await expect
        .poll(() => page.locator('#session-navigation').evaluate(item => Math.round(item.getBoundingClientRect().width)))
        .toBe(220)
      expect(await row(page, 'long').locator('.session-model').isVisible()).toBe(false)
      expect(await row(page, 'long').locator('.session-item-main').ariaSnapshot()).toContain(LONG_MODEL)
      const long = row(page, 'long')
      expect(await tooltipText(page, long.locator('.session-item-main'))).toMatch(
        new RegExp(`^模型名很长的会话，包含完整的服务与实验分支名称 · [^·]+ · Latch 内置 · ${LONG_MODEL}$`, 'u'),
      )
      const actions = long.locator('.session-actions')
      const before = await geometry(long)
      expect(before.clipped).toBe(true)
      // Idle, the title runs to the end of the row's line: the actions keep no place of their own.
      expect(before.title.right).toBe(before.line.right)
      await long.hover()
      await expect.poll(() => actions.evaluate(item => getComputedStyle(item).opacity)).toBe('1')
      // Narrow row: only 置顶 and 归档 stay visible; ⋯ gives way while right-click still opens the same menu.
      expect(await long.locator('.session-item-pin').isVisible()).toBe(true)
      expect(await long.locator('.session-item-archive').isVisible()).toBe(true)
      expect(await long.locator('.session-item-more').isVisible()).toBe(false)
      // Shown, they lie over the title's end and move nothing; each takes the pointer at its own centre.
      expect(await geometry(long)).toEqual(before)
      expect(await reachable(long)).toEqual(['session-item-pin', 'session-item-archive'])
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

  it('covers both worktree lines behind the actions without moving the text or blocking row clicks', async () => {
    const page = await open(1440, 900, 'dark')
    try {
      const item = row(page, 'worktree')
      const main = item.locator('.session-item-main')
      const actions = item.locator('.session-actions')
      const branch = item.locator('.session-branch-line')
      await item.scrollIntoViewIfNeeded()
      const before = await geometry(item)
      const second = (await branch.boundingBox())!
      expect(before.clipped).toBe(true)
      await main.hover({ position: { x: 12, y: 12 } })
      await expect.poll(() => actions.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
      await item.screenshot({ path: `${OUT}/worktree-hover--dark.png`, animations: 'disabled' })
      expect(await geometry(item)).toEqual(before)
      expect(await branch.boundingBox()).toEqual(second)
      const overlay = (await actions.boundingBox())!
      expect(overlay.y).toBeLessThanOrEqual(before.title.top)
      expect(overlay.y + overlay.height).toBeGreaterThanOrEqual(second.y + second.height)
      expect(await reachable(item)).toEqual(['session-item-pin', 'session-item-archive', 'session-item-more'])
      // Outside the actual buttons, the row still receives a click through the fade.
      expect(
        await main.evaluate((button, { x, y }) => button.contains(document.elementFromPoint(x, y)), {
          x: overlay.x + 8,
          y: before.title.top + 2,
        }),
      ).toBe(true)
    } finally {
      await page.context().close()
    }
  })

  it("lays the actions over the title before a lead session's fold, without moving the row", async () => {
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
      // The actions end where the title's button ends; the fold stays in view and in reach.
      const [actionsRight, foldLeft] = await Promise.all([
        lead.locator('.session-actions').evaluate(item => item.getBoundingClientRect().right),
        fold.evaluate(item => item.getBoundingClientRect().left),
      ])
      expect(actionsRight).toBeLessThanOrEqual(foldLeft)
      expect(await reachable(lead)).toEqual(['team-fold', 'session-item-pin', 'session-item-archive'])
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
