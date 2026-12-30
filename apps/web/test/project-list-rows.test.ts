// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { projectTreeOf, type AppSnapshot, type TaskSummary, type WorkItemSummary } from '@latch-code/protocol'
import { NeedsYouContext, ProjectTreeContext, type ProjectTree } from '../src/components/projectTree.ts'
import { createStageItem, itemMark } from '../src/components/dispatched.ts'
import { LocalProject } from '../src/components/ProjectPins.tsx'
import { Sidebar } from '../src/components/Sidebar.tsx'
import { projectSources } from '../src/core/projectNavigation.ts'
import { sessionMenuSections } from '../src/sessionMenu.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { cardsInProject } from '../src/shell/projectCards.ts'
import { projectStages } from '../src/shell/projectTaskFilter.ts'
import { snapshot } from './collaboration-snapshot.ts'

beforeAll(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Focus opens a tooltip. happy-dom does not implement the native popover layer.
  if (!('showPopover' in HTMLElement.prototype)) Object.assign(HTMLElement.prototype, { showPopover: noop, hidePopover: noop })
})

const at = '2026-12-28T01:00:00Z'
const now = Date.parse(at)
const noop = () => {}

type Board = NonNullable<TaskSummary['board']>
const session = (id: string, board: Board, extra: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  workspaceId: 'p',
  harnessId: 'standard',
  title: 'Session ' + id,
  status:
    board.group === 'running'
      ? 'running'
      : board.reason === 'approval'
        ? 'waiting-approval'
        : board.reason === 'failed'
          ? 'failed'
          : 'idle',
  updatedAt: at,
  board: { card: true, ...board },
  ...extra,
})
const task = (id: string, board: Board, extra: Partial<WorkItemSummary> = {}): WorkItemSummary => ({
  id: 'i-' + id,
  projectId: 'p',
  title: 'Task ' + id,
  sessionIds: [id],
  dispatchedSessionIds: [id],
  revision: 1,
  board,
  createdAt: at,
  updatedAt: at,
  ...extra,
})
const room = {
  id: 'r',
  workspaceId: 'p',
  title: 'Decide',
  memberIds: ['a', 'b'],
  autoRelay: false,
  relayLimit: 2,
  consecutiveBotTurns: 0,
  messageCount: 1,
  revision: 1,
  createdAt: at,
  updatedAt: at,
  decision: { id: 'd', at, count: 1 },
}
const catalog = {
  harnesses: [
    { id: 'standard', name: 'Standard', available: true, models: [], capabilities: { display: { label: 'Standard', mark: 'codex' } } },
  ],
  workspaces: [{ id: 'p', name: 'editor', path: '/work/editor' }],
  projectFolders: {},
  providers: [],
  features: {},
} as unknown as AppSnapshot['catalog']

let root: Root | undefined
let host: HTMLElement | undefined
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  root = undefined
  localStorage.clear()
})

interface Options {
  sessionMenu?: (task: TaskSummary) => ReturnType<typeof sessionMenuSections>
  cancelling?: ReadonlySet<string>
  selectedId?: string | null
  connection?: 'connected' | 'reconnecting'
  rail?: boolean
}
function mount(tasks: TaskSummary[], items: WorkItemSummary[], extra: Partial<AppSnapshot> = {}, options: Options = {}) {
  const state = { ...snapshot(tasks, { items, ...extra }), catalog } as AppSnapshot
  const { children, grouped } = projectTreeOf(projectSources(state))
  const all = needsYouOf([], state)
  const open = vi.fn()
  const openRoom = vi.fn()
  const onSelect = vi.fn()
  const tree: ProjectTree = { children, grouped, settings: true, open, room: openRoom, stageItem: createStageItem() }
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  act(() =>
    root!.render(
      createElement(
        NeedsYouContext.Provider,
        { value: { all, here: all } },
        createElement(
          ProjectTreeContext.Provider,
          { value: tree },
          createElement(
            LocalProject.Provider,
            { value: 'p' },
            createElement(Sidebar, {
              snapshot: state,
              selectedId: options.selectedId ?? null,
              isUnread: () => false,
              cancelling: options.cancelling ?? new Set<string>(),
              filter: 'all',
              onFilter: noop,
              onSelect,
              onNew: noop,
              onSearch: noop,
              drawer: false,
              onClose: noop,
              connection: options.connection ?? 'connected',
              onRefresh: noop,
              sessionMenu: options.sessionMenu ?? (() => []),
              now,
              hostProblem: null,
              projectTree: true,
              workbenchRail: options.rail ?? true,
            }),
          ),
        ),
      ),
    ),
  )
  const find = (selector: string) => host!.querySelector<HTMLElement>(selector)
  return {
    find,
    tree,
    open,
    openRoom,
    onSelect,
    head: () => find('.project-destination')!,
    markOf: (id: string) =>
      find(`[data-task-id="${id}"], [data-work-item="${id}"]`)!
        .closest('.session-item')!
        .querySelector<HTMLElement>('.session-lead .state-mark')?.dataset.state,
    click: (selector: string) => act(() => find(selector)!.click()),
  }
}

describe('a project in the list', () => {
  const failure: Board = { group: 'attention', reason: 'failed' }
  const approval: Board = { group: 'attention', reason: 'approval' }

  it('marks a task by what is left of it for the person', () => {
    expect(itemMark(task('a', approval))).toBe('waiting')
    expect(itemMark(task('a', failure))).toBe('failed')
    expect(itemMark(task('a', { group: 'running' }))).toBe('running')
    expect(itemMark(task('a', { group: 'deliver' }))).toBe('waiting')
    expect(itemMark(task('a', { group: 'deliver' }, { reviewed: { at } } as Partial<WorkItemSummary>))).toBeUndefined()
    expect(itemMark(task('a', { group: 'deliver' }, { dispatchedSessionIds: [] }))).toBeUndefined()
    expect(itemMark(task('a', { group: 'deliver' }, { closedAt: at }))).toBeUndefined()
    expect(itemMark(task('a', { group: 'done' }))).toBeUndefined()
  })

  it('counts all of its part of 需要你 and goes to what has no row first: governance, then a room’s question', () => {
    const list = mount([session('t', failure), session('own', approval)], [task('t', failure)], {
      agentRooms: [room],
      projectCoordinators: [{ projectId: 'p', revision: 1, milestone: 1, memoryCount: 0, governancePending: true }],
    })
    expect(list.find('.shelf-number')!.textContent).toBe('4')
    expect(list.find('.shelf-jump')!.getAttribute('aria-label')).toBe('editor · 4 项需要你')
    expect([list.markOf('i-t'), list.markOf('own')]).toEqual(['failed', 'waiting'])
    list.click('.shelf-jump')
    expect(list.open).toHaveBeenCalledExactlyOnceWith('p', undefined, 'governance')
    expect(list.openRoom).not.toHaveBeenCalled()
  })

  it('walks the rows that wait when each thing has one: the first, then the next', () => {
    const list = mount([session('t', failure), session('own', approval)], [task('t', failure)])
    expect(list.find('.shelf-number')!.textContent).toBe('2')
    expect(list.find('.shelf-jump')!.getAttribute('aria-label')).toBe('editor · 2 项需要你')
    list.click('.shelf-jump')
    expect(list.open).toHaveBeenCalledExactlyOnceWith('p', 'i-t')
    // With the first on stage, the number leads on to the next.
    act(() => list.tree.stageItem!.set('i-t'))
    list.click('.shelf-jump')
    expect(list.onSelect).toHaveBeenCalledExactlyOnceWith('own')
  })

  it('counts all of the project’s part of 需要你 where there is no rail, and opens governance first', () => {
    const list = mount(
      [session('t', failure), session('own', approval)],
      [task('t', failure)],
      {
        agentRooms: [room],
        projectCoordinators: [{ projectId: 'p', revision: 1, milestone: 1, memoryCount: 0, governancePending: true }],
      },
      { rail: false },
    )
    // Open, the rows under it say so themselves.
    expect(list.head().querySelector('.shelf-jump')).toBeNull()
    list.click('.project-fold')
    expect(list.head().querySelector('.shelf-number')!.textContent).toBe('4')
    list.click('.shelf-jump')
    expect(list.open).toHaveBeenCalledExactlyOnceWith('p', undefined, 'governance')
  })

  it('keeps a delivery accessible without a project badge before and after review', () => {
    const deliver: Board = { group: 'deliver' }
    const list = mount([session('t', deliver)], [task('t', deliver)])
    expect(list.find('.shelf-number')).toBeNull()
    expect(list.find('.shelf-jump')).toBeNull()
    list.click('.project-workers')
    list.click('[data-work-item="i-t"]')
    expect(list.open).toHaveBeenCalledExactlyOnceWith('p', 'i-t')
    act(() => root!.unmount())
    host!.remove()
    expect(
      mount([session('t', deliver)], [task('t', deliver, { reviewed: { at } } as Partial<WorkItemSummary>)]).find('.shelf-jump'),
    ).toBeNull()
  })

  it('counts a task and a listed session of it once', () => {
    const list = mount(
      [session('t', approval), session('mine', approval)],
      [task('t', approval, { sessionIds: ['t', 'mine'], dispatchedSessionIds: ['t'] })],
    )
    expect(list.find('.shelf-number')!.textContent).toBe('1')
  })

  it('counts a room’s question, which has no row here, and leads to the room', () => {
    const list = mount([session('quiet', { group: 'done' })], [], { agentRooms: [room] })
    expect(list.find('.shelf-number')!.textContent).toBe('1')
    list.click('.shelf-jump')
    expect(list.openRoom).toHaveBeenCalledExactlyOnceWith(room.id)
  })

  it('turns to a red alert when everything that needs the person is a failure', () => {
    const list = mount([session('t', failure), session('own', failure)], [task('t', failure)])
    expect(list.find('.shelf-number')).toBeNull()
    expect(list.find('.shelf-jump .state-mark')!.dataset.state).toBe('failed')
    expect(list.find('.shelf-jump')!.getAttribute('aria-label')).toBe('editor · 2 个失败')
  })

  it('keeps read-only session and dispatch rows free of write shortcuts on focus', () => {
    const list = mount([session('t', { group: 'running' }), session('own', { group: 'done' })], [task('t', { group: 'running' })])
    for (const selector of ['[data-task-id="own"]', '[data-work-item="i-t"]']) {
      const row = list.find(selector)!
      act(() => row.focus())
      expect(row.closest('.session-item')!.querySelector('.session-item-pin, .session-item-archive')).toBeNull()
      expect(row.closest('.session-item')!.querySelector('.session-item-more')).not.toBeNull()
    }
    expect(list.markOf('i-t')).toBe('running')
    expect(list.onSelect).not.toHaveBeenCalled()
  })

  it('offers the same actions as the menu to a focused session or single dispatch, never to a whole group', () => {
    const pin = vi.fn()
    const archive = vi.fn()
    const sessionMenu = vi.fn((row: TaskSummary) => sessionMenuSections(row, { rename: noop, export: noop, pin, archive }, 'run'))
    const live: Board = { group: 'running' }
    const rows = ['own', 'one', 'two', 'three'].map(id => session(id, live))
    const combined = ['two', 'three']
    const list = mount(
      rows,
      [task('one', live), task('many', live, { sessionIds: combined, dispatchedSessionIds: combined })],
      {},
      { sessionMenu },
    )
    expect(sessionMenu).not.toHaveBeenCalled()
    expect(list.find('.session-item-pin, .session-item-archive')).toBeNull()
    for (const selector of ['[data-task-id="own"]', '[data-work-item="i-one"]']) {
      const row = list.find(selector)!
      act(() => row.focus())
      const item = row.closest('.session-item')!
      const button = item.querySelector<HTMLButtonElement>('.session-item-pin')!
      act(() => button.focus())
      act(() => button.click())
      act(() => item.querySelector<HTMLButtonElement>('.session-item-archive')!.click())
    }
    expect(pin).toHaveBeenCalledTimes(2)
    expect(archive).toHaveBeenCalledTimes(2)
    expect(list.onSelect).not.toHaveBeenCalled()
    act(() => list.find('[data-work-item="i-many"]')!.focus())
    expect(list.find('.session-item-pin, .session-item-archive')).toBeNull()
    expect(list.markOf('i-many')).toBe('running')
  })

  it('honors a disabled archive action without making its sibling pin unavailable', () => {
    const archive = vi.fn()
    const pin = vi.fn()
    const sessionMenu = (row: TaskSummary) =>
      sessionMenuSections(row, { rename: noop, export: noop, pin, archive }, 'run').map(group => ({
        ...group,
        items: group.items.map(item => (item.id === 'archive' ? { ...item, disabled: true, disabledReason: 'Busy' } : item)),
      }))
    const list = mount([session('own', { group: 'done' })], [], {}, { sessionMenu })
    act(() => list.find('[data-task-id="own"]')!.focus())
    const button = list.find('.session-item-archive')!
    expect(button.matches(':disabled, [aria-disabled="true"]')).toBe(true)
    act(() => button.click())
    expect(archive).not.toHaveBeenCalled()
    list.click('.session-item-pin')
    expect(pin).toHaveBeenCalledOnce()
  })

  it('matches an early approval on the row and its folded project without exposing the request text', () => {
    const approvals: AppSnapshot['approvals'] = [
      { id: '1', sessionId: 'own', risk: 'R2', toolName: 'private-tool', reason: 'private-reason', requestedAt: at },
    ]
    const list = mount([session('own', { group: 'running' })], [], { approvals })
    expect(list.markOf('own')).toBe('waiting')
    expect(list.find('[data-task-id="own"]')!.textContent).not.toContain('private-')
    list.click('.project-fold')
    expect(list.find('.project-open')!.getAttribute('aria-description')).toBe('1 项需要你')
    expect(list.find('.shelf-number')!.textContent).toBe('1')
    expect(list.head().querySelector('.state-mark')).toBeNull()
    list.click('.shelf-jump')
    expect(list.onSelect).toHaveBeenCalledExactlyOnceWith('own')
  })

  it('uses the same early approval for a dispatched session and its folded project', () => {
    const live: Board = { group: 'running' }
    const list = mount([session('t', live)], [task('t', live)], {
      approvals: [{ id: '1', sessionId: 't', risk: 'R2', toolName: 'private-tool', reason: 'private-reason', requestedAt: at }],
    })
    expect(list.markOf('i-t')).toBe('waiting')
    const words = list.find('[data-work-item="i-t"]')!.textContent
    expect(words).toContain('高风险审批需要你确认')
    expect(words).not.toContain('private-')
    list.click('.project-fold')
    expect(list.find('.project-open')!.getAttribute('aria-description')).toBe('1 项需要你')
    expect(list.head().querySelector('[data-state="running"]')).toBeNull()
  })

  it('keeps stopping ahead of a stale approval on a single dispatch until settlement', () => {
    const list = mount([session('t', approval)], [task('t', approval)], {}, { cancelling: new Set(['t']) })
    expect(list.markOf('i-t')).toBe('running')
    expect(list.find('[data-work-item="i-t"]')!.textContent).toContain('正在停止')
  })

  it('shows what runs only once folded, and no count of its sessions', () => {
    const list = mount([session('t', { group: 'running' }), session('own', { group: 'done' })], [task('t', { group: 'running' })])
    const cell = () => list.head().querySelector('.row-end')!
    expect(cell().childElementCount).toBe(0)
    list.click('.project-fold')
    expect(cell().querySelector<HTMLElement>('.state-mark')!.dataset.state).toBe('running')
    expect(cell().textContent).toBe('')
    expect(list.find('.project-open')!.getAttribute('aria-description')).toBe('1 个运行中')
  })

  it('leaves an opened failure its red alert without counting it', () => {
    const list = mount([session('seen', { group: 'done' }, { status: 'failed' })], [])
    expect(list.markOf('seen')).toBe('failed')
    expect(list.find('.shelf-jump')).toBeNull()
    // Folded, the alert its row carries still shows, as no number.
    list.click('.project-fold')
    expect(list.head().querySelector<HTMLElement>('.row-end .state-mark')!.dataset.state).toBe('failed')
  })

  it('keeps the amber of results nobody can vouch for on a folded head, over the ring, once they were looked at', () => {
    // Checked, the Host no longer lists the session in 需要你: no number, and its row stays amber.
    const list = mount(
      [
        session('lost', { group: 'done' }, { status: 'cancelled', runEnd: { unknownResultCount: 2 } } as unknown as Partial<TaskSummary>),
        session('busy', { group: 'running' }),
      ],
      [],
    )
    expect(list.markOf('lost')).toBe('waiting')
    expect(list.find('.shelf-jump')).toBeNull()
    list.click('.project-fold')
    expect(list.head().querySelector<HTMLElement>('.row-end .state-mark')!.dataset.state).toBe('waiting')
  })

  it('has the number of the project page’s 需要你 for the same sessions and tasks', () => {
    const tasks = [
      session('t', approval),
      session('f', failure),
      session('own', approval),
      session('busy', { group: 'running' }),
      session('rest', { group: 'done' }),
    ]
    const items = [task('t', approval), task('f', failure), task('busy', { group: 'running' })]
    const state = { ...snapshot(tasks, { items }), catalog } as AppSnapshot
    const page = projectStages(cardsInProject(state, 'p', now).groups, [], now).counts.attention
    expect(page).toBe(3)
    expect(mount(tasks, items).find('.shelf-number')!.textContent).toBe(String(page))
  })
})

describe('a row in the list', () => {
  it('says a task’s executor, state and branch to a screen reader, and draws only its mark', () => {
    const list = mount(
      [
        session('t', { group: 'running' }, { worktree: { branch: 'latch/safe' } } as Partial<TaskSummary>),
        session('own', { group: 'done' }),
      ],
      [task('t', { group: 'running' })],
    )
    const row = list.find('[data-work-item="i-t"]')!
    const words = row.querySelector('.sr-only')!.textContent!
    for (const word of ['Standard', '进行中', '工作树', 'latch/safe']) expect(words).toContain(word)
    expect(row.querySelector('.session-line')!.textContent).toBe('Task t')
    expect(list.markOf('i-t')).toBe('running')
    expect(row.closest('.session-item')!.querySelectorAll('.session-actions button')).toHaveLength(1)
  })

  it('is the current row while the page shows that task, and the project’s head is not', () => {
    const list = mount([session('t', { group: 'running' })], [task('t', { group: 'running' })])
    expect(list.find('[data-work-item="i-t"]')!.getAttribute('aria-current')).toBeNull()
    expect(list.head().hasAttribute('data-active')).toBe(true)
    act(() => list.tree.stageItem!.set('i-t'))
    expect(list.find('[data-work-item="i-t"]')!.getAttribute('aria-current')).toBe('page')
    expect(list.head().hasAttribute('data-active')).toBe(false)
  })

  it('keeps 结果未知 on the row, with the amber mark', () => {
    const list = mount(
      [
        session('lost', { group: 'attention', reason: 'unknown' }, {
          status: 'cancelled',
          runEnd: { unknownResultCount: 2 },
        } as unknown as Partial<TaskSummary>),
      ],
      [],
    )
    const row = list.find('[data-task-id="lost"]')!
    expect(row.querySelector('.session-meta')!.textContent).toContain('结果未知')
    expect(list.markOf('lost')).toBe('waiting')
  })

  it('keeps when a running session was last heard of while the connection is down, without a mark', () => {
    const list = mount([session('busy', { group: 'running' })], [], {}, { connection: 'reconnecting' })
    const row = list.find('[data-task-id="busy"]')!
    expect(row.querySelector('.session-meta')!.textContent).toContain('上次确认')
    expect(list.markOf('busy')).toBeUndefined()
  })

  it('says 离线 of a task whose computer is away, in words and not in a mark', () => {
    const list = mount([session('t', { group: 'running' })], [task('t', { group: 'running' })], {}, { connection: 'reconnecting' })
    const row = list.find('[data-work-item="i-t"]')!
    expect(row.querySelector('.sr-only')!.textContent).toContain('离线')
    expect(row.closest<HTMLElement>('.session-item')!.dataset.stale).toBe('')
    expect(list.markOf('i-t')).toBeUndefined()
  })
})
