import { z } from 'zod'
import type { DispatchPreferences, DispatchReview, DispatchSelection, DispatchTask, PersonDispatch } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { startCodeSessionInput } from './agent-consultations.ts'
import { looksSecret } from './custom-agents.ts'
import { dispatchSelectionSchema } from './questions.ts'

const invalid = () => new AppError(400, 'dispatch-selection-invalid', '请核对任务、角色和执行配置。')
export const staleDispatch = () => new AppError(409, 'dispatch-stale', '派活条件已变化，请取消本次派活后重新发起。')

/**
 * The person's own press: the task as `start_code_session` takes one, and the card's selection as an answer gives it. No
 * other field of the tool can be asked for here: more tasks, colleagues, a 待办 or a batch stay with the Agent's proposal.
 */
export const personDispatchInput = startCodeSessionInput.pick({ projectId: true, requirements: true, acceptance: true }).extend({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
  basis: z.string().regex(/^[a-f0-9]{64}$/u),
  selection: dispatchSelectionSchema,
})
export const personDispatchProject = startCodeSessionInput.shape.projectId

/** The same press has the same receipt, whatever its choices would resolve to by the time it is sent again. */
export const personDispatchReceipt = (owner: string, { requestId: _requestId, ...asked }: PersonDispatch) =>
  sha256Hex(canonicalJson(['person-dispatch', owner, asked]))

/** The refusals of a turn (`codeDispatchDenied`), for a press: there is no message to send again. */
export function pressDenied(reason: 'direct' | 'unattended' | 'expired' | 'mode' | 'disabled') {
  switch (reason) {
    case 'disabled':
      return new AppError(403, 'agent-dispatch-off', '这位 Agent 没有开启「允许派活」。请在它的「设置 › 协作与外部能力」中开启后重试。')
    case 'direct':
      return new AppError(403, 'agent-dispatch-chat', '请先和这位 Agent 说一句话。有了主对话，任务结果才有地方交回。')
    case 'mode':
      return new AppError(403, 'agent-dispatch-mode', '这位 Agent 现在不能派活。请确认它的运行方式支持派活，且对话权限不是「只看不改」。')
    case 'unattended':
    case 'expired':
      return new AppError(403, 'agent-dispatch-closed', '这段对话已不能派活。请刷新后在当前主对话里重试。')
  }
}

export function initialSelection(tasks: DispatchTask[]): DispatchSelection {
  return {
    tasks: tasks.map(({ id, worktree, returnScope, roles }) => ({
      id,
      worktree,
      returnScope,
      roles: roles.map(({ id, profile, goal }) => ({ id, profile, ...(goal ? { goal } : {}) })),
    })),
  }
}

/** Only explicitly editable fields can differ. Never take project, target session or task identity from the answer. */
export function checkSelection(plan: DispatchReview, choice: DispatchSelection) {
  if (choice.tasks.length !== plan.tasks.length || (choice.remember && !plan.canRemember)) throw invalid()
  const excluded = new Set(choice.excluded)
  const ids = new Set([...plan.tasks, ...(plan.consultations ?? [])].map(task => task.id))
  if (excluded.size !== (choice.excluded?.length ?? 0) || excluded.size >= ids.size || [...excluded].some(id => !ids.has(id)))
    throw invalid()
  const selectedPeers = plan.consultations?.filter(peer => !excluded.has(peer.id)).map(peer => peer.id)
  if (JSON.stringify(selectedPeers) !== JSON.stringify(choice.consulted)) throw invalid()
  if (choice.allowAdditions && (choice.remember || !plan.allowAdditions || !plan.tasks.some(task => !excluded.has(task.id))))
    throw invalid()
  for (const [index, task] of plan.tasks.entries()) {
    const value = choice.tasks[index]!
    if (value.id !== task.id || value.roles.length !== task.roles.length) throw invalid()
    if (!excluded.has(task.id)) {
      if (task.after?.some(id => excluded.has(id))) throw invalid()
      if (
        choice.allowAdditions
        && (!value.worktree
          || value.returnScope !== task.returnScope
          || canonicalJson(value.roles[0]?.profile) !== canonicalJson(task.roles[0]?.profile))
      )
        throw invalid()
    }
    if (value.worktree && !task.worktreeSupported) throw invalid()
    if (task.returnScope === 'summary' && value.returnScope === 'summary-and-evidence') throw invalid()
    if ((task.team || task.continuation) && value.worktree !== task.worktree) throw invalid()
    for (const [i, role] of task.roles.entries()) {
      const pick = value.roles[i]!
      if (pick.id !== role.id || (i === 0 && pick.goal !== undefined)) throw invalid()
      if (task.continuation && canonicalJson(pick.profile) !== canonicalJson(role.profile)) throw invalid()
      if (pick.goal && (looksSecret(pick.goal) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(pick.goal))) throw invalid()
    }
  }
}

/** One short-lived approval per Agent and originating device. No prompts, paths or saved authorizations on disk. */
export class DispatchConfirmations {
  private readonly accepted = new Map<string, string>()
  review(scope: string, prefs: DispatchPreferences, tasks: DispatchTask[], identity: string, valid: boolean, defaultHarnessId: string) {
    const task = tasks[0]!
    const profile = task.roles[0]!.profile
    const key = (value: DispatchSelection['tasks'][number]) =>
      sha256Hex(canonicalJson([identity, value.roles[0]!.profile, value.worktree, value.returnScope]))
    const always = prefs.mode === 'always'
    const multiple = tasks.length > 1 || !!task.team
    const changed =
      (prefs.profile?.harnessId ?? defaultHarnessId) !== profile.harnessId
      || prefs.profile?.modelId !== profile.modelId
      || (prefs.worktree ?? task.worktreeSupported) !== task.worktree
      || (prefs.returnScope && prefs.returnScope !== task.returnScope)
    const automatic =
      !always
      && valid
      && !multiple
      && !task.continuationWarning
      && (task.continuation
        || (!changed
          && profile.permission !== 'rule'
          && (prefs.mode === 'defaults' || this.accepted.get(scope) === key(initialSelection([task]).tasks[0]!))))
    return {
      ask: !automatic,
      remember: (value: DispatchSelection['tasks'][number]) => {
        if (multiple || task.continuation || always || prefs.mode !== 'smart') return
        if (this.accepted.size >= 256) this.accepted.delete(this.accepted.keys().next().value!)
        this.accepted.set(scope, key(value))
      },
    }
  }
}
