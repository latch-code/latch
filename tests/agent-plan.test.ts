import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { currentTurnPlan } from '@latch-code/protocol'
import type { Bridge, ModelProvider, ToolDefinition } from '@latch-code/sdk'
import { createRuntime, createSnapshotStore } from '@latch-code/core'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'latch-plan-test-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const updatePlanTool: ToolDefinition = {
  name: 'update_plan',
  title: '更新任务清单',
  kind: 'other',
  description: 'Update session checklist.',
  requiresApproval: false,
  parameters: { type: 'object', additionalProperties: false, required: ['steps'], properties: { steps: { type: 'array' } } },
  execute: () => Promise.resolve({ text: 'OK' }),
}

function own(bridge: Bridge) {
  cleanups.push(() => bridge.close())
  return bridge
}

async function waitIdle(bridge: Bridge, sessionId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const detail = await bridge.detail(sessionId)
    if (detail.summary.status !== 'running' && detail.summary.status !== 'waiting-approval') return detail
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('Timed out waiting for session to settle')
}

describe('built-in runtime checklist plan', () => {
  it('records update_plan steps on both TaskDetail.plan and the turn user message, persists across reload, and clears on freshContext', async () => {
    const dir = await tempDir()
    const snapshotPath = join(dir, 'runtime.json')
    const tail = Array.from({ length: 250 }, (_, index) => ({ title: String(index), status: 'pending' }))
    let step = 0
    const provider: ModelProvider = {
      id: 'fixture',
      name: 'Fixture',
      model: 'fixture-model',
      async *stream() {
        step++
        if (step === 1) {
          yield {
            type: 'tool-call',
            call: {
              id: 'call-plan-1',
              name: 'update_plan',
              arguments: {
                steps: [
                  { title: '调研现有链路', status: 'completed', priority: 'high' },
                  { title: '实现内联卡片', status: 'in_progress', note: '编写样式与单测' },
                  { title: '执行回归验收', status: 'pending' },
                ],
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (step === 2) {
          yield {
            type: 'tool-call',
            call: {
              id: 'call-plan-2',
              name: 'update_plan',
              arguments: {
                steps: [
                  { title: '调研现有链路', status: 'completed', priority: 'high' },
                  { title: '实现内联卡片', status: 'completed' },
                  { title: '执行回归验收', status: 'skipped' },
                  ...tail,
                ],
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (step === 3) {
          yield { type: 'text', text: '第一轮已完成。' }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        yield { type: 'text', text: step === 4 ? '第二轮简单回答。' : '清空上下文后的新回答。' }
        yield { type: 'finish', reason: 'stop' }
      },
    }

    const registry = {
      acquire: () => ({ provider, tools: [updatePlanTool], release() {} }),
    }
    const bridge = own(
      createRuntime({
        dataDir: dir,
        workspaceRoot: dir,
        registry: registry as never,
        providerId: 'fixture',
        store: createSnapshotStore(snapshotPath),
      }),
    )

    const { sessionId } = await bridge.createTask({ prompt: '帮我完成模块开发', requestId: 'req-1' })
    const afterFirst = await waitIdle(bridge, sessionId)
    expect(afterFirst.plan).toEqual([
      { content: '调研现有链路', status: 'completed', priority: 'high' },
      { content: '实现内联卡片', status: 'completed' },
      { content: '执行回归验收', status: 'skipped' },
      ...tail.map(({ title, status }) => ({ content: title, status })),
    ])
    const firstUser = afterFirst.messages.find(message => message.role === 'user')
    expect(firstUser?.turn?.plan).toEqual(afterFirst.plan)

    // Reload after Turn 1 preserves both the latest turn's session plan and per-turn plan.
    await bridge.close()
    const afterFirstReload = own(
      createRuntime({
        dataDir: dir,
        workspaceRoot: dir,
        registry: registry as never,
        providerId: 'fixture',
        store: createSnapshotStore(snapshotPath),
      }),
    )
    const restoredAfterFirst = await afterFirstReload.detail(sessionId)
    expect(restoredAfterFirst.plan).toEqual(afterFirst.plan)
    expect(restoredAfterFirst.messages.filter(message => message.role === 'user')[0]?.turn?.plan).toEqual(afterFirst.plan)

    // Turn 2 does not call update_plan: Turn 1 keeps its own turn.plan, while TaskDetail.plan clears for Turn 2.
    await afterFirstReload.prompt(sessionId, '顺便问个小问题', 'req-2')
    const afterSecond = await waitIdle(afterFirstReload, sessionId)
    expect(afterSecond.plan).toBeUndefined()
    const users = afterSecond.messages.filter(message => message.role === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]!.turn?.plan).toEqual(afterFirst.plan)
    expect(users[1]!.turn?.plan).toBeUndefined()

    // Reload after Turn 2 keeps Turn 1's historical plan and does not resurrect stale TaskDetail.plan on Turn 2.
    await afterFirstReload.close()
    const reloaded = own(
      createRuntime({
        dataDir: dir,
        workspaceRoot: dir,
        registry: registry as never,
        providerId: 'fixture',
        store: createSnapshotStore(snapshotPath),
      }),
    )
    const restored = await reloaded.detail(sessionId)
    expect(restored.plan).toBeUndefined()
    expect(restored.messages.filter(message => message.role === 'user')[0]?.turn?.plan).toEqual(afterFirst.plan)

    // Starting a fresh context also keeps Turn 1's historical turn.plan intact and leaves TaskDetail.plan empty.
    await reloaded.prompt(sessionId, '开始新上下文', 'req-3', { freshContext: true })
    const afterFresh = await waitIdle(reloaded, sessionId)
    expect(afterFresh.plan).toBeUndefined()
    const allUsers = afterFresh.messages.filter(message => message.role === 'user')
    expect(allUsers[0]!.turn?.plan).toEqual(afterFirst.plan)
    expect(allUsers[2]!.turn?.plan).toBeUndefined()
  })

  it('migrates a legacy top-level task.plan onto the prior turn on new turn start and hides stale persisted task.plan', async () => {
    const dir = await tempDir()
    const snapshotPath = join(dir, 'runtime.json')
    const legacyPlan = [{ content: 'Legacy step', status: 'completed' as const }]
    const provider: ModelProvider = {
      id: 'fixture',
      name: 'Fixture',
      model: 'fixture-model',
      async *stream() {
        yield { type: 'text', text: '新回合回答。' }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const registry = { acquire: () => ({ provider, tools: [updatePlanTool], release() {} }) }
    const runtime = own(
      createRuntime({
        dataDir: dir,
        workspaceRoot: dir,
        registry: registry as never,
        providerId: 'fixture',
        store: createSnapshotStore(snapshotPath),
      }),
    )
    const { sessionId } = await runtime.createTask({ prompt: '旧回合', requestId: 'legacy-1' })
    await waitIdle(runtime, sessionId)
    await runtime.close()

    // Simulate a legacy pre-TurnStats.plan snapshot (top-level plan only, no turn.plan) and reopen.
    const legacyWriter = createSnapshotStore(snapshotPath)
    const saved = await legacyWriter.load()
    saved.tasks[sessionId]!.plan = legacyPlan
    await legacyWriter.commit(saved)
    await legacyWriter.close()
    const reopened = own(
      createRuntime({
        dataDir: dir,
        workspaceRoot: dir,
        registry: registry as never,
        providerId: 'fixture',
        store: createSnapshotStore(snapshotPath),
      }),
    )
    expect((await reopened.detail(sessionId)).plan).toEqual(legacyPlan)

    // Starting Turn 2 preserves the legacy plan on Turn 1 and clears top-level plan for Turn 2.
    await reopened.prompt(sessionId, '新回合', 'legacy-2')
    const afterTurn2 = await waitIdle(reopened, sessionId)
    expect(afterTurn2.plan).toBeUndefined()
    const users = afterTurn2.messages.filter(message => message.role === 'user')
    expect(users[0]!.turn?.plan).toEqual(legacyPlan)
    expect(users[1]!.turn?.plan).toBeUndefined()
    await reopened.close()

    // Simulate a pre-fix snapshot that still kept stale task.plan after Turn 2 started without a plan.
    const staleWriter = createSnapshotStore(snapshotPath)
    const stale = await staleWriter.load()
    stale.tasks[sessionId]!.plan = legacyPlan
    await staleWriter.commit(stale)
    await staleWriter.close()
    const checked = own(
      createRuntime({
        dataDir: dir,
        workspaceRoot: dir,
        registry: registry as never,
        providerId: 'fixture',
        store: createSnapshotStore(snapshotPath),
      }),
    )
    const staleDetail = await checked.detail(sessionId)
    expect(staleDetail.plan).toBeUndefined()
    expect(currentTurnPlan(staleDetail.messages, legacyPlan)).toBeUndefined()
    expect(staleDetail.messages.filter(message => message.role === 'user')[0]!.turn?.plan).toEqual(legacyPlan)
  })
})
