import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    retry: '重试',
    harness: '打开设置 › Harness',
    model: '换个模型',
    account: '换账号',
    providers: '打开设置 › 模型服务',
    continue: '在新会话中继续',
    reseed: '带文字记录重新开始',
    'continue-turn': '继续生成',
  },
  {
    retry: 'Retry',
    harness: 'Open Settings › Harness',
    model: 'Choose another model',
    account: 'Switch account',
    providers: 'Open Settings › Model services',
    continue: 'Continue in new session',
    reseed: 'Start over with a text record',
    'continue-turn': 'Continue generating',
  },
)
/**
 * The one next step a failure offers, chosen by the error code the Host recorded or answered with (`Message.errorCode`,
 * `ApiError.code`). The failure's own text is the reason; an unknown or absent code offers 重试.
 */
export type FailureAction = 'retry' | 'harness' | 'model' | 'providers' | 'continue' | 'reseed' | 'continue-turn' | 'none'
/**
 * The steps a device takes rather than resend the turn: open something here, (`reseed`) start a new native session on
 * the account the session runs as with the Host's text record, or (`continue-turn`) continue a truncated turn in place.
 */
export type FailureStep = 'harness' | 'model' | 'providers' | 'reseed' | 'continue-turn'

/** The Harness's command, version or definition stopped it: the fix is in 设置 › Harness. */
const HARNESS = new Set([
  'agent-not-found',
  'agent-start-failed',
  'agent-paused',
  'agent-handshake-timeout',
  'agent-env-reserved',
  'agent-folders-unsupported',
  'agent-definition-changed',
  'harness-version-unsupported',
  'harness-folder-limit',
  'login-program-changed',
])
/** This model cannot answer this: another one can. */
const MODEL = new Set([
  'model-unavailable',
  'model-route-unavailable',
  'model-route-changed',
  'model-vision-unsupported',
  'attachments-unsupported',
  'effort-unavailable',
  'chat-tools-disabled',
  'http-404',
])
/** The model service refused the key, or Latch may not reach it: the fix is in 设置 › 模型服务. */
const PROVIDERS = new Set(['egress-denied', 'invalid-url', 'model-gateway-unavailable', 'http-401', 'http-403'])
/** This session cannot go on as it is; a new one from its record can. */
const CONTINUE = new Set(['context-full', 'harness-session-lost', 'permission-drift', 'project-config-changed', 'l3-confirmation-missing'])
/**
 * The agent refused its own record of the session after an account move (Codex's encrypted reasoning, Claude's thinking
 * signatures): a new native session with the text record goes on.
 */
const RESEED = new Set(['native-session-rejected'])
/** Output hit single-turn length or turn-request limit: continue generating in the same session without discarding partial output. */
const CONTINUE_TURN = new Set(['model-incomplete'])
/** Already offered elsewhere: the project recovery panel, or nothing can be sent here. */
const NONE = new Set(['workspace-changed', 'session-read-only', 'agent-deleted'])

export function failureAction(code: string | undefined): FailureAction {
  if (code === undefined) return 'retry'
  if (HARNESS.has(code)) return 'harness'
  if (MODEL.has(code)) return 'model'
  if (PROVIDERS.has(code)) return 'providers'
  if (CONTINUE.has(code)) return 'continue'
  if (RESEED.has(code)) return 'reseed'
  if (CONTINUE_TURN.has(code)) return 'continue-turn'
  if (NONE.has(code)) return 'none'
  return 'retry'
}

/**
 * A used-up account (`usage-limited`) has two ways on: what goes on now, which opens the model panel, and after it what
 * sends the turn again once the limit ends (`failureAction` says 重试 for it).
 */
export const limitStepLabel = (otherAccount: boolean): string => (otherAccount ? COPY.account : COPY.model)

export const FAILURE_ACTION_LABEL: Record<Exclude<FailureAction, 'none'>, string> = {
  get retry() {
    return COPY.retry
  },
  get harness() {
    return COPY.harness
  },
  get model() {
    return COPY.model
  },
  get providers() {
    return COPY.providers
  },
  get continue() {
    return COPY.continue
  },
  get reseed() {
    return COPY.reseed
  },
  get 'continue-turn'() {
    return COPY['continue-turn']
  },
}
