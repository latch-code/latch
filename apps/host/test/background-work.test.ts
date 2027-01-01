import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, BackgroundWork, TaskDetail } from '@latch-code/protocol'
import { createRuntime } from '@latch-code/core'
import { AppError, type Bridge, type HarnessPlugin, type ModelProvider } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})

/** A Harness whose sessions answer at once, unless the prompt says `hold`, and go on with what `background` holds. */
async function fixture() {
  const background: BackgroundWork[] = []
  const stopped: string[] = []
  const warmed: string[] = []
  const moved: string[][] = []
  const cancel = vi.fn<Bridge['cancel']>()
  const provider: ModelProvider = {
    id: 'background-model',
    name: 'Background fixture',
    model: 'fake',
    async *stream({ messages, signal }) {
      if (messages.at(-1)?.content === 'hold')
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      yield { type: 'text', text: 'Done' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const plugin: HarnessPlugin = {
    id: 'background-fixture',
    name: 'Background fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider(provider)
      ctx.registerHarness({
        id: 'background-driver',
        name: 'Background driver',
        version: '1',
        capabilities: { models: { owner: 'latch' }, modes: ['chat'] },
        create(options) {
          const bridge = createRuntime(options)
          const { listTasks, detail } = bridge
          const count = () => ({
            tasks: background.filter(work => work.kind !== 'command').length,
            commands: background.filter(work => work.kind === 'command').length,
          })
          // A driver that also says what runs, which only the session's detail may show.
          const counted = <T extends object>(summary: T): T =>
            background.length ? { ...summary, background: { ...count(), label: background[0]!.label } } : summary
          cancel.mockImplementation(bridge.cancel.bind(bridge))
          return Object.assign(bridge, {
            activityCounts: undefined,
            listTasks: async () => (await listTasks.call(bridge)).map(counted),
            detail: async (id: string) => {
              const current = await detail.call(bridge, id)
              return { ...current, summary: counted(current.summary), ...(background.length ? { background } : {}) }
            },
            cancel,
            warm: async (id: string) => warmed.push(id) > 0,
            moveToBackground: async (id: string, messageId: string) => messageId === 'waits' && moved.push([id, messageId]) > 0,
            stopBackground: async (_id: string, workId: string) => background.some(work => work.id === workId) && stopped.push(workId) > 0,
          })
        },
      })
    },
  }
  const host = await startTestHost({ plugins: [plugin], providerId: provider.id })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const start = async (prompt: string) => {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      body: {
        prompt,
        requestId: randomUUID(),
        harnessId: 'background-driver',
        mode: 'chat',
        model: { providerId: provider.id, model: 'fake' },
      },
    })
    await vi.waitFor(async () => expect((await summary(sessionId)).status).toBe(prompt === 'hold' ? 'running' : 'idle'))
    return sessionId
  }
  const summary = async (id: string) => (await owner.json<TaskDetail>(`tasks/${id}`)).summary
  const records = async (action: string) =>
    (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { seq: number; action: string; actor: { deviceId?: string }; detail: Record<string, unknown> })
      .filter(record => record.action === action)
  return { host, owner, background, stopped, warmed, moved, cancel, start, summary, records }
}

const server: BackgroundWork = { id: 'command-1', kind: 'command', label: 'pnpm dev --secret-name', stoppable: true }
const helper: BackgroundWork = { id: 'agent-1', kind: 'agent', label: 'Explorer', stoppable: true }

it('counts background work in the list without a word of it, and shows it in the session', async () => {
  const { owner, background, start } = await fixture()
  const id = await start('hello')
  background.push(server, helper)
  const snapshot = await owner.json<AppSnapshot>('snapshot')
  expect(snapshot.tasks.find(task => task.id === id)?.background).toEqual({ tasks: 1, commands: 1 })
  expect(JSON.stringify(snapshot)).not.toContain('secret-name')
  const detail = await owner.json<TaskDetail>(`tasks/${id}`)
  expect(detail.background).toEqual([server, helper])
  expect(detail.summary.background).toEqual({ tasks: 1, commands: 1 })
})

it('lets any device that reads the session stop one piece of it, on record, and also when the record fails', async () => {
  const { host, background, stopped, start, records } = await fixture()
  const id = await start('hello')
  background.push(server)
  const viewer = await host.enroll({ scopes: ['view'] })
  const stop = (workId: string) => viewer.request(`tasks/${id}/stop-background`, { body: { workId } })
  expect((await stop('')).status).toBe(400)
  const answer = await stop(server.id)
  expect(answer.headers.get('x-latch-audit')).toBeNull()
  expect(await answer.json()).toEqual({ accepted: true })
  expect(stopped).toEqual([server.id])
  expect(await records('task.background.stopped')).toEqual([
    expect.objectContaining({ actor: expect.objectContaining({ deviceId: viewer.id }), detail: { sessionId: id } }),
  ])

  const gone = await stop('ended-before')
  expect(gone.status).toBe(409)
  expect(await gone.json()).toMatchObject({ error: 'background-not-stoppable' })
  const refused = (await records('task.background.stopped')).at(-1)!
  await vi.waitFor(async () => expect((await records('action.failed')).at(-1)?.detail).toEqual({ refSeq: refused.seq }))

  const failing = vi
    .spyOn(host.host.security.audit, 'append')
    .mockRejectedValue(new AppError(503, 'audit-unavailable', '审计记录写入失败，操作未执行'))
  const unrecorded = await stop(server.id)
  failing.mockRestore()
  expect(unrecorded.headers.get('x-latch-audit')).toBe('failed')
  expect(await unrecorded.json()).toEqual({ accepted: true })
  expect(stopped).toHaveLength(2)
})

it('moves the command an added message waits for to the background, on record, and not without the record', async () => {
  const { host, owner, moved, start, records } = await fixture()
  const id = await start('hello')
  const move = (messageId: string, device = owner) => device.request(`tasks/${id}/background-command`, { body: { messageId } })
  expect((await move('waits', await host.enroll({ scopes: ['view'] }))).status).toBe(403)
  expect((await move('')).status).toBe(400)
  expect(await (await move('waits')).json()).toEqual({ accepted: true })
  expect(moved).toEqual([[id, 'waits']])
  expect((await records('task.command.backgrounded')).map(record => record.detail)).toEqual([{ sessionId: id, messageId: 'waits' }])

  const late = await move('read-by-now')
  expect(late.status).toBe(409)
  expect(await late.json()).toMatchObject({ error: 'command-not-movable' })
  const refused = (await records('task.command.backgrounded')).at(-1)!
  await vi.waitFor(async () => expect((await records('action.failed')).at(-1)?.detail).toEqual({ refSeq: refused.seq }))

  const failing = vi.spyOn(host.host.security.audit, 'append').mockRejectedValue(new AppError(503, 'audit-unavailable', '审计记录写入失败'))
  expect((await move('waits')).status).toBe(503)
  failing.mockRestore()
  expect(moved).toHaveLength(1)
})

it('passes a forced stop to the driver with its run, on record, and refuses one that names no run', async () => {
  const { owner, cancel, start, summary, records } = await fixture()
  const id = await start('hold')
  const { runId } = await summary(id)
  const unnamed = await owner.request(`tasks/${id}/cancel`, { body: { requestId: randomUUID(), force: true } })
  expect(unnamed.status).toBe(400)
  expect(cancel).not.toHaveBeenCalled()
  const body = { requestId: randomUUID(), runId, force: true }
  const answer = await owner.request(`tasks/${id}/cancel`, { body })
  expect(answer.headers.get('x-latch-audit')).toBeNull()
  expect(await answer.json()).toMatchObject({ receipt: { outcome: 'stopped' } })
  expect(await owner.json(`tasks/${id}/cancel`, { body })).toMatchObject({ receipt: { outcome: 'stopped', replay: true } })
  expect(cancel.mock.calls).toEqual([[id, { runId, force: true }]])
  expect((await records('task.cancelled')).map(record => record.detail)).toEqual([{ sessionId: id, runId, forced: true }])
})

it('starts the process of a session at rest, on record and once in a while, and says only whether it did', async () => {
  const { host, owner, warmed, start, records } = await fixture()
  const id = await start('hello')
  const warm = async (session: string, device = owner) => device.request(`tasks/${session}/warm`, { body: {} })
  const viewer = await host.enroll({ scopes: ['view'] })
  expect((await warm(id, viewer)).status).toBe(403)
  expect((await warm('no-such-session')).status).toBe(404)
  expect(warmed).toEqual([])

  expect(await (await warm(id)).json()).toEqual({ accepted: true })
  expect(await (await warm(id)).json()).toEqual({ accepted: false })
  expect(warmed).toEqual([id])
  expect((await records('task.warm.requested')).map(record => record.detail)).toEqual([{ sessionId: id }])

  const running = await start('hold')
  expect(await (await warm(running)).json()).toEqual({ accepted: false })
  const archived = await start('hello')
  await owner.json(`tasks/${archived}`, { method: 'PATCH', body: { archived: true } })
  expect(await (await warm(archived)).json()).toEqual({ accepted: false })
  const builtin = await owner.json<{ sessionId: string }>('tasks', { body: { prompt: 'hello', requestId: randomUUID(), mode: 'chat' } })
  expect(await (await warm(builtin.sessionId)).json()).toEqual({ accepted: false })
  // It is on record before the process starts, so without the record nothing starts.
  const unrecorded = await start('hello')
  const failing = vi.spyOn(host.host.security.audit, 'append').mockRejectedValue(new AppError(503, 'audit-unavailable', '审计记录写入失败'))
  expect((await warm(unrecorded)).status).toBe(503)
  failing.mockRestore()
  expect(warmed).toEqual([id])
})

it('starts at most six processes a minute for one device', async () => {
  const { warmed, owner, start } = await fixture()
  const sessions = [] as string[]
  for (let index = 0; index < 7; index++) sessions.push(await start('hello'))
  const answers = []
  for (const id of sessions) answers.push((await owner.json<{ accepted: boolean }>(`tasks/${id}/warm`, { body: {} })).accepted)
  expect(answers).toEqual([true, true, true, true, true, true, false])
  expect(warmed).toEqual(sessions.slice(0, 6))
})

it('says what goes on in the background to the desktop app, and holds an install back for tasks but not for commands', async () => {
  const { host, owner, background, start } = await fixture()
  await start('hello')
  const info = async () =>
    (await (await host.raw('unix', 'api/host-info')).json()) as { activeSessions: number; activity: Record<string, number> }
  const open = () => owner.json<{ busy: Record<string, number> }>('host/update-window', { body: { open: true } })
  const commit = () => owner.request('host/update-window/commit', { body: {} })

  background.push(server, helper)
  expect(await info()).toMatchObject({
    activeSessions: 0,
    activity: { running: 0, waiting: 0, backgroundTasks: 1, backgroundCommands: 0 },
  })
  expect((await open()).busy).toMatchObject({ backgroundTasks: 1, backgroundCommands: 0 })
  expect((await commit()).status).toBe(409)

  background.splice(0, 2, server)
  expect((await info()).activity).toEqual({ running: 0, waiting: 0, backgroundTasks: 0, backgroundCommands: 1 })
  expect((await open()).busy).toMatchObject({ backgroundTasks: 0, backgroundCommands: 1 })
  expect((await commit()).status).toBe(200)
})
