// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileContext, FileDirectoryListing } from '@latch-code/protocol'
import { api } from '../src/core/api.ts'
import { bindSessionCacheAuthority } from '../src/core/sessionCache.ts'
import { FileTree } from '../src/preview/FileTree.tsx'

vi.mock('../src/core/api.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/core/api.ts')>()),
  api: vi.fn(),
}))

const context: FileContext = { kind: 'workspace', workspaceId: 'multi', harnessId: 'standard' }
const roots: FileDirectoryListing['roots'] = [
  { id: 'latch', name: 'latch' },
  { id: 'plugins', name: 'latch-plugins' },
]

function listing(
  rootId: string,
  dir: string,
  entries: Array<{ name: string; kind: 'file' | 'directory' | 'symlink' | 'other' }>,
): FileDirectoryListing {
  return {
    context,
    roots,
    rootId,
    dir,
    truncated: false,
    entries: entries.map(entry => ({ ...entry, size: 0, mtime: 1 })),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

let root: Root | undefined
let container: HTMLElement | undefined

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  bindSessionCacheAuthority('host-a:dev-1:all')
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
  bindSessionCacheAuthority(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.mocked(api).mockReset()
})

const treeitem = (name: string) =>
  Array.from(container!.querySelectorAll<HTMLElement>('[role="treeitem"]')).find(el => el.getAttribute('aria-label') === name)

describe('FileTree branch loading stability', () => {
  it('revalidates cached branches silently on remount without inserting a loading row above existing children', async () => {
    vi.mocked(api).mockImplementation(async path => {
      const url = new URL(path, 'http://localhost')
      const rootId = url.searchParams.get('rootId') ?? 'latch'
      const dir = url.searchParams.get('dir') ?? ''
      if (!url.searchParams.has('rootId')) return listing('latch', '', [])
      if (rootId === 'latch' && dir === '')
        return listing('latch', '', [
          { name: 'apps', kind: 'directory' },
          { name: 'README.md', kind: 'file' },
        ])
      return listing(rootId, dir, [])
    })

    await act(async () => {
      root!.render(createElement(FileTree, { context }))
    })
    await flush()
    expect(treeitem('apps')).toBeDefined()
    expect(container!.querySelector('.ui-loading')).toBeNull()

    // Simulate closing and reopening the right panel.
    await act(async () => root!.unmount())
    root = createRoot(container!)

    const rootsPending = deferred<FileDirectoryListing>()
    const latchPending = deferred<FileDirectoryListing>()
    vi.mocked(api).mockImplementation(path => {
      const url = new URL(path, 'http://localhost')
      if (!url.searchParams.has('rootId')) return rootsPending.promise
      if (url.searchParams.get('rootId') === 'latch' && url.searchParams.get('dir') === '') return latchPending.promise
      return Promise.resolve(listing(url.searchParams.get('rootId')!, url.searchParams.get('dir') ?? '', []))
    })

    await act(async () => {
      root!.render(createElement(FileTree, { context }))
    })
    expect(treeitem('apps')).toBeDefined()
    expect(container!.querySelector('.ui-loading')).toBeNull()

    await act(async () => {
      rootsPending.resolve(listing('latch', '', []))
    })
    await flush()

    // While the already-cached branch is revalidating, no loading row may appear above its children.
    expect(treeitem('apps')).toBeDefined()
    expect(container!.querySelector('.ui-loading')).toBeNull()
    expect(container!.textContent).not.toContain('正在读取 latch')

    await act(async () => {
      latchPending.resolve(
        listing('latch', '', [
          { name: 'apps', kind: 'directory' },
          { name: 'added.ts', kind: 'file' },
        ]),
      )
    })
    await flush()
    expect(treeitem('added.ts')).toBeDefined()
    expect(container!.querySelector('.ui-loading')).toBeNull()
  })

  it('revalidates expanded branches silently on revision changes without flashing a loading row', async () => {
    vi.mocked(api).mockImplementation(async path => {
      const url = new URL(path, 'http://localhost')
      if (!url.searchParams.has('rootId')) return listing('latch', '', [])
      return listing('latch', '', [{ name: 'apps', kind: 'directory' }])
    })

    await act(async () => {
      root!.render(createElement(FileTree, { context, revision: 1 }))
    })
    await flush()
    expect(treeitem('apps')).toBeDefined()

    const rootsPending = deferred<FileDirectoryListing>()
    const latchPending = deferred<FileDirectoryListing>()
    vi.mocked(api).mockImplementation(path => {
      const url = new URL(path, 'http://localhost')
      return url.searchParams.has('rootId') ? latchPending.promise : rootsPending.promise
    })

    await act(async () => {
      root!.render(createElement(FileTree, { context, revision: 2 }))
    })
    await act(async () => {
      rootsPending.resolve(listing('latch', '', []))
    })
    await flush()

    expect(treeitem('apps')).toBeDefined()
    expect(container!.querySelector('.ui-loading')).toBeNull()
    expect(container!.textContent).not.toContain('正在读取 latch')

    await act(async () => {
      latchPending.resolve(
        listing('latch', '', [
          { name: 'apps', kind: 'directory' },
          { name: 'changed.ts', kind: 'file' },
        ]),
      )
    })
    await flush()
    expect(treeitem('changed.ts')).toBeDefined()
  })

  it('still shows the inline loading indicator when expanding an unloaded folder or retrying a failed folder', async () => {
    const appsPending = deferred<FileDirectoryListing>()
    const retryPending = deferred<FileDirectoryListing>()
    let appsAttempts = 0
    vi.mocked(api).mockImplementation(path => {
      const url = new URL(path, 'http://localhost')
      const dir = url.searchParams.get('dir') ?? ''
      if (!url.searchParams.has('rootId')) return Promise.resolve(listing('latch', '', []))
      if (dir === '') return Promise.resolve(listing('latch', '', [{ name: 'apps', kind: 'directory' }]))
      if (dir === 'apps') {
        appsAttempts++
        return appsAttempts === 1 ? appsPending.promise : retryPending.promise
      }
      return Promise.resolve(listing('latch', dir, []))
    })

    await act(async () => {
      root!.render(createElement(FileTree, { context }))
    })
    await flush()

    // First expand of cold folder shows inline loading.
    await act(async () => {
      treeitem('apps')!.click()
    })
    expect(container!.textContent).toContain('正在读取 apps…')

    // Failing the cold load replaces loading with the error and retry button.
    await act(async () => {
      appsPending.reject(new Error('读取失败'))
    })
    await flush()
    expect(container!.textContent).not.toContain('正在读取 apps…')
    const retry = Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find(button => button.textContent === '重试')
    expect(retry).toBeDefined()

    // Retrying a failed (unloaded) folder shows inline loading again until it succeeds.
    await act(async () => {
      retry!.click()
    })
    expect(container!.textContent).toContain('正在读取 apps…')

    await act(async () => {
      retryPending.resolve(listing('latch', 'apps', [{ name: 'index.ts', kind: 'file' }]))
    })
    await flush()
    expect(container!.textContent).not.toContain('正在读取 apps…')
    expect(treeitem('index.ts')).toBeDefined()
  })

  it('keeps a folder expanded when opened on a warm tree before roots revalidation finishes', async () => {
    vi.mocked(api).mockImplementation(async path => {
      const url = new URL(path, 'http://localhost')
      const rootId = url.searchParams.get('rootId') ?? 'latch'
      if (!url.searchParams.has('rootId')) return listing('latch', '', [])
      if (rootId === 'latch') return listing('latch', '', [{ name: 'apps', kind: 'directory' }])
      return listing('plugins', '', [{ name: 'plugin.json', kind: 'file' }])
    })

    await act(async () => {
      root!.render(createElement(FileTree, { context }))
    })
    await flush()
    expect(treeitem('apps')).toBeDefined()

    await act(async () => root!.unmount())
    root = createRoot(container!)

    const rootsPending = deferred<FileDirectoryListing>()
    vi.mocked(api).mockImplementation(path => {
      const url = new URL(path, 'http://localhost')
      if (!url.searchParams.has('rootId')) return rootsPending.promise
      const rootId = url.searchParams.get('rootId')!
      if (rootId === 'latch') return Promise.resolve(listing('latch', '', [{ name: 'apps', kind: 'directory' }]))
      return Promise.resolve(listing('plugins', '', [{ name: 'plugin.json', kind: 'file' }]))
    })

    await act(async () => {
      root!.render(createElement(FileTree, { context }))
    })

    // User immediately expands latch-plugins from the warm cached tree before roots revalidation settles.
    await act(async () => {
      treeitem('latch-plugins')!.click()
    })
    await flush()
    expect(treeitem('plugin.json')).toBeDefined()

    await act(async () => {
      rootsPending.resolve(listing('latch', '', []))
    })
    await flush()

    expect(treeitem('latch-plugins')!.getAttribute('aria-expanded')).toBe('true')
    expect(treeitem('plugin.json')).toBeDefined()
  })
})
