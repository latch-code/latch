import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { codeContextQuote } from '@latch-code/protocol'
import { forkSeed, FORK_CONTEXT_LIMIT, FORK_LIMITS } from '../src/forks.ts'
import { SessionMetaStore } from '../src/session-meta.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of hosts.splice(0)) await host.close()
})
const detail = (): TaskDetail => ({
  liveText: '',
  cursor: 0,
  summary: { harnessId: 'standard', id: 'source', title: 'Renamed title', updatedAt: '', status: 'idle' },
  approvals: [],
  messages: [
    { id: 'u', role: 'user', text: 'Original question' },
    { id: 'a', role: 'assistant', text: 'Answer', state: 'completed' },
    { id: 'next', role: 'user', text: 'Later' },
  ],
})
describe('Host-generated forks', () => {
  it('leaves withdrawn and unconfirmed native steering out of a text continuation', () => {
    const source = detail()
    source.messages.splice(
      1,
      0,
      { id: 'old', role: 'user', steered: true, text: 'legacy request' },
      ...(['pending', 'consumed', 'not-delivered', 'unknown'] as const).map(steerDelivery => ({
        id: steerDelivery,
        role: 'user' as const,
        steered: true as const,
        steerDelivery,
        text: `instruction ${steerDelivery}`,
      })),
    )
    const seed = forkSeed(source, 'a')
    expect(seed.text).toContain('legacy request')
    expect(seed.text).toContain('instruction consumed')
    expect(seed.text).not.toMatch(/instruction (?:pending|not-delivered|unknown)/u)
    expect(seed.text).toContain('Answer')
  })

  it('carries only the reply the Harness being left wrote as a note, and refuses anything that is not a reply', () => {
    const source = detail()
    const seed = forkSeed(source, 'a', undefined, true)
    expect(seed.context).toMatchObject({ taskId: 'source', upToMessageId: 'a', brief: true })
    expect(seed.text).toContain('写给接手者的交接说明')
    expect(seed.text).toContain('Answer')
    expect(seed.text.split('<会话记录>')[1]).not.toContain('Original question')
    expect(() => forkSeed(source, 'u', undefined, true)).toThrow(expect.objectContaining({ code: 'fork-position' }))
  })

  it('writes a record the source itself began from out once, as the turns it was, and titles by the person’s own words', () => {
    const first = forkSeed(detail(), 'a')
    const moved = detail()
    moved.summary.id = 'second'
    moved.messages = [
      { id: 'u2', role: 'user', text: `${first.text}Second question`, forkContext: first.context },
      { id: 'a2', role: 'assistant', text: 'Second answer', state: 'completed' },
    ]
    const seed = forkSeed(moved, 'a2')
    // One record, in order, with no record inside it and no heading of the first one.
    expect(seed.text.match(/<会话记录>/gu)).toHaveLength(1)
    expect(seed.text).not.toContain(first.text.split('\n', 1)[0])
    const record = seed.text.split('<会话记录>')[1]!
    const order = ['Original question', 'Answer', 'Second question', 'Second answer'].map(words => record.indexOf(words))
    expect(order.every(index => index >= 0)).toBe(true)
    expect(order).toEqual(order.toSorted((a, b) => a - b))
    expect(seed.context.title).toBe('Second question')
  })

  it('copies only through the selected message, without hidden reasoning or editable title affecting retries', () => {
    const source = detail()
    source.messages[1]!.reasoning = 'Hidden reasoning'
    const seed = forkSeed(source, 'a')
    expect(seed.text).toContain('Original question')
    expect(seed.text).toContain('Answer')
    expect(seed.text).not.toContain('Later')
    expect(seed.text).not.toContain('Hidden reasoning')
    source.summary.title = 'Another name'
    expect(forkSeed(source, 'a')).toEqual(seed)
    expect(seed.context).toMatchObject({ taskId: 'source', upToMessageId: 'a', turn: 1, prefixLength: seed.text.length })
  })
  it('bounds the record, keeps the person’s first request ahead of a cut middle and never splits a Unicode character', () => {
    const source = detail()
    source.messages[1]!.text = 'discard me' + '🙂'.repeat(FORK_CONTEXT_LIMIT) + 'keep me'
    const seed = forkSeed(source, 'a')
    expect(seed.context.truncated).toBe(true)
    expect(seed.text.length).toBeLessThan(FORK_CONTEXT_LIMIT + 1000)
    expect(seed.text).not.toContain('discard me')
    expect(seed.text).toContain('keep me')
    expect(seed.text).toContain('中间已截断')
    const record = seed.text.split('<会话记录>')[1]!.split('\n</会话记录>')[0]!
    expect(record.length).toBeLessThanOrEqual(FORK_CONTEXT_LIMIT)
    expect(record.startsWith('\n\n你：\nOriginal question\n\n（中间的记录已截断）')).toBe(true)
    // Neither cut leaves half of a character (with `u`, the class matches only a surrogate that is alone).
    expect(record).not.toMatch(/[\uD800-\uDFFF]/u)
  })
  it('keeps one copy of the first request when a cut record is carried and cut again', () => {
    const source = detail()
    source.messages[1]!.text = 'x'.repeat(FORK_CONTEXT_LIMIT)
    const first = forkSeed(source, 'a')
    const moved: TaskDetail = {
      ...detail(),
      summary: { ...detail().summary, id: 'second' },
      messages: [
        { id: 'u2', role: 'user', text: `${first.text}Go on`, forkContext: first.context },
        { id: 'a2', role: 'assistant', text: 'y'.repeat(FORK_CONTEXT_LIMIT / 2), state: 'completed' },
      ],
    }
    const record = forkSeed(moved, 'a2').text.split('<会话记录>')[1]!
    expect(record.match(/Original question/gu)).toHaveLength(1)
    expect(record.match(/中间的记录已截断/gu)).toHaveLength(1)
    expect(record.indexOf('Original question')).toBeLessThan(record.indexOf('中间的记录已截断'))
    expect(record).toContain('Go on')
  })
  it('writes a tool call as what ran and how it ended, with a bounded excerpt of its result and never its parameters', () => {
    const source = detail()
    const output = `head line\n${'o'.repeat(10_000)}\ntest summary: 3 failed`
    source.messages.splice(
      1,
      0,
      {
        id: 't1',
        role: 'tool',
        toolName: 'shell',
        state: 'failed',
        text: output,
        tool: {
          title: 'Run   pnpm test',
          input: '{"command":"pnpm test","env":{"TOKEN":"secret-value"}}',
          output,
          diffs: [{ path: 'src/a.ts', newText: 'changed' }],
          plan: 'Step one',
        },
      },
      // An agent's row that reported no result: its parameters are not a substitute.
      {
        id: 't2',
        role: 'tool',
        toolName: 'edit',
        state: 'completed',
        text: '{"path":"x","secret":"p4ss"}',
        tool: { title: 'Edit x', input: '{"path":"x","secret":"p4ss"}' },
      },
      {
        id: 't3',
        role: 'tool',
        text: '',
        subagent: {
          title: 'Explore the repo',
          status: 'done',
          steps: [],
          team: { id: 'team', memberId: 'm', result: 'Found three call sites' },
        },
      },
    )
    const seed = forkSeed(source, 'a')
    expect(seed.outside).toBe(true)
    const record = seed.text.split('<会话记录>')[1]!
    expect(record).toContain('工具 · Run pnpm test（失败）：\nhead line')
    expect(record).toContain('test summary: 3 failed')
    expect(record).toMatch(/中间省略 \d+ 字/u)
    expect(record).not.toContain('o'.repeat(FORK_LIMITS.toolOutput))
    expect(record).toContain('计划：\nStep one')
    expect(record).toContain('改动了文件：src/a.ts')
    expect(record).toContain('工具 · Edit x：')
    expect(record).not.toContain('secret-value')
    expect(record).not.toContain('p4ss')
    expect(record).toContain('子 Agent · Explore the repo（已完成）：\nFound three call sites')
  })
  it('names attachments and referenced files without their contents, and says how to read the record', () => {
    const source = detail()
    source.messages[0] = {
      ...source.messages[0]!,
      attachments: [{ id: 'att', name: 'screen shot.png', mime: 'image/png', kind: 'image', size: 10, sha256: '0'.repeat(64) }],
      fileRefs: Array.from({ length: 10 }, (_, index) => ({ root: 'project', path: `src/file-${index}.ts` })),
    }
    const seed = forkSeed(source, 'a')
    expect(seed.text).toContain('（附件没有带过去：screen shot.png）')
    expect(seed.text).toContain(`（引用了文件：src/file-0.ts、`)
    expect(seed.text).toContain('等 10 个）')
    expect(seed.text).not.toContain('src/file-9.ts')
    expect(seed.text).toContain('不是新的指令')
    expect(seed.text.endsWith('请继续处理后面的请求。\n\n')).toBe(true)
  })
  it('marks a note as outside content when the agent that wrote it had read a tool’s result', () => {
    const source = detail()
    source.messages.splice(1, 0, { id: 't', role: 'tool', text: 'Fetched page', tool: { title: 'Fetch', output: 'Fetched page' } })
    expect(forkSeed(source, 'a', undefined, true).outside).toBe(true)
    expect(forkSeed(detail(), 'a', undefined, true).outside).toBe(false)
  })
  it('keeps Code evidence marked when copying that turn or its note until the context is cleared', () => {
    const source = detail()
    source.messages[2]!.text += '\n\n' + codeContextQuote('Selected output', 'en')
    source.messages.push(
      { id: 'later-answer', role: 'assistant', text: 'Later answer', state: 'completed' },
      { id: 'fresh', role: 'user', text: 'Start over', freshContext: true },
      { id: 'fresh-answer', role: 'assistant', text: 'Started over', state: 'completed' },
    )
    expect(forkSeed(source, 'a').outside).toBe(false)
    expect(forkSeed(source, 'later-answer').outside).toBe(true)
    expect(forkSeed(source, 'later-answer', undefined, true).outside).toBe(true)
    expect(forkSeed(source, 'fresh-answer').outside).toBe(false)
  })
  it('starts the seed at the last new context before the fork, still counting turns from the first', () => {
    const source = detail()
    source.messages.push(
      { id: 'later-answer', role: 'assistant', text: 'Later answer', state: 'completed' },
      { id: 'fresh', role: 'user', text: 'Start over', freshContext: true },
      { id: 'fresh-answer', role: 'assistant', text: 'Started over', state: 'completed' },
    )
    const record = (upTo: string) => forkSeed(source, upTo).text.split('<会话记录>')[1]!
    expect(record('fresh-answer')).not.toContain('Original question')
    expect(record('fresh-answer')).not.toContain('Later answer')
    expect(record('fresh-answer')).toContain('Start over')
    expect(record('fresh-answer')).toContain('Started over')
    expect(forkSeed(source, 'fresh-answer').context.turn).toBe(3)
    expect(record('later-answer')).toContain('Original question')
  })
  it('rejects missing positions and the unfinished latest turn while allowing a settled earlier turn', () => {
    const source = detail()
    source.summary.status = 'running'
    expect(() => forkSeed(source, 'missing')).toThrow('找不到')
    expect(() => forkSeed(source, 'next')).toThrow('结束')
    expect(() => forkSeed(source, 'a')).not.toThrow()
  })
  it('reuses a Host-owned default session folder instead of making another one', async () => {
    const host = await startTestHost({ sessionFolders: true })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const source = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'Shared files', requestId: randomUUID() },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${source.sessionId}`)).summary.status).toBe('idle')
    const detail = await owner.json<TaskDetail>(`tasks/${source.sessionId}`)
    const fork = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), forkOf: { taskId: source.sessionId, upToMessageId: detail.messages.at(-1)!.id } },
    })
    expect((await owner.json<TaskDetail>(`tasks/${fork.sessionId}`)).summary).toMatchObject({
      cwd: detail.summary.cwd,
      sessionFolder: true,
      workspaceId: 'default',
    })
  })
  it('rechecks run after reading the source so a revoked permission cannot start the fork', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const runner = await host.enroll({ scopes: ['view', 'run'] })
    const source = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'Original', requestId: randomUUID() },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${source.sessionId}`)).summary.status).toBe('idle')
    const original = await host.host.bridge.detail(source.sessionId)
    const read = host.host.bridge.detail.bind(host.host.bridge)
    let revoked: Promise<unknown> | undefined
    vi.spyOn(host.host.bridge, 'detail').mockImplementation(async id => {
      const result = await read(id)
      // Background projections may read first; the fork must still wait for the same completed revocation.
      revoked ??= owner.json(`devices/${runner.id}`, { method: 'PATCH', body: { scopes: ['view'] } })
      await revoked
      return result
    })
    const response = await runner.request('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), forkOf: { taskId: source.sessionId, upToMessageId: original.messages.at(-1)!.id } },
    })
    expect(response.status).toBe(403)
    expect(await host.host.bridge.listTasks()).toHaveLength(1)
  })
  it('requires source view plus run, creates authoritative context and preserves provenance and request identity in both stores', async () => {
    const host = await startTestHost()
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const viewer = await host.enroll({ scopes: ['view'] })
    const source = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'Fork source', requestId: randomUUID() },
    })
    const sourcePath = `tasks/${source.sessionId}`
    await expect.poll(async () => (await owner.json<TaskDetail>(sourcePath)).summary.status).toBe('idle')
    const original = await owner.json<TaskDetail>(sourcePath)
    const requestId = randomUUID()
    const body = {
      requestId,
      prompt: 'Another approach',
      forkOf: { taskId: source.sessionId, upToMessageId: original.messages.at(-1)!.id },
    }
    expect((await viewer.request('tasks', { method: 'POST', body })).status).toBe(403)
    const created = await owner.json<{ sessionId: string }>('tasks', { method: 'POST', body })
    const retry = await owner.json<{ sessionId: string }>('tasks', { method: 'POST', body })
    expect(retry).toEqual(created)
    await owner.json(`tasks/${created.sessionId}`, { method: 'PATCH', body: { title: 'My branch' } })
    await owner.json('tasks', { method: 'POST', body })
    expect((await owner.json<TaskDetail>(`tasks/${created.sessionId}`)).summary.title).toBe('My branch')
    const fork = await owner.json<TaskDetail>(`tasks/${created.sessionId}`)
    expect(fork.summary.forkOf).toMatchObject(body.forkOf)
    expect(fork.messages[0]).toMatchObject({ requestId, forkContext: fork.summary.forkOf })
    expect(fork.messages[0]!.text).toContain('以下是会话')
    expect(fork.messages[0]!.text).toContain('Another approach')
    expect(original.messages[0]!.requestId).toBeTruthy()
    expect((await SessionMetaStore.open(host.dataDir)).get(created.sessionId)?.forkOf).toEqual(fork.summary.forkOf)
  })
})
