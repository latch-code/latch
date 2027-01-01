import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FolderGit2 } from 'lucide-react'
import type { WorkspaceInfo, WorktreeBase, WorktreeFolderBase, WorktreeStart } from '@latch-code/protocol'
import {
  Button,
  Checkbox,
  ChevronLeftGlyph,
  IconButton,
  MenuFooterLink,
  Tooltip,
  ValuePicker,
  FolderGlyph,
  useLayerClose,
} from '@latch-code/ui'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { middleEllipsis } from '../format.ts'
import { projectFolderLabels } from '../projects.tsx'
import { BriefHint } from './BriefHint.tsx'
import { BranchSwitch } from './BranchSwitch.tsx'
import { BranchSegment, StatusSegment } from './ComposerStatus.tsx'
import { WorktreeStartPanel } from './WorktreeStartPanel.tsx'
import { defineCopy, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    fromBranch: (value1: string, value2: string) => `从 ${value1} 的 ${value2}`,
    fromRef: (value1: string) => `从 ${value1}`,
    fromMultiBranch: (value1: string, count: number) => `从 ${value1} 等 ${count} 个仓库`,
    fromMultiCount: (count: number) => `${count} 个 Git 仓库各建独立工作树`,
    checkout: (value1: string) => `检出 ${value1}`,
    reuse: (value1: string) => `沿用 ${value1}`,
    readingBranch: '正在读取分支…',
    folderLabel: '文件夹',
    nonGitShared: '非 Git · 原路径共享',
    sameRepoShared: '同仓复用',
    blocked: '已阻断',
    choose: '选择仓库',
    selected: (count: number) => plural(count, { other: '{n} 个仓库' }),
    selection: (count: number, total: number) => `新工作树 · ${count}/${total} 仓库`,
    all: '全选',
    clear: '取消全选',
    back: '返回文件夹选项',
    apply: (count: number) => `完成 · ${count}`,
    needOne: '至少选择一个仓库',
    scope: '只加入所选仓库，不带未提交的改动。',
    reset: '恢复项目全部文件夹',
    changed: '仓库列表已变更，请重新选择。',
  },
  {
    fromBranch: (value1: string, value2: string) => `From ${value2} on ${value1}`,
    fromRef: (value1: string) => `From ${value1}`,
    fromMultiBranch: (value1: string, count: number) => `From ${value1} + ${count - 1} more repos`,
    fromMultiCount: (count: number) => `Separate worktree per repo (${count})`,
    checkout: (value1: string) => `Check out ${value1}`,
    reuse: (value1: string) => `Reuse ${value1}`,
    readingBranch: 'Reading branch…',
    folderLabel: 'Folder',
    nonGitShared: 'Not Git · Shared path',
    sameRepoShared: 'Same repo',
    blocked: 'Blocked',
    choose: 'Select repositories',
    selected: count => plural(count, { one: '{n} repository', other: '{n} repositories' }),
    selection: (count, total) => `New worktree · ${count}/${total} repos`,
    all: 'Select all',
    clear: 'Deselect all',
    back: 'Back to folder options',
    apply: count => `Done · ${count}`,
    needOne: 'Select at least one repository',
    scope: 'Only selected repositories join this session. Uncommitted changes stay behind.',
    reset: 'Restore all project folders',
    changed: 'The repository list changed. Select repositories again.',
  },
)

type Where = 'folder' | 'worktree'

/** Where a new worktree would start, as the Host last said, or why it cannot make one. */
export type BaseState = { state: 'reading' } | { state: 'ready'; base: WorktreeBase } | { state: 'refused'; message: string }

export const HEAD_START: WorktreeStart = { from: 'head' }

const WORKTREE_COPY = defineCopy(
  {
    folder: '当前文件夹',
    worktree: '新工作树',
    folderLine: '直接在项目文件夹里改',
    uncommitted: '不带未提交的改动',
    otherStart: '其他起点…',
    shared: { label: '工作树只分开文件', detail: '端口、进程和这台电脑上的权限仍然共用。' },
  },
  {
    folder: 'Project folder',
    worktree: 'New worktree',
    folderLine: 'Edit in the project folder',
    uncommitted: 'Leaves uncommitted changes in place',
    otherStart: 'Other start point…',
    shared: { label: 'Worktrees separate files only', detail: 'Ports, processes and permissions on this computer are shared.' },
  },
)

/** 从 main 的 3f2a1c9 (or 从 main 等 3 个仓库 for multi-repo bundles). */
function baseWords(base: WorktreeBase): string {
  const readyRepos = base.folders?.filter(f => f.status === 'ready') ?? []
  if (readyRepos.length > 1) {
    return base.branch ? COPY.fromMultiBranch(base.branch, readyRepos.length) : COPY.fromMultiCount(readyRepos.length)
  }
  const commit = base.commit.slice(0, 7)
  return base.branch ? COPY.fromBranch(base.branch, commit) : COPY.fromRef(commit)
}

/** Where a start point begins, in a few words: 从 feature/x、检出 feature/x、沿用 20261112-ab12. */
function startWords(start: WorktreeStart, base: WorktreeBase | undefined): string | undefined {
  switch (start.from) {
    case 'head':
      return base && baseWords(base)
    case 'selected-head':
      return COPY.selected(start.folderIds.length)
    case 'pr':
      return `PR #${start.number} · ${start.commit.slice(0, 12)}`
    case 'commit': {
      const branch = base?.branches?.find(item => item.name === start.ref)
      return branch ? COPY.fromBranch(branch.name, branch.commit.slice(0, 7)) : COPY.fromRef(start.ref)
    }
    case 'branch':
      return COPY.checkout(start.branch)
    case 'reuse':
      return COPY.reuse(start.name)
  }
}

/** Reads the base each time it is asked for, so the menu shows HEAD as it is now; a reply for another project is dropped. */
function useWorktreeBase(projectId: string) {
  const api = useApi()
  const [held, setHeld] = useState<{ projectId: string; base: BaseState }>()
  const asked = useRef(0)
  const base = held?.projectId === projectId ? held.base : undefined
  const read = useCallback(() => {
    const ask = ++asked.current
    const settle = (next: BaseState) => {
      if (asked.current === ask) setHeld({ projectId, base: next })
    }
    setHeld(previous =>
      previous?.projectId === projectId && previous.base.state === 'ready' ? previous : { projectId, base: { state: 'reading' } },
    )
    void api<WorktreeBase>(`workspaces/${encodeURIComponent(projectId)}/worktree`).then(
      reply => {
        settle({ state: 'ready', base: reply })
      },
      (cause: unknown) => {
        settle({ state: 'refused', message: errorMessage(cause) })
      },
    )
  }, [projectId, api])
  return { base, read }
}

/**
 * What stays behind, then where it starts; a refusal says only why, as the item's reason. The line is one line
 * that ends in an ellipsis, so the warning goes first and a long branch name is what gets cut. A reused worktree keeps
 * what it has, so it has no warning.
 */
function worktreeLine(base: BaseState | undefined, start: WorktreeStart): string | undefined {
  if (base?.state === 'refused') return undefined
  const words = startWords(start, base?.state === 'ready' ? base.base : undefined)
  if (start.from === 'reuse') return words
  // The warning first: a long branch name is what the ellipsis cuts, never the warning.
  return `${WORKTREE_COPY.uncommitted} · ${words ?? COPY.readingBranch}`
}

/**
 * Keep edits local until Done. A dismissed picker must never change the next message's folders.
 */
function RepositoryPicker({
  project,
  folders,
  selectionKey,
  current,
  onBack,
  onPick,
}: {
  project: WorkspaceInfo
  folders: WorktreeFolderBase[]
  selectionKey: string
  current: Extract<WorktreeStart, { from: 'selected-head' }> | undefined
  onBack: () => void
  onPick: (start: WorktreeStart) => void
}) {
  const close = useLayerClose()
  const repositories = folders.filter(folder => folder.status === 'ready')
  const all = repositories.map(folder => folder.folderId)
  const stale = current && (current.selectionKey !== selectionKey || current.folderIds.some(id => !all.includes(id)))
  const [checked, setChecked] = useState(() => new Set(stale ? [] : (current?.folderIds ?? all)))
  const selected = all.filter(id => checked.has(id))
  const allChecked = selected.length === all.length
  const labels = projectFolderLabels(project.folders ?? [])
  const first = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    first.current?.focus({ preventScroll: true })
  }, [])
  return (
    <div className="permission-list worktree-repositories">
      <header className="permission-list-head">
        <IconButton size="xs" icon={ChevronLeftGlyph} label={COPY.back} onClick={onBack} />
        <span>{COPY.choose}</span>
        <Button size="xs" variant="ghost" onClick={() => setChecked(new Set(allChecked ? [] : all))}>
          {allChecked ? COPY.clear : COPY.all}
        </Button>
      </header>
      <div className="worktree-start-list" role="group" aria-label={COPY.choose}>
        {repositories.map((repo, index) => {
          const id = repo.folderId
          const name = escapeHiddenCharacters(labels[project.folders?.findIndex(folder => folder.id === id) ?? -1] ?? repo.name)
          const branch = escapeHiddenCharacters(repo.branch ?? repo.commit?.slice(0, 7) ?? '')
          return (
            <Tooltip key={id} content={`${name} · ${branch}`}>
              <label className="worktree-start-row">
                <Checkbox
                  ref={index === 0 ? first : undefined}
                  aria-label={name}
                  aria-description={branch}
                  checked={checked.has(id)}
                  onChange={() => {
                    const next = new Set(checked)
                    if (next.has(id)) next.delete(id)
                    else next.add(id)
                    setChecked(next)
                  }}
                />
                <span className="worktree-start-label">{name}</span>
                <span className="worktree-start-meta">{branch}</span>
              </label>
            </Tooltip>
          )
        })}
      </div>
      <p className="permission-list-note">{!selected.length ? (stale ? COPY.changed : COPY.needOne) : COPY.scope}</p>
      <footer>
        <Button
          size="sm"
          variant="secondary"
          disabled={!selected.length}
          tooltip={!selected.length ? COPY.needOne : undefined}
          onClick={() => {
            // Even an explicit Select all refers only to the folders the person saw in this picker.
            onPick({ from: 'selected-head', folderIds: selected, selectionKey })
            close()
          }}>
          {COPY.apply(selected.length)}
        </Button>
      </footer>
    </div>
  )
}

/**
 * 当前文件夹 / 新工作树, for a new session in a Git project. The second says where it starts and that uncommitted
 * changes stay behind; a project where the Host cannot make one has it disabled with the Host's reason. With `starts`,
 * 其他起点… picks another branch or commit, an existing branch to check out, or a worktree to reuse.
 */
export function FolderControl({
  project,
  worktree,
  onWorktree,
  disabled,
  variant = 'inline',
  size = 'xs',
  branch,
  starts = false,
  repositories = starts,
  switchBranch = false,
}: {
  project: WorkspaceInfo
  /** In the status line: the project's branch, shown while the session would start in the project folder. */
  branch?: string | undefined
  worktree: WorktreeStart | undefined
  onWorktree: (worktree: WorktreeStart | undefined) => void
  disabled: boolean
  variant?: 'inline' | 'row'
  /** Inline only: `sm` beside other full-size pickers (a dialog's fields), `xs` in the quiet line under the input. */
  size?: 'sm' | 'xs'
  /** Offers start points other than the folder's HEAD. */
  starts?: boolean
  /** Only for starts that carry a structured worktree selection through to the Host. */
  repositories?: boolean
  /** The branch is a control that switches the project folder's branch (this device may). */
  switchBranch?: boolean
}) {
  const { base, read } = useWorktreeBase(project.id)
  const [choosing, setChoosing] = useState<'start' | 'repositories'>()
  // Picked earlier: a start other than HEAD is named beside it, and a refusal is known, without opening the menu.
  const picked = worktree !== undefined
  useEffect(() => {
    if (picked) read()
  }, [picked, read])
  const value: Where = picked ? 'worktree' : 'folder'
  const start = worktree ?? HEAD_START
  const selection = start.from === 'selected-head' ? start : undefined
  const preview = base?.state === 'ready' ? base.base : undefined
  const candidates = preview?.folders?.filter(folder => folder.status === 'ready') ?? []
  const canSelect = repositories && !!preview?.selectionKey && candidates.length > 0 && (start.from === 'head' || !!selection)
  const details = preview?.folders?.filter(folder => !canSelect || folder.status !== 'ready')
  const total = candidates.length
  const selectedCount = selection?.folderIds.length ?? total
  const caption =
    picked && canSelect && total >= selectedCount && total > 1
      ? COPY.selection(selectedCount, total)
      : selection
        ? `${WORKTREE_COPY.worktree} · ${COPY.selected(selectedCount)}`
        : undefined
  const line = worktreeLine(base, start)
  const picker = (
    <ValuePicker<Where>
      label={COPY.folderLabel}
      frosted={!choosing}
      variant={variant}
      {...(variant === 'row' ? { className: 'new-sheet-row' } : { size, menuChevron: size === 'sm' })}
      leading={picked ? FolderGit2 : FolderGlyph}
      value={value}
      {...(caption ? { valueText: caption } : {})}
      disabled={disabled}
      width="md"
      align="start"
      // The folder's name is the headline's; where it is on disk is what the hover adds.
      {...(picked ? {} : { hint: escapeHiddenCharacters(middleEllipsis(project.path, 44)) })}
      onOpenChange={open => {
        if (open) read()
        else setChoosing(undefined)
      }}
      options={[
        { value: 'folder', label: WORKTREE_COPY.folder, description: WORKTREE_COPY.folderLine },
        {
          value: 'worktree',
          label: WORKTREE_COPY.worktree,
          ...(line ? { description: escapeHiddenCharacters(line) } : {}),
          ...(base?.state === 'refused' ? { disabledReason: base.message } : {}),
        },
      ]}
      footer={
        <div className="worktree-footer">
          {canSelect && <MenuFooterLink onClick={() => setChoosing('repositories')}>{COPY.choose}</MenuFooterLink>}
          {!!details?.length && !selection && (
            <div className="worktree-bundle-preview" aria-label={COPY.folderLabel}>
              {details.map(folder => (
                <div key={folder.folderId} className="worktree-bundle-preview-row" data-status={folder.status}>
                  <span className="worktree-bundle-preview-name">{escapeHiddenCharacters(folder.name)}</span>
                  <span className="worktree-bundle-preview-meta">
                    {folder.status === 'ready'
                      ? escapeHiddenCharacters(folder.branch ?? folder.commit?.slice(0, 7) ?? '')
                      : folder.status === 'non-git'
                        ? COPY.nonGitShared
                        : folder.status === 'shared-repo'
                          ? COPY.sameRepoShared
                          : COPY.blocked}
                  </span>
                </div>
              ))}
            </div>
          )}
          {selection && (
            <MenuFooterLink closes onClick={() => onWorktree(HEAD_START)}>
              {COPY.reset}
            </MenuFooterLink>
          )}
          {starts && !selection && base?.state !== 'refused' && (
            <MenuFooterLink
              onClick={() => {
                setChoosing('start')
              }}>
              {WORKTREE_COPY.otherStart}
            </MenuFooterLink>
          )}
          <BriefHint brief={WORKTREE_COPY.shared} className="model-note" />
        </div>
      }
      panel={
        choosing === 'repositories' && preview?.selectionKey && preview.folders ? (
          <RepositoryPicker
            key={preview.selectionKey}
            project={project}
            folders={preview.folders}
            selectionKey={preview.selectionKey}
            current={selection}
            onBack={() => setChoosing(undefined)}
            onPick={onWorktree}
          />
        ) : choosing === 'start' ? (
          <WorktreeStartPanel
            key={project.id}
            projectId={project.id}
            base={base}
            current={worktree}
            onBack={() => {
              setChoosing(undefined)
            }}
            onPick={next => {
              setChoosing(undefined)
              onWorktree(next)
            }}
          />
        ) : undefined
      }
      onValueChange={next => {
        // Choosing 新工作树 again keeps the start point picked under 其他起点….
        onWorktree(next === 'worktree' ? (worktree ?? HEAD_START) : undefined)
      }}
    />
  )
  if (variant === 'row') return picker
  // In the line under the input: the choice is the folder segment. A new worktree starts at the folder's HEAD unless the
  // person picked another start, so only that one is said beside it; the list says both.
  const words = start.from !== 'head' && !selection ? startWords(start, preview) : undefined
  return (
    <>
      <StatusSegment kind="folder">{picker}</StatusSegment>
      {words ? (
        <BranchSegment branch={words} base />
      ) : (
        !picked && branch && <ProjectBranch projectId={project.id} branch={branch} switchable={switchBranch} />
      )}
    </>
  )
}

/** A project folder's branch in the status line: a control that switches it where this device may, else the name. */
function ProjectBranch({ projectId, branch, switchable }: { projectId: string; branch: string; switchable: boolean }) {
  if (!switchable) return <BranchSegment branch={branch} />
  return (
    <StatusSegment kind="branch">
      <BranchSwitch projectId={projectId} branch={branch} variant="status" />
    </StatusSegment>
  )
}
