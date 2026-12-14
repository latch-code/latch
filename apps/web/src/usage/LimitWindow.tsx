import { useEffect, useState } from 'react'
import type { QuotaState } from '@latch-code/protocol'
import { Tooltip } from '@latch-code/ui'
import { dateTime } from '../format.ts'
import { usedWords, type LimitView } from './limits.ts'

/**
 * How much of a limit is used, as one continuous bar that fills its container: meter ink, amber from 80%, red at the
 * limit. It is read as a meter named `label` with the words the page writes beside it.
 */
export function LimitBar({ percent, state, label }: { percent: number; state: QuotaState; label: string }) {
  const value = Math.min(Math.max(percent, 0), 100)
  // Armed after mount so opening the sheet never sweeps from 0%, while a live reset drains smoothly to 0%.
  const [live, setLive] = useState(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setLive(true)
    })
    return () => cancelAnimationFrame(frame)
  }, [])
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
      <span className="limit-bar-fill" style={{ '--used': `${value}%` }} />
    </span>
  )
}

/** Keep the reset with its window. A budget's amount and calendar reset stay together below its bar. */
export function LimitWindow({ view, detail }: { view: LimitView; detail?: string | undefined }) {
  return (
    <div
      className="limit-window"
      data-state={view.state}
      data-quota-window={view.key}
      data-words={view.percent === undefined ? '' : undefined}>
      <span className="limit-window-label">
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
      <span className="limit-window-value">{usedWords(view)}</span>
      {view.percent !== undefined && <LimitBar percent={view.percent} state={view.state} label={view.name} />}
      {detail && <span className="limit-window-detail">{[detail, view.reset].filter(Boolean).join(' · ')}</span>}
    </div>
  )
}
