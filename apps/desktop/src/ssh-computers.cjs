'use strict'
// 添加电脑 over SSH (设置 › 电脑): main reads the person's ~/.ssh/config for host aliases and, on a real click, runs the
// system ssh once with a fixed remote command. That command makes a one-time invitation there with
// `latch device invite --code-file` in a private temporary folder, prints it and removes the folder. The link travels
// only inside the ssh channel into main's memory and then goes the way a copied link goes (computers.cjs `add`). The
// page sees alias names and HostNames only: never a key path, another directive, the link or anything ssh printed.
const { spawn } = require('node:child_process')
const { readdir, readFile, stat } = require('node:fs/promises')
const { isAbsolute, join } = require('node:path')

/** An alias the page may name and main passes to ssh (after `--`): no option, pattern or shell syntax. */
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ALIAS_LIMIT = 64
/** A HostName shown on hover: a name or an address, nothing ssh would expand (`%h`). */
const HOST_NAME = /^[A-Za-z0-9._:-]{1,253}$/
const HOST_LIMIT = 64
const FILE_LIMIT = 256 * 1024
const INCLUDE_LIMIT = 32
/** Hosts that only serve Git: never another computer's Latch. Matched as the alias or HostName, or a name under them. */
const FORGES = ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org']
const TIMEOUT_MS = 30_000
/** An invitation link is under 200 bytes; anything past this is not one. */
const OUTPUT_LIMIT = 4096
/** ssh's own diagnostics, kept only to tell a refused login from an unreachable computer; never shown or logged. */
const ERROR_LIMIT = 8192
/** What 复制链接 asks for (COMPUTER_INVITATION in proxy.cjs): a computer added over SSH gets the same rights. */
const INVITE_SCOPES = 'view,run,approve:standard,approve:elevated'

/**
 * The remote command, one POSIX sh script run with `sh -c '…'` so the remote login shell (sh, bash, zsh or fish) only
 * has to read one single-quoted word: the script holds no single quote or backslash. Only `latch` on that computer's
 * PATH runs; nothing in it comes from the page. Exit 3: no `latch`; 4: no temporary folder; 5: the invitation failed
 * (that Host is not running or has no HTTPS entry). The folder goes in every case, signals included.
 */
const REMOTE_SCRIPT = [
  'command -v latch >/dev/null 2>&1 || exit 3',
  'd=$(mktemp -d) || exit 4',
  'c() { rm -rf "$d"; }',
  'trap c EXIT',
  'trap "exit 129" HUP INT TERM PIPE',
  `latch device invite --scopes ${INVITE_SCOPES} --code-file "$d/code" </dev/null >/dev/null 2>&1 || exit 5`,
  'cat "$d/code"',
].join('; ')
const REMOTE_COMMAND = `sh -c '${REMOTE_SCRIPT}'`

/** The settings tests replace through the module object: the ssh program, and the home whose ~/.ssh is read. */
const settings = {
  sshPath: '/usr/bin/ssh',
  /** @type {string | undefined} undefined: main decides (the person's home, or none for a separate user-data folder) */
  home: undefined,
  timeoutMs: TIMEOUT_MS,
}

function validAlias(value) {
  return typeof value === 'string' && value.length <= ALIAS_LIMIT && ALIAS.test(value)
}

/** The arguments of the one ssh run: batch mode (no prompt), no forwarding or local command, the alias after `--`. */
function sshArguments(alias) {
  if (!validAlias(alias)) throw new TypeError('invalid alias')
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ControlMaster=no',
    '-o',
    'ClearAllForwardings=yes',
    '-o',
    'PermitLocalCommand=no',
    '--',
    alias,
    REMOTE_COMMAND,
  ]
}

/** One config line as keyword and arguments (`Key value`, `Key=value`, double-quoted arguments), or undefined. */
function configLine(raw) {
  const line = raw.trim()
  if (!line || line.startsWith('#')) return undefined
  const match = /^([A-Za-z]+)(?:\s*=\s*|\s+)(.*)$/u.exec(line)
  if (!match) return undefined
  const args = []
  const pattern = /"([^"]*)"|(\S+)/gu
  for (const part of match[2].matchAll(pattern)) args.push(part[1] ?? part[2])
  return { keyword: match[1].toLowerCase(), args }
}

function globPattern(segment) {
  let source = ''
  for (const char of segment) source += char === '*' ? '[^/]*' : char === '?' ? '[^/]' : char.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`^${source}$`, 'u')
}

/** The files an Include path names: `~/` from home, relative ones from ~/.ssh, `*` and `?` in any part, sorted. */
async function includePaths(home, raw) {
  const path = raw.startsWith('~/') ? join(home, raw.slice(2)) : isAbsolute(raw) ? raw : join(home, '.ssh', raw)
  if (!/[*?]/u.test(path)) return [path]
  let found = ['/']
  for (const segment of path.split('/').filter(Boolean)) {
    const next = []
    for (const base of found) {
      if (!/[*?]/u.test(segment)) {
        next.push(join(base, segment))
        continue
      }
      const match = globPattern(segment)
      const names = await readdir(base).catch(() => [])
      for (const name of names.sort()) if (!name.startsWith('.') && match.test(name)) next.push(join(base, name))
    }
    found = next.slice(0, INCLUDE_LIMIT)
  }
  return found
}

async function configText(path) {
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > FILE_LIMIT) return undefined
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

function isForge(name) {
  const lower = name.toLowerCase()
  return FORGES.some(forge => lower === forge || lower.endsWith(`.${forge}`))
}

/**
 * The SSH aliases of `<home>/.ssh/config` (and the files its own Include lines name, one level) that may be another
 * computer: a concrete alias (no `*`, `?` or `!`), not a Git forge and not a `User git` host. Each with its HostName when
 * that block gives a plain one. A missing or unreadable file gives an empty list.
 * @param {{ home: string | undefined }} options
 * @returns {Promise<Array<{ alias: string, hostName?: string }>>}
 */
async function readSshHosts({ home }) {
  if (typeof home !== 'string' || !isAbsolute(home)) return []
  /** @type {Array<{ patterns: string[], user?: string, hostName?: string }>} */
  const blocks = []
  let current
  let included = 0
  async function read(text, depth) {
    for (const raw of text.split(/\r?\n/u)) {
      const line = configLine(raw)
      if (!line) continue
      if (line.keyword === 'host') {
        current = { patterns: line.args }
        blocks.push(current)
      } else if (line.keyword === 'match') current = undefined
      else if (line.keyword === 'include') {
        if (depth > 0) continue
        for (const arg of line.args)
          for (const path of await includePaths(home, arg)) {
            if (included >= INCLUDE_LIMIT) return
            included++
            const more = await configText(path)
            if (more !== undefined) await read(more, depth + 1)
          }
      } else if (current && line.keyword === 'user' && current.user === undefined) current.user = line.args[0] ?? ''
      else if (current && line.keyword === 'hostname' && current.hostName === undefined) current.hostName = line.args[0] ?? ''
    }
  }
  const root = await configText(join(home, '.ssh', 'config'))
  if (root === undefined) return []
  await read(root, 0)
  const hosts = []
  const seen = new Set()
  for (const block of blocks) {
    if (block.user?.toLowerCase() === 'git') continue
    const hostName = block.hostName && HOST_NAME.test(block.hostName) ? block.hostName : undefined
    if (block.hostName && isForge(block.hostName)) continue
    for (const alias of block.patterns) {
      if (/[*?!]/u.test(alias) || !validAlias(alias) || isForge(alias) || seen.has(alias)) continue
      seen.add(alias)
      hosts.push({ alias, ...(hostName && hostName !== alias ? { hostName } : {}) })
      if (hosts.length >= HOST_LIMIT) return hosts
    }
  }
  return hosts
}

/** A refusal of this step with main's own code and words; computers.cjs passes only these to the page. */
class SshError extends Error {
  constructor(code, message, status = 502) {
    super(message)
    this.code = code
    this.status = status
  }
}

const FAILURES = {
  'ssh-login': '这台 Mac 无法免密码登录那台电脑。',
  'ssh-unreachable': '无法经 SSH 连接到那台电脑。',
  'ssh-latch-missing': '那台电脑上找不到 latch 命令。',
  'ssh-host-unavailable': '那台电脑的 Latch 没有运行，或没有配置 HTTPS。',
  'ssh-timeout': '那台电脑没有及时回应。',
  'ssh-failed': '没能经 SSH 取得那台电脑的邀请。',
}
const fail = code => new SshError(code, FAILURES[code])

/** ssh's own exit (255) as a refused login (key not loaded, password needed, unknown host key) or an unreachable host. */
function sshFailure(errors) {
  return /permission denied|host key verification failed|host key for .* has changed|no .*host key is known|passphrase|password|too many authentication failures/iu.test(
    errors,
  )
    ? 'ssh-login'
    : 'ssh-unreachable'
}

/** What a finished run means: the printed link, or one of main's own refusals. */
function outcome(code, stdout, errors) {
  if (code === 0) {
    const text = stdout.trim()
    if (text && !/\s/u.test(text)) return { link: text }
    return { error: 'ssh-failed' }
  }
  if (code === 255) return { error: sshFailure(errors) }
  if (code === 3) return { error: 'ssh-latch-missing' }
  if (code === 5) return { error: 'ssh-host-unavailable' }
  return { error: 'ssh-failed' }
}

/** ssh's environment: what it needs to find keys and the agent, nothing of Latch's. */
function sshEnvironment(env) {
  const result = { PATH: env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin' }
  for (const name of ['HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR'])
    if (typeof env[name] === 'string' && env[name]) result[name] = env[name]
  return result
}

/**
 * Runs ssh once and resolves with the invitation link it printed. stdin is closed, stdout is capped, ssh's diagnostics
 * stay here, and ssh is killed after the timeout or when the signal aborts. Rejects only with an SshError.
 * @param {{ alias: string, signal?: AbortSignal, sshPath?: string, timeoutMs?: number, env?: NodeJS.ProcessEnv, spawnProcess?: typeof spawn }} options
 * @returns {Promise<string>}
 */
function fetchInvitation({
  alias,
  signal,
  sshPath = settings.sshPath,
  timeoutMs = settings.timeoutMs,
  env = process.env,
  spawnProcess = spawn,
}) {
  if (!validAlias(alias)) return Promise.reject(fail('ssh-failed'))
  if (signal?.aborted) return Promise.reject(new SshError('add-cancelled', '已取消添加', 499))
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnProcess(sshPath, sshArguments(alias), {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: sshEnvironment(env),
        windowsHide: true,
      })
    } catch {
      reject(fail('ssh-failed'))
      return
    }
    let stdout = ''
    let errors = ''
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (result instanceof Error) reject(result)
      else resolve(result)
    }
    // Settles at once: a process ssh left behind (a connection master) may hold its output open after it is killed.
    const stop = reason => {
      if (settled) return
      stdout = ''
      try {
        child.kill('SIGKILL')
      } catch {}
      child.stdout.destroy()
      child.stderr.destroy()
      finish(reason)
    }
    const onAbort = () => stop(new SshError('add-cancelled', '已取消添加', 499))
    const timer = setTimeout(() => stop(new SshError('ssh-timeout', FAILURES['ssh-timeout'], 504)), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (stdout.length + chunk.length > OUTPUT_LIMIT) {
        stop(fail('ssh-failed'))
        return
      }
      stdout += chunk
    })
    child.stderr.on('data', chunk => {
      if (errors.length < ERROR_LIMIT) errors += chunk.slice(0, ERROR_LIMIT - errors.length)
    })
    child.on('error', () => finish(fail('ssh-failed')))
    child.on('close', code => {
      if (settled) return
      const result = outcome(code, stdout, errors)
      stdout = ''
      errors = ''
      finish(result.link ?? fail(result.error))
    })
  })
}

module.exports = {
  INVITE_SCOPES,
  OUTPUT_LIMIT,
  REMOTE_COMMAND,
  REMOTE_SCRIPT,
  fetchInvitation,
  readSshHosts,
  settings,
  sshArguments,
  sshEnvironment,
  validAlias,
}
