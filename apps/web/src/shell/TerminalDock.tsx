import { memo, useMemo, useState } from 'react'
import { ResizeHandle } from '@latch-code/ui'
import { LazyTerminalPanel, preloadTerminal } from '../panel/terminal/LazyTerminal.tsx'
import type { PeerTerminalTab, SshTerminalTargetOption } from '../panel/terminal/TerminalPanel.tsx'
import { useFillAsk } from '../panel/terminal/fills.ts'
import { paneStorageKey } from '../panel/terminal/panes.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { DOCK_MIN } from './panelLayout.ts'
import type { ShellState } from './useShellLayout.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    terminal: '底部终端',
    height: '调整终端高度',
  },
  {
    terminal: 'Terminal dock',
    height: 'Resize terminal height',
  },
)

export const preloadTerminalPanel = preloadTerminal

const MountedTerminal = memo(LazyTerminalPanel)

/**
 * The target's terminals, in the dock or in a tab of the right panel: one component in one place at a time, so the
 * streams, the pane keys and the commands to fill in have a single home.
 */
export function SessionTerminal({
  shell,
  shown,
  place,
  peerTabs,
  sshTargets,
  onTabsChange,
  activateTab,
  closeTab,
}: {
  shell: ShellState
  shown: boolean
  place: 'dock' | 'panel'
  peerTabs?: readonly PeerTerminalTab[] | undefined
  sshTargets?: readonly SshTerminalTargetOption[] | undefined
  onTabsChange?: ((tabs: ReadonlyArray<{ id: string; label: string; busy: boolean }>, activeKey: string | undefined) => void) | undefined
  activateTab?: { key: string; nonce: number } | undefined
  closeTab?: { key: string; nonce: number } | undefined
}) {
  const {
    terminalTarget,
    terminalKey,
    terminalUnavailable,
    terminalLocation,
    terminalRequested,
    gate,
    submission,
    sessionBlock,
    settings,
    composerRef,
    canBrowser,
    browserShell,
    openInBrowser,
  } = shell
  const session = terminalTarget?.sessionId !== undefined
  const canCompose = session && !settings && gate.kind === 'open' && !submission.pending && !submission.sending && !sessionBlock
  const compose = useStableCallback((text: string) => {
    submission.setDraft(previous => (previous.trim() ? `${previous}\n\n${text}` : text))
    if (shell.pageMode) shell.setInfoPage(false)
    composerRef.current?.focus()
  })
  const collapse = useStableCallback(() => (place === 'dock' ? shell.closeTerminal() : shell.closePanelTabKey('terminal')))
  const reveal = useStableCallback(() => shell.revealTerminal())
  const openService = useStableCallback(openInBrowser)
  const moveTo = place === 'dock' ? 'panel' : 'dock'
  const move = useStableCallback(() => shell.moveTerminal(moveTo))
  const moveAction = useMemo(() => ({ to: moveTo, onSelect: move }) as const, [moveTo, move])
  if (!terminalTarget) return null
  return (
    <MountedTerminal
      key={terminalKey}
      target={terminalTarget}
      shown={shown}
      requested={terminalRequested}
      openWhenShown
      onCollapse={collapse}
      {...(terminalUnavailable ? { unavailable: terminalUnavailable } : {})}
      {...(terminalLocation ? { location: terminalLocation } : {})}
      onCompose={canCompose ? compose : undefined}
      onOpenService={session && canBrowser && browserShell ? openService : undefined}
      fillPlace={terminalTarget.sessionId}
      onFillReveal={reveal}
      layoutKey={terminalKey && paneStorageKey(shell.snapshot.device.id, terminalKey)}
      paneKeys={shell.terminalKeys}
      move={shell.panelTerminal ? moveAction : undefined}
      {...(place === 'panel' ? { request: shell.terminalRequest } : {})}
      {...(place === 'dock' && peerTabs?.length ? { peerTabs } : {})}
      {...(place === 'dock' && sshTargets?.length ? { sshTargets } : {})}
      {...(place === 'dock' && onTabsChange ? { onTabsChange } : {})}
      {...(place === 'dock' && activateTab ? { activateTab } : {})}
      {...(place === 'dock' && closeTab ? { closeTab } : {})}
    />
  )
}

/** The first explicit show or fill mounts a screen. Folding keeps it until this target leaves the dock. */
function DockContents({
  shell,
  suppressed = false,
  peerTabs,
  sshTargets,
  onTabsChange,
  activateTab,
  closeTab,
}: {
  shell: ShellState
  suppressed?: boolean
  peerTabs?: readonly PeerTerminalTab[] | undefined
  sshTargets?: readonly SshTerminalTargetOption[] | undefined
  onTabsChange?: ((tabs: ReadonlyArray<{ id: string; label: string; busy: boolean }>, activeKey: string | undefined) => void) | undefined
  activateTab?: { key: string; nonce: number } | undefined
  closeTab?: { key: string; nonce: number } | undefined
}) {
  const shown = shell.terminalOpen && !suppressed && !shell.board
  const ask = useFillAsk(shell.terminalTarget?.sessionId)
  const [opened, setOpened] = useState(false)
  if (!opened) {
    if (!shown && !ask) return null
    setOpened(true)
  }
  return (
    <SessionTerminal
      shell={shell}
      shown={shown}
      place="dock"
      peerTabs={peerTabs}
      sshTargets={sshTargets}
      onTabsChange={onTabsChange}
      activateTab={activateTab}
      closeTab={closeTab}
    />
  )
}

export function TerminalDock({
  shell,
  suppressed = false,
  peerTabs,
  sshTargets,
  onTabsChange,
  activateTab,
  closeTab,
}: {
  shell: ShellState
  suppressed?: boolean
  peerTabs?: readonly PeerTerminalTab[] | undefined
  sshTargets?: readonly SshTerminalTargetOption[] | undefined
  onTabsChange?: ((tabs: ReadonlyArray<{ id: string; label: string; busy: boolean }>, activeKey: string | undefined) => void) | undefined
  activateTab?: { key: string; nonce: number } | undefined
  closeTab?: { key: string; nonce: number } | undefined
}) {
  const { terminalTarget, terminalOpen, terminalDock, startDockDrag, resizeTerminal, resetTerminal, dockHeight, dockLimit } = shell
  if (!terminalTarget || shell.terminalInPanel) return null
  const isHidden = suppressed || !terminalOpen || Boolean(shell.board) || shell.marketplace
  return (
    <aside
      ref={terminalDock}
      id="terminal-dock"
      className="terminal-dock"
      aria-label={COPY.terminal}
      hidden={isHidden}
      inert={suppressed || shell.board || shell.marketplace || undefined}>
      {terminalOpen && !suppressed && dockLimit >= DOCK_MIN && (
        <ResizeHandle
          className="terminal-resize"
          label={COPY.height}
          orientation="horizontal"
          edge="start"
          value={dockHeight}
          min={DOCK_MIN}
          max={dockLimit}
          onDragStart={startDockDrag}
          onResize={resizeTerminal}
          onReset={resetTerminal}
        />
      )}
      <DockContents
        key={shell.terminalKey}
        shell={shell}
        suppressed={suppressed}
        peerTabs={peerTabs}
        sshTargets={sshTargets}
        onTabsChange={onTabsChange}
        activateTab={activateTab}
        closeTab={closeTab}
      />
    </aside>
  )
}
