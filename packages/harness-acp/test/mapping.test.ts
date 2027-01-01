import { expect, it } from 'vitest'
import { configFromOptions, toolDetail } from '../src/mapping.ts'

const value = (id: string) => ({ value: id, name: id.toUpperCase() })
const model = (options: unknown[], currentValue: string) => ({ id: 'model', name: 'Model', type: 'select', currentValue, options })

it('keeps the heading a value is listed under, with the values of one heading together', () => {
  const [option] = configFromOptions([
    model(
      [
        { group: 'fast', name: 'Fast', options: [value('a')] },
        { group: 'deep', name: 'Deep', options: [value('b')] },
        { group: 'fast-too', name: 'Fast', options: [value('c')] },
      ],
      'b',
    ),
  ])
  expect(option!.options).toEqual([
    { value: 'a', name: 'A', group: 'Fast' },
    { value: 'c', name: 'C', group: 'Fast' },
    { value: 'b', name: 'B', group: 'Deep' },
  ])
  expect(configFromOptions([model([value('a')], 'a')])[0]!.options).toEqual([{ value: 'a', name: 'A' }])
})

it('puts a current value from beyond the page under its own heading', () => {
  const many = Array.from({ length: 400 }, (_, index) => value(`v${index}`))
  const groups = [
    { group: 'one', name: 'One', options: many.slice(0, 200) },
    { group: 'two', name: 'Two', options: [...many.slice(200), ...many.map(item => value(`x${item.value}`))] },
    { group: 'three', name: 'One', options: [value('last')] },
  ]
  const { options } = configFromOptions([model(groups, 'last')])[0]!
  expect(options).toHaveLength(500)
  expect(options[200]).toEqual({ value: 'last', name: 'LAST', group: 'One' })
  expect(options.slice(201).every(item => item.group === 'Two')).toBe(true)
})

it('reads a file address of this computer as its path, in changes and in locations, and leaves every other as it came', () => {
  const shown = (path: string) => {
    const { diffs, locations } = toolDetail({
      id: 'tool:1:a',
      awaiting: 0,
      content: [{ type: 'diff', path, newText: 'x' }],
      locations: [{ path }, { path, line: 3 }],
    })
    return [diffs![0]!.path, ...locations!]
  }
  for (const address of ['file:///work/my%20notes/%E8%AE%A1%E5%88%92.md', 'file://localhost/work/my notes/计划.md'])
    expect(shown(address)).toEqual(['/work/my notes/计划.md', '/work/my notes/计划.md', '/work/my notes/计划.md:3'])
  // Out of the folder before the check that follows, not after it.
  expect(shown('file:///work/../etc/hosts')[0]).toBe('/etc/hosts')
  for (const other of [
    '/work/a.ts',
    'src/file:/a.ts',
    'file://host/work/a.ts',
    'file:///work/a%2Fb',
    'file:///work/a%00',
    'file:///a#b.ts',
    'https://x/a',
  ])
    expect(shown(other)).toEqual([other, other, `${other}:3`])
})
