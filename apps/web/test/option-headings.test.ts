// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { SessionConfigOption } from '@latch-code/protocol'
import { MoreMenu } from '../src/composer/Footer.tsx'
import { boardSources } from '../src/composer/ModelPanel.tsx'
import { headedRuns, itemHeading, pickerValues } from '../src/composer/modelReasoning.ts'

const item = (value: string, group?: string) => ({ value, label: value, ...(group ? { group } : {}) })

it('keeps the order given and a heading for each run, never moving a value to a heading seen before', () => {
  const runs = headedRuns([item('auto'), item('a1', 'A'), item('a2', 'A'), item('b1', 'B'), item('a3', 'A')])
  expect(runs.map(run => [run.label, run.options.map(option => option.value)])).toEqual([
    [undefined, ['auto']],
    ['A', ['a1', 'a2']],
    ['B', ['b1']],
    ['A', ['a3']],
  ])
  expect(new Set(runs.map(run => run.id)).size).toBe(4)
})

it('leaves a list without headings as it was', () => {
  const options = [item('a'), item('b')]
  expect(pickerValues(options)).toEqual({ options })
  expect(pickerValues([item('a'), item('b', 'B')])).toHaveProperty('groups')
})

it('shows hidden characters of a heading instead of obeying them', () => {
  expect(itemHeading({ group: 'A\u202Eb' }).group).not.toContain('\u202E')
})

it('divides a source of the model panel by the headings, and names the service before one in the gateway', () => {
  const options = [item('auto'), item('x1', 'Fast'), item('y1', 'Deep')]
  const [own, gateway] = boardSources([
    { id: '~own', label: 'Harness', options },
    { id: '~service-s', label: 'Service', gateway: { experimental: false }, options: options.slice(1) },
  ])
  expect(own!.items).toBeUndefined()
  expect(own!.groups!.map(group => [group.label, group.items.map(row => row.value)])).toEqual([
    ['Harness', ['auto']],
    ['Fast', ['x1']],
    ['Deep', ['y1']],
  ])
  expect(gateway!.groups!.map(group => group.label)).toEqual(['Service · Fast', 'Service · Deep'])
  // Folding is remembered by ID, so no two groups of the panel may share one.
  const ids = [...own!.groups!, ...gateway!.groups!].map(group => group.id)
  expect(new Set(ids).size).toBe(ids.length)
  const plain = boardSources([{ id: '~own', label: 'Harness', options: [item('a')] }])[0]!
  expect(plain.groups).toBeUndefined()
  expect(plain.items).toHaveLength(1)
})

it('lists the values in the more menu under their headings, and drops a heading whose values the search hides', async () => {
  // happy-dom has no popovers.
  Object.assign(HTMLElement.prototype, { showPopover() {}, hidePopover() {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const names = Array.from({ length: 10 }, (_, index) => `${index < 5 ? 'near' : 'far'}-${index}`)
  const option = (count: number): SessionConfigOption => ({
    id: 'place',
    name: 'Place',
    currentValue: names[0]!,
    options: names
      .slice(5 - count / 2, 5 + count / 2)
      .map(name => ({ value: name, name, group: name.startsWith('near') ? 'Near' : 'Far' })),
  })
  const headings = () => [...document.querySelectorAll('.ui-menu-section-label')].map(element => element.textContent)
  const press = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click())
  try {
    for (const count of [2, 10]) {
      await act(async () => root.render(createElement(MoreMenu, { key: count, options: [option(count)], onOption: () => {} })))
      await press('.composer-more > button')
      await press('.composer-more-body .ui-value-picker')
      expect(headings()).toEqual(['Near', 'Far'])
    }
    const search = document.querySelector<HTMLInputElement>('input[type="search"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'far-7')
      search.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(headings()).toEqual(['Far'])
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
