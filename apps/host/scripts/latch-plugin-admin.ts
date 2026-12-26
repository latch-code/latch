import { randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type {
  PluginBuild,
  PluginCatalogCheckResult,
  PluginCatalogPreview,
  PluginExternalFind,
  PluginExternalPreview,
  PluginInfo,
  PluginMarketplaceInstallation,
  PluginNpmPreview,
  PluginPackageBundle,
  PluginPackageDetail,
  PluginPackageReview,
  PluginPackageSummary,
  PluginServiceLogs,
  PluginServiceView,
  PluginSettingField,
  PluginSettingValue,
  PluginSettingsView,
  PluginToolTrust,
  PluginToolTrustItem,
} from '@latch-code/protocol'
import { escapeSecurityText } from '@latch-code/protocol'

export class PluginCliError extends Error {}

export const PLUGIN_USAGE = `  plugin list [--json]                     列出已安装的自定义插件与内置/启动插件（Host 运行中）
  plugin catalog [--refresh] [--json]      查看或刷新官方插件目录（Host 运行中）
  plugin add <来源> [--npm] [--registry <地址>] [--plugin-id <ID>] [--expect-revision <SHA256>] [--yes] [--json]
                                           添加并启用插件（别名：plugin install）。<来源> 支持官方目录 ID（如 lark）、
                                           npm 包（@scope/pkg、pkg@1.2.0 或 npm:pkg）、GitHub 简写（owner/repo[#分支]
                                           或 github:owner/repo）、Git HTTPS/SSH 地址、本地插件目录（. 或 ./dir）及
                                           .latch-plugin.json 插件包；非交互环境安装含代码或新增能力的插件须同时指定
                                           --yes 与 --expect-revision <64位哈希>
  plugin inspect <来源或ID> [--npm] [--registry <地址>] [--plugin-id <ID>] [--json]
                                           预审插件的修订哈希、代码入口、工具与隔离页能力（不写入或安装）
  plugin update [<插件 ID>] [--replace-local-draft] [--expect-revision <SHA256>] [--yes] [--json]
                                           按原来源更新，保留启停状态。批量更新跳过草稿；替换 npm 本地修改须指定 ID 和 --replace-local-draft
  plugin enable <插件 ID> [--json]          启用已安装的插件（Host 运行中）
  plugin disable <插件 ID> [--json]         停用运行中的插件（Host 运行中）
  plugin remove <插件 ID> [--delete-data] [--yes] [--json]
                                           卸载自定义插件（别名：plugin uninstall），默认保留页面数据（加 --delete-data 一并删除）
  plugin settings <插件 ID> [--json]        查看插件声明的设置项与当前状态（秘密仅显示是否已设置）
  plugin set <插件 ID> [<键>=<值>…] [--clear <键>] [--secret-stdin <键>] [--json]
                                           修改插件设置；秘密字段必须使用 --secret-stdin <键> 从标准输入读取
  plugin trust <插件 ID> [<工具名> <ask|session|auto> | --reset] [--json]
                                           查看或调整插件工具的默认审批级别（ask 每次确认、session 按会话、auto 不再询问）
  plugin service <插件 ID> [<服务 ID> [logs|restart|port]] [--json]
                                           查看插件托管服务状态、读取脱敏日志、重启服务或更换回环端口
`

const PLUGIN_BUNDLE_MAX_BYTES = 8 * 1024 * 1024 + 65_536
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u
const REVISION_PATTERN = /^[a-f0-9]{64}$/u
const SCOPED_NPM_PATTERN = /^@[a-z0-9-~][a-z0-9-._~]*\/[a-z0-9-._~]+(?:@[^\s/]+)?$/iu
const VERSIONED_NPM_PATTERN = /^[a-z0-9-~][a-z0-9-._~]*@[^\s/:]+$/iu
const GITHUB_SHORTHAND_PATTERN = /^([A-Za-z\d-]{1,39})\/([A-Za-z\d_.-]{1,100})(?:#([A-Za-z\d_/.-]{1,180}))?$/u
const MANIFEST_FILENAMES = new Set(['latch-plugin.json', 'latch-app.json', 'latch.catalog.json'])
const TOOL_TRUST_LEVELS = new Set<PluginToolTrust>(['ask', 'session', 'auto'])

interface PluginCliIO {
  cwd: string
  stdin: { isTTY?: boolean }
  stderr: { write(text: string): unknown }
  readSecret(prompt: string): Promise<string>
  confirm?(prompt: string): Promise<boolean>
}

export interface RunPluginCommandInput {
  command: string | undefined
  rest: string[]
  flags: Map<string, string | true>
  io: PluginCliIO
  out: (text: string) => void
  table: (rows: string[][]) => string
  api: (method: string, path: string, body?: unknown, timeoutMs?: number) => Promise<unknown>
}

interface ResolvedPluginCandidate {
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

function pagesNeedBuild(bundle: PluginPackageBundle): boolean {
  return (bundle.manifest.apps ?? []).some(app => /\.tsx?$/iu.test(app.entry))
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

function formatReviewLines(bundle: PluginPackageBundle, review: PluginPackageReview): string[] {
  const versionText = review.comparison ? `v${review.comparison.version} → v${review.version}` : `v${review.version}`
  const lines = [
    `插件：${escapeSecurityText(bundle.manifest.name)} (${bundle.manifest.id}) ${escapeSecurityText(versionText)}`,
    `完整修订摘要：${review.revision}`,
  ]
  if (review.executionHash) lines.push(`可执行内容摘要：${review.executionHash}`)
  if (review.hostModules.length > 0) lines.push(`Host 模块（${review.hostModules.length}）：${review.hostModules.join('、')}`)
  if (review.toolNames.length > 0) lines.push(`声明工具（${review.toolNames.length}）：${review.toolNames.join('、')}`)
  if (review.panels.length > 0) lines.push(`React 会话面板（${review.panels.length}）：${review.panels.map(p => p.title).join('、')}`)
  if (review.pages.length > 0) {
    const pageSummary = review.pages
      .map(page => {
        const caps = Object.keys(page.capabilities)
        return `${page.id}${caps.length ? ` [${caps.join(', ')}]` : ''}`
      })
      .join('；')
    lines.push(`隔离页面（${review.pages.length}）：${pageSummary}`)
  }
  if (review.skills.length > 0) lines.push(`技能（${review.skills.length}）：${review.skills.map(s => s.name).join('、')}`)
  if ((bundle.manifest.services ?? []).length > 0) {
    lines.push(`托管服务（${bundle.manifest.services!.length}）：${bundle.manifest.services!.map(s => s.id).join('、')}`)
  }
  if (review.findings.length > 0) {
    lines.push(`源码静态线索：${review.findings.map(f => f.kind).join('、')}`)
  }
  if (review.adoptsData) lines.push('注意：应用将接管之前删除的同标识插件保留的页面数据。')
  return lines
}

function checkExpectedRevision(flags: RunPluginCommandInput['flags'], revision: string): void {
  const expectRevision = flags.get('--expect-revision')
  if (expectRevision !== undefined) {
    if (typeof expectRevision !== 'string' || !REVISION_PATTERN.test(expectRevision)) {
      throw new PluginCliError('--expect-revision 必须是 64 位小写十六进制 SHA-256 摘要')
    }
    if (expectRevision !== revision) {
      throw new PluginCliError(`待安装修订摘要 ${revision} 与 --expect-revision ${expectRevision} 不一致，已中止`)
    }
  }
}

async function confirmPluginInstall(
  input: Pick<RunPluginCommandInput, 'flags' | 'io' | 'out'>,
  bundle: PluginPackageBundle,
  review: PluginPackageReview,
  actionWord = '安装并启用',
): Promise<void> {
  checkExpectedRevision(input.flags, review.revision)
  const jsonMode = input.flags.has('--json')
  if (!jsonMode) {
    for (const line of formatReviewLines(bundle, review)) input.out(line)
  }
  if (input.flags.has('--yes')) {
    if (!input.io.stdin.isTTY && review.confirmationRequired && !input.flags.has('--expect-revision')) {
      throw new PluginCliError(`此插件包含可信代码或新增能力，非交互环境须核对后显式传入 --yes --expect-revision ${review.revision}`)
    }
    return
  }
  if (!input.io.stdin.isTTY || !input.io.confirm) {
    const extra = review.confirmationRequired ? ` --expect-revision ${review.revision}` : ''
    throw new PluginCliError(`非交互环境请先运行 plugin inspect 核对审阅信息，再使用 --yes${extra} 确认`)
  }
  const ok = await input.io.confirm(
    review.confirmationRequired
      ? `此插件包含可信本机代码或申请页面能力。确认${actionWord}「${escapeSecurityText(bundle.manifest.name)}」？[y/N] `
      : `确认${actionWord}「${escapeSecurityText(bundle.manifest.name)}」？[y/N] `,
  )
  if (!ok) throw new PluginCliError('已取消操作')
}

/** A slow marketplace lookup must not silently adopt a draft staged since the initial list as its overwrite base. */
function checkMarketplacePreview(record: PluginPackageSummary | undefined, candidate: ResolvedPluginCandidate): void {
  const { installed, review } = candidate
  if (!record && !installed && !review.installId && review.baseAppliedRevision === null) return
  if (
    !record
    || candidate.pluginId !== record.id
    || installed?.id !== record.id
    || installed.revision !== record.revision
    || !review.installId
    || installed.installId !== review.installId
    || review.baseAppliedRevision !== (record.appliedRevision ?? null)
  )
    throw new PluginCliError('插件草稿或安装记录已变化，请重新审阅。')
}

/** After an interrupted build or apply, a second stage would reject the exact release as not newer. */
function resumeDownload(existing: PluginPackageSummary | undefined, candidate: ResolvedPluginCandidate): boolean {
  if (!existing || existing.revision === existing.appliedRevision) return false
  if (existing.revision !== candidate.revision) throw new PluginCliError('这个插件有未应用的草稿。请先导出并处理草稿，再安装其他版本。')
  if (!existing.npm && !existing.catalog && !existing.external) return false
  const { installed, review } = candidate
  const source = review.source
  const sameRelease =
    source.kind === 'npm'
      ? existing.npm?.registry === source.registry && existing.npm.name === source.name && existing.npm.integrity === source.integrity
      : candidate.currentRelease
  if (!sameRelease || installed?.modified !== false)
    throw new PluginCliError('插件来源、安装记录或草稿已变化，已保留未应用的草稿。请重新审阅。')
  return true
}

async function stageBuildAndApply(
  api: RunPluginCommandInput['api'],
  candidate: ResolvedPluginCandidate,
  { updating, resume }: { updating?: PluginPackageSummary; resume?: boolean } = {},
): Promise<{ package: PluginPackageDetail }> {
  const staged = resume
    ? ((await api('GET', `cli/plugin-packages/${encodeURIComponent(candidate.pluginId)}`)) as { package: PluginPackageDetail })
    : await candidate.stageDraft()
  const stagedPkg = staged.package
  if (
    stagedPkg.id !== candidate.pluginId
    || stagedPkg.revision !== candidate.revision
    || stagedPkg.review.baseAppliedRevision !== candidate.review.baseAppliedRevision
    || (candidate.review.installId && stagedPkg.review.installId !== candidate.review.installId)
  ) {
    throw new PluginCliError('插件安装记录或已应用的版本发生变化，已停止应用。请重新审阅。')
  }
  if (pagesNeedBuild(stagedPkg.bundle)) {
    const { build } = (await api(
      'POST',
      `cli/plugin-packages/${encodeURIComponent(candidate.pluginId)}/build`,
      { requestId: randomUUID(), revision: stagedPkg.revision },
      75_000,
    )) as { build: PluginBuild }
    if (build.status !== 'ok') {
      const details = build.diagnostics
        .slice(0, 5)
        .map(d => `${d.file ? `${d.file}${d.line ? `:${d.line}` : ''}: ` : ''}${d.message}`)
        .join('\n  ')
      throw new PluginCliError(`插件页面构建失败（草稿已保留）：\n  ${details || build.status}`)
    }
  }
  return (await api(
    'POST',
    `cli/plugin-packages/${encodeURIComponent(candidate.pluginId)}/apply`,
    {
      requestId: randomUUID(),
      revision: stagedPkg.revision,
      baseAppliedRevision: candidate.review.baseAppliedRevision,
      ...(updating ? { expectedEnabled: updating.enabled } : {}),
      ...(stagedPkg.review.installId ? { reviewedInstallId: stagedPkg.review.installId } : {}),
    },
    60_000,
  )) as { package: PluginPackageDetail }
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

async function resolveSourceCandidate(
  input: Pick<RunPluginCommandInput, 'api' | 'flags' | 'io'>,
  target: string,
  existingById: ReadonlyMap<string, PluginPackageSummary>,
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

  const localPath =
    !/^(?:https?|ssh):\/\//iu.test(target) && !/^git@[^:]+:/iu.test(target) && !target.startsWith('github:')
      ? resolveLocalPath(io.cwd, target)
      : undefined
  const localCandidate = localPath ? await stat(localPath).catch(() => undefined) : undefined

  if (localCandidate?.isFile() && localPath) {
    if (MANIFEST_FILENAMES.has(basename(localPath).toLowerCase())) {
      return resolveExternalCandidate(api, { input: dirname(localPath) }, wantedId)
    }
    if (localPath.toLowerCase().endsWith('.json')) {
      if (localCandidate.size > PLUGIN_BUNDLE_MAX_BYTES) throw new PluginCliError('插件包文件超过 8 MiB 上限')
      let parsedBundle: unknown
      try {
        parsedBundle = JSON.parse(await readFile(localPath, 'utf8'))
      } catch {
        throw new PluginCliError(`无法解析 JSON 插件包文件：${target}`)
      }
      const reviewed = (await api('POST', 'cli/plugin-packages/review', { bundle: parsedBundle }, 30_000)) as {
        review: PluginPackageReview
      }
      const candidateBundle = parsedBundle as PluginPackageBundle
      const pluginId = candidateBundle.manifest.id
      const existing = existingById.get(pluginId)
      const review = existing
        ? {
            ...reviewed.review,
            baseAppliedRevision: existing.appliedRevision ?? null,
          }
        : reviewed.review
      return {
        pluginId,
        revision: review.revision,
        bundle: candidateBundle,
        review,
        stageDraft: () =>
          (existing
            ? api('PUT', `cli/plugin-packages/${encodeURIComponent(pluginId)}`, {
                requestId: randomUUID(),
                baseRevision: existing.revision,
                bundle: parsedBundle,
              })
            : api('POST', 'cli/plugin-packages', {
                requestId: randomUUID(),
                bundle: parsedBundle,
              })) as Promise<{ package: PluginPackageDetail }>,
      }
    }
  }

  if (localCandidate?.isDirectory() && localPath) {
    return resolveExternalCandidate(api, { input: localPath }, wantedId)
  }

  if (looksLikeExplicitPath(target)) {
    throw new PluginCliError(`找不到本地插件文件或目录：${target}`)
  }

  const githubUrl = normalizeGithubShorthand(target)
  if (githubUrl || /^(?:https?|ssh):\/\//iu.test(target) || /^git@[^:]+:/iu.test(target)) {
    return resolveExternalCandidate(api, { input: githubUrl ?? target }, wantedId)
  }

  if (!PLUGIN_ID_PATTERN.test(target)) {
    throw new PluginCliError(
      `无法识别的插件来源：${target}（支持官方目录 ID、@scope/pkg、owner/repo、Git 地址、本地目录或 .latch-plugin.json）`,
    )
  }
  return resolveCatalogCandidate(api, target)
}

function coerceSettingValue(field: PluginSettingField, raw: string): PluginSettingValue {
  if (field.type === 'secret') {
    throw new PluginCliError(`秘密字段 ${field.key} 不能写在命令行参数中，请改用 --secret-stdin ${field.key}`)
  }
  if (field.type === 'boolean') {
    if (raw === 'true' || raw === '1') return true
    if (raw === 'false' || raw === '0') return false
    throw new PluginCliError(`字段 ${field.key} 需要布尔值（true 或 false）`)
  }
  if (field.type === 'number') {
    const num = Number(raw)
    if (!Number.isFinite(num)) throw new PluginCliError(`字段 ${field.key} 需要有效数字`)
    return num
  }
  if (field.type === 'select' && field.options && !field.options.some(opt => opt.value === raw)) {
    throw new PluginCliError(`字段 ${field.key} 只接受：${field.options.map(opt => opt.value).join('、')}`)
  }
  return raw
}

const TRUST_LABELS: Record<PluginToolTrust, string> = {
  ask: 'ask（每次确认）',
  session: 'session（按会话）',
  auto: 'auto（不再询问）',
}

export async function runPluginCommand(input: RunPluginCommandInput): Promise<number> {
  const { command, rest, flags, io, out, table, api } = input
  const jsonMode = flags.has('--json')
  const replaceDraft = flags.has('--replace-local-draft')
  if (replaceDraft && (command !== 'update' || rest.length !== 1 || !rest[0]))
    throw new PluginCliError('--replace-local-draft 只适用于指定一个 npm 插件 ID 的更新。')

  if (command === 'list') {
    const [{ packages }, { plugins }] = (await Promise.all([api('GET', 'cli/plugin-packages'), api('GET', 'cli/plugins')])) as [
      { packages: PluginPackageSummary[] },
      { plugins: PluginInfo[] },
    ]
    if (jsonMode) {
      out(JSON.stringify({ packages, plugins }))
      return 0
    }
    const packageIds = new Set(packages.map(pkg => pkg.id))
    const rows: string[][] = [['ID', '名称', '版本', '类型', '状态']]
    for (const pkg of packages) {
      const state = pkg.unavailableReason
        ? `异常 (${pkg.unavailableReason})`
        : !pkg.appliedRevision
          ? '草稿未应用'
          : pkg.enabled
            ? pkg.state === 'update-available'
              ? '已启用（有待应用修改）'
              : '已启用'
            : '已停用'
      rows.push([pkg.id, pkg.name, pkg.appliedVersion ?? pkg.version, '自定义插件', state])
    }
    for (const plugin of plugins) {
      if (packageIds.has(plugin.id) || plugin.managed === 'provider' || plugin.managed === 'agent') continue
      const kind = plugin.managed === 'core' || plugin.builtIn ? '内置' : '启动加载'
      rows.push([plugin.id, plugin.name, plugin.version, kind, plugin.enabled ? '已启用' : '已停用'])
    }
    out(table(rows))
    return 0
  }

  if (command === 'catalog') {
    const result = (await api(
      'POST',
      'cli/plugin-packages/catalog/check',
      { ...(flags.has('--refresh') ? { force: true } : {}) },
      60_000,
    )) as PluginCatalogCheckResult
    if (jsonMode) {
      out(JSON.stringify(result))
      return 0
    }
    if (result.failure) {
      io.stderr.write(`警告：本次未能访问官方目录仓库（${result.failure.code}），以下为本机已缓存的目录。\n`)
    }
    if (result.plugins.length === 0) {
      out('官方插件目录为空或尚未读取成功。')
      return result.failure ? 1 : 0
    }
    out(
      table([
        ['ID', '名称', '版本', '类型', '状态'],
        ...result.plugins.map(item => [item.id, item.listing.zh.name, item.version, item.listing.zh.kind, item.updateStatus ?? '未安装']),
      ]),
    )
    return 0
  }

  if (command === 'inspect') {
    const target = rest[0]
    if (!target) throw new PluginCliError('请提供要预审的插件来源或已安装插件 ID')
    const { packages: existingList } = (await api('GET', 'cli/plugin-packages')) as { packages: PluginPackageSummary[] }
    const existingById = new Map(existingList.map(item => [item.id, item]))
    if (!flags.has('--npm') && PLUGIN_ID_PATTERN.test(target) && existingById.has(target)) {
      const localStat = await stat(resolveLocalPath(io.cwd, target)).catch(() => undefined)
      if (!localStat) {
        const { package: detail } = (await api('GET', `cli/plugin-packages/${encodeURIComponent(target)}`)) as {
          package: PluginPackageDetail
        }
        if (jsonMode) {
          out(
            JSON.stringify({
              pluginId: detail.id,
              revision: detail.revision,
              appliedRevision: detail.appliedRevision,
              review: detail.review,
            }),
          )
        } else {
          for (const line of formatReviewLines(detail.bundle, detail.review)) out(line)
        }
        return 0
      }
    }
    const candidate = await resolveSourceCandidate(input, target, existingById)
    if (jsonMode) {
      out(JSON.stringify({ pluginId: candidate.pluginId, revision: candidate.revision, review: candidate.review }))
    } else {
      for (const line of formatReviewLines(candidate.bundle, candidate.review)) out(line)
    }
    return 0
  }

  if (command === 'add' || command === 'install') {
    const target = rest[0]
    if (!target) {
      throw new PluginCliError('请提供要添加的插件来源（官方目录 ID、@scope/pkg、owner/repo、Git 地址、本地目录或 .latch-plugin.json）')
    }
    const { packages: existingList } = (await api('GET', 'cli/plugin-packages')) as { packages: PluginPackageSummary[] }
    const existingById = new Map(existingList.map(item => [item.id, item]))
    const candidate = await resolveSourceCandidate(input, target, existingById)
    const existing = existingById.get(candidate.pluginId)
    // A local JSON bundle has no marketplace preview. Its PUT already uses the original list's baseRevision.
    if (candidate.review.source.kind !== 'local') checkMarketplacePreview(existing, candidate)
    const resume = resumeDownload(existing, candidate)
    const updating = resume && existing?.appliedRevision ? existing : undefined
    await confirmPluginInstall(input, candidate.bundle, candidate.review, updating && !updating.enabled ? '继续更新并保持停用' : undefined)
    const applied = await stageBuildAndApply(api, candidate, { resume, updating })
    if (jsonMode) {
      out(JSON.stringify(applied))
    } else {
      out(
        `${applied.package.enabled ? '已安装并启用' : '已更新并保持停用'}插件「${applied.package.name}」（${applied.package.id} v${applied.package.appliedVersion ?? applied.package.version}）。`,
      )
    }
    return 0
  }

  if (command === 'update') {
    const targetId = rest[0]
    if (rest.length > 1) throw new PluginCliError('更新时至多指定一个插件 ID。')
    if (targetId !== undefined && !PLUGIN_ID_PATTERN.test(targetId)) throw new PluginCliError('请指定有效的插件 ID。')
    if (!targetId && flags.has('--expect-revision')) throw new PluginCliError('核对修订时请指定一个插件 ID。')
    const { packages } = (await api('GET', 'cli/plugin-packages')) as { packages: PluginPackageSummary[] }
    const targets = packages.filter(item => (targetId ? item.id === targetId : item.catalog || item.npm || item.external))
    if (targetId && !targets.length) throw new PluginCliError(`找不到已安装的自定义插件：${targetId}`)
    const updated: PluginPackageDetail[] = []
    const skipped: string[] = []
    for (const record of targets) {
      const origin = record.npm ?? record.catalog ?? record.external
      const edited = origin && origin.revision !== record.revision
      if (replaceDraft && !record.npm) throw new PluginCliError('--replace-local-draft 只适用于 npm 插件。')
      if (!record.appliedRevision || (edited ? !replaceDraft : record.revision !== record.appliedRevision)) {
        if (targetId) {
          if (!record.appliedRevision) throw new PluginCliError('这个插件尚未应用。请先审阅并安装草稿。')
          if (edited && record.npm) throw new PluginCliError('插件有本地修改，已保留。请先导出草稿，确定替换时加 --replace-local-draft。')
          throw new PluginCliError('插件有待应用的草稿或本地修改，请先处理后再更新。')
        }
        skipped.push(record.id)
        if (!jsonMode) out(`已跳过 ${record.id}，保留尚未应用的草稿或本地修改。`)
        continue
      }
      let candidate: ResolvedPluginCandidate
      if (record.catalog) {
        candidate = await resolveCatalogCandidate(api, record.id)
      } else if (record.npm) {
        candidate = await resolveNpmCandidate(
          api,
          { name: record.npm.name },
          { registry: record.npm.registry, pluginId: record.id, ...(replaceDraft ? { replaceDraft: record.revision } : {}) },
        )
      } else if (record.external) {
        candidate = await resolveExternalCandidate(api, { pluginId: record.id }, record.id)
      } else {
        throw new PluginCliError(`插件 ${record.id} 来自本地导入或创作草稿，请使用 plugin add <新文件或目录> 更新`)
      }

      checkMarketplacePreview(record, candidate)
      if (!candidate.updateAvailable) {
        checkExpectedRevision(flags, candidate.revision)
        if (candidate.revision !== record.revision || edited) {
          const reason = edited
            ? '来源没有更高版本，已保留本地修改。'
            : candidate.review.version === record.version
              ? '来源的版本号相同但内容不同，请使用更高版本。'
              : '来源版本没有高于已下载和已应用的版本。'
          if (targetId) throw new PluginCliError(`插件 ${record.id} 未更新。${reason}`)
          skipped.push(record.id)
          if (!jsonMode) out(`已跳过 ${record.id}，${reason}`)
          continue
        }
        if (!jsonMode && targetId) {
          out(`插件「${record.name}」（${record.id} v${record.appliedVersion ?? record.version}）已是最新版本。`)
        }
        continue
      }
      const action = record.enabled ? '更新' : '更新并保持停用'
      await confirmPluginInstall(input, candidate.bundle, candidate.review, edited ? '覆盖本地草稿并' + action : action)
      const applied = await stageBuildAndApply(api, candidate, { updating: record })
      updated.push(applied.package)
      if (!jsonMode) {
        out(
          `已更新插件「${applied.package.name}」（${applied.package.id} → v${applied.package.appliedVersion ?? applied.package.version}）。`,
        )
      }
    }

    if (jsonMode) {
      out(JSON.stringify({ updated, ...(skipped.length ? { skipped } : {}) }))
    } else if (!targetId && updated.length === 0 && !skipped.length) {
      out('所有已安装插件均已是最新版本。')
    }
    return 0
  }

  if (command === 'enable' || command === 'disable') {
    const id = rest[0]
    if (!id) throw new PluginCliError('请提供插件 ID')
    const enable = command === 'enable'
    const { packages } = (await api('GET', 'cli/plugin-packages')) as { packages: PluginPackageSummary[] }
    const pkg = packages.find(item => item.id === id)
    if (pkg) {
      if (!pkg.appliedRevision) throw new PluginCliError(`插件 ${id} 尚未应用，请先运行 plugin add`)
      let binding: { baseAppliedRevision?: string | null; reviewedInstallId?: string } = {}
      if (enable) {
        const { review } = (await api(
          'GET',
          `cli/plugin-packages/${encodeURIComponent(id)}/review?operation=enable&revision=${pkg.appliedRevision}`,
        )) as { review: PluginPackageReview }
        binding = {
          baseAppliedRevision: review.baseAppliedRevision,
          ...(review.installId ? { reviewedInstallId: review.installId } : {}),
        }
      }
      const result = (await api('POST', `cli/plugin-packages/${encodeURIComponent(id)}/enabled`, {
        requestId: randomUUID(),
        enabled: enable,
        ...binding,
      })) as { package: PluginPackageDetail }
      out(jsonMode ? JSON.stringify(result) : `已${enable ? '启用' : '停用'}插件「${result.package.name}」（${id}）。`)
      return 0
    }
    const result = (await api('POST', `cli/plugins/${encodeURIComponent(id)}`, { enabled: enable })) as { plugins: PluginInfo[] }
    out(jsonMode ? JSON.stringify(result) : `已${enable ? '启用' : '停用'}插件 ${id}。`)
    return 0
  }

  if (command === 'remove' || command === 'uninstall') {
    const id = rest[0]
    if (!id) throw new PluginCliError('请提供要卸载的插件 ID')
    const { package: detail } = (await api('GET', `cli/plugin-packages/${encodeURIComponent(id)}`)) as {
      package: PluginPackageDetail
    }
    const deleteData = flags.has('--delete-data')
    if (!flags.has('--yes')) {
      if (!io.stdin.isTTY || !io.confirm) {
        throw new PluginCliError('非交互环境卸载插件请加 --yes')
      }
      const ok = await io.confirm(
        `确认卸载插件「${escapeSecurityText(detail.name)}」（${id}）${deleteData ? '并删除其保存的页面数据' : ''}？[y/N] `,
      )
      if (!ok) throw new PluginCliError('已取消卸载')
    }
    const result = await api('DELETE', `cli/plugin-packages/${encodeURIComponent(id)}`, {
      requestId: randomUUID(),
      baseRevision: detail.revision,
      ...(deleteData ? { deleteData: true } : {}),
    })
    out(jsonMode ? JSON.stringify(result) : `已卸载插件 ${id}。`)
    return 0
  }

  if (command === 'settings') {
    const id = rest[0]
    if (!id) throw new PluginCliError('请提供插件 ID')
    const view = (await api('GET', `cli/plugins/${encodeURIComponent(id)}/settings`)) as PluginSettingsView
    if (jsonMode) {
      out(JSON.stringify(view))
      return 0
    }
    out(
      table([
        ['键', '标题', '类型', '当前值'],
        ...view.fields.map(field => {
          const val =
            field.type === 'secret'
              ? view.secrets[field.key]?.set
                ? '（已设置秘密）'
                : '（未设置）'
              : Object.hasOwn(view.values, field.key)
                ? String(view.values[field.key])
                : field.default !== undefined
                  ? `${String(field.default)}（默认）`
                  : '（未设置）'
          return [field.key, field.title, field.type, val]
        }),
      ]),
    )
    return 0
  }

  if (command === 'set') {
    const id = rest[0]
    if (!id) throw new PluginCliError('请提供插件 ID')
    const view = (await api('GET', `cli/plugins/${encodeURIComponent(id)}/settings`)) as PluginSettingsView
    const fieldsByKey = new Map(view.fields.map(field => [field.key, field]))
    const updates: Record<string, PluginSettingValue | null> = {}

    for (const pair of rest.slice(1)) {
      const eq = pair.indexOf('=')
      if (eq <= 0) throw new PluginCliError(`无效的设置项「${pair}」，格式应为 <键>=<值>`)
      const key = pair.slice(0, eq)
      const rawValue = pair.slice(eq + 1)
      const field = fieldsByKey.get(key)
      if (!field) throw new PluginCliError(`插件 ${id} 没有声明设置项 ${key}`)
      updates[key] = coerceSettingValue(field, rawValue)
    }

    const clearKey = flags.get('--clear')
    if (typeof clearKey === 'string') {
      if (!fieldsByKey.has(clearKey)) throw new PluginCliError(`插件 ${id} 没有声明设置项 ${clearKey}`)
      updates[clearKey] = null
    }

    const secretKey = flags.get('--secret-stdin')
    if (typeof secretKey === 'string') {
      const field = fieldsByKey.get(secretKey)
      if (!field) throw new PluginCliError(`插件 ${id} 没有声明设置项 ${secretKey}`)
      if (field.type !== 'secret') throw new PluginCliError(`设置项 ${secretKey} 不是秘密字段，请直接用 ${secretKey}=<值>`)
      const secretVal = (await io.readSecret(`${escapeSecurityText(field.title)} (${secretKey})：`)).replace(/\r?\n$/u, '')
      if (!secretVal) throw new PluginCliError('没有读取到秘密值')
      updates[secretKey] = secretVal
    }

    if (Object.keys(updates).length === 0) {
      throw new PluginCliError('请提供要修改的 <键>=<值>、--clear <键> 或 --secret-stdin <键>')
    }

    const updated = (await api(
      'PUT',
      `cli/plugins/${encodeURIComponent(id)}/settings`,
      {
        requestId: randomUUID(),
        baseRevision: view.revision,
        values: updates,
      },
      30_000,
    )) as PluginSettingsView
    out(jsonMode ? JSON.stringify(updated) : `已保存插件 ${id} 的设置。`)
    return 0
  }

  if (command === 'trust' || command === 'tool-trust') {
    const id = rest[0]
    if (!id) throw new PluginCliError('请提供插件 ID')
    const reset = flags.has('--reset')
    const toolName = rest[1]
    const levelRaw = rest[2]

    if (!reset && !toolName) {
      const { tools } = (await api('GET', `cli/plugins/${encodeURIComponent(id)}/tool-trust`)) as {
        tools: PluginToolTrustItem[]
      }
      if (jsonMode) {
        out(JSON.stringify({ tools }))
        return 0
      }
      if (tools.length === 0) {
        out(`插件 ${id} 没有可配置审批级别的工具。`)
        return 0
      }
      out(
        table([
          ['工具名', '标题', '当前级别', '已注册'],
          ...tools.map(item => [item.name, item.title ?? '—', TRUST_LABELS[item.trust], item.registered ? '是' : '否']),
        ]),
      )
      return 0
    }

    let body: { reset: true } | { toolName: string; trust: PluginToolTrust }
    if (reset) {
      if (toolName) throw new PluginCliError('--reset 不能与具体工具名同时指定')
      body = { reset: true }
    } else {
      if (!levelRaw || !TOOL_TRUST_LEVELS.has(levelRaw as PluginToolTrust)) {
        throw new PluginCliError('用法：plugin trust <插件 ID> <工具名> <ask|session|auto>（或 --reset 全部恢复每次确认）')
      }
      body = { toolName: toolName!, trust: levelRaw as PluginToolTrust }
    }

    const updated = (await api('PUT', `cli/plugins/${encodeURIComponent(id)}/tool-trust`, body)) as {
      tools: PluginToolTrustItem[]
    }
    if (jsonMode) {
      out(JSON.stringify(updated))
    } else if (reset) {
      out(`已将插件 ${id} 的全部工具恢复为每次确认（ask）。`)
    } else {
      out(`已将插件 ${id} 的工具 ${toolName} 设为 ${TRUST_LABELS[levelRaw as PluginToolTrust]}。`)
    }
    return 0
  }

  if (command === 'service') {
    const id = rest[0]
    if (!id) throw new PluginCliError('请提供插件 ID')
    const serviceId = rest[1]
    const action = rest[2]
    if (!serviceId) {
      const { services } = (await api('GET', `cli/plugins/${encodeURIComponent(id)}/services`)) as {
        services: PluginServiceView[]
      }
      if (jsonMode) {
        out(JSON.stringify(services))
        return 0
      }
      out(
        table([
          ['服务 ID', '名称', '状态', '端口', '重启次数'],
          ...services.map(svc => [
            svc.id,
            svc.title,
            svc.error ? `${svc.state} (${svc.error})` : svc.state,
            svc.port ? String(svc.port) : '—',
            String(svc.restarts),
          ]),
        ]),
      )
      return 0
    }
    if (!action || action === 'logs') {
      const logs = (await api(
        'GET',
        `cli/plugins/${encodeURIComponent(id)}/services/${encodeURIComponent(serviceId)}/logs`,
      )) as PluginServiceLogs
      if (jsonMode) {
        out(JSON.stringify(logs))
        return 0
      }
      if (logs.lines.length === 0) {
        out('暂无服务输出。')
        return 0
      }
      for (const line of logs.lines) out(`[${line.at}] [${line.stream}] ${line.text}`)
      return 0
    }
    if (action === 'restart' || action === 'port') {
      const result = (await api(
        'POST',
        `cli/plugins/${encodeURIComponent(id)}/services/${encodeURIComponent(serviceId)}/${action}`,
        { requestId: randomUUID() },
        35_000,
      )) as { services: PluginServiceView[] }
      out(
        jsonMode
          ? JSON.stringify(result)
          : action === 'restart'
            ? `已重启插件 ${id} 的服务 ${serviceId}。`
            : `已为插件 ${id} 的服务 ${serviceId} 更换端口。`,
      )
      return 0
    }
    throw new PluginCliError('用法：plugin service <插件 ID> [<服务 ID> [logs|restart|port]]')
  }

  throw new PluginCliError(
    '用法：plugin list | catalog | add <来源> | inspect <来源或ID> | update [<ID>] | enable <ID> | disable <ID> | remove <ID> | settings <ID> | set <ID> … | trust <ID> … | service <ID> …',
  )
}
