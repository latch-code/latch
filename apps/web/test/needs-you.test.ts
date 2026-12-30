import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type {
  AgentRoomSummary,
  AppSnapshot,
  BoardReason,
  ComputerSummary,
  CustomAgentSummary,
  HandoffSummary,
  TaskSummary,
  WorkItemSummary,
} from '@latch-code/protocol'
import { agentsOverview } from '../src/agents/roster.ts'
import { agentWorkbenchData } from '../src/agents/workbench.ts'
import { boardColumns, NO_FILTERS } from '../src/board/model.ts'
import { remoteCards } from '../src/board/remote.ts'
import { projectAttention } from '../src/core/projectNavigation.ts'
import { listedAgentMap } from '../src/core/projection.ts'
import {
  findNeedsYou,
  inboxGroup,
  needsYouAmong,
  needsYouCount,
  needsYouIn,
  needsYouUnder,
  type NeedsYouItem,
} from '../src/core/needsYou.ts'
import { needsYouHolds, needsYouOf } from '../src/needsYouList.ts'
import { needsYouWords } from '../src/shell/needsYouWords.ts'
import {
  buildNotificationCenter,
  emptyNotificationLedger,
  mergeRemoteNotifications,
  queueEntries,
  type NotificationLedgerState,
} from '../src/core/notificationCenter.ts'
import { cardsInProject } from '../src/shell/projectCards.ts'
import { placeWaits } from '../src/shell/spaces.ts'
import { StartCounts } from '../src/shell/StartCounts.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import WorkInbox from '../src/shell/WorkInbox.tsx'
import { snapshot } from './collaboration-snapshot.ts'

const time = '2026-12-24T12:00:00Z'
const NOW = Date.parse(time)
const waits = (reason: BoardReason) => ({ card: true as const, group: 'attention' as const, reason, settle: 'run' })
const task = (id: string, extra: Partial<TaskSummary> = {}) =>
  ({
    id,
    title: 'session ' + id,
    mode: 'agent',
    status: 'idle',
    updatedAt: time,
    harnessId: 'standard',
    workspaceId: 'web',
    board: { card: true, group: 'done' },
    ...extra,
  }) as TaskSummary
const asks = (id: string, extra: Partial<TaskSummary> = {}) => task(id, { status: 'waiting-approval', board: waits('approval'), ...extra })
const failed = (id: string, extra: Partial<TaskSummary> = {}) => task(id, { status: 'failed', board: waits('failed'), ...extra })
const item = (id: string, sessionIds: string[], board: WorkItemSummary['board'], extra: Partial<WorkItemSummary> = {}) =>
  ({
    id,
    title: 'item ' + id,
    projectId: 'web',
    sessionIds,
    board,
    revision: 1,
    createdAt: time,
    updatedAt: time,
    ...extra,
  }) as WorkItemSummary
const room = (id: string, extra: Partial<AgentRoomSummary> = {}) =>
  ({
    id,
    title: 'room ' + id,
    memberIds: ['agt_1'],
    messageCount: 1,
    revision: 1,
    createdAt: time,
    updatedAt: time,
    ...extra,
  }) as AgentRoomSummary
const approval = (id: string, sessionId: string) =>
  ({ id, sessionId, toolName: 'write_file', requestedAt: time, reason: 'write' }) as AppSnapshot['approvals'][number]
const handoff = (id: string, sourceSessionId: string, targetSessionId: string | undefined, extra: Partial<HandoffSummary> = {}) =>
  ({
    id,
    sourceSessionId,
    ...(targetSessionId ? { targetSessionId } : {}),
    status: 'started',
    returnScope: 'summary',
    agentDispatched: true,
    updatedAt: time,
    ...extra,
  }) as HandoffSummary
const catalog = {
  harnesses: [],
  providers: [],
  defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'web' },
  features: { workItems: true, agentReach: true },
  workspaces: [
    { id: 'default', name: 'Default', path: '/tmp' },
    { id: 'web', name: 'Web', path: '/web' },
    { id: 'app', name: 'App', path: '/app' },
  ],
} as unknown as NonNullable<AppSnapshot['catalog']>
const agent = (id: string) => ({ id, name: 'Agent ' + id }) as CustomAgentSummary
const chat = (id: string, owner: string, extra: Partial<TaskSummary> = {}) =>
  task(id, { agent: { customAgentId: owner }, workspaceId: 'default', board: { group: 'done' }, ...extra })

const notesOf = (state: AppSnapshot, ledger: NotificationLedgerState = emptyNotificationLedger()) =>
  buildNotificationCenter(state, { ledger, isSessionUnread: () => false })
/** The list a window with one computer has. */
const listed = (state: AppSnapshot, ledger?: NotificationLedgerState) => needsYouOf(queueEntries(notesOf(state, ledger)), state)
const ids = (items: readonly NeedsYouItem[]) => items.map(entry => JSON.parse(entry.key).slice(1).join(':')).toSorted()
/** The number the board's 「需要你」 column shows over the same cards. */
const column = (tasks: readonly TaskSummary[], items: readonly WorkItemSummary[] = []) =>
  boardColumns(tasks, NO_FILTERS, catalog.workspaces, NOW, items).find(entry => entry.group === 'attention')!

/** Every kind of thing at once, several of them twice over. */
function busy() {
  const tasks = [
    asks('code'),
    failed('broken', { workspaceId: 'app' }),
    task('unknown', { status: 'interrupted', runEnd: { reason: 'forced-stop', unknownResultCount: 2, at: time }, board: waits('unknown') }),
    asks('one'),
    failed('two'),
    task('sent', { status: 'running', pendingQuestions: 1, board: waits('question') }),
    task('calm', { status: 'running', board: { card: true, group: 'running' } }),
    task('delivered', { board: { card: true, group: 'deliver' } }),
    chat('talk', 'agt_1', { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
    chat('quiet', 'agt_2'),
    task('backing', {
      status: 'waiting-approval',
      roomOf: { roomId: 'rm_1', agentId: 'agt_2' },
      workspaceId: 'default',
      board: { group: 'attention', reason: 'approval' },
    } as Partial<TaskSummary>),
  ]
  return snapshot(tasks, {
    catalog,
    customAgents: [agent('agt_1'), agent('agt_2')],
    approvals: [approval('a1', 'code'), approval('a2', 'code'), approval('a3', 'one'), approval('a4', 'talk'), approval('a5', 'backing')],
    items: [
      item('pair', ['one', 'two'], { group: 'attention', reason: 'approval' }),
      item('asked', ['calm'], { group: 'attention', reason: 'question', postId: 'post' }),
      item('checked', ['delivered'], { group: 'deliver' }, { dispatchedSessionIds: ['delivered'] }),
      item('dispatched', ['sent'], { group: 'attention', reason: 'question' }),
    ],
    handoffs: [handoff('h1', 'talk', 'sent'), handoff('h2', 'quiet', undefined, { status: 'start-failed' })],
    agentRooms: [
      room('rm_1', { attention: { kind: 'approval', count: 1, sessionId: 'backing' }, decision: { id: 'q', at: time, count: 3 } }),
      room('rm_2', { decision: { id: 'q2', at: time, count: 1 }, workspaceId: 'web' }),
      room('rm_3'),
    ],
    agentProposals: { agt_1: { pending: 4, at: time } },
    agentReach: { agt_2: { held: 2, at: time } },
    sourceReplyAttention: [
      { id: 'draft', agentId: 'agt_1', sessionId: 'talk', turnRequestId: 'r', revision: 1 },
      { id: 'draft-2', agentId: 'agt_1', sessionId: 'talk', turnRequestId: 'r', revision: 1 },
    ],
    projectCoordinators: [
      {
        projectId: 'web',
        revision: 1,
        milestone: 1,
        memoryCount: 0,
        governancePending: true,
        proposals: [
          { id: 'open', title: 'Open', state: 'open' },
          { id: 'verify', title: 'Verify', no: 3, state: 'pending_verify' },
        ],
      },
    ],
  })
}

describe('one list for 「需要你」', () => {
  it('counts one thing once, however many requests or conversations it holds', () => {
    const items = listed(busy())
    expect(ids(items)).toEqual(
      [
        'session:code',
        'session:broken',
        'session:unknown',
        'session:talk',
        'work:pair',
        'work:asked',
        'work:dispatched',
        // Checking what an Agent delivered is the 待办's own step, on the card that sits in 可交付.
        'work:checked',
        'room:rm_1',
        'room:rm_2',
        'proposals:agt_1',
        'reach:agt_2',
        'reply:draft',
        'reply:draft-2',
        'dispatch:h2',
        'project:web:governance',
        'project:web:proposal:open',
        'project:web:proposal:verify',
      ].toSorted(),
    )
    expect(new Set(items.map(entry => entry.key)).size).toBe(items.length)
    const requests = Object.fromEntries(items.map(entry => [JSON.parse(entry.key).slice(1).join(':'), entry.requests]))
    expect(requests).toMatchObject({
      'session:code': 2,
      'work:pair': 1,
      'room:rm_1': 4,
      'room:rm_2': 1,
      'proposals:agt_1': 4,
      'reach:agt_2': 2,
    })
  })

  it('says the same number in the page, the start screen and every part of the window', () => {
    const state = busy()
    const items = listed(state)
    const inboxCount = needsYouCount(items)
    expect(inboxCount).toBe(15)
    expect(ids(items.filter(row => inboxGroup(row) === 'result'))).toEqual(['project:web:proposal:open', 'proposals:agt_1', 'work:checked'])
    const shell = {
      inboxCount,
      needsYou: items,
      needsYouHere: items,
      route: { entry: 'sessions', inbox: true },
      phone: true,
      onStage: true,
      ownHostId: '',
      preferences: {},
      windowWidth: 390,
      panelLeft: 0,
      quickChatBeside: 0,
      snapshot: state,
    } as unknown as ShellState
    const page = renderToStaticMarkup(createElement(WorkInbox, { shell }))
    expect(page.match(/data-inbox-host/gu)).toHaveLength(items.length)
    expect(page).toContain(`<span class="inbox-head-count" aria-live="polite">${inboxCount} 项待处理</span>`)
    expect(page.indexOf('需要你确认')).toBeLessThan(page.indexOf('需要核对'))
    expect(page.indexOf('需要核对')).toBeLessThan(page.indexOf('结果和提议'))
    expect(page.match(/class="inbox-group"/gu)).toHaveLength(3)
    const start = renderToStaticMarkup(
      createElement(StartCounts, { needsYou: inboxCount, work: { running: 1, deliver: 0, done: 0 }, onNeedsYou() {}, onGroup() {} }),
    )
    expect(start).toContain(`<span class="start-count-value">${inboxCount}</span><span>需要你</span>`)
  })

  it('has exactly the cards of the board’s column, for the whole board and for each project', () => {
    const state = busy()
    const items = listed(state)
    const cards = column(state.tasks, state.items)
    expect(needsYouCount(items, { board: true })).toBe(cards.total)
    expect(needsYouIn(items, { board: true }).map(entry => entry.card)).toEqual(expect.arrayContaining(cards.cards.map(card => card.id)))
    for (const id of ['web', 'app']) {
      const page = cardsInProject(state, id, NOW).groups.attention
      expect(needsYouCount(items, { board: true, project: id }), id).toBe(page.length)
    }
    // Its rooms and actionable steps count. Proposals and deliveries stay visible without a badge.
    const all = needsYouIn(items, { project: 'web' })
    const attention = projectAttention(undefined, all)
    expect(attention.total).toBe(all.length - 2)
    expect(attention.home).toBe(attention.total - needsYouCount(all, { kind: 'room' }) - 1)
  })

  it('gives an Agent the rows of its own home, and the overview theirs together with the rooms', () => {
    const state = busy()
    const items = listed(state)
    for (const [id, count] of [
      ['agt_1', 4],
      ['agt_2', 2],
    ] as const) {
      const rows = agentWorkbenchData(state, id)
      expect(needsYouCount(items, { agent: id }), id).toBe(count)
      expect(
        rows.attentionSessions.length
          + rows.attentionMembers.length
          + rows.attentionDelegated.length
          + rows.replyDrafts.length
          + Number(rows.heldRequests > 0),
        id,
      ).toBe(count)
    }
    expect(needsYouCount(items, { overview: true })).toBe(4 + 2 + 2)
    expect(needsYouCount(items, { agent: 'agt_3' })).toBe(0)
  })

  it('marks a place only for what its own list leads to', () => {
    expect(placeWaits(listed(busy()), true)).toEqual({ code: true, agents: true })
    expect(placeWaits(listed(busy()), false)).toEqual({ code: false, agents: false })
    expect(placeWaits(listed(snapshot([asks('code')], { catalog })), true)).toEqual({ code: true, agents: false })
    expect(placeWaits(listed(snapshot([chat('talk', 'agt_1', { board: waits('failed'), status: 'failed' })])), true)).toEqual({
      code: false,
      agents: true,
    })
    // A step of a project is on its project alone; its coordinator's own request stands in that Agent's chat too.
    const step = { projectId: 'web', revision: 1, milestone: 1, memoryCount: 0, governancePending: true as const }
    expect(placeWaits(listed(snapshot([], { projectCoordinators: [step] })), true)).toEqual({ code: true, agents: false })
    const coordinator = { agentId: 'agt_1', name: 'Lead', sessionId: 'lead', status: 'waiting-approval' }
    const led = (tasks: TaskSummary[], extra: Partial<AppSnapshot> = {}) =>
      ({
        ...snapshot(tasks, { projectCoordinators: [{ ...step, governancePending: false, coordinator }], ...extra } as never),
      }) as AppSnapshot
    const lead = chat('lead', 'agt_1', { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } })
    expect(placeWaits(listed(led([lead])), true)).toEqual({ code: true, agents: true })
    // A device that may not read the Agents finds nothing of it there.
    const files = led([])
    files.device = { ...files.device, dataScope: 'files' }
    expect(placeWaits(listed(files), true)).toEqual({ code: true, agents: false })
  })
})

describe('what is in it is the Host’s to say', () => {
  it('drops a failure another device opened, and keeps one this device only muted or read', () => {
    const event = {
      eventId: 'err:broken:run',
      category: 'problem' as const,
      kind: 'failed' as const,
      at: time,
      active: true,
      sessionId: 'broken',
    }
    const feed = { sequence: 1, activeIds: [event.eventId], items: [event] } as unknown as NonNullable<AppSnapshot['notifications']>
    const still = snapshot([failed('broken')], { catalog, notifications: feed })
    expect(ids(listed(still))).toEqual(['session:broken'])
    expect(ids(listed(still, { readIds: [event.eventId], dismissedIds: [event.eventId] }))).toEqual(['session:broken'])
    const opened = snapshot([failed('broken', { board: { card: true, group: 'done' } })], { catalog, notifications: feed })
    expect(notesOf(opened).problemCount).toBe(1)
    expect(listed(opened)).toEqual([])
  })

  it('leaves out settled work nobody is asked about, a stop on its way and a hidden review', () => {
    const settled = { board: { group: 'attention', reason: 'failed' } as const, status: 'failed' as const }
    const tasks = [
      task('archived', { ...settled, archived: true }),
      task('member', { ...settled, teamOf: { teamId: 'tem_1', leadSessionId: 'lead' } }),
      task('legacy', { ...settled, personal: { assistantId: 'old' } }),
      task('stopping', {
        status: 'waiting-approval',
        live: { activity: 'cancelling' } as TaskSummary['live'],
        board: { card: true, group: 'running' },
      }),
      asks('review', { reviewOf: { sourceSessionId: 'x' } as unknown as TaskSummary['reviewOf'] }),
    ]
    const state = snapshot(tasks, { catalog, approvals: [approval('a', 'stopping'), approval('b', 'review')] })
    expect(listed(state)).toEqual([])
    // A live wait counts wherever it is, and a request of a session this device is not listing still waits.
    const live = snapshot([asks('archived', { archived: true, board: { group: 'attention', reason: 'approval' } })], {
      catalog,
      approvals: [approval('c', 'outside')],
    })
    expect(ids(listed(live))).toEqual(['session:archived', 'session:outside'])
  })

  it('follows an Agent whose failure notices are off, on its own home too, but never empties the board', () => {
    const muted = { ...agent('agt_1'), notifications: { completed: true, failed: false, waiting: true } }
    const failure = { status: 'failed' as const, board: { group: 'attention', reason: 'failed' } as const }
    const chats = [
      chat('failed', 'agt_1', failure),
      chat('asks', 'agt_1', { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
      chat('loud', 'agt_2', failure),
      chat('run', 'agt_1', { ...failure, automationId: 'auto', board: waits('failed') }),
    ]
    const state = snapshot(chats, { catalog, customAgents: [muted, agent('agt_2')] })
    const items = listed(state)
    expect(ids(items)).toEqual(['session:asks', 'session:loud', 'session:run'])
    expect(needsYouCount(items, { board: true })).toBe(column(chats).total)
    const home = agentWorkbenchData(state, 'agt_1')
    expect(home.attentionSessions).toHaveLength(needsYouCount(items, { agent: 'agt_1' }))
    expect(home.otherTopics.map(task => task.id)).toContain('failed')
    const overview = agentsOverview(state.tasks, undefined, undefined, listedAgentMap(state))
    expect(overview.attention).toHaveLength(needsYouCount(items, { overview: true }))
  })

  it('has one entry for what a notice, a project and a follow all point at', () => {
    const lead = task('lead', {
      status: 'waiting-approval',
      pendingQuestions: 1,
      agent: { customAgentId: 'agt_1' },
      projectCoordinatorOf: { projectId: 'web', agentId: 'agt_1', milestone: 1 },
      board: { group: 'attention', reason: 'question' },
    } as Partial<TaskSummary>)
    const state = snapshot([lead, asks('code')], {
      catalog,
      customAgents: [agent('agt_1')],
      approvals: [approval('a', 'code')],
      projectCoordinators: [
        {
          projectId: 'web',
          revision: 1,
          milestone: 1,
          memoryCount: 0,
          coordinator: {
            agentId: 'agt_1',
            name: 'Lead',
            sharePersonalMemory: false,
            dispatchMode: 'always',
            canDispatch: true,
            sessionId: 'lead',
            status: 'waiting-approval',
            pendingQuestions: 1,
          },
        },
      ],
      sessionFollows: [
        {
          id: 'f',
          agentId: 'agt_1',
          sessionIds: ['code'],
          notices: [
            { id: 'n1', sessionId: 'code', kind: 'attention', at: time },
            { id: 'n2', sessionId: 'code', kind: 'result', at: time },
          ],
        },
      ],
    } as unknown as Partial<AppSnapshot>)
    const items = listed(state)
    expect(ids(items)).toEqual(['follow:n2', 'session:code', 'session:lead'])
    expect(items.find(entry => entry.sessions[0] === 'lead')).toMatchObject({ projectId: 'web', projects: ['web'], agents: ['agt_1'] })
    expect(items.find(entry => entry.kind === 'follow')).toMatchObject({ agents: ['agt_1'], spaces: ['agents'] })
    // A device that may not read the conversation behind it has the same entry from the project.
    const files = { ...state, tasks: [], approvals: [], device: { ...state.device, dataScope: 'files' as const } }
    expect(ids(listed(files))).toEqual(['session:lead'])
  })

  it('folds a delivery the Agent drafted into the 待办 whose check it is', () => {
    const state = snapshot([chat('talk', 'agt_1'), task('work', { board: { card: true, group: 'deliver' } })], {
      catalog,
      customAgents: [agent('agt_1')],
      handoffs: [handoff('h', 'talk', 'work', { status: 'returned', hasDeliveryDraft: true })],
      items: [item('job', ['work'], { group: 'deliver' }, { dispatchedSessionIds: ['work'] })],
    })
    const items = listed(state)
    expect(ids(items)).toEqual(['work:job'])
    expect(needsYouCount(items, { agent: 'agt_1' })).toBe(0)
    expect(needsYouCount(items, { board: true })).toBe(0)
    // Without the check it is the Agent's alone, and opens the chat that sent it.
    const alone = listed({ ...state, items: [] })
    expect(ids(alone)).toEqual(['dispatch:work'])
    expect(alone[0]!.chat).toBe('talk')
    expect(needsYouCount(alone)).toBe(0)
    expect(placeWaits(alone, true)).toEqual({ code: false, agents: false })
    const held = listed({
      ...state,
      items: [],
      handoffs: [handoff('h', 'talk', 'work', { status: 'returned', agentDelivery: { state: 'carry', since: time } })],
    })
    expect(ids(held)).toEqual(['dispatch:work'])
    expect(needsYouCount(held)).toBe(0)
    expect(needsYouWords(held[0])).toContain('下一条消息')
  })

  it('counts team proposals that require a decision even when optional suggestions are present', () => {
    const entries = needsYouOf(
      [
        {
          eventId: 'prp:team',
          kind: 'proposal-ready',
          category: 'decision',
          targetId: 'team',
          at: time,
          active: true,
          unread: true,
        },
      ],
      snapshot([], { catalog, customAgents: [agent('agt_1')], agentProposals: { agt_1: { pending: 2, at: time } } }),
    )
    expect(entries.map(inboxGroup)).toEqual(['decision', 'result'])
    expect(needsYouCount(entries)).toBe(1)
  })
})

it('knows which finished items the list already holds, so that the Dock counts one thing once', () => {
  const done = (id: string, extra: Partial<TaskSummary> = {}) => task(id, { runOutcome: 'completed', ...extra })
  const state = snapshot([chat('talk', 'agt_1'), done('followed'), done('sent'), done('checked'), done('plain')], {
    catalog,
    customAgents: [agent('agt_1')],
    sessionFollows: [
      { id: 'f', agentId: 'agt_1', sessionIds: ['followed'], notices: [{ id: 'n', sessionId: 'followed', kind: 'result', at: time }] },
    ],
    handoffs: [handoff('h', 'talk', 'sent', { status: 'returned', hasDeliveryDraft: true })],
    items: [item('job', ['checked'], { group: 'deliver' }, { dispatchedSessionIds: ['checked'] })],
    agentRooms: [room('rm_1', { decision: { id: 'q', at: time, count: 1 } })],
  } as unknown as Partial<AppSnapshot>)
  const items = listed(state)
  expect(ids(items)).toEqual(['dispatch:sent', 'follow:n', 'room:rm_1', 'work:job'])
  const finished = buildNotificationCenter(state, { ledger: emptyNotificationLedger(), isSessionUnread: () => true }).entries.filter(
    entry => entry.category === 'ready',
  )
  expect(finished.map(entry => entry.sessionId).toSorted()).toEqual(['checked', 'followed', 'plain', 'sent', 'talk'])
  const holds = needsYouHolds(items, state)
  expect(
    finished
      .filter(entry => !holds(entry))
      .map(entry => entry.sessionId)
      .toSorted(),
  ).toEqual(['plain', 'talk'])
  const mention = { ...finished[0]!, eventId: 'rdy:room', kind: 'room-mention' as const, roomId: 'rm_1' }
  expect([holds(mention), holds({ ...mention, roomId: 'rm_2' })]).toEqual([true, false])
})

describe('a snapshot whose parts do not fit', () => {
  it('keeps the delivery to check of a 待办 it does not hold as a step of the project', () => {
    const whole = snapshot([], {
      catalog,
      items: [item('job', [], { group: 'deliver' }, { dispatchedSessionIds: ['gone'] })],
      projectCoordinators: [{ projectId: 'web', revision: 1, milestone: 1, memoryCount: 0 }],
    })
    expect(ids(listed(whole))).toEqual(['work:job'])
    let reads = 0
    // The list of 待办 and the project's own reading of it come from two moments.
    const torn = Object.defineProperty({ ...whole }, 'items', { get: () => (reads++ ? whole.items : []) })
    const items = needsYouOf([], torn)
    expect(ids(items)).toEqual(['project:web:job'])
    expect(items[0]).toMatchObject({ projectId: 'web', projects: ['web'], projectAction: { kind: 'proof', itemId: 'job' } })
  })

  it('draws the list from references to things it was not given', () => {
    const state = snapshot([asks('here', { board: waits('new-reason' as BoardReason), status: 'idle' }), chat('talk', 'agt_1')], {
      catalog,
      customAgents: [agent('agt_1')],
      approvals: [approval('a', 'nowhere')],
      items: [item('job', ['here', 'nowhere'], { group: 'attention', reason: 'new-reason' as BoardReason })],
      handoffs: [handoff('h1', 'talk', 'nowhere'), handoff('h2', 'nowhere', 'here', { status: 'returned', hasDeliveryDraft: true })],
      agentProposals: { agt_9: { pending: 2, at: time } },
      agentReach: { agt_9: { held: 1, at: time } },
      sourceReplyAttention: [{ id: 'draft', agentId: 'agt_9', sessionId: 'nowhere', turnRequestId: 'r', revision: 1 }],
      sessionFollows: [
        { id: 'f', agentId: 'agt_9', sessionIds: ['here'], notices: [{ id: 'n', sessionId: 'here', kind: 'result', at: time }] },
        { id: 'g', agentId: 'agt_1', sessionIds: ['nowhere'], notices: [{ id: 'm', sessionId: 'nowhere', kind: 'result', at: time }] },
      ],
      projectCoordinators: [
        {
          projectId: 'nowhere',
          revision: 1,
          milestone: 1,
          memoryCount: 0,
          governancePending: true,
          coordinator: { agentId: 'agt_9', name: 'Lead', sessionId: 'lead', status: 'waiting-approval' },
        },
      ],
    } as unknown as Partial<AppSnapshot>)
    const strays = [{ roomId: 'rm_9' }, { sessionId: 'lost' }, { itemId: 'itm_9' }, { automationId: 'auto_9' }].map((at, index) => ({
      eventId: 'stray:' + index,
      category: 'decision' as const,
      kind: 'approval' as const,
      at: time,
      active: true,
      unread: true,
      ...at,
    }))
    const items = needsYouOf([...queueEntries(notesOf(state)), ...strays], state)
    expect(ids(items)).toEqual(
      [
        'work:job',
        'session:nowhere',
        'session:lead',
        'project:nowhere:governance',
        'room:rm_9',
        'session:lost',
        'notice:stray:2',
        'notice:stray:3',
      ].toSorted(),
    )
    expect(items.find(entry => entry.itemId === 'job')!.notification.kind).toBe('question')
  })
})

describe('several computers', () => {
  const computer = (extra: Partial<ComputerSummary> = {}): ComputerSummary => ({
    hostId: 'box',
    name: 'Box',
    local: false,
    state: 'online',
    ...extra,
  })
  const here = () => ({ ...snapshot([asks('mine')], { catalog }), host: { hostId: 'here' } }) as AppSnapshot
  const windowList = (state: AppSnapshot, computers: ComputerSummary[], live = new Map<string, AppSnapshot | null>()) =>
    needsYouOf(
      queueEntries(
        mergeRemoteNotifications(notesOf(state), {
          localHostId: 'here',
          computers,
          liveSnapshots: live,
          ledger: emptyNotificationLedger(),
          localRooms: new Map((state.agentRooms ?? []).map(entry => [entry.id, entry.title])),
        }),
      ),
      state,
      computers,
      live,
    )
  /** The board of the window, over both computers. */
  const windowColumn = (state: AppSnapshot, other: ComputerSummary, live?: AppSnapshot) =>
    column([...state.tasks, ...remoteCards(other, live, '').map(card => card.task)], state.items)

  const box = computer({
    waiting: [
      { hostId: 'box', taskId: 'ask', title: 'Ask', kind: 'approval', since: time },
      { hostId: 'box', taskId: 'talk', title: 'Talk', kind: 'question', since: time },
    ],
    sessions: [
      { taskId: 'ask', title: 'Ask', status: 'waiting', boardGroup: 'attention', updatedAt: time, project: { id: 'web', name: 'Web' } },
      { taskId: 'broken', title: 'Broken', status: 'failed', boardGroup: 'attention', updatedAt: time },
      { taskId: 'seen', title: 'Seen', status: 'failed', boardGroup: 'done', updatedAt: time },
    ],
    rooms: [{ id: 'rm_9', title: 'Room', status: 'waiting', updatedAt: time }],
  })

  it('orders decisions and checks by time across computers, leaving undated results visible', () => {
    const own = here()
    const older = '2026-12-01T12:00:00Z'
    const remote = snapshot([asks('old', { updatedAt: older }), failed('broken', { updatedAt: older })], {
      catalog,
      host: { hostId: 'box', devMode: false, presence: { status: 'unavailable' }, tls: null },
      customAgents: [agent('agt_1')],
      agentProposals: { agt_1: { pending: 3, at: time } },
    })
    const all = needsYouOf([], own, [box], new Map([['box', remote]]))
    expect(all.map(row => [row.hostId, inboxGroup(row)])).toEqual([
      ['box', 'decision'],
      ['here', 'decision'],
      ['box', 'check'],
      ['box', 'result'],
    ])
    expect(needsYouCount(all)).toBe(3)
    expect(needsYouCount(all, { host: 'box' })).toBe(2)
    expect(needsYouCount(all, { agent: 'agt_1' })).toBe(0)
  })

  it('reads a computer it has not opened from its directory, as the board does, and forgets one that went away', () => {
    const items = windowList(here(), [box])
    expect(ids(items)).toEqual(['room:rm_9', 'session:ask', 'session:broken', 'session:mine', 'session:talk'])
    expect(needsYouCount(items, { host: 'here' })).toBe(1)
    expect(needsYouCount(items, { host: 'box', project: 'web' })).toBe(1)
    expect(needsYouCount(items, { board: true })).toBe(windowColumn(here(), box).total)
    expect(needsYouCount(items, { board: true })).toBe(3)
    expect(ids(windowList(here(), [{ ...box, state: 'offline' }]))).toEqual(['session:mine'])
  })

  it('counts another computer’s 待办 as one card, there and on this window’s board', () => {
    const live = snapshot([asks('ask'), failed('broken'), asks('talk')], {
      catalog,
      items: [item('job', ['ask', 'broken'], { group: 'attention', reason: 'approval' })],
    })
    live.host = { hostId: 'box' } as AppSnapshot['host']
    const both = windowList(here(), [box], new Map([['box', live]]))
    expect(ids(both)).toEqual(['session:mine', 'session:talk', 'work:job'])
    expect(needsYouCount(both, { board: true })).toBe(windowColumn(here(), box, live).total)
    // The same computer says the same of itself on its own page.
    expect(ids(needsYouIn(both, { host: 'box' }))).toEqual(ids(listed(live)))
    // A row kept from its directory leads to the 待办 it turned out to belong to.
    const stub = windowList(here(), [box]).find(entry => entry.sessions[0] === 'broken')!
    expect(findNeedsYou(both, stub.key)?.itemId).toBe('job')
    expect(findNeedsYou(both, undefined)).toBeUndefined()
    expect(findNeedsYou(both, 'gone')).toBeUndefined()
  })

  it('brings a room’s member on another computer back to the room here', () => {
    const roomId = 'rm_' + 'r'.repeat(22)
    const state = { ...here(), agentRooms: [room(roomId)] }
    const away = computer({
      waiting: [
        {
          hostId: 'box',
          taskId: 'member',
          title: '',
          kind: 'approval',
          since: time,
          room: true,
          roomId: `remote:dev_${'d'.repeat(22)}:${roomId}`,
        },
      ],
    })
    const items = windowList(state, [away])
    expect(ids(items)).toEqual([`room:${roomId}`, 'session:mine'].toSorted())
    expect(items.every(entry => entry.hostId === 'here')).toBe(true)
  })
})

it('reads the list once for all the folds, projects and Agents that ask for their part of it', () => {
  const read = { sessions: 0, projects: 0, agents: 0 }
  const plain = listed(busy())
  const counted = plain.map(entry =>
    Object.defineProperties(
      { ...entry },
      Object.fromEntries(
        (['sessions', 'projects', 'agents'] as const).map(key => [key, { get: () => ((read[key] += 1), entry[key]), enumerable: true }]),
      ),
    ),
  )
  const sessions = ['code', 'one', 'two', 'sent', 'calm', 'talk', 'backing', 'gone']
  for (const id of sessions) {
    // The same answer as a walk over the whole list gives.
    const things = plain.filter(entry => (entry.kind === 'session' || entry.kind === 'work') && entry.sessions.includes(id))
    expect(needsYouAmong(counted, [id]), id).toEqual({ rows: [things.length > 0], count: things.length })
  }
  expect(needsYouAmong(counted, sessions)).toEqual({ rows: [true, true, true, true, false, true, false, false], count: 4 })
  for (const project of ['web', 'app', 'gone'])
    expect(needsYouIn(counted, { project }).map(entry => entry.key)).toEqual(
      plain.filter(entry => entry.projects.includes(project)).map(entry => entry.key),
    )
  for (const agentId of ['agt_1', 'agt_2', 'gone'])
    expect(needsYouIn(counted, { agent: agentId, kind: 'reply' }).map(entry => entry.key)).toEqual(
      plain.filter(entry => entry.kind === 'reply' && entry.agents.includes(agentId)).map(entry => entry.key),
    )
  expect(read.sessions).toBe(plain.length)
  expect(read.projects).toBe(plain.length)
  // One pass for the index, and one look at each of the Agent's own.
  expect(read.agents).toBeLessThan(2 * plain.length)
})

it('says of a folded list which rows wait and how many things they are', () => {
  const state = snapshot([asks('one'), failed('two'), task('calm')], {
    catalog,
    items: [item('pair', ['one', 'two'], { group: 'attention', reason: 'approval' })],
  })
  expect(needsYouAmong(listed(state), ['calm', 'one', 'two'])).toEqual({ rows: [false, true, true], count: 1 })
  expect(needsYouAmong(listed(state), ['calm'])).toEqual({ rows: [false], count: 0 })
})

describe('the part of the list with rows under a project', () => {
  const state = snapshot([asks('own'), failed('two'), asks('one'), task('calm'), asks('hidden')], {
    catalog,
    items: [
      item('late', ['two'], { group: 'attention', reason: 'failed' }),
      item('pair', ['one', 'own'], { group: 'attention', reason: 'approval' }),
    ],
    agentRooms: [room('talk', { workspaceId: 'web', decision: { id: 'd', at: time, count: 1 } })],
    projectCoordinators: [{ projectId: 'web', revision: 1, milestone: 1, memoryCount: 0, governancePending: true }],
  })
  const all = needsYouIn(listed(state), { project: 'web' })
  const names = (rows: Parameters<typeof needsYouUnder>[1]) =>
    needsYouUnder(all, rows).map(entry => JSON.parse(entry.key).slice(1).join(':') as string)

  it('follows the rows: tasks first, then conversations, whatever order the list has', () => {
    expect(names({ tasks: ['late'], sessions: ['calm', 'hidden', 'own'] })).toEqual(['work:late', 'session:hidden', 'work:pair'])
    expect(names({ tasks: ['pair', 'late'], sessions: ['hidden'] })).toEqual(['work:pair', 'work:late', 'session:hidden'])
  })

  it('has each thing once, however many of its rows are listed', () => {
    expect(names({ sessions: ['one', 'own'] })).toEqual(['work:pair'])
    expect(names({ tasks: ['pair'], sessions: ['own', 'one'] })).toEqual(['work:pair'])
  })

  it('leaves out what has no row: a room’s question, a step of the project, a conversation not listed', () => {
    expect(all.map(entry => entry.kind)).toEqual(expect.arrayContaining(['room', 'project']))
    expect(names({ tasks: ['late', 'pair', 'gone'], sessions: ['calm'] })).toEqual(['work:late', 'work:pair'])
    expect(names({ sessions: [] })).toEqual([])
  })
})
