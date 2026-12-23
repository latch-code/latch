// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { TaskDetail, TaskSummary } from '@latch-code/protocol'
import { type ApiOptions, pageApi } from '../src/core/api.ts'
import { askSideQuestion, SideQuestionPanel, sideQuestionTransport } from '../src/conversation/SideQuestion.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  api.mockReset()
})

it('reads a running fork every second, without its body while nothing changed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const fork: TaskSummary = { harnessId: 'standard', id: 'fork', title: 'Q', status: 'running', updatedAt: '2026-12-20T00:00:00.000Z' }
  const detail = (answer: string, instanceId = 'host'): TaskDetail => ({
    summary: fork,
    messages: [
      { id: 'ask', role: 'user', text: 'Q' },
      { id: 'answer', role: 'assistant', text: answer, state: 'running' },
    ],
    approvals: [],
    liveText: '',
    cursor: 1,
    sync: { instanceId, revision: 1 },
  })
  const answers: Array<{ status: number; headers: Record<string, string>; detail?: TaskDetail }> = [
    { status: 200, headers: { etag: '"1"' }, detail: detail('First words') },
    { status: 304, headers: { 'x-latch-instance': 'host' } },
    { status: 200, headers: { etag: '"2"' }, detail: detail('First words and more') },
    { status: 304, headers: { 'x-latch-instance': 'restarted' } },
    { status: 200, headers: { etag: '"3"' }, detail: detail('After the restart', 'restarted') },
  ]
  const asked: Array<string | undefined> = []
  api.mockImplementation(async (path: string, options: ApiOptions = {}) => {
    expect(path).toBe('tasks/fork')
    asked.push(options.ifNoneMatch)
    const answer = answers.shift()!
    options.onMeta?.({ status: answer.status, headers: new Headers(answer.headers) })
    return answer.detail as never
  })
  vi.spyOn(sideQuestionTransport, 'request').mockResolvedValue({ sessionId: 'fork' })
  await askSideQuestion(api, { ...detail(''), summary: { ...fork, id: 'source' } }, 'Q', undefined, false)

  const container = document.createElement('div')
  const root = createRoot(container)
  const panel = (tasks: TaskSummary[]) =>
    createElement(SideQuestionPanel, {
      sourceId: 'source',
      question: { sourceId: 'source', question: 'Q', body: { requestId: 'r' } as never, phase: 'open', forkId: 'fork' },
      visible: true,
      observeStream: false,
      tasks,
      phone: false,
      onInsert: () => {},
      onOpen: () => {},
    })
  try {
    await act(async () => root.render(panel([fork])))
    expect(container.textContent).toContain('First words')
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(container.textContent).toContain('First words')
    await act(async () => vi.advanceTimersByTimeAsync(1000))
    expect(container.textContent).toContain('First words and more')
    expect(asked).toEqual([undefined, '"1"', '"1"'])
    // The last read of an ended answer is not repeated by a timer: one the held body cannot answer is read in full.
    await act(async () => root.render(panel([{ ...fork, status: 'idle' }])))
    expect(asked).toEqual([undefined, '"1"', '"1"', '"2"', undefined])
    expect(container.textContent).toContain('After the restart')
  } finally {
    await act(async () => root.unmount())
  }
})
