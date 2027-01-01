import { onTestFinished, vi } from 'vitest'
import { HARNESS_PROFILES, type HarnessProfile } from '../../src/profiles/index.ts'
import type { AcpDialect } from '../../src/wires/dialect.ts'
import { fakeAgent } from './fake-bridge.ts'

const SESSION = '$SESSION'
/** The ID Latch gave the nth prompt it sent, an addition's command included; counted from 1. */
export const PROMPT = (n: number) => `$PROMPT${n}.`

const about = (method: string, params: Record<string, unknown>) => ({ notify: { method, params: { sessionId: SESSION, ...params } } })
/** Grok runs this turn; without an ID, none. `waiting`: the prompts behind it. */
export const runs = (id?: string, text = 'words', waiting: string[] = []) =>
  about('_x.ai/queue/changed', {
    entries: waiting.map(item => ({ id: item, kind: 'prompt' })),
    ...(id ? { runningPromptId: id, runningText: text, runningKind: 'prompt' } : {}),
  })
/** A piece of a reply in the turn of this ID; `streamStartMs` tells the replies of one turn apart. */
export const says = (promptId: string, text: string, streamStartMs = 1) =>
  about('session/update', {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    _meta: { promptId, streamStartMs, eventId: `event-${text}`, chunkId: 1 },
  })
/** A line of Grok's own in the turn of this ID, with the time of the reply before it. */
export const notes = (promptId: string, text: string, streamStartMs = 1) =>
  about('session/update', {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    _meta: { promptId, streamStartMs, eventId: `event-${text}` },
  })
export const tells = (update: Record<string, unknown>, params: Record<string, unknown> = {}) =>
  about('_x.ai/session_notification', { update, ...params })
export const over = (id: string, stop_reason = 'end_turn', more: Record<string, unknown> = {}) =>
  tells({
    sessionUpdate: 'turn_completed',
    prompt_id: id,
    stop_reason,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, modelCalls: 1, modelUsage: { m: { inputTokens: 10 } } },
    ...more,
  })
export const goal = (status: string, more: Record<string, unknown> = {}) =>
  tells({ sessionUpdate: 'goal_updated', goal_id: 'g', objective: 'ship it', status, ...more })
export const scheduled = (kind: 'created' | 'deleted' | 'fired', more: Record<string, unknown> = {}) =>
  about(`_x.ai/scheduled_task_${kind}`, { update: { sessionUpdate: `scheduled_task_${kind}`, task_id: 'timer', ...more } })
export const spawned = (id: string, description: string) =>
  tells({
    sessionUpdate: 'subagent_spawned',
    subagent_id: id,
    child_session_id: id,
    parent_session_id: SESSION,
    subagent_type: 'general-purpose',
    description,
  })
/** A subagent's own words, in its own session. */
export const childSays = (id: string, text: string) => ({
  notify: {
    method: 'session/update',
    params: { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  },
})
export const finished = (id: string, will_wake: boolean, more: Record<string, unknown> = {}) =>
  tells({
    sessionUpdate: 'subagent_finished',
    subagent_id: id,
    child_session_id: id,
    status: 'completed',
    output: 'found',
    will_wake,
    ...more,
  })

/** The ends of the nth prompt as Grok reports them before it answers it, with what it says in between. */
export const ends = (n: number, ...between: unknown[]) => [runs(), over(PROMPT(n)), ...between]
export const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`

/** Grok 1.0.100 as the fake agent plays it: a step may name a prompt of Latch's by its number (`PROMPT`). */
export async function fakeGrok(env: Record<string, string> = {}, options: Parameters<typeof fakeAgent>[1] = {}) {
  const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
  const real = profiles.get('grok')!
  profiles.set('grok', {
    ...real,
    dialect: io => {
      const sent: string[] = []
      const note = (params: unknown) => {
        const id = (params as { _meta?: { promptId?: string } })._meta?.promptId
        if (id) sent.push(id)
      }
      const base = real.dialect!({
        ...io,
        request: (method, params, timeoutMs) => {
          if (method === 'session/prompt') note(params)
          return io.request(method, params, timeoutMs)
        },
      })
      const dialect: Partial<AcpDialect> = {
        prompt(params) {
          const asked = base.prompt!(params)
          note(asked)
          return asked
        },
        observe(method, params) {
          const named = JSON.stringify(params).replace(/\$PROMPT(\d+)\./gu, (_, n: string) => sent[Number(n) - 1] ?? 'none')
          return base.observe!(method, Object.assign(params as object, JSON.parse(named)))
        },
      }
      return Object.defineProperties(
        {},
        { ...Object.getOwnPropertyDescriptors(base), ...Object.getOwnPropertyDescriptors(dialect) },
      ) as AcpDialect
    },
  })
  onTestFinished(() => void profiles.set('grok', real))
  const fixture = await fakeAgent(
    {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_CAPS: 'resume,images',
      FAKE_ACP_GROK_INIT: '1',
      FAKE_ACP_VERSION: '1.0.100',
      FAKE_ACP_ANSWERS: JSON.stringify({
        '_x.ai/interject': { result: { result: { status: 'queued' } } },
        '_x.ai/session/rename': { result: { success: true } },
      }),
      ...env,
    },
    options,
    { presetId: 'grok' },
  )
  /** The params of each request or notification of these methods that reached the agent, in order. */
  const received = async (...methods: string[]) =>
    (await fixture.log())
      .filter(entry => entry.event === 'recv' && methods.includes(String(entry.method)))
      .map(entry => ({ method: entry.method!, ...(entry.params as Record<string, unknown>) }) as Record<string, unknown>)
  const exited = async () => (await fixture.log()).some(entry => entry.event === 'exit' || entry.event === 'signal')
  return { ...fixture, received, exited, soon: <T>(assert: () => Promise<T>) => vi.waitFor(assert, { timeout: 5_000, interval: 10 }) }
}
