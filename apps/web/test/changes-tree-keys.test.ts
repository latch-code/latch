// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChangedFile } from '@latch-code/protocol'
import { TreeRows } from '../src/panel/changes/ChangesPanel.tsx'
import { fileId } from '../src/panel/changes/model.ts'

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

const file = (path: string): ChangedFile => ({ root: 'default', path, status: 'M', add: 1, del: 0 })
const files = [file('src/a.ts'), file('src/b.ts'), file('src/lib/c.ts'), file('README.md')]

async function mount(selected?: string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
  const onSelect = vi.fn()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root!.render(
      createElement(TreeRows, {
        files,
        selected,
        rootNames: new Map(),
        undoable: () => true,
        onSelect,
        onUndo: () => {},
      }),
    ),
  )
  const items = () => [...container!.querySelectorAll<HTMLElement>('[role="treeitem"]')]
  const item = (name: string) => items().find(element => element.textContent === name)!
  const press = async (key: string) => {
    await act(async () => {
      ;(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
  }
  const focused = () => (document.activeElement as HTMLElement | null)?.textContent
  const stops = () =>
    [...container!.querySelectorAll<HTMLElement>('[tabindex="0"]')].map(
      element => element.textContent || element.getAttribute('aria-label'),
    )
  return { items, item, press, focused, stops, onSelect }
}

it('is one tab stop whose arrows walk the tree, open and close folders, and step in and out of them', async () => {
  const tree = await mount()
  expect(
    tree.items().map(element => [element.textContent, element.getAttribute('aria-level'), element.getAttribute('aria-expanded')]),
  ).toEqual([
    ['src', '1', 'true'],
    ['lib', '2', 'true'],
    ['c.ts', '3', null],
    ['a.ts', '2', null],
    ['b.ts', '2', null],
    ['README.md', '1', null],
  ])
  expect(tree.stops()).toEqual(['src'])

  await act(async () => tree.item('src').focus())
  await tree.press('ArrowDown')
  await tree.press('ArrowDown')
  expect(tree.focused()).toBe('c.ts')
  // The row's undo is reached by Tab from that row only.
  expect(tree.stops()).toEqual(['c.ts', '撤销 src/lib/c.ts'])

  await tree.press('ArrowLeft')
  expect(tree.focused()).toBe('lib')
  await tree.press('ArrowLeft')
  expect(tree.item('lib').getAttribute('aria-expanded')).toBe('false')
  expect(tree.items().map(element => element.textContent)).not.toContain('c.ts')
  expect(tree.focused()).toBe('lib')
  await tree.press('ArrowRight')
  expect(tree.item('lib').getAttribute('aria-expanded')).toBe('true')
  expect(tree.focused()).toBe('lib')
  await tree.press('ArrowRight')
  expect(tree.focused()).toBe('c.ts')

  await tree.press('End')
  expect(tree.focused()).toBe('README.md')
  await tree.press('ArrowLeft')
  expect(tree.focused()).toBe('README.md')
  await tree.press('Home')
  expect(tree.focused()).toBe('src')
  await tree.press('ArrowUp')
  expect(tree.focused()).toBe('src')
  // Moving never opens a diff; pressing a file does.
  expect(tree.onSelect).not.toHaveBeenCalled()
  await act(async () => tree.item('a.ts').click())
  expect(tree.onSelect).toHaveBeenCalledWith(files[0])
})

it('puts the tab stop on the file whose diff is open', async () => {
  const tree = await mount(fileId(files[1]!))
  expect(tree.item('b.ts').getAttribute('aria-selected')).toBe('true')
  expect(tree.item('a.ts').getAttribute('aria-selected')).toBe('false')
  expect(tree.stops()).toEqual(['b.ts', '撤销 src/b.ts'])
})

it('draws a far row before it moves focus there in a long tree', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const many = Array.from({ length: 450 }, (_, index) => file(`f${String(index).padStart(3, '0')}.ts`))
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () =>
    root!.render(
      createElement(TreeRows, {
        files: many,
        selected: undefined,
        rootNames: new Map(),
        undoable: () => false,
        onSelect: () => {},
        onUndo: () => {},
      }),
    ),
  )
  const drawn = () => [...container!.querySelectorAll<HTMLElement>('[role="treeitem"]')].map(element => element.textContent)
  expect(drawn()).not.toContain('f449.ts')
  await act(async () => container!.querySelector<HTMLElement>('[tabindex="0"]')!.focus())
  await act(async () => {
    ;(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
  })
  expect(document.activeElement?.textContent).toBe('f449.ts')
  expect(drawn()).toContain('f449.ts')
})
