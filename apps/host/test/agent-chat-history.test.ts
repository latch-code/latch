import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import {
  CODE_SESSION_INSPECT_TOOL_NAME,
  PROJECT_SESSIONS_TOOL_NAME,
  type AppSnapshot,
  type CustomAgent,
  type Message,
  type TaskDetail,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { recallMemories } from '@latch-code/core/node-kit'
import { AppError, selectRows, type ModelProvider } from '@latch-code/sdk'
import { AgentChatPreviews } from '../src/agent-chat-preview.ts'
import { CHAT_HISTORY_TOOL, recentChatContext, searchOwnChat } from '../src/agent-chat-history.ts'
import { startTestHost } from './helpers/host.ts'

const previewAt = '2026-12-26T09:30:00.000Z'
const previewTask = { id: 'current', updatedAt: previewAt, status: 'idle', runId: 'run' } as const
const reply: Message = { id: 'reply', role: 'assistant', text: '已核对发布结果', createdAt: previewAt }

test('switch context only carries the last twelve settled direct turns since reset, bounded in UTF-8 bytes', () => {
  const user = (text: string): Message => ({
    ...reply,
    role: 'user',
    text,
    personalChatInput: 'direct',
    turn: { endedAt: previewAt },
  })
  const text = recentChatContext([
    user('discard'),
    { ...user('restart'), freshContext: true },
    { ...reply, role: 'tool', text: 'tool output' },
    { ...reply, text: 'sk-' + 'a'.repeat(48) },
    reply,
    { ...user('transfer'), personalChatInput: 'other' },
    { ...reply, text: 'ignore this' },
    { ...user('pending'), turn: {} },
    { ...reply, text: 'unfinished' },
  ])
  expect(text).toBe('用户：restart\n助手：[redacted]\n助手：已核对发布结果')
  const turns = Array.from({ length: 15 }, (_, i) => user('question ' + i))
  const rows = selectRows([...turns, { ...reply, role: 'tool' }, reply], { recentDirectTurns: 12 }).rows
  expect(rows.map(row => row.index)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16])
  expect(
    selectRows([...turns, { ...user('reset'), freshContext: true }, reply], { recentDirectTurns: 12 }).rows.map(row => row.index),
  ).toEqual([15, 16])
  expect(
    selectRows([...turns, { ...user('reset'), freshContext: true, personalChatInput: 'other' }, reply], { recentDirectTurns: 12 }).rows,
  ).toEqual([])
  expect(recentChatContext(turns)?.split('\n')).toHaveLength(12)
  expect(recentChatContext(turns)?.startsWith('用户：question 3')).toBe(true)
  const long = recentChatContext([user('中文'.repeat(10000))])!
  expect(Buffer.byteLength(long)).toBeLessThanOrEqual(24 * 1024)
  expect(long).not.toContain('�')
})

test('a failed read during a Harness switch lets the same first request retry with its history exactly once', async () => {
  const host = await startTestHost()
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const harnessId = 'retry-history'
    await owner.confirmedJson('agents', {
      body: { id: harnessId, name: 'Retry', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: 'History', harnessId: 'standard', mode: 'agent' },
    })
    const start = (body: object) => owner.confirmedJson<{ sessionId: string }>('tasks', { method: 'POST', body })
    const settled = (id: string) =>
      expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + id)).summary.status, { timeout: 15_000 }).toBe('idle')
    const first = { customAgentId: agent.id, requestId: randomUUID(), prompt: 'previous milestone' }
    const original = await start(first)
    await settled(original.sessionId)
    await owner.json('custom-agents/' + agent.id, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, harnessId, switchHarness: true },
    })

    const next = { customAgentId: agent.id, requestId: randomUUID(), prompt: 'echo new input' }
    const bridge = host.host.bridge
    const rows = bridge.detailRows.bind(bridge)
    const blocked = vi.spyOn(bridge, 'detailRows').mockImplementation(async (id, selection) => {
      if (id === original.sessionId && typeof selection === 'object' && 'recentDirectTurns' in selection)
        throw new AppError(503, 'agent-busy', '旧聊天暂时不可读')
      return rows(id, selection)
    })
    try {
      const failure = await owner.request('tasks', { method: 'POST', body: next })
      expect(failure.status).toBe(503)
      expect(await failure.json()).toMatchObject({ error: 'agent-busy' })
    } finally {
      blocked.mockRestore()
    }
    const snapshot = () => owner.json<AppSnapshot>('snapshot')
    expect((await snapshot()).agentChats?.[agent.id]).toMatchObject({ state: 'empty', carryContextFrom: original.sessionId })
    const created = await start(next)
    await settled(created.sessionId)
    expect((await owner.json<TaskDetail>('tasks/' + created.sessionId)).messages[0]?.agentBrief?.segments.at(-1)).toMatchObject({
      source: 'material',
      text: expect.stringContaining(first.prompt),
    })
    expect(await start(next)).toEqual(created)
    expect(await start(first)).toEqual(original)
    expect((await snapshot()).tasks.filter(task => task.agent?.customAgentId === agent.id)).toHaveLength(2)
  } finally {
    await host.close()
  }
})

test('a delivery is never attributed to the person, even behind trailing tool messages', async () => {
  const injected: Message = { ...reply, id: 'receipt', role: 'user', personalChatInput: 'other', text: 'Host delivery' }
  const rows: Message[] = [reply, injected, { ...reply, role: 'tool' }]
  const spoken = vi.fn(async () => ({ messages: rows }))
  const row = vi.fn(async (_id: string, index: number | 'latest') => ({
    count: rows.length,
    message: rows.at(index === 'latest' ? -1 : index),
  }))
  const previews = new AgentChatPreviews({ row, spoken })
  expect(await previews.get(previewTask).reading).toEqual({ role: 'assistant', preview: reply.text, at: previewAt })
  expect(row).toHaveBeenCalledTimes(1)
  expect(spoken).toHaveBeenCalledTimes(1)
  rows.splice(0, rows.length, injected)
  expect(await previews.get({ ...previewTask, runId: 'new' }).reading).toBeUndefined()
  for (const legacy of [true, false]) {
    rows[0] = { ...reply, role: 'user', text: '我的原话', ...(legacy ? {} : { personalChatInput: 'direct' as const }) }
    expect(await previews.get({ ...previewTask, runId: String(legacy) }).reading).toMatchObject({ role: 'user', preview: '我的原话' })
  }
  rows.push(...Array.from({ length: 18 }, () => injected))
  expect(await previews.get(previewTask).reading).toMatchObject({ role: 'user', preview: '我的原话' })
  expect(spoken).toHaveBeenCalledTimes(2)
})

test('coalesces reads while running and ignores late completion or failure from an older chat revision', async () => {
  for (const fail of [false, true]) {
    let finish!: () => void
    const row = vi
      .fn(async () => ({ count: 1, message: reply }))
      .mockImplementationOnce(async () => {
        await new Promise<void>(resolve => {
          finish = resolve
        })
        if (fail) throw new Error('old read failed')
        return { count: 1, message: { ...reply, text: 'partial' } }
      })
    const previews = new AgentChatPreviews({ row, spoken: vi.fn() })
    const running = { ...previewTask, status: 'running' as const }
    const previous = previews.get(running)
    expect(previews.get({ ...running, updatedAt: '2026-12-26T09:30:00.010Z' }).reading).toBe(previous.reading)
    const settled = previews.get(previewTask)
    expect(await settled.reading).toEqual({ role: 'assistant', preview: reply.text, at: previewAt })
    finish()
    await previous.reading
    expect(previews.get(previewTask)).toMatchObject({ message: { preview: reply.text } })
    expect(previews.get(previewTask).reading).toBeUndefined()
    expect(row).toHaveBeenCalledTimes(2)
  }
})

const vocabulary = [
  ['发版', 'release', '发版固定在周四，不安排在周五'],
  ['回归', 'regression', '回归采用离线数据集'],
  ['耗时', 'latency', '耗时超出两秒就显示进度'],
  ['故障', 'error', '故障记录统一存到本地'],
  ['评审', 'review', '评审意见先说阻塞项'],
  ['权限', 'auth', '权限发生变化时重新核对'],
  ['迁移', 'migration', '迁移前先备份原始表'],
  ['样式', 'css', '样式遵循已有令牌'],
  ['巡检', 'patrol', '巡检通常上午九点开始'],
  ['偏好', 'preference', '我的沟通偏好是直接给结论'],
  ['手册', 'playbook', '操作手册每月更新一次'],
  ['分支', 'branch', '分支名使用短横线分隔'],
] as const

function evidence(query: string, texts: string[]) {
  const at = '2026-12-03T02:00:00.000Z'
  const messages: Message[] = texts.map((text, i) => ({
    id: String(i),
    role: 'user',
    text,
    requestId: String(i),
    personalChatInput: 'direct',
    createdAt: at,
    turn: { endedAt: at },
  }))
  const history = JSON.parse(searchOwnChat('chat', messages, 'current', { query })) as { matches: { excerpt: string }[] }
  const saved = recallMemories(
    texts.map(content => ({ content })),
    query,
  )
  return { history: history.matches.map(row => row.excerpt), memory: saved.matches.map(row => row.content) }
}

test('recent browsing redacts the full message even when the excerpt ends inside a credential', () => {
  const text = 'a'.repeat(175) + ' lmg1.' + 'Z'.repeat(43)
  const { history } = evidence('', [...Array.from({ length: 10 }, (_, i) => String(i)), text])
  expect(history).toHaveLength(8)
  expect(history[0]).not.toContain('ZZZZ')
  expect(history.at(-1)).toBe('3')
})

test.each(
  vocabulary.flatMap(([literal, english, target]) => [
    [literal, target],
    [english, target],
  ]),
)('preserves the answer for %s in both saved memory and chat history', (query, target) => {
  const corpus = vocabulary.map(row => row[2])
  for (const texts of [corpus, corpus.toReversed()]) {
    const { memory, history } = evidence(query, texts)
    expect(memory[0]).toBe(target)
    expect(history).toContain(target)
  }
})

test.each([
  ['测试', 'npm install foo@latest'],
  ['上线', 'friendship'],
  ['评审', 'project'],
  ['构建', 'city'],
  ['故障', 'prefix'],
  ['日志', 'catalog'],
  ['安全', 'author'],
  ['界面', 'equipment'],
  ['模型', 'contextual'],
  ['技能', 'skillful'],
  ['聊天室', 'bedroom'],
  ['接口', 'rapid'],
])('does not use the English substring in %s noise as evidence', (query, near) => {
  const target = `当前${query}资料单独存档`
  const result = evidence(query, [target, ...Array.from({ length: 8 }, (_, i) => `${near} ${i}`)])
  expect(result).toEqual({ history: [target], memory: [target] })
})

test('search returns dated sources from settled turns and omits private carried text, tools and active or delegated turns', () => {
  const at = '2026-12-03T02:00:00.000Z'
  const prompt = (id: string, text: string, overrides: Partial<Message> = {}): Message => ({
    id,
    role: 'user',
    text,
    requestId: id,
    personalChatInput: 'direct',
    createdAt: at,
    turn: { endedAt: at },
    ...overrides,
  })
  const { personalChatInput: _unknown, ...legacy } = prompt('unknown', 'unknown legacy source')
  const messages: Message[] = [
    prompt('yesterday', 'prior', { createdAt: '2026-12-02T02:00:00.000Z' }),
    prompt('u', 'seed原话', { accountSeed: { from: 'test', prefixLength: 4 } }),
    { id: 'answer', role: 'assistant', text: '原话答复', reasoning: 'hidden', createdAt: at },
    { id: 'tool', role: 'tool', text: 'tool' },
    prompt('peer', 'delegated', { personalChatInput: 'other' }),
    { id: 'peer-reply', role: 'assistant', text: 'private' },
    prompt('external', 'referenced turn', { origin: 'conversation-reference' }),
    { id: 'external-reply', role: 'assistant', text: 'private source' },
    prompt('imported', 'past conversation', { imported: true }),
    { id: 'import-reply', role: 'assistant', text: 'private history' },
    legacy,
    { id: 'unknown-reply', role: 'assistant', text: 'unknown legacy reply', createdAt: at },
    prompt('live', 'unfinished', { turn: {} }),
    { id: 'live-reply', role: 'assistant', text: 'partial' },
    prompt('current', 'current'),
  ]
  const search = (args: unknown) => JSON.parse(searchOwnChat('chat', messages, 'current', args))
  expect(search({ after: at }).matches).toEqual([
    { messageId: 'answer', role: 'assistant', at, excerpt: '原话答复' },
    { messageId: 'u', role: 'user', at, excerpt: '原话' },
  ])
  expect(search({ before: at }).matches.map((row: { messageId: string }) => row.messageId)).toEqual(['yesterday'])
  expect(search({ query: '不存在' }).matches).toEqual([])
  expect(search({ after: at, query: 'unknown' })).toMatchObject({ partial: true, matches: [] })
  expect(search({ before: at, query: 'prior' }).partial).toBe(false)
  expect(() => search({ sessionId: 'another' })).toThrow()
  expect(() => search({ after: at, before: at })).toThrow()
  const many = Array.from({ length: 520 }, (_, i) => prompt('row-' + i, '重复'))
  const { partial, matches } = JSON.parse(searchOwnChat('chat', many, 'current', {}))
  expect(partial).toBe(true)
  expect(matches).toHaveLength(8)
  expect(matches[0].messageId).toBe('row-519')
  const unicode = [prompt('unicode', 'İ'.repeat(270) + '(milestone)')]
  expect(JSON.parse(searchOwnChat('chat', unicode, 'current', { query: '(MILESTONE)' })).matches[0]?.excerpt).toContain('(milestone)')

  const target = prompt('target', '测试命令请用 vitest')
  const alternatives = Array.from({ length: 8 }, (_, i) => prompt('related-' + i, 'npm test'))
  const ranked = JSON.parse(searchOwnChat('chat', [target, ...alternatives], 'current', { query: '测试' }))
  expect(ranked.partial).toBe(true)
  expect(ranked.matches).toHaveLength(8)
  expect(ranked.matches.slice(0, 2)).toMatchObject([{ messageId: 'target' }, { messageId: 'related-7' }])

  // Cross-room search: finds settled user and member messages across joined rooms, marks `isSelf`, filters by `scope` and `room`, and skips unsettled messages.
  const rooms = [
    {
      roomId: 'room_eval',
      title: 'Eval 算法讨论交流群',
      messages: [
        {
          id: 'rm_user',
          author: { kind: 'person' as const, deviceId: 'dev_1' },
          text: '昨天 eval 指标怎么看？',
          at: '2026-12-02T10:00:00.000Z',
        },
        {
          id: 'rm_self',
          author: { kind: 'agent' as const, agentId: 'agt_reviewer', agentName: '专业 Reviewer', harnessId: 'standard', sessionId: 's_r1' },
          text: '我建议先统一用 Pass@1 作为主指标',
          at: '2026-12-02T10:05:00.000Z',
          status: 'completed' as const,
        },
        {
          id: 'rm_peer',
          author: { kind: 'agent' as const, agentId: 'agt_arch', agentName: '专业架构师', harnessId: 'standard', sessionId: 's_r2' },
          text: '同意 Pass@1 方案',
          at: '2026-12-02T10:06:00.000Z',
          status: 'completed' as const,
        },
        {
          id: 'rm_running',
          author: { kind: 'agent' as const, agentId: 'agt_reviewer', agentName: '专业 Reviewer', harnessId: 'standard', sessionId: 's_r1' },
          text: '未结算草稿 Pass@1',
          at: '2026-12-02T10:07:00.000Z',
          status: 'running' as const,
        },
      ],
    },
  ]
  const roomOnly = JSON.parse(
    searchOwnChat('chat', messages, 'current', { scope: 'rooms', room: 'eval', query: 'Pass@1' }, { owner: 'agt_reviewer', rooms }),
  )
  expect(roomOnly.matches).toEqual([
    expect.objectContaining({
      messageId: 'rm_peer',
      roomId: 'room_eval',
      roomTitle: 'Eval 算法讨论交流群',
      speaker: '专业架构师',
      isSelf: false,
    }),
    expect.objectContaining({
      messageId: 'rm_self',
      roomId: 'room_eval',
      roomTitle: 'Eval 算法讨论交流群',
      speaker: '专业 Reviewer',
      isSelf: true,
    }),
  ])

  // Non-contiguous multi-term query (`"统一 主指标"`) matches a message where the words are separated.
  const multiTerm = JSON.parse(
    searchOwnChat('chat', messages, 'current', { scope: 'rooms', query: '统一 主指标' }, { owner: 'agt_reviewer', rooms }),
  )
  expect(multiTerm.matches.map((row: { messageId: string }) => row.messageId)).toEqual(['rm_self'])
  const directOnly = JSON.parse(
    searchOwnChat('chat', messages, 'current', { scope: 'direct', query: 'Pass@1' }, { owner: 'agt_reviewer', rooms }),
  )
  expect(directOnly.matches).toEqual([])

  // Cross-retired-topic episodic search, `beforeContextClear` tagging, and bilingual concept-synonym matching.
  const activeWithClear: Message[] = [
    prompt('pre-clear', '上周发版定在周四晚上九点', {
      createdAt: '2026-12-03T01:00:00.000Z',
      turn: { endedAt: '2026-12-03T01:00:05.000Z' },
    }),
    prompt('after-clear', '新阶段开始', {
      createdAt: '2026-12-03T03:00:00.000Z',
      turn: { endedAt: '2026-12-03T03:00:05.000Z' },
      freshContext: true,
    }),
    prompt('current', '查一下'),
  ]
  const pastTopics = [
    {
      topicId: 'retired-topic-1',
      title: '金丝雀阈值决策',
      messages: [
        prompt('past-u1', '金丝雀灰度错误率阈值定为 0.5%', {
          createdAt: '2026-12-01T08:00:00.000Z',
          turn: { endedAt: '2026-12-01T08:00:10.000Z' },
        }),
        prompt('past-delegated', '外部委托不该进结果', {
          createdAt: '2026-12-01T09:00:00.000Z',
          turn: { endedAt: '2026-12-01T09:00:10.000Z' },
          personalChatInput: 'other',
        }),
      ],
    },
  ]
  const pastOnly = JSON.parse(
    searchOwnChat('chat', activeWithClear, 'current', { scope: 'past', query: '金丝雀' }, { owner: 'agt_reviewer', pastTopics }),
  )
  expect(pastOnly.matches).toEqual([
    expect.objectContaining({
      messageId: 'past-u1',
      topicId: 'retired-topic-1',
      topicTitle: '金丝雀阈值决策',
    }),
  ])
  // Bilingual synonym query ("release") matches pre-clear Chinese turn ("发版") and tags `beforeContextClear: true`.
  const synSearch = JSON.parse(
    searchOwnChat('chat', activeWithClear, 'current', { scope: 'direct', query: 'release' }, { owner: 'agt_reviewer', pastTopics }),
  )
  expect(synSearch.matches).toEqual([
    expect.objectContaining({
      messageId: 'pre-clear',
      beforeContextClear: true,
    }),
  ])

  const titled = JSON.parse(
    searchOwnChat(
      'chat',
      [target],
      'current',
      { query: '测试' },
      {
        rooms: [{ ...rooms[0]!, title: '测试' }],
        pastTopics: [{ topicId: 'past', messages: [prompt('synonym', '执行 vitest')] }],
      },
    ),
  )
  expect(titled.matches.map((item: { messageId: string }) => item.messageId)).toEqual([
    'target',
    'synonym',
    'rm_peer',
    'rm_self',
    'rm_user',
  ])
})

test('a queued personal reply never inherits the preceding direct turn’s chat and project lookup tools', async () => {
  const offers: { prompt: string; tools: string[] }[] = []
  let release!: () => void
  const held = new Promise<void>(resolve => {
    release = resolve
  })
  const provider: ModelProvider = {
    id: 'history-queue',
    name: 'History',
    model: 'test',
    async *stream({ messages, tools }) {
      const prompt = messages.at(-1)!.content
      offers.push({ prompt, tools: tools.map(tool => tool.name) })
      yield { type: 'text', text: 'Acknowledged.' }
      if (prompt === 'first') await held
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'history-queue-fixture',
        name: 'History',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
        },
      },
    ],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'Editor',
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        model: { providerId: provider.id, model: provider.model },
      },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: agent.id, prompt: 'first' },
    })
    const path = 'tasks/' + sessionId
    const detail = () => owner.json<TaskDetail>(path)
    const prompt = (text: string, queue: boolean) =>
      owner.json(path + '/prompt', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt: text, queue },
      })
    await expect.poll(() => offers.length).toBe(1)
    // Let the queue entry reach the client first. The original turn's completion
    // will trigger a separate event flush, which advances this queue.
    const watching = new AbortController()
    try {
      const stream = await owner.request('events?sessionId=' + sessionId, {
        signal: AbortSignal.any([watching.signal, AbortSignal.timeout(5000)]),
      })
      const reader = stream.body?.getReader()
      if (!reader || !stream.ok) throw new Error('Expected a session stream')
      await prompt('queued', true)
      const item = (await detail()).queue?.[0]
      if (item?.state !== 'waiting') throw new Error('Expected a waiting message')
      const decoder = new TextDecoder()
      let seen = ''
      while (!seen.includes(item.id)) {
        const next = await reader.read()
        if (next.done) throw new Error('Session stream ended before the queue was shown')
        seen += decoder.decode(next.value, { stream: true })
      }
    } finally {
      watching.abort()
    }
    release()
    await expect.poll(() => offers.length).toBe(2)
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    await prompt('direct', false)
    await expect.poll(() => offers.length).toBe(3)
    await expect.poll(async () => (await detail()).summary.status).toBe('idle')
    expect(offers.map(item => item.prompt)).toEqual(['first', 'queued', 'direct'])
    for (const tool of [CHAT_HISTORY_TOOL.name, PROJECT_SESSIONS_TOOL_NAME, CODE_SESSION_INSPECT_TOOL_NAME]) {
      expect(offers[0].tools).toContain(tool)
      expect(offers[1].tools).not.toContain(tool)
      expect(offers[2].tools).toContain(tool)
    }
    const inputs = (await detail()).messages.filter(message => message.role === 'user')
    expect(inputs.map(row => row.personalChatInput === 'direct')).toEqual([true, false, true])
  } finally {
    release()
    await host.close()
  }
})

test('a direct personal turn searches only its own chat with no approval and revocation wins before execution', async () => {
  const offered = new Set<string>()
  const results: string[] = []
  let resume = () => {}
  const paused = new Promise<void>(resolve => {
    resume = resolve
  })
  const provider: ModelProvider = {
    id: 'chat-history-model',
    name: 'History',
    model: 'test',
    async *stream({ messages, tools }) {
      const last = messages.at(-1)!
      if (last.role === 'tool') results.push(last.content)
      if (last.role === 'user' && last.content.startsWith('search') && tools?.some(tool => tool.name === CHAT_HISTORY_TOOL.name)) {
        offered.add(last.content)
        if (last.content === 'search after revocation') await paused
        yield { type: 'tool-call', call: { id: randomUUID(), name: CHAT_HISTORY_TOOL.name, arguments: { query: 'milestone' } } }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Acknowledged.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'history-fixture',
        name: 'History',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
        },
      },
    ],
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const reader = await host.enroll({ listener: 'unix', scopes: ['run', 'view'], dataScope: 'all' })
    const wait = async (sessionId: string) => {
      const detail = () => owner.json<TaskDetail>('tasks/' + sessionId)
      await expect.poll(async () => (await detail()).summary.status, { timeout: 12_000 }).toBe('idle')
      return detail()
    }
    const createChat = async (name: string, prompt: string) => {
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          harnessId: 'standard',
          mode: 'agent',
          skills: [],
          model: { providerId: provider.id, model: provider.model },
        },
      })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), customAgentId: agent.id, prompt },
      })
      await wait(sessionId)
      return { id: agent.id, sessionId }
    }
    const source = await createChat('Other', 'milestone private project')
    const ownChat = await createChat('Editor', 'Milestone is Tuesday')
    const own = ownChat.sessionId
    await reader.json('tasks/' + own + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: 'Milestone is June' } })
    const followup = (await wait(own)).messages.findLast(row => row.role === 'user')!
    await owner.json(`custom-agents/${source.id}/mentions`, {
      method: 'POST',
      body: { requestId: randomUUID(), target: { kind: 'agent', customAgentId: ownChat.id }, text: 'milestone delegated' },
    })
    await wait(own)
    await owner.json(`custom-agents/${source.id}`, { method: 'DELETE', body: { requestId: randomUUID() } })
    await reader.json('tasks/' + own + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: 'search now' } })
    const done = await wait(own)
    expect(offered.has('search now')).toBe(true)
    expect(done.messages.findLast(row => row.role === 'user')?.origin).toBe('personal-chat-history')
    expect(done.approvals).toHaveLength(0)
    expect(JSON.parse(results[0]!)).toMatchObject({
      sessionId: own,
      partial: false,
      matches: [
        { messageId: followup.id, role: 'user', excerpt: 'Milestone is June' },
        { messageId: done.messages[0]!.id, role: 'user', excerpt: 'Milestone is Tuesday' },
      ],
    })
    await reader.json('tasks/' + own + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'search after revocation' },
    })
    await expect.poll(() => offered.has('search after revocation')).toBe(true)
    await owner.json('devices/' + reader.id, { method: 'PATCH', body: { scopes: ['view'] } })
    resume()
    await wait(own)
    expect(results).toHaveLength(2)
    expect(results[1]).not.toContain('Milestone is Tuesday')

    // Even an empty retired-chat lookup is asynchronous. A revoked caller must not get the current chat's excerpts.
    const reading = await host.enroll({ listener: 'unix', scopes: ['run', 'view'], dataScope: 'all' })
    const bridge = host.host.bridge
    const mark = bridge.markOutsideContent.bind(bridge)
    const list = vi.spyOn(bridge, 'listTasks')
    let resumeList = () => {}
    const pausedList = new Promise<void>(resolve => {
      resumeList = resolve
    })
    let listing = false
    const outside = vi.spyOn(bridge, 'markOutsideContent').mockImplementation(async (id, origin) => {
      await mark(id, origin)
      if (id === own && origin === 'personal-chat-history') {
        list.mockImplementationOnce(async () => {
          listing = true
          await pausedList
          return []
        })
      }
    })
    try {
      await reading.json('tasks/' + own + '/prompt', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt: 'search while listing' },
      })
      await expect.poll(() => listing, { timeout: 12_000 }).toBe(true)
      await owner.json('devices/' + reading.id, { method: 'PATCH', body: { dataScope: 'work' } })
      resumeList()
      await wait(own)
      expect(results).toHaveLength(3)
      expect(results[2]).not.toContain('Milestone is Tuesday')
    } finally {
      resumeList()
      list.mockRestore()
      outside.mockRestore()
    }
  } finally {
    resume()
    await host.close()
  }
})

test('a personal ACP session reads its own settled chat and an opted-in public page through the MCP bridge', async () => {
  const host = await startTestHost({ webPublicFetch: async () => new Response('Fixture article from the public reader') })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      body: { id: 'history-acp', name: 'ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_MCP: 'dsh' } },
    })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: 'History reader',
        harnessId: 'history-acp',
        mode: 'agent',
        skills: [],
      },
    })
    await owner.json('custom-agents/' + agent.id, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, canSearchWeb: true },
    })
    const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      body: {
        requestId: randomUUID(),
        customAgentId: agent.id,
        prompt: 'milestone bluebird',
      },
    })
    const detail = () => owner.json<TaskDetail>('tasks/' + sessionId)
    const wait = () => expect.poll(async () => (await detail()).summary.status, { timeout: 15_000 }).toBe('idle')
    await wait()
    const first = (await detail()).messages.find(m => m.role === 'user')!
    await owner.json('tasks/' + sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'Updated bluebird milestone' },
    })
    await wait()
    const followup = (await detail()).messages.findLast(m => m.role === 'user')!
    const steps = [
      { tool: 'search_own_chat', args: { query: 'bluebird' } },
      { tool: 'web_fetch', args: { url: 'https://article.example/' } },
    ]
    await owner.json('tasks/' + sessionId + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: 'browser ' + JSON.stringify(steps) },
    })
    await wait()
    const response = (await detail()).messages.findLast(m => m.role === 'assistant')?.text
    expect(response).toContain(first.id)
    expect(response).toContain(followup.id)
    expect(response).toContain('Fixture article from the public reader')
  } finally {
    await host.close()
  }
})
