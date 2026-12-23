// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import {
  activeConversationMention,
  canReferenceSource,
  conversationSources,
  matchingConversations,
} from '../src/hooks/conversationMentions.ts'
import { useFileMentions } from '../src/hooks/useFileMentions.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)
const task = (id: string, title: string, day: number, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  harnessId: 'standard',
  workspaceId: 'work',
  title,
  status: 'idle',
  updatedAt: new Date(2026, 1, day).toISOString(),
  ...extra,
})
const target = task('dest', 'Destination', 8)
const recent = task('recent', 'Web Search', 6)
const older = task('older', 'Web Search', 3)

describe('conversation suggestions', () => {
  it('replaces only the word at the caret and recognizes Chinese text, both at signs and sessions-only search', () => {
    expect(activeConversationMention('请结合@磁盘 旧稿', 6)).toEqual({ start: 3, end: 6, only: false, query: '磁盘' })
    expect(activeConversationMention('看＠搜索', 4)).toEqual({ start: 1, end: 4, only: false, query: '搜索' })
    expect(activeConversationMention('a @@Web', 7)).toEqual({ start: 2, end: 7, only: true, query: 'Web' })
    expect(activeConversationMention('＠＠', 2)?.only).toBe(true)
    for (const text of ['user@example.org', 'me+us＠mail', '@@@', '看@搜索。', '找 @磁盘 '])
      expect(activeConversationMention(text, text.length)).toBeUndefined()
  })

  it('filters before ranking, disambiguates titles by project, and returns bounded results even for a late exact match', () => {
    const projects = [
      { id: 'work', name: 'Workbench', path: '/work' },
      { id: 'other', name: 'Other', path: '/other' },
    ]
    const privateChat = task('private', 'Web Search', 12, { agentPrivate: true })
    const agent = task('agent', 'Web Search', 15, { agent: { customAgentId: 'helper' } })
    const outside = task('outside', 'Web Search', 9, { workspaceId: 'other' })
    const search = (q: string) =>
      matchingConversations(
        conversationSources([target, agent, outside, privateChat, older, recent, task('match', 'Web', 1)], target, projects, 'Untitled'),
        q,
        3,
      ).map(row => row.task.id)
    expect(search('')).toEqual(['recent', 'older', 'match'])
    expect(search('WeB')).toEqual(['match', 'recent', 'older'])
    expect(search('websearch')).toEqual(['recent', 'older', 'outside'])
    expect(search('OTHER')).toEqual(['outside'])
    expect(canReferenceSource(privateChat, agent)).toBe(true)
    expect(canReferenceSource(agent, agent)).toBe(false)
  })

  it('ranks the new project first, including the parked session but excluding private sources', () => {
    const draft = { id: null, harnessId: 'standard', workspaceId: 'other', selected: new Set<string>() }
    const sources = conversationSources(
      [target, task('old', 'Older', 1, { workspaceId: 'other' }), task('private', 'Hidden', 10, { agentPrivate: true })],
      draft,
      [{ id: 'other', name: 'Other', path: '/other' }],
      'Untitled',
    )
    expect(matchingConversations(sources, '', 3).map(row => row.task.id)).toEqual(['old', 'dest'])
  })
})

function picker() {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const onChoose = vi.fn()
  const onDraft = vi.fn()
  const choice = { enabled: true, sessionId: target.id, harnessId: 'standard', refs: [], onRefs: vi.fn() }
  let state!: ReturnType<typeof useFileMentions>
  function Probe({ draft, tasks }: { draft: string; tasks: TaskSummary[] }) {
    const result = useFileMentions(draft, draft.length, onDraft, { current: null }, choice, { current: null }, undefined, {
      tasks,
      target,
      onChoose,
    })
    useLayoutEffect(() => {
      state = result
    })
    return null
  }
  return {
    onChoose,
    onDraft,
    update: async (draft: string, tasks = [recent, older]) => act(async () => root.render(createElement(Probe, { draft, tasks }))),
    press: async (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, cancelable: true, ...init })
      await act(async () => {
        state.keydown(event)
      })
      return event.defaultPrevented
    },
    close: () => act(() => root.unmount()),
  }
}
afterEach(() => {
  api.mockReset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('keeps an explicit row by source through late file results and a change of order', async () => {
  const list = picker()
  try {
    api.mockResolvedValueOnce({ files: [{ root: 'r', name: 'web.ts', path: 'web.ts' }], truncated: false })
    await list.update('@web')
    expect(await list.press('Enter')).toBe(true)
    expect(list.onChoose).not.toHaveBeenCalled()
    await list.press('ArrowDown')
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(api).toHaveBeenCalledTimes(1)
    await list.update('@web', [recent, older, task('new', 'web', 9)])
    await list.press('Enter')
    expect(list.onChoose).toHaveBeenCalledExactlyOnceWith(recent, 0, 4)
    expect(list.onDraft).not.toHaveBeenCalled()
  } finally {
    list.close()
  }
})

it('does not treat a missing, composing or double-@ query as a file request or a send', async () => {
  const list = picker()
  try {
    await list.update('@@')
    expect(await list.press('Enter')).toBe(true)
    await list.update('@@missing')
    expect(await list.press('Enter')).toBe(true)
    await list.update('@@Web')
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(api).not.toHaveBeenCalled()
    expect(await list.press('Enter', { isComposing: true })).toBe(false)
    expect(list.onChoose).not.toHaveBeenCalled()
    await list.press('Tab')
    expect(list.onChoose).toHaveBeenCalledExactlyOnceWith(recent, 0, 5)
  } finally {
    list.close()
  }
})

it('keeps file completion and lets a person switch to sessions without editing the word', async () => {
  const list = picker()
  try {
    api.mockResolvedValueOnce({ files: [{ root: 'r', name: 'web.ts', path: 'web.ts' }], truncated: false })
    await list.update('@web')
    await act(async () => vi.advanceTimersByTimeAsync(100))
    await list.press('Tab')
    expect(list.onDraft).toHaveBeenCalledWith('@r:web.ts ', { start: 10, end: 10 })
    expect(list.onChoose).not.toHaveBeenCalled()
    expect(await list.press('2', { code: 'Digit2', shiftKey: true, ctrlKey: true })).toBe(true)
    await list.press('Enter')
    expect(list.onChoose).toHaveBeenCalledExactlyOnceWith(recent, 0, 4)
  } finally {
    list.close()
  }
})
