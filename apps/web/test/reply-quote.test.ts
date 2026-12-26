// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageContent } from '../src/MessageContent.tsx'
import { UserText } from '../src/components/MentionedText.tsx'
import { ReplyQuoteSource } from '../src/conversation/ReplyQuoteControl.tsx'
import { locateQuoteRange, writeReplyQuote, type ReplyQuote } from '../src/conversation/replyQuote.ts'

describe('sent reply quotes', () => {
  const quote: ReplyQuote = { sessionId: 'ses-1', messageId: 'msg-1', offset: 4, text: '第一行\n第二行' }

  it('renders same-session quotes as a directly clickable button without extra button copy', () => {
    const html = renderToStaticMarkup(
      createElement(
        ReplyQuoteSource.Provider,
        { value: { id: 'ses-1', open: vi.fn() } },
        createElement(UserText, { text: `${writeReplyQuote(quote)}\n\n继续处理` }),
      ),
    )
    expect(html).toContain('<button type="button" class="user-reply-quote" data-followed="" aria-label="查看引用原文：第一行 第二行">')
    expect(html).toContain('<span class="user-reply-quote-text">第一行\n第二行</span>')
    expect(html).toContain('class="user-reply-quote-jump"')
    // No separate visible button label inside the bubble; the tooltip popover carries the hint.
    expect(html.split('</button>')[0]).not.toContain('>查看引用原文<')
    expect(html).toMatch(/<\/span>继续处理$/u)
  })

  it('renders cross-session quotes as plain non-interactive spans and does not duplicate unplaced file refs', () => {
    const html = renderToStaticMarkup(
      createElement(
        ReplyQuoteSource.Provider,
        { value: { id: 'ses-other', open: vi.fn() } },
        createElement(UserText, {
          text: `前文\n\n${writeReplyQuote(quote)}\n\n后文`,
          refs: [{ root: 'default', path: 'src/app.ts' }],
        }),
      ),
    )
    expect(html).toContain('<span class="user-reply-quote" data-preceded="" data-followed="">')
    expect(html).not.toContain('class="user-reply-quote" data-preceded="" data-followed="" aria-label=')
    expect(html).not.toContain('<button type="button" class="user-reply-quote"')
    expect(html.match(/data-file-chip=""/gu)).toHaveLength(1)
  })

  it('stacks consecutive quotes cleanly without trailing margin on a standalone quote', () => {
    const solo = renderToStaticMarkup(createElement(UserText, { text: `${writeReplyQuote(quote)}\n\n` }))
    expect(solo).toBe('<span class="user-reply-quote"><span class="user-reply-quote-text">第一行\n第二行</span></span>')
    const second: ReplyQuote = { sessionId: 'ses-1', messageId: 'msg-2', offset: 0, text: '第二段' }
    const stacked = renderToStaticMarkup(createElement(UserText, { text: `${writeReplyQuote(quote)}\n\n${writeReplyQuote(second)}` }))
    expect(stacked).toBe(
      '<span class="user-reply-quote" data-followed=""><span class="user-reply-quote-text">第一行\n第二行</span></span>'
        + '<span class="user-reply-quote"><span class="user-reply-quote-text">第二段</span></span>',
    )
  })
})

describe('locateQuoteRange', () => {
  it('matches exact offset, unique shifted text, multi-paragraph blocks, and text after code headers', () => {
    const el = document.createElement('div')
    el.innerHTML =
      '<p>Intro <strong>bold</strong> end.</p><div class="message-code"><div class="message-code-head">ts<button type="button">复制</button></div><pre><code>const n = 1</code></pre></div><p>Second paragraph.</p>'

    const exact = locateQuoteRange(el, { offset: 6, text: 'bold end.' })
    expect(exact?.toString()).toBe('bold end.')

    const shifted = locateQuoteRange(el, { offset: 999, text: 'Second paragraph.' })
    expect(shifted?.toString()).toBe('Second paragraph.')

    const acrossBlocks = locateQuoteRange(el, { offset: 0, text: 'const n = 1\n\nSecond paragraph.' })
    expect(acrossBlocks?.startContainer.textContent).toBe('const n = 1')
    expect(acrossBlocks?.endContainer.textContent).toBe('Second paragraph.')
  })

  it('does not highlight a different occurrence when old bracket markers disappear', () => {
    const el = document.createElement('div')
    const render = (text: string) => {
      el.innerHTML = renderToStaticMarkup(createElement(MessageContent, { text }))
    }
    const old = { offset: 11, text: '后' }
    render('😀前**词（注）**后123后')
    expect(locateQuoteRange(el, old)).toBeUndefined()
    expect(locateQuoteRange(el, { offset: 7, text: '后' })?.startOffset).toBe(0)
    render('😀前**词（注）**后123尾')
    expect(locateQuoteRange(el, old)?.toString()).toBe('后')
    render('😀前**词（注）**；后123后')
    expect(locateQuoteRange(el, { offset: 12, text: '后' })?.startOffset).toBe(5)
  })

  it('rejects a legacy offset even when adjacent emphasis changed which stars were paired', () => {
    const el = document.createElement('div')
    el.innerHTML = renderToStaticMarkup(createElement(MessageContent, { text: '前**（说明）**后**甲**后' }))
    expect(el.textContent).toBe('前（说明）后甲后')
    expect(locateQuoteRange(el, { offset: 7, text: '后' })).toBeUndefined()
    expect(locateQuoteRange(el, { offset: 5, text: '后' })?.toString()).toBe('后')
    el.innerHTML = renderToStaticMarkup(createElement(MessageContent, { text: '前***（说明）***后12345后' }))
    expect(locateQuoteRange(el, { offset: 11, text: '后' })).toBeUndefined()
  })

  it('keeps exact repeats before a changed boundary or after literal and ordinary emphasis', () => {
    const el = document.createElement('div')
    el.innerHTML = '<p><code>（例）</code><strong>甲</strong>后乙后<strong>（说明）</strong>丙</p>'
    expect(locateQuoteRange(el, { offset: 6, text: '后' })?.startOffset).toBe(2)
  })

  it('never marks changed or ambiguous text when offset no longer matches', () => {
    const el = document.createElement('div')
    el.innerHTML = '<p>Repeat phrase.</p><p>Repeat phrase.</p>'

    expect(locateQuoteRange(el, { offset: 999, text: 'Repeat phrase.' })).toBeUndefined()
    expect(locateQuoteRange(el, { offset: 0, text: 'Changed phrase.' })).toBeUndefined()

    const exactSecond = locateQuoteRange(el, { offset: 'Repeat phrase.'.length, text: 'Repeat phrase.' })
    expect(exactSecond?.toString()).toBe('Repeat phrase.')
  })
})
