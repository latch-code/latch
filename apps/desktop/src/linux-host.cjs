'use strict'
// Desktop installs the exact same npm tarball as a manual install, over the already authenticated
// SSH connection. Nothing is downloaded or written on the other computer before a real confirmation.
const { createHash, randomUUID } = require('node:crypto')
const { createReadStream, createWriteStream } = require('node:fs')
const { lstat, mkdir, readFile, rename, rm } = require('node:fs/promises')
const { get } = require('node:https')
const { join, resolve } = require('node:path')
const { Readable, Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { compareVersions, parseVersion } = require('./updater.cjs')

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/u
const DIGEST = /^[0-9a-f]{64}$/u
const LIMIT = 96 * 1024 * 1024
const DEFAULT_DIRECTORY = resolve(__dirname, '../../../dist/npm')
const DEFAULT_NODE_BASE_URL = 'https://nodejs.org/dist'
// Same pin as .node-version. https://nodejs.org/dist/v24.22.1/SHASUMS256.txt, verified 2026-12-21.
const RUNTIME = '24.22.1'
const ARCHIVES = {
  arm64: '33c37be234ba8bee041961047b19160f4d7d0f164e8e246f78bdd10feff148b3',
  x64: 'eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c',
}

const messages = {
  'ssh-unsupported': '自动安装支持 x64 和 arm64 Linux。请检查 tar、gzip、sha256sum 和用户目录权限。',
  'ssh-package': '缺少可验证的 Linux 安装包。请更新桌面端或手动安装 Latch。',
  'ssh-runtime': '未能下载或验证 Linux 版 Node.js。请检查这台 Mac 的网络或代理设置，或先在远端安装受支持的 Node.js。',
  'ssh-install-conflict': '已有其他 latch 命令或安装目录，未覆盖。请在远端检查现有安装。',
  'ssh-install-failed': '安装未完成。请检查远端用户目录的可用空间和执行权限后重试。',
  'ssh-integrity': '传输的安装包未通过完整性检查。未启用该版本，请重试。',
  'ssh-host-unavailable': '远端 Host 未能启动，请检查端口、目录权限及远端的 host.log。',
  'ssh-host-busy': '远端仍有会话、审批或终端。请在空闲后更新。',
  'ssh-newer-version': '远端版本较新或无法安全比较，已保留。请先更新这台 Mac 的 Latch。',
  'ssh-runtime-incompatible': '远端 Node.js 版本不兼容，请升级后重新连接。',
  'ssh-runtime-missing': '远端未找到可用的 Node.js 运行时，无法执行或启用后台常驻。请检查远端 Node.js 环境或重新安装。',
  'wrong-host': 'SSH 目标与配对记录不一致，未更改远端。',
  'add-cancelled': '已取消连接',
}
function failure(code) {
  return Object.assign(new Error(messages[code]), { code, status: code === 'add-cancelled' ? 499 : 502 })
}

const NODE_FLOORS = [
  [22, 23, 4],
  [24, 22, 1],
  [26, 12, 1],
]
const LAST_PINNED_MAJOR = Math.max(...NODE_FLOORS.map(([major]) => major))

function compatibleNode(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) return false
  const [major, minor, patch] = version.split('.').map(Number)
  if (major > LAST_PINNED_MAJOR) return true
  const floor = NODE_FLOORS.find(([m]) => m === major)
  return Boolean(floor && (minor > floor[1] || (minor === floor[1] && patch >= floor[2])))
}

async function checkedFile(path, hash, expected) {
  const stat = await lstat(path)
  if (!stat.isFile() || !stat.size || stat.size > LIMIT || (expected !== undefined && stat.size !== expected))
    throw failure('ssh-integrity')
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  if (digest.digest('hex') !== hash) throw failure('ssh-integrity')
  return { path, bytes: stat.size, sha256: hash }
}

async function linuxPackage(directory = DEFAULT_DIRECTORY) {
  try {
    const meta = join(directory, 'linux.json')
    if ((await lstat(meta)).size > 2048) throw failure('ssh-package')
    const { name, filename, bytes, sha256, version, uiMode } = JSON.parse(await readFile(meta, 'utf8'))
    if (
      name !== '@latch-code/cli'
      || typeof version !== 'string'
      || !VERSION.test(version)
      || filename !== `latch-code-cli-${version}.tgz`
      || !Number.isSafeInteger(bytes)
      || !DIGEST.test(sha256)
    )
      throw failure('ssh-package')
    const normalizedUiMode = uiMode === 'headless' ? 'headless' : 'bundled'
    return { version, uiMode: normalizedUiMode, ...(await checkedFile(join(directory, filename), sha256, bytes)) }
  } catch {
    throw failure('ssh-package')
  }
}

/** Validates an optional HTTPS mirror override (`LATCH_NODE_MIRROR`); SHA-256 verification stays pinned to official Node. */
function runtimeBaseUrl(env = process.env) {
  const raw = typeof env?.LATCH_NODE_MIRROR === 'string' ? env.LATCH_NODE_MIRROR.trim() : ''
  if (!raw) return DEFAULT_NODE_BASE_URL
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) return DEFAULT_NODE_BASE_URL
    return parsed.href.replace(/\/+$/u, '')
  } catch {
    return DEFAULT_NODE_BASE_URL
  }
}

let isolatedDownloadSession

/**
 * Uses a dedicated, non-persistent, main-process-only Electron session (`latch-main-runtime-fetch`) so macOS system
 * proxies and PAC scripts work without being blocked by `defaultSession`'s renderer lockdown (`ERR_BLOCKED_BY_CLIENT`).
 * This session is never attached to any WebContents.
 */
function defaultRuntimeFetch(electronOverride) {
  try {
    const electron = electronOverride ?? require('electron')
    if (electron && typeof electron !== 'string' && typeof electron.session?.fromPartition === 'function') {
      const targetSession = electronOverride
        ? electron.session.fromPartition('latch-main-runtime-fetch', { cache: false })
        : (isolatedDownloadSession ??= electron.session.fromPartition('latch-main-runtime-fetch', { cache: false }))
      if (typeof targetSession?.fetch === 'function') {
        return (url, init) => targetSession.fetch(url, init)
      }
    }
  } catch {
    /* Running outside Electron (tests or CLI). */
  }
  return undefined
}

async function fetchRuntime(url, destination, signal, fetchImpl = defaultRuntimeFetch()) {
  if (typeof url !== 'string' || !url.startsWith('https://')) throw failure('ssh-runtime')
  let stream
  if (typeof fetchImpl === 'function') {
    const response = await fetchImpl(url, { signal, redirect: 'follow' })
    const length = Number(response.headers.get('content-length') ?? '0')
    if (
      !response.ok
      || !response.body
      || (typeof response.url === 'string' && response.url && !response.url.startsWith('https://'))
      || (Number.isFinite(length) && length > LIMIT)
    ) {
      await response.body?.cancel?.().catch(() => {})
      throw failure('ssh-runtime')
    }
    stream = Readable.fromWeb(/** @type {any} */ (response.body))
  } else {
    const response = await new Promise((resolveResponse, reject) => {
      get(url, { signal }, resolveResponse).once('error', reject)
    })
    if (response.statusCode !== 200 || Number(response.headers['content-length']) > LIMIT) {
      response.destroy()
      throw failure('ssh-runtime')
    }
    stream = response
  }
  let bytes = 0
  await pipeline(
    stream,
    new Transform({
      transform(chunk, _encoding, callback) {
        bytes += chunk.length
        if (bytes > LIMIT) callback(failure('ssh-runtime'))
        else callback(null, chunk)
      },
    }),
    createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
    { signal },
  )
}

/**
 * @param {string} arch
 * @param {string} cache
 * @param {AbortSignal | undefined} signal
 * @param {{ fetch?: ((url: string, init?: any) => Promise<any>) | undefined, env?: NodeJS.ProcessEnv }} [options]
 */
async function ensureRuntime(arch, cache, signal, { fetch: fetchImpl = undefined, env = process.env } = {}) {
  if (arch !== 'x64' && arch !== 'arm64') throw failure('ssh-unsupported')
  const file = `node-v${RUNTIME}-linux-${arch}.tar.gz`
  const path = join(cache, file)
  const temporary = join(cache, `.${randomUUID()}.download`)
  try {
    const sha256 = ARCHIVES[arch]
    const cached = await checkedFile(path, sha256).catch(() => undefined)
    if (cached) return cached
    await mkdir(cache, { recursive: true, mode: 0o700 })
    const timeout = AbortSignal.timeout(300000)
    const url = `${runtimeBaseUrl(env)}/v${RUNTIME}/${file}`
    await fetchRuntime(url, temporary, signal ? AbortSignal.any([signal, timeout]) : timeout, fetchImpl)
    const checked = await checkedFile(temporary, sha256)
    await rename(temporary, path)
    return { ...checked, path }
  } catch {
    throw failure(signal?.aborted ? 'add-cancelled' : 'ssh-runtime')
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

const PROBE = [
  'os=$(uname -s 2>/dev/null || true)',
  'if [ "$os" = Darwin ]; then echo latch-darwin; exit 0; fi',
  'test "$os" = Linux || exit 30',
  'case "$(uname -m)" in x86_64|amd64) a=x64 ;; aarch64|arm64) a=arm64 ;; *) exit 30 ;; esac',
  'for c in tar gzip sha256sum mktemp readlink; do command -v "$c" >/dev/null 2>&1 || exit 30; done',
  'test -n "$HOME" && test -w "$HOME" || exit 30',
  'v=$(node --disable-sigusr1 -p process.versions.node </dev/null 2>/dev/null) || v=none',
  'if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then sd=1; else sd=0; fi',
  'echo "latch-linux $a $v $sd"',
].join('; ')

function command(body) {
  if (body.includes("'")) throw failure('ssh-install-failed')
  return `sh -c '${body}'`
}

/**
 * Checks whether the verified Node.js tarball is already cached on the remote host (skipping the ~45 MB transfer on
 * retries or reinstalls).
 */
function runtimeCacheCheckCommand(arch, sha256) {
  if ((arch !== 'x64' && arch !== 'arm64') || !DIGEST.test(sha256)) throw failure('ssh-package')
  const archive = `node-v${RUNTIME}-linux-${arch}.tar.gz`
  return command(
    [
      'set -eu',
      'umask 077',
      'base="$HOME/.local/share/latch/ssh"',
      `f="$base/.runtime-cache/${archive}"`,
      'test -f "$f" && test ! -L "$f" || exit 1',
      `echo "${sha256}  $f" | sha256sum -c - >/dev/null 2>&1 || exit 1`,
      'echo cached',
    ].join('; '),
  )
}

/**
 * Uploads the Node.js tarball alone over stdin via plain `cat` (zero BusyBox `head -c` pipe overread issues) and
 * verifies its SHA-256 before moving it atomically into `$base/.runtime-cache/`.
 */
function runtimeUploadCommand(arch, sha256) {
  if ((arch !== 'x64' && arch !== 'arm64') || !DIGEST.test(sha256)) throw failure('ssh-package')
  const archive = `node-v${RUNTIME}-linux-${arch}.tar.gz`
  return command(
    [
      'set -eu',
      'umask 077',
      'base="$HOME/.local/share/latch/ssh"',
      'test ! -L "$base" || exit 31',
      'mkdir -p "$base/.runtime-cache"',
      'tmp=$(mktemp "$base/.runtime-cache/.dl.XXXXXXXX")',
      'clean() { rm -f "$tmp"; }',
      'trap clean EXIT',
      'trap "exit 129" HUP INT TERM PIPE',
      'cat >"$tmp"',
      `echo "${sha256}  $tmp" | sha256sum -c - >/dev/null || exit 32`,
      `mv -f "$tmp" "$base/.runtime-cache/${archive}"`,
      'echo runtime-ready',
    ].join('; '),
  )
}

const SYSTEMD_STATUSES = new Set(['enabled', 'enabled-no-linger', 'skipped-external', 'unavailable', 'failed'])

// Run the exact candidate used by the launcher. An unrelated login-shell Node may be older or absent.
const RESOLVE_INSTALLED_NODE = [
  'unset NODE_OPTIONS NODE_PATH',
  'nd=""; saved=""',
  'if [ -x "$base/runtime/bin/node" ]; then nd="$base/runtime/bin";'
    + 'elif [ -f "$base/.latch-node-bin" ] && [ ! -L "$base/.latch-node-bin" ]; then'
    + '  IFS= read -r saved < "$base/.latch-node-bin" || saved="";'
    + '  case "$saved" in /*) if [ -x "$saved/node" ]; then nd="$saved"; fi ;; esac;'
    + 'fi',
  'if [ -z "$nd" ]; then nb=$(command -v node 2>/dev/null || true); case "$nb" in /*) nd=$(dirname -- "$nb") ;; *) exit 37 ;; esac; fi',
  'case "$nd" in *:*) exit 37 ;; esac',
  `"$nd/node" --disable-sigusr1 -e "const [m,n,p]=process.versions.node.split(String.fromCharCode(46)).map(Number); const floor=${JSON.stringify(NODE_FLOORS)}.find(v=>v[0]===m); if(m<=${LAST_PINNED_MAJOR} && (!floor || n<floor[1] || (n===floor[1] && p<floor[2]))) process.exit(38)" </dev/null >/dev/null 2>&1 || { case $? in 9|38) exit 38 ;; *) exit 37 ;; esac; }`,
  'PATH="$nd:$PATH"; export PATH',
].join('; ')

// A failed optional step must not turn a ready Host into a failed installation.
const SYSTEMD_PERSIST = [
  'if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then',
  '  echo latch-systemd:unavailable;',
  'else',
  '  unit="$HOME/.config/systemd/user/latch-host.service";',
  '  loaded=$(systemctl --user show -p FragmentPath --value latch-host.service 2>/dev/null || true);',
  '  if [ -L "$unit" ] || { [ -n "$loaded" ] && [ "$loaded" != "$unit" ]; } || { [ -e "$unit" ] && { [ ! -f "$unit" ] || ! grep -q "^# Managed-By: latch-ssh$" "$unit"; }; }; then',
  '    echo latch-systemd:skipped-external;',
  '  elif (',
  '    current="$HOME/.local/share/latch/ssh/current";',
  '    node_env="";',
  '    if [ ! -x "$current/runtime/bin/node" ]; then',
  '      if [ -z "${nd:-}" ]; then IFS= read -r nd < "$current/.latch-node-bin" || exit 1; fi;',
  '      case "$nd" in ""|*[!A-Za-z0-9/._@+-]*) ;; *) node_env="Environment=PATH=$nd:/usr/local/bin:/usr/bin:/bin" ;; esac;',
  '      if [ "$nd" != "${saved-$nd}" ] || [ ! -f "$current/.latch-node-bin" ]; then',
  '        tmp=$(mktemp "$current/.node.XXXXXXXX") || exit 1;',
  '        printf "%s\\n" "$nd" > "$tmp" && mv -f "$tmp" "$current/.latch-node-bin" || { rm -f "$tmp"; exit 1; };',
  '      fi;',
  '    fi;',
  '    mkdir -p "$HOME/.config/systemd/user" || exit 1;',
  '    tmp=$(mktemp "$unit.XXXXXXXX") || exit 1;',
  '    { printf "%s\\n" "# Managed-By: latch-ssh" "[Unit]" "Description=Latch Headless Host Server" "After=network-online.target" "" "[Service]" "Type=simple" || exit 1; if [ -n "$node_env" ]; then printf "%s\\n" "$node_env" || exit 1; fi; printf "%s\\n" "ExecStart=%h/.local/share/latch/ssh/current/bin/latch host start --foreground" "Restart=on-failure" "RestartSec=3" "" "[Install]" "WantedBy=default.target"; } > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$unit" || { rm -f "$tmp"; exit 1; };',
  '    systemctl --user daemon-reload && systemctl --user enable latch-host.service;',
  '  ) >/dev/null 2>&1; then',
  '    if command -v loginctl >/dev/null 2>&1 && loginctl enable-linger "$(id -un)" >/dev/null 2>&1; then',
  '      echo latch-systemd:enabled;',
  '    else',
  '      echo latch-systemd:enabled-no-linger;',
  '    fi;',
  '  else',
  '    echo latch-systemd:failed;',
  '  fi;',
  'fi',
].join(' ')

function parseInstallOutput(output) {
  const lines = String(output ?? '')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
  const ready = lines.at(-1) === 'latch-ready'
  let systemdStatus
  for (const line of lines) {
    if (line.startsWith('latch-systemd:')) {
      const value = line.slice('latch-systemd:'.length)
      if (SYSTEMD_STATUSES.has(value)) systemdStatus = value
    }
  }
  return { ready, ...(systemdStatus ? { systemdStatus } : {}) }
}

/** Removes stale `release.*` directories while retaining both `current` and the immediately preceding `previous` release for rollback. */
const GC_OLD_RELEASES = [
  'keep=$(readlink -f "$base/current" 2>/dev/null || true);',
  'prev=$(readlink -f "$base/previous" 2>/dev/null || true);',
  'for old in "$base"/release.*; do',
  '  [ -e "$old" ] || continue;',
  '  resolved=$(readlink -f "$old" 2>/dev/null || true);',
  '  [ "$resolved" = "$keep" ] && continue;',
  '  [ -n "$prev" ] && [ "$resolved" = "$prev" ] && continue;',
  '  rm -rf "$old" 2>/dev/null || true;',
  'done',
].join(' ')

function installCommand(pkg, runtime, expectedHost, pathProbe, arch, reuseRuntime, previousDigest, { configureSystemd = false } = {}) {
  if (
    !DIGEST.test(pkg.sha256)
    || !Number.isSafeInteger(pkg.bytes)
    || pkg.bytes < 1
    || pkg.bytes > LIMIT
    || (runtime && !DIGEST.test(runtime.sha256))
    || (expectedHost !== undefined && (!/^[a-z2-7]{52}$/u.test(expectedHost) || !DIGEST.test(previousDigest)))
  )
    throw failure('ssh-package')
  const upgrade = expectedHost !== undefined
  const runtimeArchive = `node-v${RUNTIME}-linux-${arch}.tar.gz`
  return command(
    [
      pathProbe,
      'set -eu',
      'umask 077',
      'base="$HOME/.local/share/latch/ssh"',
      'unset nd saved',
      'bin="$HOME/.local/bin/latch"',
      'link="$base/current/bin/latch"',
      'test ! -L "$base" || exit 31',
      ...(upgrade
        ? [
            'test "$(readlink "$bin")" = "$link" && test -f "$base/current/.latch-package" || exit 31',
            `IFS= read -r stamp < "$base/current/.latch-package" || exit 31`,
            `test "$stamp" = "${previousDigest}" || exit 31`,
            `"$bin" status --json --expect-host=${expectedHost} </dev/null >/dev/null 2>&1 || exit 35`,
          ]
        : [
            // Allow safe recovery if a previous Latch SSH install failed after linking; never clobber third-party installs.
            'if [ -e "$bin" ] || [ -L "$bin" ] || [ -e "$base/current" ] || [ -L "$base/current" ]; then test "$(readlink "$bin" 2>/dev/null || true)" = "$link" && test -L "$base/current" && test -f "$base/current/.latch-package" || exit 31; fi',
          ]),
      'mkdir -p "$base" "$HOME/.local/bin"',
      'd=$(mktemp -d "$base/.install.XXXXXXXX")',
      'clean() { rm -rf "$d"; }',
      'trap clean EXIT',
      'trap "exit 129" HUP INT TERM PIPE',
      'mkdir "$d/package"',
      'cat >"$d/latch.tgz"',
      `echo "${pkg.sha256}  $d/latch.tgz" | sha256sum -c - >/dev/null || exit 32`,
      'tar -xzf "$d/latch.tgz" --no-same-owner --strip-components=1 -C "$d/package" || exit 33',
      ...(runtime
        ? [
            `rt="$base/.runtime-cache/${runtimeArchive}"`,
            `echo "${runtime.sha256}  $rt" | sha256sum -c - >/dev/null || exit 32`,
            'mkdir "$d/package/runtime"',
            `tar -xzf "$rt" --no-same-owner --strip-components=1 -C "$d/package/runtime" node-v${RUNTIME}-linux-${arch}/bin/node node-v${RUNTIME}-linux-${arch}/bin/npm node-v${RUNTIME}-linux-${arch}/bin/npx node-v${RUNTIME}-linux-${arch}/lib/node_modules/npm node-v${RUNTIME}-linux-${arch}/LICENSE || exit 33`,
          ]
        : reuseRuntime
          ? ['cp -al "$base/current/runtime" "$d/package/runtime" || cp -a "$base/current/runtime" "$d/package/runtime" || exit 33']
          : [
              // Record the discovered Node bin directory (e.g. nvm/fnm/volta) so non-login shells & systemd --user can execute bin/latch.
              'node_bin=$(command -v node 2>/dev/null || true); test -n "$node_bin" && test -x "$node_bin" || exit 37; printf "%s\\n" "$(dirname -- "$node_bin")" > "$d/package/.latch-node-bin"',
            ]),
      'chmod 700 "$d/package/bin/latch" "$d/package/dist/native/"latch-native-tls-*64',
      '"$d/package/bin/latch" --version </dev/null >/dev/null 2>&1 || exit 33',
      `echo "${pkg.sha256}" > "$d/package/.latch-package"`,
      'v=$(mktemp -d "$base/release.XXXXXXXX")',
      'rmdir "$v" && mv "$d/package" "$v"',
      ...(upgrade
        ? [
            'prev_target=$(readlink -f "$base/current" 2>/dev/null || true)',
            'ln -sfn "$v" "$base/current"',
            `reply=$("$bin" host restart --json --expect-host=${expectedHost} </dev/null 2>/dev/null) || { if [ -n "$prev_target" ]; then ln -sfn "$prev_target" "$base/current"; fi; "$bin" host start --daemon --json </dev/null >/dev/null 2>&1 || true; rm -rf "$v"; exit 34; }`,
            'case "$reply" in *busy*) if [ -n "$prev_target" ]; then ln -sfn "$prev_target" "$base/current"; fi; rm -rf "$v"; exit 36 ;; *restarted*) : ;; *) if [ -n "$prev_target" ]; then ln -sfn "$prev_target" "$base/current"; fi; rm -rf "$v"; exit 34 ;; esac',
            'if [ -n "$prev_target" ] && [ "$prev_target" != "$v" ]; then ln -sfn "$prev_target" "$base/previous"; fi',
            ...(configureSystemd ? [SYSTEMD_PERSIST] : []),
            GC_OLD_RELEASES,
          ]
        : [
            'ln -sfn "$v" "$base/current"',
            'ln -sfn "$link" "$bin"',
            '"$bin" host start --daemon --json </dev/null >/dev/null 2>&1 || exit 34',
            ...(configureSystemd ? [SYSTEMD_PERSIST] : []),
            GC_OLD_RELEASES,
          ]),
      'echo latch-ready',
    ].join('; '),
  )
}

const INSTALL_ERRORS = {
  30: 'ssh-unsupported',
  31: 'ssh-install-conflict',
  32: 'ssh-integrity',
  33: 'ssh-install-failed',
  34: 'ssh-host-unavailable',
  35: 'wrong-host',
  36: 'ssh-host-busy',
  37: 'ssh-runtime-missing',
  38: 'ssh-runtime-incompatible',
}

/**
 * Prompts explicitly before starting or restarting a remote Latch Host daemon over SSH.
 * @param {{ execute: (command: string) => Promise<any>, pathProbe: string, onPrompt: (prompt: any) => Promise<any>, onStep: (step: string, percent?: number) => void, signal?: AbortSignal, restart: boolean, expectedHost?: string, loopbackPort?: number }} options
 */
async function startOrRestartRemoteHost({ execute, pathProbe, onPrompt, onStep, signal, restart, expectedHost, loopbackPort }) {
  if (expectedHost !== undefined && !/^[a-z2-7]{52}$/u.test(expectedHost)) throw failure('wrong-host')
  if (loopbackPort !== undefined && (!expectedHost || !Number.isInteger(loopbackPort) || loopbackPort < 1 || loopbackPort > 65535))
    throw failure('wrong-host')
  const flags = (expectedHost ? ` --expect-host=${expectedHost}` : '') + (loopbackPort ? ` --port=${loopbackPort}` : '')
  const permission = await onPrompt({ kind: restart ? 'restart-host' : 'start-host' })
  if (!permission?.accept || signal?.aborted) throw failure('add-cancelled')
  onStep('starting')
  const response = await execute(command(`${pathProbe}; exec latch host ${restart ? 'restart' : 'start --daemon'} --json${flags}`))
  if (response.code !== 0) throw failure('ssh-host-unavailable')
  let status
  try {
    status = JSON.parse(response.output).status
  } catch {}
  if (status === 'busy') throw failure('ssh-host-busy')
  if (!['started', 'already-running', 'restarted'].includes(status)) throw failure('ssh-host-unavailable')
}

/**
 * Guides setup when `latch` is missing on a remote macOS target. Retrying only re-checks read-only liveness; if `latch`
 * is found in a stopped or outdated state, starting or restarting reuses the explicit `start-host` / `restart-host`
 * confirmation flow so cancelling never starts a remote daemon.
 * @param {{ execute: (command: string, files?: any[], progress?: (percent: number) => void) => Promise<any>, pathProbe: string, onPrompt: (prompt: any) => Promise<any>, onStep?: (step: string, percent?: number) => void, signal?: AbortSignal }} options
 */
async function guideMacosLatch({ execute, pathProbe, onPrompt, onStep = (_step, _percent) => {}, signal }) {
  let retry = false
  for (;;) {
    const permission = await onPrompt({ kind: 'macos-install', ...(retry ? { retry: true } : {}) })
    if (!permission?.accept || signal?.aborted) throw failure('add-cancelled')
    const check = await execute(
      command(
        [
          ...(pathProbe ? [pathProbe] : []),
          'command -v latch >/dev/null 2>&1 || exit 3',
          'state=$(latch status --json </dev/null 2>/dev/null) || { case $? in 126|127) exit 37 ;; 9) exit 38 ;; *) exit 7 ;; esac; }',
          'if echo "$state" | grep -q status.:.running; then if echo "$state" | grep -q needsRestart.:true; then echo needs-restart; else echo running; fi; else echo stopped; fi',
        ].join('; '),
      ),
    )
    if (check.code === 3) {
      retry = true
      continue
    }
    if (check.code === 37) throw failure('ssh-runtime-missing')
    if (check.code === 38) throw failure('ssh-runtime-incompatible')
    if (check.code !== 0) throw failure('ssh-host-unavailable')
    if (check.output === 'running') return 'ready'
    await startOrRestartRemoteHost({
      execute,
      pathProbe,
      onPrompt,
      onStep,
      signal,
      restart: check.output === 'needs-restart',
    })
    return 'ready'
  }
}

/**
 * @typedef {{execute:(command:string,files?:any[],progress?:(percent:number)=>void)=>Promise<any>, onPrompt:(prompt:any)=>Promise<any>, onStep:(step:string,percent?:number)=>void, onSystemdStatus?:(status:string)=>void, pathProbe:string,cache:string,directory?:string,signal?:AbortSignal,expectedHost?:string,allowMacosGuide?:boolean,fetch?:(url:string,init?:any)=>Promise<any>,env?:NodeJS.ProcessEnv}} InstallOptions
 * @param {InstallOptions} options
 */
async function installLinuxHost({
  execute,
  onPrompt,
  onStep = () => {},
  onSystemdStatus,
  pathProbe,
  cache,
  directory,
  signal,
  expectedHost,
  allowMacosGuide = false,
  fetch: fetchImpl,
  env = process.env,
}) {
  const probe = await execute(command(`${pathProbe}; ${PROBE}`))
  if (allowMacosGuide && !expectedHost && probe.code === 0 && probe.output === 'latch-darwin') {
    return guideMacosLatch({ execute, pathProbe, onPrompt, onStep, signal })
  }
  const match = /^latch-linux (arm64|x64) (none|[\d.]+)(?: ([01]))?$/u.exec(probe.output)
  if (probe.code !== 0 || !match) throw failure('ssh-unsupported')
  const arch = match[1]
  const systemdAvailable = match[3] === '1'
  const pkg = await linuxPackage(directory)
  let reuseRuntime = false
  let previousDigest
  let previousVersion
  let previousHasWeb = false
  if (expectedHost) {
    if (!/^[a-z2-7]{52}$/u.test(expectedHost)) throw failure('wrong-host')
    const installed = await execute(
      command(
        [
          ...(pathProbe ? [pathProbe] : []),
          'base="$HOME/.local/share/latch/ssh/current"',
          'bin="$HOME/.local/bin/latch"',
          'test "$(readlink "$bin")" = "$base/bin/latch" && test -f "$base/.latch-package" || exit 31',
          RESOLVE_INSTALLED_NODE,
          `"$bin" status --json --expect-host=${expectedHost} </dev/null >/dev/null 2>&1 || exit 35`,
          'IFS= read -r stamp < "$base/.latch-package" || exit 31',
          'v=$("$base/runtime/bin/node" --disable-sigusr1 -p process.versions.node </dev/null 2>/dev/null) || v=none',
          'test -x "$base/runtime/bin/npm" || v=none',
          'if [ -f "$base/dist/web/index.html" ]; then w=1; else w=0; fi',
          'release=$("$bin" --version </dev/null 2>/dev/null) || exit 31',
          'echo "$stamp $v $w $release"',
        ].join('; '),
      ),
    )
    if (installed.code !== 0) throw failure(INSTALL_ERRORS[installed.code] ?? 'ssh-install-conflict')
    const parts = installed.output.split(' ')
    // Support both legacy `<stamp> <v> Latch <ver>` (4 parts) and current `<stamp> <v> <w> Latch <ver>` (5 parts).
    const hasWebField = parts.length === 5 && (parts[2] === '0' || parts[2] === '1')
    const [stamp, version, name, release, extra] = hasWebField ? [parts[0], parts[1], parts[3], parts[4], undefined] : parts
    if (!DIGEST.test(stamp) || name !== 'Latch' || !VERSION.test(release) || extra !== undefined) throw failure('ssh-install-conflict')
    if (stamp === pkg.sha256) return 'current'
    if (release !== pkg.version && (!parseVersion(release) || !parseVersion(pkg.version) || compareVersions(release, pkg.version) > 0))
      throw failure('ssh-newer-version')
    previousDigest = stamp
    previousVersion = release
    previousHasWeb = hasWebField && parts[2] === '1'
    reuseRuntime = version === RUNTIME
  }
  const needsRuntime = !reuseRuntime && !compatibleNode(match[2])
  const dropsBundledWeb = Boolean(expectedHost && previousHasWeb && pkg.uiMode === 'headless')
  const permission = await onPrompt({
    kind: expectedHost ? 'update' : 'install',
    arch,
    version: pkg.version,
    ...(previousVersion ? { previousVersion } : {}),
    bytes: pkg.bytes,
    ...(needsRuntime ? { runtime: RUNTIME } : {}),
    ...(systemdAvailable ? { systemdAvailable: true } : {}),
    ...(dropsBundledWeb ? { dropsBundledWeb: true } : {}),
  })
  if (!permission?.accept || signal?.aborted) throw failure('add-cancelled')
  const configureSystemd = systemdAvailable && permission.configureSystemd === true
  let runtime
  let uploadedRuntime = false
  if (needsRuntime) {
    const cachedRemote = await execute(runtimeCacheCheckCommand(arch, ARCHIVES[arch])).catch(() => ({ code: 1, output: '' }))
    if (cachedRemote.code === 0 && cachedRemote.output === 'cached') {
      runtime = { sha256: ARCHIVES[arch], cachedRemote: true }
    } else {
      onStep('runtime')
      runtime = await ensureRuntime(arch, cache, signal, { fetch: fetchImpl, env })
      if (signal?.aborted) throw failure('add-cancelled')
      onStep('transfer', 0)
      const stage = await execute(runtimeUploadCommand(arch, runtime.sha256), [runtime], percent =>
        onStep('transfer', Math.min(60, Math.floor((percent * 60) / 100))),
      )
      if (stage.code !== 0 || stage.output !== 'runtime-ready') throw failure(INSTALL_ERRORS[stage.code] ?? 'ssh-install-failed')
      uploadedRuntime = true
    }
  }
  if (signal?.aborted) throw failure('add-cancelled')
  if (!uploadedRuntime) onStep('transfer', 0)
  const result = await execute(
    installCommand(pkg, runtime, expectedHost, pathProbe, arch, reuseRuntime, previousDigest, { configureSystemd }),
    [pkg],
    percent => {
      const mapped = uploadedRuntime ? 60 + Math.floor((percent * 40) / 100) : percent
      onStep(mapped >= 100 ? 'starting' : 'transfer', Math.min(100, mapped))
    },
  )
  const parsedOutput = parseInstallOutput(result.output)
  if (result.code !== 0 || !parsedOutput.ready) throw failure(INSTALL_ERRORS[result.code] ?? 'ssh-install-failed')
  if (configureSystemd) {
    onSystemdStatus?.(parsedOutput.systemdStatus ?? 'failed')
  }
  return 'installed'
}

/** @param {InstallOptions & {reason:string,loopbackPort?:number}} options */
async function prepareRemote({
  reason,
  execute,
  pathProbe,
  onPrompt,
  onStep,
  onSystemdStatus,
  signal,
  cache,
  directory,
  expectedHost,
  loopbackPort,
}) {
  if (reason === 'ssh-latch-missing')
    await installLinuxHost({ execute, pathProbe, onPrompt, onStep, onSystemdStatus, signal, cache, directory, allowMacosGuide: true })
  else {
    await startOrRestartRemoteHost({
      execute,
      pathProbe,
      onPrompt,
      onStep,
      signal,
      restart: reason === 'ssh-restart-required',
      expectedHost,
      loopbackPort,
    })
  }
  onStep('pairing')
}

/**
 * Runs only the `systemd --user` persistence check/setup on an already-installed, verified Linux SSH Host,
 * decoupled from package-hash upgrades so retrying persistence works even when the Host is already on the latest build.
 */
async function configureLinuxSystemd({ execute, expectedHost, pathProbe = '', onSystemdStatus }) {
  if (!/^[a-z2-7]{52}$/u.test(expectedHost)) throw failure('wrong-host')
  const result = await execute(
    command(
      [
        ...(pathProbe ? [pathProbe] : []),
        'set -eu',
        'umask 077',
        'base="$HOME/.local/share/latch/ssh/current"',
        'bin="$HOME/.local/bin/latch"',
        'test "$(readlink "$bin")" = "$base/bin/latch" && test -f "$base/.latch-package" || exit 31',
        RESOLVE_INSTALLED_NODE,
        `"$bin" status --json --expect-host=${expectedHost} </dev/null >/dev/null 2>&1 || exit 35`,
        SYSTEMD_PERSIST,
        'echo latch-ready',
      ].join('; '),
    ),
  )
  const parsedOutput = parseInstallOutput(result.output)
  if (result.code !== 0 || !parsedOutput.ready) throw failure(INSTALL_ERRORS[result.code] ?? 'ssh-install-failed')
  const status = parsedOutput.systemdStatus ?? 'failed'
  onSystemdStatus?.(status)
  return status
}

module.exports = {
  NODE_FLOORS,
  linuxPackage,
  compatibleNode,
  runtimeBaseUrl,
  defaultRuntimeFetch,
  fetchRuntime,
  installCommand,
  installLinuxHost,
  configureLinuxSystemd,
  prepareRemote,
}
