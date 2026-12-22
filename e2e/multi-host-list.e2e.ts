import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentList, WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { makeTestTls } from '@latch-code/testkit'
import { writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { layersInWindow, openEntry, openSection, openSession, openSessions } from './helpers/layout.ts'
import { freePort, trustBootstrap } from './helpers/paired-computers.ts'
import { promptValue } from './helpers/prompt.ts'

const SHOTS = process.env.LATCH_SHOTS_DIR ?? 'test-results/multi-host-list'
const COMPUTER_SCOPES = ['view', 'run', 'approve:standard', 'approve:elevated'] as const
const FAILURE_PROMPT = '演示后台会话失败'
const FAILURE_PROVIDER = 'workbench-failure-fixture'

const failureModel: HarnessPlugin = {
  id: FAILURE_PROVIDER,
  name: 'Background failure fixture',
  version: '1',
  description: 'A local model that can fail on demand.',
  activate(context) {
    context.registerProvider({
      id: FAILURE_PROVIDER,
      name: 'Background failure fixture',
      model: 'fixture',
      async *stream({ messages }) {
        if (messages.findLast(message => message.role === 'user')?.content === FAILURE_PROMPT) throw new Error('Expected fixture failure')
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}

/**
 * Every request either Host receives on any of its listeners, with its URL, headers and body, recorded by the server's
 * own `request` event in this process (the Hosts run here). Bodies are read as the parser pushes them, without changing
 * what the Host reads.
 */
function recordRequests() {
  const seen: Array<{ where: string; text: string }> = []
  const streams = new Map<IncomingMessage, { where: string; kind: 'detail' | 'directory' }>()
  let gate: { where: string; hit: () => void; release: Promise<void> } | undefined
  const emit = Server.prototype.emit
  Server.prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    if (event === 'request') {
      const req = args[0] as IncomingMessage
      const address = this.address()
      const where = typeof address === 'string' ? address : address ? String(address.port) : '?'
      if (gate && gate.where === where && (req.url === '/link/' || req.url === '/link/api/snapshot')) {
        const pending = gate
        gate = undefined
        pending.hit()
        void pending.release.then(() => Reflect.apply(emit, this, [event, ...args]))
        return true
      }
      if (req.url?.startsWith('/link/api/events?')) {
        const query = new URL(req.url, 'https://fixture.invalid').searchParams
        if (query.has('activity') || query.has('directory')) {
          streams.set(req, { where, kind: query.has('directory') ? 'directory' : 'detail' })
          const response = args[1] as ServerResponse
          response.once('close', () => streams.delete(req))
        }
      }
      const entry = { where, text: `${req.method} ${req.url}\n${JSON.stringify(req.headers)}\n` }
      seen.push(entry)
      const push = req.push.bind(req)
      req.push = (chunk: unknown, encoding?: BufferEncoding) => {
        if (chunk) entry.text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        return push(chunk, encoding)
      }
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean
  } as typeof Server.prototype.emit
  return {
    seen,
    streams: (port: number) =>
      [...streams.values()]
        .filter(item => item.where === String(port))
        .map(item => item.kind)
        .sort(),
    holdDocument(port: number) {
      let arrive!: () => void
      let release!: () => void
      const hit = new Promise<void>(resolve => {
        arrive = resolve
      })
      const wait = new Promise<void>(resolve => {
        release = resolve
      })
      gate = { where: String(port), hit: arrive, release: wait }
      return { hit, release }
    },
    stop: () => {
      Server.prototype.emit = emit
    },
  }
}

describe.skipIf(process.platform !== 'darwin' || latchEnv(process.env, 'ELECTRON_E2E') !== '1')('several computers, one list', () => {
  it('switches the main window, preserves each computer’s reading state, and still opens sessions separately', async () => {
    const recorder = recordRequests()
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-list-'))
    const tls = await makeTestTls(join(directory, 'tls'))
    const port = await freePort()
    const listener = {
      host: '127.0.0.1',
      port,
      certPath: tls.certPath,
      keyPath: tls.keyPath,
      publicOrigin: `https://${tls.hostname}:${port}`,
      allowLocalPeers: true,
    }
    const a = await startTestHost({ hostName: 'studio-alpha', plugins: [failureModel] })
    const b = await startTestHost({ tls: listener, hostName: 'build-bravo' })
    let application: ElectronApplication | undefined
    try {
      // Each computer: a project of its own name and a session with a title of its own.
      const project = async (host: TestHost, slug: string, name: string) => {
        const path = join(host.root, slug)
        await mkdir(path)
        const owner = await host.enroll({ listener: 'unix' })
        const { workspace } = (await (await owner.addFolders({ paths: [path] })).json()) as { workspace: WorkspaceInfo }
        return (await owner.json<{ workspace: WorkspaceInfo }>(`workspaces/${workspace.id}`, { method: 'PATCH', body: { name } })).workspace
      }
      const aProject = await project(a, 'alpha-fixture-project', '甲方项目')
      const bProject = await project(b, 'bravo-fixture-project', '乙方项目')
      const emptyProject = await project(b, 'bravo-empty', '空项目')
      expect(aProject.id).not.toBe(bProject.id)
      const start = async (host: TestHost, prompt: string, workspaceId: string) => {
        const { sessionId } = await host.host.bridge.createTask({ prompt, requestId: randomUUID(), mode: 'agent', workspaceId })
        await vi.waitFor(async () => expect((await host.host.bridge.detail(sessionId)).summary.status).not.toBe('running'), {
          timeout: 20_000,
        })
        return { sessionId, title: (await host.host.bridge.detail(sessionId)).summary.title }
      }
      const aSession = await start(a, '整理甲方的报表', aProject.id)
      const bSession = await start(b, '检查乙方的部署', bProject.id)
      await a.host.bridge.prompt(aSession.sessionId, '读回同一会话里的流式演示', randomUUID())
      await vi.waitFor(async () => expect((await a.host.bridge.detail(aSession.sessionId)).summary.status).toBe('idle'), {
        timeout: 20_000,
      })

      await writeHostState(a.dataDir, {
        version: 2,
        pid: process.pid,
        hostId: a.host.hostId,
        instanceId: a.host.instanceId,
        socketPath: a.host.socketPath,
        loopbackOrigin: a.host.loopbackOrigin,
        tlsOrigin: null,
        startedAt: new Date().toISOString(),
        dataDir: a.dataDir,
      })
      const environment = Object.fromEntries(
        Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
      )
      application = await _electron.launch({
        args: [
          await trustBootstrap(directory, tls.ca),
          '--latch-host-state=' + join(a.dataDir, 'host.json'),
          '--latch-user-data=' + join(directory, 'electron'),
          '--latch-onboarding=done',
          '--use-mock-keychain',
        ],
        cwd: process.cwd(),
        env: environment,
        timeout: 30_000,
      })
      const app = application
      const page = await app.firstWindow()
      page.setDefaultTimeout(20_000)
      const sizeA = (width: number) =>
        app.evaluate(({ BrowserWindow }, size) => {
          const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('latch://app/'))!
          window.setMinimumSize(Math.min(768, size), 560)
          window.setContentSize(size, 900)
        }, width)
      await sizeA(1440)
      const windowId = await app.evaluate(({ app, BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0]!
        app.focus({ steal: true })
        window.focus()
        return window.id
      })
      await page.getByRole('button', { name: '继续', exact: true }).click()
      await page.locator('.app-shell[data-connection="connected"]').waitFor()
      await mkdir(SHOTS, { recursive: true })

      // Add B the way a person does: its link on the clipboard, 添加电脑 in 设置 › 电脑.
      const invitation = await b.invite([...COMPUTER_SCOPES])
      await app.evaluate((_, value) => {
        ;(Reflect.get(globalThis, 'multiHostFixture') as { clipboardText: string }).clipboardText = value
      }, invitation.url)
      const settings = page.locator('.settings-page')
      await openEntry(page, '设置')
      await openSection(settings, '电脑')
      await settings.getByRole('heading', { name: '电脑', exact: true }).first().waitFor()
      await settings.locator(`[data-computer="${a.host.hostId}"]`).waitFor()
      await settings.getByRole('button', { name: '添加电脑', exact: true }).click()
      await settings.getByRole('button', { name: '粘贴链接', exact: true }).click()
      await settings.locator(`[data-computer="${b.host.hostId}"]`).getByText('在线', { exact: true }).waitFor({ timeout: 30_000 })
      const lookAtB = () =>
        app.evaluate(async (_electron, hostId) => {
          await (Reflect.get(globalThis, 'multiHostFixture') as { registry: { probe(id: string): Promise<void> } }).registry.probe(hostId)
        }, b.host.hostId)
      await lookAtB()
      async function focusLocalWorkbench() {
        await vi.waitFor(
          async () => {
            const focused = await app.evaluate(({ app, BrowserWindow }, id) => {
              const window = BrowserWindow.fromId(id)!
              if (!window.isFocused()) {
                app.focus({ steal: true })
                if (window.isMinimized()) window.restore()
                window.show()
                window.focus()
              }
              return BrowserWindow.getFocusedWindow()?.id
            }, windowId)
            expect(focused).toBe(windowId)
          },
          { timeout: 10_000 },
        )
      }

      // This Mac's Code list: its own project, then B under its name, B's session under B's project.
      await openSessions(page)
      const bShelf = page.locator(`[data-other-computer="${b.host.hostId}"]`)
      await bShelf.waitFor()
      const bName = await bShelf.locator('.other-computer-name').innerText()
      await bShelf.locator('.other-computer-project-name').getByText('乙方项目', { exact: true }).waitFor()
      const bRow = bShelf.locator(`[data-other-task="${bSession.sessionId}"]`)
      const empty = bShelf.locator(`[data-other-project="${emptyProject.id}"]`)
      await empty.getByRole('button', { name: '空项目', exact: true }).waitFor()
      expect(await empty.locator('[data-other-task]').count()).toBe(0)
      await bRow.getByText(bSession.title, { exact: true }).waitFor()
      await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().waitFor()
      // A's own session is never listed under B, and B's never among A's own rows.
      expect(await bShelf.locator(`[data-other-task="${aSession.sessionId}"]`).count()).toBe(0)
      expect(await page.locator(`[data-task-id="${bSession.sessionId}"]`).count()).toBe(0)
      const theme = async (look: 'light' | 'dark') => {
        await page.evaluate(value => {
          const key = 'latch.preferences'
          const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
          localStorage.setItem(key, JSON.stringify({ ...saved, theme: value }))
        }, look)
        await page.reload()
        await page.locator('.app-shell[data-connection="connected"]').waitFor()
      }
      // At 1440 and at the narrowest window the desktop app allows (768, its sidebar a drawer there).
      for (const width of [1440, 768] as const)
        for (const look of ['light', 'dark'] as const) {
          await sizeA(width)
          await theme(look)
          const drawer = page.getByRole('button', { name: '打开会话列表', exact: true })
          if (await drawer.isVisible()) await drawer.click()
          await bShelf.waitFor()
          await page.evaluate(() => document.fonts.ready)
          await page.screenshot({ path: join(SHOTS, `unified-list--${look}--${width}.png`), animations: 'disabled' })
        }
      await sizeA(1440)
      await theme('light')

      // The bottom-left switcher changes the active computer inside the original BrowserWindow's right stage.
      const windowState = () =>
        app.evaluate(({ BrowserWindow, WebContentsView }, id) => {
          const window = BrowserWindow.fromId(id)
          const root = window?.webContents
          const active = window?.contentView.children.find(
            child => child instanceof WebContentsView && child.webContents !== root && child.getVisible(),
          )
          const contents = active instanceof WebContentsView ? active.webContents : root
          return {
            windowIds: BrowserWindow.getAllWindows().map(item => item.id),
            site: contents ? new URL(contents.getURL()).host : null,
            localPartition: !!contents && contents.session === root?.session,
            embeddedBounds: active instanceof WebContentsView ? active.getBounds() : null,
          }
        }, windowId)
      const computerDialog = (target: Page) => target.getByRole('dialog', { name: '电脑', exact: true })
      const switcher = (target: Page) => target.locator('.workbench-connection .workbench-computer-button')
      const chooseComputer = async (target: Page, hostId: string) => {
        await switcher(target).click()
        await computerDialog(target).locator(`[data-computer-row="${hostId}"] button.computer-pop-other`).click()
      }
      const snapshot = (target: Page) =>
        target.evaluate(async () => {
          const { host, device } = (await (await fetch('/link/api/snapshot')).json()) as AppSnapshot
          return { hostId: host.hostId, listener: device.listener, dataScope: device.dataScope, scopes: [...device.scopes].sort() }
        })
      const conversationInput = (target: Page) => target.getByRole('textbox', { name: '继续对话', exact: true })
      await openSession(page, aSession.sessionId)
      // Verify Cloud Handoff dialog mounts outside .titlebar (clickable, not pointer-events: none) and restores focus on close.
      const handoffTrigger = page.locator('[data-cloud-handoff]')
      await handoffTrigger.click()
      const handoffDialog = page.locator('.cloud-handoff-dialog')
      await handoffDialog.waitFor()
      const submitBtn = handoffDialog.getByRole('button', { name: '交给云电脑', exact: true })
      await submitBtn.waitFor()
      expect(await submitBtn.evaluate(el => getComputedStyle(el).pointerEvents)).not.toBe('none')
      await handoffDialog.getByRole('button', { name: '取消', exact: true }).click()
      await handoffDialog.waitFor({ state: 'hidden' })
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-cloud-handoff') ?? false)).toBe(true)
      const localReadingDraft = '甲方会话的未发送草稿'
      await conversationInput(page).fill(localReadingDraft)
      const transcript = page.locator('.transcript').filter({ visible: true })
      const readingTop = () => transcript.evaluate(element => element.scrollTop)
      await expect.poll(readingTop).toBeGreaterThan(160)
      const latestTop = await readingTop()
      await transcript.hover()
      await page.mouse.wheel(0, -360)
      await expect.poll(readingTop).toBeLessThan(latestTop - 100)
      const savedTop = await readingTop()
      const localSnapshot = await snapshot(page)
      expect(localSnapshot).toMatchObject({ hostId: a.host.hostId, listener: 'unix', dataScope: 'all' })
      await switcher(page).getByText('studio-alpha', { exact: true }).waitFor()
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true })

      const remoteSite = `h-${b.host.hostId}`
      // Cancel while the document is still in transit. Clicking A again must supersede the
      // pending switch even though A is still the active computer in main.
      const gate = recorder.holdDocument(port)
      const firstLoad = app.context().waitForEvent('page')
      try {
        await bRow.click()
        await page.locator('.computer-feedback[role="status"]').first().waitFor()
        await gate.hit
        await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().click()
        await page.locator('.computer-feedback').first().waitFor({ state: 'hidden' })
      } finally {
        gate.release()
      }
      const late = await firstLoad
      await late.locator('.app-shell[data-connection="connected"]').waitFor({ state: 'attached' })
      expect(await windowState()).toMatchObject({ site: 'app', localPartition: true })
      expect(await promptValue(conversationInput(page))).toBe(localReadingDraft)
      // Drop only the never-attached fixture so the next click also exercises a genuinely cold load.
      const gone = late.waitForEvent('close')
      await app.evaluate(({ webContents }, site) => {
        webContents
          .getAllWebContents()
          .find(contents => contents.getURL().startsWith(`latch://${site}/`))
          ?.close()
      }, remoteSite)
      await gone
      const switched = app.context().waitForEvent('page')
      // A cold click must open the requested conversation, without a preliminary switch to the computer.
      await bRow.click()
      const inWindowB = await switched
      inWindowB.setDefaultTimeout(20_000)
      await inWindowB.locator('.app-shell[data-connection="connected"][data-embedded-stage]').waitFor()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: remoteSite, localPartition: false })
      expect((await windowState()).embeddedBounds!.x).toBeGreaterThan(180)
      // This Mac's sidebar and status bar stay mounted while the right stage runs B's isolated view.
      await switcher(page).getByText(bName, { exact: true }).waitFor()
      await page.locator(`[data-other-computer="${b.host.hostId}"][data-active]`).waitFor()
      await inWindowB.locator('.titlebar .workbench-computer-button').getByText(bName, { exact: true }).waitFor()
      expect(await snapshot(inWindowB)).toEqual({
        hostId: b.host.hostId,
        listener: 'lan-tls',
        dataScope: 'all',
        scopes: [...COMPUTER_SCOPES].sort(),
      })
      expect(await inWindowB.locator(`[data-task-id="${aSession.sessionId}"], [data-other-computer]`).count()).toBe(0)
      // Compatible remote Host receives zero UI static asset fetches because Mac serves local dist/web directly.
      expect(
        recorder.seen.filter(entry => entry.where === String(port) && /^GET \/link\/(?:assets\/|recovery\.js)/u.test(entry.text)),
      ).toEqual([])
      await conversationInput(inWindowB).waitFor()
      await expect.poll(() => bRow.getAttribute('aria-current')).toBe('page')
      // Opening the same session again while embedded must still work.
      await bRow.click()
      await bRow
        .locator('[aria-current="page"]')
        .or(bShelf.locator(`[data-other-task="${bSession.sessionId}"][aria-current="page"]`))
        .waitFor()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: remoteSite, localPartition: false })
      const remoteInputInWindow = conversationInput(inWindowB)
      await remoteInputInWindow.waitFor()
      expect(await promptValue(remoteInputInWindow)).toBe('')
      const remoteReadingDraft = 'Draft stays on Build Bravo'
      await remoteInputInWindow.pressSequentially(remoteReadingDraft)
      await expect.poll(() => recorder.streams(port)).toEqual(['detail', 'directory'])

      await page.locator('.local-computer-select').click()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true })
      await computerDialog(page).waitFor({ state: 'hidden' })
      await page.locator(`[data-task-id="${aSession.sessionId}"][aria-current="page"]`).waitFor()
      expect(await promptValue(conversationInput(page))).toBe(localReadingDraft)
      await expect.poll(async () => Math.abs((await readingTop()) - savedTop)).toBeLessThanOrEqual(1)
      expect(await snapshot(page)).toEqual(localSnapshot)
      await expect.poll(() => recorder.streams(port), { timeout: 24000, interval: 250 }).toEqual(['directory'])

      await chooseComputer(page, b.host.hostId)
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: remoteSite, localPartition: false })
      await computerDialog(inWindowB).waitFor({ state: 'hidden' })
      await expect.poll(() => recorder.streams(port), { timeout: 8000 }).toEqual(['detail', 'directory'])
      await remoteInputInWindow.waitFor()
      expect(await promptValue(remoteInputInWindow)).toBe(remoteReadingDraft)
      await empty.hover()
      await empty.getByRole('button', { name: /空项目.*新建会话/u }).click()
      await inWindowB.locator('.workbench-home').getByText('空项目', { exact: true }).first().waitFor()
      await bRow.click()
      await remoteInputInWindow.waitFor()
      expect(await promptValue(remoteInputInWindow)).toBe(remoteReadingDraft)

      // A failed run can settle while its conversation is covered. Only returning to it marks that settlement opened.
      await a.host.bridge.prompt(aSession.sessionId, FAILURE_PROMPT, randomUUID(), {
        model: { providerId: FAILURE_PROVIDER, model: 'fixture' },
      })
      await page.locator(`[data-task-id="${aSession.sessionId}"]`).getByText('失败', { exact: true }).waitFor({ state: 'attached' })
      const attentionGroup = async () => (await a.host.bridge.detail(aSession.sessionId)).summary.board?.group
      const attended = () => recorder.seen.some(entry => entry.text.startsWith(`POST /link/api/tasks/${aSession.sessionId}/attend\n`))
      expect(await attentionGroup()).toBe('attention')
      expect(attended()).toBe(false)
      await page.locator('.local-computer-select').click()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true })
      await expect.poll(attended).toBe(true)
      await expect.poll(attentionGroup).not.toBe('attention')
      // Remote matches come from the authorized title directory. No cross-host search request.
      await focusLocalWorkbench()
      const searchCount = () => recorder.seen.filter(entry => entry.text.startsWith('POST /link/api/search')).length
      const beforeSearch = searchCount()
      await page.keyboard.press('Meta+k')
      await page.getByRole('option', { name: '搜索其他电脑', exact: true }).click()
      const palette = page.getByRole('dialog', { name: '搜索其他电脑', exact: true })
      await palette.getByRole('searchbox').fill(bSession.title)
      await palette.getByRole('option').filter({ hasText: bSession.title }).first().waitFor()
      await page.screenshot({ path: join(SHOTS, 'directory-search--light--1440.png'), scale: 'css', animations: 'disabled' })
      await palette.getByRole('option').filter({ hasText: bSession.title }).first().click()
      await expect.poll(windowState).toMatchObject({ site: remoteSite })
      expect(await promptValue(remoteInputInWindow)).toBe(remoteReadingDraft)
      expect(searchCount()).toBe(beforeSearch)
      await page.locator('.local-computer-select').click()
      await expect.poll(windowState).toMatchObject({ site: 'app' })

      // Explicit separate-window pop-out (⌘+click) still opens B in its own BrowserWindow, without leaking A's list.
      const opened = app.waitForEvent('window')
      await bShelf.locator(`[data-other-task="${bSession.sessionId}"]`).click({ modifiers: ['Meta'] })
      const bPage: Page = await opened
      bPage.setDefaultTimeout(20_000)
      await bPage.locator('.app-shell[data-connection="connected"]').waitFor({ timeout: 30_000 })
      expect(new URL(bPage.url()).host).toBe(`h-${b.host.hostId}`)
      await expect.poll(async () => (await windowState()).windowIds.length).toBe(2)
      await bPage.locator(`[data-task-id="${bSession.sessionId}"][aria-current="page"]`).waitFor()
      expect(await bPage.locator('[data-other-computer]').count()).toBe(0)
      await bPage.close()
      await expect.poll(async () => (await windowState()).windowIds.length).toBe(1)

      // The start screen: 电脑 beside 项目; switching computers happens in-window and carries plain-text drafts to B's start screen.
      await focusLocalWorkbench()
      await page.getByRole('button', { name: '新建会话', exact: true }).first().click()
      const aInput = page.locator('.workbench-home').getByRole('textbox', { name: '新会话消息', exact: true })
      await aInput.fill('跨电脑带走的草稿')
      const picker = page.locator('[data-start-computer]').getByRole('button').first()
      await picker.waitFor()
      for (const [width, look] of [
        [1440, 'light'],
        [1440, 'dark'],
        [768, 'light'],
        [768, 'dark'],
      ] as const) {
        await sizeA(width)
        if (look === 'dark' || width === 768) await theme(look)
        await page.locator('[data-start-computer]').getByRole('button').first().click()
        await page
          .getByRole('menuitemradio', { name: new RegExp(bName, 'u') })
          .or(page.getByRole('option', { name: new RegExp(bName, 'u') }))
          .first()
          .waitFor()
        await page.screenshot({ path: join(SHOTS, `start-computer--${look}--${width}.png`), animations: 'disabled' })
        await page.keyboard.press('Escape')
      }
      await sizeA(1440)
      await theme('light')
      await page.locator('[data-start-computer]').getByRole('button').first().click()
      await page
        .getByRole('menuitemradio', { name: new RegExp(bName, 'u') })
        .or(page.getByRole('option', { name: new RegExp(bName, 'u') }))
        .first()
        .click()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: remoteSite, localPartition: false })
      const bInput = inWindowB.locator('.workbench-home').getByRole('textbox', { name: '新会话消息', exact: true })
      await bInput.waitFor()
      await expect.poll(async () => promptValue(bInput)).toBe('跨电脑带走的草稿')
      await expect
        .poll(async () => promptValue(page.locator('.workbench-home').getByRole('textbox', { name: '新会话消息', exact: true })))
        .toBe('')
      await inWindowB.locator('.home-headline').getByText('乙方项目').or(inWindowB.locator('.home-headline')).first().waitFor()
      await inWindowB.screenshot({ path: join(SHOTS, 'start-on-b--light--1440.png'), animations: 'disabled' })
      const before = { a: (await a.host.bridge.listTasks()).length, b: (await b.host.bridge.listTasks()).length }
      await bInput.fill('在乙方电脑上开始')
      await inWindowB.getByRole('button', { name: '发送', exact: true }).click()
      await vi.waitFor(async () => expect((await b.host.bridge.listTasks()).length).toBe(before.b + 1), { timeout: 20_000 })
      expect((await a.host.bridge.listTasks()).length).toBe(before.a)
      // No explicit registry probe. The authenticated stream drives the sidebar, including the new selection.
      const created = (await b.host.bridge.listTasks()).find(task => task.id !== bSession.sessionId)!
      await bShelf.locator(`[data-other-task="${created.id}"][aria-current="page"]`).waitFor({ timeout: 3_000 })

      // Isolation: neither Host received anything carrying the other's identity, names, sessions or projects.
      const aDevice = (await page.evaluate(async () => (await (await fetch('/link/api/snapshot')).json()) as { device: { id: string } }))
        .device.id
      const bDevice = (
        await inWindowB.evaluate(async () => (await (await fetch('/link/api/snapshot')).json()) as { device: { id: string } })
      ).device.id
      await lookAtB()
      const listenersOf = (host: TestHost) =>
        new Set([host.host.socketPath, String(host.host.loopbackPort), ...(host === b ? [String(port)] : [])])
      const aListeners = listenersOf(a),
        bListeners = listenersOf(b)
      const toA = recorder.seen.filter(entry => aListeners.has(entry.where)).map(entry => entry.text)
      const toB = recorder.seen.filter(entry => bListeners.has(entry.where)).map(entry => entry.text)
      // The recorder saw what it must: the desktop's own HTTPS traffic to B, a body over it, and a body over A's socket.
      expect(recorder.seen.some(entry => entry.where === String(port) && entry.text.includes('/link/api/snapshot'))).toBe(true)
      expect(toB.some(text => text.includes('在乙方电脑上开始'))).toBe(true)
      expect(toA.some(text => text.includes('甲方项目'))).toBe(true)
      expect([...toA, ...toB].some(text => text.includes(localReadingDraft) || text.includes(remoteReadingDraft))).toBe(false)
      const aMarks = [
        a.host.hostId,
        a.host.hostId8,
        'studio-alpha',
        aSession.sessionId,
        aSession.title,
        aProject.id,
        '甲方项目',
        aDevice,
        '跨电脑带走的草稿',
      ]
      const bMarks = [
        b.host.hostId,
        b.host.hostId8,
        'build-bravo',
        bName,
        bSession.sessionId,
        bSession.title,
        bProject.id,
        '乙方项目',
        bDevice,
      ]
      // By index, so a failure names which mark leaked without printing any request.
      expect(aMarks.map((mark, index) => (toB.some(text => text.includes(mark)) ? index : -1)).filter(index => index >= 0)).toEqual([])
      expect(bMarks.map((mark, index) => (toA.some(text => text.includes(mark)) ? index : -1)).filter(index => index >= 0)).toEqual([])

      // Chief on A delegates new manual work to one specific assistant on B. Only the native picker is a fixture.
      const aOwner = await a.enroll({ listener: 'unix' })
      const bOwner = await b.enroll({ listener: 'unix' })
      await bOwner.confirmedJson(`devices/${bDevice}`, { method: 'PATCH', body: { dataScope: 'all' } })
      const makeAgent = (name: string) => ({
        requestId: randomUUID(),
        name,
        description: '',
        instructions: '',
        harnessId: 'standard',
        mode: 'chat',
        skills: [],
      })
      const chief = await aOwner.json<CustomAgent>('custom-agents', { method: 'POST', body: makeAgent('本地负责人') })
      const worker = await bOwner.json<CustomAgent>('custom-agents', { method: 'POST', body: makeAgent('云端执行助手') })
      const room = await bOwner.json<{ room: { room: { id: string } } }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '云端讨论', memberIds: [worker.id], autoRelay: false, relayLimit: 1 },
      })
      await app.evaluate(({ Menu }, name) => {
        const original = Menu.prototype.popup
        let attempt = 0
        Menu.prototype.popup = function (options) {
          const row = this.items.find(item => item.label.startsWith(name))
          if (!row) return original.call(this, options)
          options?.callback?.()
          attempt++
          Reflect.set(globalThis, 'workPickerCount', attempt)
          if (attempt === 3) Menu.prototype.popup = original
          if (attempt !== 2) Reflect.apply(row.click, row, [])
        }
      }, worker.name)
      const nativePicks = () => app.evaluate(() => Reflect.get(globalThis, 'workPickerCount') as number | undefined)
      await focusLocalWorkbench()
      const inAgents = page.getByRole('radio', { name: '我的 Agent', exact: true }).filter({ visible: true }).first()
      await inAgents.click()
      const chatsSection = page.locator('.unified-chats-section')
      const remoteAgent = chatsSection.locator(`[data-remote-host="${b.host.hostId}"][data-remote-agent="${worker.id}"]`)
      await remoteAgent.waitFor({ timeout: 5_000 })
      // Online remote computer merges directly into the unified 聊天 list without a separate 电脑 divider group.
      expect(await page.locator(`[data-agent-computer="${b.host.hostId}"]`).count()).toBe(0)
      await remoteAgent.click()
      await inWindowB.getByRole('textbox', { name: '给云端执行助手发消息', exact: true }).waitFor()
      await expect.poll(() => remoteAgent.getAttribute('aria-current')).toBe('page')
      const roomId = room.room.room.id
      const remoteRoom = chatsSection.locator(`[data-remote-host="${b.host.hostId}"][data-remote-room="${roomId}"]`)
      await remoteRoom.click()
      await inWindowB.getByRole('heading', { name: '云端讨论' }).first().waitFor()
      await expect.poll(() => remoteRoom.getAttribute('aria-current')).toBe('page')
      await remoteRoom.hover()
      await chatsSection.getByRole('button', { name: '云端讨论 的操作', exact: true }).click()
      await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
      const pinned = page.locator('.unified-pins-section[aria-label="置顶"]')
      const pinnedRoom = pinned.getByText('云端讨论', { exact: true })
      await pinnedRoom.waitFor()
      // Pinned remote room moves from the unified 聊天 list into the unified top pinned grid.
      await expect.poll(() => chatsSection.locator(`[data-remote-room="${roomId}"]`).count()).toBe(0)
      await remoteAgent.click()
      await inWindowB.getByRole('textbox', { name: '给云端执行助手发消息', exact: true }).waitFor()
      await page
        .locator('#session-navigation')
        .screenshot({ path: join(SHOTS, 'remote-agents--light--1440.png'), animations: 'disabled', scale: 'css' })
      await pinnedRoom.click({ button: 'right' })
      await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
      await remoteRoom.waitFor()
      await chatsSection.getByRole('button', { name: '新建聊天或 Agent', exact: true }).click()
      await page.getByRole('menuitem', { name: /在 .* 上新建 Agent/u }).click()
      await inWindowB.locator('.agents-page[data-view="new"]').waitFor()
      await remoteAgent.click()
      await inWindowB.getByRole('textbox', { name: '给云端执行助手发消息', exact: true }).waitFor()
      await page.locator(`[data-agent-id="${chief.id}"]`).filter({ visible: true }).first().click()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true })
      const computersMenu = page.getByRole('menu', { name: '工作电脑', exact: true })
      const cloudComputer = computersMenu.getByRole('menuitemradio', { name: bName, exact: true })
      const chooseCloudComputer = async () => {
        // Wait for the popover to settle before the native gesture. Focus can move during layout or a window transition.
        await cloudComputer.click({ trial: true })
        await focusLocalWorkbench()
        await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
        await cloudComputer.click()
      }
      await page.getByRole('button', { name: '新建 Agent', exact: true }).filter({ visible: true }).first().click()
      const creating = page.locator('.agents-page[data-view="new"]')
      const createComputer = creating.getByRole('button', { name: '工作电脑：这台 Mac', exact: true })
      const createNotice = '新委托会使用工作电脑上所选 Agent 的配置。'

      await sizeA(390)
      await page.locator('.app-shell[data-viewport="phone"]').waitFor()
      await createComputer.click()
      const computersSheet = page.getByRole('dialog', { name: '工作电脑', exact: true })
      await computersSheet.getByRole('radio', { name: bName, exact: true }).waitFor()
      await computersSheet.getByText(createNotice, { exact: true }).waitFor()
      await page.screenshot({ path: join(SHOTS, 'assistant-work-computer-picker--phone.png'), animations: 'disabled' })
      await computersSheet.getByRole('button', { name: '关闭', exact: true }).click()
      await computersSheet.waitFor({ state: 'hidden' })

      await sizeA(768)
      await page.locator('.app-shell[data-viewport="tablet"]').waitFor()
      await createComputer.click()
      await cloudComputer.waitFor()
      await layersInWindow(page)
      await page.screenshot({ path: join(SHOTS, 'assistant-work-computer-picker--tablet.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await computersMenu.waitFor({ state: 'hidden' })

      await sizeA(1440)
      await page.locator('.app-shell[data-viewport="desktop"]').waitFor()
      await focusLocalWorkbench()
      await createComputer.click()
      await computersMenu.getByText(createNotice, { exact: true }).waitFor()
      expect(await computersMenu.getByText(/定时/u).count()).toBe(0)
      await chooseCloudComputer()
      await expect.poll(nativePicks).toBe(1)
      const form = creating.getByRole('form', { name: '新建 Agent' })
      await form.getByRole('heading', { name: '添加工作电脑上的 Agent' }).waitFor()
      expect(await form.locator('.helper-cards,.helper-chosen').count()).toBe(0)
      await form.getByLabel('名字', { exact: true }).fill('云端助手本地入口')
      await page.screenshot({ path: join(SHOTS, 'assistant-work-computer-create.png'), animations: 'disabled' })
      await form.getByRole('button', { name: '创建', exact: true }).click()
      await expect
        .poll(
          async () =>
            (await aOwner.json<CustomAgentList>('custom-agents')).agents.find(item => item.name === '云端助手本地入口')?.workComputer,
        )
        .toEqual({ hostId: b.host.hostId, agentId: worker.id })
      expect((await bOwner.json<CustomAgentList>('custom-agents')).agents.map(item => item.name)).not.toContain('云端助手本地入口')
      expect(recorder.seen.some(entry => bListeners.has(entry.where) && entry.text.includes('云端助手本地入口'))).toBe(false)
      await page
        .getByRole('navigation', { name: '我的 Agent', exact: true })
        .filter({ visible: true })
        .getByRole('button', { name: /^本地负责人/u })
        .click()
      await page.getByRole('button', { name: '本地负责人 的资料', exact: true }).click()
      const profile = page.getByRole('region', { name: '本地负责人 的资料', exact: true })
      const field = profile.locator('[data-work-computer]')
      await profile.getByRole('tab', { name: '记忆', exact: true, selected: true }).waitFor()
      await field.waitFor({ state: 'hidden' })
      await profile.getByRole('button', { name: '设置', exact: true }).click()
      await profile.getByRole('button', { name: '电脑、通知与导出', exact: true }).click()
      const pick = field.getByRole('button').first()
      await pick.press('ArrowDown')
      const thisMac = computersMenu.getByRole('menuitemradio', { name: '这台 Mac', exact: true, checked: true })
      await expect.poll(() => thisMac.evaluate(row => row === document.activeElement)).toBe(true)
      await computersMenu.getByText(/已启用的定时任务会暂停/u).waitFor()
      await computersMenu.getByRole('menuitem', { name: '添加云电脑…', exact: true }).waitFor()
      await page.screenshot({ path: join(SHOTS, 'assistant-work-computer-picker.png'), animations: 'disabled' })
      const [triggerBox, layerBox] = await Promise.all([pick.boundingBox(), field.locator('[popover]:popover-open').boundingBox()])
      expect(layerBox!.width).toBeLessThanOrEqual(320)
      const gap = Math.max(layerBox!.y - (triggerBox!.y + triggerBox!.height), triggerBox!.y - (layerBox!.y + layerBox!.height))
      expect(gap).toBeGreaterThanOrEqual(4)
      expect(gap).toBeLessThanOrEqual(8)
      expect(layerBox!.x).toBeLessThan(triggerBox!.x + triggerBox!.width)
      expect(layerBox!.x + layerBox!.width).toBeGreaterThan(triggerBox!.x)
      await layersInWindow(page)
      await page.keyboard.press('ArrowDown')
      await expect.poll(() => cloudComputer.evaluate(row => row === document.activeElement)).toBe(true)
      await page.keyboard.press('Escape')
      await computersMenu.waitFor({ state: 'hidden' })
      await expect.poll(() => pick.evaluate(button => button === document.activeElement)).toBe(true)

      await focusLocalWorkbench()
      await pick.click()
      await chooseCloudComputer()
      // Wait for the native cancellation itself. The menu can close before React renders aria-busy.
      await expect.poll(nativePicks).toBe(2)
      await expect.poll(() => pick.getAttribute('aria-busy')).not.toBe('true')
      expect((await aOwner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === chief.id)?.workComputer).toBeUndefined()
      await focusLocalWorkbench()
      await pick.click()
      await chooseCloudComputer()
      await expect.poll(nativePicks).toBe(3)
      await expect
        .poll(async () => (await aOwner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === chief.id)?.workComputer)
        .toEqual({ hostId: b.host.hostId, agentId: worker.id })
      await profile.getByRole('group', { name: '原电脑', exact: true }).waitFor()
      await profile.getByRole('button', { name: '本地负责人', exact: true }).click()
      await profile.getByRole('tab', { name: '资料库', exact: true }).click()
      await field.waitFor({ state: 'hidden' })
      expect(await profile.getByRole('group', { name: '原电脑', exact: true }).count()).toBe(0)
      await profile.getByRole('button', { name: '设置', exact: true }).click()
      await pick.click()
      await computersMenu.getByText(/已暂停的定时任务需手动开启/u).waitFor()
      await page.keyboard.press('Escape')
      await computersMenu.waitFor({ state: 'hidden' })
      const destination = page.locator('.agent-chat-main [data-work-destination]')
      const openWorker = destination.getByRole('button', { name: `在 ${bName} 上打开 Agent`, exact: true })
      await openWorker.waitFor()
      expect(await page.locator('[data-work-destination]').filter({ visible: true }).count()).toBe(1)
      expect(await page.getByRole('button', { name: '去修复', exact: true }).filter({ visible: true }).count()).toBe(0)
      await page.screenshot({ path: join(SHOTS, 'assistant-work-computer-bound.png'), animations: 'disabled' })
      await openWorker.click()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: remoteSite, localPartition: false })
      const remoteInput = inWindowB.getByRole('textbox', { name: '给云端执行助手发消息', exact: true })
      await remoteInput.fill('只给云端执行助手的委托')
      const localCount = (await a.host.bridge.listTasks()).length
      await inWindowB.getByRole('button', { name: '发送', exact: true }).filter({ visible: true }).first().click()
      await expect
        .poll(async () => (await bOwner.json<AppSnapshot>('snapshot')).tasks.some(item => item.agent?.customAgentId === worker.id))
        .toBe(true)
      expect((await a.host.bridge.listTasks()).length).toBe(localCount)
      expect(recorder.seen.some(entry => aListeners.has(entry.where) && entry.text.includes('只给云端执行助手的委托'))).toBe(false)
      expect(recorder.seen.some(entry => bListeners.has(entry.where) && entry.text.includes('只给云端执行助手的委托'))).toBe(true)
      await expect.poll(() => remoteAgent.getAttribute('aria-current')).toBe('page')
      await page.locator(`[data-agent-id="${chief.id}"]`).filter({ visible: true }).first().click()
      await expect.poll(windowState).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true })
      await focusLocalWorkbench()
      await openWorker.waitFor()
      // Revocation and a remote deletion both leave A's binding in place and no local composer.
      const remoteBlocked = async () => {
        await focusLocalWorkbench()
        await openWorker.click()
        await destination.getByText(/^无法打开这个 Agent。/u).waitFor()
        await expect.poll(() => openWorker.isEnabled()).toBe(true)
        expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true })
        expect((await aOwner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === chief.id)?.workComputer).toEqual({
          hostId: b.host.hostId,
          agentId: worker.id,
        })
        expect(await page.getByRole('textbox', { name: '给本地负责人发消息' }).filter({ visible: true }).count()).toBe(0)
      }
      await bOwner.json(`devices/${bDevice}`, { method: 'PATCH', body: { dataScope: 'work' } })
      await remoteRoom.waitFor({ state: 'detached', timeout: 5000 })
      expect(await remoteAgent.count()).toBe(0)
      await remoteBlocked()
      await bOwner.confirmedJson(`devices/${bDevice}`, { method: 'PATCH', body: { dataScope: 'all' } })
      await bOwner.json(`custom-agents/${worker.id}`, { method: 'DELETE', body: { requestId: randomUUID() } })
      await remoteBlocked()
      await page.getByRole('radio', { name: 'Code', exact: true }).filter({ visible: true }).first().click()

      // B stops: its rows stay, grey, marked 不是实时, with no status word: never shown as live.
      await b.close()
      await lookAtB()
      await focusLocalWorkbench()
      const stale = page.locator(`[data-other-computer="${b.host.hostId}"][data-stale]`)
      await stale.getByText('不是实时', { exact: true }).waitFor({ timeout: 30_000 })
      await stale
        .locator('.other-computer-state')
        .getByText(/^离线/u)
        .waitFor()
      await stale.locator(`[data-other-task="${bSession.sessionId}"]`).waitFor()
      expect(await stale.locator('.other-computer-status').count()).toBe(0)
      await page.screenshot({ path: join(SHOTS, 'unified-list-offline--light--1440.png'), animations: 'disabled' })
    } finally {
      recorder.stop()
      try {
        await application?.close()
      } finally {
        await Promise.allSettled([a.close(), b.close()])
        await rm(directory, { recursive: true, force: true })
      }
    }
  })
})
