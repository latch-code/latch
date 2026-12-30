// @vitest-environment happy-dom
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { dispatchRows } from '../src/components/dispatched.ts'
import { foldSummary } from '../src/components/ProjectNavigation.tsx'
import { arrowMove, listStops, neighbourRow, revealScroll } from '../src/components/sidebarNavigation.ts'
import { renameInPlace } from '../src/components/SessionRow.tsx'
import { shortcutBindings } from '../src/core/shortcutBindings.ts'
import { SpaceButtons } from '../src/shell/SpaceNav.tsx'
import { ignoresRepeat } from '../src/shell/useShellLayout.tsx'
import type { RowStatus } from '../src/sessions.ts'
import { projectTreeOf, type ProjectCoordinatorSummary, type WorkItemSummary } from '@latch-code/protocol'
import { snapshot } from './collaboration-snapshot.ts'
import { projectSources, projectAttention, projectTaskIndex } from '../src/core/projectNavigation.ts'
import { needsYouIn } from '../src/core/needsYou.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { placeWaits } from '../src/shell/spaces.ts'

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('project navigation', () => {
  const at = '2026-12-28T01:00:00Z'
  const project: ProjectCoordinatorSummary = {
    projectId: 'p',
    revision: 1,
    milestone: 1,
    memoryCount: 0,
    governancePending: true,
    proposals: [
      { id: 'read', title: 'Inspect response', state: 'pending_verify', no: 44 },
      { id: 'new', title: 'New proposal', state: 'open' },
      { id: 'old', title: 'Earlier item', state: 'completed', no: 43 },
    ],
  }
  const work: WorkItemSummary = {
    id: 'item',
    projectId: 'p',
    title: 'Fix',
    sessionIds: ['t'],
    dispatchedSessionIds: ['t'],
    revision: 1,
    board: { group: 'deliver' },
    createdAt: at,
    updatedAt: at,
  }
  const source = () =>
    snapshot([{ id: 't', workspaceId: 'p', harnessId: 'standard', title: 'Session', status: 'idle', updatedAt: at }], {
      items: [work],
      projectCoordinators: [project],
      agentRooms: [
        {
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
        },
      ],
    })
  it('retains action priority and stable work numbers across the project, inbox and room lists', () => {
    const state = source()
    const branch = projectTreeOf(projectSources(state)).children.get('p')!
    const queue = needsYouOf([], state)
    expect(queue).toHaveLength(5)
    // The row's number is its part of the one list; the branch only says where a press lands.
    expect(projectAttention(branch, needsYouIn(queue, { project: 'p' }))).toMatchObject({ home: 1, total: 3, governance: true })
    expect(queue.find(item => item.projectAction?.kind === 'verification')?.notification.sessionTitle).toBe('LT-44 · Inspect response')
    expect(placeWaits(queue, true).agents).toBe(true)
    const proposals = project.proposals!.map(row => ({ ...row }))
    branch.coordinator = { ...project, proposals }
    delete branch.coordinator.governancePending
    // An open proposal remains available but cannot displace a verification behind a badge.
    expect(projectAttention(branch, queue).itemId).toBe('proposal:read')
    proposals.find(row => row.id === 'new')!.state = 'unassigned'
    expect(projectAttention(branch, queue).itemId).toBe('proposal:read')
    proposals.find(row => row.id === 'read')!.state = 'completed'
    expect(projectAttention(branch, queue).roomId).toBe('r')
    branch.rooms = []
    const proof = queue.filter(item => item.projectAction?.kind === 'proof')
    expect(proof).toHaveLength(1)
    expect(projectAttention(branch, proof)).toMatchObject({ total: 0, home: 0, itemId: undefined })
  })
  it('shows dispatched branches for the owning project only and keeps streaming work in place', () => {
    const state = source()
    const first = { ...state.tasks[0]!, branch: 'feature/safe' }
    const second = { ...first, id: 'new', branch: 'feature/new' }
    const other = { ...first, id: 'other', workspaceId: 'elsewhere', branch: 'private' }
    const pinned = { ...first, id: 'pin', pinned: true }
    const running = { ...work, board: { group: 'running' as const }, sessionIds: [other.id, pinned.id, first.id] }
    const later = { ...running, id: 'later', sessionIds: [second.id], createdAt: '2026-12-28T02:00:00Z' }
    const tasks = new Map([other, pinned, second, first].map(task => [task.id, task]))
    const cards = dispatchRows('p', [later, running], tasks)
    expect(cards.active.map(row => row.task.branch)).toEqual(['feature/safe', 'feature/new'])
    expect(cards.active[0]?.count).toBe(1)
    expect(dispatchRows('p', [running, { ...later, updatedAt: '2026-12-28T03:00:00Z' }], tasks).active.map(row => row.task.id)).toEqual([
      first.id,
      second.id,
    ])
    expect(dispatchRows('p', [work], tasks).returned.map(row => row.item.id)).toEqual(['item'])
    expect(dispatchRows('p', [running], new Map())).toEqual({ active: [], returned: [] })
  })
  it('drops hidden rooms, private work and personal-memory projects before searching or counting', () => {
    const state = source()
    state.device.dataScope = 'files'
    state.items = [{ ...work, private: true }]
    state.projectCoordinators = [
      { ...project, coordinator: { agentId: 'a', name: 'Private', sharePersonalMemory: true, dispatchMode: 'always', canDispatch: false } },
    ]
    expect(projectTaskIndex(projectSources(state)).size).toBe(0)
    expect(projectTreeOf(projectSources(state)).children.size).toBe(0)
    expect(needsYouOf([], state)).toEqual([])
    expect(placeWaits(needsYouOf([], state), true).agents).toBe(false)
    state.projectCoordinators = [project]
    state.device.dataScope = 'work'
    expect(needsYouOf([], state)).toEqual([])
  })
})

describe('a folded shelf', () => {
  const waiting: RowStatus = { kind: 'waiting' }
  const failed: RowStatus = { kind: 'failed' }
  const running: RowStatus = { kind: 'running' }
  const unread: RowStatus = { kind: 'unread' }
  const read: RowStatus = { kind: 'read' }

  it('marks the most pressing of its rows and says how many of each are in there', () => {
    expect(foldSummary([read, running, waiting, running])).toEqual({ mark: 'waiting', quiet: 'waiting', words: '1 项需要你 · 2 个运行中' })
    expect(foldSummary([failed, waiting])).toEqual({ mark: 'waiting', quiet: 'waiting', words: '1 项需要你 · 1 个失败' })
    expect(foldSummary([unread, failed])).toEqual({ mark: 'failed', quiet: 'unread', words: '1 个失败 · 1 个有新内容' })
    expect(foldSummary([unread, running, { kind: 'stopping' }])).toEqual({
      mark: 'running',
      quiet: 'running',
      words: '2 个运行中 · 1 个有新内容',
    })
    expect(foldSummary([unread, { kind: 'ended', word: '已停止', unknown: 0, unread: true }])?.mark).toBe('unread')
  })

  it('says how many things of 「需要你」 its rows are, and calls a failure that has left it a failure', () => {
    // Two conversations of one 待办 wait, and a third failure was opened elsewhere.
    const rows = [true, true, false, false]
    expect(foldSummary([waiting, failed, failed, running], { rows, count: 1 })).toEqual({
      mark: 'waiting',
      quiet: 'running',
      words: '1 项需要你 · 1 个失败 · 1 个运行中',
    })
    expect(foldSummary([failed, read], { rows: [true, false], count: 1 })).toEqual({ mark: 'failed', quiet: 'failed', words: '1 项需要你' })
    // With everything of the list told by the number, amber left on a row outranks the ring; an opened failure does not.
    const lost: RowStatus = { kind: 'ended', word: '已停止', unknown: 1 }
    expect(foldSummary([lost, running], { rows: [false, false], count: 0 })?.quiet).toBe('waiting')
    expect(foldSummary([failed, running], { rows: [false, false], count: 0 })?.quiet).toBe('running')
  })

  it('counts results nobody can vouch for as waiting, and draws nothing for rows at rest', () => {
    expect(foldSummary([{ kind: 'ended', word: '已停止', unknown: 2 }])).toEqual({ mark: 'waiting', quiet: 'waiting', words: '1 项需要你' })
    expect(foldSummary([read, { kind: 'frozen' }, { kind: 'ended', word: '已停止', unknown: 0 }])).toBeUndefined()
    expect(foldSummary([])).toBeUndefined()
  })
})

describe('revealing the open session in the sidebar', () => {
  const view = { top: 100, bottom: 500 }

  it('leaves the list where it is while one of the session’s rows shows above the fading foot', () => {
    expect(revealScroll(view, [{ top: 200, bottom: 232 }], 40)).toBeNull()
    // A pinned session has a second row; one in view is enough.
    expect(
      revealScroll(
        view,
        [
          { top: 600, bottom: 632 },
          { top: 120, bottom: 152 },
        ],
        40,
      ),
    ).toBeNull()
    expect(revealScroll(view, [], 40)).toBeNull()
  })

  it('scrolls just far enough to bring the row inside the nearer edge', () => {
    expect(revealScroll(view, [{ top: 60, bottom: 92 }], 300)).toBe(260)
    expect(revealScroll(view, [{ top: 600, bottom: 632 }], 300)).toBe(452)
    // Under the fade counts as out of view.
    expect(revealScroll(view, [{ top: 470, bottom: 495 }], 0)).toBe(15)
    expect(revealScroll(view, [{ top: -500, bottom: -468 }], 100)).toBe(0)
  })

  it('counts a row under its shelf’s name, held at the top, as out of view and stops it just below', () => {
    expect(revealScroll(view, [{ top: 110, bottom: 142, inset: 30 }], 300)).toBe(280)
    expect(revealScroll(view, [{ top: 130, bottom: 162, inset: 30 }], 300)).toBeNull()
    expect(revealScroll(view, [{ top: 60, bottom: 92, inset: 24 }], 300)).toBe(236)
  })
})

describe('the arrow keys in the session list', () => {
  /** Shelves of rows; a folded shelf's rows sit in a shut collapse, as `Collapse` leaves them while it folds. */
  const list = (shelves: Array<{ name: string; open: boolean; rows: string[] }>) => {
    const nav = document.body.appendChild(document.createElement('nav'))
    nav.className = 'session-list'
    nav.innerHTML = shelves
      .map(
        ({ name, open, rows }) =>
          `<section class="session-group"><div class="shelf-head"><button class="shelf-toggle" data-name="${name}" aria-expanded="${open}"></button><span class="shelf-actions"><button class="ui-icon-button" data-new="${name}"></button></span></div>`
          + `<div class="ui-collapse" data-state="${open ? 'open' : 'closed'}"><ul>${rows
            .map(
              id =>
                `<li class="session-entry"><div class="session-item"><button class="session-item-main" data-task-id="${id}"></button><span class="session-actions"><button class="session-item-more"></button></span></div></li>`,
            )
            .join('')}</ul></div></section>`,
      )
      .join('')
    return nav
  }
  const shelf = (name: string) => document.querySelector<HTMLElement>(`[data-name="${name}"]`)!
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-task-id="${id}"]`)!
  const target = (move: ReturnType<typeof arrowMove>) =>
    move?.kind === 'focus'
      ? (move.to.dataset.taskId ?? move.to.dataset.name)
      : move?.kind === 'fold'
        ? `fold ${move.toggle.dataset.name}`
        : null

  it('steps through the shelves’ names and the rows of open shelves, in screen order', () => {
    const nav = list([
      { name: 'latch', open: true, rows: ['a', 'b'] },
      { name: 'site', open: false, rows: ['hidden'] },
      { name: 'other', open: true, rows: ['c'] },
    ])
    expect(listStops(nav).map(stop => stop.dataset.taskId ?? stop.dataset.name)).toEqual(['latch', 'a', 'b', 'site', 'other', 'c'])
    expect(target(arrowMove(row('b'), 'ArrowDown'))).toBe('site')
    expect(target(arrowMove(shelf('site'), 'ArrowDown'))).toBe('other')
    expect(target(arrowMove(shelf('other'), 'ArrowUp'))).toBe('site')
    expect(target(arrowMove(row('a'), 'Home'))).toBe('latch')
    expect(target(arrowMove(row('a'), 'End'))).toBe('c')
    // At either end there is nowhere further to go.
    expect(arrowMove(row('c'), 'ArrowDown')).toBeNull()
    expect(arrowMove(shelf('latch'), 'ArrowUp')).toBeNull()
  })

  it('leaves out a row that is leaving', () => {
    const nav = list([{ name: 'latch', open: true, rows: ['a', 'b', 'c'] }])
    row('b').closest('.session-entry')!.setAttribute('data-leaving', '')
    expect(target(arrowMove(row('a'), 'ArrowDown'))).toBe('c')
    expect(listStops(nav)).toHaveLength(3)
  })

  it('stops on 展开显示 after a cut shelf’s rows, and passes over the rows it holds back', () => {
    /** A shelf of one row, a second held behind 展开显示 (shown or not), then another shelf. */
    const cut = (whole: boolean) => {
      document.body.replaceChildren()
      const nav = list([
        { name: 'latch', open: true, rows: ['a'] },
        { name: 'other', open: true, rows: ['c'] },
      ])
      // The held rows follow the shelf's own, and 展开显示 follows them.
      const rows = row('a').closest('ul')!
      rows.insertAdjacentHTML('afterend', '<button class="session-more" data-name="more"></button>')
      rows.insertAdjacentHTML(
        'afterend',
        `<div class="ui-collapse session-rest" data-state="${whole ? 'open' : 'closed'}"><ul><li class="session-entry"><div class="session-item"><button class="session-item-main" data-task-id="held"></button></div></li></ul></div>`,
      )
      return nav
    }
    const nav = cut(false)
    const more = shelf('more')
    expect(listStops(nav).map(stop => stop.dataset.taskId ?? stop.dataset.name)).toEqual(['latch', 'a', 'more', 'other', 'c'])
    expect(target(arrowMove(row('a'), 'ArrowDown'))).toBe('more')
    expect(target(arrowMove(more, 'ArrowDown'))).toBe('other')
    expect(target(arrowMove(more, 'ArrowLeft'))).toBe('latch')
    expect(arrowMove(more, 'ArrowRight')).toBeNull()
    // Shown whole, its rows are stops like any other.
    cut(true)
    expect(target(arrowMove(row('a'), 'ArrowDown'))).toBe('held')
    expect(target(arrowMove(row('held'), 'ArrowDown'))).toBe('more')
  })

  it('opens and shuts a shelf with → and ←, steps into an open one and goes from a row up to its shelf', () => {
    list([
      { name: 'latch', open: true, rows: ['a'] },
      { name: 'site', open: false, rows: ['hidden'] },
      { name: 'empty', open: true, rows: [] },
      { name: 'other', open: true, rows: ['c'] },
    ])
    expect(target(arrowMove(shelf('site'), 'ArrowRight'))).toBe('fold site')
    expect(arrowMove(shelf('site'), 'ArrowLeft')).toBeNull()
    expect(target(arrowMove(shelf('latch'), 'ArrowLeft'))).toBe('fold latch')
    expect(target(arrowMove(shelf('latch'), 'ArrowRight'))).toBe('a')
    // An open shelf with no rows has nothing to step into: → does not jump to the next shelf's row.
    expect(arrowMove(shelf('empty'), 'ArrowRight')).toBeNull()
    expect(target(arrowMove(row('c'), 'ArrowLeft'))).toBe('other')
    expect(arrowMove(row('c'), 'ArrowRight')).toBeNull()
  })

  it('leaves every other key, and keys on a row’s own buttons, to what has the focus', () => {
    list([{ name: 'latch', open: true, rows: ['a', 'b'] }])
    expect(arrowMove(row('a'), 'Enter')).toBeNull()
    expect(arrowMove(row('a'), ' ')).toBeNull()
    // ↓ on ⋯ opens its menu; ↓ on a shelf's + is the button's own.
    expect(arrowMove(row('a').parentElement!.querySelector<HTMLElement>('.session-item-more')!, 'ArrowDown')).toBeNull()
    expect(arrowMove(document.querySelector<HTMLElement>('[data-new="latch"]')!, 'ArrowDown')).toBeNull()
  })
})

describe('重命名 from a sidebar row', () => {
  it('edits in place instead of opening the dialog, and leaves every other item as it was', () => {
    const dialog = vi.fn()
    const pin = vi.fn()
    const edit = vi.fn()
    const sections = renameInPlace(
      [
        {
          id: 'organize',
          items: [
            { id: 'rename', label: '重命名', onSelect: dialog },
            { id: 'pin', label: '置顶', onSelect: pin },
            { id: 'priority', label: '优先级', choices: [{ id: 'priority-high', label: '高', onSelect: vi.fn() }] },
          ],
        },
      ],
      edit,
    )
    const items = sections[0]!.items
    const select = (id: string) => {
      const item = items.find(entry => entry.id === id)
      if (item && !('choices' in item)) item.onSelect()
    }
    select('rename')
    select('pin')
    expect(edit).toHaveBeenCalledOnce()
    expect(dialog).not.toHaveBeenCalled()
    expect(pin).toHaveBeenCalledOnce()
    expect(items.find(entry => entry.id === 'priority')).toHaveProperty('choices')
  })
})

describe('removing a row from the keyboard', () => {
  const list = (rows: Array<[string, 'open' | 'closed']>) => {
    const nav = document.body.appendChild(document.createElement('nav'))
    nav.className = 'session-list'
    for (const [id, state] of rows) {
      const shelf = nav.appendChild(document.createElement('div'))
      shelf.className = 'ui-collapse'
      shelf.dataset.state = state
      shelf.innerHTML = `<li class="session-entry"><div class="session-item"><button class="session-item-main" data-task-id="${id}"></button><button class="archive"></button></div></li>`
    }
    return (id: string) => nav.querySelector(`[data-task-id="${id}"]`)!.parentElement!.querySelector('.archive')!
  }

  it('hands focus to the next row the person can reach, or the one before the last', () => {
    const archive = list([
      ['a', 'open'],
      ['b', 'open'],
      ['hidden', 'closed'],
      ['c', 'open'],
    ])
    expect(neighbourRow(archive('a'))?.dataset.taskId).toBe('b')
    expect(neighbourRow(archive('b'))?.dataset.taskId).toBe('c')
    expect(neighbourRow(archive('c'))?.dataset.taskId).toBe('b')
  })

  it('can reach a single dispatched session but skips it together with its pinned copy on archive', () => {
    const action = list([
      ['a', 'open'],
      ['b', 'open'],
      ['dispatch', 'open'],
      ['c', 'open'],
    ])
    const dispatch = document.querySelector<HTMLElement>('[data-task-id="dispatch"]')!
    delete dispatch.dataset.taskId
    dispatch.dataset.dispatchSession = 'a'
    expect(neighbourRow(action('a'), 'unpin')).toBe(dispatch)
    expect(neighbourRow(action('b'))).toBe(dispatch)
    expect(neighbourRow(dispatch)).toBe(action('c').previousElementSibling)
    delete dispatch.dataset.dispatchSession
    expect(neighbourRow(action('b'))).toBe(action('c').previousElementSibling)
  })

  it('returns to the original when unpinning from 置顶, or a neighbour when that project is closed', () => {
    const action = list([
      ['a', 'open'],
      ['b', 'open'],
      ['a', 'open'],
    ])
    const copies = document.querySelectorAll<HTMLElement>('[data-task-id="a"]')
    expect(neighbourRow(action('a'), 'unpin')).toBe(copies[1])
    const project = copies.item(1).closest<HTMLElement>('.ui-collapse')!
    project.dataset.state = 'closed'
    expect(neighbourRow(action('a'), 'unpin')?.dataset.taskId).toBe('b')
    expect(project.dataset.state).toBe('closed')
  })

  it('skips the same session’s copy in 置顶 and has nowhere to go from the only row', () => {
    const archive = list([
      ['a', 'open'],
      ['a', 'open'],
      ['b', 'open'],
    ])
    expect(neighbourRow(archive('a'))?.dataset.taskId).toBe('b')
    document.body.replaceChildren()
    expect(neighbourRow(list([['solo', 'open']])('solo'))).toBeNull()
  })
})

describe('workbench keys', () => {
  it('lets a held key open or shut a pane once, and keeps stepping between sessions', () => {
    for (const action of ['sidebar', 'side-panel', 'terminal', 'changes', 'view'] as const) {
      expect(ignoresRepeat(action, true), action).toBe(true)
      expect(ignoresRepeat(action, false), action).toBe(false)
    }
    expect(ignoresRepeat('next', true)).toBe(false)
    expect(ignoresRepeat('new', true)).toBe(false)
  })

  it('prints the keys a place is bound to now', () => {
    const buttons = () =>
      renderToStaticMarkup(
        createElement(SpaceButtons, { space: 'code', onSpace: () => {}, waits: { code: false, agents: false }, unread: 0 }),
      )
    expect(buttons()).toContain('<kbd>Ctrl Shift 1</kbd>')
    vi.spyOn(shortcutBindings, 'bindings').mockReturnValue({ 'space-code': 'Alt+Shift+KeyC' })
    expect(buttons()).toContain('<kbd>Alt Shift C</kbd>')
    expect(buttons()).not.toContain('Ctrl Shift 1')
  })
})
