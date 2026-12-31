import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconButton, MoreGlyph, isKeyboardFocusVisible, type MenuItem, type MenuTriggerProps } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { ROW_REST_MS } from '../hooks/useRowPrefetch.ts'
import { Menu, rowOf, type MenuSection } from './overlays.tsx'
import { SESSION_LIST_COPY } from './sessionList.copy.ts'
import { neighbourRow } from './sidebarNavigation.ts'

const COPY = defineCopy(
  { action: (label: string, title: string) => `${label}：${title}` },
  { action: (label: string, title: string) => `${label} ${title}` },
)

/** The 重命名 item of a row's menu, made to edit the title in place; the header, the board and the phone keep the dialog. */
export const renameInPlace = (sections: MenuSection[], edit: () => void): MenuSection[] =>
  sections.map(section => ({
    ...section,
    items: section.items.map(item => (item.id === 'rename' && !('choices' in item) ? { ...item, onSelect: edit } : item)),
  }))

interface SessionRowProps {
  title: string
  menu: () => MenuSection[]
  selected: boolean
  strong?: boolean
  unread?: boolean
  archived?: boolean | undefined
  pinnedCopy?: boolean
  remoteLabel?: string
  children: ReactNode
}

/** The menu is authoritative for permissions and disabled reasons. Keep shortcuts and their tooltips
 * out of the DOM until this row receives a pointer or keyboard focus, including remote rows. */
export function SessionRow({
  title,
  menu,
  selected,
  strong,
  unread,
  archived,
  pinnedCopy = false,
  remoteLabel,
  children,
  ...attributes
}: SessionRowProps) {
  const row = useRef<HTMLDivElement>(null)
  // Pointer and keyboard can share one row. Moving focus within it leaves the buttons mounted.
  const [revealed, reveal] = useState(false)
  // A scroll or a space switch can send pointerenter without the pointer moving. Start only on a move.
  const rest = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => clearTimeout(rest.current), [])
  const cancelRest = () => {
    clearTimeout(rest.current)
    rest.current = undefined
  }
  // Compute the next focus target while the original row is still present, before either action removes it.
  const select = (item: Pick<MenuItem, 'id' | 'onSelect'>) => {
    const action = pinnedCopy && item.id === 'pin' ? 'unpin' : item.id === 'archive' ? 'archive' : undefined
    const current = row.current
    const next =
      action && current && [...current.querySelectorAll(':focus-visible')].some(isKeyboardFocusVisible)
        ? neighbourRow(current, action)
        : null
    item.onSelect()
    next?.focus()
  }
  const sections = (): MenuSection[] =>
    menu().map(group => ({
      ...group,
      items: group.items.map(item => {
        if ('choices' in item || (item.id !== 'archive' && item.id !== 'pin')) return item
        return { ...item, onSelect: () => select(item) }
      }),
    }))
  const shortcuts = !revealed
    ? null
    : menu()
        .flatMap(group => group.items)
        .map(item => {
          if ('choices' in item || !item.icon) return null
          const pin = item.id === 'pin' || item.id === 'toggle-pin'
          if (item.id !== 'archive' && !(pin && !archived)) return null
          return (
            <IconButton
              key={item.id}
              className={pin ? 'session-item-pin' : 'session-item-archive'}
              size="xs"
              icon={item.icon}
              label={COPY.action(item.label, title)}
              tooltip={item.disabled ? item.disabledReason : item.label}
              disabled={item.disabled}
              onClick={() => select(item)}
            />
          )
        })
        .filter(Boolean)
  const trigger = (props: MenuTriggerProps) => (
    <IconButton
      {...props}
      className="session-item-more"
      size="xs"
      label={remoteLabel ?? SESSION_LIST_COPY.moreFor(title)}
      tooltip={remoteLabel ?? SESSION_LIST_COPY.more}
      icon={MoreGlyph}
    />
  )
  return (
    <div
      {...attributes}
      ref={row}
      data-actions={shortcuts ? shortcuts.length + 1 : undefined}
      className={`session-item${selected ? ' is-selected' : ''}${strong ? ' is-strong' : ''}${unread ? ' is-unread' : ''}`}
      onPointerMove={event => {
        if (revealed || rest.current !== undefined || event.pointerType === 'touch') return
        rest.current = setTimeout(() => reveal(true), ROW_REST_MS)
      }}
      onPointerLeave={event => {
        cancelRest()
        const active = document.activeElement
        const keyboardInside = active instanceof HTMLElement && event.currentTarget.contains(active) && !('pointerFocus' in active.dataset)
        if (revealed && !event.currentTarget.querySelector('[aria-expanded="true"]') && !keyboardInside) reveal(false)
      }}
      onFocus={event => {
        cancelRest()
        if (!revealed && !(event.target instanceof HTMLElement && 'pointerFocus' in event.target.dataset)) reveal(true)
      }}
      onBlur={event => {
        const { currentTarget, relatedTarget } = event
        if (!currentTarget.contains(relatedTarget) && !currentTarget.matches(':hover')) reveal(false)
      }}>
      {children}
      <span className="session-tail">
        <span className="session-actions">
          {shortcuts}
          <Menu
            label={remoteLabel ?? SESSION_LIST_COPY.actionsFor(title)}
            context={rowOf('.session-item')}
            sections={sections}
            frosted={!remoteLabel}
            trigger={trigger}
          />
        </span>
      </span>
    </div>
  )
}
