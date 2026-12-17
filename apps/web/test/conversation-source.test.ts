import { afterEach, describe, expect, it } from 'vitest'
import type { LarkConversationPreview } from '@latch-code/protocol'
import { decidedLine, deciderControl, sourceChip, sourceChipLabel } from '../src/agents/conversationSource.ts'
import { setLocale } from '../src/core/i18n.ts'

afterEach(() => setLocale('zh-CN'))

const topics = [{ sessionId: 'topic', receivedAt: '2026-12-01T08:00:00.000Z' }]
const preview = (changed: Partial<LarkConversationPreview> = {}): LarkConversationPreview => ({
  sessionId: 'topic',
  preview: '请发周报',
  outgoing: false,
  status: 'available',
  ...changed,
})

describe('the chip that says where a topic came from', () => {
  it('is absent for a session no outside conversation opened, whatever the inbox holds', () => {
    expect(sourceChip('chat', topics, [preview({ sessionId: 'chat', title: '周报群' })])).toBeUndefined()
    expect(sourceChip('topic', undefined, [preview()])).toBeUndefined()
    expect(sourceChip('topic', [], [preview()])).toBeUndefined()
  })

  it('names the conversation with what the inbox already shows, and falls back when it shows less', () => {
    const named = sourceChip('topic', topics, [preview({ kind: 'group', title: ' 周报群 ', sender: '周敏' })])
    expect(named).toEqual({ service: 'lark', name: '周报群', kind: 'group' })
    expect(sourceChipLabel(named!)).toBe('飞书 · 周报群')
    // A private conversation has no title of its own: it is known by the person.
    const personal = sourceChip('topic', topics, [preview({ kind: 'private', sender: '周敏' })])
    expect(sourceChipLabel(personal!)).toBe('飞书 · 周敏')
    // A group is never named after whoever spoke last.
    expect(sourceChipLabel(sourceChip('topic', topics, [preview({ kind: 'group', sender: '周敏' })])!)).toBe('飞书群')
    expect(sourceChipLabel(sourceChip('topic', topics, [preview({ kind: 'private' })])!)).toBe('飞书私聊')
    expect(sourceChipLabel(sourceChip('topic', topics, [preview({ title: '   ' })])!)).toBe('飞书')
    // A topic of another connector, or one the inbox has not read yet.
    expect(sourceChip('topic', topics, [])).toEqual({ service: 'plugin' })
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
