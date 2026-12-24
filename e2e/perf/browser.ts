/**
 * The browser of `pnpm perf:open` (apps/host/test/perf/open.ts), which starts this as a child process and asks for one
 * page at a time: it opens sessions, moves about the shell and loads the page as a person does, and says what each step
 * did on screen.
 */
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type BrowserContext, type CDPSession, type Locator, type Page } from '@playwright/test'
import { browserLaunchOptions, connected } from '../helpers/browser.ts'
import { backToPhoneSessions, motionEnded, openPanelTab, settleShell, showShelvesWhole } from '../helpers/layout.ts'
import { analyse, type OpenResult } from './analyse.ts'
import { keepFrames, recordFrames, type Painted } from './frames.ts'
import { installSampler, READ_THE_LOAD, type Watched } from './sampler.ts'

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  phone: { width: 390, height: 844 },
} as const

type BrowserRequest =
  | ({ type: 'page' } & PageRequest)
  /** On the page of the request before: `session` is one whose turn is under way. */
  | { type: 'running'; session: string; from: string }
  | { type: 'close' }

interface PageRequest {
  /** The Host's one-time address for this browser. */
  url: string
  viewport: keyof typeof VIEWPORTS
  scheme: 'light' | 'dark'
  sessions: { first: string; cold: string; ahead: string; huge: string }
  groups: Array<'sessions' | 'shell' | 'running'>
  /** Where the frames go. */
  directory: string
  /** Times slower than this machine the page's main thread runs. */
  cpu: number
  /** Holds each read of a session this long, as a busy or remote Host does. */
  holdMs: number
}

type CaseResult = OpenResult & {
  /** From the presented frames after the content first showed: what of the window still changed. */
  painted: Painted[]
}

/** How long an opening is watched after its content came. */
const AFTER_CONTENT_MS = 1_500
const CONTENT_TIMEOUT_MS = 30_000

/** Marks the control a step presses. */
const PRESSED = 'data-perf-pressed'

/** The loader this runs under wraps every named function in a helper that a page does not have. */
const NAMED = 'globalThis.__name ??= value => value'

let browser: Browser | undefined
let opened: OpenedPage | undefined

/** One signed-in page and what measures it. */
class OpenedPage {
  readonly phone: boolean
  private readonly context: BrowserContext
  private readonly page: Page
  private readonly cdp: CDPSession
  /** A page that decodes the recorded frames. */
  private readonly worker: Page
  private readonly request: PageRequest

  private constructor(request: PageRequest, context: BrowserContext, page: Page, cdp: CDPSession, worker: Page) {
    this.request = request
    this.phone = request.viewport === 'phone'
    this.context = context
    this.page = page
    this.cdp = cdp
    this.worker = worker
  }

  static async start(request: PageRequest): Promise<OpenedPage> {
    browser ??= await chromium.launch(browserLaunchOptions())
    const touch = request.viewport !== 'desktop'
    const context = await browser.newContext({
      viewport: VIEWPORTS[request.viewport],
      colorScheme: request.scheme,
      isMobile: touch,
      hasTouch: touch,
      reducedMotion: 'no-preference',
      locale: 'zh-CN',
    })
    const workerContext = await browser.newContext()
    await workerContext.addInitScript(NAMED)
    const worker = await workerContext.newPage()
    await worker.goto('about:blank')
    const page = await context.newPage()
    page.setDefaultTimeout(CONTENT_TIMEOUT_MS)
    await page.addInitScript(NAMED)
    await page.addInitScript(installSampler, READ_THE_LOAD)
    await page.goto(request.url)
    await page.getByTestId('enroll-submit').click()
    await connected(page)
    await page.locator('.onboarding').waitFor({ state: 'detached' })
    if (request.holdMs > 0)
      await page.route('**/link/api/tasks/*?history=tail', async route => {
        await delay(request.holdMs)
        await route.continue().catch(() => {})
      })
    const cdp = await context.newCDPSession(page)
    if (request.cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: request.cpu })
    return new OpenedPage(request, context, page, cdp, worker)
  }

  async close(): Promise<void> {
    await this.context.close()
    await this.worker.context().close()
  }

  /** The session's row, on screen and at rest: the way to it is not what is measured. */
  private async rowOf(id: string): Promise<Locator> {
    const { page, phone } = this
    if (phone) {
      if ((await page.locator('.app-shell').getAttribute('data-entry')) !== 'sessions')
        await page.locator('.phone-tabs').getByRole('button', { name: 'Code', exact: true }).click()
      await backToPhoneSessions(page)
    }
    const drawer = page.getByRole('button', { name: '打开会话列表', exact: true })
    if (await drawer.isVisible()) await drawer.click()
    await settleShell(page)
    await showShelvesWhole(page)
    const row = page.locator(`${phone ? '.phone-list:not([inert])' : '#session-navigation'} [data-task-id="${id}"]`).first()
    try {
      await row.scrollIntoViewIfNeeded({ timeout: 10_000 })
    } catch (cause) {
      const picture = join(this.request.directory, 'no-row.jpg')
      await page.screenshot({ path: picture, type: 'jpeg' }).catch(() => {})
      throw new Error(`the row of ${id} is not in the list (${picture})`, { cause })
    }
    await motionEnded(page)
    return row
  }

  /** `ahead`: the pointer has rested on the row. `pressMs`: the button is down that long, as under a finger. */
  async open(name: string, id: string, { ahead = false, pressMs = 0 } = {}): Promise<CaseResult> {
    const { page } = this
    const row = await this.rowOf(id)
    return this.press(
      name,
      row,
      { on: `[data-task-id="${id}"]` },
      id,
      ahead
        ? async () => {
            // The page may have read it while idle: pointing at the row then asks nothing.
            const read = page
              .waitForResponse(response => new URL(response.url()).pathname.endsWith(`/tasks/${id}`), { timeout: 3_000 })
              .catch(() => undefined)
            await row.hover()
            await (await read)?.finished()
            await delay(100)
          }
        : undefined,
      pressMs,
    )
  }

  /** Presses a control of the shell and watches what it `brings` or `removes`. */
  async step(name: string, control: Locator, wanted: Omit<Watched, 'on'>): Promise<CaseResult> {
    await control.waitFor()
    await motionEnded(this.page)
    // Marked at the last moment: a control drawn again meanwhile is another element.
    return this.press(name, control, { on: `[${PRESSED}]`, ...wanted }, null, () =>
      control.evaluate((element, mark) => {
        for (const marked of document.querySelectorAll(`[${mark}]`)) marked.removeAttribute(mark)
        // The button itself: a name can stand in a label whose icon takes the click.
        ;(element.closest('button, a') ?? element).setAttribute(mark, '')
      }, PRESSED),
    )
  }

  private async press(
    name: string,
    control: Locator,
    watched: Watched,
    id: string | null,
    before?: () => Promise<void>,
    pressMs = 0,
  ): Promise<CaseResult> {
    const { page, phone } = this
    // A pointer that already lies where the row came to rest does not enter it.
    if (!phone) await page.mouse.move(1, 1)
    // Whatever the page still does by itself after the way here, a warm-up among them, is over.
    await delay(500)
    const stopFrames = await recordFrames(this.cdp)
    await page.evaluate(wanted => window.openPerf.start(wanted), watched)
    await before?.()
    if (phone) await control.tap()
    else await control.click({ delay: pressMs })
    return this.watch(name, id, stopFrames)
  }

  /** Loads the page again where it is: `id`, or null on a page that shows no session. */
  async load(name: string, id: string | null, brings?: string): Promise<CaseResult> {
    const { page } = this
    await delay(500)
    const stopFrames = await recordFrames(this.cdp)
    await page.evaluate(
      ([key, wanted]) => sessionStorage.setItem(key!, wanted!),
      [READ_THE_LOAD, JSON.stringify({ on: null, ...(brings ? { brings } : {}) } satisfies Watched)],
    )
    await page.reload({ waitUntil: 'commit' })
    return this.watch(name, id, stopFrames, true)
  }

  /** What the page did from the start until a while after what was asked for came. */
  private async watch(
    name: string,
    id: string | null,
    stopFrames: Awaited<ReturnType<typeof recordFrames>>,
    fromTheFirstFrame = false,
  ): Promise<CaseResult> {
    const { page, request, worker } = this
    try {
      await page.waitForFunction(() => window.openPerf.contentAt() !== null, undefined, { timeout: CONTENT_TIMEOUT_MS })
    } catch (cause) {
      const picture = join(request.directory, `${name}-never-shown.jpg`)
      await page.screenshot({ path: picture, type: 'jpeg' }).catch(() => {})
      const { clickedAt, frames, requests } = await page.evaluate(() => window.openPerf.stop())
      const said = JSON.stringify({ clickedAt, last: frames.at(-1)?.shows, requests: requests.slice(-12) })
      throw new Error(`${name}: no content came (${picture}); ${said}`, { cause })
    }
    await delay(AFTER_CONTENT_MS + 100)
    const [shots, record] = [await stopFrames(), await page.evaluate(() => window.openPerf.stop())]
    const wall = await page.evaluate(at => performance.timeOrigin + at, record.clickedAt)
    const result = analyse(record, id, AFTER_CONTENT_MS)
    const contentAt = result.content?.at ?? 0
    const painted = await keepFrames(worker, shots, wall, wall + contentAt + AFTER_CONTENT_MS, join(request.directory, name))
    return { ...result, painted: fromTheFirstFrame ? painted : painted.filter(change => change.at > contentAt + 34) }
  }

  async sessions(): Promise<Record<string, CaseResult>> {
    const { page, phone } = this
    const { sessions } = this.request
    // The page reads the newest sessions by itself once a session is open, the largest among them: it is kept from that one.
    const huge = `**/link/api/tasks/${sessions.huge}?*`
    await page.route(huge, route => route.abort())
    const cases: Record<string, CaseResult> = {}
    cases.first = await this.open('first', sessions.first)
    cases.cold = await this.open('cold', sessions.cold)
    if (!phone) cases.ahead = await this.open('ahead', sessions.ahead, { ahead: true })
    cases.return = await this.open('return', sessions.first)
    await page.unroute(huge)
    cases.huge = await this.open('huge', sessions.huge)
    cases.coldAgain = await this.open('coldAgain', sessions.cold)
    cases.hugeAgain = await this.open('hugeAgain', sessions.huge)
    // The page itself, loaded again at the session on screen: the shell's own late rows show here.
    cases.load = await this.load('load', sessions.huge)
    return cases
  }

  /** The rest of the shell, from a long session on screen; each place is entered a second time, once it has been visited. */
  async shell(): Promise<Record<string, CaseResult>> {
    const { page, phone } = this
    const { sessions } = this.request
    const cases: Record<string, CaseResult> = {}
    await this.open('unmeasured', sessions.cold)
    const conversation = 'main.workspace:not([inert]) .transcript [data-message-id]'
    const chrome = page.locator('.titlebar, .workbench-tablet-rail, #session-navigation, .topbar')
    const named = (name: string | RegExp) => chrome.getByRole('button', { name, exact: true }).filter({ visible: true }).first()

    // Pre-arrange 概要 on the cold session so toggling 侧边面板 measures opening and shutting SessionOverview.
    const panel = named('侧边面板')
    const changes = named('改动')
    const back = page.locator('.info-page-head button').first()
    const wide = this.request.viewport === 'desktop'
    const inPanel = (what: string) => `:is(.inspector-column, .info-page) ${what}`
    await panel.click()
    await openPanelTab(page, '概要')
    await page.locator(inPanel('.session-overview')).waitFor()
    if (!wide) {
      await (phone ? back : panel).click()
      await page.locator(inPanel('.session-overview')).waitFor({ state: 'hidden' })
    }
    await settleShell(page)
    if (wide) cases.overviewShut = await this.step('overviewShut', panel, { removes: inPanel('.session-overview') })
    cases.overview = await this.step('overview', panel, { brings: inPanel('.session-overview') })
    if (!wide) cases.overviewShut = await this.step('overviewShut', phone ? back : panel, { removes: inPanel('.session-overview') })
    cases.changes = await this.step('changes', changes, { brings: inPanel('.changes-panel') })
    cases.changesShut = await this.step('changesShut', phone ? back : panel, { removes: inPanel('.changes-panel') })

    const tab = (entry: string) => page.locator(`.phone-tabs [data-entry="${entry}"]`)
    if (phone) await this.rowOf(sessions.cold)
    const agents = phone
      ? tab('agents')
      : page
          .locator('.space-switch, .space-buttons, .workbench-tablet-rail')
          .getByText('我的 Agent')
          .or(named('我的 Agent'))
          .filter({ visible: true })
          .first()
    const code = phone
      ? tab('sessions')
      : page
          .locator('.space-switch, .space-buttons, .workbench-tablet-rail')
          .getByText('Code')
          .or(named('Code'))
          .filter({ visible: true })
          .first()
    const codeShown = phone ? '.phone-list:not([inert]) [data-task-id]' : conversation
    for (const time of ['', 'Again']) {
      cases[`agents${time}`] = await this.step(`agents${time}`, agents, { brings: '.agents-page:not([hidden])' })
      cases[`code${time}`] = await this.step(`code${time}`, code, { brings: codeShown, removes: '.agents-page:not([hidden])' })
    }
    const settings = page.locator('[data-testid="open-settings"]').filter({ visible: true }).first()
    for (const time of ['', 'Again']) {
      if (!(await settings.isVisible())) await page.getByRole('button', { name: '打开会话列表', exact: true }).click()
      await settleShell(page)
      cases[`settings${time}`] = await this.step(`settings${time}`, settings, { brings: '.settings-overlay .settings-page' })
      cases[`settingsShut${time}`] = await this.step(`settingsShut${time}`, page.getByTestId('close-settings'), {
        removes: '.settings-overlay',
      })
    }
    // The page loaded where no session is open.
    if (!phone) await page.keyboard.press('Escape')
    if (phone) await this.rowOf(sessions.cold)
    else
      await page.evaluate(() => {
        for (const key of Object.keys(sessionStorage)) if (key.startsWith('latch.selected.')) sessionStorage.removeItem(key)
      })
    cases.loadHome = await this.load('loadHome', null, phone ? '.phone-list:not([inert]) [data-task-id]' : '.workbench-home .composer')
    return cases
  }

  /** `session` writes its reply while it is opened, left and opened again; `from` is a session at rest. */
  async running(session: string, from: string): Promise<Record<string, CaseResult>> {
    const cases: Record<string, CaseResult> = {}
    await this.open('unmeasured', from)
    cases.running = await this.open('running', session)
    cases.runningLeft = await this.open('runningLeft', from)
    cases.runningAgain = await this.open('runningAgain', session)
    await this.open('unmeasured', from)
    // With a mouse the page reads the row as it is pressed.
    if (!this.phone) cases.runningPressed = await this.open('runningPressed', session, { pressMs: 80 })
    cases.runningLoad = await this.load('runningLoad', session)
    return cases
  }
}

async function answerTo(request: BrowserRequest): Promise<Record<string, CaseResult> | undefined> {
  if (request.type === 'page') {
    opened = await OpenedPage.start(request)
    const wanted = (group: PageRequest['groups'][number]) => request.groups.includes(group)
    return { ...(wanted('sessions') ? await opened.sessions() : {}), ...(wanted('shell') ? await opened.shell() : {}) }
  }
  if (request.type === 'running') return opened!.running(request.session, request.from)
  await opened?.close()
  opened = undefined
  return undefined
}

const answer = (message: unknown) => void (process.connected && process.send!(message))
process.on('message', (request: BrowserRequest) => {
  answerTo(request).then(
    result => answer({ result }),
    (error: unknown) => answer({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) }),
  )
})
process.once('disconnect', () => {
  void (browser?.close() ?? Promise.resolve()).finally(() => process.exit())
})
process.on('SIGINT', () => {})
