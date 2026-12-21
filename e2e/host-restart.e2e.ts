import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { chromium, type Browser } from '@playwright/test'
import { describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSession } from './helpers/layout.ts'

const SLOW = { timeout: 30_000 }
/** More than the 10 turns of the newest page, so the reader sits in an older one when the Host goes. */
const TURNS = 14

interface RestartProbe {
  skeleton: boolean
  emptied: boolean
  states: Array<{ at: number; connection: string | null }>
}
declare global {
  interface Window {
    restartProbe: RestartProbe
  }
}

describe('a Host restarting under an open session', () => {
  it('keeps the transcript and the reader’s place, reconnects, and shows the run as the new Host reports it', async () => {
    const first = await startTestHost({ hostName: 'restart-mini' })
    let second: TestHost | undefined
    let browser: Browser | undefined
    try {
      // The browser connects first: the Host refuses new devices while a run like the one below is under way.
      browser = await chromium.launch(browserLaunchOptions())
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', locale: 'zh-CN' })
      page.setDefaultTimeout(20_000)
      await enrollBrowser(page, first, { name: '重启测试' })
      const owner = await first.enroll({ listener: 'unix' })
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT] },
          })
        ).status,
      ).toBe(201)
      const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: 'echo turn 1', requestId: randomUUID(), mode: 'agent', harnessId: 'fake', workspaceId: 'default' },
      })
      const status = async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status
      await expect.poll(status, SLOW).toBe('idle')
      for (let turn = 2; turn <= TURNS; turn++) {
        await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: `echo turn ${turn}`, requestId: randomUUID() } })
        await expect.poll(status, SLOW).toBe('idle')
      }
      // A run under way when the Host goes.
      await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: 'hang', requestId: randomUUID() } })
      await expect.poll(status, SLOW).toBe('running')

      await openSession(page, sessionId)
      const transcript = page.locator('.transcript')
      await page.locator('.transcript-content').getByText('working').first().waitFor()

      // Up into the older page the Host reads on demand, as a reader would.
      const box = (await transcript.boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
      for (let step = 0; step < 60; step++) {
        await page.mouse.wheel(0, -900)
        if ((await page.locator('.transcript-content').getByText('echo: echo turn 2', { exact: true }).count()) > 0) break
        await page.waitForTimeout(100)
      }
      await page.locator('.transcript-content').getByText('echo: echo turn 2', { exact: true }).waitFor()
      await page.mouse.wheel(0, 400)
      await page.waitForTimeout(300)
      const anchorOf = () =>
        page.evaluate(() => {
          const container = document.querySelector('.transcript')!
          const top = container.getBoundingClientRect().top
          for (const row of document.querySelectorAll<HTMLElement>('.transcript-content [data-message-id]')) {
            const rect = row.getBoundingClientRect()
            if (rect.height > 0 && rect.bottom > top) return { id: row.dataset.messageId!, offset: rect.top - top }
          }
          return null
        })
      const before = (await anchorOf())!
      expect(before).not.toBeNull()

      await page.evaluate(() => {
        const probe: RestartProbe = { skeleton: false, emptied: false, states: [] }
        window.restartProbe = probe
        const shell = document.querySelector('.app-shell')!
        new MutationObserver(() => {
          if (document.querySelector('.transcript-skeleton')) probe.skeleton = true
          if (!document.querySelector('.transcript-content [data-message-id]')) probe.emptied = true
        }).observe(document.body, { subtree: true, childList: true })
        new MutationObserver(() => {
          const connection = shell.getAttribute('data-connection')
          if (probe.states.at(-1)?.connection !== connection) probe.states.push({ at: performance.now(), connection })
        }).observe(shell, { attributes: true, attributeFilter: ['data-connection'] })
      })

      // The Host says it restarts and goes; the next one starts on the same data and address.
      expect((await first.raw('unix', 'api/host/state', { method: 'POST', body: { state: 'stopping', reason: 'restart' } })).status).toBe(
        200,
      )
      const hostId = first.host.hostId
      const instanceId = first.host.instanceId
      await first.host.close()
      await page.waitForFunction(() => window.restartProbe.states.some(state => state.connection !== 'connected'))
      second = await startTestHost({
        hostName: 'restart-mini',
        dataDir: first.dataDir,
        workspaceRoot: first.workspaceRoot,
        port: first.host.loopbackPort,
      })
      expect(second.host.hostId).toBe(hostId)
      expect(second.host.instanceId).not.toBe(instanceId)

      await page.waitForFunction(
        () => window.restartProbe.states.length > 1 && window.restartProbe.states.at(-1)?.connection === 'connected',
        undefined,
        SLOW,
      )
      await connected(page)
      // What the restarted Host says of the run, shown as it says it.
      const reader = await second.enroll({ listener: 'unix' })
      const detail = await reader.json<TaskDetail>(`tasks/${sessionId}`)
      expect(detail.summary.runEnd?.reason).toBe('host-stopped')
      await page
        .locator('.transcript-content')
        .getByText(/Latch 重启时中断/u)
        .first()
        .waitFor()

      const probe = await page.evaluate(() => window.restartProbe)
      expect(probe.skeleton).toBe(false)
      expect(probe.emptied).toBe(false)
      expect(await page.locator('.transcript-content[data-retained]').count()).toBe(0)
      const after = (await anchorOf())!
      expect(after.id).toBe(before.id)
      expect(Math.abs(after.offset - before.offset)).toBeLessThanOrEqual(4)
      const lost = probe.states.find(state => state.connection !== 'connected')!.at
      const back = probe.states.at(-1)!.at
      await mkdir('test-results', { recursive: true })
      await writeFile('test-results/host-restart-timing.json', JSON.stringify({ lostToConnectedMs: Math.round(back - lost) }))
      await page.screenshot({ path: 'test-results/host-restart-after.png', animations: 'disabled' })
    } finally {
      await browser?.close()
      await second?.close()
      await first.close().catch(() => {})
    }
  }, 180_000)
})
