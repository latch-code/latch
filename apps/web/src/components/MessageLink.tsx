import { createContext, useContext, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react'
import { CircleDot } from 'lucide-react'
import {
  GITHUB_DEFAULT_HOST,
  githubRepoText,
  looksSecret,
  parseGitHubItemUrl,
  sameGitHubRepo,
  type GitHubItemRef,
} from '@latch-code/protocol'
import { CheckGlyph, CloseGlyph, GlobeGlyph, Icon, PullRequestGlyph, Tile, Tooltip } from '@latch-code/ui'
import { GITHUB_MARK } from '../brands.ts'
import { parseTime, useHostNow } from '../core/hostClock.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { workbenchDeliveryCache } from '../core/sessionCache.ts'
import { messageTime, middleEllipsis } from '../format.ts'
import { PR_STATE_WORD } from '../panel/delivery/model.ts'
import { deliveryCheckSummary } from '../shell/useWorkbenchEvidence.ts'
import { hasHiddenCharacters, VisibleText } from './VisibleText.tsx'

const COPY = defineCopy(
  { draft: '草稿', lastSeen: (time: string) => `上次同步 ${time}` },
  { draft: 'Draft', lastSeen: (time: string) => `Last synced ${time}` },
)

// The same Markdown tree can appear in multiple sessions. Only the open card reads this session's observation.
export const LinkDeliveryKey = createContext<string | undefined>(undefined)

function useObservedPull(item: GitHubItemRef | undefined) {
  const key = useContext(LinkDeliveryKey)
  const entry = useSyncExternalStore(workbenchDeliveryCache.subscribe, () =>
    key && item?.kind === 'pull' ? workbenchDeliveryCache.get(key) : undefined,
  )
  const pr = entry?.pr?.pr
  const at = parseTime(entry?.prObservedAt)
  if (!pr || entry.error || entry.prError || at === undefined || pr.number !== item?.number) return undefined
  const bound = parseGitHubItemUrl(pr.url)
  if (bound?.kind !== 'pull' || bound.number !== item.number || !sameGitHubRepo(bound, item)) return undefined
  // Only the workbench's verified head has a breakdown. Old, unknown or missing checks get no result.
  const summary = pr.state === 'open' ? deliveryCheckSummary(entry) : undefined
  const checks = summary?.segments
  const tone = checks?.failed ? 'fail' : checks && checks.passed === checks.total ? 'pass' : undefined
  return { pr, at, checks: checks && summary.text, tone }
}

function LinkPreview({
  url,
  github,
  item,
  title,
}: {
  url: URL
  github: boolean
  item: GitHubItemRef | undefined
  title: string | undefined
}) {
  useLocale()
  const now = useHostNow()
  const observed = useObservedPull(item)
  const pr = observed?.pr
  const host = url.protocol === 'https:' ? url.host : url.origin
  const address = item ? `${githubRepoText(item)} · ${item.kind === 'pull' ? 'PR' : 'Issue'} #${item.number}` : host
  const path = url.pathname === '/' ? '' : middleEllipsis(url.pathname, 120)
  const heading = pr?.title || (title && !looksSecret(title) ? title : undefined)
  return (
    <span className="message-link-preview">
      <span className="message-link-source">
        {github ? <Tile mark={GITHUB_MARK} bare size={14} /> : <Icon icon={GlobeGlyph} size={14} />}
        <bdi>{address}</bdi>
        {pr && <span className="message-link-state">{pr.draft && pr.state === 'open' ? COPY.draft : PR_STATE_WORD[pr.state]}</span>}
      </span>
      {heading && (
        <bdi className="message-link-title">
          <VisibleText text={heading} />
        </bdi>
      )}
      {observed ? (
        <span className="message-link-facts">
          <span className="message-link-branches">
            <bdi>
              <VisibleText text={observed.pr.head} />
            </bdi>{' '}
            →{' '}
            <bdi>
              <VisibleText text={observed.pr.base} />
            </bdi>
          </span>
          {observed.checks && (
            <span className="message-link-checks" data-result={observed.tone}>
              {observed.tone && <Icon icon={observed.tone === 'pass' ? CheckGlyph : CloseGlyph} size={14} />}
              {observed.checks}
            </span>
          )}
          <span>{COPY.lastSeen(messageTime(observed.at, now))}</span>
        </span>
      ) : (
        path && (
          <bdi className="message-link-path">
            {item && host}
            {path}
          </bdi>
        )
      )}
    </span>
  )
}

/** Only decorates links already admitted by the message renderer. Never fetches a page, favicon or PR. */
export function MessageLink({ href, children, label, title, ...props }: ComponentPropsWithoutRef<'a'> & { href: string; label?: string }) {
  const url = /^https?:\/\/[^/?#]/iu.test(href) && URL.canParse(href) ? new URL(href) : undefined
  const safe = url !== undefined && !url.username && !url.password && !looksSecret(href) && !hasHiddenCharacters(href)
  const github = safe && url.origin === `https://${GITHUB_DEFAULT_HOST}`
  const item = github ? parseGitHubItemUrl(url.origin + url.pathname) : undefined
  // Plain addresses already show their destination. Leave their native touch gestures alone.
  const preview =
    safe && (github || (label && label !== href)) ? <LinkPreview url={url} github={github} item={item} title={title} /> : undefined
  return (
    <Tooltip variant="preview" content={preview}>
      <a {...props} href={href} title={preview ? undefined : title} target="_blank" rel="noopener noreferrer">
        {github && (
          <span className="message-link-icon" aria-hidden="true" data-kind={item?.kind ?? 'github'}>
            {item ? (
              <Icon icon={item.kind === 'pull' ? PullRequestGlyph : CircleDot} size={16} />
            ) : (
              <Tile mark={GITHUB_MARK} bare size={16} />
            )}
          </span>
        )}
        {children}
      </a>
    </Tooltip>
  )
}
