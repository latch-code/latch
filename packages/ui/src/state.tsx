import { useRef, type ReactNode } from 'react'
import { WarningGlyph } from './glyphs/index.tsx'
import { Icon, Spinner } from './icon.tsx'
import { cx } from './internal.ts'
import { MOTION, usePausedOffscreen, usePresence } from './motion.tsx'
import { UI_COPY, useUiLocale } from './locale.ts'

/**
 * An empty list or area: a short noun phrase (「还没有会话」) in ink-2, one line in muted ink and at most one xs action,
 * left-aligned. No illustration.
 */
export function EmptyState({
  title,
  description,
  action,
  className,
}: {
  title: ReactNode
  description?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cx('ui-empty', className)}>
      <p className="ui-empty-title">{title}</p>
      {description && <p className="ui-empty-description">{description}</p>}
      {action && <div className="ui-empty-action">{action}</div>}
    </div>
  )
}

/**
 * Loading. inline: a 14px spinner in muted ink next to what loads. page: the 20px spinner and its line centred in the
 * area, as while the first connection to the host computer is made (「正在连接执行端…」). Announced politely from the
 * start; it fades in only after a moment, so a load that answers at once never flashes (at once under `[data-secure]`).
 */
export function Loading({ label, variant = 'inline', className }: { label: ReactNode; variant?: 'inline' | 'page'; className?: string }) {
  return (
    <div className={cx('ui-loading', className)} data-variant={variant} role="status">
      <Spinner size={variant === 'page' ? 20 : 14} />
      <span>{label}</span>
    </div>
  )
}

/**
 * A placeholder block while a list loads: it breathes (opacity 1 to .55 in four steps over 2.4s) and never sweeps. Give it the size
 * of what it stands for, so the content replaces it without a jump.
 */
export function Skeleton({
  width,
  height = 16,
  round = false,
  className,
}: {
  width?: number | string
  height?: number
  round?: boolean
  className?: string
}) {
  const own = useRef<HTMLSpanElement>(null)
  usePausedOffscreen(own)
  return (
    <span
      ref={own}
      className={cx('ui-skeleton', className)}
      data-round={round ? '' : undefined}
      style={{ width, height }}
      aria-hidden="true"
    />
  )
}

/**
 * The card that stands in for a part of the page that failed to render: a red triangle, the title, one line on what
 * is safe and why reloading loses nothing, then at most two buttons.
 */
export function ErrorState({
  title,
  description,
  actions,
  className,
}: {
  title: ReactNode
  description?: ReactNode
  actions?: ReactNode
  className?: string
}) {
  return (
    <div className={cx('ui-error-state', className)} role="alert">
      <Icon icon={WarningGlyph} size={20} className="ui-error-state-glyph" />
      <h2 className="ui-error-state-title">{title}</h2>
      {description && <p className="ui-error-state-description">{description}</p>}
      {actions && <div className="ui-error-state-actions">{actions}</div>}
    </div>
  )
}

/**
 * A 2px line for work whose length nobody knows (a page loading in the browser panel): it eases to 90% and waits there,
 * then completes in 150ms and fades. It stays indeterminate to assistive technology, since the 90% is not a measurement.
 * Without motion it is a still line that fades when the work ends.
 */
export function ProgressBar({ active, label = UI_COPY.loading, className }: { active: boolean; label?: string; className?: string }) {
  useUiLocale()
  const { present, leaving } = usePresence(active, 150 + MOTION.micro)
  if (!present) return null
  return (
    <div
      className={cx('ui-progress', className)}
      role="progressbar"
      aria-label={label}
      aria-busy={!leaving}
      data-state={leaving ? 'done' : 'loading'}>
      <span className="ui-progress-fill" />
    </div>
  )
}
