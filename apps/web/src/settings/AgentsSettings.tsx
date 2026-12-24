import { Fragment, useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { CircleArrowUp, ShieldCheck, ShieldQuestion } from 'lucide-react'
import {
  harnessAccountDirectories,
  runsPresetFallback,
  type AcpRegistryItem,
  type AcpRegistryResponse,
  type AgentPresetSettings,
  type AgentSettings,
  type AppSnapshot,
  type AgentPreset,
  type HarnessInfo,
  type HarnessOfferInfo,
  type HarnessOffersResponse,
} from '@latch-code/protocol'
import { ApiError, errorMessage, inlineError, isUncertain, MessageError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { deviceAccess, type DeviceAccess } from '../core/permissions.ts'
import { computerName, RUNS_AS_YOU_COPY, SETUP_COPY } from '../core/securityCopy.ts'
import { currentShell } from '../core/shell.ts'
import type { AgentPageTarget } from '../shell/routes.ts'
import {
  builtinHarness,
  defaultHarnessChoice,
  harnessName,
  LAST_USED,
  pinDefaults,
  readChoice,
  validModel,
  type DefaultHarnessChoice,
} from '../composerChoice.ts'
import { foundWithoutAdapter, missingText } from '../core/agentDetection.ts'
export { missingText } from '../core/agentDetection.ts'
import { hostOf } from '../format.ts'
import { ConfirmDialog } from '../components/overlays.tsx'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import { withConfirmation } from '../core/confirmations.ts'
import {
  Button,
  Menu,
  ButtonLink,
  ChoiceList,
  Collapse,
  Dialog,
  Hint,
  Icon,
  IconButton,
  InlineNotice,
  Switch,
  SwitchRow,
  TextAreaField,
  TextField,
  Tooltip,
  ValuePicker,
  CopyButton,
  AlertGlyph,
  CircleCheckGlyph,
  ExternalGlyph,
  FolderGlyph,
  FolderOpenGlyph,
  HistoryGlyph,
  PlusGlyph,
  RefreshGlyph,
  ShieldGlyph,
  CloseGlyph,
} from '@latch-code/ui'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import {
  IconTile,
  MiddleEllipsis,
  NavRow,
  NoteLine,
  ObjectRow,
  SectionHeading,
  SettingsGroup,
  SettingsRow,
  SkeletonRows,
} from './common.tsx'
import { readDenied } from './modelSettingsReads.ts'
import { useSectionRead } from './sectionMemory.ts'
import { FieldDialog } from './dialogs.tsx'
import { AgentProbe } from './AgentProbe.tsx'
import { LoginGroup } from './LoginGroup.tsx'
import { loginRuns, loginSurface, type LoginSurface } from '../panel/terminal/loginRuns.ts'
import { ExtensionsLink } from './ExtensionsLink.tsx'
import { SettingsPages, type SettingsLevel } from './navigation.tsx'
import { TerminalFillButton } from '../components/TerminalFillButton.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { harnessPresetCopy, licenseKind } from '../core/harnessPresetCopy.ts'
import { harnessAccountAlias } from '../core/harnessName.ts'

const COPY = defineCopy(
  {
    accounts: '账号',
    accountCount: (count: number) => `${formatNumber(count)} 个账号`,
    accountGroupLabel: (name: string, count: string) => `${name}，${count}`,
    defaultAccount: '默认账号',
    sharedHistory: '共用会话记录',
    separateHistory: '独立',
    defaultLaunch: '默认启动方式',
    addAccount: '添加账号…',
    accountTitle: (name: string) => `添加 ${name} 账号`,
    accountAlias: '账号名称',
    aliasExample: '例如：工作',
    accountDirectory: '已登录的配置目录',
    key: '此账号的 Cursor API 密钥',
    enterpriseAccount: 'Gemini Enterprise 账号',
    enterpriseDirectory: 'ADC 凭据目录',
    enterpriseHint: '填写这台 Mac 上存有 Gemini Enterprise 应用默认凭据（application_default_credentials.json）的目录绝对路径。',
    createAccountButton: '添加并登录',
    useExistingDirectory: '使用已有目录…',
    letLatchCreate: '由 Latch 创建目录',
    directoryHint: '填写这台 Mac 上此账号专用目录的绝对路径。',
    directoryBinding: '用这个账号开始的会话会一直绑定此目录。要用其他目录，请另加账号。',
    directoryLayout: '原生 CLI 登录和运行时使用的目录',
    chosenDirectory: '所选目录',
    accountFolder: '账号配置目录',
    copyAccountFolder: '复制完整路径',
    sessions: '会话记录',
    sharedDetail: '两个账号看到同一批会话，对话中途可直接换号',
    separateSessions: '完全独立',
    separateDetail: '各自的会话，换号时带上文字记录',
    chooseFolder: '选择文件夹…',
    pickerFailed: '无法打开文件夹选择窗口。请重试，或手动填写路径。',
    chooseHint: '选择这个账号已在使用的配置文件夹，也可以在选择窗口里新建一个空文件夹，或手动填写绝对路径。',
    addAccountButton: '添加账号',
    retryAccount: '重试添加',
    accountUnknown: '添加结果未知。重试会检查此账号是否已保存。',
    leaveAccount: '关闭',
    removeAccount: '移除账号',
    removeAccountConfirm: (name: string, sessions: number, removable: boolean) =>
      `从 Latch 移除「${name}」？${sessions > 0 ? `它的 ${formatNumber(sessions)} 个会话将无法继续。` : ''}${removable ? '' : '配置目录和登录会保留。'}`,
    removeDirectory: '同时删除 Latch 为它创建的目录',
    removeDirectoryHint: '登录和原生会话记录一并删除，无法恢复',
    removeDirectorySharedHint: (name: string) => `只删除这个账号的登录，无法恢复；会话记录和配置在默认 ${name} 中，不受影响`,
    directoryKept: '账号已移除，目录未能删除，仍保留在这台 Mac 上。',
    removeKeyAccountConfirm: (name: string) => `从 Latch 移除「${name}」？此账号在这台 Mac 上保存的 API 密钥也会删除。`,
    customStart: '自定义启动方式',
    environmentStored: '只存在这台 Mac 上，不再显示',
    notStarted: '还没有开启过会话',
    recheckAfterInstall: '；安装后点「重新检测」',
    found: '已找到',
    installCommand: '安装命令',
    copyInstall: '复制安装命令',
    homepage: '项目主页',
    open: '打开',
    variableName: '变量名',
    variableValue: '变量值',
    value: '值',
    removeVariable: '删除此变量',
    nameAndCommand: '请填写名称和启动命令。',
    customHarness: '自定义 Harness',
    programHere: '在这台 Mac 上运行的程序',
    presetDescription: (name: string, description: string) => `${name}：${description}`,
    install: '安装',
    launch: '启动方式',
    name: '名称',
    launchCommand: '启动命令',
    example: '例如 codex-acp',
    arguments: '参数',
    perLine: '每行一个',
    enableAfter: '添加后启用',
    environment: '环境变量',
    addVariable: '添加变量',
    noEnvironment: '没有环境变量',
    cancel: '取消',
    addHarness: '添加 Harness',
    editLaunch: '编辑启动方式',
    save: '保存',
    addEnvironment: '添加环境变量',
    updateEnvironment: '修改环境变量',
    editValue: '修改',
    editValueName: (key: string) => `修改 ${key}`,
    add: '添加',
    environmentExample: '例如 OPENAI_BASE_URL',
    invalidVariable: '只能包含字母、数字和下划线，不能以数字开头',
    rename: '重命名…',
    enabled: '启用',
    edit: '编辑…',
    command: '命令',
    none: '无',
    addEllipsis: '添加…',
    set: '已设置',
    remove: '移除',
    detection: '检测',
    checkAgain: '重新检测',
    notLaunchable: '还不能启动',
    updateNeeded: '需要升级',
    commandFound: '已找到命令',
    copyUpdate: '复制升级命令',
    copyCommandPath: '复制命令路径',
    upgradeCommand: '升级命令',
    updateAvailable: '有新版本',
    newerThan: (latest: string, current: string) => `${latest}（当前 ${current}）`,
    definitionProblem: '定义有问题',
    listed: 'Latch 已收录',
    unverified: '未验证的定义',
    differentCommand: '命令或参数与 Latch 收录的不同',
    extensions: '技能、命令、MCP 与插件',
    deleteHarness: '删除 Harness',
    ownedBy: (plugin: string) => `由 ${plugin} 提供`,
    delete: '删除',
    renameHarness: '重命名 Harness',
    notInstalled: '未安装',
    needsAttention: '需要处理',
    needsConfirm: '需要确认',
    programMoved: '命令找到了另一个程序',
    confirmedBefore: '原先确认的',
    confirmProgram: '确认新程序',
    confirmProgramName: (name: string) => `确认 ${name} 的新程序`,
    disabled: '已停用',
    available: '可用',
    versionUnread: '版本未读：添加并在这台 Mac 上确认后读取',
    howToInstall: '怎么装',
    installed: '已安装',
    builtIn: '内置，用你接入的模型服务',
    needsProvider: '需要模型服务',
    offers: '可以安装',
    notAdmin: '这台设备没有管理这台 Mac 的权限。',
    cannotRun: '此设备没有发起和继续会话的权限。',
    commandFirst: '先安装或配置 Harness 命令，再测试启动。',
    onThisMac: '这台 Mac 上',
    onComputer: (name: string) => ` ${name} 上`,
    launchWhere: (place: string) => `在${place}启动 · 外部 Harness`,
    openHomepage: (name: string) => `打开 ${name} 的项目主页`,
    invalidName: (key: string) => `环境变量名「${key}」无效，只能包含字母、数字和下划线。`,
    removeName: (name: string) => `移除 ${name}`,
    deleteConfirm: (name: string) => `删除「${name}」的启动配置和环境变量？它的会话正在运行时无法删除。`,
    editName: (name: string) => `编辑 ${name}`,
    via: (command: string) => `经 ${command}`,
    enableName: (name: string) => `启用 ${name}`,
    offerLabel: (name: string, note: string, launch: string) => `${name}，${note}，${launch}`,
    foundWithNote: (found: string, note: string) => `${found}，${note}`,
    needAdapter: (program: string) => `找到了 ${program}，还差让 Latch 连接它的适配器`,
    installHelp: (name: string) => `怎么装 ${name}`,
    copyInstallFor: (name: string) => `复制 ${name} 的安装命令`,
    pluginOffers: '插件提供',
    addPluginOffer: (name: string) => `添加 ${name}`,
    configurePlugin: '配置插件',
    newSessionDefault: '新会话默认',
    lastUsed: '上次所用',
    defaultTip: (fallback: string) =>
      `这台 Mac 上的新会话先选它，其他设备沿用各自上次所用。定时任务和经 API 新建、未指定 Harness 的会话用 ${fallback}。`,
    defaultUnavailable: (name: string, now: string) => `${name} 现在不能开始，新会话用 ${now}`,
    defaultUnavailableNoOther: (name: string) => `${name} 现在不能开始`,
    cannotStart: '现在不能开始',
    saving: '正在保存…',
    openSource: '开源',
    proprietary: '专有',
    moreInstallable: (count: number) => `还有 ${formatNumber(count)} 个`,
    allInstallable: (count: number) => `共 ${formatNumber(count)} 个`,
    showAll: '全部',
    collapse: '收起',
    acpRegistry: '官方 Agent 注册表',
    browseRegistry: '官方 Agent 注册表…',
    registrySubtitle: (count: number, source: 'bundled' | 'remote') =>
      `收录 ${formatNumber(count)} 个可接入的外部 Agent（${source === 'remote' ? '已同步官方最新清单' : '内置离线快照'}）`,
    syncRegistry: '同步最新清单',
    searchRegistry: '搜索名称、命令或说明…',
    searchRegistryLabel: '搜索官方 Agent 注册表',
    registryEmpty: '没有匹配的外部 Agent',
    unverifiedRegistry: '未经预设验证',
    alreadyAdded: '已配置',
    viewConfigured: '查看',
  },
  {
    accounts: 'Accounts',
    accountCount: (count: number) => `${formatNumber(count)} accounts`,
    accountGroupLabel: (name: string, count: string) => `${name}, ${count}`,
    defaultAccount: 'Default account',
    sharedHistory: 'Shared history',
    separateHistory: 'Separate',
    defaultLaunch: 'Default launch',
    addAccount: 'Add account…',
    accountTitle: (name: string) => `Add ${name} account`,
    accountAlias: 'Account name',
    aliasExample: 'e.g. Work',
    accountDirectory: 'Signed-in configuration directory',
    key: 'Cursor API key for this account',
    enterpriseAccount: 'Gemini Enterprise account',
    enterpriseDirectory: 'ADC credentials directory',
    enterpriseHint:
      'Enter the absolute path on this Mac to the directory containing your Gemini Enterprise Application Default Credentials (application_default_credentials.json).',
    createAccountButton: 'Add and sign in',
    useExistingDirectory: 'Use an existing directory…',
    letLatchCreate: 'Let Latch create the directory',
    directoryHint: 'Enter the absolute path to this account’s own directory on this Mac.',
    directoryBinding: 'Sessions started with this account stay bound to this directory. To use another directory, add another account.',
    directoryLayout: 'Directories used for native CLI sign-in and sessions',
    chosenDirectory: 'Selected directory',
    accountFolder: 'Account folder',
    copyAccountFolder: 'Copy full path',
    sessions: 'Conversation history',
    sharedDetail: 'Both accounts see the same conversations and can switch mid-conversation',
    separateSessions: 'Fully separate',
    separateDetail: 'Each keeps its own conversations; switching carries a text record',
    chooseFolder: 'Choose folder…',
    pickerFailed: 'Couldn’t open the folder chooser. Try again, or enter the path.',
    chooseHint:
      'Choose the configuration folder this account already uses, create an empty one in the chooser, or enter its absolute path.',
    addAccountButton: 'Add account',
    retryAccount: 'Retry adding account',
    accountUnknown: 'Outcome unknown. Retrying checks whether this account was already saved.',
    leaveAccount: 'Close',
    removeAccount: 'Remove account',
    removeAccountConfirm: (name: string, sessions: number, removable: boolean) =>
      `Remove “${name}” from Latch?${sessions > 0 ? ` Its ${formatNumber(sessions)} ${sessions === 1 ? 'session' : 'sessions'} can no longer continue.` : ''}${removable ? '' : ' Its configuration directory and login will be kept.'}`,
    removeDirectory: 'Also delete the directory Latch created for it',
    removeDirectoryHint: 'Its login and native session records are deleted for good',
    removeDirectorySharedHint: (name: string) =>
      `Only this account’s login is deleted for good; conversation history and settings are in the default ${name} and stay as they are`,
    directoryKept: 'The account was removed, but its directory could not be deleted and stays on this Mac.',
    removeKeyAccountConfirm: (name: string) =>
      `Remove “${name}” from Latch? This also deletes the API key saved for this account on this Mac.`,
    customStart: 'Custom launch',
    environmentStored: 'Kept only on this Mac, never shown again',
    notStarted: 'No sessions started yet',
    recheckAfterInstall: ' After installing, check again.',
    found: 'Found',
    installCommand: 'Install command',
    copyInstall: 'Copy install command',
    homepage: 'Homepage',
    open: 'Open',
    variableName: 'Name',
    variableValue: 'Value',
    value: 'Value',
    removeVariable: 'Remove variable',
    nameAndCommand: 'Enter a name and a launch command.',
    customHarness: 'Custom Harness',
    programHere: 'A program that runs on this Mac',
    presetDescription: (name: string, description: string) => `${name} · ${description}`,
    install: 'Install',
    launch: 'Launch',
    name: 'Name',
    launchCommand: 'Launch command',
    example: 'e.g. codex-acp',
    arguments: 'Arguments',
    perLine: 'One per line',
    enableAfter: 'Enable after adding',
    environment: 'Environment variables',
    addVariable: 'Add variable',
    noEnvironment: 'No environment variables',
    cancel: 'Cancel',
    addHarness: 'Add Harness',
    editLaunch: 'Edit launch',
    save: 'Save',
    addEnvironment: 'Add environment variable',
    updateEnvironment: 'Update environment variable',
    editValue: 'Update',
    editValueName: (key: string) => `Update ${key}`,
    add: 'Add',
    environmentExample: 'e.g. OPENAI_BASE_URL',
    invalidVariable: 'Letters, digits and underscores only, not starting with a digit',
    rename: 'Rename…',
    enabled: 'Enable',
    edit: 'Edit…',
    command: 'Command',
    none: 'None',
    addEllipsis: 'Add…',
    set: 'Set',
    remove: 'Remove',
    detection: 'Detection',
    checkAgain: 'Check again',
    notLaunchable: 'Can’t launch yet',
    updateNeeded: 'Update required',
    commandFound: 'Command found',
    copyUpdate: 'Copy update command',
    copyCommandPath: 'Copy command path',
    upgradeCommand: 'Update command',
    updateAvailable: 'Update available',
    newerThan: (latest: string, current: string) => `${latest} (current ${current})`,
    definitionProblem: 'Definition has a problem',
    listed: 'Listed by Latch',
    unverified: 'Unverified definition',
    differentCommand: 'Command or arguments differ from Latch’s listing',
    extensions: 'Skills, commands, MCP, and plugins',
    deleteHarness: 'Delete Harness',
    ownedBy: (plugin: string) => `From ${plugin}`,
    delete: 'Delete',
    renameHarness: 'Rename Harness',
    notInstalled: 'Not installed',
    needsAttention: 'Needs attention',
    needsConfirm: 'Needs confirming',
    programMoved: 'The command finds another program',
    confirmedBefore: 'Confirmed before',
    confirmProgram: 'Confirm new program',
    confirmProgramName: (name: string) => `Confirm ${name}’s new program`,
    disabled: 'Off',
    available: 'Available',
    versionUnread: 'Version unread. Add and confirm on this Mac to read it.',
    howToInstall: 'How to install',
    installed: 'Installed',
    builtIn: 'Built in, uses your model services',
    needsProvider: 'Needs a model service',
    offers: 'Available to install',
    notAdmin: 'This device doesn’t have permission to manage this Mac.',
    cannotRun: 'This device can’t start or continue sessions.',
    commandFirst: 'Install or set up the Harness command, then test the launch.',
    onThisMac: 'on this Mac',
    onComputer: (name: string) => `on ${name}`,
    launchWhere: (place: string) => `Launches ${place} · External Harness`,
    openHomepage: (name: string) => `Open the ${name} homepage`,
    invalidName: (key: string) => `The environment variable “${key}” is invalid. Use only letters, numbers, and underscores.`,
    removeName: (name: string) => `Remove ${name}`,
    deleteConfirm: (name: string) =>
      `Delete the launch configuration and environment variables for “${name}”? Wait for its running sessions to finish before deleting it.`,
    editName: (name: string) => `Edit ${name}`,
    via: (command: string) => `Via ${command}`,
    enableName: (name: string) => `Enable ${name}`,
    offerLabel: (name: string, note: string, launch: string) => `${name}, ${note}, ${launch}`,
    foundWithNote: (found: string, note: string) => `${found}. ${note}`,
    needAdapter: (program: string) => `Found ${program}. Set up its adapter to connect it to Latch.`,
    installHelp: (name: string) => `How to install ${name}`,
    copyInstallFor: (name: string) => `Copy the ${name} install command`,
    pluginOffers: 'From plugins',
    addPluginOffer: (name: string) => `Add ${name}`,
    configurePlugin: 'Configure plugin',
    newSessionDefault: 'Default for new sessions',
    lastUsed: 'Last used',
    defaultTip: (fallback: string) =>
      `New sessions on this Mac start with it; other devices keep their own last choice. Schedules and sessions created through the API without a Harness use ${fallback}.`,
    defaultUnavailable: (name: string, now: string) => `${name} can’t start now; new sessions use ${now}`,
    defaultUnavailableNoOther: (name: string) => `${name} can’t start now`,
    cannotStart: 'Can’t start now',
    saving: 'Saving…',
    openSource: 'Open source',
    proprietary: 'Proprietary',
    moreInstallable: (count: number) => `${formatNumber(count)} more`,
    allInstallable: (count: number) => `${formatNumber(count)} total`,
    showAll: 'Show all',
    collapse: 'Collapse',
    acpRegistry: 'Official Agent Registry',
    browseRegistry: 'Official Agent Registry…',
    registrySubtitle: (count: number, source: 'bundled' | 'remote') =>
      `${formatNumber(count)} compatible external Agents (${source === 'remote' ? 'synced with official registry' : 'bundled offline snapshot'})`,
    syncRegistry: 'Sync latest',
    searchRegistry: 'Search name, command, or description…',
    searchRegistryLabel: 'Search official Agent registry',
    registryEmpty: 'No matching external Agents',
    unverifiedRegistry: 'Unverified external Agent',
    alreadyAdded: 'Configured',
    viewConfigured: 'View',
  },
)

export interface AgentsResponse {
  agents: AgentSettings[]
  presets: AgentPresetSettings[]
}
type Editing =
  | { kind: 'agent'; id: string }
  | { kind: 'new'; preset?: AgentPreset; offer?: HarnessOfferInfo; registry?: AcpRegistryItem; returnToRegistry?: boolean }
  | { kind: 'registry' }
  | null

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Where the Harnesses run, as a person on this device names that computer: 「这台 Mac」 in its own app, else its name. */
const onComputer = (local: boolean, hostName?: string) => (local ? COPY.onThisMac : COPY.onComputer(computerName(hostName)))
/** A session started with a definition is an external Harness's session: it decides its own reach, Latch does not isolate it. */
function FullAccessNote() {
  return <NoteLine icon={ShieldGlyph} brief={SETUP_COPY.externalNote} />
}
const lines = (text: string) =>
  text
    .split('\n')
    .map(item => item.trim())
    .filter(Boolean)

/**
 * Its command now finds another program than the one this Mac confirmed: saving the definition again on this Mac shows
 * the new one on the confirmation sheet, and binds it.
 */
const commandMoved = (harness?: HarnessInfo): boolean => harness?.status === 'unavailable' && harness.statusReason === 'moved'

/** A save waits this long at most for the catalog: queued syncs can keep one going, and the page stays busy meanwhile. */
const CATALOG_WAIT_MS = 5_000

/** What the Host found for an agent's command, in one line; ready is the default state and stays quiet. */
function Detection({ agent, preset, harness }: { agent: AgentSettings; preset?: AgentPreset; harness?: HarnessInfo }) {
  const missing = missingText(agent)
  if (missing)
    return (
      <span className="detect is-warn">
        <Icon icon={AlertGlyph} size={12} />
        <span>
          {missing}
          {preset ? COPY.recheckAfterInstall : ''}
        </span>
      </span>
    )
  const outdated = agent.detected.outdated
  if (outdated)
    return (
      <span className="detect is-warn">
        <Icon icon={AlertGlyph} size={12} />
        <span>{outdated.need}</span>
      </span>
    )
  if (harness?.status === 'unavailable' && harness.statusMessage)
    return (
      <span className="detect is-warn">
        <Icon icon={AlertGlyph} size={12} />
        <span>{harness.statusMessage}</span>
      </span>
    )
  return (
    <span className="detect is-ok">
      <Icon icon={CircleCheckGlyph} size={12} />
      <span className="detect-label">{COPY.found}</span>
      <MiddleEllipsis text={agent.detected.path ?? agent.command} className="detect-path" />
    </span>
  )
}

/** The preset's install command and project page as two rows of a card. */
function InstallRows({ preset, showInstall = true }: { preset: AgentPreset; showInstall?: boolean }) {
  return (
    <>
      {showInstall && preset.install && (
        <SettingsRow
          title={COPY.installCommand}
          description={<code className="settings-mono">{preset.install}</code>}
          trailing={
            <span className="command-actions">
              <CopyButton text={preset.install} label={COPY.copyInstall} />
              <TerminalFillButton command={preset.install} detached />
            </span>
          }
        />
      )}
      <SettingsRow
        title={COPY.homepage}
        description={`${hostOf(preset.homepage)} · ${harnessPresetCopy(preset).license}`}
        trailing={
          <ButtonLink
            variant="ghost"
            href={preset.homepage}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={COPY.openHomepage(preset.name)}>
            {COPY.open}
            <Icon icon={ExternalGlyph} size={12} />
          </ButtonLink>
        }
      />
    </>
  )
}

/** Name and value rows of a new definition's environment; values are written to the Host and never shown again. */
function EnvFields({
  entries,
  onChange,
}: {
  entries: Array<{ key: string; value: string }>
  onChange: (entries: Array<{ key: string; value: string }>) => void
}) {
  return (
    <>
      {entries.map((item, index) => (
        <div key={index} className="settings-row env-row">
          <input
            className="ui-input"
            aria-label={COPY.variableName}
            placeholder={COPY.variableName}
            value={item.key}
            spellCheck={false}
            autoComplete="off"
            onChange={event => {
              onChange(entries.map((entry, i) => (i === index ? { ...entry, key: event.target.value } : entry)))
            }}
          />
          <input
            className="ui-input"
            aria-label={COPY.variableValue}
            type="password"
            placeholder={COPY.value}
            value={item.value}
            autoComplete="new-password"
            onChange={event => {
              onChange(entries.map((entry, i) => (i === index ? { ...entry, value: event.target.value } : entry)))
            }}
          />
          <IconButton
            label={COPY.removeVariable}
            icon={CloseGlyph}
            onClick={() => {
              onChange(entries.filter((_, i) => i !== index))
            }}
          />
        </div>
      ))}
    </>
  )
}

/** An invalid variable name, or undefined. */
const invalidEnv = (entries: Array<{ key: string }>) => entries.find(item => item.key.trim() && !ENV_KEY.test(item.key.trim()))

/**
 * A new agent from a preset or a custom command: the definition and environment as fields in cards, then 添加 Agent.
 */
function AgentAdd({
  preset,
  offer,
  registry,
  local = true,
  hostName,
  onSaved,
  onCancel,
}: {
  preset?: AgentPreset
  /** A plugin's offer: its name, command and arguments as declared, which the Host checks again. */
  offer?: HarnessOfferInfo
  /** An entry picked from the official ACP Registry. */
  registry?: AcpRegistryItem
  local?: boolean
  hostName?: string
  onSaved: () => void
  onCancel: () => void
}) {
  const api = useApi()
  const [name, setName] = useState(offer?.name ?? registry?.name ?? preset?.name ?? '')
  const [command, setCommand] = useState(offer?.command ?? registry?.command ?? preset?.command ?? '')
  const [args, setArgs] = useState((offer?.args ?? registry?.args ?? preset?.args ?? []).join('\n'))
  const [env, setEnv] = useState<Array<{ key: string; value: string }>>(() =>
    registry ? Object.entries(registry.env).map(([key, value]) => ({ key, value })) : [],
  )
  const [enabled, setEnabled] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (!local) return
    if (!name.trim() || !command.trim()) {
      setError(COPY.nameAndCommand)
      return
    }
    const invalid = invalidEnv(env)
    if (invalid) {
      setError(COPY.invalidName(invalid.key))
      return
    }
    setBusy(true)
    setError('')
    try {
      const matchesPreset =
        preset !== undefined && command.trim() === preset.command && JSON.stringify(lines(args)) === JSON.stringify(preset.args)
      const body = {
        name: name.trim(),
        command: command.trim(),
        args: lines(args),
        enabled,
        ...(preset && (!registry || matchesPreset) ? { presetId: preset.id } : {}),
        ...(offer ? { offer: { pluginId: offer.pluginId, id: offer.id } } : {}),
        env: Object.fromEntries(env.filter(item => item.key.trim()).map(item => [item.key.trim(), item.value])),
      }
      // A new Harness is a new program: the Host asks for Touch ID on this Mac first.
      await withConfirmation(confirmation => api('agents', { method: 'POST', body, ...(confirmation ? { confirmation } : {}) }))
      onSaved()
    } catch (cause) {
      setError(inlineError(cause))
      setBusy(false)
    }
  }
  return (
    <form
      className="settings-subpage agent-add"
      onSubmit={event => {
        void save(event)
      }}>
      <SectionHeading
        title={offer ? offer.name : registry ? registry.name : preset ? COPY.customStart : COPY.customHarness}
        description={
          offer
            ? (offer.description ?? offer.pluginName)
            : registry
              ? registry.description
              : preset
                ? COPY.presetDescription(preset.name, harnessPresetCopy(preset).description)
                : COPY.programHere
        }
      />
      {!local && <InlineNotice tone="neutral">{SETUP_COPY.addAgentElsewhere(computerName(hostName))}</InlineNotice>}
      {preset && !registry && (
        <SettingsGroup title={COPY.install}>
          <InstallRows preset={preset} />
        </SettingsGroup>
      )}
      {registry && (registry.install || registry.homepage) && (
        <SettingsGroup title={COPY.install}>
          {registry.install && (
            <SettingsRow
              title={COPY.installCommand}
              description={<code className="settings-mono">{registry.install}</code>}
              trailing={
                <span className="command-actions">
                  <CopyButton text={registry.install} label={COPY.copyInstallFor(registry.name)} />
                  <TerminalFillButton command={registry.install} detached />
                </span>
              }
            />
          )}
          {registry.homepage && (
            <SettingsRow
              title={COPY.homepage}
              description={`${hostOf(registry.homepage)} · ${registry.license}`}
              trailing={
                <ButtonLink
                  variant="ghost"
                  href={registry.homepage}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={COPY.openHomepage(registry.name)}>
                  {COPY.open}
                  <Icon icon={ExternalGlyph} size={12} />
                </ButtonLink>
              }
            />
          )}
        </SettingsGroup>
      )}
      <SettingsGroup title={COPY.launch} note={<NoteLine icon={ShieldGlyph} brief={SETUP_COPY.agentFullAccess} />}>
        <div className="settings-card-body settings-fields">
          <TextField
            label={COPY.name}
            value={name}
            maxLength={80}
            autoComplete="off"
            readOnly={offer !== undefined}
            onChange={event => {
              setName(event.target.value)
            }}
          />
          <TextField
            label={COPY.launchCommand}
            value={command}
            spellCheck={false}
            autoComplete="off"
            placeholder={COPY.example}
            readOnly={offer !== undefined}
            onChange={event => {
              setCommand(event.target.value)
            }}
          />
          <TextAreaField
            label={COPY.arguments}
            hint={offer ? undefined : COPY.perLine}
            rows={3}
            value={args}
            spellCheck={false}
            readOnly={offer !== undefined}
            onChange={event => {
              setArgs(event.target.value)
            }}
          />
        </div>
        <SwitchRow className="settings-row" title={COPY.enableAfter} checked={enabled} onCheckedChange={setEnabled} />
      </SettingsGroup>
      <SettingsGroup
        title={COPY.environment}
        meta={
          <Button
            variant="link"
            size="xs"
            onClick={() => {
              setEnv(previous => [...previous, { key: '', value: '' }])
            }}>
            {COPY.addVariable}
          </Button>
        }
        caption={COPY.environmentStored}
        captionIcon="lock">
        {env.length === 0 && <SettingsRow title={COPY.noEnvironment} />}
        <EnvFields entries={env} onChange={setEnv} />
      </SettingsGroup>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      <InlineConfirm active={busy} rank={1} />
      <div className="settings-actions">
        <Button size="md" disabled={busy} onClick={onCancel}>
          {COPY.cancel}
        </Button>
        <Button size="md" type="submit" variant="primary" disabled={!local} loading={busy}>
          {COPY.addHarness}
        </Button>
      </div>
    </form>
  )
}

/** Edits an agent's command and arguments in a 560 dialog; any admin device saves them. */
function DefinitionDialog({
  open,
  agent,
  onSubmit,
  onClose,
}: {
  open: boolean
  agent: AgentSettings
  onSubmit: (body: { command: string; args: string[] }) => Promise<string>
  onClose: () => void
}) {
  const form = useId()
  const [command, setCommand] = useState(agent.command)
  const [args, setArgs] = useState(agent.args.join('\n'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    if (open) {
      setCommand(agent.command)
      setArgs(agent.args.join('\n'))
      setError('')
    }
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!command.trim() || busy) return
    setBusy(true)
    const failure = await onSubmit({ command: command.trim(), args: lines(args) })
    setBusy(false)
    if (failure) setError(failure)
    else onClose()
  }
  return (
    <Dialog
      open={open}
      size="lg"
      title={COPY.editLaunch}
      onClose={() => {
        if (!busy) onClose()
      }}
      footer={
        <>
          <Button size="md" disabled={busy} onClick={onClose}>
            {COPY.cancel}
          </Button>
          <Button size="md" variant="primary" type="submit" form={form} disabled={!command.trim()} loading={busy}>
            {COPY.save}
          </Button>
        </>
      }>
      <form
        id={form}
        className="settings-form"
        onSubmit={event => {
          void submit(event)
        }}>
        <FullAccessNote />
        <TextField
          label={COPY.launchCommand}
          value={command}
          spellCheck={false}
          autoComplete="off"
          onChange={event => {
            setCommand(event.target.value)
          }}
        />
        <TextAreaField
          label={COPY.arguments}
          hint={COPY.perLine}
          rows={4}
          value={args}
          spellCheck={false}
          onChange={event => {
            setArgs(event.target.value)
          }}
        />
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
        <InlineConfirm active={busy} rank={1} />
      </form>
    </Dialog>
  )
}

/** Adds one environment variable to an agent; the value goes to the Host and is never shown again. */
function EnvDialog({
  open,
  initialKey,
  onSubmit,
  onClose,
}: {
  open: boolean
  initialKey?: string
  onSubmit: (key: string, value: string) => Promise<string>
  onClose: () => void
}) {
  const form = useId()
  const [key, setKey] = useState(initialKey ?? '')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [wasOpen, setWasOpen] = useState(open)
  const [seenKey, setSeenKey] = useState(initialKey)
  if (wasOpen !== open || seenKey !== initialKey) {
    setWasOpen(open)
    setSeenKey(initialKey)
    if (open) {
      setKey(initialKey ?? '')
      setValue('')
      setError('')
    }
  }
  const close = () => {
    setKey('')
    setValue('')
    setError('')
    onClose()
  }
  const invalid = key.trim() !== '' && !ENV_KEY.test(key.trim())
  const editingExisting = Boolean(initialKey)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!key.trim() || invalid || busy) return
    setBusy(true)
    const failure = await onSubmit(key.trim(), value)
    setBusy(false)
    if (failure) setError(failure)
    else close()
  }
  return (
    <Dialog
      open={open}
      size="lg"
      title={editingExisting ? COPY.updateEnvironment : COPY.addEnvironment}
      subtitle={COPY.environmentStored}
      onClose={() => {
        if (!busy) close()
      }}
      footer={
        <>
          <Button size="md" disabled={busy} onClick={close}>
            {COPY.cancel}
          </Button>
          <Button size="md" variant="primary" type="submit" form={form} disabled={!key.trim() || invalid} loading={busy}>
            {editingExisting ? COPY.save : COPY.add}
          </Button>
        </>
      }>
      <form
        id={form}
        className="settings-form"
        onSubmit={event => {
          void submit(event)
        }}>
        <TextField
          label={COPY.variableName}
          value={key}
          spellCheck={false}
          autoComplete="off"
          readOnly={editingExisting}
          placeholder={COPY.environmentExample}
          error={invalid ? COPY.invalidVariable : undefined}
          onChange={event => {
            setKey(event.target.value)
            setError('')
          }}
        />
        <TextField
          label={COPY.value}
          type="password"
          value={value}
          autoComplete="new-password"
          onChange={event => {
            setValue(event.target.value)
          }}
        />
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
        <InlineConfirm active={busy} rank={1} />
      </form>
    </Dialog>
  )
}

export function AccountDialog({
  preset,
  directories,
  chooseDirectory,
  onAdded,
  onClose,
}: {
  preset: AgentPreset
  directories: Readonly<Record<string, string>> | undefined
  /** This Mac's desktop app: its folder chooser for an existing directory, which only fills the form. */
  chooseDirectory?: (() => Promise<string | undefined>) | undefined
  /** `created`: Latch made the account's directory, so nothing is logged in there yet. */
  onAdded: (agent: AgentSettings, created: boolean) => void
  onClose: (unknown: boolean) => void
}) {
  const api = useApi()
  const form = useId()
  const [cursorId] = useState(() => (directories ? undefined : `cursor-key-${crypto.randomUUID()}`))
  // Latch makes the directory wherever it can then run the program's own login in it, and for Claude, signed in there
  // with the official CLI; one request names one directory.
  const canCreate = directories !== undefined && (preset.login !== undefined || preset.id === 'claude-agent') && preset.id !== 'antigravity'
  // A Codex or Claude account keeps the default account's conversations or its own: the person says which, never assumed.
  const history = directories !== undefined && (preset.id === 'codex' || preset.id === 'claude-agent')
  const [sessions, setSessions] = useState<'shared' | 'separate'>()
  const [picking, setPicking] = useState(false)
  const [managedAccount] = useState(() => crypto.randomUUID())
  const [existing, setExisting] = useState(!canCreate)
  const [alias, setAlias] = useState('')
  const [directory, setDirectory] = useState('')
  const [apiKey, setApiKey] = useState('')
  const name = `${preset.name} · ${alias.trim()}`
  const create = directories !== undefined && !existing
  const ready =
    alias.trim() && (!history || sessions !== undefined) && (create || (directories ? directory.trim().startsWith('/') : apiKey.trim()))
  const [busy, setBusy] = useState(false)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const choose = async () => {
    if (!chooseDirectory || picking || busy || unknown) return
    setPicking(true)
    try {
      const picked = await chooseDirectory()
      if (picked) {
        setDirectory(picked)
        setError('')
      }
    } catch {
      setError(COPY.pickerFailed)
    } finally {
      setPicking(false)
    }
  }
  const readSaved = async (id: string) => {
    const saved = await api<AgentsResponse>('agents?recheck=0').catch(() => undefined)
    return saved?.agents.find(item => item.id === id && item.presetId === preset.id && item.name === name && item.account)
  }
  const save = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || !ready) return
    setBusy(true)
    setError('')
    try {
      if (unknown && cursorId) {
        const saved = await readSaved(cursorId)
        if (saved) {
          onAdded(saved, false)
          return
        }
      }
      const body = {
        presetId: preset.id,
        name,
        command: preset.command,
        args: preset.args,
        enabled: true,
        ...(history && sessions ? { sessions } : {}),
        ...(create
          ? { managedAccount, env: {} }
          : directories
            ? { accountDirectory: directory.trim(), env: {} }
            : { id: cursorId, env: { CURSOR_API_KEY: apiKey.trim() } }),
      }
      const { agent } = await withConfirmation(confirmation =>
        api<{ agent: AgentSettings }>('agents', { method: 'POST', body, ...(confirmation ? { confirmation } : {}) }),
      )
      onAdded(agent, create)
    } catch (cause) {
      if (unknown || isUncertain(cause)) {
        // On a repeated binding, the Host identifies a definition only when its canonical directory and preset match.
        const boundId = unknown && cause instanceof ApiError && cause.code === 'agent-account-bound' ? cause.details.agentId : undefined
        const id = cursorId ?? boundId
        const agent = typeof id === 'string' ? await readSaved(id) : undefined
        if (agent) {
          onAdded(agent, create)
          return
        }
        setUnknown(true)
      }
      setError(inlineError(cause))
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      secure
      className="harness-account-dialog"
      title={preset.id === 'antigravity' ? COPY.enterpriseAccount : COPY.accountTitle(preset.name)}
      size="lg"
      onClose={() => {
        if (!busy) onClose(unknown)
      }}
      footer={
        <>
          <Button size="md" disabled={busy} onClick={() => onClose(unknown)}>
            {unknown ? COPY.leaveAccount : COPY.cancel}
          </Button>
          <Button size="md" type="submit" form={form} variant="primary" loading={busy} disabled={!ready}>
            {unknown ? COPY.retryAccount : create && preset.login ? COPY.createAccountButton : COPY.addAccountButton}
          </Button>
        </>
      }>
      <form
        id={form}
        className="settings-form"
        onSubmit={event => {
          void save(event)
        }}>
        <TextField
          label={COPY.accountAlias}
          value={alias}
          placeholder={COPY.aliasExample}
          autoComplete="off"
          maxLength={80 - preset.name.length - 3}
          readOnly={busy || unknown}
          onChange={event => setAlias(event.target.value)}
        />
        {history && (
          // Fixed once the account is bound, so each option shows what it means; nothing is chosen for the person.
          // The radiogroup carries the name; the visible label is only its caption.
          <fieldset className="account-sessions" disabled={busy || unknown}>
            <span className="ui-field-label" aria-hidden="true">
              {COPY.sessions}
            </span>
            <ChoiceList<'shared' | 'separate'>
              label={COPY.sessions}
              value={sessions}
              options={[
                { value: 'shared', title: COPY.sharedHistory, description: COPY.sharedDetail },
                { value: 'separate', title: COPY.separateSessions, description: COPY.separateDetail },
              ]}
              onValueChange={value => {
                setSessions(value)
                setError('')
              }}
            />
          </fieldset>
        )}
        {create ? (
          <div>
            <Button
              variant="link"
              size="xs"
              disabled={busy || unknown}
              onClick={() => {
                setError('')
                setExisting(true)
              }}>
              {COPY.useExistingDirectory}
            </Button>
          </div>
        ) : directories ? (
          <>
            {chooseDirectory && (
              <div className="account-folder-actions">
                <Button
                  size="md"
                  variant="outline"
                  icon={FolderOpenGlyph}
                  disabled={busy || unknown}
                  loading={picking}
                  onClick={() => void choose()}>
                  {COPY.chooseFolder}
                </Button>
              </div>
            )}
            <TextField
              label={preset.id === 'antigravity' ? COPY.enterpriseDirectory : COPY.accountDirectory}
              value={directory}
              maxLength={4096}
              autoComplete="off"
              spellCheck={false}
              readOnly={busy || unknown}
              hint={`${preset.id === 'antigravity' ? COPY.enterpriseHint : chooseDirectory ? COPY.chooseHint : COPY.directoryHint} ${COPY.directoryBinding}`}
              onChange={event => setDirectory(event.target.value)}
            />
            <SettingsGroup title={COPY.directoryLayout}>
              {Object.entries(directories).map(([key, subdirectory]) => (
                <SettingsRow
                  key={key}
                  title={<code>{key}</code>}
                  description={subdirectory ? `${COPY.chosenDirectory}/${subdirectory}` : COPY.chosenDirectory}
                />
              ))}
            </SettingsGroup>
            {canCreate && (
              <div>
                <Button
                  variant="link"
                  size="xs"
                  disabled={busy || unknown}
                  onClick={() => {
                    setError('')
                    setExisting(false)
                  }}>
                  {COPY.letLatchCreate}
                </Button>
              </div>
            )}
          </>
        ) : (
          <TextField
            label={COPY.key}
            hint={COPY.environmentStored}
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            readOnly={busy || unknown}
            value={apiKey}
            onChange={event => setApiKey(event.target.value)}
          />
        )}
        {unknown && <InlineNotice tone="warn">{COPY.accountUnknown}</InlineNotice>}
        {error && <InlineNotice tone="error">{error}</InlineNotice>}
        <InlineConfirm active={busy} rank={1} />
      </form>
    </Dialog>
  )
}

/**
 * An added agent's page, in cards: everything on it changes from any admin device, and each change is on record. Detection
 * says what the Host found, with 重新检测 and, while missing, the install command.
 */
export function AgentPage({
  agent,
  preset,
  harness,
  checking,
  probe,
  probeDisabledReason,
  loginSurface: surface = { kind: 'none' },
  run = false,
  onRecheck,
  onSaved,
  onDeleted,
  onAddAccount,
  onOpenPlugin,
  on,
  local = false,
  sessions = 0,
}: {
  agent: AgentSettings
  preset?: AgentPreset
  harness?: HarnessInfo
  checking: boolean
  probe: boolean
  probeDisabledReason?: string
  loginSurface?: LoginSurface
  /** This device may start sessions, so it may ask about logging in and log out. */
  run?: boolean
  onRecheck: () => void
  onSaved: () => Promise<void>
  onDeleted: () => void
  onAddAccount?: ((preset: AgentPreset) => void) | undefined
  onOpenPlugin?: ((pluginId: string) => void) | undefined
  /** How many sessions this device sees on this Harness. */
  sessions?: number
  /** 「这台 Mac 上」 or 「 <name> 上」: where the definition starts. */
  on: string
  /** The desktop app on this Mac: the only place a command, its arguments or variables can change. */
  local?: boolean
}) {
  const api = useApi()
  const [saving, setSaving] = useState<'settings' | 'program' | null>(null)
  const busy = saving !== null
  const confirming = saving === 'program'
  const [error, setError] = useState('')
  const [confirmationAttempt, setConfirmationAttempt] = useState(0)
  const [confirmationError, setConfirmationError] = useState('')
  const confirmationErrorLine = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (confirmationError) confirmationErrorLine.current?.scrollIntoView({ block: 'nearest' })
  }, [confirmationError])
  const [dialog, setDialog] = useState<null | 'name' | 'definition' | 'env'>(null)
  const [editingEnvKey, setEditingEnvKey] = useState<string | undefined>(undefined)
  const [removing, setRemoving] = useState(false)
  const [removeDirectory, setRemoveDirectory] = useState(false)
  const [removed, setRemoved] = useState(false)
  const removable = local && agent.accountDirectoryRemovable === true
  const [enabled, setEnabled] = useState(agent.enabled)
  const [seen, setSeen] = useState(agent.enabled)
  if (seen !== agent.enabled) {
    setSeen(agent.enabled)
    setEnabled(agent.enabled)
  }
  const directories = preset && harnessAccountDirectories(preset.id)
  const canAddAccount = local && onAddAccount && preset && (directories || preset.id === 'cursor')
  // A plugin's own Harness runs what installing the plugin confirmed: it changes and goes with the plugin.
  const owned = agent.offer?.owned === true
  const canEditLaunch = local && !(directories && agent.account) && !owned
  const keyAccount = agent.account && agent.presetId === 'cursor'
  const id = encodeURIComponent(agent.id)

  /** One change. */
  const update = async (body: Record<string, unknown>, action: 'settings' | 'program' = 'settings'): Promise<string> => {
    setSaving(action)
    setError('')
    try {
      // Another command, other arguments or a variable's new value: the Host asks for Touch ID on this Mac first.
      await withConfirmation(confirmation => api(`agents/${id}`, { method: 'PUT', body, ...(confirmation ? { confirmation } : {}) }))
      if (action === 'program') await onSaved()
      else void onSaved()
      return ''
    } catch (cause) {
      return inlineError(cause)
    } finally {
      setSaving(null)
    }
  }
  const missing = missingText(agent) !== undefined
  const moved = !missing && !agent.detected.outdated && commandMoved(harness)
  const confirmMoved = async () => {
    setConfirmationError('')
    setConfirmationAttempt(attempt => attempt + 1)
    setConfirmationError(await update({ command: agent.command }, 'program'))
  }
  return (
    <>
      <SectionHeading
        title={agent.name}
        description={COPY.launchWhere(on)}
        action={
          <Button
            disabled={busy}
            onClick={() => {
              setDialog('name')
            }}>
            {COPY.rename}
          </Button>
        }
      />
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      <SettingsGroup>
        <SwitchRow
          className="settings-row"
          title={COPY.enabled}
          checked={enabled}
          disabled={busy}
          onCheckedChange={next => {
            setEnabled(next)
            void update({ enabled: next }).then(text => {
              if (text) {
                setError(text)
                setEnabled(agent.enabled)
              }
            })
          }}
        />
        {owned && agent.offer && (
          <SettingsRow
            title={COPY.ownedBy(agent.offer.pluginName ?? agent.offer.pluginId)}
            trailing={
              onOpenPlugin && (
                <Button variant="ghost" size="sm" onClick={() => onOpenPlugin(agent.offer!.pluginId)}>
                  {COPY.configurePlugin}
                </Button>
              )
            }
          />
        )}
      </SettingsGroup>
      <SettingsGroup
        title={COPY.launch}
        meta={
          canEditLaunch && (
            <Button
              variant="link"
              size="xs"
              disabled={busy}
              onClick={() => {
                setDialog('definition')
              }}>
              {COPY.edit}
            </Button>
          )
        }
        note={<FullAccessNote />}>
        {agent.started === false && <SettingsRow title={COPY.notStarted} />}
        <SettingsRow title={COPY.command} description={<MiddleEllipsis text={agent.command} className="settings-mono" />} />
        <SettingsRow
          title={COPY.arguments}
          description={agent.args.length > 0 ? <MiddleEllipsis text={agent.args.join(' ')} className="settings-mono" /> : COPY.none}
        />
      </SettingsGroup>
      <SettingsGroup
        title={COPY.environment}
        meta={
          canEditLaunch && (
            <Button
              variant="link"
              size="xs"
              disabled={busy}
              onClick={() => {
                setEditingEnvKey(undefined)
                setDialog('env')
              }}>
              {COPY.addEllipsis}
            </Button>
          )
        }
        caption={COPY.environmentStored}
        captionIcon="lock">
        <InlineConfirm active={saving === 'settings' && dialog === null} rank={1} />
        {agent.envKeys.length === 0 && <SettingsRow title={COPY.noEnvironment} />}
        {agent.envKeys.map(key => (
          <SettingsRow
            key={key}
            title={<code className="settings-mono">{key}</code>}
            description={COPY.set}
            trailing={
              canEditLaunch
              && !(keyAccount && agent.id.startsWith('cursor-key-') && key === 'CURSOR_API_KEY') && (
                <span className="command-actions">
                  <Button
                    variant="ghost"
                    disabled={busy}
                    aria-label={COPY.editValueName(key)}
                    onClick={() => {
                      setEditingEnvKey(key)
                      setDialog('env')
                    }}>
                    {COPY.editValue}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    aria-label={COPY.removeName(key)}
                    onClick={() => {
                      void update({ env: { [key]: null } }).then(text => {
                        if (text) setError(text)
                      })
                    }}>
                    {COPY.remove}
                  </Button>
                </span>
              )
            }
          />
        ))}
      </SettingsGroup>
      <SettingsGroup
        title={COPY.detection}
        meta={
          <Button variant="ghost" size="xs" icon={RefreshGlyph} loading={checking} onClick={onRecheck}>
            {COPY.checkAgain}
          </Button>
        }>
        {moved ? (
          <SettingsRow
            leading={<IconTile icon={AlertGlyph} />}
            title={COPY.programMoved}
            description={
              // Elsewhere the Host's reason says where it is confirmed.
              local ? (
                <MiddleEllipsis text={agent.detected.path ?? agent.command} className="settings-mono" />
              ) : (
                <Detection agent={agent} preset={preset} harness={harness} />
              )
            }
            trailing={
              local ? (
                <Button variant="secondary" disabled={busy} pending={confirming} onClick={() => void confirmMoved()}>
                  {COPY.confirmProgram}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <SettingsRow
            leading={<IconTile icon={missing || agent.detected.outdated ? AlertGlyph : CircleCheckGlyph} />}
            title={missing ? COPY.notLaunchable : agent.detected.outdated ? COPY.updateNeeded : COPY.commandFound}
            description={
              missing || agent.detected.outdated || harness?.status === 'unavailable' ? (
                <Detection agent={agent} preset={preset} harness={harness} />
              ) : (
                <MiddleEllipsis text={agent.detected.path ?? agent.command} className="settings-mono" />
              )
            }
            trailing={
              missing ? undefined : agent.detected.outdated ? (
                <span className="command-actions">
                  <CopyButton text={agent.detected.outdated.upgrade} label={COPY.copyUpdate} />
                  <TerminalFillButton command={agent.detected.outdated.upgrade} detached />
                </span>
              ) : agent.detected.path ? (
                <CopyButton text={agent.detected.path} label={COPY.copyCommandPath} />
              ) : undefined
            }
          />
        )}
        {moved && harness?.bound?.path && (
          <SettingsRow title={COPY.confirmedBefore} description={<MiddleEllipsis text={harness.bound.path} className="settings-mono" />} />
        )}
        {moved && local && confirmationAttempt > 0 && (
          <>
            <InlineConfirm key={confirmationAttempt} active={confirming} rank={1} reveal />
            {confirmationError && (
              <div ref={confirmationErrorLine}>
                <InlineNotice tone="error" secure>
                  {confirmationError}
                </InlineNotice>
              </div>
            )}
          </>
        )}
        {agent.detected.outdated && (
          <SettingsRow title={COPY.upgradeCommand} description={<span className="settings-mono">{agent.detected.outdated.upgrade}</span>} />
        )}
        {!missing && !agent.detected.outdated && agent.detected.update && (
          <SettingsRow
            leading={<IconTile icon={CircleArrowUp} />}
            title={COPY.updateAvailable}
            description={
              <span className="settings-mono">{COPY.newerThan(agent.detected.update.latest, agent.detected.update.current)}</span>
            }
            trailing={
              agent.detected.update.command ? (
                <span className="command-actions">
                  <CopyButton text={agent.detected.update.command} label={COPY.copyUpdate} />
                  <TerminalFillButton command={agent.detected.update.command} detached />
                </span>
              ) : undefined
            }
          />
        )}
        {agent.problem && (
          <SettingsRow
            leading={<IconTile icon={AlertGlyph} />}
            title={COPY.definitionProblem}
            description={<span className="detect is-warn">{agent.problem}</span>}
          />
        )}
        <SettingsRow
          leading={<IconTile icon={agent.verified ? ShieldCheck : ShieldQuestion} />}
          title={agent.verified ? COPY.listed : COPY.unverified}
          description={agent.verified ? undefined : COPY.differentCommand}
        />
        {preset && <InstallRows preset={preset} showInstall={missing} />}
      </SettingsGroup>
      {canAddAccount && preset && onAddAccount && (
        <SettingsGroup>
          <NavRow title={COPY.addAccount} onClick={() => onAddAccount(preset)} />
        </SettingsGroup>
      )}
      {harness?.login && <LoginGroup key={harness.id} harness={harness} allowed={run} surface={surface} probe={agent.lastProbe} />}
      {local && agent.accountPath && (
        <SettingsGroup>
          <SettingsRow
            title={COPY.accountFolder}
            description={
              <code className="account-save-path">
                <VisibleText text={agent.accountPath} />
              </code>
            }
            trailing={<CopyButton text={agent.accountPath} label={COPY.copyAccountFolder} size="xs" />}
          />
        </SettingsGroup>
      )}
      {harness && <ExtensionsLink title={COPY.extensions} harnessId={harness.id} />}
      {probe && (
        <AgentProbe
          agent={agent}
          disabled={busy}
          disabledReason={probeDisabledReason}
          onSaved={() => {
            void onSaved()
          }}
        />
      )}
      {!owned && (
        <SettingsGroup>
          <SettingsRow
            title={agent.account ? COPY.removeAccount : COPY.deleteHarness}
            trailing={
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => {
                  setRemoving(true)
                }}>
                {agent.account ? COPY.remove : COPY.delete}
              </Button>
            }
          />
        </SettingsGroup>
      )}
      <FieldDialog
        open={dialog === 'name'}
        title={COPY.renameHarness}
        label={COPY.name}
        initial={agent.name}
        maxLength={80}
        onSubmit={value => update({ name: value })}
        onClose={() => {
          setDialog(null)
        }}
      />
      <>
        <DefinitionDialog
          open={dialog === 'definition'}
          agent={agent}
          onSubmit={body => update(body)}
          onClose={() => {
            setDialog(null)
          }}
        />
        <EnvDialog
          open={dialog === 'env'}
          initialKey={editingEnvKey}
          onSubmit={(key, value) => update({ env: { [key]: value } })}
          onClose={() => {
            setEditingEnvKey(undefined)
            setDialog(null)
          }}
        />
      </>
      {removing && (
        <ConfirmDialog
          title={agent.account ? COPY.removeAccount : COPY.deleteHarness}
          danger
          confirmLabel={agent.account ? COPY.remove : COPY.delete}
          message={
            keyAccount
              ? COPY.removeKeyAccountConfirm(agent.name)
              : agent.account
                ? COPY.removeAccountConfirm(agent.name, sessions, removable)
                : COPY.deleteConfirm(agent.name)
          }
          extra={
            removable && !removed ? (
              <SwitchRow
                className="settings-row"
                title={COPY.removeDirectory}
                description={agent.sharedSessions ? COPY.removeDirectorySharedHint(preset?.name ?? agent.name) : COPY.removeDirectoryHint}
                checked={removeDirectory}
                onCheckedChange={setRemoveDirectory}
              />
            ) : undefined
          }
          onClose={() => {
            setRemoving(false)
            setRemoveDirectory(false)
            if (removed) onDeleted()
          }}
          onConfirm={async () => {
            if (removed) return
            let result: { directory?: 'removed' | 'kept' }
            try {
              result = await api(`agents/${id}${removeDirectory ? '?directory=remove' : ''}`, { method: 'DELETE' })
            } catch (cause) {
              throw new MessageError(errorMessage(cause), { cause })
            }
            if (result.directory === 'kept') {
              // The account is gone; the dialog stays to say its directory is not, and closing it leaves the page.
              setRemoved(true)
              throw new MessageError(COPY.directoryKept)
            }
            onDeleted()
          }}
        />
      )}
    </>
  )
}

/** Whether an engine can start now, in one word: quiet when it can, amber with its reason when it cannot. */
function EngineStatus({ agent, harness }: { agent: AgentSettings; harness?: HarnessInfo }) {
  const missing = missingText(agent)
  if (missing !== undefined || agent.problem || harness?.status === 'unavailable') {
    const reason = missing ?? agent.problem ?? harness?.statusMessage
    return (
      <span className="service-status" data-tone="warn" title={reason}>
        {missing !== undefined
          ? COPY.notInstalled
          : agent.detected.outdated
            ? COPY.updateNeeded
            : commandMoved(harness)
              ? COPY.needsConfirm
              : COPY.needsAttention}
      </span>
    )
  }
  if (!agent.enabled) return <span className="service-status">{COPY.disabled}</span>
  return (
    <span
      className="service-status"
      {...(agent.detected.update ? { title: COPY.newerThan(agent.detected.update.latest, agent.detected.update.current) } : {})}>
      {agent.detected.update ? COPY.updateAvailable : COPY.available}
    </span>
  )
}

interface HarnessAccountGroup {
  preset: AgentPresetSettings
  accounts: AgentSettings[]
  foundDefault: boolean
}
type EngineListItem = AgentSettings | HarnessAccountGroup

/** A group stays together as long as any member's command, or its default launch, is found. */
function isInstalled(item: EngineListItem): boolean {
  return 'accounts' in item ? item.foundDefault || item.accounts.some(agent => agent.detected.found) : item.detected.found
}

export const engineGroups = <T extends EngineListItem>(items: readonly T[]) => ({
  installed: items.filter(isInstalled),
  missing: items.filter(item => !isInstalled(item)),
})

/**
 * The presets with no saved definition: found on the computer (an executable with the command's name is there), which
 * stand with what is installed, and the rest, which can be installed. A Host that sends no detection finds none.
 */
export function presetGroups(presets: readonly AgentPresetSettings[], agents: readonly Pick<AgentSettings, 'presetId' | 'account'>[]) {
  const unsaved = presets.filter(preset => !agents.some(agent => !agent.account && agent.presetId === preset.id))
  return {
    found: unsaved.filter(preset => preset.detected?.found === true),
    installable: unsaved.filter(preset => preset.detected?.found !== true),
  }
}

export function settingsEngines(presets: readonly AgentPresetSettings[], agents: readonly AgentSettings[]) {
  const { found, installable } = presetGroups(presets, agents)
  const groupedPresets = new Set<string>()
  const groupFor = new Map<string, HarnessAccountGroup>()
  for (const preset of presets) {
    const matching = agents.filter(agent => agent.presetId === preset.id)
    const separate = matching.filter(agent => agent.account)
    if (separate.length === 0) continue
    // More than one verified definition can point at the same default account.
    const defaults = matching.filter(agent => agent.verified && !agent.account)
    const defaultAccount = defaults.find(agent => agent.id === preset.id) ?? defaults[0]
    // One more account is enough: it is an account of this Harness, not a Harness of its own.
    const accounts = defaultAccount ? [defaultAccount, ...separate] : separate
    const group = { preset, accounts, foundDefault: found.includes(preset) }
    groupedPresets.add(preset.id)
    for (const account of accounts) groupFor.set(account.id, group)
  }

  const entries: EngineListItem[] = []
  const emitted = new Set<HarnessAccountGroup>()
  for (const agent of agents) {
    const group = groupFor.get(agent.id)
    if (!group) entries.push(agent)
    else if (!emitted.has(group)) {
      emitted.add(group)
      entries.push(group)
    }
  }
  return { ...engineGroups(entries), found: found.filter(preset => !groupedPresets.has(preset.id)), installable }
}

function accountRowTitle(agent: AgentSettings, brand: string): string {
  if (!agent.account && agent.name === brand) return COPY.defaultAccount
  return harnessAccountAlias(agent.name, brand) || agent.name
}

/** 可以安装 stands on the section's own page, so asking for the presets is asking for that page. */
const editingOf = (target: AgentPageTarget): Editing => (target.kind === 'presets' ? null : target)

const commandBase = (command: string) => command.replace(/\\/g, '/').split('/').at(-1) ?? command

/** One engine: the row opens its page; the switch turns it on or off from any admin device. */
export function AgentRow({
  agent,
  preset,
  harness,
  busy,
  confirming = false,
  onOpen,
  onToggle,
  local = false,
  onConfirm,
  accountBrand,
}: {
  agent: AgentSettings
  preset?: AgentPreset
  harness?: HarnessInfo
  busy: boolean
  confirming?: boolean
  onOpen: () => void
  onToggle: () => void
  /** The desktop app on this Mac, where a moved command is confirmed. */
  local?: boolean
  /** Saves the definition as it is, which confirms the program its command now finds. */
  onConfirm?: () => void
  accountBrand?: string
}) {
  // Saved on the preset's adapter rather than its own program: said, with what the direct route needs.
  const viaAdapter = preset?.fallback !== undefined && runsPresetFallback(preset, commandBase(agent.command), agent.args)
  const words = preset && harnessPresetCopy(preset)
  const moved = missingText(agent) === undefined && !agent.detected.outdated && commandMoved(harness)
  const title = accountBrand ? accountRowTitle(agent, accountBrand) : agent.name
  const label = accountBrand ? `${accountBrand} · ${title}` : title
  // Keep the new path visible when a program moves. Ordinary account paths are in the detail page.
  const description =
    moved && agent.detected.path ? (
      <MiddleEllipsis text={agent.detected.path} className="settings-mono" />
    ) : !agent.verified || !preset ? (
      <MiddleEllipsis text={[agent.command, ...agent.args].join(' ')} className="settings-mono" />
    ) : accountBrand ? (
      // The folder each account keeps tells them apart; this Mac's own page has it.
      agent.accountPath && <MiddleEllipsis text={agent.accountPath} className="settings-mono" />
    ) : harness?.bound?.path ? (
      <MiddleEllipsis text={harness.bound.path} className="settings-mono" />
    ) : (
      ((viaAdapter ? words?.adapterDescription : undefined) ?? words?.description)
    )
  return (
    <ObjectRow
      className="agent-row"
      label={COPY.editName(label)}
      dim={missingText(agent) !== undefined}
      leading={accountBrand ? undefined : <MarkTile mark={agent.presetId} cold={harness?.status === 'unavailable'} size={24} />}
      title={
        <span className="settings-row-name">
          {title}
          {agent.offer ? (
            <span className="settings-row-note">
              {agent.offer.owned
                ? COPY.ownedBy(agent.offer.pluginName ?? agent.offer.pluginId)
                : (agent.offer.pluginName ?? agent.offer.pluginId)}
            </span>
          ) : (
            !agent.verified && <span className="settings-row-note">{COPY.unverified}</span>
          )}
        </span>
      }
      description={description}
      onOpen={onOpen}
      trailing={
        <>
          {accountBrand && agent.account && (agent.presetId === 'codex' || agent.presetId === 'claude-agent') && (
            <Tooltip content={agent.sharedSessions ? COPY.sharedHistory : COPY.separateHistory}>
              <span
                className="agent-account-history"
                role="img"
                tabIndex={0}
                aria-label={agent.sharedSessions ? COPY.sharedHistory : COPY.separateHistory}
                data-shared={agent.sharedSessions ? '' : undefined}>
                <Icon icon={agent.sharedSessions ? HistoryGlyph : FolderGlyph} size={14} />
              </span>
            </Tooltip>
          )}
          {viaAdapter && preset?.fallback && (
            <Hint label={COPY.via([preset.fallback.command, ...preset.fallback.args].join(' '))}>{words?.direct}</Hint>
          )}
          {moved && local && onConfirm ? (
            <Button
              variant="secondary"
              disabled={busy}
              pending={confirming}
              aria-label={COPY.confirmProgramName(label)}
              onClick={onConfirm}>
              {COPY.confirmProgram}
            </Button>
          ) : (
            <EngineStatus agent={agent} harness={harness} />
          )}
          <Switch label={COPY.enableName(label)} checked={agent.enabled} disabled={busy} onCheckedChange={onToggle} />
        </>
      }
    />
  )
}

/**
 * A preset found on this computer with no definition yet: 「已找到」 says only that an executable with that name is there,
 * so it is not drawn as ready. The row opens its start form, for a person who wants to change how it starts.
 */
/** Behind 已找到's ⓘ: a preset is run for its version only once it is confirmed on this Mac. */

function FoundRow({
  preset,
  onOpen,
  inAccountGroup = false,
}: {
  preset: AgentPresetSettings
  onOpen: () => void
  inAccountGroup?: boolean
}) {
  const outdated = preset.detected?.outdated
  const unread = preset.detected?.versionUnread === true
  // Under a brand the default is its default login, or for Cursor its launch without a key of its own.
  const title = inAccountGroup ? (harnessAccountDirectories(preset.id) ? COPY.defaultAccount : COPY.defaultLaunch) : preset.name
  return (
    <NavRow
      className="agent-row"
      leading={inAccountGroup ? undefined : <MarkTile mark={preset.id} size={24} />}
      record
      title={title}
      description={
        outdated ? (
          <span className="detect is-warn">
            <Icon icon={AlertGlyph} size={12} />
            <span>{outdated.need}</span>
          </span>
        ) : inAccountGroup ? (
          preset.accountPath && <MiddleEllipsis text={preset.accountPath} className="settings-mono" />
        ) : (
          <MiddleEllipsis text={preset.detected?.path ?? preset.command} className="settings-mono" />
        )
      }
      value={
        outdated ? (
          COPY.updateNeeded
        ) : unread ? (
          // Not run for its version until it is confirmed: 已找到 says only that the program is there.
          // The row's name already says it to assistive tech; pointer and touch get it as the word's tooltip.
          <Tooltip content={COPY.versionUnread} describe={false}>
            <span className="agent-found-unread">{COPY.found}</span>
          </Tooltip>
        ) : (
          COPY.found
        )
      }
      label={COPY.offerLabel(
        inAccountGroup ? `${preset.name} · ${title}` : title,
        outdated ? COPY.updateNeeded : unread ? COPY.foundWithNote(COPY.found, COPY.versionUnread) : COPY.found,
        COPY.customStart,
      )}
      onClick={onOpen}
    />
  )
}

export function AccountGroupRow({
  group,
  expanded,
  onSetExpanded,
  renderAccount,
  onOpenDefault,
}: {
  group: HarnessAccountGroup
  expanded: boolean
  onSetExpanded: (expanded: boolean) => void
  renderAccount: (agent: AgentSettings, brand: string) => ReactNode
  onOpenDefault: () => void
}) {
  const id = useId()
  const { preset, accounts, foundDefault } = group
  // The default login counts and comes first, saved or only found.
  const count = COPY.accountCount(accounts.length + (foundDefault ? 1 : 0))
  const program = preset.detected?.path
  return (
    <div className="agent-account-group">
      <NavRow
        leading={<MarkTile mark={preset.id} size={24} />}
        record
        title={preset.name}
        description={program ? <MiddleEllipsis text={program} className="settings-mono" /> : undefined}
        value={count}
        label={COPY.accountGroupLabel(preset.name, count)}
        disclosure={{ expanded, controls: id }}
        onClick={() => onSetExpanded(!expanded)}
      />
      <Collapse id={id} open={expanded} onReveal={() => onSetExpanded(true)} className="agent-account-list">
        {foundDefault && <FoundRow preset={preset} inAccountGroup onOpen={onOpenDefault} />}
        {accounts.map(account => renderAccount(account, preset.name))}
      </Collapse>
    </div>
  )
}

/**
 * A preset that is not on this computer. 「怎么装」 opens the command, copying it and looking again; Latch installs
 * nothing. The start form stays one step further, under 「自定义启动方式」, for a program that is somewhere else.
 */
function InstallRow({
  preset,
  checking,
  onRecheck,
  onCustom,
}: {
  preset: AgentPresetSettings
  checking: boolean
  onRecheck: () => void
  onCustom: () => void
}) {
  const [open, setOpen] = useState(false)
  const program = foundWithoutAdapter(preset.detected)
  const words = harnessPresetCopy(preset)
  return (
    <div className="agent-install">
      <SettingsRow
        className="agent-preset"
        leading={<MarkTile mark={preset.id} size={24} />}
        record
        title={
          <span className="settings-row-name">
            {preset.name}
            <LicenseMark license={words.license} />
          </span>
        }
        description={program ? COPY.needAdapter(program) : words.description}
        trailing={
          <Button
            variant="outline"
            aria-expanded={open}
            aria-label={COPY.installHelp(preset.name)}
            onClick={() => {
              setOpen(!open)
            }}>
            {COPY.howToInstall}
          </Button>
        }
      />
      <Collapse open={open} lazy>
        <div className="agent-how">
          <div className="agent-how-command">
            {preset.install && (
              <>
                <span className="agent-how-prompt" aria-hidden="true">
                  $
                </span>
                <code>{preset.install}</code>
              </>
            )}
            <span className="agent-how-actions">
              {preset.install && <CopyButton text={preset.install} label={COPY.copyInstallFor(preset.name)} size="xs" />}
              {preset.install && <TerminalFillButton command={preset.install} detached />}
              <Button size="xs" variant="ghost" icon={RefreshGlyph} loading={checking} onClick={onRecheck}>
                {COPY.checkAgain}
              </Button>
            </span>
          </div>
          {words.installNote && <p className="agent-how-note">{words.installNote}</p>}
          <span className="agent-how-custom">
            <Button variant="link" size="xs" onClick={onCustom}>
              {COPY.customStart}…
            </Button>
          </span>
        </div>
      </Collapse>
    </div>
  )
}

/** 开源 or 专有 beside a preset's name, in neutral ink; the licence as it is recorded is its tooltip. */
function LicenseMark({ license }: { license: string }) {
  return (
    <Tooltip content={license}>
      <span className="settings-row-note" tabIndex={0} data-license={licenseKind(license)}>
        {licenseKind(license) === 'open' ? COPY.openSource : COPY.proprietary}
      </span>
    </Tooltip>
  )
}

/** How many presets 可以安装 shows before 全部; one more than this is shown whole rather than folded. */
export const INSTALLABLE_SHOWN = 5

/** The presets 可以安装 shows now, and how many wait behind 全部. */
export function installableShown<T>(items: readonly T[], all: boolean): { shown: readonly T[]; hidden: number } {
  if (all || items.length <= INSTALLABLE_SHOWN + 1) return { shown: items, hidden: 0 }
  return { shown: items.slice(0, INSTALLABLE_SHOWN), hidden: items.length - INSTALLABLE_SHOWN }
}

/** The words of the 新会话默认 value: 上次所用 or the pinned Harness, named also while it cannot start. */
function defaultLabel(choice: DefaultHarnessChoice): string {
  if (choice.value === LAST_USED) return COPY.lastUsed
  return choice.options.find(entry => entry.harness.id === choice.value)?.label ?? choice.unavailable?.label ?? choice.value
}

/**
 * 新会话默认: the pin 设为新会话默认 writes, set here as well. Only this Mac's desktop app with 管理 sets it, as in the
 * model menu, since a pin applies to new sessions on this Mac alone; any other device reads it.
 */
function DefaultHarnessRow({ snapshot, onChanged }: { snapshot: AppSnapshot; onChanged: () => void | Promise<void> }) {
  const api = useApi()
  const [error, setError] = useState('')
  const catalog = snapshot.catalog
  if (!catalog?.features?.pinnedDefaults) return null
  const access = deviceAccess(snapshot, currentShell(), api)
  const canPin = !access.legacy && access.local && access.admin
  const choice = defaultHarnessChoice(catalog, readChoice(api, snapshot.device.id), access)
  const choose = async (value: string) => {
    setError('')
    const entry = choice.options.find(item => item.harness.id === value)
    const pin = value === LAST_USED || !entry ? null : { harness: entry.harness, model: validModel(catalog, catalog.defaults.model) }
    try {
      await api('preferences', { method: 'PUT', body: { defaults: pinDefaults(pin) } })
      await onChanged()
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }
  const unavailable = choice.unavailable
  const note = error
    ? { tone: 'err', text: error }
    : unavailable
      ? {
          tone: 'warn',
          text:
            access.local && choice.now && choice.now !== unavailable.label
              ? COPY.defaultUnavailable(unavailable.label, choice.now)
              : COPY.defaultUnavailableNoOther(unavailable.label),
        }
      : undefined
  return (
    <SettingsRow
      className="agent-default"
      title={COPY.newSessionDefault}
      tip={COPY.defaultTip(choice.fallback ?? '')}
      description={
        note && (
          <span className="agent-default-note" data-tone={note.tone}>
            {note.text}
          </span>
        )
      }
      trailing={
        canPin ? (
          <ValuePicker
            label={COPY.newSessionDefault}
            value={choice.value}
            bleed="end"
            width="sm"
            valueText={defaultLabel(choice)}
            pendingLabel={COPY.saving}
            options={[
              { value: LAST_USED, label: COPY.lastUsed },
              ...choice.options.map(entry => ({
                value: entry.harness.id,
                label: entry.label,
                media: <HarnessTile harness={entry.harness} size={20} />,
              })),
              ...(unavailable ? [{ value: unavailable.id, label: unavailable.label, disabledReason: COPY.cannotStart }] : []),
            ]}
            onValueChange={value => (value === choice.value ? undefined : choose(value))}
          />
        ) : (
          <span className="settings-row-value">{defaultLabel(choice)}</span>
        )
      }
    />
  )
}

function AcpRegistryPage({
  local,
  hostName,
  onPick,
  onOpenAgent,
}: {
  local: boolean
  hostName?: string
  onPick: (entry: AcpRegistryItem) => void
  onOpenAgent: (agentId: string) => void
}) {
  const api = useApi()
  const [registry, setRegistry] = useState<AcpRegistryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [syncing, setSyncing] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')

  const fetchRegistry = useCallback(
    async (refresh = false) => {
      if (refresh) setSyncing(true)
      else setLoading(true)
      setError('')
      try {
        const res = await api<AcpRegistryResponse>(refresh ? 'acp-registry?refresh=1' : 'acp-registry')
        setRegistry(res)
        if (refresh && res.refreshError) setError(res.refreshError)
      } catch (cause) {
        setError(errorMessage(cause))
      } finally {
        setLoading(false)
        setSyncing(false)
      }
    },
    [api],
  )

  useEffect(() => {
    void fetchRegistry(false)
  }, [fetchRegistry])

  const normalizedQuery = query.trim().toLowerCase()
  const filtered = (registry?.agents ?? []).filter(entry => {
    if (!normalizedQuery) return true
    return (
      entry.name.toLowerCase().includes(normalizedQuery)
      || entry.id.toLowerCase().includes(normalizedQuery)
      || entry.command.toLowerCase().includes(normalizedQuery)
      || entry.description.toLowerCase().includes(normalizedQuery)
    )
  })

  return (
    <div className="settings-subpage">
      <SectionHeading
        title={COPY.acpRegistry}
        description={registry ? COPY.registrySubtitle(registry.agents.length, registry.source) : undefined}
        action={
          registry?.refreshAvailable ? (
            <Button variant="outline" size="xs" icon={RefreshGlyph} loading={syncing} onClick={() => void fetchRegistry(true)}>
              {COPY.syncRegistry}
            </Button>
          ) : undefined
        }
      />
      {!local && <InlineNotice tone="neutral">{SETUP_COPY.addAgentElsewhere(computerName(hostName))}</InlineNotice>}
      {error && <InlineNotice tone="warn">{error}</InlineNotice>}
      <SettingsGroup note={<NoteLine icon={ShieldGlyph} brief={SETUP_COPY.agentFullAccess} />}>
        <div className="settings-card-body settings-fields">
          <TextField
            label={COPY.searchRegistryLabel}
            placeholder={COPY.searchRegistry}
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={event => setQuery(event.target.value)}
          />
        </div>
        {loading && !registry ? (
          <SkeletonRows count={5} lead={24} />
        ) : filtered.length === 0 ? (
          <SettingsRow title={COPY.registryEmpty} />
        ) : (
          filtered.map(entry => (
            <div key={entry.id} className="agent-install">
              <SettingsRow
                className="agent-preset"
                leading={<MarkTile mark={entry.presetId} size={24} />}
                record
                title={
                  <span className="settings-row-name">
                    <VisibleText text={entry.name} />
                    <LicenseMark license={entry.license} />
                    <span className="settings-row-note">{entry.presetId ? COPY.listed : COPY.unverifiedRegistry}</span>
                  </span>
                }
                description={
                  <>
                    <VisibleText text={entry.description} />
                    {' · '}
                    <code className="settings-mono">{[entry.command, ...entry.args].join(' ')}</code>
                  </>
                }
                trailing={
                  entry.configuredAgentId ? (
                    <Button variant="ghost" size="sm" onClick={() => onOpenAgent(entry.configuredAgentId!)}>
                      {COPY.alreadyAdded}
                    </Button>
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!local}
                      aria-label={COPY.addPluginOffer(entry.name)}
                      onClick={() => onPick(entry)}>
                      {entry.detected.found ? COPY.add : COPY.addEllipsis}
                    </Button>
                  )
                }
              />
              {!entry.detected.found && entry.install && (
                <div className="agent-how">
                  <div className="agent-how-command">
                    <span className="agent-how-prompt" aria-hidden="true">
                      $
                    </span>
                    <code>{entry.install}</code>
                    <span className="agent-how-actions">
                      <CopyButton text={entry.install} label={COPY.copyInstallFor(entry.name)} size="xs" />
                      <TerminalFillButton command={entry.install} detached />
                    </span>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </SettingsGroup>
    </div>
  )
}

export function AgentsSettings({
  snapshot,
  onChanged,
  initialPage,
  onOpenPlugin,
}: {
  snapshot: AppSnapshot
  /** Reads the snapshot again; settles once one read after the call is in. */
  onChanged: () => void | Promise<void>
  /** A page to open on, each time a new one is given. */
  initialPage?: AgentPageTarget | undefined
  onOpenPlugin?: ((pluginId: string) => void) | undefined
}) {
  const api = useApi()
  const [data, setData] = useSectionRead('agents')
  const [error, setError] = useState('')
  const [accountPreset, setAccountPreset] = useState<AgentPreset>()
  const [foldedAccounts, setFoldedAccounts] = useState<ReadonlySet<string>>(() => new Set())
  const [allInstallable, setAllInstallable] = useState(false)
  const [editing, setEditing] = useState<Editing>(initialPage ? editingOf(initialPage) : null)
  useEffect(() => {
    if (initialPage) setEditing(editingOf(initialPage))
  }, [initialPage])
  const [busy, setBusy] = useState(false)
  // Keep a failed confirmation beside its Harness when the request settles and the button becomes available again.
  const [confirmationTarget, setConfirmationTarget] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [offered, setOffers] = useSectionRead('harnessOffers')
  const offers = offered ?? []
  // 「插件提供」 is for this Mac's desktop app with 管理, the only device that may add one.
  const { local: offersLocal, admin: offersAdmin } = deviceAccess(snapshot, currentShell(), api)
  const offersHere = offersLocal && offersAdmin
  // Reads overlap (the first paint, the re-check behind it, a toggle's own read): an answer counts only if no read issued
  // after it has answered already, so a slow re-check never puts back what a later read replaced.
  const issued = useRef(0)
  const answered = useRef(0)
  /** Reads the definitions; `recheck: false` takes the Host's last look for every command instead of looking again. */
  const load = useCallback(
    async (recheck = true) => {
      const request = ++issued.current
      try {
        const [next, listed] = await Promise.all([
          api<AgentsResponse>(recheck ? 'agents' : 'agents?recheck=0'),
          offersHere ? api<HarnessOffersResponse>('harness-offers').catch(() => undefined) : undefined,
        ])
        if (request < answered.current) return
        answered.current = request
        setData(next)
        setOffers(listed?.offers ?? [])
        setError('')
      } catch (cause) {
        // A denied read takes the list away whatever answered before it.
        const denied = readDenied(cause)
        if (denied || request > answered.current) setError(errorMessage(cause))
        if (denied) {
          setData(null)
          setOffers(null)
        }
      }
    },
    [api, offersHere, setData, setOffers],
  )
  const first = useRef(data === null)
  useEffect(() => {
    let open = true
    // Opened for the first time this visit: the Host's last look draws the list at once, and the re-check that runs the
    // programs follows behind it while the section is still open. Opened again: the list kept from before is there, and
    // the re-check alone follows.
    if (first.current) {
      first.current = false
      void load(false).then(() => {
        if (open) void load()
      })
    } else void load()
    // An agent installed in a terminal shows up when the person comes back to this window.
    let lastAgainAt = 0
    const again = () => {
      if (document.visibilityState !== 'visible') return
      const now = Date.now()
      if (now - lastAgainAt < 2_000) return
      lastAgainAt = now
      void load()
    }
    window.addEventListener('focus', again)
    document.addEventListener('visibilitychange', again)
    return () => {
      open = false
      window.removeEventListener('focus', again)
      document.removeEventListener('visibilitychange', again)
    }
  }, [load])
  const recheck = async () => {
    setChecking(true)
    await load()
    void onChanged()
    setChecking(false)
  }
  /** The definitions and the catalog, read again: whether a command still finds a moved program is in the catalog. */
  const refreshed = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const catalog = Promise.race([onChanged(), new Promise<void>(resolve => (timer = setTimeout(resolve, CATALOG_WAIT_MS)))])
    await Promise.all([catalog, load()])
    clearTimeout(timer)
  }
  const done = () => {
    setEditing(null)
    void refreshed()
  }
  const toggle = async (agent: AgentSettings) => {
    setConfirmationTarget(null)
    setBusy(true)
    setError('')
    try {
      await api(`agents/${encodeURIComponent(agent.id)}`, { method: 'PUT', body: { enabled: !agent.enabled } })
      void onChanged()
      await load()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  /** Saves a moved definition as it is: the Host asks for Touch ID with the program its command now finds. */
  const confirmMoved = async (agent: AgentSettings) => {
    setConfirmationTarget(agent.id)
    setBusy(true)
    setError('')
    try {
      await withConfirmation(confirmation =>
        api(`agents/${encodeURIComponent(agent.id)}`, {
          method: 'PUT',
          body: { command: agent.command },
          ...(confirmation ? { confirmation } : {}),
        }),
      )
      // The row stays pending until the catalog no longer counts the program as moved.
      await refreshed()
      setConfirmationTarget(null)
    } catch (cause) {
      setError(inlineError(cause))
    } finally {
      setBusy(false)
    }
  }
  if (data === null && error) return <InlineNotice tone="error">{error}</InlineNotice>

  const builtin = builtinHarness(snapshot.catalog)
  const { local, admin } = deviceAccess(snapshot, currentShell(), api)
  const on = onComputer(local, snapshot.hostName)
  const { found, installable, installed, missing } = settingsEngines(data?.presets ?? [], data?.agents ?? [])
  const installableList = installableShown(installable, allInstallable)
  const custom = (preset: AgentPreset) => {
    setEditing({ kind: 'new', preset })
  }
  const newOffers = offers.filter(offer => !offer.agentId)
  const canManageAccounts = local && admin && snapshot.catalog?.features?.harnessAccounts === true
  const accountPresets =
    canManageAccounts && data
      ? data.presets.filter(
          preset =>
            (harnessAccountDirectories(preset.id) || preset.id === 'cursor')
            && (preset.detected?.found || data.agents.some(agent => agent.presetId === preset.id && agent.detected.found)),
        )
      : []
  const engineRow = (agent: AgentSettings, accountBrand?: string) => (
    <Fragment key={agent.id}>
      <AgentRow
        agent={agent}
        preset={data?.presets.find(item => item.id === agent.presetId)}
        harness={snapshot.catalog?.harnesses.find(item => item.id === agent.id)}
        busy={busy}
        accountBrand={accountBrand}
        confirming={busy && confirmationTarget === agent.id}
        onOpen={() => {
          setEditing({ kind: 'agent', id: agent.id })
        }}
        onToggle={() => {
          void toggle(agent)
        }}
        local={local}
        onConfirm={() => {
          void confirmMoved(agent)
        }}
      />
      {local && editing === null && confirmationTarget === agent.id && <InlineConfirm active={busy} rank={1} />}
    </Fragment>
  )
  const renderEngine = (entry: EngineListItem) => {
    if (!('accounts' in entry)) return engineRow(entry)
    const { preset } = entry
    return (
      <AccountGroupRow
        key={`preset:${preset.id}`}
        group={entry}
        expanded={!foldedAccounts.has(preset.id)}
        onSetExpanded={expanded => {
          setFoldedAccounts(previous => {
            const next = new Set(previous)
            if (expanded) next.delete(preset.id)
            else next.add(preset.id)
            return next
          })
        }}
        renderAccount={engineRow}
        onOpenDefault={() => custom(preset)}
      />
    )
  }
  const main = (
    <>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      {snapshot.catalog?.features?.pinnedDefaults && (
        <SettingsGroup>
          <DefaultHarnessRow snapshot={snapshot} onChanged={onChanged} />
        </SettingsGroup>
      )}
      <SettingsGroup
        title={COPY.installed}
        meta={
          <Button
            variant="outline"
            icon={PlusGlyph}
            onClick={() => {
              setEditing({ kind: 'new' })
            }}>
            {COPY.customHarness}
          </Button>
        }
        note={<NoteLine icon={ShieldGlyph} brief={RUNS_AS_YOU_COPY.engines(on)} />}>
        {builtin && (
          <SettingsRow
            className="agent-row"
            leading={<HarnessTile harness={builtin} size={24} />}
            record
            title={harnessName(builtin)}
            description={COPY.builtIn}
            trailing={<span className="service-status">{builtin.status === 'ready' ? COPY.available : COPY.needsProvider}</span>}
          />
        )}
        {accountPresets.length > 0 && (
          <SettingsRow
            title={COPY.accounts}
            trailing={
              <Menu
                label={COPY.addAccount}
                align="end"
                sections={[
                  {
                    id: 'presets',
                    items: accountPresets.map(preset => ({
                      id: preset.id,
                      label: preset.name,
                      onSelect: () => setAccountPreset(preset),
                    })),
                  },
                ]}
                trigger={menu => (
                  <Button variant="outline" size="xs" icon={PlusGlyph} {...menu}>
                    {COPY.addAccount}
                  </Button>
                )}
              />
            }
          />
        )}
        {data ? (
          <>
            {installed.map(renderEngine)}
            {found.map(preset => (
              <FoundRow key={preset.id} preset={preset} onOpen={() => custom(preset)} />
            ))}
          </>
        ) : (
          <SkeletonRows count={4} lead={24} />
        )}
      </SettingsGroup>
      {offersHere && newOffers.length > 0 && (
        <SettingsGroup title={COPY.pluginOffers}>
          {newOffers.map(offer => (
            <div key={`${offer.pluginId}:${offer.id}`} className="agent-install">
              <SettingsRow
                className="agent-row is-static"
                leading={<MarkTile mark={undefined} size={24} />}
                title={
                  <span className="settings-row-name">
                    {offer.name}
                    <span className="settings-row-note">{offer.pluginName}</span>
                  </span>
                }
                description={<MiddleEllipsis text={[offer.command, ...offer.args].join(' ')} className="settings-mono" />}
                trailing={
                  <>
                    <span className="service-status" data-tone={offer.found ? undefined : 'warn'}>
                      {offer.found ? COPY.installed : COPY.notInstalled}
                    </span>
                    <Button
                      variant="outline"
                      aria-label={COPY.addPluginOffer(offer.name)}
                      disabled={!offer.found}
                      onClick={() => {
                        setEditing({ kind: 'new', offer })
                      }}>
                      {COPY.add}
                    </Button>
                  </>
                }
              />
              {!offer.found && offer.install && (
                <div className="agent-how">
                  <div className="agent-how-command">
                    <span className="agent-how-prompt" aria-hidden="true">
                      $
                    </span>
                    <code>{offer.install}</code>
                    <span className="agent-how-actions">
                      <CopyButton text={offer.install} label={COPY.copyInstallFor(offer.name)} size="xs" />
                      <TerminalFillButton command={offer.install} detached />
                    </span>
                  </div>
                </div>
              )}
            </div>
          ))}
        </SettingsGroup>
      )}
      {(missing.length > 0 || installable.length > 0 || admin) && (
        <SettingsGroup
          title={COPY.offers}
          meta={
            admin ? (
              <Button variant="link" size="xs" onClick={() => setEditing({ kind: 'registry' })}>
                {COPY.browseRegistry}
              </Button>
            ) : undefined
          }>
          {missing.map(renderEngine)}
          {installableList.shown.map(preset => (
            <InstallRow
              key={preset.id}
              preset={preset}
              checking={checking}
              onRecheck={() => void recheck()}
              onCustom={() => custom(preset)}
            />
          ))}
          {installable.length > INSTALLABLE_SHOWN + 1 && (
            <SettingsRow
              className="agent-install-more"
              title={allInstallable ? COPY.allInstallable(installable.length) : COPY.moreInstallable(installableList.hidden)}
              trailing={
                <Button variant="link" size="xs" aria-expanded={allInstallable} onClick={() => setAllInstallable(value => !value)}>
                  {allInstallable ? COPY.collapse : COPY.showAll}
                </Button>
              }
            />
          )}
        </SettingsGroup>
      )}
    </>
  )

  const levels: SettingsLevel[] = []
  if (editing?.kind === 'registry' || (editing?.kind === 'new' && editing.returnToRegistry))
    levels.push({
      key: 'registry',
      title: COPY.acpRegistry,
      onBack: () => {
        setEditing(null)
      },
      content: (
        <AcpRegistryPage
          local={local}
          hostName={snapshot.hostName}
          onPick={entry => {
            const linkedPreset = entry.presetId ? data?.presets.find(item => item.id === entry.presetId) : undefined
            setEditing({ kind: 'new', preset: linkedPreset, registry: entry, returnToRegistry: true })
          }}
          onOpenAgent={agentId => {
            setEditing({ kind: 'agent', id: agentId })
          }}
        />
      ),
    })
  if (editing?.kind === 'new')
    levels.push({
      key: `new:${editing.offer ? `offer:${editing.offer.pluginId}:${editing.offer.id}` : editing.registry ? `registry:${editing.registry.id}` : (editing.preset?.id ?? 'custom')}`,
      title: editing.offer
        ? editing.offer.name
        : editing.registry
          ? editing.registry.name
          : editing.preset
            ? COPY.customStart
            : COPY.customHarness,
      onBack: () => {
        setEditing(editing.returnToRegistry ? { kind: 'registry' } : null)
      },
      content: (
        <AgentAdd
          key={
            editing.offer
              ? `offer:${editing.offer.pluginId}:${editing.offer.id}`
              : editing.registry
                ? `registry:${editing.registry.id}`
                : (editing.preset?.id ?? 'custom')
          }
          preset={editing.preset}
          offer={editing.offer}
          registry={editing.registry}
          local={local}
          hostName={snapshot.hostName}
          onSaved={done}
          onCancel={() => {
            setEditing(editing.returnToRegistry ? { kind: 'registry' } : null)
          }}
        />
      ),
    })
  const agent = editing?.kind === 'agent' ? data?.agents.find(item => item.id === editing.id) : undefined
  if (agent)
    levels.push({
      key: `agent:${agent.id}`,
      title: agent.name,
      onBack: () => {
        setEditing(null)
      },
      content: (
        <AgentPage
          key={agent.id}
          agent={agent}
          preset={data?.presets.find(item => item.id === agent.presetId)}
          harness={snapshot.catalog?.harnesses.find(item => item.id === agent.id)}
          checking={checking}
          probe={snapshot.catalog?.features?.agentProbe === true}
          loginSurface={loginSurface(snapshot.catalog?.features)}
          run={snapshot.device.scopes?.includes('run') === true}
          probeDisabledReason={
            !snapshot.device.scopes?.includes('admin')
              ? COPY.notAdmin
              : !snapshot.device.scopes?.includes('run')
                ? COPY.cannotRun
                : !agent.detected.found
                  ? COPY.commandFirst
                  : undefined
          }
          onRecheck={() => {
            void recheck()
          }}
          onSaved={refreshed}
          onDeleted={done}
          onAddAccount={canManageAccounts ? setAccountPreset : undefined}
          {...(onOpenPlugin ? { onOpenPlugin } : {})}
          on={on}
          local={local}
          sessions={snapshot.tasks.filter(task => task.harnessId === agent.id).length}
        />
      ),
    })

  return (
    <>
      <SettingsPages main={main} levels={levels} />
      {canManageAccounts && accountPreset && (
        <AccountDialog
          key={accountPreset.id}
          preset={accountPreset}
          directories={harnessAccountDirectories(accountPreset.id)}
          chooseDirectory={currentShell()?.harnessAccounts?.chooseConfigDirectory}
          onClose={unknown => {
            setAccountPreset(undefined)
            if (unknown) void refreshed()
          }}
          onAdded={(item, created) => {
            setData(current => current && { ...current, agents: [...current.agents.filter(agent => agent.id !== item.id), item] })
            setAccountPreset(undefined)
            void refreshed()
            setEditing({ kind: 'agent', id: item.id })
            // Nothing is logged in to a directory Latch just made: the program's own login opens at once. A failure
            // here leaves the account's page, which offers the same login.
            if (!created || accountPreset.login === undefined) return
            const surface = loginSurface(snapshot.catalog?.features)
            if (surface.kind === 'latch') void loginRuns.start(api, { harnessId: item.id }).catch(() => undefined)
            else if (surface.kind === 'system')
              void api(`harnesses/${encodeURIComponent(item.id)}/login-terminal`, { method: 'POST', body: {} }).catch(() => undefined)
          }}
        />
      )}
    </>
  )
}
