import { expect, it } from 'vitest'
import { configFromOptions } from '../src/mapping.ts'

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
