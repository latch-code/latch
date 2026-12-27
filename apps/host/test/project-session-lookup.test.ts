import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'
import { expect, test, vi } from 'vitest'
import {
  CODE_SESSION_INSPECT_TOOL_NAME,
  sessionSourceMarker,
  ROOM_ENTER_WORKTREE_TOOL_NAME,
  GENERAL_AGENT_ID,
  PROJECT_SESSIONS_TOOL_NAME,
  type AgentRoomDetail,
  type CustomAgent,
  type CustomAgentList,
  type TaskDetail,
  type TaskSummary,
} from '@latch-code/protocol'
import type { ModelProvider, PluginAgentBridge } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, seedLegacyAgents, USED_GENERAL } from '@latch-code/testkit'
import { HarnessHub } from '../src/hub.ts'
import {
  formatCodeSessionInspection,
  parseProjectSessionLookup,
  selectProjectForSessionLookup,
  summarizeProjectSessions,
} from '../src/project-session-lookup.ts'
import { startTestHost } from './helpers/host.ts'

const project = { id: 'latch', name: 'Latch' }
const before = '2026-11-30T10:30:00.000Z'
const updatedAt = '2026-12-02T10:30:00.000Z'
const task = (id: string, facts: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  workspaceId: project.id,
  title: id,
  harnessId: 'standard',
  status: 'idle',
  updatedAt,
  ...facts,
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

test('lookup resolves exact saved IDs or names and asks before choosing among projects', () => {
  const choices = [{ id: 'default', name: '启动目录' }, project, { id: 'latch-other', name: 'Latch' }]
  expect(selectProjectForSessionLookup(choices, 'latch')).toEqual({ project })
  expect(selectProjectForSessionLookup(choices, 'LATCH')).toMatchObject({ result: { reason: 'ambiguous', projects: choices.slice(1) } })
  expect(selectProjectForSessionLookup(choices, undefined)).toMatchObject({ result: { reason: 'missing', projects: choices } })
  expect(selectProjectForSessionLookup(choices, 'lat')).toMatchObject({ result: { reason: 'not-found' } })
  expect(selectProjectForSessionLookup([project], 'Latch')).toEqual({ project })
  expect(() => parseProjectSessionLookup({ since: 'yesterday' })).toThrow()
  expect(() => parseProjectSessionLookup({ cwd: '/tmp' })).toThrow()
  expect(() => parseProjectSessionLookup({ title: 'x'.repeat(161) })).toThrow()
})

test('projects need exact membership and source rows carry bounded, redacted summary fields only', () => {
  const tasks = [
    task('legacy', { workspaceId: undefined }),
    task('same-folder', { workspaceId: 'other', cwd: '/fake/same-folder' }),
    task('ordinary', {
      title: `Secret lbt1.${'X'.repeat(43)}\n` + 'A'.repeat(256),
      note: 'private note',
      cwd: '/fake/same-folder',
      folders: [{ id: 'a', path: '/fake/same-folder' }],
      board: { group: 'running', settle: 'hidden run token' },
    }),
    task('question', { status: 'waiting-approval', board: { group: 'attention', reason: 'question' } }),
    task('approval', { updatedAt: before, status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
    task('archived', { archived: true, board: { group: 'attention', reason: 'failed' } }),
    task('assistant', { personal: { assistantId: 'legacy' } }),
    task('agent', { agent: { customAgentId: 'agt_fixture' } }),
    task('general', { generalChat: true }),
    task('derived', { agentPrivate: true }),
    task('coordinator', { projectCoordinatorOf: { projectId: project.id, agentId: GENERAL_AGENT_ID, milestone: 1 } }),
    task('retired-private', {
      projectCoordinatorOf: { projectId: project.id, agentId: GENERAL_AGENT_ID, milestone: 2, personalMemoryTainted: true },
    }),
    task('automation', { automationId: 'schedule' }),
    task('plugin-page', { origin: { app: 'fixture', requestId: 'page-request' } }),
    task('plugin-creation', { pluginCreation: true }),
    task('imported', { imported: { from: 'agent', mode: 'native' } }),
  ]
  const build = (args: unknown, complete = true, selected = project) =>
    summarizeProjectSessions({ project: selected, query: parseProjectSessionLookup(args), tasks, complete })
  const all = build({})
  expect(all).toMatchObject({ partial: false, totalMatched: 4, hasMore: false })
  expect(all.sessions.map(row => row.sessionId)).toEqual(['question', 'approval', 'ordinary', 'archived'])
  expect(all.sessions[2]).toEqual({
    sessionId: 'ordinary',
    title: expect.stringMatching(/^Secret \[redacted\]/u),
    status: 'idle',
    updatedAt,
    group: 'running',
  })
  expect(all.sessions[2]?.title.length).toBeLessThanOrEqual(160)
  expect(JSON.stringify(all)).not.toMatch(/fake\/same-folder|private note|hidden run token|lbt1\./u)
  expect(build({ view: 'attention', since: updatedAt }).sessions.map(row => row.sessionId)).toEqual(['question'])
  expect(build({ view: 'attention', since: '2026-11-01T00:00:00Z' }).sessions.map(row => row.sessionId)).toEqual(['question', 'approval'])
  expect(build({}, false)).toMatchObject({ partial: true, totalMatched: 4 })
  expect(build({}, true, { id: 'default', name: '启动目录' }).sessions.map(row => row.sessionId)).toEqual(['legacy'])
})

test('an attention row survives a large newer history and pagination is distinct from unavailable data', () => {
  let visited = 0
  const rows = 24_000
  function* listing() {
    for (let i = 0; i < rows; i++) {
      visited++
      yield task(`task-${i}`, {
        workspaceId: i % 2 === 0 ? project.id : 'other',
        updatedAt: new Date(Date.parse(updatedAt) - i * 60_000).toISOString(),
        board: { group: 'done', card: true },
      })
    }
    visited++
    yield task('waiting-for-you', { updatedAt: before, board: { group: 'attention', reason: 'question' } })
  }
  const result = summarizeProjectSessions({ project, query: parseProjectSessionLookup({}), tasks: listing(), complete: true })
  expect(visited).toBe(rows + 1)
  expect(result).toMatchObject({ partial: false, hasMore: true, totalMatched: rows / 2 + 1 })
  expect(result.sessions).toHaveLength(12)
  expect(result.sessions.slice(0, 3).map(row => row.sessionId)).toEqual(['waiting-for-you', 'task-0', 'task-2'])
  expect(JSON.stringify(result).length).toBeLessThan(3000)
})

test('running and recent queries keep their requested sort and status when attention alone fills the result', () => {
  const tasks = [
    ...Array.from({ length: 15 }, (_, index) => task(`attention-${index}`, { updatedAt: before, board: { group: 'attention' } })),
    task('running', { status: 'running', board: { group: 'running' } }),
    task('newest', { updatedAt: '2026-12-03T10:30:00.000Z', board: { group: 'done' } }),
    task('archived', { updatedAt: '2026-12-04T10:30:00.000Z', archived: true, board: { group: 'running' } }),
  ]
  const lookup = (args: unknown) => summarizeProjectSessions({ project, query: parseProjectSessionLookup(args), tasks, complete: true })
  expect(lookup({}).sessions.map(row => row.sessionId)).not.toContain('running')
  expect(lookup({ view: 'running' })).toMatchObject({ totalMatched: 1, sessions: [{ sessionId: 'running' }], hasMore: false })
  const recent = lookup({ view: 'recent' })
  expect(recent.sessions.slice(0, 2).map(row => row.sessionId)).toEqual(['newest', 'running'])
  expect(recent).toMatchObject({ totalMatched: 17, hasMore: true, partial: false })
  expect(lookup({ view: 'recent', since: updatedAt }).sessions.map(row => row.sessionId)).toEqual(['newest', 'running'])
})

test('a literal title filter finds old matches beyond the default limit without probing private or redacted data', () => {
  const tasks = [
    ...Array.from({ length: 15 }, (_, index) => task(`attention-${index}`, { board: { group: 'attention' } })),
    task('older-match', { title: 'Restore (API.+) session', updatedAt: before }),
    task('regex-decoy', { title: 'restore api changes session' }),
    task('note-decoy', { note: 'Restore (API.+) session' }),
    task('private-decoy', { agentPrivate: true, title: 'Restore (API.+) session' }),
    task('redacted-title', { title: `Secret lbt1.${'Z'.repeat(43)}` }),
  ]
  const lookup = (args: unknown) => summarizeProjectSessions({ project, query: parseProjectSessionLookup(args), tasks, complete: true })
  expect(lookup({}).sessions.map(row => row.sessionId)).not.toContain('older-match')
  expect(lookup({ title: '  (api.+)  ' })).toMatchObject({
    totalMatched: 1,
    sessions: [{ sessionId: 'older-match' }],
    hasMore: false,
  })
  expect(lookup({ title: 'attention' })).toMatchObject({ totalMatched: 15, hasMore: true })
  expect(lookup({ title: 'attention' }).sessions).toHaveLength(12)
  expect(lookup({ title: 'lbt1.' }).sessions).toEqual([])
})

test('a person can ask Standard in its first chat turn without dispatch, and revocation wins before a lookup returns', async () => {
  const prompts = new Map<string, Set<string>>()
  let resume = () => {}
  let pauseLookup = false
  let chatOnly = false
  const blocked = new Promise<void>(resolve => {
    resume = resolve
  })
  const original = HarnessHub.prototype.listTasksProven
  const discovery = vi.spyOn(HarnessHub.prototype, 'listTasksProven').mockImplementation(async function (this: HarnessHub, scope) {
    if (scope && pauseLookup) await blocked
    const result = await original.call(this, scope)
    if (chatOnly && scope) {
      const source = result.tasks.find(task => task.id === scope.sourceSessionId)
      if (source) source.mode = 'chat'
    }
    return result
  })
  const provider: ModelProvider = {
    id: 'project-lookup-model',
    name: 'Project lookup',
    model: 'fixture',
    async *stream({ messages, tools }) {
      const last = messages.at(-1)!
      if (last.role === 'user') {
        prompts.set(last.content, new Set(tools?.map(tool => tool.name)))
        if (last.content.startsWith('查询') && tools?.some(tool => tool.name === PROJECT_SESSIONS_TOOL_NAME)) {
          yield {
            type: 'tool-call',
            call: {
              id: randomUUID(),
              name: PROJECT_SESSIONS_TOOL_NAME,
              arguments: last.content.includes('不指定') ? {} : { project: 'Latch' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
      }
      yield { type: 'text', text: 'Completed fixture.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    // 通用 exists only on a data directory an earlier version left with one in it.
    seed: seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }),
    plugins: [
      {
        id: 'project-lookup-fixture',
        name: 'Project lookup fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
        },
      },
    ],
  })
  try {
    const desktop = await host.enroll({ listener: 'unix' })
    const reader = await host.enroll({ listener: 'unix', scopes: ['run', 'view'], dataScope: 'all' })
    const folder = join(host.workspaceRoot, 'project')
    await mkdir(folder)
    const added = await desktop.addFolders({ paths: [folder], name: 'Latch' })
    expect(added.ok).toBe(true)
    const { workspace } = (await added.json()) as { workspace: { id: string } }
    const start = (prompt: string, options: { workspaceId?: string; customAgentId?: string } = {}) =>
      desktop.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt, ...options },
      })
    const wait = async (sessionId: string) => {
      const detail = () => desktop.json<TaskDetail>('tasks/' + sessionId)
      await expect.poll(async () => (await detail()).summary.status, { timeout: 12_000 }).toBe('idle')
      return detail()
    }
    const code = await start('查询公开项目的代码会话', { workspaceId: workspace.id })
    await wait(code.sessionId)
    expect(prompts.get('查询公开项目的代码会话')).not.toContain(PROJECT_SESSIONS_TOOL_NAME)
    const peer = await desktop.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '另一个 Agent',
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        model: { providerId: provider.id, model: provider.model },
      },
    })
    const privateChat = await start('私有标题', { customAgentId: peer.id })
    await wait(privateChat.sessionId)
    discovery.mockClear()
    const query = await start('查询 Latch 项目有哪些工作', { customAgentId: GENERAL_AGENT_ID })
    const queried = await wait(query.sessionId)
    expect(prompts.get('查询 Latch 项目有哪些工作')).toContain(PROJECT_SESSIONS_TOOL_NAME)
    expect(prompts.get('查询 Latch 项目有哪些工作')).not.toContain('start_code_session')
    expect(queried.messages.findLast(row => row.role === 'user')?.origin).toBe('project-session-lookup')
    const response = queried.messages.findLast(row => row.toolName === PROJECT_SESSIONS_TOOL_NAME)
    expect(response?.state).toBe('completed')
    expect(JSON.parse(response?.tool?.output ?? '')).toMatchObject({
      status: 'ok',
      totalMatched: 1,
      sessions: [{ sessionId: code.sessionId }],
    })
    expect(response?.tool?.output).not.toContain(privateChat.sessionId)
    expect(queried.approvals).toEqual([])
    expect(discovery.mock.calls.filter(([scope]) => scope)).toEqual([[{ projectId: workspace.id, sourceSessionId: query.sessionId }]])
    await desktop.json(`custom-agents/${peer.id}/mentions`, {
      method: 'POST',
      body: { requestId: randomUUID(), target: { kind: 'agent', customAgentId: GENERAL_AGENT_ID }, text: '查询外部委托' },
    })
    await wait(query.sessionId)
    expect([...prompts.entries()].find(([text]) => text.includes('查询外部委托'))?.[1]).not.toContain(PROJECT_SESSIONS_TOOL_NAME)
    await reader.json('tasks/' + query.sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '查询但不指定项目' },
    })
    const choices = (await wait(query.sessionId)).messages.findLast(row => row.toolName === PROJECT_SESSIONS_TOOL_NAME)
    expect(JSON.parse(choices?.tool?.output ?? '')).toMatchObject({
      status: 'choose-project',
      reason: 'missing',
      projects: expect.arrayContaining([{ id: workspace.id, name: 'Latch' }]),
    })
    const otherFolder = join(host.workspaceRoot, 'other-project')
    await mkdir(otherFolder)
    const other = await desktop.addFolders({ paths: [otherFolder], name: 'Latch' })
    expect(other.ok).toBe(true)
    await desktop.json('tasks/' + query.sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '查询同名项目' },
    })
    const ambiguous = (await wait(query.sessionId)).messages.findLast(row => row.toolName === PROJECT_SESSIONS_TOOL_NAME)
    expect(JSON.parse(ambiguous?.tool?.output ?? '')).toMatchObject({
      status: 'choose-project',
      reason: 'ambiguous',
      totalMatched: 2,
    })
    chatOnly = true
    await desktop.json('tasks/' + query.sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '查询已切到纯聊天的同名项目' },
    })
    const wrongMode = (await wait(query.sessionId)).messages.findLast(row => row.toolName === PROJECT_SESSIONS_TOOL_NAME)
    expect(wrongMode?.state).toBe('failed')
    expect(wrongMode?.tool?.output).not.toContain('choose-project')
    chatOnly = false
    discovery.mockClear()
    pauseLookup = true
    await reader.json('tasks/' + query.sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '查询时设备撤权，不指定项目' },
    })
    await expect.poll(() => discovery.mock.calls.filter(([scope]) => scope).length).toBe(1)
    await desktop.json('devices/' + reader.id, { method: 'PATCH', body: { dataScope: 'files' } })
    await desktop.confirmedJson('devices/' + reader.id, { method: 'PATCH', body: { dataScope: 'all' } })
    resume()
    const failed = await wait(query.sessionId)
    const refused = failed.messages.findLast(row => row.toolName === PROJECT_SESSIONS_TOOL_NAME)
    expect(refused?.state).toBe('failed')
    expect(refused?.text).not.toContain(code.sessionId)
    expect(refused?.tool?.output).not.toContain('choose-project')

    const checkingModel = deferred()
    const allowDispatch = deferred()
    const harnessOf = HarnessHub.prototype.harnessOf
    const preparation = vi.spyOn(HarnessHub.prototype, 'harnessOf').mockImplementationOnce(async function (this: HarnessHub, id) {
      if (id === query.sessionId) {
        checkingModel.resolve()
        await allowDispatch.promise
      }
      return harnessOf.call(this, id)
    })
    const prompt = '查询发送准备期间撤权又恢复的项目'
    const pending = reader.request('tasks/' + query.sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt, model: { providerId: provider.id, model: provider.model } },
    })
    try {
      await Promise.race([
        checkingModel.promise,
        pending.then(() => {
          throw new Error('Prompt finished before model selection')
        }),
      ])
      await desktop.json('devices/' + reader.id, { method: 'PATCH', body: { dataScope: 'files' } })
      await desktop.confirmedJson('devices/' + reader.id, { method: 'PATCH', body: { dataScope: 'all' } })
      allowDispatch.resolve()
      expect((await pending).ok).toBe(true)
      await wait(query.sessionId)
      expect(prompts.get(prompt)).toBeDefined()
      expect(prompts.get(prompt)).not.toContain(PROJECT_SESSIONS_TOOL_NAME)
    } finally {
      allowDispatch.resolve()
      await pending.catch(() => undefined)
      preparation.mockRestore()
    }
  } finally {
    resume()
    discovery.mockRestore()
    await host.close()
  }
})

test.each(['custom', 'general'] as const)('an ACP gateway lease can read a project during a direct %s personal turn', async owner => {
  // 通用's Harness is fixed once kept, so a 通用 an earlier version left already runs on the ACP Agent. Its folder is
  // all it holds: instructions would lead the first prompt the fake ACP Agent reads.
  const seed = owner === 'general' ? { seed: seedLegacyAgents({ general: { ...USED_GENERAL, harnessId: 'project-acp' } }) } : {}
  const host = await startTestHost(seed)
  try {
    const desktop = await host.enroll({ listener: 'unix' })
    const log = join(host.workspaceRoot, 'fake-acp.log')
    await desktop.confirmedJson('agents', {
      body: {
        id: 'project-acp',
        name: 'ACP',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_LOG: log },
      },
    })
    let ownerId: string = GENERAL_AGENT_ID
    if (owner === 'general') {
      const { general } = await desktop.json<CustomAgentList>('custom-agents')
      expect(general?.harnessId).toBe('project-acp')
    } else {
      const agent = await desktop.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: '项目查询', harnessId: 'project-acp', mode: 'agent', skills: [] },
      })
      ownerId = agent.id
    }
    const { sessionId } = await desktop.confirmedJson<{ sessionId: string }>('tasks', {
      body: {
        requestId: randomUUID(),
        customAgentId: ownerId,
        prompt: `browser ${JSON.stringify([{ tool: PROJECT_SESSIONS_TOOL_NAME, args: { project: 'default', view: 'running' } }])}`,
      },
    })
    const detail = () => desktop.json<TaskDetail>('tasks/' + sessionId)
    await expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
    const done = await detail()
    expect(
      (await readFile(log, 'utf8')).split('\n').find(line => line.includes('"event":"mcp-mounted"') && line.includes('latch-browser')),
    ).toContain(PROJECT_SESSIONS_TOOL_NAME)
    expect(done.messages.findLast(row => row.role === 'user')?.origin).toBe('project-session-lookup')
    expect(done.messages.findLast(row => row.role === 'assistant')?.text).toContain('"view":"running"')
    expect(done.messages.findLast(row => row.role === 'assistant')?.text).toContain('"totalMatched":0')
  } finally {
    await host.close()
  }
})

test('the latest conclusion never quotes a pending prompt or a partial answer as a result', () => {
  const summary = formatCodeSessionInspection({
    task: task('recent'),
    project,
    part: 'summary',
    messages: [
      { id: '1', role: 'assistant', text: 'confirmed', state: 'completed' },
      { id: '2', role: 'user', text: 'unanswered' },
      { id: '3', role: 'assistant', text: 'unfinished', state: 'running' },
    ],
  })
  expect(summary.summary).toBe('confirmed')
})

test('formatCodeSessionInspection clamps external channels to summary-only without leaking paths or turns', () => {
  const sampleTask = task('code_inspect_1', {
    runId: 'inspected-turn',
    title: '重构登录状态',
    status: 'running',
    worktree: { branch: 'feat/auth-refresh' },
    pendingQuestions: 1,
  })
  const full = formatCodeSessionInspection({
    task: sampleTask,
    project,
    part: 'recent_turns',
    messages: [
      { id: 'm1', role: 'user', text: '把 token 刷新逻辑抽出来', createdAt: updatedAt },
      { id: 'm2', role: 'assistant', text: '已完成 AuthRefresh 抽离并补了单测。', createdAt: updatedAt },
    ],
    files: [{ path: 'src/auth.ts', add: 42, del: 10 }],
    externalOnly: false,
  })
  expect(full.branch).toBe('feat/auth-refresh')
  expect(full.runId).toBe('inspected-turn')
  expect(full.changes?.paths).toEqual(['src/auth.ts'])
  expect(full.turns).toHaveLength(2)
  expect(full.externalClamped).toBeUndefined()

  const external = formatCodeSessionInspection({
    task: sampleTask,
    project,
    part: 'recent_turns',
    messages: [
      { id: 'm1', role: 'user', text: '把 token 刷新逻辑抽出来', createdAt: updatedAt },
      { id: 'm2', role: 'assistant', text: '已完成 AuthRefresh 抽离并补了单测。', createdAt: updatedAt },
    ],
    files: [{ path: 'src/auth.ts', add: 42, del: 10 }],
    externalOnly: true,
  })
  expect(external.externalClamped).toBe(true)
  expect(external).not.toHaveProperty('runId')
  expect(external.part).toBe('summary')
  expect(external.turns).toBeUndefined()
  expect(external.changes).toEqual({ files: 1, add: 42, del: 10, paths: [] })
  expect(external.summary).toContain('AuthRefresh')
})

test('Personal Agent direct chat, Agent Chat Room, and opt-in external channel can inspect Code sessions under strict scope gates', async () => {
  let bridge: PluginAgentBridge | undefined
  let codeSessionId = ''
  const seenToolNames: Record<string, string[]> = {}
  let excerptContext = ''
  const provider: ModelProvider = {
    id: 'code-bridge-fixture',
    name: 'Code Bridge Fixture',
    model: 'local',
    async *stream(input) {
      const prompt = input.messages.findLast(m => m.role === 'user')?.content ?? ''
      const names = (input.tools ?? []).map(t => t.name)
      const toolResults = input.messages.filter(m => m.role === 'tool')
      if (prompt.trim() === '创建代码样本') {
        yield { type: 'text', text: '已重构会话缓存模块，等待验收。' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (prompt.includes('核对精确来源') && input.messages.at(-1)?.role === 'user') {
        yield {
          type: 'tool-call',
          call: { id: 'pinned_read', name: CODE_SESSION_INSPECT_TOOL_NAME, arguments: { sessionId: codeSessionId, part: 'recent_turns' } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (prompt.includes('仅评审摘录')) {
        seenToolNames.excerpt = names
        excerptContext = JSON.stringify(input.messages)
        yield { type: 'text', text: '已评审共享文字。' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (toolResults.length === 0) {
        if (prompt.includes('直聊检查')) {
          seenToolNames.direct = names
          yield {
            type: 'tool-call',
            call: {
              id: 'call_direct_inspect',
              name: CODE_SESSION_INSPECT_TOOL_NAME,
              arguments: { sessionId: codeSessionId, part: 'recent_turns' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (prompt.includes('房间检查')) {
          seenToolNames.room = names
          yield {
            type: 'tool-call',
            call: {
              id: 'call_room_inspect',
              name: CODE_SESSION_INSPECT_TOOL_NAME,
              arguments: { sessionId: codeSessionId, part: 'summary' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (prompt.includes('外部默认拒绝')) {
          seenToolNames.externalDenied = names
          yield { type: 'text', text: '无权限读取' }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        if (prompt.includes('外部开启查询')) {
          seenToolNames.externalAllowed = names
          yield {
            type: 'tool-call',
            call: {
              id: 'call_ext_inspect',
              name: CODE_SESSION_INSPECT_TOOL_NAME,
              arguments: { sessionId: codeSessionId, part: 'recent_turns' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
      }
      const lastResult = toolResults.at(-1)?.content ?? ''
      yield { type: 'text', text: `结果：${lastResult}` }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'lark-bridge-fixture',
        name: '飞书测试',
        version: '1',
        description: '',
        activate(context) {
          context.registerProvider(provider)
          bridge = context.agents
        },
      },
    ],
  })
  try {
    const desktop = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const waitIdle = async (sessionId: string) => {
      let detail!: TaskDetail
      await expect
        .poll(
          async () => {
            detail = await desktop.json<TaskDetail>(`tasks/${sessionId}`)
            return detail.summary.status
          },
          { timeout: 10_000 },
        )
        .toBe('idle')
      return detail
    }

    // 1. Create an eligible Code session in the default workspace.
    const createdCode = await desktop.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        prompt: '创建代码样本',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: provider.id, model: provider.model },
      },
    })
    codeSessionId = createdCode.sessionId
    await waitIdle(codeSessionId)

    // 2. Create a Personal Agent (external project read OFF by default).
    const agent = await desktop.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '进展官',
        persona: { style: 'concise', response: 'evidence' },
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId: provider.id, model: provider.model },
        skills: [],
      },
    })

    await desktop.json('custom-agents/' + agent.id + '/memories', {
      method: 'POST',
      body: { requestId: randomUUID(), content: 'private-only-reminder' },
    })
    // 3. Direct chat can call inspect_code_session(recent_turns) and see full turns.
    const directStart = await desktop.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        customAgentId: agent.id,
        prompt: '直聊检查',
      },
    })
    const directDone = await waitIdle(directStart.sessionId)
    expect(seenToolNames.direct).toContain(PROJECT_SESSIONS_TOOL_NAME)
    expect(seenToolNames.direct).toContain(CODE_SESSION_INSPECT_TOOL_NAME)
    const directReply = directDone.messages.findLast(m => m.role === 'assistant')?.text ?? ''
    expect(directReply).toContain('重构会话缓存模块')
    expect(directReply).toContain('"part":"recent_turns"')

    // Two runs can share a timestamp. Only the turn selected in the user's chip can supply this reply.
    const pinned = (await waitIdle(codeSessionId)).summary
    const chip = sessionSourceMarker(
      { sessionId: codeSessionId, projectId: 'default', part: 'recent_turns', runId: 'superseded', updatedAt: pinned.updatedAt },
      '核对精确来源',
    )
    expect(chip).toBeTruthy()
    await desktop.json('tasks/' + directStart.sessionId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: chip } })
    const denied = await waitIdle(directStart.sessionId)
    const messages = denied.messages.slice(denied.messages.findLastIndex(m => m.role === 'user'))
    expect(messages.some(m => m.toolName === CODE_SESSION_INSPECT_TOOL_NAME)).toBe(true)
    expect(messages.some(m => m.role === 'tool' && m.state === 'completed')).toBe(false)
    expect(messages.map(m => m.text).join(' ')).not.toContain('重构会话缓存模块')

    // 4. Agent Chat Room member can ALSO call inspect_code_session on local Code sessions!
    const roomCreated = await desktop.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        title: '代码进展室',
        memberIds: [agent.id],
      },
    })
    const roomId = roomCreated.room.room.id
    await desktop.json(`agent-rooms/${roomId}/messages`, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        text: '@进展官 房间检查',
        sessionRefs: [codeSessionId],
      },
    })
    let roomDetail!: AgentRoomDetail
    await expect
      .poll(
        async () => {
          roomDetail = await desktop.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
          const reply = roomDetail.messages.find(m => m.author.kind === 'agent' && m.status === 'completed')
          return reply?.text ?? ''
        },
        { timeout: 10_000 },
      )
      .toContain('重构会话缓存模块')
    expect(seenToolNames.room).toContain(PROJECT_SESSIONS_TOOL_NAME)
    expect(seenToolNames.room).toContain(CODE_SESSION_INSPECT_TOOL_NAME)

    // An excerpt is a narrower grant, even on an existing room session that could perform lookups last turn.
    const excerptRequest = randomUUID()
    await desktop.json('agent-rooms/' + roomId + '/messages', {
      method: 'POST',
      body: {
        requestId: excerptRequest,
        text: '仅评审摘录',
        plan: { mode: 'single', responders: [agent.id], audience: [agent.id], workspaceId: null, excerptOnly: true },
      },
    })
    await expect
      .poll(
        async () => {
          const detail = await desktop.json<AgentRoomDetail>('agent-rooms/' + roomId)
          const question = detail.messages.find(m => m.requestId === excerptRequest)
          return detail.messages.find(m => m.author.kind === 'agent' && m.triggerMessageId === question?.id)?.text
        },
        { timeout: 10000 },
      )
      .toContain('已评审共享文字')
    expect(seenToolNames.excerpt).not.toContain(PROJECT_SESSIONS_TOOL_NAME)
    expect(seenToolNames.excerpt).not.toContain(CODE_SESSION_INSPECT_TOOL_NAME)
    expect(seenToolNames.excerpt).not.toContain(ROOM_ENTER_WORKTREE_TOOL_NAME)
    for (const name of ['recall_memory', 'search_own_chat', 'use_personal_skill']) expect(seenToolNames.excerpt).not.toContain(name)
    expect(excerptContext).not.toContain('private-only-reminder')
    expect(excerptContext).toContain('先区分已经验证的结果')

    // Starting with a shared excerpt must not inherit the member's personal identity, memories or private tools.
    const secondRoom = await desktop.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '只看本次分享', memberIds: [agent.id] },
    })
    const reviewRoomId = secondRoom.room.room.id
    excerptContext = ''
    await desktop.json('agent-rooms/' + reviewRoomId + '/messages', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        text: '仅评审摘录，先确认哪些信息缺失',
        plan: { mode: 'single', responders: [agent.id], audience: [agent.id], workspaceId: null, excerptOnly: true },
      },
    })
    await expect
      .poll(
        async () => {
          const detail = await desktop.json<AgentRoomDetail>('agent-rooms/' + reviewRoomId)
          return detail.messages.find(m => m.author.kind === 'agent' && m.status === 'completed')?.text
        },
        { timeout: 10000 },
      )
      .toContain('已评审共享文字')
    expect(excerptContext).toContain('先区分已经验证的结果')
    expect(excerptContext).not.toContain('private-only-reminder')
    expect(excerptContext).not.toContain('代码进展室')
    for (const name of [
      'recall_memory',
      'search_own_chat',
      'use_personal_skill',
      PROJECT_SESSIONS_TOOL_NAME,
      CODE_SESSION_INSPECT_TOOL_NAME,
      ROOM_ENTER_WORKTREE_TOOL_NAME,
    ])
      expect(seenToolNames.excerpt).not.toContain(name)

    // 5. External trigger is DENIED project-session tools by default (canReadProjectSessionsExternally off).
    const extDenied = await bridge!.trigger({
      requestId: randomUUID(),
      threadKey: 'lark-denied',
      agentId: agent.id,
      title: '飞书默认拒绝',
      prompt: '外部默认拒绝',
    })
    await waitIdle(extDenied.sessionId)
    expect(seenToolNames.externalDenied).not.toContain(PROJECT_SESSIONS_TOOL_NAME)
    expect(seenToolNames.externalDenied).not.toContain(CODE_SESSION_INSPECT_TOOL_NAME)

    // 6. Once owner explicitly turns on canReadProjectSessionsExternally, external trigger gets safe clamped summary-only inspection!
    const patched = await desktop.json<CustomAgent>(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: {
        requestId: randomUUID(),
        baseRevision: agent.revision,
        canReadProjectSessionsExternally: true,
      },
    })
    expect(patched.canReadProjectSessionsExternally).toBe(true)
    const extAllowed = await bridge!.trigger({
      requestId: randomUUID(),
      threadKey: 'lark-allowed',
      agentId: agent.id,
      title: '飞书开启查询',
      prompt: '外部开启查询',
    })
    const extDone = await waitIdle(extAllowed.sessionId)
    expect(seenToolNames.externalAllowed).toContain(PROJECT_SESSIONS_TOOL_NAME)
    expect(seenToolNames.externalAllowed).toContain(CODE_SESSION_INSPECT_TOOL_NAME)
    const extReply = extDone.messages.findLast(m => m.role === 'assistant')?.text ?? ''
    expect(extReply).toContain('"externalClamped":true')
    expect(extReply).toContain('"part":"summary"')
    expect(extReply).not.toContain('"turns":')
    expect(extReply).toContain('重构会话缓存模块')
  } finally {
    await host.close()
  }
})
