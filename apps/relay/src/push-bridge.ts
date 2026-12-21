import { createHash, createPrivateKey, sign, timingSafeEqual, type KeyObject } from 'node:crypto'
import { connect as connectHttp2, type ClientHttp2Session } from 'node:http2'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'

const MAX_BODY_BYTES = 4096
const JWT_LIFETIME_MS = 45 * 60_000
const IDLE_SESSION_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 10_000

const DEFAULT_TTL_SECONDS = {
  approval: 3_600,
  question: 3_600,
  completed: 86_400,
  failed: 86_400,
} as const

const INVALID_TOKEN_REASONS = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic'])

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

const agentSchema = z.enum(['codex', 'claude-agent', 'pi', 'opencode', 'dsh', 'qwen', 'goose', 'cursor', 'antigravity', 'grok', 'copilot'])

const detailSchema = z.enum([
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

const approvalPreviewSchema = z.strictObject({
  approvalOperation: z.enum([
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
  ]),
  approvalManifest: z.enum(['package.json', 'Package.swift', 'pyproject.toml', 'Cargo.toml', 'go.mod']).optional(),
  approvalCommand: z
    .enum([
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
    .optional(),
  approvalTargetCount: z.number().int().min(1).max(10_000).optional(),
  approvalFileType: z.enum(['Swift', 'TypeScript', 'JavaScript', 'Python', 'Rust', 'Go', 'JSON', 'Markdown', 'TOML', 'YAML']).optional(),
  approvalFileChange: z.enum(['create', 'modify']).optional(),
  approvalAgent: agentSchema.optional(),
  approvalRisk: z.literal('elevated').optional(),
  approvalOutsideSandbox: z.literal(true).optional(),
})

const deviceTokenSchema = z.string().regex(/^(?:[a-f0-9]{2}){16,256}$/iu)
const topicSchema = z
  .string()
  .regex(/^[A-Za-z0-9.-]{3,128}(\.push-type\.liveactivity)?$/u)
  .optional()
const collapseSchema = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{1,64}$/u)
  .optional()
const ticketSchema = z.string().regex(/^[A-Za-z0-9_-]{16,80}$/u)
const sealedSessionSchema = z.string().regex(/^[A-Za-z0-9+/=]{40,768}$/u)

const pushRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('alert'),
    deviceToken: deviceTokenSchema,
    topic: topicSchema,
    environment: z.enum(['production', 'sandbox']).optional(),
    attention: z.enum(['approval', 'question', 'completed', 'failed']),
    ticket: ticketSchema,
    route: z.uuid(),
    detail: detailSchema.optional(),
    agent: agentSchema.optional(),
    badge: z.number().int().min(0).max(999).optional(),
    alertSession: sealedSessionSchema.optional(),
    collapseId: collapseSchema,
    ttlSeconds: z.number().int().min(60).max(86_400).optional(),
  }),
  z.strictObject({
    kind: z.literal('badge-sync'),
    deviceToken: deviceTokenSchema,
    topic: topicSchema,
    environment: z.enum(['production', 'sandbox']).optional(),
    route: z.uuid(),
    badge: z.number().int().min(0).max(999),
    collapseId: collapseSchema,
    ttlSeconds: z.number().int().min(60).max(86_400).optional(),
  }),
  z.strictObject({
    kind: z.literal('live-activity-start'),
    deviceToken: deviceTokenSchema,
    topic: topicSchema,
    environment: z.enum(['production', 'sandbox']).optional(),
    attention: z.enum(['approval', 'question', 'completed', 'failed']),
    ticket: ticketSchema,
    route: z.uuid(),
    detail: detailSchema.optional(),
    agent: agentSchema.optional(),
    collapseId: collapseSchema,
    ttlSeconds: z.number().int().min(60).max(86_400).optional(),
    approvalPreview: approvalPreviewSchema.optional(),
    approvalSession: sealedSessionSchema.optional(),
  }),
  // A background push that withdraws alerts handled elsewhere: no text, only opaque tickets and the badge count.
  z.strictObject({
    kind: z.literal('dismiss'),
    deviceToken: deviceTokenSchema,
    topic: topicSchema,
    environment: z.enum(['production', 'sandbox']).optional(),
    route: z.uuid(),
    tickets: z.array(ticketSchema).min(1).max(16),
    badge: z.number().int().min(0).max(999).optional(),
    ttlSeconds: z.number().int().min(60).max(86_400).optional(),
  }),
  z.strictObject({
    kind: z.literal('live-activity-end'),
    deviceToken: deviceTokenSchema,
    topic: topicSchema,
    environment: z.enum(['production', 'sandbox']).optional(),
    ticket: ticketSchema.optional(),
    route: z.uuid().optional(),
    collapseId: collapseSchema,
    ttlSeconds: z.number().int().min(60).max(86_400).optional(),
  }),
])

type PushAttention = 'approval' | 'question' | 'completed' | 'failed'

function closedAlertBody(attention: PushAttention, detail: string | undefined): string {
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

function closedAlertSubtitle(attention: PushAttention, detail: string | undefined, agent: string | undefined): string {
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

function alertCategory(attention: PushAttention): string {
  if (attention === 'approval') return 'latch.pending.approval'
  if (attention === 'question') return 'latch.pending.question'
  if (attention === 'completed') return 'latch.session.ready'
  return 'latch.session.problem'
}

export interface RelayPushBridgeConfig {
  apnsKeyPem: string
  keyId: string
  teamId: string
  topic?: string
  environment?: 'production' | 'sandbox'
  authToken: string
  /** Optional override for unit tests; defaults to persistent HTTP/2 APNs delivery. */
  sendApns?(request: {
    origin: string
    path: string
    headers: Record<string, string>
    body: string
  }): Promise<{ status: number; body: string }>
}

function tokenMatches(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest()
  const b = createHash('sha256').update(expected, 'utf8').digest()
  return timingSafeEqual(a, b)
}

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url')
}

export class RelayPushBridge {
  private readonly key: KeyObject
  private readonly keyId: string
  private readonly teamId: string
  private readonly defaultTopic: string
  private readonly defaultEnvironment: 'production' | 'sandbox'
  private readonly authToken: string
  private readonly customSender?: RelayPushBridgeConfig['sendApns']
  private cachedJwt?: { token: string; issuedAt: number }
  private readonly sessions = new Map<string, { session: ClientHttp2Session; timer: ReturnType<typeof setTimeout> }>()
  private closed = false

  constructor(config: RelayPushBridgeConfig) {
    if (!config.authToken || config.authToken.length < 32) throw new RangeError('Push bridge auth token must be at least 32 characters')
    if (!/^[A-Za-z0-9]{10}$/u.test(config.keyId) || !/^[A-Za-z0-9]{10}$/u.test(config.teamId))
      throw new RangeError('Invalid APNs keyId or teamId')
    this.key = createPrivateKey({ key: config.apnsKeyPem, format: 'pem' })
    this.keyId = config.keyId
    this.teamId = config.teamId
    this.defaultTopic = config.topic ?? 'codes.latch.ios'
    this.defaultEnvironment = config.environment ?? 'production'
    this.authToken = config.authToken
    this.customSender = config.sendApns
  }

  private jwt(now: number): string {
    if (this.cachedJwt && now - this.cachedJwt.issuedAt < JWT_LIFETIME_MS) return this.cachedJwt.token
    const iat = Math.floor(now / 1000)
    const signingInput = `${b64url(JSON.stringify({ alg: 'ES256', kid: this.keyId }))}.${b64url(JSON.stringify({ iss: this.teamId, iat }))}`
    const sig = sign('sha256', Buffer.from(signingInput, 'utf8'), { key: this.key, dsaEncoding: 'ieee-p1363' })
    const token = `${signingInput}.${b64url(sig)}`
    this.cachedJwt = { token, issuedAt: now }
    return token
  }

  private acquireSession(origin: string): ClientHttp2Session {
    const existing = this.sessions.get(origin)
    if (existing && !existing.session.closed && !existing.session.destroyed) {
      clearTimeout(existing.timer)
      existing.timer = setTimeout(() => this.dropSession(origin, existing.session), IDLE_SESSION_MS)
      existing.timer.unref()
      return existing.session
    }
    const session = connectHttp2(origin)
    const drop = () => this.dropSession(origin, session)
    session.once('close', drop)
    session.once('error', drop)
    session.once('goaway', drop)
    const timer = setTimeout(drop, IDLE_SESSION_MS)
    timer.unref()
    this.sessions.set(origin, { session, timer })
    return session
  }

  private dropSession(origin: string, target: ClientHttp2Session): void {
    const entry = this.sessions.get(origin)
    if (entry?.session === target) {
      clearTimeout(entry.timer)
      this.sessions.delete(origin)
    }
    if (!target.destroyed) target.destroy()
  }

  private sendHttp2(request: {
    origin: string
    path: string
    headers: Record<string, string>
    body: string
  }): Promise<{ status: number; body: string }> {
    if (this.customSender) return this.customSender(request)
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('Push bridge closed'))
        return
      }
      const session = this.acquireSession(request.origin)
      const stream = session.request({
        ':method': 'POST',
        ':path': request.path,
        ...request.headers,
      })
      const timer = setTimeout(() => {
        stream.close()
        reject(new Error('APNs request timed out'))
      }, REQUEST_TIMEOUT_MS)
      timer.unref()
      let status = 0
      const chunks: Buffer[] = []
      let size = 0
      stream.setEncoding('utf8')
      stream.on('response', headers => {
        status = Number(headers[':status'] ?? 0)
      })
      stream.on('data', chunk => {
        const buf = Buffer.from(chunk)
        if (size + buf.length <= 8192) {
          size += buf.length
          chunks.push(buf)
        }
      })
      stream.once('end', () => {
        clearTimeout(timer)
        resolve({ status, body: Buffer.concat(chunks).toString('utf8') })
      })
      stream.once('error', error => {
        clearTimeout(timer)
        this.dropSession(request.origin, session)
        reject(error)
      })
      stream.end(request.body)
    })
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (status: number, body?: Record<string, unknown>) => {
      res.setHeader('Cache-Control', 'no-store')
      if (body) {
        res.setHeader('Content-Type', 'application/json')
        res.writeHead(status)
        res.end(JSON.stringify(body))
      } else {
        res.writeHead(status)
        res.end()
      }
    }
    const bearer = /^Bearer ([\x21-\x7e]{32,256})$/u.exec(String(req.headers.authorization ?? ''))?.[1]
    if (req.method !== 'POST' || !bearer || !tokenMatches(bearer, this.authToken)) {
      reply(404)
      return
    }
    const lengthHeader = req.headers['content-length']
    if (lengthHeader !== undefined && (!/^\d{1,5}$/u.test(lengthHeader) || Number(lengthHeader) > MAX_BODY_BYTES)) {
      reply(400, { delivery: 'invalid-request' })
      return
    }
    let raw = ''
    try {
      let bytes = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buf.length
        if (bytes > MAX_BODY_BYTES) {
          reply(400, { delivery: 'invalid-request' })
          return
        }
        raw += buf.toString('utf8')
      }
    } catch {
      reply(400, { delivery: 'invalid-request' })
      return
    }
    let parsed: z.infer<typeof pushRequestSchema>
    try {
      parsed = pushRequestSchema.parse(JSON.parse(raw) as unknown)
    } catch {
      reply(400, { delivery: 'invalid-request' })
      return
    }

    const now = Date.now()
    const nowSec = Math.floor(now / 1000)
    const environment = parsed.environment ?? this.defaultEnvironment
    const baseTopic = parsed.topic ?? this.defaultTopic
    const isLiveActivity = parsed.kind === 'live-activity-start' || parsed.kind === 'live-activity-end'
    const isBackground = parsed.kind === 'dismiss'
    const topic = isLiveActivity
      ? baseTopic.endsWith('.push-type.liveactivity')
        ? baseTopic
        : `${baseTopic}.push-type.liveactivity`
      : baseTopic.replace(/\.push-type\.liveactivity$/u, '')
    const ttl =
      parsed.ttlSeconds
      ?? (parsed.kind === 'live-activity-end' || parsed.kind === 'badge-sync'
        ? 300
        : parsed.kind === 'dismiss'
          ? 3_600
          : DEFAULT_TTL_SECONDS[parsed.attention])

    let payload: Record<string, unknown>
    if (parsed.kind === 'dismiss') {
      // Apple accepts a background push only when `aps` holds `content-available` alone; the badge travels beside it.
      payload = {
        aps: { 'content-available': 1 },
        route: parsed.route,
        dismiss: parsed.tickets,
        ...(parsed.badge !== undefined ? { badgeCount: parsed.badge } : {}),
      }
    } else if (parsed.kind === 'badge-sync') {
      payload = {
        aps: {
          badge: parsed.badge,
        },
      }
    } else if (parsed.kind === 'live-activity-end') {
      payload = {
        aps: {
          timestamp: nowSec,
          event: 'end',
          'content-state': {},
          'dismissal-date': nowSec,
        },
      }
    } else {
      const alert = {
        title: 'Latch',
        subtitle: closedAlertSubtitle(parsed.attention, parsed.detail, parsed.agent),
        body: closedAlertBody(parsed.attention, parsed.detail),
      }
      if (parsed.kind === 'live-activity-start') {
        const preview = parsed.attention === 'approval' ? parsed.approvalPreview : undefined
        const session = parsed.attention === 'approval' ? parsed.approvalSession : undefined
        payload = {
          aps: {
            timestamp: nowSec,
            event: 'start',
            alert,
            'attributes-type': 'LatchQuestionAttributes',
            attributes: { route: parsed.route, ticket: parsed.ticket, approval: parsed.attention === 'approval' },
            'content-state': { ...(preview ?? {}), ...(session ? { approvalSession: session } : {}) },
            'input-push-token': 1,
            'stale-date': nowSec + 120,
          },
        }
      } else {
        const group = parsed.attention === 'completed' ? 'ready' : parsed.attention === 'failed' ? 'problem' : 'decision'
        const relevanceScore = parsed.attention === 'completed' ? 0.65 : parsed.attention === 'failed' ? 0.85 : 1
        payload = {
          aps: {
            alert,
            sound: 'default',
            'thread-id': `latch.${parsed.route}.${group}`,
            'interruption-level': parsed.attention === 'completed' ? 'active' : 'time-sensitive',
            'relevance-score': relevanceScore,
            category: alertCategory(parsed.attention),
            ...(parsed.badge !== undefined ? { badge: parsed.badge } : {}),
            ...(parsed.alertSession ? { 'mutable-content': 1 } : {}),
          },
          route: parsed.route,
          ticket: parsed.ticket,
          ...(parsed.alertSession ? { alertSession: parsed.alertSession } : {}),
        }
      }
    }

    const origin = environment === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com'
    const collapseId =
      parsed.kind === 'dismiss' ? undefined : (parsed.collapseId ?? (parsed.kind === 'badge-sync' ? `badge:${parsed.route}` : undefined))
    try {
      const response = await this.sendHttp2({
        origin,
        path: `/3/device/${parsed.deviceToken}`,
        headers: {
          authorization: `bearer ${this.jwt(now)}`,
          'apns-topic': topic,
          'apns-push-type': isLiveActivity ? 'liveactivity' : isBackground ? 'background' : 'alert',
          'apns-priority': parsed.kind === 'live-activity-end' || parsed.kind === 'badge-sync' || isBackground ? '5' : '10',
          'apns-expiration': String(nowSec + ttl),
          ...(collapseId ? { 'apns-collapse-id': collapseId } : {}),
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      if (response.status === 200) {
        reply(200, { delivery: 'accepted', status: 200 })
        return
      }
      let reason = ''
      try {
        const decoded = JSON.parse(response.body) as { reason?: unknown }
        if (typeof decoded.reason === 'string') reason = decoded.reason
      } catch {
        reason = ''
      }
      if (response.status === 410 || INVALID_TOKEN_REASONS.has(reason)) {
        reply(200, { delivery: 'invalid-token', status: response.status, ...(reason ? { reason } : {}) })
        return
      }
      reply(200, { delivery: 'retry', status: response.status, ...(reason ? { reason } : {}) })
    } catch {
      reply(502, { delivery: 'retry', reason: 'apns-network-error' })
    }
  }

  close(): void {
    this.closed = true
    for (const [origin, entry] of [...this.sessions.entries()]) {
      this.dropSession(origin, entry.session)
    }
  }
}
