import { expect, it } from 'vitest'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { commandCall, refusedCommand, type ListedCommand } from '../src/runtime/command-policy.ts'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

const profile = HARNESS_PROFILES.get('qwen')!
const listed = (name: string, source: string, more: Record<string, unknown> = {}) => ({
  name,
  description: name,
  _meta: { source, ...more },
})
const LIST = [
  listed('clear', 'builtin-command', { sourceLabel: 'Built-in', altNames: ['reset', 'new'] }),
  listed('directory', 'builtin-command', { altNames: ['dir'] }),
  listed('model', 'builtin-command'),
  listed('goal', 'builtin-command'),
  listed('config', 'builtin-command'),
  listed('auth', 'builtin-command', { altNames: ['connect', 'login'] }),
  listed('simplify', 'bundled-skill', { sourceLabel: 'Skill' }),
  listed('ship', 'skill-dir-command', { sourceLabel: 'Project' }),
  listed('notes', 'skill-dir-command', { sourceLabel: 'User' }),
  listed('tools:run', 'plugin-command', { sourceLabel: 'Tools' }),
  listed('docs:find', 'mcp-prompt', { sourceLabel: 'MCP: docs' }),
]

async function session() {
  const fixture = await fakeAgent(
    {
      FAKE_ACP_COMMANDS: JSON.stringify(LIST),
      FAKE_ACP_SETUP_COMMANDS: '1',
      FAKE_ACP_CONFIG: 'options',
      FAKE_ACP_MODES: 'default,plan',
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ clear: [{ say: 'Context cleared.' }] }),
    },
    {},
    { presetId: 'qwen' },
  )
  const bridge = await fixture.open()
  const id = await fixture.start(bridge, 'hello')
  await settled(bridge, id)
  return { fixture, bridge, id }
}

it('shows Qwen Code’s commands with their other names and whose they are, without those that do nothing here', async () => {
  const { bridge, id } = await session()
  const { commands } = await until(bridge, id, detail => (detail.commands?.length ?? 0) > 0)
  expect(commands!.map(({ name, aliases, scope }) => [name, aliases, scope])).toEqual([
    ['clear', ['reset', 'new'], undefined],
    ['directory', ['dir'], undefined],
    ['model', undefined, undefined],
    ['goal', undefined, undefined],
    ['simplify', undefined, undefined],
    ['ship', undefined, 'project'],
    ['notes', undefined, 'user'],
    ['tools:run', undefined, 'plugin'],
    ['docs:find', undefined, 'mcp'],
  ])
})

it('begins a session of its own after /clear, which keeps the ID and leaves the model nothing', async () => {
  const { fixture, bridge, id } = await session()
  await fixture.prompt(bridge, id, '/new')
  await settled(bridge, id)
  await fixture.prompt(bridge, id, 'after')
  await settled(bridge, id)
  const opened = (await fixture.log()).filter(entry => entry.event === 'recv' && entry.method === 'session/new')
  expect(opened).toHaveLength(2)
})

const why = (prompt: string, list: ListedCommand = {}) => {
  const { name, args } = commandCall(profile.commands, prompt)!
  const rule = refusedCommand(profile.commands, name, args, list)
  return rule && [rule.why, rule.instead]
}

it('sends what only reads and refuses what writes the person’s settings, adds folders or sends something out', () => {
  for (const sent of [
    '/model',
    '/effort',
    '/advisor',
    '/advisor review the plan',
    '/dir show',
    '/directory',
    '/compress keep the plan',
    '/stats',
    '/goal',
    '/goal ship it',
    '/goal resume',
    '/goal pause',
    '/goal clear',
    '/auth',
    '/extensions list',
  ])
    expect(why(sent), sent).toBeUndefined()
  expect(why('/model other')).toEqual(['settings', 'model'])
  expect(why('/effort high')).toEqual(['settings', 'model'])
  for (const text of ['/config', '/config set a=b', '/import-config claude', '/output-style Concise', '/language ui zh-CN', '/advisor off'])
    expect(why(text), text).toEqual(['settings', undefined])
  for (const text of ['/dir add /tmp', '/directory ADD /tmp']) expect(why(text), text).toEqual(['folders', 'folders'])
  expect(why('/update')).toEqual(['program', undefined])
  expect(why('/bug it broke')).toEqual(['publish', undefined])
})

it('names Latch’s control for what only its terminal has, and leaves a person’s own command of that name alone', () => {
  const controls = { rename: 'rename', plan: 'permission', branch: 'fork', resume: 'history', delete: 'delete', copy: 'copy', mcp: 'mcp' }
  for (const [name, instead] of Object.entries(controls)) {
    expect(why(`/${name} x`, 'absent'), name).toEqual(['terminal', instead])
    expect(why(`/${name} x`, { scope: 'project' }), name).toBeUndefined()
  }
  expect(why('/vim', 'absent')).toEqual(['terminal', undefined])
  expect(why('/config', { scope: 'user' })).toBeUndefined()
})

it('reads a command’s origin only from what it knows', () => {
  const read = (meta: unknown) => profile.readCommand!({ name: 'x', _meta: meta })
  expect(read({ source: 'skill-dir-command', sourceLabel: '项目' })).toEqual({ scope: 'project' })
  expect(read({ source: 'skill-dir-command', sourceLabel: 7, altNames: 'no' })).toEqual({ scope: 'user' })
  expect(read({ source: 'something-else', sourceLabel: 'Project' })).toEqual({})
  for (const meta of [undefined, null, 'x', { source: 1 }]) expect(read(meta)).toBeUndefined()
})
