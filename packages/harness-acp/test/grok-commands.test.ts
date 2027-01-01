import { describe, expect, it } from 'vitest'
import { grokCommand, grokSessionNotification, grokUpdate } from '../src/profiles/grok.ts'
import { GOAL_UPDATE } from '../src/protocol.ts'
import { assistantText, fakeAgent, settled, systemText } from './helpers/fake-bridge.ts'

const LISTED = [
  { name: 'compact' },
  { name: 'always-approve' },
  { name: 'context' },
  { name: 'hooks-trust' },
  { name: 'hooks-list' },
  { name: 'plugins' },
  { name: 'session-info' },
  { name: 'feedback' },
  { name: 'goal' },
  { name: 'ship', _meta: { scope: 'repo', path: '/private/skills/ship/SKILL.md' } },
  { name: 'export', _meta: { scope: 'user', path: '/private/skills/export/SKILL.md' } },
  { name: 'deep-research', _meta: { workflowSource: 'builtin', workflowPath: '/private/deep.rhai' } },
]
const grok = (env: Record<string, string> = {}) =>
  fakeAgent(
    { FAKE_ACP_CONFIG: 'options', FAKE_ACP_COMMANDS: JSON.stringify(LISTED), FAKE_ACP_SETUP_COMMANDS: '1', ...env },
    {},
    { presetId: 'grok' },
  )
const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
let requests = 0
const rid = () => `grok-command-${++requests}`

describe('Grok’s own commands', () => {
  it('lists what works here, whose it is and nothing of where it lies', async () => {
    const fixture = await grok()
    const bridge = await fixture.open()
    const detail = await settled(bridge, await fixture.start(bridge, 'echo one'))
    expect(detail.commands?.map(({ name, scope, aliases }) => [name, scope, aliases])).toEqual([
      ['compact', undefined, undefined],
      ['hooks-list', undefined, undefined],
      ['plugins', undefined, undefined],
      ['session-info', undefined, ['status', 'info']],
      ['goal', undefined, undefined],
      ['deep-research', undefined, undefined],
      ['ship', 'project', undefined],
      ['export', 'user', undefined],
    ])
    expect(JSON.stringify(detail)).not.toContain('/private/')
  })

  it('refuses what trusts, installs or publishes, and what would reach its model as words', async () => {
    const fixture = await grok()
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'echo one')
    await settled(bridge, id)
    for (const [prompt, why, instead] of [
      ['/hooks-trust', 'extensions'],
      ['/hooks-add ./x.json', 'extensions'],
      ['/plugins install x', 'extensions'],
      ['/Plugin trust x', 'extensions'],
      ['/plugins', 'extensions'],
      ['/feedback it broke', 'publish'],
      ['/share', 'publish'],
      ['/privacy', 'settings'],
      ['/login', 'login', 'account'],
      ['/plan', 'terminal'],
      ['/rename parser', 'terminal', 'rename'],
      ['/model grok-4', 'terminal', 'model'],
      ['/clear', 'terminal', 'new-session'],
      ['/rewind', 'terminal'],
    ])
      await expect(bridge.prompt(id, prompt!, rid()), prompt).rejects.toMatchObject({
        code: 'command-refused',
        details: { why, ...(instead ? { instead } : {}) },
      })
    // The person's own skill of a name only the terminal has, and what it does run, are sent.
    for (const prompt of ['/export notes', '/plugins list', '/plugins reload', '/hooks-list', '/context']) {
      await fixture.prompt(bridge, id, prompt)
      expect((await settled(bridge, id)).summary.status, prompt).toBe('idle')
    }
  })

  it('reads whose a command is only from what it knows', () => {
    const scope = (_meta: unknown) => grokCommand({ name: 'x', _meta }).scope
    expect(scope({ scope: 'local' })).toBe('project')
    expect(scope({ scope: 'server' })).toBe('user')
    expect(scope({ scope: 'plugin' })).toBe('plugin')
    expect(scope({ workflowSource: 'project' })).toBe('project')
    for (const meta of [undefined, {}, { scope: 'bundled' }, { scope: 'constructor' }, { scope: 7 }]) expect(scope(meta)).toBeUndefined()
  })
})

describe('what Grok says of a session', () => {
  it('goes on after its model turned planning on, and after the next prompt turned it off', async () => {
    const fixture = await grok({ FAKE_ACP_CONFIG: 'none' })
    const bridge = await fixture.open()
    const mode = (currentModeId: string) => ({ update: { sessionUpdate: 'current_mode_update', currentModeId } })
    const id = await fixture.start(bridge, steps(mode('plan'), { say: 'planned' }))
    const planned = await settled(bridge, id)
    expect(planned.summary.status).toBe('idle')
    expect(assistantText(planned)).toBe('planned')
    await fixture.prompt(bridge, id, steps(mode('default'), { say: 'built' }))
    expect(assistantText(await settled(bridge, id))).toContain('built')
    // Any other mode is one Latch does not know, and ends the session's input.
    await fixture.prompt(bridge, id, steps(mode('always-approve'), { wait: 200 }))
    await settled(bridge, id)
    await expect(bridge.prompt(id, 'again', rid())).rejects.toMatchObject({ code: 'permission-drift' })
  })

  it('leaves every other update as it is', () => {
    const update = { sessionUpdate: 'agent_message_chunk', currentModeId: 'plan' }
    expect(grokUpdate(update)).toBe(update)
  })

  const told = (update: Record<string, unknown>, sessionId = '$SESSION') => ({
    notify: { method: '_x.ai/session_notification', params: { sessionId, update } },
  })

  it('shows a compaction as one line, whether or not it said that it began', async () => {
    const fixture = await grok()
    const bridge = await fixture.open()
    const id = await fixture.start(
      bridge,
      steps(
        told({ sessionUpdate: 'auto_compact_started', tokens_used: 9, context_window: 10, percentage: 90 }),
        told({ sessionUpdate: 'auto_compact_failed', error: 'no room' }),
        // A subagent's own is not the session's.
        told({ sessionUpdate: 'auto_compact_completed' }, 'a-subagent'),
        { say: 'on' },
      ),
    )
    expect(systemText(await settled(bridge, id))).toBe('Fake 压缩上下文失败：no room')
    await fixture.prompt(
      bridge,
      id,
      steps(told({ sessionUpdate: 'auto_compact_completed', tokens_before: 9, tokens_after: 2 }), { say: 'ok' }),
    )
    const detail = await settled(bridge, id)
    expect(systemText(detail).split('\n').at(-1)).toBe('Fake 已压缩上下文')
    expect(detail.contextEvents?.map(event => event.status)).toEqual(['failed', 'completed'])
  })

  it('shows the goal it keeps until it clears it', async () => {
    const fixture = await grok()
    const bridge = await fixture.open()
    const goal = (fields: Record<string, unknown>) => told({ sessionUpdate: 'goal_updated', goal_id: 'g', objective: 'ship it', ...fields })
    const id = await fixture.start(bridge, steps(goal({ status: 'active', phase: 'executing' }), { say: 'on it' }))
    expect((await settled(bridge, id)).goal).toEqual({
      objective: 'ship it',
      status: 'active',
      commands: { pause: '/goal pause', clear: '/goal clear' },
    })
    await fixture.prompt(bridge, id, steps(goal({ status: 'infra_paused', pause_message: 'No plan was produced.' }), { say: 'stuck' }))
    expect((await settled(bridge, id)).goal).toEqual({
      objective: 'ship it',
      status: 'paused',
      reason: 'No plan was produced.',
      commands: { resume: '/goal resume', clear: '/goal clear' },
    })
    await fixture.prompt(bridge, id, steps(goal({ objective: '', status: 'cleared' }), { say: 'gone' }))
    expect((await settled(bridge, id)).goal).toBeUndefined()
  })

  it('takes a goal’s state only as one it knows', () => {
    const read = (update: unknown) => grokSessionNotification({ sessionId: 's', update }, JSON.stringify(['live', 's']))
    expect(read({ sessionUpdate: 'goal_updated', objective: 'x', status: 'budget_limited' })).toMatchObject({
      sessionUpdate: GOAL_UPDATE,
      goal: { status: 'limited', commands: { clear: '/goal clear' } },
    })
    for (const update of [
      { sessionUpdate: 'goal_updated', objective: 'x', status: 'toString' },
      { sessionUpdate: 'goal_updated', status: 'active' },
      { sessionUpdate: 'turn_completed' },
      'x',
    ])
      expect(read(update)).toBeUndefined()
  })
})
