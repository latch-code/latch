import { useEffect, useState, type CSSProperties } from 'react'
import type { QuotaState } from '@latch-code/protocol'
import { AlertGlyph, Icon, Tooltip, WarningGlyph } from '@latch-code/ui'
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
 * How much of a limit is used, as one continuous bar that fills its container: meter ink, amber from 80%, red at the
 * limit. It is read as a meter named `label` with the words the page writes beside it.
 */
export function LimitBar({ percent, state, label }: { percent: number; state: QuotaState; label: string }) {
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
    </span>
  )
}

/**
 * Precision radial ring gauge for Harness limits: neutral track, round-capped progress arc with an etched 80% amber
 * threshold notch, smoothly sweeping back to 0% on a live reset.
 */
function LimitRing({
  percent,
  state,
  label,
  secondary = false,
}: {
  percent: number
  state: QuotaState
  label: string
  secondary?: boolean
}) {
  const value = Math.min(Math.max(percent, 0), 100)
  const live = useLiveMeter()
  return (
    <span
      className="limit-bar limit-ring"
      data-state={state}
      data-secondary={secondary ? '' : undefined}
      data-live={live ? '' : undefined}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={value}
      aria-valuetext={usedWords({ percent: value })}>
      <svg className="limit-ring-svg" viewBox="0 0 68 68" aria-hidden="true">
        <circle className="limit-ring-track" cx="34" cy="34" r="28" />
        <circle
          className="limit-ring-fill"
          data-nonzero={value > 0 ? '' : undefined}
          cx="34"
          cy="34"
          r="28"
          pathLength={100}
          strokeDasharray="100"
          style={{ strokeDashoffset: `${100 - value}` }}
          transform="rotate(-90 34 34)"
        />
        <line className="limit-ring-tick" x1="11.2" y1="26.6" x2="3.6" y2="24.1" />
      </svg>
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
  variant = 'bar',
  secondary = false,
}: {
  view: LimitView
  detail?: string | undefined
  groupLabel?: string | undefined
  variant?: 'bar' | 'ring'
  secondary?: boolean
}) {
  return (
    <div
      className="limit-window"
      data-state={view.state}
      data-quota-window={view.key}
      data-variant={variant === 'ring' ? 'ring' : undefined}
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
        variant === 'ring' ? (
          <LimitRing percent={view.percent} state={view.state} label={view.name} secondary={secondary} />
        ) : (
          <LimitBar percent={view.percent} state={view.state} label={view.name} />
        )
      ) : variant === 'ring' ? (
        <span className="limit-ring-words" data-state={view.state} aria-hidden="true">
          <svg className="limit-ring-svg" viewBox="0 0 68 68">
            <circle className="limit-ring-dashed" cx="34" cy="34" r="28" />
          </svg>
          <Icon icon={view.state === 'limited' ? AlertGlyph : WarningGlyph} size={20} />
        </span>
      ) : null}
      {detail && <span className="limit-window-detail">{[detail, view.reset].filter(Boolean).join(' · ')}</span>}
    </div>
  )
}
