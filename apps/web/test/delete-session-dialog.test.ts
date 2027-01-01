// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskSummary, WorktreeBundleInventory } from '@latch-code/protocol'
import { DeleteSessionDialog, deleteSessionToast } from '../src/components/DeleteSessionDialog.tsx'

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
const onDeleted = vi.fn(async () => {})
const button = (label: string) => [...container.querySelectorAll('button')].find(item => item.textContent === label)!
const checkbox = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')
const preview = (count: number, planHash = 'b'.repeat(64), skipped = 0) =>
  Response.json({ planHash, remove: count, bytes: count * 6, skipped, removes: [], notRemoved: [] })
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

const pristineBundle = (branch = 'latch/20270101-abcd'): WorktreeBundleInventory => ({
  slots: [
    {
      folderId: 'f1',
      folderName: 'repo-web',
      branch,
      inventory: {
        name: '20270101-abcd',
        branch,
        folderId: 'f1',
        folderName: 'repo-web',
        staged: 0,
        unstaged: 0,
        untracked: 0,
        files: 0,
        ignored: 0,
        digest: 'c'.repeat(64),
        ownBranch: true,
        merged: { into: 'default', ref: 'main' },
        tier: 'pristine',
      },
    },
  ],
  summary: { total: 1, active: 1, pristine: 1, mergedClean: 0, committedUnmerged: 0, dirty: 0, blocked: 0, busy: 0 },
})

const worktreeTask = {
  id: 'task-wt',
  title: 'worktree session',
  harnessId: 'standard',
  worktree: { branch: 'latch/20270101-abcd' },
} as TaskSummary

it.each([true, false])(
  'separates ignored directories from changes and only adds explicitly reviewed worktrees (clean=%s)',
  async defaultClean => {
    const bundle = pristineBundle()
    const clean = bundle.slots[0]!
    bundle.slots.push(
      {
        folderId: 'generated',
        folderName: 'latch',
        inventory: {
          ...clean.inventory!,
          tier: 'dirty',
          ownBranch: false,
          merged: undefined,
          ignored: 46958,
          generatedFolders: { dependencies: 44732, builds: 858, tests: 1368 },
        },
      },
      {
        folderId: 'local',
        folderName: 'private',
        inventory: { ...clean.inventory!, tier: 'dirty', ignored: 2, includeIgnored: 1, ignoredExample: 'local.config' },
      },
    )
    bundle.summary = { ...bundle.summary, active: 3, total: 3, dirty: 2 }
    const writes: unknown[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/preview')) return preview(42, undefined, 1)
      if (url.endsWith('/worktrees?preview=1')) return Response.json(bundle)
      writes.push(JSON.parse(String(init?.body)))
      if (writes.length === 1) throw new TypeError('connection lost')
      return Response.json({ deleted: true })
    })
    await act(async () =>
      root.render(
        createElement(DeleteSessionDialog, {
          task: worktreeTask,
          harnesses: [],
          canCheckOutputs: true,
          authority: 'all',
          missingFromCompleteList: false,
          defaultClean,
          onClose: vi.fn(),
          onDeleted,
        }),
      ),
    )
    const summary = container.querySelector('.worktree-delete-summary')!
    expect(summary.textContent).not.toContain('有未提交改动')
    expect(summary.textContent).toContain('0 个未提交')
    expect(summary.textContent).toContain('46,958')
    expect(summary.textContent).toContain('node_modules')
    expect(summary.textContent).toContain('44,732')
    expect(summary.textContent).toContain('local.config')
    const checks = summary.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    expect(checks).toHaveLength(1)
    const release = checks[0]!
    expect(release.checked).toBe(false)
    act(() => checkbox()!.click())
    act(() => release.click())
    const chosen = () => container.querySelector('[role="radio"][aria-checked="true"]')!.textContent!
    expect(chosen()).toContain(defaultClean ? '释放 2 个' : '释放 1 个')
    act(() => release.click())
    expect(chosen()).toContain(defaultClean ? '释放 1 个' : '保留工作树')
    expect(container.textContent).toContain(defaultClean ? '单独清理时会跳过 1 个' : '保留 1 个已修改或无法校验的临时产物。')
    act(() => release.click())
    expect(container.textContent).toContain('单独清理时会跳过 1 个')
    expect(container.textContent).toContain('所选工作树内的文件会随工作树一起删除')
    await act(async () => button('删除并清理').click())
    expect(release.disabled).toBe(true)
    await act(async () => button('重试删除').click())
    expect(writes[1]).toEqual(writes[0])
    expect(writes[0]).toMatchObject({
      temporaryOutputs: { confirm: 'b'.repeat(64) },
      worktree: {
        mode: 'selected',
        slots: [
          ...(defaultClean ? [{ folderId: 'f1', digest: 'c'.repeat(64), deleteBranch: true }] : []),
          { folderId: 'generated', discard: 46958, digest: 'c'.repeat(64), deleteBranch: false },
        ],
      },
    })
  },
)

it.each(['unchecked', 'changed', 'confirmed'])('binds release to the reviewed repositories with temporary cleanup (%s)', async choice => {
  const bundle = pristineBundle()
  const inventory = {
    ...bundle.slots[0]!.inventory!,
    folderId: 'artifacts',
    ignored: 1,
    tier: 'dirty' as const,
    previewOnly: true as const,
    generatedFolders: { dependencies: 0, builds: 0, tests: 1 },
  }
  bundle.slots.push({ folderId: 'artifacts', folderName: 'repo-api', inventory })
  bundle.summary = { ...bundle.summary, total: 2, active: 2, dirty: 1 }
  let resolveReview!: (response: Response) => void
  const reviewed = new Promise<Response>(resolve => {
    resolveReview = resolve
  })
  const writes: unknown[] = []
  const reviews = vi.fn(() => reviewed)
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/preview')) return preview(1)
    if (url.endsWith('/worktrees?preview=1')) return Response.json(bundle)
    if (url.endsWith('/worktree?folderId=artifacts')) return reviews()
    writes.push(JSON.parse(String(init?.body)))
    return Response.json({ deleted: true })
  })
  await act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: worktreeTask,
        harnesses: [],
        canCheckOutputs: true,
        authority: 'all',
        missingFromCompleteList: false,
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )
  act(() => checkbox()!.click())
  expect(reviews).not.toHaveBeenCalled()
  if (choice !== 'unchecked') {
    act(() => container.querySelector<HTMLInputElement>('.worktree-delete-summary input')!.click())
    expect(button('检查中…').getAttribute('aria-disabled')).toBe('true')
    await act(async () =>
      resolveReview(
        Response.json({
          ...inventory,
          previewOnly: undefined,
          digest: 'd'.repeat(64),
          listingDigest: choice === 'changed' ? 'e'.repeat(64) : inventory.digest,
        }),
      ),
    )
    expect(reviews).toHaveBeenCalledOnce()
    if (choice === 'changed') {
      expect(container.textContent).toContain('请重新检查')
      expect(container.querySelector('.worktree-delete-summary')).toBeNull()
      expect(writes).toHaveLength(0)
      return
    }
  }
  await act(async () => button('删除并清理').click())
  // Cleaning the sole output in the unchecked repo must not make it eligible for automatic release.
  expect(writes).toMatchObject([
    {
      temporaryOutputs: { confirm: 'b'.repeat(64) },
      worktree: {
        mode: 'selected',
        slots: [
          { folderId: 'f1', digest: 'c'.repeat(64) },
          ...(choice === 'confirmed' ? [{ folderId: 'artifacts', discard: 1, digest: 'd'.repeat(64) }] : []),
        ],
      },
    },
  ])
})

it('keeps worktree choices and button label frozen if SSE removes the task mid-deletion, and disables delete while inspecting', async () => {
  let resolveWorktrees!: (res: Response) => void
  let resolveDelete!: (res: Response) => void
  const deletePayloads: unknown[] = []
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
    if (url.endsWith('/preview')) return Promise.resolve(preview(0))
    if (url.endsWith('/worktrees?preview=1'))
      return new Promise<Response>(resolve => {
        resolveWorktrees = resolve
      })
    expect(init?.method).toBe('DELETE')
    deletePayloads.push(init?.body ? JSON.parse(String(init.body)) : undefined)
    return new Promise<Response>(resolve => {
      resolveDelete = resolve
    })
  })

  const onClose = vi.fn()
  const renderWt = (authority = 'all', missingFromCompleteList = false, defaultClean = true) =>
    act(async () =>
      root.render(
        createElement(DeleteSessionDialog, {
          task: worktreeTask,
          harnesses: [],
          canCheckOutputs: authority === 'all' && !missingFromCompleteList,
          defaultClean,
          authority,
          missingFromCompleteList,
          onClose,
          onDeleted,
        }),
      ),
    )

  await renderWt()
  // While worktree inventory is loading, the destructive button is aria-disabled and ignores clicks.
  const checkingBtn = button('检查中…')
  expect(checkingBtn).toBeDefined()
  expect(checkingBtn.getAttribute('aria-disabled')).toBe('true')
  act(() => checkingBtn.click())
  expect(deletePayloads).toHaveLength(0)
  expect(container.querySelector('.worktree-delete-skeleton-cards')).not.toBeNull()

  await act(async () => resolveWorktrees(Response.json(pristineBundle())))
  expect(container.querySelector('.worktree-delete-summary')?.textContent).toContain('latch/20270101-abcd')
  expect(container.querySelector('.worktree-choice-group')).not.toBeNull()
  const submitBtn = button('删除并清理')
  expect(submitBtn.disabled).toBe(false)

  // Start DELETE and keep it in-flight.
  act(() => submitBtn.click())
  expect(deletePayloads).toHaveLength(1)
  expect(deletePayloads[0]).toEqual({ worktree: { mode: 'clean', requestId: expect.any(String) } })
  expect(button('正在删除并清理…')).toBeDefined()
  expect(container.querySelector('.worktree-delete-progress')).not.toBeNull()

  // Simulate SSE removing the task from snapshot.tasks while DELETE is still running (same authority).
  await renderWt('all', true)
  // Dialog MUST NOT collapse or flip button back to "删除"!
  expect(container.querySelector('.worktree-choice-group')).not.toBeNull()
  expect(container.querySelector('.worktree-delete-progress')).not.toBeNull()
  expect(button('正在删除并清理…')).toBeDefined()

  const deleteResult = {
    deleted: true as const,
    worktrees: {
      results: [{ folderId: 'f1', folderName: 'repo-web', name: '20270101-abcd', removed: true, discarded: 0, branch: 'deleted' as const }],
      removedCount: 1,
      keptCount: 0,
      branchesDeleted: 1,
    },
  }
  await act(async () => resolveDelete(Response.json(deleteResult)))
  expect(onClose).toHaveBeenCalledOnce()
  expect(onDeleted).toHaveBeenCalledWith(deleteResult)
})

it('unmounts protected worktree state immediately when authority narrows while a delete is pending', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) return preview(0)
    if (url.endsWith('/worktrees?preview=1')) return Response.json(pristineBundle())
    throw new TypeError('connection lost')
  })

  const renderWt = (authority = 'all', missingFromCompleteList = false) =>
    act(async () =>
      root.render(
        createElement(DeleteSessionDialog, {
          task: worktreeTask,
          harnesses: [],
          canCheckOutputs: authority === 'all' && !missingFromCompleteList,
          authority,
          missingFromCompleteList,
          onClose: vi.fn(),
          onDeleted,
        }),
      ),
    )

  await renderWt('all', false)
  expect(container.querySelector('.worktree-choice-group')).not.toBeNull()
  await act(async () => button('删除并清理').click())
  // Still same authority while retrying: choices stay frozen & disabled.
  expect(container.querySelector('.worktree-choice-group')).not.toBeNull()
  // Authority narrows: protected worktree details MUST unmount immediately.
  await renderWt('work', true)
  expect(container.querySelector('.worktree-choice-group')).toBeNull()
  expect(container.querySelector('.worktree-delete-summary')).toBeNull()
  expect(container.textContent).toContain('设备权限已变化')
  expect(button('重试删除').getAttribute('aria-disabled')).toBe('true')
})

it('respects defaultClean=false and recovers from worktree inspection errors', async () => {
  let wtCalls = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) return preview(0)
    if (url.endsWith('/worktrees?preview=1')) {
      wtCalls += 1
      if (wtCalls === 1) return Response.json({ error: 'worktree-read-failed' }, { status: 500 })
      return Response.json(pristineBundle())
    }
    return Response.json({ deleted: true })
  })

  await act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: worktreeTask,
        harnesses: [],
        canCheckOutputs: true,
        defaultClean: false,
        authority: 'all',
        missingFromCompleteList: false,
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )

  // First call failed: user gets a warning + retry button, and is NOT blocked from deleting the session.
  expect(container.textContent).toContain('暂时无法检查会话工作树')
  expect(button('删除').disabled).toBe(false)

  await act(async () => button('重新检查').click())
  expect(wtCalls).toBe(2)
  // defaultClean=false must pre-select "保留工作树", NOT "同时释放空白/已合并工作树".
  const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
  const keepRadio = radios.find(el => el.textContent?.includes('保留工作树'))!
  expect(keepRadio.getAttribute('aria-checked')).toBe('true')
  expect(button('删除')).toBeDefined()
})

it('formats concise post-delete toasts for worktree outcomes', () => {
  expect(deleteSessionToast()).toEqual({ text: '会话已删除', tone: 'ok' })
  expect(
    deleteSessionToast({
      deleted: true,
      worktrees: {
        results: [{ folderId: 'f1', folderName: 'a', name: '20270101-abcd', removed: true, discarded: 0, branch: 'deleted' }],
        removedCount: 1,
        keptCount: 0,
        branchesDeleted: 1,
      },
    }),
  ).toEqual({ text: '会话已删除，已释放 1 个工作树和 1 个分支', tone: 'ok' })
  expect(
    deleteSessionToast({
      deleted: true,
      worktrees: {
        results: [
          { folderId: 'f1', folderName: 'a', name: '20270101-abcd', removed: true, discarded: 0, branch: 'deleted' },
          { folderId: 'f2', folderName: 'b', name: '20270101-abcd', removed: false, discarded: 0, branch: 'kept' },
        ],
        removedCount: 1,
        keptCount: 1,
        branchesDeleted: 1,
      },
    }),
  ).toEqual({ text: '会话已删除，已释放 1 个工作树，其余 1 个保留在项目残留中', tone: 'ok' })
  expect(
    deleteSessionToast({
      deleted: true,
      worktrees: {
        results: [
          { folderId: 'f1', folderName: 'a', name: '20270101-abcd', removed: true, discarded: 0, branch: 'kept' },
          { folderId: 'f2', folderName: 'b', name: '20270101-abcd', removed: false, discarded: 0, branch: 'none', error: 'locked' },
        ],
        removedCount: 1,
        keptCount: 1,
        branchesDeleted: 0,
      },
    }),
  ).toEqual({ text: '会话已删除，已释放 1 个工作树；另有 1 个未能释放，已保留在项目残留中', tone: 'error' })
})

it('treats 404 worktree-not-found on borrowed worktrees cleanly without showing an error banner', async () => {
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) return preview(0)
    if (url.endsWith('/worktrees?preview=1')) return Response.json({ error: 'worktree-not-found' }, { status: 404 })
    return Response.json({ deleted: true })
  })

  await act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: worktreeTask,
        harnesses: [],
        canCheckOutputs: true,
        authority: 'all',
        missingFromCompleteList: false,
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )

  expect(container.textContent).not.toContain('暂时无法检查会话工作树')
  expect(container.querySelector('.worktree-delete-section')).toBeNull()
  expect(button('删除').disabled).toBe(false)
})

it('shows repo folder name for partial multi-repo bundles and surfaces per-slot inspection errors', async () => {
  const partialBundle: WorktreeBundleInventory = {
    bundleId: '20270101-abcd',
    slots: [
      { folderId: 'f1', folderName: 'repo-web', branch: 'latch/20270101-abcd', removed: true },
      {
        folderId: 'f2',
        folderName: 'repo-api',
        branch: 'latch/20270101-abcd',
        inventory: pristineBundle().slots[0]!.inventory!,
      },
      {
        folderId: 'f3',
        folderName: 'repo-docs',
        branch: 'latch/20270101-abcd',
        error: '这个工作树已不属于这个会话。',
      },
    ],
    summary: { total: 3, active: 2, pristine: 1, mergedClean: 0, committedUnmerged: 0, dirty: 0, blocked: 0, busy: 0 },
  }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) return preview(0)
    if (url.endsWith('/worktrees?preview=1')) return Response.json(partialBundle)
    return Response.json({ deleted: true })
  })

  await act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: worktreeTask,
        harnesses: [],
        canCheckOutputs: true,
        authority: 'all',
        missingFromCompleteList: false,
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )

  const summaryEl = container.querySelector('.worktree-delete-summary')!
  expect(summaryEl.textContent).toContain('repo-api')
  expect(summaryEl.textContent).toContain('repo-docs')
  expect(summaryEl.textContent).toContain('这个工作树已不属于这个会话。')

  // Switching to manual selection still shows the errored slot as a blocked card.
  const selectedRadio = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(el =>
    el.textContent?.includes('自主选择释放项'),
  )!
  act(() => selectedRadio.click())
  const bundleList = container.querySelector('.worktree-bundle-list')!
  expect(bundleList.textContent).toContain('repo-api')
  expect(bundleList.textContent).toContain('repo-docs')
  expect(bundleList.textContent).toContain('这个工作树已不属于这个会话。')
})

it('preserves chosen worktree cleanup when retrying after temporaryOutputsRemoved and toggles onDeletingChange', async () => {
  const writes: RequestInit[] = []
  const deletingStates: boolean[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/preview')) return preview(2)
    if (url.endsWith('/worktrees?preview=1')) return Response.json(pristineBundle())
    writes.push(init)
    if (writes.length === 1) throw new TypeError('connection lost')
    if (writes.length === 2) return Response.json({ error: 'request-in-progress', temporaryOutputsRemoved: 2 }, { status: 409 })
    return Response.json({ deleted: true })
  })

  await act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: worktreeTask,
        harnesses: [],
        canCheckOutputs: true,
        authority: 'all',
        missingFromCompleteList: false,
        onDeletingChange: active => deletingStates.push(active),
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )

  act(() => checkbox()!.click())
  await act(async () => button('删除并清理').click())
  expect(deletingStates).toEqual([true])
  // Retry 1 receives 409 request-in-progress with temporaryOutputsRemoved: 2 -> pending must keep worktree choice.
  await act(async () => button('重试删除').click())
  // Retry 2 must drop temporaryOutputs while preserving the original worktree requestId & mode.
  await act(async () => button('重试删除').click())
  const firstBody = JSON.parse(String(writes[0]?.body)) as { temporaryOutputs?: unknown; worktree?: { mode: string; requestId: string } }
  const thirdBody = JSON.parse(String(writes[2]?.body)) as { temporaryOutputs?: unknown; worktree?: { mode: string; requestId: string } }
  expect(firstBody.temporaryOutputs).toBeDefined()
  expect(firstBody.worktree?.mode).toBe('clean')
  expect(thirdBody.temporaryOutputs).toBeUndefined()
  expect(thirdBody.worktree).toEqual(firstBody.worktree)
  expect(onDeleted).toHaveBeenCalledOnce()
})

it('excludes busy pristine worktrees from clean auto-release so the choice cards never contradict the summary', async () => {
  const busyBundle: WorktreeBundleInventory = {
    slots: [
      {
        ...pristineBundle().slots[0]!,
        inventory: { ...pristineBundle().slots[0]!.inventory!, busy: 'delivery' },
      },
    ],
    summary: { total: 1, active: 1, pristine: 1, mergedClean: 0, committedUnmerged: 0, dirty: 0, blocked: 0, busy: 1 },
  }
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) return preview(0)
    if (url.endsWith('/worktrees?preview=1')) return Response.json(busyBundle)
    return Response.json({ deleted: true })
  })

  await act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: worktreeTask,
        harnesses: [],
        canCheckOutputs: true,
        defaultClean: true,
        authority: 'all',
        missingFromCompleteList: false,
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )

  expect(container.querySelector('.worktree-delete-summary')?.textContent).toContain('交付进行中，将保留')
  const radios = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
  expect(radios.some(el => el.textContent?.includes('同时释放空白/已合并工作树'))).toBe(false)
  // When every active worktree is busy/blocked, do not offer a dead "自主选择释放项" radio card either.
  expect(radios.some(el => el.textContent?.includes('自主选择释放项'))).toBe(false)
  expect(radios).toHaveLength(1)
  const keepRadio = radios.find(el => el.textContent?.includes('保留工作树'))!
  expect(keepRadio.getAttribute('aria-checked')).toBe('true')
  expect(button('删除')).toBeDefined()
})

it('uses single-repo wording in manual choice for single-repo worktrees and keeps frozen state if check flags flicker during pending retry', async () => {
  let previewCalls = 0
  let wtCalls = 0
  let deleteCalls = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) {
      previewCalls += 1
      return preview(0)
    }
    if (url.endsWith('/worktrees?preview=1')) {
      wtCalls += 1
      return Response.json(pristineBundle())
    }
    deleteCalls += 1
    if (deleteCalls === 1) throw new TypeError('connection lost')
    return Response.json({ deleted: true })
  })

  const renderWt = (canCheck: boolean) =>
    act(async () =>
      root.render(
        createElement(DeleteSessionDialog, {
          task: worktreeTask,
          harnesses: [],
          canCheckOutputs: canCheck,
          canCheckWorktrees: canCheck,
          authority: 'all',
          missingFromCompleteList: !canCheck,
          onClose: vi.fn(),
          onDeleted,
        }),
      ),
    )

  await renderWt(true)
  expect(previewCalls).toBe(1)
  expect(wtCalls).toBe(1)
  const selectedRadio = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(el =>
    el.textContent?.includes('自主选择释放项'),
  )!
  expect(selectedRadio.textContent).toContain('自定义工作树与分支释放选项')
  expect(selectedRadio.textContent).not.toContain('按仓库勾选')

  // Trigger DELETE -> network drop -> enters pending retry state.
  await act(async () => button('删除并清理').click())
  expect(button('重试删除').getAttribute('aria-disabled')).not.toBe('true')

  // Simulate transient reconnect flicker: canCheck flips true -> false -> true under same authority.
  await renderWt(false)
  await renderWt(true)
  expect(previewCalls).toBe(1)
  expect(wtCalls).toBe(1)
  expect(container.querySelector('.worktree-delete-skeleton-cards')).toBeNull()
  expect(container.querySelector('.worktree-choice-group')).not.toBeNull()
  expect(button('重试删除').getAttribute('aria-disabled')).not.toBe('true')

  await act(async () => button('重试删除').click())
  expect(deleteCalls).toBe(2)
  expect(onDeleted).toHaveBeenCalledOnce()
})

it('supports arrow-key radiogroup navigation and keeps user selection when defaultClean prop updates', async () => {
  let wtCalls = 0
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/preview')) return preview(0)
    if (url.endsWith('/worktrees?preview=1')) {
      wtCalls += 1
      return Response.json(pristineBundle())
    }
    return Response.json({ deleted: true })
  })

  const renderWt = (defaultClean: boolean) =>
    act(async () =>
      root.render(
        createElement(DeleteSessionDialog, {
          task: worktreeTask,
          harnesses: [],
          canCheckOutputs: true,
          defaultClean,
          authority: 'all',
          missingFromCompleteList: false,
          onClose: vi.fn(),
          onDeleted,
        }),
      ),
    )

  await renderWt(true)
  expect(wtCalls).toBe(1)
  const group = container.querySelector<HTMLDivElement>('[role="radiogroup"]')!
  const radios = () => [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')]
  expect(radios()[0]!.getAttribute('aria-checked')).toBe('true')
  expect(radios()[0]!.tabIndex).toBe(0)
  expect(radios()[1]!.tabIndex).toBe(-1)

  act(() => {
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })
  expect(radios()[1]!.getAttribute('aria-checked')).toBe('true')
  expect(radios()[1]!.tabIndex).toBe(0)
  expect(document.activeElement).toBe(radios()[1])

  // Catalog refresh changing defaultClean must NOT re-fetch worktrees or reset the user's "keep" choice.
  await renderWt(false)
  expect(wtCalls).toBe(1)
  expect(radios()[1]!.getAttribute('aria-checked')).toBe('true')
})

it('pre-selects the single dirty worktree when entering manual selection and uses single-repo wording for 1 remaining active slot', async () => {
  const dirtySingleRemaining: WorktreeBundleInventory = {
    bundleId: '20270101-abcd',
    slots: [
      { folderId: 'f1', folderName: 'repo-web', branch: 'latch/20270101-abcd', removed: true },
      {
        folderId: 'f2',
        folderName: 'repo-api',
        branch: 'latch/20270101-abcd',
        inventory: {
          ...pristineBundle().slots[0]!.inventory!,
          folderId: 'f2',
          folderName: 'repo-api',
          files: 2,
          unstaged: 2,
          tier: 'dirty',
        },
      },
    ],
    summary: { total: 2, active: 1, pristine: 0, mergedClean: 0, committedUnmerged: 0, dirty: 1, blocked: 0, busy: 0 },
  }
  const payloads: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/preview')) return preview(0)
    if (url.endsWith('/worktrees?preview=1')) return Response.json(dirtySingleRemaining)
    payloads.push(init?.body ? JSON.parse(String(init.body)) : undefined)
    return Response.json({ deleted: true })
  })

  await act(async () =>
    root.render(
      createElement(DeleteSessionDialog, {
        task: worktreeTask,
        harnesses: [],
        canCheckOutputs: true,
        authority: 'all',
        missingFromCompleteList: false,
        onClose: vi.fn(),
        onDeleted,
      }),
    ),
  )

  // Only 1 active repo remains: manual choice copy should use single-repo wording, not "按仓库勾选".
  expect(container.querySelector('.worktree-delete-summary')?.textContent).toContain('有未提交改动')
  const selectedRadio = [...container.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(el =>
    el.textContent?.includes('自主选择释放项'),
  )!
  expect(selectedRadio.textContent).toContain('自定义工作树与分支释放选项')
  expect(selectedRadio.textContent).not.toContain('按仓库勾选')

  // Switching into manual mode immediately selects the lone dirty worktree and surfaces the discard confirmation gate.
  act(() => selectedRadio.click())
  expect(container.textContent).toContain('确认丢弃 2 个未提交文件')
  expect(button('删除并清理').getAttribute('aria-disabled')).toBe('true')

  // Confirming discard unlocks submission and sends the selected slot with discard + digest.
  const discardLabel = [...container.querySelectorAll('label')].find(el => el.textContent?.includes('确认丢弃 2 个未提交文件'))!
  const discardBox =
    discardLabel.querySelector<HTMLInputElement>('input[type="checkbox"]')
    ?? (discardLabel.htmlFor ? container.querySelector<HTMLInputElement>(`#${CSS.escape(discardLabel.htmlFor)}`) : null)!
  act(() => discardBox.click())
  expect(button('删除并清理').getAttribute('aria-disabled')).not.toBe('true')
  await act(async () => button('删除并清理').click())
  expect(payloads).toHaveLength(1)
  expect(payloads[0]).toMatchObject({
    worktree: {
      mode: 'selected',
      slots: [{ folderId: 'f2', discard: 2, digest: 'c'.repeat(64) }],
    },
  })
})
