// @vitest-environment happy-dom
import { act, createElement, Fragment, useLayoutEffect, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import remarkMath from 'remark-math'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderMarkdown, MessageContent, renderReasoning, renderReplyMarkdown, replyComponents } from '../src/MessageContent.tsx'
import { plainBlock } from '../src/markdown/plainBlocks.ts'
import { closeInline } from '../src/markdown/closeInline.ts'
import { gfm } from '../src/markdown/gfm.ts'
import { blockSource, definitionContext, splitStreamBlocks, streamSource, type StreamBlock } from '../src/markdown/streamBlocks.ts'
import { createStreamingMarkdown, useStreamingMarkdown, WHOLE_PARSE_INTERVAL_MS } from '../src/markdown/renderBlocks.tsx'
import { changeSummary, replies } from './stream-replies.ts'
import { LinkDeliveryKey } from '../src/components/MessageLink.tsx'
import { bindSessionCacheAuthority, workbenchDeliveryCache } from '../src/core/sessionCache.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// Happy DOM has no top layer. The browser suite verifies positioning and actual popover visibility.
if (!('showPopover' in HTMLElement.prototype)) Object.assign(HTMLElement.prototype, { showPopover: vi.fn(), hidePopover: vi.fn() })

const markdown = (source: string) => renderMarkdown({ children: source, remarkPlugins: [gfm, remarkMath], skipHtml: true })
const html = (source: string) => renderToStaticMarkup(markdown(source))
/**
 * The blocks drawn one by one as the streaming renderer draws them: with the document's definitions before a block that
 * may refer to one. Undefined where the renderer parses the whole instead: a block of definitions that draws anything.
 */
function drawSplit(blocks: StreamBlock[], draw: (source: string) => string): string | undefined {
  const context = definitionContext(blocks)
  const parts: string[] = []
  for (const block of blocks) {
    const drawn = draw(blockSource(block, block.text, context))
    if (block.definitions && drawn) return undefined
    if (drawn) parts.push(drawn)
  }
  return parts.join('\n')
}
const samples = [
  '普通中文',
  '第一段\n\n第二段',
  '上文\n\u3000\n下文',
  'a\n\u00a0\nb',
  '~~~ts\nx\n~~~\u3000\n\nstill code\n~~~\n\nend',
  '~~~ts\nx\n    ~~~\n\nstill code\n~~~\n\nend',
  '~~~ts\nx\n\t~~~\n\nstill code\n~~~\n\nend',
  '~~~ts\nx\n   ~~~\t\n\noutside\n\nend',
  '~~~ts\nx\n\t\n\nstill code\n~~~\n\nend',
  '甲\n \t \n乙',
  'a\n\nb\n\nc',
  '# 标题\n\n正文',
  '标题\n===\n\n正文',
  '标题\n---\n\n正文',
  '*斜体*',
  '**粗体**',
  '***粗斜体***',
  '_斜体_',
  '__粗体__',
  '~~删除~~',
  'a **b *c* d** e',
  '*a **b** c*',
  'a_b_c',
  'a*b*c',
  '\\*原样\\*',
  '`inline`\n\n正文',
  '``a ` b``',
  '```ts\na()\n```\n\n正文',
  '~~~ts\na()\n~~~\n\n正文',
  '````md\n```ts\na\n```\n````\n\n正文',
  '```\n\n段落\n\n```\n\n后文',
  '- a\n- b\n\n后文',
  '- a\n\n- b\n\n后文',
  '前文\n\n- a\n\n- b\n\n后文',
  'Prose\n\n    code\n\n    more\n\nNext',
  '按步骤\n\n1. first\n\n   nested\n2. next',
  'A list starts here\n- a\n\n- b',
  'From [text][id]\n\n- first\n\n[id]: /a',
  '1. a\n2. b\n\n后文',
  '1. a\n\n2. b',
  '- a\n  - b\n\n后文',
  '- a\n\n  b\n\n后文',
  '- a\n\n  ```ts\n  x\n  ```\n\n后文',
  '- a\n\n    ```ts\n    x\n    ```\n\n后文',
  '- a\n\n    code\n\n后文',
  '    code\n\n    more\n\n后文',
  '> a\n>\n> b\n\n后文',
  '> a\n\nlazy',
  '- > a\n  > b\n\n后文',
  '1. > a\n\n   > b',
  '| a | b |\n| --- | --- |\n| x | y |\n\n后文',
  'a | b\n--- | ---\nx | y\n\n后文',
  '| a |\n| --- |\n| `x|y` |',
  '- [x] done\n- [ ] next\n\n后文',
  '---\n\n正文',
  '***\n\n正文',
  '[链接](https://example.com)\n\n正文',
  '[a][b]\n\n[b]: https://example.com',
  '[a][long\nname]\n\n[long\nname]: /url',
  '![图](./file.png)\n\n正文',
  '<https://example.com>\n\n正文',
  'mail@example.com\n\n正文',
  'a[^1]\n\n[^1]: note',
  '<div>\n\ntext\n\n</div>',
  '<!-- a\n\nb -->',
  '<details>\n\ntext\n\n</details>',
  'a\r\n\r\nb',
  '\uFEFF# heading\n\ntext',
  '$x$\n\n正文',
  'costs $5, use `Map<K,V>`\n\n后文',
  'a $b `<c>`\nd `<e>`\n\n后文',
  'a $b\nc$ `<d>` e\n\n后文',
  '$a `b$ <i>x</i> c`\n\n后文',
  '$$\nx\n$$\n\n正文',
  '\\[x\\]\n\n正文',
  ':::note\n\n正文\n\n:::',
  'a  \nb\n\n后文',
  'a\\\nb\n\n后文',
  '中文😀\n\n**重点**\n\n尾部',
  '*a\n\nb*',
  '**a\n\nb**',
  '``a\n\nb``',
  '[a](url\n\nrest)',
  '前文\n\n```svg\n<svg viewBox="0 0 10 10">\n\n<rect width="4" height="4"/>\n</svg>\n```\n\n后文',
  '```svg\n<svg/>\n```\n\n<div>原样</div>\n\n后文',
  '~~~svg\n<svg/>\n~~~\n\n<br>\n\n后文',
  '```a`b\n<div>\n\ntext',
  '- a\n\n  ```svg\n  <svg/>\n  ```\n\n后文',
  'text <b>bold</b> end\n\n后文',
  'a <br> b\n\nc <br/> d',
  'a <span\ntitle="x">b</span>\n\n后文',
  'a <!-- c\n\nd --> e',
  'x <a href="u">\n\ny</a>',
  '- a <b>x</b>\n\n- b',
  '> q <i>x</i>\n\n后文',
  '| a | <b>b</b> |\n| --- | --- |\n| <br> | y |\n\n后文',
  'a `b <c` d <e>\n\nf',
  'text\n<b>x</b>\n\n后文',
  'a <?php x\n\n?> b',
  'a <![CDATA[ x\n\n]]> b',
  '[a][b] and [c]\n\n[b]: https://example.com\n\n[c]: /c "t"\n\nmore [b]',
  '[x]\n\n- [x] item\n\n[x]: /x\n[y]: /y\n\n[y]',
  '[a]: /first\n\n[a]: /second\n\n[a]',
  '[a]: /u\ntext after\n\n[a]',
  '[a]: /u "unclosed\n\n[a]',
  '[a]:\n/u\n"title"\n\n[a]',
  '   [a]: /u\n\n[a]',
  '[a]\n\n```\n[a]: /code\n```\n\n[a]',
  '![i][p]\n\n[p]: ./p.png',
  'see [^1]\n\n[^1]: note\n\n后文',
  '$$\nx\n$$$\n\ny',
  '$$\nx\n $$\n\ny',
  '$$\nx\n$$ a\n\ny\n$$\n\nz',
  'text\n$$\nx\n$$\n\ny',
  'text\n$$\n\nx\n\n$$\n\nafter',
  '$$x\ny\n$$\n\nz',
  '$$$\nx\n$$\n\ny\n\n$$$\n\nz',
  '   $$\nx\n   $$\n\nafter',
  '    $$\nx\n\nafter',
  '$$ meta\nx\n$$\n\nafter',
  '$$ m$\nx\n$$\n\nafter',
  '$$\n\nx\n\n$$\n\ny',
  '$$x$$\n\ny',
  '- a\n\n  $$\n  x\n  $$\n\n后文',
  '- a\n$$\n\nx\n\n$$\n\nafter',
  '> a\n$$\nx\n$$\n\nafter',
  '```\n$$\n```\n\n$$\n```\n$$\n\n后文',
  ':::note\n\n**正文**\n\n:::',
]

describe('streaming Markdown blocks', () => {
  it.each(samples)('keeps the full parser result at every prefix of %j', source => {
    for (let end = 0; end <= source.length; end++) {
      const prefix = source.slice(0, end)
      const blocks = splitStreamBlocks(prefix)
      if (blocks === null) continue
      expect(blocks.map(block => block.text).join('')).toBe(prefix)
      const split = drawSplit(blocks, html)
      if (split === undefined) continue
      expect(split, `prefix ${end}: ${JSON.stringify(prefix)}`).toBe(html(prefix))
    }
  })

  it('reads CRLF, a lone CR and a leading byte order mark as the parser does', () => {
    for (const source of ['a\r\n\r\nb', '\uFEFF# heading\r\n\r\ntext', 'a\rb\r\r```\r\nx\r\n```\r\n\r\n后文 `<T>`']) {
      const blocks = splitStreamBlocks(streamSource(source))
      expect(blocks?.length, JSON.stringify(source)).toBeGreaterThan(1)
      const split = blocks!
        .map(block => html(block.text))
        .filter(Boolean)
        .join('\n')
      // The parser keeps a CR inside a paragraph's or a code block's text; nothing drawn differs.
      expect(split).toBe(html(source).replace(/\r\n?/gu, '\n'))
    }
    expect(streamSource('a\r\nb\rc\uFEFF')).toBe('a\nb\nc\uFEFF')
  })

  it('does not freeze a trailing blank line before its following block is known', () => {
    expect(splitStreamBlocks('- first\n\n')).toHaveLength(1)
    expect(splitStreamBlocks('- first\n\n- second')).toHaveLength(1)
    expect(splitStreamBlocks('Intro\n\n- first\n\n- second')?.map(block => block.text)).toEqual(['Intro\n\n', '- first\n\n- second'])
    expect(splitStreamBlocks('- first\n\nparagraph')).toHaveLength(2)
    expect(splitStreamBlocks('```\n\nparagraph')).toHaveLength(1)
  })

  it('memoizes a closed prefix, then parses the final unmodified document in full', () => {
    const parse = vi.fn(markdown)
    const render = createStreamingMarkdown(parse, (_source, child, index) => createElement(Fragment, { key: index }, child))
    void render('first\n\n**second', true)
    expect(parse.mock.calls.map(call => call[0])).toEqual(['first\n\n', '**second**'])
    parse.mockClear()
    void render('first\n\n**second word', true)
    expect(parse.mock.calls.map(call => call[0])).toEqual(['**second word**'])
    parse.mockClear()
    const final = 'first\n\n**second word'
    expect(renderToStaticMarkup(render(final, false))).toBe(html(final))
    expect(parse.mock.calls.map(call => call[0])).toEqual([final])
  })

  it.each(['甲\n\u3000\n乙', '~~~text\nA\n    ~~~\n\nB\n~~~\n', '~~~text\nA\n~~~\u00a0\n\nB\n~~~'])(
    'preserves whitespace and code boundaries after settling a long reply ending in %j',
    tail => {
      const source = 'Plain prose.\n\n'.repeat(180) + tail
      const render = createStreamingMarkdown(
        markdown,
        (_source, child, index) => createElement(Fragment, { key: index }, child),
        undefined,
        (_source, draw) => draw(),
      )
      void render(source.slice(0, -1), true)
      void render(source, true)
      expect(renderToStaticMarkup(render(source, false))).toBe(html(source))
    },
  )

  it('verifies independent blocks at settlement, drops the synthetic tail, and preserves absolute source offsets', () => {
    const body = Array.from(
      { length: 24 },
      (_, i) =>
        '### Work '
        + i
        + '\n\n'
        + '说明。'.repeat(18)
        + '\n\n* first\n* second\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```ts\na()\n```\n\n',
    ).join('')
    const source = body + '**Pending'
    const parse = vi.fn(markdown)
    const writes: Array<[string, boolean, number]> = []
    const render = createStreamingMarkdown(
      parse,
      (text, child, index, done, offset) => {
        writes.push([text, done, offset])
        return createElement(Fragment, { key: index }, child)
      },
      undefined,
      (_source, draw) => draw(),
    )
    for (let i = 70; i < source.length; i += 70) void render(source.slice(0, i), true)
    expect(renderToStaticMarkup(render(source, true))).toContain('<strong>Pending</strong>')
    parse.mockClear()
    writes.length = 0
    const result = renderToStaticMarkup(render(source, false))
    expect(result).toBe(html(source))
    expect(parse.mock.calls.map(call => call[0])).toEqual(['**Pending'])
    expect(writes).toContainEqual(['**Pending', true, body.length])
    expect(writes.every(([, settled]) => settled)).toBe(true)
  })
  it.each(['[link][id]\\n\\n[id]: /one', 'a[^1]\\n\\n[^1]: note', '<div>html</div>', '$x$', 'a\\r\\nb'])(
    'keeps document context for %j when settling a long reply',
    special => {
      const source = 'Plain prose.\n\n'.repeat(180) + special.replaceAll('\\n', '\n').replaceAll('\\r', '\r')
      const parse = vi.fn(markdown)
      const render = createStreamingMarkdown(
        parse,
        (_source, child, index) => createElement(Fragment, { key: index }, child),
        undefined,
        (_source, draw) => draw(),
      )
      void render(source, true)
      parse.mockClear()
      expect(renderToStaticMarkup(render(source, false))).toBe(html(source))
      expect(parse.mock.calls.map(call => call[0])).toEqual([source])
    },
  )

  it('parses identical closed blocks once per reply with independent positions, keys and definition context', () => {
    const repeated = '**Check** [file][src]\n\n'
    const before = repeated + 'Middle\n\n'
    const source = before + repeated + 'End'
    const parse = vi.fn(markdown)
    const positions: number[][] = []
    const draw = createStreamingMarkdown(parse, (text, child, index, closed, offset) => {
      if (closed && text === repeated) positions.push([index, offset])
      return createElement(Fragment, { key: index }, child)
    })
    void draw(before, true)
    expect(renderToStaticMarkup(draw(source, true))).toBe(html(source))
    expect(positions).toEqual([
      [0, 0],
      [4, before.length],
    ])
    expect(parse.mock.calls.filter(([s]) => s === repeated)).toHaveLength(1)
    const withDefinition = source + '\n\n[src]: /one\n\nContinue'
    const changed = withDefinition.replace('/one', '/two')
    for (const version of [withDefinition, changed]) expect(renderToStaticMarkup(draw(version, true))).toBe(html(version))
    expect(parse.mock.calls.filter(([s]) => s.includes('/one') && s.endsWith(repeated))).toHaveLength(1)
    expect(parse.mock.calls.filter(([s]) => s.includes('/two') && s.endsWith(repeated))).toHaveLength(1)
    expect(renderToStaticMarkup(draw(changed, false))).toBe(html(changed))
    expect(parse.mock.calls.at(-1)?.[0]).toBe(changed)
    void draw(source, true)
    expect(parse.mock.calls.filter(([s]) => s === repeated)).toHaveLength(2)
  })

  it('reuses a closed prefix only within the same document and definition context', () => {
    const parse = vi.fn(markdown)
    const render = createStreamingMarkdown(parse, (_source, child, index) => createElement(Fragment, { key: index }, child))
    const part = 'Check [target][ref]\n\n'
    const opening = part + 'Middle\n\nLast'
    const extended = opening + ' line\n\n' + part + 'End'
    const linked = extended + '\n\n[ref]: /one\n\nNext'
    const corrected = extended.replace('Middle', 'Update')
    for (const text of [opening, extended, linked, linked.replace('/one', '/two'), corrected]) {
      expect(renderToStaticMarkup(render(text, true))).toBe(html(text))
      if (text === extended) expect(parse.mock.calls.filter(([s]) => s === part)).toHaveLength(1)
    }
    expect(renderToStaticMarkup(render(corrected, false))).toBe(html(corrected))
    expect(parse.mock.calls.at(-1)?.[0]).toBe(corrected)
  })

  it('reuses the separators of earlier paragraphs as well as the paragraphs themselves', () => {
    const render = createStreamingMarkdown(markdown, (_source, child, index) => createElement(Fragment, { key: index }, child))
    const before = render('First\n\nSecond\n\nThird', true)
    const after = render('First\n\nSecond\n\nThird line', true)
    if (!Array.isArray(before) || !Array.isArray(after)) throw new Error('Expected a block sequence')
    expect(after).toHaveLength(5)
    for (const index of [0, 1, 2]) expect(after[index]).toBe(before[index])
    expect(renderToStaticMarkup(createElement(Fragment, null, after))).toBe(html('First\n\nSecond\n\nThird line'))
  })

  it('keeps blocks for `<` inside fenced code and for raw HTML in a paragraph, and falls back for an HTML block', () => {
    expect(splitStreamBlocks('前文\n\n```svg\n<svg viewBox="0 0 1 1"><rect/>')).toHaveLength(2)
    expect(splitStreamBlocks('前文\n\n```svg\n<svg/>\n```\n\n后文')).toHaveLength(3)
    expect(splitStreamBlocks('```svg\n<svg/>\n```\n\n<div>raw</div>')).toBeNull()
    expect(splitStreamBlocks('<div>raw</div>\n\n```svg\n<svg/>\n```')).toBeNull()
    // Inline HTML cannot outlive its paragraph: a line break or a tag in a sentence splits like any text.
    expect(splitStreamBlocks('text <b>bold</b>\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('第一行<br>第二行\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('`<b>` in a sentence')).toHaveLength(1)
    expect(splitStreamBlocks('    <div>indented code</div>')).toBeNull()
    // Not fences: an info string with a backtick, and a fence line that is itself HTML.
    expect(splitStreamBlocks('```a`b\n<svg/>')).toBeNull()
    // An info string may hold a `<`: the fence is code like any other.
    expect(splitStreamBlocks('```svg <x\n<svg/>')).toHaveLength(1)
  })

  it('reparses only the open drawing while it arrives', () => {
    const parse = vi.fn(markdown)
    const render = createStreamingMarkdown(parse, (_source, child, index) => createElement(Fragment, { key: index }, child))
    const intro = '这一轮改了请求路径，下面是结构图。\n\n'
    const reply = `${intro}\`\`\`svg\n<svg viewBox="0 0 680 240">\n${'<rect x="20" y="20" width="160" height="64" rx="10"/>\n'.repeat(20)}</svg>\n\`\`\`\n\n图里每个框是一个进程。`
    for (let end = 40; end < reply.length; end += 40) void render(reply.slice(0, end), true)
    const parsed = parse.mock.calls.map(call => call[0])
    // The paragraph before the drawing is parsed once; never the whole reply again.
    expect(parsed.filter(text => text === intro)).toHaveLength(1)
    expect(parsed.every(text => !text.startsWith(intro) || text === intro)).toBe(true)
  })

  it('keeps code spans, quotes and fenced code of a coding reply on the block path', () => {
    expect(splitStreamBlocks('`<Button>` 组件\n\n下一段')).toHaveLength(2)
    // A dollar sign with no partner on its line is no math, so the code after it is still code.
    expect(splitStreamBlocks('costs $5, use `Map<K,V>`\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('costs $5\nuse `Map<K,V>`\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('- 修改 `d[k]:` 与 `fn<T>()`\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('``a ` <b>``\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('[文件](src/a.ts) 里的 `<T>`\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('> 引用\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('- [x] done\n\n后文')).toHaveLength(2)
    // In a fence at the top level, nothing is read but its end.
    expect(splitStreamBlocks('```\n]: [^1] \\[ $$\n<div>\n> q\n```\n\n后文')).toHaveLength(2)
  })

  it('marks a block of top-level definitions, and splits display math at the top level like a fence', () => {
    expect(splitStreamBlocks('[a][b]\n\n[b]: /u\n\n后文')).toEqual([
      { start: 0, text: '[a][b]\n\n' },
      { start: 8, text: '[b]: /u\n\n', definitions: true },
      { start: 17, text: '后文' },
    ])
    expect(splitStreamBlocks('[long\nname]: /url')).toEqual([{ start: 0, text: '[long\nname]: /url', definitions: true }])
    expect(splitStreamBlocks('前文\n\n$$\nx\n\ny\n$$\n\n后文')!.map(block => block.text)).toEqual([
      '前文\n\n',
      '$$\nx\n\ny\n$$\n\n',
      '后文',
    ])
    expect(splitStreamBlocks('$$\nx\n\n后文')).toHaveLength(1)
    expect(splitStreamBlocks(':::note\n\n正文\n\n:::')).toHaveLength(3)
  })

  it('still falls back where a block reaches across others in a way the blocks cannot carry', () => {
    // Definitions in a quote, a list or a list's fence, and footnotes, which number their calls across the document.
    expect(splitStreamBlocks('> [a]: /u')).toBeNull()
    expect(splitStreamBlocks('- [a]: /u')).toBeNull()
    expect(splitStreamBlocks('[^1]: note')).toBeNull()
    expect(splitStreamBlocks('> [^1]: note')).toBeNull()
    expect(splitStreamBlocks('- a\n  ```\n  [b]: /u\n  ```')).toBeNull()
    // A fence on a list item's first line runs on through blank lines until the item ends.
    expect(splitStreamBlocks('1. ```ts\n   a\n\n后文')).toBeNull()
    expect(splitStreamBlocks('- ```ts\n  a\n  ```\n\n后文')).toHaveLength(2)
    expect(splitStreamBlocks('> $$\n> x\n> $$')).toBeNull()
    expect(splitStreamBlocks('- <div>')).toBeNull()
    // An HTML block opens at the start of a line, whatever a code span before it left open.
    expect(splitStreamBlocks('a `b\n<!-- c')).toBeNull()
  })

  it('invalidates cached interpretations when document-wide context arrives', () => {
    const render = createStreamingMarkdown(markdown, (_source, child, index) => createElement(Fragment, { key: index }, child))
    void render('[name]\n\nparagraph', true)
    const source = '[name]\n\nparagraph\n\n[name]: https://example.com'
    expect(renderToStaticMarkup(render(source, true))).toBe(html(source))
  })

  it('keeps a reply with definitions on the block path, reparsing only blocks that may refer to one', () => {
    const parse = vi.fn(markdown)
    const render = createStreamingMarkdown(parse, (_source, child, index) => createElement(Fragment, { key: index }, child))
    const intro = '这一段没有引用。\n\n'
    const reply = `${intro}见 [文档][d]。\n\n[d]: https://example.com/docs\n\n结尾 [文档][d]`
    for (let end = intro.length; end <= reply.length; end++) {
      const drawn = renderToStaticMarkup(createElement(Fragment, null, render(reply.slice(0, end), true)))
      const blocks = splitStreamBlocks(reply.slice(0, end))!
      const expected = drawSplit(blocks, html)
      if (expected !== undefined) expect(drawn, `prefix ${end}`).toBe(html(reply.slice(0, end)))
    }
    const parsed = parse.mock.calls.map(call => call[0])
    expect(parsed.filter(text => text === intro)).toHaveLength(1)
    expect(parsed.some(text => text === reply)).toBe(false)
    // Text after a definition in its block is drawn by the whole parse, at most once per interval.
    expect(renderToStaticMarkup(createElement(Fragment, null, render('[a]\n\n[a]: /u\nmore', true)))).toBe(html('[a]\n\n[a]: /u\nmore'))
  })
})

describe('stream blocks on realistic replies', () => {
  const opts = {
    document: false,
    remarkRehypeOptions: { clobberPrefix: 'm-', footnoteLabel: '注释' },
    components: replyComponents('m', undefined),
  }
  const renderers: Record<string, (source: string) => ReactNode | null> = {
    reply: source => renderReplyMarkdown(source, opts),
    reasoning: renderReasoning,
    // Server rendering hoists an image's preload hint to the front: an image here is its alt text.
    'raw html as text': source =>
      renderMarkdown({ children: source, remarkPlugins: [gfm, remarkMath], components: { img: ({ alt }) => alt } }),
  }
  // `useId` numbers differ between two renders of the same elements.
  const markup = (node: ReactNode | null) =>
    node === null ? '' : renderToStaticMarkup(createElement(Fragment, null, node)).replace(/_R_[\da-z]+_/gu, '_R_')
  /** Every prefix that ends at a line boundary, just before and just after the line feed, and halfway along each line. */
  function cuts(source: string): number[] {
    const at = new Set<number>([source.length])
    let start = 0
    for (let end = source.indexOf('\n'); end >= 0; end = source.indexOf('\n', end + 1)) {
      at.add(end)
        .add(end + 1)
        .add(start + Math.floor((end - start) / 2))
      start = end + 1
    }
    return [...at].sort((a, b) => a - b)
  }

  it.each(Object.entries(replies))('renders %s block by block exactly as whole, at every line boundary', (_name, reply) => {
    for (const end of cuts(reply)) {
      const prefix = reply.slice(0, end)
      const blocks = splitStreamBlocks(prefix)
      if (blocks === null) continue
      expect(blocks.map(block => block.text).join('')).toBe(prefix)
      for (const [name, render] of Object.entries(renderers)) {
        const split = drawSplit(blocks, source => markup(render(source)))
        if (split === undefined) continue
        expect(split, `${name}, prefix ${end}: ${JSON.stringify(prefix.slice(-80))}`).toBe(markup(render(prefix)))
      }
    }
  })

  it('keeps a change summary with tags, generics and `x[y]:` in code on the block path at every prefix', () => {
    const reply = changeSummary()
    for (const end of cuts(reply)) expect(splitStreamBlocks(reply.slice(0, end)), `prefix ${end}`).not.toBeNull()
    expect(splitStreamBlocks(reply)!.length).toBeGreaterThan(7)
  })
})

describe('whole parses while a reply arrives', () => {
  afterEach(() => {
    vi.useRealTimers()
  })
  const long = `${'<b>粗体</b> 不能拆开的回复。\n\n'.repeat(120)}`

  it('parses a reply that cannot be split at most once per interval, and always the final text exactly', () => {
    let clock = 1000
    const parse = vi.fn(markdown)
    const render = createStreamingMarkdown(
      parse,
      (_source, child, index) => createElement(Fragment, { key: index }, child),
      () => clock,
    )
    void render(long, true)
    expect(parse).toHaveBeenCalledTimes(1)
    clock += 16
    const held = render(`${long}更多`, true)
    expect(parse).toHaveBeenCalledTimes(1)
    expect(render.due).toBe(WHOLE_PARSE_INTERVAL_MS - 16)
    expect(renderToStaticMarkup(createElement(Fragment, null, held))).toBe(html(long))
    clock += WHOLE_PARSE_INTERVAL_MS
    expect(renderToStaticMarkup(createElement(Fragment, null, render(`${long}更多`, true)))).toBe(html(`${long}更多`))
    expect(render.due).toBe(0)
    clock += 1
    expect(renderToStaticMarkup(createElement(Fragment, null, render(`${long}更多了`, false)))).toBe(html(`${long}更多了`))
    // A short reply costs little to parse and is drawn every time.
    void render('<b>短</b>', true)
    clock += 1
    expect(renderToStaticMarkup(createElement(Fragment, null, render('<b>短的</b>', true)))).toBe(html('<b>短的</b>'))
  })

  it('draws the held-back text once its time is up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    const parse = vi.fn(markdown)
    const renderer = createStreamingMarkdown(parse, (_source, child, index) => createElement(Fragment, { key: index }, child))
    function View({ text }: { text: string }) {
      return createElement('div', null, useStreamingMarkdown(renderer, text, true, false))
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    act(() => root.render(createElement(View, { text: long })))
    vi.advanceTimersByTime(16)
    act(() => root.render(createElement(View, { text: `${long}尾巴` })))
    expect(host.textContent).not.toContain('尾巴')
    await act(async () => {
      vi.advanceTimersByTime(WHOLE_PARSE_INTERVAL_MS)
    })
    expect(host.textContent).toContain('尾巴')
    act(() => root.unmount())
  })

  it('shows only the current session’s observed PR and withdraws it while a link stays focused', async () => {
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)
    const key = 'device-a\0session-a'
    const observedAt = '2026-12-26T01:00:00.000Z'
    const pr = {
      url: 'https://github.com/Acme/project/pull/7',
      number: 7,
      state: 'open' as const,
      draft: true,
      title: '已核对的标题',
      base: 'main',
      head: 'fix',
      headSha: 'new',
    }
    const text = '[查看改动](https://github.com/acme/project/pull/7/files#files)'
    const draw = (value?: string) =>
      act(async () => root.render(createElement(LinkDeliveryKey.Provider, { value }, createElement(MessageContent, { text }))))
    const tip = () => host.ownerDocument.querySelector('.message-link-preview')?.textContent
    bindSessionCacheAuthority('device-a')
    try {
      await draw(key)
      act(() => host.querySelector('a')!.focus())
      expect(tip()).toContain('acme/project · PR #7')
      expect(tip()).not.toContain(pr.title)
      await act(async () =>
        workbenchDeliveryCache.set(key, { sessionId: 'session-a', observedAt, prObservedAt: observedAt, pr: { pr, checks: [] } }),
      )
      expect(tip()).toContain(pr.title)
      expect(tip()).toContain('草稿')
      await draw('device-a\0session-b')
      expect(tip()).not.toContain(pr.title)
      await draw(undefined)
      expect(tip()).not.toContain(pr.title)
      await draw(key)
      expect(tip()).toContain(pr.title)
      await act(async () =>
        workbenchDeliveryCache.set(key, {
          sessionId: 'session-a',
          observedAt,
          prObservedAt: observedAt,
          pr: {
            pr: {
              ...pr,
              state: 'merged',
              draft: false,
              author: 'Nirvana-Jie',
              additions: 35,
              deletions: 19,
              changedFiles: 5,
            },
            checks: [],
          },
        }),
      )
      expect(host.querySelector('.message-link-icon')?.getAttribute('data-tone')).toBe('merged')
      expect(host.ownerDocument.querySelector('.message-link-state')?.getAttribute('data-tone')).toBe('merged')
      expect(tip()).toContain('已合并')
      expect(tip()).toContain('Nirvana-Jie')
      expect(tip()).toContain('+35')
      expect(tip()).toContain('-19')
      expect(tip()).toContain('5 个文件')
      await act(async () => workbenchDeliveryCache.delete(key))
      expect(tip()).not.toContain(pr.title)
      expect(host.textContent).toBe('查看改动')
    } finally {
      await act(async () => root.unmount())
      host.remove()
      bindSessionCacheAuthority(null)
    }
  })

  it('observes a code block for highlighting only after a language is known', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const watch = vi.spyOn(IntersectionObserver.prototype, 'observe')
    try {
      const draw = (language: string) =>
        act(async () => root.render(createElement(MessageContent, { text: '~~~' + language + '\nconst n = 1\n~~~', streaming: true })))
      await draw('')
      const pre = host.querySelector('pre')
      expect(pre).not.toBeNull()
      expect(watch).not.toHaveBeenCalledWith(pre)
      await draw('ts')
      expect(host.querySelector('pre')).toBe(pre)
      expect(watch).toHaveBeenCalledWith(pre)
    } finally {
      watch.mockRestore()
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('keeps the focused table region when the next row needs full Markdown', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const text = '| 任务 | 状态 |\n| --- | --- |\n| A | 通过 |\n'
    const draw = (tail: string, streaming: boolean) =>
      act(async () => root.render(createElement(MessageContent, { text: text + tail, streaming })))
    try {
      await draw('', true)
      const region = host.querySelector<HTMLElement>('.message-table-scroll')
      if (!region) throw new Error('Missing table region')
      const row = region.querySelector('tbody tr')
      const cell = row?.querySelector('td')
      expect(cell?.textContent).toBe('A')
      region.focus()
      region.scrollLeft = 60
      for (const streaming of [true, false]) {
        await draw('| B | **待核对** |', streaming)
        expect(host.querySelector('.message-table-scroll')).toBe(region)
        expect(document.activeElement).toBe(region)
        expect(region.scrollLeft).toBe(60)
        expect(region.querySelector('tbody tr')).toBe(row)
        expect(region.querySelector('tbody td')).toBe(cell)
        expect(region.getAttribute('aria-label')).toContain('表格')
        expect(region.querySelector('strong')?.textContent).toBe('待核对')
      }
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it.each([
    ['heading', '# Start', 'h1'],
    ['subheading', '## Summary', 'h2'],
    ['bullet', '- First\n- Next', 'ul > li'],
    ['row', '| Name | Result |\n| --- | --- |\n| First | OK |\n| Next | OK |', 'tbody tr'],
    ['cell', '| Name | Result |\n| --- | --- |\n| First | OK |', 'tbody td'],
  ])('preserves the %s DOM node when a simple block settles', async (_, text, selector) => {
    const host = document.createElement('div')
    const root = createRoot(host)
    try {
      await act(async () => root.render(createElement(MessageContent, { text, streaming: true })))
      const first = host.querySelector(selector)
      expect(first).not.toBeNull()
      await act(async () => root.render(createElement(MessageContent, { text, streaming: false })))
      expect(host.querySelector(selector) === first).toBe(true)
    } finally {
      await act(async () => root.unmount())
    }
  })

  it('keeps a focused link in a long reply through appends, corrections and final parsing', async () => {
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    const intro = 'One paragraph.\n\n'.repeat(18)
    const draw = (tail: string, streaming: boolean) =>
      act(async () => root.render(createElement(MessageContent, { text: intro + '[read](https://example.com)\n\n' + tail, streaming })))
    try {
      await draw('First', true)
      const link = host.querySelector('a')!
      act(() => link.focus())
      for (const [tail, streaming] of [
        ['First', true],
        ['Corrected', true],
        ['Corrected', false],
      ] as const) {
        await draw(tail + '\n\n' + 'Next\n\n'.repeat(23) + 'Done', streaming)
        expect(host.querySelector('a')).toBe(link)
        expect(document.activeElement).toBe(link)
        expect(document.getElementById(link.getAttribute('aria-describedby')!)?.textContent).toBe('example.com')
        expect(host.textContent).not.toContain('example.com')
        expect(host.textContent).toContain(tail)
        expect(host.textContent).toContain('Done')
      }
      // A corrected label can make the destination explicit, removing only the preview.
      await act(async () => root.render(createElement(MessageContent, { text: intro + '[https://example.com](https://example.com)' })))
      expect(host.querySelector('a')).toBe(link)
      expect(document.activeElement).toBe(link)
      expect(link.hasAttribute('aria-describedby')).toBe(false)
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('ends a reply on the blocks already drawn and parses the whole in a later render; one first drawn settled at once', async () => {
    const source = '第一段。\n\n第二段 `code`。\n\n- 一\n- 二\n'
    const calls: Array<{ settled: boolean; whole: boolean }> = []
    const create = () =>
      createStreamingMarkdown(
        (text, settled) => {
          calls.push({ settled, whole: text === source })
          return markdown(text)
        },
        (_source, child, index) => createElement(Fragment, { key: index }, child),
      )
    const drawn: string[] = []
    function View({ renderer, text, streaming }: { renderer: ReturnType<typeof create>; text: string; streaming: boolean }) {
      const content = useStreamingMarkdown(renderer, text, streaming, false)
      useLayoutEffect(() => {
        drawn.push(`${calls.filter(call => call.settled).length}:${renderToStaticMarkup(createElement(Fragment, null, content))}`)
      })
      return createElement('div', null, content)
    }
    const host = document.createElement('div')
    const root = createRoot(host)
    const renderer = create()
    await act(async () => root.render(createElement(View, { renderer, text: source.slice(0, -4), streaming: true })))
    drawn.length = 0
    await act(async () => root.render(createElement(View, { renderer, text: source, streaming: false })))
    // The commit that settles has every word, drawn by block; only the one after it holds the parse of the whole.
    expect(drawn).toEqual([`0:${html(source)}`, `1:${html(source)}`])
    expect(calls.filter(call => call.settled)).toEqual([{ settled: true, whole: true }])

    calls.length = 0
    drawn.length = 0
    await act(async () => root.render(createElement(View, { key: 'opened', renderer: create(), text: source, streaming: false })))
    expect(drawn).toEqual([`1:${html(source)}`])
    act(() => root.unmount())
  })
})

describe('display-only inline completion', () => {
  it.each([
    ['**重点', '**重点**'],
    ['**12 月 24  ', '**12 月 24**  '],
    ['前*【例】 ', '前*【例】* '],
    ['前**（说明', '前**（说明**'],
    ['*重点', '*重点*'],
    ['_重点', '_重点_'],
    ['__重点', '__重点__'],
    ['~~旧内容', '~~旧内容~~'],
    ['**重点 *内部', '**重点 *内部***'],
    ['`const x', '`const x`'],
    ['``a ` b', '``a ` b``'],
    ['``a`', '``a``'],
    ['[说明](https://exa', '说明'],
    ['前 [说明](', '前 说明'],
    ['下一段 **', '下一段 '],
  ])('completes %j only for display', (source, expected) => expect(closeInline(source)).toBe(expected))

  it.each([
    '**完整**',
    '**12 月 24**  \n下行',
    '*完整*',
    '***完整***',
    '_完整_',
    '__完整__',
    '~~完整~~',
    '*a **b** c*',
    '**a *b* c**',
    'a_b_c',
    'a*b*c',
    'a**bold**word',
    '\\*原样',
    '`*原样*`',
    '``a ` b``',
    '`[link](unfinished`',
    '```ts\n*literal',
    '![图](partial',
    '\\[文字](partial',
    '$a',
    '[a](https://example.com/a_b*c)',
    '[a](https://example.com/a_(b))',
  ])('keeps literal or complete syntax %j', source => expect(closeInline(source)).toBe(source))

  it.each([
    '这是普通文字，也保留标点。',
    'A plain paragraph with digits 123 and punctuation.\n\n',
    '# 标题一\n\n## Chapter 2\n\n### 跟进结果。\n\n#### Notes\n\n##### More\n\n###### End',
    '## 标题 ##\n\n### 带有 *格式* 的标题',
    '- 任务摘要\n- 最新进展\n- 后续确认\n\n正文',
    '* Single line.\n* Another item.',
    '+ 首条\n+ 下一条\n\n',
    '- 不同的列表\n* 另一份',
    '- 首项\n\n- 分段后\n  - 子项',
    '- [x] 完成\n- [ ] 等待\n\n- Check https://example.org',
    '## See www.example.org\n\n- 名称 &amp; 链接',
    '## Spaces   \n\n- First  \n- Next',
    '- **强调**\n- `code`\n\n| A | B |\n| --- | --- |\n| 1 | 2 |',
    'A short line followed by a break  \nand another line',
    'More at www.example.com or https://example.com',
    'Use &amp; and *emphasis*',
    '1. A list item',
    '| 名称 | 结果 |\n| --- | --- |\n| 身份 | 稳定 |\n| 状态 | 已核对 |\n\n',
    '|A|B|C|\n|---|---|---|\n|3|25.75%|-19.7|\n\n下一段',
    '| Table |\n| --- |\n| Single |\n',
    '|A|B|\n|---|---|\n|甲|**重点**|',
    '|A|B|\n|---|---|\n|甲|www.example.com|',
    '| A | B |\n| :--- | ---: |\n| 行 | 备注 |',
    '| 名称 | 结果 |\n| --- | --- |\n| A | B |\n| 正在',
    'Header\n===',
    'A bare URL: www.example.test/path',
    'A name \u202E hidden',
  ])('keeps prose and Markdown equivalent across streaming and settlement for %j', text => {
    const render = (streaming: boolean) =>
      renderToStaticMarkup(createElement(MessageContent, { text, streaming })).replace(' aria-busy="true"', '')
    expect(render(true)).toBe(render(false))
  })

  it('leaves table syntax and incomplete rows to the full renderer', () => {
    const header = '| Name | Result |\n| --- | --- |\n'
    expect(plainBlock(header + '| 测试 | 99% |\n')).toEqual({
      type: 'table',
      rows: [
        ['Name', 'Result'],
        ['测试', '99%'],
      ],
    })
    for (const row of [
      '| name |',
      '| A | B | C |',
      '| | B |',
      '| a\\|b | c |',
      '| **a** | b |',
      '| code | www.example.com |',
      '| \u3000a | b |',
      '| a | b | \n\nmore',
      '| a | \u202e |',
    ]) {
      expect(plainBlock(header + row)).toBeUndefined()
    }
    expect(plainBlock('| A |\n| :--- |\n| B |')).toBeUndefined()
  })

  it('keeps indented text in its code block, marked open only while streaming', () => {
    const text = '    indented code'
    const render = (streaming: boolean) => renderToStaticMarkup(createElement(MessageContent, { text, streaming }))
    expect(render(true)).toContain('class="message-code is-open"')
    expect(render(false)).toContain('class="message-code"')
    for (const streaming of [true, false]) expect(render(streaming)).toContain('indented code')
  })

  it('uses the original Markdown again when streaming ends', () => {
    const text = '**重点'
    const render = (streaming: boolean) => renderToStaticMarkup(createElement(MessageContent, { text, streaming }))
    expect(render(true)).toContain('<strong>重点</strong>')
    expect(render(false)).toContain('<p>**重点</p>')
  })

  it('completes quoted emphasis while it arrives, leaving unfinished settled source literal', () => {
    const text = '明显的**“皮相规整'
    const render = (streaming: boolean) => renderToStaticMarkup(createElement(MessageContent, { text, streaming }))
    expect(render(true)).toContain('明显的<strong>“皮相规整</strong>')
    expect(render(false)).toContain('明显的**“皮相规整')
  })

  it.each(['请算 12*24 ', 'n**2 ', 'a*b ', '2*(3+4)*5 ', 'arr*[i]*count '])('keeps operators literal at every prefix of %j', source => {
    for (let end = 1; end <= source.length; end++) {
      const text = source.slice(0, end)
      expect(closeInline(text)).toBe(text)
    }
  })

  it('keeps the date emphasized at every prefix, including spaces and a split closing pair', () => {
    const before = '不少公司还会给 '
    const date = '12 月 24 日（平安夜）'
    const start = before + '**'
    const closed = start + date + '**'
    const source = closed + '放半天或全天假。'
    for (let end = start.length + 1; end <= source.length; end++) {
      const text = source.slice(0, end)
      const expected = date.slice(0, end - start.length).trimEnd()
      expect(renderToStaticMarkup(createElement(MessageContent, { text, streaming: true })), text).toContain(
        `<p>${before}<strong>${expected}</strong>${text.slice(closed.length)}</p>`,
      )
    }
    expect(closeInline(source)).toBe(source)
    expect(renderToStaticMarkup(createElement(MessageContent, { text: start + date }))).toContain(`<p>${start}${date}</p>`)
  })

  it('previews an unfinished table header as words, preserving escaped and inline-code pipes', () => {
    expect(closeInline('| 名称 | 结果 |')).toBe('名称   结果')
    expect(closeInline('| 名称 | 结果 |\n|')).toBe('名称   结果')
    expect(closeInline('| 名称 | 结果 |\n| -')).toBe('名称   结果')
    expect(closeInline('| `a|b` | a\\|b |')).toBe('`a|b`   a\\|b')
    const table = '| 名称 | 结果 |\n| --- | --- |'
    expect(closeInline(table)).toBe(table)
  })

  it('does not flash paired markers next to Chinese punctuation at any prefix', () => {
    const source = '说明：**中文重点**，`代码`和[链接](https://example.com)。'
    for (let end = 0; end <= source.length; end++) {
      const rendered = html(closeInline(source.slice(0, end)))
      const visible = rendered.replace(/<[^>]*>/gu, '')
      expect(visible, `prefix ${end}`).not.toMatch(/\*\*|`|\]\(/u)
    }
  })

  it.each(['\u3000', '\u00a0', '\u2003'])('keeps a trailing Unicode space %j inside diagram and math content', space => {
    for (const streaming of [true, false]) {
      const render = (text: string) => renderToStaticMarkup(createElement(MessageContent, { text, streaming, renderFrame: () => null }))
      expect(render('~~~mermaid\ngraph TD\n A-->B\n~~~' + space)).not.toContain('message-diagram')
      expect(render('$$\nx^2\n$$' + space)).not.toContain('message-math')
      expect(render('~~~mermaid\ngraph TD\n A-->B\n~~~\t')).toContain('message-diagram')
      expect(render('$$\nx^2\n$$\t')).toContain('message-math is-display')
    }
  })

  it.each([true, false])('waits for actual diagram and display-math closing delimiters (streaming=%s)', streaming => {
    const render = (text: string) => renderToStaticMarkup(createElement(MessageContent, { text, streaming, renderFrame: () => null }))
    expect(render('```mermaid\ngraph TD\n A-->B')).not.toContain('message-diagram')
    expect(render('```mermaid\ngraph TD\n A-->B\n```')).toContain('message-diagram')
    expect(render('$$\nx^2')).not.toContain('message-math')
    expect(render('$$\nx^2\n$$')).toContain('message-math is-display')
    expect(render('$$\nx^2\n$')).not.toContain('message-math')
    expect(render('$$\nx^2\n    $$')).not.toContain('message-math')
    expect(render('$$\nx^2\n   $$')).toContain('message-math is-display')
    expect(render('$$\r\nx^2\r\n$$\r\n')).toContain('message-math is-display')
    expect(render('$$$$\nx^2\n$$')).not.toContain('message-math')
    expect(render('> $$\n> x^2\n> $$')).toContain('message-math is-display')
    expect(render('- item\n\n  $$\n  x^2\n  $$')).toContain('message-math is-display')
  })

  it('closes streaming Codex directives without flashing raw markup and preserves unclosed text once settled', () => {
    const full = '::browser-complete{title="Checked browser attachment access"}'
    for (const prefix of ['::browser-', '::browser-complete{', '::browser-complete{title="Checked', full]) {
      const rendered = renderToStaticMarkup(createElement(MessageContent, { text: prefix, streaming: true }))
      expect(rendered, prefix).toContain('data-directive="browser-complete"')
      expect(rendered, prefix).not.toContain('::browser')
    }
    // Asterisks inside a streaming directive title must not cause `closeInline` to append `*` after `}`.
    const withStar = renderToStaticMarkup(createElement(MessageContent, { text: '::browser-complete{title="Check *PR', streaming: true }))
    expect(withStar).toContain('data-directive="browser-complete"')
    expect(withStar).toContain('Check *PR')
    // Once settled, an incomplete directive stays literal so truncated output is never lost.
    const truncated = renderToStaticMarkup(createElement(MessageContent, { text: '::browser-complete{title="Checked', streaming: false }))
    expect(truncated).not.toContain('data-directive="browser-complete"')
    expect(truncated).toContain('::browser-complete{title=&quot;Checked')
    // An unclosed inline code span spanning onto the directive line stays code instead of becoming a directive.
    const inCodeSpan = renderToStaticMarkup(
      createElement(MessageContent, { text: '示例 `未闭合代码\n::browser-complete{title="Checked', streaming: true }),
    )
    expect(inCodeSpan).not.toContain('data-directive="browser-complete"')
    expect(inCodeSpan).toContain('<code>')
  })
})
