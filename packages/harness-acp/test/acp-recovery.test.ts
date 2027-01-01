import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { AUTO_CONTINUE_CONFIG_ID, CONTINUATION_PROMPT, RESEED_CONFIG_ID, type Message } from '@latch-code/protocol'
import { sessionLogName } from '@latch-code/core/node-kit'
import { readStoredSession } from '@latch-code/testkit'
import { createAcpStore } from '../src/store.ts'
import { alive, assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const AT = '2026-12-01T00:00:00.000Z'
const step = (id: string, state: Message['state']): Message => ({
  id,
  role: 'tool',
  text: '',
  toolName: 'execute',
  state,
  createdAt: AT,
  tool: { title: id, kind: 'execute' },
})
const subagent = (id: string, status: 'running' | 'waiting' | 'done', steps: Message[]): Message => ({
  id,
  role: 'tool',
  text: '',
  toolName: 'subagent',
  createdAt: AT,
  ...(status === 'done' ? { state: 'completed' as const } : { state: 'running' as const }),
  subagent: { title: id, observability: 'streamed', status, steps },
})

it('settles the subagents an idle session still showed as working when the Host stopped, and rewrites no other session', async () => {
  const fixture = await fakeAgent()
  const first = await fixture.open()
  const lost = await fixture.start(first, 'echo one')
  const quiet = await fixture.start(first, 'echo two')
  await settled(first, lost)
  await settled(first, quiet)
  await first.close()

  // As a turn that went idle leaves them while its subagents work on in the background: only the process's exit settles
  // these rows, and a Host that was killed saw none.
  const store = createAcpStore(fixture.dataDir)
  const state = await store.load()
  state.tasks[lost]!.messages.push(
    subagent('working', 'running', [
      step('ran', 'completed'),
      step('running', 'running'),
      step('asked', 'awaiting-approval'),
      subagent('nested', 'waiting', [step('nested-queued', 'queued')]),
    ]),
    subagent('finished', 'done', [step('finished-step', 'completed')]),
  )
  await store.commit(state, lost)
  await store.close()
  const file = (id: string) => join(fixture.dataDir, 'acp-store', 'sessions', sessionLogName(id))
  const seen = async (id: string) => {
    const { ino, mtimeMs } = await stat(file(id))
    return { ino, mtimeMs, text: JSON.stringify(await readStoredSession(file(id))) }
  }
  const before = { lost: await seen(lost), quiet: await seen(quiet) }
  const updatedAt = state.tasks[lost]!.summary.updatedAt

  const reopened = await fixture.open()
  const detail = await reopened.detail(lost)
  const row = (id: string) => detail.messages.find(message => message.id === id)!
  // Nobody can say what they did: the rows say so, as they do when the agent's process exits.
  expect(row('working').subagent).toMatchObject({ status: 'unknown' })
  expect(row('working')).not.toHaveProperty('state')
  const [ran, running, asked, nested] = row('working').subagent!.steps
  expect(ran).toMatchObject({ state: 'completed' })
  expect(running).toMatchObject({ state: 'failed' })
  expect(running!.text).toContain('结果未知')
  expect(asked).toMatchObject({ state: 'cancelled', tool: { decision: { outcome: 'cancelled' } } })
  expect(nested!.subagent).toMatchObject({ status: 'unknown' })
  expect(nested!.subagent!.steps[0]).toMatchObject({ state: 'cancelled' })
  expect(row('finished')).toMatchObject({ state: 'completed', subagent: { status: 'done', steps: [{ state: 'completed' }] } })
  // The session's own turn had ended: it is not a turn the restart interrupted, and it does not move in the list.
  expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed', updatedAt })
  expect(systemText(detail)).not.toContain('重启')

  // On disk as well, so the next restart finds nothing to do; the session without such rows was not written again.
  const after = { lost: await seen(lost), quiet: await seen(quiet) }
  expect(after.lost.text).not.toBe(before.lost.text)
  expect(after.lost.text).not.toContain('"status":"running"')
  expect(after.lost.text).not.toContain('"status":"waiting"')
  expect(after.quiet).toEqual(before.quiet)
  await reopened.close()
  expect(await seen(lost)).toEqual(after.lost)
  const again = await fixture.open()
  expect((await again.detail(lost)).messages).toEqual(detail.messages)
  expect(await seen(lost)).toEqual(after.lost)
  expect(await seen(quiet)).toEqual(before.quiet)
})

/** Resolves to false when `promise` has not settled in time: a hang shows as a failed expectation, not as a test that never ends. */
const within = (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => true), new Promise<false>(resolve => setTimeout(() => resolve(false), ms))])

it('ends a turn as failed when recording its end throws, and still closes', async () => {
  const secret = 'definition-secret-4f9a1c'
  const fixture = await fakeAgent({ FAKE_SECRET: secret, FAKE_ACP_CAPS: 'resume' })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'hang')
  await until(bridge, sessionId, detail => detail.messages.some(message => message.id === 'tool:1:call_1' && message.state === 'running'))
  // The first thing the end of a turn does, failing once as a defect in any of its steps would.
  const failing = vi.spyOn(bridge as unknown as { dropLag(taskId: string): void }, 'dropLag').mockImplementationOnce(() => {
    throw new Error(`broken while ending the turn: ${secret}`)
  })
  await bridge.cancel(sessionId)
  const detail = await settled(bridge, sessionId)
  failing.mockRestore()
  expect(detail.summary).toMatchObject({ status: 'failed', runOutcome: 'interrupted' })
  expect(detail.messages.find(message => message.id === 'tool:1:call_1')).toMatchObject({ state: 'failed' })
  expect(detail.messages.at(-1)).toMatchObject({ role: 'system', state: 'failed' })
  expect(systemText(detail)).toContain('结束这一轮时出错')
  expect(systemText(detail)).not.toContain(secret)
  // Said once in the owner's log, without the value the error carried.
  const logged = fixture.diagnostics.filter(line => line.includes('结束本轮时出错'))
  expect(logged).toHaveLength(1)
  expect(logged[0]).toContain('broken while ending the turn')
  expect(logged[0]).not.toContain(secret)
  // It ended, so it is counted and has its line like any other turn, once, as the session says it ended.
  const ends = () => fixture.events.filter(event => event.name === 'turn-end')
  expect(ends()).toEqual([expect.objectContaining({ session: sessionId, outcome: 'interrupted', toolCalls: 1 })])
  expect(fixture.driver.counters!().turns).toEqual({ completed: 0, failed: 0, cancelled: 0, interrupted: 1 })
  // The turn is over for the session: it takes the next one, and that one ends as usual.
  await fixture.prompt(bridge, sessionId, 'echo again')
  const next = await settled(bridge, sessionId)
  expect(next.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  expect(assistantText(next)).toContain('again')
  expect(ends().map(event => event.outcome)).toEqual(['interrupted', 'completed'])
  expect(fixture.driver.counters!().turns).toEqual({ completed: 1, failed: 0, cancelled: 0, interrupted: 1 })
  expect(await within(bridge.close(), 5_000)).toBe(true)
})

it('counts a turn whose end throws before anything was sent as failed, once', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_INIT_DELAY: '300' })
  const bridge = await fixture.open()
  // Stopped while the agent's process is still starting: the prompt never went out.
  const sessionId = await fixture.start(bridge, 'echo never sent')
  vi.spyOn(bridge as unknown as { dropLag(taskId: string): void }, 'dropLag').mockImplementationOnce(() => {
    throw new Error('broken while ending the turn')
  })
  await bridge.cancel(sessionId)
  const detail = await settled(bridge, sessionId)
  expect(detail.summary).toMatchObject({ status: 'failed', runOutcome: 'failed' })
  expect(fixture.events.filter(event => event.name === 'turn-end')).toEqual([
    expect.objectContaining({ session: sessionId, outcome: 'failed', toolCalls: 0 }),
  ])
  expect(fixture.driver.counters!().turns).toEqual({ completed: 0, failed: 1, cancelled: 0, interrupted: 0 })
  expect(await within(bridge.close(), 5_000)).toBe(true)
})

it('keeps the outcome a turn already has when a later step of its end throws: a person’s cancel stays cancelled', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'count 1000')
  await until(bridge, sessionId, detail => detail.liveText.length > 0)
  // A step of the end that runs once the status and the notes are in the session, before the run is let go.
  const tracking = (bridge as unknown as { fileTracking: { capture(runId: string): unknown } }).fileTracking
  const failing = vi.spyOn(tracking, 'capture').mockImplementationOnce(() => {
    throw new Error('broken after the outcome was written')
  })
  await bridge.cancel(sessionId)
  const detail = await settled(bridge, sessionId)
  expect(failing).toHaveBeenCalledTimes(1)
  failing.mockRestore()
  expect(detail.summary).toMatchObject({ status: 'cancelled', runOutcome: 'cancelled' })
  // No second note beside what the cancel itself left, and nothing marked failed.
  expect(systemText(detail)).not.toContain('出错')
  expect(detail.messages.filter(message => message.state === 'failed')).toEqual([])
  expect(fixture.diagnostics.filter(line => line.includes('结束本轮时出错'))).toHaveLength(1)
  // Counted when its outcome was written, and not again by the guard.
  expect(fixture.events.filter(event => event.name === 'turn-end').map(event => event.outcome)).toEqual(['cancelled'])
  expect(fixture.driver.counters!().turns).toEqual({ completed: 0, failed: 0, cancelled: 1, interrupted: 0 })
  // The session takes the next turn, and the cancelled one reached the store as it was recorded.
  await fixture.prompt(bridge, sessionId, 'echo again')
  const next = await settled(bridge, sessionId)
  expect(next.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  expect(next.messages.slice(0, detail.messages.length)).toEqual(detail.messages)
  expect(await within(bridge.close(), 5_000)).toBe(true)
  const reopened = await fixture.open()
  expect((await reopened.detail(sessionId)).messages).toEqual(next.messages)
  await reopened.close()
})

it('still closes when a turn fails to end after the session was recorded', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'echo one')
  // After the turn's result is in the session: only whoever waits for the turn is still owed its end.
  vi.spyOn(bridge as unknown as { afterRunProcess(run: unknown): void }, 'afterRunProcess').mockImplementationOnce(() => {
    throw new Error('broken after the turn was recorded')
  })
  const detail = await settled(bridge, sessionId)
  expect(detail.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  await vi.waitFor(() => expect(fixture.diagnostics.join('\n')).toContain('结束本轮时出错'), { timeout: 3_000, interval: 10 })
  expect(systemText(detail)).not.toContain('出错')
  expect(await within(bridge.close(), 5_000)).toBe(true)
})

/** The sessions whose calls of their last turn, raw input and output included, the runtime still holds in memory. */
const heldCalls = (bridge: unknown) => [...(bridge as { tools: Map<string, unknown> }).tools.keys()]

it("lets go of a session's calls once its idle process is reclaimed, and the next turn works as before", async () => {
  const fixture = await fakeAgent({ FAKE_ACP_CAPS: 'resume' }, { idleMs: 60 })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'review')
  const first = await settled(bridge, sessionId)
  const { pid } = (await fixture.log()).find(entry => entry.event === 'start')!
  // Between turns the process may still report on them, so they stay until it is gone.
  expect(alive(pid)).toBe(true)
  expect(heldCalls(bridge)).toEqual([sessionId])
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000, interval: 10 })
  await vi.waitFor(() => expect(heldCalls(bridge)).toEqual([]), { timeout: 2_000, interval: 10 })
  // The rows are the record: nothing of the turn changed when its calls went.
  expect((await bridge.detail(sessionId)).messages).toEqual(first.messages)

  await fixture.prompt(bridge, sessionId, 'review')
  const second = await settled(bridge, sessionId)
  expect(second.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  const call = (turn: number) => second.messages.find(message => message.id === `tool:${turn}:call_1`)
  expect(call(1)).toEqual(first.messages.find(message => message.id === 'tool:1:call_1'))
  expect(call(2)).toMatchObject({ state: 'completed', tool: { title: 'Run ls' } })
  expect((await fixture.log()).filter(entry => entry.event === 'start')).toHaveLength(2)
})

it("lets go of a session's calls when its process died under the turn", async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'crash')
  const detail = await settled(bridge, sessionId)
  expect(detail.summary).toMatchObject({ status: 'failed', runEnd: { reason: 'process-exited' } })
  expect(detail.messages.find(message => message.id === 'tool:1:call_1')).toMatchObject({ state: 'failed' })
  await vi.waitFor(() => expect(heldCalls(bridge)).toEqual([]), { timeout: 2_000, interval: 10 })
})

it('preserves the streamed assistant reply under its live ID when ending the turn throws before settleSegment', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'count 1000')
  const streaming = await until(bridge, sessionId, detail => detail.liveText.length > 0 && Boolean(detail.liveMessageId))
  const liveId = streaming.liveMessageId!
  const failing = vi.spyOn(bridge as unknown as { dropLag(taskId: string): void }, 'dropLag').mockImplementationOnce(() => {
    throw new Error('broken before settleSegment')
  })
  await bridge.cancel(sessionId)
  const detail = await settled(bridge, sessionId)
  failing.mockRestore()
  const preserved = detail.messages.find(message => message.id === liveId)
  expect(preserved).toMatchObject({ id: liveId, role: 'assistant', state: 'failed' })
  expect(preserved!.text.length).toBeGreaterThan(0)
  expect(detail.messages.at(-1)).toMatchObject({ role: 'system', state: 'failed' })
  await bridge.close()
  const reopened = await fixture.open()
  expect((await reopened.detail(sessionId)).messages.find(message => message.id === liveId)).toEqual(preserved)
  await reopened.close()
})

it('sets the mode after a history that took longer to arrive than binding a session has', async () => {
  const fixture = await fakeAgent({
    FAKE_ACP_CAPS: 'load',
    FAKE_ACP_CONFIG: 'options',
    FAKE_ACP_MODES: 'build,plan',
    FAKE_ACP_RESUME_MODE: 'build',
    FAKE_ACP_SLOW_SETUP: '300',
  })
  const first = await fixture.open()
  const id = await fixture.start(first, 'echo one')
  await settled(first, id)
  await first.setConfig!(id, 'mode', 'plan')
  await first.close()

  let shift = 0
  const bridge = await fixture.open({ clock: () => Date.now() + shift })
  const sent = async (method: string) => (await fixture.log()).filter(entry => entry.event === 'recv' && entry.method === method).length
  const before = await sent('session/set_config_option')
  const again = fixture.prompt(bridge, id, 'echo two')
  await vi.waitFor(async () => expect(await sent('session/load')).toBe(1), { timeout: 5_000, interval: 10 })
  shift = 10 * 60_000
  await again
  const detail = await settled(bridge, id)
  expect(detail.messages.at(-1)).toMatchObject({ role: 'assistant', text: expect.stringContaining('two') })
  expect(await sent('session/set_config_option')).toBe(before + 1)
  expect(detail.config?.find(option => option.id === 'mode')?.currentValue).toBe('plan')
})

it('tags max_tokens with model-incomplete by default and runs bounded 3-step auto-continuation when opted in', async () => {
  const fixture = await fakeAgent({ FAKE_ACP_CAPS: 'resume' })
  const bridge = await fixture.open()

  // Default (opt-out): a max_tokens stop records errorCode: 'model-incomplete' without sending another prompt.
  const manualId = await fixture.start(bridge, 'max-tokens 1')
  const manual = await settled(bridge, manualId)
  expect(manual.summary).toMatchObject({ status: 'failed', runOutcome: 'failed' })
  expect(manual.autoContinue).toBeUndefined()
  expect(manual.messages.at(-1)).toMatchObject({
    role: 'system',
    state: 'failed',
    errorCode: 'model-incomplete',
  })
  expect(assistantText(manual)).toBe('partial-1')

  // Opt-in via ~auto_continue: automatically sends CONTINUATION_PROMPT and settles idle when completed within 3 steps.
  await bridge.setConfig!(manualId, AUTO_CONTINUE_CONFIG_ID, 'true')
  expect((await bridge.detail(manualId)).autoContinue).toBe(true)
  expect(await bridge.readConfig!(manualId, AUTO_CONTINUE_CONFIG_ID, 'true')).toEqual({
    kind: 'read',
    currentValue: 'true',
    asked: true,
  })
  await fixture.prompt(bridge, manualId, 'max-tokens 2')
  const recovered = await settled(bridge, manualId)
  expect(recovered.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  expect(assistantText(recovered)).toContain('partial-2')
  expect(assistantText(recovered)).toContain('complete-3')
  expect(systemText(recovered)).toContain('正在自动续写（1/3）')
  expect(systemText(recovered)).toContain('正在自动续写（2/3）')
  const prompts = (await fixture.log()).filter(
    entry =>
      entry.event === 'prompt-blocks'
      && Array.isArray(entry.blocks)
      && entry.blocks.some((b: { text?: string }) => b.text === CONTINUATION_PROMPT),
  )
  expect(prompts.length).toBe(2)

  // Bounded cap: 4 consecutive max_tokens stops after 3 auto-continuations with model-incomplete.
  await fixture.prompt(bridge, manualId, 'max-tokens 4')
  const capped = await settled(bridge, manualId)
  expect(capped.summary).toMatchObject({ status: 'failed', runOutcome: 'failed' })
  expect(capped.messages.at(-1)).toMatchObject({
    role: 'system',
    state: 'failed',
    errorCode: 'model-incomplete',
  })
  expect(systemText(capped)).toContain('正在自动续写（3/3）')
  expect(systemText(capped)).not.toContain('4/3')

  // Persists across restart and can be toggled off.
  await bridge.close()
  const reopened = await fixture.open()
  expect((await reopened.detail(manualId)).autoContinue).toBe(true)
  await reopened.setConfig!(manualId, AUTO_CONTINUE_CONFIG_ID, 'false')
  expect((await reopened.detail(manualId)).autoContinue).toBeUndefined()
  await reopened.close()
})

it('supports universal in-place text recovery (~reseed) on non-accountSwitch ACP Harnesses without a model selector', async () => {
  const fixture = await fakeAgent({
    FAKE_ACP_CAPS: 'resume',
    FAKE_ACP_MODES: 'build',
    FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'review', description: 'Review changes' }]),
    FAKE_ACP_SETUP_COMMANDS: '1',
  })
  const bridge = await fixture.open()
  expect(fixture.driver.capabilities?.models?.textRecovery).toBe(true)
  expect(fixture.driver.capabilities?.models?.accountSwitch).toBeUndefined()

  const sessionId = await fixture.start(bridge, 'echo first turn')
  const first = await settled(bridge, sessionId)
  expect(first.config?.some(option => option.category === 'model') ?? false).toBe(false)

  // Native history rejection tags errorCode: 'native-session-rejected' even on non-accountSwitch Harnesses.
  await fixture.prompt(bridge, sessionId, 'reject-history')
  const rejected = await settled(bridge, sessionId)
  expect(rejected.messages.at(-1)).toMatchObject({
    role: 'system',
    state: 'failed',
    errorCode: 'native-session-rejected',
  })

  // Reseed in-place via RESEED_CONFIG_ID carries the text seed into a fresh native session on the next prompt.
  await bridge.setConfig!(sessionId, RESEED_CONFIG_ID, 'reseed', {
    account: {
      id: 'fake',
      sameStore: false,
      reseed: true,
      seed: '以下是这个会话到第 1 轮为止的记录：\n用户：echo first turn\n回复：first turn',
    },
  })
  const reseeded = await bridge.detail(sessionId)
  expect(systemText(reseeded)).toContain('账号改为 Fake · 带文字记录')

  // A command goes alone, so the record waits for the next ordinary message.
  await fixture.prompt(bridge, sessionId, '/review')
  const command = (await settled(bridge, sessionId)).messages.findLast(message => message.role === 'user')
  expect(command).toMatchObject({ text: '/review' })
  expect(command?.accountSeed).toBeUndefined()

  await fixture.prompt(bridge, sessionId, 'echo after reseed')
  const continued = await settled(bridge, sessionId)
  expect(continued.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
  expect(assistantText(continued)).toContain('after reseed')
  const seededUser = continued.messages.findLast(message => message.role === 'user')
  expect(seededUser?.accountSeed?.from).toBe('Fake')
  await bridge.close()
})
