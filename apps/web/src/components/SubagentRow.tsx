import { createContext, memo, useContext, useEffect, useMemo, useState } from 'react'
import type { Approval, Message, Subagent, SubagentWorkspaceMode } from '@latch-code/protocol'
import { Badge, Button, ChevronRightGlyph, Collapse, ICON_STROKE, StatusWord, type StatusTone } from '@latch-code/ui'
import { APPROVAL_COPY } from '../core/securityCopy.ts'
import { useHostNow, useTicker } from '../core/hostClock.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { formatDuration } from '../format.ts'
import {
  alwaysShown,
  cleanDelegationPreview,
  cleanSubagentResult,
  isSubagentWaitPlaceholder,
  joinSubagentSteps,
  runGlyph,
  runWords,
  runClock,
  STEP_CAP,
  subagentChildCount,
  subagentDuration,
  subagentTicker,
  toolLabel,
  toolRowId,
} from '../conversation.ts'
import { MessageContent } from '../MessageContent.tsx'
import { MESSAGE_COPY } from './messageRow.copy.ts'
import { DEFER_WORK_STEPS, messageContainsId, TranscriptHydrationContext } from './transcriptHydration.ts'
import { KindGlyph } from '../conversation/KindGlyph.tsx'
import { ToolCard } from './ToolCard.tsx'
import { VisibleText } from './VisibleText.tsx'

const COPY = defineCopy(
  {
    running: '运行中',
    done: '已完成',
    failed: '失败',
    stopped: '已停止',
    unknown: '未回报结果',
    stopping: '正在停止…',
    subagent: '子 Agent',
    stopName: (value1: string | number) => `停止子 Agent ${value1}`,
    stop: '停止',
    noSteps: '还没有说做了什么',
    envelopeRunning: '正在后台执行，此 Harness 只报告任务与结果',
    envelopeSettled: '当前 Harness 未公开内部工具步骤',
    truncated: '之后的步骤没有保留',
    earlier: (count: number) => `查看更早的记录（剩余 ${formatNumber(count)} 条）`,
    collapseEarlier: '收起更早的记录',
    team: (count: number) => `${count} 个子 Agent`,
    quiet: '还没开始',
    brief: '任务指令',
    followUp: '追加指令',
    resultHeading: '结论回报',
    errorHeading: '执行失败',
    leadAgent: '主 Agent',
    activity: '执行步骤',
    workspaceBranch: '独立分支',
    workspaceShare: '共享工作树',
    workspaceWorktree: '工作树',
    background: '后台',
  },
  {
    running: 'Running',
    done: 'Done',
    failed: 'Failed',
    stopped: 'Stopped',
    unknown: 'No result reported',
    stopping: 'Stopping…',
    subagent: 'Subagent',
    stopName: (value1: string | number) => `Stop subagent ${value1}`,
    stop: 'Stop',
    noSteps: 'Nothing reported yet',
    envelopeRunning: 'Running in the background. This harness reports the task and result only.',
    envelopeSettled: 'Internal tool steps aren’t exposed by this Harness',
    truncated: 'Later steps weren’t kept',
    earlier: (count: number) => `Show earlier entries (${formatNumber(count)} left)`,
    collapseEarlier: 'Hide earlier entries',
    team: (count: number) => plural(count, { one: '{n} subagent', other: '{n} subagents' }),
    quiet: 'Not started',
    brief: 'Task brief',
    followUp: 'Follow-up',
    resultHeading: 'Result',
    errorHeading: 'Error',
    leadAgent: 'Main agent',
    activity: 'Activity',
    workspaceBranch: 'Branch',
    workspaceShare: 'Shared tree',
    workspaceWorktree: 'Worktree',
    background: 'Background',
  },
)

/** Isolated live-clock leaf so 1 s ticks never re-render the enclosing subagent row or conversation. */
export const SubagentFacts = memo(function SubagentFacts({
  agent,
  message,
  live,
  className,
  tokensFact,
}: {
  agent: Subagent
  message: Pick<Message, 'startedAt' | 'completedAt' | 'createdAt'>
  live: boolean
  className: string
  tokensFact?: string | undefined
}) {
  useLocale()
  useTicker(live ? 'second' : false)
  const now = useHostNow()
  const duration = subagentDuration(agent, message, now)
  const durationText = duration ? (duration.live ? runClock(duration.ms) : formatDuration(duration.ms) || undefined) : undefined
  const facts = [durationText, tokensFact].filter(Boolean).join(' · ')
  if (!facts) return null
  return <span className={className}>{facts}</span>
})

export function asyncBackgroundBadge(agent: Subagent): string | undefined {
  return agent.async === true && (agent.status === 'running' || agent.status === 'waiting') ? COPY.background : undefined
}

export function workspaceModeWords(mode: SubagentWorkspaceMode | undefined): string | undefined {
  switch (mode) {
    case 'branch':
      return COPY.workspaceBranch
    case 'share':
      return COPY.workspaceShare
    case 'worktree':
      return COPY.workspaceWorktree
    default:
      return undefined
  }
}

/** How a subagent last said it was doing, in the words a row uses. Nothing said, nothing shown. */
export const SUBAGENT_STATUS: Record<NonNullable<Subagent['status']>, { tone: StatusTone; words: string }> = {
  running: {
    tone: 'running',
    get words() {
      return COPY.running
    },
  },
  waiting: {
    tone: 'waiting',
    get words() {
      return APPROVAL_COPY.waiting
    },
  },
  done: {
    tone: 'done',
    get words() {
      return COPY.done
    },
  },
  failed: {
    tone: 'failed',
    get words() {
      return COPY.failed
    },
  },
  cancelled: {
    tone: 'neutral',
    get words() {
      return COPY.stopped
    },
  },
  unknown: {
    tone: 'neutral',
    get words() {
      return COPY.unknown
    },
  },
}

/** Stops one subagent by its row's ID; absent where this device cannot stop the session. Rejects with what went wrong. */
export const SubagentStop = createContext<((subagentId: string) => Promise<void>) | undefined>(undefined)

/** Opens or closes the child conversation and remembers the control to return focus to. */
export const SubagentInspect = createContext<((subagentId: string | null, opener?: HTMLElement) => void) | undefined>(undefined)

/** ID of the subagent currently open in the inspector column, so its transcript row highlights and toggles cleanly. */
export const SubagentInspectedId = createContext<string | null>(null)

/** Pending approvals of the enclosing turn or session so subagent rows can surface live approval waits. */
export const SubagentApprovals = createContext<readonly Approval[]>([])

/** The fallback title saved by the Host is translated on display. */
const UNNAMED = '子 Agent'

function subagentTreeContainsId(childSteps: readonly Message[], targetId: string, depth = 1): boolean {
  for (const step of childSteps) {
    if (step.id === targetId) return true
    if (depth < 4 && step.subagent && subagentTreeContainsId(step.subagent.steps, targetId, depth + 1)) return true
  }
  return false
}

function useFullHistory(messages: readonly Message[]) {
  const { forceMount, revealMessageId } = useContext(TranscriptHydrationContext)
  return useMemo(
    () => forceMount || (revealMessageId !== undefined && messages.some(message => messageContainsId(message, revealMessageId))),
    [forceMount, revealMessageId, messages],
  )
}

const ongoing = (message: Message) => message.state === 'running' || message.state === 'queued'

function needsAttention(message: Message) {
  const child = message.subagent
  return (
    ongoing(message)
    || child?.status === 'running'
    || child?.status === 'waiting'
    || child?.stopping === true
    || message.tool?.judged?.outcome === 'denied'
    || alwaysShown(message)
  )
}

/** Once the reader asks for history, keep the rows they opened mounted while new steps arrive. */
function useRecentRows<T>(rows: T[], whole: boolean, keep: (item: T) => boolean, preview = DEFER_WORK_STEPS) {
  const [remaining, setRemaining] = useState<number>()
  const end = rows.length - preview
  if (whole || end < 2) return { visible: rows }
  let hidden = 0
  const visible = rows.filter((row, index) => {
    if (index >= end || hidden === remaining || keep(row)) return true
    hidden++
    return false
  })
  if (hidden < 2 && remaining === undefined) return { visible: rows }
  return {
    visible: hidden < 2 ? rows : visible,
    hold: remaining === undefined ? () => setRemaining(hidden) : undefined,
    earlier: (
      <Button
        variant="ghost"
        className="subagent-earlier"
        onClick={() => setRemaining(hidden < 2 ? undefined : Math.max(0, hidden - DEFER_WORK_STEPS))}>
        {hidden < 2 ? COPY.collapseEarlier : COPY.earlier(hidden)}
      </Button>
    ),
  }
}

const SubagentTools = memo(function SubagentTools({
  messages,
  approvalByToolId,
  frozen,
  inline,
  showLatest,
}: {
  messages: Message[]
  approvalByToolId?: ReadonlyMap<string, Approval> | undefined
  frozen: boolean
  inline: boolean
  showLatest: boolean
}) {
  const [open, setOpen] = useState(false)
  const whole = useFullHistory(messages)
  const { visible, earlier, hold } = useRecentRows(open || whole ? messages : [], whole, ongoing, STEP_CAP)
  const locale = useLocale()
  const { glyph, words } = useMemo(() => {
    const latest = messages.findLast(step => step.state === 'running') ?? (showLatest ? messages.at(-1) : undefined)
    const label = latest && toolLabel(latest)
    return { glyph: runGlyph(messages), words: label ? [label.verb, label.object].filter(Boolean).join(' ') : runWords(messages) }
  }, [messages, showLatest, locale])
  return (
    <details className="subagent-tool-history" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="process-row">
        <KindGlyph kind={glyph} />
        <span className="process-label">
          <span className="process-object">
            <VisibleText text={words || COPY.activity} />
          </span>
        </span>
        <ChevronRightGlyph className="process-chevron" size={12} aria-hidden="true" />
      </summary>
      {(open || whole) && (
        <div className="reads-rows" onFocus={hold}>
          {earlier}
          {visible.map(step => (
            <ToolCard key={step.id} message={step} approval={approvalByToolId?.get(step.id)} frozen={frozen} inline={inline} />
          ))}
        </div>
      )}
    </details>
  )
})

function Delegation({ parent, text, followUp }: { parent?: string | undefined; text: string; followUp?: boolean }) {
  const [whole, setWhole] = useState(false)
  const { preview, clipped } = useMemo(() => cleanDelegationPreview(text), [text])
  return (
    <div className="subagent-delegation" data-compact={clipped && !whole ? '' : undefined}>
      <span className="subagent-byline">
        <VisibleText text={parent ?? COPY.leadAgent} /> · {followUp ? COPY.followUp : COPY.brief}
      </span>
      <div className="user-bubble">
        <div className="user-bubble-text">
          <VisibleText text={clipped && !whole ? `${preview}…` : text} />
        </div>
        {clipped && (
          <button type="button" className="user-bubble-more" aria-expanded={whole} onClick={() => setWhole(!whole)}>
            {whole ? MESSAGE_COPY.less : MESSAGE_COPY.more}
          </button>
        )}
      </div>
    </div>
  )
}

/** A read-only conversation from the enclosing Host record. Its user steps came from the delegating agent. */
export const SubagentConversation = memo(function SubagentConversation({
  agent,
  parent,
  approvals,
  frozen,
  onInspect,
}: {
  agent: Subagent
  parent?: string | undefined
  approvals: readonly Approval[]
  frozen: boolean
  onInspect?: (id: string) => void
}) {
  useLocale()
  const result = cleanSubagentResult(agent.result ?? agent.team?.result)?.trim()
  const error = (agent.error ?? agent.team?.failure)?.trim()
  const prompt = agent.prompt?.trim()
  const live = agent.status === 'running' || agent.status === 'waiting'
  const settled = agent.status === 'done' || agent.status === 'failed' || agent.status === 'cancelled'
  const hasNested = useMemo(() => subagentChildCount(agent) > 0, [agent.steps])
  const { approvalByToolId, approvalSubagentIds } = useMemo(() => {
    if (!approvals.length) return { approvalByToolId: undefined, approvalSubagentIds: undefined }
    const byTool = new Map<string, Approval>()
    const bySubagent = new Set<string>()
    for (const approval of approvals) {
      const rowId = toolRowId(approval)
      if (rowId && !byTool.has(rowId)) byTool.set(rowId, approval)
      if (approval.subagentId) bySubagent.add(approval.subagentId)
    }
    return { approvalByToolId: byTool, approvalSubagentIds: bySubagent }
  }, [approvals])
  const joined = useMemo(() => {
    const baseSteps = hasNested
      ? agent.steps.filter(step => !(step.role === 'assistant' && isSubagentWaitPlaceholder(step.text)))
      : agent.steps
    // A final reply can arrive both as a step and as the report.
    const lastSpoken = result && baseSteps.findLast(step => step.role === 'assistant' || step.role === 'user')
    const steps =
      lastSpoken && lastSpoken.role === 'assistant' && lastSpoken.text.trim() === result
        ? baseSteps.filter(step => step !== lastSpoken)
        : baseSteps
    return joinSubagentSteps(steps)
  }, [agent.steps, hasNested, result])
  const whole = useFullHistory(agent.steps)
  const { visible, earlier, hold } = useRecentRows(joined, whole, item =>
    item.kind === 'run'
      ? item.messages.some(ongoing)
      : needsAttention(item.message) || item.message.role === 'system' || approvalSubagentIds?.has(item.message.id) === true,
  )
  const report = result && (
    <div className="subagent-reply subagent-result">
      <span className="subagent-byline">
        <VisibleText text={agent.title} /> · {COPY.resultHeading}
      </span>
      <MessageContent text={result} />
    </div>
  )
  return (
    <div className="subagent-conversation" onFocus={hold}>
      {settled && report}
      {prompt && <Delegation parent={parent} text={prompt} />}
      {earlier}
      {visible.map((item, index) => {
        if (item.kind === 'run') {
          return (
            <SubagentTools
              key={item.messages[0]!.id}
              messages={item.messages}
              approvalByToolId={approvalByToolId}
              frozen={frozen}
              inline={!onInspect}
              showLatest={live && index === visible.length - 1}
            />
          )
        }
        const step = item.message
        if (step.subagent) {
          if (!onInspect) return <SubagentRow key={step.id} message={step} frozen={frozen} />
          const nested = step.subagent
          const nestedApproval = approvals.find(a => a.subagentId === step.id)
          const pending = approvalSubagentIds?.has(step.id) === true
          const state = pending ? 'waiting' : nested.status
          const status = state && SUBAGENT_STATUS[state]
          const nestedLiveClock =
            !frozen
            && (nested.status === 'running' || nested.status === 'waiting')
            && Boolean(nested.stats?.startedAt || step.startedAt || step.createdAt)
          const nestedTicker = subagentTicker(nested, nestedApproval, approvals)
          const nestedChildren = subagentChildCount(nested)
          return (
            <button key={step.id} type="button" className="process-row subagent-nested-link" onClick={() => onInspect(step.id)}>
              <KindGlyph kind="agent" />
              <span className="subagent-nested-title">
                <span className="process-object subagent-name">
                  <VisibleText text={nested.title} />
                </span>
                {nestedChildren > 0 && <Badge className="subagent-badge">{COPY.team(nestedChildren)}</Badge>}
              </span>
              <span className="subagent-trailing">
                <SubagentFacts agent={nested} message={step} live={nestedLiveClock} className="subagent-facts" />
                {status && (
                  <StatusWord tone={frozen && (state === 'running' || state === 'waiting') ? 'neutral' : status.tone}>
                    {status.words}
                  </StatusWord>
                )}
              </span>
              <ChevronRightGlyph className="process-chevron" size={12} aria-hidden="true" />
              {nestedTicker && (
                <span className="subagent-nested-detail">
                  <VisibleText text={nestedTicker} />
                </span>
              )}
            </button>
          )
        }
        if (step.role === 'tool') {
          return <ToolCard key={step.id} message={step} approval={approvalByToolId?.get(step.id)} frozen={frozen} inline={!onInspect} />
        }
        if (!step.text.trim()) return null
        if (step.role === 'user') return <Delegation key={step.id} parent={parent} text={step.text} followUp />
        if (step.role === 'system')
          return (
            <p className="subagent-note" key={step.id}>
              <VisibleText text={step.text} />
            </p>
          )
        return (
          <div key={step.id} className="subagent-reply" data-message-id={step.id}>
            <span className="subagent-byline">
              <VisibleText text={agent.title} />
            </span>
            <MessageContent text={step.text} />
          </div>
        )
      })}
      {agent.observability === 'envelope' && <p className="subagent-note">{live ? COPY.envelopeRunning : COPY.envelopeSettled}</p>}
      {agent.observability !== 'envelope' && !joined.length && !result && !error && <p className="subagent-note">{COPY.noSteps}</p>}
      {agent.truncated && <p className="subagent-note">{COPY.truncated}</p>}
      {error && (
        <div className="subagent-error">
          <strong>{COPY.errorHeading}</strong>
          <p>
            <VisibleText text={error} />
          </p>
        </div>
      )}
      {!settled && report}
    </div>
  )
})

/** A direct link in the parent transcript, with an inline fallback for the history-only Harness preview. */
export const SubagentRow = memo(function SubagentRow({ message, frozen }: { message: Message; frozen: boolean }) {
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const [requested, setRequested] = useState(false)
  const stop = useContext(SubagentStop)
  const inspect = useContext(SubagentInspect)
  const inspectedId = useContext(SubagentInspectedId)
  const approvals = useContext(SubagentApprovals)
  const agent = message.subagent!
  // Asked from here and not yet shown by the Host; once the Host says it is stopping, or no longer stoppable, that is what shows.
  useEffect(() => {
    if (agent.stopping || !agent.stoppable) setRequested(false)
  }, [agent.stopping, agent.stoppable])
  const stopping = agent.stopping === true || (requested && agent.stoppable === true)
  const ownApproval = approvals.find(item => item.subagentId === message.id)
  const status = stopping
    ? { tone: 'neutral' as const, words: COPY.stopping }
    : ownApproval
      ? SUBAGENT_STATUS.waiting
      : agent.status
        ? SUBAGENT_STATUS[agent.status]
        : undefined
  const canStop = stop && agent.stoppable && !stopping && !frozen
  const hasLiveClock =
    !frozen
    && (agent.status === 'running' || agent.status === 'waiting')
    && Boolean(agent.stats?.startedAt || message.startedAt || message.createdAt)
  const ticker = useMemo(() => subagentTicker(agent, ownApproval, approvals), [agent, ownApproval, approvals, locale])
  const childMessages = useMemo(() => agent.steps.filter(step => Boolean(step.subagent)), [agent.steps])
  const isActiveInInspector = useMemo(
    () =>
      inspectedId !== null
      && (message.id === inspectedId || (childMessages.length > 0 && subagentTreeContainsId(childMessages, inspectedId))),
    [message.id, childMessages, inspectedId],
  )
  const roleBadge = agent.role && agent.role !== agent.title ? agent.role : undefined
  const workspaceBadge = workspaceModeWords(agent.workspaceMode)
  const backgroundBadge = asyncBackgroundBadge(agent)
  return (
    <div className="subagent-row" data-message-id={message.id} data-open={open ? '' : undefined}>
      <div className="subagent-head">
        <button
          type="button"
          className="process-row subagent-toggle"
          data-unnamed={agent.title === UNNAMED ? '' : undefined}
          data-active={isActiveInInspector ? '' : undefined}
          aria-expanded={inspect ? undefined : open}
          onClick={event => (inspect ? inspect(inspectedId === message.id ? null : message.id, event.currentTarget) : setOpen(!open))}>
          <KindGlyph kind="agent" />
          <span className="process-verb">{COPY.subagent}</span>
          <span className="subagent-identity">
            <span className="process-object subagent-name">
              <VisibleText text={agent.title === UNNAMED ? COPY.subagent : agent.title} />
            </span>
            {roleBadge && (
              <Badge className="subagent-badge">
                <VisibleText text={roleBadge} />
              </Badge>
            )}
            {workspaceBadge && <Badge className="subagent-badge">{workspaceBadge}</Badge>}
            {backgroundBadge && <Badge className="subagent-badge">{backgroundBadge}</Badge>}
          </span>
          {/* What it is doing or last reported, in one line, while its steps are closed. */}
          <span className="subagent-last">{(inspect || !open) && ticker && <VisibleText text={ticker} />}</span>
          <span className="subagent-trailing">
            <SubagentFacts agent={agent} message={message} live={hasLiveClock} className="subagent-facts" />
            {status && (
              <StatusWord
                tone={frozen && (status.tone === 'running' || status.tone === 'waiting') ? 'neutral' : status.tone}
                className="subagent-status">
                {status.words}
              </StatusWord>
            )}
          </span>
          <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        </button>
        {/* The stop column keeps its width whether it holds 停止 or not, so every row's status lines up. */}
        <span className="subagent-stop">
          {canStop && (
            <Button
              size="xs"
              variant="outline"
              aria-label={COPY.stopName(agent.title)}
              onClick={() => {
                setRequested(true)
                stop(message.id).catch(() => {
                  setRequested(false)
                })
              }}>
              {COPY.stop}
            </Button>
          )}
        </span>
      </div>
      {!inspect && (
        <Collapse open={open} onReveal={() => setOpen(true)}>
          <SubagentConversation agent={agent} approvals={approvals} frozen={frozen} />
        </Collapse>
      )}
    </div>
  )
})

const TEAM_ORDER = ['running', 'waiting', 'failed', 'cancelled', 'unknown', 'done'] as const

/**
 * Several subagents a turn started one after another, as one block: how many, how many of each state, and under it a
 * row for each. Open while any of them works or waits; closed once all are at rest, until the reader opens it.
 */
export const SubagentGroup = memo(function SubagentGroup({ messages, frozen }: { messages: Message[]; frozen: boolean }) {
  useLocale()
  const approvals = useContext(SubagentApprovals)
  const pending = new Set(approvals.map(approval => approval.subagentId))
  const counts = new Map<string, number>()
  for (const message of messages) {
    const status = pending.has(message.id) ? 'waiting' : message.subagent?.status
    if (status) counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  const busy = !frozen && (counts.has('running') || counts.has('waiting'))
  const [choice, setChoice] = useState<boolean>()
  const open = choice ?? busy
  const whole = useFullHistory(messages)
  const { visible, earlier, hold } = useRecentRows(messages, whole, message => pending.has(message.id) || needsAttention(message))
  const said = TEAM_ORDER.filter(status => counts.has(status))
  return (
    <div className="subagent-group" data-open={open ? '' : undefined} data-step-start={messages[0]?.id} data-step-end={messages.at(-1)?.id}>
      <button
        type="button"
        className="process-row subagent-group-head"
        aria-expanded={open}
        onClick={() => {
          setChoice(!open)
        }}>
        <KindGlyph kind="agent" />
        <span className="subagent-group-name">{COPY.team(messages.length)}</span>
        <span className="subagent-group-states">
          {said.length === 0 ? (
            <span className="subagent-note">{COPY.quiet}</span>
          ) : (
            said.map(status => {
              const { tone, words } = SUBAGENT_STATUS[status]
              return (
                <StatusWord key={status} tone={frozen && (tone === 'running' || tone === 'waiting') ? 'neutral' : tone}>
                  {counts.get(status)} {words}
                </StatusWord>
              )
            })
          )}
        </span>
        <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
      <Collapse
        open={open}
        lazy={!whole && messages.length > DEFER_WORK_STEPS}
        onReveal={() => {
          setChoice(true)
        }}>
        <div className="subagent-group-rows" onFocus={hold}>
          {earlier}
          {visible.map(message => (
            <SubagentRow key={message.id} message={message} frozen={frozen} />
          ))}
        </div>
      </Collapse>
    </div>
  )
})
