import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  type CustomAgent,
  type AppSnapshot,
  type CodeSessionInspectResult,
  type TaskDetail,
  type TaskSummary,
  type SessionFollowReceipt,
} from '@latch-code/protocol'
import { SessionFollows } from '../src/session-follows.ts'
import { startTestHost } from './helpers/host.ts'

const audit = async () => true
const followPath = 'agent-context/follows'
const inspectPath = 'agent-context/inspect'
const post = (body: unknown) => ({ method: 'POST' as const, body })
const source = (task: TaskSummary) => ({ sessionId: task.id, updatedAt: task.updatedAt, ...(task.runId ? { runId: task.runId } : {}) })

test('previews only the selected version and returns one new result to the originating Agent on this device', async () => {
  const host = await startTestHost()
  try {
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const other = await host.enroll({ listener: 'unix', dataScope: 'all' })
    const files = await host.enroll({ listener: 'loopback-tcp', dataScope: 'files', scopes: ['view', 'run'] })
    const agent = await owner.json<CustomAgent>(
      'custom-agents',
      post({ requestId: randomUUID(), name: '验收伙伴', harnessId: 'standard', mode: 'agent', instructions: '先给结论。', skills: [] }),
    )
    const start = async (customAgentId?: string) => {
      const { sessionId } = await owner.json<{ sessionId: string }>(
        'tasks',
        post({
          requestId: randomUUID(),
          prompt: '最初的状态',
          ...(customAgentId ? { customAgentId } : { harnessId: 'standard', mode: 'agent' }),
        }),
      )
      const detail = () => owner.json<TaskDetail>('tasks/' + sessionId)
      await expect.poll(async () => (await detail()).summary.status).toBe('idle')
      return (await detail()).summary
    }
    const initial = await start()
    const personal = await start(agent.id)
    const scope = { agentId: agent.id, projectId: 'default' }
    const read = { ...scope, ...source(initial), part: 'recent_turns' }
    const startInput = { op: 'start', ...scope, requestId: randomUUID(), sources: [source(initial)], events: 'result', duration: 'once' }
    expect((await files.request(inspectPath, post(read))).status).toBe(403)
    expect((await files.request(followPath, post(startInput))).status).toBe(403)
    expect((await other.request(inspectPath, post({ ...read, projectId: 'gone' }))).status).toBe(404)
    expect((await owner.request(inspectPath, post({ ...read, ...source(personal) }))).status).toBe(404)
    expect((await owner.request(followPath, post({ ...startInput, sources: [source(personal)] }))).ok).toBe(false)
    expect((await owner.request(inspectPath, post({ ...read, runId: 'previous' }))).status).toBe(409)
    const preview = await owner.json<CodeSessionInspectResult>(inspectPath, post(read))
    expect(preview.sessionId).toBe(initial.id)
    expect(preview.runId).toBeTruthy()
    expect(preview.runId).toBe(initial.runId)
    expect(preview.turns?.[0]?.text).toBe('最初的状态')
    expect(preview.changes).toBeUndefined()
    const remote = await host.enroll({ listener: 'loopback-tcp', dataScope: 'all', scopes: ['view', 'run'] })
    const remoteGrant = { ...startInput, requestId: randomUUID(), duration: 'manual' }
    const remoteReceipt = await remote.json<SessionFollowReceipt>(followPath, post(remoteGrant))
    expect((await remote.json<AppSnapshot>('snapshot')).sessionFollows?.[0]?.id).toBe(remoteReceipt.id)
    await owner.json('devices/' + remote.id, { method: 'PATCH', body: { dataScope: 'files' } })
    expect((await remote.request(inspectPath, post(read))).status).toBe(403)
    await owner.confirmedJson('devices/' + remote.id, { method: 'PATCH', body: { dataScope: 'all' } })
    expect((await remote.json<AppSnapshot>('snapshot')).sessionFollows).toBeUndefined()
    // Recovery of the original receipt cannot re-authorize a follow after a scope change.
    expect(await remote.json(followPath, post(remoteGrant))).toEqual(remoteReceipt)
    expect((await remote.json<AppSnapshot>('snapshot')).sessionFollows).toBeUndefined()
    const created = await owner.json<SessionFollowReceipt>(followPath, post(startInput))
    const lookup = { kind: 'follow', requestId: startInput.requestId }
    const check = 'agent-context/receipt'
    expect(await owner.json(check, post(lookup))).toEqual({ ...lookup, recorded: true })
    expect(await other.json(check, post(lookup))).toEqual({ ...lookup, recorded: false })
    expect((await files.request(check, post(lookup))).status).toBe(403)
    expect((await owner.request(check, post({ ...lookup, text: 'unexpected' }))).status).toBe(400)
    expect((await owner.request(check, post({ ...lookup, deviceId: other.id }))).status).toBe(400)
    const snapshot = () => owner.json<AppSnapshot>('snapshot')
    const first = () => snapshot().then(s => s.sessionFollows?.[0])
    expect((await first())?.notices).toEqual([])
    expect((await other.json<AppSnapshot>('snapshot')).sessionFollows).toBeUndefined()
    expect((await files.json<AppSnapshot>('snapshot')).sessionFollows).toBeUndefined()
    expect((await owner.json<AppSnapshot>('snapshot?part=attention')).sessionFollows).toBeUndefined()
    expect(await owner.json(followPath, post(startInput))).toEqual(created)
    expect((await owner.request(followPath, post({ ...startInput, duration: 'manual' }))).status).toBe(409)
    expect((await owner.request(followPath, post({ ...startInput, requestId: randomUUID() }))).status).toBe(409)
    const after = async (prompt: string) => {
      expect((await owner.request('tasks/' + initial.id + '/prompt', post({ requestId: randomUUID(), prompt }))).ok).toBe(true)
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + initial.id)).summary.status).toBe('idle')
    }
    await after('新的检查结论')
    await expect.poll(async () => (await first())?.finished, { timeout: 6000 }).toBe(true)
    expect((await remote.json<AppSnapshot>('snapshot')).sessionFollows).toBeUndefined()
    const result = (await first())!
    expect(result).toMatchObject({ id: created.id, agentId: agent.id, notices: [{ kind: 'result', sessionId: initial.id }] })
    expect(result.notices[0]?.runId).not.toBe(initial.runId)
    expect((await owner.request(inspectPath, post(read))).status).toBe(409)
    await after('再下一轮不应重复提醒')
    expect(await first()).toEqual(result)
    const file = join(host.dataDir, 'agents', 'session-follows.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readFile(file, 'utf8')).not.toMatch(/新的检查结论|最初的状态|验收伙伴/u)
    const ack = { op: 'ack', requestId: randomUUID(), id: result.id, noticeId: result.notices[0].id }
    expect((await other.request(followPath, post(ack))).ok).toBe(false)
    expect((await owner.request(followPath, post(ack))).ok).toBe(true)
    expect((await owner.request(followPath, post(ack))).ok).toBe(true)
    expect(await first()).toBeUndefined()
    expect((await snapshot()).tasks.find(t => t.id === personal.id)?.runId).toBe(personal.runId)
  } finally {
    await host.close()
  }
})

test('persists exact sources, coalesces repeated signals and refuses stale acknowledgements or revoked grants', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lt-follow-'))
  let store = await SessionFollows.open(root, Date.now)
  try {
    const id = 'agt_' + randomUUID()
    const deviceId = 'dev_1'
    const actor = { deviceId, epoch: null, authorize: () => {} }
    const tasks: TaskSummary[] = ['a', 'b'].map(s => ({
      id: s,
      title: s,
      workspaceId: 'p',
      updatedAt: new Date().toISOString(),
      runId: 'r1',
      status: 'idle',
      runOutcome: 'completed',
      harnessId: 'standard',
    }))
    const visible = new Map(tasks.map(t => [t.id, t]))
    let waiting: string[] = []
    let active: 'allow' | 'suspend' | 'remove' = 'allow'
    const bind = () =>
      store.bind({
        access: () => active,
        observe: async sessionId => ({ task: visible.get(sessionId)!, waiting: sessionId === 'a' ? waiting : [] }),
        changed: () => {},
        failed: () => {
          throw new Error('unexpected storage error')
        },
      })
    bind()
    const start = {
      op: 'start',
      projectId: 'p',
      itemId: 'task1',
      duration: 'task',
      agentId: id,
      requestId: randomUUID(),
      events: 'both',
      sources: tasks.map(source),
    } as const
    const grant = await store.change(start, actor, audit)
    const list = () => store.list(deviceId, visible)
    expect(list()[0]?.sessionIds).toEqual(['a', 'b'])
    await store.close()
    store = await SessionFollows.open(root, Date.now)
    bind()
    expect(list()[0]?.id).toBe(grant.id)
    const a = tasks[0]
    a.status = 'waiting-approval'
    a.runId = 'r2'
    delete a.runOutcome
    waiting = ['q1']
    for (let i = 0; i < 30; i++) store.touch('a')
    await expect.poll(() => list()[0]?.notices.length).toBe(1)
    const first = list()[0].notices[0]
    expect(first.kind).toBe('attention')
    waiting = ['q2']
    store.touch('a')
    await expect.poll(() => list()[0].notices[0]?.id).not.toBe(first.id)
    await expect(
      store.change({ requestId: randomUUID(), id: grant.id, op: 'ack', noticeId: first.id }, actor, audit),
    ).rejects.toMatchObject({ code: 'session-follow-changed' })
    waiting = []
    a.status = 'idle'
    a.runOutcome = 'completed'
    store.touch('a')
    await expect.poll(() => list()[0]?.notices.map(n => n.kind)).toEqual(['attention', 'result'])
    active = 'suspend'
    expect(list()).toEqual([])
    active = 'allow'
    expect(list()[0]?.id).toBe(grant.id)
    active = 'remove'
    expect(list()).toEqual([])
    store.touch()
    // A fresh snapshot can be requested during the debounce window, or just as the atomic rename finishes.
    active = 'allow'
    expect(list()).toEqual([])
    const raw = () => readFile(join(root, 'agents', 'session-follows.json'), 'utf8')
    await expect.poll(raw).toContain('"grants":[]')
    expect(list()).toEqual([])
    const current = { ...start, requestId: randomUUID(), sources: tasks.map(source) }
    await store.change(current, actor, audit)
    store.itemChanged({ id: 'task1', closedAt: new Date().toISOString(), sessionIds: ['a', 'b'] })
    store.itemChanged({ id: 'task1', sessionIds: ['a', 'b'] })
    expect(list()).toEqual([])
    await expect.poll(raw).toContain('"grants":[]')
    await store.change({ ...current, duration: 'manual', requestId: randomUUID() }, actor, audit)
    store.itemChanged({ id: 'task1', closedAt: new Date().toISOString(), sessionIds: ['a', 'b'] })
    expect(list()).toHaveLength(1)
    store.itemChanged({ id: 'task1', sessionIds: ['a'] })
    store.itemChanged({ id: 'task1', sessionIds: ['a', 'b'] })
    expect(list()).toEqual([])
    await expect.poll(raw).toContain('"grants":[]')
  } finally {
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
})
