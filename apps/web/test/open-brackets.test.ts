import { renderToStaticMarkup } from 'react-dom/server'
import Markdown, { type Options } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { expect, it } from 'vitest'
import { forAll, gen } from '@latch-code/testkit/property'
import { gfm } from '../src/markdown/gfm.ts'

type Plugins = NonNullable<Options['remarkPlugins']>
const stock: Plugins = [[remarkGfm, { singleTilde: false }]]
const html = (children: string, remarkPlugins: Plugins) => renderToStaticMarkup(Markdown({ children, remarkPlugins }))

it('renders addresses, brackets and footnotes as the extension it answers for does', () => {
  const parts = [
    '[', ']', '![', '![^a]', '[^a]', '[^b', '(x)', '[x]', '(', ')', '\\[', '\\]', '`]`', '*', ' ', '\n', '，',
    'www.example.com', 'https://example.com/a_b', 'me@example.com', 'word', '<https://example.org>', '\n\n- ', '\n\n> ',
  ] // prettier-ignore
  const notes = '\n\n[^a]: 注 www.example.com\n\n[x]: https://example.net'
  forAll(gen.array(gen.constantFrom(...parts), { max: 14 }), pieces => {
    const text = pieces.join('') + notes
    expect(html(text, [gfm])).toBe(html(text, stock))
  })
  expect(html('![^a] 与 [^a]' + notes, [gfm])).toMatch(/data-footnote-ref/u)
})

it('reads back over no more than it has read when a paragraph twice as long comes', () => {
  /** How often an event of the paragraph was looked at while `text` was parsed. */
  const reads = (text: string, plugins: Plugins) => {
    let count = 0
    const counted = new WeakSet<object>()
    const counter = {
      tokenize(this: { events: object }, _effects: unknown, _ok: unknown, nok: unknown) {
        if (!counted.has(this)) {
          counted.add(this)
          this.events = new Proxy(this.events, {
            get(target, key, receiver) {
              if (typeof key === 'string' && /^\d+$/u.test(key)) count++
              return Reflect.get(target, key, receiver) as unknown
            },
          })
        }
        return nok
      },
    }
    const plugin = function (this: { data(): { micromarkExtensions?: unknown[] } }) {
      this.data().micromarkExtensions!.push({ text: { 91: counter, 93: counter } })
    }
    Markdown({ children: text, remarkPlugins: [...plugins, plugin as never] })
    return count
  }
  const inputs = [
    (size: number) => '[' + 'the quick brown fox '.repeat(size),
    (size: number) => ']'.repeat(size * 4),
    (size: number) => '{"list":[' + '{"url":"www.example.com/a","n":1},'.repeat(size / 2),
  ]
  for (const input of inputs) {
    expect(reads(input(100), [gfm])).toBeGreaterThan(0)
    expect(reads(input(200), [gfm]) / reads(input(100), [gfm])).toBeLessThan(2.2)
    // What it answers for reads four times as much.
    expect(reads(input(200), stock) / reads(input(100), stock)).toBeGreaterThan(2.5)
  }
})
