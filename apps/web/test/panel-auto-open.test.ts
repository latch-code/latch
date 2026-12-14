// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserEvent, BrowserTabState, ShellBrowser } from '../src/core/shell.ts'
import { PanelAutoOpenGuard, isAutoPanelKey } from '../src/panel/panelAutoOpen.ts'
import { parseSimulatorActivity, parseSimulatorDevices, useSimulatorEvents } from '../src/panel/device/useSimulatorEvents.ts'
import { useBrowserTabs } from '../src/panel/browser/useBrowserTabs.ts'
import { SessionPanels } from '../src/components/SessionPanels.tsx'

const A = '11111111-1111-4111-8111-111111111111'
const TAB_A = `brw_${'a'.repeat(22)}`
const TAB_B = `brw_${'b'.repeat(22)}`

const tabState = (title = 'App'): BrowserTabState => ({
  url: 'http://localhost:5173/',
  title,
  loading: false,
  canGoBack: false,
  canGoForward: false,
  zoom: 1,
  crashed: false,
  error: null,
  viewport: { preset: 'fit', rotated: false },
  colorScheme: 'system',
  logs: { errors: 0, warnings: 0, failed: 0 },
})

const cleanups: Array<() => void> = []
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  document.body.innerHTML = ''
})

describe('PanelAutoOpenGuard', () => {
  it('allows auto-open only for the active session on the workbench, and respects manual dismissal per turn', () => {
    const guard = new PanelAutoOpenGuard()
    const base = {
      panel: 'device' as const,
      sessionId: 'ses_1',
      viewingSessionId: 'ses_1',
      runId: 'run_1',
      available: true,
      workbenchActive: true,
      hasModalDialog: false,
    }
    expect(isAutoPanelKey('browser')).toBe(true)
    expect(isAutoPanelKey('device')).toBe(true)
    expect(isAutoPanelKey('changes')).toBe(false)
    expect(guard.canAutoOpen(base)).toBe(true)
    // Never steals focus from another session, a non-session view, or a modal dialog.
    expect(guard.canAutoOpen({ ...base, viewingSessionId: 'ses_2' })).toBe(false)
    expect(guard.canAutoOpen({ ...base, workbenchActive: false })).toBe(false)
    expect(guard.canAutoOpen({ ...base, hasModalDialog: true })).toBe(false)
    expect(guard.canAutoOpen({ ...base, available: false })).toBe(false)

    // Dismissing device suppresses re-opening for this turn only, leaving browser unaffected.
    guard.dismiss('ses_1', 'run_1', 'device')
    expect(guard.canAutoOpen(base)).toBe(false)
    expect(guard.canAutoOpen({ ...base, panel: 'browser' })).toBe(true)
    // A new turn resets the dismissal, and manual reopen clears it in the same turn.
    expect(guard.canAutoOpen({ ...base, runId: 'run_2' })).toBe(true)
    guard.clear('ses_1', 'run_1', 'device')
    expect(guard.canAutoOpen(base)).toBe(true)
  })
})

describe('simulator event parsing', () => {
  it('keeps the newest device action through stale ends, clears it on disconnect and reconnects immediately on resume', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const cancel = vi.fn()
    let events!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        events = controller
      },
      cancel,
    })
    const fetchEvents = vi.fn().mockResolvedValueOnce(new Response(body)).mockRejectedValue(new Error('disconnected'))
    vi.stubGlobal('fetch', fetchEvents)
    let resume!: () => void
    const detach = vi.fn()
    Reflect.set(window, 'latchShell', {
      kind: 'electron',
      lifecycle: {
        onResume(callback: () => void) {
          resume = callback
          return detach
        },
      },
    })
    const reveal = vi.fn()
    function Probe() {
      const { deviceActivities } = useSimulatorEvents(true, reveal)
      const here = deviceActivities.get('ses_1')
      return createElement('span', null, here ? `${here.action} ${here.udid} ${here.active}` : '')
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    const send = (action: string, phase: string, udid?: string) => {
      const data = JSON.stringify({ sessionId: 'ses_1', action, phase, udid, at: 1 })
      events.enqueue(new TextEncoder().encode(`event: activity\ndata: ${data}\n\n`))
    }
    let mounted = true
    try {
      await act(async () => root.render(createElement(Probe)))
      expect(fetchEvents).toHaveBeenCalledOnce()
      const other = '22222222-2222-4222-8222-222222222222'
      await act(async () => {
        send('list', 'start')
        send('tap', 'start', A)
        send('tap', 'start', other)
        send('tap', 'end', A)
        send('swipe', 'end', other)
        await vi.advanceTimersByTimeAsync(2_000)
      })
      expect(host.textContent).toBe(`tap ${other} true`)
      expect(reveal).toHaveBeenCalledTimes(2)
      await act(async () => {
        resume()
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(host.textContent).toBe('')
      expect(cancel).toHaveBeenCalledOnce()
      expect(fetchEvents).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(fetchEvents).toHaveBeenCalledTimes(3)
      act(() => root.unmount())
      mounted = false
      expect(detach).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchEvents).toHaveBeenCalledTimes(3)
    } finally {
      if (mounted) act(() => root.unmount())
      delete window.latchShell
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('validates activity and devices payloads and drops malformed inputs', () => {
    expect(
      parseSimulatorActivity({
        sessionId: 'ses_1',
        udid: A,
        action: 'tap',
        phase: 'start',
        gesture: { kind: 'tap', x: 120.5, y: 340, holdMs: 200 },
        at: 1000,
      }),
    ).toEqual({
      sessionId: 'ses_1',
      udid: A,
      action: 'tap',
      phase: 'start',
      gesture: { kind: 'tap', x: 120.5, y: 340, holdMs: 200 },
      at: 1000,
    })
    expect(
      parseSimulatorActivity({
        sessionId: 'ses_1',
        udid: A,
        action: 'swipe',
        phase: 'start',
        gesture: { kind: 'swipe', fromX: 200, fromY: 600, toX: 200, toY: 200, durationMs: 250 },
        at: 1001,
      }),
    ).toMatchObject({
      action: 'swipe',
      gesture: { kind: 'swipe', fromX: 200, fromY: 600, toX: 200, toY: 200, durationMs: 250 },
    })
    // Invalid action, phase, udid, or out-of-range gesture are ignored/rejected.
    expect(parseSimulatorActivity({ sessionId: 'ses_1', action: 'explode', phase: 'start', at: 1 })).toBeUndefined()
    expect(parseSimulatorActivity({ sessionId: 'ses_1', action: 'tap', phase: 'middle', at: 1 })).toBeUndefined()
    expect(
      parseSimulatorActivity({
        sessionId: 'ses_1',
        udid: 'booted',
        action: 'tap',
        phase: 'start',
        gesture: { kind: 'tap', x: -10, y: 99999 },
        at: 2,
      }),
    ).toEqual({ sessionId: 'ses_1', action: 'tap', phase: 'start', at: 2 })

    expect(parseSimulatorDevices({ reason: 'booted', udid: A, sessionId: 'ses_1', at: 10 })).toEqual({
      reason: 'booted',
      udid: A,
      sessionId: 'ses_1',
      at: 10,
    })
    expect(parseSimulatorDevices({ reason: 'exploded', at: 10 })).toBeUndefined()
  })
})

describe('useBrowserTabs early reveal handling', () => {
  it('remembers a reveal or reveal-panel event that arrives before shell.list() resolves', async () => {
    let emit!: (event: BrowserEvent) => void
    let resolveList!: (value: Awaited<ReturnType<ShellBrowser['list']>>) => void
    const listPromise = new Promise<Awaited<ReturnType<ShellBrowser['list']>>>(resolve => (resolveList = resolve))
    const shell = {
      protocolVersion: 3,
      list: vi.fn(() => listPromise),
      subscribe: vi.fn((listener: (event: BrowserEvent) => void) => {
        emit = listener
        return () => {}
      }),
    } as unknown as ShellBrowser

    let currentActive: string | undefined
    function Probe() {
      const tabs = useBrowserTabs({ shell, sessionId: 'ses_1', projectId: 'alpha' })
      currentActive = tabs.current?.tabId
      return null
    }
    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | undefined
    await act(async () => {
      root = createRoot(host)
      root.render(createElement(Probe))
    })
    cleanups.push(() => {
      act(() => root?.unmount())
    })

    // Emit reveal for TAB_A while list() is still pending (even though TAB_B is last in the returned list).
    await act(async () => {
      emit({ type: 'reveal-panel', sessionId: 'ses_1', tabId: TAB_A })
    })
    await act(async () => {
      resolveList({
        ok: true,
        tabs: [
          { tabId: TAB_A, sessionId: 'ses_1', projectId: 'alpha', state: tabState('First') },
          { tabId: TAB_B, sessionId: 'ses_1', projectId: 'alpha', state: tabState('Second') },
        ],
      })
      await listPromise
    })
    expect(currentActive).toBe(TAB_A)
  })
})

describe('SessionPanels live tab activity indicator', () => {
  it('shows the fresh dot on inactive browser/device tabs when the Agent is active, and hides it once selected', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    let root: Root | undefined
    const render = async (active: 'overview' | 'browser' | 'device', browserActive: boolean, deviceActive: boolean) => {
      await act(async () => {
        if (!root) root = createRoot(host)
        root.render(
          createElement(SessionPanels, {
            open: ['overview', 'browser', 'device'],
            active,
            overview: createElement('div', null, 'overview'),
            browser: createElement('div', null, 'browser'),
            device: createElement('div', null, 'device'),
            browserActive,
            deviceActive,
          }),
        )
      })
    }
    cleanups.push(() => {
      act(() => root?.unmount())
    })

    const freshCount = () => host.querySelectorAll('.ui-panel-tab-fresh').length
    await render('overview', true, true)
    expect(freshCount()).toBe(2)
    await render('device', true, true)
    expect(freshCount()).toBe(1)
    await render('browser', true, false)
    expect(freshCount()).toBe(0)
  })
})
