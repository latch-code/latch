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
    sidePanel: '侧边面板',
  },
  {
    panes: 'Workbench panes',
    terminal: 'Terminal',
    sidePanel: 'Side panel',
  },
)

export function workbenchPanes(shell: ShellState) {
  // 看板 has no session list, panel or terminal of its own. The left-sidebar toggle always lives on the left inside
  // `.titlebar-lead` right above the sidebar it controls; `WorkbenchPanes` holds only bottom/right workspace panes.
  const code = shell.route.entry === 'sessions' && !shell.board
  const right = code && !shell.phone && (shell.route.start ? shell.homeInspector : Boolean(shell.summary || shell.canBrowseFiles))
  // The start page without a panel of its own keeps the toggle's place: a session opened from it moves nothing beside it.
  const rightPlace = !right && code && !shell.phone && shell.route.start
  return { terminal: shell.canTerminal, right, rightPlace }
}

export function WorkbenchPanes({ shell }: { shell: ShellState }) {
  useShortcutBindings()
  const panes = workbenchPanes(shell)
  if (!panes.terminal && !panes.right && !panes.rightPlace) return null
  const desktop = currentShell() !== null
  const panelOpen = (shell.columnOpen && !shell.profileColumn) || (shell.pageMode && shell.infoPage && !shell.route.start)
  return (
    <div className="workbench-pane-controls" role="group" aria-label={COPY.panes}>
      {panes.terminal && (
        <IconButton
          ref={shell.terminalToggle}
          label={COPY.terminal}
          icon={TerminalGlyph}
          shortcut={shortcutKeys('terminal', desktop) ?? undefined}
          pressed={shell.terminalInPanel ? shell.panelVisible && shell.panelSelected === 'terminal' : shell.terminalOpen}
          {...(shell.terminalInPanel ? {} : { 'aria-controls': 'terminal-dock' })}
          onPointerEnter={preloadTerminalPanel}
          onFocus={preloadTerminalPanel}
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
