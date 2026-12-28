// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutomationSummary, CustomAgentSummary } from '@latch-code/protocol'
import { AgentProfile } from '../src/agents/AgentProfile.tsx'
import type { ProfileSection } from '../src/agents/chat.ts'
import { pageApi } from '../src/core/api.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const summary = {
  id: 'agt_1',
  name: '小满',
  description: '看着发布',
  harnessId: 'standard',
  mode: 'agent',
  avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
  revision: 1,
  skillCount: 0,
  memoryCount: 0,
  sessionCount: 0,
  available: true,
  canAutomate: true,
} as unknown as CustomAgentSummary
const schedule = {
  id: 'a1',
  name: '晨报',
  customAgentId: 'agt_1',
  schedule: { kind: 'weekdays', time: '09:00' },
  enabled: true,
  state: 'ready',
  notify: true,
  revision: 1,
} as AutomationSummary

describe('the profile drawer’s ways out', () => {
  let root: Root | undefined
  let host: HTMLElement
  let served: object
  beforeEach(() => {
    host = document.body.appendChild(document.createElement('div'))
    api.mockReset()
    served = summary
    // Everything beside the Agent itself is still being read, as on a slow line.
    api.mockImplementation(path => {
      if (path === 'custom-agents/agt_1')
        return Promise.resolve({
          agent: { ...served, instructions: '', skills: [] },
          memories: [],
          memoryChanges: [],
          sessions: [],
        } as never)
      return new Promise(() => {})
    })
  })
  afterEach(async () => {
    await act(async () => root?.unmount())
    root = undefined
    host.remove()
  })

  const shellOf = (extra: Record<string, unknown> = {}, agent: object = {}) => {
    const catalog = {
      features: { singleAgentChat: true, automations: true, agentMentions: true, agentWakes: true },
      harnesses: [
        {
          id: 'standard',
          status: 'ready',
          modes: ['chat', 'agent'],
          skills: true,
          capabilities: {
            display: { label: 'Latch', mark: 'latch' },
            models: { owner: 'latch', catalogue: 'live', wires: [] },
            permission: { enforcement: 'latch', rejectionNote: true },
            tools: { shell: false, fileMentions: true },
          },
        },
      ],
      providers: [],
      workspaces: [],
      defaults: {},
      skills: [],
    }
    return {
      snapshot: {
        instanceId: 'i1',
        hostName: 'Mac',
        host: { hostId: 'h1' },
        tasks: [],
        approvals: [],
        automations: [schedule],
        customAgents: [{ ...summary, ...agent }],
        agentChats: { agt_1: { state: 'empty' } },
        device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] },
        catalog,
      },
      catalog,
      connection: 'connected',
      access: { scopes: new Set(['view', 'run']), admin: false, local: true },
      route: { entry: 'agents', myAgent: { id: 'agt_1', tab: 'home' } },
      stopping: new Set(),
      agentRemovals: { state: null, held: false, saving: false },
      submission: { pending: null, sending: false, isTargetBusy: () => false },
      delegation: { sending: false, pending: null, pendingFor: () => null, sendingFor: () => false, isBusy: () => false },
      panelChoiceList: [],
      harness: {},
      fileTabs: { recent: undefined },
      refresh: async () => {},
      openMyAgent: vi.fn(),
      openProfile: vi.fn(),
      closeProfile: vi.fn(),
      ...extra,
    } as unknown as ShellState
  }
  const show = async (shell: ShellState, section?: ProfileSection, nonce = 0) => {
    root ??= createRoot(host)
    await act(async () => root!.render(createElement(AgentProfile, { shell, owner: 'agt_1', section, nonce, onClose: () => {} })))
  }
  const links = () => [...host.querySelectorAll<HTMLButtonElement>('.agent-profile-links button')]
  const press = async (text: string) =>
    act(async () => [...host.querySelectorAll('button')].find(item => item.textContent === text)!.click())

  it('holds what the header no longer does: how far it dispatches, and what started the open topic', async () => {
    const wake = { source: 'github', kind: 'ci', repo: 'example/docs', url: 'https://github.com/example/docs/actions' }
    const facts = () => host.querySelector('[aria-label="关于这段对话"]')
    const shell = shellOf(
      {
        route: { entry: 'sessions' },
        selectedId: 'm1',
        current: { summary: { id: 'm1', status: 'idle', agent: { customAgentId: 'agt_1' }, wake }, messages: [] },
      },
      { canDispatchCode: true },
    )
    await show(shell)
    expect(facts()?.querySelector('a')?.getAttribute('href')).toContain('https://github.com/example/docs/actions')
    expect(facts()?.querySelector('a')?.getAttribute('aria-label')).toBe('由 GitHub 事件开始：在 GitHub 打开 example/docs CI')
    expect(facts()?.querySelector('.agent-dispatch-note')?.textContent).toContain('熟活直接做')
    // A topic of somebody else, or an Agent that asks first every time, has nothing to add.
    await show(
      shellOf(
        { route: { entry: 'sessions' }, current: { summary: { id: 'm2', status: 'idle', agent: { customAgentId: 'agt_2' }, wake } } },
        { canDispatchCode: true, dispatchPreferences: { mode: 'always' } },
      ),
    )
    expect(facts()).toBeNull()
  })

  it('names the four places an Agent has, once each, and marks the one shown', async () => {
    const shell = shellOf()
    await show(shell)
    expect(links().map(item => item.textContent)).toEqual(['主页', '任务', '设置', '自动开始'])
    expect(links().map(item => item.getAttribute('aria-current'))).toEqual(['page', null, null, null])
    for (const word of ['打开主页', '管理定时', '新建定时']) expect(host.textContent).not.toContain(word)
    await press('主页')
    await press('任务')
    expect(vi.mocked(shell.openMyAgent).mock.calls).toEqual([[{ id: 'agt_1', tab: 'home' }], [{ id: 'agt_1', tab: 'home', work: 'code' }]])
    await press('设置')
    await press('自动开始')
    expect(vi.mocked(shell.openProfile).mock.calls).toEqual([
      ['agt_1', 'settings'],
      ['agt_1', 'autostart'],
    ])
  })

  it('leaves out what an Agent bound to another computer does not have here', async () => {
    const workComputer = { hostId: 'h2', name: 'Mini' }
    served = { ...summary, workComputer }
    await show(shellOf({}, { workComputer }))
    expect(links().map(item => item.textContent)).toEqual(['主页', '设置'])
  })

  it('goes from 自动开始 to the schedules and back to the same group', async () => {
    const shell = shellOf()
    await show(shell, 'autostart', 1)
    const group = () => host.querySelector('[data-settings-group="autostart"]')
    expect(group()?.querySelector('.ui-fold-header')?.getAttribute('aria-expanded')).toBe('true')
    await press('管理定时')
    expect(host.querySelector('.agent-profile')?.getAttribute('data-view')).toBe('schedules')
    // 设置 stays under it, so unsaved words are still there, and the way back says where it goes.
    expect(host.querySelector<HTMLElement>('.agent-settings-view')?.hidden).toBe(true)
    await press('设置')
    expect(host.querySelector('.agent-profile')?.getAttribute('data-view')).toBe('settings')
    expect(host.querySelector<HTMLElement>('.agent-settings-view')?.hidden).toBe(false)
    expect(group()?.querySelector('.ui-fold-header')?.getAttribute('aria-expanded')).toBe('true')
  })
})
