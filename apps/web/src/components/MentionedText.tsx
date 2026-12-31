import { createContext, Fragment, memo, useContext, useMemo, type ReactNode } from 'react'
import { Text } from '@codemirror/state'
import { CornerUpLeft } from 'lucide-react'
import { DispatchDraftCard } from '../composer/DispatchDraftCard.tsx'
import { mayHaveDispatch, type DispatchBlock } from '../composer/dispatchDraft.ts'
import { readReferenceExcerpts } from '../composer/referenceExcerpts.ts'
import { isFileReference, type FileMention } from '@latch-code/protocol'
import { Icon, TerminalGlyph, Tooltip } from '@latch-code/ui'
import { classifyTerminalLine, terminalExcerpts, terminalLineSpans, type TerminalExcerpt } from '../composer/terminalExcerpt.ts'
import { fencedParts } from '../conversation/fencedParts.ts'
import { QUOTE_COPY, ReplyQuoteSource } from '../conversation/ReplyQuoteControl.tsx'
import { replyQuotes, type ReplyQuote } from '../conversation/replyQuote.ts'
import { useLocale } from '../core/i18n.ts'
import { mentionRange } from '../fileMentions.ts'
import { parseInlineColor } from '../markdown/inlineColor.ts'
import { webLinks } from '../webLinks.ts'
import { promptChips, type PromptCatalogue } from '../composer/prompt-tokens.ts'
import { PromptChipView } from '../composer/PromptChip.tsx'
import { FileChip } from './FileChip.tsx'
import { InlineColorCode } from './InlineColorCode.tsx'
import { MessageLink } from './MessageLink.tsx'
import { escapeHiddenCharacters, VisibleText } from './VisibleText.tsx'

/** The session's skills, commands and team members, so a sent message draws its tokens as the input drew them. */
export const SentCatalogue = createContext<PromptCatalogue>({})

const stripLeadingBreak = (value: string) => value.replace(/^\n\n?/u, '')
const stripTrailingBreak = (value: string) => value.replace(/\n\n?$/u, '')

function quotePreviewLabel(text: string): string {
  const flat = escapeHiddenCharacters(text).replace(/\s+/gu, ' ').trim()
  return flat.length > 120 ? `${flat.slice(0, 119)}…` : flat
}

const ReplyQuoteBlock = memo(function ReplyQuoteBlock({
  quote,
  preceded,
  followed,
}: {
  quote: ReplyQuote
  preceded: boolean
  followed: boolean
}) {
  useLocale()
  const source = useContext(ReplyQuoteSource)
  return (
    <QuoteBlock
      text={quote.text}
      preceded={preceded}
      followed={followed}
      action={
        source?.id === quote.sessionId ? { tip: QUOTE_COPY.source, label: QUOTE_COPY.sourceFor, open: () => source.open(quote) } : undefined
      }
    />
  )
})

export function QuoteBlock({
  text,
  preceded,
  followed,
  action,
}: {
  text: string
  preceded?: boolean
  followed?: boolean
  action: { tip: string; label(excerpt: string): string; open(button: HTMLButtonElement): void } | undefined
}) {
  const spacing = {
    'data-preceded': preceded ? '' : undefined,
    'data-followed': followed ? '' : undefined,
  }
  const content = (
    <span className="user-reply-quote-text">
      <VisibleText text={text} />
    </span>
  )
  if (!action) {
    return (
      <span className="user-reply-quote" {...spacing}>
        {content}
      </span>
    )
  }
  return (
    <Tooltip content={action.tip} describe={false}>
      <button
        type="button"
        className="user-reply-quote"
        {...spacing}
        aria-label={action.label(quotePreviewLabel(text))}
        onClick={event => action.open(event.currentTarget)}>
        {content}
        <span className="user-reply-quote-jump" aria-hidden="true">
          <Icon icon={CornerUpLeft} size={12} />
        </span>
      </button>
    </Tooltip>
  )
}

function SentTerminalLine({ line }: { line: string }) {
  const tone = classifyTerminalLine(line)
  if (tone === 'stack') {
    return (
      <span className="sent-terminal-stack">
        <VisibleText text={line} />
      </span>
    )
  }
  if (tone === 'error') {
    return (
      <span className="sent-terminal-error">
        <VisibleText text={line} />
      </span>
    )
  }
  const spans = terminalLineSpans(line)
  if (spans.length === 0) return <VisibleText text={line} />
  const parts: Array<{ key: string; text: string; kind?: string }> = []
  let cursor = 0
  for (const span of spans) {
    if (span.from > cursor) parts.push({ key: `t-${cursor}`, text: line.slice(cursor, span.from) })
    parts.push({ key: `s-${span.from}`, text: line.slice(span.from, span.to), kind: span.kind })
    cursor = span.to
  }
  if (cursor < line.length) parts.push({ key: `t-${cursor}`, text: line.slice(cursor) })
  return (
    <>
      {parts.map(part =>
        part.kind ? (
          <span key={part.key} className={`sent-terminal-${part.kind}`}>
            <VisibleText text={part.text} />
          </span>
        ) : (
          <VisibleText key={part.key} text={part.text} />
        ),
      )}
    </>
  )
}

function TerminalExcerptView({ excerpt }: { excerpt: TerminalExcerpt }) {
  return (
    <figure className="sent-terminal-excerpt">
      <figcaption>
        <Icon icon={TerminalGlyph} size={14} />
        <VisibleText text={excerpt.label} />
        {excerpt.notes && (
          <small>
            <VisibleText text={excerpt.notes} />
          </small>
        )}
      </figcaption>
      <pre>
        <code>
          {excerpt.body.split('\n').map((line, index) => (
            <Fragment key={index}>
              {index > 0 && '\n'}
              <SentTerminalLine line={line} />
            </Fragment>
          ))}
        </code>
      </pre>
    </figure>
  )
}

/** Terminal output is literal, even when the shell prints something that looks like an actionable reference. */
export const UserText = memo(function UserText({ text, refs }: { text: string; refs?: readonly FileMention[] }) {
  const parts = useMemo(() => {
    const dispatches = mayHaveDispatch(text) ? readReferenceExcerpts(Text.of(text.split('\n'))).dispatches : []
    const terminal = terminalExcerpts(text)
    const excerpts = dispatches.length ? [...terminal, ...dispatches].sort((a, b) => a.from - b.from) : terminal
    if (!excerpts.length) return null
    const items: Array<string | TerminalExcerpt | DispatchBlock> = []
    let cursor = 0
    for (const excerpt of excerpts) {
      if (excerpt.from < cursor) continue
      if (cursor < excerpt.from) items.push(text.slice(cursor, excerpt.from))
      items.push(excerpt)
      cursor = excerpt.to
    }
    if (cursor < text.length) items.push(text.slice(cursor))
    return items
  }, [text])
  if (!parts) return <TextWithQuotes text={text} refs={refs} />
  const selected = refs?.slice(0, 32).filter(isFileReference) ?? []
  const unplaced = selected.filter(ref => !parts.some(part => typeof part === 'string' && mentionRange(part, ref)))
  return (
    <>
      {parts.map((part, index) => {
        if (typeof part !== 'string')
          return 'draft' in part ? <DispatchDraftCard key={index} draft={part.draft} /> : <TerminalExcerptView key={index} excerpt={part} />
        // The block already provides the line break at each of its edges.
        const before = index > 0 ? part.replace(/^\n/u, '') : part
        const words = index < parts.length - 1 ? before.replace(/\n$/u, '') : before
        return (
          <TextWithQuotes
            key={index}
            text={words}
            refs={selected.filter(ref => mentionRange(part, ref))}
            preceded={index > 0}
            followed={index < parts.length - 1 || unplaced.length > 0}
          />
        )
      })}
      {unplaced.length > 0 && <MentionedText text="" refs={unplaced} />}
    </>
  )
})

function TextWithQuotes({
  text,
  refs,
  preceded = false,
  followed = false,
}: {
  text: string
  refs?: readonly FileMention[]
  preceded?: boolean
  followed?: boolean
}) {
  const quotes = useMemo(() => replyQuotes(text), [text])
  if (!quotes.length) return <UserTextParts text={text} refs={refs} />
  // Each quote block provides its own vertical margin in place of the structural framing breaks around it.
  const segments: string[] = []
  let previous = 0
  for (let i = 0; i < quotes.length; i++) {
    const { from, to } = quotes[i]!
    const raw = text.slice(previous, from)
    segments.push(stripTrailingBreak(i > 0 ? stripLeadingBreak(raw) : raw))
    previous = to
  }
  const tail = stripLeadingBreak(text.slice(previous))
  const selected = refs?.slice(0, 32).filter(isFileReference) ?? []
  const allTextSegments = [...segments, tail]
  const unplaced = selected.filter(ref => !allTextSegments.some(part => mentionRange(part, ref)))
  return (
    <>
      {quotes.map(({ from, quote }, index) => {
        const before = segments[index]!
        const nextText = index + 1 < quotes.length ? segments[index + 1]! : tail
        const hasBefore = index === 0 ? preceded || before.length > 0 : before.length > 0
        const hasAfter = index + 1 < quotes.length || nextText.length > 0 || unplaced.length > 0 || followed
        return (
          <Fragment key={from}>
            {before && <UserTextParts text={before} refs={selected.filter(ref => mentionRange(before, ref))} />}
            <ReplyQuoteBlock quote={quote} preceded={hasBefore} followed={hasAfter} />
          </Fragment>
        )
      })}
      {tail && <UserTextParts text={tail} refs={selected.filter(ref => mentionRange(tail, ref))} />}
      {unplaced.length > 0 && <MentionedText text="" refs={unplaced} />}
    </>
  )
}

/** A person's message: its fenced blocks as code, the rest with its chips. */
export function UserTextParts({ text, refs, continuation }: { text: string; refs?: readonly FileMention[]; continuation?: boolean }) {
  const sent = useContext(SentCatalogue)
  const parts = useMemo(() => fencedParts(text), [text])
  const fenced = parts.some(part => part.kind === 'code')
  if (!fenced && !continuation) return <MentionedText text={text} refs={refs} catalogue={sent} />
  // A command is only the message's first word: text after a block starts a part, not the message.
  const later = { ...sent, commands: undefined, actions: undefined }
  if (!fenced) return <MentionedText text={text} refs={refs} catalogue={later} />
  const selected = refs?.slice(0, 32).filter(isFileReference) ?? []
  const texts = parts.filter(part => part.kind === 'text').map(part => part.text)
  const unplaced = selected.filter(ref => !texts.some(part => mentionRange(part, ref)))
  return (
    <>
      {parts.map((part, index) =>
        part.kind === 'code' ? (
          <pre key={index} className="user-code">
            <code>
              <VisibleText text={part.text} />
            </code>
          </pre>
        ) : (
          // The newline before and after a block is the block's own edge, not an empty line.
          <MentionedText
            key={index}
            text={part.text.replace(/^\n|\n$/gu, '')}
            refs={selected}
            rest={false}
            catalogue={index === 0 && !continuation ? sent : later}
          />
        ),
      )}
      {unplaced.length > 0 && <MentionedText text="" refs={unplaced} />}
    </>
  )
}

const USER_INLINE_CODE = /(?<!`)`([^`\n]+)`(?!`)/gu

function plainLinkedChunk(text: string, keyPrefix: string): ReactNode {
  const links = webLinks(text)
  if (!links.length) return text
  const fragments: ReactNode[] = []
  let at = 0
  for (const { start, end } of links) {
    const address = text.slice(start, end)
    fragments.push(
      text.slice(at, start),
      <MessageLink key={`${keyPrefix}:${start}`} href={address} label={address}>
        {address}
      </MessageLink>,
    )
    at = end
  }
  fragments.push(text.slice(at))
  return fragments
}

function linkedText(text: string): ReactNode {
  if (!text.includes('`')) return plainLinkedChunk(text, 'a')
  const fragments: ReactNode[] = []
  let at = 0
  for (const match of text.matchAll(USER_INLINE_CODE)) {
    const start = match.index!
    const inner = match[1]!
    if (start > at) fragments.push(plainLinkedChunk(text.slice(at, start), `a:${at}`))
    const swatch = parseInlineColor(inner)
    fragments.push(
      swatch ? (
        <InlineColorCode key={`c:${start}`} className="user-inline-code" text={inner} swatch={swatch} />
      ) : (
        <code key={`c:${start}`} className="user-inline-code">
          <VisibleText text={inner} />
        </code>
      ),
    )
    at = start + match[0].length
  }
  if (at === 0) return plainLinkedChunk(text, 'a')
  if (at < text.length) fragments.push(plainLinkedChunk(text.slice(at), `a:${at}`))
  return fragments
}

/**
 * Host-validated file choices as file chips, and the tokens the catalogue knows as the input's chips; edited or ordinary
 * @ text stays exactly as typed.
 */
export function MentionedText({
  text,
  refs,
  rest = true,
  catalogue = {},
}: {
  text: string
  refs?: readonly FileMention[]
  rest?: boolean
  catalogue?: PromptCatalogue
}) {
  const selected = refs?.slice(0, 32).filter(isFileReference) ?? []
  const fragments: ReactNode[] = []
  let at = 0
  for (const chip of promptChips(text, catalogue, selected)) {
    fragments.push(
      linkedText(text.slice(at, chip.start)),
      chip.kind === 'file' ? (
        <FileChip key={`${chip.start}:${chip.root}`} path={chip.path} rootId={chip.root} directory={chip.directory} prompt />
      ) : (
        <PromptChipView key={chip.start} chip={chip} token={text.slice(chip.start, chip.end)} />
      ),
    )
    at = chip.end
  }
  fragments.push(linkedText(text.slice(at)))
  const other = rest ? selected.filter(ref => !mentionRange(text, ref)) : []
  return (
    <>
      {fragments}
      {other.length > 0 && (
        <span className="message-file-refs">
          {other.map(ref => (
            <FileChip key={`${ref.root}:${ref.path}`} path={ref.path} rootId={ref.root} directory={ref.directory} />
          ))}
        </span>
      )}
    </>
  )
}
