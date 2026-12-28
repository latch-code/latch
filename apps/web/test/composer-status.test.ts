import { createElement } from 'react'
import { testHarness } from '@latch-code/testkit'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TaskDetail, TaskSummary } from '@latch-code/protocol'
import { BranchSegment } from '../src/composer/ComposerStatus.tsx'
import { sessionTotals } from '../src/composer/sessionTotals.ts'
import { SessionFacts } from '../src/shell/SessionEnvironment.tsx'

const builtin = testHarness('latch', { kind: 'builtin', label: 'Latch 内置' })
const opencode = testHarness('opencode', { label: 'OpenCode' })
const codex = testHarness('codex', { label: 'Codex' })
const at = (minute: number) => new Date(Date.UTC(2026, 10, 11, 9, minute)).toISOString()
const summary = (extra: Partial<TaskSummary> = {}): TaskSummary =>
  ({ id: 's1', title: '修复', status: 'idle', updatedAt: at(9), harnessId: 'latch', cwd: '/work/latch', ...extra }) as TaskSummary
const detail = (extra: Partial<TaskDetail> = {}, owner = summary()): TaskDetail => ({
  summary: owner,
  messages: [
    { id: 'u1', role: 'user', text: '一', createdAt: at(1), turn: { endedAt: at(2), activeMs: 72_000, waitMs: 0 } },
    { id: 'a1', role: 'assistant', text: '好', completedAt: at(2) },
    { id: 'u2', role: 'user', text: '二', createdAt: at(3), turn: { endedAt: at(8), activeMs: 300_000, waitMs: 0 } },
    { id: 'a2', role: 'assistant', text: '好', completedAt: at(8) },
  ],
  approvals: [],
  liveText: '',
  cursor: 1,
  ...extra,
})
const usage = { inputTokens: 212_000, outputTokens: 9400 }

describe('where a session starts and what it used', () => {
  it('names the branch of the folder, or the start of a new worktree, whole in the tooltip', () => {
    const folder = renderToStaticMarkup(createElement(BranchSegment, { branch: 'feat/enroll-check' }))
    expect(folder).toContain('data-seg="branch"')
    expect(folder.replace(/<wbr\/>/gu, '')).toMatch(/role="tooltip"[^>]*><span>分支 feat\/enroll-check/u)
    const start = renderToStaticMarkup(createElement(BranchSegment, { branch: '检出 feature/x', base: true }))
    expect(start.replace(/<wbr\/>/gu, '')).toMatch(/role="tooltip"[^>]*><span>新工作树 · 检出 feature\/x/u)
  })

  it('has no totals for a first turn still running, and only what the Harness reported of the context', () => {
    const owner = summary({ status: 'running', harnessId: 'codex' })
    const running = detail({ messages: [{ id: 'u1', role: 'user', text: '一', createdAt: at(1) }] }, owner)
    expect(sessionTotals({ summary: owner, detail: running, harness: codex })).toEqual({ by: 'Codex' })
    const sizeless = sessionTotals({
      summary: summary(),
      detail: detail({ usageReport: { contextUsed: 74_210, at: at(8) } }),
      harness: codex,
    })
    expect(sizeless.context).toEqual({ used: 74_210 })
  })

  it('reads the same totals as the title row’s popover', () => {
    const owner = summary({ usage, harnessId: 'opencode' })
    const report = { contextUsed: 41_000, contextSize: 256_000, cost: { amount: 0.21, currency: 'USD' }, at: at(8) }
    const open = detail({ usageReport: report }, owner)
    const popover = renderToStaticMarkup(
      createElement(SessionFacts, { summary: owner, detail: open, harness: opencode, gate: { kind: 'open' } }),
    )
    const totals = sessionTotals({ summary: owner, detail: open, harness: opencode })
    expect(popover).toContain(`${totals.cost!.text} · 由 OpenCode 报告，不是账单`)
    expect(popover).toContain(totals.time!.text)
    // Another session's detail is never read as this one's.
    expect(sessionTotals({ summary: summary({ id: 'other', usage }), detail: open, harness: opencode })).not.toHaveProperty('cost')
  })

  it.each([
    [0, '轮数', '1 轮'],
    [999, '轮数', '1 轮'],
    [1000, '用时', '1 秒 · 1 轮'],
  ])('labels the session facts for a settled turn with %i ms of work', (activeMs, label, value) => {
    const owner = summary()
    const open = detail(
      { messages: [{ id: 'u1', role: 'user', text: '一', createdAt: at(1), turn: { endedAt: at(2), activeMs, waitMs: 0 } }] },
      owner,
    )
    const popover = renderToStaticMarkup(
      createElement(SessionFacts, { summary: owner, detail: open, harness: builtin, gate: { kind: 'open' } }),
    )
    expect(popover).toContain(`<span class="crumb-label">${label}</span><div class="crumb-value">${value}</div>`)
  })
})
