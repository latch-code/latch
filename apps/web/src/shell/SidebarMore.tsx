import {
  forwardRef,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MutableRefObject,
  type Ref,
} from 'react'
import { ChevronDown, ChevronUp, SlidersHorizontal } from 'lucide-react'
import {
  Button,
  CheckGlyph,
  ChevronLeftGlyph,
  ICON_STROKE,
  Icon,
  type IconComponent,
  IconButton,
  MoreGlyph,
  Popover,
  Switch,
  Tooltip,
  useLayerClose,
  useLayerOpen,
} from '@latch-code/ui'
import { defineCopy, useLocale } from '../core/i18n.ts'
import type { SidebarNavItemId } from '../preferences.ts'
import { SHELL_COPY } from './copy.ts'
import { moveSidebarNavItem, resetSidebarNav, toggleSidebarNavItem, type ResolvedSidebarNav } from './sidebarNav.ts'

const COPY = defineCopy(
  {
    more: '更多',
    tools: '快捷工具',
    customize: '自定义侧边栏',
    customizeSpace: (space: string) => `自定义 · ${space}`,
    reset: '恢复默认',
    back: '返回',
    moveUp: (name: string) => `上移 ${name}`,
    moveDown: (name: string) => `下移 ${name}`,
    showInSidebar: (name: string) => `在侧栏显示 ${name}`,
  },
  {
    more: 'More',
    tools: 'Quick tools',
    customize: 'Customize sidebar',
    customizeSpace: (space: string) => `Customize · ${space}`,
    reset: 'Reset',
    back: 'Back',
    moveUp: (name: string) => `Move ${name} up`,
    moveDown: (name: string) => `Move ${name} down`,
    showInSidebar: (name: string) => `Show ${name} in sidebar`,
  },
)

export interface SidebarExtraAction {
  id: string
  label: string
  icon: IconComponent
  active?: boolean | undefined
  disabled?: boolean | undefined
  disabledReason?: string | undefined
  shortcut?: string | undefined
  marketplace?: boolean | undefined
  onSelect: () => void
}

export interface SidebarMoreHandle {
  /** Opens the popover straight into Customize mode, optionally focusing a specific item's switch. */
  openCustomize: (focusId?: SidebarNavItemId) => void
}

interface CustomizeRequest {
  token: number
  focusId?: SidebarNavItemId | undefined
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === 'function') ref(value)
  else if (ref && 'current' in ref) (ref as MutableRefObject<T | null>).current = value
}

function SidebarMoreBody({
  nav,
  showSpaceName,
  entries,
  utilities,
  request,
}: {
  nav: ResolvedSidebarNav
  showSpaceName: boolean
  entries: readonly SidebarExtraAction[]
  utilities: readonly SidebarExtraAction[]
  request: CustomizeRequest | null
}) {
  useLocale()
  const open = useLayerOpen()
  const close = useLayerClose()
  const baseId = useId()
  const bodyRef = useRef<HTMLDivElement>(null)
  const hasMenuItems = entries.length > 0 || utilities.length > 0
  const [customizing, setCustomizing] = useState(() => !hasMenuItems)
  const wasOpen = useRef(open)
  const previousMode = useRef<boolean | null>(null)
  const handledToken = useRef(0)
  const pendingFocus = useRef<
    { kind: 'switch'; id: SidebarNavItemId } | { kind: 'order'; id: SidebarNavItemId; dir: 'up' | 'down' } | { kind: 'first' } | null
  >(null)

  if (open !== wasOpen.current) {
    wasOpen.current = open
    if (open) {
      const requested = request !== null && request.token !== handledToken.current
      if (requested) {
        handledToken.current = request.token
        setCustomizing(true)
        if (request.focusId) pendingFocus.current = { kind: 'switch', id: request.focusId }
      } else {
        setCustomizing(!hasMenuItems)
      }
    } else {
      previousMode.current = null
      pendingFocus.current = null
    }
  } else if (open && request !== null && request.token !== handledToken.current) {
    handledToken.current = request.token
    setCustomizing(true)
    if (request.focusId) pendingFocus.current = { kind: 'switch', id: request.focusId }
  }

  const edit = customizing

  useLayoutEffect(() => {
    if (!open) return
    const target = pendingFocus.current
    if (target) {
      pendingFocus.current = null
      const focusTarget = () => {
        const root = bodyRef.current
        if (!root) return
        if (target.kind === 'switch') {
          document.getElementById(`${baseId}-${target.id}`)?.focus({ preventScroll: true })
          return
        }
        if (target.kind === 'order') {
          const row = root.querySelector<HTMLElement>(`[data-customize-id="${target.id}"]`)
          const preferred = row?.querySelector<HTMLButtonElement>(`[data-order="${target.dir}"]:not(:disabled)`)
          const opposite = row?.querySelector<HTMLButtonElement>(`[data-order="${target.dir === 'up' ? 'down' : 'up'}"]:not(:disabled)`)
          ;(preferred ?? opposite ?? document.getElementById(`${baseId}-${target.id}`))?.focus({ preventScroll: true })
          return
        }
        root.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true })
      }
      focusTarget()
      // Right-click opening runs before Popover's own opening focus effect; re-assert once after commit if needed.
      if (previousMode.current === null && target.kind === 'switch') {
        const frame = requestAnimationFrame(focusTarget)
        previousMode.current = edit
        return () => {
          cancelAnimationFrame(frame)
        }
      }
      previousMode.current = edit
      return undefined
    }
    if (previousMode.current !== null && previousMode.current !== edit) {
      bodyRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true })
    }
    previousMode.current = edit
    return undefined
  }, [open, edit, baseId, nav.pinned, nav.custom])

  if (!open) return null

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-more-item]')]
    if (items.length === 0) return
    const current = items.indexOf(event.target as HTMLButtonElement)
    let next = -1
    if (event.key === 'ArrowDown') next = current < 0 ? 0 : (current + 1) % items.length
    else if (event.key === 'ArrowUp') next = current <= 0 ? items.length - 1 : current - 1
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = items.length - 1
    if (next < 0) return
    event.preventDefault()
    items[next]?.focus({ preventScroll: true })
  }

  if (!edit) {
    const renderAction = (item: SidebarExtraAction) => {
      const button = (
        <button
          key={item.id}
          type="button"
          className="sidebar-more-item"
          data-more-item=""
          aria-disabled={item.disabled || undefined}
          aria-current={item.active ? 'page' : undefined}
          onClick={event => {
            if (item.disabled) {
              event.preventDefault()
              return
            }
            close()
            item.onSelect()
          }}>
          <Icon icon={item.icon} size={16} />
          <span className="sidebar-more-item-label">{item.label}</span>
          {item.shortcut && (
            <span className="sidebar-more-shortcut" aria-hidden="true">
              {item.shortcut}
            </span>
          )}
          {item.active && (
            <CheckGlyph className="sidebar-more-check" size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          )}
        </button>
      )
      return item.disabled && item.disabledReason ? (
        <Tooltip key={item.id} content={item.disabledReason}>
          {button}
        </Tooltip>
      ) : (
        button
      )
    }
    return (
      <div ref={bodyRef} className="sidebar-more-panel" onKeyDown={onMenuKeyDown}>
        {entries.length > 0 && (
          <div className="sidebar-more-list" role="group" aria-label={COPY.more}>
            {entries.map(renderAction)}
          </div>
        )}
        {entries.length > 0 && utilities.length > 0 && <div className="sidebar-more-divider" role="separator" />}
        {utilities.length > 0 && (
          <div className="sidebar-more-list" role="group" aria-label={COPY.tools}>
            {utilities.map(renderAction)}
          </div>
        )}
        {nav.available.length > 0 && (
          <>
            {hasMenuItems && <div className="sidebar-more-divider" role="separator" />}
            <button
              type="button"
              className="sidebar-more-item sidebar-more-customize-entry"
              data-more-item=""
              onClick={() => {
                setCustomizing(true)
              }}>
              <SlidersHorizontal size={16} strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
              <span className="sidebar-more-item-label">{COPY.customize}</span>
            </button>
          </>
        )}
      </div>
    )
  }

  const pinnedIndexById = new Map(nav.pinned.map((item, index) => [item.id, index]))
  const availableIds = nav.available.map(item => item.id)
  const ordered = [...nav.pinned, ...nav.overflow]
  const splitAt = nav.pinned.length > 0 && nav.overflow.length > 0 ? nav.pinned.length : -1
  const spaceLabel = nav.space === 'code' ? 'Code' : SHELL_COPY.agents
  const renderRow = (item: ResolvedSidebarNav['available'][number], index: number) => {
    const pinnedIndex = pinnedIndexById.get(item.id)
    const isPinned = pinnedIndex !== undefined
    const switchId = `${baseId}-${item.id}`
    const reorder = (delta: -1 | 1, source: 'order' | 'switch') => {
      pendingFocus.current =
        source === 'order' ? { kind: 'order', id: item.id, dir: delta === -1 ? 'up' : 'down' } : { kind: 'switch', id: item.id }
      moveSidebarNavItem(nav.space, nav.configured, availableIds, item.id, delta)
    }
    return (
      <div
        key={item.id}
        className="sidebar-customize-row"
        data-customize-id={item.id}
        data-group-start={index === splitAt ? '' : undefined}
        onKeyDown={event => {
          if (!isPinned || nav.pinned.length <= 1 || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
          const delta = event.key === 'ArrowUp' ? -1 : 1
          if ((delta === -1 && pinnedIndex === 0) || (delta === 1 && pinnedIndex === nav.pinned.length - 1)) return
          event.preventDefault()
          reorder(delta, 'switch')
        }}>
        <label className="sidebar-customize-label" htmlFor={switchId}>
          <Icon icon={item.icon} size={16} />
          <span className="sidebar-customize-name">{item.label}</span>
        </label>
        {isPinned && nav.pinned.length > 1 && (
          <span className="sidebar-customize-order">
            <IconButton
              size="xs"
              data-order="up"
              label={COPY.moveUp(item.label)}
              icon={ChevronUp}
              disabled={pinnedIndex === 0}
              onClick={() => {
                reorder(-1, 'order')
              }}
            />
            <IconButton
              size="xs"
              data-order="down"
              label={COPY.moveDown(item.label)}
              icon={ChevronDown}
              disabled={pinnedIndex === nav.pinned.length - 1}
              onClick={() => {
                reorder(1, 'order')
              }}
            />
          </span>
        )}
        <Switch
          id={switchId}
          checked={isPinned}
          label={COPY.showInSidebar(item.label)}
          onCheckedChange={checked => {
            pendingFocus.current = { kind: 'switch', id: item.id }
            toggleSidebarNavItem(nav.space, nav.configured, item.id, checked)
          }}
        />
      </div>
    )
  }

  return (
    <div ref={bodyRef} className="sidebar-customize-panel">
      <div className="sidebar-customize-head">
        {hasMenuItems && (
          <IconButton
            size="xs"
            label={COPY.back}
            icon={ChevronLeftGlyph}
            onClick={() => {
              setCustomizing(false)
            }}
          />
        )}
        <span className="sidebar-customize-title">{showSpaceName ? COPY.customizeSpace(spaceLabel) : COPY.customize}</span>
        {nav.custom && (
          <Button
            size="xs"
            variant="ghost"
            className="sidebar-customize-reset"
            onClick={() => {
              pendingFocus.current = { kind: 'first' }
              resetSidebarNav(nav.space)
            }}>
            {COPY.reset}
          </Button>
        )}
      </div>
      <div className="sidebar-customize-list" role="group" aria-label={COPY.customize}>
        {ordered.map(renderRow)}
      </div>
    </div>
  )
}

/**
 * Overflow navigation and per-device customization for the rail or classic sidebar.
 * Opens to the right of the sidebar so live edits never shift the popover under the pointer.
 */
export const SidebarMore = forwardRef<
  SidebarMoreHandle,
  {
    nav: ResolvedSidebarNav
    showSpaceName: boolean
    visible?: number
    rail?: boolean
    extraEntries?: readonly SidebarExtraAction[]
    utilities?: readonly SidebarExtraAction[]
  }
>(function SidebarMore({ nav, showSpaceName, visible = nav.pinned.length, rail = false, extraEntries = [], utilities = [] }, ref) {
  useLocale()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const nextToken = useRef(0)
  const [request, setRequest] = useState<CustomizeRequest | null>(null)

  const openCustomize = (focusId?: SidebarNavItemId) => {
    if (nav.available.length === 0) return
    setRequest({ token: ++nextToken.current, focusId })
    requestAnimationFrame(() => {
      if (triggerRef.current?.getAttribute('aria-expanded') !== 'true') {
        triggerRef.current?.click()
      }
    })
  }

  useImperativeHandle(ref, () => ({ openCustomize }))

  // Collapsed or short layouts tuck pinned items into More without altering the saved order or switches.
  const overflow = visible < nav.pinned.length ? [...nav.pinned.slice(visible), ...nav.overflow] : nav.overflow
  const entries: SidebarExtraAction[] = [...extraEntries, ...overflow]
  const activeEntry = entries.find(item => item.active)
  const overflowHasMarketplace = entries.some(item => item.marketplace)
  const hasMenuItems = entries.length > 0 || utilities.length > 0
  return (
    <Popover
      label={COPY.more}
      side="right"
      align={rail ? 'end' : 'start'}
      size="xs"
      frosted
      trigger={props => (
        <Tooltip
          side={rail ? 'right' : undefined}
          content={activeEntry?.label ?? (!hasMenuItems ? COPY.customize : COPY.more)}
          describe={false}>
          <button
            {...props}
            ref={element => {
              triggerRef.current = element
              assignRef(props.ref, element)
            }}
            type="button"
            className={rail ? 'rail-more sidebar-more-trigger' : 'sidebar-nav-row sidebar-more-trigger'}
            aria-label={COPY.more}
            aria-description={activeEntry?.label}
            aria-current={activeEntry ? 'page' : undefined}
            data-marketplace-nav={overflowHasMarketplace ? '' : undefined}
            onContextMenu={event => {
              if (nav.available.length === 0) return
              event.preventDefault()
              openCustomize()
            }}
            onKeyDown={event => {
              props.onKeyDown?.(event)
              if (nav.available.length === 0) return
              if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return
              event.preventDefault()
              openCustomize()
            }}>
            <Icon icon={MoreGlyph} size={16} solid={rail && Boolean(activeEntry)} />
            {!rail && <span>{COPY.more}</span>}
            {!rail && activeEntry && (
              <span className="sidebar-more-active-name" aria-hidden="true">
                {activeEntry.label}
              </span>
            )}
          </button>
        </Tooltip>
      )}>
      <SidebarMoreBody nav={nav} entries={entries} utilities={utilities} showSpaceName={showSpaceName} request={request} />
    </Popover>
  )
})
