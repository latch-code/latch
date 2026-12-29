import type { Handoff } from '@latch-code/protocol'
import { ChevronRightGlyph, CodeGlyph, ICON_STROKE, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { statusWords } from './model.ts'

const COPY = defineCopy(
  { started: '你派了一个任务', handed: (name: string) => `已交给 ${name}`, open: '打开任务' },
  { started: 'You started a task', handed: (name: string) => `Handed to ${name}`, open: 'Open task' },
)

/**
 * The person's own press on 派活, where it happened in the Agent's chat. Drawn from the Host's record of the task
 * (`Handoff.direct`), never from a message, so nothing a model writes can look like one. In the code session a task was
 * handed over from, `to` names the Agent that took it.
 */
export function DirectDispatchLine({
  handoff,
  to,
  onOpen,
}: {
  handoff: Handoff
  to?: string | undefined
  onOpen?: (() => void) | undefined
}) {
  useLocale()
  const { tone, words } = statusWords(handoff)
  const task = handoff.requirements?.split('\n').find(line => line.trim())
  const line = (
    <>
      <CodeGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
      <span>{to === undefined ? COPY.started : <VisibleText text={COPY.handed(to)} />}</span>
      {task && (
        <span className="direct-dispatch-task">
          <VisibleText text={task.trim()} />
        </span>
      )}
      <StatusWord tone={tone}>{words}</StatusWord>
    </>
  )
  return (
    <div className="code-return-line direct-dispatch-line" role="note" data-direct-dispatch={handoff.id}>
      {onOpen ? (
        <button type="button" title={COPY.open} onClick={onOpen}>
          {line}
          <ChevronRightGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        </button>
      ) : (
        <span className="direct-dispatch-still">{line}</span>
      )}
    </div>
  )
}
