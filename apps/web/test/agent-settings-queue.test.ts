// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CustomAgent, CustomAgentDetail } from '@latch-code/protocol'
import { ApiError, ApiTimeoutError, pageApi } from '../src/core/api.ts'
import {
  applySettingsPatch,
  mergeSettingsPatches,
  samePatchFieldsChangedExternally,
  useAgentSettingsQueue,
  type AgentSettingsQueue,
  type SettingsPatch,
} from '../src/agents/agentSettingsQueue.ts'
import { draftOf, rebaseDraft } from '../src/agents/model.ts'
import { OnStage } from '../src/shell/OnStage.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function makeAgent(overrides: Partial<CustomAgentDetail['agent']> = {}): CustomAgentDetail['agent'] {
  return {
    id: 'agt_settings',
    name: '资料助手',
    description: '整理每日简报',
    instructions: '先给结论。',
    harnessId: 'standard',
    mode: 'agent',
    avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'pine' },
    skills: [],
    skillCount: 0,
    memoryCount: 0,
    sessionCount: 0,
    available: true,
    canAutomate: true,
    revision: 10,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

function asSaved(agent: CustomAgentDetail['agent'], patch: SettingsPatch, revision: number): CustomAgent {
  const applied = applySettingsPatch(agent, patch)
  const {
    skillCount: _s,
    memoryCount: _m,
    sessionCount: _sc,
    available: _a,
    unavailableReason: _u,
    canAutomate: _c,
    generalFacts: _g,
    ...raw
  } = applied
  return { ...raw, revision, updatedAt: `2026-12-01T00:00:${String(revision).padStart(2, '0')}.000Z` }
}

describe('agentSettingsQueue pure helpers & draft rebasing', () => {
  it('applies and clears every settings patch field optimistically', () => {
    const base = makeAgent({
      canUseGitHub: true,
      githubRepos: ['octo-org/example'],
      wakeOn: { reviewRequested: true },
      keepAwakeForSchedules: true,
      notifications: { completed: false, failed: true, waiting: true },
      tools: ['plugin-a'],
      defaultProjectId: 'proj_1',
      reach: {
        mode: 'listed',
        people: [
          { id: 'p1', name: 'Alice', addedAt: '2026-12-01T00:00:00.000Z' },
          { id: 'p2', name: 'Bob', addedAt: '2026-12-01T00:00:00.000Z' },
        ],
      },
    })

    const next = applySettingsPatch(base, {
      canUseGitHub: false,
      githubRepos: [],
      wakeOn: null,
      keepAwakeForSchedules: false,
      notifications: null,
      tools: null,
      defaultProjectId: null,
      reach: { mode: 'listed', people: ['p2'] },
      skills: ['skill-1', 'skill-2'],
    })

    expect(next.canUseGitHub).toBe(false)
    expect(next.githubRepos).toBeUndefined()
    expect(next.wakeOn).toBeUndefined()
    expect(next.keepAwakeForSchedules).toBeUndefined()
    expect(next.notifications).toBeUndefined()
    expect(next.tools).toBeUndefined()
    expect(next.defaultProjectId).toBeUndefined()
    expect(next.reach?.people.map(p => p.id)).toEqual(['p2'])
    expect(next.skills).toEqual(['skill-1', 'skill-2'])
    expect(next.skillCount).toBe(2)

    const clearedReach = applySettingsPatch(next, { reach: null })
    expect(clearedReach.reach).toBeUndefined()
  })

  it('merges queued patches and distinguishes disjoint vs overlapping external edits', () => {
    const merged = mergeSettingsPatches({ canSearchWeb: true, canUseGitHub: true }, { canUseGitHub: false, keepAwakeForSchedules: true })
    expect(merged).toEqual({ canSearchWeb: true, canUseGitHub: false, keepAwakeForSchedules: true })

    const before = makeAgent({ canUseGitHub: false, avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'pine' } })
    const disjoint = makeAgent({
      canUseGitHub: false,
      avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'plum' },
      revision: 11,
    })
    const overlapping = makeAgent({ canUseGitHub: true, revision: 11 })

    expect(samePatchFieldsChangedExternally(before, disjoint, { canUseGitHub: true })).toBe(false)
    expect(samePatchFieldsChangedExternally(before, overlapping, { canUseGitHub: true })).toBe(true)
  })

  it('does not silently replay an old Harness’s settings on a newly selected Harness', () => {
    const before = makeAgent()
    const switched = makeAgent({ harnessId: 'another', revision: 11 })
    expect(samePatchFieldsChangedExternally(before, switched, { engineOptions: { mode: 'never' } })).toBe(true)
    expect(samePatchFieldsChangedExternally(before, switched, { model: { providerId: 'service', model: 'model' } })).toBe(true)
    expect(samePatchFieldsChangedExternally(before, switched, { useOwnPermissionsForConsultations: true })).toBe(true)
    expect(samePatchFieldsChangedExternally(before, switched, { pinned: true })).toBe(false)
  })

  it('preserves unsaved personal skills across external revision bumps', () => {
    const before = draftOf(makeAgent())
    const edited = {
      ...before,
      ownSkills: [{ id: 'sk_1', name: '周报', description: '写周报时', content: '先写结果。' }],
    }
    const next = draftOf(makeAgent({ canSearchWeb: true, revision: 11 }))
    const rebased = rebaseDraft(before, next, edited)
    expect(rebased.conflicts).toEqual([])
    expect(rebased.draft.ownSkills).toEqual(edited.ownSkills)
    expect(rebased.draft.canSearchWeb).toBe(true)
  })
})

describe('useAgentSettingsQueue', () => {
  let host: HTMLDivElement | undefined
  let root: Root | undefined

  afterEach(() => {
    act(() => root?.unmount())
    root = undefined
    host?.remove()
    host = undefined
    vi.restoreAllMocks()
    api.mockReset()
  })

  function mount(initial: CustomAgentDetail['agent']) {
    let latest!: AgentSettingsQueue
    const onAdopt = vi.fn()
    const onAdoptDetail = vi.fn()
    const onDrained = vi.fn()
    const onConflictReload = vi.fn()

    function Harness({ agent, disabled = false }: { agent: CustomAgentDetail['agent']; disabled?: boolean }) {
      latest = useAgentSettingsQueue({
        agent,
        disabled,
        onAdopt,
        onAdoptDetail,
        onDrained,
        onConflictReload,
      })
      return createElement('div')
    }

    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    const render = (agent: CustomAgentDetail['agent'], { disabled = false, away = false } = {}) =>
      act(() => {
        root!.render(createElement(OnStage, { away, children: createElement(Harness, { agent, disabled }) }))
      })
    render(initial)
    return { get: () => latest, render, onAdopt, onAdoptDetail, onDrained, onConflictReload }
  }

  it('coalesces rapid consecutive toggles, chains revisions without 409 conflicts, and never snaps back', async () => {
    const initial = makeAgent({ revision: 10, canUseGitHub: true, canSearchWeb: false })
    const sent: Array<{ path: string; body: Record<string, unknown> }> = []
    const resolvers: Array<(saved: CustomAgent) => void> = []

    api.mockImplementation((path, options) => {
      sent.push({ path, body: (options?.body ?? {}) as Record<string, unknown> })
      return new Promise(resolve => {
        resolvers.push(resolve as (saved: CustomAgent) => void)
      })
    })

    const { get, onDrained } = mount(initial)

    // 4 rapid clicks before the first PATCH settles:
    let p1!: Promise<CustomAgent | undefined>
    let p2!: Promise<CustomAgent | undefined>
    let p3!: Promise<CustomAgent | undefined>
    let p4!: Promise<CustomAgent | undefined>
    act(() => {
      p1 = get().enqueue({ notifications: { completed: false, failed: true, waiting: true } })
      p2 = get().enqueue({ notifications: { completed: false, failed: false, waiting: true } })
      p3 = get().enqueue({ canUseGitHub: false })
      p4 = get().enqueue({ keepAwakeForSchedules: true, canSearchWeb: true })
    })

    // Frame-0 optimistic state reflects ALL 4 clicks immediately with zero lock!
    expect(get().effectiveAgent.notifications).toEqual({ completed: false, failed: false, waiting: true })
    expect(get().effectiveAgent.canUseGitHub).toBe(false)
    expect(get().effectiveAgent.keepAwakeForSchedules).toBe(true)
    expect(get().effectiveAgent.canSearchWeb).toBe(true)
    expect(get().held).toBe(false)
    expect(get().syncing).toBe(true)
    // Only the first PATCH is on the wire; the remaining 3 coalesced into one queued batch.
    expect(sent).toHaveLength(1)
    expect(sent[0]!.body).toMatchObject({
      baseRevision: 10,
      notifications: { completed: false, failed: true, waiting: true },
    })

    // Settle PATCH #1 -> revision advances to 11, PATCH #2 fires immediately with baseRevision: 11!
    const saved1 = asSaved(initial, { notifications: { completed: false, failed: true, waiting: true } }, 11)
    await act(async () => {
      resolvers.shift()!(saved1)
      await Promise.resolve()
      await Promise.resolve()
    })

    // Even after PATCH #1 returns with `failed: true`, optimistic state NEVER flickers back!
    expect(get().effectiveAgent.notifications).toEqual({ completed: false, failed: false, waiting: true })
    expect(get().effectiveAgent.canUseGitHub).toBe(false)
    expect(sent).toHaveLength(2)
    expect(sent[1]!.body).toMatchObject({
      baseRevision: 11,
      notifications: { completed: false, failed: false, waiting: true },
      canUseGitHub: false,
      keepAwakeForSchedules: true,
      canSearchWeb: true,
    })

    const saved2 = asSaved(
      makeAgent({ ...saved1 }),
      {
        notifications: { completed: false, failed: false, waiting: true },
        canUseGitHub: false,
        keepAwakeForSchedules: true,
        canSearchWeb: true,
      },
      12,
    )
    await act(async () => {
      resolvers.shift()!(saved2)
      await Promise.all([p1, p2, p3, p4])
    })

    expect(get().syncing).toBe(false)
    expect(get().justSaved).toBe(true)
    expect(get().serverAgent.revision).toBe(12)
    expect(get().effectiveAgent).toMatchObject({
      revision: 12,
      canUseGitHub: false,
      canSearchWeb: true,
      keepAwakeForSchedules: true,
      notifications: { completed: false, failed: false, waiting: true },
    })
    expect(onDrained).toHaveBeenCalledTimes(1)
  })

  it('auto-replays once silently when a 409 conflict only touched a disjoint field externally', async () => {
    const initial = makeAgent({
      revision: 5,
      canSearchWeb: false,
      avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'pine' },
    })
    const freshAgent = makeAgent({
      revision: 6,
      canSearchWeb: false,
      avatar: { kind: 'face', bracket: 'curly', eyes: 'dot', hue: 'plum' },
    })
    const savedAfterReplay = asSaved(freshAgent, { canSearchWeb: true }, 7)
    let patchCount = 0

    api.mockImplementation(async (path, options) => {
      if (options?.method === 'PATCH') {
        patchCount++
        const body = options.body as { baseRevision: number }
        if (patchCount === 1) {
          expect(body.baseRevision).toBe(5)
          throw new ApiError(409, 'agent-changed', '已在别处修改')
        }
        expect(body.baseRevision).toBe(6)
        return savedAfterReplay
      }
      expect(path).toBe('custom-agents/agt_settings')
      return { agent: freshAgent, memories: [], memoryChanges: [], sessions: [] } satisfies CustomAgentDetail
    })

    const { get, onAdoptDetail, onConflictReload } = mount(initial)
    let result: CustomAgent | undefined
    await act(async () => {
      result = await get().enqueue({ canSearchWeb: true })
    })

    expect(patchCount).toBe(2)
    expect(result?.revision).toBe(7)
    expect(get().notice).toBeNull()
    expect(get().effectiveAgent.canSearchWeb).toBe(true)
    expect(get().effectiveAgent.avatar.hue).toBe('plum')
    expect(onAdoptDetail).toHaveBeenCalledTimes(1)
    expect(onConflictReload).not.toHaveBeenCalled()
  })

  it('holds on uncertain timeout and retries with the exact same requestId', async () => {
    const initial = makeAgent({ revision: 3, name: '旧名' })
    const seenRequestIds: string[] = []
    let attempt = 0

    api.mockImplementation(async (_path, options) => {
      attempt++
      const body = options?.body as { requestId: string; name: string }
      seenRequestIds.push(body.requestId)
      if (attempt === 1) throw new ApiTimeoutError()
      return asSaved(initial, { name: body.name }, 4)
    })

    const { get } = mount(initial)
    await act(async () => {
      await get().commitManual({ name: '新名' })
    })

    expect(get().held).toBe(true)
    const heldNotice = get().notice
    expect(heldNotice !== null && 'kind' in heldNotice ? heldNotice.kind : undefined).toBe('unknown')
    // While held, another write is ignored until the uncertain write settles.
    await act(async () => {
      expect(await get().enqueue({ canSearchWeb: true })).toBeUndefined()
    })

    let retried: CustomAgent | undefined
    await act(async () => {
      retried = await get().retry()
    })

    expect(seenRequestIds).toHaveLength(2)
    expect(seenRequestIds[1]).toBe(seenRequestIds[0])
    expect(retried?.name).toBe('新名')
    expect(get().held).toBe(false)
    expect(get().notice).toBeNull()
    expect(get().serverAgent.revision).toBe(4)
  })

  it('settles a switch pressed just before its computer left the stage, and keeps a lost answer to send again', async () => {
    const initial = makeAgent({ revision: 3, canSearchWeb: false })
    const seen: string[] = []
    let answer: (lost?: Error) => void = () => {}
    api.mockImplementation(
      (_path, options) =>
        new Promise((resolve, reject) => {
          seen.push((options?.body as { requestId: string }).requestId)
          answer = lost => (lost ? reject(lost) : resolve(asSaved(initial, { canSearchWeb: true }, 4)))
        }),
    )
    const { get, render } = mount(initial)
    act(() => void get().enqueue({ canSearchWeb: true }))
    render(initial, { away: true })
    await act(async () => answer(new ApiTimeoutError()))
    render(initial)
    expect(get()).toMatchObject({ held: true, effectiveAgent: { canSearchWeb: true } })

    act(() => void get().retry())
    render(initial, { away: true })
    await act(async () => answer())
    render(initial)
    expect(get()).toMatchObject({ held: false, syncing: false, notice: null, serverAgent: { revision: 4, canSearchWeb: true } })
    expect(seen).toEqual([seen[0], seen[0]])
  })
})
