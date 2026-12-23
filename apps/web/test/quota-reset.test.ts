import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HarnessQuota } from '@latch-code/protocol'
import { hostApi, pageApi as api } from '../src/core/api.ts'
import { setLocale } from '../src/core/i18n.ts'
import { quotaNeedsRefresh } from '../src/usage/UsageChip.tsx'
import { exhaustedNoticeWords, expiryWords, harnessLimits, passWords } from '../src/usage/limits.ts'
import {
  abandonQuotaReset,
  armQuotaReset,
  bindQuotaResetAuthority,
  cancelQuotaReset,
  forgetQuotaResets,
  getQuotaResetState,
  submitQuotaReset,
} from '../src/usage/surface.ts'

const NOW = Date.parse('2026-11-15T03:00:00.000Z')
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const at = (ms: number) => new Date(NOW + ms).toISOString()

let authoritySeq = 0

beforeEach(() => {
  setLocale('zh-CN')
  bindQuotaResetAuthority(api, `test-authority:${++authoritySeq}`)
})

afterEach(() => {
  setLocale('zh-CN')
  forgetQuotaResets()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('reset-pass limit helpers', () => {
  it('computes hasUsage, resetPasses, passWords, and exhaustedNoticeWords accurately', () => {
    const idle: HarnessQuota = {
      windows: [
        { kind: 'five-hour', usedPercent: 0, resetsAt: at(5 * HOUR) },
        { kind: 'weekly', usedPercent: 0, resetsAt: at(168 * HOUR) },
      ],
      resetCredits: { availableCount: 2, expiresAt: at(72 * HOUR) },
      state: 'ok',
      observedAt: at(0),
    }
    const idleLimits = harnessLimits(idle, NOW)!
    expect(idleLimits.hasUsage).toBe(false)
    expect(idleLimits.resetPasses).toEqual({ availableCount: 2, expires: '3 天后到期' })
    expect(passWords(idleLimits.resetPasses!)).toBe('可用重置卡 2 张 · 3 天后到期')

    const partial: HarnessQuota = {
      ...idle,
      windows: [
        { kind: 'five-hour', usedPercent: 12, resetsAt: at(2 * HOUR) },
        { kind: 'weekly', usedPercent: 0, resetsAt: at(168 * HOUR) },
      ],
      resetCredits: { availableCount: 2, expiresAt: at(2 * HOUR + 15 * MINUTE) },
    }
    const partialLimits = harnessLimits(partial, NOW)!
    expect(partialLimits.hasUsage).toBe(true)
    expect(partialLimits.resetPasses).toEqual({ availableCount: 2, expires: '2 小时后到期' })
    expect(expiryWords(at(20_000), NOW)).toBe('即将到期')

    const exhausted: HarnessQuota = {
      windows: [
        { kind: 'five-hour', usedPercent: 100, resetsAt: at(2 * HOUR + 29 * MINUTE + 30_000) },
        { kind: 'weekly', usedPercent: 68, resetsAt: at(143 * HOUR) },
      ],
      resetCredits: { availableCount: 2, expiresAt: at(72 * HOUR) },
      state: 'limited',
      observedAt: at(0),
    }
    const exhaustedLimits = harnessLimits(exhausted, NOW)!
    expect(exhaustedLimits.hasUsage).toBe(true)
    expect(exhaustedNoticeWords('Codex', exhaustedLimits)).toBe('Codex 5 小时额度已用尽 · 2 小时 29 分钟后重置 · 可用重置卡 2 张')

    // Account-level limit without a numeric window reached falls back to account headline.
    const accountLimited: HarnessQuota = {
      windows: [{ kind: 'five-hour', usedPercent: 40, resetsAt: at(2 * HOUR) }],
      resetCredits: { availableCount: 1 },
      state: 'limited',
      observedAt: at(0),
    }
    const accountLimits = harnessLimits(accountLimited, NOW)!
    expect(accountLimits.account).toBe(true)
    expect(accountLimits.hasUsage).toBe(true)
    expect(exhaustedNoticeWords('Codex', accountLimits)).toBe('Codex 额度已用尽 · 可用重置卡 1 张')

    // Zero available passes hides expiry even if an older timestamp was carried.
    const emptyPassLimits = harnessLimits({ ...idle, resetCredits: { availableCount: 0, expiresAt: at(72 * HOUR) } }, NOW)!
    expect(emptyPassLimits.resetPasses).toEqual({ availableCount: 0 })
    expect(passWords(emptyPassLimits.resetPasses!)).toBe('可用重置卡 0 张')

    // Single expired pass drops to 0 available; multi-pass expiry drops only its expiry.
    expect(harnessLimits({ ...idle, resetCredits: { availableCount: 1, expiresAt: at(-1) } }, NOW)?.resetPasses).toEqual({
      availableCount: 0,
    })
    expect(harnessLimits({ ...idle, resetCredits: { availableCount: 3, expiresAt: at(0) } }, NOW)?.resetPasses).toEqual({
      availableCount: 3,
    })

    setLocale('en')
    const enLimits = harnessLimits(exhausted, NOW)!
    expect(passWords(enLimits.resetPasses!)).toBe('2 reset passes available · Expires in 3 days')
    expect(exhaustedNoticeWords('Codex', enLimits)).toBe(
      'Codex 5 hours limit reached · Resets in 2 hours 29 minutes · 2 reset passes available',
    )
  })

  it('marks quota needing refresh once resetCredits.expiresAt has passed', () => {
    const fresh: HarnessQuota = {
      windows: [{ kind: 'five-hour', usedPercent: 25, resetsAt: at(3 * HOUR) }],
      resetCredits: { availableCount: 1, expiresAt: at(10 * MINUTE) },
      state: 'ok',
      observedAt: at(0),
    }
    expect(quotaNeedsRefresh(fresh, NOW + MINUTE)).toBe(false)
    expect(quotaNeedsRefresh(fresh, NOW + 10 * MINUTE)).toBe(true)
    expect(quotaNeedsRefresh(fresh, NOW + 11 * MINUTE)).toBe(true)

    const noExpiry: HarnessQuota = {
      windows: [{ kind: 'five-hour', usedPercent: 25, resetsAt: at(3 * HOUR) }],
      resetCredits: { availableCount: 1 },
      state: 'ok',
      observedAt: at(0),
    }
    expect(quotaNeedsRefresh(noExpiry, NOW + MINUTE)).toBe(false)
  })
})

describe('quota reset controller state machine', () => {
  it('supports arm -> cancel -> submit -> done -> auto-idle via fake timers', async () => {
    vi.useFakeTimers()
    const fetcher = vi.fn<typeof fetch>()
    let resolvePost!: (res: Response) => void
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>(resolve => {
          resolvePost = resolve
        }),
    )
    vi.stubGlobal('fetch', fetcher)

    expect(getQuotaResetState(api, 'codex')).toEqual({ phase: 'idle' })
    armQuotaReset(api, 'codex')
    expect(getQuotaResetState(api, 'codex')).toEqual({ phase: 'confirm' })
    cancelQuotaReset(api, 'codex')
    expect(getQuotaResetState(api, 'codex')).toEqual({ phase: 'idle' })

    armQuotaReset(api, 'codex')
    const submitting = submitQuotaReset(api, 'codex')
    const inFlightState = getQuotaResetState(api, 'codex')
    expect(inFlightState.phase).toBe('submitting')
    expect(inFlightState.requestId).toMatch(/^[0-9a-f-]{36}$/u)

    expect(fetcher).toHaveBeenCalledTimes(1)
    const [url, init] = fetcher.mock.calls[0]!
    expect(url).toBe('/link/api/agents/codex/quota/reset')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(init?.body as string)).toEqual({ requestId: inFlightState.requestId })

    // Cancelling or re-arming during submission is ignored.
    cancelQuotaReset(api, 'codex')
    armQuotaReset(api, 'codex')
    abandonQuotaReset(api, 'codex')
    expect(getQuotaResetState(api, 'codex').phase).toBe('submitting')

    resolvePost(
      Response.json({
        requestId: inFlightState.requestId,
        harnessId: 'codex',
        state: 'done',
        outcome: 'reset',
        quota: {
          windows: [{ kind: 'five-hour', usedPercent: 0 }],
          resetCredits: { availableCount: 1 },
          state: 'ok',
          observedAt: at(0),
        },
      }),
    )
    await submitting

    expect(getQuotaResetState(api, 'codex')).toEqual({
      phase: 'done',
      outcome: 'reset',
      remaining: 1,
    })

    // Auto-returns to idle after DONE_HOLD_MS (3600ms).
    vi.advanceTimersByTime(3_599)
    expect(getQuotaResetState(api, 'codex').phase).toBe('done')
    vi.advanceTimersByTime(1)
    expect(getQuotaResetState(api, 'codex')).toEqual({ phase: 'idle' })
  })

  it('transitions 504 agent-timeout to unknown retaining requestId and settles via GET without POST when done', async () => {
    const fetcher = vi.fn<typeof fetch>()
    fetcher.mockResolvedValueOnce(Response.json({ error: 'agent-timeout', message: 'Harness 重置额度超时，请稍后重试' }, { status: 504 }))
    vi.stubGlobal('fetch', fetcher)

    await submitQuotaReset(api, 'codex')
    const unknownState = getQuotaResetState(api, 'codex')
    expect(unknownState.phase).toBe('unknown')
    expect(unknownState.requestId).toMatch(/^[0-9a-f-]{36}$/u)
    expect(unknownState.error).toBe('Harness 没有在时限内答复。')

    const originalRequestId = unknownState.requestId!
    // Arming or cancelling cannot clear an unknown receipt; only explicit abandon can.
    armQuotaReset(api, 'codex')
    cancelQuotaReset(api, 'codex')
    expect(getQuotaResetState(api, 'codex').phase).toBe('unknown')

    fetcher.mockResolvedValueOnce(
      Response.json({
        requestId: originalRequestId,
        harnessId: 'codex',
        state: 'done',
        outcome: 'reset',
        quota: {
          windows: [{ kind: 'five-hour', usedPercent: 0 }],
          resetCredits: { availableCount: 1 },
          state: 'ok',
          observedAt: at(0),
        },
      }),
    )

    await submitQuotaReset(api, 'codex')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1]?.[0]).toBe(`/link/api/agents/codex/quota/resets/${originalRequestId}`)
    expect(fetcher.mock.calls[1]?.[1]?.method).toBe('GET')
    expect(getQuotaResetState(api, 'codex')).toEqual({
      phase: 'done',
      outcome: 'reset',
      remaining: 1,
    })
  })

  it('replays POST with the exact same requestId when GET sees 202 pending or 404 quota-reset-missing', async () => {
    const fetcher = vi.fn<typeof fetch>()
    fetcher.mockResolvedValueOnce(Response.json({ error: 'agent-timeout', message: 'Harness 重置额度超时，请稍后重试' }, { status: 504 }))
    vi.stubGlobal('fetch', fetcher)

    await submitQuotaReset(api, 'codex')
    const firstId = getQuotaResetState(api, 'codex').requestId!

    // Case A: GET returns 202 pending -> replays POST with firstId -> done.
    fetcher
      .mockResolvedValueOnce(Response.json({ requestId: firstId, harnessId: 'codex', state: 'pending' }, { status: 202 }))
      .mockResolvedValueOnce(
        Response.json({
          requestId: firstId,
          harnessId: 'codex',
          state: 'done',
          outcome: 'already-redeemed',
          quota: { windows: [], resetCredits: { availableCount: 0 }, state: 'ok', observedAt: at(0) },
        }),
      )

    await submitQuotaReset(api, 'codex')
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(fetcher.mock.calls[1]?.[0]).toBe(`/link/api/agents/codex/quota/resets/${firstId}`)
    expect(fetcher.mock.calls[1]?.[1]?.method).toBe('GET')
    expect(fetcher.mock.calls[2]?.[0]).toBe('/link/api/agents/codex/quota/reset')
    expect(fetcher.mock.calls[2]?.[1]?.method).toBe('POST')
    expect(JSON.parse(fetcher.mock.calls[2]?.[1]?.body as string)).toEqual({ requestId: firstId })
    expect(getQuotaResetState(api, 'codex')).toEqual({
      phase: 'done',
      outcome: 'already-redeemed',
      remaining: 0,
    })

    // Reset state, trigger another 504 unknown, and test Case B: 404 quota-reset-missing -> replays POST with secondId.
    bindQuotaResetAuthority(api, `test-authority:${++authoritySeq}`)
    fetcher.mockReset()
    fetcher
      .mockResolvedValueOnce(Response.json({ error: 'agent-timeout', message: 'timeout' }, { status: 504 }))
      .mockResolvedValueOnce(Response.json({ error: 'quota-reset-missing', message: '找不到该额度重置记录' }, { status: 404 }))
      .mockResolvedValueOnce(
        Response.json({
          requestId: 'placeholder',
          harnessId: 'codex',
          state: 'done',
          outcome: 'reset',
          quota: { windows: [], resetCredits: { availableCount: 1 }, state: 'ok', observedAt: at(0) },
        }),
      )

    await submitQuotaReset(api, 'codex')
    const secondId = getQuotaResetState(api, 'codex').requestId!
    expect(secondId).not.toBe(firstId)

    await submitQuotaReset(api, 'codex')
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(fetcher.mock.calls[1]?.[0]).toBe(`/link/api/agents/codex/quota/resets/${secondId}`)
    expect(fetcher.mock.calls[2]?.[0]).toBe('/link/api/agents/codex/quota/reset')
    expect(JSON.parse(fetcher.mock.calls[2]?.[1]?.body as string)).toEqual({ requestId: secondId })
    expect(getQuotaResetState(api, 'codex')).toEqual({
      phase: 'done',
      outcome: 'reset',
      remaining: 1,
    })
  })

  it('transitions definite 409 agent-auth-required to error and uses a fresh requestId on retry', async () => {
    const fetcher = vi.fn<typeof fetch>()
    fetcher
      .mockResolvedValueOnce(Response.json({ error: 'agent-auth-required', message: 'Harness 尚未登录，请先登录后重试' }, { status: 409 }))
      .mockResolvedValueOnce(
        Response.json({
          requestId: 'ok',
          harnessId: 'codex',
          state: 'done',
          outcome: 'reset',
          quota: { windows: [], resetCredits: { availableCount: 1 }, state: 'ok', observedAt: at(0) },
        }),
      )
    vi.stubGlobal('fetch', fetcher)

    await submitQuotaReset(api, 'codex')
    const failed = getQuotaResetState(api, 'codex')
    expect(failed.phase).toBe('error')
    expect(failed.requestId).toBeUndefined()
    expect(failed.error).toBe('Harness 尚未登录，请先登录后重试')

    await submitQuotaReset(api, 'codex')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(fetcher.mock.calls[1]?.[0]).toBe('/link/api/agents/codex/quota/reset')
    expect(fetcher.mock.calls[1]?.[1]?.method).toBe('POST')

    const firstId = (JSON.parse(fetcher.mock.calls[0]?.[1]?.body as string) as { requestId: string }).requestId
    const retryId = (JSON.parse(fetcher.mock.calls[1]?.[1]?.body as string) as { requestId: string }).requestId
    expect(retryId).not.toBe(firstId)
    expect(getQuotaResetState(api, 'codex')).toEqual({
      phase: 'done',
      outcome: 'reset',
      remaining: 1,
    })
  })

  it('clears state and ignores stale responses when bindQuotaResetAuthority switches', async () => {
    const fetcher = vi.fn<typeof fetch>()
    let resolvePost!: (res: Response) => void
    fetcher.mockImplementationOnce(
      () =>
        new Promise<Response>(resolve => {
          resolvePost = resolve
        }),
    )
    vi.stubGlobal('fetch', fetcher)

    armQuotaReset(api, 'codex')
    const submitting = submitQuotaReset(api, 'codex')
    expect(getQuotaResetState(api, 'codex').phase).toBe('submitting')

    // Authority changes while request is still in flight: clears immediately and ignores stale reply.
    bindQuotaResetAuthority(api, `test-authority:${++authoritySeq}`)
    expect(getQuotaResetState(api, 'codex')).toEqual({ phase: 'idle' })

    resolvePost(
      Response.json({
        requestId: 'stale',
        harnessId: 'codex',
        state: 'done',
        outcome: 'reset',
      }),
    )
    await submitting
    expect(getQuotaResetState(api, 'codex')).toEqual({ phase: 'idle' })

    // Explicit abandon clears an unknown state.
    fetcher.mockResolvedValueOnce(Response.json({ error: 'agent-timeout', message: 'timeout' }, { status: 504 }))
    await submitQuotaReset(api, 'codex')
    expect(getQuotaResetState(api, 'codex').phase).toBe('unknown')
    abandonQuotaReset(api, 'codex')
    expect(getQuotaResetState(api, 'codex')).toEqual({ phase: 'idle' })
  })
  it('keeps one Host’s unknown receipt when another’s authority changes, and drops every Host’s on sign-out', async () => {
    const hostA = hostApi('b'.repeat(52))
    const hostB = hostApi('c'.repeat(52))
    const timeout = () => Response.json({ error: 'agent-timeout', message: 'timeout' }, { status: 504 })
    const done = () => Response.json({ requestId: 'x', harnessId: 'codex', state: 'done', outcome: 'reset' })
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    bindQuotaResetAuthority(hostA, 'device-on-a')
    bindQuotaResetAuthority(hostB, 'device-on-b')

    fetcher.mockResolvedValueOnce(timeout()).mockResolvedValueOnce(timeout())
    await submitQuotaReset(hostA, 'codex')
    await submitQuotaReset(hostB, 'codex')
    const receipt = getQuotaResetState(hostA, 'codex')
    expect(receipt).toMatchObject({ phase: 'unknown', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u) })
    expect(getQuotaResetState(hostB, 'codex').requestId).not.toBe(receipt.requestId)

    bindQuotaResetAuthority(hostB, 'device-on-b-with-other-scopes')
    expect(getQuotaResetState(hostB, 'codex')).toEqual({ phase: 'idle' })
    expect(getQuotaResetState(hostA, 'codex')).toEqual(receipt)

    // Checked, then sent again, on Host A under the first ID; still unanswered, so it stays unknown.
    fetcher.mockReset()
    fetcher
      .mockResolvedValueOnce(Response.json({ error: 'quota-reset-missing', message: 'missing' }, { status: 404 }))
      .mockResolvedValueOnce(timeout())
    await submitQuotaReset(hostA, 'codex')
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      hostA.url(`agents/codex/quota/resets/${receipt.requestId}`),
      hostA.url('agents/codex/quota/reset'),
    ])
    expect(JSON.parse(fetcher.mock.calls[1]![1]!.body as string)).toEqual({ requestId: receipt.requestId })
    expect(getQuotaResetState(hostA, 'codex')).toMatchObject({ phase: 'unknown', requestId: receipt.requestId })

    // Signing out: Host A's receipt and Host B's request still on its way both go, and B's late answer changes nothing.
    let answer!: (response: Response) => void
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => (answer = resolve)))
    const late = submitQuotaReset(hostB, 'codex')
    expect(getQuotaResetState(hostB, 'codex').phase).toBe('submitting')
    forgetQuotaResets()
    expect([hostA, hostB].map(host => getQuotaResetState(host, 'codex').phase)).toEqual(['idle', 'idle'])
    answer(done())
    await late
    expect([hostA, hostB].map(host => getQuotaResetState(host, 'codex').phase)).toEqual(['idle', 'idle'])
  })
})
