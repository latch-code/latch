import { useEffect, useLayoutEffect, useRef } from 'react'
import { beginPaneTransition, MOTION, ResizeHandle } from '@latch-code/ui'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useAgentPanelWidth } from './useAgentPanelWidth.ts'

export function primePanelEnter(slot: HTMLElement | null, panel: HTMLElement) {
  if (slot) {
    slot.style.transition = 'none'
    slot.style.width = '0px'
  }
  panel.style.transition = 'none'
  panel.style.opacity = '0'
  panel.style.transform = 'translateX(var(--sp-24))'
  void (slot ?? panel).offsetWidth
  if (slot) {
    slot.style.removeProperty('transition')
    slot.style.removeProperty('width')
  }
  panel.style.removeProperty('transition')
  panel.style.removeProperty('opacity')
  panel.style.removeProperty('transform')
}

export function ProfileSlot({ owner, phone = false, leaving = false }: { owner: string; phone?: boolean; leaving?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || phone || leaving) return
    if (!el.closest('.inspector-column')) return
    if (el.closest('.app-shell[data-placed], .app-shell[data-inspector="sheet"], .inspector-column[data-leaving]')) return
    primePanelEnter(null, el)
  }, [phone, leaving])
  return (
    <div
      ref={ref}
      className="agent-profile-slot"
      data-agent-profile-slot={phone ? 'phone' : 'desktop'}
      data-agent-profile-owner={owner}
      data-leaving={leaving ? '' : undefined}
    />
  )
}

export function AgentProfileAside({ shell, owner, leaving }: { shell: ShellState; owner: string; leaving: boolean }) {
  const { slotRef, style, handle, column } = useAgentPanelWidth(shell, 'profile', !leaving)
  const panelRef = useRef<HTMLElement>(null)
  const primedRef = useRef(false)
  const transitionEnd = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    transitionEnd.current?.()
    if (column) transitionEnd.current = beginPaneTransition((leaving ? Math.round(MOTION.panel * 0.7) : MOTION.panel) + 40)
    if (primedRef.current || leaving || !slotRef.current || !panelRef.current) return
    primedRef.current = true
    primePanelEnter(slotRef.current, panelRef.current)
  }, [column, leaving])
  useEffect(
    () => () => {
      transitionEnd.current?.()
    },
    [],
  )
  return (
    <div ref={slotRef} className="agent-chat-profile-slot" data-open={!leaving ? '' : undefined} inert={leaving || undefined} style={style}>
      {column && !leaving && <ResizeHandle className="agent-chat-profile-resize" label={AGENT_SPACE_COPY.profileWidth} {...handle} />}
      <aside ref={panelRef} className="agent-chat-profile">
        <ProfileSlot owner={owner} />
      </aside>
    </div>
  )
}
