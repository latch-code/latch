import { useEffect, useState } from 'react'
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
type Panel = { hostId: string; projectId?: string; open: boolean }

/** Keep the terminal and its scrollback mounted when the person goes back to the project. */
export function useSshPanels(view: ComputersView | undefined) {
  const tools = shellComputers()?.sshTools
  const [panels, setPanels] = useState<Panel[]>([])
  useEffect(
    () =>
      tools?.subscribe(event => {
        if (event.type !== 'show') return
        setPanels(previous => {
          const selected = previous.find(item => item.hostId === event.hostId)
          return [
            ...previous.filter(item => item !== selected).map(item => ({ ...item, open: false })),
            { ...(selected ?? event), open: true },
          ]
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
  return {
    dialogs:
      tools
      && visible.map(({ panel, computer }) => (
        <Dialog
          key={panel.hostId}
          api={tools}
          computer={computer}
          project={panel.projectId}
          open={panel.open}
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
