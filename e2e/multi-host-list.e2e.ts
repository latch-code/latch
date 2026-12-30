import type { ElectronApplication, Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentList, WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { makeTestTls } from '@latch-code/testkit'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openAgentSettingsGroup, openEntry, openSection, openSession, openSessions, settleShell } from './helpers/layout.ts'
import { freePort, openPairedDesktop } from './helpers/paired-computers.ts'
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
  it('reviews work in identically named projects on the right computer and restores the original workspace', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-inbox-'))
    const tls = await makeTestTls(join(directory, 'tls'))
    const port = await freePort()
    const model: HarnessPlugin = {
      id: 'project-inbox',
      name: 'Project inbox',
      version: '1',
      description: 'Local fixture',
      activate(ctx) {
        ctx.registerProvider({
          id: 'project-inbox',
          name: '审批测试',
          model: 'fixture',
          async *stream({ messages }) {
            if (messages.at(-1)?.role === 'user') {
              yield {
                type: 'tool-call',
                call: {
                  id: randomUUID(),
                  name: 'write_file',
                  arguments: {
                    path: 'notes.md',
                    content: messages.at(-1)!.content,
                  },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield { type: 'text', text: '已记录。' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const common = { demo: false, providerId: model.id, plugins: [model] }
    const a = await startTestHost({ ...common, hostName: 'studio-alpha' })
    const b = await startTestHost({
      ...common,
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
    let app: ElectronApplication | undefined
    let page: Page | undefined
    let paired = false
    try {
      const name = '星图工作台'
      const setup = async (host: TestHost) => {
        const root = join(host.root, 'workbench')
        await mkdir(root)
        const owner = await host.enroll({ listener: 'unix' })
        const result = await owner.addFolders({ paths: [root], name })
        expect(result.ok).toBe(true)
        const { workspace }: { workspace: WorkspaceInfo } = await result.json()
        const ask = async (prompt: string) => {
          const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
            method: 'POST',
            body: {
              requestId: randomUUID(),
              workspaceId: workspace.id,
              prompt,
              mode: 'agent',
            },
          })
          const status = async () => (await host.host.bridge.detail(sessionId)).summary.status
          await expect.poll(status).toBe('waiting-approval')
          return { sessionId, status }
        }
        return { owner, workspace, ask, file: join(root, 'notes.md') }
      }
      const local = await setup(a)
      const remote = await setup(b)
      const agent = await local.owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '研发统筹',
          mode: 'agent',
          harnessId: 'standard',
          skills: [],
        },
      })
      await local.owner.json('workspaces/' + local.workspace.id + '/coordinator', {
        method: 'PUT',
        body: {
          requestId: randomUUID(),
          agentId: agent.id,
          baseRevision: 0,
        },
      })
      const desktop = await openPairedDesktop({ directory, ca: tls.ca, mac: a, other: b, scopes: COMPUTER_SCOPES })
      app = desktop.app
      page = desktop.page
      await openSessions(page)
      await mkdir(SHOTS, { recursive: true })
      await page.locator(`[data-other-computer="${b.host.hostId}"] [data-other-project="${remote.workspace.id}"]`).waitFor()
      paired = true
      const shot = async (label: string) => {
        await settleShell(desktop.page)
        await desktop.page.screenshot({ path: join(SHOTS, label + '.png'), animations: 'disabled', caret: 'hide' })
      }
      const project = page.locator(`[data-shelf="project:${local.workspace.id}"] .project-open`).first()
      await project.click()
      const input = page.getByRole('textbox', { name: '发给项目统筹' })
      const text = '先保留这份本机计划，回来继续。'
      await input.fill(text)
      const entry = page.locator('#session-navigation').getByRole('button', { name: '需要你', exact: true })
      const count = entry.locator('.rail-count')
      const queue = page.locator('.work-inbox:visible')
      const list = queue.locator('.inbox-list button')
      const review = queue.locator('.inbox-preview')
      const show = async (id: string) => {
        await review.locator(`[data-work-session="${id}"] [data-approval-id]`).first().waitFor()
        await expect
          .poll(() =>
            review
              .getByRole('button', { name: /^允许/u })
              .first()
              .isEnabled(),
          )
          .toBe(true)
      }
      const allow = () =>
        review
          .getByRole('button', { name: /^允许/u })
          .first()
          .click()
      const back = page.getByRole('button', { name: '返回工作台', exact: true }).filter({ visible: true })
      const remoteText = '核对部署计划'
      const remoteWait = await remote.ask(remoteText)
      await count.filter({ hasText: /^1$/u }).waitFor()
      await entry.click()
      await show(remoteWait.sessionId)
      expect(await list.count()).toBe(1)
      const localText = '核对发布说明'
      const localWait = await local.ask(localText)
      await expect.poll(() => list.count(), { timeout: 15_000 }).toBe(2)
      await show(remoteWait.sessionId)
      expect(await page.locator('#session-navigation [data-shelf="waiting"]:visible').count()).toBe(0)
      await expect.poll(() => desktop.page.locator('.attention-toast-content[data-attention-category="decision"]:visible').count()).toBe(0)
      await shot('inbox-remote-decision')
      await list.filter({ hasText: localText }).click()
      await show(localWait.sessionId)
      await shot('inbox-local-decision')
      await list.filter({ hasText: remoteText }).click()
      await show(remoteWait.sessionId)
      await allow()
      await expect.poll(remoteWait.status).toBe('idle')
      expect((await readFile(remote.file, 'utf8')).trim()).toBe(remoteText)
      expect(await localWait.status()).toBe('waiting-approval')
      await expect(readFile(local.file)).rejects.toMatchObject({ code: 'ENOENT' })
      await show(localWait.sessionId)
      expect(await list.count()).toBe(1)
      await allow()
      await expect.poll(localWait.status).toBe('idle')
      expect((await readFile(local.file, 'utf8')).trim()).toBe(localText)
      expect((await readFile(remote.file, 'utf8')).trim()).toBe(remoteText)
      await queue.getByText('暂时没有需要你的事项', { exact: true }).waitFor()
      // The previous queue is finished. A new arrival must not navigate to the other computer or
      // take the keys away from the local return button.
      await back.focus()
      const last = await remote.ask('再次核对部署计划')
      await count.filter({ hasText: /^1$/u }).waitFor()
      await review.getByRole('button', { name: '前往所属电脑', exact: true }).waitFor()
      expect(await back.evaluate(node => node === document.activeElement)).toBe(true)
      expect(await review.locator('[data-approval-id]').count()).toBe(0)
      await shot('inbox-new-arrival')
      await back.click()
      await input.waitFor()
      expect(await input.inputValue()).toBe(text)
      // A visit that starts and ends on another Host should still return to the project we left.
      await count.filter({ hasText: /^1$/u }).waitFor()
      await entry.click()
      await show(last.sessionId)
      await back.click()
      await input.waitFor()
      expect(await input.inputValue()).toBe(text)
      expect(await last.status()).toBe('waiting-approval')
      await shot('inbox-return-project')
      // A short project name must stay readable even when the device grouping and role share the row.
      const label = project.locator('.shelf-label')
      await label.waitFor()
      // A fraction of a pixel can trigger ellipsis even when scrollWidth rounds to clientWidth.
      const space = await label.evaluate(node => {
        const range = document.createRange()
        range.selectNodeContents(node)
        return { available: node.getBoundingClientRect().width, text: range.getBoundingClientRect().width }
      })
      expect(space.text).toBeGreaterThan(0)
      expect(space.available).toBeGreaterThanOrEqual(space.text - 0.05)
    } catch (error) {
      if (paired) await page?.screenshot({ path: join(SHOTS, 'inbox-failure.png'), animations: 'disabled' }).catch(() => {})
      throw error
    } finally {
      try {
        await app?.close()
      } finally {
        await Promise.allSettled([a.close(), b.close()])
        await rm(directory, { recursive: true, force: true })
      }
    }
  }, 120_000)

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
        await owner.json(`workspaces/${workspace.id}`, { method: 'PATCH', body: { name } })
        return { id: workspace.id, owner }
      }
      const aProject = await project(a, 'alpha-fixture-project', '甲方项目')
      const bProject = await project(b, 'bravo-fixture-project', '乙方项目')
      const emptyProject = await project(b, 'bravo-empty', '空项目')
      expect(aProject.id).not.toBe(bProject.id)
      // The Host resolves and records the project's folders. A bare workspace ID on the bridge would
      // leave the driver in the default directory and make the resulting conversation read-only.
      const start = async (host: TestHost, prompt: string, { id, owner }: typeof aProject) => {
        const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: { prompt, requestId: randomUUID(), mode: 'agent', workspaceId: id },
        })
        await vi.waitFor(async () => expect((await host.host.bridge.detail(sessionId)).summary.status).not.toBe('running'), {
          timeout: 20_000,
        })
        return { sessionId, title: (await host.host.bridge.detail(sessionId)).summary.title }
      }
      const aSession = await start(a, '整理甲方的报表', aProject)
      const bSession = await start(b, '检查乙方的部署', bProject)
      await a.host.bridge.prompt(aSession.sessionId, '读回同一会话里的流式演示', randomUUID())
      await vi.waitFor(async () => expect((await a.host.bridge.detail(aSession.sessionId)).summary.status).toBe('idle'), {
        timeout: 20_000,
      })

      const desktop = await openPairedDesktop({ directory, ca: tls.ca, mac: a, other: b, scopes: COMPUTER_SCOPES })
      application = desktop.app
      const { app, page } = desktop
      const sizeA = (width: number) =>
        app.evaluate(({ BrowserWindow }, size) => {
          const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('latch://app/'))!
          window.setMinimumSize(Math.min(768, size), 560)
          window.setContentSize(size, 900)
        }, width)
      const windowId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.id)
      await mkdir(SHOTS, { recursive: true })
      /** A picture of the window; nothing in it wears the browser's own button frame, which a class without a reset leaves. */
      const shot = async (name: string) => {
        const bare = await page.evaluate(() =>
          [...document.querySelectorAll('button')]
            .filter(item => item.checkVisibility() && getComputedStyle(item).borderTopStyle === 'outset')
            .map(item => item.className || item.textContent),
        )
        expect(bare, name).toEqual([])
        await page.screenshot({ path: join(SHOTS, `${name}.png`), animations: 'disabled' })
      }
      const settings = page.locator('.settings-overlay .settings-page')
      await settings.locator(`[data-computer="${a.host.hostId}"]`).waitFor()
      const lookAtB = () =>
        app.evaluate(async (_electron, hostId) => {
          await (Reflect.get(globalThis, 'multiHostFixture') as { registry: { probe(id: string): Promise<void> } }).registry.probe(hostId)
        }, b.host.hostId)
      await lookAtB()
      const focusLocalWorkbench = async () => {
        await app.evaluate(({ app, BrowserWindow }, id) => {
          const window = BrowserWindow.fromId(id)
          if (!window || window.isDestroyed()) return
          app.focus({ steal: true })
          if (window.isMinimized()) window.restore()
          window.show()
          window.focus()
        }, windowId)
      }

      // This Mac's Code list: its own project, then B under its name, B's session under B's project.
      await openSessions(page)
      const bShelf = page.locator(`[data-other-computer="${b.host.hostId}"]`)
      await bShelf.waitFor()
      const bName = await bShelf.locator('.other-computer-name').innerText()
      await bShelf.locator('.other-computer-project-name').getByText('乙方项目', { exact: true }).waitFor()
      const bRow = bShelf.locator(`[data-other-task="${bSession.sessionId}"]`)
      const empty = bShelf.locator(`[data-other-project="${emptyProject.id}"]`)
      await empty.getByRole('button', { name: '打开项目 空项目', exact: true }).waitFor()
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
          await shot(`unified-list--${look}--${width}`)
        }
      await sizeA(1440)
      await theme('light')

      // The single-shell workbench switches active computer data in-place inside Mac's BrowserWindow (zero WebContentsView).
      const windowState = () =>
        app.evaluate(({ BrowserWindow, WebContentsView }, id) => {
          const window = BrowserWindow.fromId(id)
          const root = window?.webContents
          const embeddedViews = window?.contentView.children.filter(child => child instanceof WebContentsView && child.webContents !== root)
          const active = embeddedViews?.find(child => child.getVisible())
          const contents = active instanceof WebContentsView ? active.webContents : root
          return {
            windowIds: BrowserWindow.getAllWindows().map(item => item.id),
            site: contents ? new URL(contents.getURL()).host : null,
            localPartition: !!contents && contents.session === root?.session,
            embeddedCount: embeddedViews?.length ?? 0,
          }
        }, windowId)
      const computerDialog = (target: Page) => target.getByRole('dialog', { name: '电脑', exact: true })
      const switcher = (target: Page) => target.locator('.workbench-connection .workbench-computer-button')
      const chooseComputer = async (target: Page, hostId: string) => {
        await switcher(target).click()
        await computerDialog(target).locator(`[data-computer-row="${hostId}"] button.computer-pop-other`).click()
      }
      const snapshot = (target: Page, hostId?: string) =>
        target.evaluate(async id => {
          const path = id ? `/link/hosts/${id}/api/snapshot` : '/link/api/snapshot'
          const { host, device } = (await (await fetch(path)).json()) as AppSnapshot
          return { hostId: host.hostId, listener: device.listener, dataScope: device.dataScope, scopes: [...device.scopes].sort() }
        }, hostId)
      const conversationInput = (target: Page) => target.getByRole('textbox', { name: '继续对话', exact: true })
      // The status bar names the computer on stage; the head of what is open names it too, and is the way to another.
      const onStage = (name: string, timeout = 20_000) => switcher(page).getByText(name, { exact: true }).waitFor({ timeout })
      const onMac = () => switcher(page).getByText('这台 Mac', { exact: true }).isVisible()
      const backOnMac = () => expect.poll(onMac).toBe(true)
      const headMark = page.locator('.head-computer').filter({ visible: true })
      const startHome = page.locator('.workbench-home').filter({ visible: true })
      // What is on stage in every window size and both looks. The page keeps its state: only the theme attribute moves.
      const stageShots = async (name: string) => {
        for (const width of [1440, 1024, 768] as const)
          for (const look of ['light', 'dark'] as const) {
            await sizeA(width)
            await page.evaluate(value => {
              document.documentElement.dataset.theme = value
            }, look)
            await settleShell(page)
            expect(await page.getByText('这个会话的文件夹已不在项目中或找不到了，不能继续。', { exact: true }).count()).toBe(0)
            await shot(`${name}--${look}--${width}`)
          }
        await sizeA(1440)
        await page.evaluate(() => {
          document.documentElement.dataset.theme = 'light'
        })
        await settleShell(page)
      }
      await openSession(page, aSession.sessionId)
      await stageShots('stage-mac')
      // Verify Cloud Handoff dialog mounts outside .titlebar (clickable, not pointer-events: none) and restores focus on close.
      const handoffTrigger = page.locator('[data-cloud-handoff]')
      await handoffTrigger.click()
      const handoffDialog = page.locator('.cloud-handoff-dialog')
      await handoffDialog.waitFor()
      const submitBtn = handoffDialog.getByRole('button', { name: '交给其他电脑', exact: true })
      await submitBtn.waitFor()
      expect(await submitBtn.evaluate(el => getComputedStyle(el).pointerEvents)).not.toBe('none')
      await handoffDialog.getByRole('button', { name: '取消', exact: true }).click()
      await handoffDialog.waitFor({ state: 'hidden' })
      await expect.poll(() => page.evaluate(() => document.activeElement?.hasAttribute('data-cloud-handoff') ?? false)).toBe(true)
      // A project never offers to hand off the session underneath. The task detail binds the dialog to one explicit session.
      await page.getByRole('button', { name: '打开项目 甲方项目', exact: true }).filter({ visible: true }).first().click()
      const desk = page.locator('.project-workspace:visible')
      await desk.waitFor()
      expect(await handoffTrigger.filter({ visible: true }).count()).toBe(0)
      const doneFold = desk.locator('.pj-group[data-group="done"] > button[aria-expanded="false"]')
      if (await doneFold.isVisible()) await doneFold.click()
      await desk.locator('[data-project-card="' + aSession.sessionId + '"] .pj-card-main').click()
      await desk.getByRole('button', { name: '交给其他电脑继续', exact: true }).click()
      const brief = await handoffDialog.locator('#cloud-handoff-brief').inputValue()
      expect(brief).toContain('甲方项目')
      expect(brief).toContain('读回同一会话里的流式演示')
      expect(brief).not.toContain('乙方项目')
      await shot('handoff-task')
      await handoffDialog.getByRole('button', { name: '取消', exact: true }).click()
      await handoffDialog.waitFor({ state: 'hidden' })
      await desk.getByRole('button', { name: '打开原会话', exact: true }).click()
      await conversationInput(page).waitFor()
      const localReadingDraft = '甲方会话的未发送草稿'
      await conversationInput(page).fill(localReadingDraft)
      const send = page.getByRole('button', { name: '发送', exact: true }).filter({ visible: true })
      await expect.poll(() => send.isEnabled()).toBe(true)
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
      await backOnMac()
      expect(await headMark.innerText()).toBe('这台 Mac')
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true, embeddedCount: 0 })

      // Changing one's mind while B has not answered: A's session is clicked again, and B's late answer changes nothing.
      const gate = recorder.holdDocument(port)
      const feedback = page.locator('.computer-feedback[role="status"]').first()
      try {
        await bRow.click()
        await feedback.waitFor()
        await gate.hit
        // This Mac's conversation stays in front and usable meanwhile.
        expect(await promptValue(conversationInput(page))).toBe(localReadingDraft)
        await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().click()
        await feedback.waitFor({ state: 'hidden' })
      } finally {
        gate.release()
      }
      await page.waitForTimeout(1_000)
      expect(await onMac()).toBe(true)
      expect(await promptValue(conversationInput(page))).toBe(localReadingDraft)

      // Clicking B's session switches ONLY the right stage in-place: no second WebContentsView, no sidebar jump.
      const sidebarNode = await page.locator('#session-navigation').elementHandle()
      await bRow.click()
      await onStage(bName)
      await conversationInput(page).waitFor({ timeout: 20_000 })
      // The same sidebar element, not one drawn again for B.
      expect(await page.locator('#session-navigation').evaluate((node, before) => node === before, sidebarNode)).toBe(true)
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true, embeddedCount: 0 })
      // Mac's sidebar stays mounted and anchored to Mac's sessions while B is active in the right stage.
      await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().waitFor()
      await switcher(page).getByText(bName, { exact: true }).waitFor()
      await page.locator(`[data-other-computer="${b.host.hostId}"][data-active]`).waitFor()
      await expect.poll(() => bRow.getAttribute('aria-current')).toBe('page')
      expect(await snapshot(page, b.host.hostId)).toEqual({
        hostId: b.host.hostId,
        listener: 'lan-tls',
        dataScope: 'all',
        scopes: [...COMPUTER_SCOPES].sort(),
      })
      // Compatible remote Host receives zero UI static asset fetches because Mac renders its single shell locally.
      expect(
        recorder.seen.filter(entry => entry.where === String(port) && /^GET \/link\/(?:assets\/|recovery\.js)/u.test(entry.text)),
      ).toEqual([])
      expect(await promptValue(conversationInput(page))).toBe('')
      // Its opening is told as done, not as something the person still has to finish there.
      expect(await page.locator('.computer-feedback').count()).toBe(0)
      // B's own title row is in front, laid out as this Mac's: its bell can be clicked, and its name opens the computers.
      await page
        .getByRole('button', { name: /^通知/u })
        .filter({ visible: true })
        .click({ trial: true })
      expect(await headMark.innerText()).toBe(bName)
      await headMark.click()
      await computerDialog(page).getByRole('button', { name: '在单独窗口打开', exact: true }).waitFor()
      await computerDialog(page).locator(`[data-computer-row="${a.host.hostId}"]`).waitFor()
      await page.keyboard.press('Escape')
      await computerDialog(page).waitFor({ state: 'hidden' })
      // One computer in the status bar: B's name with B's route, not this Mac's.
      expect(await page.locator('.workbench-connection').innerText()).toContain('HTTPS')
      expect(await page.locator('.workbench-connection').innerText()).not.toContain('host.sock')
      await stageShots('stage-remote')
      // Sidebar shut: B's row goes on after this Mac's lead, with nothing of either over the other.
      await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
      await stageShots('stage-remote-shut')
      const leadEnd = await page
        .locator('.app-shell[data-remote-stage] > .titlebar > .titlebar-lead')
        .evaluate(lead => lead.lastElementChild!.getBoundingClientRect().right)
      const nextStart = await page
        .locator('.titlebar[data-embedded]')
        .evaluate(row => Math.min(...[...row.querySelectorAll('button')].map(button => button.getBoundingClientRect().left)))
      expect(nextStart).toBeGreaterThanOrEqual(leadEnd)
      // What the rail beside it already offers is not offered in B's row again.
      expect(await page.locator('.titlebar[data-embedded] :is(.titlebar-lead, .titlebar-foot) button').count()).toBe(0)
      await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
      await settleShell(page)
      // 新会话 at the top of the list starts on the computer in front, and says so.
      await page.locator('#session-navigation').getByRole('button', { name: '新建会话', exact: true }).first().click()
      await startHome.waitFor()
      expect(await switcher(page).innerText()).toBe(bName)
      expect(await headMark.innerText()).toBe(bName)
      await stageShots('start-remote')
      await bRow.click()
      await conversationInput(page).waitFor()
      const remoteReadingDraft = 'Draft stays on Build Bravo'
      await conversationInput(page).fill(remoteReadingDraft)
      await expect.poll(() => send.isEnabled()).toBe(true)
      await expect.poll(() => recorder.streams(port), { timeout: 10_000 }).toEqual(['detail', 'directory'])

      // Returning to Mac restores A's draft and scroll position cleanly in the same single shell.
      await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().click()
      await backOnMac()
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true, embeddedCount: 0 })
      await page.locator(`[data-task-id="${aSession.sessionId}"][aria-current="page"]`).waitFor()
      await stageShots('stage-mac-again')
      await expect.poll(() => promptValue(conversationInput(page))).toBe(localReadingDraft)
      await expect.poll(async () => Math.abs((await readingTop()) - savedTop)).toBeLessThanOrEqual(4)
      expect(await snapshot(page)).toEqual(localSnapshot)
      // Out of sight, B keeps only its small directory stream; its conversation stream rests until B is shown again.
      await expect.poll(() => recorder.streams(port), { timeout: 24_000, interval: 250 }).toEqual(['directory'])

      // Switching back to B via the computer switcher keeps B's draft; starting a session in B's 空项目 works in-place.
      await chooseComputer(page, b.host.hostId)
      await computerDialog(page).waitFor({ state: 'hidden' })
      await onStage(bName)
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true, embeddedCount: 0 })
      await expect.poll(() => promptValue(conversationInput(page))).toBe(remoteReadingDraft)
      await expect.poll(() => recorder.streams(port), { timeout: 8_000 }).toEqual(['detail', 'directory'])
      await empty.hover()
      await empty.getByRole('button', { name: /空项目.*新建会话/u }).click()
      await startHome.getByText('空项目', { exact: true }).first().waitFor()
      await bRow.click()
      await expect.poll(() => promptValue(conversationInput(page))).toBe(remoteReadingDraft)

      // A failed run on A settles while viewing B. Returning to A marks that settlement opened.
      await a.host.bridge.prompt(aSession.sessionId, FAILURE_PROMPT, randomUUID(), {
        model: { providerId: FAILURE_PROVIDER, model: 'fixture' },
      })
      const failedRow = page.locator(`#session-navigation .session-item-main[data-task-id="${aSession.sessionId}"]`)
      await failedRow.locator('.session-lead .state-mark[data-state="failed"]').waitFor()
      expect(await failedRow.ariaSnapshot()).toContain('失败')
      const attentionGroup = async () => (await a.host.bridge.detail(aSession.sessionId)).summary.board?.group
      const attended = () => recorder.seen.some(entry => entry.text.startsWith(`POST /link/api/tasks/${aSession.sessionId}/attend\n`))
      expect(await attentionGroup()).toBe('attention')
      expect(attended()).toBe(false)
      await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().click()
      await backOnMac()
      await expect.poll(attended).toBe(true)
      await expect.poll(attentionGroup).not.toBe('attention')

      // Unified Settings › 项目 switches Host scope via SettingsHostBar:
      // 1) Without admin scope on B, refuses cleanly without falling back to Mac's projects.
      // 2) Once B grants admin to this Mac's device, shows B's projects in-place inside the same Settings modal.
      await openEntry(page, '设置')
      await openSection(settings, '项目')
      await settings.getByText('甲方项目', { exact: true }).first().waitFor()
      const hostBar = settings.locator('.settings-host-bar')
      await hostBar.waitFor()
      await hostBar.getByRole('button', { name: new RegExp(bName, 'u') }).click()
      await settings.getByText(new RegExp(`${bName}.*项目`, 'u')).waitFor({ timeout: 10_000 })
      expect(await settings.getByText('甲方项目', { exact: true }).count()).toBe(0)
      const bDeviceForSettings = (
        await page.evaluate(
          async id => (await (await fetch(`/link/hosts/${id}/api/snapshot`)).json()) as { device: { id: string } },
          b.host.hostId,
        )
      ).device.id
      const bAdminOwner = await b.enroll({ listener: 'unix' })
      await bAdminOwner.confirmedJson(`devices/${bDeviceForSettings}`, {
        method: 'PATCH',
        body: { scopes: [...COMPUTER_SCOPES, 'admin'] },
      })
      await settings.getByText('乙方项目', { exact: true }).first().waitFor({ timeout: 15_000 })
      expect(await settings.getByText('甲方项目', { exact: true }).count()).toBe(0)
      await shot('unified-settings-remote-projects--light--1440')
      // Restore original non-admin COMPUTER_SCOPES so later isolation assertions match exact scopes.
      await bAdminOwner.json(`devices/${bDeviceForSettings}`, {
        method: 'PATCH',
        body: { scopes: [...COMPUTER_SCOPES] },
      })
      await hostBar.getByRole('button', { name: '这台 Mac', exact: true }).click()
      await settings.getByText('甲方项目', { exact: true }).first().waitFor()
      await page.getByTestId('close-settings').click()
      await settings.waitFor({ state: 'detached' })

      // Remote matches in ⌘K come from the authorized directory. No cross-host search request.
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
      await onStage(bName)
      await expect.poll(() => promptValue(conversationInput(page))).toBe(remoteReadingDraft)
      expect(searchCount()).toBe(beforeSearch)
      await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().click()
      await backOnMac()

      // Explicit separate-window pop-out (⌘+click) still opens B in its own BrowserWindow, without leaking A's list.
      await focusLocalWorkbench()
      await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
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

      // The start screen: 电脑 beside 项目; switching computers happens in-place inside Mac's single shell and keeps drafts.
      await focusLocalWorkbench()
      await page.getByRole('button', { name: '新建会话', exact: true }).first().click()
      const startInput = startHome.getByRole('textbox', { name: '新会话消息', exact: true })
      await startInput.fill('跨电脑带走的草稿')
      const picker = startHome.locator('[data-start-computer]').getByRole('button').first()
      await picker.waitFor()
      for (const [width, look] of [
        [1440, 'light'],
        [1440, 'dark'],
        [768, 'light'],
        [768, 'dark'],
      ] as const) {
        await sizeA(width)
        if (look === 'dark' || width === 768) await theme(look)
        await startHome.locator('[data-start-computer]').getByRole('button').first().click()
        await page
          .getByRole('menuitemradio', { name: new RegExp(bName, 'u') })
          .or(page.getByRole('option', { name: new RegExp(bName, 'u') }))
          .first()
          .waitFor()
        await shot(`start-computer--${look}--${width}`)
        await page.keyboard.press('Escape')
      }
      // On a tablet's width the drawer gives way to the session chosen in it, on whichever computer.
      await theme('light')
      await page.getByRole('button', { name: '打开会话列表', exact: true }).click()
      await bRow.click()
      await onStage(bName)
      await expect.poll(() => page.locator('.sidebar.is-open').count()).toBe(0)
      await conversationInput(page).waitFor()
      await shot('tablet-remote--light--768')
      await sizeA(1440)
      await page.locator(`[data-task-id="${aSession.sessionId}"]`).first().click()
      await backOnMac()
      await page.getByRole('button', { name: '新建会话', exact: true }).first().click()
      await startInput.fill('跨电脑带走的草稿')
      await startHome.locator('[data-start-computer]').getByRole('button').first().click()
      await page
        .getByRole('menuitemradio', { name: new RegExp(bName, 'u') })
        .or(page.getByRole('option', { name: new RegExp(bName, 'u') }))
        .first()
        .click()
      await onStage(bName)
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true, embeddedCount: 0 })
      await expect.poll(async () => promptValue(startInput)).toBe('跨电脑带走的草稿')
      await shot('start-on-b--light--1440')
      const before = { a: (await a.host.bridge.listTasks()).length, b: (await b.host.bridge.listTasks()).length }
      await startInput.fill('在乙方电脑上开始')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await vi.waitFor(async () => expect((await b.host.bridge.listTasks()).length).toBe(before.b + 1), { timeout: 20_000 })
      expect((await a.host.bridge.listTasks()).length).toBe(before.a)
      // The authenticated stream drives the sidebar, including the new selection on B.
      const created = (await b.host.bridge.listTasks()).find(task => task.id !== bSession.sessionId)!
      await bShelf.locator(`[data-other-task="${created.id}"][aria-current="page"]`).waitFor({ timeout: 5_000 })

      // Isolation: neither Host received anything carrying the other's identity, names, sessions or projects.
      const aDevice = (await page.evaluate(async () => (await (await fetch('/link/api/snapshot')).json()) as { device: { id: string } }))
        .device.id
      const bDevice = (
        await page.evaluate(
          async id => (await (await fetch(`/link/hosts/${id}/api/snapshot`)).json()) as { device: { id: string } },
          b.host.hostId,
        )
      ).device.id
      await lookAtB()
      const listenersOf = (host: TestHost) =>
        new Set([host.host.socketPath, String(host.host.loopbackPort), ...(host === b ? [String(port)] : [])])
      const aListeners = listenersOf(a),
        bListeners = listenersOf(b)
      const toA = recorder.seen.filter(entry => aListeners.has(entry.where)).map(entry => entry.text)
      const toB = recorder.seen.filter(entry => bListeners.has(entry.where)).map(entry => entry.text)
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
      expect(aMarks.map((mark, index) => (toB.some(text => text.includes(mark)) ? index : -1)).filter(index => index >= 0)).toEqual([])
      expect(bMarks.map((mark, index) => (toA.some(text => text.includes(mark)) ? index : -1)).filter(index => index >= 0)).toEqual([])

      // Unified Agents space: remote Agents & Chat Rooms open in-place inside Mac's single shell, NewAgent targets any
      // computer directly, and legacy workComputer bindings remain inspectable and open in-place.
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
      await focusLocalWorkbench()
      const inAgents = page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first()
      await inAgents.click()
      const chatsSection = page.locator('.unified-chats-section')
      const remoteAgent = chatsSection.locator(`[data-remote-host="${b.host.hostId}"][data-remote-agent="${worker.id}"]`)
      await remoteAgent.waitFor({ timeout: 5_000 })
      // Online remote computer merges directly into the unified 对话 list without a separate 电脑 divider group.
      expect(await page.locator(`[data-agent-computer="${b.host.hostId}"]`).count()).toBe(0)
      await remoteAgent.click()
      await page.getByRole('textbox', { name: '给云端执行助手发消息', exact: true }).waitFor({ timeout: 15_000 })
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true, embeddedCount: 0 })
      await expect.poll(() => remoteAgent.getAttribute('aria-current')).toBe('page')
      const roomId = room.room.room.id
      const remoteRoom = chatsSection.locator(`[data-remote-host="${b.host.hostId}"][data-remote-room="${roomId}"]`)
      await remoteRoom.click()
      await page.getByRole('heading', { name: '云端讨论' }).first().waitFor({ timeout: 15_000 })
      await expect.poll(() => remoteRoom.getAttribute('aria-current')).toBe('page')
      await remoteRoom.hover()
      await chatsSection.getByRole('button', { name: '云端讨论 的操作', exact: true }).click()
      await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
      const pinned = page.locator('.unified-pins-section[aria-label="置顶"]')
      const pinnedRoom = pinned.getByText('云端讨论', { exact: true })
      await pinnedRoom.waitFor()
      await expect.poll(() => remoteRoom.count()).toBe(1)
      await expect.poll(() => remoteRoom.getAttribute('aria-current')).toBe('page')
      await remoteAgent.hover()
      await chatsSection.getByRole('button', { name: '云端执行助手 的操作', exact: true }).click()
      await page.getByRole('menuitem', { name: '置顶', exact: true }).click()
      const pinnedAgent = pinned.getByText('云端执行助手', { exact: true })
      await pinnedAgent.waitFor()
      expect(await pinned.locator('.unified-pin-btn').allTextContents()).toEqual(['云端讨论', '云端执行助手'])
      expect(await remoteAgent.count()).toBe(1)
      await remoteAgent.click()
      await page.getByRole('textbox', { name: '给云端执行助手发消息', exact: true }).waitFor()
      await page
        .locator('#session-navigation')
        .screenshot({ path: join(SHOTS, 'remote-agents--light--1440.png'), animations: 'disabled', scale: 'css' })
      await remoteAgent.hover()
      await chatsSection.getByRole('button', { name: '云端执行助手 的操作', exact: true }).click()
      await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
      await pinnedAgent.waitFor({ state: 'detached' })
      await expect.poll(() => remoteAgent.getAttribute('aria-current')).toBe('page')
      await pinnedRoom.click({ button: 'right' })
      await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
      await remoteRoom.waitFor()

      // Unified New Agent form creates a native Agent directly on the selected computer via SettingsHostBar.
      await chatsSection.getByRole('button', { name: '新建对话或 Agent', exact: true }).click()
      await page.getByRole('menuitem', { name: '新建本机 Agent', exact: true }).click()
      await backOnMac()
      const creating = page.locator('.agents-page[data-view="new"]')
      await creating.waitFor()
      // At desktop width Agents shares the shell sidebar, so its own layout has just one column.
      const agentPanel = creating.locator('.settings-layout > .settings-panel')
      expect(await agentPanel.evaluate(panel => panel.getBoundingClientRect().width)).toBe(
        await creating.locator('.settings-layout').evaluate(layout => layout.getBoundingClientRect().width),
      )
      const agentHostBar = creating.locator('.settings-host-bar')
      await agentHostBar.waitFor()
      await agentHostBar.getByRole('button', { name: new RegExp(bName, 'u') }).click()
      const createForm = creating.getByRole('form', { name: '新建 Agent' })
      await createForm.getByLabel('名字', { exact: true }).fill('云端原生助手')
      await shot('unified-new-agent-remote--light--1440')
      await createForm.getByRole('button', { name: '直接创建', exact: true }).click()
      await expect
        .poll(async () => (await bOwner.json<CustomAgentList>('custom-agents')).agents.some(item => item.name === '云端原生助手'), {
          timeout: 15_000,
        })
        .toBe(true)
      expect((await aOwner.json<CustomAgentList>('custom-agents')).agents.map(item => item.name)).not.toContain('云端原生助手')

      // Empty bindings go straight to the remote Agent. A binding with local history keeps the local
      // conversation and offers the destination there, including after access to that destination changes.
      const localHistory = await aOwner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), customAgentId: chief.id, prompt: '保留负责人的本机聊天' },
      })
      await expect.poll(async () => (await a.host.bridge.detail(localHistory.sessionId)).summary.status).toBe('idle')
      // A room's same-name binding has no local history. Create it before the binding we wait to see below.
      const mirror = await aOwner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { ...makeAgent(worker.name), workComputer: { hostId: b.host.hostId, agentId: worker.id } },
      })
      await aOwner.json(`custom-agents/${chief.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: chief.revision, workComputer: { hostId: b.host.hostId, agentId: worker.id } },
      })
      const localAgent = page.locator(`[data-agent-id="${chief.id}"]`).filter({ visible: true }).first()
      await expect.poll(() => localAgent.getAttribute('data-prefetch-task-id')).toBe(localHistory.sessionId)
      await localAgent.click()
      const destination = page.locator('[data-work-destination]').filter({ visible: true })
      const openWorker = destination.getByRole('button', { name: `在 ${bName} 上打开 Agent`, exact: true })
      await openWorker.waitFor({ timeout: 15_000 })
      await openWorker.click()
      const remoteInput = page.getByRole('textbox', { name: '给云端执行助手发消息', exact: true })
      await remoteInput.waitFor({ timeout: 15_000 })
      expect(await windowState()).toMatchObject({ windowIds: [windowId], site: 'app', localPartition: true, embeddedCount: 0 })
      await remoteInput.fill('只给云端执行助手的委托')
      const localCount = (await a.host.bridge.listTasks()).length
      await page.getByRole('button', { name: '发送', exact: true }).filter({ visible: true }).first().click()
      await expect
        .poll(async () => (await bOwner.json<AppSnapshot>('snapshot')).tasks.some(item => item.agent?.customAgentId === worker.id), {
          timeout: 15_000,
        })
        .toBe(true)
      expect((await a.host.bridge.listTasks()).length).toBe(localCount)
      expect(recorder.seen.some(entry => aListeners.has(entry.where) && entry.text.includes('只给云端执行助手的委托'))).toBe(false)
      expect(recorder.seen.some(entry => bListeners.has(entry.where) && entry.text.includes('只给云端执行助手的委托'))).toBe(true)

      // Filtering the sidebar leaves B's conversation open. Only the chief has a conversation on this Mac.
      await expect
        .poll(async () => (await bOwner.json<AppSnapshot>('snapshot')).agentChats?.[worker.id], { timeout: 15_000 })
        .toMatchObject({ state: 'ready', lastMessage: { role: 'assistant' } })
      await lookAtB()
      const replyAt = await remoteAgent.locator('time').getAttribute('datetime', { timeout: 15_000 })
      expect(Date.parse(replyAt ?? '')).toBeGreaterThan(0)
      const choices = page.getByRole('group', { name: '电脑范围' })
      const allComputers = choices.getByRole('button', { name: '全部', exact: true })
      const focusRemote = choices.getByRole('button', { name: bName, exact: true })
      const mirrorRow = chatsSection.locator(`[data-agent-id="${mirror.id}"]`)
      const privateWords = page.getByText('只给云端执行助手的委托', { exact: true })
      await choices.getByRole('button', { name: '本机', exact: true }).click()
      await remoteAgent.waitFor({ state: 'detached' })
      expect(await mirrorRow.count()).toBe(0)
      expect(await localAgent.getAttribute('data-prefetch-task-id')).toBe(localHistory.sessionId)
      await privateWords.first().waitFor()
      await stageShots('remote-agent-local-filter')

      await focusRemote.click()
      expect(await remoteAgent.locator('time').getAttribute('datetime')).toBe(replyAt)
      expect(await remoteAgent.locator('.unified-im-preview').innerText()).toBe('上次回复')
      expect(await mirrorRow.count()).toBe(0)
      expect(await localAgent.count()).toBe(0)
      await stageShots('remote-agent-remote-filter')

      await allComputers.click()
      await localAgent.waitFor()
      await remoteAgent.waitFor()
      await remoteRoom.waitFor()
      expect(await mirrorRow.count()).toBe(0)

      // What B stops sharing with this Mac leaves at once: its Agents and rooms from the list, the private chat from the
      // stage, which goes to B's Code as it was left. B is there all along.
      await privateWords.first().waitFor()
      await bOwner.json(`devices/${bDevice}`, { method: 'PATCH', body: { dataScope: 'work' } })
      await remoteRoom.waitFor({ state: 'detached', timeout: 15_000 })
      expect(await remoteAgent.count()).toBe(0)
      await expect.poll(() => privateWords.count(), { timeout: 5_000 }).toBe(0)
      await onStage(bName)
      await page.getByRole('radio', { name: '项目与代码', exact: true, checked: true }).filter({ visible: true }).first().waitFor()
      expect(await bShelf.getAttribute('data-stale')).toBeNull()
      await shot('remote-narrowed--light--1440')
      // The binding on this Mac stays; asking for the Agent is told as gone, and nothing of it opens.
      // B offers nothing of 我的 Agent any more: the switch leads to this Mac's.
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
      const binding = async () =>
        (await aOwner.json<CustomAgentList>('custom-agents')).agents.find(item => item.id === chief.id)?.workComputer
      await localAgent.click()
      await openWorker.click()
      const refused = page.locator('.computer-feedback[data-failed]')
      await refused.getByText('目标已移除或权限已变更。列表会自行更新，请重新选择。', { exact: true }).waitFor({ timeout: 15_000 })
      expect(await privateWords.count()).toBe(0)
      expect(await binding()).toEqual({ hostId: b.host.hostId, agentId: worker.id })
      await refused.getByRole('button', { name: '关闭提示', exact: true }).click()
      await bOwner.confirmedJson(`devices/${bDevice}`, { method: 'PATCH', body: { dataScope: 'all' } })
      await remoteRoom.waitFor({ timeout: 15_000 })

      // Its settings can take the work back to this Mac, and it answers here again.
      await localAgent.click()
      await page.getByRole('button', { name: '本地负责人 的资料', exact: true }).click()
      const profile = page.getByRole('region', { name: '本地负责人 的资料', exact: true })
      await profile.getByRole('button', { name: '设置', exact: true }).click()
      await openAgentSettingsGroup(profile, 'runtime')
      const workField = profile.locator('[data-work-computer]')
      await workField.getByRole('button').first().press('ArrowDown')
      const workMenu = page.getByRole('menu', { name: '绑定的其他电脑', exact: true })
      await workMenu.getByRole('menuitemradio', { name: new RegExp(bName, 'u'), checked: true }).waitFor()
      await workMenu.getByRole('menuitemradio', { name: '这台 Mac', exact: true }).click()
      await expect.poll(binding).toBeUndefined()
      await workField.waitFor({ state: 'detached' })
      await conversationInput(page).waitFor()
      await page.getByText('保留负责人的本机聊天', { exact: true }).filter({ visible: true }).first().waitFor()
      await page.getByRole('radio', { name: '项目与代码', exact: true }).filter({ visible: true }).first().click()

      // 返回这台 Mac in the menu bar brings this Mac back, and has nothing to do once it is in front.
      const returnEnabled = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('return-to-mac')!.enabled)
      await bRow.click()
      await onStage(bName)
      await expect.poll(returnEnabled).toBe(true)
      await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('return-to-mac')!.click())
      await backOnMac()
      await expect.poll(returnEnabled).toBe(false)

      // Filtering both lists leaves the stage alone. The global start action deliberately follows the filter.
      // Returning from a Code session keeps the local Code list. Start the filter check in Agent.
      await inAgents.click()
      await remoteAgent.waitFor()
      await chatsSection
        .locator('[data-agent-id="' + chief.id + '"]')
        .first()
        .waitFor()
      await focusRemote.click()
      expect(await onMac()).toBe(true)
      expect(await inAgents.getAttribute('aria-checked')).toBe('true')
      await remoteAgent.waitFor()
      expect(await chatsSection.locator('[data-agent-id="' + chief.id + '"]').count()).toBe(0)
      expect(await onMac()).toBe(true)
      await page.getByRole('radio', { name: '项目与代码', exact: true }).click()
      await bRow.waitFor()
      expect(await bShelf.locator('.device-head').count()).toBe(0)
      expect(await page.locator('[data-task-id="' + aSession.sessionId + '"]').count()).toBe(0)
      const remoteProject = bShelf.locator('[data-other-project="' + bProject.id + '"]')
      const disclosure = remoteProject.locator('.project-fold')
      await disclosure.click()
      await bRow.waitFor({ state: 'hidden' })
      expect(await onMac()).toBe(true)
      await disclosure.click()
      await bRow.waitFor()
      await remoteProject.locator('.project-open').click({ button: 'right' })
      await page.getByRole('menuitem', { name: '置顶项目', exact: true }).click()
      const pinnedProject = page.locator('[data-pinned-host="' + b.host.hostId + '"]').filter({ hasText: '乙方项目' })
      await pinnedProject.waitFor()
      await bRow.click({ button: 'right' })
      await page.getByRole('menuitem', { name: '置顶会话', exact: true }).click()
      const pinnedSession = page.locator('[data-pinned-host="' + b.host.hostId + '"]').filter({ hasText: bSession.title })
      await pinnedSession.waitFor()
      // A remote row reuses the local project shortcut, with no write to the remote session.
      const pinSession = bRow.locator('..').locator('.session-item-pin')
      await bRow.hover()
      await pinSession.click()
      await pinnedSession.waitFor({ state: 'detached' })
      await bRow.hover()
      await pinSession.click()
      await pinnedSession.waitFor()
      await shot('projects-focused--light--1440')
      await page.locator('#session-navigation').getByRole('button', { name: '新建会话', exact: true }).first().click()
      await onStage(bName)
      await startHome.waitFor()
      await allComputers.click()
      await page
        .locator('[data-task-id="' + aSession.sessionId + '"]')
        .first()
        .click()
      await backOnMac()
      await pinnedProject.locator('.project-child').click()
      await onStage(bName)
      const remoteWorkspace = page.locator('.project-workspace:visible')
      await remoteWorkspace.waitFor()
      const settledGroup = remoteWorkspace.locator('.pj-group[data-group="done"] .pj-group-label[aria-expanded="false"]')
      await remoteWorkspace.locator('.pj-group-label').first().waitFor()
      if (await settledGroup.isVisible()) await settledGroup.click()
      await remoteWorkspace.getByText(bSession.title, { exact: true }).first().waitFor()
      await expect.poll(() => remoteProject.locator('.project-open').getAttribute('aria-current')).toBe('page')
      expect(
        await page
          .getByText(bName + ' 的 Agent 已不可见', { exact: true })
          .filter({ visible: true })
          .count(),
      ).toBe(0)
      await shot('project-remote--light--1440')
      await pinnedSession.locator('.project-child').click()
      await conversationInput(page).waitFor()
      await expect.poll(() => bRow.getAttribute('aria-current')).toBe('page')
      await page
        .locator('[data-task-id="' + aSession.sessionId + '"]')
        .first()
        .click()
      await backOnMac()
      await theme('light')
      await pinnedSession.waitFor()
      await pinnedProject.waitFor()

      await focusLocalWorkbench()
      const beforeProjectSearch = searchCount()
      await page.keyboard.press('Meta+k')
      await page.getByRole('option', { name: '搜索其他电脑', exact: true }).click()
      await palette.getByRole('searchbox').fill('乙方项目')
      const workspaceResult = palette.getByRole('option', { name: '乙方项目', exact: true })
      await workspaceResult.waitFor()
      expect(await workspaceResult.getAttribute('aria-description')).toBe(bName + ' · 打开项目工作台')
      await palette.getByRole('option', { name: '在「乙方项目」中新建会话', exact: true }).waitFor()
      await shot('project-remote-search')
      await workspaceResult.click()
      await onStage(bName)
      await remoteWorkspace.waitFor()
      await expect.poll(() => remoteProject.locator('.project-open').getAttribute('aria-current')).toBe('page')
      expect(searchCount()).toBe(beforeProjectSearch)
      await focusLocalWorkbench()
      await page.keyboard.press('Meta+k')
      const rootPalette = page.getByRole('dialog', { name: '命令面板', exact: true })
      const field = rootPalette.getByRole('searchbox')
      await field.fill('当前会话')
      expect(await rootPalette.getByRole('option', { name: /当前会话/u }).count()).toBe(0)
      await field.fill('甲方项目')
      await rootPalette.getByRole('group', { name: '项目', exact: true }).getByRole('option', { name: '甲方项目', exact: true }).click()
      await backOnMac()
      await page.locator('.project-workspace:visible').getByRole('heading', { name: '甲方项目' }).waitFor()

      // B stops while it is on stage: its rows stay, grey, marked 不是实时, with no status word; unified Settings shows
      // offline gate instead of falling back.
      await bRow.click()
      await onStage(bName)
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
      await shot('unified-list-offline--light--1440')
      await pinnedProject
        .getByText(/离线/u)
        .first()
        .waitFor()
      await focusRemote.click()
      await page.locator('#session-navigation').getByRole('button', { name: '新建会话', exact: true }).first().click()
      expect(await onMac()).toBe(false)
      await allComputers.click()
      // Opened over B, Settings is on B, and closing it leaves the person where they were.
      await openEntry(page, '设置')
      await openSection(settings, '项目')
      await settings.locator('.settings-host-gate').waitFor({ timeout: 10_000 })
      expect(await settings.locator('.settings-host-bar [aria-pressed="true"]').textContent()).toContain(bName)
      expect(await settings.getByText('甲方项目', { exact: true }).count()).toBe(0)
      await shot('unified-settings-offline-gate--light--1440')
      await page.getByTestId('close-settings').click()
      await settings.waitFor({ state: 'detached' })
      await onStage(bName)
      expect(await onMac()).toBe(false)
    } catch (error) {
      await application
        ?.windows()[0]
        ?.screenshot({ path: join(SHOTS, 'failure.png') })
        .catch(() => {})
      throw error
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
