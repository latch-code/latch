import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import type { Message } from '@latch-code/protocol'
import type { Bridge } from '@latch-code/sdk'
import { HARNESS_PROFILES, type HarnessProfile } from '../src/profiles/index.ts'
import { SESSION_MOVED_UPDATE } from '../src/protocol.ts'
import { assistantText, fakeAgent, settled, systemText } from './helpers/fake-bridge.ts'

type Fixture = Awaited<ReturnType<typeof fakeAgent>>

const listed = (...commands: Array<{ name: string } & Record<string, unknown>>) =>
  JSON.stringify(commands.map(command => ({ description: command.name, ...command })))

/** Grok's profile with these changes, for this test only. */
function profile(changes: Partial<HarnessProfile>): void {
  const grok = HARNESS_PROFILES.get('grok')!
  const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
  profiles.set('grok', { ...grok, ...changes })
  onTestFinished(() => void profiles.set('grok', grok))
}

const fake = (env: Record<string, string>) =>
  fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume', FAKE_ACP_SETUP_COMMANDS: '1', ...env }, {}, { presetId: 'grok' })

/** The session each prompt went to, in order. */
const prompted = async (fixture: Fixture) =>
  (await fixture.log())
    .filter(entry => entry.event === 'recv' && entry.method === 'session/prompt')
    .map(entry => (entry.params as { sessionId: string }).sessionId)

async function send(fixture: Fixture, bridge: Bridge, id: string, prompt: string) {
  await fixture.prompt(bridge, id, prompt)
  return settled(bridge, id)
}
const cleared = (messages: readonly Message[]) => messages.filter(message => message.freshContext).map(message => message.text)

describe('a command that says nothing', () => {
  it('leaves a line that it ran, and one that did say something does not', async () => {
    const fixture = await fake({
      FAKE_ACP_COMMANDS: listed({ name: 'quiet' }, { name: 'loud' }),
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ quiet: [], loud: [{ say: 'listed three things' }] }),
    })
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'hello')
    await settled(bridge, id)
    expect(systemText(await send(fixture, bridge, id, '/quiet'))).toBe('命令已执行，没有返回内容。')
    const after = await send(fixture, bridge, id, '/loud')
    expect(after.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'listed three things' })
    // Text that starts with a slash is no command unless the harness listed it: an empty answer to it is left as it is.
    const path = await send(fixture, bridge, id, `steps []`)
    expect(path.messages.at(-1)).toMatchObject({ role: 'user' })
  })
})

describe('a command that empties the conversation', () => {
  const env = (commands = listed({ name: 'clear', aliases: ['reset'] })) => ({
    FAKE_ACP_COMMANDS: commands,
    FAKE_ACP_COMMAND_STEPS: JSON.stringify({ clear: [], reset: [], new: [{ stop: 'cancelled' }] }),
  })
  const clears = { commands: { clears: ['clear', 'reset', 'new'] } } satisfies Partial<HarnessProfile>

  it('has the next message begin a session of its own, which says so', async () => {
    profile(clears)
    const fixture = await fake(env())
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'hello')
    await settled(bridge, id)
    const emptied = await send(fixture, bridge, id, '/clear')
    expect(emptied.contextCleared).toBe(true)
    const next = await send(fixture, bridge, id, 'recall')
    expect(assistantText(next)).toContain('recall: 0 earlier')
    expect(cleared(next.messages)).toEqual(['recall'])
    expect(next.contextCleared).toBeUndefined()
    const sessions = await prompted(fixture)
    expect(sessions[0]).toBe(sessions[1])
    expect(sessions[2]).not.toBe(sessions[0])
  })

  it('counts only once it ran, under any of its names, and never for a person’s own command of that name', async () => {
    profile({ ...clears, readCommand: command => (command as { own?: true }).own && { scope: 'project' as const } })
    const fixture = await fake(env(listed({ name: 'clear', own: true }, { name: 'new' })))
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'hello')
    await settled(bridge, id)
    expect((await send(fixture, bridge, id, '/clear')).contextCleared).toBeUndefined()
    expect((await send(fixture, bridge, id, '/new')).contextCleared).toBeUndefined()
    // Listed by nobody, a path or a word: ordinary text.
    expect((await send(fixture, bridge, id, '/reset')).contextCleared).toBeUndefined()
  })
})

describe('a harness that goes on in another session of its own', () => {
  const moved = (next: string, cleared: boolean) => ({ notify: { method: 'fake/moved', params: { next, cleared } } })
  const says = (sessionId: string, text: string) => ({
    notify: {
      method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
    },
  })
  const follows = {
    extensions: {
      notifications: { 'fake/moved': (params: unknown) => ({ sessionUpdate: SESSION_MOVED_UPDATE, ...(params as object) }) },
    },
  } satisfies Partial<HarnessProfile>

  async function session(steps: unknown[]) {
    profile(follows)
    const fixture = await fake({
      FAKE_ACP_COMMANDS: listed({ name: 'clear' }),
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ clear: steps }),
    })
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'hello')
    await settled(bridge, id)
    // The session it goes on in, as the harness has it on disk by then.
    const file = join(fixture.root, 'agent-state.json')
    const sessions = JSON.parse(await readFile(file, 'utf8')) as Record<string, { history: unknown[] }>
    const first = Object.keys(sessions)[0]!
    sessions['sess-next'] = { ...sessions[first]!, history: [] }
    await writeFile(file, JSON.stringify(sessions))
    return { fixture, bridge, id, first }
  }

  it('is followed there: what it says next, the next message and a restart', async () => {
    const { fixture, bridge, id, first } = await session([moved('sess-next', true), says('sess-next', 'a clean start')])
    const after = await send(fixture, bridge, id, '/clear')
    expect(after.messages.at(-1)).toMatchObject({ role: 'assistant', text: 'a clean start' })
    expect(cleared(after.messages)).toEqual(['/clear'])
    // The harness is already there, so the next message needs no session of its own.
    expect(after.contextCleared).toBeUndefined()
    expect(assistantText(await send(fixture, bridge, id, 'recall'))).toContain('recall: 0 earlier')
    expect(await prompted(fixture)).toEqual([first, first, 'sess-next'])
    await bridge.close()
    const again = await fixture.open()
    await send(fixture, again, id, 'recall')
    expect((await prompted(fixture)).at(-1)).toBe('sess-next')
    const resumed = (await fixture.log()).filter(entry => entry.method === 'session/resume').at(-1)!
    expect(resumed.params).toMatchObject({ sessionId: 'sess-next' })
  })

  it('keeps the conversation where the harness kept it', async () => {
    const { fixture, bridge, id } = await session([moved('sess-next', false), says('sess-next', 'moved')])
    const after = await send(fixture, bridge, id, '/clear')
    expect(cleared(after.messages)).toEqual([])
    expect((await prompted(fixture)).length).toBe(2)
    await send(fixture, bridge, id, 'recall')
    expect((await prompted(fixture)).at(-1)).toBe('sess-next')
  })

  it('is not followed into a session the process already runs, nor on an ACP agent’s own word', async () => {
    const { fixture, bridge, id, first } = await session([
      { update: { sessionUpdate: SESSION_MOVED_UPDATE, next: 'sess-next', cleared: true } },
      { say: 'stayed' },
    ])
    expect(cleared((await send(fixture, bridge, id, '/clear')).messages)).toEqual([])
    await send(fixture, bridge, id, `steps ${JSON.stringify([moved(first, true), { say: 'stayed' }])}`)
    await send(fixture, bridge, id, 'recall')
    expect(new Set(await prompted(fixture))).toEqual(new Set([first]))
  })
})
