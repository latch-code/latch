import { Fragment, memo, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { FileText, Hash, UserRound } from 'lucide-react'
import type { AgentRoomFileRef, AgentRoomUi, CustomAgentSummary } from '@latch-code/protocol'
import { Button, Icon, InlineNotice } from '@latch-code/ui'
import { GitHubLinkScopeContext } from '../../core/githubLinkSummaries.ts'
import { useApi } from '../../core/hostScope.tsx'
import { GenerativeUiCard } from '../../generative-ui/GenerativeUiCard.tsx'
import { useSeen } from '../../preview/viewportGate.ts'
import { VisibleText } from '../../components/VisibleText.tsx'
import { MessageLink } from '../../components/MessageLink.tsx'
import { fencedParts } from '../../conversation/fencedParts.ts'
import { usePacedText } from '../../hooks/usePacedText.ts'
import { parseInlineColor, splitInlineColorHead } from '../../markdown/inlineColor.ts'
import { MessageContent, MessageInlineTextContext } from '../../MessageContent.tsx'
import { webLinks } from '../../webLinks.ts'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { ROOM_COPY, splitRoomMentions } from './roomsModel.ts'

const ROOM_INLINE_CODE = /(?<!`)`([^`\n]+)`(?!`)/gu

function renderPlainLinkedText(text: string, keyPrefix: string): ReactNode {
  const links = webLinks(text)
  if (!links.length) return <VisibleText text={text} />
  const out: ReactNode[] = []
  let cursor = 0
  for (const { start, end } of links) {
    if (start > cursor) out.push(<VisibleText key={`${keyPrefix}:t:${cursor}`} text={text.slice(cursor, start)} />)
    const address = text.slice(start, end)
    out.push(
      <MessageLink key={`${keyPrefix}:a:${start}`} href={address} label={address}>
        <VisibleText text={address} />
      </MessageLink>,
    )
    cursor = end
  }
  if (cursor < text.length) out.push(<VisibleText key={`${keyPrefix}:t:${cursor}`} text={text.slice(cursor)} />)
  return out
}

function renderLinkedText(text: string): ReactNode {
  if (!text.includes('`')) return renderPlainLinkedText(text, 'p')
  const out: ReactNode[] = []
  let cursor = 0
  for (const match of text.matchAll(ROOM_INLINE_CODE)) {
    const start = match.index!
    const inner = match[1]!
    if (start > cursor) out.push(<Fragment key={`s:${cursor}`}>{renderPlainLinkedText(text.slice(cursor, start), `s:${cursor}`)}</Fragment>)
    const swatch = parseInlineColor(inner)
    const [head, rest] = swatch ? splitInlineColorHead(inner) : [inner, '']
    out.push(
      <code key={`c:${start}`} className={swatch ? 'user-inline-code message-color-code' : 'user-inline-code'}>
        {swatch ? (
          <>
            <span className="message-color-head">
              <span className="message-color-swatch" style={{ backgroundColor: swatch }} aria-hidden="true" />
              <VisibleText text={head} />
            </span>
            {rest && <VisibleText text={rest} />}
          </>
        ) : (
          <VisibleText text={inner} />
        )}
      </code>,
    )
    cursor = start + match[0].length
  }
  if (cursor === 0) return renderPlainLinkedText(text, 'p')
  if (cursor < text.length) out.push(<Fragment key={`s:${cursor}`}>{renderPlainLinkedText(text.slice(cursor), `s:${cursor}`)}</Fragment>)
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
            <Icon icon={FileText} size={12} />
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
          <Icon icon={Hash} size={12} />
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
    if (seg.kind === 'user') {
      return (
        <Fragment key={index}>
          <span className="agent-room-mention-chip" data-kind="user" title={seg.raw} aria-hidden="true">
            <Icon icon={UserRound} size={12} />
            <span className="agent-room-mention-label">
              <VisibleText text={seg.label} />
            </span>
          </span>
          <span className="prompt-chip-token">{seg.raw}</span>
        </Fragment>
      )
    }
    const hue = seg.agent.avatar.hue
    const content = (
      <>
        <AgentAvatar avatar={seg.agent.avatar} size={16} bare />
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

/** Person bubble text with Code-session fenced code blocks, clickable web links, and per-agent `@mention` chips. */
export const RoomPersonText = memo(function RoomPersonText({
  roomId,
  text,
  agents,
  fileRefs,
  sessionLabels,
  onMentionClick,
  onSessionClick,
}: {
  roomId?: string
  text: string
  agents: readonly CustomAgentSummary[]
  fileRefs?: readonly AgentRoomFileRef[]
  sessionLabels?: ReadonlyMap<string, string>
  onMentionClick?: (agentName: string) => void
  onSessionClick?: (sessionId: string) => void
}) {
  const parts = fencedParts(text)
  const parentLinkScope = useContext(GitHubLinkScopeContext)
  const linkScope = useMemo(
    () =>
      roomId
        ? {
            roomId,
            enabled: parentLinkScope ? parentLinkScope.enabled : true,
            ...(parentLinkScope?.avatars ? { avatars: true } : {}),
          }
        : undefined,
    [roomId, parentLinkScope],
  )
  const content = !parts.some(part => part.kind === 'code') ? (
    <p className="agent-room-person-text">
      {renderMentionSegments(text, agents, fileRefs, onMentionClick, true, sessionLabels, onSessionClick)}
    </p>
  ) : (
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
  return linkScope ? <GitHubLinkScopeContext.Provider value={linkScope}>{content}</GitHubLinkScopeContext.Provider> : content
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

/** Keep large UI documents out of the room history. Fetch only rows near the viewport. */
const RoomToolCards = memo(function RoomToolCards({
  roomId,
  messageId,
  messageAt,
}: {
  roomId: string
  messageId: string
  messageAt: string
}) {
  const api = useApi()
  const container = useRef<HTMLDivElement>(null)
  const visible = useSeen(container)
  const [retry, setRetry] = useState(0)
  const [cards, setCards] = useState<AgentRoomUi['cards'] | null>()
  useEffect(() => {
    if (!visible) return
    const request = new AbortController()
    const path = `agent-rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}/ui`
    void api<AgentRoomUi>(path, { signal: request.signal }).then(
      data => {
        if (!request.signal.aborted) setCards(data.cards.length ? data.cards : null)
      },
      () => {
        if (!request.signal.aborted) setCards(null)
      },
    )
    return () => request.abort()
  }, [api, visible, roomId, messageId, retry])
  return (
    <div ref={container} aria-busy={visible && cards === undefined}>
      {cards === null ? (
        <InlineNotice tone="warn" secure={false}>
          {ROOM_COPY.loadUiFailed}
          <Button
            size="xs"
            variant="secondary"
            onClick={() => {
              setCards(undefined)
              setRetry(n => n + 1)
            }}>
            {ROOM_COPY.retry}
          </Button>
        </InlineNotice>
      ) : (
        cards?.map(card => (
          <GenerativeUiCard
            key={card.messageId}
            revisionId={JSON.stringify([messageId, card.messageId])}
            messageAt={messageAt}
            document={card.document}
            rawSource={JSON.stringify(card.document, null, 2)}
          />
        ))
      )}
    </div>
  )
})

/**
 * Agent reply text: always reuses Code session's full `<MessageContent>` pipeline (file chips & icons, KaTeX math,
 * Mermaid diagrams, syntax-highlighted code cards, copy/fold, media preview, block streaming cache, and paced reveal),
 * layering inline `@Agent` / `#session` chips through `MessageInlineTextContext`.
 */
export const RoomAgentText = memo(function RoomAgentText({
  roomId,
  messageId,
  messageAt,
  hasUi,
  text,
  agents,
  streaming = false,
  liveStatus,
  liveStatusText,
  sessionLabels,
  onMentionClick,
  onSessionClick,
}: {
  roomId: string
  messageId: string
  messageAt: string
  hasUi?: boolean
  text: string
  agents: readonly CustomAgentSummary[]
  streaming?: boolean
  liveStatus?: ReactNode
  liveStatusText?: string
  sessionLabels?: ReadonlyMap<string, string>
  onMentionClick?: (agentName: string) => void
  onSessionClick?: (sessionId: string) => void
}) {
  const paced = usePacedText(text, streaming)
  const hasVisibleText = paced.length > 0
  const hasRoomTokens = text.includes('@') || text.includes('[code-session:')
  const decorate = useMemo<((chunk: string) => ReactNode) | undefined>(() => {
    if (!hasRoomTokens) return undefined
    return chunk => renderMentionSegments(chunk, agents, undefined, onMentionClick, false, sessionLabels, onSessionClick)
  }, [hasRoomTokens, agents, onMentionClick, sessionLabels, onSessionClick])

  const parentLinkScope = useContext(GitHubLinkScopeContext)
  const linkScope = useMemo(
    () => ({
      roomId,
      enabled: !streaming && (parentLinkScope ? parentLinkScope.enabled : true),
      ...(parentLinkScope?.avatars ? { avatars: true } : {}),
    }),
    [roomId, streaming, parentLinkScope],
  )
  const rawBody = hasVisibleText ? (
    decorate ? (
      <MessageInlineTextContext.Provider value={decorate}>
        <MessageContent text={paced} streaming={streaming} messageId={messageId} messageAt={messageAt} />
      </MessageInlineTextContext.Provider>
    ) : (
      <MessageContent text={paced} streaming={streaming} messageId={messageId} messageAt={messageAt} />
    )
  ) : null
  const body = rawBody ? <GitHubLinkScopeContext.Provider value={linkScope}>{rawBody}</GitHubLinkScopeContext.Provider> : null

  return (
    <>
      {body}
      {hasUi && !streaming && <RoomToolCards key={messageId} roomId={roomId} messageId={messageId} messageAt={messageAt} />}
      {liveStatus
        ?? (liveStatusText ? (
          <div className="agent-room-live-status" role="status">
            <span className="agent-room-pulse-dot" aria-hidden="true" />
            <span className="ui-shimmer">{liveStatusText}</span>
          </div>
        ) : null)}
    </>
  )
})
