import { useState } from 'react'
import { TEAM_LIMITS, type TeamPreset, type WorkspaceInfo } from '@latch-code/protocol'
import { Button, Dialog, InlineNotice, TextAreaField } from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { projectName } from '../projects.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '派发任务',
    project: '项目',
    choose: '选择项目',
    mode: '执行方式',
    solo: '单个代码会话',
    after: (names: string) => `等待「${names}」完成`,
    share: '成员间会互通与各自任务相关的说明。',
    private: '成员说明只交给带队会话。',
    goal: '任务目标',
    goalHint: '例如，修复登录超时后无法重试的问题',
    acceptance: '验收要求（可选）',
    acceptanceHint: '例如，补回归测试，列出执行结果和未验证项',
    unavailable: '所选项目已不可用，请重新选择。',
    changed: '编制已更新，请重新选择并核对分工。',
    retry: '还没打开对话。已保留填写的内容，请处理待确认的操作后重试。',
    blocked: '当前无法派发，请检查对话状态和派发权限。',
    note: '任务将追加到个人 Agent 的对话草稿。发送后由 Agent 派发，结果交回原对话。',
    cancel: '取消',
    review: '去对话确认',
    task: (project: string) => `请在项目 ${project} 派出一个代码会话。`,
    team: (project: string, preset: string) => `请在项目 ${project} 按团队编制 ${preset} 派发任务，保留全部角色和前置依赖。`,
    verify: '请先核对所选项目和执行方式，如有不符请先问我。完成后汇总结果和证据，等我确认交付。',
    criteria: '验收要求',
  },
  {
    title: 'New task',
    project: 'Project',
    choose: 'Select a project',
    mode: 'Run with',
    solo: 'One code session',
    after: (names: string) => `Waiting for ${names}`,
    share: 'Members share notes relevant to each other’s tasks.',
    private: 'Only the lead receives member notes.',
    goal: 'Goal',
    goalHint: 'For example, fix retry after a login timeout',
    acceptance: 'Acceptance criteria (optional)',
    acceptanceHint: 'For example, add a regression test and report what remains unverified',
    unavailable: 'The project is unavailable. Choose another.',
    changed: 'This preset changed. Select it again to review the roles.',
    retry: 'Chat did not open. Your entries are still here. Resolve pending actions and try again.',
    blocked: 'Check the chat status and dispatch permission before continuing.',
    note: 'This appends to your personal Agent’s draft. Once you send it, the Agent dispatches work and gets results in this chat.',
    cancel: 'Cancel',
    review: 'Review in chat',
    task: (project: string) => `Dispatch one code session in project ${project}.`,
    team: (project: string, preset: string) => `Dispatch team preset ${preset} in project ${project}, keeping all roles and dependencies.`,
    verify:
      'Check the selection first and ask me about any mismatch. Summarize the results and evidence, then wait for my approval to deliver.',
    criteria: 'Acceptance criteria',
  },
)

// Keep identifiers explicit even when the Host has several projects or presets with the same name.
// Role duties, paths and other saved instructions stay in the Host's preset, never in the user's message.
function dispatchDraft(project: WorkspaceInfo, preset: TeamPreset | undefined, goal: string, acceptance: string) {
  const reference = (name: string, id: string) => `${JSON.stringify(escapeHiddenCharacters(name))} (${id})`
  const selected = reference(projectName(project), project.id)
  return [
    preset ? COPY.team(selected, reference(preset.name, preset.id)) : COPY.task(selected),
    `${COPY.goal}\n${goal.trim()}`,
    ...(acceptance.trim() ? [`${COPY.criteria}\n${acceptance.trim()}`] : []),
    COPY.verify,
  ].join('\n\n')
}

export function AgentDispatch({
  shell,
  owner,
  initial,
  blocked,
  onClose,
}: {
  shell: ShellState
  owner: string
  initial: TeamPreset | undefined
  blocked: boolean
  onClose: () => void
}) {
  const projects = (shell.catalog?.workspaces ?? []).filter(item => !item.unavailable)
  const presets = shell.catalog?.features?.teamPresets ? (shell.snapshot.teamPresets ?? []) : []
  const [projectId, setProjectId] = useState(projects.length === 1 ? projects[0]!.id : '')
  const [choice, setChoice] = useState(initial)
  const [attempted, setAttempted] = useState(false)
  const [goal, setGoal] = useState('')
  const [acceptance, setAcceptance] = useState('')
  const project = projects.find(item => item.id === projectId)
  const preset = choice && presets.find(item => item.id === choice.id && item.revision === choice.revision)
  const problem =
    choice && !preset ? COPY.changed : !projects.length || (projectId && !project) ? COPY.unavailable : blocked ? COPY.blocked : undefined
  const valid = !!project && !!goal.trim() && !problem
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
      title={COPY.title}
      onClose={onClose}
      footer={
        <div className="team-preset-dialog-foot">
          <Button size="sm" variant="ghost" onClick={onClose}>
            {COPY.cancel}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={!valid}
            onClick={() => {
              if (!valid || !project) return
              // Selecting the chat dismisses this page. A blocked navigation must keep the form intact.
              setAttempted(true)
              shell.fillAgentDraft(owner, dispatchDraft(project, preset, goal, acceptance))
            }}>
            {COPY.review}
          </Button>
        </div>
      }>
      <div className="agent-dispatch">
        <label className="ui-field">
          <span className="ui-field-label">{COPY.project}</span>
          <select
            aria-label={COPY.project}
            className="ui-input"
            value={project?.id ?? ''}
            onChange={event => setProjectId(event.target.value)}>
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
        {(presets.length > 0 || choice) && (
          <label className="ui-field">
            <span className="ui-field-label">{COPY.mode}</span>
            <select
              aria-label={COPY.mode}
              className="ui-input"
              value={choice && !preset ? 'changed' : (preset?.id ?? '')}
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
        <TextAreaField
          data-autofocus=""
          label={COPY.goal}
          rows={3}
          value={goal}
          maxLength={TEAM_LIMITS.promptChars}
          placeholder={COPY.goalHint}
          onChange={event => setGoal(event.target.value)}
        />
        <TextAreaField
          label={COPY.acceptance}
          rows={2}
          value={acceptance}
          maxLength={TEAM_LIMITS.acceptanceChars}
          placeholder={COPY.acceptanceHint}
          onChange={event => setAcceptance(event.target.value)}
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
        {problem || attempted ? (
          <InlineNotice tone="warn">{problem ?? COPY.retry}</InlineNotice>
        ) : (
          <p className="agent-profile-quiet">{COPY.note}</p>
        )}
      </div>
    </Dialog>
  )
}
