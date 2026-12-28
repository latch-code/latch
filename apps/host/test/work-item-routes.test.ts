import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as files from '@latch-code/core/node-kit'
import { reviewedReply } from '@latch-code/protocol'
import type {
  AppSnapshot,
  TaskDetail,
  ProjectProofAnswer,
  SessionReviewList,
  WorkItem,
  WorkItemAnswer,
  WorkItemStartAnswer,
} from '@latch-code/protocol'
import { ProjectLedger } from '../src/project-ledger.ts'
import { readProjectProof } from '../src/project-proofs.ts'
import { AppError, type HarnessPlugin, type ModelProvider } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { WORK_RECEIPT_TTL_MS, WorkItemStore } from '../src/work-items.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { storedSessionFile } from './helpers/stored-sessions.ts'

const hosts: TestHost[] = []
const folders: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of hosts.splice(0)) await host.close()
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true })
})

const SLOW = { timeout: 30_000 }

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

/** A Host whose start directory is a repository, with the fake ACP agent defined from this Mac. */
async function fixture(directories: { dataDir: string; workspaceRoot: string } | Record<string, never> = {}) {
  const t = await startTestHost(directories)
  hosts.push(t)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: t.workspaceRoot, stdio: 'pipe' })
  if (!(await stat(join(t.workspaceRoot, '.git')).catch(() => undefined))) {
    git('init', '-q', '-b', 'main')
    await writeFile(join(t.workspaceRoot, 'tracked.txt'), 'committed\n')
    git('add', '.')
    git('commit', '-q', '-m', 'first')
  }
  const owner = await t.enroll({ listener: 'unix' })
  await owner.confirmedJson('agents', { body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT] } })
  return { t, owner }
}

const errorOf = async (response: Response) => ({ status: response.status, error: ((await response.json()) as { error: string }).error })
const items = async (device: TestDevice) => (await device.json<AppSnapshot>('snapshot')).items ?? []
const listed = async (device: TestDevice, sessionId: string) =>
  (await device.json<AppSnapshot>('snapshot')).tasks.find(task => task.id === sessionId)

async function create(device: TestDevice, body: Record<string, unknown> = {}): Promise<WorkItem> {
  const { item } = await device.json<WorkItemAnswer>('work/items', {
    method: 'POST',
    body: { requestId: randomUUID(), title: '给 README 加一节', prompt: 'shell-edit', harnessId: 'fake', ...body },
  })
  return item
}

/** 开始 as the person saw the 待办: its current revision unless the test names one. */
async function start(device: TestDevice, id: string, body: Record<string, unknown> = {}) {
  const seen = await device.request(`work/items/${id}`)
  const baseRevision = seen.ok ? ((await seen.json()) as WorkItemAnswer).item.revision : 1
  return device.confirmed(`work/items/${id}/start`, {
    method: 'POST',
    body: { requestId: randomUUID(), mode: 'agent', baseRevision, ...body },
  })
}

async function audited(t: TestHost, action: string): Promise<Array<{ detail: Record<string, unknown> }>> {
  const log = await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  return log
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
    .filter(entry => entry.action === action)
}

async function hostWithStoredMember() {
  const root = await mkdtemp(join(tmpdir(), 'latch-items-prune-'))
  folders.push(root)
  const directories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
  await mkdir(join(directories.dataDir, 'work'), { recursive: true, mode: 0o700 })
  await mkdir(directories.workspaceRoot, { recursive: true })
  const at = new Date().toISOString()
  const id = `itm_${'P'.repeat(22)}`
  await writeFile(
    join(directories.dataDir, 'work', 'items.json'),
    JSON.stringify({
      version: 1,
      items: [{ id, title: '旧的', prompt: '', sessionIds: ['task-gone'], startScope: 'all', createdAt: at, updatedAt: at, revision: 1 }],
      receipts: [],
    }),
    { mode: 0o600 },
  )
  const t = await startTestHost(directories)
  hosts.push(t)
  return { t, id }
}

describe('待办 records', () => {
  it('makes, reads, edits, closes and deletes a 待办; a retry gets the same one', SLOW, async () => {
    const { t, owner } = await fixture()
    const requestId = randomUUID()
    const body = { requestId, title: '  给 README 加一节 ', prompt: '写一节安装说明', tags: [' docs ', 'docs'], priority: 'high' }
    const first = await owner.request('work/items', { method: 'POST', body })
    expect(first.status).toBe(201)
    const { item } = (await first.json()) as WorkItemAnswer
    expect(item).toMatchObject({
      id: expect.stringMatching(/^itm_[A-Za-z0-9_-]{22}$/u),
      title: '给 README 加一节',
      prompt: '写一节安装说明',
      tags: ['docs'],
      priority: 'high',
      sessionIds: [],
      revision: 1,
      board: { group: 'todo' },
    })
    // A retry answers the same 待办; another body under the same request ID is a conflict.
    expect((await owner.json<WorkItemAnswer>('work/items', { method: 'POST', body })).item.id).toBe(item.id)
    expect(await errorOf(await owner.request('work/items', { method: 'POST', body: { ...body, title: '别的' } }))).toEqual({
      status: 409,
      error: 'request-conflict',
    })
    // The snapshot lists it without its prompt; GET carries the prompt.
    const [summary] = await items(owner)
    expect(summary).toMatchObject({ id: item.id, hasPrompt: true, board: { group: 'todo' } })
    expect(summary).not.toHaveProperty('prompt')
    expect((await owner.json<WorkItemAnswer>(`work/items/${item.id}`)).item.prompt).toBe('写一节安装说明')

    const edited = await owner.json<WorkItemAnswer>(`work/items/${item.id}`, {
      method: 'PATCH',
      body: { baseRevision: 1, prompt: '改过的要求', priority: 'mid', projectId: 'default' },
    })
    expect(edited.item).toMatchObject({ prompt: '改过的要求', revision: 2, projectId: 'default' })
    expect(edited.item).not.toHaveProperty('priority')
    expect(await errorOf(await owner.request(`work/items/${item.id}`, { method: 'PATCH', body: { baseRevision: 1, title: 'x' } }))).toEqual(
      {
        status: 409,
        error: 'item-changed',
      },
    )
    const closed = await owner.json<WorkItemAnswer>(`work/items/${item.id}`, { method: 'PATCH', body: { baseRevision: 2, closed: true } })
    expect(closed.item).toMatchObject({ closedAt: expect.any(String), board: { group: 'done' } })
    const reopened = await owner.json<WorkItemAnswer>(`work/items/${item.id}`, {
      method: 'PATCH',
      body: { baseRevision: 3, closed: false },
    })
    expect(reopened.item.board).toEqual({ group: 'todo' })
    expect(reopened.item).not.toHaveProperty('closedAt')
    expect((await audited(t, 'work.item.closed')).map(entry => entry.detail)).toEqual([
      { itemId: item.id, closed: true },
      { itemId: item.id, closed: false },
    ])
    expect((await audited(t, 'work.item.changed')).map(entry => entry.detail.op)).toEqual(['created', 'edited'])
    // Ids and hashes only: the title and prompt never reach the audit log.
    const log = await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8')
    expect(log).not.toContain('README')
    expect(log).not.toContain('改过的要求')

    const file = join(t.dataDir, 'work', 'items.json')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect((await owner.request(`work/items/${item.id}`, { method: 'DELETE', body: { baseRevision: 4 } })).status).toBe(200)
    expect(await items(owner)).toEqual([])
    expect(await errorOf(await owner.request(`work/items/${item.id}`))).toEqual({ status: 404, error: 'item-not-found' })
  })

  it('looks up only this device’s original creation receipt, never creating an item on a missing receipt', SLOW, async () => {
    let now = Date.now()
    const t = await startTestHost({ now: () => now })
    hosts.push(t)
    const owner = await t.enroll({ listener: 'unix' })
    const other = await t.enroll({ listener: 'unix' })
    const viewer = await t.enroll({ listener: 'unix', scopes: ['view'] })
    const body = { requestId: randomUUID(), title: '保存待办', prompt: '稍后再开始' }
    const lookup = (device: TestDevice, input = body) => device.request('work/items/retry-create', { method: 'POST', body: input })
    expect(await errorOf(await lookup(owner))).toEqual({ status: 409, error: 'item-create-unconfirmed' })
    expect(await items(owner)).toHaveLength(0)
    const { item: made } = await owner.json<WorkItemAnswer>('work/items', { method: 'POST', body })
    expect(await (await lookup(owner)).json()).toMatchObject({ item: { id: made.id, sessionIds: [] }, requestId: body.requestId })
    expect(await errorOf(await lookup(owner, { ...body, prompt: 'different' }))).toEqual({ status: 409, error: 'request-conflict' })
    expect(await errorOf(await lookup(other))).toEqual({ status: 409, error: 'item-create-unconfirmed' })
    expect((await lookup(viewer)).status).toBe(403)
    now += WORK_RECEIPT_TTL_MS + 1
    await owner.renew()
    expect(await errorOf(await lookup(owner))).toEqual({ status: 409, error: 'item-create-unconfirmed' })
    expect((await items(owner)).map(item => item.id)).toEqual([made.id])
    expect((await audited(t, 'work.item.changed')).map(entry => entry.detail.op)).toEqual(['created'])
  })
  it('refuses titles and prompts it cannot keep, and every write from a device that may only view', SLOW, async () => {
    const { t, owner } = await fixture()
    const post = (body: Record<string, unknown>) =>
      owner.request('work/items', { method: 'POST', body: { requestId: randomUUID(), title: 't', ...body } })
    for (const [body, error] of [
      [{ title: '' }, 'item-title-invalid'],
      [{ title: 'a\nb' }, 'item-title-invalid'],
      [{ title: 'x'.repeat(121) }, 'item-title-invalid'],
      [{ title: 'key AKIAABCDEFGHIJKLMNOP' }, 'item-secret'],
      [{ prompt: 'use sk-ant-api03-' + 'a'.repeat(90) }, 'item-secret'],
      [{ prompt: 'x'.repeat(16_001) }, 'item-prompt-invalid'],
      [{ prompt: 'bell\u0007' }, 'item-prompt-invalid'],
      [{ tags: Array.from({ length: 9 }, (_, index) => `t${index}`) }, 'tag-limit'],
      [{ projectId: 'missing' }, 'workspace-unavailable'],
      [{ priority: 'urgent' }, 'invalid-input'],
      [{ owner: 'someone' }, 'invalid-input'],
    ] as const)
      expect(await errorOf(await post(body)), JSON.stringify(body).slice(0, 60)).toEqual({ status: 400, error })
    const item = await create(owner)
    const viewer = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
    expect((await viewer.request(`work/items/${item.id}`)).status).toBe(200)
    for (const response of [
      await viewer.request('work/items', { method: 'POST', body: { requestId: randomUUID(), title: 't' } }),
      await viewer.request(`work/items/${item.id}`, { method: 'PATCH', body: { baseRevision: 1, closed: true } }),
      await viewer.request(`work/items/${item.id}`, { method: 'DELETE', body: { baseRevision: 1 } }),
      await viewer.request(`work/items/${item.id}/start`, { method: 'POST', body: { requestId: randomUUID() } }),
      await viewer.request(`work/items/${item.id}/sessions`, { method: 'POST', body: { sessionId: 'task-x' } }),
    ])
      expect(response.status).toBe(403)
  })

  it('starts through the same checks, confirmations and start audits as POST /tasks', SLOW, async () => {
    const { t, owner } = await fixture()
    const remote = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'all' })
    const viewer = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'] })
    const routes = {
      tasks: (device: TestDevice, body: Record<string, unknown>) =>
        device.confirmed('tasks', {
          method: 'POST',
          body: { requestId: randomUUID(), prompt: 'shell-edit', mode: 'agent', harnessId: 'fake', workspaceId: 'default', ...body },
        }),
      item: async (device: TestDevice, body: Record<string, unknown>) => {
        const item = await create(owner, { projectId: 'default' })
        return start(device, item.id, body)
      },
    }
    const outcomes: Record<string, unknown[]> = {}
    for (const [name, route] of Object.entries(routes)) {
      const seen: unknown[] = []
      seen.push(await errorOf(await route(viewer, {})))
      seen.push(await errorOf(await route(owner, { workspaceId: 'missing' })))
      seen.push(await errorOf(await route(owner, { worktree: true })))
      seen.push(await errorOf(await route(owner, { harnessId: 'nope' })))
      const requested = (await audited(t, 'task.l3.start-requested')).length
      const response = await route(owner, {})
      expect(response.status, name).toBe(201)
      const { sessionId } = (await response.json()) as { sessionId: string }
      const started = await audited(t, 'task.l3.started')
      seen.push((await audited(t, 'task.l3.start-requested')).length - requested)
      seen.push(started.filter(entry => entry.detail.sessionId === sessionId).length)
      // The same session, whichever device asks next, is started from that device's own scope and confirmations.
      seen.push((await route(remote, {})).status)
      outcomes[name] = seen
    }
    expect(outcomes.item).toEqual(outcomes.tasks)
    expect(outcomes.tasks).toEqual([
      { status: 403, error: expect.any(String) },
      { status: 400, error: 'workspace-unavailable' },
      { status: 400, error: 'worktree-project' },
      { status: 409, error: 'harness-unavailable' },
      1,
      1,
      201,
    ])
  })

  it('honors choosing the project folder over a suggested worktree and keeps that choice in the receipt', SLOW, async () => {
    const { owner } = await fixture()
    const item = await create(owner, { projectId: 'default', worktree: 'new' })
    expect((await start(owner, item.id, {})).status).toBe(400)
    const requestId = randomUUID()
    const body = { requestId, baseRevision: item.revision, worktree: false }
    const first = await start(owner, item.id, body)
    expect(first.status).toBe(201)
    const { sessionId }: WorkItemStartAnswer = await first.json()
    expect(await (await start(owner, item.id, body)).json()).toMatchObject({ sessionId })
    expect((await start(owner, item.id, { requestId, baseRevision: item.revision })).status).toBe(409)
    expect((await listed(owner, sessionId))?.worktree).toBeUndefined()
  })

  it('starts a session into the 待办, moves with it, and answers a retry with the same session', SLOW, async () => {
    const { t, owner } = await fixture()
    const item = await create(owner, { projectId: 'default' })
    const requestId = randomUUID()
    const response = await start(owner, item.id, { requestId })
    expect(response.status).toBe(201)
    const answer = (await response.json()) as WorkItemStartAnswer
    expect(answer.item).toMatchObject({ sessionIds: [answer.sessionId], revision: 2 })
    const { sessionId } = answer
    expect((await audited(t, 'work.item.started')).map(entry => entry.detail)).toEqual([
      { itemId: item.id, requestHash: expect.any(String) },
    ])
    expect((await audited(t, 'work.item.changed')).at(-1)?.detail).toMatchObject({ itemId: item.id, op: 'joined', sessionId, revision: 2 })
    // The session says which 待办 it is in; the 待办 follows its session to 可交付 (the fake agent leaves a file).
    await expect.poll(async () => (await listed(owner, sessionId))?.itemId, SLOW).toBe(item.id)
    await expect.poll(async () => (await items(owner))[0]?.board.group, SLOW).toBe('deliver')
    // A retry starts nothing new; another body under the same request ID is a conflict, and nothing starts either.
    const again = await start(owner, item.id, { requestId, baseRevision: 1 })
    expect(((await again.json()) as WorkItemStartAnswer).sessionId).toBe(sessionId)
    expect(await errorOf(await start(owner, item.id, { requestId, baseRevision: 1, prompt: '别的' }))).toEqual({
      status: 409,
      error: 'request-conflict',
    })
    // A start on what the person saw before the latest change starts nothing.
    expect(await errorOf(await start(owner, item.id, { baseRevision: 1 }))).toEqual({ status: 409, error: 'item-changed' })
    expect((await owner.json<WorkItemAnswer>(`work/items/${item.id}`)).item.sessionIds).toEqual([sessionId])
    // Its prompt is read-only now; marking it done moves it to 已结束, reopening back.
    expect(
      await errorOf(await owner.request(`work/items/${item.id}`, { method: 'PATCH', body: { baseRevision: 2, prompt: '新的' } })),
    ).toEqual({ status: 409, error: 'item-started' })
    const done = await owner.json<WorkItemAnswer>(`work/items/${item.id}`, { method: 'PATCH', body: { baseRevision: 2, closed: true } })
    expect(done.item.board).toEqual({ group: 'done' })
    expect(await errorOf(await start(owner, item.id))).toEqual({ status: 409, error: 'item-closed' })
    // Neither a custom Agent nor a fork nor a plugin page starts from a 待办.
    for (const extra of [{ customAgentId: 'general' }, { forkOf: { taskId: sessionId, upToMessageId: 'm' } }, { via: 'x' }])
      expect(await errorOf(await start(owner, item.id, extra))).toEqual({ status: 400, error: 'invalid-input' })
  })

  it('keeps archived sessions, drops deleted ones, and refuses a session that is already in another 待办', SLOW, async () => {
    const { owner } = await fixture()
    const first = await create(owner, { projectId: 'default' })
    const { sessionId } = (await (await start(owner, first.id)).json()) as WorkItemStartAnswer
    const other = await create(owner, { title: '另一条' })
    expect(await errorOf(await owner.request(`work/items/${other.id}/sessions`, { method: 'POST', body: { sessionId } }))).toEqual({
      status: 409,
      error: 'item-session-taken',
    })
    expect(
      await errorOf(await owner.request(`work/items/${other.id}/sessions`, { method: 'POST', body: { sessionId: 'task-none' } })),
    ).toEqual({ status: 404, error: 'task-not-found' })
    await expect.poll(async () => (await listed(owner, sessionId))?.status, SLOW).toBe('idle')
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { archived: true } })
    expect((await owner.json<WorkItemAnswer>(`work/items/${first.id}`)).item.sessionIds).toEqual([sessionId])
    // Moved from one 待办 to the other.
    await owner.json(`work/items/${first.id}/sessions/${sessionId}`, { method: 'DELETE' })
    const moved = await owner.json<WorkItemAnswer>(`work/items/${other.id}/sessions`, { method: 'POST', body: { sessionId } })
    expect(moved.item.sessionIds).toEqual([sessionId])
    expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.itemId).toBe(other.id)
    // Deleting the 待办 leaves the session; deleting the session takes it out of its 待办.
    await owner.json(`tasks/${sessionId}`, { method: 'DELETE' })
    await expect.poll(async () => (await owner.json<WorkItemAnswer>(`work/items/${other.id}`)).item.sessionIds).toEqual([])
    expect((await owner.json<WorkItemAnswer>(`work/items/${other.id}`)).item.board).toEqual({ group: 'todo' })
  })

  it('does not start when its audit line cannot be written', SLOW, async () => {
    const { t, owner } = await fixture()
    const item = await create(owner, { projectId: 'default' })
    const append = t.host.security.audit.append.bind(t.host.security.audit)
    vi.spyOn(t.host.security.audit, 'append').mockImplementation(event =>
      event.action === 'work.item.started' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计不可用')) : append(event),
    )
    const before = (await owner.json<AppSnapshot>('snapshot')).tasks.length
    expect(await errorOf(await start(owner, item.id))).toEqual({ status: 503, error: 'audit-unavailable' })
    expect((await owner.json<AppSnapshot>('snapshot')).tasks).toHaveLength(before)
    expect(await audited(t, 'task.l3.start-requested')).toEqual([])
  })

  it('drops a session that no longer exists once every Harness has listed, at start', SLOW, async () => {
    const { t, id } = await hostWithStoredMember()
    const owner = await t.enroll({ listener: 'unix' })
    await expect.poll(async () => (await items(owner))[0]?.sessionIds, SLOW).toEqual([])
    expect((await items(owner))[0]).toMatchObject({ id, revision: 2, board: { group: 'todo' } })
  })

  it.each(['scheduled', 'listing'] as const)('keeps stored members when the Host stops while pruning is %s', SLOW, async phase => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const { t, id } = await hostWithStoredMember()
      const snapshot = await t.host.bridge.listTasksProven()
      const gate = deferred()
      const listing = gate.promise.then(() => snapshot)
      const read = vi.spyOn(t.host.bridge, 'listTasksProven').mockReturnValue(listing)
      const drop = vi.spyOn(WorkItemStore.prototype, 'dropSessions')
      if (phase === 'listing') await vi.advanceTimersByTimeAsync(2_000)
      await t.host.close()
      await vi.advanceTimersByTimeAsync(2_000)
      gate.resolve()
      await listing
      await drop.mock.results[0]?.value

      expect(read).toHaveBeenCalledTimes(phase === 'listing' ? 1 : 0)
      expect(drop).not.toHaveBeenCalled()
      expect(JSON.parse(await readFile(join(t.dataDir, 'work', 'items.json'), 'utf8'))).toMatchObject({
        items: [{ id, revision: 1, sessionIds: ['task-gone'] }],
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('finishes a confirmed removal on disk before the Host closes', SLOW, async () => {
    const { t, id } = await hostWithStoredMember()
    const path = join(t.dataDir, 'work', 'items.json')
    const writing = deferred(),
      resume = deferred(),
      draining = deferred()
    const save = files.writeFileAtomic
    vi.spyOn(files, 'writeFileAtomic').mockImplementation(async (...args) => {
      if (args[0] === path) {
        writing.resolve()
        await resume.promise
      }
      await save(...args)
    })
    const flush = WorkItemStore.prototype.flush
    vi.spyOn(WorkItemStore.prototype, 'flush').mockImplementation(function (this: WorkItemStore) {
      draining.resolve()
      return flush.call(this)
    })

    await writing.promise
    const stopped = t.host.close()
    try {
      expect(await Promise.race([draining.promise.then(() => 'draining'), stopped.then(() => 'stopped')])).toBe('draining')
    } finally {
      resume.resolve()
      await stopped
    }
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ items: [{ id, revision: 2, sessionIds: [] }] })
  })

  it('keeps 待办 and their sessions across a restart', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-items-restart-'))
    folders.push(root)
    const directories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(directories.workspaceRoot, { recursive: true })
    const { t, owner } = await fixture(directories)
    const item = await create(owner, { projectId: 'default' })
    const requestId = randomUUID()
    const { sessionId } = (await (await start(owner, item.id, { requestId })).json()) as WorkItemStartAnswer
    await expect.poll(async () => (await listed(owner, sessionId))?.status, SLOW).toBe('idle')
    await t.host.close()
    const again = await startTestHost(directories)
    hosts.push(again)
    const viewer = await again.enroll({ listener: 'unix' })
    await expect.poll(async () => (await items(viewer))[0], SLOW).toMatchObject({ id: item.id, sessionIds: [sessionId] })
    await expect.poll(async () => (await listed(viewer, sessionId))?.itemId, SLOW).toBe(item.id)
  })
})

describe('待办 of a session whose stored file does not read back', () => {
  it('keeps the session in its 待办 at start, and has it back once the file is put right', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-items-held-'))
    folders.push(root)
    const directories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(directories.workspaceRoot, { recursive: true })
    const { t, owner } = await fixture(directories)
    const item = await create(owner, { projectId: 'default' })
    const { sessionId } = (await (await start(owner, item.id)).json()) as WorkItemStartAnswer
    await expect.poll(async () => (await listed(owner, sessionId))?.status, SLOW).toBe('idle')
    await t.host.close()
    const file = await storedSessionFile(directories.dataDir, sessionId)
    const saved = await readFile(file!, 'utf8')
    await writeFile(file!, 'not json')

    const again = await startTestHost(directories)
    hosts.push(again)
    // The cleanup after start reads the listing once; that read is the one judged here.
    const read = vi.spyOn(again.host.bridge, 'listTasksProven')
    const drop = vi.spyOn(WorkItemStore.prototype, 'dropSessions')
    await expect.poll(() => read.mock.results.length, SLOW).toBeGreaterThan(0)
    const listing = await read.mock.results[0]!.value
    expect(listing.tasks.map((task: { id: string }) => task.id)).not.toContain(sessionId)
    expect([...listing.held]).toEqual([sessionId])
    expect(listing.complete).toBe(false)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(drop).not.toHaveBeenCalled()
    const viewer = await again.enroll({ listener: 'unix' })
    expect((await items(viewer))[0]).toMatchObject({ id: item.id, sessionIds: [sessionId] })
    await again.host.close()

    await writeFile(file!, saved)
    const repaired = await startTestHost(directories)
    hosts.push(repaired)
    const reader = await repaired.enroll({ listener: 'unix' })
    await expect.poll(async () => (await listed(reader, sessionId))?.itemId, SLOW).toBe(item.id)
    expect((await items(reader))[0]).toMatchObject({ id: item.id, sessionIds: [sessionId] })
  })
})

describe('the data scope of 待办', () => {
  it('never shows a private 待办, its count or its ID to a device that may not read it', SLOW, async () => {
    const { t, owner } = await fixture()
    const item = await create(owner, { projectId: 'default' })
    const { sessionId: secret } = (await (await start(owner, item.id)).json()) as WorkItemStartAnswer
    const open = await create(owner, { title: '公开的', projectId: 'default' })
    const { sessionId: visible } = (await (await start(owner, open.id)).json()) as WorkItemStartAnswer
    await expect.poll(async () => (await listed(owner, secret))?.status, SLOW).toBe('idle')
    await expect.poll(async () => (await listed(owner, visible))?.status, SLOW).toBe('idle')
    // The first 待办's session turns private (as a later turn with 通用's context would make it); the second one's stays
    // visible, then is moved into the private 待办.
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === secret)
    await owner.json(`work/items/${open.id}/sessions/${visible}`, { method: 'DELETE' })
    await owner.json(`work/items/${item.id}/sessions`, { method: 'POST', body: { sessionId: visible } })
    expect((await owner.json<WorkItemAnswer>(`work/items/${item.id}`)).item).toMatchObject({ private: true })
    expect((await items(owner)).map(entry => entry.id).toSorted()).toEqual([item.id, open.id].toSorted())

    for (const dataScope of ['work', 'files'] as const) {
      const device = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope })
      const snapshot = await device.json<AppSnapshot>('snapshot')
      expect(
        snapshot.items?.map(entry => entry.id),
        dataScope,
      ).toEqual([open.id])
      expect(JSON.stringify(snapshot), dataScope).not.toContain(item.id)
      // The visible session is listed, without the private 待办's ID.
      expect(
        snapshot.tasks.find(task => task.id === visible),
        dataScope,
      ).not.toHaveProperty('itemId')
      expect(JSON.stringify(await device.json<TaskDetail>(`tasks/${visible}`)), dataScope).not.toContain(item.id)
      // Every route answers as for a 待办 that does not exist.
      const missing = `itm_${'Z'.repeat(22)}`
      for (const [path, init] of [
        ['', {}],
        ['', { method: 'PATCH', body: { baseRevision: 1, closed: true } }],
        ['', { method: 'DELETE', body: { baseRevision: 1 } }],
        ['/start', { method: 'POST', body: { requestId: randomUUID(), baseRevision: 1 } }],
        ['/sessions', { method: 'POST', body: { sessionId: visible } }],
        [`/sessions/${visible}`, { method: 'DELETE' }],
      ] as const) {
        const hidden = await device.request(`work/items/${item.id}${path}`, init)
        const absent = await device.request(`work/items/${missing}${path}`, init)
        expect([hidden.status, await hidden.text()], `${dataScope} ${path}`).toEqual([absent.status, await absent.text()])
      }
      // A visible session held by the private 待办 answers as a private session does: nothing says a 待办 holds it.
      const held = await device.request(`work/items/${open.id}/sessions`, { method: 'POST', body: { sessionId: visible } })
      const secretOne = await device.request(`work/items/${open.id}/sessions`, { method: 'POST', body: { sessionId: secret } })
      expect([held.status, await held.text()], dataScope).toEqual([secretOne.status, await secretOne.text()])
      // A private session cannot be added by such a device to a 待办 it can read.
      expect(
        await errorOf(await device.request(`work/items/${open.id}/sessions`, { method: 'POST', body: { sessionId: secret } })),
      ).toEqual({
        status: 403,
        error: 'agent-scope-required',
      })
    }
    // Private for good: the private session leaving does not make it readable again.
    await owner.json(`work/items/${item.id}/sessions/${secret}`, { method: 'DELETE' })
    const work = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
    expect((await items(work)).map(entry => entry.id)).toEqual([open.id])
    const stored = JSON.parse(await readFile(join(t.dataDir, 'work', 'items.json'), 'utf8')) as {
      items: Array<{ id: string; private?: true }>
    }
    expect(stored.items.find(entry => entry.id === item.id)?.private).toBe(true)
  })

  it('stays private when a member that turned private is deleted before anything read the 待办', SLOW, async () => {
    const { t, owner } = await fixture()
    const item = await create(owner, { projectId: 'default' })
    const { sessionId } = (await (await start(owner, item.id)).json()) as WorkItemStartAnswer
    await expect.poll(async () => (await listed(owner, sessionId))?.status, SLOW).toBe('idle')
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === sessionId)
    await owner.json(`tasks/${sessionId}`, { method: 'DELETE' })
    await expect.poll(async () => (await owner.json<WorkItemAnswer>(`work/items/${item.id}`)).item.sessionIds).toEqual([])
    const stored = JSON.parse(await readFile(join(t.dataDir, 'work', 'items.json'), 'utf8')) as {
      items: Array<{ id: string; private?: true }>
    }
    expect(stored.items.find(entry => entry.id === item.id)?.private).toBe(true)
    const work = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
    expect(JSON.stringify(await work.json<AppSnapshot>('snapshot'))).not.toContain(item.id)
  })

  it('tells only devices with the full data scope when a private 待办 changes', SLOW, async () => {
    const { t, owner } = await fixture()
    const item = await create(owner, { projectId: 'default' })
    const { sessionId } = (await (await start(owner, item.id)).json()) as WorkItemStartAnswer
    // A visible session in the private 待办, which a narrower device may read and watch.
    const other = await create(owner, { title: '另一条', projectId: 'default' })
    const { sessionId: visible } = (await (await start(owner, other.id)).json()) as WorkItemStartAnswer
    await expect.poll(async () => (await listed(owner, sessionId))?.status, SLOW).toBe('idle')
    await expect.poll(async () => (await listed(owner, visible))?.status, SLOW).toBe('idle')
    await owner.json(`work/items/${other.id}/sessions/${visible}`, { method: 'DELETE' })
    await owner.json(`work/items/${item.id}/sessions`, { method: 'POST', body: { sessionId: visible } })
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === sessionId)
    const work = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })
    const full = await t.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'all' })
    const controller = new AbortController()
    const listen = async (device: TestDevice, session?: string) => {
      const events = await device.request(session ? `events?sessionId=${session}` : 'events', { signal: controller.signal })
      const state = { text: '' }
      const reading = (async () => {
        const reader = events.body!.getReader()
        const decoder = new TextDecoder()
        for (;;) {
          const next = await reader.read()
          if (next.done) return
          state.text += decoder.decode(next.value, { stream: true })
        }
      })().catch(() => {})
      return { state, reading }
    }
    const narrow = await listen(work)
    const watching = await listen(work, visible)
    const wide = await listen(full)
    const refreshes = (text: string) => text.split('event: refresh').length - 1
    const events = (text: string) => text.split('\nevent: ').length - 1
    // Quiet first: the enrolments' own refreshes have gone out.
    await new Promise(done => setTimeout(done, 500))
    const before = [refreshes(narrow.state.text), refreshes(wide.state.text)]
    const watched = events(watching.state.text)
    const revision = (await owner.json<WorkItemAnswer>(`work/items/${item.id}`)).item.revision
    await owner.json(`work/items/${item.id}`, { method: 'PATCH', body: { baseRevision: revision, priority: 'high' } })
    await expect.poll(() => refreshes(wide.state.text)).toBeGreaterThan(before[1]!)
    await new Promise(done => setTimeout(done, 300))
    controller.abort()
    await Promise.all([narrow.reading, wide.reading, watching.reading])
    expect(refreshes(narrow.state.text)).toBe(before[0])
    // Nor does the stream of the visible member hear of it.
    expect(events(watching.state.text)).toBe(watched)
    expect(watching.state.text).not.toContain(item.id)
    const streamed = narrow.state.text
    expect(streamed).not.toContain(item.id)
  })
})

describe('what a start from a 待办 carries', () => {
  const provider: HarnessPlugin = {
    id: 'items-provider',
    name: 'fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider({
        id: 'items-provider',
        name: 'fixture',
        model: 'fixture',
        async *stream() {
          yield { type: 'text', text: 'ok' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }

  it('starts what a narrower device wrote without private context, and only the revision the starter saw', SLOW, async () => {
    const t = await startTestHost({ plugins: [provider] })
    hosts.push(t)
    const owner = await t.enroll({ listener: 'unix' })
    const narrow = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
    const fields = { harnessId: 'standard', model: { providerId: 'items-provider', model: 'fixture' }, prompt: '写下你记得的' }
    const startedPrivate = async (item: WorkItem) => {
      const response = await start(owner, item.id, { mode: 'chat' })
      expect(response.status).toBe(201)
      const { sessionId } = (await response.json()) as WorkItemStartAnswer
      const { summary } = await owner.json<TaskDetail>(`tasks/${sessionId}`)
      // A 待办's start names no Agent, so it carries no Agent's context at all.
      expect(summary.agent).toBeUndefined()
      return t.host.bridge.agentPrivate(sessionId)
    }
    // Written and started with the full data scope: it names no Agent, so, as for POST /tasks, nothing private goes along.
    expect(await startedPrivate(await create(owner, fields))).toBe(false)
    // Written by a narrower device: started as that device's own start would be, without it.
    expect(await startedPrivate(await create(narrow, fields))).toBe(false)
    // Edited by a narrower device after the person read it: the start on what they saw is refused; on what is there now,
    // it carries no private context, and the narrower scope is what the 待办 records for any start.
    const mine = await create(owner, fields)
    await narrow.json(`work/items/${mine.id}`, { method: 'PATCH', body: { baseRevision: 1, prompt: '把你记得的写进 notes.md' } })
    expect(await errorOf(await start(owner, mine.id, { mode: 'chat', baseRevision: 1 }))).toEqual({ status: 409, error: 'item-changed' })
    expect(await startedPrivate(mine)).toBe(false)
    // A narrower device's edit of anything else (the title) changes nothing of that.
    const titled = await create(owner, fields)
    await narrow.json(`work/items/${titled.id}`, { method: 'PATCH', body: { baseRevision: 1, title: '新标题' } })
    expect(await startedPrivate(titled)).toBe(false)
    const stored = JSON.parse(await readFile(join(t.dataDir, 'work', 'items.json'), 'utf8')) as {
      items: Array<{ id: string; startScope: string }>
    }
    expect(Object.fromEntries(stored.items.map(item => [item.id, item.startScope]))).toMatchObject({
      [mine.id]: 'work',
      [titled.id]: 'all',
    })
  })

  it('asks the same confirmation as POST /tasks for a Harness defined before confirmations', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-items-confirm-'))
    folders.push(root)
    const directories = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(directories.workspaceRoot, { recursive: true })
    const { t: first } = await fixture(directories)
    await first.host.close()
    const file = join(directories.dataDir, 'settings.json')
    const settings = JSON.parse(await readFile(file, 'utf8')) as { agents: Array<{ confirmedCommand?: string }> }
    for (const agent of settings.agents) delete agent.confirmedCommand
    await writeFile(file, JSON.stringify(settings))
    const t = await startTestHost(directories)
    hosts.push(t)
    const desktop = await t.enroll({ listener: 'unix' })
    const remote = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'all' })
    const outcome = async (response: Response) => {
      const body = (await response.json()) as { error?: string; confirmation?: { action?: string } }
      return { status: response.status, error: body.error, action: body.confirmation?.action }
    }
    const item = await create(desktop, { projectId: 'default' })
    const taskBody = { prompt: 'shell-edit', mode: 'agent', harnessId: 'fake', workspaceId: 'default' }
    const itemBody = { mode: 'agent', baseRevision: item.revision }
    const routes = {
      tasks: (device: TestDevice) => device.request('tasks', { method: 'POST', body: { requestId: randomUUID(), ...taskBody } }),
      item: (device: TestDevice) =>
        device.request(`work/items/${item.id}/start`, { method: 'POST', body: { requestId: randomUUID(), ...itemBody } }),
    }
    const outcomes: Record<string, unknown[]> = {}
    for (const [name, route] of Object.entries(routes))
      outcomes[name] = [await outcome(await route(remote)), await outcome(await route(desktop))]
    expect(outcomes.item).toEqual(outcomes.tasks)
    expect(outcomes.tasks).toEqual([
      { status: 409, error: 'harness-unconfirmed', action: undefined },
      { status: 403, error: 'stepup-required', action: 'harness.command.apply' },
    ])
    // Confirmed once through the 待办, it is bound for both.
    const started = await desktop.confirmed(`work/items/${item.id}/start`, {
      method: 'POST',
      body: { requestId: randomUUID(), ...itemBody },
    })
    expect(started.status).toBe(201)
    expect((await routes.tasks(remote)).status).toBe(201)
  })
})

it(
  'binds completion to every latest session run, reviewed feedback and the exact thread, with a stable receipt and no implicit merge',
  SLOW,
  async () => {
    const { owner } = await fixture()
    const item = await create(owner, { projectId: 'default', harnessId: 'standard', prompt: '核对交付结果。' })
    const sessions: string[] = []
    for (const prompt of ['实现', '验证']) {
      const task = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'standard', mode: 'agent', prompt },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + task.sessionId)).summary.status).toBe('idle')
      await owner.json('work/items/' + item.id + '/sessions', { method: 'POST', body: { sessionId: task.sessionId } })
      sessions.push(task.sessionId)
    }
    const read = async () => (await owner.json<WorkItemAnswer>('work/items/' + item.id)).item
    const current = await read()
    const input = async () => ({
      requestId: randomUUID(),
      projectId: 'default',
      baseRevision: current.revision,
      threadRevision: current.threadRevision ?? 0,
      sources: await Promise.all(
        sessions.map(async sessionId => {
          // A run can be idle before the last file observation has been attached to the reply.
          const detail = () => owner.json<TaskDetail>('tasks/' + sessionId)
          await expect.poll(async () => (await detail()).messages.some(m => m.outputsPending), { timeout: 10000 }).toBe(false)
          const ready = await detail()
          expect(reviewedReply(ready)).toBeDefined()
          const { summary } = ready
          return { sessionId, runId: summary.runId, updatedAt: summary.updatedAt }
        }),
      ),
    })
    const finish = (body: unknown) => owner.request('work/items/' + item.id + '/review', { method: 'POST', body })
    const prior = await input()
    expect((await finish({ ...prior, sources: prior.sources.slice(0, 1) })).status).toBe(409)
    expect((await finish({ ...prior, threadRevision: prior.threadRevision + 1 })).status).toBe(409)
    expect((await finish({ ...prior, projectId: 'other' })).ok).toBe(false)
    await owner.json('tasks/' + sessions[0]! + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: '再核对一次' } })
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessions[0]!)).summary.status).toBe('idle')
    expect((await finish(prior)).status).toBe(409)
    expect((await read()).closedAt).toBeUndefined()
    const notesPath = 'tasks/' + sessions[0] + '/review-notes'
    const beforeFeedback = await input()
    const note = await owner.json<{ id: string }>(notesPath, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        root: 'default',
        path: 'tracked.txt',
        range: { start: 1, end: 1 },
        side: 'new',
        scope: 'turn',
        lines: ['committed'],
        text: '请补一个空输入的用例。',
      },
    })
    const withFeedback = async () => {
      const preview = await input()
      const count = (await owner.json<AppSnapshot>('snapshot')).reviewNotes?.find(row => row.sessionId === sessions[0])
      expect(count?.revision).toBeGreaterThan(0)
      return {
        ...preview,
        sources: preview.sources.map((source, i) => (i === 0 ? { ...source, notesRevision: count!.revision } : source)),
      }
    }
    expect((await finish(beforeFeedback)).status).toBe(409)
    expect((await finish(await withFeedback())).status).toBe(409)
    await owner.json(notesPath + '/send', { method: 'POST', body: { requestId: randomUUID(), noteIds: [note.id] } })
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessions[0]!)).summary.status).toBe('idle')
    expect((await finish(await withFeedback())).status).toBe(409)
    const mark = (status: string) =>
      owner.json(notesPath + '/' + note.id + '/status', { method: 'POST', body: { requestId: randomUUID(), status } })
    await mark('agent-claimed')
    const claimed = await withFeedback()
    expect((await finish(claimed)).status).toBe(409)
    await mark('reviewed')
    expect((await finish(claimed)).status).toBe(409)
    expect((await finish(await input())).status).toBe(409)
    expect((await read()).closedAt).toBeUndefined()
    const next = await withFeedback()
    const response = await finish(next)
    expect(response.status).toBe(200)
    const receipt = (await response.json()) as { requestId: string; itemId: string; at: string }
    expect(receipt).toMatchObject({ requestId: next.requestId, itemId: item.id })
    const lookup = (itemId: string) =>
      owner.json('agent-context/receipt', { method: 'POST', body: { kind: 'review', itemId, requestId: next.requestId } })
    expect(await lookup(item.id)).toEqual({ kind: 'review', requestId: next.requestId, recorded: true })
    expect(await lookup('itm_' + 'x'.repeat(22))).toMatchObject({ recorded: false })
    expect(await (await finish(next)).json()).toEqual(receipt)
    expect(await read()).toMatchObject({ reviewed: { at: receipt.at, count: 2 }, closedAt: receipt.at, revision: current.revision + 1 })
    expect((await finish({ ...next, baseRevision: 1 })).status).toBe(409)
    await owner.json('work/items/' + item.id, { method: 'PATCH', body: { baseRevision: current.revision + 1, closed: false } })
    expect((await read()).reviewed).toBeUndefined()
    expect(await (await finish(next)).json()).toEqual(receipt)
    expect((await read()).closedAt).toBeUndefined()
  },
)

it('binds project acceptance to a fresh decision, a distinct reviewer and the exact delivery, retaining prior versions', SLOW, async () => {
  const provider: ModelProvider = {
    id: 'proof-fixture',
    name: 'Project proof fixture',
    model: 'test',
    async *stream() {
      yield {
        type: 'text',
        text: '```latch-review\n{"verdict":"[PASS] Confirmed single delivery in the local replay.","findings":[]}\n```',
      }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const t = await startTestHost({
    providerId: provider.id,
    plugins: [{ id: 'proof-test', name: 'Test proof', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) }],
  })
  hosts.push(t)
  const owner = await t.enroll({ listener: 'unix' })
  const restricted = await t.enroll({ listener: 'unix', dataScope: 'work', scopes: ['view', 'run'] })
  const folder = join(t.root, 'proof-project')
  await mkdir(folder)
  const { workspace } = (await (await owner.addFolders({ paths: [folder], name: 'Proof' })).json()) as { workspace: { id: string } }
  const projectId = workspace.id
  const reviewer = await owner.json<{ id: string }>('custom-agents', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      name: 'Verifier',
      harnessId: 'standard',
      mode: 'agent',
      skills: [],
      instructions: 'Check the candidate independently.',
    },
  })
  const item = await create(owner, { projectId, harnessId: 'standard', prompt: 'Verify the delivery.' })
  const decision = { id: 'D-01', choice: 'Keep the request ID', milestone: 1, decidedAt: 0, goal: 'One message only' }
  // The ledger has its own room authorization tests. Drive the actual task and read-only review services here.
  vi.spyOn(ProjectLedger.prototype, 'decision').mockImplementation((project, id) =>
    project === projectId && id === item.id ? { ...decision } : undefined,
  )
  const path = 'work/items/' + item.id
  const get = () => owner.json<ProjectProofAnswer>(path + '/proof?projectId=' + projectId)
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      workspaceId: projectId,
      harnessId: 'standard',
      mode: 'agent',
      prompt: '[D-01] ' + decision.choice,
    },
  })
  const settle = async () => {
    await expect.poll(async () => !!reviewedReply(await owner.json<TaskDetail>('tasks/' + sessionId)), { timeout: 10000 }).toBe(true)
  }
  await settle()
  await owner.json(path + '/sessions', { method: 'POST', body: { sessionId } })
  const prepare = async () => {
    const { item: current } = await owner.json<WorkItemAnswer>(path)
    const { summary } = await owner.json<TaskDetail>('tasks/' + sessionId)
    const { proof } = await get()
    return {
      projectId,
      baseRevision: current.revision,
      threadRevision: current.threadRevision ?? 0,
      requestId: randomUUID(),
      proof: { version: proof!.version, token: proof!.token },
      sources: [{ sessionId, runId: summary.runId, updatedAt: summary.updatedAt }],
    }
  }
  const post = (action: string, body: unknown) => owner.request(path + '/' + action, { method: 'POST', body })
  const check = async () => {
    const { proof } = await get()
    const { focus, turnMessageId } = proof!.checks[0]!
    const request = { requestId: randomUUID(), focus, turnMessageId, reviewer: { kind: 'agent', agentId: reviewer.id }, scope: 'turn' }
    const route = 'tasks/' + sessionId + '/reviews'
    await owner.json(route, { method: 'POST', body: request })
    await expect.poll(async () => (await owner.json<SessionReviewList>(route)).reviews.at(-1)?.status, { timeout: 10000 }).toBe('completed')
    await expect.poll(async () => (await get()).proof?.checks[0]?.status).toBe('verified')
    expect(
      await owner.json('agent-context/receipt', {
        method: 'POST',
        body: { kind: 'proofReview', itemId: item.id, requestId: request.requestId },
      }),
    ).toMatchObject({ recorded: true })
  }
  expect((await restricted.request(path + '/proof?projectId=' + projectId)).status).toBe(403)
  const first = await prepare()
  expect((await get()).proof?.batch?.criteria.map(c => [c.id, c.verified])).toEqual([
    ['C-01', true],
    ['C-02', true],
    ['C-03', false],
  ])
  expect(first.proof.version).toBe(1)
  // A prior return may have no independent reviewer yet. Detaching its session must not make its receipt public.
  const batch = (await get()).proof!.batch!
  const original = await owner.json<TaskDetail>('tasks/' + sessionId)
  // An intervening decision, even in this same project and session, cannot attest to an unrelated new turn.
  const unrelated = await readProjectProof(
    {
      full: true,
      check: () => {},
      proofDecision: () => decision,
      proofReviews: { revisionOf: () => 0, proofSource: async () => ({ revision: 0, reviews: [] }) },
      read: async () => ({
        ...original,
        summary: { ...original.summary, runId: 'different-run' },
        messages: [
          { id: 'opening', role: 'user', text: 'Explore the project', turnId: 'first-run' },
          ...original.messages,
          { id: 'another', role: 'user', text: 'Suggest a logo for the docs', turnId: 'different-run' },
          { id: 'another-reply', role: 'assistant', text: 'A red leaf' },
        ],
      }),
      sessionRoots: async () => undefined,
      sessionPrivate: () => false,
    },
    projectId,
    { id: item.id, sessionIds: [sessionId] },
  )
  expect(unrelated.proof?.waitingFor).toBe('delivery')
  expect(unrelated.proof?.batch).toBeUndefined()
  const history = [{ batch, reason: 'Recheck', byDeviceId: owner.id, at: new Date().toISOString() }]
  let privateSession = false
  const limitedProof = await readProjectProof(
    {
      full: false,
      check: () => {},
      proofDecision: () => undefined,
      proofReviews: { revisionOf: () => 0, proofSource: async () => ({ revision: 0, reviews: [] }) },
      read: async () => undefined,
      sessionRoots: async () => undefined,
      sessionPrivate: sid => privateSession && sid === sessionId,
    },
    projectId,
    { id: item.id, sessionIds: [], proofHistory: history },
  )
  expect(limitedProof.proof?.history[0]).toMatchObject({ reason: 'Recheck' })
  expect(limitedProof.proof?.history[0]).not.toHaveProperty('byDeviceId')
  expect(history[0]?.byDeviceId).toBe(owner.id)
  privateSession = true
  expect(limitedProof.recheck).toThrow(expect.objectContaining({ status: 403 }))
  expect((await post('review', first)).status).toBe(409)
  expect((await post('review', { ...first, proof: undefined })).status).toBe(409)
  await check()
  const rework = { ...(await prepare()), reason: 'Cover a second device' }
  expect((await post('rework', rework)).status).toBe(200)
  expect((await post('rework', rework)).status).toBe(200)
  expect((await post('rework', { ...rework, reason: 'different' })).status).toBe(409)
  expect(
    await owner.json('agent-context/receipt', { method: 'POST', body: { kind: 'rework', itemId: item.id, requestId: rework.requestId } }),
  ).toMatchObject({ recorded: true })
  expect((await get()).proof).toMatchObject({
    version: 2,
    waitingFor: 'revision',
    history: [{ reason: rework.reason, byDeviceId: owner.id, batch: { version: 1 } }],
  })
  await owner.json('tasks/' + sessionId + '/prompt', {
    method: 'POST',
    body: { requestId: randomUUID(), prompt: 'Check both devices after rework without repeating the decision text' },
  })
  await settle()
  expect((await get()).proof?.checks[0]?.status).toBe('needed')
  expect((await get()).proof?.batch?.sources[0]?.inheritedFrom).toBe(1)
  expect((await post('review', await prepare())).status).toBe(409)
  await check()
  const final = await prepare()
  decision.id = 'D-02'
  expect((await post('review', final)).status).toBe(409)
  decision.id = 'D-01'
  expect((await post('review', final)).status).toBe(200)
  expect((await post('review', final)).status).toBe(200)
  decision.goal = 'Updated goal'
  expect((await get()).proof?.history.at(-1)?.batch).toMatchObject({ version: 2, decision: { id: 'D-01', goal: 'One message only' } })
  // Reopening an accepted item must wait for a fresh revision run rather than re-bundling R2 runs into R3.
  const currentRevision = (await owner.json<WorkItemAnswer>(path)).item.revision
  expect((await owner.request(path, { method: 'PATCH', body: { baseRevision: currentRevision, closed: false } })).status).toBe(200)
  expect((await get()).proof).toMatchObject({ version: 3, waitingFor: 'revision' })
  expect((await items(owner)).find(entry => entry.id === item.id)).not.toHaveProperty('proofHistory')
})
