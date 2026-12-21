import { createPrivateKey, sign } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { connect, type ClientHttp2Session } from 'node:http2'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { AGENT_PRESETS } from '@latch-code/protocol'
import { createEgressFetch, type FetchLike } from './egress.ts'

const topicSchema = z.string().regex(/^[A-Za-z0-9.-]{3,128}$/u)
const directConfigSchema = z.strictObject({
  mode: z.literal('direct').optional(),
  environment: z.enum(['sandbox', 'production']),
  teamId: z.string().regex(/^[A-Z0-9]{10}$/u),
  keyId: z.string().regex(/^[A-Z0-9]{10}$/u),
  privateKey: z.string().min(1).max(4096),
  topic: topicSchema.optional(),
})
const bridgeUrlSchema = z
  .string()
  .max(512)
  .refine(value => {
    try {
      const parsed = new URL(value)
      return (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:')
        && !parsed.username
        && !parsed.password
        && !parsed.search
        && !parsed.hash
      )
    } catch {
      return false
    }
  })
const bridgeConfigSchema = z
  .strictObject({
    mode: z.literal('relay-bridge'),
    url: bridgeUrlSchema,
    token: z.string().min(32).max(512),
    environment: z.enum(['sandbox', 'production']).optional(),
    topic: topicSchema.optional(),
    allowPrivate: z.boolean().optional(),
  })
  .refine(value => value.allowPrivate === true || value.url.startsWith('https://'))
const configSchema = z.union([directConfigSchema, bridgeConfigSchema])
export const pushToken = z.string().regex(/^(?:[0-9a-f]{2}){16,256}$/u)
export const pushRoute = z.uuid()
export const pushTicket = z.string().regex(/^[0-9a-f]{32}$/u)
const sealedApprovalSession = z.base64().min(40).max(768)
export const approvalManifest = z.enum(['package.json', 'Package.swift', 'pyproject.toml', 'Cargo.toml', 'go.mod'])
export const approvalCommand = z.enum([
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
export const approvalFileType = z.enum(['Swift', 'TypeScript', 'JavaScript', 'Python', 'Rust', 'Go', 'JSON', 'Markdown', 'TOML', 'YAML'])
export const approvalAgent = z.enum(AGENT_PRESETS.map(preset => preset.id))
const presetDisplayName = new Map(AGENT_PRESETS.map(preset => [preset.id, preset.name]))
export const approvalTargetLimit = 10_000
export const alertDetail = z.enum([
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
])
export type AlertDetail = z.infer<typeof alertDetail>
const approvalPreview = z.strictObject({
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
  approvalManifest: approvalManifest.optional(),
  approvalCommand: approvalCommand.optional(),
  approvalTargetCount: z.int().positive().max(approvalTargetLimit).optional(),
  approvalFileType: approvalFileType.optional(),
  approvalFileChange: z.enum(['create', 'modify']).optional(),
  approvalAgent: approvalAgent.optional(),
  approvalRisk: z.literal('elevated').optional(),
  approvalOutsideSandbox: z.literal(true).optional(),
})
export type ApprovalPreview = z.infer<typeof approvalPreview>
type AppleDelivery = 'accepted' | 'invalid' | 'retry'
export type AppleSend = ((message: AppleMessage, signal: AbortSignal) => Promise<AppleDelivery>) & {
  mode?: 'direct' | 'relay-bridge'
  close?: () => void
}
export interface AppleMessage {
  token: string
  attention: 'approval' | 'question' | 'completed' | 'failed'
  kind: 'alert' | 'start' | 'end' | 'badge'
  route: string
  ticket: string
  detail?: AlertDetail
  agent?: ApprovalPreview['approvalAgent']
  badge?: number
  approvalPreview?: ApprovalPreview
  approvalSession?: string
  alertSession?: string
}

export async function readPushFile(path: string): Promise<Buffer | undefined> {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
  try {
    const st = await handle.stat()
    if (!st.isFile() || st.nlink !== 1 || st.mode & 0o077 || st.uid !== process.getuid?.() || st.size > 256 * 1024)
      throw new Error('private-file')
    const data = Buffer.alloc(st.size)
    const { bytesRead } = await handle.read(data)
    if (bytesRead !== st.size) throw new Error('private-file')
    return data
  } finally {
    await handle.close()
  }
}

function closedAlertBody(attention: AppleMessage['attention'], detail: AlertDetail | undefined): string {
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
    if (detail === 'team-ready') return '团队本轮已完成汇总，点按查看。'
    if (detail === 'pr-feedback') return 'PR 有新反馈，点按查看。'
    return '一个会话已完成，点按查看结果。'
  }
  if (detail === 'login-required') return '一个会话需要重新登录才能继续。'
  if (detail === 'process-exited') return 'Agent 进程意外退出，点按查看。'
  if (detail === 'turn-ended') return '一个会话回合意外中断，点按查看。'
  if (detail === 'unknown-outcome') return '一个会话有结果未知待核对。'
  if (detail === 'schedule-paused') return '定时任务已暂停，点按检查。'
  return '一个会话需要你查看。'
}

function closedAlertSubtitle(attention: AppleMessage['attention'], detail: AlertDetail | undefined, agentName: string | undefined): string {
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
  return agentName ? `${agentName} · 执行异常` : '执行异常'
}

function alertCategory(attention: AppleMessage['attention']): string {
  if (attention === 'approval') return 'latch.pending.approval'
  if (attention === 'question') return 'latch.pending.question'
  if (attention === 'completed') return 'latch.session.ready'
  return 'latch.session.problem'
}

/** Public approval previews have a closed wire vocabulary. Session and decision identifiers stay on the Host. */
export function applePayload(message: AppleMessage, timestamp: number) {
  if (message.kind === 'badge') {
    const safeBadge =
      typeof message.badge === 'number' && Number.isInteger(message.badge) && message.badge >= 0 && message.badge <= 999 ? message.badge : 0
    return { aps: { badge: safeBadge } }
  }
  const safeDetail = message.detail ? alertDetail.safeParse(message.detail).data : undefined
  const safeAgentId = message.agent ? approvalAgent.safeParse(message.agent).data : undefined
  const safeAgentName = safeAgentId ? presetDisplayName.get(safeAgentId) : undefined
  const subtitle = closedAlertSubtitle(message.attention, safeDetail, safeAgentName)
  const body = closedAlertBody(message.attention, safeDetail)
  const alert = { title: 'Latch', subtitle, body }
  if (message.kind === 'alert') {
    const group = message.attention === 'completed' ? 'ready' : message.attention === 'failed' ? 'problem' : 'decision'
    const safeBadge =
      typeof message.badge === 'number' && Number.isInteger(message.badge) && message.badge >= 0 && message.badge <= 999
        ? message.badge
        : undefined
    const sealedAlert = message.alertSession ? sealedApprovalSession.safeParse(message.alertSession).data : undefined
    const relevanceScore = message.attention === 'completed' ? 0.65 : message.attention === 'failed' ? 0.85 : 1
    return {
      aps: {
        alert,
        sound: 'default',
        'thread-id': `latch.${message.route}.${group}`,
        'interruption-level': message.attention === 'completed' ? 'active' : 'time-sensitive',
        'relevance-score': relevanceScore,
        category: alertCategory(message.attention),
        ...(safeBadge !== undefined ? { badge: safeBadge } : {}),
        ...(sealedAlert ? { 'mutable-content': 1 } : {}),
      },
      route: message.route,
      ticket: message.ticket,
      ...(sealedAlert ? { alertSession: sealedAlert } : {}),
    }
  }
  if (message.kind === 'end') return { aps: { timestamp, event: 'end', 'content-state': {}, 'dismissal-date': timestamp } }
  const preview = message.attention === 'approval' ? approvalPreview.safeParse(message.approvalPreview).data : undefined
  const session = message.attention === 'approval' ? sealedApprovalSession.safeParse(message.approvalSession).data : undefined
  return {
    aps: {
      timestamp,
      event: 'start',
      alert,
      'attributes-type': 'LatchQuestionAttributes',
      attributes: { route: message.route, ticket: message.ticket, approval: message.attention === 'approval' },
      'content-state': { ...preview, ...(session ? { approvalSession: session } : {}) },
      'input-push-token': 1,
      'stale-date': timestamp + 120,
    },
  }
}

const encoded = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')

/**
 * Tiered APNs expiration (epoch seconds): completion and failure alerts survive long offline / flight windows (24 h),
 * interactive approvals and questions wait 1 h, and Live Activity endings expire quickly (5 m).
 */
export function appleExpiration(message: Pick<AppleMessage, 'kind' | 'attention'>, timestamp: number): number {
  if (message.kind === 'end' || message.kind === 'badge') return timestamp + 300
  if (message.kind === 'alert' && (message.attention === 'completed' || message.attention === 'failed')) return timestamp + 86_400
  return timestamp + 3_600
}

const APNS_POOL_IDLE_MS = 60_000

const bridgeResponseSchema = z.object({
  delivery: z.enum(['accepted', 'invalid-token', 'retry']),
})

function hostPortOf(url: URL): string {
  const host = url.hostname.toLowerCase()
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`
}

/**
 * A local operator installs either the Apple signing key (`direct`, default) or a Relay zero-knowledge Push Bridge
 * (`relay-bridge`) in identity/apns.json. Direct APNs reuses a single persistent HTTP/2 session per origin.
 */
export async function appleSender(
  dataDir: string,
  connectApple: typeof connect = connect,
  fetchBridge?: FetchLike,
): Promise<AppleSend | undefined> {
  try {
    const raw = await readPushFile(join(dataDir, 'identity', 'apns.json'))
    if (!raw) return undefined
    const config = configSchema.parse(JSON.parse(raw.toString('utf8')))
    if (config.mode === 'relay-bridge') {
      const target = new URL('/v1/push', config.url)
      const allowTarget = config.allowPrivate ? [hostPortOf(target)] : []
      const sendFetch = fetchBridge ?? createEgressFetch({ allow: () => allowTarget, connectTimeoutMs: 8_000 })
      const sender: AppleSend = async (message, signal) => {
        if (signal.aborted) return 'retry'
        const timeout = new AbortController()
        const timer = setTimeout(() => timeout.abort(), 8_000)
        timer.unref()
        const nowSec = Math.floor(Date.now() / 1000)
        const ttlSeconds = Math.max(60, Math.min(86_400, appleExpiration(message, nowSec) - nowSec))
        const bridgeKind =
          message.kind === 'end'
            ? 'live-activity-end'
            : message.kind === 'start'
              ? 'live-activity-start'
              : message.kind === 'badge'
                ? 'badge-sync'
                : 'alert'
        try {
          const response = await sendFetch(target.href, {
            method: 'POST',
            redirect: 'error',
            headers: {
              authorization: `Bearer ${config.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(
              bridgeKind === 'badge-sync'
                ? {
                    deviceToken: message.token,
                    kind: bridgeKind,
                    route: message.route,
                    badge: message.badge ?? 0,
                    ttlSeconds,
                    collapseId: `badge:${message.route}`,
                    ...(config.topic ? { topic: config.topic } : {}),
                    ...(config.environment ? { environment: config.environment } : {}),
                  }
                : {
                    deviceToken: message.token,
                    kind: bridgeKind,
                    ...(bridgeKind !== 'live-activity-end' ? { attention: message.attention } : {}),
                    route: message.route,
                    ticket: message.ticket,
                    ttlSeconds,
                    ...(config.topic ? { topic: config.topic } : {}),
                    ...(config.environment ? { environment: config.environment } : {}),
                    ...(bridgeKind !== 'live-activity-end' && message.detail ? { detail: message.detail } : {}),
                    ...(bridgeKind !== 'live-activity-end' && message.agent ? { agent: message.agent } : {}),
                    ...(bridgeKind === 'alert' && message.badge !== undefined ? { badge: message.badge } : {}),
                    ...(bridgeKind === 'alert' && message.alertSession ? { alertSession: message.alertSession } : {}),
                    ...(bridgeKind === 'live-activity-start' && message.approvalPreview
                      ? { approvalPreview: message.approvalPreview }
                      : {}),
                    ...(bridgeKind === 'live-activity-start' && message.approvalSession
                      ? { approvalSession: message.approvalSession }
                      : {}),
                  },
            ),
            signal: AbortSignal.any([signal, timeout.signal]),
          })
          if (response.status !== 200) {
            await response.body?.cancel().catch(() => {})
            return 'retry'
          }
          const parsed = bridgeResponseSchema.safeParse(await response.json().catch(() => undefined))
          if (!parsed.success) return 'retry'
          return parsed.data.delivery === 'invalid-token' ? 'invalid' : parsed.data.delivery
        } catch {
          return 'retry'
        } finally {
          clearTimeout(timer)
        }
      }
      sender.mode = 'relay-bridge'
      sender.close = () => {}
      return sender
    }

    const key = createPrivateKey(config.privateKey)
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('invalid-key')
    const origin = config.environment === 'production' ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com'
    let bearer = '',
      issued = 0
    let pooled: ClientHttp2Session | undefined
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let inflight = 0
    let closed = false

    const dropSession = (target?: ClientHttp2Session) => {
      if (target && pooled !== target) return
      clearTimeout(idleTimer)
      idleTimer = undefined
      const current = pooled
      pooled = undefined
      if (current && !current.destroyed) current.destroy()
    }
    const scheduleIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = undefined
      if (!pooled || inflight > 0 || closed) return
      idleTimer = setTimeout(() => {
        if (inflight === 0) dropSession()
      }, APNS_POOL_IDLE_MS)
      idleTimer.unref()
    }
    const acquire = (): ClientHttp2Session => {
      if (pooled && !pooled.destroyed && !pooled.closed) return pooled
      dropSession()
      const created = connectApple(origin)
      pooled = created
      const release = () => {
        if (pooled === created) {
          clearTimeout(idleTimer)
          idleTimer = undefined
          pooled = undefined
        }
      }
      created.once('close', release)
      created.once('goaway', () => {
        release()
        if (!created.destroyed) created.close()
      })
      created.on('error', () => {
        dropSession(created)
      })
      return created
    }

    const sender: AppleSend = async (message, signal) => {
      if (signal.aborted || closed) return 'retry'
      const timestamp = Math.floor(Date.now() / 1000)
      if (!bearer || timestamp < issued || timestamp - issued >= 3000) {
        const claims = encoded({ alg: 'ES256', kid: config.keyId }) + '.' + encoded({ iss: config.teamId, iat: timestamp })
        bearer = claims + '.' + sign('sha256', Buffer.from(claims), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
        issued = timestamp
      }
      return new Promise<AppleDelivery>(resolve => {
        let session: ClientHttp2Session
        try {
          session = acquire()
        } catch {
          resolve('retry')
          return
        }
        clearTimeout(idleTimer)
        idleTimer = undefined
        inflight++
        let finished = false
        let request: ReturnType<ClientHttp2Session['request']> | undefined
        const finish = (result: AppleDelivery, broken = false) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          session.off('error', onSessionError)
          session.off('close', onSessionClose)
          if (request && !request.destroyed && result === 'retry') request.destroy()
          if (broken) dropSession(session)
          inflight = Math.max(0, inflight - 1)
          scheduleIdle()
          resolve(result)
        }
        const abort = () => finish('retry')
        const onSessionError = () => finish('retry', true)
        const onSessionClose = () => finish('retry', true)
        const timer = setTimeout(abort, 8000)
        timer.unref()
        signal.addEventListener('abort', abort, { once: true })
        session.once('error', onSessionError)
        session.once('close', onSessionClose)
        const live = message.kind === 'start' || message.kind === 'end'
        const baseTopic = config.topic ?? 'codes.latch.ios'
        try {
          request = session.request({
            ':method': 'POST',
            ':path': '/3/device/' + message.token,
            authorization: 'bearer ' + bearer,
            'apns-topic': baseTopic + (live ? '.push-type.liveactivity' : ''),
            'apns-push-type': live ? 'liveactivity' : 'alert',
            'apns-priority': message.kind === 'badge' || message.kind === 'end' ? '5' : '10',
            'apns-expiration': String(appleExpiration(message, timestamp)),
            'apns-collapse-id': message.kind === 'badge' ? `badge:${message.route}` : message.ticket,
          })
        } catch {
          finish('retry', true)
          return
        }
        let status: number | undefined,
          response = ''
        request.on('response', headers => {
          status = Number(headers[':status'])
        })
        request.setEncoding('utf8')
        request.on('data', (chunk: string) => {
          if (response.length < 1024) response += chunk.slice(0, 1024 - response.length)
        })
        request.on('error', () => finish('retry', session.destroyed || session.closed))
        request.on('end', () => {
          let reason: unknown
          try {
            reason = JSON.parse(response).reason
          } catch {
            /* Successful APNs replies have an empty body. */
          }
          finish(
            status === 200
              ? 'accepted'
              : status === 410 || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic'
                ? 'invalid'
                : 'retry',
          )
        })
        request.end(JSON.stringify(applePayload(message, timestamp)))
      })
    }
    sender.mode = 'direct'
    sender.close = () => {
      closed = true
      dropSession()
    }
    return sender
  } catch {
    throw new AppError(500, 'push-config-invalid', '请核对 identity/apns.json 的内容、文件所有者和访问权限。')
  }
}
