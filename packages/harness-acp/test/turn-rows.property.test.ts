import { describe, expect, it } from 'vitest'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

// One turn of the fake agent as a test scripts it (its `script` turn), through the real driver: what the session then holds.

/** The prompt that has the fake agent play those steps as one turn. */
const script = (steps: readonly unknown[]) => `script ${Buffer.from(JSON.stringify(steps)).toString('base64url')}`

describe('property: the rows a turn leaves', () => {
  it('puts a call first reported by an update after the reply said before it', async () => {
    const agent = await fakeAgent()
    const bridge = await agent.open()
    // No `tool_call` came first: the update is the first the client hears of the call.
    const steps = [{ say: 'before ' }, { update: { toolCallId: 'call_1', title: 'Read a.txt', status: 'completed' } }, { say: 'after' }]
    const sessionId = await agent.start(bridge, script(steps))
    const detail = await settled(bridge, sessionId)
    expect(detail.summary.status).toBe('idle')
    expect(detail.messages.slice(1).map(row => (row.role === 'tool' ? row.id : row.text))).toEqual(['before ', 'tool:1:call_1', 'after'])
  })
})
