import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { latchEnv } from '@latch-code/host/env'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { backToPhoneSessions, tooltipText } from './helpers/layout.ts'

/**
 * The sidebar from 1024px: dragging its edge, double-click reset, the keyboard steps and snapping shut (sliding, not
 * jumping), with the width remembered on this device and the conversation never narrower than 480; the title row's title moving one way as the column shuts and opens.
 */
describe('resizable sidebar', () => {
  let testHost: TestHost
  let browser: Browser
  let context: BrowserContext
  let page: Page

  beforeAll(async () => {
    testHost = await startTestHost({ uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web') })
    browser = await chromium.launch(browserLaunchOptions())
    // The slides are checked frame by frame, so the system's motion setting must not turn them off.
    context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
      reducedMotion: 'no-preference',
    })
    context.setDefaultTimeout(15_000)
    page = await context.newPage()
    await enrollBrowser(page, testHost, { name: '侧栏验收' })
  })

  afterAll(async () => {
    await context?.close()
    await browser?.close()
    await testHost?.close()
  })

  /** The panel's width; shut, its track is empty. */
  const sidebarWidth = () => page.locator('#session-navigation').evaluate(element => Math.round(element.getBoundingClientRect().width))
  const SHUT = 0
  const paperWidth = () => page.locator('main.workspace').evaluate(element => Math.round(element.getBoundingClientRect().width))
  const handle = () => page.getByRole('separator', { name: '调整侧栏宽度', exact: true })
  /** Drags the handle by `dx` from its centre, as a person does: press, move in steps, release. */
  async function drag(dx: number): Promise<void> {
    // The handle slides with the column when it opens or shuts: press it where it has come to rest, not where it was.
    await handle().evaluate(element =>
      Promise.all(
        element.getAnimations().map(animation =>
          animation.finished.catch(() => {
            // A cancelled slide has stopped moving too.
          }),
        ),
      ),
    )
    const box = (await handle().boundingBox())!
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx / 2, y, { steps: 4 })
    await page.mouse.move(x + dx, y, { steps: 4 })
    await page.mouse.up()
  }
  async function reload(): Promise<void> {
    await page.reload()
    await connected(page)
  }
  /** Samples `measure` once a frame from just before `act` until `ms` after it. */
  async function frames(measure: string, act: () => Promise<void>, ms = 600): Promise<number[]> {
    const sampled = page.evaluate(
      ([selector, duration]) =>
        new Promise<number[]>(done => {
          const element = document.querySelector(selector)!
          const values = [Math.round(element.getBoundingClientRect().width)]
          const end = performance.now() + duration
          const tick = () => {
            values.push(Math.round(element.getBoundingClientRect().width))
            if (performance.now() < end) requestAnimationFrame(tick)
            else done(values)
          }
          requestAnimationFrame(tick)
        }),
      [measure, ms] as const,
    )
    await act()
    return sampled
  }
  /** The title's left edge once a frame, from just before a click on the button named `label` until 500ms after it. */
  function titleWhileToggling(label: string): Promise<number[]> {
    return page.evaluate(
      name =>
        new Promise<number[]>(done => {
          const title = document.querySelector('.topbar-title')!
          const lefts = [Math.round(title.getBoundingClientRect().left)]
          const end = performance.now() + 500
          const tick = () => {
            lefts.push(Math.round(title.getBoundingClientRect().left))
            if (performance.now() < end) requestAnimationFrame(tick)
            else done(lefts)
          }
          document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!.click()
          requestAnimationFrame(tick)
        }),
      label,
    )
  }

  it('follows a drag, remembers the width and resets on a double click', async () => {
    expect(await sidebarWidth()).toBe(264)
    await expect.poll(() => handle().getAttribute('aria-valuenow')).toBe('264')
    await drag(60)
    await expect.poll(sidebarWidth).toBe(324)
    // The text under the drag is not selected, and the page is no longer marked as resizing once released.
    expect(await page.evaluate(() => getSelection()?.toString() ?? '')).toBe('')
    expect(await page.evaluate(() => document.documentElement.hasAttribute('data-resizing'))).toBe(false)
    await reload()
    expect(await sidebarWidth()).toBe(324)
    await drag(400)
    await expect.poll(sidebarWidth).toBe(400)
    await handle().dblclick()
    await expect.poll(sidebarWidth).toBe(264)
    await reload()
    expect(await sidebarWidth()).toBe(264)
  })

  it('steps with the arrow keys, goes to the ends with Home and End, and shuts and opens with Enter', async () => {
    await handle().focus()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => handle().getAttribute('aria-valuenow')).toBe('272')
    await page.keyboard.press('Shift+ArrowLeft')
    await expect.poll(() => handle().getAttribute('aria-valuenow')).toBe('240')
    await page.keyboard.press('Home')
    await expect.poll(sidebarWidth).toBe(220)
    await page.keyboard.press('End')
    await expect.poll(sidebarWidth).toBe(400)
    await page.keyboard.press('Enter')
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    await expect.poll(sidebarWidth).toBe(SHUT)
    expect(await page.locator('#session-navigation').evaluate(element => element instanceof HTMLElement && element.inert)).toBe(true)
    await page.keyboard.press('Enter')
    await expect.poll(sidebarWidth).toBe(400)
    await handle().dblclick()
    await expect.poll(sidebarWidth).toBe(264)
  })

  it('snaps shut when dragged past 160 and opens again at its last width, from the top bar or by dragging the edge', async () => {
    await drag(-20)
    await expect.poll(sidebarWidth).toBe(244)
    await drag(-200)
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    await expect.poll(sidebarWidth).toBe(SHUT)
    await reload()
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
    await expect.poll(sidebarWidth).toBe(244)
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('收起侧栏')
    await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    // The global command palette opens without changing the remembered sidebar state.
    await page.keyboard.press('Control+k')
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    await palette.waitFor()
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label'))).toBe('搜索会话、文件、Harness 和命令')
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'detached' })
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    // From the window's edge, the shut column is dragged open.
    await drag(250)
    await expect.poll(sidebarWidth).toBe(250)
    await page.locator('.app-shell[data-sidebar="open"]').waitFor()
    await handle().dblclick()
    await expect.poll(sidebarWidth).toBe(264)
  })

  it('slides shut when a drag passes the snap point and slides open when a drag pulls it out again', async () => {
    expect(await sidebarWidth()).toBe(264)
    // Widths that follow the pointer are never under 220, so a frame between the inset and 200 is the column sliding.
    const sliding = (widths: number[]) => widths.filter(width => width > SHUT + 8 && width < 200)
    const shutting = await frames('#session-navigation', () => drag(-200))
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    await expect.poll(sidebarWidth).toBe(SHUT)
    expect(sliding(shutting).length).toBeGreaterThan(0)
    const opening = await frames('#session-navigation', () => drag(300))
    await page.locator('.app-shell[data-sidebar="open"]').waitFor()
    await expect.poll(sidebarWidth).toBe(300)
    expect(sliding(opening).length).toBeGreaterThan(0)
    await handle().dblclick()
    await expect.poll(sidebarWidth).toBe(264)
  })

  it('moves the top bar title one way while the sidebar shuts and opens, never jumping back', async () => {
    const shutting = await titleWhileToggling('收起侧栏')
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    // The opener and 新建会话 unfold with the track, so the title only ever moves left, then only ever right.
    expect(shutting.at(-1)!).toBeLessThan(shutting[0])
    expect(shutting.every((left, index) => index === 0 || left <= shutting[index - 1] + 1)).toBe(true)
    await page.getByRole('button', { name: '展开侧栏', exact: true }).waitFor()
    const opening = await titleWhileToggling('展开侧栏')
    await page.locator('.app-shell[data-sidebar="open"]').waitFor()
    expect(opening.at(-1)!).toBeGreaterThan(opening[0])
    expect(
      opening.every((left, index) => index === 0 || left >= opening[index - 1] - 1),
      JSON.stringify(opening),
    ).toBe(true)
    expect(opening.at(-1)).toBe(shutting[0])
    // Open, the top bar's copies are out of the way: hidden from the accessibility tree and not focusable.
    expect(await page.getByRole('button', { name: '展开侧栏', exact: true }).count()).toBe(0)
  })

  it('keeps one remembered width and the conversation at least 480 wide', async () => {
    await drag(80)
    await expect.poll(sidebarWidth).toBe(344)
    await page.setViewportSize({ width: 1100, height: 900 })
    await expect.poll(sidebarWidth).toBe(344)
    await drag(400)
    await expect.poll(sidebarWidth).toBe(400)
    await page.setViewportSize({ width: 1024, height: 900 })
    await expect.poll(sidebarWidth).toBe(400)
    expect(await paperWidth()).toBeGreaterThanOrEqual(480)
    await page.setViewportSize({ width: 1440, height: 900 })
    await handle().dblclick()
    await expect.poll(sidebarWidth).toBe(264)
  })

  it('opens the first pinned session with Alt+1 after resizing from a filtered phone list', async () => {
    const { sessionId: pinned } = await testHost.host.bridge.createTask({ prompt: '置顶会话', mode: 'chat', requestId: randomUUID() })
    const { sessionId: other } = await testHost.host.bridge.createTask({ prompt: '搜索目标', mode: 'chat', requestId: randomUUID() })
    const owner = await testHost.enroll({ listener: 'unix' })
    await owner.json(`tasks/${pinned}`, { method: 'PATCH', body: { pinned: true } })

    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('.app-shell[data-viewport="phone"]').waitFor()
    await backToPhoneSessions(page)
    const phone = page.locator('.phone-list')
    await phone.getByRole('searchbox', { name: '搜索会话', exact: true }).fill('搜索目标')
    await phone.locator(`[data-task-id="${other}"]`).waitFor()
    await phone.locator(`[data-task-id="${pinned}"]`).waitFor({ state: 'detached' })

    await page.setViewportSize({ width: 1440, height: 900 })
    const sidebar = page.locator('.sidebar')
    const first = sidebar.locator('[data-shelf="pinned"] [data-task-id]').first()
    expect(await first.getAttribute('data-task-id')).toBe(pinned)
    await sidebar.locator(`[data-task-id="${other}"]`).click()
    await page.keyboard.press('Alt+1')
    await expect.poll(() => first.getAttribute('aria-current')).toBe('page')
  })

  it('keeps the next project below the folding project throughout the animation', async () => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.route('**/link/api/snapshot*', async route => {
      const response = await route.fetch()
      const snapshot = (await response.json()) as AppSnapshot
      const workspaces = [
        { id: 'first', name: '项目一', path: '/fixture/first' },
        { id: 'next', name: '项目二', path: '/fixture/next' },
      ]
      const now = Date.now()
      const tasks = Array.from({ length: 12 }, (_, index) => ({
        id: `folding-${index}`,
        title: `项目会话 ${index}`,
        status: 'idle',
        mode: 'agent',
        harnessId: 'standard',
        workspaceId: index < 10 ? 'first' : 'next',
        updatedAt: new Date(now - index * 1000).toISOString(),
      }))
      await route.fulfill({ response, json: { ...snapshot, tasks, catalog: { ...snapshot.catalog, workspaces } } })
    })
    await page.goto(new URL('/link/', page.url()).href)
    const first = page.locator('.session-group[data-shelf="project:first"]')
    const next = page.locator('.session-group[data-shelf="project:next"]')
    await next.getByRole('button', { name: '项目二', exact: true }).waitFor()
    const toggle = first.getByRole('button', { name: '项目一', exact: true })

    // Closing again after reopening caught the move back toward a position from before the last transition.
    for (const open of [false, true, false]) {
      const animationFrames = await toggle.evaluate(async button => {
        if (!(button instanceof HTMLButtonElement)) throw new Error('Expected a project fold button')
        const group = button.closest('.session-group')!
        const following = group.nextElementSibling!
        const body = group.querySelector('.ui-collapse')!
        const frame = () => {
          const box = group.getBoundingClientRect()
          return { gap: following.getBoundingClientRect().top - box.bottom, height: body.getBoundingClientRect().height }
        }
        const samples = [frame()]
        const end = performance.now() + 450
        button.click()
        while (performance.now() < end) {
          await new Promise(requestAnimationFrame)
          samples.push(frame())
        }
        return samples
      })
      const initial = animationFrames[0]
      const final = animationFrames.at(-1)!
      expect(await toggle.getAttribute('aria-expanded')).toBe(String(open))
      expect(initial.gap).toBeGreaterThanOrEqual(0)
      expect(open ? final.height : initial.height).toBeGreaterThan(250)
      expect(open ? initial.height : final.height).toBe(0)
      expect(animationFrames.some(({ height }) => height > 0 && height < Math.max(initial.height, final.height) - 1)).toBe(true)
      expect
        .soft(
          animationFrames.filter(({ gap }) => Math.abs(gap - initial.gap) > 1).map(({ gap }) => Math.round(gap)),
          open ? 'project opening changed the gap' : 'project closing changed the gap',
        )
        .toEqual([])
    }
  })
})

/**
 * The v8 project tree against a Host whose list says what is really happening: compact rows, Home attention ahead of
 * running work, honest accessible status words, folding, and the row actions. The list is rewritten on its way to the
 * page, so a silent run needs no waiting.
 */
describe('session panel', () => {
  let testHost: TestHost
  let browser: Browser
  let page: Page
  let frozen = false

  const now = () => new Date(Date.now()).toISOString()
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
  const base = { updatedAt: ago(3_600_000), harnessId: 'standard', mode: 'agent' as const }
  // As the Host places them (cae787a4): the window title counts the sessions in its 等你处理.
  const attention = (reason: string) => ({ group: 'attention', reason, card: true })
  const tasks = () => [
    { ...base, id: 'read', title: '已读会话', status: 'idle', branch: 'main' },
    { ...base, id: 'failed', title: '失败会话', status: 'failed', branch: 'deps', board: attention('failed') },
    { ...base, id: 'stopped', title: '已停的会话', status: 'cancelled', runOutcome: 'cancelled' },
    {
      ...base,
      id: 'forced',
      title: '强制停止的会话',
      status: 'interrupted',
      runEnd: { reason: 'forced-stop', at: now(), unknownResultCount: 2 },
      board: attention('unknown'),
    },
    {
      ...base,
      id: 'running',
      title: '运行中的会话',
      status: 'running',
      branch: 'main',
      live: { runId: 'r1', activity: 'model', since: ago(1000), runStartedAt: ago(72_000), lastEventAt: now() },
    },
    {
      ...base,
      id: 'stopping',
      title: '停止中的会话',
      status: 'running',
      live: { runId: 'r2', activity: 'cancelling', since: ago(1000), lastEventAt: now() },
    },
    {
      ...base,
      id: 'silent',
      title: '没有动静的会话',
      status: 'running',
      live: { runId: 'r3', activity: 'model', since: ago(180_000), lastEventAt: ago(180_000), silent: true },
      board: { group: 'running' },
    },
    { ...base, id: 'waiting', title: '等你的会话', status: 'waiting-approval', board: attention('approval') },
  ]

  beforeAll(async () => {
    testHost = await startTestHost({ uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web') })
    browser = await chromium.launch(browserLaunchOptions())
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    context.setDefaultTimeout(15_000)
    page = await context.newPage()
    await page.route('**/link/api/snapshot*', async route => {
      if (frozen) return route.abort('connectionreset')
      const response = await route.fetch()
      const snapshot = (await response.json()) as Record<string, unknown>
      await route.fulfill({ response, json: { ...snapshot, tasks: tasks() } })
    })
    await enrollBrowser(page, testHost, { name: '会话面板验收' })
    await page.locator('[data-task-id="read"]').waitFor()
  })

  afterAll(async () => {
    await browser?.close()
    await testHost?.close()
  })

  const row = (id: string) => page.locator(`.session-item:has([data-task-id="${id}"])`)
  const height = (id: string) => row(id).evaluate(element => Math.round(element.getBoundingClientRect().height))

  // The 总览 home's request list went in cae787a4 (看板 shows the Host's groups now, board.e2e); the rows keep what waits.
  it('keeps what waits on the rows while keeping every session in the project tree', async () => {
    // The tab counts the Host's 等你处理: the approval, the failure and the unknown results.
    expect(await page.title()).toBe('(3) Latch')
    expect(await row('forced').locator('.session-item-main').ariaSnapshot()).toContain('2 条结果未知')
    expect(await row('failed').locator('.session-row-glyph').getAttribute('data-tone')).toBe('failed')
    const project = page.locator('nav.session-list .session-group[data-shelf="other"]')
    expect(await project.locator('[data-task-id]').count()).toBe(8)
    expect(await page.locator('nav.session-list .session-group[data-shelf="waiting"]').count()).toBe(0)
    expect(await project.locator('.shelf-head').evaluate(head => getComputedStyle(head).borderBottomStyle)).toBe('none')
  })

  it('keeps compact project rows readable, with a status glyph and accessible Harness, model and state', async () => {
    const muted = await row('read').evaluate(item => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--muted)'
      item.append(probe)
      const value = getComputedStyle(probe).color
      probe.remove()
      return value
    })
    expect(
      await row('read')
        .locator('.session-row-glyph')
        .evaluate(item => getComputedStyle(item).color),
    ).toBe(muted)
    await row('read').locator('.session-title').hover()
    const rowTip = page.getByRole('tooltip').filter({ hasText: /已读会话.*main/u })
    await rowTip.waitFor()
    for (const id of ['read', 'stopped', 'running', 'failed', 'waiting', 'silent', 'stopping', 'forced']) {
      expect(await height(id)).toBe(34)
      expect(await row(id).locator('.session-row-glyph').isVisible()).toBe(true)
      expect(await row(id).locator('.session-meta').isVisible()).toBe(false)
      expect(await row(id).locator('.session-status').isVisible()).toBe(false)
      // The leading icon is the session's Harness (the built-in one here); no model is named that none reported.
      expect(await row(id).locator('.session-row-glyph .brand-tile').isVisible()).toBe(true)
      expect(await row(id).locator('.session-item-main').ariaSnapshot()).not.toContain('默认模型')
    }
    // State is a mark on the icon's corner, only where there is one; a row at rest or after a plain stop has none.
    for (const id of ['read', 'stopped']) expect(await row(id).locator('.session-row-state').count()).toBe(0)
    for (const id of ['running', 'stopping', 'failed', 'waiting', 'silent', 'forced'])
      expect(await row(id).locator('.session-row-state').isVisible()).toBe(true)
    expect(await row('waiting').locator('.session-row-glyph').getAttribute('data-tone')).toBe('waiting')
    expect(await row('silent').locator('.session-row-glyph').getAttribute('data-tone')).toBe('running')
    expect(await row('forced').locator('.session-row-glyph').getAttribute('data-tone')).toBe('waiting')
    expect(await row('failed').locator('.session-row-glyph').getAttribute('data-tone')).toBe('failed')
    const red = await row('failed').evaluate(item => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--red)'
      item.append(probe)
      const value = getComputedStyle(probe).color
      probe.remove()
      return value
    })
    expect(
      await row('failed')
        .locator('.session-row-state')
        .evaluate(item => getComputedStyle(item).color),
    ).toBe(red)
    expect(await row('running').locator('.session-item-main').ariaSnapshot()).toContain('在等模型')
    expect(await row('forced').locator('.session-item-main').ariaSnapshot()).toContain('2 条结果未知')
  })

  it('says only what the Host said: what the run does on the clock of the whole run, 正在停止 until settled, then 已停止', async () => {
    await expect.poll(() => row('running').locator('.ui-status-word').textContent()).toMatch(/^在等模型 1:1\d$/)
    expect(await row('stopping').locator('.ui-status-word').textContent()).toBe('正在停止')
    expect(await row('stopped').locator('.ui-status-word').textContent()).toBe('已停止')
    expect(await row('forced').locator('.ui-status-word').textContent()).toBe('已强制停止')
    expect(await row('forced').locator('.session-meta').textContent()).toContain('2 条结果未知')
  })

  it('changes a running row at most once a second', async () => {
    const changes = await row('running')
      .locator('.ui-status-word')
      .evaluate(
        word =>
          new Promise<number[]>(done => {
            const at: number[] = []
            const observer = new MutationObserver(() => at.push(performance.now()))
            observer.observe(word, { subtree: true, childList: true, characterData: true })
            setTimeout(() => {
              observer.disconnect()
              done(at)
            }, 3500)
          }),
      )
    expect(changes.length).toBeGreaterThan(0)
    for (let index = 1; index < changes.length; index++) expect(changes[index]! - changes[index - 1]!).toBeGreaterThan(800)
  })

  it('folds a shelf and remembers it on this device', async () => {
    const shelf = page.locator('.session-group[data-shelf="other"]')
    const toggle = shelf.locator('.shelf-toggle')
    await toggle.click()
    await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('false')
    await shelf.locator('.shelf-count').waitFor()
    await row('read').waitFor({ state: 'hidden' })
    // Folded, the count carries the most pressing mark of what it hides, and the name's hover says what is in there.
    expect(await shelf.locator('.shelf-mark').getAttribute('data-state')).toBe('waiting')
    await page.mouse.move(720, 450)
    expect(await tooltipText(page, toggle)).toMatch(/^2 个等你处理 · 1 个失败 · 3 个运行中/u)
    await page.reload()
    await connected(page)
    await expect.poll(() => shelf.locator('.shelf-toggle').getAttribute('aria-expanded')).toBe('false')
    await shelf.locator('.shelf-toggle').click()
    await row('read').waitFor()
  })

  it('reveals 置顶, 归档 and ⋯ on hover without clipping status text', async () => {
    await row('read').hover()
    await expect
      .poll(() =>
        row('read')
          .locator('.session-actions')
          .evaluate(item => getComputedStyle(item).opacity),
      )
      .toBe('1')
    await expect
      .poll(() =>
        row('read')
          .locator('.session-status')
          .evaluate(item => getComputedStyle(item).opacity),
      )
      .toBe('0')
    await row('read').getByRole('button', { name: '置顶：已读会话', exact: true }).waitFor()
    await row('read').getByRole('button', { name: '归档：已读会话', exact: true }).waitFor()
    await row('read').getByRole('button', { name: '更多操作：已读会话', exact: true }).waitFor()
    await page.locator('.workbench-home').hover()
  })

  it('opens the palette from 搜索', async () => {
    await page.locator('.sidebar-top').getByRole('button', { name: '搜索', exact: true }).click()
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    await palette.waitFor()
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'detached' })
  })

  it('draws nothing live while the connection is down, only when it last knew', async () => {
    frozen = true
    await page.context().setOffline(true)
    await expect.poll(() => row('running').locator('.session-item-main').ariaSnapshot()).toContain('状态未更新')
    expect(await row('running').locator('.session-frozen').textContent()).toMatch(/^上次确认 \d\d:\d\d$/)
    expect(await row('running').locator('.ui-spinner').count()).toBe(0)
    expect(await row('waiting').locator('.session-item-main').ariaSnapshot()).toContain('状态未更新')
    // Frozen, what waits still stands out from what merely ran.
    expect(await row('waiting').evaluate(item => item.classList.contains('is-strong'))).toBe(true)
    expect(await row('running').evaluate(item => item.classList.contains('is-strong'))).toBe(false)
    expect(await row('failed').locator('.session-item-main').ariaSnapshot()).toContain('失败')
    await page.context().setOffline(false)
    frozen = false
    await row('running').locator('.session-row-glyph .ui-spinner').waitFor()
  })
})

describe('a notification ahead of the page', () => {
  it('reaches the request of a session the page lists but has not yet seen ask', async () => {
    const plugin: HarnessPlugin = {
      id: 'asking-model',
      name: 'Asking fixture',
      version: '1',
      description: 'Only local test responses.',
      activate(context) {
        context.registerProvider({
          id: 'asking-model',
          name: 'Asking fixture',
          model: 'fixture',
          async *stream() {
            yield { type: 'tool-call', call: { id: randomUUID(), name: 'write_report', arguments: {} } }
            yield { type: 'finish', reason: 'tool-calls' }
          },
        })
      },
    }
    const host = await startTestHost({ uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web'), plugins: [plugin] })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: '请求批准', mode: 'agent', model: { providerId: 'asking-model', model: 'fixture' }, requestId: randomUUID() },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).approvals.length, { timeout: 10_000 }).toBe(1)
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      const name = '通知验收'
      await enrollBrowser(page, host, { name, scopes: ['view', 'run', 'approve:standard'] })
      const deviceId = host.host.security.devices.list().find(device => device.name === name)!.id
      expect((await owner.confirmed('devices/' + deviceId, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await page.addInitScript(() => {
        const notifications = {
          subscribe: (callback: (id: string) => void) => {
            Reflect.set(window, 'notificationClick', callback)
            return () => {}
          },
        }
        Object.defineProperty(window, 'latchShell', { value: { kind: 'electron', devMode: false, platform: 'darwin', notifications } })
      })
      let behind = true
      await page.route('**/link/api/snapshot*', async route => {
        const reading = behind
        const response = await route.fetch()
        const snapshot = (await response.json()) as AppSnapshot
        if (!reading) {
          // The answer comes after the click has been handled, as it does over any real connection.
          await new Promise(done => setTimeout(done, 400))
          return route.fulfill({ response, json: snapshot })
        }
        const tasks = snapshot.tasks.map(task => (task.id === sessionId ? { ...task, status: 'running' as const } : task))
        return route.fulfill({ response, json: { ...snapshot, tasks, approvals: [] } })
      })
      await page.reload()
      await page.locator(`[data-task-id="${sessionId}"]`).waitFor()
      behind = false
      await page.evaluate(id => (Reflect.get(window, 'notificationClick') as (id: string) => void)(id), sessionId)
      await page.locator(`[data-task-id="${sessionId}"][aria-current="page"]`).waitFor()
      await page.locator('.transcript [data-approval-target]').waitFor()
    } finally {
      await browser.close()
      await host.close()
    }
  })
})
