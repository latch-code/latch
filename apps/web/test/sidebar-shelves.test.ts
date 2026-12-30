// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { NeedsYouContext, ProjectTreeContext, type ProjectTree } from '../src/components/projectTree.ts'
import { Sidebar } from '../src/components/Sidebar.tsx'
import { needsYouOf } from '../src/needsYouList.ts'
import { readPreferences, setPreference } from '../src/preferences.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const noop = () => {}
const session = (index: number, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  harnessId: 'standard',
  id: `s${index}`,
  title: `会话 ${index}`,
  status: 'idle',
  workspaceId: 'agent',
  // The lower the number, the later the change and the earlier the start.
  updatedAt: `2026-10-${20 - index}T12:00:00.000Z`,
  createdAt: `2026-09-${10 + index}T12:00:00.000Z`,
  ...extra,
})
const snapshot = {
  instanceId: 'host',
  device: { id: 'd', name: 'Browser', scopes: ['view', 'run', 'admin'], dataScope: 'all', listener: 'unix' },
  host: { hostId: 'h', devMode: false, presence: { status: 'available' }, tls: null },
  catalog: {
    harnesses: [],
    providers: [],
    workspaces: [{ id: 'agent', name: 'agent', path: '/Users/me/agent' }],
    defaults: { harnessId: 'standard', mode: 'agent' },
  },
  tasks: [...Array.from({ length: 7 }, (_, index) => session(index + 1)), session(8, { workspaceId: 'default', mode: 'chat' })],
  approvals: [],
  demo: false,
  hostName: 'studio-mini',
} as unknown as AppSnapshot

describe('the wide window’s session list', () => {
  let root: Root | undefined
  let host: HTMLElement | undefined
  const mount = async (
    selectedId: string | null = null,
    source = snapshot,
    onSelect: (id: string) => void = noop,
    tree: ProjectTree | null = null,
  ) => {
    host ??= document.body.appendChild(document.createElement('div'))
    root ??= createRoot(host)
    const projectCoordinators = [...(tree?.children.values() ?? [])].flatMap(row => row.coordinator ?? [])
    const all = needsYouOf([], { ...source, projectCoordinators })
    await act(async () => {
      root!.render(
        createElement(
          NeedsYouContext.Provider,
          { value: { all, here: all } },
          createElement(
            ProjectTreeContext.Provider,
            { value: tree },
            createElement(Sidebar, {
              snapshot: source,
              selectedId,
              isUnread: () => false,
              cancelling: new Set<string>(),
              filter: 'all',
              onFilter: noop,
              onSelect,
              onNew: noop,
              onNewIn: noop,
              onSearch: noop,
              drawer: false,
              onClose: noop,
              connection: 'connected',
              onRefresh: noop,
              sessionMenu: () => [],
              now: 0,
              hostProblem: null,
              projectTree: true,
            }),
          ),
        ),
      )
    })
  }
  /** The rows a person can reach on a shelf: those not held behind 展开显示. */
  const rows = (shelf: string) =>
    [...host!.querySelectorAll<HTMLElement>(`[data-shelf="${shelf}"] .session-item-main[data-task-id]`)]
      .filter(row => row.closest(".ui-collapse:not([data-state='open'])") === null)
      .map(row => row.dataset.taskId)
  const shelves = () => [...host!.querySelectorAll<HTMLElement>('.session-group')].map(group => group.dataset.shelf)
  const more = (shelf: string) => host!.querySelector<HTMLButtonElement>(`[data-shelf="${shelf}"] button.session-more`)
  const press = (button: HTMLElement) =>
    act(async () => {
      button.click()
    })

  afterEach(async () => {
    await act(async () => {
      root?.unmount()
    })
    root = undefined
    host?.remove()
    host = undefined
    setPreference('sessionLayout', 'project')
    setPreference('sessionSort', 'updated')
    localStorage.clear()
  })

  it('keeps no row selected on a new session start, keeps proposals accessible without a badge, and still shows parked drafts', async () => {
    const visits: Array<[string, string | undefined]> = []
    const resumed: string[] = []
    const branch = {
      attention: 0,
      failed: 0,
      running: 0,
      work: [],
      rooms: [],
      coordinator: {
        projectId: 'agent',
        revision: 0,
        milestone: 1,
        memoryCount: 0,
        proposals: [{ id: 'p1', title: 'Review', state: 'open' as const }],
      },
    }
    await mount(null, snapshot, noop, {
      settings: true,
      room: noop,
      open: (project, item) => visits.push([project, item]),
      grouped: new Set(),
      children: new Map([['agent', branch]]),
    })
    expect(host!.querySelectorAll('[aria-current="page"]')).toHaveLength(0)
    expect(host!.querySelector('.project-draft')).toBeNull()
    expect(host!.querySelector('[data-space-primary]')?.hasAttribute('aria-pressed')).toBe(false)
    const fold = host!.querySelector<HTMLButtonElement>('.project-fold')!
    await press(fold)
    expect(host!.querySelector('.shelf-jump')).toBeNull()
    await press(host!.querySelector<HTMLButtonElement>('.project-open')!)
    expect(visits).toEqual([['agent', undefined]])
    expect(fold.getAttribute('aria-expanded')).toBe('false')

    await press(fold)
    await mount(null, snapshot, noop, {
      parked: new Set(['agent']),
      resume: id => resumed.push(id),
      settings: true,
      room: noop,
      open: (project, item) => visits.push([project, item]),
      grouped: new Set(),
      children: new Map([['agent', branch]]),
    })
    const parkedDraft = host!.querySelector<HTMLButtonElement>('.project-draft')
    expect(parkedDraft).not.toBeNull()
    expect(parkedDraft?.getAttribute('aria-current')).toBeNull()
    await press(parkedDraft!)
    expect(resumed).toEqual(['agent'])
  })

  it('keeps the fold separate from jumping to a pending session, skipping the current one', async () => {
    const picks: string[] = []
    const tasks = [
      session(1, { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
      session(2),
      session(3, { status: 'running', pendingQuestions: 2, board: { group: 'attention', reason: 'question' } }),
    ]
    await mount('s1', { ...snapshot, tasks }, id => picks.push(id))
    const shelf = host!.querySelector('[data-shelf="project:agent"]')!
    const toggle = shelf.querySelector<HTMLButtonElement>('.shelf-toggle')!
    await press(toggle)
    const jump = shelf.querySelector<HTMLButtonElement>('.shelf-jump')!
    expect(jump.getAttribute('aria-label')).toContain('2 项需要你')
    expect(jump.querySelector('.shelf-number')?.textContent).toBe('2')
    await press(jump)
    expect(picks).toEqual(['s3'])
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('lists a shelf’s first five sessions, shows the rest from 展开显示 and remembers the shelf shown whole', async () => {
    await mount()
    expect(shelves()).toEqual(['project:agent', 'other'])
    expect(rows('project:agent')).toEqual(['s1', 's2', 's3', 's4', 's5'])
    // Five or fewer need no 展开显示.
    expect(more('other')).toBeNull()
    const button = more('project:agent')!
    expect(button.textContent).toBe('展开显示')
    expect(button.getAttribute('aria-expanded')).toBe('false')

    await press(button)
    expect(rows('project:agent')).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7'])
    expect(button.textContent).toBe('收起')
    expect(button.getAttribute('aria-expanded')).toBe('true')
    const stored = () => Object.entries(localStorage).find(([key]) => key.startsWith('latch.shelves.'))?.[1]
    expect(JSON.parse(String(stored()))).toEqual(['more:project:agent'])

    await press(button)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(JSON.parse(String(stored()))).toEqual([])
  })

  it('keeps the open session in the list when it is past the first five', async () => {
    await mount('s7')
    expect(rows('project:agent')).toEqual(['s1', 's2', 's3', 's4', 's5', 's7'])
    expect(more('project:agent')!.textContent).toBe('展开显示')
  })

  it('arranges the list by project, by computer or as one list, and orders it by the latest change or the start', async () => {
    await mount()
    await act(async () => {
      setPreference('sessionSort', 'created')
    })
    expect(rows('project:agent')).toEqual(['s7', 's6', 's5', 's4', 's3'])

    await act(async () => {
      setPreference('sessionLayout', 'computer')
    })
    expect(shelves()).toEqual(['here'])
    expect(host!.querySelector('[data-shelf="here"]')!.getAttribute('aria-label')).toBe('studio-mini')
    expect(rows('here')).toEqual(['s8', 's7', 's6', 's5', 's4'])
    expect(more('here')!.textContent).toBe('展开显示')

    await act(async () => {
      setPreference('sessionLayout', 'merged')
      setPreference('sessionSort', 'updated')
    })
    expect(shelves()).toEqual(['all'])
    // One list is the whole list: nothing is held back.
    expect(rows('all')).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'])
    expect(more('all')).toBeNull()
  })

  it('offers both choices from the menu beside 项目, each saved on this device', async () => {
    // happy-dom has no popover API; the menu only needs the calls to exist.
    const layer = HTMLElement.prototype as unknown as { showPopover?: () => void; hidePopover?: () => void }
    layer.showPopover ??= () => {}
    layer.hidePopover ??= () => {}
    await mount()
    const trigger = host!.querySelector<HTMLButtonElement>('button[aria-label="整理与排序"]')!
    await press(trigger)
    const item = (name: string) =>
      [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find(entry => entry.textContent?.includes(name))
    expect(item('整理侧边栏')?.textContent).toContain('分项目显示')
    expect(item('会话排序方式')?.textContent).toContain('最近更新')
    await press(item('整理侧边栏')!)
    await press(item('合并显示')!)
    expect(readPreferences().sessionLayout).toBe('merged')
    expect(shelves()).toEqual(['all'])
  })
})
