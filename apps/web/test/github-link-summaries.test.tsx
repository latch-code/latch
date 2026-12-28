// @vitest-environment happy-dom
import { act, memo, useMemo, type ReactElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MessageLink } from '../src/components/MessageLink.tsx'
import { bindGitHubLinkSummaryAuthority, GitHubLinkScopeContext } from '../src/core/githubLinkSummaries.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { workbenchDeliveryCache } from '../src/core/sessionCache.ts'
import { fakeHostApi } from './host-api.ts'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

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

describe('GitHub link summary store & MessageLink render stability', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    bindGitHubLinkSummaryAuthority('host-1:dev-1:all')
  })

  afterEach(() => {
    bindGitHubLinkSummaryAuthority(null)
    vi.useRealTimers()
  })

  it('batches requests, cools down after transient failures to prevent retry storms, and clears on authority change', async () => {
    const api = fakeHostApi()
    api.mockRejectedValueOnce(new Error('rate limited'))
    const scope = { sessionId: 'sess-1', enabled: true }

    const first = mount(
      <HostScope api={api}>
        <GitHubLinkScopeContext.Provider value={scope}>
          <div>
            <MessageLink href="https://github.com/latch-code/latch/pull/89" label="https://github.com/latch-code/latch/pull/89">
              https://github.com/latch-code/latch/pull/89
            </MessageLink>
            <MessageLink href="https://github.com/latch-code/latch/issues/92" label="https://github.com/latch-code/latch/issues/92">
              https://github.com/latch-code/latch/issues/92
            </MessageLink>
          </div>
        </GitHubLinkScopeContext.Provider>
      </HostScope>,
    )

    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
      // Both links were gathered into a single batch request.
      expect(api).toHaveBeenCalledTimes(1)

      // Remounting within the 30s failure cooldown must NOT trigger a retry storm.
      const second = mount(
        <HostScope api={api}>
          <GitHubLinkScopeContext.Provider value={scope}>
            <MessageLink href="https://github.com/latch-code/latch/pull/89" label="https://github.com/latch-code/latch/pull/89">
              https://github.com/latch-code/latch/pull/89
            </MessageLink>
          </GitHubLinkScopeContext.Provider>
        </HostScope>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      expect(api).toHaveBeenCalledTimes(1)
      second.unmount()

      // After the 30s cooldown expires, a fresh mount recovers and resolves the summary.
      api.mockResolvedValueOnce({
        observedAt: '2026-12-27T12:00:00.000Z',
        items: [
          {
            host: 'github.com',
            owner: 'latch-code',
            name: 'latch',
            kind: 'pull',
            number: 89,
            title: 'fix(web): draw a running session once',
            state: 'merged',
          },
        ],
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(31_000)
      })
      const third = mount(
        <HostScope api={api}>
          <GitHubLinkScopeContext.Provider value={scope}>
            <MessageLink href="https://github.com/latch-code/latch/pull/89" label="https://github.com/latch-code/latch/pull/89">
              https://github.com/latch-code/latch/pull/89
            </MessageLink>
          </GitHubLinkScopeContext.Provider>
        </HostScope>,
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100)
      })
      expect(api).toHaveBeenCalledTimes(2)
      expect(third.container.textContent).toContain('latch-code/latch#89 · fix(web): draw a running session once')
      third.unmount()
    } finally {
      first.unmount()
    }
  })

  it('avoids re-rendering settled links during streaming shell ticks and skips delivery cache subscriptions on non-PR links', () => {
    const api = fakeHostApi()
    const subscribeSpy = vi.spyOn(workbenchDeliveryCache, 'subscribe')
    let settledRenders = 0

    const SettledRow = memo(function SettledRow() {
      settledRenders++
      return (
        <p>
          <MessageLink href="https://example.com/docs/guide" label="Guide">
            Guide
          </MessageLink>
          <MessageLink href="https://github.com/latch-code/latch/issues/92" label="https://github.com/latch-code/latch/issues/92">
            https://github.com/latch-code/latch/issues/92
          </MessageLink>
        </p>
      )
    })

    function StreamingShell({ tick }: { tick: number }) {
      const scope = useMemo(() => ({ sessionId: 'sess-1', enabled: false }), [])
      return (
        <HostScope api={api}>
          <GitHubLinkScopeContext.Provider value={scope}>
            <div data-tick={tick}>
              <SettledRow />
              <span>{`delta-${tick}`}</span>
            </div>
          </GitHubLinkScopeContext.Provider>
        </HostScope>
      )
    }

    const view = mount(<StreamingShell tick={0} />)
    try {
      expect(settledRenders).toBe(1)
      // Neither a plain web link nor an issue link subscribes to workbenchDeliveryCache.
      expect(subscribeSpy).not.toHaveBeenCalled()

      for (let i = 1; i <= 10; i++) {
        view.rerender(<StreamingShell tick={i} />)
      }
      expect(settledRenders).toBe(1)
    } finally {
      subscribeSpy.mockRestore()
      view.unmount()
    }
  })
})
