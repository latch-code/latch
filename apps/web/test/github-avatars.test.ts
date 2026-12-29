// @vitest-environment happy-dom
import { act, createElement, memo, useMemo, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageLink } from '../src/components/MessageLink.tsx'
import { bindGitHubAvatarAuthority } from '../src/core/githubAvatars.ts'
import { bindGitHubLinkSummaryAuthority, GitHubLinkScopeContext, seedGitHubLinkSummary } from '../src/core/githubLinkSummaries.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { fakeHostApi } from './host-api.ts'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
if (!('showPopover' in HTMLElement.prototype)) Object.assign(HTMLElement.prototype, { showPopover: vi.fn(), hidePopover: vi.fn() })

function mount(element: ReactElement) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  act(() => {
    root.render(element)
  })
  return {
    container,
    rerender(next: ReactElement) {
      act(() => {
        root.render(next)
      })
    },
    unmount() {
      act(() => {
        root.unmount()
      })
      container.remove()
    },
  }
}

describe('GitHub author avatars in MessageLink', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    bindGitHubLinkSummaryAuthority('host-1:dev-1:all')
    bindGitHubAvatarAuthority('host-1:dev-1:all')
  })

  afterEach(() => {
    bindGitHubLinkSummaryAuthority(null)
    bindGitHubAvatarAuthority(null)
    vi.useRealTimers()
  })

  it('prefetches Host-cached avatars on pointer enter without extra link renders, falls back on error/non-raster bytes, and revokes blob URLs on authority change', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]).buffer
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:latch-avatar-1')
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const api = fakeHostApi()
    api.mockImplementation(async (path: string) => {
      if (path === 'github/avatars/Nirvana-Jie') return pngBytes
      if (path === 'github/avatars/bad-bytes') return new TextEncoder().encode('<svg/>').buffer
      throw new Error('404')
    })
    seedGitHubLinkSummary(
      api,
      {
        host: 'github.com',
        owner: 'latch-code',
        name: 'latch',
        kind: 'pull',
        number: 125,
        title: 'feat(repo): one needs-you list',
        state: 'merged',
        author: 'Nirvana-Jie',
      },
      '2026-12-29T00:00:00.000Z',
    )
    seedGitHubLinkSummary(
      api,
      {
        host: 'github.com',
        owner: 'latch-code',
        name: 'latch',
        kind: 'pull',
        number: 126,
        title: 'Reject non-raster avatar',
        state: 'open',
        author: 'bad-bytes',
      },
      '2026-12-29T00:00:00.000Z',
    )

    let linkRowRenders = 0
    const SettledLinks = memo(function SettledLinks() {
      linkRowRenders++
      return createElement(
        'div',
        null,
        createElement(MessageLink, { href: 'https://github.com/latch-code/latch/pull/125', label: 'PR #125' }, 'PR #125'),
        createElement(MessageLink, { href: 'https://github.com/latch-code/latch/pull/126', label: 'PR #126' }, 'PR #126'),
      )
    })

    function Shell({ tick }: { tick: number }) {
      const scope = useMemo(() => ({ sessionId: 'sess-1', enabled: true, avatars: true }), [])
      return createElement(HostScope, {
        api,
        children: createElement(
          GitHubLinkScopeContext.Provider,
          { value: scope },
          createElement('div', { 'data-tick': tick }, createElement(SettledLinks)),
        ),
      })
    }

    const view = mount(createElement(Shell, { tick: 0 }))
    try {
      expect(linkRowRenders).toBe(1)
      // Unhovered settled links make zero avatar requests and do not re-render on streaming shell ticks.
      for (let tick = 1; tick <= 5; tick++) view.rerender(createElement(Shell, { tick }))
      expect(linkRowRenders).toBe(1)
      expect(api).not.toHaveBeenCalled()

      const links = view.container.querySelectorAll('a')
      const firstLink = links[0]!
      const secondLink = links[1]!

      // Pointer enter prefetches during the 400ms hover delay so frame 1 already shows the avatar with zero flash.
      act(() => {
        firstLink.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: 10, clientY: 10 }))
        firstLink.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false, pointerType: 'mouse', clientX: 10, clientY: 10 }))
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(linkRowRenders).toBe(1)
      expect(api).toHaveBeenCalledWith('github/avatars/Nirvana-Jie', expect.objectContaining({ response: 'bytes' }))

      // Tooltip opens at 400ms with the blob URL synchronously ready on its very first render.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450)
      })
      const img = document.body.querySelector('.message-link-avatar img') as HTMLImageElement | null
      expect(img?.getAttribute('src')).toBe('blob:latch-avatar-1')
      expect(api.mock.calls.filter(([path]) => path === 'github/avatars/Nirvana-Jie')).toHaveLength(1)

      // Decode error falls back to initial letter and revokes the broken blob URL.
      act(() => {
        img!.dispatchEvent(new Event('error'))
      })
      expect(document.body.querySelector('.message-link-avatar img')).toBeNull()
      expect(document.body.querySelector('.message-link-avatar')?.textContent).toBe('N')
      expect(revokeUrl).toHaveBeenCalledWith('blob:latch-avatar-1')

      // Non-raster bytes from Host are rejected client-side and stay on the initial badge.
      act(() => {
        firstLink.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        secondLink.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: 20, clientY: 20 }))
        secondLink.dispatchEvent(new PointerEvent('pointerenter', { bubbles: false, pointerType: 'mouse', clientX: 20, clientY: 20 }))
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(450)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(document.body.querySelector('.message-link-avatar img')).toBeNull()
      expect(document.body.querySelector('.message-link-avatar')?.textContent).toBe('B')
      expect(createUrl).toHaveBeenCalledTimes(1)

      // Re-fetch with a new blob URL under another author and verify authority change revokes it.
      createUrl.mockReturnValueOnce('blob:latch-avatar-2')
      api.mockResolvedValueOnce(pngBytes)
      seedGitHubLinkSummary(
        api,
        {
          host: 'github.com',
          owner: 'latch-code',
          name: 'latch',
          kind: 'pull',
          number: 127,
          title: 'Authority clear check',
          state: 'open',
          author: 'octocat',
        },
        '2026-12-29T00:00:00.000Z',
      )
      const third = mount(
        createElement(HostScope, {
          api,
          children: createElement(
            GitHubLinkScopeContext.Provider,
            { value: { sessionId: 'sess-1', enabled: true, avatars: true } },
            createElement(MessageLink, { href: 'https://github.com/latch-code/latch/pull/127', label: 'PR #127' }, 'PR #127'),
          ),
        }),
      )
      try {
        const thirdLink = third.container.querySelector('a')!
        act(() => {
          thirdLink.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', clientX: 30, clientY: 30 }))
        })
        await act(async () => {
          await Promise.resolve()
        })
        bindGitHubAvatarAuthority('host-2:dev-2:all')
        expect(revokeUrl).toHaveBeenCalledWith('blob:latch-avatar-2')
      } finally {
        third.unmount()
      }
    } finally {
      createUrl.mockRestore()
      revokeUrl.mockRestore()
      view.unmount()
    }
  })
})
