import { useId, useLayoutEffect, useRef, useState } from 'react'
import { looksSecret, TEAM_LIMITS, type DispatchReview, type DispatchSelection, type QuestionSubmission } from '@latch-code/protocol'
import { Button, Checkbox, TextAreaField } from '@latch-code/ui'
import { escapeHiddenCharacters, hasHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, listText, plural } from '../core/i18n.ts'
import { DispatchProfileFields, isDispatchProfileValid } from './DispatchProfileFields.tsx'

const COPY = defineCopy(
  {
    consult: '咨询 Agent',
    code: '代码任务',
    showNext: (label: string, count: number) => `再显示 ${formatNumber(count)} 项 · ${label}`,
    showAll: (label: string, count: number) => `显示全部 ${formatNumber(count)} 项 · ${label}`,
    offscreen: (count: number) => `还有 ${formatNumber(count)} 项已勾选，尚未展开`,
    withTools: (count: number) => `${formatNumber(count)} 位可按自己的权限使用工具`,
    inProject: (count: number) => `${formatNumber(count)} 项直接在项目目录执行`,
    automatic: (count: number) => `${formatNumber(count)} 项允许常规编辑`,
    textOnly: '仅文字，不使用工具',
    ownPermissions: '可按自己的权限使用工具',
    task: (index: string) => `任务 ${index}`,
    waitsFor: (tasks: string) => `等${tasks} 完成后执行`,
    blocked: (tasks: string) => `请先选择${tasks}`,
    cascade: (count: number) => `已一并取消 ${formatNumber(count)} 项后续任务。`,
    selectAll: '全选',
    clearAll: '取消全选',
    choose: '请至少选择一项。',
    oneTime: '本次只执行勾选项，不更改已有设置。',
    openEnded: '本轮可继续追加任务，可能持续产生模型用量。',
    settings: '执行配置',
    collapse: '收起配置',
    invalid: '配置不可用，请重新选择。',
    noReturn: '不自动交回',
    defaultModel: 'Code 默认',
    defaultPermission: '安全默认',
    folder: '直接在项目目录执行',
    additions: '仅本轮允许追加任务',
    independent: '仅本轮追加与记住配置只能选一项。',
    conditions: '请至少选择一项代码任务，保留原执行配置、独立工作树和交回范围。',
    scope: '同一项目、相同执行配置、独立工作树，交回范围不扩大。追加无需再确认，次数不限，可能持续产生模型用量。可随时撤回。',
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
    rememberHint: '下次这位 Agent 派活时使用。',
  },
  {
    consult: 'Consult Agents',
    code: 'Code tasks',
    showNext: (label: string, count: number) => `Show ${formatNumber(count)} more · ${label}`,
    showAll: (label: string, count: number) => `Show all ${formatNumber(count)} · ${label}`,
    offscreen: (count: number) =>
      plural(count, { one: '{n} selected item is still collapsed', other: '{n} selected items are still collapsed' }),
    withTools: (count: number) => plural(count, { one: '{n} Agent can use their own tools', other: '{n} Agents can use their own tools' }),
    inProject: (count: number) =>
      plural(count, { one: '{n} task runs in the project folder', other: '{n} tasks run in the project folder' }),
    automatic: (count: number) => plural(count, { one: '{n} task allows routine edits', other: '{n} tasks allow routine edits' }),
    textOnly: 'Text only, no tools',
    ownPermissions: 'Can use tools with their own permissions',
    task: (index: string) => `Task ${index}`,
    waitsFor: (tasks: string) => `Runs after ${tasks}`,
    blocked: (tasks: string) => `Select ${tasks} first`,
    cascade: (count: number) => `Also deselected ${formatNumber(count)} dependent ${plural(count, { one: 'task', other: 'tasks' })}.`,
    selectAll: 'Select all',
    clearAll: 'Clear selection',
    choose: 'Select at least one item.',
    oneTime: 'Only selected items will run. Your saved settings stay the same.',
    openEnded: 'Additional tasks can keep using your model quota this turn.',
    settings: 'Settings',
    collapse: 'Hide settings',
    invalid: 'Settings unavailable. Choose again.',
    noReturn: 'No automatic return',
    defaultModel: 'Code default',
    defaultPermission: 'Safe default',
    folder: 'Works directly in the project folder',
    additions: 'Allow additional tasks this turn',
    independent: 'Choose either additional sessions this turn or saved settings for future tasks.',
    conditions: 'Select a code task and keep its original settings, separate worktree and return scope.',
    scope:
      'Same project and settings, separate worktrees, same or narrower return scope. Unlimited sessions can run without further confirmation and keep using your model quota. Revoke at any time.',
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
    ...(review.consultations ? { consulted: review.consultations.map(item => item.id) } : {}),
    tasks: review.tasks.map(task => ({
      id: task.id,
      worktree: task.worktree,
      returnScope: task.returnScope,
      roles: task.roles.map(({ id, profile, goal }, index) => ({
        id,
        profile: { ...profile },
        ...((index > 0 || task.continuation) && goal !== undefined ? { goal } : {}),
      })),
    })),
  }
}

export function isDispatchPlan(review: DispatchReview): boolean {
  return !!review.consultations?.length || review.tasks.length > 1
}

function selectedConsultations(review: DispatchReview, excluded: Set<string>) {
  return review.consultations?.filter(item => !excluded.has(item.id)).map(item => item.id) ?? []
}

/** Keep tasks and edited settings in their original order. Each new subset requires fresh consent to additions. */
export function selectDispatchItems(
  review: DispatchReview,
  selection: DispatchSelection,
  checked: boolean,
  id?: string,
): DispatchSelection {
  const ids = [...(review.consultations ?? []), ...review.tasks].map(item => item.id)
  const excluded = new Set(id === undefined ? (checked ? [] : ids) : selection.excluded)
  if (id !== undefined && checked) {
    excluded.delete(id)
  } else if (id !== undefined) {
    const dependents = new Map<string, string[]>()
    for (const task of review.tasks) {
      for (const parent of task.after ?? []) {
        const children = dependents.get(parent) ?? []
        children.push(task.id)
        dependents.set(parent, children)
      }
    }
    // A dependency can be indirect or shared. Walk each affected task once.
    const pending = [id]
    for (const item of pending) {
      if (excluded.has(item)) continue
      excluded.add(item)
      for (const child of dependents.get(item) ?? []) pending.push(child)
    }
  }
  return {
    tasks: selection.tasks,
    ...(review.consultations ? { consulted: selectedConsultations(review, excluded) } : {}),
    ...(excluded.size ? { excluded: ids.filter(item => excluded.has(item)) } : {}),
  }
}

function matchesItems(review: DispatchReview, selection: DispatchSelection) {
  if (selection.excluded !== undefined && !Array.isArray(selection.excluded)) return false
  const excluded = new Set(selection.excluded)
  if (excluded.size) {
    const ids = new Set([...(review.consultations ?? []), ...review.tasks].map(item => item.id))
    if (!isDispatchPlan(review) || !selection.excluded?.every(id => ids.has(id))) return false
  }
  if (excluded.size !== (selection.excluded?.length ?? 0)) return false
  if (!review.consultations) return selection.consulted === undefined
  const expected = selectedConsultations(review, excluded)
  const signed = selection.consulted
  return Array.isArray(signed) && signed.length === expected.length && expected.every((id, i) => signed[i] === id)
}

type Profile = TaskSelection['roles'][number]['profile']

function sameProfile(a: Profile, b: Profile) {
  return a.harnessId === b.harnessId && a.modelId === b.modelId && a.effort === b.effort && a.permission === b.permission
}

function canAllowAdditions(review: DispatchReview, selection: DispatchSelection, excluded: Set<string>) {
  return (
    !!review.allowAdditions
    && !selection.remember
    && selection.tasks.some(task => !excluded.has(task.id))
    && selection.tasks.every((task, i) => {
      if (excluded.has(task.id)) return true
      const original = review.tasks[i]!
      return (
        !original.team
        && !original.continuation
        && original.worktree
        && task.worktree
        && original.worktreeSupported
        && task.returnScope === original.returnScope
        && task.roles.length === 1
        && task.roles[0]!.profile.permission !== 'rule'
        && sameProfile(task.roles[0]!.profile, original.roles[0]!.profile)
      )
    })
  )
}

/** A restored draft must belong to the very same tasks and roles, in the order shown on the card. */
export function matchesDispatch(review: DispatchReview, selection: DispatchSelection | undefined): selection is DispatchSelection {
  return (
    !!selection
    && Array.isArray(selection.tasks)
    && selection.tasks.length === review.tasks.length
    && matchesItems(review, selection)
    && (selection.allowAdditions === undefined || selection.allowAdditions === true)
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
              ? next.goal === role.goal && sameProfile(next.profile, role.profile)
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
  if (!matchesDispatch(review, selection)) return false
  const excluded = new Set(selection.excluded)
  if (excluded.size === review.tasks.length + (review.consultations?.length ?? 0)) return false
  if (selection.remember && (!review.canRemember || isDispatchPlan(review))) return false
  if (selection.allowAdditions && !canAllowAdditions(review, selection, excluded)) return false
  return selection.tasks.every((task, index) => {
    if (excluded.has(task.id)) return true
    const original = review.tasks[index]!
    if (original.after?.some(id => excluded.has(id))) return false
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

function TaskSettings({
  review,
  index,
  value,
  disabled,
  folded,
  patch,
}: {
  review: DispatchReview
  index: number
  value: TaskSelection
  disabled: boolean
  folded: boolean
  patch: (changes: Partial<TaskSelection>) => void
}) {
  const task = review.tasks[index]!
  const [open, setOpen] = useState(false)
  const compact = folded && !task.team && !task.continuation
  const profile = value.roles[0]?.profile
  const harness = compact && profile ? review.catalog.harnesses.find(item => item.id === profile.harnessId) : undefined
  const model = harness?.models.find(item => item.id === profile?.modelId)
  const permission = harness?.permissions.find(item => item.id === profile?.permission)
  const valid = !!profile && isDispatchProfileValid(review.catalog, profile) && (!value.worktree || task.worktreeSupported)
  return (
    <>
      {compact && (
        <div className="dispatch-options">
          {!open && (
            <span className="dispatch-task-target">
              {!valid ? (
                <span className="dispatch-permission-warning">{COPY.invalid}</span>
              ) : (
                <VisibleText
                  text={[
                    harness?.label,
                    model?.label ?? harness?.defaultModelLabel ?? COPY.defaultModel,
                    permission?.label ?? COPY.defaultPermission,
                    value.worktree ? COPY.worktree : COPY.folder,
                    value.returnScope === 'none' ? COPY.noReturn : value.returnScope === 'summary' ? COPY.summary : COPY.evidence,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                />
              )}
            </span>
          )}
          <Button variant="ghost" size="xs" className="dispatch-settings" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? COPY.collapse : COPY.settings}
          </Button>
          {!open && profile?.permission === 'rule' && <span className="dispatch-permission-warning">{COPY.edits}</span>}
        </div>
      )}
      {(!compact || open) && (
        <>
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
        </>
      )}
    </>
  )
}

const PAGE = 20

/** The full decision lives in selection. Expanding a page only mounts rows and hands focus to the next item. */
function useReviewPage(label: string, total: number) {
  const [limit, setLimit] = useState(PAGE)
  const id = useId()
  const pending = useRef<string | null>(null)
  const rowId = (index: number) => `${id}-${index}`
  const show = (next: number) => {
    pending.current = rowId(limit)
    setLimit(next)
  }
  useLayoutEffect(() => {
    if (!pending.current) return
    const row = document.getElementById(pending.current)
    pending.current = null
    const input = row?.querySelector<HTMLInputElement>('input')
    const target = input && !input.disabled ? input : row
    target?.focus()
  }, [limit])
  return {
    limit,
    rowId,
    controls: limit < total && (
      <div className="dispatch-page">
        {limit + PAGE < total && (
          <Button size="xs" variant="ghost" onClick={() => show(limit + PAGE)}>
            {COPY.showNext(label, PAGE)}
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={() => show(total)}>
          {COPY.showAll(label, total)}
        </Button>
      </div>
    ),
  }
}

function collapsedSelection(review: DispatchReview, selection: DispatchSelection, excluded: Set<string>, peers: number, tasks: number) {
  let hidden = 0
  let tools = 0
  let direct = 0
  let edits = 0
  const consultations = review.consultations ?? []
  for (let i = peers; i < consultations.length; i++) {
    const item = consultations[i]!
    if (excluded.has(item.id)) continue
    hidden++
    if (item.mode === 'own-permissions') tools++
  }
  for (let i = tasks; i < selection.tasks.length; i++) {
    const item = selection.tasks[i]!
    if (excluded.has(item.id)) continue
    hidden++
    if (!item.worktree) direct++
    if (item.roles.some(role => role.profile.permission === 'rule') || review.tasks[i]?.continuationWarning) edits++
  }
  if (!hidden) return undefined
  return [COPY.offscreen(hidden), tools && COPY.withTools(tools), direct && COPY.inProject(direct), edits && COPY.automatic(edits)]
    .filter(Boolean)
    .join(' · ')
}

export function DispatchReviewFields({
  review,
  selection,
  disabled,
  embedded = false,
  onChange,
}: {
  review: DispatchReview
  selection: DispatchSelection
  disabled: boolean
  /** Under a form that holds the project and the task itself: only the settings, on one line until opened. */
  embedded?: boolean
  onChange: (next: DispatchSelection) => void
}) {
  const plan = isDispatchPlan(review)
  const consultations = review.consultations ?? []
  const excluded = new Set(selection.excluded)
  const total = consultations.length + review.tasks.length
  const all = !excluded.size
  const taskNumbers = new Map(review.tasks.map((task, i) => [task.id, i + 1]))
  const taskName = (id: string) => (taskNumbers.has(id) ? COPY.task(formatNumber(taskNumbers.get(id)!)) : escapeHiddenCharacters(id))
  const peers = useReviewPage(COPY.consult, consultations.length)
  const tasks = useReviewPage(COPY.code, review.tasks.length)
  const hidden = collapsedSelection(review, selection, excluded, peers.limit, tasks.limit)
  const [removed, setRemoved] = useState(0)
  const toggle = (checked: boolean, id?: string) => {
    const next = selectDispatchItems(review, selection, checked, id)
    setRemoved(id && !checked ? (next.excluded?.length ?? 0) - excluded.size - 1 : 0)
    onChange(next)
  }
  const additions = canAllowAdditions(review, selection, excluded)
  return (
    <>
      <div className="dispatch-review">
        {plan && (
          <div className="dispatch-options">
            <span className="dispatch-task-target" role="status">
              {removed > 0 && COPY.cascade(removed)}
              {excluded.size === total ? COPY.choose : selection.allowAdditions ? COPY.openEnded : !removed && COPY.oneTime}
            </span>
            <Button size="xs" variant="ghost" disabled={disabled} onClick={() => toggle(!all)}>
              {all ? COPY.clearAll : COPY.selectAll}
            </Button>
          </div>
        )}
        {!!consultations.length && (
          <div className="dispatch-section">
            {COPY.consult} · {formatNumber(consultations.length)}
          </div>
        )}
        {consultations.slice(0, peers.limit).map((item, index) => (
          <div
            key={item.id}
            id={peers.rowId(index)}
            tabIndex={-1}
            role="group"
            aria-label={escapeHiddenCharacters(item.name)}
            className="dispatch-consultation">
            <Checkbox
              label={<VisibleText text={item.name} />}
              checked={!excluded.has(item.id)}
              disabled={disabled}
              onChange={event => toggle(event.target.checked, item.id)}
              description={
                <>
                  {item.mode === 'text-only' ? COPY.textOnly : <span className="dispatch-permission-warning">{COPY.ownPermissions}</span>}
                  <span className="dispatch-prompt">
                    <VisibleText text={item.question} />
                  </span>
                </>
              }
            />
          </div>
        ))}
        {peers.controls}
        {plan && !!review.tasks.length && (
          <div className="dispatch-section">
            {COPY.code} · {formatNumber(review.tasks.length)}
          </div>
        )}
        {review.tasks.slice(0, tasks.limit).map((task, index) => {
          const value = selection.tasks[index]!
          const checked = !excluded.has(task.id)
          const blocked = task.after?.some(id => excluded.has(id))
          const parents = task.after?.filter(id => !blocked || excluded.has(id)).map(taskName)
          const patch = (changes: Partial<TaskSelection>) => {
            const next = { ...selection, tasks: selection.tasks.map(item => (item === value ? { ...item, ...changes } : item)) }
            delete next.allowAdditions
            setRemoved(0)
            onChange(next)
          }
          const target = (
            <>
              {plan ? `${taskName(task.id)} · ` : task.continuation ? `${COPY.original} ` : `${COPY.project} `}
              <VisibleText text={task.project} />
              {task.team && (
                <>
                  {' '}
                  · {COPY.team} <VisibleText text={task.team} />
                </>
              )}
            </>
          )
          return (
            <div
              key={task.id}
              id={tasks.rowId(index)}
              tabIndex={-1}
              className="dispatch-task"
              role="group"
              aria-label={plan ? `${taskName(task.id)} · ${escapeHiddenCharacters(task.project)}` : escapeHiddenCharacters(task.project)}>
              {!embedded && (
                <div className="dispatch-task-intro">
                  {plan ? (
                    <Checkbox
                      label={target}
                      checked={checked}
                      disabled={disabled || !!blocked}
                      onChange={event => toggle(event.target.checked, task.id)}
                      description={
                        <>
                          {!!parents?.length && (blocked ? COPY.blocked(listText(parents)) : COPY.waitsFor(listText(parents)))}
                          <span className="dispatch-prompt">
                            <VisibleText text={task.goal} />
                          </span>
                        </>
                      }
                    />
                  ) : (
                    <>
                      <span className="dispatch-task-target">{target}</span>
                      <p>
                        <VisibleText text={task.goal} />
                      </p>
                    </>
                  )}
                </div>
              )}
              {checked && (
                <TaskSettings review={review} index={index} value={value} disabled={disabled} folded={plan || embedded} patch={patch} />
              )}
            </div>
          )
        })}
        {tasks.controls}
        {(review.allowAdditions || selection.allowAdditions) && (
          <div className="dispatch-additions">
            <Checkbox
              label={COPY.additions}
              description={selection.remember ? COPY.independent : additions || selection.allowAdditions ? COPY.scope : COPY.conditions}
              checked={!!selection.allowAdditions}
              disabled={disabled || (!additions && !selection.allowAdditions)}
              onChange={event => {
                const next = { ...selection }
                if (event.target.checked) next.allowAdditions = true
                else delete next.allowAdditions
                setRemoved(0)
                onChange(next)
              }}
            />
          </div>
        )}
        {!plan && review.canRemember && !review.tasks.some(task => task.continuation) && (
          <Checkbox
            label={COPY.remember}
            description={selection.allowAdditions ? COPY.independent : COPY.rememberHint}
            checked={!!selection.remember}
            disabled={disabled || (!!selection.allowAdditions && !selection.remember)}
            onChange={event => onChange({ ...selection, remember: event.target.checked })}
          />
        )}
      </div>
      {hidden && (
        <p className="dispatch-task-target dispatch-permission-warning" role="status">
          {hidden}
        </p>
      )}
    </>
  )
}
