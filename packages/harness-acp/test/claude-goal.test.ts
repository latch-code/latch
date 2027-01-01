// The goal of a Claude session: read from its transcript, and shown by whether Claude works towards it.
import { appendFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GOAL_META, GOAL_UPDATE, SESSION_MOVED_UPDATE } from '../src/protocol.ts'
import { GoalRecord } from '../src/wires/claude-goal.ts'
import { claudeFixture, line, prompt as row, uuidOf, type ClaudeFixture } from './helpers/claude-store.ts'
import { harness, SESSION, SPEC, tick, updates, type Harness } from './helpers/claude-query.ts'

const CLEAR = { clear: '/goal clear' }
const status = (attachment: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  `${JSON.stringify({ type: 'attachment', uuid: 'x', ...over, attachment: { type: 'goal_status', ...attachment } })}\n`
const SET = (condition: string) => status({ met: false, sentinel: true, condition })
const UNMET = (condition: string, reason: string) => status({ met: false, condition, reason })
const MET = (condition: string, reason: string) => status({ met: true, condition, reason, iterations: 2 })
const CLEARED = (condition: string) => status({ met: true, sentinel: true, condition })

let store: ClaudeFixture
let file: string
beforeEach(async () => {
  store = await claudeFixture()
  file = join(store.projectDir, `${SESSION}.jsonl`)
})
afterEach(() => store.remove())

describe('the goal in a transcript', () => {
  const record = () => new GoalRecord(store.config, SESSION)

  it('is the last one set, judged or cleared, read on from where the last read ended', async () => {
    const goal = record()
    expect(await goal.read()).toBeUndefined()
    await writeFile(file, `${JSON.stringify({ type: 'user', message: 'about "goal_status"' })}\n`)
    expect(await goal.read()).toBeNull()
    await appendFile(file, SET('a file'))
    expect(await goal.read()).toEqual({ objective: 'a file', state: 'open' })
    await appendFile(file, UNMET('a file', 'not yet'))
    expect(await goal.read()).toEqual({ objective: 'a file', state: 'open', reason: 'not yet' })
    // A line Claude is still writing counts once it is whole.
    const met = MET('a file', 'there')
    await appendFile(file, met.slice(0, 40))
    expect(await goal.read()).toMatchObject({ state: 'open' })
    await appendFile(file, met.slice(40))
    expect(await goal.read()).toEqual({ objective: 'a file', state: 'met', reason: 'there' })
    await appendFile(file, SET('two') + status({ met: false, failed: true, condition: 'two', reason: 'cannot' }))
    expect(await goal.read()).toEqual({ objective: 'two', state: 'failed', reason: 'cannot' })
    await appendFile(file, CLEARED('two'))
    expect(await goal.read()).toBeNull()
  })

  it('skips lines it cannot use: a subagent’s, a malformed one and one past any sensible size', async () => {
    const huge = JSON.stringify({ type: 'user', message: `"goal_status" ${'x'.repeat(2 * 1024 * 1024)}` })
    await writeFile(
      file,
      `${SET('kept')}${status({ met: true, condition: 'other' }, { isSidechain: true })}{"goal_status"\n${huge}\n${status({ met: 'yes', condition: 'odd' })}`,
    )
    expect(await record().read()).toEqual({ objective: 'kept', state: 'open' })
    await appendFile(file, MET('kept', 'done'))
    expect(await record().read()).toMatchObject({ state: 'met' })
  })
})

describe('the goal Latch shows', () => {
  const goals = (h: Harness) => updates(h, GOAL_UPDATE).map(update => update.goal)
  const result = (over: Record<string, unknown> = {}) => ({ type: 'result', subtype: 'success', is_error: false, ...over })
  const unmet = { type: 'user', parent_tool_use_id: null, isSynthetic: true, goal_not_met: true, message: { content: [] } }

  /** A session with one message, so that there is something to resume. */
  const begun = () => store.write(SESSION, [line(SESSION, store.project)(row(uuidOf(1), null, 'go'))])

  async function open(reads = true) {
    const h = harness(undefined, { ...SPEC, env: { ...SPEC.env, HOME: store.home, CLAUDE_CONFIG_DIR: store.config } }, reads)
    const opened = (await h.wire.request('session/resume', { sessionId: SESSION, cwd: store.project, mcpServers: [] })) as {
      _meta?: Record<string, unknown>
    }
    const q = h.queries[0]!
    const send = async (text: string) => {
      const answer = h.wire.request('session/prompt', { sessionId: SESSION, prompt: [{ type: 'text', text }] })
      await tick()
      q.out.push({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: `m-${text}` } } })
      await tick()
      return { answer }
    }
    return { h, q, send, meta: opened._meta?.[GOAL_META] }
  }

  it('comes with a resumed session as paused, runs with the next turn, and ends as Claude judged it', async () => {
    await begun()
    await appendFile(file, SET('a file'))
    const { h, q, send, meta } = await open()
    expect(meta).toEqual({ objective: 'a file', status: 'paused', commands: CLEAR })
    const { answer } = await send('go on')
    expect(goals(h)).toEqual([{ objective: 'a file', status: 'active' }])
    await appendFile(file, UNMET('a file', 'not yet'))
    q.out.push(unmet)
    await vi.waitFor(() => expect(goals(h).at(-1)).toEqual({ objective: 'a file', status: 'active', reason: 'not yet' }))
    await appendFile(file, MET('a file', 'there'))
    q.out.push(result())
    await answer
    expect(goals(h).at(-1)).toEqual({ objective: 'a file', status: 'complete', reason: 'there' })
  })

  it('is paused by a stop, and stays active while background work of Claude’s own goes on', async () => {
    await begun()
    await appendFile(file, SET('a file'))
    const { h, q, send } = await open()
    const working = await send('go on')
    q.out.push({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1' }] })
    q.out.push(result())
    await working.answer
    expect(goals(h).at(-1)).toMatchObject({ status: 'active' })
    q.out.push({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
    const stopped = await send('more')
    h.wire.notify('session/cancel', { sessionId: SESSION })
    q.interruptAck!()
    q.out.push(result({ subtype: 'error_during_execution', is_error: true }))
    await stopped.answer
    expect(goals(h).at(-1)).toEqual({ objective: 'a file', status: 'paused', commands: CLEAR })
    // The record of how it ended can follow the result: it is read again once Claude is idle.
    await appendFile(file, status({ met: false, failed: true, condition: 'a file', reason: 'cannot' }))
    q.out.push({ type: 'system', subtype: 'session_state_changed', state: 'idle' })
    await vi.waitFor(() => expect(goals(h).at(-1)).toEqual({ objective: 'a file', status: 'blocked', reason: 'cannot' }))
  })

  it('goes with /goal clear, and with the conversation', async () => {
    await begun()
    const { h, q, send, meta } = await open()
    expect(meta).toBeNull()
    const set = async () => {
      const { answer } = await send('/goal a file')
      await appendFile(file, SET('a file'))
      q.out.push({
        type: 'assistant',
        parent_tool_use_id: null,
        local_command_run: { command: 'goal', args: 'a file' },
        message: { id: 'said', model: '<synthetic>', content: [{ type: 'text', text: 'Goal set: a file' }] },
      })
      await vi.waitFor(() => expect(goals(h).at(-1)).toMatchObject({ status: 'active' }))
      q.out.push(result())
      await answer
      expect(goals(h).at(-1)).toMatchObject({ status: 'paused' })
    }
    await set()
    const { answer } = await send('/goal clear')
    await appendFile(file, CLEARED('a file'))
    q.out.push(result({ local_command: 'goal' }))
    await answer
    expect(goals(h).at(-1)).toBeNull()
    await set()
    q.out.push({ type: 'conversation_reset', session_id: SESSION })
    q.out.push({ type: 'system', subtype: 'status', session_id: '5a1f0c9e-7b2d-4e63-8a94-3c5d6e7f8091' })
    await tick()
    expect(updates(h, SESSION_MOVED_UPDATE)).toHaveLength(1)
    expect(goals(h).at(-1)).toBeNull()
  })

  it('is not read where the Host lets Latch read nothing of Claude’s', async () => {
    await writeFile(file, SET('a file'))
    const { h, send, meta } = await open(false)
    expect(meta).toBeUndefined()
    await send('go on')
    expect(goals(h)).toEqual([])
  })
})
