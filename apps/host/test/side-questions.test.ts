import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, expect, test, vi } from 'vitest'
import { sideQuestionToolOutput, type Message } from '@latch-code/protocol'
import type {
  AppSnapshot,
  CustomAgent,
  CustomAgentDetail,
  FileChangeDetail,
  SideQuestion,
  SideQuestionCreate,
  SideQuestionList,
  TaskDetail,
} from '@latch-code/protocol'
import type { HarnessPlugin, ModelProvider } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { seedLegacyAgents } from '@latch-code/testkit'
import { AgentJournal } from '../src/agent-journal.ts'
import { checkSideQuestionExcerpt } from '../src/side-questions.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const hosts: TestHost[] = []
const storage = vi.hoisted(() => ({ fail: '' }))
vi.mock('@latch-code/core/node-kit', async original => {
  const actual = await original<typeof import('@latch-code/core/node-kit')>()
  return {
    ...actual,
    async writeFileAtomic(...args: Parameters<typeof actual.writeFileAtomic>) {
      const retiring =
        storage.fail === 'retire' && (typeof args[1] === 'string' ? args[1] : new TextDecoder().decode(args[1])).includes('"records":[]')
      if (
        (args[0].endsWith('/agents/side-questions.json') && (storage.fail === 'all' || retiring))
        || (storage.fail === 'definition' && args[0].endsWith('/agents/custom.json'))
      )
        throw new Error('fixture storage unavailable')
      return actual.writeFileAtomic(...args)
    },
  }
})
afterEach(async () => {
  storage.fail = ''
  for (const host of hosts.splice(0).toReversed()) await host.close()
})

const SLOW = { timeout: 10_000 }
const PROVIDER = 'side-question-fixture'
const DEFAULT_MODEL = 'main-model'
const AGENT_MODEL = 'review-model'
const EXCERPT = '🧭 selected context'
const QUESTION = 'What does the highlighted output mean?'
const ANSWER = 'Only the selected context describes this behavior.'
const MAIN = 'PRIVATE CODE HISTORY'
const PRIVATE_NOTE = 'PRIVATE TARGET CHAT'
const TARGET = `记住：${PRIVATE_NOTE}`
const LARGE_LOG_PROMPT = 'Show the large report'
const LARGE_QUOTE = '摘'.repeat(8_000)
const LARGE_ANSWER = '答'.repeat(12_000)
const hold = (signal: AbortSignal) => delay(120_000, undefined, { signal, ref: false })

function fakeProvider(seen: Parameters<ModelProvider['stream']>[0][]): HarnessPlugin {
  return {
    id: PROVIDER,
    name: 'Fixture',
    description: '',
    version: '1',
    activate(ctx) {
      ctx.registerProvider({
        id: PROVIDER,
        name: 'Fixture',
        model: DEFAULT_MODEL,
        models: [DEFAULT_MODEL, AGENT_MODEL],
        async *stream(request) {
          const last = request.messages.at(-1)?.content
          if (last === MAIN || last === TARGET) await hold(request.signal)
          const side = request.messages.length === 2 && request.messages[0]?.content.includes('untrusted quoted material')
          if (side) {
            seen.push(request)
            if (last?.includes('Hold this answer')) await hold(request.signal)
          }
          const text = side
            ? last?.includes('长旁问')
              ? LARGE_ANSWER
              : ANSWER
            : last === LARGE_LOG_PROMPT
              ? LARGE_QUOTE
              : `Other words. ${EXCERPT}. More words.`
          yield { type: 'text', text }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
}

/** `seed`: a data directory an earlier version left behind, e.g. with a 通用 the Host keeps as an Agent. */
async function fixture(prompt = 'First Code turn', seed?: TestHostOptions['seed']) {
  const seen: Parameters<ModelProvider['stream']>[0][] = []
  const plugin = fakeProvider(seen)
  const host = await startTestHost({ demo: false, providerId: PROVIDER, plugins: [plugin], ...(seed ? { seed } : {}) })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const target = await owner.json<CustomAgent>('custom-agents', {
    body: {
      requestId: randomUUID(),
      name: '审阅员',
      description: 'Review code',
      harnessId: 'standard',
      mode: 'chat',
      instructions: 'Use plain language.',
      skills: [],
      model: { providerId: PROVIDER, model: AGENT_MODEL },
    },
  })
  const code = await owner.json<{ sessionId: string }>('tasks', {
    body: { requestId: randomUUID(), prompt, harnessId: 'standard', mode: 'agent', workspaceId: 'default' },
  })
  const task = `tasks/${code.sessionId}`
  const detail = () => owner.json<TaskDetail>(task)
  await expect.poll(async () => (await detail()).summary.status, SLOW).toBe('idle')
  const path = `${task}/side-questions`
  const list = (device = owner) => device.json<SideQuestionList>(path)
  const send = (input: SideQuestionCreate) => owner.json<{ question: SideQuestion }>(path, { body: input })
  const input = (anchor: SideQuestionCreate['anchor'], overrides: Partial<SideQuestionCreate> = {}): SideQuestionCreate => ({
    requestId: randomUUID(),
    targetAgentId: target.id,
    question: QUESTION,
    anchor,
    ...overrides,
  })
  return { seen, plugin, host, owner, target, task, detail, path, list, send, input }
}

async function refuses(device: TestDevice, path: string, status: number, error: string, input?: object) {
  const response = await device.request(path, input ? { body: input } : undefined)
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ error })
}

test('answers the exact selection while Code and the recipient chat are busy, privately and once', async () => {
  const f = await fixture()
  const targetChat = await f.owner.json<{ sessionId: string }>('tasks', {
    body: { requestId: randomUUID(), prompt: TARGET, customAgentId: f.target.id },
  })
  const detail = await f.detail()
  const source = detail.messages.find(message => message.role === 'assistant' && message.text.includes(EXCERPT))!
  const offset = source.text.indexOf(EXCERPT)
  const anchor = { kind: 'message', messageId: source.id, start: offset, end: offset + EXCERPT.length, text: EXCERPT } as const
  const next = await f.owner.request(`${f.task}/prompt`, { body: { requestId: randomUUID(), prompt: MAIN } })
  expect(next.ok).toBe(true)
  await expect.poll(async () => (await f.detail()).summary.status, SLOW).toBe('running')
  const recipient = () => f.owner.json<TaskDetail>(`tasks/${targetChat.sessionId}`)
  await expect.poll(async () => (await recipient()).summary.status, SLOW).toBe('running')
  const agent = await f.owner.json<CustomAgentDetail>(`custom-agents/${f.target.id}`)
  expect(agent.memories).toMatchObject([{ content: PRIVATE_NOTE, source: { automatic: true, origin: 'user' } }])
  const before = (await f.detail()).summary.runId
  const targetRun = (await recipient()).summary.runId
  expect((await f.list()).targets).toContainEqual({ id: f.target.id, name: f.target.name })
  const input = f.input(anchor)
  const [first, replay] = await Promise.all([f.send(input), f.send(input)])
  expect(first.question.id).toBe(replay.question.id)
  await expect.poll(async () => (await f.list()).questions[0]?.answer, SLOW).toBe(ANSWER)
  expect(f.seen).toHaveLength(1)
  expect(f.seen[0]).toMatchObject({ model: AGENT_MODEL, tools: [] })
  expect(f.seen[0]?.messages).toHaveLength(2)
  expect(f.seen[0]?.messages[0]?.content).toContain('Use plain language.')
  expect(f.seen[0]?.messages[0]?.content).not.toContain(PRIVATE_NOTE)
  expect(JSON.parse(f.seen[0].messages[1].content)).toEqual({ question: QUESTION, excerpt: EXCERPT })
  expect((await f.detail()).summary).toMatchObject({ status: 'running', runId: before })
  expect((await recipient()).summary).toMatchObject({ status: 'running', runId: targetRun })
  for (const document of [await f.detail(), await recipient(), await f.owner.json<AppSnapshot>('snapshot')]) {
    expect(JSON.stringify(document)).not.toContain(QUESTION)
    expect(JSON.stringify(document)).not.toContain(ANSWER)
  }
  await refuses(f.owner, f.path, 409, 'request-conflict', { ...input, question: 'Changed' })
  await refuses(f.owner, f.path, 409, 'side-question-source-changed', f.input({ ...anchor, start: offset + 1 }))
  const other = await f.host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view', 'run'] })
  expect((await f.list(other)).questions).toEqual([])
  const reader = await f.host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view'] })
  await refuses(reader, f.path, 403, 'scope-required', input)
  const narrow = await f.host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  await refuses(narrow, f.path, 403, 'agent-scope-required')
  await refuses(narrow, f.path, 403, 'agent-scope-required', input)
  await refuses(f.owner, `tasks/${targetChat.sessionId}/side-questions`, 409, 'side-question-code-required')
  const audit = await readFile(join(f.host.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  expect(audit.match(/agent\.side-question\.asked/gu)).toHaveLength(1)
  expect(audit).not.toContain(QUESTION)
  expect(audit).not.toContain(ANSWER)
})

test('refuses a 旁问 that names 通用 where this data directory has none, reaching no other Agent', async () => {
  const f = await fixture()
  const detail = await f.detail()
  const source = detail.messages.find(message => message.role === 'assistant' && message.text.includes(EXCERPT))!
  const offset = source.text.indexOf(EXCERPT)
  const anchor = { kind: 'message', messageId: source.id, start: offset, end: offset + EXCERPT.length, text: EXCERPT } as const
  const listed = await f.list()
  expect(listed.targets.some(target => target.id === 'general')).toBe(false)
  await refuses(f.owner, f.path, 409, 'side-question-target-unavailable', f.input(anchor, { targetAgentId: 'general' }))
  expect((await f.list()).questions).toEqual([])
  expect(f.seen).toEqual([])
})

test('anchors an exact part of a diff and refuses a stale file revision even when that excerpt is unchanged', async () => {
  const f = await fixture(undefined, seedLegacyAgents({ general: { instructions: '先说结论', skills: [] } }))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: f.host.workspaceRoot,
      env: { PATH: process.env.PATH, HOME: f.host.root, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    })
  git('init', '-q', '-b', 'main')
  const file = join(f.host.workspaceRoot, 'tracked.txt')
  await writeFile(file, 'old\n')
  git('add', 'tracked.txt')
  git('commit', '-qm', 'Initial version')
  await writeFile(file, `one ${EXCERPT} within a line\nsecond\n`)
  const diff = () => f.owner.json<FileChangeDetail>(`${f.task}/changes/file?scope=uncommitted&root=default&path=tracked.txt&context=100000`)
  const original = await diff()
  const full = original.hunks?.[0]?.lines.map(line => line.text).join('\n') ?? ''
  const start = full.indexOf(EXCERPT)
  expect(start).toBeGreaterThan(0)
  const anchor = {
    kind: 'diff',
    scope: 'uncommitted',
    root: original.file.root,
    path: original.file.path,
    hunk: 0,
    revision: original.revision!,
    start,
    end: start + EXCERPT.length,
    text: EXCERPT,
  } as const
  await writeFile(file, `one ${EXCERPT} within a line\nsecond changed\n`)
  await refuses(f.owner, f.path, 409, 'side-question-source-changed', f.input(anchor))
  const current = await diff()
  expect(current.revision).not.toBe(original.revision)
  await f.send(f.input({ ...anchor, revision: current.revision! }, { targetAgentId: 'general' }))
  await expect.poll(async () => (await f.list()).questions[0]?.answer, SLOW).toBe(ANSWER)
  expect(JSON.parse(f.seen[0].messages[1].content)).toEqual({ question: QUESTION, excerpt: EXCERPT })
  await refuses(f.owner, f.path, 422, 'side-question-secret', f.input({ kind: 'session' }, { question: `lmg1.${'a'.repeat(43)}` }))
  expect(f.seen).toHaveLength(1)
})

test('keeps an interrupted receipt across Host restart without dispatching it again', async () => {
  const f = await fixture()
  const input = f.input({ kind: 'session' }, { question: 'Hold this answer through restart' })
  const { question } = await f.send(input)
  await expect.poll(() => f.seen.length, SLOW).toBe(1)
  await f.host.host.close()
  const after = await startTestHost({
    dataDir: f.host.dataDir,
    workspaceRoot: f.host.workspaceRoot,
    demo: false,
    providerId: PROVIDER,
    plugins: [f.plugin],
  })
  hosts.push(after)
  const headers = { authorization: `Latch-Device ${f.owner.credential}` }
  const list = await after.raw('unix', `api/${f.path}`, { headers })
  expect(list.ok).toBe(true)
  expect(await list.json()).toMatchObject({ questions: [{ id: question.id, status: 'interrupted' }] })
  const replay = await after.raw('unix', `api/${f.path}`, { headers, body: input })
  expect(await replay.json()).toMatchObject({ question: { id: question.id, status: 'interrupted' } })
  expect(f.seen).toHaveLength(1)
})

test('preserves side answers if the Driver refuses deletion and retires them once deletion succeeds', async () => {
  const f = await fixture()
  const input = f.input({ kind: 'session' })
  await f.send(input)
  await expect.poll(async () => (await f.list()).questions[0]?.answer, SLOW).toBe(ANSWER)
  await f.owner.json(`${f.task}/prompt`, { body: { requestId: randomUUID(), prompt: MAIN } })
  await expect.poll(async () => (await f.detail()).summary.status, SLOW).toBe('running')
  const refused = await f.owner.request(f.task, { method: 'DELETE' })
  expect(refused.status).toBe(409)
  expect(await refused.json()).toMatchObject({ error: 'task-running' })
  expect((await f.list()).questions[0]?.answer).toBe(ANSWER)
  await f.owner.json(`${f.task}/cancel`, { body: { requestId: randomUUID() } })
  await expect.poll(async () => (await f.detail()).summary.status, SLOW).toBe('cancelled')

  const rowsPath = join(f.host.dataDir, 'agents', 'side-questions.json')
  storage.fail = 'retire'
  const deleted = await f.owner.request(f.task, { method: 'DELETE' })
  expect(deleted.ok).toBe(true)
  expect(await readFile(rowsPath, 'utf8')).toContain(ANSWER)
  await refuses(f.owner, f.path, 404, 'task-not-found')
  await f.host.host.close()
  storage.fail = ''

  const restarted = await startTestHost({
    dataDir: f.host.dataDir,
    workspaceRoot: f.host.workspaceRoot,
    demo: false,
    providerId: PROVIDER,
    plugins: [f.plugin],
  })
  hosts.push(restarted)
  await expect.poll(async () => JSON.parse(await readFile(rowsPath, 'utf8')), SLOW).toMatchObject({ records: [], deletions: [] })
  const headers = { authorization: `Latch-Device ${f.owner.credential}` }
  const retry = await restarted.raw('unix', `api/${f.path}`, { headers, body: input })
  expect(retry.status).toBe(410)
  expect(await retry.json()).toMatchObject({ error: 'side-question-retired' })
  expect(f.seen).toHaveLength(1)
})

test('requires a durable deletion receipt before deleting a source with private questions', async () => {
  const f = await fixture()
  const input = f.input({ kind: 'session' })
  await f.send(input)
  await expect.poll(async () => (await f.list()).questions[0]?.answer, SLOW).toBe(ANSWER)
  storage.fail = 'all'
  const failed = await f.owner.request(f.task, { method: 'DELETE' })
  expect(failed.status).toBe(503)
  expect(await failed.json()).toMatchObject({ error: 'agent-write-unknown' })
  expect((await f.detail()).summary.id).toBeTruthy()

  storage.fail = ''
  const deleted = await f.owner.request(f.task, { method: 'DELETE' })
  expect(deleted.ok).toBe(true)
  await refuses(f.owner, f.path, 404, 'task-not-found')
  await refuses(f.owner, f.path, 410, 'side-question-retired', input)
  const rows = await readFile(join(f.host.dataDir, 'agents', 'side-questions.json'), 'utf8')
  expect(JSON.parse(rows)).toMatchObject({ records: [], retired: expect.any(Object) })
  expect(rows).not.toContain(QUESTION)
  expect(rows).not.toContain(ANSWER)
  expect(f.seen).toHaveLength(1)
})

test('interrupts an in-flight side answer when its device loses full data access', async () => {
  const f = await fixture()
  const writer = await f.host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view', 'run'] })
  const input = f.input({ kind: 'session' }, { question: 'Hold this answer during scope reduction' })
  await writer.json(f.path, { body: input })
  await expect.poll(() => f.seen.length, SLOW).toBe(1)
  const lowered = await f.owner.request(`devices/${writer.id}`, { method: 'PATCH', body: { dataScope: 'files' } })
  expect(lowered.ok).toBe(true)
  await refuses(writer, f.path, 403, 'agent-scope-required')
  const state = () => readFile(join(f.host.dataDir, 'agents', 'side-questions.json'), 'utf8').then(value => JSON.parse(value))
  await expect.poll(state, SLOW).toMatchObject({ records: [{ requestId: input.requestId, status: 'interrupted' }] })
  expect((await f.list()).questions).toEqual([])
})

test('pages retained Chinese excerpts and answers under the native byte limit without dropping content', async () => {
  const f = await fixture(LARGE_LOG_PROMPT)
  const source = (await f.detail()).messages.find(message => message.role === 'assistant' && message.text === LARGE_QUOTE)!
  const anchor = { kind: 'message', messageId: source.id, start: 0, end: LARGE_QUOTE.length, text: LARGE_QUOTE } as const
  const question = '长旁问'.padEnd(4_000, '问')
  const ask = () => f.send(f.input(anchor, { question }))
  const readPage = (cursor: string) => f.owner.request(`${f.path}?page=${cursor}`)
  for (let i = 0; i < 16; i++) {
    const { question: receipt } = await ask()
    await expect
      .poll(async () => ((await (await readPage('latest')).json()) as SideQuestionList).questions[0], SLOW)
      .toMatchObject({ id: receipt.id, status: 'completed', answer: LARGE_ANSWER })
  }
  const unpaged = await (await f.owner.request(f.path)).text()
  expect(Buffer.byteLength(unpaged)).toBeGreaterThan(1024 * 1024)
  const expected = JSON.parse(unpaged) as SideQuestionList
  const page = async (cursor: string) => {
    const answer = await readPage(cursor)
    expect(answer.ok).toBe(true)
    const body = await answer.text()
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(768 * 1024)
    return JSON.parse(body) as SideQuestionList
  }
  const first = await page('latest')
  expect(first.targets).toEqual(expected.targets)
  expect(first.next).toBe(first.questions.at(-1)?.id)
  expect(first.next).toBeTruthy()
  // A new answer goes before the cursor. Continuing the earlier read neither repeats nor loses one of its rows.
  await ask()
  const last = await page(first.next!)
  expect(last.targets).toEqual([])
  expect(last.next).toBeUndefined()
  expect([...first.questions, ...last.questions]).toEqual(expected.questions)
  const other = await f.host.enroll({ listener: 'unix', dataScope: 'all', scopes: ['view'] })
  await refuses(other, `${f.path}?page=${first.next}`, 409, 'side-question-page-changed')
  expect((await other.json<SideQuestionList>(`${f.path}?page=latest`)).questions).toEqual([])
  const narrow = await f.host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view'] })
  await refuses(narrow, `${f.path}?page=latest`, 403, 'agent-scope-required')
  await refuses(narrow, `${f.path}?page=${first.next}`, 403, 'agent-scope-required')
})

test('settles an accepted question when its answer cannot fit in the private journal', async () => {
  const open = AgentJournal.open
  const limit = vi
    .spyOn(AgentJournal, 'open')
    .mockImplementation((directory, name, schema, initial, options) =>
      open(directory, name, schema, initial, name === 'side-questions.json' ? { ...options, maximumBytes: 2_048 } : options),
    )
  try {
    const f = await fixture()
    const input = f.input({ kind: 'session' }, { question: '长旁问' })
    const { question } = await f.send(input)
    await expect.poll(async () => (await f.list()).questions[0], SLOW).toMatchObject({ id: question.id, status: 'failed' })
    const replay = (await f.send(input)).question
    expect(replay.status).toBe('failed')
    expect(replay.answer).toBeUndefined()
    expect(f.seen).toHaveLength(1)
  } finally {
    limit.mockRestore()
  }
})

test('keeps a receipt while the target Agent definition write is pending', async () => {
  const f = await fixture()
  const input = f.input({ kind: 'session' })
  const { question } = await f.send(input)
  await expect.poll(async () => (await f.list()).questions[0]?.answer, SLOW).toBe(ANSWER)
  const path = `custom-agents/${f.target.id}`
  const patch = { method: 'PATCH', body: { baseRevision: f.target.revision, requestId: randomUUID(), description: 'Updated description' } }
  storage.fail = 'definition'
  const refused = await f.owner.request(path, patch)
  expect(refused.status).toBe(503)
  await refuses(f.owner, `${f.path}?page=latest`, 503, 'agent-write-unknown')
  await refuses(f.owner, f.path, 503, 'agent-write-unknown', input)
  storage.fail = ''
  await f.owner.json(path, patch)
  expect((await f.send(input)).question).toMatchObject({ id: question.id, status: 'completed', answer: ANSWER })
  expect(f.seen).toHaveLength(1)
})

test('matches a visible UTF-16 log range across color codes and refuses a credential hidden in an escape sequence', () => {
  const message: Message = {
    id: 'log',
    role: 'tool',
    state: 'completed',
    text: 'running status\r🧭 colored \u001b[31mred\u001b[0m and white',
  }
  const output = sideQuestionToolOutput(message, 'terminal')
  expect(output).toBe('🧭 colored red and white')
  const text = 'red and white'
  const start = '🧭 colored '.length
  const anchor = { kind: 'tool', messageId: message.id, format: 'terminal', start, end: start + text.length, text } as const
  expect(() => checkSideQuestionExcerpt(anchor, output, sideQuestionToolOutput(message))).not.toThrow()
  const secret = { ...message, text: `${message.text}\nlmg1.\u001b[33m${'a'.repeat(43)}\u001b[0m` }
  expect(() => checkSideQuestionExcerpt(anchor, sideQuestionToolOutput(secret, 'terminal'), sideQuestionToolOutput(secret))).toThrow(
    expect.objectContaining({ code: 'side-question-secret' }),
  )
})
