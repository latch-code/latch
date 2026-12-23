import { expect, it } from 'vitest'
import { deepFreeze, frozenRows, isFrozenRows } from '@latch-code/core/node-kit'

const row = (id: number) => ({ id, nested: { values: [{ text: `row ${id}` }] } })

it('freezes rows throughout and shares them, leaving the array it was given as it was', () => {
  const rows = [row(0), row(1)]
  const frozen = frozenRows(rows)
  expect(frozen).not.toBe(rows)
  frozen.forEach((item, index) => expect(item).toBe(rows[index]))
  expect(() => (frozen[1]!.nested.values[0]!.text = 'changed')).toThrow(TypeError)
  rows.push(row(2))
  expect(frozen).toHaveLength(2)
  expect(isFrozenRows(frozen)).toBe(true)
  // An array someone froze themselves says nothing about its rows.
  expect(isFrozenRows(Object.freeze([row(3)]))).toBe(false)
})

it('returns the earlier array while no row differs, and looks only at the rows that do', () => {
  const rows = [row(0), row(1), row(2)]
  const first = frozenRows(rows)
  expect(frozenRows(rows, first)).toBe(first)
  rows[1] = row(1)
  const second = frozenRows(rows, first)
  expect(second).not.toBe(first)
  expect(Object.isFrozen(second[1]!.nested.values[0])).toBe(true)
  expect(second[0]).toBe(first[0])
  // `earlier` counts only when it was made here: a mutable row in any other array is still frozen.
  const others = [row(4)]
  expect(Object.isFrozen(frozenRows(others, others)[0]!.nested)).toBe(true)
})

it('freezes a graph far deeper than the stack', () => {
  let value: Record<string, unknown> = {}
  const root = value
  for (let depth = 0; depth < 50_000; depth++) value = value.next = {}
  deepFreeze(root)
  expect(Object.isFrozen(value)).toBe(true)
})
