import { useRef, useState, useEffect, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { Sun, Moon, Keyboard, Clock3, UserRoundPlus, PanelLeftOpen } from 'lucide-react'
import { currentShell } from '../core/shell.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { shortcutKeys, shortcutButtonKeys } from '../workbenchShortcuts.ts'
import { Icon, IconButton, InboxGlyph, NewSessionGlyph, OverviewGlyph, SearchGlyph, Tooltip, ariaKeyShortcuts } from '@latch-code/ui'
import { useShellTheme } from '../hooks/useShellTheme.ts'
import { defineCopy } from '../core/i18n.ts'
import { setPreference } from '../preferences.ts'
import type { Space } from '../sessions.ts'
import { SHELL_COPY } from './copy.ts'
import { BoardGlyph, ColleagueChatsGlyph, ProjectWorkspaceGlyph } from './railGlyphs.tsx'
import { SidebarMore, type SidebarExtraAction, type SidebarMoreHandle } from './SidebarMore.tsx'
import { indicatorTip, type SidebarLinks, spaceIndicator, SpaceMark, WORK_NAV } from './SpaceNav.tsx'
import { useWorkHistory } from './WorkHistory.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { useStableCallback } from '../hooks/useStableCallback.ts'

const C = defineCopy(
  {
    nav: '工作台快捷导航',
    recent: '最近访问',
    light: '切换为浅色',
    dark: '切换为深色',
    help: '键盘快捷键',
    pin: '固定展开侧栏',
    preview: '预览',
  },
  {
    nav: 'Workbench shortcuts',
    recent: 'Recent visits',
    light: 'Switch to light mode',
    dark: 'Switch to dark mode',
    help: 'Keyboard shortcuts',
    pin: 'Keep sidebar open',
    preview: 'Preview',
  },
)
export function useRailPreview(shell: ShellState) {
  const enabled =
    shell.workbenchRail && shell.sidebarCollapsed && !shell.board && !shell.underSettings && !shell.marketplace && !shell.sidebarDrag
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
  moreRef,
  preview,
  children,
}: {
  children: ReactNode
  shell: ShellState
  links: SidebarLinks
  moreRef?: RefObject<SidebarMoreHandle | null> | undefined
  agents: boolean
  preview: ReturnType<typeof useRailPreview>
}) {
  useShortcutBindings()
  const history = useWorkHistory()
  const { sidebarCollapsed, sidebarLens, route, waits } = shell
  const desktop = currentShell() !== null
  const keys = (id: 'new' | 'palette' | 'view' | 'shortcuts') => {
    const caps = shortcutButtonKeys(id, desktop)
    const text = shortcutKeys(id, desktop)
    return { ...(caps ? { 'aria-keyshortcuts': ariaKeyShortcuts(caps) } : {}), ...(text ? { shortcut: text } : {}) }
  }
  const choose = (space: Space) => {
    preview.close()
    shell.setLens(space)
    if (sidebarCollapsed || space === sidebarLens) shell.setSidebarShut(!sidebarCollapsed)
  }
  const dark = useShellTheme() === 'dark'
  const inboxCount = shell.inboxCount
  const inboxActive = !!(shell.remoteStageActive ? shell.position?.inbox : route.inbox)
  const spaceButton = (space: Space) => {
    const active = (preview.peek ?? sidebarLens) === space
    const solid = active && !(sidebarCollapsed && inboxActive && !preview.peek)
    const indicator = spaceIndicator(space, { waiting: waits[space], unread: shell.chatUnread.count, current: active })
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
          <Icon icon={glyph} size={20} solid={solid} />
          <span className="sr-only">{WORK_NAV[space]}</span>
          {indicator && <SpaceMark indicator={indicator} />}
        </button>
      </Tooltip>
    )
  }
  const viewKeys = keys('view')
  const shortcutHelp = keys('shortcuts')
  const targetHost = shell.computerFocus ?? (shell.remoteStageActive ? shell.settledHostId : undefined)
  const stagedRemote = targetHost ? shell.desktopComputers?.computers.find(item => !item.local && item.hostId === targetHost) : undefined
  const canCreateAgent = stagedRemote
    ? Boolean(stagedRemote.canRun && stagedRemote.agents)
    : shell.access.scopes.has('run') && shell.snapshot.device.dataScope === 'all'
  const newAgentOffline = stagedRemote ? stagedRemote.state !== 'online' : shell.connection === 'offline'
  const newAgentActive = !stagedRemote && shell.route.entry === 'agents' && shell.route.myAgent?.id === 'new'
  const collapsedEntries: SidebarExtraAction[] =
    sidebarCollapsed && links.overview
      ? [
          {
            id: 'overview',
            label: SHELL_COPY.overview,
            icon: OverviewGlyph,
            active: links.overview.active,
            onSelect: links.overview.open,
          },
          ...(canCreateAgent
            ? [
                {
                  id: 'new-agent',
                  label: SHELL_COPY.newAgent,
                  icon: UserRoundPlus,
                  active: newAgentActive,
                  disabled: newAgentOffline,
                  disabledReason: newAgentOffline ? CONNECTION_COPY.offline : undefined,
                  onSelect: () => shell.openMyAgent({ id: 'new' }),
                },
              ]
            : []),
        ]
      : []
  const utilities: SidebarExtraAction[] = [
    ...(history?.recent
      ? [
          {
            id: 'recent',
            label: C.recent,
            icon: Clock3,
            shortcut: desktop ? '⌥⇧H' : 'Alt Shift H',
            onSelect: history.recent,
          },
        ]
      : []),
    {
      id: 'theme',
      label: dark ? C.light : C.dark,
      icon: dark ? Sun : Moon,
      onSelect: () => setPreference('theme', dark ? 'light' : 'dark'),
    },
    {
      id: 'shortcuts',
      label: C.help,
      icon: Keyboard,
      shortcut: shortcutHelp.shortcut,
      onSelect: () => shell.setShortcutsOpen(true),
    },
  ]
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
          <Tooltip side="right" content={WORK_NAV.inbox} describe={false}>
            <button
              type="button"
              className="rail-place"
              aria-label={WORK_NAV.inbox}
              aria-pressed={inboxActive}
              aria-description={inboxCount > 0 ? String(inboxCount) : undefined}
              onClick={() => shell.visitInbox()}>
              <Icon icon={InboxGlyph} size={20} solid={inboxActive} />
              {inboxCount > 0 && (
                <span className="rail-count" aria-hidden="true">
                  {inboxCount > 99 ? '99+' : inboxCount}
                </span>
              )}
            </button>
          </Tooltip>
          <Tooltip side="right" content={WORK_NAV.board} shortcut={viewKeys.shortcut} describe={false}>
            <button
              type="button"
              className="rail-place"
              aria-label={WORK_NAV.board}
              {...(viewKeys['aria-keyshortcuts'] ? { 'aria-keyshortcuts': viewKeys['aria-keyshortcuts'] } : {})}
              onClick={() => shell.openBoard()}>
              <Icon icon={BoardGlyph} size={20} />
            </button>
          </Tooltip>
          <span className="rail-spacer" aria-hidden="true" />
          <SidebarMore
            ref={moreRef}
            rail
            nav={links.nav}
            visible={sidebarCollapsed ? 0 : links.nav.pinned.length}
            showSpaceName={agents}
            extraEntries={collapsedEntries}
            utilities={utilities}
          />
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
