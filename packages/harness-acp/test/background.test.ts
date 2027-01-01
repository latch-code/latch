import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { HARNESS_PROFILES, type HarnessProfile } from '../src/profiles/index.ts'
import { BACKGROUND_UPDATE } from '../src/protocol.ts'
import type { AcpDialect, DialectIo } from '../src/wires/dialect.ts'
import { AgentProcess, groupAlive, killProcess } from '../src/wires/process.ts'
import { alive, fakeAgent, settled, until } from './helpers/fake-bridge.ts'

const SECRET = `lmg1.${'s'.repeat(43)}`

/** A session whose turn is over, of a harness whose own reports the test makes up. */
async function fixture(dialect: Partial<AcpDialect> = {}, env: Record<string, string> = {}) {
  const profiles = HARNESS_PROFILES as Map<string, HarnessProfile>
  const grok = profiles.get('grok')!
  let io!: DialectIo
  let acpSessionId: unknown
  profiles.set('grok', {
    ...grok,
    dialect: given => {
      io = given
      const own: AcpDialect = {
        support: () => ({}),
        prompt: params => {
          acpSessionId = params.sessionId
          return params
        },
      }
      return Object.defineProperties(own, Object.getOwnPropertyDescriptors(dialect))
    },
  })
  onTestFinished(() => void profiles.set('grok', grok))
  const fake = await fakeAgent({ FAKE_ACP_CAPS: 'resume', ...env }, {}, { presetId: 'grok' })
  const bridge = await fake.open()
  const id = await fake.start(bridge, 'echo hello')
  const { summary } = await settled(bridge, id)
  const notices: string[] = []
  onTestFinished(bridge.subscribe(sessionId => void (sessionId && notices.push(sessionId))))
  const report = (...work: unknown[]) => io.report(BACKGROUND_UPDATE, { sessionId: acpSessionId, work })
  return { fake, bridge, id, runId: summary.runId, notices, report }
}

it('keeps the process for a subagent at work, for an hour after it was last heard of', async () => {
  let now = Date.now()
  const fake = await fakeAgent({ FAKE_ACP_CAPS: 'resume' }, { idleMs: 50 })
  const bridge = await fake.open({ clock: () => now })
  const update = { sessionUpdate: 'subagent_update', sessionId: 'kid', title: 'kid', state: { state: 'running' } }
  const id = await fake.start(bridge, `steps ${JSON.stringify([{ update }, { say: 'begun' }])}`)
  await settled(bridge, id)
  const { pid } = (await fake.log())[0]!
  await new Promise(resolve => setTimeout(resolve, 400))
  expect(alive(pid)).toBe(true)
  now += 60 * 60_000
  await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 })
})

describe('work a harness goes on with in the background', () => {
  it('is listed as it was last reported, told of once, and no part of a turn', async () => {
    const { bridge, id, runId, notices, report } = await fixture()
    const before = await bridge.detail(id)
    expect([before.background, before.summary.background]).toEqual([undefined, undefined])
    const since = '2027-01-01T00:00:00.000Z'
    const work = [
      { id: 'd', kind: 'agent', label: 'began later', since: '2027-01-01T00:00:01.000Z' },
      { id: 'a', kind: 'command', label: ` npm run\n dev\u0007 --key ${SECRET} `, since, stoppable: true },
      { id: 'b', kind: 'timer', label: 'x'.repeat(5_000) },
      { id: 'c', kind: 'of a later version', label: '' },
      { id: '', kind: 'command', label: 'no name' },
      'nothing',
    ]
    report(...work)
    report(...work)
    expect(notices).toEqual([id])
    const detail = await bridge.detail(id)
    expect(detail.background).toEqual([
      { id: 'a', kind: 'command', label: expect.stringMatching(/^npm run dev --key \S+$/u), since, stoppable: true },
      work[0],
      { id: 'b', kind: 'timer', label: expect.stringMatching(/^x+…$/u) },
      { id: 'c', kind: 'task', label: '后台任务' },
    ])
    expect(JSON.stringify(detail.background)).not.toContain(SECRET)
    expect(detail.background![2]!.label).toHaveLength(200)
    expect(detail.summary).toMatchObject({ status: 'idle', runId, background: { commands: 1, tasks: 2 } })
    expect((await bridge.listTasks())[0]!.background).toEqual({ commands: 1, tasks: 2 })
    expect(detail.messages).toEqual(before.messages)
    report()
    expect(notices).toEqual([id, id])
    expect((await bridge.detail(id)).background).toBeUndefined()
  })

  it('is bounded, and neither stored nor kept past its process', async () => {
    const { fake, bridge, id, notices, report } = await fixture()
    report(...Array.from({ length: 100 }, (_, n) => ({ id: `w${n}`, kind: 'command', label: 'a command of its own' })))
    expect((await bridge.detail(id)).background).toHaveLength(64)
    const pid = (await fake.log()).find(entry => entry.method === 'session/prompt')!.pid
    process.kill(pid, 'SIGKILL')
    await vi.waitFor(() => expect(notices.length).toBe(2))
    expect((await bridge.detail(id)).background).toBeUndefined()
    await bridge.close()
    for (const file of await readdir(fake.dataDir, { recursive: true }))
      expect(await readFile(join(fake.dataDir, file), 'utf8').catch(() => '')).not.toContain('a command of its own')
  })

  it('ends with an agent that crashes where it is a command', async () => {
    const noted = vi.spyOn(AgentProcess.prototype, 'noteStrays')
    onTestFinished(() => noted.mockRestore())
    const { fake, report } = await fixture({}, { FAKE_ACP_GRANDCHILD: 'detached' })
    const started = (await fake.log()).find(entry => entry.event === 'grandchild')!
    const command = started.grandchild as number
    onTestFinished(() => killProcess(command, command))
    report({ id: 'timer', kind: 'timer', label: 'timer' })
    expect(noted).not.toHaveBeenCalled()
    report({ id: 'command', kind: 'command', label: 'npm run dev' })
    await noted.mock.results[0]!.value
    process.kill(started.pid, 'SIGKILL')
    await vi.waitFor(() => expect(groupAlive(command)).toBe(false), { timeout: 5_000 })
  })

  it('counts a settled session by what ends by itself before its commands, and no timer', async () => {
    let goesOn = false
    const { fake, bridge, id, report } = await fixture({
      get working() {
        return goesOn
      },
    })
    const counts = (over = {}) => ({ running: 0, waiting: 0, backgroundTasks: 0, backgroundCommands: 0, ...over })
    const [command, timer, task] = ['command', 'timer', 'task'].map(kind => ({ id: kind, kind, label: kind }))
    goesOn = true
    // It says that something goes on, and not what.
    expect(bridge.activityCounts!()).toEqual(counts({ backgroundTasks: 1 }))
    report(timer)
    expect(bridge.activityCounts!()).toEqual(counts())
    report(timer, command)
    expect(bridge.activityCounts!()).toEqual(counts({ backgroundCommands: 1 }))
    report(timer, command, task)
    expect(bridge.activityCounts!()).toEqual(counts({ backgroundTasks: 1 }))
    await fake.prompt(bridge, id, `steps ${JSON.stringify([{ wait: 5_000 }])}`)
    await until(bridge, id, detail => detail.summary.status === 'running')
    expect(bridge.activityCounts!()).toEqual(counts({ running: 1 }))
    expect((await bridge.detail(id)).summary.background).toEqual({ commands: 1, tasks: 1 })
    await bridge.cancel(id)
  })

  it('says that a piece is being stopped until the harness no longer lists it', async () => {
    const asked: string[] = []
    let refuse = false
    const { bridge, id, notices, report } = await fixture({
      stopWork: async (_, workId) => {
        asked.push(workId)
        if (refuse) throw new Error('no')
      },
    })
    const [one, other] = [
      { id: 'one', kind: 'command', label: 'one', stoppable: true },
      { id: 'other', kind: 'task', label: 'other' },
    ]
    report(one, other)
    expect(await bridge.stopBackground!(id, 'other')).toBe(false)
    expect(await bridge.stopBackground!(id, 'unknown')).toBe(false)
    expect(notices).toHaveLength(1)
    refuse = true
    expect(await bridge.stopBackground!(id, 'one')).toBe(false)
    expect((await bridge.detail(id)).background).toEqual([one, other])
    refuse = false
    expect(await bridge.stopBackground!(id, 'one')).toBe(true)
    expect(await bridge.stopBackground!(id, 'one')).toBe(true)
    expect(asked).toEqual(['one', 'one'])
    report(one, other, { id: 'third', kind: 'task', label: 'third' })
    expect((await bridge.detail(id)).background).toMatchObject([{ id: 'one', stopping: true }, { id: 'other' }, { id: 'third' }])
    report(other)
    expect((await bridge.detail(id)).background).toEqual([other])
  })

  it('is not taken from an agent that says it in Latch’s own words', async () => {
    const fake = await fakeAgent()
    const bridge = await fake.open()
    const work = [{ id: 'x', kind: 'command', label: 'made up', stoppable: true }]
    const steps = [
      { update: { sessionUpdate: BACKGROUND_UPDATE, work } },
      { notify: { method: BACKGROUND_UPDATE, params: { sessionId: '$SESSION', work } } },
      { say: 'done' },
    ]
    const detail = await settled(bridge, await fake.start(bridge, `steps ${JSON.stringify(steps)}`))
    expect(detail.messages.at(-1)!.text).toBe('done')
    expect(detail.background).toBeUndefined()
  })
})
