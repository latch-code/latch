import { expect, it } from 'vitest'
import { alive, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

// When a session's process is ended, replaced or asked again, through the real driver.

const working = (detail: Awaited<ReturnType<typeof settled>>) => detail.messages.some(message => message.id === 'tool:1:call_1')

it('ends the process at once for a second stop that says so, and never before two seconds or for plain ones', async () => {
  let now = 1_000_000
  const fixture = await fakeAgent({}, { cancelGraceMs: 60_000 })
  const bridge = await fixture.open({ clock: () => now })
  const sessionId = await fixture.start(bridge, 'hang')
  await until(bridge, sessionId, working)
  const { pid } = (await fixture.log()).find(entry => entry.event === 'start')!
  const runId = (await bridge.detail(sessionId)).summary.runId!

  // Nobody asked for this run to stop yet, so it is an ordinary stop.
  const first = bridge.cancel(sessionId, { runId, force: true })
  await until(bridge, sessionId, detail => detail.activity?.phase === 'cancelling')
  now += 1_999
  const early = bridge.cancel(sessionId, { runId, force: true })
  await bridge.detail(sessionId)
  now += 60_000
  const plain = bridge.cancel(sessionId, { runId })
  expect(alive(pid)).toBe(true)
  // The run is not ended by naming another one.
  expect(await bridge.cancel(sessionId, { runId: 'other', force: true })).toBe(false)
  expect(alive(pid)).toBe(true)

  expect(await Promise.all([bridge.cancel(sessionId, { runId, force: true }), first, early, plain])).toEqual([true, true, true, true])
  const detail = await bridge.detail(sessionId)
  expect(detail.summary).toMatchObject({
    status: 'interrupted',
    runEnd: { reason: 'forced-stop', unknownResults: [{ name: 'Stuck job' }] },
  })
  // It did not run out of the time a stop has.
  expect(systemText(detail)).toContain('进程已被强制结束')
  expect(systemText(detail)).not.toContain('秒内完成')
  expect(alive(pid)).toBe(false)
  expect((await fixture.log()).filter(entry => entry.method === 'session/cancel')).toHaveLength(1)
})
