import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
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

    // Turn 2 does not call update_plan: Turn 1 keeps its own turn.plan, and Turn 2 has none.
    await bridge.prompt(sessionId, '顺便问个小问题', 'req-2')
    const afterSecond = await waitIdle(bridge, sessionId)
    const users = afterSecond.messages.filter(message => message.role === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]!.turn?.plan).toEqual(afterFirst.plan)
    expect(users[1]!.turn?.plan).toBeUndefined()

    // Reload from disk snapshot preserves both session plan and per-turn plan.
    await bridge.close()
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
    expect(restored.plan).toEqual(afterFirst.plan)
    expect(restored.messages.filter(message => message.role === 'user')[0]?.turn?.plan).toEqual(afterFirst.plan)

    // Starting a fresh context clears TaskDetail.plan while keeping Turn 1's historical turn.plan intact.
    await reloaded.prompt(sessionId, '开始新上下文', 'req-3', { freshContext: true })
    const afterFresh = await waitIdle(reloaded, sessionId)
    expect(afterFresh.plan).toBeUndefined()
    const allUsers = afterFresh.messages.filter(message => message.role === 'user')
    expect(allUsers[0]!.turn?.plan).toEqual(afterFirst.plan)
    expect(allUsers[2]!.turn?.plan).toBeUndefined()
  })
})
