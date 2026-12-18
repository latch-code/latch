import { Children, cloneElement, Fragment, isValidElement, memo, useMemo, type KeyboardEvent, type ReactNode } from 'react'
import Markdown, { type Components, type UrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { FileText, Hash } from 'lucide-react'
import type { AgentRoomFileRef, CustomAgentSummary } from '@latch-code/protocol'
import { Icon } from '@latch-code/ui'
import { VisibleText } from '../../components/VisibleText.tsx'
import { fencedParts } from '../../conversation/fencedParts.ts'
import { MessageContent } from '../../MessageContent.tsx'
import { webLinks } from '../../webLinks.ts'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { splitRoomMentions } from './roomsModel.ts'

function renderLinkedText(text: string): ReactNode {
  const links = webLinks(text)
  if (!links.length) return <VisibleText text={text} />
  const out: ReactNode[] = []
  let cursor = 0
  for (const { start, end } of links) {
    if (start > cursor) out.push(<VisibleText key={`t:${cursor}`} text={text.slice(cursor, start)} />)
    const address = text.slice(start, end)
    out.push(
      <a key={`a:${start}`} href={address} target="_blank" rel="noopener noreferrer">
        <VisibleText text={address} />
      </a>,
    )
    cursor = end
  }
  if (cursor < text.length) out.push(<VisibleText key={`t:${cursor}`} text={text.slice(cursor)} />)
  return out
}

function renderMentionSegments(
  text: string,
  agents: readonly CustomAgentSummary[],
  fileRefs?: readonly AgentRoomFileRef[],
  onMentionClick?: (agentName: string) => void,
  linkify = true,
  sessionLabels?: ReadonlyMap<string, string>,
  onSessionClick?: (sessionId: string) => void,
): ReactNode {
  const segments = splitRoomMentions(text, agents, fileRefs, sessionLabels)
  if (segments.length === 1 && segments[0]!.kind === 'text') {
    return linkify ? renderLinkedText(text) : <VisibleText text={text} />
  }
  const onChipKeyDown = (agentName: string) => (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onMentionClick?.(agentName)
    }
  }
  const onSessionKeyDown = (sessionId: string) => (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onSessionClick?.(sessionId)
    }
  }
  return segments.map((seg, index) => {
    if (seg.kind === 'text')
      return <Fragment key={index}>{linkify ? renderLinkedText(seg.text) : <VisibleText text={seg.text} />}</Fragment>
    if (seg.kind === 'file') {
      return (
        <Fragment key={index}>
          <span className="agent-room-mention-chip" data-kind="file" title={seg.ref.path} aria-hidden="true">
            <Icon icon={FileText} size={14} />
            <span className="agent-room-mention-label">
              <VisibleText text={seg.name} />
            </span>
          </span>
          <span className="prompt-chip-token">{seg.raw}</span>
        </Fragment>
      )
    }
    if (seg.kind === 'session') {
      const chipBody = (
        <>
          <Icon icon={Hash} size={14} />
          <span className="agent-room-mention-label">
            <VisibleText text={seg.label} />
          </span>
        </>
      )
      return seg.sessionId && onSessionClick ? (
        <Fragment key={index}>
          <span
            role="button"
            tabIndex={0}
            className="agent-room-mention-chip"
            data-interactive=""
            data-kind="session"
            title={seg.label}
            aria-label={seg.label}
            onClick={() => onSessionClick(seg.sessionId!)}
            onKeyDown={onSessionKeyDown(seg.sessionId)}>
            {chipBody}
          </span>
          <span className="prompt-chip-token" aria-hidden="true">
            {seg.raw}
          </span>
        </Fragment>
      ) : (
        <Fragment key={index}>
          <span className="agent-room-mention-chip" data-kind="session" title={seg.raw} aria-hidden="true">
            {chipBody}
          </span>
          <span className="prompt-chip-token">{seg.raw}</span>
        </Fragment>
      )
    }
    const hue = seg.agent.avatar.hue
    const content = (
      <>
        <AgentAvatar avatar={seg.agent.avatar} size={18} bare />
        <span className="agent-room-mention-label" aria-hidden="true">
          <VisibleText text={seg.agent.name} />
        </span>
      </>
    )
    // Keep the visual `inline-flex` pill `user-select: none` and place `.prompt-chip-token` outside it as a plain inline
    // sibling so Chromium drag-copy across a message stays on one line with zero inserted `\n` breaks.
    return onMentionClick ? (
      <Fragment key={index}>
        <span
          role="button"
          tabIndex={0}
          className="agent-room-mention-chip"
          data-interactive=""
          data-kind="agent"
          data-hue={hue}
          title={seg.raw}
          aria-label={seg.raw}
          onClick={() => onMentionClick(seg.agent.name)}
          onKeyDown={onChipKeyDown(seg.agent.name)}>
          {content}
        </span>
        <span className="prompt-chip-token" aria-hidden="true">
          {seg.raw}
        </span>
      </Fragment>
    ) : (
      <Fragment key={index}>
        <span className="agent-room-mention-chip" data-kind="agent" data-hue={hue} title={seg.raw} aria-hidden="true">
          {content}
        </span>
        <span className="prompt-chip-token">{seg.raw}</span>
      </Fragment>
    )
  })
}

function decorateChildren(
  children: ReactNode,
  agents: readonly CustomAgentSummary[],
  fileRefs?: readonly AgentRoomFileRef[],
  onMentionClick?: (agentName: string) => void,
  sessionLabels?: ReadonlyMap<string, string>,
  onSessionClick?: (sessionId: string) => void,
): ReactNode {
  return Children.map(children, child => {
    if (typeof child === 'string') {
      return renderMentionSegments(child, agents, fileRefs, onMentionClick, false, sessionLabels, onSessionClick)
    }
    if (isValidElement<{ children?: ReactNode }>(child)) {
      if (child.type === 'code' || child.type === 'pre' || child.type === 'a') return child
      if (child.props.children !== undefined) {
        return cloneElement(
          child,
          undefined,
          decorateChildren(child.props.children, agents, fileRefs, onMentionClick, sessionLabels, onSessionClick),
        )
      }
    }
    return child
  })
}

/** Person bubble text with Code-session fenced code blocks, clickable web links, and per-agent `@mention` chips. */
export const RoomPersonText = memo(function RoomPersonText({
  text,
  agents,
  fileRefs,
  sessionLabels,
  onMentionClick,
  onSessionClick,
}: {
  text: string
  agents: readonly CustomAgentSummary[]
  fileRefs?: readonly AgentRoomFileRef[]
  sessionLabels?: ReadonlyMap<string, string>
  onMentionClick?: (agentName: string) => void
  onSessionClick?: (sessionId: string) => void
}) {
  const parts = fencedParts(text)
  if (!parts.some(part => part.kind === 'code')) {
    return (
      <p className="agent-room-person-text">
        {renderMentionSegments(text, agents, fileRefs, onMentionClick, true, sessionLabels, onSessionClick)}
      </p>
    )
  }
  return (
    <div className="agent-room-person-text">
      {parts.map((part, index) =>
        part.kind === 'code' ? (
          <pre key={index} className="user-code">
            <code>
              <VisibleText text={part.text} />
            </code>
          </pre>
        ) : (
          <Fragment key={index}>
            {renderMentionSegments(
              part.text.replace(/^\n|\n$/gu, ''),
              agents,
              fileRefs,
              onMentionClick,
              true,
              sessionLabels,
              onSessionClick,
            )}
          </Fragment>
        ),
      )}
    </div>
  )
})

/** Quiet system event line with inline per-agent tinted `@Agent` chips. */
export const RoomSystemText = memo(function RoomSystemText({
  text,
  agents,
  onMentionClick,
}: {
  text: string
  agents: readonly CustomAgentSummary[]
  onMentionClick?: (agentName: string) => void
}) {
  return <span className="agent-room-sys-text">{renderMentionSegments(text, agents, undefined, onMentionClick)}</span>
})

const safeRoomUrl: UrlTransform = (value, key) => {
  const url = value.trim()
  if (!url || /[\u0000-\u001f\u007f\\]/u.test(url) || url.startsWith('//')) return undefined
  const scheme = /^([a-z][a-z0-9+.-]*):/iu.exec(url)?.[1]?.toLowerCase()
  if (scheme === 'http' || scheme === 'https' || (scheme === 'mailto' && key === 'href')) return url
  return undefined
}

/**
 * Agent reply text: keeps full Latch MessageContent rendering for code blocks and replies without mentions,
 * while highlighting recognized `@Agent` / `@#session` tokens inline across paragraphs, lists, and emphasis.
 */
export const RoomAgentText = memo(function RoomAgentText({
  text,
  agents,
  streaming = false,
  sessionLabels,
  onMentionClick,
  onSessionClick,
}: {
  text: string
  agents: readonly CustomAgentSummary[]
  streaming?: boolean
  sessionLabels?: ReadonlyMap<string, string>
  onMentionClick?: (agentName: string) => void
  onSessionClick?: (sessionId: string) => void
}) {
  const hasMention = useMemo(() => {
    if (!text.includes('@') && !text.includes('[code-session:')) return false
    return splitRoomMentions(text, agents, undefined, sessionLabels).some(seg => seg.kind !== 'text')
  }, [text, agents, sessionLabels])

  const components = useMemo<Components>(
    () => ({
      a: ({ href, children }) =>
        href ? (
          <a href={href} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        ) : (
          <span>{children}</span>
        ),
      p: ({ children }) => <p>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</p>,
      h1: ({ children }) => <h1>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</h1>,
      h2: ({ children }) => <h2>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</h2>,
      h3: ({ children }) => <h3>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</h3>,
      h4: ({ children }) => <h4>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</h4>,
      h5: ({ children }) => <h5>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</h5>,
      h6: ({ children }) => <h6>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</h6>,
      li: ({ children }) => <li>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</li>,
      blockquote: ({ children }) => (
        <blockquote>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</blockquote>
      ),
      strong: ({ children }) => (
        <strong>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</strong>
      ),
      em: ({ children }) => <em>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</em>,
      table: ({ children }) => (
        <div className="message-table-scroll" tabIndex={0}>
          <table>{children}</table>
        </div>
      ),
      td: ({ children }) => <td>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</td>,
      th: ({ children }) => <th>{decorateChildren(children, agents, undefined, onMentionClick, sessionLabels, onSessionClick)}</th>,
    }),
    [agents, onMentionClick, sessionLabels, onSessionClick],
  )

  if (!hasMention) return <MessageContent text={text} streaming={streaming} />

  const parts = fencedParts(text)
  if (!parts.some(p => p.kind === 'code')) {
    return (
      <div className="message-content">
        <Markdown remarkPlugins={[remarkGfm]} components={components} urlTransform={safeRoomUrl} skipHtml>
          {text}
        </Markdown>
      </div>
    )
  }

  // Re-slice fenced code ranges with their original fence lines so `<MessageContent>` keeps language highlighting.
  const slices: Array<{ kind: 'text' | 'code'; text: string }> = []
  let cursor = 0
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!
    if (part.kind === 'text') {
      const end = part.from + part.text.length
      if (part.from > cursor) slices.push({ kind: 'code', text: text.slice(cursor, part.from) })
      if (part.text.trim()) slices.push({ kind: 'text', text: part.text })
      cursor = end
    }
  }
  if (cursor < text.length) slices.push({ kind: 'code', text: text.slice(cursor) })

  return (
    <>
      {slices.map((slice, index) =>
        slice.kind === 'code' ? (
          <MessageContent key={index} text={slice.text} streaming={streaming} />
        ) : (
          <div key={index} className="message-content">
            <Markdown remarkPlugins={[remarkGfm]} components={components} urlTransform={safeRoomUrl} skipHtml>
              {slice.text}
            </Markdown>
          </div>
        ),
      )}
    </>
  )
})
