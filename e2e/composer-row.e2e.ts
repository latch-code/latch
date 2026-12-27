import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FAKE_ACP_AGENT, startFakeModels, type FakeModels, type TestDevice } from '@latch-code/testkit'
import type { AgentSettings } from '@latch-code/protocol'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSession } from './helpers/layout.ts'

const OUTPUT = 'test-results/composer-row'
const LONG_MODEL = 'a-model-with-a-very-long-identifier-2026-11-preview-extended'
const LONG_HARNESS = 'External Harness Extended'
const LONG_PROJECT = '一个名字非常非常长的项目用来检查输入框的控件行'
/** The composer's own widths, from a phone's to a wide column. */
const WIDTHS = [320, 340, 359, 360, 376, 390, 400, 408, 440, 450, 480, 560, 640, 700, 760, 820, 880, 960, 1040, 1200]

/**
 * The boxes of everything on the composer's line and the place under it: ＋, the Harness, the one entry, what sits before
 * send, and send, then the folder and branch. None may overlap another, overflow its own button, or leave the composer.
 */
async function overlaps(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const stack = [...document.querySelectorAll<HTMLElement>('.composer-stack')].find(element => element.getClientRects().length > 0)
    if (!stack) return ['no composer']
    const bounds = stack.getBoundingClientRect()
    const boxes = [
      ...stack.querySelectorAll<HTMLElement>(
        '.composer-add, [data-composer-control], .home-place > *, .composer-meta > *, .composer-slot > *, .composer-end > *, .composer-microphone, .send-button',
      ),
    ]
      .filter(element => element.getClientRects().length > 0 && !element.closest('[popover], dialog'))
      .filter((element, _, all) => !all.some(other => other !== element && other.contains(element)))
      .map(element => ({ name: element.className || element.tagName, rect: element.getBoundingClientRect() }))
      .filter(box => box.rect.width > 0 && box.rect.height > 0)
    const wrong: string[] = []
    for (const box of boxes)
      if (box.rect.left < bounds.left - 0.5 || box.rect.right > bounds.right + 0.5) wrong.push(`${box.name} leaves the composer`)
    for (const button of stack.querySelectorAll<HTMLElement>('[data-composer-control] button')) {
      if (!button.getClientRects().length || button.closest('[popover], dialog')) continue
      if (button.scrollWidth > button.clientWidth + 1)
        wrong.push(`${button.className || button.tagName} overflows (${button.scrollWidth} > ${button.clientWidth})`)
    }
    for (const [index, a] of boxes.entries())
      for (const b of boxes.slice(index + 1)) {
        const x = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const y = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)
        if (x > 0.5 && y > 0.5) wrong.push(`${a.name} × ${b.name} (${x.toFixed(1)}px by ${y.toFixed(1)}px)`)
      }
    return wrong
  })
}

describe('the composer control row at every width of its own', () => {
  let directory: string
  let host: TestHost
  let owner: TestDevice
  let models: FakeModels
  let browser: Browser

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'latch-e2e-composer-row-'))
    models = await startFakeModels()
    host = await startTestHost({ demo: false, sessionFolders: true })
    owner = await host.enroll({ listener: 'unix' })
    expect(
      (
        await owner.confirmed('providers', {
          method: 'POST',
          body: {
            id: 'row',
            name: '一个名字很长的模型服务',
            kind: 'openai-compatible',
            baseURL: `${models.origin}/v1`,
            models: [LONG_MODEL],
            defaultModel: LONG_MODEL,
            confirmOrigin: true,
            modelCapabilities: { [LONG_MODEL]: { thinking: ['low', 'xhigh'] } },
          },
        })
      ).status,
    ).toBe(201)
    const folder = join(directory, 'project')
    await mkdir(folder, { recursive: true })
    expect((await owner.addFolders({ name: LONG_PROJECT, paths: [folder] })).status).toBe(201)
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
    await models?.close()
    await rm(directory, { recursive: true, force: true })
  })

  const open = async (): Promise<Page> => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
    await connected(page)
    return page
  }
  /** The composer narrowed to `width` within a wide window, as a side panel or the sidebar narrows its column. */
  const narrow = async (page: Page, width: number) => {
    await page.evaluate(value => {
      let style = document.getElementById('row-width')
      if (!style) {
        style = document.createElement('style')
        style.id = 'row-width'
        document.head.append(style)
      }
      style.textContent = `.composer-stack { width: ${value}px !important; max-width: ${value}px !important; }`
    }, width)
    await page.waitForTimeout(50)
  }
  const sweep = async (page: Page, name: string) => {
    for (const width of WIDTHS) {
      await narrow(page, width)
      const wrong = await overlaps(page)
      if (wrong.length || width === 320 || width === 408 || width === 480 || width === 700)
        await page.screenshot({ path: `${OUTPUT}/${name}-${width}.png`, animations: 'disabled' })
      expect.soft(wrong, `${name} at ${width}px`).toEqual([])
    }
  }

  it('keeps every control apart on the start screen and in a running session', async () => {
    const page = await open()
    const home = page.locator('.workbench-home-composer')
    await home.waitFor()
    await expect.poll(() => home.innerText()).toContain(LONG_PROJECT)
    await expect.poll(() => home.innerText()).toContain(LONG_MODEL)
    await sweep(page, 'home-sidebar')

    const project = (await owner.json<{ workspaces: Array<{ id: string; name: string }> }>('workspaces')).workspaces.find(
      item => item.name === LONG_PROJECT,
    )!
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: '你好',
        mode: 'agent',
        workspaceId: project.id,
        model: { providerId: 'row', model: LONG_MODEL },
      },
    })
    await page.evaluate(() => document.getElementById('row-width')?.remove())
    // The overview's row for it, once it has one; otherwise the sidebar's.
    const row = page.locator(`[data-task-id="${sessionId}"]`).filter({ visible: true }).first()
    if (
      await row.waitFor({ timeout: 5_000 }).then(
        () => true,
        () => false,
      )
    )
      await row.click()
    else await openSession(page, sessionId)
    await page.locator('.transcript').getByText('你好', { exact: true }).first().waitFor()
    await sweep(page, 'session')

    const saved = await owner.confirmed('agents', {
      method: 'POST',
      body: {
        name: LONG_HARNESS,
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: {
          FAKE_ACP_CONFIG: 'options',
          FAKE_ACP_MODELS: LONG_MODEL,
        },
      },
    })
    expect(saved.status).toBe(201)
    const { agent } = (await saved.json()) as { agent: AgentSettings }
    const acp = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: '你好',
        harnessId: agent.id,
        workspaceId: project.id,
      },
    })
    await page.evaluate(() => document.getElementById('row-width')?.remove())
    await openSession(page, acp.sessionId)
    const docked = page.locator('.composer-dock .composer')
    await expect.poll(() => docked.innerText()).toContain(LONG_HARNESS)
    await expect.poll(() => docked.locator('.composer-permission[data-amber]').isVisible()).toBe(true)
    await expect.poll(() => docked.locator('.composer-microphone').isVisible()).toBe(true)
    await sweep(page, 'session-harness-amber')
    await page.emulateMedia({ colorScheme: 'dark' })
    await narrow(page, 408)
    expect(await overlaps(page), 'session-harness-amber dark at 408px').toEqual([])
    await page.screenshot({ path: `${OUTPUT}/session-harness-amber-408-dark.png`, animations: 'disabled' })
    await page.context().close()
  })

  it('keeps a phone’s one line apart: the Harness, the entry and send never slide under each other or shrink to nothing', async () => {
    for (const width of [320, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      await page.locator('.phone-list-head').getByRole('button', { name: '新建会话', exact: true }).click()
      const chips = page.locator('.workbench-home .composer-toolbar')
      await chips.waitFor()
      await expect.poll(() => chips.innerText()).not.toContain('正在读取')
      const wrong = await chips.evaluate(row => {
        const items = [...row.querySelectorAll<HTMLElement>('.composer-controls > *, .composer-end > *')]
          .filter(element => element.getClientRects().length > 0)
          .map(element => ({ name: element.className || element.tagName, rect: element.getBoundingClientRect() }))
          .filter(item => item.rect.width > 0)
          .toSorted((a, b) => a.rect.left - b.rect.left)
        const found: string[] = []
        for (const [index, item] of items.entries()) {
          const next = items[index + 1]
          if (next && next.rect.left < item.rect.right - 0.5) found.push(`${item.name} × ${next.name}`)
          if (item.rect.width < 24) found.push(`${item.name} squeezed to ${item.rect.width}px`)
        }
        for (const button of row.querySelectorAll<HTMLElement>('[data-composer-control] button')) {
          if (!button.getClientRects().length || button.closest('[popover], dialog')) continue
          if (button.scrollWidth > button.clientWidth + 1)
            found.push(`${button.className || button.tagName} overflows (${button.scrollWidth} > ${button.clientWidth})`)
        }
        return found
      })
      await page.screenshot({ path: `${OUTPUT}/phone-chips-${width}.png`, animations: 'disabled' })
      expect(wrong, `phone at ${width}px`).toEqual([])
      await context.close()
    }
  })

  it('shows the full Harness list when room allows, and scrolls only the list with pinned header and footer when constrained', async () => {
    // Register enough agents to match a full multi-harness setup (~12 entries including Latch 内置).
    for (let index = 1; index <= 10; index++) {
      const saved = await owner.confirmed('agents', {
        method: 'POST',
        body: {
          name: `Harness Agent ${String(index).padStart(2, '0')}`,
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODELS: LONG_MODEL },
        },
      })
      expect(saved.status).toBe(201)
    }

    const page = await open()
    const home = page.locator('.workbench-home')
    const trigger = home.locator('.composer .harness-picker')
    await trigger.waitFor()
    // Closed lazy picker leaves no Harness menu rows mounted in the DOM.
    expect(await home.locator('[data-composer-control="harness"] [role="menuitemradio"]').count()).toBe(0)

    // Constrained desktop viewport in dark mode: reproduces the overflow case and pins header + footer.
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.setViewportSize({ width: 1280, height: 740 })
    await trigger.click()
    const menu = page.getByRole('menu', { name: 'Harness', exact: true })
    await menu.waitFor()
    await expect.poll(() => menu.getAttribute('data-scrollable')).toBe('')
    const geometry = await menu.evaluate(element => {
      const layer = element.closest<HTMLElement>('.ui-popover')!
      const header = element.querySelector<HTMLElement>('.ui-menu-header')!
      const list = element.querySelector<HTMLElement>('.ui-menu-list')!
      const footer = element.querySelector<HTMLElement>('.ui-menu-footer')!
      return {
        layer: layer.getBoundingClientRect().toJSON(),
        header: header.getBoundingClientRect().toJSON(),
        list: list.getBoundingClientRect().toJSON(),
        footer: footer.getBoundingClientRect().toJSON(),
        listScrollHeight: list.scrollHeight,
        listClientHeight: list.clientHeight,
        innerHeight: window.innerHeight,
      }
    })
    expect(geometry.layer.top).toBeGreaterThanOrEqual(7.5)
    expect(geometry.layer.bottom).toBeLessThanOrEqual(geometry.innerHeight - 7.5)
    expect(geometry.listScrollHeight).toBeGreaterThan(geometry.listClientHeight)
    expect(geometry.header.top).toBeGreaterThanOrEqual(geometry.layer.top)
    expect(geometry.footer.bottom).toBeLessThanOrEqual(geometry.layer.bottom + 0.5)
    expect(geometry.list.bottom).toBeLessThanOrEqual(geometry.footer.top + 0.5)
    await page.screenshot({ path: `${OUTPUT}/harness-menu-constrained-dark.png`, animations: 'disabled' })

    // Scroll the list to the end, pick Latch 内置, and verify it stays revealed on reopen.
    await menu.locator('.ui-menu-list').evaluate(list => {
      list.scrollTop = list.scrollHeight
    })
    await expect.poll(() => menu.getAttribute('data-scroll-top')).toBe('')
    await expect.poll(() => menu.getAttribute('data-scroll-bottom')).toBeNull()
    await page.screenshot({ path: `${OUTPUT}/harness-menu-scrolled-dark.png`, animations: 'disabled' })
    await menu.getByRole('menuitemradio', { name: 'Latch 内置', exact: true }).click()
    await expect.poll(() => trigger.innerText()).toContain('Latch 内置')

    await page.emulateMedia({ colorScheme: 'light' })
    await trigger.click()
    await menu.waitFor()
    await expect.poll(() => menu.getAttribute('data-scrollable')).toBe('')
    const revealed = await menu.evaluate(element => {
      const list = element.querySelector<HTMLElement>('.ui-menu-list')!
      const checked = element.querySelector<HTMLElement>('[aria-checked="true"]')!
      return {
        scrollTop: list.scrollTop,
        listBottom: list.getBoundingClientRect().bottom,
        checkedBottom: checked.getBoundingClientRect().bottom,
        checkedTop: checked.getBoundingClientRect().top,
        listTop: list.getBoundingClientRect().top,
      }
    })
    expect(revealed.checkedTop).toBeGreaterThanOrEqual(revealed.listTop - 0.5)
    expect(revealed.checkedBottom).toBeLessThanOrEqual(revealed.listBottom + 0.5)
    await page.screenshot({ path: `${OUTPUT}/harness-menu-constrained-light.png`, animations: 'disabled' })
    await page.keyboard.press('Escape')

    // Tall desktop viewport: enough room to show every Harness whole without scrolling.
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.setViewportSize({ width: 1440, height: 1200 })
    await trigger.click()
    await menu.waitFor()
    await expect.poll(() => menu.getAttribute('data-scrollable')).toBeNull()
    const full = await menu.locator('.ui-menu-list').evaluate(list => ({
      scrollHeight: list.scrollHeight,
      clientHeight: list.clientHeight,
    }))
    expect(full.scrollHeight).toBeLessThanOrEqual(full.clientHeight + 1)
    await page.screenshot({ path: `${OUTPUT}/harness-menu-full-dark.png`, animations: 'disabled' })
    await page.keyboard.press('Escape')

    // Tablet constrained viewport.
    await page.setViewportSize({ width: 820, height: 700 })
    await trigger.click()
    await menu.waitFor()
    await expect.poll(() => menu.getAttribute('data-scrollable')).toBe('')
    await page.screenshot({ path: `${OUTPUT}/harness-menu-tablet-dark.png`, animations: 'disabled' })
    await page.keyboard.press('Escape')
    await page.context().close()

    // Phone viewport opens as a bottom sheet with all items reachable.
    const phoneContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      locale: 'zh-CN',
      colorScheme: 'dark',
    })
    const phonePage = await phoneContext.newPage()
    phonePage.setDefaultTimeout(15_000)
    await enrollBrowser(phonePage, host, { scopes: ['view', 'run', 'admin'] })
    await phonePage.locator('.phone-list-head').getByRole('button', { name: '新建会话', exact: true }).click()
    await phonePage.locator('.workbench-home .composer .harness-picker').click()
    const sheet = phonePage.getByRole('dialog', { name: 'Harness', exact: true })
    await sheet.waitFor()
    await phonePage.screenshot({ path: `${OUTPUT}/harness-menu-phone-dark.png`, animations: 'disabled' })
    await phoneContext.close()
  })
})
