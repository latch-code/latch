import type { Options } from 'react-markdown'
import { WEB_LINK_BOUNDARY, webLinks } from '../webLinks.ts'
import { isEmphasisPunctuation } from './quotedEmphasis.ts'

type RemarkPlugins = NonNullable<Options['remarkPlugins']>

// Local to this extension. On micromark upgrades check the delimiter and label
// state against the escaped-marker, image and nested-link regression cases.
type State = (code: number | null) => State | undefined
type LinkToken = 'literalAutolink' | 'literalAutolinkHttp'
interface Effects {
  enter(type: LinkToken): void
  consume(code: number): void
  exit(type: LinkToken): void
}
interface Tokenizer {
  now(): { offset: number }
  events: [string, { _open?: boolean; start: { offset: number } }][]
  _labelStarts?: { _balanced?: boolean }[]
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const BEFORE_WRAPPED_URL = new RegExp(`^${CJK.source}*[*_~]{1,3}https?://`, 'iu')

// Scan each address once. Re-scanning to the end on every partial "http://" is
// quadratic, particularly while a reply is still arriving.
function candidates(source: string) {
  const links = new Map<number, { end: number; opener: number }>()
  const scheme = /(\*{1,3}|_{1,3}|~~|\b)https?:\/\/(?=[\p{L}\p{N}[])/giu
  for (let match = scheme.exec(source); match; match = scheme.exec(source)) {
    const marker = match[1]
    const start = match.index + marker.length
    let i = scheme.lastIndex
    let end: number | undefined
    while (i < source.length) {
      const char = source[i]
      if (WEB_LINK_BOUNDARY.test(char)) {
        // GFM may also consume the next opener in URL，另见**URL**。
        if (!marker && !/\s/u.test(char) && BEFORE_WRAPPED_URL.test(source.slice(i + 1))) end = i
        break
      }
      if (char !== marker[0]) {
        i++
        continue
      }
      const at = i
      while (source[i] === char) i++
      if (i - at !== marker.length) continue
      const next = source[i]
      if (!next || /\s/u.test(next)) {
        end = undefined // Already handled by GFM.
        break
      }
      if (WEB_LINK_BOUNDARY.test(next) || isEmphasisPunctuation(next) || CJK.test(next)) {
        end = at
        break
      }
      // A parenthesized path can still be followed by the real closing marker.
      if (next === '(') end ??= at
    }
    scheme.lastIndex = i
    if (end === undefined) continue
    const link = webLinks(source.slice(start, end))[0]
    if (link?.start === 0 && link.end === end - start) links.set(start, { end, opener: match.index })
  }
  return links
}

// GFM reads through the closing ** in **https://example.org/1**（说明）.
// Emit the usual GFM tokens for just the URL, retaining source positions and
// leaving the closing delimiter and following prose to the Markdown parser.
export function withEmphasizedAutolinks(plugins: RemarkPlugins, source: string): RemarkPlugins {
  if (!/[*_~]https?:\/\//iu.test(source)) return plugins
  const links = candidates(source)
  if (!links.size) return plugins

  function tokenize(this: Tokenizer, effects: Effects, ok: State, nok: State): State {
    const start = this.now().offset
    const link = links.get(start)
    if (!link) return nok
    // As in GFM, never start a link inside a Markdown link or image label.
    const { _labelStarts: labels } = this
    if (labels?.some(({ _balanced: balanced }) => !balanced)) return nok
    if (link.opener !== start) {
      const { _open: open, start: before } = this.events.at(-1)?.[1] ?? {}
      if (!open || before?.offset !== link.opener) return nok
    }

    let index = start
    effects.enter('literalAutolink')
    effects.enter('literalAutolinkHttp')
    const address: State = code => {
      if (index === link.end) {
        effects.exit('literalAutolinkHttp')
        effects.exit('literalAutolink')
        return ok(code)
      }
      if (code === null || code !== source.charCodeAt(index)) return nok(code)
      effects.consume(code)
      index++
      return address
    }
    return address
  }

  const extension = { text: { ['H'.charCodeAt(0)]: { tokenize }, ['h'.charCodeAt(0)]: { tokenize } } }
  return [
    ...plugins,
    function (this: { data(): object & { micromarkExtensions?: unknown[] } }) {
      const data = this.data()
      data.micromarkExtensions = [...(data.micromarkExtensions ?? []), extension]
    },
  ]
}
