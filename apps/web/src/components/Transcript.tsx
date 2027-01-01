import { Fragment, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { DEFER_WORK_STEPS, messageContainsId, TranscriptHydrationContext, type TranscriptHydration } from './transcriptHydration.ts'
import { WINDOW_FROM_TURNS, turnHeights, turnIndexOf } from './transcriptWindow.ts'
import { TurnSlotContext, useTranscriptWindow } from '../hooks/useTranscriptWindow.ts'
import { AlarmClock, Eraser, RotateCcw } from 'lucide-react'
import {
  type Approval,
  type HarnessInfo,
  type HarnessLogin,
  type Message,
  type RunLive,
  type TaskDetail,
  type TeamSummary,
  type TurnChanges,
} from '@latch-code/protocol'
import { FeishuIncoming, FeishuInternalAnswer, feishuAnswerAnchor, useFeishuTurn } from '../agents/FeishuConversationTurn.tsx'
import { THOUGHT_WORDS } from '../agents/personWords.ts'
import { formatRoomTimeDivider, shouldShowRoomTimeDivider } from '../agents/rooms/roomsModel.ts'
import { FileOpenContext } from '../preview/fileContext.ts'
import { clearPlainFileMedia } from '../preview/mediaCache.ts'
import { prewarmSessionMedia } from '../preview/prewarmMedia.ts'
import { wasSendingBubblePainted } from './SendingMessage.tsx'
import { CodeReturnLine } from '../handoffs/CodeReturnLine.tsx'
import { isCodeReturn } from '../handoffs/model.ts'
import { TeamResults } from '../teams/TeamResults.tsx'
import { returnOf } from '../teams/model.ts'
import {
  appendLiveReasoning,
  capRows,
  deliveryWords,
  gatheredWork,
  hasActiveSubagent,
  planStepActivity,
  reasoningSections,
  isBlocked,
  isPictureRow,
  isUiRow,
  isLive,
  liveMessageId,
  outcomeWords,
  liveTurn,
  ownTurnWords,
  resendText,
  canPickUp,
  resendWarning,
  runEndLine,
  sameData,
  sideEffects,
  toolRowId,
  turnBlocks,
  turnModel,
  turnRoute,
  turnOutcome,
  turnTimes,
  workSectionSummary,
  type TranscriptProjection,
  type Turn,
  type TurnBlock,
  type TurnOutcome,
  type WorkItem,
  type WorkStep,
} from '../conversation.ts'
import { useTranscriptProjection } from '../conversation/useTranscriptProjection.ts'
import { CodeSideAnswers } from '../conversation/CodeSideQuestions.tsx'
import { DeliveredMarkdown, ReplyViewport, TurnPictured } from '../MessageContent.tsx'
import { PictureGroup } from './PictureViewer.tsx'
import type { LoginSurface } from '../panel/terminal/loginRuns.ts'
import { TurnCards } from '../conversation/TurnCards.tsx'
import { RunEndNote, StatusLine, type StatusLineProps } from '../conversation/StatusLine.tsx'
import { FAILURE_ACTION_LABEL, failureAction, limitStepLabel, type FailureStep } from '../conversation/failureAction.ts'
import { ChatHistorySources, isChatHistoryResult } from '../conversation/ChatHistorySources.tsx'
import { ProjectSessionContext, ProjectSessionSources, type ProjectSessionContextValue } from '../conversation/ProjectSessionSources.tsx'
import { isProjectSessionResult } from '../conversation/projectSessionResults.ts'
import { PlanRow } from '../conversation/PlanRow.tsx'
import { TurnSummaryOptions, type TurnSummaryOptionsValue } from '../conversation/summaryOptions.ts'
import { announceChangesWrite, UNREAD_TURN_CHANGES, useChangesRevision, useTurnChanges } from '../conversation/useTurnChanges.ts'
import { isActive, messageTime } from '../format.ts'
import { FileSession } from './FileChip.tsx'
import { LinkDeliveryKey } from './MessageLink.tsx'
import { FileReferences } from './FileReferences.tsx'
import {
  AuthorLine,
  MessageRow,
  SpeakerLine,
  ThinkingRow,
  ThinkingBody,
  settledThoughtWords,
  TurnEditLocked,
  MoveToBackground,
  type LiveReasoning,
  type Speaker,
} from './MessageRow.tsx'
import { MESSAGE_COPY } from './messageRow.copy.ts'
import { ScreenshotGroup, ToolCard } from './ToolCard.tsx'
import { GeneratedImage } from './GeneratedImage.tsx'
import { GenerativeUiToolRow } from '../generative-ui/GenerativeUiCard.tsx'
import { KindGlyph } from '../conversation/KindGlyph.tsx'
import { SubagentApprovals, SubagentGroup, SubagentInspect, SubagentInspectedId, SubagentRow, SubagentStop } from './SubagentRow.tsx'
import { QuestionResultCard } from '../composer/QuestionDrawer.tsx'
import { QuestionReplySources } from './QuestionReply.tsx'
import { TurnFooter, type TurnRetry } from './TurnFooter.tsx'
import { VisibleText } from './VisibleText.tsx'
import { transcriptMarkdown } from '../exportMarkdown.ts'
import { useApi } from '../core/hostScope.tsx'
import { wholeDetail } from '../core/sessionHistory.ts'
import { useRunEnd } from '../hooks/useRunEnd.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useLiveDetail, type LiveDetail } from '../core/liveDetail.ts'
import {
  Button,
  Collapse,
  ICON_STROKE,
  Spinner,
  StatusWord,
  useLivePrevious,
  ChevronRightGlyph,
  CloseGlyph,
  writeClipboard,
} from '@latch-code/ui'
import { parseDuration, parseTime } from '../core/hostClock.ts'
import { RunClock, ThinkingLine } from './SessionStatus.tsx'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    forkBegin: '从「',
    forkEnd: (turn: number) => `」第 ${formatNumber(turn)} 轮分叉`,
    retry: '重试',
    pickUp: '继续',
    // What 继续 sends, as the person's own message.
    pickUpPrompt: '接着做刚才被打断的这一轮。先核对已经做完的部分，再做剩下的，不要重复已经做过的操作。',
    cleared: '清空了上下文',
    cancel: '取消',
    demo: '演示',
    speakerStarted: (value1: string | number) => `${value1} 已开始`,
    otherService: '另一个模型服务',
    sourceSession: '返回来源会话',
    restSteps: (count: number) => `显示其余 ${formatNumber(count)} 步`,
    hideRestSteps: (count: number) => `收起其余 ${formatNumber(count)} 步`,
    newContent: '新内容',
  },
  {
    forkBegin: 'Forked from “',
    forkEnd: (turn: number) => `”, turn ${formatNumber(turn)}`,
    retry: 'Retry',
    pickUp: 'Continue',
    pickUpPrompt: 'Pick up the turn that was cut off. First check what is already done, then do what is left, without repeating any of it.',
    cleared: 'Context cleared',
    cancel: 'Cancel',
    demo: 'Demo',
    speakerStarted: (value1: string | number) => `${value1} started`,
    otherService: 'Another model service',
    sourceSession: 'Back to source session',
    restSteps: (count: number) => plural(count, { one: 'Show {n} more step', other: 'Show {n} more steps' }),
    hideRestSteps: (count: number) => plural(count, { one: 'Hide {n} extra step', other: 'Hide {n} extra steps' }),
    newContent: 'New',
  },
)

/** What resending the latest turn takes, when this device may send now. */
export interface RetryAccess {
  onResend: (prompt: string, teamRequest?: true) => void
  /** Where the Host sends by itself at a later time and nothing waits for one here yet. */
  later?: { busy: boolean; onSend: (prompt: string, at: string) => void }
}

type Question = NonNullable<TaskDetail['questions']>[number]

/** What a row needs beyond its message; for a turn with no approval or question of its own it never changes. */
interface RowContext {
  sessionId: string
  approvals: readonly Approval[]
  questions: readonly Question[]
  /** The reply streaming in this turn, under the ID it keeps once committed. */
  streamingId?: string
  observeStream?: boolean
  liveReasoning?: LiveReasoning
  coarse: boolean
  /** The Host reports this turn is executing and its connection is live. */
  running: boolean
  /** The connection is down: rows stop spinning and ticking. */
  frozen: boolean
  /** A helper's conversation: its reasoning reads 「在想」 and 「想了 N 秒」. */
  person: boolean
}

function ToolRow({ message, context, onRetry }: { message: Message; context: RowContext; onRetry?: (() => void) | undefined }) {
  const approval = context.approvals.find(item => toolRowId(item) === message.id)
  return <ToolCard message={message} approval={approval} onRetry={onRetry} frozen={context.frozen} />
}

/** A question in reading order: it is answered in the drawer above the composer, and then this is the record of what was chosen. */
function QuestionRow({ message, context }: { message: Message; context: RowContext }) {
  const question = context.questions.find(item => `tool:${item.toolCallId}` === message.id)
  if (question) return null
  if (message.state === 'completed' && message.text.startsWith('{"kind":"latch.question-result"'))
    return <QuestionResultCard text={message.text} messageId={message.id} />
  return <ToolRow message={message} context={context} />
}

const DEFER_REST_STEPS = 16

type Disclosure = 'unopened' | 'open' | 'closed'

function containsStep(rows: readonly WorkStep[], id: string | undefined): boolean {
  return id !== undefined && rows.some(item => messageContainsId(item.message, id))
}

/**
 * The first steps in a section, with a second disclosure for the rest. Find and reveal can mount both disclosures.
 */
function StepList({
  rows,
  context,
  visible,
  rest,
  setRest,
}: {
  rows: readonly WorkStep[]
  context: RowContext
  visible: boolean
  rest: Disclosure
  setRest: (rest: Disclosure) => void
}) {
  const all = rest === 'open'
  const restId = useId()
  const hydration = useContext(TranscriptHydrationContext)
  const capped = useMemo(() => capRows(rows), [rows])
  const lazyRest =
    rest === 'unopened'
    && !hydration.forceMount
    && capped.rest.length > DEFER_REST_STEPS
    && !containsStep(capped.rest, hydration.revealMessageId)
  return (
    <div className="reads-rows">
      <StepRows rows={capped.shown} context={context} visible={visible} />
      {capped.count > 0 && (
        <>
          <button
            type="button"
            className="process-row steps-rest"
            aria-expanded={all}
            aria-controls={restId}
            onClick={() => {
              setRest(all ? 'closed' : 'open')
            }}>
            <span className="kind-glyph" aria-hidden="true" />
            <span className="process-label">
              <span className="process-object">{all ? COPY.hideRestSteps(capped.count) : COPY.restSteps(capped.count)}</span>
            </span>
          </button>
          <Collapse
            id={restId}
            className="steps-rest-body"
            open={all}
            lazy={lazyRest}
            onReveal={() => {
              setRest('open')
            }}>
            {!lazyRest && <StepRows rows={capped.rest} context={context} visible={visible && all} />}
          </Collapse>
        </>
      )}
    </div>
  )
}

// Collapse can defer this component's render, including the allocation of every row element.
function StepRows({ rows, context, visible }: { rows: readonly WorkStep[]; context: RowContext; visible: boolean }) {
  return rows.map(item => <WorkRow key={workItemKey(item)} item={item} context={context} visible={visible} />)
}

const workItemKey = (item: WorkStep): string => `${item.kind}:${item.message.id}`

type WorkSection = Extract<WorkItem, { kind: 'steps' }>

interface SectionView {
  key: number
  body: Disclosure
  rest: Disclosure
}

interface StepsRowProps {
  items: readonly WorkStep[]
  context: RowContext
  view: SectionView
  onDisclosure: (key: number, part: 'body' | 'rest', value: Disclosure) => void
  clock?: RunLive | undefined
  /** The turn ends with this section and its next step has not arrived. */
  between?: boolean
}

/** One disclosure at the section’s original position, from its first activity through the settled reply. */
const StepsRow = memo(function StepsRow({ items, context, view, onDisclosure, clock, between = false }: StepsRowProps) {
  const locale = useLocale()
  const bodyId = useId()
  const last = items.at(-1)
  // A reply can start reasoning again after prose. A reported duration closes the span before more text arrives.
  const thinkingId =
    last?.kind === 'thinking'
    && context.liveReasoning?.ms === undefined
    && (!last.hasProse || parseTime(context.liveReasoning?.startedAt) !== undefined)
      ? context.streamingId
      : undefined
  const summary = useMemo(() => workSectionSummary(items, thinkingId, context.running), [items, thinkingId, context.running, locale])
  const thinking = summary.running && summary.words === undefined
  // The turn's last section between two steps: the Harness is still at work and nothing of this section runs. It keeps
  // the turn's indicator and clock, so they do not leave for a line below and come back with every step.
  const waiting = between && clock !== undefined && !summary.running
  const active = summary.running || waiting
  const thought = items.length === 1 && last?.kind === 'thinking' ? last.message : undefined
  const liveThought = thought !== undefined && thought.id === context.streamingId
  const duration = parseDuration(liveThought ? context.liveReasoning?.ms : thought?.reasoningMs)
  const words =
    summary.words
    ?? (thinking || waiting ? (context.person ? THOUGHT_WORDS.live : MESSAGE_COPY.thinking) : settledThoughtWords(duration, context.person))
  const text = thought?.reasoning
  const sections = useMemo(() => (text ? reasoningSections(text, thinking) : undefined), [text, thinking])
  const open = view.body === 'open'
  const hydration = useContext(TranscriptHydrationContext)
  // An unopened live section can grow beyond the mounting budget. Keep its contents after the reader opens it.
  const lazy =
    view.body === 'unopened' && !hydration.forceMount && items.length > DEFER_WORK_STEPS && !containsStep(items, hydration.revealMessageId)
  // An open group shows activity on the step itself. A lone thought owns its body and keeps the indicator here.
  const showSpinner = waiting || (summary.running && (!open || thought !== undefined))
  return (
    <div
      className={`reads-row steps-row${thought ? ' thinking' : ''}${thought && thinking ? ' is-live' : ''}`}
      data-open={open ? '' : undefined}
      data-step-start={items[0]?.message.id}
      data-step-end={items.at(-1)?.message.id}>
      <button
        type="button"
        className={thought ? 'process-row thinking-toggle' : 'process-row'}
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => {
          onDisclosure(view.key, 'body', open ? 'closed' : 'open')
        }}>
        {showSpinner ? (
          <span className="kind-glyph" aria-hidden="true">
            <Spinner size={12} />
          </span>
        ) : (
          <KindGlyph kind={thought ? 'think' : 'steps'} />
        )}
        <span className="process-label">
          <span className="process-object">
            <VisibleText text={words} />
          </span>
        </span>
        {active && clock && <RunClock live={clock} named />}
        <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
      <Collapse
        id={bodyId}
        open={open}
        lazy={lazy}
        onReveal={() => {
          onDisclosure(view.key, 'body', 'open')
        }}>
        {sections ? (
          <ThinkingBody sections={sections} open={open} streaming={thinking} observe={context.observeStream === true && !context.frozen} />
        ) : !thought && !lazy ? (
          <StepList
            rows={items}
            context={context}
            visible={open}
            rest={view.rest}
            setRest={value => {
              onDisclosure(view.key, 'rest', value)
            }}
          />
        ) : null}
      </Collapse>
    </div>
  )
}, sameStepsProps)

function WorkRow({
  item,
  context,
  onRetry,
  visible = true,
}: {
  item: WorkStep
  context: RowContext
  onRetry?: (() => void) | undefined
  visible?: boolean
}) {
  if (item.kind === 'tool' && item.message.subagent) return <SubagentRow message={item.message} frozen={context.frozen} />
  if (item.kind === 'tool') return <ToolRow message={item.message} context={context} onRetry={onRetry} />
  const streaming = visible && item.message.id === context.streamingId
  return (
    <ThinkingRow
      text={item.message.reasoning ?? ''}
      live={streaming && !item.hasProse}
      streaming={streaming}
      observeStream={context.observeStream === true}
      reasoningMs={item.message.reasoningMs}
      liveTimes={streaming ? context.liveReasoning : undefined}
      frozen={context.frozen}
      person={context.person}
    />
  )
}

type WorkBlock = Extract<TurnBlock, { kind: 'work' }>

interface WorkSections {
  items: readonly WorkItem[]
  views: ReadonlyMap<string, SectionView>
  nextKey: number
}

const sectionHead = (section: WorkSection): string => workItemKey(section.items[0]!)

function inheritedDisclosure(views: readonly SectionView[], part: 'body' | 'rest'): Disclosure {
  if (views.some(view => view[part] === 'open')) return 'open'
  return views.some(view => view[part] === 'closed') ? 'closed' : 'unopened'
}

/** An exception can split a section. Its surviving steps keep the disclosure, and the focused part keeps the section key. */
function workSections(items: readonly WorkItem[], previous?: WorkSections, focusedId?: string): WorkSections {
  const sections = items.filter(item => item.kind === 'steps')
  // Appended steps and streamed reasoning usually leave every section head in place. Keep the latest items for when
  // a head does change, and only then match the individual steps across sections.
  if (previous && sections.length === previous.views.size && sections.every(section => previous.views.has(sectionHead(section))))
    return { ...previous, items }

  const previousByStep = new Map<string, SectionView>()
  if (previous) {
    for (const item of previous.items) {
      if (item.kind !== 'steps') continue
      const view = previous.views.get(sectionHead(item))!
      for (const step of item.items) previousByStep.set(workItemKey(step), view)
    }
  }
  const focusedKey = focusedId === undefined ? undefined : `tool:${focusedId}`
  const focusedView = focusedKey === undefined ? undefined : previousByStep.get(focusedKey)
  const focused =
    focusedView === undefined ? undefined : sections.find(section => section.items.some(step => workItemKey(step) === focusedKey))
  const ordered = focused ? [focused, ...sections.filter(section => section !== focused)] : sections
  const views = new Map<string, SectionView>()
  const used = new Set<number>()
  let nextKey = previous?.nextKey ?? 0
  for (const section of ordered) {
    const inherited = previousByStep.size
      ? section.items.map(step => previousByStep.get(workItemKey(step))).filter(view => view !== undefined)
      : NONE
    const kept = (section === focused ? focusedView : undefined) ?? inherited.find(view => !used.has(view.key))
    const key = kept?.key ?? nextKey++
    used.add(key)
    const body = inheritedDisclosure(inherited, 'body')
    const rest = inheritedDisclosure(inherited, 'rest')
    views.set(sectionHead(section), kept?.body === body && kept.rest === rest ? kept : { key, body, rest })
  }
  return { items, views, nextKey }
}

function NewContentDivider({ messageId, inWork = false }: { messageId: string; inWork?: boolean }) {
  useLocale()
  return (
    <div className={inWork ? 'new-mark is-block' : 'new-mark'} data-new-mark={messageId} role="separator" aria-label={COPY.newContent}>
      <span>{COPY.newContent}</span>
    </div>
  )
}

interface WorkBlockProps {
  block: WorkBlock
  context: RowContext
  clock?: RunLive | undefined
  clockStep?: WorkStep | undefined
  between?: boolean | undefined
  retryId?: string | undefined
  onRetry?: (() => void) | undefined
  newMark?: { messageId: string; rowIndex: number } | undefined
}

const WorkBlockView = memo(function WorkBlockView({
  block,
  context,
  clock,
  clockStep,
  between,
  retryId,
  onRetry,
  newMark,
}: WorkBlockProps) {
  const [focusedId, setFocusedId] = useState<string>()
  const [seenSections, setSections] = useState(() => workSections(block.items))
  const sections = seenSections.items === block.items ? seenSections : workSections(block.items, seenSections, focusedId)
  if (sections !== seenSections) setSections(sections)
  const disclose = useCallback((key: number, part: 'body' | 'rest', value: Disclosure) => {
    setSections(previous => {
      for (const [section, view] of previous.views) {
        if (view.key !== key || view[part] === value) continue
        return { ...previous, views: new Map(previous.views).set(section, { ...view, [part]: value }) }
      }
      return previous
    })
  }, [])
  return (
    <SubagentApprovals.Provider value={context.approvals}>
      <div
        className="work-rows"
        onFocus={event => {
          setFocusedId(event.target.closest<HTMLElement>('[data-message-id]')?.dataset.messageId)
        }}
        onBlur={event => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(undefined)
        }}>
        {gatheredWork(block.items, context.approvals).map((item, rowIndex) => {
          const divider = newMark && newMark.rowIndex === rowIndex ? <NewContentDivider messageId={newMark.messageId} inWork /> : null
          let row: ReactNode
          if (item.kind === 'team')
            row = <SubagentGroup key={`team:${item.messages[0]!.id}`} messages={item.messages} frozen={context.frozen} />
          else if (item.kind === 'screenshots')
            row = <ScreenshotGroup key={`screenshots:${item.messages[0]!.id}`} messages={item.messages} frozen={context.frozen} />
          else if (item.kind === 'steps') {
            const view = sections.views.get(sectionHead(item))!
            const ownsClock = item.items[0] === clockStep
            row = (
              <StepsRow
                key={view.key}
                items={item.items}
                context={context}
                view={view}
                onDisclosure={disclose}
                clock={ownsClock ? clock : undefined}
                between={ownsClock && between === true}
              />
            )
          } else {
            row = (
              <WorkRow key={workItemKey(item)} item={item} context={context} onRetry={item.message.id === retryId ? onRetry : undefined} />
            )
          }
          if (!divider) return row
          return (
            <Fragment key={`mark:${rowIndex}`}>
              {divider}
              {row}
            </Fragment>
          )
        })}
      </div>
    </SubagentApprovals.Provider>
  )
}, sameWorkBlockProps)

interface TurnViewProps {
  turn: Turn
  /** The last projected turn when `turn` also carries an uncommitted streaming reply. */
  committedTurn?: Turn | undefined
  sourceMessages?: readonly Message[]
  onRevealSource?: (messageId: string) => void
  context: RowContext
  replyViewport?: RefObject<Element | null>
  /** Stands in for the Harness in what the status says, and beside it on the author line: only the demo model does. */
  engine?: string
  harnessName: string
  /** 我的 Agent's conversation: the helper answers, and the Harness and model are not named. */
  speaker?: Speaker
  /** How to log in to this session's harness, shown when a turn ends for want of it. */
  login?: { harnessId: string; account?: boolean | undefined; login: HarnessLogin; surface: LoginSurface } | undefined
  harness?: Pick<HarnessInfo, 'capabilities' | 'level' | 'permission'> | undefined
  /** The model that answered, or that the run uses before its first step records one, and its service's name. */
  model?: string
  provider?: string
  /** The model the session had chosen, when another one answered: the author line says both. */
  chosen?: { model: string; reported: boolean }
  /** A 「出错时改用」 service answered this turn: its name. */
  fallback?: string
  trailingLive: boolean
  latest: boolean
  hasInsert: boolean
  outcome?: TurnOutcome
  /** The turn's message is a team's results, sent by the Host: the team, or `true` where the page has no record of it. */
  teamReturn?: TeamSummary | true
  codeReturn?: true
  /** The page saw this turn arrive: its prompt rises in. */
  arrived: boolean
  /** True when `SendingMessage` already animated the user prompt, so confirmation keeps `data-arrived` without replaying `message-rise`. */
  userArrivedSettled?: boolean
  /** The model or thinking changed from the turn before: what changed, as `from → to`. */
  switched?: string
  /** Quiet IM time divider above a 1:1 Personal Agent turn when >= 15 min or a new day passed. */
  timeDivider?: string
  status?: StatusLineProps
  /** How far the prompt has got, while the agent has not answered. */
  delivery?: string
  summary?: TaskDetail['summary']
  plan?: TaskDetail['plan']
  retry?: TurnRetry
  reportedContext?: number
  /** Fork from, and copy the record up to, the turn's last row; only a settled turn offers them. */
  onForkFrom?: (messageId: string) => void
  onCopyUpTo?: (messageId: string) => void
  /** Forks before this turn with the prompt in the composer. */
  onEdit?: (message: Message) => void
  /** 交给代码任务… with the chosen messages. */
  onHandoff?: (messageIds: string[]) => void
  onContinue?: () => void
  /** 已核对 on the run's end line. */
  checkUnknown?: boolean
  /** The failure steps this device can take, and how. */
  onFailureStep?: FailureSteps
  changes?: TurnChanges
  onChangesError?: (error: unknown) => void
  /** Keep this tool row from the context contributor visible, including plan-update calls. */
  contextToolMessageId?: string
  /** First message ID that arrived while the reader was away, when this turn owns the in-flow divider. */
  newMarkId?: string
}

type TurnNewMarkPlacement =
  | { kind: 'turn' }
  | { kind: 'reply' }
  | { kind: 'before-block'; blockIndex: number }
  | { kind: 'inside-work'; blockIndex: number; rowIndex: number }
  | { kind: 'after-blocks' }

function workRowMessageIds(row: ReturnType<typeof gatheredWork>[number]): readonly string[] {
  if (row.kind === 'team' || row.kind === 'screenshots') return row.messages.map(message => message.id)
  if (row.kind === 'steps') return row.items.map(step => step.message.id)
  return [row.message.id]
}

function resolveTurnNewMark(
  turn: Turn,
  blocks: readonly TurnBlock[],
  approvals: readonly Approval[],
  newMarkId: string,
): TurnNewMarkPlacement {
  if (turn.user?.id === newMarkId) return { kind: 'turn' }
  const replyOrder = new Map<string, number>()
  for (let index = 0; index < turn.replies.length; index++) replyOrder.set(turn.replies[index]!.id, index)
  const markIndex = replyOrder.get(newMarkId)
  if (markIndex === undefined) return { kind: 'reply' }
  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
    const block = blocks[blockIndex]!
    if (block.kind !== 'work') {
      const index = replyOrder.get(block.message.id)
      if (index !== undefined && index >= markIndex) {
        return blockIndex === 0 && turn.user ? { kind: 'reply' } : { kind: 'before-block', blockIndex }
      }
      continue
    }
    const rows = gatheredWork(block.items, approvals)
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
      const rowIds = workRowMessageIds(rows[rowIndex]!)
      let minIndex = Infinity
      let maxIndex = -1
      for (const id of rowIds) {
        const index = replyOrder.get(id)
        if (index === undefined) continue
        if (index < minIndex) minIndex = index
        if (index > maxIndex) maxIndex = index
      }
      if (maxIndex < markIndex) continue
      if (blockIndex === 0 && rowIndex === 0) {
        return minIndex >= markIndex && turn.user ? { kind: 'reply' } : { kind: 'before-block', blockIndex: 0 }
      }
      if (rowIndex === 0) return { kind: 'before-block', blockIndex }
      return { kind: 'inside-work', blockIndex, rowIndex }
    }
  }
  return blocks.length === 0 && turn.user ? { kind: 'reply' } : { kind: 'after-blocks' }
}

function sameShallowObject(a: object | undefined, b: object | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && Object.is(left[key], right[key]))
}

function sameRowContext(left: RowContext, right: RowContext): boolean {
  if (left === right) return true
  const fields = Object.keys(left) as Array<keyof RowContext>
  if (fields.length !== Object.keys(right).length) return false
  return fields.every(
    field =>
      Object.is(left[field], right[field])
      || ((field === 'approvals' || field === 'questions' || field === 'liveReasoning') && sameData(left[field], right[field])),
  )
}

/** The header clock reads only the run's start and the time spent waiting for approval. */
function sameClock(left: RunLive | undefined, right: RunLive | undefined): boolean {
  return (
    left === right
    || (left !== undefined
      && right !== undefined
      && left.runStartedAt === right.runStartedAt
      && left.runWaitMs === right.runWaitMs
      && left.runWaitingSince === right.runWaitingSince)
  )
}

function sameStepsProps(left: StepsRowProps, right: StepsRowProps): boolean {
  return (
    left.items === right.items
    && left.view === right.view
    && left.onDisclosure === right.onDisclosure
    && sameClock(left.clock, right.clock)
    && left.between === right.between
    && sameRowContext(left.context, right.context)
  )
}

function sameWorkBlockProps(left: WorkBlockProps, right: WorkBlockProps): boolean {
  const { context: leftContext, clock: leftClock, newMark: leftMark, ...leftProps } = left
  const { context: rightContext, clock: rightClock, newMark: rightMark, ...rightProps } = right
  return (
    sameShallowObject(leftProps, rightProps)
    && sameClock(leftClock, rightClock)
    && sameShallowObject(leftMark, rightMark)
    && sameRowContext(leftContext, rightContext)
  )
}

/**
 * A settled turn draws only when its own data changes, so a streaming frame costs the turn that is streaming. Every prop
 * counts unless named here, so a new one can only cost a render, never leave a turn stale.
 */
function sameTurnProps(a: TurnViewProps, b: TurnViewProps): boolean {
  const keys = Object.keys(a) as Array<keyof TurnViewProps>
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key => {
    if (Object.is(a[key], b[key])) return true
    if (key === 'retry')
      return (
        a.retry !== undefined
        && b.retry !== undefined
        && a.retry.warning === b.retry.warning
        && a.retry.onPickUp === b.retry.onPickUp
        && a.retry.later?.busy === b.retry.later?.busy
      )
    if (key === 'chosen')
      return (
        a.chosen !== undefined && b.chosen !== undefined && a.chosen.model === b.chosen.model && a.chosen.reported === b.chosen.reported
      )
    if (key === 'status') return sameShallowObject(a.status, b.status)
    if (key === 'harness' || key === 'changes' || key === 'plan' || key === 'login' || key === 'speaker' || key === 'teamReturn')
      return sameData(a[key], b[key])
    return key === 'context' && sameRowContext(a.context, b.context)
  })
}

const NONE: readonly never[] = []

/** Only body-frame fields, committed messages (already tracked by `projection`), and tail-only `plan` are omitted; new fields stay in the key. */
function historyDetail(detail: TaskDetail): Record<string, unknown> {
  const {
    liveText: _text,
    liveReasoning: _reasoning,
    cursor: _cursor,
    sync: _sync,
    lastOutputAt: _output,
    messages: _messages,
    plan: _plan,
    ...rest
  } = detail
  const { updatedAt: _updated, live, ...summary } = detail.summary
  const { lastEventAt: _event, lastOutputAt: _liveOutput, ...phase } = live ?? {}
  return { ...rest, summary: { ...summary, ...(live ? { live: phase } : {}) } }
}

const HISTORY_DATA = new Set(['detail', 'approvals', 'harness', 'login', 'speaker', 'changes', 'failureSteps', 'teams'])

/** New props compare by identity unless they are one of the JSON values whose every field we already read. */
function sameHistoryInputs(before: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const keys = Object.keys(before)
  return (
    keys.length === Object.keys(next).length
    && keys.every(
      key => Object.hasOwn(next, key) && (Object.is(before[key], next[key]) || (HISTORY_DATA.has(key) && sameData(before[key], next[key]))),
    )
  )
}

const TURNS_PER_GROUP = 24

interface TurnGroups {
  byTurn: Map<string, number>
  nextId: number
  starts: { id: number; index: number }[]
}

function groupTurns(turns: readonly Turn[], previous: TurnGroups | undefined): TurnGroups {
  const known = turns.map(turn => previous?.byTurn.get(turn.key))
  const upcoming = [...known]
  for (let index = upcoming.length - 2; index >= 0; index--) upcoming[index] ??= upcoming[index + 1]

  const byTurn = new Map<string, number>()
  const starts: TurnGroups['starts'] = []
  const used = new Set<number>()
  let nextId = previous?.nextId ?? 0
  for (const [index, turn] of turns.entries()) {
    const last = starts.at(-1)
    const oldId = known[index]
    // Keep newly inserted content between members of the same group inside it, even when it was already full.
    if (last && (oldId === last.id || (oldId === undefined && (last.id === upcoming[index] || index - last.index < TURNS_PER_GROUP)))) {
      byTurn.set(turn.key, last.id)
      continue
    }
    // A reordered snapshot can split an old group into multiple runs. Its key can only be used once.
    const id = oldId !== undefined && !used.has(oldId) ? oldId : nextId++
    starts.push({ id, index })
    used.add(id)
    byTurn.set(turn.key, id)
  }
  return { byTurn, nextId, starts }
}

// A stable group lets React skip its children on body-only frames. It adds no DOM parent to the turn list.
const TurnGroup = memo(function TurnGroup({ rows }: { rows: ReactNode[] }) {
  return rows
})

/**
 * A settled turn far from the viewport of a long conversation: an empty box of the height the turn last measured, with
 * the turn's own spacing, so the scrollbar and everything below stay where they were (`useTranscriptWindow`).
 */
const TurnPlaceholder = memo(function TurnPlaceholder({
  turnKey,
  height,
  hasInsert,
}: {
  turnKey: string
  height: number
  hasInsert: boolean
}) {
  const slot = useContext(TurnSlotContext)
  const ref = useCallback((element: HTMLDivElement | null) => (element && slot ? slot(turnKey, element) : undefined), [slot, turnKey])
  return (
    <div
      ref={ref}
      className="turn turn-slot"
      data-turn-slot={turnKey}
      data-settled=""
      data-has-insert={hasInsert ? '' : undefined}
      aria-hidden="true"
      style={{ blockSize: `${height}px` }}
    />
  )
})

/** Which of a group's turns are mounted, as one character each. */
function groupMask(start: number, end: number, mounted: (index: number) => boolean): string {
  let mask = ''
  for (let index = start; index < end; index++) mask += mounted(index) ? '1' : '0'
  return mask
}

/** A line across the conversation where the session itself changed between two turns, or went on by itself (`messageId`). */
function TimelineDivider({ icon: Glyph, text, messageId }: { icon?: typeof Eraser; text: string; messageId?: string }) {
  return (
    <div className="timeline-divider" role="note" data-message-id={messageId}>
      <span>
        {Glyph && <Glyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />}
        {text}
      </span>
    </div>
  )
}

/**
 * A failed note's own next step, when its code names one this device can take: 设置 › Harness or 模型服务, or a new session
 * from this one's record. `none`: no button at all (the project recovery panel already offers the way on).
 */
interface FailureSteps {
  /** The session can go on as another account, chosen in the model panel. */
  otherAccount: boolean
  has(step: FailureStep): boolean
  take(step: FailureStep): void
}

// Row actions outlive the render that made them. Keep their closures out of the scope holding the transcript.
function stepsFor(
  available: readonly FailureStep[] | undefined,
  otherAccount: boolean,
  take: FailureSteps['take'],
): FailureSteps | undefined {
  return available?.length ? { has: step => available.includes(step), otherAccount, take } : undefined
}

/** Deliver changes in run state and undo eligibility directly to the file cards. */
function useTurnSummaryOptions(
  sessionId: string,
  changes: TranscriptProps['changes'],
  active: boolean,
  cardsRevision: string,
  loading: boolean,
  refreshChanges: () => void,
) {
  const undo = changes?.undo ?? 'read-only'
  const offline = changes?.offline === true
  const tracksChanges = changes?.enabled === true
  const unread = tracksChanges && !active && loading
  return useMemo<TurnSummaryOptionsValue>(
    () => ({
      undo,
      offline,
      unread,
      ...(tracksChanges ? { records: { active, revision: cardsRevision } } : {}),
      refresh: refreshSummary(sessionId, refreshChanges),
    }),
    [undo, offline, tracksChanges, active, cardsRevision, unread, refreshChanges, sessionId],
  )
}

function refreshSummary(sessionId: string, refresh: () => void) {
  return () => {
    refresh()
    announceChangesWrite(sessionId, 'conversation')
  }
}

function failureStep(
  message: Message,
  onStep: FailureSteps | undefined,
  onContinue: (() => void) | undefined,
  latest: boolean,
): { kind: string; label: string; run: () => void } | undefined {
  if (message.role !== 'system' || message.state !== 'failed') return undefined
  if (message.errorCode === 'usage-limited')
    return onStep?.has('model') ? { kind: 'limit', label: limitStepLabel(onStep.otherAccount), run: () => onStep.take('model') } : undefined
  const kind = failureAction(message.errorCode)
  if (kind === 'none') return { kind, label: '', run: () => {} }
  // A new native session or in-place continuation goes on from the session as it is now: only the latest turn offers it.
  if ((kind === 'reseed' || kind === 'continue-turn') && !latest) return undefined
  if (kind === 'continue') return onContinue ? { kind, label: FAILURE_ACTION_LABEL.continue, run: onContinue } : undefined
  if (kind === 'retry' || !onStep?.has(kind)) return undefined
  return { kind, label: FAILURE_ACTION_LABEL[kind], run: () => onStep.take(kind) }
}

/** Why a turn did not simply finish, on a line that stays: a failed one in red with its ways on, a stopped one quietly. */
function OutcomeRecord({
  turn,
  outcome,
  onRetry,
  onPickUp,
}: {
  turn: Turn
  outcome: TurnOutcome
  onRetry?: (() => void) | undefined
  onPickUp?: (() => void) | undefined
}) {
  const words = outcomeWords(turn, outcome)
  if (words.length === 0) return null
  const at = turnTimes(turn).sentAt
  return (
    <p className={`turn-record outcome-${outcome}`}>
      {outcome === 'failed' && (
        <span className="process-slot" aria-hidden="true">
          <CloseGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
        </span>
      )}
      <span>{[...words.slice(0, 1), ...(at !== undefined ? [messageTime(at, Date.now())] : []), ...words.slice(1)].join(' · ')}</span>
      {outcome === 'failed' && onPickUp && (
        <Button size="xs" variant="ghost" onClick={onPickUp}>
          {COPY.pickUp}
        </Button>
      )}
      {outcome === 'failed' && onRetry && (
        <Button size="xs" variant="ghost" icon={RotateCcw} onClick={onRetry}>
          {COPY.retry}
        </Button>
      )}
    </p>
  )
}

const TurnView = memo(function TurnView({
  login,
  turn,
  committedTurn,
  onRevealSource,
  sourceMessages,
  replyViewport,
  engine,
  harnessName,
  speaker,
  harness,
  model,
  provider,
  chosen,
  fallback,
  trailingLive,
  latest,
  hasInsert,
  outcome,
  teamReturn,
  codeReturn,
  arrived,
  userArrivedSettled = false,
  status,
  delivery,
  summary,
  plan,
  context: rowContext,
  switched,
  timeDivider,
  retry,
  reportedContext,
  onForkFrom,
  onCopyUpTo,
  onEdit,
  onHandoff,
  onContinue,
  checkUnknown,
  onFailureStep,
  changes,
  onChangesError,
  contextToolMessageId,
  newMarkId,
}: TurnViewProps) {
  const locale = useLocale()
  const slot = useContext(TurnSlotContext)
  const turnKey = turn.key
  const slotRef = useCallback((element: HTMLDivElement | null) => (element && slot ? slot(turnKey, element) : undefined), [slot, turnKey])
  const [tapped, setTapped] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const committed = committedTurn ?? turn
  const liveReply = committedTurn ? turn.replies.at(-1)! : undefined
  const committedBlocks = useMemo(() => turnBlocks(committed, contextToolMessageId), [committed, contextToolMessageId])
  const liveReplyId = liveReply?.id
  const liveReasoning = liveReply?.reasoning
  const liveHasProse = Boolean(liveReply?.text)
  // Reasoning stays on the reply after prose starts. Only the prose row redraws as more text arrives.
  const workBlocks = useMemo(
    () =>
      liveReplyId !== undefined && liveReasoning
        ? appendLiveReasoning(committedBlocks, { id: liveReplyId, reasoning: liveReasoning }, liveHasProse)
        : committedBlocks,
    [committedBlocks, liveReplyId, liveReasoning, liveHasProse],
  )
  const blocks: readonly TurnBlock[] = liveReply?.text ? [...workBlocks, { kind: 'prose', message: liveReply }] : workBlocks
  // What the turn's generated pictures measure, so the reply's 「下载原图」 to the same file is not shown again.
  const pictured = useMemo(
    () =>
      committedBlocks.flatMap(block =>
        block.kind === 'picture'
          ? (block.message.attachments ?? [])
              .filter(item => item.kind === 'image')
              .map(item => ({
                size: item.size,
                ...(item.width ? { width: item.width } : {}),
                ...(item.height ? { height: item.height } : {}),
              }))
          : [],
      ),
    [committedBlocks],
  )
  const end = turn.replies.at(-1) ?? turn.user
  const recorded = useMemo(() => {
    const hasRecordedOutputs = (message: Message) => message.outputs !== undefined || message.outputsTruncated || message.outputsUnavailable
    return (
      committed.replies.findLast(hasRecordedOutputs) ?? (committed.user && hasRecordedOutputs(committed.user) ? committed.user : undefined)
    )
  }, [committed])
  const outputs = recorded && !recorded.outputsPending ? recorded : undefined
  const hasOutputs = !!(recorded?.outputs?.length || recorded?.outputsTruncated || recorded?.outputsUnavailable)
  const source = useFeishuTurn()
  const outbound = source?.outgoing
  const presented = feishuAnswerAnchor(turn.replies, outbound)
  const hasReply = turn.replies.length > 0 || trailingLive || hasOutputs || Boolean(plan?.length) || outbound !== undefined
  const planActive = trailingLive && !rowContext.frozen
  const planVisible = Boolean(plan?.length)
  const planActivity = useMemo(() => planStepActivity(committed, planActive && planVisible), [committed, planActive, planVisible, locale])
  const personal = speaker !== undefined
  const speakerHue = speaker ? (speaker.avatar === 'unknown' ? 'neutral' : speaker.avatar.hue) : undefined
  const hasProjectSources = useMemo(() => personal && committed.replies.some(isProjectSessionResult), [personal, committed])
  // The reply's author line and first block fade in when the page saw them appear, not after a load or a switch.
  const replyBefore = useLivePrevious(hasReply)
  const replyArrived = hasReply && (arrived || replyBefore === false)
  // A helper speaks for itself; only a login, which the person must do in the Harness, names the Harness.
  // After a tool the next answer is still pending. Streaming reasoning or a recorded answer already fills that place.
  const hasAnswer = end?.role === 'assistant' && (end.text || end.attachments?.length || end.id === rowContext.streamingId)
  const live = trailingLive && !rowContext.frozen && summary?.status === 'running' ? summary.live : undefined
  const queued = live?.harnessQueue !== undefined || live?.queued === true
  const awaitingSubagents = Boolean(live?.awaitingSubagents && live.awaitingSubagents > 0)
  const trailingTool = status?.messageFacts?.trailing
  // Running subagent rows sit outside step groups; do not let them mask a live parent step or streaming thought.
  const activeToolId =
    trailingTool && !trailingTool.subagent
      ? trailingTool.id
      : trailingTool?.subagent
        ? committed.replies.findLast(message => message.role === 'tool' && message.state === 'running' && !message.subagent)?.id
        : undefined
  const activeStepId = live && !queued ? (activeToolId ?? rowContext.streamingId) : undefined
  const clockLive = live !== undefined && !queued
  const committedActiveId = activeStepId === liveReply?.id ? undefined : activeStepId
  const committedClock = useMemo(() => {
    if (committedActiveId === undefined) return undefined
    for (const block of committedBlocks) {
      if (block.kind !== 'work') continue
      for (const item of block.items) {
        if (item.kind === 'steps' && item.items.some(step => step.message.id === committedActiveId))
          return { blockKey: block.key, step: item.items[0] }
      }
    }
    return undefined
  }, [committedBlocks, committedActiveId])
  const reasoningNow = Boolean(liveReply?.reasoning && liveReply.id === activeStepId)
  // The active synthetic thought may directly precede the prose. Otherwise a section gets the fallback clock only at the end.
  const lastBlock = blocks.at(reasoningNow && liveReply?.text ? -2 : -1)
  const lastItem = lastBlock?.kind === 'work' ? lastBlock.items.at(-1) : undefined
  const clockPlace =
    committedClock
    ?? (clockLive && (!awaitingSubagents || reasoningNow) && lastBlock?.kind === 'work' && lastItem?.kind === 'steps'
      ? { blockKey: lastBlock.key, step: lastItem.items[0] }
      : undefined)
  const between = !committedClock && !reasoningNow && !awaitingSubagents
  const thinking = (queued || (!hasAnswer && !awaitingSubagents)) && !clockPlace ? live : undefined
  // Standard reports tracking as "model" in its summary, external Harnesses as "starting". The detail distinguishes it.
  const tracking = status?.detail.activity?.phase === 'tracking'
  const voice = speaker?.name ?? engine ?? harnessName
  const endVoice = summary?.runEnd?.reason === 'login-required' ? harnessName : voice
  const runEnd = summary && !trailingLive && latest ? runEndLine(summary, endVoice) : undefined
  const pressRetry = useStableCallback(() => {
    if (retry?.warning) setConfirming(true)
    else retry?.onResend()
  })
  const onRetry = retry ? pressRetry : undefined
  const onPickUp = retry?.onPickUp
  // One 重试 in the turn's reading order: on what failed last. A call the harness refused itself did not fail.
  const { lastFailed, speaksFailure } = useMemo(() => {
    const failedHere = (message: Message) =>
      (message.role === 'tool' || message.role === 'system') && message.state === 'failed' && !isBlocked(message)
    return {
      // A picture or interactive UI card that was not made says so in its own place, with no 重试 of its own.
      lastFailed: committed.replies.findLast(message => failedHere(message) && !isPictureRow(message) && !isUiRow(message))?.id,
      speaksFailure: committed.replies.some(failedHere),
    }
  }, [committed])
  const userRow = turn.user && (
    <MessageRow
      message={turn.user}
      sourceText={source?.incoming}
      coarse={rowContext.coarse}
      arrived={arrived}
      arrivedSettled={userArrivedSettled}
      harness={speaker ? speaker.name : harnessName}
      {...(speaker ? { voice: speaker.name } : {})}
      {...(delivery ? { delivery } : {})}
      {...(onEdit && !source ? { onEdit } : {})}
      {...(onHandoff ? { onHandoff } : {})}
    />
  )
  const showOutcome = outcome !== undefined && outcome !== 'completed' && !runEnd && !(outcome === 'failed' && speaksFailure)
  const newMarkPlacement = useMemo(
    () => (newMarkId ? resolveTurnNewMark(turn, blocks, rowContext.approvals, newMarkId) : undefined),
    [newMarkId, turn, blocks, rowContext.approvals],
  )
  return (
    <div
      ref={slotRef}
      className="turn"
      data-turn={turn.key}
      data-settled={latest ? undefined : ''}
      data-has-insert={hasInsert ? '' : undefined}>
      {newMarkId && newMarkPlacement?.kind === 'turn' && <NewContentDivider messageId={newMarkId} />}
      {timeDivider && (
        <div className="im-time-divider" role="separator" aria-label={timeDivider}>
          <span>{timeDivider}</span>
        </div>
      )}
      {turn.user?.freshContext && <TimelineDivider icon={Eraser} text={COPY.cleared} />}
      {switched && !speaker && <TimelineDivider text={switched} />}
      {turn.user && teamReturn ? (
        <TeamResults message={turn.user} team={teamReturn === true ? undefined : teamReturn} />
      ) : codeReturn && turn.user ? (
        <CodeReturnLine message={turn.user} />
      ) : turn.user?.ownTurn ? (
        <TimelineDivider
          {...(turn.user.ownTurn.cause === 'timer' ? { icon: AlarmClock } : {})}
          text={ownTurnWords(turn.user.ownTurn.cause)}
          messageId={turn.user.id}
        />
      ) : source && turn.user ? (
        <FeishuIncoming source={source} message={turn.user}>
          {userRow}
        </FeishuIncoming>
      ) : (
        userRow
      )}
      {source && !hasReply && source.delivery}
      {turn.user && <CodeSideAnswers match={anchor => anchor.kind === 'session' && anchor.messageId === turn.user?.id} />}
      {newMarkId && newMarkPlacement?.kind === 'reply' && <NewContentDivider messageId={newMarkId} />}
      {hasReply && (
        <div
          className="turn-reply"
          data-personal={personal ? '' : undefined}
          data-hue={speakerHue}
          data-arrived={replyArrived ? '' : undefined}
          data-shown={tapped ? '' : undefined}
          onClick={
            rowContext.coarse && !latest
              ? event => {
                  // On touch a tap on the reply shows its footer, a second tap hides it.
                  const control =
                    event.target instanceof Element && event.target.closest('button, a, [tabindex], pre, summary, .message-user')
                  if (!control || !event.currentTarget.contains(control)) setTapped(shown => !shown)
                }
              : undefined
          }>
          {speaker ? (
            <SpeakerLine speaker={speaker} demo={engine !== undefined} live={trailingLive && !rowContext.frozen} />
          ) : (
            <AuthorLine
              name={harnessName}
              engine={engine}
              harness={harness}
              model={model}
              provider={provider}
              chosen={chosen}
              fallback={fallback}
            />
          )}
          {/* The turn's pictures share one viewer, stepping from one to the next. */}
          <PictureGroup>
            {blocks.map((block, blockIndex) => {
              const beforeBlock =
                newMarkId && newMarkPlacement?.kind === 'before-block' && newMarkPlacement.blockIndex === blockIndex ? (
                  <NewContentDivider messageId={newMarkId} />
                ) : null
              let node: ReactNode
              if (block.kind === 'prose') {
                const streaming = block.message.id === rowContext.streamingId
                const delivered = block.message.id === presented?.id
                if (delivered && !block.message.attachments?.length) return beforeBlock
                const prose = (
                  <ReplyViewport.Provider key={block.message.id} value={replyViewport}>
                    <TurnPictured.Provider value={pictured}>
                      <MessageRow
                        message={delivered ? { ...block.message, text: '' } : block.message}
                        streaming={streaming}
                        observeStream={rowContext.observeStream === true}
                        frozen={rowContext.frozen}
                        coarse={rowContext.coarse}
                        personalBubble={personal && !source}
                      />
                    </TurnPictured.Provider>
                  </ReplyViewport.Provider>
                )
                node =
                  source && block.message.role === 'assistant' ? (
                    <FeishuInternalAnswer key={block.message.id}>{prose}</FeishuInternalAnswer>
                  ) : (
                    prose
                  )
              } else if (block.kind === 'picture') {
                node = <GeneratedImage key={block.message.id} message={block.message} frozen={rowContext.frozen} />
              } else if (block.kind === 'ui') {
                node = <GenerativeUiToolRow key={block.message.id} message={block.message} />
              } else if (block.kind === 'note') {
                if (block.message.role === 'tool') {
                  node = <QuestionRow key={block.message.id} message={block.message} context={rowContext} />
                } else if (runEnd && (block.message.state === 'failed' || block.message.interrupted)) {
                  // The run's end line says the same and offers the same 重试; the note is the record once a later turn replaces it.
                  return beforeBlock
                } else {
                  // After a reseed the turn goes on with its 「账号改为 …」 line: the step is offered only while nothing followed.
                  const action = failureStep(
                    block.message,
                    onFailureStep,
                    onContinue,
                    latest && turn.replies.at(-1)?.id === block.message.id,
                  )
                  // A used-up account can wait instead: what sends again follows, as 继续 or else 重试.
                  const again = action === undefined || action.kind === 'limit'
                  node = (
                    <MessageRow
                      key={block.message.id}
                      message={block.message}
                      coarse={rowContext.coarse}
                      {...(speaker ? { voice: speaker.name } : {})}
                      {...(again && onPickUp ? { onPickUp } : {})}
                      {...(again && onRetry && !(action && onPickUp) ? { onRetry } : {})}
                      {...(retry?.later && block.message.errorCode === 'usage-limited' ? { later: retry.later } : {})}
                      {...(action && action.kind !== 'none' ? { action } : {})}
                    />
                  )
                }
              } else {
                const ownsClock = block.key === clockPlace?.blockKey
                const workMark =
                  newMarkId && newMarkPlacement?.kind === 'inside-work' && newMarkPlacement.blockIndex === blockIndex
                    ? { messageId: newMarkId, rowIndex: newMarkPlacement.rowIndex }
                    : undefined
                node = (
                  <WorkBlockView
                    key={block.key}
                    block={block}
                    context={rowContext}
                    clock={ownsClock ? live : undefined}
                    clockStep={ownsClock ? clockPlace?.step : undefined}
                    between={ownsClock && between}
                    retryId={lastFailed}
                    onRetry={runEnd ? undefined : onRetry}
                    {...(workMark ? { newMark: workMark } : {})}
                  />
                )
              }
              if (!beforeBlock) return node
              return (
                <Fragment key={`mark:${block.kind === 'work' ? block.key : block.message.id}`}>
                  {beforeBlock}
                  {node}
                </Fragment>
              )
            })}
          </PictureGroup>
          {newMarkId && newMarkPlacement?.kind === 'after-blocks' && <NewContentDivider messageId={newMarkId} />}
          {sourceMessages && onRevealSource && (
            <ChatHistorySources
              replies={committed.replies}
              messages={sourceMessages}
              sessionId={rowContext.sessionId}
              turnKey={turn.key}
              onReveal={onRevealSource}
            />
          )}
          {hasProjectSources && <ProjectSessionSources replies={committed.replies} />}
          {plan && plan.length > 0 && (
            <PlanRow plan={plan} active={planActive} defaultOpen={trailingLive || latest} activity={planActivity} />
          )}
          {source && outbound !== undefined && (
            <div className="source-chat-outgoing" data-message-id={!presented?.attachments?.length ? presented?.id : undefined}>
              {source.markdown ? <DeliveredMarkdown text={outbound} /> : <VisibleText text={outbound} />}
            </div>
          )}
          {source?.delivery}
          {thinking && (
            <ThinkingLine
              live={thinking}
              person={personal}
              preparing={
                (tracking || thinking.activity === 'starting') && !queued && status && !status.cancelling
                  ? { tracking, harness: status.harness }
                  : undefined
              }
            />
          )}
          {!trailingLive && (
            <TurnCards
              sessionId={rowContext.sessionId}
              turn={turn}
              record={changes}
              engine={voice}
              outputs={outputs}
              onError={onChangesError}
            />
          )}
          {status && <StatusLine {...status} />}
          {runEnd && summary && (
            <RunEndNote
              summary={summary}
              harness={endVoice}
              onRetry={onRetry}
              onPickUp={onPickUp}
              onContinue={onContinue}
              login={login}
              shown={new Set(turn.replies.map(message => message.id))}
              canCheck={checkUnknown === true}
              {...(onChangesError ? { onError: onChangesError } : {})}
            />
          )}
          {showOutcome && <OutcomeRecord turn={turn} outcome={outcome} onRetry={onRetry} onPickUp={onPickUp} />}
          {retry?.warning && (
            <Collapse open={confirming}>
              <div
                className="turn-retry-confirm"
                role="group"
                aria-label={COPY.retry}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    event.stopPropagation()
                    setConfirming(false)
                  }
                }}>
                <p>{retry.warning}</p>
                <div className="turn-retry-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setConfirming(false)
                    }}>
                    {COPY.cancel}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => {
                      setConfirming(false)
                      retry.onResend()
                    }}>
                    {COPY.retry}
                  </Button>
                </div>
              </div>
            </Collapse>
          )}
          <TurnFooter
            key={turn.key}
            turn={committed}
            copyText={source ? (outbound ?? '') : undefined}
            liveReply={liveReply?.text}
            live={trailingLive}
            outcome={outcome}
            pinned={tapped || (latest && rowContext.coarse)}
            context={reportedContext}
            person={speaker !== undefined}
            {...(onRetry ? { onRetry } : {})}
            actions={
              end && onCopyUpTo
                ? {
                    ...(onForkFrom
                      ? {
                          onFork: () => {
                            onForkFrom(end.id)
                          },
                        }
                      : {}),
                    onCopy: () => {
                      onCopyUpTo(end.id)
                    },
                    ...(onHandoff && turn.replies.some(message => message.role === 'assistant' && message.text.trim())
                      ? {
                          onHandoff: () => {
                            onHandoff(
                              turn.replies
                                .filter(message => message.role === 'assistant' && message.text.trim())
                                .map(message => message.id),
                            )
                          },
                        }
                      : {}),
                  }
                : undefined
            }
          />
        </div>
      )}
    </div>
  )
}, sameTurnProps)

/**
 * The conversation as turns: each prompt, then what answered it under one author line. Folded sections sit among the
 * replies in reading order. A footer follows the last row of a settled turn, and a status line follows a live turn.
 */
interface TranscriptProps {
  detail: TaskDetail
  deliveryScope?: string | undefined
  /** The open conversation's newest text, drawn here ahead of `detail` while a reply streams (`useHarness`). */
  live?: LiveDetail | undefined
  projection?: TranscriptProjection
  /** Earlier turns still on screen while their rows are revalidated are not targets for record actions. */
  refreshingHistory?: boolean
  /** The whole transcript is the previous Host instance's, shown until the new one answers: none of it is a target. */
  retained?: boolean
  /** The row to mount before the reading position restores a returning session. */
  getReadingMessageId?: (sessionId: string) => string | null
  /** The known nearest scrollport for ordinary reply Markdown. */
  replyViewport?: RefObject<Element | null>
  approvals: Approval[]
  /** This device's approval buttons; omitted, every offered option is shown. */
  harnessName: string
  /**
   * A conversation of 我的 Agent: each turn opens with the helper's face and name, and the Harness, the model and the
   * turn's tokens are not shown. Code's sessions pass none.
   */
  speaker?: Speaker
  /** How to log in to this session's harness, shown when a turn ends for want of it. */
  login?: { harnessId: string; account?: boolean | undefined; login: HarnessLogin; surface: LoginSurface } | undefined
  /** The session's harness, for the tile on each turn's author line. */
  harness?: Pick<HarnessInfo, 'capabilities' | 'level' | 'permission'> | undefined
  /** The demo model answers, and every turn says so. */
  demo?: boolean
  /** The session is running; its latest turn is not finished. */
  active?: boolean
  /** This device's model selection while the Harness applies the first turn's settings. */
  startingModel?: string | undefined
  /** A stop was requested from this page. */
  cancelling?: boolean
  /** Touch: no hover, so the newest turn's footer stays shown and a tap shows another's. */
  coarse?: boolean
  providerName?: (id: string) => string | undefined
  /** An older Host's run: when this page saw it start (`Date.now()`). */
  fallbackStart?: number
  /** When the connection was last known to be up, while it is down. */
  frozenAt?: number
  /** The reply is exposed on the front conversation surface, even when the session is retained under another page. */
  observeStream?: boolean
  /** Present when this device may send now: the latest turn offers 重试. */
  retry?: RetryAccess
  /** Forks up to a message, with a draft in the composer. */
  onFork?: (upToMessageId: string, draft?: string) => void
  /**
   * 从这里编辑 on one of the person's messages: `before` is the message it follows (none for the first), where the
   * conversation goes on from with the edited message.
   */
  onEditFrom?: (message: Message, before: string | undefined) => void
  /** This device may mark a run's unknown results checked (已核对). */
  checkUnknown?: boolean
  /** Takes a failure's next step: 设置 › Harness or 模型服务 (only where this device can change them), or the model menu. */
  failureSteps?: readonly FailureStep[]
  onFailureStep?: (step: FailureStep) => void
  /** Another account can take the session over in the model panel: what a used-up one offers first. */
  otherAccount?: boolean
  /** Opens the session a fork came from. */
  onSource?: (sessionId: string) => void
  onCopyError?: (error: unknown) => void
  /** Stops one subagent that can be stopped alone, by its row's ID; rejects when that failed, after saying so. */
  onStopSubagent?: (subagentId: string) => Promise<void>
  /** Moves the command an added message waits for to the background, by the message's ID. */
  onMoveToBackground?: (messageId: string) => Promise<void>
  /** Opens or closes the child conversation, remembering its trigger for the return. */
  onInspectSubagent?: (subagentId: string | null, opener?: HTMLElement) => void
  /** Currently inspected subagent ID, used to highlight its transcript row without invalidating turn history caches. */
  inspectedSubagentId?: string | null | undefined
  /** Brings a row into view, for what the status line points at. */
  onReveal?: (messageId: string, offset?: number, hold?: boolean) => void
  contextToolMessageId?: string | undefined
  /** The Host's per-turn records and what this device may do with them. */
  changes?: Pick<TurnSummaryOptionsValue, 'undo' | 'offline'> & { enabled: boolean }
  /** 交给代码任务… from a message or a turn's reply. */
  onHandoff?: (messageIds: string[]) => void
  /**
   * Records that sit in the timeline by when they arrived (a handoff's returned result): each after the last turn that
   * began before it, '' before every turn. Given the turns' keys and start times, it answers what goes where.
   */
  wrapSourceTurn?: ((turn: Turn, node: ReactNode) => ReactNode) | undefined
  placed?: (turns: ReadonlyArray<{ key: string; at: number | undefined }>) => ReadonlyMap<string, ReactNode>
  /** The teams this session started: a message that is one's results shows as its members' results, not as a bubble. */
  teams?: readonly TeamSummary[] | undefined
  codeReturns?: ReadonlySet<string> | undefined
  /** Mount deferred disclosures while searching for a nonempty query. */
  findOpen?: boolean | undefined
  /** A message ID currently being revealed so its enclosing deferred disclosure mounts immediately. */
  revealMessageId?: string | undefined
  /** First message ID that arrived while the reader was away, rendered as an in-flow 新内容 divider. */
  newMarkMessageId?: string | null | undefined
}

export const Transcript = memo(function Transcript({
  deliveryScope,
  projectSessionContext,
  ...props
}: TranscriptProps & { projectSessionContext?: ProjectSessionContextValue }) {
  const locale = useLocale()
  const {
    login,
    replyViewport,
    approvals,
    harnessName,
    speaker,
    harness,
    demo = false,
    active = false,
    startingModel,
    cancelling = false,
    coarse = false,
    providerName,
    fallbackStart,
    frozenAt,
    observeStream,
    retry,
    onFork,
    onEditFrom,
    onSource,
    onCopyError,
    onStopSubagent,
    onMoveToBackground,
    onInspectSubagent,
    inspectedSubagentId,
    onReveal,
    contextToolMessageId,
    changes,
    onHandoff,
    placed,
    teams,
    codeReturns,
    failureSteps,
    onFailureStep,
    otherAccount = false,
    checkUnknown,
    findOpen = false,
    revealMessageId,
  } = props
  const api = useApi()
  const detail = useLiveDetail(props.detail, props.live)
  const ownProjection = useTranscriptProjection(props.projection ? null : detail)
  const projection = props.projection ?? ownProjection
  const questionSources = useMemo(
    () => ({ byId: projection.byId, reveal: props.retained ? undefined : onReveal }),
    [projection.byId, props.retained, onReveal],
  )
  const tail = liveTurn(projection, detail)
  const committedTail = projection.turns.at(-1)
  const tailModel = useMemo(() => (committedTail ? turnModel(committedTail) : undefined), [committedTail])
  const showSourceLinks = Boolean(onReveal && speaker)
  const tailHasSourceLinks = useMemo(
    () => showSourceLinks && committedTail?.replies.some(isChatHistoryResult),
    [showSourceLinks, committedTail],
  )
  const tailIncludesContextTool = useMemo(
    () => contextToolMessageId !== undefined && committedTail?.replies.some(message => message.id === contextToolMessageId),
    [contextToolMessageId, committedTail],
  )
  const switches = projection.switches
  const liveId = isLive(detail) ? liveMessageId(detail) : undefined
  const revealSource = useStableCallback((id: string) => onReveal?.(id))
  const forkFrom = useStableCallback((messageId: string) => onFork?.(messageId))
  const copyUpTo = useStableCallback((messageId: string) => {
    // Everything up to here, older history the pages held do not reach included.
    wholeDetail(api, detail)
      .then(whole => {
        const index = whole.messages.findIndex(message => message.id === messageId)
        return writeClipboard(transcriptMarkdown({ ...whole, messages: whole.messages.slice(0, index + 1), liveText: '' }))
      })
      .catch(error => onCopyError?.(error))
  })
  const editFrom = useStableCallback((message: Message) => {
    if (active) return
    const index = detail.messages.findIndex(item => item.id === message.id)
    if (index >= 0) onEditFrom?.(message, detail.messages[index - 1]?.id)
  })
  const continueRun = useStableCallback(() => {
    const last = detail.messages.at(-1)
    if (last) onFork?.(last.id, '请接着这个会话继续。')
  })
  const changesError = useStableCallback((error: unknown) => onCopyError?.(error))
  // Stable, so a settled turn does not draw again when the shell hands down a new function.
  const failureStepTaken = useStableCallback((step: FailureStep) => onFailureStep?.(step))
  const steps = useMemo(() => stepsFor(failureSteps, otherAccount, failureStepTaken), [failureSteps, otherAccount, failureStepTaken])
  const handoff = useStableCallback((messageIds: string[]) => onHandoff?.(messageIds))
  const leadKey = projection.turns.length ? undefined : tail?.key
  const turnIndex = useMemo(() => (leadKey ? [{ key: leadKey, at: undefined }] : projection.index), [projection, leadKey])
  // Legacy/plugin details may settle a synthetic reply before committing any message; keep its run-record target.
  const recordTurns = useMemo<Turn[]>(() => (leadKey ? [{ key: leadKey, replies: [] }] : projection.turns), [projection, leadKey])
  const rawInserts = useMemo(() => placed?.(turnIndex), [placed, turnIndex])
  const inserts = rawInserts && rawInserts.size > 0 ? rawInserts : undefined
  const openFile = useContext(FileOpenContext)
  // Pre-warm tail attachments and Markdown media in one batch so visible turns draw on Frame 0.
  const detailSessionId = detail.summary.id
  const detailMessageCount = detail.messages.length
  const latestDetailRef = useRef(detail)
  latestDetailRef.current = detail
  useEffect(() => {
    if (!openFile) return
    prewarmSessionMedia(api, latestDetailRef.current)
  }, [openFile, detailSessionId, detailMessageCount, api])
  useRunEnd(detailSessionId, active, () => clearPlainFileMedia(detailSessionId))
  // Stable, so the subagent rows under it do not draw again with every render of the page.
  const stopSubagent = useStableCallback((subagentId: string) => onStopSubagent!(subagentId))
  const inspectSubagent = useStableCallback((subagentId: string | null, opener?: HTMLElement) => onInspectSubagent!(subagentId, opener))
  const lastKey = tail?.key ?? ''
  // The latest turn before the last change the page saw happen ('' for none): a different latest turn arrived live.
  const previousLast = useLivePrevious(lastKey)
  const { id: sessionId, cwd, folders, updatedAt } = detail.summary
  const fileSession = useMemo(
    () => ({ id: sessionId, ...(cwd ? { folder: cwd } : {}), ...(folders ? { folders } : {}) }),
    [sessionId, cwd, folders],
  )
  const { revision: changesRevision, refresh: refreshChanges } = useChangesRevision({
    sessionId,
    enabled: changes?.enabled === true,
    active,
    updatedAt,
  })
  const records = useTurnChanges(sessionId, recordTurns, {
    enabled: changes?.enabled === true,
    revision: changesRevision,
    active,
    ...(detail.summary.runId ? { latestRunId: detail.summary.runId } : {}),
  })
  // Until the Host has recorded the run that just ended, every turn's undo reads 运行中: the session's one poll of its
  // records (above) sees them move on, and each card in view reads its own list again.
  const recordsRead = useRef({ records, count: 0 })
  if (recordsRead.current.records !== records) recordsRead.current = { records, count: recordsRead.current.count + 1 }
  const cardsRevision = `${changesRevision}\n${recordsRead.current.count}`
  const summaryOptions = useTurnSummaryOptions(sessionId, changes, active, cardsRevision, records === UNREAD_TURN_CHANGES, refreshChanges)
  const frozen = frozenAt !== undefined
  const engine = demo ? COPY.demo : undefined
  // Nobody wrote what opened a turn of the Harness's own, so there is nothing to send again.
  const prompt = tail?.user?.ownTurn ? undefined : tail?.user
  const resendLatest = useStableCallback(() => {
    if (prompt && retry) retry.onResend(resendText(prompt), prompt.teamRequest)
  })
  const pickUpLatest = useStableCallback(() => retry?.onResend(COPY.pickUpPrompt))
  const hasRetry = Boolean(retry)
  const pickUp = tail !== undefined && canPickUp(tail, detail.summary)
  const sendLater = useStableCallback((at: string) => {
    if (prompt) retry?.later?.onSend(pickUp ? COPY.pickUpPrompt : resendText(prompt), at)
  })
  // The Harness's own team request goes only as it is pressed.
  const laterBusy = pickUp || !prompt?.teamRequest ? retry?.later?.busy : undefined
  const tailResend = useMemo(
    () =>
      !active && hasRetry && tail && prompt
        ? {
            warning: resendWarning(sideEffects(tail)),
            onResend: resendLatest,
            ...(pickUp ? { onPickUp: pickUpLatest } : {}),
            ...(laterBusy === undefined ? {} : { later: { busy: laterBusy, onSend: sendLater } }),
          }
        : undefined,
    [active, hasRetry, tail, prompt, pickUp, laterBusy, resendLatest, pickUpLatest, sendLater, locale],
  )
  const effectiveRevealId = revealMessageId ?? contextToolMessageId
  const hydration = useMemo<TranscriptHydration>(
    () => ({ forceMount: findOpen, ...(effectiveRevealId ? { revealMessageId: effectiveRevealId } : {}) }),
    [findOpen, effectiveRevealId],
  )
  // A long conversation mounts the settled turns near the viewport; find needs every turn in the document.
  const historyKeys = useMemo(() => projection.history.map(turn => turn.key), [projection.history])
  const indexOfMessage = useMemo(() => turnIndexOf(projection.history), [projection.history])
  // Async replies belong to assistant messages. Only tool forms need a scan of the nested tool rows.
  const toolQuestions = useMemo(() => detail.questions?.filter(question => !question.asyncReply), [detail.questions])
  const keepIds = useMemo(() => {
    const ids = [revealMessageId, contextToolMessageId].filter(id => id !== undefined)
    for (const approval of approvals) {
      const row = toolRowId(approval)
      if (row) ids.push(row)
      if (approval.subagentId) ids.push(approval.subagentId)
    }
    for (const question of toolQuestions ?? []) ids.push(`tool:${question.toolCallId}`)
    return ids
  }, [revealMessageId, contextToolMessageId, approvals, toolQuestions])
  const windowing = useTranscriptWindow({
    scroller: replyViewport,
    sessionId,
    getReadingMessageId: props.getReadingMessageId,
    keys: historyKeys,
    enabled: !findOpen && historyKeys.length > WINDOW_FROM_TURNS,
    keepIds,
    indexOf: indexOfMessage,
  })
  const statusProps: StatusLineProps = {
    detail,
    messageFacts: projection.messageFacts,
    harness: speaker?.name ?? engine ?? harnessName,
    ...(speaker ? { person: true } : {}),
    cancelling,
    approvals: approvals.length,
    ...(fallbackStart !== undefined ? { fallbackStart } : {}),
    ...(frozenAt !== undefined ? { frozenAt } : {}),
    ...(onReveal ? { onView: revealSource } : {}),
  }
  const fallbackSessionPlan = useMemo(
    () => (detail.plan?.length && !projection.turns.some(item => (item.user?.turn?.plan?.length ?? 0) > 0) ? detail.plan : undefined),
    [detail.plan, projection.turns],
  )
  const confirmed = useMemo(
    () => (props.retained ? new Set<string>() : props.refreshingHistory ? new Set(detail.messages.map(message => message.id)) : null),
    [props.retained, props.refreshingHistory, detail.messages],
  )
  const newMarkMessageId = props.newMarkMessageId ?? null
  // Locate the single turn owning `newMarkMessageId`, scanning backwards so tail updates stay O(1) without touching history.
  const newMarkTurnKey = useMemo(() => {
    if (newMarkMessageId === null) return undefined
    const turns = tail ? [...projection.history, tail] : projection.turns
    for (let index = turns.length - 1; index >= 0; index--) {
      const turn = turns[index]!
      if (turn.user?.id === newMarkMessageId || turn.replies.some(message => message.id === newMarkMessageId)) return turn.key
    }
    return undefined
  }, [newMarkMessageId, projection.history, projection.turns, tail])
  const turnAnchorMs = (item: Turn | undefined): number | undefined => {
    if (!item) return undefined
    const times = turnTimes(item)
    return times.startedAt ?? parseTime(item.replies[0]?.createdAt) ?? times.sentAt
  }
  const renderTurn = (turn: Turn, latest: boolean, previousTurn?: Turn) => {
    const verified = !confirmed || confirmed.has(turn.key)
    const prevAt = speaker ? turnAnchorMs(previousTurn) : undefined
    const curAt = speaker ? turnAnchorMs(turn) : undefined
    const timeDivider =
      speaker && curAt !== undefined && shouldShowRoomTimeDivider(prevAt, curAt) ? formatRoomTimeDivider(curAt) : undefined
    const committed = latest && committedTail ? committedTail : turn
    const synthetic = latest && committed !== turn
    // A resumed run is announced before its prompt is recorded. Its predecessor keeps its settled reply and footer.
    const runId = detail.summary.runId ?? detail.summary.live?.runId
    const previousRun = turn.user?.turnId !== undefined && runId !== undefined && turn.user.turnId !== runId
    const trailingLive =
      latest && active && isActive(detail.summary.status) && !previousRun && !turn.user?.turn?.endedAt && !turn.user?.imported
    const outcome = trailingLive
      ? undefined
      : turnOutcome(committed, latest && !isActive(detail.summary.status) ? detail.summary.status : undefined)
    const resend = latest ? tailResend : undefined
    const rowIds = new Set<string>()
    const collectRowIds = (rows: readonly Message[]) => {
      for (const message of rows) {
        if (message.role === 'tool' || message.subagent) rowIds.add(message.id)
        if (message.subagent) collectRowIds(message.subagent.steps)
      }
    }
    if (approvals.length || toolQuestions?.length) collectRowIds(committed.replies)
    const ownApprovals = approvals.length
      ? approvals.filter(
          approval => rowIds.has(toolRowId(approval) ?? '') || (approval.subagentId ? rowIds.has(approval.subagentId) : false),
        )
      : NONE
    const ownQuestions = toolQuestions?.length ? toolQuestions.filter(question => rowIds.has(`tool:${question.toolCallId}`)) : NONE
    const streaming = liveId !== undefined && (synthetic || turn.replies.some(message => message.id === liveId))
    const stamped = latest ? tailModel : turnModel(turn)
    const hasSourceLinks = latest ? tailHasSourceLinks : showSourceLinks && committed.replies.some(isChatHistoryResult)
    const includesContextTool = latest
      ? tailIncludesContextTool
      : contextToolMessageId !== undefined && committed.replies.some(message => message.id === contextToolMessageId)
    const liveModel = trailingLive ? (startingModel ?? detail.summary.model) : undefined
    const route = trailingLive ? undefined : turnRoute(turn)
    const providerId = stamped?.model ? stamped.providerId : trailingLive ? detail.summary.providerId : undefined
    const said = trailingLive && !frozen ? deliveryWords(detail, turn) : undefined
    // A helper has begun on it, not a Harness.
    const delivery = speaker && said && detail.summary.live?.activity !== 'starting' ? COPY.speakerStarted(speaker.name) : said
    const record = records.get(turn.key)
    const teamReturn = turn.user && !speaker ? returnOf(turn.user, teams) : false
    const insert = inserts?.get(turn.key)
    const turnPlan = turn.user?.turn?.plan?.length ? turn.user.turn.plan : latest ? fallbackSessionPlan : undefined
    const hasLiveSubagent = committed.replies.some(hasActiveSubagent)
    // Only failed system notes can use recovery steps. Retain earlier actions when a later turn starts.
    const needsSteps = steps && committed.replies.some(message => message.role === 'system' && message.state === 'failed')
    const row = (
      <TurnView
        key={turn.key}
        turn={turn}
        {...(synthetic ? { committedTurn: committed } : {})}
        {...(hasSourceLinks ? { onRevealSource: revealSource, sourceMessages: detail.messages } : {})}
        replyViewport={replyViewport}
        context={{
          sessionId,
          approvals: ownApprovals,
          questions: ownQuestions,
          ...(streaming ? { streamingId: liveId } : {}),
          ...(streaming && observeStream ? { observeStream: true } : {}),
          ...(streaming ? { liveReasoning: { startedAt: detail.liveReasoningStartedAt, ms: detail.liveReasoningMs } } : {}),
          coarse,
          running:
            trailingLive
            && detail.summary.status === 'running'
            && !frozen
            && !detail.summary.live?.harnessQueue
            && !detail.summary.live?.queued,
          frozen: frozen && (trailingLive || hasLiveSubagent),
          person: speaker !== undefined,
        }}
        {...(engine ? { engine } : {})}
        harnessName={harnessName}
        {...(speaker ? { speaker } : {})}
        login={login}
        harness={harness}
        model={route?.fallback?.model ?? (route?.differs && !route.direct ? route.answered : (stamped?.model ?? liveModel))}
        provider={providerId ? providerName?.(providerId) : undefined}
        {...(route?.differs && !route.fallback && !route.direct ? { chosen: { model: route.chosen!, reported: route.reported } } : {})}
        {...(route?.fallback ? { fallback: providerName?.(route.fallback.providerId) ?? COPY.otherService } : {})}
        latest={latest}
        hasInsert={Boolean(insert)}
        trailingLive={trailingLive}
        outcome={outcome}
        {...(teamReturn ? { teamReturn } : {})}
        {...(isCodeReturn(turn.user, codeReturns) ? { codeReturn: true as const } : {})}
        arrived={latest && previousLast !== undefined && previousLast !== lastKey}
        userArrivedSettled={Boolean(turn.user?.requestId && wasSendingBubblePainted(turn.user.requestId))}
        {...(switches.has(turn.key) ? { switched: switches.get(turn.key)! } : {})}
        {...(timeDivider ? { timeDivider } : {})}
        {...(trailingLive ? { status: statusProps } : {})}
        {...(delivery ? { delivery } : {})}
        {...(latest ? { summary: detail.summary } : {})}
        {...(turnPlan ? { plan: turnPlan } : {})}
        retry={resend}
        reportedContext={latest ? detail.usageReport?.contextUsed : undefined}
        onForkFrom={verified && !trailingLive && onFork ? forkFrom : undefined}
        onCopyUpTo={verified && !trailingLive ? copyUpTo : undefined}
        {...(verified && onEditFrom ? { onEdit: editFrom } : {})}
        {...(onFork ? { onContinue: continueRun } : {})}
        {...(latest && checkUnknown ? { checkUnknown: true } : {})}
        {...(needsSteps ? { onFailureStep: steps } : {})}
        {...(record ? { changes: record } : {})}
        onChangesError={changesError}
        {...(includesContextTool && contextToolMessageId ? { contextToolMessageId } : {})}
        {...(verified && onHandoff && !trailingLive ? { onHandoff: handoff } : {})}
        {...(newMarkMessageId !== null && turn.key === newMarkTurnKey ? { newMarkId: newMarkMessageId } : {})}
      />
    )
    return (
      <Fragment key={turn.key}>
        {props.wrapSourceTurn ? props.wrapSourceTurn(turn, row) : row}
        {insert}
      </Fragment>
    )
  }
  const historyInputs = {
    ...props,
    newMarkMessageId: newMarkTurnKey !== undefined && newMarkTurnKey !== tail?.key ? newMarkMessageId : null,
    locale,
    detail: historyDetail(detail),
    fallbackStart: undefined,
    placed: undefined,
    live: undefined,
    onFork: !!onFork,
    onEditFrom: !!onEditFrom,
    onSource: !!onSource,
    onCopyError: !!onCopyError,
    onStopSubagent: !!onStopSubagent,
    onInspectSubagent: !!onInspectSubagent,
    inspectedSubagentId: undefined,
    onReveal: !!onReveal,
    onHandoff: !!onHandoff,
    onFailureStep: !!onFailureStep,
    // Only the latest turn can be sent again.
    retry: undefined,
    projection,
    currentLiveId: liveId,
    records,
    inserts,
    steps,
  }
  const history = useRef<
    | {
        inputs: Record<string, unknown>
        sessionId: string
        grouping: TurnGroups
        /** Each settled turn's element, drawn the first time it is mounted with these inputs. */
        elements: ReactNode[]
        built: Map<number, { start: number; end: number; mask: string; node: ReactNode }>
        signature?: string
        groups: ReactNode[]
        remainder: ReactNode[]
      }
    | undefined
  >(undefined)
  if (!history.current || !sameHistoryInputs(history.current.inputs, historyInputs)) {
    const grouping = groupTurns(projection.turns, history.current?.sessionId === sessionId ? history.current.grouping : undefined)
    history.current = { inputs: historyInputs, sessionId, grouping, elements: [], built: new Map(), groups: [], remainder: [] }
  }
  const current = history.current
  if (current.signature !== windowing.signature) {
    const { elements, built, grouping } = current
    const row = (index: number) => {
      const turn = projection.history[index]!
      const prev = index > 0 ? projection.history[index - 1] : undefined
      if (windowing.mounted(index)) return (elements[index] ??= renderTurn(turn, false, prev))
      const insert = inserts?.get(turn.key)
      return (
        <Fragment key={turn.key}>
          <TurnPlaceholder turnKey={turn.key} height={turnHeights.height(api.scope + sessionId, turn.key)} hasInsert={Boolean(insert)} />
          {insert}
        </Fragment>
      )
    }
    const rows = (start: number, end: number) => Array.from({ length: Math.max(0, end - start) }, (_, offset) => row(start + offset))
    // A group whose turns are mounted as before keeps its element, so React skips it.
    current.groups = grouping.starts.slice(0, -1).map(({ id, index: start }, group) => {
      const end = grouping.starts[group + 1]!.index
      const mask = groupMask(start, end, windowing.mounted)
      const kept = built.get(id)
      if (kept && kept.start === start && kept.end === end && kept.mask === mask) return kept.node
      const node = <TurnGroup key={id} rows={rows(start, end)} />
      built.set(id, { start, end, mask, node })
      return node
    })
    current.remainder = rows(grouping.starts.at(-1)?.index ?? 0, projection.history.length)
    current.signature = windowing.signature
  }
  const { groups, remainder, grouping } = current
  const rows = tail
    ? [
        ...groups,
        <TurnGroup key={grouping.starts.at(-1)?.id ?? 0} rows={[...remainder, renderTurn(tail, true, projection.history.at(-1))]} />,
      ]
    : groups

  return (
    <FileSession.Provider value={fileSession}>
      <SubagentStop.Provider value={onStopSubagent ? stopSubagent : undefined}>
        <SubagentInspect.Provider value={onInspectSubagent ? inspectSubagent : undefined}>
          <SubagentInspectedId.Provider value={inspectedSubagentId ?? null}>
            <TurnSummaryOptions.Provider value={summaryOptions}>
              <FileReferences sessionId={sessionId} active={active}>
                {/* A conversation that moved shows its earlier record itself, above its line: no note of a fork. */}
                {detail.summary.forkOf && !detail.summary.forkOf.moved && (
                  <p className="fork-origin">
                    {COPY.forkBegin}
                    {onSource ? (
                      <button type="button" aria-label={COPY.sourceSession} onClick={() => onSource(detail.summary.forkOf!.taskId)}>
                        <VisibleText text={detail.summary.forkOf.title} />
                      </button>
                    ) : (
                      <VisibleText text={detail.summary.forkOf.title} />
                    )}
                    {COPY.forkEnd(detail.summary.forkOf.turn)}
                  </p>
                )}
                {inserts?.get('')}
                <ProjectSessionContext.Provider value={projectSessionContext}>
                  <TranscriptHydrationContext.Provider value={hydration}>
                    <TurnSlotContext.Provider value={windowing.slot}>
                      <LinkDeliveryKey.Provider value={deliveryScope ? `${deliveryScope}\0${sessionId}` : undefined}>
                        <QuestionReplySources.Provider value={questionSources}>
                          <MoveToBackground.Provider value={onMoveToBackground}>
                            <TurnEditLocked.Provider value={active}>{rows}</TurnEditLocked.Provider>
                          </MoveToBackground.Provider>
                        </QuestionReplySources.Provider>
                      </LinkDeliveryKey.Provider>
                    </TurnSlotContext.Provider>
                  </TranscriptHydrationContext.Provider>
                </ProjectSessionContext.Provider>
              </FileReferences>
            </TurnSummaryOptions.Provider>
          </SubagentInspectedId.Provider>
        </SubagentInspect.Provider>
      </SubagentStop.Provider>
    </FileSession.Provider>
  )
})
