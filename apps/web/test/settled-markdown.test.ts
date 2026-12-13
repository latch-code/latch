// @vitest-environment happy-dom
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createSettledDrawings, MessageContent, ReasoningContent } from '../src/MessageContent.tsx'
import { observeSize } from '../src/hooks/sharedResize.ts'

const parses = vi.hoisted(() => ({ count: 0 }))
vi.mock('react-markdown', async original => {
  const module = await original<typeof import('react-markdown')>()
  return {
    ...module,
    default: (options: Parameters<typeof module.default>[0]) => {
      parses.count++
      return module.default(options)
    },
  }
})

const counted = (draw: () => string) => {
  parses.count = 0
  const html = draw()
  return { html, parses: parses.count }
}
const reply = (text: string, extra: object = {}) => renderToStaticMarkup(createElement(MessageContent, { text, ...extra }))
const long = (index: number) => `长回复 ${index} ${'内容 '.repeat(8_000)}`
const sized = (target: Element): ResizeObserverEntry => ({
  target,
  contentRect: new DOMRectReadOnly(),
  borderBoxSize: [],
  contentBoxSize: [],
  devicePixelContentBoxSize: [],
})

describe('settled Markdown', () => {
  it('is parsed once for every row that draws the same settled reply or reasoning', () => {
    const text = '## 改动\n\n- 改了 `a.ts`\n- 见 [文档](https://example.com)'
    const first = counted(() => reply(text))
    expect(first.parses).toBe(1)
    expect(counted(() => reply(text))).toEqual({ html: first.html, parses: 0 })
    // Still arriving, it is drawn each time.
    expect(counted(() => reply(text, { streaming: true })).parses).toBeGreaterThan(0)
    expect(counted(() => reply(text, { streaming: true })).parses).toBeGreaterThan(0)
    const thought = '先看 **入口**，再看 `render`。'
    expect(counted(() => renderToStaticMarkup(createElement(ReasoningContent, { text: thought }))).parses).toBe(1)
    expect(counted(() => renderToStaticMarkup(createElement(ReasoningContent, { text: thought }))).parses).toBe(0)
  })

  it('is parsed for each row when its elements belong to that row: footnotes, or its own way to open files', () => {
    const footnoted = '见脚注[^1]。\n\n[^1]: 出处'
    expect(counted(() => reply(footnoted)).parses).toBe(1)
    expect(counted(() => reply(footnoted)).parses).toBe(1)
    const linked = '打开 [入口](src/app.ts)'
    expect(counted(() => reply(linked, { onOpenFile: () => {} })).parses).toBe(1)
    expect(counted(() => reply(linked, { onOpenFile: () => {} })).parses).toBe(1)
  })

  it('keeps replies up to about 8 MB of drawings, dropping the one drawn longest ago', () => {
    const oldest = '最早的一条回复'
    reply(oldest)
    // Short replies are many before they come near the budget.
    for (let index = 0; index < 400; index++) reply(`第 ${index} 条回复`)
    expect(counted(() => reply('第 399 条回复')).parses).toBe(0)
    expect(counted(() => reply(oldest)).parses).toBe(0)
    // Long ones (about 2.4 MB each by the estimate) push the oldest out.
    for (let index = 0; index < 9; index++) reply(long(index))
    expect(counted(() => reply(long(8))).parses).toBe(0)
    expect(counted(() => reply(long(0))).parses).toBe(1)
    expect(counted(() => reply('第 0 条回复')).parses).toBe(1)
    // A reply too long to keep is drawn each time.
    const huge = `超长回复 ${'内容 '.repeat(20_000)}`
    reply(huge)
    expect(counted(() => reply(huge)).parses).toBe(1)
  })

  it('bounds its drawings by their estimated bytes, and reading one keeps it', () => {
    const cache = createSettledDrawings({ maxBytes: 1000, maxEntryBytes: 500, bytesPerChar: 10 })
    let draws = 0
    const draw = (key: string) =>
      cache.draw(key, () => {
        draws++
        return key
      })
    for (const key of ['a'.repeat(30), 'b'.repeat(30), 'c'.repeat(30)]) draw(key)
    expect(cache.stats()).toEqual({ entries: 3, bytes: 900 })
    draw('a'.repeat(30))
    expect(draws).toBe(3)
    // Over the budget: the one read longest ago (b) goes, not the one just read (a).
    draw('d'.repeat(20))
    expect(cache.stats()).toEqual({ entries: 3, bytes: 800 })
    draw('a'.repeat(30))
    expect(draws).toBe(4)
    draw('b'.repeat(30))
    expect(draws).toBe(5)
    // Over the entry limit: drawn, never kept.
    expect(draw('e'.repeat(60))).toBe('e'.repeat(60))
    draw('e'.repeat(60))
    expect(draws).toBe(7)
    expect(cache.stats().bytes).toBeLessThanOrEqual(1000)
  })
})

class FakeObserver implements ResizeObserver {
  static made: FakeObserver[] = []
  observed: Element[] = []
  unobserved: Element[] = []
  constructor(public callback: ResizeObserverCallback) {
    FakeObserver.made.push(this)
  }
  observe(element: Element) {
    this.observed.push(element)
  }
  unobserve(element: Element) {
    this.unobserved.push(element)
  }
  disconnect() {}
}

describe('observeSize', () => {
  it('watches every element through one observer and stops watching an element with its last listener', () => {
    vi.stubGlobal('ResizeObserver', FakeObserver)
    try {
      const [a, b] = [document.createElement('div'), document.createElement('div')]
      const heard: string[] = []
      const stopA = observeSize(a, () => heard.push('a'))
      const stopA2 = observeSize(a, () => heard.push('a2'))
      const stopB = observeSize(b, () => heard.push('b'))
      const { made } = FakeObserver
      expect(made).toHaveLength(1)
      const [observer] = made
      expect(observer.observed).toEqual([a, b])
      observer.callback([sized(b), sized(a)], observer)
      expect(heard).toEqual(['b', 'a', 'a2'])
      stopA()
      expect(observer.unobserved).toEqual([])
      stopA2()
      stopA2()
      expect(observer.unobserved).toEqual([a])
      stopB()
      expect(observer.unobserved).toEqual([a, b])
      expect(made).toHaveLength(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
