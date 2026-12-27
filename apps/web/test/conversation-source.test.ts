import { afterEach, describe, expect, it } from 'vitest'
import type { AppSnapshot, LarkConversationPreview, TaskSummary } from '@latch-code/protocol'
import { decidedLine, deciderControl, sourceChip, sourceChipLabel } from '../src/agents/conversationSource.ts'
import { externalTopics, groupExternalTopics, visibleInboxRuns } from '../src/agents/ExternalMessages.tsx'
import { setLocale } from '../src/core/i18n.ts'

afterEach(() => setLocale('zh-CN'))

const topics = new Set(['topic'])
const inbox = (row: LarkConversationPreview) => new Map([[row.sessionId, row]])
const preview = (changed: Partial<LarkConversationPreview> = {}): LarkConversationPreview => ({
  sessionId: 'topic',
  preview: '请发周报',
  outgoing: false,
  status: 'available',
  ...changed,
})

describe('the chip that says where a topic came from', () => {
  it('is absent for a session no outside conversation opened, whatever the inbox holds', () => {
    expect(sourceChip('chat', topics, inbox(preview({ sessionId: 'chat', title: '周报群' })))).toBeUndefined()
    expect(sourceChip('topic', new Set(), inbox(preview()))).toBeUndefined()
  })

  it('names the conversation with what the inbox already shows, and falls back when it shows less', () => {
    const named = sourceChip('topic', topics, inbox(preview({ kind: 'group', title: ' 周报群 ', sender: '周敏' })))
    expect(named).toEqual({ service: 'lark', name: '周报群', kind: 'group' })
    expect(sourceChipLabel(named!)).toBe('飞书 · 周报群')
    // A private conversation has no title of its own: it is known by the person.
    const personal = sourceChip('topic', topics, inbox(preview({ kind: 'private', sender: '周敏' })))
    expect(sourceChipLabel(personal!)).toBe('飞书 · 周敏')
    // A group is never named after whoever spoke last.
    expect(sourceChipLabel(sourceChip('topic', topics, inbox(preview({ kind: 'group', sender: '周敏' })))!)).toBe('飞书群')
    expect(sourceChipLabel(sourceChip('topic', topics, inbox(preview({ kind: 'private' })))!)).toBe('飞书私聊')
    expect(sourceChipLabel(sourceChip('topic', topics, inbox(preview({ title: '   ' })))!)).toBe('飞书')
    // A topic of another connector, or one the inbox has not read yet.
    expect(sourceChip('topic', topics, new Map())).toEqual({ service: 'plugin' })
    expect(sourceChipLabel({ service: 'plugin' })).toBe('外部消息')
  })

  it('reads in English', () => {
    setLocale('en')
    expect(sourceChipLabel({ service: 'lark', name: 'Weekly', kind: 'group' })).toBe('Lark · Weekly')
    expect(sourceChipLabel({ service: 'lark', kind: 'private' })).toBe('Lark direct message')
    expect(sourceChipLabel({ service: 'plugin' })).toBe('External message')
  })
})

describe('a choice made in the original conversation', () => {
  const at = '2026-12-01T08:00:00.000Z'
  it('says who chose, where and what', () => {
    expect(decidedLine('lark', { at, choice: '发给团队', by: '周敏' })).toBe('周敏 在飞书里选了「发给团队」')
    expect(decidedLine('lark', { at, choice: '发给团队' })).toBe('在飞书里选了「发给团队」')
    expect(decidedLine('connector-fixture', { at, choice: '发给团队', by: '周敏' })).toBe('周敏 在原对话里选了「发给团队」')
    expect(decidedLine('connector-fixture', { at, choice: '发给团队' })).toBe('在原对话里选了「发给团队」')
  })
})

describe('the control that lets one person answer in their conversation', () => {
  const full = { admin: true, local: true, elevated: true }
  const direct = { mode: 'direct' as const, revision: 1, audience: 'private' as const }
  const review = { mode: 'review' as const, revision: 0, audience: 'private' as const }
  const off = { name: '周敏', granted: false, revision: 0 }
  const on = { name: '周敏', granted: true, revision: 1 }

  it('is hidden without the Host feature, without a capable plugin or without a verified sender', () => {
    expect(deciderControl({ feature: false, reply: { decider: off, policy: direct }, access: full })).toEqual({ show: false })
    expect(deciderControl({ feature: true, reply: { policy: direct }, access: full })).toEqual({ show: false })
    expect(deciderControl({ feature: true, reply: undefined, access: full })).toEqual({ show: false })
  })

  it('can be given only by an administrator at the computer, once the conversation replies directly', () => {
    const reply = { decider: off, policy: direct }
    expect(deciderControl({ feature: true, reply, access: full })).toEqual({
      show: true,
      granted: false,
      revision: 0,
      name: '周敏',
      action: 'grant',
    })
    expect(deciderControl({ feature: true, reply: { decider: off, policy: review }, access: full })).toMatchObject({ hint: 'needs-direct' })
    expect(deciderControl({ feature: true, reply: { decider: off }, access: full })).toMatchObject({ hint: 'needs-direct' })
    expect(deciderControl({ feature: true, reply, access: { ...full, local: false } })).toMatchObject({ hint: 'local' })
    for (const access of [
      { ...full, admin: false },
      { ...full, elevated: false },
      { ...full, local: false },
    ]) {
      const control = deciderControl({ feature: true, reply, access })
      expect(control).toMatchObject({ show: true, granted: false })
      expect(control).not.toHaveProperty('action')
    }
    // Someone who cannot change it is not told how to.
    const reader = { ...full, admin: false }
    expect(deciderControl({ feature: true, reply: { decider: off, policy: review }, access: reader })).not.toHaveProperty('hint')
  })

  it('can be taken back by any administrator, from anywhere and under any reply setting', () => {
    const anywhere = { admin: true, local: false, elevated: false }
    expect(deciderControl({ feature: true, reply: { decider: on, policy: review }, access: anywhere })).toEqual({
      show: true,
      granted: true,
      revision: 1,
      name: '周敏',
      action: 'revoke',
    })
    expect(deciderControl({ feature: true, reply: { decider: on, policy: direct }, access: { ...full, admin: false } })).toEqual({
      show: true,
      granted: true,
      revision: 1,
      name: '周敏',
    })
    // A sender the plugin gave no name for.
    expect(deciderControl({ feature: true, reply: { decider: { granted: false, revision: 0 }, policy: direct }, access: full })).toEqual({
      show: true,
      granted: false,
      revision: 0,
      action: 'grant',
    })
  })
})

describe('external conversation navigation', () => {
  function topic(id: string, owner = 'a'): TaskSummary {
    return { id, status: 'idle', title: '同名', agent: { customAgentId: owner }, harnessId: 'standard', updatedAt: '' }
  }

  const inboxTopics = (tasks: TaskSummary[]) =>
    externalTopics({
      tasks,
      customAgents: [{ id: 'a' }, { id: 'b' }],
      device: { dataScope: 'all', scopes: ['view'] },
      pluginTopics: tasks.map(({ id }, index) => ({ sessionId: id, receivedAt: String(index) })),
    } as unknown as AppSnapshot)

  it('groups by the Host display key and recipient, preserves pending replies and keeps the latest inbound first', () => {
    const tasks = [
      topic('old'),
      topic('new'),
      topic('sibling', 'b'),
      topic('legacy'),
      topic('receive-only'),
      { ...topic('archived'), archived: true },
    ]
    const rows = inboxTopics(tasks)
    const groups = groupExternalTopics(
      rows,
      [
        preview({
          sessionId: 'old',
          kind: 'group',
          conversationId: 'shared',
          sender: 'Alice',
          title: '旧群名',
          status: 'unknown',
          unknownCount: 2,
        }),
        preview({
          sessionId: 'new',
          kind: 'group',
          conversationId: 'shared',
          sender: 'Bob',
          title: '新群名',
          status: 'sent',
          outgoing: true,
        }),
        preview({ sessionId: 'sibling', kind: 'group', conversationId: 'shared', title: '新群名' }),
        preview({ sessionId: 'legacy', kind: 'group', title: '新群名' }),
      ],
      ['draft1', 'draft2'].map(id => ({ id, revision: 1, agentId: 'a', sessionId: 'old', turnRequestId: id })),
    )
    expect(groups.map(item => item.topics.map(value => value.task.id))).toEqual([['receive-only'], ['legacy'], ['sibling'], ['new', 'old']])
    expect(groups.at(-1)).toMatchObject({ title: '新群名', kind: 'group', draftCount: 2, unknownCount: 2 })
    expect(groups.at(-1)?.topics[0]).toMatchObject({ draftCount: 0, unknownCount: 0 })
    expect(groups[2]?.key).not.toBe(groups[3]?.key)
    expect(groups[0]?.title).toBe('同名')
  })

  it('combines running work only with a visible entry opening that same incoming topic and turn', () => {
    const running = ['folded', 'unavailable', 'draft', 'held', 'old', 'new', 'plain'].map(id => ({
      ...topic(id),
      status: 'running' as const,
      runId: 'turn',
    }))
    const groups = groupExternalTopics(inboxTopics(running), [
      preview({ sessionId: 'new', conversationId: 'shared' }),
      preview({ sessionId: 'old', conversationId: 'shared' }),
      preview({ sessionId: 'draft', status: 'draft' }),
      preview({ sessionId: 'unavailable', status: 'unavailable' }),
    ])
    const stopping = new Set(['held'])
    expect(visibleInboxRuns(groups, running, stopping)).toEqual(new Set(['new', 'plain']))
    expect(
      visibleInboxRuns(
        groups,
        running.map(t => ({ ...t, runId: 'restarted' })),
        stopping,
      ),
    ).toBeUndefined()
    expect(
      visibleInboxRuns(
        groups,
        running.filter(t => t.id !== 'new' && t.id !== 'plain'),
        stopping,
      ),
    ).toBeUndefined()
  })

  it('uses a peer name only for direct conversations, never for a group, and keeps unidentified peers separate', () => {
    const rows = inboxTopics([topic('p1'), topic('p2'), topic('group')])
    const previews = rows.map(({ task }) =>
      preview({ sessionId: task.id, sender: '周敏', kind: task.id === 'group' ? 'group' : 'private' }),
    )
    expect(groupExternalTopics(rows, previews).map(item => item.title)).toEqual(['同名', '周敏', '周敏'])
  })
})

describe('external inbox recipients', () => {
  const tasks = [
    { id: 'mine', agent: { customAgentId: 'writer' } },
    { id: 'gone', agent: { customAgentId: 'removed' } },
    { id: 'general', generalChat: true },
    { id: 'archived', agent: { customAgentId: 'writer' }, archived: true },
    { id: 'aux', agent: { customAgentId: 'writer' }, roomOf: { roomId: 'room' } },
  ]
  const snapshot = {
    device: { dataScope: 'all', scopes: ['view'] },
    customAgents: [{ id: 'writer', name: 'Writer', available: false }],
    generalAgent: { id: 'general', name: '通用' },
    tasks: tasks.map(task => ({ ...task, status: 'idle', updatedAt: '2026-12-01T08:00:00.000Z' })),
    pluginTopics: [...tasks, { id: 'missing' }].map(({ id }, i) => ({ sessionId: id, receivedAt: `2026-12-01T08:0${i}:00.000Z` })),
  } as unknown as AppSnapshot

  it('filters before counting and sorting, keeps unavailable recipients and invalidates on a roster-only change', () => {
    expect(externalTopics(snapshot).map(row => row.task.id)).toEqual(['general', 'mine'])
    const { generalAgent: _general, ...withoutGeneral } = snapshot
    expect(externalTopics(withoutGeneral).map(row => row.task.id)).toEqual(['mine'])
    expect(externalTopics({ ...withoutGeneral, customAgents: [] })).toEqual([])
    const { customAgents: _agents, ...pending } = snapshot
    expect(externalTopics(pending)).toEqual([])
    expect(externalTopics({ ...snapshot, device: { ...snapshot.device, dataScope: 'work' } })).toEqual([])
    expect(externalTopics({ ...snapshot, device: { ...snapshot.device, scopes: [] } })).toEqual([])
  })
})
