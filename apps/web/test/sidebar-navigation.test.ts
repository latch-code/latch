// @vitest-environment happy-dom
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { foldSummary } from '../src/components/ProjectNavigation.tsx'
import { neighbourRow, revealScroll } from '../src/components/Sidebar.tsx'
import { shortcutBindings } from '../src/core/shortcutBindings.ts'
import { SpaceButtons } from '../src/shell/SpaceNav.tsx'
import { ignoresRepeat } from '../src/shell/useShellLayout.tsx'
import type { RowStatus } from '../src/sessions.ts'

afterEach(() => {
  vi.restoreAllMocks()
  document.body.replaceChildren()
})

describe('a folded shelf', () => {
  const waiting: RowStatus = { kind: 'waiting' }
  const failed: RowStatus = { kind: 'failed' }
  const running: RowStatus = { kind: 'running' }
  const unread: RowStatus = { kind: 'unread' }
  const read: RowStatus = { kind: 'read' }

  it('marks the most pressing of its rows and says how many of each are in there', () => {
    expect(foldSummary([read, running, waiting, running])).toEqual({ mark: 'waiting', words: '1 个等你处理 · 2 个运行中' })
    expect(foldSummary([failed, waiting])).toEqual({ mark: 'waiting', words: '1 个等你处理 · 1 个失败' })
    expect(foldSummary([unread, failed])).toEqual({ mark: 'failed', words: '1 个失败 · 1 个有新内容' })
    expect(foldSummary([unread, running, { kind: 'stopping' }])).toEqual({ mark: 'running', words: '2 个运行中 · 1 个有新内容' })
    expect(foldSummary([unread, { kind: 'ended', word: '已停止', unknown: 0, unread: true }])?.mark).toBe('unread')
  })

  it('counts results nobody can vouch for as waiting, and draws nothing for rows at rest', () => {
    expect(foldSummary([{ kind: 'ended', word: '已停止', unknown: 2 }])).toEqual({ mark: 'waiting', words: '1 个等你处理' })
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
})

describe('archiving a row from the keyboard', () => {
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
      renderToStaticMarkup(createElement(SpaceButtons, { space: 'code', onSpace: () => {}, waits: { code: false, agents: false } }))
    expect(buttons()).toContain('<kbd>Ctrl Shift 1</kbd>')
    vi.spyOn(shortcutBindings, 'bindings').mockReturnValue({ 'space-code': 'Alt+Shift+KeyC' })
    expect(buttons()).toContain('<kbd>Alt Shift C</kbd>')
    expect(buttons()).not.toContain('Ctrl Shift 1')
  })
})
