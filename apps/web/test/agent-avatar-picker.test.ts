// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentAvatar as Avatar, CustomAgentSummary } from '@latch-code/protocol'
import { ApiError, pageApi } from '../src/core/api.ts'
import { AvatarPicker, DraftAvatarPicker } from '../src/agents/AvatarPicker.tsx'
import type { AgentWrites } from '../src/agents/useAgentWrites.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeAgent(avatar: Avatar, revision = 1): CustomAgentSummary {
  return {
    id: 'agt_00000000-0000-4000-8000-000000000001',
    name: '像素测试官',
    description: '测试',
    harnessId: 'standard',
    mode: 'agent',
    avatar,
    revision,
    skillCount: 0,
    memoryCount: 0,
    sessionCount: 0,
    available: true,
    canAutomate: false,
  }
}

function fakeWrites(): AgentWrites {
  return {
    state: null,
    saving: false,
    held: false,
    run: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    clear: vi.fn(),
  }
}

function pickerGrid(): HTMLElement {
  const el = document.querySelector<HTMLElement>('.avatar-picker-matrix-grid')
  if (!el) throw new Error('Missing .avatar-picker-matrix-grid')
  return el
}

function clickRadio(label: string): void {
  const btn = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
    el => el.textContent?.trim() === label || el.getAttribute('aria-label') === label,
  )
  if (!btn) throw new Error(`Missing radio ${label}`)
  act(() => {
    btn.click()
  })
}

describe('AvatarPicker zero-flicker optimistic updates and coalesced saves', () => {
  let host: HTMLDivElement | undefined
  let root: Root | undefined

  beforeEach(() => {
    const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
    layer.showPopover ??= () => {}
    layer.hidePopover ??= () => {}
  })

  afterEach(() => {
    act(() => root?.unmount())
    root = undefined
    host?.remove()
    host = undefined
    vi.useRealTimers()
    vi.restoreAllMocks()
    api.mockReset()
  })

  it('updates tone, hue, and icon in 0ms without dimming options, coalesces rapid clicks into one PATCH, and reconciles cleanly', async () => {
    vi.useFakeTimers()
    const patches: Array<{ path: string; body: Record<string, unknown> }> = []
    let resolvePatch: ((value: unknown) => void) | undefined
    api.mockImplementation((path, init) => {
      if (init?.method === 'PATCH') {
        patches.push({ path, body: init.body as Record<string, unknown> })
        return new Promise(resolve => {
          resolvePatch = resolve
        })
      }
      return Promise.resolve({})
    })

    const onReload = vi.fn()
    const writes = fakeWrites()
    const initial: Avatar = { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'pine', icon: 'invader', tone: 'spark' }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const renderAgent = (agent: CustomAgentSummary) =>
      act(() => {
        root!.render(createElement(AvatarPicker, { agent, state: 'idle', writes, disabled: false, onReload }))
      })

    renderAgent(makeAgent(initial, 3))

    // Open the picker popover.
    const trigger = host.querySelector<HTMLButtonElement>('.agent-head-avatar')!
    act(() => {
      trigger.click()
    })

    expect(pickerGrid().getAttribute('data-picker-tone')).toBe('spark')
    expect(pickerGrid().getAttribute('data-picker-hue')).toBe('pine')
    const initialTileSvgs = [...document.querySelectorAll('.avatar-picker-matrix-opt svg')]
    expect(initialTileSvgs.length).toBeGreaterThanOrEqual(24)

    // Rapidly click tone -> hue -> icon -> tone -> hue (5 rapid clicks within 0ms).
    clickRadio('全阵着墨')
    // 0ms instant update BEFORE any PATCH even starts!
    expect(pickerGrid().getAttribute('data-picker-tone')).toBe('tint')
    expect(host.querySelector('.agent-head-avatar svg')?.getAttribute('data-matrix-tone')).toBe('tint')
    // Switching tone via CSS cascade keeps every tile SVG node untouched (0 unmount/remount).
    const afterToneSvgs = [...document.querySelectorAll('.avatar-picker-matrix-opt svg')]
    expect(afterToneSvgs).toHaveLength(initialTileSvgs.length)
    expect(afterToneSvgs.every((node, i) => node === initialTileSvgs[i])).toBe(true)

    // Zero dimming / aria-disabled on any of the 32 option tiles!
    const disabledCount = [...document.querySelectorAll('.avatar-picker-matrix-opt')].filter(
      el => el.getAttribute('aria-disabled') === 'true',
    ).length
    expect(disabledCount).toBe(0)

    clickRadio('单点着墨')
    clickRadio('全阵着墨')
    clickRadio('小虎鲸')
    clickRadio('暖陶')

    const afterHueSvgs = [...document.querySelectorAll('.avatar-picker-matrix-opt svg')]
    expect(afterHueSvgs.every((node, i) => node === initialTileSvgs[i])).toBe(true)

    expect(pickerGrid().getAttribute('data-picker-tone')).toBe('tint')
    expect(pickerGrid().getAttribute('data-picker-hue')).toBe('coral')
    expect(patches).toHaveLength(0)

    // Advance past 90ms coalesce window -> ONLY 1 single PATCH fires with the final state!
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    expect(patches).toHaveLength(1)
    expect(patches[0]?.body).toMatchObject({
      baseRevision: 3,
      avatar: { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'coral', icon: 'orca', tone: 'tint' },
    })

    // While PATCH is in flight, ZERO options are dimmed or disabled!
    const disabledWhileSaving = [...document.querySelectorAll('.avatar-picker-matrix-opt')].filter(
      el => el.getAttribute('aria-disabled') === 'true',
    ).length
    expect(disabledWhileSaving).toBe(0)

    // Resolve PATCH BEFORE parent snapshot catches up -> optimistic state MUST STAY (zero snap-back flicker!).
    await act(async () => {
      resolvePatch?.({ revision: 4 })
      await Promise.resolve()
    })
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(pickerGrid().getAttribute('data-picker-tone')).toBe('tint')
    expect(pickerGrid().getAttribute('data-picker-hue')).toBe('coral')
    expect(host.querySelector('.agent-head-avatar svg')?.getAttribute('data-matrix')).toBe('orca')

    // Once parent reloads with matching server avatar, state stays smoothly reconciled.
    renderAgent(makeAgent({ kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'coral', icon: 'orca', tone: 'tint' }, 4))
    expect(pickerGrid().getAttribute('data-picker-tone')).toBe('tint')
    expect(pickerGrid().getAttribute('data-picker-hue')).toBe('coral')
  })

  it('retries automatically once on 409 revision conflict without losing the chosen avatar', async () => {
    vi.useFakeTimers()
    const calls: Array<{ method: string; rev?: number }> = []
    api.mockImplementation(async (_path, init) => {
      const method = init?.method ?? 'GET'
      if (method === 'PATCH') {
        const rev = (init?.body as { baseRevision?: number } | undefined)?.baseRevision
        calls.push({ method, rev })
        if (calls.length === 1) throw new ApiError(409, 'agent-conflict', '已在别处修改')
        return { revision: 9 }
      }
      calls.push({ method })
      return { agent: { revision: 8 } }
    })

    const onReload = vi.fn()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => {
      root!.render(
        createElement(AvatarPicker, {
          agent: makeAgent({ kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'pine', icon: 'cat', tone: 'spark' }, 5),
          state: 'idle',
          writes: fakeWrites(),
          disabled: false,
          onReload,
        }),
      )
    })

    act(() => {
      host!.querySelector<HTMLButtonElement>('.agent-head-avatar')!.click()
    })
    const tintBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(el => el.textContent?.trim() === '全阵着墨')!
    act(() => {
      tintBtn.click()
    })
    await act(async () => {
      vi.advanceTimersByTime(100)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(calls).toEqual([{ method: 'PATCH', rev: 5 }, { method: 'GET' }, { method: 'PATCH', rev: 8 }])
    expect(onReload).toHaveBeenCalledTimes(1)
  })

  it('flushes a pending coalesced save immediately when closing the popover', async () => {
    vi.useFakeTimers()
    const patches: Array<Record<string, unknown>> = []
    api.mockImplementation(async (_path, init) => {
      if (init?.method === 'PATCH') {
        patches.push(init.body as Record<string, unknown>)
        return { revision: 2 }
      }
      return {}
    })

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => {
      root!.render(
        createElement(AvatarPicker, {
          agent: makeAgent({ kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'pine', icon: 'cat', tone: 'spark' }, 1),
          state: 'idle',
          writes: fakeWrites(),
          disabled: false,
          onReload: vi.fn(),
        }),
      )
    })

    const trigger = host.querySelector<HTMLButtonElement>('.agent-head-avatar')!
    act(() => {
      trigger.click()
    })
    const coral = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(el => el.getAttribute('aria-label') === '暖陶')!
    act(() => {
      coral.click()
    })
    // Still inside 90ms coalesce window — no PATCH yet.
    expect(patches).toHaveLength(0)

    // Close popover right away -> pending save flushes immediately without waiting 90ms.
    await act(async () => {
      trigger.click()
      await Promise.resolve()
    })
    expect(patches).toHaveLength(1)
    expect(patches[0]).toMatchObject({
      baseRevision: 1,
      avatar: { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'coral', icon: 'cat', tone: 'spark' },
    })
  })

  it('keeps latest optimistic choice with zero snap-back when clicking again while a PATCH is in flight', async () => {
    vi.useFakeTimers()
    const resolvers: Array<(value: unknown) => void> = []
    const bodies: Array<Record<string, unknown>> = []
    api.mockImplementation((_path, init) => {
      if (init?.method === 'PATCH') {
        bodies.push(init.body as Record<string, unknown>)
        return new Promise(resolve => {
          resolvers.push(resolve)
        })
      }
      return Promise.resolve({})
    })

    const onReload = vi.fn()
    const writes = fakeWrites()
    const initial: Avatar = { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'pine', icon: 'cat', tone: 'spark' }
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const renderAgent = (agent: CustomAgentSummary) =>
      act(() => {
        root!.render(createElement(AvatarPicker, { agent, state: 'idle', writes, disabled: false, onReload }))
      })
    renderAgent(makeAgent(initial, 1))

    act(() => {
      host!.querySelector<HTMLButtonElement>('.agent-head-avatar')!.click()
    })

    // First click -> flush PATCH #1 (stays in flight).
    clickRadio('全阵着墨')
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]?.baseRevision).toBe(1)

    // Second click while PATCH #1 is in flight -> updates in 0ms without launching a parallel PATCH.
    clickRadio('暖陶')
    expect(pickerGrid().getAttribute('data-picker-hue')).toBe('coral')
    expect(bodies).toHaveLength(1)

    // Resolve PATCH #1 -> immediately chains PATCH #2 with baseRevision: 2 (no 409!).
    await act(async () => {
      resolvers[0]?.({ revision: 2 })
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toMatchObject({
      baseRevision: 2,
      avatar: { kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'coral', icon: 'cat', tone: 'tint' },
    })

    // Stale SSE snapshot from PATCH #1 arrives while PATCH #2 is still in flight -> MUST NOT snap back to pine!
    renderAgent(makeAgent({ kind: 'matrix', bracket: 'round', eyes: 'dot', hue: 'pine', icon: 'cat', tone: 'tint' }, 2))
    expect(pickerGrid().getAttribute('data-picker-hue')).toBe('coral')
    expect(pickerGrid().getAttribute('data-picker-tone')).toBe('tint')

    // Resolve PATCH #2 -> single onReload call, still coral + tint.
    await act(async () => {
      resolvers[1]?.({ revision: 3 })
      await Promise.resolve()
    })
    expect(onReload).toHaveBeenCalledTimes(1)
    expect(pickerGrid().getAttribute('data-picker-hue')).toBe('coral')
  })

  it('omits classic bracket faces from both pickers and upgrades legacy face records to matrix on edit', async () => {
    vi.useFakeTimers()
    const patches: Array<Record<string, unknown>> = []
    api.mockImplementation((_path, init) => {
      if (init?.method === 'PATCH') {
        patches.push(init.body as Record<string, unknown>)
        return Promise.resolve({ revision: 2 })
      }
      return Promise.resolve({})
    })

    const onReload = vi.fn()
    const writes = fakeWrites()
    const legacy: Avatar = { kind: 'face', bracket: 'curly', eyes: 'arc', hue: 'pine' }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    act(() => {
      root!.render(createElement(AvatarPicker, { agent: makeAgent(legacy, 1), state: 'idle', writes, disabled: false, onReload }))
    })
    act(() => {
      host!.querySelector<HTMLButtonElement>('.agent-head-avatar')!.click()
    })

    // Only 点阵 and 图片 tabs exist; 经典小脸 is completely gone.
    const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(el => el.textContent?.trim())
    expect(tabs).toEqual(['点阵', '图片'])
    expect(document.body.textContent).not.toContain('经典小脸')
    expect(document.querySelector('[role="radiogroup"][aria-label="括号"]')).toBeNull()
    expect(document.querySelector('[role="radiogroup"][aria-label="眼睛"]')).toBeNull()
    // Picking a color on a legacy face agent upgrades it straight to dot-matrix (fallback icon `panda`).
    clickRadio('暖陶')
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    expect(patches).toHaveLength(1)
    expect(patches[0]).toMatchObject({
      avatar: { kind: 'matrix', bracket: 'curly', eyes: 'arc', hue: 'coral', icon: 'panda', tone: 'spark' },
    })

    // DraftAvatarPicker (create flow) renders no tab bar at all.
    act(() => {
      root!.render(createElement(DraftAvatarPicker, { avatar: legacy, name: '新助手', onPick: vi.fn() }))
    })
    act(() => {
      host!.querySelector<HTMLButtonElement>('.agent-head-avatar')!.click()
    })
    expect(document.querySelectorAll('[role="tab"]')).toHaveLength(0)
    expect(document.body.textContent).not.toContain('经典小脸')
  })
})
