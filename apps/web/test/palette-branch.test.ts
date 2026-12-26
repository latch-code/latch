// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { CommandPalette } from '../src/palette/CommandPalette.tsx'
import type { PaletteEntry } from '../src/palette/model.ts'

let root: Root | undefined
let container: HTMLElement | undefined
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const noop = () => {}

it('draws a session’s branch after its project, keeping the end, and finds the session by it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  const tree: PaletteEntry = {
    id: 'session:tree',
    label: '修侧栏',
    sub: 'latch',
    branch: 'fix/sidebar-history-scroll',
    keywords: 'latch fix/sidebar-history-scroll',
    icon: null,
    run: noop,
  }
  const plain: PaletteEntry = { id: 'session:plain', label: '改首页', sub: 'website', keywords: 'website main', icon: null, run: noop }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root!.render(
      createElement(CommandPalette, {
        level: 'root',
        recent: [],
        sessions: [tree, plain],
        agents: [],
        settings: [],
        commands: [],
        searchMessages: false,
        fileContext: undefined,
        fileRootName: (name: string) => name,
        onOpenFile: noop,
        onSearchHit: noop,
        onClose: noop,
      }),
    ),
  )
  const input = document.querySelector<HTMLInputElement>('input')!
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, 'history-scroll')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const rows = [...document.querySelectorAll<HTMLElement>('.palette-row')]
  expect(rows.map(row => row.getAttribute('aria-label'))).toEqual(['修侧栏'])
  const branch = rows[0]!.querySelector('.palette-row-branch')!
  // A flex item of the row itself, so the row's widths apply to it.
  expect(branch.parentElement).toBe(rows[0])
  expect(branch.querySelector('.middle-ellipsis-head')?.textContent).toBe('fix/sidebar')
  expect(branch.querySelector('.middle-ellipsis-tail')?.textContent).toBe('-history-scroll')
  expect(rows[0]!.getAttribute('aria-description')).toBe('latch · fix/sidebar-history-scroll')
})

function mountPalette(close: () => void = noop) {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  const draw = (recent: PaletteEntry[], sessions: PaletteEntry[], remote: PaletteEntry[] = [], commands: PaletteEntry[] = []) =>
    act(async () =>
      root!.render(
        createElement(CommandPalette, {
          level: 'root',
          recent,
          sessions,
          remote,
          agents: [],
          settings: [],
          commands,
          searchMessages: false,
          fileContext: undefined,
          fileRootName: (name: string) => name,
          onOpenFile: noop,
          onSearchHit: noop,
          onClose: close,
        }),
      ),
    )
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.palette-row')]
  return { draw, rows }
}

it('pins local and remote matches only as each source first responds to the current query', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { draw, rows } = mountPalette()
  const before: PaletteEntry = { id: 'session:lead', label: 'first turn', icon: null, run: noop }
  const lead = { ...before, label: '先定接口再调用', run: vi.fn() }
  const other = { ...lead, id: 'session:other', label: '先定接口再调用 2', run: vi.fn() }
  const remote = { ...lead, id: 'session:remote:1', label: '先定接口再调用 3', run: vi.fn() }
  await draw([], [])
  await draw([before], [before])
  expect(rows()[0]!.textContent).toBe('first turn')
  const input = document.querySelector<HTMLInputElement>('input')!
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(input, lead.label)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(rows()).toHaveLength(0)
  await draw([lead], [lead, other])
  expect(rows().map(row => row.textContent)).toEqual([lead.label, other.label])
  await draw([other], [other, lead], [remote])
  expect(rows().map(row => row.textContent)).toEqual([lead.label, other.label, remote.label])
  await draw([other], [other], [remote])
  expect(rows()[0]!.getAttribute('aria-disabled')).toBe('true')
  await act(async () => rows()[0]!.click())
  expect(lead.run).not.toHaveBeenCalled()
  expect(other.run).not.toHaveBeenCalled()
  await act(async () => rows()[2]!.click())
  expect(remote.run).toHaveBeenCalledOnce()
})

it('keeps a displaced recent session at its number and never redirects a missing target', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const close = vi.fn()
  const old = vi.fn()
  const live = vi.fn()
  const entry = (id: string, run: () => void = noop): PaletteEntry => ({ id, label: id, icon: null, run })
  const a = entry('session:a'),
    b = entry('session:b', old),
    c = entry('session:c')
  const { draw, rows } = mountPalette(close)
  await draw([a, b], [a, b, c])
  await draw([c, a], [c, a, { ...b, label: 'B updated', run: live }])
  expect(rows().map(row => row.textContent)).toEqual(['session:a', 'B updated'])
  await act(async () => rows()[1]!.click())
  expect(live).toHaveBeenCalledOnce()
  await draw([c, a], [c, a])
  expect(rows()[1]!.getAttribute('aria-disabled')).toBe('true')
  expect(rows()[1]!.textContent).not.toContain('B updated')
  await act(async () => rows()[1]!.click())
  expect(old).not.toHaveBeenCalled()
  expect(live).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})

it('pins digits across groups, reserves removed slots and resets on a new query', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { draw, rows } = mountPalette()
  const remote: PaletteEntry = { id: 'session:remote:b', label: 'search B', icon: null, run: vi.fn() }
  const local: PaletteEntry = { id: 'session:a', label: 'search A', icon: null, run: vi.fn() }
  const first: PaletteEntry = { id: 'cmd:one', label: 'search first', icon: null, run: vi.fn() }
  const second: PaletteEntry = { id: 'cmd:two', label: 'search second', icon: null, run: vi.fn() }
  const digits = () => rows().map(row => row.getAttribute('aria-keyshortcuts'))
  await draw([], [], [remote], [first])
  const input = document.querySelector<HTMLInputElement>('input')!
  const type = (query: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, query)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const press = (key: string) =>
    act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, code: 'Digit' + key, altKey: true, bubbles: true, cancelable: true }))
    })
  await type('search')
  expect(digits()).toEqual(['Alt+1', 'Alt+2'])
  await draw([], [local], [remote], [second])
  expect(digits()).toEqual(['Alt+3', 'Alt+1', 'Alt+4'])
  await press('1')
  await press('2')
  expect(remote.run).toHaveBeenCalledOnce()
  expect(local.run).not.toHaveBeenCalled()
  expect(first.run).not.toHaveBeenCalled()
  expect(second.run).not.toHaveBeenCalled()
  await draw([], [local], [], [second])
  expect(digits()).toEqual(['Alt+3', null, 'Alt+4'])
  await press('1')
  expect(remote.run).toHaveBeenCalledOnce()
  await type('search A')
  expect(digits()).toEqual(['Alt+1'])
  await press('1')
  expect(local.run).toHaveBeenCalledOnce()
})
