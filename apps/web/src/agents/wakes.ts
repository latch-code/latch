// 「自动开始」 › 「按事件」: the pure parts of the settings and of the chip a woken topic carries.
import {
  GITHUB_LABEL_MAX,
  GITHUB_WAKE_LABEL_DEFAULT,
  GITHUB_WAKES_PER_DAY,
  GITHUB_WAKES_PER_HOUR,
  githubLabelName,
  githubRepoKey,
  parseGitHubRepo,
  sessionWakeLink,
  type AgentWakeOn,
  type CustomAgentSummary,
  type GitHubWakeFailure,
  type GitHubWakeSkip,
  type GitHubWakeStatus,
  type SessionWake,
} from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import type { AgentTemplate } from './templates.ts'

export const WAKE_COPY = defineCopy(
  {
    title: '按事件',
    lead: '发生这些事时它马上开始，不用等定时。',
    limitsBrief: '只查看并汇报',
    limitsDetail: `Latch 用这台 Mac 上你自己的 gh 查看下面列出的仓库，每个仓库每分钟最多一次。这样开始后它只查看并汇报：不能在 GitHub 上评论、打标签或合并，也不会提交代码。每位 Agent 每小时最多这样开始 ${GITHUB_WAKES_PER_HOUR} 次，每天 ${GITHUB_WAKES_PER_DAY} 次；开启时已经存在的事不算。`,
    review: '有人请你审 PR',
    reviewHint: 'GitHub 上有人把你加为 reviewer 时，它先看一遍。',
    ci: '默认分支 CI 失败',
    ciHint: '默认分支最新提交的检查失败时，它先看一遍。同一次提交只开始一次。',
    issue: 'Issue 打上标签',
    issueHint: '打开着的 issue 带上这个标签时，它先看一遍。',
    label: '标签名',
    labelInvalid: `标签名为 1 到 ${GITHUB_LABEL_MAX} 个字符，不能有逗号。`,
    needsGitHub: '需要先开启 GitHub，并列出至少一个仓库。',
    needsRepo: '需要先在 GitHub 里列出至少一个仓库。',
    turnOnGitHub: '开启 GitHub',
    addRepo: '去添加仓库',
    labelSaved: '保存后生效',
    failing: 'GitHub 读不到，稍后再试',
    failed: {
      'gh-missing': '这台 Mac 上找不到 gh（GitHub CLI）。',
      'gh-logged-out': 'gh 没有登录 GitHub。在终端里运行 gh auth login。',
      'gh-unreachable': '连不上 GitHub。',
      'gh-not-found': '找不到这个仓库，或 gh 登录的账号看不到它。',
      'gh-failed': 'gh 没有完成读取。',
    } satisfies Record<GitHubWakeFailure, string>,
    failedRepo: (repo: string, reason: string) => `${repo}：${reason}`,
    skipped: '最近一次事件没有让它开始',
    skippedWhy: {
      'hour-limit': `这一小时已经自动开始 ${GITHUB_WAKES_PER_HOUR} 次，这件事不再补。`,
      'day-limit': `今天已经自动开始 ${GITHUB_WAKES_PER_DAY} 次，这件事不再补。`,
      'not-allowed': '它现在不能在没人确认时自己开始：检查它是否可用，以及「设置」里无人值守运行允许的等级。',
      'start-failed': '这一轮没能开始。之后发生的事仍会让它自动开始。',
    } satisfies Record<GitHubWakeSkip, string>,
    woken: '由 GitHub 事件开始',
    ciThing: (repo: string) => `${repo} CI`,
    wokenBy: (thing: string) => `由 GitHub 事件开始 · ${thing}`,
    openThing: (thing: string) => `由 GitHub 事件开始：在 GitHub 打开 ${thing}`,
  },
  {
    title: 'On events',
    lead: 'It starts right away when one of these happens, without waiting for a schedule.',
    limitsBrief: 'Looks and reports only',
    limitsDetail: `Latch looks at the repositories listed below with your own gh on this Mac, each at most once a minute. Started this way, it only looks and reports: it cannot comment, label or merge on GitHub, and it commits nothing. Each Agent starts this way at most ${GITHUB_WAKES_PER_HOUR} times an hour and ${GITHUB_WAKES_PER_DAY} times a day; what already exists when you switch an event on does not count.`,
    review: 'Someone asks you to review a pull request',
    reviewHint: 'When someone adds you as a reviewer on GitHub, it takes a first look.',
    ci: 'CI fails on the default branch',
    ciHint: 'When a check fails on the newest commit of the default branch, it takes a first look. One commit starts it once.',
    issue: 'An issue gets a label',
    issueHint: 'When an open issue carries this label, it takes a first look.',
    label: 'Label name',
    labelInvalid: `A label name is 1 to ${GITHUB_LABEL_MAX} characters, without commas.`,
    needsGitHub: 'Turn GitHub on and list at least one repository first.',
    needsRepo: 'List at least one repository under GitHub first.',
    turnOnGitHub: 'Turn GitHub on',
    addRepo: 'Add a repository',
    labelSaved: 'Applies after you save',
    failing: 'Cannot read GitHub, trying again later',
    failed: {
      'gh-missing': 'gh (GitHub CLI) was not found on this Mac.',
      'gh-logged-out': 'gh is not logged in to GitHub. Run gh auth login in a terminal.',
      'gh-unreachable': 'GitHub cannot be reached.',
      'gh-not-found': 'This repository was not found, or the account gh is logged in as cannot see it.',
      'gh-failed': 'gh did not finish reading.',
    } satisfies Record<GitHubWakeFailure, string>,
    failedRepo: (repo: string, reason: string) => `${repo}: ${reason}`,
    skipped: 'The latest event did not start it',
    skippedWhy: {
      'hour-limit': `It already started by itself ${GITHUB_WAKES_PER_HOUR} times this hour; this event is not made up later.`,
      'day-limit': `It already started by itself ${GITHUB_WAKES_PER_DAY} times today; this event is not made up later.`,
      'not-allowed': 'It may not start by itself right now: check that it is available, and the level Settings allows for unattended runs.',
      'start-failed': 'The turn could not start. Later events start it as usual.',
    } satisfies Record<GitHubWakeSkip, string>,
    woken: 'Started by a GitHub event',
    ciThing: (repo: string) => `${repo} CI`,
    wokenBy: (thing: string) => `Started by a GitHub event · ${thing}`,
    openThing: (thing: string) => `Started by a GitHub event: open ${thing} on GitHub`,
  },
)

/** The part of an Agent's draft the section reads. */
export interface WakeDraft {
  canUseGitHub?: boolean
  githubRepos?: readonly string[]
  wakeOn?: AgentWakeOn
}

export type WakeEvent = keyof AgentWakeOn

/** The first chat can offer a shortcut to settings. A matching duty never grants repository access or starts a watch. */
export function suggestedWake(
  template: AgentTemplate | undefined,
  agent: Pick<CustomAgentSummary, 'canUseGitHub' | 'wakeOn' | 'workComputer' | 'canAutomate' | 'available'> | undefined,
): WakeEvent | undefined {
  if (!agent?.available || !agent.canAutomate || agent.workComputer || !agent.canUseGitHub) return undefined
  const id = template?.id
  const event = id === 'pr-review' ? 'reviewRequested' : id === 'ci-watch' ? 'ciFailed' : id === 'issue-triage' ? 'issueLabel' : undefined
  return event && agent.wakeOn?.[event] === undefined ? event : undefined
}

/** Whether an event can be switched on: GitHub is on and a repository is listed. Otherwise which of the two is missing. */
export function wakeReadiness(draft: WakeDraft): 'ready' | 'github-off' | 'no-repo' {
  if (!draft.canUseGitHub) return 'github-off'
  return draft.githubRepos?.length ? 'ready' : 'no-repo'
}

/** The setting with its keys in one order however the switches were pressed, so two equal settings compare equal. */
export function orderedWake(wakeOn: AgentWakeOn | undefined): AgentWakeOn | undefined {
  if (!wakeOn) return undefined
  const next: AgentWakeOn = {
    ...(wakeOn.reviewRequested ? { reviewRequested: true as const } : {}),
    ...(wakeOn.ciFailed ? { ciFailed: true as const } : {}),
    ...(wakeOn.issueLabel !== undefined ? { issueLabel: wakeOn.issueLabel } : {}),
  }
  return Object.keys(next).length ? next : undefined
}

/** One switch pressed. The label event starts with the default label. */
export function toggleWake(wakeOn: AgentWakeOn | undefined, event: WakeEvent, on: boolean): AgentWakeOn | undefined {
  const next: AgentWakeOn = { ...wakeOn }
  delete next[event]
  if (on) {
    if (event === 'issueLabel') next.issueLabel = GITHUB_WAKE_LABEL_DEFAULT
    else next[event] = true
  }
  return orderedWake(next)
}

/** The label as typed; the event stays on while the person edits it. */
export function withWakeLabel(wakeOn: AgentWakeOn | undefined, label: string): AgentWakeOn | undefined {
  return orderedWake({ ...wakeOn, issueLabel: label })
}

/**
 * What a save sends: nothing while GitHub is off or no repository is listed (the events go with them), otherwise the
 * setting with its label trimmed. A label that cannot be one is left as typed; `wakeLabelProblem` holds the save.
 */
export function wakeSetting(draft: WakeDraft): AgentWakeOn | undefined {
  if (wakeReadiness(draft) !== 'ready') return undefined
  const wakeOn = orderedWake(draft.wakeOn)
  if (wakeOn?.issueLabel === undefined) return wakeOn
  return { ...wakeOn, issueLabel: githubLabelName(wakeOn.issueLabel) ?? wakeOn.issueLabel }
}

/** Why the form cannot be saved: the label event is on with a label GitHub would not take. */
export function wakeLabelProblem(draft: WakeDraft): string | undefined {
  const label = wakeSetting(draft)?.issueLabel
  return label !== undefined && githubLabelName(label) === undefined ? WAKE_COPY.labelInvalid : undefined
}

const repoKey = (text: string) => {
  const repo = parseGitHubRepo(text)
  return repo ? githubRepoKey(repo) : ''
}

/**
 * The one state line under the switches, from what the Host last saw: a repository of this Agent that cannot be read
 * comes first, then its latest event that started nothing. Undefined while all is well.
 */
export function wakeStateLine(
  status: GitHubWakeStatus | undefined,
  agentId: string,
  draft: WakeDraft,
): { label: string; detail: string } | undefined {
  if (!status || !wakeSetting(draft)) return undefined
  const mine = new Set((draft.githubRepos ?? []).map(repoKey))
  const failing = status.failing.filter(entry => mine.has(repoKey(entry.repo)))
  if (failing.length)
    return {
      label: WAKE_COPY.failing,
      detail: failing.map(entry => WAKE_COPY.failedRepo(entry.repo, WAKE_COPY.failed[entry.reason])).join(' '),
    }
  const skipped = status.skipped.find(entry => entry.agentId === agentId)
  return skipped ? { label: WAKE_COPY.skipped, detail: WAKE_COPY.skippedWhy[skipped.reason] } : undefined
}

/** What woke a topic, as the person would name it: `owner/name#12`, or `owner/name CI`. */
export function wakeThing(wake: SessionWake): string {
  return wake.number !== undefined ? `${wake.repo}#${wake.number}` : WAKE_COPY.ciThing(wake.repo)
}

/**
 * The chip of a topic GitHub started: its words, and where it links. The address is used only when it is exactly the
 * one the repository, kind and number give; otherwise the chip is words alone.
 */
export interface WakeChip {
  words: string
  thing: string
  /** Words and thing as one line of text, where the chip cannot be a link. */
  line: string
  /** Where the chip links, and what following it does (its tooltip, and its name to a screen reader). */
  href?: string
  open?: string
}

export function wakeChip(wake: SessionWake | undefined): WakeChip | undefined {
  if (wake?.source !== 'github') return undefined
  const thing = wakeThing(wake)
  const href = sessionWakeLink(wake)
  const chip = { words: WAKE_COPY.woken, thing, line: WAKE_COPY.wokenBy(thing) }
  return href ? { ...chip, href, open: WAKE_COPY.openThing(thing) } : chip
}
