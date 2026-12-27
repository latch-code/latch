import type { ElectronApplication, Frame, Locator, Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { PluginPackageDetail, WorkItemAnswer } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { makeTestTls } from '@latch-code/testkit'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSessions } from './helpers/layout.ts'
import { freePort, openPairedDesktop } from './helpers/paired-computers.ts'

const SHOTS = process.env.LATCH_SHOTS_DIR ?? 'test-results/multi-host-return'
const FENCE = '`'.repeat(3)
/** Counts its presses in memory: a frame made again starts at 0. */
const COUNTER = `<!doctype html><html><body><button id="step">0</button><script>let n=0;const step=document.getElementById('step');step.onclick=()=>{step.textContent=String(++n)}</script></body></html>`
const PAGE = `
const { createElement: h, useState } = globalThis.__latchModules.react
const { defineApp } = globalThis.__latchModules['@latch-code/app-sdk']
function Page() {
  const [count, setCount] = useState(0)
  return h('button', { id: 'step', onClick: () => setCount(count + 1) }, String(count))
}
export default defineApp({ page: Page })
`

const answers = (id: string, text: string): HarnessPlugin => ({
  id,
  name: id,
  version: '1',
  description: 'A local model with one answer.',
  activate(context) {
    context.registerProvider({
      id,
      name: id,
      model: 'fixture',
      async *stream() {
        yield { type: 'text', text }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
})
const DRAWN = [
  '看看这些：',
  '',
  `${FENCE}latch-widget`,
  JSON.stringify({ title: '计数', summary: '一个计数器', html: COUNTER }),
  FENCE,
  '',
  `${FENCE}mermaid`,
  'graph TD',
  '  A --> B',
  FENCE,
].join('\n')

/** The messages both Hosts were sent, and a way to lose the answer to the next one: the Host did the work, the socket breaks. */
function watchMessages() {
  const sent: Array<{ where: string; text: string }> = []
  let lose: string | undefined
  const emit = Server.prototype.emit
  Server.prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
    const req = args[0] as IncomingMessage
    if (event === 'request' && req.method === 'POST' && /^\/link\/api\/tasks\/[^/]+\/prompt$/u.test(req.url ?? '')) {
      const address = this.address()
      const entry = { where: address !== null && typeof address === 'object' ? String(address.port) : 'socket', text: '' }
      sent.push(entry)
      const push = req.push.bind(req)
      req.push = (chunk: unknown, encoding?: BufferEncoding) => {
        if (chunk) entry.text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        return push(chunk, encoding)
      }
      if (lose === entry.where) {
        lose = undefined
        const res = args[1] as ServerResponse
        res.writeHead = (() => res) as typeof res.writeHead
        res.write = (() => true) as typeof res.write
        res.end = (() => {
          req.socket.destroy()
          return res
        }) as typeof res.end
      }
    }
    return Reflect.apply(emit, this, [event, ...args]) as boolean
  } as typeof Server.prototype.emit
  return {
    sent,
    loseNext: (where: string) => {
      lose = where
    },
    stop: () => {
      Server.prototype.emit = emit
    },
  }
}

/** The counter inside a frame. A frame in a process of its own takes the pointer only once it is painted: a press before that lands on the page around it. */
const stepIn = async (iframe: Locator): Promise<Locator> => {
  await iframe.waitFor()
  let frame: Frame | null = null
  await expect.poll(async () => (frame = (await (await iframe.elementHandle())?.contentFrame()) ?? null) !== null).toBe(true)
  const step = frame!.locator('#step')
  await step.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  return step
}
/** One press more, and the count it must come to: a frame made again would start over. */
const press = async (step: Locator, count: number): Promise<void> => {
  await step.click()
  await expect.poll(() => step.textContent()).toBe(String(count))
}
const topOf = (element: Locator): Promise<number> => element.evaluate(node => Math.round(node.getBoundingClientRect().top))
/**
 * Where an element stood in each frame painted in the second after it shows, each place once. Read by an observer made
 * in that frame: it runs after the page's own, which put the reading position right before the paint.
 */
const paintedTops = (selector: string): Promise<number[]> =>
  new Promise(done => {
    const tops = new Set<number>()
    let until = Infinity
    const frame = (now: number) => {
      if (now > until) {
        done([...tops])
        return
      }
      const observer = new ResizeObserver(() => {
        observer.disconnect()
        const element = document.querySelector(selector)
        if (!element?.checkVisibility()) return
        until = Math.min(until, now + 1_000)
        tops.add(Math.round(element.getBoundingClientRect().top))
      })
      observer.observe(document.documentElement)
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  })

describe.skipIf(process.platform !== 'darwin' || latchEnv(process.env, 'ELECTRON_E2E') !== '1')('back from another computer', () => {
  it('finds what runs in frames, a plugin’s page and an answer still open as they were', async () => {
    const messages = watchMessages()
    const directory = await mkdtemp(join(tmpdir(), 'latch-electron-return-'))
    const tls = await makeTestTls(join(directory, 'tls'))
    const port = await freePort()
    const a = await startTestHost({ hostName: 'studio-alpha', plugins: [answers('drawn-fixture', DRAWN)] })
    const b = await startTestHost({
      hostName: 'build-bravo',
      plugins: [answers('plain-fixture', '好了。')],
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
    let page: Page | undefined
    try {
      const start = async (host: TestHost, prompt: string, providerId: string) => {
        const { sessionId } = await host.host.bridge.createTask({
          prompt,
          requestId: randomUUID(),
          mode: 'chat',
          model: { providerId, model: 'fixture' },
        })
        await vi.waitFor(async () => expect((await host.host.bridge.detail(sessionId)).summary.status).not.toBe('running'), {
          timeout: 20_000,
        })
        return sessionId
      }
      const drawn = await start(a, '画一个计数器', 'drawn-fixture')
      const plain = await start(b, '检查部署', 'plain-fixture')
      const owner = await a.enroll({ listener: 'unix' })
      const { package: draft } = await owner.json<{ package: PluginPackageDetail }>('plugin-packages', {
        body: {
          requestId: randomUUID(),
          bundle: {
            manifest: {
              formatVersion: 2,
              id: 'counter-page',
              name: '计数页',
              version: '1.0.0',
              description: '',
              requires: { appSdk: '^1' },
              apps: [
                { id: 'main', title: '计数页', entry: 'page.js', dataVersion: 1, capabilities: { 'tasks.read': true } },
                { id: 'side', title: '计数面板', entry: 'page.js', placement: 'panel', dataVersion: 1, capabilities: {} },
              ],
            },
            files: [{ path: 'page.js', content: PAGE }],
          },
        },
      })
      const applied = await owner.confirmed('plugin-packages/counter-page/apply', {
        body: { requestId: randomUUID(), revision: draft.revision },
      })
      expect(applied.status).toBe(200)
      const builder = await b.enroll({ scopes: ['view', 'run'] })
      const { item } = await builder.json<WorkItemAnswer>('work/items', { body: { requestId: randomUUID(), title: '核对部署结果' } })
      await builder.json<WorkItemAnswer>(`work/items/${item.id}/sessions`, { body: { sessionId: plain } })

      const desktop = await openPairedDesktop({
        directory,
        ca: tls.ca,
        mac: a,
        other: b,
        scopes: ['view', 'run', 'approve:standard', 'approve:elevated'],
      })
      application = desktop.app
      page = desktop.page
      const shell = page
      await mkdir(SHOTS, { recursive: true })
      await openSessions(shell)
      const mac = shell.locator('.app-shell:not([data-embedded-stage])')
      const other = shell.locator('.app-shell[data-embedded-stage]')
      const macRow = shell.locator(`[data-task-id="${drawn}"]`).first()
      const otherRow = shell.locator(`[data-other-task="${plain}"]`)
      const leave = async () => {
        await otherRow.click()
        await other.getByRole('textbox', { name: '继续对话', exact: true }).waitFor()
      }
      const computers = shell.getByRole('dialog', { name: '电脑', exact: true })
      const go = async (hostId: string) => {
        // The list's head names the computer in one place, the head of a session or the status bar in another.
        await shell.locator('.sidebar-host-menu, .head-computer').filter({ visible: true }).first().click()
        await computers.locator(`[data-computer-row="${hostId}"] button.computer-pop-other`).click()
        await computers.waitFor({ state: 'hidden' })
      }

      // Left before its frames had drawn anything: they draw on the way back.
      await macRow.click()
      const widget = mac.locator('.transcript iframe[title="计数"]')
      const picture = mac.locator('.transcript .diagram-sheet img')
      await widget.waitFor({ state: 'attached' })
      await leave()
      await macRow.click()
      await picture.waitFor()
      const step = await stepIn(widget)
      await press(step, 1)
      await press(step, 2)
      await shell.screenshot({ path: join(SHOTS, 'widget-before.png'), animations: 'disabled' })

      // Nothing asleep, nothing drawn again, nothing out of its place in any frame of the way back.
      const top = await topOf(widget)
      await leave()
      await shell.waitForTimeout(1_000)
      const tops = shell.evaluate(paintedTops, '.app-shell:not([data-embedded-stage]) .transcript iframe[title="计数"]')
      await macRow.click()
      expect(await tops).toEqual([top])
      expect(await picture.isVisible()).toBe(true)
      await press(await stepIn(widget), 3)
      expect(await mac.locator('.transcript').innerText()).not.toContain('已休眠')
      await shell.screenshot({ path: join(SHOTS, 'widget-after.png'), animations: 'disabled' })

      // A fresh conversation starts with its side panel closed.
      const toggle = mac.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true })
      if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
      await expect.poll(() => toggle.getAttribute('aria-pressed')).toBe('true')
      // A plugin's page beside the conversation runs on too.
      await mac.getByRole('button', { name: '打开面板', exact: true }).filter({ visible: true }).click()
      await shell.getByRole('menu', { name: '打开面板', exact: true }).getByRole('menuitem', { name: '计数面板' }).click()
      const panel = mac.locator('.session-panel-app:not([hidden]) iframe.app-frame')
      await press(await stepIn(panel), 1)
      await press(await stepIn(panel), 2)
      await leave()
      await go(a.host.hostId)
      await press(await stepIn(panel), 3)
      await shell.screenshot({ path: join(SHOTS, 'panel-after.png'), animations: 'disabled' })

      // 应用 gives way to the other computer, and shows again when this Mac is asked for by its name.
      await shell.getByRole('navigation', { name: '主导航', exact: true }).getByRole('button', { name: '应用', exact: true }).click()
      await shell.locator('.sidebar-apps').getByRole('button', { name: '计数页' }).click()
      const plugin = mac.locator('iframe.app-frame[title="计数页"]')
      await press(await stepIn(plugin), 1)
      await press(await stepIn(plugin), 2)
      await go(b.host.hostId)
      await plugin.waitFor({ state: 'detached' })
      await go(a.host.hostId)
      await press(await stepIn(plugin), 1)
      await shell.screenshot({ path: join(SHOTS, 'plugin-after.png'), animations: 'disabled' })

      // The other computer's own 待办 opens in its session's place, and is still open after a visit here.
      await go(b.host.hostId)
      const itemPage = other.locator('.item-page')
      await other.locator('.topbar-item').click()
      await itemPage.getByText('核对部署结果').first().waitFor()
      await shell.screenshot({ path: join(SHOTS, 'item-page.png'), animations: 'disabled' })
      await go(a.host.hostId)
      await itemPage.waitFor({ state: 'hidden' })
      await go(b.host.hostId)
      await itemPage.waitFor()
      await itemPage.getByRole('button', { name: '对话', exact: true }).click()
      await itemPage.waitFor({ state: 'detached' })

      // A message to the other computer whose answer is lost, and this Mac in front at once: it went there once, and
      // coming back finds it there.
      const text = '丢了回执的消息'
      messages.loseNext(String(port))
      const composer = other.locator('.workspace form.composer')
      await composer.getByRole('textbox').fill(text)
      await composer.getByRole('button', { name: '发送', exact: true }).click()
      await macRow.click()
      await widget.waitFor()
      await shell.waitForTimeout(500)
      await leave()
      await other.locator('.sending-message-status[data-state="unknown"]').waitFor({ state: 'detached' })
      await expect.poll(() => other.locator('.message-user', { hasText: text }).count()).toBe(1)
      expect(messages.sent.filter(item => item.text.includes(text)).map(item => item.where)).toEqual([String(port)])
      await shell.screenshot({ path: join(SHOTS, 'message-after.png'), animations: 'disabled' })
    } catch (error) {
      await page?.screenshot({ path: join(SHOTS, 'failure.png') }).catch(() => {})
      throw error
    } finally {
      messages.stop()
      await application?.close().catch(() => {})
      await a.close()
      await b.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 180_000)
})
