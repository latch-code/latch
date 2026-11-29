import type { BoardGroup } from '@latch-code/protocol'
import { Icon, PullRequestGlyph, RunningGlyph, WaitingGlyph, type IconComponent } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    attention: '等你处理',
    running: '进行中',
    ready: '可交付',
    board: '看板',
  },
  {
    attention: 'Needs you',
    running: 'In progress',
    ready: 'Ready to deliver',
    board: 'Board',
  },
)

const COUNTED = [
  {
    group: 'attention',
    get label() {
      return COPY.attention
    },
    icon: WaitingGlyph,
  },
  {
    group: 'running',
    get label() {
      return COPY.running
    },
    icon: RunningGlyph,
  },
  {
    group: 'deliver',
    get label() {
      return COPY.ready
    },
    icon: PullRequestGlyph,
  },
] as const satisfies readonly { group: BoardGroup; label: string; icon: IconComponent }[]

/**
 * The start screen's one line under its input: 等你处理 · 进行中 · 可交付, each only while it is not zero, amber only for
 * 等你处理. Each opens 看板 on its group. The line keeps its height when it is empty, so the input never moves.
 */
export function StartCounts({ counts, onGroup }: { counts: Record<BoardGroup, number>; onGroup: (group: BoardGroup) => void }) {
  const shown = COUNTED.filter(item => counts[item.group] > 0)
  return (
    <nav className="start-counts" aria-label={COPY.board} data-empty={shown.length === 0 ? '' : undefined}>
      {shown.map(item => (
        <button
          key={item.group}
          type="button"
          className="start-count"
          data-group={item.group}
          onClick={() => {
            onGroup(item.group)
          }}>
          <Icon icon={item.icon} size={12} />
          <span className="start-count-value">{counts[item.group]}</span>
          <span>{item.label}</span>
        </button>
      ))}
    </nav>
  )
}
