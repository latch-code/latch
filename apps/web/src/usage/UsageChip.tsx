import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { memo, useEffect, useRef } from 'react'
import type { HarnessInfo, HarnessQuota, QuotaState } from '@latch-code/protocol'
import { Button, InlineNotice, Tooltip } from '@latch-code/ui'
import { harnessName } from '../composerChoice.ts'
import type { HostApi } from '../core/api.ts'
import { hostNow, useTicker } from '../core/hostClock.ts'
import { useApi } from '../core/hostScope.tsx'
import { currentShell } from '../core/shell.ts'
import { registerAuthorityHandler } from '../core/authorityRegistry.ts'
import { useModelSpend } from '../settings/ModelSpend.tsx'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import {
  budgetLimit,
  exhaustedNoticeWords,
  harnessLimits,
  limitWords,
  markParts,
  partReads,
  passWords,
  usedWords,
  type LimitView,
  type MarkPart,
} from './limits.ts'
import { armQuotaReset, forgetQuotaResets, openUsage, refreshLimits, useQuotaResetState, type UsageRequest } from './surface.ts'
import { preloadUsageSurface } from './UsageSurface.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'

/** Matches the Host's freshness window so a visible chip asks again once its reading ages out or a window resets. */
const QUOTA_STALE_MS = 5 * 60_000
/** Prevents rapid session switches on the same Harness from repeating background quota refresh calls. */
const AUTO_REFRESH_COOLDOWN_MS = 30_000
const SPEND_RETURN_INTERVAL_MS = 30_000

let quotaRefreshAuthority: string | null = null
const lastAutoQuotaRefresh = new Map<string, number>()

/**
 * Clears per-Harness automatic refresh throttle timestamps on authority change or sign-out. Reset-pass receipts are
 * each Host's own (`bindQuotaResetAuthority`): only signing out of this page forgets them all.
 */
export function bindQuotaRefreshAuthority(authority: string | null): void {
  if (authority === null) forgetQuotaResets()
  if (quotaRefreshAuthority === authority) return
  quotaRefreshAuthority = authority
  lastAutoQuotaRefresh.clear()
}
registerAuthorityHandler(bindQuotaRefreshAuthority)

export function quotaNeedsRefresh(quota: HarnessQuota | undefined, now: number): boolean {
  if (!quota) return true
  const observed = Date.parse(quota.observedAt)
  if (!Number.isFinite(observed) || now - observed >= QUOTA_STALE_MS) return true
  if (quota.resetCredits?.expiresAt !== undefined) {
    const expires = Date.parse(quota.resetCredits.expiresAt)
    if (Number.isFinite(expires) && expires <= now) return true
  }
  return quota.windows.some(window => {
    if (window.resetsAt === undefined) return false
    const resets = Date.parse(window.resetsAt)
    return Number.isFinite(resets) && resets <= now
  })
}

function requestQuotaRefresh(api: HostApi, harnessId: string, force = false): void {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
  const now = Date.now()
  if (!force) {
    const previous = lastAutoQuotaRefresh.get(api.scope + harnessId)
    if (previous !== undefined && now - previous < AUTO_REFRESH_COOLDOWN_MS) return
  }
  lastAutoQuotaRefresh.set(api.scope + harnessId, now)
  void refreshLimits(api, [harnessId])
}

const COPY = defineCopy(
  {
    quota: (value1: string | number) => `${value1} 额度`,
    monthlyBudget: '本月预算',
    chipLabel: (label: string, words: string) => `${label}：${words}`,
    budget: (value1: string | number) => `${value1} 预算`,
    useResetPass: '使用重置卡…',
    unknownBanner: (name: string) => `${name} 额度重置结果尚未确认`,
    checkReset: '查看并核对',
  },
  {
    quota: (value1: string | number) => `${value1} limits`,
    monthlyBudget: 'Monthly budget',
    chipLabel: (label: string, words: string) => `${label}: ${words}`,
    budget: (value1: string | number) => `${value1} budget`,
    useResetPass: 'Use reset pass…',
    unknownBanner: (name: string) => `${name} limit reset outcome unconfirmed`,
    checkReset: 'View and check',
  },
)

/** The share used as a filled sector of a small disc, from the top clockwise, in the part's own colour. */
function UsedPie({ percent }: { percent: number }) {
  const share = Math.min(1, Math.max(0, percent / 100))
  const angle = share * 2 * Math.PI
  const [x, y] = [6 + 5 * Math.sin(angle), 6 - 5 * Math.cos(angle)]
  return (
    <svg className="usage-pie" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <circle className="usage-pie-rest" cx="6" cy="6" r="5" />
      {share >= 1 ? (
        <circle cx="6" cy="6" r="5" />
      ) : share > 0 ? (
        <path d={`M6 6 L6 1 A5 5 0 ${share > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)} Z`} />
      ) : null}
    </svg>
  )
}

/**
 * The composer's mark of a limit, at the end of the line under the input: each window it names in words of its own
 * state, 「5 小时 12% · 周 68%」, amber from 80% and red at the limit. A click opens 额度与用量 on what it stands for;
 * its tooltip says each window in full with when it resets, and the shortcut.
 */
function LimitChip({
  label,
  parts,
  tip,
  ariaText,
  state,
  request,
}: {
  label: string
  parts: readonly MarkPart[]
  /** One line per window: its full name and the share used, then when it resets. */
  tip: ReadonlyArray<{ words: string; reset?: string | undefined }>
  ariaText?: string | undefined
  /** The worst of the parts: the hover's tint. */
  state: QuotaState
  request: UsageRequest
}) {
  const api = useApi()
  useShortcutBindings()
  const keys = shortcutKeys('usage', currentShell() !== null) ?? undefined
  return (
    <span className="composer-control composer-usage">
      <Tooltip
        content={
          <span className="usage-chip-tip">
            {tip.map(line => (
              <span key={line.words}>
                <span>{line.words}</span>
                {line.reset && (
                  <>
                    {' · '}
                    <span>{line.reset}</span>
                  </>
                )}
              </span>
            ))}
          </span>
        }
        shortcut={keys}
        describe={false}>
        <button
          type="button"
          className="chip usage-chip"
          data-state={state}
          aria-label={COPY.chipLabel(label, ariaText ?? parts.map(partReads).join(' · '))}
          aria-haspopup="dialog"
          onPointerEnter={preloadUsageSurface}
          onFocus={preloadUsageSurface}
          onClick={() => {
            openUsage(api, request)
          }}>
          <span className="chip-text usage-chip-text">
            {parts.map((part, index) => (
              <span key={part.key} className="usage-chip-part" data-state={part.state}>
                {index > 0 && (
                  <span className="usage-chip-dot" aria-hidden="true">
                    {' · '}
                  </span>
                )}
                {part.percent !== undefined && <UsedPie percent={part.percent} />}
                {part.text}
              </span>
            ))}
          </span>
        </button>
      </Tooltip>
    </span>
  )
}

/** A window's line in the mark's tooltip: 「每周 已用 68%」（带模型分组时前置分组名）, then 「5 天 23 小时后重置」. */
const tipLine = (view: LimitView) => ({
  words: view.group ? `${view.group} · ${view.name} ${usedWords(view)}` : `${view.name} ${usedWords(view)}`,
  reset: view.reset,
})

/** A Harness on its own login: what its own program last said about its subscription; nothing when it said nothing. */
export const HarnessLimitChip = memo(function HarnessLimitChip({
  harness,
  model,
  active = false,
}: {
  harness: HarnessInfo
  model?: string | undefined
  active?: boolean | undefined
}) {
  useLocale()
  const api = useApi()
  const now = useTicker(harness.quota ? 'minute' : false)
  // Choosing a Harness is looking at it: its limits are asked for when missing or old.
  const reports = harness.capabilities.models.quota === true && harness.offer === undefined
  const latestQuota = useRef(harness.quota)
  latestQuota.current = harness.quota
  useEffect(() => {
    if (reports) requestQuotaRefresh(api, harness.id, true)
  }, [api, reports, harness.id])
  // Keep visible limits fresh as turns settle, when the reading ages past 5 min, or when a window crosses its reset time.
  const wasActive = useRef(active)
  useEffect(() => {
    if (reports && wasActive.current && !active) requestQuotaRefresh(api, harness.id)
    wasActive.current = active
  }, [api, reports, harness.id, active])
  useEffect(() => {
    if (!reports || !harness.quota) return
    if (quotaNeedsRefresh(harness.quota, now)) requestQuotaRefresh(api, harness.id)
  }, [api, reports, harness.id, harness.quota, now])
  useEffect(() => {
    if (!reports) return undefined
    const onVisible = () => {
      if (document.visibilityState === 'visible' && quotaNeedsRefresh(latestQuota.current, hostNow(api))) {
        requestQuotaRefresh(api, harness.id)
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [api, reports, harness.id])
  const limits = harnessLimits(harness.quota, now, model)
  // A balance alone is not a limit: the composer says something only once the account cannot be used.
  if (!limits || (!limits.tightest && !limits.account)) return null
  const parts = markParts(limits)
  const hasPasses = limits.resetPasses !== undefined && limits.resetPasses.availableCount > 0
  const baseTip = limits.account ? parts.map(part => ({ words: part.text })) : limits.shown.map(tipLine)
  const tip = hasPasses ? [...baseTip, { words: passWords(limits.resetPasses!) }] : baseTip
  const state = limits.account || !limits.tightest ? 'limited' : limits.tightest.state
  const ariaParts = parts.map(partReads)
  if (hasPasses && state === 'limited') ariaParts.push(passWords(limits.resetPasses!))
  return (
    <LimitChip
      label={COPY.quota(harnessName(harness))}
      parts={parts}
      tip={tip}
      ariaText={ariaParts.join(' · ')}
      state={state}
      request={{ view: 'limits', harnessId: harness.id }}
    />
  )
})

/**
 * Shown directly above the composer ONLY when a Harness on its own login is blocked at a limit with an available reset
 * pass this device can redeem, or when an earlier reset attempt awaits verification. Quiet otherwise.
 */
export const ComposerQuotaResetNotice = memo(function ComposerQuotaResetNotice({
  harness,
  model,
  supported,
  asks,
  offline,
  active = false,
}: {
  harness: HarnessInfo
  model?: string | undefined
  supported: boolean
  asks: boolean
  offline: boolean
  active?: boolean | undefined
}) {
  useLocale()
  const api = useApi()
  const now = useTicker(harness.quota ? 'minute' : false)
  const resetState = useQuotaResetState(harness.id)
  if (active) return null
  const name = harnessName(harness)
  if (resetState.phase === 'unknown') {
    return (
      <InlineNotice
        tone="warn"
        className="composer-quota-notice"
        action={
          <Button
            size="xs"
            variant="outline"
            onPointerEnter={preloadUsageSurface}
            onFocus={preloadUsageSurface}
            onClick={() => {
              openUsage(api, { view: 'limits', harnessId: harness.id })
            }}>
            {COPY.checkReset}
          </Button>
        }>
        {COPY.unknownBanner(name)}
      </InlineNotice>
    )
  }
  if (!supported || !asks) return null
  const limits = harnessLimits(harness.quota, now, model)
  if (!limits || limits.state !== 'limited' || !limits.resetPasses || limits.resetPasses.availableCount <= 0) return null
  return (
    <InlineNotice
      tone="warn"
      className="composer-quota-notice"
      action={
        <Button
          size="xs"
          variant="outline"
          disabled={offline}
          onPointerEnter={preloadUsageSurface}
          onFocus={preloadUsageSurface}
          onClick={() => {
            armQuotaReset(api, harness.id)
            openUsage(api, { view: 'limits', harnessId: harness.id, armReset: true })
          }}>
          {COPY.useResetPass}
        </Button>
      }>
      {exhaustedNoticeWords(name, limits)}
    </InlineNotice>
  )
})

/**
 * A session on one of Latch's model services: that service's monthly budget, in the same words and bar as a Harness's
 * window; nothing when it has none. Read again as each turn settles (`revision`) or when returning to the page.
 */
export const ServiceBudgetChip = memo(function ServiceBudgetChip({
  providerId,
  name,
  revision,
}: {
  providerId: string
  name: string
  revision: unknown
}) {
  useLocale()
  const { spend, reload } = useModelSpend(true, revision)
  useEffect(() => {
    let last = Date.now()
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < SPEND_RETURN_INTERVAL_MS) return
      last = Date.now()
      void reload()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [reload])
  const budget = spend?.budgets.find(item => item.scope === 'service' && item.id === providerId)
  if (!spend || !budget) return null
  const view = budgetLimit(budget, COPY.monthlyBudget, spend.month)
  const part = {
    key: view.key,
    text: limitWords(view.name, usedWords(view)),
    state: view.state,
    ...(view.reset ? { reset: view.reset } : {}),
  }
  return (
    <LimitChip label={COPY.budget(name)} parts={[part]} tip={[tipLine(view)]} state={view.state} request={{ view: 'usage', providerId }} />
  )
})
