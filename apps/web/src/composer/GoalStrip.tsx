import { useContext, useState } from 'react'
import { Pause, Play, Target } from 'lucide-react'
import type { GoalAction, GoalStatus, SessionGoal } from '@latch-code/protocol'
import {
  Collapse,
  Drawer,
  Icon,
  IconButton,
  LiveChanges,
  MOTION,
  Popover,
  StatusWord,
  Tooltip,
  TrashGlyph,
  usePresence,
  type StatusTone,
} from '@latch-code/ui'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { useClipped } from '../components/useClipped.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    goal: '目标',
    pause: '暂停目标',
    resume: '继续目标',
    clear: '清除目标',
    active: '进行中',
    paused: '已暂停',
    blocked: '需要你',
    limited: '已达上限',
    complete: '已完成',
  },
  {
    goal: 'Goal',
    pause: 'Pause goal',
    resume: 'Resume goal',
    clear: 'Clear goal',
    active: 'Active',
    paused: 'Paused',
    blocked: 'Needs you',
    limited: 'Limit reached',
    complete: 'Done',
  },
)

const TONES: Partial<Record<GoalStatus, StatusTone>> = { blocked: 'warn', limited: 'warn' }

/** What the strip's first button does to a goal in this state; a goal that is done is only cleared. */
const NEXT: Partial<Record<GoalStatus, 'pause' | 'resume'>> = {
  active: 'pause',
  paused: 'resume',
  blocked: 'resume',
  limited: 'resume',
}

/** Hover shows this much of a goal; a press shows all of it. */
const TIP_LENGTH = 240
const shortened = (text: string) => (text.length > TIP_LENGTH ? `${text.slice(0, TIP_LENGTH).trimEnd()}…` : text)

interface GoalStripProps {
  /** The open session's goal, as its Harness last reported it. */
  goal: SessionGoal | undefined
  /** Sends one of the goal's commands as the person's message. Absent on a device that may not send. */
  onCommand?: ((command: string) => Promise<unknown>) | undefined
  /** Whether a command cannot be sent now. */
  blocked?: ((command: string) => boolean) | undefined
}

/**
 * The goal the Harness works towards by itself, as the card nearest the input: its first line, where it stands and the
 * Harness's own commands for it. It opens and closes by height, so the conversation above follows it frame by frame.
 */
export function GoalStrip(props: GoalStripProps) {
  // Another session, or a page read again, shows its goal at once: only a change the page saw is animated.
  return <LiveGoalStrip key={String(useContext(LiveChanges))} {...props} />
}

function LiveGoalStrip({ goal, onCommand, blocked }: GoalStripProps) {
  const { present } = usePresence(goal !== undefined, MOTION.panelExit)
  // A goal that is gone stays drawn while its strip closes.
  const [last, setLast] = useState(goal)
  if (goal && goal !== last) setLast(goal)
  const shown = goal ?? (present ? last : undefined)
  return (
    <Collapse open={goal !== undefined} className="goal-strip-place">
      {shown && <GoalCard goal={shown} onCommand={onCommand} blocked={blocked} />}
    </Collapse>
  )
}

function GoalCard({ goal, onCommand, blocked }: GoalStripProps & { goal: SessionGoal }) {
  const [sending, setSending] = useState<GoalAction>()
  const objective = escapeHiddenCharacters(goal.objective)
  const reason = goal.reason === undefined ? undefined : escapeHiddenCharacters(goal.reason)
  const [line, clipped] = useClipped<HTMLSpanElement>(objective)
  const next = NEXT[goal.status]
  const button = (action: GoalAction, icon: typeof Pause) => {
    const command = goal.commands?.[action]
    // The place stays when a state has no such command, so the state's word and 清除 never move.
    if (command === undefined || !onCommand) return <span className="goal-strip-gap" />
    return (
      <IconButton
        label={COPY[action]}
        icon={icon}
        swap
        busy={sending === action}
        disabled={sending !== undefined || blocked?.(command) === true}
        onClick={() => {
          setSending(action)
          void onCommand(command).finally(() => setSending(undefined))
        }}
      />
    )
  }
  const hasActions = onCommand !== undefined && Object.keys(goal.commands ?? {}).length > 0
  return (
    <Drawer className="goal-strip" label={COPY.goal}>
      <Popover
        label={COPY.goal}
        size="md"
        side="top"
        align="start"
        trigger={trigger => (
          <Tooltip
            describe={false}
            content={
              clipped || reason ? (
                <span className="goal-strip-tip">
                  <span>{shortened(objective)}</span>
                  {reason && <span>{reason}</span>}
                </span>
              ) : undefined
            }>
            <button {...trigger} type="button" className="goal-strip-text">
              <Icon icon={Target} size={16} />
              <span ref={line}>{objective}</span>
            </button>
          </Tooltip>
        )}>
        <div className="goal-strip-whole">
          <p>{objective}</p>
          {reason && <p className="goal-strip-reason">{reason}</p>}
        </div>
      </Popover>
      <StatusWord tone={TONES[goal.status] ?? 'neutral'} role="status">
        {COPY[goal.status]}
      </StatusWord>
      {hasActions && (
        <span className="goal-strip-actions">
          {next ? button(next, next === 'pause' ? Pause : Play) : <span className="goal-strip-gap" />}
          {button('clear', TrashGlyph)}
        </span>
      )}
    </Drawer>
  )
}
