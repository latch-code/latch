// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { DeleteSessionDialog } from '../src/components/DeleteSessionDialog.tsx'

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const onDeleted = vi.fn(async () => {})
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent === label)!
const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')
const preview = (count: number, planHash = 'b'.repeat(64)) =>
  Response.json({ planHash, remove: count, bytes: count * 6, skipped: 0, removes: [], notRemoved: [] })
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  onDeleted.mockClear()
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

const render = (authority = 'all', missingFromCompleteList = false) =>
  act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: { id: 'task-1', title: 'test', harnessId: 'standard' } as TaskSummary,
        harnesses: [],
        canCheckOutputs: authority === 'all' && !missingFromCompleteList,
        authority,
        missingFromCompleteList,
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )

it('retries an unknown delete with the reviewed cleanup, then retries only the session after a cleanup receipt', async () => {
  const writes: RequestInit[] = []
  const planHash = 'b'.repeat(64)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/preview')) return preview(2, planHash)
    expect(url).toBe('/link/api/tasks/task-1')
    expect(init.method).toBe('DELETE')
    writes.push(init)
    if (writes.length === 1) throw new TypeError('connection lost')
    if (writes.length === 2) return Response.json({ error: 'request-in-progress' }, { status: 409 })
    if (writes.length === 3) return Response.json({ error: 'internal-error', temporaryOutputsRemoved: 2 }, { status: 500 })
    return Response.json({ deleted: true })
  })
  await render()
  const choose = checkbox()!
  expect(choose.checked).toBe(false)
  act(() => choose.click())
  await act(async () => button('删除并清理').click())
  expect(choose.disabled).toBe(true)
  expect(onDeleted).not.toHaveBeenCalled()
  await act(async () => button('重试删除').click())
  expect(writes[1]?.body).toBe(writes[0]?.body)
  expect(choose.disabled).toBe(true)
  await act(async () => button('重试删除').click())
  expect(writes[2]?.body).toBe(writes[0]?.body)
  expect(JSON.parse(String(writes[0]?.body))).toEqual({ temporaryOutputs: { confirm: planHash, requestId: expect.any(String) } })
  expect(container.textContent).toContain('已清理 2 个临时产物')
  expect(container.querySelector('input[type="checkbox"]')).toBeNull()
  await act(async () => button('重试删除').click())
  expect(writes[3]?.body).toBeUndefined()
  expect(onDeleted).toHaveBeenCalledOnce()
})

it('requires a new choice for the remaining files after a partial cleanup', async () => {
  let previewCount = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) {
      previewCount += 1
      return preview(previewCount === 1 ? 3 : 2)
    }
    return Response.json({ error: 'change-confirm-stale', temporaryOutputsPartiallyRemoved: 1 }, { status: 409 })
  })
  await render()
  act(() => checkbox()!.click())
  await act(async () => button('删除并清理').click())
  expect(onDeleted).not.toHaveBeenCalled()
  expect(checkbox()?.checked).toBe(false)
  expect(container.textContent).toContain('已清理 1 个临时产物')
  expect(container.textContent).toContain('同时清理临时产物（2 个文件')
})

it('settles a lost response only with a missing task and a complete list under the same authority', async () => {
  const writes: RequestInit[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/preview')) return preview(2)
    writes.push(init)
    if (writes.length === 1) throw new TypeError('connection lost')
    return Response.json({ error: 'task-not-found' }, { status: 404 })
  })
  await render()
  act(() => checkbox()!.click())
  await act(async () => button('删除并清理').click())
  await act(async () => button('重试删除').click())
  expect(onDeleted).not.toHaveBeenCalled()
  await render('work', true)
  await act(async () => button('重试删除').click())
  expect(writes).toHaveLength(2)
  expect(onDeleted).not.toHaveBeenCalled()
  await render('all', true)
  await act(async () => button('重试删除').click())
  expect(writes[2]?.body).toBe(writes[0]?.body)
  expect(onDeleted).toHaveBeenCalledOnce()
})

it('loads more paths from the reviewed plan, ignores a closed list’s late page and renews consent when a page is stale', async () => {
  let resolvePage!: (page: Response) => void
  const delayed = new Promise<Response>(resolve => {
    resolvePage = resolve
  })
  const pages: number[] = []
  const hash = 'a'.repeat(64)
  const page = (name: string, total: number) =>
    Response.json({
      planHash: hash,
      remove: total,
      bytes: 24,
      skipped: 0,
      removes: [{ root: 'default', path: name }],
      notRemoved: [],
    })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (body.offset === undefined) return page('first.txt', pages.length ? 1 : 3)
    expect(body.confirm).toBe(hash)
    pages.push(body.offset)
    if (pages.length === 1) return delayed
    if (body.offset === 1) return page('second.txt', 3)
    return Response.json({ error: 'change-confirm-stale' }, { status: 409 })
  })
  await render()
  act(() => checkbox()!.click())
  const details = container.querySelector('details')!
  const toggle = (open: boolean) =>
    act(() => {
      details.open = open
      details.dispatchEvent(new Event('toggle'))
    })
  toggle(true)
  act(() => button('查看更多路径（剩余 2 个）').click())
  toggle(false)
  await act(async () => resolvePage(page('old.txt', 3)))
  expect(container.textContent).not.toContain('old.txt')
  toggle(true)
  await act(async () => button('查看更多路径（剩余 2 个）').click())
  expect(container.textContent).toContain('second.txt')
  await act(async () => button('查看更多路径（剩余 1 个）').click())
  expect(pages).toEqual([1, 1, 2])
  expect(container.textContent).not.toContain('second.txt')
  expect(container.textContent).toContain('临时产物已变化')
  expect(checkbox()?.checked).toBe(false)
  expect(onDeleted).not.toHaveBeenCalled()
})
