import { lstat, mkdir, readdir, readlink, realpath, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { harnessAccountDirectories, type AgentRecord } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalPathSpelling, isInsidePath, isPrintableText, overlapsPaths } from './paths.ts'

/** A named account pointing at the default login twice would show the same quota under two names. */
const DEFAULT_LOGIN: Readonly<Record<string, readonly [string, string]>> = {
  codex: ['CODEX_HOME', '.codex'],
  'claude-agent': ['CLAUDE_CONFIG_DIR', '.claude'],
  pi: ['PI_CODING_AGENT_DIR', '.pi/agent'],
  dsh: ['DSH_HOME', '.dsh'],
  qwen: ['QWEN_HOME', '.qwen'],
  grok: ['GROK_HOME', '.grok'],
}

function defaultAccountPaths(presetId: string, home: string, inherited: (name: string) => string | undefined): string[] {
  const configured = (name: string) => {
    const path = inherited(name)?.trim()
    if (path === '~') return home
    if (path?.startsWith('~/')) return join(home, path.slice(2))
    return path && isAbsolute(path) ? path : undefined
  }
  const xdg = (application: string, setting = configured) => [
    join(setting('XDG_CONFIG_HOME') ?? join(home, '.config'), application),
    join(setting('XDG_DATA_HOME') ?? join(home, '.local/share'), application),
    join(setting('XDG_STATE_HOME') ?? join(home, '.local/state'), application),
    join(setting('XDG_CACHE_HOME') ?? join(home, '.cache'), application),
  ]
  if (presetId === 'opencode') return xdg('opencode')
  if (presetId === 'goose') {
    // goose and etcetera's XDG strategy (also used on Darwin) ignore non-absolute environment paths.
    const absoluteSetting = (name: string) => {
      const value = inherited(name)
      return value && isAbsolute(value) ? value : undefined
    }
    const root = absoluteSetting('GOOSE_PATH_ROOT')
    return root ? [root] : xdg('goose', absoluteSetting)
  }
  const login = DEFAULT_LOGIN[presetId]
  if (!login) return []
  const paths = [configured(login[0]) ?? join(home, login[1])]
  const extra = presetId === 'codex' ? configured('CODEX_SQLITE_HOME') : presetId === 'qwen' ? configured('QWEN_RUNTIME_DIR') : undefined
  if (extra) paths.push(extra)
  return paths
}

/**
 * The folder the default login of a preset keeps, as `inherited` sets it, for this Mac's own settings page. Only presets
 * whose login is one folder: an XDG layout (OpenCode, goose) is spread over several and gets none.
 */
export function defaultAccountFolder(presetId: string, home: string, inherited: (name: string) => string | undefined): string | undefined {
  if (!Object.hasOwn(DEFAULT_LOGIN, presetId)) return undefined
  const folder = defaultAccountPaths(presetId, home, inherited)[0]
  return folder !== undefined && isPrintableText(folder) ? folder : undefined
}

/** Bind only an existing account directory selected on this computer. No credential file is opened. */
export async function resolveAccountDirectory(input: {
  path: string
  presetId: string | undefined
  home: string
  protected: readonly string[]
  projects: readonly string[]
  agents: readonly AgentRecord[]
  retired: readonly string[]
  inherited: (name: string) => string | undefined
}): Promise<string> {
  if (!input.presetId || !harnessAccountDirectories(input.presetId))
    throw new AppError(400, 'agent-account-unsupported', '这个 Harness 不支持按配置目录绑定账号')
  const path = await canonicalPathSpelling(input.path).catch(() => undefined)
  const info = path && (await lstat(path).catch(() => undefined))
  if (!path || !isPrintableText(path) || !info || !info.isDirectory() || (process.getuid && info.uid !== process.getuid()))
    throw new AppError(400, 'agent-account-directory', '请选择属于当前用户且已存在的账号配置目录')
  if (await overlapsPaths(path, defaultAccountPaths(input.presetId, input.home, input.inherited)))
    throw new AppError(409, 'agent-account-bound', '这个目录与该 Harness 的默认账号重叠')
  const saved = input.agents.find(agent => agent.accountDirectory === path && agent.presetId === input.presetId)
  if (saved) throw new AppError(409, 'agent-account-bound', '这个账号配置目录已绑定', { agentId: saved.id })
  if (
    await overlapsPaths(path, [
      ...input.agents.flatMap(agent => agent.accountDirectory ?? []),
      ...input.retired.filter(directory => directory !== path),
    ])
  )
    throw new AppError(409, 'agent-account-bound', '这个目录与已添加过的账号配置目录重叠')
  // $HOME itself and its ancestors must stay out, but ordinary children can be account directories.
  const home = await realpath(input.home).catch(() => input.home)
  if (isInsidePath(home, path) || (await overlapsPaths(path, [...input.protected, ...input.projects])))
    throw new AppError(409, 'agent-account-overlap', '请选择独立于项目和 Host 数据的账号配置目录')
  return path
}

async function directoryEntry(path: string) {
  return lstat(path).catch(error => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  })
}

export type SharedSessionsPreset = 'codex' | 'claude-agent'
export type SharedSessionsBinding = { presetId: SharedSessionsPreset; home: string; sqliteHome?: string }

/** Presets whose account can keep its session history in the default account's home. */
export function sharesSessionHistory(presetId: string | undefined): presetId is SharedSessionsPreset {
  return presetId === 'codex' || presetId === 'claude-agent'
}

/**
 * The entries an account home links to the default home to continue the same sessions under either login. `create`:
 * made (empty) in the default home first when missing, as the CLI itself would. Other missing targets are skipped, except
 * `dangling` files the CLI opens with create, which it then makes in the default home through the link.
 */
const SHARED_ENTRIES: Readonly<
  Record<SharedSessionsPreset, { linked: readonly string[]; create: readonly string[]; dangling: readonly string[] }>
> = {
  codex: {
    linked: [
      'sessions',
      'archived_sessions',
      'rollout-migrations',
      'thread-writer-locks',
      'session_index.jsonl',
      'session_index.jsonl.lock',
      'generated_images',
      'shell_snapshots',
      'config.toml',
      'AGENTS.md',
    ],
    // The writer locks guard one thread against two processes: without the shared folder each home would lock alone.
    create: ['sessions', 'archived_sessions', 'thread-writer-locks'],
    dangling: ['session_index.jsonl', 'session_index.jsonl.lock'],
  },
  'claude-agent': {
    linked: ['projects', 'session-env', 'file-history', 'shell-snapshots', 'todos', 'paste-cache', 'tasks', 'plans', 'transcripts'],
    create: ['projects'],
    dangling: [],
  },
}

/** Login, credentials, caches, live-process registries and databases stay with each account: never a link. */
function privateEntry(presetId: SharedSessionsPreset, name: string): boolean {
  if (presetId === 'claude-agent') return ['.claude.json', '.credentials.json', 'sessions'].includes(name)
  return (
    [
      'auth.json',
      'auth.lock',
      'auth.json.lock',
      'models_cache.json',
      'log',
      'tmp',
      '.tmp',
      'app-server-daemon',
      'app-server-control',
      'ipc',
      'secrets',
      'installation_id',
    ].includes(name)
    || name.startsWith('.sandbox')
    || name.includes('.sqlite')
  )
}

const SHARED_NAME: Readonly<Record<SharedSessionsPreset, string>> = { codex: 'Codex', 'claude-agent': 'Claude' }

/** The preview row of a confirmation that binds an account sharing the default account's sessions. */
export function sharedSessionsLine(presetId: SharedSessionsPreset): { label: string; value: string } {
  return { label: '会话记录', value: `与默认 ${SHARED_NAME[presetId]} 共用` }
}

function sharedUnavailable(presetId: SharedSessionsPreset) {
  return new AppError(409, 'agent-account-shared-unavailable', `没有找到默认 ${SHARED_NAME[presetId]} 的配置目录，只能添加完全独立的账号。`)
}

async function ownCanonicalDirectory(path: string): Promise<string | undefined> {
  const real = await realpath(path).catch(() => undefined)
  const info = real ? await lstat(real).catch(() => undefined) : undefined
  if (!real || !info?.isDirectory() || (process.getuid && info.uid !== process.getuid())) return undefined
  return real
}

/** The default account's home (and Codex's thread database home), canonical, as this Host's environment finds them. */
export async function defaultSessionHome(
  presetId: SharedSessionsPreset,
  home: string,
  inherited: (name: string) => string | undefined,
): Promise<SharedSessionsBinding> {
  const [configured, sqlite] = defaultAccountPaths(presetId, home, inherited)
  const homeDirectory = configured && (await ownCanonicalDirectory(configured))
  if (!homeDirectory || !isPrintableText(homeDirectory)) throw sharedUnavailable(presetId)
  if (presetId !== 'codex' || sqlite === undefined) return { presetId, home: homeDirectory }
  const sqliteHome = await ownCanonicalDirectory(sqlite)
  if (!sqliteHome || !isPrintableText(sqliteHome)) throw sharedUnavailable(presetId)
  return { presetId, home: homeDirectory, ...(sqliteHome !== homeDirectory ? { sqliteHome } : {}) }
}

/** Where a link points, canonical as far as it exists; never opens the target. */
async function linkTarget(path: string): Promise<string | undefined> {
  const raw = await readlink(path).catch(() => undefined)
  if (raw === undefined) return undefined
  const target = resolve(dirname(path), raw)
  const real = await realpath(target).catch(() => undefined)
  if (real) return real
  const parent = await realpath(dirname(target)).catch(() => undefined)
  return parent && join(parent, basename(target))
}

async function pointsToDefault(path: string, name: string, shared: SharedSessionsBinding): Promise<boolean> {
  const target = await linkTarget(path)
  if (!target) return false
  const expected = join(shared.home, name)
  return target === expected || target === (await realpath(expected).catch(() => expected))
}

/**
 * An existing account folder, by its entries' kinds only: nothing inside is opened. Shared: each listed entry it has is
 * a link to the same entry of the default home and no private entry is a link. Separate (`defaultHome`, when there is
 * one): none of its history links into the default home. Links elsewhere, such as a config kept in a dotfiles repo, stay.
 */
export async function checkSessionHistoryFolder(
  path: string,
  presetId: SharedSessionsPreset,
  shared: SharedSessionsBinding | undefined,
  defaultHome?: SharedSessionsBinding,
): Promise<void> {
  const entries = await readdir(path).catch(() => {
    throw new AppError(400, 'agent-account-directory', '请选择属于当前用户且已存在的账号配置目录')
  })
  const { linked } = SHARED_ENTRIES[presetId]
  for (const name of entries) {
    const info = await lstat(join(path, name)).catch(() => undefined)
    if (!info) continue
    if (shared && privateEntry(presetId, name)) {
      if (info.isSymbolicLink())
        throw new AppError(409, 'agent-account-shared-link', '这个文件夹的登录或私有数据链接到了别处，不能共用会话记录。')
      continue
    }
    if (!linked.includes(name)) continue
    if (!shared) {
      const target = info.isSymbolicLink() && defaultHome ? await linkTarget(join(path, name)) : undefined
      if (target && defaultHome && isInsidePath(target, defaultHome.home))
        throw new AppError(409, 'agent-account-shared-history', `这个文件夹的 ${name} 链接到默认账号，请选择共用会话记录。`)
      continue
    }
    if (!info.isSymbolicLink())
      throw new AppError(409, 'agent-account-own-history', `这个文件夹的 ${name} 是自己的记录，只能作为完全独立的账号添加。`)
    if (!(await pointsToDefault(join(path, name), name, shared)))
      throw new AppError(
        409,
        'agent-account-shared-link',
        `这个文件夹的 ${name} 没有链接到默认 ${SHARED_NAME[presetId]}，只能作为完全独立的账号添加。`,
      )
  }
}

/**
 * Called only inside the confirmed, audited write: links each listed entry the folder lacks to the default home, creating
 * a missing store directory there first. Returns the links it made, which a failed write removes again.
 */
export async function linkSessionHistory(path: string, shared: SharedSessionsBinding): Promise<string[]> {
  const { linked, create, dangling } = SHARED_ENTRIES[shared.presetId]
  const made: string[] = []
  try {
    for (const name of linked) {
      const link = join(path, name)
      if (await directoryEntry(link)) continue
      const target = join(shared.home, name)
      if (!(await directoryEntry(target))) {
        if (create.includes(name)) await mkdir(target, { mode: 0o700 }).catch(() => undefined)
        else if (!dangling.includes(name)) continue
      }
      const kind = await lstat(target).catch(() => undefined)
      if (create.includes(name) && !kind?.isDirectory()) throw new Error('store missing')
      await symlink(target, link, kind?.isDirectory() ? 'dir' : 'file')
      made.push(link)
    }
  } catch {
    await unlinkSessionHistory(made)
    throw new AppError(409, 'agent-account-directory', '无法在账号目录中链接默认账号的会话记录。')
  }
  return made
}

/** Removes only the links themselves; their targets in the default home are never followed. */
export async function unlinkSessionHistory(links: readonly string[]): Promise<void> {
  for (const link of links) {
    const info = await lstat(link).catch(() => undefined)
    if (info?.isSymbolicLink()) await unlink(link).catch(() => undefined)
  }
}
