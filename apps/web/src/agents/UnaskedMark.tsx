import type { TaskSummary } from '@latch-code/protocol'
import { Button, StatusWord } from '@latch-code/ui'
import { errorMessage, isUncertain } from '../core/api.ts'
import { defineCopy } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { LEVEL_COPY, unaskedState, type UnaskedStart } from './dispatchLevels.ts'

const COPY = defineCopy(
  { stop: '停止', retry: '重试停止', unknown: '没有收到停止的确认' },
  { stop: 'Stop', retry: 'Retry stop', unknown: 'The stop is still unconfirmed' },
)

/**
 * 「派出时未询问」 on a session an Agent started with no task card first: amber while a person can still stop it, then a plain
 * word on how it began. Read from the handoff the snapshot already carries; nothing is fetched for it. `frozen`: the
 * snapshot is the last one confirmed, so whether it still runs is not known and the word stays plain.
 */
export function UnaskedWord({
  handoff,
  target,
  frozen = false,
}: {
  handoff: UnaskedStart | undefined
  target: Pick<TaskSummary, 'status' | 'archived'> | undefined
  frozen?: boolean
}) {
  const state = unaskedState(handoff, target)
  return state ? <StatusWord tone={state === 'open' && !frozen ? 'warn' : 'neutral'}>{LEVEL_COPY.unasked}</StatusWord> : null
}

/**
 * The session's own stop, on the row of one that started with no card and still runs. It ends the run and takes nothing
 * back: the session and what it did stay. A refusal is said; a stop nobody confirmed stays on the button as a retry.
 */
export function UnaskedStop({
  shell,
  handoff,
  target,
}: {
  shell: ShellState
  handoff: UnaskedStart | undefined
  target: TaskSummary | undefined
}) {
  if (!target || handoff?.status !== 'started' || unaskedState(handoff, target) !== 'open') return null
  if (shell.connection !== 'connected') return null
  const unknown = shell.cancelUncertain.has(target.id)
  return (
    <Button
      size="xs"
      variant="ghost"
      pending={shell.stopping.has(target.id)}
      tooltip={unknown ? COPY.unknown : undefined}
      onClick={() => {
        shell.cancelSession(target.id).catch((cause: unknown) => {
          if (!isUncertain(cause)) shell.setToast({ text: errorMessage(cause), tone: 'error' })
        })
      }}>
      {unknown ? COPY.retry : COPY.stop}
    </Button>
  )
}
