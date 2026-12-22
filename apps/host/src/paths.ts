import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpath as realpathCallback, realpathSync, statSync } from 'node:fs'
import { lstat, opendir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { makePrivateDirectory as makeOneDirectory, ownedDirectory } from '@latch-code/link-client/private-directory'
import { AppError } from '@latch-code/sdk'
import { latchEnv } from './env.ts'
import { PACKAGED } from './distribution.ts'

export interface LatchPaths {
  dataDir: string
  /** Only an explicit development profile gets a separate Electron identity and single-instance lock. */
  desktopDataDir?: string
  /** `legacy-default`: the platform location from before `~/.latch/host`, still in use until the Host next starts and moves it. */
  dataDirSource: 'flag' | 'env' | 'legacy-runtime' | 'legacy-default' | 'default'
  workspaceRoot: string
  workspaceSource: 'flag' | 'env' | 'legacy-data' | 'default'
  /** Starting with the automatic workspace is impossible. Data-only commands can still locate their Host. */
  workspaceError?: string
  agentsDir: string
  /** Where the Host makes Git worktrees for sessions: beside the start directory by default. */
  worktreesDir: string
  /** Chinese, printed by the start script; never contain secrets. */
  warnings: string[]
}

function pathApi(platform: NodeJS.Platform) {
  return platform === 'win32' ? win32 : posix
}

function platformData(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv, leaf: 'Host' | 'Agents'): string {
  const path = pathApi(platform)
  // On macOS the Host's data lives with the person's other Latch files in `~/.latch`; agent installs stay where they were.
  if (platform === 'darwin' && leaf === 'Host') return path.join(home, '.latch', 'host')
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Latch', leaf)
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Latch', leaf)
  // XDG requires an absolute base; a relative value is ignored.
  const xdg = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share')
  return path.join(xdg, 'latch', leaf.toLowerCase())
}

/** The macOS data directory from before `~/.latch/host`; undefined where the default never moved. */
export function legacyDataDir(platform: NodeJS.Platform, home: string): string | undefined {
  return platform === 'darwin' ? pathApi(platform).join(home, 'Library', 'Application Support', 'Latch', 'Host') : undefined
}

/** The platform's default data directory, whatever flags or variables say. */
export function defaultDataDir(platform: NodeJS.Platform, home: string, env: NodeJS.ProcessEnv): string {
  return platformData(platform, home, env, 'Host')
}

/** A directory, or a link to one; the file a move leaves at the old place is neither. */
function isDirectoryNow(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    // Only "nothing there" means no data. A directory that cannot be examined just now still counts, so that no
    // command takes the new place for a fresh install and creates it empty.
    const code = error instanceof Error && 'code' in error ? error.code : undefined
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
}

/** Resolve existing parents too: the Host is about to create a workspace that may not exist yet. */
function workspacePath(path: string): string {
  try {
    return withoutAliasesSync(realpathSync.native(path))
  } catch {
    const parent = dirname(path)
    return parent === path || !isAbsolute(path) ? path : join(workspacePath(parent), basename(path))
  }
}

function codeRootOrUndefined(): string | undefined {
  try {
    return latchCodeRoot()
  } catch {
    return undefined
  }
}

interface PathInput {
  dataDir?: string
  development?: boolean
  workspace?: string
  env: NodeJS.ProcessEnv
  cwd: string
  home?: string
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  /** Tests; default `latchCodeRoot()`. */
  codeRoot?: string
  /** Installed commands never discover a checkout's old data from the caller's working directory. */
  legacyRuntime?: boolean
  /** Tests; whether a path is a directory or a link to one (the marker file a move leaves behind is neither). */
  isDirectory?: (path: string) => boolean
}

function checkDevelopmentDirectory(directory: string): void {
  if (lstatSync(directory, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('独立开发目录指向了其他位置，请检查目录链接后再启动。')
}

/** Status and stop only need the Host. A moved workspace or broken Electron profile must not block either. */
export function resolveDataDirectory(input: PathInput): Pick<LatchPaths, 'dataDir' | 'dataDirSource' | 'warnings'> {
  const platform = input.platform ?? process.platform
  const path = pathApi(platform)
  const home = input.home ?? homedir()
  const exists = input.exists ?? existsSync
  const warnings: string[] = []

  let dataDir: string
  let dataDirSource: LatchPaths['dataDirSource']
  const platformDefault = platformData(platform, home, input.env, 'Host')
  if (input.development) {
    const root = path.join(path.dirname(platformDefault), 'dev')
    const host = path.join(root, 'host')
    if (input.dataDir !== undefined && path.resolve(input.cwd, input.dataDir) !== host)
      throw new Error('--dev 使用独立的开发数据目录。要指定其他 --data-dir，请去掉 --dev。')
    checkDevelopmentDirectory(root)
    checkDevelopmentDirectory(host)
    return { dataDir: host, dataDirSource: 'flag', warnings }
  }
  const dataDirEnv = input.dataDir ? undefined : latchEnv(input.env, 'DATA_DIR')
  // A flag or a variable that still names the old macOS place after its data moved finds the data where it is now.
  const relocated = (named: string) => {
    const legacy = legacyDataDir(platform, home)
    const isDirectory = input.isDirectory ?? isDirectoryNow
    return named === legacy && !isDirectory(named) && isDirectory(platformDefault) ? platformDefault : named
  }
  if (input.dataDir) {
    dataDir = relocated(path.resolve(input.cwd, input.dataDir))
    dataDirSource = 'flag'
  } else if (dataDirEnv) {
    dataDir = relocated(path.resolve(input.cwd, dataDirEnv))
    dataDirSource = 'env'
  } else if ((input.legacyRuntime ?? !PACKAGED) && exists(path.join(input.cwd, '.runtime'))) {
    dataDir = path.join(input.cwd, '.runtime')
    dataDirSource = 'legacy-runtime'
    warnings.push(
      `正在使用旧的数据目录 ${dataDir}。新安装默认使用 ${platformDefault}；如需迁移，请停止 Host 后移动目录并用 --data-dir 指定。`,
    )
  } else {
    // Data from before the default moved stays in use where it is until the Host next starts and moves it
    // (data-home.ts): commands that only read, or that reach a Host still running from there, must find it.
    const legacy = legacyDataDir(platform, home)
    const isDirectory = input.isDirectory ?? isDirectoryNow
    if (legacy !== undefined && !exists(platformDefault) && isDirectory(legacy)) {
      dataDir = legacy
      dataDirSource = 'legacy-default'
    } else {
      dataDir = platformDefault
      dataDirSource = 'default'
    }
  }

  return { dataDir, dataDirSource, warnings }
}

/**
 * Data, workspace, agent-install and worktree directories, from flags, environment, a legacy `./.runtime`, or platform
 * defaults.
 * The Host never picks a start directory inside Latch's own code: a legacy `<data>/workspace` there gives way to
 * `~/Workspaces/Latch/workspace`. A directory named by `--workspace` or `LATCH_WORKSPACE` is the owner's choice and kept. A
 * variable is read only when no flag replaces it.
 */
export function resolveLatchPaths(input: PathInput): LatchPaths {
  const { dataDir, dataDirSource, warnings } = resolveDataDirectory(input)
  const platform = input.platform ?? process.platform
  const path = pathApi(platform)
  const home = input.home ?? homedir()
  const exists = input.exists ?? existsSync
  let workspaceRoot: string
  let workspaceSource: LatchPaths['workspaceSource']
  const legacyWorkspace = path.join(dataDir, 'workspace')
  const workspaceEnv = input.workspace || input.development ? undefined : latchEnv(input.env, 'WORKSPACE')
  const legacyExists = !input.development && !input.workspace && !workspaceEnv && exists(legacyWorkspace)
  const codeRoot = input.workspace || workspaceEnv ? undefined : (input.codeRoot ?? codeRootOrUndefined())
  const overlapsCode = (directory: string) => {
    if (codeRoot === undefined) return false
    const real = workspacePath(directory)
    return isInsidePath(real, codeRoot) || isInsidePath(codeRoot, real)
  }
  let workspaceError: string | undefined
  if (input.development) {
    const root = path.dirname(dataDir)
    const desktopDataDir = path.join(root, 'desktop')
    const agentsDir = path.join(root, 'agents')
    const projects = path.join(home, 'Workspaces', 'Latch Dev')
    const workspace = path.join(projects, 'workspace')
    const worktreesDir = path.join(projects, 'worktrees')
    for (const directory of [desktopDataDir, agentsDir, projects, worktreesDir]) checkDevelopmentDirectory(directory)
    if (!input.workspace) checkDevelopmentDirectory(workspace)
    return {
      dataDir,
      dataDirSource,
      workspaceRoot: input.workspace ? path.resolve(input.cwd, input.workspace) : workspace,
      workspaceSource: input.workspace ? 'flag' : 'default',
      ...(overlapsCode(workspace) ? { workspaceError: '开发工作区与 Latch 程序目录重叠。请用 --workspace 指定其他文件夹。' } : {}),
      agentsDir,
      worktreesDir,
      desktopDataDir,
      warnings,
    }
  }
  if (input.workspace) {
    workspaceRoot = path.resolve(input.cwd, input.workspace)
    workspaceSource = 'flag'
  } else if (workspaceEnv) {
    workspaceRoot = path.resolve(input.cwd, workspaceEnv)
    workspaceSource = 'env'
  } else if (legacyExists && !overlapsCode(legacyWorkspace)) {
    workspaceRoot = legacyWorkspace
    workspaceSource = 'legacy-data'
    warnings.push(`工作区位于数据目录内（${workspaceRoot}）。迁出之前只能使用内置 Harness。`)
  } else {
    workspaceRoot = path.join(home, 'Workspaces', 'Latch', 'workspace')
    workspaceSource = 'default'
    if (overlapsCode(workspaceRoot)) {
      const fallback = path.join(home, 'Workspaces', 'Latch Files', 'workspace')
      if (overlapsCode(fallback)) {
        workspaceError = '默认文件夹和备用文件夹均与 Latch 程序目录重叠。请用 --workspace 指定其他文件夹。'
      } else {
        warnings.push(`默认文件夹 ${workspaceRoot} 与 Latch 程序目录重叠，改用 ${fallback}。原目录中的文件没有移动。`)
        workspaceRoot = fallback
      }
    }
    if (legacyExists)
      warnings.push(
        `数据目录内的旧工作区 ${legacyWorkspace} 位于 Latch 程序目录中，不再作为默认文件夹；默认文件夹改为 ${workspaceRoot}。原目录中的文件没有移动。`,
      )
  }

  const agentsDirEnv = latchEnv(input.env, 'AGENTS_DIR')
  const agentsDir = agentsDirEnv ? path.resolve(input.cwd, agentsDirEnv) : platformData(platform, home, input.env, 'Agents')
  const worktreesDirEnv = latchEnv(input.env, 'WORKTREES_DIR')
  const worktreesDir = worktreesDirEnv ? path.resolve(input.cwd, worktreesDirEnv) : path.join(path.dirname(workspaceRoot), 'worktrees')
  return {
    dataDir,
    dataDirSource,
    workspaceRoot,
    workspaceSource,
    ...(workspaceError ? { workspaceError } : {}),
    agentsDir,
    worktreesDir,
    warnings,
  }
}

function insecureRuntime(path: string): AppError {
  return new AppError(500, 'runtime-dir-insecure', `运行目录 ${path} 的属主或权限不安全，已拒绝启动。请删除该目录后重试。`)
}

/** A directory we own: real directory (not a symlink), owned by `uid`, and with no group/other bits in `mask`. */
async function requireOwnedDirectory(path: string, uid: number, mask: number): Promise<void> {
  if (!(await ownedDirectory(path, uid, mask))) throw insecureRuntime(path)
}

async function makePrivateDirectory(path: string): Promise<void> {
  if (!(await makeOneDirectory(path))) throw insecureRuntime(path)
}

function darwinUserTemp(): string {
  return execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
}

/** The per-user parent of the runtime directory, when the platform names one; otherwise the Host uses `/tmp/latch-<uid>`. */
function runtimeParent(platform: NodeJS.Platform, getconf?: () => string): string | undefined {
  let parent: string | undefined
  if (platform === 'darwin') {
    try {
      parent = (getconf ?? darwinUserTemp)().trim() || undefined
    } catch {
      parent = undefined
    }
    parent ||= process.env.TMPDIR || undefined
  }
  if (!parent && platform === 'linux' && process.env.XDG_RUNTIME_DIR && isAbsolute(process.env.XDG_RUNTIME_DIR))
    parent = process.env.XDG_RUNTIME_DIR
  return parent
}

/**
 * Where `prepareRuntimeDir` puts the runtime directory, without creating or checking anything: for checks made while
 * the Host is stopped (`pnpm latch project`).
 */
export async function runtimeDirPath(hostId8: string): Promise<string> {
  const parent = runtimeParent(process.platform) ?? `/tmp/latch-${process.getuid?.() ?? 0}`
  return join(await realpath(parent).catch(() => parent), `latch-${hostId8}`)
}

/**
 * Per-user runtime directory holding `host.sock` and per-session temporary directories.
 * The socket is protected only by this directory's ownership and mode; any process of the same user can connect.
 */
export async function prepareRuntimeDir(input: {
  hostId8: string
  parent?: string
  platform?: NodeJS.Platform
  uid?: number
  getconf?: () => string
}): Promise<{ runtimeDir: string; socketPath: string; tmpRoot: string }> {
  const platform = input.platform ?? process.platform
  if (platform === 'win32' || typeof process.getuid !== 'function') {
    throw new AppError(500, 'runtime-dir-unsupported', '此系统暂不支持 Latch 的本机运行目录（host.sock）。')
  }
  if (!/^[a-z2-7]{8}$/u.test(input.hostId8)) throw new TypeError('prepareRuntimeDir: invalid hostId8')
  const uid = input.uid ?? process.getuid()

  let parent = input.parent ?? runtimeParent(platform, input.getconf)
  if (!parent) {
    // /tmp itself is world-writable (sticky); the per-user directory below it must not be.
    parent = `/tmp/latch-${uid}`
    await makePrivateDirectory(parent)
  }
  if (!isAbsolute(parent)) throw insecureRuntime(parent)

  let realParent: string
  try {
    realParent = await realpath(parent)
  } catch {
    throw insecureRuntime(parent)
  }
  await requireOwnedDirectory(realParent, uid, 0o022)

  const runtimeDir = join(realParent, `latch-${input.hostId8}`)
  const socketPath = join(runtimeDir, 'host.sock')
  if (Buffer.byteLength(socketPath) > 103) {
    throw new AppError(500, 'runtime-dir-too-long', `运行目录路径过长（${runtimeDir}），无法创建 host.sock。请使用更短的临时目录。`)
  }
  await makePrivateDirectory(runtimeDir)
  await requireOwnedDirectory(runtimeDir, uid, 0o077)
  const tmpRoot = join(runtimeDir, 'tmp')
  await makePrivateDirectory(tmpRoot)
  await requireOwnedDirectory(tmpRoot, uid, 0o077)
  return { runtimeDir, socketPath, tmpRoot }
}

/**
 * macOS spellings that reach a directory through another prefix: the firmlinked Data volume, and the no-follow and
 * resolve prefixes. realpath() returns them unchanged, so string comparisons would treat them as unrelated paths.
 */
const ALIAS_PREFIXES: readonly RegExp[] = [/^\/System\/Volumes\/Data(?=\/|$)/u, /^\/\.nofollow(?=\/|$)/u, /^\/\.resolve\/\d+(?=\/|$)/u]
/** Roots of those spellings and of the by-id `/.vol` namespace. A project may not be, contain or sit inside one. */
const ALIAS_ROOTS: readonly string[] = ['/System/Volumes/Data', '/.nofollow', '/.resolve', '/.vol']
const DATA_VOLUME = '/System/Volumes/Data'

function stripAliasPrefix(path: string): string | undefined {
  for (const prefix of ALIAS_PREFIXES) if (prefix.test(path)) return path.replace(prefix, '') || '/'
  return undefined
}

/** `dev:ino` as bigints: some synthetic directories report inode numbers beyond 2^53. */
async function identity(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path, { bigint: true })
    return `${info.dev}:${info.ino}`
  } catch {
    return undefined
  }
}

function identitySync(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true })
    return `${info.dev}:${info.ino}`
  } catch {
    return undefined
  }
}

/** Drops alias prefixes, but only while the shorter spelling is the very same directory. */
async function withoutAliases(path: string): Promise<string> {
  let current = path
  for (let next = stripAliasPrefix(current); next !== undefined; next = stripAliasPrefix(current)) {
    const [from, to] = await Promise.all([identity(current), identity(next)])
    if (from === undefined || from !== to) break
    current = next
  }
  return current
}

function withoutAliasesSync(path: string): string {
  let current = path
  for (let next = stripAliasPrefix(current); next !== undefined; next = stripAliasPrefix(current)) {
    const from = identitySync(current)
    if (from === undefined || from !== identitySync(next)) break
    current = next
  }
  return current
}

let cachedCodeRoot: string | undefined

/** The root package's name, and the one it had before the rename, which an older checkout still carries. */
const CODE_ROOT_NAMES: ReadonlySet<unknown> = new Set(['latch', 'harness-link', '@latch-code/cli'])

/** Realpath of the nearest ancestor of this module whose package.json is the root package's, in its on-disk spelling. */
export function latchCodeRoot(): string {
  return (cachedCodeRoot ??= findCodeRoot(dirname(fileURLToPath(import.meta.url))))
}

/**
 * The nearest ancestor of `start` (or `start` itself) whose package.json is named "latch" (or "harness-link", its name
 * before the rename). Workspace projects have package.json files of their own, so the walk passes them and still ends
 * at the repository root.
 */
export function findCodeRoot(start: string): string {
  let directory = start
  for (;;) {
    try {
      const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { name?: unknown }
      // The native realpath reports the on-disk case; the JS one keeps whatever case the module URL was loaded with.
      if (CODE_ROOT_NAMES.has(manifest.name)) return withoutAliasesSync(realpathSync.native(directory))
    } catch {
      /* keep walking */
    }
    const parent = dirname(directory)
    if (parent === directory) throw new Error('Latch code root not found')
    directory = parent
  }
}

/** Relative to HOME. Credential stores: never a project, and never opened as a file a conversation named. */
export const CREDENTIAL_HOME_PATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.config/gcloud',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.password-store',
  'Library/Keychains',
  // The person's own relay files: registration and admin tokens.
  '.latch',
]

/**
 * Relative to HOME. Agent CLIs' own folders (logins, configuration, logs). Never projects; a file a conversation names
 * in one may be opened, except the CLI's login files and databases (`files/outside.ts`).
 */
export const CLI_HOME_PATHS: readonly string[] = ['.codex', '.gemini', '.qwen', '.config/opencode', '.pi', '.config/goose']

/** Relative to HOME. Every folder an agent CLI keeps its own files in, for the login rule on named files only. */
export const CLI_FILE_HOMES: readonly string[] = [
  ...CLI_HOME_PATHS,
  '.claude',
  '.local/share/opencode',
  '.local/share/goose',
  '.grok',
  '.dsh',
  '.cursor',
]

/** Relative to HOME. Workspaces may not contain, equal or sit inside these. */
export const DENY_READ_HOME_PATHS: readonly string[] = [...CREDENTIAL_HOME_PATHS, ...CLI_HOME_PATHS]

/** Relative to HOME. Files placed here start at login, so these directories are never projects either. */
const AUTOSTART_HOME_PATHS: readonly string[] = ['Library/LaunchAgents', '.config/autostart', '.config/systemd']

/**
 * Relative to HOME, besides every hidden entry directly under it (~/.oh-my-zsh, ~/.zshrc.d, ...): shells, editors and
 * other tools load configuration and scripts from these without being asked, so a write there can run code later.
 * On macOS all of ~/Library is included.
 */
const CONFIG_HOME_PATHS: readonly string[] = ['.config', '.local', 'bin']

export interface WorkspaceGuardContext {
  accountDirectories?: () => readonly string[]
  dataDir: string
  agentsDir: string
  runtimeDir: string
  home: string
  codeRoot: string
  existing: Array<{ id: string; name: string; path: string }>
  tlsKeyPath?: string
}
export type WorkspaceVerdict = { ok: true; realPath: string } | { ok: false; error: AppError }

/** macOS and Windows volumes are usually case-insensitive; comparing case-folded can only add overlaps. */
export function pathKey(path: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? path.normalize('NFC').toLowerCase() : path
}

/** True when `child` equals `parent` or lies below it. */
export function isInsidePath(child: string, parent: string): boolean {
  const rel = relative(pathKey(parent), pathKey(child))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export interface InsideRootsChecker {
  /** Stable fingerprint of the resolved roots (changes whenever any root or its realpath changes). */
  readonly fingerprint: string
  /** Checks whether `path` lies inside one of the checker's roots, memoizing prefixes within this checker. */
  check(path: string): boolean
  /** Returns a fresh per-broadcast checker sharing the already-resolved roots without carrying path/prefix memoization. */
  freshCheck(): (path: string) => boolean
}

function realPathNoAliasSync(target: string): string | undefined {
  try {
    return withoutAliasesSync(realpathSync.native(target))
  } catch {
    return undefined
  }
}

/** Compact stat fingerprint of `roots` so symlink or entry changes directly under a workspace root invalidate at once. */
export function rootsStatFingerprintSync(roots: readonly string[]): string {
  let out = ''
  for (let i = 0; i < roots.length; i++) {
    if (i > 0) out += '|'
    try {
      const info = statSync(roots[i]!, { bigint: true })
      out += `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`
    } catch {
      out += '-'
    }
  }
  return out
}

function makeRootsCheck(rootSep: string | undefined, firstRoot: string | undefined, bases: readonly string[]): (path: string) => boolean {
  const seen = new Map<string, boolean>()
  const prefixReal = new Map<string, string>()
  return (path: string): boolean => {
    const known = seen.get(path)
    if (known !== undefined) return known
    if (!bases.length || path.includes('\0') || path.startsWith('~')) {
      seen.set(path, false)
      return false
    }
    const start = isAbsolute(path) ? rootSep : firstRoot
    if (start === undefined) {
      seen.set(path, false)
      return false
    }
    let current = start
    for (const part of path.split(/[\\/]+/u)) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        current = dirname(current)
        continue
      }
      const next = join(current, part)
      let resolved = prefixReal.get(next)
      if (resolved === undefined) {
        const real = realPathNoAliasSync(next)
        if (real !== undefined) {
          prefixReal.set(next, real)
          resolved = real
        } else {
          resolved = next
        }
      }
      current = resolved
    }
    const result = bases.some(base => isInsidePath(current, base))
    seen.set(path, result)
    return result
  }
}

/**
 * Resolves `roots` once and returns a reusable path checker with prefix-level realpath memoization.
 */
export function createInsideRootsChecker(roots: readonly string[]): InsideRootsChecker {
  if (!roots.length) {
    const nope = () => false
    return { fingerprint: '', check: nope, freshCheck: () => nope }
  }
  const rootSep = realPathNoAliasSync(sep)
  const resolvedRoots = roots.map(root => realPathNoAliasSync(resolve(root)))
  const firstRoot = resolvedRoots[0]
  const bases = resolvedRoots.filter((base): base is string => base !== undefined)
  const fingerprint = `${roots.join('\0')}\x01${resolvedRoots.map(base => base ?? '').join('\0')}`
  const check = makeRootsCheck(rootSep, firstRoot, bases)
  return {
    fingerprint,
    check,
    freshCheck: () => makeRootsCheck(rootSep, firstRoot, bases),
  }
}

/**
 * Whether `path` (relative paths against the first root) lies in one of `roots` as the file system resolves it: each
 * component in turn, a symlink to its target before the next, so `link/..` and links out of a folder count as outside.
 * A `~` path is outside: nothing here expands it.
 */
export function insideRootsSync(path: string, roots: readonly string[]): boolean {
  if (!roots.length || path.includes('\0') || path.startsWith('~')) return false
  const start = isAbsolute(path) ? realPathNoAliasSync(sep) : realPathNoAliasSync(resolve(roots[0]!))
  if (start === undefined) return false
  let current = start
  for (const part of path.split(/[\\/]+/u)) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, part)
    current = realPathNoAliasSync(next) ?? next
  }
  return roots.some(root => {
    const base = realPathNoAliasSync(resolve(root))
    return base !== undefined && isInsidePath(current, base)
  })
}

/**
 * The comparison form of an existing path: its realpath without macOS alias prefixes (`/System/Volumes/Data`,
 * `/.nofollow`, `/.resolve/<n>`), case-folded where volumes usually ignore case. Two spellings of one directory give
 * the same string. Throws when the path does not exist.
 */
export async function canonicalPath(path: string): Promise<string> {
  return pathKey(await withoutAliases(await realpath(path)))
}

const nativeRealpath = promisify(realpathCallback.native)

/** The actual spelling of an existing path, independent of how it was selected. */
export async function canonicalPathSpelling(path: string): Promise<string> {
  return withoutAliases(await nativeRealpath(path))
}

/** A path for overlap checks: its comparison key, plus filesystem identities that catch aliases strings cannot. */
interface Located {
  /** Realpath (aliases removed) of the longest existing prefix, with the missing remainder appended. */
  real: string
  key: string
  /** `dev:ino` of the path itself; undefined while it does not exist. */
  self?: string
  /** Identities of the nearest existing directory and all its ancestors, under every spelling that reaches it. */
  chain: ReadonlySet<string>
}

async function addAncestors(path: string, chain: Set<string>): Promise<void> {
  for (let current = path; ; current = dirname(current)) {
    const id = await identity(current)
    if (id) chain.add(id)
    if (dirname(current) === current) return
  }
}

async function locate(path: string): Promise<Located> {
  const absolute = resolve(path)
  const missing: string[] = []
  let current = absolute
  let found: string | undefined
  for (;;) {
    try {
      found = await withoutAliases(await realpath(current))
      break
    } catch {
      const parent = dirname(current)
      if (parent === current) break
      missing.push(current.slice(parent.length).replace(/^[\\/]+/u, ''))
      current = parent
    }
  }
  if (found === undefined) return { real: absolute, key: pathKey(absolute), chain: new Set() }
  const chain = new Set<string>()
  await addAncestors(found, chain)
  // Through the firmlinked Data volume the same directory has other ancestors (the volume root and above).
  const dataSpelling = found === '/' ? undefined : `${DATA_VOLUME}${found}`
  const self = await identity(found)
  if (dataSpelling && self !== undefined && (await identity(dataSpelling)) === self) await addAncestors(dataSpelling, chain)
  const real = missing.length ? join(found, ...missing.reverse()) : found
  return { real, key: pathKey(real), ...(missing.length === 0 && self !== undefined ? { self } : {}), chain }
}

/** `child` equals `parent` or lies below it, by spelling or by identity. */
function within(child: Located, parent: Located): boolean {
  return isInsidePath(child.key, parent.key) || (parent.self !== undefined && child.chain.has(parent.self))
}

function overlapping(a: Located, b: Located): boolean {
  return within(a, b) || within(b, a)
}

/** Compares real paths and identities, including paths under aliases whose final component is missing. */
export async function overlapsPaths(path: string, others: readonly string[]): Promise<boolean> {
  const [candidate, ...roots] = await Promise.all([path, ...others].map(locate))
  return roots.some(root => overlapping(candidate!, root))
}

function samePath(a: Located, b: Located): boolean {
  return a.key === b.key || (a.self !== undefined && a.self === b.self)
}

const SENSITIVE_MESSAGE = '该目录包含或位于敏感目录（如 ~/.ssh），不能作为项目'
const HOME_CONFIG_MESSAGE = '主目录下的隐藏目录、配置目录和系统目录不能作为项目'
const HOME_MESSAGE = '不能把主目录整体作为项目'
const reservedMessage = (label: string) => `该目录与 Latch 的${label}重叠，不能作为项目`

/** On macOS, whether the path is, contains or lies inside one of the alias roots. */
function touchesAliasRoot(candidate: Located): boolean {
  if (process.platform !== 'darwin') return false
  return ALIAS_ROOTS.some(root => isInsidePath(candidate.key, root) || isInsidePath(root, candidate.key))
}

/** Per-batch cache of resolved guard paths so checking N project folders resolves fixed roots once instead of N times. */
export type LocateCache = Map<string, Promise<Located>>

function cachedLocate(path: string, cache?: LocateCache): Promise<Located> {
  if (!cache) return locate(path)
  const existing = cache.get(path)
  if (existing) return existing
  const pending = locate(path)
  cache.set(path, pending)
  return pending
}

/** Whether the path is, contains or lies inside $HOME's hidden entries, `CONFIG_HOME_PATHS` or (macOS) ~/Library. */
async function touchesHomeConfig(candidate: Located, home: Located, cache?: LocateCache): Promise<boolean> {
  if (within(home, candidate)) return true
  const entries = process.platform === 'darwin' ? [...CONFIG_HOME_PATHS, 'Library'] : CONFIG_HOME_PATHS
  const located = await Promise.all(entries.map(entry => cachedLocate(join(home.real, entry), cache)))
  for (const item of located) {
    if (overlapping(candidate, item)) return true
  }
  // By spelling and by identity: some ancestor is a hidden entry whose parent is $HOME.
  for (let current = candidate.real; dirname(current) !== current; current = dirname(current)) {
    if (!basename(current).startsWith('.')) continue
    const parent = dirname(current)
    if (pathKey(parent) === home.key || (home.self !== undefined && (await identity(parent)) === home.self)) return true
  }
  return false
}

type RuleProblem = 'overlap' | 'protected'

function overlapFailure(message: string): { error: AppError; problem: RuleProblem } {
  return { error: new AppError(409, 'workspace-overlap', message), problem: 'overlap' }
}

/** Registration rules 2–7 on an existing directory, in their fixed order. */
async function ruleFailure(
  candidate: Located,
  context: FolderGuardContext,
  cache?: LocateCache,
): Promise<{ error: AppError; problem: RuleProblem } | undefined> {
  const reserved: Array<[string, string]> = [
    [context.dataDir, '数据目录'],
    [context.agentsDir, 'Agent 安装目录'],
    [context.runtimeDir, '运行目录'],
  ]
  for (const directory of context.accountDirectories?.() ?? []) reserved.push([directory, 'Harness 账号目录'])
  const [reservedLocated, home] = await Promise.all([
    Promise.all(reserved.map(([directory]) => cachedLocate(directory, cache))),
    cachedLocate(context.home, cache),
  ])
  for (let index = 0; index < reserved.length; index++) {
    if (overlapping(candidate, reservedLocated[index]!)) return overlapFailure(reservedMessage(reserved[index]![1]))
  }

  if (samePath(candidate, home)) return overlapFailure(HOME_MESSAGE)

  const sensitiveEntries = [...DENY_READ_HOME_PATHS, ...AUTOSTART_HOME_PATHS]
  const [sensitiveLocated, tlsLocated] = await Promise.all([
    Promise.all(sensitiveEntries.map(entry => cachedLocate(join(home.real, entry), cache))),
    context.tlsKeyPath ? cachedLocate(context.tlsKeyPath, cache) : Promise.resolve(undefined),
  ])
  for (const item of sensitiveLocated) {
    if (overlapping(candidate, item)) return overlapFailure(SENSITIVE_MESSAGE)
  }
  if (tlsLocated && within(tlsLocated, candidate)) return overlapFailure(SENSITIVE_MESSAGE)
  if (touchesAliasRoot(candidate)) return overlapFailure(SENSITIVE_MESSAGE)
  if (await touchesHomeConfig(candidate, home, cache)) return overlapFailure(HOME_CONFIG_MESSAGE)

  if (hasProtectedComponent(candidate.real)) {
    return { error: new AppError(409, 'workspace-overlap', '该目录位于受保护目录（如 .git）内，不能作为项目'), problem: 'protected' }
  }
  return undefined
}

/**
 * Rules for registering a project directory, evaluated on realpaths in a fixed order. Overlaps are judged by
 * spelling and by filesystem identity, so aliases of a reserved or sensitive directory are refused too.
 */
export async function checkWorkspaceCandidate(path: string, context: WorkspaceGuardContext): Promise<WorkspaceVerdict> {
  const invalid: WorkspaceVerdict = { ok: false, error: new AppError(400, 'workspace-invalid', '目录不存在或无法访问') }
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\u0000')) return invalid
  try {
    if (!(await stat(await realpath(path))).isDirectory()) return invalid
  } catch {
    return invalid
  }
  const candidate = await locate(path)
  if (candidate.self === undefined) return invalid
  const failure = await ruleFailure(candidate, context)
  if (failure) return { ok: false, error: failure.error }
  for (const item of context.existing) {
    if (samePath(await locate(item.path), candidate)) {
      return { ok: false, error: new AppError(409, 'workspace-exists', `该目录已添加为项目「${item.name}」`) }
    }
  }
  return { ok: true, realPath: candidate.real }
}

/** Folders per project, the primary one included. */
export const PROJECT_FOLDER_LIMIT = 8
const MAX_PATH_BYTES = 4096

/**
 * R8: text that a dialog, a log line or an argument list could not show as it is: C0 and C1 controls, DEL, the line
 * and paragraph separators, bidi controls and zero-width characters.
 */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/u
/** R9: separators and wildcards some agents split folder lists on or expand (Qwen Code splits on commas). */
const AGENT_SPECIAL = /[,*?]/u

export function isPrintableText(text: string): boolean {
  return typeof text === 'string' && !UNPRINTABLE.test(text)
}

/** Whether a path may be passed to an agent as one more folder (R9). */
export function isAgentSafePath(path: string): boolean {
  return !AGENT_SPECIAL.test(path)
}

export type FolderGuardContext = Omit<WorkspaceGuardContext, 'existing'>
export type FolderProblem = 'invalid' | 'missing' | 'not-directory' | 'permission' | 'unprintable' | 'chars' | RuleProblem
export type FolderVerdict = { ok: true; realPath: string; codeRoot?: true } | { ok: false; error: AppError; problem: FolderProblem }

export interface FolderCheckOptions {
  /**
   * A folder being added (create, add, re-select): R8 and R9 apply and the verdict carries its realpath. Otherwise the
   * path is a stored folder, which must still be at its own realpath: a folder now reached through a link is not the
   * one the owner chose.
   */
  added?: boolean
  /** R10, at add and at session start only: the Host can open the folder (macOS privacy settings may forbid it). */
  readable?: boolean
  /** Shared per-batch cache for fixed guard paths during bulk project listing. */
  locateCache?: LocateCache
  /** Tests. */
  opendir?: (path: string) => Promise<{ close(): Promise<void> }>
}

const FOLDER_MISSING = '找不到这个文件夹'
const NOT_A_FOLDER = '这个路径不是文件夹'

function deniedByPermissions(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  return code === 'EPERM' || code === 'EACCES'
}

function folderFailure(problem: FolderProblem, status: number, code: string, message: string): FolderVerdict {
  return { ok: false, problem, error: new AppError(status, code, message) }
}

function permissionFailure(): FolderVerdict {
  const message = process.platform === 'darwin' ? 'macOS 没有允许 Latch Host 访问这个文件夹' : 'Latch Host 没有权限读取这个文件夹'
  return folderFailure('permission', 409, 'workspace-permission', message)
}

/**
 * Rules R1–R10 for one folder of a project, on realpaths: R1–R7 are `checkWorkspaceCandidate`'s rules 1–7 (absolute,
 * an existing directory, no overlap with Latch's or the owner's sensitive directories, no protected component),
 * R8–R9 apply to folders being added, and R10 when `readable` is set. Latch's own code is a warning, not a refusal.
 */
export async function checkFolderCandidate(
  path: string,
  context: FolderGuardContext,
  options: FolderCheckOptions = {},
): Promise<FolderVerdict> {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\u0000'))
    return folderFailure('invalid', 400, 'workspace-invalid', '请使用文件夹的绝对路径')
  if (Buffer.byteLength(path) > MAX_PATH_BYTES) return folderFailure('invalid', 400, 'workspace-invalid', '文件夹路径过长')
  const unprintable = () => folderFailure('unprintable', 400, 'workspace-folder-unprintable', '文件夹路径包含不可显示的字符')
  if (options.added && !isPrintableText(path)) return unprintable()
  const missing = () => folderFailure('missing', 400, 'workspace-invalid', FOLDER_MISSING)
  try {
    if (!(await stat(await realpath(path))).isDirectory()) return folderFailure('not-directory', 400, 'workspace-invalid', NOT_A_FOLDER)
  } catch (error) {
    return deniedByPermissions(error) ? permissionFailure() : missing()
  }
  const candidate = await locate(path)
  if (candidate.self === undefined) return missing()
  if (options.added) {
    if (!isPrintableText(candidate.real)) return unprintable()
    if (!isAgentSafePath(candidate.real)) return folderFailure('chars', 400, 'workspace-folder-chars', '文件夹路径不能包含逗号、* 或 ?')
    if (Buffer.byteLength(candidate.real) > MAX_PATH_BYTES) return folderFailure('invalid', 400, 'workspace-invalid', '文件夹路径过长')
  } else if (candidate.key !== pathKey(path)) {
    return missing()
  }
  const failure = await ruleFailure(candidate, context, options.locateCache)
  if (failure) return { ok: false, ...failure }
  if (options.readable) {
    try {
      await (await (options.opendir ?? opendir)(candidate.real)).close()
    } catch (error) {
      return deniedByPermissions(error) ? permissionFailure() : missing()
    }
  }
  const codeRoot = overlapping(candidate, await cachedLocate(context.codeRoot, options.locateCache))
  return { ok: true, realPath: candidate.real, ...(codeRoot ? { codeRoot: true } : {}) }
}

export type ProjectVerdict = { ok: true } | { ok: false; error: AppError; index: number }

/**
 * Rules for a project's folder list, in order: 1–8 folders; no two folders are the same directory or contain each
 * other (by spelling, case-fold and filesystem identity); the primary folder (`paths[0]`) is not the primary folder of
 * a project in `existing` (pass the start directory and the other projects; leave it empty when the primary is not
 * changing). `index` is the folder that breaks the rule.
 */
export async function checkProjectFolders(
  paths: readonly string[],
  context: { existing: ReadonlyArray<{ id: string; name: string; path: string }> },
): Promise<ProjectVerdict> {
  if (paths.length === 0) return { ok: false, index: 0, error: new AppError(409, 'workspace-last-folder', '项目至少要有一个文件夹') }
  if (paths.length > PROJECT_FOLDER_LIMIT)
    return {
      ok: false,
      index: PROJECT_FOLDER_LIMIT,
      error: new AppError(409, 'workspace-folder-limit', `一个项目最多 ${PROJECT_FOLDER_LIMIT} 个文件夹`),
    }
  const located = await Promise.all(paths.map(path => locate(path)))
  for (let index = 1; index < located.length; index++) {
    for (let before = 0; before < index; before++) {
      if (overlapping(located[index], located[before]))
        return {
          ok: false,
          index,
          error: new AppError(409, 'workspace-folder-overlap', '同一项目中的文件夹不能相同，也不能相互包含'),
        }
    }
  }
  for (const item of context.existing) {
    if (!samePath(await locate(item.path), located[0])) continue
    const message =
      item.id === 'default' ? '该文件夹是 Host 的默认文件夹，不能作为项目的主文件夹' : `该文件夹已是项目「${item.name}」的主文件夹`
    return { ok: false, index: 0, error: new AppError(409, 'workspace-exists', message) }
  }
  return { ok: true }
}

export interface DefaultWorkspaceFlags {
  insideData: boolean
  codeRoot: boolean
  /** The startup workspace contains the data directory; relevant when permitting an explicit code workspace. */
  containsData?: true
  /** Set when the startup workspace would expose secrets or Latch's own directories; the Host then refuses to start. */
  sensitive?: { reason: 'home' | 'deny-read' | 'tls-key' | 'runtime' | 'agents' | 'home-config'; message: string }
}

/**
 * The startup workspace. Inside the data directory (legacy layout) it is limited to the built-in harness; overlapping
 * the code root elsewhere makes every Standard write high risk. Overlaps with $HOME, the sensitive home paths, the
 * TLS key, the runtime directory or the agents directory are reported as `sensitive`, with the same wording as
 * project registration; so are $HOME's hidden and configuration directories, unless the workspace is the legacy one
 * inside the data directory (whose default location on Linux is ~/.local/share).
 */
export async function classifyDefaultWorkspace(realWorkspace: string, context: WorkspaceGuardContext): Promise<DefaultWorkspaceFlags> {
  const workspace = await locate(realWorkspace)
  const data = await locate(context.dataDir)
  const insideData = within(workspace, data)
  const codeRoot = !insideData && overlapping(workspace, await locate(context.codeRoot))
  const containsData = !insideData && within(data, workspace)
  const sensitive = await sensitiveOverlap(workspace, context, insideData)
  return { insideData, codeRoot, ...(containsData ? { containsData: true } : {}), ...(sensitive ? { sensitive } : {}) }
}

async function sensitiveOverlap(
  workspace: Located,
  context: WorkspaceGuardContext,
  insideData: boolean,
): Promise<DefaultWorkspaceFlags['sensitive']> {
  const home = await locate(context.home)
  if (samePath(workspace, home)) return { reason: 'home', message: HOME_MESSAGE }
  for (const directory of context.accountDirectories?.() ?? []) {
    if (overlapping(workspace, await locate(directory))) return { reason: 'deny-read', message: reservedMessage('Harness 账号目录') }
  }
  for (const entry of DENY_READ_HOME_PATHS) {
    if (overlapping(workspace, await locate(join(home.real, entry)))) return { reason: 'deny-read', message: SENSITIVE_MESSAGE }
  }
  if (context.tlsKeyPath && within(await locate(context.tlsKeyPath), workspace)) return { reason: 'tls-key', message: SENSITIVE_MESSAGE }
  if (overlapping(workspace, await locate(context.runtimeDir))) return { reason: 'runtime', message: reservedMessage('运行目录') }
  if (overlapping(workspace, await locate(context.agentsDir))) return { reason: 'agents', message: reservedMessage('Agent 安装目录') }
  if (!insideData && (await touchesHomeConfig(workspace, home))) return { reason: 'home-config', message: HOME_CONFIG_MESSAGE }
  return undefined
}

/**
 * Not exhaustive. Names whose content common developer tools run, or which configure what runs, during routine
 * commands (install, build, test, git operations, opening the folder in an editor or agent), so a write to them can
 * execute code later without anyone running it on purpose. Ordinary source files also run on build or test; they are
 * left to the per-call approval.
 */
const PROTECTED_COMPONENTS = new Set([
  // Version control and hook managers.
  '.git',
  '.gitconfig',
  '.githooks',
  '.husky',
  '.gitmodules',
  '.pre-commit-config.yaml',
  'lefthook.yml',
  '.lefthook.yml',
  // Agent, editor and environment configuration loaded when a folder is opened or entered.
  '.latch',
  '.codex',
  '.agents',
  '.opencode',
  '.gemini',
  '.qwen',
  '.pi',
  '.claude',
  '.cursor',
  '.vscode',
  '.idea',
  '.devcontainer',
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  'agents.md',
  'agents.override.md',
  'claude.md',
  'claude.local.md',
  'gemini.md',
  'qwen.md',
  '.goosehints',
  '.envrc',
  '.direnv',
  'mise.toml',
  '.mise.toml',
  // Package managers: manifests, lockfiles, resolution hooks and registry or toolchain settings used on install.
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  '.npmrc',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.pnpmfile.cjs',
  'yarn.lock',
  '.yarnrc',
  '.yarnrc.yml',
  '.yarn',
  'bun.lock',
  'bun.lockb',
  'bunfig.toml',
  'cargo.toml',
  'cargo.lock',
  '.cargo',
  'build.rs',
  'rust-toolchain',
  'rust-toolchain.toml',
  'go.mod',
  'go.sum',
  'pyproject.toml',
  'setup.py',
  'requirements.txt',
  'pipfile',
  'pipfile.lock',
  'poetry.lock',
  'uv.lock',
  'uv.toml',
  'pip.conf',
  'gemfile',
  'gemfile.lock',
  '.bundle',
  'composer.json',
  'composer.lock',
  // Build entry points and wrappers.
  'makefile',
  'gnumakefile',
  'cmakelists.txt',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'gradle.properties',
  'gradlew',
  'pom.xml',
  '.mvn',
  'mvnw',
  // Installed dependency trees: ignored by git status, loaded by the next command.
  'node_modules',
  '.venv',
  'venv',
  '__pypackages__',
])

/** Code points some file systems ignore in names (e.g. HFS+), so `.g‌it` would still open `.git`. */
const IGNORABLE = /[­͏؜ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/gu

function foldComponent(component: string): string {
  const folded = component.normalize('NFKC').replace(IGNORABLE, '').toLowerCase()
  // Windows strips trailing dots and spaces from names.
  const trimmed = folded.replace(/[. ]+$/u, '')
  return trimmed || folded
}

function protectedComponents(folded: readonly string[]): boolean {
  for (let index = 0; index < folded.length; index++) {
    const part = folded[index]!
    if (PROTECTED_COMPONENTS.has(part)) return true
    if (part === '.github' && folded[index + 1] === 'workflows') return true
  }
  return false
}

/** Environment files, and Python path files that the interpreter executes at startup from site-packages. */
function protectedBase(base: string): boolean {
  return base === '.env' || base.startsWith('.env.') || base.endsWith('.pth')
}

/** Components of an absolute path, without the root or drive; undefined when it is not a plain absolute path. */
function absoluteComponents(path: string): string[] | undefined {
  if (typeof path !== 'string' || path.includes('\u0000') || !(posix.isAbsolute(path) || win32.isAbsolute(path))) return undefined
  const parts = path.split(/[\\/]+/u).filter(part => part !== '' && part !== '.')
  if (parts.some(part => part === '..')) return undefined
  if (/^[A-Za-z]:$/u.test(parts[0] ?? '')) parts.shift()
  return parts
}

/** Whether an absolute directory has a protected component (e.g. a root at `<repo>/.git` or `.github/workflows`). */
export function hasProtectedComponent(absolutePath: string): boolean {
  const parts = absoluteComponents(absolutePath)
  return parts === undefined || protectedComponents(parts.map(foldComponent))
}

/**
 * Whether a workspace-relative path touches a protected name. Absolute, escaping and empty paths count as protected.
 * With `root` (the absolute, canonical workspace root), the root's own components count too, so a workspace rooted at
 * `<repo>/.git` protects `hooks/pre-commit`. The Host can exempt the one `.latch` ancestor of a verified managed home.
 */
export function isProtectedWorkspacePath(relativePath: string, root?: string, managedHomeAncestor?: string): boolean {
  if (typeof relativePath !== 'string' || relativePath.trim() === '' || relativePath.includes('\u0000')) return true
  if (posix.isAbsolute(relativePath) || win32.isAbsolute(relativePath)) return true
  const components = relativePath.split(/[\\/]+/u).filter(part => part !== '' && part !== '.')
  if (components.length === 0) return true
  if (components.some(part => part === '..')) return true
  const rootParts = root === undefined ? [] : absoluteComponents(root)
  if (rootParts === undefined) return true
  const foldedRoot = rootParts.map(foldComponent)
  const ancestor = managedHomeAncestor ? absoluteComponents(managedHomeAncestor)?.map(foldComponent) : undefined
  if (ancestor?.at(-1) === '.latch' && ancestor.length < foldedRoot.length && ancestor.every((part, index) => part === foldedRoot[index]))
    foldedRoot.splice(ancestor.length - 1, 1)
  const folded = [...foldedRoot, ...components.map(foldComponent)]
  return protectedComponents(folded) || protectedBase(folded[folded.length - 1]!)
}

/** Regular 0600 file owned by `uid`, not a symlink, and not inside any of `notInside` (e.g. workspaces). */
export async function checkPrivateFile(path: string, rule: { uid: number; notInside: string[]; label: string }): Promise<void> {
  const failure = () => new AppError(500, 'private-file-insecure', `${rule.label} 必须是仅本用户可读的文件（0600），且不能位于工作区内`)
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 || info.uid !== rule.uid) throw failure()
    await realpath(path)
  } catch (error) {
    if (error instanceof AppError) throw error
    throw failure()
  }
  const file = await locate(path)
  for (const directory of rule.notInside) {
    if (within(file, await locate(directory))) throw failure()
  }
}
