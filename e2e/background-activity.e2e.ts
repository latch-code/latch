import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import type { DriverTaskSummary } from '@latch-code/protocol'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { openSession } from './helpers/layout.ts'

it.each([
  { subscription: 'ordinary invalidations', updates: false, reads: 6 },
  { subscription: 'activity updates', updates: true, reads: 0 },
])('updates three background runs while reading a fourth with $subscription', async ({ updates, reads }) => {
  const driver = 'background-activity'
  const epoch = Math.floor(Date.now() / 60_000) * 60_000
  let elapsed = 0
  const tick = () => new Date(epoch + ++elapsed * 100).toISOString()
  const tasks = new Map<string, DriverTaskSummary>()
  for (const id of ['reading', 'first', 'second', 'third']) tasks.set(id, { id, title: id, status: 'idle', updatedAt: tick() })
  let changed: ((id: string) => void) | undefined
  const host = await startTestHost({
    now: () => epoch + elapsed * 100,
    plugins: [
      {
        id: driver,
        name: driver,
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerHarness({
            id: driver,
            name: driver,
            version: '1',
            create: () => ({
              async start() {},
              async close() {},
              async listTasks() {
                return [...tasks.values()].map(task => structuredClone(task))
              },
              async taskSummary(id) {
                return structuredClone(tasks.get(id))
              },
              async detail(id) {
                const summary = tasks.get(id)
                if (!summary) throw new Error('Unknown fixture session')
                return { summary: structuredClone(summary), messages: [], liveText: '', approvals: [], cursor: 1 }
              },
              async createTask() {
                throw new Error('This fixture already has its sessions')
              },
              async prompt() {},
              async cancel() {},
              approvals() {
                return []
              },
              async decide() {
                return false
              },
              subscribe(listener) {
                changed = listener
                return () => {
                  changed = undefined
                }
              },
            }),
          })
        },
      },
    ],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    if (!updates) {
      await page.route('**/link/api/events*', route => {
        const url = new URL(route.request().url())
        url.searchParams.delete('activity')
        return route.continue({ url: url.href })
      })
    }
    await enrollBrowser(page, host)
    const otherIds = ['first', 'second', 'third']
    const changePhase = (id: string, activity: 'model' | 'tool') => {
      const task = tasks.get(id)!
      const at = tick()
      tasks.set(id, {
        ...task,
        status: 'running',
        updatedAt: at,
        runId: id,
        live: { runId: id, runStartedAt: task.live?.runStartedAt ?? at, activity, since: at, lastEventAt: at },
      })
      changed?.(id)
    }
    const row = (id: string) => page.locator(`#session-navigation [data-task-id="${id}"]`)
    for (const id of otherIds) changePhase(id, 'model')
    for (const id of otherIds) await expect.poll(() => row(id).textContent()).toContain('在等模型')
    // Open the reader after the runs started, with one authoritative listing for all three.
    await openSession(page, 'reading')
    await connected(page)

    const order = () =>
      page.locator('#session-navigation [data-task-id]').evaluateAll(rows => rows.map(element => element.getAttribute('data-task-id')))
    const before = await order()
    let snapshots = 0
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/link/api/snapshot') snapshots++
    })
    for (const phase of ['tool', 'model'] as const) {
      for (const id of otherIds) {
        changePhase(id, phase)
        await expect.poll(() => row(id).textContent()).toContain(phase === 'tool' ? '在用工具' : '在等模型')
        expect(await order()).toEqual(before)
      }
    }
    expect(snapshots).toBe(reads)
    expect(await row('reading').getAttribute('aria-current')).toBe('page')

    const finished = tasks.get('first')!
    tasks.set('first', { ...finished, title: '已完成的会话', status: 'idle', updatedAt: tick(), live: undefined })
    changed?.('first')
    await expect.poll(() => row('first').textContent()).toContain('已完成的会话')
    expect(snapshots).toBeGreaterThan(reads)
  } finally {
    await browser.close()
    await host.close()
  }
})
