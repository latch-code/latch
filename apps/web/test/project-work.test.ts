import { describe, expect, it, vi } from 'vitest'
import {
  CODE_SESSION_INSPECT_RESULT_SOURCE,
  CODE_SESSION_INSPECT_TOOL_NAME,
  PROJECT_SESSIONS_LIMIT,
  PROJECT_SESSIONS_RESULT_SOURCE,
  PROJECT_SESSIONS_TOOL_NAME,
  type AppSnapshot,
  type CustomAgentSummary,
  type Message,
  type TaskSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import {
  DEFAULT_PROJECT_SELECTION,
  PROJECT_DAY,
  projectAttention,
  projectBuckets,
  projectQuestion,
  projectSourceTask,
  projectWorkIndex,
  recentProjectQuestion,
} from '../src/agents/projectWork.ts'
import {
  answerExcerpt,
  currentTurnEvidence,
  inlineSessionResults,
  inspectionChanged,
  projectSessionResults,
} from '../src/conversation/projectSessionResults.ts'
import { destinationChoices, destinationMatches } from '../src/agents/collaboration/sourcePresentation.ts'
import { storageDeviceKey } from '../src/core/deviceStorageScope.ts'
import {
  forgetProjectReadingMarks,
  projectReadingKey,
  projectReadingTime,
  readProjectReadingMark,
  saveProjectReadingMark,
} from '../src/core/projectReadingMarks.ts'

const now = Date.parse('2026-12-03T12:00:00.000Z')
const project: WorkspaceInfo = { id: 'documentation', name: 'Documentation', path: '/repo/docs' }
const other: WorkspaceInfo = { id: 'build', name: 'Build', path: '/repo/build' }
const tasks = (id: string, values: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  title: id,
  workspaceId: project.id,
  updatedAt: new Date(now).toISOString(),
  harnessId: 'standard',
  status: 'idle',
  ...values,
})

const tool = (result: unknown, values: Partial<Message> = {}): Message => ({
  id: 'tool:code',
  role: 'tool',
  toolName: PROJECT_SESSIONS_TOOL_NAME,
  state: 'completed',
  text: JSON.stringify(result),
  ...values,
})

const lookup = (...ids: string[]) => ({
  source: PROJECT_SESSIONS_RESULT_SOURCE,
  status: 'ok',
  project: { id: project.id, name: 'Untrusted result text' },
  sessions: ids.map(sessionId => ({ sessionId, title: 'Untrusted result text' })),
})

describe('project work', () => {
  it('keeps old pending decisions in attention and applies the time range only to recent sessions', () => {
    const old = new Date(now - 2 * PROJECT_DAY).toISOString()
    const index = projectWorkIndex(
      [
        tasks('old', { updatedAt: old }),
        tasks('waiting', { updatedAt: old, status: 'waiting-approval' }),
        tasks('running', { status: 'running' }),
        tasks('private', { agentPrivate: true, status: 'waiting-approval' }),
        tasks('archived', { archived: true, status: 'waiting-approval' }),
        tasks('other', { workspaceId: other.id, status: 'waiting-approval' }),
        tasks('path-only', { workspaceId: undefined, cwd: project.path, status: 'waiting-approval' }),
      ],
      [project, other],
    )
    const decisionMap = new Map()
    const stopping = new Set<string>()
    const scope = { ...DEFAULT_PROJECT_SELECTION, projectId: project.id }
    const visible = (selection: typeof scope) =>
      projectBuckets(selection.projectId, index, decisionMap, stopping, selection.recentRange === 'day' ? now - PROJECT_DAY : undefined)[
        selection.filter
      ].rows.map(task => task.id)
    expect(visible(scope)).toEqual(['waiting'])
    expect(visible({ ...scope, filter: 'running' })).toEqual(['running'])
    expect(visible({ ...scope, filter: 'recent' })).toEqual(['running'])
    expect(visible({ ...scope, filter: 'recent', recentRange: 'all' })).toEqual(['running', 'old', 'waiting'])
  })

  it('reports the full observed count while retaining only the newest visible rows', () => {
    const input = Array.from({ length: 48 }, (_, index) =>
      tasks(`task-${index}`, {
        status: 'running',
        updatedAt: new Date(now - index * 1000).toISOString(),
      }),
    )
    const buckets = projectBuckets(project.id, projectWorkIndex(input.toReversed(), [project]), new Map(), new Set(), now - PROJECT_DAY)
    expect(buckets.attention.count).toBe(0)
    expect(buckets.running.count).toBe(input.length)
    expect(buckets.recent.rows).toEqual(input.slice(0, PROJECT_SESSIONS_LIMIT))
    const searched = projectBuckets(project.id, projectWorkIndex(input, [project]), new Map(), new Set(), now - PROJECT_DAY, 'task-45')
    expect(searched.running.rows).toEqual([input[45]])
  })

  it('uses the explicit view in project questions and adds an ID only to disambiguate a name', () => {
    const index = projectWorkIndex([], [project, other])
    const ask = projectQuestion(project, index, now, DEFAULT_PROJECT_SELECTION)
    expect(ask).toContain('目前需要我处理')
    expect(ask).not.toContain('过去 24 小时')
    expect(ask).not.toContain(project.id)
    const duplicate = projectWorkIndex([], [project, { ...other, name: project.name }])
    const available = projectQuestion(project, duplicate, now, { filter: 'recent', recentRange: 'day' })
    expect(available).toContain(project.id)
    expect(available).toContain('过去 24 小时')
    expect(available).not.toMatch(/\dT\d/u)
    const nameMatchesId = { ...project, name: other.id }
    expect(projectQuestion(nameMatchesId, projectWorkIndex([], [nameMatchesId, other]), now, DEFAULT_PROJECT_SELECTION)).toContain(
      `「${other.id}」（ID 为 ${project.id}）`,
    )
    expect(projectQuestion(project, index, now, { filter: 'running', recentRange: 'all' })).toContain('当前运行中')
    expect(projectQuestion(project, index, now, { filter: 'recent', recentRange: 'all' })).toContain('全部时间')
  })

  it('includes simultaneous updates and keeps old decisions visible across a personal reading mark', () => {
    const mark = now - 2 * PROJECT_DAY
    const older = tasks('older approval', { status: 'waiting-approval', updatedAt: new Date(mark - 1).toISOString() })
    const same = tasks('same time', { updatedAt: new Date(mark).toISOString() })
    const index = projectWorkIndex([older, same, tasks('newer')], [project])
    const buckets = projectBuckets(project.id, index, new Map(), new Set(), mark)
    expect(buckets.recent.rows.map(row => row.id)).toEqual(['newer', 'same time'])
    expect(buckets.attention.rows).toEqual([older])
    const query = projectQuestion(project, index, now, { filter: 'recent', recentRange: 'marked', markedAt: mark })
    expect(query).toContain('上次标记')
    expect(query).toContain('标记之前留下的事项')
    expect(query).not.toContain('24 小时')
  })

  it('only offers a reading mark from a whole, authorized Host listing', () => {
    const device = { status: 'active', dataScope: 'all', scopes: ['view'] } satisfies Parameters<typeof projectReadingTime>[0]['device']
    const snapshot = { device, tasksComplete: true, tasksAsOf: new Date(now).toISOString() } as const
    expect(projectReadingTime(snapshot)).toBe(now)
    expect(projectReadingTime({ ...snapshot, tasksComplete: undefined })).toBeUndefined()
    expect(projectReadingTime({ ...snapshot, tasksAsOf: 'invalid' })).toBeUndefined()
    expect(projectReadingTime({ ...snapshot, tasksAsOf: undefined })).toBeUndefined()
    expect(projectReadingTime({ ...snapshot, device: { ...device, dataScope: 'work' } })).toBeUndefined()
    expect(projectReadingTime({ ...snapshot, device: { ...device, scopes: ['run'] } })).toBeUndefined()
    expect(projectReadingTime({ ...snapshot, device: { ...device, status: 'revoked' } })).toBeUndefined()
  })

  it('stores only a timestamp and honors host, device, and project boundaries', () => {
    const origin = 'https://project-marks.test'
    const key = projectReadingKey(origin, 'device', 'host', project.id)
    const saved = new Map([[storageDeviceKey(origin), 'device']])
    vi.stubGlobal('localStorage', {
      get length() {
        return saved.size
      },
      getItem: (entry: string) => saved.get(entry) ?? null,
      key: (index: number) => Array.from(saved.keys())[index] ?? null,
      setItem: (entry: string, value: string) => saved.set(entry, value),
      removeItem: (entry: string) => saved.delete(entry),
    })
    try {
      expect(saveProjectReadingMark(origin, 'device', key, now)).toBe(true)
      expect(saved.get(key)).toBe(new Date(now).toISOString())
      expect(readProjectReadingMark(origin, 'device', key)).toBe(now)
      expect(readProjectReadingMark(origin, 'device', projectReadingKey(origin, 'device', 'other-host', project.id))).toBeUndefined()
      expect(readProjectReadingMark(origin, 'device', projectReadingKey(origin, 'device', 'host', other.id))).toBeUndefined()
      expect(saveProjectReadingMark(origin, 'another-device', key, now)).toBe(false)
      forgetProjectReadingMarks(origin, 'device')
      expect(saved.has(key)).toBe(true)
      forgetProjectReadingMarks(origin, 'another-device')
      expect(saved.has(key)).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('validates result IDs against the current project and the authorized Code summaries', () => {
    const index = projectWorkIndex(
      [tasks('visible'), tasks('other', { workspaceId: other.id }), tasks('private', { generalChat: true })],
      [project, other],
    )
    const results = projectSessionResults([
      tool(lookup('visible'), { role: 'assistant' }),
      tool(lookup('visible'), { toolName: 'other_tool' }),
      tool({ ...lookup('visible'), source: 'Model says so' }),
      tool(lookup('visible', 'other', 'private', 'missing', 'visible')),
    ])
    expect(results).toHaveLength(1)
    const ids = results[0].sessionIds
    expect(ids).toEqual(['visible', 'other', 'private', 'missing'])
    expect(ids.flatMap(sessionId => projectSourceTask(index, { projectId: project.id, sessionId })?.title ?? [])).toEqual(['visible'])
    expect(projectSourceTask(projectWorkIndex([], [project, other]), { projectId: project.id, sessionId: 'visible' })).toBeUndefined()
  })

  it('keeps the original scope and timestamp only for matching completed inspection tools', () => {
    const inspected = {
      source: CODE_SESSION_INSPECT_RESULT_SOURCE,
      status: 'ok',
      project: { id: project.id },
      sessionId: 'visible',
      part: 'recent_turns',
      updatedAt: new Date(now).toISOString(),
    }
    const config = { toolName: CODE_SESSION_INSPECT_TOOL_NAME }
    const rows = projectSessionResults([
      tool(inspected),
      tool(lookup('visible'), config),
      tool({ ...inspected, part: 'future' }, config),
      tool({ ...inspected, updatedAt: 'bad' }, config),
      tool({ ...inspected, runId: [] }, config),
      tool(inspected, { ...config, role: 'assistant' }),
      tool(inspected, { ...config, state: 'running' }),
      tool(inspected, { toolName: 'mcp__latch-browser__' + CODE_SESSION_INSPECT_TOOL_NAME }),
    ])
    expect(rows).toEqual([
      {
        messageId: 'tool:code',
        projectId: project.id,
        partial: false,
        sessionIds: ['visible'],
        inspection: { part: 'recent_turns', updatedAt: inspected.updatedAt },
      },
    ])
    const current = { updatedAt: inspected.updatedAt, runId: 'new-turn' }
    const receipt = projectSessionResults([tool({ ...inspected, runId: 'earlier-turn' }, config)])[0]!.inspection!
    expect(inspectionChanged(current, receipt)).toBe(true)
    expect(inspectionChanged(current, { ...receipt, runId: 'new-turn' })).toBe(false)
    expect(inspectionChanged(current, rows[0]!.inspection!)).toBe(false)
    expect(inspectionChanged({ ...current, updatedAt: new Date(now + 1).toISOString() }, rows[0]!.inspection!)).toBe(true)
  })

  it('separates a session opened this turn from sessions only seen in a later listing', () => {
    const prompt = tool({}, { role: 'user' })
    const inspect = tool(
      {
        source: CODE_SESSION_INSPECT_RESULT_SOURCE,
        status: 'ok',
        project: { id: project.id },
        sessionId: 'seen',
        part: 'summary',
        summary: 'Known facts',
        updatedAt: new Date(now).toISOString(),
      },
      { toolName: CODE_SESSION_INSPECT_TOOL_NAME },
    )
    const list = tool(lookup('listed', 'seen'))
    expect(currentTurnEvidence([inspect, list]).sources).toEqual([])
    const evidence = currentTurnEvidence([tool(lookup('prior')), prompt, inspect, list, list, list, list])
    expect(evidence.sources).toMatchObject([
      { sessionId: 'seen', inspection: { excerpt: 'Known facts' } },
      { sessionId: 'listed', inspection: undefined },
    ])
    expect(evidence.truncated).toBe(false)
    expect(inlineSessionResults([inspect, list]).map(r => r.sessionIds)).toEqual([['seen'], ['listed']])
    expect(inlineSessionResults([list, inspect]).map(r => r.sessionIds)).toEqual([['listed'], ['seen']])
    expect(inlineSessionResults([inspect, tool(lookup('seen'))])).toHaveLength(1)
    const limited = inlineSessionResults([inspect, tool({ ...lookup('seen'), hasMore: true })])
    expect(limited.at(-1)?.hasMore).toBe(true)
    expect(limited.flatMap(r => r.sessionIds)).toEqual(['seen'])
    const repeated = inlineSessionResults([inspect, list, list, list, list])
    expect(repeated.map(r => r.sessionIds)).toEqual([['seen'], ['listed']])
    expect(repeated[0]?.inspection?.part).toBe('summary')
    const partial = inlineSessionResults([list, inspect, tool({ ...lookup('seen', 'listed', 'third'), partial: true })])
    expect(partial.flatMap(r => r.sessionIds).toSorted()).toEqual(['listed', 'seen', 'third'])
    expect(partial.some(r => r.partial)).toBe(true)
    expect(currentTurnEvidence([prompt, inspect, prompt, list]).sources.every(row => !row.inspection)).toBe(true)
    expect(currentTurnEvidence([prompt, tool({ ...lookup('listed'), hasMore: true })]).truncated).toBe(true)
  })

  it('keeps the room excerpt tied to the selected answer and flags mixed project context locally', () => {
    const prompt = tool({}, { role: 'user' })
    const response = (id: string) => tool({}, { role: 'assistant', id, text: '仅分享结论' })
    const before = [prompt, tool(lookup('visible')), response('r1')]
    const after = [...before, tool({ ...lookup('other'), project: { id: other.id } }), response('r2'), prompt, response('r3')]
    expect(answerExcerpt(after, 'r1')).toEqual({ text: '仅分享结论', projectId: project.id })
    expect(answerExcerpt(after, 'r2')).toEqual({ text: '仅分享结论', mixedProjects: true })
    expect(answerExcerpt(after, 'r3')).toEqual({ text: '仅分享结论' })
    expect(answerExcerpt(after, 'unknown')).toBeUndefined()
    expect(answerExcerpt([...before, { ...response('still'), state: 'running' }], 'still')).toBeUndefined()
  })

  it('keeps the exact destination while disambiguating identical names and timestamps', () => {
    const same = ['task-a-12345678', 'task-b-12345678', 'task-c-87654321'].map(id => tasks(id, { title: '继续' }))
    const unique = tasks('task-other-12345678', { title: '继续', branch: 'release' })
    const options = destinationChoices(undefined, [...same, unique], [])
    expect(options.map(row => row.value)).toEqual([...same, unique].map(row => row.id))
    expect(new Set(options.map(row => row.description)).size).toBe(4)
    expect(options[2]?.description).toContain('#87654321')
    expect(options[3]?.description).toContain('release')
    expect(options[3]?.description).not.toContain('12345678')
    const choice = options[3]
    expect(destinationMatches(choice, '  RELeAse  继续 ')).toBe(true)
    expect(destinationMatches(choice, 'task-other')).toBe(false)
    expect(destinationMatches(choice, 'release 产品')).toBe(false)
    expect(destinationMatches({ label: '待办 · 会话', description: 'main · Standard' }, '待办 standard')).toBe(true)
  })

  it('caps a result at the Host limit and keeps truncated or failed tool output out of source navigation', () => {
    const ids = Array.from({ length: PROJECT_SESSIONS_LIMIT + 5 }, (_, index) => `session-${index}`)
    const results = projectSessionResults([
      tool(lookup(...ids), { state: 'failed' }),
      tool(lookup(...ids), { text: '{' }),
      tool(lookup(...ids), { toolName: `mcp__latch-browser__${PROJECT_SESSIONS_TOOL_NAME}` }),
    ])
    expect(results).toHaveLength(1)
    expect(results[0].sessionIds).toEqual(ids.slice(0, PROJECT_SESSIONS_LIMIT))
  })
})

describe('the overview’s project starter', () => {
  const snapshot = (values: Partial<AppSnapshot> = {}, scope = 'all') =>
    ({
      device: { id: 'd1', dataScope: scope },
      catalog: {
        features: { projectSessionLookup: true, singleAgentChat: true },
        workspaces: [{ id: 'default', name: 'Home', path: '/home' }, project, other],
      },
      agentChats: { general: { state: 'empty' } },
      tasks: [
        tasks('docs', { updatedAt: new Date(now - 3 * PROJECT_DAY).toISOString() }),
        tasks('build', { workspaceId: other.id, updatedAt: new Date(now - 60_000).toISOString() }),
        tasks('home', { workspaceId: 'default', updatedAt: new Date(now).toISOString() }),
      ],
      ...values,
    }) as unknown as AppSnapshot

  const general = { id: 'general', name: '通用', harnessId: 'standard', mode: 'agent', available: true } as CustomAgentSummary

  it('offers only a count from the Host attention group of the fixed chat’s unambiguous default project', () => {
    const agent = { ...general, defaultProjectId: project.id }
    const current = tasks('own', { generalChat: true, mode: 'agent' })
    const pending = tasks('pending', { title: 'private title', board: { group: 'attention', reason: 'approval' } })
    const live = snapshot({
      agentChats: { general: { state: 'ready', sessionId: current.id } },
      tasksComplete: true,
      tasks: [
        current,
        pending,
        { ...pending, id: 'second' },
        { ...pending, id: 'other', workspaceId: other.id },
        { ...pending, id: 'archived', archived: true },
        { ...pending, id: 'personal', agentPrivate: true },
        { ...pending, id: 'scheduled', automationId: 'daily' },
        { ...pending, id: 'waiting', status: 'waiting-approval', board: { group: 'running' } },
      ],
    })
    const offer = (source = live) => projectAttention(source, agent, current, new Set())
    expect(offer()).toEqual({ name: project.name, count: 2 })
    expect(offer({ ...live, tasksComplete: undefined })).toBeUndefined()
    expect(offer({ ...live, tasks: live.tasks.slice(3) })).toBeUndefined()
    expect(offer({ ...live, agentChats: { general: { state: 'ready', sessionId: 'replacement' } } })).toBeUndefined()
    expect(offer({ ...live, device: { ...live.device, dataScope: 'work' } })).toBeUndefined()
    expect(projectAttention(live, agent, { ...current, harnessId: 'external' }, new Set())).toBeUndefined()
    expect(projectAttention(live, agent, current, new Set(['pending']))).toBeUndefined()
    expect(projectAttention(live, { ...agent, defaultProjectId: 'default' }, current, new Set())).toBeUndefined()
    for (const name of [other.name, other.id, 'default', 'A@someone', 'book\u202e', 'x\nrun', 'test」']) {
      expect(offer({ ...live, catalog: { ...live.catalog!, workspaces: [{ ...project, name }, other] } })).toBeUndefined()
    }
  })

  it('asks a kept 通用 about the saved project that changed last, only where its chat can look sessions up', () => {
    const asked = recentProjectQuestion(snapshot(), 'general', general, now)
    expect(asked?.project).toBe('Build')
    expect(asked?.text).toBe(
      projectQuestion(other, projectWorkIndex(snapshot().tasks, snapshot().catalog!.workspaces), now, {
        filter: 'recent',
        recentRange: 'day',
      }),
    )
    // A project last changed days ago is asked about over all time, not an empty last day.
    const stale = snapshot({ tasks: [tasks('docs', { updatedAt: new Date(now - 3 * PROJECT_DAY).toISOString() })] })
    expect(recentProjectQuestion(stale, 'general', general, now)?.text).toMatch(/全部时间/u)
    // Nobody to ask on a Host that kept no 通用; none built in stands in for it.
    expect(recentProjectQuestion(snapshot(), 'general', undefined, now)).toBeUndefined()
    // No lookup on this device or Host, on another Harness, or without a session in a saved project.
    expect(recentProjectQuestion(snapshot({}, 'own'), 'general', general, now)).toBeUndefined()
    expect(
      recentProjectQuestion(
        snapshot({ catalog: { features: { singleAgentChat: true }, workspaces: [project] } } as never),
        'general',
        general,
        now,
      ),
    ).toBeUndefined()
    expect(recentProjectQuestion(snapshot(), 'general', { ...general, harnessId: 'claude' }, now)).toBeUndefined()
    expect(recentProjectQuestion(snapshot({ tasks: [tasks('home', { workspaceId: 'default' })] }), 'general', general, now)).toBeUndefined()
  })
})
