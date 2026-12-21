import { CircleHelp, MessageSquarePlus } from 'lucide-react'
import type { GitDeliveryState } from '@latch-code/protocol'
import { AlertGlyph, Button, CopyButton, ICON_STROKE, InfoGlyph, WarningGlyph } from '@latch-code/ui'
import { TerminalFillButton } from '../../components/TerminalFillButton.tsx'
import { defineCopy, formatNumber } from '../../core/i18n.ts'
import { failureCopy, hookExcerpt, PULL_COMMAND, repoConfigReason } from './model.ts'
import { Line, Output } from './parts.tsx'
import type { DeliveryFailure, UnknownWrite } from './useDelivery.ts'

const COPY = defineCopy(
  {
    exitCode: (code: number) => `退出码 ${formatNumber(code)}`,
    unknownCommit: '提交结果未知 · 可能已提交，重试会先核对，不会重复',
    unknownPush: '推送结果未知 · 可能已推送，重试会先核对，不会重复',
    unknownDetail: (kind: 'commit' | 'push') => {
      const fresh = kind === 'commit' ? '新的提交只提交那时暂存的文件。' : '新的推送照常推送当前分支，从不强制。'
      return `没有收到答复。放弃只在这个页面上放下它，电脑上的记录仍是结果未知，之后可以发起新的请求。${fresh}`
    },
    pushHook: '推送前的钩子没通过',
    commitHook: '提交钩子没通过',
    exit: (code: number) => ` · 退出码 ${formatNumber(code)}`,
    hookOutput: '钩子输出',
    notPushed: '没有推送',
    notCommitted: '没有生成提交，暂存保持不变',
    chat: '加入对话',
    remoteRejected: '远端钩子拒绝了推送',
    remoteOutput: '远端输出',
    commitFailed: '提交失败',
    gitOutput: 'Git 输出',
    labelExit: (value1: string, code: number) => `${value1} · 退出码 ${formatNumber(code)}`,
    copyPull: '复制拉取命令',
    checking: '核对中…',
    retrySame: '重试同一请求',
    abandon: '放弃这次结果',
  },
  {
    exitCode: (code: number) => `Exit code ${formatNumber(code)}`,
    unknownCommit: 'Commit outcome unknown · It may be done; retrying checks first and never repeats it',
    unknownPush: 'Push outcome unknown · It may be done; retrying checks first and never repeats it',
    unknownDetail: (kind: 'commit' | 'push') => {
      const fresh =
        kind === 'commit' ? 'A new commit includes the files staged then.' : 'A new push sends the current branch, without forcing.'
      return `No reply arrived. Stopping the wait dismisses the outcome on this page only; the computer still records it as unknown, and a new request can be made. ${fresh}`
    },
    pushHook: 'Pre-push hook failed',
    commitHook: 'Commit hook failed',
    exit: (code: number) => ` · Exit code ${formatNumber(code)}`,
    hookOutput: 'Hook output',
    notPushed: 'Nothing was pushed',
    notCommitted: 'No commit was created. Staging is unchanged.',
    chat: 'Add to chat',
    remoteRejected: 'Remote hook rejected the push',
    remoteOutput: 'Remote output',
    commitFailed: 'Commit failed',
    gitOutput: 'Git output',
    labelExit: (value1: string, code: number) => `${value1} · Exit code ${formatNumber(code)}`,
    copyPull: 'Copy pull command',
    checking: 'Checking…',
    retrySame: 'Retry same request',
    abandon: 'Stop waiting for this outcome',
  },
)

/** A hook that refused: its name, exit code and the end of its output, which can go into the draft. */
export function HookCard({ failure, onCompose }: { failure: DeliveryFailure; onCompose?: ((text: string) => void) | undefined }) {
  const push = failure.kind === 'push'
  const title = push ? COPY.pushHook : COPY.commitHook
  return (
    <section className="delivery-card" data-tone="red" aria-label={title}>
      <header className="delivery-card-head">
        <AlertGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
        <strong>{title}</strong>
        <span className="delivery-card-meta">
          {failure.hook ?? (push ? 'pre-push' : 'pre-commit')}
          {failure.exitCode !== undefined && COPY.exit(failure.exitCode)}
        </span>
      </header>
      {failure.tail ? <Output text={failure.tail} label={COPY.hookOutput} /> : null}
      <div className="delivery-card-foot">
        <span className="delivery-card-note">{push ? COPY.notPushed : COPY.notCommitted}</span>
        {onCompose && (
          <Button
            size="xs"
            variant="outline"
            icon={MessageSquarePlus}
            onClick={() => {
              onCompose(hookExcerpt({ ...failure, push }))
            }}>
            {COPY.chat}
          </Button>
        )}
      </div>
    </section>
  )
}

export function FailureLine({ failure, state }: { failure: DeliveryFailure; state?: GitDeliveryState | undefined }) {
  const copy = failureCopy(failure.code, state?.gitOperation)
  if (failure.code === 'git-push-remote-rejected')
    return (
      <section className="delivery-card" data-tone="red" aria-label={COPY.remoteRejected}>
        <header className="delivery-card-head">
          <AlertGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          <strong>{COPY.remoteRejected}</strong>
        </header>
        {failure.remoteLines?.length ? <Output text={failure.remoteLines.join('\n')} label={COPY.remoteOutput} /> : null}
      </section>
    )
  if (failure.code === 'git-commit-failed' && failure.tail)
    return (
      <section className="delivery-card" data-tone="red" aria-label={COPY.commitFailed}>
        <header className="delivery-card-head">
          <AlertGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          <strong>{COPY.commitFailed}</strong>
          {failure.exitCode !== undefined && <span className="delivery-card-meta">{COPY.exitCode(failure.exitCode)}</span>}
        </header>
        <Output text={failure.tail} label={COPY.gitOutput} />
        <div className="delivery-card-foot">
          <span className="delivery-card-note">{COPY.notCommitted}</span>
        </div>
      </section>
    )
  if (!copy)
    return (
      <Line tone="red" icon={AlertGlyph}>
        {failure.text}
      </Line>
    )
  const label =
    failure.code === 'git-push-failed' && failure.exitCode !== undefined
      ? COPY.labelExit(copy.label, failure.exitCode)
      : failure.code === 'git-repo-config' && failure.repoKind
        ? repoConfigReason(failure.repoKind)
        : copy.label
  return (
    <Line
      tone={copy.tone === 'failed' ? 'red' : copy.tone === 'warn' ? 'amber' : 'muted'}
      icon={copy.tone === 'failed' ? AlertGlyph : copy.tone === 'warn' ? WarningGlyph : InfoGlyph}
      detail={copy.detail}
      {...(failure.code === 'git-push-non-fast-forward'
        ? {
            // The next step, as a command to copy or type into this session's terminal; Latch itself never fetches.
            action: (
              <span className="delivery-command">
                <code>{PULL_COMMAND}</code>
                <CopyButton text={PULL_COMMAND} label={COPY.copyPull} size="xs" />
                <TerminalFillButton command={PULL_COMMAND} />
              </span>
            ),
          }
        : {})}>
      {label}
    </Line>
  )
}

export function UnknownLine({
  unknown,
  busy,
  disabled,
  onRetry,
  onAbandon,
}: {
  unknown: UnknownWrite
  busy: boolean
  disabled: boolean
  onRetry: () => void
  onAbandon: () => void
}) {
  return (
    <Line
      locked
      tone="muted"
      icon={CircleHelp}
      detail={COPY.unknownDetail(unknown.kind)}
      action={
        <>
          <Button size="xs" variant="outline" loading={busy} loadingLabel={COPY.checking} disabled={disabled} onClick={onRetry}>
            {COPY.retrySame}
          </Button>
          <Button size="xs" variant="ghost" disabled={busy} onClick={onAbandon}>
            {COPY.abandon}
          </Button>
        </>
      }>
      {unknown.kind === 'commit' ? COPY.unknownCommit : COPY.unknownPush}
    </Line>
  )
}
