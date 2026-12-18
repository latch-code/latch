// 额度与用量 (`src/usage/`): one limit window everywhere, the composer's chip for the tightest window, and a budget
// read as the same kind of window.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { leadingQuotaWindow, type BudgetProgress, type HarnessInfo, type HarnessQuota } from '@latch-code/protocol'
import { LimitWindow } from '../src/usage/LimitWindow.tsx'
import { setLocale } from '../src/core/i18n.ts'
import { QuotaSkyline } from '../src/usage/QuotaSkyline.tsx'
import { HarnessLimitChip } from '../src/usage/UsageChip.tsx'
import { NoLimits, RecentUse } from '../src/usage/UsageSurface.tsx'
import {
  briefResetWords,
  budgetLimit,
  chipWords,
  harnessLimits,
  markParts,
  resetWords,
  usedWords,
  type LimitView,
} from '../src/usage/limits.ts'
import { unpricedShare } from '../src/usage/usage.ts'

const NOW = Date.parse('2026-11-15T03:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const at = (ms: number) => new Date(NOW + ms).toISOString()
const observedAt = at(0)

const ok: HarnessQuota = {
  windows: [
    { kind: 'five-hour', usedPercent: 12, resetsAt: at(2 * HOUR + 5 * MINUTE) },
    { kind: 'weekly', usedPercent: 68, resetsAt: at(143 * HOUR) },
  ],
  plan: 'plus',
  account: 'n•••@f•••.com',
  state: 'ok',
  observedAt,
}
const text = (markup: string) =>
  markup
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
const window = (view: LimitView) => renderToStaticMarkup(createElement(LimitWindow, { view }))

describe('when a window resets, in words', () => {
  it('uses two units at most, down to the minute', () => {
    expect(resetWords(at(143 * HOUR), NOW)).toBe('5 天 23 小时后重置')
    expect(resetWords(at(48 * HOUR), NOW)).toBe('2 天后重置')
    expect(resetWords(at(2 * HOUR + 5 * MINUTE), NOW)).toBe('2 小时 5 分钟后重置')
    expect(resetWords(at(12 * MINUTE + 30_000), NOW)).toBe('12 分钟后重置')
    expect(resetWords(at(20_000), NOW)).toBe('即将重置')
    expect(resetWords(at(143 * HOUR), NOW, true)).toBe('5 天后重置')
    expect(resetWords(undefined, NOW)).toBeUndefined()
    expect(resetWords('soon', NOW)).toBeUndefined()
    expect(briefResetWords(at(143 * HOUR), NOW)).toBe('5天23时')
    expect(briefResetWords(at(143 * HOUR), NOW, true)).toBe('5天')
    expect(briefResetWords(at(2 * HOUR + 5 * MINUTE), NOW)).toBe('2时5分')
    expect(briefResetWords(at(2 * HOUR + 5 * MINUTE), NOW, true)).toBe('2时')
    expect(briefResetWords(at(12 * MINUTE), NOW)).toBe('12分')
    expect(briefResetWords(at(20_000), NOW)).toBe('即将')
    expect(briefResetWords(undefined, NOW)).toBeUndefined()
  })
})

describe('vertical meter skyline', () => {
  it('draws vertical tubes with an 80% threshold, model group tags, balance chips and honest status-only indicators', () => {
    const mkHarness = (id: string, label: string, quota: HarnessQuota) =>
      ({ id, capabilities: { display: { label }, models: { owner: 'harness', quota: true } }, quota }) as HarnessInfo
    const codex = mkHarness('codex', 'Codex', {
      ...ok,
      windows: [
        { kind: 'weekly', usedPercent: 100, resetsAt: at(143 * HOUR) },
        { kind: 'five-hour', usedPercent: 86, resetsAt: at(2 * HOUR + 5 * MINUTE) },
      ],
      state: 'limited',
    })
    const claude = mkHarness('claude-agent', 'Claude Agent', {
      windows: [{ kind: 'five-hour', state: 'near', resetsAt: at(2 * HOUR) }],
      state: 'near',
      observedAt,
    })
    const agy = mkHarness('antigravity', 'Antigravity', {
      windows: [
        { kind: 'weekly', group: 'gemini', usedPercent: 9, resetsAt: at(144 * HOUR) },
        { kind: 'weekly', group: 'claude-gpt', usedPercent: 41, resetsAt: at(144 * HOUR) },
      ],
      state: 'ok',
      observedAt,
    })
    const dsh = mkHarness('dsh', 'DeepSeek', { windows: [], balanceCents: 4280, currency: 'CNY', state: 'ok', observedAt })

    const markup = renderToStaticMarkup(
      createElement(QuotaSkyline, {
        items: [
          { harness: codex, limits: harnessLimits(codex.quota, NOW)! },
          { harness: claude, limits: harnessLimits(claude.quota, NOW)! },
          { harness: agy, limits: harnessLimits(agy.quota, NOW)! },
        ],
        balances: [{ harness: dsh, limits: harnessLimits(dsh.quota, NOW)! }],
        selectedId: 'codex',
        onSelect: () => {},
        phone: false,
      }),
    )
    expect(markup).toContain('共 3 个订阅 Harness')
    expect(markup).toContain('1 已用尽')
    expect(markup).toContain('1 将用尽')
    expect(markup).toContain('1 充裕')
    expect(markup).toContain('DeepSeek')
    expect(markup).toContain('余额 ¥42.80')
    expect(markup).toContain('80%')
    expect(markup).toContain('data-count="twin"')
    expect(markup).toContain('Gem')
    expect(markup).toContain('C·G')
    // A window without a figure draws an honest non-numeric status indicator and never adds role="meter".
    expect(markup).toContain('data-words=""')
    expect(markup).toContain('将用尽')
    expect(markup).not.toContain('role="meter"')
  })
})

describe('one limit window', () => {
  it('says 「已用 N%」 with the name, a continuous bar and the reset time, in ink below 80%', () => {
    const markup = window({ key: 'w', name: '每周', state: 'ok', percent: 68, reset: '5 天 23 小时后重置' })
    expect(text(markup)).toBe('每周 5 天 23 小时后重置 已用 68%')
    expect(markup).toContain('data-state="ok"')
    expect(markup).toContain('role="meter"')
    expect(markup).toContain('aria-valuetext="已用 68%"')
    expect(markup).toContain('--used:68%')
  })

  it('is amber from 80% and red at the limit, on the bar and the figure together', () => {
    for (const [percent, state] of [
      [86, 'near'],
      [100, 'limited'],
    ] as const) {
      const markup = window({ key: 'w', name: '5 小时', state, percent })
      // One state on the window colours the figure; the same state on the bar colours its fill.
      expect(markup.match(new RegExp(`data-state="${state}"`, 'gu'))).toHaveLength(2)
      expect(text(markup)).toBe(`5 小时 已用 ${percent}%`)
    }
  })

  it('says the state and reset time in one line where the source gave no figure, with no bar to read', () => {
    const markup = window({ key: 'w', name: '5 小时', state: 'near', status: '将用尽', reset: '2 小时后重置' })
    expect(text(markup)).toBe('5 小时 2 小时后重置 将用尽')
    expect(markup).toContain('data-words=""')
    expect(markup).not.toContain('role="meter"')
    expect(markup).not.toContain('%')
  })

  it('shows no moving reset time for a window that has not started', () => {
    const idle = (windows: HarnessQuota['windows']): HarnessQuota => ({ windows, state: 'ok', observedAt })
    const fresh = harnessLimits(
      idle([
        { kind: 'five-hour', usedPercent: 0, resetsAt: at(5 * HOUR - 20_000) },
        { kind: 'weekly', usedPercent: 0, resetsAt: at(7 * 24 * HOUR + 40_000) },
        { kind: 'rolling', usedPercent: 0, windowMinutes: 1440, resetsAt: at(24 * HOUR) },
      ]),
      NOW,
    )!
    expect(fresh.windows.map(item => item.reset)).toEqual([undefined, undefined, undefined])
    expect(text(window(fresh.windows[1]!))).toBe('每周 本周期尚未开始 已用 0%')
    const started = harnessLimits(
      idle([
        { kind: 'five-hour', usedPercent: 0, resetsAt: at(3 * HOUR + 16 * MINUTE) },
        { kind: 'weekly', usedPercent: 1, resetsAt: at(7 * 24 * HOUR) },
        { kind: 'billing-period', usedPercent: 0, resetsAt: at(30 * 24 * HOUR) },
      ]),
      NOW,
    )!
    expect(started.windows.map(item => item.reset)).toEqual(['3 小时 16 分钟后重置', '7 天后重置', '30 天后重置'])
  })

  it('keeps the reset separate from pass expiry as a zero-usage report ages', () => {
    const quota: HarnessQuota = {
      windows: [
        { kind: 'weekly', usedPercent: 0, resetsAt: at(168 * HOUR) },
        { kind: 'five-hour', usedPercent: 0, resetsAt: at(3 * HOUR) },
        { kind: 'rolling', usedPercent: 0 },
      ],
      resetCredits: { availableCount: 1, expiresAt: at(12 * 24 * HOUR) },
      state: 'ok',
      observedAt,
    }
    const limits = harnessLimits(quota, NOW + 2 * MINUTE)!
    expect(limits.windows[0]?.reset).toBeUndefined()
    expect(text(window(limits.windows[0]!))).toBe('每周 本周期尚未开始 已用 0%')
    expect(limits.windows[1]).toMatchObject({ reset: '2 小时 58 分钟后重置', resetsAt: at(3 * HOUR) })
    expect(text(window(limits.windows[2]!))).toBe('额度 未提供重置时间 已用 0%')
    expect(limits.resetPasses?.expires).toBe('11 天后到期')
  })

  it('never reads 100 before the limit', () => {
    expect(harnessLimits({ ...ok, windows: [{ kind: 'weekly', usedPercent: 99.6 }] }, NOW)?.tightest?.percent).toBe(99)
  })
})

describe('the tightest window, which the composer stands for', () => {
  it('is the one the protocol leads with: the worst state, then the fullest', () => {
    const cases: HarnessQuota[] = [
      ok,
      { ...ok, windows: [{ ...ok.windows[0]!, usedPercent: 86 }, ok.windows[1]!], state: 'near' },
      {
        ...ok,
        windows: [
          { kind: 'five-hour', state: 'near' },
          { kind: 'weekly', usedPercent: 70 },
        ],
        state: 'near',
      },
      { ...ok, windows: [ok.windows[0]!, { ...ok.windows[1]!, usedPercent: 100 }], state: 'limited' },
    ]
    for (const quota of cases) {
      const lead = leadingQuotaWindow(quota.windows)!
      expect(harnessLimits(quota, NOW)!.tightest?.key).toBe(`:${lead.kind}:`)
    }
  })

  it('names both windows compactly by name and number, never a bare percent, each in its own state', () => {
    expect(chipWords(harnessLimits(ok, NOW)!)).toBe('5 小时 12% · 周 68%')
    const near: HarnessQuota = { ...ok, windows: [{ ...ok.windows[0]!, usedPercent: 86.4 }, ok.windows[1]!], state: 'near' }
    expect(markParts(harnessLimits(near, NOW)!).map(part => [part.text, part.state])).toEqual([
      ['5 小时 86%', 'near'],
      ['周 68%', 'ok'],
    ])
    // Only one window reported: only that one.
    expect(chipWords(harnessLimits({ ...ok, windows: [ok.windows[1]!] }, NOW)!)).toBe('周 68%')
    setLocale('en')
    try {
      expect(chipWords(harnessLimits(ok, NOW)!)).toBe('5h 12% · wk 68%')
    } finally {
      setLocale('zh-CN')
    }
  })

  it('always names the tightest window: a model’s own weekly window at its limit replaces the calm general one', () => {
    const claude: HarnessQuota = {
      windows: [
        { kind: 'five-hour', usedPercent: 20, resetsAt: at(2 * HOUR) },
        { kind: 'weekly', usedPercent: 30, resetsAt: at(100 * HOUR) },
        { kind: 'weekly-opus', usedPercent: 100, resetsAt: at(100 * HOUR) },
      ],
      state: 'limited',
      observedAt,
    }
    expect(chipWords(harnessLimits(claude, NOW)!)).toBe('5 小时 20% · 周 Opus 100%')
    // Windows of another model group are not mixed in: without a model, the tightest one's group; with a model, its own group.
    const grouped: HarnessQuota = {
      windows: [
        { kind: 'five-hour', group: 'gemini', usedPercent: 27, resetsAt: at(3 * HOUR) },
        { kind: 'weekly', group: 'gemini', usedPercent: 7, resetsAt: at(166 * HOUR) },
        { kind: 'five-hour', group: 'claude-gpt', usedPercent: 0, resetsAt: at(5 * HOUR) },
        { kind: 'weekly', group: 'claude-gpt', usedPercent: 50, resetsAt: at(150 * HOUR) },
      ],
      state: 'ok',
      observedAt,
    }
    expect(chipWords(harnessLimits(grouped, NOW)!)).toBe('5 小时 0% · 周 50%')
    expect(chipWords(harnessLimits(grouped, NOW, 'Gemini 4 Carbon')!)).toBe('5 小时 27% · 周 7%')
    expect(chipWords(harnessLimits(grouped, NOW, 'claude-sonnet-4-6')!)).toBe('5 小时 0% · 周 50%')
    // Another group's exhausted window does not mark a calm selected group as an account-wide exhaustion.
    const oneGroupExhausted: HarnessQuota = {
      windows: [
        { kind: 'five-hour', group: 'gemini', usedPercent: 27, resetsAt: at(3 * HOUR) },
        { kind: 'weekly', group: 'claude-gpt', usedPercent: 100, resetsAt: at(150 * HOUR) },
      ],
      state: 'limited',
      observedAt,
    }
    expect(harnessLimits(oneGroupExhausted, NOW, 'gemini-4-carbon')).toMatchObject({ state: 'ok', account: false })
    expect(chipWords(harnessLimits(oneGroupExhausted, NOW, 'gemini-4-carbon')!)).toBe('5 小时 27%')
    expect(harnessLimits(oneGroupExhausted, NOW, 'gpt-5')).toMatchObject({ state: 'limited', account: false })
    // Per-family weekly windows apply only to their own model family once the model is known.
    expect(chipWords(harnessLimits(claude, NOW, 'claude-sonnet-4-6')!)).toBe('5 小时 20% · 周 30%')
    expect(chipWords(harnessLimits(claude, NOW, 'claude-opus-4-6')!)).toBe('5 小时 20% · 周 Opus 100%')
    const liveNow = Date.now()
    const liveGrouped: HarnessQuota = {
      ...grouped,
      observedAt: new Date(liveNow).toISOString(),
      windows: [
        { kind: 'five-hour', group: 'gemini', usedPercent: 27, resetsAt: new Date(liveNow + 3 * HOUR).toISOString() },
        { kind: 'weekly', group: 'gemini', usedPercent: 7, resetsAt: new Date(liveNow + 166 * HOUR).toISOString() },
        { kind: 'five-hour', group: 'claude-gpt', usedPercent: 0, resetsAt: new Date(liveNow + 5 * HOUR).toISOString() },
        { kind: 'weekly', group: 'claude-gpt', usedPercent: 50, resetsAt: new Date(liveNow + 150 * HOUR).toISOString() },
      ],
    }
    const chipHtml = renderToStaticMarkup(
      createElement(HarnessLimitChip, {
        harness: {
          id: 'antigravity',
          capabilities: { display: { label: 'Antigravity' }, models: { quota: true } },
          quota: liveGrouped,
        } as never,
        model: 'Gemini 4 Carbon',
      }),
    )
    expect(chipHtml).toContain('5 小时 27%')
    expect(chipHtml).toContain('周 7%')
    expect(chipHtml).toContain('Gemini 模型 · 5 小时 已用 27%')
  })

  it('says it is the limit when the Harness gave a warning without a figure, or the account is at one no window shows', () => {
    const warning: HarnessQuota = { windows: [{ kind: 'five-hour', state: 'near', resetsAt: at(2 * HOUR) }], state: 'near', observedAt }
    expect(chipWords(harnessLimits(warning, NOW)!)).toBe('5 小时 将用尽')
    const refused: HarnessQuota = { windows: [{ kind: 'weekly-opus', state: 'limited' }], state: 'limited', observedAt }
    expect(chipWords(harnessLimits(refused, NOW)!)).toBe('周 Opus 已用尽')
    expect(chipWords(harnessLimits({ ...ok, state: 'limited' }, NOW)!)).toBe('额度已用尽')
  })

  it('draws nothing for a Harness that said nothing, or whose windows have all reset', () => {
    expect(harnessLimits(undefined, NOW)).toBeUndefined()
    expect(harnessLimits(ok, NOW + 200 * HOUR)).toBeUndefined()
    const harness = { id: 'codex', capabilities: { display: { label: 'Codex' }, models: {} } } as never
    expect(renderToStaticMarkup(createElement(HarnessLimitChip, { harness }))).toBe('')
  })

  it('drops a window once it has reset and judges by the ones left', () => {
    const near: HarnessQuota = { ...ok, windows: [{ ...ok.windows[0]!, usedPercent: 95 }, ok.windows[1]!], state: 'near' }
    expect(harnessLimits(near, NOW + 3 * HOUR)).toMatchObject({ state: 'ok', tightest: { name: '每周', percent: 68 } })
  })
})

describe('what a Harness reports beside its windows', () => {
  it('names model groups in Latch’s words and lists plan, masked account and a balance above zero', () => {
    const grouped: HarnessQuota = {
      windows: [
        { kind: 'five-hour', group: 'gemini', usedPercent: 10, resetsAt: at(2 * HOUR) },
        { kind: 'five-hour', group: 'claude-gpt', usedPercent: 85, resetsAt: at(3 * HOUR) },
      ],
      state: 'near',
      observedAt,
    }
    expect(harnessLimits(grouped, NOW)!.windows.map(item => item.group)).toEqual(['Gemini 模型', 'Claude 与 GPT 模型'])
    expect(harnessLimits({ ...ok, balanceCents: 1234 }, NOW)).toMatchObject({
      facts: ['Plus', 'n•••@f•••.com', '余额 $12.34'],
      who: 'n•••@f•••.com',
    })
    expect(harnessLimits({ ...ok, plan: 'supergrok', balanceCents: 0 }, NOW)!.facts).toEqual(['SuperGrok', 'n•••@f•••.com'])
  })

  it('shows a balance reported alone in its currency, and the composer says nothing until the account cannot be used', () => {
    const balance: HarnessQuota = { windows: [], balanceCents: 11_000, currency: 'CNY', state: 'ok', observedAt }
    expect(harnessLimits(balance, NOW)).toMatchObject({ windows: [], account: false, facts: ['余额 ¥110.00'] })
    expect(harnessLimits(balance, NOW)).not.toHaveProperty('tightest')
    expect(harnessLimits({ ...balance, balanceCents: 0 }, NOW)!.facts).toEqual(['余额 ¥0.00'])
    // Still there a day later: a balance has no reset.
    expect(harnessLimits(balance, NOW + 24 * HOUR)).toBeDefined()
    const chip = (quota: HarnessQuota) =>
      renderToStaticMarkup(
        createElement(HarnessLimitChip, {
          harness: { id: 'dsh', capabilities: { display: { label: 'DeepSeek Harness' }, models: {} }, quota } as never,
        }),
      )
    expect(chip(balance)).toBe('')
    const spent = { ...balance, balanceCents: 0, state: 'limited' as const }
    expect(harnessLimits(spent, NOW)).toMatchObject({ account: true })
    expect(chip(spent)).toContain('额度已用尽')
  })
})

describe('a monthly budget', () => {
  const budget = (used: number, state?: BudgetProgress['state']): BudgetProgress => ({
    scope: 'service',
    id: 'p',
    unit: 'tokens',
    limit: 100,
    used,
    ...(state ? { state } : {}),
  })

  it('is a limit window with the same word, amber from 80%, red when used up, resetting with the month', () => {
    expect(budgetLimit(budget(42), '主服务', '2026-11')).toEqual({
      key: 'service:p',
      name: '主服务',
      state: 'ok',
      percent: 42,
      reset: '12 月 1 日重置',
    })
    expect(budgetLimit(budget(85, 'near'), '主服务', '2026-12')).toMatchObject({ state: 'near', percent: 85, reset: '1 月 1 日重置' })
    expect(budgetLimit(budget(130, 'over'), '主服务', '2026-11')).toMatchObject({ state: 'limited', percent: 100 })
    expect(usedWords(budgetLimit(budget(42), '本月预算', '2026-11'))).toBe('已用 42%')
  })
})

describe('the estimate', () => {
  it('says what share of the measured requests has no known cost', () => {
    const row = (measured: number, uncosted: number) =>
      ({ requests: measured, failed: 0, fallbacks: 0, measured, uncosted, cost: [], partial: {} }) as never
    expect(unpricedShare([row(3, 1), row(1, 0)])).toBe(25)
    expect(unpricedShare([row(2, 0)])).toBe(0)
    expect(unpricedShare([])).toBe(0)
  })
})

describe('a Harness with no figure in 额度', () => {
  const harness = (quotaRead?: HarnessInfo['quotaRead'], offer = false) =>
    ({
      id: 'codex',
      capabilities: { display: { label: 'Codex' }, models: { quota: true } },
      ...(quotaRead ? { quotaRead } : {}),
      ...(offer ? { offer: { presetId: 'codex' } } : {}),
    }) as HarnessInfo
  const row = (quotaRead: HarnessInfo['quotaRead'], { asks = true, reading = false, offer = false } = {}) =>
    renderToStaticMarkup(createElement(NoLimits, { harness: harness(quotaRead, offer), asks, reading }))

  it('shows a quiet reading mark while the Host reads or this view waits on a read it asked for', () => {
    for (const markup of [row({ running: true }), row(undefined, { reading: true })]) {
      expect(markup).toContain('正在读取额度')
      expect(text(markup)).toBe('')
    }
  })

  it('says why there is none in a word, with 重试 only where the device may ask', () => {
    expect(text(row({ failed: { at: observedAt, reason: 'login' } }))).toBe('未登录')
    expect(text(row({ failed: { at: observedAt, reason: 'no-key' } }))).toBe('无 API 密钥')
    expect(text(row({ failed: { at: observedAt, reason: 'failed' } }))).toBe('读取失败 · 重试')
    expect(text(row({ failed: { at: observedAt, reason: 'failed' } }, { asks: false }))).toBe('读取失败')
    // True before a turn and after one that reported nothing.
    expect(text(row({ afterTurn: true }))).toBe('只在对话中报告')
  })

  it('says what it ran through Latch in the last 7 days when its plan has no figure', () => {
    const recent = (totals: Parameters<typeof RecentUse>[0]['totals']) =>
      text(renderToStaticMarkup(createElement(RecentUse, { harness: harness({ afterTurn: true }), totals })))
    expect(
      recent({
        turns: 12,
        requests: 0,
        tokens: 1_250_000,
        inputTokens: 1_000_000,
        outputTokens: 250_000,
        cost: [{ currency: 'USD', micros: 4_100_000 }],
      }),
    ).toMatch(/^近 7 天 · 12 轮 · 1\.3M tokens · \$4\.1/u)
    // Turns that reported no tokens and no cost: only what is known.
    expect(recent({ turns: 3, requests: 0, inputTokens: 0, outputTokens: 0, cost: [] })).toBe('近 7 天 · 3 轮')
  })

  it('never spins on a row nothing reads: a preset not added, or a read nobody asked for', () => {
    expect(text(row(undefined, { offer: true }))).toBe('未添加')
    expect(text(row(undefined))).toBe('尚未报告额度')
    expect(text(row(undefined, { asks: false }))).toBe('尚未报告额度')
  })
})

it('localizes quota text and keeps a window without a reported figure free of meters', () => {
  setLocale('en')
  try {
    const limits = harnessLimits(ok, NOW)!
    expect(window(limits.windows[0]!)).toContain('aria-valuetext="12% used"')
    expect(resetWords(at(HOUR + MINUTE), NOW)).toBe('Resets in 1 hour 1 minute')
    const reported = harnessLimits({ ...ok, windows: [{ kind: 'five-hour', state: 'near' }] }, NOW)!
    expect(text(window(reported.windows[0]!))).toBe('5 hours Reset time unavailable Nearly reached')
    expect(window(reported.windows[0]!)).not.toContain('role="meter"')
  } finally {
    setLocale('zh-CN')
  }
})
