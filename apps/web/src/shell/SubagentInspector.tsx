import { useEffect, useState } from 'react'
import type { Approval } from '@latch-code/protocol'
import { Badge, Button, ChevronLeftGlyph, ChevronRightGlyph, Icon, IconButton, StatusWord } from '@latch-code/ui'
import { MessageContent } from '../MessageContent.tsx'
import { SUBAGENT_STATUS, SubagentStepsRail, workspaceModeWords } from '../components/SubagentRow.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { KindGlyph } from '../conversation/KindGlyph.tsx'
import { runClock, subagentDuration, subagentStepCount } from '../conversation.ts'
import { hostNow, useTicker } from '../core/hostClock.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { formatDuration } from '../format.ts'
import { CODEX_TEAM_REQUEST } from '../teams/copy.ts'
import type { ObservedAgent } from './overviewAgents.ts'

const COPY = defineCopy(
  {
    region: '子 Agent 检视器',
    back: '返回概要',
    previous: '上一个子 Agent',
    next: '下一个子 Agent',
    parentPrefix: '由 ',
    parentSuffix: ' 派出',
    stopping: '正在停止…',
    unreported: '未报告状态',
    lastSeen: (status: string) => `上次：${status}`,
    stop: '停止',
    stopName: (name: string) => `停止子 Agent ${name}`,
    stepsFact: (count: number) => `${formatNumber(count)} 步`,
    tokensFact: (count: number) => `${formatNumber(count)} tokens`,
    brief: '委托指令',
    steps: '执行步骤',
    error: '执行失败',
    result: '结论回报',
    approval: '查看此成员的审批',
    reveal: '定位到对话位置',
  },
  {
    region: 'Subagent inspector',
    back: 'Back to overview',
    previous: 'Previous subagent',
    next: 'Next subagent',
    parentPrefix: 'Started by ',
    parentSuffix: '',
    stopping: 'Stopping…',
    unreported: 'No status reported',
    lastSeen: (status: string) => `Last seen: ${status}`,
    stop: 'Stop',
    stopName: (name: string) => `Stop subagent ${name}`,
    stepsFact: (count: number) => plural(count, { one: '{n} step', other: '{n} steps' }),
    tokensFact: (count: number) => `${formatNumber(count)} tokens`,
    brief: 'Task brief',
    steps: 'Execution steps',
    error: 'Error',
    result: 'Result',
    approval: 'Review this member’s approval',
    reveal: 'Locate in conversation',
  },
)

export function SubagentInspector({
  row,
  approvals,
  connected,
  onBack,
  onInspect,
  onReveal,
  onReview,
  onStop,
}: {
  row: ObservedAgent
  approvals: readonly Approval[]
  connected: boolean
  onBack: () => void
  onInspect: (id: string) => void
  onReveal: (id: string) => void
  onReview: (approvalId: string) => void
  onStop?: (id: string) => Promise<void>
}) {
  useLocale()
  const { agent, message, siblingIds, parent, parentId, request, approval } = row
  const [requested, setRequested] = useState(false)
  useEffect(() => {
    setRequested(false)
  }, [row.id])
  useEffect(() => {
    if (agent.stopping || !agent.stoppable) setRequested(false)
  }, [agent.stopping, agent.stoppable])

  const stopping = agent.stopping === true || (requested && agent.stoppable === true)
  const status = stopping
    ? { tone: 'neutral' as const, words: COPY.stopping }
    : approval || agent.status
      ? SUBAGENT_STATUS[approval ? 'waiting' : agent.status!]
      : { tone: 'neutral' as const, words: COPY.unreported }
  const stale = !connected && (status.tone === 'running' || status.tone === 'waiting' || stopping)
  const canStop = Boolean(onStop && connected && agent.stoppable && !stopping)

  const liveClock =
    connected
    && (agent.status === 'running' || agent.status === 'waiting')
    && Boolean(agent.stats?.startedAt || message.startedAt || message.createdAt)
  useTicker(liveClock ? 'second' : false)
  const now = hostNow()
  const duration = subagentDuration(agent, message, now)
  const durationText = duration ? (duration.live ? runClock(duration.ms) : formatDuration(duration.ms) || undefined) : undefined
  const stepsCount = subagentStepCount(agent)
  const tokenTotal = agent.stats?.usage ? agent.stats.usage.inputTokens + agent.stats.usage.outputTokens : undefined

  const siblingIndex = siblingIds.indexOf(row.id)
  const hasSiblings = siblingIds.length > 1 && siblingIndex >= 0
  const roleBadge = agent.role && agent.role !== agent.title ? agent.role : undefined
  const workspaceBadge = workspaceModeWords(agent.workspaceMode)

  const codexTask = request?.teamRequest ? request.text.replace(CODEX_TEAM_REQUEST, '').trim() : undefined
  const brief = agent.prompt?.trim() || codexTask
  const effectiveResult = (agent.result ?? agent.team?.result)?.trim()
  const effectiveError = (agent.error ?? agent.team?.failure)?.trim()
  const showDescription = agent.description && agent.description.trim() !== brief && agent.description.trim() !== agent.title

  const facts = [
    stepsCount > 0 ? COPY.stepsFact(stepsCount) : undefined,
    durationText,
    tokenTotal && tokenTotal > 0 ? COPY.tokensFact(tokenTotal) : undefined,
  ].filter(Boolean)

  return (
    <section className="subagent-inspector" aria-label={COPY.region}>
      <div className="subagent-inspector-nav">
        <Button size="xs" variant="ghost" onClick={onBack}>
          <Icon icon={ChevronLeftGlyph} size={12} />
          {COPY.back}
        </Button>
        {hasSiblings && (
          <span className="subagent-inspector-pager">
            <IconButton
              size="xs"
              icon={ChevronLeftGlyph}
              label={COPY.previous}
              disabled={siblingIndex <= 0}
              onClick={() => {
                const prev = siblingIds[siblingIndex - 1]
                if (prev) onInspect(prev)
              }}
            />
            <span className="subagent-inspector-count">
              {siblingIndex + 1} / {siblingIds.length}
            </span>
            <IconButton
              size="xs"
              icon={ChevronRightGlyph}
              label={COPY.next}
              disabled={siblingIndex >= siblingIds.length - 1}
              onClick={() => {
                const next = siblingIds[siblingIndex + 1]
                if (next) onInspect(next)
              }}
            />
          </span>
        )}
      </div>

      {parent && (
        <p className="subagent-inspector-parent">
          {COPY.parentPrefix}
          {parentId ? (
            <button type="button" className="subagent-inspector-parent-link" onClick={() => onInspect(parentId)}>
              <VisibleText text={parent} />
            </button>
          ) : (
            <VisibleText text={parent} />
          )}
          {COPY.parentSuffix}
        </p>
      )}

      <div className="subagent-inspector-header">
        <div className="subagent-inspector-title">
          <KindGlyph kind="agent" />
          <h4>
            <VisibleText text={agent.title} />
          </h4>
        </div>
        <div className="subagent-inspector-controls">
          <StatusWord tone={stale ? 'neutral' : status.tone}>{stale ? COPY.lastSeen(status.words) : status.words}</StatusWord>
          {canStop && (
            <Button
              size="xs"
              variant="outline"
              aria-label={COPY.stopName(agent.title)}
              onClick={() => {
                setRequested(true)
                onStop!(row.id).catch(() => {
                  setRequested(false)
                })
              }}>
              {COPY.stop}
            </Button>
          )}
        </div>
      </div>

      {(roleBadge || workspaceBadge || agent.model || facts.length > 0) && (
        <div className="subagent-inspector-meta">
          {roleBadge && (
            <Badge>
              <VisibleText text={roleBadge} />
            </Badge>
          )}
          {workspaceBadge && <Badge>{workspaceBadge}</Badge>}
          {agent.model && (
            <Badge>
              <VisibleText text={agent.model} />
            </Badge>
          )}
          {facts.length > 0 && <span className="subagent-inspector-facts">{facts.join(' · ')}</span>}
        </div>
      )}

      {showDescription && (
        <p className="subagent-inspector-description">
          <VisibleText text={agent.description!} />
        </p>
      )}

      {brief && (
        <div className="subagent-inspector-section">
          <h5>{COPY.brief}</h5>
          <p className="subagent-brief-body">
            <VisibleText text={brief} />
          </p>
        </div>
      )}

      <div className="subagent-inspector-section">
        <h5>{COPY.steps}</h5>
        <div className="subagent-inspector-steps">
          <SubagentStepsRail agent={agent} approvals={approvals} frozen={!connected} inline={false} onSelectNested={onInspect} />
        </div>
      </div>

      {effectiveError && (
        <div className="subagent-inspector-section">
          <h5>{COPY.error}</h5>
          <div className="subagent-error">
            <p>
              <VisibleText text={effectiveError} />
            </p>
          </div>
        </div>
      )}

      {effectiveResult && (
        <div className="subagent-inspector-section">
          <h5>{COPY.result}</h5>
          <div className="subagent-result">
            <MessageContent text={effectiveResult} />
          </div>
        </div>
      )}

      <div className="subagent-inspector-actions">
        {approval && (
          <Button size="xs" variant="outline" onClick={() => onReview(approval.id)}>
            {COPY.approval}
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={() => onReveal(row.id)}>
          {COPY.reveal}
        </Button>
      </div>
    </section>
  )
}
