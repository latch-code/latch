import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, FAKE_CODEX_APP_SERVER, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { motionEnded, noHorizontalOverflow, openSession, phoneStartScreen, reachable, tooltipText } from './helpers/layout.ts'

const OUTPUT = 'test-results/harness-quota'
const HOUR = 3_600_000
const seconds = (ms: number) => Math.floor(ms / 1000)

/**
 * A Harness's subscription limits beside its control (docs/HARNESSES.md#额度). Codex is the fake app-server, answering
 * `account/rateLimits/read` and pushing `account/rateLimits/updated` in Codex 0.167's shapes; the warning without a figure
 * is the fake ACP agent under Claude Agent's profile, sending the adapter's `_claude/rateLimit`. No program of this
 * computer runs and no vendor is called.
 */
describe('额度与用量: a Harness’s limits on its composer and in the one surface', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let pushed = ''
  let started = 0
  const sessions = { codex: '', claude: '', other: '' }

  const window = (usedPercent: number, minutes: number, ahead: number) => ({
    usedPercent,
    windowDurationMins: minutes,
    resetsAt: seconds(started + ahead),
  })
  /** One `RateLimitSnapshot` of the plan's own bucket; the half hours keep the words steady while the test runs. */
  const limits = (fiveHour: number, weekly: number) => ({
    limitId: 'codex',
    limitName: null,
    primary: window(fiveHour, 300, 2.5 * HOUR),
    secondary: window(weekly, 10080, 143.5 * HOUR),
    planType: 'plus',
    rateLimitReachedType: null,
  })
  const settled = async (id: string): Promise<void> => {
    for (let tries = 0; (await owner.json<TaskDetail>(`tasks/${id}`)).summary.status !== 'idle'; tries++) {
      if (tries > 300) throw new Error('the session did not settle')
      await new Promise(done => setTimeout(done, 50))
    }
  }
  const begin = async (harnessId: string, prompt: string): Promise<string> => {
    const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      body: { prompt, requestId: randomUUID(), harnessId },
    })
    await settled(sessionId)
    return sessionId
  }
  /** Codex pushes these limits as its next turn ends. */
  const push = async (fiveHour: number, weekly: number): Promise<void> => {
    await writeFile(pushed, JSON.stringify(limits(fiveHour, weekly)))
    await owner.json(`tasks/${sessions.codex}/prompt`, { method: 'POST', body: { prompt: 'echo again', requestId: randomUUID() } })
    await settled(sessions.codex)
  }
  const quota = async (id: string) =>
    (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(harness => harness.id === id)?.quota
  // On the input's line; a phone's stands at the end of the line under the input.
  const chip = (page: Page) => page.locator('main.workspace:not([inert]) .composer-stack .usage-chip')
  const surface = (page: Page) => page.getByRole('dialog', { name: '额度与用量', exact: true })

  async function open(width: number, theme: 'light' | 'dark', session: string): Promise<Page> {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: theme,
      reducedMotion: 'reduce',
      locale: 'zh-CN',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
    await openSession(page, session)
    return page
  }
  /**
   * The session at the three widths in both themes: the chip in sight inside the window, and the surface it opens when
   * `panel` asks for it.
   */
  async function capture(state: string, session: string, shown: string | undefined, panel = false): Promise<void> {
    for (const width of [1440, 768, 390])
      for (const theme of ['light', 'dark'] as const) {
        const page = await open(width, theme, session)
        try {
          if (shown === undefined) expect(await chip(page).count()).toBe(0)
          else {
            await chip(page).getByText(shown, { exact: true }).waitFor()
            const box = (await chip(page).boundingBox())!
            expect(box.x >= 0 && box.x + box.width <= width, `${width}`).toBe(true)
          }
          await noHorizontalOverflow(page)
          await page.screenshot({ path: `${OUTPUT}/${state}--${width}-${theme}.png`, animations: 'disabled' })
          if (panel) {
            await chip(page).click()
            await surface(page).getByRole('region', { name: 'Codex', exact: true }).waitFor()
            await noHorizontalOverflow(page)
            await page.screenshot({ path: `${OUTPUT}/${state}-panel--${width}-${theme}.png`, animations: 'disabled' })
          }
        } finally {
          await page.context().close()
        }
      }
  }

  beforeAll(async () => {
    host = await startTestHost({ demo: false })
    owner = await host.enroll({ listener: 'unix' })
    started = Date.now()
    const bin = join(host.root, 'bin')
    await mkdir(bin)
    const command = join(bin, 'codex')
    await writeFile(command, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`)
    await chmod(command, 0o755)
    pushed = join(host.root, 'pushed-limits.json')
    await owner.confirmedJson('agents', {
      body: {
        id: 'codex',
        name: 'Codex',
        presetId: 'codex',
        command,
        args: [],
        env: {
          FAKE_CODEX_RATE_LIMITS: JSON.stringify({
            ordinaryUsageAllowed: true,
            rateLimits: limits(12, 68),
            rateLimitsByLimitId: { codex: limits(12, 68) },
            rateLimitResetCredits: null,
            accountId: 'acct_0123456789',
            rateLimitUpsell: null,
          }),
          FAKE_CODEX_RATE_LIMITS_UPDATE: pushed,
        },
      },
    })
    await owner.confirmedJson('agents', {
      body: {
        id: 'claude',
        name: 'Claude Agent',
        presetId: 'claude-agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,acceptEdits,plan,auto,bypassPermissions', FAKE_ACP_VERSION: '0.101.0' },
      },
    })
    await owner.confirmedJson('agents', {
      body: { id: 'other', name: 'Other', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    sessions.codex = await begin('codex', 'echo hi')
    sessions.other = await begin('other', 'echo hi')
    const warning = { status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: seconds(Date.now() + 2.5 * HOUR), utilization: 0.93 }
    sessions.claude = await begin('claude', `limit ${JSON.stringify(warning)}`)
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  it('names both windows compactly on the chip, each in its own state, opens the surface on that Harness, and follows what the next turn reports', async () => {
    await expect.poll(async () => (await quota('codex'))?.windows.length).toBe(2)
    const page = await open(1440, 'light', sessions.codex)
    try {
      await chip(page).getByText('5 小时 12% · 周 68%', { exact: true }).waitFor()
      expect(await chip(page).getAttribute('data-state')).toBe('ok')
      // The chip is no control of the input: it stands under it, at the end of the line that says what the session used.
      const workspace = page.locator('main.workspace:not([inert])')
      expect(await workspace.locator('form.composer .composer-usage').count()).toBe(0)
      const [form, foot, mark] = await Promise.all([
        workspace.locator('form.composer').boundingBox(),
        workspace.locator('.composer-foot[data-usage]').boundingBox(),
        chip(page).boundingBox(),
      ])
      expect(foot!.y).toBeGreaterThanOrEqual(form!.y + form!.height - 1)
      expect(mark!.x + mark!.width).toBeGreaterThan(foot!.x + foot!.width - 24)
      // Its hover says when the window resets, and the shortcut.
      await chip(page).hover()
      await page.getByRole('tooltip').getByText('5 天 23 小时后重置', { exact: true }).waitFor()
      await page.screenshot({ path: `${OUTPUT}/ok-hover--1440-light.png`, animations: 'disabled' })

      await chip(page).click()
      await surface(page).waitFor()
      // Scoped to this Harness: its windows, each the one limit-window component, then the plan and the masked account.
      await expect.poll(() => surface(page).getByRole('region').count()).toBe(1)
      const rows = surface(page).locator('.limit-window')
      expect(await rows.count()).toBe(2)
      expect(await rows.locator('.limit-window-name').allTextContents()).toEqual(['5 小时', '每周'])
      expect(await rows.locator('.limit-window-value').allTextContents()).toEqual(['已用 12%', '已用 68%'])
      expect(await rows.locator('time').allTextContents()).toEqual([
        expect.stringMatching(/^2 小时 2\d 分钟后重置$/u),
        '5 天 23 小时后重置',
      ])
      const weekly = rows.last().locator('time')
      const resetAt = new Date(seconds(started + 143.5 * HOUR) * 1000).toISOString()
      expect(await weekly.getAttribute('datetime')).toBe(resetAt)
      const format = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false } as const
      expect(await tooltipText(page, weekly)).toBe(
        await page.evaluate(({ resetAt, format }) => new Date(resetAt).toLocaleString('zh-CN', format), { resetAt, format }),
      )
      expect(await surface(page).getByRole('meter').count()).toBe(2)
      await surface(page)
        .locator('.usage-facts')
        .getByText(/^Plus ?· ?p•••@e•••\.com$/u)
        .waitFor()
      expect(await page.content()).not.toContain('person@example.com')
      await page.keyboard.press('Escape')
      await surface(page).waitFor({ state: 'hidden' })
      expect(await chip(page).evaluate(element => element === document.activeElement)).toBe(true)

      // The next turn's report reaches the open page by itself: amber from 80%, red at the limit, each with its figure.
      await push(86, 68)
      await chip(page).getByText('5 小时 86% · 周 68%', { exact: true }).waitFor()
      expect(await chip(page).getAttribute('data-state')).toBe('near')
      expect(await chip(page).getAttribute('aria-label')).toMatch(
        /^Codex 额度：5 小时 86%，2 小时 2\d 分钟后重置 · 周 68%，5 天 23 小时后重置$/u,
      )
      // Each window in its own state: the five hours amber, the week still in ink.
      expect(
        await chip(page)
          .locator('.usage-chip-part')
          .evaluateAll(parts => parts.map(part => part.getAttribute('data-state'))),
      ).toEqual(['near', 'ok'])
    } finally {
      await page.context().close()
    }
    await capture('near', sessions.codex, '5 小时 86% · 周 68%', true)
    await push(86, 100)
    await expect.poll(async () => (await quota('codex'))?.state).toBe('limited')
    await capture('limited', sessions.codex, '5 小时 86% · 周 100%', true)
    await push(12, 68)
    await expect.poll(async () => (await quota('codex'))?.state).toBe('ok')
    await capture('ok', sessions.codex, '5 小时 12% · 周 68%', true)
  })

  it('moves no control when the chip comes or goes, at any width, and keeps it in sight at 390', async () => {
    // The chip arrives seconds after a turn starts and leaves with the Host's memory. Its coming and going is drawn here
    // by taking it out of the layout: where the Harness, model, thinking and permission controls stand must not change.
    for (const width of [1440, 768, 390]) {
      const page = await open(width, 'light', sessions.codex)
      try {
        await chip(page).getByText('5 小时 12% · 周 68%', { exact: true }).waitFor()
        const composer = page.locator('main.workspace:not([inert]) form.composer')
        const boxes = () =>
          composer.locator('[data-composer-control]').evaluateAll(items =>
            items.map(item => {
              const box = item.getBoundingClientRect()
              return [item.getAttribute('data-composer-control'), Math.round(box.x), Math.round(box.y), Math.round(box.width)]
            }),
          )
        const height = async () => Math.round((await composer.boundingBox())!.height)
        const withChip = { boxes: await boxes(), height: await height() }
        expect(withChip.boxes.map(box => box[0])).toEqual(['harness', 'permission', 'model'])
        const box = (await chip(page).boundingBox())!
        expect(box.x >= 0 && box.x + box.width <= width && box.width > 0, `${width}`).toBe(true)
        const hidden = await page.addStyleTag({ content: '.composer-usage { display: none !important; }' })
        expect(await chip(page).isVisible()).toBe(false)
        expect({ boxes: await boxes(), height: await height() }, `${width}`).toEqual(withChip)
        await hidden.evaluate(style => style.parentNode?.removeChild(style))
        await chip(page).getByText('5 小时 12% · 周 68%', { exact: true }).waitFor()
        expect({ boxes: await boxes(), height: await height() }, `${width}`).toEqual(withChip)
      } finally {
        await page.context().close()
      }
    }
  })

  /**
   * What breaks the composer's footer at a width: two of its parts overlapping, send past the composer's edge or on a line
   * of its own, or the limit chip cut (a bar with no room, words past its edge). Read on the visible composer.
   */
  const footerProblems = (page: Page) =>
    page.evaluate(() => {
      const form = [...document.querySelectorAll<HTMLElement>('form.composer')].find(
        element => element.checkVisibility() && !element.closest('[inert]'),
      )
      if (!form) return ['no composer']
      const problems: string[] = []
      const shown = (element: Element) => (element as HTMLElement).checkVisibility({ visibilityProperty: true, opacityProperty: true })
      const rect = (element: Element) => element.getBoundingClientRect()
      const frame = rect(form)
      const send = form.querySelector('.send-button, .stop-button')
      const parts = [
        ...form.querySelectorAll(
          '[data-composer-control] > button, [data-composer-control] > * > button, .composer-meta > *, .send-button, .stop-button',
        ),
      ].filter(element => shown(element) && rect(element).width > 0 && !element.closest('.composer-usage'))
      const chip = form.querySelector('.composer-toolbar .usage-chip')
      const boxes = parts.map(element => [element, rect(element)] as const)
      if (chip && shown(chip) && rect(chip).width > 0) {
        const box = rect(chip)
        const bar = chip.querySelector('.usage-chip-bar, svg')
        const text = chip.querySelector('.usage-chip-text')
        const barBox = bar && rect(bar)
        if (barBox && (barBox.left < box.left - 0.5 || barBox.right > box.right + 0.5)) problems.push('limit bar cut')
        const textBox = text && rect(text)
        // Words on the chip's own line are whole; on the line under it they are hidden by its height.
        if (textBox && textBox.top < box.bottom - 1 && (textBox.left < box.left - 0.5 || textBox.right > box.right + 0.5))
          problems.push('limit words cut')
        // What of it shows: from its bar (or glyph) to its end.
        boxes.push([chip, new DOMRect(barBox ? barBox.left : box.left, box.top, box.right - (barBox ? barBox.left : box.left), box.height)])
      }
      for (let a = 0; a < boxes.length; a++)
        for (let b = a + 1; b < boxes.length; b++) {
          const [, one] = boxes[a]!
          const [, two] = boxes[b]!
          if (one.left < two.right - 0.5 && two.left < one.right - 0.5 && one.top < two.bottom - 0.5 && two.top < one.bottom - 0.5)
            problems.push(`${(boxes[a]![0] as HTMLElement).className} × ${(boxes[b]![0] as HTMLElement).className}`)
        }
      if (send) {
        const box = rect(send)
        if (box.right > frame.right - 1 || box.left < frame.left) problems.push(`send outside the composer (${box.right} > ${frame.right})`)
        // Send stands on a row of controls, never alone under them (a phone's controls are a row of their own above the input).
        const controls = boxes.filter(([element]) => element !== send && element.closest('[data-composer-control]'))
        if (
          form.querySelector('.composer-toolbar')
          && controls.length
          && !controls.some(([, other]) => other.top < box.bottom && box.top < other.bottom)
        )
          problems.push('send on a line of its own')
      }
      // The limit at the end of the usage line stands on that line: what of the line shows shares its middle.
      const foot = form.parentElement?.querySelector('.composer-foot[data-usage]')
      const mark = foot?.querySelector('.usage-chip')
      if (foot && mark && shown(mark)) {
        const middle = (box: DOMRect) => box.top + box.height / 2
        const line = rect(mark)
        for (const item of foot.querySelectorAll('.vitals-item')) {
          const box = rect(item)
          if (!shown(item) || box.width === 0 || box.top >= rect(foot).bottom - 1) continue
          if (Math.abs(middle(box) - middle(line)) > 1)
            problems.push(`usage line off the limit's middle by ${Math.round(middle(line) - middle(box))}px`)
        }
      }
      return problems
    })

  it('keeps the footer on one line with send at its end at every width, with and without the limit and with long values', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 900 }, reducedMotion: 'reduce', locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    try {
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      const shots = [780, 840, 900, 1020, 1100]
      let long = false
      // Long values as a Harness may report them: a long model ID and thinking level, set again after each re-render.
      const lengthen = () =>
        page.evaluate(() => {
          const text = (selector: string, words: string) => {
            for (const element of document.querySelectorAll(`form.composer ${selector} .ui-value-picker-text`)) element.textContent = words
          }
          text('.model-picker', 'gpt-6.1-sol-codex-max-preview-2026-11-01')
          text('.thinking-picker', 'Extra high reasoning')
        })
      const step = async (label: string) => {
        const failures: string[] = []
        for (let width = 320; width <= 1100; width += 20) {
          await page.setViewportSize({ width, height: 900 })
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
          if (long) {
            await lengthen()
            await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
          }
          for (const problem of await footerProblems(page)) failures.push(`${label} ${width}: ${problem}`)
          if (shots.includes(width))
            for (const theme of ['light', 'dark'] as const) {
              await page.emulateMedia({ colorScheme: theme })
              await page.screenshot({
                path: `${OUTPUT}/footer-${label.replaceAll(/[ ,]+/gu, '-')}--${width}-${theme}.png`,
                animations: 'disabled',
              })
            }
        }
        await page.emulateMedia({ colorScheme: 'light' })
        expect(failures).toEqual([])
      }
      // A session on Codex, its limit shown.
      await openSession(page, sessions.codex)
      await chip(page).waitFor({ state: 'attached' })
      await step('session')
      long = true
      await step('session, long values')
      long = false
      // The start screen on Codex, as a new session's composer lays out its footer by its own width.
      await page.setViewportSize({ width: 1100, height: 900 })
      await page
        .getByRole('button', { name: /^新会话/u })
        .filter({ visible: true })
        .first()
        .click()
      const harness = page.locator('.workbench-home .harness-picker').filter({ visible: true }).first()
      if (!(await harness.innerText()).includes('Codex')) {
        await harness.click()
        await page
          .getByRole('option', { name: /^Codex/u })
          .or(page.getByRole('menuitemradio', { name: /^Codex/u }))
          .first()
          .click()
      }
      await page.locator('.workbench-home .usage-chip').first().waitFor({ state: 'attached' })
      // On the start page the limit ends the line that says where the session starts, each window after its own disc.
      const [place, mark] = await Promise.all([
        page.locator('.workbench-home .home-place').boundingBox(),
        page.locator('.workbench-home .home-place .usage-chip').boundingBox(),
      ])
      expect(mark!.y).toBeGreaterThanOrEqual(place!.y - 1)
      expect(mark!.y + mark!.height).toBeLessThanOrEqual(place!.y + place!.height + 1)
      expect(await page.locator('.workbench-home .usage-chip .usage-pie').count()).toBeGreaterThan(0)
      await step('start')
      long = true
      await step('start, long values')
      long = false
      // Without the limit.
      await page.addStyleTag({ content: '.composer-usage { display: none !important; }' })
      await step('start, no limit')
      await openSession(page, sessions.codex)
      await step('session, no limit')
    } finally {
      await context.close()
    }
  })

  it('opens the surface as a sheet on a phone', async () => {
    const page = await open(390, 'light', sessions.codex)
    try {
      await chip(page).getByText('5 小时 12% · 周 68%', { exact: true }).waitFor()
      await chip(page)
        .tap()
        .catch(() => chip(page).click())
      await surface(page).getByText('每周', { exact: true }).waitFor()
      const box = (await surface(page).boundingBox())!
      // A sheet spans the phone and stands on its bottom edge.
      expect(box.width).toBeGreaterThan(380)
      expect(Math.round(box.y + box.height)).toBe(900)
      await noHorizontalOverflow(page)
      await surface(page).getByRole('button', { name: '关闭', exact: true }).click()
      await surface(page).waitFor({ state: 'hidden' })
    } finally {
      await page.context().close()
    }
  })

  it('draws no chip for a Harness that never reports limits, and names it in one quiet line in the surface', async () => {
    expect(await quota('other')).toBeUndefined()
    await capture('none', sessions.other, undefined)
    const page = await open(1440, 'light', sessions.other)
    try {
      await page.keyboard.press('Alt+Shift+U')
      // A Harness whose program never reports limits is named in one quiet line at the end, not a section of its own.
      const silent = surface(page).locator('.usage-silent')
      await silent.getByText('不报告额度', { exact: true }).waitFor()
      expect(await silent.textContent()).toContain('Other')
      expect(await surface(page).getByRole('region', { name: 'Other', exact: true }).count()).toBe(0)
      await page.screenshot({ path: `${OUTPUT}/none-panel--1440-light.png`, animations: 'disabled' })
    } finally {
      await page.context().close()
    }
  })

  it('says a warning Claude gave without a figure is the limit, with its reset time and no bar', async () => {
    expect(await quota('claude')).toMatchObject({ windows: [{ kind: 'five-hour', state: 'near' }], state: 'near' })
    const page = await open(1440, 'light', sessions.claude)
    try {
      await chip(page).getByText('5 小时 将用尽', { exact: true }).waitFor()
      expect(await chip(page).getAttribute('data-state')).toBe('near')
      expect(await chip(page).getAttribute('aria-label')).toMatch(/^Claude Agent 额度：5 小时 将用尽，2 小时 2\d 分钟后重置$/u)
      expect(await chip(page).locator('.usage-chip-bar').count()).toBe(0)
      expect(await chip(page).textContent()).not.toContain('%')
      await chip(page).click()
      const claude = surface(page).getByRole('region', { name: 'Claude Agent', exact: true })
      await claude.getByText('将用尽', { exact: true }).waitFor()
      await claude.getByText(/^2 小时 2\d 分钟后重置$/u).waitFor()
      expect(await claude.getByRole('meter').count()).toBe(0)
      await page.screenshot({ path: `${OUTPUT}/warning-panel--1440-light.png`, animations: 'disabled' })
    } finally {
      await page.context().close()
    }
    await capture('warning', sessions.claude, '5 小时 将用尽')
  })

  it('opens every Harness from the one global entry by click, keyboard or shortcut, never on hover; a sheet on a phone', async () => {
    for (const width of [1440, 768, 390]) {
      for (const theme of ['light', 'dark'] as const) {
        const phone = width === 390
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme: theme,
          hasTouch: phone,
          reducedMotion: 'reduce',
        })
        const page = await context.newPage()
        page.setDefaultTimeout(15_000)
        try {
          await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
          // A phone's entry is in the start screen's head, over the list it opens on (cae787a4).
          await phoneStartScreen(page)
          const entry = page.locator('.usage-entry:visible').first()
          if (phone) await entry.tap()
          else {
            await entry.hover()
            await page.waitForTimeout(600)
            expect(await surface(page).isVisible()).toBe(false)
            await entry.focus()
            await entry.press('Enter')
          }
          await surface(page).waitFor()
          const codex = surface(page).getByRole('region', { name: 'Codex', exact: true })
          const claude = surface(page).getByRole('region', { name: 'Claude Agent', exact: true })
          await codex.getByText('已用 68%', { exact: true }).waitFor()
          await codex
            .locator('.usage-facts')
            .getByText(/^Plus ?· ?p•••@e•••\.com$/u)
            .waitFor()
          await claude.getByText('将用尽', { exact: true }).waitFor()
          await claude.getByText(/^2 小时 2\d 分钟后重置$/u).waitFor()
          expect(await surface(page).locator('.usage-silent').textContent()).toBe('不报告额度Other')
          expect(await claude.getByRole('meter').count()).toBe(0)
          expect(await surface(page).getByRole('meter').count()).toBe(2)
          await noHorizontalOverflow(page)
          await page.screenshot({ path: `${OUTPUT}/host-panel--${width}-${theme}.png`, animations: 'disabled' })
          if (phone) {
            expect(await surface(page).evaluate(element => element.matches('.ui-sheet:modal'))).toBe(true)
            await surface(page).getByRole('button', { name: '关闭', exact: true }).tap()
            await surface(page).waitFor({ state: 'hidden' })
          } else {
            // Focus went in to the first meaningful control, not the close button, and comes back to the entry.
            expect(
              await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent),
            ).not.toBe('关闭')
            await page.keyboard.press('Escape')
            await surface(page).waitFor({ state: 'hidden' })
            expect(await entry.evaluate(element => element === document.activeElement)).toBe(true)
            // The shortcut printed on the entry opens and closes it from anywhere.
            await page.keyboard.press('Alt+Shift+U')
            await surface(page).waitFor()
            await page.keyboard.press('Alt+Shift+U')
            await surface(page).waitFor({ state: 'hidden' })
          }
        } finally {
          await context.close()
        }
      }
    }
  })

  it('keeps the last limits while offline, lets them expire, and shows only the newly opened Host', async () => {
    const nextHost = await startTestHost({ demo: false })
    const context = await browser.newContext({ viewport: { width: 800, height: 400 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    try {
      await page.clock.install()
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      await page.keyboard.press('Alt+Shift+U')
      const codex = surface(page).getByRole('region', { name: 'Codex', exact: true })
      await codex.getByText('已用 68%', { exact: true }).waitFor()
      await context.setOffline(true)
      await surface(page).getByText('连接中断，显示上次收到的额度', { exact: true }).waitFor()
      await codex.getByText('已用 68%', { exact: true }).waitFor()
      await page.clock.fastForward(150 * HOUR)
      await codex.getByText('尚未报告额度', { exact: true }).waitFor()
      expect(await surface(page).getByRole('meter').count()).toBe(0)

      await context.setOffline(false)
      await page.clock.setSystemTime(Date.now())
      await page.reload()
      await connected(page)
      await page.keyboard.press('Alt+Shift+U')
      await codex.getByText('已用 68%', { exact: true }).waitFor()

      // A narrower device starts the surface's body afresh and reads again; it still sees what view allows.
      const id = await page.evaluate(async () => (await (await fetch('/link/api/snapshot')).json()).device.id as string)
      await owner.json(`devices/${id}`, { method: 'PATCH', body: { scopes: ['view', 'run'] } })
      await codex.getByText('已用 68%', { exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await surface(page).waitFor({ state: 'hidden' })
      await enrollBrowser(page, nextHost, { scopes: ['view', 'run', 'admin'] })
      await page.keyboard.press('Alt+Shift+U')
      await surface(page).waitFor()
      expect(
        await surface(page)
          .getByText(/p•••@e•••/u)
          .count(),
      ).toBe(0)
    } finally {
      await context.close()
      await nextHost.close()
    }
  })

  it('keeps the reason above the actions on a phone and queues just one continuation for the reset', async () => {
    const failed = await begin('codex', 'echo hi')
    const prompt = `errors ${JSON.stringify([{ say: '已经核对构建。' }, { message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded' }])}`
    await writeFile(pushed, JSON.stringify(limits(100, 68)))
    await owner.json(`tasks/${failed}/prompt`, { method: 'POST', body: { prompt, requestId: randomUUID() } })
    const detail = () => owner.json<TaskDetail>(`tasks/${failed}`)
    await expect.poll(async () => (await detail()).summary.status).toBe('failed')
    const reset = (await detail()).messages.find(message => message.errorCode === 'usage-limited')?.resetsAt
    expect(reset).toBeDefined()
    const page = await open(390, 'light', failed)
    try {
      const row = page.locator('.message-system.is-failed').last()
      const later = row.getByRole('button', { name: /\d{2}:\d{2} 继续$/u })
      await later.waitFor()
      expect(await row.getByRole('button').count()).toBe(3)
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 })
        await noHorizontalOverflow(page)
        expect(
          await row.evaluate(element => {
            const reason = element.querySelector('p')!.getBoundingClientRect()
            return [...element.querySelectorAll('button')].every(button => button.getBoundingClientRect().top >= reason.bottom)
          }),
        ).toBe(true)
      }
      await later.click()
      await expect.poll(async () => (await detail()).queue?.map(item => item.sendAt)).toEqual([reset])
      await later.waitFor({ state: 'hidden' })
      await page.getByRole('region', { name: '排队发送', exact: true }).waitFor()
    } finally {
      await page.context().close()
    }
  })

  it('redeems a subscription rate-limit reset pass from notice or panel and settles without double-charging', async () => {
    // The driver's observation time determines whether a zero-usage window has a whole period left.
    const now = Date.now()
    const resetHost = await startTestHost({ demo: false, clock: () => now })
    try {
      const resetOwner = await resetHost.enroll({ listener: 'unix' })
      const bin = join(resetHost.root, 'bin-passes')
      await mkdir(bin)
      const command = join(bin, 'codex')
      await writeFile(command, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`)
      await chmod(command, 0o755)
      const limitsFile = join(resetHost.root, 'codex-passes-limits.json')
      const blockedLimits = (fiveHour: number, weekly: number) => ({
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: fiveHour, windowDurationMins: 300, resetsAt: seconds(now + 2.5 * HOUR) },
        secondary: { usedPercent: weekly, windowDurationMins: 10080, resetsAt: seconds(now + 168 * HOUR) },
        planType: 'plus',
        rateLimitReachedType: 'rate_limit_reached',
      })
      await writeFile(
        limitsFile,
        JSON.stringify({
          ordinaryUsageAllowed: false,
          rateLimits: blockedLimits(100, 68),
          rateLimitsByLimitId: { codex: blockedLimits(100, 68) },
          rateLimitResetCredits: {
            availableCount: 2,
            credits: [
              { id: 'c1', resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(now + 72 * HOUR) },
              { id: 'c2', resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(now + 11.5 * 24 * HOUR) },
            ],
          },
          accountId: 'acct_passes_01',
          rateLimitUpsell: null,
        }),
      )
      await resetOwner.confirmedJson('agents', {
        body: {
          id: 'codex-passes',
          name: 'Codex',
          presetId: 'codex',
          command,
          args: [],
          env: { FAKE_CODEX_RATE_LIMITS_FILE: limitsFile },
        },
      })
      const { sessionId: passSession } = await resetOwner.confirmedJson<{ sessionId: string }>('tasks', {
        body: { prompt: 'echo hi', requestId: randomUUID(), harnessId: 'codex-passes' },
      })
      for (let tries = 0; (await resetOwner.json<TaskDetail>(`tasks/${passSession}`)).summary.status !== 'idle'; tries++) {
        if (tries > 300) throw new Error('the codex-passes session did not settle')
        await new Promise(done => setTimeout(done, 50))
      }
      await expect
        .poll(
          async () => (await resetOwner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === 'codex-passes')?.quota,
        )
        .toMatchObject({ state: 'limited', resetCredits: { availableCount: 2 } })

      const settlePaint = async (page: Page) => {
        await motionEnded(page)
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
      }

      // A view-only browser sees the available pass count read-only, never the redeem triggers.
      const viewContext = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        reducedMotion: 'reduce',
        locale: 'zh-CN',
      })
      const viewPage = await viewContext.newPage()
      viewPage.setDefaultTimeout(15_000)
      try {
        await enrollBrowser(viewPage, resetHost, { url: (await resetHost.invite(['view'], 'loopback-tcp')).url })
        await openSession(viewPage, passSession)
        await chip(viewPage).getByText('5 小时 100% · 周 68%', { exact: true }).waitFor()
        expect(await viewPage.locator('.composer-quota-notice').count()).toBe(0)
        expect(await viewPage.getByRole('button', { name: '使用重置卡…', exact: true }).count()).toBe(0)
        await chip(viewPage).click()
        await surface(viewPage).waitFor()
        const pass = surface(viewPage).locator('.quota-pass')
        await pass.getByText('可用重置卡 2 张', { exact: true }).waitFor()
        expect(await pass.getByRole('button', { name: '使用重置卡', exact: true }).count()).toBe(0)
      } finally {
        await viewContext.close()
      }

      // A browser with `run` sees the notice and can inspect the armed pass at all widths & themes before redeeming.
      for (const width of [1440, 768, 390, 320]) {
        const phone = width <= 390
        const context = await browser.newContext({
          viewport: { width, height: 900 },
          colorScheme: 'light',
          hasTouch: phone,
          reducedMotion: 'reduce',
          locale: 'zh-CN',
        })
        const page = await context.newPage()
        page.setDefaultTimeout(15_000)
        try {
          await enrollBrowser(page, resetHost, { scopes: ['view', 'run', 'admin'] })
          await openSession(page, passSession)
          const notice = page.locator('main.workspace:not([inert]) .composer-quota-notice')
          await notice.waitFor()
          expect(await notice.textContent()).toMatch(/^Codex 5 小时额度已用尽 · 2 小时 (?:2\d|30) 分钟后重置 · 可用重置卡 2 张/u)
          const noticeBtn = notice.getByRole('button', { name: '使用重置卡…', exact: true })
          await noticeBtn.waitFor()

          for (const theme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme: theme })
            await settlePaint(page)
            await noHorizontalOverflow(page)
            await page.screenshot({ path: `${OUTPUT}/reset-notice--${width}-${theme}.png`, animations: 'disabled' })
          }

          await page.emulateMedia({ colorScheme: 'light' })
          await noticeBtn.click()
          await surface(page).waitFor()
          const pass = surface(page).locator('.quota-pass[data-armed]')
          await pass.waitFor()
          const prompt = '使用 1 张重置卡重置 Codex 当前周期额度？确认后剩余 1 张。'
          await pass.getByText(prompt, { exact: true }).waitFor()
          const confirmBtn = pass.getByRole('button', { name: '确认重置', exact: true })
          await expect.poll(() => confirmBtn.evaluate(element => element === document.activeElement)).toBe(true)
          expect(
            await confirmBtn.evaluate(button => document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent),
          ).toBe(prompt)
          await reachable(confirmBtn)

          for (const theme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme: theme })
            await settlePaint(page)
            await noHorizontalOverflow(page)
            await page.screenshot({ path: `${OUTPUT}/reset-armed--${width}-${theme}.png`, animations: 'disabled' })
          }
          await pass.getByRole('button', { name: '取消' }).click()
          const trigger = surface(page).getByRole('button', { name: '使用重置卡', exact: true })
          await reachable(trigger)
          await noHorizontalOverflow(page, surface(page).locator('.quota-pass'))
          if (phone) expect(await tooltipText(page, surface(page).locator('time').last(), true)).toMatch(/\d{2}:\d{2}/u)
          await surface(page).screenshot({ path: `${OUTPUT}/reset-ready--${width}-dark.png`, animations: 'disabled' })
        } finally {
          await context.close()
        }
      }

      // Escape cancels only the confirmation drawer, returns focus, and redeeming resets limits cleanly.
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        reducedMotion: 'reduce',
        locale: 'zh-CN',
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      try {
        await enrollBrowser(page, resetHost, { scopes: ['view', 'run', 'admin'] })
        await openSession(page, passSession)
        await page
          .locator('main.workspace:not([inert]) .composer-quota-notice')
          .getByRole('button', { name: '使用重置卡…', exact: true })
          .click()
        await surface(page).locator('.quota-pass[data-armed]').waitFor()
        const pass = surface(page).locator('.quota-pass')
        await expect
          .poll(() => pass.getByRole('button', { name: '确认重置', exact: true }).evaluate(element => element === document.activeElement))
          .toBe(true)

        await page.keyboard.press('Escape')
        await expect.poll(() => surface(page).locator('.quota-pass[data-armed]').count()).toBe(0)
        expect(await surface(page).isVisible()).toBe(true)
        const triggerBtn = pass.getByRole('button', { name: '使用重置卡', exact: true })
        await expect.poll(() => triggerBtn.evaluate(element => element === document.activeElement)).toBe(true)

        await triggerBtn.click()
        await surface(page).locator('.quota-pass[data-armed]').waitFor()
        await pass.getByRole('button', { name: '确认重置', exact: true }).click()

        await pass.getByText('额度已重置 · 剩余 1 张', { exact: true }).waitFor()
        await expect.poll(() => surface(page).locator('.limit-window').getByText('已用 0%', { exact: true }).count()).toBe(2)
        expect(await page.locator('.composer-quota-notice').count()).toBe(0)
        await settlePaint(page)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUTPUT}/reset-done--1440-light.png`, animations: 'disabled' })

        await page.setViewportSize({ width: 390, height: 900 })
        await page.emulateMedia({ colorScheme: 'dark' })
        await pass.getByText('额度已重置 · 剩余 1 张', { exact: true }).waitFor()
        await settlePaint(page)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUTPUT}/reset-done--390-dark.png`, animations: 'disabled' })

        // Both windows now show zero. Only the weekly one has a full period left.
        await pass.getByText('可用重置卡 1 张', { exact: true }).waitFor()
        await pass.getByText('11 天后到期', { exact: true }).waitFor()
        expect(await triggerBtn.count()).toBe(0)
        const rows = surface(page).locator('.limit-window')
        await rows
          .first()
          .getByText(/^2 小时 2\d 分钟后重置$/u)
          .waitFor()
        await rows.last().getByText('本周期尚未开始', { exact: true }).waitFor()
        for (const width of [320, 390, 768, 1440]) {
          await page.setViewportSize({ width, height: 900 })
          for (const theme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme: theme })
            await settlePaint(page)
            await noHorizontalOverflow(page, surface(page).locator('.usage-harness'))
            const timing = await rows.last().locator('.limit-window-reset').boundingBox()
            const meter = await rows.last().getByRole('meter').boundingBox()
            const passBox = (await pass.boundingBox())!
            const overlaps =
              timing!.x < meter!.x + meter!.width - 0.5
              && meter!.x < timing!.x + timing!.width - 0.5
              && timing!.y < meter!.y + meter!.height - 0.5
              && meter!.y < timing!.y + timing!.height - 0.5
            expect(overlaps, `${width} ${theme}`).toBe(false)
            expect(Math.max(timing!.y + timing!.height, meter!.y + meter!.height)).toBeLessThanOrEqual(passBox.y)
            await surface(page).screenshot({ path: `${OUTPUT}/reset-idle--${width}-${theme}.png`, animations: 'disabled' })
          }
        }
      } finally {
        await context.close()
      }
    } finally {
      await resetHost.close()
    }
  })
})
