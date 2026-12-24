// A harness's subscription limits (`src/quota.ts`): what each program's own report becomes, and what the runtime keeps
// of it. Driven against the fake app-server and the fake ACP agent: no network, no model, no real program.
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import { AGENT_PRESETS, currentQuota, type DriverTaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import {
  createAcpAgentPlugin,
  forgetCommandLookups,
  presetOffer,
  resolveCommand,
  setCommandSearch,
  setLoginPrograms,
  type AcpAgentOptions,
  type AgentRecord,
} from '../src/index.ts'
import { setProcessLister } from '../src/wires/process.ts'
import { readQuotaCommand } from '../src/login.ts'
import { antigravityQuotaCommand, readAntigravityUsage, readAntigravityUsageError } from '../src/profiles/antigravity-quota.ts'
import {
  QuotaFacts,
  acpQuota,
  claudeErrorQuota,
  claudeRateLimit,
  claudeUsageQuota,
  codexQuota,
  codexQuotaUpdate,
  grokQuota,
  harnessQuota,
  maskAccount,
  opencodeQuota,
  type QuotaReport,
} from '../src/quota.ts'
import { storedState } from './helpers/stored.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})

const NOW = Date.parse('2026-11-15T03:00:00.000Z')
const HOUR = 3_600_000
const seconds = (ms: number) => Math.floor(ms / 1000)
const iso = (ms: number) => new Date(seconds(ms) * 1000).toISOString()

/** `GetAccountRateLimitsResponse` as Codex 0.167's own schema gives it (`codex app-server generate-ts`). */
const codexRead = (now: number) => ({
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: 'codex',
    limitName: null,
    normalModelSlug: null,
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
    secondary: { usedPercent: 68, windowDurationMins: 10080, resetsAt: seconds(now + 143 * HOUR) },
    credits: { hasCredits: false, unlimited: false, balance: '0' },
    individualLimit: null,
    spendControlReached: null,
    planType: 'plus',
    rateLimitReachedType: null,
  },
  rateLimitsByLimitId: {
    codex: {
      limitId: 'codex',
      limitName: null,
      normalModelSlug: null,
      primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
      secondary: { usedPercent: 68, windowDurationMins: 10080, resetsAt: seconds(now + 143 * HOUR) },
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: 'plus',
      rateLimitReachedType: null,
    },
    codex_other_model: {
      limitId: 'codex_other_model',
      limitName: 'A model name of the vendor',
      normalModelSlug: 'other-model',
      primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: seconds(now + HOUR) },
      secondary: null,
      credits: null,
      individualLimit: null,
      spendControlReached: null,
      planType: 'plus',
      rateLimitReachedType: null,
    },
  },
  rateLimitResetCredits: null,
  accountId: 'acct_0123456789',
  rateLimitUpsell: { headline: 'Upgrade for more' },
})
const codexAccount = { account: { type: 'chatgpt', email: 'robin@post.example', planType: 'plus', workspaceName: 'A workspace' } }

describe('masking an account', () => {
  it('keeps the first character of each side and the last label, and nothing of anything that is not one address', () => {
    expect(maskAccount('robin@post.example')).toBe('r•••@p•••.example')
    expect(maskAccount('  A.B+tag@Mail.Example.ORG ')).toBe('A•••@m•••.org')
    expect(maskAccount('李雷@例子.测试')).toBe('李•••@例•••')
    expect(maskAccount('person@localhost')).toBe('p•••@l•••')
    for (const text of ['', 'no address', 'a@b@c.com', 'two words@example.com', '@example.com', 'person@', 42, null, undefined])
      expect(maskAccount(text)).toBeUndefined()
    expect(maskAccount(`${'x'.repeat(400)}@example.com`)).toBeUndefined()
  })
})

describe('what a client may be sent', () => {
  const base = { state: 'ok', observedAt: '2026-11-15T03:00:00.000Z' }

  it('drops a window of a kind it does not know and every piece of free text, and keeps the rest', () => {
    const parsed = harnessQuota.parse({
      ...base,
      windows: [
        { kind: 'weekly', usedPercent: 68, resetsAt: '2026-11-21T02:00:00.000Z', label: 'Weekly · all models', note: 'upgrade now' },
        { kind: 'monthly-mystery', usedPercent: 10 },
        { kind: 'five-hour', usedPercent: 'a lot', resetsAt: 'soon' },
        'not a window',
      ],
      plan: 'Plus (legacy, grandfathered)',
      account: 'robin@post.example',
      banner: 'Upgrade for more',
    })
    expect(parsed).toEqual({
      ...base,
      windows: [{ kind: 'weekly', usedPercent: 68, resetsAt: '2026-11-21T02:00:00.000Z' }, { kind: 'five-hour' }],
    })
    expect(
      harnessQuota.parse({ ...base, windows: [{ kind: 'weekly', usedPercent: 1 }], plan: 'plus', account: 'n•••@f•••.com' }),
    ).toMatchObject({
      plan: 'plus',
      account: 'n•••@f•••.com',
    })
  })

  it('keeps a model group of the fixed set and drops a window of any other group', () => {
    const windows = [
      { kind: 'weekly', group: 'gemini', usedPercent: 1 },
      { kind: 'weekly', group: 'Gemini 4 Argon', usedPercent: 98 },
    ]
    expect(harnessQuota.parse({ ...base, windows }).windows).toEqual([{ kind: 'weekly', group: 'gemini', usedPercent: 1 }])
  })

  it('is nothing without a window, or with a state outside the set', () => {
    expect(harnessQuota.safeParse({ ...base, windows: [{ kind: 'unknown' }] }).success).toBe(false)
    expect(harnessQuota.safeParse({ ...base, windows: [{ kind: 'weekly', usedPercent: 1 }], state: 'fine' }).success).toBe(false)
  })
})

describe('Codex', () => {
  it("reads the plan's own bucket: windows told apart by their length, the plan, and the address masked", () => {
    expect(codexQuota(codexRead(NOW), codexAccount, NOW)).toEqual({
      windows: [
        { kind: 'five-hour', usedPercent: 12, resetsAt: iso(NOW + 2 * HOUR) },
        { kind: 'weekly', usedPercent: 68, resetsAt: iso(NOW + 143 * HOUR) },
      ],
      whole: true,
      plan: 'plus',
      account: 'r•••@p•••.example',
      limited: false,
    })
  })

  it('labels a window of another length by its minutes and leaves out one with no length', () => {
    const read = codexRead(NOW)
    read.rateLimitsByLimitId.codex.primary = { usedPercent: 40.26, windowDurationMins: 1440, resetsAt: seconds(NOW + HOUR) }
    read.rateLimitsByLimitId.codex.secondary = { usedPercent: 5, windowDurationMins: null as unknown as number, resetsAt: 0 }
    expect(codexQuota(read, { account: { type: 'apiKey' } }, NOW)?.windows).toEqual([
      { kind: 'rolling', usedPercent: 40.3, resetsAt: iso(NOW + HOUR), windowMinutes: 1440 },
    ])
  })

  it('takes a rolling update of that bucket as an addition, and no other bucket', () => {
    const update = { ...codexRead(NOW).rateLimits, primary: { usedPercent: 31, windowDurationMins: 300, resetsAt: seconds(NOW + HOUR) } }
    expect(codexQuotaUpdate({ rateLimits: { ...update, secondary: null, planType: null } }, NOW)).toEqual({
      windows: [{ kind: 'five-hour', usedPercent: 31, resetsAt: iso(NOW + HOUR) }],
    })
    expect(codexQuotaUpdate({ rateLimits: { ...update, limitId: 'codex_other_model' } }, NOW)).toBeUndefined()
    expect(codexQuotaUpdate({ rateLimits: { ...update, rateLimitReachedType: 'rate_limit_reached' } }, NOW)?.limited).toBe(true)
    expect(codexQuotaUpdate({ rateLimits: 'nothing' }, NOW)).toBeUndefined()
  })
})

describe('Claude Agent', () => {
  // `SDKRateLimitInfo` as @anthropic-ai/claude-agent-sdk 0.3.318 types it; the adapter forwards it whole.
  const warning = { status: 'allowed_warning', resetsAt: seconds(NOW + 2 * HOUR), rateLimitType: 'five_hour', utilization: 0.91 }

  it('reads the share used of each window the adapter lists, as a real one sent it', () => {
    // claude-agent-acp 2026-11-16, an account well within its week (sanitised).
    const real = {
      status: 'allowed',
      resetsAt: seconds(NOW + 60 * HOUR),
      rateLimitType: 'seven_day',
      overageStatus: 'rejected',
      isUsingOverage: false,
      unifiedWindows: {
        seven_day: { utilization: 0.3, resetsAt: seconds(NOW + 60 * HOUR), status: 'allowed' },
        five_hour: { utilization: 0.912, resetsAt: seconds(NOW + HOUR), status: 'allowed_warning' },
        overage: { utilization: 0.5, status: 'allowed' },
        seven_day_opus: { utilization: 7, status: 'allowed' },
      },
    }
    expect(claudeRateLimit(real, NOW)).toEqual({
      windows: [
        { kind: 'weekly', usedPercent: 30, resetsAt: iso(NOW + 60 * HOUR) },
        { kind: 'five-hour', usedPercent: 91.2, resetsAt: iso(NOW + HOUR), state: 'near' },
        // A fraction outside 0 to 1 is not one: only its status is kept.
        { kind: 'weekly-opus' },
      ],
    })
  })

  it('reads a status and a reset time for one window when no window lists a figure', () => {
    expect(claudeRateLimit(warning, NOW)).toEqual({ windows: [{ kind: 'five-hour', resetsAt: iso(NOW + 2 * HOUR), state: 'near' }] })
    expect(claudeRateLimit({ ...warning, status: 'rejected', rateLimitType: 'seven_day_opus', resetsAt: NOW + 30 * HOUR }, NOW)).toEqual({
      windows: [{ kind: 'weekly-opus', resetsAt: iso(NOW + 30 * HOUR), state: 'limited' }],
    })
    // Fine again: only the kind, which clears what was said of it before.
    expect(claudeRateLimit({ status: 'allowed', rateLimitType: 'five_hour', resetsAt: seconds(NOW + HOUR) }, NOW)).toEqual({
      windows: [{ kind: 'five-hour' }],
    })
  })

  it('leaves out a window type it does not know, and a reset time that cannot be right', () => {
    expect(claudeRateLimit({ ...warning, rateLimitType: 'overage' }, NOW)).toBeUndefined()
    expect(claudeRateLimit({ ...warning, rateLimitType: undefined }, NOW)).toBeUndefined()
    expect(claudeRateLimit({ ...warning, status: 'throttled' }, NOW)).toBeUndefined()
    expect(claudeRateLimit({ ...warning, resetsAt: 12 }, NOW)).toEqual({ windows: [{ kind: 'five-hour', state: 'near' }] })
  })

  it('finds it on a usage update and on the error of a turn refused for the limit', () => {
    expect(
      claudeUsageQuota({ sessionUpdate: 'usage_update', used: 1, _meta: { '_claude/rateLimit': warning } }, NOW)?.windows[0]?.state,
    ).toBe('near')
    expect(claudeUsageQuota({ sessionUpdate: 'usage_update', used: 1 }, NOW)).toBeUndefined()
    expect(claudeErrorQuota({ errorKind: 'rate_limit', rateLimit: { ...warning, status: 'rejected' } }, NOW)?.windows[0]?.state).toBe(
      'limited',
    )
    expect(claudeErrorQuota({ errorKind: 'overloaded', rateLimit: warning }, NOW)).toBeUndefined()
  })
})

describe('Grok Build', () => {
  // `BillingConfigResponse`, field names as in xai-org/grok-build's billing extension and the 1.0.77 binary.
  const billing = {
    config: {
      creditUsagePercent: 41.5,
      currentPeriod: { type: 'monthly', start: iso(NOW - 200 * HOUR), end: iso(NOW + 500 * HOUR) },
      monthlyLimit: { val: 30000 },
      used: { val: 12450 },
      onDemandCap: { val: 0 },
      onDemandUsed: { val: 0 },
      prepaidBalance: { val: 1234 },
      isUnifiedBillingUser: true,
      billingPeriodStart: iso(NOW - 200 * HOUR),
      billingPeriodEnd: iso(NOW + 500 * HOUR),
      history: [],
    },
    onDemandEnabled: false,
    subscriptionTier: 'SuperGrok',
  }

  it('reads one figure for the billing period, the tier when it is a known one, and the prepaid balance', () => {
    expect(grokQuota(billing, NOW)).toEqual({
      windows: [{ kind: 'billing-period', usedPercent: 41.5, resetsAt: iso(NOW + 500 * HOUR) }],
      whole: true,
      plan: 'supergrok',
      balanceCents: 1234,
    })
    expect(grokQuota({ ...billing, subscriptionTier: 'A tier invented later' }, NOW)?.plan).toBeUndefined()
  })

  it('is nothing without a figure', () => {
    expect(grokQuota({ ...billing, config: { ...billing.config, creditUsagePercent: null } }, NOW)).toBeUndefined()
    expect(grokQuota({ error: 'Authentication required to fetch billing data' }, NOW)).toBeUndefined()
  })
})

/**
 * The output of `agy -p /usage --output-format json`, recorded from agy 1.5.8–1.5.20: its structure and field names as
 * printed; the texts, fractions and times are placeholders.
 */
const agyUsage = (now: number, change: (groups: Array<Record<string, unknown>>) => unknown = groups => groups) => {
  const bucket = (id: string, window: string, left: number, ahead: number, extra: Record<string, unknown> = {}) => ({
    id,
    name: 'Limit Remaining',
    ...extra,
    window,
    remaining_fraction: left,
    reset_time: iso(now + ahead),
  })
  return JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'The same report as text',
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    command: {
      name: 'usage',
      data: {
        description: 'A description',
        groups: change([
          {
            name: 'Gemini Models',
            description: 'A description',
            buckets: [bucket('gemini-weekly', 'weekly', 1, 100 * HOUR), bucket('gemini-5h', '5h', 0.75, 2 * HOUR)],
          },
          {
            name: 'Claude and GPT models',
            description: 'A description',
            buckets: [bucket('3p-weekly', 'weekly', 0.4, 100 * HOUR), bucket('3p-5h', '5h', 0.1, 3 * HOUR)],
          },
          {
            name: 'Gemini 4 Argon',
            description: 'A description',
            buckets: [bucket('gemini-argon-wtu-weekly', 'weekly', 0.02, 100 * HOUR, { description: 'A description' })],
          },
        ]),
      },
    },
  })
}

const agyError = (error: string) =>
  JSON.stringify({
    conversation_id: '',
    status: 'ERROR',
    response: '',
    error,
    duration_seconds: 0,
    num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  })

/** `agy` in `bin`: the fake ACP agent, except that `-p /usage` prints `output` and `--version` a version. */
async function agy(root: string, output: string, env: Record<string, string> = {}, exitCode = 0): Promise<{ bin: string; seen: string }> {
  const bin = join(root, 'bin')
  await mkdir(bin, { recursive: true })
  const seen = join(root, 'seen')
  const payload = join(root, 'agy-usage.txt')
  await writeFile(payload, output)
  const exports = Object.entries(env)
    .map(([name, value]) => `export ${name}='${value}'`)
    .join('\n')
  await writeFile(
    join(bin, 'agy'),
    [
      '#!/bin/sh',
      `if [ "$1" = --version ]; then printf '1.5.20\\n'; exit 0; fi`,
      `if [ "$1" = -p ] || [ "$1" = usage ]; then printf '%s|%s\\n' "$*" "$AGY_CLI_DISABLE_AUTO_UPDATE" >> '${seen}'; printf 'a notice on stderr\\n' >&2; cat '${payload}'; exit ${exitCode}; fi`,
      exports,
      `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
      '',
    ].join('\n'),
  )
  await chmod(join(bin, 'agy'), 0o755)
  return { bin, seen }
}

describe('Antigravity', () => {
  it('reads what is used of each window of the two general groups, and leaves out a group it has no name for', () => {
    expect(presetOffer(AGENT_PRESETS.find(item => item.id === 'antigravity')!).capabilities.models.quota).toBe(true)
    expect(readAntigravityUsage(agyUsage(NOW), NOW)).toEqual({
      windows: [
        { kind: 'weekly', group: 'gemini', usedPercent: 0, resetsAt: iso(NOW + 100 * HOUR) },
        { kind: 'five-hour', group: 'gemini', usedPercent: 25, resetsAt: iso(NOW + 2 * HOUR) },
        { kind: 'weekly', group: 'claude-gpt', usedPercent: 60, resetsAt: iso(NOW + 100 * HOUR) },
        { kind: 'five-hour', group: 'claude-gpt', usedPercent: 90, resetsAt: iso(NOW + 3 * HOUR) },
      ],
      whole: true,
    })
    // One model's own group is 98% used; its name is the vendor's, so neither it nor its figure is shown.
    expect(JSON.stringify(readAntigravityUsage(agyUsage(NOW), NOW))).not.toContain('98')
  })

  it('leaves out a window it does not know, skips buckets omitting remaining_fraction (1.5.28+), and is nothing when no known group is left', () => {
    const odd = agyUsage(NOW, groups => [{ ...groups[0], buckets: [{ window: 'monthly', remaining_fraction: 0.5 }] }])
    expect(readAntigravityUsage(odd, NOW)).toBeUndefined()
    const partial = agyUsage(NOW, groups => [
      {
        ...groups[0],
        buckets: [
          { window: '5h', reset_time: iso(NOW + HOUR) } as unknown as { window: string; remaining_fraction: number; reset_time: string },
          { window: 'weekly', remaining_fraction: 0.6, reset_time: iso(NOW + 2 * HOUR) },
        ],
      },
    ])
    expect(readAntigravityUsage(partial, NOW)).toEqual({
      windows: [{ kind: 'weekly', group: 'gemini', usedPercent: 40, resetsAt: iso(NOW + 2 * HOUR) }],
      whole: true,
    })
    expect(
      readAntigravityUsage(
        agyUsage(NOW, groups => [groups[2]]),
        NOW,
      ),
    ).toBeUndefined()
  })

  it('refuses any other shape whole, and a run that started a turn', () => {
    const recorded = JSON.parse(agyUsage(NOW)) as Record<string, unknown> & {
      command: { data: { groups: Array<Record<string, unknown>> } }
    }
    expect(readAntigravityUsage('Usage: 25% of your 5-hour limit', NOW)).toBeUndefined()
    expect(readAntigravityUsage(JSON.stringify({ ...recorded, num_turns: 1 }), NOW)).toBeUndefined()
    expect(readAntigravityUsage(JSON.stringify({ ...recorded, command: { ...recorded.command, name: 'model' } }), NOW)).toBeUndefined()
    expect(readAntigravityUsage(JSON.stringify({ groups: recorded.command.data.groups }), NOW)).toBeUndefined()
    const percent = agyUsage(NOW, groups => [{ ...groups[0], buckets: [{ window: 'weekly', remaining_fraction: 75 }] }])
    expect(readAntigravityUsage(percent, NOW)).toBeUndefined()
  })

  it('distinguishes Gemini API key logins and unauthenticated errors from generic failures without passing vendor text', () => {
    const geminiKey = agyError(
      "/usage failed: not available with a Gemini API key; see https://aistudio.google.com/usage for the key's usage",
    )
    expect(readAntigravityUsageError({ code: 2, stdout: geminiKey, output: geminiKey })).toBeNull()
    const signedOut = agyError('authentication required: run agy login')
    expect(readAntigravityUsageError({ code: 1, stdout: signedOut, output: signedOut })).toBe('login')
    expect(readAntigravityUsageError({ code: 1, stdout: '', output: 'Error: authentication required\n' })).toBe('login')
    expect(readAntigravityUsageError({ code: 1, stdout: agyError('upstream timeout'), output: '' })).toBeUndefined()
    expect(
      readAntigravityUsageError({
        code: 1,
        stdout: JSON.stringify({ num_turns: 1, status: 'ERROR', error: 'authentication required' }),
        output: '',
      }),
    ).toBeUndefined()
  })

  it('runs as a status command does: only once the Host may run programs, without a secret in the arguments, and reads standard output alone', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-quota-cmd-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const now = Date.now()
    const { bin, seen } = await agy(root, agyUsage(now))
    setCommandSearch(() => [bin])
    forgetCommandLookups()
    const record: AgentRecord = {
      id: 'agy',
      name: 'Antigravity',
      presetId: 'antigravity',
      command: 'agy',
      args: [],
      env: {},
      enabled: true,
    }
    // A test Host may not run the person's programs.
    expect(await readQuotaCommand(record, antigravityQuotaCommand, now)).toBeUndefined()
    await expect(readFile(seen, 'utf8')).rejects.toThrow()
    setLoginPrograms(resolveCommand)
    const outcome = await readQuotaCommand(record, antigravityQuotaCommand, now)
    expect(outcome && outcome !== 'login' ? outcome.windows : []).toHaveLength(4)
    expect(await readFile(seen, 'utf8')).toBe('-p /usage --output-format json|true\n')
    const modern = await readQuotaCommand(record, antigravityQuotaCommand, now, { version: '1.6.2' })
    expect(modern && modern !== 'login' ? modern.windows : []).toHaveLength(4)
    expect(await readFile(seen, 'utf8')).toBe('-p /usage --output-format json|true\nusage --output-format json|true\n')
    expect(antigravityQuotaCommand.timeoutMs).toBe(20_000)
  })

  it('is run beside a session when it opens and no more than once in five minutes, without holding the turn', async () => {
    const now = Date.now()
    const t = await computer('agy', 'antigravity', { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,accept-edits,auto' }, root =>
      agy(root, agyUsage(now)),
    )
    expect(t.driver.capabilities?.models?.quota).toBe(true)
    expect(t.bridge.quota?.()).toBeUndefined()
    const first = await t.start('echo hi')
    expect(first.summary.status).toBe('idle')
    await vi.waitFor(() => expect(t.bridge.quota?.()).toBeDefined())
    expect(t.bridge.quota!()).toMatchObject({
      windows: [
        { kind: 'five-hour', group: 'gemini', usedPercent: 25 },
        { kind: 'weekly', group: 'gemini', usedPercent: 0 },
        { kind: 'five-hour', group: 'claude-gpt', usedPercent: 90 },
        { kind: 'weekly', group: 'claude-gpt', usedPercent: 60 },
      ],
      state: 'near',
    })
    await t.send(first.summary.id, 'echo again')
    await t.send(first.summary.id, 'echo once more')
    expect((await readFile(join(t.root, 'seen'), 'utf8')).trim().split('\n')).toHaveLength(1)
  })

  it('says nothing, and fails nothing, when the command fails beside a session', async () => {
    const t = await computer('agy', 'antigravity', { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,accept-edits,auto' }, root =>
      agy(root, 'authentication required', {}, 1),
    )
    const first = await t.start('echo hi')
    expect(first.summary.status).toBe('idle')
    await vi.waitFor(async () => expect(await readFile(join(t.root, 'seen'), 'utf8')).toContain('/usage'))
    expect(t.bridge.quota?.()).toBeUndefined()
    expect(JSON.stringify(first.messages)).not.toContain('authentication')
  })
})

describe('what is kept', () => {
  const live = {}
  const weekly = (usedPercent: number, resetsAt = iso(NOW + 100 * HOUR)) => ({ kind: 'weekly' as const, usedPercent, resetsAt })

  it('holds a window until it resets, also after the process that reported it is gone', () => {
    const facts = new QuotaFacts()
    facts.note(
      live,
      { windows: [weekly(68), { kind: 'five-hour', usedPercent: 85, resetsAt: iso(NOW + HOUR) }], whole: true, plan: 'plus' },
      NOW,
    )
    expect(facts.snapshot(NOW)).toEqual({
      windows: [{ kind: 'five-hour', usedPercent: 85, resetsAt: iso(NOW + HOUR) }, weekly(68)],
      plan: 'plus',
      state: 'near',
      observedAt: new Date(NOW).toISOString(),
    })
    facts.gone(live)
    expect(facts.snapshot(NOW + 2 * HOUR)).toMatchObject({ windows: [weekly(68)], state: 'ok' })
    expect(facts.snapshot(NOW + 101 * HOUR)).toBeUndefined()
  })

  it('holds a window without a reset time only while its process runs', () => {
    const facts = new QuotaFacts()
    facts.note(live, { windows: [{ kind: 'five-hour', state: 'limited' }] }, NOW)
    expect(facts.snapshot(NOW + 1000 * HOUR)).toMatchObject({ windows: [{ kind: 'five-hour', state: 'limited' }], state: 'limited' })
    facts.gone(live)
    expect(facts.snapshot(NOW)).toBeUndefined()
  })

  it('takes the newest word on each window, whichever process said it, and forgets everything on a logout', () => {
    const facts = new QuotaFacts()
    const other = {}
    facts.note(
      live,
      { windows: [weekly(68), { kind: 'five-hour', state: 'near', resetsAt: iso(NOW + HOUR) }], account: 'n•••@f•••.com' },
      NOW,
    )
    facts.note(other, { windows: [weekly(70), { kind: 'five-hour' }] }, NOW + 1)
    // The other process said the five-hour window is fine, which is newer than the warning.
    expect(facts.snapshot(NOW + 2)).toMatchObject({ windows: [weekly(70)], state: 'ok' })
    facts.note(live, { windows: [], limited: true }, NOW + 3)
    expect(facts.snapshot(NOW + 4)).toMatchObject({ state: 'limited', account: 'n•••@f•••.com' })
    facts.clear()
    expect(facts.snapshot(NOW + 5)).toBeUndefined()
  })

  it('keeps a balance reported alone, with its currency and time, after its source and a restart; one beside windows goes with them', () => {
    const facts = new QuotaFacts()
    facts.note(live, { windows: [], whole: true, balanceCents: 11_000, currency: 'CNY', limited: false }, NOW)
    const alone = facts.snapshot(NOW)
    expect(alone).toEqual({ windows: [], balanceCents: 11_000, currency: 'CNY', state: 'ok', observedAt: new Date(NOW).toISOString() })
    facts.gone(live)
    expect(facts.snapshot(NOW + 1000 * HOUR)).toEqual(alone)
    const restored = new QuotaFacts()
    restored.restore(alone!)
    expect(restored.snapshot(NOW + 1000 * HOUR)).toEqual(alone)
    expect(currentQuota(alone!, NOW + 1000 * HOUR)).toEqual(alone)

    // Grok's prepaid balance belongs to its billing period: once that resets and the process is gone, nothing is left.
    const grok = new QuotaFacts()
    grok.note(
      live,
      { windows: [{ kind: 'billing-period', usedPercent: 40, resetsAt: iso(NOW + HOUR) }], whole: true, balanceCents: 500 },
      NOW,
    )
    grok.gone(live)
    const shown = grok.snapshot(NOW)!
    expect(shown).toMatchObject({ balanceCents: 500 })
    expect(grok.snapshot(NOW + 2 * HOUR)).toBeUndefined()
    expect(currentQuota(shown, NOW + 2 * HOUR)).toBeUndefined()
    const again = new QuotaFacts()
    again.restore(shown)
    expect(again.snapshot(NOW + 2 * HOUR)).toBeUndefined()
  })
})

// ---- The runtime, against the fakes ------------------------------------------------------------------------------------

let requests = 0
const rid = () => `quota-${++requests}`

async function activate(plugin: HarnessPlugin): Promise<HarnessDriver> {
  const drivers: HarnessDriver[] = []
  const disposers: Array<() => void | Promise<void>> = []
  await plugin.activate({
    registerHarness: driver => void drivers.push(driver),
    registerProvider: () => {},
    registerTool: () => {},
    registerClientPanel: () => {},
    registerSkill: () => {},
    registerTransport: () => {},
    registerModelService: () => {},
    registerHarnessOffer: () => {},
    registerMethod: () => {},
    findCommand: () => undefined,
    settings: { get: () => undefined, secret: () => undefined },
    registerUiPanel: () => {},
    onDispose: dispose => void disposers.push(dispose),
  })
  cleanups.push(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return drivers[0]!
}

interface LogEntry {
  event: string
  method?: string | null
  params?: Record<string, unknown>
}

/** A computer whose only command is `command`: the fake app-server for `codex`, the fake ACP agent for anything else. */
async function computer(
  command: string,
  presetId: string | undefined,
  env: Record<string, string>,
  install?: (root: string) => Promise<unknown>,
  accountDirectory?: string,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-quota-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'run-tmp')
  await mkdir(bin)
  await mkdir(workspace)
  await mkdir(tmpRoot, { mode: 0o700 })
  const logFile = join(root, 'agent.log')
  const exports = Object.entries({
    FAKE_ACP_LOG: logFile,
    FAKE_ACP_STATE: join(root, 'state.json'),
    FAKE_CODEX_STATE: join(root, 'threads.json'),
    FAKE_ACP_CAPS: 'resume',
    ...env,
  })
    .map(([name, value]) => `export ${name}='${value}'`)
    .join('\n')
  const fixture = command === 'codex' ? FAKE_CODEX_APP_SERVER : FAKE_ACP_AGENT
  await writeFile(join(bin, command), `#!/bin/sh\n${exports}\nexec '${process.execPath}' '${fixture}' "$@"\n`)
  await chmod(join(bin, command), 0o755)
  setCommandSearch(() => [bin])
  // A command of the test's own making runs its extra commands too, as the start script lets a Host.
  if (install) {
    await install(root)
    await writeFile(join(bin, command), (await readFile(join(bin, command), 'utf8')).replace('#!/bin/sh\n', `#!/bin/sh\n${exports}\n`))
    setLoginPrograms(resolveCommand)
  }
  forgetCommandLookups()
  const record: AgentRecord = {
    id: `quota-${++requests}`,
    ...(accountDirectory ? { accountDirectory } : {}),
    name: 'Fake',
    ...(presetId ? { presetId } : {}),
    command,
    args: [],
    env: {},
    enabled: true,
  }
  const driver = await activate(
    createAcpAgentPlugin(record, { cancelGraceMs: 2_000, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000, log: () => {} }),
  )
  let ahead = 0
  const open = async (): Promise<Bridge> => {
    const bridge = driver.create({
      dataDir,
      workspaceRoot: workspace,
      tmpRoot,
      workspaces: () => [workspace],
      providerId: 'unused',
      registry: {
        acquire() {
          throw new Error('unused')
        },
      },
      securityEvent: () => {},
      clock: () => Date.now() + ahead,
    })
    cleanups.push(() => bridge.close())
    await bridge.start()
    return bridge
  }
  const bridge = await open()
  const settled = async (id: string): Promise<DriverTaskDetail> => {
    await vi.waitFor(async () => expect(['running', 'waiting-approval']).not.toContain((await bridge.detail(id)).summary.status), {
      timeout: 8_000,
      interval: 10,
    })
    return bridge.detail(id)
  }
  return {
    driver,
    bridge,
    root,
    dataDir,
    open,
    /** Moves the runtime's clock ahead. */
    later(ms: number) {
      ahead += ms
    },
    async start(prompt: string): Promise<DriverTaskDetail> {
      const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
      return settled((await bridge.createTask({ prompt, requestId: rid(), cwd: workspace, expectedLaunchHash: launchHash })).sessionId)
    },
    async send(id: string, text: string): Promise<DriverTaskDetail> {
      await bridge.prompt(id, text, rid())
      return settled(id)
    },
    async log(): Promise<LogEntry[]> {
      return (await readFile(logFile, 'utf8').catch(() => ''))
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as LogEntry)
    },
  }
}

const received = (log: LogEntry[], method: string) => log.filter(entry => entry.event === 'recv' && entry.method === method)

async function dshComputer(clock = Date.now) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-quota-host-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'tmp')
  const bin = join(root, 'bin')
  await mkdir(tmpRoot, { mode: 0o700 })
  await mkdir(bin)
  const confirmedCommand = join(bin, 'dsh')
  await writeFile(confirmedCommand, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
  setCommandSearch(() => [bin])
  forgetCommandLookups()
  const record: AgentRecord = {
    id: rid(),
    name: 'DSH',
    presetId: 'dsh',
    command: 'dsh',
    args: ['--profile', 'acp'],
    confirmedCommand,
    env: {},
    enabled: true,
  }
  const open = async (readQuota?: AcpAgentOptions['readQuota']) => {
    const driver = await activate(createAcpAgentPlugin(record, { log: () => {}, ...(readQuota ? { readQuota } : {}) }))
    const bridge = driver.create({
      dataDir,
      workspaceRoot: root,
      tmpRoot,
      workspaces: () => [root],
      providerId: 'unused',
      registry: {
        acquire() {
          throw new Error('unused')
        },
      },
      securityEvent: () => {},
      clock,
    })
    cleanups.push(() => bridge.close())
    await bridge.start()
    return bridge
  }
  return { dataDir, open }
}

/** Every file below `directory`, read whole. */
async function everything(directory: string): Promise<string> {
  let text = ''
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) text += await readFile(join(entry.parentPath, entry.name), 'utf8').catch(() => '')
  return text
}

describe('what a restart restores', () => {
  it('keeps the last DeepSeek balance across a restart without the Host quota reader', async () => {
    const t = await dshComputer()
    const first = await t.open(async () => ({ windows: [], whole: true, balanceCents: 1234, currency: 'CNY', limited: false }))
    await first.refreshQuota!()
    const last = first.quota!()
    expect(last).toMatchObject({ balanceCents: 1234, currency: 'CNY', observedAt: expect.any(String) })
    await first.close()

    const withoutReader = await t.open()
    expect(withoutReader.quota!()).toEqual(last)
    await withoutReader.close()
    const saved = await storedState(t.dataDir)
    expect(saved.quota?.value).toEqual(last)

    const restored = await t.open(async () => undefined)
    await restored.refreshQuota!({ retry: true })
    expect(restored.quotaRead?.()?.failed?.reason).toBe('failed')
    expect(restored.quota!()).toEqual(last)
  })

  it('keeps a window at its limit only until it resets, and the account’s own limit as it was said', () => {
    const at = '2026-11-16T10:00:00.000Z'
    const now = Date.parse(at)
    const resets = (hours: number) => new Date(now + hours * HOUR).toISOString()
    const facts = new QuotaFacts()
    facts.restore({
      windows: [
        { kind: 'five-hour', usedPercent: 100, resetsAt: resets(1) },
        { kind: 'weekly', usedPercent: 40, resetsAt: resets(100) },
      ],
      state: 'limited',
      observedAt: at,
    })
    expect(facts.snapshot(now + 30 * 60_000)?.state).toBe('limited')
    expect(facts.snapshot(now + 2 * HOUR)).toMatchObject({ windows: [{ kind: 'weekly', usedPercent: 40 }], state: 'ok', observedAt: at })
    const account = new QuotaFacts()
    account.restore({ windows: [{ kind: 'weekly', usedPercent: 40, resetsAt: resets(100) }], state: 'limited', observedAt: at })
    expect(account.snapshot(now + 2 * HOUR)?.state).toBe('limited')
  })
})

describe('Codex over its app-server', () => {
  it('asks nothing before a session; with one, reads the limits once on that process, then merges what each turn pushes', async () => {
    const now = Date.now()
    const pushed = {
      ...codexRead(now).rateLimits,
      primary: { usedPercent: 31, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
    }
    const t = await computer('codex', 'codex', {
      FAKE_CODEX_RATE_LIMITS: JSON.stringify(codexRead(now)),
      FAKE_CODEX_RATE_LIMITS_UPDATE: JSON.stringify({ ...pushed, secondary: null, planType: null }),
    })
    expect(t.bridge.quota?.()).toBeUndefined()
    expect((await t.log()).filter(entry => entry.event === 'rate-limits-read')).toHaveLength(0)

    const first = await t.start('echo hi')
    expect(first.summary.status).toBe('idle')
    await vi.waitFor(() => expect(t.bridge.quota?.()?.windows[0]?.usedPercent).toBe(31))
    expect(t.bridge.quota!()).toEqual({
      windows: [
        { kind: 'five-hour', usedPercent: 31, resetsAt: iso(now + 2 * HOUR) },
        { kind: 'weekly', usedPercent: 68, resetsAt: iso(now + 143 * HOUR) },
      ],
      plan: 'plus',
      // The fake's account is person@example.com.
      account: 'p•••@e•••.com',
      state: 'ok',
      observedAt: expect.any(String),
    })
    const log = await t.log()
    const reads = log.filter(entry => entry.event === 'rate-limits-read')
    expect(reads).toHaveLength(1)
    expect(reads[0]!.params).toEqual({ excludeResetCreditDetails: true })
    // The read ran no turn of its own.
    expect(received(log, 'turn/start')).toHaveLength(1)

    // Past its reset a window says nothing of the one that began then.
    t.later(3 * HOUR)
    expect(t.bridge.quota!()?.windows).toEqual([{ kind: 'weekly', usedPercent: 68, resetsAt: iso(now + 143 * HOUR) }])

    // Kept with the sessions as numbers and the masked address: a runtime started over the directory shows the last
    // word, with the time it was said, until each window resets.
    const said = t.bridge.quota!()
    await t.bridge.close()
    const stored = await everything(t.dataDir)
    expect(stored).toContain('usedPercent')
    for (const word of ['person@example.com', 'acct_']) expect(stored).not.toContain(word)
    const reopened = await t.open()
    expect(reopened.quota?.()).toEqual({ ...said, observedAt: expect.any(String) })
    expect(Date.parse(reopened.quota?.()?.observedAt ?? '')).toBeLessThan(Date.now())
  })

  it('shows nothing for a Codex that has no such request', async () => {
    const t = await computer('codex', 'codex', {})
    expect((await t.start('echo hi')).summary.status).toBe('idle')
    await vi.waitFor(async () => expect((await t.log()).filter(entry => entry.event === 'rate-limits-read')).toHaveLength(1))
    expect(t.bridge.quota?.()).toBeUndefined()
  })
})

/** The fake ACP agent as the Claude profile expects its adapter: a version it takes and the modes it reads back. */
const CLAUDE = {
  FAKE_ACP_CONFIG: 'options',
  FAKE_ACP_MODES: 'default,acceptEdits,plan,auto,bypassPermissions',
  FAKE_ACP_VERSION: '0.101.0',
}

describe('Claude Agent over its adapter', () => {
  const limit = (now: number, status: string, type = 'five_hour') =>
    JSON.stringify({ status, rateLimitType: type, resetsAt: seconds(now + 2 * HOUR), utilization: 0.93 })

  it('shows a warning with its window and reset time, no figure, and clears it when the window is fine again', async () => {
    const now = Date.now()
    const t = await computer('fake-agent', 'claude-agent', CLAUDE)
    const first = await t.start(`limit ${limit(now, 'allowed_warning')}`)
    expect(first.summary.status).toBe('idle')
    expect(t.bridge.quota!()).toEqual({
      windows: [{ kind: 'five-hour', resetsAt: iso(now + 2 * HOUR), state: 'near' }],
      state: 'near',
      observedAt: expect.any(String),
    })
    // The session's own usage is still read from the same update.
    expect(first.usageReport).toMatchObject({ contextUsed: 10, contextSize: 100 })
    await t.send(first.summary.id, `limit ${limit(now, 'allowed')}`)
    expect(t.bridge.quota!()).toBeUndefined()
    // Latch never asks Claude for its usage: every prompt it received is one this test sent.
    const prompts = received(await t.log(), 'session/prompt').map(entry => JSON.stringify(entry.params?.prompt))
    expect(prompts).toHaveLength(2)
    for (const prompt of prompts) expect(prompt).not.toContain('/usage')
  })

  it('reads the limit off a turn refused for it', async () => {
    const now = Date.now()
    const t = await computer('fake-agent', 'claude-agent', CLAUDE)
    const refused = await t.start(`limit refuse ${limit(now, 'rejected', 'seven_day')}`)
    expect(refused.summary.status).toBe('failed')
    expect(t.bridge.quota!()).toMatchObject({ windows: [{ kind: 'weekly', state: 'limited' }], state: 'limited' })
  })

  it('takes none of it from an agent whose profile names no such report', async () => {
    const now = Date.now()
    const t = await computer('fake-agent', undefined, {})
    expect((await t.start(`limit ${limit(now, 'rejected')}`)).summary.status).toBe('idle')
    expect(t.bridge.quota!()).toBeUndefined()
  })
})

describe('Grok Build', () => {
  it('asks its billing extension on the process of a session, once however many turns end, and never without a session', async () => {
    const now = Date.now()
    const t = await computer('fake-agent', 'grok', {
      FAKE_ACP_BILLING: JSON.stringify({
        config: { creditUsagePercent: 82, currentPeriod: { type: 'monthly', start: iso(now - HOUR), end: iso(now + 300 * HOUR) } },
        onDemandEnabled: false,
        subscriptionTier: 'SuperGrok',
      }),
    })
    expect(t.bridge.quota?.()).toBeUndefined()
    expect(received(await t.log(), '_x.ai/billing')).toHaveLength(0)
    const first = await t.start('echo hi')
    await vi.waitFor(() => expect(t.bridge.quota?.()).toBeDefined())
    expect(t.bridge.quota!()).toEqual({
      windows: [{ kind: 'billing-period', usedPercent: 82, resetsAt: iso(now + 300 * HOUR) }],
      plan: 'supergrok',
      state: 'near',
      observedAt: expect.any(String),
    })
    await t.send(first.summary.id, 'echo again')
    const log = await t.log()
    expect(received(log, '_x.ai/billing')).toHaveLength(1)
    expect(received(log, '_x.ai/billing')[0]!.params).toEqual({})
    expect(received(log, 'session/prompt')).toHaveLength(2)
  })
})

describe('when someone looks', () => {
  const billing = (now: number) =>
    JSON.stringify({
      config: { creditUsagePercent: 4, currentPeriod: { type: 'weekly', start: iso(now - HOUR), end: iso(now + 100 * HOUR) } },
      subscription_tier: 'SuperGrok',
    })
  const events = (log: LogEntry[], event: string) => log.filter(entry => entry.event === event)

  it('reads models, usage and sessions under each Codex account and resumes on the original one', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-codex-accounts-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    // The fake only serves RPC on stdio and starts no tools or detached children.
    setProcessLister(async () => '')
    cleanups.push(() => setProcessLister(undefined))
    const accounts = [join(root, 'personal'), join(root, 'work')]
    const script = [
      '#!/bin/sh',
      '[ "$1" = --version ] && { echo "codex-cli 0.170.0"; exit 0; }',
      '[ "$1" = login ] && exit 0',
      '[ -d "$CODEX_HOME" ] && [ "$CODEX_HOME" = "$CODEX_SQLITE_HOME" ] || exit 9',
      'export FAKE_ACP_LOG="$CODEX_HOME/rpc.log" FAKE_ACP_MODELS_FILE="$CODEX_HOME/models" FAKE_CODEX_STATE="$CODEX_SQLITE_HOME/threads.json"',
      'FAKE_CODEX_RATE_LIMITS=$(cat "$CODEX_HOME/quota") || exit 9',
      'export FAKE_CODEX_RATE_LIMITS',
      `exec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"`,
    ].join('\n')
    const computers = []
    for (const [index, account] of accounts.entries()) {
      await mkdir(account)
      await writeFile(join(account, 'models'), index === 0 ? 'gpt-fake' : 'gpt-fake-mini')
      await writeFile(
        join(account, 'quota'),
        JSON.stringify({ rateLimits: { primary: { usedPercent: 12 + index, windowDurationMins: 300 } } }),
      )
      computers.push(await computer('codex', 'codex', {}, dir => writeFile(join(dir, 'bin', 'codex'), script), account))
    }
    await Promise.all(
      computers.map(async (t, index) => {
        await t.bridge.readCatalogue!({ auto: true })
        await t.bridge.refreshQuota!()
        expect(t.bridge.quota?.()?.windows[0]?.usedPercent).toBe(12 + index)
        expect(
          t.bridge
            .catalogue?.()
            ?.options.find(option => option.category === 'model')
            ?.options.map(model => model.value),
        ).toEqual([index === 0 ? 'gpt-fake' : 'gpt-fake-mini'])
        const task = await t.start('echo first')
        await t.bridge.close()
        const reopened = await t.open()
        await reopened.prompt(task.summary.id, 'echo second', rid())
        await vi.waitFor(async () => expect((await reopened.detail(task.summary.id)).summary.status).toBe('idle'))
        expect(await readFile(join(accounts[index]!, 'rpc.log'), 'utf8')).toContain('"method":"thread/resume"')
      }),
    )
    expect(computers[0]!.bridge.historyStore!()).not.toBe(computers[1]!.bridge.historyStore!())
  })

  it('reads Codex in a process of its own with no thread and no turn, stops that process, and keeps the figure', async () => {
    const now = Date.now()
    const t = await computer('codex', 'codex', { FAKE_CODEX_RATE_LIMITS: JSON.stringify(codexRead(now)) })
    expect(t.bridge.quotaRead?.()).toBeUndefined()
    const reading = t.bridge.refreshQuota!()
    // A second look while the first reads shares it.
    const again = t.bridge.refreshQuota!()
    expect(t.bridge.quotaRead?.()).toEqual({ running: true })
    await Promise.all([reading, again])
    expect(t.bridge.quota?.()).toMatchObject({
      windows: [{ kind: 'five-hour' }, { kind: 'weekly' }],
      plan: 'plus',
      account: 'p•••@e•••.com',
    })
    expect(t.bridge.quotaRead?.()).toBeUndefined()
    await vi.waitFor(async () => expect(events(await t.log(), 'exit')).toHaveLength(1))
    const log = await t.log()
    expect(events(log, 'start')).toHaveLength(1)
    expect(events(log, 'rate-limits-read')).toHaveLength(1)
    for (const method of ['thread/start', 'thread/resume', 'turn/start']) expect(received(log, method)).toHaveLength(0)

    // Known a moment ago: not asked again, also after the floor; a retry asks.
    t.later(2 * 60_000)
    await t.bridge.refreshQuota!()
    expect(events(await t.log(), 'rate-limits-read')).toHaveLength(1)
    await t.bridge.refreshQuota!({ retry: true })
    expect(events(await t.log(), 'rate-limits-read')).toHaveLength(2)
    // Old: asked again, once the floor has passed.
    t.later(6 * 60_000)
    await t.bridge.refreshQuota!()
    expect(events(await t.log(), 'rate-limits-read')).toHaveLength(3)
  })

  it('asks on the process of a running session rather than starting one', async () => {
    const now = Date.now()
    const t = await computer('codex', 'codex', { FAKE_CODEX_RATE_LIMITS: JSON.stringify(codexRead(now)) })
    expect((await t.start('echo hi')).summary.status).toBe('idle')
    await vi.waitFor(async () => expect(events(await t.log(), 'rate-limits-read')).toHaveLength(1))
    t.later(6 * 60_000)
    await t.bridge.refreshQuota!()
    const log = await t.log()
    expect(events(log, 'rate-limits-read')).toHaveLength(2)
    expect(events(log, 'start')).toHaveLength(1)
  })

  it('says a Codex that is not logged in is not, and a read that fails is failed, in a fixed word only', async () => {
    const t = await computer('codex', 'codex', {
      FAKE_CODEX_LOGGED_OUT: '1',
      FAKE_CODEX_RATE_LIMITS: JSON.stringify(codexRead(Date.now())),
    })
    await t.bridge.refreshQuota!()
    expect(t.bridge.quota?.()).toBeUndefined()
    expect(t.bridge.quotaRead?.()).toEqual({ failed: { at: expect.any(String), reason: 'login' } })
    expect(events(await t.log(), 'rate-limits-read')).toHaveLength(0)
    // Within the floor nothing more starts; a retry waits only ten seconds.
    await t.bridge.refreshQuota!()
    t.later(11_000)
    await t.bridge.refreshQuota!({ retry: true })
    await vi.waitFor(async () => expect(events(await t.log(), 'exit')).toHaveLength(2))
    expect(events(await t.log(), 'start')).toHaveLength(2)
  })

  it('asks Grok Build its billing extension without a session or a prompt', async () => {
    const now = Date.now()
    const t = await computer('fake-agent', 'grok', { FAKE_ACP_BILLING: billing(now) })
    await t.bridge.refreshQuota!()
    expect(t.bridge.quota?.()).toMatchObject({ windows: [{ kind: 'billing-period', usedPercent: 4 }], plan: 'supergrok' })
    await vi.waitFor(async () => expect(events(await t.log(), 'exit')).toHaveLength(1))
    const log = await t.log()
    expect(received(log, '_x.ai/billing')).toHaveLength(1)
    for (const method of ['session/new', 'session/load', 'session/resume', 'session/prompt']) expect(received(log, method)).toHaveLength(0)
  })

  it('reads a program without the request as one that reports only in turns, and does not ask it again for a while', async () => {
    const t = await computer('fake-agent', 'grok', {})
    await t.bridge.refreshQuota!()
    expect(t.bridge.quotaRead?.()).toEqual({ afterTurn: true })
    expect(received(await t.log(), '_x.ai/billing')).toHaveLength(1)
    // Past the look floor, still within the half hour: nothing starts.
    t.later(2 * 60_000)
    await t.bridge.refreshQuota!()
    expect(received(await t.log(), '_x.ai/billing')).toHaveLength(1)
    t.later(30 * 60_000)
    await t.bridge.refreshQuota!()
    expect(received(await t.log(), '_x.ai/billing')).toHaveLength(2)
    expect(t.bridge.quotaRead?.()).toEqual({ afterTurn: true })
  })

  it('gives up on a program that does not answer in time, stops it, and keeps the last figure', async () => {
    const t = await computer('fake-agent', 'grok', { FAKE_ACP_BILLING: 'hang' })
    const started = Date.now()
    await t.bridge.refreshQuota!()
    // The test computer's requests time out after five seconds, which bounds this read too.
    expect(Date.now() - started).toBeLessThan(15_000)
    expect(t.bridge.quotaRead?.()).toEqual({ failed: { at: expect.any(String), reason: 'failed' } })
    await vi.waitFor(async () => expect(events(await t.log(), 'exit')).toHaveLength(1))
  }, 20_000)

  it('runs Antigravity’s own command with no process of the harness, and classifies Gemini API keys and signed-out runs', async () => {
    const now = Date.now()
    const t = await computer('agy', 'antigravity', { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,accept-edits,auto' }, root =>
      agy(root, agyUsage(now)),
    )
    await t.bridge.refreshQuota!()
    expect(t.bridge.quota?.()?.windows).toHaveLength(4)
    expect((await readFile(join(t.root, 'seen'), 'utf8')).trim().split('\n')).toEqual(['-p /usage --output-format json|true'])
    expect(events(await t.log(), 'start')).toHaveLength(0)

    const apiKey = await computer('agy', 'antigravity', { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,accept-edits,auto' }, root =>
      agy(
        root,
        agyError("/usage failed: not available with a Gemini API key; see https://aistudio.google.com/usage for the key's usage"),
        {},
        2,
      ),
    )
    await apiKey.bridge.refreshQuota!()
    expect(apiKey.bridge.quota?.()).toBeUndefined()
    expect(apiKey.bridge.quotaRead?.()).toEqual({ afterTurn: true })

    const signedOut = await computer(
      'agy',
      'antigravity',
      { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,accept-edits,auto' },
      root => agy(root, agyError('authentication required'), {}, 1),
    )
    await signedOut.bridge.refreshQuota!()
    expect(signedOut.bridge.quotaRead?.()).toEqual({ failed: { at: expect.any(String), reason: 'login' } })
  })

  it('asks Claude Agent nothing: its limits come with its turns', async () => {
    const t = await computer('fake-agent', 'claude-agent', CLAUDE)
    expect(t.bridge.quotaRead?.()).toEqual({ afterTurn: true })
    await t.bridge.refreshQuota!()
    expect(await t.log()).toEqual([])
    expect(t.bridge.quotaRead?.()).toEqual({ afterTurn: true })
  })

  it('asks the Host’s own read with no folder, at most once in five minutes, and says when it has no key', async () => {
    const asked: Array<{ cwd?: string }> = []
    let answer: QuotaReport | null = { windows: [], whole: true, balanceCents: 1234, currency: 'CNY', limited: false }
    let ahead = 0
    const t = await dshComputer(() => Date.now() + ahead)
    const bridge = await t.open(async input => {
      asked.push(input.cwd === undefined ? {} : { cwd: input.cwd })
      return answer
    })
    await bridge.refreshQuota!()
    expect(asked).toEqual([{}])
    expect(bridge.quota?.()).toMatchObject({ balanceCents: 1234, currency: 'CNY' })
    // Even a retry waits out the vendor's five minutes.
    ahead += 2 * 60_000
    await bridge.refreshQuota!({ retry: true })
    expect(asked).toHaveLength(1)
    ahead += 4 * 60_000
    answer = null
    await bridge.refreshQuota!()
    expect(asked).toHaveLength(2)
    expect(bridge.quota?.()).toBeUndefined()
    expect(bridge.quotaRead?.()).toEqual({ failed: { at: expect.any(String), reason: 'no-key' } })
  })
})

describe('Claude Agent between figures', () => {
  // As claude-agent-acp 0.101.0 forwarded it on a one-call turn (2026-11-16), and the status-only word it can also send.
  const captured = (now: number) => ({
    status: 'allowed',
    resetsAt: seconds(now + 100 * HOUR),
    rateLimitType: 'seven_day',
    overageStatus: 'rejected',
    overageDisabledReason: 'org_level_disabled',
    isUsingOverage: false,
    unifiedWindows: { seven_day: { utilization: 0.39, resetsAt: seconds(now + 100 * HOUR), status: 'allowed' } },
  })
  const statusOnly = (now: number, status = 'allowed') => ({ status, resetsAt: seconds(now + 100 * HOUR), rateLimitType: 'seven_day' })

  it('keeps the last figure, with its time, when a later word on that window has none', () => {
    const facts = new QuotaFacts()
    const process = {}
    facts.note(process, claudeRateLimit(captured(NOW), NOW)!, NOW)
    facts.note(process, claudeRateLimit(statusOnly(NOW), NOW + HOUR)!, NOW + HOUR)
    expect(facts.snapshot(NOW + HOUR)).toMatchObject({ windows: [{ kind: 'weekly', usedPercent: 39 }], state: 'ok' })
    // A warning without a figure takes the window's status and keeps its figure; the next figure replaces both.
    facts.note(process, claudeRateLimit(statusOnly(NOW, 'allowed_warning'), NOW + 2 * HOUR)!, NOW + 2 * HOUR)
    expect(facts.snapshot(NOW + 2 * HOUR)?.windows).toEqual([
      { kind: 'weekly', usedPercent: 39, resetsAt: iso(NOW + 100 * HOUR), state: 'near' },
    ])
    facts.note(process, claudeRateLimit(statusOnly(NOW), NOW + 3 * HOUR)!, NOW + 3 * HOUR)
    expect(facts.snapshot(NOW + 3 * HOUR)?.windows).toEqual([{ kind: 'weekly', usedPercent: 39, resetsAt: iso(NOW + 100 * HOUR) }])
  })

  it('shows the figure a real turn reported, keeps it through a turn that reports none, and asks nothing when someone looks', async () => {
    const now = Date.now()
    const t = await computer('fake-agent', 'claude-agent', CLAUDE)
    const first = await t.start(`limit ${JSON.stringify(captured(now))}`)
    expect(t.bridge.quota!()).toMatchObject({ windows: [{ kind: 'weekly', usedPercent: 39 }], state: 'ok' })
    await t.send(first.summary.id, `limit ${JSON.stringify(statusOnly(now))}`)
    expect(t.bridge.quota!()).toMatchObject({ windows: [{ kind: 'weekly', usedPercent: 39 }] })
    await t.bridge.refreshQuota!()
    expect(t.bridge.quotaRead?.()).toEqual({ afterTurn: true })
    expect(received(await t.log(), 'session/prompt')).toHaveLength(2)
  })
})

describe('rate-limit reset credits', () => {
  it('parses Codex rateLimitResetCredits with earliest future available expiry and drops vendor text', () => {
    const read = {
      ...codexRead(NOW),
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          {
            id: 'cred_redeemed',
            title: 'Used pass',
            description: 'Vendor text',
            resetType: 'codexRateLimits',
            status: 'redeemed',
            expiresAt: seconds(NOW + 1 * HOUR),
          },
          {
            id: 'cred_other_type',
            title: 'Other pass',
            resetType: 'otherType',
            status: 'available',
            expiresAt: seconds(NOW + 2 * HOUR),
          },
          {
            id: 'cred_past',
            title: 'Expired pass',
            resetType: 'codexRateLimits',
            status: 'available',
            expiresAt: seconds(NOW - 60_000),
          },
          {
            id: 'cred_later',
            title: 'Later pass',
            resetType: 'codexRateLimits',
            status: 'available',
            expiresAt: seconds(NOW + 48 * HOUR),
          },
          {
            id: 'cred_soonest',
            title: 'Soonest pass',
            description: 'Should not leak',
            resetType: 'codexRateLimits',
            status: 'available',
            expiresAt: seconds(NOW + 12 * HOUR),
          },
        ],
      },
    }
    const parsed = codexQuota(read, codexAccount, NOW)!
    expect(parsed.resetCredits).toEqual({ availableCount: 2, expiresAt: iso(NOW + 12 * HOUR) })
    const serialized = JSON.stringify(parsed)
    for (const text of ['cred_soonest', 'Soonest pass', 'Should not leak', 'Vendor text']) {
      expect(serialized).not.toContain(text)
    }

    const zero = codexQuota(
      {
        ...codexRead(NOW),
        rateLimitResetCredits: {
          availableCount: 0,
          credits: [{ resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(NOW + 12 * HOUR) }],
        },
      },
      codexAccount,
      NOW,
    )!
    expect(zero.resetCredits).toEqual({ availableCount: 0 })
  })

  it('expires resetCredits in currentQuota while preserving referential equality when unchanged', () => {
    const base = {
      windows: [{ kind: 'five-hour' as const, usedPercent: 50, resetsAt: iso(NOW + 5 * HOUR) }],
      state: 'ok' as const,
      observedAt: iso(NOW),
      resetCredits: { availableCount: 1, expiresAt: iso(NOW + 2 * HOUR) },
    }
    expect(currentQuota(base, NOW + HOUR)).toBe(base)
    expect(currentQuota(base, NOW + 2 * HOUR)).toEqual({
      ...base,
      resetCredits: { availableCount: 0 },
    })

    const multiple = {
      ...base,
      resetCredits: { availableCount: 3, expiresAt: iso(NOW + 2 * HOUR) },
    }
    expect(currentQuota(multiple, NOW + 2 * HOUR)).toEqual({
      ...multiple,
      resetCredits: { availableCount: 3 },
    })
  })

  it('preserves resetCredits across sparse updates and restarts, keeps expiresAt when background read matches count, and clears on whole omission', () => {
    const facts = new QuotaFacts()
    const detailSource = {}
    const rollingSource = {}
    const bgSource = {}
    const expires = iso(NOW + 10 * HOUR)

    facts.note(
      detailSource,
      {
        windows: [{ kind: 'five-hour', usedPercent: 40, resetsAt: iso(NOW + 2 * HOUR) }],
        whole: true,
        resetCredits: { availableCount: 2, expiresAt: expires },
      },
      NOW,
    )
    // Sparse rolling update on another process preserves resetCredits even though it becomes latest.
    facts.note(
      rollingSource,
      {
        windows: [{ kind: 'five-hour', usedPercent: 55, resetsAt: iso(NOW + 3 * HOUR) }],
      },
      NOW + 1_000,
    )
    expect(facts.snapshot(NOW + 1_000)?.resetCredits).toEqual({ availableCount: 2, expiresAt: expires })

    // Background full read without details (same availableCount) preserves unexpired expiresAt.
    facts.note(
      bgSource,
      {
        windows: [{ kind: 'five-hour', usedPercent: 60, resetsAt: iso(NOW + 3 * HOUR) }],
        whole: true,
        resetCredits: { availableCount: 2 },
      },
      NOW + 2_000,
    )
    expect(facts.snapshot(NOW + 2_000)?.resetCredits).toEqual({ availableCount: 2, expiresAt: expires })

    // Changed availableCount updates and drops stale expiresAt.
    facts.note(
      bgSource,
      {
        windows: [{ kind: 'five-hour', usedPercent: 65, resetsAt: iso(NOW + 3 * HOUR) }],
        whole: true,
        resetCredits: { availableCount: 1 },
      },
      NOW + 3_000,
    )
    expect(facts.snapshot(NOW + 3_000)?.resetCredits).toEqual({ availableCount: 1 })

    // Restores across restart and keeps resetCredits across sparse updates after restored window expires.
    const restored = new QuotaFacts()
    const beforeRestart = {
      ...facts.snapshot(NOW + 3_000)!,
      resetCredits: { availableCount: 1, expiresAt: iso(NOW + 4 * HOUR) },
    }
    restored.restore(beforeRestart)
    expect(restored.snapshot(NOW + 3_000)?.resetCredits).toEqual({ availableCount: 1, expiresAt: iso(NOW + 4 * HOUR) })
    restored.note(rollingSource, { windows: [{ kind: 'weekly', usedPercent: 10, resetsAt: iso(NOW + 20 * HOUR) }] }, NOW + 3_500)
    expect(restored.snapshot(NOW + 3_500 + 3 * HOUR)?.resetCredits).toEqual({ availableCount: 1, expiresAt: iso(NOW + 4 * HOUR) })
    expect(restored.snapshot(NOW + 4 * HOUR)?.resetCredits).toEqual({ availableCount: 0 })

    // Full read omitting resetCredits clears it across sources.
    restored.note(bgSource, { windows: [{ kind: 'weekly', usedPercent: 12, resetsAt: iso(NOW + 20 * HOUR) }], whole: true }, NOW + 5 * HOUR)
    expect(restored.snapshot(NOW + 5 * HOUR)?.resetCredits).toBeUndefined()
  })

  it('exposes resetQuota only on Codex bridges and redeems passes idempotently via fake-codex-app-server', async () => {
    const nonCodex = await computer('fake-agent', 'grok', {})
    expect(nonCodex.driver.capabilities?.models?.quotaReset).toBeUndefined()
    expect(nonCodex.bridge.resetQuota).toBeUndefined()

    const now = Date.now()
    const limitsFileRoot = await realpath(await mkdtemp(join(tmpdir(), 'latch-codex-reset-file-')))
    cleanups.push(() => rm(limitsFileRoot, { recursive: true, force: true }))
    const limitsFile = join(limitsFileRoot, 'limits.json')
    const writeLimits = (overrides: Record<string, unknown> = {}) =>
      writeFile(
        limitsFile,
        JSON.stringify({
          ...codexRead(now),
          rateLimits: {
            ...codexRead(now).rateLimits,
            primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
            secondary: { usedPercent: 85, windowDurationMins: 10080, resetsAt: seconds(now + 100 * HOUR) },
            rateLimitReachedType: 'rate_limit_reached',
          },
          rateLimitsByLimitId: {
            codex: {
              ...codexRead(now).rateLimitsByLimitId.codex,
              primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: seconds(now + 2 * HOUR) },
              secondary: { usedPercent: 85, windowDurationMins: 10080, resetsAt: seconds(now + 100 * HOUR) },
              rateLimitReachedType: 'rate_limit_reached',
            },
          },
          rateLimitResetCredits: {
            availableCount: 2,
            credits: [
              { id: 'c1', resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(now + 24 * HOUR) },
              { id: 'c2', resetType: 'codexRateLimits', status: 'available', expiresAt: seconds(now + 72 * HOUR) },
            ],
          },
          ...overrides,
        }),
      )
    await writeLimits()

    const t = await computer('codex', 'codex', { FAKE_CODEX_RATE_LIMITS_FILE: limitsFile })
    expect(t.driver.capabilities?.models?.quotaReset).toBe(true)
    expect(typeof t.bridge.resetQuota).toBe('function')

    let beforeCount = 0
    const key1 = '11111111-1111-4111-8111-111111111111'
    const first = await t.bridge.resetQuota!({
      idempotencyKey: key1,
      before: async () => {
        beforeCount++
      },
    })
    expect(beforeCount).toBe(1)
    expect(first.outcome).toBe('reset')
    expect(first.quota).toMatchObject({
      windows: [
        { kind: 'five-hour', usedPercent: 0 },
        { kind: 'weekly', usedPercent: 0 },
      ],
      state: 'ok',
      resetCredits: { availableCount: 1, expiresAt: iso(now + 72 * HOUR) },
    })
    expect(t.bridge.quota!()).toEqual(first.quota)

    const log = await t.log()
    expect(received(log, 'thread/start')).toHaveLength(0)
    expect(received(log, 'turn/start')).toHaveLength(0)
    expect(log.filter(entry => entry.event === 'rate-limit-reset-consume')).toHaveLength(1)

    // Duplicate idempotency key returns already-redeemed without consuming second credit.
    const dup = await t.bridge.resetQuota!({ idempotencyKey: key1 })
    expect(dup.outcome).toBe('already-redeemed')
    expect(dup.quota?.resetCredits?.availableCount).toBe(1)

    // Nothing to reset when windows are already 0 and not rate-limited.
    const key2 = '22222222-2222-4222-8222-222222222222'
    const nothing = await t.bridge.resetQuota!({ idempotencyKey: key2 })
    expect(nothing.outcome).toBe('nothing-to-reset')
    expect(nothing.quota?.resetCredits?.availableCount).toBe(1)

    // No credit when availableCount is 0.
    await writeLimits({ rateLimitResetCredits: { availableCount: 0, credits: [] } })
    const key3 = '33333333-3333-4333-8333-333333333333'
    const noCredit = await t.bridge.resetQuota!({ idempotencyKey: key3 })
    expect(noCredit.outcome).toBe('no-credit')
    expect(noCredit.quota?.resetCredits).toEqual({ availableCount: 0 })
  })

  it('maps signed-out, unsupported, and timeout failures on bridge.resetQuota', async () => {
    const signedOut = await computer('codex', 'codex', {
      FAKE_CODEX_LOGGED_OUT: '1',
      FAKE_CODEX_RATE_LIMITS: JSON.stringify(codexRead(Date.now())),
    })
    await expect(signedOut.bridge.resetQuota!({ idempotencyKey: '44444444-4444-4444-8444-444444444444' })).rejects.toMatchObject({
      status: 409,
      code: 'agent-auth-required',
    })

    const unsupported = await computer('codex', 'codex', {})
    await expect(unsupported.bridge.resetQuota!({ idempotencyKey: '55555555-5555-4555-8555-555555555555' })).rejects.toMatchObject({
      status: 501,
      code: 'quota-reset-unsupported',
    })

    const slow = await computer('codex', 'codex', {
      FAKE_CODEX_RATE_LIMITS: JSON.stringify({
        ...codexRead(Date.now()),
        _consumeDelayMs: 7_000,
      }),
    })
    await expect(slow.bridge.resetQuota!({ idempotencyKey: '66666666-6666-4666-8666-666666666666' })).rejects.toMatchObject({
      status: 504,
      code: 'agent-timeout',
    })
  }, 15_000)
})

describe('standard ACP quota/status and OpenCode 2.6+ usage limits', () => {
  it('maps ACP quota/status pools and balances without leaking vendor prose or URLs', () => {
    const resets5h = iso(NOW + 2 * HOUR)
    const resetsWeek = iso(NOW + 120 * HOUR)
    const report = acpQuota(
      {
        pools: [
          {
            poolId: 'plan',
            label: 'Vendor prose label',
            description: 'Upgrade at https://vendor.example',
            url: 'https://vendor.example/billing',
            state: 'available',
            meters: [
              { meterId: 'm1', label: '5h', usedPercent: 42.64, window: 'PT5H', resetsAt: resets5h, status: 'ok' },
              { meterId: 'm2_opus', used: 90, limit: 100, unit: 'requests', window: 'P7D', resetsAt: resetsWeek, status: 'warning' },
              { meterId: 'm3', remaining: 25, limit: 100, window: 'PT2H', resetsAt: resets5h },
            ],
          },
          {
            poolId: 'prepaid',
            state: 'available',
            meters: [{ meterId: 'bal', remaining: 18.75, unit: 'USD' }],
          },
          {
            poolId: 'disabled',
            state: 'unavailable',
            meters: [{ meterId: 'ignored', usedPercent: 100, window: 'P1M', status: 'exceeded' }],
          },
        ],
      },
      NOW,
    )
    expect(report).toEqual({
      windows: [
        { kind: 'five-hour', usedPercent: 42.6, resetsAt: resets5h },
        { kind: 'weekly-opus', usedPercent: 90, resetsAt: resetsWeek, state: 'near' },
        { kind: 'rolling', windowMinutes: 120, usedPercent: 75, resetsAt: resets5h },
      ],
      whole: true,
      balanceCents: 1875,
      currency: 'USD',
      limited: false,
    })
    expect(JSON.stringify(report)).not.toContain('vendor.example')
    expect(acpQuota({ pools: [] }, NOW)).toBeNull()
    expect(acpQuota({}, NOW)).toBeUndefined()
  })

  it('maps OpenCode 2.6+ UsageLimits.Info Go windows and spend budgets, and declares quota on OpenCode direct wire', () => {
    const resets5h = iso(NOW + 3 * HOUR)
    const resetsWeek = iso(NOW + 96 * HOUR)
    const resetsMonth = iso(NOW + 400 * HOUR)
    expect(
      opencodeQuota(
        {
          data: {
            go: {
              rolling: { percent: 24.5, limited: false, resetsAt: resets5h },
              weekly: { percent: 81.2, limited: false, resetsAt: resetsWeek },
              monthly: { percent: 100, limited: true, resetsAt: resetsMonth },
            },
            budgets: [{ limit: 50, spent: 10, picked: true, resetsAt: resetsMonth }],
          },
        },
        NOW,
      ),
    ).toEqual({
      windows: [
        { kind: 'five-hour', usedPercent: 24.5, resetsAt: resets5h },
        { kind: 'weekly', usedPercent: 81.2, resetsAt: resetsWeek },
        { kind: 'billing-period', usedPercent: 100, resetsAt: resetsMonth, state: 'limited' },
      ],
      whole: true,
      plan: 'go',
      limited: true,
    })
    expect(
      opencodeQuota(
        {
          data: {
            go: null,
            budgets: [{ limit: 200, spent: 50, picked: true, resetsAt: resetsMonth }],
          },
        },
        NOW,
      ),
    ).toEqual({
      windows: [{ kind: 'billing-period', usedPercent: 25, resetsAt: resetsMonth }],
      whole: true,
      limited: false,
    })
    expect(opencodeQuota({ data: null }, NOW)).toBeNull()

    const opencodePreset = AGENT_PRESETS.find(item => item.id === 'opencode')!
    expect(presetOffer(opencodePreset).capabilities.models.quota).toBe(true)
  })

  it('queries ACP quota/status and applies quota/status_update on an agent advertising agentCapabilities.quota', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-acp-quota-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ws = join(await realpath(root), 'ws')
    await mkdir(ws)
    const dataDir = join(root, 'data')
    const tmpRoot = join(root, 'tmp')
    await mkdir(tmpRoot, { mode: 0o700 })
    const logFile = join(root, 'agent.log')
    const record: AgentRecord = {
      id: 'custom-acp',
      name: 'Custom ACP',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_LOG: logFile, FAKE_ACP_QUOTA_STATUS: '1' },
      enabled: true,
    }
    let driver!: HarnessDriver
    const disposers: Array<() => void | Promise<void>> = []
    await createAcpAgentPlugin(record, {
      cancelGraceMs: 500,
      stopGraceMs: 200,
      restartDelayMs: 0,
      requestTimeoutMs: 5_000,
      log: () => {},
    }).activate({
      registerHarness: item => {
        driver = item
      },
      registerProvider: () => {},
      registerTool: () => {},
      registerClientPanel: () => {},
      registerSkill: () => {},
      registerTransport: () => {},
      registerModelService: () => {},
      registerHarnessOffer: () => {},
      registerMethod: () => {},
      findCommand: () => undefined,
      settings: { get: () => undefined, secret: () => undefined },
      registerUiPanel: () => {},
      onDispose: fn => void disposers.push(fn),
    })
    cleanups.push(async () => {
      for (const fn of disposers.reverse()) await fn()
    })
    const bridge = driver.create({
      dataDir,
      workspaceRoot: ws,
      tmpRoot,
      providerId: 'unused',
      registry: {
        acquire() {
          throw new Error('unused')
        },
      },
      securityEvent: () => {},
    })
    cleanups.push(() => bridge.close())
    await bridge.start()

    const { launchHash } = await bridge.launchPreview!({ cwd: ws })
    const { sessionId } = await bridge.createTask({ prompt: 'echo quota', requestId: 'q-1', expectedLaunchHash: launchHash })
    await vi.waitFor(async () => {
      expect((await bridge.detail(sessionId)).summary.status).toBe('idle')
      expect(bridge.quota!()).toMatchObject({
        balanceCents: 1450,
        currency: 'USD',
        state: 'near',
        windows: [
          { kind: 'five-hour', usedPercent: 35.4 },
          { kind: 'weekly', usedPercent: 82, state: 'near' },
        ],
      })
    })
    expect(JSON.stringify(bridge.quota!())).not.toContain('vendor.example')

    // Empty pools in `quota/status_update` clears stored quota.
    await bridge.prompt(sessionId, 'quota-push empty', 'q-2')
    await vi.waitFor(async () => {
      expect((await bridge.detail(sessionId)).summary.status).toBe('idle')
      expect(bridge.quota!()).toBeUndefined()
    })
  })
})
