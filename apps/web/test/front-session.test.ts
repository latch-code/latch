import { describe, expect, it } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { mayReadAhead, windowTitle } from '../src/shell/frontSession.ts'

const task = (extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({ id: 's1', title: '修复登录', status: 'idle', updatedAt: '2026-12-05T09:00:00.000Z', harnessId: 'standard', ...extra }) as TaskSummary

describe('the window title', () => {
  it('names the session in front after what waits, and only Latch with none', () => {
    expect(windowTitle(task(), '未命名', 0, false)).toBe('修复登录 · Latch')
    expect(windowTitle(task(), '未命名', 3, true)).toBe('(3) 修复登录 · Latch')
    expect(windowTitle(task(), '未命名', 0, true)).toBe('• 修复登录 · Latch')
    expect(windowTitle(undefined, '未命名', 2, false)).toBe('(2) Latch')
    expect(windowTitle(task({ title: '' }), '未命名', 0, false)).toBe('未命名 · Latch')
  })

  it('never names a private session', () => {
    for (const extra of [
      { personal: { assistantId: 'general' } },
      { agent: { id: 'a1' } },
      { agentPrivate: true },
    ] as Partial<TaskSummary>[])
      expect(windowTitle(task(extra), '未命名', 1, false)).toBe('(1) Latch')
  })

  it('writes the title as one short line with its hidden characters shown', () => {
    expect(windowTitle(task({ title: '第一行\n第二行\t尾' }), '未命名', 0, false)).toBe('第一行 第二行 尾 · Latch')
    const hidden = windowTitle(task({ title: 'a‮b' }), '未命名', 0, false)
    expect(hidden).not.toContain('‮')
    expect(hidden.startsWith('a')).toBe(true)
    const long = windowTitle(task({ title: '长'.repeat(200) }), '未命名', 0, false)
    expect([...long.replace(' · Latch', '')]).toHaveLength(80)
    expect(long).toContain('…')
  })
})

describe('reading a session ahead', () => {
  const reader = { privateVisible: false, view: true, connected: true, selectedId: 'open' }

  it('reads a listed session this device may read, not the open one, only while connected', () => {
    expect(mayReadAhead(task(), reader)).toBe(true)
    expect(mayReadAhead(undefined, reader)).toBe(false)
    expect(mayReadAhead(task({ id: 'open' }), reader)).toBe(false)
    expect(mayReadAhead(task(), { ...reader, connected: false })).toBe(false)
    expect(mayReadAhead(task(), { ...reader, view: false })).toBe(false)
  })

  it('reads a private session only where this device may read private data', () => {
    const own = task({ personal: { assistantId: 'general' } } as Partial<TaskSummary>)
    expect(mayReadAhead(own, reader)).toBe(false)
    expect(mayReadAhead(task({ agentPrivate: true }), reader)).toBe(false)
    expect(mayReadAhead(own, { ...reader, privateVisible: true })).toBe(true)
  })
})
