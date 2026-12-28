import { createContext, use, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

/** Where the start page draws what comes and goes: over the headline and input, or under them. Null until it is drawn. */
interface StartSlots {
  above: HTMLElement | null
  under: HTMLElement | null
}

const SlotsContext = createContext<StartSlots | null>(null)

/**
 * The start page's column in three rows: the headline and the input in the middle one, whose place depends only on the
 * window, and around it what is there at times (notices, captions, counts). A phone keeps its input at the foot, so
 * there the rows are not drawn as boxes and nothing leaves the input's own column (`StartSlot`).
 */
export function StartColumn({
  phone,
  above,
  under,
  children,
}: {
  phone: boolean
  above: ReactNode
  under: ReactNode
  children: ReactNode
}) {
  const [over, setOver] = useState<HTMLElement | null>(null)
  const [below, setBelow] = useState<HTMLElement | null>(null)
  return (
    // The whole column of words keeps the background clear: notices, counts and the history entry too.
    <div className="code-home-input" data-backdrop-clear="">
      <div className="code-home-above">
        {above}
        {!phone && <div ref={setOver} className="code-home-slot" />}
      </div>
      <SlotsContext value={phone ? null : { above: over, under: below }}>{children}</SlotsContext>
      <div className="code-home-under">
        {!phone && <div ref={setBelow} className="code-home-slot" />}
        {under}
      </div>
    </div>
  )
}

/** Something optional of the input's: in its row of the start page, or in place where the input has no such page around it. */
export function StartSlot({ at, children }: { at: keyof StartSlots; children: ReactNode }) {
  const slots = use(SlotsContext)
  if (!slots) return children
  const target = slots[at]
  return target ? createPortal(children, target) : null
}
