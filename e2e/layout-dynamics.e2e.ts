import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromium, type Page } from '@playwright/test'
import { expect, test } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { clippedOnTheRight, settleShell } from './helpers/layout.ts'

const OUT = 'test-results/layout-dynamics'

/** A user message quoting a line of code far wider than any window, and a long reply with a table and a long path. */
const WIDE = [
  'echo 宽内容',
  '',
  '```ts',
  `const line = '${'x'.repeat(400)}'`,
  '```',
  '',
  '| 列一 | 列二 | 列三 |',
  '| --- | --- | --- |',
  `| ${'很长的单元格内容'.repeat(6)} | \`${'inline'.repeat(20)}\` | b |`,
  '',
  `一个很长的路径 \`/Users/someone/projects/${'deep/'.repeat(40)}file.ts\` 和 https://example.com/${'a'.repeat(300)}`,
].join('\n')
/** An unconfirmed submission keeps the draft on one line in its card, so a long one is as wide as its text. */
const DRAFT = `断线的消息 ${'很长的草稿'.repeat(40)}`

/** Nothing reaches past the window or is cut off by the box that holds it, and the composer stays inside the conversation. */
async function fits(page: Page, step: string): Promise<void> {
  await settleShell(page)
  const geometry = await page.evaluate(() => {
    const visible = (selector: string) =>
      [...document.querySelectorAll<HTMLElement>(selector)].find(item => item.getClientRects().length > 0)
    const conversation = visible('main.workspace')!.getBoundingClientRect()
    const composer = visible('.composer')!.getBoundingClientRect()
    const card = visible('.pending-submission')?.getBoundingClientRect()
    return {
      page: document.documentElement.scrollWidth <= innerWidth,
      conversation: conversation.right <= innerWidth + 1,
      composer: composer.right <= Math.min(conversation.right, innerWidth) + 1,
      card: card === undefined || card.right <= Math.min(conversation.right, innerWidth) + 1,
    }
  })
  expect({ step, ...geometry }).toEqual({ step, page: true, conversation: true, composer: true, card: true })
  const clipped = (await clippedOnTheRight(page)).filter(line => !line.includes('middle-ellipsis'))
  expect({ step, clipped }).toEqual({ step, clipped: [] })
}

/** A project in a git repository with one finished session whose content is far wider than any window. */
async function studio(host: Awaited<ReturnType<typeof startTestHost>>): Promise<{ sessionId: string }> {
  const owner = await host.enroll({ listener: 'unix' })
  await owner.confirmedJson('agents', {
    method: 'POST',
    body: { id: 'fake-agent', name: 'Fake Agent', command: process.execPath, args: [FAKE_ACP_AGENT] },
  })
  const project = join(host.root, 'studio')
  await mkdir(project)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
      cwd: project,
      stdio: 'pipe',
    })
  git('init', '-q')
  await writeFile(join(project, 'README.md'), '# studio\n')
  git('add', '-A')
  git('commit', '-qm', 'first')
  expect((await owner.addFolders({ paths: [project] })).ok).toBe(true)
  const workspaces = await owner.json<{ workspaces: Array<{ id: string; path: string }> }>('workspaces')
  const workspaceId = workspaces.workspaces.find(item => item.path.endsWith('/studio'))!.id
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { harnessId: 'fake-agent', prompt: WIDE, requestId: randomUUID(), workspaceId },
  })
  await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')
  return { sessionId }
}

interface ShellFrame {
  sidebar: string | null
  held: boolean
  arming: boolean
  column: number
  /** Top and height of each named part, so a part that moves up or down or changes height shows. */
  parts: string
}

/** One entry per painted frame until the returned function is called: the shell's state and where the named parts sit. */
async function recordFrames(page: Page, parts: string[]): Promise<() => Promise<ShellFrame[]>> {
  await page.evaluate(selectors => {
    const shell = document.querySelector<HTMLElement>('.app-shell')!
    const column = document.querySelector<HTMLElement>('#session-navigation')!
    const frames: ShellFrame[] = []
    let recording = true
    const frame = () => {
      if (!recording) return
      frames.push({
        sidebar: shell.getAttribute('data-sidebar'),
        held: shell.hasAttribute('data-resizing'),
        arming: shell.hasAttribute('data-sidebar-arming'),
        column: Math.round(column.getBoundingClientRect().width),
        parts: selectors
          .map(selector => {
            const part = [...document.querySelectorAll<HTMLElement>(selector)].find(item => item.getClientRects().length > 0)
            const box = part?.getBoundingClientRect()
            return box ? `${Math.round(box.top)}/${Math.round(box.height)}` : '-'
          })
          .join(' '),
      })
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
    Object.assign(window, {
      stopShellFrames: () => {
        recording = false
        return frames
      },
    })
  }, parts)
  return () => page.evaluate(() => (window as unknown as { stopShellFrames: () => ShellFrame[] }).stopShellFrames())
}

/** Move the held pointer through the stops slowly enough for every frame to paint, resting at each one. */
async function travel(page: Page, from: number, y: number, stops: number[]): Promise<void> {
  let x = from
  for (const stop of stops) {
    for (let step = 1; step <= 8; step++) {
      await page.mouse.move(x + ((stop - x) * step) / 8, y)
      await page.waitForTimeout(16)
    }
    x = stop
    await page.waitForTimeout(240)
  }
}

/** Values in order with repeats folded, so [a, a, b, b, a] reads [a, b, a]. */
const runs = <T>(values: T[]): T[] => values.filter((value, index) => index === 0 || value !== values[index - 1])

async function drag(page: Page, selector: string, dx: number): Promise<void> {
  const box = (await page.locator(selector).boundingBox())!
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  for (let step = 1; step <= 10; step++) await page.mouse.move(x + (dx * step) / 10, y)
  await page.mouse.up()
}

test('dragging both panes to their extremes and resizing the window never pushes the conversation past the window', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const { sessionId } = await studio(host)

    for (const colorScheme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme, reducedMotion: 'reduce' }),
        page = await context.newPage()
      await enrollBrowser(page, host, { name: `布局 ${colorScheme}` })
      // The submission never arrives, so it stays unconfirmed with its draft in the card above the composer.
      await page.route(`**/link/api/tasks/${sessionId}/prompt`, route => route.abort('failed'))
      await page.locator(`[data-task-id="${sessionId}"]`).first().click()
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      await input.fill(DRAFT)
      await input.press('Enter')
      await page
        .locator('.pending-submission')
        .filter({ visible: true })
        .getByRole('button', { name: '重试这次提交', exact: true })
        .waitFor()
      const toggle = page.getByRole('button', { name: '侧边面板', exact: true })
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
      await page.locator('.inspector-resize').waitFor()
      await fits(page, 'panel open')

      await page.setViewportSize({ width: 2560, height: 1024 })
      await settleShell(page)
      await drag(page, '.inspector-resize', -2000)
      await fits(page, 'wide inspector')
      expect((await page.locator('.inspector-column').boundingBox())!.width).toBe(2560 - 8 - 264 - 440)
      expect((await page.locator('main.workspace').boundingBox())!.width).toBe(440)
      await page.screenshot({ path: `${OUT}/wide-2560-${colorScheme}.png` })
      await page.locator('.inspector-resize').dblclick()
      await page.setViewportSize({ width: 1440, height: 900 })
      await settleShell(page)

      // Both edges to their extremes and back, in both orders.
      await drag(page, '.sidebar-resize', 400)
      await fits(page, 'sidebar widest')
      await drag(page, '.inspector-resize', -900)
      await fits(page, 'panel widest')
      await drag(page, '.inspector-resize', 900)
      await fits(page, 'panel narrowest')
      await drag(page, '.sidebar-resize', 400)
      await drag(page, '.inspector-resize', -900)
      await fits(page, 'both widest')
      // Reserve the frame gutter, minimum panel and minimum conversation first.
      expect((await page.locator('#session-navigation').boundingBox())!.width).toBe(1440 - 8 - 360 - 440)
      await drag(page, '.sidebar-resize', -640)
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-sidebar')).toBe('collapsed')
      await fits(page, 'sidebar snapped shut')
      await page.getByRole('button', { name: '展开侧栏', exact: true }).filter({ visible: true }).first().click()
      await fits(page, 'sidebar open again')

      // The owner's case: the panel shut after the drags.
      await toggle.click()
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBeNull()
      await fits(page, 'panel closed')
      await page.screenshot({ path: `${OUT}/closed-1440-${colorScheme}.png` })

      for (const width of [1920, 1280, 1024, 900, 768, 600, 390, 600, 768, 900, 1024, 1280, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        await fits(page, `closed at ${width}`)
        if (width === 1024) await page.screenshot({ path: `${OUT}/closed-1024-${colorScheme}.png` })
      }
      await toggle.click()
      await fits(page, 'panel reopened')
      for (const width of [1280, 1024, 900, 768, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        await fits(page, `open at ${width}`)
      }

      // A drag still held while the window crosses a breakpoint that removes its handle ends there instead of staying held.
      for (const selector of ['.inspector-resize', '.sidebar-resize']) {
        const box = (await page.locator(selector).boundingBox())!
        await page.mouse.move(box.x + 3, box.y + 100)
        await page.mouse.down()
        await page.mouse.move(box.x + (selector === '.sidebar-resize' ? 80 : -80), box.y + 100)
        await page.setViewportSize({ width: 900, height: 900 })
        await page.mouse.up()
        await expect.poll(() => page.locator('.app-shell').getAttribute('data-resizing')).toBeNull()
        await fits(page, `${selector} cut short at 900`)
        await page.setViewportSize({ width: 1440, height: 900 })
        await expect.poll(() => page.locator('.app-shell').getAttribute('data-resizing')).toBeNull()
        await fits(page, `${selector} cut short, back at 1440`)
      }
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 240_000)

test('a held sidebar edge never moves the page up or down, and collapsing or expanding slides smoothly', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const { sessionId } = await studio(host)
    // Motion on: a part that slides into place late is what this case is for.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' }),
      page = await context.newPage()
    await enrollBrowser(page, host, { name: '拖拽' })
    await page.locator(`[data-task-id="${sessionId}"]`).first().click()
    await page.locator('.transcript').filter({ visible: true }).waitFor()
    await settleShell(page)
    const shell = page.locator('.app-shell'),
      column = page.locator('#session-navigation')
    const open = (await column.boundingBox())!.width
    const session = ['main.workspace .topbar', '.transcript', '.composer']

    const box = (await page.locator('.sidebar-resize').boundingBox())!
    const x = box.x + box.width / 2,
      y = box.y + 200
    let stop = await recordFrames(page, session)
    await page.mouse.move(x, y)
    await page.mouse.down()
    // To the minimum, past the snap point, back above it, past it again, and let go there.
    await travel(page, x, y, [x - 44, x - 150, x - 60, x - 160])
    const held = (await stop()).filter(frame => frame.held)
    expect(held.length).toBeGreaterThan(20)
    expect(runs(held.map(frame => frame.parts))).toHaveLength(1)
    expect(runs(held.map(frame => frame.sidebar))).toEqual(['open'])
    expect(Math.min(...held.map(frame => frame.column))).toBe(220)
    expect(runs(held.map(frame => frame.arming))).toEqual([false, true, false, true])

    stop = await recordFrames(page, session)
    await page.mouse.up()
    await expect.poll(() => shell.getAttribute('data-sidebar')).toBe('collapsed')
    await page.waitForTimeout(400)
    const shut = await stop()
    const collapsedWidth = shut.at(-1)!.column
    // Smooth fold: passes through intermediate widths monotonically from the dragged minimum down to the rail width.
    const shutWidths = shut.map(frame => frame.column)
    expect(shutWidths.some(width => width > collapsedWidth && width < 220)).toBe(true)
    expect(shutWidths.every((width, index) => index === 0 || width <= shutWidths[index - 1]! + 1)).toBe(true)
    expect(shut.at(-1)).toMatchObject({ sidebar: 'collapsed', held: false, arming: false })

    stop = await recordFrames(page, session)
    await page.getByRole('button', { name: '展开侧栏', exact: true }).filter({ visible: true }).first().click()
    await expect.poll(() => shell.getAttribute('data-sidebar')).toBe('open')
    await page.waitForTimeout(400)
    const reopened = await stop()
    const reopenWidths = reopened.map(frame => frame.column)
    expect(reopenWidths.some(width => width > collapsedWidth && width < open)).toBe(true)
    expect(reopenWidths.every((width, index) => index === 0 || width >= reopenWidths[index - 1]! - 1)).toBe(true)
    // The width it had before the drag, not the minimum the drag passed through.
    expect(reopened.at(-1)).toMatchObject({ sidebar: 'open', column: open, parts: held[0]!.parts })

    // The project page: its head and goal strip keep one line at every width the column passes through.
    await page.getByRole('button', { name: '打开项目 studio', exact: true }).click()
    await page.locator('.project-workspace .pj-context').waitFor()
    await settleShell(page)
    const edge = (await page.locator('.sidebar-resize').boundingBox())!
    const from = edge.x + edge.width / 2
    stop = await recordFrames(page, ['.pj-head', '.pj-context', '.pj-main'])
    await page.mouse.move(from, y)
    await page.mouse.down()
    await travel(page, from, y, [from + 320, from - 30])
    const widened = (await stop()).filter(frame => frame.held)
    await page.mouse.up()
    expect(widened.length).toBeGreaterThan(20)
    expect(Math.max(...widened.map(frame => frame.column))).toBeGreaterThan(open + 100)
    expect(widened[0]!.parts).not.toContain('-')
    expect(runs(widened.map(frame => frame.parts))).toHaveLength(1)
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
}, 120_000)

test('resize handles keep their line inside the straight border of rounded frames and sheets', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const { sessionId } = await studio(host)
    for (const colorScheme of ['light', 'dark'] as const) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme }),
        page = await context.newPage()
      await enrollBrowser(page, host, { name: `边缘 ${colorScheme}` })
      await page.locator(`[data-task-id="${sessionId}"]`).first().click()
      await page.locator('.transcript').filter({ visible: true }).waitFor()
      await settleShell(page)

      const alignedSidebar = await page.evaluate(() => {
        const handle = document.querySelector<HTMLElement>('.sidebar-resize')!.getBoundingClientRect()
        const edge = document.querySelector<HTMLElement>('.stage-outline > [data-edge="left"]')!.getBoundingClientRect()
        const collapse = document.querySelector<HTMLElement>('.titlebar-lead [aria-controls="session-navigation"]')!.getBoundingClientRect()
        return {
          top: Math.abs(handle.top - edge.top),
          bottom: Math.abs(handle.bottom - edge.bottom),
          center: Math.abs(handle.left + 3 - edge.right + 1),
          clearOfCollapseButton: handle.left > collapse.right,
        }
      })
      expect(alignedSidebar.top).toBeLessThanOrEqual(0.5)
      expect(alignedSidebar.bottom).toBeLessThanOrEqual(0.5)
      expect(alignedSidebar.center).toBeLessThanOrEqual(0.5)
      expect(alignedSidebar.clearOfCollapseButton).toBe(true)

      // Drag the sidebar and check the bottom-left gutter below the rounded corner stays clear of the handle's line.
      const handleBox = (await page.locator('.sidebar-resize').boundingBox())!
      await page.mouse.move(handleBox.x + 3, handleBox.y + 120)
      await page.mouse.down()
      await page.mouse.move(handleBox.x + 60, handleBox.y + 120)
      await page.locator('.sidebar-resize[data-dragging]').waitFor()
      await page.screenshot({ path: `${OUT}/sidebar-drag-${colorScheme}.png` })
      const dragMetrics = await page.evaluate(() => {
        const handle = document.querySelector<HTMLElement>('.sidebar-resize')!.getBoundingClientRect()
        const edge = document.querySelector<HTMLElement>('.stage-outline > [data-edge="left"]')!.getBoundingClientRect()
        const topEdge = document.querySelector<HTMLElement>('.stage-outline > [data-edge="top"]')!.getBoundingClientRect()
        const bottomEdge = document.querySelector<HTMLElement>('.stage-outline > [data-edge="bottom"]')!.getBoundingClientRect()
        return {
          topDelta: Math.abs(handle.top - edge.top),
          bottomDelta: Math.abs(handle.bottom - edge.bottom),
          clearOfTopCorner: handle.top >= topEdge.bottom - 0.5,
          clearOfBottomCorner: handle.bottom <= bottomEdge.top + 0.5,
        }
      })
      expect(dragMetrics).toEqual({
        topDelta: expect.any(Number),
        bottomDelta: expect.any(Number),
        clearOfTopCorner: true,
        clearOfBottomCorner: true,
      })
      expect(dragMetrics.topDelta).toBeLessThanOrEqual(0.5)
      expect(dragMetrics.bottomDelta).toBeLessThanOrEqual(0.5)
      await page.mouse.up()

      // Board-on-stage in the rail frame keeps the same aligned handle geometry.
      await page.getByRole('button', { name: '全局看板', exact: true }).click()
      await page.locator('.board-surface').filter({ visible: true }).waitFor()
      await settleShell(page)
      const boardSidebar = await page.evaluate(() => {
        const handle = document.querySelector<HTMLElement>('.sidebar-resize')!.getBoundingClientRect()
        const edge = document.querySelector<HTMLElement>('.stage-outline > [data-edge="left"]')!.getBoundingClientRect()
        return { top: Math.abs(handle.top - edge.top), bottom: Math.abs(handle.bottom - edge.bottom) }
      })
      expect(boardSidebar.top).toBeLessThanOrEqual(0.5)
      expect(boardSidebar.bottom).toBeLessThanOrEqual(0.5)
      await page.locator(`[data-task-id="${sessionId}"]`).first().click()
      await page.locator('.transcript').filter({ visible: true }).waitFor()
      await settleShell(page)

      // Open the inspector: docked at 1440px stays inside the stage frame; sheet at 1024px stops clear of its rounded corners.
      const toggle = page.getByRole('button', { name: '侧边面板', exact: true })
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
      await page.locator('.app-shell[data-inspector="open"] > .inspector-resize').waitFor()
      await settleShell(page)
      const docked = await page.evaluate(() => {
        const handle = document.querySelector<HTMLElement>('.inspector-resize')!.getBoundingClientRect()
        const topEdge = document.querySelector<HTMLElement>('.stage-outline > [data-edge="top"]')!.getBoundingClientRect()
        const bottomEdge = document.querySelector<HTMLElement>('.stage-outline > [data-edge="bottom"]')!.getBoundingClientRect()
        return { top: Math.abs(handle.top - topEdge.top), bottom: Math.abs(handle.bottom - bottomEdge.bottom) }
      })
      expect(docked.top).toBeLessThanOrEqual(0.5)
      expect(docked.bottom).toBeLessThanOrEqual(0.5)

      await page.setViewportSize({ width: 1024, height: 900 })
      await page.locator('.app-shell[data-inspector="sheet"] .inspector-resize').waitFor()
      await settleShell(page)
      const sheetBox = (await page.locator('.inspector-resize').boundingBox())!
      await page.mouse.move(sheetBox.x + 3, sheetBox.y + 120)
      await page.mouse.down()
      await page.locator('.inspector-resize[data-dragging]').waitFor()
      await page.screenshot({ path: `${OUT}/inspector-sheet-drag-${colorScheme}.png` })
      const sheet = await page.evaluate(() => {
        const handle = document.querySelector<HTMLElement>('.inspector-resize')!.getBoundingClientRect()
        const panel = document.querySelector<HTMLElement>('.inspector-column')!.getBoundingClientRect()
        const radius = Number.parseFloat(getComputedStyle(document.querySelector<HTMLElement>('.inspector-column')!).borderTopLeftRadius)
        return {
          topGap: Math.abs(handle.top - (panel.top + radius)),
          bottomGap: Math.abs(panel.bottom - radius - handle.bottom),
        }
      })
      await page.mouse.up()
      expect(sheet.topGap).toBeLessThanOrEqual(0.5)
      expect(sheet.bottomGap).toBeLessThanOrEqual(0.5)
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 120_000)

interface PanelSlideFrame {
  inspectorWidth: number
  workspaceRight: number
  titleLineWidth: number
  transcriptCenterDelta: number
  maxMessageOverflow: number
  holdingWidth: boolean
  paneMoving: boolean
  bottomGap: number
}

async function recordPanelSlide(page: Page): Promise<() => Promise<PanelSlideFrame[]>> {
  await page.evaluate(() => {
    const frames: PanelSlideFrame[] = []
    const visible = (selector: string) =>
      [...document.querySelectorAll<HTMLElement>(selector)].find(item => item.getClientRects().length > 0)
    const workspace = visible('main.workspace')!
    const inspector = document.querySelector<HTMLElement>('.inspector-column')!
    const scroller = visible('main.workspace .transcript')!
    const content = scroller.querySelector<HTMLElement>('.transcript-content')!
    // Registered after the app's own ResizeObservers, so it samples the exact post-ResizeObserver geometry that paints.
    const sample = () => {
      const titleLine = visible('main.workspace .topbar-title-line')!
      const composer = visible('main.workspace .composer')!
      const wsRect = workspace.getBoundingClientRect()
      const contentRect = content.getBoundingClientRect()
      const composerRect = composer.getBoundingClientRect()
      const messages = [...content.querySelectorAll<HTMLElement>('.message-user, .turn-reply')].filter(el => el.getClientRects().length > 0)
      const maxMessageRight = messages.reduce((max, el) => Math.max(max, el.getBoundingClientRect().right), wsRect.left)
      frames.push({
        inspectorWidth: Math.round(inspector.getBoundingClientRect().width),
        workspaceRight: Math.round(wsRect.right),
        titleLineWidth: Math.round(titleLine.getBoundingClientRect().width),
        transcriptCenterDelta: Math.abs(contentRect.left + contentRect.width / 2 - (composerRect.left + composerRect.width / 2)),
        maxMessageOverflow: Math.max(0, maxMessageRight - wsRect.right),
        holdingWidth: scroller.hasAttribute('data-holding-width') || content.hasAttribute('data-hold-width'),
        paneMoving: scroller.hasAttribute('data-pane-moving'),
        bottomGap: Math.max(0, scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight),
      })
    }
    const observer = new ResizeObserver(sample)
    observer.observe(inspector)
    observer.observe(workspace)
    observer.observe(scroller)
    observer.observe(content, { box: 'border-box' })
    Object.assign(window, {
      stopPanelSlide: () => {
        observer.disconnect()
        sample()
        return frames
      },
    })
  })
  return () => page.evaluate(() => (window as unknown as { stopPanelSlide: () => PanelSlideFrame[] }).stopPanelSlide())
}

test('animated right-panel open and close keep the conversation centered, unclipped, pinned to bottom, and free of title-width snaps', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { sessionId } = await studio(host)
    for (let turn = 0; turn < 4; turn++) {
      await owner.json(`tasks/${sessionId}/prompt`, {
        method: 'POST',
        body: {
          prompt: `补充第 ${turn + 1} 轮宽段落说明：${'多列过渡与右侧抽屉收展稳定性验证 '.repeat(10)}`,
          requestId: randomUUID(),
        },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 20_000 }).toBe('idle')
    }

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' }),
      page = await context.newPage()
    await enrollBrowser(page, host, { name: '右侧栏动画' })
    await page.locator(`[data-task-id="${sessionId}"]`).first().click()
    await page.locator('.transcript').filter({ visible: true }).waitFor()
    await settleShell(page)

    const toggle = page.getByRole('button', { name: '侧边面板', exact: true })
    if ((await toggle.getAttribute('aria-pressed')) === 'true') {
      await toggle.click()
      await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBeNull()
      await settleShell(page)
    }

    // Animated open: column narrows below 840px smoothly without freezing old DOM width, clipping messages, or losing bottom follow.
    let stop = await recordPanelSlide(page)
    await toggle.click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBe('open')
    await page.waitForTimeout(340)
    const opened = await stop()
    expect(opened.some(frame => frame.inspectorWidth > 0 && frame.inspectorWidth < 380)).toBe(true)
    expect(opened.some(frame => frame.paneMoving)).toBe(true)
    expect(opened.every(frame => !frame.holdingWidth)).toBe(true)
    expect(opened.every(frame => frame.transcriptCenterDelta <= 2)).toBe(true)
    expect(opened.every(frame => frame.maxMessageOverflow <= 1.5)).toBe(true)
    expect(opened.every(frame => frame.bottomGap <= 2.5)).toBe(true)
    expect(opened.at(-1)!.paneMoving).toBe(false)

    // Animated close: title available width widens monotonically (no Frame-0 truncation dip), zero right-void offset, zero scroll jump.
    const openTitleWidth = opened.at(-1)!.titleLineWidth
    stop = await recordPanelSlide(page)
    await toggle.click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBeNull()
    await page.waitForTimeout(300)
    const closed = await stop()
    expect(closed.some(frame => frame.inspectorWidth > 0 && frame.inspectorWidth < 380)).toBe(true)
    expect(closed.every(frame => !frame.holdingWidth)).toBe(true)
    expect(closed.every(frame => frame.transcriptCenterDelta <= 2)).toBe(true)
    expect(closed.every(frame => frame.maxMessageOverflow <= 1.5)).toBe(true)
    expect(closed.every(frame => frame.bottomGap <= 2.5)).toBe(true)
    expect(closed.every(frame => frame.titleLineWidth >= openTitleWidth - 2)).toBe(true)
    expect(closed.every((frame, index) => index === 0 || frame.titleLineWidth >= closed[index - 1]!.titleLineWidth - 2)).toBe(true)
    expect(closed.at(-1)!.paneMoving).toBe(false)

    // Mid-flight reversal (rapid double-toggle): reversing 75ms into opening stays centered, unclipped, and pinned to bottom.
    stop = await recordPanelSlide(page)
    await toggle.click()
    await page.waitForTimeout(75)
    await toggle.click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBeNull()
    await page.waitForTimeout(300)
    const reversed = await stop()
    expect(reversed.some(frame => frame.inspectorWidth > 20 && frame.inspectorWidth < 380)).toBe(true)
    expect(reversed.every(frame => !frame.holdingWidth)).toBe(true)
    expect(reversed.every(frame => frame.transcriptCenterDelta <= 2)).toBe(true)
    expect(reversed.every(frame => frame.maxMessageOverflow <= 1.5)).toBe(true)
    expect(reversed.every(frame => frame.bottomGap <= 2.5)).toBe(true)
    expect(reversed.at(-1)!.inspectorWidth).toBe(0)
    expect(reversed.at(-1)!.paneMoving).toBe(false)

    // Scrolled-up `read` mode: opening and closing the right panel keeps the top visible turn anchored without snapping to bottom.
    const scrollerBox = (await page.locator('main.workspace .transcript').boundingBox())!
    await page.mouse.move(scrollerBox.x + scrollerBox.width / 2, scrollerBox.y + scrollerBox.height / 2)
    await page.mouse.wheel(0, -420)
    await page.waitForTimeout(120)
    const anchorBefore = await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>('main.workspace .transcript')!
      const sTop = scroller.getBoundingClientRect().top
      const rows = [...scroller.querySelectorAll<HTMLElement>('[data-message-id]')].filter(el => el.getClientRects().length > 0)
      const hit = rows.find(el => el.getBoundingClientRect().bottom > sTop + 24)!
      return {
        id: hit.dataset.messageId!,
        relTop: hit.getBoundingClientRect().top - sTop,
        scrollTop: scroller.scrollTop,
        bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      }
    })
    expect(anchorBefore.bottomGap).toBeGreaterThan(120)
    await toggle.click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBe('open')
    await page.waitForTimeout(320)
    await toggle.click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-inspector')).toBeNull()
    await page.waitForTimeout(300)
    const anchorAfter = await page.evaluate(id => {
      const scroller = document.querySelector<HTMLElement>('main.workspace .transcript')!
      const sTop = scroller.getBoundingClientRect().top
      const hit = scroller.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`)!
      return {
        relTop: hit.getBoundingClientRect().top - sTop,
        bottomGap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      }
    }, anchorBefore.id)
    expect(anchorAfter.bottomGap).toBeGreaterThan(120)
    expect(Math.abs(anchorAfter.relTop - anchorBefore.relTop)).toBeLessThanOrEqual(8)

    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
}, 120_000)
