import { useEffect, useState, type CSSProperties } from 'react'
import type { QuotaState } from '@latch-code/protocol'
import { Tooltip } from '@latch-code/ui'
import { dateTime } from '../format.ts'
import { formatNumber } from '../core/i18n.ts'
import { usedWords, type LimitView } from './limits.ts'

/** Armed after mount so opening the sheet never sweeps from 0%, while a live reset drains smoothly to 0%. */
function useLiveMeter(): boolean {
  const [live, setLive] = useState(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setLive(true)
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  return live
}

/**
 * How much of a limit is used, as one continuous bar that fills its container: matte meter ink, amber from 80%, red at
 * the limit, with an optional quiet 80% hairline threshold tick. Read as a meter named `label`.
 */
export function LimitBar({
  percent,
  state,
  label,
  showThreshold = false,
}: {
  percent: number
  state: QuotaState
  label: string
  showThreshold?: boolean
}) {
  const value = Math.min(Math.max(percent, 0), 100)
  const live = useLiveMeter()
  return (
    <span
      className="limit-bar"
      data-state={state}
      data-live={live ? '' : undefined}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      aria-valuetext={usedWords({ percent: value })}>
      <span className="limit-bar-fill" data-nonzero={value > 0 ? '' : undefined} style={{ '--used': `${value}%` } as CSSProperties} />
      {showThreshold && <span className="limit-bar-threshold" aria-hidden="true" />}
    </span>
  )
}

/** Splits 「已用 68%」 / 「68% used」 into styled figure + quiet verb while preserving identical textContent. */
function UsedValue({ view }: { view: Pick<LimitView, 'percent' | 'status'> }) {
  if (view.percent === undefined) return <>{view.status ?? ''}</>
  const figure = formatNumber(view.percent / 100, { style: 'percent' })
  const full = usedWords(view)
  const at = full.indexOf(figure)
  if (at < 0) return <>{full}</>
  const before = full.slice(0, at)
  const after = full.slice(at + figure.length)
  return (
    <>
      {before && <span className="limit-window-verb">{before}</span>}
      <span className="limit-window-num">{figure}</span>
      {after && <span className="limit-window-verb">{after}</span>}
    </>
  )
}

/** Keep the reset with its window. A budget's amount and calendar reset stay together below its bar. */
export function LimitWindow({
  view,
  detail,
  groupLabel,
  layout,
}: {
  view: LimitView
  detail?: string | undefined
  groupLabel?: string | undefined
  /** `wide` places the reset inline above a full-width bar; `compact` tucks the reset cleanly beneath a paired bar. */
  layout?: 'wide' | 'compact'
}) {
  const inQuotaSheet = layout !== undefined
  return (
    <div
      className="limit-window"
      data-state={view.state}
      data-quota-window={view.key}
      data-layout={layout}
      data-words={view.percent === undefined ? '' : undefined}>
      <span className="limit-window-label">
        {groupLabel && <span className="limit-window-group-tag">{groupLabel}</span>}
        <span className="limit-window-name">{view.name}</span>
        {!detail
          && (view.resetsAt ? (
            <Tooltip content={dateTime(view.resetsAt)}>
              <time className="limit-window-reset" dateTime={view.resetsAt} tabIndex={0} title="">
                {view.reset}
              </time>
            </Tooltip>
          ) : (
            (view.resetHint || view.reset) && <span className="limit-window-reset">{view.resetHint ?? view.reset}</span>
          ))}
      </span>
      <span className="limit-window-value">
        <UsedValue view={view} />
      </span>
      {view.percent !== undefined ? (
        <LimitBar percent={view.percent} state={view.state} label={view.name} showThreshold={inQuotaSheet} />
      ) : inQuotaSheet ? (
        <span className="limit-bar-status" data-tone={view.state} aria-hidden="true" />
      ) : null}
      {detail && <span className="limit-window-detail">{[detail, view.reset].filter(Boolean).join(' · ')}</span>}
    </div>
  )
}
