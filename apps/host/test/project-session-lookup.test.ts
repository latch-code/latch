import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { mkdir, readFile } from 'node:fs/promises'
import { expect, test, vi } from 'vitest'
import {
  GENERAL_AGENT_ID,
  PROJECT_SESSIONS_TOOL_NAME,
  type CustomAgent,
  type CustomAgentList,
  type TaskDetail,
  type TaskSummary,
} from '@latch-code/protocol'
import type { ModelProvider } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, seedLegacyAgents, USED_GENERAL } from '@latch-code/testkit'
import { HarnessHub } from '../src/hub.ts'
import { parseProjectSessionLookup, selectProjectForSessionLookup, summarizeProjectSessions } from '../src/project-session-lookup.ts'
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
