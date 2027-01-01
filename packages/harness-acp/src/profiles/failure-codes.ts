/**
 * What a failed turn's error was about, by the kind the Harness itself names in it and never by its words: an error that
 * names none keeps its words and gets no code.
 */
import type { RpcError } from '../protocol.ts'
import { isRecord } from '../wires/process.ts'

/** `usage-limited`: the account's own limit. A service that limits or fails this request only is `service-busy`. */
export type FailureCode = 'usage-limited' | 'context-full' | 'service-busy'

const codes = (entries: Readonly<Partial<Record<FailureCode, readonly string[]>>>): ReadonlyMap<unknown, FailureCode> =>
  new Map(Object.entries(entries).flatMap(([code, kinds]) => kinds.map(kind => [kind, code as FailureCode] as const)))

const field = (error: RpcError, name: string): unknown => (isRecord(error.data) ? error.data[name] : undefined)

const serviceFailed = (status: unknown) => typeof status === 'number' && (status === 429 || status >= 500)

/** `CodexErrorInfo` of app-server 0.180. */
const CODEX = codes({
  'usage-limited': [
    'usageLimitExceeded',
    'apiKeySpendLimitExceeded',
    'projectSpendLimitExceeded',
    'organizationSpendLimitExceeded',
    'gatewaySpendLimitExceeded',
  ],
  'context-full': ['contextWindowExceeded'],
  'service-busy': ['rateLimitExceeded', 'serverOverloaded', 'flexUnavailable', 'internalServerError'],
})
/** The ones that carry the service's status, null where the connection itself failed. */
const CODEX_CONNECTION = [
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
] as const

export function codexFailure(error: RpcError): FailureCode | undefined {
  const info = field(error, 'codexErrorInfo')
  if (!isRecord(info)) return CODEX.get(info)
  const connection = CODEX_CONNECTION.map(kind => info[kind]).find(isRecord)
  return connection && (connection.httpStatusCode == null || serviceFailed(connection.httpStatusCode)) ? 'service-busy' : undefined
}

/** `SDKAssistantMessageError` and `TerminalReason` of the Agent SDK, as the direct wire and the adapter pass them on. */
const CLAUDE = codes({ 'usage-limited': ['billing_error'], 'service-busy': ['rate_limit', 'overloaded', 'server_error'] })

export function claudeFailure(error: RpcError): FailureCode | undefined {
  if (field(error, 'terminalReason') === 'prompt_too_long') return 'context-full'
  const kind = field(error, 'errorKind')
  const limit = field(error, 'rateLimit')
  return kind === 'rate_limit' && isRecord(limit) && limit.status === 'rejected' ? 'usage-limited' : CLAUDE.get(kind)
}

/** `data.errorName` of OpenCode 2.7's ACP server; it names no kind for a context that is full. */
const OPENCODE = codes({
  'usage-limited': ['provider.quota'],
  'service-busy': ['provider.rate-limit', 'provider.internal', 'provider.transport', 'provider.timeout'],
})

export const openCodeFailure = (error: RpcError): FailureCode | undefined => OPENCODE.get(field(error, 'errorName'))

/** Grok 1.0.100 answers any 429 with a code of its own, an exhausted quota too, and gives the status of the others. */
export function grokFailure(error: RpcError): FailureCode | undefined {
  const status = field(error, 'http_status')
  if (status === 402) return 'usage-limited'
  return (error.code === -32003 && error.message === 'Rate limited') || serviceFailed(status) ? 'service-busy' : undefined
}
