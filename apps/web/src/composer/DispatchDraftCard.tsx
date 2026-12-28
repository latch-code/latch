import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Folder, ListChecks, Pencil, Users, X } from 'lucide-react'
import { Button, CodeGlyph, Dialog, Icon, IconButton, TextAreaField } from '@latch-code/ui'
import { TEAM_LIMITS } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { dispatchDraft, type DispatchDraft } from './dispatchDraft.ts'

const COPY = defineCopy(
  {
    title: '派活',
    edit: '编辑任务',
    remove: '移除任务',
    cancel: '取消',
    save: '保存修改',
    source: '查看完整指令',
    project: '项目',
    preset: '团队编制',
    solo: '单个任务',
    goal: '任务目标',
    goalHint: '例如，修复登录超时后无法重试的问题',
    acceptance: '验收要求（可选）',
    acceptanceHint: '例如，补回归测试，列出执行结果和未验证项',
    criteria: '验收要求',
  },
  {
    title: 'Dispatch work',
    edit: 'Edit task',
    remove: 'Remove task',
    cancel: 'Cancel',
    save: 'Save changes',
    source: 'View full instructions',
    project: 'Project',
    preset: 'Team preset',
    solo: 'One task',
    goal: 'Goal',
    goalHint: 'For example, fix retry after a login timeout',
    acceptance: 'Acceptance criteria (optional)',
    acceptanceHint: 'For example, add a regression test and report what remains unverified',
    criteria: 'Acceptance criteria',
  },
)

interface Fields {
  goal: string
  acceptance: string
  setGoal: (value: string) => void
  setAcceptance: (value: string) => void
  problem?: { goal?: string; acceptance?: string }
  disabled?: boolean
}

export function DispatchTaskFields({ goal, acceptance, setGoal, setAcceptance, problem, disabled }: Fields) {
  return (
    <>
      <TextAreaField
        data-autofocus=""
        label={COPY.goal}
        rows={3}
        value={goal}
        maxLength={TEAM_LIMITS.promptChars}
        placeholder={COPY.goalHint}
        error={problem?.goal}
        disabled={disabled}
        onChange={event => setGoal(event.target.value)}
      />
      <TextAreaField
        label={COPY.acceptance}
        rows={2}
        value={acceptance}
        maxLength={TEAM_LIMITS.acceptanceChars}
        placeholder={COPY.acceptanceHint}
        error={problem?.acceptance}
        disabled={disabled}
        onChange={event => setAcceptance(event.target.value)}
      />
    </>
  )
}

function Destination({ draft: { project, preset } }: { draft: DispatchDraft }) {
  return (
    <span className="dispatch-destination">
      <span>
        <Icon icon={Folder} size={14} />
        <span className="sr-only">{COPY.project} </span>
        <bdi>
          <VisibleText text={project.name} />
        </bdi>
      </span>
      <span>
        <Icon icon={preset ? Users : CodeGlyph} size={14} />
        {preset && <span className="sr-only">{COPY.preset} </span>}
        <bdi>
          <VisibleText text={preset?.name ?? COPY.solo} />
        </bdi>
      </span>
    </span>
  )
}

function EditTask({ draft, close, save }: { draft: DispatchDraft; close: () => void; save: (next: DispatchDraft) => void }) {
  const [goal, setGoal] = useState(draft.goal)
  const [acceptance, setAcceptance] = useState(draft.acceptance)
  const next = { ...draft, goal, acceptance }
  return createPortal(
    <Dialog
      open
      className="agent-dispatch-dialog"
      title={COPY.edit}
      onClose={close}
      footer={
        <div className="team-preset-dialog-foot">
          <Button size="sm" variant="ghost" onClick={close}>
            {COPY.cancel}
          </Button>
          <Button size="sm" variant="primary" disabled={!goal.trim()} onClick={() => save(next)}>
            {COPY.save}
          </Button>
        </div>
      }>
      <div className="agent-dispatch">
        <Destination draft={draft} />
        <DispatchTaskFields {...{ goal, setGoal, acceptance, setAcceptance }} />
        <details className="dispatch-source">
          <summary>{COPY.source}</summary>
          <VisibleText text={dispatchDraft(next)} />
        </details>
      </div>
    </Dialog>,
    document.body,
  )
}

export function DispatchDraftCard({ draft, replace }: { draft: DispatchDraft; replace?: (value: string) => void }) {
  useLocale()
  const [editing, setEditing] = useState(false)
  return (
    <span className={replace ? 'dispatch-draft-card' : 'dispatch-message-card'} role="group" aria-label={COPY.title}>
      <span className="dispatch-draft-header">
        <Destination draft={draft} />
        {replace && (
          <span className="dispatch-draft-actions">
            <IconButton size="xs" icon={Pencil} label={COPY.edit} onClick={() => setEditing(true)} />
            <IconButton size="xs" icon={X} label={COPY.remove} onClick={() => replace('')} />
          </span>
        )}
      </span>
      <strong className="dispatch-draft-goal">
        <VisibleText text={draft.goal} />
      </strong>
      {draft.acceptance && (
        <span className="dispatch-draft-criteria">
          <Icon icon={ListChecks} size={14} />
          <span>{COPY.criteria}</span>
          <span>
            <VisibleText text={draft.acceptance} />
          </span>
        </span>
      )}
      {editing && replace && (
        <EditTask
          draft={draft}
          close={() => setEditing(false)}
          save={next => {
            setEditing(false)
            replace(dispatchDraft(next))
          }}
        />
      )}
    </span>
  )
}
