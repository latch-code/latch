import { expect, it } from 'vitest'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

// What the driver says in the owner's log about the ordinary life of a process and a turn: one sentence for a person,
// and beside it an event whose fields are IDs of Latch's own, numbers, booleans and words from fixed lists.

const SECRET = 'log-secret-value-0123456789'

it('names what the line about a process that ended is about, beside the sentence', async () => {
  const fixture = await fakeAgent({ FAKE_SECRET: SECRET })
  const bridge = await fixture.open()
  const sessionId = await fixture.start(bridge, 'crash')
  await settled(bridge, sessionId)
  const line = fixture.diagnostics.find(text => text.includes('的进程结束'))!
  // The sentence is the one the log had: who, how it ended, and the redacted end of its stderr.
  expect(line).toContain(`Harness fake 会话 ${sessionId} 的进程结束（退出码 3）`)
  expect(line).toContain('fatal: token=[redacted]')
  expect(line).not.toContain(SECRET)
  expect(fixture.events.filter(event => event.name === 'process-exit')).toEqual([
    { name: 'process-exit', harness: 'fake', session: sessionId, reason: 'exited', code: 3, initialized: true, noise: 0 },
  ])
})
