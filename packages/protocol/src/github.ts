/**
 * An Agent's GitHub connection: the repositories it watches and what the Host knows of `gh` on this Mac. Latch runs the
 * person's own `gh`; it never installs it, logs it in or reads its token.
 */

/** How many repositories one Agent may watch. */
export const GITHUB_REPOS_MAX = 16
/** The host a repository without one is on. */
export const GITHUB_DEFAULT_HOST = 'github.com'
/** Where `gh` comes from; Latch only links to it. */
export const GITHUB_CLI_INSTALL_URL = 'https://cli.github.com'
/** The command the person runs to log `gh` in; Latch never runs it. */
export const GITHUB_CLI_LOGIN_COMMAND = 'gh auth login'

const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
/** A host name with at least one dot, lower case. */
const HOST = new RegExp(`^(?=.{1,253}$)${HOST_LABEL}(?:\\.${HOST_LABEL})+$`, 'u')
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/u
const NAME = /^(?!\.)(?!.*\.git$)[A-Za-z0-9_.-]{1,100}$/u
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/u

/** A repository on a GitHub host. `owner/name` as people write it; compared without regard to case. */
export interface GitHubRepoRef {
  host: string
  owner: string
  name: string
}

/** An issue or pull request of a repository. `kind` is absent when only the number is known. */
export interface GitHubItemRef extends GitHubRepoRef {
  number: number
  kind?: 'issue' | 'pull'
}

export type GitHubIssueReason = 'completed' | 'not-planned' | 'reopened' | 'duplicate'

/** Read-only metadata summary for a linked GitHub pull request or issue, resolved via the person's own `gh`. */
export interface GitHubItemSummary extends GitHubRepoRef {
  kind: 'pull' | 'issue'
  number: number
  title: string
  state: 'open' | 'closed' | 'merged'
  draft?: boolean
  stateReason?: GitHubIssueReason
  reviewDecision?: 'approved' | 'changes-requested' | 'review-required'
  author?: string
  additions?: number
  deletions?: number
  changedFiles?: number
  base?: string
  head?: string
  updatedAt?: string
}

/** A recognized destination on a GitHub host for inline link decoration and preview cards. */
export type GitHubLinkRef =
  | (GitHubRepoRef & { kind: 'pull'; number: number })
  | (GitHubRepoRef & { kind: 'issue'; number: number })
  | (GitHubRepoRef & { kind: 'commit'; sha: string })
  | (GitHubRepoRef & { kind: 'code'; ref: string; path: string; line?: number; endLine?: number })
  | (GitHubRepoRef & { kind: 'compare'; spec: string })
  | (GitHubRepoRef & { kind: 'actions'; runId?: string; jobId?: string })
  | (GitHubRepoRef & { kind: 'repo'; subpath?: string })

export function githubHostName(value: string): boolean {
  return HOST.test(value)
}
export function githubLogin(value: string): boolean {
  return LOGIN.test(value)
}

/**
 * `owner/name` (on github.com) or `host/owner/name`, as typed: surrounding space trimmed, the host lower case. Anything
 * else (a URL, a path, a name GitHub would not take) is undefined.
 */
export function parseGitHubRepo(text: string): GitHubRepoRef | undefined {
  const parts = text.trim().split('/')
  if (parts.length !== 2 && parts.length !== 3) return undefined
  const [host, owner, name] =
    parts.length === 3 ? [parts[0]!.toLowerCase(), parts[1]!, parts[2]!] : [GITHUB_DEFAULT_HOST, parts[0]!, parts[1]!]
  if (!HOST.test(host) || !OWNER.test(owner) || !NAME.test(name)) return undefined
  return { host, owner, name }
}

/** The stored form: `owner/name` on github.com, `host/owner/name` elsewhere. */
export function githubRepoText(repo: GitHubRepoRef): string {
  return repo.host === GITHUB_DEFAULT_HOST ? `${repo.owner}/${repo.name}` : `${repo.host}/${repo.owner}/${repo.name}`
}

/** One key for the same repository however it was written: GitHub compares owners and names without regard to case. */
export function githubRepoKey(repo: GitHubRepoRef): string {
  return `${repo.host}/${repo.owner}/${repo.name}`.toLowerCase()
}

/** The list as stored: each entry in its stored form, the first of any repeats kept; undefined when one is not a repository. */
export function normalizeGitHubRepos(values: readonly string[]): string[] | undefined {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    const repo = parseGitHubRepo(value)
    if (!repo) return undefined
    const key = githubRepoKey(repo)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(githubRepoText(repo))
  }
  return out
}

const ITEM_URL =
  /^https:\/\/([A-Za-z0-9.-]{1,253})\/([A-Za-z0-9_-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/(issues|pull)\/([1-9]\d{0,8})(?:\/(?:files|commits|checks))?\/?(?:#[A-Za-z0-9_-]{0,100})?$/u

/** An issue or pull request URL on a GitHub host, whole: no query, at most a known tab and an anchor after the number. */
export function parseGitHubItemUrl(url: string): GitHubItemRef | undefined {
  const match = ITEM_URL.exec(url.trim())
  if (!match) return undefined
  const repo = parseGitHubRepo(`${match[1]!.toLowerCase()}/${match[2]!}/${match[3]!}`)
  const number = Number(match[5])
  if (!repo || !Number.isSafeInteger(number)) return undefined
  return { ...repo, number, kind: match[4] === 'pull' ? 'pull' : 'issue' }
}

const ITEM_IN_TEXT = /https:\/\/[A-Za-z0-9.-]{1,253}\/[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_.-]{1,100}\/(?:issues|pull)\/[1-9]\d{0,8}(?![\d])/gu

/** The issue and pull request URLs a text names, at most `limit` of them. */
export function githubItemsInText(text: string, limit = 32): GitHubItemRef[] {
  const out: GitHubItemRef[] = []
  for (const match of text.matchAll(ITEM_IN_TEXT)) {
    const item = parseGitHubItemUrl(match[0])
    if (item) out.push(item)
    if (out.length >= limit) break
  }
  return out
}

/** Whether two references name the same repository. */
export function sameGitHubRepo(a: GitHubRepoRef, b: GitHubRepoRef): boolean {
  return githubRepoKey(a) === githubRepoKey(b)
}

/** Canonical lookup key for a pull request or issue summary. */
export function githubItemSummaryKey(item: Pick<GitHubItemSummary, 'host' | 'owner' | 'name' | 'kind' | 'number'>): string {
  return `${githubRepoKey(item)}#${item.kind}:${item.number}`
}

const RESERVED_GITHUB_OWNERS = new Set([
  'about',
  'codespaces',
  'collections',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'gist',
  'issues',
  'login',
  'marketplace',
  'new',
  'notifications',
  'orgs',
  'pricing',
  'pulls',
  'search',
  'security',
  'settings',
  'signup',
  'sponsors',
  'topics',
  'trending',
  'users',
])

const GITHUB_WEB_URL =
  /^https:\/\/([A-Za-z0-9.-]{1,253})(\/[^?#\\\u0000-\u001f\u007f]*)?(?:\?[^#\\\u0000-\u001f\u007f]*)?(?:#([^\\\u0000-\u001f\u007f]*))?$/iu
const BLOB_LINES = /^L([1-9]\d{0,7})(?:C\d{1,6})?(?:-L?([1-9]\d{0,7})(?:C\d{1,6})?)?$/iu

function decodeUrlSegment(segment: string): string {
  try {
    const decoded = decodeURIComponent(segment)
    return /[\u0000-\u001f\u007f]/u.test(decoded) ? segment : decoded
  } catch {
    return segment
  }
}

/**
 * Classifies a safe HTTPS URL on a GitHub host (default port, no credentials) into pull request, issue, commit,
 * code blob (with `#L10-L20` line range), branch comparison, Actions run, or repository page.
 */
export function parseGitHubLinkUrl(url: string): GitHubLinkRef | undefined {
  const match = GITHUB_WEB_URL.exec(url.trim())
  if (!match) return undefined
  const host = match[1]!.toLowerCase()
  const segments = (match[2] ?? '').split('/').filter(Boolean)
  if (segments.length < 2) return undefined
  const [owner, rawName, ...rest] = segments
  if (host === GITHUB_DEFAULT_HOST && RESERVED_GITHUB_OWNERS.has(owner!.toLowerCase())) return undefined
  const repo = parseGitHubRepo(`${host}/${owner!}/${rawName!}`)
  if (!repo) return undefined
  const section = rest[0]?.toLowerCase()
  if ((section === 'pull' || section === 'issues') && rest[1] && /^[1-9]\d{0,8}$/u.test(rest[1])) {
    const number = Number(rest[1])
    if (Number.isSafeInteger(number)) return { ...repo, kind: section === 'pull' ? 'pull' : 'issue', number }
  }
  if (section === 'commit' && rest[1] && /^[0-9a-f]{7,64}$/iu.test(rest[1])) {
    return { ...repo, kind: 'commit', sha: rest[1].toLowerCase() }
  }
  if (section === 'blob' && rest.length >= 3) {
    const ref = decodeUrlSegment(rest[1]!)
    const path = rest.slice(2).map(decodeUrlSegment).join('/')
    const lineMatch = match[3] ? BLOB_LINES.exec(match[3]) : null
    const start = lineMatch ? Number(lineMatch[1]) : undefined
    const finish = lineMatch?.[2] ? Number(lineMatch[2]) : undefined
    const line = start && Number.isSafeInteger(start) ? start : undefined
    const endLine = line && finish && Number.isSafeInteger(finish) && finish >= line ? finish : undefined
    return {
      ...repo,
      kind: 'code',
      ref,
      path,
      ...(line ? { line } : {}),
      ...(line && endLine && endLine > line ? { endLine } : {}),
    }
  }
  if (section === 'compare' && rest.length >= 2) {
    return { ...repo, kind: 'compare', spec: rest.slice(1).map(decodeUrlSegment).join('/') }
  }
  if (section === 'actions') {
    if (rest[1]?.toLowerCase() === 'runs' && rest[2] && /^[1-9]\d{0,19}$/u.test(rest[2])) {
      const jobId = rest[3]?.toLowerCase() === 'job' && rest[4] && /^[1-9]\d{0,19}$/u.test(rest[4]) ? rest[4] : undefined
      return { ...repo, kind: 'actions', runId: rest[2], ...(jobId ? { jobId } : {}) }
    }
    return { ...repo, kind: 'actions' }
  }
  const subpath = rest.length ? rest.map(decodeUrlSegment).join('/') : undefined
  return { ...repo, kind: 'repo', ...(subpath ? { subpath } : {}) }
}

/** `gh` on this Mac, as `GET /github/status` answers: never more than host names and the logins on them. */
export interface GitHubCliStatus {
  gh: 'missing' | 'logged-out' | 'ready'
  hosts: GitHubCliHost[]
}
export interface GitHubCliHost {
  host: string
  login?: string
}

/** GitHub label names are at most this long. */
export const GITHUB_LABEL_MAX = 50
/** The label 「Issue 打上标签」 starts with. */
export const GITHUB_WAKE_LABEL_DEFAULT = 'agent'

/**
 * A label name as an Agent's wake setting stores it: trimmed, 1–`GITHUB_LABEL_MAX` characters, no control character, and
 * no comma (the issues API reads a comma as a second label). Undefined for anything else.
 */
export function githubLabelName(value: string): string | undefined {
  const label = value.trim()
  if (!label || [...label].length > GITHUB_LABEL_MAX || /[\p{Cc}\p{Zl}\p{Zp},]/u.test(label)) return undefined
  return label
}

/**
 * What on GitHub starts one of this Agent's turns by itself, in the repositories it watches (`githubRepos`). Each is off
 * while absent. Only an Agent with GitHub on and at least one watched repository can hold any.
 */
export interface AgentWakeOn {
  /** Someone asked the person's own GitHub account to review a pull request (never one the person wrote). */
  reviewRequested?: true
  /** A check on the default branch's head commit failed: once per commit. */
  ciFailed?: true
  /** An open issue carries this label (`githubLabelName`). */
  issueLabel?: string
}

/** Whether any event is switched on. */
export function agentWakesOn(wakeOn: AgentWakeOn | undefined): boolean {
  return !!wakeOn && (!!wakeOn.reviewRequested || !!wakeOn.ciFailed || wakeOn.issueLabel !== undefined)
}

export type GitHubWakeKind = 'review' | 'ci' | 'issue'

/**
 * A session GitHub started (`TaskSummary.wake`): what happened and where. `repo` is in its stored form; `number` is the
 * pull request or issue, absent for a CI failure. The Host builds `url` from the validated repository and number, never
 * from text GitHub returned.
 */
export interface SessionWake {
  source: 'github'
  kind: GitHubWakeKind
  repo: string
  number?: number
  url: string
}

/**
 * The page a wake points at: the pull request, the issue, or the repository's Actions page for a CI failure. Undefined
 * when `repo` is not a repository.
 */
export function githubWakeUrl(kind: GitHubWakeKind, repoText: string, number?: number): string | undefined {
  const repo = parseGitHubRepo(repoText)
  if (!repo) return undefined
  const base = `https://${repo.host}/${repo.owner}/${repo.name}`
  if (kind === 'ci') return `${base}/actions`
  if (number === undefined || !Number.isSafeInteger(number) || number < 1) return undefined
  return `${base}/${kind === 'review' ? 'pull' : 'issues'}/${number}`
}

/** Whether `wake.url` is exactly the address its repository, kind and number give: a client links only to that. */
export function sessionWakeLink(wake: SessionWake): string | undefined {
  const url = githubWakeUrl(wake.kind, wake.repo, wake.number)
  return url !== undefined && url === wake.url ? url : undefined
}

/** Why the last look at a repository for wake events failed. */
export type GitHubWakeFailure = 'gh-missing' | 'gh-logged-out' | 'gh-unreachable' | 'gh-not-found' | 'gh-failed'
/** Why an event woke nobody. */
export type GitHubWakeSkip = 'hour-limit' | 'day-limit' | 'not-allowed' | 'start-failed'

/** `GET /github/wakes`: how looking for wake events is going on this Host. Empty lists while all is well. */
export interface GitHubWakeStatus {
  /** Repositories (stored form) whose last look failed, with when the Host looks again. */
  failing: Array<{ repo: string; reason: GitHubWakeFailure; retryAt: string }>
  /** Each Agent's latest event that started nothing, within the last day. */
  skipped: Array<{ agentId: string; reason: GitHubWakeSkip; at: string }>
}

/** Wake-ups one Agent may get: per rolling hour and per rolling day. */
export const GITHUB_WAKES_PER_HOUR = 6
export const GITHUB_WAKES_PER_DAY = 30
