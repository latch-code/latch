import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FolderGit2 } from 'lucide-react'
import type { HarnessInfo, OutputsCleanupPreview, TaskSummary, WorktreeBundleInventory } from '@latch-code/protocol'
import { Badge, Button, Checkbox, Icon, InlineNotice, Modal, ModalHeader, Skeleton } from '@latch-code/ui'
import { useViewport } from '../breakpoints.ts'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { isMissingTask } from '../core/useHarness.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { DELETION_COPY, originalDeletion, sessionDeletionMessage } from '../deletionCopy.ts'
import { formatSize } from '../format.ts'
import { SHELL_COPY } from '../shell/copy.ts'
import { VisiblePath, VisibleText } from './VisibleText.tsx'
import { worktreeTierBadge } from './RemoveWorktreeDialog.tsx'

const COPY = defineCopy(
  {
    delete: '删除',
    deleteAndClean: '删除并清理',
    cancel: '取消',
    loading: '正在检查临时产物…',
    readFailed: '暂时无法检查临时产物。仍可只删除会话。',
    retryPreview: '重新检查',
    choose: (count: number, size: string) => `同时清理临时产物（${formatNumber(count)} 个文件 · ${size}）`,
    scope: '仅清理这个会话记录为新增、被 .gitignore 忽略且内容未变的文件。',
    skipped: (count: number) => `保留 ${formatNumber(count)} 个已修改或无法校验的临时产物。`,
    paths: '查看文件路径',
    more: (count: number) => `查看更多路径（剩余 ${formatNumber(count)} 个）`,
    stale: '临时产物已变化。请重新核对，如需清理请再次勾选。',
    partial: (count: number) => `已清理 ${formatNumber(count)} 个临时产物，会话已保留。请核对剩余文件，如需继续清理请再次勾选。`,
    empty: '没有可清理的临时产物。',
    unknown: '尚未确认删除结果。重试会发送同一次删除请求。',
    cleaned: (count: number) => `已清理 ${formatNumber(count)} 个临时产物。可重试删除会话。`,
    retry: '重试删除',
    abandon: '放弃重试',
    permissionChanged: '设备权限已变化，无法核对这次删除。',
    wtLoading: '正在检查会话工作树…',
    wtHeading: (count: number) => (count > 1 ? `会话工作树处置（${formatNumber(count)} 个仓库）` : '会话工作树处置'),
    wtClean: '同时释放空白/已合并工作树（推荐）',
    wtCleanDesc: (clean: number, kept: number) =>
      kept > 0
        ? `释放 ${formatNumber(clean)} 个无改动/已合并工作树，其余 ${formatNumber(kept)} 个保留在项目残留中。`
        : `释放 ${formatNumber(clean)} 个无改动/已合并工作树，不留磁盘残留。`,
    wtKeep: '保留工作树',
    wtKeepDesc: '仅删除会话记录，工作树移至项目残留项，后续可沿用或移除。',
    wtSelected: '自主选择释放项',
    wtSelectedDesc: '按仓库勾选要释放的工作树，或确认丢弃未提交改动。',
    wtConfirmDirty: (files: number, ignored: number) =>
      files && ignored
        ? `确认丢弃 ${formatNumber(files)} 个未提交与 ${formatNumber(ignored)} 个被忽略文件`
        : files
          ? `确认丢弃 ${formatNumber(files)} 个未提交文件`
          : `确认丢弃 ${formatNumber(ignored)} 个被忽略文件`,
    wtDeleteBranch: '删已合并/空白分支',
  },
  {
    delete: 'Delete',
    deleteAndClean: 'Delete and clean up',
    cancel: 'Cancel',
    loading: 'Checking temporary outputs…',
    readFailed: 'Temporary outputs could not be checked. You can still delete just the session.',
    retryPreview: 'Check again',
    choose: (count: number, size: string) =>
      `Also clean up temporary outputs (${plural(count, { one: '{n} file', other: '{n} files' })} · ${size})`,
    scope: 'Only unchanged files recorded as new in this session and ignored by .gitignore will be removed.',
    skipped: (count: number) =>
      `Keeping ${plural(count, { one: '{n} modified or unverifiable temporary file', other: '{n} modified or unverifiable temporary files' })}.`,
    paths: 'View file paths',
    more: (count: number) => `Show more paths (${formatNumber(count)} remaining)`,
    stale: 'Temporary outputs have changed. Review the updated list and select cleanup again if needed.',
    partial: (count: number) =>
      `Cleaned up ${plural(count, { one: '{n} temporary file', other: '{n} temporary files' })}. The session was kept. Review the remaining files and select cleanup again if needed.`,
    empty: 'No temporary outputs to clean up.',
    unknown: 'Deletion is unconfirmed. Retrying sends the same request.',
    cleaned: (count: number) =>
      `Cleaned up ${plural(count, { one: '{n} temporary file', other: '{n} temporary files' })}. You can retry deleting the session.`,
    retry: 'Retry deletion',
    abandon: 'Stop retrying',
    permissionChanged: 'Permissions have changed. This deletion can’t be verified.',
    wtLoading: 'Checking session worktrees…',
    wtHeading: (count: number) => (count > 1 ? `Session worktrees (${formatNumber(count)} repos)` : 'Session worktree'),
    wtClean: 'Release clean & merged worktrees (Recommended)',
    wtCleanDesc: (clean: number, kept: number) =>
      kept > 0
        ? `Release ${formatNumber(clean)} clean worktrees and keep ${formatNumber(kept)} dirty/unmerged ones as leftovers.`
        : `Release ${formatNumber(clean)} clean worktrees without leaving leftovers.`,
    wtKeep: 'Keep worktrees',
    wtKeepDesc: 'Delete the session only; worktrees remain in project leftovers for reuse or manual cleanup.',
    wtSelected: 'Choose manually',
    wtSelectedDesc: 'Pick exact repositories to release or discard.',
    wtConfirmDirty: (files: number, ignored: number) =>
      files && ignored
        ? `Discard ${formatNumber(files)} uncommitted & ${formatNumber(ignored)} ignored files`
        : files
          ? `Discard ${formatNumber(files)} uncommitted files`
          : `Discard ${formatNumber(ignored)} ignored files`,
    wtDeleteBranch: 'Delete merged branch',
  },
)

function TemporaryOutputPaths({
  path,
  preview,
  disabled,
  onStale,
}: {
  path: string
  preview: OutputsCleanupPreview
  disabled: boolean
  onStale: () => void
}) {
  const api = useApi()
  const [files, setFiles] = useState(preview.removes)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const details = useRef<HTMLDetailsElement>(null)
  useLasting(() => () => request.current?.abort(), [])

  const more = async () => {
    if (request.current || !details.current?.open || disabled) return
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setError('')
    try {
      const page = await api<OutputsCleanupPreview>(`${path}/outputs/cleanup/preview`, {
        method: 'POST',
        body: { scope: 'temporary', offset: files.length, confirm: preview.planHash },
        signal: controller.signal,
        timeoutMs: 60_000,
      })
      if (controller.signal.aborted || !details.current?.open) return
      if (page.planHash !== preview.planHash) onStale()
      else setFiles(previous => [...previous, ...page.removes])
    } catch (cause) {
      if (controller.signal.aborted || !details.current?.open) return
      if (cause instanceof ApiError && cause.code === 'change-confirm-stale') onStale()
      else setError(errorMessage(cause))
    } finally {
      if (request.current === controller && !controller.signal.aborted) {
        request.current = null
        setLoading(false)
      }
    }
  }

  return (
    <details
      ref={details}
      className="session-delete-paths"
      onToggle={event => {
        if (event.currentTarget.open) return
        request.current?.abort()
        request.current = null
        setLoading(false)
        setError('')
      }}>
      <summary>{COPY.paths}</summary>
      <ul className="outputs-confirm-paths">
        {files.map(file => (
          <li key={`${file.root}\n${file.path}`}>
            <span className="outputs-confirm-more">{file.root} / </span>
            <span>
              <VisiblePath path={file.path} />
            </span>
          </li>
        ))}
      </ul>
      {files.length < preview.remove && (
        <Button
          size="sm"
          variant="ghost"
          loading={loading}
          disabled={disabled || loading}
          onClick={() => {
            void more()
          }}>
          {COPY.more(preview.remove - files.length)}
        </Button>
      )}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </details>
  )
}

type DeleteChoice = {
  authority: string
  original: boolean
  temporaryOutputs?: { confirm: string; requestId: string }
  worktree?: {
    mode: 'keep' | 'clean' | 'selected'
    requestId: string
    slots?: Array<{ folderId: string; discard?: number; digest?: string; deleteBranch?: boolean }>
  }
}

export function DeleteSessionDialog({
  task,
  harnesses,
  canCheckOutputs,
  defaultClean = true,
  authority,
  missingFromCompleteList,
  onClose,
  onDeleted,
}: {
  task: TaskSummary
  harnesses: readonly HarnessInfo[]
  canCheckOutputs: boolean
  defaultClean?: boolean
  authority: string
  missingFromCompleteList: boolean
  onClose: () => void
  onDeleted: () => Promise<void>
}) {
  const api = useApi()
  const path = `tasks/${encodeURIComponent(task.id)}`
  const phone = useViewport() === 'phone'
  const original = originalDeletion(task, harnesses)
  const hasActiveWorktree = Boolean((task.worktree && !task.worktree.removed) || task.worktrees?.some(slot => !slot.removed))
  const [deleteOriginal, setDeleteOriginal] = useState(false)
  const [cleanup, setCleanup] = useState(false)
  const [read, setRead] = useState<OutputsCleanupPreview | 'failed' | null>(null)
  const [wtBundle, setWtBundle] = useState<WorktreeBundleInventory | null>(null)
  const [wtLoading, setWtLoading] = useState(hasActiveWorktree && canCheckOutputs)
  const [wtMode, setWtMode] = useState<'clean' | 'keep' | 'selected'>(defaultClean ? 'clean' : 'keep')
  const [wtSelected, setWtSelected] = useState<Set<string>>(() => new Set())
  const [wtDiscard, setWtDiscard] = useState<Set<string>>(() => new Set())
  const [wtDeleteBranch, setWtDeleteBranch] = useState<Set<string>>(() => new Set())
  const [round, setRound] = useState(0)
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)
  const [pending, setPending] = useState<DeleteChoice>()
  const [cleaned, setCleaned] = useState<number>()
  const [error, setError] = useState('')
  const deletionEvidence = useRef<{ authority: string; missingFromCompleteList: boolean } | null>(null)
  useLayoutEffect(() => {
    deletionEvidence.current = { authority, missingFromCompleteList }
    return () => {
      deletionEvidence.current = null
    }
  }, [authority, missingFromCompleteList])
  const permissionChanged = pending !== undefined && pending.authority !== authority
  const preview = canCheckOutputs && typeof read === 'object' ? read : null
  useEffect(() => {
    setRead(null)
    setCleanup(false)
    if (!canCheckOutputs) return
    const controller = new AbortController()
    void api<OutputsCleanupPreview>(`${path}/outputs/cleanup/preview`, {
      method: 'POST',
      body: { scope: 'temporary' },
      signal: controller.signal,
      timeoutMs: 60_000,
    }).then(
      result => {
        if (!controller.signal.aborted) setRead(result)
      },
      () => {
        if (!controller.signal.aborted) setRead('failed')
      },
    )
    return () => controller.abort()
  }, [authority, canCheckOutputs, path, round, api])

  useEffect(() => {
    if (!hasActiveWorktree || !canCheckOutputs) {
      setWtBundle(null)
      setWtLoading(false)
      return
    }
    const controller = new AbortController()
    setWtLoading(true)
    void api<WorktreeBundleInventory>(`${path}/worktrees`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return
        setWtBundle(result)
        const initSel = new Set<string>()
        const initBranches = new Set<string>()
        for (const slot of result.slots) {
          if (slot.removed || !slot.inventory || slot.inventory.busy) continue
          if (slot.inventory.tier === 'pristine' || slot.inventory.tier === 'merged-clean') {
            initSel.add(slot.folderId)
          }
          if (slot.inventory.ownBranch && slot.inventory.merged !== undefined) initBranches.add(slot.folderId)
        }
        setWtSelected(initSel)
        setWtDeleteBranch(initBranches)
        setWtDiscard(new Set())
        const cleanCount = result.summary.pristine + result.summary.mergedClean
        setWtMode(cleanCount > 0 ? 'clean' : 'keep')
      })
      .catch(() => {
        if (!controller.signal.aborted) setWtBundle(null)
      })
      .finally(() => {
        if (!controller.signal.aborted) setWtLoading(false)
      })
    return () => controller.abort()
  }, [hasActiveWorktree, canCheckOutputs, path, api])

  const wtCleanCount = (wtBundle?.summary.pristine ?? 0) + (wtBundle?.summary.mergedClean ?? 0)
  const wtKeptOnClean = Math.max(0, (wtBundle?.summary.active ?? 0) - wtCleanCount)
  const wtSelectedReady = useMemo(() => {
    if (!wtBundle || wtMode !== 'selected') return true
    for (const slot of wtBundle.slots) {
      if (!wtSelected.has(slot.folderId)) continue
      const inv = slot.inventory
      if (!inv || inv.busy || inv.tier === 'blocked') return false
      const effIgnored = Math.max(0, inv.ignored - (inv.includeIgnored ?? 0))
      if ((inv.files > 0 || effIgnored > 0) && !wtDiscard.has(slot.folderId)) return false
    }
    return true
  }, [wtBundle, wtMode, wtSelected, wtDiscard])

  const refreshPreview = (message: string) => {
    setCleanup(false)
    setRead(null)
    setRound(previous => previous + 1)
    setError(message)
  }

  const remove = async () => {
    if (sending.current || permissionChanged || !wtSelectedReady) return
    const worktreeChoice: DeleteChoice['worktree'] =
      wtBundle && wtBundle.summary.active > 0 && wtMode !== 'keep'
        ? {
            mode: wtMode,
            requestId: newRequestId(),
            ...(wtMode === 'selected'
              ? {
                  slots: wtBundle.slots
                    .filter(slot => wtSelected.has(slot.folderId) && slot.inventory && !slot.removed)
                    .map(slot => {
                      const inv = slot.inventory!
                      const totalDiscard = inv.files + inv.ignored
                      return {
                        folderId: slot.folderId,
                        ...(totalDiscard > 0 ? { discard: totalDiscard, digest: inv.digest } : {}),
                        deleteBranch: Boolean(inv.ownBranch && inv.merged !== undefined && wtDeleteBranch.has(slot.folderId)),
                      }
                    }),
                }
              : {}),
          }
        : undefined
    const choice = pending ?? {
      authority,
      original: Boolean(original && deleteOriginal),
      ...(cleaned === undefined && cleanup && preview?.remove
        ? { temporaryOutputs: { confirm: preview.planHash, requestId: newRequestId() } }
        : {}),
      ...(worktreeChoice ? { worktree: worktreeChoice } : {}),
    }
    sending.current = true
    setBusy(true)
    setError('')
    try {
      const body =
        choice.temporaryOutputs || choice.worktree
          ? {
              ...(choice.temporaryOutputs ? { temporaryOutputs: choice.temporaryOutputs } : {}),
              ...(choice.worktree ? { worktree: choice.worktree } : {}),
            }
          : undefined
      await api(`${path}${choice.original ? '?original=1' : ''}`, {
        method: 'DELETE',
        ...(body ? { body, timeoutMs: 60_000 } : {}),
      }).catch(cause => {
        const evidence = deletionEvidence.current
        // A filtered or incomplete session list cannot settle a lost delete response.
        if (!(pending && isMissingTask(cause) && evidence?.authority === choice.authority && evidence.missingFromCompleteList)) throw cause
      })
    } catch (cause) {
      const removed = cause instanceof ApiError ? cause.details.temporaryOutputsRemoved : undefined
      if (typeof removed === 'number') {
        setCleaned(removed)
        setCleanup(false)
      }
      const partial = cause instanceof ApiError ? cause.details.temporaryOutputsPartiallyRemoved : undefined
      if (
        choice.temporaryOutputs
        && (typeof partial === 'number' || (cause instanceof ApiError && cause.code === 'change-confirm-stale' && removed === undefined))
      ) {
        setPending(undefined)
        refreshPreview(typeof partial === 'number' ? COPY.partial(partial) : COPY.stale)
      } else {
        const unknown =
          isUncertain(cause)
          || (pending !== undefined && (isMissingTask(cause) || (cause instanceof ApiError && cause.code === 'request-in-progress')))
        setPending(unknown ? (removed === undefined ? choice : { authority: choice.authority, original: choice.original }) : undefined)
        setError(errorMessage(cause))
      }
      return
    } finally {
      sending.current = false
      setBusy(false)
    }
    if (deletionEvidence.current) {
      onClose()
      await onDeleted()
    }
  }

  const locked = busy || pending !== undefined
  return (
    <Modal
      label={SHELL_COPY.deleteSession}
      variant={phone ? 'sheet' : 'dialog'}
      className="confirm-dialog"
      dismissible={!locked}
      onClose={onClose}>
      <ModalHeader title={SHELL_COPY.deleteSession} {...(!locked ? { onClose } : {})} />
      <div className="ui-modal-body">
        <p className="ui-confirm-message">
          {sessionDeletionMessage([task], harnesses, task.title || SHELL_COPY.untitled, Boolean(preview?.remove) || cleaned !== undefined)}
        </p>
        <div className="outputs-confirm-extra">
          {original && (
            <Checkbox
              checked={deleteOriginal}
              disabled={locked}
              onChange={event => setDeleteOriginal(event.currentTarget.checked)}
              label={original}
              description={DELETION_COPY.originalDetail}
            />
          )}
          {canCheckOutputs && cleaned === undefined && (
            <>
              {read === null && (
                <p className="outputs-confirm-note" role="status">
                  {COPY.loading}
                </p>
              )}
              {read === 'failed' && (
                <InlineNotice tone="warn">
                  {COPY.readFailed}{' '}
                  <Button size="xs" variant="ghost" disabled={locked} onClick={() => setRound(previous => previous + 1)}>
                    {COPY.retryPreview}
                  </Button>
                </InlineNotice>
              )}
              {preview && preview.remove > 0 && (
                <>
                  <Checkbox
                    checked={cleanup}
                    disabled={locked}
                    onChange={event => {
                      setCleanup(event.currentTarget.checked)
                      if (event.currentTarget.checked && error === COPY.stale) setError('')
                    }}
                    label={COPY.choose(preview.remove, formatSize(preview.bytes))}
                    description={COPY.scope}
                  />
                  <TemporaryOutputPaths
                    key={JSON.stringify([authority, path, preview.planHash, locked])}
                    path={path}
                    preview={preview}
                    disabled={locked}
                    onStale={() => refreshPreview(COPY.stale)}
                  />
                </>
              )}
              {preview?.remove === 0 && <p className="outputs-confirm-note">{COPY.empty}</p>}
              {preview && preview.skipped > 0 && <p className="outputs-confirm-note">{COPY.skipped(preview.skipped)}</p>}
            </>
          )}
          {hasActiveWorktree && canCheckOutputs && (
            <div className="worktree-delete-section">
              {wtLoading ? (
                <div className="worktree-loading-skeleton">
                  <p className="outputs-confirm-note">{COPY.wtLoading}</p>
                  <Skeleton width="72%" height={14} />
                </div>
              ) : wtBundle && wtBundle.summary.active > 0 ? (
                <>
                  <span className="worktree-delete-heading">{COPY.wtHeading(wtBundle.summary.active)}</span>
                  <div className="worktree-choice-group" role="radiogroup" aria-label={COPY.wtHeading(wtBundle.summary.active)}>
                    {wtCleanCount > 0 && (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={wtMode === 'clean'}
                        disabled={locked}
                        className="worktree-choice-card"
                        onClick={() => setWtMode('clean')}>
                        <strong>{COPY.wtClean}</strong>
                        <span>{COPY.wtCleanDesc(wtCleanCount, wtKeptOnClean)}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      role="radio"
                      aria-checked={wtMode === 'keep'}
                      disabled={locked}
                      className="worktree-choice-card"
                      onClick={() => setWtMode('keep')}>
                      <strong>{COPY.wtKeep}</strong>
                      <span>{COPY.wtKeepDesc}</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={wtMode === 'selected'}
                      disabled={locked}
                      className="worktree-choice-card"
                      onClick={() => setWtMode('selected')}>
                      <strong>{COPY.wtSelected}</strong>
                      <span>{COPY.wtSelectedDesc}</span>
                    </button>
                  </div>
                  {wtMode === 'selected' && (
                    <div className="worktree-bundle-list">
                      {wtBundle.slots
                        .filter(slot => !slot.removed && slot.inventory)
                        .map(slot => {
                          const inv = slot.inventory!
                          const picked = wtSelected.has(slot.folderId)
                          const blocked = Boolean(inv.busy || inv.tier === 'blocked')
                          const badge = worktreeTierBadge(inv.tier)
                          const effIgnored = Math.max(0, inv.ignored - (inv.includeIgnored ?? 0))
                          return (
                            <div
                              key={slot.folderId}
                              className="worktree-bundle-card"
                              data-selected={picked ? '' : undefined}
                              data-blocked={blocked ? '' : undefined}>
                              <div className="worktree-bundle-card-head">
                                <Checkbox
                                  checked={picked}
                                  disabled={locked || blocked}
                                  onChange={() => {
                                    setWtSelected(prev => {
                                      const next = new Set(prev)
                                      if (next.has(slot.folderId)) next.delete(slot.folderId)
                                      else next.add(slot.folderId)
                                      return next
                                    })
                                  }}
                                  label={
                                    <span className="worktree-bundle-card-title">
                                      <Icon icon={FolderGit2} size={14} />
                                      <VisibleText text={slot.folderName} />
                                    </span>
                                  }
                                />
                                <Badge tone={badge.tone}>{badge.label}</Badge>
                              </div>
                              {picked && !blocked && (
                                <div className="worktree-bundle-card-options">
                                  {inv.ownBranch && inv.merged !== undefined && (
                                    <Checkbox
                                      checked={wtDeleteBranch.has(slot.folderId)}
                                      disabled={locked}
                                      onChange={() => {
                                        setWtDeleteBranch(prev => {
                                          const next = new Set(prev)
                                          if (next.has(slot.folderId)) next.delete(slot.folderId)
                                          else next.add(slot.folderId)
                                          return next
                                        })
                                      }}
                                      label={COPY.wtDeleteBranch}
                                    />
                                  )}
                                  {(inv.files > 0 || effIgnored > 0) && (
                                    <Checkbox
                                      checked={wtDiscard.has(slot.folderId)}
                                      disabled={locked}
                                      onChange={() => {
                                        setWtDiscard(prev => {
                                          const next = new Set(prev)
                                          if (next.has(slot.folderId)) next.delete(slot.folderId)
                                          else next.add(slot.folderId)
                                          return next
                                        })
                                      }}
                                      label={COPY.wtConfirmDirty(inv.files, effIgnored)}
                                    />
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        })}
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}
          {canCheckOutputs && cleaned !== undefined && <InlineNotice tone="warn">{COPY.cleaned(cleaned)}</InlineNotice>}
          {pending && <InlineNotice tone="warn">{permissionChanged ? COPY.permissionChanged : COPY.unknown}</InlineNotice>}
          {error && <InlineNotice tone="error">{error}</InlineNotice>}
        </div>
      </div>
      <footer className="ui-modal-footer">
        <Button size="md" disabled={busy} onClick={onClose}>
          {pending ? COPY.abandon : COPY.cancel}
        </Button>
        <Button
          size="md"
          variant="destroy"
          disabled={busy || permissionChanged || !wtSelectedReady}
          loading={busy}
          onClick={() => {
            void remove()
          }}>
          {pending || cleaned !== undefined
            ? COPY.retry
            : (cleanup && preview)
                || (wtBundle
                  && wtBundle.summary.active > 0
                  && wtMode !== 'keep'
                  && (wtMode === 'clean' ? wtCleanCount > 0 : wtSelected.size > 0))
              ? COPY.deleteAndClean
              : COPY.delete}
        </Button>
      </footer>
    </Modal>
  )
}
