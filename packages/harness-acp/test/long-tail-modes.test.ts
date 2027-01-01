import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { Bridge, HarnessHostOptions } from '@latch-code/sdk'
import { forgetCommandLookups, resolveCommand, setCommandSearch, setLoginPrograms } from '../src/index.ts'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'
import { storedState } from './helpers/stored.ts'

type Fixture = Awaited<ReturnType<typeof fakeAgent>>
type Options = { optionId: string; name: string; kind: string }

const MODES: Record<string, { modes: string; initial: string }> = {
  kimi: { modes: 'default,plan,yolo,auto', initial: 'default' },
  omp: { modes: 'default,plan', initial: 'default' },
  'mistral-vibe': { modes: 'ask,accept-edits,smart-approve,auto-approve,mine', initial: 'accept-edits' },
  hermes: { modes: 'ask,workspace_session,session', initial: 'workspace_session' },
  codebuddy: { modes: 'default,acceptEdits,plan,bypassPermissions', initial: 'default' },
  qoder: { modes: 'default,accept_edits,plan,bypass_permissions', initial: 'default' },
  droid: { modes: 'spec,normal,auto-low,auto-medium,auto-high', initial: 'normal' },
  devin: { modes: 'code,ask,plan,accept-edits,bypass', initial: 'code' },
}
const fake = (presetId: string, env: Record<string, string> = {}) =>
  fakeAgent(
    {
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_CAPS: 'resume',
      FAKE_ACP_MODES: MODES[presetId]!.modes,
      FAKE_ACP_INITIAL_MODE: MODES[presetId]!.initial,
      FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'plan' }, { name: 'undo' }]),
      FAKE_ACP_SETUP_COMMANDS: '1',
      ...env,
    },
    {},
    { presetId },
  )
const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
const mode = (currentModeId: string) => ({ update: { sessionUpdate: 'current_mode_update', currentModeId } })
const current = async (bridge: Bridge, id: string) =>
  (await bridge.detail(id)).config?.find(option => option.category === 'mode')?.currentValue
/** The modes Latch set, in order. */
const set = async (fixture: Fixture) =>
  (await fixture.log())
    .filter(entry => entry.event === 'recv' && entry.method === 'session/set_config_option')
    .map(entry => (entry.params as { value: string }).value)

let requests = 0
const locked = (bridge: Bridge, id: string) =>
  expect(bridge.prompt(id, 'again', `modes-${++requests}`)).rejects.toMatchObject({ code: 'permission-drift' })
/** A turn that sends these steps, and the session after it. */
async function turn(fixture: Fixture, bridge: Bridge, id: string, ...list: unknown[]) {
  await fixture.prompt(bridge, id, steps(...list))
  return settled(bridge, id)
}
async function session(fixture: Fixture, host: Partial<HarnessHostOptions> = {}, picked?: string) {
  const bridge = await fixture.open(host)
  const id = await fixture.start(bridge, 'echo one')
  await settled(bridge, id)
  if (picked !== undefined) await bridge.setConfig!(id, 'mode', picked)
  return { bridge, id }
}

describe('Kimi’s plans', () => {
  const plan = (...options: Options[]) => ({
    request: {
      method: 'session/request_permission',
      params: {
        sessionId: '$SESSION',
        toolCall: { toolCallId: 'plan', title: 'ExitPlanMode', kind: 'other' },
        options: [
          ...options,
          { optionId: 'plan_revise', name: 'Revise', kind: 'reject_once' },
          { optionId: 'plan_reject_and_exit', name: 'Reject and Exit', kind: 'reject_once' },
        ],
      },
    },
  })
  const one = plan({ optionId: 'plan_approve', name: 'Approve', kind: 'allow_once' })
  const several = plan(
    { optionId: 'plan_opt_0', name: 'Small steps', kind: 'allow_once' },
    { optionId: 'plan_opt_1', name: 'All at once', kind: 'allow_once' },
  )
  const asked = async (bridge: Bridge, id: string) => (await until(bridge, id, detail => detail.approvals.length === 1)).approvals[0]!

  it.each([
    ['plan_approve', one],
    ['plan_opt_1', several],
  ])('goes on in the mode it returns to once a plan set in Latch is approved by %s', async (optionId, ask) => {
    const fixture = await fake('kimi')
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(ask, mode('default'), { say: 'working' }))
    const approval = await asked(bridge, id)
    // Leaving the plan by a rejection would widen the mode without the right to.
    expect(approval.options?.map(option => option.id)).not.toContain('plan_reject_and_exit')
    await expect(bridge.decide(approval.id, 'reject', { optionId: 'plan_reject_and_exit' })).rejects.toMatchObject({
      code: 'approval-option-hidden',
    })
    await bridge.decide(approval.id, 'allow', { optionId })
    expect((await settled(bridge, id)).permission).toMatchObject({ expectedMode: 'default' })
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual(['plan'])
  })

  it('takes a plan sent back for another look as a plan still on', async () => {
    const fixture = await fake('kimi')
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(one, mode('default'), { wait: 100 }))
    await bridge.decide((await asked(bridge, id)).id, 'reject')
    expect(systemText(await settled(bridge, id))).toContain('plan → default')
    await locked(bridge, id)
  })

  it('ends only the turn when an approved plan goes on in more than was chosen', async () => {
    const fixture = await fake('kimi')
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(one, mode('yolo'), { wait: 200 }))
    await bridge.decide((await asked(bridge, id)).id, 'allow')
    const done = await settled(bridge, id)
    expect(done.summary.runOutcome).toBe('cancelled')
    expect(systemText(done)).toContain('把权限换到了比 default 更宽的 yolo')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual(['plan', 'default'])
  })

  it('never narrows a session that chose more before the plan', async () => {
    const fixture = await fake('kimi')
    const { bridge, id } = await session(fixture, {}, 'yolo')
    await fixture.prompt(bridge, id, steps(mode('plan'), one, mode('yolo'), { say: 'working' }))
    await bridge.decide((await asked(bridge, id)).id, 'allow')
    expect((await settled(bridge, id)).permission).toMatchObject({ expectedMode: 'yolo' })
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
  })
})

describe('a plan approved by an answer that does not say which mode comes next', () => {
  type Call = { title: string; kind: string; _meta?: Record<string, unknown> }
  const ask = (call: Call, more: Options[] = []) => ({
    request: {
      method: 'session/request_permission',
      params: {
        sessionId: '$SESSION',
        toolCall: { toolCallId: 'plan', status: 'pending', rawInput: {}, ...call },
        options: [
          { optionId: 'go', name: 'Go ahead', kind: 'allow_once' },
          ...more,
          { optionId: 'stay', name: 'Keep planning', kind: 'reject_once' },
        ],
      },
    },
  })
  /** By preset: its plan, how it asks to leave it, the mode it asks in, a wider one and the widest. */
  const PLANS = {
    codebuddy: {
      plan: 'plan',
      leave: ask({ title: 'Plan', kind: 'other', _meta: { 'codebuddy.ai/plan': '# Plan' } }),
      modes: ['default', 'acceptEdits', 'bypassPermissions'],
    },
    qoder: { plan: 'plan', leave: ask({ title: 'ExitPlanMode', kind: 'other' }), modes: ['default', 'accept_edits', 'bypass_permissions'] },
    droid: { plan: 'spec', leave: ask({ title: 'ExitSpecMode', kind: 'other' }), modes: ['normal', 'auto-low', 'auto-high'] },
    devin: {
      plan: 'plan',
      leave: ask({ title: 'Plan', kind: 'other' }, [{ optionId: 'plan_bypass', name: 'Go ahead and bypass', kind: 'allow_once' }]),
      modes: ['code', 'accept-edits', 'bypass'],
    },
  } as const
  type Preset = keyof typeof PLANS
  const presets = Object.keys(PLANS) as Preset[]
  const answer = async (bridge: Bridge, id: string, decision: 'allow' | 'reject' = 'allow') => {
    const [approval] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
    await bridge.decide(approval!.id, decision)
    return approval!
  }

  it.each(presets)('%s goes on in the mode before the plan', async presetId => {
    const { plan, leave, modes } = PLANS[presetId]
    const fixture = await fake(presetId)
    const { bridge, id } = await session(fixture, {}, plan)
    await fixture.prompt(bridge, id, steps(leave, mode(modes[0]), { say: 'working' }))
    expect((await answer(bridge, id)).options?.map(option => option.id)).toEqual(['go', 'stay'])
    const done = await settled(bridge, id)
    expect(done.summary).toMatchObject({ status: 'idle', runOutcome: 'completed' })
    expect(done.permission?.expectedMode).toBe(modes[0])
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual([plan])
    // The answer was for that plan: later the harness widens its mode by itself.
    await turn(fixture, bridge, id, mode(modes[1]), { wait: 100 })
    await locked(bridge, id)
  })

  it.each(presets)('%s goes on in the wider mode chosen before the plan', async presetId => {
    const { plan, leave, modes } = PLANS[presetId]
    const fixture = await fake(presetId)
    const { bridge, id } = await session(fixture, {}, modes[1])
    await bridge.setConfig!(id, 'mode', plan)
    await fixture.prompt(bridge, id, steps(leave, mode(modes[1]), { say: 'working' }))
    await answer(bridge, id)
    expect((await settled(bridge, id)).permission?.expectedMode).toBe(modes[1])
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual([modes[1], plan])
  })

  it.each(presets)('%s in a mode wider than before the plan ends that turn alone', async presetId => {
    const { plan, leave, modes } = PLANS[presetId]
    const fixture = await fake(presetId)
    const events: string[] = []
    const { bridge, id } = await session(fixture, { securityEvent: event => void events.push(event.type) }, plan)
    await fixture.prompt(bridge, id, steps(leave, mode(modes[2]), { wait: 200 }))
    await answer(bridge, id)
    const done = await settled(bridge, id)
    expect(done.summary).toMatchObject({ runOutcome: 'cancelled' })
    expect(done.summary.permissionDrift).toBeUndefined()
    expect(systemText(done)).toContain(`把权限换到了比 ${modes[0]} 更宽的 ${modes[2]}，已取消本轮`)
    expect(events).toEqual(['permission-drift'])
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual([plan, modes[0]])
    expect(await current(bridge, id)).toBe(modes[0])
  })

  it('goes no further than the answer says from a plan it started in', async () => {
    const inPlan = { FAKE_ACP_INITIAL_MODE: 'plan' }
    const { leave } = PLANS.codebuddy
    const kept = await fake('codebuddy', inPlan)
    const one = await session(kept)
    await kept.prompt(one.bridge, one.id, steps(leave, mode('default'), { say: 'working' }))
    await answer(one.bridge, one.id)
    expect((await settled(one.bridge, one.id)).permission?.expectedMode).toBeUndefined()
    expect((await turn(kept, one.bridge, one.id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(kept)).toEqual([])

    const wider = await fake('codebuddy', inPlan)
    const two = await session(wider)
    await wider.prompt(two.bridge, two.id, steps(leave, mode('acceptEdits'), { wait: 200 }))
    await answer(two.bridge, two.id)
    expect((await settled(two.bridge, two.id)).summary.runOutcome).toBe('cancelled')
    expect((await turn(wider, two.bridge, two.id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(wider)).toEqual(['plan'])
  })

  it('follows Devin to accepting edits, which its answers name', async () => {
    const fixture = await fake('devin')
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(PLANS.devin.leave, mode('accept-edits'), { say: 'working' }))
    await answer(bridge, id)
    expect((await settled(bridge, id)).permission?.expectedMode).toBe('accept-edits')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
  })

  it.each([
    ['was sent back', 'reject'],
    ['was never asked about', undefined],
  ] as const)('takes a plan that %s as a plan still on', async (_what, decision) => {
    const fixture = await fake('codebuddy')
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(...(decision ? [PLANS.codebuddy.leave] : []), mode('default'), { wait: 100 }))
    if (decision) await answer(bridge, id, decision)
    await settled(bridge, id)
    await locked(bridge, id)
  })

  it('takes no other approval for one of the plan', async () => {
    const fixture = await fake('codebuddy')
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(ask({ title: 'ls', kind: 'execute' }), mode('default'), { wait: 100 }))
    await answer(bridge, id)
    await settled(bridge, id)
    await locked(bridge, id)
  })

  it('sets the chosen mode again where the harness did not say in which it went on', async () => {
    const fixture = await fake('qoder')
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(PLANS.qoder.leave, { say: 'working' }))
    await answer(bridge, id)
    await settled(bridge, id)
    expect(await set(fixture)).toEqual(['plan'])
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual(['plan', 'plan'])
    await turn(fixture, bridge, id, { say: 'and more' })
    expect(await set(fixture)).toEqual(['plan', 'plan'])
  })

  it('stays in a plan the person let it enter, and comes back from it to the chosen mode at most', async () => {
    const fixture = await fake('codebuddy')
    const enter = ask({ title: 'EnterPlanMode', kind: 'switch_mode' })
    const { bridge, id } = await session(fixture, {}, 'acceptEdits')
    // The one before that is not where a switch into another mode than its plan may take it.
    await bridge.setConfig!(id, 'mode', 'default')
    await fixture.prompt(bridge, id, steps(enter, mode('plan'), { say: 'planning' }))
    await answer(bridge, id)
    expect((await settled(bridge, id)).permission?.expectedMode).toBe('plan')
    expect((await turn(fixture, bridge, id, mode('default'), { say: 'working' })).permission?.expectedMode).toBe('default')
    expect(await set(fixture)).toEqual(['acceptEdits', 'default'])

    await fixture.prompt(bridge, id, steps(enter, mode('acceptEdits'), { wait: 200 }))
    await answer(bridge, id)
    expect((await settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await current(bridge, id)).toBe('default')
  })

  it('takes an Agent Latch has no profile for back to the very mode before', async () => {
    const env = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume', FAKE_ACP_MODES: 'build,plan,free', FAKE_ACP_INITIAL_MODE: 'build' }
    const leave = ask({ title: 'Ready to code?', kind: 'switch_mode' })
    const fixture = await fakeAgent(env)
    const { bridge, id } = await session(fixture, {}, 'plan')
    await fixture.prompt(bridge, id, steps(leave, mode('build'), { say: 'working' }))
    await answer(bridge, id)
    expect((await settled(bridge, id)).permission?.expectedMode).toBe('build')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')

    // Which of its modes is wider is not known, so the next message goes out in the one chosen last.
    await bridge.setConfig!(id, 'mode', 'plan')
    await fixture.prompt(bridge, id, steps(leave, mode('free'), { wait: 200 }))
    await answer(bridge, id)
    expect((await settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await current(bridge, id)).toBe('plan')
  })
})

describe('a session whose mode nobody chose', () => {
  it('may go back to the mode it left for a stricter one, and no further', async () => {
    const fixture = await fake('kimi')
    const { bridge, id } = await session(fixture)
    await turn(fixture, bridge, id, mode('plan'))
    const back = await turn(fixture, bridge, id, mode('default'))
    expect(back.summary.status).toBe('idle')
    expect(back.permission?.expectedMode).toBeUndefined()
    await turn(fixture, bridge, id, mode('plan'))
    await turn(fixture, bridge, id, mode('yolo'), { wait: 100 })
    await locked(bridge, id)
    expect(await set(fixture)).toEqual([])
  })

  it.each([
    ['plan', ['default'], 'goes on'],
    ['plan', ['yolo'], 'takes no more input'],
    ['default', ['plan', 'default'], 'goes on'],
    ['default', ['plan', 'yolo'], 'takes no more input'],
    ['yolo', ['plan', 'yolo'], 'goes on'],
    ['yolo', ['plan', 'auto'], 'takes no more input'],
  ])('left in a plan and opened again in %s, then moved to %j, it %s', async (resumed, reported, outcome) => {
    const fixture = await fake('kimi', { FAKE_ACP_RESUME_MODE: resumed })
    const { bridge: before, id } = await session(fixture)
    await turn(fixture, before, id, mode('plan'))
    await before.close()
    expect((await storedState(fixture.dataDir)).tasks[id].acp.modeLimit).toBe('default')
    const bridge = await fixture.open()
    await turn(fixture, bridge, id, { say: 'more' })
    expect(await current(bridge, id)).toBe(resumed)
    for (const value of reported) await turn(fixture, bridge, id, mode(value), { wait: 50 })
    if (outcome === 'goes on') expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    else await locked(bridge, id)
  })
})

describe('a command of the harness’s own that goes wider than the mode chosen in Latch', () => {
  const undo = { FAKE_ACP_COMMAND_STEPS: JSON.stringify({ undo: [mode('default'), { wait: 200 }] }) }

  it('ends its turn, and the next message goes out in the chosen mode', async () => {
    const fixture = await fake('kimi', undo)
    const events: string[] = []
    const { bridge, id } = await session(fixture, { securityEvent: event => void events.push(event.type) }, 'plan')
    await fixture.prompt(bridge, id, '/undo 2')
    const undone = await settled(bridge, id)
    expect(undone.summary.runOutcome).toBe('cancelled')
    expect(systemText(undone)).toContain('这条命令把权限从 plan 换到了更宽的 default，已取消本轮')
    expect(undone.summary.permissionDrift).toBeUndefined()
    expect(events).toEqual(['permission-drift'])
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual(['plan', 'plan'])
    expect(await current(bridge, id)).toBe('plan')
    // What the harness does by itself in an ordinary turn still ends the session's input.
    await turn(fixture, bridge, id, mode('default'), { wait: 100 })
    await locked(bridge, id)
  })

  it('goes back to the mode the session had when none was chosen', async () => {
    const fixture = await fake('kimi', { FAKE_ACP_COMMAND_STEPS: JSON.stringify({ undo: [mode('yolo'), { wait: 200 }] }) })
    const { bridge, id } = await session(fixture)
    await fixture.prompt(bridge, id, '/undo')
    await settled(bridge, id)
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual(['default'])
  })
})

describe('OMP’s plans', () => {
  const form = (message: string, choices: string[], more: Record<string, unknown> = {}) => ({
    request: {
      method: 'elicitation/create',
      params: {
        mode: 'form',
        sessionId: '$SESSION',
        message,
        requestedSchema: { type: 'object', properties: { value: { type: 'string', enum: choices }, ...more }, required: ['value'] },
      },
    },
  })
  const CHOICES = ['Approve and execute', 'Refine plan']
  const approval = form('Approve plan "parser" and start implementation?\n\n1. read', CHOICES)
  const answers = (option: number): Partial<HarnessHostOptions> => ({
    askUser: async () => ({
      text: JSON.stringify({
        kind: 'latch.question-result',
        requestId: 'r',
        answers: [{ questionId: 'q0', label: '', optionIds: [`o${option}`], choices: [] }],
      }),
    }),
  })

  it('stays in the plan its own /plan began, and leaves it once the form is approved', async () => {
    const fixture = await fake('omp', { FAKE_ACP_COMMAND_STEPS: JSON.stringify({ plan: [mode('plan'), { say: 'planned' }] }) })
    const { bridge, id } = await session(fixture, answers(0))
    await fixture.prompt(bridge, id, '/plan the parser')
    expect((await settled(bridge, id)).permission?.expectedMode).toBe('plan')
    expect(await current(bridge, id)).toBe('plan')
    expect((await turn(fixture, bridge, id, approval, mode('default'), { say: 'working' })).permission?.expectedMode).toBe('default')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    expect(await set(fixture)).toEqual([])
  })

  it('leaves a plan set in Latch by the same answer', async () => {
    const fixture = await fake('omp')
    const { bridge, id } = await session(fixture, answers(0), 'plan')
    expect((await turn(fixture, bridge, id, approval, mode('default'), { say: 'working' })).permission?.expectedMode).toBe('default')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
  })

  it.each([
    ['refined', approval, 1],
    ['asked by another message', form('Deploy now?', CHOICES), 0],
    ['with other choices', form('Approve plan "x" and start implementation?', ['Approve and execute', 'Refine plan', 'Stop']), 0],
    ['with another field', form('Approve plan "x" and start implementation?', CHOICES, { note: { type: 'string' } }), 0],
  ])('a form %s approves no plan', async (_what, ask, option) => {
    const fixture = await fake('omp')
    const { bridge, id } = await session(fixture, answers(option), 'plan')
    await turn(fixture, bridge, id, ask, mode('default'), { wait: 100 })
    await locked(bridge, id)
  })
})

describe('modes changed outside Latch', () => {
  it.each([
    ['mistral-vibe', 'ask', 'mine'],
    ['hermes', 'default', 'dont_ask'],
  ])('%s: a stricter one is kept, a wider one ends the session’s input', async (presetId, stricter, wider) => {
    const fixture = await fake(presetId)
    const { bridge, id } = await session(fixture)
    expect((await turn(fixture, bridge, id, mode(stricter))).summary.status).toBe('idle')
    expect(await current(bridge, id)).toBe('ask')
    expect((await turn(fixture, bridge, id, { say: 'more' })).summary.status).toBe('idle')
    await turn(fixture, bridge, id, mode(wider), { wait: 100 })
    await locked(bridge, id)
  })

  it('a session may start in a mode the ladder does not name', async () => {
    const fixture = await fake('mistral-vibe')
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'echo one', { config: [{ configId: 'mode', value: 'mine' }] })
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    expect(await current(bridge, id)).toBe('mine')
  })
})

it.each(['kilo', 'mimo'])('%s deletes one session by its own command, named in full', presetId => {
  const { args } = HARNESS_PROFILES.get(presetId)!.deleteCommand!
  expect(args('ses_3f1a5b7c9d0effabQwertyuiop')).toEqual(['session', 'delete', 'ses_3f1a5b7c9d0effabQwertyuiop'])
  for (const id of ['', 'ses_', '--all', 'ses_a b', 'ses_a\nb', 'msg_3f1a']) expect(args(id)).toBeUndefined()
})

it.each(['kilo', 'mimo'])('%s is asked to delete its record of a session removed in Latch', async presetId => {
  const fixture = await fakeAgent({ FAKE_ACP_CAPS: 'resume', FAKE_ACP_ID_PREFIX: 'ses_' }, {}, { presetId })
  const bin = join(fixture.root, 'bin')
  const calls = join(fixture.root, 'calls')
  await mkdir(bin)
  await writeFile(join(bin, presetId), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n`, { mode: 0o755 })
  onTestFinished(() => {
    setCommandSearch(undefined)
    setLoginPrograms(undefined)
    forgetCommandLookups()
  })
  setCommandSearch(() => [bin])
  setLoginPrograms(resolveCommand)
  const bridge = await fixture.open()
  const id = await fixture.start(bridge, 'echo one')
  await settled(bridge, id)
  const { acpSessionId } = (await storedState(fixture.dataDir)).tasks[id].acp
  await bridge.remove!(id)
  // Its own copy goes after Latch's, which answers first.
  await vi.waitFor(async () => expect(await readFile(calls, 'utf8')).toBe(`session delete ${acpSessionId}\n`), { timeout: 5_000 })
})
