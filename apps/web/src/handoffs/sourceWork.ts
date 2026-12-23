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
  /** No upstream and no remote branch of this name: every local commit on the branch may be unpushed. */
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
  const neverPushed = !upstream && state.remoteBranch === undefined && state.branch !== undefined && state.head !== undefined
  const unpushed = upstream ? state.ahead : state.remoteBranch?.ahead
  return {
    // Entries past the Host's list cap are files too.
    uncommitted: files.size + (state.more ?? 0),
    unpushed,
    neverPushed,
    ...(state.head ? { head: state.head } : {}),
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
