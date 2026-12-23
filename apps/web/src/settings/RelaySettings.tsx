import { useEffect, useId, useRef, useState, type DragEvent, type PointerEvent, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Cloud, FileUp, GripVertical, Radio, Server } from 'lucide-react'
import {
  parseRelayFile,
  RELAY_FILE_BYTES,
  RELAY_LOCATIONS,
  RELAY_SETUP_SESSION,
  type NativeLinkInfo,
  type NativeRelayFile,
  type NativeRelayProfile,
  type NativeRelayTest,
  type RelayLocation,
  type RelaySetupTerminalResponse,
  type TerminalSummary,
} from '@latch-code/protocol'
import {
  ActionMenu,
  Button,
  ConfirmDialog,
  CopyButton,
  Dialog,
  Icon,
  InlineNotice,
  MoreGlyph,
  IconButton,
  SegmentedControl,
  Spinner,
  StatusWord,
  Switch,
  TextField,
  Tooltip,
  ValuePicker,
  type IconComponent,
  type MenuTriggerProps,
  type StatusTone,
} from '@latch-code/ui'
import { ApiError, errorMessage, inlineError, isUncertain, MessageError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { useInlineConfirmation, withConfirmation } from '../core/confirmations.ts'
import { ConfirmationContent } from '../components/InlineConfirm.tsx'
import { TerminalFillButton } from '../components/TerminalFillButton.tsx'
import type { DeviceAccess } from '../core/permissions.ts'
import { endedText } from '../panel/terminal/model.ts'
import { terminalAccountNote } from '../panel/terminal/accountNote.ts'
import { LazyTerminalScreen as TerminalScreen } from '../panel/terminal/LazyTerminal.tsx'
import { IconTile, SettingsGroup, SettingsRow } from './common.tsx'
import { canOpenSystemSettings, LocalNetworkNote, LocalNetworkOpen } from './LocalNetworkHint.tsx'
import { RELAYS_DIR, relayServerGuide, relaySetupCommands, serverRelayStem, validRelayName, type ServerTlsMode } from './relayCommands.ts'
import { localLatchCommand } from '../core/commands.ts'
import { currentLocale, defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import { readHiddenRelayIds, setRelayHidden } from './relayVisibility.ts'

const COPY = defineCopy(
  {
    serverKind: '自己的服务器',
    tokyo: '东京',
    singapore: '新加坡',
    edgeUnavailable: '这台电脑上的 Latch 关闭了 Cloudflare Workers 转发服务。',
    connected: '已连接',
    keyMismatch: '密钥不符',
    differentKey: '转发服务的密钥与文件里的不一致',
    rejected: '注册被拒绝',
    rejectedReason: '请核对连接配置，并检查服务器状态。',
    waiting: '等待重连',
    unreachable: '连不上',
    needsAttention: '需要检查',
    routeConflict: '同一天两次路由冲突',
    turnedOff: '已停用',
    invalidAddress: '地址无效',
    invalidAddressReason: '地址不符合连接簿格式，手机无法使用；移除后用新的转发服务文件添加',
    unimplemented: '尚未实现',
    connecting: '连接中',
    testing: '测试中',
    lastTest: '上次测试',
    testConnected: '连上',
    sameKey: '密钥相符',
    registration: '注册',
    noRegistrationReply: '未收到注册回执',
    bookSigning: '签发连接信息',
    signed: '这台 Mac 已签发',
    direct: '直接连接',
    directUnavailable: '首次连接手机时，在这台 Mac 的「设置 › 设备」里显示二维码。',
    listening: '已开启',
    off: '未开启',
    official: '官方转发服务',
    closed: '已关闭',
    onlyOnMac: '只能在这台 Mac 上修改',
    preferred: '优先使用',
    officialKind: '官方',
    ownKind: '自己的',
    paddingMode: '连接省电模式',
    paddingSectionTitle: '中继连接省电',
    paddingSectionMeta: '本机生效',
    paddingAdaptive: '智能低功耗',
    paddingStrict: '恒定掩护',
    paddingAdaptiveHint:
      '仅作用于这台 Mac 的中继侧策略（手机端可在 App 设置中单独调整）。对话与敏感操作保持全速掩护；静置后自动降低心跳频率。',
    paddingStrictHint: '仅作用于这台 Mac 的中继侧策略。始终保持 250ms 恒定流量掩护，防护最高但会增加电量与中继流量消耗。',
    confirmRemoveRelayTitle: (host: string) => `移除转发服务「${host}」？`,
    confirmRemoveRelayMessage: '移除后，手机将不再通过此转发服务连接这台 Mac。如有需要可重新导入配置文件。',
    more: '更多',
    test: '测试',
    enable: '启用',
    disable: '停用',
    moveUp: '上移',
    moveDown: '下移',
    orderHintManage: '始终先尝试直接连接；转发服务按从上到下的顺序优先连接，可拖动调整。',
    orderHint: '始终先尝试直接连接；多个转发服务按从上到下的顺序优先连接。',
    remove: '移除',
    removeRelay: '从这台 Mac 移除',
    relayFileReadFailed: '无法读取这台 Mac 上的转发服务文件。',
    readyToAdd: '未添加',
    hideRelay: '从列表隐藏',
    fileSaveFailed: '已连接，配置文件未能保存到 ~/.latch/relays。',
    removedAfterAdd: '本次添加已完成。该转发服务已从这台 Mac 移除。',
    unknown: '添加结果待确认',
    giveUp: '放弃',
    retry: '重试',
    savedAddresses: '已保存的地址目录',
    addRelay: '添加转发服务',
    copyCommand: '复制命令',
    dropFile: '等待配置文件',
    dropOtherFile: '或选择其他配置文件',
    serverGuideInteractive: '终端直接运行可按提示生成配置到 ~/.latch/relays；填写服务器可生成完整命令。',
    serverGuideReady: '在终端运行后会自动生成配置到 ~/.latch/relays 并出现在下方。',
    serverGuideNeedServer: '填写上方服务器后生成完整命令；运行后会自动生成配置到 ~/.latch/relays。',
    serverGuideNeedProxy: '填写服务器与服务器地址后生成完整命令；运行后会自动生成配置到 ~/.latch/relays。',
    serverGuideNeedCustom: '填写服务器、证书链与私钥路径后生成完整命令；运行后会自动生成配置到 ~/.latch/relays。',
    serverGuideInvalid: '请检查输入格式：服务器形如 root@203.0.113.10，地址全小写，证书路径以 / 开头。',
    fileGuideSource: '还没有配置文件？可在终端运行下方命令部署并自动生成：',
    fileGuideManual: '还没有配置文件？请先在服务器上导出 .json 连接配置，再拖入或选择文件。',
    review: '核对并连接',
    name: '名称',
    nameRule: '用 1 至 40 个小写字母、数字或连字符，首尾不能是连字符。',
    location: '位置',
    automatic: '自动',
    locations: {
      apac: '亚太',
      'apac-ne': '亚太东北',
      'apac-se': '亚太东南',
      wnam: '北美西部',
      enam: '北美东部',
      sam: '南美',
      weur: '西欧',
      eeur: '东欧',
      oc: '大洋洲',
      afr: '非洲',
      me: '中东',
    },
    configure: '配置',
    tlsMode: '证书方式',
    tlsAuto: '自动证书',
    tlsProxy: '反向代理',
    tlsCustom: '自有证书',
    localListenPort: '内部监听端口',
    port: '端口',
    certificate: '证书链',
    privateKey: '私钥',
    chooseFile: '选择文件',
    relaysFolderDetail:
      '这个文件夹里的配置会列在这里。选择文件时按 ⌘⇧G 可输入路径。共用 Workers 转发服务时，运营者私下分发 .json 配置，自己保管 .admin-header 管理文件。',
    sourceFolder: '请在这台 Mac 的 Latch 源码根目录运行以下命令。',
    logIn: '登录',
    logInAction: '登录 Cloudflare',
    openingTerminal: '正在打开…',
    skipLogin: '已登录可跳过',
    loginDoneBadge: '已完成',
    deployWorkers: '部署并验收',
    startDeploy: '开始部署并验收',
    startingDeploy: '正在启动…',
    deployingAction: '正在部署与验收…',
    redeployAction: '重新部署并验收',
    existingRelay: '已找到同名配置。如需部署新的转发服务，请换个名称。',
    checkWorkers: '等终端显示「验收通过」，再核对密钥并连接。',
    deployInProgressHint: '部署与验收进行中，完成后再核对密钥并连接。',
    deployVerifiedHint: '请核对密钥并连接。',
    deployPassedBadge: '验收已通过',
    deployFailedHint: '本次部署或验收未通过，请不要添加这个配置；查看上方终端输出排查后删除再重试。',
    setupTerminalLabel: 'Cloudflare Workers 设置终端',
    reconnecting: '正在重新连接…',
    loggingInStatus: '正在登录 Cloudflare…',
    deployingStatus: '正在部署并验收…',
    loginCompleted: '登录命令已完成',
    setupFailed: '未完成',
    stop: '停止',
    hideTerminal: '收起',
    stopSetupTitle: (login: boolean) => (login ? '停止登录 Cloudflare？' : '停止部署并验收？'),
    stopSetupMessage: '终端里的命令还在运行，离开会结束它。',
    stopAndLeave: '停止并离开',
    deploy: '部署',
    connect: '连接',
    server: '服务器',
    deployFromServer: '在服务器上的 Latch 源码目录运行',
    domain: '服务器地址',
    domainOptionalPlaceholder: '留空直接用服务器 IP',
    existingFile: '已有配置文件',
    back: '返回',
    done: '完成',
    previousUnknown: '上次的添加结果待确认',
    serverBuildFile: '安装版尚未附带转发服务程序。部署后选择「已有配置文件」添加。',
    invalidFile: '请选择由转发服务导出的连接配置。',
    address: '地址',
    key: '密钥',
    registrationToken: '注册令牌',
    included: '已包含',
    none: '无',
    confirmConnect: '确认并连接',
    connectedLatency: (latency: number) => `已连接 · ${formatNumber(latency)} ms`,
    connectedAt: (time: string) => `连上于 ${time}`,
    retryAt: (time: string) => `下次重试 ${time}`,
    testLatency: (latency: number) => `连上 ${formatNumber(latency)} ms`,
    directAddress: (address: string) => `这台 Mac 正在 ${address} 等待同一网络的手机连接。`,
    relayAddresses: (address: string, count: number, key: string) =>
      `${address}${count > 1 ? ` 等 ${formatNumber(count)} 个地址` : ''} · 密钥 ${key}`,
    relayActions: (name: string) => `${name} 的操作`,
    reorderRelay: (address: string) => `调整 ${address} 的顺序`,
    edgeRelayUnavailable: 'Cloudflare Workers 转发服务尚未实现。',
  },
  {
    serverKind: 'Your own server',
    tokyo: 'Tokyo',
    singapore: 'Singapore',
    edgeUnavailable: 'Latch on this computer has Cloudflare Workers relays turned off.',
    connected: 'Connected',
    keyMismatch: 'Key mismatch',
    differentKey: 'The relay’s key does not match the key in the file',
    rejected: 'Registration refused',
    rejectedReason: 'Check the relay configuration and server status.',
    waiting: 'Waiting to reconnect',
    unreachable: 'Unreachable',
    needsAttention: 'Needs attention',
    routeConflict: 'Two route conflicts on the same day',
    turnedOff: 'Turned off',
    invalidAddress: 'Invalid address',
    invalidAddressReason: 'The address is outside the address-book format, so phones can’t use it; remove it and add a new relay file',
    unimplemented: 'Not implemented',
    connecting: 'Connecting',
    testing: 'Testing',
    lastTest: 'Last test',
    testConnected: 'Connected',
    sameKey: 'Key matched',
    registration: 'Registration',
    noRegistrationReply: 'No registration reply',
    bookSigning: 'Sign connection details',
    signed: 'Signed on this Mac',
    direct: 'Direct connection',
    directUnavailable: 'For the first phone connection, show the QR code in Settings › Devices on this Mac.',
    listening: 'On',
    off: 'Off',
    official: 'Official relay',
    closed: 'Off',
    onlyOnMac: 'Change on this Mac only',
    preferred: 'Preferred',
    officialKind: 'Official',
    ownKind: 'Self-hosted',
    paddingMode: 'Power & traffic cover',
    paddingSectionTitle: 'Relay power saving',
    paddingSectionMeta: 'This Mac',
    paddingAdaptive: 'Smart low-power',
    paddingStrict: 'Strict constant',
    paddingAdaptiveHint:
      'Applies to this Mac’s relay outbound cover (phones have their own setting). Full-speed cover during chat and sensitive controls; steps down when idle.',
    paddingStrictHint:
      'Applies to this Mac’s relay outbound cover. Constant 250 ms cover traffic at all times at higher battery and relay cost.',
    confirmRemoveRelayTitle: (host: string) => `Remove relay “${host}”?`,
    confirmRemoveRelayMessage: 'Phones will no longer connect to this Mac through this relay. You can re-add its profile file later.',
    more: 'More',
    test: 'Test',
    enable: 'Turn on',
    disable: 'Turn off',
    moveUp: 'Move up',
    moveDown: 'Move down',
    orderHintManage: 'Direct connection is always tried first; relays follow from top to bottom. Drag to reorder.',
    orderHint: 'Direct connection is always tried first; multiple relays follow from top to bottom.',
    remove: 'Remove',
    removeRelay: 'Remove from this Mac',
    relayFileReadFailed: 'Couldn’t read relay files on this Mac.',
    readyToAdd: 'Not added',
    hideRelay: 'Hide from list',
    fileSaveFailed: 'Connected. The relay file couldn’t be saved to ~/.latch/relays.',
    removedAfterAdd: 'The add request completed. This relay has been removed from this Mac.',
    unknown: 'Relay setup hasn’t been confirmed',
    giveUp: 'Abandon',
    retry: 'Retry',
    savedAddresses: 'Saved address books',
    addRelay: 'Add relay',
    copyCommand: 'Copy command',
    dropFile: 'Waiting for a relay file',
    dropOtherFile: 'Or choose another relay file',
    serverGuideInteractive:
      'Run this in a terminal for guided setup into ~/.latch/relays, or fill in the server above for the full command.',
    serverGuideReady: 'Running this command saves the relay file to ~/.latch/relays so it appears below.',
    serverGuideNeedServer: 'Enter the server above to generate the full command; running it saves the relay file to ~/.latch/relays.',
    serverGuideNeedProxy: 'Enter the server and address to generate the full command; running it saves the relay file to ~/.latch/relays.',
    serverGuideNeedCustom: 'Enter the server, certificate chain and private key paths to generate the full command.',
    serverGuideInvalid: 'Check the input format: server like root@203.0.113.10, lowercase address, and absolute paths starting with /.',
    fileGuideSource: 'No relay file yet? Run this command in a terminal to deploy and generate one:',
    fileGuideManual: 'No relay file yet? Export a .json relay file from your server first, then drop or choose it here.',
    review: 'Review and connect',
    name: 'Name',
    nameRule: 'Use 1 to 40 lowercase letters, digits or hyphens. Don’t start or end with a hyphen.',
    location: 'Location',
    automatic: 'Automatic',
    locations: {
      apac: 'Asia-Pacific',
      'apac-ne': 'Northeast Asia-Pacific',
      'apac-se': 'Southeast Asia-Pacific',
      wnam: 'Western North America',
      enam: 'Eastern North America',
      sam: 'South America',
      weur: 'Western Europe',
      eeur: 'Eastern Europe',
      oc: 'Oceania',
      afr: 'Africa',
      me: 'Middle East',
    },
    configure: 'Configure',
    tlsMode: 'TLS mode',
    tlsAuto: 'Auto TLS',
    tlsProxy: 'Reverse proxy',
    tlsCustom: 'Custom TLS',
    localListenPort: 'Internal listen port',
    port: 'Port',
    certificate: 'Certificate chain',
    privateKey: 'Private key',
    chooseFile: 'Choose file',
    relaysFolderDetail:
      'Files in this folder appear here. Press ⌘⇧G in the file picker to enter a path. To share a Workers relay, the operator privately distributes the .json profile and keeps the .admin-header management file.',
    sourceFolder: 'Run these commands from the root of the Latch source folder on this Mac.',
    logIn: 'Log in',
    logInAction: 'Log in to Cloudflare',
    openingTerminal: 'Opening…',
    skipLogin: 'Skip if already logged in',
    loginDoneBadge: 'Done',
    deployWorkers: 'Deploy and verify',
    startDeploy: 'Deploy and verify',
    startingDeploy: 'Starting…',
    deployingAction: 'Deploying and verifying…',
    redeployAction: 'Retry deploy and verify',
    existingRelay: 'A relay file with this name already exists. Choose a different name to deploy a new relay.',
    checkWorkers: 'Wait for “验收通过” in the terminal, then compare the short key hash before connecting.',
    deployInProgressHint: 'Deployment and verification are running. Wait until they pass before connecting.',
    deployVerifiedHint: 'Compare the short key hash before connecting.',
    deployPassedBadge: 'Verification passed',
    deployFailedHint:
      'Deployment or verification failed. Don’t add this file—check the terminal output above, delete the file if created, and try again.',
    setupTerminalLabel: 'Cloudflare Workers setup terminal',
    reconnecting: 'Reconnecting…',
    loggingInStatus: 'Logging in to Cloudflare…',
    deployingStatus: 'Deploying and verifying…',
    loginCompleted: 'Login finished',
    setupFailed: 'Failed',
    stop: 'Stop',
    hideTerminal: 'Hide',
    stopSetupTitle: (login: boolean) => (login ? 'Stop Cloudflare login?' : 'Stop deployment?'),
    stopSetupMessage: 'The command is still running in the terminal. Leaving ends it.',
    stopAndLeave: 'Stop and leave',
    deploy: 'Deploy',
    connect: 'Connect',
    server: 'Server',
    deployFromServer: 'Run from the Latch source folder on the server',
    domain: 'Domain',
    domainOptionalPlaceholder: 'Blank uses server IP',
    existingFile: 'Use a relay file',
    back: 'Back',
    done: 'Done',
    previousUnknown: 'Previous relay setup hasn’t been confirmed',
    serverBuildFile: 'The installer doesn’t include the relay server yet. Deploy the relay, then select “Use a relay file.”',
    invalidFile: 'This file isn’t a connection configuration exported by a relay.',
    address: 'Address',
    key: 'Key',
    registrationToken: 'Registration token',
    included: 'Included',
    none: 'None',
    confirmConnect: 'Confirm and connect',
    connectedLatency: (latency: number) => `Connected · ${formatNumber(latency)} ms`,
    connectedAt: (time: string) => `Connected ${time}`,
    retryAt: (time: string) => `Next retry ${time}`,
    testLatency: (latency: number) => `Connected in ${formatNumber(latency)} ms`,
    directAddress: (address: string) => `This Mac is listening at ${address} for phones on the same network.`,
    relayAddresses: (address: string, count: number, key: string) =>
      `${address}${count > 1 ? ` and ${formatNumber(count - 1)} more` : ''} · Key ${key}`,
    relayActions: (name: string) => `Actions for ${name}`,
    reorderRelay: (address: string) => `Reorder ${address}`,
    edgeRelayUnavailable: 'Cloudflare Workers relays aren’t supported yet.',
  },
)

/**
 * A relay file: version 1 is a self-hosted node exported by the relay CLI (pinned TLS key); version 2 is an edge node
 * exported by apps/relay-edge (relay key and its origins). Either may carry a registration key, which this page sends to
 * this Mac's Host and never shows.
 */
export function readRelayProfile(text: string): NativeRelayProfile {
  const read = parseRelayFile(text, URL)
  if ('profile' in read) return read.profile
  throw new Error('Invalid relay profile')
}

/** The short key hash the Mac's confirmation sheet shows (Host `relayKeyHash`): compare the two before approving. */
export async function relayKeyHash(profile: NativeRelayProfile): Promise<string> {
  if (!('relayKey' in profile)) return profile.spkiHash.slice(0, 8)
  const bytes = Uint8Array.from(profile.relayKey.match(/../gu)!, byte => Number.parseInt(byte, 16))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest.slice(0, 4), byte => byte.toString(16).padStart(2, '0')).join('')
}

const KIND: Record<'self' | 'edge', { label: string; icon: IconComponent }> = {
  edge: { label: 'Cloudflare Workers', icon: Cloud },
  self: {
    get label() {
      return COPY.serverKind
    },
    icon: Server,
  },
}
const visualKind = (kind: 'self' | 'edge' | undefined, url?: string): 'self' | 'edge' => {
  if (kind !== 'edge') return 'self'
  if (!url) return 'edge'
  try {
    return new URL(url).hostname.endsWith('.workers.dev') ? 'edge' : 'self'
  } catch {
    return 'edge'
  }
}
const regionName = (region: string) => (region === 'apac-ne' ? COPY.tokyo : region === 'apac-se' ? COPY.singapore : region)
const hostOf = (url: string) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}
const at = (time: number) => new Date(time).toLocaleString(currentLocale())

type Relay = NativeLinkInfo['relays'][number]
type AddedRelayInfo = NativeLinkInfo & { addedRelayId?: string; fileSaveFailed?: true }
type RelayCandidate = {
  requestId: string
  profile?: NativeRelayProfile
  file?: NativeRelayFile
  kind: 'self' | 'edge'
  urls: string[]
  hash: string
  fullKey?: string
  token: boolean
}
type RelayProgress = {
  requestId: string
  test: NativeRelayTest | null
  busy: boolean
  uncertain?: boolean
  completed?: boolean
  relayId?: string
  fileSaveFailed?: boolean
  message?: string
}

function fileCandidate(file: NativeRelayFile): RelayCandidate {
  return {
    requestId: crypto.randomUUID(),
    file,
    kind: file.kind,
    urls: file.urls,
    hash: file.keyHash,
    token: file.hasRegistrationKey,
  }
}

const relayMenuTrigger = (props: MenuTriggerProps) => <IconButton {...props} size="sm" icon={MoreGlyph} label={COPY.more} />

/** A relay's state: a few words in the tone they mean, the detail in the hover. */
function relayState(relay: Relay): { tone: StatusTone; word: string; detail?: string } {
  switch (relay.status) {
    case 'connected':
      return {
        tone: 'neutral',
        word: relay.latencyMs === undefined ? COPY.connected : COPY.connectedLatency(relay.latencyMs),
        ...(relay.connectedAt === undefined ? {} : { detail: COPY.connectedAt(at(relay.connectedAt)) }),
      }
    case 'mismatch':
      return { tone: 'failed', word: COPY.keyMismatch, detail: COPY.differentKey }
    case 'refused':
      return { tone: 'failed', word: COPY.rejected, detail: COPY.rejectedReason }
    case 'waiting':
      return { tone: 'warn', word: COPY.waiting, ...(relay.retryAt === undefined ? {} : { detail: COPY.retryAt(at(relay.retryAt)) }) }
    case 'attention':
      return { tone: 'warn', word: COPY.needsAttention, detail: COPY.routeConflict }
    case 'disabled':
      return { tone: 'neutral', word: COPY.turnedOff }
    case 'unsupported':
      return { tone: 'neutral', word: COPY.unimplemented, detail: COPY.edgeUnavailable }
    case 'invalid':
      return { tone: 'failed', word: COPY.invalidAddress, detail: COPY.invalidAddressReason }
    default:
      return { tone: 'running', word: COPY.connecting }
  }
}

/** Only this Host's signing operation is represented by the last step. */
export function RelaySteps({ test, busy = false, label }: { test: NativeRelayTest | null; busy?: boolean; label?: string }) {
  const reached = test ? ['none', 'identity', 'registered'].indexOf(test.reached) : -1
  const failure = test?.failure
  const noConnection = failure === 'unreachable' && reached < 1
  const noRegistrationReply = failure === 'unreachable' && reached === 1
  const connection = test?.latencyMs === undefined ? COPY.testConnected : COPY.testLatency(test.latencyMs)
  const registration = failure === 'refused' ? COPY.rejected : noRegistrationReply ? COPY.noRegistrationReply : COPY.registration
  const steps: Array<[string, boolean, boolean]> = [
    [noConnection ? COPY.unreachable : connection, reached >= 1, noConnection],
    [failure === 'mismatch' ? COPY.keyMismatch : COPY.sameKey, reached >= 1, failure === 'mismatch'],
    [registration, reached >= 2, failure === 'refused' || noRegistrationReply],
    [test?.bookIssuedAt === undefined ? COPY.bookSigning : COPY.signed, test?.bookIssuedAt !== undefined, false],
  ]
  const first = steps.findIndex(([, done, failed]) => !done && !failed)
  return (
    <span className="relay-steps" role="status">
      {label && <StatusWord>{label}</StatusWord>}
      {steps.map(([label, done, failed], index) => (
        <StatusWord key={label} tone={failed ? 'failed' : done ? 'done' : busy && index === first ? 'running' : 'neutral'}>
          {label}
        </StatusWord>
      ))}
    </span>
  )
}

const FAILURE: Partial<Record<string, NativeRelayTest['failure']>> = {
  'native-relay-key-mismatch': 'mismatch',
  'native-relay-registration-refused': 'refused',
  'native-relay-unconfirmed': 'unreachable',
}

/**
 * 设置 › 连接转发: whether phones reach this Mac directly, then each relay of the person's own (and the official one, once the
 * compiled list has nodes) with its state and a ⋯ menu, and 添加转发服务. Only this Mac's local administrator changes anything;
 * other admin devices read the list.
 */
export function RelaySettings({
  access,
  hostId,
  active: showing,
  terminal = false,
}: {
  access: DeviceAccess
  hostId: string
  active: boolean
  terminal?: boolean
}) {
  const api = useApi()
  useLocale()
  const manage = access.admin && access.local
  const [info, setInfo] = useState<NativeLinkInfo | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(false)
  const [files, setFiles] = useState<NativeRelayFile[]>([])
  const [filesError, setFilesError] = useState(false)
  const [candidate, setCandidate] = useState<RelayCandidate | null>(null)
  const [progress, setProgress] = useState<RelayProgress | null>(null)
  const addActions = useRef<{ retry: (requestId: string) => void } | null>(null)
  const [hidden, setHidden] = useState(() => readHiddenRelayIds(hostId))
  const [confirmRemoveRelay, setConfirmRemoveRelay] = useState<Relay | null>(null)
  const [tests, setTests] = useState<Record<string, { test: NativeRelayTest | null; busy: boolean; error?: string }>>({})
  const [drag, setDrag] = useState<{ id: string; fromIndex: number; targetIndex: number; dy: number } | null>(null)
  const pointerDrag = useRef<{
    pointerId: number
    id: string
    fromIndex: number
    startY: number
    rects: DOMRect[]
    moved: boolean
    targetIndex: number
  } | null>(null)
  const infoRead = useRef(0)
  const refresh = useRef<{ info: () => void; files: (force?: boolean) => void } | null>(null)
  const writing = useRef(false)
  useEffect(() => {
    if (!showing) return undefined
    const controller = new AbortController()
    const { signal } = controller
    let infoLoading = 0
    const loadInfo = async () => {
      const read = ++infoRead.current
      infoLoading++
      try {
        const value = await api<NativeLinkInfo>('native/info', { signal })
        if (!signal.aborted && read === infoRead.current) setInfo(value)
      } catch {
        // The main settings connection owns connection feedback.
      } finally {
        infoLoading--
      }
    }
    let filesRead = 0
    let filesLoading = 0
    const loadFiles = async () => {
      if (!manage) return
      const read = ++filesRead
      filesLoading++
      try {
        const value = await api<{ files: NativeRelayFile[] }>('native/relay-files', { signal })
        if (!signal.aborted && read === filesRead) {
          setFiles(value.files)
          setFilesError(false)
        }
      } catch (cause) {
        if (!signal.aborted && read === filesRead) {
          if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) setFiles([])
          setFilesError(true)
        }
      } finally {
        filesLoading--
      }
    }
    const updateVisibleFiles = () => {
      if (!document.hidden && !filesLoading) void loadFiles()
    }
    const updateVisibleInfo = () => {
      if (!document.hidden && !infoLoading) void loadInfo()
    }
    let lastVisibleAt = 0
    const updateVisible = () => {
      if (document.hidden) return
      const now = Date.now()
      if (now - lastVisibleAt < 1_500) return
      lastVisibleAt = now
      updateVisibleInfo()
      updateVisibleFiles()
    }
    refresh.current = {
      info: () => void loadInfo(),
      files: (force = true) => {
        if (force || !filesLoading) void loadFiles()
      },
    }
    updateVisible()
    const timer = window.setInterval(updateVisibleInfo, 5000)
    const filesTimer = manage ? window.setInterval(updateVisibleFiles, 30_000) : undefined
    window.addEventListener('focus', updateVisible)
    document.addEventListener('visibilitychange', updateVisible)
    return () => {
      window.clearInterval(timer)
      window.clearInterval(filesTimer)
      window.removeEventListener('focus', updateVisible)
      document.removeEventListener('visibilitychange', updateVisible)
      controller.abort()
      refresh.current = null
    }
  }, [api, showing, manage])
  const watchingFiles = showing && manage && adding && !candidate && !progress
  useEffect(() => {
    if (!watchingFiles) return
    const look = () => {
      if (!document.hidden) refresh.current?.files(false)
    }
    look()
    const timer = window.setInterval(look, 3000)
    return () => window.clearInterval(timer)
  }, [watchingFiles])
  const adoptInfo = (value: NativeLinkInfo) => {
    infoRead.current++
    setInfo(value)
    refresh.current?.files()
  }
  const hideRelay = (relayId: string, hide: boolean) => setHidden(setRelayHidden(hostId, relayId, hide))
  const run = async (operation: () => Promise<NativeLinkInfo>, after?: () => void) => {
    if (writing.current || progress?.busy) return
    writing.current = true
    setBusy(true)
    setError('')
    try {
      const value = await operation()
      after?.()
      adoptInfo(value)
    } catch (cause) {
      setError(inlineError(cause))
      refresh.current?.info()
      refresh.current?.files()
    } finally {
      writing.current = false
      setBusy(false)
    }
  }
  const test = async (relayId: string) => {
    setTests(current => ({ ...current, [relayId]: { test: null, busy: true } }))
    try {
      const result = await api<NativeRelayTest>(`native/relays/${relayId}/test`, { method: 'POST', body: {} })
      setTests(current => ({ ...current, [relayId]: { test: result, busy: false } }))
    } catch (cause) {
      setTests(current => ({ ...current, [relayId]: { test: null, busy: false, error: inlineError(cause) } }))
    }
  }
  if (!info) return null
  const official = info.official
  const direct = info.listening
  const refusedAccess = info.localNetwork === 'denied' || info.localNetwork === 'unreadable'
  const openable = canOpenSystemSettings(access.local)
  const availableFiles = manage
    ? files.filter(
        found => (found.kind !== 'edge' || info.edgeRelayAvailable) && !info.relays.some(relay => relay.relayId === found.relayId),
      )
    : []
  const configuring = busy || progress?.busy === true
  const canReviewFile = !filesError && !configuring && !progress?.uncertain && !info.pendingRelay
  const canReorder = manage && info.relays.length > 1
  const reorder = (from: number, to: number) => {
    if (!canReorder || configuring || from === to || to < 0 || to >= info.relays.length) return
    const reordered = [...info.relays]
    const [moved] = reordered.splice(from, 1)
    reordered.splice(to, 0, moved!)
    const order = reordered.map(item => item.relayId)
    infoRead.current++
    setInfo({ ...info, relays: reordered })
    void run(() => api('native/relays/order', { method: 'PUT', body: { order } }))
  }
  return (
    <>
      <SettingsGroup caption={info.relays.length > 0 ? (canReorder ? COPY.orderHintManage : COPY.orderHint) : undefined}>
        <SettingsRow
          leading={<IconTile icon={Radio} />}
          title={COPY.direct}
          record
          description={direct && refusedAccess ? <LocalNetworkNote state={info.localNetwork} openable={openable} /> : undefined}
          trailing={
            direct && refusedAccess ? (
              <LocalNetworkOpen state={info.localNetwork} openable={openable} />
            ) : (
              <Tooltip content={direct ? COPY.directAddress(`${direct.host}:${direct.port}`) : COPY.directUnavailable}>
                <span data-testid="relay-direct">
                  <StatusWord tone="neutral">{direct ? COPY.listening : COPY.off}</StatusWord>
                </span>
              </Tooltip>
            )
          }
        />
        {official?.deployed && (
          <SettingsRow
            leading={<IconTile icon={Cloud} />}
            title={COPY.official}
            record
            description={official.enabled ? official.nodes.map(node => regionName(node.region)).join(' · ') : COPY.closed}
            trailing={
              <Switch
                label={COPY.official}
                checked={official.enabled}
                disabled={!manage || configuring}
                {...(manage ? {} : { title: COPY.onlyOnMac })}
                onCheckedChange={enabled => void run(() => api('native/official-relay', { method: 'PUT', body: { enabled } }))}
              />
            }
          />
        )}
        {official?.deployed && official.enabled && info.relays.length > 0 && (
          <SettingsRow
            title={COPY.preferred}
            trailing={
              <SegmentedControl
                label={COPY.preferred}
                value={official.ownFirst ? 'own' : 'official'}
                disabled={!manage || configuring}
                options={[
                  { value: 'official', label: COPY.officialKind, ...(manage ? {} : { title: COPY.onlyOnMac }) },
                  { value: 'own', label: COPY.ownKind, ...(manage ? {} : { title: COPY.onlyOnMac }) },
                ]}
                onValueChange={value =>
                  void run(() => api('native/official-relay', { method: 'PUT', body: { ownFirst: value === 'own' } }))
                }
              />
            }
          />
        )}
        {info.relays.map((relay, index) => {
          const state = relayState(relay)
          const kind = KIND[visualKind(relay.kind, relay.url)]
          const shown = tests[relay.relayId]
          const relayBusy = configuring || (shown?.busy ?? false)
          const draggingThis = drag?.id === relay.relayId
          const dropPosition =
            drag && drag.targetIndex !== drag.fromIndex && drag.targetIndex === index
              ? drag.fromIndex > index
                ? 'before'
                : 'after'
              : undefined
          const finishPointerDrag = (event: PointerEvent<HTMLButtonElement>, commit: boolean) => {
            const active = pointerDrag.current
            if (!active || active.pointerId !== event.pointerId) return
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              try {
                event.currentTarget.releasePointerCapture(event.pointerId)
              } catch {
                // Pointer capture may already be released by the browser.
              }
            }
            pointerDrag.current = null
            setDrag(null)
            if (commit && active.moved && active.targetIndex !== active.fromIndex) {
              reorder(active.fromIndex, active.targetIndex)
            }
          }
          return (
            <div
              key={relay.relayId}
              className="relay-row"
              data-testid="relay-own"
              data-dragging={draggingThis ? '' : undefined}
              data-drop-position={dropPosition}
              style={draggingThis ? { transform: `translateY(${drag.dy}px)` } : undefined}>
              <div className="relay-row-main">
                {canReorder && (
                  <IconButton
                    size="xs"
                    className="relay-row-grip"
                    icon={GripVertical}
                    label={COPY.reorderRelay(hostOf(relay.url))}
                    disabled={configuring}
                    onPointerDown={event => {
                      if (configuring || event.button !== 0) return
                      const card = event.currentTarget.closest('.settings-card')
                      if (!card) return
                      event.preventDefault()
                      try {
                        event.currentTarget.setPointerCapture(event.pointerId)
                      } catch {
                        // Synthetic pointer events without active pointer state still deliver move/up on target.
                      }
                      const rects = Array.from(card.querySelectorAll<HTMLElement>('[data-testid="relay-own"]')).map(el =>
                        el.getBoundingClientRect(),
                      )
                      pointerDrag.current = {
                        pointerId: event.pointerId,
                        id: relay.relayId,
                        fromIndex: index,
                        startY: event.clientY,
                        rects,
                        moved: false,
                        targetIndex: index,
                      }
                    }}
                    onPointerMove={event => {
                      const active = pointerDrag.current
                      if (!active || active.pointerId !== event.pointerId) return
                      const rawDy = event.clientY - active.startY
                      if (!active.moved && Math.abs(rawDy) < 4) return
                      active.moved = true
                      const ownRect = active.rects[active.fromIndex]!
                      const minDy = active.rects[0]!.top - ownRect.top
                      const maxDy = active.rects.at(-1)!.bottom - ownRect.bottom
                      const dy = Math.min(maxDy, Math.max(minDy, rawDy))
                      let targetIndex = active.fromIndex
                      for (let i = 0; i < active.rects.length; i++) {
                        const rect = active.rects[i]!
                        if (i < active.fromIndex && event.clientY <= rect.top + rect.height * 0.75) {
                          targetIndex = i
                          break
                        }
                        if (i > active.fromIndex && event.clientY >= rect.top + rect.height * 0.25) {
                          targetIndex = i
                        }
                      }
                      active.targetIndex = targetIndex
                      setDrag({ id: active.id, fromIndex: active.fromIndex, targetIndex, dy })
                    }}
                    onPointerUp={event => finishPointerDrag(event, true)}
                    onPointerCancel={event => finishPointerDrag(event, false)}
                    onKeyDown={event => {
                      if (event.key === 'Escape' && pointerDrag.current) {
                        event.preventDefault()
                        pointerDrag.current = null
                        setDrag(null)
                        return
                      }
                      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                      event.preventDefault()
                      reorder(index, index + (event.key === 'ArrowUp' ? -1 : 1))
                    }}
                  />
                )}
                <SettingsRow
                  leading={<IconTile icon={kind.icon} />}
                  title={kind.label}
                  record
                  dim={relay.status === 'disabled'}
                  description={
                    <Tooltip content={COPY.relayAddresses(relay.url, relay.addresses ?? 1, relay.keyHash ?? '')}>
                      <span>{hostOf(relay.url)}</span>
                    </Tooltip>
                  }
                  trailing={
                    <span className="relay-row-end">
                      <Tooltip content={state.detail}>
                        <span>
                          <StatusWord tone={state.tone}>{state.word}</StatusWord>
                        </span>
                      </Tooltip>
                      {manage ? (
                        <ActionMenu
                          label={COPY.relayActions(kind.label)}
                          placement="bottom-end"
                          trigger={relayMenuTrigger}
                          sections={[
                            ...(relay.status !== 'invalid' && canReorder
                              ? [
                                  {
                                    id: 'order',
                                    items: [
                                      ...(index > 0
                                        ? [
                                            {
                                              id: 'up',
                                              label: COPY.moveUp,
                                              icon: ArrowUp,
                                              disabled: relayBusy,
                                              onSelect: () => reorder(index, index - 1),
                                            },
                                          ]
                                        : []),
                                      ...(index < info.relays.length - 1
                                        ? [
                                            {
                                              id: 'down',
                                              label: COPY.moveDown,
                                              icon: ArrowDown,
                                              disabled: relayBusy,
                                              onSelect: () => reorder(index, index + 1),
                                            },
                                          ]
                                        : []),
                                    ],
                                  },
                                ]
                              : []),
                            {
                              id: 'relay',
                              items: [
                                ...(relay.status !== 'invalid' && (relay.kind !== 'edge' || info.edgeRelayAvailable)
                                  ? [
                                      {
                                        id: 'test',
                                        label: COPY.test,
                                        disabled: relayBusy,
                                        onSelect: () => void test(relay.relayId),
                                      },
                                    ]
                                  : []),
                                ...(relay.status !== 'invalid'
                                && (relay.kind !== 'edge' || info.edgeRelayAvailable || relay.status !== 'disabled')
                                  ? [
                                      {
                                        id: 'toggle',
                                        label: relay.status === 'disabled' ? COPY.enable : COPY.disable,
                                        disabled: relayBusy,
                                        onSelect: () =>
                                          void run(() =>
                                            api(`native/relays/${relay.relayId}`, {
                                              method: 'PATCH',
                                              body: { disabled: relay.status !== 'disabled' },
                                            }),
                                          ),
                                      },
                                    ]
                                  : []),
                                {
                                  id: 'remove',
                                  label: COPY.removeRelay,
                                  danger: true,
                                  disabled: relayBusy,
                                  onSelect: () => setConfirmRemoveRelay(relay),
                                },
                              ],
                            },
                          ]}
                        />
                      ) : null}
                    </span>
                  }
                />
              </div>
              {shown && (
                <div className="relay-row-test">
                  {shown.error ? (
                    <InlineNotice tone="error" secure>
                      {shown.error}
                    </InlineNotice>
                  ) : (
                    <RelaySteps test={shown.test} busy={shown.busy} label={shown.busy ? COPY.testing : COPY.lastTest} />
                  )}
                </div>
              )}
            </div>
          )
        })}
        {availableFiles
          .filter(found => !hidden.has(found.relayId))
          .map(found => (
            <div key={found.relayId} className="relay-row" data-testid="relay-local-file">
              <SettingsRow
                className="relay-local-row"
                leading={<IconTile icon={KIND[visualKind(found.kind, found.urls[0])].icon} />}
                title={found.name}
                record
                description={
                  <Tooltip content={COPY.relayAddresses(found.urls[0] ?? '', found.urls.length, found.keyHash)}>
                    <span>
                      {KIND[visualKind(found.kind, found.urls[0])].label} · {hostOf(found.urls[0] ?? '')}
                    </span>
                  </Tooltip>
                }
                trailing={
                  <span className="relay-row-end">
                    <StatusWord tone="neutral">{COPY.readyToAdd}</StatusWord>
                    <Button
                      size="sm"
                      disabled={!canReviewFile}
                      onClick={() => {
                        setProgress(null)
                        setCandidate(fileCandidate(found))
                        setAdding(true)
                      }}>
                      {COPY.review}
                    </Button>
                    <ActionMenu
                      label={COPY.relayActions(found.name)}
                      placement="bottom-end"
                      trigger={relayMenuTrigger}
                      sections={[
                        {
                          id: 'visibility',
                          items: [{ id: 'hide', label: COPY.hideRelay, onSelect: () => hideRelay(found.relayId, true) }],
                        },
                      ]}
                    />
                  </span>
                }
              />
            </div>
          ))}
        {info.pendingRelay && manage && (
          <div className="relay-row" data-testid="relay-pending-row">
            <SettingsRow
              className="relay-local-row"
              leading={<IconTile icon={KIND[visualKind('edge', info.pendingRelay.url)].icon} />}
              title={KIND[visualKind('edge', info.pendingRelay.url)].label}
              record
              description={hostOf(info.pendingRelay.url)}
              trailing={
                <span className="relay-row-end">
                  <StatusWord tone="warn">{COPY.unknown}</StatusWord>
                  <Button
                    size="sm"
                    disabled={configuring}
                    onClick={() => {
                      const { requestId } = info.pendingRelay!
                      void run(
                        () => api(`native/relay-requests/${requestId}`, { method: 'DELETE' }),
                        () => {
                          if (progress?.requestId === requestId) {
                            setCandidate(null)
                            setProgress(null)
                          }
                        },
                      )
                    }}>
                    {COPY.giveUp}
                  </Button>
                  {info.pendingRelay.canRetry && (
                    <Button
                      size="sm"
                      disabled={configuring}
                      onClick={() => {
                        setCandidate(null)
                        setProgress(null)
                        setAdding(true)
                        addActions.current?.retry(info.pendingRelay!.requestId)
                      }}>
                      {COPY.retry}
                    </Button>
                  )}
                </span>
              }
            />
          </div>
        )}
        {info.directory && (
          <SettingsRow
            title={COPY.savedAddresses}
            trailing={
              manage ? (
                <Button disabled={configuring} onClick={() => void run(() => api('native/directory', { method: 'DELETE' }))}>
                  {COPY.remove}
                </Button>
              ) : undefined
            }
          />
        )}
      </SettingsGroup>
      {manage && (
        <div className="relay-add">
          <Button variant="primary" onClick={() => setAdding(true)} disabled={busy}>
            {COPY.addRelay}
          </Button>
        </div>
      )}
      <SettingsGroup title={COPY.paddingSectionTitle} meta={COPY.paddingSectionMeta}>
        <SettingsRow
          title={COPY.paddingMode}
          description={(info.paddingMode ?? 'adaptive') === 'strict' ? COPY.paddingStrictHint : COPY.paddingAdaptiveHint}
          trailing={
            <SegmentedControl
              label={COPY.paddingMode}
              value={info.paddingMode ?? 'adaptive'}
              disabled={!manage || configuring}
              options={[
                { value: 'adaptive', label: COPY.paddingAdaptive, ...(manage ? {} : { title: COPY.onlyOnMac }) },
                { value: 'strict', label: COPY.paddingStrict, ...(manage ? {} : { title: COPY.onlyOnMac }) },
              ]}
              onValueChange={mode => void run(() => api('native/padding-mode', { method: 'PUT', body: { mode } }))}
            />
          }
        />
      </SettingsGroup>
      {manage && filesError && (
        <InlineNotice tone="warn" secure>
          {COPY.relayFileReadFailed}{' '}
          <Button size="xs" onClick={() => refresh.current?.files()}>
            {COPY.retry}
          </Button>
        </InlineNotice>
      )}
      {error && (
        <InlineNotice tone="error" secure>
          {error}
        </InlineNotice>
      )}
      {manage && (
        <AddRelay
          open={adding}
          sourceCheckout={info.sourceCheckout === true}
          edgeAvailable={info.edgeRelayAvailable === true}
          terminal={terminal}
          pendingRelay={info.pendingRelay}
          actionsRef={addActions}
          files={availableFiles}
          filesError={filesError}
          candidate={candidate}
          onCandidate={setCandidate}
          progress={progress}
          onProgress={setProgress}
          onCompleted={(relayId, configured) => hideRelay(relayId, !configured)}
          onRefreshFiles={() => refresh.current?.files()}
          configuredRelay={id => info.relays.find(relay => relay.relayId === id)}
          onClose={() => {
            setAdding(false)
            refresh.current?.info()
            refresh.current?.files()
          }}
          onInfo={adoptInfo}
        />
      )}
      {confirmRemoveRelay && (
        <ConfirmDialog
          title={COPY.confirmRemoveRelayTitle(hostOf(confirmRemoveRelay.url))}
          message={COPY.confirmRemoveRelayMessage}
          confirmLabel={COPY.remove}
          danger
          onConfirm={async () => {
            const target = confirmRemoveRelay
            setConfirmRemoveRelay(null)
            await run(
              () => api(`native/relays/${target.relayId}`, { method: 'DELETE' }),
              () => {
                hideRelay(target.relayId, true)
                setTests(current => {
                  const next = { ...current }
                  delete next[target.relayId]
                  return next
                })
              },
            )
          }}
          onClose={() => setConfirmRemoveRelay(null)}
        />
      )}
    </>
  )
}

type Way = 'edge' | 'self' | 'file'

function Command({ command, copyOnly = false }: { command: string; copyOnly?: boolean }) {
  return (
    <span className="relay-command">
      <code>{command}</code>
      <span className="command-actions">
        <CopyButton text={command} label={COPY.copyCommand} size="xs" />
        {!copyOnly && <TerminalFillButton command={command} detached />}
      </span>
    </span>
  )
}

function CommandPreview({ command }: { command: string }) {
  return (
    <span className="relay-command relay-command-preview" data-testid="relay-command-preview">
      <code>{command}</code>
    </span>
  )
}

function Step({ index, title, hint, children }: { index: number; title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <li className="relay-step">
      <span className="relay-step-index">{index}</span>
      <span className="relay-step-body">
        <span className="relay-step-heading">
          <b>{title}</b>
          {hint && <span className="relay-step-hint">{hint}</span>}
        </span>
        {children}
      </span>
    </li>
  )
}

type SetupRun = {
  action: 'login' | 'deploy'
  name?: string
  location?: RelayLocation
  terminal: TerminalSummary
  connection: 'live' | 'reconnecting'
  inputFailure?: string
}

const SETUP_TERMINAL_SIZE = { cols: 80, rows: 16 }
const relaySetupTerminalPath = (terminalId: string) =>
  `tasks/${encodeURIComponent(RELAY_SETUP_SESSION)}/terminals/${encodeURIComponent(terminalId)}`

/**
 * 添加转发服务: choose how the relay runs, follow its three steps (log in, deploy, connect), or bring a relay file; then the
 * check card and 确认并连接, which asks for this Mac's local confirmation and shows the progress line.
 */
function AddRelay({
  open,
  sourceCheckout,
  edgeAvailable,
  terminal,
  pendingRelay,
  actionsRef,
  files,
  filesError,
  candidate,
  onCandidate: setCandidate,
  progress,
  onProgress: setProgress,
  onCompleted,
  onRefreshFiles,
  configuredRelay,
  onClose,
  onInfo,
}: {
  open: boolean
  /** The Host runs from a source checkout, where the guided commands exist. */
  sourceCheckout: boolean
  edgeAvailable: boolean
  /** This Mac's desktop can run Host-managed Latch terminals inline. */
  terminal: boolean
  /** A request whose result is unknown: 重试 continues it with the same request ID and no file; 放弃 cancels it. */
  pendingRelay: NativeLinkInfo['pendingRelay']
  actionsRef: { current: { retry: (requestId: string) => void } | null }
  files: NativeRelayFile[]
  filesError: boolean
  candidate: RelayCandidate | null
  onCandidate: (candidate: RelayCandidate | null) => void
  progress: RelayProgress | null
  onProgress: (progress: RelayProgress | null) => void
  onCompleted: (relayId: string, configured: boolean) => void
  onRefreshFiles: () => void
  configuredRelay: (relayId: string) => Relay | undefined
  onClose: () => void
  onInfo: (info: NativeLinkInfo) => void
}) {
  const api = useApi()
  const pending = pendingRelay?.canRetry ? pendingRelay.requestId : undefined
  const fileInput = useRef<HTMLInputElement>(null)
  const setupTerminalBox = useRef<HTMLLIElement>(null)
  const [way, setWay] = useState<Way | null>(null)
  const [name, setName] = useState('relay')
  const [location, setLocation] = useState<RelayLocation | 'auto'>('auto')
  const [setupRun, setSetupRun] = useState<SetupRun | null>(null)
  const [startingSetup, setStartingSetup] = useState<'login' | 'deploy' | null>(null)
  const [setupError, setSetupError] = useState('')
  const [loginDone, setLoginDone] = useState(false)
  const [deployOutcome, setDeployOutcome] = useState<{ name: string; ok: boolean } | null>(null)
  const [confirmLeave, setConfirmLeave] = useState<'back' | 'close' | null>(null)
  const [tlsMode, setTlsMode] = useState<ServerTlsMode>('acme')
  const [server, setServer] = useState('')
  const [domain, setDomain] = useState('')
  const [port, setPort] = useState('443')
  const [cert, setCert] = useState('')
  const [key, setKey] = useState('')
  const [rejected, setRejected] = useState<'file' | 'edge' | null>(null)
  const [abandoning, setAbandoning] = useState(false)
  const reading = useRef(0)
  const connecting = useRef(false)
  const handledFinished = useRef<string | null>(null)
  const refreshFilesRef = useRef(onRefreshFiles)
  refreshFilesRef.current = onRefreshFiles
  const lastPendingUrl = useRef<string | undefined>(undefined)
  if (pendingRelay?.url) lastPendingUrl.current = pendingRelay.url
  // The dialog replaces its children at the phone breakpoint, but the confirmation must stay with the request.
  const confirmationId = useId()
  const confirmation = useInlineConfirmation(confirmationId, open && progress?.busy === true, 2)
  const awaitingConfirmation = confirmation?.view.phase === 'waiting'
  const setupRunning = setupRun?.terminal.status === 'running'
  const setupBusy = startingSetup !== null || setupRunning
  const setupEnded = setupRun ? endedText(setupRun.terminal) : undefined
  const setupSucceeded = setupRun !== null && setupRun.terminal.status === 'exited' && setupRun.terminal.exitCode === 0
  const setupFailed = setupRun !== null && !setupRunning && !setupSucceeded
  const canRunInline = terminal && sourceCheckout && edgeAvailable
  const deployingCurrent = setupRun?.action === 'deploy' && setupRunning && setupRun.name === name
  const verifiedCurrent = deployOutcome?.ok === true && deployOutcome.name === name
  const failedCurrent = deployOutcome?.ok === false && deployOutcome.name === name

  const closeSetupTerminal = async (terminalId: string, force: boolean) => {
    try {
      await api(`${relaySetupTerminalPath(terminalId)}/close`, { method: 'POST', body: force ? { force: true } : {} })
    } catch (cause) {
      if (!(cause instanceof ApiError && cause.status === 404)) throw cause
    }
  }
  const dismissSetup = async () => {
    const current = setupRun
    if (!current || current.terminal.status === 'running') return
    setSetupRun(null)
    await closeSetupTerminal(current.terminal.id, false).catch(() => undefined)
  }
  const stopSetup = async () => {
    const current = setupRun
    if (!current) return
    try {
      await closeSetupTerminal(current.terminal.id, true)
      setSetupRun(previous => (previous?.terminal.id === current.terminal.id ? null : previous))
    } catch (cause) {
      setSetupError(errorMessage(cause))
    }
  }
  const startSetup = async (action: 'login' | 'deploy') => {
    if (setupBusy) return
    if (action === 'deploy' && !validRelayName(name)) return
    setSetupError('')
    setStartingSetup(action)
    if (action === 'deploy') setDeployOutcome(null)
    const previous = setupRun
    try {
      if (previous && previous.terminal.status !== 'running') {
        await closeSetupTerminal(previous.terminal.id, false).catch(() => undefined)
        setSetupRun(null)
      }
      const selectedLocation = action === 'deploy' && location !== 'auto' ? location : undefined
      const { terminal: opened } = await api<RelaySetupTerminalResponse>('native/relay-setup-terminal', {
        method: 'POST',
        body: {
          provider: 'cloudflare',
          action,
          ...(action === 'deploy' ? { name, ...(selectedLocation ? { location: selectedLocation } : {}) } : {}),
          ...SETUP_TERMINAL_SIZE,
        },
        timeoutMs: 20_000,
      })
      setSetupRun({
        action,
        ...(action === 'deploy' ? { name, ...(selectedLocation ? { location: selectedLocation } : {}) } : {}),
        terminal: opened,
        connection: 'live',
      })
      requestAnimationFrame(() => setupTerminalBox.current?.scrollIntoView({ block: 'nearest' }))
    } catch (cause) {
      setSetupError(errorMessage(cause))
    } finally {
      setStartingSetup(null)
    }
  }
  const handleSetupSummary = (next: TerminalSummary) => {
    setSetupRun(current => (current?.terminal.id === next.id ? { ...current, terminal: next } : current))
  }
  useEffect(() => {
    if (!setupRun || setupRun.terminal.status === 'running') return
    if (handledFinished.current === setupRun.terminal.id) return
    handledFinished.current = setupRun.terminal.id
    const ok = setupRun.terminal.status === 'exited' && setupRun.terminal.exitCode === 0
    if (setupRun.action === 'login' && ok) setLoginDone(true)
    if (setupRun.action === 'deploy' && setupRun.name) {
      setDeployOutcome({ name: setupRun.name, ok })
      refreshFilesRef.current()
    }
  }, [setupRun])
  const reset = () => {
    if (setupRun && !setupRunning) void closeSetupTerminal(setupRun.terminal.id, false).catch(() => undefined)
    handledFinished.current = null
    reading.current++
    lastPendingUrl.current = undefined
    confirmation?.actions.dismiss()
    setWay(null)
    setSetupRun(null)
    setSetupError('')
    setLoginDone(false)
    setDeployOutcome(null)
    setConfirmLeave(null)
    setCandidate(null)
    setRejected(null)
    setProgress(null)
  }
  const requestBack = () => {
    if (setupRunning) {
      setConfirmLeave('back')
      return
    }
    reset()
  }
  const requestClose = () => {
    if (setupRunning) {
      setConfirmLeave('close')
      return
    }
    if (awaitingConfirmation) confirmation.actions.cancel()
    if (!progress?.busy && !progress?.uncertain) reset()
    onClose()
  }
  const abandon = async (requestId: string) => {
    if (connecting.current || abandoning) return
    setAbandoning(true)
    confirmation?.actions.dismiss()
    try {
      const next = await api<NativeLinkInfo>(`native/relay-requests/${requestId}`, { method: 'DELETE' })
      onInfo(next)
      reset()
    } catch (cause) {
      setProgress(
        progress
          ? { ...progress, busy: false, uncertain: false, message: inlineError(cause) }
          : { requestId, test: null, busy: false, message: inlineError(cause) },
      )
    } finally {
      setAbandoning(false)
    }
  }
  const read = async (chosen: File | undefined) => {
    const attempt = ++reading.current
    setRejected(null)
    setCandidate(null)
    setProgress(null)
    if (!chosen) return
    try {
      if (chosen.size > RELAY_FILE_BYTES) throw new Error('too large')
      const profile = readRelayProfile(await chosen.text())
      if (attempt !== reading.current) return
      if ('kind' in profile && !edgeAvailable) {
        setRejected('edge')
        return
      }
      const hash = await relayKeyHash(profile)
      if (attempt !== reading.current) return
      setCandidate({
        requestId: crypto.randomUUID(),
        profile,
        kind: 'kind' in profile ? 'edge' : 'self',
        urls: [profile.url, ...('extraUrls' in profile ? (profile.extraUrls ?? []) : [])],
        hash,
        fullKey: 'relayKey' in profile ? profile.relayKey : profile.spkiHash,
        token: profile.registrationKey != null,
      })
    } catch {
      if (attempt === reading.current) setRejected('file')
    }
  }
  const connect = async ({ requestId, profile, file }: Pick<RelayCandidate, 'requestId' | 'profile' | 'file'>) => {
    if (connecting.current) return
    connecting.current = true
    confirmation?.actions.dismiss()
    const body = file
      ? {
          requestId,
          file: file.name,
          fileRelayId: file.relayId,
          fileIdentity: file.fileIdentity,
          ...(file.source === 'legacy' ? { fileSource: 'legacy' } : {}),
        }
      : profile
        ? { requestId, profile, saveFile: true }
        : { requestId }
    const resume = (file || profile) && (pending === requestId || (progress?.requestId === requestId && progress.uncertain))
    const submit = (request: typeof body) =>
      withConfirmation(receipt =>
        api<AddedRelayInfo>('native/relays', { method: 'POST', body: request, ...(receipt ? { confirmation: receipt } : {}) }),
      )
    setProgress({ requestId, test: null, busy: true })
    try {
      // A lost response may have committed even if the selected file no longer exists.
      const info = resume
        ? await submit({ requestId }).catch((cause: unknown) => {
            if (cause instanceof ApiError && cause.code === 'native-relay-request-missing') return submit(body)
            throw cause
          })
        : await submit(body)
      onInfo(info)
      const relayId = info.addedRelayId ?? profile?.relayId ?? file?.relayId
      if (relayId)
        onCompleted(
          relayId,
          info.relays.some(relay => relay.relayId === relayId),
        )
      setProgress({
        requestId,
        test: { reached: 'registered' },
        busy: false,
        completed: true,
        ...(info.fileSaveFailed ? { fileSaveFailed: true } : {}),
        ...(relayId ? { relayId } : {}),
      })
    } catch (cause) {
      const code = cause instanceof ApiError ? cause.code : undefined
      const failure = code && Object.hasOwn(FAILURE, code) ? FAILURE[code] : undefined
      const uncertain = failure === undefined && isUncertain(cause)
      setProgress({
        requestId,
        test: failure ? { reached: failure === 'refused' ? 'identity' : 'none', failure } : null,
        busy: false,
        uncertain,
        message: uncertain ? COPY.unknown : inlineError(cause),
      })
    } finally {
      connecting.current = false
    }
  }
  actionsRef.current = {
    retry: requestId => {
      setWay(null)
      setRejected(null)
      void connect({ requestId })
    },
  }
  const drop = (event: DragEvent) => {
    event.preventDefault()
    void read(event.dataTransfer.files[0])
  }
  const relayId = progress?.relayId
  const relay = relayId ? configuredRelay(relayId) : undefined
  const removed = progress?.completed && relayId && !relay
  const progressDetails = progress ? (
    removed ? (
      <InlineNotice tone="warn" secure>
        {COPY.removedAfterAdd}
      </InlineNotice>
    ) : (
      <>
        <RelaySteps
          test={progress.test && relay ? { ...progress.test, bookIssuedAt: relay.bookIssuedAt } : progress.test}
          busy={progress.busy && !awaitingConfirmation}
        />
        {progress.fileSaveFailed && (
          <InlineNotice tone="warn" secure>
            {COPY.fileSaveFailed}
          </InlineNotice>
        )}
        {progress.message && (
          <InlineNotice tone={progress.uncertain ? 'warn' : 'error'} secure>
            {progress.message}
          </InlineNotice>
        )}
      </>
    )
  ) : null
  const expectedServerStem = serverRelayStem(domain || server)
  const listedFiles = files.filter(found => {
    if (way === 'file') return true
    if (way === 'edge') return found.kind === 'edge' && found.name === name
    return (
      visualKind(found.kind, found.urls[0]) === 'self'
      && ((!domain && !server) || found.name === expectedServerStem || found.kind === 'self')
    )
  })
  const fileStep = (
    <>
      {listedFiles.map(found => (
        <div key={found.relayId} className="relay-found" data-testid="relay-found">
          <Icon icon={KIND[visualKind(found.kind, found.urls[0])].icon} size={16} />
          <b>{found.name}</b>
          <Tooltip content={found.urls.join(' · ')}>
            <span>{hostOf(found.urls[0] ?? '')}</span>
          </Tooltip>
          <code>{found.keyHash}</code>
          <Button
            size="sm"
            variant="primary"
            disabled={filesError || Boolean(pendingRelay) || (way === 'edge' && (deployingCurrent || failedCurrent))}
            onClick={() => {
              if (setupRun && !setupRunning) void dismissSetup()
              reading.current++
              setRejected(null)
              setCandidate(fileCandidate(found))
            }}>
            {COPY.review}
          </Button>
        </div>
      ))}
      <div className="relay-drop" data-testid="relay-drop" onDragOver={event => event.preventDefault()} onDrop={drop}>
        <Icon icon={FileUp} size={16} />
        <span>{listedFiles.length > 0 ? COPY.dropOtherFile : COPY.dropFile}</span>
        <Tooltip content={COPY.relaysFolderDetail}>
          <code className="relay-folder" tabIndex={0}>
            {RELAYS_DIR}
          </code>
        </Tooltip>
        <Button size="sm" onClick={() => fileInput.current?.click()}>
          {COPY.chooseFile}
        </Button>
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          hidden
          data-testid="relay-file"
          onChange={event => {
            const chosen = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            void read(chosen)
          }}
        />
      </div>
      {way === 'file' && listedFiles.length === 0 && (
        <div className="relay-file-guide" data-testid="relay-file-guide">
          <span className="relay-step-hint">{sourceCheckout ? COPY.fileGuideSource : COPY.fileGuideManual}</span>
          {sourceCheckout && <Command command={`${localLatchCommand()} relay setup linux`} />}
        </div>
      )}
    </>
  )
  const commands =
    way === 'self' && sourceCheckout
      ? relaySetupCommands('self', { latch: localLatchCommand(), tlsMode, server, domain, port, cert, key })
      : way === 'edge' && edgeAvailable
        ? relaySetupCommands('edge', {
            latch: localLatchCommand(),
            name,
            location: location === 'auto' ? undefined : location,
          })
        : undefined
  const serverGuide =
    way === 'self' && sourceCheckout && commands && commands.deploy.length === 0
      ? relayServerGuide({ latch: localLatchCommand(), tlsMode, server, domain, port, cert, key })
      : undefined
  const steps =
    way === 'edge' && commands ? (
      <div className="relay-workers">
        {!canRunInline && <span className="relay-step-hint">{COPY.sourceFolder}</span>}
        <ol className="relay-steps-list">
          <Step index={1} title={COPY.logIn} hint={loginDone ? <StatusWord tone="done">{COPY.loginDoneBadge}</StatusWord> : COPY.skipLogin}>
            <div className="relay-step-actions">
              {canRunInline && (
                <Button size="sm" disabled={setupBusy} onClick={() => void startSetup('login')}>
                  {startingSetup === 'login' ? COPY.openingTerminal : COPY.logInAction}
                </Button>
              )}
              {commands.login.map(command => (
                <Command key={command} command={command} copyOnly />
              ))}
            </div>
          </Step>
          <Step index={2} title={COPY.deployWorkers}>
            <span className="relay-fields">
              <TextField
                label={COPY.name}
                value={name}
                disabled={setupBusy}
                error={validRelayName(name) ? undefined : COPY.nameRule}
                onChange={event => setName(event.currentTarget.value.trim().toLowerCase())}
              />
              <span className="relay-field">
                <span className="relay-field-label">{COPY.location}</span>
                <ValuePicker
                  label={COPY.location}
                  value={location}
                  disabled={setupBusy}
                  options={[
                    { value: 'auto' as const, label: COPY.automatic },
                    ...RELAY_LOCATIONS.map(value => ({ value, label: COPY.locations[value] })),
                  ]}
                  onValueChange={setLocation}
                />
              </span>
            </span>
            {!deployingCurrent && !verifiedCurrent && !failedCurrent && listedFiles.length > 0 ? (
              <span className="relay-step-hint" role="status">
                {COPY.existingRelay}
              </span>
            ) : (
              commands.deploy.length > 0 && (
                <div className="relay-step-actions">
                  {canRunInline && (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={setupBusy || !validRelayName(name)}
                      onClick={() => void startSetup('deploy')}>
                      {startingSetup === 'deploy'
                        ? COPY.startingDeploy
                        : deployingCurrent
                          ? COPY.deployingAction
                          : failedCurrent
                            ? COPY.redeployAction
                            : COPY.startDeploy}
                    </Button>
                  )}
                  {commands.deploy.map(command => (
                    <Command key={command} command={command} copyOnly />
                  ))}
                </div>
              )
            )}
          </Step>
          {(setupRun || setupError) && (
            <li className="relay-setup-slot" ref={setupTerminalBox}>
              {setupError && (
                <InlineNotice tone="error" secure onClose={() => setSetupError('')}>
                  {setupError}
                </InlineNotice>
              )}
              {setupRun && (
                <div className="relay-setup-terminal" data-testid="relay-setup-terminal">
                  <div className="relay-setup-terminal-head">
                    <Tooltip content={terminalAccountNote()}>
                      <span className="relay-setup-terminal-title" tabIndex={0}>
                        {setupRun.action === 'login' ? COPY.logIn : `${COPY.deployWorkers} · ${setupRun.name}`}
                      </span>
                    </Tooltip>
                    <span className="relay-setup-terminal-status" role="status">
                      {setupRunning ? (
                        <span className="terminal-running">
                          <Spinner size={12} />
                          {setupRun.connection === 'reconnecting'
                            ? COPY.reconnecting
                            : setupRun.action === 'login'
                              ? COPY.loggingInStatus
                              : COPY.deployingStatus}
                        </span>
                      ) : setupSucceeded ? (
                        <StatusWord tone="done">{setupRun.action === 'login' ? COPY.loginCompleted : COPY.deployPassedBadge}</StatusWord>
                      ) : (
                        <StatusWord tone="failed">{setupEnded ?? COPY.setupFailed}</StatusWord>
                      )}
                    </span>
                    <span className="relay-setup-terminal-actions">
                      {setupRunning ? (
                        <Button size="xs" onClick={() => void stopSetup()}>
                          {COPY.stop}
                        </Button>
                      ) : (
                        <>
                          {setupFailed && (
                            <Button
                              size="xs"
                              disabled={setupBusy || (setupRun.action === 'deploy' && !validRelayName(name))}
                              onClick={() => void startSetup(setupRun.action)}>
                              {COPY.retry}
                            </Button>
                          )}
                          <Button size="xs" onClick={() => void dismissSetup()}>
                            {COPY.hideTerminal}
                          </Button>
                        </>
                      )}
                    </span>
                  </div>
                  {setupRun.inputFailure && (
                    <InlineNotice
                      tone="error"
                      className="relay-setup-terminal-notice"
                      onClose={() => setSetupRun(current => (current ? { ...current, inputFailure: undefined } : current))}>
                      {setupRun.inputFailure}
                    </InlineNotice>
                  )}
                  <div className="relay-setup-terminal-screen terminal-screens" role="group" aria-label={COPY.setupTerminalLabel}>
                    <TerminalScreen
                      key={setupRun.terminal.id}
                      target={{ sessionId: RELAY_SETUP_SESSION }}
                      tab={{ id: setupRun.terminal.id, number: 1, summary: setupRun.terminal }}
                      visible
                      focusOnShow={setupRun.action === 'login'}
                      onSummary={handleSetupSummary}
                      onClosed={() => setSetupRun(current => (current?.terminal.id === setupRun.terminal.id ? null : current))}
                      onSelection={() => undefined}
                      onConnection={connection =>
                        setSetupRun(current => (current?.terminal.id === setupRun.terminal.id ? { ...current, connection } : current))
                      }
                      onInputFailed={inputFailure =>
                        setSetupRun(current => (current?.terminal.id === setupRun.terminal.id ? { ...current, inputFailure } : current))
                      }
                    />
                  </div>
                </div>
              )}
            </li>
          )}
          <Step
            index={3}
            title={COPY.connect}
            hint={verifiedCurrent ? <StatusWord tone="done">{COPY.deployPassedBadge}</StatusWord> : undefined}>
            {failedCurrent ? (
              <InlineNotice tone="warn" secure>
                {COPY.deployFailedHint}
              </InlineNotice>
            ) : (
              <span className="relay-step-hint">
                {deployingCurrent ? COPY.deployInProgressHint : verifiedCurrent ? COPY.deployVerifiedHint : COPY.checkWorkers}
              </span>
            )}
            {fileStep}
          </Step>
        </ol>
      </div>
    ) : way === 'self' && commands ? (
      <ol className="relay-steps-list">
        <Step index={1} title={COPY.deploy}>
          <SegmentedControl
            label={COPY.tlsMode}
            value={tlsMode}
            options={[
              { value: 'acme', label: COPY.tlsAuto },
              { value: 'proxy', label: COPY.tlsProxy },
              { value: 'custom', label: COPY.tlsCustom },
            ]}
            onValueChange={next => {
              setTlsMode(next)
              setPort(next === 'proxy' ? '18443' : next === 'custom' ? '8443' : '443')
            }}
          />
          <span className="relay-fields">
            <TextField
              label={COPY.server}
              placeholder="root@203.0.113.10"
              value={server}
              onChange={event => setServer(event.currentTarget.value.trim())}
            />
            <TextField
              label={COPY.domain}
              placeholder={tlsMode === 'acme' ? COPY.domainOptionalPlaceholder : 'relay.example.com'}
              value={domain}
              onChange={event => setDomain(event.currentTarget.value.trim().toLowerCase())}
            />
            {(tlsMode === 'proxy' || tlsMode === 'custom') && (
              <TextField
                label={tlsMode === 'proxy' ? COPY.localListenPort : COPY.port}
                inputMode="numeric"
                value={port}
                onChange={event => setPort(event.currentTarget.value.replace(/[^0-9]/gu, '').slice(0, 5))}
              />
            )}
            {tlsMode === 'custom' && (
              <>
                <TextField
                  label={COPY.certificate}
                  placeholder="/etc/ssl/relay/fullchain.pem"
                  value={cert}
                  onChange={event => setCert(event.currentTarget.value.trim())}
                />
                <TextField
                  label={COPY.privateKey}
                  placeholder="/etc/ssl/relay/key.pem"
                  value={key}
                  onChange={event => setKey(event.currentTarget.value.trim())}
                />
              </>
            )}
          </span>
          {commands.deploy.length > 0 ? (
            <>
              {commands.deploy.map(command => (
                <Command key={command} command={command} />
              ))}
              <span className="relay-step-hint">{COPY.serverGuideReady}</span>
            </>
          ) : serverGuide ? (
            <>
              {serverGuide.runnable ? <Command command={serverGuide.command} /> : <CommandPreview command={serverGuide.command} />}
              <span className="relay-step-hint">
                {serverGuide.kind === 'interactive'
                  ? COPY.serverGuideInteractive
                  : serverGuide.kind === 'need-server'
                    ? COPY.serverGuideNeedServer
                    : serverGuide.kind === 'need-proxy-fields'
                      ? COPY.serverGuideNeedProxy
                      : serverGuide.kind === 'need-custom-fields'
                        ? COPY.serverGuideNeedCustom
                        : COPY.serverGuideInvalid}
              </span>
            </>
          ) : null}
        </Step>
        <Step index={2} title={COPY.connect}>
          {fileStep}
        </Step>
      </ol>
    ) : way === 'file' ? (
      fileStep
    ) : null
  return (
    <>
      <Dialog
        open={open}
        size={way === 'edge' && setupRun !== null ? 'xl' : 'lg'}
        secure
        className="relay-add-dialog"
        title={way === null ? COPY.addRelay : way === 'file' ? COPY.existingFile : KIND[way].label}
        onClose={requestClose}
        footer={
          (way !== null || candidate || progress) && !progress?.completed ? (
            <Button onClick={requestBack} disabled={progress?.busy || progress?.uncertain || abandoning}>
              {COPY.back}
            </Button>
          ) : progress?.completed ? (
            <Button
              variant="primary"
              onClick={() => {
                reset()
                onClose()
              }}>
              {COPY.done}
            </Button>
          ) : undefined
        }>
        {pendingRelay && way === null && !candidate && !progress && (
          <div className="relay-pending-card" data-testid="relay-pending-card">
            <SettingsRow
              leading={<IconTile icon={KIND[visualKind('edge', pendingRelay.url)].icon} />}
              title={COPY.previousUnknown}
              description={hostOf(pendingRelay.url)}
              record
            />
            <div className="relay-check-actions">
              {pendingRelay.canRetry && (
                <Button variant="primary" disabled={abandoning} onClick={() => void connect({ requestId: pendingRelay.requestId })}>
                  {COPY.retry}
                </Button>
              )}
              <Button disabled={abandoning} onClick={() => void abandon(pendingRelay.requestId)}>
                {COPY.giveUp}
              </Button>
            </div>
          </div>
        )}
        {way === null && !candidate && !progress && (
          <div className="relay-ways" data-testid="relay-ways">
            {(['edge', 'self', 'file'] as const).map(option => {
              const platformUnavailable = option === 'edge' && !edgeAvailable
              const missing = platformUnavailable || (option !== 'file' && !sourceCheckout)
              const row = (
                <button
                  key={option}
                  type="button"
                  className="relay-way"
                  aria-disabled={missing || undefined}
                  onClick={() => {
                    if (!missing) setWay(option)
                  }}>
                  <IconTile icon={option === 'file' ? FileUp : KIND[option].icon} />
                  <span>{option === 'file' ? COPY.existingFile : KIND[option].label}</span>
                  {missing && <StatusWord>{COPY.unimplemented}</StatusWord>}
                </button>
              )
              return missing ? (
                <Tooltip key={option} content={platformUnavailable ? COPY.edgeUnavailable : COPY.serverBuildFile}>
                  {row}
                </Tooltip>
              ) : (
                row
              )
            })}
          </div>
        )}
        {!candidate && steps}
        {rejected && (
          <InlineNotice tone="error" secure>
            {rejected === 'edge' ? `${COPY.edgeRelayUnavailable}${COPY.edgeUnavailable}` : COPY.invalidFile}
          </InlineNotice>
        )}
        {candidate && (
          <div className="relay-check" data-testid="relay-candidate">
            <SettingsRow
              leading={<IconTile icon={KIND[visualKind(candidate.kind, candidate.urls[0])].icon} />}
              title={candidate.file?.name ?? KIND[visualKind(candidate.kind, candidate.urls[0])].label}
              record
            />
            <dl className="relay-facts">
              <dt>{COPY.address}</dt>
              <dd>
                {candidate.urls.map(url => (
                  <span key={url}>{hostOf(url)}</span>
                ))}
              </dd>
              <dt>{COPY.key}</dt>
              <dd>
                <Tooltip content={candidate.fullKey}>
                  <span>{candidate.hash}</span>
                </Tooltip>
              </dd>
              <dt>{COPY.registrationToken}</dt>
              <dd>{candidate.token ? COPY.included : COPY.none}</dd>
            </dl>
            {progress ? (
              <>
                {progressDetails}
                {!progress.busy && !progress.completed && (
                  <div className="relay-check-actions">
                    <Button variant="primary" disabled={abandoning} onClick={() => void connect(candidate)}>
                      {COPY.retry}
                    </Button>
                    <Button disabled={abandoning} onClick={() => void abandon(candidate.requestId)}>
                      {COPY.giveUp}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <Button variant="primary" onClick={() => void connect(candidate)}>
                {COPY.confirmConnect}
              </Button>
            )}
          </div>
        )}
        {!candidate && progress && (
          <div className="relay-check" data-testid="relay-pending-progress">
            {(pendingRelay?.url ?? lastPendingUrl.current) && (
              <SettingsRow
                leading={<IconTile icon={KIND[visualKind('edge', pendingRelay?.url ?? lastPendingUrl.current)].icon} />}
                title={KIND[visualKind('edge', pendingRelay?.url ?? lastPendingUrl.current)].label}
                description={hostOf((pendingRelay?.url ?? lastPendingUrl.current)!)}
                record
              />
            )}
            {progressDetails}
            {!progress.busy && !progress.completed && (
              <div className="relay-check-actions">
                <Button variant="primary" disabled={abandoning} onClick={() => void connect({ requestId: progress.requestId })}>
                  {COPY.retry}
                </Button>
                <Button disabled={abandoning} onClick={() => void abandon(progress.requestId)}>
                  {COPY.giveUp}
                </Button>
              </div>
            )}
          </div>
        )}
        {confirmation && (
          <div className="inline-confirm" data-secure="">
            <ConfirmationContent view={confirmation.view} actions={confirmation.actions} />
          </div>
        )}
      </Dialog>
      {confirmLeave && setupRun && (
        <ConfirmDialog
          title={COPY.stopSetupTitle(setupRun.action === 'login')}
          message={COPY.stopSetupMessage}
          confirmLabel={COPY.stopAndLeave}
          danger
          onConfirm={async () => {
            try {
              await closeSetupTerminal(setupRun.terminal.id, true)
            } catch (cause) {
              throw new MessageError(errorMessage(cause))
            }
            const action = confirmLeave
            setConfirmLeave(null)
            setSetupRun(null)
            if (action === 'back') reset()
            else {
              if (awaitingConfirmation) confirmation.actions.cancel()
              if (!progress?.busy && !progress?.uncertain) reset()
              onClose()
            }
          }}
          onClose={() => setConfirmLeave(null)}
        />
      )}
    </>
  )
}
