import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Approval } from '@latch-code/protocol'
import { Badge, Button, ChevronLeftGlyph, ChevronRightGlyph, IconButton, StatusWord } from '@latch-code/ui'
import {
  asyncBackgroundBadge,
  SUBAGENT_STATUS,
  SubagentConversation,
  SubagentFacts,
  workspaceModeWords,
} from '../components/SubagentRow.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { KindGlyph } from '../conversation/KindGlyph.tsx'
import { subagentStepCount } from '../conversation.ts'
import { defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import type { ObservedAgent } from './overviewAgents.ts'

const COPY = defineCopy(
  {
    region: '子 Agent 对话',
    back: '返回',
    previous: '上一个子 Agent',
    next: '下一个子 Agent',
    parentPrefix: '由 ',
    parentSuffix: ' 派出',
    stopping: '正在停止…',
    unreported: '未报告状态',
    lastSeen: (status: string) => `上次：${status}`,
    stop: '停止',
    stopName: (name: string) => `停止子 Agent ${name}`,
    tokensFact: (count: number) => `${formatNumber(count)} tokens`,
    approval: '查看此成员的审批',
    reveal: '定位到对话位置',
    followUp: '回主对话追问',
  },
  {
    region: 'Subagent conversation',
    back: 'Back',
    previous: 'Previous subagent',
    next: 'Next subagent',
    parentPrefix: 'Started by ',
    parentSuffix: '',
    stopping: 'Stopping…',
    unreported: 'No status reported',
    lastSeen: (status: string) => `Last seen: ${status}`,
    stop: 'Stop',
    stopName: (name: string) => `Stop subagent ${name}`,
    tokensFact: (count: number) => `${formatNumber(count)} tokens`,
    approval: 'Review this member’s approval',
    reveal: 'Locate in conversation',
    followUp: 'Follow up in main chat',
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
  onFollowUp,
}: {
  row: ObservedAgent
  approvals: readonly Approval[]
  connected: boolean
  onBack: () => void
  onInspect: (id: string) => void
  onReveal: (id: string) => void
  onReview: (approvalId: string) => void
  onStop?: (id: string) => Promise<void>
  onFollowUp?: () => void
}) {
  const locale = useLocale()
  const { agent, message, siblingIds, parent, parentId, approval } = row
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
  const stepsCount = useMemo(() => subagentStepCount(agent), [agent])
  const tokenTotal = agent.stats?.usage ? agent.stats.usage.inputTokens + agent.stats.usage.outputTokens : undefined
  const tokensFact = tokenTotal && tokenTotal > 0 ? COPY.tokensFact(tokenTotal) : undefined

  const siblingIndex = siblingIds.indexOf(row.id)
  const hasSiblings = siblingIds.length > 1 && siblingIndex >= 0
  const roleBadge = agent.role && agent.role !== agent.title ? agent.role : undefined
  const workspaceBadge = workspaceModeWords(agent.workspaceMode)
  const backgroundBadge = asyncBackgroundBadge(agent)

  const description = agent.description?.trim()
  const showDescription = description && description !== agent.prompt?.trim() && description !== agent.title

  const hasTiming = Boolean(
    agent.stats?.startedAt || message.startedAt || message.createdAt
      ? agent.stats?.completedAt || message.completedAt || agent.status === 'running' || agent.status === 'waiting'
      : false,
  )
  const hasMeta = Boolean(roleBadge || workspaceBadge || backgroundBadge || agent.model || stepsCount > 0 || tokensFact || hasTiming)
  const navRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const pagerRef = useRef<HTMLSpanElement>(null)

  useLayoutEffect(() => {
    const nav = navRef.current
    if (!nav) return undefined
    if (!hasSiblings) {
      nav.removeAttribute('data-stacked')
      return undefined
    }
    const back = backRef.current
    const pager = pagerRef.current
    if (!back || !pager) return undefined
    const frame = nav.closest<HTMLElement>('.app-shell')
    const views = frame?.querySelector<HTMLElement>(':scope > .titlebar > .titlebar-views') ?? null
    const desktopQuery = typeof matchMedia === 'function' ? matchMedia('(min-width: 1280px)') : null
    // Reserve the widest sibling index digit width so paging across 9 -> 10 never flips rows mid-click.
    const extraDigits = Math.max(0, String(siblingIds.length).length - String(siblingIndex + 1).length)

    let navWidth = nav.clientWidth
    let viewsWidth = views ? Math.max(views.offsetWidth, Math.ceil(views.getBoundingClientRect().width)) : 0
    let backWidth = Math.ceil(back.getBoundingClientRect().width)
    let pagerWidth = Math.ceil(pager.getBoundingClientRect().width)

    const sync = () => {
      if (!navWidth || !backWidth || !pagerWidth) return
      const docked =
        desktopQuery?.matches === true
        && frame !== null
        && (frame.getAttribute('data-inspector') === 'open' || frame.hasAttribute('data-inspector-leaving'))
      const collapsedLights =
        frame !== null
        && frame.classList.contains('v3-frame')
        && frame.hasAttribute('data-lights')
        && frame.getAttribute('data-sidebar') === 'collapsed'
      if (!docked || collapsedLights || !viewsWidth) {
        nav.removeAttribute('data-stacked')
        return
      }
      // Match work-surface.css: 8px start padding, window controls + 12px end padding, and 4px minimum gap.
      const available = navWidth - viewsWidth - 20
      const required = backWidth + 4 + pagerWidth + extraDigits * 8
      nav.toggleAttribute('data-stacked', required > available)
    }

    sync()
    const resize =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(entries => {
            for (const entry of entries) {
              const inline = entry.borderBoxSize?.[0]?.inlineSize ?? entry.contentRect.width
              if (entry.target === nav) navWidth = inline
              else if (entry.target === views) viewsWidth = Math.ceil(inline)
              else if (entry.target === back) backWidth = Math.ceil(inline)
              else if (entry.target === pager) pagerWidth = Math.ceil(inline)
            }
            sync()
          })
        : undefined
    resize?.observe(nav)
    resize?.observe(back)
    resize?.observe(pager)
    if (views) resize?.observe(views)
    desktopQuery?.addEventListener('change', sync)
    const attributes = frame && typeof MutationObserver === 'function' ? new MutationObserver(sync) : undefined
    if (frame && attributes) {
      attributes.observe(frame, {
        attributes: true,
        attributeFilter: ['data-sidebar', 'data-inspector', 'data-inspector-leaving'],
      })
    }
    return () => {
      resize?.disconnect()
      attributes?.disconnect()
      desktopQuery?.removeEventListener('change', sync)
    }
  }, [hasSiblings, siblingIndex, siblingIds.length, locale])

  return (
    <section className="subagent-inspector" aria-label={COPY.region}>
      <div className="subagent-inspector-nav" ref={navRef}>
        <Button ref={backRef} size="xs" variant="ghost" icon={ChevronLeftGlyph} onClick={onBack}>
          {COPY.back}
        </Button>
        {hasSiblings && (
          <span className="subagent-inspector-pager" ref={pagerRef}>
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

      <div className="subagent-inspector-body">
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

        {hasMeta && (
          <div className="subagent-inspector-meta">
            {roleBadge && (
              <Badge>
                <VisibleText text={roleBadge} />
              </Badge>
            )}
            {workspaceBadge && <Badge>{workspaceBadge}</Badge>}
            {backgroundBadge && <Badge>{backgroundBadge}</Badge>}
            {agent.model && (
              <Badge>
                <VisibleText text={agent.model} />
              </Badge>
            )}
            <SubagentFacts
              agent={agent}
              message={message}
              stepsCount={stepsCount}
              live={liveClock}
              className="subagent-inspector-facts"
              tokensFact={tokensFact}
            />
          </div>
        )}

        {showDescription && (
          <p className="subagent-inspector-description">
            <VisibleText text={description} />
          </p>
        )}

        {approval && (
          <div className="subagent-inspector-approval">
            <Button size="xs" variant="outline" onClick={() => onReview(approval.id)}>
              {COPY.approval}
            </Button>
          </div>
        )}
        <SubagentConversation key={row.id} agent={agent} parent={parent} approvals={approvals} frozen={!connected} onInspect={onInspect} />
        <div className="subagent-inspector-actions">
          {onFollowUp && (
            <Button size="xs" variant="outline" onClick={onFollowUp}>
              {COPY.followUp}
            </Button>
          )}
          <Button size="xs" variant="ghost" onClick={() => onReveal(row.id)}>
            {COPY.reveal}
          </Button>
        </div>
      </div>
    </section>
  )
}
