import { useEffect, useState } from 'react'
import type { HarnessInfo, QuotaGroup, QuotaState } from '@latch-code/protocol'
import { Tooltip } from '@latch-code/ui'
import { HarnessTile } from '../components/BrandTile.tsx'
import { harnessName } from '../composerChoice.ts'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { LIMIT_WORDS, usedWords, type HarnessLimits, type LimitView } from './limits.ts'

export interface SkylineItem {
  harness: HarnessInfo
  limits: HarnessLimits
}

const COPY = defineCopy(
  {
    subscribed: (count: number) => plural(count, { other: '共 {n} 个订阅 Harness' }),
    limitedCount: (count: number) => plural(count, { other: '{n} 已用尽' }),
    nearCount: (count: number) => plural(count, { other: '{n} 将用尽' }),
    okCount: (count: number) => plural(count, { other: '{n} 充裕' }),
    accountLimited: '已用尽',
    threshold: '80%',
    groupGeminiShort: 'Gem',
    groupClaudeGptShort: 'C·G',
    groupGeminiPrefix: 'G',
    groupClaudeGptPrefix: 'C',
    bayLabel: (name: string, summary: string) => `${name}：${summary}`,
    noReset: '—',
  },
  {
    subscribed: (count: number) => plural(count, { one: '{n} subscribed Harness', other: '{n} subscribed Harnesses' }),
    limitedCount: (count: number) => plural(count, { other: '{n} reached' }),
    nearCount: (count: number) => plural(count, { other: '{n} near limit' }),
    okCount: (count: number) => plural(count, { other: '{n} available' }),
    accountLimited: 'Reached',
    threshold: '80%',
    groupGeminiShort: 'Gem',
    groupClaudeGptShort: 'C·G',
    groupGeminiPrefix: 'G',
    groupClaudeGptPrefix: 'C',
    bayLabel: (name: string, summary: string) => `${name}: ${summary}`,
    noReset: '—',
  },
)

/** Short micro-label under each vertical tube: distinguishes model groups cleanly when a Harness meters several. */
function tubeTag(view: LimitView, windows: readonly LimitView[]): string {
  const duration = view.tube ?? view.short ?? view.name
  if (!view.groupKey) return duration
  const sameGroupCount = windows.filter(item => item.groupKey === view.groupKey).length
  const groupShort = (key: QuotaGroup) => (key === 'gemini' ? COPY.groupGeminiShort : COPY.groupClaudeGptShort)
  const groupPrefix = (key: QuotaGroup) => (key === 'gemini' ? COPY.groupGeminiPrefix : COPY.groupClaudeGptPrefix)
  return sameGroupCount === 1 ? groupShort(view.groupKey) : `${groupPrefix(view.groupKey)}·${duration}`
}

function bayFigure(limits: HarnessLimits): string {
  const lead = limits.tightest
  if (lead?.percent !== undefined) return formatNumber(lead.percent / 100, { style: 'percent' })
  if (lead?.status) return lead.status
  if (limits.account) return COPY.accountLimited
  return COPY.noReset
}

function bayTipLines(limits: HarnessLimits): ReadonlyArray<{ key: string; text: string }> {
  if (limits.account && limits.windows.length === 0) {
    return [{ key: 'account', text: LIMIT_WORDS.limited }]
  }
  return limits.windows.map(view => {
    const label = view.group ? `${view.group} · ${view.name}` : view.name
    const parts = [`${label} ${usedWords(view)}`, view.reset ?? view.resetHint].filter(Boolean)
    return { key: view.key, text: parts.join(' · ') }
  })
}

function baySummary(limits: HarnessLimits): string {
  const lead = limits.tightest
  if (!lead) return limits.account ? LIMIT_WORDS.limited : ''
  const label = lead.group ? `${lead.group} · ${lead.name}` : lead.name
  return [label, usedWords(lead), lead.reset ?? lead.resetHint].filter(Boolean).join('，')
}

/** Keeps up to `limit` windows for one bay, always including the tightest window so the headline figure matches a tube. */
function skylineWindows(windows: readonly LimitView[], lead: LimitView | undefined, limit: number): readonly LimitView[] {
  if (windows.length <= limit) return windows
  if (!lead) return windows.slice(0, limit)
  const leadIndex = windows.findIndex(item => item.key === lead.key)
  if (leadIndex < 0 || leadIndex < limit) return windows.slice(0, limit)
  return [...windows.slice(0, limit - 1), lead]
}

/**
 * 液位柱阵: vertical meter skyline comparing every subscribed Harness on a shared 0–100% baseline with an 80% amber
 * warning horizon. Multi-window Harnesses draw parallel vertical tubes side-by-side inside the same bay; windows without
 * a numeric figure render an honest non-numeric indicator rather than an invented height.
 */
export function QuotaSkyline({
  items,
  balances,
  selectedId,
  onSelect,
  phone,
}: {
  items: readonly SkylineItem[]
  balances: readonly SkylineItem[]
  selectedId: string | undefined
  onSelect: (harnessId: string) => void
  phone: boolean
}) {
  useLocale()
  // Arm transitions after mount so opening never sweeps from 0%, while a live reset drains cleanly to 0%.
  const [live, setLive] = useState(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setLive(true)
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  if (items.length === 0) return null

  const limitedCount = items.filter(item => item.limits.state === 'limited').length
  const nearCount = items.filter(item => item.limits.state === 'near').length
  const okCount = items.length - limitedCount - nearCount
  const showSummary = items.length >= 2 || balances.length > 0
  const hasNumeric = items.some(item => item.limits.windows.some(view => view.percent !== undefined))
  const cols = phone ? Math.min(items.length, 6) : Math.min(items.length, 6)

  return (
    <div className="usage-skyline-wrap" data-phone={phone ? '' : undefined}>
      {showSummary && (
        <div className="usage-summary-bar">
          <div className="usage-summary-counts">
            <span className="usage-summary-total">{COPY.subscribed(items.length)}</span>
            {limitedCount > 0 && (
              <span className="usage-status-pill" data-state="limited">
                {COPY.limitedCount(limitedCount)}
              </span>
            )}
            {nearCount > 0 && (
              <span className="usage-status-pill" data-state="near">
                {COPY.nearCount(nearCount)}
              </span>
            )}
            {okCount > 0 && (limitedCount > 0 || nearCount > 0) && (
              <span className="usage-status-pill" data-state="ok">
                {COPY.okCount(okCount)}
              </span>
            )}
          </div>
          {balances.length > 0 && (
            <div className="usage-summary-balances">
              {balances.map(({ harness, limits }) => (
                <button
                  key={harness.id}
                  type="button"
                  className="usage-balance-chip"
                  data-selected={selectedId === harness.id ? '' : undefined}
                  onClick={() => {
                    onSelect(harness.id)
                  }}>
                  <HarnessTile harness={harness} size={16} />
                  <span className="usage-balance-name">{harnessName(harness)}</span>
                  {limits.facts.length > 0 && <span className="usage-balance-amount">{limits.facts.at(-1)}</span>}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="usage-skyline" data-live={live ? '' : undefined} data-compact={items.length <= 3 ? '' : undefined}>
        {hasNumeric && (
          <div className="usage-skyline-grid" aria-hidden="true">
            <span className="usage-skyline-line" data-level="100" />
            <span className="usage-skyline-line" data-level="80">
              <span className="usage-skyline-threshold">{COPY.threshold}</span>
            </span>
            <span className="usage-skyline-line" data-level="50" />
            <span className="usage-skyline-line" data-level="0" />
          </div>
        )}

        <div className="usage-skyline-bays" style={{ '--skyline-cols': String(cols) }}>
          {items.map(({ harness, limits }) => {
            const name = harnessName(harness)
            const lead = limits.tightest
            const state: QuotaState = limits.state
            const tubes = phone ? (lead ? [lead] : limits.windows.slice(0, 1)) : skylineWindows(limits.windows, lead, 4)
            const countAttr = tubes.length >= 3 ? 'many' : tubes.length === 2 ? 'twin' : 'single'
            const tipLines = bayTipLines(limits)
            const resetWord = phone ? (lead?.resetCompact ?? lead?.resetBrief) : lead?.resetBrief
            const selected = selectedId === harness.id

            return (
              <Tooltip
                key={harness.id}
                describe={false}
                content={
                  <span className="usage-chip-tip">
                    <span>{name}</span>
                    {tipLines.map(line => (
                      <span key={line.key}>{line.text}</span>
                    ))}
                  </span>
                }>
                <button
                  type="button"
                  className="usage-skyline-bay"
                  data-state={state}
                  data-selected={selected ? '' : undefined}
                  aria-pressed={selected}
                  aria-label={COPY.bayLabel(name, baySummary(limits))}
                  onClick={() => {
                    onSelect(harness.id)
                  }}>
                  <span className="usage-skyline-pct" data-state={state}>
                    {bayFigure(limits)}
                  </span>

                  <span className="usage-skyline-tubes" data-count={countAttr} aria-hidden="true">
                    {tubes.length > 0 ? (
                      tubes.map((view, index) => {
                        const value = view.percent === undefined ? undefined : Math.min(Math.max(view.percent, 0), 100)
                        const secondary = index > 0 && view.state === 'ok'
                        return value !== undefined ? (
                          <span className="usage-skyline-tube" key={view.key}>
                            <span
                              className="usage-skyline-fill"
                              data-state={view.state}
                              data-secondary={secondary ? '' : undefined}
                              data-nonzero={value > 0 ? '' : undefined}
                              style={{ '--used': `${value}%` }}
                            />
                          </span>
                        ) : (
                          <span className="usage-skyline-tube" data-words="" data-state={view.state} key={view.key}>
                            <span className="usage-skyline-dot" data-state={view.state} />
                          </span>
                        )
                      })
                    ) : (
                      <span className="usage-skyline-tube" data-words="" data-state={state}>
                        <span className="usage-skyline-dot" data-state={state} />
                      </span>
                    )}
                  </span>

                  {!phone && (
                    <span className="usage-skyline-sublabels" aria-hidden="true">
                      {tubes.map(view => (
                        <span key={view.key}>{tubeTag(view, tubes)}</span>
                      ))}
                    </span>
                  )}

                  <span className="usage-skyline-brand">
                    <HarnessTile harness={harness} size={16} />
                    {!phone && <span className="usage-skyline-name">{name}</span>}
                  </span>

                  <span className="usage-skyline-reset">{resetWord ?? COPY.noReset}</span>
                </button>
              </Tooltip>
            )
          })}
        </div>
      </div>
    </div>
  )
}
