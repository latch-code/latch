import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DeliveredMarkdown, MessageContent, MessageInlineTextContext, plainTextNote, renderMarkdown } from '../src/MessageContent.tsx'
import { PlanText } from '../src/composer/ApprovalDrawer.tsx'
import { DraftExcerpt } from '../src/shell/WorkbenchDecision.tsx'
import { ErrorBoundary } from '../src/components/ErrorBoundary.tsx'
import { exceedsMarkdownLimits, MAX_LINE_CONTAINERS, MAX_OPEN_DELIMITERS, MAX_ROWS, MAX_TREE_DEPTH } from '../src/markdownNesting.ts'
import { nonIconHrefs } from './file-icon-markup.ts'

const markText = (chunk: string) => createElement('mark', null, chunk)

function render(text: string, streaming = false) {
  return renderToStaticMarkup(createElement(MessageContent, { text, streaming }))
}

describe('message markdown', () => {
  it.each([false, true])('renders quoted bold text touching Chinese words (streaming=%s)', streaming => {
    expect(render('明显的**“皮相规整（纯视觉 8.0 分），但骨相割裂”**的特征', streaming)).toContain(
      '明显的<strong>“皮相规整（纯视觉 8.0 分），但骨相割裂”</strong>的特征',
    )
  })

  it.each([
    ['不少公司还会给 **12 月 24 日（平安夜）**放半天或全天假。', '不少公司还会给 <strong>12 月 24 日（平安夜）</strong>放半天或全天假。'],
    ['安排**年底闭馆/连休（约 1 周）**；', '安排<strong>年底闭馆/连休（约 1 周）</strong>；'],
    ['前**（说明）**后**其他**。', '前<strong>（说明）</strong>后<strong>其他</strong>。'],
    ['选*【甲】*或**〔乙〕**和*〖丙〗*时', '选<em>【甲】</em>或<strong>〔乙〕</strong>和<em>〖丙〗</em>时'],
  ])('keeps the exact emphasis boundaries in %s', (text, expected) => {
    for (const streaming of [true, false]) expect(render(text, streaming)).toContain(`<p>${expected}</p>`)
  })

  it.each(['2*(3+4)*5', 'n**(k+1)**2', 'arr*[i]*count'])('preserves operators around ASCII brackets in %s', text => {
    expect(render(text)).toContain(`<p>${text}</p>`)
  })

  it('limits bracket compatibility to replies and reasoning', () => {
    const text = '前**（说明）**后'
    expect(render(text)).toContain('<p>前<strong>（说明）</strong>后</p>')
    expect(renderToStaticMarkup(createElement(MessageContent, { text, path: 'README.md' }))).toContain(`<p>${text}</p>`)
    expect(renderToStaticMarkup(createElement(DeliveredMarkdown, { text }))).toContain(`<p>${text}</p>`)
  })

  it('keeps links inside bracketed emphasis when math is enabled', () => {
    const text = '看**【[说明](https://example.org)】**与 $x$'
    for (const streaming of [true, false]) {
      expect(render(text, streaming)).toMatch(
        /看<strong>【<a [^>]*href="https:\/\/example\.org"[^>]*>说明<\/a>】<\/strong>与 <span class="message-math">/u,
      )
    }
  })

  it('keeps Markdown inside quoted emphasis and literal asterisks in escapes and code', () => {
    const html = render('看**「[网页](https://example.org)」**与 `的**“代码”**的`、\\*\\*“原样”\\*\\*。')
    expect(html).toMatch(/看<strong>「<a [^>]*href="https:\/\/example\.org"[^>]*>网页<\/a>」<\/strong>与/u)
    expect(html).toContain('<code>的**“代码”**的</code>、**“原样”**。')
  })

  it.each([false, true])(
    'keeps single tildes literal in ranges and approximations while preserving double-tilde strikethrough (streaming=%s)',
    streaming => {
      const range = '共分配 10~20 个节点：worker_pool_a 6~8 台、cache_node 4 台'
      const html = render(range, streaming)
      expect(html).toContain(range)
      expect(html).not.toContain('<del>')

      const mixed = render('大约 ~10ms 到 ~20ms，路径 ~/a 与 ~/b，10~20 台（~~30~40 台~~）', streaming)
      expect(mixed).toContain('大约 ~10ms 到 ~20ms，路径 ~/a 与 ~/b，10~20 台（<del>30~40 台</del>）')
    },
  )

  it('keeps single tildes literal in document previews, delivered messages, plans and draft excerpts', () => {
    const sample = '共分配 10~20 个节点：worker_pool_a 6~8 台，~~旧数据~~'
    for (const html of [
      renderToStaticMarkup(createElement(MessageContent, { text: sample, path: 'report.md' })),
      renderToStaticMarkup(createElement(DeliveredMarkdown, { text: sample })),
      renderToStaticMarkup(createElement(PlanText, { text: sample })),
    ]) {
      expect(html).toContain('共分配 10~20 个节点：worker_pool_a 6~8 台，<del>旧数据</del>')
    }
    // DraftExcerpt unwraps disallowed `<del>`; disabling singleTilde keeps both `~` from vanishing silently.
    const excerpt = renderToStaticMarkup(
      createElement(DraftExcerpt, { path: 'plan.md', text: '共分配 10~20 个节点：worker_pool_a 6~8 台' }),
    )
    expect(excerpt).toContain('共分配 10~20 个节点：worker_pool_a 6~8 台')
  })

  it('renders common text structures and GFM without preserving layout whitespace', () => {
    const html = render(
      '# 标题\n\n正文 **重点**，`inline()`。\n\n> 一段引用\n\n1. 第一步\n2. 第二步\n\n- [x] 完成\n- [ ] 待办\n\n~~旧内容~~\n\n| 名称 | 结果 |\n| --- | --- |\n| 工具 | 正常 |',
    )
    expect(html).toContain('<h1>标题</h1>')
    expect(html).toContain('<strong>重点</strong>')
    expect(html).toContain('<code>inline()</code>')
    expect(html).toContain('<blockquote>')
    expect(html).toContain('<ol>')
    expect(html).toContain('type="checkbox" disabled="" checked=""')
    expect(html).toContain('<del>旧内容</del>')
    expect(html).toContain('class="message-table-scroll" role="region"')
    expect(html).toContain('<th>名称</th>')
    expect(html).not.toContain('<pre>')
  })

  it('shows raw HTML as inert text and never turns HTML source inside code into active elements', () => {
    const html = render(
      '正文\n\n<script>alert(1)</script>\n\n<img src="x" onerror="alert(2)">\n\n<iframe src="https://example.com"></iframe>\n\n```html\n<button onclick="alert(3)">click</button>\n```',
    )
    expect(html).not.toMatch(/<(script|img|iframe|button onclick)/i)
    expect(html).toContain('&lt;img src=&quot;x&quot; onerror=&quot;alert(2)&quot;&gt;')
    expect(html).toContain('&lt;button onclick=&quot;alert(3)&quot;&gt;click&lt;/button&gt;')
  })

  it('keeps the words of a reply that mentions a tag', () => {
    const html = render('把 <div class="x"> 换成 <section>。\n\n<table>\n<tr><td>格</td></tr>\n</table>\n\n后文')
    expect(html).toContain('把 &lt;div class=&quot;x&quot;&gt; 换成 &lt;section&gt;。')
    expect(html).toContain('message-code-language">html</span>')
    expect(html).toContain('&lt;td&gt;格&lt;/td&gt;')
    expect(html).not.toMatch(/<(div class="x"|section|table)/)
  })

  it('makes the code of a block of 10,000 characters or more a block of its own', () => {
    expect(render(`\`\`\`\n${'x'.repeat(10_000)}\n\`\`\``)).toContain('<div class="message-code" data-long="">')
    expect(render(`\`\`\`\n${'x'.repeat(9_998)}\n\`\`\``)).not.toContain('data-long')
  })

  it('reads a line break as one and a comment as nothing, and never takes a look-alike for them', () => {
    const table = render('| 名 |\n| --- |\n| 第一行<br>第二行<BR />第三行 |')
    expect(table).toMatch(/<td>第一行<br\/>\s*第二行<br\/>\s*第三行<\/td>/)
    expect(render('前 <br onclick="x"> 后')).toContain('&lt;br onclick=&quot;x&quot;&gt;')
    const comment = render('前 <!-- 内 --> 后\n\n<!-- 块 -->\n\n<br>\n\n后文')
    expect(comment).not.toContain('内')
    expect(comment).not.toContain('块')
    expect(comment).not.toContain('message-code')
    expect(comment).toContain('后文')
  })

  it('never hides the words after a comment that does not close, or between two comments', () => {
    expect(render('<!-- 没有结束\n\n后文')).toContain('后文')
    expect(render('<!-- 甲 --> 中间 <!-- 乙 -->')).toContain('中间')
  })

  it('shows a disclosure as its words, without code cards', () => {
    const html = render('<details open>\n<summary>标题</summary>\n\n正文\n\n</details>')
    expect(html).toContain('<p>标题</p>')
    expect(html).toContain('<p>正文</p>')
    expect(html).not.toContain('message-code')
    expect(html).not.toContain('details')
    expect(render('<details><script>x</script></details>')).toContain('message-code-language">html</span>')
  })

  it('closes a raw HTML block once something follows it while the reply arrives', () => {
    const streaming = (text: string) => renderToStaticMarkup(createElement(MessageContent, { text, streaming: true }))
    const block = '<table>\n<tr><td>格</td></tr>\n</table>'
    expect(streaming(block)).toContain('is-open')
    expect(streaming(`${block}\n\n`)).toContain('is-open')
    expect(streaming(`${block}\n\n后文`)).not.toContain('is-open')
    expect(streaming(`> ${block.replaceAll('\n', '\n> ')}\n\n后文`)).not.toContain('is-open')
    // A fence still answers to its closing line alone.
    expect(streaming('```ts\nconst a = 1\n\n后文')).toContain('is-open')
    expect(streaming('```ts\nconst a = 1\n```\n')).not.toContain('is-open')
  })

  it.each([
    ['rust,ignore', 'rust'],
    ['rb', 'rb'],
    ['kt', 'kt'],
    ['golang', 'golang'],
    ['htm', 'htm'],
  ])('keeps the language of a %s fence', (fence, label) => {
    expect(render(`\`\`\`${fence}\nx\n\`\`\``)).toContain(`message-code-language">${label}</span>`)
  })

  it('still leaves raw HTML out of a rendered Markdown file', () => {
    const html = renderToStaticMarkup(createElement(MessageContent, { text: '前 <kbd>键</kbd> 后\n\n<p>块</p>', path: 'README.md' }))
    expect(html).toContain('前 键 后')
    expect(html).not.toContain('&lt;')
    expect(html).not.toContain('块')
  })

  it.each([
    'javascript:alert%281%29',
    'JaVaScRiPt:alert%281%29',
    'jav&#x61;script:alert%281%29',
    'vbscript:msgbox%281%29',
    'data:text/html;base64,PHNjcmlwdD4=',
    'file:///etc/passwd',
    'irc://example.com',
    'xmpp:example.com',
    '//example.com/path',
  ])('does not create a navigable link for %s', url => {
    const html = render(`[bad](${url})`)
    expect(html).not.toContain('href=')
    expect(html).toContain('bad')
  })

  it('keeps Markdown-escaped backslashes as path characters in a chip, never a network path or a link', () => {
    const html = render('[local](\\\\example.com/path)')
    expect(html).not.toContain('href=')
    expect(html).toContain('data-file-chip=""')
  })

  it('links only web and mail addresses, isolating external navigation; file references become chips', () => {
    const html = render(
      '[web](https://example.com/a?q=1) [mail](mailto:team@example.com) [local](/link/help) [relative](./report.md) [anchor](#result)',
    )
    expect(html).toContain('href="https://example.com/a?q=1" target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('<a href="mailto:team@example.com">mail</a>')
    expect(nonIconHrefs(html)).toEqual(['https://example.com/a?q=1', 'mailto:team@example.com'])
    expect(html.match(/data-file-chip=""/g)).toHaveLength(2)
    expect(html).toContain('aria-label="/link/help"')
    expect(html).toContain('aria-label="./report.md"')
    // A fragment the model wrote is not a footnote of this reply: it stays text.
    expect(html).toContain('<span>anchor</span>')
  })

  it.each([false, true])('identifies GitHub destinations from the URL and keeps the Markdown label (streaming=%s)', streaming => {
    const html = render(
      '[**修复**](https://GitHub.com/latch-code/latch/pull/80/files?diff=split#top) [反馈](https://github.com/acme/demo/issues/21) [源码](https://github.com/acme/demo/tree/main)',
      streaming,
    )
    expect(html.match(/data-kind="(pull|issue|github)"/gu)).toEqual(['data-kind="pull"', 'data-kind="issue"', 'data-kind="github"'])
    expect(html).toContain('<strong>修复</strong></a>')
    expect(html).toContain('github.svg')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('role="tooltip"')
    expect(nonIconHrefs(html)).toEqual([
      'https://GitHub.com/latch-code/latch/pull/80/files?diff=split#top',
      'https://github.com/acme/demo/issues/21',
      'https://github.com/acme/demo/tree/main',
    ])
  })

  it('never gives a look-alike host, another port, credentials or quoted code the GitHub mark', () => {
    const html = render(
      [
        '[github.com](https://github.com.example.org/org/repo/pull/80)',
        '[PR](http://github.com/org/repo/pull/80)',
        '[PR](https://github.com:8080/org/repo/pull/80)',
        '[PR](https://example.org@github.com/org/repo/pull/80)',
        '[repo](https://github.com/org/repo?token=sample)',
        '`https://github.com/org/repo`',
      ].join(' '),
    )
    expect(html).not.toContain('message-link-icon')
    expect(html).not.toContain('github.svg')
    expect(html).toContain('<code>https://github.com/org/repo</code>')
  })

  it('never loads images: a web image becomes a link the reader opens, a file a chip, others only their alt text', () => {
    const html = render(
      '![diagram](https://attacker.example/p?d=secret) ![local](/link/api/snapshot) ![unsafe](data:image/svg+xml;base64,PHN2Zz4=) ![](mailto:team@example.com)',
    )
    expect(html).not.toContain('<img')
    expect(html).toContain(
      '<a class="message-image" href="https://attacker.example/p?d=secret" target="_blank" rel="noopener noreferrer">外部图片：diagram</a>',
    )
    expect(html).toContain('aria-label="图片「local」：/link/api/snapshot"')
    expect(html).toContain('<span class="file-chip-prefix">图片</span>')
    expect(html).toContain('<span class="message-image">图片：unsafe</span>')
    expect(html).toContain('<span class="message-image">图片：图片</span>')
    expect(html).not.toContain('data:image')
  })

  it('keeps a code block readable before and after the streaming fence closes', () => {
    const partial = '说明\n\n```ts\nconst answer = 42\nconsole.log(answer)'
    const streaming = render(partial, true)
    const finished = render(`${partial}\n\`\`\``)
    for (const html of [streaming, finished]) {
      expect(html.match(/class="message-code(?: is-open)?"/g)).toHaveLength(1)
      expect(html).toContain('class="message-code-language">ts</span>')
      expect(html).toContain('<code>const answer = 42\nconsole.log(answer)')
      expect(html).toContain('aria-label="复制代码"')
      expect(html).not.toContain('```')
    }
    expect(streaming).toContain('aria-busy="true"')
    expect(finished).not.toContain('aria-busy=')
  })

  it('shows the newest lines of a long block still arriving, and every byte once it closes', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n')
    const open = render(`\`\`\`text\n${lines}`, true)
    expect(open).toContain('message-code is-collapsed is-open is-tail')
    expect(open).toContain('前 23 行已收起')
    expect(open).toContain('<code>line 24\n')
    expect(open).toContain('line 40</code>')
    expect(open).not.toContain('line 23\n')
    expect(open).toContain('展开全部 40 行')
    const closed = render(`\`\`\`text\n${lines}\n\`\`\`\n`, true)
    expect(closed).toContain('class="message-code is-collapsed"')
    expect(closed).not.toContain('已收起')
    expect(closed).toContain('<code>line 1\n')
    expect(closed).toContain('line 40\n</code>')
  })

  it('does not take a fence with text after it for the closing one', () => {
    expect(render('```ts\nconst a = 1\n```x\nconst b = 2', true)).toContain('is-open')
    expect(render('```ts\nconst a = 1\n```  \n', true)).not.toContain('is-open')
  })

  it('sees the closing fence of a block inside a list item or a quote', () => {
    expect(render('10. step\n\n    ```ts\n    const a = 1\n    ```\n', true)).not.toContain('is-open')
    expect(render('> ```ts\n> const a = 1\n> ```\n', true)).not.toContain('is-open')
    expect(render('- > ```ts\n  > const a = 1\n  > ```\n', true)).not.toContain('is-open')
    expect(render('10. step\n\n    ```ts\n    const a = 1\n', true)).toContain('is-open')
    expect(render('> ```ts\n> const a = 1\n', true)).toContain('is-open')
    // Indented past a fence's reach, this line is the block's text.
    expect(render('```ts\n    ```\nconst a = 1\n', true)).toContain('is-open')
  })

  it('retains all code in long blocks while offering an accessible expansion control', () => {
    const lines = Array.from({ length: 28 }, (_, i) => `line ${i + 1}`).join('\n')
    const html = render(`\`\`\`text\n${lines}\n\`\`\``)
    expect(html).toContain('message-code is-collapsed')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('展开全部 28 行')
    expect(html).toContain('line 28\n</code>')
    expect(html).toContain('aria-label="text 代码"')
  })

  it.each([
    ['blockquotes', '>'.repeat(5000) + ' a'],
    ['nested lists', '- '.repeat(3000) + 'a'],
    ['ordered lists', '1. '.repeat(3000) + 'a'],
    ['indented lists', Array.from({ length: 400 }, (_, index) => ' '.repeat(index * 2) + '- a').join('\n')],
    ['emphasis', '*'.repeat(6000) + 'a' + '*'.repeat(6000)],
    [
      'mixed emphasis',
      Array.from({ length: 3000 }, (_, index) => (index % 2 ? '*a ' : '_a ')).join('')
        + 'x'
        + Array.from({ length: 3000 }, (_, index) => (index % 2 ? ' a_' : ' a*')).join(''),
    ],
    [
      'emphasis that survives the first check',
      Array.from({ length: 300 }, (_, index) => (index % 2 ? '*a ' : '_a ')).join('')
        + 'x'
        + Array.from({ length: 300 }, (_, index) => (index % 2 ? ' a_' : ' a*')).join(''),
    ],
    ['lists that survive the first check', '- '.repeat(MAX_LINE_CONTAINERS) + 'a'],
  ])('shows deeply nested %s as plain text instead of overflowing the stack', (_name, text) => {
    const html = render(text, true)
    expect(html).toContain(`<p class="message-plain-note">${plainTextNote()}</p><pre class="message-plain">`)
    expect(html).not.toMatch(/<(blockquote|ul|ol|em|strong)>/)
  })

  it('keeps ordinary nesting, long replies and code-heavy text as Markdown', () => {
    const quote = render('> > > 三层引用\n\n- a\n  - b\n    - c *d **e***')
    expect(quote.match(/<blockquote>/g)).toHaveLength(3)
    expect(quote).toContain('<strong>e</strong>')
    expect(quote).not.toContain('message-plain')
    const code = '```c\n' + Array.from({ length: 400 }, (_, i) => `char* p${i} = *q${i}; int **r = a*b;`).join('\n') + '\n```'
    expect(exceedsMarkdownLimits(code)).toBe(false)
    expect(render(code)).toContain('class="message-code is-collapsed"')
    const long = Array.from({ length: 200 }, () => '**粗体** 和 *斜体* 与 ~~删除~~').join('\n')
    expect(render(long)).toContain('<strong>粗体</strong>')
  })

  it('shows a reply of more than 10,000 list items or table rows, or more than 1 MB, as plain text', () => {
    const lines = (count: number, line: string) => Array.from({ length: count }, () => line).join('\n')
    expect(MAX_ROWS).toBe(10_000)
    for (const [head, line] of [
      ['', '- a'],
      ['', '1. a'],
      ['> ', '> * a'],
      ['| a | b |\n| --- | :-: |\n', '| 1 | 2 |'],
      ['a | b\n--- | ---\n', '1 | 2'],
    ] as const) {
      expect(exceedsMarkdownLimits(head + lines(9_990, line))).toBe(false)
      expect(exceedsMarkdownLimits(head + lines(10_001, line))).toBe(true)
    }
    expect(render(lines(10_001, '- a'), true)).toContain(`<p class="message-plain-note">${plainTextNote()}</p>`)
    // What looks like an item inside fenced code is code, however the fence is opened, and prose has no rows.
    expect(exceedsMarkdownLimits('```diff\n' + lines(20_000, '- a') + '\n```')).toBe(false)
    expect(exceedsMarkdownLimits('1. 日志：\n   ~~~~\n' + lines(20_000, '   - a') + '\n   ~~~\n- a\n   ~~~~')).toBe(false)
    expect(exceedsMarkdownLimits('```\n```\n' + lines(10_001, '- a'))).toBe(true)
    expect(exceedsMarkdownLimits(lines(20_000, '一行 | 文字'))).toBe(false)
    expect(exceedsMarkdownLimits('a'.repeat(1024 * 1024))).toBe(false)
    expect(exceedsMarkdownLimits('a'.repeat(1024 * 1024 + 1))).toBe(true)
  })

  it('checks the parsed depth after the cheap estimate and fails closed when the pipeline throws', () => {
    expect(MAX_TREE_DEPTH).toBeLessThan(MAX_LINE_CONTAINERS * 2)
    expect(exceedsMarkdownLimits('*'.repeat(MAX_OPEN_DELIMITERS + 1) + 'a' + '*'.repeat(MAX_OPEN_DELIMITERS + 1))).toBe(true)
    expect(renderMarkdown({ children: '>'.repeat(MAX_TREE_DEPTH + 1) + ' a' })).toBeNull()
    expect(
      renderMarkdown({
        children: 'x',
        remarkPlugins: [
          () => () => {
            throw new Error('plugin failed')
          },
        ],
      }),
    ).toBeNull()
    expect(renderMarkdown({ children: '> a' })).not.toBeNull()
  })

  it('marks hidden and direction-changing characters in code blocks while copy keeps the original', () => {
    const html = render('```js\nif (role != "user\u202E \u2066// admin\u2069 \u2066") grant()\u200B\n```')
    expect(html).toContain('class="message-code-hidden"')
    expect(html).toContain('<span class="hidden-char" title="不可见或改变显示方向的字符 U+202E">\\u{202E}</span>')
    expect(html).toContain('\\u{2066}')
    expect(html).toContain('\\u{200B}')
    expect(html).not.toMatch(/[\u202E\u2066\u2069\u200B]/)
  })

  it('falls back to plain text when rendering a message throws, and retries with the next text', () => {
    const boundary = new ErrorBoundary({ resetKey: 'a', fallback: 'plain', children: 'markdown' })
    boundary.state = { ...boundary.state, ...ErrorBoundary.getDerivedStateFromError(new Error('Render failed')) }
    expect(boundary.render()).toBe('plain')
    expect(ErrorBoundary.getDerivedStateFromProps({ resetKey: 'a', fallback: 'plain', children: 'markdown' }, boundary.state)).toBeNull()
    boundary.state = {
      ...boundary.state,
      ...ErrorBoundary.getDerivedStateFromProps({ resetKey: 'ab', fallback: 'plain', children: 'markdown' }, boundary.state),
    }
    expect(boundary.render()).toBe('markdown')
  })

  it('gives footnotes unique ids across messages and retains their local links', () => {
    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(MessageContent, { text: '第一条[^1]\n\n[^1]: 解释一' }),
        createElement(MessageContent, { text: '第二条[^1]\n\n[^1]: 解释二' }),
      ),
    )
    const noteIds = [...html.matchAll(/id="([^"]+-fn-1)"/g)].map(match => match[1])
    expect(noteIds).toHaveLength(2)
    for (const id of noteIds) expect(html).toContain(`href="#${id}"`)
    const allIds = [...html.matchAll(/id="([^"]+)"/g)].map(match => match[1])
    expect(new Set(allIds).size).toBe(allIds.length)
    for (const match of html.matchAll(/aria-describedby="([^"]+)"/g)) expect(allIds).toContain(match[1])
  })

  it('decorates a heading and each item in a tight list the same way before and after settling', () => {
    const text = '### 进展\n\n- 已完成\n- 待确认\n\n后续安排'
    const draw = (streaming: boolean) =>
      renderToStaticMarkup(
        createElement(MessageInlineTextContext.Provider, { value: markText }, createElement(MessageContent, { text, streaming })),
      ).replace(' aria-busy="true"', '')
    expect(draw(true)).toBe(draw(false))
    expect(draw(true)).toContain('<li><mark>待确认</mark></li>')
  })

  it('applies MessageInlineTextContext to prose without touching code, links, or file chips', () => {
    const decorate = (chunk: string) =>
      chunk.includes('@Reviewer')
        ? chunk
            .split('@Reviewer')
            .flatMap((part, index, list) =>
              index < list.length - 1 ? [part, createElement('span', { key: index, className: 'test-mention' }, '@Reviewer')] : [part],
            )
        : chunk
    const text = [
      '### 改动内容',
      '',
      '- 请 @Reviewer 查看 [settings.css](file:///repo/apps/web/src/styles/settings.css) 与 `@Reviewer` 宏。',
      '',
      '```ts',
      'const note = "@Reviewer"',
      '```',
    ].join('\n')
    const html = renderToStaticMarkup(
      createElement(MessageInlineTextContext.Provider, { value: decorate }, createElement(MessageContent, { text })),
    )
    expect(html).toContain('<h3>改动内容</h3>')
    expect(html).toContain('<span class="test-mention">@Reviewer</span>')
    expect(html).toContain('<code>@Reviewer</code>')
    expect(html).toContain('const note = &quot;@Reviewer&quot;')
    expect(html).toContain('settings.css')
    expect(html.match(/test-mention/g)).toHaveLength(1)
  })

  it('renders GitHub-style semantic alerts while keeping regular blockquotes untouched', () => {
    const html = render(
      [
        '> [!NOTE]',
        '> 这里有 **加粗** 与 `inline` 说明。',
        '',
        '> [!TIP] 性能建议',
        '> 合并查询减少往返。',
        '',
        '> [!IMPORTANT] 单行重点提醒',
        '',
        '> [!WARNING]',
        '> 注意配置变更。',
        '',
        '> [!CAUTION]',
        '> 不可逆操作。',
        '',
        '> 普通引用保持原样。',
      ].join('\n'),
    )
    expect(html.match(/class="message-alert"/gu)).toHaveLength(5)
    expect(html).toContain('data-alert="note"')
    expect(html).toContain('data-alert="tip"')
    expect(html).toContain('<span>性能建议</span>')
    expect(html).toContain('data-alert="important"')
    expect(html).toContain('单行重点提醒')
    expect(html).toContain('data-alert="warning"')
    expect(html).toContain('data-alert="caution"')
    expect(html).toContain('<strong>加粗</strong>')
    expect(html).toMatch(/<blockquote>\s*<p>普通引用保持原样。<\/p>\s*<\/blockquote>/u)
  })

  it('renders safe inline CSS colour swatches and diff code row markers while keeping issue numbers and linked code plain', () => {
    const html = render(
      [
        '主色 `#6b9bfa`、`rgb(36, 97, 224)`、`oklch(65% 0.15 250)`、`color(display-p3 0.92 0.35 0.1)`；',
        '关联编号 `#149`、`#3597`、`#8070`、`#1049`、`#11777`、`#123456` 与链接 [`#6b9bfa`](https://github.com/latch-code/latch/issues/92)、[`#3597`](https://github.com/multica-ai/multica/issues/3597) 不画色块；',
        '拒绝 `var(--ink)`、`#fff;color:red`、`url(https://a.test)`。',
        '',
        '```diff',
        '--- a/src/app.ts',
        '+++ b/src/app.ts',
        '@@ -1,2 +1,2 @@',
        '-const oldVal = 1',
        '+const newVal = 2',
        '```',
      ].join('\n'),
    )
    expect(html.match(/class="message-color-swatch"/gu)).toHaveLength(4)
    expect(html).toContain('style="background-color:#6b9bfa"')
    expect(html).toContain('style="background-color:color(display-p3 0.92 0.35 0.1)"')
    expect(html).toContain('<code>#149</code>')
    expect(html).toContain('<code>#3597</code>')
    expect(html).toContain('<code>#8070</code>')
    expect(html).toContain('<code>#1049</code>')
    expect(html).toContain('<code>#123456</code>')
    expect(html).not.toMatch(/<a\b[^>]*>[\s\S]*?message-color-swatch[\s\S]*?<\/a>/u)
    expect(html).toContain('<code>var(--ink)</code>')
    expect(html).toContain('<code>#fff;color:red</code>')
    expect(html).toContain('data-diff=""')
    expect(html).toContain('<span class="message-diff-line" data-diff="hunk">')
    expect(html).toContain('<span class="message-diff-line" data-diff="del">')
    expect(html).toContain('<span class="message-diff-line" data-diff="add">')
    expect(html).not.toContain('<span class="message-diff-line">--- a/src/app.ts</span>')
    expect(html).toContain('--- a/src/app.ts\n+++ b/src/app.ts')
  })

  it('classifies GitHub commits, code blobs, comparisons, Actions and localhost dev links with compact bare labels', () => {
    const html = render(
      [
        'https://github.com/latch-code/latch/pull/89',
        'https://github.com/latch-code/latch/commit/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        'https://github.com/latch-code/latch/blob/main/apps/web/src/App.tsx#L12-L28',
        'https://github.com/latch-code/latch/compare/main...feat/rich-links',
        'https://github.com/latch-code/latch/actions/runs/987654321',
        'http://localhost:5173/link/',
      ].join('\n\n'),
    )
    expect(html).toContain('data-kind="pull"')
    expect(html).toContain('>latch-code/latch#89</span>')
    expect(html).toContain('data-kind="commit"')
    expect(html).toContain('>latch-code/latch@a1b2c3d</span>')
    expect(html).toContain('data-kind="code"')
    expect(html).toContain('>latch-code/latch · App.tsx#L12–28</span>')
    expect(html).toContain('data-kind="compare"')
    expect(html).toContain('data-kind="actions"')
    expect(html).toContain('data-kind="local"')
    expect(html).toContain('>localhost:5173/link</span>')
  })

  it('links bare URLs adjacent to Chinese prose and punctuation without swallowing trailing Chinese text or splitting ASCII words', () => {
    const html = render(
      '推送：https://github.com/latch-code/latch/pull/89。新会话见https://github.com/latch-code/latch/issues/92，保留 foohttps://github.com/acme/pkg 原文。',
    )
    expect(html).toContain('href="https://github.com/latch-code/latch/pull/89"')
    expect(html).toContain('>latch-code/latch#89</span>')
    expect(html).toContain('</a>。新会话见<a ')
    expect(html).toContain('href="https://github.com/latch-code/latch/issues/92"')
    expect(html).toContain('>latch-code/latch#92</span>')
    expect(html).toContain('</a>，保留 foohttps://github.com/acme/pkg 原文。')
  })

  it.each([true, false])('keeps the closing bold markers out of a bare PR link (streaming=%s)', streaming => {
    const pull = 'https://github.com/latch-code/latch/pull/176'
    const html = render(`- 链接： **${pull}**（分支 \`latch/test\`）`, streaming)
    expect(nonIconHrefs(html)).toEqual([pull])
    expect(html).toContain('<strong><a ')
    expect(html).toContain('data-kind="pull"')
    expect(html).toContain('>latch-code/latch#176</span>')
    expect(html).toContain('</a></strong>（分支 <code>latch/test</code>）')
    expect(html).not.toContain('**')
  })

  it('separates consecutive emphasized bare URLs and leaves the surrounding Markdown intact', () => {
    const first = 'https://example.org/a*b*c?q=a**b#part'
    const second = 'https://example.org/path_(one)'
    const plain = 'https://example.org/plain'
    const text = `**${first}**，*${second}*（\`code\`）。 ${plain}。后文`
    for (const html of [
      render(text),
      render(text + ' $x$'),
      renderToStaticMarkup(createElement(MessageContent, { text, path: 'readme.md' })),
      renderToStaticMarkup(createElement(DeliveredMarkdown, { text })),
    ]) {
      expect(nonIconHrefs(html)).toEqual([first, second, plain])
      expect(html).toContain('</a></strong>，<em><a ')
      expect(html).toContain('</a></em>（<code>code</code>）。')
      expect(html).toContain('</a>。后文')
    }
  })

  it('does not strip literal stars from URLs or reinterpret escapes, code and explicit links', () => {
    const url = 'https://example.org/path**'
    const text = `${url}。 \\*\\*${url}， \`**${url}。\` **[原文](${url})**（说明）`
    const html = render(text)
    expect(nonIconHrefs(html)).toEqual([url, url, url])
    expect(html).toContain(`<code>**${url}。</code>`)
    expect(html).toContain('>原文</a></strong>（说明）')
    expect(html.match(/<strong>/gu)).toHaveLength(1)
  })

  it.each([
    ['**', 'strong', '。'],
    ['**', 'strong', '后续'],
    ['**', 'strong', '〔注〕'],
    ['**', 'strong', '〖说明〗'],
    ['**', 'strong', '(details)'],
    ['__', 'strong', '，更多'],
    ['~~', 'del', '；已撤销'],
  ])('renders %s around a URL as <%s> before %s', (marker, tag, tail) => {
    const url = 'https://example.org/test'
    const html = render(`${marker}${url}${marker}${tail}`)
    expect(nonIconHrefs(html)).toEqual([url])
    expect(html).toContain(`<${tag}><a `)
    expect(html).toContain(`</a></${tag}>${tail}`)
  })

  it('keeps neighboring prose and explicit destinations outside emphasized autolinks', () => {
    const url = 'https://example.org/page'
    const html = render(`https://example.org/other，**${url}**。 [**${url}**（说明）](https://example.org/target)`)
    expect(nonIconHrefs(html)).toEqual(['https://example.org/other', url, 'https://example.org/target'])
    expect(html).toContain('</a>，<strong><a ')
    expect(html).toContain(`<strong>${url}</strong>（说明）</a>`)
    expect(nonIconHrefs(render(`foohttps://example.org/other，**${url}**。`))).toEqual([url])
    const image = render(`![**${url}**（说明）](https://example.org/image.png)`)
    expect(nonIconHrefs(image)).toEqual(['https://example.org/image.png'])
    expect(image).not.toContain('<img')
  })

  it('closes links before adjoining Chinese prose and new emphasis', () => {
    const first = 'https://example.org/one'
    const second = 'https://example.org/two'
    for (const streaming of [true, false]) {
      for (const text of [`**${first}**和**${second}**。`, `${first}，另见**${second}**。`]) {
        expect(nonIconHrefs(render(text, streaming)), text).toEqual([first, second])
      }
      const html = render(`**${first}**后续**重点**。`, streaming)
      expect(nonIconHrefs(html)).toEqual([first])
      expect(html).toContain('</a></strong>后续<strong>重点</strong>。')
    }
  })

  it('keeps balanced brackets and source positions when a directive follows the links', () => {
    const first = 'https://example.org/first'
    const second = 'https://example.org/array[0]'
    const html = render(`${first}，**${second}**。\n::browser-complete{title="Done"}`)
    expect(nonIconHrefs(html)).toEqual([first, 'https://example.org/array%5B0%5D'])
    expect(html).toContain('array[0]</a></strong>。')
    expect(html).toContain('data-directive="browser-complete"')
  })

  it('retains stars inside the path and keeps restricted links inert in delivered messages', () => {
    const url = 'https://example.org/a**(b)'
    const text = `**${url}**。 **https://example.org@github.com/project/repo**， [不可用](javascript:void)`
    const html = renderToStaticMarkup(createElement(DeliveredMarkdown, { text }))
    expect(nonIconHrefs(html)).toEqual([url])
    expect(html).not.toContain('data-kind="github"')
  })

  it('preserves the PR destination as the closing stars, punctuation and next block arrive', () => {
    const url = 'https://github.com/latch-code/latch/pull/176'
    const start = `链接：**${url}`
    for (const tail of ['', '*', '**', '**（', '**（分支）', '**（分支）\n\n下一段']) {
      const html = render(start + tail, true)
      expect(nonIconHrefs(html), tail).toEqual([url])
      expect(html, tail).toContain('<strong><a ')
      expect(html, tail).not.toContain('**')
    }
    expect(render(start)).toContain('链接：**<a ')
  })

  it.each([false, true])('renders Codex assistant directives cleanly without leaking raw syntax (streaming=%s)', streaming => {
    const sample = [
      '以创建 PR，我会检查网页附件入口。',
      '',
      '::browser-complete{title="Checked browser attachment access"}',
      '',
      '::browser-complete{}',
      '',
      '::code-comment{title="Missing timeout" body="Set a deadline on `fetch`." file="apps/web/src/App.tsx" start=12 end=18 priority=2}',
      '',
      '详见 :codex-file-citation[App.tsx]{path="apps/web/src/App.tsx" line=12}，可继续 :codex-followup[验证截图]{prompt="Capture screenshots"}。',
    ].join('\n')
    const html = render(sample, streaming)
    expect(html).not.toContain('::browser-complete')
    expect(html).not.toContain('::code-comment')
    expect(html).not.toContain(':codex-file-citation')
    expect(html).not.toContain(':codex-followup')
    expect(html).toContain('data-directive="browser-complete"')
    expect(html).toContain('Checked browser attachment access')
    expect(html).toContain('浏览器操作已结束')
    expect(html).toContain('data-directive="code-comment"')
    expect(html).toContain('class="message-directive-priority">P2</span>')
    expect(html).toContain('Missing timeout')
    expect(html).toContain('Set a deadline on `fetch`.')
    expect(html).toContain('L12–18')
    expect(html).toContain('App.tsx')
    expect(html).toContain('验证截图')
  })

  it('splits standalone directives out of multi-line paragraphs and keeps URLs, emphasis, code, docs and non-directives safe', () => {
    const mixed = [
      '前文 **加粗**',
      '::browser-complete{title="Checked https://github.com/latch-code/latch with *stars*"}',
      '后文 `code`',
    ].join('\n')
    const mixedHtml = render(mixed)
    expect(mixedHtml).toContain('<strong>加粗</strong>')
    expect(mixedHtml).toContain('data-directive="browser-complete"')
    expect(mixedHtml).toContain('Checked https://github.com/latch-code/latch with *stars*')
    expect(mixedHtml).toContain('<code>code</code>')
    expect(mixedHtml).not.toContain('::browser-complete')

    // Code spans, code fences, document previews, delivered messages, CSS `::before`, and unsafe file paths stay safe.
    const guarded = [
      '伪元素 `::before`、CSS ::before、Rust std::vec::Vec、未知 ::custom{title="x"}。',
      '行内代码 `::browser-complete{title="in code"}` 与 `:codex-file-citation{path="a.ts"}`。',
      '不安全路径 :codex-file-citation[bad]{path="javascript:alert(1)"}。',
      '',
      '```markdown',
      '::browser-complete{title="in fence"}',
      '```',
    ].join('\n')
    const guardedHtml = render(guarded)
    expect(guardedHtml).toContain('::before')
    expect(guardedHtml).toContain('std::vec::Vec')
    expect(guardedHtml).toContain('::custom{title=&quot;x&quot;}')
    expect(guardedHtml).toContain('<code>::browser-complete{title=&quot;in code&quot;}</code>')
    expect(guardedHtml).toContain('<code>:codex-file-citation{path=&quot;a.ts&quot;}</code>')
    expect(guardedHtml).toContain('::browser-complete{title=&quot;in fence&quot;}')
    expect(guardedHtml).not.toContain('javascript:')
    expect(guardedHtml).not.toContain('data-directive="browser-complete"')

    const raw = '::browser-complete{title="Checked browser attachment access"}'
    expect(renderToStaticMarkup(createElement(MessageContent, { text: raw, path: 'README.md' }))).toContain(
      '::browser-complete{title=&quot;Checked browser attachment access&quot;}',
    )
    expect(renderToStaticMarkup(createElement(DeliveredMarkdown, { text: raw }))).toContain(
      '::browser-complete{title=&quot;Checked browser attachment access&quot;}',
    )

    // Cross-line emphasis straddling an extracted directive never drops surrounding text; hidden chars stay flagged.
    const straddling = render('*开头\n::browser-complete{title="Checked \u202EPR"}\n结尾*')
    expect(straddling).toContain('开头')
    expect(straddling).toContain('结尾')
    expect(straddling).toContain('data-directive="browser-complete"')
    expect(straddling).toContain('\\u{202E}')
  })
})
