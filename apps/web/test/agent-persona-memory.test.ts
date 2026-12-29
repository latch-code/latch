// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { placeSkillUses } from '../src/agents/TopicLearning.tsx'
import { SkillText } from '../src/agents/SkillProposalRow.tsx'
import { SkillFeedback } from '../src/agents/SkillFeedback.tsx'
import { overviewVersion, updatePreview, visibleSkillCount } from '../src/agents/LearningOverview.tsx'
import { skillOutcomes } from '../src/agents/skillOutcomes.ts'
import { SkillHistory, skillComparison } from '../src/agents/SkillHistory.tsx'
import type {
  AgentSkillUpdate,
  AppSnapshot,
  SessionSkillUse,
  PersonalSkillHistory,
  PersonalSkillUse,
  SkillAssessment,
  AgentMemory,
  CustomAgentDetail,
  HarnessInfo,
  MemoryProposal,
} from '@latch-code/protocol'
import { helperRequest, templateFill } from '../src/agents/HelperCreate.tsx'
import { MemoryTab } from '../src/agents/Memory.tsx'
import { cleanPersona, draftOf, patchOf, rebaseDraft } from '../src/agents/model.ts'
import { IdentityMarkdownSheet, PersonaStudioFields } from '../src/agents/PersonaStudio.tsx'
import { findAgentTemplate } from '../src/agents/templates.ts'
import { mergeSavedAgent } from '../src/agents/useAgentData.ts'
import type { AgentWrites } from '../src/agents/useAgentWrites.ts'
import { setLocale } from '../src/core/i18n.ts'

afterEach(() => {
  setLocale('zh-CN')
  document.body.replaceChildren()
  vi.unstubAllGlobals()
})

function stubWrites(run = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))): AgentWrites {
  return {
    state: null,
    saving: false,
    held: false,
    run: run as never,
    retry: vi.fn(async () => undefined) as never,
    clear: vi.fn(),
  }
}

function sampleDetail(): CustomAgentDetail {
  return {
    agent: {
      id: 'agt_reviewer',
      name: '专业 Reviewer',
      description: '代码评审专家',
      persona: { style: 'rigorous', voice: '克制犀利', boundaries: '不合并 PR' },
      voiceStyle: 'rigorous',
      harnessId: 'standard',
      mode: 'agent',
      instructions: '先给结论。',
      skills: [],
      skillCount: 0,
      memoryCount: 2,
      memoryStamp: 'abcd1234abcd1234',
      sessionCount: 1,
      available: true,
      canAutomate: true,
      avatar: { kind: 'face', bracket: 'angle', eyes: 'dot', hue: 'slate' },
      revision: 3,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
    memories: [],
    memoryChanges: [],
    sessions: [],
  }
}

describe('Persona draft, template fill, and Identity.md preview', () => {
  it('normalizes persona, emits null when cleared in patchOf, detects concurrent conflicts, and merges voiceStyle', () => {
    expect(cleanPersona({ voice: '  \n ', boundaries: '  ' })).toBeUndefined()
    expect(cleanPersona({ style: 'concise', voice: ' 一针见血\n ' })).toEqual({ style: 'concise', voice: '一针见血' })

    const detail = sampleDetail()
    const base = draftOf(detail.agent)
    expect(base.persona).toEqual({ style: 'rigorous', voice: '克制犀利', boundaries: '不合并 PR' })
    expect(patchOf(base, { ...base, persona: undefined })).toEqual({ persona: null })
    expect(patchOf(base, { ...base, persona: { style: 'warm', voice: '耐心细致' } })).toEqual({
      persona: { style: 'warm', voice: '耐心细致' },
    })

    const serverNext = { ...base, persona: { style: 'concise' as const, voice: '服务器改了' } }
    const localEdit = { ...base, persona: { style: 'warm' as const, voice: '本地改了' } }
    const rebased = rebaseDraft(base, serverNext, localEdit)
    expect(rebased.conflicts).toEqual(['persona'])
    expect(rebased.draft.persona).toEqual(localEdit.persona)

    const merged = mergeSavedAgent(detail, { ...detail.agent, persona: { style: 'warm' }, revision: 4 })
    expect(merged.agent.voiceStyle).toBe('warm')
    expect(merged.agent.memoryStamp).toBe('abcd1234abcd1234')
  })

  it('fills persona from built-in templates and omits persona for remote workComputer proxies', () => {
    const reviewer = findAgentTemplate('pr-review')!
    const standard = {
      id: 'standard',
      modes: ['agent', 'chat'],
      capabilities: { models: { owner: 'latch' } },
      agentContext: 'private',
      skills: 'native',
    } as unknown as Pick<HarnessInfo, 'id' | 'modes' | 'capabilities' | 'skills' | 'agentContext'>
    const filled = templateFill(reviewer)
    expect(filled.persona).toMatchObject({ style: 'rigorous' })
    expect(filled.persona.voice?.length).toBeGreaterThan(4)

    const localReq = helperRequest(standard, {
      harnessId: 'standard',
      name: reviewer.name,
      description: reviewer.description,
      ...filled,
    })
    expect(localReq.persona).toEqual(filled.persona)

    const remoteReq = helperRequest(
      standard,
      { harnessId: 'standard', name: reviewer.name, description: reviewer.description, ...filled },
      { hostId: 'a'.repeat(52), agentId: 'agt_remote' },
    )
    expect(remoteReq).not.toHaveProperty('persona')
  })

  it('renders live compiled 身份.md with joined rooms and updates speaking style interactively', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const onChange = vi.fn()
    try {
      act(() => {
        root.render(
          createElement(
            'div',
            null,
            createElement(PersonaStudioFields, {
              name: '专业 Reviewer',
              description: '代码与算法评审',
              persona: { style: 'rigorous', response: 'evidence', voice: '克制敏锐' },
              instructions: '重点检查并发安全。',
              rooms: ['Eval 算法讨论交流群'],
              disabled: false,
              onChange,
            }),
            createElement(IdentityMarkdownSheet, {
              name: '专业 Reviewer',
              description: '代码与算法评审',
              persona: { style: 'rigorous', response: 'evidence', voice: '克制敏锐', boundaries: '不越权合入' },
              instructions: '重点检查并发安全。',
              rooms: ['Eval 算法讨论交流群'],
            }),
          ),
        )
      })
      const pre = container.querySelector('.agent-identity-pre')?.textContent ?? ''
      expect(pre).toContain('# 专业 Reviewer · 身份.md')
      expect(pre).toContain('严谨审慎')
      expect(pre).toContain('克制敏锐')
      expect(pre).toContain('不越权合入')
      expect(pre).toContain('先区分已经验证的结果')
      expect(pre).not.toContain('第一人称，结论先行')
      expect(pre).toContain('「Eval 算法讨论交流群」')
      expect(pre).toContain('重点检查并发安全。')

      const conciseBtn = [...container.querySelectorAll<HTMLButtonElement>('.agent-persona-pills button')].find(btn =>
        btn.textContent?.includes('极简干练'),
      )
      expect(conciseBtn).toBeDefined()
      act(() => conciseBtn!.click())
      expect(onChange).toHaveBeenCalledWith({ style: 'concise', response: 'evidence', voice: '克制敏锐' })
    } finally {
      act(() => root.unmount())
    }
  })
})

describe('MemoryTab shared user profile, core pinning, categories, and trusted batch proposals', () => {
  it('renders 关于你 without legacy 通用, filters categorized/core memories, and excludes external proposals from batch save', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const run = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({}))
    const memories: AgentMemory[] = [
      {
        id: 'mem_00000001-0000-4000-8000-000000000000',
        content: '所有离线评测集统一存为 JSONL',
        pinned: true,
        category: 'decision',
        revision: 1,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
      {
        id: 'mem_00000002-0000-4000-8000-000000000000',
        content: '汇报习惯结论先行',
        category: 'preference',
        revision: 1,
        createdAt: '2026-11-01T00:01:00.000Z',
        updatedAt: '2026-11-01T00:01:00.000Z',
      },
      {
        id: 'mem_00000003-0000-4000-8000-000000000000',
        content: '单测统一使用 Vitest',
        category: 'knowledge',
        revision: 1,
        createdAt: '2026-11-01T00:02:00.000Z',
        updatedAt: '2026-11-01T00:02:00.000Z',
      },
      {
        id: 'mem_00000004-0000-4000-8000-000000000000',
        content: '踩坑复盘：避免长路径超过 Unix socket 上限',
        category: 'lesson',
        revision: 1,
        createdAt: '2026-11-01T00:03:00.000Z',
        updatedAt: '2026-11-01T00:03:00.000Z',
      },
    ]
    const proposals: MemoryProposal[] = [
      {
        id: 'prp_00000001-0000-4000-8000-000000000000',
        content: '可信提议一',
        category: 'lesson',
        origin: 'agent',
        external: false,
        state: 'pending',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        source: { sessionId: 's1' },
      },
      {
        id: 'prp_00000002-0000-4000-8000-000000000000',
        content: '可信提议二',
        origin: 'user',
        external: false,
        state: 'pending',
        createdAt: '2026-11-01T00:01:00.000Z',
        updatedAt: '2026-11-01T00:01:00.000Z',
        source: { sessionId: 's1' },
      },
      {
        id: 'prp_00000003-0000-4000-8000-000000000000',
        content: '来自网页的外部提议',
        origin: 'agent',
        external: true,
        state: 'pending',
        createdAt: '2026-11-01T00:02:00.000Z',
        updatedAt: '2026-11-01T00:02:00.000Z',
        source: { sessionId: 's1' },
      },
    ]
    const summary = sampleDetail().agent
    try {
      act(() => {
        root.render(
          createElement(MemoryTab, {
            owner: summary.id,
            memories,
            proposals,
            writes: stubWrites(run),
            disabled: false,
            onReload: () => {},
            sharedProfile: {
              agent: summary,
              canRun: true,
              profile: { content: '我习惯用 TypeScript 和 pnpm。', revision: 2, updatedAt: '2026-11-01T00:00:00.000Z' },
            },
          }),
        )
      })
      expect(container.querySelector('.agent-shared-profile')?.textContent).toContain('我习惯用 TypeScript 和 pnpm。')
      // The pressed pin says a memory is core and the count waits until the limit is near. Who else reads this stays on its heading.
      expect(container.querySelector('.agent-memory-core-meter')).toBeNull()
      expect(container.querySelector('.agent-shared-profile-title')?.textContent).toContain('跨 Agent 共享')
      expect(container.querySelector('.agent-memory-row[data-pinned] .agent-memory-badges')?.textContent ?? '').not.toContain('核心')
      expect(container.querySelector('.memory-proposal-category')?.textContent).toBe('经验')

      // Batch button counts ONLY the 2 non-external proposals, never the external proposal!
      const batchBtn = [...container.querySelectorAll<HTMLButtonElement>('.agent-memory-proposals-head button')].find(btn =>
        btn.textContent?.includes('保存全部可信'),
      )
      expect(batchBtn?.textContent).toBe('保存全部可信 (2)')
      await act(async () => {
        batchBtn!.click()
      })
      expect(run).toHaveBeenCalledTimes(2)
      expect(run.mock.calls.map(call => call[1])).toEqual([
        `custom-agents/${summary.id}/proposals/prp_00000001-0000-4000-8000-000000000000/save`,
        `custom-agents/${summary.id}/proposals/prp_00000002-0000-4000-8000-000000000000/save`,
      ])

      // Filter by 核心 (`core`) shows only the pinned memory.
      const coreFilter = [...container.querySelectorAll<HTMLButtonElement>('.agent-memory-filters button')].find(
        btn => btn.textContent === '核心',
      )
      act(() => coreFilter!.click())
      const rows = [...container.querySelectorAll('.agent-memory-list .agent-memory-row')]
      expect(rows).toHaveLength(1)
      expect(rows[0]?.textContent).toContain('JSONL')
    } finally {
      act(() => root.unmount())
    }
  })

  it('produces natural first-person colleague greetings and actionable duty starters without role-noun grammar collisions', async () => {
    const { colleagueGreeting, openingActions } = await import('../src/agents/opening.ts')
    expect(colleagueGreeting('专业 Reviewer', '代码与算法评审搭档')).toBe('我是 专业 Reviewer，你的代码与算法评审搭档。')
    expect(colleagueGreeting('架构师', '专注并发竞态与存储边界审查')).toBe('我是 架构师，专注并发竞态与存储边界审查。')
    expect(colleagueGreeting('资料助手', '查资料，写成一页摘要')).toBe('我是 资料助手，主要帮你查资料，写成一页摘要。')
    expect(colleagueGreeting('岚', '移动端体验与可用性评审')).toBe('我是 岚，负责移动端体验与可用性评审。')
    expect(colleagueGreeting('助手', '')).toBe('我是 助手，随时可以把接下来要推进的事交给我。')

    const roleActions = openingActions({
      description: '代码与算法评审搭档',
      abilities: [],
      mode: 'agent',
      schedules: [],
      canAutomate: false,
      project: undefined,
    })
    expect(roleActions[0]).toMatchObject({
      id: 'duty',
      label: '帮我审阅一段代码或方案',
    })
  })

  it('renders SkillProposalRow as create or update, keeps skill proposals out of batch memory save, and adopts saved agent skills', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const updatedAgent = {
      ...sampleDetail().agent,
      ownSkills: [{ id: '11111111-1111-4111-8111-111111111111', name: 'JSONL 回归排查', description: '排查评测回归', content: '步骤 1' }],
      revision: 4,
    }
    const run = vi.fn(async () => ({ proposalId: 'prp_skill_1', skillId: '11111111-1111-4111-8111-111111111111', agent: updatedAgent }))
    const onAdoptAgent = vi.fn()
    const proposals: MemoryProposal[] = [
      {
        id: 'prp_mem_1',
        content: '偏好单测先行',
        origin: 'agent',
        external: false,
        source: { sessionId: 's1' },
        state: 'pending',
        createdAt: '2026-11-02T00:00:00.000Z',
        updatedAt: '2026-11-02T00:00:00.000Z',
      },
      {
        id: 'prp_skill_1',
        kind: 'skill',
        skillChange: 'update',
        previousSkill: updatedAgent.ownSkills[0]!,
        skill: { name: 'JSONL 回归排查', description: '排查评测回归时使用' },
        content: '1. 先对比 baseline\n2. 检查失败样本',
        reason: '已验证的排查流程',
        origin: 'agent',
        external: false,
        source: { sessionId: 's1' },
        state: 'pending',
        createdAt: '2026-11-02T00:01:00.000Z',
        updatedAt: '2026-11-02T00:01:00.000Z',
      },
    ]
    try {
      act(() => {
        root.render(
          createElement(MemoryTab, {
            owner: 'agt_reviewer',
            memories: [],
            proposals,
            writes: stubWrites(run),
            disabled: false,
            onReload: vi.fn(),
            onAdoptAgent,
          }),
        )
      })
      // Host-identified updates are reviewed individually and excluded from batch saving.
      expect(container.querySelector('.skill-proposal')?.textContent).toContain('更新技能')
      expect(container.querySelector('.skill-proposal')?.textContent).toContain('JSONL 回归排查')
      const batchBtn = [...container.querySelectorAll<HTMLButtonElement>('.agent-memory-proposals-head button')].find(btn =>
        btn.textContent?.includes('保存全部可信'),
      )
      expect(batchBtn).toBeUndefined()

      const expand = container.querySelector<HTMLButtonElement>('.skill-proposal-head button')!
      act(() => expand.click())
      expect(container.querySelector('.skill-proposal')?.textContent).toContain('步骤 1')
      const saveSkillBtn = [...container.querySelectorAll<HTMLButtonElement>('.skill-proposal button')].find(
        btn => btn.textContent === '确认更新',
      )
      expect(saveSkillBtn).toBeDefined()
      await act(async () => {
        saveSkillBtn!.click()
      })
      expect(onAdoptAgent).toHaveBeenCalledWith(updatedAgent)
    } finally {
      act(() => root.unmount())
    }
  })
})

it('compares like rated tasks across adjacent skill versions, including regression and insufficient samples', () => {
  const skill = { id: 'one', name: '检查', description: '发版前', content: '检查耗时' }
  const row: PersonalSkillHistory = {
    current: { version: 2, origin: 'proposal', skill },
    previous: [{ version: 1, origin: 'manual', skill }],
    uses: [],
  }
  const add = (version: number, assessment?: SkillAssessment) => {
    const id = String(row.uses.length)
    row.uses.unshift({
      id,
      version,
      messageId: id,
      runId: id,
      sessionId: 'session',
      at: new Date().toISOString(),
      revision: 1,
      ...(assessment ? { assessment } : {}),
    })
  }
  add(1, 'passed')
  add(1, 'failed')
  add(1, 'reworked')
  add(2, 'passed')
  add(2, 'passed')
  add(2, 'unrelated')
  add(2)
  expect(skillComparison(row)).toMatchObject({
    latest: { passed: 2, rated: 2, pending: 1 },
    previous: { passed: 1, rated: 3 },
    delta: undefined,
  })
  expect(skillComparison(row).pair).toBeDefined()
  add(2, 'reworked')
  expect(skillComparison(row).delta).toBe(33)
  for (const use of row.uses) if (use.version === 1) use.assessment = 'passed'
  expect(skillComparison(row).delta).toBe(-33)
  row.uses.findLast(use => use.version === 2)!.assessment = 'unrelated'
  expect(skillComparison(row)).toMatchObject({ delta: undefined, pair: undefined })
  row.uses.findLast(use => use.version === 2)!.assessment = 'passed'
  row.current.version = 3
  for (const use of row.uses) if (use.version === 2) use.version = 3
  expect(skillComparison(row)).toMatchObject({ delta: undefined, pair: undefined })
})

it('keeps the adoption sample separate from comparable ratings and requires evidence from the version being reviewed', () => {
  const skill = { id: 'review', name: '发布检查', description: '发版前', content: '检查失败用例。' }
  const use = (id: string, version: number, assessment?: SkillAssessment): PersonalSkillUse => ({
    id,
    sessionId: 'chat',
    messageId: 'm' + id,
    runId: 'r' + id,
    version,
    revision: 1,
    at: '2026-12-26T12:00:00.000Z',
    task: id,
    settled: true,
    ...(assessment ? { assessment } : {}),
  })
  const history: PersonalSkillHistory = {
    current: { skill, version: 3, origin: 'restore', fromVersion: 1 },
    previous: [
      { skill, version: 2, origin: 'proposal' },
      { skill, version: 1, origin: 'manual' },
    ],
    uses: [
      use('排除', 3, 'unrelated'),
      { ...use('处理中', 3), settled: false },
      use('待评价', 3),
      use('新返工', 3, 'reworked'),
      { ...use('有原因', 3, 'reworked'), correction: '比较耗时' },
      use('上版一', 2, 'passed'),
      use('上版二', 2, 'passed'),
      use('上版三', 2, 'passed'),
      { ...use('旧任务', 1, 'failed'), correction: '旧原因' },
    ],
  }
  const { current, previous, versions } = skillOutcomes(history)
  expect(current).toMatchObject({ uses: 5, rated: 2, rate: 0, awaiting: 1, delta: undefined, advice: undefined })
  expect(previous).toMatchObject({ uses: 3, rated: 3, rate: 100, delta: undefined })
  expect(versions[2]).toMatchObject({ version: 1, uses: 1, rated: 1, failed: 1 })
  const passed = use('本版通过', 3, 'passed')
  const updated = { ...history, uses: [passed, ...history.uses] }
  expect(skillOutcomes(updated).current).toMatchObject({ rate: 33, delta: -67, advice: 'regression', evidence: { id: '有原因' } })
  expect(skillOutcomes({ ...updated, previous: history.previous.slice(1) }).current).toMatchObject({ delta: undefined, advice: 'rework' })
  const failed = { ...history, previous: [], uses: [use('失败 1', 3, 'failed'), use('失败 2', 3, 'failed'), passed] }
  expect(skillOutcomes(failed).current).toMatchObject({ advice: 'failure', evidence: { id: '失败 1' } })
  expect(skillOutcomes({ ...failed, uses: failed.uses.map(u => ({ ...u, settled: false })) }).current.evidence).toBeUndefined()
  expect(skillOutcomes({ ...failed, uses: [] }).current).toMatchObject({ uses: 0, rated: 0, rate: undefined, advice: undefined })
})

it('links a decline to the exact source, allowing only a manual draft for a current correction in the same chat', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const open = vi.fn()
  const improve = vi.fn()
  const run = vi.fn(async () => ({}))
  const skill = { id: 'checks', name: '发布核验', description: '发布前', content: '核对结果' }
  const history: PersonalSkillHistory = {
    current: { version: 3, origin: 'proposal', skill },
    previous: [
      { version: 2, origin: 'manual', skill },
      { version: 1, origin: 'manual', skill },
    ],
    uses: ['passed', 'reworked', 'failed', 'unrelated', 'passed', 'passed', 'passed'].map((assessment, index) => ({
      id: String(index),
      sessionId: 'chat',
      messageId: 'm' + index,
      runId: 'r' + index,
      at: '2026-12-26T12:00:00.000Z',
      task: '任务' + index,
      revision: 1,
      settled: true,
      version: index < 4 ? 3 : 2,
      assessment: assessment as SkillAssessment,
      ...(index === 2 ? { correction: '比较耗时' } : {}),
    })),
  }
  const other: PersonalSkillHistory = {
    current: { version: 1, origin: 'manual', skill: { ...skill, id: 'second', name: '另一项' } },
    previous: [],
    uses: [],
  }
  const render = (improveSessionId: string, disabled = false, skillId = 'checks') =>
    act(() => {
      root.render(
        createElement(SkillHistory, {
          owner: 'agent',
          skillId,
          improveSessionId,
          disabled,
          open,
          onImprove: improve,
          reload: vi.fn(),
          writes: stubWrites(run),
          read: { state: 'ready', value: { revision: 1, histories: [other, history] } },
        }),
      )
    })
  const button = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('.agent-skill-advice button')].find(item => item.textContent === name)
  try {
    render('chat')
    expect(container.querySelector('summary')?.textContent).toContain('发布核验')
    const scores = container.querySelectorAll('.agent-skill-score')
    expect(scores).toHaveLength(3)
    expect(scores[0]?.textContent).toContain('采用 4 次')
    expect(scores[0]?.textContent).toContain('一次通过 1 / 3')
    expect(scores[0]?.textContent).toContain('33%')
    expect(scores[2]?.textContent).toContain('采用 0 次')
    expect(container.querySelector('[data-decline]')?.textContent).toContain('下降 67 个百分点')
    act(() => button('核对原任务')!.click())
    expect(open).toHaveBeenCalledExactlyOnceWith('chat', 'm2')
    act(() => button('起草改进请求')!.click())
    expect(improve).toHaveBeenCalledExactlyOnceWith(history.current, history.uses[2])
    expect(run).not.toHaveBeenCalled()
    render('other')
    expect(button('起草改进请求')).toBeUndefined()
    render('chat', true)
    expect(button('起草改进请求')).toBeUndefined()
    expect(button('核对原任务')).toBeDefined()
    render('chat', false, 'expired')
    expect(container.querySelector('[role=status]')?.textContent).toContain('已不在保留的记录中')
  } finally {
    act(() => root.unmount())
  }
})

it('shows a correction beside the exact version change, preserving original links and keeping older uses separate after restore', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const open = vi.fn()
  const skill = { id: 'check', name: '发布检查', description: '发布时', content: '检查失败。' }
  const task = { sessionId: 's1', revision: 1, settled: true, at: '2026-12-03T02:00:00.000Z' }
  const history: PersonalSkillHistory = {
    current: {
      version: 2,
      origin: 'proposal',
      source: { sessionId: 's1', messageId: 'proposal' },
      skill: { ...skill, content: '检查失败和耗时。' },
    },
    previous: [{ version: 1, origin: 'manual', skill }],
    uses: [
      { ...task, id: 'selected', version: 2, messageId: 'm2', runId: 'r2', task: '周二', assessment: 'passed' },
      { ...task, id: 'prior', version: 1, messageId: 'm1', runId: 'r1', task: '周一', assessment: 'reworked', correction: '还要比较耗时' },
    ],
  }
  const render = (row: PersonalSkillHistory, disabled = false, overview = false) =>
    act(() => {
      root.render(
        createElement(SkillHistory, {
          owner: 'agent',
          ...(overview ? { skillId: skill.id } : { highlight: 'selected' }),
          open,
          reload: vi.fn(),
          read: { state: 'ready', value: { revision: 5, histories: [row] } },
          disabled,
          writes: stubWrites(),
        }),
      )
    })
  const expand = (details: HTMLDetailsElement) =>
    act(() => {
      details.open = true
      details.dispatchEvent(new Event('toggle'))
    })
  try {
    render(history)
    expect(container.querySelector('.agent-review-filters')).toBeNull()
    const uses = container.querySelectorAll('.agent-skill-use')
    expect(uses).toHaveLength(2)
    expect(uses[0]!.textContent).toContain('本次采用')
    expect(uses[0]!.getAttribute('aria-current')).toBe('true')
    expect(container.querySelector('.agent-prior-skill')).toBeNull()
    expect(container.querySelector('.agent-skill-version summary')?.getAttribute('aria-label')).toContain('发布检查 V2')
    expect(uses[1]!.textContent).toContain('上版末次')
    expect(uses[1]!.textContent).toContain('还要比较耗时')
    expect(container.querySelector('.agent-step-preview .skill-text-new')?.textContent).toBe('和耗时')
    expect(container.querySelector('.agent-skill-stats')?.textContent).not.toContain('待评价 0')
    expect(container.querySelector('.agent-skill-stats')?.textContent).not.toContain('个百分点')
    act(() => uses[1]!.querySelector<HTMLButtonElement>('.agent-skill-link')!.click())
    expect(open).toHaveBeenCalledWith('s1', 'm1')
    expand(container.querySelector<HTMLDetailsElement>('.agent-skill-version details')!)
    act(() => container.querySelector<HTMLButtonElement>('.agent-skill-version .agent-skill-line button')!.click())
    expect(open).toHaveBeenCalledWith('s1', 'proposal')
    expand(container.querySelector<HTMLDetailsElement>('.agent-skill-log > details')!)
    expect(container.querySelector('.agent-prior-skill summary')?.getAttribute('aria-label')).toContain('发布检查 V1')

    const later: PersonalSkillUse = { ...task, id: 'latest', version: 2, messageId: 'm3', runId: 'r3', task: '周三' }
    render({ ...history, uses: [later, ...history.uses] }, false, true)
    const linked = [...container.querySelectorAll('.agent-skill-use')].map(el => el.textContent)
    expect(linked[0]).toContain('新版首次采用')
    expect(linked[0]).toContain('周二')
    expect(linked[1]).toContain('上版末次')
    expect(linked[1]).toContain('周一')
    expect(linked[2]).toContain('周三')

    const long = '逐条比对报表'.repeat(100)
    render(
      {
        ...history,
        current: { origin: 'restore', fromVersion: 1, version: 3, skill: { ...skill, name: '新名称', content: long } },
        previous: [history.current, ...history.previous],
      },
      true,
    )
    expect(container.querySelector('.agent-skill-history > summary')?.textContent).toContain(skill.name)
    expect(container.querySelector('.agent-skill-use[data-selected]')?.textContent).toContain('V2')
    expect(container.textContent).toContain('当前版本 V3')
    expect(container.textContent).not.toContain(long)
    const restore = [...container.querySelectorAll('button')].filter(button => button.textContent === '恢复 V2')
    expect(restore).toHaveLength(1)
    expect(restore[0]!.getAttribute('aria-disabled')).toBe('true')
    expand(container.querySelectorAll<HTMLDetailsElement>('.agent-skill-version details')[1]!)
    expect(container.querySelector('.skill-proposal-body')?.textContent).toBe(long)
  } finally {
    act(() => root.unmount())
  }
})

it('filters only verified pending uses and groups repeated rework by the actual skill version without losing source or rating identity', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const open = vi.fn()
  const run = vi.fn(async (..._args: unknown[]) => ({}))
  const skill = { id: 'report', name: '发布检查', description: '发布时', content: '检查耗时' }
  const use = (id: string, version: number, assessment?: SkillAssessment): PersonalSkillUse => ({
    id,
    version,
    task: id,
    messageId: 'm-' + id,
    runId: 'r-' + id,
    sessionId: 'chat',
    revision: 7,
    at: '2026-12-03T02:00:00.000Z',
    settled: true,
    ...(assessment ? { assessment } : {}),
  })
  const one: PersonalSkillHistory = {
    current: { version: 2, origin: 'manual', skill },
    previous: [{ version: 1, origin: 'manual', skill: { ...skill, name: '改名前的检查' } }],
    uses: [
      use('新版仅返工一次', 2, 'reworked'),
      use('新任务', 2),
      { ...use('未结束', 2), settled: false },
      { id: 'missing', version: 2, sessionId: 'chat', messageId: 'gone', runId: 'r-missing', at: '2026-12-03T02:00:00.000Z', revision: 1 },
      use('排除', 2, 'unrelated'),
      use('旧任务', 1),
      { ...use('旧版返工一', 1, 'reworked'), correction: '比较两次的耗时' },
      use('旧版返工二', 1, 'reworked'),
      use('通过', 1, 'passed'),
      use('失败', 1, 'failed'),
      use('排除旧任务', 1, 'unrelated'),
    ],
  }
  const two: PersonalSkillHistory = {
    current: { version: 1, origin: 'manual', skill: { ...skill, id: 'other', name: '另一技能' } },
    previous: [],
    uses: [use('另一次返工', 1, 'reworked'), use('另一项任务', 1, 'failed')],
  }
  const render = (histories: PersonalSkillHistory[], disabled = false) =>
    act(() => {
      root.render(
        createElement(SkillHistory, {
          owner: 'agent',
          open,
          disabled,
          reload: vi.fn(),
          writes: stubWrites(run),
          read: { state: 'ready', value: { revision: 5, histories } },
        }),
      )
    })
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('.agent-review-filters button')]
  const button = (text: string) => [...container.querySelectorAll('button')].find(item => item.textContent === text)!
  try {
    render([{ ...one, uses: one.uses.filter(item => item.version === 2) }])
    expect(buttons()).toHaveLength(0)
    render([one, two])
    expect(buttons().map(item => item.textContent)).toEqual(['全部', '待评价 2', '多次返工 1 版'])
    expect(container.querySelector('.agent-skill-score')?.textContent).toContain('待评价 1')
    act(() => {
      buttons()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    expect(buttons()[1]!.getAttribute('aria-pressed')).toBe('true')
    expect(document.activeElement).toBe(buttons()[1])
    expect(container.textContent).toContain('新任务')
    expect(container.textContent).not.toContain('未结束')
    expect(container.textContent).not.toContain('原消息不可用')
    expect(container.textContent).not.toContain('排除')
    expect(container.querySelectorAll('.agent-skill-review')).toHaveLength(2)
    act(() => button('新任务').click())
    expect(open).toHaveBeenCalledWith('chat', 'm-新任务')
    act(() => button('评价这次任务').click())
    expect(run).not.toHaveBeenCalled()
    await act(async () => {
      button('一次通过').click()
    })
    expect(run).toHaveBeenCalledExactlyOnceWith('learning:assess', 'custom-agents/agent/learning/assess', 'POST', {
      useId: '新任务',
      baseRevision: 7,
      assessment: 'passed',
    })
    act(() => buttons()[2]!.click())
    expect(container.querySelectorAll('.agent-skill-review')).toHaveLength(1)
    expect(container.textContent).toContain('改名前的检查')
    expect(container.textContent).toContain('V1 · 旧版')
    expect(container.textContent).toContain('4 次评价中，2 次返工后通过')
    expect(container.textContent).toContain('比较两次的耗时')
    expect(container.textContent).not.toContain('另一次返工')
    expect(container.textContent).not.toContain('新版仅返工一次')
    expect(container.querySelectorAll('.agent-skill-use')).toHaveLength(2)
    act(() => button('旧版返工一').click())
    expect(open).toHaveBeenLastCalledWith('chat', 'm-旧版返工一')

    render([one, two], true)
    expect(buttons().map(item => item.textContent)).toEqual(['全部', '多次返工 1 版'])
    expect(button('更改评价').getAttribute('aria-disabled')).toBe('true')
    const changed = { ...one, uses: one.uses.filter(item => item.id !== '旧版返工二') }
    render([changed, two])
    expect(buttons().map(item => item.textContent)).toEqual(['全部', '待评价 2'])
    expect(buttons()[0]!.getAttribute('aria-pressed')).toBe('true')
    render([changed, two], true)
    expect(buttons()).toHaveLength(0)
    expect(container.textContent).not.toContain('待评价')
  } finally {
    act(() => root.unmount())
  }
})

it('returns keyboard focus on cancel, warns before removing a correction, and sends only a valid explicit edit', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const run = vi.fn(async (..._args: unknown[]) => ({}))
  const use = { id: 'prev', assessment: 'failed' as const, correction: '原原因', revision: 7 }
  const button = (name: string) => [...container.querySelectorAll('button')].find(item => item.textContent === name)!
  const key = (target: Element, name: string) =>
    target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
  try {
    act(() => root.render(createElement(SkillFeedback, { profile: true, use, writes: stubWrites(run), owner: 'agent', disabled: false })))
    act(() => button('更改评价').click())
    expect(container.textContent).toContain('更改或清除评价会同时移除原来的原因')
    act(() => {
      key(button('取消'), 'Escape')
    })
    expect(document.activeElement).toBe(button('更改评价'))
    act(() => button('修改原因').click())
    act(() => {
      key(container.querySelector('input')!, 'Escape')
    })
    expect(document.activeElement).toBe(button('修改原因'))
    act(() => button('修改原因').click())
    const input = container.querySelector('input')!
    const type = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    type('隐形\u200b字符')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    act(() => {
      key(input, 'Enter')
    })
    expect(run).not.toHaveBeenCalled()
    type(' 补上耗时 ')
    await act(async () => {
      key(input, 'Enter')
    })
    expect(run).toHaveBeenCalledExactlyOnceWith('learning:assess', 'custom-agents/agent/learning/assess', 'POST', {
      useId: 'prev',
      baseRevision: 7,
      assessment: 'failed',
      correction: '补上耗时',
    })
  } finally {
    act(() => root.unmount())
  }
})

it('keeps reviewed steps intact while marking changes and showing invisible characters', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const el = document.body.appendChild(document.createElement('div'))
  const root = createRoot(el)
  try {
    const text = '检查👩‍💻耗时。'
    act(() => root.render(createElement(SkillText, { text, other: '检查👨‍💻耗时。' })))
    expect(el.textContent).toBe(text)
    expect(el.querySelector('mark')?.textContent).toBe('👩‍💻')
    // The shared preview escapes a joiner after a skin-tone modifier. Highlighting must preserve its warning.
    act(() => root.render(createElement(SkillText, { text: '检查👩🏿‍💻耗时。', other: text })))
    expect(el.querySelector('.hidden-char')?.textContent).toContain('200D')
    act(() => root.render(createElement(SkillText, { text: '检查\u202e耗时。', other: '检查耗时。' })))
    expect(el.querySelector('.hidden-char')?.textContent).toContain('202E')
    expect(el.textContent).not.toContain('\u202e')
  } finally {
    act(() => root.unmount())
  }
})

it('shows only adopted skills on the exact settled turn, never a nearby reply or a different session', () => {
  const row: SessionSkillUse = {
    id: 'a',
    version: 1,
    skillId: 'check',
    name: '核对报告',
    revision: 1,
    sessionId: 'active',
    messageId: 'msg',
    runId: 'run',
    at: '2026-12-03T02:00:00.000Z',
  }
  const messages = [{ id: 'msg', role: 'user' as const, text: '周报', turnId: 'run', turn: { endedAt: row.at } }]
  expect(
    placeSkillUses([row, { ...row, id: 'b', skillId: 'sort' }], 'active', messages)
      .get('msg')
      ?.map(u => u.id),
  ).toEqual(['a', 'b'])
  expect(placeSkillUses([row], 'active', []).size).toBe(0)
  expect(placeSkillUses([row], 'other', messages).size).toBe(0)
  expect(placeSkillUses([{ ...row, runId: 'other' }], 'active', messages).size).toBe(0)
  expect(placeSkillUses([row], 'active', [{ ...messages[0]!, turn: {} }]).size).toBe(0)
})

describe('the daily learning summary', () => {
  it('invalidates on edits and ratings, hides restricted profiles and ignores unrelated activity', () => {
    const version = (revision: number, learningRevision: number, dataScope = 'all', scopes = ['view']) =>
      overviewVersion({
        device: { dataScope, scopes },
        customAgents: [
          { id: 'a', revision, learningRevision },
          { id: 'b', revision: 3, learningRevision: 7, workComputer: { hostId: 'elsewhere' } },
          { id: 'c', revision: 1 },
        ],
      } as unknown as AppSnapshot)
    expect(version(2, 3)).toBe('a:2:3')
    expect(version(3, 3)).not.toBe(version(2, 3))
    expect(version(2, 4)).not.toBe(version(2, 3))
    expect(version(2, 3, 'work')).toBe('')
    expect(version(2, 3, 'all', [])).toBe('')
  })

  it('distinguishes an untried update from an adopted one, and does not recommend changes from sparse evidence', () => {
    const item: AgentSkillUpdate = {
      owner: 'a',
      skillId: 'b',
      name: 'Check',
      revision: 2,
      learningRevision: 3,
      version: 3,
      origin: 'restore',
      fromVersion: 1,
      uses: 0,
      rated: 0,
      passed: 0,
      reworked: 0,
      failed: 0,
      corrections: 0,
    }
    expect(updatePreview(item).text).toEqual(['从 V1 恢复', '这一版还没用过'])
    expect(updatePreview({ ...item, uses: 1 }).text).toContain('暂无可比评价')
    const first = { ...item, uses: 1, focusUse: { kind: 'first-unrated' as const, id: 'first' } }
    expect(updatePreview(first)).toMatchObject({ action: '查看首次采用', advice: undefined })
    expect(updatePreview({ ...first, focusUse: { kind: 'unrated', id: 'second' } }).action).toBe('查看待评价记录')
    const initial = { ...item, version: 1, origin: 'manual' as const }
    expect(visibleSkillCount([first, initial, initial])).toBe(1)
    expect(visibleSkillCount([first, item, initial])).toBe(3)
    expect(visibleSkillCount([initial, initial, first])).toBe(3)
    expect(visibleSkillCount([initial, initial, initial])).toBe(3)
    const few = { ...item, uses: 2, rated: 2, reworked: 2, corrections: 2 }
    expect(updatePreview(few)).toMatchObject({ action: '查看记录', text: ['采用 2 次', '一次通过 0 / 2', '返工后通过 2 次'] })
    const ready = { ...few, uses: 4, rated: 3, passed: 1 }
    expect(updatePreview(ready)).toMatchObject({
      action: '核对返工记录',
      text: ['采用 4 次', '一次通过 1 / 3', '返工后通过 2 次'],
      detail: '3 次可比评价 · 2 条纠正',
    })
    const mixed = { ...ready, passed: 0, failed: 1, corrections: 1, delta: -33 }
    expect(updatePreview(mixed)).toMatchObject({
      action: '对照上版',
      text: ['采用 4 次', '一次通过 0 / 3', '返工后通过 2 次', '未通过 1 次'],
      trend: '一次通过率较上版下降 33 个百分点',
      detail: '3 次可比评价 · 1 条纠正',
    })
    expect(updatePreview({ ...mixed, failed: 2, reworked: 1, delta: 0 }).action).toBe('核对未通过的任务')
  })
})
