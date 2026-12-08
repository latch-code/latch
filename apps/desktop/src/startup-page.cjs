'use strict'
// The page main shows when the shell cannot start. Static like 关于 Latch: no script, no preload, no network. Its three
// actions are links to fixed latch://app/startup/ addresses that main intercepts on this window alone (`will-navigate`),
// after a real click or key, and never loads.

const { release } = require('node:os')
const { defineCopy, currentLocale } = require('./locale.cjs')
const { escapeHtml } = require('./proxy.cjs')

/** Each place the shell's start can fail; the copied diagnostics carry the code, never the raw reason. */
const STARTUP_REASONS = Object.freeze([
  'secure-storage',
  'packaged-boot',
  'missing-host-state',
  'host-not-running',
  'host-unverified',
  'device-storage',
  'startup-failed',
])
const HOST_REASONS = new Set(['host-not-running', 'host-unverified'])

const COPY = defineCopy(
  {
    'secure-storage': '此系统没有可用的安全存储，Latch 桌面端拒绝保存设备凭据。',
    'packaged-boot': '无法启动 Latch。请检查 Node.js 安装后重新打开 Latch。',
    'missing-host-state': '缺少 --latch-host-state 参数。请在终端中直接运行 pnpm desktop。',
    'host-not-running': '找不到正在运行的 Latch Host（host.json 缺失或格式不正确）。',
    'host-unverified': '无法验证 Latch Host。',
    'device-storage': '无法打开设备凭据目录。',
    'startup-failed': 'Latch 启动失败。',
    reopen: '请重新打开 Latch 应用。',
    devStart: '请在终端中直接运行 pnpm desktop。',
    storageMac: '在「钥匙串访问」中解锁「登录」钥匙串，然后重试。',
    storageLinux: '安装并解锁 GNOME 钥匙串或 KWallet，然后重试。',
    storageWindows: '用你自己的 Windows 账户登录，然后重试。',
    retry: '重试',
    openLog: '打开日志',
    copy: '复制诊断',
    copied: '已复制',
    details: '详情',
  },
  {
    'secure-storage': 'Secure storage is unavailable on this system. Latch cannot store device credentials.',
    'packaged-boot': 'Latch could not start. Check the Node.js installation and reopen Latch.',
    'missing-host-state': 'The --latch-host-state option is missing. Run pnpm desktop directly from your terminal.',
    'host-not-running': 'The Latch service is not running, or its host.json file is invalid.',
    'host-unverified': 'Couldn’t verify the Latch service.',
    'device-storage': 'Couldn’t open device credential storage.',
    'startup-failed': 'Latch couldn’t start.',
    reopen: 'Reopen the Latch app.',
    devStart: 'Run pnpm desktop directly from your terminal.',
    storageMac: 'Unlock the login keychain in Keychain Access, then retry.',
    storageLinux: 'Install and unlock GNOME Keyring or KWallet, then retry.',
    storageWindows: 'Sign in with your own Windows account, then retry.',
    retry: 'Retry',
    openLog: 'Open Log',
    copy: 'Copy Diagnostics',
    copied: 'Copied',
    details: 'Details',
  },
)

/** Nothing but the page's own inline style. */
const STARTUP_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const STARTUP_SIZE = Object.freeze({ width: 560, height: 320 })
const ACTIONS = Object.freeze({
  retry: 'latch://app/startup/retry',
  log: 'latch://app/startup/log',
  copy: 'latch://app/startup/copy',
})

/** @param {unknown} code @returns {string} */
const reasonOf = code => (typeof code === 'string' && STARTUP_REASONS.includes(code) ? code : 'startup-failed')

/** The action a navigation asks for: only the three fixed addresses, exactly. */
function startupAction(url) {
  for (const [action, address] of Object.entries(ACTIONS)) if (url === address) return action
  return undefined
}

function storageRemedy(platform) {
  if (platform === 'darwin') return COPY.storageMac
  if (platform === 'win32') return COPY.storageWindows
  return COPY.storageLinux
}

/**
 * @param {{ code: string, detail?: string, packaged: boolean, platform: string, log: boolean, copied?: boolean }} input
 */
function startupPage({ code, detail, packaged, platform, log, copied = false }) {
  const reason = reasonOf(code)
  const lines = [Reflect.get(COPY, reason)]
  if (HOST_REASONS.has(reason)) lines.push(packaged ? COPY.reopen : COPY.devStart)
  if (reason === 'secure-storage') lines.push(storageRemedy(platform))
  const actions = [
    `<a class="primary" href="${ACTIONS.retry}">${escapeHtml(COPY.retry)}</a>`,
    ...(log ? [`<a href="${ACTIONS.log}">${escapeHtml(COPY.openLog)}</a>`] : []),
    `<a href="${ACTIONS.copy}">${escapeHtml(copied ? COPY.copied : COPY.copy)}</a>`,
  ]
  const details = detail ? `<details><summary>${escapeHtml(COPY.details)}</summary><pre>${escapeHtml(detail)}</pre></details>` : ''
  return `<!doctype html><html lang="${currentLocale()}"><head><meta charset="utf-8"><title>Latch</title><style>${STYLE}</style></head><body>${lines.map(line => `<p>${escapeHtml(line)}</p>`).join('')}${details}<nav>${actions.join('')}</nav></body></html>`
}

const STYLE = [
  'body{font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;margin:32px 40px;color:#18181b;background:#EBEBEF}',
  'p{margin:0 0 6px}',
  'details{margin-top:10px;color:#52525b}',
  'pre{margin:6px 0 0;max-height:96px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 ui-monospace,Menlo,monospace}',
  'nav{display:flex;gap:8px;margin-top:20px}',
  'a{padding:4px 12px;border:1px solid #d4d4d8;border-radius:6px;background:#fff;color:inherit;text-decoration:none}',
  'a.primary{background:#18181b;border-color:#18181b;color:#fff}',
  '@media (prefers-color-scheme:dark){body{color:#f4f4f5;background:#09090B}details{color:#a1a1aa}a{background:#18181b;border-color:#3f3f46}a.primary{background:#f4f4f5;border-color:#f4f4f5;color:#09090b}}',
].join('')

/**
 * What 复制诊断 copies: the reason's code, the app's version and the system. No path, message or credential: the raw
 * reason stays on the page.
 * @param {{ code: string, version: string, packaged: boolean, platform: string, arch: string, electron: string, release?: string }} input
 */
function startupDiagnostics({ code, version, packaged, platform, arch, electron, release: system = release() }) {
  return [
    `Latch ${version}${packaged ? '' : ' (development)'}`,
    `reason: ${reasonOf(code)}`,
    `platform: ${platform} ${system} ${arch}`,
    `electron: ${electron}`,
  ].join('\n')
}

module.exports = { STARTUP_CSP, STARTUP_REASONS, STARTUP_SIZE, startupAction, startupDiagnostics, startupPage }
