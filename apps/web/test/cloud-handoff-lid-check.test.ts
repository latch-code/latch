// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GitDeliveryState, TaskDetail } from '@latch-code/protocol'
import { ApiTimeoutError, type HostApi } from '../src/core/api.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import type { ComputersView } from '../src/core/shell.ts'
import { canOfferCloudHandoff } from '../src/handoffs/canOfferCloudHandoff.ts'
import { CloudHandoffDialog } from '../src/handoffs/CloudHandoffDialog.tsx'
import { handoffNeedsLook, handoffProgress, handoffProgressText } from '../src/handoffs/handoffProgress.ts'
import { clearPendingCloudHandoff, resetCloudHandoffTrails, useCloudHandoffTrail } from '../src/handoffs/handoffStore.ts'
import { lidCheck } from '../src/handoffs/lidCheck.ts'
import { combineSourceWork, leavesWorkBehind, sameCommit, sourceWork } from '../src/handoffs/sourceWork.ts'
import { readPreferences, rememberComputerStays, setPreference } from '../src/preferences.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

const localId = 'a'.repeat(52)
const remoteId = 'b'.repeat(52)
const otherId = 'c'.repeat(52)
const SOURCE = 'sess-lid-1'

const git = (overrides: Partial<GitDeliveryState> = {}): GitDeliveryState => ({
  branch: 'feat/x',
  head: 'a1b2c3d000000000000000000000000000000000',
  upstream: 'origin/feat/x',
  ahead: 0,
  behind: 0,
  staged: [],
  unstaged: [],
  untracked: [],
  conflicted: [],
  hooks: [],
  filters: false,
  ...overrides,
})

describe('lidCheck', () => {
  it('is ready only when the destination keeps running, is reachable, has a phone that can approve and alerts it', () => {
    const ready = lidCheck({
      reachability: { relayConfigured: true, relayConnected: true, pushConfigured: false, phonePaired: true, phoneAlerts: true },
      systemdStatus: 'enabled',
    })
    expect(ready?.verdict).toBe('ready')
    expect(ready?.items.map(item => [item.id, item.state])).toEqual([
      ['stays', 'ok'],
      ['relay', 'ok'],
      ['phone', 'ok'],
      ['alerts', 'ok'],
    ])
  })

  it('names each missing piece, and tells a relay that is down from one that was never set up', () => {
    const check = lidCheck({
      reachability: { relayConfigured: true, relayConnected: false, pushConfigured: false, phonePaired: false, phoneAlerts: false },
      systemdStatus: 'enabled-no-linger',
    })
    expect(check?.verdict).toBe('not-ready')
    expect(check?.items).toEqual([
      { id: 'stays', state: 'missing', service: 'no-linger' },
      { id: 'relay', state: 'missing', configured: true },
      { id: 'phone', state: 'missing' },
      { id: 'alerts', state: 'missing' },
    ])
    const never = lidCheck({ reachability: { relayConfigured: false, relayConnected: false, pushConfigured: false } })
    expect(never?.items.find(item => item.id === 'relay')).toEqual({ id: 'relay', state: 'missing' })
  })

  it('keeps an older Host unknown instead of calling it ready or missing, and lets a push channel stand in for alerts', () => {
    const older = lidCheck({ reachability: { relayConfigured: true, relayConnected: true, pushConfigured: false } })
    expect(older?.verdict).toBe('unknown')
    // No SSH-managed service on a Mac: the row is left out, not failed.
    expect(older?.items.map(item => [item.id, item.state])).toEqual([
      ['relay', 'ok'],
      ['phone', 'unknown'],
      ['alerts', 'unknown'],
    ])
    const channel = lidCheck({
      reachability: { relayConfigured: true, relayConnected: true, pushConfigured: true, phonePaired: true, phoneAlerts: false },
      systemdStatus: 'skipped-external',
    })
    expect(channel?.verdict).toBe('ready')
    // What a channel sends is its own setting: the row says a channel exists, not that approvals reach the phone.
    expect(channel?.items.find(item => item.id === 'alerts')).toEqual({ id: 'alerts', state: 'ok', channelOnly: true })
    expect(
      lidCheck({ reachability: { relayConfigured: true, relayConnected: true, pushConfigured: false }, systemdStatus: 'failed' })?.items[0],
    ).toEqual({ id: 'stays', state: 'missing', service: 'unavailable' })
    expect(lidCheck({ reachability: undefined })).toBeUndefined()
  })
})

describe('sourceWork', () => {
  it('counts distinct changed files and the commits the remote branch lacks', () => {
    const work = sourceWork(
      git({
        ahead: 2,
        staged: [{ path: 'a.ts', status: 'M' }],
        unstaged: [
          { path: 'a.ts', status: 'M' },
          { path: 'b.ts', status: 'M' },
        ],
        untracked: ['c.ts'],
        more: 3,
      }),
    )
    expect(work).toEqual({ uncommitted: 6, unpushed: 2, neverPushed: false, head: 'a1b2c3d000000000000000000000000000000000' })
    expect(leavesWorkBehind(work)).toBe(true)
  })

  it('tells a branch that was never pushed from a clean pushed one', () => {
    const fresh = sourceWork(git({ upstream: undefined, remote: 'origin', base: { name: 'main', ahead: 2 } }))
    expect(fresh).toMatchObject({ uncommitted: 0, unpushed: undefined, neverPushed: true })
    expect(leavesWorkBehind(fresh)).toBe(true)
    // A new worktree branch with nothing on it yet, or a repository with no remote, has nothing a push would carry.
    expect(leavesWorkBehind(sourceWork(git({ upstream: undefined, remote: 'origin', base: { name: 'main', ahead: 0 } })))).toBe(false)
    expect(leavesWorkBehind(sourceWork(git({ upstream: undefined })))).toBe(false)
    const pushedWithoutUpstream = sourceWork(git({ upstream: undefined, remoteBranch: { name: 'origin/feat/x', ahead: 0 } }))
    expect(leavesWorkBehind(pushedWithoutUpstream)).toBe(false)
    expect(leavesWorkBehind(sourceWork(git()))).toBe(false)
  })

  it('adds up the repositories of one session and keeps no single commit to compare', () => {
    const clean = sourceWork(git())
    const dirty = sourceWork(git({ head: 'b'.repeat(40), ahead: 2, untracked: ['x.ts'] }))
    expect(combineSourceWork([])).toBeUndefined()
    expect(combineSourceWork([clean])).toBe(clean)
    const both = combineSourceWork([clean, dirty])!
    expect(both).toEqual({ uncommitted: 1, unpushed: 2, neverPushed: false })
    expect(leavesWorkBehind(both)).toBe(true)
    // Two repositories, two commits: neither is "the" commit of this computer.
    expect(both.head).toBeUndefined()
  })

  it('compares a short hash with a full one', () => {
    expect(sameCommit('A1B2C3D', 'a1b2c3d000000000000000000000000000000000')).toBe(true)
    expect(sameCommit('a1b2c3d000000000000000000000000000000000', 'f9e8d7c')).toBe(false)
    expect(sameCommit(undefined, 'a1b2c3d')).toBe(false)
  })
})

describe('a handoff that got no answer', () => {
  it('asks for a look whatever the directory says, and has no progress to report', () => {
    const trail = {
      sourceKey: 's',
      hostId: remoteId,
      hostName: '云端',
      mode: 'code' as const,
      unconfirmed: true as const,
      at: '2026-12-24T01:00:00Z',
    }
    expect(handoffProgress(trail, undefined)).toBe('unconfirmed')
    expect(handoffNeedsLook('unconfirmed')).toBe(true)
    expect(handoffProgressText('unconfirmed', 'code')).toBe('')
  })

  it('shows in front of the confirmed handoff of the same source and gives way to it again when the request is let go', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    resetCloudHandoffTrails()
    const source = 'sess-mark-1'
    const confirmed = {
      sourceKey: source,
      hostId: otherId,
      hostName: 'linux-b',
      mode: 'code',
      sessionId: 'sess_old',
      at: '2026-12-23T01:00:00Z',
    }
    let push: ((event: { sourceKey: string; pending: Record<string, unknown> | null }) => void) | undefined
    const cloudHandoffTrail = vi.fn(async () => confirmed)
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      computers: {
        list: async () => ({ computers: [] }),
        subscribe: () => () => {},
        subscribeCloudHandoffPending: (callback: typeof push) => {
          push = callback
          return () => {
            push = undefined
          }
        },
        cloudHandoffTrail,
        discardCloudHandoff: vi.fn(async () => ({ ok: true })),
      },
    } as unknown as typeof window.latchShell
    const Probe = () => {
      const trail = useCloudHandoffTrail(source, [otherId, remoteId])
      return createElement(
        'span',
        { 'data-probe': '' },
        trail ? (trail.unconfirmed ? `unconfirmed:${trail.hostId}` : `to:${trail.sessionId}`) : 'none',
      )
    }
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const shown = () => container.querySelector('[data-probe]')!.textContent
    const record = (requestId: string, state: string, extra: Record<string, unknown> = {}) => ({
      sourceKey: source,
      pending: {
        sourceKey: source,
        requestId,
        hostId: remoteId,
        hostName: 'linux-a',
        mode: 'code',
        workspaceId: '',
        harnessId: 'codex',
        agentId: '',
        useWorktree: false,
        brief: '继续',
        state,
        error: '',
        ...extra,
      },
    })
    try {
      await act(async () => root.render(createElement(Probe)))
      await act(async () => {})
      expect(shown()).toBe('to:sess_old')

      // A second handoff of the same session gets no answer: say so, without losing where the first one went.
      await act(async () => push!(record('r-1', 'unknown')))
      expect(shown()).toBe(`unconfirmed:${remoteId}`)
      // A retry under way is still unconfirmed.
      await act(async () => push!(record('r-1', 'submitting')))
      expect(shown()).toBe(`unconfirmed:${remoteId}`)
      // Let go: the first handoff shows again.
      await act(async () => push!({ sourceKey: source, pending: null }))
      expect(shown()).toBe('to:sess_old')

      // Unanswered, then the destination says it failed there: no longer "may have started", and not a handoff either.
      await act(async () => push!(record('r-2', 'sending')))
      expect(shown()).toBe(`unconfirmed:${remoteId}`)
      await act(async () => push!(record('r-2', 'done', { status: 'failed' })))
      expect(shown()).toBe('to:sess_old')

      // Unanswered, then it turns out the turn ran there and failed: it was handed off, and that session is where.
      // The clock stands still from here on: two handoffs to one computer inside a millisecond are still two.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-23T03:00:00Z') })
      await act(async () => push!(record('r-2b', 'unknown')))
      await act(async () => push!(record('r-2b', 'done', { status: 'failed', sessionId: 'sess_ran' })))
      expect(shown()).toBe('to:sess_ran')

      // Unanswered, then confirmed: that is where it went.
      await act(async () => push!(record('r-3', 'unknown')))
      await act(async () => push!(record('r-3', 'done', { sessionId: 'sess_new' })))
      expect(shown()).toBe('to:sess_new')
    } finally {
      vi.useRealTimers()
      act(() => root.unmount())
      container.remove()
      resetCloudHandoffTrails()
    }
  })
})

describe('handoffProgress', () => {
  const at = '2026-12-23T10:00:00.000Z'
  const code = { sourceKey: SOURCE, hostId: remoteId, hostName: 'linux-a', mode: 'code' as const, sessionId: 'sess_cloud_1', at }
  const agent = { sourceKey: SOURCE, hostId: remoteId, hostName: 'linux-a', mode: 'agent' as const, agentId: 'agt_1', at }
  const computer = (extra: Record<string, unknown>) =>
    ({ hostId: remoteId, name: 'linux-a', local: false, state: 'online', ...extra }) as unknown as ComputersView['computers'][number]

  it('reads where a handed-off session stands from what the directory already keeps', () => {
    const session = (status: string) => ({ taskId: 'sess_cloud_1', title: '', status, updatedAt: at })
    expect(handoffProgress(code, computer({ sessions: [session('running')] }))).toBe('running')
    expect(handoffProgress(code, computer({ sessions: [session('idle')] }))).toBe('stopped')
    expect(handoffProgress(code, computer({ sessions: [session('failed')] }))).toBe('failed')
    // What waits on the person wins over the list's own word for it; a chat room's hidden session is not this one.
    const waiting = { hostId: remoteId, taskId: 'sess_cloud_1', title: '', kind: 'approval', since: at }
    expect(handoffProgress(code, computer({ sessions: [session('running')], waiting: [waiting] }))).toBe('waiting')
    expect(handoffProgress(code, computer({ sessions: [session('running')], waiting: [{ ...waiting, room: true }] }))).toBe('running')
    // Older than the newest sessions the directory lists, a removed computer, an offline one: say nothing made up.
    expect(handoffProgress(code, computer({ sessions: [] }))).toBe('unknown')
    expect(handoffProgress(code, undefined)).toBe('unknown')
    expect(handoffProgress(code, computer({ state: 'offline', sessions: [session('running')] }))).toBe('offline')
  })

  it('reads an Agent’s own status, and asks for a look only when something waits or failed', () => {
    const listed = (status: string) => ({ id: 'agt_1', name: '研发助手', status, available: true })
    expect(handoffProgress(agent, computer({ agents: [listed('waiting')] }))).toBe('waiting')
    expect(handoffProgress(agent, computer({ agents: [listed('idle')] }))).toBe('stopped')
    expect(handoffProgress(agent, computer({ agents: [] }))).toBe('unknown')
    expect(handoffNeedsLook('waiting')).toBe(true)
    expect(handoffNeedsLook('failed')).toBe(true)
    expect(handoffNeedsLook('running')).toBe(false)
    expect(handoffProgressText('waiting', 'code')).toBe('需要你审批或回答')
    expect(handoffProgressText('unknown', 'agent')).toBe('')
  })
})

describe('CloudHandoffDialog', () => {
  const makeShell = (computers: ComputersView['computers'], extra: Record<string, unknown> = {}): ShellState =>
    ({
      selectedId: SOURCE,
      route: { entry: 'sessions', start: false },
      board: null,
      layer: false,
      summary: { id: SOURCE, harnessId: 'codex', title: '本地会话', status: 'running', updatedAt: '', workspaceId: 'local-proj' },
      current: {
        summary: { id: SOURCE, harnessId: 'codex', title: '本地会话', status: 'running', updatedAt: '', workspaceId: 'local-proj' },
        messages: [{ id: 'm1', role: 'user', text: '继续完成任务', createdAt: '' }],
      },
      choice: { workspaceId: 'local-proj', harnessId: 'codex' },
      catalog: { workspaces: [{ id: 'local-proj', name: 'latch' }] },
      desktopComputers: { computers },
      navigateComputer: vi.fn(),
      switchToComputer: vi.fn(),
      // The answer to the stop never arrives: it may still have landed.
      cancelSession: vi.fn(async () => Promise.reject(new ApiTimeoutError())),
      ...extra,
    }) as unknown as ShellState

  const computers: ComputersView['computers'] = [
    { hostId: localId, name: 'studio', local: true, state: 'online' },
    { hostId: remoteId, name: 'linux-a', local: false, state: 'online', canRun: true, projects: [{ id: 'proj-1', name: 'latch' }] },
    {
      hostId: otherId,
      name: 'linux-b',
      local: false,
      state: 'online',
      canRun: true,
      projects: [{ id: 'proj-1', name: 'latch' }],
      systemdStatus: 'enabled-no-linger',
    },
  ]
  const fullSha = 'f9e8d7c000000000000000000000000000000000'
  const inspected = (hostId: string, reachability: Record<string, boolean>) => ({
    ok: true as const,
    hostId,
    canRun: true,
    harnesses: [{ id: 'codex', name: 'Codex', available: true }],
    defaultHarnessId: 'codex',
    workspaces: [
      {
        id: 'proj-1',
        name: 'latch',
        repoKeys: ['github.com/org/latch'],
        branch: 'main',
        commit: 'f9e8d7c',
        fullCommit: fullSha,
        folders: [
          { id: 'fld-1', name: 'latch', repoKeys: ['github.com/org/latch'], branch: 'main', commit: 'f9e8d7c', fullCommit: fullSha },
        ],
      },
    ],
    sourceRepoKeys: ['github.com/org/latch'],
    agents: [],
    canDeliverAgent: false,
    reachability,
  })
  const hostApi = (state: GitDeliveryState | undefined) => {
    const call = vi.fn(async (path: string) => {
      if (!state || path !== `tasks/${SOURCE}/git`) throw new Error('no repository')
      return state
    })
    return Object.assign(call, { hostId: null, own: true, scope: '' }) as unknown as HostApi & typeof call
  }
  const mount = async (shell: ShellState, api: HostApi, source?: TaskDetail) => {
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    await act(async () => {
      root.render(
        createElement(HostScope, {
          api,
          children: createElement(CloudHandoffDialog, { shell, ...(source ? { source } : {}), onClose: vi.fn() }),
        }),
      )
    })
    return { container, root }
  }
  const button = (container: HTMLElement, text: string) =>
    [...container.querySelectorAll('button')].find(item => item.textContent?.includes(text))

  afterEach(() => {
    clearPendingCloudHandoff(SOURCE)
    resetCloudHandoffTrails()
    document.body.replaceChildren()
    window.localStorage.clear()
    vi.unstubAllGlobals()
    delete (window as { latchShell?: unknown }).latchShell
  })

  it('opens the checklist on what is missing, folds a ready one, and says what local work stays behind', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const inspectCloudHandoff = vi.fn(async (hostId: string) =>
      hostId === remoteId
        ? inspected(hostId, { relayConfigured: true, relayConnected: true, pushConfigured: false, phonePaired: true, phoneAlerts: true })
        : inspected(hostId, {
            relayConfigured: false,
            relayConnected: false,
            pushConfigured: false,
            phonePaired: false,
            phoneAlerts: false,
          }),
    )
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff,
        cloudHandoff: vi.fn(),
      },
    } as unknown as typeof window.latchShell
    const api = hostApi(git({ ahead: 1, unstaged: [{ path: 'a.ts', status: 'M' }], untracked: ['b.ts'] }))
    const { container, root } = await mount(makeShell(computers), api)
    try {
      await act(async () => {})
      // Ready: one sentence, the items folded behind a toggle.
      const ready = container.querySelector('[data-lid-check]')!
      expect(ready.getAttribute('data-lid-check')).toBe('ready')
      expect(ready.textContent).toContain('合上这台 Mac 后，手机仍能收到审批')
      expect(container.querySelector('[data-lid-item]')).toBeNull()
      expect(container.querySelector('.cloud-handoff-top .ui-segmented')?.getAttribute('data-size')).toBe('md')
      expect(api).toHaveBeenCalledWith(`tasks/${SOURCE}/git`, expect.anything())
      expect(container.textContent).toContain('本机有2 个文件未提交、1 个提交未推送，都不会带到 linux-a')

      // The other computer has nothing set up: the list is open on the four repairs.
      const select = container.querySelector<HTMLSelectElement>('#cloud-handoff-computer')!
      await act(async () => {
        select.value = otherId
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => {})
      const notReady = container.querySelector('[data-lid-check]')!
      expect(notReady.getAttribute('data-lid-check')).toBe('not-ready')
      expect(notReady.textContent).toContain('合上这台 Mac 后，任务一遇到审批或提问就会停住')
      expect([...notReady.querySelectorAll('svg.cloud-handoff-lid-icon')].map(icon => icon.getAttribute('width'))).toEqual([
        '14',
        '14',
        '14',
        '14',
        '14',
      ])
      expect(
        [...container.querySelectorAll('[data-lid-item]')].map(item => [
          item.getAttribute('data-lid-item'),
          item.getAttribute('data-state'),
        ]),
      ).toEqual([
        ['stays', 'missing'],
        ['relay', 'missing'],
        ['phone', 'missing'],
        ['alerts', 'missing'],
      ])
      expect(notReady.textContent).toContain('手机要和每台电脑各配对一次')
      // The check does not block the handoff: leaving anyway is the person's call.
      expect(button(container, '交给其他电脑')?.hasAttribute('disabled')).toBe(false)
    } finally {
      act(() => root.unmount())
    }
  })

  it('rechecks in place without jumping the form or losing keyboard focus, and moves focus to the toggle once ready', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let resolveNext: ((value: ReturnType<typeof inspected>) => void) | undefined
    let callCount = 0
    const inspectCloudHandoff = vi.fn(() => {
      callCount += 1
      if (callCount === 1) {
        return Promise.resolve(
          inspected(remoteId, {
            relayConfigured: false,
            relayConnected: false,
            pushConfigured: false,
            phonePaired: false,
            phoneAlerts: false,
          }),
        )
      }
      return new Promise<ReturnType<typeof inspected>>(resolve => {
        resolveNext = resolve
      })
    })
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff,
        cloudHandoff: vi.fn(),
      },
    } as unknown as typeof window.latchShell
    const { container, root } = await mount(makeShell(computers), hostApi(undefined))
    try {
      await act(async () => {})
      const recheck = container.querySelector<HTMLButtonElement>('[data-lid-recheck]')!
      recheck.focus()
      expect(document.activeElement).toBe(recheck)

      // First recheck: still missing items. Shows inline spinner, no extra loading row below, keeps focus on recheck.
      await act(async () => {
        recheck.click()
      })
      expect(recheck.getAttribute('aria-busy')).toBe('true')
      expect(recheck.querySelector('.ui-spinner')).not.toBeNull()
      expect(container.querySelector('.cloud-handoff-loading')).toBeNull()
      expect(document.activeElement).toBe(recheck)
      // Clicking again while busy does not fire a duplicate inspection.
      await act(async () => {
        recheck.click()
      })
      expect(inspectCloudHandoff).toHaveBeenCalledTimes(2)

      await act(async () => {
        resolveNext!(
          inspected(remoteId, {
            relayConfigured: true,
            relayConnected: true,
            pushConfigured: false,
            phonePaired: false,
            phoneAlerts: false,
          }),
        )
      })
      expect(recheck.hasAttribute('aria-busy')).toBe(false)
      expect(document.activeElement).toBe(recheck)

      // Second recheck: all items repaired on the remote computer -> folds to ready and hands focus to the toggle.
      await act(async () => {
        recheck.click()
      })
      await act(async () => {
        resolveNext!(
          inspected(remoteId, {
            relayConfigured: true,
            relayConnected: true,
            pushConfigured: false,
            phonePaired: true,
            phoneAlerts: true,
          }),
        )
      })
      expect(container.querySelector('[data-lid-check]')?.getAttribute('data-lid-check')).toBe('ready')
      expect(container.querySelector('[data-lid-recheck]')).toBeNull()
      const toggle = container.querySelector<HTMLButtonElement>('.cloud-handoff-lid-toggle')!
      expect(document.activeElement).toBe(toggle)
    } finally {
      act(() => root.unmount())
    }
  })

  it('waits for the inspection before it says anything about phones, and says nothing when it fails', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    // As the desktop directory has it: the snapshot's reachability, which never carries the phone fields.
    const listed = computers.map(item =>
      item.local ? item : { ...item, reachability: { relayConfigured: true, relayConnected: true, pushConfigured: false } },
    ) as ComputersView['computers']
    let answer: (value: ReturnType<typeof inspected> | { ok: false; message: string }) => void = () => {}
    const inspectCloudHandoff = vi.fn(
      () =>
        new Promise<ReturnType<typeof inspected> | { ok: false; message: string }>(resolve => {
          answer = resolve
        }),
    )
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers: listed }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff,
        cloudHandoff: vi.fn(),
      },
    } as unknown as typeof window.latchShell
    const { container, root } = await mount(makeShell(listed), hostApi(undefined))
    try {
      // Still asking: a current Latch must not be called an old one in the meantime.
      expect(container.querySelector('[data-lid-check]')).toBeNull()
      expect(container.textContent).not.toContain('Latch 较旧')
      await act(async () => {
        answer(
          inspected(remoteId, { relayConfigured: true, relayConnected: true, pushConfigured: false, phonePaired: true, phoneAlerts: true }),
        )
      })
      expect(container.querySelector('[data-lid-check]')?.getAttribute('data-lid-check')).toBe('ready')

      // The other computer's inspection fails: no verdict from the directory's half of the facts.
      const select = container.querySelector<HTMLSelectElement>('#cloud-handoff-computer')!
      await act(async () => {
        select.value = otherId
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      await act(async () => {
        answer({ ok: false, message: '读取失败' })
      })
      expect(container.querySelector('[data-lid-check]')).toBeNull()
      expect(container.textContent).toContain('读取失败')
      expect(container.textContent).not.toContain('Latch 较旧')
    } finally {
      act(() => root.unmount())
    }
  })

  it('reads every repository of a session of several folders, and compares no commit across them', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff: vi.fn(async (hostId: string) =>
          inspected(hostId, { relayConfigured: true, relayConnected: true, pushConfigured: false, phonePaired: true, phoneAlerts: true }),
        ),
        cloudHandoff: vi.fn(),
      },
    } as unknown as typeof window.latchShell
    const states: Record<string, GitDeliveryState> = {
      // The first folder is clean and on another repository's commit; the second holds the work.
      'fld-a': git({ head: 'a'.repeat(40) }),
      'fld-b': git({ head: 'b'.repeat(40), ahead: 3, unstaged: [{ path: 'src/x.ts', status: 'M' }] }),
    }
    const call = vi.fn(async (path: string) => {
      if (path === `tasks/${SOURCE}/git/repos`)
        return {
          repos: [
            { folderId: 'fld-a', name: 'app', dirty: 0, ahead: 0, behind: 0 },
            { folderId: 'fld-b', name: 'lib', dirty: 1, ahead: 3, behind: 0 },
            { folderId: 'fld-c', name: 'notes', dirty: 0, ahead: 0, behind: 0, notGit: true },
          ],
        }
      const folder = new URLSearchParams(path.split('?')[1] ?? '').get('folderId')
      if (path.startsWith(`tasks/${SOURCE}/git?`) && folder && states[folder]) return states[folder]
      throw new Error('unexpected read')
    })
    const api = Object.assign(call, { hostId: null, own: true, scope: '' }) as unknown as HostApi
    const { container, root } = await mount(makeShell(computers), api)
    try {
      await act(async () => {})
      expect(call.mock.calls.map(args => args[0])).toEqual([
        `tasks/${SOURCE}/git/repos`,
        `tasks/${SOURCE}/git?folderId=fld-a`,
        `tasks/${SOURCE}/git?folderId=fld-b`,
      ])
      expect(container.textContent).toContain('本机有1 个文件未提交、3 个提交未推送，都不会带到 linux-a')
      expect(container.textContent).not.toContain('本机在提交')
    } finally {
      act(() => root.unmount())
    }
  })

  it('forgets where a session went once that computer is no longer paired, and offers nothing on a page with no open session', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const cloudHandoffTrail = vi.fn(async () => ({
      sourceKey: SOURCE,
      hostId: otherId,
      hostName: 'linux-b',
      mode: 'code' as const,
      sessionId: 'sess_cloud_1',
      at: '2026-12-23T10:00:00.000Z',
    }))
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff: vi.fn(async (hostId: string) =>
          inspected(hostId, { relayConfigured: true, relayConnected: true, pushConfigured: false, phonePaired: true, phoneAlerts: true }),
        ),
        cloudHandoff: vi.fn(),
        cloudHandoffTrail,
        forgetCloudHandoffTrail: vi.fn(async () => ({ ok: true })),
      },
    } as unknown as typeof window.latchShell
    const first = await mount(makeShell(computers), hostApi(undefined))
    await act(async () => {})
    expect(first.container.querySelector('[data-cloud-handoff-trail]')?.textContent).toContain('linux-b')
    act(() => first.root.unmount())

    // linux-b was removed in 设置 › 电脑: the desktop app dropped its record without telling the page.
    const second = await mount(makeShell(computers.filter(item => item.hostId !== otherId)), hostApi(undefined))
    await act(async () => {})
    expect(second.container.querySelector('[data-cloud-handoff-trail]')).toBeNull()
    act(() => second.root.unmount())

    // Paired again later: what the page read before the removal does not come back.
    const third = await mount(makeShell(computers), hostApi(undefined))
    await act(async () => {})
    expect(third.container.querySelector('[data-cloud-handoff-trail]')).toBeNull()
    expect(cloudHandoffTrail).toHaveBeenCalledTimes(1)
    act(() => third.root.unmount())

    // 我的 Agent's own pages keep the last session's id without showing it: nothing there to hand off.
    expect(canOfferCloudHandoff(makeShell(computers))).toBe(true)
    expect(canOfferCloudHandoff(makeShell(computers, { route: { entry: 'agents' } }))).toBe(false)
    expect(canOfferCloudHandoff(makeShell(computers, { route: { entry: 'agents', roomId: 'room-1' } }))).toBe(false)
  })

  it('offers only an explicit project task, and binds the brief, Git read and receipt to it while another chat is parked', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const cloudHandoffTrail = vi.fn(async (_source: string) => undefined)
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        inspectCloudHandoff: vi.fn(async (id: string) => inspected(id, {})),
        cloudHandoff: vi.fn(),
        cloudHandoffTrail,
      },
    } as unknown as typeof window.latchShell
    const shell = makeShell(computers, { route: { entry: 'sessions', projectId: 'new-project' } })
    const source: TaskDetail = {
      summary: { ...shell.summary!, id: 'sess_project_2', title: '新项目任务', workspaceId: 'new-project' },
      messages: [{ id: 'm2', role: 'user', text: '只交接这条', createdAt: '' }],
      approvals: [],
      cursor: 1,
      liveText: '',
    }
    expect(canOfferCloudHandoff(shell)).toBe(false)
    expect(canOfferCloudHandoff(shell, shell.summary)).toBe(false)
    expect(canOfferCloudHandoff(shell, source.summary)).toBe(true)
    expect(canOfferCloudHandoff(makeShell(computers, { route: { entry: 'sessions', inbox: true } }))).toBe(false)
    const api = hostApi(undefined)
    const { container, root } = await mount(shell, api, source)
    try {
      await act(async () => {})
      const brief = container.querySelector<HTMLTextAreaElement>('#cloud-handoff-brief')!.value
      expect(brief).toContain('新项目任务')
      expect(brief).toContain('只交接这条')
      expect(brief).not.toContain('继续完成任务')
      expect(brief).not.toContain('本地会话')
      expect(api.mock.calls[0]?.[0]).toBe('tasks/sess_project_2/git/repos')
      expect(api.mock.calls.every(([url]) => url.startsWith('tasks/sess_project_2/'))).toBe(true)
      expect(cloudHandoffTrail.mock.calls[0]?.[0]).toBe(source.summary.id)
    } finally {
      act(() => root.unmount())
    }
  })

  it('keeps the background-service row after a relaunch, and says that a busy Agent will refuse before it does', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    // Seen in an earlier run of the app; the desktop app itself no longer knows it.
    rememberComputerStays({ computers: [{ hostId: remoteId, local: false, systemdStatus: 'enabled-no-linger' }], complete: true })
    expect(readPreferences().computerStays).toEqual({ [remoteId]: 'enabled-no-linger' })
    const agentId = 'agt_12345678-1234-1234-1234-123456789abc'
    const idleId = 'agt_22345678-1234-1234-1234-123456789abc'
    const listed = computers.map(item =>
      item.hostId === remoteId
        ? {
            ...item,
            agents: [
              { id: agentId, name: '研发助手', status: 'running', available: true },
              { id: idleId, name: '发布助手', status: 'idle', available: true },
            ],
          }
        : item,
    ) as ComputersView['computers']
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers: listed }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff: vi.fn(async (hostId: string) => ({
          ...inspected(hostId, {
            relayConfigured: true,
            relayConnected: true,
            pushConfigured: false,
            phonePaired: true,
            phoneAlerts: true,
          }),
          agents: [
            { id: agentId, name: '研发助手' },
            { id: idleId, name: '发布助手' },
          ],
          canDeliverAgent: true,
        })),
        cloudHandoff: vi.fn(),
      },
    } as unknown as typeof window.latchShell
    setPreference('handoffTarget', { hostId: remoteId, mode: 'agent', worktree: true })
    const { container, root } = await mount(makeShell(listed), hostApi(undefined))
    try {
      await act(async () => {})
      // Everything the destination reports is in place, and it still stops running once this Mac disconnects.
      const lid = container.querySelector('[data-lid-check]')!
      expect(lid.getAttribute('data-lid-check')).toBe('not-ready')
      expect(container.querySelector('[data-lid-item="stays"]')?.getAttribute('data-state')).toBe('missing')

      const picker = container.querySelector<HTMLSelectElement>('#cloud-handoff-agent')!
      // The directory folds an Agent's background sessions and schedules into its status: this says what is known.
      expect([...picker.options].map(option => option.textContent)).toEqual(['研发助手（有工作在执行）', '发布助手'])
      expect(container.textContent).toContain('研发助手 有工作正在执行。如果是它的对话在处理另一轮，这次交接会被拒绝')
      // It warns and leaves the choice: the directory can be a few seconds behind.
      expect(button(container, '交给其他电脑')?.hasAttribute('disabled')).toBe(false)
      await act(async () => {
        picker.value = idleId
        picker.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(container.textContent).not.toContain('有工作正在执行')
    } finally {
      act(() => root.unmount())
    }
    // A computer that is no longer listed is forgotten; one listed without a status keeps what was seen.
    rememberComputerStays({ computers: [{ hostId: otherId, local: false, systemdStatus: 'enabled' }], complete: true })
    expect(readPreferences().computerStays).toEqual({ [otherId]: 'enabled' })
    rememberComputerStays({ computers: [{ hostId: otherId, local: false }], complete: true })
    expect(readPreferences().computerStays).toEqual({ [otherId]: 'enabled' })
    // Before the saved list is read, or while the credential store is closed, the list holds this Mac alone: nothing
    // is forgotten on its word, and what it does say is still taken.
    rememberComputerStays({ computers: [{ hostId: localId, local: true }] })
    expect(readPreferences().computerStays).toEqual({ [otherId]: 'enabled' })
    rememberComputerStays({ computers: [{ hostId: remoteId, local: false, systemdStatus: 'failed' }] })
    expect(readPreferences().computerStays).toEqual({ [otherId]: 'enabled', [remoteId]: 'failed' })
  })

  it('asks the destination about an unconfirmed handoff when the dialog opens, and says what it answered', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const unconfirmed = {
      sourceKey: SOURCE,
      hostId: otherId,
      hostName: 'linux-b',
      mode: 'code',
      unconfirmed: true,
      at: '2026-12-23T01:00:00Z',
    }
    const answers: Array<Record<string, unknown>> = [
      { outcome: 'unreachable' },
      { outcome: 'absent' },
      {
        outcome: 'arrived',
        trail: {
          sourceKey: SOURCE,
          hostId: otherId,
          hostName: 'linux-b',
          mode: 'code',
          sessionId: 'sess_there',
          at: '2026-12-23T01:00:05Z',
        },
      },
    ]
    let stored: Record<string, unknown> | undefined = unconfirmed
    const verifyCloudHandoff = vi.fn(async () => {
      const answer = answers.shift()!
      // As the desktop app does: an answer that settles it takes the mark off before it is given.
      if (answer.outcome === 'absent') stored = undefined
      return answer
    })
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff: vi.fn(async (hostId: string) =>
          inspected(hostId, { relayConfigured: true, relayConnected: true, pushConfigured: true, phonePaired: true, phoneAlerts: true }),
        ),
        cloudHandoff: vi.fn(),
        cloudHandoffTrail: vi.fn(async () => stored),
        verifyCloudHandoff,
      },
    } as unknown as typeof window.latchShell
    const shell = makeShell(computers)
    const first = await mount(shell, hostApi(undefined))
    try {
      await act(async () => {})
      await act(async () => {})
      // Asked without a press. It could not be reached: the warning stays, with why it is still open.
      expect(verifyCloudHandoff).toHaveBeenCalledTimes(1)
      const line = first.container.querySelector('[data-cloud-handoff-trail]')!
      expect(line.getAttribute('data-cloud-handoff-trail')).toBe('unconfirmed')
      // One sentence: what happened, why it is still open, and what to do.
      expect(line.textContent).toContain('交给 linux-b 的那次没有收到确认，现在也联系不上它')
      expect(line.textContent).toContain('先不要重新交接')
      expect(line.querySelector('[role="status"]')).not.toBeNull()

      // Asked again on a press: it never arrived, so the warning goes and the dialog says handing off again is safe.
      await act(async () => {
        first.container.querySelector<HTMLButtonElement>('[data-cloud-handoff-verify]')!.click()
      })
      await act(async () => {})
      expect(verifyCloudHandoff).toHaveBeenCalledTimes(2)
      expect(first.container.querySelector('[data-cloud-handoff-trail]')).toBeNull()
      expect(first.container.querySelector('[data-cloud-handoff-verdict="absent"]')?.textContent).toContain('没有那次交接的记录')
      act(() => first.root.unmount())

      // Another unanswered handoff, and this one did arrive: the line turns into where it went.
      resetCloudHandoffTrails()
      stored = { ...unconfirmed, at: '2026-12-23T02:00:00Z' }
      const second = await mount(shell, hostApi(undefined))
      await act(async () => {})
      await act(async () => {})
      expect(verifyCloudHandoff).toHaveBeenCalledTimes(3)
      const arrived = second.container.querySelector('[data-cloud-handoff-trail]')!
      expect(arrived.textContent).toContain('交给 linux-b（代码会话）')
      expect(second.container.querySelector('[data-cloud-handoff-verify]')).toBeNull()
      await act(async () => {
        button(second.container, '打开')!.click()
      })
      expect(shell.navigateComputer).toHaveBeenCalledWith(otherId, { kind: 'session', taskId: 'sess_there' })
      act(() => second.root.unmount())
    } finally {
      document.body.replaceChildren()
    }
  })

  it('shows no answer about a handoff that was hidden while the destination was still being asked', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let answer: (value: Record<string, unknown>) => void = () => {}
    const verifyCloudHandoff = vi.fn(() => new Promise<Record<string, unknown>>(resolve => (answer = resolve)))
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff: vi.fn(async (hostId: string) =>
          inspected(hostId, { relayConfigured: true, relayConnected: true, pushConfigured: true, phonePaired: true, phoneAlerts: true }),
        ),
        cloudHandoff: vi.fn(),
        cloudHandoffTrail: vi.fn(async () => ({
          sourceKey: SOURCE,
          hostId: otherId,
          hostName: 'linux-b',
          mode: 'code',
          unconfirmed: true,
          at: '2026-12-23T01:00:00Z',
        })),
        forgetCloudHandoffTrail: vi.fn(async () => ({ ok: true })),
        verifyCloudHandoff,
      },
    } as unknown as typeof window.latchShell
    const { container, root } = await mount(makeShell(computers), hostApi(undefined))
    try {
      await act(async () => {})
      await act(async () => {})
      expect(verifyCloudHandoff).toHaveBeenCalledTimes(1)
      expect(container.querySelector('[data-cloud-handoff-trail]')).not.toBeNull()

      // Hidden while the question is still on its way: the line goes, and the late answer has nothing to say.
      await act(async () => {
        button(container, '不再显示')!.click()
      })
      expect(container.querySelector('[data-cloud-handoff-trail]')).toBeNull()
      await act(async () => {
        answer({ outcome: 'absent' })
      })
      await act(async () => {})
      expect(container.querySelector('[data-cloud-handoff-verdict]')).toBeNull()
      expect(container.textContent).not.toContain('没有那次交接的记录')
      act(() => root.unmount())
    } finally {
      document.body.replaceChildren()
    }
  })

  it('takes a refusal off the form once the brief or the computer is changed', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    let push: ((event: { sourceKey: string; pending: Record<string, unknown> | null }) => void) | undefined
    const refusal = '那台电脑拒绝了这次交接'
    const cloudHandoff = vi.fn(async (input: { requestId: string; text: string; hostId: string }) => {
      push?.({
        sourceKey: SOURCE,
        pending: {
          sourceKey: SOURCE,
          requestId: input.requestId,
          hostId: input.hostId,
          hostName: 'linux-a',
          mode: 'code',
          workspaceId: '',
          harnessId: 'codex',
          agentId: '',
          useWorktree: false,
          brief: input.text,
          state: 'rejected',
          error: refusal,
        },
      })
      return { ok: false as const, error: refusal }
    })
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff: vi.fn(async (hostId: string) =>
          inspected(hostId, { relayConfigured: true, relayConnected: true, pushConfigured: true, phonePaired: true, phoneAlerts: true }),
        ),
        cloudHandoff,
        discardCloudHandoff: vi.fn(async () => ({ ok: true })),
        subscribeCloudHandoffPending: (callback: typeof push) => {
          push = callback
          return () => {
            push = undefined
          }
        },
        cloudHandoffTrail: vi.fn(async () => undefined),
      },
    } as unknown as typeof window.latchShell
    const { container, root } = await mount(makeShell(computers), hostApi(undefined))
    const refuse = async () => {
      await act(async () => {
        button(container, '交给其他电脑')!.click()
      })
      await act(async () => {})
      expect(container.textContent).toContain(refusal)
    }
    const input = async (selector: string, value: string, event: string) => {
      const field = container.querySelector<HTMLTextAreaElement | HTMLSelectElement>(selector)!
      const proto = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLSelectElement.prototype
      await act(async () => {
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value)
        field.dispatchEvent(new Event(event, { bubbles: true }))
      })
    }
    try {
      await act(async () => {})
      await refuse()
      // What was refused is no longer what the form holds.
      await input('#cloud-handoff-brief', '换一种说法', 'input')
      expect(container.textContent).not.toContain(refusal)

      await refuse()
      await input('#cloud-handoff-computer', otherId, 'change')
      expect(container.textContent).not.toContain(refusal)
    } finally {
      act(() => root.unmount())
    }
  })

  it('starts from the last destination, records the handoff on the source and offers to stop the local turn', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setPreference('handoffTarget', { hostId: otherId, mode: 'agent', worktree: true })
    const forgetCloudHandoffTrail = vi.fn(async () => ({ ok: true }))
    // As in the desktop app: the main process pushes the finished record before it answers the request.
    let push: ((event: { sourceKey: string; pending: Record<string, unknown> | null }) => void) | undefined
    const cloudHandoff = vi.fn(async (input: { requestId: string; text: string }) => {
      push?.({
        sourceKey: SOURCE,
        pending: {
          sourceKey: SOURCE,
          requestId: input.requestId,
          hostId: otherId,
          hostName: 'linux-b',
          mode: 'code',
          workspaceId: '',
          harnessId: 'codex',
          agentId: '',
          useWorktree: false,
          brief: input.text,
          state: 'done',
          error: '',
          sessionId: 'sess_cloud_1',
        },
      })
      return { ok: true as const, hostId: otherId, mode: 'code' as const, sessionId: 'sess_cloud_1' }
    })
    window.latchShell = {
      kind: 'electron',
      platform: 'darwin',
      devMode: true,
      computers: {
        list: async () => ({ computers }),
        subscribe: () => () => {},
        open: async () => ({ ok: true }),
        inspectCloudHandoff: vi.fn(async (hostId: string) =>
          inspected(hostId, { relayConfigured: true, relayConnected: true, pushConfigured: true, phonePaired: true, phoneAlerts: true }),
        ),
        cloudHandoff,
        subscribeCloudHandoffPending: (callback: typeof push) => {
          push = callback
          return () => {
            push = undefined
          }
        },
        cloudHandoffTrail: vi.fn(async () => undefined),
        forgetCloudHandoffTrail,
      },
    } as unknown as typeof window.latchShell
    const shell = makeShell(computers)
    const { container, root } = await mount(shell, hostApi(undefined))
    try {
      await act(async () => {})
      // The remembered computer is preselected; its remembered Agent mode falls back because it has no Agent.
      expect(container.querySelector<HTMLSelectElement>('#cloud-handoff-computer')!.value).toBe(otherId)
      expect(container.querySelector('#cloud-handoff-project')).not.toBeNull()
      expect(container.querySelector('[data-cloud-handoff-trail]')).toBeNull()

      await act(async () => {
        button(container, '交给其他电脑')!.click()
      })
      await act(async () => {})
      expect(cloudHandoff).toHaveBeenCalledTimes(1)
      // No project was chosen, so this handoff said nothing about worktrees: the earlier choice stays.
      expect(readPreferences().handoffTarget).toEqual({ hostId: otherId, mode: 'code', worktree: true })
      // The source is still running here: say so, and stop it only on a press.
      expect(container.textContent).toContain('本机的原会话还在运行')
      expect(shell.cancelSession).not.toHaveBeenCalled()
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-stop-local]')!.click()
      })
      expect(shell.cancelSession).toHaveBeenCalledWith(SOURCE)
      expect(container.textContent).toContain('已请求停止本机这一轮')

      // Closing the result keeps the record: the next open says where this session went, and can forget it.
      await act(async () => {
        button(container, '留在当前页面')!.click()
      })
      act(() => root.unmount())
      const again = await mount(shell, hostApi(undefined))
      await act(async () => {})
      const trail = again.container.querySelector('[data-cloud-handoff-trail]')!
      expect(trail.textContent).toContain('交给 linux-b（代码会话）')
      await act(async () => {
        button(again.container, '打开')!.click()
      })
      expect(shell.navigateComputer).toHaveBeenCalledWith(otherId, { kind: 'session', taskId: 'sess_cloud_1' })
      await act(async () => {
        button(again.container, '不再显示')!.click()
      })
      expect(forgetCloudHandoffTrail).toHaveBeenCalledWith(SOURCE)
      expect(again.container.querySelector('[data-cloud-handoff-trail]')).toBeNull()
      act(() => again.root.unmount())
    } finally {
      document.body.replaceChildren()
    }
  })
})
