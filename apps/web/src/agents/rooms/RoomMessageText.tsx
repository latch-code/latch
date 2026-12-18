import { Children, cloneElement, isValidElement, memo, useMemo, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { FileText, Hash } from 'lucide-react'
import type { AgentRoomFileRef, CustomAgentSummary } from '@latch-code/protocol'
import { Icon } from '@latch-code/ui'
import { VisibleText } from '../../components/VisibleText.tsx'
import { fencedParts } from '../../conversation/fencedParts.ts'
import { MessageContent } from '../../MessageContent.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { splitRoomMentions } from './roomsModel.ts'

function renderMentionSegments(
  text: string,
  agents: readonly CustomAgentSummary[],
  fileRefs?: readonly AgentRoomFileRef[],
  onMentionClick?: (agentName: string) => void,
): ReactNode {
  const segments = splitRoomMentions(text, agents, fileRefs)
  if (segments.length === 1 && segments[0]!.kind === 'text') return <VisibleText text={text} />
  return segments.map((seg, index) => {
    if (seg.kind === 'text') return <VisibleText key={index} text={seg.text} />
    if (seg.kind === 'file') {
      return (
        <span key={index} className="agent-room-mention-chip" data-kind="file" title={seg.ref.path}>
          <Icon icon={FileText} size={14} />
          <span className="agent-room-mention-label">
            <VisibleText text={seg.name} />
          </span>
        </span>
      )
    }
    if (seg.kind === 'session') {
      return (
        <span key={index} className="agent-room-mention-chip" data-kind="session" title={seg.raw}>
          <Icon icon={Hash} size={14} />
          <span className="agent-room-mention-label" aria-hidden="true">
            <VisibleText text={seg.label} />
          </span>
          <span className="prompt-chip-token">{seg.raw}</span>
        </span>
      )
    }
    const hue = seg.agent.avatar.hue
    const content = (
      <>
        <AgentAvatar avatar={seg.agent.avatar} size={18} bare />
        <span className="agent-room-mention-label" aria-hidden="true">
          <VisibleText text={seg.agent.name} />
        </span>
        <span className="prompt-chip-token">{seg.raw}</span>
      </>
    )
    return onMentionClick ? (
      <button
        key={index}
        type="button"
        className="agent-room-mention-chip"
        data-kind="agent"
        data-hue={hue}
        title={seg.raw}
        onClick={() => onMentionClick(seg.agent.name)}>
        {content}
      </button>
    ) : (
      <span key={index} className="agent-room-mention-chip" data-kind="agent" data-hue={hue} title={seg.raw}>
        {content}
      </span>
    )
  })
}

function decorateChildren(
  children: ReactNode,
  agents: readonly CustomAgentSummary[],
  fileRefs?: readonly AgentRoomFileRef[],
  onMentionClick?: (agentName: string) => void,
): ReactNode {
  return Children.map(children, child => {
    if (typeof child === 'string') return renderMentionSegments(child, agents, fileRefs, onMentionClick)
    if (isValidElement<{ children?: ReactNode }>(child)) {
      if (child.type === 'code' || child.type === 'pre' || child.type === 'a') return child
      if (child.props.children !== undefined) {
        return cloneElement(child, undefined, decorateChildren(child.props.children, agents, fileRefs, onMentionClick))
      }
    }
    return child
  })
}

/** Person bubble text with inline per-agent `@Agent`, `@file`, and `@#session` highlight blocks. */
export const RoomPersonText = memo(function RoomPersonText({
  text,
  agents,
  fileRefs,
  onMentionClick,
}: {
  text: string
  agents: readonly CustomAgentSummary[]
  fileRefs?: readonly AgentRoomFileRef[]
  onMentionClick?: (agentName: string) => void
}) {
  return <p className="agent-room-person-text">{renderMentionSegments(text, agents, fileRefs, onMentionClick)}</p>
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

/**
 * Agent reply text: keeps full Latch MessageContent rendering for code blocks and replies without mentions,
 * while highlighting recognized `@Agent` / `@#session` tokens inline across paragraphs, lists, and emphasis.
 */
export const RoomAgentText = memo(function RoomAgentText({
  text,
  agents,
  streaming = false,
  onMentionClick,
}: {
  text: string
  agents: readonly CustomAgentSummary[]
  streaming?: boolean
  onMentionClick?: (agentName: string) => void
}) {
  const hasMention = useMemo(() => {
    if (!text.includes('@')) return false
    return splitRoomMentions(text, agents).some(seg => seg.kind !== 'text')
  }, [text, agents])

  const components = useMemo<Components>(
    () => ({
      p: ({ children }) => <p>{decorateChildren(children, agents, undefined, onMentionClick)}</p>,
      li: ({ children }) => <li>{decorateChildren(children, agents, undefined, onMentionClick)}</li>,
      blockquote: ({ children }) => <blockquote>{decorateChildren(children, agents, undefined, onMentionClick)}</blockquote>,
      strong: ({ children }) => <strong>{decorateChildren(children, agents, undefined, onMentionClick)}</strong>,
      em: ({ children }) => <em>{decorateChildren(children, agents, undefined, onMentionClick)}</em>,
      td: ({ children }) => <td>{decorateChildren(children, agents, undefined, onMentionClick)}</td>,
      th: ({ children }) => <th>{decorateChildren(children, agents, undefined, onMentionClick)}</th>,
    }),
    [agents, onMentionClick],
  )

  if (!hasMention) return <MessageContent text={text} streaming={streaming} />

  const parts = fencedParts(text)
  if (!parts.some(p => p.kind === 'code')) {
    return (
      <div className="md">
        <Markdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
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
          <div key={index} className="md">
            <Markdown remarkPlugins={[remarkGfm]} components={components} skipHtml>
              {slice.text}
            </Markdown>
          </div>
        ),
      )}
    </>
  )
})
