import type { DispatchPreferences, DispatchReview, DispatchSelection, DispatchTask } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { looksSecret } from './custom-agents.ts'

const invalid = () => new AppError(400, 'dispatch-selection-invalid', '请核对派发任务、角色和执行配置。')
export const staleDispatch = () => new AppError(409, 'dispatch-stale', '派发条件已变化，请取消本次派发后重新发起。')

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
