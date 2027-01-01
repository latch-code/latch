import { afterEach, expect, it, vi } from 'vitest'
import { LeftCommands } from '../src/wires/codex-background.ts'

afterEach(() => void vi.useRealTimers())

it('keeps the process for a command in the background for seven days at most', () => {
  vi.useFakeTimers()
  const left = new LeftCommands(
    async () => ({ data: [] }),
    () => {},
  )
  left.keep([['key', { thread: 'thread', itemId: 'item', processId: '1', command: 'x' }]])
  vi.advanceTimersByTime(6 * 24 * 60 * 60_000)
  expect(left.working).toBe(true)
  vi.advanceTimersByTime(25 * 60 * 60_000)
  expect(left.working).toBe(false)
  expect(left.has('key')).toBe(true)
})

it('lets go of what is no longer listed, and of nothing where Codex does not answer', async () => {
  let answer: () => unknown = () => ({ data: [{ itemId: 'a', processId: '1' }], nextCursor: null })
  const left = new LeftCommands(
    async () => answer(),
    () => {},
  )
  const command = { thread: 'thread', command: 'x' }
  left.keep([
    ['a', { ...command, itemId: 'a', processId: '1' }],
    ['b', { ...command, itemId: 'b', processId: '2' }],
  ])
  await left.recheck(50)
  expect([left.has('a'), left.has('b')]).toEqual([true, false])
  answer = () => {
    throw new Error('thread not found')
  }
  await left.recheck(50)
  expect(left.has('a')).toBe(true)
})
