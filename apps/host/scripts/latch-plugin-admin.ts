import { randomUUID } from 'node:crypto'
import type {
  PluginBuild,
  PluginCatalogCheckResult,
  PluginInfo,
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
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import {
  PluginCliError,
  PLUGIN_ID_PATTERN,
  resolveSourceCandidate,
  updateResolver,
  type ResolvedPluginCandidate,
} from './latch-plugin-source.ts'
export { PluginCliError, normalizeGithubShorthand } from './latch-plugin-source.ts'

export const PLUGIN_USAGE = `  plugin list [--json]                     列出已安装的自定义插件与内置/启动插件（Host 运行中）
  plugin catalog [--refresh] [--json]      查看或刷新官方插件目录（Host 运行中）
  plugin add <来源> [--npm] [--registry <地址>] [--plugin-id <ID>] [--expect-revision <SHA256>] [--expect-wiring <SHA256>] [--yes] [--json]
                                           添加并启用插件（别名：plugin install）。<来源> 支持官方目录 ID（如 lark）、
                                           npm 包（@scope/pkg、pkg@1.2.0 或 npm:pkg）、GitHub 简写（owner/repo[#分支]
                                           或 github:owner/repo）、Git HTTPS/SSH 地址、本地插件目录（. 或 ./dir）及
                                           .latch-plugin.json 插件包；非交互环境安装含代码或新增能力的插件须同时指定
                                           --yes 与 --expect-revision <64位哈希>。新增或变更接线还须传 --expect-wiring，取自预审 JSON 的 review.wiring.hash
  plugin inspect <来源或ID> [--update] [--npm] [--registry <地址>] [--plugin-id <ID>] [--json]
                                           预审修订、来源和权限，不安装。--update 按已安装插件的原来源检查候选版本
  plugin update [<插件 ID>] [--replace-local-draft] [--expect-revision <SHA256>] [--expect-wiring <SHA256>] [--yes] [--json]
                                           按原来源更新，保留启停状态。批量更新跳过草稿；替换 npm 本地修改须指定 ID 和 --replace-local-draft
  plugin retry [请求 ID] [--json]          用原请求继续确认上次结果未知的插件包修改，多条时指定请求 ID
  plugin retry <请求 ID> --discard         放弃本机重试记录，不会撤回已生效的修改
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

const REVISION_PATTERN = /^[a-f0-9]{64}$/u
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

function pagesNeedBuild(bundle: PluginPackageBundle): boolean {
  return (bundle.manifest.apps ?? []).some(app => /\.tsx?$/iu.test(app.entry))
}

// A CLI result can end up in a build log. Exclude the bundle and even review diff hunks.
function safeReview({ comparison, ...review }: PluginPackageReview) {
  if (!comparison) return review
  const { manifestDiff, changedFiles, ...changes } = comparison
  return {
    ...review,
    comparison: {
      ...changes,
      ...(manifestDiff ? { manifestDiff: { kind: manifestDiff.kind } } : {}),
      changedFiles: changedFiles.map(({ path, change, diff }) => ({ path, change, ...(diff ? { diff: { kind: diff.kind } } : {}) })),
    },
  }
}

function packageResult(detail: PluginPackageDetail) {
  const { id, name, version, enabled, state, revision, appliedRevision, appliedVersion, review } = detail
  return {
    id,
    name,
    version,
    enabled,
    state,
    revision,
    appliedRevision,
    appliedVersion,
    review: { installId: review.installId, revision: review.revision, executionHash: review.executionHash },
  }
}

function sourceLabel(source: PluginPackageReview['source']): string {
  if (source.kind === 'catalog') return `官方目录${source.commit ? ' @ ' + source.commit : ''}`
  if (source.kind === 'npm') return `npm ${source.name}@${source.version}（${source.registry}）`
  if (source.kind !== 'external') return source.kind === 'creator' ? '创作草稿' : '本机导入'
  const origin = source.source
  if (origin.kind === 'local-folder') return origin.directory
  if (origin.kind === 'local-bundle') return origin.file
  return `${origin.repository}#${origin.ref} @ ${origin.commit}`
}

function formatReviewLines(bundle: PluginPackageBundle, review: PluginPackageReview): string[] {
  const versionText = review.comparison ? `v${review.comparison.version} → v${review.version}` : `v${review.version}`
  const lines = [
    `插件：${escapeSecurityText(bundle.manifest.name)} (${bundle.manifest.id}) ${escapeSecurityText(versionText)}`,
    `来源：${sourceLabel(review.source)}`,
    `完整修订摘要：${review.revision}`,
  ]
  if (review.executionHash) lines.push(`可执行内容摘要：${review.executionHash}`)
  if (review.wiring) {
    for (const line of review.wiring.lines) lines.push(`${line.label}：${line.value}`)
    if (review.wiring.widens) lines.push(`新增或变更接线，接线摘要：${review.wiring.hash}`)
  }
  if (review.hostModules.length || bundle.manifest.services?.length || bundle.manifest.harnesses?.length)
    lines.push('Host 模块、托管服务和 Harness 以当前账户权限运行，不隔离。')
  if (review.panels.length) lines.push('React 面板与工作台同权，可用当前设备身份操作工作台。')
  if (review.hostModules.length > 0) lines.push(`Host 模块（${review.hostModules.length}）：${review.hostModules.join('、')}`)
  if (review.toolNames.length > 0) lines.push(`声明工具（${review.toolNames.length}）：${review.toolNames.join('、')}`)
  if (review.panels.length > 0) lines.push(`React 会话面板（${review.panels.length}）：${review.panels.map(p => p.title).join('、')}`)
  if (review.pages.length > 0) {
    const pageSummary = review.pages
      .map(page => {
        const caps = Object.entries(page.capabilities).map(([key, value]) => (value === true ? key : `${key}=${JSON.stringify(value)}`))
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
  return lines.map(line => escapeSecurityText(redactKnownSecrets(line)))
}

function checkExpectedReview(flags: RunPluginCommandInput['flags'], review: PluginPackageReview): void {
  const { revision } = review
  const expectRevision = flags.get('--expect-revision')
  if (expectRevision !== undefined) {
    if (typeof expectRevision !== 'string' || !REVISION_PATTERN.test(expectRevision)) {
      throw new PluginCliError('--expect-revision 必须是 64 位小写十六进制 SHA-256 摘要')
    }
    if (expectRevision !== revision) {
      throw new PluginCliError(`待安装修订摘要 ${revision} 与 --expect-revision ${expectRevision} 不一致，已中止`)
    }
  }
  const expected = flags.get('--expect-wiring')
  if (expected !== undefined && (typeof expected !== 'string' || !REVISION_PATTERN.test(expected) || expected !== review.wiring?.hash))
    throw new PluginCliError('接线与 --expect-wiring 不一致，请重新预审。')
}

async function confirmPluginInstall(
  input: Pick<RunPluginCommandInput, 'flags' | 'io' | 'out'>,
  bundle: PluginPackageBundle,
  review: PluginPackageReview,
  actionWord = '安装并启用',
): Promise<void> {
  checkExpectedReview(input.flags, review)
  const wiring = review.wiring?.widens ? review.wiring.hash : undefined
  const jsonMode = input.flags.has('--json')
  const yes = input.flags.has('--yes')
  if (!jsonMode || (!yes && input.io.stdin.isTTY)) {
    for (const line of formatReviewLines(bundle, review)) {
      if (jsonMode) input.io.stderr.write(line + '\n')
      else input.out(line)
    }
  }
  const needsRevision = review.confirmationRequired || wiring !== undefined
  if (!input.io.stdin.isTTY || (!yes && !input.io.confirm)) {
    if (!yes || (needsRevision && !input.flags.has('--expect-revision')) || (wiring && !input.flags.has('--expect-wiring'))) {
      const revisionArg = needsRevision ? ` --expect-revision ${review.revision}` : ''
      const wiringArg = wiring ? ` --expect-wiring ${wiring}` : ''
      throw new PluginCliError(`非交互环境请先运行 plugin inspect 核对审阅信息，再使用 --yes${revisionArg}${wiringArg} 确认`)
    }
  }
  if (yes) return
  if (!input.io.confirm) throw new PluginCliError('无法读取安装确认。')
  const ok = await input.io.confirm(
    review.confirmationRequired
      ? `此操作需要授权。确认${actionWord}「${escapeSecurityText(bundle.manifest.name)}」？[y/N] `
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
    || (record.installId !== undefined && record.installId !== installed.installId)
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
    || stagedPkg.review.wiring?.hash !== candidate.review.wiring?.hash
    || stagedPkg.review.wiring?.widens !== candidate.review.wiring?.widens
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
      ...(candidate.review.wiring?.widens ? { reviewedWiringHash: candidate.review.wiring.hash } : {}),
      ...(updating ? { expectedEnabled: updating.enabled } : {}),
      ...(stagedPkg.review.installId ? { reviewedInstallId: stagedPkg.review.installId } : {}),
    },
    60_000,
  )) as { package: PluginPackageDetail }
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

const json = (value: unknown) =>
  JSON.stringify(value, (_key, item: unknown) => (typeof item === 'string' ? redactKnownSecrets(item) : item))

export async function runPluginCommand(input: RunPluginCommandInput): Promise<number> {
  const { command, rest, flags, io, table, api } = input
  const jsonMode = flags.has('--json')
  const out = (text: string) => input.out(jsonMode ? text : redactKnownSecrets(text))
  const replaceDraft = flags.has('--replace-local-draft')
  if (replaceDraft && (command !== 'update' || rest.length !== 1 || !rest[0]))
    throw new PluginCliError('--replace-local-draft 只适用于指定一个 npm 插件 ID 的更新。')

  if (
    flags.has('--update')
    && (command !== 'inspect'
      || rest.length !== 1
      || !PLUGIN_ID_PATTERN.test(rest[0]!)
      || flags.has('--npm')
      || flags.has('--plugin-id')
      || flags.has('--registry'))
  )
    throw new PluginCliError('--update 只适用于 plugin inspect --update <已安装的插件 ID>。')

  if (command === 'list') {
    const [{ packages }, { plugins }] = (await Promise.all([api('GET', 'cli/plugin-packages'), api('GET', 'cli/plugins')])) as [
      { packages: PluginPackageSummary[] },
      { plugins: PluginInfo[] },
    ]
    if (jsonMode) {
      out(json({ packages, plugins }))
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
      flags.has('--refresh') ? { force: true } : {},
      60_000,
    )) as PluginCatalogCheckResult
    if (jsonMode) {
      out(json(result))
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
    const existing = existingById.get(target)
    if (flags.has('--update') && !existing) throw new PluginCliError(`找不到已安装的自定义插件：${target}`)
    if (existing && !flags.has('--npm') && !flags.has('--update')) {
      const { package: detail } = (await api('GET', `cli/plugin-packages/${encodeURIComponent(target)}`)) as {
        package: PluginPackageDetail
      }
      if (jsonMode) {
        out(
          json({
            pluginId: detail.id,
            revision: detail.revision,
            appliedRevision: detail.appliedRevision,
            review: safeReview(detail.review),
          }),
        )
      } else {
        for (const line of formatReviewLines(detail.bundle, detail.review)) out(line)
      }
      return 0
    }
    const candidate = flags.has('--update') ? await updateResolver(api)(existing!) : await resolveSourceCandidate(input, target)
    if (flags.has('--update')) checkMarketplacePreview(existing, candidate)
    if (jsonMode) {
      out(json({ pluginId: candidate.pluginId, revision: candidate.revision, review: safeReview(candidate.review) }))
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
    const candidate = await resolveSourceCandidate(input, target)
    const existing = existingById.get(candidate.pluginId)
    checkMarketplacePreview(existing, candidate)
    const resume = resumeDownload(existing, candidate)
    const updating = resume && existing?.appliedRevision ? existing : undefined
    await confirmPluginInstall(input, candidate.bundle, candidate.review, updating && !updating.enabled ? '继续更新并保持停用' : undefined)
    const applied = await stageBuildAndApply(api, candidate, { resume, updating })
    if (jsonMode) {
      out(json({ package: packageResult(applied.package) }))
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
    if (!targetId && (flags.has('--expect-revision') || flags.has('--expect-wiring')))
      throw new PluginCliError('核对修订时请指定一个插件 ID。')
    const { packages } = (await api('GET', 'cli/plugin-packages')) as { packages: PluginPackageSummary[] }
    const targets = packages.filter(item => (targetId ? item.id === targetId : item.catalog || item.npm || item.external))
    if (targetId && !targets.length) throw new PluginCliError(`找不到已安装的自定义插件：${targetId}`)
    const updated = []
    const resolveUpdate = updateResolver(api)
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
      const candidate = await resolveUpdate(record, replaceDraft)
      checkMarketplacePreview(record, candidate)
      if (!candidate.updateAvailable) {
        checkExpectedReview(flags, candidate.review)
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
      updated.push(packageResult(applied.package))
      if (!jsonMode) {
        out(
          `已更新插件「${applied.package.name}」（${applied.package.id} → v${applied.package.appliedVersion ?? applied.package.version}）。`,
        )
      }
    }

    if (jsonMode) {
      out(json({ updated, ...(skipped.length ? { skipped } : {}) }))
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
      let binding: { baseAppliedRevision?: string | null; reviewedInstallId?: string } = pkg.installId
        ? { reviewedInstallId: pkg.installId }
        : {}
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
      out(
        jsonMode
          ? json({ package: packageResult(result.package) })
          : `已${enable ? '启用' : '停用'}插件「${result.package.name}」（${id}）。`,
      )
      return 0
    }
    const result = (await api('POST', `cli/plugins/${encodeURIComponent(id)}`, { enabled: enable })) as { plugins: PluginInfo[] }
    out(jsonMode ? json(result) : `已${enable ? '启用' : '停用'}插件 ${id}。`)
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
      ...(detail.review.installId ? { reviewedInstallId: detail.review.installId } : {}),
      ...(deleteData ? { deleteData: true } : {}),
    })
    out(jsonMode ? json(result) : `已卸载插件 ${id}。`)
    return 0
  }

  if (command === 'settings') {
    const id = rest[0]
    if (!id) throw new PluginCliError('请提供插件 ID')
    const view = (await api('GET', `cli/plugins/${encodeURIComponent(id)}/settings`)) as PluginSettingsView
    if (jsonMode) {
      out(json(view))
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
    out(jsonMode ? json(updated) : `已保存插件 ${id} 的设置。`)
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
        out(json({ tools }))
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
      out(json(updated))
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
        out(json(services))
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
        out(json(logs))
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
          ? json(result)
          : action === 'restart'
            ? `已重启插件 ${id} 的服务 ${serviceId}。`
            : `已为插件 ${id} 的服务 ${serviceId} 更换端口。`,
      )
      return 0
    }
    throw new PluginCliError('用法：plugin service <插件 ID> [<服务 ID> [logs|restart|port]]')
  }

  throw new PluginCliError(
    '用法：plugin list | catalog | add <来源> | inspect <来源或ID> [--update] | update [<ID>] | retry [请求 ID] | enable <ID> | disable <ID> | remove <ID> | settings <ID> | set <ID> … | trust <ID> … | service <ID> …',
  )
}
