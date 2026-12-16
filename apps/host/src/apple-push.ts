import { createPrivateKey, sign } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { connect } from 'node:http2'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { AGENT_PRESETS } from '@latch-code/protocol'

const configSchema = z.strictObject({
  environment: z.enum(['sandbox', 'production']),
  teamId: z.string().regex(/^[A-Z0-9]{10}$/u),
  keyId: z.string().regex(/^[A-Z0-9]{10}$/u),
  privateKey: z.string().min(1).max(4096),
})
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
export type AppleSend = (message: AppleMessage, signal: AbortSignal) => Promise<AppleDelivery>
export interface AppleMessage {
  token: string
  attention: 'approval' | 'question' | 'completed' | 'failed'
  kind: 'alert' | 'start' | 'end'
  route: string
  ticket: string
  detail?: AlertDetail
  agent?: ApprovalPreview['approvalAgent']
  badge?: number
  approvalPreview?: ApprovalPreview
  approvalSession?: string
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
      },
      route: message.route,
      ticket: message.ticket,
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

/** A local operator installs the matching Apple team's signing key in identity/apns.json. The destination and topic are fixed. */
export async function appleSender(dataDir: string, connectApple: typeof connect = connect): Promise<AppleSend | undefined> {
  try {
    const raw = await readPushFile(join(dataDir, 'identity', 'apns.json'))
    if (!raw) return undefined
    const config = configSchema.parse(JSON.parse(raw.toString('utf8')))
    const key = createPrivateKey(config.privateKey)
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('invalid-key')
    const origin = config.environment === 'production' ? 'https://api.push.apple.com' : 'https://api.sandbox.push.apple.com'
    let bearer = '',
      issued = 0
    return async (message, signal) => {
      if (signal.aborted) return 'retry'
      const timestamp = Math.floor(Date.now() / 1000)
      if (!bearer || timestamp < issued || timestamp - issued >= 3000) {
        const claims = encoded({ alg: 'ES256', kid: config.keyId }) + '.' + encoded({ iss: config.teamId, iat: timestamp })
        bearer = claims + '.' + sign('sha256', Buffer.from(claims), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
        issued = timestamp
      }
      return new Promise<AppleDelivery>(resolve => {
        const session = connectApple(origin)
        let finished = false
        const finish = (result: AppleDelivery) => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          session.destroy()
          resolve(result)
        }
        const abort = () => finish('retry')
        const timer = setTimeout(abort, 8000)
        signal.addEventListener('abort', abort, { once: true })
        session.on('error', abort)
        const live = message.kind !== 'alert'
        const request = session.request({
          ':method': 'POST',
          ':path': '/3/device/' + message.token,
          authorization: 'bearer ' + bearer,
          'apns-topic': 'codes.latch.ios' + (live ? '.push-type.liveactivity' : ''),
          'apns-push-type': live ? 'liveactivity' : 'alert',
          'apns-priority': '10',
          'apns-expiration': String(timestamp + 120),
          'apns-collapse-id': message.ticket,
        })
        let status: number | undefined,
          response = ''
        request.on('response', headers => {
          status = Number(headers[':status'])
        })
        request.setEncoding('utf8')
        request.on('data', (chunk: string) => {
          if (response.length < 1024) response += chunk.slice(0, 1024 - response.length)
        })
        request.on('error', abort)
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
  } catch {
    throw new AppError(500, 'push-config-invalid', '请核对 identity/apns.json 的内容、文件所有者和访问权限。')
  }
}
