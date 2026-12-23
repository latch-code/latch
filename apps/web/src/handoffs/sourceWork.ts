import type { GitDeliveryState } from '@latch-code/protocol'

/**
 * What the source session's repository holds that a handoff does not carry: the destination starts from its own HEAD
 * with the brief, so anything uncommitted or unpushed here stays here.
 */
export interface SourceWork {
  /** Distinct files with staged, unstaged, untracked or conflicted changes. */
  uncommitted: number
  /** Commits the branch's remote counterpart lacks; undefined when the branch was never pushed. */
  unpushed: number | undefined
  /** A remote exists, the branch has commits of its own, and it has no upstream or remote branch of its name. */
  neverPushed: boolean
  /** HEAD's full commit, to compare with the destination's baseline. */
  head?: string
}

export function sourceWork(state: GitDeliveryState): SourceWork {
  const files = new Set<string>()
  for (const file of state.staged) files.add(file.path)
  for (const file of state.unstaged) files.add(file.path)
  for (const path of state.untracked) files.add(path)
  for (const path of state.conflicted) files.add(path)
  const upstream = state.upstream !== undefined
  // A fresh worktree branch with nothing on it yet, or a repository without a remote, has nothing a push would carry.
  const neverPushed =
    !upstream
    && state.remoteBranch === undefined
    && state.branch !== undefined
    && state.head !== undefined
    && state.remote !== undefined
    && (state.base === undefined || state.base.ahead > 0)
  const unpushed = upstream ? state.ahead : state.remoteBranch?.ahead
  return {
    // Entries past the Host's list cap are files too.
    uncommitted: files.size + (state.more ?? 0),
    unpushed,
    neverPushed,
    ...(state.head ? { head: state.head } : {}),
  }
}

/**
 * The repositories of one session as one answer. Counts add up. HEAD is kept only for a single repository: with several,
 * no one commit stands for the session, and comparing it with the destination's would compare two different repositories.
 */
export function combineSourceWork(works: readonly SourceWork[]): SourceWork | undefined {
  if (works.length === 0) return undefined
  if (works.length === 1) return works[0]
  const counted = works.filter(work => work.unpushed !== undefined)
  return {
    uncommitted: works.reduce((sum, work) => sum + work.uncommitted, 0),
    unpushed: counted.length ? counted.reduce((sum, work) => sum + (work.unpushed ?? 0), 0) : undefined,
    neverPushed: works.some(work => work.neverPushed),
  }
}

/** Whether anything here would be left behind: the only case in which the handoff says so. */
export function leavesWorkBehind(work: SourceWork): boolean {
  return work.uncommitted > 0 || (work.unpushed ?? 0) > 0 || work.neverPushed
}

/** Same commit, by full hash or by a short hash that prefixes the full one. */
export function sameCommit(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false
  const [x, y] = [a.toLowerCase(), b.toLowerCase()]
  return x.length <= y.length ? y.startsWith(x) : x.startsWith(y)
}
