import { expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { reviewNotesMessage } from '@latch-code/protocol'
import { UserText } from '../src/components/MentionedText.tsx'
import { fencedParts } from '../src/conversation/fencedParts.ts'

it('cuts a sent line feedback at its quoted lines, so they show as code and not as fences', () => {
  const text = reviewNotesMessage([
    {
      path: 'src/a.ts',
      range: { start: 3, end: 4 },
      side: 'new',
      anchor: { lines: ['const a = `x`', 'call(a)'] } as never,
      text: '这里改成常量',
    },
  ])
  const parts = fencedParts(text)
  expect(parts.filter(part => part.kind === 'code')).toEqual([
    { kind: 'code', text: 'const a = `x`\ncall(a)', from: text.indexOf('const') },
  ])
  expect(parts.map(part => part.text).join('')).not.toContain('```')
  expect(parts.at(-1)).toEqual({ kind: 'text', text: '这里改成常量', from: text.indexOf('这里') })
})

it('keeps a fence that never closes, or a shorter closing run, as typed', () => {
  expect(fencedParts('看这个\n```ts\nopen')).toEqual([{ kind: 'text', text: '看这个\n```ts\nopen', from: 0 }])
  expect(fencedParts('````\na\n```\n````')).toEqual([{ kind: 'code', text: 'a\n```', from: 5 }])
  expect(fencedParts('plain `code` text')).toEqual([{ kind: 'text', text: 'plain `code` text', from: 0 }])
})

it('links web addresses in sent prose while preserving the surrounding text and fenced code', () => {
  const first = 'https://example.com/评测/sets?id=42&tab=ui#scores'
  const second = 'http://[::1]:8080/wiki/Path_(example)'
  const text = [`**看**：${first}，以及 (${second}).`, '```', first, '```'].join('\n')
  const html = renderToStaticMarkup(createElement(UserText, { text }))
  const shown = first.replace('&', '&amp;')
  expect(html).toContain(`**看**：<a href="${shown}" target="_blank" rel="noopener noreferrer">${shown}</a>，以及 (`)
  expect(html).toContain(
    `href="${second}" target="_blank" rel="noopener noreferrer" data-icon-link="" data-local-link="" data-compact-link=""`,
  )
  expect(html).toContain('<span class="message-link-compact" aria-hidden="true">[::1]:8080/wiki/Path_(example)</span>')
  expect(html).toContain(`<span class="prompt-chip-token">${second}</span>`)
  expect(html).toContain(`<pre class="user-code"><code>${shown}</code></pre>`)
})

it('shortens bare GitHub and long web URLs in user bubbles while keeping the raw URL in the copy token and inline code literal', () => {
  const issue = 'https://github.com/latch-code/latch/issues/92'
  const longUrl = 'https://review.example.org/regression/sets/00000000-1111-4222-8333-444444444444'
  const text = `请看 ${issue}、${longUrl}，主色 \`#6b9bfa\`，编号 \`#3597\` / \`#123456\` / \` #6b9bfa \`，命令 \`curl https://github.com/org/repo\``
  const html = renderToStaticMarkup(createElement(UserText, { text }))
  expect(html).toContain(`href="${issue}"`)
  expect(html).toContain('<span class="message-link-compact" aria-hidden="true">latch-code/latch#92</span>')
  expect(html).toContain(`<span class="prompt-chip-token">${issue}</span>`)
  expect(html).toContain('<span class="message-link-compact" aria-hidden="true">review.example.org/…/00000000-11…333-444444444444</span>')
  expect(html).toContain(`<span class="prompt-chip-token">${longUrl}</span>`)
  expect(html.match(/class="message-color-swatch"/gu)).toHaveLength(1)
  expect(html).toContain(
    '<code class="user-inline-code message-color-code"><span class="message-color-head"><span class="message-color-swatch" style="background-color:#6b9bfa" aria-hidden="true"></span>#6b9bfa</span></code>',
  )
  expect(html).toContain('<code class="user-inline-code">#3597</code>')
  expect(html).toContain('<code class="user-inline-code">#123456</code>')
  expect(html).toContain('<code class="user-inline-code"> #6b9bfa </code>')
  expect(html).toContain('<code class="user-inline-code">curl https://github.com/org/repo</code>')
  expect(html).not.toContain('href="https://github.com/org/repo"')
})

it('keeps malformed addresses, credentials and non-web schemes as text', () => {
  const text = 'file:///tmp/test javascript:alert(1) www.example.com https://:80 https://name:pass@example.com https://example.com\\bad'
  expect(renderToStaticMarkup(createElement(UserText, { text }))).toBe(text)
})

it('keeps pairing links, token parameters and recognized keys out of link destinations', () => {
  const text = ['https://example.com/#pair=sample', 'https://example.com/?id=1&token=sample', 'https://example.com/sk-' + 'x'.repeat(24)]
  for (const address of text)
    expect(renderToStaticMarkup(createElement(UserText, { text: address }))).toBe(address.replaceAll('&', '&amp;'))
})

it('renders reply citations only outside fenced code in a sent message', () => {
  const marker = '[引用回复 session/example@0]'
  const text = [
    '[引用回复 session/first@12]\n> 引用前文',
    reviewNotesMessage([
      {
        path: 'example.md',
        range: { start: 1, end: 3 },
        side: 'new',
        anchor: { lines: ['```', marker, '> 示例文字'] } as never,
        text: '请保留原示例',
      },
    ]),
    '[引用回复 session/last@25]\n> 引用后文\n> ```',
  ].join('\n\n')
  const html = renderToStaticMarkup(createElement(UserText, { text }))
  expect(html).toContain('<pre class="user-code"><code>```\n' + marker + '\n&gt; 示例文字</code></pre>')
  expect(html.match(/class="user-reply-quote"/gu)).toHaveLength(2)
  expect(html).toContain('<span class="user-reply-quote-text">引用前文</span>')
  expect(html).toContain('<span class="user-reply-quote-text">引用后文\n```</span>')
})

it('keeps file chips, reply citations and ordinary code alongside multiple terminal excerpts', () => {
  const fence = '`'.repeat(3)
  const source = (label: string, body: string) => [label, fence + 'text', body, fence].join('\n')
  const text = [
    '看 @web:report.txt',
    source('终端 1 · 最近报错', 'Error: @web:report.txt\n    at a()'),
    '[引用回复 session/message@0]\n> 原句',
    source('Terminal 2 · Latest error', 'Error: file\u202Ename'),
    fence,
    'code sample',
    fence,
  ].join('\n')
  const html = renderToStaticMarkup(createElement(UserText, { text, refs: [{ root: 'web', path: 'report.txt' }] }))
  expect(html.match(/<figure /gu)).toHaveLength(2)
  expect(html.match(/class="file-chip prompt-chip"/gu)).toHaveLength(1)
  expect(html).toContain('Error: @web:report.txt')
  expect(html).toContain('<span class="user-reply-quote-text">原句</span>')
  expect(html).toContain('<pre class="user-code"><code>code sample</code></pre>')
  expect(html).toContain('class="hidden-char"')
  expect(html).not.toContain('\u202E')
  expect(html).not.toContain(fence)
})

it('renders SSH terminal excerpts in sent user bubbles with terminal chrome and non-link semantic token spans', () => {
  const fence = '`'.repeat(3)
  const text = [
    '帮我看下远端启动输出：',
    'SSH · devbox-gpu · 终端 2（较早的输出未包含）',
    fence + 'text',
    'zengwenjie.paq@n37-028-098:~/Workspaces/ml-trainer$ npm run dev',
    '  VITE v6.2.0  ready in 148 ms',
    '  ➜  Local:   http://localhost:5173/',
    '  Authorization: Bearer [已隐藏]',
    fence,
  ].join('\n')
  const html = renderToStaticMarkup(createElement(UserText, { text }))
  expect(html).toContain('<figure class="sent-terminal-excerpt">')
  expect(html).toContain('SSH · devbox-gpu · 终端 2<small>（较早的输出未包含）</small>')
  expect(html).toContain('<span class="sent-terminal-user">zengwenjie.paq@n37-028-098</span>')
  expect(html).toContain('<span class="sent-terminal-cwd">~/Workspaces/ml-trainer</span>')
  expect(html).toContain('<span class="sent-terminal-addr">http://localhost:5173/</span>')
  expect(html).toContain('<span class="sent-terminal-redacted">[已隐藏]</span>')
  expect(html).not.toContain('<a ')
  expect(html).not.toContain(fence)
})

it('absorbs structural framing breaks around a reply quote while retaining outer and extra blank lines', () => {
  const text = '\n前文\n\n[引用回复 session/message@0]\n> 原句\n\n后文\n'
  expect(renderToStaticMarkup(createElement(UserText, { text }))).toBe(
    '\n前文<span class="user-reply-quote" data-preceded="" data-followed=""><span class="user-reply-quote-text">原句</span></span>后文\n',
  )
  const extra = '前文\n\n\n[引用回复 session/message@0]\n> 原句\n\n\n后文'
  expect(renderToStaticMarkup(createElement(UserText, { text: extra }))).toBe(
    '前文\n<span class="user-reply-quote" data-preceded="" data-followed=""><span class="user-reply-quote-text">原句</span></span>\n后文',
  )
  expect(renderToStaticMarkup(createElement(UserText, { text: 'before\n```ts\nlet i = 0\n```\nafter' }))).toBe(
    'before<pre class="user-code"><code>let i = 0</code></pre>after',
  )
})
