import { errorText } from '../http-util.ts'
import { OUT_PATH_CHARS, type TeamMemberRecord, type TeamMergeCheck, type TeamRecord, type TeamStore } from '../teams.ts'
import type { BranchConflicts } from '../worktrees.ts'

export interface TeamMergeEnv {
  store: Pick<TeamStore, 'update'>
  now: () => number
  /** Logs `text` once per `key`. */
  log: (key: string, text: string) => void
  /** The files a session's settled turns changed, by the Host's record; undefined when it cannot be read. */
  files: (sessionId: string) => Promise<readonly { path: string }[] | undefined>
  /** A trial merge of these branches in the project's repository. */
  mergeCheck: (projectId: string, branches: readonly string[]) => Promise<BranchConflicts>
  /** Files left uncommitted in a session's own worktree; undefined when it has none or it cannot be read. */
  uncommitted: (sessionId: string) => Promise<number | undefined>
}

/** The results wait for the check at most this long; past it they go with the check marked as failed. */
export const MERGE_WAIT_MS = 60_000
const PAIR_FILES = 20

type Pair = NonNullable<TeamMergeCheck['overlaps']>[number]

/** Every two members, in roster order, with the files `meet` finds for them; pairs with none are left out. */
function pairsOf(members: readonly TeamMemberRecord[], meet: (a: TeamMemberRecord, b: TeamMemberRecord) => string[]): Pair[] {
  const pairs: Pair[] = []
  for (let at = 0; at < members.length; at++)
    for (let next = at + 1; next < members.length; next++) {
      const files = meet(members[at]!, members[next]!)
        .filter(path => path.length > 0 && path.length <= OUT_PATH_CHARS)
        .slice(0, PAIR_FILES)
      if (files.length) pairs.push({ items: [members[at]!.itemId, members[next]!.itemId], files })
    }
  return pairs
}

/** Every member with a session, whichever round it last took part in: a later round is checked against the others too. */
const checkedMembers = (team: Pick<TeamRecord, 'members'>) => team.members.filter(member => member.sessionId)

/** The check stands for the team's work: it was made once every member with a session had ended. */
export function mergeFresh(team: Pick<TeamRecord, 'members' | 'merge'>): boolean {
  const merge = team.merge
  return merge !== undefined && checkedMembers(team).every(member => (member.endedAt ?? '') <= merge.at)
}

/** The check without what concerns members the lead may not read (private while it is not). */
export function mergeFor(merge: TeamMergeCheck, withheld: ReadonlySet<string>): TeamMergeCheck {
  const pairs = (list: readonly Pair[] | undefined) => list?.filter(pair => !pair.items.some(itemId => withheld.has(itemId)))
  const overlaps = pairs(merge.overlaps)
  const conflicts = pairs(merge.conflicts)
  const unchecked = merge.unchecked?.filter(entry => !withheld.has(entry.itemId))
  return {
    at: merge.at,
    ...(overlaps?.length ? { overlaps } : {}),
    ...(conflicts?.length ? { conflicts } : {}),
    ...(unchecked?.length ? { unchecked } : {}),
    ...(merge.skipped ? { skipped: merge.skipped } : {}),
    ...(merge.gitBranches ? { gitBranches: merge.gitBranches } : {}),
  }
}

/**
 * The check of the team's work before a round's results go back, made once per round on its own, outside the sweep,
 * over every member with a session (a member sent more in a later round is checked against the rest again): the files
 * two members both changed, from the Host's record of their turns, and the files Git finds conflicting when it merges
 * their committed work two at a time, without touching any branch or work tree. A check that fails or outlasts
 * `MERGE_WAIT_MS`, Git or the records it reads, is recorded as failed, so the results never wait on it for good.
 */
export function createTeamMerge(env: TeamMergeEnv) {
  const checking = new Set<string>()

  async function made(team: TeamRecord, projectId: string): Promise<Omit<TeamMergeCheck, 'at'>> {
    const members = checkedMembers(team)
    const changed = new Map<string, Set<string>>()
    for (const member of members) {
      const files = await env.files(member.sessionId!)
      if (files?.length) changed.set(member.itemId, new Set(files.map(file => file.path)))
    }
    const branched = members.filter(member => member.branch)
    const git: BranchConflicts | undefined = branched.length
      ? await env
          .mergeCheck(
            projectId,
            branched.map(member => member.branch!),
          )
          .catch(() => ({ skipped: 'failed' as const }))
      : undefined
    const byBranch = new Map(branched.map(member => [member.branch!, member.itemId]))
    const conflicted = new Map<string, Set<string>>()
    if (git && 'pairs' in git)
      for (const pair of git.pairs) {
        const a = byBranch.get(pair.a)
        const b = byBranch.get(pair.b)
        if (a && b) conflicted.set(`${a}\n${b}`, new Set(pair.files)).set(`${b}\n${a}`, new Set(pair.files))
      }
    const conflicts = pairsOf(members, (a, b) => [...(conflicted.get(`${a.itemId}\n${b.itemId}`) ?? [])].sort())
    // Files Git already names for the pair are said once, as a conflict.
    const overlaps = pairsOf(members, (a, b) => {
      const mine = changed.get(a.itemId)
      const theirs = changed.get(b.itemId)
      const known = conflicted.get(`${a.itemId}\n${b.itemId}`)
      return mine && theirs ? [...mine].filter(path => theirs.has(path) && !known?.has(path)).sort() : []
    })
    const unchecked: NonNullable<TeamMergeCheck['unchecked']> = []
    if (branched.length)
      for (const member of members) {
        if (!member.branch) {
          unchecked.push({ itemId: member.itemId, reason: 'no-branch' })
          continue
        }
        const count = await env.uncommitted(member.sessionId!).catch(() => undefined)
        if (count) unchecked.push({ itemId: member.itemId, reason: 'uncommitted', count })
        else if (git && 'without' in git && git.without.includes(member.branch))
          unchecked.push({ itemId: member.itemId, reason: 'no-commits' })
      }
    return {
      ...(overlaps.length ? { overlaps } : {}),
      ...(conflicts.length ? { conflicts } : {}),
      ...(unchecked.length ? { unchecked } : {}),
      ...(git && 'skipped' in git ? { skipped: git.skipped } : {}),
      ...(git && 'checked' in git && git.checked.length >= 2 ? { gitBranches: git.checked.length } : {}),
    }
  }

  /**
   * Whether the round's check is on record; when it is not, it is begun once and the caller tries again on a later
   * look. It is made as of now: every member of the round has ended, so a member that ends after it makes it stale.
   */
  function ready(team: TeamRecord, projectId: string): boolean {
    if (mergeFresh(team)) return true
    if (checking.has(team.id)) return false
    checking.add(team.id)
    const at = new Date(env.now()).toISOString()
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<Omit<TeamMergeCheck, 'at'>>(done => {
      timer = setTimeout(() => done({ skipped: 'failed' }), MERGE_WAIT_MS)
      timer.unref?.()
    })
    void Promise.race([made(team, projectId), deadline])
      .finally(() => clearTimeout(timer))
      .catch(error => {
        env.log(`${team.id}:merge`, `团队 ${team.id} 的合并检查没有完成：${errorText(error)}`)
        return { skipped: 'failed' as const }
      })
      .then(check =>
        env.store.update(team.id, row => {
          if (row.state !== 'returning') return false
          row.merge = { at, ...check }
        }),
      )
      .catch(error => env.log(`${team.id}:merge-record`, `团队 ${team.id} 的合并检查没有记下：${errorText(error)}`))
      .finally(() => checking.delete(team.id))
    return false
  }

  return { ready }
}
