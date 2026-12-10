import { createContext, memo, useContext, useEffect, useMemo, useState } from 'react'
import type { Approval, Message, Subagent, SubagentWorkspaceMode } from '@latch-code/protocol'
import { Badge, Button, ChevronRightGlyph, Collapse, ICON_STROKE, StatusWord, type StatusTone } from '@latch-code/ui'
import { APPROVAL_COPY } from '../core/securityCopy.ts'
import { hostNow, useTicker } from '../core/hostClock.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { formatDuration } from '../format.ts'
import {
  alwaysShown,
  joinSubagentSteps,
  runGlyph,
  runWords,
  runClock,
  subagentDuration,
  subagentStepCount,
  subagentTicker,
  toolRowId,
} from '../conversation.ts'
import { MessageContent } from '../MessageContent.tsx'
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
    envelopeRunning: '正在后台执行，完成后展示结论回报',
    envelopeSettled: '当前 Harness 未公开内部工具步骤',
    truncated: '之后的步骤没有保留',
    team: (count: number) => `${count} 个子 Agent`,
    quiet: '还没开始',
    brief: '委托指令',
    followUp: '追加指令',
    resultHeading: '结论回报',
    errorHeading: '执行失败',
    inspectInPanel: '在侧栏查看',
    stepCount: (count: number) => `${formatNumber(count)} 步`,
    earlierSteps: (count: number) => `展开前 ${formatNumber(count)} 步`,
    workspaceBranch: '独立分支',
    workspaceShare: '共享工作树',
    workspaceWorktree: '工作树',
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
    envelopeRunning: 'Running in background; final report will appear when finished',
    envelopeSettled: 'Internal tool steps aren’t exposed by this Harness',
    truncated: 'Later steps weren’t kept',
    team: (count: number) => `${count} subagents`,
    quiet: 'Not started',
    brief: 'Task brief',
    followUp: 'Follow-up',
    resultHeading: 'Result',
    errorHeading: 'Error',
    inspectInPanel: 'Inspect in panel',
    stepCount: (count: number) => plural(count, { one: '{n} step', other: '{n} steps' }),
    earlierSteps: (count: number) => plural(count, { one: 'Show {n} earlier step', other: 'Show {n} earlier steps' }),
    workspaceBranch: 'Branch',
    workspaceShare: 'Shared tree',
    workspaceWorktree: 'Worktree',
  },
)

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

/** Opens a subagent in the right-panel inspector (`概要 › 子 Agent`). */
export const SubagentInspect = createContext<((subagentId: string) => void) | undefined>(undefined)

/** Pending approvals of the enclosing turn or session so subagent rows can surface live approval waits. */
export const SubagentApprovals = createContext<readonly Approval[]>([])

/** The name the Host gives a subagent that reported none: the row's own word already says it. */
const UNNAMED = '子 Agent'

const INLINE_STEP_CAP = 8
const INLINE_STEP_TAIL = 6

function SubagentReadsRow({
  messages,
  approvals,
  frozen,
  inline,
}: {
  messages: Message[]
  approvals: readonly Approval[]
  frozen: boolean
  inline: boolean
}) {
  const [open, setOpen] = useState(false)
  const locale = useLocale()
  const words = useMemo(() => runWords(messages), [locale, messages])
  return (
    <div className="reads-row" data-open={open ? '' : undefined}>
      <button
        type="button"
        className="process-row"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open)
        }}>
        <KindGlyph kind={runGlyph(messages)} />
        <span className="process-label">
          <span className="process-object">{words}</span>
        </span>
        <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
      <Collapse
        open={open}
        onReveal={() => {
          setOpen(true)
        }}>
        <div className="reads-rows">
          {messages.map(message => (
            <ToolCard
              key={message.id}
              message={message}
              approval={approvals.find(item => toolRowId(item) === message.id)}
              frozen={frozen}
              inline={inline}
            />
          ))}
        </div>
      </Collapse>
    </div>
  )
}

export function SubagentStepsRail({
  agent,
  approvals,
  frozen,
  inline = true,
  cap,
  onSelectNested,
}: {
  agent: Subagent
  approvals: readonly Approval[]
  frozen: boolean
  inline?: boolean
  cap?: number
  onSelectNested?: (subagentId: string) => void
}) {
  const [showAll, setShowAll] = useState(false)
  const effectiveResult = (agent.result ?? agent.team?.result)?.trim()
  const effectiveError = (agent.error ?? agent.team?.failure)?.trim()

  const rawSteps = useMemo(() => {
    if (!effectiveResult || agent.steps.length === 0) return agent.steps
    const last = agent.steps.at(-1)
    if (last && last.role === 'assistant' && !last.subagent && last.text.trim() === effectiveResult) {
      return agent.steps.slice(0, -1)
    }
    return agent.steps
  }, [agent.steps, effectiveResult])

  const isRunning = agent.status === 'running' || agent.status === 'waiting'
  // While it runs every step is a row in its place; runs are made once it has ended.
  const joined = useMemo(() => joinSubagentSteps(rawSteps, isRunning), [rawSteps, isRunning])

  let hiddenSteps = 0
  let visible = joined
  if (cap !== undefined && !showAll && joined.length > cap) {
    const cutoff = joined.length - INLINE_STEP_TAIL
    let foldEnd = 0
    while (foldEnd < cutoff) {
      const item = joined[foldEnd]!
      if (item.kind === 'step' && item.message.role === 'tool' && alwaysShown(item.message)) break
      hiddenSteps += item.kind === 'run' ? item.messages.length : 1
      foldEnd++
    }
    if (foldEnd >= 2) visible = joined.slice(foldEnd)
    else hiddenSteps = 0
  }

  return (
    <>
      {hiddenSteps > 0 && (
        <button
          type="button"
          className="process-row subagent-more-steps"
          onClick={() => {
            setShowAll(true)
          }}>
          <KindGlyph kind="steps" />
          <span className="process-label">
            <span className="process-object">{COPY.earlierSteps(hiddenSteps)}</span>
          </span>
        </button>
      )}
      {visible.map(item => {
        if (item.kind === 'run') {
          return (
            <SubagentReadsRow
              key={`run:${item.messages[0]!.id}`}
              messages={item.messages}
              approvals={approvals}
              frozen={frozen}
              inline={inline}
            />
          )
        }
        const step = item.message
        if (step.subagent) {
          if (onSelectNested) {
            const nestedStatus = step.subagent.status ? SUBAGENT_STATUS[step.subagent.status] : undefined
            return (
              <button key={step.id} type="button" className="process-row subagent-nested-link" onClick={() => onSelectNested(step.id)}>
                <KindGlyph kind="agent" />
                <span className="process-object subagent-name">
                  <VisibleText text={step.subagent.title} />
                </span>
                {nestedStatus && (
                  <StatusWord tone={frozen && nestedStatus.tone === 'running' ? 'neutral' : nestedStatus.tone}>
                    {nestedStatus.words}
                  </StatusWord>
                )}
                <ChevronRightGlyph
                  className="process-chevron"
                  size={12}
                  nonScalingStroke
                  strokeWidth={ICON_STROKE[12]}
                  aria-hidden="true"
                />
              </button>
            )
          }
          return <SubagentRow key={step.id} message={step} frozen={frozen} />
        }
        if (step.role === 'tool') {
          return (
            <ToolCard
              key={step.id}
              message={step}
              approval={approvals.find(entry => toolRowId(entry) === step.id)}
              frozen={frozen}
              inline={inline}
            />
          )
        }
        if (step.role === 'user') {
          return (
            <div key={step.id} className="subagent-followup" data-message-id={step.id}>
              <span className="subagent-section-label">{COPY.followUp}</span>
              <p>
                <VisibleText text={step.text} />
              </p>
            </div>
          )
        }
        return (
          <div key={step.id} className="subagent-text" data-message-id={step.id}>
            <MessageContent text={step.text} />
          </div>
        )
      })}
      {joined.length === 0 && !effectiveResult && !effectiveError && (
        <p className="subagent-note">
          {agent.observability === 'envelope' ? (isRunning ? COPY.envelopeRunning : COPY.envelopeSettled) : COPY.noSteps}
        </p>
      )}
      {agent.truncated && <p className="subagent-note">{COPY.truncated}</p>}
    </>
  )
}

/**
 * A subagent the harness started for this turn: a row on the turn's rail, its glyph and 「子 Agent」, its name and
 * live ticker, opening to a three-part rail (task brief, quiet-grouped steps, and final result). Its requests for
 * approval are in the approval drawer, under its name. One that can be stopped alone offers 停止; it reads 正在停止…
 * until it says it stopped.
 */
export const SubagentRow = memo(function SubagentRow({ message, frozen }: { message: Message; frozen: boolean }) {
  useLocale()
  const [open, setOpen] = useState(false)
  const [requested, setRequested] = useState(false)
  const stop = useContext(SubagentStop)
  const inspect = useContext(SubagentInspect)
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
  useTicker(hasLiveClock ? 'second' : false)
  const now = hostNow()
  const ticker = subagentTicker(agent, ownApproval)
  const stepsCount = subagentStepCount(agent)
  const duration = subagentDuration(agent, message, now)
  const durationText = duration ? (duration.live ? runClock(duration.ms) : formatDuration(duration.ms) || undefined) : undefined
  const facts = [stepsCount > 0 ? COPY.stepCount(stepsCount) : undefined, durationText].filter(Boolean).join(' · ')
  const roleBadge = agent.role && agent.role !== agent.title ? agent.role : undefined
  const workspaceBadge = workspaceModeWords(agent.workspaceMode)
  const prompt = agent.prompt?.trim()
  const effectiveResult = (agent.result ?? agent.team?.result)?.trim()
  const effectiveError = (agent.error ?? agent.team?.failure)?.trim()
  const showDescription = agent.description && agent.description.trim() !== prompt && agent.description.trim() !== agent.title

  return (
    <div className="subagent-row" data-message-id={message.id} data-open={open ? '' : undefined}>
      <div className="subagent-head">
        <button
          type="button"
          className="process-row subagent-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open)
          }}>
          <KindGlyph kind="agent" />
          <span className="process-verb">{COPY.subagent}</span>
          <span className="subagent-identity">
            <span className="process-object subagent-name">{agent.title !== UNNAMED && <VisibleText text={agent.title} />}</span>
            {roleBadge && (
              <Badge className="subagent-badge">
                <VisibleText text={roleBadge} />
              </Badge>
            )}
            {workspaceBadge && <Badge className="subagent-badge">{workspaceBadge}</Badge>}
          </span>
          {/* What it is doing or last reported, in one line, while its steps are closed. */}
          <span className="subagent-last">{!open && ticker && <VisibleText text={ticker} />}</span>
          <span className="subagent-trailing">
            {facts && <span className="subagent-facts">{facts}</span>}
            {status && (
              <StatusWord tone={frozen && status.tone === 'running' ? 'neutral' : status.tone} className="subagent-status">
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
      <Collapse
        open={open}
        onReveal={() => {
          setOpen(true)
        }}>
        <div className="subagent-steps">
          {showDescription && (
            <p className="subagent-note">
              <VisibleText text={agent.description!} />
            </p>
          )}
          {prompt && (
            <details className="subagent-brief" open={prompt.length <= 240 && !prompt.includes('\n\n')}>
              <summary className="subagent-brief-head">
                <span className="subagent-section-label">{COPY.brief}</span>
                {agent.model && (
                  <span className="subagent-brief-meta">
                    <VisibleText text={agent.model} />
                  </span>
                )}
              </summary>
              <p className="subagent-brief-body">
                <VisibleText text={prompt} />
              </p>
            </details>
          )}
          <SubagentStepsRail agent={agent} approvals={approvals} frozen={frozen} inline cap={INLINE_STEP_CAP} />
          {effectiveError && (
            <div className="subagent-error">
              <span className="subagent-section-label">{COPY.errorHeading}</span>
              <p>
                <VisibleText text={effectiveError} />
              </p>
            </div>
          )}
          {effectiveResult && (
            <div className="subagent-result">
              <span className="subagent-section-label">{COPY.resultHeading}</span>
              <MessageContent text={effectiveResult} />
            </div>
          )}
          {inspect && (
            <div className="subagent-foot">
              <Button size="xs" variant="ghost" onClick={() => inspect(message.id)}>
                {COPY.inspectInPanel}
              </Button>
            </div>
          )}
        </div>
      </Collapse>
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
  const busy =
    !frozen
    && messages.some(
      message =>
        message.subagent?.status === 'running'
        || message.subagent?.status === 'waiting'
        || approvals.some(approval => approval.subagentId === message.id),
    )
  const [choice, setChoice] = useState<boolean>()
  const open = choice ?? busy
  const counts = new Map<string, number>()
  for (const message of messages) {
    const hasApproval = approvals.some(approval => approval.subagentId === message.id)
    const status = hasApproval ? 'waiting' : message.subagent?.status
    if (status) counts.set(status, (counts.get(status) ?? 0) + 1)
  }
  const said = TEAM_ORDER.filter(status => counts.has(status))
  return (
    <div className="subagent-group" data-open={open ? '' : undefined}>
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
                <StatusWord key={status} tone={frozen && tone === 'running' ? 'neutral' : tone}>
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
        onReveal={() => {
          setChoice(true)
        }}>
        <div className="subagent-group-rows">
          {messages.map(message => (
            <SubagentRow key={message.id} message={message} frozen={frozen} />
          ))}
        </div>
      </Collapse>
    </div>
  )
})
