// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { FileContext, FileMention, WorktreeStart } from '@latch-code/protocol'
import { ApiError, pageApi } from '../src/core/api.ts'
import { useFileMentions } from '../src/hooks/useFileMentions.tsx'
import { clearMentionFileSearchCache, heldMatches, useMentionFileSearch } from '../src/hooks/useMentionFileSearch.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const search = vi.mocked(pageApi)
const context: FileContext = { kind: 'workspace', workspaceId: 'work', harnessId: 'standard' }
const file = (name: string) => ({ root: 'main', path: name, name })

function picker() {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  let state!: ReturnType<typeof useMentionFileSearch>
  type Selection = Extract<WorktreeStart, { from: 'selected-head' }>
  function Probe({ query, scope, worktree }: { query: string; scope?: FileContext; worktree?: Selection }) {
    const result = useMentionFileSearch(scope, query, { worktree })
    useLayoutEffect(() => {
      state = result
    })
    return null
  }
  return {
    state: () => state,
    update: async (query: string, scope?: FileContext, worktree?: Selection) =>
      act(async () => root.render(createElement(Probe, { query, ...(scope && { scope }), ...(worktree && { worktree }) }))),
    more: async () => act(async () => state.readMore(state.nextCursor)),
    close: () => act(() => root.unmount()),
  }
}

afterEach(() => {
  clearMentionFileSearchCache()
  search.mockReset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('does not reuse a whole-project file list while a repository selection is loading', async () => {
  const list = picker()
  search.mockResolvedValueOnce({ files: [file('outside.ts')], truncated: false }).mockReturnValueOnce(new Promise(() => {}))
  try {
    await list.update('', context)
    expect(list.state().files).toHaveLength(1)
    const selection = { from: 'selected-head' as const, folderIds: ['api'], selectionKey: 'a'.repeat(64) }
    await list.update('', context, selection)
    expect(list.state()).toMatchObject({ loading: true, files: [] })
    expect(search.mock.calls.at(-1)?.[1]?.body).toMatchObject({ worktree: selection })
  } finally {
    list.close()
  }
})

it('opens immediately, appends a page once, and retries without losing loaded files', async () => {
  let fail!: (reason: Error) => void
  const next = new Promise<unknown>((_, reject) => {
    fail = reject
  })
  search.mockResolvedValueOnce({ files: [file('one')], truncated: false, nextCursor: 'more' }).mockReturnValueOnce(next)
  const list = picker()
  try {
    await list.update('', context)
    expect(search).toHaveBeenCalledExactlyOnceWith('workspaces/work/files/search', {
      method: 'POST',
      signal: expect.any(AbortSignal),
      body: { harnessId: 'standard', page: true, q: '', limit: 12 },
    })
    await list.more()
    await list.more()
    expect(search).toHaveBeenCalledTimes(2)
    expect(list.state()).toMatchObject({ loading: true, files: [file('one')] })
    await act(async () => fail(new ApiError(503, 'offline', 'offline')))
    expect(list.state()).toMatchObject({ loading: false, nextCursor: 'more', files: [file('one')] })
    expect(list.state().error).toBeTruthy()
    search.mockResolvedValueOnce({ files: [file('one'), file('two')], truncated: false })
    await list.more()
    expect(list.state().files).toEqual([file('one'), file('two')])
    expect(list.state().nextCursor).toBeUndefined()
  } finally {
    list.close()
  }
})

it('aborts the previous page and discards its late response when the search or project changes', async () => {
  let reply!: (data: unknown) => void
  const old = new Promise<unknown>(resolve => {
    reply = resolve
  })
  search.mockResolvedValueOnce({ files: [file('old')], truncated: false, nextCursor: 'more' }).mockReturnValueOnce(old)
  const list = picker()
  try {
    await list.update('', context)
    await list.more()
    const signal = search.mock.calls[1]![1]!.signal
    await list.update('abc', { kind: 'session', sessionId: 'new' })
    expect(signal?.aborted).toBe(true)
    expect(list.state().files).toEqual([])
    await act(async () => reply({ files: [file('stale')], truncated: false }))
    expect(search).toHaveBeenCalledTimes(2)
    search.mockResolvedValueOnce({ files: [file('new')], truncated: false })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100)
    })
    expect(list.state().files).toEqual([file('new')])
    expect(search.mock.lastCall?.[0]).toBe('tasks/new/files/search')
    await list.update('')
    expect(list.state().files).toEqual([])
  } finally {
    list.close()
  }
})

it.each(['file-search-expired', 'file-roots-changed', 'file-folder-removed'])(
  'drops the old names on %s and retries from the first page',
  async code => {
    search
      .mockResolvedValueOnce({ files: [file('old')], truncated: true, nextCursor: 'expired' })
      .mockRejectedValueOnce(new ApiError(409, code, code))
      .mockResolvedValueOnce({ files: [file('old')], truncated: false })
    const list = picker()
    try {
      await list.update('', context)
      await list.more()
      expect(list.state().files).toEqual([])
      expect(list.state().nextCursor).toBeUndefined()
      await list.more()
      expect(search.mock.lastCall?.[1]?.body).not.toHaveProperty('cursor')
      expect(list.state().files).toEqual([file('old')])
    } finally {
      list.close()
    }
  },
)

it('keeps the files already listed until the Host answers, and forgets them when access is withdrawn', async () => {
  const kept: FileContext = { kind: 'workspace', workspaceId: 'kept', harnessId: 'standard' }
  const answers: Array<{ resolve(value: unknown): void; reject(reason: Error): void }> = []
  const pending = () => new Promise<unknown>((resolve, reject) => answers.push({ resolve, reject }))
  search.mockResolvedValueOnce({ files: [file('one.ts'), file('two.ts')], truncated: false })
  const list = picker()
  try {
    await list.update('', kept)
    expect(list.state()).toMatchObject({ loading: false, provisional: false, files: [file('one.ts'), file('two.ts')] })

    search.mockImplementation(pending)
    await list.update('TW', kept)
    expect(list.state()).toMatchObject({ loading: true, provisional: true, files: [file('two.ts')] })
    await act(async () => vi.advanceTimersByTime(100))
    await act(async () => answers.shift()!.resolve({ files: [file('twelve.ts'), file('two.ts')], truncated: false }))
    expect(list.state()).toMatchObject({ loading: false, provisional: false, files: [file('twelve.ts'), file('two.ts')] })

    // A bare @ shows its own last list, not the files of the words typed since.
    await list.update('', kept)
    expect(list.state()).toMatchObject({ loading: true, provisional: true, files: [file('one.ts'), file('two.ts')] })
    await act(async () => answers.shift()!.reject(new ApiError(403, 'file-scope', 'refused')))
    expect(list.state()).toMatchObject({ loading: false, provisional: false, files: [] })
    await list.update('t', kept)
    expect(list.state()).toMatchObject({ loading: true, provisional: false, files: [] })
  } finally {
    await list.close()
  }
})

it('requests directories immediately on folder drill-down and scopes provisional prefix matches', async () => {
  expect(
    heldMatches(
      [
        { root: 'web', path: 'tests' },
        { root: 'web', path: 'tests/unit' },
        { root: 'web', path: 'packages/sub/tests/other.ts' },
        { root: 'api', path: 'tests/api.ts' },
      ],
      'tests/',
    ),
  ).toEqual([
    { root: 'web', path: 'tests/unit' },
    { root: 'api', path: 'tests/api.ts' },
  ])
  expect(
    heldMatches(
      [
        { root: 'web', path: 'tests/unit' },
        { root: 'api', path: 'tests/api.ts' },
      ],
      'web:tests/',
    ),
  ).toEqual([{ root: 'web', path: 'tests/unit' }])
  expect(
    heldMatches(
      [
        { root: 'main', path: 'tests', directory: true },
        { root: 'main', path: 'tests/unit/sample.test.ts' },
        { root: 'main', path: 'tests/unit', directory: true },
      ],
      'tests/unit',
    ),
  ).toEqual([
    { root: 'main', path: 'tests/unit', directory: true },
    { root: 'main', path: 'tests/unit/sample.test.ts' },
  ])

  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
  layer.showPopover ??= () => {}
  layer.hidePopover ??= () => {}
  const container = document.createElement('div')
  vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 400, 480, 40))
  document.body.append(container)
  const root = createRoot(container)
  let draft = '@tes'
  let refs: FileMention[] = []
  let state!: ReturnType<typeof useFileMentions>
  const onDraft = vi.fn((next: string) => {
    draft = next
  })
  const onRefs = vi.fn((next: FileMention[]) => {
    refs = next
  })
  function MentionProbe({ text, currentRefs }: { text: string; currentRefs: FileMention[] }) {
    const result = useFileMentions(
      text,
      text.length,
      onDraft,
      { current: null },
      { enabled: true, workspaceId: 'work', harnessId: 'standard', refs: currentRefs, onRefs },
      { current: container },
    )
    useLayoutEffect(() => {
      state = result
    })
    return result.menu
  }
  try {
    search.mockResolvedValueOnce({
      files: [
        { root: 'main', path: 'tests', name: 'tests', directory: true },
        { root: 'main', path: 'tests.config.ts', name: 'tests.config.ts' },
      ],
      truncated: false,
    })
    await act(async () => root.render(createElement(MentionProbe, { text: draft, currentRefs: refs })))
    await act(async () => vi.advanceTimersByTimeAsync(100))
    expect(search).toHaveBeenCalledExactlyOnceWith('workspaces/work/files/search', {
      method: 'POST',
      signal: expect.any(AbortSignal),
      body: { harnessId: 'standard', page: true, q: 'tes', limit: 12, directories: true },
    })
    const dirOption = document.querySelectorAll('.ui-suggest-option')[0]!
    expect(dirOption.querySelector('.ui-suggest-label')?.textContent).toBe('tests/')
    expect(dirOption.querySelector('svg.latch-glyph-folder')).not.toBeNull()
    expect(dirOption.querySelector('[data-suggest-action]')).not.toBeNull()

    // Pressing Tab on a directory drills down to `@tests/` with zero debounce and keeps the menu open.
    search.mockResolvedValueOnce({
      files: [
        { root: 'main', path: 'tests/unit', name: 'unit', directory: true },
        { root: 'main', path: 'tests/setup.ts', name: 'setup.ts' },
      ],
      truncated: false,
    })
    const tab = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true })
    await act(async () => {
      state.keydown(tab)
    })
    expect(tab.defaultPrevented).toBe(true)
    expect(draft).toBe('@tests/')
    expect(refs).toEqual([])
    await act(async () => root.render(createElement(MentionProbe, { text: draft, currentRefs: refs })))
    expect(search).toHaveBeenCalledTimes(2)
    expect(search.mock.lastCall?.[1]?.body).toMatchObject({ q: 'tests/', directories: true })
    expect(state.open).toBe(true)

    // Clicking the inline drill-down chevron on `unit/` drills into `@tests/unit/`.
    search.mockResolvedValueOnce({
      files: [{ root: 'main', path: 'tests/unit/math.test.ts', name: 'math.test.ts' }],
      truncated: false,
    })
    const action = document.querySelector<HTMLElement>('.ui-suggest-option [data-suggest-action]')!
    await act(async () => {
      action.click()
    })
    expect(draft).toBe('@tests/unit/')

    // Pressing Enter on an active directory inserts it directly as a directory reference chip.
    draft = '@tests/'
    await act(async () => root.render(createElement(MentionProbe, { text: draft, currentRefs: refs })))
    const enter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true })
    await act(async () => {
      state.keydown(enter)
    })
    expect(enter.defaultPrevented).toBe(true)
    expect(draft).toBe('@main:tests/unit ')
    expect(refs).toEqual([{ root: 'main', path: 'tests/unit', directory: true }])
  } finally {
    await act(() => root.unmount())
    container.remove()
  }
})
