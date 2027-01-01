import { expect, it } from 'vitest'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { commandCall, refusedCommand, type ListedCommand } from '../src/runtime/command-policy.ts'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

const { commands: policy, readCommand } = HARNESS_PROFILES.get('goose')!
const listed = (name: string, commandType: string) => ({ name, description: name, _meta: { commandType } })

it('shows goose’s commands and skills, and begins a session of its own after /clear', async () => {
  const LIST = [listed('compact', 'Builtin'), listed('clear', 'Builtin'), listed('doctor', 'Builtin'), listed('ship', 'Skill')]
  const fixture = await fakeAgent(
    {
      FAKE_ACP_COMMANDS: JSON.stringify(LIST),
      FAKE_ACP_SETUP_COMMANDS: '1',
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_MODES: 'approve,chat',
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ clear: [{ say: 'Cleared' }] }),
    },
    {},
    { presetId: 'goose' },
  )
  const bridge = await fixture.open()
  const id = await fixture.start(bridge, 'hello')
  await settled(bridge, id)
  const { commands } = await until(bridge, id, detail => (detail.commands?.length ?? 0) > 0)
  expect(commands!.map(({ name, aliases, scope }) => [name, aliases, scope])).toEqual([
    ['compact', ['summarize'], undefined],
    ['clear', undefined, undefined],
    ['ship', undefined, 'user'],
  ])
  await fixture.prompt(bridge, id, '/clear')
  await settled(bridge, id)
  await fixture.prompt(bridge, id, 'after')
  await settled(bridge, id)
  expect((await fixture.log()).filter(entry => entry.event === 'recv' && entry.method === 'session/new')).toHaveLength(2)
})

it('refuses /doctor, which can change the default model of every session, and names the control for the terminal’s own', () => {
  const why = (prompt: string, list: ListedCommand = {}) => {
    const { name, args } = commandCall(policy, prompt)!
    const rule = refusedCommand(policy, name, args, list)
    return rule && [rule.why, rule.instead]
  }
  expect(why('/doctor')).toEqual(['settings', 'model'])
  expect(why('/doctor', { scope: 'user' })).toBeUndefined()
  const controls = { mode: 'permission', model: 'model', new: 'new-session', extension: 'mcp', builtin: 'mcp', help: undefined }
  for (const [name, instead] of Object.entries(controls)) {
    expect(why(`/${name} x`, 'absent'), name).toEqual(['terminal', instead])
    expect(why(`/${name} x`, { scope: 'user' }), name).toBeUndefined()
  }
  for (const sent of ['/goal ship it', '/grind off', '/compact', '/status', '/prompts']) expect(why(sent), sent).toBeUndefined()
})

it('reads a recipe as the person’s own, and nothing from an entry it does not know', () => {
  expect(readCommand!(listed('release', 'Recipe'))).toEqual({ scope: 'user' })
  for (const entry of [{ name: 'compact' }, { name: 'compact', _meta: null }, listed('compact', 'Other'), listed('clear', 'Builtin')])
    expect(readCommand!(entry)).toBeUndefined()
})
