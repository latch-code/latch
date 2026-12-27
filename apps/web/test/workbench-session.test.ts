// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskDetail, TaskSummary } from '@latch-code/protocol'
import { type ApiOptions, ApiError, pageApi } from '../src/core/api.ts'
import { bindSessionCacheAuthority } from '../src/core/sessionCache.ts'
import { useWorkbenchSession } from '../src/shell/useWorkbenchEvidence.ts'
import { useProjectDecisionToast } from '../src/shell/useProjectDecisionToast.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

const summary = (extra: Partial<TaskSummary> = {}): TaskSummary => ({
  harnessId: 'standard',
  id: 'a/b',
  title: 'A',
  status: 'waiting-approval',
  updatedAt: '2026-12-20T00:00:00.000Z',
  ...extra,
})
const detail = (text: string, instanceId = 'host'): TaskDetail => ({
  summary: summary(),
  messages: [{ id: 'ask', role: 'user', text }],
  approvals: [],
  liveText: '',
  cursor: 1,
  sync: { instanceId, revision: 1 },
})

interface Read {
  path: string
  etag: string | undefined
  signal: AbortSignal
  answer(value: { detail: TaskDetail; etag: string } | { unchanged: string }): void
  refuse(cause: Error): void
}
let reads: Read[] = []
let root: Root
const seen = new Map<string, ReturnType<typeof useWorkbenchSession>>()

function Card({ name, task }: { name: string; task: TaskSummary }) {
  const read = useWorkbenchSession<HTMLDivElement>(task, 'device:all:view', true)
  seen.set(name, read)
  return createElement('div', { ref: read.element })
}
const show = (cards: Record<string, TaskSummary>) =>
  act(async () => root.render(Object.entries(cards).map(([name, task]) => createElement(Card, { key: name, name, task }))))
const shown = (name: string) => seen.get(name)?.detail?.messages[0]?.text

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private readonly changed: (items: Array<{ isIntersecting: boolean }>) => void) {}
      observe() {
        this.changed([{ isIntersecting: true }])
      }
      disconnect() {}
    },
  )
  bindSessionCacheAuthority('host:device:all')
  reads = []
  seen.clear()
  api.mockImplementation(
    (path: string, options: ApiOptions = {}) =>
      new Promise((resolve, reject) => {
        const meta = (status: number, headers: Record<string, string>) => options.onMeta?.({ status, headers: new Headers(headers) })
        options.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        reads.push({
          path,
          etag: options.ifNoneMatch,
          signal: options.signal!,
          answer(value) {
            if ('unchanged' in value) meta(304, { 'x-latch-instance': value.unchanged })
            else meta(200, { etag: value.etag })
            resolve(('unchanged' in value ? undefined : value.detail) as never)
          },
          refuse: reject,
        })
      }),
  )
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => root.unmount())
  bindSessionCacheAuthority(null)
  api.mockReset()
  vi.unstubAllGlobals()
})

it('dismisses only the duplicate notification for the exact task and visible decision', async () => {
  const dismissApprovalToast = vi.fn()
  const notices: Array<(shown: boolean) => void> = []
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(changed: (items: Array<{ isIntersecting: boolean }>) => void) {
        notices.push(isIntersecting => changed([{ isIntersecting }]))
      }
      observe() {}
      disconnect() {}
    },
  )
  function Prompt({ session, approval, active }: { session: string; approval?: string | undefined; active: boolean }) {
    const panel = useRef<HTMLDivElement>(null)
    useProjectDecisionToast(
      {
        onStage: active,
        route: { projectId: 'star' },
        approvalToast: { sessionId: 'request', eventId: 'ask:1', category: 'decision', kind: 'question', questionId: 'one' },
        dismissApprovalToast,
      },
      panel,
      session,
      approval,
      'one',
    )
    return createElement('div', { ref: panel })
  }
  const showRequest = (session: string, active = true, approval?: string) =>
    act(async () => root.render(createElement(Prompt, { session, active, approval })))
  await showRequest('other')
  await showRequest('request', false)
  await showRequest('request', true, 'first-approval')
  expect(notices).toHaveLength(0)
  await showRequest('request')
  notices[0](false)
  await showRequest('other')
  notices[0](true)
  expect(dismissApprovalToast).not.toHaveBeenCalled()
  await showRequest('request')
  notices[1](true)
  expect(dismissApprovalToast).toHaveBeenCalledExactlyOnceWith('ask:1')
})

it('reads the newest page of a session, and once held only asks whether it changed', async () => {
  await show({ card: summary() })
  expect(reads).toMatchObject([{ path: 'tasks/a%2Fb?history=tail', etag: undefined }])
  await act(async () => reads[0]!.answer({ detail: detail('first'), etag: '"1"' }))
  expect(shown('card')).toBe('first')
  const held = seen.get('card')!.detail

  // Back on the page, and unchanged: what is held is shown without another body.
  await show({})
  await show({ card: summary() })
  expect(reads[1]).toMatchObject({ path: 'tasks/a%2Fb?history=tail', etag: '"1"' })
  expect(shown('card')).toBeUndefined()
  await act(async () => reads[1]!.answer({ unchanged: 'host' }))
  expect(seen.get('card')!.detail).toBe(held)

  // Changed: the new page is shown and is what the next read is conditional on.
  await show({ card: summary({ updatedAt: '2026-12-20T00:01:00.000Z' }) })
  await act(async () => reads[2]!.answer({ detail: detail('second'), etag: '"2"' }))
  expect(shown('card')).toBe('second')
  await act(async () => seen.get('card')!.retry())
  expect(reads[3]).toMatchObject({ etag: '"2"' })

  // Another Host instance cannot confirm it, and a refusal forgets it.
  await act(async () => reads[3]!.answer({ unchanged: 'restarted' }))
  expect(reads[4]).toMatchObject({ etag: undefined })
  await act(async () => reads[4]!.answer({ detail: detail('third', 'restarted'), etag: '"3"' }))
  expect(shown('card')).toBe('third')
  await act(async () => seen.get('card')!.retry())
  await act(async () => reads[5]!.refuse(new ApiError(403, 'private-session', 'refused')))
  expect(seen.get('card')!.error).toBe('refused')
  expect(shown('card')).toBeUndefined()
  await act(async () => seen.get('card')!.retry())
  expect(reads[6]).toMatchObject({ etag: undefined })
})

it('shares one read between the cards of a session, until the last of them goes or one asks again', async () => {
  await show({ one: summary(), two: summary(), three: summary() })
  expect(reads).toHaveLength(1)
  await show({ two: summary(), three: summary() })
  expect(reads[0]!.signal.aborted).toBe(false)

  // Asked again after a change of its own, a card does not settle for the read that began before it.
  await act(async () => seen.get('three')!.retry())
  expect(reads).toHaveLength(2)
  await act(async () => reads[1]!.answer({ detail: detail('after'), etag: '"2"' }))
  await act(async () => reads[0]!.answer({ detail: detail('before'), etag: '"1"' }))
  expect(shown('three')).toBe('after')
  expect(shown('two')).toBe('before')

  // A session that moved on is read anew, and a read nobody waits for stops.
  const moved = summary({ updatedAt: '2026-12-20T00:01:00.000Z' })
  await show({ two: moved, three: moved })
  expect(reads).toHaveLength(3)
  await show({})
  expect(reads[2]!.signal.aborted).toBe(true)
  await show({ two: moved })
  expect(reads).toHaveLength(4)
})
