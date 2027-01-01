import { describe, expect, it } from 'vitest'
import type { AgentRoomMessage, AgentRoomPlan } from '@latch-code/protocol'
import {
  REMOTE_WAIT_MS,
  heldRoomSteps,
  isLatestRoomTask,
  isRoomStopLine,
  remoteWaitEnd,
  nextRoomStep,
  roomBatchWentOn,
  roomCallsUsed,
  roomStepAfter,
  roomTakenOver,
  roomTurnKind,
  roomTurnScope,
  type HeldRoomStepOptions,
  type RoomQueuedTurn,
} from '../src/room-collaboration.ts'

const AT = '2026-12-30T10:00:00.000Z'

function personMsg(
  id: string,
  extra: { mentions?: string[]; replyToId?: string; plan?: AgentRoomPlan; text?: string } = {},
): AgentRoomMessage {
  return {
    id,
    at: AT,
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

/** What the Host writes when a next step has not begun. */
function stopLine(id: string, triggerMessageId: string, at = AT): AgentRoomMessage {
  return { id, at, author: { kind: 'system' }, text: '…还没有开始。', letter: 'handoff', triggerMessageId }
}

/** A room as the rules read it, with everyone on this computer unless the case says otherwise. */
function roomOf(messages: AgentRoomMessage[], members: string[], extra: Partial<Parameters<typeof heldRoomSteps>[0]> = {}) {
  return {
    members: members.map(agentId => ({ agentId, addedAt: '2026-12-30T09:00:00.000Z' })),
    autoRelay: true,
    relayLimit: 6,
    messages,
    ...extra,
  }
}
const HERE: HeldRoomStepOptions = {
  isLocalMember: () => true,
  agentExists: () => true,
  nowMs: Date.parse(AT),
}
const heldLines = (room: Parameters<typeof heldRoomSteps>[0], options: Partial<HeldRoomStepOptions> = {}) =>
  heldRoomSteps(room, { ...HERE, ...options }).map(step => step.lineId)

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
  /** How many times the person presses 「继续」 once everything has come to rest. */
  resume?: number
  members?: string[]
}

const NAMES = [...'甲乙丙丁戊己庚辛', '评审', '架构', '推荐官', '设计', '备选', '组长']

/** Plays a room the way the Host does: turns settle one by one, busy members queue, a stopped step leaves a line. */
function runSim({ first, everyone, play = {}, finish = r => r[0]!, during, limit = 6, resume = 0, members = NAMES }: SimInput) {
  let messages: AgentRoomMessage[] = []
  const queue: RoomQueuedTurn[] = []
  let n = 0
  const turns = new Map<string, number>()
  const ends: Array<ReturnType<typeof nextRoomStep>> = []
  /** Turns begun by each press of 「继续」, in order. */
  const pressed: string[][] = []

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

  const room = () => roomOf(messages, members, { relayLimit: limit })
  const look = (at: string) => {
    const step = roomStepAfter(room(), at, { ...HERE, queue })
    if (step.kind === 'wake') {
      for (const w of step.targets) start(w.agentId, step.triggerMessageId, w.relayDepth)
    } else if (step.kind !== 'wait') {
      ends.push(step)
      if (step.kind === 'hold') messages.push(stopLine(`s${messages.filter(isRoomStopLine).length}`, step.triggerMessageId))
    }
  }

  say(first.text ?? '…', {
    ...(first.mentions ? { mentions: first.mentions } : {}),
    ...(first.plan ? { plan: first.plan } : {}),
    ...(everyone ? { to: everyone } : {}),
  })

  for (let guard = 0; guard < 120; guard += 1) {
    messages = JSON.parse(JSON.stringify(messages)) as AgentRoomMessage[]
    const running = messages.filter(m => m.status === 'running')
    if (!running.length) {
      const held = heldRoomSteps(room(), { ...HERE, queue }).at(-1)
      if (!resume || !held) break
      resume -= 1
      pressed.push(held.targets.map(t => t.agentId))
      for (const t of held.targets) start(t.agentId, t.triggerMessageId, t.relayDepth)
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
    end: ends.at(-1),
    ends,
    pressed,
    held: heldLines(room(), { queue }),
    messages,
    who: messages.filter(m => m.author.kind === 'agent').map(agentIdOf),
    turns: messages.filter(m => m.author.kind === 'agent').length,
  }
}

describe('Room two-rule collaboration state machine (design scenarios)', () => {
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
    expect(r.held).toEqual(['s0'])
    const again = runSim({ first: { mentions: ['甲'] }, play: chain, limit: 6, resume: 1 })
    expect(again.turns).toBeGreaterThan(r.turns)
    expect(again.end).toEqual({ kind: 'done', responderIds: ['甲'] })
    expect(again.held).toEqual([])
    // One hand-off at a time stays one at a time: each press starts exactly the next one, and the last ones come back freely.
    const slow = runSim({ first: { mentions: ['甲'] }, play: chain, limit: 1, resume: 20 })
    expect(slow.pressed).toEqual([...'丙丁戊己庚辛'].map(who => [who]))
    expect(slow.who.join('')).toBe('甲乙丙丁戊己庚辛庚己戊丁丙乙甲')
    // Every press opens a whole new window, also when the limit is more than one.
    const wide = runSim({ first: { mentions: ['甲'] }, play: chain, limit: 2, resume: 20 })
    expect(wide.pressed).toEqual([['丁'], ['己'], ['辛']])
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
    // With one of two left there is nothing to bring together: it does not summarise itself.
    const alone = runSim({
      first: { mentions: ['评审', '架构'] },
      during: ({ m, stop }) => {
        if (m.author.kind === 'agent' && m.author.agentId === '评审') stop('架构')
      },
    })
    expect(alone.who).toEqual(['评审', '架构'])
    expect(alone.end).toEqual({ kind: 'done', responderIds: ['评审'] })
  })

  it('9b. a member that failed and then left holds nobody up, and one that nobody answered hears of it once the person says so', () => {
    const asked: AgentRoomMessage[] = [
      personMsg('p0', { mentions: ['甲', '乙', '丙'] }),
      agentMsg('m1', '甲', 'p0', 0),
      agentMsg('m2', '乙', 'p0', 0, 'failed'),
      agentMsg('m3', '丙', 'p0', 0),
    ]
    expect(nextRoomStep(asked, 'm3')).toEqual({ kind: 'stop', reason: 'failed', failedAgentIds: ['乙'] })
    expect(nextRoomStep(asked, 'm3', { members: ['甲', '丙'] })).toMatchObject({ reason: 'gather', targets: [{ agentId: '甲' }] })
    const handedOver = (status: 'failed' | 'cancelled') => [
      personMsg('p0', { mentions: ['甲'] }),
      agentMsg('m1', '甲', 'p0', 0, 'completed', { mentions: ['乙'] }),
      agentMsg('m2', '乙', 'm1', 1, status),
    ]
    const back = { targets: [{ agentId: '甲', relayDepth: 0 }], triggerMessageId: 'm2' }
    expect(nextRoomStep(handedOver('failed'), 'm2', { members: ['甲'] })).toEqual({ kind: 'wake', reason: 'return', ...back })
    expect(nextRoomStep(handedOver('cancelled'), 'm2')).toEqual({ kind: 'hold', reason: 'unanswered', wakeReason: 'return', ...back })
    expect(nextRoomStep(handedOver('cancelled'), 'm2', { resumed: true })).toEqual({ kind: 'wake', reason: 'return', ...back })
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

  it('11. a member waiting for approval is waited for; one that answered here is done, whatever it does elsewhere since', () => {
    const messages: AgentRoomMessage[] = [
      personMsg('p0', { mentions: ['评审', '架构'] }),
      agentMsg('m1', '评审', 'p0', 0, 'completed'),
      agentMsg('m2', '架构', 'p0', 0, 'waiting-approval'),
    ]
    expect(nextRoomStep(messages, 'm1')).toEqual({ kind: 'wait', waitingAgentIds: ['架构'] })
    const settled = [
      personMsg('p0', { mentions: ['评审', '架构'] }),
      agentMsg('m1', '评审', 'p0', 0, 'completed'),
      personMsg('p1', { mentions: ['评审'] }),
      agentMsg('m3', '评审', 'p1', 0, 'waiting-approval'),
      agentMsg('m2', '架构', 'p0', 0, 'completed'),
    ]
    expect(nextRoomStep(settled, 'm2')).toEqual({
      kind: 'wake',
      reason: 'gather',
      targets: [{ agentId: '评审', relayDepth: 0 }],
      triggerMessageId: 'm2',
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
    expect(held.held).toEqual(['s0'])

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
      members: [agt1, agt2],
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

  it('26. reads each message of a long room a fixed number of times', () => {
    const reads = (rounds: number) => {
      const messages: AgentRoomMessage[] = []
      for (let round = 0; round < rounds; round += 1) {
        messages.push(personMsg(`p_${round}`, { mentions: ['评审', '架构'] }))
        messages.push(agentMsg(`m_${round}_1`, '评审', `p_${round}`, 0, 'completed'))
        messages.push(agentMsg(`m_${round}_2`, '架构', `p_${round}`, 0, 'completed'))
        messages.push(agentMsg(`g_${round}`, '评审', `m_${round}_2`, 0, 'completed', { mentions: ['推荐官'] }))
        messages.push(agentMsg(`c_${round}`, '推荐官', `g_${round}`, 1, 'completed'))
      }
      let count = 0
      const counted = new Proxy(messages, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/u.test(key)) count += 1
          return Reflect.get(target, key, receiver) as unknown
        },
      })
      expect(nextRoomStep(counted, `c_${rounds - 1}`)).toEqual({
        kind: 'wake',
        reason: 'return',
        targets: [{ agentId: '评审', relayDepth: 0 }],
        triggerMessageId: `c_${rounds - 1}`,
      })
      return count / messages.length
    }
    expect(reads(100)).toBeLessThanOrEqual(reads(10) + 1)
  })
})

describe('steps that stopped and wait for the person', () => {
  const chain = (): AgentRoomMessage[] => [
    personMsg('p0', { mentions: ['甲'] }),
    agentMsg('m1', '甲', 'p0', 0, 'completed', { mentions: ['乙'] }),
    agentMsg('m2', '乙', 'm1', 1, 'completed', { mentions: ['丙'] }),
    stopLine('s0', 'm2'),
  ]
  const members = ['甲', '乙', '丙', '丁']

  it('offers a stopped step until it begins, is tried again, or loses the member who would take it', () => {
    const room = roomOf(chain(), members, { relayLimit: 1 })
    expect(heldRoomSteps(room, HERE)).toEqual([
      {
        lineId: 's0',
        settledMessageId: 'm2',
        reason: 'call',
        targets: [{ agentId: '丙', relayDepth: 2, triggerMessageId: 'm2', held: true }],
        limited: true,
      },
    ])
    const after = (...more: AgentRoomMessage[]) => heldLines({ ...room, messages: [...room.messages, ...more] })
    expect(after(agentMsg('m3', '丙', 'm2', 2, 'running'))).toEqual([])
    expect(after(agentMsg('m3', '丙', 'm2', 2, 'cancelled'))).toEqual([])
    expect(after(agentMsg('m3', '乙', 'm1', 1, 'running'))).toEqual([])
    expect(after(agentMsg('m3', '乙', 'm1', 1, 'cancelled'))).toEqual(['s0'])
    expect(heldLines(room, { queue: [{ agentId: '丙', triggerMessageId: 'm2', relayDepth: 2 }] })).toEqual([])
    // Without the member it was meant for, the reply goes back to whoever asked for it. Without the one who handed over, nowhere.
    expect(heldRoomSteps(roomOf(chain(), ['甲', '乙', '丁']), HERE)).toEqual([
      {
        lineId: 's0',
        settledMessageId: 'm2',
        reason: 'return',
        targets: [{ agentId: '甲', relayDepth: 0, triggerMessageId: 'm2', held: true }],
        limited: false,
      },
    ])
    expect(heldLines(roomOf(chain(), ['甲', '丙', '丁']))).toEqual([])
    // Somebody who left and was added again later is not the one the line speaks of.
    const back = roomOf(chain(), members)
    back.members[2]!.addedAt = '2026-12-30T11:00:00.000Z'
    expect(heldLines(back)).toEqual([])
    expect(heldLines(room, { agentExists: id => id !== '丙' })).toEqual([])
  })

  it('keeps to work under way, whoever asked beside the one that handed it over is asked again', () => {
    const messages = [
      personMsg('p0', { mentions: ['甲', '丁'] }),
      agentMsg('m1', '丁', 'p0', 0, 'cancelled'),
      agentMsg('m2', '甲', 'p0', 0, 'completed', { mentions: ['乙', '丙'] }),
      agentMsg('m3', '丙', 'm2', 1, 'completed'),
      agentMsg('m4', '丁', 'p0', 0, 'running'),
    ]
    const step = (callDecided: boolean) => roomStepAfter(roomOf(messages, members), 'm2', { ...HERE, resumed: true, callDecided })
    expect(step(false)).toEqual({ kind: 'wait', waitingAgentIds: ['丁'] })
    const call = { kind: 'wake', reason: 'call', triggerMessageId: 'm2' }
    expect(step(true)).toEqual({ ...call, targets: ['乙', '丙'].map(agentId => ({ agentId, relayDepth: 1 })) })
    for (const status of ['running', 'completed', 'failed'] as const) {
      const again = [...messages.slice(0, 4), agentMsg('m4', '丁', 'p0', 0, status), stopLine('s0', 'm2')]
      const [held] = heldRoomSteps(roomOf(again, members), HERE)
      expect(held).toMatchObject({ reason: 'call', targets: [{ agentId: '乙', relayDepth: 1, triggerMessageId: 'm2' }] })
    }
  })

  it('gives way when the person asks again further up, and returns when they stop that', () => {
    const room = roomOf(
      [
        ...chain().slice(0, 3),
        agentMsg('m3', '丙', 'm2', 2, 'failed'),
        agentMsg('m4', '乙', 'm3', 1, 'completed', { mentions: ['丙'] }),
        stopLine('s0', 'm4'),
      ],
      members,
    )
    const after = (...more: AgentRoomMessage[]) => heldLines({ ...room, messages: [...room.messages, ...more] })
    expect(after()).toEqual(['s0'])
    for (const status of ['running', 'completed'] as const) expect(after(agentMsg('m5', '丙', 'm2', 2, status))).toEqual([])
    expect(after(agentMsg('m5', '丙', 'm2', 2, 'cancelled'))).toEqual(['s0'])
  })

  it('ends with the next thing said to the whole room, not with one said to somebody', () => {
    const after = (post: AgentRoomMessage) => heldLines(roomOf([...chain(), post], members, { relayLimit: 1 }))
    expect(after(personMsg('p1'))).toEqual([])
    expect(after(personMsg('p1', { mentions: ['丁'] }))).toEqual(['s0'])
    expect(after(personMsg('p1', { replyToId: 'm1' }))).toEqual(['s0'])
    const noted: AgentRoomPlan = { mode: 'decision', audience: members, workspaceId: null, responders: [] }
    expect(after(personMsg('p1', { plan: noted }))).toEqual(['s0'])
    // A step the post itself stopped has its line after the post.
    expect(heldLines(roomOf([...chain(), personMsg('p1'), stopLine('s1', 'm2')], members))).toEqual(['s1'])
  })

  it('offers nothing while the person has switched automatic replies off, and the same step once they are on again', () => {
    const room = roomOf(chain(), members)
    expect(heldLines({ ...room, autoRelay: false })).toEqual([])
    expect(heldLines({ ...room, autoRelay: false, pausedReason: 'manual' })).toEqual([])
    expect(heldLines({ ...room, archived: true })).toEqual([])
    expect(heldLines({ ...room, pausedReason: 'error' })).toEqual(['s0'])
    expect(heldLines(room)).toEqual(['s0'])
  })

  it('keeps the steps of two tasks apart: each has its own limit and its own line', () => {
    const messages = [...chain(), personMsg('p1', { mentions: ['丁'] }), agentMsg('n1', '丁', 'p1', 0, 'completed', { mentions: ['乙'] })]
    const room = roomOf(messages, members, { relayLimit: 1 })
    expect(roomStepAfter(room, 'n1', HERE)).toMatchObject({ kind: 'wake', reason: 'call', targets: [{ agentId: '乙', relayDepth: 1 }] })
    messages.push(agentMsg('n2', '乙', 'n1', 1, 'completed', { mentions: ['甲'] }), stopLine('s1', 'n2'))
    expect(heldLines(room)).toEqual(['s0', 's1'])
    expect(roomCallsUsed(messages, 'p0')).toBe(1)
    expect(roomCallsUsed(messages, 'p1')).toBe(1)
  })

  it('counts outward batches since the person last let one go on, and none in which nobody had anything to add', () => {
    const messages = chain()
    expect(roomCallsUsed(messages, 'p0')).toBe(1)
    messages.push(agentMsg('m3', '丙', 'm2', 2, 'completed', { mentions: ['丁'] }))
    expect(roomCallsUsed(messages, 'p0')).toBe(1)
    expect(roomStepAfter(roomOf(messages, members, { relayLimit: 2 }), 'm3', HERE)).toMatchObject({ kind: 'wake', reason: 'call' })
    expect(roomStepAfter(roomOf(messages, members, { relayLimit: 1 }), 'm3', HERE)).toMatchObject({ kind: 'hold', reason: 'relay-limit' })
    const silent = [
      personMsg('p0', { mentions: ['甲'] }),
      agentMsg('m1', '甲', 'p0', 0, 'completed', { mentions: ['乙'] }),
      agentMsg('m2', '乙', 'm1', 1, 'completed', { text: '[[LATCH_NO_REPLY]]' }),
    ]
    expect(roomCallsUsed(silent, 'p0')).toBe(0)
  })

  it('counts a batch that still waits for a busy member, and starts anew with whoever was let go on, even if stopped then', () => {
    const waiting: RoomQueuedTurn = { agentId: '丙', triggerMessageId: 'm2', relayDepth: 2 }
    const used = (queue: RoomQueuedTurn[]) => roomCallsUsed(chain().slice(0, 3), 'p0', undefined, { queue })
    expect(used([waiting])).toBe(2)
    expect(used([{ ...waiting, held: true }])).toBe(1)
    expect(roomCallsUsed([...chain(), agentMsg('m3', '丙', 'm2', 2, 'cancelled')], 'p0')).toBe(0)
  })

  it('lets an arranged round stop at the limit and go on in its own order', () => {
    const plan: AgentRoomPlan = { mode: 'relay', audience: members, workspaceId: null, responders: members }
    const r = runSim({ first: { mentions: ['甲'], plan }, members, limit: 1, resume: 9 })
    expect(r.who).toEqual(['甲', '乙', '丙', '丁'])
    expect(r.pressed).toEqual([['丙'], ['丁']])
    expect(r.held).toEqual([])
    // Somebody joining since then makes it a different arrangement.
    const held = runSim({ first: { mentions: ['甲'], plan }, members, limit: 1 })
    expect(held.held).toEqual(['s0'])
    expect(heldLines(roomOf(held.messages, [...members, '戊'], { relayLimit: 1 }))).toEqual([])
  })

  it('names the member an arranged round could not reach', () => {
    const plan: AgentRoomPlan = { mode: 'relay', audience: members, workspaceId: null, responders: ['甲', '乙', '丙'] }
    const messages = [
      personMsg('p0', { mentions: ['甲'], plan }),
      agentMsg('m1', '甲', 'p0', 0, 'completed', { text: '做好了，@乙 接手。', mentions: ['乙'] }),
    ]
    const after = (isLocalMember: (id: string) => boolean, given = messages) =>
      roomStepAfter(roomOf(given, members), 'm1', { isLocalMember })
    expect(after(() => true)).toMatchObject({ kind: 'wake', targets: [{ agentId: '乙' }] })
    // Gone from this computer since then.
    expect(after(id => id !== '乙')).toEqual({ kind: 'stop', reason: 'next-unavailable', nextAgentIds: ['乙'] })
    // A decision that is only recorded leaves the arrangement as it is.
    const decision: AgentRoomPlan = { mode: 'decision', audience: members, workspaceId: null, responders: [] }
    const decided = [...messages, personMsg('p1', { replyToId: 'm1', plan: decision })]
    expect(after(() => true, decided)).toMatchObject({ kind: 'wake', targets: [{ agentId: '乙' }] })
    // What the person says next replaces what they had arranged.
    const asked = [...messages, personMsg('p1', { mentions: ['乙'] }), agentMsg('m2', '乙', 'p1', 0, 'running')]
    expect(after(() => true, asked)).toEqual({ kind: 'stop', reason: 'superseded', nextAgentIds: ['乙'] })
  })

  it('stops only the task that ran out, and one batch never goes on twice', () => {
    const messages = [
      personMsg('p0', { mentions: ['甲', '乙'] }),
      agentMsg('m1', '甲', 'p0', 0, 'completed'),
      agentMsg('m2', '乙', 'p0', 0, 'completed'),
    ]
    expect(roomBatchWentOn(messages, messages[2]!, [])).toBe(false)
    expect(roomBatchWentOn(messages, messages[2]!, ['m1'])).toBe(true)
    messages.push(agentMsg('g1', '甲', 'm2', 0, 'completed'))
    expect(roomBatchWentOn(messages, messages[1]!, [])).toBe(true)
    const wentOnAfter = (members?: string[], ...more: AgentRoomMessage[]) => {
      const all = [...messages, ...more]
      return roomBatchWentOn(
        all,
        all.at(-1)!,
        [],
        members?.map(agentId => ({ agentId })),
      )
    }
    expect(wentOnAfter(undefined, agentMsg('m3', '乙', 'p0', 0, 'completed'))).toBe(false)
    // Attempts that came to nothing leave it as it was: one that was stopped, and one of somebody who left since.
    const failed = agentMsg('m3', '乙', 'p0', 0, 'failed')
    expect(wentOnAfter(undefined, failed)).toBe(false)
    expect(wentOnAfter(undefined, failed, agentMsg('m4', '乙', 'p0', 0, 'cancelled'))).toBe(true)
    expect(wentOnAfter(['甲'], failed)).toBe(true)
  })
})

describe('who takes a result over', () => {
  it('is the first one named, also when that member had to begin later', () => {
    const messages = [
      personMsg('p0', { mentions: ['评审', '架构', '设计'] }),
      agentMsg('m1', '架构', 'p0', 0),
      agentMsg('m2', '设计', 'p0', 0),
      agentMsg('m3', '评审', 'p0', 0),
    ]
    expect(nextRoomStep(messages, 'm3')).toMatchObject({ reason: 'gather', targets: [{ agentId: '评审', relayDepth: 0 }] })
    // The next one named when the first has left or answers from another computer.
    expect(nextRoomStep(messages, 'm3', { members: ['架构', '设计'] })).toMatchObject({ targets: [{ agentId: '架构', relayDepth: 0 }] })
    expect(nextRoomStep(messages, 'm3', { isLocalMember: id => id === '设计' })).toMatchObject({
      targets: [{ agentId: '设计', relayDepth: 0 }],
    })
    expect(nextRoomStep(messages, 'm3', { isLocalMember: () => false })).toEqual({ kind: 'stop', reason: 'no-local-gatherer' })
  })

  it('is whoever still waits above when a member that was asked has nothing to add', () => {
    const quiet = { text: '[[LATCH_NO_REPLY]]' }
    const nested = [
      personMsg('p0', { mentions: ['甲'] }),
      agentMsg('m1', '甲', 'p0', 0, 'completed', { mentions: ['乙'] }),
      agentMsg('m2', '乙', 'm1', 1, 'completed', { mentions: ['丙'] }),
      agentMsg('m3', '丙', 'm2', 2, 'completed', quiet),
    ]
    expect(nextRoomStep(nested, 'm3')).toEqual({
      kind: 'wake',
      reason: 'return',
      targets: [{ agentId: '甲', relayDepth: 0 }],
      triggerMessageId: 'm3',
    })
    expect(roomTakenOver(nested, { triggerMessageId: 'm3', relayDepth: 0 }).map(m => m.id)).toEqual(['m2'])
    // 乙 heard back and says no more: 甲 still learns that it is finished.
    nested[3] = agentMsg('m3', '丙', 'm2', 2)
    nested.push(agentMsg('m4', '乙', 'm3', 1, 'completed', quiet))
    expect(nextRoomStep(nested, 'm4')).toMatchObject({ reason: 'return', targets: [{ agentId: '甲', relayDepth: 0 }] })
    expect(nextRoomStep(nested.slice(0, 2).concat(agentMsg('m2', '乙', 'm1', 1, 'completed', quiet)), 'm2')).toEqual({
      kind: 'done',
      responderIds: ['乙'],
    })
  })

  it('asks nobody else for work once the member who wanted it has left', () => {
    const messages = [
      personMsg('p0', { mentions: ['甲'] }),
      agentMsg('m1', '甲', 'p0', 0, 'completed', { mentions: ['乙'] }),
      agentMsg('m2', '乙', 'm1', 1, 'completed', { mentions: ['丙'] }),
    ]
    expect(nextRoomStep(messages, 'm2', { members: ['乙', '丙'] })).toEqual({ kind: 'stop', reason: 'caller-left', callerAgentId: '甲' })
  })

  it('goes on after a failed member answered again, although the person said something in between', () => {
    const messages = [
      personMsg('p0', { mentions: ['甲', '乙'] }),
      agentMsg('m1', '甲', 'p0', 0),
      agentMsg('m2', '乙', 'p0', 0, 'failed'),
      personMsg('p1'),
    ]
    expect(nextRoomStep(messages, 'm2')).toEqual({ kind: 'stop', reason: 'failed', failedAgentIds: ['乙'] })
    messages.push(agentMsg('m3', '乙', 'p0', 0))
    expect(nextRoomStep(messages, 'm3')).toMatchObject({ kind: 'wake', reason: 'gather', targets: [{ agentId: '甲', relayDepth: 0 }] })
  })

  it('tells the latest task from an earlier one still under way beside it', () => {
    const messages = [
      personMsg('p0', { mentions: ['甲'] }),
      agentMsg('m1', '甲', 'p0', 0, 'running'),
      personMsg('p1', { mentions: ['乙'] }),
      agentMsg('m2', '乙', 'p1', 0, 'running'),
      personMsg('p2', { plan: { mode: 'decision', audience: ['甲', '乙'], workspaceId: null, responders: [] } }),
    ]
    expect(isLatestRoomTask(messages, messages[1]!)).toBe(false)
    expect(isLatestRoomTask(messages, messages[3]!)).toBe(true)
  })
})

describe('members on another computer', () => {
  const remote = (status: string, over: object = {}): AgentRoomMessage => {
    const base = agentMsg('m1', '远端', 'p0', 0, 'completed', { remote: true })
    return { ...base, at: AT, remote: { ...base.remote!, status: status as never }, ...over }
  }
  const step = (message: AgentRoomMessage, nowMs = Date.parse(AT) + 1000, options: object = {}) =>
    nextRoomStep([personMsg('p0', { mentions: ['远端', '架构'] }), message, agentMsg('m2', '架构', 'p0', 0)], 'm2', { nowMs, ...options })
  const LATER = Date.parse(AT) + REMOTE_WAIT_MS

  it('are waited for until they answer, or for ten minutes while they cannot be reached', () => {
    for (const status of ['prepared', 'unknown', 'running', 'waiting-approval', 'offline']) {
      expect(step(remote(status)), status).toEqual({ kind: 'wait', waitingAgentIds: ['远端'] })
    }
    expect(step(remote('running'), LATER)).toMatchObject({ kind: 'wait' })
    // Nothing says yet that it got there: sent, not reached, or lost on the way.
    for (const status of ['prepared', 'offline', 'unknown']) {
      expect(step(remote(status), LATER - 1), status).toMatchObject({ kind: 'wait' })
      expect(step(remote(status), LATER), status).toEqual({ kind: 'stop', reason: 'failed', failedAgentIds: ['远端'] })
    }
    expect(step(remote('interrupted'))).toMatchObject({ kind: 'stop', reason: 'failed' })
    expect(step(remote('completed'))).toMatchObject({ kind: 'wake', reason: 'gather', targets: [{ agentId: '架构' }] })
  })

  it('have not answered while the text of a finished reply is still on its way', () => {
    const pending = remote('completed', { replySyncPending: true, durationMs: 60_000 })
    expect(step(pending)).toMatchObject({ kind: 'wait' })
    expect(step(pending, LATER)).toMatchObject({ kind: 'wait' })
    expect(step(pending, LATER + 60_000)).toMatchObject({ kind: 'wake' })
    expect(remoteWaitEnd(pending)).toBe(LATER + 60_000)
    for (const status of ['prepared', 'offline', 'unknown']) expect(remoteWaitEnd(remote(status)), status).toBe(LATER)
    for (const status of ['running', 'waiting-approval', 'completed', 'failed']) {
      expect(remoteWaitEnd(remote(status)), status).toBeUndefined()
    }
  })

  it('are not waited for when their replies stay on their own computer', () => {
    const alone = { kind: 'done', responderIds: ['架构'] }
    expect(step(remote('running'), undefined, { syncRemoteReplies: false })).toEqual(alone)
    expect(step(remote('running', { remoteDispatch: { syncReply: false } }))).toEqual(alone)
  })
})

describe('what a turn may be shown', () => {
  const plan: AgentRoomPlan = { mode: 'single', audience: ['甲', '乙'], workspaceId: null, responders: ['甲'] }
  const excerpt = personMsg('p0', { plan: { ...plan, excerptOnly: true } })

  it('stays an excerpt when somebody quotes the answer without arranging anything', () => {
    const messages = [
      excerpt,
      agentMsg('m1', '甲', 'p0', 0),
      personMsg('p1', { replyToId: 'm1' }),
      agentMsg('m2', '甲', 'p1', 0),
      personMsg('p2', { replyToId: 'm2', mentions: ['乙'] }),
      agentMsg('m3', '乙', 'p2', 0, 'completed', { mentions: ['甲'] }),
      agentMsg('m4', '甲', 'm3', 1),
    ]
    for (const id of ['p1', 'p2', 'm3', 'm4']) expect(roomTurnScope(messages, id), id).toEqual({ reviewed: false, excerptOnly: true })
    expect(roomTurnScope(messages, 'p0')).toEqual({ reviewed: true, excerptOnly: true })
  })

  it('is everything again for a new message, and never for one whose origin is gone', () => {
    const messages = [excerpt, agentMsg('m1', '甲', 'p0', 0), personMsg('p1', { mentions: ['乙'] }), agentMsg('m2', '乙', 'p1', 0)]
    expect(roomTurnScope(messages, 'p1')).toEqual({ reviewed: false, excerptOnly: false })
    messages.push(personMsg('p2', { replyToId: 'm2' }))
    expect(roomTurnScope(messages, 'p2')).toEqual({ reviewed: false, excerptOnly: false })
    messages.push(personMsg('p3', { replyToId: 'gone' }))
    expect(roomTurnScope(messages, 'p3')).toEqual({ reviewed: false, excerptOnly: true })
    // An arrangement of its own says itself what it shares.
    messages.push(personMsg('p4', { replyToId: 'm1', plan }))
    expect(roomTurnScope(messages, 'p4')).toEqual({ reviewed: true, excerptOnly: false })
  })
})
