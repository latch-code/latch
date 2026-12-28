import { useId, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react'

import { usePresence } from '../hooks/useListMotion.ts'
import {
  Button,
  Collapse,
  FoldHeader,
  Hint,
  Icon,
  IconButton,
  Loading as InlineLoading,
  type IconComponent,
  type MenuTriggerProps,
  ChevronDownGlyph,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  MoreGlyph,
  InfoGlyph,
  LockGlyph,
  Skeleton,
  Tooltip,
} from '@latch-code/ui'
import type { Brief } from '../core/securityCopy.ts'
import { SETTINGS_COPY } from './settings.copy.ts'
import { SETTINGS_REVEAL_EVENT, type SettingsAnchor } from './search.ts'

export { MiddleEllipsis } from '../components/MiddleEllipsis.tsx'

/**
 * The page's own layout for settings: groups of rows in a well sunk into the panel, divided by hairlines. Controls
 * inside are the design system's primitives; these only place them.
 */

/** The page head: an 18/26 title, one paragraph under it and at most one page action (a sm secondary button). */
export function SectionHeading({ title, description, action }: { title: string; description?: ReactNode; action?: ReactNode }) {
  return (
    <header className="settings-heading">
      <div>
        <h2>{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {action}
    </header>
  )
}

/**
 * A fact in a few words with the fine print as its tooltip (`Hint`), under a group's card or in a form: a glyph only where
 * it says what kind of fact it is (a lock for 「only there」), the label, and at most one action after it.
 */
export function NoteLine({ brief, icon, action }: { brief: Brief; icon?: IconComponent; action?: ReactNode }) {
  return (
    <div className="settings-note">
      <Hint {...(icon ? { lead: <Icon icon={icon} size={12} /> } : {})} label={brief.label}>
        {brief.detail}
      </Hint>
      {action && <span className="settings-note-action">{action}</span>}
    </div>
  )
}

/**
 * A group: its heading (with meta text or an action on the right), its rows, at most one caption under them and a
 * `NoteLine` after it. What the group is for is its heading's tooltip (`tip`). A secure group is a security surface (data-secure, security.css). A group kept only on this
 * device says so once, as its meta (`SETTINGS_COPY.onlyHere`). The section's first group goes without a title when the
 * section's name already says it.
 */
export function SettingsGroup({
  title,
  anchor,
  meta,
  tip,
  caption,
  captionIcon = null,
  note,
  bare = false,
  secure = false,
  locked = false,
  children,
}: {
  title?: string
  /** Where 搜索设置 lands for this group's words (search.ts). */
  anchor?: SettingsAnchor
  meta?: ReactNode
  /** What the group is about or where its values go, as its title's tooltip: never a line on the page. */
  tip?: string | undefined
  /** What stops the group or what to do about it. */
  caption?: ReactNode
  /** A glyph before the caption only where it says what kind of fact it is: a lock for 「only there」. */
  captionIcon?: 'info' | 'lock' | null
  /** Fine print as a `NoteLine`: the label shows, the rest is its tooltip. */
  note?: ReactNode
  /** The children lay out themselves instead of as rows. */
  bare?: boolean
  secure?: boolean
  /** Pins visual tokens without marking the group as a modal-covering security surface (so sibling plugin pages stay clickable). */
  locked?: boolean
  children: ReactNode
}) {
  const id = useId()
  return (
    <section
      className="settings-group"
      data-settings-anchor={anchor}
      data-secure={secure ? '' : undefined}
      data-lock={locked && !secure ? '' : undefined}
      data-bare={bare ? '' : undefined}
      aria-labelledby={title ? id : undefined}>
      {(title || meta) && (
        <div className="settings-group-head" data-words-only={!title && typeof meta === 'string' ? '' : undefined}>
          {title && (
            <Tooltip content={tip}>
              <h3 id={id} tabIndex={tip ? 0 : undefined}>
                {title}
              </h3>
            </Tooltip>
          )}
          {meta && <span className="settings-group-meta">{meta}</span>}
        </div>
      )}
      {bare ? children : <div className="settings-card">{children}</div>}
      {caption && (
        <p className="settings-caption">
          {captionIcon && <Icon icon={captionIcon === 'lock' ? LockGlyph : InfoGlyph} size={14} />}
          <span>{caption}</span>
        </p>
      )}
      {note}
    </section>
  )
}

/** A 32px tile for a row that leads with an icon instead of a brand: the hover fill, a 16px glyph in ink-2. */
export function IconTile({ icon }: { icon: IconComponent }) {
  return (
    <span className="settings-icon-tile" aria-hidden="true">
      <Icon icon={icon} size={16} />
    </span>
  )
}

interface RowContent {
  leading?: ReactNode
  title: ReactNode
  /** State only (linked, last online, a count, a path); what a preference does goes in `tip`. */
  description?: ReactNode
  /** What the row's setting does, as its title's tooltip: never a line on the page. */
  tip?: string | undefined
  /** Record names are 500; preferences 400. */
  record?: boolean
  /** Offline or unavailable: the tile dims and the name turns ink-2; the state is in the description. */
  dim?: boolean
  className?: string
}

function RowText({
  title,
  description,
  tip,
  record,
  ids,
}: Pick<RowContent, 'title' | 'description' | 'tip' | 'record'> & { ids?: string }) {
  return (
    <span className="settings-row-text">
      <Tooltip content={tip}>
        <span
          id={ids ? `${ids}-title` : undefined}
          className="settings-row-title"
          data-record={record ? '' : undefined}
          tabIndex={tip ? 0 : undefined}>
          {title}
        </span>
      </Tooltip>
      {description && (
        <span id={ids ? `${ids}-description` : undefined} className="settings-row-description">
          {description}
        </span>
      )}
    </span>
  )
}

/** A row of a group, 52px or 60px with a description, with one trailing element (a picker, a switch, a button or a value) on the card's 16px line. */
export function SettingsRow({ leading, title, description, tip, record, dim, className, trailing }: RowContent & { trailing?: ReactNode }) {
  return (
    <div
      className={className ? `settings-row ${className}` : 'settings-row'}
      data-leading={leading ? '' : undefined}
      data-dim={dim ? '' : undefined}>
      {leading && <span className="settings-row-lead">{leading}</span>}
      <RowText title={title} description={description} tip={tip} record={record} />
      {trailing !== undefined && <span className="settings-row-end">{trailing}</span>}
    </div>
  )
}

/**
 * A row that is an object with its own actions: the tile and words open it, and what stands at the end (a status, a ⋯
 * menu) stays separate, because a button cannot hold other buttons.
 */
export function ObjectRow({
  leading,
  title,
  description,
  dim,
  className,
  label,
  trailing,
  onOpen,
  data,
}: RowContent & {
  label: string
  trailing?: ReactNode
  onOpen?: () => void
  /** Attributes that name the object for tests and lookups, such as `data-device-id`. */
  data?: Record<`data-${string}`, string>
}) {
  const body = (
    <>
      {leading && <span className="settings-row-lead">{leading}</span>}
      <RowText title={title} description={description} record />
    </>
  )
  return (
    <div
      {...data}
      className={className ? `settings-row ${className}` : 'settings-row'}
      data-leading={leading ? '' : undefined}
      data-dim={dim ? '' : undefined}>
      {onOpen ? (
        <button type="button" className="settings-row-main" aria-label={label} onClick={onOpen}>
          {body}
        </button>
      ) : (
        body
      )}
      {trailing !== undefined && <span className="settings-row-end">{trailing}</span>}
    </div>
  )
}

/** A settings row that opens a page or reveals its own rows. */
export function NavRow({
  leading,
  title,
  description,
  record,
  dim,
  className,
  value,
  label,
  disabled,
  disclosure,
  onClick,
}: RowContent & {
  value?: ReactNode
  label?: string
  disabled?: boolean
  disclosure?: { expanded: boolean; controls: string }
  onClick: () => void
}) {
  const id = useId()
  return (
    <button
      type="button"
      className={className ? `settings-row ${className}` : 'settings-row'}
      data-nav=""
      data-leading={leading ? '' : undefined}
      data-dim={dim ? '' : undefined}
      aria-label={label}
      aria-describedby={label === undefined && description ? `${id}-description` : undefined}
      aria-expanded={disclosure?.expanded}
      aria-controls={disclosure?.controls}
      disabled={disabled}
      onClick={onClick}>
      {leading && <span className="settings-row-lead">{leading}</span>}
      <RowText title={title} description={description} record={record} ids={id} />
      <span className="settings-row-end">
        {value !== undefined && <span className="settings-row-value">{value}</span>}
        <Icon icon={disclosure?.expanded ? ChevronDownGlyph : ChevronRightGlyph} size={12} className="settings-row-chevron" />
      </span>
    </button>
  )
}

/**
 * Rows of a card that come and go while the page is open (an allow-list entry, a project): a row that arrives opens
 * its height and fades in (180ms), one that leaves folds away and fades (140ms). Rows already there when the card
 * first shows do not move. The fold is a grid row going between 0fr and 1fr, so nothing but the height changes.
 */
export function FoldRows<T>({
  items,
  keyOf,
  className,
  children,
}: {
  items: readonly T[]
  keyOf: (item: T) => string
  className?: string
  children: (item: T) => ReactNode
}) {
  const shown = usePresence(items, keyOf, 'rows')
  return (
    <div
      className={className ? `settings-folds ${className}` : 'settings-folds'}
      ref={element => {
        // Only rows added after the first paint open from nothing.
        if (element) requestAnimationFrame(() => element.setAttribute('data-ready', ''))
      }}>
      {shown.map(({ item, leaving }) => (
        <div key={keyOf(item)} className="settings-fold" data-leaving={leaving ? '' : undefined} inert={leaving || undefined}>
          <div className="settings-fold-inner">{children(item)}</div>
        </div>
      ))}
    </div>
  )
}

/**
 * A closed-by-default part of a card or form (a plugin's files, its ID): the design system's chevron fold instead of the
 * browser's disclosure triangle, labelled by what it holds, never 「更多」. With `lazy` the body is first rendered when it
 * first opens. A search that lands on it or inside it opens it.
 */
export function SettingsFold({
  label,
  anchor,
  lazy = false,
  children,
}: {
  label: ReactNode
  anchor?: SettingsAnchor
  lazy?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const body = useId()
  const box = useRef<HTMLDivElement>(null)
  // Listening from the commit itself: a search waiting for this part sees it in the same task and asks at once.
  useLayoutEffect(() => {
    const element = box.current
    const reveal = () => {
      setOpen(true)
    }
    element?.addEventListener(SETTINGS_REVEAL_EVENT, reveal)
    return () => element?.removeEventListener(SETTINGS_REVEAL_EVENT, reveal)
  }, [])
  return (
    <div ref={box} className="settings-disclosure" data-settings-anchor={anchor}>
      <FoldHeader open={open} onOpenChange={setOpen} aria-controls={body}>
        {label}
      </FoldHeader>
      <Collapse open={open} id={body} lazy={lazy}>
        {children}
      </Collapse>
    </div>
  )
}

/** The way back from a page inside a section to the section (or from a list page to 电脑); from 768px only. */
export function BackLink({ label, onClick, ref }: { label: string; onClick: () => void; ref?: Ref<HTMLButtonElement> }) {
  return (
    <Button ref={ref} variant="ghost" icon={ChevronLeftGlyph} className="settings-back" onClick={onClick}>
      {label}
    </Button>
  )
}

/** The ⋯ button that opens a row's menu of actions; `label` names the row's object, as the menu does. */
export function moreButton(label: string) {
  return (props: MenuTriggerProps) => <IconButton {...props} label={label} icon={MoreGlyph} />
}

/** Settings sections loading their data: the design system's inline loading line. */
export function Loading({ label }: { label?: string }) {
  return <InlineLoading label={label ?? SETTINGS_COPY.loading} />
}

const SKELETON_WIDTHS = ['34%', '46%', '28%', '40%']

/**
 * A group's rows while its list is read, in the box of the rows they stand for: a `lead` px tile where the rows lead
 * with one, a name and a line under it. The section around them is already there; a screen reader hears 正在读取 once.
 */
export function SkeletonRows({ count = 3, lead }: { count?: number; lead?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="settings-row settings-skeleton-row" data-leading={lead ? '' : undefined}>
          {lead !== undefined && (
            <span className="settings-row-lead">
              <Skeleton width={lead} height={lead} />
            </span>
          )}
          <span className="settings-row-text">
            {index === 0 && (
              <span className="sr-only" role="status">
                {SETTINGS_COPY.loading}
              </span>
            )}
            <Skeleton width={SKELETON_WIDTHS[index % SKELETON_WIDTHS.length]} height={12} />
            <Skeleton width="56%" height={10} />
          </span>
        </div>
      ))}
    </>
  )
}
