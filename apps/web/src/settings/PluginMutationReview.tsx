import { useEffect, useId, useState, type ReactNode } from 'react'
import { GIT_PLUGIN_OID, OFFICIAL_PLUGIN_CATALOG_REPOSITORY } from '@latch-code/protocol'
import type { AppCapabilities, ChangeHunk, PluginExternalSource, PluginPackageReview } from '@latch-code/protocol'
import { Button, CheckGlyph, Collapse, Dialog, FoldHeader, Icon, InlineNotice } from '@latch-code/ui'
import { DiffHunks } from '../components/DiffView.tsx'
import { BlockedLine, ConfirmationContent } from '../components/InlineConfirm.tsx'
import { useInlineConfirmation } from '../core/confirmations.ts'
import { CONFIRMATION_COPY, PLUGIN_REACH_COPY } from '../core/securityCopy.ts'
import { pluginChangeCopy, useRemoteManagedComputerName } from './pluginAssets.ts'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { inlineError, newRequestId, type ApiOptions } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, formatNumber, listText, plural } from '../core/i18n.ts'
import { Loading, SettingsGroup, SettingsRow } from './common.tsx'

const COPY = defineCopy(
  {
    risk: '运行权限与风险',
    wiring: '模型服务与 Harness 命令',
    done: '完成',
    appliedStatus: {
      install: (version: string) => `已安装 v${version}`,
      update: (version: string) => `已更新至 v${version}`,
      edit: (version: string) => `本地修改已生效 · v${version}`,
    },
    version: '目标版本',
    versionChange: '已安装版本 → 目标版本',
    source: '来源',
    catalog: '随 Latch 附带',
    officialCatalog: 'Latch 官方插件目录',
    npm: 'npm 仓库',
    creator: '创作会话',
    local: '本地创建或导入',
    github: 'GitHub 仓库',
    git: 'Git 仓库',
    folder: '这台 Mac 上的文件夹',
    folderOn: (computer: string) => `${computer} 上的文件夹`,
    bundleOn: (computer: string) => `${computer} 上的插件包`,
    bundle: '这台 Mac 上的插件包',
    modified: (version: string) => `在 ${version} 版基础上的本地修改`,
    host: '工作台代码',
    hostWarning: '此插件的代码会获得这台 Mac 上 Latch 工作台进程的权限。',
    hostWarningOn: (computer: string) => `此插件的代码会获得 ${computer} 上 Latch 工作台进程的权限。`,
    panelWarning: '此插件会在能看会话的设备上运行拥有 Latch 页面权限的代码。',
    hostRisk: '可以访问 Latch 工作台进程能读取的文件和凭据，也能启动程序和连接网络。',
    panel: '会话面板代码',
    panelRisk: '可以访问 Latch 页面可见的数据。',
    context: '可读取当前会话的上下文统计',
    tools: '源码中声明的工具',
    page: '隔离应用',
    pageScope: '应用页面在隔离框里运行。Latch 工作台按以下能力处理请求。',
    taskList: '读取会话摘要',
    taskStartAny: '在任意项目开始会话',
    taskStart: '在指定项目开始会话',
    taskContinue: '向应用开始的会话发送消息',
    taskReadOwn: '读取应用开始的会话的最后一条回复和结束状态',
    storage: '读写应用数据',
    methods: '调用插件自己的方法',
    settingsRead: '查看插件的选项与状态',
    settingsWrite: '修改插件的普通选项、重启服务、打开登录',
    links: '点击后打开网页',
    scopes: { plugin: '插件', project: '项目', session: '会话' },
    noCapabilities: '未声明工作台能力',
    added: '较已安装版本新增或放宽',
    removed: '较已安装版本移除或收窄',
    unapproved: '需要在这台 Mac 确认的能力',
    unapprovedOn: (computer: string) => `确认后在 ${computer} 上授予的能力`,
    skills: '技能指令',
    skillsRisk: 'Agent 选用技能时会按其中的文字指令工作。',
    dataPanels: '静态面板',
    dataPanelsInfo: '在会话中展示静态内容。',
    covered: '风险提示基于包声明与有限的源码检查。请核对来源和文件后再决定。',
    changes: '与已安装版本的差异',
    changedFiles: (count: number) => `${formatNumber(count)} 个文件有变化`,
    changedExecution: '可信执行内容已变化',
    previousSource: '已安装版本的来源',
    expanded: '应用页面能力新增或放宽',
    noExpanded: '应用页面能力未扩大',
    onMac: '继续后需在这台 Mac 上完成确认。',
    review: { apply: '审阅插件', rollback: '审阅并回退插件', enable: '审阅并启用插件' },
    confirm: { apply: '确认', rollback: '确认回退', enable: '确认启用' },
    loading: '正在读取这个版本的审阅信息…',
    retry: '重新读取',
    cancel: '取消',
    retrySame: '重试同一请求',
    uncertain: '尚未收到操作结果，可以重试同一请求。',
    submitting: '正在提交…',
    replacesInstalled: '确认后会切换到这个版本并启用插件。',
    close: '关闭',
    changed: '无法读取此版本的完整审阅信息，请刷新后重试。',
    unknownFinding: (kind: string) => `未识别的风险类型 · ${kind}`,
    findings: '需要留意的源码',
    finding: {
      'file-access': '可能读写文件',
      'process-execution': '可能运行其他程序',
      'network-access': '可能连接网络',
      'environment-access': '可能读取环境变量',
      'browser-data-access': '可能访问浏览器存储或页面数据',
      'dynamic-code': '可能动态加载或运行代码',
      'tool-registration': '可能注册 Agent 工具',
      'looks-like-secret': '文件可能含有密钥或令牌',
    },
    fileChange: { added: '新增', modified: '修改', removed: '删除' },
    diffLabel: (path: string) => `${path} 的行级差异`,
    unavailableDiff: '无法查看行级差异',
    diffStatus: {
      empty: '空文件',
      binary: '二进制或无法读取为文本',
      withheld: '文件可能含有秘密，已隐藏内容',
      'file-limit': '文件超过行级审阅上限',
      'review-limit': '本次审阅已达行级差异总量上限',
    },
    finalNewline: { added: '已添加文件末尾换行', removed: '已移除文件末尾换行' },
    adoptsData: '应用会接管之前删除的同标识插件保留的数据。',
  },
  {
    risk: 'Access and risks',
    done: 'Done',
    wiring: 'Model services and Harness commands',
    appliedStatus: {
      install: (version: string) => `Installed v${version}`,
      update: (version: string) => `Updated to v${version}`,
      edit: (version: string) => `Local changes are active · v${version}`,
    },
    version: 'Target version',
    versionChange: 'Installed version → target version',
    source: 'Source',
    catalog: 'Bundled with Latch',
    officialCatalog: 'Latch official plugin catalog',
    npm: 'npm registry',
    creator: 'Creator chat',
    local: 'Created or imported locally',
    github: 'GitHub repository',
    git: 'Git repository',
    folder: 'Folder on this Mac',
    folderOn: (computer: string) => `Folder on ${computer}`,
    bundleOn: (computer: string) => `Plugin bundle on ${computer}`,
    bundle: 'Plugin bundle on this Mac',
    modified: (version: string) => `Locally edited from version ${version}`,
    host: 'Workbench code',
    hostWarning: 'This plugin runs code with the permissions of the Latch workbench process on this Mac.',
    hostWarningOn: (computer: string) => `This plugin runs code with the permissions of the Latch workbench process on ${computer}.`,
    panelWarning: 'This plugin runs code with the Latch page’s permissions on devices that can view sessions.',
    hostRisk: 'Can access files and credentials available to the Latch workbench process, start programs and connect to the network.',
    panel: 'Session panel code',
    panelRisk: 'Can access data visible to the Latch page.',
    context: 'Can read context measurements for the current session',
    tools: 'Tool names declared in source',
    page: 'Isolated app',
    pageScope: 'App pages run in an isolated frame. The Latch workbench grants requests within the capabilities listed here.',
    taskList: 'Read session summaries',
    taskStartAny: 'Start sessions in any project',
    taskStart: 'Start sessions in selected projects',
    taskContinue: 'Send input to sessions started by this app',
    taskReadOwn: 'Read the last reply and end state of sessions started by this app',
    storage: 'Read and write app data',
    methods: 'Call the plugin’s own methods',
    settingsRead: 'See the plugin’s options and status',
    settingsWrite: 'Change the plugin’s ordinary options, restart services, open logins',
    links: 'Open web pages after a click',
    scopes: { plugin: 'plugin', project: 'project', session: 'session' },
    noCapabilities: 'No declared workbench capabilities',
    added: 'Added or expanded from the installed version',
    removed: 'Removed or narrowed from the installed version',
    unapproved: 'Capabilities requiring confirmation on this Mac',
    unapprovedOn: (computer: string) => `Capabilities granted on ${computer} when you confirm`,
    skills: 'Skill instructions',
    skillsRisk: 'Agents use these written instructions when the skill is selected.',
    dataPanels: 'Static panels',
    dataPanelsInfo: 'Display static content in a session.',
    covered: 'These findings use the manifest and limited source checks. Review the source and files before deciding.',
    changes: 'Changes from the installed version',
    changedFiles: (count: number) => plural(count, { one: '{n} file changed', other: '{n} files changed' }),
    changedExecution: 'Trusted executable contents changed',
    previousSource: 'Source of the installed version',
    expanded: 'App page capabilities were added or expanded',
    noExpanded: 'App page capabilities did not expand',
    onMac: 'Continue to confirm on this Mac.',
    review: { apply: 'Review plugin', rollback: 'Review and roll back plugin', enable: 'Review and enable plugin' },
    confirm: { apply: 'Confirm', rollback: 'Confirm rollback', enable: 'Confirm enabling' },
    loading: 'Reading the review for this version…',
    retry: 'Read again',
    cancel: 'Cancel',
    retrySame: 'Retry same request',
    uncertain: 'The result is unknown. You can retry the same request.',
    submitting: 'Submitting…',
    replacesInstalled: 'Confirming switches to this version and enables the plugin.',
    close: 'Close',
    changed: 'Couldn’t read the complete review for this version. Refresh and try again.',
    unknownFinding: (kind: string) => `Unrecognized risk type · ${kind}`,
    findings: 'Source findings',
    finding: {
      'file-access': 'May read or write files',
      'process-execution': 'May run other programs',
      'network-access': 'May connect to the network',
      'environment-access': 'May read environment variables',
      'browser-data-access': 'May access browser storage or page data',
      'dynamic-code': 'May load or execute code dynamically',
      'tool-registration': 'May register Agent tools',
      'looks-like-secret': 'Files may contain keys or tokens',
    },
    fileChange: { added: 'Added', modified: 'Edited', removed: 'Removed' },
    diffLabel: (path: string) => `Line changes to ${path}`,
    unavailableDiff: 'Line changes unavailable',
    diffStatus: {
      empty: 'Empty file',
      binary: 'Binary or unreadable as text',
      withheld: 'File may contain secrets. Text hidden.',
      'file-limit': 'File exceeds the line review limit',
      'review-limit': 'This review has reached its line diff limit',
    },
    finalNewline: { added: 'Final newline added', removed: 'Final newline removed' },
    adoptsData: 'Applying this version will take over data retained by a deleted plugin with the same ID.',
  },
)

function Listing({ items }: { items: readonly string[] }) {
  return (
    <span className="plugin-review-list">
      {items.map((item, index) => (
        <span key={index}>
          <VisibleText text={item} />
        </span>
      ))}
    </span>
  )
}

function capabilityLines(capabilities: AppCapabilities): string[] {
  const start = capabilities['tasks.start']?.projects
  return [
    ...(capabilities['tasks.read'] ? [COPY.taskList] : []),
    ...(start === 'any' ? [COPY.taskStartAny] : start?.length ? [COPY.taskStart + ' · ' + listText(start)] : []),
    ...(capabilities['tasks.continue'] ? [COPY.taskContinue] : []),
    ...(capabilities['tasks.readOwn'] ? [COPY.taskReadOwn] : []),
    ...(capabilities.storage?.length ? [COPY.storage + ' · ' + listText(capabilities.storage.map(scope => COPY.scopes[scope]))] : []),
    ...(capabilities['plugin.methods']?.length ? [COPY.methods + ' · ' + listText(capabilities['plugin.methods'])] : []),
    ...(capabilities['plugin.settings'] === 'write'
      ? [COPY.settingsWrite]
      : capabilities['plugin.settings'] === 'read'
        ? [COPY.settingsRead]
        : []),
    ...(capabilities.links?.length ? [COPY.links + ' · ' + listText(capabilities.links)] : []),
  ]
}

export function PluginSourceText({ source }: { source: PluginPackageReview['source'] }) {
  const computer = useRemoteManagedComputerName()
  if (source.kind === 'external') {
    return (
      <Listing
        items={[...externalSourceLines(source.source, computer, source.path), ...(source.modified ? [COPY.modified(source.version)] : [])]}
      />
    )
  }
  if (source.kind === 'catalog' && source.commit) {
    return (
      <>
        <Listing items={[COPY.officialCatalog, ...(source.modified ? [COPY.modified(source.version)] : [])]} />
        <a href={`${OFFICIAL_PLUGIN_CATALOG_REPOSITORY}/commit/${source.commit}`} target="_blank" rel="noreferrer">
          latch-code/plugin-market · <code>{source.commit.slice(0, 12)}</code>
        </a>
      </>
    )
  }
  return (
    <Listing
      items={
        source.kind === 'npm'
          ? [COPY.npm, source.name, source.registry, ...(source.modified ? [COPY.modified(source.version)] : [])]
          : source.kind === 'catalog'
            ? [COPY.catalog, ...(source.modified ? [COPY.modified(source.version)] : [])]
            : [source.kind === 'creator' ? COPY.creator : COPY.local]
      }
    />
  )
}

function externalSourceLines(source: PluginExternalSource, computer: string | undefined, path?: string): string[] {
  const location =
    source.kind === 'github'
      ? [COPY.github, source.repository, source.ref + ' · ' + source.commit]
      : source.kind === 'git'
        ? [COPY.git, source.repository, source.ref + ' · ' + source.commit]
        : source.kind === 'local-folder'
          ? [computer ? COPY.folderOn(computer) : COPY.folder, source.directory]
          : [computer ? COPY.bundleOn(computer) : COPY.bundle, source.file]
  return path ? [...location, path] : location
}

export function PluginExternalSourceText({ source }: { source: PluginExternalSource }) {
  const computer = useRemoteManagedComputerName()
  return <Listing items={externalSourceLines(source, computer)} />
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string')

function validCapabilities(value: unknown): boolean {
  if (!record(value)) return false
  return Object.entries(value).every(([key, capability]) => {
    switch (key) {
      case 'tasks.read':
      case 'tasks.readOwn':
      case 'tasks.continue':
        return capability === true
      case 'tasks.start':
        return record(capability) && (capability.projects === 'any' || strings(capability.projects))
      case 'storage':
        return Array.isArray(capability) && capability.every(scope => scope === 'plugin' || scope === 'project' || scope === 'session')
      case 'plugin.methods':
      case 'links':
        return strings(capability)
      case 'plugin.settings':
        return capability === 'read' || capability === 'write'
      default:
        return false
    }
  })
}

function validSource(value: unknown): boolean {
  if (!record(value)) return false
  switch (value.kind) {
    case 'local':
    case 'creator':
      return true
    case 'catalog':
      return (
        typeof value.version === 'string'
        && (value.commit === undefined || (typeof value.commit === 'string' && /^[0-9a-f]{40}$/u.test(value.commit)))
      )
    case 'npm':
      return typeof value.version === 'string' && typeof value.name === 'string' && typeof value.registry === 'string'
    case 'external': {
      const origin = value.source
      if (typeof value.version !== 'string' || typeof value.pluginId !== 'string' || typeof value.path !== 'string' || !record(origin))
        return false
      switch (origin.kind) {
        case 'github':
          return typeof origin.repository === 'string' && typeof origin.ref === 'string' && typeof origin.commit === 'string'
        case 'git':
          return (
            typeof origin.repository === 'string'
            && typeof origin.ref === 'string'
            && typeof origin.commit === 'string'
            && GIT_PLUGIN_OID.test(origin.commit)
          )
        case 'local-folder':
          return typeof origin.directory === 'string'
        case 'local-bundle':
          return typeof origin.file === 'string'
        default:
          return false
      }
    }
    default:
      return false
  }
}

function validFileDiff(value: unknown): boolean {
  if (!record(value)) return false
  if (value.kind !== 'text') return typeof value.kind === 'string' && Object.hasOwn(COPY.diffStatus, value.kind)
  const number = (item: unknown) => typeof item === 'number' && Number.isSafeInteger(item) && item >= 0
  return (
    (value.finalNewline === undefined || value.finalNewline === 'added' || value.finalNewline === 'removed')
    && Array.isArray(value.hunks)
    && value.hunks.length > 0
    && value.hunks.every(
      hunk =>
        record(hunk)
        && [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines].every(number)
        && Array.isArray(hunk.lines)
        && hunk.lines.length > 0
        && hunk.lines.every(
          line =>
            record(line)
            && typeof line.text === 'string'
            && (line.kind === 'add' || line.kind === 'remove' || line.kind === 'context')
            && (line.oldLine === undefined || number(line.oldLine))
            && (line.newLine === undefined || number(line.newLine)),
        ),
    )
  )
}

export function isPluginPackageReview(value: unknown, revision?: string): value is PluginPackageReview {
  if (!record(value) || typeof value.revision !== 'string' || (revision !== undefined && value.revision !== revision)) return false
  const base = value.baseAppliedRevision
  const wiring = value.wiring
  if (
    typeof value.version !== 'string'
    || (base !== null && typeof base !== 'string')
    || typeof value.confirmationRequired !== 'boolean'
    || !validSource(value.source)
    || (wiring !== undefined
      && (!record(wiring)
        || typeof wiring.hash !== 'string'
        || !/^[a-f0-9]{64}$/u.test(wiring.hash)
        || typeof wiring.widens !== 'boolean'
        || !Array.isArray(wiring.lines)
        || (wiring.widens && wiring.lines.length === 0)
        || !wiring.lines.every(line => record(line) && typeof line.label === 'string' && typeof line.value === 'string')))
  )
    return false
  const comparison = value.comparison
  if (base !== null && base !== value.revision && comparison === undefined) return false
  if (
    comparison !== undefined
    && (!record(comparison)
      || comparison.revision !== base
      || typeof comparison.version !== 'string'
      || typeof comparison.expandedPageCapabilities !== 'boolean'
      || typeof comparison.changedExecution !== 'boolean'
      || typeof comparison.manifestChanged !== 'boolean'
      || typeof comparison.changedSource !== 'boolean'
      || (comparison.source !== undefined && !validSource(comparison.source))
      || (comparison.manifestDiff !== undefined && (!comparison.manifestChanged || !validFileDiff(comparison.manifestDiff)))
      || (comparison.removedPageCapabilities !== undefined
        && (!Array.isArray(comparison.removedPageCapabilities)
          || !comparison.removedPageCapabilities.every(
            page => record(page) && typeof page.id === 'string' && typeof page.title === 'string' && validCapabilities(page.capabilities),
          )))
      || !Array.isArray(comparison.changedFiles)
      || !comparison.changedFiles.every(
        item =>
          record(item)
          && typeof item.path === 'string'
          && (item.change === 'added' || item.change === 'modified' || item.change === 'removed')
          && (item.diff === undefined || validFileDiff(item.diff)),
      ))
  )
    return false
  return (
    strings(value.hostModules)
    && strings(value.toolNames)
    && Array.isArray(value.panels)
    && value.panels.every(item => record(item) && typeof item.title === 'string' && typeof item.entry === 'string')
    && Array.isArray(value.pages)
    && value.pages.every(
      item =>
        record(item)
        && typeof item.id === 'string'
        && typeof item.title === 'string'
        && validCapabilities(item.capabilities)
        && (item.addedCapabilities === undefined || validCapabilities(item.addedCapabilities))
        && (item.addedSinceApplied === undefined || validCapabilities(item.addedSinceApplied)),
    )
    && Array.isArray(value.skills)
    && value.skills.every(item => record(item) && typeof item.name === 'string' && typeof item.file === 'string')
    && Array.isArray(value.dataPanels)
    && value.dataPanels.every(item => record(item) && typeof item.title === 'string')
    && Array.isArray(value.findings)
    && value.findings.every(item => record(item) && typeof item.kind === 'string' && (item.files === undefined || strings(item.files)))
  )
}

function PluginReviewUnavailable() {
  return (
    <InlineNotice tone="error" secure>
      {COPY.changed}
    </InlineNotice>
  )
}

const declarationFindings = new Set([
  'host-access',
  'workbench-access',
  'context-statistics',
  'agent-instructions',
  'starts-sessions',
  'continues-sessions',
  'reads-sessions',
  'reads-own-replies',
  'writes-storage',
  'calls-plugin-methods',
  'reads-plugin-settings',
  'changes-plugin-settings',
  'opens-links',
])

type Comparison = NonNullable<PluginPackageReview['comparison']>

function lineCounts(hunks: ChangeHunk[]): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const hunk of hunks)
    for (const line of hunk.lines) {
      if (line.kind === 'add') added++
      else if (line.kind === 'remove') removed++
    }
  return { added, removed }
}

/** One changed file, laid out like a turn's changed-files row: the folder quietly, the name, then how it changed. */
function PluginFileChange({ file }: { file: Comparison['changedFiles'][number] }) {
  const [open, setOpen] = useState(false)
  const { change, path, diff } = file
  const cut = path.lastIndexOf('/')
  const name = (
    <span className="plugin-diff-path">
      {cut >= 0 && (
        <span className="plugin-diff-folder">
          <VisibleText text={path.slice(0, cut + 1)} />
        </span>
      )}
      <VisibleText text={path.slice(cut + 1)} />
    </span>
  )
  // An edit is what a changed file usually is, so only an added or removed file says so on screen.
  const kind =
    change === 'modified' ? (
      <span className="sr-only">{COPY.fileChange.modified}</span>
    ) : (
      <span className="plugin-diff-change">{COPY.fileChange[change]}</span>
    )
  if (diff?.kind !== 'text')
    return (
      <div className="plugin-diff-file">
        <div className="plugin-diff-row plugin-diff-static">
          <span className="plugin-diff-slot" aria-hidden="true" />
          <span className="plugin-diff-name">{name}</span>
          <span className="plugin-diff-meta">{kind}</span>
        </div>
        <div className="plugin-diff-status">{diff ? COPY.diffStatus[diff.kind] : COPY.unavailableDiff}</div>
      </div>
    )
  const { added, removed } = lineCounts(diff.hunks)
  return (
    <div className="plugin-diff-file">
      <FoldHeader
        className="plugin-diff-row"
        open={open}
        onOpenChange={setOpen}
        meta={
          <>
            {kind}
            <span className="diff-stat">
              <span className={added ? 'diff-stat-add' : 'diff-stat-zero'}>+{formatNumber(added)}</span>
              <span className={removed ? 'diff-stat-remove' : 'diff-stat-zero'}>−{formatNumber(removed)}</span>
            </span>
          </>
        }>
        {name}
      </FoldHeader>
      <Collapse open={open} lazy>
        <div
          className="diff-body plugin-diff-body"
          role="region"
          tabIndex={0}
          dir="ltr"
          aria-label={COPY.diffLabel(escapeHiddenCharacters(path))}>
          <DiffHunks hunks={diff.hunks} />
          {diff.finalNewline && <div className="diff-note">{COPY.finalNewline[diff.finalNewline]}</div>}
        </div>
      </Collapse>
    </div>
  )
}

function PluginComparison({ comparison, pages }: { comparison: Comparison; pages: PluginPackageReview['pages'] }) {
  const files: Comparison['changedFiles'] = comparison.manifestChanged
    ? [
        { path: 'latch-plugin.json', change: 'modified', ...(comparison.manifestDiff ? { diff: comparison.manifestDiff } : {}) },
        ...comparison.changedFiles,
      ]
    : comparison.changedFiles
  return (
    <SettingsGroup title={COPY.changes}>
      <SettingsRow
        title={comparison.expandedPageCapabilities ? COPY.expanded : COPY.noExpanded}
        description={comparison.changedExecution ? COPY.changedExecution : undefined}
      />
      {pages.map(page =>
        page.addedSinceApplied ? (
          <SettingsRow
            key={`added:${page.id}`}
            title={<VisibleText text={`${page.title} · ${COPY.added}`} />}
            description={<Listing items={capabilityLines(page.addedSinceApplied)} />}
          />
        ) : null,
      )}
      {comparison.removedPageCapabilities?.map((page, index) => (
        <SettingsRow
          key={`removed:${page.id}:${index}`}
          title={<VisibleText text={`${page.title} · ${COPY.removed}`} />}
          description={<Listing items={capabilityLines(page.capabilities)} />}
        />
      ))}
      {comparison.changedSource && comparison.source && (
        <SettingsRow title={COPY.previousSource} description={<PluginSourceText source={comparison.source} />} />
      )}
      {files.length > 0 && (
        <div className="plugin-diff-files">
          <h4>{COPY.changedFiles(files.length)}</h4>
          {files.map((file, index) => (
            <PluginFileChange key={`${file.path}:${index}`} file={file} />
          ))}
        </div>
      )}
    </SettingsGroup>
  )
}

export function PluginRiskFacts({ review, extra }: { review: PluginPackageReview; extra?: ReactNode }) {
  const remoteComputer = useRemoteManagedComputerName()
  if (!isPluginPackageReview(review)) return <PluginReviewUnavailable />
  const comparison = review.comparison
  const findings = review.findings.filter(finding => !declarationFindings.has(finding.kind))
  const version = comparison ? `${comparison.version} → ${review.version}` : review.version
  const hostWarningText = remoteComputer ? COPY.hostWarningOn(remoteComputer) : COPY.hostWarning
  const unapprovedLabel = remoteComputer ? COPY.unapprovedOn(remoteComputer) : COPY.unapproved
  return (
    <div className="plugin-risk-facts" data-secure="">
      <SettingsGroup>
        <SettingsRow title={COPY.source} description={<PluginSourceText source={review.source} />} />
        <SettingsRow title={comparison ? COPY.versionChange : COPY.version} description={<VisibleText text={version} />} />
        {extra}
      </SettingsGroup>
      {review.hostModules.length > 0 && <InlineNotice tone="warn">{hostWarningText}</InlineNotice>}
      {review.panels.length > 0 && <InlineNotice tone="warn">{COPY.panelWarning}</InlineNotice>}
      {remoteComputer && review.wiring && review.wiring.lines.length > 0 && (
        <SettingsGroup title={COPY.wiring}>
          {review.wiring.lines.map(({ label, value }, index) => (
            <SettingsRow key={index} title={<VisibleText text={label} />} description={<VisibleText text={value} />} />
          ))}
        </SettingsGroup>
      )}
      {comparison && <PluginComparison key={`${comparison.revision}:${review.revision}`} comparison={comparison} pages={review.pages} />}
      <SettingsGroup title={COPY.risk}>
        {review.hostModules.length > 0 && (
          <SettingsRow title={COPY.host} description={<Listing items={[COPY.hostRisk, ...review.hostModules]} />} />
        )}
        {review.toolNames.length > 0 && <SettingsRow title={COPY.tools} description={<Listing items={review.toolNames} />} />}
        {review.panels.length > 0 && (
          <SettingsRow
            title={COPY.panel}
            description={
              <Listing
                items={[
                  COPY.panelRisk,
                  ...review.panels.map(panel => [panel.title, panel.entry, ...(panel.context ? [COPY.context] : [])].join(' · ')),
                ]}
              />
            }
          />
        )}
        {review.pages.map(page => {
          const capabilities = capabilityLines(page.capabilities)
          const unapproved = comparison && page.addedCapabilities ? capabilityLines(page.addedCapabilities) : []
          return (
            <SettingsRow
              key={page.id}
              title={<VisibleText text={`${COPY.page} · ${page.title}`} />}
              description={
                <Listing
                  items={[
                    COPY.pageScope,
                    ...(capabilities.length ? capabilities : [COPY.noCapabilities]),
                    ...unapproved.map(item => unapprovedLabel + ' · ' + item),
                  ]}
                />
              }
            />
          )
        })}
        {review.skills.length > 0 && (
          <SettingsRow
            title={COPY.skills}
            description={<Listing items={[COPY.skillsRisk, ...review.skills.map(skill => `${skill.name} · ${skill.file}`)]} />}
          />
        )}
        {review.dataPanels.length > 0 && (
          <SettingsRow
            title={COPY.dataPanels}
            description={<Listing items={[COPY.dataPanelsInfo, ...review.dataPanels.map(panel => panel.title)]} />}
          />
        )}
      </SettingsGroup>
      {review.adoptsData && <InlineNotice tone="warn">{COPY.adoptsData}</InlineNotice>}
      {findings.length > 0 && (
        <SettingsGroup title={COPY.findings}>
          {findings.map(finding => (
            <SettingsRow
              key={finding.kind}
              title={
                <VisibleText
                  text={
                    Object.hasOwn(COPY.finding, finding.kind)
                      ? COPY.finding[finding.kind as keyof typeof COPY.finding]
                      : COPY.unknownFinding(finding.kind)
                  }
                />
              }
              description={finding.files?.length ? <Listing items={finding.files} /> : undefined}
            />
          ))}
        </SettingsGroup>
      )}
      <p className="settings-caption">{COPY.covered}</p>
    </div>
  )
}

export interface AppliedPluginChange {
  id?: string
  name: string
  version: string
  kind: ReturnType<typeof pluginChangeCopy>['kind']
  /** True when the plugin declares a settings page, options, services, model services or Harnesses to configure. */
  needsConfiguration?: boolean
  /** First standalone 「应用」 page (`placement` omitted), when present. */
  openApp?: { pluginId: string; appId: string; title: string }
}

export function PluginAppliedResult({ change }: { change: AppliedPluginChange }) {
  return (
    <div className="plugin-applied-result" role="status">
      <Icon icon={CheckGlyph} size={20} />
      <span>
        <VisibleText text={COPY.appliedStatus[change.kind](change.version)} />
      </span>
    </div>
  )
}

export type PluginMutationTarget = {
  id: string
  name: string
  operation: 'apply' | 'rollback' | 'enable'
  done?: AppliedPluginChange
  revision: string
}

const packagePath = (id: string) => `plugin-packages/${encodeURIComponent(id)}`

export type InstalledPluginReview = PluginPackageReview & { installId: string }

function reviewedBody(review: InstalledPluginReview) {
  return { requestId: newRequestId(), baseAppliedRevision: review.baseAppliedRevision, reviewedInstallId: review.installId }
}

export function pluginEnabledBody(review: InstalledPluginReview | false) {
  return review ? { ...reviewedBody(review), enabled: true as const } : { requestId: newRequestId(), enabled: false as const }
}

export function isInstalledPluginReview(value: unknown, revision: string): value is InstalledPluginReview {
  return isPluginPackageReview(value, revision) && typeof value.installId === 'string' && /^[A-Za-z0-9_-]{22}$/u.test(value.installId)
}

export function reviewedPluginMutation(target: PluginMutationTarget, review: InstalledPluginReview): { path: string; options: ApiOptions } {
  return {
    path: `${packagePath(target.id)}/${target.operation === 'enable' ? 'enabled' : target.operation}`,
    options: {
      method: 'POST',
      body:
        target.operation === 'enable'
          ? pluginEnabledBody(review)
          : {
              ...reviewedBody(review),
              revision: review.revision,
              ...(review.wiring?.widens ? { reviewedWiringHash: review.wiring.hash } : {}),
            },
    },
  }
}

/** The only action in the footer waits for the Host to describe the exact requested revision. */
type PluginMutationDialogProps = {
  target: PluginMutationTarget
  onConfirm: (review: InstalledPluginReview) => void
  onClose: () => void
  busy?: boolean
  failure?: string
  retryRequest?: (() => void) | undefined
}

export function PluginMutationDialog(props: PluginMutationDialogProps) {
  const { id, operation, revision } = props.target
  return <MutationReview key={JSON.stringify([id, operation, revision])} {...props} />
}

/**
 * The Host's review of one exact revision for one operation, read when the target changes. `review` is set only when the
 * Host described that revision with its install identity; a result for an earlier target is never returned.
 */
export function usePluginMutationReview(target: PluginMutationTarget | null) {
  const api = useApi()
  const id = target?.id
  const operation = target?.operation
  const revision = target?.revision
  const key = target ? JSON.stringify([id, operation, revision]) : ''
  const [state, setState] = useState<{ key: string; result: { review: InstalledPluginReview } | { error: string } } | null>(null)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (id === undefined || operation === undefined || revision === undefined) return undefined
    const controller = new AbortController()
    const query = new URLSearchParams({ operation, revision })
    const settle = (result: { review: InstalledPluginReview } | { error: string }) => {
      if (!controller.signal.aborted) setState({ key, result })
    }
    void api<{ review: unknown }>(`${packagePath(id)}/review?${query}`, { signal: controller.signal }).then(
      ({ review }) => settle(isInstalledPluginReview(review, revision) ? { review } : { error: COPY.changed }),
      cause => settle({ error: inlineError(cause) }),
    )
    return () => controller.abort()
  }, [api, id, operation, revision, key, retry])
  const result = state?.key === key ? state.result : null
  return {
    review: result && 'review' in result ? result.review : null,
    error: result && 'error' in result ? result.error : '',
    retry: () => {
      setState(null)
      setRetry(count => count + 1)
    },
  }
}

/** What the Host said about the revision: its risk facts and the local confirmation still to come, or why it is missing. */
export function PluginMutationReviewBody({
  name,
  review,
  fallback,
  submitting = false,
  error,
  onRetry,
}: {
  name?: string
  review: InstalledPluginReview | null
  fallback?: PluginPackageReview | undefined
  submitting?: boolean
  error: string
  onRetry: () => void
}) {
  const computer = useRemoteManagedComputerName()
  const shown = review ?? (!error && isPluginPackageReview(fallback) ? fallback : null)
  return (
    <div className="plugin-risk-facts">
      {name !== undefined && (
        <p className="plugin-review-name">
          <VisibleText text={name} />
        </p>
      )}
      {shown ? (
        <>
          <PluginRiskFacts review={shown} />
          {(computer || shown.confirmationRequired) && !submitting && (
            <InlineNotice tone={shown.confirmationRequired ? 'warn' : 'neutral'}>
              {computer ? PLUGIN_REACH_COPY.confirmSsh(computer) : COPY.onMac}
            </InlineNotice>
          )}
        </>
      ) : error ? (
        <InlineNotice tone="error" action={<Button onClick={onRetry}>{COPY.retry}</Button>}>
          {error}
        </InlineNotice>
      ) : (
        <Loading label={COPY.loading} />
      )}
    </div>
  )
}

export function reviewedPluginChange(review: PluginPackageReview) {
  const source = review.source
  if (review.baseAppliedRevision === null) return pluginChangeCopy('install')
  return pluginChangeCopy('version' in source && !source.modified ? 'update' : 'edit')
}

export function PluginWriteFeedback({
  busy,
  failure,
  uncertain,
  unknownMessage = COPY.uncertain,
  replacesInstalled = false,
}: {
  busy: boolean
  failure?: string | undefined
  uncertain: boolean
  unknownMessage?: string
  replacesInstalled?: boolean
}) {
  const flow = useInlineConfirmation(useId(), busy, 3)
  const view = flow?.view
  if (!busy && !flow && !failure && !uncertain)
    return replacesInstalled ? <div className="plugin-write-feedback">{COPY.replacesInstalled}</div> : null
  // A request that did not run leaves its line until the next answer replaces it: asking again must not move the dialog.
  const settled = view !== undefined && (view.phase === 'paused' || view.phase === 'failed')
  return (
    <div className="plugin-write-feedback">
      {busy && (
        <span role="status" className={settled ? 'sr-only' : undefined}>
          {view?.phase === 'waiting' ? CONFIRMATION_COPY.waiting : COPY.submitting}
        </span>
      )}
      {flow && view && (busy || view.phase === 'waiting' || view.phase === 'sending' || (!failure && !uncertain)) && (
        <>
          {view.phase === 'paused' && view.reason === 'blocked' ? (
            <BlockedLine blocked={view.blocked} canOpen={false} onDismiss={busy ? undefined : flow.actions.dismiss} />
          ) : (
            // The line above already says where to confirm: the confirmation adds only its 取消.
            <ConfirmationContent view={view} actions={flow.actions} waitingWords={false} />
          )}
        </>
      )}
      {failure && <InlineNotice tone="error">{failure}</InlineNotice>}
      {uncertain && !busy && <InlineNotice tone="warn">{unknownMessage}</InlineNotice>}
    </div>
  )
}

function MutationReview({ target, onConfirm, onClose, busy = false, failure, retryRequest }: PluginMutationDialogProps) {
  const { operation, done } = target
  const { review, error, retry } = usePluginMutationReview(done ? null : target)
  const change = operation === 'apply' && review ? reviewedPluginChange(review) : null
  const close = () => {
    if (done || !busy) onClose()
  }
  return (
    <Dialog
      open
      size="lg"
      secure
      className="plugin-mutation-dialog"
      title={done ? <VisibleText text={done.name} /> : (change?.review ?? COPY.review[operation])}
      dismissible={!!done || !busy}
      onClose={close}
      footer={
        done ? (
          <Button size="md" variant="primary" onClick={close}>
            {COPY.done}
          </Button>
        ) : (
          <>
            <PluginWriteFeedback
              busy={busy}
              failure={failure}
              uncertain={!!retryRequest}
              replacesInstalled={!!review && review.baseAppliedRevision !== null && operation !== 'enable'}
            />
            <Button size="md" disabled={busy} onClick={close}>
              {retryRequest && !busy ? COPY.close : COPY.cancel}
            </Button>
            <Button
              variant="primary"
              size="md"
              disabled={!retryRequest && review === null}
              loading={busy}
              onClick={() => {
                if (retryRequest) retryRequest()
                else if (review) onConfirm(review)
              }}>
              {retryRequest && !busy ? COPY.retrySame : (change?.confirm ?? COPY.confirm[operation])}
            </Button>
          </>
        )
      }>
      {done ? (
        <PluginAppliedResult change={done} />
      ) : (
        <PluginMutationReviewBody name={target.name} submitting={!busy && !!retryRequest} review={review} error={error} onRetry={retry} />
      )}
    </Dialog>
  )
}
