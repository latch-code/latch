import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { readSessionSkills } from '@latch-code/protocol'
import { prepareDshMode } from '../src/profiles/dsh-mode.ts'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { SESSION_SKILLS_UPDATE } from '../src/protocol.ts'
import { refusedCommand } from '../src/runtime/command-policy.ts'

const { commands: policy, readCommand } = HARNESS_PROFILES.get('dsh')!

interface Skill {
  name: string
  description: string
  source: string
  path?: string
  content?: string
  invocation?: { userInvocable?: boolean }
}
interface Report {
  method: string
  params: { sessionId: string; update: Record<string, unknown> & { sessionUpdate: string } }
}

interface Command {
  name: string
  description: string
  input?: { hint: string; attachments?: boolean }
}

/** Latch's skill plugin in a dsh that has these skills and commands; what it wrote for Latch comes back as `said`. */
async function plugin(list: () => Skill[] | Promise<Skill[]>, commands?: () => Command[]) {
  const root = await mkdtemp(join(tmpdir(), 'latch-dsh-commands-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await prepareDshMode(root, undefined)
  const { apply, inject } = (await import(pathToFileURL(join(root, 'latch-skills.mjs')).href)) as {
    inject: string[]
    apply(context: unknown): void
  }
  const handlers = new Map<string, (event: unknown) => unknown>()
  const asked = vi.fn(async () => list())
  apply({
    skills: { list: asked },
    get: (name: string) => (name === 'commands' && commands ? { list: commands } : undefined),
    on: (name: string, handler: (event: unknown) => unknown) => handlers.set(name, handler),
  })
  const said: Report[] = []
  const write = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    said.push(JSON.parse(String(chunk)) as Report)
    return true
  })
  onTestFinished(() => write.mockRestore())
  const agent = (id: string, more: Record<string, unknown> = {}) => ({
    status: 'idle' as string | undefined,
    session: { header: { id, cwd: '/work', ...more } },
  })
  const emit = async (name: string, event?: unknown) => {
    await handlers.get(name)!(event)
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  const updates = (kind: string) => said.map(({ params }) => params.update).filter(update => update.sessionUpdate === kind)
  return { inject, asked, said, emit, agent, updates }
}

const SKILLS: Skill[] = [
  { name: 'ship', description: 'Ship it', source: 'project-agents', path: '/work/private', content: 'BODY' },
  { name: 'notes', description: 'Take notes', source: 'user-dsh' },
  { name: 'guide', description: 'Read me', source: 'bundled' },
  { name: 'inner', description: 'For the model', source: 'user-dsh', invocation: { userInvocable: false } },
  { name: 'plan', description: 'Our plan', source: 'project-dsh' },
]

it('lists the skills dsh has as Latch reads them, and a skill named like a command as that command', async () => {
  const dsh = await plugin(() => SKILLS)
  expect(dsh.inject).toEqual(['skills'])
  await dsh.emit('agent/created', { agent: dsh.agent('s1') })
  const [report] = dsh.updates(SESSION_SKILLS_UPDATE)
  expect(readSessionSkills(report!.skills)).toEqual([
    { name: 'ship', description: 'Ship it', scope: 'project', invocation: '/ship' },
    { name: 'notes', description: 'Take notes', scope: 'user', invocation: '/notes' },
    { name: 'guide', description: 'Read me', scope: 'system', invocation: '/guide' },
  ])
  const [listed] = dsh.updates('available_commands_update')
  const commands = listed!.availableCommands as Array<Record<string, unknown>>
  expect(commands.map(command => [command.name, readCommand!(command)])).toEqual([['plan', { scope: 'project' }]])
  expect(JSON.stringify(dsh.said)).not.toMatch(/BODY|private/u)
})

it('lists dsh’s own commands before a skill of the name, but not those Latch does not run, and again when they change', async () => {
  const goal = { name: 'goal', description: 'Set a goal', input: { hint: '[<objective>|clear]', attachments: true } }
  let own: Command[] = [{ name: 'compact', description: 'Compact' }, goal, { name: 'plan', description: 'Plan' }]
  const skills = [
    ...SKILLS,
    { name: 'goal', description: 'Our goal', source: 'user-dsh' },
    { name: 'tidy', description: '', source: 'user-dsh' },
  ]
  const dsh = await plugin(
    () => skills,
    () => own,
  )
  const listed = () => dsh.updates('available_commands_update').at(-1)!.availableCommands
  const names = () => (dsh.updates(SESSION_SKILLS_UPDATE).at(-1)!.skills as Skill[]).map(({ name }) => name)
  await dsh.emit('agent/created', { agent: dsh.agent('s1') })
  expect(listed()).toEqual([
    { name: 'compact', description: 'Compact' },
    { name: 'goal', description: 'Set a goal', input: { hint: '[<objective>|clear]' } },
    { name: 'plan', description: 'Our plan', _meta: { scope: 'project' } },
  ])
  expect(names()).toEqual(['ship', 'notes', 'guide', 'tidy'])
  own = [...own, { name: 'tidy', description: 'A person’s own' }]
  await dsh.emit('commands/change')
  expect(listed()).toContainEqual({ name: 'tidy', description: 'A person’s own' })
  expect(names()).toEqual(['ship', 'notes', 'guide'])
  // Where Latch's other plugin cannot run them, a skill keeps the name.
  await dsh.emit('agent/created', { agent: { ...dsh.agent('s2'), status: undefined } })
  expect(listed()).toEqual([
    { name: 'plan', description: 'Our plan', _meta: { scope: 'project' } },
    { name: 'goal', description: 'Our goal', _meta: { scope: 'user' } },
  ])
})

it('keeps every list within what Latch reads', async () => {
  const many = Array.from({ length: 230 }, (_, index) => ({
    name: `s-${index}`,
    description: '🙂'.repeat(900) + '\ud83d',
    source: 'other',
  }))
  const odd = ['n'.repeat(101), 'two words', 'half\ud83d'].map(name => ({ name, description: '', source: 'user-dsh' }))
  const dsh = await plugin(() => [...odd, ...many])
  await dsh.emit('agent/created', { agent: dsh.agent('s1') })
  const [report] = dsh.updates(SESSION_SKILLS_UPDATE)
  const read = readSessionSkills(report!.skills)
  expect(read).toHaveLength(200)
  expect(read![0]).toEqual({ name: 's-0', description: '🙂'.repeat(500), invocation: '/s-0' })
  expect(report!.skillsTruncated).toBe(true)
})

it('reports a change once for each session still open, and none for a subagent', async () => {
  let list = SKILLS.slice(0, 1)
  const dsh = await plugin(() => list)
  await dsh.emit('agent/created', { agent: dsh.agent('child', { origin: 'subagent' }) })
  expect(dsh.asked).not.toHaveBeenCalled()
  const [first, second] = [dsh.agent('s1'), dsh.agent('s2')]
  await dsh.emit('agent/created', { agent: first })
  await dsh.emit('agent/created', { agent: second })
  const before = dsh.said.length
  await dsh.emit('skills/change')
  expect(dsh.said).toHaveLength(before)
  list = SKILLS.slice(0, 2)
  await dsh.emit('agent/disposed', { agent: second })
  await dsh.emit('skills/change')
  expect(dsh.said.slice(before).map(({ params }) => params.sessionId)).toEqual(['s1', 's1'])
})

it('does not keep a session from opening when dsh cannot list them', async () => {
  const failing = await plugin(() => Promise.reject(new Error('no')))
  await failing.emit('agent/created', { agent: failing.agent('s1') })
  expect(failing.said).toEqual([])
  const silent = await plugin(() => new Promise<Skill[]>(() => {}))
  const started = Date.now()
  await silent.emit('agent/created', { agent: silent.agent('s1') })
  expect(Date.now() - started).toBeLessThan(5_000)
})

it('refuses dsh’s own commands, which reach its model as plain text otherwise, unless its list has the name', () => {
  for (const name of ['compact', 'goal', 'plan', 'feedback', 'export']) {
    expect(refusedCommand(policy, name, '', 'absent'), name).toMatchObject({ why: 'terminal' })
    expect(refusedCommand(policy, name, '', { scope: 'user' }), name).toBeUndefined()
  }
  expect(refusedCommand(policy, 'permission', 'x', 'absent')).toMatchObject({ why: 'terminal', instead: 'permission' })
  expect(refusedCommand(policy, 'ship', '', 'absent')).toBeUndefined()
  for (const meta of [undefined, null, { scope: 'system' }]) expect(readCommand!({ name: 'plan', _meta: meta })).toBeUndefined()
})
