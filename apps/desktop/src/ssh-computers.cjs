'use strict'
// 添加电脑 over SSH (设置 › 电脑): main reads the person's ~/.ssh/config for host aliases and, on a real click, runs the
// system ssh once with a fixed remote command. That command makes a one-time invitation there with
// `latch device invite --code-file` in a private temporary folder, prints it and removes the folder. The link travels
// only inside the ssh channel into main's memory and then goes the way a copied link goes (computers.cjs `add`). Each
// alias's effective user and host come from `ssh -G` (local only: it prints the configuration and connects nowhere).
// The page sees alias names, users and host names only: never a key path, another directive, the link or anything ssh
// printed.
const { spawn } = require('node:child_process')
const { readdir, readFile, stat } = require('node:fs/promises')
const { isAbsolute, join } = require('node:path')

/** An alias the page may name and main passes to ssh (after `--`): no option, pattern or shell syntax. */
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ALIAS_LIMIT = 64
/** A host name shown under the alias: a name or an address, nothing ssh would expand (`%h`). */
const HOST_NAME = /^[A-Za-z0-9._:-]{1,253}$/
/** A user name shown with the host: what a login name may be, nothing a shell or ssh would expand. */
const USER_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/
/** What the page gets; the shown ones come first. */
const HOST_LIMIT = 64
/** The concrete aliases read from the config and resolved with `ssh -G`, before any is hidden. */
const CANDIDATE_LIMIT = 128
const FILE_LIMIT = 256 * 1024
const INCLUDE_LIMIT = 32
/** Hosts that only serve Git: never another computer's Latch. Matched as the alias or HostName, or a name under them. */
const FORGES = ['github.com', 'gitlab.com', 'bitbucket.org', 'codeberg.org']
/** Aliases people give a code-hosting service, and the first labels of such a service's name. */
const CODE_HOST_ALIASES = new Set(['git', 'github', 'gitlab', 'gitea', 'gerrit', 'bitbucket', 'codeberg'])
const CODE_HOST_PREFIXES = ['git.', 'gitlab.', 'gerrit.', 'review.']
/** Gerrit's SSH port: a code review server, not a computer. */
const GERRIT_PORT = 29418
/** `ssh -G` only prints the configuration; these bound it all the same. */
const RESOLVE_TIMEOUT_MS = 3_000
const RESOLVE_OUTPUT_LIMIT = 64 * 1024
const RESOLVE_CONCURRENCY = 8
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
 * PATH runs; nothing in it comes from the page. Exit 3: no `latch`; 4: no temporary folder. When the invitation fails
 * (the CLI exits 1 for every cause), `latch status` tells 5: that Host is not running, from 6: it runs and refused
 * because it has no HTTPS entry (its message names HTTPS), and 7: it runs and refused for another reason. What the CLI
 * printed stays in the folder there; only the exit code comes back. The folder goes in every case, signals included.
 */
const REMOTE_SCRIPT = [
  'command -v latch >/dev/null 2>&1 || exit 3',
  'd=$(mktemp -d) || exit 4',
  'c() { rm -rf "$d"; }',
  'trap c EXIT',
  'trap "exit 129" HUP INT TERM PIPE',
  `if ! latch device invite --scopes ${INVITE_SCOPES} --code-file "$d/code" </dev/null >/dev/null 2>"$d/e"; then`
    + ' latch status --json </dev/null 2>/dev/null | grep -q status.:.running || exit 5;'
    + ' grep -q HTTPS "$d/e" && exit 6;'
    + ' exit 7;'
    + ' fi',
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

/**
 * The arguments of the one ssh run: batch mode (no prompt), no tty, no forwarding of ports, the agent or X11, no local
 * command and no RemoteCommand of the config (which ssh would refuse next to ours), the alias after `--`. Host keys stay
 * as the person's config has them: an unknown or changed key fails here.
 */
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
    'ForwardAgent=no',
    '-o',
    'ForwardX11=no',
    '-o',
    'PermitLocalCommand=no',
    '-o',
    'RemoteCommand=none',
    '-o',
    'RequestTTY=no',
    '--',
    alias,
    REMOTE_COMMAND,
  ]
}

/** `ssh -G` for one alias: print the effective configuration, without canonicalising the name (no DNS lookup). */
function resolveArguments(alias) {
  if (!validAlias(alias)) throw new TypeError('invalid alias')
  return ['-G', '-o', 'CanonicalizeHostname=no', '--', alias]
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

/**
 * A name of a code-hosting service: a public forge (or a name under it), a usual alias for one, or a name under `git.`,
 * `gitlab.`, `gerrit.` or `review.`.
 */
function isCodeHost(name) {
  const lower = name.toLowerCase()
  return (
    FORGES.some(forge => lower === forge || lower.endsWith(`.${forge}`))
    || CODE_HOST_ALIASES.has(lower)
    || CODE_HOST_PREFIXES.some(prefix => lower.startsWith(prefix))
  )
}

/**
 * Whether an alias most likely reaches a code-hosting service rather than another computer: its effective user is `git`,
 * it uses Gerrit's port, or its alias or host name is a code host's (`isCodeHost`). Such a host stays listed, hidden.
 * @param {{ alias: string, user?: string, hostName?: string, port?: number }} host
 */
function looksLikeCodeHost({ alias, user, hostName, port }) {
  return user?.toLowerCase() === 'git' || port === GERRIT_PORT || isCodeHost(alias) || (hostName !== undefined && isCodeHost(hostName))
}

/**
 * The concrete aliases of `<home>/.ssh/config` and the files its own Include lines name (one level): no `*`, `?` or `!`,
 * no option or shell syntax, each once, in the files' order, with the first User and plain HostName its Host block gives
 * (`Match` blocks are not read here; `ssh -G` applies them). A missing or unreadable file gives an empty list. Main checks
 * an alias the page names against this list, hidden ones included, without running ssh.
 * @param {{ home: string | undefined }} options
 * @returns {Promise<Array<{ alias: string, user?: string, hostName?: string }>>}
 */
async function readSshAliases({ home }) {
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
  const aliases = []
  const seen = new Set()
  for (const block of blocks) {
    const user = block.user && USER_NAME.test(block.user) ? block.user : undefined
    const hostName = block.hostName && HOST_NAME.test(block.hostName) ? block.hostName : undefined
    for (const alias of block.patterns) {
      if (/[*?!]/u.test(alias) || !validAlias(alias) || seen.has(alias)) continue
      seen.add(alias)
      aliases.push({ alias, ...(user ? { user } : {}), ...(hostName ? { hostName } : {}) })
      if (aliases.length >= CANDIDATE_LIMIT) return aliases
    }
  }
  return aliases
}

/** The user, host name and port in `ssh -G`'s output, each only when it is a plain value. */
function resolvedConfig(text) {
  /** @type {{ user?: string, hostName?: string, port?: number }} */
  const result = {}
  for (const line of text.split('\n')) {
    const match = /^(user|hostname|port) (\S+)$/u.exec(line.trimEnd())
    if (!match) continue
    if (match[1] === 'user' && USER_NAME.test(match[2])) result.user = match[2]
    else if (match[1] === 'hostname' && HOST_NAME.test(match[2])) result.hostName = match[2]
    else if (match[1] === 'port' && /^\d{1,5}$/u.test(match[2])) result.port = Number(match[2])
  }
  return result
}

/**
 * The effective user, host name and port of one alias as `ssh -G` prints them after applying Host and Match blocks
 * (`Match exec` runs the person's own command, as any ssh run to that alias would). It connects nowhere. Resolves
 * undefined when ssh fails, gives no host name, prints too much or takes too long.
 * @param {{ alias: string, sshPath?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number, spawnProcess?: typeof spawn }} options
 * @returns {Promise<{ user?: string, hostName?: string, port?: number } | undefined>}
 */
function resolveAlias({ alias, sshPath = settings.sshPath, env = process.env, timeoutMs = RESOLVE_TIMEOUT_MS, spawnProcess = spawn }) {
  if (!validAlias(alias)) return Promise.resolve(undefined)
  return new Promise(resolve => {
    let child
    try {
      child = spawnProcess(sshPath, resolveArguments(alias), {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: sshEnvironment(env),
        windowsHide: true,
      })
    } catch {
      resolve(undefined)
      return
    }
    let output = ''
    let settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const stop = () => {
      try {
        child.kill('SIGKILL')
      } catch {}
      child.stdout.destroy()
      finish(undefined)
    }
    const timer = setTimeout(stop, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (output.length + chunk.length > RESOLVE_OUTPUT_LIMIT) stop()
      else output += chunk
    })
    child.on('error', () => finish(undefined))
    child.on('close', code => {
      if (code !== 0) return finish(undefined)
      const config = resolvedConfig(output)
      finish(config.hostName ? config : undefined)
    })
  })
}

/** Runs `task` over `items`, at most `limit` at a time, keeping their order. */
async function mapLimit(items, limit, task) {
  const results = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

const byAlias = (a, b) => a.alias.localeCompare(b.alias, 'en', { sensitivity: 'base' }) || (a.alias < b.alias ? -1 : 1)

/**
 * The SSH aliases offered under 添加电脑: each of `readSshAliases` resolved with `ssh -G` (when that fails, what its Host
 * block says). One whose effective target looks like a code-hosting service comes back `hidden` (behind 显示全部 on the
 * page). Each carries its user when that is not this Mac's own login name, and its host name when that is not the alias.
 * Shown ones first, each part by alias, at most HOST_LIMIT. Nothing is kept: the list is read again each time.
 * @param {{ home: string | undefined, sshPath?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} options
 * @returns {Promise<Array<{ alias: string, user?: string, hostName?: string, hidden?: true }>>}
 */
async function readSshHosts({ home, sshPath = settings.sshPath, env = process.env, timeoutMs = RESOLVE_TIMEOUT_MS }) {
  const candidates = await readSshAliases({ home })
  const self = typeof env.USER === 'string' && env.USER ? env.USER : undefined
  const hosts = await mapLimit(candidates, RESOLVE_CONCURRENCY, async candidate => {
    const effective = (await resolveAlias({ alias: candidate.alias, sshPath, env, timeoutMs })) ?? {
      user: candidate.user,
      hostName: candidate.hostName,
    }
    const host = { alias: candidate.alias, ...effective }
    return {
      alias: host.alias,
      ...(host.user && host.user !== self ? { user: host.user } : {}),
      ...(host.hostName && host.hostName.toLowerCase() !== host.alias.toLowerCase() ? { hostName: host.hostName } : {}),
      ...(looksLikeCodeHost(host) ? { hidden: /** @type {const} */ (true) } : {}),
    }
  })
  const shown = hosts.filter(host => !host.hidden).sort(byAlias)
  const hidden = hosts.filter(host => host.hidden).sort(byAlias)
  return [...shown, ...hidden].slice(0, HOST_LIMIT)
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
  'ssh-host-key-unknown': '这台 Mac 还没有记下那台电脑的主机密钥。',
  'ssh-host-key-changed': '那台电脑的主机密钥和这台 Mac 记下的不同。',
  'ssh-unreachable': '无法经 SSH 连接到那台电脑。',
  'ssh-latch-missing': '那台电脑上找不到 latch 命令。',
  'ssh-host-unavailable': '那台电脑的 Latch 没有运行。',
  'ssh-no-https': '那台电脑的 Latch 没有 HTTPS 入口。',
  'ssh-invite-failed': '那台电脑的 Latch 没能生成链接。',
  'ssh-timeout': '那台电脑没有及时回应。',
  'ssh-failed': '没能经 SSH 取得那台电脑的邀请。',
}
const fail = code => new SshError(code, FAILURES[code])

/**
 * ssh's own exit (255), read from its diagnostics: a host key that changed (checked first: ssh also says verification
 * failed), one it does not know yet, a refused login (key not loaded, password needed), else an unreachable host.
 */
function sshFailure(errors) {
  if (/remote host identification has changed|host key for .* has changed|possible dns spoofing/iu.test(errors))
    return 'ssh-host-key-changed'
  if (/host key verification failed|no .*host key is known/iu.test(errors)) return 'ssh-host-key-unknown'
  if (/permission denied|passphrase|password|too many authentication failures/iu.test(errors)) return 'ssh-login'
  return 'ssh-unreachable'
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
  if (code === 6) return { error: 'ssh-no-https' }
  if (code === 7) return { error: 'ssh-invite-failed' }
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
  looksLikeCodeHost,
  readSshAliases,
  readSshHosts,
  resolveAlias,
  resolveArguments,
  settings,
  sshArguments,
  sshEnvironment,
  validAlias,
}
