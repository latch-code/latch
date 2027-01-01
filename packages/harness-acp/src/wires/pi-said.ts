/** What a pi extension writes into the session: its notices and its own messages, whole as far as a session keeps them. */
import { clip, TOOL_TEXT_LIMIT, truncateUnits } from '../mapping.ts'
import { isRecord } from './process.ts'

/** What one notice of a session holds (`runtime.ts`), and how many one message of an extension becomes. */
const TITLE_MAX = 300
const DESCRIPTION_MAX = 2000
const NOTICES_MAX = 8
const IMAGES_MAX = 8

/** The text up to `max`, ended at a line or else a space where there is one, so a link in it stays whole; then the rest. */
function cut(text: string, max: number): [string, string] {
  if (text.length <= max) return [text, '']
  const head = text.slice(0, max + 1)
  const at = Math.max(head.lastIndexOf('\n'), 0) || head.search(/\s\S*$/u)
  if (at > 0) return [text.slice(0, at).trimEnd(), text.slice(at).trim()]
  // Never between the halves of one character.
  const end = /[\ud800-\udbff]/u.test(text[max - 1]!) ? max - 1 : max
  return [text.slice(0, end), text.slice(end)]
}

/** One `notify` as notices: its first line, then the rest, and further ones for what no single notice holds. */
export function piNotices(message: string): Array<{ title: string; description?: string }> {
  const text = message.trim()
  if (!text) return []
  const line = text.indexOf('\n')
  const first = line < 0 ? text : text.slice(0, line).trimEnd()
  const titled = first.length <= TITLE_MAX
  const title = titled ? first : '扩展的消息'
  let rest = titled ? text.slice(first.length).trim() : text
  if (!rest) return [{ title }]
  const notices: Array<{ title: string; description?: string }> = []
  while (rest && notices.length < NOTICES_MAX) {
    const [description, after] = cut(rest, DESCRIPTION_MAX)
    notices.push({ title: notices.length ? '接上一条' : title, description })
    rest = after
  }
  if (rest) {
    const last = notices.at(-1)!
    last.description = truncateUnits(`${last.description!}\n…`, DESCRIPTION_MAX)
  }
  return notices
}

/** The content of a message an extension wrote for the person (`display`), as a reply's content; none for any other. */
export function customContent(message: Readonly<Record<string, unknown>>): Array<Record<string, unknown>> {
  if (message.role !== 'custom' || message.display !== true) return []
  const { content } = message
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []
  const text = blocks
    .flatMap(item => (isRecord(item) && item.type === 'text' && typeof item.text === 'string' ? [item.text] : []))
    .join('\n\n')
  const images = blocks
    .flatMap(item =>
      isRecord(item) && item.type === 'image' && typeof item.data === 'string' && typeof item.mimeType === 'string'
        ? [{ type: 'image', data: item.data, mimeType: item.mimeType }]
        : [],
    )
    .slice(0, IMAGES_MAX)
  return [...(text.trim() ? [{ type: 'text', text: clip(text, TOOL_TEXT_LIMIT) }] : []), ...images]
}
