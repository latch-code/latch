import { expect, it } from 'vitest'
import { RPC, RpcError } from '../src/protocol.ts'
import { claudeFailure, codexFailure, grokFailure, openCodeFailure } from '../src/profiles/failure-codes.ts'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

const internal = (data: unknown) => new RpcError(RPC.internal, 'failed', data)

it.each([
  ['usageLimitExceeded', 'usage-limited'],
  ['organizationSpendLimitExceeded', 'usage-limited'],
  ['contextWindowExceeded', 'context-full'],
  ['serverOverloaded', 'service-busy'],
  ['rateLimitExceeded', 'service-busy'],
  [{ httpConnectionFailed: { httpStatusCode: 529 } }, 'service-busy'],
  [{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, 'service-busy'],
  [{ responseStreamDisconnected: { httpStatusCode: null } }, 'service-busy'],
  // The request itself was refused, which sending it again does not change.
  [{ httpConnectionFailed: { httpStatusCode: 400 } }, undefined],
  ['sessionBudgetExceeded', undefined],
  ['other', undefined],
  [{ constructor: {} }, undefined],
  [null, undefined],
])('reads Codex’s %j as %s', (codexErrorInfo, code) => {
  expect(codexFailure(internal({ codexErrorInfo }))).toBe(code)
})

it('takes no code from the words of an error', () => {
  for (const read of [codexFailure, claudeFailure, openCodeFailure, grokFailure])
    for (const data of [undefined, 'usageLimitExceeded', { message: 'rate limit: 429, context window exceeded' }])
      expect(read(new RpcError(RPC.internal, 'You hit your usage limit. prompt is too long', data))).toBeUndefined()
})

/** What the fake agent needs to pass for each. */
const FIXTURE: Partial<Record<string, Record<string, string>>> = {
  opencode: { FAKE_ACP_CONFIG: 'legacy' },
  'claude-agent': { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,plan', FAKE_ACP_VERSION: '0.101.0' },
}
const soon = () => Math.floor(Date.now() / 1000) + 3600
it.each([
  // OpenCode 2.7.0, Grok 1.0.100 and Claude Code 2.1.358, as each answered a fake model service.
  ['opencode', -32003, { service: 'session', errorName: 'provider.quota', status: 402 }, 'usage-limited', false],
  ['opencode', -32603, { service: 'session', errorName: 'provider.rate-limit', status: 429 }, 'service-busy', false],
  ['opencode', -32603, { service: 'session', errorName: 'provider.invalid-request', status: 400 }, undefined, false],
  ['grok', -32003, 'API error (status 429 Too Many Requests): requests: Rate limit reached', 'service-busy', false],
  ['grok', -32603, { message: 'API error (status 402 Payment Required)', http_status: 402 }, 'usage-limited', false],
  ['grok', -32603, { message: 'API error (status 529): Overloaded', http_status: 529 }, 'service-busy', false],
  ['grok', -32603, { message: 'API error (status 400 Bad Request)', http_status: 400 }, undefined, false],
  ['claude-agent', -32603, { errorKind: 'rate_limit' }, 'service-busy', false],
  [
    'claude-agent',
    -32603,
    { errorKind: 'rate_limit', rateLimit: { status: 'rejected', rateLimitType: 'overage' } },
    'usage-limited',
    false,
  ],
  [
    'claude-agent',
    -32603,
    { errorKind: 'rate_limit', rateLimit: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: soon() } },
    'usage-limited',
    true,
  ],
  ['claude-agent', -32603, { errorKind: 'server_error' }, 'service-busy', false],
  ['claude-agent', -32603, { errorKind: 'invalid_request', terminalReason: 'prompt_too_long' }, 'context-full', false],
  ['claude-agent', -32603, { errorKind: 'invalid_request' }, undefined, false],
])('records what %s’s error %i was about: %j', async (presetId, code, data, errorCode, timed) => {
  const { open, start } = await fakeAgent(FIXTURE[presetId], {}, { presetId })
  const bridge = await open()
  const message = code === -32003 && presetId === 'grok' ? 'Rate limited' : 'It went wrong'
  const detail = await settled(bridge, await start(bridge, `steps ${JSON.stringify([{ error: { code, message, data } }])}`))
  const last = detail.messages.at(-1)!
  expect(last).toMatchObject({ role: 'system', state: 'failed' })
  expect(last.text).toContain('Fake 返回错误：')
  expect(last.errorCode).toBe(errorCode)
  expect(last.resetsAt !== undefined && Date.parse(last.resetsAt) > Date.now()).toBe(timed)
})
