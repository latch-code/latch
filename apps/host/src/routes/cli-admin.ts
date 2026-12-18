import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import {
  AGENT_PRESETS,
  PROVIDER_KINDS,
  isLocalListener,
  type ProviderKind,
  type RemoteBrowseEntry,
  type RemoteBrowseResult,
  type RemoteBrowseRoot,
  type RemoteHarnessEntry,
  type RemoteProviderSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { json, jsonBody, safeDecode } from '../http-util.ts'
import { checkFolderCandidate, isPrintableText, PROJECT_FOLDER_LIMIT, type FolderGuardContext } from '../paths.ts'
import type { FolderRefusal } from '../projects.ts'
import { CONFIG_BODY_LIMIT, type Caller, type RouteContext, type RouteModule } from './registry.ts'

const BROWSE_DEFAULT_LIMIT = 500
const BROWSE_MAX_LIMIT = 1_000
const PATH_LIMIT = 4096
const PROVIDER_ID = /^[A-Za-z0-9_-]{1,64}$/u
const MODEL_ID = /^[^\u0000-\u001f\u007f]{1,256}$/u
const PRESET_IDS = new Set(AGENT_PRESETS.map(preset => preset.id))

const browseSchema = z.strictObject({
  path: z.string().min(1).max(PATH_LIMIT).optional(),
  showHidden: z.boolean().optional(),
  limit: z.number().int().min(1).max(BROWSE_MAX_LIMIT).optional(),
})

const cliProjectCreateSchema = z.strictObject({
  paths: z.array(z.string().min(1).max(PATH_LIMIT)).min(1).max(PROJECT_FOLDER_LIMIT),
  name: z.string().trim().min(1).max(80).optional(),
})

const cliProjectFoldersSchema = z.strictObject({
  paths: z.array(z.string().min(1).max(PATH_LIMIT)).min(1).max(PROJECT_FOLDER_LIMIT),
})

const cliCloneSchema = z.strictObject({
  url: z.string().trim().min(1).max(2048),
  parent: z.string().min(1).max(PATH_LIMIT),
})

const cliHarnessEnableSchema = z.strictObject({
  presetId: z.string().min(1).max(64),
})

const cliProviderAddSchema = z.strictObject({
  id: z.string().regex(PROVIDER_ID).optional(),
  presetId: z.string().regex(PROVIDER_ID).optional(),
  name: z.string().trim().min(1).max(80),
  kind: z.enum(PROVIDER_KINDS as readonly [ProviderKind, ...ProviderKind[]]),
  baseURL: z.string().trim().min(1).max(2048),
  apiKey: z.string().max(8192).optional(),
  models: z.array(z.string().regex(MODEL_ID)).max(256).default([]),
  defaultModel: z.string().regex(MODEL_ID).optional(),
  confirmOrigin: z.boolean().optional(),
  expectedOrigin: z.string().min(1).max(512).optional(),
})

const cliProviderKeySchema = z.strictObject({
  apiKey: z.string().min(1).max(8192),
  confirmOrigin: z.boolean().optional(),
  expectedOrigin: z.string().min(1).max(512).optional(),
})

export interface CliAdminRouteDeps {
  home?: () => string
  workspaceRoot: string
  workspaceGuard: FolderGuardContext
  listProjects: () => Promise<WorkspaceInfo[]>
  createProject: (
    caller: Caller,
    input: { paths: string[]; name?: string },
  ) => Promise<{ workspace: WorkspaceInfo; refused: FolderRefusal[] }>
  addProjectFolders: (
    caller: Caller,
    id: string,
    input: { paths: string[] },
  ) => Promise<{ workspace: WorkspaceInfo; refused: FolderRefusal[] }>
  removeProject: (caller: Caller, id: string, res: import('node:http').ServerResponse) => Promise<void>
  cloneProject: (caller: Caller, input: { url: string; parent: string }) => Promise<{ clone: unknown }>
  getClone: (id: string) => unknown
  listHarnesses: (recheck: boolean) => Promise<RemoteHarnessEntry[]>
  enablePresetHarness: (caller: Caller, presetId: string) => Promise<{ harness: RemoteHarnessEntry }>
  disableHarness: (caller: Caller, id: string, res: import('node:http').ServerResponse) => Promise<void>
  listProviders: () => RemoteProviderSummary[]
  addProvider: (
    caller: Caller,
    input: z.infer<typeof cliProviderAddSchema>,
    res: import('node:http').ServerResponse,
  ) => Promise<RemoteProviderSummary>
  setProviderKey: (
    caller: Caller,
    id: string,
    input: z.infer<typeof cliProviderKeySchema>,
    res: import('node:http').ServerResponse,
  ) => Promise<RemoteProviderSummary>
  removeProvider: (caller: Caller, id: string, res: import('node:http').ServerResponse) => Promise<void>
}

function expandHome(raw: string, home: string): string {
  if (raw === '~') return home
  if (raw.startsWith('~/')) return join(home, raw.slice(2))
  return raw
}

function assertNoControlChars(value: string, label: string): void {
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    throw new AppError(400, 'invalid-input', `${label}不能包含换行或控制字符`)
  }
}

async function isGitDirectory(dirPath: string): Promise<boolean> {
  try {
    await lstat(join(dirPath, '.git'))
    return true
  } catch {
    return false
  }
}

async function browseDirectory(
  input: z.infer<typeof browseSchema>,
  deps: Pick<CliAdminRouteDeps, 'home' | 'workspaceGuard' | 'listProjects'>,
): Promise<RemoteBrowseResult> {
  const homeDir = await realpath((deps.home ?? homedir)()).catch(() => (deps.home ?? homedir)())
  const requested = input.path ? expandHome(input.path.trim(), homeDir) : homeDir
  if (!requested || requested.includes('\0') || !isPrintableText(requested)) {
    throw new AppError(400, 'invalid-path', '目录路径无效')
  }
  let resolvedPath: string
  try {
    resolvedPath = await realpath(requested)
  } catch {
    throw new AppError(404, 'path-not-found', '找不到该目录')
  }
  let dirStat
  try {
    dirStat = await stat(resolvedPath)
  } catch {
    throw new AppError(404, 'path-not-found', '找不到该目录')
  }
  if (!dirStat.isDirectory()) {
    throw new AppError(400, 'not-a-directory', '目标路径不是目录')
  }

  let dirents
  try {
    dirents = await readdir(resolvedPath, { withFileTypes: true })
  } catch {
    throw new AppError(403, 'path-unreadable', '无法读取该目录')
  }

  const workspaces = await deps.listProjects()
  const projectByPath = new Map<string, string>()
  const parentCandidates = new Set<string>()
  for (const workspace of workspaces) {
    if (workspace.id === 'default') continue
    const canonical = await realpath(workspace.path).catch(() => workspace.path)
    projectByPath.set(canonical, workspace.id)
    const parent = dirname(canonical)
    if (parent && parent !== homeDir && parent !== '/') parentCandidates.add(parent)
  }

  const showHidden = input.showHidden === true
  const limit = input.limit ?? BROWSE_DEFAULT_LIMIT
  const entries: RemoteBrowseEntry[] = []
  let truncated = false

  const sorted = [...dirents].sort((left, right) => left.name.localeCompare(right.name, 'en', { sensitivity: 'base' }))
  for (const dirent of sorted) {
    if (!showHidden && dirent.name.startsWith('.')) continue
    if (!isPrintableText(dirent.name)) continue

    let kind: 'dir' | 'symlink-dir' | undefined
    const entryPath = join(resolvedPath, dirent.name)
    if (dirent.isDirectory()) {
      kind = 'dir'
    } else if (dirent.isSymbolicLink()) {
      const targetStat = await stat(entryPath).catch(() => undefined)
      if (targetStat?.isDirectory()) kind = 'symlink-dir'
    }
    if (!kind) continue

    if (entries.length >= limit) {
      truncated = true
      break
    }

    const canonicalEntry = kind === 'symlink-dir' ? await realpath(entryPath).catch(() => entryPath) : entryPath
    const projectId = projectByPath.get(canonicalEntry)
    const [gitRepo, verdict] = await Promise.all([
      isGitDirectory(canonicalEntry),
      checkFolderCandidate(canonicalEntry, deps.workspaceGuard, { added: true, readable: false }),
    ])

    entries.push({
      name: dirent.name,
      path: entryPath,
      kind,
      ...(gitRepo ? { isGitRepo: true as const } : {}),
      ...(projectId ? { projectId } : {}),
      ...(!verdict.ok ? { refusedCode: verdict.error.code, refusedReason: verdict.error.message } : {}),
    })
  }

  const roots: RemoteBrowseRoot[] = [{ label: '~', path: homeDir }]
  for (const parent of [...parentCandidates].slice(0, 6)) {
    roots.push({ label: parent.startsWith(`${homeDir}/`) ? `~/${parent.slice(homeDir.length + 1)}` : parent, path: parent })
  }
  if (homeDir !== '/') roots.push({ label: '/', path: '/' })

  const parentDir = dirname(resolvedPath)
  return {
    path: resolvedPath,
    parent: parentDir === resolvedPath ? null : parentDir,
    home: homeDir,
    roots,
    entries,
    ...(truncated ? { truncated: true as const } : {}),
    source: 'latch',
  }
}

/**
 * Local `host.sock` CLI-only administration routes: never reachable over HTTP/HTTPS/loopback or by authenticated remote
 * devices. Sensitive mutations still verify no full-access (L3) session is active before applying.
 */
export function createCliAdminRoutes(context: RouteContext, deps: CliAdminRouteDeps): RouteModule {
  async function assertNoActiveL3(): Promise<void> {
    const blocking = await context.presence.activeBlockingTasks()
    if (blocking.length > 0) {
      throw new AppError(409, 'presence-blocked', '有完全访问会话正在运行或等你处理。请等它结束后再试。')
    }
  }

  return {
    async route({ req, res, caller, path, method }) {
      if (!path.startsWith('/link/api/cli/')) return false
      if (!isLocalListener(caller.connection.listener)) throw new AppError(404, 'not-found', '接口不存在')
      if (caller.device) throw new AppError(403, 'cli-only', '该命令只能从本机命令行调用')

      if (path === '/link/api/cli/fs/browse' && method === 'POST') {
        const input = browseSchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        json(res, await browseDirectory(input, deps))
        return true
      }

      if (path === '/link/api/cli/projects' && method === 'GET') {
        json(res, { workspaces: await deps.listProjects(), defaultDir: deps.workspaceRoot })
        return true
      }

      if (path === '/link/api/cli/projects' && method === 'POST') {
        const input = cliProjectCreateSchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        await assertNoActiveL3()
        const result = await deps.createProject(caller, {
          paths: input.paths,
          ...(input.name !== undefined ? { name: input.name } : {}),
        })
        context.refresh()
        json(res, result, 201)
        return true
      }

      if (path === '/link/api/cli/projects/clone' && method === 'POST') {
        const input = cliCloneSchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        await assertNoActiveL3()
        const result = await deps.cloneProject(caller, input)
        json(res, result, 202)
        return true
      }

      const cloneStatusMatch = /^\/link\/api\/cli\/projects\/clone\/([0-9a-f-]{36})$/u.exec(path)
      if (cloneStatusMatch && method === 'GET') {
        json(res, { clone: deps.getClone(cloneStatusMatch[1]!) })
        return true
      }

      const projectFoldersMatch = /^\/link\/api\/cli\/projects\/([^/]+)\/folders$/u.exec(path)
      if (projectFoldersMatch && method === 'POST') {
        const id = safeDecode(projectFoldersMatch[1]!)
        const input = cliProjectFoldersSchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        await assertNoActiveL3()
        const result = await deps.addProjectFolders(caller, id, input)
        context.refresh()
        json(res, result)
        return true
      }

      const projectMatch = /^\/link\/api\/cli\/projects\/([^/]+)$/u.exec(path)
      if (projectMatch && method === 'DELETE') {
        const id = safeDecode(projectMatch[1]!)
        await deps.removeProject(caller, id, res)
        context.refresh()
        json(res, { ok: true })
        return true
      }

      if (path === '/link/api/cli/harnesses' && method === 'GET') {
        const recheck = new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('recheck') === '1'
        json(res, { harnesses: await deps.listHarnesses(recheck) })
        return true
      }

      if (path === '/link/api/cli/harnesses/enable' && method === 'POST') {
        const input = cliHarnessEnableSchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        if (!PRESET_IDS.has(input.presetId)) {
          throw new AppError(400, 'invalid-preset', '只能启用官方预置的 Harness')
        }
        await assertNoActiveL3()
        const result = await deps.enablePresetHarness(caller, input.presetId)
        context.refresh()
        json(res, result)
        return true
      }

      const harnessDisableMatch = /^\/link\/api\/cli\/harnesses\/([^/]+)\/disable$/u.exec(path)
      if (harnessDisableMatch && method === 'POST') {
        const id = safeDecode(harnessDisableMatch[1]!)
        await deps.disableHarness(caller, id, res)
        context.refresh()
        json(res, { ok: true })
        return true
      }

      if (path === '/link/api/cli/providers' && method === 'GET') {
        json(res, { providers: deps.listProviders() })
        return true
      }

      if (path === '/link/api/cli/providers' && method === 'POST') {
        const input = cliProviderAddSchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        if (input.apiKey !== undefined) assertNoControlChars(input.apiKey, 'API Key')
        await assertNoActiveL3()
        const provider = await deps.addProvider(caller, input, res)
        context.refresh()
        json(res, { provider }, 201)
        return true
      }

      const providerKeyMatch = /^\/link\/api\/cli\/providers\/([^/]+)\/key$/u.exec(path)
      if (providerKeyMatch && method === 'POST') {
        const id = safeDecode(providerKeyMatch[1]!)
        const input = cliProviderKeySchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        assertNoControlChars(input.apiKey, 'API Key')
        await assertNoActiveL3()
        const provider = await deps.setProviderKey(caller, id, input, res)
        context.refresh()
        json(res, { provider })
        return true
      }

      const providerMatch = /^\/link\/api\/cli\/providers\/([^/]+)$/u.exec(path)
      if (providerMatch && method === 'DELETE') {
        const id = safeDecode(providerMatch[1]!)
        await deps.removeProvider(caller, id, res)
        context.refresh()
        json(res, { ok: true })
        return true
      }

      throw new AppError(404, 'not-found', '接口不存在')
    },
  }
}
