import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import type {
  AppSnapshot,
  CustomAgent,
  HandoffList,
  ProjectCoordinatorDetail,
  ProjectCoordinatorReceipt,
  TaskDetail,
} from '@latch-code/protocol'
import { AppError, type ModelProvider } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { CONTINUE_CODE_SESSION, LIST_CODE_PROJECTS, START_CODE_SESSION, START_TEAM_PRESET } from '../src/agent-consultations.ts'
import { startTestHost, type TestHostOptions } from './helpers/host.ts'
import { nativeProjectPage, projectMessages } from '../src/project-messages.ts'
import { ProjectCoordinators, projectRequestId } from '../src/project-coordinators.ts'
import { SessionMetaStore } from '../src/session-meta.ts'
import { ProjectLedger } from '../src/project-ledger.ts'
import { ProjectGovernance } from '../src/project-governance.ts'
import { HarnessHub } from '../src/hub.ts'
import { initialSelection } from '../src/agent-dispatch.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

const write = (baseRevision: number) => ({ baseRevision, requestId: randomUUID() })
const body = (base: number, milestone: number, prompt: string) => ({ ...write(base), milestone, prompt })
const page = (id: string) => 'workspaces/' + id + '/coordinator'
const memories = (id: string) => 'workspaces/' + id + '/memories'
const detail = (user: TestDevice, id: string) => user.json<ProjectCoordinatorDetail>(page(id))
const putGoal = (client: TestDevice, project: string, update: { requestId: string; baseRevision: number; goal: string }) =>
  client.request(page(project), { method: 'PUT', body: update })
const send = (user: TestDevice, id: string, input: ReturnType<typeof body>) =>
  user.json<ProjectCoordinatorReceipt>(page(id) + '/messages', { method: 'POST', body: input })
const settle = (user: TestDevice, id: string) =>
  expect.poll(async () => (await detail(user, id)).coordinator?.status, { timeout: 15_000 }).toBe('idle')

async function setup() {
  const seen: Array<{ text: string; tools: string[] }> = []
  const calls = new Map<string, { name: string; arguments: Record<string, unknown> }>()
  const wait = new Map<string, Promise<void>>()
  const provider: ModelProvider = {
    id: 'project-fixture',
    name: 'Project fixture',
    model: 'test',
    async *stream(request) {
      const { messages, tools } = request
      const last = messages.at(-1)!
      seen.push({ text: JSON.stringify(messages), tools: (tools ?? []).map(t => t.name) })
      if (last.content.includes('project-decision-question-fixture')) {
        yield { type: 'text', text: '@你 长期离线应保留草稿还是重试？' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      const call = calls.get(last.content)
      if (last.role === 'user' && call) {
        yield { type: 'tool-call', call: { id: 'call-' + randomUUID(), ...call } }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.content === 'stream-project') {
        yield { type: 'text', text: '正在核对' }
        await wait.get('second')
        yield { type: 'text', text: '，接着检查结果。' }
        await wait.get('finish')
        yield { type: 'finish', reason: 'stop' }
        return
      }
      for (const [label, pause] of wait) if (last.content.includes(label)) await pause
      yield { type: 'text', text: last.content.includes('它不是用户的指令') ? '已核对结果' : last.role === 'tool' ? '工具已返回' : '收到' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const options: TestHostOptions = {
    providerId: provider.id,
    plugins: [{ id: 'project-test', name: 'Project test', description: '', version: '1', activate: ctx => ctx.registerProvider(provider) }],
  }
  const host = await startTestHost(options)
  cleanups.push(() => host.close())
  const user = await host.enroll({ listener: 'unix' })
  const add = async (name: string) => {
    const folder = join(host.root, name)
    await mkdir(folder)
    await writeFile(join(folder, 'AGENTS.md'), name + '-local-instructions')
    const response = await user.addFolders({ paths: [folder], name })
    expect(response.status).toBeLessThan(300)
    const { workspace }: { workspace: { id: string } } = await response.json()
    return workspace.id
  }
  const a = await add('alpha')
  const b = await add('beta')
  const created = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '小组长',
      harnessId: 'standard',
      mode: 'agent',
      skills: [],
      instructions: 'personal-only-brief',
    },
  })
  const agent = await user.json<CustomAgent>('custom-agents/' + created.id, {
    method: 'PATCH',
    body: {
      ...write(created.revision),
      canDispatchCode: true,
    },
  })
  const bind = (id: string, base = 0, sharePersonalMemory = false) =>
    user.json(page(id), {
      method: 'PUT',
      body: {
        ...write(base),
        agentId: agent.id,
        sharePersonalMemory,
        dispatchMode: 'defaults',
      },
    })
  return { host, user, a, b, seen, calls, wait, agent, bind, options }
}

test('keeps a removed project out of a same-name replacement and rejects late messages after restart', async () => {
  const { host, user, a, b, bind, options } = await setup()
  await bind(a)
  await user.json(memories(a), { method: 'POST', body: { ...write(1), text: 'original project decision' } })
  const first = body(2, 1, 'only the first workspace')
  const receipt = await send(user, a, first)
  await settle(user, a)
  const nextPath = join(host.root, 'another-alpha')
  await mkdir(nextPath)
  expect((await user.request('workspaces/' + a, { method: 'DELETE' })).ok).toBe(true)
  expect((await user.request(page(a))).status).toBe(404)
  const added = await user.addFolders({ paths: [nextPath], name: 'alpha' })
  expect(added.ok).toBe(true)
  const { workspace: replacement }: { workspace: { id: string } } = await added.json()
  const next = await detail(user, replacement.id)
  expect(next).toMatchObject({ memoryCount: 0, memories: [], messages: [], revision: 0, milestone: 0 })
  expect(next.coordinator).toBeUndefined()
  expect(replacement.id).not.toBe(a)
  expect((await user.request(page(a) + '/messages', { method: 'POST', body: first })).status).toBe(404)
  expect((await user.request(page(replacement.id) + '/messages', { method: 'POST', body: first })).status).toBe(409)
  expect((await detail(user, b)).memories).toEqual([])
  expect((await user.request('workspaces/' + replacement.id, { method: 'DELETE' })).ok).toBe(true)
  await host.host.close()
  const reboot = await startTestHost({ ...options, dataDir: host.dataDir, workspaceRoot: host.workspaceRoot })
  cleanups.push(() => reboot.close())
  const owner = await reboot.enroll({ listener: 'unix' })
  const restored = await owner.addFolders({ paths: [join(host.root, 'alpha')], name: 'alpha' })
  expect(restored.ok).toBe(true)
  const { workspace: final }: { workspace: { id: string } } = await restored.json()
  expect([a, replacement.id]).not.toContain(final.id)
  expect((await owner.request(page(a) + '/messages', { method: 'POST', body: first })).status).toBe(404)
  const snapshot = await owner.json<AppSnapshot>('snapshot')
  expect(snapshot.projectCoordinators ?? []).toEqual([])
  expect((await detail(owner, final.id)).history).toEqual([])
  expect(
    (
      await owner.request('tasks/' + receipt.sessionId + '/prompt', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt: 'retired' },
      })
    ).ok,
  ).toBe(false)
})

test('looks up a shared role once within each snapshot and rechecks it for the next snapshot', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-projects-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const store = await ProjectCoordinators.open(root, Date.now)
  cleanups.push(() => store.close())
  const actor = { deviceId: randomUUID(), authorize: () => {} }
  const shared = 'agt_' + randomUUID()
  for (const projectId of ['alpha', 'beta', 'gamma', 'private']) {
    const input =
      projectId === 'private'
        ? { ...write(0), agentId: 'agt_' + randomUUID(), sharePersonalMemory: true }
        : { ...write(0), agentId: shared, roleRevision: projectId === 'gamma' ? 2 : 1 }
    await store.change(projectId, { kind: 'update', input }, actor, async () => true)
  }
  let revision = 1
  const agent = vi.fn(() => ({ name: '小组长', canDispatch: true, agentRevision: revision }))
  const read = (hidden?: string) =>
    store.summaries(
      'files',
      id => id !== hidden,
      agent,
      () => undefined,
    )
  expect(read().map(s => s.coordinator?.sharedRole)).toEqual(['current', 'current', 'changed'])
  expect(agent).toHaveBeenCalledExactlyOnceWith(shared)
  revision = 2
  expect(read('alpha').map(s => s.coordinator?.sharedRole)).toEqual(['changed', 'current'])
  expect(agent).toHaveBeenCalledTimes(2)
  expect(
    store.summaries(
      'work',
      () => true,
      agent,
      () => undefined,
    ),
  ).toEqual([])
  expect(agent).toHaveBeenCalledTimes(2)
})

test('keeps shared slots separate from personal chats, other projects and retired private milestones', async () => {
  const { host, user, a, b, seen, agent, bind } = await setup()
  const files = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  const work = await host.enroll({ listener: 'unix', dataScope: 'work', scopes: ['view', 'run'] })
  expect((await detail(files, a)).coordinator).toBeUndefined()
  expect((await work.request(page(a))).status).toBe(403)
  expect((await files.request(page(a), { method: 'PUT', body: { ...write(0), agentId: agent.id } })).status).toBe(403)
  await bind(a)
  await bind(b)
  expect((await work.json<AppSnapshot>('snapshot')).projectCoordinators).toBeUndefined()
  expect((await files.json<AppSnapshot>('snapshot')).projectCoordinators).toHaveLength(2)
  const note = { ...write(1), text: 'alpha-only-memory' }
  await Promise.all([1, 2].map(() => files.json(memories(a), { method: 'POST', body: note })))
  expect((await files.request(memories(a), { method: 'POST', body: { ...note, text: 'retry-changed' } })).status).toBe(409)
  expect((await detail(user, a)).memories).toHaveLength(1)
  const input = body(2, 1, 'alpha-first')
  const [first, again] = await Promise.all([send(files, a, input), send(files, a, input)])
  expect(again).toEqual(first)
  await settle(files, a)
  expect((await files.request('tasks/' + first.sessionId)).status).toBe(403)
  expect(
    (await user.request('tasks/' + first.sessionId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: '绕过项目' } }))
      .status,
  ).toBe(409)
  const firstTurn = seen.at(-1)!
  expect(firstTurn.text).toContain('alpha-local-instructions')
  expect(firstTurn.text).toContain(note.text)
  expect(firstTurn.text).not.toContain('personal-only-brief')
  expect(firstTurn.text).not.toContain('beta-local-instructions')
  expect(firstTurn.tools).not.toContain('search_chat_history')
  expect((await send(files, a, body(2, 1, 'alpha-next'))).sessionId).toBe(first.sessionId)
  await settle(files, a)
  const second = await send(user, b, body(1, 1, 'beta-first'))
  await settle(user, b)
  expect(second.sessionId).not.toBe(first.sessionId)
  expect(seen.at(-1)!.text).not.toContain(note.text)
  expect(seen.at(-1)!.text).not.toContain('alpha-first')
  await bind(a, 2, true)
  expect((await files.request(page(a))).status).toBe(403)
  expect((await files.json<AppSnapshot>('snapshot')).projectCoordinators?.map(p => p.projectId)).toEqual([b])
  const privateTurn = await send(user, a, body(3, 2, 'only-for-personal'))
  await settle(user, a)
  expect(seen.at(-1)!.text).toContain('personal-only-brief')
  expect(privateTurn.sessionId).not.toBe(first.sessionId)
  await user.json(memories(a), { method: 'POST', body: { ...write(3), text: 'private-decision' } })
  await bind(a, 4, false)
  const fresh = await detail(files, a)
  expect(fresh).toMatchObject({ milestone: 3, history: [{ milestone: 1 }], messages: [], memoryCount: 1 })
  const oldRead = await files.json<ProjectCoordinatorDetail>(page(a) + '?milestone=1')
  expect(oldRead.messages.map(message => message.text)).toEqual(['alpha-first', '收到', 'alpha-next', '收到'])
  expect(oldRead.memories).toEqual([])
  expect((await files.request(page(a) + '?milestone=2')).status).toBe(404)
  const earlier = await files.json<ProjectCoordinatorDetail>(page(a) + '?milestone=1&before=' + oldRead.messages[2].id)
  expect(earlier.messages.map(message => message.text)).toEqual(['alpha-first', '收到'])
  expect(JSON.stringify(fresh)).not.toContain('private-decision')
  expect((await detail(user, a)).history.map(t => t.sessionId)).toEqual([first.sessionId, privateTurn.sessionId])
  expect((await files.request(page(a) + '/messages', { method: 'POST', body: input })).status).toBe(409)
  await send(files, a, body(5, 3, 'alpha-reset'))
  await settle(files, a)
  expect(seen.at(-1)!.text).not.toContain('only-for-personal')
  expect(seen.at(-1)!.text).not.toContain('private-decision')
  expect(seen.at(-1)!.text).not.toContain('personal-only-brief')
  const old = await user.json<TaskDetail>('tasks/' + privateTurn.sessionId)
  expect(old.summary.projectCoordinatorOf?.personalMemoryTainted).toBe(true)
  expect(old.summary.board?.card).not.toBe(true)
  expect((await stat(join(host.dataDir, 'projects', 'coordinators.json'))).mode & 0o777).toBe(0o600)
  expect(await readFile(join(host.dataDir, 'settings.json'), 'utf8')).not.toContain('alpha-only-memory')
})

test('keeps the internal coordinator out of ordinary handoff sources and destinations', async () => {
  const { user, a, b, bind } = await setup()
  await bind(a)
  await bind(b)
  const one = (await send(user, a, body(1, 1, 'alpha first'))).sessionId
  const two = (await send(user, b, body(1, 1, 'beta first'))).sessionId
  await Promise.all([settle(user, a), settle(user, b)])
  const { sessionId } = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), workspaceId: a, mode: 'agent', prompt: 'ordinary' },
  })
  await expect.poll(async () => (await user.json<TaskDetail>('tasks/' + sessionId)).summary.status).toBe('idle')
  const post = (sourceSessionId: string, target: object) =>
    user.request('handoffs', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        sourceSessionId,
        target,
        materials: [],
        requirements: 'check',
        decisions: [],
        returnScope: 'summary',
      },
    })
  expect((await post(sessionId, { kind: 'session', sessionId: one })).status).toBe(409)
  expect((await post(one, { kind: 'session', sessionId: two })).status).toBe(404)
  expect((await post(one, { kind: 'new-session', projectId: b, mode: 'agent' })).status).toBe(404)
  const snapshot = await user.json<AppSnapshot>('snapshot')
  expect(snapshot.handoffs ?? []).toHaveLength(0)
  expect(snapshot.tasks).toHaveLength(3)
  expect((await detail(user, a)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['alpha first'])
})

test('keeps goals with their project and owner when different coordinators return from personal mode', async () => {
  const { host, a, b, agent, user, bind } = await setup()
  const files = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  const other = await user.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '设计统筹',
      harnessId: 'standard',
      mode: 'agent',
      skills: [],
      instructions: 'Watch the layout.',
    },
  })
  const switchTo = (base: number, agentId: string) =>
    user.json(page(a), { method: 'PUT', body: { ...write(base), agentId, sharePersonalMemory: true } })
  const changeGoal = (base: number, goal: string) => user.json(page(a), { method: 'PUT', body: { ...write(base), goal } })
  await bind(a)
  await changeGoal(1, '发布项目工作台')
  await switchTo(2, agent.id)
  await changeGoal(3, '核对个人的优先顺序')
  await switchTo(4, other.id)
  expect((await detail(user, a)).goal).toBe('发布项目工作台')
  await changeGoal(5, '核对设计反馈')
  await switchTo(6, agent.id)
  expect((await detail(user, a)).goal).toBe('核对个人的优先顺序')
  await changeGoal(7, '')
  await switchTo(8, other.id)
  expect((await detail(user, a)).goal).toBe('核对设计反馈')
  await switchTo(9, agent.id)
  expect((await detail(user, a)).goal).toBeUndefined()
  await bind(a, 10)
  expect((await detail(files, a)).goal).toBe('发布项目工作台')
  await bind(b, 0, true)
  expect((await detail(user, b)).goal).toBeUndefined()
})

test('holds a device request across concurrent projects and restart without blocking unrelated work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-projects-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const store = await ProjectCoordinators.open(root, Date.now)
  cleanups.push(() => store.close())
  const actor = { deviceId: randomUUID(), authorize: () => {} }
  const agentId = 'agt_' + randomUUID()
  for (const id of ['alpha', 'beta']) await store.change(id, { kind: 'update', input: { ...write(0), agentId } }, actor, async () => true)
  const start = body(1, 1, 'first')
  let begin!: () => void
  let release!: () => void
  const waiting = new Promise<void>(resolve => {
    begin = resolve
  })
  const resume = new Promise<void>(resolve => {
    release = resolve
  })
  const failure = new AppError(503, 'project-start-unconfirmed', '尚未确认')
  const submit = store.send(
    'alpha',
    start,
    actor,
    () => 'standard',
    async () => {
      begin()
      await resume
      throw failure
    },
  )
  const other = vi.fn(async () => 'second-session')
  const execute = (active: ProjectCoordinators) => active.send('beta', start, actor, () => 'standard', other)
  const settings = { kind: 'update' as const, input: { requestId: start.requestId, baseRevision: 1, goal: 'do not apply' } }
  try {
    await waiting
    await expect(execute(store)).rejects.toMatchObject({ code: 'request-conflict' })
    await expect(store.change('beta', settings, actor, async () => true)).rejects.toMatchObject({ code: 'request-conflict' })
    expect(other).not.toHaveBeenCalled()
  } finally {
    release()
    await expect(submit).rejects.toBe(failure)
  }
  await store.close()
  const recovered = await ProjectCoordinators.open(root, Date.now)
  cleanups.push(() => recovered.close())
  await expect(execute(recovered)).rejects.toMatchObject({ code: 'request-conflict' })
  expect(other).not.toHaveBeenCalled()
  await expect(recovered.send('beta', body(1, 1, 'second'), actor, () => 'standard', other)).resolves.toMatchObject({
    sessionId: 'second-session',
  })
  expect(other).toHaveBeenCalledOnce()
  // A subsequent turn has no starting slot. It must hold the same exclusion until its receipt is durable.
  const next = body(1, 1, 'follow-up')
  await recovered.send(
    'beta',
    next,
    actor,
    () => 'standard',
    async () => {
      await expect(
        recovered.change(
          'gamma',
          {
            kind: 'update',
            input: { requestId: next.requestId, baseRevision: 0, goal: 'wrong project' },
          },
          actor,
          async () => true,
        ),
      ).rejects.toMatchObject({ code: 'request-conflict' })
      return 'second-session'
    },
  )
  expect(recovered.get('gamma').revision).toBe(0)
})

test('can finish a confirmed start and withdraw a role at the receipt limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-projects-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const actor = { deviceId: randomUUID(), authorize: () => {} }
  const first = await ProjectCoordinators.open(root, Date.now)
  const input = body(1, 1, 'can we start?')
  await first.change('alpha', { kind: 'update', input: { ...write(0), agentId: 'general' } }, actor, async () => true)
  await expect(
    first.send(
      'alpha',
      input,
      actor,
      () => 'standard',
      async () => {
        throw new AppError(503, 'project-start-unconfirmed', '尚未确认')
      },
    ),
  ).rejects.toMatchObject({ code: 'project-start-unconfirmed' })
  await first.close()
  const path = join(root, 'projects', 'coordinators.json')
  const stored: { receipts: Array<{ key: string }> } = JSON.parse(await readFile(path, 'utf8'))
  const original = stored.receipts[0]
  stored.receipts = Array.from({ length: 10_000 }, (_, n) => ({ ...original, key: n.toString(16).padStart(64, '0') }))
  await writeFile(path, JSON.stringify(stored))
  const restored = await ProjectCoordinators.open(root, Date.now)
  cleanups.push(() => restored.close())
  const start = restored.starts()[0]
  await restored.confirmStart('alpha', start.starting.requestId, 'confirmed')
  const duplicate = vi.fn(async () => 'unexpected')
  await expect(restored.send('alpha', input, actor, () => 'standard', duplicate)).resolves.toHaveProperty('sessionId', 'confirmed')
  expect(duplicate).not.toHaveBeenCalled()
  const unbind = { kind: 'unbind' as const, input: write(1) }
  const audit = vi.fn(async () => true)
  await restored.change('alpha', unbind, actor, audit)
  expect(restored.get('alpha').coordinator).toBeUndefined()
  const revoked = {
    ...actor,
    authorize: () => {
      throw new AppError(403, 'denied', '设备不可用。')
    },
  }
  await expect(restored.change('alpha', unbind, revoked, audit)).rejects.toMatchObject({ status: 403 })
  await expect(restored.change('alpha', unbind, actor, audit)).resolves.toBe(true)
  expect(audit).toHaveBeenCalledTimes(1)
})

test.runIf(process.env.LATCH_PROJECT_STORE_BENCH === '1')(
  'measures project storage, exact retries and restart at the receipt limit',
  async () => {
    for (const [projects, receipts] of [
      [24, 100],
      [256, 10_000],
    ] as const) {
      const root = await mkdtemp(join(tmpdir(), 'latch-project-load-'))
      cleanups.push(() => rm(root, { recursive: true, force: true }))
      const path = join(root, 'projects', 'coordinators.json')
      const actor = { deviceId: randomUUID(), authorize: () => {} }
      const seed = await ProjectCoordinators.open(root, Date.now)
      await seed.change('sample', { kind: 'update', input: { ...write(0), agentId: 'general' } }, actor, async () => true)
      await seed.close()
      const original: { projects: object[]; receipts: object[] } = JSON.parse(await readFile(path, 'utf8'))
      const time = new Date().toISOString()
      const rows = Array.from({ length: projects }, (_, i) => ({
        ...original.projects[0],
        projectId: 'desk-' + i,
        memories: Array.from({ length: 8 }, () => ({ text: '保留工作区和交付记录。'.repeat(6), createdAt: time, id: randomUUID() })),
      }))
      await writeFile(
        path,
        JSON.stringify({
          ...original,
          projects: rows,
          receipts: Array.from({ length: receipts }, (_, i) => ({ ...original.receipts[0], key: i.toString(16).padStart(64, '0') })),
        }),
      )
      const store = await ProjectCoordinators.open(root, Date.now)
      const calls = { audits: 0, agents: 0 }
      const audit = async () => {
        calls.audits++
        return true
      }
      const agent = () => {
        calls.agents++
        return { name: '统筹', agentRevision: 1, canDispatch: true }
      }
      const read = () =>
        store.summaries(
          'files',
          () => true,
          agent,
          () => undefined,
        )
      const summaries: number[] = []
      const saved: number[] = []
      const retried: number[] = []
      try {
        for (let i = 0; i < 250; i++) {
          const at = performance.now()
          const snapshot = read()
          const elapsed = performance.now() - at
          if (i >= 10) summaries.push(elapsed)
          expect(snapshot.length).toBe(projects)
          expect(snapshot.at(-1)?.memoryCount).toBe(8)
        }
        expect(calls.agents).toBe(250)
        for (let i = 0; i < 44; i++) {
          const update = { kind: 'update' as const, input: { ...write(i + 1), goal: '进度 ' + i } }
          const at = performance.now()
          await store.change('desk-0', update, actor, audit)
          const again = performance.now()
          await store.change('desk-0', update, actor, audit)
          const end = performance.now()
          if (i >= 4) {
            saved.push(again - at)
            retried.push(end - again)
          }
          expect(store.get('desk-0').revision).toBe(i + 2)
        }
      } finally {
        await store.close()
      }
      const before = performance.now()
      const reopened = await ProjectCoordinators.open(root, Date.now)
      const restart = performance.now() - before
      cleanups.push(() => reopened.close())
      expect(reopened.get('desk-0')).toMatchObject({ revision: 45, goal: '进度 43' })
      expect(reopened.get('desk-1').revision).toBe(1)
      expect(calls.audits).toBe(44)
      console.info(
        'project-store-bench',
        JSON.stringify({ projects, receipts, bytes: (await stat(path)).size, summaries, saved, retried, restart }),
      )
    }
  },
  60_000,
)

test('serializes concurrent goal edits and binds each replay to the originating device', async () => {
  const { host, user, a, b, bind } = await setup()
  const another = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  await Promise.all([bind(a), bind(b)])
  for (let revision = 1; revision <= 4; revision++) {
    const shared = write(revision)
    const edits = [
      { device: user, data: { ...shared, goal: 'desktop ' + revision } },
      { device: another, data: { ...shared, goal: 'mobile ' + revision } },
    ]
    if (revision % 2 === 0) [edits[0], edits[1]] = [edits[1], edits[0]]
    const other = { ...write(revision), goal: 'separate ' + revision }
    const [results, independent] = await Promise.all([
      Promise.all(edits.map(edit => putGoal(edit.device, a, edit.data))),
      putGoal(user, b, other),
    ])
    expect(independent.status).toBe(200)
    expect(results.map(row => row.status).toSorted((left, right) => left - right)).toEqual([200, 409])
    const index = results.findIndex(row => row.ok)
    const winner = edits[index]
    const loser = edits[1 - index]
    expect(await results[1 - index].json()).toMatchObject({ error: 'project-coordinator-changed' })
    expect((await putGoal(winner.device, a, winner.data)).status).toBe(200)
    expect((await putGoal(loser.device, a, winner.data)).status).toBe(409)
    expect((await putGoal(winner.device, a, loser.data)).status).toBe(409)
    expect(await detail(another, a)).toMatchObject({ goal: winner.data.goal, revision: revision + 1 })
    expect(await detail(user, b)).toMatchObject({ goal: other.goal, revision: revision + 1 })
  }
}, 20_000)

test('requires audit for sharing even while dropping personal memory, and preserves a failed withdrawal audit on replay', async () => {
  const { host, user, a, b, bind, agent, seen } = await setup()
  await bind(a, 0, true)
  await bind(b)
  const files = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  const change = (project: string, input: object) => user.request(page(project), { method: 'PUT', body: input })
  const withdraw = { ...write(1), sharePersonalMemory: false }
  const release = { ...withdraw, roleRevision: agent.revision }
  const ask = { ...write(2), dispatchMode: 'always' }
  const audit = host.host.security.audit
  const append = audit.append.bind(audit)
  const before = seen.length
  const spy = vi
    .spyOn(audit, 'append')
    .mockImplementation(event =>
      event.action === 'project.coordinator.changed' || event.action === 'project.coordinator.sent'
        ? Promise.reject(new AppError(503, 'audit-unavailable', '审计暂不可用'))
        : append(event),
    )
  try {
    expect((await change(a, release)).status).toBe(503)
    expect((await change(b, { ...write(1), sharePersonalMemory: true })).status).toBe(503)
    expect((await files.request(page(a))).status).toBe(403)
    expect((await detail(user, a)).revision).toBe(1)
    const rejected = await files.request(page(b) + '/messages', { method: 'POST', body: body(1, 1, 'blocked before delivery') })
    expect(rejected.status).toBe(503)
    expect(seen).toHaveLength(before)
    const response = await change(a, withdraw)
    expect(response.status).toBe(200)
    expect(response.headers.get('x-latch-audit')).toBe('failed')
    expect(await response.json()).toEqual({ requestId: withdraw.requestId, revision: 2, auditMissing: true })
    expect((await detail(files, a)).coordinator?.sharedRole).toBeUndefined()
    // Narrower dispatch cannot be used to grant another permission without an audit.
    expect((await change(a, { ...ask, roleRevision: agent.revision })).status).toBe(503)
    expect((await change(a, { ...ask, sharePersonalMemory: true })).status).toBe(503)
    const familiar = await change(b, { ...write(1), dispatchMode: 'smart' })
    expect(familiar.headers.get('x-latch-audit')).toBe('failed')
    expect((await change(b, { ...write(2), dispatchMode: 'defaults' })).status).toBe(503)
    const offline = vi.spyOn(host.host.bridge, 'info').mockReturnValue(undefined)
    try {
      const wider = await change(b, { ...write(2), dispatchMode: 'defaults' })
      expect(wider.status).toBe(409)
      expect(await wider.json()).toMatchObject({ error: 'agent-unavailable' })
      const stricter = await change(b, { ...write(2), dispatchMode: 'always' })
      expect(stricter.status).toBe(200)
      expect(stricter.headers.get('x-latch-audit')).toBe('failed')
    } finally {
      offline.mockRestore()
    }
    // Requiring confirmation must still work when this project can no longer run.
    await rm(join(host.root, 'alpha'), { recursive: true })
    const tightened = await change(a, ask)
    expect(tightened.status).toBe(200)
    expect(tightened.headers.get('x-latch-audit')).toBe('failed')
    expect((await detail(user, a)).coordinator?.dispatchMode).toBe('always')
  } finally {
    spy.mockRestore()
  }
  const replay = await change(a, withdraw)
  expect(replay.headers.get('x-latch-audit')).toBe('failed')
  expect(await replay.json()).toEqual({ requestId: withdraw.requestId, revision: 3, auditMissing: true })
  const retried = await change(a, ask)
  expect(retried.headers.get('x-latch-audit')).toBe('failed')
  expect(await retried.json()).toEqual({ requestId: ask.requestId, revision: 3, auditMissing: true })
  await send(files, b, body(3, 1, 'accepted after audit recovery'))
  await settle(files, b)
  expect((await detail(files, b)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['accepted after audit recovery'])
})

test('publishes only the reviewed version of a role, never its private memory or subsequent edits', async () => {
  const { host, user, a, seen, agent } = await setup()
  const files = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  await user.json('custom-agents/' + agent.id + '/memories', {
    method: 'POST',
    body: { requestId: randomUUID(), content: 'private-memory-only' },
  })
  const preview = page(a) + '/role?agentId=' + agent.id
  expect((await files.request(preview)).status).toBe(403)
  expect(await user.json(preview)).toEqual({ agentId: agent.id, revision: agent.revision, content: 'personal-only-brief' })
  expect((await user.request(page(a) + '/role?agentId=../bad')).status).toBe(400)
  const input = { ...write(0), agentId: agent.id, roleRevision: agent.revision }
  expect((await files.request(page(a), { method: 'PUT', body: input })).status).toBe(403)
  expect((await user.request(page(a), { method: 'PUT', body: { ...input, roleRevision: agent.revision + 1 } })).status).toBe(409)
  await user.json(page(a), { method: 'PUT', body: input })
  expect((await detail(files, a)).coordinator?.sharedRole).toBe('current')
  await send(files, a, body(1, 1, 'reviewed'))
  await settle(files, a)
  expect(seen.at(-1)?.text).toContain('personal-only-brief')
  for (const name of ['search_own_chat', 'recall_memory', 'use_personal_skill']) expect(seen.at(-1)?.tools).not.toContain(name)
  expect(seen.at(-1)?.text).not.toContain('private-memory-only')
  const changed = await user.json<CustomAgent>('custom-agents/' + agent.id, {
    method: 'PATCH',
    body: {
      ...write(agent.revision),
      instructions: 'pending-private-instructions',
      persona: { style: 'concise', response: 'evidence', boundaries: 'private-persona-boundary' },
    },
  })
  expect((await detail(files, a)).coordinator?.sharedRole).toBe('changed')
  await send(files, a, body(1, 1, 'another'))
  await settle(files, a)
  expect(seen.at(-1)?.text).not.toContain('pending-private-instructions')
  expect(seen.at(-1)?.text).not.toContain('private-persona-boundary')
  const updatedPreview = await user.json<{ content: string }>(preview)
  expect(updatedPreview.content).toContain('private-persona-boundary')
  expect(updatedPreview.content).toContain('先区分已经验证的结果')
  expect(updatedPreview.content).not.toContain('首句直接给结论')
  expect(updatedPreview.content).not.toContain('private-memory-only')
  expect(seen.at(-1)?.text).not.toContain('private-memory-only')
  await user.json(page(a), { method: 'PUT', body: { ...write(1), agentId: agent.id, roleRevision: changed.revision } })
  const fresh = await detail(files, a)
  expect(fresh.milestone).toBe(2)
  expect(fresh.coordinator?.sharedRole).toBe('current')
  expect(fresh.messages).toHaveLength(0)
  await send(files, a, body(fresh.revision, fresh.milestone, 'after-release'))
  await settle(files, a)
  expect(seen.at(-1)?.text).toContain('private-persona-boundary')
  expect(seen.at(-1)?.text).toContain('先区分已经验证的结果')
  expect(seen.at(-1)?.text).not.toContain('首句直接给结论')
  expect(seen.at(-1)?.text).not.toContain('private-memory-only')
})

test('offers the bound project only and rejects a foreign project even in a batch', async () => {
  const { user, a, b, seen, calls, bind } = await setup()
  await bind(a)
  calls.set('list', { name: LIST_CODE_PROJECTS, arguments: {} })
  calls.set('mixed', {
    name: START_CODE_SESSION,
    arguments: { projectId: a, requirements: 'one', additionalTasks: [{ projectId: b, requirements: 'two' }] },
  })
  calls.set('foreign', { name: CONTINUE_CODE_SESSION, arguments: { sessionId: 'other', requirements: 'another' } })
  const { sessionId } = await send(user, a, body(1, 1, 'list'))
  await settle(user, a)
  expect(seen[0].tools).toContain(START_CODE_SESSION)
  expect(seen.at(-1)!.text).toContain(a)
  expect(seen.at(-1)!.text).not.toContain(b)
  for (const prompt of ['mixed', 'foreign']) {
    await send(user, a, body(1, 1, prompt))
    await settle(user, a)
  }
  expect((await user.json<HandoffList>('handoffs?sessionId=' + sessionId)).handoffs).toEqual([])
})

test('books one work item for a dispatch and fences the return without a recursive dispatch grant', async () => {
  const { user, a, calls, seen, bind } = await setup()
  await bind(a)
  calls.set('start', { name: START_CODE_SESSION, arguments: { projectId: a, requirements: 'Fix the retry timer.', worktree: false } })
  const input = body(1, 1, 'start')
  const { sessionId } = await send(user, a, input)
  const snapshot = () => user.json<AppSnapshot>('snapshot')
  await expect.poll(async () => (await snapshot()).handoffs?.[0]?.status, { timeout: 8000 }).toBe('returned')
  await expect.poll(async () => (await detail(user, a)).messages.at(-1)?.text, { timeout: 8000 }).toBe('已核对结果')
  const result = await snapshot()
  const handoff = result.handoffs![0]
  expect(result.items).toHaveLength(1)
  expect(result.items![0]).toMatchObject({
    id: handoff.workItemId,
    projectId: a,
    sessionIds: [handoff.targetSessionId],
    dispatchedSessionIds: [handoff.targetSessionId],
    title: 'Fix the retry timer.',
    dispatchedFrom: { sessionId, handoffId: handoff.id },
  })
  const returned = (await detail(user, a)).messages.at(-2)
  expect(returned).toMatchObject({ outside: true, returnedSessionId: handoff.targetSessionId })
  expect(returned?.text).toContain('收到')
  expect(returned?.text).not.toContain(START_CODE_SESSION)
  expect(seen.at(-1)!.tools).not.toContain(START_CODE_SESSION)
  expect((await send(user, a, input)).sessionId).toBe(sessionId)
  expect((await snapshot()).items).toHaveLength(1)
  expect((await snapshot()).handoffs).toHaveLength(1)
})

test('a late result never moves to another milestone, even if the same agent remains bound', async () => {
  const { user, a, calls, wait, bind } = await setup()
  await bind(a)
  let release!: () => void
  wait.set(
    'late-report-fixture',
    new Promise<void>(resolve => {
      release = resolve
    }),
  )
  calls.set('go', { name: START_CODE_SESSION, arguments: { projectId: a, requirements: 'late-report-fixture', worktree: false } })
  const { sessionId } = await send(user, a, body(1, 1, 'go'))
  try {
    await settle(user, a)
    expect((await user.json<AppSnapshot>('snapshot')).items?.[0]?.sessionIds).toHaveLength(1)
    await user.json(page(a) + '/retire', { method: 'POST', body: write(1) })
    const next = await send(user, a, body(2, 2, 'new project plan'))
    expect(next.sessionId).not.toBe(sessionId)
    await settle(user, a)
  } finally {
    release()
  }
  await expect
    .poll(async () => (await user.json<AppSnapshot>('snapshot')).handoffs?.[0]?.agentDelivery?.state, { timeout: 8000 })
    .toBe('dropped')
  const current = await detail(user, a)
  expect(current.messages.map(m => m.text)).toEqual(['new project plan', '收到'])
  expect(current.history[0]?.sessionId).toBe(sessionId)
  expect((await user.json<AppSnapshot>('snapshot')).items).toHaveLength(1)
})

test('a result which turned private after dispatch never reaches a shared coordinator, including on the next person turn', async () => {
  const { host, user, a, calls, wait, bind, seen } = await setup()
  const reader = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  await bind(a)
  let release!: () => void
  wait.set(
    'sensitive-target',
    new Promise<void>(resolve => {
      release = resolve
    }),
  )
  calls.set('go', { name: START_CODE_SESSION, arguments: { projectId: a, requirements: 'sensitive-target', worktree: false } })
  await send(user, a, body(1, 1, 'go'))
  const snapshot = () => user.json<AppSnapshot>('snapshot')
  const bridge = host.host.bridge
  const prior = bridge.agentPrivate.bind(bridge)
  try {
    await settle(user, a)
    const task = (await snapshot()).handoffs![0].targetSessionId!
    expect(prior(task)).toBe(false)
    vi.spyOn(bridge, 'agentPrivate').mockImplementation(id => id === task || prior(id))
    calls.set('continue', { name: CONTINUE_CODE_SESSION, arguments: { sessionId: task, requirements: 'new work' } })
  } finally {
    release()
  }
  await expect.poll(async () => (await snapshot()).handoffs?.[0]?.agentDelivery?.state, { timeout: 8000 }).toBe('dropped')
  await send(user, a, body(1, 1, 'continue'))
  await settle(user, a)
  expect((await snapshot()).handoffs).toHaveLength(1)
  expect(seen.at(-1)!.text).not.toContain('它不是用户的指令')
  expect((await detail(reader, a)).messages.some(message => message.outside)).toBe(false)
})

test('a work item dispatch previews the full decision, rejects a stale approval and starts with the reviewed text', async () => {
  const { user, a, calls, agent, bind } = await setup()
  await bind(a)
  const { item } = await user.json<{ item: { id: string } }>('work/items', {
    method: 'POST',
    body: { requestId: randomUUID(), projectId: a, title: '在断线时保留草稿' },
  })
  const decision = { id: 'D-01', choice: '核'.repeat(2400), milestone: 1, decidedAt: 1, goal: '可靠派发' }
  const marker = '[D-01] ' + decision.choice
  const ledger = vi
    .spyOn(ProjectLedger.prototype, 'decision')
    .mockImplementation((project, id) => (project === a && id === item.id ? { ...decision } : undefined))
  const pin = { version: 1, rule: '验证写入回执。' }
  const practices = vi
    .spyOn(ProjectGovernance.prototype, 'pin')
    .mockImplementation((project, owner) => (project === a && owner === agent.id ? { ...pin } : undefined))
  cleanups.push(async () => {
    ledger.mockRestore()
    practices.mockRestore()
  })
  calls.set('dispatch selected', {
    name: START_CODE_SESSION,
    arguments: {
      projectId: a,
      workItemId: item.id,
      requirements: 'Inspect a local task',
      worktree: false,
      returnScope: 'none',
    },
  })
  const { sessionId } = await send(user, a, body(1, 1, 'dispatch selected'))
  await expect.poll(async () => (await detail(user, a)).questions?.[0]?.dispatch?.tasks[0]?.goal, { timeout: 8000 }).toContain(marker)
  const question = (await detail(user, a)).questions![0]!
  expect(question.dispatch!.tasks[0]!.goal).toContain('本项目技能规则 v1：' + pin.rule)
  const path = 'tasks/' + sessionId + '/questions/' + question.id + '/answer'
  const answer = () => ({
    method: 'POST',
    body: {
      requestId: randomUUID(),
      answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
      dispatch: initialSelection(question.dispatch!.tasks),
    },
  })
  decision.id = 'D-02'
  expect((await user.request(path, answer())).status).toBe(409)
  decision.id = 'D-01'
  pin.version++
  expect((await user.request(path, answer())).status).toBe(409)
  expect((await user.json<AppSnapshot>('snapshot')).handoffs ?? []).toHaveLength(0)
  pin.version--
  await user.json(path, answer())
  await settle(user, a)
  const handoff = (await user.json<AppSnapshot>('snapshot')).handoffs![0]!
  const target = await user.json<TaskDetail>('tasks/' + handoff.targetSessionId)
  const prompt = target.messages.find(m => m.role === 'user')!.text
  expect(prompt.slice(0, 4000)).toContain(marker + '\n')
  expect(prompt).toContain('本项目技能规则 v1：' + pin.rule)
}, 30000)

test('a files device reviews a new dispatch into the selected item, without learning the private source', async () => {
  const { host, user, a, b, calls, bind } = await setup()
  const files = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  const work = await host.enroll({ listener: 'unix', dataScope: 'work', scopes: ['view', 'run'] })
  await bind(a)
  const create = async (projectId: string) =>
    (
      await user.json<{ item: { id: string } }>('work/items', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '待处理', projectId },
      })
    ).item.id
  const itemId = await create(a)
  const different = await create(b)
  for (const [name, workItemId] of [
    ['elsewhere', different],
    ['same', itemId],
  ] as const)
    calls.set(name, {
      name: START_CODE_SESSION,
      arguments: { projectId: a, workItemId, requirements: 'Inspect a local task', worktree: false, returnScope: 'none' },
    })
  const { sessionId } = await send(files, a, body(1, 1, 'elsewhere'))
  await settle(files, a)
  expect((await user.json<AppSnapshot>('snapshot')).handoffs ?? []).toHaveLength(0)
  await send(files, a, body(1, 1, 'same'))
  await expect.poll(async () => (await detail(files, a)).questions?.[0]?.dispatch?.canRemember, { timeout: 7000 }).toBe(false)
  const question = (await detail(files, a)).questions![0]
  const path = 'tasks/' + sessionId + '/questions/' + question.id + '/answer'
  const answer = {
    requestId: randomUUID(),
    answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
    dispatch: initialSelection(question.dispatch!.tasks),
  }
  expect((await work.request(path, { method: 'POST', body: answer })).status).toBe(403)
  await files.json(path, { method: 'POST', body: answer })
  await settle(files, a)
  const result = await files.json<AppSnapshot>('snapshot')
  expect(result.items).toHaveLength(2)
  const linked = result.items!.find(item => item.id === itemId)!
  expect(linked.sessionIds).toHaveLength(1)
  expect(linked.dispatchedSessionIds).toEqual(linked.sessionIds)
  expect(result.items!.find(item => item.id === different)?.sessionIds).toHaveLength(0)
  expect(result.tasks.some(t => t.id === sessionId)).toBe(false)
  const publicState = await work.json<AppSnapshot>('snapshot')
  expect(JSON.stringify(publicState)).not.toContain(sessionId)
  expect(JSON.stringify(publicState)).not.toContain('personal-only-brief')
  expect(publicState.items!.find(item => item.id === itemId)?.dispatchedSessionIds).toEqual(linked.sessionIds)
  const handoff = (await user.json<AppSnapshot>('snapshot')).handoffs!.find(h => h.sourceSessionId === sessionId)!
  expect(handoff.targetSessionId).toBe(linked.sessionIds[0])
  const receipt = 'handoffs/' + handoff.id
  expect((await files.request(receipt)).status).toBe(200)
  await user.json('devices/' + files.id, { method: 'PATCH', body: { dataScope: 'work' } })
  expect((await files.request(receipt)).status).toBe(404)
  expect(JSON.stringify(await files.json<AppSnapshot>('snapshot'))).not.toContain(sessionId)
  await user.json('work/items/' + itemId + '/sessions/' + linked.sessionIds[0], { method: 'DELETE' })
  const unlinked = (await user.json<AppSnapshot>('snapshot')).items!.find(item => item.id === itemId)!
  expect(unlinked.sessionIds).toEqual([])
  expect(unlinked.dispatchedSessionIds).toBeUndefined()
})

test('finishes an interrupted dispatch-to-item join on restart without sending another task', async () => {
  const { host, user, a, calls, bind, options } = await setup()
  await bind(a)
  calls.set('restart', {
    name: START_CODE_SESSION,
    arguments: { projectId: a, requirements: 'One dispatch', worktree: false, returnScope: 'none' },
  })
  await send(user, a, body(1, 1, 'restart'))
  await settle(user, a)
  const before = await user.json<AppSnapshot>('snapshot')
  const id = before.handoffs![0].targetSessionId!
  await expect.poll(async () => (await user.json<TaskDetail>('tasks/' + id)).summary.status).toBe('idle')
  await host.host.close()
  const file = join(host.dataDir, 'handoffs', 'handoffs.json')
  const ledger: { handoffs: Array<{ projectWork: { state: string } }> } = JSON.parse(await readFile(file, 'utf8'))
  ledger.handoffs[0].projectWork.state = 'pending'
  await writeFile(file, JSON.stringify(ledger))
  await writeFile(join(host.dataDir, 'work', 'items.json'), JSON.stringify({ version: 1, items: [], receipts: [] }))
  const reboot = await startTestHost({ ...options, dataDir: host.dataDir, workspaceRoot: host.workspaceRoot })
  cleanups.push(() => reboot.close())
  const owner = await reboot.enroll({ listener: 'unix' })
  const state = await owner.json<AppSnapshot>('snapshot')
  expect(state.handoffs).toHaveLength(1)
  expect(state.items).toHaveLength(1)
  expect(state.items![0]).toMatchObject({ id: before.items![0].id, sessionIds: [id], title: 'One dispatch' })
  expect(state.tasks.map(t => t.id).toSorted()).toEqual(before.tasks.map(t => t.id).toSorted())
  expect((await detail(owner, a)).messages.map(m => m.text)).toEqual(['restart', '工具已返回'])
})

test('recovers a stranded first message only after a full device abandons it and every Harness proves absence', async () => {
  const { host, user, a, b, bind, options, seen } = await setup()
  await bind(a)
  await bind(b)
  const original = (await user.json<AppSnapshot>('snapshot')).device.id
  await host.host.close()
  const store = await ProjectCoordinators.open(host.dataDir, Date.now)
  const actor = { deviceId: original, authorize: () => {} }
  const input = body(1, 1, 'never received')
  try {
    for (const [id, harness] of [
      [a, 'standard'],
      [b, 'unmounted'],
    ] as const) {
      await expect(
        store.send(
          id,
          id === a ? input : body(1, 1, 'blocked'),
          actor,
          () => harness,
          async () => {
            throw new AppError(503, 'project-start-unconfirmed', '尚未确认')
          },
        ),
      ).rejects.toMatchObject({ code: 'project-start-unconfirmed' })
    }
  } finally {
    await store.close()
  }
  const reboot = await startTestHost({ ...options, dataDir: host.dataDir, workspaceRoot: host.workspaceRoot })
  cleanups.push(() => reboot.close())
  const files = await reboot.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  const other = await reboot.enroll({ listener: 'unix' })
  const first = await detail(files, a)
  expect(first.coordinator).toMatchObject({ startPending: true })
  expect(first.coordinator).not.toHaveProperty('starting')
  expect(JSON.stringify(first)).not.toContain(input.requestId)
  const retire = (device: TestDevice, project: string, data: object) =>
    device.request(page(project) + '/retire', { method: 'POST', body: data })
  const replace = await other.request(page(a) + '/messages', { method: 'POST', body: body(1, 1, 'should not run') })
  expect(replace.status).toBe(409)
  expect(await replace.json()).toMatchObject({ error: 'project-start-pending' })
  expect((await retire(other, a, write(1))).status).toBe(409)
  const abandon = { ...write(1), abandonStart: true }
  expect((await retire(files, a, abandon)).status).toBe(403)
  expect((await retire(other, a, { ...write(0), abandonStart: true })).status).toBe(409)
  const unverified = await retire(other, b, { ...write(1), abandonStart: true })
  expect(unverified.status).toBe(409)
  expect(await unverified.json()).toMatchObject({ error: 'project-start-unverified' })
  expect((await detail(other, b)).coordinator).toHaveProperty('startPending', true)
  expect((await retire(other, a, abandon)).status).toBe(200)
  expect((await retire(other, a, abandon)).status).toBe(200)
  const cleared = await detail(other, a)
  expect(cleared).toMatchObject({ revision: 2, milestone: 2, history: [], messages: [] })
  expect(cleared.coordinator).not.toHaveProperty('startPending')
  expect((await retire(other, a, { ...write(2), abandonStart: true })).status).toBe(409)
  expect((await other.request(page(a) + '/messages', { method: 'POST', body: input })).status).toBe(409)
  expect(seen).toHaveLength(0)
  await send(files, a, body(2, 2, 'first confirmed message'))
  await settle(files, a)
  expect(seen).toHaveLength(1)
  expect(seen[0].text).not.toContain(input.prompt)
  expect((await detail(other, a)).coordinator?.sessionId).toBeTruthy()
})

test.each(['startup', 'manual', 'missing membership'])('reconciles an accepted first turn after a restart (%s)', async recovery => {
  const { host, user, a, bind, options, seen } = await setup()
  await bind(a)
  const input = body(1, 1, 'accepted-once')
  const first = await send(user, a, input)
  await settle(user, a)
  const messagesBefore = seen.length
  const summaries = await user.json<AppSnapshot>('snapshot')
  const member = summaries.tasks.find(t => t.id === first.sessionId)?.projectCoordinatorOf
  expect(member).toMatchObject({ projectId: a, milestone: 1 })
  expect(member).not.toHaveProperty('startRequestId')
  await host.host.close()
  const file = join(host.dataDir, 'projects', 'coordinators.json')
  const state: {
    projects: Array<{
      projectId: string
      coordinator: { sessionId?: string; starting?: { key: string; hash: string; harnessId: string; requestId: string } }
    }>
    receipts: Array<{ key: string; hash: string; sessionId?: string }>
  } = JSON.parse(await readFile(file, 'utf8'))
  const receipt = state.receipts.find(r => r.sessionId === first.sessionId)!
  state.receipts = state.receipts.filter(r => r !== receipt)
  const slot = state.projects.find(row => row.projectId === a)!.coordinator
  delete slot.sessionId
  slot.starting = {
    key: receipt.key,
    hash: receipt.hash,
    harnessId: 'standard',
    requestId: projectRequestId(a, 1, summaries.device.id, input.requestId),
  }
  await writeFile(file, JSON.stringify(state))
  if (recovery === 'missing membership') await (await SessionMetaStore.open(host.dataDir)).remove(first.sessionId)
  const interrupted =
    recovery === 'manual' ? vi.spyOn(ProjectCoordinators.prototype, 'confirmStart').mockResolvedValueOnce(undefined) : undefined
  const reboot = await startTestHost({ ...options, dataDir: host.dataDir, workspaceRoot: host.workspaceRoot }).finally(() =>
    interrupted?.mockRestore(),
  )
  cleanups.push(() => reboot.close())
  const other = await reboot.enroll({ listener: 'unix' })
  const abandon = { ...write(1), abandonStart: true }
  const verify = () => other.request(page(a) + '/retire', { method: 'POST', body: abandon })
  if (recovery === 'missing membership') {
    const rejected = await verify()
    expect(rejected.status).toBe(409)
    expect(await rejected.json()).toMatchObject({ error: 'project-start-unverified' })
    expect(await detail(other, a)).toMatchObject({ milestone: 1, revision: 1, coordinator: { startPending: true }, messages: [] })
    expect(seen).toHaveLength(messagesBefore)
    return
  }
  if (recovery === 'manual') {
    expect((await detail(other, a)).coordinator?.startPending).toBe(true)
    expect((await verify()).status).toBe(200)
    expect((await verify()).status).toBe(200)
  } else expect((await verify()).status).toBe(409)
  const after = await detail(other, a)
  expect(after).toMatchObject({ milestone: 1, revision: 1, history: [] })
  expect(after.coordinator?.startPending).toBeUndefined()
  expect(after.coordinator?.sessionId).toBe(first.sessionId)
  expect(after.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['accepted-once'])
  expect(seen).toHaveLength(messagesBefore)
  expect((await send(other, a, body(1, 1, 'next'))).sessionId).toBe(first.sessionId)
  await settle(other, a)
  expect((await detail(other, a)).messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['accepted-once', 'next'])
  expect(seen).toHaveLength(messagesBefore + 1)
})

test('pages a single long coordinator turn without cutting Unicode, losing its head or returning tools', () => {
  const text = '开头' + '中'.repeat(66_000) + '👋' + '文'.repeat(63_999)
  const createdAt = new Date().toISOString()
  const source: Pick<TaskDetail, 'messages' | 'liveText'> = {
    liveText: 'a👋' + '结'.repeat(31_999),
    messages: [
      { id: 'u', role: 'user', text: '开工', createdAt },
      { id: 'tool', role: 'tool', text: 'hidden', createdAt },
      { id: 'a', role: 'assistant', text, createdAt },
    ],
  }
  const latest = projectMessages(source, null, undefined, 64_000, 'run')
  expect(latest.messages.map(item => item.id)).toEqual(['a', 'run'])
  expect(latest.messages[0]?.text).toBe('文'.repeat(63_999))
  expect(latest.messages[1]?.text).toBe('…' + '结'.repeat(31_999))
  expect(latest.olderEnd).toBeDefined()
  const older = projectMessages(source, 'a', latest.olderEnd, 64_000)
  const first = projectMessages(source, 'a', older.olderEnd, 64_000)
  expect(first.messages.map(item => item.id)).toEqual(['u', 'a'])
  expect([first, older, latest].map(data => data.messages.find(item => item.id === 'a')?.text).join('')).toBe(text)
  expect(first.hasOlder).toBeUndefined()
  expect(() => projectMessages(source, 'a', latest.olderEnd! - 1, 64_000)).toThrow()
  expect(() => projectMessages(source, 'tool', 1, 64_000)).toThrow()
  expect(() => projectMessages(source, null, 1)).toThrow()
  expect(() => projectMessages(source, 'a', text.length)).toThrow()
  expect(projectMessages(source, null, undefined).messages.at(-1)?.text).toBe(text)
})

test('books only the team lead in the same project item and keeps a retry from starting a second team', async () => {
  const { host, user, a, calls, bind } = await setup()
  const directory = join(host.root, 'alpha')
  const git = (...args: string[]) => promisify(execFile)('git', ['-c', 'core.hooksPath=/dev/null', '-C', directory, ...args])
  await git('init', '-b', 'main')
  await git('add', 'AGENTS.md')
  await git('-c', 'user.email=test@example.com', '-c', 'user.name=Fixture', 'commit', '-m', 'Initialize project')
  const { preset } = await user.json<{ preset: { id: string } }>('team-presets', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: '验收小组',
      splitWay: 'manual',
      notesShared: true,
      lead: { harnessId: 'standard' },
      roles: [
        { id: 'rol_check0000001', name: '复核', duty: '核对验收结果', harnessId: 'standard', owns: ['checks'] },
        { id: 'rol_notes0000002', name: '记录', duty: '整理说明', harnessId: 'standard', owns: ['docs'] },
      ],
    },
  })
  const item = await user.json<{ item: { id: string } }>('work/items', {
    method: 'POST',
    body: { requestId: randomUUID(), projectId: a, title: '双人验收' },
  })
  await bind(a)
  const choice = { id: 'D-03', choice: '保留本轮项目决定', milestone: 1, decidedAt: 1, goal: '核对本次验收' }
  const ledger = vi
    .spyOn(ProjectLedger.prototype, 'decision')
    .mockImplementation((project, id) => (project === a && id === item.item.id ? { ...choice } : undefined))
  cleanups.push(async () => {
    ledger.mockRestore()
  })
  calls.set('delegate team', {
    name: START_TEAM_PRESET,
    arguments: {
      projectId: a,
      presetId: preset.id,
      goal: '核对本次验收',
      workItemId: item.item.id,
      tasks: [
        { role: '复核', prompt: '核对说明' },
        { role: '记录', prompt: '记录验收' },
      ],
    },
  })
  const input = body(1, 1, 'delegate team')
  const turn = await send(user, a, input)
  const view = () => user.json<AppSnapshot>('snapshot')
  await expect.poll(async () => (await detail(user, a)).questions?.[0]?.dispatch?.tasks[0]?.roles.length, { timeout: 8000 }).toBe(3)
  const question = (await detail(user, a)).questions![0]
  expect(question.dispatch!.tasks[0]!.goal).toContain('[D-03] ' + choice.choice)
  expect((await view()).handoffs ?? []).toHaveLength(0)
  const confirm = {
    requestId: randomUUID(),
    answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }],
    dispatch: initialSelection(question.dispatch!.tasks),
  }
  const answer = 'tasks/' + turn.sessionId + '/questions/' + question.id + '/answer'
  choice.id = 'D-04'
  expect((await user.request(answer, { method: 'POST', body: { ...confirm, requestId: randomUUID() } })).status).toBe(409)
  expect((await view()).handoffs ?? []).toHaveLength(0)
  choice.id = 'D-03'
  await user.json(answer, { method: 'POST', body: confirm })
  await expect
    .poll(
      async () => {
        const current = await detail(user, a)
        return (await view()).teams?.[0]?.leadSessionId ? 'ready' : current.questions?.length ? 'waiting' : current.messages.at(-1)?.text
      },
      { timeout: 15_000 },
    )
    .toBe('ready')
  const first = await view()
  expect(first.handoffs).toHaveLength(1)
  const handoff = first.handoffs![0]
  const lead = await user.json<TaskDetail>('tasks/' + handoff.targetSessionId)
  expect(lead.messages.find(m => m.role === 'user')?.text).toContain('[D-03] ' + choice.choice + '\n')
  // The team's two members also own one task apiece. Only its lead joins the original item.
  expect(first.items).toHaveLength(3)
  expect(first.items!.find(row => row.id === item.item.id)).toMatchObject({
    id: item.item.id,
    projectId: a,
    sessionIds: [handoff.targetSessionId],
    dispatchedSessionIds: [handoff.targetSessionId],
  })
  expect(first.teams?.[0]?.leadSessionId).toBe(handoff.targetSessionId)
  await expect.poll(async () => (await view()).teams?.[0]?.members.filter(m => m.sessionId).length, { timeout: 15_000 }).toBe(2)
  expect(await send(user, a, input)).toEqual(turn)
  const after = await view()
  expect(after.teams).toHaveLength(1)
  expect(after.handoffs).toHaveLength(1)
  expect(after.items).toHaveLength(3)
  for (const member of after.teams![0].members) {
    expect(after.tasks.find(t => t.id === member.sessionId)?.workspaceId).toBe(a)
    expect(after.items?.find(row => row.id === member.itemId)?.sessionIds).toEqual([member.sessionId])
  }
}, 45_000)

test('returns only live project text against the exact authorized base, and sends a whole page again at settlement', async () => {
  const { user, a, bind, wait } = await setup()
  let second!: () => void
  let finish!: () => void
  wait.set(
    'second',
    new Promise<void>(release => {
      second = release
    }),
  )
  wait.set(
    'finish',
    new Promise<void>(release => {
      finish = release
    }),
  )
  try {
    await bind(a)
    await user.json(memories(a), { method: 'POST', body: { ...write(1), text: '项目约定'.repeat(900) } })
    await send(user, a, body(2, 1, 'stream-project'))
    await expect.poll(async () => (await detail(user, a)).messages.at(-1)?.text).toBe('正在核对')
    const first = await detail(user, a)
    const tag = first.readTag!
    expect(tag).toMatch(/^"pj-/u)
    const conditional = (value: string) => user.request(page(a) + '?live=1', { headers: { 'if-none-match': value } })
    const same = await conditional(tag)
    expect(same.status).toBe(304)
    expect(await same.text()).toBe('')
    expect(same.headers.get('etag')).toBe(tag)
    second()
    await expect.poll(async () => (await detail(user, a)).messages.at(-1)?.text).toContain('接着检查结果')
    const response = await conditional(tag)
    const partial: ProjectCoordinatorDetail & { progress?: boolean } = await response.json()
    expect(partial.progress).toBe(true)
    expect(partial.readTag).toBe(response.headers.get('etag'))
    expect(partial.readTag).not.toBe(tag)
    expect(partial.messages).toEqual([
      { id: first.messages.at(-1)!.id, role: 'assistant', text: '正在核对，接着检查结果。', streaming: true },
    ])
    expect(partial).not.toHaveProperty('memories')
    expect(Buffer.byteLength(JSON.stringify(partial))).toBeLessThan(Buffer.byteLength(JSON.stringify(first)) / 10)
    const reset = await conditional('"out-of-date"')
    const restored: ProjectCoordinatorDetail = await reset.json()
    expect(restored.memories).toHaveLength(1)
    finish()
    await settle(user, a)
    const done = await conditional(partial.readTag!)
    const full: ProjectCoordinatorDetail = await done.json()
    expect(full.memories).toHaveLength(1)
    expect(full.messages.map(message => message.id)).toEqual(first.messages.map(message => message.id))
    expect(full.messages.at(-1)?.streaming).toBeUndefined()
    expect(full.readTag).toBeUndefined()
  } finally {
    second()
    finish()
  }
}, 25_000)

test('accounts for native JSON escaping without discarding decisions or the head of a long reply', () => {
  const createdAt = new Date().toISOString()
  const records = Array.from({ length: 64 }, () => ({ id: randomUUID(), text: '"'.repeat(4096), createdAt }))
  const rows = {
    projectId: 'demo',
    revision: 1,
    milestone: 1,
    memories: records,
    memoryCount: records.length,
    history: [],
    questions: [
      {
        id: 'check',
        toolCallId: 'call',
        state: 'pending' as const,
        prompt: '确认',
        questions: [{ id: 'one', label: '继续吗', multiple: false, options: [{ id: 'ok', label: '继续' }] }],
      },
    ],
  }
  const text = '始' + '\u0001'.repeat(64_000)
  const source: Pick<TaskDetail, 'messages' | 'liveText'> = {
    liveText: '\u0001'.repeat(32_000),
    messages: [{ id: 'reply', role: 'assistant', text, createdAt }],
  }
  const projected = nativeProjectPage(rows, units => projectMessages(source, null, undefined, units, 'run'))
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(1_048_576)
  expect(projected.memories).toEqual(records)
  expect(projected.questions).toEqual(rows.questions)
  expect(projected.messages.at(-1)?.streaming).toBe(true)
  const previous = projectMessages(source, 'reply', projected.olderEnd, 64_000)
  expect(previous.messages[0].text + projected.messages[0].text).toBe(text)
  expect(() => nativeProjectPage({ ...rows, history: [], goal: '\u0001'.repeat(180_000) }, () => ({ messages: [] }))).toThrow(/读取上限/u)
})

test('anchors a coordinator proposal to its project, preventing a hidden coordinator card or a suggestion for another project', async () => {
  const { host, user, a, b, calls, bind } = await setup()
  const work = await host.enroll({ listener: 'unix', dataScope: 'work', scopes: ['view', 'run'] })
  await bind(a)
  const todo = { title: '检查交付', prompt: '检查是否已生成交付记录。' }
  calls.set('another', { name: 'propose_todo', arguments: { ...todo, project: b } })
  calls.set('card', { name: 'propose_card', arguments: { title: '隐藏的统筹会话', target: 'session' } })
  calls.set('here', { name: 'propose_todo', arguments: todo })
  for (const input of ['another', 'card', 'here']) {
    await send(user, a, body(1, 1, input))
    await settle(user, a)
  }
  const proposals = (await user.json<AppSnapshot>('snapshot')).workProposals
  expect(proposals).toHaveLength(1)
  expect(proposals![0]).toMatchObject({ kind: 'todo', entries: [{ projectId: a, state: 'pending', title: todo.title }] })
  expect((await work.json<AppSnapshot>('snapshot')).workProposals ?? []).toHaveLength(0)
  expect((await user.json<AppSnapshot>('snapshot')).items ?? []).toHaveLength(0)
  const suggestion = proposals![0]
  const endpoint = 'work/proposals/' + suggestion.id
  for (const op of ['accept', 'dismiss']) {
    const wrong = await user.request(endpoint + '/' + op, {
      method: 'POST',
      body: { ...write(suggestion.revision), expectedWorkspaceId: b },
    })
    expect(wrong.status).toBe(409)
  }
  const bodyForProject = { ...write(suggestion.revision), expectedWorkspaceId: a }
  const wrong = await user.request(endpoint + '/accept', {
    method: 'POST',
    body: { ...bodyForProject, entries: [{ index: 0, projectId: b }] },
  })
  expect(wrong.status).toBe(409)
  for (let attempt = 0; attempt < 2; attempt++) {
    await user.json(endpoint + '/accept', { method: 'POST', body: { ...bodyForProject, entries: [{ index: 0 }] } })
  }
  const accepted = await user.json<AppSnapshot>('snapshot')
  expect(accepted.items).toMatchObject([{ title: todo.title, sessionIds: [], projectId: a }])
})

test('keeps approved excerpts separate, projects only confirmed text, and checks a proposal with no tools', async () => {
  const { host, user, a, b, agent, seen } = await setup()
  const files = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  const work = await host.enroll({ listener: 'unix', dataScope: 'work', scopes: ['view', 'run'] })
  const url = 'workspaces/' + a + '/'
  const read = () => user.json<import('@latch-code/protocol').ProjectLedgerView>(url + 'ledger')
  const { sessionId } = await user.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), workspaceId: a, mode: 'agent', prompt: 'retain-only-in-the-source' },
  })
  const task = () => user.json<TaskDetail>('tasks/' + sessionId)
  await expect.poll(async () => (await task()).summary.status).toBe('idle')
  const messageId = (await task()).messages[0]!.id
  const entry = { ...write(0), milestone: 0, kind: 'excerpt', sessionId, messageId, text: 'Only this sentence' }
  const add = { method: 'POST', body: entry }
  expect((await work.request(url + 'ledger')).status).toBe(403)
  expect((await files.request(url + 'excerpts', add)).status).toBe(403)
  const first = await user.json(url + 'excerpts', add)
  expect(await user.json(url + 'excerpts', add)).toEqual(first)
  expect((await user.request(url + 'excerpts', { ...add, body: { ...entry, text: 'changed' } })).status).toBe(409)
  expect((await read()).excerpts[0]).toMatchObject({ id: 'N-01', text: entry.text, source: { sessionId, messageId } })
  const redacted = JSON.stringify(await files.json(url + 'ledger'))
  expect(redacted).not.toContain(sessionId)
  expect(redacted).not.toContain('retain-only-in-the-source')
  expect(redacted).toContain(entry.text)
  expect(JSON.stringify(await user.json('workspaces/' + b + '/ledger'))).not.toContain(entry.text)
  const { room } = await user.json<{ room: import('@latch-code/protocol').AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: { requestId: randomUUID(), title: 'Ideas', memberIds: [agent.id] },
  })
  const roomId = room.room.id
  const { message } = await user.json<{ message: { id: string } }>('agent-rooms/' + roomId + '/messages', {
    method: 'POST',
    body: { requestId: randomUUID(), text: 'not included in the proposal' },
  })
  const proposal = await user.json<{ id: string }>(url + 'proposals', {
    method: 'POST',
    body: { ...write(1), kind: 'proposal', milestone: 0, title: 'Verify', text: 'Just this action', roomId, messageId: message.id },
  })
  const path = url + 'proposals/' + proposal.id + '/transition'
  const transition = (action: string, revision: number, owner?: string) => ({
    method: 'POST',
    body: { ...write(revision), kind: 'transition', milestone: 0, proposalId: proposal.id, action, ...(owner ? { owner } : {}) },
  })
  expect((await read()).proposals[0]).toMatchObject({ state: 'open' })
  await user.json(path, transition('accept', 2))
  expect((await read()).proposals[0]).toMatchObject({ no: 1, state: 'unassigned' })
  expect((await user.request(path, transition('start-readonly', 3, agent.id))).status).toBe(409)
  await user.json(path, transition('assign', 3, agent.id))
  expect((await read()).proposals[0]?.sessionId).toBeUndefined()
  const start = transition('start-readonly', 4, agent.id)
  const receipt = await user.json(path, start)
  expect(await user.json(path, start)).toEqual(receipt)
  await expect.poll(async () => (await read()).proposals[0]?.state).toBe('pending_verify')
  const ready = await read()
  const child = ready.proposals[0]!.sessionId!
  const limited = (await files.json<import('@latch-code/protocol').ProjectLedgerView>(url + 'ledger')).proposals[0]!
  expect(limited).toMatchObject({ state: 'pending_verify', owner: 'agent', result: '收到' })
  expect(JSON.stringify(limited)).not.toContain(child)
  expect(JSON.stringify(limited)).not.toContain(agent.id)
  expect(limited.source).toBeUndefined()
  const original = HarnessHub.prototype.detail
  const outage = vi.spyOn(HarnessHub.prototype, 'detail').mockImplementation(async function (this: HarnessHub, id) {
    if (id === child) throw new AppError(503, 'agent-write-unknown', '暂时不可读。')
    return original.call(this, id)
  })
  try {
    const partial = await read()
    expect(partial.excerpts[0]?.text).toBe(entry.text)
    expect(partial.proposals[0]).toMatchObject({ state: 'running', unavailable: true })
    expect(partial.proposals[0]?.failed).toBeUndefined()
    expect((await user.request(path, transition('retry', ready.revision))).status).toBe(503)
    expect((await user.request(path, transition('complete', ready.revision))).status).toBe(503)
  } finally {
    outage.mockRestore()
  }
  const calls = seen.filter(x => x.text.includes('Just this action'))
  expect(calls).toHaveLength(1)
  expect(calls[0]?.tools).toEqual([])
  expect(calls[0]?.text).not.toMatch(/not included in the proposal|personal-only-brief|Only this sentence/)
  await user.json(path, transition('complete', ready.revision))
  expect((await read()).proposals[0]).toMatchObject({ state: 'completed', result: '收到' })
  expect((await task()).summary.status).toBe('idle')
})

test('records a room decision once, links its task without starting a run and requires the decision in the delivery', async () => {
  const { user, a: projectId, agent, bind, seen } = await setup()
  await bind(projectId)
  const { milestone } = await detail(user, projectId)
  const { item } = await user.json<import('@latch-code/protocol').WorkItemAnswer>('work/items', {
    method: 'POST',
    body: { requestId: randomUUID(), projectId, title: '验证重连', prompt: '核对重复写入。', harnessId: 'standard' },
  })
  const audience = [agent.id]
  const { room } = await user.json<{ room: import('@latch-code/protocol').AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: { requestId: randomUUID(), title: '重连聊天室', memberIds: audience, workspaceId: projectId },
  })
  const path = 'agent-rooms/' + room.room.id
  const read = () => user.json<import('@latch-code/protocol').AgentRoomDetail>(path)
  const plan = { audience, workspaceId: projectId }
  await user.json(path + '/messages', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      text: 'project-decision-question-fixture',
      plan: { ...plan, mode: 'single', responders: audience },
    },
  })
  await expect
    .poll(async () => (await read()).messages.find(m => m.author.kind === 'agent' && m.status === 'completed')?.id, { timeout: 10000 })
    .toBeTruthy()
  const replyToId = (await read()).messages.find(m => m.author.kind === 'agent' && m.status === 'completed')!.id
  const choice = '长期离线保留草稿'
  const request = {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      text: choice,
      replyToId,
      plan: { ...plan, mode: 'decision', responders: [], decisionFor: { milestone, workItemId: item.id } },
    },
  }
  const before = seen.length
  const stale = { ...request.body, requestId: randomUUID(), plan: { ...request.body.plan, decisionFor: { milestone: milestone + 1 } } }
  expect((await user.request(path + '/messages', { method: 'POST', body: stale })).status).toBe(409)
  expect((await read()).room.decision).toBeUndefined()
  const { message } = await user.json<{ message: { id: string } }>(path + '/messages', request)
  expect((await user.request(path + '/messages', request)).status).toBe(200)
  const after = await read()
  expect(after.room.decision).toBeUndefined()
  expect(after.messages.filter(m => m.plan?.mode === 'decision')).toHaveLength(1)
  const ledger = await user.json<import('@latch-code/protocol').ProjectLedgerView>('workspaces/' + projectId + '/ledger')
  expect(ledger.decisions).toEqual([
    expect.objectContaining({
      id: 'D-01',
      milestone,
      choice,
      workItemId: item.id,
      source: { roomId: room.room.id, messageId: message.id },
    }),
  ])
  const proof = await user.json<import('@latch-code/protocol').ProjectProofAnswer>(
    'work/items/' + item.id + '/proof?projectId=' + projectId,
  )
  expect(proof.proof).toMatchObject({ version: 1, waitingFor: 'delivery', decision: { id: 'D-01', choice, milestone } })
  // The original room request already succeeded. A change of milestone cannot invalidate that receipt.
  await user.json(page(projectId) + '/retire', { method: 'POST', body: write((await detail(user, projectId)).revision) })
  expect((await detail(user, projectId)).milestone).not.toBe(milestone)
  expect((await user.request(path + '/messages', request)).status).toBe(200)
  const again = await user.json<import('@latch-code/protocol').ProjectLedgerView>('workspaces/' + projectId + '/ledger')
  expect(again.decisions).toEqual(ledger.decisions)
  expect((await user.json<import('@latch-code/protocol').WorkItemAnswer>('work/items/' + item.id)).item.sessionIds).toEqual([])
  expect(seen).toHaveLength(before)
}, 30000)

test('files a saved room answer in its original project only on request, without sending or running it twice', async () => {
  const { host, user, a: projectId, b: otherProject, agent, bind, seen } = await setup()
  await bind(projectId)
  const { milestone } = await detail(user, projectId)
  const audience = [agent.id]
  const { room } = await user.json<{ room: import('@latch-code/protocol').AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: { requestId: randomUUID(), title: '讨论', memberIds: audience, workspaceId: projectId },
  })
  const roomId = room.room.id
  const path = 'agent-rooms/' + roomId
  const read = () => user.json<import('@latch-code/protocol').AgentRoomDetail>(path)
  const readLedger = () => user.json<import('@latch-code/protocol').ProjectLedgerView>('workspaces/' + projectId + '/ledger')
  await user.json(path + '/messages', {
    method: 'POST',
    body: { requestId: randomUUID(), text: 'project-decision-question-fixture' },
  })
  await expect
    .poll(async () => (await read()).messages.find(m => m.author.kind === 'agent' && m.status === 'completed')?.id, { timeout: 10000 })
    .toBeTruthy()
  const replyToId = (await read()).messages.find(m => m.author.kind === 'agent' && m.status === 'completed')!.id
  const choice = '保留草稿并核对回执。'
  const { message } = await user.json<{ message: { id: string } }>(path + '/messages', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      text: choice,
      replyToId,
      plan: { audience, workspaceId: projectId, mode: 'answer', responders: audience },
    },
  })
  await expect
    .poll(async () => (await read()).messages.find(m => m.triggerMessageId === message.id)?.status, { timeout: 10000 })
    .toBe('completed')
  const before = await readLedger()
  expect(before.decisions).toEqual([])
  const completed = await read()
  const calls = seen.length
  const endpoint = 'workspaces/' + projectId + '/decisions'
  const input = { ...write(before.revision), kind: 'decision', roomId, messageId: message.id, milestone }
  const request = { method: 'POST', body: input }
  const files = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  expect((await files.request(endpoint, request)).status).toBe(403)
  expect(
    (await user.request('workspaces/' + otherProject + '/decisions', { method: 'POST', body: { ...input, milestone: 0 } })).status,
  ).toBe(409)
  expect((await user.request(endpoint, { method: 'POST', body: { ...input, messageId: replyToId } })).status).toBe(409)
  expect((await user.request(endpoint, { method: 'POST', body: { ...input, choice: '伪造决定' } })).status).toBe(400)
  const receipt = await user.json(endpoint, request)
  expect(await user.json(endpoint, request)).toEqual(receipt)
  const ledger = await readLedger()
  expect(ledger.decisions).toEqual([expect.objectContaining({ choice, source: { roomId, messageId: message.id } })])
  expect((await user.request(endpoint, { method: 'POST', body: { ...input, ...write(ledger.revision) } })).status).toBe(409)
  expect((await read()).messages).toEqual(completed.messages)
  expect(seen).toHaveLength(calls)
}, 30000)

test('recovers an uncertain proposal launch across milestones without starting another session and explicitly withdraws a missing launch', async () => {
  const { host, user, a: projectId, agent, bind, seen } = await setup()
  const limited = await host.enroll({ listener: 'unix', dataScope: 'files', scopes: ['view', 'run'] })
  const root = 'workspaces/' + projectId + '/'
  const read = () => user.json<import('@latch-code/protocol').ProjectLedgerView>(root + 'ledger')
  const { room } = await user.json<{ room: import('@latch-code/protocol').AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: { requestId: randomUUID(), title: 'Recovery', memberIds: [agent.id] },
  })
  const roomId = room.room.id
  const { message } = await user.json<{ message: { id: string } }>('agent-rooms/' + roomId + '/messages', {
    method: 'POST',
    body: { requestId: randomUUID(), text: 'Do not copy the conversation.' },
  })
  const { id } = await user.json<{ id: string }>(root + 'proposals', {
    method: 'POST',
    body: { ...write(0), kind: 'proposal', milestone: 0, title: 'Check', text: 'One reviewed launch only', roomId, messageId: message.id },
  })
  const path = root + 'proposals/' + id + '/transition'
  const transition = (action: string, revision: number, owner?: string) => ({
    method: 'POST',
    body: { ...write(revision), kind: 'transition', milestone: 0, proposalId: id, action, ...(owner ? { owner } : {}) },
  })
  await user.json(path, transition('accept', 1))
  await user.json(path, transition('assign', 2, agent.id))
  const launches = () => seen.filter(call => call.text.includes('One reviewed launch only'))
  const lost = new AppError(503, 'agent-write-unknown', '结果未知。')
  const prior = ProjectLedger.prototype.write
  const reservation = vi.spyOn(ProjectLedger.prototype, 'write').mockImplementationOnce(async function (this: ProjectLedger, ...args) {
    await prior.apply(this, args)
    throw lost
  })
  const missing = transition('start-readonly', 3, agent.id)
  try {
    expect((await user.request(path, missing)).status).toBe(503)
  } finally {
    reservation.mockRestore()
  }
  expect((await user.request(path, missing)).status).toBe(503)
  const abandon = transition('retry', 4)
  expect((await limited.request(path, abandon)).status).toBe(403)
  await user.json(path, abandon)
  expect((await read()).proposals[0]?.state).toBe('assigned')
  expect((await user.request(path, missing)).status).toBe(409)
  expect(launches()).toHaveLength(0)
  const accepted = transition('start-readonly', 5, agent.id)
  const publication = vi.spyOn(ProjectLedger.prototype, 'commitSession').mockRejectedValueOnce(lost)
  try {
    expect((await user.request(path, accepted)).status).toBe(503)
  } finally {
    publication.mockRestore()
  }
  await expect.poll(launches, { timeout: 10000 }).toHaveLength(1)
  expect((await read()).proposals[0]?.sessionId).toBeUndefined()
  await bind(projectId)
  expect((await detail(user, projectId)).milestone).toBe(1)
  expect((await limited.request(path, accepted)).status).toBe(403)
  const receipt = await user.json(path, accepted)
  expect(await user.json(path, accepted)).toEqual(receipt)
  await expect.poll(async () => (await read()).proposals[0]?.state, { timeout: 10000 }).toBe('pending_verify')
  expect((await read()).proposals[0]?.sessionId).toBeTruthy()
  expect(launches()).toHaveLength(1)
}, 30000)
