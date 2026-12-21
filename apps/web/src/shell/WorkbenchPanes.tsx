import { IconButton, PanelLeftGlyph, PanelRightGlyph, TerminalGlyph } from '@latch-code/ui'
import { currentShell } from '../core/shell.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import type { ShellState } from './useShellLayout.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    panes: '工作台面板',
    expandSidebar: '展开侧栏',
    collapseSidebar: '收起侧栏',
    terminal: '终端',
    sidePanel: '侧边面板',
  },
  {
    panes: 'Workbench panes',
    expandSidebar: 'Expand sidebar',
    collapseSidebar: 'Collapse sidebar',
    terminal: 'Terminal',
    sidePanel: 'Side panel',
  },
)

export function workbenchPanes(shell: ShellState) {
  // 看板 has no session list, panel or terminal of its own. An embedded remote stage has no sidebar of its own.
  // In Code space, keep the IDE 3-pane cluster [left, terminal, right] together in `WorkbenchPanes`.
  // In 我的 Agent space, anchor the left-sidebar toggle directly on the LEFT inside `.titlebar-lead` above the sidebar
  // it controls so it never sits stranded on the far-right edge (where it reads like a right drawer toggle in Group
  // Chat rooms and empty Agent views) and never teleports across empty chats, active chats, rooms, or overview.
  const code = shell.route.entry === 'sessions' && !shell.board
  const inAgents = shell.space === 'agents'
  const left = !shell.board && shell.sidebarColumn && !shell.embeddedStage && !inAgents
  const right = code && !shell.phone && (shell.route.start ? shell.homeInspector : Boolean(shell.summary || shell.canBrowseFiles))
  return { left, terminal: shell.canTerminal, right }
}

export function WorkbenchPanes({ shell }: { shell: ShellState }) {
  useShortcutBindings()
  const panes = workbenchPanes(shell)
  if (!panes.left && !panes.terminal && !panes.right) return null
  const desktop = currentShell() !== null
  const panelOpen = (shell.columnOpen && !shell.profileColumn) || (shell.pageMode && shell.infoPage && !shell.route.start)
  return (
    <div className="workbench-pane-controls" role="group" aria-label={COPY.panes}>
      {panes.left && (
        <IconButton
          ref={shell.sidebarToggle}
          label={shell.sidebarCollapsed ? COPY.expandSidebar : COPY.collapseSidebar}
          icon={PanelLeftGlyph}
          shortcut={shortcutKeys('sidebar', desktop) ?? undefined}
          aria-controls="session-navigation"
          aria-expanded={!shell.sidebarCollapsed}
          onClick={() => shell.setSidebarShut(!shell.sidebarCollapsed)}
        />
      )}
      {panes.terminal && (
        <IconButton
          ref={shell.terminalToggle}
          label={COPY.terminal}
          icon={TerminalGlyph}
          shortcut={shortcutKeys('terminal', desktop) ?? undefined}
          pressed={shell.terminalInPanel ? shell.panelVisible && shell.panelSelected === 'terminal' : shell.terminalOpen}
          {...(shell.terminalInPanel ? {} : { 'aria-controls': 'terminal-dock' })}
          onClick={shell.toggleTerminal}
        />
      )}
      {panes.right && (
        <IconButton
          ref={shell.panelToggle}
          label={COPY.sidePanel}
          icon={PanelRightGlyph}
          shortcut={shortcutKeys('side-panel', desktop) ?? undefined}
          pressed={panelOpen}
          onClick={event => shell.togglePanel(event.detail === 0)}
        />
      )}
    </div>
  )
}
