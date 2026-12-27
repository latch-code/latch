import { useLayoutEffect, useRef, useState } from 'react'
import { SKILL_HISTORY_LIMITS, looksSecret, type PersonalSkillUse, type SkillAssessment } from '@latch-code/protocol'
import { Button, TextField } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { AgentWrites } from './useAgentWrites.ts'

const COPY = defineCopy(
  {
    rate: '评价这次任务',
    prompt: '评价答复',
    edit: '更改评价',
    clear: '清除评价',
    cancel: '取消',
    exclude: '不参与对比',
    assessment: { passed: '一次通过', reworked: '返工后通过', failed: '未通过', unrelated: '不参与对比' },
    note: '补充原因',
    editNote: '修改原因',
    save: '保存原因',
    refreshing: '正在更新技能记录，完成后可以保存。',
    remove: '清除原因',
    label: '下次具体要改什么？',
    hint: 'Agent 可在原对话中查阅当前版本的最新原因。请勿填写凭据。',
    hidden: '请移除换行或不可见字符。',
    invalid: '请移除凭据后再保存。',
    replaces: '更改或清除评价会同时移除原来的原因。',
    saved: '已记录原因',
  },
  {
    rate: 'Rate this task',
    prompt: 'Rate reply',
    edit: 'Change rating',
    clear: 'Clear rating',
    cancel: 'Cancel',
    exclude: 'Exclude',
    assessment: { passed: 'First pass', reworked: 'After rework', failed: 'Failed', unrelated: 'Exclude from comparison' },
    note: 'Add a reason',
    editNote: 'Edit reason',
    save: 'Save reason',
    refreshing: 'You can save once the skill history finishes updating.',
    remove: 'Clear reason',
    label: 'What should change next time?',
    hint: 'In the original chat, the Agent can look up the latest reason for its current version. Leave out credentials.',
    hidden: 'Remove line breaks or invisible characters.',
    invalid: 'Remove credentials before saving.',
    replaces: 'Changing or clearing the rating also removes the previous reason.',
    saved: 'Reason saved',
  },
)
const ratings: SkillAssessment[] = ['passed', 'reworked', 'failed', 'unrelated']
type Rated = Pick<PersonalSkillUse, 'id' | 'assessment' | 'revision' | 'correction'> & { hasCorrection?: true }
function submitSkillRating(writes: AgentWrites, owner: string, use: Rated, assessment: SkillAssessment | null, correction?: string) {
  return writes.run('learning:assess', `custom-agents/${encodeURIComponent(owner)}/learning/assess`, 'POST', {
    useId: use.id,
    baseRevision: use.revision,
    assessment,
    ...(correction ? { correction } : {}),
  })
}

/** The same review control in the transcript and profile. Free text is sent only on an explicit save. */
export function SkillFeedback({
  use,
  owner,
  writes,
  disabled,
  refreshing = false,
  quick = false,
  profile = false,
  notes,
}: {
  use: Rated
  owner: string
  writes: AgentWrites
  disabled: boolean
  refreshing?: boolean
  quick?: boolean
  profile?: boolean
  notes?: Map<string, string>
}) {
  const key = JSON.stringify([owner, use.id, use.revision])
  const [draft, clearDraft] = useState(() => notes?.get(key))
  const [mode, setMode] = useState<'closed' | 'rating' | 'note'>(draft === undefined ? 'closed' : 'note')
  const [note, setNote] = useState(draft ?? '')
  const rated = use.assessment
  const hasNote = !!(use.hasCorrection || use.correction)
  const editing = mode === 'rating'
  const saving = disabled || writes.held || writes.saving
  // A refresh must not blur an in-progress note, but its revision must be current before submitting it.
  const canSubmit = !saving && !refreshing
  const waitReason = refreshing ? COPY.refreshing : undefined
  const ratingButton = useRef<HTMLButtonElement>(null)
  const noteButton = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<typeof mode>('closed')
  const close = () => {
    notes?.delete(key)
    clearDraft(undefined)
    returnTo.current = mode
    setMode('closed')
    setNote('')
  }
  useLayoutEffect(() => {
    if (mode !== 'closed' || returnTo.current === 'closed') return
    const trigger = returnTo.current === 'note' ? noteButton : ratingButton
    trigger.current?.focus({ preventScroll: true })
    returnTo.current = 'closed'
  }, [mode])
  const invalid = looksSecret(note) ? COPY.invalid : /[\p{Cc}\p{Cf}\p{Surrogate}\u2028\u2029]/u.test(note) ? COPY.hidden : undefined
  const canSave = canSubmit && !invalid && !!note.trim() && note.trim() !== use.correction
  const save = async (next: SkillAssessment | null, reason?: string) => {
    if ((await submitSkillRating(writes, owner, use, next, reason)) !== undefined) close()
  }
  return (
    <div
      className="agent-feedback"
      data-mode={mode}
      onKeyDown={event => {
        if (mode === 'closed' || event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return
        event.stopPropagation()
        event.preventDefault()
        close()
      }}>
      {(rated || (!quick && mode === 'closed')) && (
        <div className="agent-feedback-options">
          {rated && (
            <span className="agent-feedback-done" role="status">
              {COPY.assessment[rated]}
            </span>
          )}
          {mode === 'closed' && (
            <>
              <Button ref={ratingButton} size="xs" variant="ghost" disabled={saving} onClick={() => setMode('rating')}>
                {rated ? COPY.edit : COPY.rate}
              </Button>
              {(rated === 'reworked' || rated === 'failed')
                && (hasNote && !profile ? (
                  <span>{COPY.saved}</span>
                ) : (
                  <Button
                    ref={noteButton}
                    size="xs"
                    variant="ghost"
                    disabled={saving}
                    onClick={() => {
                      setNote(use.correction ?? '')
                      setMode('note')
                    }}>
                    {hasNote ? COPY.editNote : COPY.note}
                  </Button>
                ))}
            </>
          )}
        </div>
      )}
      {use.correction && mode !== 'note' && (
        <p className="agent-feedback-reason">
          <VisibleText text={use.correction} />
        </p>
      )}
      {editing && hasNote && <span className="skill-proposal-warn">{COPY.replaces}</span>}
      {(editing || (!rated && quick)) && (
        <div className="agent-feedback-choices" role="group" aria-label={COPY.rate}>
          {quick && !rated && <span>{COPY.prompt}</span>}
          {ratings.map((v, index) => (
            <Button
              key={v}
              size="xs"
              variant={v === rated ? 'secondary' : 'ghost'}
              autoFocus={editing && (rated ? v === rated : index === 0)}
              aria-pressed={v === rated}
              disabled={!canSubmit || v === rated}
              tooltip={waitReason}
              onClick={() => void save(v)}>
              {v === 'unrelated' ? COPY.exclude : COPY.assessment[v]}
            </Button>
          ))}
          {rated && (
            <Button size="xs" variant="ghost" disabled={!canSubmit} tooltip={waitReason} onClick={() => void save(null)}>
              {COPY.clear}
            </Button>
          )}
          {editing && (
            <Button size="xs" variant="ghost" onClick={close}>
              {COPY.cancel}
            </Button>
          )}
        </div>
      )}
      {mode === 'note' && rated && (
        <div className="agent-feedback-note">
          <TextField
            label={COPY.label}
            autoFocus={draft === undefined}
            autoComplete="off"
            value={note}
            disabled={saving}
            maxLength={SKILL_HISTORY_LIMITS.correction}
            error={invalid}
            hint={COPY.hint}
            onChange={e => {
              const text = e.target.value
              setNote(text)
              if (text === (use.correction ?? '') || looksSecret(text)) notes?.delete(key)
              else notes?.set(key, text)
            }}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return
              event.preventDefault()
              event.stopPropagation()
              if (canSave) void save(rated, note.trim())
            }}
          />
          <div className="agent-feedback-options">
            {hasNote && (
              <Button size="sm" variant="ghost" disabled={!canSubmit} tooltip={waitReason} onClick={() => void save(rated)}>
                {COPY.remove}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={close}>
              {COPY.cancel}
            </Button>
            <Button size="sm" disabled={!canSave} tooltip={waitReason} onClick={() => void save(rated, note.trim())}>
              {COPY.save}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
