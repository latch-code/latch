/**
 * The browser of `pnpm perf:open` (apps/host/test/perf/open.ts), which starts this as a child process and asks for one
 * page at a time: it opens sessions as a person does and says what each opening did on screen.
 */
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'
import { browserLaunchOptions, connected } from '../helpers/browser.ts'
import { backToPhoneSessions, motionEnded, settleShell, showShelvesWhole } from '../helpers/layout.ts'
import { analyse, type OpenResult } from './analyse.ts'
import { keepFrames, recordFrames, type Painted } from './frames.ts'
import { installSampler, READ_THE_LOAD } from './sampler.ts'

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  phone: { width: 390, height: 844 },
} as const

interface PageRequest {
  /** The Host's one-time address for this browser. */
  url: string
  viewport: keyof typeof VIEWPORTS
  scheme: 'light' | 'dark'
  sessions: { first: string; cold: string; ahead: string; huge: string }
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

/** The loader this runs under wraps every named function in a helper that a page does not have. */
const NAMED = 'globalThis.__name ??= value => value'

let browser: Browser | undefined

async function measure(request: PageRequest): Promise<Record<string, CaseResult>> {
  browser ??= await chromium.launch(browserLaunchOptions())
  const phone = request.viewport === 'phone'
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
  try {
    await workerContext.addInitScript(NAMED)
    const worker = await workerContext.newPage()
    await worker.goto('about:blank')
    return await openSessions(context, worker, request, phone)
  } finally {
    await context.close()
    await workerContext.close()
  }
}

async function openSessions(context: BrowserContext, worker: Page, request: PageRequest, phone: boolean) {
  const { sessions } = request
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

  /** The session's row, on screen and at rest: the way to it is not what is measured. */
  const rowOf = async (id: string): Promise<Locator> => {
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
      const picture = join(request.directory, 'no-row.jpg')
      await page.screenshot({ path: picture, type: 'jpeg' }).catch(() => {})
      throw new Error(`the row of ${id} is not in the list (${picture})`, { cause })
    }
    await motionEnded(page)
    return row
  }

  const open = async (name: string, id: string, ahead = false): Promise<CaseResult> => {
    const row = await rowOf(id)
    // A pointer that already lies where the row came to rest does not enter it.
    if (!phone) await page.mouse.move(1, 1)
    // Whatever the page still does by itself after the way here, a warm-up among them, is over.
    await delay(500)
    const stopFrames = await recordFrames(cdp)
    await page.evaluate(id => window.openPerf.start(id), id)
    if (ahead) {
      // The page may have read it while idle: pointing at the row then asks nothing.
      const read = page
        .waitForResponse(response => new URL(response.url()).pathname.endsWith(`/tasks/${id}`), { timeout: 3_000 })
        .catch(() => undefined)
      await row.hover()
      await (await read)?.finished()
      await delay(100)
    }
    if (phone) await row.tap()
    else await row.click()
    return watch(name, id, stopFrames)
  }

  /** What the page did from the start until a while after the session's content came. */
  const watch = async (name: string, id: string, stopFrames: Awaited<ReturnType<typeof recordFrames>>): Promise<CaseResult> => {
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
    return { ...result, painted: painted.filter(change => change.at > contentAt + 34) }
  }

  // The page reads the newest sessions by itself once a session is open, the largest among them: it is kept from that one.
  const huge = `**/link/api/tasks/${sessions.huge}?*`
  await page.route(huge, route => route.abort())
  const cases: Record<string, CaseResult> = {}
  cases.first = await open('first', sessions.first)
  cases.cold = await open('cold', sessions.cold)
  if (!phone) cases.ahead = await open('ahead', sessions.ahead, true)
  cases.return = await open('return', sessions.first)
  await page.unroute(huge)
  cases.huge = await open('huge', sessions.huge)
  cases.coldAgain = await open('coldAgain', sessions.cold)
  cases.hugeAgain = await open('hugeAgain', sessions.huge)
  // The page itself, loaded again at the session on screen: the shell's own late rows show here.
  await delay(500)
  const stopFrames = await recordFrames(cdp)
  await page.evaluate(key => sessionStorage.setItem(key, ''), READ_THE_LOAD)
  await page.reload({ waitUntil: 'commit' })
  cases.load = await watch('load', sessions.huge, stopFrames)
  return cases
}

const answer = (message: unknown) => void (process.connected && process.send!(message))
process.on('message', (request: PageRequest) => {
  measure(request).then(
    result => answer({ result }),
    (error: unknown) => answer({ error: error instanceof Error ? (error.stack ?? error.message) : String(error) }),
  )
})
process.once('disconnect', () => {
  void (browser?.close() ?? Promise.resolve()).finally(() => process.exit())
})
process.on('SIGINT', () => {})
