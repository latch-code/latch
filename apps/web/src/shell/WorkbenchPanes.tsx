import { IconButton, PanelRightGlyph, TerminalGlyph } from '@latch-code/ui'
import { currentShell } from '../core/shell.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import type { ShellState } from './useShellLayout.tsx'
import { defineCopy } from '../core/i18n.ts'
import { preloadPanel } from '../panel/lazyPanels.tsx'
import { preloadTerminalPanel } from './TerminalDock.tsx'

const COPY = defineCopy(
  {
    panes: '工作台面板',
    terminal: '终端',
    sshTools: 'SSH 终端与端口',
    sidePanel: '侧边面板',
  },
  {
    panes: 'Workbench panes',
    terminal: 'Terminal',
    sshTools: 'SSH terminal and ports',
    sidePanel: 'Side panel',
  },
)

export function workbenchPanes(shell: ShellState) {
  // 看板 has no session list, panel or terminal of its own. The left-sidebar toggle always lives on the left inside
  // `.titlebar-lead` right above the sidebar it controls; `WorkbenchPanes` holds only bottom/right workspace panes.
  const code = shell.route.entry === 'sessions' && !shell.board
  const agentProfile =
    shell.route.entry === 'agents' && !shell.board && !shell.phone && Boolean(shell.profileOwner && shell.profileReadable)
  const right =
    (code && !shell.phone && (shell.route.start ? shell.homeInspector : Boolean(shell.summary || shell.canBrowseFiles))) || agentProfile
  const sshTerminal = code && !shell.phone && !shell.marketplace && Boolean(shell.toggleSshTools)
  const terminal = (shell.canTerminal || sshTerminal) && !shell.boardOnStage
  // A page or a computer without a terminal or a panel of its own keeps the toggles' places: going to a session, or to
  // another computer, moves nothing beside them.
  const paged = !shell.phone && !shell.boardWindow
  return {
    terminal,
    terminalPlace: !terminal && paged,
    right,
    rightPlace: !right && paged,
  }
}

export function WorkbenchPanes({ shell }: { shell: ShellState }) {
  useShortcutBindings()
  const panes = workbenchPanes(shell)
  if (!panes.terminal && !panes.terminalPlace && !panes.right && !panes.rightPlace) return null
  const desktop = currentShell() !== null
  const isSshOnly = !shell.canTerminal && Boolean(shell.toggleSshTools)
  const agentPageProfile = shell.route.entry === 'agents' && !shell.phone && shell.profileShown !== null
  const panelOpen = shell.columnOpen || (shell.pageMode && shell.infoPage && !shell.route.start) || agentPageProfile
  return (
    <div className="workbench-pane-controls" role="group" aria-label={COPY.panes}>
      {panes.terminal && !isSshOnly && (
        <IconButton
          ref={shell.terminalToggle}
          label={COPY.terminal}
          icon={TerminalGlyph}
          shortcut={shortcutKeys('terminal', desktop) ?? undefined}
          pressed={
            shell.terminalInPanel ? shell.panelVisible && shell.panelSelected === 'terminal' : shell.terminalOpen || shell.anySshDockOpen
          }
          {...(shell.terminalInPanel ? {} : { 'aria-controls': 'terminal-dock' })}
          onPointerEnter={preloadTerminalPanel}
          onFocus={preloadTerminalPanel}
          onClick={shell.toggleTerminal}
        />
      )}
      {panes.terminal && isSshOnly && (
        <IconButton
          ref={shell.terminalToggle}
          label={COPY.sshTools}
          tooltip={COPY.sshTools}
          icon={TerminalGlyph}
          shortcut={shortcutKeys('terminal', true) ?? undefined}
          pressed={shell.sshDockOpen}
          onPointerEnter={preloadTerminalPanel}
          onFocus={preloadTerminalPanel}
          onClick={shell.toggleSshTools}
        />
      )}
      {panes.terminalPlace && <span className="workbench-pane-place" aria-hidden="true" />}
      {panes.right && (
        <IconButton
          ref={shell.panelToggle}
          label={COPY.sidePanel}
          icon={PanelRightGlyph}
          shortcut={shortcutKeys('side-panel', desktop) ?? undefined}
          pressed={panelOpen}
          onPointerEnter={() => {
            if (shell.panelSelected) preloadPanel(shell.panelSelected)
          }}
          onFocus={() => {
            if (shell.panelSelected) preloadPanel(shell.panelSelected)
          }}
          onClick={event => shell.togglePanel(event.detail === 0)}
        />
      )}
      {panes.rightPlace && <span className="workbench-pane-place" aria-hidden="true" />}
    </div>
  )
}
