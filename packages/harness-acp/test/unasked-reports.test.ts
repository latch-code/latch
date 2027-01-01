import { expect, it, vi } from 'vitest'
import type { WireHandlers } from '../src/wires/types.ts'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

/** The handlers the runtime gave each process, newest last: a test reports on them as an agent would. */
const opened = vi.hoisted(() => [] as WireHandlers[])

vi.mock('../src/wires/index.ts', async original => {
  const module = await original<typeof import('../src/wires/index.ts')>()
  return {
    ...module,
    openWire: (...args: Parameters<typeof module.openWire>) => {
      opened.push(args[2])
      return module.openWire(...args)
    },
  }
})

// ACP v1 has no word for the end of what no prompt began, so it is shown as it comes and never made a turn to wait for.
it('shows what an agent reports between prompts, asks the person nothing for it, and stays ready', async () => {
  const fixture = await fakeAgent()
  const bridge = await fixture.open({ saveAttachment: () => Promise.reject(new Error('no turn to keep it with')) })
  const id = await fixture.start(bridge, 'hello')
  const before = (await settled(bridge, id)).messages.length
  const { sessionId } = (await fixture.log()).find(line => line.method === 'session/prompt')!.params as { sessionId: string }
  const handlers = opened.at(-1)!
  const report = (update: Record<string, unknown>) => handlers.notification('session/update', { sessionId, update })
  const say = (content: Record<string, unknown>) => report({ sessionUpdate: 'agent_message_chunk', messageId: 'late', content })
  report({ sessionUpdate: 'tool_call', toolCallId: 'late-1', title: 'Look', kind: 'read', status: 'in_progress' })
  report({ sessionUpdate: 'tool_call_update', toolCallId: 'late-1', status: 'completed' })
  say({ type: 'text', text: 'The build ' })
  say({ type: 'text', text: 'is green. ' })
  say({ type: 'image', mimeType: 'image/png', data: 'AA==' })
  const answer = await handlers.request(
    'session/request_permission',
    {
      sessionId,
      toolCall: { toolCallId: 'late-2', title: 'touch a', kind: 'execute', status: 'pending' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    },
    901,
  )
  expect(answer).toEqual({ outcome: { outcome: 'cancelled' } })
  expect(bridge.approvals()).toEqual([])
  const detail = await bridge.detail(id)
  expect(detail.summary.status).toBe('idle')
  expect(detail.messages.slice(before)).toEqual([
    expect.objectContaining({ role: 'tool', state: 'completed' }),
    expect.objectContaining({ role: 'assistant', state: 'completed', text: 'The build is green. [图片]' }),
  ])
  await fixture.prompt(bridge, id, 'again')
  expect((await settled(bridge, id)).messages.at(-1)).toMatchObject({ role: 'assistant', text: expect.stringContaining('again') })
})
