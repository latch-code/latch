// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CustomAgentDetail, HarnessInfo, HostCatalog } from '@latch-code/protocol'
import { AgentForm } from '../src/agents/AgentForm.tsx'
import type { AgentSettingsQueue } from '../src/agents/agentSettingsQueue.ts'
import type { ProfileSection } from '../src/agents/chat.ts'
import type { AgentDraft } from '../src/agents/model.ts'
import { ADVANCED_GROUPS, changedGroups, settingsTarget, type GroupFacts } from '../src/agents/settingsGroups.ts'
import { pageApi } from '../src/core/api.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Agent = CustomAgentDetail['agent']

const harness = {
  id: 'standard',
  status: 'ready',
  modes: ['chat', 'agent'],
  level: 'L1',
  skills: true,
  agentContext: 'private',
  capabilities: {
    display: { label: 'Latch', mark: 'latch' },
    models: { owner: 'latch', catalogue: 'live', wires: [] },
    permission: { enforcement: 'latch', rejectionNote: true },
    tools: { shell: false, fileMentions: true },
  },
} as unknown as HarnessInfo

/** An Agent as the Host makes one now: every ability its Harness takes is on, and nothing else is set. */
const fresh = {
  id: 'agt_1',
  name: '小满',
  description: '看着发布',
  instructions: '',
  harnessId: 'standard',
  mode: 'agent',
  avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
  revision: 1,
  skills: [],
  available: true,
  canAutomate: true,
  canDispatchCode: true,
  canConsultAgents: true,
  canConsultLocalAgents: true,
  canSearchWeb: true,
  canUseGitHub: true,
} as unknown as Agent

describe('which groups of 高级 hold something changed', () => {
  const draft = (extra: Partial<AgentDraft> = {}): AgentDraft =>
    ({
      name: '小满',
      description: '',
      instructions: '',
      harnessId: 'standard',
      mode: 'agent',
      skills: [],
      canDispatchCode: true,
      consultation: 'local',
      canSearchWeb: true,
      canUseGitHub: true,
      ...extra,
    }) as AgentDraft
  const facts = (extra: Partial<GroupFacts> = {}): GroupFacts => ({ harness, schedules: 0, missed: 0, mcp: false, budget: false, ...extra })
  const changed = (extra: Partial<AgentDraft> = {}, more: Partial<GroupFacts> = {}, agent: Partial<Agent> = {}) => [
    ...changedGroups(agent as Agent, draft(extra), facts(more)),
  ]

  it('is none for an Agent as it was made, whatever its name, duty or permission', () => {
    expect(changed()).toEqual([])
    expect(changed({ name: '别的', description: '别的事', permission: 'full' } as Partial<AgentDraft>)).toEqual([])
    // The first screen shows 派活 itself.
    expect(changed({ canDispatchCode: false })).toEqual([])
  })

  it('names the group of each setting that differs', () => {
    expect(changed({ persona: { voice: '短一点' } } as Partial<AgentDraft>)).toEqual(['style'])
    expect(changed({}, { schedules: 1 })).toEqual(['autostart'])
    expect(changed({ wakeOn: { ciFailed: true } } as unknown as Partial<AgentDraft>)).toEqual(['autostart'])
    expect(changed({ canSearchWeb: false })).toEqual(['abilities'])
    expect(changed({ consultation: 'off' })).toEqual(['abilities'])
    expect(changed({ githubRepos: ['a/b'] })).toEqual(['abilities'])
    expect(changed({ skills: ['s'] })).toEqual(['skills'])
    expect(changed({}, { mcp: true })).toEqual(['skills'])
    expect(changed({ defaultProjectId: 'p' })).toEqual(['bounds'])
    expect(changed({}, { budget: true })).toEqual(['bounds'])
    expect(changed({}, {}, { keepAwakeForSchedules: true })).toEqual(['runtime'])
    // A missed time shows with the computer it needs awake, beside the schedule it belongs to.
    expect(changed({}, { schedules: 1, missed: 1 })).toEqual(['autostart', 'runtime'])
  })

  it('does not call an ability changed where the Harness cannot have it', () => {
    const chat = { mode: 'chat', consultation: 'off', canSearchWeb: false, canUseGitHub: false } as const
    expect(changed(chat)).toEqual([])
  })
})

describe('where a link into 设置 lands', () => {
  const ready = { canUseGitHub: true, githubRepos: ['a/b'] }
  const group = (section: ProfileSection | undefined, draft: Parameters<typeof settingsTarget>[1] = ready) =>
    settingsTarget(section, draft)?.group

  it('opens the group its setting is in, and none for the first screen or the top', () => {
    expect(settingsTarget(undefined, ready)).toBeUndefined()
    expect(settingsTarget('settings', ready)).toBeUndefined()
    expect(settingsTarget('memory', ready)).toBeUndefined()
    expect(settingsTarget('dispatch', ready)).toMatchObject({ row: '.agent-grant-dispatch' })
    expect(group('dispatch')).toBeUndefined()
    expect(group('consult')).toBe('abilities')
    expect(group('autostart')).toBe('autostart')
    expect(group('wake-ciFailed' as ProfileSection)).toBe('autostart')
  })

  it('leads an event that cannot be switched on yet to the repositories it needs', () => {
    const target = settingsTarget('wake-ciFailed' as ProfileSection, { canUseGitHub: true, githubRepos: [] })
    expect(target).toMatchObject({ group: 'abilities', row: '.agent-github' })
    expect(target?.controls[0]).toContain('input')
  })
})

describe('the 设置 form', () => {
  let root: Root | undefined
  let host: HTMLElement
  beforeEach(() => {
    host = document.body.appendChild(document.createElement('div'))
    vi.mocked(pageApi).mockImplementation(async () => ({ gh: 'missing', hosts: [], failing: [], skipped: [] }) as never)
  })
  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
    host.remove()
  })

  const catalog = {
    harnesses: [harness],
    providers: [],
    workspaces: [{ id: 'p', name: 'Checkout', path: '/w/checkout' }],
    defaults: {},
    skills: [],
    features: { agentMentions: true, agentWakes: true },
  } as unknown as HostCatalog
  const queue = (agent: Agent) =>
    ({
      effectiveAgent: agent,
      serverAgent: agent,
      manualSaving: false,
      syncing: false,
      justSaved: false,
      held: false,
      notice: null,
      enqueue: vi.fn(async () => undefined),
      commitManual: vi.fn(async () => undefined),
      retry: vi.fn(async () => undefined),
      clearNotice: vi.fn(),
      reset: vi.fn(),
    }) as unknown as AgentSettingsQueue
  const writes = { state: null, saving: false, held: false, run: vi.fn(), retry: vi.fn() }
  const access = { scopes: new Set(['view', 'run']), admin: false, local: true, dataScope: 'all' }
  const show = async (extra: Partial<Agent> = {}, props: Record<string, unknown> = {}) => {
    root ??= createRoot(host)
    const agent = { ...fresh, ...extra } as Agent
    await act(async () =>
      root!.render(
        createElement(AgentForm, {
          catalog,
          access,
          settingsQueue: queue(agent),
          execution: { shell: {} as ShellState, writes: { ...writes, abandonPending: vi.fn() }, onSaved: vi.fn() },
          plugins: undefined,
          writes,
          disabled: false,
          facts: { schedules: 0, missed: 0, mcp: false },
          avatar: createElement('span', { 'data-avatar': '' }),
          schedules: createElement('p', null, '还没有定时'),
          runtime: createElement('p', null, '电脑'),
          ...props,
        } as never),
      ),
    )
  }
  const folds = () =>
    [...host.querySelectorAll<HTMLElement>('[data-settings-group]')].map(item => [
      item.dataset.settingsGroup,
      item.querySelector('.ui-fold-header')!.getAttribute('aria-expanded') === 'true',
    ])
  const openOnes = () =>
    folds()
      .filter(([, open]) => open)
      .map(([id]) => id)

  it('starts with four groups in reading order, then 高级 with every group shut', async () => {
    await show()
    const primary = [...host.querySelectorAll<HTMLElement>('[data-primary]')]
    expect(primary.map(item => item.querySelector('h3')?.textContent)).toEqual(['名字与头像', '它是谁、做什么', '运行方式', '权限'])
    expect(primary[0]!.querySelector('[data-avatar]')).not.toBeNull()
    expect(primary[0]!.querySelector('input')?.value).toBe('小满')
    // Both permissions are in one group: what its chat may do, and what may be dispatched.
    expect(primary[3]!.querySelector('.agent-grant-dispatch')).not.toBeNull()
    expect(primary[3]!.querySelector('[role="radiogroup"][aria-label="派活权限"]')).not.toBeNull()
    expect(primary[3]!.textContent).toContain('对话权限')
    expect(folds()).toEqual(ADVANCED_GROUPS.map(id => [id, false]))
    expect(host.querySelector('.agent-form-advanced h3')?.textContent).toBe('高级')
    const last = primary.at(-1)!
    expect(last.compareDocumentPosition(host.querySelector('.agent-form-advanced')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('opens the groups that hold a change by themselves, and leaves a group a person shut alone', async () => {
    await show({ canSearchWeb: false, defaultProjectId: 'p' } as Partial<Agent>)
    expect(openOnes()).toEqual(['abilities', 'bounds'])
    await act(async () => host.querySelector<HTMLElement>('[data-settings-group="abilities"] .ui-fold-header')!.click())
    await show({ canSearchWeb: false, defaultProjectId: 'p', revision: 2 } as Partial<Agent>)
    expect(openOnes()).toEqual(['bounds'])
    // Going back to the default does not take an open group away from under the pointer.
    await show({ revision: 3 } as Partial<Agent>)
    expect(openOnes()).toEqual(['bounds'])
  })

  it('opens the group a link leads into, each time one does', async () => {
    await show({}, { target: 'autostart', nonce: 1 })
    expect(openOnes()).toEqual(['autostart'])
    const toggle = () => host.querySelector<HTMLElement>('[data-settings-group="autostart"] .ui-fold-header')!
    await act(async () => toggle().click())
    expect(openOnes()).toEqual([])
    await show({}, { target: 'autostart', nonce: 2 })
    expect(openOnes()).toEqual(['autostart'])
    await show({}, { target: 'consult', nonce: 3 })
    expect(openOnes()).toEqual(['autostart', 'abilities'])
  })

  it('holds the group of a value that keeps the form from saving open', async () => {
    const wakeOn = { issueLabel: '' }
    await show({ githubRepos: ['a/b'], wakeOn } as unknown as Partial<Agent>)
    await act(async () => host.querySelector<HTMLElement>('[data-settings-group="autostart"] .ui-fold-header')!.click())
    expect(openOnes()).toContain('autostart')
  })

  it('puts the schedules and the GitHub events under one 自动开始, by time and by event', async () => {
    await show({}, { target: 'autostart', nonce: 1 })
    const group = host.querySelector('[data-settings-group="autostart"]')!
    expect(group.querySelector('.ui-fold-header')?.textContent).toContain('自动开始')
    expect([...group.querySelectorAll('h4')].map(title => title.textContent)).toEqual(['按时间', '按事件'])
    // No repository yet: the way to add one, which opens the group that has them.
    const add = [...group.querySelectorAll('button')].find(item => item.textContent === '去添加仓库')!
    await act(async () => add.click())
    expect(openOnes()).toEqual(['autostart', 'abilities'])
  })

  it('says beside each field that does not apply at once when it does', async () => {
    await show()
    const hint = (label: string) => {
      const field = [...host.querySelectorAll('label, .ui-field')].find(
        item => item.querySelector('.ui-field-label')?.textContent === label,
      )
      return field?.querySelector('.ui-field-hint')?.textContent
    }
    expect(hint('名称')).toBe('保存后生效')
    expect(hint('指令')).toBe('保存后，从下一轮对话起生效')
    expect(host.textContent).not.toContain('何时生效')
    expect(host.textContent).not.toContain('当前对话正在运行')
    await show({}, { chatBusy: true })
    expect(host.textContent).toContain('当前对话正在运行，现在改的模型和对话权限不会同步过去。')
  })
})
