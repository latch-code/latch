'use strict'
// 添加电脑 over SSH (设置 › 电脑): main reads the person's ~/.ssh/config for host aliases and, on a real click, runs the
// system ssh once with a fixed remote command. That command makes a one-time invitation there with
// `latch device invite --code-file` in a private temporary folder, prints it and removes the folder. The link travels
// only inside the ssh channel into main's memory and then goes the way a copied link goes (computers.cjs `add`). Each
// alias's effective user and host come from `ssh -G` (local only: it prints the configuration and connects nowhere).
// The page sees alias names, users and host names only: never a key path, another directive, the link or anything ssh
// printed.
const { spawn } = require('node:child_process')
const { createReadStream } = require('node:fs')
const { pipeline } = require('node:stream/promises')
const { prepareRemote, installLinuxHost, configureLinuxSystemd } = require('./linux-host.cjs')
const { randomBytes } = require('node:crypto')
const { constants } = require('node:fs')
const { chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } = require('node:fs/promises')
const { isIP } = require('node:net')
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
const PUBLIC_KEY_SPKI = /^[A-Za-z0-9_-]{80,200}$/u
const TARGET_LIMIT = 256
const PLAIN_HOST = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/u
const TUNNEL_READY_MS = 12_000
const TUNNEL_POLL_MS = 25
const ASKPASS_POLL_MS = 25
const PROMPT_TIMEOUT_MS = 120_000
const PROMPT_TEXT_LIMIT = 2048
const SSH_ED25519_PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/=]{40,120}(?: [A-Za-z0-9._-]+)?$/u
const AUTHORIZED_KEY_COMMAND =
  'sh -c \'IFS= read -r lk || exit 1; umask 077; mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && { grep -qxF "$lk" "$HOME/.ssh/authorized_keys" 2>/dev/null || echo "$lk" >> "$HOME/.ssh/authorized_keys"; }\''
const CACHE_LIMIT = 8

/**
 * Prepends common non-interactive Linux and macOS CLI install locations when `latch` is not on sshd's default PATH.
 * Contains no single quote or backslash so the outer `sh -c '…'` word stays intact for sh, bash, zsh and fish.
 */
const PATH_PROBE = [
  'if ! command -v latch >/dev/null 2>&1; then',
  ' for p in /usr/local/bin /opt/homebrew/bin /home/linuxbrew/.linuxbrew/bin /Applications/Latch.app/Contents/Resources/bin "$HOME/Applications/Latch.app/Contents/Resources/bin" "$HOME/.local/share/pnpm" "$HOME/.volta/bin" "$HOME/.asdf/shims" "$HOME/.mise/shims" "$HOME/.local/share/mise/shims" "$HOME/.fnm/current/bin" "$HOME/.local/share/fnm/aliases/default/bin"; do',
  ' [ -d "$p" ] && PATH="$p:$PATH";',
  ' done;',
  ' for p in "$HOME"/.nvm/versions/node/*/bin; do',
  ' [ -d "$p" ] && PATH="$p:$PATH";',
  ' done;',
  ' [ -d "$HOME/.local/bin" ] && PATH="$HOME/.local/bin:$PATH";',
  ' export PATH;',
  ' fi;',
  // A managed installation can be on PATH even when sshd omits the version manager that supplied Node.
  ' lc="$HOME/.local/share/latch/ssh/current";',
  ' if [ "$(command -v latch 2>/dev/null)" = "$HOME/.local/bin/latch" ] && [ -f "$lc/.latch-package" ] && [ ! -x "$lc/runtime/bin/node" ] && [ -f "$lc/.latch-node-bin" ] && [ ! -L "$lc/.latch-node-bin" ]; then',
  '   IFS= read -r ln_dir < "$lc/.latch-node-bin" || ln_dir="";',
  '   case "$ln_dir" in *:*) ;; /*) if [ -x "$ln_dir/node" ]; then PATH="$HOME/.local/bin:$ln_dir:$PATH"; export PATH; fi ;; esac;',
  ' fi',
].join('')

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

/**
 * Builds the dual-mode SSH remote command: probes common user/version-manager PATHs on Linux/macOS, requests a
 * key-bound pre-approved SSH pairing (`--ssh --public-key`) that works with or without HTTPS, and falls back to the
 * classic `--scopes` command if the remote `latch` predates `--ssh`. Exit 8 reports an active L3 session blocking it.
 */
function buildSshInviteCommand(publicKey) {
  if (publicKey !== undefined && (typeof publicKey !== 'string' || !PUBLIC_KEY_SPKI.test(publicKey))) {
    throw new TypeError('invalid public key')
  }
  const sshInvite =
    publicKey !== undefined
      ? `latch device invite --ssh --public-key ${publicKey} --scopes ${INVITE_SCOPES} --code-file "$d/code"`
      : `latch device invite --ssh --scopes ${INVITE_SCOPES} --code-file "$d/code"`
  const script = [
    PATH_PROBE,
    'command -v latch >/dev/null 2>&1 || exit 3',
    'd=$(mktemp -d) || exit 4',
    'c() { rm -rf "$d"; }',
    'trap c EXIT',
    'trap "exit 129" HUP INT TERM PIPE',
    `if ! ${sshInvite} </dev/null >/dev/null 2>"$d/e"; then`
      + ' if grep -q -- "--ssh" "$d/e"; then'
      + ' rm -f "$d/code" "$d/e";'
      + ` if ! latch device invite --scopes ${INVITE_SCOPES} --code-file "$d/code" </dev/null >/dev/null 2>"$d/e"; then`
      + ' latch status --json </dev/null 2>/dev/null | grep -q status.:.running || exit 5;'
      + ' grep -q HTTPS "$d/e" && exit 6;'
      + ' exit 7;'
      + ' fi;'
      + ' else'
      + ' state=$(latch status --json </dev/null 2>/dev/null) || { case $? in 126|127) exit 37 ;; 9) exit 38 ;; *) exit 7 ;; esac; };'
      + ' echo "$state" | grep -q status.:.running || exit 5;'
      + ' echo "$state" | grep -q needsRestart.:true && exit 9;'
      + ' grep -q "完全访问会话" "$d/e" && exit 8;'
      + ' grep -q HTTPS "$d/e" && exit 6;'
      + ' exit 7;'
      + ' fi;'
      + ' fi',
    'cat "$d/code"',
  ].join('; ')
  return `sh -c '${script}'`
}

/** The settings tests replace through the module object: the ssh program, and the home whose ~/.ssh is read. */
const settings = {
  sshPath: '/usr/bin/ssh',
  /** @type {string | undefined} undefined: derived next to sshPath or `ssh-keygen` */
  sshKeygenPath: undefined,
  /** @type {string | undefined} undefined: main decides (the person's home, or none for a separate user-data folder) */
  home: undefined,
  timeoutMs: TIMEOUT_MS,
}

function validAlias(value) {
  return typeof value === 'string' && value.length <= ALIAS_LIMIT && ALIAS.test(value)
}

/**
 * Parses an SSH target typed by the person or picked from `~/.ssh/config`: an alias, `[user@]host[:port]` or
 * `[user@][ipv6][:port]`. Refuses leading `-`, spaces, wildcards, `%` tokens and shell syntax.
 * @param {unknown} raw
 * @returns {{ display: string, destination: string, port?: number, isAlias: boolean } | undefined}
 */
function parseSshTarget(raw) {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (!value || value.length > TARGET_LIMIT || value.startsWith('-') || /\s/u.test(value)) return undefined
  if (validAlias(value)) return { display: value, destination: value, isAlias: true }
  let user
  let rest = value
  const at = value.indexOf('@')
  if (at >= 0) {
    if (value.indexOf('@', at + 1) >= 0) return undefined
    user = value.slice(0, at)
    rest = value.slice(at + 1)
    if (!user || user.startsWith('-') || !USER_NAME.test(user)) return undefined
  }
  if (!rest || rest.startsWith('-')) return undefined
  let hostPart = rest
  let port
  if (rest.startsWith('[')) {
    const close = rest.indexOf(']')
    if (close <= 1) return undefined
    const ipv6 = rest.slice(1, close)
    if (isIP(ipv6) !== 6) return undefined
    const tail = rest.slice(close + 1)
    if (tail) {
      const portMatch = /^:(\d{1,5})$/u.exec(tail)
      if (!portMatch) return undefined
      port = Number(portMatch[1])
    }
    hostPart = `[${ipv6}]`
  } else {
    const colon = rest.indexOf(':')
    if (colon >= 0) {
      if (rest.indexOf(':', colon + 1) >= 0) return undefined
      const portText = rest.slice(colon + 1)
      if (!/^\d{1,5}$/u.test(portText)) return undefined
      port = Number(portText)
      hostPart = rest.slice(0, colon)
    }
    if (!hostPart || hostPart.startsWith('-') || !PLAIN_HOST.test(hostPart)) return undefined
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return undefined
  const destination = user ? `${user}@${hostPart.replace(/^\[|\]$/gu, '')}` : hostPart.replace(/^\[|\]$/gu, '')
  const displayBase = user ? `${user}@${hostPart}` : hostPart
  const display = port !== undefined ? `${displayBase}:${port}` : displayBase
  return { display, destination, ...(port !== undefined ? { port } : {}), isAlias: false }
}

function validSshTarget(value) {
  return parseSshTarget(value) !== undefined
}

/**
 * @param {number | undefined} port
 * @param {{ interactive?: boolean, controlMaster?: boolean, controlPath?: string, identityFile?: string }} [options]
 */
function sshBaseFlags(port, { interactive = false, controlMaster = false, controlPath = undefined, identityFile = undefined } = {}) {
  return [
    '-T',
    '-o',
    interactive ? 'BatchMode=no' : 'BatchMode=yes',
    ...(interactive ? ['-o', 'NumberOfPasswordPrompts=2'] : []),
    '-o',
    'ConnectTimeout=10',
    '-o',
    controlMaster && controlPath ? 'ControlMaster=auto' : 'ControlMaster=no',
    ...(controlPath
      ? ['-o', `ControlPath=${controlPath}`, ...(controlMaster ? ['-o', 'ControlPersist=600', '-o', 'StreamLocalBindMask=0177'] : [])]
      : []),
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
    ...(port !== undefined ? ['-p', String(port)] : []),
  ]
}

/**
 * The arguments of the one ssh run: batch mode (no prompt), no tty, no forwarding of ports, the agent or X11, no local
 * command and no RemoteCommand of the config (which ssh would refuse next to ours), the alias after `--`. Host keys stay
 * as the person's config has them: an unknown or changed key fails here.
 */
function sshArguments(alias) {
  if (!validAlias(alias)) throw new TypeError('invalid alias')
  return [...sshBaseFlags(undefined), '--', alias, REMOTE_COMMAND]
}

/**
 * @param {string} target
 * @param {{ publicKey?: string, interactive?: boolean, controlMaster?: boolean, controlPath?: string, identityFile?: string }} [options]
 */
function sshTargetArguments(target, { publicKey, interactive = false, controlMaster = false, controlPath, identityFile } = {}) {
  const parsed = parseSshTarget(target)
  if (!parsed) throw new TypeError('invalid ssh target')
  return [
    ...sshBaseFlags(parsed.port, { interactive, controlMaster, controlPath, identityFile }),
    '--',
    parsed.destination,
    buildSshInviteCommand(publicKey),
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
 * In-memory cache of resolved `~/.ssh/config` hosts keyed by `(home, sshPath, user, timeoutMs)` and the `(path, mtimeMs, size)`
 * signature of `~/.ssh/config` plus its one-level `Include` files. Opening 添加电脑 repeatedly avoids spawning `ssh -G`
 * processes while any edit to `~/.ssh/config` or an included file invalidates the entry immediately.
 */
const hostCache = new Map()

async function sshConfigSignature(home) {
  if (typeof home !== 'string' || !isAbsolute(home)) return undefined
  const rootPath = join(home, '.ssh', 'config')
  let rootInfo
  try {
    rootInfo = await stat(rootPath)
    if (!rootInfo.isFile() || rootInfo.size > FILE_LIMIT) return undefined
  } catch {
    return undefined
  }
  const text = await readFile(rootPath, 'utf8').catch(() => undefined)
  if (text === undefined) return undefined
  const parts = [`${rootPath}:${rootInfo.size}:${rootInfo.mtimeMs}`]
  let included = 0
  for (const raw of text.split(/\r?\n/u)) {
    const line = configLine(raw)
    if (!line || line.keyword !== 'include') continue
    for (const arg of line.args) {
      for (const path of await includePaths(home, arg)) {
        if (included >= INCLUDE_LIMIT) break
        included++
        const info = await stat(path).catch(() => undefined)
        parts.push(info && info.isFile() && info.size <= FILE_LIMIT ? `${path}:${info.size}:${info.mtimeMs}` : `${path}:missing`)
      }
    }
  }
  return parts.join('\n')
}

/**
 * The SSH aliases offered under 添加电脑: each of `readSshAliases` resolved with `ssh -G` (when that fails, what its Host
 * block says). One whose effective target looks like a code-hosting service comes back `hidden` (behind 显示全部 on the
 * page). Each carries its user when that is not this Mac's own login name, and its host name when that is not the alias.
 * Shown ones first, each part by alias, at most HOST_LIMIT. Cached in memory only while the config files' mtime and size
 * match.
 * @param {{ home: string | undefined, sshPath?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number }} options
 * @returns {Promise<Array<{ alias: string, user?: string, hostName?: string, hidden?: true }>>}
 */
async function readSshHosts({ home, sshPath = settings.sshPath, env = process.env, timeoutMs = RESOLVE_TIMEOUT_MS }) {
  const self = typeof env.USER === 'string' && env.USER ? env.USER : undefined
  const signature = await sshConfigSignature(home)
  if (signature === undefined) return []
  const sshBinaryInfo = await stat(sshPath).catch(() => undefined)
  const sshStamp = sshBinaryInfo ? `${sshBinaryInfo.size}:${sshBinaryInfo.mtimeMs}` : 'missing'
  const cacheKey = `${home}\0${sshPath}\0${sshStamp}\0${self ?? ''}\0${timeoutMs}`
  const cached = hostCache.get(cacheKey)
  if (cached && cached.signature === signature) return cached.hosts.map(item => ({ ...item }))

  const candidates = await readSshAliases({ home })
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
  const resolved = [...shown, ...hidden].slice(0, HOST_LIMIT)
  if (hostCache.size >= CACHE_LIMIT) hostCache.delete(hostCache.keys().next().value)
  hostCache.set(cacheKey, { signature, hosts: resolved })
  return resolved.map(item => ({ ...item }))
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
  'ssh-refused': '那台电脑拒绝了 SSH 连接。',
  'ssh-unreachable': '无法经 SSH 连接到那台电脑。',
  'ssh-forward-failed': '那台电脑的 SSH 服务拒绝了本地转发。',
  'ssh-target-invalid': '请输入有效的 SSH 主机别名或 user@host[:端口]。',
  'ssh-latch-missing': '那台电脑上找不到 latch 命令。',
  'ssh-host-unavailable': '那台电脑的 Latch 没有运行。',
  'ssh-port-changed': '远端 Host 端口已改变，原配对已保留。',
  'ssh-restart-required': '那台电脑上的命令已升级，需重启 Host。',
  'wrong-host': 'SSH 目标与已配对的 Host 不符。请核对 SSH 配置。',
  'ssh-no-https': '那台电脑的 Latch 没有 HTTPS 入口。',
  'ssh-invite-failed': '那台电脑的 Latch 没能生成链接。',
  'ssh-runtime-incompatible': '远端 Node.js 版本不兼容，请升级后重新连接。',
  'ssh-runtime-missing': '远端找不到可用的 Node.js，请检查安装时使用的运行环境。',
  'presence-blocked': '那台电脑上有外部 Harness 会话正在运行，请结束后再试。',
  'ssh-timeout': '那台电脑没有及时回应。',
  'ssh-failed': '没能经 SSH 取得那台电脑的邀请。',
}
const fail = code => new SshError(code, FAILURES[code])

/**
 * ssh's own exit (255), read from its diagnostics: a host key that changed (checked first: ssh also says verification
 * failed), one it does not know yet, a refused login (key not loaded, password needed), a refused port forward, else an unreachable host.
 */
function sshFailure(errors) {
  if (/remote host identification has changed|host key for .* has changed|possible dns spoofing/iu.test(errors))
    return 'ssh-host-key-changed'
  if (/host key verification failed|no .*host key is known/iu.test(errors)) return 'ssh-host-key-unknown'
  if (/permission denied|passphrase|password|too many authentication failures/iu.test(errors)) return 'ssh-login'
  if (/administratively prohibited|forwarding failed|cannot listen to port|streamlocal/iu.test(errors)) return 'ssh-forward-failed'
  if (/connection refused/iu.test(errors)) return 'ssh-refused'
  return 'ssh-unreachable'
}

/** What a finished run means: the printed link (or dual-mode links), or one of main's own refusals. */
function outcome(code, stdout, errors, { multiLine = false } = {}) {
  if (code === 0) {
    const trimmed = stdout.trim()
    if (!trimmed) return { error: 'ssh-failed' }
    if (!multiLine) {
      if (!/\s/u.test(trimmed)) return { link: trimmed }
      return { error: 'ssh-failed' }
    }
    const lines = trimmed
      .split(/\r?\n/u)
      .map(line => line.trim())
      .filter(Boolean)
    if (lines.length >= 1 && lines.length <= 2 && lines.every(line => !/\s/u.test(line))) {
      return { links: { primary: lines[0], ...(lines[1] ? { tunnel: lines[1] } : {}) } }
    }
    return { error: 'ssh-failed' }
  }
  if (code === 255) return { error: sshFailure(errors) }
  if (code === 3) return { error: 'ssh-latch-missing' }
  if (code === 5) return { error: 'ssh-host-unavailable' }
  if (code === 6) return { error: 'ssh-no-https' }
  if (code === 7) return { error: 'ssh-invite-failed' }
  if (code === 8) return { error: 'presence-blocked' }
  if (code === 9) return { error: 'ssh-restart-required' }
  if (code === 10) return { error: 'wrong-host' }
  if (code === 37) return { error: 'ssh-runtime-missing' }
  if (code === 38) return { error: 'ssh-runtime-incompatible' }
  return { error: 'ssh-failed' }
}

/** ssh's environment: what it needs to find keys and the agent, nothing of Latch's. */
function sshEnvironment(env, extra) {
  const result = { PATH: env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin' }
  for (const name of ['HOME', 'USER', 'LOGNAME', 'SSH_AUTH_SOCK', 'TMPDIR'])
    if (typeof env[name] === 'string' && env[name]) result[name] = env[name]
  if (extra) Object.assign(result, extra)
  return result
}

function ownedByCurrentUser(info) {
  return typeof process.getuid !== 'function' || info.uid === process.getuid()
}

/**
 * Classifies an OpenSSH `SSH_ASKPASS` prompt into a structured UI prompt without passing arbitrary text to the page.
 * Returns `undefined` if a host-key prompt carries no valid key fingerprint so an unidentifiable prompt is never accepted.
 * @param {string} rawPrompt
 * @param {{ password?: number, passphrase?: number, otp?: number }} [seen]
 * @returns {{ kind: 'host-key', keyFingerprint: string } | { kind: 'password' | 'passphrase' | 'otp', retry: boolean } | undefined}
 */
function classifySshPrompt(rawPrompt, seen = {}) {
  const text = String(rawPrompt ?? '').slice(0, PROMPT_TEXT_LIMIT)
  if (/are you sure you want to continue connecting/iu.test(text)) {
    const match = /(?:([A-Z0-9-]+)\s+)?key fingerprint is\s+(SHA256:[A-Za-z0-9+/=]{20,64}|(?:MD5:)?[0-9a-f]{2}(?::[0-9a-f]{2}){15})/iu.exec(
      text,
    )
    if (!match) return undefined
    const keyFingerprint = match[1] ? `${match[1].toUpperCase()} ${match[2]}` : match[2]
    return { kind: 'host-key', keyFingerprint }
  }
  if (/enter passphrase for key/iu.test(text)) {
    const retry = (seen.passphrase ?? 0) > 0
    seen.passphrase = (seen.passphrase ?? 0) + 1
    return { kind: 'passphrase', retry }
  }
  if (/verification code|one-time|otp|authenticator|security code|token code|验证码|动态口令/iu.test(text)) {
    const retry = (seen.otp ?? 0) > 0
    seen.otp = (seen.otp ?? 0) + 1
    return { kind: 'otp', retry }
  }
  const retry = (seen.password ?? 0) > 0
  seen.password = (seen.password ?? 0) + 1
  return { kind: 'password', retry }
}

const ASKPASS_SCRIPT = [
  '#!/bin/sh',
  'set -eu',
  'REQ=$(mktemp -d "$LATCH_ASKPASS_DIR/req.XXXXXX")',
  'chmod 700 "$REQ"',
  'mkfifo -m 600 "$REQ/reply"',
  'printf "%s" "${1-}" > "$REQ/prompt.tmp"',
  'mv "$REQ/prompt.tmp" "$REQ/prompt"',
  'cat "$REQ/reply"',
  'rm -rf "$REQ"',
  '',
].join('\n')

async function writeFifoNonBlocking(fifoPath, value) {
  const deadline = Date.now() + 800
  for (;;) {
    const info = await lstat(fifoPath).catch(() => undefined)
    if (!info || info.isSymbolicLink() || !info.isFIFO() || !ownedByCurrentUser(info)) return false
    let handle
    try {
      handle = await open(fifoPath, constants.O_WRONLY | constants.O_NONBLOCK)
      await handle.writeFile(value, 'utf8')
      return true
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENXIO' && Date.now() < deadline) {
        await new Promise(done => setTimeout(done, 15))
        continue
      }
      return false
    } finally {
      await handle?.close().catch(() => {})
    }
  }
}

/**
 * Pure POSIX `/bin/sh` + `0600` FIFO `SSH_ASKPASS` bridge inside a `0700` temporary directory: needs no bundled Node
 * binary (works in packaged Electron apps where `RunAsNode` is disabled) and keeps passwords out of argv, env and disk.
 * @param {(rawPrompt: string) => Promise<string | null | undefined>} onPrompt
 */
async function createAskpassBridge(onPrompt) {
  const dir = await mkdtemp('/tmp/latch-ask-')
  await chmod(dir, 0o700)
  const scriptPath = join(dir, 'askpass.sh')
  await writeFile(scriptPath, ASKPASS_SCRIPT, { encoding: 'utf8', mode: 0o700 })
  await chmod(scriptPath, 0o700)
  const handled = new Set()
  let stopped = false
  let polling = false

  const poll = async () => {
    if (stopped || polling) return
    polling = true
    try {
      const entries = await readdir(dir).catch(() => [])
      for (const name of entries) {
        if (stopped || !name.startsWith('req.') || handled.has(name)) continue
        const reqDir = join(dir, name)
        const promptPath = join(reqDir, 'prompt')
        const promptInfo = await lstat(promptPath).catch(() => undefined)
        if (!promptInfo) continue
        handled.add(name)
        const dirInfo = await lstat(reqDir).catch(() => undefined)
        if (
          !dirInfo
          || dirInfo.isSymbolicLink()
          || !dirInfo.isDirectory()
          || !ownedByCurrentUser(dirInfo)
          || promptInfo.isSymbolicLink()
          || !promptInfo.isFile()
          || !ownedByCurrentUser(promptInfo)
          || promptInfo.size > PROMPT_TEXT_LIMIT
        ) {
          await writeFifoNonBlocking(join(reqDir, 'reply'), '')
          continue
        }
        const rawPrompt = await readFile(promptPath, 'utf8').catch(() => '')
        let answer
        try {
          answer = await onPrompt(rawPrompt)
        } catch {
          answer = null
        }
        if (stopped || typeof answer !== 'string') {
          await writeFifoNonBlocking(join(reqDir, 'reply'), '')
        } else {
          await writeFifoNonBlocking(join(reqDir, 'reply'), `${answer}\n`)
          answer = ''
        }
      }
    } finally {
      polling = false
    }
  }

  const timer = setInterval(() => {
    void poll()
  }, ASKPASS_POLL_MS)
  timer.unref?.()

  return {
    env: {
      DISPLAY: 'latch:0',
      SSH_ASKPASS: scriptPath,
      SSH_ASKPASS_REQUIRE: 'force',
      LATCH_ASKPASS_DIR: dir,
    },
    async stop() {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      const entries = await readdir(dir).catch(() => [])
      for (const name of entries) {
        if (name.startsWith('req.')) await writeFifoNonBlocking(join(dir, name, 'reply'), '').catch(() => {})
      }
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

function defaultSshKeygenPath(sshPath) {
  if (settings.sshKeygenPath) return settings.sshKeygenPath
  return typeof sshPath === 'string' && sshPath.endsWith('/ssh') ? `${sshPath}-keygen` : 'ssh-keygen'
}

/**
 * Ensures Latch's dedicated OpenSSH Ed25519 keypair in `<directory>` (`0700`): the private key on disk is encrypted by
 * `ssh-keygen` with a random 256-bit passphrase fed over `SSH_ASKPASS` (never on argv or env), and the passphrase is
 * stored only via Electron `safeStorage` (`passphrase.enc`, `0600`). Refuses when `safeStorage` is unavailable.
 */
async function ensureManagedSshKey({
  directory,
  safeStorage,
  sshPath = settings.sshPath,
  sshKeygenPath = defaultSshKeygenPath(sshPath),
  env = process.env,
  spawnProcess = spawn,
}) {
  if (!directory || !isAbsolute(directory) || !safeStorage?.isEncryptionAvailable?.()) {
    throw new SshError('ssh-failed', '当前环境无法安全保存 SSH 密钥。')
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dirInfo = await lstat(directory)
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory() || !ownedByCurrentUser(dirInfo)) {
    throw new SshError('ssh-failed', 'SSH 密钥目录无效。')
  }
  await chmod(directory, 0o700)

  const keyPath = join(directory, 'id_ed25519')
  const pubPath = `${keyPath}.pub`
  const encPath = join(directory, 'passphrase.enc')

  const existing = await managedSshCredentials({ directory, safeStorage })
  if (existing) {
    const pubInfo = await lstat(pubPath).catch(() => undefined)
    if (pubInfo && !pubInfo.isSymbolicLink() && pubInfo.isFile() && ownedByCurrentUser(pubInfo)) {
      const publicKey = (await readFile(pubPath, 'utf8').catch(() => '')).trim()
      if (SSH_ED25519_PUBLIC_KEY.test(publicKey)) {
        return { ...existing, publicKey }
      }
    }
  }

  const passphrase = randomBytes(32).toString('base64url')
  const encryptedPassphrase = safeStorage.encryptString(passphrase)
  const tmpPrefix = join(directory, `.tmp-${randomBytes(6).toString('hex')}`)
  const tmpKey = `${tmpPrefix}-key`
  const tmpPub = `${tmpKey}.pub`
  const tmpEnc = `${tmpPrefix}-enc`
  const bridge = await createAskpassBridge(async () => passphrase)
  try {
    await new Promise((resolve, reject) => {
      let child
      try {
        child = spawnProcess(sshKeygenPath, ['-q', '-t', 'ed25519', '-C', 'latch-desktop', '-f', tmpKey], {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: sshEnvironment(env, bridge.env),
          windowsHide: true,
        })
      } catch (error) {
        reject(error)
        return
      }
      child.once('error', reject)
      child.once('close', code => (code === 0 ? resolve(undefined) : reject(new Error(`ssh-keygen exited ${code}`))))
    })
    const publicKey = (await readFile(tmpPub, 'utf8')).trim()
    if (!SSH_ED25519_PUBLIC_KEY.test(publicKey)) throw new Error('invalid generated ssh public key')
    await chmod(tmpKey, 0o600)
    await chmod(tmpPub, 0o644)
    await writeFile(tmpEnc, encryptedPassphrase, { mode: 0o600 })
    await chmod(tmpEnc, 0o600)
    await rename(tmpEnc, encPath)
    await rename(tmpPub, pubPath)
    await rename(tmpKey, keyPath)
    return {
      identityFile: keyPath,
      publicKey,
      passphraseProvider: () => safeStorage.decryptString(encryptedPassphrase),
    }
  } finally {
    await bridge.stop()
    await rm(tmpKey, { force: true }).catch(() => {})
    await rm(tmpPub, { force: true }).catch(() => {})
    await rm(tmpEnc, { force: true }).catch(() => {})
  }
}

/**
 * Returns `{ identityFile, passphraseProvider }` when a valid `safeStorage`-encrypted managed SSH key exists in `directory`.
 */
async function managedSshCredentials({ directory, safeStorage }) {
  if (!directory || !isAbsolute(directory) || !safeStorage?.isEncryptionAvailable?.()) return undefined
  const keyPath = join(directory, 'id_ed25519')
  const encPath = join(directory, 'passphrase.enc')
  const [keyInfo, encInfo] = await Promise.all([lstat(keyPath).catch(() => undefined), lstat(encPath).catch(() => undefined)])
  if (
    !keyInfo
    || keyInfo.isSymbolicLink()
    || !keyInfo.isFile()
    || !ownedByCurrentUser(keyInfo)
    || !encInfo
    || encInfo.isSymbolicLink()
    || !encInfo.isFile()
    || !ownedByCurrentUser(encInfo)
    || encInfo.size > 8192
  ) {
    return undefined
  }
  try {
    const encryptedBytes = await readFile(encPath)
    const probe = safeStorage.decryptString(encryptedBytes)
    if (!probe) return undefined
    return {
      identityFile: keyPath,
      passphraseProvider: () => safeStorage.decryptString(encryptedBytes),
    }
  } catch {
    return undefined
  }
}

function installSshAuthorizedKey({
  target,
  publicKey,
  controlPath,
  signal,
  sshPath = settings.sshPath,
  timeoutMs = 10_000,
  env = process.env,
  spawnProcess = spawn,
}) {
  const parsed = parseSshTarget(target)
  if (!parsed || typeof publicKey !== 'string' || !SSH_ED25519_PUBLIC_KEY.test(publicKey)) {
    return Promise.reject(fail('ssh-failed'))
  }
  if (signal?.aborted) return Promise.reject(new SshError('add-cancelled', '已取消添加', 499))
  const args = [...sshBaseFlags(parsed.port, { controlPath }), '--', parsed.destination, AUTHORIZED_KEY_COMMAND]
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnProcess(sshPath, args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        env: sshEnvironment(env),
        windowsHide: true,
      })
    } catch {
      reject(fail('ssh-failed'))
      return
    }
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(true)
    }
    const stop = error => {
      try {
        child.kill('SIGKILL')
      } catch {}
      finish(error)
    }
    const onAbort = () => stop(new SshError('add-cancelled', '已取消添加', 499))
    const timer = setTimeout(() => stop(new SshError('ssh-timeout', FAILURES['ssh-timeout'], 504)), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.once('error', () => finish(fail('ssh-failed')))
    child.once('close', code => finish(code === 0 ? undefined : fail('ssh-failed')))
    child.stdin.on('error', () => {})
    child.stdin.end(`${publicKey}\n`)
  })
}

/**
 * @param {{ args: string[], multiLine?: boolean, signal?: AbortSignal, sshPath?: string, timeoutMs?: number, env?: NodeJS.ProcessEnv, envExtra?: Record<string, string>, timerControl?: { pauseForPrompt: () => void, resumeNetwork: () => void }, spawnProcess?: typeof spawn }} options
 */
function runSshCapture({
  args,
  multiLine = false,
  signal,
  sshPath = settings.sshPath,
  timeoutMs = settings.timeoutMs,
  env = process.env,
  envExtra,
  timerControl,
  spawnProcess = spawn,
}) {
  if (signal?.aborted) return Promise.reject(new SshError('add-cancelled', '已取消添加', 499))
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnProcess(sshPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: sshEnvironment(env, envExtra),
        windowsHide: true,
      })
    } catch {
      reject(fail('ssh-failed'))
      return
    }
    let stdout = ''
    let errors = ''
    let settled = false
    let timer
    const armTimer = ms => {
      clearTimeout(timer)
      if (settled) return
      timer = setTimeout(() => stop(new SshError('ssh-timeout', FAILURES['ssh-timeout'], 504)), ms)
    }
    if (timerControl) {
      timerControl.pauseForPrompt = () => armTimer(PROMPT_TIMEOUT_MS)
      timerControl.resumeNetwork = () => armTimer(timeoutMs)
    }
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
    armTimer(timeoutMs)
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
      const result = outcome(code, stdout, errors, { multiLine })
      stdout = ''
      errors = ''
      finish((multiLine ? result.links : result.link) ?? fail(result.error))
    })
  })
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
  return runSshCapture({ args: sshArguments(alias), multiLine: false, signal, sshPath, timeoutMs, env, spawnProcess })
}

// A multiplex client exits after the master acknowledges a forward. The master owns the
// listener until cancellation, independently of the short-lived client's lifetime.
/** @param {'forward'|'cancel'|'exit'} operation
 * @param {{ sshPath: string, env: NodeJS.ProcessEnv, spawnProcess: typeof spawn, forward?: string, signal?: AbortSignal, timeoutMs?: number }} options
 */
function masterOperation(parsed, controlPath, operation, options) {
  const { sshPath, env, spawnProcess, forward, signal, timeoutMs = 1_500 } = options
  const args = [
    '-O',
    operation,
    '-S',
    controlPath,
    '-F',
    '/dev/null',
    '-o',
    'ProxyCommand=/usr/bin/false',
    ...(parsed.port !== undefined ? ['-p', String(parsed.port)] : []),
    ...(forward ? ['-o', 'ExitOnForwardFailure=yes', '-o', 'StreamLocalBindMask=0177', '-L', forward] : []),
    '--',
    parsed.destination,
  ]
  return new Promise(resolve => {
    let child
    try {
      child = spawnProcess(sshPath, args, {
        stdio: 'ignore',
        env: sshEnvironment(env),
        windowsHide: true,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        signal,
      })
    } catch {
      resolve(false)
      return
    }
    child.once('error', () => resolve(false))
    child.once('close', code => resolve(code === 0))
  })
}

// The login that reported a missing or stopped Host owns every following setup step. Refuse
// to fall back to a new connection if the multiplexed socket disappeared during confirmation.
function setupCommand({ parsed, controlPath, signal, sshPath, env, spawnProcess }) {
  return async (command, files = [], progress = _percent => {}) => {
    if (signal?.aborted) throw new SshError('add-cancelled', '已取消添加', 499)
    const args = [...sshBaseFlags(parsed.port, { controlPath }), '-o', 'ProxyCommand=/usr/bin/false', '--', parsed.destination, command]
    const total = files.reduce((sum, file) => sum + file.bytes, 0)
    let sent = 0
    let last = 0
    async function* chunks() {
      for (const file of files) {
        for await (const chunk of createReadStream(file.path, { signal })) {
          yield chunk
          sent += chunk.length
          const percent = Math.min(100, Math.floor((100 * sent) / total))
          if (percent === 100 || percent >= last + 2) {
            last = percent
            progress(percent)
          }
        }
      }
    }
    let child
    try {
      child = spawnProcess(sshPath, args, { stdio: ['pipe', 'pipe', 'ignore'], env: sshEnvironment(env), windowsHide: true })
    } catch {
      throw fail('ssh-unreachable')
    }
    const done = new Promise((resolve, reject) => {
      let output = ''
      let stopped
      const stop = error => {
        stopped = error
        try {
          child.kill('SIGKILL')
        } catch {}
      }
      const abort = () => stop(new SshError('add-cancelled', '已取消添加', 499))
      const timer = setTimeout(() => stop(fail('ssh-timeout')), total ? 600000 : 50000)
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        if (output.length + chunk.length > OUTPUT_LIMIT) stop(fail('ssh-failed'))
        else output += chunk
      })
      child.once('error', () => {
        stopped = fail('ssh-unreachable')
      })
      child.once('close', code => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (stopped || code === 255) reject(stopped ?? fail('ssh-unreachable'))
        else resolve({ code, output: output.trim() })
      })
    })
    // An early rejection may close stdin with EPIPE. Report the remote exit code in that case.
    const upload = pipeline(chunks(), child.stdin).then(
      () => true,
      () => false,
    )
    const result = await done
    if (!(await upload) && result.code === 0) throw fail('ssh-failed')
    return result
  }
}

/**
 * Runs ssh once to `target` (`alias` or `[user@]host[:port]`) with optional key-bound `--ssh --public-key`, resolving
 * `{ primary, tunnel? }` links. When `onPrompt` is provided, OpenSSH prompts (unknown host key, password, passphrase or
 * 2FA OTP) are bridged to `onPrompt`, and a temporary `0600` ControlMaster socket is returned so key bootstrap and
 * tunnel enrollment reuse the authenticated connection without asking a second time.
 * @param {{ target: string, publicKey?: string, setup?: {cache: string, directory?: string}, onStep?: (phase: string, progress?: number) => void, existing?: {hostId:string, mode:string, managedKey?:boolean, requireIdentity?:boolean,loopbackPort?:number}, onPrompt?: (prompt: any) => Promise<{ accept?: boolean, secret?: string, installKey?: boolean } | null | undefined>, managedSsh?: { directory: string, safeStorage: any }, signal?: AbortSignal, sshPath?: string, timeoutMs?: number, env?: NodeJS.ProcessEnv, spawnProcess?: typeof spawn }} options
 */
async function fetchSshInvitations({
  target,
  publicKey,
  onPrompt,
  onStep = () => {},
  setup,
  existing,
  managedSsh,
  signal,
  sshPath = settings.sshPath,
  timeoutMs = settings.timeoutMs,
  env = process.env,
  spawnProcess = spawn,
}) {
  if (!onPrompt) {
    let args
    try {
      args = sshTargetArguments(target, { publicKey })
    } catch {
      return Promise.reject(fail('ssh-target-invalid'))
    }
    return runSshCapture({ args, multiLine: true, signal, sshPath, timeoutMs, env, spawnProcess })
  }

  let parsed
  try {
    parsed = parseSshTarget(target)
  } catch {
    parsed = undefined
  }
  if (!parsed) throw fail('ssh-target-invalid')

  const ctlDir = await mkdtemp('/tmp/latch-ctl-')
  await chmod(ctlDir, 0o700)
  const controlPath = join(ctlDir, 'm')
  const closeControlMaster = async () => {
    const info = await lstat(controlPath).catch(() => undefined)
    if (info?.isSocket()) {
      await masterOperation(parsed, controlPath, 'exit', { sshPath, env, spawnProcess })
    }
    await rm(ctlDir, { recursive: true, force: true }).catch(() => {})
  }

  const canBootstrapKey = Boolean(
    managedSsh?.directory && isAbsolute(managedSsh.directory) && managedSsh?.safeStorage?.isEncryptionAvailable?.(),
  )
  const seenPrompts = {}
  let neededLogin = false
  let requestedKeyBootstrap = false
  const known = existing?.managedKey && managedSsh ? await managedSshCredentials(managedSsh) : undefined
  let cancelledByPrompt = false
  const timerControl = { pauseForPrompt: () => {}, resumeNetwork: () => {} }

  const bridge = await createAskpassBridge(async rawPrompt => {
    const classified = classifySshPrompt(rawPrompt, seenPrompts)
    if (!classified) return null
    if (known && classified.kind === 'passphrase' && rawPrompt.includes(known.identityFile)) return known.passphraseProvider()
    timerControl.pauseForPrompt()
    try {
      const promptPayload =
        classified.kind === 'host-key'
          ? classified
          : {
              ...classified,
              ...((classified.kind === 'password' || classified.kind === 'otp') && canBootstrapKey && !requestedKeyBootstrap
                ? { canBootstrapKey: true }
                : {}),
            }
      const response = await onPrompt(promptPayload)
      if (!response || signal?.aborted) {
        cancelledByPrompt = true
        return null
      }
      if (classified.kind === 'host-key') {
        if (response.accept !== true) {
          cancelledByPrompt = true
          return 'no'
        }
        return 'yes'
      }
      if (typeof response.secret !== 'string') {
        cancelledByPrompt = true
        return null
      }
      neededLogin = true
      if ('canBootstrapKey' in promptPayload && promptPayload.canBootstrapKey && response.installKey === true) requestedKeyBootstrap = true
      return response.secret
    } finally {
      timerControl.resumeNetwork()
    }
  })

  let args
  try {
    args = sshTargetArguments(target, { publicKey, interactive: true, controlMaster: true, controlPath, identityFile: known?.identityFile })
    if (existing) {
      if (!/^[a-z2-7]{52}$/u.test(existing.hostId)) throw fail('wrong-host')
      // The only value returned is the loopback port of the already bound, socket-verified Host.
      const check = existing.requireIdentity
        ? `latch status --json --expect-host=${existing.hostId} </dev/null >/dev/null 2>&1 || exit 10; echo "$state" | grep -o "loopbackPort.:[0-9]*" | cut -d: -f2; echo ready`
        : 'echo ready'
      args[args.length - 1] =
        `sh -c '${PATH_PROBE}; command -v latch >/dev/null 2>&1 || exit 3; state=$(latch status --json </dev/null 2>/dev/null) || { case $? in 126|127) exit 37 ;; 9) exit 38 ;; *) exit 7 ;; esac; }; echo "$state" | grep -q status.:.running || exit 5; ${check}'`
    }
  } catch {
    await bridge.stop()
    await closeControlMaster()
    throw fail('ssh-target-invalid')
  }

  const onAbort = () => {
    void bridge.stop()
  }
  signal?.addEventListener('abort', onAbort, { once: true })

  let links
  let update
  let systemdStatus
  const onSystemdStatus = status => {
    systemdStatus = status
  }
  const capture = args =>
    runSshCapture({
      args,
      multiLine: true,
      signal,
      sshPath,
      timeoutMs,
      env,
      envExtra: bridge.env,
      timerControl,
      spawnProcess,
    })
  try {
    const execute = setupCommand({ parsed, controlPath, signal, sshPath, env, spawnProcess })
    try {
      links = await capture(args)
    } catch (error) {
      const reason = error && typeof error === 'object' ? Reflect.get(error, 'code') : undefined
      if (
        !setup
        || !['ssh-latch-missing', 'ssh-host-unavailable', 'ssh-restart-required'].includes(reason)
        || (existing && reason !== 'ssh-host-unavailable')
      )
        throw error
      await prepareRemote({
        reason,
        execute,
        pathProbe: PATH_PROBE,
        onPrompt,
        onStep,
        onSystemdStatus,
        signal,
        expectedHost: existing?.hostId,
        loopbackPort: existing?.loopbackPort,
        ...setup,
      })
      const reuse = [
        ...sshBaseFlags(parsed.port, { controlPath }),
        '-o',
        'ProxyCommand=/usr/bin/false',
        '--',
        parsed.destination,
        args.at(-1),
      ]
      links = await capture(reuse)
    }
    if (existing?.loopbackPort && existing.requireIdentity && (links.tunnel !== 'ready' || Number(links.primary) !== existing.loopbackPort))
      throw fail('ssh-port-changed')
    if (existing?.mode === 'update' && setup) {
      update = await installLinuxHost({
        execute,
        pathProbe: PATH_PROBE,
        onPrompt,
        onStep,
        onSystemdStatus,
        signal,
        expectedHost: existing.hostId,
        ...setup,
      })
    } else if (existing?.mode === 'systemd') {
      await configureLinuxSystemd({
        execute,
        expectedHost: existing.hostId,
        pathProbe: PATH_PROBE,
        onSystemdStatus,
      })
    }
  } catch (error) {
    signal?.removeEventListener('abort', onAbort)
    await bridge.stop()
    await closeControlMaster()
    if (cancelledByPrompt && !(error && typeof error === 'object' && 'code' in error && error.code === 'add-cancelled')) {
      throw new SshError('add-cancelled', '已取消添加', 499)
    }
    throw error
  }
  signal?.removeEventListener('abort', onAbort)
  await bridge.stop()

  let managedKeyInstalled = false
  let independentLogin = !neededLogin
  if (requestedKeyBootstrap && canBootstrapKey && managedSsh && !signal?.aborted) {
    onStep('key')
    try {
      const managed = await ensureManagedSshKey({
        directory: managedSsh.directory,
        safeStorage: managedSsh.safeStorage,
        sshPath,
        env,
        spawnProcess,
      })
      await installSshAuthorizedKey({
        target: parsed.display,
        publicKey: managed.publicKey,
        controlPath,
        signal,
        sshPath,
        env,
        spawnProcess,
      })
      managedKeyInstalled = true
      // An SSH service can require MFA even after accepting a key. Verify without the
      // temporary master. Never answer a password or OTP with the key's passphrase.
      const unlock = await createAskpassBridge(async raw =>
        /enter passphrase for key/iu.test(raw) && raw.includes(managed.identityFile) ? managed.passphraseProvider() : null,
      )
      try {
        const check = await runSshCapture({
          args: [
            ...sshBaseFlags(parsed.port, { interactive: true, controlPath: 'none', identityFile: managed.identityFile }),
            '--',
            parsed.destination,
            'echo latch-ready',
          ],
          signal,
          sshPath,
          timeoutMs: 10000,
          env,
          envExtra: unlock.env,
          spawnProcess,
        })
        independentLogin = check === 'latch-ready'
      } finally {
        await unlock.stop()
      }
    } catch {
      independentLogin = false
    }
  }

  return {
    ...(existing
      ? { primary: 'ready', ...(links?.tunnel === 'ready' && /^\d{1,5}$/u.test(links.primary) ? { port: Number(links.primary) } : {}) }
      : links),
    ...(managedKeyInstalled ? { managedKeyInstalled: true } : {}),
    ...(update ? { update } : {}),
    ...(systemdStatus ? { systemdStatus } : {}),
    ...(!independentLogin ? { temporaryAuth: requestedKeyBootstrap ? 'key-unverified' : 'temporary' } : {}),
    controlPath,
    closeControlMaster,
  }
}

/**
 * @param {string} target
 * @param {string} socketPath
 * @param {number} remotePort
 * @param {{ identityFile?: string, interactive?: boolean }} [options]
 */
function tunnelArguments(target, socketPath, remotePort, { identityFile = undefined, interactive = false } = {}) {
  const parsed = parseSshTarget(target)
  if (!parsed) throw new TypeError('invalid ssh target')
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new TypeError('invalid remote port')
  return [
    '-N',
    '-T',
    '-o',
    interactive ? 'BatchMode=no' : 'BatchMode=yes',
    ...(interactive ? ['-o', 'NumberOfPasswordPrompts=1'] : []),
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'ControlMaster=no',
    '-o',
    'ControlPath=none',
    ...(identityFile ? ['-i', identityFile] : []),
    // OpenSSH ClearAllForwardings=yes also drops command-line `-L`, which would prevent the tunnel socket from binding.
    '-o',
    'ClearAllForwardings=no',
    '-o',
    'StreamLocalBindMask=0177',
    '-o',
    'StreamLocalBindUnlink=yes',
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
    '-L',
    `${socketPath}:127.0.0.1:${remotePort}`,
    '--',
    parsed.destination,
  ]
}

/**
 * A managed, persistent SSH tunnel that forwards a private 0600 local Unix domain socket (inside a 0700 directory) to
 * `127.0.0.1:<remotePort>` on `target`. No local TCP port is opened on this Mac; every pooled HTTP keep-alive request
 * and SSE stream multiplexes inside OpenSSH over a single SSH connection, reconnecting automatically on demand if dropped.
 * When `managedSsh` is provided (`managedKey: true`), it unlocks Latch's `safeStorage`-encrypted Ed25519 key on demand.
 * @param {{ target: string, remotePort: number, controlPath?: string | (()=>string | undefined), identityFile?: string, passphraseProvider?: () => string, managedSsh?: { directory: string, safeStorage: any }, sshPath?: string, env?: NodeJS.ProcessEnv, spawnProcess?: typeof spawn, readyTimeoutMs?: number }} options
 */
function createSshTunnel({
  target,
  remotePort,
  controlPath,
  identityFile,
  passphraseProvider,
  managedSsh,
  sshPath = settings.sshPath,
  env = process.env,
  spawnProcess = spawn,
  readyTimeoutMs = TUNNEL_READY_MS,
}) {
  const parsed = parseSshTarget(target)
  if (!parsed) throw new TypeError('invalid ssh target')
  const targetDisplay = parsed.display
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) throw new TypeError('invalid remote port')
  let closed = false
  let activeChild
  let activeMaster
  let activeDir
  let activeSocket
  let connecting

  async function cleanupCurrent() {
    const child = activeChild
    const dir = activeDir
    const shared = activeMaster
    activeMaster = undefined
    activeChild = undefined
    activeDir = undefined
    activeSocket = undefined
    if (child) {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
    if (shared) await shared.cancel()
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }

  async function onMaster(path, signal) {
    if (!(await lstat(path).catch(() => undefined))?.isSocket()) throw fail('ssh-unreachable')
    const dir = await mkdtemp('/tmp/latch-ssh-')
    const socket = join(dir, 't.sock')
    const options = { sshPath, env, spawnProcess, forward: `${socket}:127.0.0.1:${remotePort}` }
    const cancel = () => masterOperation(parsed, path, 'cancel', options)
    try {
      const ok = await masterOperation(parsed, path, 'forward', { ...options, signal, timeoutMs: readyTimeoutMs })
      const info = ok && (await lstat(socket).catch(() => undefined))
      // Closing the tunnel aborts the start too: say that the tunnel is gone, not that somebody cancelled adding.
      if (closed) throw fail('ssh-unreachable')
      if (signal?.aborted) throw new SshError('add-cancelled', '已取消添加', 499)
      if (!info?.isSocket() || info.mode & 0o077) throw fail('ssh-forward-failed')
      activeMaster = { path, cancel }
      activeSocket = socket
      activeDir = dir
      return socket
    } catch (error) {
      await cancel()
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  async function startOnce(signal) {
    if (closed) throw fail('ssh-unreachable')
    if (signal?.aborted) throw new SshError('add-cancelled', '已取消添加', 499)
    const shared = typeof controlPath === 'function' ? controlPath() : controlPath
    if (shared) return onMaster(shared, signal)
    let effectiveIdentity = identityFile
    let effectivePassphrase = passphraseProvider
    if (!effectiveIdentity && managedSsh) {
      const loaded = await managedSshCredentials(managedSsh)
      if (loaded) {
        effectiveIdentity = loaded.identityFile
        effectivePassphrase = loaded.passphraseProvider
      }
    }
    const dir = await mkdtemp('/tmp/latch-ssh-')
    await chmod(dir, 0o700)
    const socketPath = join(dir, 't.sock')
    const bridge =
      effectiveIdentity && typeof effectivePassphrase === 'function'
        ? await createAskpassBridge(async rawPrompt =>
            /enter passphrase for key/iu.test(String(rawPrompt ?? '')) ? effectivePassphrase() : null,
          )
        : undefined
    const args = tunnelArguments(targetDisplay, socketPath, remotePort, {
      identityFile: effectiveIdentity,
      interactive: Boolean(bridge),
    })
    let child
    try {
      child = spawnProcess(sshPath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: sshEnvironment(env, bridge?.env),
        windowsHide: true,
      })
    } catch {
      await bridge?.stop()
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw fail('ssh-unreachable')
    }
    let errors = ''
    let exited = false
    let exitCode = null
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      if (errors.length < ERROR_LIMIT) errors += chunk.slice(0, ERROR_LIMIT - errors.length)
    })
    child.once('error', () => {
      exited = true
    })
    child.once('close', code => {
      exited = true
      exitCode = code
      if (activeChild === child) {
        activeChild = undefined
        activeSocket = undefined
        const staleDir = activeDir
        activeDir = undefined
        if (staleDir) void rm(staleDir, { recursive: true, force: true }).catch(() => {})
      }
    })

    const deadline = Date.now() + readyTimeoutMs
    try {
      while (!exited) {
        if (closed) throw fail('ssh-unreachable')
        if (signal?.aborted) throw new SshError('add-cancelled', '已取消添加', 499)
        const info = await lstat(socketPath).catch(() => undefined)
        if (info?.isSocket()) {
          await bridge?.stop()
          // A start whose last waiter left during these awaits must not publish: a newer start may already own the slot.
          if (closed) throw fail('ssh-unreachable')
          if (signal?.aborted) throw new SshError('add-cancelled', '已取消添加', 499)
          activeChild = child
          activeDir = dir
          activeSocket = socketPath
          return socketPath
        }
        if (Date.now() >= deadline) throw new SshError('ssh-timeout', FAILURES['ssh-timeout'], 504)
        await new Promise(done => setTimeout(done, TUNNEL_POLL_MS))
      }
      throw fail(exitCode === 255 ? sshFailure(errors) : 'ssh-unreachable')
    } catch (error) {
      await bridge?.stop()
      try {
        child.kill('SIGKILL')
      } catch {}
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  return {
    target: parsed.display,
    remotePort,
    async connect(signal) {
      if (closed) throw fail('ssh-unreachable')
      if (activeSocket && (activeChild || activeMaster)) {
        const shared = activeMaster
        const socket = activeSocket
        const info = await lstat(activeSocket).catch(() => undefined)
        const live = !shared || (await lstat(shared.path).catch(() => undefined))?.isSocket()
        if (!closed && live && info?.isSocket() && activeSocket === socket) return socket
      }
      if (signal?.aborted) throw new SshError('add-cancelled', '已取消添加', 499)
      // One start serves every caller that arrives while it runs. It belongs to none of them: a caller that gives up
      // (a page request that was cancelled, a short timeout) leaves alone, and the start is stopped only once nobody
      // waits for it. Tied to the first caller's signal, one cancelled request failed every other waiter with it.
      if (!connecting) {
        const abort = new AbortController()
        const start = {
          waiters: 0,
          abort,
          promise: (async () => {
            await cleanupCurrent()
            return startOnce(abort.signal)
          })().finally(() => {
            if (connecting === start) connecting = undefined
          }),
        }
        // Every waiter may have left by the time it settles.
        start.promise.catch(() => {})
        connecting = start
      }
      const start = connecting
      start.waiters += 1
      let waiting = true
      const leave = () => {
        if (!waiting) return
        waiting = false
        start.waiters -= 1
        if (start.waiters > 0 || connecting !== start) return
        // Whoever asks next gets a start of its own, not this one's cancellation.
        connecting = undefined
        start.abort.abort()
      }
      if (!signal) return start.promise.finally(() => (waiting = false))
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          leave()
          reject(new SshError('add-cancelled', '已取消添加', 499))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        start.promise.then(resolve, reject).finally(() => {
          waiting = false
          signal.removeEventListener('abort', onAbort)
        })
      })
    },
    isOpen: () => Boolean((activeChild || activeMaster) && activeSocket && !closed),
    close() {
      closed = true
      // A start under way is told at once: one that waits on the master's forward listens to its signal alone.
      connecting?.abort.abort()
      void cleanupCurrent()
    },
  }
}

module.exports = {
  AUTHORIZED_KEY_COMMAND,
  INVITE_SCOPES,
  OUTPUT_LIMIT,
  PATH_PROBE,
  REMOTE_COMMAND,
  REMOTE_SCRIPT,
  buildSshInviteCommand,
  classifySshPrompt,
  createAskpassBridge,
  createSshTunnel,
  ensureManagedSshKey,
  fetchInvitation,
  fetchSshInvitations,
  installSshAuthorizedKey,
  looksLikeCodeHost,
  managedSshCredentials,
  parseSshTarget,
  readSshAliases,
  readSshHosts,
  resolveAlias,
  resolveArguments,
  settings,
  sshArguments,
  sshEnvironment,
  sshTargetArguments,
  tunnelArguments,
  validAlias,
  validSshTarget,
}
