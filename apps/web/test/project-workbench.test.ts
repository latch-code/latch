import { reconcilePinOrder, reorderVisiblePins, sessionPinKeys } from '../src/pinOrder.ts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ProjectBrief } from '../src/shell/ProjectBrief.tsx'
import { noteAt, noteSummary, updateNote, validReason } from '../src/shell/patchNotes.ts'
import { snapshot } from './collaboration-snapshot.ts'
import { sharedLabel, SHARE_TEXT } from '../src/agents/collaboration/shareText.ts'
import {
  projectTreeOf,
  type AppSnapshot,
  type ComputerSummary,
  type ProjectCoordinatorDetail,
  type ProjectCoordinatorProgress,
  type ProjectCoordinatorSummary,
  type TaskSummary,
  type WorkItemSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import { projectHandoffRows, projectHandoffText } from '../src/shell/projectHandoff.ts'
import { followSelectionCurrent, sourceGroup, sessionWatches } from '../src/agents/collaboration/evidence.ts'
import { draftDestination } from '../src/agents/collaboration/roomDraft.ts'
import { snapshotAuthority } from '../src/core/useHarness.ts'
import { confirmedCancel, visibleRun } from '../src/core/cancelRequest.ts'
import { reviewChecklist } from '../src/shell/ReviewChecklist.tsx'
import { reviewResult } from '../src/shell/ReviewResult.tsx'
import { projectAnswerState, resolveProjectRead } from '../src/shell/useProjectController.ts'
import { listedSessions, projectForCoordinator } from '../src/sessions.ts'
import { sessionTargets } from '../src/handoffs/model.ts'
import { projectSessionCount } from '../src/projects.tsx'
import { canStartTeam } from '../src/teams/model.ts'
import { joinableSessions } from '../src/board/items.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import {
  buildNotificationCenter,
  emptyNotificationLedger,
  mergeRemoteNotifications,
  projectReadKey,
  queueEntries,
  readyInProject,
} from '../src/core/notificationCenter.ts'
import { otherComputerLists } from '../src/core/computers.ts'
import { cardsInProject, projectItemOf, projectReferences, projectUpdates } from '../src/shell/projectCards.ts'
import { projectActors, projectAssignments, projectMatches, projectStages } from '../src/shell/projectTaskFilter.ts'
import { shareProjectBranches } from '../src/components/projectTree.ts'
import { resolvePins } from '../src/components/ProjectPins.tsx'
import { projectPinsOf } from '../src/preferences.ts'

const time = '2026-12-24T12:00:00Z'
it('keeps return notes on the correct session, root and diff side without quoting private source lines', () => {
  const file = { root: 'app', path: 'internal/reconnect.ts' }
  const before = noteAt('one', file, { kind: 'remove', text: 'private original', oldLine: 43 })!
  const after = noteAt('one', file, { kind: 'add', text: 'private replacement', newLine: 43 })!
  expect(noteAt('one', file, { kind: 'add', text: 'missing offset' })).toBeUndefined()
  let notes = updateNote([], { ...before, text: 'Old behavior' })
  notes = updateNote(notes, { ...after, text: 'New behavior' })
  notes = updateNote(notes, { ...after, root: 'shared', text: 'Other root' })
  notes = updateNote(notes, { ...after, sessionId: 'two', text: 'Other session' })
  notes = updateNote(notes, { ...after, text: 'Keep the request id' })
  expect(notes).toHaveLength(4)
  notes = updateNote(notes, { ...after, root: 'shared' })
  expect(noteSummary(notes, ['one', 'two'])).toBe(
    '[#1 reconnect.ts:-L43] Old behavior\n[#1 reconnect.ts:L43] Keep the request id\n[#2 reconnect.ts:L43] Other session',
  )
  expect(validReason(noteSummary(notes, ['one', 'two']))).toBe(true)
  expect(validReason('  ')).toBe(false)
  expect(validReason('x'.repeat(601))).toBe(false)
  expect(validReason('row\u0000')).toBe(false)
})
const task = (id: string, workspaceId: string, extra: Partial<TaskSummary> = {}) =>
  ({
    id,
    workspaceId,
    title: 'code ' + id,
    mode: 'agent',
    status: 'idle',
    updatedAt: time,
    harnessId: 'standard',
    board: { card: true, group: 'done' },
    ...extra,
  }) as TaskSummary
const item = (id: string, projectId: string, sessionIds: string[], group: WorkItemSummary['board']['group']) =>
  ({
    id,
    title: 'item ' + id,
    projectId,
    sessionIds,
    board: { group },
    revision: 1,
    createdAt: time,
    updatedAt: time,
  }) as WorkItemSummary
it('keeps previous-turn files out of acceptance and treats queued text and unconfirmed fixes as pending', () => {
  const target = task('one', 'web')
  const file = { root: 'app', path: 'index.ts', change: 'modified' as const }
  const messages = [
    { id: 'before', role: 'user' as const, text: 'prior', outputs: [{ ...file, path: 'old.ts' }], outputsTruncated: true as const },
    { id: 'current', role: 'user' as const, text: 'now', outputs: [file] },
    { id: 'more', role: 'user' as const, text: 'follow up', steered: true as const },
    { id: 'answer', role: 'assistant' as const, text: 'ready', outputs: [file, { ...file, root: 'tests' }] },
  ]
  const notes = { sessionId: target.id, revision: 4, pending: 0, claimed: 0, sent: 0, reviewed: 1 }
  expect(reviewResult(target, { messages }, 'ready', notes)).toMatchObject({ blocked: false, changes: 2, partial: false })
  expect(reviewResult(target, { messages }, 'ready', { ...notes, claimed: 1 })).toMatchObject({ blocked: true, outstanding: 1 })
  expect(
    reviewResult(target, { messages, queue: [{ id: 'wait', state: 'parked', text: 'recheck', queuedAt: time }] }, 'ready'),
  ).toMatchObject({ blocked: true, queued: true })
})

const projectIndex = (rows: TaskSummary[], member: string, title: string) =>
  projectTreeOf(
    snapshot(rows, {
      items: [{ ...item('work', 'web', [member], 'running'), title, dispatchedSessionIds: [member] }],
    }),
  )

const tag = (letter: string) => '"pj-' + 'a'.repeat(32) + '-' + letter.repeat(32) + '"'
const options = { ledger: emptyNotificationLedger(), isSessionUnread: () => false }

it('revalidates the reviewed draft after its receipt or editor guard using the current device, project and exact session turn', () => {
  const row = task('session', 'web', { runId: 'one' })
  const room = { id: 'room', workspaceId: 'web', memberIds: ['one', 'two'], remoteHosts: ['office'] }
  const state = snapshot([row], {
    agentRooms: [
      {
        ...room,
        title: 'Review',
        autoRelay: false,
        relayLimit: 2,
        consecutiveBotTurns: 0,
        messageCount: 0,
        revision: 1,
        createdAt: time,
        updatedAt: time,
      },
    ],
    catalog: {
      harnesses: [],
      providers: [],
      defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'web' },
      workspaces: [{ id: 'web', name: 'Project', path: '/project' }],
    },
  })
  const target = draftDestination(snapshotAuthority(state), room, 'web', { sessionId: row.id, updatedAt: row.updatedAt, runId: 'one' })
  expect(target.matches(state, 'session')).toBe(true)
  expect(target.matches({ ...state, agentRooms: [{ ...state.agentRooms![0], memberIds: ['two', 'one'] }] }, 'session')).toBe(true)
  for (const change of [{ memberIds: ['one', 'three'] }, { memberIds: ['two'] }, { remoteHosts: [] }, { remoteHosts: ['home'] }]) {
    expect(target.matches({ ...state, agentRooms: [{ ...state.agentRooms![0], ...change }] }, 'session')).toBe(false)
  }
  expect(target.matches(state, 'other')).toBe(false)
  expect(target.matches({ ...state, instanceId: 'other' }, 'session')).toBe(false)
  expect(target.matches({ ...state, device: { ...state.device, dataScope: 'files' } }, 'session')).toBe(false)
  expect(target.matches({ ...state, agentRooms: [] }, 'session')).toBe(false)
  expect(target.matches({ ...state, agentRooms: [{ ...state.agentRooms![0], workspaceId: 'app' }] }, 'session')).toBe(false)
  for (const patch of [
    { workspaceId: 'app' },
    { archived: true },
    { runId: 'two' },
    { updatedAt: 'later' },
    { permissionDrift: true },
    { personal: { assistantId: 'me' } },
  ] as const) {
    expect(target.matches({ ...state, tasks: [{ ...row, ...patch }] }, 'session')).toBe(false)
  }
})

it('freezes a chosen subset of Code sessions and refuses changed, private, repeated or removed sources', () => {
  const a = task('a', 'web', { runId: 'first' })
  const b = task('b', 'web', { runId: 'second' })
  const c = task('c', 'web', { runId: 'third' })
  const groupItem = item('group', 'web', ['a', 'b', 'c'], 'done')
  const state = snapshot([a, b, c], { items: [groupItem] })
  const group = sourceGroup(state, a)
  expect(group?.members).toEqual([a, b, c])
  const allowed = (selected: TaskSummary[], next: Partial<AppSnapshot> = {}) =>
    followSelectionCurrent({ ...state, ...next }, 'web', selected, group)
  expect(allowed([a, c], { tasks: [a, c, { ...b, runId: 'moved' }] })).toBe(true)
  expect(allowed([a, c], { tasks: [a, b, { ...c, runId: 'moved' }] })).toBe(false)
  expect(allowed([a], { tasks: [{ ...a, agentPrivate: true }] })).toBe(false)
  expect(allowed([a], { tasks: [{ ...a, workspaceId: 'elsewhere' }] })).toBe(false)
  expect(allowed([a, c], { items: [{ ...groupItem, revision: 2 }] })).toBe(false)
  expect(allowed([a, c], { items: [{ ...groupItem, sessionIds: ['a', 'b'] }] })).toBe(false)
  expect(allowed([a, a])).toBe(false)
  expect(allowed([])).toBe(false)
  expect(followSelectionCurrent(state, 'web', [a, b])).toBe(false)
})

it('keeps one follow entry per visible session without borrowing a notice from a sibling or a different Agent', () => {
  const sessions = new Map(['one', 'two', 'three'].map(id => [id, task(id, id === 'three' ? 'other' : 'web')]))
  const active = {
    id: 'a',
    agentId: 'lead',
    projectId: 'web',
    sessionIds: ['one', 'two', 'three'],
    events: 'attention' as const,
    duration: 'task' as const,
    createdAt: time,
    notices: [],
  }
  const once = {
    ...active,
    id: 'b',
    finished: true as const,
    duration: 'once' as const,
    notices: [{ id: 'one-note', sessionId: 'one', runId: 'run', at: time, kind: 'result' as const }],
  }
  const result = sessionWatches([active, once, { ...once, id: 'c', agentId: 'other' }], 'lead', sessions)
  expect([...result]).toEqual([
    ['one', { active, notices: 1 }],
    ['two', { active, notices: 0 }],
  ])
  expect([...sessionWatches([once], 'lead', sessions)]).toEqual([['one', { notices: 1 }]])
})

it('makes a review checklist only from visible current Code rows without copying responses, paths or internal identifiers', () => {
  const source = task('session-id', 'web', { title: 'Read history', runId: 'run-id' })
  const data = snapshot([source], {
    catalog: {
      harnesses: [],
      providers: [],
      defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'web' },
      workspaces: [{ id: 'web', name: 'Editor', path: '/local/folder' }],
    },
  })
  const check = item('work', 'web', [source.id], 'done')
  const review = reviewResult(source, { messages: [] }, 'private response text')
  const text = reviewChecklist(data, check, [review])
  expect(text).toContain('Read history')
  expect(text).toContain('Editor')
  expect(text).toContain(new Date(time).toISOString())
  for (const value of ['session-id', 'run-id', 'private response text', '/local/folder']) expect(text).not.toContain(value)
  expect(reviewChecklist(data, { ...check, private: true }, [review])).toBeUndefined()
  expect(reviewChecklist(data, check, [{ ...review, blocked: true }])).toBeUndefined()
  expect(reviewChecklist({ ...data, tasks: [{ ...source, runId: 'later' }] }, check, [review])).toBeUndefined()
  expect(reviewChecklist({ ...data, device: { ...data.device, dataScope: 'files' } }, check, [review])).toBeUndefined()
})

const handoffRows = (s: AppSnapshot) => projectHandoffRows(s, 'web', cardsInProject(s, 'web', Date.parse(time)))

it('keeps private and mixed work out of a handoff, scopes it to the active viewer and binds the displayed facts', () => {
  const tasks = [task('mine', 'web', { title: 'visible', runId: 'first' }), task('a', 'web'), task('b', 'elsewhere')]
  const state = snapshot(tasks, {
    items: [{ ...item('private', 'web', [], 'todo'), private: true }, item('mixed', 'web', ['a', 'b'], 'done')],
  })
  const data = handoffRows(state)
  expect(data.map(r => r.id)).toEqual(['mine'])
  const shown = projectHandoffText('Project', data, 'check updates')
  expect(shown).toContain('visible')
  expect(shown).toContain('check updates')
  for (const value of ['mixed', 'private', 'first', 'mine', 'elsewhere']) expect(shown).not.toContain(value)
  expect(handoffRows({ ...state, device: { ...state.device, dataScope: 'files' } })).toEqual([])
  expect(handoffRows({ ...state, tasks: [{ ...tasks[0], runId: 'second' }, ...tasks.slice(1)] })[0].version).not.toBe(data[0].version)
})

it('keeps local names, hidden paths and internal references out of automatically generated handoff labels', () => {
  const workspace = { id: 'web', name: 'Web', path: '/srv/team/project', folders: [{ id: 'front', path: '/srv/application' }] }
  for (const title of [
    'Review /srv/team/project/plan',
    'Inspect /srv/application/test',
    'Check file:///draft',
    String.raw`Review C:\staff\dev`,
    'Review /Users/sample/README',
    'Fix /home/example/app',
    'Review ses_' + 'x'.repeat(20),
    'Unexpected ?token=example',
  ]) {
    expect(sharedLabel(title, workspace)).toBe(SHARE_TEXT.hidden)
    const text = projectHandoffText(title, [{ id: 'a', version: 'first', label: title, summary: 'visible' }], '', workspace)
    expect(text).not.toContain(title)
    expect(text).toContain('visible')
  }
  expect(sharedLabel('Check /api/tasks · https://example.org/docs')).toBe('Check /api/tasks · https://example.org/docs')
})

it('links only whole visible identifiers, preserving the original words and isolating external returns', () => {
  const labels = new Map([
    ['ses_here', 'Here'],
    ['itm_review', 'Todo'],
    ['ses_done', 'Done'],
  ])
  const text = 'Check #ses_here, #ses_here, #ses_here_more and #itm_review. #ses_hidden'
  const assistant = { id: 'a', role: 'assistant' as const, text }
  expect(projectReferences(assistant, labels)).toEqual({
    text: 'Check #1, #1, #ses_here_more and #2. #ses_hidden',
    refs: ['ses_here', 'itm_review'],
  })
  expect(projectReferences({ ...assistant, role: 'user' }, labels).text).toBe(text)
  const external = { ...assistant, role: 'user' as const, outside: true as const }
  expect(projectReferences(external, labels)).toEqual({ text, refs: [] })
  expect(projectReferences({ ...external, returnedSessionId: 'ses_done' }, labels)).toEqual({ text, refs: ['ses_done'] })
  expect(projectReferences({ ...external, returnedSessionId: 'ses_hidden' }, labels)).toEqual({ text, refs: [] })
})

describe('task ownership and project attention', () => {
  it('only confirms the stop named by this session, request and run', () => {
    const body = { requestId: 'stop', runId: 'one' }
    const receipt = { ...body, sessionId: 'lead', outcome: 'stopped' }
    const read = (data: unknown) => confirmedCancel({ accepted: true, receipt: data }, 'lead', body)
    expect(read(receipt)).toBe('stopped')
    for (const patch of [{ sessionId: 'other' }, { runId: 'next' }, { requestId: 'other' }, { outcome: 'unknown' }]) {
      expect(() => read({ ...receipt, ...patch })).toThrow('Unconfirmed stop receipt')
    }
    expect(() => read(null)).toThrow()
    expect(() => confirmedCancel({ accepted: false }, 'lead', body)).toThrow()
    expect(confirmedCancel({ accepted: true }, 'lead', body)).toBeUndefined()
  })
  it('identifies a visible coordinator run without granting the device its private task', () => {
    const coordinator = {
      agentId: 'lead',
      name: 'Coordinator',
      sessionId: 'chat',
      runId: 'first',
      status: 'running',
      dispatchMode: 'always',
      canDispatch: true,
      sharePersonalMemory: false,
    } as const
    const state = snapshot([task('direct', 'web', { runId: 'other' })], {
      projectCoordinators: [{ projectId: 'web', memoryCount: 0, revision: 1, milestone: 1, coordinator }],
    })
    expect(visibleRun(state, 'chat')?.runId).toBe('first')
    expect(visibleRun(state, 'direct')?.runId).toBe('other')
    expect(visibleRun(state, 'missing')).toBeUndefined()
    expect(visibleRun({ ...state, projectCoordinators: [] }, 'chat')).toBeUndefined()
  })
  it('keeps both current and retired coordinator slots out of ordinary destinations and project counts', () => {
    const project: WorkspaceInfo = { id: 'web', path: '/work/web', name: 'Desk' }
    const source = task('source', 'web')
    const target = task('target', 'web')
    const slots = [1, 2].map(milestone =>
      task('lead-' + milestone, 'web', {
        agentPrivate: true,
        projectCoordinatorOf: { projectId: 'web', agentId: 'general', milestone },
      }),
    )
    const tasks = [target, ...slots]
    expect(projectSessionCount(project, tasks)).toBe(1)
    expect(sessionTargets(tasks, source)).toEqual([target])
    expect(joinableSessions(snapshot(tasks))).toEqual([target])
    expect(slots.some(slot => canStartTeam(slot, []))).toBe(false)
    expect(canStartTeam(target, [])).toBe(true)
  })
  it('reuses the project list for a text-only tick and refreshes changed badges, ownership and task names', () => {
    const tasks = [task('a', 'web'), task('b', 'web'), task('c', 'web', { status: 'running', board: { group: 'running', card: true } })]
    const before = projectIndex(tasks, 'a', 'original')
    expect(
      shareProjectBranches(
        before,
        projectIndex(
          tasks.map(t => ({ ...t, updatedAt: '2026-12-24T13:00:00Z' })),
          'a',
          'original',
        ),
      ),
    ).toBe(before)
    const changes = [
      projectIndex(tasks, 'a', 'changed'),
      projectIndex(tasks, 'b', 'original'),
      projectIndex(tasks.slice(0, 2), 'a', 'original'),
      projectIndex(
        [...tasks.slice(0, 2), task('c', 'web', { board: { group: 'attention', reason: 'failed', card: true } })],
        'a',
        'original',
      ),
    ]
    for (const next of changes) expect(shareProjectBranches(before, next)).toBe(next)
    const regrouped = { ...before, grouped: new Set(['b']) }
    expect(shareProjectBranches(before, regrouped)).toBe(regrouped)
  })
  it('uses the board grouping, collapses background work and never treats a suggested location as ownership', () => {
    const tasks = [
      task('one', 'web', { status: 'running', board: { group: 'running', card: true } }),
      task('two', 'web', { pinned: true, board: { group: 'attention', reason: 'failed', card: true } }),
      task('three', 'app'),
      task('four', 'app', { status: 'running', board: { group: 'running', card: true } }),
    ]
    const state = snapshot(tasks, {
      items: [
        { ...item('mixed', 'suggestion', ['one', 'two', 'three'], 'attention'), dispatchedSessionIds: ['one', 'two'] },
        item('later', 'app', [], 'todo'),
      ],
    })
    const tree = projectTreeOf(state)
    expect(tree.grouped).toEqual(new Set(['one']))
    expect(tree.children.get('web')?.work.map(entry => entry.id)).toEqual(['mixed'])
    expect(tree.children.get('app')?.work).toEqual([])
    expect(tree.children.has('suggestion')).toBe(false)
    expect(tree.children.get('web')).toMatchObject({ attention: 1, running: 0 })
    expect(tree.children.get('app')).toMatchObject({ attention: 1, running: 1 })
    const project = (id: string) => cardsInProject(state, id, Date.parse(time))
    expect(project('web').groups.attention.map(card => card.id)).toEqual(['mixed'])
    expect(project('web').byId.get('one')?.id).toBe('mixed')
    expect(project('web').byId.has('three')).toBe(false)
    expect(project('app').groups.todo.map(card => card.id)).toEqual(['later'])
    expect(project('app').groups.running.map(card => card.id)).toEqual(['four'])
    expect(project('suggestion').byId.size).toBe(0)
  })
  it('keeps running cards in priority and creation order across activity, even for grouped and legacy sessions', () => {
    const later = '2026-12-24T12:01:00Z'
    const latest = '2026-12-24T12:02:00Z'
    const run = (id: string, extra: Partial<TaskSummary> = {}) =>
      task(id, 'web', { status: 'running', board: { group: 'running', card: true }, ...extra })
    const work = item('work', 'web', ['member'], 'running')
    const rows = [
      run('second', { createdAt: later }),
      run('first', { createdAt: time }),
      run('member', { updatedAt: later }),
      run('urgent', { createdAt: latest, priority: 'high' }),
      run('legacy-b'),
      run('legacy-a'),
    ]
    const list = (tasks: TaskSummary[]) => cardsInProject(snapshot(tasks, { items: [work] }), 'web', Date.parse(latest)).groups.running
    const ids = (tasks: TaskSummary[]) => list(tasks).map(card => card.id)
    const before = ids(rows)
    expect(before[0]).toBe('urgent')
    expect(before.filter(id => !id.startsWith('legacy'))).toEqual(['urgent', 'first', 'work', 'second'])
    const changed = rows.toReversed().map(row => ({ ...row, updatedAt: row.id === 'second' || row.id === 'legacy-b' ? latest : time }))
    expect(ids(changed)).toEqual(before)
    expect(list(changed).find(card => card.id === 'second')).toMatchObject({ task: { updatedAt: latest } })
    expect(ids(changed.filter(row => row.id !== 'second'))).toEqual(before.filter(id => id !== 'second'))
  })
  it('searches visible members and the actual dispatcher, without indexing other projects or reassigning old work', () => {
    const state = snapshot(
      [task('worker', 'web'), task('other', 'app', { title: 'outside' }), task('second', 'web', { title: 'QA notes' })],
      {
        projectCoordinators: [
          {
            projectId: 'web',
            revision: 1,
            milestone: 1,
            memoryCount: 0,
            coordinator: {
              agentId: 'lead',
              name: 'Morgan',
              sessionId: 'live',
              canDispatch: true,
              dispatchMode: 'always',
              sharePersonalMemory: false,
            },
          },
        ],
        handoffs: [
          {
            id: 'first',
            targetSessionId: 'worker',
            sourceSessionId: 'live',
            agentDispatched: true,
            status: 'started',
            returnScope: 'none',
            updatedAt: time,
          },
          {
            id: 'other',
            targetSessionId: 'second',
            sourceSessionId: 'retired',
            agentDispatched: true,
            status: 'returned',
            returnScope: 'none',
            updatedAt: time,
          },
        ],
        items: [item('mixed', 'web', ['worker', 'other', 'second'], 'running')],
      },
    )
    const cards = cardsInProject(state, 'web', Date.parse(time))
    const actors = projectActors(state, 'web', cards)
    const card = cards.groups.running[0]
    const split = projectAssignments(cards.groups, actors)
    expect(split.size).toBe(1)
    const lead = [...split.values()][0]
    expect(lead.person?.name).toBe('Morgan')
    expect(lead.counts).toEqual({ running: 1 })
    expect([...lead.cards]).toEqual(['mixed'])
    expect(actors.get('worker')?.dispatcher).toBe('Morgan')
    expect(actors.get('second')?.dispatcher).toBeUndefined()
    expect(actors.has('other')).toBe(false)
    expect(projectMatches(card, actors, '  morgAN   QA ')).toBe(true)
    expect(projectMatches(card, actors, 'outside')).toBe(false)
    expect(projectMatches(card, actors, 'retired')).toBe(false)
    expect(projectMatches(card, actors, 'other')).toBe(false)
    const next = { ...state, handoffs: [...state.handoffs!, { ...state.handoffs![1], id: 'new', targetSessionId: 'worker' }] }
    expect(projectActors(next, 'web', cards).get('worker')?.dispatcher).toBeUndefined()
    expect(projectActors({ ...state, projectCoordinators: [] }, 'web', cards).get('worker')?.dispatcher).toBeUndefined()
  })
  it('leads a session to its item only while the page of its own saved project lists that item', () => {
    const now = Date.parse(time)
    const old = '2026-12-01T12:00:00Z'
    const catalog = {
      harnesses: [],
      providers: [],
      defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'web' },
      features: { workItems: true },
      workspaces: [
        { id: 'default', name: 'Default', path: '/tmp' },
        { id: 'web', name: 'Web', path: '/web' },
      ],
    } as unknown as NonNullable<AppSnapshot['catalog']>
    const rows = [
      task('current', 'web'),
      task('past', 'web', { updatedAt: old }),
      task('loose', 'web'),
      task('gone', 'removed'),
      task('plain', 'default'),
    ]
    const state = snapshot(rows, {
      catalog,
      items: [
        item('open', 'web', ['current'], 'done'),
        { ...item('finished', 'web', ['past'], 'done'), updatedAt: old },
        item('lost', 'removed', ['gone'], 'running'),
        item('folder', 'default', ['plain'], 'running'),
      ],
    })
    const find = (id: string, from = state) =>
      projectItemOf(
        from,
        rows.find(row => row.id === id),
        now,
      )
    expect(find('current')).toEqual({ projectId: 'web', itemId: 'open' })
    // The same card leaves the page after a week. Work that is not finished stays, however old it is.
    expect(find('past')).toBeUndefined()
    expect(find('past', { ...state, items: [{ ...item('finished', 'web', ['past'], 'deliver'), updatedAt: old }] })?.itemId).toBe(
      'finished',
    )
    for (const id of ['loose', 'gone', 'plain', 'unlisted']) expect(find(id)).toBeUndefined()
    expect(find('current', { ...state, catalog: { ...catalog, features: {} } })).toBeUndefined()
  })
  it('counts only accepted room tasks and uses the last transition for the recent completion window', () => {
    const state = snapshot([])
    const { groups } = cardsInProject(state, 'web', Date.parse(time))
    const common = { author: 'user', external: false, text: 'Review', title: 'Check', createdAt: '2020-01-01T00:00:00.000Z' }
    const stages = projectStages(
      groups,
      [
        { ...common, id: 'open', state: 'open' },
        { ...common, id: 'new', no: 1, state: 'unassigned' },
        { ...common, id: 'review', no: 2, state: 'pending_verify', owner: 'one' },
        { ...common, id: 'old', no: 3, state: 'completed' },
        { ...common, id: 'finished', no: 4, state: 'completed', updatedAt: time },
      ],
      Date.parse(time),
    )
    expect(stages.counts).toEqual({ attention: 1, running: 0, todo: 1, deliver: 0, done: 1 })
    expect(stages.accepted.done.map(p => p.id)).toEqual(['finished'])
    const assignments = projectAssignments(groups, new Map(), { snapshot: state, stages })
    expect([...assignments.values()][0]?.cards.has('new')).toBe(true)
  })
  it('deduplicates tasks per identity while keeping namesakes, roles and unstarted items apart', () => {
    const tasks = [task('a', 'web'), task('b', 'web'), task('c', 'web'), task('outside', 'app')]
    const board = cardsInProject(
      snapshot(tasks, {
        items: [
          item('multi', 'web', ['a', 'b', 'outside'], 'running'),
          item('next', 'web', ['c'], 'deliver'),
          item('new', 'web', [], 'todo'),
        ],
      }),
      'web',
      Date.parse(time),
    )
    const common = { id: 'first', name: 'Casey' }
    const members = new Map([
      ['a', { dispatch: common, execution: common }],
      ['b', { dispatch: common, execution: { id: 'second', name: common.name } }],
      ['c', { dispatch: common, execution: common }],
      ['outside', { dispatch: { id: 'hidden', name: 'read elsewhere' }, execution: common }],
    ])
    const breakdown = [...projectAssignments(board.groups, members).values()]
    const leaders = breakdown.filter(row => row.role === 'dispatch')
    expect(leaders).toHaveLength(1)
    expect(leaders[0].counts).toEqual({ running: 1, deliver: 1 })
    expect([...leaders[0].cards]).toEqual(['multi', 'next'])
    const execution = breakdown.filter(row => row.role === 'execution')
    expect(execution.map(row => [row.person?.id, row.cards.size])).toEqual([
      ['first', 2],
      ['second', 1],
    ])
    expect(breakdown.find(row => row.role === 'unstarted')?.counts).toEqual({ todo: 1 })
    expect(breakdown.some(row => row.person?.id === 'hidden')).toBe(false)
  })
  it('steps through visible sessions after grouping dispatches, before cutting the project shelf', () => {
    const projects = [{ id: 'web', path: '/work/web', name: 'Desk' }]
    const tasks = ['worker', 'pin', 'a', 'b', 'c', 'd', 'e'].map(id => task(id, 'web', { pinned: id === 'pin' }))
    const projectItems = [{ ...item('job', 'web', ['worker', 'pin'], 'running'), dispatchedSessionIds: ['worker', 'pin'] }]
    const listed = (overrides: Partial<Parameters<typeof listedSessions>[2]> = {}) =>
      listedSessions(tasks, projects, { filter: 'all', search: '', folded: new Set(), projectTree: true, projectItems, ...overrides }).map(
        row => row.id,
      )
    expect(listed()).toEqual(['pin', 'a', 'b', 'c', 'd'])
    expect(listed({ selectedId: 'worker' })).toEqual(listed())
    expect(listed({ layout: 'merged' })).toContain('worker')
    expect(listed({ layout: 'computer' })).toContain('worker')
    expect(listed({ projectTree: false })).toEqual(['pin', 'a', 'b', 'c', 'd', 'e'])
    expect(listed({ projectTree: false, search: 'worker' })).toEqual(['worker'])
  })
  it('folds a dispatched preset with its same-project member tasks while retaining pins and unrelated teams', () => {
    const teamOf = { teamId: 'preset', leadSessionId: 'lead' }
    const state = snapshot(
      [
        task('lead', 'web'),
        task('member', 'web', { teamOf }),
        task('pin', 'web', { teamOf, pinned: true }),
        task('foreign', 'app', { teamOf }),
        task('ordinary', 'web', { teamOf: { teamId: 'own', leadSessionId: 'personal' } }),
      ],
      {
        items: [
          item('checks', 'web', ['member'], 'running'),
          item('doc', 'web', ['pin'], 'running'),
          item('local', 'web', ['ordinary'], 'running'),
          item('x', 'app', ['foreign'], 'running'),
          { ...item('group', 'web', ['lead'], 'running'), dispatchedSessionIds: ['lead'] },
        ],
      },
    )
    const tree = projectTreeOf(state)
    expect([...tree.grouped].toSorted()).toEqual(['lead', 'member'])
    expect(tree.children.get('web')?.work.map(entry => entry.id)).toEqual(['checks', 'group'])
    expect(tree.children.get('app')?.work).toEqual([])
  })
  it('needs the current turn to acknowledge a notification, even if the coordinator and session are unchanged', () => {
    const lead = {
      agentId: 'lead',
      sessionId: 'chat',
      name: '负责人',
      runId: 'first',
      status: 'running',
      sharePersonalMemory: false,
      canDispatch: true,
      dispatchMode: 'always',
      updatedAt: time,
    } as const
    expect(projectReadKey(undefined)).toBeUndefined()
    expect(projectReadKey({ ...lead, updatedAt: '2026-12-24T12:00:01Z' })).toBe(projectReadKey(lead))
    expect(projectReadKey({ ...lead, runId: 'second' })).not.toBe(projectReadKey(lead))
    expect(projectReadKey({ ...lead, pendingQuestions: 1 })).not.toBe(projectReadKey(lead))
    expect(projectReadKey({ ...lead, status: 'idle' })).not.toBe(projectReadKey(lead))
    expect(projectReadKey({ ...lead, sessionId: 'new-chat' })).not.toBe(projectReadKey(lead))
  })

  it('silences the matching auto-return bubble, keeping later work, unanswered decisions and failures', () => {
    const handoff = {
      id: 'return',
      sourceSessionId: 'lead',
      targetSessionId: 'task',
      status: 'returned',
      returnScope: 'summary',
      updatedAt: time,
    } as const
    const list = [{ ...handoff, autoReturn: true as const }]
    const notice = { category: 'ready', sessionId: 'task', at: time } as const
    expect(readyInProject(notice, 'lead', list)).toBe(true)
    expect(readyInProject({ ...notice, sessionId: 'lead' }, 'lead', undefined)).toBe(true)
    expect(readyInProject(notice, 'lead', [handoff])).toBe(false)
    expect(readyInProject(notice, 'other', list)).toBe(false)
    expect(readyInProject(notice, undefined, list)).toBe(false)
    expect(readyInProject({ ...notice, at: '2026-12-24T12:01:00Z' }, 'lead', list)).toBe(false)
    for (const category of ['decision', 'problem'] as const) expect(readyInProject({ ...notice, category }, 'lead', list)).toBe(false)
  })

  it('keeps a room one thing to answer and says how many questions wait in it, beyond the preview window', () => {
    const countFor = (count: number) => {
      const state = snapshot([], {
        agentRooms: [
          {
            id: 'room',
            title: 'Review',
            memberIds: ['one'],
            autoRelay: true,
            relayLimit: 2,
            consecutiveBotTurns: 0,
            messageCount: 15,
            revision: 1,
            createdAt: time,
            updatedAt: time,
            ...(count ? { decision: { id: 'q' + count, at: time, count } } : {}),
          },
        ],
      })
      const rows = needsYouOf([], state)
      expect(rows).toHaveLength(count ? 1 : 0)
      return rows[0]?.requests ?? 0
    }
    expect([12, 11, 1, 0].map(countFor)).toEqual([12, 11, 1, 0])
  })

  it('does not duplicate a project decision when the device also sees the backing session', () => {
    const state = snapshot([task('lead', 'web', { pendingQuestions: 1, status: 'waiting-approval' })], {
      projectCoordinators: [
        {
          projectId: 'web',
          milestone: 1,
          revision: 2,
          memoryCount: 0,
          coordinator: {
            sessionId: 'lead',
            agentId: 'a',
            name: '工程',
            dispatchMode: 'always',
            sharePersonalMemory: false,
            canDispatch: true,
            pendingQuestions: 1,
            status: 'waiting-approval',
          },
        },
      ],
    })
    const local = buildNotificationCenter(state, options)
    const direct = needsYouOf(local.entries, state)
    expect(direct).toHaveLength(1)
    expect(direct[0]?.projectId).toBe('web')
    const restricted = snapshot([], { projectCoordinators: state.projectCoordinators })
    expect(projectForCoordinator(state, 'lead')).toBe('web')
    expect(projectForCoordinator(restricted, 'lead')).toBe('web')
    expect(projectForCoordinator(restricted, 'previous-lead')).toBeUndefined()
    restricted.device.dataScope = 'files'
    const fallback = needsYouOf([], restricted)
    expect(fallback.map(row => row.key)).toEqual(direct.map(row => row.key))
  })
  it('keeps every waiting conversation beyond the 50-entry bell, two approvals of one being one thing', () => {
    const tasks = Array.from({ length: 54 }, (_, i) => task('t' + i, 'web', { status: 'waiting-approval' }))
    const state = snapshot(tasks)
    state.approvals = [...tasks, tasks[0]].map(({ id }, i) => ({
      id: 'a' + i,
      sessionId: id,
      toolName: 'write_file',
      requestedAt: time,
      reason: 'write',
    }))
    const center = buildNotificationCenter(state, options)
    expect(center.entries).toHaveLength(50)
    const rows = queueEntries(center)
    const queue = needsYouOf([...rows, rows[0]!], state)
    expect(queue).toHaveLength(54)
    expect(new Set(queue.flatMap(row => row.notices.map(notice => notice.targetId))).size).toBe(55)
    expect(queue.find(row => row.sessions[0] === 't0')).toMatchObject({ requests: 2 })
  })
  it('keeps only needs-action or unread problem rows and scopes identical task IDs to their computer', () => {
    const state = snapshot([task('same', 'web', { pendingQuestions: 1, status: 'waiting-approval' })])
    const computer: ComputerSummary = {
      hostId: 'box',
      local: false,
      name: 'Cloud',
      state: 'online',
      waiting: [{ hostId: 'box', taskId: 'same', title: 'remote', kind: 'question', since: time }],
    }
    const merge = (remote: AppSnapshot | null) => {
      const liveSnapshots = new Map([['box', remote]])
      const mixed = mergeRemoteNotifications(buildNotificationCenter(state, options), {
        computers: [computer],
        localHostId: 'local',
        ledger: options.ledger,
        liveSnapshots,
      })
      return needsYouOf(queueEntries(mixed), state, [computer], liveSnapshots)
    }
    const directory = merge(null)
    const live = merge(snapshot([task('same', 'web', { pendingQuestions: 1, status: 'waiting-approval' })]))
    expect(new Set(directory.map(row => row.key))).toEqual(new Set(live.map(row => row.key)))
    expect(live.map(row => row.hostId).toSorted()).toEqual(['box', 'local'])
    computer.state = 'offline'
    expect(merge(null).map(row => row.hostId)).toEqual(['local'])
    const problem = { category: 'problem', kind: 'failed', active: true, unread: false, at: time } as const
    const queue = needsYouOf(
      [
        { ...problem, eventId: 'read' },
        { ...problem, eventId: 'unread', unread: true },
        { ...problem, eventId: 'verify', kind: 'unknown-outcome' },
      ],
      snapshot([]),
    )
    expect(queue.map(row => row.notification.eventId)).toEqual(['unread', 'verify'])
  })
})

it('keeps hidden pins in place while appending new projects and sessions after a manual move', () => {
  const saved = ['session:two', 'offline', 'project', 'session:one']
  const moved = reorderVisiblePins(saved, ['project', 'session:one', 'session:two'])
  expect(moved).toEqual(['project', 'offline', 'session:one', 'session:two'])
  expect(reconcilePinOrder(moved, saved.toReversed())).toBe(moved)
  expect(reconcilePinOrder(moved, ['session:new', 'session:two', 'project', 'offline'])).toEqual([
    'project',
    'offline',
    'session:two',
    'session:new',
  ])
  expect(reorderVisiblePins(saved, ['gone', 'project'])).toEqual(saved)
  expect(reorderVisiblePins(saved, ['project', 'project'])).toEqual(saved)
})

it('retains missing pin positions on a partial listing and removes explicit unpins even while offline', () => {
  const saved = ['session:missing', 'project', 'session:unpin', 'session:here']
  const tasks = [{ id: 'here', pinned: true }, { id: 'unpin' }, { id: 'new', pinned: true }]
  const order = (complete: boolean) => reconcilePinOrder(saved, ['project', ...sessionPinKeys(saved, tasks, complete)])
  expect(order(false)).toEqual(['session:missing', 'project', 'session:here', 'session:new'])
  expect(order(true)).toEqual(['project', 'session:here', 'session:new'])
})

it('resolves only allowed pin targets from the current directory and never persists names', () => {
  const pin = { home: 'local', device: 'this', hostId: 'box', kind: 'project', id: 'web' }
  const local = { ...pin, hostId: 'local' }
  const session = { ...pin, kind: 'session', id: 'chat' }
  const pins = projectPinsOf([
    local,
    pin,
    pin,
    { ...session, title: 'stale title' },
    null,
    { ...pin, id: '../etc' },
    { ...pin, kind: 'other' },
  ])
  expect(pins).toEqual([local, pin, session])
  const projects: WorkspaceInfo[] = [{ id: 'web', name: '官网', path: '/tmp/web' }]
  const computer: ComputerSummary = {
    hostId: 'box',
    name: 'server',
    state: 'offline',
    local: false,
    projects,
    sessions: [{ taskId: 'chat', title: 'actual title', status: 'idle', updatedAt: time, project: { id: 'web', name: '官网' } }],
  }
  const lists = otherComputerLists({ computers: [computer] }, 'local')
  expect(resolvePins(pins, undefined, projects, lists).map(row => row.name)).toEqual(['官网', '官网', 'actual title'])
  expect(resolvePins(pins, 'box', projects, lists).map(row => row.offline)).toEqual([true, true])
  expect(resolvePins(pins, undefined, projects, []).map(row => row.pin)).toEqual([local])
  expect(resolvePins(pins, 'box', projects, [])).toEqual([])
})

it('replaces a provisional reply in place and rejects a tail from a previous role, turn or project', () => {
  const old: ProjectCoordinatorDetail = {
    projectId: 'web',
    revision: 2,
    milestone: 1,
    memoryCount: 0,
    memories: [],
    history: [],
    readTag: tag('b'),
    coordinator: {
      sessionId: 's',
      runId: 'r',
      agentId: 'ag',
      canDispatch: true,
      name: '工程',
      sharePersonalMemory: false,
      dispatchMode: 'always',
    },
    messages: [
      { id: 'u', role: 'user', text: '开始' },
      { id: 'm', role: 'assistant', text: '正在', streaming: true },
    ],
  }
  const next: ProjectCoordinatorProgress = {
    progress: true,
    projectId: 'web',
    revision: 2,
    milestone: 1,
    memoryCount: 0,
    coordinator: old.coordinator!,
    readTag: tag('c'),
    messages: [{ id: 'm', role: 'assistant', text: '正在检查', streaming: true }],
  }
  expect(resolveProjectRead(old, undefined)).toBe(old)
  const read = resolveProjectRead(old, next)
  expect(read?.messages).toEqual([old.messages[0], next.messages[0]])
  expect(read?.messages[0]).toBe(old.messages[0])
  expect(read?.memories).toBe(old.memories)
  expect(resolveProjectRead(undefined, next)).toBeUndefined()
  for (const other of [
    { projectId: 'other' },
    { milestone: 2 },
    { revision: 3 },
    { readTag: 'invalid' },
    { coordinator: { ...old.coordinator!, runId: 'earlier' } },
    { coordinator: { ...old.coordinator!, sharePersonalMemory: true } },
    { messages: old.messages },
  ])
    expect(resolveProjectRead(old, { ...next, ...other })).toBeUndefined()
})

it('keeps what was read of a project while its next revision is read, and lets go of another lead, conversation or milestone', () => {
  const coordinator = {
    sessionId: 's',
    agentId: 'ag',
    canDispatch: true,
    name: '工程',
    sharePersonalMemory: false,
    dispatchMode: 'always' as const,
  }
  const summary: ProjectCoordinatorSummary = { projectId: 'web', revision: 2, milestone: 1, memoryCount: 0, coordinator }
  const answer: ProjectCoordinatorDetail = { ...summary, memories: [], history: [], messages: [] }
  expect(projectAnswerState(answer, summary)).toBe('current')
  expect(projectAnswerState(answer, { ...summary, revision: 3, memoryCount: 1 })).toBe('outdated')
  // The list can lag behind this page's own read.
  expect(projectAnswerState({ ...answer, revision: 3 }, summary)).toBe('current')
  for (const other of [
    { coordinator: undefined },
    { coordinator: { ...coordinator, agentId: 'next' } },
    { coordinator: { ...coordinator, sessionId: 'next' } },
    { milestone: 2 },
  ])
    for (const revision of [2, 3]) expect(projectAnswerState(answer, { ...summary, ...other, revision })).toBe('gone')
  // A project that nobody has set up has no entry in the list.
  expect(projectAnswerState({ ...answer, revision: 0, coordinator: undefined }, undefined)).toBe('current')
  expect(projectAnswerState(answer, undefined)).toBe('gone')
})

it('marks only visible changes since a previous project visit, counting a task with two sessions once', () => {
  const seen = Date.parse(time)
  const updatedAt = new Date(seen + 1000).toISOString()
  const state = snapshot(
    [
      task('left', 'web', { updatedAt }),
      task('right', 'web', { updatedAt }),
      task('unchanged', 'web'),
      task('foreign', 'app', { updatedAt }),
    ],
    {
      items: [
        item('one', 'web', ['left', 'right'], 'running'),
        { ...item('mixed', 'web', ['unchanged', 'foreign'], 'attention'), updatedAt },
        { ...item('todo', 'web', [], 'todo'), updatedAt },
      ],
    },
  )
  const home = cardsInProject(state, 'web', seen + 1000)
  expect(projectUpdates(home.groups)).toEqual(new Set())
  expect(projectUpdates(home.groups, seen)).toEqual(new Set(['one', 'todo']))
  expect(projectUpdates(home.groups, seen + 1000)).toEqual(new Set())
  expect(projectUpdates(cardsInProject(state, 'app', seen + 1000).groups, seen)).toEqual(new Set(['mixed']))
})

it('never includes another project or a settled entry in a scoped proposal, even with the same origin', () => {
  const state = snapshot([], {
    workProposals: [
      {
        id: 'plan',
        from: { sessionId: 'source' },
        kind: 'todo',
        revision: 1,
        createdAt: time,
        updatedAt: time,
        entries: [
          { index: 0, title: 'first', projectId: 'web', state: 'pending' },
          { index: 1, title: 'second', projectId: 'mobile', state: 'pending' },
          { index: 2, title: 'old', projectId: 'web', state: 'dismissed' },
        ],
      },
    ],
  })
  expect(cardsInProject(state, 'mobile', Date.parse(time)).groups.todo).toMatchObject([
    { kind: 'proposal', proposal: { entries: [{ index: 1, title: 'second' }] } },
  ])
  expect(cardsInProject(state, 'web', Date.parse(time)).groups.todo).toMatchObject([
    { kind: 'proposal', proposal: { entries: [{ index: 0, title: 'first' }] } },
  ])
  expect(state.workProposals?.[0]?.entries).toHaveLength(3)
})

it('renders ProjectBrief compactly without a goal and switches to stacked grid when dense or when a goal is set', () => {
  const baseDetail: ProjectCoordinatorDetail = {
    projectId: 'web',
    revision: 1,
    milestone: 1,
    goal: '',
    memoryCount: 0,
    memories: [],
    messages: [],
    history: [],
  }
  const emptyGroups = cardsInProject(snapshot([]), 'web', Date.parse(time)).groups
  const compactGroups = cardsInProject(
    snapshot([task('run-1', 'web', { status: 'running', board: { card: true, group: 'running' } }), task('done-1', 'web')]),
    'web',
    Date.parse(time),
  ).groups
  const compactHtml = renderToStaticMarkup(
    createElement(ProjectBrief, {
      detail: baseDetail,
      counts: projectStages(compactGroups, [], Date.parse(time)).counts,
      settings: () => {},
      handoff: () => {},
      show: () => {},
    }),
  )
  expect(compactHtml).not.toContain('pj-distribution')
  expect(compactHtml).not.toContain('data-has-goal')
  expect(compactHtml).not.toContain('data-dense')

  const denseState = snapshot(
    [
      task('att-1', 'web', { status: 'waiting-approval', board: { card: true, group: 'attention' } }),
      task('run-1', 'web', { status: 'running', board: { card: true, group: 'running' } }),
      task('del-1', 'web', { board: { card: true, group: 'deliver' } }),
      task('done-1', 'web', { board: { card: true, group: 'done' } }),
    ],
    { items: [item('todo-1', 'web', [], 'todo')] },
  )
  const denseHtml = renderToStaticMarkup(
    createElement(ProjectBrief, {
      detail: baseDetail,
      counts: projectStages(cardsInProject(denseState, 'web', Date.parse(time)).groups, [], Date.parse(time)).counts,
      settings: () => {},
      handoff: () => {},
      show: () => {},
    }),
  )
  expect(denseHtml).toContain('data-dense=""')

  const goalHtml = renderToStaticMarkup(
    createElement(ProjectBrief, {
      detail: { ...baseDetail, goal: '保持多设备切换零闪烁' },
      counts: projectStages(emptyGroups, [], Date.parse(time)).counts,
      settings: () => {},
      handoff: undefined,
      show: () => {},
    }),
  )
  expect(goalHtml).toContain('data-has-goal=""')
  expect(goalHtml).toContain('保持多设备切换零闪烁')
  expect(goalHtml).not.toContain('项目目标')
})
