import { describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, RunLive, TaskSummary, WorkspaceInfo } from '@latch-code/protocol'
import {
  emptySeen,
  filterSessions,
  pendingApprovals,
  cutShelf,
  cutsShelf,
  groupSessions,
  orderProjectShelves,
  projectOf,
  readFolded,
  shelfMoreKey,
  SHELF_LIMIT,
  recentProjectSessions,
  isUnread,
  markSeen,
  markUnread,
  pruneSeen,
  rowMeta,
  rowGateway,
  rowMark,
  rowModel,
  rowStatus,
  type RowStatus,
  runningWords,
  silentWords,
  waitsOnYou,
  listedSessions,
  steppedSession,
  type SessionFilter,
  unknownNote,
  waitWords,
  writeFolded,
  showsUnread,
} from '../src/sessions.ts'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MarkTile } from '../src/components/BrandTile.tsx'
import { SessionLead, statusLabel } from '../src/components/SessionStatus.tsx'
import { taskHarness } from '../src/composerChoice.ts'
import { steadyHold } from '../src/hooks/useSteady.ts'

function task(id: string, updatedAt: Date, extra: Partial<TaskSummary> = {}): TaskSummary {
  return { harnessId: 'standard', id, title: `会话 ${id}`, status: 'idle', updatedAt: updatedAt.toISOString(), ...extra }
}
const at = (day: number, hour = 12) => new Date(2026, 9, day, hour)

describe('session list', () => {
  const workspaces: WorkspaceInfo[] = [
    { id: 'default', name: '默认工作区', path: '/Users/me/code/latch-app' },
    { id: 'website', name: 'website', path: '/Users/me/code/website/' },
    { id: 'docs', name: '文档', path: '/Users/me/code/latch-app/docs' },
  ]

  it('groups by project with pinned sessions leading their shelf, each group newest first and the groups by their latest session', () => {
    const groups = groupSessions(
      [
        task('app-old', at(1), { cwd: '/Users/me/code/latch-app' }),
        task('site', at(22), { cwd: '/Users/me/code/website' }),
        task('app-new', at(23, 14), { cwd: '/Users/me/code/latch-app/src' }),
        task('docs', at(18), { cwd: '/Users/me/code/latch-app/docs/guide' }),
        task('elsewhere', at(23, 9), { cwd: '/tmp/scratch' }),
        task('history', at(20)),
        task('pinned-old', at(2), { pinned: true, cwd: '/Users/me/code/website' }),
      ],
      workspaces,
    )
    expect(groups.map(group => [group.id, group.label, group.tasks.map(item => item.id), group.workspaceId])).toEqual([
      ['project:website', 'website', ['pinned-old', 'site'], 'website'],
      // The deepest saved project holds the session.
      ['project:docs', '文档', ['docs'], 'docs'],
      ['other', '无项目', ['app-new', 'elsewhere', 'history', 'app-old'], undefined],
    ])
    const withPinnedShelf = groupSessions(
      [
        task('site', at(22), { cwd: '/Users/me/code/website' }),
        task('pinned-old', at(2), { pinned: true, cwd: '/Users/me/code/website' }),
        task('pinned-new', at(23), { pinned: true, cwd: '/Users/me/code/latch-app/docs/guide' }),
      ],
      workspaces,
      { pinnedShelf: true },
    )
    expect(withPinnedShelf.map(group => [group.id, group.label, group.tasks.map(item => item.id)])).toEqual([
      ['pinned', '置顶', ['pinned-new', 'pinned-old']],
      ['project:docs', '文档', ['pinned-new']],
      ['project:website', 'website', ['pinned-old', 'site']],
    ])
  })

  it('omits empty groups, offers no new session in a project the Host disabled, and groups by directory on a Host without projects', () => {
    expect(groupSessions([task('a', at(23), { cwd: '/Users/me/code/website' })], workspaces).map(group => group.id)).toEqual([
      'project:website',
    ])
    expect(groupSessions([], workspaces)).toEqual([])
    const disabled = groupSessions(
      [task('a', at(23), { cwd: '/srv/old' })],
      [{ id: 'old', name: 'old', path: '/srv/old', unavailable: '目录不存在' }],
    )
    expect(disabled.map(group => [group.label, group.workspaceId])).toEqual([['old', undefined]])
    const legacy = groupSessions(
      [task('a', at(23), { cwd: '/srv/app/' }), task('b', at(22)), task('c', at(21), { cwd: '/srv/app' })],
      undefined,
    )
    expect(legacy.map(group => [group.id, group.label, group.tasks.map(item => item.id)])).toEqual([
      ['dir:/srv/app', 'app', ['a', 'c']],
      ['other', '会话', ['b']],
    ])
  })

  it('keeps project identity when folders overlap and distinguishes private sessions from saved projects', () => {
    const projects: WorkspaceInfo[] = [
      ...workspaces,
      {
        id: 'shared',
        name: 'shared',
        path: '/shared',
        folders: [
          { id: 'root', path: '/shared' },
          { id: 'extra', path: '/Users/me/code/website' },
        ],
      },
      { id: 'saved', name: 'saved', path: '/Users/me/code/latch-app/20261025-abcd' },
    ]
    expect(projectOf(task('a', at(23), { workspaceId: 'website', cwd: '/shared' }), projects)?.id).toBe('website')
    expect(projectOf(task('a', at(23), { workspaceId: 'removed', cwd: '/Users/me/code/website' }), projects)).toBeUndefined()
    expect(projectOf(task('a', at(23), { workspaceId: 'default', cwd: '/Users/me/code/latch-app/20261025-abcd' }), projects)?.id).toBe(
      'saved',
    )
    expect(
      projectOf(task('a', at(23), { workspaceId: 'default', cwd: '/Users/me/code/latch-app/20261025-abcd/child' }), projects),
    ).toBeUndefined()
    expect(projectOf(task('a', at(23), { cwd: '/Users/me/code/website/subdir' }), projects)?.id).toBe('website')
    expect(projectOf(task('a', at(23), { workspaceId: 'website', mode: 'chat' }), projects)).toBeUndefined()
    const groups = groupSessions([], projects, { includeEmpty: true })
    expect(groups.map(group => group.project?.id)).toEqual(['website', 'docs', 'shared', 'saved'])
    expect(groups.every(group => group.tasks.length === 0)).toBe(true)
  })

  it('offers only the newest three accessible project sessions using recorded and legacy project membership', () => {
    const tasks = [
      task('old', at(1), { workspaceId: 'website' }),
      task('explicit', at(22), { workspaceId: 'website', cwd: '/unrelated' }),
      task('legacy', at(21), { cwd: '/Users/me/code/website/src' }),
      task('archived', at(23), { workspaceId: 'website', archived: true }),
      task('conversation', at(24), { mode: 'chat', workspaceId: 'website' }),
      task('other-project', at(24), { workspaceId: 'docs', cwd: '/Users/me/code/website' }),
      task('removed-project', at(24), { workspaceId: 'removed', cwd: '/Users/me/code/website' }),
      task('personal', at(24), { workspaceId: 'website', personal: { assistantId: 'assistant' } }),
    ]
    expect(recentProjectSessions('website', tasks, workspaces).map(task => task.id)).toEqual(['archived', 'explicit', 'legacy'])
    // A scope-filtered snapshot is authoritative; the selector never retains previously visible tasks.
    expect(
      recentProjectSessions(
        'website',
        tasks.filter(task => task.id === 'old'),
        workspaces,
      ).map(task => task.id),
    ).toEqual(['old'])
    expect(recentProjectSessions('website', [], workspaces)).toEqual([])
  })
  it('hides archived sessions except under their own filter and searches titles', () => {
    const tasks = [
      task('chat', at(23), { mode: 'chat', title: '整理周报' }),
      task('agent', at(23), { mode: 'agent', title: '修复构建' }),
      task('legacy', at(23), { title: '历史任务' }),
      task('archived', at(23), { archived: true, mode: 'chat', title: '旧周报' }),
    ]
    expect(filterSessions(tasks, 'all', '').map(item => item.id)).toEqual(['chat', 'agent', 'legacy'])
    expect(filterSessions(tasks, 'archived', '').map(item => item.id)).toEqual(['archived'])
    expect(filterSessions(tasks, 'all', ' 周报 ').map(item => item.id)).toEqual(['chat'])
    expect(filterSessions(tasks, 'archived', '周报').map(item => item.id)).toEqual(['archived'])
  })
  it('finds a session by its project’s name and by its branch as well as by its title', () => {
    const tasks = [
      task('site', at(23), { title: '改首页', workspaceId: 'website', branch: 'main' }),
      task('tree', at(23), { title: '修侧栏', cwd: '/Users/me/code/latch-app/docs/guide', worktree: { branch: 'fix/Sidebar-scroll' } }),
      task('chat', at(23), { mode: 'chat', title: '聊聊网站' }),
    ]
    const found = (query: string) => filterSessions(tasks, 'all', query, undefined, workspaces).map(item => item.id)
    expect(found('WEBSITE')).toEqual(['site'])
    expect(found('文档')).toEqual(['tree'])
    // A worktree's branch counts where the Host has not read one for the session itself.
    expect(found('sidebar-scroll')).toEqual(['tree'])
    expect(found('main')).toEqual(['site'])
    expect(found('网站')).toEqual(['chat'])
    // Without the projects, only titles and branches are known.
    expect(filterSessions(tasks, 'all', 'website').map(item => item.id)).toEqual([])
  })
})

const renderLead = (status: RowStatus) => renderToStaticMarkup(createElement(SessionLead, { mark: rowMark(status) }))

describe('session row status', () => {
  const live = (over: Partial<RunLive> = {}): RunLive => ({
    runId: 'r',
    activity: 'model',
    since: at(23).toISOString(),
    lastEventAt: at(23).toISOString(),
    ...over,
  })
  const of = (over: Partial<TaskSummary>, options?: Parameters<typeof rowStatus>[1]) => rowStatus(task('a', at(23), over), options)

  it('says what the Host says, by priority', () => {
    expect(of({ status: 'waiting-approval' }, { unread: true })).toEqual({ kind: 'waiting' })
    expect(of({ status: 'running', live: live() })).toEqual({ kind: 'running' })
    expect(of({ status: 'running' })).toEqual({ kind: 'running' })
    expect(of({ status: 'failed' }, { unread: true })).toEqual({ kind: 'failed' })
    expect(of({ status: 'idle' }, { unread: true })).toEqual({ kind: 'unread' })
    expect(of({ status: 'idle' })).toEqual({ kind: 'read' })
    expect(of({ status: 'idle', runOutcome: 'failed' })).toEqual({ kind: 'failed' })
  })

  it('handles an approval that arrives before the task update without reviving a settled turn', () => {
    const request = { toolName: 'test', reason: 'test', requestedAt: at(23).toISOString() }
    const approvals: AppSnapshot['approvals'] = [
      { ...request, id: '1', sessionId: 'a', risk: 'R2' },
      { ...request, id: '2', sessionId: 'a', risk: 'R1' },
      { ...request, id: '3', sessionId: 'b', advisory: true, risk: 'R2', plan: 'private' },
      { ...request, id: '4', sessionId: 'c', risk: 'R1' },
    ]
    const index = pendingApprovals(approvals)
    expect([...index]).toEqual([
      ['a', 'elevated'],
      ['b', 'plan'],
      ['c', 'approval'],
    ])
    const approval = index.has('a')
    expect(of({ status: 'running' }, { approval })).toEqual({ kind: 'waiting' })
    expect(of({ status: 'running' }, { approval, frozen: true })).toEqual({ kind: 'frozen' })
    expect(of({ status: 'running' }, { approval, stopping: true })).toEqual({ kind: 'stopping' })
    expect(of({ status: 'idle' }, { approval })).toEqual({ kind: 'read' })
    expect(of({ status: 'failed' }, { approval })).toEqual({ kind: 'failed' })
  })

  it('keeps 已停止 on a stopped session marked unread, and draws it unread like an answered one', () => {
    const stopped = of({ status: 'cancelled' }, { unread: true })
    expect(stopped).toEqual({ kind: 'ended', word: '已停止', unknown: 0, unread: true })
    expect(showsUnread(stopped)).toBe(true)
    expect(statusLabel(stopped, undefined)).toBe('已停止，有新内容')
    expect(showsUnread(of({ status: 'idle', runOutcome: 'interrupted' }, { unread: true }))).toBe(true)
    expect(showsUnread(of({ status: 'cancelled' }))).toBe(false)
    expect(showsUnread(of({ status: 'idle' }, { unread: true }))).toBe(true)
  })

  it('keeps a quiet run running in the session list', () => {
    const old = live({ lastEventAt: at(10).toISOString() })
    expect(of({ status: 'running', live: old })).toEqual({ kind: 'running' })
    const quiet = task('quiet', at(21), { status: 'running', live: { ...old, silent: true } })
    expect(rowStatus(quiet)).toEqual({ kind: 'running' })
    expect(rowMark(rowStatus(quiet))).toBe('running')
    expect(waitsOnYou(quiet)).toBe(false)
  })

  it('waits on the person after a request Latch did not recognise, until the engine goes on', () => {
    const unrecognized = { count: 1, at: at(10).toISOString() }
    const stuck = live({ lastEventAt: at(10).toISOString(), unrecognized })
    const wentOn = live({ lastEventAt: at(11).toISOString(), unrecognized })
    expect(of({ status: 'running', live: stuck })).toEqual({ kind: 'waiting' })
    expect(waitsOnYou(task('a', at(21), { status: 'running', live: stuck }))).toBe(true)
    expect(of({ status: 'running', live: wentOn })).toEqual({ kind: 'running' })
    expect(waitsOnYou(task('a', at(21), { status: 'running', live: wentOn }))).toBe(false)
    // It went on and then went quiet: that is the silence, not the request.
    expect(of({ status: 'running', live: { ...wentOn, silent: true } })).toEqual({ kind: 'running' })
  })

  it('waits on the person while a question is open, ahead of silence and behind a stop', () => {
    const quiet = live({ silent: true })
    expect(of({ status: 'running', live: quiet, pendingQuestions: 1 })).toEqual({ kind: 'waiting' })
    expect(waitsOnYou(task('a', at(21), { status: 'running', pendingQuestions: 2 }))).toBe(true)
    expect(of({ status: 'running', pendingQuestions: 0 })).toEqual({ kind: 'running' })
    expect(waitsOnYou(task('a', at(21), { status: 'running', pendingQuestions: 0 }))).toBe(false)
    const stopping = { status: 'running', pendingQuestions: 1, live: live({ activity: 'cancelling' }) } as const
    expect(of(stopping)).toEqual({ kind: 'stopping' })
    expect(waitsOnYou(task('a', at(21), stopping))).toBe(false)
  })

  it('says 正在停止 until the run settles and 已停止 only after', () => {
    expect(of({ status: 'running', live: live() }, { stopping: true })).toEqual({ kind: 'stopping' })
    expect(of({ status: 'waiting-approval' }, { stopping: true })).toEqual({ kind: 'stopping' })
    expect(of({ status: 'running', live: live({ activity: 'cancelling' }) })).toEqual({ kind: 'stopping' })
    // A stop already settled is over, whatever this page still remembers of it.
    expect(of({ status: 'cancelled' }, { stopping: true })).toEqual({ kind: 'ended', word: '已停止', unknown: 0 })
    expect(of({ status: 'idle', runOutcome: 'cancelled' })).toEqual({ kind: 'ended', word: '已停止', unknown: 0 })
    expect(of({ status: 'interrupted' })).toEqual({ kind: 'ended', word: '已中断', unknown: 0 })
    expect(of({ status: 'interrupted', runEnd: { reason: 'forced-stop', at: at(23).toISOString(), unknownResultCount: 2 } })).toEqual({
      kind: 'ended',
      word: '已强制停止',
      unknown: 2,
    })
  })

  it('draws nothing live while the connection is down, and keeps what has already ended', () => {
    expect(of({ status: 'running', live: live() }, { frozen: true })).toEqual({ kind: 'frozen' })
    expect(of({ status: 'waiting-approval' }, { frozen: true })).toEqual({ kind: 'frozen' })
    expect(of({ status: 'failed' }, { frozen: true })).toEqual({ kind: 'failed' })
    expect(of({ status: 'idle' }, { frozen: true, unread: true })).toEqual({ kind: 'unread' })
  })

  it('leaves the time alone on a session whose permission mode changed; the session itself says so', () => {
    expect(of({ status: 'idle', permissionDrift: true })).toEqual({ kind: 'read' })
  })

  it('names the model the session runs on now, as the Host reports it, and nothing while none was reported', () => {
    expect(rowModel({ model: 'deepseek-chat' })).toBe('deepseek-chat')
    expect(rowModel({ model: 'gpt-5.5', modelRoute: { providerId: 'p', model: 'kimi-k2.5' } })).toBe('kimi-k2.5')
    // A switch within the session moves what the Host reports; the row follows it and keeps no earlier model.
    expect(rowModel({ model: 'claude-opus-5-5' })).toBe('claude-opus-5-5')
    expect(rowModel({ model: 'gpt-5.5', modelRoute: { providerId: 'p', model: 'kimi-k2.6' } })).toBe('kimi-k2.6')
    // An external Harness that has not reported its model yet: no guess, not even 默认模型.
    expect(rowModel({})).toBeUndefined()
    expect(rowModel({ model: '' })).toBeUndefined()
    // Text from the Host is escaped as anywhere else: an invisible character is shown, not hidden.
    expect(rowModel({ model: 'gpt\u200b-5' })).not.toContain('\u200b')
  })

  it('names the gateway only for a route no turn bypassed', () => {
    expect(rowGateway({})).toBe(false)
    expect(rowGateway({ modelRoute: { providerId: 'p', model: 'kimi-k2.5' } })).toBe(true)
    expect(rowGateway({ modelRoute: { providerId: 'p', model: 'kimi-k2.5', bypassed: true } })).toBe(false)
  })

  it('marks the session before its title: spinning, amber for what waits, red for a failure, nothing at rest', () => {
    expect(rowMark({ kind: 'running' })).toBe('running')
    expect(rowMark({ kind: 'stopping' })).toBe('running')
    expect(rowMark({ kind: 'waiting' })).toBe('waiting')
    expect(rowMark({ kind: 'failed' })).toBe('failed')
    expect(rowMark({ kind: 'ended', word: '已强制停止', unknown: 2 })).toBe('waiting')
    expect(rowMark({ kind: 'ended', word: '已停止', unknown: 0 })).toBeUndefined()
    expect(rowMark({ kind: 'read' })).toBeUndefined()
    expect(rowMark({ kind: 'unread' })).toBe('unread')
    expect(rowMark({ kind: 'ended', word: '已停止', unknown: 0, unread: true })).toBe('unread')
    expect(rowMark({ kind: 'frozen' })).toBeUndefined()
    const state = (html: string) => /class="state-mark" data-state="([a-z]+)"/u.exec(html)?.[1]
    expect(state(renderLead({ kind: 'failed' }))).toBe('failed')
    expect(state(renderLead({ kind: 'waiting' }))).toBe('waiting')
    expect(state(renderLead({ kind: 'ended', word: '已中断', unknown: 1 }))).toBe('waiting')
    expect(state(renderLead({ kind: 'unread' }))).toBe('unread')
    for (const kind of ['running', 'stopping'] as const) {
      expect(state(renderLead({ kind }))).toBe('running')
      expect(renderLead({ kind })).toContain('ui-spinner')
      expect(renderLead({ kind })).toContain('data-size="12"')
    }
    const overlaid = renderToStaticMarkup(
      createElement(SessionLead, { mark: 'running' }, createElement(MarkTile, { mark: 'codex', size: 14, bare: true })),
    )
    expect(overlaid).toContain('data-overlay=""')
    expect(overlaid).toContain('data-size="12"')
    expect(overlaid).not.toContain('data-size="20"')
    for (const status of [{ kind: 'read' }, { kind: 'frozen' }, { kind: 'ended', word: '已停止', unknown: 0 }] as const) {
      // The cell stays where it is with nothing in it.
      expect(renderLead(status)).toContain('class="session-lead"')
      expect(state(renderLead(status))).toBeUndefined()
    }
  })

  it('draws the Harness of a session, and the neutral glyph for one without a Harness or without an icon', () => {
    const snapshot = { catalog: undefined } as unknown as AppSnapshot
    const legacy = taskHarness(snapshot, task('old', at(1), { harnessId: '' }))
    expect(legacy.mark).toBeUndefined()
    expect(legacy.label).toBe('')
    const removed = taskHarness(snapshot, task('gone', at(1), { harnessId: 'codex-2' }))
    expect(removed.mark).toBe('codex')
    const glyph = (mark: string | undefined) => renderToStaticMarkup(createElement(MarkTile, { mark, size: 16, bare: true }))
    expect(glyph(undefined)).toContain('data-glyph')
    expect(glyph('my-own-agent')).toContain('data-glyph')
    expect(glyph('codex')).not.toContain('data-glyph')
    expect(glyph('codex')).toMatch(/<img[^>]+codex/u)
  })

  it('reads the whole run on the Host clock, without the time spent waiting on a person', () => {
    const start = at(23).getTime()
    const started = { runStartedAt: new Date(start).toISOString() }
    expect(runningWords(live(), start + 5000)).toBe('在等模型')
    expect(runningWords(live(started), start + 72_000)).toBe('在等模型 1:12')
    expect(runningWords(live({ ...started, runWaitMs: 60_000 }), start + 72_000)).toBe('在等模型 0:12')
    expect(runningWords(live({ ...started, runWaitingSince: new Date(start + 10_000).toISOString() }), start + 72_000)).toBe(
      '在等模型 0:10',
    )
    // A phone's clock behind the Host's never shows a negative time.
    expect(runningWords(live(started), start - 5000)).toBe('在等模型 0:00')
  })

  it('says what the run is doing from the activity the summary carries, and 运行中 when it carries none', () => {
    const start = at(23).getTime()
    expect(runningWords(live({ activity: 'command' }), start)).toBe('在跑命令')
    expect(runningWords(live({ activity: 'tool' }), start)).toBe('在用工具')
    expect(runningWords(live({ activity: 'starting' }), start)).toBe('在启动')
    expect(runningWords(undefined, start)).toBe('运行中')
  })

  it('counts silence from the last sign of life', () => {
    const last = at(23).getTime()
    const quiet = live({ lastEventAt: new Date(last).toISOString() })
    expect(silentWords(quiet, last + 3 * 60_000 + 30_000)).toBe('没有动静 3 分钟')
    expect(silentWords(quiet, last + 90 * 60_000)).toBe('没有动静 1 小时')
    expect(silentWords(undefined, last)).toBe('没有动静')
  })

  it('names the project in 需要你, the branch elsewhere, and results nobody can vouch for first', () => {
    const summary = task('a', at(23), { branch: 'main' })
    expect(rowMeta(summary, { kind: 'running' }, undefined)).toBe('main')
    expect(rowMeta(summary, { kind: 'waiting' }, 'latch')).toBe('latch')
    expect(rowMeta(summary, { kind: 'ended', word: '已强制停止', unknown: 2 }, undefined)).toBe('2 条结果未知')
    const died = task('a', at(23), {
      status: 'failed',
      branch: 'main',
      runEnd: { reason: 'process-exited', at: at(23).toISOString(), unknownResultCount: 1 },
    })
    expect(rowMeta(died, { kind: 'failed' }, undefined)).toBe('1 条结果未知')
    expect(rowMeta(task('a', at(23)), { kind: 'running' }, undefined)).toBeUndefined()
    expect(rowMeta(task('a', at(23), { worktree: { branch: 'fix/tree' } }), { kind: 'running' }, undefined)).toBe('fix/tree')
    // The sidebar's second line adds only the results nobody can vouch for, never the branch.
    expect(unknownNote(summary, { kind: 'running' })).toBeUndefined()
    expect(unknownNote(died, { kind: 'failed' })).toBe('1 条结果未知')
  })
})

describe('需要你', () => {
  const quiet: RunLive = { runId: 'r', activity: 'model', since: at(20).toISOString(), lastEventAt: at(20).toISOString(), silent: true }
  it('says what a row waits on from the summary alone: the kind and how many, never what or where', () => {
    expect(waitWords(task('a', at(21), { status: 'waiting-approval' }))).toBe('审批')
    expect(waitWords(task('a', at(21), { status: 'running', pendingQuestions: 2 }))).toBe('2 个问题')
    // A question holds the session at waiting-approval too; it is no approval, built-in or an agent's.
    expect(waitWords(task('a', at(21), { status: 'waiting-approval', pendingQuestions: 1 }))).toBe('1 个问题')
    expect(waitWords(task('a', at(21), { status: 'running', live: quiet }))).toBeUndefined()
    const stuck: RunLive = {
      runId: 'r',
      activity: 'tool',
      since: at(20).toISOString(),
      lastEventAt: at(20).toISOString(),
      unrecognized: { count: 1, at: at(20).toISOString() },
    }
    expect(waitWords(task('a', at(21), { status: 'running', live: stuck }))).toBe('不支持的请求')
    expect(waitWords(task('a', at(21), { status: 'running' }))).toBeUndefined()
    expect(waitWords(task('a', at(21), { status: 'idle', pendingQuestions: 1 }))).toBeUndefined()
    // A stop already asked for answers it.
    const stopping: RunLive = { ...quiet, activity: 'cancelling', silent: undefined }
    expect(waitWords(task('a', at(21), { status: 'waiting-approval', live: stopping }))).toBeUndefined()
  })

  it('gathers what the Host puts in 需要你 ahead of the projects, and leaves it there when nothing else asks', () => {
    const tasks = [
      task('approval', at(21), { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } }),
      task('silent', at(22), { status: 'running', live: quiet, board: { group: 'running' } }),
      task('running', at(23), { status: 'running', board: { group: 'running' } }),
      task('failed', at(20), { status: 'failed', board: { group: 'attention', reason: 'failed' } }),
      task('opened', at(18), { status: 'failed', board: { group: 'done' } }),
      task('done', at(19), { board: { group: 'done' } }),
    ]
    const groups = groupSessions(tasks, [], { waitingFrom: tasks })
    // A failure stays in 需要你 until it is opened; then the Host moves it, and the row follows.
    expect(groups.map(group => [group.id, group.tasks.map(item => item.id)])).toEqual([
      ['waiting', ['approval', 'failed']],
      ['other', ['running', 'silent', 'done', 'opened']],
    ])
    // A search shows every match where it belongs.
    expect(groupSessions(tasks, []).map(group => group.id)).toEqual(['other'])
  })

  it('keeps an archived session that still waits, since nobody else would show it', () => {
    const archived = task('archived', at(21), {
      status: 'waiting-approval',
      archived: true,
      board: { group: 'attention', reason: 'approval' },
    })
    expect(groupSessions(filterSessions([archived], 'all', ''), [], { waitingFrom: [archived] }).map(group => group.id)).toEqual([
      'waiting',
    ])
  })

  it('takes a stop already asked for as the answer: the row says 正在停止 and has left the shelf', () => {
    const waiting = task('s', at(21), { status: 'waiting-approval' })
    expect(waitsOnYou(waiting)).toBe(true)
    expect(waitsOnYou({ ...waiting, live: { ...quiet, activity: 'cancelling' } })).toBe(false)
  })
})

describe('stepping through the list', () => {
  const workspaces = [{ id: 'site', name: 'site', path: '/code/site' }]
  const site = task('site', at(23), { cwd: '/code/site' })
  const chat = task('chat', at(22))
  const asks = task('asks', at(20), { status: 'waiting-approval', cwd: '/code/site', board: { group: 'attention', reason: 'approval' } })
  const asksArchived = task('asks-archived', at(19), {
    status: 'waiting-approval',
    archived: true,
    board: { group: 'attention', reason: 'approval' },
  })
  const tasks = [site, chat, asks, asksArchived]
  const ids = (folded: string[] = [], filter: SessionFilter = 'all', search = '') =>
    listedSessions(tasks, workspaces, { filter, search, folded: new Set(folded) }).map(item => item.id)

  it('follows the rows as drawn: 需要你 first, including an archived session that waits', () => {
    expect(ids()).toEqual(['asks', 'asks-archived', 'site', 'chat'])
  })

  it('skips folded shelves', () => {
    expect(ids(['waiting'])).toEqual(['site', 'chat'])
    expect(ids(['project:site'])).toEqual(['asks', 'asks-archived', 'chat'])
    const pinnedChat = { ...chat, pinned: true }
    const treeIds = (folded: string[] = []) =>
      listedSessions([site, pinnedChat], workspaces, {
        filter: 'all',
        search: '',
        folded: new Set(folded),
        projectTree: true,
      }).map(item => item.id)
    // Pinned sessions appear at the top under 置顶 and inside their own shelf, but stepping visits each session once.
    expect(treeIds()).toEqual(['chat', 'site'])
    expect(treeIds(['pinned'])).toEqual(['site', 'chat'])
    expect(treeIds(['other'])).toEqual(['chat', 'site'])
    expect(treeIds(['pinned', 'other'])).toEqual(['site'])
  })

  it('keeps sessions in place under the archive and a search, where nothing moves to 需要你', () => {
    expect(ids([], 'archived')).toEqual(['asks-archived'])
    // The project's name finds both of its sessions; the one that waits stays on the project's shelf.
    expect(ids([], 'all', 'site')).toEqual(['site', 'asks'])
  })

  it('wraps, and enters from the matching end when the open session is not listed', () => {
    const rows = [site, chat]
    expect(steppedSession(rows, 'chat', 1)?.id).toBe('site')
    expect(steppedSession(rows, 'site', -1)?.id).toBe('chat')
    expect(steppedSession(rows, 'gone', 1)?.id).toBe('site')
    expect(steppedSession(rows, null, -1)?.id).toBe('chat')
    expect(steppedSession([], 'gone', 1)).toBeUndefined()
  })
})

describe('arranging and ordering the sidebar', () => {
  const workspaces: WorkspaceInfo[] = [
    { id: 'site', name: 'site', path: '/code/site' },
    { id: 'docs', name: 'docs', path: '/code/docs' },
  ]
  const started = (day: number) => at(day).toISOString()
  const tasks = [
    task('site-old', at(10), { cwd: '/code/site', createdAt: started(9) }),
    task('site-new', at(20), { cwd: '/code/site', createdAt: started(2) }),
    task('docs', at(18), { cwd: '/code/docs', createdAt: started(11) }),
    task('chat', at(15), { createdAt: started(14) }),
    task('pinned', at(1), { pinned: true, createdAt: started(1) }),
    // From before the Host recorded when a session started: placed by its latest change.
    task('legacy', at(12)),
  ]
  const shelves = (options: Parameters<typeof groupSessions>[2]) =>
    orderProjectShelves(groupSessions(tasks, workspaces, { pinnedShelf: true, ...options }), workspaces, []).map(group => [
      group.id,
      ...group.tasks.map(item => item.id),
    ])

  it('keeps the sidebar projects in catalog order with either session sort and the pinned ones first', () => {
    expect(shelves({})).toEqual([
      ['pinned', 'pinned'],
      ['project:site', 'site-new', 'site-old'],
      ['project:docs', 'docs'],
      ['other', 'pinned', 'chat', 'legacy'],
    ])
    expect(shelves({ sort: 'created' })).toEqual([
      ['pinned', 'pinned'],
      ['project:site', 'site-old', 'site-new'],
      ['project:docs', 'docs'],
      ['other', 'pinned', 'chat', 'legacy'],
    ])
  })

  it('ignores stale and duplicate IDs, appends new projects, and steps through visible sessions in the same order', () => {
    const catalog = [
      { id: 'default', name: 'default', path: '/code' },
      ...workspaces,
      { id: 'empty', name: 'empty', path: '/empty' },
      { id: 'new', name: 'new', path: '/new' },
    ]
    const projectOrder = ['removed', 'docs', 'default', 'docs', 'site']
    const rows = [task('fresh', at(26), { workspaceId: 'new' }), ...tasks]
    const groups = groupSessions(rows, catalog, { includeEmpty: true, pinnedShelf: true })
    expect(orderProjectShelves(groups, catalog, projectOrder).map(group => group.id)).toEqual([
      'pinned',
      'project:docs',
      'project:site',
      'project:empty',
      'project:new',
      'other',
    ])
    const navigation = { filter: 'all' as const, search: '', folded: new Set(['project:site']), projectTree: true, projectOrder }
    expect(listedSessions(rows, catalog, navigation).map(row => row.id)).toEqual(['pinned', 'docs', 'fresh', 'chat', 'legacy'])
    // The phone still groups by the latest session.
    expect(groupSessions(rows, catalog)[0]?.id).toBe('project:new')
  })

  const live = (day: number): RunLive => ({
    runId: 'r',
    activity: 'model',
    since: started(day),
    lastEventAt: started(day),
    runStartedAt: started(day),
  })
  const shelfIds = (groups: ReturnType<typeof groupSessions>) => groups.map(group => [group.id, ...group.tasks.map(item => item.id)])

  it('keeps project order through activity and settlement while the settled session moves within its shelf', () => {
    const run = task('run', at(12), { cwd: '/code/site', status: 'running', live: live(12) })
    const site = task('site', at(17), { cwd: '/code/site' })
    const docs = task('docs', at(20), { cwd: '/code/docs' })
    const ordered = (rows: TaskSummary[]) => orderProjectShelves(groupSessions(rows, workspaces), workspaces, ['docs', 'site'])
    const before = shelfIds(ordered([docs, site, run]))
    expect(before).toEqual([
      ['project:docs', 'docs'],
      ['project:site', 'site', 'run'],
    ])

    const command = {
      ...run,
      updatedAt: started(23),
      live: { ...live(12), activity: 'command' as const, since: started(23), lastEventAt: started(23) },
    }
    const updated = ordered([command, docs, site])
    expect(shelfIds(updated)).toEqual(before)
    expect(updated[1]?.tasks[1]).toBe(command)
    expect(rowStatus(command)).toEqual({ kind: 'running' })

    const waiting = {
      ...command,
      status: 'waiting-approval' as const,
      live: { ...command.live, activity: 'approval' as const },
      board: { group: 'attention' as const, reason: 'approval' as const },
    }
    const failed = task('failed', at(22), { status: 'failed', board: { group: 'attention', reason: 'failed' } })
    expect(shelfIds(groupSessions([waiting, failed, docs, site], workspaces, { waitingFrom: [waiting, failed] }))[0]).toEqual([
      'waiting',
      'run',
      'failed',
    ])
    expect(rowStatus(waiting)).toEqual({ kind: 'waiting' })

    // A settled summary is ordered by its update, even if it still carries stale live information.
    const settled = { ...command, status: 'idle' as const, updatedAt: started(24) }
    expect(shelfIds(ordered([settled, docs, site]))).toEqual([
      ['project:docs', 'docs'],
      ['project:site', 'run', 'site'],
    ])
  })

  it('breaks tied run starts consistently and uses update time when a Host did not provide a valid start', () => {
    const first = task('a', at(10), { status: 'running', live: live(10) })
    const second = task('b', at(20), { status: 'running', live: live(10) })
    const missing = task('missing', at(24), { status: 'running' })
    const older = task('older', at(23), {
      status: 'running',
      live: { runId: 'legacy', activity: 'command', since: started(2), lastEventAt: started(23) },
    })
    const malformed = task('malformed', at(22), { status: 'running', live: { ...live(1), runStartedAt: 'invalid' } })
    const idle = task('idle', at(8))

    const list = (rows: TaskSummary[]) => shelfIds(groupSessions(rows, workspaces, { layout: 'merged' }))
    const expected = [['all', 'missing', 'older', 'malformed', 'a', 'b', 'idle']]
    expect(list([missing, older, malformed, second, first, idle])).toEqual(expected)
    expect(list([{ ...first, updatedAt: started(27) }, missing, older, malformed, second, idle])).toEqual(expected)
  })

  it('keeps pinned rows first and retains the independent creation order in the sidebar and keyboard list', () => {
    const run = task('run', at(23), { cwd: '/code/site', status: 'running', live: live(12), pinned: true, createdAt: started(3) })
    const pinned = task('pinned', at(15), { cwd: '/code/docs', pinned: true, createdAt: started(1) })
    const idle = task('idle', at(19), { cwd: '/code/site', createdAt: started(2) })
    const active = [run, pinned, idle]

    expect(shelfIds(groupSessions(active, workspaces, { pinnedShelf: true }))).toEqual([
      ['pinned', 'pinned', 'run'],
      ['project:site', 'run', 'idle'],
      ['project:docs', 'pinned'],
    ])
    expect(shelfIds(groupSessions(active, workspaces, { pinnedShelf: true, sort: 'created' }))).toEqual([
      ['pinned', 'run', 'pinned'],
      ['project:site', 'run', 'idle'],
      ['project:docs', 'pinned'],
    ])
    expect(
      listedSessions(active, workspaces, {
        filter: 'all',
        search: '',
        folded: new Set(),
        layout: 'merged',
        projectTree: true,
        sort: 'created',
      }).map(item => item.id),
    ).toEqual(['run', 'pinned', 'idle'])
  })

  it('puts this computer’s sessions on one shelf named for it, or in one list, without a 置顶 shelf beside the pinned rows', () => {
    expect(shelves({ layout: 'computer', computer: '工作室' })).toEqual([
      ['here', 'pinned', 'site-new', 'docs', 'chat', 'legacy', 'site-old'],
    ])
    expect(groupSessions(tasks, workspaces, { layout: 'computer', computer: '工作室' })[0]?.label).toBe('工作室')
    expect(shelves({ layout: 'merged', sort: 'created' })).toEqual([['all', 'pinned', 'chat', 'legacy', 'docs', 'site-old', 'site-new']])
    expect(groupSessions([], workspaces, { layout: 'merged', includeEmpty: true })).toEqual([])
  })

  it('keeps 需要你 above the one shelf and a team’s members under the session that started it', () => {
    const lead = task('lead', at(5))
    const member = task('member', at(25), { teamOf: { teamId: 'team', leadSessionId: 'lead' } })
    const asks = task('asks', at(3), { status: 'waiting-approval', board: { group: 'attention', reason: 'approval' } })
    const groups = groupSessions([lead, member, asks], workspaces, { layout: 'merged', waitingFrom: [asks] })
    expect(groups.map(group => [group.id, ...group.tasks.map(item => item.id)])).toEqual([
      ['waiting', 'asks'],
      ['all', 'lead', 'member'],
    ])
    expect([...(groups[1]?.members ?? [])]).toEqual(['member'])
  })
})

describe('a shelf cut to its first sessions', () => {
  const rows = (count: number) => Array.from({ length: count }, (_, index) => task(`s${index + 1}`, at(28 - index)))
  const ids = (list: readonly TaskSummary[]) => list.map(item => item.id)

  it('cuts each project, 无项目 and this computer’s shelf, never 需要你, 置顶 or the one merged list', () => {
    expect(['project:site', 'dir:/code/site', 'other', 'here'].map(cutsShelf)).toEqual([true, true, true, true])
    expect(['waiting', 'pinned', 'all'].map(cutsShelf)).toEqual([false, false, false])
    expect(shelfMoreKey('project:site')).toBe('more:project:site')
  })

  it('lists the first five and holds the rest back; five or fewer are the same rows', () => {
    const five = rows(SHELF_LIMIT)
    expect(cutShelf(five, undefined).head).toBe(five)
    expect(cutShelf(five, undefined).rest).toEqual([])
    const cut = cutShelf(rows(8), undefined)
    expect(ids(cut.head)).toEqual(['s1', 's2', 's3', 's4', 's5'])
    expect(ids(cut.rest)).toEqual(['s6', 's7', 's8'])
  })

  it('counts sessions, not the members under them, and never parts a session from its members', () => {
    const list = rows(7)
    const withMembers = [list[0]!, task('m1', at(1)), task('m2', at(1)), ...list.slice(1, 6), task('m3', at(1)), list[6]!]
    const members = new Set(['m1', 'm2', 'm3'])
    const cut = cutShelf(withMembers, members)
    expect(ids(cut.head)).toEqual(['s1', 'm1', 'm2', 's2', 's3', 's4', 's5'])
    expect(ids(cut.rest)).toEqual(['s6', 'm3', 's7'])
    // The open session past the cut stays in view after the head, with the session it is under and that session's members.
    expect(ids(cutShelf(withMembers, members, 'm3').head)).toEqual(['s1', 'm1', 'm2', 's2', 's3', 's4', 's5', 's6', 'm3'])
    expect(ids(cutShelf(withMembers, members, 's7').rest)).toEqual(['s6', 'm3'])
    expect(ids(cutShelf(withMembers, members, 's2').rest)).toEqual(['s6', 'm3', 's7'])
  })

  it('steps through the cut rows only, the open session among them, until the shelf is shown whole', () => {
    const workspaces: WorkspaceInfo[] = [{ id: 'site', name: 'site', path: '/code/site' }]
    const tasks = [...rows(7).map(item => ({ ...item, cwd: '/code/site' })), task('chat', at(1))]
    const listed = (extra: Partial<Parameters<typeof listedSessions>[2]> = {}) =>
      ids(listedSessions(tasks, workspaces, { filter: 'all', search: '', folded: new Set(), projectTree: true, ...extra }))
    expect(listed()).toEqual(['s1', 's2', 's3', 's4', 's5', 'chat'])
    expect(listed({ selectedId: 's7' })).toEqual(['s1', 's2', 's3', 's4', 's5', 's7', 'chat'])
    expect(listed({ folded: new Set([shelfMoreKey('project:site')]) })).toEqual(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 'chat'])
    // One merged list is never cut; the archive and a phone's list are not either.
    expect(listed({ layout: 'merged' })).toHaveLength(8)
    expect(listed({ layout: 'computer' })).toEqual(['s1', 's2', 's3', 's4', 's5'])
    expect(listed({ projectTree: false })).toHaveLength(8)
    const archived = tasks.map(item => ({ ...item, archived: true }))
    expect(listedSessions(archived, workspaces, { filter: 'archived', search: '', folded: new Set(), projectTree: true })).toHaveLength(8)
  })
})

describe('folded shelves', () => {
  it('reads back what was stored and ignores what it cannot read', () => {
    const stored = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    })
    try {
      expect([...readFolded('latch.test.folded')]).toEqual([])
      writeFolded('latch.test.folded', new Set(['project:a']))
      expect([...readFolded('latch.test.folded')]).toEqual(['project:a'])
      stored.set('latch.test.folded', '{not json')
      expect([...readFolded('latch.test.folded')]).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('per-device unread markers', () => {
  it('treats history before the first visit as read, and later updates as unread until opened', () => {
    let seen = emptySeen(at(23, 10))
    const before = task('a', at(23, 9))
    const after = task('b', at(23, 11))
    expect(isUnread(before, seen)).toBe(false)
    expect(isUnread(after, seen)).toBe(true)
    seen = markSeen(seen, 'b', after.updatedAt)
    expect(isUnread(after, seen)).toBe(false)
    expect(isUnread({ ...after, updatedAt: at(23, 12).toISOString() }, seen)).toBe(true)
  })

  it('never moves a marker backwards and returns the same state when nothing changes', () => {
    const seen = markSeen(emptySeen(at(1)), 'a', at(23, 12).toISOString())
    expect(markSeen(seen, 'a', at(23, 11).toISOString())).toBe(seen)
    expect(markSeen(seen, 'a', at(23, 12).toISOString())).toBe(seen)
  })

  it('prunes markers of sessions the Host no longer lists', () => {
    const seen = markSeen(markSeen(emptySeen(at(1)), 'a', at(2).toISOString()), 'gone', at(2).toISOString())
    expect(Object.keys(pruneSeen(seen, [task('a', at(2))]).seen)).toEqual(['a'])
    const kept = pruneSeen(seen, [task('a', at(2)), task('gone', at(2))])
    expect(kept).toBe(seen)
  })
})

describe('manual unread markers', () => {
  it('keeps manual unread on this device until opened, survives serialization, and prunes deleted sessions', () => {
    const row = task('manual', at(2)),
      empty = emptySeen(at(5))
    const marked = markUnread(empty, row.id)
    expect(isUnread(row, marked)).toBe(true)
    expect(isUnread(row, JSON.parse(JSON.stringify(marked)))).toBe(true)
    expect(isUnread(row, markSeen(marked, row.id, row.updatedAt))).toBe(false)
    expect(pruneSeen(marked, []).unread).toEqual({})
  })
})

describe('status changes at most once a second', () => {
  it('holds what is shown only while the last change is under the gap old', () => {
    expect(steadyHold(0, 5000, 1000)).toBe(0)
    expect(steadyHold(5000, 5000, 1000)).toBe(1000)
    expect(steadyHold(5000, 5600, 1000)).toBe(400)
    expect(steadyHold(5000, 6000, 1000)).toBe(0)
  })
})
