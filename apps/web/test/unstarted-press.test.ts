// The words a first press on 派活 left in an Agent's chat: said to have started nothing only where that is so.
import { expect, it } from 'vitest'
import type { AppSnapshot, HandoffSummary, TaskDetail } from '@latch-code/protocol'
import { pressWithoutTask } from '../src/handoffs/unstartedPress.ts'

const OWNER = 'agt_88366f51-6e6d-45a1-ac21-12a86b5d9b11'
const at = '2026-12-28T00:00:00.000Z'
const message = { id: 'u1', role: 'user', text: '修复重试计时', requestId: 'r1', createdAt: at }
const detail = ({ messages = [message], history, ...summary }: Record<string, unknown> = {}) =>
  ({
    summary: { id: 'chat', status: 'idle', mode: 'agent', agent: { customAgentId: OWNER }, updatedAt: at, ...summary },
    messages,
    ...(history ? { history } : {}),
  }) as unknown as TaskDetail
const snapshot = (handoffs?: Array<Partial<HandoffSummary>>, sessionId = 'chat') =>
  ({
    catalog: { features: { singleAgentChat: true, agentDirectDispatch: true } },
    agentChats: { [OWNER]: { state: 'ready', sessionId } },
    ...(handoffs ? { handoffs } : {}),
  }) as unknown as AppSnapshot

it('finds the lone message no turn belongs to, in the Agent’s own chat', () => {
  expect(pressWithoutTask(snapshot(), detail())).toMatchObject({ id: 'u1' })
  // Another chat's tasks say nothing of this one.
  expect(pressWithoutTask(snapshot([{ sourceSessionId: 'other', targetSessionId: 'chat', status: 'started' }]), detail())).toBeDefined()
})

it('is silent for a task on record, whatever became of it: the record’s own line says that', () => {
  for (const status of ['starting', 'started', 'start-unknown', 'start-failed', 'returned', 'withdrawn', 'closed'] as const)
    expect(pressWithoutTask(snapshot([{ sourceSessionId: 'chat', status }]), detail()), status).toBeUndefined()
})

it('is silent for a message sent to the Agent, answered or not, and once the chat has gone on', () => {
  for (const other of [
    { messages: [{ ...message, turnId: 'run-1' }] },
    { runId: 'run-1' },
    { status: 'running' },
    // A chat without tools keeps no turns on its messages, so there it means nothing.
    { mode: 'chat' },
    { messages: [message, { id: 'u2', role: 'user', text: '在哪？', turnId: 'run-1' }] },
    { history: { total: 4 } },
    { messages: [{ ...message, role: 'system' }] },
    { messages: [] },
  ])
    expect(pressWithoutTask(snapshot(), detail(other)), JSON.stringify(other)).toBeUndefined()
  // A topic, or the chat before this one, is not where a press goes.
  expect(pressWithoutTask(snapshot(undefined, 'newer'), detail())).toBeUndefined()
})
