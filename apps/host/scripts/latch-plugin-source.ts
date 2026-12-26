import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type {
  PluginCatalogCheckResult,
  PluginCatalogPreview,
  PluginExternalFind,
  PluginExternalPreview,
  PluginMarketplaceInstallation,
  PluginNpmPreview,
  PluginPackageBundle,
  PluginPackageDetail,
  PluginPackageReview,
  PluginPackageSummary,
} from '@latch-code/protocol'
import type { RunPluginCommandInput } from './latch-plugin-admin.ts'

export class PluginCliError extends Error {}

export const PLUGIN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u
const SCOPED_NPM_PATTERN = /^@[a-z0-9-~][a-z0-9-._~]*\/[a-z0-9-._~]+(?:@[^\s/]+)?$/iu
const VERSIONED_NPM_PATTERN = /^[a-z0-9-~][a-z0-9-._~]*@[^\s/:]+$/iu
const GITHUB_SHORTHAND_PATTERN = /^([A-Za-z\d-]{1,39})\/([A-Za-z\d_.-]{1,100})(?:#([A-Za-z\d_/.-]{1,180}))?$/u
const MANIFEST_FILENAMES = new Set(['latch-plugin.json', 'latch-app.json', 'latch.catalog.json'])

export interface ResolvedPluginCandidate {
  pluginId: string
  revision: string
  bundle: PluginPackageBundle
  review: PluginPackageReview
  installed?: PluginMarketplaceInstallation
  updateAvailable?: boolean
  /** Catalog and external previews compare both the origin and the draft on the Host. */
  currentRelease?: boolean
  stageDraft: () => Promise<{ package: PluginPackageDetail }>
}

function resolveLocalPath(cwd: string, raw: string): string {
  if (raw === '~') return homedir()
  if (raw.startsWith('~/')) return join(homedir(), raw.slice(2))
  return resolve(cwd, raw)
}

function looksLikeExplicitPath(raw: string): boolean {
  return (
    raw === '.'
    || raw === '..'
    || raw === '~'
    || raw.startsWith('/')
    || raw.startsWith('./')
    || raw.startsWith('../')
    || raw.startsWith('~/')
  )
}

function isAutoNpmTarget(raw: string): boolean {
  if (raw.startsWith('npm:')) return true
  if (looksLikeExplicitPath(raw) || /^(?:https?|ssh):\/\//iu.test(raw) || /^git@[^:]+:/iu.test(raw) || raw.startsWith('github:')) {
    return false
  }
  return SCOPED_NPM_PATTERN.test(raw) || VERSIONED_NPM_PATTERN.test(raw)
}

/** Normalizes `github:owner/repo[#ref]` or `owner/repo[#ref]` to a canonical GitHub HTTPS URL for `external/find`. */
export function normalizeGithubShorthand(raw: string): string | undefined {
  if (raw.startsWith('github:')) {
    const body = raw.slice('github:'.length).trim()
    const treeMatch = /^([A-Za-z\d-]{1,39})\/([A-Za-z\d_.-]{1,100})\/tree\/([A-Za-z\d_/.-]{1,180})\/?$/u.exec(body)
    if (treeMatch) {
      return `https://github.com/${treeMatch[1]}/${treeMatch[2].replace(/\.git$/iu, '')}/tree/${treeMatch[3]}`
    }
    const shortMatch = GITHUB_SHORTHAND_PATTERN.exec(body)
    if (!shortMatch) throw new PluginCliError(`无效的 GitHub 插件来源：${raw}（示例：github:owner/repo 或 github:owner/repo#main）`)
    const [, owner, repo, ref] = shortMatch
    const cleanRepo = repo!.replace(/\.git$/iu, '')
    return ref ? `https://github.com/${owner}/${cleanRepo}/tree/${ref}` : `https://github.com/${owner}/${cleanRepo}`
  }
  const match = GITHUB_SHORTHAND_PATTERN.exec(raw)
  if (!match) return undefined
  const [, owner, repo, ref] = match
  const cleanRepo = repo!.replace(/\.git$/iu, '')
  return ref ? `https://github.com/${owner}/${cleanRepo}/tree/${ref}` : `https://github.com/${owner}/${cleanRepo}`
}

function parseNpmTarget(raw: string): { name: string; version?: string } {
  const trimmed = raw.startsWith('npm:') ? raw.slice(4).trim() : raw.trim()
  if (!trimmed) throw new PluginCliError('请提供 npm 包名，例如 @scope/name 或 @scope/name@1.0.0')
  const slash = trimmed.startsWith('@') ? trimmed.indexOf('/') : -1
  const at = trimmed.indexOf('@', slash > 0 ? slash + 1 : 1)
  if (at < 0) return { name: trimmed }
  const name = trimmed.slice(0, at)
  const version = trimmed.slice(at + 1)
  if (!name || !version) throw new PluginCliError(`无效的 npm 包标识：${raw}`)
  return { name, version }
}

async function resolveExternalCandidate(
  api: RunPluginCommandInput['api'],
  selector: { input: string } | { pluginId: string },
  wantedId: string | undefined,
): Promise<ResolvedPluginCandidate> {
  const found = (await api('POST', 'cli/plugin-packages/external/find', selector, 60_000)) as PluginExternalFind
  const chosen =
    typeof wantedId === 'string'
      ? found.packages.find(entry => entry.id === wantedId)
      : found.packages.length === 1
        ? found.packages[0]
        : undefined
  if (!chosen) {
    if (typeof wantedId === 'string') {
      throw new PluginCliError(`来源中没有找到插件 ${wantedId}（可用：${found.packages.map(p => p.id).join('、') || '无'}）`)
    }
    throw new PluginCliError(`该来源包含多个插件（${found.packages.map(p => p.id).join('、')}），请用 --plugin-id <ID> 指定要安装哪一个`)
  }
  const preview = (await api(
    'POST',
    'cli/plugin-packages/external/preview',
    { token: found.token, path: chosen.path },
    60_000,
  )) as PluginExternalPreview
  const pluginId = preview.bundle.manifest.id
  return {
    pluginId,
    revision: preview.revision,
    bundle: preview.bundle,
    review: preview.review,
    currentRelease: preview.updateStatus === 'current',
    ...(preview.installed ? { installed: preview.installed } : {}),
    ...(preview.updateAvailable !== undefined ? { updateAvailable: preview.updateAvailable } : {}),
    stageDraft: () =>
      api(
        'POST',
        'cli/plugin-packages/external/stage',
        {
          requestId: randomUUID(),
          token: preview.token,
          revision: preview.revision,
          ...(preview.installed ? { update: { installId: preview.installed.installId, baseRevision: preview.installed.revision } } : {}),
        },
        60_000,
      ) as Promise<{ package: PluginPackageDetail }>,
  }
}

async function resolveNpmCandidate(
  api: RunPluginCommandInput['api'],
  parsed: { name: string; version?: string },
  options: { registry?: string; pluginId?: string; replaceDraft?: string },
): Promise<ResolvedPluginCandidate> {
  const preview = (await api(
    'POST',
    'cli/plugin-packages/npm/preview',
    {
      name: parsed.name,
      ...(parsed.version ? { version: parsed.version } : {}),
      ...(options.pluginId ? { pluginId: options.pluginId } : {}),
      ...(options.registry ? { registry: options.registry } : {}),
    },
    60_000,
  )) as PluginNpmPreview
  const pluginId = preview.bundle.manifest.id
  return {
    pluginId,
    revision: preview.revision,
    bundle: preview.bundle,
    review: preview.review,
    ...(preview.installed ? { installed: preview.installed } : {}),
    ...(preview.updateAvailable !== undefined ? { updateAvailable: preview.updateAvailable } : {}),
    stageDraft: () =>
      api(
        'POST',
        'cli/plugin-packages/npm/stage',
        {
          requestId: randomUUID(),
          release: preview.release,
          revision: preview.revision,
          ...(preview.installed
            ? {
                update: {
                  pluginId,
                  installId: preview.installed.installId,
                  baseRevision: preview.installed.revision,
                  ...(preview.installed.modified && options.replaceDraft === preview.installed.revision ? { replaceLocalDraft: true } : {}),
                },
              }
            : {}),
        },
        60_000,
      ) as Promise<{ package: PluginPackageDetail }>,
  }
}

async function resolveCatalogCandidate(api: RunPluginCommandInput['api'], targetId: string): Promise<ResolvedPluginCandidate> {
  const preview = (await api('POST', 'cli/plugin-packages/catalog/preview', { pluginId: targetId }, 60_000)) as PluginCatalogPreview
  const pluginId = preview.bundle.manifest.id
  const revision = preview.review.revision
  return {
    pluginId,
    revision,
    bundle: preview.bundle,
    review: preview.review,
    currentRelease: preview.updateStatus === 'current',
    ...(preview.installed ? { installed: preview.installed } : {}),
    ...(preview.updateAvailable !== undefined ? { updateAvailable: preview.updateAvailable } : {}),
    stageDraft: () =>
      api(
        'POST',
        'cli/plugin-packages/catalog/stage',
        {
          requestId: randomUUID(),
          pluginId,
          revision,
          ...(preview.installed ? { update: { installId: preview.installed.installId, baseRevision: preview.installed.revision } } : {}),
        },
        60_000,
      ) as Promise<{ package: PluginPackageDetail }>,
  }
}

export async function resolveSourceCandidate(
  input: Pick<RunPluginCommandInput, 'api' | 'flags' | 'io'>,
  target: string,
): Promise<ResolvedPluginCandidate> {
  const { api, flags, io } = input
  const registryFlag = flags.get('--registry')
  const pluginIdFlag = flags.get('--plugin-id')
  const wantedId = typeof pluginIdFlag === 'string' ? pluginIdFlag : undefined

  if (flags.has('--npm') || isAutoNpmTarget(target)) {
    const parsed = parseNpmTarget(target)
    return resolveNpmCandidate(api, parsed, {
      ...(typeof registryFlag === 'string' ? { registry: registryFlag } : {}),
      ...(wantedId ? { pluginId: wantedId } : {}),
    })
  }

  // Bare IDs and GitHub shorthands must resolve the same way in every working directory.
  if (PLUGIN_ID_PATTERN.test(target)) return resolveCatalogCandidate(api, target)
  const githubUrl = normalizeGithubShorthand(target)
  if (githubUrl || /^(?:https?|ssh):\/\//iu.test(target) || /^git@[^:]+:/iu.test(target)) {
    return resolveExternalCandidate(api, { input: githubUrl ?? target }, wantedId)
  }

  const manifest = MANIFEST_FILENAMES.has(basename(target).toLowerCase())
  if (looksLikeExplicitPath(target) || manifest || /\.json$/iu.test(target)) {
    const path = resolveLocalPath(io.cwd, target)
    // The Host checks links, protected directories, file sizes and secrets for both directories and bundles.
    return resolveExternalCandidate(api, { input: manifest ? dirname(path) : path }, wantedId)
  }
  throw new PluginCliError('无法识别的插件来源。请使用官方 ID、npm 包、Git 地址或显式本地路径（如 ./dir）。')
}

/** Each update or inspection checks the official source at most once, even for a batch. */
export function updateResolver(api: RunPluginCommandInput['api']) {
  let refreshed = false
  return async (record: PluginPackageSummary, replaceDraft = false) => {
    if (record.catalog) {
      if (!refreshed) {
        const result = (await api('POST', 'cli/plugin-packages/catalog/check', { force: true }, 60_000)) as PluginCatalogCheckResult
        if (result.failure) throw new PluginCliError(`未能检查官方目录（${result.failure.code}），请稍后重试。`)
        refreshed = true
      }
      return resolveCatalogCandidate(api, record.id)
    }
    if (record.npm) {
      return resolveNpmCandidate(
        api,
        { name: record.npm.name },
        { registry: record.npm.registry, pluginId: record.id, ...(replaceDraft ? { replaceDraft: record.revision } : {}) },
      )
    }
    if (record.external) return resolveExternalCandidate(api, { pluginId: record.id }, record.id)
    throw new PluginCliError(`插件 ${record.id} 没有可追踪的来源，请先导出并处理本地草稿。`)
  }
}
