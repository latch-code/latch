import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  boundSessionCommands,
  MAX_SESSION_COMMANDS,
  MAX_SESSION_COMMANDS_BYTES,
  readSessionCommands,
  readSessionSkills,
  type SessionCommand,
} from '@latch-code/protocol'
import { CommandCache } from '../src/command-cache.ts'
import { HARNESS_PROFILES, type HarnessProfile } from '../src/profiles/index.ts'
import type { CommandPolicy } from '../src/profiles/types.ts'
import { commandCall, commandText, refusedByWords, refusedCommand, type ListedCommand } from '../src/runtime/command-policy.ts'
import { createAcpStore, emptyAcpState } from '../src/store.ts'
import { fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'
import { commitAll } from './helpers/stored.ts'

let requests = 0
const rid = () => `command-${++requests}`
const prompts = async (fixture: Awaited<ReturnType<typeof fakeAgent>>) =>
  (await fixture.log())
    .filter(entry => entry.event === 'recv' && entry.method === 'session/prompt')
    .map(entry => (entry.params as { prompt: Array<{ text?: string }> }).prompt.map(block => block.text).join('|'))

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-commands-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

describe('a command as typed', () => {
  it('is the first word after a slash, and its words follow after any white space', () => {
    expect(commandCall(undefined, '/compact')).toEqual({ name: 'compact', args: '' })
    expect(commandCall(undefined, '  /compact  keep\nthe plan ')).toEqual({ name: 'compact', args: 'keep\nthe plan' })
    expect(commandCall(undefined, '/skill:notes a')).toEqual({ name: 'skill:notes', args: 'a' })
    for (const text of ['compact', 'say /compact', '/ compact', '/']) expect(commandCall(undefined, text)).toBeUndefined()
    // A harness that reads one after a space too, as Qwen Code does.
    expect(commandCall({ spaced: true }, ' / compact now')).toEqual({ name: 'compact', args: 'now' })
    for (const text of ['say / compact', '/ ']) expect(commandCall({ spaced: true }, text)).toBeUndefined()
  })

  it('ends where the harness ends it', () => {
    const policy: CommandPolicy = { separators: ':=' }
    expect(commandCall(policy, '/yolo:on now')).toEqual({ name: 'yolo', args: 'on now', word: 'yolo:on' })
    expect(commandCall(policy, '/yolo=')).toEqual({ name: 'yolo', args: '', word: 'yolo=' })
    expect(commandCall(policy, '/yolo on')).toEqual({ name: 'yolo', args: 'on' })
  })

  it('goes out with nothing before the slash and one space after the name', () => {
    expect(commandText(undefined, '\n /compact\n\nkeep\n  this ')).toBe('/compact keep\n  this')
    expect(commandText(undefined, '/compact  ')).toBe('/compact')
    expect(commandText({ spaced: true }, '/\tcompact  now')).toBe('/compact now')
  })
})

describe('the rule that keeps a command from being sent', () => {
  const policy: CommandPolicy = {
    ignoreCase: true,
    refused: [
      { names: ['yolo'], why: 'mode' },
      { names: ['mcp'], why: 'extensions', except: ['list', ''] },
      { names: ['config'], why: 'settings', only: ['set'] },
      { names: ['review'], why: 'publish', anywhere: ['--comment'] },
      { names: ['clear', 'reset'], why: 'session' },
      { names: ['model'], why: 'terminal', instead: 'model' },
    ],
  }
  const why = (name: string, args: string | undefined, listed: ListedCommand = {}) => refusedCommand(policy, name, args, listed)?.why

  it('covers every spelling, and only the uses it names', () => {
    expect(why('YOLO', 'on')).toBe('mode')
    expect(why('mcp', 'add x')).toBe('extensions')
    expect(why('mcp', 'LIST all')).toBeUndefined()
    expect(why('mcp', '')).toBeUndefined()
    expect(why('config', 'set a=b')).toBe('settings')
    expect(why('config', 'show')).toBeUndefined()
    // The menu asks without words: a command that has allowed uses stays in it.
    expect(why('mcp', undefined)).toBeUndefined()
    expect(why('config', undefined)).toBeUndefined()
  })

  it('says which listed commands some words would refuse, so that none is offered as carried out anywhere', () => {
    // Only a prompt's first word is asked about: `看看 /review --comment` would go out unasked.
    expect(refusedByWords(policy, 'review', {})).toBe(true)
    expect(refusedByWords(policy, 'REVIEW', { scope: 'project' })).toBe(true)
    expect(refusedByWords(policy, 'mcp', { scope: 'user' })).toBe(true)
    // A rule about the harness's own command leaves a project's of the name alone, whatever follows it.
    expect(refusedByWords(policy, 'config', {})).toBe(true)
    expect(refusedByWords(policy, 'config', { scope: 'project' })).toBe(false)
    expect(refusedByWords(policy, 'config', { scope: 'project', alias: true })).toBe(true)
    // One refused whatever follows is not listed at all, and a terminal-only name that is listed has no rule left.
    for (const name of ['model', 'init']) expect(refusedByWords(policy, name, {})).toBe(false)
    expect(refusedByWords(undefined, 'review', {})).toBe(false)
  })

  it('finds an option wherever it stands among the words', () => {
    expect(why('review', 'high main --Comment')).toBe('publish')
    expect(why('review', '--fix --comment=all')).toBe('publish')
    for (const args of ['', 'comment', '--comments', 'high --fix main', undefined]) expect(why('review', args)).toBeUndefined()
  })

  it('leaves a project’s or a person’s own command alone, except where it would open what Latch protects', () => {
    for (const scope of ['project', 'user', 'plugin', 'mcp'] as const) {
      expect(why('clear', '', { scope })).toBeUndefined()
      expect(why('clear', '', { scope, alias: true })).toBe('session')
      expect(why('yolo', '', { scope })).toBe('mode')
      expect(why('mcp', 'add x', { scope })).toBe('extensions')
    }
    expect(why('clear', '')).toBe('session')
    // Not known yet whose it is: refused.
    expect(why('clear', '', 'unknown')).toBe('session')
  })

  it('calls a command terminal-only once a list lacks it', () => {
    expect(why('model', '', 'absent')).toBe('terminal')
    expect(why('model', '', 'unknown')).toBeUndefined()
    expect(why('model', '', {})).toBeUndefined()
  })
})

describe('the list a session keeps', () => {
  it('puts the harness’s own first, then the project’s and the person’s, then plugins and MCP servers', () => {
    const list: SessionCommand[] = [
      { name: 'demo:greet', scope: 'mcp' },
      { name: 'ship', scope: 'project' },
      { name: 'compact' },
      { name: 'notes', scope: 'user' },
      { name: 'tools:run', scope: 'plugin' },
      { name: 'review' },
    ]
    expect(boundSessionCommands(list).map(command => command.name)).toEqual([
      'compact',
      'review',
      'ship',
      'notes',
      'demo:greet',
      'tools:run',
    ])
  })

  it('shortens every description alike before it leaves a command out', () => {
    const long = Array.from({ length: 400 }, (_, index) => ({ name: `command-${index}`, description: '技'.repeat(299) + '🙂🙂' }))
    const kept = boundSessionCommands(long)
    expect(kept).toHaveLength(400)
    expect(new Set(kept.map(command => command.description?.length))).toHaveProperty('size', 1)
    expect(new TextEncoder().encode(JSON.stringify(kept)).byteLength).toBeLessThanOrEqual(MAX_SESSION_COMMANDS_BYTES)
    expect(readSessionCommands(kept)).toEqual(kept)
    // Never half of a pair at the cut.
    expect(boundSessionCommands([{ name: 'a', description: `${'x'.repeat(298)}🙂🙂` }])[0]!.description).toBe(`${'x'.repeat(298)}…`)
    const many = Array.from({ length: 700 }, (_, index) => ({ name: `${index}-${'n'.repeat(94)}` }))
    const bounded = boundSessionCommands(many)
    expect(bounded.length).toBeLessThanOrEqual(MAX_SESSION_COMMANDS)
    expect(readSessionCommands(bounded)).toEqual(bounded)
  })

  it('is read whole or not at all', () => {
    const full: SessionCommand = {
      name: 'ship',
      description: 'Ship it',
      inputHint: 'target',
      idleOnly: true,
      aliases: ['go'],
      scope: 'project',
      inline: true,
    }
    expect(readSessionCommands([full])).toEqual([full])
    for (const broken of [
      { ...full, path: '/private/ship.md' },
      { ...full, name: 'two words' },
      { ...full, aliases: ['two words'] },
      { ...full, scope: 'elsewhere' },
      { ...full, idleOnly: false },
      { ...full, inline: false },
    ])
      expect(readSessionCommands([{ name: 'fine' }, broken])).toBeUndefined()
  })

  it('takes a skill by its own slash name', () => {
    const skill = { name: 'notes', invocation: '/notes' }
    expect(readSessionSkills([skill])).toEqual([skill])
    expect(readSessionSkills([{ name: 'notes', invocation: '/other' }])).toBeUndefined()
  })

  it('comes back after a restart from the session and from the cache, with more than 200 rows', async () => {
    const commands = boundSessionCommands([
      { name: 'ship', description: 'Ship it', aliases: ['go'], scope: 'project' },
      { name: 'compact', idleOnly: true },
      ...Array.from({ length: 260 }, (_, index) => ({ name: `plugin:${index}`, scope: 'plugin' as const })),
    ])
    expect(commands).toHaveLength(262)
    const root = await directory()
    const state = emptyAcpState()
    state.tasks.one = {
      summary: { id: 'one', title: 'one', status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z' },
      messages: [{ id: 'one-user', role: 'user', text: 'one', requestId: 'one-request' }],
      revision: 1,
      acp: { cwd: '/work', turnSeq: 1 },
      commands,
    }
    const hash = 'a'.repeat(64)
    state.ownCommands = { definitionHash: hash, reportedAt: '2026-12-01T00:00:00.000Z', commands }
    const store = createAcpStore(root)
    await store.load()
    await commitAll(store, state)
    await store.close()
    const again = createAcpStore(root)
    const read = await again.load()
    await again.close()
    expect(read.tasks.one?.commands).toEqual(commands)
    expect(read.ownCommands?.commands).toEqual(commands)

    const cache = new CommandCache(root)
    await cache.load()
    cache.remember({
      scope: hash,
      launchHash: hash,
      definitionHash: hash,
      sourceSessionId: 'one',
      reportedAt: '2026-12-01T00:00:00.000Z',
      order: cache.nextOrder(),
      commands,
    })
    await cache.close()
    const restored = new CommandCache(root)
    await restored.load()
    expect(restored.read(hash, hash, hash)?.commands).toEqual(commands)
    await restored.close()
  })
})

describe('a harness’s own commands in a session', () => {
  const listed = (names: string[]) => JSON.stringify(names.map(name => ({ name, description: name })))

  it('blocks Grok’s switch to approving everything under every name and spelling', async () => {
    const fixture = await fakeAgent(
      { FAKE_ACP_CONFIG: 'options', FAKE_ACP_COMMANDS: listed(['compact', 'always-approve']), FAKE_ACP_SETUP_COMMANDS: '1' },
      {},
      { presetId: 'grok' },
    )
    const bridge = await fixture.open()
    const { launchHash } = await bridge.launchPreview!({ cwd: fixture.workspace })
    for (const prompt of ['/yolo', '/YOLO on', '/Always-Approve on', '\n/always-approve'])
      await expect(
        bridge.createTask({ prompt, requestId: rid(), cwd: fixture.workspace, expectedLaunchHash: launchHash }),
      ).rejects.toMatchObject({ status: 409, code: 'command-refused', details: { why: 'mode', instead: 'permission' } })
    const sessionId = await fixture.start(bridge, 'echo one')
    expect((await settled(bridge, sessionId)).commands?.map(command => command.name)).toEqual(['compact'])
    for (const prompt of ['/yolo', '/Always-Approve on'])
      await expect(bridge.prompt(sessionId, prompt, rid())).rejects.toMatchObject({ code: 'command-refused' })
    // Refused before it is queued too, and nothing of it is on record.
    await expect(bridge.checkPrompt!(sessionId, '/YOLO')).rejects.toMatchObject({ code: 'command-refused' })
    await bridge.checkPrompt!(sessionId, 'what does /yolo do')
    expect((await bridge.detail(sessionId)).messages.filter(message => message.role === 'user')).toHaveLength(1)
    expect(await prompts(fixture)).toEqual(['echo one'])
  })

  it('blocks the other name of Copilot’s autopilot', async () => {
    const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options' }, {}, { presetId: 'copilot' })
    const bridge = await fixture.open()
    const sessionId = await fixture.start(bridge, 'echo one')
    await settled(bridge, sessionId)
    await expect(bridge.prompt(sessionId, '/goal ship it', rid())).rejects.toMatchObject({
      code: 'command-refused',
      details: { command: 'goal', why: 'mode' },
    })
  })

  it('sends a command as the harness reads it and keeps the words as typed in the transcript', async () => {
    const fixture = await fakeAgent({ FAKE_ACP_COMMANDS: listed(['review']), FAKE_ACP_SETUP_COMMANDS: '1' })
    const bridge = await fixture.open()
    const sessionId = await fixture.start(bridge, ' /review\nthe parser\n  and tests')
    await settled(bridge, sessionId)
    await fixture.prompt(bridge, sessionId, ' /not-listed\nthe parser')
    const detail = await settled(bridge, sessionId)
    expect(await prompts(fixture)).toEqual(['/review the parser\n  and tests', ' /not-listed\nthe parser'])
    expect(detail.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual([
      ' /review\nthe parser\n  and tests',
      ' /not-listed\nthe parser',
    ])
  })

  it('keeps a command out of a running turn: it is left for a turn of its own', async () => {
    const fixture = await fakeAgent({
      FAKE_ACP_CAPS: 'steer',
      FAKE_ACP_COMMANDS: listed(['compact']),
      FAKE_ACP_SETUP_COMMANDS: '1',
    })
    const bridge = await fixture.open()
    const sessionId = await fixture.start(bridge, 'steerable')
    await until(bridge, sessionId, detail => detail.liveText === 'working')
    const requestId = rid()
    expect(await bridge.steer!(sessionId, '/compact keep the plan', requestId)).toBe('prompt-required')
    expect(await bridge.steer!(sessionId, '/compact keep the plan', requestId)).toBe('prompt-required')
    // A path is no command, so it joins the turn.
    expect(await bridge.steer!(sessionId, '/tmp/notes.txt has more', rid())).toBe('injected')
    const detail = await settled(bridge, sessionId)
    expect(detail.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual([
      'steerable',
      '/tmp/notes.txt has more',
    ])
  })

  it('takes neither another name, an owner nor where it runs for a command from an ACP agent outside its own profile', async () => {
    const fixture = await fakeAgent({
      FAKE_ACP_COMMANDS: JSON.stringify([
        { name: 'review', scope: 'project', aliases: ['r'], inline: true, _meta: { path: '/private/x' } },
      ]),
      FAKE_ACP_SETUP_COMMANDS: '1',
    })
    const bridge = await fixture.open()
    const sessionId = await fixture.start(bridge, 'echo one')
    expect((await settled(bridge, sessionId)).commands).toEqual([{ name: 'review' }])
  })

  it('refuses a command only the terminal has once a list lacks it, a new session’s first message included', async () => {
    const grok = HARNESS_PROFILES.get('grok')!
    const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
    profiles.set('grok', { ...grok, commands: { refused: [{ names: ['model', 'plan'], why: 'terminal', instead: 'model' }] } })
    onTestFinished(() => void profiles.set('grok', grok))
    const fixture = await fakeAgent(
      { FAKE_ACP_CONFIG: 'options', FAKE_ACP_COMMANDS: listed(['compact', 'plan']), FAKE_ACP_SETUP_COMMANDS: '1' },
      {},
      { presetId: 'grok' },
    )
    const bridge = await fixture.open()
    // Nothing has listed its commands yet, so the session starts and says why its message did not go out.
    const first = await fixture.start(bridge, '/model fast')
    const detail = await settled(bridge, first)
    expect(detail.summary.status).toBe('failed')
    expect(systemText(detail)).toBe('/model 只能在终端里使用，没有发送。请用模型菜单。')
    // The process knows by now: refused before anything is recorded. A project's own command of a listed name goes out.
    await expect(bridge.prompt(first, '/model fast', rid())).rejects.toMatchObject({
      status: 409,
      code: 'command-refused',
      details: { command: 'model', why: 'terminal', instead: 'model' },
    })
    await fixture.prompt(bridge, first, '/plan the release')
    await settled(bridge, first)
    expect(await prompts(fixture)).toEqual(['/plan the release'])
  })
})
