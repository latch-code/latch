'use strict'
// Desktop installs the exact same npm tarball as a manual install, over the already authenticated
// SSH connection. Nothing is downloaded or written on the other computer before a real confirmation.
const { createHash, randomUUID } = require('node:crypto')
const { createReadStream, createWriteStream } = require('node:fs')
const { lstat, mkdir, readFile, rename, rm } = require('node:fs/promises')
const { get } = require('node:https')
const { join, resolve } = require('node:path')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const { compareVersions, parseVersion } = require('./updater.cjs')

const VERSION = /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,32})?$/u
const DIGEST = /^[0-9a-f]{64}$/u
const LIMIT = 96 * 1024 * 1024
const DEFAULT_DIRECTORY = resolve(__dirname, '../../../dist/npm')
// Same pin as .node-version. https://nodejs.org/dist/v24.22.1/SHASUMS256.txt, verified 2026-12-21.
const RUNTIME = '24.22.1'
const ARCHIVES = {
  arm64: '33c37be234ba8bee041961047b19160f4d7d0f164e8e246f78bdd10feff148b3',
  x64: 'eb6728e77c576a35162c122c45ccadf224d89ff00abc8dae46cc2897c6002d7c',
}

const messages = {
  'ssh-unsupported': '自动安装支持 x64 和 arm64 Linux。请检查 tar、gzip、sha256sum 和用户目录权限。',
  'ssh-package': '缺少可验证的 Linux 安装包。请更新桌面端或手动安装 Latch。',
  'ssh-runtime': '未能下载或验证 Linux 版 Node.js。请检查这台 Mac 的网络，或先在远端安装受支持的 Node.js。',
  'ssh-install-conflict': '已有其他 latch 命令或安装目录，未覆盖。请在远端检查现有安装。',
  'ssh-install-failed': '安装未完成。请检查远端用户目录的可用空间和执行权限后重试。',
  'ssh-integrity': '传输的安装包未通过完整性检查。未启用该版本，请重试。',
  'ssh-host-unavailable': '远端 Host 未能启动，请检查端口、目录权限及远端的 host.log。',
  'ssh-host-busy': '远端仍有会话、审批或终端。请在空闲后更新。',
  'ssh-newer-version': '远端版本较新或无法安全比较，已保留。请先更新这台 Mac 的 Latch。',
  'wrong-host': 'SSH 目标与配对记录不一致，未更改远端。',
  'add-cancelled': '已取消连接',
}
function failure(code) {
  return Object.assign(new Error(messages[code]), { code, status: code === 'add-cancelled' ? 499 : 502 })
}

function compatibleNode(version) {
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/u.test(version)) return false
  const [major, minor, patch] = version.split('.').map(Number)
  return major === 22
    ? minor > 23 || (minor === 23 && patch >= 4)
    : major === 24
      ? minor > 22 || (minor === 22 && patch >= 1)
      : major > 26 || (major === 26 && (minor > 12 || (minor === 12 && patch >= 1)))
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
    const { name, filename, bytes, sha256, version } = JSON.parse(await readFile(meta, 'utf8'))
    if (
      name !== '@latch-code/cli'
      || typeof version !== 'string'
      || !VERSION.test(version)
      || filename !== `latch-code-cli-${version}.tgz`
      || !Number.isSafeInteger(bytes)
      || !DIGEST.test(sha256)
    )
      throw failure('ssh-package')
    return { version, ...(await checkedFile(join(directory, filename), sha256, bytes)) }
  } catch {
    throw failure('ssh-package')
  }
}

async function fetchRuntime(url, destination, signal) {
  const response = await new Promise((resolveResponse, reject) => {
    get(url, { signal }, resolveResponse).once('error', reject)
  })
  if (response.statusCode !== 200 || Number(response.headers['content-length']) > LIMIT) {
    response.destroy()
    throw failure('ssh-runtime')
  }
  let bytes = 0
  await pipeline(
    response,
    new Transform({
      transform(chunk, encoding, callback) {
        bytes += chunk.length
        if (bytes > LIMIT) callback(failure('ssh-runtime'))
        else callback(null, chunk)
      },
    }),
    createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
    { signal },
  )
}

async function ensureRuntime(arch, cache, signal) {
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
    await fetchRuntime(`https://nodejs.org/dist/v${RUNTIME}/${file}`, temporary, signal ? AbortSignal.any([signal, timeout]) : timeout)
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
  'test "$(uname -s)" = Linux || exit 30',
  'case "$(uname -m)" in x86_64|amd64) a=x64 ;; aarch64|arm64) a=arm64 ;; *) exit 30 ;; esac',
  'for c in tar gzip sha256sum mktemp readlink head; do command -v "$c" >/dev/null 2>&1 || exit 30; done',
  'test -n "$HOME" && test -w "$HOME" || exit 30',
  'v=$(node --disable-sigusr1 -p process.versions.node </dev/null 2>/dev/null) || v=none',
  'echo "latch-linux $a $v"',
].join('; ')

function command(body) {
  if (body.includes("'")) throw failure('ssh-install-failed')
  return `sh -c '${body}'`
}

function installCommand(pkg, runtime, expectedHost, pathProbe, arch, reuseRuntime, previousDigest) {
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
  return command(
    [
      pathProbe,
      'set -eu',
      'umask 077',
      'base="$HOME/.local/share/latch/ssh"',
      'bin="$HOME/.local/bin/latch"',
      'link="$base/current/bin/latch"',
      'test ! -L "$base" || exit 31',
      ...(upgrade
        ? [
            'test "$(readlink "$bin")" = "$link" && test -f "$base/current/.latch-package" || exit 31',
            `test "$(head -c 64 "$base/current/.latch-package")" = "${previousDigest}" || exit 31`,
            `"$bin" status --json --expect-host=${expectedHost} </dev/null >/dev/null 2>&1 || exit 35`,
          ]
        : ['test ! -e "$bin" && test ! -L "$bin" && test ! -e "$base/current" && test ! -L "$base/current" || exit 31']),
      'mkdir -p "$base" "$HOME/.local/bin"',
      'd=$(mktemp -d "$base/.install.XXXXXXXX")',
      'clean() { rm -rf "$d"; }',
      'trap clean EXIT',
      'trap "exit 129" HUP INT TERM PIPE',
      'mkdir "$d/package"',
      `head -c ${pkg.bytes} >"$d/latch.tgz"`,
      `echo "${pkg.sha256}  $d/latch.tgz" | sha256sum -c - >/dev/null || exit 32`,
      'tar -xzf "$d/latch.tgz" --no-same-owner --strip-components=1 -C "$d/package" || exit 33',
      ...(runtime
        ? [
            'cat >"$d/node.tgz"',
            `echo "${runtime.sha256}  $d/node.tgz" | sha256sum -c - >/dev/null || exit 32`,
            'mkdir "$d/package/runtime"',
            `tar -xzf "$d/node.tgz" --no-same-owner --strip-components=1 -C "$d/package/runtime" node-v${RUNTIME}-linux-${arch}/bin/node node-v${RUNTIME}-linux-${arch}/bin/npm node-v${RUNTIME}-linux-${arch}/bin/npx node-v${RUNTIME}-linux-${arch}/lib/node_modules/npm node-v${RUNTIME}-linux-${arch}/LICENSE || exit 33`,
          ]
        : reuseRuntime
          ? ['cp -al "$base/current/runtime" "$d/package/runtime" || cp -a "$base/current/runtime" "$d/package/runtime" || exit 33']
          : []),
      'chmod 700 "$d/package/bin/latch" "$d/package/dist/native/"latch-native-tls-*64',
      '"$d/package/bin/latch" --version </dev/null >/dev/null 2>&1 || exit 33',
      `echo "${pkg.sha256}" > "$d/package/.latch-package"`,
      'v=$(mktemp -d "$base/release.XXXXXXXX")',
      'mv -T "$d/package" "$v"',
      'ln -s "$v" "$d/current"',
      ...(upgrade
        ? [
            `reply=$("$v/bin/latch" host restart --json --expect-host=${expectedHost} </dev/null 2>/dev/null) || { "$bin" host start --daemon --json </dev/null >/dev/null 2>&1 || true; exit 34; }`,
            'case "$reply" in *busy*) rm -rf "$v"; exit 36 ;; *restarted*) : ;; *) exit 34 ;; esac',
            'mv -Tf "$d/current" "$base/current"',
          ]
        : [
            'mv -Tn "$d/current" "$base/current" && test ! -L "$d/current" || exit 31',
            'ln -s "$link" "$bin" || exit 31',
            '"$bin" host start --daemon --json </dev/null >/dev/null 2>&1 || exit 34',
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
}

/**
 * @typedef {{execute:(command:string,files?:any[],progress?:(percent:number)=>void)=>Promise<any>, onPrompt:(prompt:any)=>Promise<any>, onStep:(step:string,percent?:number)=>void, pathProbe:string,cache:string,directory?:string,signal?:AbortSignal,expectedHost?:string}} InstallOptions
 * @param {InstallOptions} options
 */
async function installLinuxHost({ execute, onPrompt, onStep = () => {}, pathProbe, cache, directory, signal, expectedHost }) {
  const probe = await execute(command(`${pathProbe}; ${PROBE}`))
  const match = /^latch-linux (arm64|x64) (none|[\d.]+)$/u.exec(probe.output)
  if (probe.code !== 0 || !match) throw failure('ssh-unsupported')
  const arch = match[1]
  const pkg = await linuxPackage(directory)
  let reuseRuntime = false
  let previousDigest
  let previousVersion
  if (expectedHost) {
    if (!/^[a-z2-7]{52}$/u.test(expectedHost)) throw failure('wrong-host')
    const installed = await execute(
      command(
        [
          'base="$HOME/.local/share/latch/ssh/current"',
          'bin="$HOME/.local/bin/latch"',
          'test "$(readlink "$bin")" = "$base/bin/latch" && test -f "$base/.latch-package" || exit 31',
          `"$bin" status --json --expect-host=${expectedHost} </dev/null >/dev/null 2>&1 || exit 35`,
          'stamp=$(head -c 64 "$base/.latch-package")',
          'v=$("$base/runtime/bin/node" --disable-sigusr1 -p process.versions.node </dev/null 2>/dev/null) || v=none',
          'test -x "$base/runtime/bin/npm" || v=none',
          'release=$("$bin" --version </dev/null 2>/dev/null) || exit 31',
          'echo "$stamp $v $release"',
        ].join('; '),
      ),
    )
    if (installed.code !== 0) throw failure(INSTALL_ERRORS[installed.code] ?? 'ssh-install-conflict')
    const [stamp, version, name, release, extra] = installed.output.split(' ')
    if (!DIGEST.test(stamp) || name !== 'Latch' || !VERSION.test(release) || extra !== undefined) throw failure('ssh-install-conflict')
    if (stamp === pkg.sha256) return 'current'
    if (release !== pkg.version && (!parseVersion(release) || !parseVersion(pkg.version) || compareVersions(release, pkg.version) > 0))
      throw failure('ssh-newer-version')
    previousDigest = stamp
    previousVersion = release
    reuseRuntime = version === RUNTIME
  }
  const needsRuntime = !reuseRuntime && !compatibleNode(match[2])
  const permission = await onPrompt({
    kind: expectedHost ? 'update' : 'install',
    arch,
    version: pkg.version,
    ...(previousVersion ? { previousVersion } : {}),
    bytes: pkg.bytes,
    ...(needsRuntime ? { runtime: RUNTIME } : {}),
  })
  if (!permission?.accept || signal?.aborted) throw failure('add-cancelled')
  let runtime
  if (needsRuntime) {
    onStep('runtime')
    runtime = await ensureRuntime(arch, cache, signal)
  }
  if (signal?.aborted) throw failure('add-cancelled')
  onStep('transfer', 0)
  const files = runtime ? [pkg, runtime] : [pkg]
  const result = await execute(installCommand(pkg, runtime, expectedHost, pathProbe, arch, reuseRuntime, previousDigest), files, percent =>
    onStep(percent === 100 ? 'starting' : 'transfer', percent),
  )
  if (result.code !== 0 || result.output !== 'latch-ready') throw failure(INSTALL_ERRORS[result.code] ?? 'ssh-install-failed')
  return 'installed'
}

/** @param {InstallOptions & {reason:string,loopbackPort?:number}} options */
async function prepareRemote({ reason, execute, pathProbe, onPrompt, onStep, signal, cache, directory, expectedHost, loopbackPort }) {
  if (reason === 'ssh-latch-missing') await installLinuxHost({ execute, pathProbe, onPrompt, onStep, signal, cache, directory })
  else {
    const restart = reason === 'ssh-restart-required'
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
  onStep('pairing')
}

module.exports = { linuxPackage, compatibleNode, installLinuxHost, prepareRemote }
