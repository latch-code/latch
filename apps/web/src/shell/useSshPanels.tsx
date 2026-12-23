import { useCallback, useEffect, useState } from 'react'
import { TerminalGlyph } from '@latch-code/ui'
import { deferredComponent } from '../components/DeferredContent.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { shellComputers, type ComputersView } from '../core/shell.ts'
import { defineCopy } from '../core/i18n.ts'

const Dialog = deferredComponent(
  async () => ({ default: (await import('../panel/terminal/SshToolsDialog.tsx')).SshToolsDialog }),
  () => 'SSH',
)
const COPY = defineCopy(
  { resume: (name: string) => `继续 ${name} 的 SSH 终端与端口` },
  { resume: (name: string) => `Resume SSH terminal and ports on ${name}` },
)
const DOCK_HEIGHT_KEY = 'latch.sshDockHeight'
const DEFAULT_DOCK_HEIGHT = 300
type Panel = { hostId: string; projectId?: string; open: boolean }

function readSavedDockHeight(): number {
  try {
    const raw = Number(localStorage.getItem(DOCK_HEIGHT_KEY))
    if (Number.isFinite(raw) && raw >= 180 && raw <= 900) return Math.round(raw)
  } catch {
    /* Storage unavailable. */
  }
  return DEFAULT_DOCK_HEIGHT
}

/** Keep the terminal and its scrollback mounted when the person goes back to the project. */
export function useSshPanels(view: ComputersView | undefined, dockAnchor?: { left: number; right?: number; bottom: number } | null) {
  const tools = shellComputers()?.sshTools
  const [panels, setPanels] = useState<Panel[]>([])
  const [dockHeight, setDockHeightState] = useState<number>(readSavedDockHeight)
  const [viewportHeight, setViewportHeight] = useState<number>(() => (typeof window === 'undefined' ? 900 : window.innerHeight))

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onResize = () => setViewportHeight(window.innerHeight)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const setDockHeight = useCallback((next: number) => {
    setDockHeightState(next)
    try {
      localStorage.setItem(DOCK_HEIGHT_KEY, String(next))
    } catch {
      /* Ignore storage failure. */
    }
  }, [])

  useEffect(
    () =>
      tools?.subscribe(event => {
        if (event.type !== 'show') return
        setPanels(previous => {
          const selected = previous.find(item => item.hostId === event.hostId)
          const updated: Panel = selected
            ? {
                ...selected,
                ...(event.projectId !== undefined ? { projectId: event.projectId } : {}),
                open: true,
              }
            : { hostId: event.hostId, ...(event.projectId !== undefined ? { projectId: event.projectId } : {}), open: true }
          return [...previous.filter(item => item !== selected).map(item => ({ ...item, open: false })), updated]
        })
      }),
    [tools],
  )
  const visible = tools
    ? panels.flatMap(panel => {
        const computer = view?.computers.find(item => item.hostId === panel.hostId)
        // A dropped connection may be retried. A lost binding or a narrower scope must also discard scrollback.
        if (!computer?.sshTarget || (computer.state === 'online' && !computer.sshAllowed)) return []
        return [{ panel, computer }]
      })
    : []
  useEffect(() => {
    if (panels.length !== visible.length) setPanels(visible.map(item => item.panel))
  }, [visible, panels])
  const dismiss = (id: string, keep: boolean) =>
    setPanels(previous => previous.flatMap(item => (item.hostId !== id ? [item] : keep ? [{ ...item, open: false }] : [])))
  const hasOpenPanel = visible.some(item => item.panel.open)
  const clampedHeight = Math.min(dockHeight, Math.max(180, Math.floor(viewportHeight - 280)))
  const dockPlacement =
    dockAnchor && dockAnchor.left > 0
      ? {
          left: dockAnchor.left,
          ...(dockAnchor.right ? { right: dockAnchor.right } : {}),
          bottom: dockAnchor.bottom,
          height: clampedHeight,
          onResizeHeight: setDockHeight,
        }
      : undefined
  return {
    /** Whether a panel stands on the dock's anchor: only then does the shell follow where it is. */
    docks: visible.length > 0,
    dockReservedBottom: hasOpenPanel && dockPlacement ? clampedHeight : 0,
    dialogs:
      tools
      && visible.map(({ panel, computer }) => (
        <Dialog
          key={panel.hostId}
          api={tools}
          computer={computer}
          project={panel.projectId}
          open={panel.open}
          dock={dockPlacement}
          onClose={keep => dismiss(panel.hostId, keep)}
        />
      )),
    minimized:
      tools
      && visible
        .filter(item => !item.panel.open)
        .map(({ panel, computer }) => (
          <button
            key={panel.hostId}
            type="button"
            className="ssh-resume"
            aria-label={COPY.resume(computer.name)}
            onClick={() => setPanels(previous => previous.map(item => ({ ...item, open: item.hostId === panel.hostId })))}>
            <TerminalGlyph size={14} aria-hidden /> SSH · <VisibleText text={computer.name} />
          </button>
        )),
  }
}
