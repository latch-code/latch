import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, test } from 'vitest'
import { parsePartialPluginReplyFence, type CustomAgent, type PluginReplyView, type TaskDetail } from '@latch-code/protocol'
import type { ModelProvider, PluginAgentBridge, PluginFeedbackEvent, PluginReplyDispatch } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})

const CONVERSATION = 'b'.repeat(64)
const ALLOWED_SENDER = 'd'.repeat(64)
const STRANGER_SENDER = 'e'.repeat(64)

describe('parsePartialPluginReplyFence', () => {
  test('never exposes prose outside or before a latch-reply fence', () => {
    expect(parsePartialPluginReplyFence('Let me think through this first.')).toEqual({ state: 'outside' })
    expect(parsePartialPluginReplyFence('Internal note\n```latch-reply\nVisible')).toEqual({ state: 'outside' })
    expect(parsePartialPluginReplyFence('```latch-reply\n')).toEqual({ state: 'outside' })
    expect(parsePartialPluginReplyFence('```latch-reply\n```')).toEqual({ state: 'outside' })
    expect(parsePartialPluginReplyFence('```latch-reply\nDone\n```\nTrailing prose')).toEqual({ state: 'outside' })
    expect(parsePartialPluginReplyFence('```latch-reply\nBad\n```ts\nnested\n```')).toEqual({ state: 'outside' })
  })

  test('streams open fence body, hides partial closing backticks, and preserves nested shorter code blocks', () => {
    expect(parsePartialPluginReplyFence('```latch-reply\nHello world')).toEqual({
      state: 'streaming',
      body: 'Hello world',
    })
    expect(parsePartialPluginReplyFence('```latch-reply\nHello world\n``')).toEqual({
      state: 'streaming',
      body: 'Hello world',
    })
    expect(parsePartialPluginReplyFence('````latch-reply\nLook:\n```ts\nconst x = 1')).toEqual({
      state: 'streaming',
      body: 'Look:\n```ts\nconst x = 1',
    })
    expect(parsePartialPluginReplyFence('````latch-reply\nLook:\n```ts\nconst x = 1\n```\nDone\n````\n')).toEqual({
      state: 'complete',
      body: 'Look:\n```ts\nconst x = 1\n```\nDone',
    })
  })
})

async function setupFeedbackHost(options?: { streamHandler?: (prompt: string) => AsyncIterable<import('@latch-code/sdk').ModelDelta> }) {
  const feedbackEvents: PluginFeedbackEvent[] = []
  const replyDispatches: PluginReplyDispatch[] = []
  let bridge: PluginAgentBridge | undefined
  let registrationErrors: string[] = []

  const provider: ModelProvider = {
    id: 'feedback-model',
    name: 'Feedback fixture',
    model: 'test',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (options?.streamHandler) {
        yield* options.streamHandler(last.content)
        return
      }
      if (last.content.includes('MODE:PROSE-ONLY')) {
        yield { type: 'text', text: 'Internal commentary only, no reply envelope.' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (last.content.includes('MODE:SECRET-STREAM')) {
        yield { type: 'text', text: '```latch-reply\nHere is a leaked key: ' }
        await new Promise(resolve => setTimeout(resolve, 40))
        yield { type: 'text', text: 'ghp_123456789012345678901234567890123456\n```' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      if (last.content.includes('MODE:ERROR')) {
        throw new Error('synthetic provider failure')
      }
      if (last.content.includes('MODE:STREAM')) {
        yield { type: 'reasoning', text: 'Private chain of thought should never stream.' }
        await new Promise(resolve => setTimeout(resolve, 25))
        yield { type: 'text', text: '```latch-reply\nFirst chunk' }
        await new Promise(resolve => setTimeout(resolve, 300))
        yield { type: 'text', text: ' and second chunk\n```' }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      yield { type: 'text', text: '```latch-reply\nHello from review mode\n```' }
      yield { type: 'finish', reason: 'stop' }
    },
  }

  const host = await startTestHost({
    providerId: provider.id,
    plugins: [
      {
        id: 'feedback-connector',
        name: 'Feedback connector',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider(provider)
          bridge = ctx.agents
          // Must fail before registerReplyHandler is called.
          try {
            bridge!.registerFeedbackHandler!(() => {})
          } catch (error) {
            registrationErrors.push(error instanceof Error ? error.message : String(error))
          }
          bridge!.registerReplyHandler!(
            async input => {
              input.authorize()
              replyDispatches.push(input)
              return { status: 'sent', receipt: `receipt-${replyDispatches.length}`, format: 'markdown' }
            },
            { outboundTools: [] },
          )
          bridge!.registerFeedbackHandler!(event => {
            if (event.phase !== 'settled') event.authorize()
            feedbackEvents.push(event)
          })
          // Second registration must fail.
          try {
            bridge!.registerFeedbackHandler!(() => {})
          } catch (error) {
            registrationErrors.push(error instanceof Error ? error.message : String(error))
          }
        },
      },
    ],
  })
  hosts.push(host)

  const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
  const agent = await owner.json<CustomAgent>('custom-agents', {
    method: 'POST',
    body: { name: 'Feedback Agent', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
  })

  const trigger = (requestId: string, prompt: string, from = ALLOWED_SENDER) =>
    bridge!.trigger({
      requestId,
      agentId: agent.id,
      threadKey: 'feedback-thread',
      prompt,
      reply: {
        account: 'Fixture bot',
        destination: 'Source chat',
        message: prompt,
        target: { message: requestId },
        receivedAt: new Date().toISOString(),
        conversation: { key: CONVERSATION, kind: 'private' },
        sender: { key: from, name: '林晨' },
      },
    })

  return { host, owner, agent, bridge: () => bridge!, trigger, feedbackEvents, replyDispatches, registrationErrors }
}

describe('PluginFeedback host relay', () => {
  test('enforces registration rules, emits review-mode lifecycle without streaming, and passes turnId on manual send', async () => {
    const { owner, bridge, trigger, feedbackEvents, replyDispatches, registrationErrors } = await setupFeedbackHost()
    expect(bridge().conversationFeedback).toBe(true)
    expect(registrationErrors).toHaveLength(2)
    // Post-activation registration is also refused.
    expect(() => bridge().registerFeedbackHandler!(() => {})).toThrow()

    const { sessionId } = await trigger('fb-review-1', 'MODE:STREAM')
    await expect.poll(() => feedbackEvents.some(e => e.phase === 'settled')).toBe(true)

    const phases = feedbackEvents.map(e => e.phase)
    expect(phases[0]).toBe('accepted')
    expect(phases.includes('streaming')).toBe(false)
    const settled = feedbackEvents.find(e => e.phase === 'settled')!
    expect(settled.outcome).toBe('review-pending')
    expect(settled.directReply).toBe(false)
    // Private reasoning must never appear in any feedback event.
    expect(JSON.stringify(feedbackEvents)).not.toContain('Private chain of thought')

    const replies = (await owner.json<{ replies: PluginReplyView[] }>(`tasks/${sessionId}/source-replies`)).replies
    expect(replies[0]?.status).toBe('draft')
    const draft = replies[0]!
    expect(draft.id).toBe(settled.turnId)

    // Approving the draft passes the matching turnId to registerReplyHandler.
    await owner.json(`tasks/${sessionId}/source-replies/${draft.id}/decision`, {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: draft.revision, decision: 'allow' },
    })
    expect(replyDispatches).toHaveLength(1)
    expect(replyDispatches[0]?.turnId).toBe(draft.id)
  })

  test('streams verified latch-reply body in direct mode, blocks secrets/prose, and settles cleanly on errors', async () => {
    const { owner, trigger, feedbackEvents, replyDispatches } = await setupFeedbackHost()

    // First turn establishes the topic so owner can grant direct-reply policy.
    const { sessionId } = await trigger('fb-seed-1', 'Seed message')
    await expect.poll(() => feedbackEvents.some(e => e.target.message === 'fb-seed-1' && e.phase === 'settled')).toBe(true)
    const seedReply = (await owner.json<{ replies: PluginReplyView[] }>(`tasks/${sessionId}/source-replies`)).replies[0]!
    await owner.confirmedJson(`tasks/${sessionId}/source-replies/${seedReply.id}/policy`, {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: seedReply.policy!.revision, mode: 'direct' },
    })

    // Ensure arrival timestamp is strictly after policy grant.
    await new Promise(resolve => setTimeout(resolve, 10))
    feedbackEvents.length = 0
    replyDispatches.length = 0

    // 1. Direct streaming turn inside latch-reply fence.
    await trigger('fb-direct-1', 'MODE:STREAM')
    await expect.poll(() => feedbackEvents.some(e => e.target.message === 'fb-direct-1' && e.phase === 'settled')).toBe(true)
    const directEvents = feedbackEvents.filter(e => e.target.message === 'fb-direct-1')
    expect(directEvents[0]?.phase).toBe('accepted')
    expect(directEvents[0]?.directReply).toBe(true)
    expect(directEvents.some(e => e.phase === 'streaming' && e.text?.includes('First chunk'))).toBe(true)
    expect(JSON.stringify(directEvents)).not.toContain('Private chain of thought')
    const directSettled = directEvents.filter(e => e.phase === 'settled')
    expect(directSettled).toHaveLength(1)
    expect(directSettled[0]?.outcome).toBe('replied')
    expect(directSettled[0]?.receipt).toBe('receipt-1')
    expect(replyDispatches[0]?.turnId).toBe(directEvents[0]?.turnId)

    // 2. Prose outside latch-reply never streams and settles as no-reply.
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await trigger('fb-prose-1', 'MODE:PROSE-ONLY')
    await expect.poll(() => feedbackEvents.some(e => e.target.message === 'fb-prose-1' && e.phase === 'settled')).toBe(true)
    const proseEvents = feedbackEvents.filter(e => e.target.message === 'fb-prose-1')
    expect(proseEvents.some(e => e.phase === 'streaming')).toBe(false)
    expect(proseEvents.at(-1)?.outcome).toBe('no-reply')

    // 3. Secret-bearing text inside latch-reply never streams out.
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await trigger('fb-secret-1', 'MODE:SECRET-STREAM')
    await expect.poll(() => feedbackEvents.some(e => e.target.message === 'fb-secret-1' && e.phase === 'settled')).toBe(true)
    const secretEvents = feedbackEvents.filter(e => e.target.message === 'fb-secret-1')
    expect(JSON.stringify(secretEvents)).not.toContain('ghp_123456789012345678901234567890123456')

    // 4. Provider failure settles with outcome 'failed'.
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await trigger('fb-err-1', 'MODE:ERROR')
    await expect.poll(() => feedbackEvents.some(e => e.target.message === 'fb-err-1' && e.phase === 'settled')).toBe(true)
    const errEvents = feedbackEvents.filter(e => e.target.message === 'fb-err-1')
    expect(errEvents.filter(e => e.phase === 'settled')).toHaveLength(1)
    expect(errEvents.at(-1)?.outcome).toBe('failed')
  })

  test('never emits feedback for held triggers from unlisted senders', async () => {
    const { owner, agent, trigger, feedbackEvents } = await setupFeedbackHost()
    // Restrict Agent reach to listed people only (empty list holds everyone).
    await owner.json(`custom-agents/${agent.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, reach: { mode: 'listed', people: [] } },
    })

    const res = await trigger('fb-held-1', 'Stranger message', STRANGER_SENDER)
    expect(res.status).toBe('held')
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(feedbackEvents).toHaveLength(0)
  })
})
