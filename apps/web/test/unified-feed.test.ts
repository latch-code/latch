import { describe, expect, it } from 'vitest'
import type { AgentRoomSummary, AppSnapshot, CustomAgentSummary } from '@latch-code/protocol'
import { activeChatReplyAt, buildUnifiedChats, formatImTime, reconcileOptimisticPins, serverPinsMap } from '../src/agents/unifiedFeed.ts'
import type { RosterRow } from '../src/agents/roster.ts'

function makeAgentSummary(id: string, name: string, extra: Partial<CustomAgentSummary> = {}): CustomAgentSummary {
  return {
    id,
    name,
    description: `${name}的职责`,
    harnessId: 'standard',
    mode: 'agent',
    avatar: { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'pine', icon: 'cat', tone: 'spark' },
    revision: 3,
    skillCount: 0,
    memoryCount: 0,
    sessionCount: 0,
    available: true,
    canAutomate: false,
    ...extra,
  }
}

function makeRosterRow(agent: CustomAgentSummary, extra: Partial<RosterRow> = {}): RosterRow {
  return {
    id: agent.id,
    name: agent.name,
    avatar: agent.avatar,
    duty: agent.description,
    state: 'idle',
    topics: [],
    gone: false,
    ...extra,
  }
}

function makeRoom(id: string, title: string, extra: Partial<AgentRoomSummary> = {}): AgentRoomSummary {
  return {
    id,
    title,
    memberIds: ['agt_a', 'agt_b'],
    autoRelay: true,
    relayLimit: 6,
    consecutiveBotTurns: 0,
    messageCount: 1,
    revision: 2,
    liveRevision: 0,
    createdAt: '2026-12-18T10:00:00.000Z',
    updatedAt: '2026-12-18T10:00:00.000Z',
    ...extra,
  }
}

describe('unified IM pinned grid & real-IM recent-reply feed', () => {
  it('merges pinned Agents and Rooms by pinnedAt ascending while ordering the feed strictly by latest reply descending', () => {
    const a1 = makeAgentSummary('agt_a', '奶猫研究官', { pinnedAt: '2026-12-18T08:00:00.000Z' })
    const a2 = makeAgentSummary('agt_b', '小满编码')
    const r1 = makeRoom('rm_1', '架构联调室', {
      pinnedAt: '2026-12-18T09:00:00.000Z',
      updatedAt: '2026-12-18T12:00:00.000Z', // e.g. renamed later, should NOT override lastMessage.at!
      lastMessage: {
        id: 'rmsg_1',
        at: '2026-12-18T10:30:00.000Z',
        authorKind: 'agent',
        authorAgentId: 'agt_a',
        authorName: '奶猫研究官',
        preview: '方案文档已经整理完毕',
      },
    })
    const snapshot = {
      customAgents: [a1, a2],
      agentChats: {
        agt_a: {
          state: 'ready',
          sessionId: 'sess_a',
          lastMessage: { at: '2026-12-18T10:15:00.000Z', role: 'assistant', preview: '这是 10:15 的调研结论' },
        },
        agt_b: {
          state: 'ready',
          sessionId: 'sess_b',
          lastMessage: { at: '2026-12-18T11:05:00.000Z', role: 'assistant', preview: '刚修完并发单测，已全部通过' },
        },
      },
    } as unknown as AppSnapshot

    const { pinned, feed } = buildUnifiedChats({
      snapshot,
      rows: [makeRosterRow(a1), makeRosterRow(a2)],
      rooms: [r1],
      frozen: false,
      optimisticPins: {},
      seenMap: {},
      seenBaseline: '2026-12-18T10:00:00.000Z',
      activeKey: 'agent:agt_b',
    })

    // Pinned bar mixes Agent + Room in pinnedAt ascending order.
    expect(pinned.map(item => item.key)).toEqual(['agent:agt_a', 'room:rm_1'])

    // Unified IM feed orders by real message time desc: agt_b (11:05) > rm_1 (10:30, NOT 12:00 updatedAt) > agt_a (10:15).
    expect(feed.map(item => item.key)).toEqual(['agent:agt_b', 'room:rm_1', 'agent:agt_a'])

    // Active chat (agt_b) clears unread immediately; other chats with agent replies after baseline show unread.
    expect(feed.find(i => i.key === 'agent:agt_b')?.unread).toBe(false)
    expect(feed.find(i => i.key === 'room:rm_1')?.unread).toBe(true)
    expect(feed.find(i => i.key === 'room:rm_1')?.previewPrefix).toBe('奶猫研究官')
    expect(feed.find(i => i.key === 'room:rm_1')?.previewText).toBe('方案文档已经整理完毕')
    expect(feed.find(i => i.key === 'agent:agt_a')?.unread).toBe(true)
  })

  it('applies optimistic pin/unpin instantly and clears unread once seen timestamp catches up', () => {
    const a1 = makeAgentSummary('agt_a', '小满')
    const r1 = makeRoom('rm_1', '评审室', {
      pinnedAt: '2026-12-18T08:00:00.000Z',
      lastMessage: {
        id: 'rmsg_2',
        at: '2026-12-18T11:00:00.000Z',
        authorKind: 'person',
        preview: '请大家看一下这个改动',
      },
    })
    const snapshot = {
      customAgents: [a1],
      agentChats: {
        agt_a: {
          state: 'ready',
          sessionId: 'sess_a',
          lastMessage: { at: '2026-12-18T10:50:00.000Z', role: 'assistant', preview: '已完成检查' },
        },
      },
    } as unknown as AppSnapshot

    const { pinned, feed } = buildUnifiedChats({
      snapshot,
      rows: [makeRosterRow(a1)],
      rooms: [r1],
      frozen: false,
      optimisticPins: {
        'agent:agt_a': '2026-12-18T11:10:00.000Z',
        'room:rm_1': null,
      },
      seenMap: { 'agent:agt_a': '2026-12-18T10:50:00.000Z' },
      seenBaseline: '2026-12-18T10:00:00.000Z',
    })

    // Optimistic pin promoted agt_a and removed rm_1 immediately.
    expect(pinned.map(i => i.key)).toEqual(['agent:agt_a'])
    // Person-authored room message is never marked unread, and seen agent reply clears unread.
    expect(feed.find(i => i.key === 'room:rm_1')?.unread).toBe(false)
    expect(feed.find(i => i.key === 'room:rm_1')?.previewPrefix).toBe('你')
    expect(feed.find(i => i.key === 'agent:agt_a')?.unread).toBe(false)
  })

  it('formats IM timestamps into HH:mm today, 昨天 yesterday, and M/D for older dates', () => {
    const now = new Date(2026, 11, 18, 21, 30, 0).getTime()
    const today = new Date(2026, 11, 18, 9, 5, 0).toISOString()
    const yesterday = new Date(2026, 11, 17, 18, 0, 0).toISOString()
    const older = new Date(2026, 10, 3, 12, 0, 0).toISOString()

    expect(formatImTime(today, now)).toMatch(/^09:05$/u)
    expect(formatImTime(yesterday, now)).toBe('昨天')
    expect(formatImTime(older, now)).toMatch(/11\/3|11月3日/u)
    expect(formatImTime(undefined, now)).toBe('')
  })

  it('keeps settled optimistic pins alive until the Host snapshot matches, eliminating pin/unpin flicker', () => {
    const entries = {
      'room:rm_1': { value: '2026-12-19T12:00:00.000Z', settled: true, seq: 1 },
      'agent:agt_a': { value: null, settled: true, seq: 2 },
      'agent:agt_b': { value: '2026-12-19T12:00:01.000Z', settled: false, seq: 1 },
    }

    // Stale snapshot (before refresh/SSE catches up): NOTHING is evicted, so the UI never flickers!
    const staleServer = { 'agent:agt_a': '2026-12-18T08:00:00.000Z' }
    expect(reconcileOptimisticPins(entries, staleServer)).toBe(entries)

    // Partial catch-up: rm_1 now pinned on server, agt_a still stale, agt_b still in-flight.
    const partialServer = { 'room:rm_1': '2026-12-19T12:00:00.000Z', 'agent:agt_a': '2026-12-18T08:00:00.000Z' }
    const afterPartial = reconcileOptimisticPins(entries, partialServer)
    expect(Object.keys(afterPartial)).toEqual(['agent:agt_a', 'agent:agt_b'])

    // Full catch-up for settled entries: rm_1 pinned and agt_a unpinned; in-flight agt_b stays intact.
    const fullServer = { 'room:rm_1': '2026-12-19T12:00:00.000Z' }
    const afterFull = reconcileOptimisticPins(afterPartial, fullServer)
    expect(Object.keys(afterFull)).toEqual(['agent:agt_b'])
  })

  it('extracts activeChatReplyAt and serverPinsMap in O(1) without running a second feed build', () => {
    const a1 = makeAgentSummary('agt_a', '奶猫研究官', { pinnedAt: '2026-12-19T01:00:00.000Z' })
    const r1 = makeRoom('rm_1', '测试', {
      pinnedAt: '2026-12-19T02:00:00.000Z',
      lastMessage: { id: 'rmsg_1', at: '2026-12-19T03:00:00.000Z', authorKind: 'agent', authorName: '奶猫研究官', preview: 'ok' },
    })
    const snapshot = {
      customAgents: [a1],
      agentChats: {
        agt_a: { state: 'ready', sessionId: 's1', lastMessage: { at: '2026-12-19T04:00:00.000Z', role: 'assistant', preview: 'hi' } },
      },
    } as unknown as AppSnapshot

    expect(serverPinsMap(snapshot, [r1])).toEqual({
      'agent:agt_a': '2026-12-19T01:00:00.000Z',
      'room:rm_1': '2026-12-19T02:00:00.000Z',
    })
    expect(activeChatReplyAt(snapshot, [r1], 'agent:agt_a')).toBe('2026-12-19T04:00:00.000Z')
    expect(activeChatReplyAt(snapshot, [r1], 'room:rm_1')).toBe('2026-12-19T03:00:00.000Z')
    expect(activeChatReplyAt(snapshot, [r1], undefined)).toBeUndefined()
  })
})
