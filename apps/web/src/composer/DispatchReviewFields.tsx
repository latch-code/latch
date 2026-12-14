import { looksSecret, TEAM_LIMITS, type DispatchReview, type DispatchSelection, type QuestionSubmission } from '@latch-code/protocol'
import { Checkbox, TextAreaField } from '@latch-code/ui'
import { escapeHiddenCharacters, hasHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, listText } from '../core/i18n.ts'
import { DispatchProfileFields, isDispatchProfileValid } from './DispatchProfileFields.tsx'

const COPY = defineCopy(
  {
    project: '项目',
    original: '原会话',
    team: '团队',
    lead: '带队',
    after: (names: string) => `等待「${names}」完成`,
    goal: (name: string) => `${name}的任务`,
    required: '请填写成员任务。',
    secret: '任务中可能含有凭据，请移除后再确认。',
    worktreeExpired: '工作树已不可用。取消勾选会直接在项目目录执行。',
    worktree: '独立工作树',
    currentFolder: '直接在项目目录执行。',
    edits: '允许常规编辑后，项目内的常规改动可直接执行。',
    continuation: '沿用原会话的执行配置和项目目录。',
    unsupported: '不支持独立工作树',
    summary: '自动交回摘要',
    evidence: '自动交回摘要和证据',
    remember: '记住这套执行配置',
    rememberHint: '下次这位 Agent 派发任务时使用。',
  },
  {
    project: 'Project',
    original: 'Original session',
    team: 'Team',
    lead: 'Lead',
    after: (names: string) => `Wait for ${names}`,
    goal: (name: string) => `Task for ${name}`,
    required: 'Enter a task for this member.',
    secret: 'Remove possible credentials from this task before confirming.',
    worktreeExpired: 'Worktrees are unavailable. Uncheck to work in the project folder.',
    worktree: 'Separate worktree',
    currentFolder: 'Works directly in the project folder.',
    edits: 'Routine changes in the project can run without asking again.',
    continuation: 'Keeps the original session’s settings and project folder.',
    unsupported: 'Worktrees unavailable',
    summary: 'Return summary automatically',
    evidence: 'Return summary and evidence automatically',
    remember: 'Remember these settings',
    rememberHint: 'Use them for future tasks from this Agent.',
  },
)

type TaskSelection = DispatchSelection['tasks'][number]

/** Only member assignments are editable. Project, lead goal and dependencies stay with the original question. */
export function initialDispatchSelection(review: DispatchReview): DispatchSelection {
  return {
    tasks: review.tasks.map(task => ({
      id: task.id,
      worktree: task.worktree,
      returnScope: task.returnScope,
      roles: task.roles.map(({ id, profile, goal }, index) => ({
        id,
        profile,
        ...((index > 0 || task.continuation) && goal !== undefined ? { goal } : {}),
      })),
    })),
  }
}

/** A restored draft must belong to the very same tasks and roles, in the order shown on the card. */
export function matchesDispatch(review: DispatchReview, selection: DispatchSelection | undefined): selection is DispatchSelection {
  return (
    !!selection
    && Array.isArray(selection.tasks)
    && selection.tasks.length === review.tasks.length
    && (selection.remember === undefined || typeof selection.remember === 'boolean')
    && review.tasks.every((task, i) => {
      const selected = selection.tasks[i]
      return (
        selected?.id === task.id
        && typeof selected.worktree === 'boolean'
        && (selected.returnScope === 'none' || selected.returnScope === returnScope(task.returnScope))
        && Array.isArray(selected.roles)
        && selected.roles.length === task.roles.length
        && task.roles.every((role, j) => {
          const next = selected.roles[j]
          return (
            next?.id === role.id
            && typeof next.profile?.harnessId === 'string'
            && (next.profile.modelId === undefined || typeof next.profile.modelId === 'string')
            && (next.profile.effort === undefined || typeof next.profile.effort === 'string')
            && (next.profile.permission === undefined || typeof next.profile.permission === 'string')
            && (task.continuation
              ? next.goal === role.goal
                && next.profile.harnessId === role.profile.harnessId
                && next.profile.modelId === role.profile.modelId
                && next.profile.effort === role.profile.effort
                && next.profile.permission === role.profile.permission
              : next.goal === undefined || (j > 0 && typeof next.goal === 'string'))
          )
        })
      )
    })
  )
}

function returnScope(original: TaskSelection['returnScope']) {
  return original === 'summary' ? 'summary' : 'summary-and-evidence'
}

function goalError(goal: string | undefined) {
  if (!goal?.trim()) return COPY.required
  return looksSecret(goal) ? COPY.secret : undefined
}

export function canConfirmDispatch(review: DispatchReview, selection: DispatchSelection): boolean {
  if (!matchesDispatch(review, selection) || !selection.tasks.length) return false
  if (selection.remember && !review.canRemember) return false
  return selection.tasks.every((task, index) => {
    const original = review.tasks[index]!
    if ((original.team || original.continuation) && task.worktree !== original.worktree) return false
    if (original.continuation) return true
    if (task.worktree && !original.worktreeSupported) return false
    return (
      task.roles.length > 0
      && task.roles.every(
        (role, i) =>
          isDispatchProfileValid(review.catalog, role.profile)
          && (i === 0 || (!!role.goal && role.goal.length <= TEAM_LIMITS.promptChars && !goalError(role.goal))),
      )
    )
  })
}

export function dispatchAnswer(selection: DispatchSelection, decision: 'confirm' | 'cancel'): Omit<QuestionSubmission, 'requestId'> {
  return {
    answers: [{ questionId: 'dispatch', optionIds: [decision] }],
    ...(decision === 'confirm' ? { dispatch: selection } : {}),
  }
}

export function DispatchReviewFields({
  review,
  selection,
  disabled,
  onChange,
}: {
  review: DispatchReview
  selection: DispatchSelection
  disabled: boolean
  onChange: (next: DispatchSelection) => void
}) {
  return (
    <div className="dispatch-review">
      {review.tasks.map((task, index) => {
        const value = selection.tasks[index]!
        const patch = (changes: Partial<TaskSelection>) => {
          onChange({ ...selection, tasks: selection.tasks.map(item => (item === value ? { ...item, ...changes } : item)) })
        }
        return (
          <div key={task.id} className="dispatch-task" role="group" aria-label={escapeHiddenCharacters(task.project)}>
            <div className="dispatch-task-intro">
              <span className="dispatch-task-target">
                {review.tasks.length > 1 && `${formatNumber(index + 1)} · `}
                {task.continuation ? COPY.original : COPY.project} <VisibleText text={task.project} />
                {task.team && (
                  <>
                    {' '}
                    · {COPY.team} <VisibleText text={task.team} />
                  </>
                )}
              </span>
              <p>
                <VisibleText text={task.goal} />
              </p>
            </div>
            {task.continuation ? (
              <>
                <span className="dispatch-task-target">{COPY.continuation}</span>
                {task.continuationWarning && (
                  <span className="dispatch-permission-warning">
                    <VisibleText text={task.continuationWarning} />
                  </span>
                )}
              </>
            ) : (
              task.roles.map((role, i) => {
                const member = value.roles[i]!
                const changeRole = (changes: Partial<typeof member>) => {
                  patch({ roles: value.roles.map(item => (item === member ? { ...item, ...changes } : item)) })
                }
                const after = role.after?.map(id => task.roles.find(item => item.id === id)?.name ?? id)
                const name = i === 0 && task.team ? COPY.lead : escapeHiddenCharacters(role.name)
                return (
                  <div className="dispatch-role" key={role.id} role="group" aria-label={name}>
                    {task.team && (
                      <div className="dispatch-role-name">
                        <strong>{i === 0 ? COPY.lead : <VisibleText text={role.name} />}</strong>
                        {!!after?.length && (
                          <span>
                            <VisibleText text={COPY.after(listText(after))} />
                          </span>
                        )}
                      </div>
                    )}
                    {i > 0 && (
                      <TextAreaField
                        label={COPY.goal(name)}
                        rows={2}
                        maxLength={TEAM_LIMITS.promptChars}
                        value={member.goal ?? ''}
                        disabled={disabled}
                        required
                        hint={hasHiddenCharacters(member.goal) && <VisibleText text={member.goal ?? ''} />}
                        error={goalError(member.goal)}
                        onChange={event => changeRole({ goal: event.target.value })}
                      />
                    )}
                    <DispatchProfileFields
                      catalog={review.catalog}
                      profile={member.profile}
                      disabled={disabled}
                      onChange={profile => changeRole({ profile })}
                    />
                    {member.profile.permission === 'rule' && <span className="dispatch-permission-warning">{COPY.edits}</span>}
                  </div>
                )
              })
            )}
            <div className="dispatch-flags">
              {!task.continuation
                && (!task.worktreeSupported && !value.worktree ? (
                  <span className="dispatch-task-target">{COPY.unsupported}</span>
                ) : (
                  <Checkbox
                    label={COPY.worktree}
                    checked={value.worktree}
                    description={
                      !value.worktree ? COPY.currentFolder : !task.worktreeSupported && !task.team ? COPY.worktreeExpired : undefined
                    }
                    disabled={disabled || !!task.team}
                    onChange={event => patch({ worktree: event.target.checked })}
                  />
                ))}
              <Checkbox
                label={task.returnScope === 'summary' ? COPY.summary : COPY.evidence}
                checked={value.returnScope !== 'none'}
                disabled={disabled}
                onChange={event => patch({ returnScope: event.target.checked ? returnScope(task.returnScope) : 'none' })}
              />
            </div>
          </div>
        )
      })}
      {review.canRemember && !review.tasks.some(task => task.continuation) && (
        <Checkbox
          label={COPY.remember}
          description={COPY.rememberHint}
          checked={!!selection.remember}
          disabled={disabled}
          onChange={event => onChange({ ...selection, remember: event.target.checked })}
        />
      )}
    </div>
  )
}
