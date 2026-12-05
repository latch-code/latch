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

/** `gh` on this Mac, as `GET /github/status` answers: never more than host names and the logins on them. */
export interface GitHubCliStatus {
  gh: 'missing' | 'logged-out' | 'ready'
  hosts: GitHubCliHost[]
}
export interface GitHubCliHost {
  host: string
  login?: string
}
