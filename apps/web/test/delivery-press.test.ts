import { describe, expect, it } from 'vitest'
import type { GitDeliveryState, GitPrState } from '@latch-code/protocol'
import type { WriteEnd } from '../src/panel/delivery/model.ts'
import type { PrCreateInput } from '../src/panel/delivery/usePullRequest.ts'
import { deliveryHold, deliveryPlan, runDelivery, unsettledStep, type DeliverySteps } from '../src/handoffs/deliveryPress.ts'

const TEXT = { commitMessage: 'Fix the retry timer\n\nWait before the second try.', prTitle: 'Fix the retry timer', prBody: 'Waits now.' }

function repo(overrides: Partial<GitDeliveryState> = {}): GitDeliveryState {
  return {
    branch: 'fix-retry',
    head: 'a'.repeat(40),
    remote: 'origin',
    ahead: 0,
    behind: 0,
    base: { name: 'main', ahead: 1 },
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    hooks: [],
    filters: false,
    ...overrides,
  }
}

const staged = [{ path: 'src/retry.ts', status: 'M' as const }]

/** A repository the fake writes move along, and the order the steps ran in with what they sent. */
function fake(input: { state: GitDeliveryState; pr?: GitPrState; ends?: Partial<Record<'commit' | 'push' | 'pr', WriteEnd>> }) {
  let state = input.state
  const calls: Array<string | [string, unknown]> = []
  const steps: DeliverySteps = {
    readState: async () => {
      calls.push('read')
      return state
    },
    commit: async message => {
      calls.push(['commit', message])
      const end = input.ends?.commit ?? 'done'
      if (end === 'done') state = { ...state, staged: [], ahead: state.ahead + 1, base: { name: 'main', ahead: 1 } }
      return end
    },
    push: async () => {
      calls.push('push')
      const end = input.ends?.push ?? 'done'
      if (end === 'done') state = { ...state, upstream: `${state.remote}/${state.branch}`, ahead: 0 }
      return end
    },
    readPr: async () => {
      calls.push('read-pr')
      return input.pr ?? { checks: [], draft: { title: 'Fix the retry timer', base: 'main' } }
    },
    createPr: async (body: PrCreateInput) => {
      calls.push(['pr', body])
      return input.ends?.pr ?? 'done'
    },
  }
  return { steps, calls }
}

describe('the delivery press', () => {
  it('commits, pushes and opens the pull request with the text as edited', async () => {
    const { steps, calls } = fake({ state: repo({ staged }) })
    const edited = { commitMessage: 'Edited subject', prTitle: 'Edited title', prBody: 'Edited body' }
    await expect(runDelivery(edited, steps)).resolves.toEqual({ kind: 'done' })
    expect(calls).toEqual([
      'read',
      ['commit', 'Edited subject'],
      'read',
      'push',
      'read',
      'read-pr',
      ['pr', { title: 'Edited title', body: 'Edited body', base: 'main', draft: false }],
    ])
  })

  it('skips the commit when nothing is staged and the branch already has the work', async () => {
    const { steps, calls } = fake({ state: repo({ ahead: 1, upstream: 'origin/fix-retry' }) })
    await expect(runDelivery(TEXT, steps)).resolves.toEqual({ kind: 'done' })
    expect(calls.some(call => Array.isArray(call) && call[0] === 'commit')).toBe(false)
    expect(calls).toContain('push')
    expect(calls.at(-1)).toEqual(['pr', expect.objectContaining({ title: TEXT.prTitle })])
  })

  it('stops at the first write that does not go through', async () => {
    const failedPush = fake({ state: repo({ staged }), ends: { push: 'failed' } })
    await expect(runDelivery(TEXT, failedPush.steps)).resolves.toEqual({ kind: 'stopped', step: 'push', end: 'failed' })
    expect(failedPush.calls.at(-1)).toBe('push')

    const unknownCommit = fake({ state: repo({ staged }), ends: { commit: 'unknown' } })
    await expect(runDelivery(TEXT, unknownCommit.steps)).resolves.toEqual({ kind: 'stopped', step: 'commit', end: 'unknown' })
    expect(unknownCommit.calls).toEqual(['read', ['commit', TEXT.commitMessage]])
  })

  it('goes on after a retried write from the step after it', async () => {
    const { steps, calls } = fake({ state: repo({ ahead: 1 }) })
    await expect(runDelivery(TEXT, steps, 'push')).resolves.toEqual({ kind: 'done' })
    expect(calls).toEqual(['read', 'push', 'read', 'read-pr', ['pr', expect.objectContaining({ title: TEXT.prTitle })]])
  })

  it('holds rather than leave changed files out or create a pull request twice', async () => {
    const unstaged = fake({ state: repo({ unstaged: staged }) })
    await expect(runDelivery(TEXT, unstaged.steps)).resolves.toEqual({ kind: 'held', step: 'commit', code: 'git-nothing-staged' })
    expect(unstaged.calls).toEqual(['read'])

    const boundPr: GitPrState = {
      checks: [],
      pr: {
        number: 7,
        url: 'https://github.example.test/octo-org/example/pull/7',
        title: 'x',
        state: 'open',
        draft: false,
        base: 'main',
        head: 'fix-retry',
        headSha: 'a'.repeat(40),
      },
    }
    const bound = fake({ state: repo({ upstream: 'origin/fix-retry' }), pr: boundPr })
    await expect(runDelivery(TEXT, bound.steps)).resolves.toEqual({ kind: 'done' })
    expect(bound.calls).toEqual(['read', 'read-pr'])

    // New work for a pull request already bound: committed and pushed into it, no second one.
    const more = fake({ state: repo({ staged, upstream: 'origin/fix-retry' }), pr: boundPr })
    await expect(runDelivery(TEXT, more.steps)).resolves.toEqual({ kind: 'done' })
    expect(more.calls).toEqual(['read', ['commit', TEXT.commitMessage], 'read', 'push', 'read', 'read-pr'])

    expect(deliveryHold(repo({ conflicted: ['src/retry.ts'] }))).toBe('git-conflicted')
    expect(deliveryHold(repo({ remote: undefined }))).toBe('git-no-remote')
    expect(deliveryHold(repo({ upstream: 'origin/fix-retry', base: { name: 'main', ahead: 0 } }))).toBe('pr-nothing-ahead')
    expect(deliveryHold(repo({ staged }))).toBeUndefined()
  })

  it('opens the pull request into the 合入 the person typed, as 创建 PR does', async () => {
    // An already-pushed feature branch, 合入 changed to release: the saved draft's main is not used.
    const typed = fake({ state: repo({ staged, upstream: 'origin/fix-retry' }) })
    await expect(runDelivery({ ...TEXT, prBase: 'release' }, typed.steps)).resolves.toEqual({ kind: 'done' })
    expect(typed.calls.at(-1)).toEqual(['pr', expect.objectContaining({ base: 'release' })])

    // Left empty: the Host's saved draft, then the repository's base.
    const empty = fake({ state: repo({ staged }) })
    await runDelivery({ ...TEXT, prBase: '  ' }, empty.steps)
    expect(empty.calls.at(-1)).toEqual(['pr', expect.objectContaining({ base: 'main' })])
    const noDraft = fake({ state: repo({ ahead: 1, base: { name: 'trunk', ahead: 1 } }), pr: { checks: [] } })
    await runDelivery(TEXT, noDraft.steps)
    expect(noDraft.calls.at(-1)).toEqual(['pr', expect.objectContaining({ base: 'trunk' })])
  })

  it('commits the whole index when the list is cut at 2,000', async () => {
    // Every listed slot taken by unstaged files, yet three are staged: committed, not held as nothing staged.
    const state = repo({ unstaged: staged, stagedCount: 3, more: 3 })
    expect(deliveryHold(state)).toBeUndefined()
    const { steps, calls } = fake({ state })
    await runDelivery(TEXT, steps, 'commit', 'push')
    expect(calls[1]).toEqual(['commit', TEXT.commitMessage])
  })

  it('names a step with an unknown result before a combined press can start', () => {
    expect(unsettledStep({ delivery: 'push', pr: false }, 'push')).toBe('push')
    expect(unsettledStep({ delivery: 'push', pr: false }, 'pr')).toBe('push')
    expect(unsettledStep({ delivery: 'commit', pr: true }, 'pr')).toBe('commit')
    expect(unsettledStep({ pr: true }, 'pr')).toBe('pr')
    // 提交并推送 creates no pull request, so an unknown one does not hold it.
    expect(unsettledStep({ pr: true }, 'push')).toBeUndefined()
    expect(unsettledStep({ pr: false })).toBeUndefined()
  })

  it('stops after the push for 提交并推送, with no pull request read or made', async () => {
    const { steps, calls } = fake({ state: repo({ staged }) })
    await expect(runDelivery(TEXT, steps, 'commit', 'push')).resolves.toEqual({ kind: 'done' })
    expect(calls).toEqual(['read', ['commit', TEXT.commitMessage], 'read', 'push'])
  })
})

describe('what one press will do', () => {
  it('names the files, the push target and the base before anything runs', () => {
    expect(deliveryPlan(repo({ staged }), undefined, 'main')).toEqual([
      { kind: 'commit', files: 1 },
      { kind: 'push', target: 'origin/fix-retry' },
      { kind: 'pr', base: 'main' },
    ])
    expect(deliveryPlan(repo({ staged, upstream: 'fork/other' }), undefined, 'main')[1]).toEqual({ kind: 'push', target: 'fork/other' })
  })

  it('says the real total when the staged list is cut, and that the list is cut', () => {
    const listed = Array.from({ length: 2_000 }, (_, index) => ({ path: `f${index}.ts`, status: 'A' as const }))
    expect(deliveryPlan(repo({ staged: listed, stagedCount: 2_001, more: 1 }), undefined, 'main')[0]).toEqual({
      kind: 'commit',
      files: 2_001,
      listed: 2_000,
    })
    // An older Host: no count, only that entries were left out.
    expect(deliveryPlan(repo({ staged: listed, more: 1 }), undefined, 'main')[0]).toEqual({
      kind: 'commit',
      files: 2_000,
      listed: 2_000,
      atLeast: true,
    })
    expect(deliveryPlan(repo({ staged, stagedCount: 1 }), undefined, 'main')[0]).toEqual({ kind: 'commit', files: 1 })
  })

  it('updates a bound pull request only when something is pushed into it', () => {
    expect(deliveryPlan(repo({ staged, upstream: 'origin/fix-retry' }), { number: 7 }, 'main')).toEqual([
      { kind: 'commit', files: 1 },
      { kind: 'push', target: 'origin/fix-retry' },
      { kind: 'pr-update', number: 7 },
    ])
    expect(deliveryPlan(repo({ upstream: 'origin/fix-retry' }), { number: 7 }, 'main')).toEqual([])
    expect(deliveryPlan(repo({ remote: undefined, staged }), undefined, undefined)).toEqual([{ kind: 'commit', files: 1 }])
  })
})
