import { useEffect, useMemo, useState } from 'react'
import {
  type Approval,
  type HarnessInfo,
  type SessionReview,
  type SessionReviewFinding,
  type SessionReviewerRequest,
  type TaskDetail,
  type TaskSummary,
} from '@latch-code/protocol'
import {
  Button,
  Checkbox,
  Collapse,
  CopyGlyph,
  EnterGlyph,
  IconButton,
  MoreGlyph,
  Spinner,
  StatusWord,
  TextField,
  writeClipboard,
} from '@latch-code/ui'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { activityWords } from '../sessions.ts'
import { HarnessTile } from '../components/BrandTile.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { Modal, ModalHeader, Menu } from '../components/overlays.tsx'
import { useChangesLink } from './changesLink.ts'
import { formatFindingsForDraft, stripReviewWireBlock, type ReviewerOption } from './sessionReviewModel.ts'

const COPY = defineCopy(
  {
    cardLabel: (name: string) => `${name} 的审查`,
    sameHarness: '独立上下文',
    turnOnly: '只看这一轮',
    running: '正在审查',
    noIssues: '未发现问题',
    applied: (name: string) => `已交给 ${name}`,
    cancelled: '已停止',
    failed: '审查未完成',
    mustFixCount: (n: number) => `${formatNumber(n)} 项必改`,
    questionCount: (n: number) => `${formatNumber(n)} 项存疑`,
    suggestionCount: (n: number) => `${formatNumber(n)} 项建议`,
    mustFixTag: '必须修复',
    questionTag: '疑问',
    suggestionTag: '建议',
    stale: '位置可能过期',
    changedDuringReview: '审查期间项目文件有新改动，请对照最新代码核对位置',
    focusPrefix: '关注点：',
    inspect: '查看审查过程',
    stop: '停止',
    reReview: '再看一眼',
    retry: '重试审查',
    applyTo: (name: string) => `交给 ${name} 处理`,
    queueTo: (name: string) => `排队交给 ${name}`,
    selectedSummary: (selected: number, total: number) => `已选 ${formatNumber(selected)}/${formatNumber(total)} 条`,
    selectAll: '全选',
    appliedSummary: (applied: number, skipped: number) =>
      skipped > 0 ? `已转交 ${formatNumber(applied)} 条 · 跳过 ${formatNumber(skipped)} 条` : `已转交 ${formatNumber(applied)} 条意见`,
    jumpApplied: '定位转交消息',
    showFindings: (n: number) => `展开 ${formatNumber(n)} 条审查意见`,
    hideFindings: '收起审查意见',
    expandDetail: '展开',
    collapseDetail: '收起',
    moreActions: '更多审查操作',
    addNote: '添加补充说明',
    hideNote: '收起补充说明',
    noteLabel: '补充说明',
    notePlaceholder: '给原会话补充一句处理要求（可选）',
    insertDraft: '带入输入框编辑',
    copyFindings: '复制审查意见',
    copied: '已复制审查意见',
    otherReviewers: '换其他审查方',
    reviewWith: (name: string) => `请 ${name} 审查`,
    approvalPrompt: (tool: string) => `审查方请求执行：${tool}`,
    allowOnce: '允许一次',
    rejectOnce: '拒绝',
    modalTitle: (name: string) => `${name} 的审查过程`,
    modalReadOnly: '只读审查记录',
    modalLoading: '正在读取审查过程…',
    modalEmpty: '暂无执行步骤记录。',
    toolFailed: '失败',
    lineAt: (line: number, endLine?: number) => (endLine && endLine > line ? `:${line}-${endLine}` : `:${line}`),
    conclusionTarget: '结论核查',
  },
  {
    cardLabel: (name: string) => `Review by ${name}`,
    sameHarness: 'Fresh context',
    turnOnly: 'This turn only',
    running: 'Reviewing',
    noIssues: 'No issues found',
    applied: (name: string) => `Sent to ${name}`,
    cancelled: 'Stopped',
    failed: 'Review failed',
    mustFixCount: (n: number) => plural(n, { one: '{n} must-fix', other: '{n} must-fix' }),
    questionCount: (n: number) => plural(n, { one: '{n} question', other: '{n} questions' }),
    suggestionCount: (n: number) => plural(n, { one: '{n} suggestion', other: '{n} suggestions' }),
    mustFixTag: 'Must fix',
    questionTag: 'Question',
    suggestionTag: 'Suggestion',
    stale: 'Location may be outdated',
    changedDuringReview: 'Project files changed during the review; verify line positions',
    focusPrefix: 'Focus: ',
    inspect: 'View review log',
    stop: 'Stop',
    reReview: 'Review again',
    retry: 'Retry review',
    applyTo: (name: string) => `Send to ${name}`,
    queueTo: (name: string) => `Queue for ${name}`,
    selectedSummary: (selected: number, total: number) => `${formatNumber(selected)}/${formatNumber(total)} selected`,
    selectAll: 'Select all',
    appliedSummary: (applied: number, skipped: number) =>
      skipped > 0 ? `Sent ${formatNumber(applied)} · Skipped ${formatNumber(skipped)}` : `Sent ${formatNumber(applied)} findings`,
    jumpApplied: 'Jump to sent message',
    showFindings: (n: number) => plural(n, { one: 'Show {n} finding', other: 'Show {n} findings' }),
    hideFindings: 'Hide findings',
    expandDetail: 'More',
    collapseDetail: 'Less',
    moreActions: 'More review actions',
    addNote: 'Add a note',
    hideNote: 'Hide note',
    noteLabel: 'Supplemental note',
    notePlaceholder: 'Optional instructions for handling these findings',
    insertDraft: 'Edit in composer',
    copyFindings: 'Copy findings',
    copied: 'Copied review findings',
    otherReviewers: 'Review with another Agent',
    reviewWith: (name: string) => `Ask ${name} to review`,
    approvalPrompt: (tool: string) => `Reviewer requested: ${tool}`,
    allowOnce: 'Allow once',
    rejectOnce: 'Reject',
    modalTitle: (name: string) => `${name} review log`,
    modalReadOnly: 'Read-only review session',
    modalLoading: 'Loading review steps…',
    modalEmpty: 'No steps recorded yet.',
    toolFailed: 'Failed',
    lineAt: (line: number, endLine?: number) => (endLine && endLine > line ? `:${line}-${endLine}` : `:${line}`),
    conclusionTarget: 'Conclusion check',
  },
)

const DETAIL_CLAMP_CHARS = 280

function severityTone(severity: SessionReviewFinding['severity']): 'failed' | 'warn' | 'neutral' {
  if (severity === 'must-fix') return 'failed'
  if (severity === 'question') return 'warn'
  return 'neutral'
}

function severityLabel(severity: SessionReviewFinding['severity']): string {
  if (severity === 'must-fix') return COPY.mustFixTag
  if (severity === 'question') return COPY.questionTag
  return COPY.suggestionTag
}

function ReviewProcessModal({
  reviewSessionId,
  reviewerName,
  liveUpdatedAt,
  isRunning,
  phone,
  onClose,
}: {
  reviewSessionId: string
  reviewerName: string
  liveUpdatedAt: string | undefined
  isRunning: boolean
  phone: boolean
  onClose: () => void
}) {
  const api = useApi()
  const [detail, setDetail] = useState<TaskDetail | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    const controller = new AbortController()
    void api<TaskDetail>(`tasks/${encodeURIComponent(reviewSessionId)}`, { signal: controller.signal })
      .then(loaded => {
        setDetail(loaded)
        setLoading(false)
      })
      .catch(() => {
        setLoading(false)
      })
    return () => controller.abort()
  }, [reviewSessionId, liveUpdatedAt, isRunning, api])

  const steps = useMemo(() => {
    if (!detail) return []
    return detail.messages.filter(msg => msg.role !== 'user')
  }, [detail])

  const title = COPY.modalTitle(reviewerName)
  return (
    <Modal label={title} variant={phone ? 'sheet' : 'dialog'} onClose={onClose} className="session-review-modal">
      <ModalHeader title={title} onClose={onClose} />
      <div className="ui-modal-body session-review-modal-body">
        <div className="session-review-modal-meta">
          <span>{COPY.modalReadOnly}</span>
          {isRunning && (
            <span className="session-review-live-tag">
              <Spinner size={12} />
              <span>{COPY.running}</span>
            </span>
          )}
        </div>
        {loading && !detail ? (
          <p className="session-review-modal-empty">{COPY.modalLoading}</p>
        ) : steps.length === 0 && !detail?.liveText ? (
          <p className="session-review-modal-empty">{COPY.modalEmpty}</p>
        ) : (
          <div className="session-review-log">
            {steps.map(msg => {
              if (msg.role === 'tool') {
                const toolTitle = msg.tool?.title || msg.tool?.toolTitle || msg.toolName || 'tool'
                const failed = msg.state === 'failed' || (typeof msg.tool?.exitCode === 'number' && msg.tool.exitCode !== 0)
                return (
                  <div key={msg.id} className="session-review-log-tool">
                    <span className="session-review-log-tool-title">
                      <VisibleText text={toolTitle} />
                    </span>
                    {failed && <StatusWord tone="failed">{COPY.toolFailed}</StatusWord>}
                  </div>
                )
              }
              const cleanText = stripReviewWireBlock(msg.text)
              const cleanReasoning = msg.reasoning?.trim() ?? ''
              if (!cleanText && !cleanReasoning) return null
              return (
                <div key={msg.id} className="session-review-log-prose">
                  {cleanReasoning && (
                    <p className="session-review-log-reasoning">
                      <VisibleText text={cleanReasoning} />
                    </p>
                  )}
                  {cleanText && (
                    <p className="session-review-log-text">
                      <VisibleText text={cleanText} />
                    </p>
                  )}
                </div>
              )
            })}
            {(() => {
              const cleanLive = detail?.liveText ? stripReviewWireBlock(detail.liveText) : ''
              return cleanLive ? (
                <div className="session-review-log-prose">
                  <p className="session-review-log-text">
                    <VisibleText text={cleanLive} />
                  </p>
                </div>
              ) : null
            })()}
          </div>
        )}
      </div>
    </Modal>
  )
}

function FindingRow({
  finding,
  review,
  checked,
  selectable,
  onToggle,
  onRevealMessage,
}: {
  finding: SessionReviewFinding
  review: SessionReview
  checked: boolean
  selectable: boolean
  onToggle: (checked: boolean) => void
  onRevealMessage?: ((messageId: string) => void) | undefined
}) {
  const changesLink = useChangesLink()
  const [expanded, setExpanded] = useState(false)
  const longDetail = finding.detail.length > DETAIL_CLAMP_CHARS
  const shownDetail = !expanded && longDetail ? `${finding.detail.slice(0, DETAIL_CLAMP_CHARS).trimEnd()}…` : finding.detail
  const pathText =
    finding.target === 'code' && finding.path
      ? `${finding.path}${finding.line ? COPY.lineAt(finding.line, finding.endLine) : ''}`
      : undefined

  return (
    <div className="session-review-finding" data-checked={checked ? '' : undefined}>
      {selectable && (
        <div className="session-review-finding-check">
          <Checkbox
            checked={checked}
            onChange={event => {
              onToggle(event.currentTarget.checked)
            }}
            aria-label={finding.title}
          />
        </div>
      )}
      <div className="session-review-finding-body">
        <div className="session-review-finding-head">
          <StatusWord tone={severityTone(finding.severity)}>{severityLabel(finding.severity)}</StatusWord>
          <span className="session-review-finding-title">
            <VisibleText text={finding.title} />
          </span>
          {pathText ? (
            changesLink && finding.path ? (
              <button
                type="button"
                className="session-review-path-link"
                onClick={() => {
                  changesLink.open({
                    path: finding.path!,
                    ...(finding.root ? { root: finding.root } : {}),
                    ...(review.scope === 'turn' && review.turnId ? { turnId: review.turnId } : {}),
                  })
                }}>
                <VisibleText text={pathText} />
              </button>
            ) : (
              <span className="session-review-path-text">
                <VisibleText text={pathText} />
              </span>
            )
          ) : (
            <span className="session-review-target-word">{COPY.conclusionTarget}</span>
          )}
          {finding.stale && <StatusWord tone="warn">{COPY.stale}</StatusWord>}
        </div>
        {finding.quote && (
          <blockquote className="session-review-quote">
            {finding.messageId && onRevealMessage ? (
              <button
                type="button"
                className="session-review-quote-link"
                onClick={() => {
                  onRevealMessage(finding.messageId!)
                }}>
                <VisibleText text={`「${finding.quote}」`} />
              </button>
            ) : (
              <VisibleText text={`「${finding.quote}」`} />
            )}
          </blockquote>
        )}
        <p className="session-review-finding-detail">
          <VisibleText text={shownDetail} />
          {longDetail && (
            <>
              {' '}
              <button
                type="button"
                className="session-review-inline-btn"
                onClick={() => {
                  setExpanded(prev => !prev)
                }}>
                {expanded ? COPY.collapseDetail : COPY.expandDetail}
              </button>
            </>
          )}
        </p>
      </div>
    </div>
  )
}

export function SessionReviewCard({
  review,
  harnesses,
  childTask,
  approvals,
  approvalBusy,
  onDecide,
  sourceAgentName,
  sourceActive,
  canRun,
  hasActiveReview,
  busy,
  phone,
  reviewerOptions,
  onStop,
  onApply,
  onReReview,
  onInsertDraft,
  onRevealMessage,
  onToast,
}: {
  review: SessionReview
  harnesses: readonly HarnessInfo[]
  childTask?: TaskSummary | undefined
  approvals: readonly Approval[]
  approvalBusy?: ReadonlyMap<string, string> | undefined
  onDecide?: ((approval: Approval, decision: 'allow' | 'reject', optionId: string | undefined) => void) | undefined
  sourceAgentName: string
  sourceActive: boolean
  canRun: boolean
  hasActiveReview: boolean
  busy: boolean
  phone: boolean
  reviewerOptions: readonly ReviewerOption[]
  onStop: () => void
  onApply: (options: { findingIds: string[]; note?: string; queue?: true }) => void
  onReReview: (reviewer?: SessionReviewerRequest) => void
  onInsertDraft?: ((text: string) => void) | undefined
  onRevealMessage?: ((messageId: string) => void) | undefined
  onToast: (text: string) => void
}) {
  const reviewerHarness = harnesses.find(item => item.id === review.reviewer.harnessId)
  const isRunning = review.status === 'starting' || review.status === 'running'
  const isCompleted = review.status === 'completed'
  const isApplied = review.status === 'applied'
  const isEndedWithoutResult = review.status === 'failed' || review.status === 'cancelled'

  const allFindingIds = useMemo(() => review.findings.map(item => item.id), [review.findings])
  const findingsIdentity = `${review.id}\0${allFindingIds.join(',')}`
  const [trackedIdentity, setTrackedIdentity] = useState(findingsIdentity)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set(allFindingIds))
  if (trackedIdentity !== findingsIdentity) {
    setTrackedIdentity(findingsIdentity)
    setSelectedIds(new Set(allFindingIds))
  }
  const [noteOpen, setNoteOpen] = useState(false)
  const [note, setNote] = useState('')
  const [appliedExpanded, setAppliedExpanded] = useState(false)
  const [inspectOpen, setInspectOpen] = useState(false)

  const childApprovals = useMemo(
    () => (review.reviewSessionId ? approvals.filter(item => item.sessionId === review.reviewSessionId) : []),
    [approvals, review.reviewSessionId],
  )

  const otherReviewers = useMemo(
    () => reviewerOptions.filter(opt => !(opt.kind === review.reviewer.kind && opt.id === review.reviewer.id)),
    [reviewerOptions, review.reviewer.kind, review.reviewer.id],
  )

  const selectedCount = selectedIds.size
  const canApplyNow = canRun && isCompleted && review.findings.length > 0 && !busy && (selectedCount > 0 || Boolean(note.trim()))
  const canStartAnother = canRun && !hasActiveReview && !busy

  const menuSections = () => {
    const primaryItems = [
      ...(review.reviewSessionId
        ? [
            {
              id: 'inspect',
              label: COPY.inspect,
              onSelect: () => {
                setInspectOpen(true)
              },
            },
          ]
        : []),
      ...(isCompleted && review.findings.length > 0 && canRun
        ? [
            {
              id: 'note',
              label: noteOpen ? COPY.hideNote : COPY.addNote,
              onSelect: () => {
                setNoteOpen(prev => !prev)
              },
            },
          ]
        : []),
      ...(review.findings.length > 0 && onInsertDraft && canRun
        ? [
            {
              id: 'insert-draft',
              label: COPY.insertDraft,
              leading: <EnterGlyph size={14} />,
              onSelect: () => {
                onInsertDraft(formatFindingsForDraft(review, selectedIds))
              },
            },
          ]
        : []),
      ...(isCompleted || isApplied
        ? [
            {
              id: 'copy',
              label: COPY.copyFindings,
              leading: <CopyGlyph size={14} />,
              onSelect: () => {
                void writeClipboard(formatFindingsForDraft(review, selectedIds)).then(() => {
                  onToast(COPY.copied)
                })
              },
            },
          ]
        : []),
    ]

    const switchItems =
      !isRunning && canStartAnother
        ? otherReviewers.slice(0, 8).map(opt => ({
            id: `switch:${opt.key}`,
            label: COPY.reviewWith(opt.name),
            ...(opt.harness ? { leading: <HarnessTile harness={opt.harness} size={14} /> } : {}),
            onSelect: () => {
              onReReview(opt.request)
            },
          }))
        : []

    return [
      ...(primaryItems.length ? [{ id: 'review-actions', items: primaryItems }] : []),
      ...(switchItems.length ? [{ id: 'review-switch', heading: COPY.otherReviewers, items: switchItems }] : []),
    ]
  }

  const hasMenu = Boolean(review.reviewSessionId || isCompleted || isApplied || (!isRunning && canStartAnother && otherReviewers.length))

  return (
    <section className="session-review-card" data-status={review.status} aria-label={COPY.cardLabel(review.reviewer.name)}>
      <header className="session-review-head">
        <div className="session-review-who">
          {reviewerHarness && <HarnessTile harness={reviewerHarness} size={16} />}
          <span className="session-review-name">
            <VisibleText text={review.reviewer.name} />
          </span>
          {review.reviewer.sameHarness && <span className="session-review-tag">{COPY.sameHarness}</span>}
          {review.scope === 'turn' && <span className="session-review-tag">{COPY.turnOnly}</span>}
        </div>
        <div className="session-review-head-end">
          {isRunning && (
            <span className="session-review-live-tag">
              <Spinner size={12} />
              <span>{childTask?.live ? activityWords(childTask.live) : COPY.running}</span>
            </span>
          )}
          {isCompleted && review.counts.total === 0 && <span className="session-review-status-muted">{COPY.noIssues}</span>}
          {isCompleted && review.counts.total > 0 && (
            <span className="session-review-counts">
              {review.counts.mustFix > 0 && <StatusWord tone="failed">{COPY.mustFixCount(review.counts.mustFix)}</StatusWord>}
              {review.counts.question > 0 && <StatusWord tone="warn">{COPY.questionCount(review.counts.question)}</StatusWord>}
              {review.counts.suggestion > 0 && <StatusWord tone="neutral">{COPY.suggestionCount(review.counts.suggestion)}</StatusWord>}
            </span>
          )}
          {isApplied && <span className="session-review-status-muted">{COPY.applied(sourceAgentName)}</span>}
          {review.status === 'cancelled' && <span className="session-review-status-muted">{COPY.cancelled}</span>}
          {review.status === 'failed' && <StatusWord tone="failed">{COPY.failed}</StatusWord>}
          {hasMenu && (
            <Menu
              label={COPY.moreActions}
              placement="bottom-end"
              sections={menuSections}
              trigger={props => <IconButton {...props} icon={MoreGlyph} size="xs" label={COPY.moreActions} />}
            />
          )}
        </div>
      </header>

      {review.focus && (
        <p className="session-review-focus">
          <span>{COPY.focusPrefix}</span>
          <VisibleText text={review.focus} />
        </p>
      )}

      {isRunning && childApprovals.length > 0 && canRun && onDecide && (
        <div className="session-review-approvals">
          {childApprovals.map(approval => {
            const deciding = Boolean(approvalBusy?.get(approval.id))
            const allowId = approval.options?.find(opt => opt.kind === 'allow_once')?.id
            const rejectId = approval.options?.find(opt => opt.kind === 'reject_once')?.id
            const label = approval.tool?.title || approval.tool?.toolTitle || approval.toolName
            return (
              <div key={approval.id} className="session-review-approval-row">
                <span className="session-review-approval-text">
                  <VisibleText text={COPY.approvalPrompt(label)} />
                </span>
                <div className="session-review-approval-actions">
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={deciding}
                    onClick={() => {
                      onDecide(approval, 'reject', rejectId)
                    }}>
                    {COPY.rejectOnce}
                  </Button>
                  <Button
                    size="xs"
                    variant="primary"
                    disabled={deciding}
                    onClick={() => {
                      onDecide(approval, 'allow', allowId)
                    }}>
                    {COPY.allowOnce}
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {(isCompleted || isApplied) && review.verdict && (
        <p className="session-review-verdict">
          <VisibleText text={review.verdict} />
        </p>
      )}

      {review.sourceChangedDuringReview && (isCompleted || isApplied) && (
        <p className="session-review-drift">
          <StatusWord tone="warn">{COPY.changedDuringReview}</StatusWord>
        </p>
      )}

      {isEndedWithoutResult && review.error && (
        <p className="session-review-error">
          <VisibleText text={review.error} />
        </p>
      )}

      {isCompleted && review.findings.length > 0 && (
        <div className="session-review-findings">
          {review.findings.map(finding => (
            <FindingRow
              key={finding.id}
              finding={finding}
              review={review}
              checked={selectedIds.has(finding.id)}
              selectable={canRun}
              onRevealMessage={onRevealMessage}
              onToggle={nextChecked => {
                setSelectedIds(prev => {
                  const next = new Set(prev)
                  if (nextChecked) next.add(finding.id)
                  else next.delete(finding.id)
                  return next
                })
              }}
            />
          ))}
        </div>
      )}

      {isCompleted && noteOpen && canRun && (
        <div className="session-review-note">
          <TextField
            label={COPY.noteLabel}
            value={note}
            placeholder={COPY.notePlaceholder}
            onChange={event => {
              setNote(event.currentTarget.value)
            }}
          />
        </div>
      )}

      {isApplied && (
        <div className="session-review-applied-bar">
          <span className="session-review-applied-meta">
            {COPY.appliedSummary(review.appliedCount ?? review.appliedFindingIds?.length ?? 0, review.skippedCount ?? 0)}
            {review.appliedMessageId && onRevealMessage && (
              <>
                {' · '}
                <button
                  type="button"
                  className="session-review-inline-btn"
                  onClick={() => {
                    onRevealMessage(review.appliedMessageId!)
                  }}>
                  {COPY.jumpApplied}
                </button>
              </>
            )}
          </span>
          {review.findings.length > 0 && (
            <button
              type="button"
              className="session-review-inline-btn"
              aria-expanded={appliedExpanded}
              onClick={() => {
                setAppliedExpanded(prev => !prev)
              }}>
              {appliedExpanded ? COPY.hideFindings : COPY.showFindings(review.findings.length)}
            </button>
          )}
        </div>
      )}

      {isApplied && review.findings.length > 0 && (
        <Collapse open={appliedExpanded}>
          <div className="session-review-findings">
            {review.findings.map(finding => (
              <FindingRow
                key={finding.id}
                finding={finding}
                review={review}
                checked={review.appliedFindingIds?.includes(finding.id) ?? true}
                selectable={false}
                onRevealMessage={onRevealMessage}
                onToggle={() => {}}
              />
            ))}
          </div>
        </Collapse>
      )}

      <footer className="session-review-foot">
        <div className="session-review-foot-info">
          {isCompleted && review.findings.length > 0 && canRun && (
            <>
              <span>{COPY.selectedSummary(selectedCount, review.findings.length)}</span>
              {selectedCount < review.findings.length && (
                <button
                  type="button"
                  className="session-review-inline-btn"
                  onClick={() => {
                    setSelectedIds(new Set(allFindingIds))
                  }}>
                  {COPY.selectAll}
                </button>
              )}
            </>
          )}
        </div>
        <div className="session-review-foot-actions">
          {isRunning && (
            <>
              {review.reviewSessionId && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setInspectOpen(true)
                  }}>
                  {COPY.inspect}
                </Button>
              )}
              <Button size="xs" variant="outline" disabled={busy} onClick={onStop}>
                {COPY.stop}
              </Button>
            </>
          )}
          {isCompleted && review.findings.length === 0 && (
            <>
              {review.reviewSessionId && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setInspectOpen(true)
                  }}>
                  {COPY.inspect}
                </Button>
              )}
              {canStartAnother && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    onReReview()
                  }}>
                  {COPY.reReview}
                </Button>
              )}
            </>
          )}
          {isCompleted && review.findings.length > 0 && (
            <>
              {canStartAnother && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onReReview()
                  }}>
                  {COPY.reReview}
                </Button>
              )}
              {canRun && (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={!canApplyNow}
                  onClick={() => {
                    onApply({
                      findingIds: review.findings.filter(item => selectedIds.has(item.id)).map(item => item.id),
                      ...(note.trim() ? { note: note.trim() } : {}),
                      ...(sourceActive ? { queue: true } : {}),
                    })
                  }}>
                  {sourceActive ? COPY.queueTo(sourceAgentName) : COPY.applyTo(sourceAgentName)}
                </Button>
              )}
            </>
          )}
          {isApplied && (
            <>
              {review.reviewSessionId && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setInspectOpen(true)
                  }}>
                  {COPY.inspect}
                </Button>
              )}
              {canStartAnother && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    onReReview()
                  }}>
                  {COPY.reReview}
                </Button>
              )}
            </>
          )}
          {isEndedWithoutResult && (
            <>
              {review.reviewSessionId && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setInspectOpen(true)
                  }}>
                  {COPY.inspect}
                </Button>
              )}
              {canStartAnother && (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    onReReview()
                  }}>
                  {COPY.retry}
                </Button>
              )}
            </>
          )}
        </div>
      </footer>

      {inspectOpen && review.reviewSessionId && (
        <ReviewProcessModal
          reviewSessionId={review.reviewSessionId}
          reviewerName={review.reviewer.name}
          liveUpdatedAt={childTask?.updatedAt}
          isRunning={isRunning}
          phone={phone}
          onClose={() => {
            setInspectOpen(false)
          }}
        />
      )}
    </section>
  )
}
