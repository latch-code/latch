import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FolderGit2 } from 'lucide-react'
import type {
  HarnessInfo,
  OutputsCleanupPreview,
  TaskSummary,
  WorktreeBatchRemovalResult,
  WorktreeBundleInventory,
  WorktreeInventory,
} from '@latch-code/protocol'
import { Badge, Button, Checkbox, Icon, InlineNotice, Modal, ModalHeader, Skeleton, Spinner, StatusWord } from '@latch-code/ui'
import { useViewport } from '../breakpoints.ts'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { isMissingTask } from '../core/useHarness.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { DELETION_COPY, originalDeletion, sessionDeletionMessage } from '../deletionCopy.ts'
import { formatSize } from '../format.ts'
import { SHELL_COPY } from '../shell/copy.ts'
import { escapeHiddenCharacters, VisiblePath, VisibleText } from './VisibleText.tsx'
import { effectiveIgnored, IgnoredWorktreeFiles, slotClean, worktreeTierBadge } from './RemoveWorktreeDialog.tsx'

export interface DeleteSessionResult {
  deleted: true
  worktrees?: WorktreeBatchRemovalResult
}

const COPY = defineCopy(
  {
    delete: '删除',
    deleteAndClean: '删除并清理',
    checking: '检查中…',
    deleting: '正在删除…',
    deletingAndCleaning: '正在删除并清理…',
    deletingWorktreesHint: '正在删除会话并释放工作树，请稍候…',
    cancel: '取消',
    loading: '正在检查临时产物…',
    readFailed: '暂时无法检查临时产物。仍可只删除会话。',
    retryPreview: '重新检查',
    choose: (count: number, size: string) => `同时清理临时产物（${formatNumber(count)} 个文件 · ${size}）`,
    scope: '仅清理这个会话记录为新增、被 .gitignore 忽略且内容未变的文件。',
    skipped: (count: number) => `保留 ${formatNumber(count)} 个已修改或无法校验的临时产物。`,
    skippedWithRelease: (count: number) => `单独清理时会跳过 ${formatNumber(count)} 个已修改或无法校验的临时产物。`,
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
    wtStale: '文件或分支已变化，或暂时无法核对。请重新检查并选择要释放的工作树。',
    wtReadFailed: '暂时无法检查会话工作树。仍可只删除会话，工作树会保留在项目残留中。',
    wtHeading: (count: number) => (count > 1 ? `会话工作树处置（${formatNumber(count)} 个仓库）` : '会话工作树处置'),
    wtClean: '同时释放空白/已合并工作树（推荐）',
    wtCleanDesc: (clean: number, kept: number) =>
      kept > 0
        ? `释放 ${formatNumber(clean)} 个无改动/已合并工作树，其余 ${formatNumber(kept)} 个保留在项目残留中。`
        : `释放 ${formatNumber(clean)} 个无改动/已合并工作树，不留磁盘残留。`,
    wtKeep: '保留工作树',
    wtKeepDesc: '工作树移至项目残留项，后续可沿用或移除。',
    wtInclude: (count: number) => `同时释放此工作树，丢弃 ${formatNumber(count)} 个被忽略的文件`,
    wtDropBranch: (branch: string) => `同时删除 Latch 创建的分支 ${branch}`,
    wtIncluded: '释放上方勾选的工作树',
    wtCombined: '释放已勾选和空白/已合并工作树',
    wtTotal: (count: number, kept: number) =>
      kept
        ? `共释放 ${formatNumber(count)} 个工作树，另有 ${formatNumber(kept)} 个保留在项目残留中。`
        : `共释放 ${formatNumber(count)} 个工作树。`,
    wtOverlap: '所选工作树内的文件会随工作树一起删除，包括单独清理时跳过的文件。',
    wtSelected: '自主选择释放项',
    wtSelectedDesc: (multiRepo: boolean) =>
      multiRepo ? '按仓库勾选工作树，单独确认要丢弃的文件。' : '自定义工作树与分支释放选项，确认要丢弃的文件。',
    wtConfirmDirty: (files: number, ignored: number) =>
      files && ignored
        ? `确认丢弃 ${formatNumber(files)} 个未提交与 ${formatNumber(ignored)} 个被忽略文件`
        : files
          ? `确认丢弃 ${formatNumber(files)} 个未提交文件`
          : `确认丢弃 ${formatNumber(ignored)} 个被忽略文件`,
    wtDeleteBranch: '删已合并/空白分支',
    wtFilesCount: (count: number) => `${formatNumber(count)} 个未提交文件`,
    wtIgnoredCount: (count: number) => `${formatNumber(count)} 个被忽略的文件`,
    wtCommitsCount: (count: number) => `${formatNumber(count)} 个未推送提交`,
    wtBusyTurn: '运行中，将保留',
    wtBusyDelivery: '交付进行中，将保留',
    wtBusyTerminal: '有打开的终端，将保留',
    wtBusyGeneric: '占用中，将保留',
    wtBlockedHint: '受安全限制阻断，需在终端处理',
    toastDeleted: '会话已删除',
    toastDeletedReleased: (removed: number, branches: number) =>
      branches > 0
        ? `会话已删除，已释放 ${formatNumber(removed)} 个工作树和 ${formatNumber(branches)} 个分支`
        : `会话已删除，已释放 ${formatNumber(removed)} 个工作树`,
    toastDeletedReleasedAndKept: (removed: number, kept: number) =>
      `会话已删除，已释放 ${formatNumber(removed)} 个工作树，其余 ${formatNumber(kept)} 个保留在项目残留中`,
    toastDeletedPartialFailed: (removed: number, failed: number) =>
      `会话已删除，已释放 ${formatNumber(removed)} 个工作树；另有 ${formatNumber(failed)} 个未能释放，已保留在项目残留中`,
    toastDeletedAllFailed: (failed: number) => `会话已删除，但有 ${formatNumber(failed)} 个工作树未能释放，已保留在项目残留中`,
    toastDeletedKept: '会话已删除，工作树已保留在项目残留中',
  },
  {
    delete: 'Delete',
    deleteAndClean: 'Delete and clean up',
    checking: 'Checking…',
    deleting: 'Deleting…',
    deletingAndCleaning: 'Deleting & cleaning…',
    deletingWorktreesHint: 'Deleting session and releasing worktrees…',
    cancel: 'Cancel',
    loading: 'Checking temporary outputs…',
    readFailed: 'Temporary outputs could not be checked. You can still delete just the session.',
    retryPreview: 'Check again',
    choose: (count: number, size: string) =>
      `Also clean up temporary outputs (${plural(count, { one: '{n} file', other: '{n} files' })} · ${size})`,
    scope: 'Only unchanged files recorded as new in this session and ignored by .gitignore will be removed.',
    skipped: (count: number) =>
      `Keeping ${plural(count, { one: '{n} modified or unverifiable temporary file', other: '{n} modified or unverifiable temporary files' })}.`,
    skippedWithRelease: (count: number) =>
      `Separate cleanup skips ${plural(count, { one: '{n} modified or unverifiable temporary file', other: '{n} modified or unverifiable temporary files' })}.`,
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
    wtStale: 'Files or branches changed or could not be verified. Check again and select the worktrees to release.',
    wtReadFailed: 'Session worktrees could not be checked. You can still delete the session and keep worktrees as leftovers.',
    wtHeading: (count: number) => (count > 1 ? `Session worktrees (${formatNumber(count)} repos)` : 'Session worktree'),
    wtClean: 'Release clean & merged worktrees (Recommended)',
    wtCleanDesc: (clean: number, kept: number) =>
      kept > 0
        ? `Release ${formatNumber(clean)} clean worktrees and keep ${formatNumber(kept)} as leftovers.`
        : `Release ${formatNumber(clean)} clean worktrees without leaving leftovers.`,
    wtKeep: 'Keep worktrees',
    wtKeepDesc: 'Worktrees remain in project leftovers for reuse or manual cleanup.',
    wtInclude: (count: number) =>
      `Also release this worktree and discard ${plural(count, { one: '{n} ignored file', other: '{n} ignored files' })}`,
    wtDropBranch: (branch: string) => `This also deletes the branch ${branch} created by Latch.`,
    wtIncluded: 'Release the worktrees checked above',
    wtCombined: 'Release checked and clean worktrees',
    wtTotal: (count: number, kept: number) =>
      `Release ${plural(count, { one: '{n} worktree', other: '{n} worktrees' })}${kept ? ` and keep ${formatNumber(kept)} as leftovers` : ''}.`,
    wtOverlap: 'Releasing a selected worktree deletes all files inside it, including files skipped by separate cleanup.',
    wtSelected: 'Choose manually',
    wtSelectedDesc: (multiRepo: boolean) =>
      multiRepo ? 'Pick exact repositories to release or discard.' : 'Choose worktree and branch options, or confirm discarding changes.',
    wtConfirmDirty: (files: number, ignored: number) =>
      files && ignored
        ? `Discard ${formatNumber(files)} uncommitted & ${formatNumber(ignored)} ignored files`
        : files
          ? `Discard ${formatNumber(files)} uncommitted files`
          : `Discard ${formatNumber(ignored)} ignored files`,
    wtDeleteBranch: 'Delete merged branch',
    wtFilesCount: (count: number) => plural(count, { one: '{n} uncommitted', other: '{n} uncommitted' }),
    wtIgnoredCount: (count: number) => plural(count, { one: '{n} ignored', other: '{n} ignored' }),
    wtCommitsCount: (count: number) => plural(count, { one: '{n} unpushed commit', other: '{n} unpushed commits' }),
    wtBusyTurn: 'Running — will be kept',
    wtBusyDelivery: 'Delivery in progress — will be kept',
    wtBusyTerminal: 'Open terminal — will be kept',
    wtBusyGeneric: 'Busy — will be kept',
    wtBlockedHint: 'Blocked by safety checks — handle in Terminal',
    toastDeleted: 'Session deleted',
    toastDeletedReleased: (removed: number, branches: number) =>
      branches > 0
        ? `Session deleted · released ${plural(removed, { one: '{n} worktree', other: '{n} worktrees' })} and ${plural(branches, { one: '{n} branch', other: '{n} branches' })}`
        : `Session deleted · released ${plural(removed, { one: '{n} worktree', other: '{n} worktrees' })}`,
    toastDeletedReleasedAndKept: (removed: number, kept: number) =>
      `Session deleted · released ${plural(removed, { one: '{n} worktree', other: '{n} worktrees' })}, kept ${formatNumber(kept)} as leftovers`,
    toastDeletedPartialFailed: (removed: number, failed: number) =>
      `Session deleted · released ${plural(removed, { one: '{n} worktree', other: '{n} worktrees' })}; ${formatNumber(failed)} couldn’t be removed`,
    toastDeletedAllFailed: (failed: number) =>
      `Session deleted, but ${plural(failed, { one: '{n} worktree', other: '{n} worktrees' })} couldn’t be removed`,
    toastDeletedKept: 'Session deleted · worktrees kept as leftovers',
  },
)

/** Formats a concise single toast summarizing a completed session deletion and any worktree disposition. */
export function deleteSessionToast(result?: DeleteSessionResult): { text: string; tone: 'ok' | 'error' } {
  const worktrees = result?.worktrees
  if (!worktrees) return { text: COPY.toastDeleted, tone: 'ok' }
  const failedCount = worktrees.results.filter(slot => !slot.removed && slot.error).length
  const preservedCount = worktrees.results.filter(slot => !slot.removed && !slot.error).length
  if (worktrees.removedCount > 0 && failedCount === 0) {
    return {
      text:
        preservedCount > 0
          ? COPY.toastDeletedReleasedAndKept(worktrees.removedCount, preservedCount)
          : COPY.toastDeletedReleased(worktrees.removedCount, worktrees.branchesDeleted),
      tone: 'ok',
    }
  }
  if (worktrees.removedCount > 0 && failedCount > 0) {
    return { text: COPY.toastDeletedPartialFailed(worktrees.removedCount, failedCount), tone: 'error' }
  }
  if (failedCount > 0) {
    return { text: COPY.toastDeletedAllFailed(failedCount), tone: 'error' }
  }
  if (worktrees.keptCount > 0) {
    return { text: COPY.toastDeletedKept, tone: 'ok' }
  }
  return { text: COPY.toastDeleted, tone: 'ok' }
}

function worktreeBusyReason(busy: WorktreeInventory['busy']): string | undefined {
  switch (busy) {
    case 'turn':
      return COPY.wtBusyTurn
    case 'delivery':
      return COPY.wtBusyDelivery
    case 'terminal':
      return COPY.wtBusyTerminal
    case 'starting':
    case 'removing':
      return COPY.wtBusyGeneric
    default:
      return undefined
  }
}

function worktreeSlotFacts(inv: WorktreeInventory): string {
  const parts: string[] = []
  const effIgnored = effectiveIgnored(inv)
  if (inv.files > 0 || effIgnored > 0) parts.push(COPY.wtFilesCount(inv.files))
  if (effIgnored > 0) parts.push(COPY.wtIgnoredCount(effIgnored))
  const unpushed = inv.upstream !== undefined ? (inv.ahead ?? 0) : (inv.unpushed ?? 0)
  if (unpushed > 0) parts.push(COPY.wtCommitsCount(unpushed))
  return parts.join(' · ')
}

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

type ActiveSubmit = {
  authority: string
  cleaning: boolean
  releasingWorktrees: boolean
}

export function DeleteSessionDialog({
  task,
  harnesses,
  canCheckOutputs,
  canCheckWorktrees = canCheckOutputs,
  defaultClean = true,
  authority,
  missingFromCompleteList,
  onClose,
  onDeletingChange,
  onDeleted,
}: {
  task: TaskSummary
  harnesses: readonly HarnessInfo[]
  canCheckOutputs: boolean
  canCheckWorktrees?: boolean
  defaultClean?: boolean
  authority: string
  missingFromCompleteList: boolean
  onClose: () => void
  onDeletingChange?: (active: boolean) => void
  onDeleted: (result?: DeleteSessionResult) => Promise<void>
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
  const [wtError, setWtError] = useState<'wtReadFailed' | 'wtStale'>()
  const [wtLoading, setWtLoading] = useState(hasActiveWorktree && canCheckWorktrees)
  const [wtMode, setWtMode] = useState<'clean' | 'keep' | 'selected'>(defaultClean ? 'clean' : 'keep')
  const [wtSelected, setWtSelected] = useState<Set<string>>(() => new Set())
  const [wtDiscard, setWtDiscard] = useState<Set<string>>(() => new Set())
  const [wtDeleteBranch, setWtDeleteBranch] = useState<Set<string>>(() => new Set())
  const [round, setRound] = useState(0)
  const [wtRound, setWtRound] = useState(0)
  const [busy, setBusy] = useState(false)
  const [activeSubmit, setActiveSubmit] = useState<ActiveSubmit | null>(null)
  const sending = useRef(false)
  const [pending, setPending] = useState<DeleteChoice>()
  const pendingRef = useRef(pending)
  pendingRef.current = pending
  const [cleaned, setCleaned] = useState<number>()
  const [error, setError] = useState('')
  const outputsAuthorityRef = useRef(authority)
  const wtAuthorityRef = useRef(authority)
  const defaultCleanRef = useRef(defaultClean)
  defaultCleanRef.current = defaultClean
  const wtRadioRefs = useRef<Partial<Record<'clean' | 'keep' | 'selected', HTMLButtonElement | null>>>({})
  const onDeletingChangeRef = useRef(onDeletingChange)
  onDeletingChangeRef.current = onDeletingChange
  useLasting(() => () => onDeletingChangeRef.current?.(false), [])
  const deletionEvidence = useRef<{ authority: string; missingFromCompleteList: boolean } | null>(null)
  useLayoutEffect(() => {
    deletionEvidence.current = { authority, missingFromCompleteList }
    return () => {
      deletionEvidence.current = null
    }
  }, [authority, missingFromCompleteList])
  const permissionChanged = pending !== undefined && pending.authority !== authority
  // Freeze the reviewed preview & worktree UI while our own delete is in flight (or retrying under the same authority)
  // so an SSE task-removed update never collapses the dialog or flips the button mid-deletion.
  // Because `activeSubmit.authority === authority` is checked synchronously during render, any authority change
  // unmounts protected preview/worktree data on the very first frame.
  const freezeInspected =
    activeSubmit !== null && activeSubmit.authority === authority && !permissionChanged && (busy || pending !== undefined)
  const showOutputs = (canCheckOutputs || (freezeInspected && read !== null)) && cleaned === undefined
  const showWorktrees =
    hasActiveWorktree
    && (canCheckWorktrees || freezeInspected)
    && (wtLoading || wtError || (wtBundle !== null && wtBundle.summary.active > 0))
  const preview = (canCheckOutputs || freezeInspected) && typeof read === 'object' ? read : null

  useEffect(() => {
    const authorityChanged = outputsAuthorityRef.current !== authority
    outputsAuthorityRef.current = authority
    if (authorityChanged) {
      // Immediately drop activeSubmit on permission/scope changes.
      setActiveSubmit(null)
    }
    // Keep reviewed preview frozen while our own delete or retry is active under the same authority,
    // even if `canCheckOutputs` flickers on reconnect.
    if (!authorityChanged && (sending.current || pendingRef.current !== undefined)) return
    if (!canCheckOutputs) {
      setRead(null)
      setCleanup(false)
      return
    }
    setRead(null)
    setCleanup(false)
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
    const authorityChanged = wtAuthorityRef.current !== authority
    wtAuthorityRef.current = authority
    if (!hasActiveWorktree) {
      setWtBundle(null)
      setWtError(undefined)
      setWtLoading(false)
      return
    }
    // Keep reviewed worktree choices frozen while our own delete or retry is active under the same authority,
    // even if `canCheckWorktrees` flickers on reconnect.
    if (!authorityChanged && (sending.current || pendingRef.current !== undefined)) return
    if (!canCheckWorktrees) {
      setWtBundle(null)
      setWtError(undefined)
      setWtLoading(false)
      return
    }
    const controller = new AbortController()
    setWtLoading(true)
    setWtError(undefined)
    void api<WorktreeBundleInventory>(`${path}/worktrees?preview=1`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return
        setWtBundle(result)
        setWtError(undefined)
        const initSel = new Set<string>()
        const initBranches = new Set<string>()
        for (const slot of result.slots) {
          if (slot.removed || !slot.inventory || slot.inventory.busy) continue
          if (slotClean(slot.inventory)) {
            initSel.add(slot.folderId)
          }
          if (slot.inventory.ownBranch && slot.inventory.merged !== undefined) initBranches.add(slot.folderId)
        }
        setWtSelected(defaultCleanRef.current ? initSel : new Set())
        setWtDeleteBranch(initBranches)
        setWtDiscard(new Set())
        setWtMode(defaultCleanRef.current && initSel.size > 0 ? 'clean' : 'keep')
      })
      .catch(cause => {
        if (controller.signal.aborted) return
        setWtBundle(null)
        // A borrowed/shared worktree (`sharedFrom`) returns 404 worktree-not-found because this session does not own
        // a removable worktree; render cleanly without showing a permanent error warning.
        setWtError(cause instanceof ApiError && cause.status === 404 ? undefined : 'wtReadFailed')
      })
      .finally(() => {
        if (!controller.signal.aborted) setWtLoading(false)
      })
    return () => controller.abort()
  }, [authority, hasActiveWorktree, canCheckWorktrees, path, wtRound, api])

  const activeWtSlots = useMemo(() => (wtBundle ? wtBundle.slots.filter(slot => !slot.removed && slot.inventory) : []), [wtBundle])
  const erroredWtSlots = useMemo(
    () => (wtBundle ? wtBundle.slots.filter(slot => !slot.removed && !slot.inventory && slot.error) : []),
    [wtBundle],
  )
  const isMultiRepoBundle = (wtBundle?.slots.length ?? 0) > 1
  const cleanSlots = activeWtSlots.filter(slot => slotClean(slot.inventory))
  const selectable = activeWtSlots.filter(slot => !slot.inventory!.busy && slot.inventory!.tier !== 'blocked')
  const chosen = selectable.filter(slot => wtSelected.has(slot.folderId))
  const included = chosen.some(slot => slot.inventory!.generatedFolders)
  const showPreset = cleanSlots.length > 0 || (wtMode === 'clean' && included)
  const wtModes: Array<typeof wtMode> = []
  if (showPreset) wtModes.push('clean')
  wtModes.push('keep')
  if (selectable.length) wtModes.push('selected')
  const selectWtMode = (next: typeof wtMode) => {
    if (wtMode === next) return
    setWtMode(next)
    // Manual review starts with exactly what is already checked, including discard consent.
    if (next === 'selected') {
      if (!chosen.length && selectable.length === 1) setWtSelected(new Set([selectable[0]!.folderId]))
      return
    }
    setWtSelected(new Set(next === 'clean' ? cleanSlots.map(slot => slot.folderId) : []))
    setWtDiscard(new Set())
    setWtDeleteBranch(new Set(selectable.filter(slot => slot.inventory!.ownBranch && slot.inventory!.merged).map(slot => slot.folderId)))
  }
  const toggleIncluded = (folderId: string, checked: boolean) => {
    const next = new Set(wtSelected)
    const discard = new Set(wtDiscard)
    if (checked) {
      next.add(folderId)
      discard.add(folderId)
    } else {
      next.delete(folderId)
      discard.delete(folderId)
    }
    setWtSelected(next)
    setWtDiscard(discard)
    setWtMode(next.size ? 'clean' : 'keep')
  }
  const wtActive = wtBundle?.summary.active ?? 0
  const willReleaseWorktrees = chosen.length > 0
  // A temporary cleanup can make a kept tree pristine. Never extend the selection after review.
  const explicitSlots = wtMode === 'clean' && !included && chosen.length === wtActive ? [] : chosen
  const review = explicitSlots.find(
    slot => slot.inventory!.previewOnly && (wtDiscard.has(slot.folderId) || !effectiveIgnored(slot.inventory!)),
  )
  useEffect(() => {
    if (!review || !canCheckWorktrees || wtLoading || pending || busy) return
    const controller = new AbortController()
    // Fetch file versions only for a worktree the person intends to discard. Never silently accept a changed listing.
    const invalidate = () => {
      if (controller.signal.aborted) return
      setWtBundle(null)
      setWtError('wtStale')
    }
    void api<WorktreeInventory>(`${path}/worktree?folderId=${encodeURIComponent(review.folderId)}`, { signal: controller.signal }).then(
      inventory => {
        if (controller.signal.aborted) return
        if (inventory.busy || inventory.previewOnly || inventory.listingDigest !== review.inventory!.digest) return invalidate()
        setWtBundle(
          bundle =>
            bundle && {
              ...bundle,
              slots: bundle.slots.map(slot => (slot === review ? { ...slot, inventory } : slot)),
            },
        )
      },
      invalidate,
    )
    return () => controller.abort()
  }, [api, authority, busy, canCheckWorktrees, path, pending, review, wtLoading])

  const wtSelectedReady =
    !review
    && chosen.every(slot => {
      const inv = slot.inventory!
      return (inv.files === 0 && !effectiveIgnored(inv)) || wtDiscard.has(slot.folderId)
    })

  const refreshPreview = (message: string) => {
    setCleanup(false)
    setRead(null)
    setRound(previous => previous + 1)
    setError(message)
  }

  const remove = async () => {
    if (sending.current || permissionChanged || !wtSelectedReady || wtLoading) return
    const worktreeChoice: DeleteChoice['worktree'] = willReleaseWorktrees
      ? {
          mode: explicitSlots.length ? 'selected' : 'clean',
          requestId: newRequestId(),
          ...(explicitSlots.length
            ? {
                slots: explicitSlots.map(slot => {
                  const inv = slot.inventory!
                  const totalDiscard = inv.files + inv.ignored
                  return {
                    folderId: slot.folderId,
                    ...(totalDiscard > 0 ? { discard: totalDiscard } : {}),
                    digest: inv.digest,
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
    const submitState: ActiveSubmit = {
      authority: choice.authority,
      cleaning: Boolean(choice.temporaryOutputs || choice.worktree),
      releasingWorktrees: Boolean(choice.worktree),
    }
    sending.current = true
    onDeletingChangeRef.current?.(true)
    setActiveSubmit(submitState)
    setBusy(true)
    setError('')
    let result: DeleteSessionResult | undefined
    try {
      const body =
        choice.temporaryOutputs || choice.worktree
          ? {
              ...(choice.temporaryOutputs ? { temporaryOutputs: choice.temporaryOutputs } : {}),
              ...(choice.worktree ? { worktree: choice.worktree } : {}),
            }
          : undefined
      result = await api<DeleteSessionResult>(`${path}${choice.original ? '?original=1' : ''}`, {
        method: 'DELETE',
        ...(body ? { body, timeoutMs: 60_000 } : {}),
      }).catch(cause => {
        const evidence = deletionEvidence.current
        // A filtered or incomplete session list cannot settle a lost delete response.
        if (!(pending && isMissingTask(cause) && evidence?.authority === choice.authority && evidence.missingFromCompleteList)) throw cause
        return undefined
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
        setActiveSubmit(null)
        onDeletingChangeRef.current?.(false)
        refreshPreview(typeof partial === 'number' ? COPY.partial(partial) : COPY.stale)
      } else {
        const unknown =
          isUncertain(cause)
          || (pending !== undefined && (isMissingTask(cause) || (cause instanceof ApiError && cause.code === 'request-in-progress')))
        setPending(
          unknown
            ? removed === undefined
              ? choice
              : {
                  authority: choice.authority,
                  original: choice.original,
                  ...(choice.worktree ? { worktree: choice.worktree } : {}),
                }
            : undefined,
        )
        if (!unknown) {
          setActiveSubmit(null)
          onDeletingChangeRef.current?.(false)
        }
        setError(errorMessage(cause))
      }
      return
    } finally {
      sending.current = false
      setBusy(false)
    }
    if (deletionEvidence.current) {
      onClose()
      await onDeleted(result)
    }
  }

  const locked = busy || pending !== undefined
  const submitLabel = busy
    ? activeSubmit?.cleaning
      ? COPY.deletingAndCleaning
      : COPY.deleting
    : pending || cleaned !== undefined
      ? COPY.retry
      : wtLoading || review
        ? COPY.checking
        : (cleanup && preview) || willReleaseWorktrees
          ? COPY.deleteAndClean
          : COPY.delete

  return (
    <Modal
      label={SHELL_COPY.deleteSession}
      variant={phone ? 'sheet' : 'dialog'}
      size={hasActiveWorktree ? 'lg' : undefined}
      className="confirm-dialog"
      dismissible={!locked}
      onClose={onClose}>
      <ModalHeader title={SHELL_COPY.deleteSession} {...(!locked ? { onClose } : {})} />
      <div className="ui-modal-body">
        <p className="ui-confirm-message">
          {sessionDeletionMessage(
            [task],
            harnesses,
            task.title || SHELL_COPY.untitled,
            hasActiveWorktree || Boolean(preview?.remove) || cleaned !== undefined,
          )}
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
          {showOutputs && (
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
              {preview && preview.skipped > 0 && (
                <p className="outputs-confirm-note">
                  {willReleaseWorktrees ? COPY.skippedWithRelease(preview.skipped) : COPY.skipped(preview.skipped)}
                </p>
              )}
            </>
          )}
          {showWorktrees && (
            <div className="worktree-delete-section">
              {wtLoading ? (
                <div className="worktree-loading-skeleton" role="status">
                  <span className="worktree-delete-heading">{COPY.wtLoading}</span>
                  <div className="worktree-delete-skeleton-cards" aria-hidden="true">
                    <Skeleton width="100%" height={60} />
                    <Skeleton width="100%" height={60} />
                  </div>
                </div>
              ) : wtError ? (
                <InlineNotice tone="warn">
                  {COPY[wtError]}{' '}
                  <Button size="xs" variant="ghost" disabled={locked} onClick={() => setWtRound(previous => previous + 1)}>
                    {COPY.retryPreview}
                  </Button>
                </InlineNotice>
              ) : wtBundle && wtBundle.summary.active > 0 ? (
                <>
                  <span className="worktree-delete-heading">{COPY.wtHeading(wtBundle.summary.active)}</span>
                  {(wtMode !== 'selected' || activeWtSlots.length === 0) && (activeWtSlots.length > 0 || erroredWtSlots.length > 0) && (
                    <div className="worktree-delete-summary">
                      {activeWtSlots.map(slot => {
                        const inv = slot.inventory!
                        const badge = worktreeTierBadge(inv)
                        const factsText = worktreeSlotFacts(inv)
                        const busyText = worktreeBusyReason(inv.busy)
                        const releaseLabel =
                          !inv.busy && inv.tier === 'dirty' && inv.files === 0 && inv.generatedFolders
                            ? COPY.wtInclude(inv.ignored)
                            : undefined
                        return (
                          <div key={slot.folderId} className="worktree-delete-summary-item">
                            <span className="worktree-delete-summary-main">
                              <Icon icon={FolderGit2} size={14} />
                              {isMultiRepoBundle && (
                                <span className="worktree-delete-summary-name">
                                  <VisibleText text={slot.folderName} />
                                </span>
                              )}
                              {slot.branch && (
                                <span className="worktree-bundle-branch">
                                  <VisibleText text={slot.branch} />
                                </span>
                              )}
                              {busyText && <StatusWord tone="warn">{busyText}</StatusWord>}
                            </span>
                            <Badge tone={badge.tone}>{badge.label}</Badge>
                            {factsText && <span className="worktree-delete-summary-stat">{factsText}</span>}
                            {effectiveIgnored(inv) > 0 && <IgnoredWorktreeFiles facts={inv} />}
                            {releaseLabel && (
                              <Checkbox
                                checked={wtSelected.has(slot.folderId)}
                                disabled={locked}
                                onChange={event => toggleIncluded(slot.folderId, event.currentTarget.checked)}
                                label={releaseLabel}
                                description={
                                  inv.ownBranch && inv.merged ? COPY.wtDropBranch(`latch/${escapeHiddenCharacters(inv.name)}`) : undefined
                                }
                                aria-label={isMultiRepoBundle ? `${escapeHiddenCharacters(slot.folderName)} · ${releaseLabel}` : undefined}
                              />
                            )}
                          </div>
                        )
                      })}
                      {erroredWtSlots.map(slot => (
                        <div key={slot.folderId} className="worktree-delete-summary-item">
                          <span className="worktree-delete-summary-main">
                            <Icon icon={FolderGit2} size={14} />
                            {isMultiRepoBundle && (
                              <span className="worktree-delete-summary-name">
                                <VisibleText text={slot.folderName} />
                              </span>
                            )}
                            {slot.branch && (
                              <span className="worktree-bundle-branch">
                                <VisibleText text={slot.branch} />
                              </span>
                            )}
                            <StatusWord tone="warn">
                              <VisibleText text={slot.error!} />
                            </StatusWord>
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  {activeWtSlots.length > 0 && (
                    <div
                      className="worktree-choice-group"
                      role="radiogroup"
                      aria-label={COPY.wtHeading(wtBundle.summary.active)}
                      onKeyDown={event => {
                        if (locked) return
                        const index = wtModes.indexOf(wtMode)
                        let nextIndex = -1
                        if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextIndex = (index + 1) % wtModes.length
                        else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft')
                          nextIndex = (index - 1 + wtModes.length) % wtModes.length
                        else if (event.key === 'Home') nextIndex = 0
                        else if (event.key === 'End') nextIndex = wtModes.length - 1
                        if (nextIndex < 0) return
                        event.preventDefault()
                        const nextMode = wtModes[nextIndex]!
                        selectWtMode(nextMode)
                        wtRadioRefs.current[nextMode]?.focus()
                      }}>
                      {showPreset && (
                        <button
                          ref={element => {
                            wtRadioRefs.current.clean = element
                          }}
                          type="button"
                          role="radio"
                          aria-checked={wtMode === 'clean'}
                          tabIndex={wtMode === 'clean' ? 0 : -1}
                          disabled={locked}
                          className="worktree-choice-card"
                          onClick={() => selectWtMode('clean')}>
                          {wtMode === 'clean' && included ? (
                            <>
                              <strong>{chosen.some(slot => slotClean(slot.inventory)) ? COPY.wtCombined : COPY.wtIncluded}</strong>
                              <span>{COPY.wtTotal(chosen.length, wtActive - chosen.length)}</span>
                            </>
                          ) : (
                            <>
                              <strong>{COPY.wtClean}</strong>
                              <span>{COPY.wtCleanDesc(cleanSlots.length, wtActive - cleanSlots.length)}</span>
                            </>
                          )}
                        </button>
                      )}
                      <button
                        ref={element => {
                          wtRadioRefs.current.keep = element
                        }}
                        type="button"
                        role="radio"
                        aria-checked={wtMode === 'keep'}
                        tabIndex={wtMode === 'keep' ? 0 : -1}
                        disabled={locked}
                        className="worktree-choice-card"
                        onClick={() => selectWtMode('keep')}>
                        <strong>{COPY.wtKeep}</strong>
                        <span>{COPY.wtKeepDesc}</span>
                      </button>
                      {selectable.length > 0 && (
                        <button
                          ref={element => {
                            wtRadioRefs.current.selected = element
                          }}
                          type="button"
                          role="radio"
                          aria-checked={wtMode === 'selected'}
                          tabIndex={wtMode === 'selected' ? 0 : -1}
                          disabled={locked}
                          className="worktree-choice-card"
                          onClick={() => selectWtMode('selected')}>
                          <strong>{COPY.wtSelected}</strong>
                          <span>{COPY.wtSelectedDesc(activeWtSlots.length > 1)}</span>
                        </button>
                      )}
                    </div>
                  )}
                  {wtMode === 'selected' && activeWtSlots.length > 0 && (
                    <div className="worktree-bundle-list">
                      {activeWtSlots.map(slot => {
                        const inv = slot.inventory!
                        const picked = wtSelected.has(slot.folderId)
                        const blocked = Boolean(inv.busy || inv.tier === 'blocked')
                        const badge = worktreeTierBadge(inv)
                        const effIgnored = effectiveIgnored(inv)
                        const factsText = worktreeSlotFacts(inv)
                        const busyText = worktreeBusyReason(inv.busy)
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
                            {(slot.branch || factsText || busyText || inv.tier === 'blocked') && (
                              <div className="worktree-bundle-card-meta">
                                {slot.branch && (
                                  <span className="worktree-bundle-branch">
                                    <VisibleText text={slot.branch} />
                                  </span>
                                )}
                                {factsText && <span>{factsText}</span>}
                                {effIgnored > 0 && <IgnoredWorktreeFiles facts={inv} />}
                                {busyText && <StatusWord tone="warn">{busyText}</StatusWord>}
                                {!busyText && inv.tier === 'blocked' && <StatusWord tone="failed">{COPY.wtBlockedHint}</StatusWord>}
                              </div>
                            )}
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
                      {erroredWtSlots.map(slot => (
                        <div key={slot.folderId} className="worktree-bundle-card" data-blocked="">
                          <div className="worktree-bundle-card-head">
                            <Checkbox
                              checked={false}
                              disabled
                              onChange={() => {}}
                              label={
                                <span className="worktree-bundle-card-title">
                                  <Icon icon={FolderGit2} size={14} />
                                  <VisibleText text={slot.folderName} />
                                </span>
                              }
                            />
                          </div>
                          <div className="worktree-bundle-card-meta">
                            {slot.branch && (
                              <span className="worktree-bundle-branch">
                                <VisibleText text={slot.branch} />
                              </span>
                            )}
                            <StatusWord tone="warn">
                              <VisibleText text={slot.error!} />
                            </StatusWord>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : null}
            </div>
          )}
          {showWorktrees && willReleaseWorktrees && (cleanup || !!preview?.skipped) && (
            <p className="outputs-confirm-note">{COPY.wtOverlap}</p>
          )}
          {busy && activeSubmit?.releasingWorktrees && (
            <p className="worktree-delete-progress" role="status">
              <Spinner size={12} />
              <span>{COPY.deletingWorktreesHint}</span>
            </p>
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
          disabled={busy || wtLoading || permissionChanged || !wtSelectedReady}
          loading={busy}
          onClick={() => {
            void remove()
          }}>
          {submitLabel}
        </Button>
      </footer>
    </Modal>
  )
}
