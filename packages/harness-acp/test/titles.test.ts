import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { HARNESS_PROFILES, type HarnessProfile } from '../src/profiles/index.ts'
import type { AcpDialectFactory } from '../src/wires/dialect.ts'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

type Fixture = Awaited<ReturnType<typeof fakeAgent>>

const fake = (env: Record<string, string> = {}) =>
  fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'resume,title', ...env }, {}, { presetId: 'grok' })

/** Grok's profile with this changed, for this test only. */
function changed(change: Partial<HarnessProfile>): void {
  const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
  const before = profiles.get('grok')!
  profiles.set('grok', { ...before, ...change })
  onTestFinished(() => void profiles.set('grok', before))
}

const told = async (fixture: Fixture, method = 'session/set_title') =>
  (await fixture.log())
    .filter(entry => entry.event === 'recv' && entry.method === method)
    .map(entry => (entry.params as { title: string }).title)

const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`

describe('the name a person gives a session', () => {
  it('reaches the harness once it has a record of the session, and at once while the session is open', async () => {
    let name: string | undefined = 'Before the first turn'
    const fixture = await fake()
    const bridge = await fixture.open({ personTitle: () => name })
    const id = await fixture.start(bridge, steps({ say: 'working' }, { wait: 300 }))
    await until(bridge, id, detail => detail.summary.status === 'running')
    expect(await told(fixture)).toEqual([])
    await settled(bridge, id)
    await vi.waitFor(async () => expect(await told(fixture)).toEqual(['Before the first turn']))
    name = 'While it waits'
    await bridge.titleChanged!(id)
    expect(await told(fixture)).toEqual(['Before the first turn', 'While it waits'])
    // Nothing to say again, whatever the harness made of it.
    await fixture.prompt(bridge, id, 'more')
    await settled(bridge, id)
    await bridge.titleChanged!(id)
    expect(await told(fixture)).toEqual(['Before the first turn', 'While it waits'])
    name = undefined
    await bridge.titleChanged!(id)
    expect(await told(fixture)).toHaveLength(2)
  })

  it('is not sent to a harness that keeps none, and a refusal leaves the session as it is', async () => {
    const without = await fake({ FAKE_ACP_CAPS: 'resume' })
    const quiet = await without.open({ personTitle: () => 'Mine' })
    await settled(quiet, await without.start(quiet, 'one'))
    expect(await told(without)).toEqual([])

    const refusing = await fake()
    const bridge = await refusing.open({ personTitle: () => ' ' })
    const id = await refusing.start(bridge, 'one')
    await settled(bridge, id)
    await vi.waitFor(() => expect(refusing.diagnostics.some(line => line.includes('没有接受会话'))).toBe(true))
    await refusing.prompt(bridge, id, 'two')
    expect((await settled(bridge, id)).summary.status).toBe('idle')
    expect(await told(refusing)).toHaveLength(1)
  })

  it('goes by a harness’s own request where it has one', async () => {
    const dialect: AcpDialectFactory = io => ({
      support: () => ({ rename: true }),
      rename: (sessionId, title) => io.request('own/rename', { sessionId, title }),
    })
    changed({ dialect })
    const fixture = await fake({ FAKE_ACP_ANSWERS: JSON.stringify({ 'own/rename': { result: {} } }) })
    const bridge = await fixture.open({ personTitle: () => 'Mine' })
    await settled(bridge, await fixture.start(bridge, 'one'))
    await vi.waitFor(async () => expect(await told(fixture, 'own/rename')).toEqual(['Mine']))
    expect(await told(fixture)).toEqual([])
  })
})

describe('a name given by the harness’s own command', () => {
  it('is told to the Host, and one the harness makes up is not', async () => {
    changed({ commands: { renames: ['rename'] } })
    const titledInHarness = vi.fn()
    const fixture = await fake({
      FAKE_ACP_SETUP_COMMANDS: '1',
      FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'rename', description: 'Name the session' }]),
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ rename: [{ update: { sessionUpdate: 'session_info_update', title: 'By command' } }] }),
    })
    const bridge = await fixture.open({ titledInHarness })
    const id = await fixture.start(bridge, steps({ update: { sessionUpdate: 'session_info_update', title: 'Made up' } }, { say: 'ok' }))
    expect((await settled(bridge, id)).summary.title).toBe('Made up')
    expect(titledInHarness).not.toHaveBeenCalled()
    await fixture.prompt(bridge, id, '/rename By command')
    expect((await settled(bridge, id)).summary.title).toBe('By command')
    expect(titledInHarness).toHaveBeenCalledExactlyOnceWith(id)
  })
})
