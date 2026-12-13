import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CreateTaskInput, HarnessPlugin } from '@latch-code/sdk'
import type { CustomAgentList } from '@latch-code/protocol'
import { GENERAL_AGENT_ID, LADDER_MODE } from '@latch-code/protocol'
import { createRuntime } from '@latch-code/core'
import { legacyMemory, seedLegacyAgents } from '@latch-code/testkit'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/**
 * A Harness whose driver reads a mode off this Mac (`Bridge.cliStartMode`), standing in for a CLI's own settings, and
 * records what every start asked for. Its sessions run on the fixture's demo model.
 */
function harness(configured: { mode: string; wider: boolean } | undefined, starts: CreateTaskInput[]): HarnessPlugin {
  return {
    id: 'configured-test',
    name: 'Configured',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerHarness({
        id: 'configured-test',
        name: 'Configured',
        version: '1',
        create(options) {
          const bridge = createRuntime(options)
          const create = bridge.createTask.bind(bridge)
          return Object.assign(bridge, {
            cliStartMode: configured ? async () => configured : undefined,
            async createTask(input: CreateTaskInput) {
              starts.push(input)
              // The levels of this stand-in are not Latch 内置's, so the mode the Host put in goes no further.
              const { config: _config, ...rest } = input
              const made = await create(rest)
              if (input.cliStartMode)
                await options.modeWidened?.({
                  sessionId: made.sessionId,
                  mode: input.cliStartMode,
                  requestId: input.requestId,
                  source: 'cli-default',
                })
              return made
            },
          })
        },
      })
    },
  }
}

async function records(t: TestHost) {
  return (await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
}

async function fixture(plugin: HarnessPlugin, options: Pick<TestHostOptions, 'seed'> = {}) {
  const t = await startTestHost({ plugins: [plugin], ...options })
  cleanups.push(() => t.close())
  return { t, desktop: await t.enroll({ listener: 'unix' }) }
}

const start = (body: Record<string, unknown>) => ({
  method: 'POST' as const,
  body: { prompt: 'Hello', requestId: randomUUID(), harnessId: 'configured-test', mode: 'agent', ...body },
})

describe('the start mode a Harness’s own settings configure', () => {
  it('starts in the mode the draft showed, with the widening on record as read off this Mac', async () => {
    const starts: CreateTaskInput[] = []
    const { t, desktop } = await fixture(harness({ mode: 'auto', wider: true }, starts))
    const created = await desktop.confirmed('tasks', start({ startMode: 'auto' }))
    expect(created.status).toBe(201)
    expect(starts).toHaveLength(1)
    expect(starts[0]!.cliStartMode).toBe('auto')
    // Carried as a choice of that mode would be, so the session sets and reads it back like any other.
    expect(starts[0]!.config).toEqual([{ configId: LADDER_MODE, value: 'auto' }])
    const widened = (await records(t)).filter(record => record.action === 'task.mode.widened')
    expect(widened).toHaveLength(1)
    expect(widened[0]!.detail).toMatchObject({ source: 'cli-default' })
  })

  it('reads the settings for a start that names no Agent, which carries none of 通用’s own context', async () => {
    const starts: CreateTaskInput[] = []
    // A 通用 an earlier version left behind, with instructions and a memory of its own.
    const { t, desktop } = await fixture(harness({ mode: 'auto', wider: true }, starts), {
      seed: seedLegacyAgents({
        general: { instructions: '先说结论', skills: [] },
        memories: { general: [legacyMemory('mem_00000000-0000-4000-8000-000000000001', '发布前先跑检查')] },
      }),
    })
    // The upgrade kept it, so what follows is about a start that leaves a living Agent alone, not a missing one.
    expect((await desktop.json<CustomAgentList>('custom-agents')).general).toMatchObject({
      id: GENERAL_AGENT_ID,
      instructions: '先说结论',
    })
    const created = await desktop.confirmed('tasks', start({ startMode: 'auto' }))
    expect(created.status).toBe(201)
    const { sessionId } = (await created.json()) as { sessionId: string }
    expect(starts).toHaveLength(1)
    expect(starts[0]!.cliStartMode).toBe('auto')
    expect(starts[0]!.config).toEqual([{ configId: LADDER_MODE, value: 'auto' }])
    // Nothing of 通用 reaches it, and it is nobody's private session.
    expect(starts[0]!.agentContext).toBeUndefined()
    const summary = (await t.host.bridge.detail(sessionId)).summary
    expect(summary).not.toHaveProperty('agentPrivate')
    expect(summary).not.toHaveProperty('agent')
    expect(summary).not.toHaveProperty('generalChat')
    const widened = (await records(t)).filter(record => record.action === 'task.mode.widened')
    expect(widened).toHaveLength(1)
  })

  it('refuses a mode this Mac’s own settings do not name, and a Harness with nothing to read', async () => {
    const starts: CreateTaskInput[] = []
    const { t, desktop } = await fixture(harness({ mode: 'auto', wider: true }, starts))
    // A client's word alone never widens a start: the Host reads the settings back itself.
    expect((await desktop.confirmed('tasks', start({ startMode: 'yolo' }))).status).toBe(201)
    expect(starts.at(-1)!.cliStartMode).toBeUndefined()
    expect(starts.at(-1)!.config).toBeUndefined()
    // A draft that picked a mode of its own keeps it, and the settings are not read for it.
    expect(
      (await desktop.confirmed('tasks', start({ startMode: 'auto', config: [{ configId: LADDER_MODE, value: 'plan' }] }))).status,
    ).toBe(201)
    expect(starts.at(-1)!.cliStartMode).toBeUndefined()
    expect(starts.at(-1)!.config).toEqual([{ configId: LADDER_MODE, value: 'plan' }])
    expect((await records(t)).filter(record => record.action === 'task.mode.widened')).toEqual([])
  })

  it('takes none for a start that is not the person’s own first words in a composer', async () => {
    const starts: CreateTaskInput[] = []
    const { t, desktop } = await fixture(harness({ mode: 'auto', wider: true }, starts))
    // A 待办's start carries outside content from its first turn: its own body cannot even ask for a mode read off this
    // Mac, and the start it makes through the same checks takes none.
    const { item } = await desktop.json<{ item: { id: string; revision: number } }>('work/items', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '看一眼 README', prompt: 'Hello', harnessId: 'configured-test' },
    })
    const asked = await desktop.confirmed(`work/items/${item.id}/start`, {
      method: 'POST',
      body: { requestId: randomUUID(), mode: 'agent', baseRevision: item.revision, startMode: 'auto' },
    })
    expect(asked.status).toBe(400)
    const started = await desktop.confirmed(`work/items/${item.id}/start`, {
      method: 'POST',
      body: { requestId: randomUUID(), mode: 'agent', baseRevision: item.revision },
    })
    expect(started.status).toBe(201)
    expect(starts).toHaveLength(1)
    expect(starts[0]!.cliStartMode).toBeUndefined()
    expect(starts[0]!.config).toBeUndefined()
    expect((await records(t)).filter(record => record.action === 'task.mode.widened')).toEqual([])
  })

  it('starts nothing for a lead that may dispatch work of its own, so it takes no mode either', async () => {
    const starts: CreateTaskInput[] = []
    const { t, desktop } = await fixture(harness({ mode: 'auto', wider: true }, starts))
    // 让它自己派活 runs on Latch 内置, which has no settings of its own to read; a Harness that has them cannot lead a
    // team at all, so this refusal is what a client sees. `startSession` excludes `autoTeam` from a hand start as well,
    // a clause nothing can reach today: no test fails without it.
    const asked = await desktop.confirmed('tasks', start({ startMode: 'auto', autoTeam: true }))
    expect(asked.status).toBe(409)
    expect(await asked.json()).toMatchObject({ error: 'auto-team-unsupported' })
    expect(starts).toEqual([])
    expect((await records(t)).filter(record => record.action === 'task.mode.widened')).toEqual([])
  })

  it('takes none for a Harness Latch cannot read, or for a start whose first words are not the person’s own', async () => {
    const starts: CreateTaskInput[] = []
    const { t, desktop } = await fixture(harness(undefined, starts))
    expect((await desktop.confirmed('tasks', start({ startMode: 'auto' }))).status).toBe(201)
    expect(starts.at(-1)!.cliStartMode).toBeUndefined()
    const source = ((await (await desktop.confirmed('tasks', start({}))).json()) as { sessionId: string }).sessionId
    await vi.waitFor(async () => expect((await t.host.bridge.detail(source)).summary.status).toBe('idle'), { timeout: 10_000 })
    const messages = (await t.host.bridge.detail(source)).messages
    const forked = await desktop.confirmed(
      'tasks',
      start({ startMode: 'auto', forkOf: { taskId: source, upToMessageId: messages.at(-1)!.id } }),
    )
    expect(forked.status).toBe(201)
    expect(starts.at(-1)!.cliStartMode).toBeUndefined()
    expect((await records(t)).filter(record => record.action === 'task.mode.widened')).toEqual([])
  })
})
