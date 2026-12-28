import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  projectSessionEligible,
  type AppSnapshot,
  type HarnessInfo,
  type HostCatalog,
  type SessionReview,
  type TaskSummary,
} from '@latch-code/protocol'
import { latchActionOf } from '../src/composer/latchActions.ts'
import { SessionReviewCard } from '../src/conversation/SessionReviewCard.tsx'
import {
  defaultReviewerFor,
  chooseDefaultReviewer,
  formatFindingsForDraft,
  hasActiveSessionReview,
  listReviewerOptions,
  parseReviewCommandArgument,
  stripReviewWireBlock,
} from '../src/conversation/sessionReviewModel.ts'
import { buildNotificationCenter, emptyNotificationLedger } from '../src/core/notificationCenter.ts'
import { sessionTargets } from '../src/handoffs/model.ts'
import { projectSessionCount } from '../src/projects.tsx'
import { filterSessions, inSpace } from '../src/sessions.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { snapshot } from './collaboration-snapshot.ts'

function makeHarness(id: string, label: string, owner: 'latch' | 'harness' = 'harness'): HarnessInfo {
  return {
    id,
    status: 'ready',
    level: owner === 'latch' ? 'L1' : 'L3',
    modes: ['agent'],
    capabilities: {
      display: { label, mark: id === 'claude' ? 'claude-agent' : 'codex' },
      models: { owner, wires: [] },
      tools: { fileMentions: true, mcp: false },
      permission: { enforcement: owner === 'latch' ? 'latch' : 'harness' },
    },
  } as unknown as HarnessInfo
}

const baseCatalog = (harnesses: HarnessInfo[]): HostCatalog =>
  ({
    promptTemplatesVersion: 1,
    features: { sessionReviews: true, fork: true },
    harnesses,
    providers: [
      {
        id: 'prov_1',
        name: 'Primary',
        kind: 'openai-compatible',
        models: ['model-a', 'model-b'],
        defaultModel: 'model-a',
      },
    ],
    uiPanels: [],
    skills: [],
    workspaces: [],
    defaults: { harnessId: harnesses[0]?.id ?? 'standard' },
    projectFolders: { max: 8 },
    unattendedMaxLevel: 'L1',
  }) as unknown as HostCatalog

const baseSnapshot = (
  dataScope: 'all' | 'files' | 'work' = 'all',
): Pick<AppSnapshot, 'demo' | 'device' | 'customAgents' | 'generalAgent'> => ({
  demo: false,
  device: {
    id: 'dev_1',
    name: 'Mac',
    status: 'active',
    scopes: ['view', 'run', 'admin'],
    dataScope,
    createdAt: '2026-12-17T00:00:00.000Z',
  } as AppSnapshot['device'],
  customAgents: [
    {
      id: 'agt_sec',
      name: '安全审查官',
      harnessId: 'claude',
      mode: 'agent',
      available: true,
      canAutomate: false,
      skillCount: 1,
      memoryCount: 0,
      sessionCount: 0,
      generalFacts: { sent: 0, total: 0 },
    } as NonNullable<AppSnapshot['customAgents']>[number],
    {
      id: 'agt_remote',
      name: '远端机器 Agent',
      harnessId: 'claude',
      mode: 'agent',
      workComputer: {
        hostId: 'host_2',
        agentId: 'agt_other',
        hostName: 'Studio',
      } as NonNullable<AppSnapshot['customAgents']>[number]['workComputer'],
      available: false,
      canAutomate: false,
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      generalFacts: { sent: 0, total: 0 },
    } as NonNullable<AppSnapshot['customAgents']>[number],
  ],
})

describe('session review selection and slash command model', () => {
  it('retains equivalent reviewer choices but refreshes the target, availability and access', () => {
    const source = { harnessId: 'codex' }
    const catalog = baseCatalog([makeHarness('codex', 'Codex'), makeHarness('claude', 'Claude Code'), makeHarness('pi', 'pi')])
    const first = listReviewerOptions(baseSnapshot(), catalog, source)
    expect(listReviewerOptions(baseSnapshot(), structuredClone(catalog), source, first)).toBe(first)
    expect(chooseDefaultReviewer(first, 'codex', 'pi')).toBe(first.find(choice => choice.id === 'pi'))
    expect(chooseDefaultReviewer(first, 'pi', 'codex')).toBe(first.find(choice => choice.id === 'codex'))
    const restricted = listReviewerOptions(baseSnapshot('files'), catalog, source, first)
    expect(restricted).not.toBe(first)
    expect(restricted.every(entry => entry.kind === 'harness')).toBe(true)
    const another = listReviewerOptions(baseSnapshot(), catalog, { harnessId: 'pi' }, first)
    expect(another).not.toBe(first)
    expect(another.find(choice => choice.sameHarness)?.id).toBe('pi')
    const hidden = baseSnapshot()
    for (const agent of hidden.customAgents ?? []) agent.available = false
    expect(listReviewerOptions(hidden, catalog, source, first).some(entry => entry.kind === 'agent')).toBe(false)
    const renamed = baseSnapshot()
    for (const agent of renamed.customAgents ?? []) agent.name = '新增审查人'
    expect(listReviewerOptions(renamed, catalog, source, first).find(entry => entry.kind === 'agent')?.name).toBe('新增审查人')
  })

  it('lists all ready Harnesses without plan-mode restriction plus local Personal Agents on full dataScope', () => {
    const codex = makeHarness('codex', 'Codex')
    const pi = makeHarness('pi', 'pi')
    const claude = makeHarness('claude', 'Claude Code')
    const standard = makeHarness('standard', 'Latch 内置', 'latch')
    const catalog = baseCatalog([codex, pi, claude, standard])

    const source = {
      harnessId: 'codex',
    } as TaskSummary

    const allOptions = listReviewerOptions(baseSnapshot('all'), catalog, source)
    expect(allOptions.map(o => [o.kind, o.id, Boolean(o.sameHarness)])).toEqual([
      ['harness', 'codex', true],
      ['harness', 'pi', false],
      ['harness', 'claude', false],
      ['harness', 'standard', false],
      ['agent', 'agt_sec', false],
    ])

    // Default reviewer picks a different ready Harness (`pi`, the first other ready Harness).
    expect(defaultReviewerFor(baseSnapshot('all'), catalog, source)?.id).toBe('pi')

    // On narrower `files` dataScope, private Personal Agents are omitted while all ready Harnesses remain available.
    const filesOptions = listReviewerOptions(baseSnapshot('files'), catalog, source)
    expect(filesOptions.some(o => o.kind === 'agent')).toBe(false)
    expect(filesOptions).toHaveLength(4)
  })

  it('falls back to fresh-context sameHarness or alternate model on built-in Harness when only one Harness is ready', () => {
    const codex = makeHarness('codex', 'Codex')
    const singleCatalog = baseCatalog([codex])
    const fallback = defaultReviewerFor(baseSnapshot('files'), singleCatalog, { harnessId: 'codex' } as TaskSummary)
    expect(fallback).toMatchObject({ id: 'codex', sameHarness: true })

    const standard = makeHarness('standard', 'Latch 内置', 'latch')
    const builtinCatalog = baseCatalog([standard])
    const altModelPick = defaultReviewerFor(baseSnapshot('files'), builtinCatalog, {
      harnessId: 'standard',
      providerId: 'prov_1',
      model: 'model-a',
    } as TaskSummary)
    expect(altModelPick?.sameHarness).toBeUndefined()
    expect(altModelPick?.request).toEqual({
      kind: 'harness',
      harnessId: 'standard',
      model: { providerId: 'prov_1', model: 'model-b' },
    })
  })

  it('parses /review slash arguments with optional @reviewer mentions while preserving unknown @tokens in focus', () => {
    expect(latchActionOf('/review')).toEqual({ name: 'review', argument: '' })
    expect(latchActionOf('/review @claude 重点检查事务回滚')).toEqual({
      name: 'review',
      argument: '@claude 重点检查事务回滚',
    })

    const options = listReviewerOptions(
      baseSnapshot('all'),
      baseCatalog([makeHarness('codex', 'Codex'), makeHarness('claude', 'Claude Code')]),
      { harnessId: 'codex' } as TaskSummary,
    )

    expect(parseReviewCommandArgument('', options)).toEqual({})
    expect(parseReviewCommandArgument('检查边界条件', options)).toEqual({ focus: '检查边界条件' })
    expect(parseReviewCommandArgument('@claude 检查边界条件', options)).toEqual({
      reviewer: { kind: 'harness', harnessId: 'claude' },
      focus: '检查边界条件',
    })
    expect(parseReviewCommandArgument('@"Claude Code"', options)).toEqual({
      reviewer: { kind: 'harness', harnessId: 'claude' },
    })
    expect(parseReviewCommandArgument('@安全审查官 核对权限', options)).toEqual({
      reviewer: { kind: 'agent', agentId: 'agt_sec' },
      focus: '核对权限',
    })
    expect(parseReviewCommandArgument('@deprecated 注解是否仍需保留', options)).toEqual({
      focus: '@deprecated 注解是否仍需保留',
    })
  })

  it('excludes ephemeral review child sessions from sidebar lists and attention counts', () => {
    const source: TaskSummary = {
      id: 's_main',
      harnessId: 'codex',
      title: '主会话',
      status: 'idle',
      updatedAt: '2026-12-17T01:00:00.000Z',
    }
    const reviewChild: TaskSummary = {
      id: 's_child',
      harnessId: 'claude',
      title: '审查 · 主会话',
      status: 'running',
      updatedAt: '2026-12-17T01:01:00.000Z',
      reviewOf: { reviewId: 'rev_1234567890123456789012', sourceSessionId: 's_main' },
      board: { group: 'attention' },
    }
    expect(inSpace([source, reviewChild], 'code').map(t => t.id)).toEqual(['s_main'])
    expect(filterSessions([source, reviewChild], 'all', '').map(t => t.id)).toEqual(['s_main'])
    const approvals = [
      { id: 'apr_child', sessionId: 's_child', toolName: 'run_command', reason: 'run', requestedAt: '2026-12-17T01:01:00.000Z' },
    ]
    expect(needsYouOf([], snapshot([source, reviewChild]))).toEqual([])
    expect(needsYouOf([], snapshot([source, reviewChild], { approvals }))).toEqual([])
    expect(projectSessionEligible(reviewChild, 'default')).toBe(false)
    expect(sessionTargets([source, reviewChild], source)).toEqual([])
    expect(
      projectSessionCount({ id: 'proj_1', name: 'Proj', path: '/tmp/p', folders: [{ id: 'default', path: '/tmp/p' }] }, [
        { ...source, workspaceId: 'proj_1' },
        { ...reviewChild, workspaceId: 'proj_1' },
      ]),
    ).toBe(1)

    // Approvals or notification items on a hidden `reviewOf` child session never surface in Notification Center.
    const center = buildNotificationCenter(
      {
        tasks: [source, { ...reviewChild, status: 'waiting-approval' }],
        approvals: [
          { id: 'apr_child', sessionId: 's_child', toolName: 'run_command', reason: 'run', requestedAt: '2026-12-17T01:01:00.000Z' },
        ],
        notifications: {
          sequence: 1,
          activeIds: ['apr:apr_child'],
          items: [
            {
              seq: 1,
              eventId: 'apr:apr_child',
              category: 'decision',
              kind: 'approval',
              at: '2026-12-17T01:01:00.000Z',
              active: true,
              sessionId: 's_child',
              targetId: 'apr_child',
              private: false,
            },
          ],
        },
      },
      { ledger: emptyNotificationLedger(), isSessionUnread: () => false },
    )
    expect(center.entries).toEqual([])
    expect(center.badgeCount).toBe(0)
    expect(
      hasActiveSessionReview(
        [
          {
            id: 'rev_1234567890123456789012',
            revision: 1,
            sourceSessionId: 's_main',
            turnMessageId: 'u1',
            scope: 'session',
            reviewer: { kind: 'harness', id: 'claude', harnessId: 'claude', name: 'Claude Code' },
            status: 'running',
            counts: { mustFix: 0, suggestion: 0, question: 0, total: 0 },
            createdAt: '2026-12-17T01:00:00.000Z',
            updatedAt: '2026-12-17T01:00:00.000Z',
          },
        ],
        's_main',
      ),
    ).toBe(true)
  })
})

describe('SessionReviewCard presentation invariants', () => {
  const sampleReview: SessionReview = {
    id: 'rev_1234567890123456789012',
    revision: 2,
    sourceSessionId: 's_main',
    turnMessageId: 'u1',
    upToMessageId: 'a1',
    scope: 'session',
    focus: '检查并发锁',
    reviewer: {
      kind: 'harness',
      id: 'claude',
      harnessId: 'claude',
      name: 'Claude Code',
      sameHarness: true,
    },
    reviewSessionId: 's_child',
    status: 'completed',
    counts: { mustFix: 1, suggestion: 1, question: 0, total: 2 },
    verdict: '发现一处并发锁遗漏与一处命名优化建议。',
    sourceChangedDuringReview: true,
    findings: [
      {
        id: 'rf_1',
        severity: 'must-fix',
        target: 'code',
        title: '并发写未加锁',
        detail: '建议在入口处串行化同键写入。',
        path: 'src/store.ts',
        line: 28,
        stale: true,
      },
      {
        id: 'rf_2',
        severity: 'suggestion',
        target: 'conclusion',
        quote: '无需任何额外同步',
        title: '结论过于绝对',
        detail: '建议补充单进程前提说明。',
      },
    ],
    createdAt: '2026-12-17T01:00:00.000Z',
    updatedAt: '2026-12-17T01:01:00.000Z',
    completedAt: '2026-12-17T01:01:00.000Z',
  }

  it('renders findings with checkboxes, stale badge, and at most 2 footer action buttons', () => {
    const html = renderToStaticMarkup(
      createElement(SessionReviewCard, {
        review: sampleReview,
        harnesses: [makeHarness('claude', 'Claude Code')],
        approvals: [],
        sourceAgentName: 'Codex',
        sourceActive: false,
        canRun: true,
        hasActiveReview: false,
        busy: false,
        phone: false,
        reviewerOptions: [],
        onStop() {},
        onApply() {},
        onReReview() {},
        onToast() {},
      }),
    )

    expect(html).toContain('Claude Code')
    expect(html).toContain('独立上下文')
    expect(html).toContain('1 项必改')
    expect(html).toContain('src/store.ts:28')
    expect(html).toContain('位置可能过期')
    expect(html).toContain('交给 Codex 处理')
    expect(html).toContain('再看一眼')

    const footerSlice = html.slice(html.indexOf('session-review-foot-actions'))
    const footerButtons = footerSlice.match(/<button\b/gu) ?? []
    expect(footerButtons.length).toBeLessThanOrEqual(2)

    const draft = formatFindingsForDraft(sampleReview, new Set(['rf_1']))
    expect(draft).toContain('src/store.ts:28')
    expect(draft).not.toContain('结论过于绝对')

    const cleaned = stripReviewWireBlock('结论核对完成。\n\n```latch-review\n{"findings":[]}\n```')
    expect(cleaned).toBe('结论核对完成。')
    expect(stripReviewWireBlock('流式输出中\n```latch-review\n{"findings":[')).toBe('流式输出中')
  })
})
