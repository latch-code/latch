import type { EdgeEnv, EdgePlatform, EdgeRequest, EdgeResponse } from './platform.ts'

const MAX_PUSH_BODY_BYTES = 4096
const JWT_LIFETIME_MS = 45 * 60_000
const DEVICE_TOKEN_RE = /^(?:[a-f0-9]{2}){16,256}$/iu
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const TICKET_RE = /^[A-Za-z0-9_-]{16,80}$/u
const TOPIC_RE = /^[A-Za-z0-9.-]{3,128}(\.push-type\.liveactivity)?$/u
const COLLAPSE_RE = /^[A-Za-z0-9._:-]{1,64}$/u
const SEALED_SESSION_RE = /^[A-Za-z0-9+/=]{40,768}$/u

export type EdgePushAttention = 'approval' | 'question' | 'completed' | 'failed'
export type EdgePushKind = 'alert' | 'live-activity-start' | 'live-activity-end' | 'badge-sync' | 'dismiss'
const MAX_DISMISS_TICKETS = 16

const ALLOWED_DETAILS = new Set([
  'elevated',
  'plan-approval',
  'proposal-ready',
  'stuck',
  'login-required',
  'process-exited',
  'turn-ended',
  'unknown-outcome',
  'schedule-paused',
  'schedule-result',
  'team-ready',
  'pr-feedback',
  'host-stopped',
])

const AGENT_NAMES: Readonly<Record<string, string>> = {
  codex: 'Codex',
  'claude-agent': 'Claude Agent',
  pi: 'pi',
  opencode: 'OpenCode',
  dsh: 'DeepSeek Harness',
  qwen: 'Qwen Code',
  goose: 'goose',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
  grok: 'Grok Build',
  copilot: 'GitHub Copilot',
}

const ALLOWED_OPERATIONS = new Set([
  'readFile',
  'editFile',
  'deleteFile',
  'moveFile',
  'search',
  'runCommand',
  'fetch',
  'allowNetwork',
  'grantAccess',
  'provideInput',
  'reviewPlan',
])
const ALLOWED_MANIFESTS = new Set(['package.json', 'Package.swift', 'pyproject.toml', 'Cargo.toml', 'go.mod'])
const ALLOWED_COMMANDS = new Set([
  'pnpm test',
  'pnpm check:quick',
  'npm test',
  'swift test',
  'swift test --parallel',
  'git status',
  'git status --short',
  'git diff',
  'git diff --stat',
  'cargo test',
  'go test ./...',
  'python -m pytest',
])
const ALLOWED_FILE_TYPES = new Set(['Swift', 'TypeScript', 'JavaScript', 'Python', 'Rust', 'Go', 'JSON', 'Markdown', 'TOML', 'YAML'])
const ALLOWED_FILE_CHANGES = new Set(['create', 'modify'])
const PREVIEW_KEYS = new Set([
  'approvalOperation',
  'approvalManifest',
  'approvalCommand',
  'approvalTargetCount',
  'approvalFileType',
  'approvalFileChange',
  'approvalAgent',
  'approvalRisk',
  'approvalOutsideSandbox',
])

export interface EdgePushRequest {
  deviceToken: string
  topic?: string
  environment?: 'production' | 'sandbox'
  kind: EdgePushKind
  attention?: EdgePushAttention
  ticket?: string
  route?: string
  detail?: string
  agent?: string
  badge?: number
  collapseId?: string
  ttlSeconds?: number
  approvalPreview?: Record<string, unknown>
  approvalSession?: string
  alertSession?: string
  tickets?: string[]
}

const DEFAULT_TTL_SECONDS: Record<EdgePushAttention, number> = {
  approval: 3_600,
  question: 3_600,
  completed: 86_400,
  failed: 86_400,
}

const INVALID_TOKEN_REASONS = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'])

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i
  return table
})()

function base64UrlEncode(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!
    const has1 = i + 1 < bytes.length
    const has2 = i + 2 < bytes.length
    const b1 = has1 ? bytes[i + 1]! : 0
    const b2 = has2 ? bytes[i + 2]! : 0
    const triple = (b0 << 16) | (b1 << 8) | b2
    out += B64_ALPHABET[(triple >>> 18) & 63]!
    out += B64_ALPHABET[(triple >>> 12) & 63]!
    if (has1) out += B64_ALPHABET[(triple >>> 6) & 63]!
    if (has2) out += B64_ALPHABET[triple & 63]!
  }
  return out.replaceAll('+', '-').replaceAll('/', '_')
}

function base64Decode(input: string): Uint8Array {
  const clean = input.replace(/\s+/gu, '').replace(/=+$/u, '')
  if (clean.length % 4 === 1) throw new Error('Invalid base64 length')
  const outLen = Math.floor((clean.length * 3) / 4)
  const out = new Uint8Array(outLen)
  let pos = 0
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i)
    const c1 = clean.charCodeAt(i + 1)
    const c2 = i + 2 < clean.length ? clean.charCodeAt(i + 2) : -1
    const c3 = i + 3 < clean.length ? clean.charCodeAt(i + 3) : -1
    const v0 = c0 < 128 ? B64_LOOKUP[c0]! : -1
    const v1 = c1 < 128 ? B64_LOOKUP[c1]! : -1
    const v2 = c2 === -1 ? 0 : c2 < 128 ? B64_LOOKUP[c2]! : -1
    const v3 = c3 === -1 ? 0 : c3 < 128 ? B64_LOOKUP[c3]! : -1
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new Error('Invalid base64 character')
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3
    out[pos++] = (triple >>> 16) & 0xff
    if (c2 !== -1) out[pos++] = (triple >>> 8) & 0xff
    if (c3 !== -1) out[pos++] = triple & 0xff
  }
  return out
}

function pemToPkcs8(pem: string): Uint8Array {
  const normalized = pem
    .replace(/\\n/gu, '\n')
    .replace(/-----[A-Z0-9 ]+-----/gu, '')
    .replace(/\s+/gu, '')
  return base64Decode(normalized)
}

function utf8(text: string): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00)
        i++
      }
    }
    if (code < 0x80) {
      out.push(code)
    } else if (code < 0x800) {
      out.push(0xc0 | (code >>> 6), 0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >>> 12), 0x80 | ((code >>> 6) & 0x3f), 0x80 | (code & 0x3f))
    } else {
      out.push(0xf0 | (code >>> 18), 0x80 | ((code >>> 12) & 0x3f), 0x80 | ((code >>> 6) & 0x3f), 0x80 | (code & 0x3f))
    }
  }
  return new Uint8Array(out)
}

function decodeUtf8Strict(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let out = ''
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i++]!
    if (b0 < 0x80) {
      out += String.fromCharCode(b0)
    } else if ((b0 & 0xe0) === 0xc0) {
      const b1 = bytes[i++]
      if (b1 === undefined || (b1 & 0xc0) !== 0x80) throw new Error('Invalid UTF-8')
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f)
      if (cp < 0x80) throw new Error('Overlong UTF-8')
      out += String.fromCharCode(cp)
    } else if ((b0 & 0xf0) === 0xe0) {
      const b1 = bytes[i++],
        b2 = bytes[i++]
      if (b1 === undefined || b2 === undefined || (b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) throw new Error('Invalid UTF-8')
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) throw new Error('Invalid UTF-8')
      out += String.fromCharCode(cp)
    } else if ((b0 & 0xf8) === 0xf0) {
      const b1 = bytes[i++],
        b2 = bytes[i++],
        b3 = bytes[i++]
      if (b1 === undefined || b2 === undefined || b3 === undefined || (b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80)
        throw new Error('Invalid UTF-8')
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)
      if (cp < 0x10000 || cp > 0x10ffff) throw new Error('Invalid UTF-8')
      out += String.fromCodePoint(cp)
    } else {
      throw new Error('Invalid UTF-8')
    }
  }
  return out
}

function closedAlertBody(attention: EdgePushAttention, detail: string | undefined): string {
  if (attention === 'approval') {
    if (detail === 'elevated') return '有一个高风险审批等你确认，解锁后查看。'
    if (detail === 'plan-approval') return '实现方案已就绪，解锁后确认。'
    if (detail === 'proposal-ready') return '团队分工草案待确认，解锁后查看。'
    return '有审批等你处理，解锁后查看。'
  }
  if (attention === 'question') {
    if (detail === 'stuck') return '一个会话遇到阻塞，点按处理。'
    return 'Agent 有问题等你回答。'
  }
  if (attention === 'completed') {
    if (detail === 'schedule-result') return '定时任务已完成，点按查看结果。'
    if (detail === 'team-ready') return '团队本轮已完成汇总，点按查看结果。'
    if (detail === 'pr-feedback') return 'PR 有新反馈，点按查看。'
    return '一个会话已完成，点按查看结果。'
  }
  if (detail === 'login-required') return '一个会话需要重新登录才能继续。'
  if (detail === 'process-exited') return 'Agent 进程意外退出，点按查看。'
  if (detail === 'turn-ended') return '一个会话回合意外中断，点按查看。'
  if (detail === 'unknown-outcome') return '一个会话有结果未知待核对。'
  if (detail === 'schedule-paused') return '定时任务已暂停，点按检查。'
  if (detail === 'host-stopped') return 'Latch 重启打断了一个会话，点按查看。'
  return '一个会话需要你查看。'
}

function closedAlertSubtitle(attention: EdgePushAttention, detail: string | undefined, agent: string | undefined): string {
  const agentName = agent ? AGENT_NAMES[agent] : undefined
  if (attention === 'approval') {
    if (detail === 'elevated') return '高风险审批'
    if (detail === 'plan-approval') return '方案待确认'
    if (detail === 'proposal-ready') return '分工待确认'
    return agentName ? `${agentName} · 待审批` : '待审批'
  }
  if (attention === 'question') {
    if (detail === 'stuck') return '会话遇阻'
    return agentName ? `${agentName} · 提问` : 'Agent 提问'
  }
  if (attention === 'completed') {
    if (detail === 'schedule-result') return '定时任务已完成'
    if (detail === 'team-ready') return '团队已完成汇总'
    if (detail === 'pr-feedback') return 'PR 有新反馈'
    return agentName ? `${agentName} · 已完成` : '会话已完成'
  }
  if (detail === 'login-required') return '需要重新登录'
  if (detail === 'process-exited') return '进程异常退出'
  if (detail === 'turn-ended') return '回合意外中断'
  if (detail === 'unknown-outcome') return '结果待核对'
  if (detail === 'schedule-paused') return '定时任务已暂停'
  if (detail === 'host-stopped') return '被 Latch 重启打断'
  return agentName ? `${agentName} · 执行异常` : '执行异常'
}

function alertCategory(attention: EdgePushAttention): string {
  if (attention === 'approval') return 'latch.pending.approval'
  if (attention === 'question') return 'latch.pending.question'
  if (attention === 'completed') return 'latch.session.ready'
  return 'latch.session.problem'
}

function parseApprovalPreview(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) if (!PREVIEW_KEYS.has(key)) return undefined
  if (typeof obj.approvalOperation !== 'string' || !ALLOWED_OPERATIONS.has(obj.approvalOperation)) return undefined
  if (obj.approvalManifest !== undefined && (typeof obj.approvalManifest !== 'string' || !ALLOWED_MANIFESTS.has(obj.approvalManifest)))
    return undefined
  if (obj.approvalCommand !== undefined && (typeof obj.approvalCommand !== 'string' || !ALLOWED_COMMANDS.has(obj.approvalCommand)))
    return undefined
  if (
    obj.approvalTargetCount !== undefined
    && (typeof obj.approvalTargetCount !== 'number'
      || !Number.isInteger(obj.approvalTargetCount)
      || obj.approvalTargetCount < 1
      || obj.approvalTargetCount > 10_000)
  )
    return undefined
  if (obj.approvalFileType !== undefined && (typeof obj.approvalFileType !== 'string' || !ALLOWED_FILE_TYPES.has(obj.approvalFileType)))
    return undefined
  if (
    obj.approvalFileChange !== undefined
    && (typeof obj.approvalFileChange !== 'string' || !ALLOWED_FILE_CHANGES.has(obj.approvalFileChange))
  )
    return undefined
  if (obj.approvalAgent !== undefined && (typeof obj.approvalAgent !== 'string' || !(obj.approvalAgent in AGENT_NAMES))) return undefined
  if (obj.approvalRisk !== undefined && obj.approvalRisk !== 'elevated') return undefined
  if (obj.approvalOutsideSandbox !== undefined && obj.approvalOutsideSandbox !== true) return undefined
  return obj
}

function parsePushBody(raw: unknown): EdgePushRequest | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  const allowedKeys = new Set([
    'deviceToken',
    'topic',
    'environment',
    'kind',
    'attention',
    'ticket',
    'route',
    'detail',
    'agent',
    'badge',
    'collapseId',
    'ttlSeconds',
    'approvalPreview',
    'approvalSession',
    'alertSession',
    'tickets',
  ])
  for (const key of Object.keys(obj)) if (!allowedKeys.has(key)) return undefined
  if (typeof obj.deviceToken !== 'string' || !DEVICE_TOKEN_RE.test(obj.deviceToken)) return undefined
  if (
    obj.kind !== 'alert'
    && obj.kind !== 'live-activity-start'
    && obj.kind !== 'live-activity-end'
    && obj.kind !== 'badge-sync'
    && obj.kind !== 'dismiss'
  )
    return undefined
  if (obj.kind !== 'dismiss' && obj.tickets !== undefined) return undefined
  if (obj.topic !== undefined && (typeof obj.topic !== 'string' || !TOPIC_RE.test(obj.topic))) return undefined
  if (obj.environment !== undefined && obj.environment !== 'production' && obj.environment !== 'sandbox') return undefined
  if (obj.collapseId !== undefined && (typeof obj.collapseId !== 'string' || !COLLAPSE_RE.test(obj.collapseId))) return undefined
  if (
    obj.ttlSeconds !== undefined
    && (typeof obj.ttlSeconds !== 'number' || !Number.isInteger(obj.ttlSeconds) || obj.ttlSeconds < 60 || obj.ttlSeconds > 86_400)
  )
    return undefined
  if (obj.kind === 'dismiss') {
    // A background push that withdraws alerts handled elsewhere: no text, only opaque tickets and the badge count.
    if (
      obj.attention !== undefined
      || obj.ticket !== undefined
      || obj.detail !== undefined
      || obj.agent !== undefined
      || obj.collapseId !== undefined
      || obj.approvalPreview !== undefined
      || obj.approvalSession !== undefined
      || obj.alertSession !== undefined
    )
      return undefined
    if (typeof obj.route !== 'string' || !UUID_RE.test(obj.route)) return undefined
    if (
      !Array.isArray(obj.tickets)
      || obj.tickets.length < 1
      || obj.tickets.length > MAX_DISMISS_TICKETS
      || !obj.tickets.every(ticket => typeof ticket === 'string' && TICKET_RE.test(ticket))
    )
      return undefined
    if (obj.badge !== undefined && (typeof obj.badge !== 'number' || !Number.isInteger(obj.badge) || obj.badge < 0 || obj.badge > 999))
      return undefined
    return obj as unknown as EdgePushRequest
  }
  if (obj.kind === 'badge-sync') {
    if (
      obj.attention !== undefined
      || obj.ticket !== undefined
      || obj.detail !== undefined
      || obj.agent !== undefined
      || obj.approvalPreview !== undefined
      || obj.approvalSession !== undefined
      || obj.alertSession !== undefined
    )
      return undefined
    if (typeof obj.route !== 'string' || !UUID_RE.test(obj.route)) return undefined
    if (typeof obj.badge !== 'number' || !Number.isInteger(obj.badge) || obj.badge < 0 || obj.badge > 999) return undefined
    return obj as unknown as EdgePushRequest
  }
  if (obj.kind === 'live-activity-end') {
    if (
      obj.attention !== undefined
      || obj.detail !== undefined
      || obj.agent !== undefined
      || obj.badge !== undefined
      || obj.approvalPreview !== undefined
      || obj.approvalSession !== undefined
      || obj.alertSession !== undefined
    )
      return undefined
    if (obj.ticket !== undefined && (typeof obj.ticket !== 'string' || !TICKET_RE.test(obj.ticket))) return undefined
    if (obj.route !== undefined && (typeof obj.route !== 'string' || !UUID_RE.test(obj.route))) return undefined
    return obj as unknown as EdgePushRequest
  }
  if (obj.attention !== 'approval' && obj.attention !== 'question' && obj.attention !== 'completed' && obj.attention !== 'failed')
    return undefined
  if (typeof obj.ticket !== 'string' || !TICKET_RE.test(obj.ticket)) return undefined
  if (typeof obj.route !== 'string' || !UUID_RE.test(obj.route)) return undefined
  if (obj.detail !== undefined && (typeof obj.detail !== 'string' || !ALLOWED_DETAILS.has(obj.detail))) return undefined
  if (obj.agent !== undefined && (typeof obj.agent !== 'string' || !(obj.agent in AGENT_NAMES))) return undefined
  if (obj.kind === 'alert') {
    if (obj.approvalPreview !== undefined || obj.approvalSession !== undefined) return undefined
    if (obj.badge !== undefined && (typeof obj.badge !== 'number' || !Number.isInteger(obj.badge) || obj.badge < 0 || obj.badge > 999))
      return undefined
    if (obj.alertSession !== undefined && (typeof obj.alertSession !== 'string' || !SEALED_SESSION_RE.test(obj.alertSession)))
      return undefined
  } else {
    if (obj.badge !== undefined || obj.alertSession !== undefined) return undefined
    if (obj.approvalPreview !== undefined && !parseApprovalPreview(obj.approvalPreview)) return undefined
    if (obj.approvalSession !== undefined && (typeof obj.approvalSession !== 'string' || !SEALED_SESSION_RE.test(obj.approvalSession)))
      return undefined
  }
  return obj as unknown as EdgePushRequest
}

interface JwtCacheEntry {
  fingerprint: string
  token: string
  issuedAt: number
}

const jwtCache = new Map<string, JwtCacheEntry>()

async function apnsJwt(platform: EdgePlatform, keyPem: string, keyId: string, teamId: string): Promise<string> {
  const now = platform.now()
  const cacheKey = `${teamId}:${keyId}`
  const existing = jwtCache.get(cacheKey)
  if (existing && existing.fingerprint === keyPem && now - existing.issuedAt < JWT_LIFETIME_MS) return existing.token
  const pkcs8 = pemToPkcs8(keyPem)
  const key = await platform.subtle.importKey('pkcs8', pkcs8, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  const iat = Math.floor(now / 1000)
  const header = base64UrlEncode(utf8(JSON.stringify({ alg: 'ES256', kid: keyId })))
  const claims = base64UrlEncode(utf8(JSON.stringify({ iss: teamId, iat })))
  const signingInput = `${header}.${claims}`
  const rawSig = new Uint8Array(await platform.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(signingInput)))
  // WebCrypto ECDSA returns IEEE P1363 (64-byte r||s), which matches JWS ES256 directly.
  const token = `${signingInput}.${base64UrlEncode(rawSig)}`
  jwtCache.set(cacheKey, { fingerprint: keyPem, token, issuedAt: now })
  return token
}

const BRIDGE_BEARER_LABEL = 'latch-relay-push-bridge-v1'
const registrationTokenBytes = (env: EdgeEnv): Uint8Array | undefined => {
  const text = env.REGISTRATION_TOKEN?.trim()
  if (!text || !/^[a-f0-9]{64}$/iu.test(text)) return undefined
  return Uint8Array.from(text.match(/../gu)!, pair => Number.parseInt(pair, 16))
}

/**
 * The bearer `/v1/push` accepts: `PUSH_TOKEN` when set; otherwise HMAC-SHA256 of a fixed label under the registration
 * token, lowercase hex. A Host derives the same value, so the registration token itself never travels in a request.
 */
export async function pushBridgeAuthToken(platform: EdgePlatform, env: EdgeEnv): Promise<string | undefined> {
  if (env.PUSH_TOKEN && env.PUSH_TOKEN.length >= 32) return env.PUSH_TOKEN
  const token = registrationTokenBytes(env)
  if (!token) return undefined
  const key = await platform.subtle.importKey('raw', token, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = new Uint8Array(
    await platform.subtle.sign(
      'HMAC',
      key,
      Uint8Array.from(BRIDGE_BEARER_LABEL, char => char.charCodeAt(0)),
    ),
  )
  return Array.from(mac, byte => byte.toString(16).padStart(2, '0')).join('')
}

export function pushBridgeConfigured(env: EdgeEnv): boolean {
  return Boolean(
    ((env.PUSH_TOKEN && env.PUSH_TOKEN.length >= 32) || registrationTokenBytes(env))
    && env.APNS_KEY_PEM
    && env.APNS_KEY_ID
    && /^[A-Za-z0-9]{10}$/u.test(env.APNS_KEY_ID.trim())
    && env.APNS_TEAM_ID
    && /^[A-Za-z0-9]{10}$/u.test(env.APNS_TEAM_ID.trim()),
  )
}

/**
 * Stateless Zero-Knowledge APNs Push Bridge (`POST /v1/push`).
 * Runs in the front Worker only — never touches Durable Objects, never logs tokens or payloads, and builds the exact
 * closed-vocabulary iOS APNs payload (with optional sealed approval preview passed through untouched).
 */
export async function handleEdgePush(platform: EdgePlatform, request: EdgeRequest, env: EdgeEnv): Promise<EdgeResponse> {
  const json = (status: number, body: Record<string, unknown>) =>
    platform.respond(status, JSON.stringify(body), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
  if (!platform.fetch) return json(503, { delivery: 'retry', reason: 'fetch-unavailable' })
  const contentLength = request.headers.get('content-length')
  if (contentLength !== null && (!/^\d{1,5}$/u.test(contentLength) || Number(contentLength) > MAX_PUSH_BODY_BYTES)) {
    return json(400, { delivery: 'invalid-request' })
  }
  let rawBytes: ArrayBuffer
  try {
    rawBytes = await request.arrayBuffer()
  } catch {
    return json(400, { delivery: 'invalid-request' })
  }
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_PUSH_BODY_BYTES) {
    return json(400, { delivery: 'invalid-request' })
  }
  let parsed: EdgePushRequest | undefined
  try {
    parsed = parsePushBody(JSON.parse(decodeUtf8Strict(rawBytes)) as unknown)
  } catch {
    parsed = undefined
  }
  if (!parsed) return json(400, { delivery: 'invalid-request' })

  const environment = parsed.environment ?? (env.APNS_ENVIRONMENT === 'sandbox' ? 'sandbox' : 'production')
  const baseTopic = (parsed.topic ?? env.APNS_TOPIC ?? 'codes.latch.ios').trim()
  const isLiveActivity = parsed.kind === 'live-activity-start' || parsed.kind === 'live-activity-end'
  const isBackground = parsed.kind === 'dismiss'
  const topic = isLiveActivity
    ? baseTopic.endsWith('.push-type.liveactivity')
      ? baseTopic
      : `${baseTopic}.push-type.liveactivity`
    : baseTopic.replace(/\.push-type\.liveactivity$/u, '')
  const nowSec = Math.floor(platform.now() / 1000)
  const ttl =
    parsed.ttlSeconds
    ?? (parsed.kind === 'live-activity-end' || parsed.kind === 'badge-sync'
      ? 300
      : parsed.kind === 'dismiss'
        ? 3_600
        : DEFAULT_TTL_SECONDS[parsed.attention!])
  const expiration = String(nowSec + ttl)

  let apnsPayload: Record<string, unknown>
  const pushType: 'alert' | 'liveactivity' | 'background' = isLiveActivity ? 'liveactivity' : isBackground ? 'background' : 'alert'
  const priority: '5' | '10' = parsed.kind === 'live-activity-end' || parsed.kind === 'badge-sync' || isBackground ? '5' : '10'
  if (parsed.kind === 'dismiss') {
    // Apple accepts a background push only when `aps` holds `content-available` alone; the badge travels beside it.
    apnsPayload = {
      aps: { 'content-available': 1 },
      route: parsed.route!,
      dismiss: parsed.tickets!,
      ...(parsed.badge !== undefined ? { badgeCount: parsed.badge } : {}),
    }
  } else if (parsed.kind === 'badge-sync') {
    apnsPayload = {
      aps: {
        badge: parsed.badge!,
      },
    }
  } else if (parsed.kind === 'live-activity-end') {
    apnsPayload = {
      aps: {
        timestamp: nowSec,
        event: 'end',
        'content-state': {},
        'dismissal-date': nowSec,
      },
    }
  } else {
    const attention = parsed.attention!
    const alert = {
      title: 'Latch',
      subtitle: closedAlertSubtitle(attention, parsed.detail, parsed.agent),
      body: closedAlertBody(attention, parsed.detail),
    }
    if (parsed.kind === 'live-activity-start') {
      const preview = attention === 'approval' ? parsed.approvalPreview : undefined
      const session = attention === 'approval' ? parsed.approvalSession : undefined
      apnsPayload = {
        aps: {
          timestamp: nowSec,
          event: 'start',
          alert,
          'attributes-type': 'LatchQuestionAttributes',
          attributes: { route: parsed.route!, ticket: parsed.ticket!, approval: attention === 'approval' },
          'content-state': { ...(preview ?? {}), ...(session ? { approvalSession: session } : {}) },
          'input-push-token': 1,
          'stale-date': nowSec + 120,
        },
      }
    } else {
      const group = attention === 'completed' ? 'ready' : attention === 'failed' ? 'problem' : 'decision'
      const relevanceScore = attention === 'completed' ? 0.65 : attention === 'failed' ? 0.85 : 1
      apnsPayload = {
        aps: {
          alert,
          sound: 'default',
          'thread-id': `latch.${parsed.route!}.${group}`,
          'interruption-level': attention === 'completed' ? 'active' : 'time-sensitive',
          'relevance-score': relevanceScore,
          category: alertCategory(attention),
          ...(parsed.badge !== undefined ? { badge: parsed.badge } : {}),
          ...(parsed.alertSession ? { 'mutable-content': 1 } : {}),
        },
        route: parsed.route!,
        ticket: parsed.ticket!,
        ...(parsed.alertSession ? { alertSession: parsed.alertSession } : {}),
      }
    }
  }

  let bearer: string
  try {
    bearer = await apnsJwt(platform, env.APNS_KEY_PEM!, env.APNS_KEY_ID!.trim(), env.APNS_TEAM_ID!.trim())
  } catch {
    return json(503, { delivery: 'retry', reason: 'apns-signing-failed' })
  }

  const origin = environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com'
  const collapseId = parsed.collapseId ?? (parsed.kind === 'badge-sync' ? `badge:${parsed.route!}` : undefined)
  try {
    const response = await platform.fetch(`${origin}/3/device/${parsed.deviceToken}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${bearer}`,
        'apns-topic': topic,
        'apns-push-type': pushType,
        'apns-priority': priority,
        'apns-expiration': expiration,
        ...(collapseId ? { 'apns-collapse-id': collapseId } : {}),
        'content-type': 'application/json',
      },
      body: JSON.stringify(apnsPayload),
    })
    if (response.status === 200) {
      return json(200, { delivery: 'accepted', status: 200 })
    }
    let reason = ''
    try {
      const bodyText = await response.text()
      const decoded = JSON.parse(bodyText) as { reason?: unknown }
      if (typeof decoded.reason === 'string') reason = decoded.reason
    } catch {
      reason = ''
    }
    if (response.status === 410 || INVALID_TOKEN_REASONS.has(reason)) {
      return json(200, { delivery: 'invalid-token', status: response.status, ...(reason ? { reason } : {}) })
    }
    return json(200, { delivery: 'retry', status: response.status, ...(reason ? { reason } : {}) })
  } catch {
    return json(502, { delivery: 'retry', reason: 'apns-network-error' })
  }
}
