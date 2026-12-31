import { useRef, useState, useEffect, type ComponentProps, type PointerEvent, type ReactNode } from 'react'
import { PanelLeftOpen } from 'lucide-react'
import { currentShell } from '../core/shell.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { shortcutKeys, shortcutButtonKeys } from '../workbenchShortcuts.ts'
import {
  Icon,
  IconButton,
  InboxGlyph,
  MOTION,
  NewSessionGlyph,
  SearchGlyph,
  Tooltip,
  ariaKeyShortcuts,
  isLayoutMoving,
  usePresence,
  watchLayoutMoving,
  type IconComponent,
} from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import type { Space } from '../sessions.ts'
import { SHELL_COPY } from './copy.ts'
import { BoardGlyph, ColleagueChatsGlyph, ProjectWorkspaceGlyph } from './railGlyphs.tsx'
import { indicatorTip, shellPlaces, shellRailLit, useSpaceIndicators, SpaceMark, WORK_NAV } from './SpaceNav.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { useStableCallback } from '../hooks/useStableCallback.ts'

const C = defineCopy(
  {
    nav: '工作台快捷导航',
    pin: '固定展开侧栏',
    preview: '预览',
  },
  {
    nav: 'Workbench shortcuts',
    pin: 'Keep sidebar open',
    preview: 'Preview',
  },
)
export function useRailPreview(shell: ShellState) {
  const enabled = shell.workbenchRail && !shell.inboxRail && shell.sidebarCollapsed && !shell.underSettings && !shell.marketplace
  const [peek, set] = useState<Space>()
  const lastPeekRef = useRef<Space | undefined>(undefined)
  if (enabled && peek) lastPeekRef.current = peek
  if (!enabled) lastPeekRef.current = undefined
  const presence = usePresence(Boolean(enabled && peek), MOTION.enterExit)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancel = useStableCallback(() => clearTimeout(timer.current))
  const close = useStableCallback(() => {
    cancel()
    lastPeekRef.current = undefined
    set(undefined)
  })
  const hover = useStableCallback((event: PointerEvent, space: Space) => {
    if (!enabled || isLayoutMoving() || event.pointerType !== 'mouse') return
    cancel()
    timer.current = setTimeout(() => {
      if (!isLayoutMoving()) set(space)
    }, 140)
  })
  const leave = useStableCallback(() => {
    cancel()
    if (peek)
      timer.current = setTimeout(() => {
        if (!shell.navigation.current?.querySelector('.sidebar-body:focus-within,.work-peek-title:focus-within')) set(undefined)
      }, 180)
  })
  useEffect(() => cancel, [cancel])
  useEffect(
    () =>
      watchLayoutMoving(() => {
        if (isLayoutMoving()) close()
      }),
    [close],
  )
  useEffect(() => {
    close()
  }, [enabled, shell.board, shell.route.entry, shell.route.projectId, shell.route.roomId, shell.route.myAgent?.id, shell.selectedId, close])
  useEffect(() => {
    if (!peek) return
    const dismiss = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape'
        || e.defaultPrevented
        || e.isComposing
        || document.querySelector('dialog[open],:popover-open:not([role=tooltip])')
      )
        return
      if (e.target instanceof HTMLElement && e.target.closest('input,textarea,[contenteditable=true]')) return
      if (e.target instanceof HTMLElement && e.target.closest('.sidebar-body,.work-peek-title')) {
        e.preventDefault()
        shell.navigation.current?.querySelector<HTMLButtonElement>('.rail-space[aria-checked=true]')?.focus({ preventScroll: true })
      }
      close()
    }
    window.addEventListener('keydown', dismiss, true)
    return () => window.removeEventListener('keydown', dismiss, true)
  }, [peek, close, shell.navigation])
  const shown = enabled ? (peek ?? (presence.leaving ? lastPeekRef.current : undefined)) : undefined
  return { peek: shown, leaving: Boolean(enabled && !peek && presence.leaving && shown), hover, close, leave, cancel }
}

/** A page's button in the rail's middle group. */
function RailPage({
  label,
  icon,
  lit,
  count = 0,
  shortcut,
  ...rest
}: ComponentProps<'button'> & {
  label: string
  icon: IconComponent
  /** Its page is on stage. */
  lit: boolean
  count?: number
  shortcut?: string | undefined
}) {
  return (
    <Tooltip side="right" content={label} {...(shortcut ? { shortcut } : {})} describe={false}>
      <button
        type="button"
        className="rail-place"
        aria-label={label}
        aria-current={lit ? 'page' : undefined}
        aria-description={count > 0 ? String(count) : undefined}
        data-lit={lit ? '' : undefined}
        {...rest}>
        <Icon icon={icon} size={20} solid={lit} />
        {count > 0 && (
          <span className="rail-count" aria-hidden="true">
            {count > 99 ? '99+' : count}
          </span>
        )}
      </button>
    </Tooltip>
  )
}

export function WorkRail({
  shell,
  agents,
  preview,
  children,
}: {
  children: ReactNode
  shell: ShellState
  agents: boolean
  preview: Omit<ReturnType<typeof useRailPreview>, 'leaving'> & { leaving?: boolean }
}) {
  useShortcutBindings()
  const { sidebarCollapsed, sidebarLens, waits } = shell
  const current = preview.peek ?? sidebarLens
  const indicators = useSpaceIndicators(waits, shell.chatUnread.count, current)
  const desktop = currentShell() !== null
  const keys = (id: 'new' | 'palette' | 'view') => {
    const caps = shortcutButtonKeys(id, desktop)
    const text = shortcutKeys(id, desktop)
    return { ...(caps ? { 'aria-keyshortcuts': ariaKeyShortcuts(caps) } : {}), ...(text ? { shortcut: text } : {}) }
  }
  // A list's button is a place like the others: its list in the column and where that list was left on the stage. The
  // column is shut and opened by its own control; a click here only opens a shut one, to show the list it asks for.
  const choose = (space: Space) => {
    preview.close()
    if (sidebarCollapsed && !shell.inboxRail) shell.setSidebarShut(false)
    shell.goSpace(space)
  }
  /** Keeps the previewed list open in the column. The stage stays: the preview was a look at the list, not a visit. */
  const pin = (space: Space) => {
    preview.close()
    shell.setLens(space)
    shell.setSidebarShut(false)
  }
  const places = shellPlaces(shell)
  const lit = shellRailLit(shell, places, preview.leaving ? undefined : preview.peek)
  const spaceButton = (space: Space) => {
    const active = current === space
    const indicator = indicators[space]
    const glyph = space === 'code' ? ProjectWorkspaceGlyph : ColleagueChatsGlyph
    return (
      <Tooltip
        key={space}
        side="right"
        content={preview.peek ? undefined : indicator ? indicatorTip(WORK_NAV[space], indicator) : WORK_NAV[space]}>
        <button
          type="button"
          role="radio"
          aria-checked={active}
          aria-label={WORK_NAV[space]}
          aria-description={indicator?.words}
          tabIndex={active ? 0 : -1}
          className="rail-space"
          data-lit={lit === space ? '' : undefined}
          onPointerEnter={e => preview.hover(e, space)}
          onPointerLeave={preview.cancel}
          onClick={() => choose(space)}
          onKeyDown={e => {
            if (!agents || !['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(e.key)) return
            e.preventDefault()
            const other = space === 'code' ? 'agents' : 'code'
            choose(other)
            e.currentTarget.parentElement?.closest('.space-switch')?.querySelector<HTMLButtonElement>('[aria-checked=false]')?.focus()
          }}>
          <Icon icon={glyph} size={20} solid={lit === space} />
          <span className="sr-only">{WORK_NAV[space]}</span>
          {indicator && <SpaceMark indicator={indicator} />}
        </button>
      </Tooltip>
    )
  }
  return (
    <>
      <div
        className="work-rail"
        onPointerOver={
          preview.peek
            ? event => {
                if (event.target instanceof Element && event.target.closest('button:not(.rail-space)')) preview.close()
              }
            : undefined
        }>
        <nav className="rail-commands" aria-label={C.nav}>
          <IconButton
            size="md"
            tipSide="right"
            className="rail-compose"
            {...keys('new')}
            icon={NewSessionGlyph}
            label={SHELL_COPY.startSession}
            data-space-primary=""
            onClick={shell.startOnStage}
          />
          <IconButton
            size="md"
            tipSide="right"
            {...keys('palette')}
            icon={SearchGlyph}
            label={SHELL_COPY.search}
            onClick={shell.openSearch}
          />
          <span className="rail-rule" />
          <div role="radiogroup" className="space-switch rail-spaces" aria-label={WORK_NAV.filter} aria-orientation="vertical">
            {spaceButton('code')}
            {agents && spaceButton('agents')}
          </div>
          <RailPage
            label={WORK_NAV.inbox}
            icon={InboxGlyph}
            lit={lit === 'inbox'}
            count={shell.inboxCount}
            onClick={() => shell.visitInbox()}
          />
          <RailPage label={WORK_NAV.board} icon={BoardGlyph} lit={lit === 'board'} {...keys('view')} onClick={() => shell.openBoard()} />
          {places.map(place => (
            <RailPage
              key={place.id}
              label={place.label}
              icon={place.icon}
              lit={lit === place.id}
              data-marketplace-nav={place.id === 'marketplace' ? '' : undefined}
              onClick={place.open}
            />
          ))}
          <span className="rail-spacer" aria-hidden="true" />
        </nav>
        {children}
      </div>
      {preview.peek && (
        <div className="work-peek-title" data-leaving={preview.leaving ? '' : undefined}>
          {WORK_NAV[preview.peek]} · {C.preview}
          <IconButton icon={PanelLeftOpen} size="sm" label={C.pin} onClick={() => pin(current)} />
        </div>
      )}
    </>
  )
}
