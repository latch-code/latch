import { useCallback, useState } from 'react'
import { ChevronDownGlyph, Icon, Tooltip } from '@latch-code/ui'
import { formatNumber, useLocale } from '../core/i18n.ts'
import { readFolded, writeFolded } from '../sessions.ts'
import { SESSION_LIST_COPY as COPY } from './sessionList.copy.ts'
import type { FoldSummary } from './ProjectNavigation.tsx'
import { StateMark } from './SessionStatus.tsx'

/** The shelves, and the sessions whose members, this device has folded, remembered per device. */
export function useFoldedShelves(key: string) {
  const [folded, setFolded] = useState(() => readFolded(key))
  const toggle = useCallback(
    (id: string) => {
      setFolded(previous => {
        const next = new Set(previous)
        if (!next.delete(id)) next.add(id)
        writeFolded(key, next)
        return next
      })
    },
    [key],
  )
  return [folded, toggle] as const
}

/** On a session that has members under it: how many, and the way to fold them away or back. */
export function TeamFold({
  count,
  folded,
  onToggle,
  hidden,
  className,
}: {
  count: number
  folded: boolean
  /** What the folded members' marks would say (`foldSummary`); drawn only while folded. */
  hidden?: FoldSummary | undefined
  onToggle: () => void
  className?: string
}) {
  useLocale()
  const label = folded ? COPY.unfoldMembers(count) : COPY.foldMembers(count)
  const shown = folded ? hidden : undefined
  return (
    <Tooltip side="right" content={shown ? `${label} · ${shown.words}` : label}>
      <button
        type="button"
        className={className ? `team-fold ${className}` : 'team-fold'}
        aria-expanded={!folded}
        aria-label={label}
        onClick={event => {
          event.stopPropagation()
          onToggle()
        }}>
        {shown && <StateMark state={shown.mark} />}
        <span className="team-fold-count">{formatNumber(count)}</span>
        <Icon icon={ChevronDownGlyph} size={12} className="team-fold-chevron" />
      </button>
    </Tooltip>
  )
}
