'use strict'
// Main-process-only management for computers with a verified SSH binding.
// The renderer never receives raw SSH exec or shell strings: every operation maps to a fixed remote `latch` command
// (reusing `PATH_PROBE`) and passes validated parameters strictly over child stdin as JSON (secrets never touch argv,
// env, logs or error text). A per-host 0700 OpenSSH ControlMaster socket multiplexes repeated actions (e.g. browsing
// directories) without repeating TCP/SSH handshakes.
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { chmod, lstat, mkdtemp, rm } = require('node:fs/promises')
const http = require('node:http')
const net = require('node:net')
const { join } = require('node:path')
const { exchange, readBody } = require('./host.cjs')
const { LOCAL_API_VERSION } = require('./remote-proxy.cjs')
const {
  PLUGIN_DRAFT_BODY_LIMIT,
  ProxyError,
  REQUEST_BODY_LIMIT,
  discardRequestBody,
  errorResponse,
  forwardResponseHeaders,
  readRequestBody,
} = require('./proxy.cjs')
const {
  PATH_PROBE,
  createAskpassBridge,
  managedSshCredentials,
  parseSshTarget,
  settings: sshSettings,
  sshEnvironment,
} = require('./ssh-computers.cjs')

const CONTROL_PERSIST_SECONDS = 120
const ADMIN_CHANNEL_LIMIT = 6
const DEFAULT_TIMEOUT_MS = 25_000
const CLONE_TIMEOUT_MS = 135_000
const LIFECYCLE_TIMEOUT_MS = 40_000
const BROWSE_OUTPUT_LIMIT = 512 * 1024
const JSON_OUTPUT_LIMIT = 128 * 1024
const ERROR_LIMIT = 8192

const PATH_LIMIT = 4096
const FOLDER_LIMIT = 8
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/u
const PRESET_ID = /^[a-z0-9][a-z0-9-]{0,63}$/u
const HARNESS_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,64}$/u
const PROVIDER_KINDS = new Set(['openai-compatible', 'openai-responses', 'anthropic'])
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/u

const SSH_CONTROL_CHANNELS = Object.freeze({
  browse: 'latch:ssh-control:browse',
  addProject: 'latch:ssh-control:project-add',
  addProjectFolders: 'latch:ssh-control:project-add-folders',
  removeProject: 'latch:ssh-control:project-remove',
  cloneProject: 'latch:ssh-control:project-clone',
  listHarnesses: 'latch:ssh-control:harnesses-list',
  enableHarness: 'latch:ssh-control:harnesses-enable',
  disableHarness: 'latch:ssh-control:harnesses-disable',
  listProviders: 'latch:ssh-control:providers-list',
  addProvider: 'latch:ssh-control:providers-add',
  setProviderKey: 'latch:ssh-control:providers-set-key',
  removeProvider: 'latch:ssh-control:providers-remove',
  restartHost: 'latch:ssh-control:host-restart',
  doctor: 'latch:ssh-control:host-doctor',
  logs: 'latch:ssh-control:host-logs',
})

const HOST_ID_PATTERN = /^[a-z2-7]{52}$/u
const FORBIDDEN = Object.freeze({ ok: false, error: 'forbidden', message: '只接受该 SSH 电脑页面的请求。' })
const NO_GESTURE = Object.freeze({ ok: false, error: 'gesture-required', message: '请在 Latch 页面上点按后再试。' })
const INVALID_INPUT = Object.freeze({ ok: false, error: 'invalid-input', message: '请求参数无效。' })

const isPlainObject = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))

function isPrintable(text) {
  return typeof text === 'string' && !UNPRINTABLE.test(text)
}

function isRemotePath(value) {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && !value.includes('\0')
    && Buffer.byteLength(value, 'utf8') <= PATH_LIMIT
    && isPrintable(value)
  )
}

function validateBrowseInput(raw) {
  if (raw === undefined || raw === null) return {}
  if (!isPlainObject(raw)) return undefined
  const allowed = new Set(['path', 'showHidden', 'limit'])
  if (Object.keys(raw).some(key => !allowed.has(key))) return undefined
  const result = {}
  if (raw.path !== undefined) {
    if (!isRemotePath(raw.path)) return undefined
    result.path = raw.path.trim()
  }
  if (raw.showHidden !== undefined) {
    if (typeof raw.showHidden !== 'boolean') return undefined
    result.showHidden = raw.showHidden
  }
  if (raw.limit !== undefined) {
    if (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 1000) return undefined
    result.limit = raw.limit
  }
  return result
}

function validateAddProjectInput(raw) {
  if (!isPlainObject(raw)) return undefined
  const allowed = new Set(['paths', 'name'])
  if (Object.keys(raw).some(key => !allowed.has(key))) return undefined
  if (!Array.isArray(raw.paths) || raw.paths.length === 0 || raw.paths.length > FOLDER_LIMIT) return undefined
  const paths = []
  for (const item of raw.paths) {
    if (!isRemotePath(item)) return undefined
    const trimmed = item.trim()
    if (!trimmed.startsWith('/')) return undefined
    paths.push(trimmed)
  }
  const result = { paths: [...new Set(paths)] }
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string') return undefined
    const name = raw.name.trim()
    if (!name || [...name].length > 80 || !isPrintable(name)) return undefined
    result.name = name
  }
  return result
}

function validateAddProjectFoldersInput(raw) {
  if (!isPlainObject(raw)) return undefined
  const allowed = new Set(['projectId', 'paths'])
  if (Object.keys(raw).some(key => !allowed.has(key))) return undefined
  if (typeof raw.projectId !== 'string' || !PROJECT_ID.test(raw.projectId) || raw.projectId === 'default') return undefined
  if (!Array.isArray(raw.paths) || raw.paths.length === 0 || raw.paths.length > FOLDER_LIMIT) return undefined
  const paths = []
  for (const item of raw.paths) {
    if (!isRemotePath(item)) return undefined
    const trimmed = item.trim()
    if (!trimmed.startsWith('/')) return undefined
    paths.push(trimmed)
  }
  return { projectId: raw.projectId, paths: [...new Set(paths)] }
}

function validateCloneInput(raw) {
  if (!isPlainObject(raw)) return undefined
  const allowed = new Set(['url', 'parent'])
  if (Object.keys(raw).some(key => !allowed.has(key))) return undefined
  if (typeof raw.url !== 'string' || !isRemotePath(raw.parent)) return undefined
  const url = raw.url.trim()
  const parent = raw.parent.trim()
  if (!url || url.length > 2048 || /\s/u.test(url) || !isPrintable(url) || !parent.startsWith('/')) return undefined
  return { url, parent }
}

function validateProviderAddInput(raw) {
  if (!isPlainObject(raw)) return undefined
  const allowed = new Set([
    'id',
    'presetId',
    'name',
    'kind',
    'baseURL',
    'apiKey',
    'models',
    'defaultModel',
    'confirmOrigin',
    'expectedOrigin',
  ])
  if (Object.keys(raw).some(key => !allowed.has(key))) return undefined
  if (typeof raw.name !== 'string' || !raw.name.trim() || [...raw.name.trim()].length > 80 || !isPrintable(raw.name)) return undefined
  if (typeof raw.kind !== 'string' || !PROVIDER_KINDS.has(raw.kind)) return undefined
  if (typeof raw.baseURL !== 'string' || !raw.baseURL.trim() || raw.baseURL.length > 2048 || /\s/u.test(raw.baseURL.trim()))
    return undefined
  if (raw.id !== undefined && (typeof raw.id !== 'string' || !PROVIDER_ID.test(raw.id))) return undefined
  if (raw.presetId !== undefined && (typeof raw.presetId !== 'string' || !PROVIDER_ID.test(raw.presetId))) return undefined
  if (raw.apiKey !== undefined && (typeof raw.apiKey !== 'string' || raw.apiKey.length > 8192 || /[\u0000-\u001f\u007f]/u.test(raw.apiKey)))
    return undefined
  const models = raw.models === undefined ? [] : raw.models
  if (
    !Array.isArray(models)
    || models.length > 256
    || !models.every(m => typeof m === 'string' && m.length > 0 && m.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(m))
  )
    return undefined
  if (
    raw.defaultModel !== undefined
    && (typeof raw.defaultModel !== 'string'
      || raw.defaultModel.length === 0
      || raw.defaultModel.length > 256
      || /[\u0000-\u001f\u007f]/u.test(raw.defaultModel))
  )
    return undefined
  if (raw.confirmOrigin !== undefined && typeof raw.confirmOrigin !== 'boolean') return undefined
  if (
    raw.expectedOrigin !== undefined
    && (typeof raw.expectedOrigin !== 'string' || raw.expectedOrigin.length === 0 || raw.expectedOrigin.length > 512)
  )
    return undefined
  return {
    ...(raw.id !== undefined ? { id: raw.id } : {}),
    ...(raw.presetId !== undefined ? { presetId: raw.presetId } : {}),
    name: raw.name.trim(),
    kind: raw.kind,
    baseURL: raw.baseURL.trim(),
    ...(raw.apiKey !== undefined ? { apiKey: raw.apiKey } : {}),
    models,
    ...(raw.defaultModel !== undefined ? { defaultModel: raw.defaultModel } : {}),
    ...(raw.confirmOrigin !== undefined ? { confirmOrigin: raw.confirmOrigin } : {}),
    ...(raw.expectedOrigin !== undefined ? { expectedOrigin: raw.expectedOrigin } : {}),
  }
}

function validateProviderKeyInput(raw) {
  if (!isPlainObject(raw)) return undefined
  const allowed = new Set(['id', 'apiKey', 'confirmOrigin', 'expectedOrigin'])
  if (Object.keys(raw).some(key => !allowed.has(key))) return undefined
  if (typeof raw.id !== 'string' || !PROVIDER_ID.test(raw.id)) return undefined
  if (typeof raw.apiKey !== 'string' || raw.apiKey.length === 0 || raw.apiKey.length > 8192 || /[\u0000-\u001f\u007f]/u.test(raw.apiKey))
    return undefined
  if (raw.confirmOrigin !== undefined && typeof raw.confirmOrigin !== 'boolean') return undefined
  if (
    raw.expectedOrigin !== undefined
    && (typeof raw.expectedOrigin !== 'string' || raw.expectedOrigin.length === 0 || raw.expectedOrigin.length > 512)
  )
    return undefined
  return {
    id: raw.id,
    apiKey: raw.apiKey,
    ...(raw.confirmOrigin !== undefined ? { confirmOrigin: raw.confirmOrigin } : {}),
    ...(raw.expectedOrigin !== undefined ? { expectedOrigin: raw.expectedOrigin } : {}),
  }
}

/** Fixed remote `latch` command wrapper with PATH_PROBE and zero shell interpolation. */
function latchRemoteCommand(latchArgs, expectedHost) {
  if (expectedHost !== undefined) {
    if (typeof expectedHost !== 'string' || !/^[a-z2-7]{52}$/u.test(expectedHost)) throw new TypeError('Invalid Host identity')
    latchArgs += ' --expect-host=' + expectedHost
  }
  return `sh -c '${PATH_PROBE}; command -v latch >/dev/null 2>&1 || exit 3; exec latch ${latchArgs}'`
}

/**
 * Read-only POSIX directory listing fallback for older remote Hosts that predate `latch fs browse`.
 * Reads `<showHidden>\n<targetPath>` strictly from stdin (zero shell interpolation) and fences stdout with `fence` so
 * remote login banners are discarded safely.
 */
function buildPosixBrowseCommand(fence) {
  const script = [
    'IFS= read -r show || show=0',
    'IFS= read -r target || target=""',
    'if [ -z "$target" ] || [ "$target" = "~" ]; then target="$HOME"; fi',
    'case "$target" in "~/"*) target="$HOME/${target#~/}" ;; esac',
    'cd -- "$target" 2>/dev/null || exit 12',
    'resolved=$(pwd -P) || exit 12',
    `printf "%s\\n" "${fence}"`,
    'printf "HOME:%s\\n" "$HOME"',
    'printf "PWD:%s\\n" "$resolved"',
    'for f in .[!.]* ..?* *; do',
    ' [ -e "$f" ] || continue;',
    ' case "$f" in .|..) continue ;; esac;',
    ' if [ "$show" != "1" ]; then case "$f" in .*) continue ;; esac; fi;',
    ' if [ -d "$f" ]; then',
    ' if [ -L "$f" ]; then k=L; else k=D; fi;',
    ' if [ -e "$f/.git" ]; then g=1; else g=0; fi;',
    ' printf "E:%s:%s:%s\\n" "$k" "$g" "$f";',
    ' fi;',
    ' done',
  ].join('; ')
  return `sh -c '${script}'`
}

function parsePosixBrowseOutput(stdout, fence, limit = 500) {
  const marker = `${fence}\n`
  const index = stdout.indexOf(marker)
  if (index < 0) return undefined
  const lines = stdout.slice(index + marker.length).split('\n')
  let home = ''
  let resolvedPath = ''
  const entries = []
  let truncated = false
  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/u, '')
    if (!line) continue
    if (line.startsWith('HOME:')) {
      home = line.slice(5)
    } else if (line.startsWith('PWD:')) {
      resolvedPath = line.slice(4)
    } else if (line.startsWith('E:')) {
      const match = /^E:([DL]):([01]):(.+)$/u.exec(line)
      if (!match) continue
      const name = match[3]
      if (!isPrintable(name) || name.includes('/')) continue
      if (entries.length >= limit) {
        truncated = true
        break
      }
      const entryPath = resolvedPath === '/' ? `/${name}` : `${resolvedPath}/${name}`
      entries.push({
        name,
        path: entryPath,
        kind: match[1] === 'L' ? 'symlink-dir' : 'dir',
        ...(match[2] === '1' ? { isGitRepo: true } : {}),
      })
    }
  }
  if (!resolvedPath) return undefined
  entries.sort((left, right) => left.name.localeCompare(right.name, 'en', { sensitivity: 'base' }))
  const effectiveHome = home || resolvedPath
  const parent = resolvedPath === '/' ? null : resolvedPath.replace(/\/[^/]+$/u, '') || '/'
  const roots = [{ label: '~', path: effectiveHome }]
  if (effectiveHome !== '/') roots.push({ label: '/', path: '/' })
  return {
    path: resolvedPath,
    parent,
    home: effectiveHome,
    roots,
    entries,
    ...(truncated ? { truncated: true } : {}),
    source: 'posix-fallback',
  }
}

const SECRET_LIKE_STDERR =
  /(?:sk-|token|secret|password|bearer|gh[pousr]_|github_pat_|AKIA|ASIA|xox[abprs]-|AIza|lmg1\.|lbt1\.|lst1\.|ldc1\.|ln[wp]1\.|l[rn][tsd]1\.|lp[io]1-|LATCHPAIR|LATCHBOOK|PRIVATE KEY|Latch-Device|latch_[a-z2-7]{8}=|:[^/\s@]+@)/iu

function classifySshExecFailure(code, stderr) {
  if (code === 3) return { error: 'ssh-latch-missing', message: '那台电脑上找不到 latch 命令。' }
  if (code === 12) return { error: 'path-not-found', message: '找不到或无法读取该远端目录。' }
  if (code === 255) {
    if (/host key for .* has changed|remote host identification has changed/iu.test(stderr)) {
      return { error: 'ssh-host-key-changed', message: '那台电脑的主机密钥已变化，已停止连接。' }
    }
    if (/permission denied|passphrase|password/iu.test(stderr)) {
      return { error: 'ssh-login', message: '这台 Mac 无法免密登录那台电脑。请检查 SSH 密钥或在设置中配置免密公钥。' }
    }
    return { error: 'ssh-unreachable', message: '无法经 SSH 连接到那台电脑。' }
  }
  const cleanLine = stderr
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line.length > 0 && !/^Warning:/iu.test(line))
  if (cleanLine?.includes('SSH 目标与已配对的 Host 不符'))
    return { error: 'wrong-host', message: 'SSH 目标与已配对的 Host 不符。请核对 SSH 配置。' }
  if (cleanLine?.includes('有完全访问会话正在运行或等你处理')) {
    return { error: 'presence-blocked', message: '有完全访问会话正在运行或等你处理。请等它结束后再试。' }
  }
  if (cleanLine?.includes('仍有会话在运行或等待审批')) {
    return { error: 'host-busy', message: '仍有会话在运行或等待审批。请等它们结束后再重启，或确认强制重启。' }
  }
  if (cleanLine && cleanLine.length <= 240 && isPrintable(cleanLine) && !SECRET_LIKE_STDERR.test(cleanLine)) {
    return { error: 'remote-command-failed', message: cleanLine }
  }
  return { error: 'remote-command-failed', message: '远端操作未能完成。' }
}

/** The installed CLI keeps its public JSON format (lists are arrays). Normalize at the SSH
 * boundary so all renderers receive the same validated shapes, including after an upgrade. */
function controlResult(args, data) {
  const invalid = () => {
    throw new TypeError('Unexpected remote response')
  }
  const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]))
  const provider = value => {
    if (
      !isPlainObject(value)
      || !PROVIDER_ID.test(value.id)
      || typeof value.name !== 'string'
      || !PROVIDER_KINDS.has(value.kind)
      || typeof value.baseURL !== 'string'
      || !Array.isArray(value.models)
      || !value.models.every(isPrintable)
    )
      return invalid()
    return pick(value, ['id', 'name', 'kind', 'presetId', 'baseURL', 'models', 'defaultModel', 'enabled', 'hasKey', 'originConfirmed'])
  }
  const harness = value => {
    if (
      !isPlainObject(value)
      || typeof value.id !== 'string'
      || !HARNESS_ID.test(value.id)
      || !isPrintable(value.name)
      || typeof value.status !== 'string'
    )
      return invalid()
    return pick(value, [
      'id',
      'presetId',
      'name',
      'saved',
      'enabled',
      'status',
      'path',
      'install',
      'upgrade',
      'need',
      'missingAdapter',
      'statusMessage',
    ])
  }
  if (args.startsWith('harness list')) {
    const entries = Array.isArray(data) ? data : data?.harnesses
    if (!Array.isArray(entries)) return invalid()
    return { harnesses: entries.map(harness) }
  }
  if (args.startsWith('provider list')) {
    const entries = Array.isArray(data) ? data : data?.providers
    if (!Array.isArray(entries)) return invalid()
    return { providers: entries.map(provider) }
  }
  if (!isPlainObject(data)) return invalid()
  if (args.startsWith('provider add') || args.startsWith('provider set-key')) return { provider: provider(data.provider) }
  if (args.startsWith('project add')) {
    const space = data.workspace
    if (!space || typeof space.id !== 'string' || !PROJECT_ID.test(space.id) || !isPrintable(space.name) || !isRemotePath(space.path))
      return invalid()
    if (!Array.isArray(data.refused) || data.refused.some(item => !item || typeof item.code !== 'string')) return invalid()
    return {
      workspace: pick(space, ['id', 'name', 'path']),
      refused: data.refused.map(item => pick(item, ['path', 'status', 'code', 'message'])),
    }
  }
  if (args.startsWith('project clone')) {
    const clone = data.clone ?? data
    const id = clone.workspaceId ?? data.workspace?.id
    if (typeof id !== 'string' || !PROJECT_ID.test(id) || (clone.status && clone.status !== 'done')) return invalid()
    return { workspace: { id }, status: 'done' }
  }
  if (args.startsWith('fs browse') && (!isRemotePath(data.path) || !Array.isArray(data.entries) || !Array.isArray(data.roots)))
    return invalid()
  return data
}

/**
 * Manages per-host OpenSSH ControlMaster sockets and executes strictly allowlisted Latch control operations.
 * @param {{ managedSsh?: { directory: string, safeStorage: any }, sshPath?: string, env?: NodeJS.ProcessEnv, spawnProcess?: typeof spawn, requireIdentity?: (hostId: string) => boolean, sharedMaster?: (hostId: string) => string | undefined, authorized?: (hostId:string,target:string)=>boolean }} [options]
 */
function createSshControl({
  managedSsh,
  sshPath,
  requireIdentity = () => false,
  authorized = () => true,
  sharedMaster = () => undefined,
  env = process.env,
  spawnProcess = spawn,
} = {}) {
  /** @type {Map<string, { dir: string, controlPath: string, target: string }>} */
  const masters = new Map()
  const adminTunnels = new Map()
  const adminConnecting = new Map()
  const resolveSshPath = () => sshPath ?? sshSettings.sshPath

  async function ensureMaster(hostId, targetDisplay) {
    const existing = masters.get(hostId)
    if (existing && existing.target === targetDisplay) {
      const dirInfo = await lstat(existing.dir).catch(() => undefined)
      if (dirInfo?.isDirectory()) return existing.controlPath
    }
    if (existing) await close(hostId)
    const dir = await mkdtemp('/tmp/latch-sctl-')
    await chmod(dir, 0o700)
    const controlPath = join(dir, 'm')
    masters.set(hostId, { dir, controlPath, target: targetDisplay })
    return controlPath
  }

  // The clock starts when the last reply is consumed. A plugin method can run for two minutes.
  function idleAdminTunnel(hostId, tunnel) {
    if (tunnel.closed || tunnel.active || tunnel.idleTimer) return
    const timer = setTimeout(() => void closeAdminTunnel(hostId, tunnel), 90_000)
    timer.unref?.()
    tunnel.idleTimer = timer
  }

  async function closeAdminTunnel(hostId, tunnel = adminTunnels.get(hostId)) {
    if (!tunnel || tunnel.closed) return
    if (adminTunnels.get(hostId) === tunnel) adminTunnels.delete(hostId)
    tunnel.closed = true
    clearTimeout(tunnel.idleTimer)
    for (const wake of tunnel.waiting) wake()
    for (const agent of tunnel.channels) agent.destroy()
    await tunnel.closeTunnel().catch(() => {})
    await rm(tunnel.dir, { recursive: true, force: true }).catch(() => {})
  }

  async function close(hostId) {
    adminConnecting.delete(hostId)
    await closeAdminTunnel(hostId)
    const entry = masters.get(hostId)
    if (!entry) return
    masters.delete(hostId)
    const parsed = parseSshTarget(entry.target)
    if (parsed) {
      const sockInfo = await lstat(entry.controlPath).catch(() => undefined)
      if (sockInfo?.isSocket()) {
        await new Promise(resolve => {
          let child
          try {
            child = spawnProcess(
              resolveSshPath(),
              [
                '-O',
                'exit',
                '-o',
                `ControlPath=${entry.controlPath}`,
                ...(parsed.port !== undefined ? ['-p', String(parsed.port)] : []),
                '--',
                parsed.destination,
              ],
              { stdio: 'ignore', env: sshEnvironment(env), windowsHide: true },
            )
          } catch {
            resolve(undefined)
            return
          }
          const timer = setTimeout(() => {
            try {
              child.kill('SIGKILL')
            } catch {}
            resolve(undefined)
          }, 1_500)
          timer.unref?.()
          child.once('error', () => {
            clearTimeout(timer)
            resolve(undefined)
          })
          child.once('close', () => {
            clearTimeout(timer)
            resolve(undefined)
          })
        })
      }
    }
    await rm(entry.dir, { recursive: true, force: true }).catch(() => {})
  }

  async function closeAll() {
    const ids = new Set([...masters.keys(), ...adminTunnels.keys(), ...adminConnecting.keys()])
    await Promise.all([...ids].map(hostId => close(hostId)))
  }

  async function execRemote({
    hostId,
    sshTarget,
    managedKey,
    remoteCommand,
    pinnedMaster = undefined,
    stdinText = '',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    outputLimit = JSON_OUTPUT_LIMIT,
  }) {
    const parsed = parseSshTarget(sshTarget)
    if (!parsed) return { ok: false, error: 'ssh-target-invalid', message: '无效的 SSH 主机目标。' }

    let identityFile
    let passphraseProvider
    if (!pinnedMaster && managedKey && managedSsh) {
      const loaded = await managedSshCredentials(managedSsh)
      if (loaded) {
        identityFile = loaded.identityFile
        passphraseProvider = loaded.passphraseProvider
      }
    }

    const controlPath = pinnedMaster ?? (hostId ? (sharedMaster(hostId) ?? (await ensureMaster(hostId, parsed.display))) : undefined)
    const bridge =
      identityFile && typeof passphraseProvider === 'function'
        ? await createAskpassBridge(async rawPrompt =>
            /enter passphrase for key/iu.test(String(rawPrompt ?? '')) ? passphraseProvider() : null,
          )
        : undefined

    const args = [
      '-T',
      '-o',
      bridge ? 'BatchMode=no' : 'BatchMode=yes',
      ...(bridge ? ['-o', 'NumberOfPasswordPrompts=1'] : []),
      '-o',
      'ConnectTimeout=10',
      '-o',
      controlPath && !pinnedMaster ? 'ControlMaster=auto' : 'ControlMaster=no',
      ...(controlPath ? ['-o', `ControlPath=${controlPath}`] : []),
      ...(pinnedMaster ? ['-o', 'ProxyCommand=/usr/bin/false'] : controlPath ? ['-o', `ControlPersist=${CONTROL_PERSIST_SECONDS}`] : []),
      ...(identityFile ? ['-i', identityFile] : []),
      '-o',
      'ClearAllForwardings=yes',
      '-o',
      'ForwardAgent=no',
      '-o',
      'ForwardX11=no',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'RemoteCommand=none',
      '-o',
      'RequestTTY=no',
      ...(parsed.port !== undefined ? ['-p', String(parsed.port)] : []),
      '--',
      parsed.destination,
      remoteCommand,
    ]

    try {
      return await new Promise(resolve => {
        let child
        try {
          child = spawnProcess(resolveSshPath(), args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: sshEnvironment(env, bridge?.env),
            windowsHide: true,
          })
        } catch {
          resolve({ ok: false, error: 'ssh-unreachable', message: '无法启动 ssh 客户端。' })
          return
        }
        let stdout = ''
        let stderr = ''
        let settled = false
        const finish = result => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          resolve(result)
        }
        const stop = (error, message) => {
          try {
            child.kill('SIGKILL')
          } catch {}
          child.stdout?.destroy()
          child.stderr?.destroy()
          finish({ ok: false, error, message })
        }
        const timer = setTimeout(() => stop('ssh-timeout', '远端操作超时，请稍后重试。'), timeoutMs)
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => {
          if (stdout.length + chunk.length > outputLimit) {
            stop('output-too-large', '远端返回内容过大。')
            return
          }
          stdout += chunk
        })
        child.stderr.on('data', chunk => {
          if (stderr.length < ERROR_LIMIT) stderr += chunk.slice(0, ERROR_LIMIT - stderr.length)
        })
        child.once('error', () => finish({ ok: false, error: 'ssh-unreachable', message: '无法经 SSH 连接到那台电脑。' }))
        child.once('close', code => {
          if (settled) return
          finish({ ok: code === 0, code, stdout, stderr, controlPath })
        })
        child.stdin.on('error', () => {})
        child.stdin.end(stdinText, 'utf8')
      })
    } finally {
      await bridge?.stop()
    }
  }

  async function runLatchJson(opts) {
    const verify = opts.hostId && requireIdentity(opts.hostId)
    let pinnedMaster
    // stdin is delivered as soon as ssh starts. Check the Host *before* sending a provider
    // credential, then prohibit falling back to a new login if the verified socket disappears.
    if (verify && opts.sensitive) {
      const verified = await verifiedMaster(opts)
      if (!verified || !requireIdentity(opts.hostId)) return { ok: false, error: 'wrong-host', message: '未能核对远端 Host，未发送密钥。' }
      pinnedMaster = verified.path
    }
    if (opts.sensitive && !authorized(opts.hostId, opts.sshTarget)) return FORBIDDEN
    const raw = await execRemote({
      ...opts,
      pinnedMaster,
      remoteCommand: latchRemoteCommand(opts.latchArgs, verify ? opts.hostId : undefined),
    })
    if (!raw.ok && raw.code === undefined) return raw
    if (raw.ok) {
      const trimmed = raw.stdout.trim()
      try {
        return { ok: true, data: controlResult(opts.latchArgs, trimmed ? JSON.parse(trimmed) : {}) }
      } catch {
        return { ok: false, error: 'invalid-response', message: '远端返回格式无效（可能是旧版 Latch）。' }
      }
    }
    return { ok: false, ...classifySshExecFailure(raw.code, opts.sensitive ? '' : raw.stderr), rawCode: raw.code }
  }

  async function verifiedMaster({ hostId, sshTarget, managedKey }) {
    if (!requireIdentity(hostId)) return
    const raw = await execRemote({ hostId, sshTarget, managedKey, remoteCommand: latchRemoteCommand('status --json', hostId) })
    if (!raw.ok || !raw.controlPath) return
    let data
    try {
      data = JSON.parse(raw.stdout)
    } catch {
      return
    }
    if (
      data?.hostId !== hostId
      || data?.status !== 'running'
      || !Number.isInteger(data.loopbackPort)
      || data.loopbackPort < 1
      || data.loopbackPort > 65535
    )
      return
    const path = raw.controlPath
    if (!(await lstat(path).catch(() => undefined))?.isSocket()) return
    if (path !== (sharedMaster(hostId) ?? masters.get(hostId)?.controlPath)) return
    return { path, port: data.loopbackPort }
  }

  async function browse({ hostId, sshTarget, managedKey, path, showHidden, limit }) {
    const primary = await runLatchJson({
      hostId,
      sshTarget,
      managedKey,
      latchArgs: 'fs browse --stdin-json --json',
      stdinText: JSON.stringify({
        ...(path !== undefined ? { path } : {}),
        ...(showHidden !== undefined ? { showHidden } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
      outputLimit: BROWSE_OUTPUT_LIMIT,
    })
    if (primary.ok && primary.data && typeof primary.data.path === 'string' && Array.isArray(primary.data.entries)) {
      return { ok: true, data: primary.data }
    }
    // Older remote Hosts lack `latch fs browse` (exits 1 with usage text): fall back cleanly to read-only POSIX listing.
    const shouldFallback =
      !primary.ok
      && !requireIdentity(hostId)
      && primary.error !== 'ssh-login'
      && primary.error !== 'ssh-host-key-changed'
      && primary.error !== 'ssh-unreachable'
      && primary.error !== 'ssh-timeout'
      && primary.rawCode !== 255
    if (!shouldFallback) {
      return { ok: false, error: primary.error, message: primary.message }
    }
    const fence = `LATCH_BROWSE_${randomBytes(16).toString('hex')}`
    const fallback = await execRemote({
      hostId,
      sshTarget,
      managedKey,
      remoteCommand: buildPosixBrowseCommand(fence),
      stdinText: `${showHidden ? '1' : '0'}\n${path ?? ''}\n`,
      outputLimit: BROWSE_OUTPUT_LIMIT,
    })
    if (!fallback.ok) {
      return { ok: false, ...classifySshExecFailure(fallback.code, fallback.stderr ?? '') }
    }
    const parsed = parsePosixBrowseOutput(fallback.stdout, fence, limit ?? 500)
    if (!parsed) return { ok: false, error: 'browse-failed', message: '无法读取远端目录列表。' }
    return { ok: true, data: parsed }
  }

  // A socket is released to the pool only after checking this exact connection. If it closes,
  // the agent cannot silently connect to another Host now listening at the same path.
  async function openAdminChannel(socketPath, hostId, timeoutMs) {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1, timeout: 15_000 })
    try {
      const { response } = await exchange(
        () => http.request({ socketPath, agent, path: '/link/api/health', headers: { host: 'latch.unix', accept: 'application/json' } }),
        { timeoutMs },
      )
      const socket = response.socket
      const bytes = await readBody(response, 64 * 1024, { timeoutMs })
      const info = JSON.parse(bytes.toString('utf8'))
      if (response.statusCode !== 200 || !info?.ok || info.hostId !== hostId || info.apiVersion !== LOCAL_API_VERSION || socket.destroyed)
        throw new Error('Unverified SSH Host')
      agent.createConnection = (_options, callback) => {
        const error = Object.assign(new Error('Verified connection ended'), { code: 'ECONNREFUSED' })
        if (!callback) throw error
        process.nextTick(callback, error)
      }
      return { agent, socket }
    } catch {
      agent.destroy()
      return undefined
    }
  }

  const STDIO_UNIX_BRIDGE_SCRIPT = [
    PATH_PROBE,
    'command -v latch >/dev/null 2>&1 || exit 3',
    'lb=$(readlink -f -- "$(command -v latch)" 2>/dev/null || command -v latch)',
    'rd=$(dirname -- "$(dirname -- "$lb")")',
    'if [ -x "$rd/runtime/bin/node" ]; then PATH="$rd/runtime/bin:$PATH"; export PATH',
    'elif [ -f "$rd/.latch-node-bin" ] && [ ! -L "$rd/.latch-node-bin" ]; then IFS= read -r lnb < "$rd/.latch-node-bin" || lnb=""; if [ -n "$lnb" ] && [ -x "$lnb/node" ]; then PATH="$lnb:$PATH"; export PATH; fi; fi',
    'exec node --disable-sigusr1 -e "const net=require(\\"node:net\\");let buf=Buffer.alloc(0);const onData=chunk=>{buf=Buffer.concat([buf,chunk]);const nl=buf.indexOf(10);if(nl<0){if(buf.length>4096)process.exit(2);return;}process.stdin.off(\\"data\\",onData);process.stdin.pause();const sock=buf.subarray(0,nl).toString(\\"utf8\\");const rest=buf.subarray(nl+1);const c=net.connect(sock,()=>{if(rest.length)c.write(rest);process.stdin.pipe(c);c.pipe(process.stdout);});c.on(\\"error\\",()=>process.exit(1));c.on(\\"end\\",()=>process.stdin.destroy());};process.stdin.on(\\"data\\",onData);"',
  ].join('; ')

  async function openAdminTunnel({ hostId, sshTarget, managedKey }, opening) {
    const parsed = parseSshTarget(sshTarget)
    if (!parsed) return { ok: false, status: 400, error: 'ssh-target-invalid', message: '无效的 SSH 主机目标。' }
    const current = () => adminConnecting.get(hostId) === opening && authorized(hostId, sshTarget)
    if (!current() || !HOST_ID_PATTERN.test(hostId)) return { ...FORBIDDEN, status: 403 }
    const statusRaw = await execRemote({
      hostId,
      sshTarget,
      managedKey,
      remoteCommand: latchRemoteCommand('status --json', hostId),
    })
    if (!statusRaw.ok) {
      const failure = statusRaw.code !== undefined ? classifySshExecFailure(statusRaw.code, statusRaw.stderr ?? '') : statusRaw
      return { ok: false, status: 502, error: failure.error ?? 'ssh-unreachable', message: failure.message ?? '无法连接远端 Host。' }
    }
    let data
    try {
      data = JSON.parse(statusRaw.stdout)
    } catch {
      return { ok: false, status: 502, error: 'invalid-response', message: '无法解析远端 Host 状态。' }
    }
    if (data?.status !== 'running' || (hostId && data?.hostId !== hostId)) {
      return {
        ok: false,
        status: data?.hostId && hostId && data.hostId !== hostId ? 409 : 502,
        error: data?.hostId && hostId && data.hostId !== hostId ? 'wrong-host' : 'ssh-host-unavailable',
        message: data?.hostId && hostId && data.hostId !== hostId ? 'SSH 目标与已配对的 Host 不符。' : '那台电脑的 Latch 没有运行。',
      }
    }
    const remoteSocketPath =
      typeof data.socketPath === 'string' && data.socketPath.startsWith('/') && isRemotePath(data.socketPath)
        ? data.socketPath
        : typeof data.dataDir === 'string' && data.dataDir.startsWith('/') && isRemotePath(data.dataDir)
          ? join(data.dataDir, 'host.sock')
          : undefined
    if (!remoteSocketPath) {
      return { ok: false, status: 502, error: 'invalid-response', message: '无法确定远端 Host 的套接字位置。' }
    }

    const controlPath = statusRaw.controlPath
    const master = controlPath && (await lstat(controlPath).catch(() => undefined))
    if (!current() || !master?.isSocket() || controlPath !== (sharedMaster(hostId) ?? masters.get(hostId)?.controlPath))
      return { ...FORBIDDEN, status: 403 }

    const dir = await mkdtemp('/tmp/latch-sadm-')
    const localSocketPath = join(dir, 'a.sock')
    const destination = [...(parsed.port !== undefined ? ['-p', String(parsed.port)] : []), '--', parsed.destination]
    const forwarding = operation =>
      new Promise(resolve => {
        let child
        try {
          child = spawnProcess(
            resolveSshPath(),
            [
              '-F',
              '/dev/null',
              '-S',
              controlPath,
              '-O',
              operation,
              '-o',
              'StreamLocalBindMask=0177',
              '-o',
              'StreamLocalBindUnlink=yes',
              '-L',
              `${localSocketPath}:${remoteSocketPath}`,
              ...destination,
            ],
            { stdio: 'ignore', env: sshEnvironment(env), windowsHide: true },
          )
        } catch {
          resolve(false)
          return
        }
        const timer = setTimeout(
          () => {
            child.kill('SIGKILL')
            resolve(false)
          },
          operation === 'forward' ? 4_000 : 1_500,
        )
        timer.unref?.()
        child.once('error', () => {
          clearTimeout(timer)
          resolve(false)
        })
        child.once('close', code => {
          clearTimeout(timer)
          resolve(code === 0)
        })
      })

    const tunnel = {
      dir,
      localSocketPath,
      controlPath,
      master,
      target: parsed.display,
      active: 0,
      waiting: new Set(),
      idle: /** @type {Array<NonNullable<Awaited<ReturnType<typeof openAdminChannel>>>>} */ ([]),
      channels: new Set(),
      closeTunnel: async () => {},
    }
    let installed = false
    try {
      await chmod(dir, 0o700)
      let channel
      if (await forwarding('forward')) {
        tunnel.closeTunnel = () => forwarding('cancel')
        await chmod(localSocketPath, 0o600).catch(() => {})
        channel = await openAdminChannel(localSocketPath, hostId, 4_000)
        if (!channel) await tunnel.closeTunnel()
      }

      // StreamLocalForwarding may be disabled. Stdio must reuse the verified master too.
      if (!channel && current()) {
        await rm(localSocketPath, { force: true })
        const children = new Set()
        const server = net.createServer(client => {
          let child
          try {
            child = spawnProcess(
              resolveSshPath(),
              [
                '-F',
                '/dev/null',
                '-T',
                '-S',
                controlPath,
                '-o',
                'BatchMode=yes',
                '-o',
                'ControlMaster=no',
                '-o',
                'ProxyCommand=/usr/bin/false',
                '-o',
                'ClearAllForwardings=yes',
                '-o',
                'ForwardAgent=no',
                '-o',
                'ForwardX11=no',
                '-o',
                'PermitLocalCommand=no',
                '-o',
                'RequestTTY=no',
                ...destination,
                `sh -c '${STDIO_UNIX_BRIDGE_SCRIPT}'`,
              ],
              { stdio: ['pipe', 'pipe', 'ignore'], env: sshEnvironment(env), windowsHide: true },
            )
          } catch {
            client.destroy()
            return
          }
          children.add(child)
          const stop = () => {
            child.kill('SIGTERM')
            client.destroy()
          }
          client.once('error', stop)
          client.once('close', () => child.stdin.end())
          child.once('error', stop)
          child.stdin.once('error', stop)
          child.stdout.once('error', stop)
          child.once('close', () => {
            children.delete(child)
            client.end()
          })
          child.stdin.write(`${remoteSocketPath}\n`)
          client.pipe(child.stdin)
          child.stdout.pipe(client)
        })
        tunnel.closeTunnel = async () => {
          for (const child of children) child.kill('SIGKILL')
          await new Promise(resolve => server.close(() => resolve(undefined)))
        }
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(localSocketPath, () => resolve(undefined))
        })
        await chmod(localSocketPath, 0o600)
        channel = await openAdminChannel(localSocketPath, hostId, 8_000)
      }
      if (!channel)
        return { ok: false, status: 502, error: 'ssh-forward-failed', message: '无法核对远端 Host 管理通道，请检查连接与版本。' }
      tunnel.channels.add(channel.agent)
      tunnel.idle.push(channel)
      if (!current()) return { ...FORBIDDEN, status: 403 }
      adminTunnels.set(hostId, tunnel)
      installed = true
      idleAdminTunnel(hostId, tunnel)
      return { ok: true, tunnel }
    } finally {
      if (!installed) await closeAdminTunnel(hostId, tunnel)
    }
  }

  async function ensureAdminTunnel(opts) {
    const { hostId, sshTarget } = opts
    const parsed = parseSshTarget(sshTarget)
    if (!parsed) return { ok: false, status: 400, error: 'ssh-target-invalid', message: '无效的 SSH 主机目标。' }
    const existing = adminTunnels.get(hostId)
    if (existing && !existing.closed) {
      const master = await lstat(existing.controlPath).catch(() => undefined)
      if (
        existing.target === parsed.display
        && master?.isSocket()
        && master.dev === existing.master.dev
        && master.ino === existing.master.ino
        && existing.controlPath === (sharedMaster(hostId) ?? masters.get(hostId)?.controlPath)
      )
        return { ok: true, tunnel: existing }
      await closeAdminTunnel(hostId, existing)
    }
    const inflight = adminConnecting.get(hostId)
    if (inflight) return inflight.target === parsed.display ? inflight.promise : { ...FORBIDDEN, status: 403 }
    const opening = { target: parsed.display }
    adminConnecting.set(hostId, opening)
    opening.promise = openAdminTunnel(opts, opening).finally(() => {
      if (adminConnecting.get(hostId) === opening) adminConnecting.delete(hostId)
    })
    return opening.promise
  }

  async function adminRequest({
    hostId,
    sshTarget,
    managedKey,
    method,
    path,
    headers,
    body,
    signal,
    timeoutMs = 65_000,
    current = () => true,
  }) {
    const allowed = () => authorized(hostId, sshTarget) && current()
    const aborted = { ok: false, status: 499, error: 'aborted', message: '请求已取消。' }
    const timedOut = { ok: false, status: 504, error: 'host-timeout', message: '那台电脑没有在时限内回答，请稍后再试。' }
    const unavailable = { ok: false, status: 502, error: 'ssh-unreachable', message: '无法经 SSH 通道访问远端 Host。' }
    const outgoing = { host: 'latch.unix', accept: headers?.accept ?? 'application/json' }
    for (const key of ['content-type', 'accept-language', 'sec-fetch-dest']) if (headers?.[key]) outgoing[key] = headers[key]
    if (path.split('?')[0] === '/link/api/cli/plugins/lark/auto-reply') {
      const deviceId = headers?.['x-latch-ssh-device-id']
      if (!/^dev_[A-Za-z0-9_-]{22}$/u.test(deviceId)) return { ...FORBIDDEN, status: 403 }
      outgoing['x-latch-ssh-device-id'] = deviceId
    }
    if (body) outgoing['content-length'] = String(body.length)
    const deadline = AbortSignal.timeout(timeoutMs)
    const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline
    for (let attempt = 0; attempt < 2; attempt++) {
      if (bounded.aborted) return signal?.aborted ? aborted : timedOut
      if (!allowed()) return { ...FORBIDDEN, status: 403 }
      const opened = await ensureAdminTunnel({ hostId, sshTarget, managedKey }).catch(() => unavailable)
      if (!opened.ok) return opened
      const { tunnel } = opened
      // Each stdio channel owns a remote process. Queue bursts (e.g. loading service
      // states) within the request deadline and recheck authority before any write.
      while (!tunnel.closed && !bounded.aborted && tunnel.active >= ADMIN_CHANNEL_LIMIT) {
        await new Promise(resolve => {
          const wake = () => {
            bounded.removeEventListener('abort', wake)
            tunnel.waiting.delete(wake)
            resolve(undefined)
          }
          tunnel.waiting.add(wake)
          bounded.addEventListener('abort', wake, { once: true })
        })
      }
      clearTimeout(tunnel.idleTimer)
      tunnel.idleTimer = undefined
      tunnel.active++
      let channel
      let wrote = false
      try {
        if (bounded.aborted) return signal?.aborted ? aborted : timedOut
        if (tunnel.closed || !allowed()) return { ...FORBIDDEN, status: 403 }
        while ((channel = tunnel.idle.pop()) && channel.socket.destroyed) tunnel.channels.delete(channel.agent)
        if (!channel) {
          channel = await openAdminChannel(tunnel.localSocketPath, hostId, 8_000)
          if (!channel) return unavailable
          tunnel.channels.add(channel.agent)
        }
        if (bounded.aborted) return signal?.aborted ? aborted : timedOut
        if (tunnel.closed || !allowed()) return { ...FORBIDDEN, status: 403 }
        const { response } = await exchange(
          () => {
            const req = http.request({ socketPath: tunnel.localSocketPath, agent: channel.agent, method, path, headers: outgoing })
            req.once('socket', () => {
              wrote = true
            })
            return req
          },
          { body, signal: bounded },
        )
        const bytes = await readBody(response, PLUGIN_DRAFT_BODY_LIMIT + 1024 * 1024, { signal: bounded })
        if (!allowed()) return { ...FORBIDDEN, status: 403 }
        if (response.statusCode === 401)
          return { ok: false, status: 409, error: 'outdated', message: '那台电脑上的 Latch 版本较旧，请先在「设置 › 电脑」检查更新。' }
        return { ok: true, status: response.statusCode, headers: response.headers, body: bytes }
      } catch (error) {
        if (signal?.aborted) return aborted
        const code = error && typeof error === 'object' && Reflect.get(error, 'code')
        if (bounded.aborted || code === 'ABORT_ERR' || code === 'ETIMEDOUT') return timedOut
        if (attempt || (wrote && method !== 'GET' && method !== 'HEAD')) return unavailable
      } finally {
        if (channel) {
          if (tunnel.closed || channel.socket.destroyed) {
            tunnel.channels.delete(channel.agent)
            channel.agent.destroy()
          } else {
            tunnel.idle.push(channel)
          }
        }
        tunnel.active--
        tunnel.waiting.values().next().value?.()
        idleAdminTunnel(hostId, tunnel)
      }
    }
    return unavailable
  }

  return {
    close,
    closeAll,
    browse,
    adminRequest,
    // A terminal or preview is allowed to reuse this exact connection only. A failed master
    // never falls through to a fresh login using an alias that may now point elsewhere.
    verifiedMaster,
    addProject({ hostId, sshTarget, managedKey, paths, name }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'project add --stdin-json --json',
        stdinText: JSON.stringify({ paths, ...(name !== undefined ? { name } : {}) }),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    addProjectFolders({ hostId, sshTarget, managedKey, projectId, paths }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'project add-folder --stdin-json --json',
        stdinText: JSON.stringify({ projectId, paths }),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    removeProject({ hostId, sshTarget, managedKey, projectId }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'project remove --stdin-json --json',
        stdinText: JSON.stringify({ projectId }),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    cloneProject({ hostId, sshTarget, managedKey, url, parent }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'project clone --stdin-json --json',
        stdinText: JSON.stringify({ url, parent }),
        timeoutMs: CLONE_TIMEOUT_MS,
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    listHarnesses({ hostId, sshTarget, managedKey, recheck = false }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: recheck ? 'harness list --recheck --json' : 'harness list --json',
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    enableHarness({ hostId, sshTarget, managedKey, presetId }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'harness enable --stdin-json --json',
        stdinText: JSON.stringify({ presetId }),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    disableHarness({ hostId, sshTarget, managedKey, id }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'harness disable --stdin-json --json',
        stdinText: JSON.stringify({ id }),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    listProviders({ hostId, sshTarget, managedKey }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'provider list --json',
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    addProvider({ hostId, sshTarget, managedKey, provider }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'provider add --stdin-json --json',
        sensitive: Boolean(provider.apiKey),
        stdinText: JSON.stringify(provider),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    setProviderKey({ hostId, sshTarget, managedKey, id, apiKey, confirmOrigin, expectedOrigin }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'provider set-key --stdin-json --json',
        sensitive: true,
        stdinText: JSON.stringify({
          id,
          apiKey,
          ...(confirmOrigin !== undefined ? { confirmOrigin } : {}),
          ...(expectedOrigin !== undefined ? { expectedOrigin } : {}),
        }),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    removeProvider({ hostId, sshTarget, managedKey, id }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'provider remove --stdin-json --json',
        stdinText: JSON.stringify({ id }),
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    /** @param {{hostId:string,sshTarget:string,managedKey:boolean,loopbackPort?:number|undefined}} input */
    startHost({ hostId, sshTarget, managedKey, loopbackPort }) {
      if (loopbackPort !== undefined && (!Number.isInteger(loopbackPort) || loopbackPort < 1 || loopbackPort > 65535))
        return Promise.resolve(INVALID_INPUT)
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'host start --daemon --json' + (loopbackPort && requireIdentity(hostId) ? ` --port=${loopbackPort}` : ''),
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    restartHost({ hostId, sshTarget, managedKey, force = false }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: force ? 'host restart --force --json' : 'host restart --json',
        timeoutMs: LIFECYCLE_TIMEOUT_MS,
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    doctor({ hostId, sshTarget, managedKey }) {
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: 'host doctor --json',
        timeoutMs: DEFAULT_TIMEOUT_MS,
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
    logs({ hostId, sshTarget, managedKey, lines = 80 }) {
      const count = Number.isInteger(lines) && lines >= 1 && lines <= 300 ? lines : 80
      return runLatchJson({
        hostId,
        sshTarget,
        managedKey,
        latchArgs: `host logs --lines ${count} --json`,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        outputLimit: BROWSE_OUTPUT_LIMIT,
      }).then(res => (res.ok ? res : { ok: false, error: res.error, message: res.message }))
    },
  }
}

/**
 * Creates strict IPC handler map for `SSH_CONTROL_CHANNELS`.
 * Accepts both:
 * - Mac's unified top-level workbench (`sender.kind === 'full'`), passing explicit `(hostId, payload)`
 * - A separate SSH remote window (`sender.kind === 'remote'`), implicitly pinned to `sender.hostId`
 * Validates input strictly and requires a real user gesture (`gestureOf`) for every state-changing action.
 */
function createSshControlHandlers({ senderOf, gestureOf, sshBinding, control, onMutated }) {
  const resolveTarget = (event, requireGesture, firstArg, secondArg) => {
    const sender = senderOf(event)
    let hostId
    let payload
    if (sender && sender.kind === 'full') {
      if (typeof firstArg !== 'string' || !HOST_ID_PATTERN.test(firstArg)) return { error: INVALID_INPUT }
      hostId = firstArg
      payload = secondArg
    } else if (sender && sender.kind === 'remote' && sender.hostId) {
      hostId = sender.hostId
      payload = firstArg
    } else {
      return { error: FORBIDDEN }
    }
    const binding = sshBinding(hostId)
    if (!binding) return { error: FORBIDDEN }
    if (requireGesture && !gestureOf(event)) return { error: NO_GESTURE }
    return { hostId, sshTarget: binding.sshTarget, managedKey: binding.managedKey === true, payload }
  }

  return {
    [SSH_CONTROL_CHANNELS.browse]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, false, arg1, arg2)
      if (target.error) return target.error
      const input = validateBrowseInput(target.payload)
      if (!input) return INVALID_INPUT
      return control.browse({ ...target, ...input })
    },
    [SSH_CONTROL_CHANNELS.addProject]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const input = validateAddProjectInput(target.payload)
      if (!input) return INVALID_INPUT
      const res = await control.addProject({ ...target, ...input })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.addProjectFolders]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const input = validateAddProjectFoldersInput(target.payload)
      if (!input) return INVALID_INPUT
      const res = await control.addProjectFolders({ ...target, ...input })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.removeProject]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const projectId = target.payload
      if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId) || projectId === 'default') return INVALID_INPUT
      const res = await control.removeProject({ ...target, projectId })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.cloneProject]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const input = validateCloneInput(target.payload)
      if (!input) return INVALID_INPUT
      const res = await control.cloneProject({ ...target, ...input })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.listHarnesses]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, false, arg1, arg2)
      if (target.error) return target.error
      const recheck = target.payload
      if (recheck !== undefined && typeof recheck !== 'boolean') return INVALID_INPUT
      return control.listHarnesses({ ...target, recheck: recheck === true })
    },
    [SSH_CONTROL_CHANNELS.enableHarness]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const presetId = target.payload
      if (typeof presetId !== 'string' || !PRESET_ID.test(presetId)) return INVALID_INPUT
      const res = await control.enableHarness({ ...target, presetId })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.disableHarness]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const id = target.payload
      if (typeof id !== 'string' || !HARNESS_ID.test(id)) return INVALID_INPUT
      const res = await control.disableHarness({ ...target, id })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.listProviders]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, false, arg1, arg2)
      if (target.error) return target.error
      return control.listProviders(target)
    },
    [SSH_CONTROL_CHANNELS.addProvider]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const provider = validateProviderAddInput(target.payload)
      if (!provider) return INVALID_INPUT
      const res = await control.addProvider({ ...target, provider })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.setProviderKey]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const input = validateProviderKeyInput(target.payload)
      if (!input) return INVALID_INPUT
      const res = await control.setProviderKey({ ...target, ...input })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.removeProvider]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const id = target.payload
      if (typeof id !== 'string' || !PROVIDER_ID.test(id)) return INVALID_INPUT
      const res = await control.removeProvider({ ...target, id })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.restartHost]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, true, arg1, arg2)
      if (target.error) return target.error
      const force = target.payload
      if (force !== undefined && typeof force !== 'boolean') return INVALID_INPUT
      const res = await control.restartHost({ ...target, force: force === true })
      if (res.ok) onMutated?.(target.hostId)
      return res
    },
    [SSH_CONTROL_CHANNELS.doctor]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, false, arg1, arg2)
      if (target.error) return target.error
      return control.doctor(target)
    },
    [SSH_CONTROL_CHANNELS.logs]: async (event, arg1, arg2) => {
      const target = resolveTarget(event, false, arg1, arg2)
      if (target.error) return target.error
      const lines = target.payload
      if (lines !== undefined && (!Number.isInteger(lines) || lines < 1 || lines > 300)) return INVALID_INPUT
      return control.logs({ ...target, ...(lines !== undefined ? { lines } : {}) })
    },
  }
}

const SSH_PLUGIN_READ_POSTS = new Set([
  '/link/api/plugin-packages/review',
  '/link/api/plugin-packages/catalog/check',
  '/link/api/plugin-packages/catalog/preview',
  '/link/api/plugin-packages/npm/preview',
  '/link/api/plugin-packages/external/preview',
])

const SSH_PLUGIN_APP_PAGE_ROUTE =
  /^\/link\/api\/ssh-plugin-settings\/([A-Za-z0-9_-]{1,64})\/pages\/([A-Za-z0-9_-]{1,64})\/(?:methods\/([^/]+)|(settings|status|login)|services\/([A-Za-z0-9_-]{1,64})\/restart)$/u

/**
 * Classifies whether an HTTP API request for an SSH-bound remote Host belongs to the privileged plugin administration /
 * approved plugin settings-page plane routed over the main-process SSH `host.sock` bridge.
 * Returns `undefined` for all ordinary data-plane requests.
 */
function classifySshPluginAdminRoute(method, pathname) {
  if (
    typeof method !== 'string'
    || typeof pathname !== 'string'
    || (!pathname.startsWith('/link/api/plugin') && !pathname.startsWith('/link/api/ssh-plugin-settings/'))
  )
    return undefined
  if (pathname === '/link/api/plugin-packages/import' || pathname === '/link/api/plugin-packages/session-draft') return undefined
  const idPath = /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}$/u.test(pathname)
  const isPackages =
    (pathname === '/link/api/plugin-packages' && (method === 'GET' || method === 'POST'))
    || (idPath && ['GET', 'PUT', 'DELETE'].includes(method))
    || (method === 'GET' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/(?:review|build|export)$/u.test(pathname))
    || (['GET', 'HEAD'].includes(method) && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/builds\/[a-f0-9]{64}\.js$/u.test(pathname))
    || (method === 'POST' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/(?:build|apply|rollback|enabled)$/u.test(pathname))
    || (method === 'POST'
      && /^\/link\/api\/plugin-packages\/(?:review|catalog\/check|external\/find|(?:catalog|npm|external)\/(?:preview|stage))$/u.test(
        pathname,
      ))
    || (pathname === '/link/api/plugin-packages/npm/registry' && ['GET', 'PUT'].includes(method))
  const isCatalog = pathname === '/link/api/plugin-catalog' && (method === 'GET' || method === 'HEAD')
  const autoReply = pathname === '/link/api/plugins/lark/auto-reply' && (method === 'GET' || method === 'PUT')
  const isPlugins =
    autoReply
    || (pathname === '/link/api/plugins' && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+$/u.test(pathname) && method === 'POST')
    || (/^\/link\/api\/plugins\/[^/]+\/provides$/u.test(pathname) && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+\/settings$/u.test(pathname) && (method === 'GET' || method === 'HEAD' || method === 'PUT'))
    || (/^\/link\/api\/plugins\/[^/]+\/services$/u.test(pathname) && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+\/services\/[^/]+\/logs$/u.test(pathname) && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+\/services\/[^/]+\/(?:restart|port)$/u.test(pathname) && method === 'POST')
    || (/^\/link\/api\/plugins\/[^/]+\/tool-trust$/u.test(pathname) && (method === 'GET' || method === 'HEAD' || method === 'PUT'))
  const appMatch = SSH_PLUGIN_APP_PAGE_ROUTE.exec(pathname)
  const isAppAdmin =
    appMatch
    && (appMatch[4] === 'settings' ? method === 'GET' || method === 'PUT' : appMatch[4] === 'status' ? method === 'GET' : method === 'POST')
  const isAppMethod = Boolean(isAppAdmin && appMatch[3] !== undefined)

  if (!isPackages && !isCatalog && !isPlugins && !isAppAdmin) return undefined

  const isRead = method === 'GET' || method === 'HEAD' || (method === 'POST' && SSH_PLUGIN_READ_POSTS.has(pathname))
  const isDraftBody =
    (method === 'POST' && (pathname === '/link/api/plugin-packages' || pathname === '/link/api/plugin-packages/review'))
    || (method === 'PUT' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}$/u.test(pathname))
  const requiresGesture =
    !isRead && !isAppMethod && !(method === 'POST' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/build$/u.test(pathname))

  const timeoutMs = isAppMethod
    ? 125_000
    : pathname.endsWith('/build')
      ? 95_000
      : pathname.includes('/catalog/') || pathname.includes('/npm/') || pathname.includes('/external/')
        ? 60_000
        : 35_000

  return {
    cliPath: isAppAdmin
      ? '/link/api/cli/apps/' + pathname.slice('/link/api/ssh-plugin-settings/'.length)
      : '/link/api/cli/' + pathname.slice('/link/api/'.length),
    isRead,
    mutatesHost: !isRead,
    autoReply,
    requiresGesture,
    bodyLimit: isDraftBody ? PLUGIN_DRAFT_BODY_LIMIT : REQUEST_BODY_LIMIT,
    timeoutMs,
  }
}

const CATALOG = '/link/api/plugin-packages/catalog/'
const REMOTE_CATALOG = '/link/api/cli/plugin-packages/catalog/'
const CATALOG_UNREACHABLE = new Set([
  'plugin-external-github-unreachable',
  'plugin-external-github-rate-limit',
  'plugin-external-github-unavailable',
])

function parseJson(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    return undefined
  }
}

// The Mac supplies only its own verified archive. The remote Host owns installation IDs,
// version precedence, capability comparisons and the decision to stage a particular revision.
async function offlineCatalogFallback({ action, input, response, local, remote }) {
  const result = parseJson(response.body)
  if (action === 'check') {
    if (!CATALOG_UNREACHABLE.has(result?.failure?.code) || result.plugins?.length !== 0) return response
  } else if (action === 'preview') {
    if (!CATALOG_UNREACHABLE.has(result?.error)) return response
  } else if (action === 'stage') {
    if (!['plugin-package-changed', 'plugin-catalog-not-found'].includes(result?.error)) return response
  } else return response

  const checked = await local('POST', CATALOG + 'check', { force: action === 'check' && input.force === true })
  if (checked?.status !== 200 || !Array.isArray(checked.json?.plugins) || !checked.json.plugins.length) return response
  const entries = checked.json.plugins
  const catalog = entries.map(({ id, version, revision, commit }) => ({ id, version, revision, commit }))
  const ids = new Set()
  for (const item of catalog) {
    if (
      !PROJECT_ID.test(item.id)
      || !item.version
      || !/^[a-f0-9]{64}$/u.test(item.revision)
      || !/^(?!0+$)[a-f0-9]{40}$/u.test(item.commit)
      || item.commit !== catalog[0].commit
      || ids.has(item.id)
    )
      return response
    ids.add(item.id)
  }
  const release = catalog.find(item => item.id === input.pluginId)
  if (action !== 'check' && (!release || (action === 'stage' && input.revision !== release.revision))) return response
  const comparison = await remote('POST', REMOTE_CATALOG + 'check', { offlineCatalog: catalog })
  if (!comparison.ok || comparison.status !== 200) return comparison
  const compared = parseJson(comparison.body)?.plugins
  if (!Array.isArray(compared) || compared.length !== catalog.length) return response
  const statuses = new Map(compared.map(item => [item.id, item.updateStatus]))
  if (catalog.some(item => !statuses.has(item.id))) return response
  if (action === 'check') {
    const plugins = entries.map(({ updateStatus: _localStatus, ...entry }) => ({ ...entry, updateStatus: statuses.get(entry.id) }))
    return {
      ok: true,
      status: 200,
      body: Buffer.from(JSON.stringify({ plugins, failure: checked.json.failure })),
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    }
  }
  const preview = await local('POST', CATALOG + 'preview', { pluginId: release.id })
  const { bundle, review } = preview?.json ?? {}
  if (
    preview?.status !== 200
    || bundle?.manifest?.id !== release.id
    || bundle.manifest.version !== release.version
    || review?.revision !== release.revision
    || review.source?.kind !== 'catalog'
    || review.source.commit !== release.commit
    || review.source.version !== release.version
    || review.source.modified
  )
    return response
  return remote('POST', REMOTE_CATALOG + action, { ...input, offlineCatalog: { bundle, commit: release.commit } })
}

function createSshPluginAdminHandler({ control, sshBinding, localRequest, onMutated }) {
  return async function handleSshPluginRequest({ hostId, request, hasGesture, current, origin, deviceId, prepareAutoReply }) {
    const url = new URL(request.url)
    const route = classifySshPluginAdminRoute(request.method, url.pathname)
    if (!route) return undefined
    const binding = sshBinding(hostId)
    if (!binding) return undefined
    if (route.autoReply && (typeof deviceId !== 'string' || !/^dev_[A-Za-z0-9_-]{22}$/u.test(deviceId))) {
      await discardRequestBody(request)
      return errorResponse(403, 'ssh-device-required', '无法确认这台电脑的配对设备，请重新连接后再管理自动回复。')
    }
    const valid = () => current() && sshBinding(hostId)?.sshTarget === binding.sshTarget
    const from = request.headers.get('origin')
    const dest = request.headers.get('sec-fetch-dest')
    if (!valid() || (from && from !== origin) || (dest && dest !== 'empty')) {
      await discardRequestBody(request)
      return errorResponse(403, 'untrusted-frame', '只接受 Latch 工作台的插件管理请求。')
    }

    let body
    try {
      body = await readRequestBody(request, route.bodyLimit)
    } catch (error) {
      if (error instanceof ProxyError && error.status === 413) return errorResponse(413, 'body-too-large', '请求内容过长。')
      return errorResponse(400, 'invalid-body', '无法读取请求内容。')
    }
    const action = url.pathname.startsWith(CATALOG) && request.method === 'POST' ? url.pathname.slice(CATALOG.length) : undefined
    const find = url.pathname === '/link/api/plugin-packages/external/find'
    const input = action || find ? parseJson(body) : undefined
    if (action && (!isPlainObject(input) || Object.hasOwn(input, 'offlineCatalog')))
      return errorResponse(400, 'invalid-input', '无效的目录请求。')
    // Refreshing a previously bound source uses only its ID. A typed address may
    // authorize an outbound destination or use SSH credentials on that computer.
    const refresh = find && isPlainObject(input) && Object.keys(input).length === 1 && typeof input.pluginId === 'string'
    if (route.requiresGesture && !refresh && !hasGesture()) return errorResponse(403, 'gesture-required', NO_GESTURE.message)

    if (route.autoReply && route.mutatesHost) {
      if (!valid() || !prepareAutoReply) return errorResponse(403, 'ssh-device-required', '请重新连接这台电脑。')
      const ready = await prepareAutoReply(body)
      if (!ready.ok) return ready
      await ready.body?.cancel()
      if (ready.status !== 202 || !valid() || request.signal.aborted)
        return errorResponse(409, 'device-scope-changed', '未能核对这次修改，请在配对设备上重试。')
    }

    const headers = {}
    if (route.autoReply) headers['x-latch-ssh-device-id'] = deviceId
    for (const key of ['accept', 'content-type', 'accept-language', 'sec-fetch-dest']) {
      const value = request.headers.get(key)
      if (value) headers[key] = value
    }
    const remote = async (method, path, payload) => {
      if (!valid()) return { ...FORBIDDEN, status: 403 }
      const internal = payload !== undefined && !Buffer.isBuffer(payload)
      const bytes = internal ? Buffer.from(JSON.stringify(payload)) : payload
      if (bytes?.length > PLUGIN_DRAFT_BODY_LIMIT) return { ok: false, status: 413, error: 'body-too-large', message: '插件包过大。' }
      return control.adminRequest({
        hostId,
        sshTarget: binding.sshTarget,
        managedKey: binding.managedKey === true,
        method,
        path,
        body: bytes,
        signal: request.signal,
        current: valid,
        timeoutMs: route.timeoutMs,
        headers: internal ? { accept: 'application/json', 'content-type': 'application/json' } : headers,
      })
    }
    const local = async (method, path, payload) => {
      if (!valid() || request.signal.aborted) return undefined
      return localRequest(method, path, payload, { signal: request.signal, timeoutMs: 30_000 }).catch(() => undefined)
    }
    let response = await remote(request.method, route.cliPath + url.search, body)
    if (localRequest && response.ok) {
      if (action) {
        response = await offlineCatalogFallback({ action, input, response, local, remote })
      } else if (
        url.pathname === '/link/api/plugin-catalog'
        && response.status === 200
        && parseJson(response.body)?.plugins?.length === 0
      ) {
        const list = await local('GET', '/link/api/plugin-catalog')
        if (list?.status === 200 && Array.isArray(list.json?.plugins) && list.json.plugins.length && valid())
          return Response.json({ plugins: list.json.plugins }, { headers: { 'cache-control': 'no-store' } })
      }
    }
    if (!valid()) return errorResponse(403, FORBIDDEN.error, FORBIDDEN.message)
    if (!response.ok)
      return errorResponse(response.status ?? 502, response.error ?? 'ssh-unreachable', response.message ?? '无法连接远端 Host。')
    if (route.mutatesHost && response.status >= 200 && response.status < 300) onMutated?.(hostId)
    const empty = request.method === 'HEAD' || [204, 205, 304].includes(response.status)
    return new Response(empty ? null : response.body, { status: response.status, headers: forwardResponseHeaders(response.headers) })
  }
}

module.exports = {
  SSH_CONTROL_CHANNELS,
  buildPosixBrowseCommand,
  classifySshPluginAdminRoute,
  createSshControl,
  createSshControlHandlers,
  createSshPluginAdminHandler,
  latchRemoteCommand,
  parsePosixBrowseOutput,
  validateAddProjectFoldersInput,
  validateAddProjectInput,
  validateBrowseInput,
  validateCloneInput,
  validateProviderAddInput,
  validateProviderKeyInput,
}
