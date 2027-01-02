// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DiffLines, DiffView, type DiffViewFile } from '../src/components/DiffView.tsx'
import { diffLines } from '../src/diff.ts'

const text = (name: string, count: number) => Array.from({ length: count }, (_, index) => `${name} ${index}`).join('\n') + '\n'
const created: DiffViewFile = { path: 'new.ts', newText: text('line', 3_000), previous: 'none' }
const rewritten: DiffViewFile = { path: 'all.ts', oldText: text('old', 1_500), newText: text('new', 1_500), previous: 'text' }

let host: HTMLElement
let root: ReturnType<typeof createRoot>
const all = (selector: string, within: ParentNode = host) => [...within.querySelectorAll<HTMLElement>(selector)]
const expand = () => act(async () => all('.diff-more')[0]!.click())

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

it('draws every row of a diff that is opened fully, in groups of 400 that name their height', async () => {
  await act(async () => root.render(createElement(DiffView, { diffs: [created], initiallyOpen: true })))
  // Until then it is short enough to be laid out whole.
  expect(all('[data-all]')).toHaveLength(0)
  await expand()
  const groups = all('.diff-table[data-all] .diff-group')
  expect(groups.map(group => all('.diff-line', group).length)).toEqual([400, 400, 400, 400, 400, 400, 400, 200])
  expect(groups.map(group => group.style.getPropertyValue('--diff-rows')).slice(-2)).toEqual(['400', '200'])
  expect(all('.diff-line').at(-1)!.textContent).toContain('line 2999')
})

it('keeps a removed line beside the one that replaced it in every group of a split', async () => {
  await act(async () => root.render(createElement(DiffView, { diffs: [rewritten], initiallyOpen: true, layout: 'split' })))
  await expand()
  const groups = all('.diff-group')
  expect(groups.map(group => all('.diff-side-row', group).length)).toEqual([800, 800, 800, 600])
  for (const group of groups) {
    const [before, after] = all('.diff-split-side', group).map(side => all('.diff-text', side).map(row => row.textContent.split(' ')[1]))
    expect(before).toEqual(after)
  }
})

it('keeps both editors on a replacement across a group boundary and layout changes', async () => {
  const diff = { ...rewritten, oldText: text('old', 401), newText: text('new', 401) }
  const view = diffLines(diff.oldText, diff.newText)
  const show = (layout: 'unified' | 'split') =>
    act(async () =>
      root.render(
        createElement(DiffLines, {
          diff,
          view,
          layout,
          annotation: line => (line.oldLine ?? line.newLine) === 401 && createElement('textarea'),
        }),
      ),
    )
  await show('unified')
  await expand()
  const [before, after] = all('textarea')
  expect(before).toBeDefined()
  expect(after).toBeDefined()
  await show('split')
  expect(all('.diff-group').map(group => group.style.getPropertyValue('--diff-rows'))).toEqual(['400', '1'])
  expect(all('textarea')[0]).toBe(before)
  expect(all('textarea')[1]).toBe(after)
  await show('unified')
  expect(all('textarea')[0]).toBe(before)
  expect(all('textarea')[1]).toBe(after)
})

it('pairs the full replacement when expanding from a search with a pending edit on another page', async () => {
  const diff = { ...rewritten, oldText: text('old', 401), newText: text('new', 401) }
  const view = diffLines(diff.oldText, diff.newText)
  const target = view.hunks[0].lines.find(line => line.newLine === 1)
  expect(target).toBeDefined()
  const render = (search: boolean) =>
    act(async () =>
      root.render(
        createElement(DiffLines, {
          diff,
          view,
          layout: 'split',
          findLine: search ? target : undefined,
          annotation: line => line === target && createElement('textarea'),
        }),
      ),
    )
  await render(true)
  const draft = all('textarea')[0]
  await act(async () => draft.focus())
  await render(false)
  await expand()
  const columns = all('.diff-split-side')
  const numbers = (side: number) => columns.filter((_, i) => i % 2 === side).flatMap(col => all('.diff-ln', col).map(n => n.textContent))
  expect(numbers(0)).toEqual(Array.from({ length: 401 }, (_, i) => String(i + 1)))
  expect(numbers(1)).toEqual(numbers(0))
  expect(all('textarea')[0]).toBe(draft)
})

it('keeps the comments being written, on the first lines and on a page a search opened, when the rest is opened', async () => {
  const view = diffLines(undefined, created.newText)
  const lines = view.hunks.flatMap(hunk => hunk.lines)
  const noted = new Set([lines[3], lines[2_500]])
  const show = (findLine?: (typeof lines)[number]) =>
    act(async () =>
      root.render(
        createElement(DiffLines, { diff: created, view, findLine, annotation: line => noted.has(line) && createElement('textarea') }),
      ),
    )
  await show(lines[2_500])
  const drafts = all('textarea') as HTMLTextAreaElement[]
  expect(drafts).toHaveLength(2)
  await act(async () => drafts[1]!.focus())
  drafts.forEach((draft, index) => (draft.value = `draft ${index}`))
  await show()
  await expand()
  expect(all('.diff-line')).toHaveLength(3_000)
  expect(all('textarea')).toEqual(drafts)
})
