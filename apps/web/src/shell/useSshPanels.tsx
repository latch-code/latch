import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TerminalGlyph, type ResizePhase } from '@latch-code/ui'
import { deferredComponent } from '../components/DeferredContent.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { shellComputers, type ComputersView } from '../core/shell.ts'
import { defineCopy } from '../core/i18n.ts'
import type { PeerTerminalTab, SshTerminalTargetOption } from '../panel/terminal/TerminalPanel.tsx'
import { sshDockStore } from './sshDockState.ts'

const Dialog = deferredComponent(
  async () => ({ default: (await import('../panel/terminal/SshToolsDialog.tsx')).SshToolsDialog }),
  () => 'SSH',
)
const COPY = defineCopy(
  {
    resume: (name: string) => `继续 ${name} 的 SSH 终端与端口`,
    closeHost: (name: string) => `收起 ${name}`,
    closeTab: (name: string) => `关闭 ${name}`,
  },
  {
    resume: (name: string) => `Resume SSH terminal and ports on ${name}`,
    closeHost: (name: string) => `Minimize ${name}`,
    closeTab: (name: string) => `Close ${name}`,
  },
)

interface Panel {
  hostId: string
  projectId?: string
  open: boolean
  autoStartNonce: number
}

export interface LocalDockBridge {
  /** Whether this Mac is on stage and its local terminals belong to the bottom dock (not moved to the right panel). */
  onLocalStage: boolean
  localDockOpen: boolean
  tabs: ReadonlyArray<{ id: string; label: string; busy: boolean }>
  onSelectLocalTab: (tabKey: string) => void
  onCloseLocalTab?: ((tabKey: string, busy: boolean) => void) | undefined
  onOpenLocalTerminal?: (() => void) | undefined
  onCompose?: ((text: string) => void) | undefined
  onOpenService?: ((origin: string) => void) | undefined
  dockHeight: number
  dockLimit: number
  onDragStart: () => void
  onResizeHeight: (height: number, phase: ResizePhase) => void
  onResetHeight: () => void
}

/**
 * Coordinates SSH terminal & port-forwarding panels across the window while integrating them into Latch's single
 * unified bottom terminal dock (shared height, unified tab bar alongside local tabs, zero stacked double terminal UIs).
 */
export function useSshPanels(
  view: ComputersView | undefined,
  dockAnchor?: { left: number; right?: number; bottom: number } | null,
  bridge?: LocalDockBridge,
) {
  const tools = shellComputers()?.sshTools
  const [panels, setPanels] = useState<Panel[]>([])
  const [hostTabs, setHostTabs] = useState<Record<string, ReadonlyArray<{ key: string; label: string; busy: boolean }>>>({})
  const [activateRequest, setActivateRequest] = useState<{ hostId: string; key: string; nonce: number } | undefined>()
  const [closeRequest, setCloseRequest] = useState<{ hostId: string; key: string; nonce: number } | undefined>()
  const nonceRef = useRef(1)

  const openHost = useCallback((hostId: string, projectId?: string, autoStart = true) => {
    const nextAuto = autoStart ? ++nonceRef.current : 0
    setPanels(previous => {
      const selected = previous.find(item => item.hostId === hostId)
      const updated: Panel = selected
        ? {
            ...selected,
            ...(projectId !== undefined ? { projectId } : {}),
            open: true,
            autoStartNonce: nextAuto || selected.autoStartNonce,
          }
        : {
            hostId,
            ...(projectId !== undefined ? { projectId } : {}),
            open: true,
            autoStartNonce: nextAuto,
          }
      return [...previous.filter(item => item !== selected).map(item => ({ ...item, open: false })), updated]
    })
  }, [])

  useEffect(
    () =>
      tools?.subscribe(event => {
        if (event.type !== 'show') return
        openHost(event.hostId, event.projectId, true)
      }),
    [tools, openHost],
  )

  const visible = useMemo(
    () =>
      tools
        ? panels.flatMap(panel => {
            const computer = view?.computers.find(item => item.hostId === panel.hostId)
            // A dropped connection may be retried. A lost binding or a narrower scope must also discard scrollback.
            if (!computer?.sshTarget || (computer.state === 'online' && !computer.sshAllowed)) return []
            return [{ panel, computer }]
          })
        : [],
    [panels, tools, view?.computers],
  )

  useEffect(() => {
    if (panels.length !== visible.length) setPanels(visible.map(item => item.panel))
  }, [visible, panels])

  const dismiss = useCallback((id: string, keep: boolean) => {
    setPanels(previous => previous.flatMap(item => (item.hostId !== id ? [item] : keep ? [{ ...item, open: false }] : [])))
  }, [])

  const closeAllOpen = useCallback(() => {
    setPanels(previous => (previous.some(item => item.open) ? previous.map(item => ({ ...item, open: false })) : previous))
  }, [])

  const openPanel = visible.find(item => item.panel.open)
  const hasOpenPanel = openPanel !== undefined

  useEffect(() => {
    sshDockStore.publish(openPanel?.panel.hostId, hasOpenPanel ? closeAllOpen : undefined)
    return () => {
      if (!hasOpenPanel) return
      sshDockStore.publish(undefined, undefined)
    }
  }, [closeAllOpen, hasOpenPanel, openPanel?.panel.hostId])

  const handleHostTabsChange = useCallback((hostId: string, nextTabs: ReadonlyArray<{ key: string; label: string; busy: boolean }>) => {
    setHostTabs(previous => (previous[hostId] === nextTabs ? previous : { ...previous, [hostId]: nextTabs }))
  }, [])

  const sshTargets = useMemo<SshTerminalTargetOption[]>(
    () =>
      tools && view
        ? view.computers
            .filter(item => !item.local && item.state === 'online' && item.sshTarget && item.sshAllowed)
            .map(item => ({
              hostId: item.hostId,
              name: item.name,
              onOpen: () => openHost(item.hostId, undefined, true),
            }))
        : [],
    [openHost, tools, view],
  )

  const requestCloseSshTab = useCallback(
    (panel: Panel, tabKey: string, busy: boolean) => {
      // If running, bring the SSH terminal forward first so the foreground confirmation dialog is in context.
      if (busy) openHost(panel.hostId, panel.projectId, false)
      setCloseRequest({ hostId: panel.hostId, key: tabKey, nonce: ++nonceRef.current })
    },
    [openHost],
  )

  /** SSH tabs offered to Local `TerminalPanel` so all active SSH tabs appear directly in the unified tab bar. */
  const sshPeerTabsForLocal = useMemo<PeerTerminalTab[]>(
    () =>
      visible.flatMap(({ panel, computer }) => {
        const listed = hostTabs[panel.hostId]
        if (!listed || listed.length === 0) {
          const label = `SSH · ${computer.name}`
          return [
            {
              id: `${panel.hostId}:tab-1`,
              label,
              busy: false,
              closeLabel: COPY.closeTab(label),
              onSelect: () => openHost(panel.hostId, panel.projectId, false),
              onClose: () => dismiss(panel.hostId, false),
            },
          ]
        }
        return listed.map(tab => ({
          id: `${panel.hostId}:${tab.key}`,
          label: tab.label,
          busy: tab.busy,
          closeLabel: COPY.closeTab(tab.label),
          onSelect: () => {
            openHost(panel.hostId, panel.projectId, false)
            setActivateRequest({ hostId: panel.hostId, key: tab.key, nonce: ++nonceRef.current })
          },
          onClose: () => requestCloseSshTab(panel, tab.key, tab.busy),
        }))
      }),
    [dismiss, hostTabs, openHost, requestCloseSshTab, visible],
  )

  const height = bridge?.dockHeight ?? 300
  const maxHeight = bridge?.dockLimit ?? 640
  const dockPlacement =
    dockAnchor && dockAnchor.left >= 0
      ? {
          left: dockAnchor.left,
          ...(dockAnchor.right !== undefined ? { right: dockAnchor.right } : {}),
          bottom: dockAnchor.bottom,
          height,
          maxHeight,
          onDragStart: bridge?.onDragStart,
          onResizeHeight: (next: number, phase?: ResizePhase) => {
            bridge?.onResizeHeight(next, phase ?? 'commit')
          },
          onResetHeight: bridge?.onResetHeight,
        }
      : undefined

  const coversLocalDock = hasOpenPanel && dockPlacement !== undefined

  return {
    /** Whether a panel stands on the dock's anchor: only then does the shell follow where it is. */
    docks: visible.length > 0,
    coversLocalDock,
    closeOpenSsh: closeAllOpen,
    dockReservedBottom: coversLocalDock ? height : 0,
    sshPeerTabsForLocal,
    sshTargets,
    dialogs:
      tools
      && visible.map(({ panel, computer }) => {
        // Build peer tabs for this SSH host: local Mac tabs (when on local stage) + any other open/retained SSH hosts.
        const localPeers: PeerTerminalTab[] =
          bridge?.onLocalStage && bridge.tabs.length > 0
            ? bridge.tabs.map(localTab => ({
                id: `local:${localTab.id}`,
                label: localTab.label,
                busy: localTab.busy,
                ...(bridge.onCloseLocalTab
                  ? {
                      closeLabel: COPY.closeTab(localTab.label),
                      onClose: () => {
                        if (localTab.busy) dismiss(panel.hostId, true)
                        bridge.onCloseLocalTab!(localTab.id, localTab.busy)
                      },
                    }
                  : {}),
                onSelect: () => {
                  dismiss(panel.hostId, true)
                  bridge.onSelectLocalTab(localTab.id)
                },
              }))
            : []
        const otherSshPeers: PeerTerminalTab[] = visible
          .filter(other => other.panel.hostId !== panel.hostId)
          .flatMap(other => {
            const listed = hostTabs[other.panel.hostId]
            if (!listed || listed.length === 0) {
              const label = `SSH · ${other.computer.name}`
              return [
                {
                  id: `${other.panel.hostId}:tab-1`,
                  label,
                  busy: false,
                  closeLabel: COPY.closeTab(label),
                  onSelect: () => openHost(other.panel.hostId, other.panel.projectId, false),
                  onClose: () => dismiss(other.panel.hostId, false),
                },
              ]
            }
            return listed.map(tab => ({
              id: `${other.panel.hostId}:${tab.key}`,
              label: tab.label,
              busy: tab.busy,
              closeLabel: COPY.closeTab(tab.label),
              onSelect: () => {
                openHost(other.panel.hostId, other.panel.projectId, false)
                setActivateRequest({ hostId: other.panel.hostId, key: tab.key, nonce: ++nonceRef.current })
              },
              onClose: () => requestCloseSshTab(other.panel, tab.key, tab.busy),
            }))
          })
        const peerTabs = [...localPeers, ...otherSshPeers]
        return (
          <Dialog
            key={panel.hostId}
            api={tools}
            computer={computer}
            project={panel.projectId}
            open={panel.open}
            dock={dockPlacement}
            autoStartNonce={panel.autoStartNonce || undefined}
            peerTabs={peerTabs.length > 0 ? peerTabs : undefined}
            sshTargets={sshTargets.length > 0 ? sshTargets : undefined}
            onOpenLocalTerminal={
              bridge?.onLocalStage && bridge.onOpenLocalTerminal
                ? () => {
                    dismiss(panel.hostId, true)
                    bridge.onOpenLocalTerminal!()
                  }
                : undefined
            }
            onCompose={bridge?.onLocalStage ? bridge.onCompose : undefined}
            onOpenService={bridge?.onLocalStage ? bridge.onOpenService : undefined}
            onTabsChange={handleHostTabsChange}
            activateTabKey={
              activateRequest?.hostId === panel.hostId ? { key: activateRequest.key, nonce: activateRequest.nonce } : undefined
            }
            closeTabKey={closeRequest?.hostId === panel.hostId ? { key: closeRequest.key, nonce: closeRequest.nonce } : undefined}
            onClose={keep => dismiss(panel.hostId, keep)}
          />
        )
      }),
    minimized:
      tools
      && !bridge?.localDockOpen
      && !coversLocalDock
      && visible
        .filter(item => !item.panel.open)
        .map(({ panel, computer }) => (
          <button
            key={panel.hostId}
            type="button"
            className="ssh-resume"
            aria-label={COPY.resume(computer.name)}
            onClick={() => openHost(panel.hostId, panel.projectId, false)}>
            <TerminalGlyph size={14} aria-hidden /> SSH · <VisibleText text={computer.name} />
          </button>
        )),
  }
}
