// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as protocol from '@latch-code/protocol'
import type {
  AppSnapshot,
  CustomAgentDetail,
  HarnessInfo,
  HarnessQuota,
  Message,
  ModelSpend,
  TaskDetail,
  TurnChanges,
} from '@latch-code/protocol'
import { useExternalNavigation } from '../src/agents/externalNavigation.ts'
import { topicSourceChip } from '../src/agents/TopicSourceChip.tsx'
import { useAgentDetail, bindAgentDataAuthority } from '../src/agents/useAgentData.ts'
import { Transcript } from '../src/components/Transcript.tsx'
import { commandLine, sameData, type TranscriptProjection } from '../src/conversation.ts'
import { announceChangesWrite, bindTurnChangesAuthority, forgetTurnChanges, useTurnChanges } from '../src/conversation/useTurnChanges.ts'
import { useTranscriptProjection } from '../src/conversation/useTranscriptProjection.ts'
import { pageApi } from '../src/core/api.ts'
import { argumentView } from '../src/format.ts'
import { bindModelSpendAuthority, useModelSpend } from '../src/settings/ModelSpend.tsx'
import { bindQuotaRefreshAuthority, HarnessLimitChip, quotaNeedsRefresh } from '../src/usage/UsageChip.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  api.mockReset()
  bindTurnChangesAuthority(null)
  bindAgentDataAuthority(null)
  bindModelSpendAuthority(null)
  bindQuotaRefreshAuthority(null)
})

const TIME = '2026-12-08T00:00:00.000Z'

function heavyDetail(stepCount: number): TaskDetail {
  const messages: Message[] = [
    { id: 'u1', role: 'user', text: 'Inspect the whole codebase', createdAt: TIME },
    ...Array.from({ length: stepCount }, (_, index) => ({
      id: `tool-${index}`,
      role: 'tool' as const,
      toolName: index % 2 === 0 ? 'read' : 'shell',
      state: 'completed' as const,
      text: `Output for step ${index}`,
      tool: {
        kind: index % 2 === 0 ? ('read' as const) : ('execute' as const),
        input: JSON.stringify(index % 2 === 0 ? { file_path: `/work/src/file-${index}.ts` } : { command: `echo step-${index}` }),
      },
      createdAt: TIME,
    })),
    { id: 'a1', role: 'assistant', text: 'Completed the audit.', createdAt: TIME },
  ]
  return {
    summary: { id: 'heavy-session', harnessId: 'claude', title: 'Heavy', status: 'idle', updatedAt: TIME },
    messages,
    approvals: [],
    liveText: '',
    cursor: messages.length,
    sync: { instanceId: 'host', revision: 1 },
  }
}

describe('heavy multi-step transcript rendering and memoization', () => {
  it('updates a reply when its source arrives without reformatting it on later commits', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const format = vi.spyOn(protocol, 'formatQuestionReply')
    const detail = heavyDetail(0)
    const question: Message = {
      id: 'question',
      role: 'assistant',
      text: 'Which one?',
      suggestedQuestions: [{ title: 'Which one?', options: ['First', 'Last'] }],
      suggestedAnswer: { answers: [{ questionId: 'q0', label: 'Which one?', choices: ['First'] }] },
    }
    const reply: Message = { id: 'reply', role: 'user', questionReplyTo: question.id, text: '> Which one?\n\nFirst' }
    const render = (messages: Message[], liveText = '') =>
      act(async () =>
        root.render(createElement(Transcript, { detail: { ...detail, messages, liveText }, approvals: [], harnessName: 'Codex' })),
      )
    try {
      await render([reply])
      expect(container.querySelector('.user-question-reply')).toBeNull()
      const messages = [question, reply, ...detail.messages]
      await render(messages)
      expect(container.querySelector('.user-question-reply dd')?.textContent).toBe('First')
      expect(format).toHaveBeenCalledOnce()
      await render(messages, 'Streaming')
      await render([...structuredClone(messages), { id: 'tail', role: 'user', text: 'Next' }])
      expect(format).toHaveBeenCalledOnce()
      await render([reply])
      expect(container.querySelector('.user-question-reply')).toBeNull()
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })

  it('defers mounting hidden tool cards on closed 305-step turns and hydrates on open, findOpen, and revealMessageId', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const detail = heavyDetail(305)
    try {
      await act(async () => {
        root.render(createElement(Transcript, { detail, approvals: [], harnessName: 'Claude' }))
      })
      // Frame 0: the collapsed steps disclosure renders its toggle without mounting 305 hidden tool cards.
      expect(container.querySelectorAll('.tool-card').length).toBe(0)
      const toggle = container.querySelector<HTMLButtonElement>('.steps-row .process-row')
      expect(toggle).not.toBeNull()

      // Opening the step list mounts only the visible head cap while keeping the remaining tail lazy.
      await act(async () => {
        toggle!.click()
      })
      const afterOpen = container.querySelectorAll('.tool-card').length
      expect(afterOpen).toBeGreaterThan(0)
      expect(afterOpen).toBeLessThan(40)
      expect(container.querySelector('.steps-rest')).not.toBeNull()

      // Opening in-session find hydrates every deferred step into the DOM.
      await act(async () => {
        root.render(createElement(Transcript, { detail, approvals: [], harnessName: 'Claude', findOpen: true }))
      })
      expect(container.querySelectorAll('.tool-card').length).toBe(305)
      const target = container.querySelector('[data-message-id="tool-290"]')
      expect(target).not.toBeNull()

      const rest = container.querySelector<HTMLButtonElement>('.steps-rest')!
      rest.focus()
      await act(async () => rest.click())
      expect(rest.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement).toBe(rest)
      expect(document.getElementById(rest.getAttribute('aria-controls')!)).toBe(rest.nextElementSibling)
      // Once the reader opens a section, leaving find or closing the section preserves the rows they inspected.
      await act(async () => {
        root.render(createElement(Transcript, { detail, approvals: [], harnessName: 'Claude' }))
        toggle!.click()
      })
      expect(toggle!.getAttribute('aria-expanded')).toBe('false')
      await act(async () => toggle!.click())
      expect(rest.getAttribute('aria-expanded')).toBe('true')
      expect(container.querySelector('[data-message-id="tool-290"]')).toBe(target)
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }

    // Targeted reveal mounts the enclosing disclosure directly without requiring findOpen.
    const revealContainer = document.createElement('div')
    document.body.append(revealContainer)
    const revealRoot = createRoot(revealContainer)
    try {
      await act(async () => {
        revealRoot.render(createElement(Transcript, { detail, approvals: [], harnessName: 'Claude' }))
      })
      expect(revealContainer.querySelector('[data-message-id="tool-290"]')).toBeNull()
      await act(async () => {
        revealRoot.render(createElement(Transcript, { detail, approvals: [], harnessName: 'Claude', revealMessageId: 'tool-290' }))
      })
      expect(revealContainer.querySelector('[data-message-id="tool-290"]')).not.toBeNull()
    } finally {
      await act(async () => revealRoot.unmount())
      revealContainer.remove()
    }
  })

  it('stabilizes unchanged Message identities across streaming snapshots and keeps sameData/parse caches exact', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const first = heavyDetail(50)
    let latest!: TranscriptProjection
    function Probe({ detail }: { detail: TaskDetail | null }) {
      latest = useTranscriptProjection(detail)
      return null
    }
    try {
      await act(async () => root.render(createElement(Probe, { detail: first })))
      const initialReplies = latest.turns[0]!.replies

      // Simulate a fresh HTTP/SSE clone where only the tail step changed and one new step arrived.
      const cloned: TaskDetail = structuredClone(first)
      cloned.messages[50] = { ...cloned.messages[50]!, text: 'Updated tail reply' }
      cloned.messages.push({
        id: 'tool-50',
        role: 'tool',
        toolName: 'read',
        state: 'completed',
        text: 'New step',
        createdAt: TIME,
      })
      await act(async () => root.render(createElement(Probe, { detail: cloned })))

      // Prior unchanged steps keep exact object identity (`===`) so memoized rows and WeakMap caches hit O(1).
      for (let i = 0; i < 49; i++) {
        expect(latest.turns[0]!.replies[i]).toBe(initialReplies[i])
      }
      expect(latest.turns[0]!.replies[49]).not.toBe(initialReplies[49])
      expect(latest.turns[0]!.replies).toHaveLength(52)

      // On revisiting a snapshot that was already compared, the cache need not inspect its history again.
      const refreshed = structuredClone(cloned)
      const readPrompt = vi.fn(() => first.messages[0]!.text)
      Object.defineProperty(refreshed.messages[0]!, 'text', { enumerable: true, get: readPrompt })
      await act(async () => root.render(createElement(Probe, { detail: refreshed })))
      expect(readPrompt).toHaveBeenCalled()
      const retained = latest
      await act(async () => root.render(createElement(Probe, { detail: null })))
      readPrompt.mockClear()
      await act(async () => root.render(createElement(Probe, { detail: refreshed })))
      expect(latest).toBe(retained)
      expect(readPrompt).not.toHaveBeenCalled()
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }

    // Tail-first sameData and memoized parsers stay exact.
    expect(sameData([1, 2, { a: 3 }], [1, 2, { a: 3 }])).toBe(true)
    expect(sameData([1, 2, { a: 3 }], [1, 2, { a: 4 }])).toBe(false)
    expect(sameData({ a: 1 }, { a: 1, b: 2 })).toBe(false)
    const parsedA = argumentView('{"command":"ls -la"}')
    const parsedB = argumentView('{"command":"ls -la"}')
    expect(parsedA).toBe(parsedB)
    const toolInfo: NonNullable<Message['tool']> = { kind: 'execute', input: '{"command":"git status"}' }
    const cmdA = commandLine(toolInfo)
    const cmdB = commandLine(toolInfo)
    expect(cmdA?.command).toBe('git status')
    expect(cmdB).toBe(cmdA)
  })

  it('preserves object identity of unchanged subagent steps across live 100+-step updates', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const makeStep = (idx: number): Message => ({
      id: `sub-step-${idx}`,
      role: 'tool',
      toolName: 'Bash',
      state: 'completed',
      text: `output ${idx}`,
      tool: { kind: 'execute', input: JSON.stringify({ command: `echo ${idx}` }), output: `output ${idx}` },
      createdAt: TIME,
    })
    const initial: TaskDetail = {
      summary: { id: 'sub-perf', harnessId: 'claude', title: 'Subagent perf', status: 'idle', updatedAt: TIME },
      messages: [
        { id: 'u-1', role: 'user', text: 'run worker', createdAt: TIME },
        {
          id: 'sub-1',
          role: 'tool',
          toolName: 'subagent',
          state: 'running',
          text: '',
          createdAt: TIME,
          subagent: {
            title: 'general-purpose',
            status: 'running',
            async: true,
            steps: Array.from({ length: 105 }, (_, i) => makeStep(i)),
          },
        },
      ],
      approvals: [],
      liveText: '',
      cursor: 1,
    }
    let latest!: TranscriptProjection
    function Probe({ detail }: { detail: TaskDetail }) {
      latest = useTranscriptProjection(detail)
      return null
    }
    try {
      await act(async () => root.render(createElement(Probe, { detail: initial })))
      const beforeSteps = latest.turns[0]!.replies[0]!.subagent!.steps
      expect(beforeSteps).toHaveLength(105)

      const next: TaskDetail = structuredClone(initial)
      next.messages[1]!.subagent!.steps.push(makeStep(105))
      await act(async () => root.render(createElement(Probe, { detail: next })))
      const afterSteps = latest.turns[0]!.replies[0]!.subagent!.steps
      expect(afterSteps).toHaveLength(106)
      for (let i = 0; i < 105; i++) {
        expect(afterSteps[i]).toBe(beforeSteps[i])
      }
      expect(afterSteps[105]!.id).toBe('sub-step-105')
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})

describe('quota freshness triggers and cooldowns', () => {
  const baseNow = Date.parse('2026-12-08T10:00:00.000Z')
  const makeQuota = (observedOffsetMs: number, resetOffsetMs: number): HarnessQuota => ({
    state: 'ok',
    observedAt: new Date(baseNow + observedOffsetMs).toISOString(),
    windows: [{ kind: 'five-hour', usedPercent: 31, resetsAt: new Date(baseNow + resetOffsetMs).toISOString() }],
  })
  const makeHarness = (quota?: HarnessQuota): HarnessInfo => ({
    id: 'claude',
    status: 'ready',
    modes: ['chat'],
    level: 'L1',
    capabilities: {
      display: { label: 'Claude', mark: 'claude' },
      models: { quota: true },
    } as HarnessInfo['capabilities'],
    ...(quota ? { quota } : {}),
  })

  it('detects missing, stale (>= 5m), and reset-crossed quota readings', () => {
    expect(quotaNeedsRefresh(undefined, baseNow)).toBe(true)
    expect(quotaNeedsRefresh(makeQuota(-60_000, 3_600_000), baseNow)).toBe(false)
    expect(quotaNeedsRefresh(makeQuota(-5 * 60_000, 3_600_000), baseNow)).toBe(true)
    expect(quotaNeedsRefresh(makeQuota(-30_000, 0), baseNow)).toBe(true)
  })

  it('refreshes on mount, turn settle, and visibility return after cooldown, and resets throttle on authority change', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ now: baseNow, toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    api.mockResolvedValue({ asked: ['claude'] })
    bindQuotaRefreshAuthority('host-a')
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    const fresh = makeHarness(makeQuota(-60_000, 3_600_000))
    try {
      // Mount triggers initial look refresh.
      await act(async () => root.render(createElement(HarnessLimitChip, { harness: fresh, active: true })))
      expect(api).toHaveBeenCalledTimes(1)
      expect(api).toHaveBeenLastCalledWith('quota/refresh', { method: 'POST', body: { ids: ['claude'] } })

      // Immediate turn settle inside 30s cooldown is throttled.
      await act(async () => root.render(createElement(HarnessLimitChip, { harness: fresh, active: false })))
      expect(api).toHaveBeenCalledTimes(1)

      // Advance past 30s cooldown and settle another turn -> refreshes proactively.
      await act(async () => {
        vi.advanceTimersByTime(31_000)
      })
      await act(async () => root.render(createElement(HarnessLimitChip, { harness: fresh, active: true })))
      await act(async () => root.render(createElement(HarnessLimitChip, { harness: fresh, active: false })))
      expect(api).toHaveBeenCalledTimes(2)

      // Returning to visible after quota ages past 5 minutes triggers a refresh.
      await act(async () => {
        vi.advanceTimersByTime(5 * 60_000)
      })
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      expect(api).toHaveBeenCalledTimes(3)

      // Authority switch clears cooldown immediately.
      bindQuotaRefreshAuthority('host-b')
      await act(async () => root.render(createElement(HarnessLimitChip, { harness: fresh, active: true })))
      await act(async () => root.render(createElement(HarnessLimitChip, { harness: fresh, active: false })))
      expect(api).toHaveBeenCalledTimes(4)
    } finally {
      await act(async () => root.unmount())
      container.remove()
    }
  })
})

describe('authority-scoped SWR caches', () => {
  it('caches turn changes across remounts when revision matches and purges synchronously on authority change or undo', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    bindTurnChangesAuthority('host-a')
    const sampleTurns: TurnChanges[] = [{ turnId: 'r1', startedAt: TIME, state: 'settled', files: 1 }]
    api.mockResolvedValue({ turns: sampleTurns })
    const turns = [{ key: 'u1', user: { id: 'u1', role: 'user' as const, text: 'Hi', turnId: 'r1', createdAt: TIME }, replies: [] }]
    const container = document.createElement('div')
    document.body.append(container)
    const observed: Array<ReadonlyMap<string, TurnChanges>> = []
    function Probe({ revision }: { revision: string }) {
      const matched = useTurnChanges('s1', turns, { enabled: true, revision, active: false, latestRunId: 'r1' })
      if (observed.length === 0) observed.push(matched)
      return null
    }
    const root1 = createRoot(container)
    try {
      await act(async () => root1.render(createElement(Probe, { revision: 'rev-1' })))
      expect(api).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root1.unmount())
    }

    // Remount with same revision: hits cache on Frame 0 and skips redundant fetch.
    observed.length = 0
    const root2 = createRoot(container)
    try {
      await act(async () => root2.render(createElement(Probe, { revision: 'rev-1' })))
      expect(observed[0]?.size).toBe(1)
      expect(api).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root2.unmount())
    }

    // Authority change purges synchronously so next mount starts empty and fetches fresh.
    bindTurnChangesAuthority('host-b')
    observed.length = 0
    const root3 = createRoot(container)
    try {
      await act(async () => root3.render(createElement(Probe, { revision: 'rev-1' })))
      expect(observed[0]?.size).toBe(0)
      expect(api).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => root3.unmount())
    }

    // announceChangesWrite / forgetTurnChanges evict the session entry.
    announceChangesWrite('s1', 'conversation')
    forgetTurnChanges('s1')
    observed.length = 0
    const root4 = createRoot(container)
    try {
      await act(async () => root4.render(createElement(Probe, { revision: 'rev-1' })))
      expect(observed[0]?.size).toBe(0)
      expect(api).toHaveBeenCalledTimes(3)
    } finally {
      await act(async () => root4.unmount())
      container.remove()
    }
  })

  it('serves cached Agent detail and model spend on Frame 0 and purges both on authority change', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    bindAgentDataAuthority('host-a')
    bindModelSpendAuthority('host-a')
    const agentDetail: CustomAgentDetail = {
      agent: {
        id: 'writer',
        name: 'Writer',
        description: 'Writes docs',
        harnessId: 'standard',
        mode: 'chat',
        avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
        instructions: 'Helpful',
        skills: [],
        skillCount: 0,
        memoryCount: 0,
        sessionCount: 0,
        available: true,
        canAutomate: true,
        revision: 1,
        createdAt: TIME,
        updatedAt: TIME,
      },
      memories: [],
      memoryChanges: [],
      sessions: [],
    }
    const spendPayload: ModelSpend = {
      month: '2026-12',
      timeZone: 'Asia/Shanghai',
      revision: 1,
      prices: [],
      budgets: [],
    }
    api.mockImplementation(path => {
      if (path === 'custom-agents/writer') return Promise.resolve(agentDetail)
      if (path === 'model-spend') return Promise.resolve(spendPayload)
      return Promise.reject(new Error(`Unexpected path ${path}`))
    })
    const snapshot: Pick<AppSnapshot, 'device' | 'customAgents' | 'generalAgent' | 'tasks' | 'agentProposals'> = {
      device: {
        id: 'd1',
        name: 'Mac',
        current: true,
        listener: 'loopback-tcp',
        scopes: ['view'],
        status: 'active',
        dataScope: 'all',
        renewAfter: '',
        createdAt: '',
        lastSeenAt: '',
        credentialExpiresAt: '',
        fingerprint: '',
        pairedBy: { method: 'invitation' },
      },
      customAgents: [agentDetail.agent],
      tasks: [],
    }

    const container = document.createElement('div')
    document.body.append(container)
    let captured = false
    let firstAgentState: string | undefined
    let firstSpendMonth: string | undefined
    function Probe() {
      const detail = useAgentDetail(snapshot, 'writer')
      const spend = useModelSpend(true, 1)
      if (!captured) {
        captured = true
        firstAgentState = detail.read.state
        firstSpendMonth = spend.spend?.month
      }
      return null
    }

    const root1 = createRoot(container)
    try {
      await act(async () => root1.render(createElement(Probe)))
      expect(firstAgentState).toBe('loading')
      expect(firstSpendMonth).toBeUndefined()
      expect(api).toHaveBeenCalledTimes(2)
    } finally {
      await act(async () => root1.unmount())
    }

    // Remount under same authority: Agent detail is ready on Frame 0 with zero extra fetch, spend renders on Frame 0 too.
    captured = false
    firstAgentState = undefined
    firstSpendMonth = undefined
    const root2 = createRoot(container)
    try {
      await act(async () => root2.render(createElement(Probe)))
      expect(firstAgentState).toBe('ready')
      expect(firstSpendMonth).toBe('2026-12')
      // Agent read skipped because version matched; model-spend still revalidates in background.
      expect(api.mock.calls.filter(([path]) => path === 'custom-agents/writer')).toHaveLength(1)
    } finally {
      await act(async () => root2.unmount())
    }

    // Authority change purges both caches synchronously.
    bindAgentDataAuthority('host-b')
    bindModelSpendAuthority('host-b')
    captured = false
    firstAgentState = undefined
    firstSpendMonth = undefined
    const root3 = createRoot(container)
    try {
      await act(async () => root3.render(createElement(Probe)))
      expect(firstAgentState).toBe('loading')
      expect(firstSpendMonth).toBeUndefined()
      expect(api.mock.calls.filter(([path]) => path === 'custom-agents/writer')).toHaveLength(2)
    } finally {
      await act(async () => root3.unmount())
      container.remove()
    }
  })
})

it('shares one preview read across a large inbox and drops stale rows on deletion and authority changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  bindAgentDataAuthority('host-a')
  const tasks = Array.from({ length: 1000 }, (_, i) => ({
    id: 'topic-' + i,
    updatedAt: TIME,
    status: 'idle',
    agent: { customAgentId: i < 20 ? 'current' : 'gone' },
  }))
  const snapshot = {
    device: { dataScope: 'all', scopes: ['view'] },
    catalog: { features: { larkConversations: true } },
    customAgents: [{ id: 'current' }],
    tasks,
    pluginTopics: tasks.map(task => ({ sessionId: task.id, receivedAt: TIME })),
  } as unknown as AppSnapshot
  let finishOld!: (value: unknown) => void
  const old = new Promise(resolve => {
    finishOld = resolve
  })
  const previews = { conversations: tasks.map(task => ({ sessionId: task.id, title: 'Original ' + task.id })) }
  api.mockResolvedValueOnce(previews).mockReturnValueOnce(old).mockResolvedValue({ conversations: [] })
  const container = document.createElement('div')
  const root = createRoot(container)
  function Probe({ value }: { value: AppSnapshot }) {
    const { external } = useExternalNavigation(value, true, undefined)
    return createElement(
      'div',
      { 'data-previews': external.previews.size },
      ...Array.from(external.bySession.keys(), id => createElement('div', { key: id }, topicSourceChip({ external }, id))),
    )
  }
  const show = (value: AppSnapshot) => act(async () => root.render(createElement(Probe, { value })))
  try {
    const deleted = { ...snapshot, customAgents: [] }
    await show(deleted)
    expect(api).not.toHaveBeenCalled()
    await show(snapshot)
    expect(container.querySelectorAll('[data-source-chip="lark"]')).toHaveLength(20)
    expect(container.firstElementChild?.getAttribute('data-previews')).toBe('20')
    await show({ ...snapshot })
    expect(api).toHaveBeenCalledTimes(1)
    await show({ ...snapshot, sourceReplyRevision: 'next' })
    expect(api).toHaveBeenCalledTimes(2)
    await show(deleted)
    await act(async () => finishOld(previews))
    expect(container.textContent).toBe('')
    expect(api).toHaveBeenCalledTimes(2)
    await show(snapshot)
    expect(container.textContent).toContain('Original')
    bindAgentDataAuthority('host-b')
    await show({ ...snapshot })
    expect(api).toHaveBeenCalledTimes(3)
    expect(container.textContent).not.toContain('Original')
    await show({ ...snapshot, device: { ...snapshot.device, dataScope: 'work' } })
    expect(container.textContent).toBe('')
    expect(api).toHaveBeenCalledTimes(3)
  } finally {
    await act(async () => root.unmount())
  }
})
