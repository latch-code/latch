import { useLayoutEffect, useRef } from 'react'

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

export function AgentProfileAside({ owner, leaving }: { owner: string; leaving: boolean }) {
  const slotRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (leaving || !slotRef.current || !panelRef.current) return
    primePanelEnter(slotRef.current, panelRef.current)
    // Prime once on initial mount; mid-flight toggles smoothly reverse the live CSS transition.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return (
    <div ref={slotRef} className="agent-chat-profile-slot" data-open={!leaving ? '' : undefined} inert={leaving || undefined}>
      <aside ref={panelRef} className="agent-chat-profile">
        <ProfileSlot owner={owner} />
      </aside>
    </div>
  )
}
