// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { Term, TermText } from '../src/agents/Term.tsx'
import { setLocale } from '../src/core/i18n.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const TIP = /<span[^>]*role="tooltip"[^>]*><span>[^<]*<\/span><\/span>/gu
/** The words explained in a piece of markup, in order. */
const explained = (html: string) => [...html.matchAll(/data-term="([^"]+)"[^>]*>([^<]*)</gu)].map(match => [match[1], match[2]])
const plain = (html: string) => html.replace(TIP, '').replace(/<[^>]+>/gu, '')

afterEach(() => {
  setLocale('zh-CN')
  document.body.replaceChildren()
})

describe('a product word explained in place', () => {
  it('is the word itself, reachable by Tab, with one sentence as its tooltip', () => {
    const html = renderToStaticMarkup(createElement(Term, { id: 'worktree' }))
    expect(html).toMatch(
      /^<span class="agent-term" tabindex="0" data-term="worktree">工作树<\/span><span[^>]*role="tooltip"[^>]*><span>同一个仓库的另一份工作副本，在里面改不会动到你手上的文件。<\/span>/u,
    )
    expect(explained(renderToStaticMarkup(createElement(Term, { id: 'codeSession' })))).toEqual([['codeSession', '代码会话']])
    expect(explained(renderToStaticMarkup(createElement(Term, { id: 'handback' }, '交回这里')))).toEqual([['handback', '交回这里']])
    for (const id of ['codeSession', 'worktree', 'handback'] as const) {
      const tips = renderToStaticMarkup(createElement(Term, { id })).match(TIP) ?? []
      expect(tips).toHaveLength(1)
      // One sentence: a single full stop, at the end.
      expect(tips[0]!.match(/。/gu)).toHaveLength(1)
    }
  })

  it('describes the word to a screen reader through the tooltip', () => {
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    act(() => {
      root.render(createElement(Term, { id: 'handback' }))
    })
    const word = container.querySelector<HTMLElement>('[data-term="handback"]')!
    expect(word.tabIndex).toBe(0)
    const tip = document.getElementById(word.getAttribute('aria-describedby')!)
    expect(tip?.getAttribute('role')).toBe('tooltip')
    expect(tip?.textContent).toBe('活干完，结果回到派它的那个对话，等你看；默认带摘要和证据。')
    act(() => {
      root.unmount()
    })
  })

  it('explains the first mention of each word in a sentence and leaves the sentence as written', () => {
    const text = '它派出的代码会话做完会交回这里；项目支持时默认在工作树里做，交回后工作树还在。'
    const html = renderToStaticMarkup(createElement(TermText, { text }))
    expect(explained(html)).toEqual([
      ['codeSession', '代码会话'],
      ['handback', '交回'],
      ['worktree', '工作树'],
    ])
    expect(plain(html)).toBe(text)
  })

  it('explains only the words it is asked to, and nothing in a sentence without them', () => {
    const text = '代码会话默认在工作树里做。'
    expect(explained(renderToStaticMarkup(createElement(TermText, { text, terms: ['worktree'] })))).toEqual([['worktree', '工作树']])
    const none = renderToStaticMarkup(createElement(TermText, { text: '查资料，写成一页摘要。' }))
    expect(none).toBe('查资料，写成一页摘要。')
  })

  it('follows the language: English words, whatever their capitals', () => {
    setLocale('en')
    const text = 'Worktree by default. A code session will return here.'
    const html = renderToStaticMarkup(createElement(TermText, { text }))
    expect(explained(html)).toEqual([
      ['worktree', 'Worktree'],
      ['codeSession', 'code session'],
      ['handback', 'return'],
    ])
    expect(plain(html)).toBe(text)
    expect(html.match(TIP)?.join('')).not.toMatch(/\p{Script=Han}/u)
  })
})
