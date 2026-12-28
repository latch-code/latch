import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { MessagesSquare, SquareKanban } from 'lucide-react'
import { Icon, SegmentedControl } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { currentShell } from '../core/shell.ts'
import { VIEW_NAMES, type WorkView } from '../preferences.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'

const VIEW_GLYPHS = { chat: MessagesSquare, board: SquareKanban } as const
const COPY = defineCopy({ views: '视图', waits: '看板里有需要你的事' }, { views: 'View', waits: 'Something on the board needs you' })

/**
 * 对话 | 看板: compact view switch at the start of the window's top row (vertical icons in a tablet's rail, full width
 * in a phone's heading). Wide windows keep one instance inside `.titlebar-lead` across 对话 ⇄ 看板, so the control and
 * the focus on it stay through a switch. In 对话 the 看板 segment carries an amber dot while a card there waits on the
 * person: how many things do is said once, by 「需要你」. `icons`: the shell's switch also carries each view's glyph, shown in place of the words whenever
 * the left slot is too narrow for the text form (workbench.css); the words stay its name and tooltip.
 */
export function ViewSwitch({
  value,
  waiting,
  className,
  icons = false,
  onView,
}: {
  value: WorkView
  waiting: boolean
  onView: (view: WorkView) => void
  className?: string
  icons?: boolean
}) {
  useShortcutBindings()
  const keys = shortcutKeys('view', currentShell() !== null)
  const option = (view: WorkView) => {
    const dot = view === 'board' && value === 'chat' && waiting
    const name = keys && view !== value ? `${VIEW_NAMES[view]} ${keys}` : VIEW_NAMES[view]
    return {
      value: view,
      label: VIEW_NAMES[view],
      title: dot ? `${name} · ${COPY.waits}` : name,
      ...(icons ? { icon: <Icon icon={VIEW_GLYPHS[view]} size={16} /> } : {}),
      ...(dot ? { badge: <span className="space-dot" aria-hidden="true" /> } : {}),
    }
  }
  return (
    <SegmentedControl
      className={className ? `view-switch ${className}` : 'view-switch'}
      label={COPY.views}
      value={value}
      options={[option('chat'), option('board')]}
      onValueChange={onView}
    />
  )
}
