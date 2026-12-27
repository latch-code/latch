import { useState, type ReactNode } from 'react'
import { GitPullRequest } from 'lucide-react'
import type { HandoffDeliveryDraft } from '@latch-code/protocol'
import { Button, ICON_STROKE, StatusWord, TextAreaField, TextField, AlertGlyph, CommitGlyph, InfoGlyph, WarningGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { FailureLine, HookCard, UnknownLine } from '../panel/delivery/deliveryCards.tsx'
import { PrFailureLine, PrUnknownLine } from '../panel/delivery/PullRequestSection.tsx'
import { PrFollowControl } from '../panel/delivery/PrFollow.tsx'
import { Line } from '../panel/delivery/parts.tsx'
import {
  canPush,
  changedCount,
  failureCopy,
  prAvailable,
  PR_STATE_WORD,
  stageAllPaths,
  stagedTotal,
  STATUS_WORD,
} from '../panel/delivery/model.ts'
import { useDelivery } from '../panel/delivery/useDelivery.ts'
import { usePullRequest } from '../panel/delivery/usePullRequest.ts'
import {
  deliveryHold,
  deliveryPlan,
  PR_UNREAD,
  runDelivery,
  STATE_UNREAD,
  type DeliveryPlanStep,
  type DeliveryPress,
  type DeliverySteps,
} from './deliveryPress.ts'

const COPY = defineCopy(
  {
    delivery: '交付',
    commitMessage: '提交信息',
    prTitle: 'PR 标题',
    prBody: 'PR 正文',
    expand: '展开',
    collapse: '收起',
    deliver: '交付',
    delivering: '正在交付…',
    committing: '正在提交…',
    pushing: '正在推送…',
    creating: '正在创建 PR…',
    unstaged: (count: number) => `${formatNumber(count)} 个文件未暂存`,
    stageAll: '暂存全部',
    unread: '读不到仓库状态',
    newer: '有新草稿',
    useNewer: '换成新草稿',
    keepMine: '保留我的',
    /** What 交付 will do, in order, before anything is public. */
    planCommit: (count: number) => `提交 ${formatNumber(count)} 个文件`,
    /** An older computer cut its list and gave no count: at least this many. */
    planCommitAtLeast: (count: number) => `提交至少 ${formatNumber(count)} 个文件`,
    /** The list below names only part of what the commit takes. */
    filesListed: (count: number) => `（只列出 ${formatNumber(count)} 个）`,
    filesUnlisted: (count: number) => `还有 ${formatNumber(count)} 个没有列出，提交时一并提交`,
    filesMaybeUnlisted: '列表不全，提交时暂存的文件一并提交',
    planPush: (target: string) => `推送到 ${target}`,
    planPr: (base: string) => `向 ${base} 开 PR`,
    planUpdate: (number: number) => `更新 PR #${formatNumber(number)}`,
    showFiles: '查看文件',
    hideFiles: '收起文件',
    stagedFiles: '要提交的文件',
    /** Why 交付 cannot be pressed now, as its tooltip. */
    whyOffline: '电脑不在线，连上后再交付',
    whyBusy: '另一个 Git 操作还在进行',
    whyUnknown: '上一步结果未知，先重试或放弃',
    whyReading: '正在读取仓库状态',
    whyMessage: '先写提交信息',
    whyTitle: '先写 PR 标题',
    whyNothing: '没有要提交或推送的内容',
  },
  {
    delivery: 'Delivery',
    commitMessage: 'Commit message',
    prTitle: 'PR title',
    prBody: 'PR description',
    expand: 'Expand',
    collapse: 'Collapse',
    deliver: 'Deliver',
    delivering: 'Delivering…',
    committing: 'Committing…',
    pushing: 'Pushing…',
    creating: 'Creating PR…',
    unstaged: (count: number) => plural(count, { one: '1 file not staged', other: '{n} files not staged' }),
    stageAll: 'Stage all',
    unread: 'Couldn’t read the repository',
    newer: 'New draft',
    useNewer: 'Use new draft',
    keepMine: 'Keep mine',
    planCommit: (count: number) => `Commit ${plural(count, { one: '1 file', other: '{n} files' })}`,
    planCommitAtLeast: (count: number) => `Commit at least ${plural(count, { one: '1 file', other: '{n} files' })}`,
    filesListed: (count: number) => ` (${formatNumber(count)} listed)`,
    filesUnlisted: (count: number) =>
      plural(count, { one: '1 more file isn’t listed; it’s committed too', other: '{n} more files aren’t listed; they’re committed too' }),
    filesMaybeUnlisted: 'The list is incomplete; every staged file is committed',
    planPush: (target: string) => `push to ${target}`,
    planPr: (base: string) => `open a PR into ${base}`,
    planUpdate: (number: number) => `update PR #${formatNumber(number)}`,
    showFiles: 'Show files',
    hideFiles: 'Hide files',
    stagedFiles: 'Files to commit',
    whyOffline: 'The computer is offline. Deliver once it reconnects',
    whyBusy: 'Another Git operation is still running',
    whyUnknown: 'The last step’s outcome is unknown. Retry or stop waiting first',
    whyReading: 'Reading the repository',
    whyMessage: 'Enter a commit message first',
    whyTitle: 'Enter a PR title first',
    whyNothing: 'Nothing to commit or push',
  },
)

const ACTIVE = new Set(['running', 'waiting-approval'])

const planWords = (step: DeliveryPlanStep): string =>
  step.kind === 'commit'
    ? `${step.atLeast ? COPY.planCommitAtLeast(step.files) : COPY.planCommit(step.files)}${
        step.listed !== undefined ? COPY.filesListed(step.listed) : ''
      }`
    : step.kind === 'push'
      ? COPY.planPush(step.target)
      : step.kind === 'pr'
        ? COPY.planPr(step.base)
        : COPY.planUpdate(step.number)
/** Lines the description shows before 展开. */
const BODY_LINES = 4
const BODY_MAX_LINES = 24
/** A rough line width, so a long paragraph also counts as the lines it wraps to. */
const WRAP_CHARS = 72

const visualLines = (text: string) => text.split('\n').reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / WRAP_CHARS)), 0)

/** Given only when the device may run the target session's delivery routes: it may run, the Host has them, and the session is writable. */
export interface DeliveryAccess {
  canReadFiles: boolean
  offline: boolean
  /** The target session's status: its turn running holds the writes, as in the 交付 tab. */
  status: string
}

/**
 * The Agent's draft on the card of the Code session it dispatched: the commit message and the pull request, editable,
 * and one press that runs the session's existing routes in turn (commit, push, create PR) with the text as it stands
 * then. Without `access` the texts are shown and nothing can be pressed.
 */
export function DeliveryDraft({
  sessionId,
  draft,
  access,
  actions,
  heading = true,
}: {
  sessionId: string
  draft: HandoffDeliveryDraft
  access?: DeliveryAccess | undefined
  /** The card's own buttons, which share the foot with 交付. */
  actions?: ReactNode
  /** False when the card's own title already says 交付. */
  heading?: boolean
}) {
  return access ? (
    <LiveDraft sessionId={sessionId} draft={draft} access={access} actions={actions} heading={heading} />
  ) : (
    <DraftFields draft={draft} locked actions={actions} heading={heading} />
  )
}

function Heading() {
  return (
    <div className="handoff-delivery-head">
      <CommitGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
      <strong>{COPY.delivery}</strong>
    </div>
  )
}

const fromDraft = (draft: HandoffDeliveryDraft) => ({
  base: draft,
  commitMessage: draft.commitMessage,
  prTitle: draft.prTitle,
  prBody: draft.prBody,
  /** A newer draft the person chose not to take. */
  kept: undefined as string | undefined,
})

/**
 * The texts as the person has them, from the draft they were taken from. A newer draft replaces texts nobody edited;
 * edited ones stay, and the newer draft is offered (`newer`) until it is taken or the person keeps theirs.
 */
export function useDraftText(draft: HandoffDeliveryDraft) {
  const [text, setText] = useState(() => fromDraft(draft))
  const edited = text.commitMessage !== text.base.commitMessage || text.prTitle !== text.base.prTitle || text.prBody !== text.base.prBody
  const arrived = draft.hash !== text.base.hash
  if (arrived && !edited) setText(fromDraft(draft))
  const newer = arrived && edited && text.kept !== draft.hash ? draft : undefined
  return {
    commitMessage: text.commitMessage,
    setCommitMessage: (commitMessage: string) => setText(current => ({ ...current, commitMessage })),
    prTitle: text.prTitle,
    setPrTitle: (prTitle: string) => setText(current => ({ ...current, prTitle })),
    prBody: text.prBody,
    setPrBody: (prBody: string) => setText(current => ({ ...current, prBody })),
    newer,
    takeNewer: () => setText(fromDraft(draft)),
    keepMine: () => setText(current => ({ ...current, kept: draft.hash })),
  }
}

type DraftText = ReturnType<typeof useDraftText>

function DraftFields({
  draft,
  text,
  locked,
  lines,
  actions,
  primary,
  heading,
  lead,
  prBound = false,
}: {
  draft: HandoffDeliveryDraft
  text?: DraftText
  locked: boolean
  lines?: ReactNode
  actions?: ReactNode
  primary?: ReactNode
  heading: boolean
  /** Above the fields: the bound pull request, when there is one. */
  lead?: ReactNode
  /** A pull request is bound: the press commits and pushes into it, so its title and description are not asked for. */
  prBound?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const commitMessage = text?.commitMessage ?? draft.commitMessage
  const prTitle = text?.prTitle ?? draft.prTitle
  const prBody = text?.prBody ?? draft.prBody
  const bodyLines = visualLines(prBody)
  const long = bodyLines > BODY_LINES
  return (
    <div className="handoff-delivery" role="group" aria-label={COPY.delivery}>
      {heading && <Heading />}
      {lead}
      <TextAreaField
        label={COPY.commitMessage}
        className="handoff-delivery-message"
        rows={Math.min(Math.max(visualLines(commitMessage), 2), 8)}
        value={commitMessage}
        readOnly={!text}
        disabled={locked && !!text}
        spellCheck={false}
        onChange={event => text?.setCommitMessage(event.target.value)}
      />
      {!prBound && (
        <>
          <TextField
            label={COPY.prTitle}
            value={prTitle}
            maxLength={256}
            readOnly={!text}
            disabled={locked && !!text}
            onChange={event => text?.setPrTitle(event.target.value)}
          />
          <div className="handoff-delivery-body">
            <TextAreaField
              label={COPY.prBody}
              rows={expanded ? Math.min(Math.max(bodyLines, BODY_LINES), BODY_MAX_LINES) : Math.min(Math.max(bodyLines, 2), BODY_LINES)}
              value={prBody}
              readOnly={!text}
              disabled={locked && !!text}
              onChange={event => text?.setPrBody(event.target.value)}
            />
            {long && (
              <Button size="xs" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
                {expanded ? COPY.collapse : COPY.expand}
              </Button>
            )}
          </div>
        </>
      )}
      {lines}
      {(actions || primary) && (
        <div className="handoff-result-actions">
          {actions}
          {primary}
        </div>
      )}
    </div>
  )
}

function HoldLine({ code, action }: { code: string; action?: ReactNode }) {
  const copy = failureCopy(code)
  return (
    <Line
      tone={!copy || copy.tone === 'failed' ? 'red' : copy.tone === 'warn' ? 'amber' : 'muted'}
      icon={!copy || copy.tone === 'failed' ? AlertGlyph : copy.tone === 'warn' ? WarningGlyph : InfoGlyph}
      detail={copy?.detail}
      action={action}>
      {copy?.label ?? COPY.unread}
    </Line>
  )
}

function LiveDraft({
  sessionId,
  draft,
  access,
  actions,
  heading,
}: {
  sessionId: string
  draft: HandoffDeliveryDraft
  access: DeliveryAccess
  actions?: ReactNode
  heading: boolean
}) {
  const { canReadFiles, offline, status } = access
  const text = useDraftText(draft)
  const delivery = useDelivery({ sessionId, status, open: true, offline })
  const state = delivery.read.kind === 'ready' ? delivery.read.state : undefined
  const pull = usePullRequest({
    sessionId,
    enabled: !!state && prAvailable(state),
    open: true,
    offline,
    canReadFiles,
    pushed: delivery.outcome?.kind === 'pushed' ? delivery.outcome.result.sha : undefined,
  })
  /** The step under way, or `start` while the press reads the state before its first write. */
  const [running, setRunning] = useState<DeliveryPress | 'start'>()
  const [held, setHeld] = useState<string>()
  const prState = pull.read.kind === 'ready' ? pull.read.state : undefined
  const pr = prState?.pr

  const turnRunning = ACTIVE.has(status)
  const busy = !!state?.running || delivery.writing !== undefined || delivery.pending.size > 0 || pull.creating
  const unknown = !!delivery.unknown || !!pull.unknown
  const locked = running !== undefined || unknown
  const original = delivery.unknown?.kind === 'commit' ? delivery.unknown.body.message : undefined
  const heldText = unknown
    ? {
        ...text,
        commitMessage: typeof original === 'string' ? original : text.commitMessage,
        prTitle: pull.unknown?.body.title ?? text.prTitle,
        prBody: pull.unknown?.body.body ?? text.prBody,
      }
    : text
  const hold = state ? deliveryHold(state) : undefined
  // The repository could not be read, or this device may not read its files: nothing can be pressed, and this says why.
  const unread = delivery.read.kind === 'denied' ? 'file-scope' : delivery.read.kind === 'failed' ? delivery.read.code : undefined
  const staged = state ? stagedTotal(state) : 0
  const needsMessage = staged > 0
  const plan = state ? deliveryPlan(state, pr, prState?.draft?.base || state.base?.name) : []
  const commitStep = plan.find((step): step is Extract<DeliveryPlanStep, { kind: 'commit' }> => step.kind === 'commit')
  const [showFiles, setShowFiles] = useState(false)
  // The first thing that keeps 交付 from being pressed, said on its tooltip; the lines below say the rest.
  const why = offline
    ? COPY.whyOffline
    : !state
      ? delivery.read.kind === 'loading'
        ? COPY.whyReading
        : (failureCopy(unread ?? '')?.label ?? COPY.unread)
      : turnRunning
        ? failureCopy('git-turn-running')?.label
        : unknown
          ? COPY.whyUnknown
          : busy || running !== undefined
            ? COPY.whyBusy
            : hold
              ? (failureCopy(hold)?.label ?? COPY.unread)
              : needsMessage && !text.commitMessage.trim()
                ? COPY.whyMessage
                : !pr && !text.prTitle.trim()
                  ? COPY.whyTitle
                  : plan.length === 0
                    ? COPY.whyNothing
                    : undefined
  const pressable = why === undefined

  const steps: DeliverySteps = {
    readState: () => delivery.reload(),
    commit: message => {
      setRunning('commit')
      return delivery.writes.commit(message, false)
    },
    push: () => {
      setRunning('push')
      return delivery.writes.push()
    },
    readPr: () => pull.reload(),
    createPr: input => {
      setRunning('pr')
      return pull.create(input)
    },
  }
  const press = async (from: DeliveryPress = 'commit') => {
    setHeld(undefined)
    setRunning('start')
    try {
      const run = await runDelivery(
        { commitMessage: text.commitMessage.trim(), prTitle: text.prTitle.trim(), prBody: text.prBody },
        steps,
        from,
      )
      if (run.kind === 'held') setHeld(run.code)
    } finally {
      setRunning(undefined)
    }
  }
  // A retried write that settled as done goes on with the steps after it, as the press would have.
  const retry = async () => {
    const kind = delivery.unknown?.kind
    const end = await delivery.writes.retry()
    if (end === 'done' && kind && delivery.ownsUnknown) await press(kind === 'commit' ? 'push' : 'pr')
  }

  const prRow = pr && (
    <>
      <div className="handoff-delivery-pr">
        <GitPullRequest size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
        {pr.url.startsWith('https://') ? (
          <a className="handoff-delivery-number" href={pr.url} target="_blank" rel="noopener noreferrer">
            #{pr.number}
          </a>
        ) : (
          <span className="handoff-delivery-number">#{pr.number}</span>
        )}
        <span className="handoff-delivery-title" title={pr.title}>
          <VisibleText text={pr.title} />
        </span>
        <StatusWord tone={pr.state === 'merged' ? 'done' : 'neutral'}>{PR_STATE_WORD[pr.state]}</StatusWord>
      </div>
      {canReadFiles && (pr.state === 'open' || prState?.follow?.enabled) && (
        <PrFollowControl
          key={pr.url}
          sessionId={sessionId}
          number={pr.number}
          value={prState?.follow}
          restriction={prState?.automaticRestriction}
          disabled={offline}
          reload={() => void pull.reload()}
        />
      )}
    </>
  )
  // Delivered: the pull request is there and nothing is left to commit or push into it.
  const work = !!state && (staged > 0 || changedCount(state) > 0 || canPush(state))
  if (pr && !work && !locked && !delivery.failure && !pull.failure)
    return (
      <div className="handoff-delivery" role="group" aria-label={COPY.delivery}>
        {heading && <Heading />}
        {prRow}
        {actions && <div className="handoff-result-actions">{actions}</div>}
      </div>
    )

  const shownHeld =
    held === STATE_UNREAD && delivery.read.kind === 'failed'
      ? delivery.read.code
      : held === PR_UNREAD && pull.read.kind === 'failed'
        ? pull.read.code
        : held
  const failure = delivery.failure
  const lines = (
    <>
      {state && plan.length > 0 && (
        <div className="handoff-delivery-plan">
          <span className="handoff-delivery-steps">{plan.map(planWords).join(' → ')}</span>
          {staged > 0 && (
            <Button size="xs" variant="ghost" aria-expanded={showFiles} onClick={() => setShowFiles(value => !value)}>
              {showFiles ? COPY.hideFiles : COPY.showFiles}
            </Button>
          )}
          {showFiles && staged > 0 && (
            <ul className="handoff-delivery-files" aria-label={COPY.stagedFiles}>
              {state.staged.map(file => (
                <li key={file.path}>
                  <span className="handoff-delivery-file-word">{STATUS_WORD[file.status]}</span>
                  <bdi>
                    <VisibleText text={file.path} />
                  </bdi>
                </li>
              ))}
              {commitStep?.listed !== undefined && (
                <li>
                  <span className="handoff-delivery-file-word">
                    {commitStep.atLeast ? COPY.filesMaybeUnlisted : COPY.filesUnlisted(commitStep.files - commitStep.listed)}
                  </span>
                </li>
              )}
            </ul>
          )}
        </div>
      )}
      {text.newer && (
        <Line
          tone="muted"
          icon={InfoGlyph}
          action={
            <>
              <Button size="xs" variant="ghost" disabled={locked} onClick={text.keepMine}>
                {COPY.keepMine}
              </Button>
              <Button size="xs" variant="outline" disabled={locked} onClick={text.takeNewer}>
                {COPY.useNewer}
              </Button>
            </>
          }>
          {COPY.newer}
        </Line>
      )}
      {hold && hold !== 'git-nothing-staged' ? (
        <HoldLine code={hold} />
      ) : !state && unread ? (
        <HoldLine code={unread} />
      ) : turnRunning ? (
        <HoldLine code="git-turn-running" />
      ) : shownHeld && !failure && !pull.failure ? (
        <HoldLine code={shownHeld} />
      ) : null}
      {state && (!hold || hold === 'git-nothing-staged') && changedCount(state) > 0 && (
        <Line
          tone="muted"
          icon={InfoGlyph}
          action={
            <Button
              size="xs"
              variant="outline"
              loading={delivery.pending.size > 0}
              disabled={offline || turnRunning || busy || locked}
              onClick={() => delivery.writes.stage(stageAllPaths(state))}>
              {COPY.stageAll}
            </Button>
          }>
          {COPY.unstaged(changedCount(state))}
        </Line>
      )}
      {delivery.unknown && (
        <UnknownLine
          unknown={delivery.unknown}
          busy={delivery.writing === delivery.unknown.kind}
          disabled={offline || (busy && delivery.writing !== delivery.unknown.kind)}
          onRetry={() => void retry()}
          onAbandon={delivery.writes.abandon}
        />
      )}
      {pull.unknown && (
        <PrUnknownLine creating={pull.creating} disabled={offline || busy} onRetry={() => void pull.retry()} onAbandon={pull.abandon} />
      )}
      {failure?.code === 'git-hook-failed' ? (
        <HookCard failure={failure} />
      ) : failure && !(failure.code === 'git-turn-running' && turnRunning) ? (
        <FailureLine failure={failure} state={state} />
      ) : null}
      {pull.failure && <PrFailureLine failure={pull.failure} />}
    </>
  )
  const primary = (
    <Button
      size="xs"
      variant="primary"
      loading={running !== undefined}
      loadingLabel={
        running === 'commit' ? COPY.committing : running === 'push' ? COPY.pushing : running === 'pr' ? COPY.creating : COPY.delivering
      }
      disabled={!pressable}
      tooltip={running === undefined ? why : undefined}
      onClick={() => void press()}>
      {COPY.deliver}
    </Button>
  )
  return (
    <DraftFields
      draft={draft}
      text={heldText}
      locked={locked}
      lines={lines}
      actions={actions}
      primary={primary}
      heading={heading}
      lead={prRow}
      prBound={!!pr}
    />
  )
}
