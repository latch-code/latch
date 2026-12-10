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
const WIDTHS = [320, 400, 408, 440, 480, 560, 640, 700, 760, 820, 880, 960, 1040, 1200]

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
        if (x > 0.5 && y > 0.5) wrong.push(`${a.name} × ${b.name}`)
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
      expect(wrong, `${name} at ${width}px`).toEqual([])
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
})
