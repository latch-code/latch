import { describe, expect, it } from 'vitest'
import type { AgentRoomMessage, AgentRoomPlan } from '@latch-code/protocol'
import { nextRoomStep, roomTurnKind, type NextRoomStepOptions, type RoomQueuedTurn } from '../src/room-collaboration.ts'

function personMsg(
  id: string,
  extra: { mentions?: string[]; replyToId?: string; plan?: AgentRoomPlan; text?: string } = {},
): AgentRoomMessage {
  return {
    id,
    at: '2026-12-30T10:00:00.000Z',
    author: { kind: 'person', deviceId: 'dev_1' },
    text: extra.text ?? '…',
    ...(extra.mentions ? { mentions: extra.mentions } : {}),
    ...(extra.replyToId ? { replyToId: extra.replyToId } : {}),
    ...(extra.plan ? { plan: extra.plan } : {}),
  }
}

function agentMsg(
  id: string,
  who: string,
  triggerMessageId: string,
  relayDepth: number,
  status: NonNullable<AgentRoomMessage['status']> = 'completed',
  extra: { mentions?: string[]; remote?: boolean; text?: string } = {},
): AgentRoomMessage {
  return {
    id,
    at: '2026-12-30T10:00:01.000Z',
    author: {
      kind: 'agent',
      agentId: who,
      agentName: who,
      harnessId: extra.remote ? 'remote' : 'standard',
      sessionId: extra.remote ? '' : `ses_${who}`,
    },
    text: extra.text ?? `${who} reply`,
    triggerMessageId,
    ...(relayDepth > 0 ? { relayDepth } : {}),
    status,
    ...(extra.mentions?.length ? { mentions: extra.mentions } : {}),
    ...(extra.remote
      ? {
          remote: {
            customAgentId: who,
            hostId: 'h'.repeat(52),
            agentId: who,
            status:
              status === 'sending'
                ? 'prepared'
                : status === 'unknown'
                  ? 'unknown'
                  : status === 'cancelled'
                    ? 'cancelled'
                    : status === 'failed'
                      ? 'failed'
                      : status === 'waiting-approval'
                        ? 'waiting-approval'
                        : 'completed',
            revision: 1,
          },
        }
      : {}),
  }
}

interface SimScriptReply {
  mentions?: string[]
  status?: NonNullable<AgentRoomMessage['status']>
  text?: string
}

interface SimInput {
  first: { text?: string; mentions?: string[]; plan?: AgentRoomPlan }
  everyone?: string[]
  play?: Record<
    string,
    (ctx: {
      k: number
      why: ReturnType<typeof roomTurnKind>
      messages: AgentRoomMessage[]
      trigger: AgentRoomMessage | undefined
    }) => SimScriptReply
  >
  finish?: (running: AgentRoomMessage[], messages: AgentRoomMessage[]) => AgentRoomMessage
  during?: (ctx: {
    m: AgentRoomMessage
    messages: AgentRoomMessage[]
    k: number
    say: (text: string, opts?: { mentions?: string[]; plan?: AgentRoomPlan; replyToId?: string; to?: string[] }) => void
    stop: (who: string) => void
  }) => unknown
  limit?: number
  resume?: number
}

function runSim({ first, everyone, play = {}, finish = r => r[0]!, during, limit = 6, resume = 0 }: SimInput) {
  let messages: AgentRoomMessage[] = []
  const queue: RoomQueuedTurn[] = []
  let n = 0
  const turns = new Map<string, number>()
  const ends: Array<{ step: ReturnType<typeof nextRoomStep>; at: string }> = []
  let resumedFloor = 0

  const agentIdOf = (m: AgentRoomMessage) => (m.author.kind === 'agent' ? m.author.agentId : '')
  const busy = (who: string) =>
    messages.some(
      m =>
        m.author.kind === 'agent'
        && m.author.agentId === who
        && (m.status === 'running' || m.status === 'sending' || m.status === 'waiting-approval'),
    )

  const start = (who: string, trigger: string, depth: number) => {
    if (busy(who)) {
      queue.push({ agentId: who, triggerMessageId: trigger, relayDepth: depth })
      return
    }
    messages.push(agentMsg(`m${(n += 1)}`, who, trigger, depth, 'running'))
  }

  const say = (
    text: string,
    { mentions, plan, replyToId, to = [] }: { mentions?: string[]; plan?: AgentRoomPlan; replyToId?: string; to?: string[] } = {},
  ) => {
    const id = `p${messages.filter(m => m.author.kind === 'person').length}`
    for (const m of messages) {
      if (m.author.kind === 'agent' && mentions?.includes(m.author.agentId) && m.status === 'running') {
        m.status = 'cancelled'
      }
    }
    messages.push(
      personMsg(id, { text, ...(mentions ? { mentions } : {}), ...(plan ? { plan } : {}), ...(replyToId ? { replyToId } : {}) }),
    )
    for (const who of mentions ?? to) start(who, id, 0)
  }

  const stop = (who: string) => {
    for (const m of messages) {
      if (m.author.kind === 'agent' && m.author.agentId === who && m.status === 'running') {
        m.status = 'cancelled'
      }
    }
  }

  const totalCalls = () =>
    new Set(messages.filter(m => m.author.kind === 'agent' && roomTurnKind(messages, m) === 'call').map(m => m.triggerMessageId)).size

  const look = (at: string, options?: NextRoomStepOptions) => {
    const step = nextRoomStep(messages, at, {
      limit,
      callsUsed: Math.max(0, totalCalls() - resumedFloor),
      queue,
      ...options,
    })
    if (step.kind === 'wake') {
      for (const w of step.targets) start(w.agentId, step.triggerMessageId, w.relayDepth)
    } else if (step.kind !== 'wait') {
      ends.push({ step, at })
    }
  }

  say(first.text ?? '…', {
    ...(first.mentions ? { mentions: first.mentions } : {}),
    ...(first.plan ? { plan: first.plan } : {}),
    ...(everyone ? { to: everyone } : {}),
  })

  const resumedTriggers = new Set<string>()
  for (let guard = 0; guard < 80; guard += 1) {
    messages = JSON.parse(JSON.stringify(messages)) as AgentRoomMessage[]
    const running = messages.filter(m => m.status === 'running')
    if (!running.length) {
      const held = ends.findLast(e => e.step.kind === 'hold' && !resumedTriggers.has(e.at))
      if (!resume || !held) break
      resume -= 1
      resumedTriggers.add(held.at)
      if (held.step.kind === 'hold' && held.step.reason === 'relay-limit') {
        resumedFloor = totalCalls()
      }
      look(held.at, { resumed: true })
      continue
    }
    const m = finish(running, messages)
    const who = agentIdOf(m)
    const k = (turns.get(who) ?? 0) + 1
    turns.set(who, k)
    const said =
      play[who]?.({
        k,
        why: roomTurnKind(messages, m),
        messages,
        trigger: messages.find(x => x.id === m.triggerMessageId),
      }) ?? {}
    m.status = said.status ?? 'completed'
    if (said.mentions) m.mentions = said.mentions
    if (said.text !== undefined) m.text = said.text
    during?.({ m, messages, k, say, stop })
    look(m.id)
    for (let i = queue.length - 1; i >= 0; i -= 1) {
      const q = queue[i]!
      if (busy(q.agentId)) continue
      queue.splice(i, 1)
      start(q.agentId, q.triggerMessageId, q.relayDepth)
    }
  }

  return {
    end: ends.at(-1)?.step,
    ends: ends.map(e => e.step),
    messages,
    who: messages.filter(m => m.author.kind === 'agent').map(agentIdOf),
    turns: messages.filter(m => m.author.kind === 'agent').length,
  }
}

describe('Room two-rule collaboration state machine (25 design scenarios)', () => {
  it('1. single addressed member answers directly in 1 turn', () => {
    const r = runSim({ first: { mentions: ['评审'] } })
    expect(r.turns).toBe(1)
    expect(r.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('2. screenshot scenario: faster speaker waits for peer, gathers conclusion, dispatches worker, and receives return for review', () => {
    const r = runSim({
      first: { mentions: ['评审', '架构'] },
      play: {
        评审: ({ why }) => (why === 'direct' || why === 'gather' ? { mentions: ['推荐官'] } : {}),
      },
    })
    expect(r.who).toEqual(['评审', '架构', '评审', '推荐官', '评审'])
    expect(r.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('3. screenshot scenario: worker asks both reviewers; upstream caller is treated as return while peer checks first', () => {
    const r = runSim({
      first: { mentions: ['评审', '架构'] },
      play: {
        评审: ({ why }) => (why === 'gather' ? { mentions: ['推荐官'] } : {}),
        推荐官: ({ k }) => (k === 1 ? { mentions: ['评审', '架构'] } : {}),
      },
    })
    expect(r.who).toEqual(['评审', '架构', '评审', '推荐官', '架构', '推荐官', '评审'])
    expect(r.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('4. reviewer requests rework twice and closes cleanly', () => {
    const r = runSim({
      first: { mentions: ['评审'] },
      play: { 评审: ({ k }) => (k <= 3 ? { mentions: ['推荐官'] } : {}) },
    })
    expect(r.who).toEqual(['评审', '推荐官', '评审', '推荐官', '评审', '推荐官', '评审'])
    expect(r.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('5. lead dispatches three peers in one batch (1 limit slot) and receives combined return', () => {
    const r = runSim({
      first: { mentions: ['组长'] },
      play: { 组长: ({ k }) => (k === 1 ? { mentions: ['甲', '乙', '丙'] } : {}) },
      finish: x => x.at(-1)!,
      limit: 1,
    })
    expect(r.who).toEqual(['组长', '甲', '乙', '丙', '组长'])
    expect(r.end).toEqual({ kind: 'done', responderIds: ['组长'] })
  })

  it('6. chain hitting outward call limit holds at relay-limit and advances when resumed', () => {
    const chain = Object.fromEntries(
      '甲乙丙丁戊己庚辛'
        .split('')
        .map((x, i, all) => [x, ({ k }: { k: number }) => (k === 1 && all[i + 1] ? { mentions: [all[i + 1]!] } : {})]),
    )
    const r = runSim({ first: { mentions: ['甲'] }, play: chain, limit: 6 })
    expect(r.end).toMatchObject({ kind: 'hold', reason: 'relay-limit' })
    const again = runSim({ first: { mentions: ['甲'] }, play: chain, limit: 6, resume: 1 })
    expect(again.turns).toBeGreaterThan(r.turns)
    expect(again.end).toEqual({ kind: 'done', responderIds: ['甲'] })
  })

  it('7. failure among user-addressed members stops at the user without waking downstream targets', () => {
    const r = runSim({
      first: { mentions: ['评审', '架构'] },
      play: {
        评审: () => ({ mentions: ['推荐官'] }),
        架构: () => ({ status: 'failed' }),
      },
    })
    expect(r.end).toEqual({ kind: 'stop', reason: 'failed', failedAgentIds: ['架构'] })
    expect(r.who).not.toContain('推荐官')
  })

  it('8. failure in an agent-dispatched sub-task returns to the calling agent to pick a fallback', () => {
    const r = runSim({
      first: { mentions: ['评审'] },
      play: {
        评审: ({ k }) => (k === 1 ? { mentions: ['推荐官'] } : k === 2 ? { mentions: ['备选'] } : {}),
        推荐官: () => ({ status: 'failed' }),
      },
    })
    expect(r.who).toEqual(['评审', '推荐官', '评审', '备选', '评审'])
  })

  it('9. stopping one peer lets remaining batch peers gather normally', () => {
    const r = runSim({
      first: { mentions: ['评审', '架构', '设计'] },
      during: ({ m, k, stop }) => {
        if (m.author.kind === 'agent' && m.author.agentId === '评审' && k === 1) stop('架构')
      },
    })
    expect(r.who).toEqual(['评审', '架构', '设计', '评审'])
    expect(r.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('10. mentioning the upstream caller is a return, not a new outward call', () => {
    const r = runSim({
      first: { mentions: ['评审'] },
      play: {
        评审: ({ k }) => (k === 1 ? { mentions: ['推荐官'] } : {}),
        推荐官: () => ({ mentions: ['评审'] }),
      },
    })
    expect(r.who).toEqual(['评审', '推荐官', '评审'])
  })

  it('11. peer waiting on a native question tool keeps the batch waiting until answered', () => {
    const messages: AgentRoomMessage[] = [
      personMsg('p0', { mentions: ['评审', '架构'] }),
      agentMsg('m1', '评审', 'p0', 0, 'completed', { mentions: ['推荐官'] }),
      agentMsg('m2', '架构', 'p0', 0, 'completed'),
    ]
    expect(nextRoomStep(messages, 'm1', { isAsking: m => m.id === 'm2' })).toEqual({
      kind: 'wait',
      waitingAgentIds: ['架构'],
    })
    expect(nextRoomStep(messages, 'm2')).toEqual({
      kind: 'wake',
      reason: 'gather',
      targets: [{ agentId: '评审', relayDepth: 0 }],
      triggerMessageId: 'm2',
      countsTowardLimit: false,
    })
  })

  it('12. nested multi-level delegations return level by level', () => {
    const r = runSim({
      first: { mentions: ['甲'] },
      play: {
        甲: ({ k }) => (k === 1 ? { mentions: ['乙'] } : {}),
        乙: ({ k }) => (k === 1 ? { mentions: ['丙'] } : {}),
      },
    })
    expect(r.who).toEqual(['甲', '乙', '丙', '乙', '甲'])
  })

  it('13. mid-flight human @mention to an unrelated member lets the original handoff chain continue', () => {
    const r = runSim({
      first: { mentions: ['评审'] },
      play: { 评审: ({ k }) => (k === 1 ? { mentions: ['推荐官'] } : {}) },
      during: ({ m, k, say }) => {
        if (m.author.kind === 'agent' && m.author.agentId === '评审' && k === 1) {
          say('顺便问个别的', { mentions: ['设计'] })
        }
      },
    })
    expect(r.who).toContain('推荐官')
    expect(r.who.at(-1)).toBe('评审')
  })

  it('14. mid-flight unaddressed human post holds the next automatic step until resumed, then completes the chain', () => {
    const setup: SimInput = {
      first: { mentions: ['评审', '架构'] },
      play: { 评审: ({ why }) => (why === 'gather' ? { mentions: ['推荐官'] } : {}) },
      during: ({ m, k, say }) => {
        if (m.author.kind === 'agent' && m.author.agentId === '架构' && k === 1) {
          say('先别做了', { to: ['评审'] })
        }
      },
    }
    const held = runSim(setup)
    expect(held.who).not.toContain('推荐官')
    expect(held.ends.some(e => e.kind === 'hold' && e.reason === 'person-spoke')).toBe(true)

    const resumed = runSim({ ...setup, resume: 1 })
    expect(resumed.who).toContain('推荐官')
    expect(resumed.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('15. addressing an active sub-task worker interrupts it for the person while sibling results still return to caller', () => {
    const r = runSim({
      first: { mentions: ['评审'] },
      play: { 评审: ({ k }) => (k === 1 ? { mentions: ['推荐官', '设计'] } : {}) },
      finish: x => x.find(m => m.author.kind === 'agent' && m.author.agentId !== '推荐官') ?? x[0]!,
      during: ({ m, say }) => {
        if (m.author.kind === 'agent' && m.author.agentId === '设计') {
          say('标题换一个', { mentions: ['推荐官'] })
        }
      },
    })
    const lastRecommender = r.messages.findLast(m => m.author.kind === 'agent' && m.author.agentId === '推荐官')
    expect(lastRecommender?.triggerMessageId).toBe('p1')
    expect(r.who.filter(x => x === '评审')).toHaveLength(2)
  })

  it('16. busy target queues FIFO and batch waits until queued target completes its turn', () => {
    const r = runSim({
      first: { mentions: ['推荐官'] },
      play: { 推荐官: ({ k }) => (k === 1 ? { mentions: ['评审', '架构'] } : {}) },
      finish: x => x.find(m => m.author.kind === 'agent' && m.author.agentId === '评审') ?? x[0]!,
      during: ({ m, k, say }) => {
        if (m.author.kind === 'agent' && m.author.agentId === '推荐官' && k === 1) {
          say('架构顺便看下这个', { mentions: ['架构'] })
        }
      },
    })
    const backIdx = r.messages.findIndex((m, i) => m.author.kind === 'agent' && m.author.agentId === '推荐官' && i > 1)
    const archBeforeBack = r.messages.slice(0, backIdx).filter(m => m.author.kind === 'agent' && m.author.agentId === '架构')
    expect(archBeforeBack).toHaveLength(2)
    expect(archBeforeBack.every(m => m.status === 'completed')).toBe(true)
  })

  it('17. unaddressed all-members room answers once each without an extra gather turn when nobody passes work on', () => {
    const r = runSim({ first: {}, everyone: ['甲', '乙', '丙'] })
    expect(r.turns).toBe(3)
    expect(r.end).toEqual({ kind: 'done', responderIds: ['甲', '乙', '丙'] })
  })

  it('18. unaddressed all-members room gathers via first local member when someone wants to hand off work', () => {
    const r = runSim({
      first: {},
      everyone: ['甲', '乙', '丙'],
      play: { 甲: ({ why }) => (why === 'direct' || why === 'gather' ? { mentions: ['丁'] } : {}) },
    })
    expect(r.who).toEqual(['甲', '乙', '丙', '甲', '丁', '甲'])
  })

  it('19. post-restart unknown turn stops cleanly and resumes gather once retried to completion', () => {
    const after: AgentRoomMessage[] = [
      personMsg('p0', { mentions: ['评审', '架构'] }),
      agentMsg('m1', '评审', 'p0', 0, 'completed'),
      agentMsg('m2', '架构', 'p0', 0, 'unknown'),
    ]
    expect(nextRoomStep(after, 'm1')).toEqual({
      kind: 'stop',
      reason: 'failed',
      failedAgentIds: ['架构'],
    })
    after.push(agentMsg('m3', '架构', 'p0', 0, 'completed'))
    expect(nextRoomStep(after, 'm3')).toEqual({
      kind: 'wake',
      reason: 'gather',
      targets: [{ agentId: '评审', relayDepth: 0 }],
      triggerMessageId: 'm3',
      countsTowardLimit: false,
    })
  })

  it('20. manually arranged round (plan.mode = parallel/single/relay) returns plan so existing plan rules govern', () => {
    const agt1 = 'agt_00000000-0000-0000-0000-000000000001'
    const agt2 = 'agt_00000000-0000-0000-0000-000000000002'
    const r = runSim({
      first: {
        mentions: [agt1, agt2],
        plan: { mode: 'parallel', audience: [agt1, agt2], workspaceId: null, responders: [agt1, agt2] },
      },
    })
    expect(r.turns).toBe(2)
    expect(r.end).toEqual({ kind: 'plan' })
  })

  it('21. when first responder is on a remote computer, next local member gathers the conclusion', () => {
    const messages: AgentRoomMessage[] = [
      personMsg('p0', { mentions: ['远端', '架构'] }),
      agentMsg('m1', '远端', 'p0', 0, 'completed', { remote: true }),
      agentMsg('m2', '架构', 'p0', 0, 'completed'),
    ]
    expect(nextRoomStep(messages, 'm2')).toEqual({
      kind: 'wake',
      reason: 'gather',
      targets: [{ agentId: '架构', relayDepth: 0 }],
      triggerMessageId: 'm2',
      countsTowardLimit: false,
    })
  })

  it('22. all-members room waits for queued busy peer before gathering', () => {
    const messages: AgentRoomMessage[] = [
      personMsg('p0'),
      agentMsg('m1', '甲', 'p0', 0, 'completed', { mentions: ['丁'] }),
      agentMsg('m2', '乙', 'p0', 0, 'completed'),
    ]
    const queue: RoomQueuedTurn[] = [{ agentId: '丙', triggerMessageId: 'p0', relayDepth: 0 }]
    expect(nextRoomStep(messages, 'm2', { queue })).toEqual({
      kind: 'wait',
      waitingAgentIds: ['丙'],
    })
    messages.push(agentMsg('m3', '丙', 'p0', 0, 'completed'))
    expect(nextRoomStep(messages, 'm3')).toEqual({
      kind: 'wake',
      reason: 'gather',
      targets: [{ agentId: '甲', relayDepth: 0 }],
      triggerMessageId: 'm3',
      countsTowardLimit: false,
    })
  })

  it('23. stops cleanly when the calling agent was removed from the room before child return', () => {
    const messages: AgentRoomMessage[] = [
      personMsg('p0', { mentions: ['评审'] }),
      agentMsg('m1', '评审', 'p0', 0, 'completed', { mentions: ['推荐官'] }),
      agentMsg('m2', '推荐官', 'm1', 1, 'completed'),
    ]
    expect(nextRoomStep(messages, 'm2', { members: ['推荐官', '架构'] })).toEqual({
      kind: 'stop',
      reason: 'caller-left',
      callerAgentId: '评审',
    })
  })

  it('24. quoting a local member without @ addresses that member and returns delegated work back to it', () => {
    const r = runSim({
      first: { mentions: ['评审'] },
      play: { 评审: ({ k }) => (k === 2 ? { mentions: ['推荐官'] } : {}) },
      during: ({ m, k, say }) => {
        if (m.author.kind === 'agent' && m.author.agentId === '评审' && k === 1) {
          say('就按这个做', { replyToId: m.id, to: ['评审'] })
        }
      },
    })
    expect(r.who).toEqual(['评审', '评审', '推荐官', '评审'])
    expect(r.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('25. quoting a local member mid-handoff lets original chain continue, whereas unaddressed or self-quote holds', () => {
    const buildTalk = (quote: { replyToId?: string }) => [
      personMsg('p0', { mentions: ['设计'] }),
      agentMsg('m1', '设计', 'p0', 0, 'completed'),
      personMsg('p1', { mentions: ['评审'] }),
      agentMsg('m2', '评审', 'p1', 0, 'completed', { mentions: ['推荐官'] }),
      personMsg('p2', quote),
      agentMsg('m3', '设计', 'p2', 0, 'running'),
    ]
    expect(nextRoomStep(buildTalk({ replyToId: 'm1' }), 'm2')).toEqual({
      kind: 'wake',
      reason: 'call',
      targets: [{ agentId: '推荐官', relayDepth: 1 }],
      triggerMessageId: 'm2',
      countsTowardLimit: true,
    })
    expect(nextRoomStep(buildTalk({}), 'm2')).toMatchObject({
      kind: 'hold',
      reason: 'person-spoke',
    })
    expect(nextRoomStep(buildTalk({ replyToId: 'p0' }), 'm2')).toMatchObject({
      kind: 'hold',
      reason: 'person-spoke',
    })
  })

  it('26. scales linearly on a 500-message room without performance degradation (< 25ms)', () => {
    const messages: AgentRoomMessage[] = []
    for (let round = 0; round < 100; round += 1) {
      const pId = `p_${round}`
      const m1Id = `m_${round}_1`
      const m2Id = `m_${round}_2`
      const gId = `g_${round}`
      const cId = `c_${round}`
      messages.push(personMsg(pId, { mentions: ['评审', '架构'] }))
      messages.push(agentMsg(m1Id, '评审', pId, 0, 'completed'))
      messages.push(agentMsg(m2Id, '架构', pId, 0, 'completed'))
      messages.push(agentMsg(gId, '评审', m2Id, 0, 'completed', { mentions: ['推荐官'] }))
      messages.push(agentMsg(cId, '推荐官', gId, 1, 'completed'))
    }
    expect(messages).toHaveLength(500)
    const start = performance.now()
    const step = nextRoomStep(messages, 'c_99')
    const elapsedMs = performance.now() - start
    expect(step).toEqual({
      kind: 'wake',
      reason: 'return',
      targets: [{ agentId: '评审', relayDepth: 0 }],
      triggerMessageId: 'c_99',
      countsTowardLimit: false,
    })
    expect(elapsedMs).toBeLessThan(25)
  })
})
