import type { ElectronApplication, Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { CustomAgent, WorkspaceInfo } from '@latch-code/protocol'
import { makeTestTls } from '@latch-code/testkit'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { motionEnded, openSessions, settleShell } from './helpers/layout.ts'
import { freePort, openPairedDesktop } from './helpers/paired-computers.ts'

const SHOTS = process.env.LATCH_SHOTS_DIR ?? 'test-results/multi-host-frame'
const PROJECT = '星图工作台'
/** What the desktop app sends its page on entering full screen (`FULL_SCREEN_CHANNEL`, apps/desktop/src/main.cjs). */
const FULL_SCREEN_CHANNEL = 'latch:window:full-screen'

/** Left, top, width and height in window coordinates, or why there is no rectangle. */
type Place = [number, number, number, number] | 'absent'

interface Scene {
  lights: boolean
  sidebar: string | null
  remote: boolean
  /** The window's own parts, and the bell. */
  parts: Record<string, Place>
  /** The rows of the list, each by the computer, the project and the session it stands for. */
  rows: Record<string, Place>
  /** This Mac's 新会话草稿 row: the place on stage, a row like any other, or not in the list. */
  draft: 'current' | 'ordinary' | null
  /** Where the page on stage lies, whichever shell draws it. */
  page: Place
  /** The box the stage is seen in: the frame the window draws, or the page's own where it draws none. */
  stage: Place
  frame: { radius: string; border: string; ring: string } | null
  /** What the four corners of the stage look like, in the pictures of a home (`corners` below). */
  corners?: number[][]
  sidebarEdge: string
  /** Where the page's own part of the title row starts: the name of its computer. */
  start: Place
  /** 项目总览 in the title row of a session of a saved project. */
  overview: Place
  /** The chosen project's summary in the title row of a home. */
  summary: Place
  /** A project's head: its place, and where its views are offered. */
  project: { head: Place; views: string } | null
  /** The controls of the title row's start, of both shells: a repeated one shows as an extra name. */
  lead: string[]
  /** Controls of the lead that something else covers. */
  covered: string[]
}

/** Installs `latchFrame` in the page: what it reads there is what a person sees, not what a component believes. */
function installProbe() {
  const shown = (element: Element | null | undefined): element is HTMLElement =>
    !!element
    && element.getClientRects().length > 0
    && (element as HTMLElement).checkVisibility({ visibilityProperty: true, opacityProperty: true })
  const round = (value: number) => Math.round(value * 100) / 100
  const place = (element: Element | null | undefined): Place => {
    if (!shown(element)) return 'absent'
    const box = element.getBoundingClientRect()
    return [round(box.left), round(box.top), round(box.width), round(box.height)]
  }
  const first = (root: ParentNode, selector: string) => [...root.querySelectorAll(selector)].find(shown)
  const mac = () => document.querySelector<HTMLElement>('.shell-stack > .app-shell:not([data-embedded-stage])')!
  const other = () => [...document.querySelectorAll<HTMLElement>('.shell-stack > .app-shell[data-embedded-stage]')].find(shown)
  const parts = (): Record<string, Place> => {
    const lead = mac().querySelector('.titlebar > .titlebar-lead')!
    const [back, forward] = lead.querySelectorAll('.work-travel button')
    const list = mac().querySelector('.sidebar-spaces')
    return {
      rail: place(mac().querySelector('.work-rail')),
      list: place(list),
      row: place(mac().querySelector(':scope > .titlebar')),
      lead: place(lead),
      mark: place(first(lead, '.brand-mark')),
      name: place(first(lead, '.titlebar-wordmark-text')),
      toggle: place(first(lead, '[aria-controls="session-navigation"]')),
      back: place(back),
      forward: place(forward),
      bell: place(first(document, '[data-notification-bell]')),
      strip: place(mac().querySelector(':scope > .workbench-connection')),
    }
  }
  const rows = (): Record<string, Place> => {
    const found: Record<string, Place> = {}
    const heads = ':is(.device-head, .shelf-head, .project-draft, .session-item:has([data-task-id], [data-other-task]))'
    for (const row of mac().querySelectorAll<HTMLElement>(`.sidebar-spaces ${heads}`)) {
      if (!shown(row)) continue
      const computer = row.closest<HTMLElement>('[data-other-computer]')?.dataset.otherComputer ?? 'mac'
      const project = row.closest<HTMLElement>('[data-other-project]')?.dataset.otherProject
      const shelf = row.closest<HTMLElement>('[data-shelf]')?.dataset.shelf ?? project ?? ''
      const task = row.querySelector<HTMLElement>('[data-task-id], [data-other-task]')?.dataset
      const kind = row.matches('.project-draft') ? 'draft' : (task?.taskId ?? task?.otherTask ?? 'head')
      found[[computer, shelf, kind].filter(Boolean).join(' / ')] = place(row)
    }
    return found
  }
  const frameBox = () => {
    // Four strips around no box of their own: the top one gives the frame's start and width, the bottom one its end.
    const strips = mac().querySelector<HTMLElement>(':scope > .stage-outline')
    const strip = (edge: string) => strips?.querySelector<HTMLElement>(`[data-edge="${edge}"]`)
    const [first, last] = [strip('top'), strip('bottom')]
    if (!first || !last || !shown(first)) return null
    const [top, bottom] = [getComputedStyle(first), getComputedStyle(last)]
    const [start, end] = [first.getBoundingClientRect(), last.getBoundingClientRect()]
    return {
      place: [round(start.left), round(start.top), round(start.width), round(end.bottom - start.top)] as Place,
      radius: [top.borderTopLeftRadius, top.borderTopRightRadius, bottom.borderBottomRightRadius, bottom.borderBottomLeftRadius].join(' '),
      border: `${top.borderTopWidth} ${top.borderTopStyle} ${top.borderTopColor}`,
      ring: top.boxShadow,
    }
  }
  const scene = (): Scene => {
    const shell = mac()
    const remote = other()
    const frame = frameBox()
    const page = remote ?? shell
    const main = place(first(page, ':scope > .workbench-home') ?? first(page, ':scope > .workspace'))
    // The whole stage, its title row included: another computer's shell, or this Mac's window less its sidebar.
    const edge = shell.getBoundingClientRect()
    const strip = shell.querySelector(':scope > .workbench-connection')!.getBoundingClientRect()
    const left = shell.querySelector(':scope > .sidebar')!.getBoundingClientRect().right
    const own: Place = remote ? place(remote) : [round(left), round(edge.top), round(edge.right - left), round(strip.top - edge.top)]
    const start = first(document, '.titlebar .work-landing-context > *')
    const head = first(document, '.pj-head')
    const views = first(document, '.pj-facets')
    const draft = first(shell, '.sidebar-spaces .project-draft')
    const buttons = [...document.querySelectorAll<HTMLElement>('.titlebar :is(.titlebar-lead, .titlebar-foot) button')].filter(shown)
    return {
      lights: shell.hasAttribute('data-lights'),
      sidebar: shell.getAttribute('data-sidebar'),
      remote: remote !== undefined,
      parts: parts(),
      rows: rows(),
      draft: !draft ? null : draft.getAttribute('aria-current') === 'page' ? 'current' : 'ordinary',
      page: main,
      stage: frame?.place ?? own,
      frame: frame && { radius: frame.radius, border: frame.border, ring: frame.ring },
      start: start ? ([...place(start).slice(0, 2), 0, 0] as Place) : 'absent',
      overview: place(first(document, '.titlebar button[aria-label="项目总览"]')),
      summary: place(first(document, '.titlebar .project-summary-trigger')),
      sidebarEdge: getComputedStyle(shell.querySelector(':scope > .sidebar')!).boxShadow,
      project: head ? { head: place(head), views: !views ? 'absent' : head.contains(views) ? 'title row' : 'own row' } : null,
      lead: buttons.map(button => button.getAttribute('aria-label') ?? button.textContent ?? '').sort(),
      covered: buttons
        .filter(button => {
          const box = button.getBoundingClientRect()
          return !button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
        })
        .map(button => button.getAttribute('aria-label') ?? ''),
    }
  }
  let frames: string[] | undefined
  const record = () => {
    const recorded: string[] = []
    frames = recorded
    const frame = () => {
      if (frames !== recorded) return
      recorded.push(JSON.stringify({ parts: parts(), rows: rows() }))
      requestAnimationFrame(frame)
    }
    frame()
  }
  const recorded = () => {
    const all = frames ?? []
    frames = undefined
    return all
  }
  Object.assign(window, { latchFrame: { scene, record, recorded, place, first } })
}

type Probe = {
  scene(): Scene
  record(): void
  recorded(): string[]
  place(element: Element | null | undefined): Place
  first(root: ParentNode, selector: string): Element | undefined
}
const far = (a: Place | undefined, b: Place | undefined) =>
  a === b ? false : !Array.isArray(a) || !Array.isArray(b) || a.some((value, index) => Math.abs(value - b[index]!) > 0.5)
const words = (value: Place | undefined) => (Array.isArray(value) ? value.join(',') : String(value))

/** Every way the two scenes differ, in words. Empty when a switch between them moves nothing. */
function differences(label: string, before: Scene, after: Scene): string[] {
  const found: string[] = []
  for (const key of Object.keys(before.parts))
    if (far(before.parts[key], after.parts[key])) found.push(`${label}: ${key} ${words(before.parts[key])} -> ${words(after.parts[key])}`)
  // A row only one of the two lists has pushes the ones below it, which both have.
  for (const key of Object.keys(before.rows))
    if (after.rows[key] && far(before.rows[key], after.rows[key]))
      found.push(`${label}: row ${key} ${words(before.rows[key])} -> ${words(after.rows[key])}`)
  if (far(before.page, after.page)) found.push(`${label}: page ${words(before.page)} -> ${words(after.page)}`)
  if (far(before.start, after.start)) found.push(`${label}: start of the page's row ${words(before.start)} -> ${words(after.start)}`)
  if (far(before.overview, after.overview)) found.push(`${label}: 项目总览 ${words(before.overview)} -> ${words(after.overview)}`)
  // A home with no project chosen has none: only a summary both stages show can move.
  if (Array.isArray(before.summary) && Array.isArray(after.summary) && far(before.summary, after.summary))
    found.push(`${label}: project summary ${words(before.summary)} -> ${words(after.summary)}`)
  if (far(before.stage, after.stage)) found.push(`${label}: stage ${words(before.stage)} -> ${words(after.stage)}`)
  for (const key of ['frame', 'sidebarEdge', 'project', 'lead', 'covered'] as const) {
    const [from, to] = [JSON.stringify(before[key]), JSON.stringify(after[key])]
    if (from !== to) found.push(`${label}: ${key} ${from} -> ${to}`)
  }
  const [from, to] = [before.corners ?? [], after.corners ?? []]
  // The screen's colour profile may shift every brightness by one or two; the ring and the page are 12 apart.
  if (from.some((corner, at) => corner.some((value, step) => Math.abs(value - (to[at]?.[step] ?? -99)) > 4)))
    found.push(`${label}: corners ${JSON.stringify(from)} -> ${JSON.stringify(to)}`)
  return found
}

/** The parts of `frames` that are elsewhere than in `from`, each distinct place named once. */
function strays(label: string, from: Scene, frames: string[]): string[] {
  const found = new Set<string>()
  for (const frame of frames) {
    const { parts, rows } = JSON.parse(frame) as Pick<Scene, 'parts' | 'rows'>
    for (const key of Object.keys(from.parts))
      if (far(from.parts[key], parts[key])) found.add(`${label}, on the way: ${key} ${words(from.parts[key])} -> ${words(parts[key])}`)
    for (const key of Object.keys(rows))
      if (from.rows[key] && far(from.rows[key], rows[key]))
        found.add(`${label}, on the way: row ${key} ${words(from.rows[key])} -> ${words(rows[key])}`)
  }
  return [...found]
}

/**
 * The brightness along the diagonal of the 16px square at each corner of `stage`, from the outside in: the ring, the
 * frame's line, the page. A page that is not cut to the frame's corners is bright from the first pixel.
 */
async function corners(page: Page, stage: Place): Promise<number[][]> {
  if (!Array.isArray(stage)) return []
  const [left, top, width, height] = stage
  const read: number[][] = []
  for (const [x, y, right, bottom] of [
    [left, top, false, false],
    [left + width - 16, top, true, false],
    [left + width - 16, top + height - 16, true, true],
    [left, top + height - 16, false, true],
  ] as const) {
    const picture = await page.screenshot({ clip: { x, y, width: 16, height: 16 }, animations: 'disabled', caret: 'hide' })
    read.push(
      await page.evaluate(
        async ({ base64, right, bottom }) => {
          const image = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), char => char.charCodeAt(0))]))
          const { width, height } = image
          const context = new OffscreenCanvas(width, height).getContext('2d')!
          context.drawImage(image, 0, 0)
          const { data } = context.getImageData(0, 0, width, height)
          return Array.from({ length: width }, (_, step) => {
            const at = ((bottom ? height - 1 - step : step) * width + (right ? width - 1 - step : step)) * 4
            return Math.round((data[at] + data[at + 1] + data[at + 2]) / 3)
          })
        },
        { base64: picture.toString('base64'), right, bottom },
      ),
    )
  }
  return read
}

/** Holds back the answer to the first snapshot asked of `port`, so a switch waits as it does on a slow line. */
function holdSnapshot(port: number) {
  const emit = Server.prototype.emit
  let release!: () => void
  const released = new Promise<void>(resolve => {
    release = resolve
  })
  Server.prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    const address = event === 'request' ? this.address() : null
    if (address && typeof address === 'object' && address.port === port && (args[0] as IncomingMessage).url === '/link/api/snapshot') {
      void released.then(() => Reflect.apply(emit, this, [event, ...args]))
      return true
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean
  } as typeof Server.prototype.emit
  return () => {
    Server.prototype.emit = emit
    release()
  }
}

describe.skipIf(process.platform !== 'darwin' || latchEnv(process.env, 'ELECTRON_E2E') !== '1')('one frame for every computer', () => {
  it('keeps the rail, the list, the title row and the stage’s frame where they are while the computer on stage changes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-frame-'))
    const tls = await makeTestTls(join(directory, 'tls'))
    const port = await freePort()
    const a = await startTestHost({ hostName: 'studio-alpha' })
    const b = await startTestHost({
      hostName: 'build-bravo',
      tls: {
        host: '127.0.0.1',
        port,
        certPath: tls.certPath,
        keyPath: tls.keyPath,
        publicOrigin: `https://${tls.hostname}:${port}`,
        allowLocalPeers: true,
      },
    })
    let application: ElectronApplication | undefined
    let release: (() => void) | undefined
    const found: string[] = []
    const measured: string[] = []
    const inputs: string[] = []
    try {
      await mkdir(SHOTS, { recursive: true })
      // One name on both, as the same project has; the ids tell them apart.
      const setup = async (host: TestHost, slug: string) => {
        const root = join(host.root, slug)
        await mkdir(root)
        const owner = await host.enroll({ listener: 'unix' })
        const { workspace } = (await (await owner.addFolders({ paths: [root] })).json()) as { workspace: WorkspaceInfo }
        await owner.json(`workspaces/${workspace.id}`, { method: 'PATCH', body: { name: PROJECT } })
        const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: { prompt: '整理这一周的记录', requestId: randomUUID(), mode: 'agent', workspaceId: workspace.id },
        })
        await vi.waitFor(async () => expect((await host.host.bridge.detail(sessionId)).summary.status).toBe('idle'), { timeout: 20_000 })
        return { owner, workspaceId: workspace.id, sessionId }
      }
      const local = await setup(a, 'alpha-frame')
      const remote = await setup(b, 'bravo-frame')
      expect(local.workspaceId).not.toBe(remote.workspaceId)
      // Only this Mac offers the quick chat: one control more in its title row than in the other computer's.
      await local.owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: '记录员', harnessId: 'standard', mode: 'chat', skills: [] },
      })

      const desktop = await openPairedDesktop({
        directory,
        ca: tls.ca,
        mac: a,
        other: b,
        scopes: ['view', 'run', 'approve:standard', 'approve:elevated'],
      })
      application = desktop.app
      const { app, page } = desktop
      await openSessions(page)
      const list = page.locator('#session-navigation')
      const shelf = page.locator(`[data-other-computer="${b.host.hostId}"]`)
      const macHome = page.locator('.app-shell:not([data-embedded-stage]) > .workbench-home')
      const otherHome = page.locator('.app-shell[data-embedded-stage] > .workbench-home')
      const switcher = page.locator('.workbench-connection .workbench-computer-button')
      await shelf.locator(`[data-other-task="${remote.sessionId}"]`).waitFor()
      // A home with a project chosen has a row of its own in the list.
      await page.locator(`[data-shelf="project:${local.workspaceId}"] .shelf-head`).hover()
      await list.getByRole('button', { name: `在 ${PROJECT} 中新建会话`, exact: true }).click()
      await macHome.filter({ visible: true }).waitFor()
      await page.evaluate(installProbe)
      await page.evaluate(() => document.fonts.ready)

      const rest = async (target: Page) => {
        await target.mouse.move(900, 300)
        await target.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
        await target.locator('.computer-feedback').waitFor({ state: 'detached' })
        await target.locator('.ui-tooltip:popover-open').waitFor({ state: 'hidden' })
        await settleShell(target)
        await motionEnded(target)
      }
      /** What stands still, once it does; with a picture, and the home's input for the record. */
      const read = async (label: string, lights: boolean, sidebar: 'open' | 'collapsed'): Promise<Scene> => {
        await rest(page)
        const scene = await page.evaluate(() => (window as unknown as { latchFrame: Probe }).latchFrame.scene())
        // A state that was never reached proves nothing about it.
        expect({ label, lights: scene.lights, sidebar: scene.sidebar }).toEqual({ label, lights, sidebar })
        expect({ label, remote: scene.remote }).toEqual({ label, remote: label.includes('other') })
        // Two computers, a project and a session on each.
        if (sidebar === 'open') expect(Object.keys(scene.rows).length, `${label}: rows`).toBeGreaterThanOrEqual(6)
        const input = await page.evaluate(() => {
          const { place, first } = (window as unknown as { latchFrame: Probe }).latchFrame
          return place(first(document, '.workbench-home form.composer'))
        })
        inputs.push(`${label}: ${words(input)}`)
        if (label.startsWith('home')) scene.corners = await corners(page, scene.stage)
        measured.push(`${label}: ${JSON.stringify(scene)}`)
        await page.screenshot({ path: join(SHOTS, `${label}.png`), animations: 'disabled', caret: 'hide' })
        return scene
      }
      /** Runs `go` with every painted frame recorded, and says what was seen anywhere but in `from`. */
      const watch = async (label: string, from: Scene, go: () => Promise<unknown>) => {
        await page.evaluate(() => (window as unknown as { latchFrame: Probe }).latchFrame.record())
        await go()
        await page.waitForTimeout(500)
        const frames = await page.evaluate(() => (window as unknown as { latchFrame: Probe }).latchFrame.recorded())
        expect(frames.length, `${label} was painted`).toBeGreaterThan(20)
        found.push(...strays(label, from, frames))
      }
      // Computer rows live in the project list. From the Agent list or a closed sidebar use the status bar.
      const go = async (to: 'mac' | 'other', sidebar: 'open' | 'collapsed' | 'agents') => {
        if (sidebar === 'open') await (to === 'other' ? shelf.locator('.device-select') : list.locator('.device-select').first()).click()
        else {
          await switcher.click()
          await page
            .getByRole('dialog', { name: '电脑', exact: true })
            .locator(`[data-computer-row="${to === 'other' ? b.host.hostId : a.host.hostId}"] button.computer-pop-other`)
            .click()
        }
        await (to === 'other' ? otherHome : macHome).filter({ visible: true }).waitFor()
      }
      const homes = async (lights: boolean, sidebar: 'open' | 'collapsed', { held = false, dark = false } = {}) => {
        const label = `home--${lights ? 'lights' : 'full-screen'}--${sidebar === 'open' ? 'open' : 'shut'}${dark ? '--dark' : ''}`
        const before = await read(`${label}--1-mac`, lights, sidebar)
        await watch(`${label}, to the other computer`, before, async () => {
          if (!held) return go('other', sidebar)
          release = holdSnapshot(port)
          await shelf.locator('.device-select').click()
          // It is told that the other computer is still being opened, and the list under the pointer stays put.
          await page.locator('.computer-feedback[role="status"]').filter({ visible: true }).waitFor()
          await page.screenshot({ path: join(SHOTS, `${label}--opening.png`), animations: 'disabled', caret: 'hide' })
          await page.waitForTimeout(300)
          release()
          await otherHome.filter({ visible: true }).waitFor()
        })
        const there = await read(`${label}--2-other`, lights, sidebar)
        found.push(...differences(label, before, there))
        await watch(`${label}, back`, there, () => go('mac', sidebar))
        const back = await read(`${label}--3-mac`, lights, sidebar)
        found.push(...differences(`${label}, back`, before, back))
        // This Mac's draft keeps its row while the other computer is on stage, whose own place is the current one then.
        const drafts = [before, there, back].map(scene => scene.draft).join(', ')
        const wanted = sidebar === 'open' ? 'current, ordinary, current' : ', , '
        if (drafts !== wanted) found.push(`${label}: draft row ${drafts} instead of ${wanted}`)
      }
      const places = async (
        kind: string,
        lights: boolean,
        openMac: () => Promise<unknown>,
        openOther: () => Promise<unknown>,
      ): Promise<Scene> => {
        const label = `${kind}--${lights ? 'lights' : 'full-screen'}--open`
        await openMac()
        const before = await read(`${label}--1-mac`, lights, 'open')
        await watch(`${label}, to the other computer`, before, openOther)
        const there = await read(`${label}--2-other`, lights, 'open')
        found.push(...differences(label, before, there))
        await watch(`${label}, back`, there, openMac)
        found.push(...differences(`${label}, back`, before, await read(`${label}--3-mac`, lights, 'open')))
        return there
      }
      const answer = (embedded: boolean) =>
        page
          .locator(embedded ? '.app-shell[data-embedded-stage]' : '.app-shell:not([data-embedded-stage])')
          .getByRole('textbox', { name: '继续对话', exact: true })
          .filter({ visible: true })
          .waitFor()
      const sessions = async (lights: boolean) => {
        const there = await places(
          'session',
          lights,
          async () => {
            await page.locator(`[data-task-id="${local.sessionId}"]`).first().click()
            await answer(false)
          },
          async () => {
            await shelf.locator(`[data-other-task="${remote.sessionId}"]`).click()
            await answer(true)
          },
        )
        // Absent from both rows would pass for the same place.
        expect(there.overview).not.toBe('absent')
      }
      const setSidebar = async (open: boolean) => {
        await page.getByRole('button', { name: open ? '展开侧栏' : '收起侧栏', exact: true }).click()
        await expect.poll(() => page.locator('.app-shell').first().getAttribute('data-sidebar')).toBe(open ? 'open' : 'collapsed')
      }
      const toHomes = async () => {
        await list.getByRole('button', { name: '新建会话', exact: true }).first().click()
        await macHome.filter({ visible: true }).waitFor()
      }

      await homes(true, 'open', { held: true })
      // The draft's row under the other computer leads back to it, as this Mac's other rows do.
      await go('other', 'open')
      await list.locator('.project-draft').click()
      await macHome.filter({ visible: true }).waitFor()
      await list.locator('.project-draft[aria-current="page"]').waitFor()
      expect(await page.locator('.app-shell[data-remote-stage]').count()).toBe(0)
      await setSidebar(false)
      await homes(true, 'collapsed')
      // The rail's 设置 opens the settings of the computer on stage, whose own row no longer offers them.
      await go('other', 'collapsed')
      await list.getByRole('button', { name: '设置', exact: true }).filter({ visible: true }).first().click()
      const settings = page.locator('.settings-overlay .settings-page')
      await settings.waitFor()
      await settings.getByRole('tab', { name: '项目', exact: true }).click()
      expect(await settings.locator('.settings-host-bar [aria-pressed="true"]').textContent()).toContain(
        (await switcher.innerText()).trim(),
      )
      await page.getByTestId('close-settings').click()
      await settings.waitFor({ state: 'detached' })
      await go('mac', 'collapsed')
      await setSidebar(true)
      await sessions(true)
      // Pressed in the other computer's session, 项目总览 opens the project of that computer.
      await shelf.locator(`[data-other-task="${remote.sessionId}"]`).click()
      await answer(true)
      await page.locator('.titlebar[data-embedded]').getByRole('button', { name: '项目总览', exact: true }).click()
      await page.locator('.app-shell[data-embedded-stage] > .project-workspace').filter({ visible: true }).waitFor()
      await shelf.locator(`[data-other-project="${remote.workspaceId}"] .project-open[aria-current="page"]`).waitFor()
      expect(await page.locator('.app-shell:not([data-embedded-stage]) > .project-workspace').filter({ visible: true }).count()).toBe(0)
      expect(await list.locator('.project-open[aria-current="page"]').count()).toBe(1)
      await places(
        'project',
        true,
        async () => {
          await page.locator(`[data-shelf="project:${local.workspaceId}"] .project-open`).first().click()
          await page.locator('.app-shell:not([data-embedded-stage]) > .project-workspace').filter({ visible: true }).waitFor()
        },
        async () => {
          await shelf.locator(`[data-other-project="${remote.workspaceId}"] .project-open`).first().click()
          await page.locator('.app-shell[data-embedded-stage] > .project-workspace').filter({ visible: true }).waitFor()
        },
      )
      // Leave both computers on their homes again.
      await shelf.locator('.device-select').click()
      await page.locator('.app-shell[data-embedded-stage] > .project-workspace').filter({ visible: true }).waitFor()
      await list.getByRole('button', { name: '新建会话', exact: true }).first().click()
      await otherHome.filter({ visible: true }).waitFor()
      await list.locator('.device-select').first().click()
      await toHomes()

      // Full screen hides the lights. The window's real one is another space on the person's screen, so the page is told
      // the way the app tells it. Resizing the window from here on would make the page ask again.
      await app.evaluate(({ BrowserWindow }, channel) => {
        BrowserWindow.getAllWindows()[0].webContents.send(channel, true)
      }, FULL_SCREEN_CHANNEL)
      await expect.poll(() => page.locator('.app-shell[data-lights]').count()).toBe(0)
      await homes(false, 'open')
      await setSidebar(false)
      await homes(false, 'collapsed')
      await setSidebar(true)
      await sessions(false)

      // A page loaded again asks for the window's state, so the lights are back from here on.
      const again = async (preferences: Record<string, unknown>) => {
        await page.evaluate(next => {
          const key = 'latch.preferences'
          localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? '{}'), ...next }))
        }, preferences)
        await page.reload()
        await shelf.locator(`[data-other-task="${remote.sessionId}"]`).waitFor()
        await list.getByRole('button', { name: '新建会话', exact: true }).first().click()
        await macHome.filter({ visible: true }).waitFor()
        await page.evaluate(installProbe)
      }
      await again({ theme: 'dark' })
      await homes(true, 'open', { dark: true })
      await setSidebar(false)
      await homes(true, 'collapsed', { dark: true })
      await setSidebar(true)

      // The classic layout draws no frame, and gives none to the other computer either.
      await again({ theme: 'light', classicNavigation: true })
      const classic = await read('classic--1-mac', true, 'open')
      expect(classic.frame).toBeNull()
      await watch('classic, to the other computer', classic, () => go('other', 'open'))
      found.push(...differences('classic', classic, await read('classic--2-other', true, 'open')))

      // On a tablet's width the page this Mac keeps under the other computer, here an Agent's, shapes nothing of the window.
      await again({ classicNavigation: false })
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
      await list
        .getByRole('button', { name: /记录员/u })
        .filter({ visible: true })
        .first()
        .click()
      await page.locator('.app-shell[data-entry="agents"]').waitFor()
      // Clicking Code would navigate away from the very Agent page this case needs to keep underneath.
      await go('other', 'agents')
      await page.locator('.app-shell[data-remote-stage][data-entry="agents"]').waitFor()
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(900, 900))
      await page.locator('.app-shell.viewport-tablet[data-remote-stage][data-entry="agents"]').waitFor()
      await rest(page)
      await page.screenshot({ path: join(SHOTS, 'tablet--other-over-agents.png'), animations: 'disabled', caret: 'hide' })
      const tablet = await page.evaluate(() => {
        const { place, scene } = (window as unknown as { latchFrame: Probe }).latchFrame
        return { stage: place(document.querySelector('.app-shell[data-embedded-stage]')), strip: scene().parts.strip, frame: scene().frame }
      })
      expect(tablet).toEqual({ stage: [60, 0, 840, 855], strip: [0, 855, 900, 45], frame: null })
      await page.locator('.workbench-tablet-rail').getByRole('button', { name: '打开会话列表', exact: true }).click()
      await shelf.locator('.device-select').filter({ visible: true }).waitFor()

      expect(found).toEqual([])
    } catch (error) {
      await application
        ?.windows()[0]
        ?.screenshot({ path: join(SHOTS, 'failure.png') })
        .catch(() => {})
      throw error
    } finally {
      release?.()
      await writeFile(join(SHOTS, 'measured.txt'), measured.join('\n') + '\n').catch(() => {})
      await writeFile(join(SHOTS, 'home-input.txt'), inputs.join('\n') + '\n').catch(() => {})
      try {
        await application?.close()
      } finally {
        await Promise.allSettled([a.close(), b.close()])
        await rm(directory, { recursive: true, force: true })
      }
    }
  }, 240_000)

  it('keeps the SSH tools inside the frame, whichever computer is on stage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-dock-'))
    const tls = await makeTestTls(join(directory, 'tls'))
    const port = await freePort()
    const a = await startTestHost({ hostName: 'studio-alpha' })
    const b = await startTestHost({
      hostName: 'build-bravo',
      tls: {
        host: '127.0.0.1',
        port,
        certPath: tls.certPath,
        keyPath: tls.keyPath,
        publicOrigin: `https://${tls.hostname}:${port}`,
        allowLocalPeers: true,
      },
    })
    let application: ElectronApplication | undefined
    try {
      await mkdir(SHOTS, { recursive: true })
      // The dock opens without a terminal in it, so nothing here signs in anywhere.
      const desktop = await openPairedDesktop({ directory, ca: tls.ca, mac: a, other: b, scopes: ['view', 'run'], overSsh: true })
      application = desktop.app
      const { page } = desktop
      await openSessions(page)
      const shelf = page.locator(`[data-other-computer="${b.host.hostId}"]`)
      await shelf.locator('.device-select').click()
      const otherHome = page.locator('.app-shell[data-embedded-stage] > .workbench-home').filter({ visible: true })
      await otherHome.waitFor()
      await page.evaluate(installProbe)
      await page.evaluate(() => document.fonts.ready)
      const dock = page.locator('.ssh-tools-dock')
      const rest = async () => {
        await page.mouse.move(900, 300)
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
        await page.locator('.ui-tooltip:popover-open').waitFor({ state: 'hidden' })
        await settleShell(page)
        await motionEnded(page)
      }
      /** What is drawn along the frame's right and bottom edges and at its lower corners: outside its line, on it and inside. */
      const outline = async () => {
        await rest()
        const { stage } = await page.evaluate(() => (window as unknown as { latchFrame: Probe }).latchFrame.scene())
        if (!Array.isArray(stage)) throw new Error('Expected a frame')
        const [left, top, width, height] = stage
        const strip = async (x: number, y: number, width: number, height: number) =>
          (await page.screenshot({ clip: { x, y, width, height }, animations: 'disabled', caret: 'hide' })).toString('base64')
        const [, , lowerRight, lowerLeft] = await corners(page, stage)
        return {
          stage,
          outside: [
            await strip(left + width, top + 48, 8, height - 48 - 12),
            await strip(left + 12, top + height, width - 24, 8),
            // The line crosses the diagonal 3.5px in.
            ...[lowerRight!, lowerLeft!].map(corner => corner.slice(0, (corner.length * 3) / 16).join()),
          ],
          line: [await strip(left + width - 1, top + height - 60, 1, 40), await strip(left + 40, top + height - 1, 200, 1)],
          inside: [await strip(left + width - 2, top + height - 60, 1, 40), await strip(left + 40, top + height - 2, 200, 1)],
        }
      }
      const placed = async (label: string, bare: Awaited<ReturnType<typeof outline>>) => {
        const framed = await outline()
        await page.screenshot({ path: join(SHOTS, `dock--${label}.png`), animations: 'disabled', caret: 'hide' })
        expect(framed.stage, label).toEqual(bare.stage)
        const [left, top, width, height] = bare.stage
        const box = (await dock.boundingBox())!
        expect({ label, left: box.x, right: box.x + box.width, bottom: box.y + box.height }).toEqual({
          label,
          left,
          right: left + width,
          bottom: top + height,
        })
        expect(box.y).toBeGreaterThan(top + 48)
        expect({ label, outside: framed.outside }).toEqual({ label, outside: bare.outside })
        // The line lies over the dock, which would otherwise be one colour up to its edge.
        for (const [at, line] of framed.line.entries()) expect(line, `${label}: line ${at}`).not.toBe(framed.inside[at])
      }
      const bare = await outline()
      await page.locator('.titlebar[data-embedded]').getByRole('button', { name: 'SSH 终端与端口', exact: true }).click()
      await dock.waitFor()
      await placed('other', bare)
      await page.locator('#session-navigation .device-select').first().click()
      await page.locator('.app-shell:not([data-embedded-stage]) > .workbench-home').filter({ visible: true }).waitFor()
      await placed('mac', bare)
    } catch (error) {
      await application
        ?.windows()[0]
        ?.screenshot({ path: join(SHOTS, 'dock-failure.png') })
        .catch(() => {})
      throw error
    } finally {
      try {
        await application?.close()
      } finally {
        await Promise.allSettled([a.close(), b.close()])
        await rm(directory, { recursive: true, force: true })
      }
    }
  }, 120_000)
})
