import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { startTestHost } from './helpers/host.ts'
const require = createRequire(import.meta.url)
const {
  activeReadyIds,
  createAttentionReader,
  createNotifications,
  createNeedsYou,
  createReportingPage,
  createUnreadReady,
  watchNotificationEvents,
  validPreferences,
  readPreferences,
  writePreferences,
  handleNotificationRequests,
  attentionOf,
  sessionsOf,
  dockBadgeCount,
  waitingCount,
} = require('../src/notifications.cjs')
const { createLocale } = require('../src/locale.cjs')
const { summarizeForTray } = require('../src/tray.cjs')
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
describe('Host-authorized notifications', () => {
  it('waits for a queued preference write at close without publishing to a closed window', async () => {
    let release: () => void = () => {}
    const changed = vi.fn(),
      save = vi.fn(async () => {
        await new Promise<void>(done => {
          release = done
        })
      }),
      controller = createNotifications({
        snapshot: async () => undefined,
        focused: () => false,
        supported: () => true,
        show: vi.fn(),
        open: vi.fn(),
        save,
        changed,
      }),
      settled = vi.fn(),
      pending = controller.set({ completion: true, approval: true, title: false })
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    const closing = controller.close().then(settled)
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    release()
    await pending
    await closing
    expect(controller.view().consent).toBe('accepted')
    expect(changed).not.toHaveBeenCalled()
    expect(await controller.set({ completion: false, approval: false, title: false })).toBeUndefined()
    expect(save).toHaveBeenCalledTimes(1)
  })
  it('does not ask for opt-in or pretend to send notifications on an unsupported system', async () => {
    const task = { id: 'a', status: 'running' },
      show = vi.fn(),
      save = vi.fn()
    const controller = createNotifications({
      snapshot: async () => ({ tasks: [task], approvals: [] }),
      focused: () => false,
      supported: () => false,
      show,
      open: vi.fn(),
      save,
    })
    cleanup.push(() => controller.close())
    await controller.poll()
    task.status = 'failed'
    await controller.poll()
    expect(controller.view()).toMatchObject({ supported: false, consent: 'unasked' })
    expect(save).not.toHaveBeenCalled()
    expect(show).not.toHaveBeenCalled()
    controller.configure({ completion: true, approval: true, title: false })
    task.status = 'running'
    await controller.poll()
    task.status = 'idle'
    await controller.poll()
    expect(show).not.toHaveBeenCalled()
  })
  it('uses a fixed failure template, suppresses cancelled/interrupted and foreground events, and never duplicates a settled snapshot', async () => {
    let focused = false,
      time = 10_000
    const task = { id: 'a', title: 'Private fixture', status: 'running', runOutcome: undefined as string | undefined },
      show = vi.fn(),
      open = vi.fn()
    const controller = createNotifications({
      snapshot: async () => ({ tasks: [task], approvals: [] }),
      focused: () => focused,
      supported: () => true,
      show,
      open,
      now: () => time,
    })
    cleanup.push(() => controller.close())
    controller.configure({ completion: true, approval: true, title: false })
    await controller.poll()
    task.status = 'failed'
    task.runOutcome = 'failed'
    await controller.poll()
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ title: '执行失败', body: '一个会话失败了。' }))
    show.mock.calls[0]![0].onClick()
    expect(open).toHaveBeenCalledWith('a')
    for (const status of ['cancelled', 'interrupted']) {
      task.status = 'running'
      task.runOutcome = undefined
      await controller.poll()
      task.status = status
      task.runOutcome = status
      time += 10_000
      await controller.poll()
    }
    task.status = 'running'
    await controller.poll()
    task.status = 'idle'
    task.runOutcome = 'interrupted'
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
    task.status = 'running'
    task.runOutcome = undefined
    await controller.poll()
    focused = true
    task.status = 'failed'
    task.runOutcome = 'failed'
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
  })
  it("follows each Agent's switch for its topics and its scheduled runs, and leaves everything else on", async () => {
    let time = 10_000
    const agent = 'agt_00000000-0000-4000-8000-000000000001'
    const topic = { id: 'topic', status: 'running', agent: { customAgentId: agent } } as Record<string, unknown>
    const run = { id: 'run', status: 'running', automationId: 'auto_1' } as Record<string, unknown>
    const other = { id: 'other', status: 'running' } as Record<string, unknown>
    const snapshot = {
      tasks: [topic, run, other],
      approvals: [] as Array<Record<string, unknown>>,
      customAgents: [{ id: agent, notifications: { completed: false, failed: true, waiting: false } }],
      automations: [{ id: 'auto_1', customAgentId: agent }],
    }
    const show = vi.fn()
    const save = vi.fn()
    const controller = createNotifications({
      snapshot: async () => structuredClone(snapshot),
      focused: () => false,
      supported: () => true,
      show,
      open: vi.fn(),
      save,
      now: () => time,
    })
    cleanup.push(() => controller.close())
    await controller.poll()
    // Completed while 完成 is off for this Agent: no notification, and no first-time opt-in from it either.
    topic.status = 'idle'
    topic.runOutcome = 'completed'
    run.status = 'idle'
    run.runOutcome = 'completed'
    await controller.poll()
    expect(show).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(controller.view().consent).toBe('unasked')
    // Another session completes: as before.
    other.status = 'idle'
    other.runOutcome = 'completed'
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
    // 失败 is on; 需要你处理 is off for the Agent's approvals and questions.
    time += 20_000
    topic.status = 'running'
    run.status = 'running'
    run.runOutcome = undefined
    await controller.poll()
    topic.status = 'failed'
    topic.runOutcome = 'failed'
    snapshot.approvals.push({ id: 'ap', sessionId: 'run' })
    run.status = 'waiting-approval'
    run.pendingQuestions = 1
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(2)
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ body: '一个会话失败了。' }))
  })
  it('turns notifications on at the first real ending in the background and keeps a choice across restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-notification-consent-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    let focused = true
    const task = { id: 'a', title: 'Never publish this title', status: 'running' },
      changed = vi.fn(),
      show = vi.fn()
    const create = () =>
      createNotifications({
        snapshot: async () => ({ tasks: [task], approvals: [] }),
        focused: () => focused,
        supported: () => true,
        show,
        open: vi.fn(),
        changed,
        save: (value: unknown) => writePreferences(directory, value),
      })
    const controller = create()
    cleanup.push(() => controller.close())
    await controller.poll()
    task.status = 'idle'
    await controller.poll()
    expect(controller.view().consent).toBe('unasked')
    task.status = 'running'
    await controller.poll()
    focused = false
    task.status = 'failed'
    await controller.poll()
    expect(controller.view()).toMatchObject({ consent: 'accepted', completion: true, approval: true })
    expect(JSON.stringify(changed.mock.calls)).not.toContain(task.title)
    expect(show).toHaveBeenCalledTimes(1)
    show.mockClear()
    await controller.set({ completion: false, approval: false, title: false })
    expect(controller.view()).toMatchObject({ consent: 'accepted', completion: false, approval: false })
    const restarted = create()
    cleanup.push(() => restarted.close())
    restarted.configure(await readPreferences(directory))
    task.status = 'running'
    await restarted.poll()
    task.status = 'failed'
    await restarted.poll()
    expect(restarted.view()).toMatchObject({ consent: 'accepted', completion: false, approval: false })
    expect((await stat(join(directory, 'notifications.json'))).mode & 0o077).toBe(0)
  })
  it('serializes the first background ending and explicit settings, keeps failed writes invisible, and preserves the title choice on enable', async () => {
    const task = { id: 'a', status: 'running' },
      changed = vi.fn(),
      writes: unknown[] = [],
      show = vi.fn()
    let release: () => void = () => {}
    const save = vi.fn(async (value: unknown) => {
      writes.push(structuredClone(value))
    })
    save.mockImplementationOnce(async (value: unknown) => {
      writes.push(structuredClone(value))
      await new Promise<void>(done => {
        release = done
      })
    })
    const controller = createNotifications({
      snapshot: async () => ({ tasks: [task], approvals: [] }),
      focused: () => false,
      supported: () => true,
      show,
      open: vi.fn(),
      changed,
      save,
    })
    cleanup.push(() => controller.close())
    await controller.poll()
    task.status = 'idle'
    const polling = controller.poll()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    const off = controller.set({ completion: false, approval: false, title: false }),
      enable = controller.set({ completion: true, approval: true, title: true })
    expect(controller.view().consent).toBe('unasked')
    release()
    await polling
    await off
    await enable
    expect(controller.view()).toMatchObject({ consent: 'accepted', completion: true, approval: true, title: true })
    expect((writes.at(-1) as { consent: string }).consent).toBe('accepted')
    save.mockRejectedValueOnce(new Error('disk failed'))
    await expect(controller.set({ completion: false, approval: false, title: true })).rejects.toThrow('disk failed')
    expect(controller.view()).toMatchObject({ consent: 'accepted', completion: true, approval: true })
    await controller.set({ completion: false, approval: false, title: true })
    expect(controller.view()).toMatchObject({ consent: 'accepted', completion: false, approval: false, title: true })
    expect(show).toHaveBeenCalledTimes(1)
  })
  it('migrates legacy preferences and refuses invalid or untrusted IPC without accepting notification text', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'latch-notification-legacy-'))
    cleanup.push(() => rm(directory, { recursive: true, force: true }))
    await writeFile(join(directory, 'notifications.json'), JSON.stringify({ completion: true, approval: false, title: false }))
    expect(await readPreferences(directory)).toMatchObject({
      version: 1,
      consent: 'accepted',
      preferences: { completion: true, approval: false, title: false },
    })
    const controller = createNotifications({
      snapshot: async () => undefined,
      focused: () => false,
      supported: () => true,
      show: vi.fn(),
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    controller.configure(await readPreferences(directory))
    const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>()
    handleNotificationRequests({
      ipcMain: { handle: (channel: string, handler: (event: unknown, input?: unknown) => unknown) => handlers.set(channel, handler) },
      trusted: (event: unknown) => event === 'top-frame',
      controller,
    })
    const set = handlers.get('latch:notifications:set')!
    expect(await set('child-frame', { completion: true, approval: true, title: false })).toBeUndefined()
    expect(await set('top-frame', Object.create({ completion: true, approval: true, title: true }))).toBeUndefined()
    expect(await set('top-frame', { completion: true, approval: true, title: false, sessionId: 'forged' })).toBeUndefined()
    expect(await set('top-frame', { completion: true, approval: true, title: false })).toMatchObject({
      completion: true,
      approval: true,
      title: false,
      consent: 'accepted',
    })
    expect(handlers.get('latch:notifications:get')!('child-frame')).toBeUndefined()
  })
  it('takes the bell’s count for the Dock from this Mac’s page only, as a bounded number', () => {
    const controller = createNotifications({
      snapshot: async () => undefined,
      focused: () => true,
      supported: () => true,
      show: vi.fn(),
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    const listeners = new Map<string, (event: { sender: string }, ids?: unknown, listed?: unknown) => void>()
    const onUnread = vi.fn()
    handleNotificationRequests({
      ipcMain: {
        handle: vi.fn(),
        on: (channel: string, listener: (event: { sender: string }, ids?: unknown, listed?: unknown) => void) =>
          listeners.set(channel, listener),
      },
      trusted: (event: { sender: string }) => event.sender === 'local',
      controller,
      onUnread,
    })
    const report = listeners.get('latch:notifications:unread')!
    report({ sender: 'h-other' }, ['rdy:a'])
    expect(onUnread).not.toHaveBeenCalled()
    report({ sender: 'local' }, ['rdy:a', 'rdy:a', 7, '', 'x'.repeat(321), { toString: () => 'rdy:b' }, 'rdy:c'])
    expect(onUnread).toHaveBeenLastCalledWith('local', ['rdy:a', 'rdy:c'], [])
    report({ sender: 'local' }, ['rdy:a', 'rdy:c'], ['rdy:c', 7])
    expect(onUnread).toHaveBeenLastCalledWith('local', ['rdy:a', 'rdy:c'], ['rdy:c'])
    // A page of an earlier version names none, and what is no list says nothing.
    report({ sender: 'local' }, ['rdy:a'], 'rdy:a')
    expect(onUnread).toHaveBeenLastCalledWith('local', ['rdy:a'], [])
    report(
      { sender: 'local' },
      Array.from({ length: 2000 }, (_, at) => `rdy:${at}`),
    )
    expect(onUnread.mock.lastCall![1]).toHaveLength(500)
    // Anything but a list is not a report.
    onUnread.mockClear()
    for (const forged of [3, 'rdy:a', null, undefined, { length: 1, 0: 'rdy:a' }]) report({ sender: 'local' }, forged)
    expect(onUnread).not.toHaveBeenCalled()
  })

  it('shows the page’s own number of 需要你 while a page is open, and falls back to main’s without one', () => {
    const listeners = new Map<string, (event: { sender: string }, value?: unknown) => void>()
    const onNeedsYou = vi.fn()
    handleNotificationRequests({
      ipcMain: {
        handle: vi.fn(),
        on: (channel: string, listener: (event: { sender: string }, value?: unknown) => void) => listeners.set(channel, listener),
      },
      trusted: (event: { sender: string }) => event.sender === 'local',
      controller: {},
      onNeedsYou,
    })
    const report = listeners.get('latch:notifications:needs-you')!
    report({ sender: 'h-other' }, { here: 1, elsewhere: 0 })
    for (const forged of [
      undefined,
      null,
      3,
      '3',
      [1, 2],
      { here: 1 },
      { here: -1, elsewhere: 0 },
      { here: 1.5, elsewhere: 0 },
      { here: '1', elsewhere: 0 },
      { here: Number.NaN, elsewhere: 0 },
    ])
      report({ sender: 'local' }, forged)
    expect(onNeedsYou).not.toHaveBeenCalled()
    report({ sender: 'local' }, { here: 2, elsewhere: 1, title: 'never read' })
    expect(onNeedsYou).toHaveBeenLastCalledWith('local', 2, 1)
    report({ sender: 'local' }, { here: 1e9, elsewhere: 0 })
    expect(onNeedsYou).toHaveBeenLastCalledWith('local', 9999, 0)

    const needs = createNeedsYou()
    // No window yet: main's own count is all there is.
    expect([needs.reported(), needs.count(4)]).toEqual([undefined, 4])
    needs.report(2, 1)
    expect([needs.reported(), needs.count(4)]).toEqual([3, 3])
    needs.report(0, 0)
    expect([needs.reported(), needs.count(4)]).toEqual([0, 0])
    // A stopped Host answers nobody: its part goes, the other computers' stays.
    needs.report(2, 1)
    needs.setOffline(true)
    expect(needs.count(4)).toBe(1)
    needs.setOffline(false)
    expect(needs.count(4)).toBe(3)
    needs.leave()
    expect([needs.reported(), needs.count(4)]).toEqual([undefined, 4])
  })

  it('lets go of the page’s numbers when it leaves, loads another document or loses its process', () => {
    const page = () => Object.assign(new EventEmitter(), { id: 'page' })
    const left = vi.fn()
    const pages = createReportingPage(left)
    const first = page()
    pages.follow(first)
    pages.follow(first)
    expect([first.listenerCount('did-navigate'), first.listenerCount('render-process-gone'), first.listenerCount('destroyed')]).toEqual([
      1, 1, 1,
    ])
    // A jump inside the document leaves the workbench where it is.
    first.emit('did-navigate-in-page')
    expect(left).not.toHaveBeenCalled()
    for (const [turn, event] of ['did-navigate', 'render-process-gone', 'destroyed'].entries()) {
      first.emit(event)
      expect(left, event).toHaveBeenCalledTimes(turn + 1)
      // Nothing is left behind on the window, and the next report follows it again.
      expect(first.eventNames().filter(name => first.listenerCount(name))).toEqual([])
      first.emit('did-navigate')
      expect(left, event).toHaveBeenCalledTimes(turn + 1)
      pages.follow(first)
    }
    // Only the page whose numbers stand can take them back.
    const second = page()
    pages.leave(second)
    expect(left).toHaveBeenCalledTimes(3)
    pages.follow(second)
    first.emit('destroyed')
    pages.leave(first)
    expect(left).toHaveBeenCalledTimes(3)
    pages.leave(second)
    pages.leave(second)
    expect(left).toHaveBeenCalledTimes(4)
  })

  it('hears that the workbench left only from this Mac’s own page, and nothing with it', () => {
    const listeners = new Map<string, (event: { sender: string }, value?: unknown) => void>()
    const onLeave = vi.fn()
    handleNotificationRequests({
      ipcMain: {
        handle: vi.fn(),
        on: (channel: string, listener: (event: { sender: string }, value?: unknown) => void) => listeners.set(channel, listener),
      },
      trusted: (event: { sender: string }) => event.sender === 'local',
      controller: {},
      onLeave,
    })
    const leave = listeners.get('latch:notifications:leave')!
    leave({ sender: 'h-other' })
    expect(onLeave).not.toHaveBeenCalled()
    leave({ sender: 'local' }, { here: 9, elsewhere: 9 })
    expect(onLeave).toHaveBeenCalledExactlyOnceWith('local')
  })

  it('counts finished sessions nobody read, with a page and without one', () => {
    const feed = (...activeIds: string[]) => ({ notifications: { sequence: 1, activeIds, items: [] } })
    expect(activeReadyIds(feed('rdy:a', 'apr:b', 'prf:c', 'fal:d', 'x'.repeat(400)))).toEqual(['rdy:a', 'prf:c'])
    expect(activeReadyIds({ notifications: { activeIds: 'rdy:a' } })).toEqual([])
    expect(activeReadyIds(undefined)).toEqual([])

    // Opened at login, no window: what had finished before is not counted, what finishes from now on is.
    const unread = createUnreadReady()
    unread.observe(['rdy:old'])
    expect(unread.count()).toBe(0)
    unread.observe(['rdy:old', 'rdy:new'])
    expect(unread.count()).toBe(1)
    // The window opens: the page knows what was read on it, and its list is the count.
    unread.report(['rdy:old', 'rdy:new'])
    expect(unread.count()).toBe(2)
    unread.report(['rdy:new'])
    unread.observe(['rdy:old', 'rdy:new', 'rdy:later'])
    expect(unread.count()).toBe(1)
    // The window closes: its last list stays, later ones add to it, and the session going on elsewhere withdraws one.
    unread.report(['rdy:new', 'rdy:later'])
    unread.leave()
    expect(unread.count()).toBe(2)
    unread.observe(['rdy:old', 'rdy:later', 'rdy:third'])
    expect(unread.count()).toBe(2)
    // A stopped Host leaves no number; the next snapshot brings it back.
    unread.offline()
    expect(unread.count()).toBe(0)
    unread.observe(['rdy:later', 'rdy:third'])
    expect(unread.count()).toBe(2)
    // What the page's 「需要你」 list already holds counts there, and here again once the page is gone.
    unread.report(['rdy:later', 'rdy:third'], ['rdy:third', 'rdy:elsewhere'])
    expect(unread.count()).toBe(1)
    unread.leave()
    expect(unread.count()).toBe(2)
  })
  it('sends a test notification with fixed words and opens system settings only after a real press in the top frame', async () => {
    const show = vi.fn((_options: { title: string; body: string }) => ({ close: vi.fn() }))
    let supported = true
    const controller = createNotifications({
      snapshot: async () => undefined,
      focused: () => true,
      supported: () => supported,
      show,
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    const handlers = new Map<string, (event: unknown, input?: unknown) => unknown>()
    const pressed = new Set(['press'])
    const openSettings = vi.fn(async () => true)
    handleNotificationRequests({
      ipcMain: { handle: (channel: string, handler: (event: unknown, input?: unknown) => unknown) => handlers.set(channel, handler) },
      trusted: (event: unknown) => event !== 'child-frame',
      controller,
      gesture: (event: unknown) => pressed.delete(event as string),
      openSettings,
    })
    const test = handlers.get('latch:notifications:test')!
    expect(await test('child-frame', { title: 'forged', body: 'forged' })).toBe(false)
    expect(await test('no-press')).toBe(false)
    expect(show).not.toHaveBeenCalled()
    expect(await test('press', { title: 'forged', body: 'forged' })).toBe(true)
    expect(show).toHaveBeenCalledTimes(1)
    expect(show.mock.calls[0]![0]).toMatchObject({ title: 'Latch', body: '这是一条测试通知。' })
    expect((show.mock.calls[0]![0] as { silent?: boolean }).silent).toBeUndefined()
    // The test notification honors the sound preference too.
    await controller.set({ completion: true, failure: true, approval: true, title: false, sound: false })
    pressed.add('press')
    expect(await test('press')).toBe(true)
    expect(show).toHaveBeenCalledTimes(2)
    expect(show.mock.calls[1]![0]).toMatchObject({ title: 'Latch', body: '这是一条测试通知。', silent: true })
    // The press is spent once.
    expect(await test('press')).toBe(false)
    supported = false
    pressed.add('press')
    expect(await test('press')).toBe(false)
    const open = handlers.get('latch:notifications:open-settings')!
    expect(await open('child-frame')).toBe(false)
    expect(await open('no-press')).toBe(false)
    expect(openSettings).not.toHaveBeenCalled()
    pressed.add('press')
    expect(await open('press')).toBe(true)
    expect(openSettings).toHaveBeenCalledTimes(1)
  })
  it('exposes only finite state/choice values through the real preload and retains the old session-click subscription', async () => {
    const state = { completion: false, approval: false, title: false, supported: true, consent: 'unasked' },
      invoke = vi.fn(async () => state),
      send = vi.fn()
    const listeners = new Map<string, (event: unknown, value: unknown) => void>()
    let shell:
      | {
          notifications: {
            get: () => Promise<unknown>
            set: (input: unknown) => Promise<unknown>
            needsYou: (here: unknown, elsewhere: unknown) => void
            unread: (ids: unknown, listed?: unknown) => void
            leave: (value?: unknown) => void
            subscribeState: (listener: (value: unknown) => void) => () => void
            subscribe: (listener: (value: unknown) => void) => () => void
            subscribeWorkItem: (listener: (itemId: string, eventId?: string) => void) => () => void
            subscribeRoom: (listener: (roomId: string, targetId?: string, eventId?: string) => void) => () => void
          }
        }
      | undefined
    runInNewContext(await readFile('apps/desktop/src/preload.cjs', 'utf8'), {
      process: { platform: 'darwin' },
      require: (name: string) => {
        if (name !== 'electron') throw new Error('unexpected preload import')
        return {
          contextBridge: {
            exposeInMainWorld: (_name: string, value: typeof shell) => {
              shell = value
            },
          },
          ipcRenderer: {
            invoke,
            send,
            on: (name: string, listener: (event: unknown, value: unknown) => void) => listeners.set(name, listener),
            removeListener: (name: string) => listeners.delete(name),
          },
          webUtils: { getPathForFile: () => '' },
        }
      },
    })
    expect(await shell!.notifications.get()).toEqual(state)
    // Two whole numbers go to main and nothing else does.
    shell!.notifications.needsYou('2', 0)
    shell!.notifications.needsYou(-1, 0)
    expect(send).not.toHaveBeenCalled()
    shell!.notifications.needsYou(2, 1)
    expect(send).toHaveBeenCalledExactlyOnceWith('latch:notifications:needs-you', { here: 2, elsewhere: 1 })
    shell!.notifications.unread('rdy:a', [])
    expect(send).toHaveBeenCalledTimes(1)
    shell!.notifications.unread(['rdy:a', 7, 'rdy:b'], ['rdy:b', {}])
    shell!.notifications.unread(['rdy:a'])
    expect(send.mock.calls.slice(1)).toEqual([
      ['latch:notifications:unread', ['rdy:a', 'rdy:b'], ['rdy:b']],
      ['latch:notifications:unread', ['rdy:a'], []],
    ])
    shell!.notifications.leave({ here: 3 })
    expect(send).toHaveBeenLastCalledWith('latch:notifications:leave')
    expect(await shell!.notifications.set({ completion: true, approval: true, title: false, text: 'never forwarded' })).toBeUndefined()
    expect(invoke).toHaveBeenCalledTimes(1)
    // A click that reopens the window arrives before the page subscribes: it waits for the first subscriber, once.
    listeners.get('latch:notifications:open')!({}, 'not a session id')
    listeners.get('latch:notifications:open')!({}, 'early')
    const changed = vi.fn(),
      clicked = vi.fn(),
      unsubscribe = shell!.notifications.subscribeState(changed),
      unclick = shell!.notifications.subscribe(clicked)
    expect(clicked.mock.calls).toEqual([['early']])
    listeners.get('latch:notifications:state')!({}, { ...state, body: 'no text' })
    listeners.get('latch:notifications:state')!({}, { ...state, consent: 'invalid' })
    expect(changed).not.toHaveBeenCalled()
    listeners.get('latch:notifications:state')!({}, state)
    expect(changed).toHaveBeenCalledWith(state)
    listeners.get('latch:notifications:open')!({}, 'a')
    listeners.get('latch:notifications:open')!({}, 'not a session id')
    expect(clicked.mock.calls).toEqual([['early'], ['a']])
    // A remote delegation's notification opens its 待办: only a well-formed item ID, and only a delegation's event ID.
    const workItem = 'itm_' + 'c'.repeat(22)
    const openItem = listeners.get('latch:notifications:open-item') as unknown as (...args: unknown[]) => void
    openItem({}, 'itm_short', 'rwd:pst_1')
    openItem({}, workItem, 'rwa:pst_' + 'p'.repeat(22) + ':2')
    const opened = vi.fn(),
      unopen = shell!.notifications.subscribeWorkItem(opened)
    expect(opened.mock.calls).toEqual([[workItem, 'rwa:pst_' + 'p'.repeat(22) + ':2']])
    const live = listeners.get('latch:notifications:open-item') as unknown as (...args: unknown[]) => void
    live({}, workItem, 'apr:not-a-delegation')
    live({}, 'not an item', 'rwd:pst_1')
    expect(opened.mock.calls).toEqual([[workItem, 'rwa:pst_' + 'p'.repeat(22) + ':2'], [workItem]])
    const roomKey = 'rm_' + 'r'.repeat(22)
    const msgKey = 'rmsg_' + 'm'.repeat(18)
    const earlyOpenRoom = listeners.get('latch:notifications:open-room') as unknown as (...args: unknown[]) => void
    earlyOpenRoom({}, 'rm_short', msgKey, 'rdy:at:rm_1:rmsg_1')
    earlyOpenRoom({}, roomKey, msgKey, `rdy:at:${roomKey}:${msgKey}`)
    const openedRoom = vi.fn(),
      unroom = shell!.notifications.subscribeRoom(openedRoom)
    expect(openedRoom.mock.calls).toEqual([[roomKey, msgKey, `rdy:at:${roomKey}:${msgKey}`]])
    const liveRoom = listeners.get('latch:notifications:open-room') as unknown as (...args: unknown[]) => void
    liveRoom({}, roomKey, 'not-a-msg', 'invalid-event')
    liveRoom({}, 'not-a-room', msgKey, `rdy:at:${roomKey}:${msgKey}`)
    expect(openedRoom.mock.calls).toEqual([
      [roomKey, msgKey, `rdy:at:${roomKey}:${msgKey}`],
      [roomKey, undefined, undefined],
    ])
    unroom()
    unopen()
    unsubscribe()
    unclick()
    // Only the early holders for 新会话 from another window, 「检查更新…」 and a place main asks for are left, until the page
    // subscribes to them.
    expect([...listeners.keys()]).toEqual(['latch:computers:start-here', 'latch:updates:show', 'latch:computers:shell-navigate'])
    invoke.mockResolvedValueOnce({ ...state, consent: 'invalid' })
    expect(await shell!.notifications.get()).toBeUndefined()
  })
  it('ignores the initial snapshot, honors foreground and preferences, throttles a session, and opens only Host session IDs', async () => {
    let focused = false,
      time = 10_000
    let snapshot = { tasks: [{ id: 'a', title: 'private', status: 'running' }], approvals: [] as Array<{ id: string; sessionId: string }> }
    const show = vi.fn(),
      open = vi.fn(),
      badge = vi.fn()
    const controller = createNotifications({
      snapshot: async () => snapshot,
      focused: () => focused,
      supported: () => true,
      show,
      open,
      badge,
      now: () => time,
    })
    controller.configure({ completion: true, approval: true, title: false })
    await controller.poll()
    expect(show).not.toHaveBeenCalled()
    snapshot.tasks[0]!.status = 'idle'
    await controller.poll()
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: '会话已完成', body: '一个会话已完成。' }))
    show.mock.calls[0]![0].onClick()
    expect(open).toHaveBeenCalledWith('a')
    snapshot.approvals = [{ id: 'one', sessionId: 'a' }]
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
    time += 10_000
    focused = true
    snapshot.approvals.push({ id: 'two', sessionId: 'a' })
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
    focused = false
    snapshot.approvals.push({ id: 'three', sessionId: 'a' })
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(2)
    // The Dock says what 需要你 lists: one session with three requests is one.
    expect(badge).toHaveBeenLastCalledWith(1)
    snapshot.approvals = []
    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(0)
    snapshot = {
      tasks: [
        { id: 'a', title: 'private', status: 'idle' },
        { id: 'quiet', title: 'private', status: 'running', live: { silent: true } },
        { id: 'busy', title: 'private', status: 'running', live: {} },
        {
          id: 'unknown',
          title: 'private',
          status: 'running',
          live: { lastEventAt: '2026-11-01T00:00:00.000Z', unrecognized: { at: '2026-11-01T00:00:00.000Z' } },
        },
        {
          id: 'went-on',
          title: 'private',
          status: 'running',
          live: { lastEventAt: '2026-11-01T00:00:09.000Z', unrecognized: { at: '2026-11-01T00:00:00.000Z' } },
        },
        { id: 'stopped', title: 'private', status: 'waiting-approval', live: { activity: 'cancelling' } },
        { id: 'asks', title: 'private', status: 'waiting-approval' },
        { id: 'question', title: 'private', status: 'running', pendingQuestions: 1 },
        // A silence left over from a run that has ended is not waiting on anybody.
        { id: 'over', title: 'private', status: 'failed', live: { silent: true } },
      ] as typeof snapshot.tasks,
      approvals: [],
    }
    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(3)
    expect(show).toHaveBeenCalledTimes(3)
    expect(show.mock.calls.at(-1)?.[0]).toMatchObject({ body: '有一个问题需要你回答。' })
  })
  it('tells of a new question from the agent under the approval preference, once, and opens its session', async () => {
    const snapshot = {
      tasks: [{ id: 'q', title: 'private', status: 'running', pendingQuestions: 0 }],
      approvals: [] as Array<{ id: string; sessionId: string }>,
    }
    const show = vi.fn(),
      open = vi.fn()
    let time = 50_000
    const controller = createNotifications({
      snapshot: async () => snapshot,
      focused: () => false,
      supported: () => true,
      show,
      open,
      now: () => time,
    })
    controller.configure({ completion: false, approval: true, title: false })
    await controller.poll()
    snapshot.tasks[0]!.pendingQuestions = 1
    await controller.poll()
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ title: 'Agent 提问', body: '有一个问题需要你回答。' }))
    show.mock.calls[0]![0].onClick()
    expect(open).toHaveBeenCalledWith('q')
    // The same question on the next read is not news; answered, nothing is either.
    time += 20_000
    await controller.poll()
    snapshot.tasks[0]!.pendingQuestions = 0
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
    // Off with the approval preference.
    controller.configure({ completion: true, approval: false, title: false })
    time += 20_000
    snapshot.tasks[0]!.pendingQuestions = 1
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('fails closed on preferences and turns notifications on at the first real ending in the background', async () => {
    let snapshot = { tasks: [{ id: 'a', status: 'running' }], approvals: [] }
    const show = vi.fn(),
      controller = createNotifications({
        snapshot: async () => snapshot,
        focused: () => false,
        supported: () => true,
        show,
        open: vi.fn(),
        badge: vi.fn(),
      })
    expect(validPreferences({ completion: true, approval: false, title: false, text: 'untrusted' })).toBe(false)
    await controller.poll()
    snapshot.tasks[0]!.status = 'idle'
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(1)
    expect(controller.view()).toMatchObject({ consent: 'accepted', completion: true, approval: true, title: false })
  })

  it('opts in both switches at the first background approval, delivers rapid approval-then-ready from Host feed, and retracts settled banners', async () => {
    const closedIds: string[] = []
    const show = vi.fn(({ body }: { body: string }) => ({ close: () => closedIds.push(body) }))
    let time = 10_000
    let feed = {
      sequence: 0,
      activeIds: [] as string[],
      items: [] as Array<Record<string, unknown>>,
    }
    const snapshot = {
      tasks: [{ id: 's1', title: 'Refactor router', status: 'running' }],
      approvals: [] as Array<Record<string, unknown>>,
      get notifications() {
        return feed
      },
    }
    const controller = createNotifications({
      snapshot: async () => snapshot,
      focused: () => false,
      supported: () => true,
      show,
      open: vi.fn(),
      now: () => time,
    })
    cleanup.push(() => controller.close())

    // Initial baseline.
    await controller.poll()
    expect(controller.view().consent).toBe('unasked')

    // First background event ever is a plan approval -> turns both switches on and displays banner.
    feed = {
      sequence: 1,
      activeIds: ['apr:p1'],
      items: [
        {
          seq: 1,
          eventId: 'apr:p1',
          category: 'decision',
          kind: 'plan-approval',
          at: '2026-12-01T12:00:01.000Z',
          active: true,
          sessionId: 's1',
          sessionTitle: 'Refactor router',
        },
      ],
    }
    await controller.poll()
    expect(controller.view()).toMatchObject({ consent: 'accepted', completion: true, approval: true })
    expect(show).toHaveBeenCalledTimes(1)
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ title: '方案待确认', body: '实现方案已就绪，需要你确认。' }))

    // 500ms later (well inside 2s/10s!), user approves on iPhone and the turn finishes (`completed`).
    // The plan banner is retracted via `.close()`, and the completion banner still fires immediately.
    time += 500
    snapshot.tasks = [{ id: 's1', title: 'Refactor router', status: 'idle' }]
    feed = {
      sequence: 2,
      activeIds: ['rdy:s1:r1'],
      items: [
        ...feed.items.map(item => ({ ...item, active: false })),
        {
          seq: 2,
          eventId: 'rdy:s1:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-01T12:00:02.000Z',
          active: true,
          sessionId: 's1',
          sessionTitle: 'Refactor router',
        },
      ],
    }
    await controller.poll()
    expect(closedIds).toEqual(['实现方案已就绪，需要你确认。'])
    expect(show).toHaveBeenCalledTimes(2)
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ title: '会话已完成', body: '一个会话已完成。' }))
  })

  it('triggers immediate poll on SSE refresh/tasks-invalidated and coalesces overlapping polls', async () => {
    let releaseFirst: () => void = () => {}
    let calls = 0
    const controller = createNotifications({
      snapshot: async () => {
        calls++
        if (calls === 1) await new Promise<void>(done => (releaseFirst = done))
        return { tasks: [], approvals: [] }
      },
      focused: () => true,
      supported: () => true,
      show: vi.fn(),
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    const first = controller.poll()
    const second = controller.poll()
    releaseFirst()
    await Promise.all([first, second])
    expect(calls).toBe(2)

    let signaled = 0
    const encoder = new TextEncoder()
    const watcher = watchNotificationEvents({
      openStream: async () =>
        new Response(
          new ReadableStream({
            start(streamController) {
              streamController.enqueue(encoder.encode('event: tasks-invalidated\ndata: {"type":"tasks-invalidated"}\n\n'))
              streamController.close()
            },
          }),
          { status: 200 },
        ),
      onSignal: () => {
        signaled++
      },
      initialDelayMs: 50,
    })
    await vi.waitFor(() => expect(signaled).toBe(1))
    watcher.close()
  })

  it('recovers a stalled notification event stream and wakes retry backoff on reconnect()', async () => {
    const encoder = new TextEncoder()
    let opens = 0
    let signaled = 0
    const aborts: boolean[] = []
    const watcher = watchNotificationEvents({
      openStream: async (signal: AbortSignal) => {
        const index = ++opens
        signal.addEventListener('abort', () => {
          aborts[index - 1] = true
        })
        if (index === 1) {
          // Stream opens and then goes silent past stallMs.
          return new Response(new ReadableStream({ start() {} }), { status: 200 })
        }
        if (index === 2) {
          // Transient failure puts the watcher into long retry backoff until reconnect() wakes it.
          throw new Error('host restarting')
        }
        return new Response(
          new ReadableStream({
            start(streamController) {
              streamController.enqueue(encoder.encode('event: refresh\ndata: {"type":"refresh"}\n\n'))
            },
          }),
          { status: 200 },
        )
      },
      onSignal: () => {
        signaled++
      },
      stallMs: 120,
      initialDelayMs: 60_000,
    })
    try {
      await vi.waitFor(() => expect(opens).toBe(1), { interval: 10 })
      await vi.waitFor(() => expect(watcher.open).toBe(true), { interval: 10 })
      // Stall watchdog aborts the silent stream cleanly and drops into retry backoff.
      await vi.waitFor(() => expect(aborts[0]).toBe(true), { interval: 10 })
      await vi.waitFor(() => expect(watcher.open).toBe(false), { interval: 10 })
      // Wake from backoff immediately without waiting 60 s -> attempt 2 throws and enters backoff again.
      watcher.reconnect()
      await vi.waitFor(() => expect(opens).toBe(2), { interval: 10 })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(watcher.open).toBe(false)
      // Wake from attempt 2's backoff -> attempt 3 opens and delivers refresh.
      watcher.reconnect()
      await vi.waitFor(() => expect(opens).toBe(3), { interval: 10 })
      await vi.waitFor(() => expect(signaled).toBe(1), { interval: 10 })
      expect(watcher.open).toBe(true)
    } finally {
      watcher.close()
    }
  })
})

describe('what waits, from Host snapshots', () => {
  it('lists a session exactly where the Host’s board rule does (board-v1)', async () => {
    const { waits } = JSON.parse(await readFile('packages/testkit/vectors/board-v1.json', 'utf8')) as {
      waits: Array<{ name: string; task: { id: string; updatedAt: string }; approval: boolean; wait: string | null }>
    }
    const kinds: Record<string, string> = { approval: 'approval', question: 'question', unrecognized: 'stuck' }
    for (const { name, task, approval, wait } of waits) {
      const approvals = approval ? [{ id: 'a-1', sessionId: task.id, requestedAt: task.updatedAt }] : []
      expect(attentionOf({ tasks: [task], approvals }).items[0]?.kind ?? null, name).toBe(wait === null ? null : kinds[wait])
    }
  })

  const at = (seconds: number) => new Date(Date.UTC(2026, 10, 12, 8, 0, seconds)).toISOString()
  const snapshot = {
    tasks: [
      { id: 'approve', title: '添加币种筛选', status: 'waiting-approval', updatedAt: at(1), live: { lastEventAt: at(1) } },
      { id: 'ask', title: '问题\u202e反转', status: 'running', pendingQuestions: 2, updatedAt: at(2), live: { lastEventAt: at(2) } },
      { id: 'silent', title: '安静', status: 'running', updatedAt: at(3), live: { silent: true, lastEventAt: at(3) } },
      { id: 'odd', title: 'x'.repeat(200), status: 'running', updatedAt: at(4), live: { lastEventAt: at(4), unrecognized: { at: at(5) } } },
      { id: 'stopping', title: '停', status: 'waiting-approval', updatedAt: at(6), live: { activity: 'cancelling' } },
      { id: 'run', title: '跑', status: 'running', updatedAt: at(7), live: { lastEventAt: at(7) } },
      { id: 'done', title: '完', status: 'idle', updatedAt: at(8) },
    ],
    approvals: [
      { id: 'a1', sessionId: 'approve', requestedAt: at(9), reason: '写入 /secret', arguments: '{}' },
      { id: 'a0', sessionId: 'approve', requestedAt: at(1), reason: '写入 /secret', arguments: '{}' },
      { id: 'a2', sessionId: 'stopping', requestedAt: at(6), reason: 'x' },
      { id: 'a3', sessionId: 'elsewhere', requestedAt: at(10), reason: 'x' },
    ],
  }

  it('lists the sessions the Dock counts, by kind and when each began to wait, with titles cut to one line of 80', () => {
    const result = attentionOf(snapshot, { now: Date.UTC(2026, 10, 12, 9) })
    expect(result.count).toBe(waitingCount(snapshot))
    expect(result.count).toBe(4)
    expect(result.running).toBe(2)
    expect(result.items).toEqual([
      { taskId: 'elsewhere', title: '', kind: 'approval', since: at(10) },
      { taskId: 'odd', title: 'x'.repeat(80), kind: 'stuck', since: at(5) },
      { taskId: 'ask', title: '问题反转', kind: 'question', since: at(2) },
      { taskId: 'approve', title: '添加币种筛选', kind: 'approval', since: at(1) },
    ])
    expect(JSON.stringify(result)).not.toContain('/secret')
    expect(attentionOf(snapshot, { limit: 2 }).items.map((item: { taskId: string }) => item.taskId)).toEqual(['elsewhere', 'odd'])
    expect(attentionOf(snapshot, { limit: 2 }).count).toBe(4)
    // A question holds the session at waiting-approval: it is listed as a question, not a request.
    const held = { tasks: [{ id: 'held', title: 't', status: 'waiting-approval', pendingQuestions: 1 }], approvals: [] }
    expect(attentionOf(held, { now: Date.UTC(2026, 10, 12, 9) }).items).toEqual([
      expect.objectContaining({ taskId: 'held', kind: 'question' }),
    ])
  })

  it('leaves out entries a Host should not have sent, and caps the running count', () => {
    const odd = {
      tasks: [
        null,
        'x',
        { id: 'has space', status: 'waiting-approval' },
        { id: 'ok', status: 'waiting-approval', title: 'a', updatedAt: at(1) },
        ...Array.from({ length: 100_001 }, (_, index) => ({ id: `r${index}`, status: 'running' })),
      ],
      approvals: [null, { sessionId: 'has space' }, { sessionId: 7 }],
    }
    const result = attentionOf(odd)
    expect(result.items.map((item: { taskId: string }) => item.taskId)).toEqual(['ok'])
    expect(result.running).toBe(100_000)
  })

  it('notifies another computer’s new request under the same preferences, its name first, and opens that computer on click', async () => {
    const show = vi.fn(),
      openRemote = vi.fn(),
      open = vi.fn()
    let focused = false,
      time = 100_000
    const controller = createNotifications({
      now: () => time,
      snapshot: async () => ({ tasks: [], approvals: [] }),
      focused: () => focused,
      supported: () => true,
      show,
      open,
      openRemote,
    })
    cleanup.push(() => controller.close())
    controller.configure({ version: 1, preferences: { completion: true, approval: true, title: false }, consent: 'accepted' })
    const task = { id: 'remote-1', title: '添加币种筛选', status: 'running' }
    const before = { tasks: [task], approvals: [] }
    await controller.observeRemote('b'.repeat(52), 'build-mini', before)
    expect(show).not.toHaveBeenCalled()
    const asking = { tasks: [{ ...task, status: 'waiting-approval' }], approvals: [{ id: 'ap', sessionId: 'remote-1' }] }
    await controller.observeRemote('b'.repeat(52), 'build-mini', asking)
    await controller.observeRemote('b'.repeat(52), 'build-mini', asking)
    expect(show).toHaveBeenCalledTimes(1)
    expect(show.mock.calls[0]![0]).toMatchObject({ title: 'build-mini · 待审批', body: '有一个请求需要你处理。' })
    show.mock.calls[0]![0].onClick()
    expect(openRemote).toHaveBeenCalledWith('b'.repeat(52), 'remote-1')
    expect(open).not.toHaveBeenCalled()

    // The title preference shows the session's title after the name; this Mac's own have no name.
    controller.configure({ version: 1, preferences: { completion: true, approval: true, title: true }, consent: 'accepted' })
    time += 11_000
    await controller.observeRemote('b'.repeat(52), 'build-mini', { tasks: [{ ...task, status: 'idle' }], approvals: [] })
    expect(show.mock.calls[1]![0]).toMatchObject({ title: 'build-mini · 添加币种筛选', body: '一个会话已完成。' })

    // A name or title with invisible characters cannot pose as another computer's line.
    time += 11_000
    await controller.observeRemote('b'.repeat(52), 'evil\u202E · build-mini\u2028', {
      tasks: [{ ...task, title: 'x\u202Ey', status: 'running' }],
      approvals: [],
    })
    await controller.observeRemote('b'.repeat(52), 'evil\u202E · build-mini\u2028', {
      tasks: [{ ...task, title: 'x\u202Ey', status: 'idle' }],
      approvals: [],
    })
    expect(show.mock.calls[2]![0].title).toBe('evil · build-mini · xy')
    show.mockClear()
    show.mockImplementation(() => {})
    // Each computer has its own baseline: the same session ID on another computer is its own first sight.
    await controller.observeRemote('c'.repeat(52), 'other', asking)
    expect(show).toHaveBeenCalledTimes(0)
    // A window in front: nothing is shown, from any computer.
    focused = true
    await controller.observeRemote('c'.repeat(52), 'other', { tasks: [{ ...task, status: 'idle' }], approvals: [] })
    expect(show).toHaveBeenCalledTimes(0)
    // A removed computer starts again from a fresh baseline.
    focused = false
    controller.forgetRemote('b'.repeat(52))
    await controller.observeRemote('b'.repeat(52), 'build-mini', asking)
    expect(show).toHaveBeenCalledTimes(0)
    // A malformed snapshot is ignored, not thrown.
    await controller.observeRemote('b'.repeat(52), 'build-mini', { tasks: [null], approvals: [] })
    expect(show).toHaveBeenCalledTimes(0)
  })

  it('gives the Dock this Mac’s own count; main adds the other computers that answer', async () => {
    const badge = vi.fn()
    const controller = createNotifications({
      snapshot: async () => snapshot,
      focused: () => true,
      supported: () => true,
      show: vi.fn(),
      open: vi.fn(),
      badge,
    })
    cleanup.push(() => controller.close())
    await controller.poll()
    expect(badge).toHaveBeenCalledWith(4)
  })

  it('supports independent failure & sound preferences, project subtitle unless private, per-workspace focus, dock badge on failed board items, and dock bounce', async () => {
    const closed: string[] = []
    const show = vi.fn((options: { title: string; subtitle?: string; body: string; silent?: boolean }) => ({
      close: () => closed.push(options.body),
    }))
    const badge = vi.fn()
    const bounce = vi.fn()
    let activeWorkspace = 'local'
    let feed = { sequence: 0, activeIds: [] as string[], items: [] as Array<Record<string, unknown>> }
    const snapshot = {
      tasks: [{ id: 's-fail', title: 'Build API', status: 'failed', board: { group: 'attention', reason: 'failed', settle: 'r1' } }],
      approvals: [],
      get notifications() {
        return feed
      },
    }
    const controller = createNotifications({
      snapshot: async () => snapshot,
      focused: (sourceKey?: string) => sourceKey === activeWorkspace,
      supported: () => true,
      show,
      open: vi.fn(),
      openRemote: vi.fn(),
      badge,
      bounce,
    })
    cleanup.push(() => controller.close())

    // Completion OFF, failure ON, title ON, sound OFF.
    await controller.set({ completion: false, failure: true, approval: true, title: true, sound: false })
    await controller.poll()
    // Dock badge includes unhandled failed board attention item!
    expect(badge).toHaveBeenLastCalledWith(1)

    // Switch active workspace to a remote computer -> local Mac is now unfocused and MUST notify!
    activeWorkspace = 'h-' + 'b'.repeat(52)
    feed = {
      sequence: 2,
      activeIds: ['err:s-fail:r1'],
      items: [
        {
          seq: 1,
          eventId: 'rdy:s-ok:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-01T12:00:01.000Z',
          active: true,
          sessionId: 's-ok',
          sessionTitle: 'Done task',
          projectName: 'Latch',
          agentName: 'Codex',
        },
        {
          seq: 2,
          eventId: 'err:s-fail:r1',
          category: 'problem',
          kind: 'failed',
          endReason: 'login-required',
          at: '2026-12-01T12:00:02.000Z',
          active: true,
          sessionId: 's-fail',
          sessionTitle: 'Build API',
          projectName: 'Latch',
          agentName: 'Codex',
        },
      ],
    }
    await controller.poll()
    // Completion muted, failure delivered without model/project subtitle, silent: true, specific endReason body, and gentle dock bounce!
    expect(show).toHaveBeenCalledTimes(1)
    expect(show.mock.calls[0]![0]).toMatchObject({
      title: 'Build API',
      body: '一个会话需要重新登录后才能继续。',
      silent: true,
    })
    expect(show.mock.calls[0]![0].subtitle).toBeUndefined()
    expect(bounce).toHaveBeenCalledTimes(1)

    // With title OFF the session title, project and agent are all withheld behind a generic status alert.
    await controller.set({ completion: true, failure: true, approval: true, title: false, sound: true })
    feed = {
      sequence: 3,
      activeIds: ['apr:elev-1'],
      items: [
        {
          seq: 3,
          eventId: 'apr:elev-1',
          category: 'decision',
          kind: 'approval',
          risk: 'elevated',
          at: '2026-12-01T12:00:05.000Z',
          active: true,
          sessionId: 's-fail',
          sessionTitle: 'Secret Title',
          projectName: 'Secret Repo',
          private: false,
        },
      ],
    }
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(2)
    expect(show.mock.calls[1]![0].title).toBe('高风险审批')
    expect(show.mock.calls[1]![0].subtitle).toBeUndefined()
    expect(show.mock.calls[1]![0].body).toBe('有一个高风险操作需要你确认。')
    expect(show.mock.calls[1]![0].silent).toBeUndefined()
    // A private session's banner stays generic with no project/agent/Latch subtitle.
    feed = {
      sequence: 4,
      activeIds: ['apr:elev-1', 'apr:priv-1'],
      items: [
        ...feed.items,
        {
          seq: 4,
          eventId: 'apr:priv-1',
          category: 'decision',
          kind: 'approval',
          at: '2026-12-01T12:00:09.000Z',
          active: true,
          sessionId: 's-priv',
          sessionTitle: 'Private Title',
          projectName: 'Private Repo',
          private: true,
        },
      ],
    }
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(3)
    expect(show.mock.calls[2]![0].title).toBe('待审批')
    expect(show.mock.calls[2]![0].subtitle).toBeUndefined()
    // An older Host sends no marker at all, even on a private session's item: it names nothing either.
    feed = {
      sequence: 5,
      activeIds: ['apr:elev-1', 'apr:priv-1', 'apr:old-1'],
      items: [
        ...feed.items,
        {
          seq: 5,
          eventId: 'apr:old-1',
          category: 'decision',
          kind: 'approval',
          at: '2026-12-01T12:00:12.000Z',
          active: true,
          sessionId: 's-old',
          sessionTitle: 'Old Host Title',
          projectName: 'Old Host Repo',
          agentName: 'Old Host Agent',
        },
      ],
    }
    await controller.poll()
    expect(show).toHaveBeenCalledTimes(4)
    expect(show.mock.calls[3]![0].title).toBe('待审批')
    expect(show.mock.calls[3]![0].subtitle).toBeUndefined()
    // Retracting session closes open OS notification for that session.
    controller.retractSession('local', 's-fail')
    expect(closed).toContain('有一个高风险操作需要你确认。')
  })

  it('forwards approval targetId on click, provides native action labels, and coalesces >2 background items into one summary', async () => {
    const shown: Array<Record<string, unknown>> = []
    const open = vi.fn()
    const bounce = vi.fn()
    let feed = {
      sequence: 0,
      activeIds: [] as string[],
      items: [] as Array<Record<string, unknown>>,
    }
    const controller = createNotifications({
      snapshot: async () => ({ tasks: [], approvals: [], notifications: feed }),
      focused: () => false,
      supported: () => true,
      bounce,
      show: (payload: Record<string, unknown>) => {
        shown.push(payload)
        return { close: () => {} }
      },
      open,
    })
    cleanup.push(() => controller.close())
    await controller.set({ completion: true, failure: true, approval: true, title: false, sound: true })
    await controller.poll()

    // Single approval forwards targetId + actionText on click.
    feed = {
      sequence: 1,
      activeIds: ['apr:ap-42'],
      items: [
        {
          seq: 1,
          eventId: 'apr:ap-42',
          category: 'decision',
          kind: 'approval',
          targetId: 'ap-42',
          at: '2026-12-01T12:00:01.000Z',
          active: true,
          sessionId: 'sess-1',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ actionText: '去处理', closeText: '忽略' })
    ;(shown[0]!.onClick as () => void)()
    expect(open).toHaveBeenCalledWith('sess-1', 'ap-42')

    // Returning from sleep with 3 fresh background settlements coalesces into ONE summary banner (zero flood).
    controller.noteResume()
    feed = {
      sequence: 4,
      activeIds: ['apr:ap-99', 'err:s2:r1', 'rdy:s3:r1'],
      items: [
        {
          seq: 2,
          eventId: 'rdy:s3:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-01T12:01:00.000Z',
          active: true,
          sessionId: 's3',
        },
        {
          seq: 3,
          eventId: 'err:s2:r1',
          category: 'problem',
          kind: 'failed',
          at: '2026-12-01T12:01:05.000Z',
          active: true,
          sessionId: 's2',
        },
        {
          seq: 4,
          eventId: 'apr:ap-99',
          category: 'decision',
          kind: 'approval',
          targetId: 'ap-99',
          at: '2026-12-01T12:01:10.000Z',
          active: true,
          sessionId: 's4',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(2)
    expect(shown[1]).toMatchObject({
      title: '新提醒',
      body: '1 项需要你 · 1 个异常 · 1 个已完成，点击查看。',
      actionText: '去处理',
    })
    ;(shown[1]!.onClick as () => void)()
    expect(open).toHaveBeenLastCalledWith('s4', 'ap-99')
    expect(bounce).toHaveBeenCalledTimes(2)
  })

  it('opens the 待办 of a delegation on a work computer from its banner, as the notification center does', async () => {
    const shown: Array<Record<string, unknown>> = []
    const closed: string[] = []
    const open = vi.fn()
    const openItem = vi.fn()
    const itemId = 'itm_' + 'a'.repeat(22)
    const postId = 'pst_' + 'b'.repeat(22)
    let feed = { sequence: 0, activeIds: [] as string[], items: [] as Array<Record<string, unknown>> }
    const controller = createNotifications({
      snapshot: async () => ({ tasks: [], approvals: [], notifications: feed }),
      focused: () => false,
      supported: () => true,
      show: (payload: Record<string, unknown>) => {
        shown.push(payload)
        return { close: () => closed.push(String(payload.body)) }
      },
      open,
      openItem,
    })
    cleanup.push(() => controller.close())
    await controller.set({ completion: true, failure: true, approval: true, title: false, sound: true })
    await controller.poll()
    const delegation = (seq: number, eventId: string, extra: Record<string, unknown>) => ({
      seq,
      eventId,
      at: '2026-12-01T12:00:01.000Z',
      active: true,
      itemId,
      ...extra,
    })
    feed = {
      sequence: 2,
      activeIds: [`rwa:${postId}:2`],
      items: [
        delegation(1, `rwa:${postId}:2`, { category: 'decision', kind: 'approval' }),
        // A malformed item ID opens nothing.
        delegation(2, `rwf:${postId}`, { category: 'problem', kind: 'failed', itemId: 'itm_short' }),
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(2)
    expect(shown[0]).toMatchObject({ actionText: '去处理', body: '其他电脑上的任务需要你审批，请到那台电脑处理。' })
    ;(shown[0]!.onClick as () => void)()
    expect(openItem).toHaveBeenCalledExactlyOnceWith(itemId, `rwa:${postId}:2`)
    expect(closed).toEqual(['其他电脑上的任务需要你审批，请到那台电脑处理。'])
    ;(shown[1]!.onClick as () => void)()
    expect(openItem).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalled()
  })

  it('never announces a running session as completed and retracts open macOS completion banners when the session starts a new turn', async () => {
    const shown: Array<Record<string, unknown>> = []
    const closed: string[] = []
    let tasks = [{ id: 's-run', title: 'Latch Cross-Agent Review', status: 'running' }]
    let feed = { sequence: 0, activeIds: [] as string[], items: [] as Array<Record<string, unknown>> }
    const controller = createNotifications({
      snapshot: async () => ({ tasks, approvals: [], notifications: feed }),
      focused: () => false,
      supported: () => true,
      show: (payload: Record<string, unknown>) => {
        shown.push(payload)
        return { close: () => closed.push(String(payload.body)) }
      },
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    await controller.set({ completion: true, failure: true, approval: true, title: true, sound: true })
    await controller.poll()

    // 1. An already-inactive completion (`active: false`) arriving while the session is currently `running` produces zero banners.
    feed = {
      sequence: 1,
      activeIds: [],
      items: [
        {
          seq: 1,
          eventId: 'rdy:s-run:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-01T12:00:01.000Z',
          active: false,
          sessionId: 's-run',
          sessionTitle: 'Latch Cross-Agent Review',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(0)

    // 2. Session settles turn 2 (`active: true`, `status: 'idle'`) -> banner displays.
    tasks = [{ id: 's-run', title: 'Latch Cross-Agent Review', status: 'idle' }]
    feed = {
      sequence: 2,
      activeIds: ['rdy:s-run:r2'],
      items: [
        ...feed.items,
        {
          seq: 2,
          eventId: 'rdy:s-run:r2',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-01T12:05:00.000Z',
          active: true,
          sessionId: 's-run',
          sessionTitle: 'Latch Cross-Agent Review',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({ title: 'Latch Cross-Agent Review', body: '一个会话已完成。' })
    expect(closed).toEqual([])

    // 3. Session starts turn 3 (`status: 'running'`, `rdy:s-run:r2` leaves `activeIds`) -> open macOS completion banner is retracted!
    tasks = [{ id: 's-run', title: 'Latch Cross-Agent Review', status: 'running' }]
    feed = {
      sequence: 2,
      activeIds: [],
      items: feed.items.map(item => ({ ...item, active: false })),
    }
    await controller.poll()
    expect(closed).toEqual(['一个会话已完成。'])
  })

  it('suppresses roomOf non-decision notifications and stale active completions on executing sessions', async () => {
    const shown: Array<{ title: unknown; body: unknown }> = []
    const closed: string[] = []
    const snapshot = {
      tasks: [
        {
          id: 's-room-done',
          title: '专业 Reviewer · 文档助手',
          status: 'idle',
          runOutcome: 'completed',
          updatedAt: '2026-12-18T12:25:00.000Z',
          roomOf: { roomId: 'room_1', agentId: 'agt_doc' },
          board: { group: 'attention', reason: 'failed', settle: 'r1' },
        },
        {
          id: 's-room-run',
          title: '专业 Reviewer · Latch 推荐官',
          status: 'running',
          updatedAt: '2026-12-18T12:26:00.000Z',
          roomOf: { roomId: 'room_1', agentId: 'agt_rec' },
          live: { activity: 'working', unrecognized: { at: '2026-12-18T12:26:01.000Z' }, lastEventAt: '2026-12-18T12:26:00.000Z' },
        },
        {
          id: 's-room-apr',
          title: '专业 Reviewer · 文档助手',
          status: 'waiting-approval',
          updatedAt: '2026-12-18T12:27:00.000Z',
          roomOf: { roomId: `rm_${'1'.repeat(22)}`, agentId: 'agt_doc' },
        },
        {
          id: 's-live-exec',
          title: 'Personal Agent 交互与 A2',
          status: 'running',
          updatedAt: '2026-12-18T12:27:00.000Z',
        },
      ],
      approvals: [{ id: 'apr_room_1', sessionId: 's-room-apr', requestedAt: '2026-12-18T12:27:00.000Z' }],
      teams: [],
      notifications: { sequence: 0, activeIds: [] as string[], items: [] as Array<Record<string, unknown>> },
    }
    expect(attentionOf(snapshot)).toMatchObject({
      count: 1,
      running: 1,
      items: [expect.objectContaining({ taskId: 's-room-apr', kind: 'approval', room: true, roomId: `rm_${'1'.repeat(22)}` })],
    })
    const detachedRoomId = `remote:dev_${'1'.repeat(22)}:rm_${'2'.repeat(22)}`
    expect(
      attentionOf({
        tasks: [
          { id: 's-detached', title: 'Cloud Room', status: 'waiting-approval', roomOf: { roomId: detachedRoomId, agentId: 'agt_1' } },
        ],
        approvals: [{ id: 'apr_d', sessionId: 's-detached', requestedAt: '2026-12-18T12:28:00.000Z' }],
      }).items[0],
    ).toMatchObject({ taskId: 's-detached', room: true, roomId: detachedRoomId })
    const badRoomItem = attentionOf({
      tasks: [{ id: 's-bad-room', title: 'Bad Room', status: 'waiting-approval', roomOf: { roomId: '../bad', agentId: 'agt_1' } }],
      approvals: [{ id: 'apr_b', sessionId: 's-bad-room', requestedAt: '2026-12-18T12:28:00.000Z' }],
    }).items[0]
    expect(badRoomItem).toMatchObject({ taskId: 's-bad-room', room: true })
    expect(badRoomItem.roomId).toBeUndefined()
    expect(sessionsOf(snapshot).map((item: { taskId: string }) => item.taskId)).toEqual(['s-live-exec'])
    const marked = (mark: unknown) => sessionsOf({ tasks: [{ ...snapshot.tasks.at(-1), mark }] })[0].mark
    expect(marked('claude-agent')).toBe('claude-agent')
    for (const bad of ['../x', 'Codex', '', 'a'.repeat(40), 7, { kind: 'brand' }]) expect(marked(bad), JSON.stringify(bad)).toBeUndefined()
    expect(dockBadgeCount(snapshot)).toBe(1)
    expect(summarizeForTray({ key: 'local' }, snapshot)).toMatchObject({
      waitingCount: 1,
      runningCount: 1,
      problemCount: 0,
    })

    let feed = { sequence: 1, activeIds: [] as string[], items: [] as Array<Record<string, unknown>> }
    const controller = createNotifications({
      snapshot: async () => ({ ...snapshot, notifications: feed }),
      focused: () => false,
      supported: () => true,
      show: (payload: Record<string, unknown>) => {
        shown.push({ title: payload.title, body: payload.body })
        return { close: () => closed.push(String(payload.body)) }
      },
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    await controller.set({ completion: true, failure: true, approval: true, title: true, sound: true })
    await controller.poll()

    // Even if a Host feed still carries active `rdy:` for an executing session or a room backing session, desktop suppresses them
    // while allowing genuine room approvals through.
    feed = {
      sequence: 4,
      activeIds: ['rdy:s-live-exec:r1', 'rdy:s-room-done:r1', 'apr:apr_room_1'],
      items: [
        {
          seq: 2,
          eventId: 'rdy:s-live-exec:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-18T12:25:00.000Z',
          active: true,
          sessionId: 's-live-exec',
          sessionTitle: 'Personal Agent 交互与 A2',
        },
        {
          seq: 3,
          eventId: 'rdy:s-room-done:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-18T12:25:00.000Z',
          active: true,
          sessionId: 's-room-done',
          sessionTitle: '专业 Reviewer · 文档助手',
        },
        {
          seq: 4,
          eventId: 'apr:apr_room_1',
          category: 'decision',
          kind: 'approval',
          at: '2026-12-18T12:27:00.000Z',
          active: true,
          sessionId: 's-room-apr',
          sessionTitle: '专业 Reviewer · 文档助手',
          targetId: 'apr_room_1',
        },
      ],
    }
    await controller.poll()
    expect(shown).toEqual([{ title: '专业 Reviewer · 文档助手', body: '有一个请求需要你处理。' }])

    // An open completion banner is retracted immediately if the session flips back to running even before activeIds drops it.
    snapshot.tasks = [{ id: 's-live-exec', title: 'Personal Agent 交互与 A2', status: 'idle', updatedAt: '2026-12-18T12:28:00.000Z' }]
    snapshot.approvals = []
    feed = {
      sequence: 5,
      activeIds: ['rdy:s-live-exec:r2'],
      items: [
        {
          seq: 5,
          eventId: 'rdy:s-live-exec:r2',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-18T12:28:00.000Z',
          active: true,
          sessionId: 's-live-exec',
          sessionTitle: 'Personal Agent 交互与 A2',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(2)
    snapshot.tasks = [{ id: 's-live-exec', title: 'Personal Agent 交互与 A2', status: 'running', updatedAt: '2026-12-18T12:29:00.000Z' }]
    await controller.poll()
    expect(closed).toContain('一个会话已完成。')
  })

  it('prevents ghost Dock badges from archived, team-member, legacy personal, muted Agent failures, and disconnected local Hosts', async () => {
    const snapshot = {
      tasks: [
        {
          id: 't-archived-wait',
          title: 'Archived waiting',
          status: 'waiting-approval',
          archived: true,
          updatedAt: '2026-12-18T12:00:00.000Z',
        },
        {
          id: 't-team-fail',
          title: 'Team member failed',
          status: 'failed',
          teamOf: { teamId: 'tem_1', leadSessionId: 'lead-1' },
          board: { group: 'attention', reason: 'failed', settle: 'r1' },
          updatedAt: '2026-12-18T12:01:00.000Z',
        },
        {
          id: 't-legacy-fail',
          title: 'Legacy assistant failed',
          status: 'failed',
          personal: { assistantId: 'old' },
          board: { group: 'attention', reason: 'failed', settle: 'r2' },
          updatedAt: '2026-12-18T12:02:00.000Z',
        },
        {
          id: 't-muted-fail',
          title: 'Muted Agent failed',
          status: 'failed',
          agent: { customAgentId: 'agt_muted' },
          board: { group: 'attention', reason: 'failed', settle: 'r3' },
          updatedAt: '2026-12-18T12:03:00.000Z',
        },
      ],
      approvals: [{ id: 'ap-archived', sessionId: 't-archived-wait', requestedAt: '2026-12-18T12:00:00.000Z' }],
      customAgents: [{ id: 'agt_muted', notifications: { completed: true, failed: false, waiting: true } }],
    }
    expect(attentionOf(snapshot).count).toBe(0)
    expect(dockBadgeCount(snapshot)).toBe(0)

    // Deduplication stays exact even past ATTENTION_LIMIT (50) live waiting sessions.
    const crowded = {
      tasks: Array.from({ length: 55 }, (_, index) => ({
        id: `crowd-${index}`,
        title: `Session ${index}`,
        status: 'waiting-approval',
        board: { group: 'attention', reason: 'failed', settle: `r${index}` },
        updatedAt: '2026-12-18T12:00:00.000Z',
      })),
      approvals: [],
    }
    expect(dockBadgeCount(crowded)).toBe(55)

    // Two consecutive failed polls (or clearLocal) clear stale local Dock badge and notify onLocalOffline.
    let current: Record<string, unknown> | undefined = {
      tasks: [{ id: 's-fail', title: 'Visible fail', status: 'failed', board: { group: 'attention', reason: 'failed', settle: 'r1' } }],
      approvals: [],
    }
    const badge = vi.fn()
    const onLocalOffline = vi.fn()
    const controller = createNotifications({
      snapshot: async () => current,
      focused: () => true,
      supported: () => true,
      show: vi.fn(),
      open: vi.fn(),
      badge,
      onLocalOffline,
    })
    cleanup.push(() => controller.close())

    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(1)

    // First transient failure does not flicker badge; second clears it and marks local offline.
    current = undefined
    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(1)
    expect(onLocalOffline).not.toHaveBeenCalled()

    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(0)
    expect(onLocalOffline).toHaveBeenCalledTimes(1)

    // Recovery restores exact count, and clearLocal clears immediately on Host stop.
    current = {
      tasks: [{ id: 's-fail', title: 'Visible fail', status: 'failed', board: { group: 'attention', reason: 'failed', settle: 'r1' } }],
      approvals: [],
    }
    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(1)
    controller.clearLocal()
    expect(badge).toHaveBeenLastCalledWith(0)
    expect(onLocalOffline).toHaveBeenCalledTimes(2)
  })

  it('reads a Host conditionally on its last answer, and never answers with it after a failure or for another instance', async () => {
    type Answer = { status: number; etag?: string; instance?: string; json?: unknown }
    const body = (instanceId: string) => ({ instanceId, tasks: [], approvals: [] })
    const host = (answers: Array<Answer | Error>) => {
      const asked: Array<string | undefined> = []
      const read = createAttentionReader(async (headers: Record<string, string>) => {
        asked.push(headers['if-none-match'])
        const answer = answers.shift()!
        if (answer instanceof Error) throw answer
        return {
          status: answer.status,
          headers: new Headers({
            ...(answer.etag ? { etag: answer.etag } : {}),
            ...(answer.instance ? { 'x-latch-instance': answer.instance } : {}),
          }),
          json: answer.json,
        }
      })
      return { asked, read }
    }
    const full = (etag: string, instanceId = 'one'): Answer => ({ status: 200, etag, json: body(instanceId) })
    const same = (instance = 'one'): Answer => ({ status: 304, instance })

    const steady = host([full('"a"'), same(), same(), full('"b"'), same()])
    const first = await steady.read()
    expect(first).toEqual(body('one'))
    expect(await steady.read()).toBe(first)
    expect(await steady.read()).toBe(first)
    const second = await steady.read()
    expect(second).not.toBe(first)
    expect(await steady.read()).toBe(second)
    expect(steady.asked).toEqual([undefined, '"a"', '"a"', '"a"', '"b"'])

    // After a refusal or a read that broke off, the next one asks for everything.
    for (const failure of [{ status: 502, json: { error: 'host-unavailable' } }, new Error('timeout')]) {
      const failing = host([full('"a"'), failure, full('"a"')])
      await failing.read()
      if (failure instanceof Error) await expect(failing.read()).rejects.toThrow('timeout')
      else expect(await failing.read()).toBeUndefined()
      expect(await failing.read()).toEqual(body('one'))
      expect(failing.asked).toEqual([undefined, '"a"', undefined])
    }
    // A 304 of another Host instance says nothing of the body held, and one that was not asked for has no body.
    const restarted = host([full('"a"'), same('two'), full('"c"', 'two'), same('two')])
    await restarted.read()
    const fresh = await restarted.read()
    expect(fresh).toEqual(body('two'))
    expect(await restarted.read()).toBe(fresh)
    expect(restarted.asked).toEqual([undefined, '"a"', undefined, '"c"'])
    expect(await host([same()]).read()).toBeUndefined()
    // An older Host without the tag is read in full every time.
    const older = host([
      { status: 200, json: body('one') },
      { status: 200, json: body('one') },
    ])
    await older.read()
    await older.read()
    expect(older.asked).toEqual([undefined, undefined])
  })

  it('does nothing for the snapshot it already applied, and applies it again once its marks were cleared or worded anew', async () => {
    let reachable = true
    const badge = vi.fn()
    const onSnapshot = vi.fn()
    const controller = createNotifications({
      snapshot: createAttentionReader(async (headers: Record<string, string>) => {
        if (!reachable) return { status: 502, headers: new Headers(), json: {} }
        if (headers['if-none-match'] === '"a"') return { status: 304, headers: new Headers({ 'x-latch-instance': 'one' }) }
        const json = { instanceId: 'one', tasks: [{ id: 'a', title: 'A', status: 'waiting-approval' }], approvals: [] }
        return { status: 200, headers: new Headers({ etag: '"a"' }), json }
      }),
      focused: () => true,
      supported: () => true,
      show: vi.fn(),
      open: vi.fn(),
      badge,
      onSnapshot,
    })
    cleanup.push(() => controller.close())
    await controller.poll()
    await controller.poll()
    expect(onSnapshot).toHaveBeenCalledTimes(1)
    expect(badge.mock.calls).toEqual([[1]])

    // The Host stopped and is back unchanged: the tray and the Dock are filled again.
    controller.clearLocal()
    expect(badge).toHaveBeenLastCalledWith(0)
    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(1)
    expect(onSnapshot).toHaveBeenCalledTimes(2)
    reachable = false
    await controller.poll()
    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(0)
    reachable = true
    await controller.poll()
    expect(badge).toHaveBeenLastCalledWith(1)
    expect(onSnapshot).toHaveBeenCalledTimes(3)

    // The tray words its rows when it is given a snapshot.
    let languages = ['en']
    // Following the system writes no preference.
    const locale = createLocale('', () => languages)
    cleanup.push(async () => {
      languages = ['zh-CN']
      locale.set('system', 'zh-CN')
    })
    locale.set('system', 'en')
    await controller.poll()
    expect(onSnapshot).toHaveBeenCalledTimes(4)
  })

  it('shows session name, status + project/agent subtitle, and latest reply excerpt when titles are on, withholds excerpts when off, and honors cross-device opened and instanceId restart', async () => {
    const shown: Array<{ title: unknown; subtitle?: unknown; body: unknown }> = []
    const closed: string[] = []
    let instanceId = 'host-1'
    let feed = { sequence: 0, activeIds: [] as string[], items: [] as Array<Record<string, unknown>> }
    const controller = createNotifications({
      snapshot: async () => ({ instanceId, tasks: [], approvals: [], notifications: feed }),
      focused: () => false,
      supported: () => true,
      show: (payload: Record<string, unknown>) => {
        shown.push({ title: payload.title, subtitle: payload.subtitle, body: payload.body })
        return { close: () => closed.push(String(payload.body)) }
      },
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    await controller.set({ completion: true, failure: true, approval: true, title: true, sound: true })
    await controller.poll()

    // 1. With title ON and excerpt present: Title = session name (no subtitle/model/project), Body = latest message!
    feed = {
      sequence: 1,
      activeIds: ['rdy:s-icon:r1'],
      items: [
        {
          seq: 1,
          eventId: 'rdy:s-icon:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-21T12:40:00.000Z',
          active: true,
          private: false,
          sessionId: 's-icon',
          sessionTitle: 'Latch Icon Repository Location',
          projectName: 'latch',
          agentName: 'Antigravity',
          excerpt: '图标源位于 packages/ui/assets 与 apps/desktop/build，已整理完整路径清单。',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(1)
    expect(shown[0]).toEqual({
      title: 'Latch Icon Repository Location',
      subtitle: undefined,
      body: '图标源位于 packages/ui/assets 与 apps/desktop/build，已整理完整路径清单。',
    })
    expect(activeReadyIds({ notifications: feed })).toEqual(['rdy:s-icon:r1'])

    // 2. Opening the session on iPhone (`opened: true`) retracts the macOS banner AND clears Dock/Tray activeReadyIds!
    feed = {
      sequence: 2,
      activeIds: ['rdy:s-icon:r1'],
      items: [{ ...feed.items[0], opened: true }],
    }
    await controller.poll()
    expect(closed).toEqual(['图标源位于 packages/ui/assets 与 apps/desktop/build，已整理完整路径清单。'])
    expect(activeReadyIds({ notifications: feed })).toEqual([])

    // 3. With title OFF (privacy default), title, project, agent and excerpt are all strictly withheld.
    await controller.set({ completion: true, failure: true, approval: true, title: false, sound: true })
    feed = {
      sequence: 3,
      activeIds: ['rdy:s-priv-check:r1'],
      items: [
        ...feed.items,
        {
          seq: 3,
          eventId: 'rdy:s-priv-check:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-21T12:41:00.000Z',
          active: true,
          private: false,
          sessionId: 's-priv-check',
          sessionTitle: 'Sensitive Title',
          projectName: 'latch',
          agentName: 'Codex',
          excerpt: '这段最新回复在隐藏标题时绝不能出现在横幅里。',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(2)
    expect(shown[1]).toEqual({
      title: '会话已完成',
      subtitle: undefined,
      body: '一个会话已完成。',
    })

    // 3b. Long titles and long excerpts truncate with an ellipsis (`…`), and failed excerpts keep a failure prefix.
    await controller.set({ completion: true, failure: true, approval: true, title: true, sound: true })
    feed = {
      sequence: 4,
      activeIds: ['err:s-long:r1'],
      items: [
        ...feed.items,
        {
          seq: 4,
          eventId: 'err:s-long:r1',
          category: 'problem',
          kind: 'failed',
          endReason: 'process-exited',
          at: '2026-12-21T12:41:30.000Z',
          active: true,
          private: false,
          sessionId: 's-long',
          sessionTitle: '超长会话标题'.repeat(20),
          projectName: 'latch',
          agentName: 'Antigravity',
          excerpt: '这是一段非常长的最新回复内容用来验证桌面端通知正文的省略号截断行为'.repeat(6),
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(3)
    expect([...String(shown[2]!.title)]).toHaveLength(80)
    expect(String(shown[2]!.title).endsWith('…')).toBe(true)
    expect(shown[2]!.subtitle).toBeUndefined()
    expect(String(shown[2]!.body).startsWith('进程异常退出：')).toBe(true)
    expect(String(shown[2]!.body).endsWith('…')).toBe(true)
    expect([...String(shown[2]!.body)].length).toBeLessThanOrEqual(120)

    // 4. Host restart (`instanceId` changes) re-baselines cleanly even when sequence jumps above the previous watermark.
    instanceId = 'host-2'
    feed = {
      sequence: 5,
      activeIds: ['rdy:s-old-seed:r1'],
      items: [
        {
          seq: 5,
          eventId: 'rdy:s-old-seed:r1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-21T12:42:00.000Z',
          active: true,
          private: false,
          sessionId: 's-old-seed',
          sessionTitle: 'Pre-existing after restart',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(3)
  })

  it('delivers current-turn excerpts only over local host.sock attention snapshots and renders real desktop banners', async () => {
    const plugin: HarnessPlugin = {
      id: 'notif-excerpt-real',
      name: 'Notification Excerpt Fixture',
      version: '1',
      description: 'Isolated real-Host notification excerpt fixture.',
      activate(context) {
        context.registerProvider({
          id: 'notif-excerpt-real',
          name: 'Notification Excerpt Fixture',
          model: 'fixture',
          async *stream({ messages }) {
            const prompt = messages.findLast(message => message.role === 'user')?.content ?? ''
            if (prompt.includes('FAIL_TURN_2')) throw new Error('Second turn failed without reply')
            yield {
              type: 'text',
              text: '### 完成\n已定位 `packages/ui/assets` 图标目录，共 **4** 个导出尺寸。',
            }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const testHost = await startTestHost({ plugins: [plugin] })
    cleanup.push(() => testHost.close())
    const owner = await testHost.enroll({ listener: 'unix', scopes: ['view', 'run'], dataScope: 'all' })
    const remote = await testHost.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'all' })

    const shown: Array<{ title: unknown; subtitle?: unknown; body: unknown }> = []
    const controller = createNotifications({
      snapshot: () => owner.json<AppSnapshot>('snapshot?part=attention'),
      focused: () => false,
      supported: () => true,
      show: (payload: Record<string, unknown>) => {
        shown.push({ title: payload.title, subtitle: payload.subtitle, body: payload.body })
        return { close: vi.fn() }
      },
      open: vi.fn(),
    })
    cleanup.push(() => controller.close())
    await controller.set({ completion: true, failure: true, approval: true, title: true, sound: true })
    // Seed baseline snapshot over host.sock.
    await controller.poll()

    // Turn 1 finishes with Markdown reply: host.sock receives cleaned excerpt, loopback attention strips it.
    const created = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        prompt: 'Latch Icon Repository Location',
        requestId: randomUUID(),
        mode: 'chat',
        model: { providerId: 'notif-excerpt-real', model: 'fixture' },
      },
    })
    await vi.waitFor(async () => expect((await testHost.host.bridge.detail(created.sessionId)).summary.status).toBe('idle'))
    const localAttention = await owner.json<AppSnapshot>('snapshot?part=attention')
    const remoteAttention = await remote.json<AppSnapshot>('snapshot?part=attention')
    const localItem = localAttention.notifications?.items.find(item => item.sessionId === created.sessionId)
    const remoteItem = remoteAttention.notifications?.items.find(item => item.sessionId === created.sessionId)
    expect(localItem?.excerpt).toBe('完成 已定位 packages/ui/assets 图标目录，共 4 个导出尺寸。')
    expect(remoteItem?.excerpt).toBeUndefined()

    await controller.poll()
    expect(shown).toHaveLength(1)
    expect(shown[0]).toEqual({
      title: 'Latch Icon Repository Location',
      subtitle: undefined,
      body: '完成 已定位 packages/ui/assets 图标目录，共 4 个导出尺寸。',
    })

    // Turn 2 fails without assistant output: Host must NOT recycle Turn 1's reply excerpt onto the failure banner!
    await owner.json(`tasks/${encodeURIComponent(created.sessionId)}/prompt`, {
      method: 'POST',
      body: { prompt: 'FAIL_TURN_2', requestId: randomUUID() },
    })
    await vi.waitFor(async () => expect((await testHost.host.bridge.detail(created.sessionId)).summary.status).toBe('failed'))
    await controller.poll()
    expect(shown).toHaveLength(2)
    expect(shown[1]).toEqual({
      title: 'Latch Icon Repository Location',
      subtitle: undefined,
      body: '一个会话失败了。',
    })
  })

  it('delivers privacy-aware room-mention, room-ready and room-limit desktop banners and routes clicks via openRoom', async () => {
    const shown: Array<{ title: unknown; subtitle?: unknown; body: unknown; click?: () => void }> = []
    const open = vi.fn()
    const openRoom = vi.fn()
    const badges: string[] = []
    let feed = { sequence: 0, activeIds: [] as string[], items: [] as Array<Record<string, unknown>> }

    const controller = createNotifications({
      snapshot: async () => ({ tasks: [], approvals: [], notifications: feed }),
      focused: () => false,
      supported: () => true,
      badge: (text: string) => badges.push(text),
      show: (payload: Record<string, unknown>) => {
        shown.push({
          title: payload.title,
          subtitle: payload.subtitle,
          body: payload.body,
          click: payload.onClick as (() => void) | undefined,
        })
        return { close: vi.fn() }
      },
      open,
      openRoom,
    })
    cleanup.push(() => controller.close())

    // 1. Default `title: false` -> withholds room name, speaker name, and excerpt strictly.
    await controller.set({ completion: true, failure: true, approval: true, title: false, sound: true })
    await controller.poll()

    const validRoomId = `rm_${'1'.repeat(22)}`
    const validMsg1 = `rmsg_${'a'.repeat(18)}`
    const validMsg2 = `rmsg_${'b'.repeat(18)}`

    feed = {
      sequence: 1,
      activeIds: [`rdy:at:${validRoomId}:${validMsg1}`],
      items: [
        {
          seq: 1,
          eventId: `rdy:at:${validRoomId}:${validMsg1}`,
          category: 'ready',
          kind: 'room-mention',
          at: '2026-12-25T10:00:00.000Z',
          active: true,
          private: true,
          roomId: validRoomId,
          targetId: validMsg1,
          sessionTitle: '机密架构群',
          agentName: '架构师',
          excerpt: '@用户 密钥轮换窗口定在今晚吗？',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({
      title: '有人 @ 你',
      body: '聊天室中有成员 @ 了你。',
    })
    shown[0]!.click?.()
    expect(openRoom).toHaveBeenCalledWith(validRoomId, validMsg1, `rdy:at:${validRoomId}:${validMsg1}`)
    expect(open).not.toHaveBeenCalled()

    // 2. With `title: true` -> shows room title, speaker-prefixed excerpt, and counts `room-limit` in Dock badge.
    await controller.set({ completion: true, failure: true, approval: true, title: true, sound: true })
    feed = {
      sequence: 2,
      activeIds: [`rdy:at:${validRoomId}:${validMsg2}`, `lim:room:${validRoomId}:p1`],
      items: [
        ...feed.items,
        {
          seq: 2,
          eventId: `rdy:at:${validRoomId}:${validMsg2}`,
          category: 'ready',
          kind: 'room-mention',
          at: '2026-12-25T10:01:00.000Z',
          active: true,
          private: true,
          roomId: validRoomId,
          targetId: validMsg2,
          sessionTitle: '支付协同室',
          agentName: '架构师',
          excerpt: '@用户 请确认超时参数。',
        },
        {
          seq: 3,
          eventId: `lim:room:${validRoomId}:p1`,
          category: 'decision',
          kind: 'room-limit',
          at: '2026-12-25T10:01:05.000Z',
          active: true,
          private: true,
          roomId: validRoomId,
          sessionTitle: '支付协同室',
        },
      ],
    }
    await controller.poll()
    expect(shown).toHaveLength(3)
    expect(shown[1]).toMatchObject({
      title: '支付协同室',
      body: '架构师：@用户 请确认超时参数。',
    })
    expect(shown[2]).toMatchObject({
      title: '支付协同室',
      body: '聊天室连续自动回应已达上限，需要你确认。',
    })
    expect(badges.at(-1)).toBe(1)
  })
})
