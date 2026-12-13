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
