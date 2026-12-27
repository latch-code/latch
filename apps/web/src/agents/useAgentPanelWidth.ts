import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { BREAKPOINTS } from '../breakpoints.ts'
import { setPreference, storageGet, storageSet } from '../preferences.ts'
import { AGENT_PANEL_MIN, CONVERSATION_MIN, panelWidthPreference, PROFILE_DEFAULT } from '../shell/panelLayout.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { usePanelResize } from '../shell/usePanelResize.ts'

const ROOM_WIDTH = 'latch:agent-room-drawer-width'
const panels = {
  room: { property: '--room-drawer-width', initial: 360, mainMin: 340 },
  profile: { property: '--agent-profile-width', initial: PROFILE_DEFAULT, mainMin: CONVERSATION_MIN },
}

/** The chat and the drawer share the stage. A temporarily narrow stage never overwrites a chosen width. */
export function useAgentPanelWidth(shell: ShellState, kind: keyof typeof panels, active: boolean) {
  const { property, initial, mainMin } = panels[kind]
  const { setInlinePanel, panelLeft, windowWidth } = shell
  const slotRef = useRef<HTMLDivElement>(null)
  const [roomWidth, setRoomWidth] = useState(() =>
    kind === 'room' ? panelWidthPreference(Number(storageGet(ROOM_WIDTH)), AGENT_PANEL_MIN) : undefined,
  )
  const preferred = kind === 'room' ? roomWidth : shell.preferences.agentProfileWidth
  const max = Math.max(AGENT_PANEL_MIN, windowWidth - panelLeft - mainMin)
  const width = Math.min(preferred ?? initial, max)
  // An embedded computer uses a desktop shell even when the window's CSS makes profiles float.
  const column = kind === 'profile' ? windowWidth >= BREAKPOINTS.lg : !shell.drawerMode && !shell.phone
  const shown = active && shell.onStage && shell.route.entry === 'agents' && column
  useLayoutEffect(() => {
    if (!shown) return undefined
    setInlinePanel({ width, min: AGENT_PANEL_MIN, mainMin })
    return () => setInlinePanel(undefined)
  }, [shown, width, mainMin, setInlinePanel])

  const save = (next: number | undefined) => {
    if (kind === 'profile') setPreference('agentProfileWidth', next)
    else {
      setRoomWidth(next)
      storageSet(ROOM_WIDTH, next === undefined ? null : String(next))
    }
  }
  const resize = usePanelResize({
    width,
    min: AGENT_PANEL_MIN,
    max,
    begin: () => slotRef.current?.setAttribute('data-resizing', ''),
    paint(next, phase) {
      slotRef.current?.style.setProperty(property, next + 'px')
      if (phase === 'commit') slotRef.current?.removeAttribute('data-resizing')
    },
    save,
  })
  return {
    column,
    slotRef,
    style: { [property]: width + 'px' } as CSSProperties,
    handle: { ...resize, onReset: () => save(undefined) },
  }
}
