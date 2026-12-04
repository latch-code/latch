import { describe, expect, it } from 'vitest'
import { codeContextQuote } from '@latch-code/protocol'
import { lineExcerpt, textExcerpt } from '../src/conversation/codeSideSelection.ts'
import { holdsExcerpt, removeAgentAnswers } from '../src/core/sessionDrafts.ts'
import { quotedExcerpt } from '../src/composer/quotedExcerpt.ts'

describe('Code side question excerpts', () => {
  it('captures the selected occurrence, in UTF-16 units', () => {
    const text = '🔎 retry\nretry'
    expect(textExcerpt(text, text, 'retry', 9)).toEqual({ start: 9, end: 14, text: 'retry' })
    expect(textExcerpt(text, 'retry twice', 'retry', 0)).toBeUndefined()
  })

  it('maps a unique visible excerpt back to the exact recorded source', () => {
    const text = 'Please inspect **settings** first.'
    expect(textExcerpt(text, 'Please inspect settings first.', 'settings', 15)).toEqual({
      start: 17,
      end: 25,
      text: 'settings',
    })
    expect(textExcerpt(text, 'Please inspect settings first.', 'inspect settings', 7)).toBeUndefined()
  })

  it('does not borrow a literal match from a later occurrence or link destination', () => {
    const raw = 'foo**bar** · foobar'
    const shown = 'foobar · foobar'
    expect(textExcerpt(raw, shown, 'foobar', 0)).toBeUndefined()
    expect(textExcerpt(raw, shown, 'foobar', 9)).toEqual({ start: 13, end: 19, text: 'foobar' })
    expect(textExcerpt('[foo**bar**](https://example.com/foobar)', 'foobar', 'foobar', 0)).toBeUndefined()
  })

  it('captures the selected diff lines including spaces and CRLF separators', () => {
    expect(lineExcerpt(['a\r', '  b\r', 'c', ''], 1, 2)).toEqual({ start: 3, end: 9, text: '  b\r\nc' })
    expect(lineExcerpt(['a', 'b'], 1, 2)).toBeUndefined()
  })

  it('marks an Agent answer as private when it is appended to a normal Code draft', () => {
    const draft = 'Keep this draft'
    const reply = quotedExcerpt('agent', 'See the selected log.\n\nTry again.')
    expect(holdsExcerpt(draft + '\n\n' + reply)).toBe(true)
    expect(removeAgentAnswers(draft + '\n\n' + reply)).toBe(draft)
    expect(removeAgentAnswers(reply)).toBe('')
    expect(removeAgentAnswers(draft + '\n\n' + reply + '\n\nContinue here.')).toBe(draft + '\n\nContinue here.')
    expect(holdsExcerpt('Keep this draft\n\n' + quotedExcerpt('side', 'An unrelated side answer.'))).toBe(false)
  })

  it.each(['zh', 'en'] as const)('clears a Code excerpt after a scope downgrade even if its quote formatting was edited (%s)', language => {
    const text = `Keep this draft\n\n${codeContextQuote('selected evidence', language).replace('> ', '')}`
    expect(holdsExcerpt(text)).toBe(true)
    expect(removeAgentAnswers(text)).toBe('Keep this draft')
  })
})
