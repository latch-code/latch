import { useContext, useState } from 'react'
import { AlarmClock, Layers, Square, SquareTerminal } from 'lucide-react'
import type { BackgroundWork } from '@latch-code/protocol'
import { Collapse, Drawer, Icon, IconButton, LiveChanges, MOTION, Popover, Tooltip, usePresence, type IconComponent } from '@latch-code/ui'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { useClipped } from '../components/useClipped.ts'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { runClock } from '../conversation.ts'
import { parseTime, useHostNow, useTicker } from '../core/hostClock.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    background: '后台',
    several: (count: number) => `后台 ${formatNumber(count)} 项`,
    stop: '停止',
    stopNamed: (label: string) => `停止 ${label}`,
    stopping: '正在停止…',
  },
  {
    background: 'Background',
    several: (count: number) => `${formatNumber(count)} in the background`,
    stop: 'Stop',
    stopNamed: (label: string) => `Stop ${label}`,
    stopping: 'Stopping…',
  },
)

/** Background work as a whole, here and in the session's row (`LocalSessionRow`). */
export const BackgroundGlyph = Layers
/** 「后台 3 项」: how much of it there is. */
export const backgroundWords = (count: number): string => COPY.several(count)

const ICONS: Record<BackgroundWork['kind'], IconComponent> = {
  command: SquareTerminal,
  agent: AgentsGlyph,
  task: Layers,
  timer: AlarmClock,
}

interface BackgroundStripProps {
  /** What the open session's Harness goes on with, as it last reported it. */
  work: readonly BackgroundWork[] | undefined
  /** Asks to stop one of them; settles with whether the Host took it. Absent on a device that may not stop a session. */
  onStop?: ((workId: string) => Promise<boolean>) | undefined
}

/**
 * What goes on in the background of the session, as a card like the goal's and above it: one piece of work by itself, or
 * how many there are, with the list behind it. Only the Harness's own list takes one away.
 */
export function BackgroundStrip(props: BackgroundStripProps) {
  // Another session, or a page read again, shows its work at once: only a change the page saw is animated.
  return <LiveBackgroundStrip key={String(useContext(LiveChanges))} {...props} />
}

function LiveBackgroundStrip({ work, onStop }: BackgroundStripProps) {
  const open = work !== undefined && work.length > 0
  const { present } = usePresence(open, MOTION.panelExit)
  // What has ended stays drawn while the strip closes.
  const [last, setLast] = useState(work)
  if (open && work !== last) setLast(work)
  const shown = open ? work : present ? last : undefined
  const [asked, setAsked] = useState<ReadonlySet<string>>(new Set())
  // Once the list says it is stopping, the list says the rest too.
  if (work?.some(item => item.stopping && asked.has(item.id)))
    setAsked(new Set([...asked].filter(id => !work.some(item => item.stopping && item.id === id))))
  const mark = (id: string, on: boolean) =>
    setAsked(previous => {
      const next = new Set(previous)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const stop = onStop && {
    asked,
    // A stop that was taken turns until the list says more; one that was refused, or got no answer, can be pressed again.
    press: async (id: string) => {
      mark(id, true)
      if (!(await onStop(id))) mark(id, false)
    },
  }
  return (
    <Collapse open={open} className="goal-strip-place">
      {shown?.length ? <BackgroundCard work={shown} stop={stop} /> : null}
    </Collapse>
  )
}

interface StopAccess {
  asked: ReadonlySet<string>
  press: (id: string) => void
}

function BackgroundCard({ work, stop }: { work: readonly BackgroundWork[]; stop: StopAccess | undefined }) {
  const only = work.length === 1 ? work[0] : undefined
  const words = only ? escapeHiddenCharacters(only.label) : COPY.several(work.length)
  const [line, clipped] = useClipped<HTMLSpanElement>(words)
  return (
    <Drawer className="goal-strip background-strip" label={COPY.background}>
      <Popover
        label={words}
        size="md"
        side="top"
        align="start"
        lazy
        trigger={trigger => (
          <Tooltip describe={false} content={clipped ? words : undefined}>
            <button {...trigger} type="button" className="goal-strip-text">
              <Icon icon={only ? ICONS[only.kind] : BackgroundGlyph} size={16} />
              <span ref={line}>{words}</span>
            </button>
          </Tooltip>
        )}>
        {only ? (
          <div className="goal-strip-whole">
            <p>{words}</p>
          </div>
        ) : (
          <ul className="background-list">
            {work.map(item => (
              <li key={item.id}>
                <Icon icon={ICONS[item.kind]} size={16} />
                <span className="background-label">{escapeHiddenCharacters(item.label)}</span>
                <WorkClock item={item} />
                <StopWork item={item} stop={stop} />
              </li>
            ))}
          </ul>
        )}
      </Popover>
      {only && <WorkClock item={only} />}
      {only && <StopWork item={only} stop={stop} />}
    </Drawer>
  )
}

/** How long it has run. A timer runs nothing until it is due. */
function WorkClock({ item }: { item: BackgroundWork }) {
  const since = item.kind === 'timer' ? undefined : parseTime(item.since)
  useTicker(since === undefined ? false : 'second')
  const now = useHostNow()
  return since === undefined ? null : <span className="background-clock">{runClock(now - since)}</span>
}

function StopWork({ item, stop }: { item: BackgroundWork; stop: StopAccess | undefined }) {
  if (!stop || !item.stoppable) return null
  const stopping = item.stopping === true || stop.asked.has(item.id)
  return (
    <span className="goal-strip-actions">
      <IconButton
        label={COPY.stopNamed(escapeHiddenCharacters(item.label))}
        tooltip={stopping ? COPY.stopping : COPY.stop}
        icon={Square}
        swap
        busy={stopping}
        disabled={stopping}
        onClick={() => stop.press(item.id)}
      />
    </span>
  )
}
