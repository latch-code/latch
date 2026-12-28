import { useRef, useState, useEffect, type PointerEvent, type ReactNode } from 'react'
import { FolderGit2, MessagesSquare, Search, Inbox, Columns3, SquarePen, Sun, Moon, Keyboard, PanelLeftOpen } from 'lucide-react'
import { currentShell } from '../core/shell.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { shortcutKeys, shortcutButtonKeys } from '../workbenchShortcuts.ts'
import { IconButton, Tooltip, ariaKeyShortcuts } from '@latch-code/ui'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { defineCopy } from '../core/i18n.ts'
import { setPreference } from '../preferences.ts'
import type { Space } from '../sessions.ts'
import { SHELL_COPY } from './copy.ts'
import { ShellNewAgent, SidebarTools, type SidebarLinks, WAITS_TITLE, WORK_NAV } from './SpaceNav.tsx'
import { RecentButton } from './WorkHistory.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { useStableCallback } from '../hooks/useStableCallback.ts'

const C = defineCopy(
  {
    nav: '工作台快捷导航',
    light: '切换为浅色',
    dark: '切换为深色',
    help: '键盘快捷键',
    pin: '固定展开侧栏',
    preview: '预览',
  },
  {
    nav: 'Workbench shortcuts',
    light: 'Switch to light mode',
    dark: 'Switch to dark mode',
    help: 'Keyboard shortcuts',
    pin: 'Keep sidebar open',
    preview: 'Preview',
  },
)
export function useRailPreview(shell: ShellState) {
  const enabled =
    shell.workbenchRail
    && shell.sidebarCollapsed
    && !shell.board
    && !shell.underSettings
    && !shell.marketplace
    && !shell.sidebarDrag
    && !shell.remoteStageActive
  const [peek, set] = useState<Space>()
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cancel = useStableCallback(() => clearTimeout(timer.current))
  const close = useStableCallback(() => {
    cancel()
    set(undefined)
  })
  const hover = useStableCallback((event: PointerEvent, space: Space) => {
    if (!enabled || event.pointerType !== 'mouse') return
    cancel()
    timer.current = setTimeout(() => set(space), 140)
  })
  const leave = useStableCallback(() => {
    cancel()
    if (peek)
      timer.current = setTimeout(() => {
        if (!shell.navigation.current?.querySelector('.sidebar-body:focus-within,.work-peek-title:focus-within')) set(undefined)
      }, 180)
  })
  useEffect(() => cancel, [cancel])
  useEffect(() => {
    close()
  }, [enabled, shell.route.entry, shell.route.projectId, shell.route.roomId, shell.route.myAgent?.id, shell.selectedId, close])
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
  return { peek: enabled ? peek : undefined, hover, close, leave, cancel }
}

export function WorkRail({
  shell,
  agents,
  links,
  preview,
  children,
}: {
  children: ReactNode
  shell: ShellState
  links: SidebarLinks
  agents: boolean
  preview: ReturnType<typeof useRailPreview>
}) {
  useShortcutBindings()
  const { sidebarCollapsed, sidebarLens, route, waits } = shell
  const keys = (id: 'new' | 'palette' | 'view' | 'shortcuts') => {
    const desktop = currentShell() !== null
    const caps = shortcutButtonKeys(id, desktop)
    const text = shortcutKeys(id, desktop)
    return { ...(caps ? { 'aria-keyshortcuts': ariaKeyShortcuts(caps) } : {}), ...(text ? { shortcut: text } : {}) }
  }
  const choose = (space: Space) => {
    preview.close()
    shell.setLens(space)
    if (sidebarCollapsed || space === sidebarLens) shell.setSidebarShut(!sidebarCollapsed)
  }
  const spaceButton = (space: Space) => {
    const active = (preview.peek ?? sidebarLens) === space
    const waiting = !active && Boolean(waits[space])
    const Icon = space === 'code' ? FolderGit2 : MessagesSquare
    return (
      <Tooltip key={space} content={preview.peek ? undefined : waiting ? WAITS_TITLE[space] : WORK_NAV[space]}>
        <button
          type="button"
          role="radio"
          aria-checked={active}
          aria-label={WORK_NAV[space]}
          aria-description={waiting ? WAITS_TITLE[space] : undefined}
          tabIndex={active ? 0 : -1}
          className="rail-space"
          onPointerEnter={e => preview.hover(e, space)}
          onPointerLeave={preview.cancel}
          onClick={() => choose(space)}
          onKeyDown={e => {
            if (!agents || !['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight'].includes(e.key)) return
            e.preventDefault()
            const other = space === 'code' ? 'agents' : 'code'
            preview.close()
            shell.setLens(other)
            if (sidebarCollapsed) shell.setSidebarShut(false)
            e.currentTarget.parentElement?.closest('.space-switch')?.querySelector<HTMLButtonElement>('[aria-checked=false]')?.focus()
          }}>
          <Icon size={18} aria-hidden />
          <span className="sr-only">{WORK_NAV[space]}</span>
          {waiting && <i className="space-dot" aria-hidden />}
        </button>
      </Tooltip>
    )
  }
  const dark = useShellTheme() === 'dark'
  const inboxCount = shell.inboxCount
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
            {...keys('new')}
            icon={SquarePen}
            label={SHELL_COPY.startSession}
            data-space-primary=""
            onClick={shell.startOnStage}
          />
          <IconButton size="md" {...keys('palette')} icon={Search} label={SHELL_COPY.search} onClick={shell.openSearch} />
          <RecentButton />
          <span className="rail-rule" />
          <div role="radiogroup" className="space-switch rail-spaces" aria-label={WORK_NAV.filter} aria-orientation="vertical">
            {spaceButton('code')}
            {agents && spaceButton('agents')}
          </div>
          <IconButton
            size="md"
            aria-description={inboxCount > 0 ? String(inboxCount) : undefined}
            icon={Inbox}
            label={WORK_NAV.inbox}
            pressed={!!(shell.remoteStageActive ? shell.position?.inbox : route.inbox)}
            onClick={() => shell.visitInbox()}
            badge={inboxCount ? <span className="rail-count">{inboxCount > 99 ? '99+' : inboxCount}</span> : undefined}
          />
          <IconButton size="md" {...keys('view')} icon={Columns3} label={WORK_NAV.board} onClick={() => shell.openBoard()} />
          <SidebarTools
            rail
            links={links}
            hasSpaces={agents}
            primary={<ShellNewAgent shell={shell} compact size="md" className="sidebar-compact-action is-primary" />}
          />
          <IconButton
            className="rail-theme"
            size="md"
            icon={dark ? Sun : Moon}
            label={dark ? C.light : C.dark}
            onClick={() => setPreference('theme', dark ? 'light' : 'dark')}
          />
          <IconButton size="md" {...keys('shortcuts')} icon={Keyboard} label={C.help} onClick={() => shell.setShortcutsOpen(true)} />
        </nav>
        {children}
      </div>
      {preview.peek && (
        <div className="work-peek-title">
          {WORK_NAV[preview.peek]} · {C.preview}
          <IconButton icon={PanelLeftOpen} size="sm" label={C.pin} onClick={() => choose(preview.peek ?? sidebarLens)} />
        </div>
      )}
    </>
  )
}
