// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { bindKnownFilesAuthority, OPENING_HOLD_MS, prewarmFileReferences, useOpeningReferences } from '../src/components/FileReferences.tsx'
import { HostScope } from '../src/core/hostScope.tsx'
import { fakeHostApi, type FakeHostApi } from './host-api.ts'

const detail = (id: string, text: string): TaskDetail => ({
  summary: { harnessId: 'standard', id, title: id, status: 'idle', updatedAt: '2026-01-01' },
  messages: [{ id: `${id}-1`, role: 'assistant', text }],
  approvals: [],
  liveText: '',
  cursor: 1,
})

let root: Root
let api: FakeHostApi
let answer: Array<() => void>
let asked: string[][]
/** What each render drew, in order: a session that waits must not be rendered and then covered. */
let drawn: string[]

function View({ sessionId, held, files }: { sessionId: string; held: TaskDetail | null; files: boolean }) {
  const waits = useOpeningReferences(sessionId, held, files)
  const shown = held === null || waits ? 'loading' : held.summary.id
  drawn.push(shown)
  return createElement('p', null, shown)
}
const host = document.createElement('div')
const show = (sessionId: string, held: TaskDetail | null, files = true) =>
  act(async () => {
    root.render(createElement(HostScope, { api, children: createElement(View, { sessionId, held, files }) }))
  })
const screen = () => host.textContent

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  answer = []
  asked = []
  drawn = []
  api = fakeHostApi()
  api.mockImplementation(async (_path, options) => {
    const { paths } = options?.body as { paths: string[] }
    asked.push(paths)
    await new Promise<void>(done => answer.push(done))
    return { files: paths.map(input => ({ input, status: 'ok' })) } as never
  })
  bindKnownFilesAuthority('host')
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  bindKnownFilesAuthority(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('the first drawing of a session just opened', () => {
  it('stays behind the loading surface until its references are answered, and is drawn at once when opened again', async () => {
    await show('a', null)
    expect(screen()).toBe('loading')
    await show('a', detail('a', '见 `src/a.ts`。'))
    await act(() => vi.advanceTimersByTimeAsync(20))
    expect(asked).toEqual([['src/a.ts']])
    expect(new Set(drawn)).toEqual(new Set(['loading']))
    await act(async () => {
      answer[0]!()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen()).toBe('a')
    // Answered before: opened cold again, it has nothing to wait for.
    await show('b', null)
    await show('a', null)
    await show('a', detail('a', '见 `src/a.ts`。'))
    expect(screen()).toBe('a')
    expect(asked).toHaveLength(1)
  })

  it('waits no longer than the hold, and never covers a session that was already drawn or names no file', async () => {
    await show('slow', null)
    await show('slow', detail('slow', '见 `src/slow.ts`。'))
    expect(screen()).toBe('loading')
    await act(() => vi.advanceTimersByTimeAsync(OPENING_HOLD_MS))
    expect(screen()).toBe('slow')
    // From one session straight to another whose detail is held: its first drawing waits the same.
    await show('warm', detail('warm', '见 `src/warm.ts`。'))
    expect(screen()).toBe('loading')
    await act(async () => {
      answer.at(-1)!()
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(screen()).toBe('warm')
    // A new reply in the open session is no opening.
    await show('warm', detail('warm', '见 `src/warm.ts` 与 `src/more.ts`。'))
    expect(screen()).toBe('warm')
    await show('plain', null)
    await show('plain', detail('plain', '没有提到文件。'))
    expect(screen()).toBe('plain')
    // Where the Host answers nothing about files, nothing is waited for.
    await show('none', null, false)
    await show('none', detail('none', '见 `src/none.ts`。'), false)
    expect(screen()).toBe('none')
  })

  it('never waits once a press has asked ahead', async () => {
    const pressed = detail('pressed', '见 `src/pressed.ts`。')
    prewarmFileReferences(api, pressed)
    expect(asked).toEqual([['src/pressed.ts']])
    await act(async () => {
      answer[0]!()
      await vi.advanceTimersByTimeAsync(0)
    })
    await show('pressed', pressed)
    expect(drawn).toEqual(['pressed'])
    expect(asked).toHaveLength(1)
  })

  it('leaves the hold with its session', async () => {
    await show('first', null)
    await show('first', detail('first', '见 `src/first.ts`。'))
    expect(screen()).toBe('loading')
    await show('second', detail('second', '没有提到文件。'))
    expect(screen()).toBe('second')
    await act(() => vi.advanceTimersByTimeAsync(OPENING_HOLD_MS * 2))
    expect(screen()).toBe('second')
  })
})
