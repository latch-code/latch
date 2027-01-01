import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { AgentRoomMessage } from '@latch-code/protocol'
import { planRoomFolds, reuseRoomFolds, roomRows, type RoomFold } from '../src/agents/rooms/roomFold.ts'
import { groupRoomTimeline } from '../src/agents/rooms/roomsModel.ts'

const { cases } = JSON.parse(readFileSync(new URL('../../../packages/testkit/vectors/room-fold-v1.json', import.meta.url), 'utf8')) as {
  cases: Array<{ name: string; messages: AgentRoomMessage[]; folds: RoomFold[]; hidden: string[] }>
}

const at = (second: number) => new Date(Date.UTC(2026, 11, 20, 10, 0, second)).toISOString()
const person = (id: string, second: number): AgentRoomMessage => ({
  id,
  at: at(second),
  author: { kind: 'person', deviceId: 'dev' },
  text: id,
})
const member = (
  id: string,
  agentId: string,
  trigger: string,
  relayDepth: number,
  more: Partial<AgentRoomMessage> = {},
): AgentRoomMessage => ({
  id,
  at: at(relayDepth + 1),
  author: { kind: 'agent', agentId, harnessId: 'h', sessionId: `s_${agentId}` },
  text: id,
  status: 'completed',
  triggerMessageId: trigger,
  relayDepth,
  ...more,
})
const show = (messages: AgentRoomMessage[], opened: string[] = []) =>
  roomRows(groupRoomTimeline(messages), planRoomFolds(messages), new Set(opened))
const names = (messages: AgentRoomMessage[], opened: string[] = []) => show(messages, opened).rows.map(row => row.key)

describe('planRoomFolds', () => {
  it.each(cases)('$name', ({ messages, folds, hidden }) => {
    expect(planRoomFolds(messages)).toEqual({ folds, hidden })
  })

  it('gives back the same plan while an answer streams, and the same fold while another round changes', () => {
    const first = [person('p1', 0), member('a1', 'a', 'p1', 0), member('b1', 'b', 'a1', 1), person('p2', 5)]
    const plan = planRoomFolds(first)
    const streaming = [...first, member('c1', 'c', 'p2', 0, { status: 'running', text: 'c' })]
    expect(reuseRoomFolds(plan, planRoomFolds(streaming))).toBe(plan)
    const later = [...first, member('c1', 'c', 'p2', 0), member('d1', 'd', 'c1', 1)]
    const next = reuseRoomFolds(plan, planRoomFolds(later))
    expect(next).not.toBe(plan)
    expect(next.folds.map(({ round }) => round)).toEqual(['p1', 'p2'])
    expect(next.folds[0]).toBe(plan.folds[0])
  })
})

describe('roomRows', () => {
  const round = [person('p1', 0), member('a1', 'a', 'p1', 0), member('b1', 'b', 'a1', 1), member('b2', 'b', 'b1', 2)]

  it('leaves the steps out behind one row, and puts each back at its own place when the round is open', () => {
    expect(names(round)).toEqual(['p1', 'fold:p1', 'b2'])
    expect([...show(round).leftOut.keys()]).toEqual(['a1', 'b1'])
    const open = show(round, ['a1'])
    expect(open.rows.map(row => [row.key, row.kind === 'message' && row.step])).toEqual([
      ['p1', false],
      ['fold:p1', false],
      ['a1', true],
      ['b1', true],
      ['b2', false],
    ])
    expect(open.leftOut.size).toBe(0)
  })

  it('starts a new group after the row, and groups again once the step before the answer is back', () => {
    const grouped = (opened: string[]) =>
      show(round, opened).rows.flatMap(row => (row.kind === 'message' && row.key === 'b2' ? [row.grouped] : []))
    expect(grouped([])).toEqual([false])
    expect(grouped(['a1'])).toEqual([true])
  })

  it('keeps a round open when an older page names the message it began with', () => {
    const cut = round.slice(1)
    expect(names(cut, ['a1'])).toEqual(['fold:head', 'a1', 'b1', 'b2'])
    expect(names(round, ['a1'])).toEqual(['p1', 'fold:p1', 'a1', 'b1', 'b2'])
  })

  it('folds a dispatch card only when every member in it is folded', () => {
    const together = { dispatchGroupId: 'g' }
    const both = [person('p1', 0), member('a1', 'a', 'p1', 0, together), member('b1', 'b', 'p1', 0, together), member('c1', 'c', 'a1', 1)]
    expect(names(both)).toEqual(['p1', 'fold:p1', 'c1'])
    expect(show(both).leftOut.has('dispatch:g')).toBe(true)
    expect(names(both, ['a1'])).toEqual(['p1', 'fold:p1', 'dispatch:g', 'a1', 'b1', 'c1'])
    const waiting = [both[0]!, both[1]!, member('b1', 'b', 'p1', 0, { ...together, status: 'running', text: '' }), both[3]!]
    expect(names(waiting)).toEqual(['p1', 'dispatch:g', 'fold:p1', 'c1'])
  })

  it('does not draw a stop line whose next step has begun', () => {
    const stop: AgentRoomMessage = {
      id: 's1',
      at: at(3),
      author: { kind: 'system' },
      letter: 'handoff',
      text: 'stopped',
      triggerMessageId: 'a1',
    }
    const stopped = [person('p1', 0), member('a1', 'a', 'p1', 0), stop]
    expect(names(stopped)).toEqual(['p1', 'a1', 's1'])
    expect(names([...stopped, member('b1', 'b', 'a1', 1, { status: 'running', text: '' })])).toEqual(['p1', 'a1', 'b1'])
  })
})
