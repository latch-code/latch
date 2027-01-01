// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test, vi } from 'vitest'
import { storageScope } from '../src/core/apiHost.ts'
import { bindProjectRequests, projectRequestStorage } from '../src/core/projectRequestStorage.ts'
import { ProjectGovernance } from '../src/shell/ProjectGovernance.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { snapshot } from './collaboration-snapshot.ts'
import { fakeHostApi } from './host-api.ts'
import { AgentProjectSkills, skillProjects } from '../src/agents/AgentProjectSkills.tsx'
import { readGovernanceRequest } from '../src/shell/projectGovernanceWrites.ts'
const requestId = 'f4838aba-eda4-4248-8952-89b2e7b39f54'
test('restores only a bounded project governance operation and never arbitrary command fields', () => {
  const input = { operation: 'adopt', requestId, agentId: 'agt_' + requestId, baseRevision: 2, practice: 'recovery' }
  const read = (patch: Record<string, unknown>) => readGovernanceRequest(JSON.stringify({ ...input, ...patch }))
  expect(read({})).toEqual(input)
  expect(read({ command: 'bad' })).toEqual(input)
  expect(read({ operation: 'remove' })).toBeUndefined()
  expect(read({ operation: 'limits', maxRunning: 0 })).toBeUndefined()
  expect(read({ operation: 'limits', maxRunning: 3, limitUsd: -1 })).toBeUndefined()
  expect(read({ operation: 'propose', resultId: 'res_fake' })).toBeUndefined()
  expect(read({ requestId: 'bad' })).toBeUndefined()
  expect(read({ agentId: 'wrong' })).toBeUndefined()
  expect(read({ practice: 'prompt' })).toBeUndefined()
  expect(readGovernanceRequest('broken')).toBeUndefined()
})

test('opens project skills only from this Agent’s visible, available and recorded projects', () => {
  const projects = ['default', 'lead', 'room', 'worked', 'other', 'offline'].map(id => ({
    id,
    name: id,
    path: '/same',
    ...(id === 'offline' ? { unavailable: 'moved' } : {}),
  }))
  const snapshot = {
    projectCoordinators: [{ projectId: 'lead', coordinator: { agentId: 'member' } }],
    agentRooms: [{ workspaceId: 'room', memberIds: ['member'] }],
    tasks: [
      { workspaceId: 'worked', agent: { customAgentId: 'member' } },
      { workspaceId: 'offline', agent: { customAgentId: 'member' } },
      { workspaceId: 'default', agent: { customAgentId: 'member' } },
      { workspaceId: 'other', agent: { customAgentId: 'coworker' } },
      { cwd: '/same', agent: { customAgentId: 'member' } },
    ],
  } as unknown as Parameters<typeof skillProjects>[0]
  expect(skillProjects(snapshot, projects, 'member').map(p => p.id)).toEqual(['lead', 'room', 'worked'])
  expect(skillProjects(snapshot, projects, 'unknown')).toEqual([])
})

test('renders project skills options with escaped hidden characters, basename fallback, and routes to selected governance', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  const root = createRoot(container)
  const showProject = vi.fn()
  const shell = {
    catalog: {
      features: { projectGovernance: true, projectCoordinators: true },
      workspaces: [
        { id: 'eval', name: 'agent_eval\u202E', path: '/work/eval' },
        { id: 'unnamed', name: '', path: '/work/unnamed_repo' },
      ],
    },
    snapshot: {
      device: { dataScope: 'all' },
      projectCoordinators: [
        { projectId: 'eval', coordinator: { agentId: 'member' } },
        { projectId: 'unnamed', coordinator: { agentId: 'member' } },
      ],
      tasks: [],
    },
    access: { scopes: new Set(['view', 'run']) },
    showProject,
  } as unknown as ShellState
  try {
    act(() => root.render(createElement(AgentProjectSkills, { shell, owner: 'member', disabled: false })))
    const options = Array.from(container.querySelectorAll('option')).map(el => el.textContent)
    expect(options).toEqual(['agent_eval\\u{202E}', 'unnamed_repo'])
    const select = container.querySelector('select')!
    act(() => {
      select.value = 'unnamed'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    act(() => container.querySelector('button')!.click())
    expect(showProject).toHaveBeenCalledWith('unnamed', undefined, 'governance', 'member')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

test('restored worktree cleanup only checks the receipt and never repeats the command on an older Host', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const api = fakeHostApi()
  const origin = storageScope(api)
  const state = snapshot([])
  bindProjectRequests(origin, state.device)
  const storage = projectRequestStorage(origin, state.device, 'worktree-cleanup:web')
  storage.save(requestId)
  const container = document.createElement('div')
  const root = createRoot(container)
  const button = (label: RegExp) => Array.from(container.querySelectorAll('button')).find(el => label.test(el.textContent ?? ''))
  const lookup = /核对原回执|Check original receipt/u
  const open = async (receipts: boolean) => {
    const shell = {
      api,
      snapshot: state,
      route: { projectId: 'web' },
      access: { scopes: new Set(['view', 'run']) },
      catalog: { features: { projectGovernance: true, worktreeCleanupReceipts: receipts } },
      onStage: true,
      connection: 'connected',
      refresh: vi.fn(),
    } as unknown as ShellState
    api.mockResolvedValueOnce({ projectId: 'web', maxRunning: 3, usedUsd: 0, patrols: [], practices: [] })
    await act(async () => root.render(createElement(ProjectGovernance, { shell, projectId: 'web', key: String(receipts) })))
  }
  try {
    await open(false)
    expect(button(lookup)).toBeUndefined()
    expect(button(/放弃重试|Stop retrying/u)).toBeDefined()
    api.mockResolvedValueOnce({ worktrees: [] })
    await act(async () => button(/核对工作树|Inspect worktrees/u)!.click())
    expect(api.mock.calls.at(-1)?.[0]).toMatch(/worktrees\?inspect=1$/u)
    expect(storage.read()).toBe(requestId)
    await open(true)
    expect(api.mock.calls.some(([path]) => path.endsWith('/cleanup'))).toBe(false)
    api.mockRejectedValueOnce(new Error('lost receipt'))
    await act(async () => button(lookup)!.click())
    expect(api.mock.calls.at(-1)?.[1]).toEqual({
      method: 'POST',
      body: { requestId, mode: 'clean', includeArchived: true, receiptOnly: true },
    })
    expect(storage.read()).toBe(requestId)
    api.mockResolvedValueOnce({ results: [], removedCount: 1, keptCount: 0, branchesDeleted: 1 }).mockResolvedValueOnce({ worktrees: [] })
    await act(async () => button(lookup)!.click())
    expect(storage.read()).toBeNull()
    expect(button(lookup)).toBeUndefined()
  } finally {
    act(() => root.unmount())
    bindProjectRequests(origin)
    vi.unstubAllGlobals()
  }
})
