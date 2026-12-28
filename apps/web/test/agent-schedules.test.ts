import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { promptTitle, type Automation, type AutomationRun, type Message } from '@latch-code/protocol'
import { ApiError } from '../src/core/api.ts'
import { projectScheduleIdea } from '../src/shell/ProjectScheduleIdeas.tsx'
import { writeOutcome } from '../src/agents/model.ts'
import { AgentSchedules, scheduleGroups } from '../src/agents/AgentSchedules.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import type { RosterRow } from '../src/agents/roster.ts'
import {
  automationsVersion,
  carriedText,
  CARRY_REPLY_CHARS,
  finalReply,
  inputLine,
  lastScheduleInput,
  missedRuns,
  recentRunChange,
  nextRunClock,
  NEW_SCHEDULE,
  newScheduleDraft,
  runReason,
  scheduleBlock,
  scheduleCreate,
  scheduleDraftOf,
  scheduleOverview,
  schedulePatch,
  scheduleProblem,
  scheduleStatus,
  scheduleWhere,
  whenWords,
} from '../src/agents/scheduleModel.ts'

it('reuses only a complete, direct and unmodified request from this chat’s most recent settled turn', () => {
  const summary = { runId: 'run', status: 'idle', runOutcome: 'completed' } as const
  const request: Message = {
    id: 'original',
    role: 'user',
    text: '核对发版清单',
    personalChatInput: 'direct',
    turnId: 'run',
    turn: { endedAt: '2026-06-01T10:00:00.000Z' },
  }
  const answer: Message = { id: 'reply', role: 'assistant', text: '来自助手的回复' }
  expect(lastScheduleInput(summary, [request, answer])).toBe(request.text)
  expect(lastScheduleInput(summary, [answer])).toBeUndefined()
  expect(lastScheduleInput({ ...summary, runOutcome: 'failed' }, [request])).toBeUndefined()
  expect(lastScheduleInput({ ...summary, status: 'running' }, [request])).toBeUndefined()
  const invalid: Partial<Message>[] = [
    { personalChatInput: 'other' },
    { turnId: 'other' },
    { turn: {} },
    { steered: true },
    { teamRequest: true },
    { imported: true },
    { clipped: ['text'] },
    { text: '@小满 只看这次' },
    { text: '/tool' },
    { text: 'a'.repeat(16001) },
    { text: '核对\u202e文本' },
    { attachments: [{ id: 'note', name: 'note.txt', mime: 'text/plain', kind: 'text', size: 4, sha256: '0'.repeat(64) }] },
    { fileRefs: [{ root: 'app', path: 'src/index.ts' }] },
    { text: 'not for reuse: sk-' + 'm'.repeat(40) },
  ]
  for (const patch of invalid) expect(lastScheduleInput(summary, [request, { ...request, ...patch }, answer])).toBeUndefined()
})

const automation = (extra: Partial<Automation> = {}): Automation => ({
  id: 'auto_00000000-0000-4000-8000-000000000000',
  name: '汇率周报',
  customAgentId: 'agt_1',
  projectId: 'notes',
  prompt: '整理本周汇率\n写成一页',
  schedule: { kind: 'weekly', day: 1, time: '09:00' },
  notify: false,
  revision: 2,
  enabled: true,
  state: 'ready',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...extra,
})

const run = (state: AutomationRun['state'], at = '2026-11-10T01:00:00.000Z'): AutomationRun => ({ at, state, trigger: 'schedule' })

it('prefills only a blank project schedule and undoes only an intact example without touching user preferences', () => {
  const base = { ...newScheduleDraft(), location: 'web' }
  const before = { ...base, notify: true }
  const handoff = projectScheduleIdea(base, before, 'handoff')!
  expect(handoff).toMatchObject({ kind: 'weekly', time: '17:00', day: 5, location: 'web', notify: true })
  expect(handoff.prompt).toContain('近七天')
  expect(scheduleCreate(handoff, 'agent')).toMatchObject({
    customAgentId: 'agent',
    projectId: 'web',
    schedule: { kind: 'weekly', day: 5, time: '17:00' },
  })
  expect(projectScheduleIdea(base, { ...handoff, quietWhenIdle: true }, 'reset')).toEqual({ ...before, quietWhenIdle: true })
  expect(projectScheduleIdea(base, { ...handoff, prompt: 'my changes' }, 'reset')).toBeUndefined()
  expect(projectScheduleIdea(base, { ...before, time: '08:00' }, 'morning')).toBeUndefined()
  expect(projectScheduleIdea(base, { ...before, prompt: 'in progress' }, 'morning')).toBeUndefined()
  expect(projectScheduleIdea(base, { ...before, location: 'other' }, 'checks')).toBeUndefined()
  expect(projectScheduleIdea(NEW_SCHEDULE, NEW_SCHEDULE, 'checks')).toBeUndefined()
  expect(projectScheduleIdea(base, before, 'checks')).toMatchObject({ kind: 'weekdays', time: '16:00' })
  expect(projectScheduleIdea(base, before, 'morning')).toMatchObject({ kind: 'weekdays', time: '09:00' })
})

it('shows settled scheduled runs and enabled next times from the Host', () => {
  const today = '2026-11-18T01:00:00.000Z'
  const tomorrow = '2026-11-19T01:00:00.000Z'
  const later = '2026-11-20T01:00:00.000Z'
  const schedules = [
    automation({ id: 'weekly', lastRun: run('completed'), nextRunAt: later }),
    automation({ id: 'daily', lastRun: run('failed', today), nextRunAt: tomorrow }),
    automation({ id: 'unknown', lastRun: run('unknown', today), enabled: false, nextRunAt: later }),
    automation({ id: 'waiting', lastRun: { ...run('failed', today), sessionId: 'needs-review' } }),
    automation({ id: 'manual', lastRun: { ...run('completed', today), trigger: 'manual' } }),
    automation({ id: 'missed', lastRun: run('missed', today) }),
    automation({ id: 'working', lastRun: run('running', today) }),
    automation({ id: 'saved' }),
  ]
  const { results, upcoming } = scheduleOverview(schedules, [{ id: 'needs-review' }])
  expect(results.map(({ automation, run: latest }) => [automation.id, latest.state])).toEqual([
    ['daily', 'failed'],
    ['unknown', 'unknown'],
    ['weekly', 'completed'],
  ])
  expect(upcoming.map(({ automation, at }) => [automation.id, at])).toEqual([
    ['daily', tomorrow],
    ['weekly', later],
  ])
})

it('keeps unresolved runs visible before newer completions and suppresses only confirmed quiet successes', () => {
  const latest = '2026-11-19T01:00:00.000Z'
  const runs = [
    automation({ id: 'routine', lastRun: run('completed', latest), quietWhenIdle: true }),
    automation({ id: 'quiet', lastRun: { ...run('completed', latest), quiet: true }, nextRunAt: latest }),
    automation({ id: 'unknown', lastRun: run('unknown') }),
    automation({ id: 'failed', lastRun: { ...run('failed'), quiet: true } }),
    automation({ id: 'interrupted', lastRun: run('interrupted', latest) }),
  ]
  const { results, upcoming } = scheduleOverview(runs)
  expect(results.map(row => row.automation.id)).toEqual(['interrupted', 'unknown', 'failed', 'routine'])
  expect(upcoming.map(row => row.automation.id)).toEqual(['quiet'])
})

it('omits deleted owners from daily schedules while keeping unknown outcomes and legacy schedules without an owner', () => {
  const nextRunAt = '2026-11-19T01:00:00.000Z'
  const legacy = automation({ id: 'legacy', lastRun: run('completed'), nextRunAt })
  delete legacy.customAgentId
  const schedules = [
    automation({ id: 'mine', lastRun: run('completed'), nextRunAt }),
    legacy,
    automation({ id: 'retired', customAgentId: 'gone', lastRun: run('failed'), nextRunAt }),
    automation({ id: 'check', customAgentId: 'gone', lastRun: run('unknown'), nextRunAt }),
  ]
  const { results, upcoming } = scheduleOverview(schedules, [], new Set(['agt_1']))
  expect(results.map(item => item.automation.id)).toEqual(['check', 'mine', 'legacy'])
  expect(upcoming.map(item => item.automation.id)).toEqual(['mine', 'legacy'])
  expect(scheduleOverview(schedules).results).toHaveLength(4)
})

describe('the 定时 form', () => {
  it('needs a name, a time, an available work location and an input', () => {
    expect(scheduleProblem(NEW_SCHEDULE)).toBe('先填名称')
    expect(scheduleProblem({ ...NEW_SCHEDULE, name: '周报', time: '9' })).toBe('先填时间')
    expect(scheduleProblem({ ...NEW_SCHEDULE, name: '周报', location: undefined })).toBe('先选工作位置')
    expect(scheduleProblem({ ...NEW_SCHEDULE, name: '周报', location: 'default' })).toBe('先写每次的输入')
    expect(scheduleProblem({ ...NEW_SCHEDULE, name: '周报', location: 'default', prompt: '写周报' })).toBeUndefined()
  })

  it('starts at home until the person chooses a project', () => {
    expect(newScheduleDraft().location).toBe('default')
  })

  it('creates for the Agent, in a project or in each run’s own folder', () => {
    const draft = { ...NEW_SCHEDULE, name: ' 周报 ', location: 'notes', prompt: ' 写周报 ', kind: 'weekly' as const, day: 5 }
    expect(scheduleCreate(draft, 'agt_1')).toEqual({
      name: '周报',
      customAgentId: 'agt_1',
      projectId: 'notes',
      prompt: '写周报',
      schedule: { kind: 'weekly', day: 5, time: '09:00' },
      notify: false,
    })
    // Every schedule names its Agent, a kept 通用 too.
    const own = scheduleCreate({ ...draft, location: 'default', kind: 'weekdays' }, 'general')
    expect(own).not.toHaveProperty('projectId')
    expect(own.customAgentId).toBe('general')
    expect(own.schedule).toEqual({ kind: 'weekdays', time: '09:00' })
    const interval = scheduleCreate({ ...draft, location: 'default', kind: 'interval', hours: 6, time: '08:30' }, 'agt_1')
    expect(interval.schedule).toEqual({ kind: 'interval', hours: 6, time: '08:30' })
  })

  it('edits from the saved automation and sends only what changed, clearing the project with null', () => {
    const base = scheduleDraftOf(automation())
    expect(base).toMatchObject({ kind: 'weekly', day: 1, location: 'notes', prompt: '整理本周汇率\n写成一页' })
    expect(schedulePatch(base, base)).toEqual({})
    expect(schedulePatch(base, { ...base, location: 'default', time: '10:30' })).toEqual({
      projectId: null,
      schedule: { kind: 'weekly', day: 1, time: '10:30' },
    })
    expect(schedulePatch(base, { ...base, kind: 'daily', notify: true })).toEqual({
      schedule: { kind: 'daily', time: '09:00' },
      notify: true,
    })
    expect(schedulePatch(base, { ...base, quietWhenIdle: true })).toEqual({
      quietWhenIdle: true,
    })
    expect(scheduleCreate({ ...base, quietWhenIdle: true }, 'agt_1')).toMatchObject({
      quietWhenIdle: true,
    })
    expect(automationsVersion([automation({ lastRun: { ...run('completed'), quiet: true } })])).not.toBe(
      automationsVersion([automation({ lastRun: run('completed') })]),
    )
    expect(scheduleDraftOf(automation({ projectId: undefined })).location).toBe('default')
  })
})

describe('a schedule on the page', () => {
  it('says its state, with the Host’s reason for a pause', () => {
    expect(scheduleStatus({ state: 'ready' })).toEqual({ label: '已开启', tone: 'neutral' })
    expect(scheduleStatus({ state: 'off' }).label).toBe('已关闭')
    expect(scheduleStatus({ state: 'running' }).tone).toBe('running')
    expect(scheduleStatus({ state: 'paused', pause: { reason: 'owner-unavailable', message: '开启它的设备已不能运行任务' } })).toEqual({
      label: '已暂停',
      tone: 'warn',
      reason: '开启它的设备已不能运行任务',
    })
  })

  it('says 已暂停 on another computer only for a pause the Host made, and never its timezone', () => {
    const schedule = { customAgentId: 'agt', agentName: '小满' }
    const shell = {
      snapshot: { customAgents: [], device: { scopes: ['view', 'run'], dataScope: 'all' } },
      localHostId: 'here',
      desktopComputers: {
        computers: [
          {
            hostId: 'there',
            name: '工作室',
            state: 'online',
            timezone: 'Asia/Tokyo',
            schedules: [
              { ...schedule, id: 'a', name: '早报', enabled: false, state: 'off' },
              { ...schedule, id: 'b', name: '周报', enabled: false, state: 'paused' },
            ],
          },
        ],
      },
    } as unknown as ShellState
    const html = renderToStaticMarkup(createElement(AgentSchedules, { shell, onBack: () => {} }))
    expect(html).not.toContain('Asia/Tokyo')
    const [, off, paused] = html.split('<li')
    expect(off).toContain('data-off=""')
    expect(off).toContain('<span class="sr-only">已关闭</span>')
    expect(paused).toContain('已暂停')
    expect(paused).not.toContain('data-off')
  })

  it('compares consecutive runs without counting skipped times, uncertain outcomes or manual retries as failures', () => {
    expect(recentRunChange([run('failed'), run('completed')])).toEqual({ text: '上次完成，本次失败', recovered: false })
    expect(recentRunChange([run('completed'), run('failed')])?.recovered).toBe(true)
    expect(recentRunChange([run('failed'), run('failed'), run('skipped'), run('failed')])?.text).toBe('最近 2 次运行均失败')
    for (const before of [run('missed'), run('unknown'), run('waiting'), { ...run('failed'), trigger: 'manual' as const }])
      expect(recentRunChange([run('failed'), before])).toBeUndefined()
    expect(recentRunChange([run('failed')])).toBeUndefined()
    expect(recentRunChange([run('completed'), run('completed')])).toBeUndefined()
  })

  it('shows the Host calendar date for the confirmed next run only when its zone differs', () => {
    const at = '2026-01-01T01:30:00.000Z'
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone
    expect(nextRunClock(at, zone)).toBeUndefined()
    expect(nextRunClock(at, 'Invalid/Zone')).toBeUndefined()
    if (zone !== 'America/New_York') expect(nextRunClock(at, 'America/New_York')).toBe('12-31 20:30 · America/New_York')
    else expect(nextRunClock(at, 'Asia/Tokyo')).toBe('01-01 10:30 · Asia/Tokyo')
  })

  it('counts the times missed since the last run that happened, with why', () => {
    expect(missedRuns([run('missed'), run('skipped'), run('completed'), run('missed')])).toHaveLength(2)
    expect(missedRuns([run('completed'), run('missed')])).toEqual([])
    expect(runReason(run('missed'))).toMatch(/关机、睡眠/u)
    expect(runReason(run('skipped'))).toMatch(/上一次运行还没结束/u)
    expect(runReason(run('completed'))).toBeUndefined()
  })

  it('says times in this device’s clock', () => {
    const now = new Date(2026, 10, 12, 15, 0).getTime()
    expect(whenWords(new Date(2026, 10, 12, 9, 5).toISOString(), now)).toBe('今天 09:05')
    expect(whenWords(new Date(2026, 10, 13, 9, 0).toISOString(), now)).toBe('明天 09:00')
    expect(whenWords(new Date(2026, 10, 11, 9, 0).toISOString(), now)).toBe('昨天 09:00')
    expect(whenWords(new Date(2026, 10, 17, 9, 0).toISOString(), now)).toBe('11月17日 09:00')
    expect(whenWords(new Date(2025, 0, 2, 9, 0).toISOString(), now)).toBe('2025年1月2日 09:00')
  })

  it('names where it works and its input in a line', () => {
    const catalog = { workspaces: [{ id: 'notes', name: 'notes', path: '/w/notes' }] } as never
    expect(scheduleWhere(catalog, { projectId: 'notes' })).toBe('notes')
    expect(scheduleWhere(catalog, {})).toBe('默认文件夹')
    expect(inputLine('\n  整理本周汇率\n写成一页')).toBe('整理本周汇率')
    expect(inputLine('长'.repeat(80), 10)).toBe(`${'长'.repeat(9)}…`)
  })

  it('reads details again when a revision, state or run changes', () => {
    const a = automationsVersion([automation()])
    expect(automationsVersion([automation({ revision: 3 })])).not.toBe(a)
    expect(automationsVersion([automation({ lastRun: { ...run('running'), sessionId: 's1' } })])).not.toBe(a)
    expect(automationsVersion([automation()])).toBe(a)
  })

  it('says why this device cannot add or run one, and offers it when it can', () => {
    // The device itself has no network: it says so, not that the computer is away.
    expect(scheduleBlock({ offline: true, canRun: true })).toBe('这台设备没有联网，恢复后再改')
    expect(scheduleBlock({ offline: false, canRun: false })).toMatch(/只能查看/u)
    expect(scheduleBlock({ offline: false, canRun: true, agent: { canAutomate: false, unavailableReason: '默认项目已移除' } })).toBe(
      '默认项目已移除',
    )
    expect(scheduleBlock({ offline: false, canRun: true, agent: { canAutomate: true } })).toBeUndefined()
    expect(scheduleBlock({ offline: false, canRun: true })).toBeUndefined()
  })

  it('treats an automation changed elsewhere as a conflict to reload', () => {
    expect(writeOutcome(new ApiError(409, 'automation-changed', '这项记录已更新'))).toEqual({ kind: 'conflict', message: '这项记录已更新' })
    expect(writeOutcome(new ApiError(403, 'automation-owner', '这台设备不能开启这个定时任务。')).kind).toBe('refused')
  })

  it('allows manual starts without claiming that an available native Agent may run in the background', () => {
    const input = { offline: false, canRun: true, agent: { available: true, canAutomate: false } }
    expect(scheduleBlock(input)).toBeDefined()
    expect(scheduleBlock({ ...input, trigger: 'manual' })).toBeUndefined()
    expect(scheduleBlock({ ...input, canRun: false, trigger: 'manual' })).toMatch(/只能查看/u)
    expect(
      scheduleBlock({ ...input, agent: { ...input.agent, available: false, unavailableReason: 'Harness 不可用' }, trigger: 'manual' }),
    ).toBe('Harness 不可用')
  })
})

describe('带入上次成果', () => {
  it('takes the last reply of a session', () => {
    expect(
      finalReply([
        { role: 'user', text: '比较' },
        { role: 'assistant', text: '第一版' },
        { role: 'assistant', text: ' 最终结论 ' },
        { role: 'assistant', text: '  ' },
      ]),
    ).toBe('最终结论')
    expect(finalReply([{ role: 'user', text: '比较' }])).toBe('')
  })

  it('quotes each chosen result after the draft, naming where it came from', () => {
    const text = carriedText('接着比较价格', [
      { title: '汇率接口', reply: '选 A\n\n理由：免费', files: [{ root: 'notes', path: 'out/rates.md' }] },
      { title: '空的', files: [] },
      { title: '只有文件', files: [{ root: 'notes', path: 'csv.md' }] },
    ])
    expect(text).toBe(
      '接着比较价格\n\n> 上次成果「汇率接口」：\n> 选 A\n>\n> 理由：免费\n>\n> 文件：out/rates.md\n\n> 上次成果「只有文件」：\n> 文件：csv.md\n\n',
    )
    expect(carriedText('', [{ title: 'x', reply: '好', files: [] }])).toBe('> 上次成果「x」：\n> 好\n\n')
    expect(carriedText('原样', [{ title: 'x', files: [] }])).toBe('原样')
  })

  it('clips a long reply', () => {
    const text = carriedText('', [{ title: 'x', reply: 'a'.repeat(CARRY_REPLY_CHARS + 10), files: [] }])
    expect(text).toContain('…（已截断）')
    expect(text.length).toBeLessThan(CARRY_REPLY_CHARS + 40)
  })

  it('never names the new session after the carried block', () => {
    const carried = carriedText('', [
      { title: '汇率接口', reply: '选 A', files: [] },
      { title: '其他', reply: '好', files: [] },
    ])
    expect(promptTitle(`${carried}按这个结论写摘要\n第二行`)).toBe('按这个结论写摘要 第二行')
    expect(promptTitle(carriedText('先比较价格', [{ title: '汇率接口', reply: '选 A', files: [] }]))).toMatch(/^先比较价格 > 上次成果/u)
    expect(promptTitle(carried)).toBe('汇率接口')
    expect(promptTitle('> 只是引用\n> 第二行')).toBe('只是引用 第二行')
    expect(promptTitle('  比较  三家\n接口 ')).toBe('比较 三家 接口')
  })
})

describe('定时任务 of the whole space', () => {
  const row = (id: string, name: string) => ({ id, name, avatar: { kind: 'face' } }) as unknown as RosterRow
  const rows = [row('agt_1', '小满'), row('agt_2', '老周'), row('general', '通用')]

  it('groups schedules under every Agent in the roster’s order, a kept 通用 as one of them, the rest under deleted', () => {
    const mine = automation({ id: 'a1' })
    const general = automation({ id: 'a2', customAgentId: 'general' })
    const orphan = automation({ id: 'a3', customAgentId: 'agt_gone' })
    const groups = scheduleGroups(rows, [], [general, orphan, mine])
    expect(groups.map(group => [group.id, group.automations.map(item => item.id)])).toEqual([
      ['agt_1', ['a1']],
      ['agt_2', []],
      ['general', ['a2']],
      ['deleted', ['a3']],
    ])
    // A deleted Agent's schedules have no row, so the page shows them without the actions of a live Agent.
    expect(groups[3]?.row).toBeUndefined()
    // Without a kept 通用 its schedules are a deleted one's; with no Agent there is no group to add one to.
    expect(scheduleGroups(rows.slice(0, 1), [], [general]).map(group => group.id)).toEqual(['agt_1', 'deleted'])
    expect(scheduleGroups([], [], [])).toEqual([])
  })
})
