import type { GitDeliveryState, GitPrState } from '@latch-code/protocol'
import { canPush, changedCount, nothingToMerge, prAvailable, type WriteEnd } from '../panel/delivery/model.ts'
import type { PrCreateInput } from '../panel/delivery/usePullRequest.ts'

/** The three texts as the person has them in the card when they press. */
export interface DeliveryText {
  commitMessage: string
  prTitle: string
  prBody: string
}

export type DeliveryPress = 'commit' | 'push' | 'pr'

/**
 * The existing person-pressed routes of the target session, one at a time. Each write sends its own request ID and
 * says how it ended; the reads give the state as it is after the write before.
 */
export interface DeliverySteps {
  readState(): Promise<GitDeliveryState | undefined>
  commit(message: string): Promise<WriteEnd>
  push(): Promise<WriteEnd>
  readPr(): Promise<GitPrState | undefined>
  createPr(input: PrCreateInput): Promise<WriteEnd>
}

/**
 * - `done`: the pull request exists (made now, or already bound).
 * - `stopped`: a write did not go through; its hook shows the failure, or keeps the unknown request for a retry.
 * - `held`: the state does not let the next step run; `code` is the route's own refusal for it.
 */
export type DeliveryRun =
  | { kind: 'done' }
  | { kind: 'stopped'; step: DeliveryPress; end: Exclude<WriteEnd, 'done'> }
  | { kind: 'held'; step: DeliveryPress; code: string }

/** Read failures, which have no route code of their own. */
export const STATE_UNREAD = 'delivery-state-unread'
export const PR_UNREAD = 'delivery-pr-unread'

/**
 * Why a press cannot start from this state, as the routes would refuse it, or undefined. Changed files with nothing
 * staged hold it: the commit route takes only staged files, and pushing past them would leave them out unasked.
 */
export function deliveryHold(state: GitDeliveryState): string | undefined {
  if (state.conflicted.length > 0) return 'git-conflicted'
  if (state.gitOperation) return 'git-operation-in-progress'
  if (state.staged.length === 0 && changedCount(state) > 0) return 'git-nothing-staged'
  if (!state.remote) return 'git-no-remote'
  if (!state.branch) return 'git-detached'
  if (state.staged.length === 0 && !canPush(state) && nothingToMerge(state)) return 'pr-nothing-ahead'
  return undefined
}

/**
 * Commit (only with something staged), push (only with something to push), then create the pull request, stopping at
 * the first write that does not go through or the first state that does not allow the next step. `from` continues a
 * press after a retried write settled; `until` 'push' ends after the push (提交并推送), with no pull request asked for.
 */
export async function runDelivery(
  text: DeliveryText,
  steps: DeliverySteps,
  from: DeliveryPress = 'commit',
  until: 'push' | 'pr' = 'pr',
): Promise<DeliveryRun> {
  let state = await steps.readState()
  if (!state) return { kind: 'held', step: from, code: STATE_UNREAD }
  if (from === 'commit') {
    const hold = deliveryHold(state)
    if (hold) return { kind: 'held', step: 'commit', code: hold }
    if (state.staged.length > 0) {
      const end = await steps.commit(text.commitMessage)
      if (end !== 'done') return { kind: 'stopped', step: 'commit', end }
      state = await steps.readState()
      if (!state) return { kind: 'held', step: 'push', code: STATE_UNREAD }
    }
  }
  if (from !== 'pr' && canPush(state)) {
    const end = await steps.push()
    if (end !== 'done') return { kind: 'stopped', step: 'push', end }
    if (until === 'push') return { kind: 'done' }
    state = await steps.readState()
    if (!state) return { kind: 'held', step: 'pr', code: STATE_UNREAD }
  }
  if (until === 'push') return { kind: 'done' }
  if (!prAvailable(state)) return { kind: 'held', step: 'pr', code: state.remote ? 'pr-not-pushed' : 'git-no-remote' }
  const pr = await steps.readPr()
  if (!pr) return { kind: 'held', step: 'pr', code: PR_UNREAD }
  if (pr.pr) return { kind: 'done' }
  if (nothingToMerge(state)) return { kind: 'held', step: 'pr', code: 'pr-nothing-ahead' }
  const base = pr.draft?.base || state.base?.name
  if (!base) return { kind: 'held', step: 'pr', code: 'pr-input-invalid' }
  const end = await steps.createPr({ title: text.prTitle, body: text.prBody, base, draft: false })
  return end === 'done' ? { kind: 'done' } : { kind: 'stopped', step: 'pr', end }
}

/** What one press will do, in order, so the card says it before anything is public. */
export type DeliveryPlanStep =
  | { kind: 'commit'; files: number }
  | { kind: 'push'; target: string }
  | { kind: 'pr'; base: string }
  | { kind: 'pr-update'; number: number }

/**
 * The steps `runDelivery` takes from this state: commit the staged files, push the branch to its upstream (else the
 * remote's branch of the same name), then open a pull request into `base`, or update the bound one with the push.
 */
export function deliveryPlan(state: GitDeliveryState, pr: { number: number } | undefined, base: string | undefined): DeliveryPlanStep[] {
  const steps: DeliveryPlanStep[] = []
  if (state.staged.length > 0) steps.push({ kind: 'commit', files: state.staged.length })
  const pushes = !!state.remote && !!state.branch && (state.staged.length > 0 || canPush(state))
  if (pushes) steps.push({ kind: 'push', target: state.upstream ?? `${state.remote}/${state.branch}` })
  if (pr) {
    if (pushes) steps.push({ kind: 'pr-update', number: pr.number })
  } else if (base) steps.push({ kind: 'pr', base })
  return steps
}
