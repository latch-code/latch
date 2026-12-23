import { expect, it } from 'vitest'
import { RecentTexts } from '../src/recent-texts.ts'

it('keeps the texts used lately and drops the others once it holds its limit', () => {
  const texts = new RecentTexts(20)
  const [used, unused, large, ...more] = Array.from({ length: 8 }, () => ({}))
  texts.set(used!, 'used')
  texts.set(unused!, 'unused')
  texts.set(large!, 'x'.repeat(11))
  expect(texts.get(large!)).toBeUndefined()
  for (const key of more) {
    texts.set(key, 'more')
    expect(texts.get(used!)).toBe('used')
  }
  expect(texts.get(unused!)).toBeUndefined()
  expect(texts.get(more.at(-1)!)).toBe('more')
})
