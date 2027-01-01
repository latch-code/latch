import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  advanceNotificationFeed,
  cleanNotificationExcerpt,
  cleanNotificationTitle,
  decideNotificationPresentation,
  roomMessageMentionsUser,
  type Approval,
  type AutomationSummary,
  type CustomAgentSummary,
  type TaskSummary,
  type TeamSummary,
  type WorkProposalSummary,
} from '@latch-code/protocol'
import { InterruptedNotices } from '../src/interrupted-notices.ts'
import { HostNotificationHub, type HostNotificationInput, type PendingQuestionSummary } from '../src/notifications.ts'

function makeTask(overrides: Partial<TaskSummary> & { id: string }): TaskSummary {
  return {
    harnessId: 'standard',
    title: 'Fix notification flow',
    status: 'running',
    updatedAt: '2026-12-01T12:00:00.000Z',
    runId: 'run-1',
    ...overrides,
  }
}

function makeInput(partial: Partial<HostNotificationInput> = {}): HostNotificationInput {
  return {
    tasks: [],
    approvals: [],
    questions: () => [],
    hasQueuedNext: () => false,
    workProposals: [],
    isProposalPrivate: () => false,
    teams: [],
    isTeamPrivate: () => false,
    automations: [],
    customAgents: [],
    prNotices: [],
    isPrivateSession: task => Boolean(task.agent || task.agentPrivate || task.automationId),
    settledApproval: () => false,
    nowIso: () => '2026-12-01T12:00:10.000Z',
    ...partial,
  }
}

describe('HostNotificationHub and notification protocol helpers', () => {
  it('says when a delegation on a work computer waits for approval, finishes or fails, once each, from its 待办', () => {
    const hub = new HostNotificationHub(() => false)
    const remote = (postId: string, status: NonNullable<HostNotificationInput['remoteWork']>[number]['status'], revision: number) => ({
      itemId: 'itm_' + 'a'.repeat(22),
      postId,
      status,
      revision,
      title: '整理发布说明',
      agentName: '发布助手',
      private: true,
    })
    const old = 'pst_' + 'o'.repeat(22)
    const post = 'pst_' + 'p'.repeat(22)
    // What a delegation showed before this Host started is not news.
    hub.reconcile(makeInput({ remoteWork: [remote(old, 'completed', 3), remote(post, 'running', 2)] }))
    expect(hub.viewFor({ dataScope: 'all' }).items).toEqual([])

    expect(hub.reconcile(makeInput({ remoteWork: [remote(old, 'completed', 3), remote(post, 'waiting-approval', 3)] }))).toBe(true)
    // The same receipt read again says nothing new.
    expect(hub.reconcile(makeInput({ remoteWork: [remote(old, 'completed', 3), remote(post, 'waiting-approval', 3)] }))).toBe(false)
    const waiting = hub.viewFor({ dataScope: 'all' })
    expect(waiting.items).toEqual([
      expect.objectContaining({
        eventId: `rwa:${post}:3`,
        kind: 'approval',
        category: 'decision',
        active: true,
        itemId: 'itm_' + 'a'.repeat(22),
        sessionTitle: '整理发布说明',
        agentName: '发布助手',
        private: true,
      }),
    ])
    expect(waiting.items[0]!.sessionId).toBeUndefined()
    expect(waiting.activeIds).toContain(`rwa:${post}:3`)
    // A narrower device never hears of a private 待办's delegation.
    expect(hub.viewFor({ dataScope: 'work' }).items).toEqual([])

    hub.reconcile(makeInput({ remoteWork: [remote(post, 'completed', 4)] }))
    const done = hub.viewFor({ dataScope: 'all' })
    expect(done.items.map(item => [item.eventId, item.kind, item.active])).toEqual([
      [`rwa:${post}:3`, 'approval', false],
      [`rwd:${post}`, 'completed', true],
    ])

    const failing = 'pst_' + 'f'.repeat(22)
    hub.reconcile(makeInput({ remoteWork: [remote(post, 'completed', 4), remote(failing, 'interrupted', 2)] }))
    expect(hub.viewFor({ dataScope: 'all' }).items.at(-1)).toMatchObject({ eventId: `rwf:${failing}`, kind: 'failed', category: 'problem' })
  })

  it('seeds existing items silently, emits distinct decision and ready events without swallowing fast transitions, and retracts resolved decisions', () => {
    const privateNow = new Set<string>()
    const hub = new HostNotificationHub(id => privateNow.has(id))
    const existingApproval: Approval = {
      id: 'ap-seed',
      sessionId: 'seeded',
      toolName: 'write_file',
      reason: 'write',
      requestedAt: '2026-12-01T11:59:00.000Z',
    }
    const seededTask = makeTask({ id: 'seeded', status: 'waiting-approval' })
    const runningTask = makeTask({ id: 'live-1', title: 'Build\u202E sk-1234567890abcdefghijklmnop', status: 'running' })

    // Initial seed emits nothing.
    expect(hub.reconcile(makeInput({ tasks: [seededTask, runningTask], approvals: [existingApproval] }))).toBe(false)
    const initialView = hub.viewFor({ dataScope: 'all' })
    expect(initialView.items).toEqual([])
    const step0 = advanceNotificationFeed(undefined, initialView)
    expect(step0.fresh).toEqual([])

    // Plan approval arrives on live-1.
    const planApproval: Approval = {
      id: 'ap-plan',
      sessionId: 'live-1',
      toolName: 'ExitPlanMode',
      reason: 'plan',
      plan: '# Plan',
      requestedAt: '2026-12-01T12:00:05.000Z',
    }
    expect(
      hub.reconcile(
        makeInput({
          tasks: [seededTask, { ...runningTask, status: 'waiting-approval' }],
          approvals: [existingApproval, planApproval],
        }),
      ),
    ).toBe(true)

    const step1 = advanceNotificationFeed(step0.watermark, hub.viewFor({ dataScope: 'all' }))
    expect(step1.fresh).toHaveLength(1)
    expect(step1.fresh[0]).toMatchObject({
      eventId: 'apr:ap-plan',
      category: 'decision',
      kind: 'plan-approval',
      active: true,
      sessionId: 'live-1',
      targetId: 'ap-plan',
    })
    // Secret and bidi override stripped from title.
    expect(step1.fresh[0]!.sessionTitle).not.toContain('\u202E')
    expect(step1.fresh[0]!.sessionTitle).not.toContain('sk-123456')

    // 1 second later, plan is approved on another device AND the turn finishes (`completed`).
    // Neither is swallowed by a per-session cooldown, and `apr:ap-plan` flips inactive (`activeIds` retracts it).
    expect(
      hub.reconcile(
        makeInput({
          tasks: [seededTask, { ...runningTask, status: 'idle', runOutcome: 'completed', updatedAt: '2026-12-01T12:00:06.000Z' }],
          approvals: [existingApproval],
        }),
      ),
    ).toBe(true)

    const step2 = advanceNotificationFeed(step1.watermark, hub.viewFor({ dataScope: 'all' }))
    expect(step2.fresh.map(item => item.kind)).toEqual(['completed'])
    expect(step2.activeIds?.has('apr:ap-plan')).toBe(false)
    expect(step2.activeIds?.has('rdy:live-1:run-1')).toBe(true)
  })

  it('suppresses intermediate queued turns and team-member completions while keeping member decisions and team-ready summary', () => {
    const hub = new HostNotificationHub(() => false)
    const queuedTask = makeTask({ id: 'queued-1', status: 'running', runId: 'r1' })
    const lead = makeTask({ id: 'lead-1', title: 'Refactor auth', status: 'idle', runOutcome: 'completed', runId: 'r0' })
    const member = makeTask({
      id: 'member-1',
      title: 'Subtask A',
      status: 'running',
      runId: 'm1',
      teamOf: { teamId: 'tem_1', leadSessionId: 'lead-1' },
    })
    hub.reconcile(makeInput({ tasks: [queuedTask, lead, member] }))

    // Queued session finishes r1 while another prompt waits in the queue -> no premature Session Ready.
    let hasQueued = true
    expect(
      hub.reconcile(
        makeInput({
          tasks: [{ ...queuedTask, status: 'idle', runOutcome: 'completed' }, lead, member],
          hasQueuedNext: id => id === 'queued-1' && hasQueued,
        }),
      ),
    ).toBe(false)

    // Next queued turn r2 runs and drains queue -> emits completed!
    hub.reconcile(makeInput({ tasks: [{ ...queuedTask, status: 'running', runId: 'r2' }, lead, member] }))
    hasQueued = false
    expect(
      hub.reconcile(
        makeInput({
          tasks: [{ ...queuedTask, status: 'idle', runId: 'r2', runOutcome: 'completed' }, lead, member],
        }),
      ),
    ).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).items.map(i => i.eventId)).toEqual(['rdy:queued-1:r2'])

    // Team member finishes -> suppressed!
    expect(
      hub.reconcile(
        makeInput({
          tasks: [
            { ...queuedTask, status: 'idle', runId: 'r2', runOutcome: 'completed' },
            { ...lead, status: 'running', runId: 'lead-r2' },
            { ...member, status: 'idle', runOutcome: 'completed' },
          ],
        }),
      ),
    ).toBe(false)

    // Team returns and lead finishes its review turn -> emits `team-ready`!
    const team: TeamSummary = {
      id: 'tem_1',
      leadSessionId: 'lead-1',
      state: 'returned',
      members: [{ itemId: 'w_1', sessionId: 'member-1', title: 'Subtask A', name: 'Subtask A', harnessId: 'standard', state: 'done' }],
      createdAt: '2026-12-01T12:00:00.000Z',
      updatedAt: '2026-12-01T12:01:00.000Z',
    }
    expect(
      hub.reconcile(
        makeInput({
          tasks: [
            { ...queuedTask, status: 'idle', runId: 'r2', runOutcome: 'completed' },
            { ...lead, status: 'idle', runId: 'lead-r2', runOutcome: 'completed' },
            { ...member, status: 'idle', runOutcome: 'completed' },
          ],
          teams: [team],
        }),
      ),
    ).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).items.at(-1)).toMatchObject({
      kind: 'team-ready',
      sessionId: 'lead-1',
    })
  })

  it.each(['running', 'waiting'] as const)('waits for patrol settlement from %s before notifying only on an alert', state => {
    for (const quiet of [true, false]) {
      const hub = new HostNotificationHub(() => true)
      const task = makeTask({ id: 'patrol', automationId: 'check' })
      const automation: AutomationSummary = {
        id: 'check',
        name: 'Monitor',
        revision: 1,
        enabled: true,
        notify: true,
        quietWhenIdle: true,
        state: 'running',
        schedule: { kind: 'daily', time: '09:00' },
      }
      const run = { sessionId: task.id, at: task.updatedAt, trigger: 'schedule' as const }
      hub.reconcile(makeInput({ tasks: [task], automations: [automation] }))
      const idle = { ...task, status: 'idle' as const, runOutcome: 'completed' as const }
      hub.reconcile(makeInput({ tasks: [idle], automations: [{ ...automation, lastRun: { ...run, state } }] }))
      expect(hub.viewFor({ dataScope: 'all' }).items).toHaveLength(0)
      const settled: AutomationSummary = {
        ...automation,
        state: 'ready',
        lastRun: { ...run, state: 'completed', ...(quiet ? { quiet: true as const, quietRunId: 'run-1' } : {}) },
      }
      hub.reconcile(makeInput({ tasks: [idle], automations: [settled] }))
      expect(hub.viewFor({ dataScope: 'all' }).items).toHaveLength(quiet ? 0 : 1)
    }
  })

  it('honors Automation.notify, CustomAgent.notifications, unknown-outcome checks, proposals, and strict privacy filtering', () => {
    const dynamicPrivate = new Set<string>()
    const hub = new HostNotificationHub(id => dynamicPrivate.has(id))
    const agentId = 'agt_00000000-0000-4000-8000-000000000001'
    const agents: Array<Pick<CustomAgentSummary, 'id' | 'notifications'>> = [
      { id: agentId, notifications: { completed: true, failed: true, waiting: false } },
    ]
    const autoSilent: AutomationSummary = {
      id: 'auto-silent',
      revision: 1,
      name: 'Quiet Cron',
      customAgentId: agentId,
      schedule: { kind: 'daily', time: '09:00' },
      notify: false,
      enabled: true,
      state: 'running',
    }
    const autoLoud: AutomationSummary = {
      ...autoSilent,
      id: 'auto-loud',
      name: 'Morning Digest',
      notify: true,
    }
    const runSilent = makeTask({ id: 's-silent', status: 'running', runId: 'rs1', automationId: 'auto-silent' })
    const runLoud = makeTask({ id: 's-loud', status: 'running', runId: 'rl1', automationId: 'auto-loud' })
    const risky = makeTask({ id: 's-unknown', status: 'running', runId: 'ru1' })
    const proposer = makeTask({ id: 's-prop', status: 'running', runId: 'rp1' })

    hub.reconcile(
      makeInput({
        tasks: [runSilent, runLoud, risky, proposer],
        automations: [autoSilent, autoLoud],
        customAgents: agents,
      }),
    )

    const questions = new Map<string, PendingQuestionSummary[]>([['s-loud', [{ id: 'q-muted', state: 'pending' }]]])
    const proposals: WorkProposalSummary[] = [
      {
        id: 'wpp_1',
        kind: 'todo',
        revision: 1,
        createdAt: '2026-12-01T12:00:05.000Z',
        updatedAt: '2026-12-01T12:00:05.000Z',
        from: { sessionId: 's-prop' },
        goal: 'Split into 3 modules',
        entries: [{ index: 0, title: 'Part 1', state: 'pending' }],
      },
    ]

    // Question on agent with `waiting: false` is silenced; `auto-silent` (`notify: false`) is silenced;
    // `auto-loud` (`notify: true`) emits `schedule-result`; `s-unknown` emits `unknown-outcome`; `s-prop` emits `proposal-ready`.
    hub.reconcile(
      makeInput({
        tasks: [
          { ...runSilent, status: 'idle', runOutcome: 'completed' },
          { ...runLoud, status: 'idle', runOutcome: 'completed' },
          {
            ...risky,
            status: 'interrupted',
            runOutcome: 'interrupted',
            runEnd: { reason: 'forced-stop', at: '2026-12-01T12:00:09.000Z', unknownResultCount: 2 },
            board: { group: 'attention', reason: 'unknown', settle: 'ru1' },
          },
          { ...proposer, status: 'idle', runOutcome: 'completed' },
        ],
        questions: id => questions.get(id) ?? [],
        workProposals: proposals,
        automations: [
          { ...autoSilent, state: 'ready' },
          { ...autoLoud, state: 'paused' },
        ],
        customAgents: agents,
      }),
    )

    const allView = hub.viewFor({ dataScope: 'all' })
    expect(allView.items.map(i => `${i.kind}:${i.sessionId ?? i.automationId}`)).toEqual([
      'proposal-ready:s-prop',
      'schedule-paused:auto-loud',
      'schedule-result:s-loud',
      'unknown-outcome:s-unknown',
      'completed:s-prop',
    ])

    // A `work` scope device never sees private schedule items (`schedule-result`, `schedule-paused`),
    // and windowless native reads hide proposals and private items too.
    const workView = hub.viewFor({ dataScope: 'work' })
    expect(workView.items.map(i => i.kind)).toEqual(['proposal-ready', 'unknown-outcome', 'completed'])
    const windowlessNative = hub.viewFor({ dataScope: 'all', nativeWithoutWindow: true })
    expect(windowlessNative.items.map(i => i.kind)).toEqual(['unknown-outcome', 'completed'])

    // Once `s-unknown` becomes private dynamically, `work` no longer sees it; once checked on board, it retracts.
    // A public item says so explicitly, since a client takes a missing marker (an older Host) as private.
    expect(hub.viewFor({ dataScope: 'all' }).items.find(i => i.sessionId === 's-unknown')?.private).toBe(false)
    dynamicPrivate.add('s-unknown')
    expect(hub.viewFor({ dataScope: 'work' }).items.some(i => i.sessionId === 's-unknown')).toBe(false)
    // A full-scope window still reads it, marked private so a system banner names nothing of it.
    expect(hub.viewFor({ dataScope: 'all' }).items.find(i => i.sessionId === 's-unknown')?.private).toBe(true)
    hub.reconcile(
      makeInput({
        tasks: [
          {
            ...risky,
            status: 'interrupted',
            runOutcome: 'interrupted',
            runEnd: { reason: 'forced-stop', at: '2026-12-01T12:00:09.000Z', unknownResultCount: 2 },
            board: { group: 'done', settle: 'ru1' },
          },
        ],
      }),
    )
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).not.toContain('unk:s-unknown:ru1')
  })

  it('routes notifications between none, in-app capsule, and OS system alert according to focus context', () => {
    const decision = { category: 'decision' as const, sessionId: 'session-b' }
    const ready = { category: 'ready' as const, sessionId: 'session-b' }
    const prefs = { approval: true, completion: false }

    // Focused on another session -> always in-app capsule (no OS system alert).
    expect(
      decideNotificationPresentation(decision, { appFocused: true, workspaceActive: true, visibleSessionId: 'session-a' }, prefs),
    ).toBe('in-app')
    expect(decideNotificationPresentation(ready, { appFocused: true, workspaceActive: true, visibleSessionId: 'session-a' }, prefs)).toBe(
      'in-app',
    )

    // Focused on the exact same session in active workspace -> none.
    expect(
      decideNotificationPresentation(decision, { appFocused: true, workspaceActive: true, visibleSessionId: 'session-b' }, prefs),
    ).toBe('none')

    // Focused on another computer's workspace -> in-app capsule even if session IDs match.
    expect(
      decideNotificationPresentation(decision, { appFocused: true, workspaceActive: false, visibleSessionId: 'session-b' }, prefs),
    ).toBe('in-app')

    // App unfocused -> OS system alert governed by preference switch.
    expect(
      decideNotificationPresentation(decision, { appFocused: false, workspaceActive: true, visibleSessionId: 'session-b' }, prefs),
    ).toBe('system')
    expect(decideNotificationPresentation(ready, { appFocused: false, workspaceActive: true, visibleSessionId: 'session-b' }, prefs)).toBe(
      'none',
    )
  })

  it('keeps pre-existing tasks silent on lazy first reconcile while still emitting runs started in this instance', () => {
    const hub = new HostNotificationHub(() => false)
    expect(hub.isSeeded()).toBe(false)

    // A run starts and settles before the first snapshot/flush ever reconciles the hub.
    hub.noteRunStarted('fresh-fast', 'run-fast-1')

    const historicalIdle = makeTask({
      id: 'historical-idle',
      status: 'idle',
      runOutcome: 'completed',
      runId: 'run-old-1',
    })
    const historicalApproval: Approval = {
      id: 'ap-old',
      sessionId: 'historical-wait',
      toolName: 'bash',
      reason: 'run',
      requestedAt: '2026-12-01T11:50:00.000Z',
    }
    const historicalWaiting = makeTask({
      id: 'historical-wait',
      status: 'waiting-approval',
      runId: 'run-old-2',
    })
    const freshSettled = makeTask({
      id: 'fresh-fast',
      status: 'idle',
      runOutcome: 'completed',
      runId: 'run-fast-1',
    })

    expect(
      hub.reconcile(
        makeInput({
          tasks: [historicalIdle, historicalWaiting, freshSettled],
          approvals: [historicalApproval],
        }),
      ),
    ).toBe(true)
    expect(hub.isSeeded()).toBe(true)
    const view = hub.viewFor({ dataScope: 'all' })
    expect(view.items.map(item => [item.sessionId, item.kind])).toEqual([['fresh-fast', 'completed']])
  })

  it('emits abnormal interruption notifications with endReason, enriches project/agent context, and strips labels on windowless native reads', () => {
    const hub = new HostNotificationHub(() => false)
    const sessionA = makeTask({
      id: 'sess-crash',
      title: 'Deploy service',
      status: 'running',
      runId: 'run-c1',
      workspaceId: 'ws-latch',
      harnessId: 'codex',
    })
    const sessionB = makeTask({
      id: 'sess-auth',
      title: 'Run tests',
      status: 'running',
      runId: 'run-a1',
      workspaceId: 'ws-latch',
      harnessId: 'claude-agent',
    })
    const sessionC = makeTask({
      id: 'sess-stop',
      title: 'Manual stop',
      status: 'running',
      runId: 'run-s1',
      workspaceId: 'ws-latch',
      harnessId: 'codex',
    })
    const workspaces = [{ id: 'ws-latch', name: 'Latch Core' }]
    const harnesses = [
      { id: 'codex', name: 'Codex' },
      { id: 'claude-agent', name: 'Claude Code' },
    ]
    hub.reconcile(makeInput({ tasks: [sessionA, sessionB, sessionC], workspaces, harnesses }))

    // Crash (`process-exited`) and auth expiry (`login-required`) notify as problem; manual cancel stays silent.
    expect(
      hub.reconcile(
        makeInput({
          tasks: [
            {
              ...sessionA,
              status: 'interrupted',
              runOutcome: 'interrupted',
              runEnd: { reason: 'process-exited', at: '2026-12-01T12:01:00.000Z' },
            },
            {
              ...sessionB,
              status: 'interrupted',
              runOutcome: 'interrupted',
              runEnd: { reason: 'login-required', at: '2026-12-01T12:01:05.000Z' },
            },
            {
              ...sessionC,
              status: 'cancelled',
              runOutcome: 'cancelled',
              runEnd: { reason: 'forced-stop', at: '2026-12-01T12:01:10.000Z' },
            },
          ],
          workspaces,
          harnesses,
        }),
      ),
    ).toBe(true)

    const fullView = hub.viewFor({ dataScope: 'all' })
    expect(fullView.items).toHaveLength(2)
    expect(fullView.items[0]).toMatchObject({
      kind: 'failed',
      category: 'problem',
      sessionId: 'sess-crash',
      endReason: 'process-exited',
      projectName: 'Latch Core',
      agentName: 'Codex',
      active: true,
    })
    expect(fullView.items[1]).toMatchObject({
      kind: 'failed',
      category: 'problem',
      sessionId: 'sess-auth',
      endReason: 'login-required',
      projectName: 'Latch Core',
      agentName: 'Claude Code',
      active: true,
    })

    // Windowless native reads never receive project/agent context labels.
    const nativeView = hub.viewFor({ dataScope: 'all', nativeWithoutWindow: true })
    expect(nativeView.items[0]?.projectName).toBeUndefined()
    expect(nativeView.items[0]?.agentName).toBeUndefined()
    expect(nativeView.items[0]?.endReason).toBe('process-exited')
  })

  it('catches fast-failing chat-mode runs without runId once noteRunStarted recorded the session active', () => {
    const hub = new HostNotificationHub(() => false)
    const chat = makeTask({
      id: 'chat-1',
      title: 'Quick question',
      status: 'idle',
      runId: undefined,
      updatedAt: '2026-12-01T12:00:00.000Z',
    })
    hub.reconcile(makeInput({ tasks: [chat] }))
    // Follow-up starts and fails immediately before any reconcile observed `running`.
    hub.noteRunStarted('chat-1')
    expect(
      hub.reconcile(
        makeInput({
          tasks: [
            {
              ...chat,
              status: 'failed',
              runOutcome: 'failed',
              updatedAt: '2026-12-01T12:00:02.000Z',
            },
          ],
        }),
      ),
    ).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).items.map(i => `${i.kind}:${i.sessionId}`)).toEqual(['failed:chat-1'])
  })

  it('attaches sanitized one-line reply excerpts once on settlement and strips them from windowless and attention-only views', () => {
    const hub = new HostNotificationHub(() => false)
    const running = makeTask({ id: 'sess-ex', status: 'running', runId: 'run-ex' })
    hub.reconcile(makeInput({ tasks: [running] }))
    expect(hub.pendingExcerptSessions([running])).toEqual([])

    const settled: TaskSummary = {
      ...running,
      status: 'idle',
      runOutcome: 'completed',
      updatedAt: '2026-12-01T12:05:00.000Z',
    }
    expect(hub.pendingExcerptSessions([settled])).toEqual(['sess-ex'])
    const secret = ['sk', 'proj', 'a1B2'.repeat(8)].join('-')
    const rawReply = `## Done\n\nUpdated [TurnCards.tsx](file:///tmp/TurnCards.tsx) with key ${secret}\n\`\`\`ts\nconst x = 1\n\`\`\``
    expect(
      hub.reconcile(
        makeInput({
          tasks: [settled],
          replyExcerpts: new Map([['sess-ex', rawReply]]),
        }),
      ),
    ).toBe(true)
    // Subsequent reconciles never re-request the excerpt for an already-settled run.
    expect(hub.pendingExcerptSessions([settled])).toEqual([])

    const full = hub.viewFor({ dataScope: 'all' })
    expect(full.items[0]?.excerpt).toContain('Updated TurnCards.tsx')
    expect(full.items[0]?.excerpt).not.toContain(secret)
    expect(full.items[0]?.excerpt).not.toContain('const x = 1')

    expect(hub.viewFor({ dataScope: 'all', nativeWithoutWindow: true }).items[0]?.excerpt).toBeUndefined()
    expect(hub.viewFor({ dataScope: 'all', attentionOnly: true }).items[0]?.excerpt).toBeUndefined()
  })

  it('says what still goes on in the background, before the reply', () => {
    const hub = new HostNotificationHub(() => false)
    const running: TaskSummary = {
      id: 'sess-bg',
      harnessId: 'codex',
      title: 'Build',
      status: 'running',
      model: 'gpt-5',
      runId: 'run-1',
      createdAt: '2026-12-01T12:00:00.000Z',
      updatedAt: '2026-12-01T12:00:00.000Z',
    }
    hub.reconcile(makeInput({ tasks: [running] }))
    const background = { tasks: 1, commands: 1 }
    const settled: TaskSummary = { ...running, status: 'idle', runOutcome: 'completed', updatedAt: '2026-12-01T12:05:00.000Z', background }
    hub.reconcile(makeInput({ tasks: [settled], replyExcerpts: new Map([['sess-bg', 'The server is up.']]) }))
    expect(hub.viewFor({ dataScope: 'all' }).items).toMatchObject([
      { kind: 'completed', excerpt: '这一轮已结束，后台还有 2 项在进行。The server is up.' },
    ])
  })

  it('asks for no excerpt while a queued prompt holds the ready notification back', () => {
    const hub = new HostNotificationHub(() => false)
    const running = makeTask({ id: 'sess-queue', status: 'running', runId: 'run-1' })
    hub.reconcile(makeInput({ tasks: [running] }))
    const settled: TaskSummary = { ...running, status: 'idle', runOutcome: 'completed', updatedAt: '2026-12-01T12:05:00.000Z' }
    const queued = (id: string) => id === 'sess-queue'
    // The turn between two queued prompts never notifies, so its reply is not read for it.
    expect(hub.pendingExcerptSessions([settled])).toEqual(['sess-queue'])
    expect(hub.pendingExcerptSessions([settled], queued)).toEqual([])
    expect(hub.reconcile(makeInput({ tasks: [settled], hasQueuedNext: queued }))).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).items).toEqual([])
  })

  it('prevents false completions on adopted/unstarted sessions, idle updatedAt touches, open team leads, and already-inactive ready feed items', () => {
    const hub = new HostNotificationHub(() => false)
    const chat = makeTask({
      id: 'chat-touch',
      title: 'Chat without runId',
      status: 'idle',
      runId: undefined,
      runOutcome: 'completed',
      updatedAt: '2026-12-01T12:00:00.000Z',
    })
    const lead = makeTask({ id: 'lead-open', title: 'Team lead', status: 'running', runId: 'lead-r1' })
    hub.reconcile(makeInput({ tasks: [chat, lead] }))

    // 1. Fast chat-mode run without runId settles once via noteRunStarted, then subsequent idle updatedAt touches emit nothing.
    hub.noteRunStarted('chat-touch')
    const chatDone1: TaskSummary = { ...chat, updatedAt: '2026-12-01T12:00:05.000Z' }
    expect(hub.reconcile(makeInput({ tasks: [chatDone1, lead] }))).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).items.filter(i => i.sessionId === 'chat-touch')).toHaveLength(1)

    // Metadata/rename/stray touch changes updatedAt while chat-touch stays idle -> must NOT emit a second completed notification!
    const chatTouched: TaskSummary = { ...chatDone1, title: 'Renamed chat', updatedAt: '2026-12-01T12:00:15.000Z' }
    expect(hub.pendingExcerptSessions([chatTouched])).toEqual([])
    expect(hub.reconcile(makeInput({ tasks: [chatTouched, lead] }))).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).items.filter(i => i.sessionId === 'chat-touch')).toHaveLength(1)

    // 2. Adopted external CLI session and unstarted seeded session appearing after seed emit zero completions.
    const adopted = makeTask({
      id: 'adopted-agy',
      title: 'External Antigravity run',
      status: 'idle',
      runId: undefined,
      runOutcome: undefined,
      createdAt: '2026-12-01T12:01:00.000Z',
      updatedAt: '2026-12-01T12:01:00.000Z',
      imported: { from: 'antigravity', mode: 'native' },
    })
    const seededIdle = makeTask({
      id: 'seeded-wait',
      title: 'Waiting lead draft',
      status: 'idle',
      runId: undefined,
      runOutcome: undefined,
      createdAt: '2026-12-01T12:01:00.000Z',
      updatedAt: '2026-12-01T12:01:00.000Z',
    })
    expect(hub.pendingExcerptSessions([adopted, seededIdle])).toEqual([])
    expect(hub.reconcile(makeInput({ tasks: [chatTouched, lead, adopted, seededIdle] }))).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).items.some(i => i.sessionId === 'adopted-agy' || i.sessionId === 'seeded-wait')).toBe(false)

    // 3. Lead session finishes its dispatch turn while its team is still `running` / `returning` -> no premature completion!
    const runningTeam: TeamSummary = {
      id: 'tem_open',
      leadSessionId: 'lead-open',
      state: 'running',
      members: [{ itemId: 'w_1', sessionId: 'm-1', title: 'Worker', name: 'Worker', harnessId: 'standard', state: 'running' }],
      createdAt: '2026-12-01T12:00:00.000Z',
      updatedAt: '2026-12-01T12:01:00.000Z',
    }
    const leadIdle: TaskSummary = { ...lead, status: 'idle', runOutcome: 'completed', updatedAt: '2026-12-01T12:01:10.000Z' }
    expect(hub.pendingExcerptSessions([leadIdle], () => false, [runningTeam])).toEqual([])
    expect(hub.reconcile(makeInput({ tasks: [chatTouched, leadIdle], teams: [runningTeam] }))).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).items.some(i => i.sessionId === 'lead-open')).toBe(false)

    // If the team ends as `kept` (not stopped), `team-ready` emits and stays active on subsequent reconciles while lead stays idle.
    const keptTeam: TeamSummary = { ...runningTeam, state: 'kept', kept: 'lead-gone', updatedAt: '2026-12-01T12:02:00.000Z' }
    expect(hub.reconcile(makeInput({ tasks: [chatTouched, leadIdle], teams: [keptTeam] }))).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toContain('rdy:team:tem_open:1')
    expect(hub.reconcile(makeInput({ tasks: [chatTouched, leadIdle], teams: [keptTeam] }))).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toContain('rdy:team:tem_open:1')

    // 4. If chat-touch starts running again before a client observes its earlier `completed` event, `advanceNotificationFeed` emits no stale ready popup.
    const stepBase = { watermark: 0 }
    expect(
      hub.reconcile(makeInput({ tasks: [{ ...chatTouched, status: 'running', runId: 'chat-r2' }, leadIdle], teams: [keptTeam] })),
    ).toBe(true)
    const afterResume = advanceNotificationFeed(stepBase.watermark, hub.viewFor({ dataScope: 'all' }))
    expect(afterResume.fresh.some(i => i.sessionId === 'chat-touch')).toBe(false)
  })

  it('clears abnormal-interrupt notices via isAttendedOpened, drops settled team-member/personal failures, and retracts muted Agent notices', () => {
    const hub = new HostNotificationHub(() => false)
    const agentId = 'agt_00000000-0000-4000-8000-000000000009'
    const interrupted = makeTask({
      id: 'sess-int',
      title: 'Interruptible run',
      status: 'running',
      runId: 'run-i1',
      agent: { customAgentId: agentId },
    })
    const teamWorker = makeTask({
      id: 'sess-worker',
      title: 'Team worker',
      status: 'running',
      runId: 'run-w1',
      teamOf: { teamId: 'tem_1', leadSessionId: 'lead-1' },
    })
    const legacyPersonal = makeTask({
      id: 'sess-legacy',
      title: 'Old assistant',
      status: 'running',
      runId: 'run-p1',
      personal: { assistantId: 'old-a' },
    })
    const activeAgents: Array<Pick<CustomAgentSummary, 'id' | 'notifications'>> = [
      { id: agentId, notifications: { completed: true, failed: true, waiting: true } },
    ]
    hub.reconcile(makeInput({ tasks: [interrupted, teamWorker, legacyPersonal], customAgents: activeAgents }))

    const settledInt: TaskSummary = {
      ...interrupted,
      status: 'interrupted',
      runOutcome: 'interrupted',
      runEnd: { reason: 'process-exited', at: '2026-12-01T12:01:00.000Z' },
    }
    const settledWorker: TaskSummary = {
      ...teamWorker,
      status: 'failed',
      runOutcome: 'failed',
      board: { group: 'attention', reason: 'failed', settle: 'run-w1' },
    }
    const settledLegacy: TaskSummary = {
      ...legacyPersonal,
      status: 'failed',
      runOutcome: 'failed',
      board: { group: 'attention', reason: 'failed', settle: 'run-p1' },
    }
    // Team worker and legacy personal settled failures do not emit notifications; abnormal interruption does.
    expect(hub.pendingExcerptSessions([settledInt, settledWorker, settledLegacy])).toEqual(['sess-int'])
    expect(hub.reconcile(makeInput({ tasks: [settledInt, settledWorker, settledLegacy], customAgents: activeAgents }))).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toEqual(['err:sess-int:run-i1'])

    // Attending the abnormal interruption clears its active notice immediately across devices.
    expect(
      hub.reconcile(
        makeInput({
          tasks: [settledInt, settledWorker, settledLegacy],
          customAgents: activeAgents,
          isAttendedOpened: (id, settle) => id === 'sess-int' && settle === 'run-i1',
        }),
      ),
    ).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toEqual([])

    // Muting an Agent's failure notifications retracts any already-active failure notice from that Agent.
    const failedRun = makeTask({
      id: 'sess-mute',
      title: 'Muted agent run',
      status: 'running',
      runId: 'run-m1',
      agent: { customAgentId: agentId },
    })
    hub.reconcile(makeInput({ tasks: [failedRun], customAgents: activeAgents }))
    const failedSettled: TaskSummary = {
      ...failedRun,
      status: 'failed',
      runOutcome: 'failed',
      board: { group: 'attention', reason: 'failed', settle: 'run-m1' },
    }
    expect(hub.reconcile(makeInput({ tasks: [failedSettled], customAgents: activeAgents }))).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toContain('err:sess-mute:run-m1')
    expect(
      hub.reconcile(
        makeInput({
          tasks: [failedSettled],
          customAgents: [{ id: agentId, notifications: { completed: true, failed: false, waiting: true } }],
        }),
      ),
    ).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).not.toContain('err:sess-mute:run-m1')
  })

  it('retracts ordinary completions on confirmed Agent removal while keeping linked work, decisions and unknown outcomes', () => {
    const hub = new HostNotificationHub(() => true)
    const agent = { customAgentId: 'owner' }
    const all = () => hub.viewFor({ dataScope: 'all' })
    const running = [
      makeTask({ id: 'chat', agent }),
      makeTask({ id: 'general', generalChat: true }),
      makeTask({ id: 'work', agent, itemId: 'work-item' }),
      makeTask({ id: 'scheduled', agent, automationId: 'schedule' }),
      makeTask({ id: 'late', agent }),
      makeTask({ id: 'unknown', agent }),
      makeTask({ id: 'asking', agent }),
    ]
    const customAgents = [{ id: 'owner' }, { id: 'general' }]
    hub.reconcile(makeInput({ tasks: running, customAgents }))
    const tasks = running.map((task): TaskSummary => {
      if (task.id === 'late' || task.id === 'asking') return task
      if (task.id === 'unknown')
        return {
          ...task,
          status: 'interrupted',
          board: { group: 'attention', reason: 'unknown' },
          runEnd: { reason: 'forced-stop', at: task.updatedAt, unknownResultCount: 1 },
        }
      return { ...task, status: 'idle', runOutcome: 'completed' }
    })
    const questions = (id: string) => (id === 'asking' ? [{ id: 'question', state: 'pending' }] : [])
    hub.reconcile(makeInput({ tasks, customAgents, questions }))
    const before = all()
    expect(before.activeIds).toEqual(expect.arrayContaining(['rdy:chat:run-1', 'rdy:general:run-1']))
    hub.reconcile(makeInput({ tasks, customAgents: undefined, questions }))
    expect(all().activeIds).toEqual(before.activeIds)

    const ended = tasks.map((task): TaskSummary => (task.id === 'late' ? { ...task, status: 'idle', runOutcome: 'completed' } : task))
    hub.reconcile(makeInput({ tasks: ended, customAgents: [], questions }))
    const after = all()
    expect(
      after.items
        .filter(item => item.active)
        .map(item => item.sessionId)
        .sort(),
    ).toEqual(['asking', 'scheduled', 'unknown', 'work'])
    expect(after.items.find(item => item.sessionId === 'chat')).toMatchObject({ active: false, private: true })
    expect(after.items.some(item => item.sessionId === 'late')).toBe(false)
    expect(hub.viewFor({ dataScope: 'work' }).items).toEqual([])
  })

  it('propagates cross-device opened state on ready settlements without dropping them from notification history', () => {
    const hub = new HostNotificationHub(() => false)
    const running = makeTask({ id: 'sess-ready', title: 'Fix iOS notifications', status: 'running', runId: 'run-r1', workspaceId: 'ws-1' })
    hub.reconcile(makeInput({ tasks: [running], workspaces: [{ id: 'ws-1', name: 'latch' }] }))

    const settled: TaskSummary = {
      ...running,
      status: 'idle',
      runOutcome: 'completed',
      board: { group: 'done', settle: 'run-r1' },
    }
    expect(hub.reconcile(makeInput({ tasks: [settled], workspaces: [{ id: 'ws-1', name: 'latch' }] }))).toBe(true)
    const before = hub.viewFor({ dataScope: 'all' })
    expect(before.activeIds).toContain('rdy:sess-ready:run-r1')
    expect(before.items[0]?.opened).toBeUndefined()
    expect(hub.settlementItems()[0]).toMatchObject({ eventId: 'rdy:sess-ready:run-r1', projectName: 'latch' })
    expect(hub.settlementItems()[0]?.opened).toBeUndefined()

    // Marking the completed settlement opened (`POST /tasks/:id/attend`) keeps it active for history while marking `opened: true`.
    expect(
      hub.reconcile(
        makeInput({
          tasks: [settled],
          workspaces: [{ id: 'ws-1', name: 'latch' }],
          isAttendedOpened: (id, settle) => id === 'sess-ready' && settle === 'run-r1',
        }),
      ),
    ).toBe(true)
    const after = hub.viewFor({ dataScope: 'all' })
    expect(after.activeIds).toContain('rdy:sess-ready:run-r1')
    expect(after.items[0]?.opened).toBe(true)
    expect(hub.settlementItems()[0]?.opened).toBe(true)
    const feedStep = advanceNotificationFeed(0, after)
    expect(feedStep.fresh).toEqual([])
    expect(feedStep.openedIds?.has('rdy:sess-ready:run-r1')).toBe(true)
  })

  it('cleans rich Markdown excerpts, attaches question prompts, and allows excerpts only on local attention snapshots', () => {
    const rich = [
      '### 总结',
      '| 文件 | 状态 |',
      '| --- | --- |',
      '| [icon.svg](file:///Users/alice/latch/icon.svg) | **完成** |',
      '- [x] 修复 *样式* 与 ~~旧文案~~ <span>标签</span>',
      '```ts',
      'const truncatedWithoutClosingFence = true',
    ].join('\n')
    const cleaned = cleanNotificationExcerpt(rich, 120)
    expect(cleaned).toContain('总结')
    expect(cleaned).toContain('icon.svg')
    expect(cleaned).toContain('完成')
    expect(cleaned).toContain('修复 样式 与 旧文案 标签')
    expect(cleaned).not.toContain('file:///Users')
    expect(cleaned).not.toContain('truncatedWithoutClosingFence')
    expect(cleaned).not.toContain('| --- |')
    expect(cleaned).not.toContain('<span>')
    expect(cleanNotificationExcerpt('::browser-complete{title="Checked browser attachment access"}', 120)).toBe(
      'Checked browser attachment access',
    )
    expect(cleanNotificationExcerpt('详见 :codex-file-citation[App.tsx]{path="apps/web/src/App.tsx" line=12}。', 120)).toBe(
      '详见 App.tsx。',
    )

    const hub = new HostNotificationHub(() => false)
    const running = makeTask({ id: 'sess-q', title: 'Latch Icon Repository Location', status: 'running', runId: 'run-q1' })
    hub.reconcile(makeInput({ tasks: [running] }))
    expect(
      hub.reconcile(
        makeInput({
          tasks: [{ ...running, status: 'waiting-approval' }],
          questions: id => (id === 'sess-q' ? [{ id: 'q-1', state: 'pending', prompt: '是否把 **icon.png** 同步推送到 `main`？' }] : []),
        }),
      ),
    ).toBe(true)
    const remoteAttention = hub.viewFor({ dataScope: 'all', attentionOnly: true })
    expect(remoteAttention.items[0]?.excerpt).toBeUndefined()
    const localAttention = hub.viewFor({ dataScope: 'all', attentionOnly: true, allowAttentionExcerpt: true })
    expect(localAttention.items[0]?.excerpt).toBe('是否把 icon.png 同步推送到 main？')
    const windowless = hub.viewFor({ dataScope: 'all', nativeWithoutWindow: true, attentionOnly: true, allowAttentionExcerpt: true })
    expect(windowless.items[0]?.excerpt).toBeUndefined()

    // Long titles truncate cleanly with an ellipsis, and settlementItems() carries cleaned reply excerpts for push.
    expect(cleanNotificationTitle('a'.repeat(100), 80)).toBe(`${'a'.repeat(79)}…`)
    expect(
      hub.reconcile(
        makeInput({
          tasks: [{ ...running, status: 'idle', runOutcome: 'completed', updatedAt: '2026-12-01T12:00:20.000Z' }],
          replyExcerpts: new Map([['sess-q', '已把 `icon.png` 同步到 **main**。']]),
        }),
      ),
    ).toBe(true)
    expect(hub.settlementItems().find(item => item.sessionId === 'sess-q')?.excerpt).toBe('已把 icon.png 同步到 main。')
  })
  it('tells a run a Host restart interrupted once, after the restart, and not again after the next one', () => {
    const told = new Set<string>()
    const log = { has: (id: string) => told.has(id), add: (id: string) => void told.add(id) }
    const stopped = makeTask({
      id: 'sess-stopped',
      status: 'interrupted',
      runOutcome: 'interrupted',
      runEnd: { reason: 'host-stopped', at: '2026-12-01T11:59:00.000Z' },
    })
    const old = makeTask({
      id: 'sess-old',
      runId: 'run-old',
      status: 'interrupted',
      runOutcome: 'interrupted',
      runEnd: { reason: 'host-stopped', at: '2026-11-28T11:59:00.000Z' },
    })
    const cancelled = makeTask({
      id: 'sess-cancelled',
      runId: 'run-c',
      status: 'cancelled',
      runOutcome: 'cancelled',
      runEnd: { reason: 'forced-stop', at: '2026-12-01T11:59:30.000Z' },
    })
    const first = new HostNotificationHub(() => false, log)
    // The first pass after the restart: the interrupted run is news, older and cancelled ones are not.
    expect(first.reconcile(makeInput({ tasks: [stopped, old, cancelled] }))).toBe(true)
    const view = first.viewFor({ dataScope: 'all' })
    expect(view.items).toEqual([
      expect.objectContaining({
        eventId: 'err:sess-stopped:run-1',
        kind: 'failed',
        category: 'problem',
        endReason: 'host-stopped',
        active: true,
      }),
    ])
    expect(told).toEqual(new Set(['err:sess-stopped:run-1']))
    // It stays active until the session is opened or run again.
    expect(first.reconcile(makeInput({ tasks: [stopped, old, cancelled] }))).toBe(false)
    expect(first.viewFor({ dataScope: 'all' }).activeIds).toEqual(['err:sess-stopped:run-1'])
    expect(first.reconcile(makeInput({ tasks: [stopped], isAttendedOpened: () => true }))).toBe(true)
    expect(first.viewFor({ dataScope: 'all' }).activeIds).toEqual([])

    // Another restart: the same interrupted run is not told twice.
    const second = new HostNotificationHub(() => false, log)
    expect(second.reconcile(makeInput({ tasks: [stopped, old, cancelled] }))).toBe(false)
    expect(second.viewFor({ dataScope: 'all' }).items).toEqual([])

    // A run an Agent process stop ended while the Host was running is not announced as a restart's doing later on.
    const third = new HostNotificationHub(() => false, log)
    third.reconcile(makeInput({ tasks: [] }))
    const live = makeTask({
      id: 'sess-live',
      runId: 'run-live',
      status: 'interrupted',
      runOutcome: 'interrupted',
      runEnd: { reason: 'host-stopped', at: '2026-12-01T12:00:05.000Z' },
    })
    expect(third.reconcile(makeInput({ tasks: [live] }))).toBe(false)
    expect(told.has('err:sess-live:run-live')).toBe(true)
    expect(new HostNotificationHub(() => false, log).reconcile(makeInput({ tasks: [live] }))).toBe(false)

    // Without a log (older wiring) nothing is told, as before.
    const silent = new HostNotificationHub(() => false)
    expect(silent.reconcile(makeInput({ tasks: [stopped] }))).toBe(false)
  })
  it('marks team-ready and pr-feedback notifications opened once their session settlement is attended', () => {
    const hub = new HostNotificationHub(() => false)
    const lead = makeTask({ id: 'lead-open', status: 'idle', runId: 'r-lead', runOutcome: 'completed' })
    const prTask = makeTask({ id: 'pr-open', status: 'idle', runId: 'r-pr', runOutcome: 'completed' })
    const team: TeamSummary = {
      id: 'tem_open',
      leadSessionId: 'lead-open',
      state: 'running',
      round: 1,
      members: [{ itemId: 'w_1', sessionId: 'mem-1', title: 'Part A', name: 'Part A', harnessId: 'standard', state: 'running' }],
      createdAt: '2026-12-01T12:00:00.000Z',
      updatedAt: '2026-12-01T12:00:00.000Z',
    }
    hub.reconcile(makeInput({ tasks: [lead, prTask], teams: [team] }))

    const keptTeam: TeamSummary = { ...team, state: 'kept', updatedAt: '2026-12-01T12:01:00.000Z' }
    const prNotices = [{ sessionId: 'pr-open', at: '2026-12-01T12:01:05.000Z', outcome: 'held' }]
    expect(hub.reconcile(makeInput({ tasks: [lead, prTask], teams: [keptTeam], prNotices }))).toBe(true)
    const before = hub.viewFor({ dataScope: 'all' }).items
    expect(before.find(i => i.eventId === 'rdy:team:tem_open:1')?.opened).toBeUndefined()
    expect(before.find(i => i.eventId === 'prf:pr-open:2026-12-01T12:01:05.000Z')?.opened).toBeUndefined()

    const attended = new Set<string>(['lead-open:r-lead', 'pr-open:r-pr'])
    expect(
      hub.reconcile(
        makeInput({
          tasks: [lead, prTask],
          teams: [keptTeam],
          prNotices,
          isAttendedOpened: (sid, settle) => attended.has(`${sid}:${settle}`),
        }),
      ),
    ).toBe(true)
    const after = hub.viewFor({ dataScope: 'all' }).items
    expect(after.find(i => i.eventId === 'rdy:team:tem_open:1')?.opened).toBe(true)
    expect(after.find(i => i.eventId === 'prf:pr-open:2026-12-01T12:01:05.000Z')?.opened).toBe(true)
  })
  it('suppresses orphan decision notifications for detached remote: roomOf backing sessions while keeping local room decisions', () => {
    const hub = new HostNotificationHub(() => false)
    hub.reconcile(makeInput({ tasks: [] }))

    const localRoomTask = makeTask({
      id: 'sess-local-room',
      title: '本地群 · 审阅官',
      status: 'waiting-approval',
      roomOf: { roomId: 'rm_local_1', agentId: 'agt_1' },
    })
    const detachedRoomTask = makeTask({
      id: 'sess-detached-room',
      title: '跨机群 · 远端助手',
      status: 'waiting-approval',
      roomOf: { roomId: 'remote:dev_1111111111111111111111:rm_origin_1', agentId: 'agt_2' },
    })
    const approvals: Approval[] = [
      { id: 'ap-local-room', sessionId: 'sess-local-room', toolName: 'bash', reason: 'run', requestedAt: '2026-12-01T12:00:01.000Z' },
      { id: 'ap-detached-room', sessionId: 'sess-detached-room', toolName: 'bash', reason: 'run', requestedAt: '2026-12-01T12:00:02.000Z' },
    ]
    const questions = (id: string): PendingQuestionSummary[] =>
      id === 'sess-detached-room'
        ? [{ id: 'q-detached', state: 'pending' }]
        : id === 'sess-local-room'
          ? [{ id: 'q-local', state: 'pending' }]
          : []

    hub.reconcile(makeInput({ tasks: [localRoomTask, detachedRoomTask], approvals, questions }))
    const view = hub.viewFor({ dataScope: 'all' })
    expect(view.activeIds).toEqual(['apr:ap-local-room', 'qst:q-local'])
    expect(view.items.some(item => item.sessionId === 'sess-detached-room')).toBe(false)
  })

  it('keeps the told interrupted runs in a 0600 file that survives a restart and starts empty when unreadable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-test-interrupted-'))
    try {
      const log = await InterruptedNotices.open(dir)
      log.add('err:s1:r1')
      await log.settled()
      const path = join(dir, 'identity', 'interrupted-notices.json')
      expect((await stat(path)).mode & 0o077).toBe(0)
      expect((await InterruptedNotices.open(dir)).has('err:s1:r1')).toBe(true)
      await writeFile(path, '{"version":1,"told":[],"extra":1}', { mode: 0o600 })
      expect((await InterruptedNotices.open(dir)).has('err:s1:r1')).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('detects explicit @用户 / @User / @你 / @所有人 / @all mentions while ignoring code blocks, emails, and longer @Agent names', () => {
    const agents = [
      { id: 'a1', name: 'UserGuide' },
      { id: 'a2', name: '你我助手' },
      { id: 'a3', name: '架构师' },
    ]
    expect(roomMessageMentionsUser('结论已出，请 @用户 拍板。', agents)).toBe(true)
    expect(roomMessageMentionsUser('Hey @User, please check this.', agents)).toBe(true)
    expect(roomMessageMentionsUser('@所有人 本轮联调已完成', agents)).toBe(true)
    expect(roomMessageMentionsUser('Ping @all for final sign-off', agents)).toBe(true)
    expect(roomMessageMentionsUser('这部分需要 @你 确认一下预算', agents)).toBe(true)
    expect(roomMessageMentionsUser('请 @你看看这个方案是否可行', agents)).toBe(true)

    // Must NOT match polite phrases, compound technical nouns, emails, code spans/fences, or prefix of an Agent name.
    expect(roomMessageMentionsUser('@你好，我是测试', agents)).toBe(false)
    expect(roomMessageMentionsUser('@你们 先对齐一下，看看 @你的 方案', agents)).toBe(false)
    expect(roomMessageMentionsUser('数据库里的 @用户名、@用户ID 与 @用户组 字段保持不变', agents)).toBe(false)
    expect(roomMessageMentionsUser('联系邮箱 dev@user.com 或 all@company.org', agents)).toBe(false)
    expect(roomMessageMentionsUser('请 `@用户` 不要在行内代码触发，或\n```\n@所有人\n@User\n```', agents)).toBe(false)
    expect(roomMessageMentionsUser('先交给 @UserGuide 和 @你我助手 处理', agents)).toBe(false)
    expect(roomMessageMentionsUser('@UserGuide 看完后请 @用户 决定', agents)).toBe(true)
  })

  it('suppresses mid-chain @用户 noise, emits room-ready once when the full chain finishes, honors Needs-me mode, and surfaces held states', () => {
    const hub = new HostNotificationHub(() => false)
    // Pre-existing idle room at startup is seeded as baseline and emits nothing.
    hub.reconcile(
      makeInput({
        rooms: [
          {
            id: 'rm_existing',
            title: '历史聊天室',
            notifications: 'all',
            busy: false,
            settledReply: {
              messageId: 'rmsg_old',
              at: '2026-12-01T11:00:00.000Z',
              agentId: 'agt_1',
              agentName: '小满',
              excerpt: '@用户 旧消息',
              mentionsUser: true,
            },
            failures: [],
          },
        ],
      }),
    )
    expect(hub.viewFor({ dataScope: 'all' }).items).toEqual([])

    // Start a live collaboration round in `rm_collab`.
    hub.noteRoomStarted('rm_collab')
    // One member has finished while another is still running (`busy: true`): nothing is told yet.
    expect(
      hub.reconcile(
        makeInput({
          workspaces: [{ id: 'ws-pay', name: 'payments' }],
          rooms: [
            {
              id: 'rm_collab',
              title: '支付重构群',
              workspaceId: 'ws-pay',
              notifications: 'all',
              busy: true,
              failures: [],
            },
          ],
        }),
      ),
    ).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toEqual([])

    // A step that waits for the person is told even under `mentions` ("仅需处理"), and names the line to continue from.
    expect(
      hub.reconcile(
        makeInput({
          workspaces: [{ id: 'ws-pay', name: 'payments' }],
          rooms: [
            {
              id: 'rm_collab',
              title: '支付重构群',
              workspaceId: 'ws-pay',
              notifications: 'mentions',
              busy: false,
              held: 'rmsg_stop_1',
              failures: [],
            },
          ],
        }),
      ),
    ).toBe(true)
    const heldView = hub.viewFor({ dataScope: 'all' })
    expect(heldView.activeIds).toEqual(['lim:room:rm_collab:rmsg_stop_1'])
    expect(heldView.items.find(i => i.kind === 'room-limit')).toMatchObject({ category: 'decision', targetId: 'rmsg_stop_1' })

    // Now the full chain finishes with a final summary (`rmsg_m2`) -> emits `room-ready` once under `all`!
    expect(
      hub.reconcile(
        makeInput({
          workspaces: [{ id: 'ws-pay', name: 'payments' }],
          rooms: [
            {
              id: 'rm_collab',
              title: '支付重构群',
              workspaceId: 'ws-pay',
              notifications: 'all',
              busy: false,
              settledReply: {
                messageId: 'rmsg_m2',
                at: '2026-12-01T12:02:00.000Z',
                agentId: 'agt_fe',
                agentName: '前端助手',
                excerpt: '接口联调代码已同步完成。',
                mentionsUser: true,
              },
              failures: [],
            },
          ],
        }),
      ),
    ).toBe(true)
    const doneView = hub.viewFor({ dataScope: 'all', allowAttentionExcerpt: true })
    expect(doneView.activeIds).toEqual(['rdy:room:rm_collab:rmsg_m2'])
    expect(doneView.items.find(i => i.eventId === 'rdy:room:rm_collab:rmsg_m2')).toMatchObject({
      kind: 'room-ready',
      category: 'ready',
      roomId: 'rm_collab',
      targetId: 'rmsg_m2',
      sessionTitle: '支付重构群',
      projectName: 'payments',
      agentName: '前端助手',
      private: true,
      excerpt: '接口联调代码已同步完成。',
    })
    // Private boundary: `work` scope and windowless native polling never see room notifications.
    expect(hub.viewFor({ dataScope: 'work' }).items).toEqual([])
    expect(hub.viewFor({ dataScope: 'all', nativeWithoutWindow: true }).items).toEqual([])

    // Attending the room (`opened: true`) marks ready items `opened: true`.
    expect(
      hub.reconcile(
        makeInput({
          rooms: [
            {
              id: 'rm_collab',
              title: '支付重构群',
              notifications: 'all',
              busy: false,
              settledReply: {
                messageId: 'rmsg_m2',
                at: '2026-12-01T12:02:00.000Z',
                agentId: 'agt_fe',
                agentName: '前端助手',
                opened: true,
              },
              failures: [],
            },
          ],
        }),
      ),
    ).toBe(true)
    expect(
      hub
        .viewFor({ dataScope: 'all' })
        .items.filter(i => i.kind === 'room-ready')
        .every(item => item.opened === true),
    ).toBe(true)

    // A step that waits and a member that failed are told even under `mute`.
    expect(
      hub.reconcile(
        makeInput({
          rooms: [
            {
              id: 'rm_collab',
              title: '支付重构群',
              notifications: 'mute',
              busy: false,
              held: 'rmsg_stop_2',
              failures: [
                {
                  messageId: 'rmsg_err_1',
                  at: '2026-12-01T12:03:00.000Z',
                  agentId: 'agt_fe',
                  agentName: '前端助手',
                  excerpt: '构建脚本返回非零退出码',
                },
              ],
            },
          ],
        }),
      ),
    ).toBe(true)
    const mutedActive = hub.viewFor({ dataScope: 'all' }).activeIds
    expect(mutedActive).toContain('lim:room:rm_collab:rmsg_stop_2')
    expect(mutedActive).toContain('err:room:rm_collab:rmsg_err_1')
    // Muting retracted the ready/mention active items.
    expect(mutedActive).not.toContain('rdy:at:rm_collab:rmsg_m1')
    expect(mutedActive).not.toContain('rdy:room:rm_collab:rmsg_m2')

    // Withholding `rooms: undefined` during a pending write preserves active room notifications without wiping baseline sets.
    expect(hub.reconcile(makeInput({ rooms: undefined }))).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toEqual(mutedActive)

    // Messages completed while muted do NOT retroactively blast notifications when the room is later unmuted to `all`.
    expect(
      hub.reconcile(
        makeInput({
          rooms: [
            {
              id: 'rm_muted_round',
              title: '静默群',
              notifications: 'mute',
              busy: false,
              settledReply: { messageId: 'rmsg_silent_done', at: '2026-12-01T12:04:05.000Z', agentId: 'agt_fe', excerpt: '静默期收尾' },
              failures: [],
            },
          ],
        }),
      ),
    )
    expect(
      hub.reconcile(
        makeInput({
          rooms: [
            {
              id: 'rm_muted_round',
              title: '静默群',
              notifications: 'all',
              busy: false,
              settledReply: { messageId: 'rmsg_silent_done', at: '2026-12-01T12:04:05.000Z', agentId: 'agt_fe', excerpt: '静默期收尾' },
              failures: [],
            },
          ],
        }),
      ),
    ).toBe(false)
    expect(hub.viewFor({ dataScope: 'all' }).activeIds).toEqual([])
  })

  it('tells about each stopped step once, and still tells when what the person asked next has finished', () => {
    const hub = new HostNotificationHub(() => false)
    type RoomInput = NonNullable<HostNotificationInput['rooms']>[number]
    const tell = (room: Partial<RoomInput> = {}) => {
      hub.reconcile(makeInput({ rooms: [{ id: 'rm_a', title: '支付', notifications: 'all', busy: false, failures: [], ...room }] }))
      return hub.viewFor({ dataScope: 'all' })
    }
    const reply = (messageId: string) => ({ messageId, at: '2026-12-01T12:01:00.000Z', agentId: 'agt_fe' })
    tell({ busy: true })
    expect(tell({ held: 'rmsg_stop_1', settledReply: reply('rmsg_1') }).activeIds).toEqual(['lim:room:rm_a:rmsg_stop_1'])
    const told = tell({ held: 'rmsg_stop_1' }).items.length
    expect(tell({ busy: true }).activeIds).toEqual([])
    expect(tell({ held: 'rmsg_stop_1' }).items).toHaveLength(told)
    expect(tell({ held: 'rmsg_stop_2' }).activeIds).toEqual(['lim:room:rm_a:rmsg_stop_2'])

    // The person asked something else meanwhile. An earlier task that failed on the side does not keep its end quiet.
    const failure = { messageId: 'rmsg_err', at: '2026-12-01T12:02:00.000Z', agentId: 'agt_arch' }
    expect(tell({ settledReply: reply('rmsg_2'), failures: [failure] }).activeIds.toSorted()).toEqual([
      'err:room:rm_a:rmsg_err',
      'rdy:room:rm_a:rmsg_2',
    ])
  })

  it('attributes 1:1 General Agent (generalChat) notifications to 通用 and honors its notification preferences', () => {
    const hub = new HostNotificationHub(() => false)
    const runningGeneral = makeTask({
      id: 'sess-gen-1',
      title: '通用',
      status: 'running',
      runId: 'run-g1',
      generalChat: true,
      agentPrivate: true,
    })
    hub.reconcile(
      makeInput({
        tasks: [runningGeneral],
        customAgents: [{ id: 'general', name: '通用', notifications: { completed: true, waiting: true, failed: true } }],
        harnesses: [{ id: 'standard', name: 'Latch Standard' }],
      }),
    )
    expect(
      hub.reconcile(
        makeInput({
          tasks: [{ ...runningGeneral, status: 'idle', runOutcome: 'completed', updatedAt: '2026-12-01T12:05:00.000Z' }],
          customAgents: [{ id: 'general', name: '通用', notifications: { completed: true, waiting: true, failed: true } }],
          harnesses: [{ id: 'standard', name: 'Latch Standard' }],
        }),
      ),
    ).toBe(true)
    expect(hub.viewFor({ dataScope: 'all' }).items[0]?.agentName).toBe('通用')
  })
})
