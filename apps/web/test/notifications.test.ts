import { describe, expect, it, vi } from 'vitest'
import { decideNotificationPresentation, type AgentRoomSummary, type HostNotificationsView, type TaskSummary } from '@latch-code/protocol'
import { createBrowserNotifications, type BrowserNotificationEnv } from '../src/core/browserNotifications.ts'
import {
  addLedgerIds,
  buildNotificationCenter,
  emptyNotificationLedger,
  filterNotificationEntries,
  isActionRequiredEntry,
  mergeRemoteNotifications,
  notificationDescription,
  remoteWorkItemOf,
} from '../src/core/notificationCenter.ts'

function createHarness(initialPermission: NotificationPermission = 'granted') {
  let permission: NotificationPermission = initialPermission
  let clock = 1_000
  const storage = new Map<string, string>()
  const shown: Array<{
    id: string
    title: string
    body: string
    silent?: boolean
    closed: boolean
    click: () => void
  }> = []
  let requestCalls = 0
  let nextPermissionResult: NotificationPermission = 'granted'

  const env: BrowserNotificationEnv = {
    supported: () => true,
    permission: () => permission,
    requestPermission: async () => {
      requestCalls += 1
      permission = nextPermissionResult
      return permission
    },
    show: ({ id, title, body, silent, onClick }) => {
      const record = { id, title, body, ...(silent !== undefined ? { silent } : {}), closed: false, click: onClick }
      shown.push(record)
      return {
        close: () => {
          record.closed = true
        },
      }
    },
    read: key => storage.get(key) ?? null,
    write: (key, value) => {
      storage.set(key, value)
    },
    now: () => clock,
  }

  return {
    env,
    shown,
    storage,
    advance: (ms: number) => {
      clock += ms
    },
    setPermission: (next: NotificationPermission) => {
      permission = next
    },
    setRequestOutcome: (next: NotificationPermission) => {
      nextPermissionResult = next
    },
    requestCalls: () => requestCalls,
  }
}

describe('browser notifications', () => {
  const decisionFeed = (sequence: number): HostNotificationsView => ({
    sequence,
    activeIds: [`apr:${sequence}`],
    items: [
      {
        seq: sequence,
        eventId: `apr:${sequence}`,
        category: 'decision',
        kind: 'approval',
        at: '2026-12-08T10:00:00.000Z',
        active: true,
        sessionId: 'sess-bg',
        targetId: `a${sequence}`,
      },
    ],
  })

  it('offers notifications once a decision came in the background and the browser was never asked, and asks only from the offer', async () => {
    const harness = createHarness('default')
    harness.setRequestOutcome('granted')
    const controller = createBrowserNotifications('latch.test.offer', harness.env)
    const views: Array<boolean | undefined> = []
    controller.subscribeState(view => views.push(view.offer))
    controller.observe({ notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false, visibleSessionId: null })
    // A decision while the page is in front is seen there: nothing to offer.
    controller.observe({ notifications: decisionFeed(2) }, { appFocused: true, visibleSessionId: null })
    expect((await controller.get()).offer).toBeUndefined()
    controller.observe({ notifications: decisionFeed(3) }, { appFocused: false, visibleSessionId: null })
    expect((await controller.get()).offer).toBe(true)
    expect(views).toEqual([true])
    // Seeing the decision never asks the browser by itself.
    expect(harness.requestCalls()).toBe(0)

    const enabled = await controller.enableFromOffer()
    expect(harness.requestCalls()).toBe(1)
    expect(enabled).toMatchObject({
      approval: true,
      completion: true,
      failure: true,
      title: false,
      consent: 'accepted',
      permission: 'granted',
    })
    expect(enabled?.offer).toBeUndefined()
  })

  it('says the browser refused, and stops offering once the person closes the offer', async () => {
    const refused = createHarness('default')
    refused.setRequestOutcome('denied')
    const blocked = createBrowserNotifications('latch.test.offer-denied', refused.env)
    blocked.observe({ notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false, visibleSessionId: null })
    blocked.observe({ notifications: decisionFeed(2) }, { appFocused: false, visibleSessionId: null })
    expect(await blocked.enableFromOffer()).toMatchObject({ approval: false, permission: 'denied', consent: 'declined' })

    const harness = createHarness('default')
    const controller = createBrowserNotifications('latch.test.offer-closed', harness.env)
    controller.observe({ notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false, visibleSessionId: null })
    controller.observe({ notifications: decisionFeed(2) }, { appFocused: false, visibleSessionId: null })
    expect(controller.declineOffer()).toMatchObject({ consent: 'declined' })
    controller.observe({ notifications: decisionFeed(3) }, { appFocused: false, visibleSessionId: null })
    expect((await controller.get()).offer).toBeUndefined()
    expect(harness.requestCalls()).toBe(0)
  })

  it('requests browser permission on explicit opt-in and reflects denied permissions accurately', async () => {
    const harness = createHarness('default')
    harness.setRequestOutcome('granted')
    const controller = createBrowserNotifications('latch.test.notifications', harness.env)

    const granted = await controller.set({ approval: true, completion: false, title: true })
    expect(harness.requestCalls()).toBe(1)
    expect(granted).toEqual({
      approval: true,
      completion: false,
      failure: false,
      title: true,
      sound: true,
      supported: true,
      consent: 'accepted',
      permission: 'granted',
    })

    const deniedHarness = createHarness('default')
    deniedHarness.setRequestOutcome('denied')
    const deniedController = createBrowserNotifications('latch.test.denied', deniedHarness.env)
    const denied = await deniedController.set({ approval: true, completion: true, failure: true, title: false, sound: true })
    expect(denied).toEqual({
      approval: false,
      completion: false,
      failure: false,
      title: false,
      sound: true,
      supported: true,
      consent: 'declined',
      permission: 'denied',
    })
  })

  it('auto-enables both switches on first background decision or completion, suppresses focused window duplicates, and retracts resolved stateful items without closing completions early', async () => {
    const harness = createHarness('granted')
    const controller = createBrowserNotifications('latch.test.feed', harness.env)
    const opened: string[] = []
    controller.subscribe(id => opened.push(id))

    const initial: HostNotificationsView = {
      sequence: 1,
      activeIds: [],
      items: [],
    }
    controller.observe({ notifications: initial }, { appFocused: true, visibleSessionId: null })
    expect(harness.shown).toHaveLength(0)

    // Focused window: only the in-app capsule notifies, never a duplicate OS notification.
    const focusedApproval: HostNotificationsView = {
      sequence: 2,
      activeIds: ['apr:a1'],
      items: [
        {
          seq: 2,
          eventId: 'apr:a1',
          category: 'decision',
          kind: 'approval',
          at: '2026-12-01T10:00:00.000Z',
          active: true,
          sessionId: 'sess-focused',
          targetId: 'a1',
          sessionTitle: '前台会话',
        },
      ],
    }
    controller.observe({ notifications: focusedApproval }, { appFocused: true, visibleSessionId: 'other-sess' })
    expect(harness.shown).toHaveLength(0)

    // Background window: first approval turns on both switches (`approval` and `completion`) and shows an OS notification.
    const backgroundApproval: HostNotificationsView = {
      sequence: 3,
      activeIds: ['apr:a2'],
      items: [
        {
          seq: 3,
          eventId: 'apr:a2',
          category: 'decision',
          kind: 'plan-approval',
          at: '2026-12-01T10:01:00.000Z',
          active: true,
          sessionId: 'sess-bg',
          targetId: 'a2',
          sessionTitle: '重构通知系统',
        },
      ],
    }
    controller.observe({ notifications: backgroundApproval }, { appFocused: false, visibleSessionId: null })
    expect(harness.shown).toHaveLength(1)
    expect(harness.shown[0]).toMatchObject({
      id: 'apr:a2',
      title: '方案待确认',
      body: '实现方案已就绪，需要你确认。',
      closed: false,
    })
    expect(await controller.get()).toMatchObject({
      approval: true,
      completion: true,
      consent: 'accepted',
    })

    // Enable session titles; approval resolves on another device AND session finishes in the same snapshot!
    await controller.set({ approval: true, completion: true, title: true })
    const approvedAndDone: HostNotificationsView = {
      sequence: 4,
      activeIds: [],
      items: [
        {
          seq: 4,
          eventId: 'cmp:sess-bg:run-1',
          category: 'ready',
          kind: 'completed',
          at: '2026-12-01T10:02:00.000Z',
          active: false,
          sessionId: 'sess-bg',
          sessionTitle: '重构通知系统',
        },
      ],
    }
    controller.observe({ notifications: approvedAndDone }, { appFocused: false, visibleSessionId: null })
    // Stateful approval notification retracted immediately; completion notification shown with sanitized title!
    expect(harness.shown[0]!.closed).toBe(true)
    expect(harness.shown).toHaveLength(2)
    expect(harness.shown[1]).toMatchObject({
      id: 'cmp:sess-bg:run-1',
      title: '重构通知系统',
      body: '一个会话已完成。',
      closed: false,
    })

    // Subsequent background snapshot poll does NOT prematurely close the edge-triggered completion notification!
    controller.observe({ notifications: { sequence: 5, activeIds: [], items: [] } }, { appFocused: false, visibleSessionId: null })
    expect(harness.shown[1]!.closed).toBe(false)

    // Clicking the notification dispatches the session ID, and viewing that session in foreground retracts it.
    harness.shown[1]!.click()
    expect(opened).toEqual(['sess-bg'])
    controller.observe({ notifications: { sequence: 5, activeIds: [], items: [] } }, { appFocused: true, visibleSessionId: 'sess-bg' })
    expect(harness.shown[1]!.closed).toBe(true)
  })

  it('routes presentation between system notification and non-modal in-app capsule without duplication', () => {
    const decisionItem = { category: 'decision' as const, sessionId: 'sess-2' }
    const prefs = { approval: true, completion: true }
    // Focused & viewing another session -> in-app capsule only.
    expect(
      decideNotificationPresentation(
        decisionItem,
        {
          appFocused: true,
          workspaceActive: true,
          visibleSessionId: 'sess-1',
        },
        prefs,
      ),
    ).toBe('in-app')
    // Focused & already viewing that exact session -> none.
    expect(
      decideNotificationPresentation(
        decisionItem,
        {
          appFocused: true,
          workspaceActive: true,
          visibleSessionId: 'sess-2',
        },
        prefs,
      ),
    ).toBe('none')
    // Unfocused / backgrounded -> OS system notification only.
    expect(
      decideNotificationPresentation(
        decisionItem,
        {
          appFocused: false,
          workspaceActive: true,
          visibleSessionId: 'sess-2',
        },
        prefs,
      ),
    ).toBe('system')
    // Separate failure toggle works independently of completion toggle.
    expect(
      decideNotificationPresentation(
        { category: 'problem', sessionId: 'sess-3' },
        { appFocused: false, workspaceActive: true, visibleSessionId: null },
        { approval: false, completion: false, failure: true },
      ),
    ).toBe('system')
    expect(
      decideNotificationPresentation(
        { category: 'ready', sessionId: 'sess-3' },
        { appFocused: false, workspaceActive: true, visibleSessionId: null },
        { approval: false, completion: false, failure: true },
      ),
    ).toBe('none')
  })

  it('supports browser test notifications and separate failure/sound controls via OS notification silent flag', async () => {
    const harness = createHarness('granted')
    const controller = createBrowserNotifications('latch.test.sound', harness.env)
    await controller.set({ approval: false, completion: false, failure: true, title: true, sound: true })
    expect(await controller.test()).toBe(true)
    expect(harness.shown).toHaveLength(1)
    expect(harness.shown[0]).toMatchObject({ title: 'Latch', body: '这是一条测试通知。', silent: false })

    controller.observe({ notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false })
    controller.observe(
      {
        notifications: {
          sequence: 3,
          activeIds: ['err:s1:r1'],
          items: [
            {
              seq: 2,
              eventId: 'rdy:s2:r1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-01T10:00:00.000Z',
              active: true,
              sessionId: 's2',
              sessionTitle: 'Ignored finish',
            },
            {
              seq: 3,
              eventId: 'err:s1:r1',
              category: 'problem',
              kind: 'failed',
              endReason: 'process-exited',
              at: '2026-12-01T10:00:01.000Z',
              active: true,
              sessionId: 's1',
              sessionTitle: 'Deploy Worker',
              projectName: 'Latch',
            },
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown).toHaveLength(2)
    expect(harness.shown[1]).toMatchObject({
      title: 'Deploy Worker',
      body: '一个会话的进程意外退出，点击查看。',
      silent: false,
    })

    // Turning sound off silences both test and background OS notifications.
    await controller.set({ approval: false, completion: false, failure: true, title: true, sound: false })
    expect(await controller.test()).toBe(true)
    expect(harness.shown[2]).toMatchObject({ title: 'Latch', body: '这是一条测试通知。', silent: true })
    controller.observe(
      {
        notifications: {
          sequence: 4,
          activeIds: ['err:s3:r1'],
          items: [
            {
              seq: 4,
              eventId: 'err:s3:r1',
              category: 'problem',
              kind: 'failed',
              at: '2026-12-01T10:00:05.000Z',
              active: true,
              sessionId: 's3',
              sessionTitle: 'Silent Worker',
            },
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown[3]).toMatchObject({ title: 'Silent Worker', silent: true })
  })

  it('withholds titles, projects, agents and excerpts when titles are off, and words a remote delegation as one', async () => {
    const harness = createHarness('granted')
    const controller = createBrowserNotifications('latch.test.titles', harness.env)
    await controller.set({ approval: true, completion: true, failure: true, title: false, sound: false })
    controller.observe({ notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false })
    const item = (seq: number, eventId: string, extra: Record<string, unknown>) => ({
      seq,
      eventId,
      category: 'ready' as const,
      kind: 'completed' as const,
      at: '2026-12-01T10:00:00.000Z',
      active: true,
      sessionTitle: 'Secret plan',
      projectName: 'Latch',
      ...extra,
    })
    controller.observe(
      {
        notifications: {
          sequence: 4,
          activeIds: [],
          items: [
            item(2, 'rdy:s1:r1', { sessionId: 's1', private: false }),
            item(3, 'rdy:s2:r1', { sessionId: 's2', private: true }),
            item(4, 'rwd:pst_1', { itemId: 'itm_1', private: false }),
            // An older Host marks nothing, not even a private session's item: it names nothing either.
            item(5, 'rdy:s3:r1', { sessionId: 's3', agentName: 'Codex' }),
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown.map(({ title, body }) => ({ title, body }))).toEqual([
      { title: '会话已完成', body: '一个会话已完成。' },
      { title: '会话已完成', body: '一个会话已完成。' },
      { title: '会话已完成', body: '其他电脑上的任务已完成。' },
      { title: '会话已完成', body: '一个会话已完成。' },
    ])
  })

  it('opens the 待办 of a delegation on a work computer from its notification, as the notification center does', async () => {
    const harness = createHarness('granted')
    const controller = createBrowserNotifications('latch.test.items', harness.env)
    await controller.set({ approval: true, completion: true, failure: true, title: false, sound: false })
    const sessions = vi.fn()
    const items = vi.fn()
    controller.subscribe(sessions)
    controller.subscribeWorkItem(items)
    controller.observe({ notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false })
    const delegation = (seq: number, eventId: string, extra: Record<string, unknown>) => ({
      seq,
      eventId,
      category: 'decision' as const,
      kind: 'approval' as const,
      at: '2026-12-01T10:00:00.000Z',
      active: true,
      ...extra,
    })
    controller.observe(
      {
        notifications: {
          sequence: 4,
          activeIds: ['rwa:pst_1:2', 'rwd:pst_2'],
          items: [
            delegation(2, 'rwa:pst_1:2', { itemId: 'itm_1' }),
            delegation(3, 'rwd:pst_2', { kind: 'completed', category: 'ready', itemId: 'itm_2', sessionId: 'ses_2' }),
            delegation(4, 'rdy:ses_3:r', { kind: 'completed', category: 'ready', itemId: 'itm_3' }),
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown).toHaveLength(3)
    harness.shown[0]!.click()
    expect(items).toHaveBeenCalledExactlyOnceWith('itm_1', 'rwa:pst_1:2')
    expect(harness.shown[0]!.closed).toBe(true)
    // A row with its own session keeps opening the session; any other row with an item opens no 待办.
    harness.shown[1]!.click()
    harness.shown[2]!.click()
    expect(items).toHaveBeenCalledTimes(1)
    expect(sessions).toHaveBeenCalledExactlyOnceWith('ses_2', undefined)
  })
})

describe('notification center model', () => {
  it('words a delegation on a work computer as such and opens its 待办, never a session', () => {
    const remote = { eventId: 'rwa:pst_1:2', kind: 'approval' as const, itemId: 'itm_1' }
    expect(notificationDescription(remote)).toBe('其他电脑上的任务需要你审批，请到那台电脑处理')
    expect(notificationDescription({ ...remote, eventId: 'rwd:pst_1', kind: 'completed' })).toBe('其他电脑上的任务已完成')
    expect(notificationDescription({ ...remote, eventId: 'rwf:pst_1', kind: 'failed' })).toBe('其他电脑上的任务执行失败')
    expect(remoteWorkItemOf(remote)).toBe('itm_1')
    // A session's own row keeps its words and its session.
    expect(notificationDescription({ ...remote, eventId: 'apr:x', sessionId: 'ses_1' })).toBe('需要你审批')
    expect(remoteWorkItemOf({ ...remote, sessionId: 'ses_1' })).toBeUndefined()
    expect(remoteWorkItemOf({ eventId: 'rdy:ses_1:r', itemId: 'itm_1' })).toBeUndefined()
  })

  const makeTask = (overrides: Partial<TaskSummary> & { id: string }): TaskSummary => ({
    harnessId: 'codex',
    title: 'Fix notifications',
    status: 'idle',
    updatedAt: '2026-12-01T12:00:00.000Z',
    workspaceId: 'ws-1',
    ...overrides,
  })

  it('drops stale and locally inferred completions for removed Agents only after receiving their roster', () => {
    const agent = { customAgentId: 'gone' }
    const tasks = [
      makeTask({ id: 'from-host', agent, runOutcome: 'completed' }),
      makeTask({ id: 'inferred', generalChat: true, runOutcome: 'completed' }),
      makeTask({ id: 'work', agent, itemId: 'item', runOutcome: 'completed' }),
      makeTask({ id: 'scheduled', agent, automationId: 'schedule', runOutcome: 'completed' }),
      makeTask({ id: 'asking', agent, status: 'running', pendingQuestions: 1 }),
      makeTask({
        id: 'unknown',
        agent,
        status: 'interrupted',
        board: { group: 'attention', reason: 'unknown' },
        runEnd: { reason: 'forced-stop', at: '2026-12-01T12:00:00Z', unknownResultCount: 1 },
      }),
    ]
    const notifications: HostNotificationsView = {
      sequence: 1,
      activeIds: ['rdy:from-host:run'],
      items: [
        {
          seq: 1,
          eventId: 'rdy:from-host:run',
          category: 'ready',
          kind: 'completed',
          sessionId: 'from-host',
          at: tasks[0]!.updatedAt,
          active: true,
        },
      ],
    }
    const options = { ledger: emptyNotificationLedger(), isSessionUnread: () => true }
    const snapshot = { tasks, approvals: [], notifications }
    expect(buildNotificationCenter(snapshot, options).readyUnreadCount).toBe(4)
    const after = buildNotificationCenter({ ...snapshot, customAgents: [] }, options)
    expect(after.entries.map(entry => entry.sessionId).sort()).toEqual(['asking', 'scheduled', 'unknown', 'work'])
    expect(after.readyUnreadCount).toBe(2)
    expect(after.badgeCount).toBe(4)
  })

  it('merges Host feed with live pending decisions/failures/unread completions, computes exact counts, and respects read/dismiss state', () => {
    const tasks: TaskSummary[] = [
      makeTask({ id: 't-apr', title: 'Approve deploy', status: 'waiting-approval', updatedAt: '2026-12-01T12:01:00.000Z' }),
      makeTask({
        id: 't-fail',
        title: 'Broken build',
        status: 'failed',
        runOutcome: 'failed',
        runEnd: { reason: 'login-required', at: '2026-12-01T12:02:00.000Z' },
        board: { group: 'attention', reason: 'failed', settle: 'r-fail' },
        updatedAt: '2026-12-01T12:02:00.000Z',
      }),
      makeTask({
        id: 't-done',
        title: 'Refactor auth',
        status: 'idle',
        runOutcome: 'completed',
        updatedAt: '2026-12-01T12:03:00.000Z',
      }),
    ]
    const snapshot = {
      tasks,
      approvals: [{ id: 'ap-1', sessionId: 't-apr', toolName: 'shell', reason: 'run', requestedAt: '2026-12-01T12:01:00.000Z' }],
      catalog: {
        workspaces: [{ id: 'ws-1', name: 'Latch', path: '/tmp/latch', available: true }],
        harnesses: [{ id: 'codex', capabilities: { display: { label: 'Codex' } } }],
      } as never,
      notifications: {
        sequence: 2,
        activeIds: ['apr:ap-1', 'err:t-fail:r-fail', 'rdy:t-done:r-done'],
        items: [
          {
            seq: 1,
            eventId: 'rdy:t-done:r-done',
            category: 'ready' as const,
            kind: 'completed' as const,
            at: '2026-12-01T12:03:00.000Z',
            active: true,
            sessionId: 't-done',
            sessionTitle: 'Refactor auth',
            projectName: 'Latch',
            agentName: 'Codex',
          },
        ],
      },
    }

    const summary = buildNotificationCenter(snapshot, {
      ledger: emptyNotificationLedger(),
      isSessionUnread: task => task.id === 't-done',
    })

    expect(summary.decisionCount).toBe(1)
    expect(summary.problemCount).toBe(1)
    expect(summary.readyUnreadCount).toBe(1)
    expect(summary.badgeCount).toBe(3)
    expect(summary.unreadCount).toBe(2)
    expect(summary.entries.map(e => `${e.category}:${e.sessionId}`)).toEqual(['decision:t-apr', 'problem:t-fail', 'ready:t-done'])
    expect(notificationDescription(summary.entries[1]!)).toBe('需要重新登录后才能继续')
    expect(filterNotificationEntries(summary.entries, 'problem')).toHaveLength(1)
    expect(filterNotificationEntries(summary.entries, 'ready')).toHaveLength(1)
    const unread = filterNotificationEntries(summary.entries, 'unread')
    expect(unread.map(entry => entry.sessionId)).toEqual(['t-fail', 't-done'])
    const reading = { eventId: unread[0]!.eventId, slot: 0 }
    const justRead = { ...unread[0]!, unread: false }
    expect(filterNotificationEntries([unread[1]!, justRead], 'unread', reading)).toEqual([justRead, unread[1]])
    expect(filterNotificationEntries([unread[1]!], 'unread', reading)).toEqual([unread[1]])
    expect(filterNotificationEntries([unread[1]!, justRead], 'unread')).toEqual([unread[1]])

    // Marking ready & problem items read clears their unread counts; dismissing ready hides it while live decisions stay pinned.
    const afterRead = buildNotificationCenter(snapshot, {
      ledger: {
        readIds: addLedgerIds([], ['rdy:t-done:r-done', 'err:t-fail:r-fail']),
        dismissedIds: addLedgerIds([], ['rdy:t-done:r-done', 'apr:ap-1']),
      },
      isSessionUnread: task => task.id === 't-done',
    })
    expect(afterRead.readyUnreadCount).toBe(0)
    expect(afterRead.problemCount).toBe(0)
    expect(afterRead.decisionCount).toBe(1)
    expect(afterRead.badgeCount).toBe(1)
    expect(afterRead.entries.map(e => e.eventId)).toEqual(['apr:ap-1', 'err:t-fail:r-fail'])
    expect(afterRead.entries[1]?.unread).toBe(false)
  })

  it('hides prior completions when a session resumes running, collapses multi-turn completions to one row, ignores unstarted adopted sessions, and retracts browser completion banners', async () => {
    const summary = buildNotificationCenter(
      {
        tasks: [
          makeTask({ id: 't-running', title: 'Latch Cross-Agent Review', status: 'running', updatedAt: '2026-12-01T12:10:00.000Z' }),
          makeTask({
            id: 't-multi',
            title: 'Clicking Causes Page Jump',
            status: 'idle',
            runId: 'r3',
            runOutcome: 'completed',
            updatedAt: '2026-12-01T12:09:00.000Z',
          }),
          makeTask({
            id: 't-lead',
            title: 'Team Lead',
            status: 'idle',
            runId: 'r-lead-1',
            runOutcome: 'completed',
            updatedAt: '2026-12-01T12:08:00.000Z',
          }),
          makeTask({
            id: 't-adopted',
            title: 'Adopted external session',
            status: 'idle',
            runId: undefined,
            runOutcome: undefined,
            imported: { from: 'antigravity', mode: 'native' },
            updatedAt: '2026-12-01T12:07:00.000Z',
          }),
        ],
        approvals: [],
        teams: [
          {
            id: 'tem_1',
            leadSessionId: 't-lead',
            state: 'running',
            members: [],
            createdAt: '2026-12-01T12:00:00.000Z',
            updatedAt: '2026-12-01T12:08:00.000Z',
          },
        ],
        notifications: {
          sequence: 5,
          activeIds: ['rdy:t-multi:r3'],
          items: [
            {
              seq: 1,
              eventId: 'rdy:t-running:r1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-01T12:00:00.000Z',
              active: false,
              sessionId: 't-running',
              sessionTitle: 'Latch Cross-Agent Review',
            },
            {
              seq: 2,
              eventId: 'err:t-multi:r1',
              category: 'problem',
              kind: 'failed',
              at: '2026-12-01T12:01:00.000Z',
              active: false,
              sessionId: 't-multi',
              sessionTitle: 'Clicking Causes Page Jump',
            },
            {
              seq: 3,
              eventId: 'rdy:t-multi:r2',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-01T12:05:00.000Z',
              active: false,
              sessionId: 't-multi',
              sessionTitle: 'Clicking Causes Page Jump',
            },
            {
              seq: 4,
              eventId: 'rdy:t-multi:r3',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-01T12:09:00.000Z',
              active: true,
              sessionId: 't-multi',
              sessionTitle: 'Clicking Causes Page Jump',
            },
            {
              seq: 5,
              eventId: 'rdy:t-lead:r-lead-1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-01T12:08:00.000Z',
              active: false,
              sessionId: 't-lead',
              sessionTitle: 'Team Lead',
            },
          ],
        },
      },
      {
        ledger: emptyNotificationLedger(),
        isSessionUnread: () => true,
      },
    )

    // Only t-multi's latest active settlement (`rdy:t-multi:r3`) appears!
    expect(summary.entries.map(entry => entry.eventId)).toEqual(['rdy:t-multi:r3'])
    expect(summary.readyUnreadCount).toBe(1)
    expect(summary.problemCount).toBe(0)
    expect(summary.badgeCount).toBe(1)

    // Browser OS notifications retract open completion banners when the session starts running again.
    const harness = createHarness('granted')
    const controller = createBrowserNotifications('notif-gov-key', harness.env)
    await controller.set({ completion: true, failure: true, approval: true, title: true, sound: true })
    controller.observe(
      {
        tasks: [{ id: 't-multi', status: 'running' }],
        notifications: { sequence: 3, activeIds: [], items: [] },
      },
      { appFocused: false, visibleSessionId: null },
    )
    controller.observe(
      {
        tasks: [{ id: 't-multi', status: 'idle' }],
        notifications: {
          sequence: 4,
          activeIds: ['rdy:t-multi:r3'],
          items: [
            {
              seq: 4,
              eventId: 'rdy:t-multi:r3',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-01T12:09:00.000Z',
              active: true,
              sessionId: 't-multi',
              sessionTitle: 'Clicking Causes Page Jump',
            },
          ],
        },
      },
      { appFocused: false, visibleSessionId: null },
    )
    expect(harness.shown).toHaveLength(1)
    expect(harness.shown[0]?.closed).toBe(false)

    // Next turn begins -> browser completion notification closes immediately.
    controller.observe(
      {
        tasks: [{ id: 't-multi', status: 'running' }],
        notifications: {
          sequence: 4,
          activeIds: [],
          items: [
            {
              seq: 4,
              eventId: 'rdy:t-multi:r3',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-01T12:09:00.000Z',
              active: false,
              sessionId: 't-multi',
              sessionTitle: 'Clicking Causes Page Jump',
            },
          ],
        },
      },
      { appFocused: false, visibleSessionId: null },
    )
    expect(harness.shown[0]?.closed).toBe(true)
  })

  it('keeps prior quiet runs out of inferred completions, without muting a follow-up in the same chat', () => {
    const done = (id: string, runId: string) => makeTask({ id, runId, automationId: 'check', runOutcome: 'completed' })
    const list = (firstRun: string) =>
      buildNotificationCenter(
        {
          tasks: [done('first', firstRun), done('second', 'r2'), done('alert', 'r3')],
          approvals: [],
          automations: [
            {
              id: 'check',
              name: 'Monitor',
              revision: 1,
              notify: true,
              enabled: true,
              quietWhenIdle: true,
              state: 'ready',
              schedule: { kind: 'daily', time: '09:00' },
              lastRun: { trigger: 'schedule', at: '', sessionId: 'second', state: 'completed', quiet: true, quietRunId: 'r2' },
              quietRuns: [{ sessionId: 'first', runId: 'r1' }],
            },
          ],
          notifications: { sequence: 0, activeIds: [], items: [] },
        },
        { ledger: emptyNotificationLedger(), isSessionUnread: () => true },
      )
        .entries.map(entry => entry.sessionId)
        .sort()
    expect(list('r1')).toEqual(['alert'])
    expect(list('follow-up')).toEqual(['alert', 'first'])
  })

  it('keeps active unknown-outcome action-required, honors Agent/schedule notification mutes during hydration, and skips personal/teamOf settled items', () => {
    const agentMuted = 'agt_00000000-0000-4000-8000-000000000011'
    const tasks: TaskSummary[] = [
      makeTask({
        id: 't-unk',
        title: 'Unverified run',
        status: 'interrupted',
        runOutcome: 'interrupted',
        runEnd: { reason: 'forced-stop', at: '2026-12-01T12:02:00.000Z', unknownResultCount: 2 },
        board: { group: 'attention', reason: 'unknown', settle: 'r-unk' },
        updatedAt: '2026-12-01T12:02:00.000Z',
      }),
      makeTask({
        id: 't-muted-fail',
        title: 'Muted failure',
        status: 'failed',
        runOutcome: 'failed',
        agent: { customAgentId: agentMuted },
        board: { group: 'attention', reason: 'failed', settle: 'r-mf' },
        updatedAt: '2026-12-01T12:03:00.000Z',
      }),
      makeTask({
        id: 't-quiet-cron',
        title: 'Quiet schedule',
        status: 'idle',
        runId: 'r-cron',
        runOutcome: 'completed',
        automationId: 'auto-quiet',
        updatedAt: '2026-12-01T12:04:00.000Z',
      }),
      makeTask({
        id: 't-legacy',
        title: 'Legacy personal',
        status: 'failed',
        runOutcome: 'failed',
        personal: { assistantId: 'old' },
        board: { group: 'attention', reason: 'failed', settle: 'r-leg' },
        updatedAt: '2026-12-01T12:05:00.000Z',
      }),
      makeTask({
        id: 't-team-q',
        title: 'Team member question',
        status: 'running',
        pendingQuestions: 1,
        teamOf: { teamId: 'tem_1', leadSessionId: 'lead-1' },
        updatedAt: '2026-12-01T12:06:00.000Z',
      }),
    ]
    const summary = buildNotificationCenter(
      {
        tasks,
        approvals: [],
        catalog: { workspaces: [], harnesses: [] } as never,
        customAgents: [{ id: agentMuted, name: 'Quiet Agent', notifications: { completed: false, failed: false, waiting: true } }] as never,
        automations: [{ id: 'auto-quiet', name: 'Silent Cron', notify: false }] as never,
        notifications: { sequence: 0, activeIds: [], items: [] },
      },
      {
        ledger: {
          readIds: ['unk:t-unk:r-unk'],
          dismissedIds: ['unk:t-unk:r-unk'],
        },
        isSessionUnread: () => true,
      },
    )
    // Active unknown-outcome cannot be hidden or cleared by read/dismiss; muted fail, silent cron, and legacy personal stay out;
    // live team-member questions still surface.
    expect(summary.entries.map(e => e.eventId)).toEqual(['qst:live:t-team-q', 'unk:t-unk:r-unk'])
    expect(summary.entries.every(e => isActionRequiredEntry(e))).toBe(true)
    expect(summary.decisionCount).toBe(1)
    expect(summary.problemCount).toBe(1)
    expect(summary.readyUnreadCount).toBe(0)
    expect(summary.badgeCount).toBe(2)
    expect(summary.unreadCount).toBe(0)
  })

  it('shows latest reply excerpt in browser notifications when titles are enabled, withholds it when off, and retracts when opened cross-device', async () => {
    const harness = createHarness('granted')
    const controller = createBrowserNotifications('latch.test.excerpt', harness.env)
    await controller.set({ approval: true, completion: true, failure: true, title: true, sound: true })
    controller.observe({ instanceId: 'h1', notifications: { sequence: 1, activeIds: [], items: [] } }, { appFocused: false })

    controller.observe(
      {
        instanceId: 'h1',
        notifications: {
          sequence: 2,
          activeIds: ['rdy:s1:r1'],
          items: [
            {
              seq: 2,
              eventId: 'rdy:s1:r1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-21T12:40:00.000Z',
              active: true,
              private: false,
              sessionId: 's1',
              sessionTitle: 'Latch Icon Repository Location',
              projectName: 'latch',
              agentName: 'Antigravity',
              excerpt: '图标源位于 packages/ui/assets，已整理完毕。',
            },
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown).toHaveLength(1)
    expect(harness.shown[0]).toMatchObject({
      title: 'Latch Icon Repository Location',
      body: '图标源位于 packages/ui/assets，已整理完毕。',
      closed: false,
    })

    // Marking read on another device (`opened: true`) closes the open browser notification immediately.
    controller.observe(
      {
        instanceId: 'h1',
        notifications: {
          sequence: 3,
          activeIds: ['rdy:s1:r1'],
          items: [
            {
              seq: 2,
              eventId: 'rdy:s1:r1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-21T12:40:00.000Z',
              active: true,
              opened: true,
              private: false,
              sessionId: 's1',
              sessionTitle: 'Latch Icon Repository Location',
            },
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown[0]!.closed).toBe(true)

    // With title OFF, title, project, agent and excerpt are withheld strictly.
    await controller.set({ approval: true, completion: true, failure: true, title: false, sound: true })
    controller.observe(
      {
        instanceId: 'h1',
        notifications: {
          sequence: 4,
          activeIds: ['rdy:s2:r1'],
          items: [
            {
              seq: 4,
              eventId: 'rdy:s2:r1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-21T12:41:00.000Z',
              active: true,
              private: false,
              sessionId: 's2',
              sessionTitle: 'Secret',
              projectName: 'latch',
              excerpt: '不应展示的最新回复。',
            },
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown[1]).toMatchObject({
      title: '会话已完成',
      body: '一个会话已完成。',
    })

    // Long session titles truncate with an ellipsis (`…`) and failed excerpts retain a failure label.
    await controller.set({ approval: true, completion: true, failure: true, title: true, sound: true })
    controller.observe(
      {
        instanceId: 'h1',
        notifications: {
          sequence: 5,
          activeIds: ['err:s3:r1'],
          items: [
            {
              seq: 5,
              eventId: 'err:s3:r1',
              category: 'problem',
              kind: 'failed',
              endReason: 'process-exited',
              at: '2026-12-21T12:42:00.000Z',
              active: true,
              private: false,
              sessionId: 's3',
              sessionTitle: '长标题测试'.repeat(25),
              projectName: 'latch',
              agentName: 'Antigravity',
              excerpt: '最新回复内容'.repeat(30),
            },
          ],
        },
      },
      { appFocused: false },
    )
    expect(harness.shown).toHaveLength(3)
    expect([...harness.shown[2]!.title]).toHaveLength(80)
    expect(harness.shown[2]!.title.endsWith('…')).toBe(true)
    expect(harness.shown[2]!.body.startsWith('进程异常退出：')).toBe(true)
    expect(harness.shown[2]!.body.endsWith('…')).toBe(true)
  })

  it('suppresses detached remote: roomOf decisions locally and maps remote room waiting items back to rooms instead of Code sessions', () => {
    const localHostId = 'a'.repeat(52)
    const remoteHostId = 'b'.repeat(52)
    const localRoomId = `rm_${'L'.repeat(22)}`
    const remoteNativeRoomId = `rm_${'R'.repeat(22)}`
    const detachedTask = makeTask({
      id: 't-detached-room',
      title: 'Detached room backing',
      status: 'waiting-approval',
      roomOf: { roomId: `remote:dev_${'1'.repeat(22)}:${localRoomId}`, agentId: 'agt_1' },
    })
    const ownSummary = buildNotificationCenter(
      {
        tasks: [detachedTask],
        approvals: [
          { id: 'ap-det', sessionId: 't-detached-room', toolName: 'bash', reason: 'run', requestedAt: '2026-12-23T00:00:00.000Z' },
        ],
      },
      { ledger: emptyNotificationLedger(), isSessionUnread: () => false },
    )
    expect(ownSummary.entries).toEqual([])
    expect(ownSummary.decisionCount).toBe(0)

    const merged = mergeRemoteNotifications(ownSummary, {
      localHostId,
      computers: [
        { hostId: localHostId, name: 'studio', local: true, state: 'online' },
        {
          hostId: remoteHostId,
          name: 'devbox',
          local: false,
          state: 'online',
          waiting: [
            {
              hostId: remoteHostId,
              taskId: 'ses_cloud_backing',
              title: '研发群 · devbox 小助手',
              kind: 'approval',
              since: '2026-12-23T01:02:00.000Z',
              room: true,
              roomId: `remote:dev_${'1'.repeat(22)}:${localRoomId}`,
            },
            {
              hostId: remoteHostId,
              taskId: 'ses_remote_native_room',
              title: '云端群聊 · 助手',
              kind: 'question',
              since: '2026-12-23T01:01:00.000Z',
              room: true,
              roomId: remoteNativeRoomId,
            },
            {
              hostId: remoteHostId,
              taskId: 'ses_remote_code',
              title: 'Fix Linux build',
              kind: 'approval',
              since: '2026-12-23T01:00:00.000Z',
            },
          ],
        },
      ],
      liveSnapshots: new Map(),
      ledger: emptyNotificationLedger(),
      localRooms: new Map([[localRoomId, '研发协同群']]),
    })

    expect(merged.decisionCount).toBe(3)
    // 1. Cross-computer turn initiated from this Mac's `localRoomId` routes back to the local room (no remote session jump!).
    const localRoomHit = merged.entries.find(e => e.roomId === localRoomId)
    expect(localRoomHit).toMatchObject({
      roomId: localRoomId,
      sessionTitle: '研发协同群',
      computerName: 'devbox',
      isAgentSpace: true,
    })
    expect(localRoomHit?.hostId).toBeUndefined()
    expect(localRoomHit?.sessionId).toBeUndefined()

    // 2. Native room on the remote computer carries both `hostId` and `roomId` so NotificationCenter navigates to `{ kind: 'room' }`.
    const remoteRoomHit = merged.entries.find(e => e.roomId === remoteNativeRoomId)
    expect(remoteRoomHit).toMatchObject({
      hostId: remoteHostId,
      roomId: remoteNativeRoomId,
      isAgentSpace: true,
    })

    // 3. Ordinary remote Code session keeps `hostId` + `sessionId` with no `roomId`.
    const codeHit = merged.entries.find(e => e.sessionId === 'ses_remote_code')
    expect(codeHit).toMatchObject({
      hostId: remoteHostId,
      sessionId: 'ses_remote_code',
    })
    expect(codeHit?.roomId).toBeUndefined()
  })

  it('prioritizes unread room-mention entries, hydrates room limit/failure states, routes browser room clicks, and preserves remote unread ready items', async () => {
    const summary = buildNotificationCenter(
      {
        tasks: [],
        approvals: [],
        agentRooms: [
          {
            id: 'rm_hydration',
            title: '联调室',
            memberIds: ['agt_1'],
            autoRelay: false,
            pausedReason: 'relay-limit',
            relayLimit: 4,
            consecutiveBotTurns: 4,
            messageCount: 5,
            revision: 3,
            createdAt: '2026-12-25T09:00:00.000Z',
            updatedAt: '2026-12-25T09:10:00.000Z',
          },
        ],
        notifications: {
          sequence: 2,
          activeIds: ['rdy:room:rm_other:rmsg_done', 'rdy:at:rm_mention:rmsg_at'],
          items: [
            {
              seq: 1,
              eventId: 'rdy:room:rm_other:rmsg_done',
              category: 'ready',
              kind: 'room-ready',
              at: '2026-12-25T09:12:00.000Z',
              active: true,
              roomId: 'rm_other',
              targetId: 'rmsg_done',
              sessionTitle: '前端评审室',
              agentName: '前端助手',
              excerpt: '本轮静态检查全部通过。',
            },
            {
              seq: 2,
              eventId: 'rdy:at:rm_mention:rmsg_at',
              category: 'ready',
              kind: 'room-mention',
              at: '2026-12-25T09:11:00.000Z',
              active: true,
              roomId: 'rm_mention',
              targetId: 'rmsg_at',
              sessionTitle: '支付架构室',
              agentName: '架构师',
              excerpt: '@用户 请确认灰度比例。',
            },
          ],
        },
      },
      { ledger: emptyNotificationLedger(), isSessionUnread: () => false },
    )

    // Order: action-required `lim:live:rm_hydration:3` first, then unread `room-mention` ahead of newer ordinary `room-ready`!
    expect(summary.entries.map(e => e.eventId)).toEqual([
      'lim:live:rm_hydration:3',
      'rdy:at:rm_mention:rmsg_at',
      'rdy:room:rm_other:rmsg_done',
    ])
    expect(summary.decisionCount).toBe(1)
    expect(summary.readyUnreadCount).toBe(2)
    expect(summary.entries[1]?.agentName).toBe('架构师')
    expect(notificationDescription(summary.entries[1]!)).toBe('在聊天室中 @ 了你')
    expect(notificationDescription(summary.entries[0]!)).toBe('停住了，等你继续')

    // A Host that lists the waiting step sends the pause as well, for older pages: still one entry, and it leads to the step.
    const stopped = (room: Partial<AgentRoomSummary>) =>
      buildNotificationCenter(
        {
          tasks: [],
          approvals: [],
          agentRooms: [
            {
              id: 'rm_stopped',
              title: '联调室',
              memberIds: ['agt_1'],
              autoRelay: true,
              relayLimit: 4,
              consecutiveBotTurns: 1,
              messageCount: 5,
              revision: 3,
              createdAt: '2026-12-25T09:00:00.000Z',
              updatedAt: '2026-12-25T09:10:00.000Z',
              attention: { kind: 'limit', count: 1, messageId: 'rmsg_stop' },
              held: ['rmsg_stop'],
              ...room,
            },
          ],
        },
        { ledger: emptyNotificationLedger(), isSessionUnread: () => false },
      ).entries
    for (const room of [{}, { pausedReason: 'relay-limit' as const }, { revision: 9 }]) {
      expect(stopped(room)).toMatchObject([
        { eventId: 'lim:live:rm_stopped:rmsg_stop', kind: 'room-limit', roomId: 'rm_stopped', targetId: 'rmsg_stop' },
      ])
      expect(stopped(room)).toHaveLength(1)
    }

    // Browser notification suppresses only when actively focused on THAT visibleRoomId, and routes clicks to `subscribeRoom`.
    const validRoomId = `rm_${'m'.repeat(22)}`
    const validMsg1 = `rmsg_${'1'.repeat(18)}`
    const validMsg2 = `rmsg_${'2'.repeat(18)}`
    const harness = createHarness('granted')
    const browserCtrl = createBrowserNotifications('latch.test.room.notif', harness.env)
    const clickedRooms: Array<{ roomId: string; targetId?: string; eventId?: string }> = []
    browserCtrl.subscribeRoom((roomId, targetId, eventId) => {
      clickedRooms.push({ roomId, ...(targetId ? { targetId } : {}), ...(eventId ? { eventId } : {}) })
    })
    await browserCtrl.set({ approval: true, completion: true, failure: true, title: true, sound: true })
    browserCtrl.observe({ instanceId: 'h1', notifications: { sequence: 0, activeIds: [], items: [] } }, { appFocused: true })

    // Focused on `validRoomId` -> suppressed.
    browserCtrl.observe(
      {
        instanceId: 'h1',
        notifications: {
          sequence: 1,
          activeIds: [`rdy:at:${validRoomId}:${validMsg1}`],
          items: [
            {
              seq: 1,
              eventId: `rdy:at:${validRoomId}:${validMsg1}`,
              category: 'ready',
              kind: 'room-mention',
              at: '2026-12-25T09:15:00.000Z',
              active: true,
              roomId: validRoomId,
              targetId: validMsg1,
              sessionTitle: '支付架构室',
              agentName: '架构师',
              excerpt: '@用户 第一条',
            },
          ],
        },
      },
      { appFocused: true, visibleRoomId: validRoomId },
    )
    expect(harness.shown).toHaveLength(0)

    // Unfocused (`appFocused: false`) even while `visibleRoomId` is `validRoomId` -> fires browser notification and routes click!
    browserCtrl.observe(
      {
        instanceId: 'h1',
        notifications: {
          sequence: 2,
          activeIds: [`rdy:at:${validRoomId}:${validMsg2}`],
          items: [
            {
              seq: 2,
              eventId: `rdy:at:${validRoomId}:${validMsg2}`,
              category: 'ready',
              kind: 'room-mention',
              at: '2026-12-25T09:16:00.000Z',
              active: true,
              roomId: validRoomId,
              targetId: validMsg2,
              sessionTitle: '支付架构室',
              agentName: '架构师',
              excerpt: '@用户 第二条后台提及',
            },
          ],
        },
      },
      { appFocused: false, visibleRoomId: validRoomId },
    )
    expect(harness.shown).toHaveLength(1)
    expect(harness.shown[0]).toMatchObject({
      title: '支付架构室',
      body: '架构师：@用户 第二条后台提及',
    })
    harness.shown[0]!.click()
    expect(clickedRooms).toEqual([{ roomId: validRoomId, targetId: validMsg2, eventId: `rdy:at:${validRoomId}:${validMsg2}` }])

    // Remote computer active `rdy:` notification stays unread in `mergeRemoteNotifications` until acknowledged!
    const localHostId = 'a'.repeat(52)
    const remoteHostId = 'b'.repeat(52)
    const remoteLiveSnap = {
      tasks: [
        makeTask({
          id: 'ses_remote_agent_dm',
          title: '远端研究员',
          status: 'idle',
          runOutcome: 'completed',
          agent: { customAgentId: 'agt_r1' },
          updatedAt: '2026-12-25T09:20:00.000Z',
        }),
      ],
      approvals: [],
      notifications: {
        sequence: 1,
        activeIds: ['rdy:ses_remote_agent_dm:run-1'],
        items: [
          {
            seq: 1,
            eventId: 'rdy:ses_remote_agent_dm:run-1',
            category: 'ready' as const,
            kind: 'completed' as const,
            at: '2026-12-25T09:20:00.000Z',
            active: true,
            sessionId: 'ses_remote_agent_dm',
            sessionTitle: '远端研究员',
          },
        ],
      },
    }
    const mergedUnread = mergeRemoteNotifications(
      buildNotificationCenter({ tasks: [], approvals: [] }, { ledger: emptyNotificationLedger(), isSessionUnread: () => false }),
      {
        localHostId,
        computers: [
          { hostId: localHostId, name: 'mac', local: true, state: 'online' },
          { hostId: remoteHostId, name: 'cloudbox', local: false, state: 'online' },
        ],
        liveSnapshots: new Map([[remoteHostId, remoteLiveSnap as never]]),
        ledger: emptyNotificationLedger(),
      },
    )
    expect(mergedUnread.readyUnreadCount).toBe(1)
    expect(mergedUnread.entries[0]).toMatchObject({
      hostId: remoteHostId,
      sessionId: 'ses_remote_agent_dm',
      unread: true,
    })
  })
})
