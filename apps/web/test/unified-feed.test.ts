import { describe, expect, it } from 'vitest'
import type { AgentRoomSummary, AppSnapshot, CustomAgentSummary, TaskSummary } from '@latch-code/protocol'
import { topicOwner } from '../src/agents/chat.ts'
import { agentActivity, agentCalendar, agentLiveWord } from '../src/agents/model.ts'
import { currentLocale, setLocale } from '../src/core/i18n.ts'
import { rosterRows, type RosterRow } from '../src/agents/roster.ts'
import {
  activeChatReplyAt,
  buildUnifiedChats,
  formatImTime,
  orderPinnedItems,
  reconcileOptimisticPins,
  serverPinsMap,
  unifiedPinsFoldSummary,
  type UnifiedChatItem,
} from '../src/agents/unifiedFeed.ts'
import { computePinDisplayColumns, computePinGridColumns } from '../src/agents/UnifiedPinnedGrid.tsx'

function makeAgentSummary(id: string, name: string, extra: Partial<CustomAgentSummary> = {}): CustomAgentSummary {
  return {
    id,
    name,
    description: `${name}做的事`,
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

    expect(formatImTime(today, now)).toBe('09:05')
    expect(formatImTime(new Date(2026, 11, 18, 0, 3).toISOString(), now)).toBe('00:03')
    expect(formatImTime('invalid', now)).toBe('')
    expect(formatImTime(yesterday, now)).toBe('昨天')
    expect(formatImTime(older, now)).toMatch(/11\/3|11月3日/u)
    expect(formatImTime(undefined, now)).toBe('')
  })

  it('shares the weekday with the overview, including across local midnight and daylight-saving changes', () => {
    const language = currentLocale()
    const now = new Date(2026, 2, 9, 0, 1).getTime()
    const previous = new Date(2026, 2, 8, 23, 59).toISOString()
    const friday = new Date(2026, 2, 6, 10, 15).toISOString()
    try {
      setLocale('zh-CN')
      expect(agentCalendar(now)).toBe('3月9日周一')
      expect(formatImTime(previous, now)).toBe('昨天')
      expect(formatImTime(friday, now)).toBe('周五')
      setLocale('en')
      expect(agentCalendar(now)).toBe('Mon, Mar 9')
      expect(formatImTime(previous, now)).toBe('Yesterday')
      expect(formatImTime(friday, now)).toBe('Fri')
      expect(formatImTime(new Date(now).toISOString(), now)).toBe('00:01')
    } finally {
      setLocale(language)
    }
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
    expect(activeChatReplyAt({ ...snapshot, customAgents: [] }, [r1], 'agent:agt_a')).toBeUndefined()
    expect(activeChatReplyAt(snapshot, [r1], 'room:rm_1')).toBe('2026-12-19T03:00:00.000Z')
    expect(activeChatReplyAt(snapshot, [r1], undefined)).toBeUndefined()
  })

  it('never leaks roomOf/reviewOf sessions or empty 1:1 slots into an Agent row timestamp, status, or feed order', () => {
    const doc = makeAgentSummary('agt_doc', '文档助手', { description: 'latch（main 分支）的只读文档助手' })
    const rev = makeAgentSummary('agt_rev', '专业 Reviewer')
    const room = makeRoom('rm_test', '测试', {
      memberIds: ['agt_doc', 'agt_rev'],
      activeSpeakers: [
        {
          agentId: 'agt_doc',
          sessionId: 'room_sess_doc',
          messageId: 'rmsg_live',
          startedAt: '2026-12-19T14:52:00.000Z',
          activity: '正在回复…',
        },
      ],
      lastMessage: {
        id: 'rmsg_user',
        at: '2026-12-19T14:52:00.000Z',
        authorKind: 'person',
        preview: '@文档助手 帮我看下这个文档',
      },
    })
    const roomBackingTask = {
      id: 'room_sess_doc',
      title: '测试 · 文档助手',
      status: 'running',
      harnessId: 'standard',
      updatedAt: '2026-12-19T14:52:00.000Z',
      live: { runId: 'r1', activity: 'command', since: '2026-12-19T14:52:00.000Z', lastEventAt: '2026-12-19T14:52:00.000Z' },
      // Even if a legacy/malformed room backing task carries `agent`, it must stay isolated from 1:1 DM state.
      agent: { customAgentId: 'agt_doc' },
      roomOf: { roomId: 'rm_test', agentId: 'agt_doc' },
    } as TaskSummary
    const reviewBackingTask = {
      id: 'review_sess_doc',
      title: '审查 · 会话',
      status: 'running',
      harnessId: 'standard',
      updatedAt: '2026-12-19T14:51:00.000Z',
      agent: { customAgentId: 'agt_doc' },
      reviewOf: { reviewId: 'rev_1', sourceSessionId: 'code_1' },
    } as TaskSummary
    const scheduledTask = {
      id: 'sched_sess_doc',
      title: '每日巡检',
      status: 'idle',
      harnessId: 'standard',
      updatedAt: '2026-12-19T14:50:00.000Z',
      automationId: 'auto_1',
      agent: { customAgentId: 'agt_doc' },
    } as TaskSummary
    const revDmTask = {
      id: 'dm_rev',
      title: '专业 Reviewer',
      status: 'idle',
      harnessId: 'standard',
      updatedAt: '2026-12-19T10:00:00.000Z',
      agent: { customAgentId: 'agt_rev' },
    } as TaskSummary

    const snapshot = {
      customAgents: [doc, rev],
      tasks: [roomBackingTask, reviewBackingTask, scheduledTask, revDmTask],
      approvals: [],
      agentChats: {
        agt_doc: { state: 'empty' },
        agt_rev: {
          state: 'ready',
          sessionId: 'dm_rev',
          lastMessage: { at: '2026-12-19T10:00:00.000Z', role: 'assistant', preview: '这是上午的评审结论' },
        },
      },
      agentRooms: [room],
    } as unknown as AppSnapshot

    // Hidden roomOf / reviewOf backing tasks never map to a 1:1 Agent topic owner or live face state.
    expect(topicOwner(roomBackingTask)).toBeUndefined()
    expect(topicOwner(reviewBackingTask)).toBeUndefined()
    expect(agentActivity(snapshot, doc)).toBe('idle')
    expect(agentLiveWord(snapshot, doc.id)).toBeUndefined()

    const rows = rosterRows(snapshot)
    const docRow = rows.find(r => r.id === 'agt_doc')!
    expect(docRow.state).toBe('idle')
    expect(docRow.topics.map(t => t.id)).toEqual(['sched_sess_doc'])

    const { feed } = buildUnifiedChats({
      snapshot,
      rows,
      rooms: [room],
      frozen: false,
      optimisticPins: {},
      seenMap: {},
      seenBaseline: '2026-12-19T00:00:00.000Z',
    })

    // Room updates to 14:52 and rises to the top; empty 1:1 DM for 文档助手 keeps NO timestamp, stays idle, and stays below rev!
    expect(feed.map(item => item.key)).toEqual(['room:rm_test', 'agent:agt_rev', 'agent:agt_doc'])
    const docItem = feed.find(item => item.key === 'agent:agt_doc')!
    expect(docItem.state).toBe('idle')
    expect(docItem.activityAt).toBeUndefined()
    expect(docItem.unread).toBe(false)
    expect(docItem.previewText).toBe('latch（main 分支）的只读文档助手')
    const roomItem = feed.find(item => item.key === 'room:rm_test')!
    expect(roomItem.state).toBe('running')
    expect(roomItem.activityAt).toBe('2026-12-19T14:52:00.000Z')
  })

  it('summarizes collapsed pinned dock urgency in waiting > failed > running > unread order and respects frozen state', () => {
    const base = (key: string, patch: Partial<UnifiedChatItem>): UnifiedChatItem => ({
      kind: 'agent',
      key,
      id: key,
      title: key,
      state: 'idle',
      previewText: '',
      unread: false,
      lastReplyFromOther: false,
      baseOrder: 0,
      ...patch,
    })

    expect(unifiedPinsFoldSummary([], false)).toBeUndefined()
    expect(unifiedPinsFoldSummary([base('a', {})], false)).toBeUndefined()

    const mixed = [
      base('a', { state: 'waiting' }),
      base('b', { state: 'failed' }),
      base('c', { state: 'running' }),
      base('d', { unread: true }),
    ]
    expect(unifiedPinsFoldSummary(mixed, false)).toEqual({
      mark: 'waiting',
      words: '1 个对话需要你 · 1 个失败 · 1 个运行中 · 1 个有新内容',
    })
    // When disconnected/frozen, live states pause so only settled unread badges stay visible.
    expect(unifiedPinsFoldSummary(mixed, true)).toEqual({
      mark: 'unread',
      words: '1 个有新内容',
    })
    expect(unifiedPinsFoldSummary([base('a', { state: 'running' })], true)).toBeUndefined()
  })

  it('excludes deleted agents from room collages, ignores optimistic pins on gone rows, and evicts pins for deleted entities', () => {
    const liveA = makeAgentSummary('agt_live', '存活助手')
    const room = makeRoom('rm_mix', '协作房', { memberIds: ['agt_deleted', 'agt_live'] })
    const goneRow: RosterRow = {
      id: 'agt_deleted',
      name: '已删除的 Agent',
      duty: '',
      avatar: 'unknown',
      gone: true,
      state: 'idle',
      topics: [],
    }
    const snapshot = {
      customAgents: [liveA],
      agentChats: {},
      agentRooms: [room],
    } as unknown as AppSnapshot

    const { pinned, feed } = buildUnifiedChats({
      snapshot,
      rows: [goneRow],
      rooms: [room],
      frozen: false,
      optimisticPins: { 'agent:agt_deleted': '2026-12-20T00:00:00.000Z' },
      seenMap: {},
      seenBaseline: '2026-12-19T00:00:00.000Z',
    })

    // Gone rows never render as pinned even with a lingering optimistic pin override.
    expect(pinned).toEqual([])
    expect(feed.map(item => item.key)).toEqual(['room:rm_mix'])
    // Room 2x2 collage omits deleted member IDs when snapshot.customAgents is known.
    const roomItem = feed.find(item => item.key === 'room:rm_mix')!
    expect(roomItem.memberAvatars).toEqual([liveA.avatar])

    // reconcileOptimisticPins immediately drops both settled and unsettled entries whose entity was deleted.
    const entries = {
      'agent:agt_deleted': { value: '2026-12-20T00:00:00.000Z', settled: false, seq: 1 },
      'agent:agt_live': { value: '2026-12-20T00:00:01.000Z', settled: false, seq: 1 },
    }
    const pruned = reconcileOptimisticPins(entries, {}, new Set(['agent:agt_live', 'room:rm_mix']))
    expect(Object.keys(pruned)).toEqual(['agent:agt_live'])
  })

  it('orders pinned items by custom drag order while appending newly pinned items in pinnedAt order', () => {
    const pinned = [{ key: 'agent:a' }, { key: 'room:r1' }, { key: 'agent:b' }, { key: 'agent:c' }]
    expect(orderPinnedItems(pinned, ['agent:b', 'agent:gone', 'room:r1']).map(i => i.key)).toEqual([
      'agent:b',
      'room:r1',
      'agent:a',
      'agent:c',
    ])
    expect(orderPinnedItems(pinned, []).map(i => i.key)).toEqual(['agent:a', 'room:r1', 'agent:b', 'agent:c'])
  })

  it('scales pinned grid column count with container width while avoiding empty cramped tracks for small pin sets', () => {
    expect(computePinGridColumns(204)).toBe(3)
    expect(computePinGridColumns(248)).toBe(4)
    expect(computePinGridColumns(304)).toBe(5)
    expect(computePinGridColumns(364)).toBe(6)
    expect(computePinGridColumns(640)).toBe(8)
    // With 3 pinned items, widening the sidebar keeps 3 balanced readable columns instead of jumping to 6 narrow slots.
    expect(computePinDisplayColumns(204, 3)).toBe(3)
    expect(computePinDisplayColumns(264, 3)).toBe(3)
    expect(computePinDisplayColumns(380, 3)).toBe(3)
    // With 6 pinned items, widening reveals 4 -> 5 -> 6 columns smoothly.
    expect(computePinDisplayColumns(248, 6)).toBe(4)
    expect(computePinDisplayColumns(304, 6)).toBe(5)
    expect(computePinDisplayColumns(364, 6)).toBe(6)
  })
})
