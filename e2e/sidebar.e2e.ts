import { chromium, type Browser, type BrowserContext, type Page, type Request } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { latchEnv } from '@latch-code/host/env'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { backToPhoneSessions, reachable, showShelvesWhole, tooltipText } from './helpers/layout.ts'
import { useClassicNavigation } from './helpers/workbench.ts'

const OUT = 'test-results/sidebar'

async function addProject(host: TestHost, owner: TestDevice, name: string) {
  const path = join(host.root, name)
  await mkdir(path)
  const response = await owner.addFolders({ name, paths: [path] })
  expect(response.status).toBe(201)
  const { workspace }: { workspace: { id: string } } = await response.json()
  return workspace.id
}

/**
 * The sidebar from 1024px: dragging its edge, double-click reset, the keyboard steps and snapping shut (sliding, not
 * jumping), with the width remembered on this device and the conversation never narrower than 440. The title moves
 * one way as the column shuts and opens.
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
    // This shared fixture follows the classic sliding track to zero. Independent browser pages below use the default rail.
    await useClassicNavigation(page)
    await enrollBrowser(page, testHost, { name: '侧栏验收' })
    expect(await page.locator('.app-shell.v3-frame').count()).toBe(0)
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
    await expect.poll(sidebarWidth).toBe(724)
    await reload()
    expect(await sidebarWidth()).toBe(724)
    await handle().dblclick()
    await expect.poll(sidebarWidth).toBe(264)
    await reload()
    expect(await sidebarWidth()).toBe(264)
  })

  it('uses the release position even when the last move has not painted', async () => {
    const edge = handle()
    for (const end of [264, 340]) {
      const pointer = { pointerId: 42, isPrimary: true, button: 0 }
      await edge.dispatchEvent('pointerdown', { ...pointer, clientX: 264 })
      await edge.dispatchEvent('pointermove', { ...pointer, clientX: 400 })
      await expect.poll(sidebarWidth).toBe(400)
      // Release before another animation frame, including a return to the unchanged saved width.
      await edge.dispatchEvent('pointerup', { ...pointer, clientX: end })
      expect(await sidebarWidth()).toBe(end)
      expect(await edge.evaluate(element => element.getAnimations().length)).toBe(0)
      expect(await edge.getAttribute('aria-valuenow')).toBe(String(end))
    }
    await edge.dblclick()
    await expect.poll(sidebarWidth).toBe(264)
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
    await expect.poll(sidebarWidth).toBe(1000)
    expect(await paperWidth()).toBe(440)
    await page.keyboard.press('Enter')
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    await expect.poll(sidebarWidth).toBe(SHUT)
    expect(await page.locator('#session-navigation').evaluate(element => element instanceof HTMLElement && element.inert)).toBe(true)
    await page.keyboard.press('Enter')
    await expect.poll(sidebarWidth).toBe(1000)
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

  it('slides and fades the sidebar body out without a first-frame vertical jump, and loads a shut sidebar still', async () => {
    const sampleFold = (label: string) =>
      page.evaluate(
        name =>
          new Promise<{ bodyLefts: number[]; opacities: number[]; workspaceTops: number[] }>(done => {
            const body = document.querySelector<HTMLElement>('#session-navigation > .sidebar-body')!
            const workspace = document.querySelector<HTMLElement>('main.workspace')!
            const bodyLefts: number[] = []
            const opacities: number[] = []
            const workspaceTops: number[] = []
            const record = () => {
              bodyLefts.push(Math.round(body.getBoundingClientRect().left))
              opacities.push(Number(getComputedStyle(body).opacity))
              workspaceTops.push(Math.round(workspace.getBoundingClientRect().top))
            }
            record()
            const end = performance.now() + 500
            const tick = () => {
              record()
              if (performance.now() < end) requestAnimationFrame(tick)
              else done({ bodyLefts, opacities, workspaceTops })
            }
            document.querySelector<HTMLElement>(`[aria-label="${name}"]`)!.click()
            requestAnimationFrame(tick)
          }),
        label,
      )

    const shutting = await sampleFold('收起侧栏')
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    await expect.poll(sidebarWidth).toBe(SHUT)
    expect(shutting.bodyLefts.some(left => left < 0)).toBe(true)
    expect(shutting.opacities.some(opacity => opacity > 0 && opacity < 1)).toBe(true)
    expect(shutting.workspaceTops[0]).toBe(0)
    expect(shutting.workspaceTops.at(-1)).toBe(52)
    expect(shutting.workspaceTops.some(top => top > 0 && top < 52)).toBe(true)
    expect(shutting.workspaceTops.every((top, index) => index === 0 || top >= shutting.workspaceTops[index - 1] - 1)).toBe(true)
    await expect
      .poll(() =>
        page.evaluate(() => {
          const sidebar = document.querySelector<HTMLElement>('#session-navigation')!
          const body = sidebar.querySelector<HTMLElement>(':scope > .sidebar-body')!
          return {
            visibility: getComputedStyle(sidebar).visibility,
            contentVisibility: getComputedStyle(body).contentVisibility,
          }
        }),
      )
      .toEqual({ visibility: 'hidden', contentVisibility: 'hidden' })

    // Reloading while shut renders the top-bar actions at rest without replaying the fold entrance.
    await reload()
    await page.locator('.app-shell[data-sidebar="collapsed"]').waitFor()
    expect(
      await page.evaluate(() => ({
        toggled: document.querySelector('.app-shell')?.hasAttribute('data-sidebar-toggled') ?? false,
        animations: [...document.querySelectorAll('.titlebar-shut-actions, .titlebar-foot')].flatMap(el => el.getAnimations()).length,
      })),
    ).toEqual({ toggled: false, animations: 0 })

    const opening = await sampleFold('展开侧栏')
    await page.locator('.app-shell[data-sidebar="open"]').waitFor()
    await expect.poll(sidebarWidth).toBe(264)
    expect(opening.workspaceTops[0]).toBe(52)
    expect(opening.workspaceTops.at(-1)).toBe(0)
    expect(opening.workspaceTops.every((top, index) => index === 0 || top <= opening.workspaceTops[index - 1] + 1)).toBe(true)
    await expect
      .poll(() =>
        page.evaluate(() => {
          const body = document.querySelector<HTMLElement>('#session-navigation > .sidebar-body')!
          const style = getComputedStyle(body)
          return { opacity: style.opacity, transform: style.transform, left: Math.round(body.getBoundingClientRect().left) }
        }),
      )
      .toEqual({ opacity: '1', transform: 'none', left: 0 })
  })

  it('restores the chosen width after narrowing the sidebar to keep the conversation 440px wide', async () => {
    await drag(80)
    await expect.poll(sidebarWidth).toBe(344)
    await page.setViewportSize({ width: 1100, height: 900 })
    await expect.poll(sidebarWidth).toBe(344)
    await drag(400)
    await expect.poll(sidebarWidth).toBe(660)
    expect(await paperWidth()).toBe(440)
    await page.setViewportSize({ width: 1024, height: 900 })
    await expect.poll(sidebarWidth).toBe(584)
    expect(await paperWidth()).toBe(440)
    await handle().click()
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect.poll(sidebarWidth).toBe(660)
    await handle().dblclick()
    await expect.poll(sidebarWidth).toBe(264)
  })

  it('keeps projects in place as sessions arrive and remembers a drag for both the list and Alt+1', async () => {
    const host = await startTestHost()
    const view = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
      colorScheme: 'dark',
      reducedMotion: 'reduce',
    })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const site = await addProject(host, owner, '网站')
      const docs = await addProject(host, owner, '文档')
      await enrollBrowser(view, host, { name: '项目排序', scopes: ['admin'] })
      const list = view.locator('nav.session-list')
      const order = () => list.locator('.project-group-heading .shelf-label').allTextContents()
      const start = async (workspaceId: string, prompt: string) => {
        const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: { workspaceId, prompt, mode: 'agent', requestId: randomUUID() },
        })
        const row = list.locator(`[data-shelf="project:${workspaceId}"] [data-task-id="${sessionId}"]`)
        await row.waitFor()
        return row
      }
      await expect.poll(order).toEqual(['网站', '文档'])
      const docsRow = await start(docs, '检查目录')
      expect(await order()).toEqual(['网站', '文档'])

      const source = list.getByRole('button', { name: '打开项目 文档', exact: true })
      const disclosure = list.getByRole('button', { name: '折叠或展开 文档', exact: true })
      const target = list.getByRole('button', { name: '打开项目 网站', exact: true })
      const dragAbove = async () => {
        await source.hover()
        const box = (await target.boundingBox())!
        await view.mouse.down()
        await view.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 })
      }
      await dragAbove()
      await view.keyboard.press('Escape')
      await view.mouse.up()
      expect(await order()).toEqual(['网站', '文档'])
      expect(await disclosure.getAttribute('aria-expanded')).toBe('true')

      await dragAbove()
      await list.screenshot({ path: `${OUT}/project-drag.png` })
      await view.mouse.up()
      await expect.poll(order).toEqual(['文档', '网站'])
      expect(await disclosure.getAttribute('aria-expanded')).toBe('true')
      const siteRow = await start(site, '检查首页')
      expect(await order()).toEqual(['文档', '网站'])
      await view.reload()
      await connected(view)
      await expect.poll(order).toEqual(['文档', '网站'])
      await siteRow.click()
      await view.keyboard.press('Alt+1')
      await expect.poll(() => docsRow.getAttribute('aria-current')).toBe('page')
      await disclosure.click()
      await expect.poll(() => disclosure.getAttribute('aria-expanded')).toBe('false')
      await source.press('Alt+ArrowDown')
      await expect.poll(order).toEqual(['网站', '文档'])
      expect(await source.evaluate(button => document.activeElement === button)).toBe(true)
      expect(await disclosure.getAttribute('aria-expanded')).toBe('false')
    } finally {
      await view.close()
      await host.close()
    }
  })

  it('keeps a pinned project steady across hover, unpin and pointer focus', async () => {
    const host = await startTestHost()
    const view = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const long = '跨电脑工作台交互与布局回归验收记录'
      const site = await addProject(host, owner, '网站')
      await addProject(host, owner, long)
      await enrollBrowser(view, host, { name: '项目置顶', scopes: ['admin'] })
      const list = view.locator('nav.session-list')
      const original = (name: string) => list.getByRole('button', { name: '打开项目 ' + name, exact: true })
      const pin = list.locator('.project-pin')
      const pinProject = async (name: string) => {
        await original(name).click({ button: 'right' })
        await view.getByRole('menuitem', { name: '置顶项目', exact: true }).click()
        await view.mouse.move(0, 0)
        return pin.getByRole('button', { name, exact: true })
      }
      const open = await pinProject('网站')
      const remove = pin.getByRole('button', { name: '取消置顶 网站' })
      const opacity = () => remove.evaluate(el => getComputedStyle(el).opacity)
      const width = () => open.getByText('网站', { exact: true }).evaluate(el => el.clientWidth)
      const background = () => pin.evaluate(el => getComputedStyle(el).backgroundColor)
      const clear = 'rgba(0, 0, 0, 0)'
      await expect.poll(opacity).toBe('0')
      const before = await width()
      for (const colorScheme of ['light', 'dark'] as const) {
        await view.emulateMedia({ colorScheme })
        await open.hover()
        await expect.poll(opacity).toBe('1')
        // Give a redundant title time to appear after the tooltip's 400ms delay.
        await view.waitForTimeout(500)
        expect(await view.locator('.ui-tooltip:popover-open').count()).toBe(0)
        expect(await width()).toBe(before)
        const highlight = await background()
        expect(highlight).not.toBe(clear)
        const fills = await pin.getByRole('button').evaluateAll(buttons => buttons.map(el => getComputedStyle(el).backgroundColor))
        expect(fills).toEqual([clear, clear])
        await list.screenshot({ path: `${OUT}/project-pin-hover-${colorScheme}.png` })
        await remove.hover()
        expect(await background()).toBe(highlight)
      }
      await open.click()
      await view.mouse.move(0, 0)
      await view.locator('.project-workspace').waitFor()
      await expect.poll(opacity).toBe('0')
      expect(await open.getAttribute('aria-current')).toBe('page')
      const selected = await background()
      expect(selected).not.toBe(clear)
      await open.press('Tab')
      await expect.poll(opacity).toBe('1')
      expect(await remove.evaluate(el => el === document.activeElement)).toBe(true)
      await remove.hover()
      expect(await background()).toBe(selected)
      await original('网站').click()
      await view.mouse.move(0, 0)
      const actions = list.locator(`[data-shelf="project:${site}"] .shelf-actions`)
      await expect.poll(() => actions.evaluate(el => getComputedStyle(el).opacity)).toBe('0')
      await open.hover()
      await remove.click()
      await pin.waitFor({ state: 'detached' })
      const longPin = await pinProject(long)
      expect(await tooltipText(view, longPin)).toBe(long)
      expect(await tooltipText(view, original(long))).toBe(long)
    } finally {
      await view.close()
      await host.close()
    }
  })

  it('keeps the touch target for unpin separate from opening the project on tablet and phone', async () => {
    const host = await startTestHost()
    const view = await browser.newPage({ viewport: { width: 768, height: 900 }, locale: 'zh-CN', hasTouch: true, reducedMotion: 'reduce' })
    try {
      await addProject(host, await host.enroll({ listener: 'unix' }), '网站')
      await enrollBrowser(view, host, { name: '触屏置顶', scopes: ['admin'] })
      await view.getByRole('button', { name: '打开会话列表', exact: true }).tap()
      const menu = view.getByRole('button', { name: '网站 的项目操作' })
      await reachable(menu, { touchTarget: true })
      await menu.tap()
      await view.getByRole('menuitem', { name: '置顶项目', exact: true }).tap()
      const row = view.locator('.project-pin:visible')
      const unpin = row.getByRole('button', { name: '取消置顶 网站' })
      for (const width of [768, 390]) {
        if (width === 390) {
          await view.setViewportSize({ width, height: 844 })
          // The drawer's pin is still there until the phone's shell is drawn.
          await view.locator('.phone-tabs').waitFor({ state: 'attached' })
          await backToPhoneSessions(view)
        }
        await reachable(row.getByRole('button', { name: '网站', exact: true }), { touchTarget: true })
        await reachable(unpin, { touchTarget: true })
        expect(await unpin.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
        for (const colorScheme of ['light', 'dark'] as const) {
          await view.emulateMedia({ colorScheme })
          await view.screenshot({ path: `${OUT}/project-pin-${width}-${colorScheme}.png`, animations: 'disabled' })
        }
      }
      await unpin.tap()
      await row.waitFor({ state: 'detached' })
      expect(await view.locator('.project-workspace').count()).toBe(0)
    } finally {
      await view.close()
      await host.close()
    }
  })

  it('scrolls a long tablet list from the project name and drags from the icon through the last project', async () => {
    const host = await startTestHost()
    const view = await browser.newPage({ viewport: { width: 768, height: 740 }, locale: 'zh-CN', hasTouch: true, reducedMotion: 'reduce' })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      for (let i = 1; i <= 20; i++) await addProject(host, owner, `项目 ${i}`)
      await host.host.bridge.createTask({ prompt: '无项目会话', mode: 'chat', requestId: randomUUID() })
      await enrollBrowser(view, host, { name: '触屏排序', scopes: ['admin'] })
      await view.locator('[aria-controls="session-navigation"]').filter({ visible: true }).first().click()
      const list = view.locator('.sidebar.is-open nav.session-list')
      const labels = list.locator('.project-group-heading .shelf-label')
      await expect.poll(() => labels.count()).toBe(20)
      const touch = await view.context().newCDPSession(view)
      const slide = async (selector: string, endY: number) => {
        const box = (await list.locator(selector).first().boundingBox())!
        const x = box.x + box.width / 2
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: box.y + box.height / 2 }] })
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: endY }] })
      }
      const release = () => touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      const box = (await list.boundingBox())!
      await slide('.project-grip', box.y + box.height - 4)
      await list.locator('[data-project-drop="after"]').filter({ hasText: '项目 20' }).waitFor({ timeout: 5000 })
      expect(await labels.first().textContent()).toBe('项目 1')
      await list.screenshot({ path: `${OUT}/project-drag-tablet.png` })
      await release()
      await expect.poll(() => labels.last().textContent()).toBe('项目 1')
      const before = await list.evaluate(element => element.scrollTop)
      expect(before).toBeGreaterThan(0)
      await slide('.project-group-heading .shelf-label:text-is("项目 15")', box.y + box.height / 2)
      await release()
      await expect.poll(() => list.evaluate(element => element.scrollTop)).toBeLessThan(before)
      expect(await labels.last().textContent()).toBe('项目 1')
    } finally {
      await view.close()
      await host.close()
    }
  })

  it('keeps keyboard focus in the list when unpinning an old session puts it behind Show more', async () => {
    const host = await startTestHost()
    const view = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const { sessionId } = await host.host.bridge.createTask({ prompt: '较早的会话', mode: 'chat', requestId: randomUUID() })
      await expect.poll(async () => (await host.host.bridge.detail(sessionId)).summary.status).toBe('idle')
      await owner.json('tasks/' + sessionId, { method: 'PATCH', body: { pinned: true } })
      for (let i = 0; i < 6; i++) {
        await host.host.bridge.createTask({ prompt: '最近的会话 ' + i, mode: 'chat', requestId: randomUUID() })
      }
      await enrollBrowser(view, host, { name: '会话移焦', scopes: ['admin'] })
      const side = view.locator('#session-navigation')
      const copies = side.locator('[data-task-id="' + sessionId + '"]')
      await expect.poll(() => copies.count()).toBe(2)
      const more = side.locator('.session-more')
      expect(await more.getAttribute('aria-expanded')).toBe('false')
      await copies.first().focus()
      await view.keyboard.press('Tab')
      expect(await side.locator('[data-shelf="pinned"] .session-item-pin:focus').count()).toBe(1)
      await view.keyboard.press('Enter')
      await expect.poll(() => copies.count()).toBe(0)
      await expect.poll(() => side.locator('.session-list button:focus:visible').count()).toBe(1)
      expect(await more.getAttribute('aria-expanded')).toBe('false')
    } finally {
      await view.close()
      await host.close()
    }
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
    await owner.json(`tasks/${other}`, { method: 'PATCH', body: { pinned: true } })
    const shelf = sidebar.locator('[data-shelf="pinned"]')
    const top = () => first.getAttribute('data-task-id')
    await shelf.locator(`[data-task-id="${other}"]`).waitFor()
    expect(await top()).toBe(pinned)
    await first.press('Alt+ArrowDown')
    await expect.poll(top).toBe(other)
    await page.keyboard.press('Alt+1')
    await expect.poll(() => first.getAttribute('aria-current')).toBe('page')
    await page.reload()
    await expect.poll(top).toBe(other)
    const target = await shelf.locator(`[data-task-id="${pinned}"]`).boundingBox()
    await first.locator('.project-grip').hover()
    await page.mouse.down()
    await page.mouse.move(target!.x + 24, target!.y + target!.height - 3, { steps: 8 })
    await page.mouse.up()
    await expect.poll(top).toBe(pinned)
    for (const id of [pinned, other]) {
      expect(await sidebar.locator(`.session-group:not([data-shelf="pinned"]) [data-task-id="${id}"]`).count()).toBe(1)
    }
  })

  it('keeps the next project below the folding project throughout the animation', async () => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.route('**/link/api/snapshot*', async route => {
      const response = await fetchUnconditional(route)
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
      await fulfillModifiedJson(route, response, { ...snapshot, tasks, catalog: { ...snapshot.catalog, workspaces } })
    })
    await page.goto(new URL('/link/', page.url()).href)
    const first = page.locator('.session-group[data-shelf="project:first"]')
    const next = page.locator('.session-group[data-shelf="project:next"]')
    await next.getByRole('button', { name: '打开项目 项目二', exact: true }).waitFor()
    // Ten sessions: shown whole, so the fold travels the full height.
    await showShelvesWhole(page)
    await first.locator('.session-rest[data-settled]').waitFor()
    const toggle = first.getByRole('button', { name: '折叠或展开 项目一', exact: true })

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

  it('lists a project’s first five sessions, opens the rest from 展开显示 with the fold’s motion, and remembers it', async () => {
    const first = page.locator('.session-group[data-shelf="project:first"]')
    const toggle = first.getByRole('button', { name: '折叠或展开 项目一', exact: true })
    if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
    const more = first.locator('button.session-more')
    const shown = () => first.locator('.session-item-main').filter({ visible: true }).count()
    /** The height of the held-back rows on every frame of one press, and how far the next project stands below. */
    const press = () =>
      more.evaluate(async button => {
        if (!(button instanceof HTMLButtonElement)) throw new Error('Expected the shelf’s 展开显示')
        const group = button.closest('.session-group')!
        const following = group.nextElementSibling!
        const rest = group.querySelector('.session-rest')!
        const frame = () => ({
          gap: following.getBoundingClientRect().top - group.getBoundingClientRect().bottom,
          height: rest.getBoundingClientRect().height,
        })
        const samples = [frame()]
        const end = performance.now() + 450
        button.click()
        while (performance.now() < end) {
          await new Promise(requestAnimationFrame)
          samples.push(frame())
        }
        return samples
      })
    // The case above showed the shelf whole: all ten rows, and 收起 below them.
    await expect.poll(() => more.getAttribute('aria-expanded')).toBe('true')
    await expect.poll(shown).toBe(10)
    expect(await more.locator('span').first().textContent()).toBe('收起')

    // Five rows of 34px fold away.
    const closing = await press()
    expect(await more.getAttribute('aria-expanded')).toBe('false')
    expect(await more.locator('span').first().textContent()).toBe('展开显示')
    expect(closing[0].height).toBe(5 * 34)
    expect(closing.at(-1)!.height).toBe(0)
    expect(closing.some(({ height }) => height > 0 && height < closing[0]!.height - 1)).toBe(true)
    // Newest first: the five kept are the five latest, and the next project follows the shelf all the way.
    await expect.poll(shown).toBe(5)
    expect(await first.locator('.session-item-main').filter({ visible: true }).last().getAttribute('data-task-id')).toBe('folding-4')
    expect(closing.filter(({ gap }) => Math.abs(gap - closing[0]!.gap) > 1)).toEqual([])

    const opening = await press()
    expect(await more.getAttribute('aria-expanded')).toBe('true')
    expect(opening[0]!.height).toBe(0)
    expect(opening.at(-1)!.height).toBe(5 * 34)
    expect(opening.some(({ height }) => height > 0 && height < opening.at(-1)!.height - 1)).toBe(true)
    expect(opening.filter(({ gap }) => Math.abs(gap - opening[0]!.gap) > 1)).toEqual([])
    await expect.poll(shown).toBe(10)

    // The device remembers a shelf shown whole.
    await page.reload()
    await first.locator('[data-task-id="folding-9"]').waitFor()
    expect(await first.locator('button.session-more').getAttribute('aria-expanded')).toBe('true')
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
  // As the Host places them (cae787a4): the window title counts the sessions in its 需要你.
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
  // The Host this page talks to does not hold these fixture sessions: their renames are answered here, and the list read
  // after them shows what was saved.
  const renamed = new Map<string, string>()
  const renames: Array<{ id: string; title: unknown }> = []
  let renameLost = false
  let snapshotReads = 0

  beforeAll(async () => {
    testHost = await startTestHost({ uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web') })
    browser = await chromium.launch(browserLaunchOptions())
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    context.setDefaultTimeout(15_000)
    page = await context.newPage()
    await page.route('**/link/api/snapshot*', async route => {
      if (frozen) return route.abort('connectionreset')
      snapshotReads += 1
      const response = await fetchUnconditional(route)
      const snapshot = (await response.json()) as Record<string, unknown>
      const listed = tasks().map(task => ({ ...task, title: renamed.get(task.id) ?? task.title }))
      await fulfillModifiedJson(route, response, { ...snapshot, tasks: listed })
    })
    await page.route('**/link/api/tasks/*', async route => {
      const request = route.request()
      if (request.method() !== 'PATCH') return route.fallback()
      const id = decodeURIComponent(new URL(request.url()).pathname.split('/').at(-1) ?? '')
      const { title } = request.postDataJSON() as { title?: unknown }
      renames.push({ id, title })
      if (renameLost) return route.abort('connectionreset')
      if (typeof title === 'string') renamed.set(id, title)
      return route.fulfill({ json: { ok: true } })
    })
    await enrollBrowser(page, testHost, { name: '会话面板验收' })
    await page.locator('[data-task-id="read"]').waitFor()
    // Eight sessions on one shelf: it opens cut to five. The cases below read every row, so they run with it shown whole;
    // the cut has its own case at the end.
    expect(await page.locator('.session-group[data-shelf="other"] [data-task-id]').count()).toBe(5)
    await showShelvesWhole(page)
    await page.locator('[data-task-id="waiting"]').waitFor()
  })

  afterAll(async () => {
    await browser?.close()
    await testHost?.close()
  })

  const row = (id: string) => page.locator(`.session-item:has([data-task-id="${id}"])`)
  const shelf = () => page.locator('.session-group[data-shelf="other"]')
  const mark = (id: string) => row(id).locator('.session-lead .state-mark')
  const height = (id: string) => row(id).evaluate(element => Math.round(element.getBoundingClientRect().height))

  // The 总览 home's request list went in cae787a4 (看板 shows the Host's groups now, board.e2e); the rows keep what waits.
  it('keeps what waits on the rows while keeping every session in the project tree', async () => {
    // The tab counts the Host's 需要你: the approval, the failure and the unknown results.
    expect(await page.title()).toBe('(3) Latch')
    expect(await row('forced').locator('.session-item-main').ariaSnapshot()).toContain('2 条结果未知')
    expect(await mark('failed').getAttribute('data-state')).toBe('failed')
    const project = page.locator('nav.session-list .session-group[data-shelf="other"]')
    expect(await project.locator('[data-task-id]').count()).toBe(8)
    expect(await page.locator('nav.session-list .session-group[data-shelf="waiting"]').count()).toBe(0)
    expect(await project.locator('.shelf-head').evaluate(head => getComputedStyle(head).borderBottomStyle)).toBe('none')
  })

  it('keeps rows one height with a leading status and the Harness in the accessible name', async () => {
    await row('read').locator('.session-title').hover()
    const rowTip = page.getByRole('tooltip').filter({ hasText: /已读会话.*main/u })
    await rowTip.waitFor()
    for (const id of ['read', 'stopped', 'running', 'failed', 'waiting', 'silent', 'stopping', 'forced']) {
      // Only results nobody can vouch for take a second line.
      expect(await height(id)).toBe(id === 'forced' ? 46 : 34)
      expect(await row(id).locator('.session-meta').count()).toBe(id === 'forced' ? 1 : 0)
      expect(await row(id).locator('.session-lead .brand-tile').count()).toBe(1)
      expect(await row(id).locator('.session-item-main').ariaSnapshot()).toContain('Latch 内置')
      expect(await row(id).locator('.session-item-main').ariaSnapshot()).not.toContain('默认模型')
    }
    // State is one mark beside the title, only where there is one; a row at rest or after a plain stop has none.
    for (const id of ['read', 'stopped']) expect(await mark(id).count()).toBe(0)
    const states = {
      running: 'running',
      stopping: 'running',
      silent: 'running',
      waiting: 'waiting',
      forced: 'waiting',
      failed: 'failed',
    }
    for (const [id, state] of Object.entries(states)) {
      expect(await mark(id).isVisible()).toBe(true)
      expect(await mark(id).getAttribute('data-state'), id).toBe(state)
    }
    const red = await row('failed').evaluate(item => {
      const probe = document.createElement('span')
      probe.style.color = 'var(--red)'
      item.append(probe)
      const value = getComputedStyle(probe).color
      probe.remove()
      return value
    })
    expect(await mark('failed').evaluate(item => getComputedStyle(item).color)).toBe(red)
    expect(await row('running').locator('.session-item-main').ariaSnapshot()).toContain('在等模型')
    expect(await row('forced').locator('.session-item-main').ariaSnapshot()).toContain('2 条结果未知')
  })

  it('says only what the Host said: what the run does, 正在停止 until settled, then 已停止', async () => {
    const words = (id: string) => row(id).locator('.sr-only').textContent()
    expect(await words('running')).toContain('，在等模型')
    expect(await words('stopping')).toContain('，正在停止')
    expect(await words('stopped')).toContain('，已停止')
    expect(await words('forced')).toContain('，已强制停止，2 条结果未知')
    expect(await row('forced').locator('.session-meta').textContent()).toBe('2 条结果未知')
  })

  it('folds a shelf and remembers it on this device', async () => {
    const shelf = page.locator('.session-group[data-shelf="other"]')
    const toggle = shelf.locator('.shelf-toggle')
    await toggle.click()
    await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('false')
    await row('read').waitFor({ state: 'hidden' })
    // Folded, it says how much of 需要你 is in there, as it does open: the same three things the page title counts, the
    // failure among them. A screen reader hears what else there is.
    expect(await shelf.locator('.shelf-jump').getAttribute('aria-label')).toBe('无项目 · 3 项需要你')
    expect(await toggle.getAttribute('aria-description')).toBe('3 项需要你 · 3 个运行中')
    await page.reload()
    await connected(page)
    await expect.poll(() => shelf.locator('.shelf-toggle').getAttribute('aria-expanded')).toBe('false')
    await shelf.locator('.shelf-toggle').click()
    await row('read').waitFor()
  })

  it('reveals pin, archive and more over the end of the row on hover', async () => {
    const shown = (id: string, part: string) =>
      row(id)
        .locator(part)
        .evaluate(item => getComputedStyle(item).opacity)
    await row('running').hover()
    await expect.poll(() => shown('running', '.session-actions')).toBe('1')
    await expect.poll(() => shown('running', '.session-lead')).toBe('1')
    expect(
      await row('running')
        .locator('.session-actions button')
        .evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))),
    ).toEqual(['置顶：运行中的会话', '归档：运行中的会话', '更多操作：运行中的会话'])
    await row('running').getByRole('button', { name: '更多操作：运行中的会话', exact: true }).waitFor()
    await page.locator('.workbench-home').hover()
    await expect.poll(() => shown('running', '.session-lead')).toBe('1')
  })

  it('moves through the shelf and its rows with the arrow keys, folds with ← and →, and opens a row with Enter', async () => {
    const shelf = page.locator('.session-group[data-shelf="other"]')
    const toggle = shelf.locator('.shelf-toggle')
    const focused = () =>
      page.evaluate(() => {
        const element = document.activeElement as HTMLElement | null
        if (element?.classList.contains('session-more')) return 'more'
        return element?.dataset.taskId ?? (element?.classList.contains('shelf-toggle') ? 'shelf' : (element?.className ?? null))
      })
    const first = await shelf.locator('.session-item-main').first().getAttribute('data-task-id')
    const last = await shelf.locator('.session-item-main').last().getAttribute('data-task-id')
    await toggle.focus()
    await page.keyboard.press('ArrowDown')
    expect(await focused()).toBe(first)
    // The keyboard focus is the 2px accent ring inside the row.
    const ring = await page.evaluate(() => {
      const style = getComputedStyle(document.activeElement!)
      return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset }
    })
    expect(ring).toEqual({ style: 'solid', width: '2px', offset: '-2px' })
    // Shown whole, the shelf ends in 收起: a stop of its own, below the last row.
    await page.keyboard.press('End')
    expect(await focused()).toBe('more')
    await page.keyboard.press('ArrowUp')
    expect(await focused()).toBe(last)
    await page.keyboard.press('Home')
    expect(await focused()).toBe('shelf')
    // A shelf's name takes the same ring, round its whole head.
    expect(await shelf.locator('.shelf-head').evaluate(head => getComputedStyle(head).outlineStyle)).toBe('solid')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowLeft')
    expect(await focused()).toBe('shelf')
    await page.keyboard.press('ArrowLeft')
    await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('false')
    // Folded, its rows are not stops: ↓ stays on the shelf's name.
    await page.keyboard.press('ArrowDown')
    expect(await focused()).toBe('shelf')
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
    await page.keyboard.press('ArrowRight')
    expect(await focused()).toBe(first)
    await page.keyboard.press('ArrowDown')
    const second = await focused()
    expect(second).not.toBe(first)
    await page.keyboard.press('Enter')
    await expect.poll(() => row(second!).locator('.session-item-main').getAttribute('aria-current')).toBe('page')
  })

  it('renames a row in place: Enter saves, Esc puts it back, leaving the field saves, the Host’s title stands', async () => {
    // While its title is a field the row has no button to find it by; its entry stays.
    const item = page.locator('.session-entry[data-flip-id="read"] .session-item')
    const title = item.locator('.session-title')
    const field = item.locator('input.session-title-field')
    const main = item.locator('button.session-item-main')
    const height = await item.evaluate(item => item.getBoundingClientRect().height)
    const before = await title.evaluate(element => Math.round(element.getBoundingClientRect().left))
    const open = async () => {
      await item.hover()
      await item.getByRole('button', { name: /^更多操作：/u }).click()
      await page.getByRole('menuitem', { name: '重命名', exact: true }).click()
      await expect.poll(() => field.evaluate(element => element === document.activeElement)).toBe(true)
    }
    await open()
    expect(await field.inputValue()).toBe('已读会话')
    expect(await field.evaluate(element => (element as HTMLInputElement).selectionEnd)).toBe(4)
    expect(await page.locator('dialog[open]').count()).toBe(0)
    // The row keeps its height and the words stay where the title's were.
    expect(await item.evaluate(item => item.getBoundingClientRect().height)).toBe(height)
    expect(
      await field.evaluate(element => {
        const style = getComputedStyle(element)
        return Math.round(
          element.getBoundingClientRect().left + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.paddingLeft),
        )
      }),
    ).toBe(before)
    // Away from the rows, so no row's hover covers the field in the picture.
    await page.mouse.move(720, 450)
    await page.screenshot({ path: `${OUT}/rename-field.png` })
    await field.fill('改过的名字')
    await page.keyboard.press('Escape')
    await expect.poll(() => main.evaluate(element => element === document.activeElement)).toBe(true)
    expect(await title.textContent()).toBe('已读会话')
    expect(renames).toEqual([])

    await open()
    await field.fill('  改过的名字  ')
    await page.keyboard.press('Enter')
    await expect.poll(() => title.textContent()).toBe('改过的名字')
    expect(renames).toEqual([{ id: 'read', title: '改过的名字' }])
    await expect.poll(() => main.evaluate(element => element === document.activeElement)).toBe(true)

    // Unchanged or empty, nothing is sent.
    await open()
    await page.keyboard.press('Enter')
    await open()
    await field.fill('   ')
    await page.keyboard.press('Enter')
    expect(renames).toHaveLength(1)

    // Leaving the field saves and leaves the focus where it went.
    await open()
    await field.fill('移开焦点保存')
    await page.locator('.workbench-home').click({ position: { x: 5, y: 5 } })
    await expect.poll(() => title.textContent()).toBe('移开焦点保存')
    expect(renames.at(-1)).toEqual({ id: 'read', title: '移开焦点保存' })
    expect(await main.evaluate(element => element === document.activeElement)).toBe(false)

    // From the keyboard's context menu too.
    await main.focus()
    await page.keyboard.press('Shift+F10')
    await page.getByRole('menuitem', { name: '重命名', exact: true }).press('Enter')
    await expect.poll(() => field.evaluate(element => element === document.activeElement)).toBe(true)
    // No answer: said once, the list read again, the Host's title back on the row.
    renameLost = true
    const reads = snapshotReads
    await field.fill('没有答复')
    await page.keyboard.press('Enter')
    await page.locator('.toast').waitFor()
    await expect.poll(() => snapshotReads).toBeGreaterThan(reads)
    await expect.poll(() => title.textContent()).toBe('移开焦点保存')
    renameLost = false
    await open()
    await field.fill('已读会话')
    await page.keyboard.press('Enter')
    await expect.poll(() => title.textContent()).toBe('已读会话')
  })

  it('renames a row from F2, and reads a row ahead only once the pointer rests on it', async () => {
    const item = page.locator('.session-entry[data-flip-id="read"] .session-item')
    const field = item.locator('input.session-title-field')
    const main = item.locator('button.session-item-main')
    // A double click does the same on a session the Host holds (streaming-ui.e2e).
    const sent = renames.length
    await main.focus()
    await page.keyboard.press('F2')
    await expect.poll(() => field.evaluate(element => element === document.activeElement)).toBe(true)
    await page.keyboard.press('Escape')
    await expect.poll(() => main.evaluate(element => element === document.activeElement)).toBe(true)
    expect(await item.locator('.session-title').textContent()).toBe('已读会话')
    expect(renames).toHaveLength(sent)

    const reads: string[] = []
    const count = (request: Request) => {
      const path = new URL(request.url()).pathname
      // Only the row under test: the focused row above may be read ahead too.
      if (request.method() === 'GET' && path === '/link/api/tasks/stopped') reads.push('stopped')
    }
    page.on('request', count)
    try {
      const target = page.locator('.session-entry[data-flip-id="stopped"] button.session-item-main')
      expect(await target.getAttribute('aria-current')).toBeNull()
      const box = (await target.boundingBox())!
      // Passing over the row reads nothing.
      await page.mouse.move(720, 450)
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await page.mouse.move(720, 450)
      await page.waitForTimeout(400)
      expect(reads).toEqual([])
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      await expect.poll(() => reads).toEqual(['stopped'])
      await page.mouse.move(720, 450)
    } finally {
      page.off('request', count)
    }
  })

  it('keeps the drawer open when Esc puts a title back on a tablet', async () => {
    await page.setViewportSize({ width: 768, height: 1024 })
    try {
      await page.locator('[aria-controls="session-navigation"]').filter({ visible: true }).first().click()
      const drawer = page.locator('.sidebar.is-open')
      await drawer.waitFor()
      const item = page.locator('.session-entry[data-flip-id="read"] .session-item')
      await item.getByRole('button', { name: /^更多操作：/u }).click()
      await page.getByRole('menuitem', { name: '重命名', exact: true }).click()
      const field = item.locator('input.session-title-field')
      await expect.poll(() => field.evaluate(element => element === document.activeElement)).toBe(true)
      await page.keyboard.press('Escape')
      await expect.poll(() => item.locator('button.session-item-main').evaluate(element => element === document.activeElement)).toBe(true)
      expect(await drawer.count()).toBe(1)
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'detached' })
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 })
    }
  })

  it('keeps a shelf’s name at the top of the list while its rows scroll under it', async () => {
    await page.setViewportSize({ width: 1440, height: 420 })
    try {
      const list = page.locator('nav.session-list')
      const head = page.locator('.session-group[data-shelf="other"] > .shelf-head')
      await expect.poll(() => list.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true)
      const fill = () => head.evaluate(element => getComputedStyle(element).backgroundColor)
      // At rest, and while only the list's top padding has scrolled away, the name paints nothing; once rows pass under it,
      // it takes the column's own ground so they pass unseen.
      expect(await list.evaluate(element => element.scrollTop)).toBe(0)
      expect(await fill()).toBe('rgba(0, 0, 0, 0)')
      const settledAt = (top: number) =>
        list.evaluate(
          (element, to) =>
            new Promise<number>(done => {
              element.scrollTo({ top: to, behavior: 'instant' })
              requestAnimationFrame(() => requestAnimationFrame(() => done(element.scrollTop)))
            }),
          top,
        )
      expect(await settledAt(8)).toBe(8)
      expect(await fill()).toBe('rgba(0, 0, 0, 0)')
      await list.evaluate(element => element.scrollTo({ top: element.scrollHeight }))
      const ground = await page.locator('#session-navigation').evaluate(element => getComputedStyle(element).backgroundColor)
      await expect.poll(fill).toBe(ground)
      const [listTop, headTop] = await Promise.all([
        list.evaluate(element => element.getBoundingClientRect().top),
        head.evaluate(element => element.getBoundingClientRect().top),
      ])
      expect(Math.round(headTop)).toBe(Math.round(listTop))
      expect(await head.evaluate(element => getComputedStyle(element).boxShadow)).toBe('none')
      await page.screenshot({ path: `${OUT}/sticky-shelf.png` })
      // A row focus brings in from above stops below the name, not under it.
      const first = shelf().locator('button.session-item-main').first()
      await shelf().locator('button.session-item-main').nth(1).focus()
      await page.keyboard.press('ArrowUp')
      await expect.poll(() => first.evaluate(element => element === document.activeElement)).toBe(true)
      const [rowTop, headBottom] = await Promise.all([
        first.evaluate(element => element.getBoundingClientRect().top),
        head.evaluate(element => element.getBoundingClientRect().bottom),
      ])
      expect(rowTop).toBeGreaterThanOrEqual(headBottom - 1)
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 })
    }
  })

  it('opens the palette from 搜索', async () => {
    await page.locator('.work-rail').getByRole('button', { name: '搜索', exact: true }).click()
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
    await mark('running').locator('.ui-spinner').waitFor()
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
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: 'zh-CN',
        reducedMotion: 'reduce',
        colorScheme: 'light',
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      const name = '通知验收'
      await enrollBrowser(page, host, { name, scopes: ['view', 'run', 'approve:standard'] })
      const deviceId = host.host.security.devices.list().find(device => device.name === name)!.id
      expect((await owner.confirmed('devices/' + deviceId, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await page.addInitScript(() => {
        const notifications = {
          get: async () => undefined,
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
        const response = await fetchUnconditional(route)
        const snapshot = (await response.json()) as AppSnapshot
        if (!reading) {
          // The answer comes after the click has been handled, as it does over any real connection.
          await new Promise(done => setTimeout(done, 400))
          return fulfillModifiedJson(route, response, snapshot)
        }
        const tasks = snapshot.tasks.map(task => (task.id === sessionId ? { ...task, status: 'running' as const } : task))
        return fulfillModifiedJson(route, response, { ...snapshot, tasks, approvals: [] })
      })
      await page.reload()
      await page.locator(`[data-task-id="${sessionId}"]`).waitFor()
      behind = false
      await page.evaluate(id => (Reflect.get(window, 'notificationClick') as (id: string) => void)(id), sessionId)
      await page.locator(`[data-task-id="${sessionId}"][aria-current="page"]`).waitFor()
      await page.locator('.transcript [data-approval-target]').waitFor()
      // The selected fill is translucent. Sample the painted corner of the mark, outside its glyph.
      const flag = page.locator(`[data-task-id="${sessionId}"][aria-current="page"] .state-mark[data-state="waiting"]`).first()
      await mkdir(OUT, { recursive: true })
      await page.locator('#session-navigation').screenshot({ path: join(OUT, 'selected-approval.png'), animations: 'disabled' })
      const painted = await flag.screenshot({ animations: 'disabled', scale: 'css' })
      const contrast = await flag.evaluate(async (node, png) => {
        const image = await createImageBitmap(new Blob([Uint8Array.from(atob(png), c => c.charCodeAt(0))]))
        const ctx = new OffscreenCanvas(1, 1).getContext('2d')!
        const luminance = () => {
          const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, value => {
            const v = value / 255
            return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
        }
        ctx.drawImage(image, 0, 0)
        const background = luminance()
        ctx.fillStyle = getComputedStyle(node).color
        ctx.fillRect(0, 0, 1, 1)
        const ink = luminance()
        return Math.max(ink, background) / Math.min(ink, background)
      }, painted.toString('base64'))
      expect(contrast).toBeGreaterThanOrEqual(3)
    } finally {
      await browser.close()
      await host.close()
    }
  })
})
