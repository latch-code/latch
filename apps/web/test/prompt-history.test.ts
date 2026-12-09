import { describe, expect, it } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { promptStep, promptWalkAfterOlder, sentPrompts, type PromptWalk } from '../src/composer/promptHistory.ts'

const user = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, role: 'user', text, ...extra })

describe('sentPrompts', () => {
  it('keeps the person’s own words of each sent prompt, oldest first, once for a repeat in a row', () => {
    const messages: Message[] = [
      user('1', 'first'),
      { id: 'a', role: 'assistant', text: 'reply' },
      { id: 't', role: 'tool', text: 'output' },
      user('2', 'first'),
      user('3', 'RECORD' + 'second', { accountSeed: { from: 'other', prefixLength: 6 } }),
      user('4', '   '),
      user('5', 'third\nline two', { steered: true }),
      user('6', 'first'),
    ]
    expect(sentPrompts(messages)).toEqual(['first', 'second', 'third\nline two', 'first'])
  })
})

describe('promptStep', () => {
  const prompts = ['one', 'two', 'three']
  const walk = (steps: Array<-1 | 1>, from = '') => {
    let draft = from
    let state: PromptWalk | null = null
    const seen: Array<string | undefined> = []
    for (const direction of steps) {
      const step = promptStep(prompts, state, draft, direction)
      seen.push(step?.draft)
      if (step) {
        draft = step.draft
        state = step.walk
      }
    }
    return seen
  }

  it('walks back through every prompt with ↑ and forward with ↓ to the empty input it began from', () => {
    expect(walk([-1, -1, -1, -1, 1, 1, 1, 1])).toEqual(['three', 'two', 'one', undefined, 'two', 'three', '', undefined])
  })

  it('begins only from an empty input and ends at an edit', () => {
    expect(promptStep(prompts, null, 'typed', -1)).toBeUndefined()
    expect(promptStep(prompts, null, '', 1)).toBeUndefined()
    expect(promptStep([], null, '', -1)).toBeUndefined()
    const first = promptStep(prompts, null, '', -1)!
    expect(promptStep(prompts, first.walk, 'three!', -1)).toBeUndefined()
    // The list changed under the walk (another session, or a turn sent elsewhere): the text is the person's to edit.
    expect(promptStep(['other', 'three'], { index: 2, text: 'three' }, 'three', -1)).toBeUndefined()
  })
})

describe('promptWalkAfterOlder', () => {
  it('keeps the walk on the same prompt once older prompts go in front, so ↑ walks on into them', () => {
    const before = ['seven', 'eight']
    const after = ['five', 'six', ...before]
    const walk = promptWalkAfterOlder(after, { index: 0, text: 'seven' }, before.length)
    expect(walk).toEqual({ index: 2, text: 'seven' })
    expect(promptStep(after, walk, 'seven', -1)?.draft).toBe('six')
  })

  it('lands on the older copy of a prompt repeated across the join, which counts once', () => {
    const after = sentPrompts([user('1', 'five'), user('2', 'six'), user('3', 'six'), user('4', 'seven')])
    expect(after).toEqual(['five', 'six', 'seven'])
    const walk = promptWalkAfterOlder(after, { index: 0, text: 'six' }, 2)
    expect(walk).toEqual({ index: 1, text: 'six' })
    expect(promptStep(after, walk, 'six', -1)?.draft).toBe('five')
  })

  it('starts from the newest prompt when the walk had not started', () => {
    expect(promptStep(['one'], promptWalkAfterOlder(['one'], null, 0), '', -1)?.draft).toBe('one')
  })
})
