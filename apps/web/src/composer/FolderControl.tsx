import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderGit2 } from 'lucide-react'
import type { WorkspaceInfo, WorktreeBase, WorktreeStart } from '@latch-code/protocol'
import { MenuFooterLink, ValuePicker, FolderGlyph } from '@latch-code/ui'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { middleEllipsis } from '../format.ts'
import { BriefHint } from './BriefHint.tsx'
import { BranchSwitch } from './BranchSwitch.tsx'
import { BranchSegment, StatusSegment } from './ComposerStatus.tsx'
import { WorktreeStartPanel } from './WorktreeStartPanel.tsx'
import { defineCopy } from '../core/i18n.ts'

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
  /** The branch is a control that switches the project folder's branch (this device may). */
  switchBranch?: boolean
}) {
  const { base, read } = useWorktreeBase(project.id)
  const [choosing, setChoosing] = useState(false)
  // Picked earlier: a start other than HEAD is named beside it, and a refusal is known, without opening the menu.
  const picked = worktree !== undefined
  useEffect(() => {
    if (picked) read()
  }, [picked, read])
  const value: Where = picked ? 'worktree' : 'folder'
  const start = worktree ?? HEAD_START
  const line = worktreeLine(base, start)
  const picker = (
    <ValuePicker<Where>
      label={COPY.folderLabel}
      frosted={!choosing}
      variant={variant}
      {...(variant === 'row' ? { className: 'new-sheet-row' } : { size, menuChevron: size === 'sm' })}
      leading={picked ? FolderGit2 : FolderGlyph}
      value={value}
      disabled={disabled}
      width="md"
      align="start"
      // The folder's name is the headline's; where it is on disk is what the hover adds.
      {...(picked ? {} : { hint: escapeHiddenCharacters(middleEllipsis(project.path, 44)) })}
      onOpenChange={open => {
        if (open) read()
        else setChoosing(false)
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
          {base?.state === 'ready' && base.base.folders && base.base.folders.length > 1 && (
            <div className="worktree-bundle-preview" aria-label={COPY.folderLabel}>
              {base.base.folders.map(folder => (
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
          {starts && base?.state !== 'refused' && (
            <MenuFooterLink
              onClick={() => {
                setChoosing(true)
              }}>
              {WORKTREE_COPY.otherStart}
            </MenuFooterLink>
          )}
          <BriefHint brief={WORKTREE_COPY.shared} className="model-note" />
        </div>
      }
      panel={
        choosing ? (
          <WorktreeStartPanel
            key={project.id}
            projectId={project.id}
            base={base}
            current={worktree}
            onBack={() => {
              setChoosing(false)
            }}
            onPick={next => {
              setChoosing(false)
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
  const words = start.from !== 'head' ? startWords(start, base?.state === 'ready' ? base.base : undefined) : undefined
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
