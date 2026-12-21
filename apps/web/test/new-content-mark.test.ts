import { expect, it } from 'vitest'
import { NewContentMark } from '../src/core/useReadingPosition.ts'

function marker() {
  return { mark: new NewContentMark() }
}

it('marks what came while the page was away and lands a following reader at it', () => {
  const { mark } = marker()
  expect(mark.update('s', ['a', 'b'], true, true)).toBeNull()
  // Away (hidden or disconnected): the end is not seen, whatever arrives.
  expect(mark.update('s', ['a', 'b', 'c', 'd'], false, true)).toBeNull()
  expect(mark.messageId).toBeNull()
  // Back while following: the divider sits above c, and the reader lands there.
  expect(mark.update('s', ['a', 'b', 'c', 'd'], true, true)).toBe('c')
  expect(mark.messageId).toBe('c')
  // Landing put them in read mode: nothing more to land, the mark stays until passed or sent.
  expect(mark.update('s', ['a', 'b', 'c', 'd', 'e'], true, false)).toBeNull()
  expect(mark.messageId).toBe('c')
})

it('keeps a reader who was not following where they are, and marks nothing when nothing came', () => {
  const { mark } = marker()
  mark.update('s', ['a', 'b'], true, true)
  mark.update('s', ['a', 'b'], false, false)
  expect(mark.update('s', ['a', 'b', 'c'], true, false)).toBeNull()
  expect(mark.messageId).toBe('c')
  mark.clear()
  mark.update('s', ['a', 'b', 'c'], true, true)
  mark.update('s', ['a', 'b', 'c'], false, true)
  expect(mark.update('s', ['a', 'b', 'c'], true, true)).toBeNull()
  expect(mark.messageId).toBeNull()
})

it('decides once, when the reader comes back, so rows that come later are simply followed', () => {
  const { mark } = marker()
  mark.update('s', ['a'], true, true)
  mark.update('s', ['a'], false, true)
  // Back with nothing new held: no mark, and what comes next is followed as before, not marked.
  expect(mark.update('s', ['a'], true, true)).toBeNull()
  expect(mark.update('s', ['a', 'b'], true, true)).toBeNull()
  expect(mark.messageId).toBeNull()
})

it('marks a session opened again, per session, and nothing when the row last seen is gone', () => {
  const { mark } = marker()
  mark.update('one', ['a'], true, true)
  mark.update('two', ['x'], true, true)
  expect(mark.update('one', ['a', 'b'], true, true)).toBe('b')
  // Another session's mark does not follow the reader there.
  expect(mark.update('two', ['x'], true, true)).toBeNull()
  expect(mark.messageId).toBeNull()
  // The record was read anew without the row last seen: nothing can be told.
  mark.update('two', ['x'], false, true)
  expect(mark.update('two', ['y', 'z'], true, true)).toBeNull()
  expect(mark.messageId).toBeNull()
})
