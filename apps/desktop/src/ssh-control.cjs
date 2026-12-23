'use strict'
// Main-process-only management for computers with a verified SSH binding.
// The renderer never receives raw SSH exec or shell strings: every operation maps to a fixed remote `latch` command
// (reusing `PATH_PROBE`) and passes validated parameters strictly over child stdin as JSON (secrets never touch argv,
// env, logs or error text). A per-host 0700 OpenSSH ControlMaster socket multiplexes repeated actions (e.g. browsing
// directories) without repeating TCP/SSH handshakes.
const { spawn } = require('node:child_process')
const { randomBytes } = require('node:crypto')
const { chmod, lstat, mkdtemp, rm } = require('node:fs/promises')
const { join } = require('node:path')
const {
  PATH_PROBE,
  createAskpassBridge,
  managedSshCredentials,
  parseSshTarget,
  settings: sshSettings,
  sshEnvironment,
} = require('./ssh-computers.cjs')

const CONTROL_PERSIST_SECONDS = 120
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

  async function close(hostId) {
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
    await Promise.all([...masters.keys()].map(hostId => close(hostId)))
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

  return {
    close,
    closeAll,
    browse,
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

module.exports = {
  SSH_CONTROL_CHANNELS,
  buildPosixBrowseCommand,
  createSshControl,
  createSshControlHandlers,
  latchRemoteCommand,
  parsePosixBrowseOutput,
  validateAddProjectFoldersInput,
  validateAddProjectInput,
  validateBrowseInput,
  validateCloneInput,
  validateProviderAddInput,
  validateProviderKeyInput,
}
