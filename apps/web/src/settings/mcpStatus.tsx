import { isMcpToolOn, type McpFailure, type McpHttpServerView, type McpOAuthFailure, type McpServerView } from '@latch-code/protocol'
import { StatusWord, type StatusTone } from '@latch-code/ui'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    signingIn: '登录中',
    loginFailed: '登录失败',
    reloginRequired: '需要重新登录',
    signedOut: '未登录',
    signedIn: '已登录',
    disabled: '已停用',
    untested: '未测试',
    loginRequired: '需要登录',
    failed: '失败',
    toolStatus: (count: number) => `可用 · ${formatNumber(count)} 个工具`,
  },
  {
    signingIn: 'Signing in',
    loginFailed: 'Login failed',
    reloginRequired: 'Log in again',
    signedOut: 'Not logged in',
    signedIn: 'Logged in',
    disabled: 'Disabled',
    untested: 'Not tested',
    loginRequired: 'Login required',
    failed: 'Failed',
    toolStatus: (count: number) => `Available · ${plural(count, { one: '{n} tool', other: '{n} tools' })}`,
  },
)

/** Why a server did not come up, in a few words; the detail is the server's own and stays on the Mac. */
export const MCP_FAILURE_TEXT = defineCopy<Readonly<Record<McpFailure, string>>>(
  {
    'spawn-failed': '命令无法启动',
    exited: '进程已退出',
    timeout: '没有在时限内完成初始化',
    protocol: '回答不是 MCP',
    'list-failed': '没有列出工具',
    'output-too-large': '输出过大',
    'auth-required': '需要登录',
    unreachable: '无法连接',
    refused: 'Latch 没有连接这个地址',
  },
  {
    'spawn-failed': 'Couldn’t launch the command',
    exited: 'Process exited',
    timeout: 'Initialization timed out',
    protocol: 'The response wasn’t MCP',
    'list-failed': 'No tools were listed',
    'output-too-large': 'Output was too large',
    'auth-required': 'Login required',
    unreachable: 'Couldn’t connect',
    refused: 'Latch declined to connect to this address',
  },
)

/** Why a login did not finish or no longer holds: Latch's own words, never the authorization server's. */
export const MCP_LOGIN_FAILURE_TEXT = defineCopy<Readonly<Record<McpOAuthFailure, string>>>(
  {
    discovery: '服务器没有说明去哪里登录',
    resource: '服务器说明的资源与它的地址不符',
    metadata: '读不到授权服务器的说明',
    endpoint: '授权服务器的端点不在确认过的地址上',
    pkce: '授权服务器不支持 PKCE',
    'client-required': '需要填写 Client ID',
    registration: '授权服务器没有接受注册',
    state: '回调与这次登录不符',
    issuer: '回调不是来自确认过的授权服务器',
    denied: '登录被拒绝或取消',
    expired: '登录超时',
    exchange: '授权服务器没有发出令牌',
    token: '授权服务器发出的令牌不合格式',
    scope: '范围超出确认过的',
    refused: 'Latch 没有连接这个地址',
    unreachable: '无法连接授权服务器',
    cancelled: '登录已取消',
    audit: '记录写不进',
    refresh: '续期被拒绝',
    rejected: '服务器不再接受这次登录',
    delete: '没能删除这台 Mac 上的登录',
  },
  {
    discovery: 'The server didn’t provide a login location',
    resource: 'The resource returned by the server doesn’t match its address',
    metadata: 'Couldn’t read authorization server information',
    endpoint: 'The authorization endpoint uses an unconfirmed address',
    pkce: 'The authorization server doesn’t support PKCE',
    'client-required': 'Enter a Client ID',
    registration: 'The authorization server refused registration',
    state: 'The callback doesn’t match this login',
    issuer: 'The callback didn’t come from the confirmed authorization server',
    denied: 'Login was denied or cancelled',
    expired: 'Login timed out',
    exchange: 'The authorization server didn’t issue a token',
    token: 'The authorization server returned a malformed token',
    scope: 'The requested scope exceeds the approved scope',
    refused: 'Latch declined to connect to this address',
    unreachable: 'Couldn’t connect to the authorization server',
    cancelled: 'Login cancelled',
    audit: 'Couldn’t write the audit record',
    refresh: 'Renewal was denied',
    rejected: 'The server no longer accepts this login',
    delete: 'Couldn’t remove the login from this Mac',
  },
)

/** How a remote server's login stands, in a word: amber waits for the person, red is an attempt that failed. */
export function mcpLoginStatus(server: McpHttpServerView): { tone: StatusTone; text: string; reason?: string } | undefined {
  const oauth = server.oauth
  if (!oauth) return undefined
  // 退出登录 did not get the tokens off this Mac: said as it is, not as a login that failed.
  if (oauth.state === 'failed' && oauth.reason === 'delete') return { tone: 'failed', text: MCP_LOGIN_FAILURE_TEXT.delete }
  if (oauth.state === 'signing-in') return { tone: 'running', text: COPY.signingIn }
  if (oauth.state === 'failed')
    return { tone: 'failed', text: COPY.loginFailed, reason: oauth.reason ? MCP_LOGIN_FAILURE_TEXT[oauth.reason] : '' }
  if (oauth.state === 'relogin')
    return { tone: 'warn', text: COPY.reloginRequired, reason: oauth.reason ? MCP_LOGIN_FAILURE_TEXT[oauth.reason] : '' }
  if (oauth.state === 'signed-out') return { tone: 'warn', text: COPY.signedOut }
  return { tone: 'done', text: COPY.signedIn }
}

/** The state word of a server: 已停用, 未测试, 可用 · N 个工具, its login where that waits, or 失败 with the reason. */
export function mcpStatus(server: McpServerView): { tone: StatusTone; text: string; reason?: string } {
  if (!server.enabled) return { tone: 'neutral', text: COPY.disabled }
  const login = server.transport === 'http' ? mcpLoginStatus(server) : undefined
  // A login that is not there yet says more than the last test does.
  if (login && server.transport === 'http' && server.oauth?.state !== 'signed-in') return login
  const report = server.report
  if (!report) return login ?? { tone: 'neutral', text: COPY.untested }
  // A login is something the person does, not a failure.
  if (report.status === 'failed' && report.reason === 'auth-required') return { tone: 'warn', text: COPY.loginRequired }
  if (report.status === 'failed') return { tone: 'failed', text: COPY.failed, reason: report.reason ? MCP_FAILURE_TEXT[report.reason] : '' }
  const on = report.tools.filter(tool => isMcpToolOn(server, tool)).length
  return { tone: 'done', text: COPY.toolStatus(on) }
}

export function McpStatusWord({ server }: { server: McpServerView }) {
  const status = mcpStatus(server)
  return (
    <StatusWord tone={status.tone} title={status.reason || undefined}>
      {status.text}
    </StatusWord>
  )
}
