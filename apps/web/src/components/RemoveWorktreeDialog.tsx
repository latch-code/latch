import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { FolderGit2 } from 'lucide-react'
import type {
  WorktreeBatchRemovalResult,
  WorktreeBundleInventory,
  WorktreeBundleSlot,
  WorktreeInventory,
  WorktreeRemoval,
} from '@latch-code/protocol'
import { Badge, Button, Checkbox, Hint, Icon, InlineNotice, Modal, ModalHeader, Skeleton, Spinner, StatusWord } from '@latch-code/ui'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { useViewport } from '../breakpoints.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    ignoredCount: (count: number) => `${formatNumber(count)} 个被忽略的文件`,
    unchangedCopies: (count: number) => `含 ${formatNumber(count)} 个未改动的副本`,
    example: '例如',
    folders: '主要目录',
    folderTotals: '按目录名合计',
    unlistedFiles: (count: number) => `另有 ${formatNumber(count)} 个文件未列出`,
    folderCount: (count: number) => `${formatNumber(count)} 个`,
    turnBusy: 'Agent 正在这个工作树里运行，这一轮结束后再移除',
    deliveryBusy: '交付操作进行中，结束后再移除',
    terminalBusy: '这个会话还有打开的终端，关闭后再移除',
    starting: '正在用它开始会话',
    removing: '正在移除',
    branchDeleted: '已移除工作树和分支',
    branchKept: (value1: string | number) => `已移除工作树 · 分支 ${value1} 已保留`,
    removed: '已移除工作树',
    batchRemoved: (removed: number, branches: number) =>
      branches > 0
        ? `已释放 ${formatNumber(removed)} 个工作树，并删除 ${formatNumber(branches)} 个已合并/空白分支`
        : `已释放 ${formatNumber(removed)} 个工作树`,
    staged: (count: number) => `已暂存 ${formatNumber(count)}`,
    unstaged: (count: number) => `未暂存 ${formatNumber(count)}`,
    untracked: (count: number) => `未跟踪 ${formatNumber(count)}`,
    ahead: (count: number, value2: string) => `${formatNumber(count)} 个提交未推送到 ${value2}`,
    pushed: (value1: string | number) => `已推送到 ${value1}`,
    unpushed: (count: number) => `${formatNumber(count)} 个提交从未推送`,
    noNewCommits: '没有新提交',
    uncommitted: '未提交',
    none: '没有',
    ignored: '被忽略',
    commits: '提交',
    branch: '分支',
    detached: '分离 HEAD',
    keep: '保留',
    mergedDelete: '已合并，会删除',
    mergedKeep: '已合并，保留分支',
    emptyDelete: '没有新提交，会删除',
    emptyKeep: '没有新提交，保留分支',
    deleteBranchOption: '同时删除这个已合并/空白分支',
    deleteBranchHint: '不勾选则仅移除工作树目录，保留本地分支。',
    branchExternal: '不是 Latch 新建的分支，不删除。',
    merged: (value1: string | number) => `提交都已在 ${value1} 上。`,
    noOwnCommits: '没有自己的提交，删除不丢提交。',
    notMerged: '没有找到它已合并的证据，会保留分支。',
    unknown: '还不知道是否已移除。重试会发送同一个请求。',
    heading: (value1: string | number) => `移除「${value1}」的工作树`,
    bundleHeading: (value1: string | number) => `释放「${value1}」的工作树`,
    retry: '重试',
    loading: '正在读取工作树',
    nestedRepo: ' 是另一个 Git 仓库，先在终端里移走它',
    tooMany: ' 里文件太多，无法检查。请核对内容，减少文件数量后重试。',
    submoduleData: (value1: string | number) => `子模块仓库留在 ${value1}，确认其中的提交已推送后在终端里删除它`,
    deinit: (count: number) => `有 ${formatNumber(count)} 个已检出的子模块，先在终端里运行 git submodule deinit --all`,
    discardBoth: (uncommitted: number, ignored: number) =>
      `丢弃 ${formatNumber(uncommitted)} 个未提交的文件和 ${formatNumber(ignored)} 个被忽略的文件`,
    discardChanges: (count: number) => `丢弃 ${formatNumber(count)} 个未提交的文件`,
    discardIgnored: (count: number) => `丢弃 ${formatNumber(count)} 个被忽略的文件`,
    irreversible: '这些文件会被删除，无法恢复。',
    retrySame: '重试同一请求',
    remove: '移除工作树',
    releaseSelected: (count: number) => `释放所选 ${formatNumber(count)} 个工作树`,
    cancel: '取消',
    pickClean: (count: number) => `仅选空白/已合并 (${formatNumber(count)})`,
    pickAll: '全选可释放',
    pickNone: '取消全选',
    alreadyRemoved: '已释放',
    tierPristine: '空白可安全释放',
    tierMerged: '已合并且干净',
    tierUnmerged: '有未合并提交',
    tierDirty: '有未提交改动',
    tierIgnored: '有 Git 忽略的文件',
    tierReview: '需核对文件',
    tierBlocked: '受安全限制阻断',
    bundleSummary: (active: number, total: number) =>
      `共 ${formatNumber(total)} 个仓库工作树，当前活跃 ${formatNumber(active)} 个。你可以按仓库自由选择要释放的工作树。`,
    confirmDirtySlot: (files: number, ignored: number) =>
      files && ignored
        ? `确认丢弃 ${formatNumber(files)} 个未提交与 ${formatNumber(ignored)} 个被忽略文件`
        : files
          ? `确认丢弃 ${formatNumber(files)} 个未提交文件`
          : `确认丢弃 ${formatNumber(ignored)} 个被忽略文件`,
    deleteMergedBranch: '删已合并/空白分支',
    keepBranchNote: '保留本地分支（不丢提交）',
    partialFailed: (removed: number, failed: number) =>
      `已释放 ${formatNumber(removed)} 个工作树，另有 ${formatNumber(failed)} 个未释放，请查看下方原因。`,
  },
  {
    ignoredCount: (count: number) => plural(count, { one: '{n} ignored file', other: '{n} ignored files' }),
    unchangedCopies: (count: number) => plural(count, { one: 'Includes {n} unchanged copy', other: 'Includes {n} unchanged copies' }),
    example: 'For example',
    folders: 'Largest folders',
    folderTotals: 'Totals by folder name',
    unlistedFiles: (count: number) => plural(count, { one: '{n} other file not shown', other: '{n} other files not shown' }),
    folderCount: (count: number) => plural(count, { one: '{n} file', other: '{n} files' }),
    turnBusy: 'The agent is running in this worktree. Remove it after this turn.',
    deliveryBusy: 'Delivery is in progress. Remove the worktree when it ends.',
    terminalBusy: 'This session has an open terminal. Close it first.',
    starting: 'Starting a session here',
    removing: 'Removing',
    branchDeleted: 'Worktree and branch removed',
    branchKept: (value1: string | number) => `Worktree removed · Branch ${value1} kept`,
    removed: 'Worktree removed',
    batchRemoved: (removed: number, branches: number) =>
      branches > 0
        ? `Released ${plural(removed, { one: '{n} worktree', other: '{n} worktrees' })} and deleted ${plural(branches, { one: '{n} merged branch', other: '{n} merged branches' })}`
        : `Released ${plural(removed, { one: '{n} worktree', other: '{n} worktrees' })}`,
    staged: (count: number) => `${formatNumber(count)} staged`,
    unstaged: (count: number) => `${formatNumber(count)} unstaged`,
    untracked: (count: number) => `${formatNumber(count)} untracked`,
    ahead: (count: number, value2: string) =>
      `${plural(count, { one: '{n} commit hasn’t', other: '{n} commits haven’t' })} been pushed to ${value2}`,
    pushed: (value1: string | number) => `Pushed to ${value1}`,
    unpushed: (count: number) => `${plural(count, { one: '{n} commit has', other: '{n} commits have' })} never been pushed`,
    noNewCommits: 'No new commits',
    uncommitted: 'Uncommitted',
    none: 'None',
    ignored: 'Ignored',
    commits: 'Commits',
    branch: 'Branch',
    detached: 'Detached HEAD',
    keep: 'Keep',
    mergedDelete: 'Merged, will be deleted',
    mergedKeep: 'Merged, keeping branch',
    emptyDelete: 'No new commits, will be deleted',
    emptyKeep: 'No new commits, keeping branch',
    deleteBranchOption: 'Also delete this merged / empty branch',
    deleteBranchHint: 'Uncheck to remove only the working copy and keep the local branch.',
    branchExternal: 'Latch didn’t create this branch. It will be kept.',
    merged: (value1: string | number) => `All commits are already on ${value1}.`,
    noOwnCommits: 'Deleting this branch won’t lose any commits.',
    notMerged: 'No evidence that this branch has been merged. It will be kept.',
    unknown: 'Removal outcome unknown. Retrying sends the same request.',
    heading: (value1: string | number) => `Remove the worktree for “${value1}”`,
    bundleHeading: (value1: string | number) => `Release worktrees for “${value1}”`,
    retry: 'Retry',
    loading: 'Reading worktree',
    nestedRepo: ' is another Git repository. Move it out in Terminal first.',
    tooMany: ' has too many files to inspect. Review the contents and reduce the number of files before trying again.',
    submoduleData: (value1: string | number) =>
      `The submodule repository stays at ${value1}. Confirm its commits have been pushed before deleting it in Terminal.`,
    deinit: (count: number) =>
      `${plural(count, { one: '{n} submodule is', other: '{n} submodules are' })} checked out. Run git submodule deinit --all in Terminal first.`,
    discardBoth: (uncommitted: number, ignored: number) =>
      `Discard ${formatNumber(uncommitted)} uncommitted files and ${formatNumber(ignored)} ignored files`,
    discardChanges: (count: number) => `Discard ${formatNumber(count)} uncommitted files`,
    discardIgnored: (count: number) => `Discard ${formatNumber(count)} ignored files`,
    irreversible: 'These files will be deleted permanently.',
    retrySame: 'Retry same request',
    remove: 'Remove worktree',
    releaseSelected: (count: number) => `Release ${plural(count, { one: '{n} worktree', other: '{n} worktrees' })}`,
    cancel: 'Cancel',
    pickClean: (count: number) => `Select clean (${formatNumber(count)})`,
    pickAll: 'Select all',
    pickNone: 'Clear',
    alreadyRemoved: 'Released',
    tierPristine: 'Pristine',
    tierMerged: 'Merged & clean',
    tierUnmerged: 'Unmerged commits',
    tierDirty: 'Uncommitted changes',
    tierIgnored: 'Files ignored by Git',
    tierReview: 'Review files',
    tierBlocked: 'Blocked',
    bundleSummary: (active: number, total: number) =>
      `${formatNumber(active)} of ${formatNumber(total)} repository worktrees active. Choose which ones to release.`,
    confirmDirtySlot: (files: number, ignored: number) =>
      files && ignored
        ? `Confirm discarding ${formatNumber(files)} uncommitted and ${formatNumber(ignored)} ignored files`
        : files
          ? `Confirm discarding ${formatNumber(files)} uncommitted files`
          : `Confirm discarding ${formatNumber(ignored)} ignored files`,
    deleteMergedBranch: 'Delete merged branch',
    keepBranchNote: 'Local branch kept',
    partialFailed: (removed: number, failed: number) =>
      `Released ${formatNumber(removed)} worktrees; ${formatNumber(failed)} couldn’t be removed.`,
  },
)

/** A session's worktree (or bundle, optionally focused on `folderId`), or a leftover of a project. */
export type WorktreeTarget =
  | { kind: 'session'; sessionId: string; folderId?: string }
  | { kind: 'leftover'; projectId: string; name: string; folderId?: string }

function endpoint(target: WorktreeTarget): string {
  if (target.kind === 'session') {
    const qs = target.folderId ? `?folderId=${encodeURIComponent(target.folderId)}` : ''
    return `tasks/${encodeURIComponent(target.sessionId)}/worktree${qs}`
  }
  const qs = target.folderId ? `?folderId=${encodeURIComponent(target.folderId)}` : ''
  return `workspaces/${encodeURIComponent(target.projectId)}/worktrees/${encodeURIComponent(target.name)}${qs}`
}

function removeEndpoint(target: WorktreeTarget): string {
  return target.kind === 'session'
    ? `tasks/${encodeURIComponent(target.sessionId)}/worktree/remove`
    : `workspaces/${encodeURIComponent(target.projectId)}/worktrees/${encodeURIComponent(target.name)}/remove`
}

const BUSY: Record<NonNullable<WorktreeInventory['busy']>, string> = {
  get turn() {
    return COPY.turnBusy
  },
  get delivery() {
    return COPY.deliveryBusy
  },
  get terminal() {
    return COPY.terminalBusy
  },
  get starting() {
    return COPY.starting
  },
  get removing() {
    return COPY.removing
  },
}

export function effectiveIgnored({ ignored, includeIgnored }: Pick<WorktreeInventory, 'ignored' | 'includeIgnored'>): number {
  return Math.max(0, ignored - (includeIgnored ?? 0))
}

export function worktreeTierBadge({
  tier,
  files,
  ignored,
  includeIgnored,
}: Partial<Pick<WorktreeInventory, 'tier' | 'files' | 'ignored' | 'includeIgnored'>>): {
  label: string
  tone: 'neutral' | 'ok' | 'warn' | 'err'
} {
  switch (tier) {
    case 'pristine':
      return { label: COPY.tierPristine, tone: 'neutral' }
    case 'merged-clean':
      return { label: COPY.tierMerged, tone: 'ok' }
    case 'committed-unmerged':
      return { label: COPY.tierUnmerged, tone: 'warn' }
    case 'blocked':
      return { label: COPY.tierBlocked, tone: 'err' }
    case 'dirty':
      if ((files ?? 0) > 0) return { label: COPY.tierDirty, tone: 'warn' }
      if (files === 0 && ignored !== undefined && effectiveIgnored({ ignored, includeIgnored }) > 0)
        return { label: COPY.tierIgnored, tone: 'warn' }
  }
  return { label: COPY.tierReview, tone: 'neutral' }
}

type IgnoredFileFacts = Pick<
  WorktreeInventory,
  'ignored' | 'includeIgnored' | 'generatedFolders' | 'ignoredFolders' | 'ignoredExample' | 'tooLarge'
>

export function IgnoredWorktreeFiles({ facts }: { facts: IgnoredFileFacts }) {
  if (!facts.ignored) return null
  const totals = facts.generatedFolders
  const folders = totals
    ? [
        { path: 'node_modules', files: totals.dependencies },
        { path: 'dist', files: totals.builds },
        { path: 'test-results', files: totals.tests },
      ]
        .filter(folder => folder.files > 0)
        .toSorted((a, b) => b.files - a.files)
    : facts.ignoredFolders?.slice(0, 3)
  if (!folders?.length && !facts.ignoredExample) return null
  // Folder totals include unchanged copies, but exemptions are only counted across the entire worktree.
  const unlisted =
    folders?.length && !facts.includeIgnored && !facts.tooLarge ? facts.ignored - folders.reduce((n, folder) => n + folder.files, 0) : 0
  return (
    <span className="worktree-ignored-files">
      {folders?.length ? (
        <>
          {totals ? COPY.folderTotals : COPY.folders}
          {folders.map(folder => (
            <span key={folder.path}>
              <bdi>
                <VisibleText text={folder.path} />
              </bdi>
              {!facts.includeIgnored && ` ${COPY.folderCount(folder.files)}`}
            </span>
          ))}
          {unlisted > 0 && <span>{COPY.unlistedFiles(unlisted)}</span>}
        </>
      ) : (
        <span>
          {COPY.example}{' '}
          <bdi>
            <VisibleText text={facts.ignoredExample!} />
          </bdi>
        </span>
      )}
    </span>
  )
}

/** What happened, in a few words, for the toast after it is gone. */
export function removalWords(result: WorktreeRemoval): string {
  if (result.branch === 'deleted') return COPY.branchDeleted
  if (result.branch === 'kept') return COPY.branchKept(result.branchName ?? '')
  return COPY.removed
}

export function batchRemovalWords(result: WorktreeBatchRemovalResult): string {
  return COPY.batchRemoved(result.removedCount, result.branchesDeleted)
}

function slotBlocked(inv: WorktreeInventory | undefined): boolean {
  return (
    !inv
    || inv.busy !== undefined
    || inv.nested !== undefined
    || inv.tooLarge !== undefined
    || !!inv.submodules
    || inv.submoduleData !== undefined
  )
}

export function slotClean(inv: WorktreeInventory | undefined): boolean {
  return Boolean(inv && !slotBlocked(inv) && (inv.tier === 'pristine' || inv.tier === 'merged-clean'))
}

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="worktree-facts-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  )
}

function Facts({ facts, deleteBranch }: { facts: WorktreeInventory; deleteBranch: boolean }) {
  const counts = [
    facts.staged ? COPY.staged(facts.staged) : '',
    facts.unstaged ? COPY.unstaged(facts.unstaged) : '',
    facts.untracked ? COPY.untracked(facts.untracked) : '',
  ].filter(Boolean)
  const stat = facts.insertions !== undefined && (facts.insertions || facts.deletions) ? `+${facts.insertions} −${facts.deletions}` : ''
  const commits =
    facts.upstream !== undefined
      ? facts.ahead
        ? { tone: 'warn' as const, text: COPY.ahead(facts.ahead, facts.upstream) }
        : { tone: 'neutral' as const, text: COPY.pushed(facts.upstream) }
      : facts.unpushed
        ? { tone: 'warn' as const, text: COPY.unpushed(facts.unpushed) }
        : { tone: 'neutral' as const, text: COPY.noNewCommits }
  const badge = facts.tier ? worktreeTierBadge(facts) : undefined
  return (
    <dl className="worktree-facts">
      {badge && (
        <div className="worktree-tier-row">
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </div>
      )}
      <Line label={COPY.uncommitted}>
        {facts.files ? (
          <StatusWord tone="warn">
            {counts.join(' · ')}
            {stat && <span className="worktree-facts-stat">{stat}</span>}
          </StatusWord>
        ) : (
          COPY.none
        )}
      </Line>
      {facts.ignored > 0 && (
        <Line label={COPY.ignored}>
          <StatusWord tone="warn">{COPY.ignoredCount(facts.ignored)}</StatusWord>
          {!!facts.includeIgnored && <span>{COPY.unchangedCopies(facts.includeIgnored)}</span>}
          <IgnoredWorktreeFiles facts={facts} />
        </Line>
      )}
      <Line label={COPY.commits}>{commits.tone === 'warn' ? <StatusWord tone="warn">{commits.text}</StatusWord> : commits.text}</Line>
      <Line label={COPY.branch}>
        {facts.branch ? <VisibleText text={facts.branch} /> : COPY.detached}
        <Hint
          inline
          label={
            !facts.ownBranch
              ? COPY.keep
              : facts.merged?.into === 'default'
                ? deleteBranch
                  ? COPY.mergedDelete
                  : COPY.mergedKeep
                : facts.merged
                  ? deleteBranch
                    ? COPY.emptyDelete
                    : COPY.emptyKeep
                  : COPY.keep
          }>
          {!facts.ownBranch
            ? COPY.branchExternal
            : facts.merged?.into === 'default'
              ? COPY.merged(facts.merged.ref)
              : facts.merged
                ? COPY.noOwnCommits
                : COPY.notMerged}
        </Hint>
      </Line>
    </dl>
  )
}

function MultiRepoBundleBody({
  bundle,
  selected,
  discardConfirmed,
  deleteBranches,
  slotErrors,
  busy,
  onToggleSelect,
  onToggleDiscard,
  onToggleDeleteBranch,
  onSelectPreset,
}: {
  bundle: WorktreeBundleInventory
  selected: ReadonlySet<string>
  discardConfirmed: ReadonlySet<string>
  deleteBranches: ReadonlySet<string>
  slotErrors: Readonly<Record<string, string>>
  busy: boolean
  onToggleSelect: (folderId: string) => void
  onToggleDiscard: (folderId: string) => void
  onToggleDeleteBranch: (folderId: string) => void
  onSelectPreset: (preset: 'clean' | 'all' | 'none') => void
}) {
  const cleanCount = bundle.slots.filter(slot => !slot.removed && slotClean(slot.inventory)).length
  const selectableCount = bundle.slots.filter(slot => !slot.removed && !slotBlocked(slot.inventory)).length
  return (
    <div className="worktree-bundle-release">
      <p className="worktree-bundle-summary">{COPY.bundleSummary(bundle.summary.active, bundle.summary.total)}</p>
      {selectableCount > 0 && (
        <div className="worktree-bundle-presets">
          {cleanCount > 0 && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => onSelectPreset('clean')}>
              {COPY.pickClean(cleanCount)}
            </Button>
          )}
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => onSelectPreset('all')}>
            {COPY.pickAll}
          </Button>
          {selected.size > 0 && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => onSelectPreset('none')}>
              {COPY.pickNone}
            </Button>
          )}
        </div>
      )}
      <div className="worktree-bundle-list">
        {bundle.slots.map(slot => {
          const inv = slot.inventory
          const isRemoved = slot.removed === true
          const blocked = !isRemoved && slotBlocked(inv)
          const isSelected = selected.has(slot.folderId)
          const totalDiscard = inv ? inv.files + inv.ignored : 0
          const ignored = inv ? effectiveIgnored(inv) : 0
          const needsDirtyConfirm = Boolean(inv && (inv.files > 0 || ignored > 0))
          const canDeleteBranch = Boolean(inv && inv.ownBranch && inv.merged !== undefined)
          const tier = inv ? worktreeTierBadge(inv) : undefined
          const stat =
            inv && inv.insertions !== undefined && (inv.insertions || inv.deletions) ? `+${inv.insertions} −${inv.deletions}` : ''
          const err = slotErrors[slot.folderId] ?? slot.error
          return (
            <div
              key={slot.folderId}
              className="worktree-bundle-card"
              data-selected={isSelected ? '' : undefined}
              data-removed={isRemoved ? '' : undefined}
              data-blocked={blocked ? '' : undefined}>
              <div className="worktree-bundle-card-head">
                <Checkbox
                  checked={isSelected}
                  disabled={busy || isRemoved || blocked}
                  onChange={() => onToggleSelect(slot.folderId)}
                  label={
                    <span className="worktree-bundle-card-title">
                      <Icon icon={FolderGit2} size={14} />
                      <VisibleText text={slot.folderName} />
                    </span>
                  }
                />
                {isRemoved ? <Badge>{COPY.alreadyRemoved}</Badge> : tier ? <Badge tone={tier.tone}>{tier.label}</Badge> : null}
              </div>

              <div className="worktree-bundle-card-meta">
                {slot.branch && (
                  <span className="worktree-bundle-branch">
                    <VisibleText text={slot.branch} />
                  </span>
                )}
                {inv && inv.files > 0 && (
                  <StatusWord tone="warn">
                    {COPY.discardChanges(inv.files).replace(/^丢弃 |^Discard /u, '')}
                    {stat && <span className="worktree-facts-stat">{stat}</span>}
                  </StatusWord>
                )}
                {ignored > 0 && <span>{COPY.ignoredCount(ignored)}</span>}
                {inv && inv.unpushed ? (
                  <StatusWord tone="warn">{COPY.unpushed(inv.unpushed)}</StatusWord>
                ) : inv && inv.ahead && inv.upstream ? (
                  <StatusWord tone="warn">{COPY.ahead(inv.ahead, inv.upstream)}</StatusWord>
                ) : null}
                {inv && ignored > 0 && <IgnoredWorktreeFiles facts={inv} />}
              </div>

              {inv?.busy && <InlineNotice tone="warn">{BUSY[inv.busy]}</InlineNotice>}
              {inv?.nested !== undefined && (
                <InlineNotice tone="warn">
                  <VisibleText text={inv.nested} />
                  {COPY.nestedRepo}
                </InlineNotice>
              )}
              {inv?.tooLarge !== undefined && (
                <InlineNotice tone="warn">
                  <VisibleText text={inv.tooLarge} />
                  {COPY.tooMany}
                </InlineNotice>
              )}
              {inv?.submoduleData && <InlineNotice tone="warn">{COPY.submoduleData(inv.submoduleData.path)}</InlineNotice>}
              {!!inv?.submodules && <InlineNotice tone="warn">{COPY.deinit(inv.submodules)}</InlineNotice>}
              {err && <InlineNotice tone="error">{err}</InlineNotice>}

              {isSelected && inv && !blocked && (
                <div className="worktree-bundle-card-options">
                  {canDeleteBranch ? (
                    <Checkbox
                      checked={deleteBranches.has(slot.folderId)}
                      disabled={busy}
                      onChange={() => onToggleDeleteBranch(slot.folderId)}
                      label={COPY.deleteMergedBranch}
                    />
                  ) : (
                    <span className="worktree-bundle-branch-note">{COPY.keepBranchNote}</span>
                  )}
                  {needsDirtyConfirm && totalDiscard > 0 && (
                    <Checkbox
                      checked={discardConfirmed.has(slot.folderId)}
                      disabled={busy}
                      onChange={() => onToggleDiscard(slot.folderId)}
                      label={COPY.confirmDirtySlot(inv.files, ignored)}
                      description={COPY.irreversible}
                    />
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/**
 * 移除工作树 / 释放多仓工作树组:
 * - Single-repo & leftovers: shows full facts, safety tier badge, explicit branch-delete toggle, and digest-bound dirty discard.
 * - Multi-repo session bundles: shows every repository slot with quick-select presets ("Select clean", "Select all") and
 *   per-repo user control over which repos to release, whether to delete merged branches, and explicit dirty discard confirmation.
 */
export function RemoveWorktreeDialog({
  target,
  title,
  onClose,
  onRemoved,
  onBatchRemoved,
}: {
  target: WorktreeTarget
  /** Whose worktree, for the heading: the session's title or the folder name. */
  title: string
  onClose: () => void
  onRemoved: (result: WorktreeRemoval) => void
  onBatchRemoved?: (result: WorktreeBatchRemovalResult) => void
}) {
  const api = useApi()
  const phone = useViewport() === 'phone'
  const [facts, setFacts] = useState<WorktreeInventory | null>(null)
  const [bundle, setBundle] = useState<WorktreeBundleInventory | null>(null)
  const [loadError, setLoadError] = useState('')
  const [discard, setDiscard] = useState(false)
  const [deleteBranch, setDeleteBranch] = useState(true)
  const [selectedSlots, setSelectedSlots] = useState<Set<string>>(() => new Set())
  const [discardSlots, setDiscardSlots] = useState<Set<string>>(() => new Set())
  const [deleteBranchSlots, setDeleteBranchSlots] = useState<Set<string>>(() => new Set())
  const [slotErrors, setSlotErrors] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const request = useRef<{ id: string; discard: number | undefined; digest: string; deleteBranch: boolean } | null>(null)
  const batchRequestId = useRef<string | null>(null)
  const path = endpoint(target)
  const wantBundle = target.kind === 'session' && !target.folderId

  const initBundleSelection = (loaded: WorktreeBundleInventory) => {
    const initialSelected = new Set<string>()
    const initialBranches = new Set<string>()
    for (const slot of loaded.slots) {
      if (slot.removed || slotBlocked(slot.inventory)) continue
      if (slotClean(slot.inventory)) initialSelected.add(slot.folderId)
      if (slot.inventory?.ownBranch && slot.inventory.merged !== undefined) initialBranches.add(slot.folderId)
    }
    // If no clean slot exists, leave selection empty so user actively picks which unmerged/dirty repo to release.
    setSelectedSlots(initialSelected)
    setDeleteBranchSlots(initialBranches)
    setDiscardSlots(new Set())
    setSlotErrors({})
  }

  const load = () => {
    setLoadError('')
    if (wantBundle) {
      void api<WorktreeBundleInventory>(`tasks/${encodeURIComponent(target.sessionId)}/worktrees`).then(
        reply => {
          if (reply.slots.length > 1) {
            setBundle(reply)
            setFacts(null)
            initBundleSelection(reply)
            return
          }
          const sole = reply.slots[0]?.inventory
          if (sole) {
            setBundle(null)
            setFacts(sole)
            setDiscard(false)
            setDeleteBranch(Boolean(sole.ownBranch && sole.merged !== undefined))
            return
          }
          // Fall back to single worktree endpoint.
          void api<WorktreeInventory>(path).then(
            single => {
              setBundle(null)
              setFacts(single)
              setDiscard(false)
              setDeleteBranch(Boolean(single.ownBranch && single.merged !== undefined))
            },
            (cause: unknown) => setLoadError(errorMessage(cause)),
          )
        },
        () => {
          // Older Host fallback: single worktree endpoint.
          void api<WorktreeInventory>(path).then(
            reply => {
              setBundle(null)
              setFacts(reply)
              setDiscard(false)
              setDeleteBranch(Boolean(reply.ownBranch && reply.merged !== undefined))
            },
            (cause: unknown) => setLoadError(errorMessage(cause)),
          )
        },
      )
      return
    }
    void api<WorktreeInventory>(path).then(
      reply => {
        setBundle(null)
        setFacts(reply)
        setLoadError('')
        setDiscard(false)
        setDeleteBranch(Boolean(reply.ownBranch && reply.merged !== undefined))
      },
      (cause: unknown) => {
        setLoadError(errorMessage(cause))
      },
    )
  }
  useEffect(load, [path, wantBundle])

  const removeSingle = async () => {
    if (!facts) return
    request.current ??= {
      id: newRequestId(),
      discard: facts.files + facts.ignored || undefined,
      digest: facts.digest,
      deleteBranch: facts.ownBranch && facts.merged !== undefined && deleteBranch,
    }
    setBusy(true)
    setError('')
    try {
      const result = await api<WorktreeRemoval>(removeEndpoint(target), {
        method: 'POST',
        body: {
          requestId: request.current.id,
          ...(request.current.discard ? { discard: request.current.discard, digest: request.current.digest } : {}),
          ...(request.current.deleteBranch ? { deleteBranch: true } : {}),
          ...(target.folderId ? { folderId: target.folderId } : {}),
        },
      })
      onRemoved(result)
      onClose()
    } catch (cause) {
      setBusy(false)
      if (cause instanceof ApiError && cause.code === 'worktree-removed') {
        onRemoved({ removed: true, discarded: 0, branch: 'none' })
        onClose()
        return
      }
      const unknown = isUncertain(cause)
      setUncertain(unknown)
      if (!unknown) request.current = null
      setError(unknown ? COPY.unknown : errorMessage(cause))
      if (cause instanceof ApiError && (cause.code === 'worktree-dirty' || cause.code === 'worktree-changed')) load()
    }
  }

  const removeBundle = async () => {
    if (!bundle || target.kind !== 'session' || selectedSlots.size === 0) return
    batchRequestId.current ??= newRequestId()
    const picks = bundle.slots
      .filter(
        (slot): slot is WorktreeBundleSlot & { inventory: WorktreeInventory } =>
          selectedSlots.has(slot.folderId) && Boolean(slot.inventory),
      )
      .map(slot => {
        const inv = slot.inventory
        const totalDiscard = inv.files + inv.ignored
        return {
          folderId: slot.folderId,
          ...(totalDiscard > 0 ? { discard: totalDiscard, digest: inv.digest } : {}),
          deleteBranch: Boolean(inv.ownBranch && inv.merged !== undefined && deleteBranchSlots.has(slot.folderId)),
        }
      })
    setBusy(true)
    setError('')
    setSlotErrors({})
    try {
      const result = await api<WorktreeBatchRemovalResult>(`tasks/${encodeURIComponent(target.sessionId)}/worktrees/remove`, {
        method: 'POST',
        body: { requestId: batchRequestId.current, slots: picks },
      })
      batchRequestId.current = null
      const failed = result.results.filter(r => !r.removed)
      if (failed.length === 0) {
        onBatchRemoved?.(result)
        onRemoved({
          removed: true,
          discarded: result.results.reduce((sum, r) => sum + r.discarded, 0),
          branch: result.branchesDeleted > 0 ? 'deleted' : 'kept',
        })
        onClose()
      } else {
        setBusy(false)
        const nextErrors: Record<string, string> = {}
        for (const f of failed) if (f.folderId) nextErrors[f.folderId] = f.error ?? COPY.unknown
        setSlotErrors(nextErrors)
        setError(COPY.partialFailed(result.removedCount, failed.length))
        if (result.removedCount > 0) {
          onBatchRemoved?.(result)
          load()
        }
      }
    } catch (cause) {
      setBusy(false)
      const unknown = isUncertain(cause)
      setUncertain(unknown)
      if (!unknown) batchRequestId.current = null
      setError(unknown ? COPY.unknown : errorMessage(cause))
    }
  }

  const isBundleMode = bundle !== null && bundle.slots.length > 1
  const blocked =
    facts?.busy !== undefined
    || facts?.nested !== undefined
    || facts?.tooLarge !== undefined
    || !!facts?.submodules
    || facts?.submoduleData !== undefined
  const discarded = facts ? facts.files + facts.ignored : 0
  const effectiveSingleIgnored = facts ? effectiveIgnored(facts) : 0
  const needsSingleDiscardBox = Boolean(facts && (facts.files > 0 || effectiveSingleIgnored > 0))
  const singleReady = facts !== null && !blocked && (!needsSingleDiscardBox || discard || uncertain)

  const bundleReady = useMemo(() => {
    if (!bundle || selectedSlots.size === 0) return false
    for (const folderId of selectedSlots) {
      const slot = bundle.slots.find(s => s.folderId === folderId)
      if (!slot || slot.removed || slotBlocked(slot.inventory)) return false
      const inv = slot.inventory!
      if ((inv.files > 0 || effectiveIgnored(inv) > 0) && !discardSlots.has(folderId)) return false
    }
    return true
  }, [bundle, selectedSlots, discardSlots])

  const ready = isBundleMode ? bundleReady : singleReady
  const close = () => {
    if (!busy) onClose()
  }
  const heading = isBundleMode ? COPY.bundleHeading(title) : COPY.heading(title)
  const canToggleSingleBranch = Boolean(facts && facts.ownBranch && facts.merged !== undefined)

  const body = (
    <div className="worktree-remove">
      {facts === null && bundle === null ? (
        loadError ? (
          <InlineNotice
            tone="error"
            action={
              <Button size="xs" onClick={load}>
                {COPY.retry}
              </Button>
            }>
            {loadError}
          </InlineNotice>
        ) : (
          <div className="worktree-loading-skeleton">
            <Spinner size={14} label={COPY.loading} />
            <Skeleton width="88%" height={16} />
            <Skeleton width="64%" height={16} />
          </div>
        )
      ) : isBundleMode ? (
        <MultiRepoBundleBody
          bundle={bundle}
          selected={selectedSlots}
          discardConfirmed={discardSlots}
          deleteBranches={deleteBranchSlots}
          slotErrors={slotErrors}
          busy={busy}
          onToggleSelect={folderId => {
            setSelectedSlots(prev => {
              const next = new Set(prev)
              if (next.has(folderId)) next.delete(folderId)
              else next.add(folderId)
              return next
            })
          }}
          onToggleDiscard={folderId => {
            setDiscardSlots(prev => {
              const next = new Set(prev)
              if (next.has(folderId)) next.delete(folderId)
              else next.add(folderId)
              return next
            })
          }}
          onToggleDeleteBranch={folderId => {
            setDeleteBranchSlots(prev => {
              const next = new Set(prev)
              if (next.has(folderId)) next.delete(folderId)
              else next.add(folderId)
              return next
            })
          }}
          onSelectPreset={preset => {
            if (!bundle) return
            if (preset === 'none') {
              setSelectedSlots(new Set())
              return
            }
            const next = new Set<string>()
            for (const slot of bundle.slots) {
              if (slot.removed || slotBlocked(slot.inventory)) continue
              if (preset === 'all' || slotClean(slot.inventory)) next.add(slot.folderId)
            }
            setSelectedSlots(next)
          }}
        />
      ) : facts ? (
        <>
          <Facts facts={facts} deleteBranch={deleteBranch} />
          {facts.busy && <InlineNotice tone="warn">{BUSY[facts.busy]}</InlineNotice>}
          {facts.nested !== undefined && (
            <InlineNotice tone="warn">
              <VisibleText text={facts.nested} />
              {COPY.nestedRepo}
            </InlineNotice>
          )}
          {facts.tooLarge !== undefined && (
            <InlineNotice tone="warn">
              <VisibleText text={facts.tooLarge} />
              {COPY.tooMany}
            </InlineNotice>
          )}
          {facts.submoduleData && <InlineNotice tone="warn">{COPY.submoduleData(facts.submoduleData.path)}</InlineNotice>}
          {!!facts.submodules && <InlineNotice tone="warn">{COPY.deinit(facts.submodules)}</InlineNotice>}
          {canToggleSingleBranch && !blocked && (
            <Checkbox
              checked={deleteBranch}
              disabled={busy || uncertain}
              onChange={event => setDeleteBranch(event.currentTarget.checked)}
              label={COPY.deleteBranchOption}
              description={COPY.deleteBranchHint}
            />
          )}
          {needsSingleDiscardBox && discarded > 0 && !blocked && (
            <Checkbox
              className="worktree-remove-discard"
              checked={discard || uncertain}
              disabled={busy || uncertain}
              onChange={event => {
                setDiscard(event.currentTarget.checked)
              }}
              label={
                facts.files && effectiveSingleIgnored
                  ? COPY.discardBoth(facts.files, effectiveSingleIgnored)
                  : facts.files
                    ? COPY.discardChanges(facts.files)
                    : COPY.discardIgnored(effectiveSingleIgnored)
              }
              description={COPY.irreversible}
            />
          )}
        </>
      ) : null}
      {error && <InlineNotice tone={uncertain ? 'warn' : 'error'}>{error}</InlineNotice>}
    </div>
  )

  return (
    <Modal
      label={heading}
      variant={phone ? 'sheet' : 'dialog'}
      size={isBundleMode ? 'md' : undefined}
      dismissible={!busy}
      onClose={close}
      className="confirm-dialog">
      <ModalHeader title={heading} onClose={close} />
      <div className="ui-modal-body">{body}</div>
      <footer className="ui-modal-footer">
        <Button size="md" disabled={busy} onClick={onClose}>
          {COPY.cancel}
        </Button>
        <Button
          size="md"
          variant="destroy"
          disabled={!ready || busy}
          loading={busy}
          onClick={() => {
            void (isBundleMode ? removeBundle() : removeSingle())
          }}>
          {uncertain ? COPY.retrySame : isBundleMode ? COPY.releaseSelected(selectedSlots.size) : COPY.remove}
        </Button>
      </footer>
    </Modal>
  )
}
