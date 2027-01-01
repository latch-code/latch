import { TransferAction } from '../shell/ProjectTransfer.tsx'
import { QuestionRecord } from '../composer/QuestionDrawer.tsx'
import { UserText } from './MentionedText.tsx'
import { QuestionReply } from './QuestionReply.tsx'
import { MessageAttachments } from './MessageAttachments.tsx'
import { createContext, Fragment, memo, use, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import { TranscriptHydrationContext } from './transcriptHydration.ts'
import { GitFork, RotateCcw } from 'lucide-react'
import { SEND_LATER_MAX_MS, splitChangeNote, type HarnessInfo, type Message } from '@latch-code/protocol'
import { MessageContent, ReasoningContent } from '../MessageContent.tsx'
import { KindGlyph } from '../conversation/KindGlyph.tsx'
import { CodeSideTextQuestion } from '../conversation/CodeSideQuestions.tsx'
import { ownTextStart, reasoningSections, type ReasoningSection } from '../conversation.ts'
import { parseDuration, parseTime, useHostNow, useMinuteValue, useTicker } from '../core/hostClock.ts'
import { useLocale } from '../core/i18n.ts'
import { resetWords } from '../usage/limits.ts'
import { absoluteTime, dueTime, formatDuration, messageTime } from '../format.ts'
import { useHeightTransition } from '../hooks/useHeightTransition.ts'
import { useTallBubble } from '../hooks/useTallBubble.ts'
import { usePacedText } from '../hooks/usePacedText.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { MarkTile } from './BrandTile.tsx'
import type { TurnRetry } from './TurnFooter.tsx'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { isolationBrief } from '../agents/helpers.ts'
import { THOUGHT_WORDS } from '../agents/personWords.ts'
import { roomAgentSurfaceKind } from '../agents/rooms/roomsModel.ts'
import type { AgentAvatar as AgentAvatarValue } from '@latch-code/protocol'
import { VisibleText } from './VisibleText.tsx'
import { MESSAGE_COPY as COPY } from './messageRow.copy.ts'
import {
  Badge,
  Button,
  Collapse,
  ICON_STROKE,
  IconButton,
  Shimmer,
  Swap,
  Tooltip,
  useStreamingLayer,
  CopyButton,
  ChevronRightGlyph,
  EnterGlyph,
  HistoryGlyph,
  InfoGlyph,
  AlertGlyph,
  UndoGlyph,
  CloseGlyph,
  useLiveMount,
} from '@latch-code/ui'

/** Times of the live reply's reasoning, which the Host reports on the detail while it streams. */
export interface LiveReasoning {
  startedAt?: string
  ms?: number
}

/**
 * A time the Host recorded, as a `<time>` with the full date in its tooltip (or `tip`, given the time now: a turn's
 * start, end and duration); it rolls over at midnight.
 */
export function TimeLabel({ at, tip }: { at: number; tip?: (now: number) => ReactNode }) {
  useLocale()
  const now = useMinuteValue(time => new Date(time).setHours(0, 0, 0, 0))
  return (
    <Tooltip content={tip?.(now) ?? absoluteTime(at)}>
      <time dateTime={new Date(at).toISOString()}>{messageTime(at, now)}</time>
    </Tooltip>
  )
}

/**
 * Reasoning the model reported, as a work row: while it streams, 「思考中」 with its light crossing it and the seconds
 * since it began; once the answer starts, 「思考了 6 秒」. The body opens by itself while the reasoning streams and folds
 * away as the answer starts; the reader's own choice wins. Without times it is 「思考过程」.
 *
 * A Harness that titles its thoughts (Codex's summary parts) has the current title on the live line, 「思考中 · 标题」, and
 * each title as a small heading in the body. The body is drawn through the reply's Markdown pipeline restricted to
 * emphasis, inline code and lists, as replies are while they arrive; a thought that was never open on this page (history)
 * stays plain text until it is opened, so folded thoughts cost no parsing.
 */
export function ThinkingRow({
  text,
  live,
  streaming,
  observeStream = false,
  reasoningMs,
  liveTimes,
  frozen = false,
  person = false,
}: {
  text: string
  /** Reasoning still streams and no answer text has come yet. */
  live: boolean
  /** The block is the live reply. */
  streaming: boolean
  observeStream?: boolean
  reasoningMs?: number
  liveTimes?: LiveReasoning
  /** The connection is down: nothing is known to move, so it neither shimmers nor counts. */
  frozen?: boolean
  /** A helper's turn: 「在想」 and 「想了 6 秒」. */
  person?: boolean
}) {
  useLocale()
  const [choice, setChoice] = useState<boolean | null>(null)
  const open = choice ?? live
  const started = parseTime(liveTimes?.startedAt)
  // A reply can begin another visible reasoning span after its first prose.
  const reasoningStreaming = live || (streaming && started !== undefined && liveTimes?.ms === undefined)
  const sections = useMemo(() => reasoningSections(text, reasoningStreaming), [text, reasoningStreaming])
  const title = live ? sections.at(-1)?.title : undefined
  // Re-renders every second while the live reasoning counts up.
  useTicker(live && !frozen && started !== undefined ? 'second' : false)
  const settledMs = streaming ? parseDuration(liveTimes?.ms) : parseDuration(reasoningMs)
  const now = useHostNow()
  const elapsed = live && !frozen && started !== undefined ? formatDuration(now - started, true) : undefined
  const liveWord = person ? THOUGHT_WORDS.live : COPY.thinking
  return (
    <div className={`thinking ${live && !frozen ? 'is-live' : ''}`}>
      <button
        type="button"
        className="process-row thinking-toggle"
        aria-expanded={open}
        onClick={() => {
          setChoice(!open)
        }}>
        <KindGlyph kind="think" />
        {/* When the answer starts the label cross-fades from the live one to the time it took. */}
        <Swap value={live ? 'live' : 'settled'} effect="fade" className="thinking-label">
          {live ? frozen ? liveWord : <Shimmer>{liveWord}</Shimmer> : settledThoughtWords(settledMs, person)}
        </Swap>
        {title && (
          <span className="thinking-title">
            <VisibleText text={title} />
          </span>
        )}
        <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        {elapsed && (
          <span className="process-time" aria-hidden="true">
            {elapsed}
          </span>
        )}
      </button>
      <Collapse
        open={open}
        onReveal={() => {
          setChoice(true)
        }}>
        <ThinkingBody sections={sections} open={open} streaming={reasoningStreaming} observe={observeStream && !frozen && !!text} />
      </Collapse>
    </div>
  )
}

/** The helper says whole seconds, as a person would: 想了 3 秒. */
export function settledThoughtWords(ms: number | undefined, person: boolean): string {
  const time = ms === undefined ? undefined : formatDuration(person ? Math.max(1000, Math.round(ms / 1000) * 1000) : ms)
  if (person) return time ? THOUGHT_WORDS.settled(time) : THOUGHT_WORDS.untimed
  return time ? COPY.thought(time) : COPY.reasoning
}

/** The same thought body in the full trace or directly behind its section header. */
export function ThinkingBody({
  sections,
  open,
  streaming,
  observe,
}: {
  sections: ReasoningSection[]
  open: boolean
  streaming: boolean
  observe: boolean
}) {
  const stream = useRef<HTMLDivElement>(null)
  useStreamingLayer(stream, observe && streaming && open)
  // Parsed once it has been open here, and kept from then on so folding it does not redraw it.
  const [rich, setRich] = useState(false)
  if (open && !rich) setRich(true)
  return (
    <div className="thinking-body">
      <div ref={stream} className="thinking-scroll">
        <div className="thinking-sections">
          {sections.map((section, index) => (
            <Fragment key={index}>
              {section.title !== undefined && (
                <p className="reasoning-heading">
                  <VisibleText text={section.title} />
                </p>
              )}
              {section.body
                && (rich ? (
                  <ReasoningContent text={section.body} streaming={streaming && index === sections.length - 1} />
                ) : (
                  <p className="reasoning-text">
                    <VisibleText text={section.body} />
                  </p>
                ))}
            </Fragment>
          ))}
        </div>
      </div>
    </div>
  )
}

/** Who answers in a conversation of 我的 Agent: the helper's face and name, which stand in for the Harness and the model. */
export interface Speaker {
  name: string
  avatar: AgentAvatarValue | 'unknown'
}

/** A helper's turn opens with its face and name, and nothing of the Harness or the model that ran it. */
export const SpeakerLine = memo(function SpeakerLine({
  speaker,
  demo = false,
  live = false,
}: {
  speaker: Speaker
  demo?: boolean
  live?: boolean
}) {
  useLocale()
  return (
    <div className="assistant-meta assistant-meta-person">
      <AgentAvatar avatar={speaker.avatar} size={20} state={live ? 'running' : 'idle'} />
      <span className="assistant-meta-name">
        <VisibleText text={speaker.name} />
      </span>
      {live && <span className="agent-dm-head-pulse" aria-hidden="true" />}
      {/* The demo model is never passed off as the helper's own answer. */}
      {demo && <span className="assistant-meta-model">{COPY.demo}</span>}
    </div>
  )
})

/**
 * The line that opens every agent turn. The word is the Agent, and the engine that ran it follows as secondary text with
 * the model that answered, when the Host recorded one.
 */
export const AuthorLine = memo(function AuthorLine({
  name,
  engine,
  harness,
  model,
  provider,
  chosen,
  fallback,
  status,
}: {
  name: string
  /** What the live turn is doing while no text arrives (在等模型 0:10), at the end of the line. */
  status?: ReactNode
  /** The engine's name, when it is not already the word. */
  engine?: string
  harness?: Pick<HarnessInfo, 'capabilities' | 'level' | 'permission'> | undefined
  model?: string
  /** The model service's name, for the model's tooltip. */
  provider?: string
  /** The model the session had chosen, when `model` answered instead; `reported` when the service said so. */
  chosen?: { model: string; reported: boolean }
  /** A 「出错时改用」 service answered the turn: its name, written before the model with the 备选 tag after. */
  fallback?: string | undefined
}) {
  useLocale()
  const detail = [engine, fallback, model].filter(Boolean).join(' · ')
  // An external Harness: that Latch does not isolate it is the mark and name's tooltip, on every turn, taking no room.
  const boundary = harness && isolationBrief(harness)
  return (
    <div className="assistant-meta">
      <Tooltip content={boundary && [boundary.label, boundary.detail].filter(Boolean).join('。')}>
        <span className="assistant-meta-who">
          {/* The turn's source, not the harness's state now: the tile never draws readiness here. */}
          <MarkTile mark={harness?.capabilities.display.mark} size={16} />
          <span className="assistant-meta-name">{name}</span>
        </span>
      </Tooltip>
      {detail && (
        <Tooltip content={provider}>
          <span className="assistant-meta-model">{detail}</span>
        </Tooltip>
      )}
      {fallback && (
        <Tooltip content={COPY.answeredBy(fallback)}>
          <span className="assistant-meta-fallback">
            <Badge>{COPY.fallback}</Badge>
          </span>
        </Tooltip>
      )}
      {chosen && model && (
        <Tooltip content={chosen.reported ? COPY.reportedModel(chosen.model, model) : COPY.unreportedModel(chosen.model, model)}>
          <span className="assistant-meta-chosen">{COPY.chosenModel(chosen.model)}</span>
        </Tooltip>
      )}
      {status && <span className="assistant-meta-status">{status}</span>}
    </div>
  )
})

export const TurnEditLocked = createContext(false)

export const PlanDraftActions = createContext<{ planId: string; leavePlan(text: string): void } | undefined>(undefined)

function PlanDraft({ id }: { id: string }) {
  const actions = useContext(PlanDraftActions)
  if (actions?.planId !== id) return null
  return (
    <div className="reply-choice-row">
      <Button size="sm" variant="outline" onClick={() => actions.leavePlan(COPY.planInstruction)}>
        {COPY.planDraft}
      </Button>
    </div>
  )
}

/** Suppress only the two verbatim fallbacks emitted alongside structured questions. */
function repeatsQuestions(message: Message): boolean {
  const questions = message.suggestedQuestions
  if (!questions?.length) return false
  const text = message.text.trim()
  return (
    text === questions.map(question => question.title).join('\n')
    || text === questions.map(({ title, options }) => [title, ...options.map(option => `- ${option}`)].join('\n')).join('\n\n')
  )
}

function EditTurnButton({ message, onEdit }: { message: Message; onEdit: (message: Message) => void }) {
  const locked = useContext(TurnEditLocked)
  return (
    <IconButton
      icon={UndoGlyph}
      size="xs"
      label={COPY.edit}
      disabled={locked}
      tooltip={locked ? COPY.editLocked : COPY.editTip}
      onClick={() => onEdit(message)}
    />
  )
}

/** Lets the command the message of this ID waits for go on in the background; settles once the Host answered. */
export const MoveToBackground = createContext<((messageId: string) => Promise<void>) | undefined>(undefined)

function MoveToBackgroundButton({ messageId }: { messageId: string }) {
  const move = useContext(MoveToBackground)
  const [asked, setAsked] = useState(false)
  if (!move) return null
  return (
    <Button
      variant="link"
      size="xs"
      disabled={asked}
      onClick={() => {
        setAsked(true)
        void move(messageId).finally(() => setAsked(false))
      }}>
      {COPY.moveToBackground}
    </Button>
  )
}

function UserMessage({
  message,
  sourceText,
  coarse,
  arrived,
  arrivedSettled = false,
  delivery,
  harness,
  voice,
  onEdit,
  onHandoff,
}: {
  message: Message
  sourceText?: string | undefined
  coarse: boolean
  arrived: boolean
  arrivedSettled?: boolean
  delivery?: string
  harness?: string
  voice?: string | undefined
  onEdit?: (message: Message) => void
  onHandoff?: (messageIds: string[]) => void
}) {
  const at = parseTime(message.createdAt)
  const queuedAt = parseTime(message.queuedAt)
  const steer = message.steerDelivery
  const steerCopy =
    steer === 'consumed'
      ? [COPY.steerConsumed, COPY.steerConsumedTip]
      : steer === 'not-delivered'
        ? [message.steered ? COPY.steerRejected : COPY.undelivered, COPY.steerRejectedTip]
        : steer === 'unknown'
          ? [COPY.steerUnconfirmed, COPY.steerUnconfirmedTip]
          : steer === 'pending'
            ? [COPY.steerPending, COPY.steerPendingTip]
            : undefined
  const [shown, setShown] = useState(false)
  const bubble = useRef<HTMLDivElement>(null)
  const prompt = useRef<HTMLDivElement>(null)
  const prepareBubble = useHeightTransition(bubble)
  const [whole, setWhole] = useState(false)
  // What an undo told the engine sits in front of the words the person wrote; it is a record, not part of the bubble.
  const { note, text } = sourceText !== undefined ? { text: sourceText } : splitChangeNote(message.text.slice(ownTextStart(message)))
  // Even one plain character per line fits: the largest prose line height is 28px.
  const alwaysFits =
    text.length <= 6
    && !/[^\p{L}\p{N} ]/u.test(text)
    && !message.forkContext
    && !message.importContext
    && !message.accountSeed
    && !message.fileRefs?.length
  const tall = useTallBubble(bubble, alwaysFits, message.text, sourceText, 'resize')
  const finding = message.questionReplyTo && use(TranscriptHydrationContext).forceMount
  const clamped = tall && !whole && !finding
  return (
    <article
      className="message message-user"
      data-message-id={message.id}
      data-arrived={arrived ? '' : undefined}
      data-arrived-settled={arrived && arrivedSettled ? '' : undefined}
      data-shown={shown ? '' : undefined}
      onClick={
        coarse
          ? event => {
              // A tap on the bubble shows its time and copy, a second tap hides them.
              if (!(event.target instanceof Element && event.target.closest('button, a, time, .prompt-chip'))) setShown(!shown)
            }
          : undefined
      }>
      {note && (
        <Tooltip content={note}>
          <p className="message-change-note">{COPY.undoTold(voice ?? 'Harness')}</p>
        </Tooltip>
      )}
      {(message.steered || steer) && (
        <div className="message-change-note message-steered" data-delivery={steer}>
          {steer === 'pending' && message.steerWaitsFor === 'command' && <MoveToBackgroundButton messageId={message.id} />}
          <Tooltip content={steerCopy?.[1] ?? COPY.steeredTip(voice ?? 'Harness')}>
            <p>{steerCopy?.[0] ?? COPY.steered}</p>
          </Tooltip>
        </div>
      )}
      {/* The agent fetched an MCP prompt during this turn: text Latch never saw is in its context. Always said. */}
      {message.origin === 'mcp-prompt' && <p className="message-change-note">{COPY.fromMcp}</p>}
      {/* The Host handed the agent another conversation's messages during this turn. */}
      {message.origin === 'conversation-reference' && <p className="message-change-note">{COPY.readReference}</p>}
      <MessageAttachments attachments={message.attachments} />
      {(sourceText ?? message.text) && (
        <div className="user-bubble" data-clamped={clamped ? '' : undefined} data-finding={finding ? '' : undefined}>
          <div
            className="user-bubble-text"
            ref={bubble}
            onFocus={
              clamped && message.questionReplyTo
                ? event => {
                    if (event.target.matches(':focus-visible')) setWhole(true)
                  }
                : undefined
            }>
            {sourceText === undefined && message.forkContext && message.nativeFork && !message.forkContext.moved && (
              // The harness forked its own record: the text record was not sent, so there is none to show.
              <p className="fork-context">
                <GitFork size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                <VisibleText text={COPY.nativeFork(harness ?? 'Harness', message.forkContext.title, message.forkContext.turn)} />
              </p>
            )}
            {sourceText === undefined && message.forkContext && !message.nativeFork && !message.forkContext.moved && (
              <details className="fork-context">
                <summary>
                  <GitFork size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                  <VisibleText text={COPY.textFork(message.forkContext.title, message.forkContext.turn)} />
                </summary>
                <pre>
                  <VisibleText text={message.text.slice(0, message.forkContext.prefixLength)} />
                </pre>
              </details>
            )}
            {sourceText === undefined && message.importContext && (
              // A text rebuild: what went to the model with these words, folded, and named for what it is.
              <details className="fork-context">
                <summary>
                  <HistoryGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                  {COPY.imported(message.importContext.from)}
                </summary>
                <pre>
                  <VisibleText text={message.text.slice(0, message.importContext.prefixLength)} />
                </pre>
              </details>
            )}
            {sourceText === undefined && message.accountSeed && !message.forkContext && !message.importContext && (
              // An account move that could not take the agent's own session along: the Host's text record went first.
              <details className="fork-context">
                <summary>
                  <HistoryGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                  <VisibleText text={COPY.accountSeed(message.accountSeed.from)} />
                </summary>
                <pre>
                  <VisibleText text={message.text.slice(0, message.accountSeed.prefixLength)} />
                </pre>
              </details>
            )}
            <div ref={prompt} className="user-side-source">
              {sourceText !== undefined ? (
                <VisibleText text={text} />
              ) : message.questionReplyTo && !message.fileRefs?.length ? (
                <QuestionReply sourceId={message.questionReplyTo} text={text} />
              ) : (
                <UserText text={text} refs={message.fileRefs} />
              )}
            </div>
          </div>
          {tall && !finding && (
            <button
              type="button"
              className="user-bubble-more"
              aria-expanded={whole}
              onClick={() => {
                prepareBubble(!whole)
                setWhole(!whole)
              }}>
              {whole ? COPY.less : COPY.more}
            </button>
          )}
        </div>
      )}
      {sourceText === undefined && text && (
        <CodeSideTextQuestion kind="message" messageId={message.id} raw={message.text} source={prompt} />
      )}
      {delivery ? (
        <p className="message-delivery" role="status">
          {delivery}
        </p>
      ) : (
        <div className="message-meta">
          {at !== undefined && (
            <TimeLabel at={at} tip={queuedAt !== undefined ? () => COPY.queued(absoluteTime(at), absoluteTime(queuedAt)) : undefined} />
          )}
          {text && <CopyButton text={text} label={COPY.copy} size="xs" />}
          {text && sourceText === undefined && <TransferAction message={{ id: message.id, text }} />}
          {onEdit && <EditTurnButton message={message} onEdit={onEdit} />}
          {onHandoff && text && (
            <IconButton
              icon={EnterGlyph}
              size="xs"
              label={COPY.handoff}
              data-handoff-action=""
              onClick={() => {
                onHandoff([message.id])
              }}
            />
          )}
        </div>
      )}
    </article>
  )
}

/** When a used-up limit ends, for as long as that lies ahead. */
function ResetTime({ at }: { at: string }) {
  const words = useMinuteValue(now => (Date.parse(at) > now ? (resetWords(at, now) ?? '') : ''))
  return words && <span className="message-reset">{words}</span>
}

/** 「14:31 继续」: the Host does it by itself once the limit has ended, which has to lie ahead and within its reach. */
function SendLater({ at, pickUp, later }: { at: string; pickUp: boolean; later: NonNullable<TurnRetry['later']> }) {
  const time = useMinuteValue(now => {
    const left = Date.parse(at) - now
    return left > 0 && left <= SEND_LATER_MAX_MS ? dueTime(Date.parse(at), now) : ''
  })
  return (
    time && (
      <Button size="xs" variant="ghost" loading={later.busy} onClick={() => later.onSend(at)}>
        {pickUp ? COPY.pickUpAt(time) : COPY.retryAt(time)}
      </Button>
    )
  )
}

/**
 * A note: a quiet record line (「已停止」, a model switch). One that reports a failure (a model-service error, an interrupted
 * run) is a failed row: a red ✕, its reason, and 重试 when this device may resend the turn.
 */
function SystemNote({
  message,
  onRetry,
  onPickUp,
  later,
  action,
  voice,
}: {
  message: Message
  onRetry?: () => void
  onPickUp?: () => void
  later?: TurnRetry['later'] | undefined
  voice?: string | undefined
  /** The failure's own next step, ahead of 重试 where both are offered. */
  action?: { label: string; run: () => void }
}) {
  const failed = message.state === 'failed'
  // The Host's stop cut the turn off: no failure, but the person has to check what its tools did.
  const interrupted = message.interrupted === true
  const Icon = failed ? CloseGlyph : interrupted ? AlertGlyph : InfoGlyph
  return (
    <article
      className={`message message-system${failed ? ' is-failed' : interrupted ? ' is-interrupted' : ''}`}
      data-message-id={message.id}>
      <span className="process-slot" aria-hidden="true">
        <Icon size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
      </span>
      <p>
        {failed && voice && <VisibleText text={COPY.failedVoice(voice)} />}
        {message.text} {failed && message.resetsAt && <ResetTime at={message.resetsAt} />}
      </p>
      {failed && action && (
        <Button size="xs" variant="ghost" onClick={action.run}>
          {action.label}
        </Button>
      )}
      {failed && later && message.resetsAt && <SendLater at={message.resetsAt} pickUp={onPickUp !== undefined} later={later} />}
      {failed && onPickUp && (
        <Button size="xs" variant="ghost" onClick={onPickUp}>
          {COPY.pickUp}
        </Button>
      )}
      {failed && onRetry && (
        <Button size="xs" variant="ghost" icon={RotateCcw} onClick={onRetry}>
          {COPY.retry}
        </Button>
      )}
    </article>
  )
}

/**
 * An answer block's prose. While it is the live reply its newest text shows at an even pace (`usePacedText`); the
 * message keeps its whole text, and once it settles the whole text is what is drawn.
 */
function AssistantMessage({
  message,
  streaming,
  frozen,
  observeStream,
  personalBubble = false,
}: {
  message: Message
  streaming: boolean
  frozen: boolean
  observeStream: boolean
  personalBubble?: boolean
}) {
  const isStreaming = streaming && !frozen
  const text = usePacedText(message.text, isStreaming)
  const arrived = useLiveMount()
  const stream = useRef<HTMLDivElement>(null)
  useStreamingLayer(stream, observeStream && isStreaming && !!message.text)
  const wasStreamingRef = useRef(isStreaming)
  const [justSettled, setJustSettled] = useState(false)
  useLasting(() => {
    const prev = wasStreamingRef.current
    wasStreamingRef.current = isStreaming
    if (personalBubble && prev && !isStreaming && message.text.length > 0) {
      setJustSettled(true)
      const timer = setTimeout(() => setJustSettled(false), 460)
      return () => clearTimeout(timer)
    }
    if (isStreaming) setJustSettled(false)
    return undefined
  }, [personalBubble, isStreaming, message.text.length])
  const surfaceKind = personalBubble && message.text ? roomAgentSurfaceKind(message.text) : undefined
  const showText = !!message.text && (streaming || !repeatsQuestions(message))
  return (
    <article
      className={`message message-assistant ${isStreaming ? 'is-live' : ''}`}
      data-arrived={arrived ? '' : undefined}
      data-message-id={message.id}
      aria-label={streaming ? COPY.live : undefined}>
      <MessageAttachments attachments={message.attachments} output inline />
      {message.proposedPlan && <Badge className="message-proposed-plan">{COPY.proposedPlan}</Badge>}
      {showText && (
        <div
          ref={stream}
          className={personalBubble ? 'message-text agent-dm-bubble' : 'message-text'}
          data-surface={surfaceKind}
          data-streaming={personalBubble && isStreaming ? 'true' : undefined}
          data-settled-flash={personalBubble && justSettled ? 'true' : undefined}>
          <MessageContent text={text} streaming={streaming} messageId={message.id} messageAt={message.createdAt} />
        </div>
      )}
      {showText && <CodeSideTextQuestion kind="message" messageId={message.id} raw={message.text} source={stream} ask={!frozen} />}
      {!streaming && message.proposedPlan && <PlanDraft id={message.id} />}
      {!streaming && (message.suggestedQuestions || message.suggestedAnswer) && (
        <QuestionRecord questions={message.suggestedQuestions} result={message.suggestedAnswer} />
      )}
    </article>
  )
}

/**
 * One message row: the person's bubble (with its time, copy and 从这里编辑), an answer block's prose, or a note. The
 * author line opens the reply, a block's reasoning is a work row and the footer follows the last row (Transcript).
 */
export const MessageRow = memo(
  function MessageRow({
    message,
    sourceText,
    streaming = false,
    observeStream = false,
    frozen = false,
    coarse = false,
    arrived = false,
    arrivedSettled = false,
    delivery,
    harness,
    voice,
    onEdit,
    onRetry,
    onPickUp,
    later,
    action,
    onHandoff,
    personalBubble = false,
  }: {
    message: Message
    /** The private source binding supplies text in the sender’s own words. Offsets in the local prompt do not apply. */
    sourceText?: string | undefined
    streaming?: boolean
    observeStream?: boolean
    /** The connection is down: the caret stops saying more is coming. */
    frozen?: boolean
    /** Touch: a tap shows a message's time and actions. */
    coarse?: boolean
    /** The page saw the prompt arrive: its bubble rises in. */
    arrived?: boolean
    /** True when `SendingMessage` already animated the rise, so `data-arrived` stays without replaying CSS keyframes. */
    arrivedSettled?: boolean
    /** How far this prompt has got, while the agent has not answered. */
    delivery?: string
    /** The session's Harness by name, for what its first prompt says about a fork. */
    harness?: string
    /** A helper's name: who heard an undo or a message added to the running turn, in place of 「Harness」. */
    voice?: string
    /** Forks before this prompt with its text in the composer. */
    onEdit?: (message: Message) => void
    /** Resends the turn, from a failed note. */
    onRetry?: () => void
    /** Goes on with what the turn already did, from a failed note, ahead of 重试. */
    onPickUp?: () => void
    /** 继续 or 重试 once the limit a failed note speaks of has ended. */
    later?: TurnRetry['later']
    /** A failed note's own next step, ahead of 重试 where both are offered. */
    action?: { label: string; run: () => void }
    /** 交给代码任务… with this message chosen. */
    onHandoff?: (messageIds: string[]) => void
    /** Renders 1:1 Personal Agent prose in an Adaptive Soft Bubble (Code Session stays frameless). */
    personalBubble?: boolean
  }) {
    useLocale()
    if (message.role === 'user')
      return (
        <UserMessage
          message={message}
          sourceText={sourceText}
          coarse={coarse}
          arrived={arrived}
          arrivedSettled={arrivedSettled}
          delivery={delivery}
          harness={harness}
          voice={voice}
          onEdit={onEdit}
          {...(onHandoff ? { onHandoff } : {})}
        />
      )
    if (message.role === 'system')
      return (
        <SystemNote message={message} onRetry={onRetry} onPickUp={onPickUp} later={later} voice={voice} {...(action ? { action } : {})} />
      )
    return (
      <AssistantMessage
        message={message}
        streaming={streaming}
        frozen={frozen}
        observeStream={observeStream}
        personalBubble={personalBubble}
      />
    )
  },
  (a, b) =>
    a.sourceText === b.sourceText
    && a.streaming === b.streaming
    && a.observeStream === b.observeStream
    && a.frozen === b.frozen
    && a.coarse === b.coarse
    && a.arrived === b.arrived
    && a.arrivedSettled === b.arrivedSettled
    && a.delivery === b.delivery
    && a.harness === b.harness
    && a.voice === b.voice
    && a.onEdit === b.onEdit
    && a.onRetry === b.onRetry
    && a.onPickUp === b.onPickUp
    && a.later === b.later
    && a.action?.label === b.action?.label
    && a.action?.run === b.action?.run
    && a.onHandoff === b.onHandoff
    && a.personalBubble === b.personalBubble
    && a.message.id === b.message.id
    && a.message.interrupted === b.message.interrupted
    && a.message.errorCode === b.message.errorCode
    && a.message.resetsAt === b.message.resetsAt
    && a.message.text === b.message.text
    && a.message.forkContext === b.message.forkContext
    && a.message.importContext === b.message.importContext
    && a.message.accountSeed === b.message.accountSeed
    && a.message.nativeFork === b.message.nativeFork
    && a.message.state === b.message.state
    && a.message.role === b.message.role
    && a.message.createdAt === b.message.createdAt
    && a.message.queuedAt === b.message.queuedAt
    && a.message.completedAt === b.message.completedAt
    && a.message.model === b.message.model
    && a.message.attachments === b.message.attachments
    && a.message.fileRefs === b.message.fileRefs
    && a.message.origin === b.message.origin
    && a.message.suggestedQuestions === b.message.suggestedQuestions
    && a.message.suggestedAnswer === b.message.suggestedAnswer
    && a.message.questionReplyTo === b.message.questionReplyTo
    && a.message.proposedPlan === b.message.proposedPlan
    && a.message.steered === b.message.steered
    && a.message.steerDelivery === b.message.steerDelivery
    && a.message.steerWaitsFor === b.message.steerWaitsFor,
)
