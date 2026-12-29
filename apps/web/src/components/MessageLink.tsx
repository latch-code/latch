import { createContext, useContext, useMemo, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react'
import {
  CircleCheck,
  CircleDot,
  CirclePlay,
  CircleSlash,
  FileCode,
  GitCommitHorizontal,
  GitCompare,
  GitMerge,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Monitor,
} from 'lucide-react'
import {
  GITHUB_DEFAULT_HOST,
  githubRepoText,
  looksSecret,
  parseGitHubItemUrl,
  parseGitHubLinkUrl,
  sameGitHubRepo,
  type GitHubIssueReason,
  type GitHubItemRef,
  type GitHubLinkRef,
  type GitReviewDecision,
} from '@latch-code/protocol'
import {
  CheckGlyph,
  CloseGlyph,
  CopyGlyph,
  GlobeGlyph,
  Icon,
  PullRequestGlyph,
  Tile,
  Tooltip,
  useCopy,
  useLayerClose,
  type IconComponent,
} from '@latch-code/ui'
import { GITHUB_MARK } from '../brands.ts'
import { DeliveryLinkContext } from '../conversation/changesLink.ts'
import { prefetchGitHubAvatar, useGitHubAvatar } from '../core/githubAvatars.ts'
import { GitHubLinkScopeContext, useGitHubLinkSummary } from '../core/githubLinkSummaries.ts'
import { useApi } from '../core/hostScope.tsx'
import { parseTime, useHostNow } from '../core/hostClock.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { workbenchDeliveryCache } from '../core/sessionCache.ts'
import { messageTime, middleEllipsis, relativeTime } from '../format.ts'
import { PR_STATE_WORD, REVIEW_DECISION_WORD } from '../panel/delivery/model.ts'
import { deliveryCheckSummary } from '../shell/useWorkbenchEvidence.ts'
import { ReplySettled } from './FileReferences.tsx'
import { hasHiddenCharacters, VisibleText } from './VisibleText.tsx'

const COPY = defineCopy(
  {
    draft: '草稿',
    completed: '已完成',
    notPlanned: '未计划',
    duplicate: '重复',
    reopened: '重新开启',
    lastSeen: (time: string) => `上次同步 ${time}`,
    filesCount: (count: number) => `${formatNumber(count)} 个文件`,
    copyLink: '复制链接',
    copiedLink: '链接已复制',
    openInDelivery: '在交付中查看',
    openInChanges: '在改动中查看',
    localService: '本机服务',
  },
  {
    draft: 'Draft',
    completed: 'Completed',
    notPlanned: 'Not planned',
    duplicate: 'Duplicate',
    reopened: 'Reopened',
    lastSeen: (time: string) => `Last synced ${time}`,
    filesCount: (count: number) => plural(count, { one: '1 file', other: '{n} files' }),
    copyLink: 'Copy link',
    copiedLink: 'Link copied',
    openInDelivery: 'View in Delivery',
    openInChanges: 'View in Changes',
    localService: 'Local service',
  },
)

// The same Markdown tree can appear in multiple sessions. Only the open card reads this session's observation.
export const LinkDeliveryKey = createContext<string | undefined>(undefined)

type StateTone = 'open' | 'merged' | 'closed' | 'draft'

interface LinkStateBadge {
  tone: StateTone
  icon: IconComponent
  label: string
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === 'localhost' || lower.endsWith('.localhost') || lower === '127.0.0.1' || lower === '[::1]' || lower === '::1'
}

function truncateInline(value: string, max = 48): string {
  const flat = value.replace(/\s+/gu, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

function compactPath(pathname: string, maxTail = 28): string {
  if (!pathname || pathname === '/') return ''
  const segments = pathname
    .split('/')
    .filter(Boolean)
    .map(segment => {
      try {
        const decoded = decodeURIComponent(segment)
        return /[\u0000-\u001f\u007f]/u.test(decoded) ? segment : decoded
      } catch {
        return segment
      }
    })
  if (segments.length === 0) return ''
  if (segments.length === 1) return `/${middleEllipsis(segments[0]!, maxTail)}`
  const tail = middleEllipsis(segments.at(-1)!, maxTail)
  if (segments.length === 2 && segments[0]!.length <= 12) return `/${segments[0]!}/${tail}`
  return `/…/${tail}`
}

function pullStateBadge(state: 'open' | 'closed' | 'merged', draft?: boolean): LinkStateBadge {
  if (state === 'merged') return { tone: 'merged', icon: GitMerge, label: PR_STATE_WORD.merged }
  if (state === 'open' && draft) return { tone: 'draft', icon: GitPullRequestDraft, label: COPY.draft }
  if (state === 'closed') return { tone: 'closed', icon: GitPullRequestClosed, label: PR_STATE_WORD.closed }
  return { tone: 'open', icon: PullRequestGlyph, label: PR_STATE_WORD.open }
}

function issueStateBadge(state: 'open' | 'closed' | 'merged', reason?: GitHubIssueReason): LinkStateBadge {
  if (state === 'open') return { tone: 'open', icon: CircleDot, label: PR_STATE_WORD.open }
  if (reason === 'not-planned') return { tone: 'draft', icon: CircleSlash, label: COPY.notPlanned }
  if (reason === 'duplicate') return { tone: 'draft', icon: CircleSlash, label: COPY.duplicate }
  return { tone: 'merged', icon: CircleCheck, label: COPY.completed }
}

function reviewTone(decision: GitReviewDecision): StateTone {
  if (decision === 'approved') return 'open'
  if (decision === 'changes-requested') return 'closed'
  return 'draft'
}

const NOOP_SUBSCRIBE = () => () => {}

function useObservedPull(item: GitHubItemRef | undefined) {
  const key = useContext(LinkDeliveryKey)
  const active = Boolean(key && item?.kind === 'pull')
  const getSnapshot = () => (active ? workbenchDeliveryCache.get(key!) : undefined)
  const entry = useSyncExternalStore(active ? workbenchDeliveryCache.subscribe : NOOP_SUBSCRIBE, getSnapshot, getSnapshot)
  const pr = entry?.pr?.pr
  const at = parseTime(entry?.prObservedAt)
  if (!pr || entry.error || entry.prError || at === undefined || pr.number !== item?.number) return undefined
  const bound = parseGitHubItemUrl(pr.url)
  if (bound?.kind !== 'pull' || bound.number !== item.number || !sameGitHubRepo(bound, item)) return undefined
  // Only the workbench's verified head has a breakdown. Old, unknown or missing checks get no result.
  const summary = pr.state === 'open' ? deliveryCheckSummary(entry) : undefined
  const checks = summary?.segments
  const tone = checks?.failed ? 'fail' : checks && checks.passed === checks.total ? 'pass' : undefined
  return { pr, at, checks: checks && summary.text, tone, headSha: entry?.state?.head }
}

function useSessionRepoCommit(commitItem: (GitHubLinkRef & { kind: 'commit' }) | undefined): boolean {
  const key = useContext(LinkDeliveryKey)
  const active = Boolean(key && commitItem && commitItem.sha.length >= 40)
  const getSnapshot = () => (active ? workbenchDeliveryCache.get(key!) : undefined)
  const entry = useSyncExternalStore(active ? workbenchDeliveryCache.subscribe : NOOP_SUBSCRIBE, getSnapshot, getSnapshot)
  if (!commitItem || !entry) return false
  const prUrl = entry.pr?.pr?.url
  const bound = prUrl ? parseGitHubItemUrl(prUrl) : undefined
  if (bound && sameGitHubRepo(bound, commitItem)) return true
  const head = entry.state?.head
  return Boolean(head && (head.startsWith(commitItem.sha) || commitItem.sha.startsWith(head)))
}

function sourceAddress(url: URL, ghLink: GitHubLinkRef | undefined, localService: boolean): string {
  if (ghLink) {
    const repo = githubRepoText(ghLink)
    if (ghLink.kind === 'pull') return `${repo} · PR #${ghLink.number}`
    if (ghLink.kind === 'issue') return `${repo} · Issue #${ghLink.number}`
    if (ghLink.kind === 'commit') return `${repo} · Commit ${ghLink.sha.slice(0, 7)}`
    if (ghLink.kind === 'code') {
      const lines = ghLink.line ? `#L${ghLink.line}${ghLink.endLine ? `–${ghLink.endLine}` : ''}` : ''
      return `${repo} · ${middleEllipsis(ghLink.path, 48)}${lines}`
    }
    if (ghLink.kind === 'compare') return `${repo} · ${middleEllipsis(ghLink.spec, 36)}`
    if (ghLink.kind === 'actions') return `${repo} · Actions${ghLink.runId ? ` #${ghLink.runId}` : ''}`
    return ghLink.subpath ? `${repo} · ${middleEllipsis(ghLink.subpath, 40)}` : repo
  }
  if (localService) return `${url.host} · ${COPY.localService}`
  return url.protocol === 'https:' ? url.host : url.origin
}

function bareCompactLabel(
  href: string,
  url: URL,
  ghLink: GitHubLinkRef | undefined,
  localService: boolean,
  resolvedTitle: string | undefined,
): string | undefined {
  if (ghLink) {
    const repo = githubRepoText(ghLink)
    if (ghLink.kind === 'pull' || ghLink.kind === 'issue') {
      const base = `${repo}#${ghLink.number}`
      return resolvedTitle ? `${base} · ${truncateInline(resolvedTitle, 48)}` : base
    }
    if (ghLink.kind === 'commit') return `${repo}@${ghLink.sha.slice(0, 7)}`
    if (ghLink.kind === 'code') {
      const name = ghLink.path.slice(ghLink.path.lastIndexOf('/') + 1) || ghLink.path
      const lines = ghLink.line ? `#L${ghLink.line}${ghLink.endLine ? `–${ghLink.endLine}` : ''}` : ''
      return `${repo} · ${name}${lines}`
    }
    if (ghLink.kind === 'compare') return `${repo} · ${middleEllipsis(ghLink.spec, 28)}`
    if (ghLink.kind === 'actions') return `${repo} · Actions${ghLink.runId ? ` #${ghLink.runId.slice(-6)}` : ''}`
    return ghLink.subpath ? `${repo}/${middleEllipsis(ghLink.subpath, 28)}` : repo
  }
  if (localService) {
    return `${url.host}${compactPath(url.pathname, 24)}`
  }
  if (href.length > 52 && (url.pathname !== '/' || url.search.length > 0)) {
    return `${url.host}${compactPath(url.pathname, 28)}`
  }
  return undefined
}

function LinkPreview({
  href,
  url,
  github,
  localService,
  ghLink,
  title,
  observed,
  summaryEntry,
}: {
  href: string
  url: URL
  github: boolean
  localService: boolean
  ghLink: GitHubLinkRef | undefined
  title: string | undefined
  observed: ReturnType<typeof useObservedPull>
  summaryEntry: ReturnType<typeof useGitHubLinkSummary>
}) {
  useLocale()
  const now = useHostNow()
  const closeLayer = useLayerClose()
  const { state: copyState, copy } = useCopy()
  const deliveryLink = useContext(DeliveryLinkContext)
  const linkScope = useContext(GitHubLinkScopeContext)
  const sameCommitRepo = useSessionRepoCommit(ghLink?.kind === 'commit' ? ghLink : undefined)
  const pr = observed?.pr
  const summary = summaryEntry?.summary
  const host = url.protocol === 'https:' ? url.host : url.origin
  const address = sourceAddress(url, ghLink, localService)
  const path = url.pathname === '/' ? '' : middleEllipsis(url.pathname, 120)
  const heading = pr?.title || summary?.title || (title && !looksSecret(title) ? title : undefined)
  const badge: LinkStateBadge | undefined = pr
    ? pullStateBadge(pr.state, pr.draft)
    : summary
      ? summary.kind === 'pull'
        ? pullStateBadge(summary.state, summary.draft)
        : issueStateBadge(summary.state, summary.stateReason)
      : undefined
  const decision = pr?.reviewDecision ?? summary?.reviewDecision
  const author = pr?.author ?? summary?.author
  const { url: avatarUrl, onError: onAvatarError } = useGitHubAvatar(
    github ? author : undefined,
    Boolean(github && author && linkScope?.avatars),
  )
  const additions = pr?.additions ?? summary?.additions
  const deletions = pr?.deletions ?? summary?.deletions
  const changedFiles = pr?.changedFiles ?? summary?.changedFiles
  const updatedIso = pr?.mergedAt ?? pr?.updatedAt ?? summary?.updatedAt
  const updatedTime = parseTime(updatedIso)
  const headBranch = pr?.head ?? summary?.head
  const baseBranch = pr?.base ?? summary?.base
  const hasStats =
    author !== undefined || updatedTime !== undefined || additions !== undefined || deletions !== undefined || changedFiles !== undefined
  const canOpenDelivery = Boolean(observed && deliveryLink?.openPullRequest)
  const canOpenCommit = Boolean(ghLink?.kind === 'commit' && ghLink.sha.length >= 40 && sameCommitRepo && deliveryLink?.openCommit)
  // Keep plain root web links (`[read](https://example.com)`) clean so `aria-describedby` reads only the host name.
  const showCopyButton = Boolean(github || localService || path || heading)

  return (
    <span className="message-link-preview">
      {heading && (
        <bdi className="message-link-title">
          <VisibleText text={heading} />
        </bdi>
      )}
      <span className="message-link-source">
        {github ? (
          <Tile mark={GITHUB_MARK} bare size={14} />
        ) : localService ? (
          <Icon icon={Monitor} size={14} />
        ) : (
          <Icon icon={GlobeGlyph} size={14} />
        )}
        <bdi>{address}</bdi>
        {showCopyButton && (
          <button
            type="button"
            tabIndex={-1}
            className="message-link-copy"
            aria-label={copyState === 'copied' ? COPY.copiedLink : COPY.copyLink}
            onPointerDown={event => event.preventDefault()}
            onClick={event => {
              event.preventDefault()
              event.stopPropagation()
              void copy(href)
            }}>
            <Icon icon={copyState === 'copied' ? CheckGlyph : CopyGlyph} size={12} />
          </button>
        )}
      </span>
      {hasStats && (
        <span className="message-link-stats">
          {author && (
            <span className="message-link-author">
              <span className="message-link-avatar" data-picture={avatarUrl ? '' : undefined} aria-hidden="true">
                {avatarUrl ? (
                  <img
                    className="message-link-avatar-img"
                    src={avatarUrl}
                    alt=""
                    decoding="async"
                    onError={() => onAvatarError(avatarUrl)}
                  />
                ) : (
                  author.slice(0, 1).toUpperCase()
                )}
              </span>
              <bdi>{author}</bdi>
            </span>
          )}
          {updatedTime !== undefined && <span>{relativeTime(new Date(updatedTime).toISOString(), new Date(now))}</span>}
          {(additions !== undefined || deletions !== undefined) && (
            <span className="message-link-diff-counts">
              {additions !== undefined && <span className="message-link-add">+{formatNumber(additions)}</span>}
              {deletions !== undefined && <span className="message-link-del">-{formatNumber(deletions)}</span>}
            </span>
          )}
          {changedFiles !== undefined && <span>{COPY.filesCount(changedFiles)}</span>}
        </span>
      )}
      {(badge || decision || canOpenDelivery || canOpenCommit) && (
        <span className="message-link-badges">
          {badge && (
            <span className="message-link-state" data-tone={badge.tone}>
              <Icon icon={badge.icon} size={12} />
              {badge.label}
            </span>
          )}
          {decision && (
            <span className="message-link-review" data-tone={reviewTone(decision)}>
              {REVIEW_DECISION_WORD[decision]}
            </span>
          )}
          {canOpenDelivery && (
            <button
              type="button"
              tabIndex={-1}
              className="message-link-panel-btn"
              onPointerDown={event => event.preventDefault()}
              onClick={event => {
                event.preventDefault()
                event.stopPropagation()
                closeLayer()
                deliveryLink?.openPullRequest?.()
              }}>
              {COPY.openInDelivery}
            </button>
          )}
          {canOpenCommit && ghLink?.kind === 'commit' && (
            <button
              type="button"
              tabIndex={-1}
              className="message-link-panel-btn"
              onPointerDown={event => event.preventDefault()}
              onClick={event => {
                event.preventDefault()
                event.stopPropagation()
                closeLayer()
                deliveryLink?.openCommit?.(ghLink.sha)
              }}>
              {COPY.openInChanges}
            </button>
          )}
        </span>
      )}
      {observed || (headBranch && baseBranch) ? (
        <span className="message-link-facts">
          {headBranch && baseBranch && (
            <span className="message-link-branches" data-full-row={observed?.checks ? '' : undefined}>
              <bdi>
                <VisibleText text={headBranch} />
              </bdi>{' '}
              →{' '}
              <bdi>
                <VisibleText text={baseBranch} />
              </bdi>
            </span>
          )}
          {observed?.checks && (
            <span className="message-link-checks" data-result={observed.tone}>
              {observed.tone && <Icon icon={observed.tone === 'pass' ? CheckGlyph : CloseGlyph} size={14} />}
              {observed.checks}
            </span>
          )}
          {observed && <span>{COPY.lastSeen(messageTime(observed.at, now))}</span>}
        </span>
      ) : (
        !summary
        && path && (
          <bdi className="message-link-path">
            {ghLink && ghLink.kind !== 'repo' && host}
            {path}
          </bdi>
        )
      )}
    </span>
  )
}

function inlineGitHubGlyph(
  ghLink: GitHubLinkRef | undefined,
  badge: LinkStateBadge | undefined,
): { kind: string; tone?: string; glyph: IconComponent | 'brand' } {
  if (!ghLink || ghLink.kind === 'repo') return { kind: 'github', glyph: 'brand' }
  if (ghLink.kind === 'pull') {
    return badge ? { kind: 'pull', tone: badge.tone, glyph: badge.icon } : { kind: 'pull', glyph: PullRequestGlyph }
  }
  if (ghLink.kind === 'issue') {
    return badge ? { kind: 'issue', tone: badge.tone, glyph: badge.icon } : { kind: 'issue', glyph: CircleDot }
  }
  if (ghLink.kind === 'commit') return { kind: 'commit', tone: 'commit', glyph: GitCommitHorizontal }
  if (ghLink.kind === 'code') return { kind: 'code', tone: 'code', glyph: FileCode }
  if (ghLink.kind === 'compare') return { kind: 'compare', tone: 'merged', glyph: GitCompare }
  return { kind: 'actions', tone: 'commit', glyph: CirclePlay }
}

interface ParsedMessageHref {
  url: URL | undefined
  safe: boolean
  github: boolean
  localService: boolean
  ghLink: GitHubLinkRef | undefined
  itemRef: (GitHubItemRef & { kind: 'pull' | 'issue' }) | undefined
}

function analyzeMessageHref(href: string): ParsedMessageHref {
  const url = /^https?:\/\/[^/?#]/iu.test(href) && URL.canParse(href) ? new URL(href) : undefined
  const safe = url !== undefined && !url.username && !url.password && !looksSecret(href) && !hasHiddenCharacters(href)
  const github = safe && url.origin === `https://${GITHUB_DEFAULT_HOST}`
  const localService = safe && !github && isLoopbackHost(url.hostname)
  const ghLink = github ? parseGitHubLinkUrl(href) : undefined
  const itemRef = ghLink && (ghLink.kind === 'pull' || ghLink.kind === 'issue') ? ghLink : undefined
  return { url, safe, github, localService, ghLink, itemRef }
}

/** Only decorates links already admitted by the message renderer. Never fetches an external page or third-party image from the browser. */
export function MessageLink({
  href,
  children,
  label,
  title,
  onPointerEnter,
  onPointerDown,
  onFocus,
  ...props
}: ComponentPropsWithoutRef<'a'> & { href: string; label?: string }) {
  const api = useApi()
  const linkScope = useContext(GitHubLinkScopeContext)
  const settled = useContext(ReplySettled)
  const { url, safe, github, localService, ghLink, itemRef } = useMemo(() => analyzeMessageHref(href), [href])
  const observed = useObservedPull(itemRef)
  const summaryEntry = useGitHubLinkSummary(itemRef, !settled || observed !== undefined)
  const author = observed?.pr.author ?? summaryEntry?.summary.author
  const canPrefetchAvatar = Boolean(github && author && linkScope?.avatars)
  const warmAvatar = () => {
    if (canPrefetchAvatar) prefetchGitHubAvatar(api, author, true)
  }
  const resolvedTitle = observed?.pr.title || summaryEntry?.summary.title || (title && !looksSecret(title) ? title : undefined)
  const badge: LinkStateBadge | undefined = observed?.pr
    ? pullStateBadge(observed.pr.state, observed.pr.draft)
    : summaryEntry?.summary
      ? summaryEntry.summary.kind === 'pull'
        ? pullStateBadge(summaryEntry.summary.state, summaryEntry.summary.draft)
        : issueStateBadge(summaryEntry.summary.state, summaryEntry.summary.stateReason)
      : undefined
  const rawLabel = label ?? (typeof children === 'string' ? children : undefined)
  const isBareUrl = rawLabel !== undefined && rawLabel === href
  const compactLabel = safe && url && isBareUrl ? bareCompactLabel(href, url, ghLink, localService, resolvedTitle) : undefined
  // Plain short root addresses (`https://example.com`) already show their destination; leave their touch gestures alone.
  const preview =
    safe && url && (github || localService || compactLabel !== undefined || (rawLabel !== undefined && rawLabel !== href)) ? (
      <LinkPreview
        href={href}
        url={url}
        github={github}
        localService={localService}
        ghLink={ghLink}
        title={title}
        observed={observed}
        summaryEntry={summaryEntry}
      />
    ) : undefined
  const ghVisual = github ? inlineGitHubGlyph(ghLink, badge) : undefined
  const hasIcon = Boolean(ghVisual || localService)
  return (
    <Tooltip variant="preview" content={preview}>
      <a
        {...props}
        href={href}
        title={preview ? undefined : title}
        target="_blank"
        rel="noopener noreferrer"
        onPointerEnter={event => {
          if (event.pointerType !== 'touch') warmAvatar()
          onPointerEnter?.(event)
        }}
        onPointerDown={event => {
          if (event.pointerType === 'touch') warmAvatar()
          onPointerDown?.(event)
        }}
        onFocus={event => {
          warmAvatar()
          onFocus?.(event)
        }}
        data-icon-link={hasIcon ? '' : undefined}
        data-local-link={localService ? '' : undefined}
        data-compact-link={compactLabel ? '' : undefined}>
        {ghVisual && (
          <span className="message-link-icon" aria-hidden="true" data-kind={ghVisual.kind} data-tone={ghVisual.tone}>
            {ghVisual.glyph === 'brand' ? <Tile mark={GITHUB_MARK} bare size={16} /> : <Icon icon={ghVisual.glyph} size={16} />}
          </span>
        )}
        {localService && (
          <span className="message-link-icon" aria-hidden="true" data-kind="local" data-tone="local">
            <Icon icon={Monitor} size={16} />
          </span>
        )}
        {compactLabel ? (
          <>
            <span className="message-link-compact" aria-hidden="true">
              <VisibleText text={compactLabel} />
            </span>
            <span className="prompt-chip-token">{rawLabel}</span>
          </>
        ) : (
          children
        )}
      </a>
    </Tooltip>
  )
}
