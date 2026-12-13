import { describe, expect, it, vi } from 'vitest'
import { TEAM_LIMITS, TEAM_RETURN_CHECK, type TaskSummary } from '@latch-code/protocol'
import { createTeamMerge, MERGE_WAIT_MS, mergeFor, mergeFresh } from '../src/routes/team-merge.ts'
import { STUCK_QUIET_MS, stuckOf, teamReturnText, teamSummary, type TeamMemberRecord, type TeamRecord } from '../src/teams.ts'
import type { BranchConflicts } from '../src/worktrees.ts'

const ITEM = (letter: string) => `itm_${letter.repeat(22)}`
const AT = '2026-11-28T10:00:00.000Z'
const member = (letter: string, name: string, extra: Partial<TeamMemberRecord> = {}): TeamMemberRecord => ({
  itemId: ITEM(letter),
  sessionId: `ses_${letter}`,
  title: `${name}的任务`,
  name,
  harnessId: 'alpha',
  prompt: 'do it',
  state: 'done',
  endedAt: '2026-11-28T09:00:00.000Z',
  ...extra,
})
const team = (members: TeamMemberRecord[], extra: Partial<TeamRecord> = {}): TeamRecord =>
  ({
    id: `tem_${'T'.repeat(22)}`,
    leadSessionId: 'ses_lead',
    actor: { deviceId: 'dev', listener: 'host' },
    state: 'returning',
    members,
    returnRequestId: 'req_return_1',
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  }) as TeamRecord

describe('may be stuck', () => {
  const now = Date.parse(AT)
  const ago = (ms: number) => new Date(now - ms).toISOString()
  const live = (activity: NonNullable<TaskSummary['live']>['activity'], quietMs: number, extra = {}) => ({
    updatedAt: ago(0),
    live: { runId: 'r', activity, since: ago(quietMs), lastEventAt: ago(quietMs), ...extra },
  })
  const tool = (toolName: string, state: 'completed' | 'failed' | 'running', input = 'npm test') => ({
    role: 'tool' as const,
    toolName,
    state,
    tool: { input },
  })

  it('says failing after the same call failed three times running, and not for a mix', () => {
    expect(
      stuckOf(live('model', 0), [tool('bash', 'completed'), tool('bash', 'failed'), tool('bash', 'failed'), tool('bash', 'failed')], now),
    ).toBe('failing')
    // One still running does not break the run of failures; a different tool does.
    expect(
      stuckOf(live('tool', 0), [tool('bash', 'failed'), tool('bash', 'failed'), tool('bash', 'failed'), tool('bash', 'running')], now),
    ).toBe('failing')
    expect(stuckOf(live('model', 0), [tool('bash', 'failed'), tool('read', 'failed'), tool('bash', 'failed')], now)).toBeUndefined()
    expect(stuckOf(live('model', 0), [tool('bash', 'failed'), tool('bash', 'failed'), tool('bash', 'completed')], now)).toBeUndefined()
    expect(stuckOf(live('model', 0), [tool('bash', 'failed'), tool('bash', 'failed')], now)).toBeUndefined()
    // Three searches that find nothing are ordinary work, not one call going round in circles.
    expect(
      stuckOf(
        live('model', 0),
        [tool('bash', 'failed', 'grep a'), tool('bash', 'failed', 'grep b'), tool('bash', 'failed', 'grep c')],
        now,
      ),
    ).toBeUndefined()
  })

  it('says quiet past each activity’s time, and never while it waits on a person, a stop or the model queue', () => {
    expect(stuckOf(live('model', STUCK_QUIET_MS.model + 1), [], now)).toBe('quiet')
    expect(stuckOf(live('starting', STUCK_QUIET_MS.model + 1), [], now)).toBe('quiet')
    expect(stuckOf(live('model', STUCK_QUIET_MS.model - 1), [], now)).toBeUndefined()
    // A command or another tool may run long.
    expect(stuckOf(live('command', STUCK_QUIET_MS.model + 1), [], now)).toBeUndefined()
    expect(stuckOf(live('tool', STUCK_QUIET_MS.tool + 1), [], now)).toBe('quiet')
    expect(stuckOf(live('approval', STUCK_QUIET_MS.tool * 2), [], now)).toBeUndefined()
    expect(stuckOf(live('cancelling', STUCK_QUIET_MS.tool * 2), [], now)).toBeUndefined()
    expect(stuckOf(live('model', STUCK_QUIET_MS.tool * 2, { queued: true }), [], now)).toBeUndefined()
    // A Harness that reports no live run: its session's last change.
    expect(stuckOf({ updatedAt: ago(STUCK_QUIET_MS.unreported + 1) }, [], now)).toBe('quiet')
    expect(stuckOf({ updatedAt: ago(STUCK_QUIET_MS.unreported - 1) }, [], now)).toBeUndefined()
  })
})

describe('the check of the members’ work', () => {
  const members = [
    member('A', '前端', { branch: 'latch/a', endedAt: '2026-11-28T09:10:00.000Z' }),
    member('B', '后端', { branch: 'latch/b', endedAt: '2026-11-28T09:20:00.000Z' }),
    member('C', '文档', { branch: 'latch/c' }),
    member('D', '杂项'),
  ]
  const merge = {
    at: AT,
    overlaps: [{ items: [ITEM('A'), ITEM('C')] as [string, string], files: ['README.md'] }],
    conflicts: [{ items: [ITEM('A'), ITEM('B')] as [string, string], files: ['src/api.ts', 'src/types.ts'] }],
    unchecked: [
      { itemId: ITEM('C'), reason: 'uncommitted' as const, count: 2 },
      { itemId: ITEM('D'), reason: 'no-branch' as const },
    ],
    gitBranches: 2,
  }

  it('tells the lead who meets whom on which files, and has the later of a conflicting pair resolve it', () => {
    const text = teamReturnText({ members, acceptance: '单测都过' }, id => id, new Set(), members, [], merge)
    expect(text).toContain('合并检查（Latch 整理，没有改动任何分支')
    expect(text).toContain('- 「前端」与「文档」都改了：README.md')
    expect(text).toContain(
      '- 「前端」与「后端」的分支用 Git 试合并会冲突：src/api.ts、src/types.ts；建议由后结束的「后端」在合并了「前端」的分支上解决。',
    )
    expect(text).toContain('- 「文档」没有用 Git 检查：还有未提交的文件（2 个）。')
    expect(text).toContain('- 「杂项」没有用 Git 检查：没有自己的分支。')
    expect(text.endsWith(`验收要求（用户的话）：\n单测都过\n\n${TEAM_RETURN_CHECK}`)).toBe(true)
    // Before the closing, after the results.
    expect(text.indexOf('合并检查')).toBeLessThan(text.indexOf('验收要求'))
  })

  it('says when nothing meets, and claims a clean Git merge only when Git merged at least two', () => {
    const clean = teamReturnText({ members }, id => id, new Set(), members, [], { at: AT, gitBranches: 3 })
    expect(clean).toContain('- 没有两个成员改到同一个文件；3 个成员已提交的改动用 Git 两两试合并，也没有冲突。')
    const noGit = teamReturnText({ members }, id => id, new Set(), members, [], { at: AT })
    expect(noGit).toContain('- 没有两个成员改到同一个文件。')
    expect(noGit).not.toContain('Git 两两试合并')
    const skipped = teamReturnText({ members }, id => id, new Set(), members, [], { at: AT, skipped: 'merge-driver' })
    expect(skipped).toContain('- 没有用 Git 试合并：仓库配置了自定义合并驱动，Latch 不运行它。')
  })

  it('leaves out what concerns a member the lead may not read', () => {
    const shown = mergeFor(merge, new Set([ITEM('B')]))
    expect(shown.conflicts).toBeUndefined()
    expect(shown.overlaps).toEqual(merge.overlaps)
    expect(mergeFor(merge, new Set([ITEM('C'), ITEM('D')]))).toEqual({ at: AT, conflicts: merge.conflicts, gitBranches: 2 })
  })

  it('still fits one message with every pair conflicting on long paths', () => {
    const full = Array.from({ length: TEAM_LIMITS.members }, (_, index) =>
      member(String.fromCharCode(65 + index), `成员${index}`, { result: 'y'.repeat(TEAM_LIMITS.resultChars), branch: `latch/${index}` }),
    )
    const pairs = full.flatMap((one, at) =>
      full.slice(at + 1).map(other => ({
        items: [one.itemId, other.itemId] as [string, string],
        files: Array.from({ length: 20 }, (_, path) => `${'p'.repeat(1000)}/${path}`),
      })),
    )
    expect(pairs).toHaveLength(28)
    const text = teamReturnText(
      { members: full, goal: 'g'.repeat(TEAM_LIMITS.promptChars), acceptance: 'a'.repeat(TEAM_LIMITS.acceptanceChars) },
      () => 'H'.repeat(64),
      new Set(),
      full,
      [],
      {
        at: AT,
        overlaps: pairs,
        conflicts: pairs,
        unchecked: full.map(one => ({ itemId: one.itemId, reason: 'uncommitted' as const, count: 99 })),
      },
    )
    expect(text.length).toBeLessThan(16_000)
    expect(text).toContain('合并检查')
    expect(text).toContain('- 另有 44 对成员改到同样的文件，见各自的改动。')
  })

  it('fits one message with every part at its largest at once', () => {
    const full = Array.from({ length: TEAM_LIMITS.members }, (_, index) =>
      member(String.fromCharCode(65 + index), `成员${index}`.padEnd(TEAM_LIMITS.nameChars, '名'), {
        title: 't'.repeat(TEAM_LIMITS.titleChars),
        prompt: 'q'.repeat(TEAM_LIMITS.promptChars),
        result: 'y'.repeat(TEAM_LIMITS.resultChars),
        branch: `latch/${'b'.repeat(200)}${index}`,
        owns: Array.from({ length: TEAM_LIMITS.ownsPaths }, (_, path) => `${'p'.repeat(TEAM_LIMITS.ownsChars - 4)}/${path}`),
        outOfBounds: Array.from({ length: TEAM_LIMITS.ownsPaths }, (_, path) => ({
          path: `${'q'.repeat(1000)}/${path}`,
          owner: ITEM('A'),
        })),
        diff: { files: 999, added: 99_999, removed: 99_999 },
      }),
    )
    const pairs = full.flatMap((one, at) =>
      full.slice(at + 1).map(other => ({
        items: [one.itemId, other.itemId] as [string, string],
        files: Array.from({ length: 20 }, (_, path) => `${'r'.repeat(1000)}/${path}`),
      })),
    )
    const notes = full.flatMap(one =>
      Array.from({ length: TEAM_LIMITS.notesPerRound }, () => ({
        itemId: one.itemId,
        kind: 'interface' as const,
        text: 'n'.repeat(TEAM_LIMITS.noteChars),
        files: Array.from({ length: TEAM_LIMITS.noteFiles }, (_, path) => `${'s'.repeat(190)}/${path}`),
      })),
    )
    const text = teamReturnText(
      { members: full, goal: 'g'.repeat(TEAM_LIMITS.promptChars), acceptance: 'a'.repeat(TEAM_LIMITS.acceptanceChars) },
      () => 'H'.repeat(64),
      new Set(),
      full,
      notes,
      {
        at: AT,
        overlaps: pairs,
        conflicts: pairs,
        unchecked: full.map(one => ({ itemId: one.itemId, reason: 'uncommitted' as const, count: Number.MAX_SAFE_INTEGER })),
        skipped: 'failed',
      },
    )
    expect(text.length).toBeLessThan(16_000)
    for (const part of ['合并检查', '成员写下的说明', '验收要求（用户的话）', TEAM_RETURN_CHECK]) expect(text).toContain(part)
    // Each member's instruction, cut to one short line.
    expect(text).toMatch(/交给它的要求：q+…/u)
    // What does not fit is counted, not dropped silently.
    expect(text).toMatch(/- (?:另有|共) \d+ 条放不下，没有列出。/u)
  })

  it('shows each member its pairs while the check stands, only with members whose sessions the device reads', () => {
    const record = team(members, { state: 'returned', merge })
    const view = teamSummary(record, () => true)
    expect(view.members[0]!.conflicts).toEqual([
      { with: ITEM('C'), files: ['README.md'], source: 'record' },
      { with: ITEM('B'), files: ['src/api.ts', 'src/types.ts'], source: 'git' },
    ])
    expect(view.members[1]!.conflicts).toEqual([{ with: ITEM('A'), files: ['src/api.ts', 'src/types.ts'], source: 'git' }])
    expect(view.members[3]!.conflicts).toBeUndefined()
    // A private member's session: neither side of its pair is shown to a device that cannot read it.
    const hidden = teamSummary(record, sessionId => sessionId !== 'ses_B')
    expect(hidden.members[0]!.conflicts).toEqual([{ with: ITEM('C'), files: ['README.md'], source: 'record' }])
    expect(hidden.members[1]!.conflicts).toBeUndefined()
    // Without project files, no files at all.
    expect(teamSummary(record, () => true, undefined, false).members.every(one => !one.conflicts)).toBe(true)
    // A member sent more since: the check no longer stands for it.
    const later = team([{ ...members[0]!, state: 'running', endedAt: undefined } as TeamMemberRecord, ...members.slice(1)], {
      state: 'running',
      merge,
    })
    expect(teamSummary(later, () => true).members.flatMap(one => one.conflicts ?? [])).toEqual([])
    expect(mergeFresh(record)).toBe(true)
    expect(mergeFresh({ ...record, members: [{ ...members[0]!, endedAt: '2026-11-28T11:00:00.000Z' }] })).toBe(false)
  })

  it('tells the person whom Git left out of the check while it stands, to a device that reads them and their files', () => {
    const record = team(members, { state: 'returned', merge })
    const view = teamSummary(record, () => true)
    expect(view.members.map(one => one.unchecked)).toEqual([
      undefined,
      undefined,
      { reason: 'uncommitted', count: 2 },
      { reason: 'no-branch' },
    ])
    expect(teamSummary(record, sessionId => sessionId !== 'ses_C').members[2]!.unchecked).toBeUndefined()
    expect(teamSummary(record, () => true, undefined, false).members.every(one => !one.unchecked)).toBe(true)
    // Sent more since: what the check said of it no longer holds.
    const later = team([...members.slice(0, 2), { ...members[2]!, state: 'running', endedAt: undefined }, members[3]!], {
      state: 'running',
      merge,
    })
    expect(teamSummary(later, () => true).members.map(one => one.unchecked)).toEqual([
      undefined,
      undefined,
      undefined,
      { reason: 'no-branch' },
    ])
  })

  it('shows 「可能卡住」 only for a session the device reads', () => {
    const record = team([member('A', '前端', { state: 'running', stuck: 'failing', endedAt: undefined })], { state: 'running' })
    expect(teamSummary(record, () => true).members[0]!.stuck).toBe('failing')
    expect(teamSummary(record, () => false).members[0]!.stuck).toBeUndefined()
  })
})

describe('making the check once per round', () => {
  function env(git: (projectId: string, branches: readonly string[]) => Promise<BranchConflicts>) {
    let record: TeamRecord | undefined
    const logs: string[] = []
    const merge = createTeamMerge({
      store: {
        async update(_id, change) {
          if (!record) return undefined
          const copy = structuredClone(record)
          if (change(copy, AT) === false) return record
          return (record = copy)
        },
      },
      now: () => Date.parse(AT),
      log: (_key, text) => logs.push(text),
      files: async sessionId =>
        ({ ses_A: [{ path: 'README.md' }, { path: 'src/api.ts' }], ses_B: [{ path: 'src/api.ts' }], ses_C: [{ path: 'README.md' }] })[
          sessionId
        ],
      mergeCheck: git,
      uncommitted: async sessionId => (sessionId === 'ses_C' ? 2 : 0),
    })
    return { merge, logs, set: (team: TeamRecord) => (record = team), get: () => record! }
  }

  it('records overlaps, Git conflicts by member and whom Git could not check, then reads as ready', async () => {
    const git = vi.fn(async () => ({
      checked: ['latch/a', 'latch/b'],
      without: ['latch/c'],
      pairs: [{ a: 'latch/a', b: 'latch/b', files: ['src/api.ts'] }],
    }))
    const t = env(git)
    const members = [
      member('A', '前端', { branch: 'latch/a' }),
      member('B', '后端', { branch: 'latch/b' }),
      member('C', '文档', { branch: 'latch/c' }),
      member('D', '杂项'),
    ]
    t.set(team(members))
    expect(t.merge.ready(t.get(), 'prj')).toBe(false)
    // A second look while it runs starts nothing more.
    expect(t.merge.ready(t.get(), 'prj')).toBe(false)
    await vi.waitFor(() => expect(t.get().merge).toBeDefined())
    expect(git).toHaveBeenCalledTimes(1)
    expect(git).toHaveBeenCalledWith('prj', ['latch/a', 'latch/b', 'latch/c'])
    expect(t.get().merge).toEqual({
      at: AT,
      // The file Git names for the pair is said once, as a conflict.
      overlaps: [{ items: [ITEM('A'), ITEM('C')], files: ['README.md'] }],
      conflicts: [{ items: [ITEM('A'), ITEM('B')], files: ['src/api.ts'] }],
      unchecked: [
        { itemId: ITEM('C'), reason: 'uncommitted', count: 2 },
        { itemId: ITEM('D'), reason: 'no-branch' },
      ],
      gitBranches: 2,
    })
    expect(t.merge.ready(t.get(), 'prj')).toBe(true)
  })

  it('runs no Git when no member has a branch, and records a Git check that fails or outlasts its wait as failed', async () => {
    const none = vi.fn(async (): Promise<BranchConflicts> => ({ checked: [], without: [], pairs: [] }))
    const shared = env(none)
    shared.set(team([member('A', '前端'), member('C', '文档')]))
    shared.merge.ready(shared.get(), 'prj')
    await vi.waitFor(() => expect(shared.get().merge).toBeDefined())
    expect(none).not.toHaveBeenCalled()
    expect(shared.get().merge).toEqual({ at: AT, overlaps: [{ items: [ITEM('A'), ITEM('C')], files: ['README.md'] }] })

    const broken = env(async () => {
      throw new Error('git broke')
    })
    broken.set(team([member('A', '前端', { branch: 'latch/a' })]))
    broken.merge.ready(broken.get(), 'prj')
    await vi.waitFor(() => expect(broken.get().merge?.skipped).toBe('failed'))

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const slow = env(() => new Promise(() => {}))
      slow.set(team([member('A', '前端', { branch: 'latch/a' })]))
      slow.merge.ready(slow.get(), 'prj')
      await vi.advanceTimersByTimeAsync(MERGE_WAIT_MS + 1)
      await vi.waitFor(() => expect(slow.get().merge?.skipped).toBe('failed'))
    } finally {
      vi.useRealTimers()
    }
  })

  it('checks a later round against every member, not only those sent more', async () => {
    const git = vi.fn(async () => ({
      checked: ['latch/a', 'latch/b'],
      without: [],
      pairs: [{ a: 'latch/a', b: 'latch/b', files: ['src/api.ts'] }],
    }))
    const t = env(git)
    const first = {
      at: '2026-11-28T09:30:00.000Z',
      overlaps: [{ items: [ITEM('A'), ITEM('B')] as [string, string], files: ['src/api.ts'] }],
    }
    // Round 2 went to 后端 alone, to resolve the conflict; it ended after the first check.
    t.set(
      team([member('A', '前端', { branch: 'latch/a' }), member('B', '后端', { branch: 'latch/b', endedAt: '2026-11-28T09:50:00.000Z' })], {
        merge: first,
        round: { round: 2, by: 'person', itemIds: [ITEM('B')], createdAt: '2026-11-28T09:40:00.000Z' } as TeamRecord['round'],
      }),
    )
    expect(mergeFresh(t.get())).toBe(false)
    expect(t.merge.ready(t.get(), 'prj')).toBe(false)
    await vi.waitFor(() => expect(t.get().merge?.at).toBe(AT))
    expect(git).toHaveBeenCalledWith('prj', ['latch/a', 'latch/b'])
    expect(t.get().merge?.conflicts).toEqual([{ items: [ITEM('A'), ITEM('B')], files: ['src/api.ts'] }])
  })

  it('gives up on a check whose records never come, within its wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      let record: TeamRecord | undefined = team([member('A', '前端', { branch: 'latch/a' })])
      const merge = createTeamMerge({
        store: {
          async update(_id, change) {
            const copy = structuredClone(record!)
            if (change(copy, AT) === false) return record
            return (record = copy)
          },
        },
        now: () => Date.parse(AT),
        log: () => {},
        files: () => new Promise(() => {}),
        mergeCheck: async () => ({ checked: [], without: [], pairs: [] }),
        uncommitted: async () => 0,
      })
      expect(merge.ready(record, 'prj')).toBe(false)
      await vi.advanceTimersByTimeAsync(MERGE_WAIT_MS + 1)
      await vi.waitFor(() => expect(record?.merge).toEqual({ at: AT, skipped: 'failed' }))
      expect(merge.ready(record, 'prj')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('records nothing for a team no longer returning', async () => {
    const t = env(async () => ({ checked: [], without: [], pairs: [] }))
    t.set(team([member('A', '前端')], { state: 'kept' }))
    t.merge.ready(t.get(), 'prj')
    await new Promise(done => setTimeout(done, 20))
    expect(t.get().merge).toBeUndefined()
  })
})
