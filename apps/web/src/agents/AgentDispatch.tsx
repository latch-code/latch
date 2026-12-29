import { useCallback, useEffect, useState } from 'react'
import type { DispatchSelection, Handoff, PersonDispatchCard, TeamPreset } from '@latch-code/protocol'
import { Button, Dialog, InlineNotice, Loading } from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { DispatchTaskFields } from '../composer/DispatchDraftCard.tsx'
import { dispatchDraft } from '../composer/dispatchDraft.ts'
import { canConfirmDispatch, DispatchReviewFields, initialDispatchSelection, matchesDispatch } from '../composer/DispatchReviewFields.tsx'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { currentLocale, defineCopy } from '../core/i18n.ts'
import { projectName } from '../projects.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { personalChat } from './chat.ts'
import { findAgent } from './model.ts'
import { defaultDispatchProject, directDispatch, dispatchPath, taskProblem, useDirectDispatch, usableProjects } from './directDispatch.ts'

const COPY = defineCopy(
  {
    title: '派活',
    titleTo: (name: string) => `派活给 ${name}`,
    project: '项目',
    choose: '选择项目',
    mode: '派活方式',
    solo: '单个任务',
    after: (names: string) => `等待「${names}」完成`,
    share: '成员间会互通与各自任务相关的说明。',
    private: '成员说明只交给带队会话。',
    unavailable: '所选项目已不可用，请重新选择。',
    changed: '编制已更新，请重新选择并核对分工。',
    retry: '还没打开对话。已保留填写的内容，请处理待确认的操作后重试。',
    blocked: '当前无法打开草稿，请先处理对话里待确认的操作。',
    note: '点「派活」立即开始，不用等它回复。结果会交回它的主对话，由它跟进。',
    first: '点「派活」立即开始，同时建立它的主对话。结果会交回那里，由它跟进。',
    team: '团队分工先写进这位 Agent 的对话草稿。发送后由它按编制派活，再由你确认。',
    attached: '附件和引用的内容留在对话里，不会随任务带过去。',
    apart: '任务在独立工作树里开始，只看得到已提交的内容和这里写的说明，没提交的改动带不过去。',
    reading: '正在读取执行配置…',
    reread: '重新读取',
    stale: '派活条件刚刚变了，没有开始。已换成最新配置，请核对后再派。',
    failed: '任务没有开始',
    off: '这位 Agent 现在不能派活，请检查它的设置和这台设备的权限。',
    started: '已派活，结果会交回它的主对话',
    cancel: '取消',
    review: '去对话确认',
    plan: '让它先规划',
    planHint: '写进对话草稿，由你发送。它规划后会请你确认。',
    start: '派活',
    starting: '正在派活…',
  },
  {
    title: 'New task',
    titleTo: (name: string) => `New task for ${name}`,
    project: 'Project',
    choose: 'Select a project',
    mode: 'Dispatch as',
    solo: 'One task',
    after: (names: string) => `Waiting for ${names}`,
    share: 'Members share notes relevant to each other’s tasks.',
    private: 'Only the lead receives member notes.',
    unavailable: 'The project is unavailable. Choose another.',
    changed: 'This preset changed. Select it again to review the roles.',
    retry: 'Chat did not open. Your entries are still here. Resolve pending actions and try again.',
    blocked: 'The draft can’t be opened now. Resolve pending actions in the chat first.',
    note: 'Starts right away, without waiting for a reply. The result returns to this Agent’s chat for it to follow up.',
    first: 'Starts right away and opens this Agent’s chat, where the result returns for it to follow up.',
    team: 'Team work goes to this Agent’s draft first. Once you send it, the Agent sets up the team and asks you to confirm.',
    attached: 'Attachments and references stay in the chat. They don’t go with the task.',
    apart: 'The task starts in a separate worktree. It sees committed work and what is written here, not uncommitted changes.',
    reading: 'Loading task settings…',
    reread: 'Reload',
    stale: 'The conditions just changed, so nothing was started. Review the updated settings and start again.',
    failed: 'The task didn’t start',
    off: 'This Agent can’t take tasks now. Check its settings and this device’s permissions.',
    started: 'Task started. Its result will return to its main chat.',
    cancel: 'Cancel',
    review: 'Review in chat',
    plan: 'Let it plan first',
    planHint: 'Opens a draft in the chat for you to send. The Agent plans, then asks you to confirm.',
    start: 'Start task',
    starting: 'Starting…',
  },
)

interface Card {
  projectId: string
  value?: PersonDispatchCard
  problem?: string
}

/** The Host's card for this Agent and project: what it would run with, and what the press has to name. */
function useDispatchCard(owner: string, projectId: string, wanted: boolean) {
  const api = useApi()
  const [card, setCard] = useState<Card>()
  const [round, setRound] = useState(0)
  useEffect(() => {
    if (!wanted || !projectId) return
    const controller = new AbortController()
    api<PersonDispatchCard>(`${dispatchPath(owner)}?projectId=${encodeURIComponent(projectId)}`, { signal: controller.signal }).then(
      value => {
        if (!controller.signal.aborted) setCard({ projectId, value })
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setCard({ projectId, problem: errorMessage(error) })
      },
    )
    return () => controller.abort()
  }, [api, owner, projectId, wanted, round])
  const reload = useCallback(() => {
    setCard(undefined)
    setRound(value => value + 1)
  }, [])
  return { card: wanted && card?.projectId === projectId ? card : undefined, reload }
}

/**
 * 派活 by the person: one task for this Agent, started by this press with no model turn before it. From the input it opens
 * on what was typed there (`task`), from 任务 on an empty form. A team still goes through the Agent's own proposal, and so
 * does a Host that cannot take a press.
 */
export function AgentDispatch({
  shell,
  owner,
  initial,
  initialProjectId,
  blocked,
  task,
  away,
  onStarted,
  onClose,
}: {
  shell: ShellState
  owner: string
  initial?: TeamPreset | undefined
  /** The project the form opens on, from a page that is about one. The words' own project (`task`) goes first. */
  initialProjectId?: string | undefined
  /** The Agent's draft takes nothing now, so nothing can be left to it. */
  blocked: boolean
  /**
   * The words in the input, and whether it holds something beside them that no task takes along. `inFolder`: they carry on
   * a session that works in the project's own folder, whose uncommitted changes only a task in that folder would see.
   */
  task?: { goal: string; acceptance?: string; projectId?: string; attached?: boolean; inFolder?: boolean }
  /** Opened outside the Agent's own page, where nothing else on screen says whose task this is: the title does. */
  away?: boolean
  onStarted?: (made: Handoff) => void
  onClose: () => void
}) {
  const projects = usableProjects(shell)
  const presets = shell.catalog?.features?.teamPresets ? (shell.snapshot.teamPresets ?? []) : []
  const [projectId, setProjectId] = useState(
    () =>
      [task?.projectId, initialProjectId].find(id => id && projects.some(item => item.id === id)) ?? defaultDispatchProject(shell, owner),
  )
  const [choice, setChoice] = useState(initial)
  const [attempted, setAttempted] = useState(false)
  const [goal, setGoal] = useState(task?.goal ?? '')
  const [acceptance, setAcceptance] = useState(task?.acceptance ?? '')
  const [picked, setPicked] = useState<DispatchSelection>()
  const [note, setNote] = useState<'stale' | { failed: string }>()
  // Read once: the Host holds its list of Agents back while it writes one.
  const [name] = useState(() => (away ? findAgent(shell.snapshot, owner)?.name : undefined))
  const project = projects.find(item => item.id === projectId)
  const preset = choice && presets.find(item => item.id === choice.id && item.revision === choice.revision)

  const access = directDispatch(shell, owner)
  // Read once: a switch turned off under an open form must not turn its button into another action.
  const [direct] = useState(access !== undefined)
  const solo = direct && !choice
  const writes = useDirectDispatch(shell, owner)
  // A first task makes the Agent's chat before it has an answer. What it may start is decided by then.
  const reason = writes.saving ? undefined : access?.reason
  const { card, reload } = useDispatchCard(owner, project?.id ?? '', solo && access !== undefined && reason === undefined)
  const review = card?.value?.review
  const selection = review && (picked && matchesDispatch(review, picked) ? picked : initialDispatchSelection(review))
  const held = writes.held
  const locked = writes.saving || held
  // The words of a press still without an answer, not whatever was typed since.
  const asked = (field: 'requirements' | 'acceptance') => {
    const value = held ? writes.state?.write.body[field] : undefined
    return typeof value === 'string' ? value : undefined
  }
  const refused = writes.state && 'kind' in writes.state && writes.state.kind === 'refused' ? writes.state : undefined

  const problem =
    choice && !preset
      ? COPY.changed
      : !projects.length || (projectId && !project)
        ? COPY.unavailable
        : solo
          ? access === undefined
            ? COPY.off
            : reason
          : blocked
            ? COPY.blocked
            : undefined
  const words = solo ? taskProblem(goal, acceptance) : {}
  const valid = !!project && !!goal.trim() && !problem && !words.goal && !words.acceptance
  const ready = valid && !locked && !!review && !!selection && canConfirmDispatch(review, selection)

  /** `these`: the words shown are the ones that started, not an earlier press that has just been answered. */
  const settle = (made: Handoff | undefined, these = true) => {
    if (!made) return
    if (made.status === 'start-failed') {
      setNote({ failed: made.failure?.message ?? '' })
      return
    }
    shell.setToast({ text: COPY.started, tone: 'ok' })
    if (these) onStarted?.(made)
    onClose()
  }
  const start = async () => {
    if (!ready || !project || !card?.value) return
    setNote(undefined)
    settle(
      await writes.run<Handoff>('dispatch', dispatchPath(owner), 'POST', {
        projectId: project.id,
        requirements: goal.trim(),
        ...(acceptance.trim() ? { acceptance: acceptance.trim() } : {}),
        basis: card.value.basis,
        selection,
      }),
    )
  }
  // The Host refused what this card was drawn from: show what stands now, and leave the press to the person.
  const stale = refused?.code === 'dispatch-stale'
  const { clear } = writes
  useEffect(() => {
    if (!stale) return
    clear()
    setNote('stale')
    reload()
  }, [stale, clear, reload])
  const draft = () => {
    if (!project || !goal.trim() || (choice && !preset) || blocked) return
    // Selecting the chat dismisses this page. A blocked navigation must keep the form intact.
    setAttempted(true)
    shell.fillAgentDraft(
      owner,
      dispatchDraft({
        locale: currentLocale(),
        project: { id: project.id, name: projectName(project) },
        ...(preset ? { preset: { id: preset.id, name: preset.name } } : {}),
        goal,
        acceptance,
      }),
    )
  }

  const names = new Set<string>()
  const duplicates = new Set<string>()
  for (const item of projects) {
    const name = projectName(item)
    if (names.has(name)) duplicates.add(name)
    names.add(name)
  }
  return (
    <Dialog
      open
      size="lg"
      className="agent-dispatch-dialog"
      title={name ? COPY.titleTo(escapeHiddenCharacters(name)) : COPY.title}
      dismissible={!writes.saving}
      onClose={onClose}
      footer={
        <div className="team-preset-dialog-foot">
          {solo && !task && (
            <Button
              size="sm"
              variant="ghost"
              className="agent-dispatch-plan-first"
              tooltip={blocked ? COPY.blocked : COPY.planHint}
              disabled={!project || !goal.trim() || blocked || locked}
              onClick={draft}>
              {COPY.plan}
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={writes.saving} onClick={onClose}>
            {COPY.cancel}
          </Button>
          {solo ? (
            <Button size="sm" variant="primary" disabled={!ready} pending={writes.saving} onClick={() => void start()}>
              {writes.saving ? COPY.starting : COPY.start}
            </Button>
          ) : (
            <Button size="sm" variant="primary" disabled={!valid} onClick={draft}>
              {COPY.review}
            </Button>
          )}
        </div>
      }>
      <div className="agent-dispatch">
        <label className="ui-field">
          <span className="ui-field-label">{COPY.project}</span>
          <select
            aria-label={COPY.project}
            className="ui-input"
            value={project?.id ?? ''}
            disabled={locked}
            onChange={event => {
              setProjectId(event.target.value)
              setPicked(undefined)
              setNote(undefined)
            }}>
            <option value="" disabled>
              {COPY.choose}
            </option>
            {projects.map(item => (
              <option key={item.id} value={item.id}>
                {escapeHiddenCharacters(
                  [projectName(item), duplicates.has(projectName(item)) ? item.path : item.branch].filter(Boolean).join(' · '),
                )}
              </option>
            ))}
          </select>
        </label>
        {!task && (presets.length > 0 || choice) && (
          <label className="ui-field">
            <span className="ui-field-label">{COPY.mode}</span>
            <select
              aria-label={COPY.mode}
              className="ui-input"
              value={choice && !preset ? 'changed' : (preset?.id ?? '')}
              disabled={locked}
              onChange={event => setChoice(presets.find(item => item.id === event.target.value))}>
              {choice && !preset && (
                <option value="changed" disabled>
                  {COPY.changed}
                </option>
              )}
              <option value="">{COPY.solo}</option>
              {presets.map(item => (
                <option key={item.id} value={item.id}>
                  {escapeHiddenCharacters(item.name)}
                </option>
              ))}
            </select>
          </label>
        )}
        <DispatchTaskFields
          goal={asked('requirements') ?? goal}
          acceptance={asked('acceptance') ?? acceptance}
          {...{ setGoal, setAcceptance }}
          problem={held ? {} : words}
          disabled={locked}
        />
        {preset && (
          <div className="agent-dispatch-plan">
            <ol>
              {preset.roles.map(role => {
                const after = role.after?.map(id => preset.roles.find(item => item.id === id)?.name ?? id)
                return (
                  <li key={role.id}>
                    <strong>
                      <VisibleText text={role.name} />
                    </strong>
                    {role.duty && (
                      <span>
                        <VisibleText text={role.duty} />
                      </span>
                    )}
                    {!!after?.length && (
                      <span>
                        <VisibleText text={COPY.after(after.join(' · '))} />
                      </span>
                    )}
                  </li>
                )
              })}
            </ol>
            <p>{preset.notesShared ? COPY.share : COPY.private}</p>
          </div>
        )}
        {solo
          && project
          && !problem
          && (card?.problem !== undefined ? (
            <InlineNotice
              tone="error"
              action={
                <Button size="xs" onClick={reload}>
                  {COPY.reread}
                </Button>
              }>
              {card.problem}
            </InlineNotice>
          ) : review && selection ? (
            <DispatchReviewFields embedded review={review} selection={selection} disabled={locked} onChange={setPicked} />
          ) : (
            <Loading label={COPY.reading} />
          ))}
        {solo && (
          <WriteNotice
            state={refused ? null : writes.state}
            stacked
            onRetry={() => {
              const these = asked('requirements') === goal.trim()
              void writes.retry<Handoff>().then(made => settle(made, these))
            }}
            onAbandon={() => void writes.abandonPending()}
          />
        )}
        {refused && !stale && (
          <InlineNotice tone="error" title={COPY.failed}>
            {refused.message}
          </InlineNotice>
        )}
        {note && (
          <InlineNotice tone={note === 'stale' ? 'warn' : 'error'}>
            {note === 'stale' ? COPY.stale : <VisibleText text={[COPY.failed, note.failed].filter(Boolean).join(' · ')} />}
          </InlineNotice>
        )}
        {task?.attached && <InlineNotice>{COPY.attached}</InlineNotice>}
        {task?.inFolder && solo && !problem && selection?.tasks[0]?.worktree && <InlineNotice>{COPY.apart}</InlineNotice>}
        {problem || attempted ? (
          <InlineNotice tone="warn">{problem ?? COPY.retry}</InlineNotice>
        ) : (
          <p className="agent-profile-quiet">
            {!solo ? COPY.team : personalChat(shell.snapshot, owner)?.state === 'ready' ? COPY.note : COPY.first}
          </p>
        )}
      </div>
    </Dialog>
  )
}
