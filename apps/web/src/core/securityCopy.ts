import { DESKTOP_COMMAND, LATCH_COMMAND, localLatchCommand } from './commands.ts'
import { currentShell } from './shell.ts'
import {
  COMMAND_CONTROLS,
  COMMAND_REFUSALS,
  escapeSecurityText,
  isAcceptableDeviceName,
  isSecurityErrorCode,
  looksSecret,
  refusedBeforeAccepting,
  RISK_REASON_TEXT,
  type ApiFailure,
  type ApprovalOptionKind,
  type ApprovalRiskReason,
  type CommandControl,
  type CommandRefusal,
  type DeviceScope,
  type PresenceAction,
  type PresenceUnavailableReason,
} from '@latch-code/protocol'
import { currentLocale, defineCopy, formatList, plural } from './i18n.ts'

/**
 * Error text comes from this catalog, chosen by the Host's error code. For a code in the security class
 * (`isSecurityErrorCode`) the Host's free-text `message` is never shown; the only values substituted in are a wait time
 * and a validated `host:port` target. A code outside both takes the caller's own words, then in Chinese the Host's
 * reason (escaped and capped, see `describeFailure`), else a generic sentence with the code. The catalog follows the
 * interface glossary (`scripts/glossary.ts`).
 */

/** Why this browser is on the enrollment page: the Host's 401 code or a local cause. */
export type EnrollmentReason =
  | 'unauthorized'
  | 'device-revoked'
  | 'credential-expired'
  | 'listener-mismatch'
  | 'legacy-reconfirm'
  | 'key-missing'
  | 'credential-not-stored'
  | 'renewal-not-stored'

export const ENROLLMENT_REASON_TEXT = defineCopy<Partial<Record<EnrollmentReason, string>>>(
  {
    'device-revoked': '这台设备已被移除。要继续使用，请重新连接。',
    'credential-expired': '这台设备已连接满 30 天，请重新连接。',
    'listener-mismatch': '这台设备的凭据属于另一个访问地址，请重新连接。',
    'key-missing': '这个浏览器丢失了设备密钥，请重新连接。',
    'credential-not-stored': '已经连上，但这个浏览器没有保存设备凭据（可能禁止了 Cookie）。请允许此网站保存 Cookie 后重新连接。',
    'renewal-not-stored':
      '设备凭据已续期，但这个浏览器没有保存新的凭据（可能禁止了 Cookie）。请允许此网站保存 Cookie 后重新加载页面；仍连不上时再重新连接。',
  },
  {
    'device-revoked': 'This device was removed. Connect again to keep using it.',
    'credential-expired': 'This device has been connected for 30 days. Connect again.',
    'listener-mismatch': 'This device’s credential is for another address. Connect again.',
    'key-missing': 'This browser lost its device key. Connect again.',
    'credential-not-stored':
      'Connected, but this browser did not save the device credential (cookies may be blocked). Allow this site to save cookies, then connect again.',
    'renewal-not-stored':
      'The device credential was renewed, but this browser did not save the new one (cookies may be blocked). Allow this site to save cookies and reload the page; if it still cannot connect, connect again.',
  },
)

export const NOTICE_COPY = defineCopy(
  {
    /** A change that reduced permissions applied while its record could not be written (`x-latch-audit: failed`). */
    auditNotRecorded: '改动已生效，但没有写入记录',
    localOnly: '只能在 Mac 上的 Latch 里操作',
    /** The same stop after a mode change, where no message was on its way. */
    configUnverified: '没能确认权限已经切换',
    deviceNameInvalid: '设备名称不能包含换行、不可见字符或改变文字方向的字符。',
  } as const,
  {
    auditNotRecorded: 'The change took effect, but no record was written',
    localOnly: 'Only in Latch on the Mac',
    configUnverified: 'Could not confirm the permission changed',
    deviceNameInvalid: 'A device name cannot contain line breaks, invisible characters or characters that change text direction.',
  },
)

/** A fact as the UI shows it: a short label always, and the fine print one press away (`Hint`), if any. */
export interface Brief {
  label: string
  detail?: string
  /** A Harness's mark to lead the label, where the fact is about that Harness. */
  mark?: string
}

const COMPUTER_COPY = defineCopy(
  {
    thisMac: '这台 Mac',
    thisComputer: '这台电脑',
    /** The same inside a sentence (English starts it in lower case). */
    thisMacInline: '这台 Mac',
    thisComputerInline: '这台电脑',
    /** A computer named nowhere: what a sentence sending another device there says. */
    someComputer: '电脑',
    /** Where a Harness or plugin runs, for `RUNS_AS_YOU_COPY`: 「这台 Mac 上」 or 「 <name> 上」. */
    onThisMac: '这台 Mac 上',
    onThisComputer: '这台电脑上',
    onComputer: (computer: string) => ` ${computer} 上`,
  } as const,
  {
    thisMac: 'This Mac',
    thisComputer: 'This computer',
    thisMacInline: 'this Mac',
    thisComputerInline: 'this computer',
    someComputer: 'the computer',
    onThisMac: 'on this Mac',
    onThisComputer: 'on this computer',
    onComputer: (computer: string) => `on ${computer}`,
  },
)

/**
 * The computer's own name (`snapshot.hostName`), or a display fallback if the name is missing or would need escaping.
 * A sentence sending another device there defaults to 「电脑」, never 「Mac」, since the Host may run on Linux; the local
 * phrasing is in `computerLabel`.
 */
export function computerName(hostName?: string, fallback: string = COMPUTER_COPY.someComputer): string {
  return typeof hostName === 'string' && isAcceptableDeviceName(hostName) ? hostName.trim() : fallback
}

/**
 * Whether the page runs on a Mac: the desktop app says which system it runs on, a browser by its own platform. Outside
 * a page (a test, a render with no window) the Mac stays the default.
 */
export function onMac(): boolean {
  const shell = currentShell()
  if (shell) return shell.platform === 'darwin'
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return true
  return /mac/i.test(navigator.platform || navigator.userAgent || '')
}

/** 「这台 Mac」 on a Mac, 「这台电脑」 on any other system: the Latch app's own words for the computer it runs on. */
export const thisComputer = (): string => (onMac() ? COMPUTER_COPY.thisMac : COMPUTER_COPY.thisComputer)

/** 「这台 Mac」 or 「这台电脑」 inside a sentence: 「this Mac」 in English. */
export const hereComputer = (): string => (onMac() ? COMPUTER_COPY.thisMacInline : COMPUTER_COPY.thisComputerInline)

/** A word before Chinese text: a space after it when it ends in a Latin letter or digit (「这台 Mac 上」, 「这台电脑上」). */
export const beforeHan = (word: string): string => (/[A-Za-z0-9]$/u.test(word) ? `${word} ` : word)

/** 「这台 Mac」 (or 「这台电脑」 off a Mac) in the Latch app on the Host's computer (`DeviceAccess.local`), the computer's name everywhere else. */
export const computerLabel = (local: boolean, hostName?: string): string => (local ? thisComputer() : computerName(hostName))

/** Where code runs, for `RUNS_AS_YOU_COPY.about` and `.engines`: 「这台 Mac 上」, or 「 <name> 上」 on another device. */
export const runsOn = (local: boolean, hostName?: string): string =>
  local ? (onMac() ? COMPUTER_COPY.onThisMac : COMPUTER_COPY.onThisComputer) : COMPUTER_COPY.onComputer(computerName(hostName))

/**
 * Restrictions and consequences shown while choosing or adding an agent, project or model service. Each `…Elsewhere`
 * line is read on another device and names the computer (`computerName`).
 */
export const SETUP_COPY = defineCopy(
  {
    modelNeedsAdmin: (computer = computerName()) => `在 ${computer} 的 设置 › 模型服务 里添加`,
    /** A device whose data scope leaves out the session's folders: where its 「可以看项目文件」 is turned on. */
    filesNeedScope: (computer = computerName()) => `在 ${computer} 上开启：设置 › 设备`,
    harnessNeedsAdmin: (computer = computerName()) => `在 ${computer} 的 设置 › Harness 里查看`,
    addAgentElsewhere: (computer = computerName()) => `在 ${computer} 的 设置 › Harness 里添加`,
    addProviderElsewhere: (computer = computerName()) => `在 ${computer} 的 设置 › 模型服务 里添加`,
    keyElsewhere: (computer = computerName()) => `密钥在 ${computer} 的 设置 › 模型服务 里填写`,
    addProjectElsewhere: (computer = computerName()) => `在 ${computer} 上的 Latch 里添加项目`,
    addProjectHeadless: (computer = computerName()) => `在 ${computer} 上运行 ${LATCH_COMMAND} project add <路径>`,
    modelNeedsHeadless: (computer = computerName()) =>
      `在 ${computer} 上安装外部 Harness（如 claude / codex）后运行 ${LATCH_COMMAND} harness list，或运行 ${LATCH_COMMAND} provider add`,
    harnessNeedsHeadless: (computer = computerName()) => `在 ${computer} 上运行 ${LATCH_COMMAND} harness list 查看或启用`,
    confirmAddressElsewhere: (computer = computerName()) => `先在 ${computer} 的 设置 › 模型服务 里确认这个地址`,
    /** The add-Harness panel: that Latch does not isolate it stays in sight, what it can reach one press away. */
    agentFullAccess: { label: 'Latch 不隔离它', detail: '它可以读写这台 Mac 上的文件并运行命令。' } satisfies Brief,
    /** 设置 › Harness, a definition's page: what a session started with it is. */
    externalNote: { label: '外部 Harness', detail: '用它开始的会话由它自己决定执行范围，Latch 不隔离它。' } satisfies Brief,
    /** 设置 › 项目, a project's folders for each Harness. */
    externalFolders: {
      label: '由各 Harness 执行',
      detail: '外部 Harness 的文件夹范围由它自己执行，Latch 不隔离它。',
    } satisfies Brief,
  },
  {
    modelNeedsAdmin: (computer = computerName()) => `Add it in Settings › Model services on ${computer}`,
    filesNeedScope: (computer = computerName()) => `Turn on in Settings › Devices on ${computer}`,
    harnessNeedsAdmin: (computer = computerName()) => `See Settings › Harness on ${computer}`,
    addAgentElsewhere: (computer = computerName()) => `Add it in Settings › Harness on ${computer}`,
    addProviderElsewhere: (computer = computerName()) => `Add it in Settings › Model services on ${computer}`,
    keyElsewhere: (computer = computerName()) => `Keys are entered in Settings › Model services on ${computer}`,
    addProjectElsewhere: (computer = computerName()) => `Add projects in Latch on ${computer}`,
    addProjectHeadless: (computer = computerName()) => `Run ${LATCH_COMMAND} project add <path> on ${computer}`,
    modelNeedsHeadless: (computer = computerName()) =>
      `Install a Harness CLI on ${computer} and run ${LATCH_COMMAND} harness list, or run ${LATCH_COMMAND} provider add`,
    harnessNeedsHeadless: (computer = computerName()) => `Run ${LATCH_COMMAND} harness list on ${computer} to view or enable`,
    confirmAddressElsewhere: (computer = computerName()) => `Confirm this address in Settings › Model services on ${computer} first`,
    agentFullAccess: { label: 'Latch does not isolate it', detail: 'It can read and write files on this Mac and run commands.' },
    externalNote: { label: 'External Harness', detail: 'The Harness controls what it runs and can access. Latch does not isolate it.' },
    externalFolders: {
      label: 'Set by each Harness',
      detail: 'An external Harness applies its own folder limits. Latch does not isolate it.',
    },
  },
)

/**
 * Approvals: the words of each kind of request, the drawer's lines, and the reasons that replace an allow button this
 * device does not get.
 */
export const APPROVAL_COPY = defineCopy(
  {
    /** The card's state, the session's live status and a sub-agent's row: one phrase for every wait on the person. */
    waiting: '需要你',
    highRisk: '高风险',
    /** A high-risk request is never remembered: the short fact beside its reason, the Host's sentence behind ⓘ. */
    confirmEachTime: '每次都要确认',
    advisory: '仅提示',
    check: '需要核对',
    /** On an agent's ask: the fact in a few words, why one press away. */
    advisoryNote: {
      label: '拒绝只会转达，拦不住它',
      detail: 'Harness 的询问只是提示：拒绝会转达给它，但不能阻止它执行其他操作。',
    },
    hiddenCharacters: '含有不可见字符，已标出',
    /** One name for the card's other choices at every width. */
    moreChoices: '更多',
    /** One name for allow_always everywhere (`APPROVAL_OPTION_LABELS`), with what it covers under it. */
    allowSession: '本会话始终允许',
    /** The built-in harness remembers the tool for the session (R1 only); R2 is asked every time. */
    allowSessionTool: (tool: string) => `这个会话里，${tool} 的请求不再询问；高风险的仍每次确认`,
    /** An agent's own words for what its standing allowance covers. */
    allowSessionHarness: (label: string) => `Harness 的范围：${label}`,
    moreBusy: '正在提交另一个选择',
    noStandard: '这台设备不能允许这一步',
    noElevated: '这台设备不能允许这一步',
    noRun: '这台设备不能允许这一步',
    /** The choice whose outcome is unknown, by the label of its button. */
    uncertainTitle: (choice: string) => `「${choice}」的结果未知`,
    uncertainApproval: '审批结果尚未确认',
    retry: '重试',
    /** An unknown choice that cannot be sent again from here: read the session from the Host again. */
    recheck: '核对',
    /** The drawer above the composer. */
    drawerCount: (index: number, total: number) => `${index}/${total}`,
    allow: '允许',
    reject: '拒绝',
    stop: '停止',
    rejectAndSend: '拒绝并发送',
    stopTurn: '停止这一轮',
    hidePreview: '收起',
    viewDetail: '查看详情',
    rejectPlaceholder: '拒绝并说明改做什么…',
    /** 更多 › opens the note a rejection carries, in the input's place. */
    rejectWithNote: '拒绝并说明…',
    noteTitle: '拒绝说明',
    /** The note's mode closed without the person: why, and the words they wrote, still theirs. */
    noteLeftSettled: '这条审批已在别处处理或已过期，说明没有发出。',
    noteLeftElsewhere: '另一台设备先处理了这条审批，你的拒绝和说明都没有发出。',
    noteLeftLocked: '这台设备现在不能给这个会话输入，说明没有发出。',
    noteBack: '放回输入框',
    noteCopy: '复制说明',
    noteLeftDismiss: '关闭提示',
    noteCancel: '取消',
    viewChange: '查看改动',
    /** The one name of the action that opens the changes panel, on a turn's card, on ⌘K and on an approval that opens it. */
    openChanges: '打开改动',
    /** The proposal's label in 改动 while it waits. */
    proposal: '待允许',
    allowedAt: (time: string) => `已允许 · ${time}`,
    rejectedAt: (time: string) => `已拒绝 · ${time}`,
  },
  {
    waiting: 'Needs you',
    highRisk: 'High risk',
    confirmEachTime: 'Confirm each time',
    advisory: 'Advisory',
    check: 'Check this',
    advisoryNote: {
      label: 'Denying only tells it; it cannot stop it',
      detail: 'A Harness’s ask is only advisory: a denial is passed on to it, but cannot stop it from doing other things.',
    },
    hiddenCharacters: 'Contains invisible characters, marked',
    moreChoices: 'More',
    allowSession: 'Always allow in this session',
    allowSessionTool: (tool: string) => `${tool} is not asked again in this session; high-risk requests still are`,
    allowSessionHarness: (label: string) => `The Harness’s scope: ${label}`,
    moreBusy: 'Another choice is being sent',
    noStandard: 'This device cannot allow this step',
    noElevated: 'This device cannot allow this step',
    noRun: 'This device cannot allow this step',
    uncertainTitle: (choice: string) => `Result of “${choice}” unknown`,
    uncertainApproval: 'Approval outcome unconfirmed',
    retry: 'Retry',
    recheck: 'Check',
    drawerCount: (index: number, total: number) => `${index}/${total}`,
    allow: 'Allow',
    reject: 'Deny',
    stop: 'Stop',
    rejectAndSend: 'Deny and send',
    stopTurn: 'Stop this turn',
    hidePreview: 'Hide',
    viewDetail: 'View details',
    rejectPlaceholder: 'Deny and say what to do instead…',
    rejectWithNote: 'Deny with a note…',
    noteTitle: 'Denial note',
    noteLeftSettled: 'This approval was handled elsewhere or expired. Your note was not sent.',
    noteLeftElsewhere: 'Another device decided on this approval first. Your rejection and note were not sent.',
    noteLeftLocked: 'This device cannot give this session input now. Your note was not sent.',
    noteBack: 'Put in the input',
    noteCopy: 'Copy note',
    noteLeftDismiss: 'Dismiss',
    noteCancel: 'Cancel',
    viewChange: 'View changes',
    openChanges: 'Open changes',
    proposal: 'Awaiting approval',
    allowedAt: (time: string) => `Allowed · ${time}`,
    rejectedAt: (time: string) => `Denied · ${time}`,
  },
)

/**
 * How a decided approval reads on its tool row, and its tooltip. A person's choice says when; an answer nobody gave (a
 * time limit, the session stopping) is never worded as anyone's choice. Where a person decided is told without a device
 * name. None of it says the call did not run: only the built-in harness holds a call back, and an agent's ask is
 * advisory, so a call the agent reports as started keeps its own state with `ranDespite` beside the record.
 */
export const DECISION_COPY = defineCopy(
  {
    allowed: '已允许',
    rejected: '已拒绝',
    expired: '已过期',
    cancelled: '已取消（会话停止）',
    cancelledSubagent: '已取消（子 Agent 停止）',
    viaThisMac: '在这台 Mac 上决定',
    viaOtherDevice: '在其他设备上决定',
    expiredNote: '没有人在时限内回答',
    ranDespite: 'Harness 报告仍执行了这次调用',
    /** The same on the row's own line, where the call is the row. */
    ranDespiteLabel: 'Harness 报告仍执行了',
    ranDespiteNote: 'Harness 的询问只是提示：拒绝会转达给它，但不能阻止它执行。这一行显示的是 Harness 自己的报告。',
    /** Why what was typed cannot go with a rejection. */
    noteInvalid: '说明最多 500 个字，不能包含控制字符、不可见字符或改变文字方向的字符',
  },
  {
    allowed: 'Allowed',
    rejected: 'Denied',
    expired: 'Expired',
    cancelled: 'Cancelled (session stopped)',
    cancelledSubagent: 'Cancelled (sub-agent stopped)',
    viaThisMac: 'Decided on this Mac',
    viaOtherDevice: 'Decided on another device',
    expiredNote: 'Nobody answered in time',
    ranDespite: 'The Harness reports it ran this call anyway',
    ranDespiteLabel: 'Harness reports it ran anyway',
    ranDespiteNote:
      'A Harness’s ask is only advisory: a denial is passed on to it, but cannot stop it. This row shows the Harness’s own report.',
    noteInvalid: 'Up to 500 characters, with no control characters, invisible characters or characters that change text direction',
  },
)

const RISK_REASON_COPY = defineCopy<Readonly<Record<ApprovalRiskReason, string>>>(RISK_REASON_TEXT, {
  'code-root': 'Latch’s own code',
  'protected-path': 'Protected file',
  'outside-workspace': 'Outside the project folder',
  'unresolved-path': 'Not a relative path in the project',
  'unlisted-tool': 'A tool Latch does not know',
  'unparsable-arguments': 'Arguments cannot be read',
  'sensitive-field': 'Sensitive field or screenshot of a protected page',
  'mcp-tool': 'Tool from a remote MCP server',
  'web-fetch': 'Read an external web page',
  'github-read': 'Read content on GitHub',
})

/**
 * The high-risk pill: 高风险 with the Host's reason (「高风险 · Latch 程序目录内」), or alone when there is none or the code
 * is not one this page knows. The words come from @latch-code/protocol, the same the system sheet uses.
 */
export function highRiskLabel(reason: unknown): string {
  return typeof reason === 'string' && Object.hasOwn(RISK_REASON_TEXT, reason)
    ? `${APPROVAL_COPY.highRisk} · ${RISK_REASON_COPY[reason as ApprovalRiskReason]}`
    : APPROVAL_COPY.highRisk
}

/** A risky request's reason on its own line; the words come from @latch-code/protocol, the same the system sheet uses. */
export function RISK_CLAUSE(reason: unknown): string {
  return typeof reason === 'string' && Object.hasOwn(RISK_REASON_TEXT, reason)
    ? RISK_REASON_COPY[reason as ApprovalRiskReason]
    : APPROVAL_COPY.highRisk
}

/**
 * The words of an agent's options, by their kind: an agent names its options in its own language (「Reject」), and
 * the card shows the product's words, with the agent's own in the tooltip. 本会话始终允许 only reaches a card from
 * the built-in harness.
 */
export const APPROVAL_OPTION_LABELS = defineCopy<Record<ApprovalOptionKind, string>>(
  {
    reject_once: '拒绝',
    allow_once: '允许一次',
    reject_always: '始终拒绝',
    allow_always: '本会话始终允许',
  },
  {
    reject_once: 'Deny',
    allow_once: 'Allow once',
    reject_always: 'Always deny',
    allow_always: 'Always allow in this session',
  },
)

/**
 * The local confirmation has no window of Latch's own: the system sheet is where it is decided. The page says where to
 * look, with 取消, while the sheet is open, and leaves a line for a confirmation that could not start.
 */
export const CONFIRMATION_COPY = defineCopy(
  {
    label: '在 Mac 上确认',
    /** Either window: the helper's Touch ID sheet, or the desktop's own 取消/允许 sheet. */
    waiting: '在系统窗口中确认',
    /** Takes the request back while the sheet is open. */
    cancel: '取消',
    /** Above what a system form's sentence leaves out. */
    details: '确认详情',
    confirmed: '已确认，正在',
    cooldown: '连续取消 3 次，暂停询问',
    /** How long the pause still lasts, 「4:05 后再试」. */
    cooldownWait: (wait: string) => `${wait} 后再试`,
    cooldownOver: '现在可以再试',
    busy: '另一个确认还没完成，先完成或取消它。',
    /** The same, as the line where a confirmation would start. */
    busyShort: '另一个确认进行中',
    blocked: '有外部 Harness 的会话正在运行或需要你处理，结束后才能确认。',
    untitled: '未命名会话',
    openSession: '查看',
    stopSession: '停止',
    close: '关闭',
  },
  {
    label: 'Confirm on the Mac',
    waiting: 'Confirm in the system window',
    cancel: 'Cancel',
    details: 'Confirmation details',
    confirmed: 'Confirmed. ',
    cooldown: 'Cancelled 3 times in a row, asking paused',
    cooldownWait: (wait: string) => `Try again in ${wait}`,
    cooldownOver: 'You can try again now',
    busy: 'Another confirmation is not finished. Finish or cancel it first.',
    busyShort: 'Another confirmation in progress',
    blocked: 'A session with an external Harness is running or needs you. You can confirm once it ends.',
    untitled: 'Untitled session',
    openSession: 'View',
    stopSession: 'Stop',
    close: 'Close',
  },
)

/** What the request does once the confirmation passes, for 「已确认，正在…」. */
export const CONFIRMATION_VERBS = defineCopy<Record<PresenceAction, string>>(
  {
    'plugin.package.apply': '应用插件',
    'device.enroll-native': '配对手机',
    'device.enroll': '连接设备',
    'device.grant': '更新权限',
    'policy.change': '更新设置',
    'provider.confirm-origin': '保存',
    'mcp.server.apply': '保存',
    'harness.command.apply': '保存',
    'project.setup.apply': '保存授权',
  },
  {
    'plugin.package.apply': 'Applying plugin',
    'device.enroll-native': 'Pairing phone',
    'device.enroll': 'Connecting device',
    'device.grant': 'Updating permissions',
    'policy.change': 'Updating settings',
    'provider.confirm-origin': 'Saving',
    'mcp.server.apply': 'saving',
    'harness.command.apply': 'saving',
    'project.setup.apply': 'saving approval',
  },
)

/** What a confirmation held back by a running agent was for, in 「…，结束后才能放宽设置。」. */
export const BLOCKED_ACTION_TEXT = defineCopy<Record<PresenceAction, string>>(
  {
    'plugin.package.apply': '应用插件',
    'device.enroll-native': '配对手机',
    'device.enroll': '配对新设备',
    'device.grant': '为设备增加权限',
    'policy.change': '放宽设置',
    'provider.confirm-origin': '确认模型服务地址',
    'mcp.server.apply': '添加 MCP 服务器',
    'harness.command.apply': '确认 Harness 命令',
    'project.setup.apply': '确认团队工作树脚本',
  },
  {
    'plugin.package.apply': 'apply plugins',
    'device.enroll-native': 'pair a phone',
    'device.enroll': 'pair a new device',
    'device.grant': 'add device permissions',
    'policy.change': 'relax settings',
    'provider.confirm-origin': 'confirm the model service address',
    'mcp.server.apply': 'add an MCP server',
    'harness.command.apply': 'confirm the Harness command',
    'project.setup.apply': 'approve the worktree setup script',
  },
)

/** A session named in the copy: its title and agent, already escaped and shortened (`core/blocking.ts`). */
export interface NamedSession {
  title: string
  agent?: string
  /** It waits for the person rather than runs, so the line does not say it is running. */
  waiting?: boolean
}

/**
 * A confirmation the Host holds back while an agent runs or waits for an answer: one line where the person acted, with
 * the ways out beside it (open it, stop it). Where the Host named no session (an older Host), the line says so in general.
 */
export const BLOCKED_COPY = defineCopy(
  {
    /** 「Codex 正在运行「修复设置页密钥丢失」，结束后才能放宽设置。」 */
    line: (sessions: readonly NamedSession[], action?: PresenceAction): string => {
      const [first] = sessions
      const then = `结束后才能${action ? BLOCKED_ACTION_TEXT[action] : '继续'}。`
      if (!first) return `有外部 Harness 的会话正在运行或需要你处理，${then}`
      const more = sessions.length > 1 ? `等 ${sessions.length} 个会话` : ''
      const agent = first.agent ? `${first.agent} ` : ''
      if (first.waiting) return `${agent}在「${first.title}」${more}里需要你处理，${then}`
      return `${agent}正在运行「${first.title}」${more}，${then}`
    },
    /** Above the list of every session holding it back, one row each (设置 › 设备). */
    headline: (action: PresenceAction) => `有外部 Harness 的会话正在运行或需要你处理，结束后才能${BLOCKED_ACTION_TEXT[action]}。`,
    running: '正在运行',
    waiting: '需要你',
    view: '查看',
    stop: '停止',
    stopping: '正在停止…',
    /** The stop went to the Host; the session ends once the agent has settled. */
    stopRequested: (session: NamedSession) => `正在停止「${session.title}」。它停下后，再试一次。`,
    /** Pairing: the invitation is not spent by a refused enrollment, so the same QR still works. */
    stopRequestedPairing: (session: NamedSession) => `正在停止「${session.title}」。它停下后就能配对，二维码仍然有效。`,
    /** Every named session has ended: the action can be asked for again from where it started. */
    ended: (sessions: readonly NamedSession[]) =>
      `${sessions.length === 1 ? `「${sessions[0]!.title}」` : '这些会话'}已经结束，可以再试一次了。`,
    ok: '好',
  },
  {
    line: (sessions: readonly NamedSession[], action?: PresenceAction): string => {
      const [first] = sessions
      const then = `You can ${action ? BLOCKED_ACTION_TEXT[action] : 'continue'} once it ends.`
      if (!first) return `A session with an external Harness is running or needs you. ${then}`
      const others = sessions.length - 1
      const more = others > 0 ? plural(others, { one: ' and {n} other session', other: ' and {n} other sessions' }) : ''
      const where = `“${first.title}”${more}`
      if (first.waiting) return first.agent ? `${first.agent} needs you in ${where}. ${then}` : `Waiting for you in ${where}. ${then}`
      return first.agent ? `${first.agent} is running ${where}. ${then}` : `Running ${where}. ${then}`
    },
    headline: (action: PresenceAction) =>
      `A session with an external Harness is running or needs you. You can ${BLOCKED_ACTION_TEXT[action]} once it ends.`,
    running: 'Running',
    waiting: 'Needs you',
    view: 'View',
    stop: 'Stop',
    stopping: 'Stopping…',
    stopRequested: (session: NamedSession) => `Stopping “${session.title}”. Try again once it stops.`,
    stopRequestedPairing: (session: NamedSession) => `Stopping “${session.title}”. You can pair once it stops; the QR code still works.`,
    ended: (sessions: readonly NamedSession[]) =>
      `${sessions.length === 1 ? `“${sessions[0]!.title}” has` : 'These sessions have'} ended. You can try again now.`,
    ok: 'OK',
  },
)

/**
 * Why a confirmation ended without the request running; the place that asked shows it and the caller gets it as the
 * error. A denial covers every way the confirmation did not pass: 取消 in the system sheet, a failed Touch ID or password,
 * or the system cancelling it.
 */
export const CONFIRMATION_RESULT_TEXT = defineCopy(
  {
    denied: '没有执行：确认没有通过。',
    expired: '没有执行：2 分钟内没有确认。',
    cancelled: '没有执行：确认已取消。',
    error: '没有执行：确认没有完成，请重试。',
    /** Touch ID locked after too many failed tries: the next confirmation takes the login password, which unlocks it. */
    lockout: '没有执行：Touch ID 已锁定。再试一次时用这台 Mac 的登录密码确认，Touch ID 也会随之恢复。',
    incompatible: '未执行。正式版确认组件无法核对这次请求。请更新 Latch.app，或用 pnpm desktop:dev 单独开发。',
  },
  {
    denied: 'Not done: the confirmation did not pass.',
    expired: 'Not done: nobody confirmed within 2 minutes.',
    cancelled: 'Not done: the confirmation was cancelled.',
    error: 'Not done: the confirmation did not finish. Try again.',
    lockout: 'Not done: Touch ID is locked. Try again and confirm with this Mac’s login password; that also unlocks Touch ID.',
    incompatible:
      'Nothing was applied. The installed confirmation helper could not verify this request. Update Latch.app and retry, or use pnpm desktop:dev for separate development.',
  },
)

/** Whole minutes and seconds of a wait, 「4:05」. */
export function waitText(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

/** The enrollment page. */
export const ENROLLMENT_COPY = defineCopy(
  {
    title: '连接到 Latch',
    local: '在 Mac 上允许一次，之后直接打开',
    /** The desktop app on its first launch, one sentence and one button; nothing else is asked until another device connects. */
    desktopTitle: 'Latch',
    desktopFirst: '第一次在这台 Mac 上打开 Latch。',
    desktopAgain: '用 Touch ID 继续',
    desktopSubmit: '继续',
    /** The intro while local confirmation is unavailable: the offline code is the way in. */
    offline: '用离线连接码连接',
    /** Why only the offline code is accepted, with the Host's reason (trailing full stops removed). */
    unavailable: (reason: string) => `这台电脑现在不能确认：${reason || '未知原因'}。按下面的步骤用离线连接码连接。`,
    /** The way to an offline code, in order: the code is made while Latch is stopped and read once it runs again. */
    offlineSteps: () => [
      { text: '停止 Latch', command: `${localLatchCommand()} stop` },
      { text: '生成离线连接码', command: `${localLatchCommand()} device enroll --offline` },
      LATCH_COMMAND === 'latch' ? { text: '再打开 Latch' } : { text: '再启动 Latch', command: DESKTOP_COMMAND },
      { text: '把离线连接码粘贴到下面，15 分钟内有效' },
    ],
    /** Opens the offline code field where Touch ID is still offered. */
    offlineToggle: '有离线连接码？',
    /** The same, where the Host takes no offline code (every listener but host.sock): nothing here can be submitted yet. */
    unavailableRemote: (reason: string) => `Latch 现在不能确认：${reason || '未知原因'}。要等它能确认后才能连接。`,
    invitationRequired: '这台设备还没连接到 Latch。用运行 Latch 的人发来的链接打开这一页，就能连接。',
    /** A browser on loopback is not this computer either: the desktop app makes its link, or the command line where there is none. */
    browserNotConnected: '这个浏览器还没连接到 Latch。在 Mac 上的 Latch 里点「在浏览器中打开」，或在终端运行：',
    browserLinkCommand: `${LATCH_COMMAND} device invite --loopback`,
    name: '设备名称',
    namePlaceholder: '例如：我的手机',
    connectBrowser: '连接这个浏览器',
    /** The link lets this browser ask for management, and pressing the button would. Never left to the system sheet. */
    linkCanManage: '这个链接还可以管理这台 Mac',
    declineManage: '不要',
    manageDeclined: '这个浏览器不会管理这台 Mac',
    undoDecline: '还是要',
    waiting: '在 Mac 上确认',
    cancel: '取消',
    retry: '重试',
    compare: '用 Touch ID 或登录密码允许',
    completing: '正在完成连接…',
    connecting: '正在连接…',
    confirmFailed: '已经连上，但还没能读取 Mac 上的状态。',
    denied: 'Mac 上取消了连接。',
    expired: 'Mac 上没有确认，请重新开始。',
    offlineField: '离线连接码',
    offlineSubmit: '使用离线连接码',
    unsupported: '此浏览器无法在当前地址安全地保存设备密钥。请使用最新版 Chrome、Edge、Firefox 或 Safari，或使用 Mac 上的 Latch。',
    mismatch: '这台设备的密钥和 Mac 读到的不一致，已停止连接。',
    legacyTitle: '这台设备要在 Mac 上重新确认',
    legacyBody: '连接方式已更新',
    legacySubmit: '重新确认',
    oldHost: '这台 Mac 上的 Latch 版本太旧，请重新启动它。',
  },
  {
    title: 'Connect to Latch',
    local: 'Allow once on the Mac, then open it directly',
    desktopTitle: 'Latch',
    desktopFirst: 'Opening Latch on this Mac for the first time.',
    desktopAgain: 'Continue with Touch ID',
    desktopSubmit: 'Continue',
    offline: 'Connect with an offline code',
    unavailable: (reason: string) =>
      `This computer cannot confirm right now: ${reason || 'unknown reason'}. Connect with an offline code using the steps below.`,
    offlineSteps: () => [
      { text: 'Stop Latch', command: `${localLatchCommand()} stop` },
      { text: 'Make an offline code', command: `${localLatchCommand()} device enroll --offline` },
      LATCH_COMMAND === 'latch' ? { text: 'Open Latch again' } : { text: 'Start Latch again', command: DESKTOP_COMMAND },
      { text: 'Paste the offline code below; it works for 15 minutes' },
    ],
    offlineToggle: 'Have an offline code?',
    unavailableRemote: (reason: string) =>
      `Latch cannot confirm right now: ${reason || 'unknown reason'}. You can connect once it can confirm again.`,
    invitationRequired:
      'This device is not connected to Latch yet. Open this page from the link sent by the person who runs Latch to connect.',
    browserNotConnected:
      'This browser is not connected to Latch yet. In Latch on the Mac, click “Open in browser”, or run this in Terminal:',
    browserLinkCommand: `${LATCH_COMMAND} device invite --loopback`,
    name: 'Device name',
    namePlaceholder: 'e.g. My phone',
    connectBrowser: 'Connect this browser',
    linkCanManage: 'This link can also manage this Mac',
    declineManage: 'Don’t',
    manageDeclined: 'This browser will not manage this Mac',
    undoDecline: 'Allow it',
    waiting: 'Confirm on the Mac',
    cancel: 'Cancel',
    retry: 'Retry',
    compare: 'Allow with Touch ID or login password',
    completing: 'Finishing connection…',
    connecting: 'Connecting…',
    confirmFailed: 'Connected, but the Mac’s state could not be read yet.',
    denied: 'The connection was cancelled on the Mac.',
    expired: 'Nobody confirmed on the Mac. Start again.',
    offlineField: 'Offline code',
    offlineSubmit: 'Use offline code',
    unsupported:
      'This browser cannot safely save a device key at this address. Use the latest Chrome, Edge, Firefox or Safari, or Latch on the Mac.',
    mismatch: 'This device’s key does not match what the Mac read. Connection stopped.',
    legacyTitle: 'Confirm this device again on the Mac',
    legacyBody: 'The way devices connect has changed',
    legacySubmit: 'Confirm again',
    oldHost: 'Latch on this Mac is out of date. Restart it.',
  },
)

/**
 * 连接详情, folded on the connecting device and in the Mac's pairing panel. The system sheet shows only the name a device
 * gave itself, so the code is the way left to tell this device from another holding the same link.
 */
export const CONNECTION_DETAILS_COPY = defineCopy(
  {
    title: '连接详情',
    name: '名称',
    code: '校验码',
    /** On the connecting device. */
    compareOnMac: '和 Mac 上 Latch 的 设置 › 设备 里的校验码相同，才是这台设备。',
    /** In the Mac's panel. */
    compareOnDevice: '和那台设备页面上的校验码相同，才是它。',
    sheet: '系统窗口写的是',
    granted: '可以',
    data: '能看到',
    dataText: { all: '全部，含私有内容', files: '会话与项目的文件', work: '会话' },
  },
  {
    title: 'Connection details',
    name: 'Name',
    code: 'Check code',
    compareOnMac: 'It is this device only if the code matches the one in Settings › Devices in Latch on the Mac.',
    compareOnDevice: 'It is that device only if the code matches the one on its page.',
    sheet: 'The system window says',
    granted: 'Can',
    data: 'Can see',
    dataText: { all: 'Everything, including private content', files: 'Session and project files', work: 'Sessions' },
  },
)

/** What a device may do once connected, in the words of a person deciding about it. */
export const GRANTED_TEXT = defineCopy<Record<DeviceScope, string>>(
  {
    view: '查看会话',
    run: '开始和继续会话',
    'approve:standard': '批准普通操作',
    'approve:elevated': '批准高风险操作',
    admin: '管理这台 Mac（模型服务、插件、项目和设备）',
    secrets: '设置密钥',
  },
  {
    view: 'View sessions',
    run: 'Start and continue sessions',
    'approve:standard': 'Approve standard actions',
    'approve:elevated': 'Approve high-risk actions',
    admin: 'Manage this Mac (model services, plugins, projects and devices)',
    secrets: 'Set keys',
  },
)

/** The Mac's list of devices asking to connect. */
export const WAITING_DEVICES_COPY = defineCopy(
  {
    asking: '想连接这台 Mac',
    approved: '已允许，等它完成连接…',
    confirm: '在系统窗口中确认',
    canManage: '它还可以管理这台 Mac',
  },
  {
    asking: 'Wants to connect to this Mac',
    approved: 'Allowed, waiting for it to finish connecting…',
    confirm: 'Confirm in the system window',
    canManage: 'It can also manage this Mac',
  },
)

const SETTINGS_HIDDEN_COPY = defineCopy(
  {
    adminHidden: (computer: string) => `其他设置在 ${computer} 上的 Latch 里`,
    presenceUnavailable: (message: string) => `这台 Mac 暂时不能确认：${message}`,
    presenceUnavailableBare: '这台 Mac 暂时不能确认，需要它确认的操作都不能进行。',
  } as const,
  {
    adminHidden: (computer: string) => `Other settings are in Latch on ${computer}`,
    presenceUnavailable: (message: string) => `This Mac cannot confirm right now: ${message}`,
    presenceUnavailableBare: 'This Mac cannot confirm right now, so nothing that needs its confirmation can go ahead.',
  },
)

/** Under the settings sections of a device that cannot change them: why the others are not listed, and where they are. */
export const SETTINGS_ADMIN_HIDDEN = (computer = computerName()) => SETTINGS_HIDDEN_COPY.adminHidden(computer)

/** This Mac cannot confirm anything now, in the Host's words when it gave some. */
export const presenceUnavailableText = (message: string | undefined) =>
  message ? SETTINGS_HIDDEN_COPY.presenceUnavailable(message) : SETTINGS_HIDDEN_COPY.presenceUnavailableBare

/** 设置 › 设备: the devices that use this Mac. It names no address, relay or scope; a waiting device's code is folded. */
export const DEVICES_COPY = defineCopy(
  {
    shelf: '设备',
    /** The list's heading on the Latch app on this Mac. */
    listTitle: '连到这台 Mac 的设备',
    /** The Latch app on this Mac is not in its own list, so a fresh one has none. */
    empty: '还没有别的设备连接这台 Mac。',
    /** Any other device, in place of 「连接新设备」: where new devices are connected. */
    pairElsewhere: (computer = computerName()) => `在 ${computer} 上的 Latch 里连接`,
    /** 「连接新设备」: only the ways that work in this build. */
    connectTitle: '连接新设备',
    thisBrowser: '这台 Mac 的浏览器',
    /** A browser connected this way has `dataScope: 'files'`. */
    thisBrowserNote: '能看项目文件',
    /** Only while the Host reports an HTTPS entry; the link goes to the clipboard through the Latch app, never to the page. */
    otherComputer: '其他电脑',
    otherComputerNote: '链接只复制到剪贴板',
    copyLink: '复制链接',
    /** After 复制链接: the page holds nothing to copy again, so a second press makes a new link. */
    linkCopied: '已复制：10 分钟内有效，只能用一次',
    phone: '连接手机',
    phoneNote: 'iPhone App 还没有可安装的版本',
    /** The QR sheet stays reachable for an iPhone app built from source. */
    phoneQr: '显示二维码',
    name: '名称',
    nameLabel: '设备名称',
    unnamed: '未命名设备',
    online: '在线',
    lastSeen: '上次在线',
    state: '状态',
    /** `native.input` and `status` a person can act on; a healthy device says nothing about them. */
    verificationRequired: '只能查看，去手机上验证',
    review: '只能查看，需要你恢复',
    reviewNote: { label: '连接它的设备已移除', detail: '恢复后可以继续运行和允许操作。' } satisfies Brief,
    restore: '恢复使用',
    legacy: '要在这台设备上重新确认',
    manage: '可以管理这台 Mac',
    /** On another device the switch names the computer it manages. */
    manageOf: (local: boolean, computer = computerName()) => (local ? '可以管理这台 Mac' : `可以管理 ${computer}`),
    manageNote: {
      label: '能改设置，密钥除外',
      detail: '修改模型、Harness、插件、项目和设备。密钥和连接新地址仍只能在 Mac 上操作。',
    } satisfies Brief,
    /** `dataScope: 'files'`: the files and changes of the sessions' project folders. */
    files: '可以看项目文件',
    filesNote: {
      label: '文件、改动与 @ 文件',
      detail: '能看项目里的文件和每个会话的改动，能在消息里 @ 文件；能开始会话的设备还能撤销、重做或丢弃某一轮的改动。',
    } satisfies Brief,
    /** `dataScope: 'all'`: also what is outside the project folders. */
    private: '也能看私有内容',
    privateNote: {
      label: '我的 Agent、终端与接入的会话',
      detail: '能看我的 Agent 和它们的记忆，能打开终端，能接入其他 CLI 的已有会话。',
    } satisfies Brief,
    /** A switch only the Latch app on that computer turns on. */
    raiseOnMac: (computer = computerName()) => `在 ${computer} 上开启`,
    remove: '移除',
    rename: '重命名',
    removeTitle: (name: string) => `移除「${name}」？`,
    removePhone: '它会立即断开，之后要重新扫码才能连接。',
    removeBrowser: '它会立即断开，之后要重新发链接才能连接。',
    removeDesktop: '它会立即断开，之后要在那台电脑的 Latch 里重新确认才能连接。',
    removeSelf: '这台设备会立即断开，之后要重新发链接才能连接。',
    /** Added when other devices were invited by this one. */
    removeCascade: '由它连接的设备会降为只能查看，需要你恢复。',
    removed: (name: string) => `已移除「${name}」`,
    about: '关于连接',
    /** 「关于连接」: what the rows above do not say. Without an HTTPS entry, guide to 设置 › 电脑 over SSH. */
    aboutOtherComputerMissing: {
      label: '其他电脑：未开链接入口，可在「设置 › 电脑」经 SSH 连接',
      detail:
        '「复制链接」需要先为这台 Mac 开启跨电脑加密链接入口（当前安装包默认未开启）；日常可在「设置 › 电脑」经 SSH 直接连接其他电脑，或展开「这台 Mac › 经 SSH 被连」查看本机地址。',
    } satisfies Brief,
    aboutPhone: { label: '首次连接时，两台设备需要能互访，也可使用数据线热点。连接端到端加密。' } satisfies Brief,
    savedRelay: '已保存的中继',
    savedDirectory: '已保存的地址目录',
    browser: '在浏览器中打开',
    browserOpened: '已在浏览器中打开。在那里点「连接这个浏览器」后，这台 Mac 会请你确认。',
  },
  {
    shelf: 'Devices',
    listTitle: 'Devices connected to this Mac',
    empty: 'No other device is connected to this Mac yet.',
    pairElsewhere: (computer = computerName()) => `Connect in Latch on ${computer}`,
    connectTitle: 'Connect a new device',
    thisBrowser: 'A browser on this Mac',
    thisBrowserNote: 'Can see project files',
    otherComputer: 'Another computer',
    otherComputerNote: 'The link is only copied to the clipboard',
    copyLink: 'Copy link',
    linkCopied: 'Copied: works once, for 10 minutes',
    phone: 'Connect a phone',
    phoneNote: 'The iPhone app has no installable version yet',
    phoneQr: 'Show QR code',
    name: 'Name',
    nameLabel: 'Device name',
    unnamed: 'Unnamed device',
    online: 'Online',
    lastSeen: 'Last online',
    state: 'Status',
    verificationRequired: 'View only, verify on the phone',
    review: 'View only, waiting for you to restore it',
    reviewNote: {
      label: 'The device that connected it was removed',
      detail: 'Once restored, it can run sessions and allow actions again.',
    },
    restore: 'Restore',
    legacy: 'Confirm again on this device',
    manage: 'Can manage this Mac',
    manageOf: (local: boolean, computer = computerName()) => (local ? 'Can manage this Mac' : `Can manage ${computer}`),
    manageNote: {
      label: 'Can change settings, except keys',
      detail:
        'Changes models, Harnesses, plugins, projects and devices. Keys and connecting to new addresses still happen only on the Mac.',
    },
    files: 'Can see project files',
    filesNote: {
      label: 'Files, changes and file mentions',
      detail:
        'This device can read project files and session changes, and mention files in messages. If it can start sessions, it can also undo, redo or discard changes from a turn.',
    },
    private: 'Also see private content',
    privateNote: {
      label: 'My Agents, terminal and imported sessions',
      detail: 'This device can view My Agents and their memories, open the terminal and import existing CLI sessions.',
    },
    raiseOnMac: (computer = computerName()) => `Turn on from ${computer}`,
    remove: 'Remove',
    rename: 'Rename',
    removeTitle: (name: string) => `Remove “${name}”?`,
    removePhone: 'It disconnects right away. To connect it again, scan the code again.',
    removeBrowser: 'It disconnects right away. To connect it again, send a new link.',
    removeDesktop: 'It disconnects right away. To connect it again, confirm again in Latch on that computer.',
    removeSelf: 'This device disconnects right away. To connect it again, send a new link.',
    removeCascade: 'Devices it connected become view only until you restore them.',
    removed: (name: string) => `Removed “${name}”`,
    about: 'About connections',
    aboutOtherComputerMissing: {
      label: 'Other computers: connect over SSH in Settings › Computers',
      detail:
        'Copy link requires an encrypted link entry on this Mac, which today’s app package does not open by default. Use Settings › Computers to connect over SSH, or check SSH access under This Mac.',
    },
    aboutPhone: { label: 'Pair over a reachable local network or a wired Personal Hotspot. Connections are end-to-end encrypted.' },
    savedRelay: 'Saved relays',
    savedDirectory: 'Saved address directory',
    browser: 'Open in browser',
    browserOpened: 'Opened in the browser. After you click “Connect this browser” there, this Mac asks you to confirm.',
  },
)

/** The pairing sheet, one state per sentence. */
export const NATIVE_LINK_COPY = defineCopy(
  {
    title: '连接手机',
    enable: '连接手机',
    scan: '用 iPhone 或 iPad 上的 Latch 扫码',
    /** The computer is named by the system the Latch app runs on: 「这台 Mac」, or 「这台电脑」 elsewhere. */
    sameWifi: () => `手机连上能访问${beforeHan(hereComputer())}的 Wi‑Fi`,
    /** The QR's address is the iPhone's Personal Hotspot over USB. */
    byCable: () => `用数据线连接${hereComputer()}，并打开设备上的个人热点`,
    /** The known cost of trusting a device once, said where that trust is given. */
    drivesAgents: () => `连接后，拿着这台解锁手机的人可以操作${beforeHan(hereComputer())}上的 Agent，直到你移除它。`,
    qrAlt: '原生客户端配对二维码',
    qrFailed: '二维码生成失败，请关闭后重新打开。',
    connecting: '正在连接…',
    /** Neutral on purpose: the snapshot does not say whether this Mac has Touch ID or takes the login password. */
    confirming: '在系统窗口中确认',
    /** A phone has claimed the QR and has not said its name yet. */
    someDevice: '一台设备',
    contended: '有两台设备扫了同一个二维码，已全部取消。请重新扫码。',
    cancelled: '已取消。可以重新扫码。',
    timedOut: '没有确认，已取消。可以重新扫码。',
    offNetwork: '这次扫码未通过网络检查。可用数据线连接并打开个人热点后重试。',
    noNetwork: () => `${beforeHan(hereComputer())}暂时没有可用于配对的网络。`,
    networkHelp: () => `让${onMac() ? ' Mac ' : '这台电脑'}接入手机能访问的网络，或用数据线连接并打开手机或平板的个人热点。`,
    connectedBefore: '已连接「',
    closingQuote: '」',
    done: '好',
    retry: '重试',
  },
  {
    title: 'Connect a phone',
    enable: 'Connect a phone',
    scan: 'Scan with Latch on your iPhone or iPad',
    sameWifi: () => `Your phone must be able to reach ${hereComputer()} over the local network`,
    byCable: () => `Connect to ${hereComputer()} by cable and turn on Personal Hotspot on the device`,
    drivesAgents: () =>
      `Once connected, whoever holds this unlocked phone can operate the Agents on ${hereComputer()} until you remove it.`,
    qrAlt: 'QR code for pairing Latch on iPhone or iPad',
    qrFailed: 'Could not make the QR code. Close this and open it again.',
    connecting: 'Connecting…',
    confirming: 'Confirm in the system window',
    someDevice: 'A device',
    contended: 'Two devices scanned the same QR code, so both were cancelled. Scan again.',
    cancelled: 'Cancelled. You can scan again.',
    timedOut: 'Not confirmed, so it was cancelled. You can scan again.',
    offNetwork: 'This scan did not pass the network check. Connect by cable, turn on Personal Hotspot, then try again.',
    noNetwork: () => `${thisComputer()} doesn’t currently have a network it can use for pairing.`,
    networkHelp: () =>
      `Connect ${onMac() ? 'the Mac' : 'this computer'} to a local network your device can reach, or connect by cable and turn on Personal Hotspot on your iPhone or iPad.`,
    connectedBefore: 'Connected “',
    closingQuote: '”',
    done: 'OK',
    retry: 'Retry',
  },
)

/** Developing the running copy of Latch can affect this workspace when it is built or restarted. */
export const CODE_ROOT_COPY = defineCopy(
  {
    badge: 'Latch 程序目录',
    notice: '正在开发当前运行的 Latch，构建或重启可能影响当前使用。',
    startDir: 'Latch 启动时的文件夹',
  },
  {
    badge: 'Latch program folder',
    notice: 'You are developing the running copy of Latch. Building or restarting it may affect your current work.',
    startDir: 'Folder Latch started in',
  },
)

/** File chips in replies: copying a path, and the desktop app's menu of what is allowed for that file. */
export const FILE_COPY = defineCopy(
  {
    copy: '复制路径',
    copied: '已复制',
    copiedPath: '已复制路径',
    copyFailed: '复制不可用，请手动选择',
    image: '图片',
    quickLook: '快速查看',
    open: '用默认应用打开',
    checking: '正在检查…',
    busy: '上一个操作还没有完成，请稍后再试。',
    /** Phones, other computers and the browser: where the file can be previewed and opened. */
    elsewhere: (computer?: string) =>
      computer === undefined || computerName(computer, '') === ''
        ? '在 Latch 桌面端里可以快速查看和打开。'
        : `在 ${computerName(computer)} 上的 Latch 里可以快速查看和打开。`,
    /** A desktop shell from before file actions. */
    shellOutdated: '重新启动 Latch 后，可以在这里快速查看和打开。',
  },
  {
    copy: 'Copy path',
    copied: 'Copied',
    copiedPath: 'Path copied',
    copyFailed: 'Copy is unavailable; select it by hand',
    image: 'Image',
    quickLook: 'Quick Look',
    open: 'Open with default app',
    checking: 'Checking…',
    busy: 'The last action has not finished. Try again shortly.',
    elsewhere: (computer?: string) =>
      computer === undefined || computerName(computer, '') === ''
        ? 'Quick Look and open it in the Latch desktop app.'
        : `Quick Look and open it in Latch on ${computerName(computer)}.`,
    shellOutdated: 'Restart Latch to Quick Look and open files here.',
  },
)

/**
 * How a note at the foot of a file menu is marked: `lock` for what Latch refuses on purpose (the only place the lock
 * appears), `info` for where or how something can be done, `alert` for something that went wrong.
 */
export type FileNoteTone = 'lock' | 'info' | 'alert'
export interface FileNote {
  /** A few words, always in view. */
  text: string
  tone: FileNoteTone
  /** Why, and the way left to the reader, behind ⓘ. */
  detail?: string
}
interface FileNoteContext {
  /** The file's name, for reasons that depend on its type. */
  name?: string
  /** `latchShell.platform`: where the reader can go to find the file. */
  platform?: string
}

const extensionOf = (name: string | undefined) => {
  const dot = name?.lastIndexOf('.') ?? -1
  return name && dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}
const WEB_TYPES = new Set(['html', 'htm', 'xhtml', 'svg', 'webarchive'])
const MACRO_TYPES = new Set(['doc', 'xls', 'ppt', 'docm', 'xlsm', 'pptm', 'potm', 'ppsm', 'rtf'])

/** Which of the type refusals a file's name gets. */
const typeKind = (name: string | undefined): 'web' | 'macro' | 'other' => {
  const ext = extensionOf(name)
  return WEB_TYPES.has(ext) ? 'web' : MACRO_TYPES.has(ext) ? 'macro' : 'other'
}

const FILE_TYPE_COPY = defineCopy(
  {
    reveal: (platform: string | undefined) =>
      platform === 'darwin' ? '在访达中显示' : platform === 'win32' ? '在资源管理器中显示' : '在文件管理器中显示',
    web: (reveal: string) => `网页和 SVG 用浏览器打开时可以联网；可以${reveal}后自己打开。`,
    macro: (reveal: string) => `这种 Office 文件可以带宏或嵌入的对象；可以${reveal}后自己打开。`,
    other: (reveal: string) => `Latch 只直接打开常见的文档、图片和音视频，不打开程序、脚本或没有扩展名的文件；可以${reveal}后自己决定。`,
  },
  {
    reveal: (platform: string | undefined) =>
      platform === 'darwin' ? 'show it in Finder' : platform === 'win32' ? 'show it in File Explorer' : 'show it in your file manager',
    web: (reveal: string) =>
      `Web pages and SVG files can access the network when opened in a browser. You can ${reveal} and open it yourself.`,
    macro: (reveal: string) => `This Office file type can contain macros or embedded objects. You can ${reveal} and open it yourself.`,
    other: (reveal: string) =>
      `Latch opens common documents, images, and media. It leaves programs, scripts, and files without an extension for you to inspect. You can ${reveal} to decide what to do.`,
  },
)

/** Why Latch does not open a type, with the way left to the reader. */
function typeRefusal({ name, platform }: FileNoteContext): string {
  return FILE_TYPE_COPY[typeKind(name)](FILE_TYPE_COPY.reveal(platform))
}

/** The note for each code the Host or the shell gave; anything else is a plain failure. */
type FileNoteWords = Omit<FileNote, 'tone'>
const FILE_NOTES = defineCopy<Record<string, (context: FileNoteContext) => FileNoteWords>>(
  {
    'file-outside-folders': ({ platform }) => ({
      text: '不在会话的文件夹里',
      detail: `Latch 不替你打开它。${platform === 'darwin' ? '复制路径后，可以在访达中按 ⇧⌘G 前往。' : '复制路径后，可以在文件管理器中前往。'}`,
    }),
    'file-folder-removed': () => ({
      text: '文件夹已不在项目里',
      detail: 'Latch 不再替你打开这个会话文件夹中的文件。',
    }),
    'file-protected': () => ({ text: '这是 Latch 的私有数据。' }),
    'file-secret': () => ({ text: '这个文件可能含密钥，不提供快速查看和打开。' }),
    'file-type-refused': context => ({ text: 'Latch 不直接打开', detail: typeRefusal(context) }),
    'file-preview-unverified': () => ({
      text: '暂不快速查看这种文件',
      detail: '还没有确认系统的预览不会加载文件里引用的网络资源。',
    }),
    'file-content-mismatch': () => ({ text: '文件内容与扩展名不符，Latch 不直接打开它。' }),
    'file-not-text': () => ({ text: '这不是文本文件，不用编辑器打开。' }),
    'no-editor': () => ({ text: '这台 Mac 上没有找到支持的编辑器。' }),
    'gesture-required': () => ({ text: '请在页面上点按后再试。' }),
    'file-scope': () => ({ text: '这台设备不能打开会话文件夹中的文件。' }),
    'local-only': () => ({ text: NOTICE_COPY.localOnly }),
    'file-folder': ({ platform }) => ({ text: `这是文件夹；Latch 只${FILE_TYPE_COPY.reveal(platform)}项目的文件夹。` }),
    'file-not-regular': () => ({ text: '这不是普通文件。' }),
    'file-unreadable': () => ({ text: 'Latch 没有读取这个文件的权限。' }),
    unsupported: () => ({ text: '这台 Mac 上还不能这样打开文件。' }),
    'host-outdated': () => ({ text: '重新启动 Latch 后可以在这里打开文件。' }),
    'file-missing': () => ({ text: '找不到这个文件。' }),
    'file-invalid': () => ({ text: '这不是有效的文件路径。' }),
    'file-changed': () => ({ text: '文件刚刚发生了变化，请重试。' }),
    'file-handle-expired': () => ({ text: '文件已不可用，请重新打开。' }),
    'file-image-dimensions': () => ({ text: '无法确认图片尺寸，已停止解码。可以下载文件后查看。' }),
    'file-handle-foreign': () => ({ text: '文件已不可用，请重新打开。' }),
    'open-failed': () => ({ text: '没有找到能打开这个文件的应用。' }),
    'task-not-found': () => ({ text: '找不到这个会话。' }),
    'audit-unavailable': () => ({ text: '没有写入记录，操作没有执行。' }),
    'rate-limited': () => ({ text: '操作太频繁，请稍后再试。' }),
    busy: () => ({ text: FILE_COPY.busy }),
    fallback: () => ({ text: '没有完成，请重试。' }),
  },
  {
    'file-outside-folders': ({ platform }) => ({
      text: 'Not in the session’s folders',
      detail: `Latch does not open it for you. ${platform === 'darwin' ? 'Copy the path, then press ⇧⌘G in Finder to go there.' : 'Copy the path, then go there in your file manager.'}`,
    }),
    'file-folder-removed': () => ({
      text: 'The folder is no longer in the project',
      detail: 'Latch no longer opens files in this session folder for you.',
    }),
    'file-protected': () => ({ text: 'This is Latch’s private data.' }),
    'file-secret': () => ({ text: 'This file may contain keys, so Quick Look and Open are not offered.' }),
    'file-type-refused': context => ({ text: 'Latch doesn’t open this type', detail: typeRefusal(context) }),
    'file-preview-unverified': () => ({
      text: 'No Quick Look for this kind of file yet',
      detail: 'It is not yet confirmed that the system preview does not load network resources the file refers to.',
    }),
    'file-content-mismatch': () => ({ text: 'The file’s content does not match its extension, so Latch does not open it directly.' }),
    'file-not-text': () => ({ text: 'This is not a text file. Latch cannot open it in an editor.' }),
    'no-editor': () => ({ text: 'No supported editor was found on this Mac.' }),
    'gesture-required': () => ({ text: 'Try again after clicking on the page.' }),
    'file-scope': () => ({ text: 'This device cannot open files in the session’s folders.' }),
    'local-only': () => ({ text: NOTICE_COPY.localOnly }),
    'file-folder': ({ platform }) => ({
      text: `This is a folder; Latch only ${platform === 'darwin' ? 'shows project folders in Finder' : platform === 'win32' ? 'shows project folders in File Explorer' : 'shows project folders in your file manager'}.`,
    }),
    'file-not-regular': () => ({ text: 'This is not a regular file.' }),
    'file-unreadable': () => ({ text: 'Latch has no permission to read this file.' }),
    unsupported: () => ({ text: 'Files cannot be opened this way on this Mac yet.' }),
    'host-outdated': () => ({ text: 'Restart Latch to open files here.' }),
    'file-missing': () => ({ text: 'This file cannot be found.' }),
    'file-invalid': () => ({ text: 'This is not a valid file path.' }),
    'file-changed': () => ({ text: 'The file just changed. Try again.' }),
    'file-handle-expired': () => ({ text: 'The file is no longer available. Open it again.' }),
    'file-image-dimensions': () => ({ text: 'Could not confirm the image size, so decoding stopped. Download the file to view it.' }),
    'file-handle-foreign': () => ({ text: 'The file is no longer available. Open it again.' }),
    'open-failed': () => ({ text: 'No app was found to open this file.' }),
    'task-not-found': () => ({ text: 'This session cannot be found.' }),
    'audit-unavailable': () => ({ text: 'No record could be written, so nothing was done.' }),
    'rate-limited': () => ({ text: 'Too many actions. Try again shortly.' }),
    busy: () => ({ text: FILE_COPY.busy }),
    fallback: () => ({ text: 'Not done. Try again.' }),
  },
)

const FILE_NOTE_TONES: Record<string, FileNoteTone> = {
  'file-outside-folders': 'lock',
  'file-folder-removed': 'lock',
  'file-protected': 'lock',
  'file-secret': 'lock',
  'file-type-refused': 'lock',
  'file-preview-unverified': 'lock',
  'file-content-mismatch': 'lock',
  'file-not-text': 'lock',
  'no-editor': 'info',
  'gesture-required': 'info',
  'file-scope': 'lock',
  'local-only': 'lock',
  'file-folder': 'info',
  'file-not-regular': 'info',
  'file-unreadable': 'info',
  unsupported: 'info',
  'host-outdated': 'info',
  'file-missing': 'alert',
  'file-invalid': 'alert',
  'file-changed': 'alert',
  'file-handle-expired': 'alert',
  'file-image-dimensions': 'alert',
  'file-handle-foreign': 'alert',
  'open-failed': 'alert',
  'task-not-found': 'alert',
  'audit-unavailable': 'alert',
  'rate-limited': 'alert',
  busy: 'alert',
}

/** A file refusal uses the safe interpretation of its code. */
export function fileNote(code: string, context: FileNoteContext = {}): FileNote {
  if (!Object.hasOwn(FILE_NOTE_TONES, code)) return { ...FILE_NOTES.fallback!(context), tone: 'alert' }
  return { ...FILE_NOTES[code]!(context), tone: FILE_NOTE_TONES[code]! }
}

const FILE_NOTE_JOIN = defineCopy({ join: (text: string, detail: string) => `${text}：${detail}` } as const, {
  join: (text: string, detail: string) => `${text}: ${detail}`,
})

/** The note a file menu shows for a code; the Host's words are never shown. */
/** The note as one sentence, where there is no ⓘ to hold its detail (a preview's error). */
export function fileRefusalText(code: string, context: FileNoteContext = {}): string {
  const { text, detail } = fileNote(code, context)
  return detail ? FILE_NOTE_JOIN.join(text, detail) : text
}

/**
 * Where a plugin's parts run and who receives them, for the plugin form. Plain facts rather than a warning: a page module
 * is delivered to every device that may view sessions and runs with that page's rights; nothing isolates it.
 */
export const PLUGIN_REACH_COPY = defineCopy(
  {
    title: '代码在哪里运行',
    confirmSsh: (computer: string) => `确认后将在 ${computer} 上立即生效，不会再弹出系统确认窗口。`,
    page: (computer?: string) => ({
      title: '界面面板',
      label: computer ? '加载该面板的设备，不隔离' : '每台能看会话的设备，不隔离',
      body: computer
        ? `连接 ${computer} 并加载面板的设备会运行它的代码，拥有该 Latch 页面的全部权限。桌面主窗口不运行其他电脑的面板代码。iPhone App 不运行它。`
        : `代码会发到每台能查看会话的设备，在那台设备的 Latch 页面里运行：${beforeHan(hereComputer())}上的 Latch，以及手机和其他电脑的浏览器。那个页面能做的事它都能做，没有隔离。iPhone App 不运行它。`,
    }),
    context: '这些界面中有面板声明了读取当前会话的上下文统计和跳转到对话回合。',
    host: (computer?: string) => {
      const where = computer ? ` ${computer} ` : beforeHan(hereComputer())
      return {
        title: '工具和后台代码',
        label: `在${where}上运行，不隔离`,
        body: `在${where}上运行，权限和 Latch 相同：可以读写你的文件、运行程序、访问网络，也可以注册界面面板，发到能查看会话的设备。`,
      }
    },
    text: (computer?: string) => {
      const where = computer ? ` ${computer} ` : beforeHan(hereComputer())
      return {
        title: '技能和静态面板',
        label: '只是文字，不运行代码',
        body: `只是文字，不运行代码。技能交给${where}上的 Latch 内置；静态面板每台能查看会话的设备都能看到。`,
      }
    },
    unread: {
      title: '没能读取这个插件的声明',
      body: '上面的内容可能不完整。',
      retry: '重试',
    },
  },
  {
    title: 'Where the code runs',
    confirmSsh: (computer: string) => `Confirming applies the change immediately on ${computer} without another system prompt.`,
    page: (computer?: string) => ({
      title: 'Interface panels',
      label: computer ? 'Devices that load this panel, without isolation' : 'Every device that can see sessions, not isolated',
      body: computer
        ? `Devices connected to ${computer} that load this panel run its code with all the permissions of that Latch page. The main desktop window does not run panel code from other computers. The iPhone app does not run it.`
        : `The code is sent to every device that can view sessions and runs in Latch’s page there: Latch on ${hereComputer()}, and browsers on phones and other computers. It can do anything that page can do; nothing isolates it. The iPhone app does not run it.`,
    }),
    context: 'Some panels request the current session’s context measurements and the ability to navigate to turns.',
    host: (computer?: string) => {
      const where = computer ?? hereComputer()
      return {
        title: 'Tools and background code',
        label: `Runs on ${where}, not isolated`,
        body: `Runs on ${where} with the same rights as Latch: it can read and write your files, run programs and reach the network, and it can also register interface panels that are sent to devices that can view sessions.`,
      }
    },
    text: (computer?: string) => {
      const where = computer ?? hereComputer()
      return {
        title: 'Skills and static panels',
        label: 'Only text, runs no code',
        body: `Only text, runs no code. Skills go to Latch’s built-in Harness on ${where}; static panels are visible on every device that can view sessions.`,
      }
    },
    unread: {
      title: 'Could not read this plugin’s declaration',
      body: 'What is shown above may be incomplete.',
      retry: 'Retry',
    },
  },
)

/**
 * Model services: where keys are typed and how an address becomes usable. Keys are typed only in the Latch app on this
 * Mac; a known service's HTTPS address and an address confirmed once take a key directly; any other address is confirmed
 * once (Touch ID or the login password), together with its key. Every restricted control says why and where to go.
 */
export const PROVIDER_COPY = defineCopy(
  {
    keyHeld: { label: '只存在这台 Mac 上', detail: '密钥不会发给浏览器或手机。' } satisfies Brief,
    /** Other devices: the key field becomes this line. */
    keyElsewhere: (computer = computerName()) => `在 ${computer} 上的 Latch 里填写`,
    /** Without Touch ID or a password to confirm with, for an address not confirmed yet: the key goes in with the address. */
    keyOffline: (id: string) =>
      `地址确认之前不能在这里填写密钥：停止 Latch 服务后运行 ${localLatchCommand()} provider set-key ${id}，密钥与地址一起确认。`,
    /** The add form on a device that cannot type keys, for a service that needs one. */
    keyAfterSave: (computer = computerName()) => `保存后在 ${computer} 上填写密钥`,
    /** A saved service at a known address without a key: it is not offered. */
    missingKey: '还没有密钥，Latch 不会使用它',
    missingKeyBadge: '缺密钥',
    missingKeyElsewhere: (name: string, computer = computerName()) => `在 ${computer} 上的 Latch 里填写密钥：设置 › 模型服务 › ${name}。`,
    /** The check is a model listing: a service without one is not a failed connection. */
    listingUnavailable: '这个服务不提供模型列表',
    /** 已连接 comes from a listing, and some services list their models without looking at the key. */
    connectedReason: '服务刚刚回答了模型列表请求。有些服务列出模型不需要密钥，所以这不证明密钥能用于对话。',
    checkNeedsAddress: '确认地址后才能检测',
    checkNeedsKey: '填写密钥后才能检测',
    /** The probe met a local or private address: not an error, it is confirmed with the save. The sentence is the probe's. */
    localAddress: (target: string) => `这是这台 Mac 或局域网上的地址。确认后 Latch 才会访问 ${target}。`,
    localNote: (target: string): Brief => ({ label: '这台 Mac 或局域网上的地址', detail: `确认后 Latch 才会访问 ${target}。` }),
    localNoteAtSave: (target: string): Brief => ({
      label: '这台 Mac 或局域网地址，保存时确认',
      detail: `确认后 Latch 才会访问 ${target}。`,
    }),
    allowAndFetch: '用 Touch ID 允许并获取模型',
    saveWithTouchID: '用 Touch ID 保存',
    confirmAddress: '用 Touch ID 确认地址',
    waitingTouchID: '等待 Touch ID…',
    save: '保存',
    unconfirmed: '地址还没确认，Latch 不会使用它',
    unconfirmedNote: { label: '确认后才会发出请求', detail: 'localhost 或局域网地址确认后，Latch 同时可以访问它。' } satisfies Brief,
    unconfirmedBadge: '未确认',
    unconfirmedRow: (computer = computerName()) => `需要在 ${computer} 上确认这个地址`,
    /** Other devices: where the address is confirmed. */
    confirmElsewhere: (name: string, computer = computerName()) => `需要在 ${computer} 上确认这个地址：设置 › 模型服务 › ${name}。`,
    /** A computer without Touch ID or a password to confirm with: the offline command. */
    confirmOffline: (id: string) =>
      `这台电脑不能用 Touch ID 或登录密码确认。停止 Latch 服务后运行 ${localLatchCommand()} provider confirm ${id}（或用 set-key 同时保存密钥），再启动 Latch。`,
    confirmOfflineNew: () =>
      `这台电脑不能用 Touch ID 或登录密码确认。先不填密钥保存，再停止 Latch 服务，运行 ${localLatchCommand()} provider confirm <服务 ID>。`,
    /** A Mac whose confirmation component needs fixing (rebuilt, signature lost): the given reason, with its fix. */
    presenceBroken: (message: string) => `这台 Mac 暂时不能确认：${message}`,
    savedUnconfirmed: (computer = computerName()) => `保存后在 ${computer} 上确认这个地址`,
    /** A confirmed address whose allowance was removed. */
    allowAgain: (target: string) => `用 Touch ID 允许访问 ${target}`,
    allowElsewhere: (computer = computerName()) => `需要在 ${computer} 上的 Latch 里允许这个地址。`,
    confirmedAddressesTitle: '已确认的地址',
    confirmedAddressesCaption: {
      label: '确认一次后才能使用',
      detail: '自定义和这台 Mac 上的模型服务，地址确认一次后才能使用。移除后，用它的服务随即停止。',
    } satisfies Brief,
    addressUse: (services: readonly string[], allowance?: string) =>
      [
        services.length ? `${services.map(escapeSecurityText).join('、')} 在用` : '没有服务在用',
        ...(allowance ? [`Latch 可以连接 ${allowance}`] : []),
      ].join(' · '),
    removeAddress: (services: readonly string[]) =>
      `${services.length ? `${services.map(name => `「${escapeSecurityText(name)}」`).join('、')}随即停止发送请求，正在运行的会话下一次请求会失败。` : ''}要再用这个地址，保存模型服务时重新确认。`,
    allowanceRow: 'Latch 可以连接这个地址',
    removeAllowance: '依赖这个地址的连接随即断开。要再用它，需要在这台 Mac 上重新确认。',
  },
  {
    keyHeld: { label: 'Stored only on this Mac', detail: 'Keys are never sent to browsers or phones.' },
    keyElsewhere: (computer = computerName()) => `Enter it in Latch on ${computer}`,
    keyOffline: (id: string) =>
      `A key cannot be entered here before the address is confirmed: stop the Latch service and run ${localLatchCommand()} provider set-key ${id}; the key is confirmed together with the address.`,
    keyAfterSave: (computer = computerName()) => `Enter the key on ${computer} after saving`,
    missingKey: 'No key yet, so Latch will not use it',
    missingKeyBadge: 'No key',
    missingKeyElsewhere: (name: string, computer = computerName()) =>
      `Enter the key in Latch on ${computer}: Settings › Model services › ${name}.`,
    listingUnavailable: 'This service does not list its models',
    connectedReason:
      'The service just answered a model list request. Some services list models without checking the key, so this does not prove the key works for chat.',
    checkNeedsAddress: 'Confirm the address to check',
    checkNeedsKey: 'Enter a key to check',
    localAddress: (target: string) =>
      `This is an address on this Mac or the local network. Latch reaches ${target} only after you confirm it.`,
    localNote: (target: string): Brief => ({
      label: 'Address on this Mac or the local network',
      detail: `Latch reaches ${target} only after you confirm it.`,
    }),
    localNoteAtSave: (target: string): Brief => ({
      label: 'Local address, confirmed when you save',
      detail: `Latch reaches ${target} only after you confirm it.`,
    }),
    allowAndFetch: 'Allow with Touch ID and fetch models',
    saveWithTouchID: 'Save with Touch ID',
    confirmAddress: 'Confirm address with Touch ID',
    waitingTouchID: 'Waiting for Touch ID…',
    save: 'Save',
    unconfirmed: 'Address not confirmed, so Latch will not use it',
    unconfirmedNote: {
      label: 'No requests until confirmed',
      detail: 'Once a localhost or local network address is confirmed, Latch can also reach it.',
    },
    unconfirmedBadge: 'Unconfirmed',
    unconfirmedRow: (computer = computerName()) => `Confirm this address on ${computer}`,
    confirmElsewhere: (name: string, computer = computerName()) =>
      `Confirm this address on ${computer}: Settings › Model services › ${name}.`,
    confirmOffline: (id: string) =>
      `This computer cannot confirm with Touch ID or a login password. Stop the Latch service, run ${localLatchCommand()} provider confirm ${id} (or set-key to save the key at the same time), then start Latch again.`,
    confirmOfflineNew: () =>
      `This computer cannot confirm with Touch ID or a login password. Save without a key first, then stop the Latch service and run ${localLatchCommand()} provider confirm <service ID>.`,
    presenceBroken: (message: string) => `This Mac cannot confirm right now: ${message}`,
    savedUnconfirmed: (computer = computerName()) => `Confirm this address on ${computer} after saving`,
    allowAgain: (target: string) => `Allow access to ${target} with Touch ID`,
    allowElsewhere: (computer = computerName()) => `This address has to be allowed in Latch on ${computer}.`,
    confirmedAddressesTitle: 'Confirmed addresses',
    confirmedAddressesCaption: {
      label: 'Usable after one confirmation',
      detail:
        'Custom model services and those on this Mac can be used once their address is confirmed. Remove it and the services using it stop at once.',
    },
    addressUse: (services: readonly string[], allowance?: string) =>
      [
        services.length ? `In use by ${formatList(services.map(escapeSecurityText))}` : 'No service uses it',
        ...(allowance ? [`Latch can connect to ${allowance}`] : []),
      ].join(' · '),
    removeAddress: (services: readonly string[]) =>
      `${services.length ? `${formatList(services.map(name => `“${escapeSecurityText(name)}”`))} stop sending requests at once, and running sessions fail on their next request. ` : ''}To use this address again, confirm it again when you save a model service.`,
    allowanceRow: 'Latch can connect to this address',
    removeAllowance: 'Connections that rely on this address end at once. To use it again, confirm it again on this Mac.',
  },
)

/** 设置 › 关于 and 设置 › Harness: who the code runs as. `on` is 「这台 Mac 上」 or 「 <name> 上」. */
export const RUNS_AS_YOU_COPY = defineCopy(
  {
    about: (on: string): Brief => ({ label: 'Harness 和插件以你的权限运行', detail: `它们在${on}运行，Latch 不隔离它们。` }),
    engines: (on: string): Brief => ({
      label: 'Harness 以你的权限运行',
      detail: `Harness 是${on}已安装的程序。Latch 不会替你安装它们，也不隔离它们。`,
    }),
    /** Beside the 开发版 mark, which says it only on hover: what a development run means for whoever reads it. */
    devMode: { label: '其他程序可以修改 Latch 的代码' } satisfies Brief,
  },
  {
    about: (on: string): Brief => ({
      label: 'Harnesses and plugins run with your permissions',
      detail: `They run ${on}; Latch does not isolate them.`,
    }),
    engines: (on: string): Brief => ({
      label: 'Harnesses run with your permissions',
      detail: `Harnesses are programs installed ${on}. Latch does not install them for you or isolate them.`,
    }),
    devMode: { label: 'Other programs can change Latch’s code' },
  },
)

/** Why a session no longer accepts input, as an error elsewhere (`describeFailure`). */
export const SESSION_STOP_TEXT = defineCopy(
  {
    'permission-drift': '这个会话报告的权限模式超出了预期，为了安全换个新会话继续',
    'agent-definition-changed': '这个 Harness 的设置变了，为了安全换个新会话继续',
    'project-config-changed': '项目里的 Harness 配置变了，为了安全换个新会话继续',
    'l3-confirmation-missing': '这个会话缺少启动记录，不能继续。换个新会话继续',
    'permission-unverified': '确认不了 Harness 的权限，这一轮没有发送',
    'harness-session-lost': '这个 Harness 已找不到原来的会话，换个新会话继续',
  },
  {
    'permission-drift': 'This session reported a wider permission mode than expected; to be safe, continue in a new session',
    'agent-definition-changed': 'This Harness’s settings changed; to be safe, continue in a new session',
    'project-config-changed': 'The project’s Harness configuration changed; to be safe, continue in a new session',
    'l3-confirmation-missing': 'This session has no start record and cannot continue. Continue in a new session',
    'permission-unverified': 'Could not confirm the Harness’s permissions, so this turn was not sent',
    'harness-session-lost': 'The Harness can no longer find this session. Start a new session to continue.',
  },
)
export const DOCUMENT_PREVIEW_ERRORS = defineCopy(
  {
    'document-too-complex': '这份演示文稿的内容过于复杂，暂时无法预览。可以下载或在电脑上打开。',
    'zip-refused': '文档压缩结构超出预览上限，可以下载或在电脑上打开。',
    fallback: '无法显示这个文档，请下载或在 Mac 上打开。',
  },
  {
    'document-too-complex': 'This presentation is too complex to preview for now. Download it or open it on a computer.',
    'zip-refused': 'The document’s compressed structure is beyond the preview limit. Download it or open it on a computer.',
    fallback: 'This document cannot be shown. Download it or open it on the Mac.',
  },
)
export type SessionStopCode = keyof typeof SESSION_STOP_TEXT
/** The same as the line above the input: a few words beside the shield, with 「在新会话中继续」 after them. */
export const SESSION_STOP_LABEL = defineCopy<Record<SessionStopCode, string>>(
  {
    'permission-drift': '权限模式超出了预期',
    'agent-definition-changed': 'Harness 的设置变了',
    'project-config-changed': '项目的 Harness 配置变了',
    'l3-confirmation-missing': '会话缺少启动记录',
    'permission-unverified': '没能确认权限，这一轮没发送',
    'harness-session-lost': 'Harness 找不到原来的会话了',
  },
  {
    'permission-drift': 'Permission mode diverged',
    'agent-definition-changed': 'Harness settings changed',
    'project-config-changed': 'Project’s Harness config changed',
    'l3-confirmation-missing': 'Session has no start record',
    'permission-unverified': 'Permissions not confirmed, turn not sent',
    'harness-session-lost': 'Harness lost the session',
  },
)
/** The same stop after a mode change, where no message was on its way. */
export const isSessionStopCode = (code: string): code is SessionStopCode => code in SESSION_STOP_TEXT
/** A mode that could not be read back this once: nothing went out, the session may read true on the next try. */
export const stopLocksInput = (code: SessionStopCode) => code !== 'permission-unverified'

/** Disabled controls: the hover reason, for a control the Mac alone can change. */
export const HOVER_REASONS = defineCopy(
  {
    onMac: (computer = computerName()) => `在 ${computer} 上的 Latch 里操作`,
    confirmOnMac: (computer = computerName()) => `在 ${computer} 上确认`,
    macOnly: '只能在这台 Mac 上改',
    openInLatch: '在 Latch 中打开',
    noView: '这台设备不能查看',
  },
  {
    onMac: (computer = computerName()) => `Do this in Latch on ${computer}`,
    confirmOnMac: (computer = computerName()) => `Confirm on ${computer}`,
    macOnly: 'Only changeable on this Mac',
    openInLatch: 'Open in Latch',
    noView: 'This device cannot view this',
  },
)

/** The composer's 权限 chip and its rows with the agent as subject. */
export const MODE_COPY = defineCopy(
  {
    launchSetting: {
      label: '启动设置 · 未独立读回',
      detail: '通过启动参数或私有配置应用；Agent 不独立报告该参数的有效值。',
    } satisfies Brief,
    menuTitle: '什么时候问你？',
    noFiles: '不读写文件',
    noFilesLine: '只回复文字',
    askFirst: '先问你',
    askFirstLine: '改文件或运行命令前问你',
    /** The built-in engine has no way to run a command, so its mode cannot speak of one. */
    askBeforeWritesLine: '读项目不问；写文件每次问你',
    /** Any Harness but Latch 内置: a fact about who decides, not a warning. */
    fullAccess: '外部 Harness',
    /** One that declares `approvals: 'none'`: by default edits or ordinary commands run unasked, though it may ask about others. */
    agentDecides: (agent: string) => `由 ${agent} 决定是否询问`,
    agentDecidesLine: (agent: string) => `${agent} 按自己的规则决定何时询问；Latch 不限制它`,
    /**
     * The timeline's first row, once per launch in a project: the 权限 chip and the heading must not read as a limit, so
     * the label itself says 不隔离; what it can do stays one press away.
     */
    firstStart: (agent: string): Brief => ({
      label: `Latch 不隔离 ${agent}`,
      detail: `${agent} 能读写这台 Mac 上的文件并运行命令。权限是 ${agent} 自己的设置。`,
    }),
    /** The same for a Harness that decides by itself whether to ask. */
    firstStartUnasked: (agent: string): Brief => ({
      label: `${agent} 不一定先询问，Latch 不隔离它`,
      detail: `${MODE_COPY.agentDecidesLine(agent)}。`,
    }),
    /** The same as the 权限 row says it: what that means for the person; who sets the limits stays one press away. */
    agentDecidesRow: '可能不问你就改文件或运行命令',
    agentDecidesNote: (agent: string): Brief => ({ label: `${agent} 自己决定`, detail: 'Latch 不限制它，也不隔离它。' }),
    unverifiable: '权限无法确认',
    unverifiableLine: '设为只读，但读不回来',
    /** A draft on a Harness whose modes nothing has reported yet: it starts in its own default, which is all there is to show. */
    afterStart: '默认',
    /** The same for a Harness whose lists can be read before a session: opening the menu reads them, modes included. */
    afterRead: '默认',
    reading: '正在读取…',
    modesReading: (agent: string): Brief => ({ label: `正在读取 ${agent} 的权限…` }),
    modesUnread: (agent: string): Brief => ({ label: `没有读到 ${agent} 的权限` }),
    /**
     * Under the rows of a running agent: whose setting it is, with the mark; that Latch checks only which row it picked
     * and does not isolate it stays one press away (no isolation may be implied).
     */
    agentOwnSetting: (agent: string): Brief => ({
      label: `${agent} 自己的设置`,
      detail: 'Latch 只核对它选的是哪一项，不核对它实际怎么做，也不隔离它。',
    }),
    /** The start takes the mode this Harness's own CLI is configured for (`HarnessCatalogue.cliStartMode`). */
    fromOwnSettings: (agent: string): Brief => ({
      label: `来自 ${agent} 的设置`,
      detail: '你亲手开的会话从它自己配置的默认档开始；读不到时从最严的询问档开始，无人值守的运行只用显式设置。',
    }),
    /** Latch's word for each tier of a harness's modes, which titles a row only where the harness has no name of its own. */
    tierTitles: { plan: '只看不改', ask: '先问你', rule: '按规则放行', model: '由模型判断', never: '不再询问' },
    /** A mode the Harness reports that Latch's profile of it does not know: counted as the widest. */
    unclassified: '未归类',
    /** What Latch hands the program for this mode (`ModeTier.sets`): the segment's hover, and first under the strip. */
    modeSets: (sets: string) => `Latch 设置 ${sets}`,
    /** A fork onto a Harness without the source's row: the row it takes instead, never a wider one unless there is none. */
    forkOtherRow: (was: string, agent: string, now: string, stricter: boolean) =>
      stricter ? `权限「${was}」→ 更严的「${now}」` : `权限「${was}」→ ${agent} 最严的「${now}」`,
    forkNoRow: (was: string, agent: string) => `权限「${was}」→ ${agent} 的默认项`,
    forkDrifted: (agent: string) => `来源权限被改过，用 ${agent} 的默认项`,
    forkFromChat: (agent: string) => `来源不读写文件，用 ${agent} 的默认项`,
  },
  {
    launchSetting: {
      label: 'Set at launch',
      detail: 'Applied through startup options or private configuration. The Agent does not report the effective value separately.',
    },
    menuTitle: 'When should it ask you?',
    noFiles: 'No file access',
    noFilesLine: 'Replies with text only',
    askFirst: 'Ask first',
    askFirstLine: 'Asks before changing files or running commands',
    askBeforeWritesLine: 'Reads the project freely; asks before every write',
    fullAccess: 'External Harness',
    agentDecides: (agent: string) => `${agent} decides whether to ask`,
    agentDecidesLine: (agent: string) => `${agent} decides by its own rules when to ask; Latch does not limit it`,
    firstStart: (agent: string): Brief => ({
      label: `Latch does not isolate ${agent}`,
      detail: `${agent} can read and write files on this Mac and run commands. Its permissions are ${agent}’s own settings.`,
    }),
    firstStartUnasked: (agent: string): Brief => ({
      label: `${agent} may not ask first; Latch does not isolate it`,
      detail: `${MODE_COPY.agentDecidesLine(agent)}.`,
    }),
    agentDecidesRow: 'May change files or run commands without asking you',
    agentDecidesNote: (agent: string): Brief => ({ label: `${agent} decides`, detail: 'Latch does not limit it or isolate it.' }),
    unverifiable: 'Permissions cannot be confirmed',
    unverifiableLine: 'Set to read only, but could not be read back',
    afterStart: 'Default',
    afterRead: 'Default',
    reading: 'Reading…',
    modesReading: (agent: string): Brief => ({ label: `Reading ${agent}’s permissions…` }),
    modesUnread: (agent: string): Brief => ({ label: `Could not read ${agent}’s permissions` }),
    agentOwnSetting: (agent: string): Brief => ({
      label: `${agent}’s own setting`,
      detail: 'Latch checks only which option it picked, not what it actually does, and does not isolate it.',
    }),
    fromOwnSettings: (agent: string): Brief => ({
      label: `From ${agent}’s settings`,
      detail:
        'A session you start by hand begins in the mode it is configured for; otherwise it asks at every step, and an unattended run takes only explicit settings.',
    }),
    tierTitles: { plan: 'Read only', ask: 'Ask first', rule: 'Allow by rules', model: 'Model decides', never: 'Never ask' },
    unclassified: 'Unclassified',
    modeSets: (sets: string) => `Latch sets ${sets}`,
    forkOtherRow: (was: string, agent: string, now: string, stricter: boolean) =>
      stricter ? `Permissions “${was}” → stricter “${now}”` : `Permissions “${was}” → ${agent}’s strictest “${now}”`,
    forkNoRow: (was: string, agent: string) => `Permissions “${was}” → ${agent}’s default`,
    forkDrifted: (agent: string) => `The source’s permissions were changed; using ${agent}’s default`,
    forkFromChat: (agent: string) => `The source had no file access; using ${agent}’s default`,
  },
)

/**
 * The model menu's one folded row for the saved services a Harness cannot use, and the reason on each when it opens. A
 * reason that names a key or an unconfirmed address points to where that is done; it never offers to do it here.
 */
export const MODEL_MENU_COPY = defineCopy(
  {
    unusable: (count: number) => `${count} 个服务用不了`,
    /** The Harness speaks a protocol the service does not: which ones each speaks. */
    wrongProtocol: (agent: string, speaks: readonly string[], service: string) =>
      `${agent} 只说 ${speaks.join('、')}，这个服务是 ${service}`,
    /** A Harness or service Latch does not forward between: no Harness chosen yet, or a plugin's own provider. */
    notRouted: (agent: string) => `转发 ${agent} 的请求尚未实现`,
    missingKey: '没有密钥 · 在设置 › 模型服务里添加',
    unconfirmed: (computer = computerName()) => `地址还没确认 · 在 ${computer} 上确认`,
  },
  {
    unusable: (count: number) => plural(count, { one: '{n} service unavailable', other: '{n} services unavailable' }),
    wrongProtocol: (agent: string, speaks: readonly string[], service: string) =>
      `${agent} speaks ${formatList(speaks)}. This service uses ${service}.`,
    notRouted: (agent: string) => `Routing ${agent}’s requests is not implemented yet`,
    missingKey: 'No key · add one in Settings › Model services',
    unconfirmed: (computer = computerName()) => `Address not confirmed · confirm on ${computer}`,
  },
)

/**
 * A call no person was asked about, as its row in the timeline says it: the harness's own model reviewing a request, or a
 * call that ran unasked while that model decides. Never words for a person's approval.
 */
export const JUDGED_COPY = defineCopy(
  {
    review: (agent: string) => `${agent} 的模型审阅`,
    approved: '放行',
    denied: '拦下',
    none: '没有判断',
    referred: '交给你',
    /** Latch 内置's model judged the row's own call: who decided in a few words, its reason behind ⓘ. */
    ownBrief: (outcome: 'approved' | 'denied' | 'none' | 'unasked' | 'referred', reason?: string): Brief => ({
      label: outcome === 'approved' ? '模型放行，不是你的批准' : outcome === 'referred' ? '模型交给你决定' : '模型没有判断，问了你',
      detail: reason ? `模型的理由：${reason}` : '模型的回答无法使用，这次调用照常问你。',
    }),
    /** In a folded turn's words. */
    reviewNote: (agent: string) => `这是 ${agent} 自己的模型代你做的判断，不是你的批准；它拦下的在这里不能改为允许。`,
    unasked: '没有问你',
    unaskedNote: (agent: string) => `${agent} 当时由它的模型代你决定，没有问你就运行了；Latch 不知道是它的规则还是模型放行的。`,
    /** The opened row's line: who decided in a few words, the note behind ⓘ. */
    reviewBrief: (agent: string): Brief => ({ label: '模型的判断，不是你的批准', detail: JUDGED_COPY.reviewNote(agent) }),
    unaskedBrief: (agent: string): Brief => ({ label: '由模型代你决定', detail: JUDGED_COPY.unaskedNote(agent) }),
    ruleBrief: (agent: string): Brief => ({ label: '要放行，换权限或改规则', detail: JUDGED_COPY.ruleNote(agent) }),
    /** The line under a call the Harness refused itself before it ran, with its own words for why. */
    blockedByModel: (agent: string, reason?: string) => `${agent} 的模型审阅${reason ? `：${reason}` : '拦下了这次调用'}`,
    blockedByRule: (agent: string, reason?: string) => `被 ${agent} 自己的规则或当前模式拦下${reason ? `：${reason}` : ''}`,
    ruleNote: (agent: string) =>
      `${agent} 按它自己的权限规则或当前模式拦下了这次调用，没有运行；模式拦下的，在「权限」换一档后可以放行，规则拦下的要改 ${agent} 自己的权限设置。`,
    /** In a folded turn's words. */
  },
  {
    review: (agent: string) => `${agent}’s model review`,
    approved: 'Let through',
    denied: 'Blocked',
    none: 'No judgment',
    referred: 'Left to you',
    ownBrief: (outcome: 'approved' | 'denied' | 'none' | 'unasked' | 'referred', reason?: string): Brief => ({
      label:
        outcome === 'approved'
          ? 'The model let it through, not your approval'
          : outcome === 'referred'
            ? 'The model left it to you'
            : 'The model did not judge; you were asked',
      detail: reason ? `The model’s reason: ${reason}` : 'The model’s answer could not be used, so you were asked as usual.',
    }),
    reviewNote: (agent: string) =>
      `This is ${agent}’s own model judging for you, not your approval; what it blocked cannot be changed to allowed here.`,
    unasked: 'Did not ask you',
    unaskedNote: (agent: string) =>
      `${agent}’s model decided for you then, and it ran without asking you; Latch does not know whether its rules or its model let it through.`,
    reviewBrief: (agent: string): Brief => ({ label: 'The model’s judgment, not your approval', detail: JUDGED_COPY.reviewNote(agent) }),
    unaskedBrief: (agent: string): Brief => ({ label: 'The model decided for you', detail: JUDGED_COPY.unaskedNote(agent) }),
    ruleBrief: (agent: string): Brief => ({ label: 'To allow it, change permissions or rules', detail: JUDGED_COPY.ruleNote(agent) }),
    blockedByModel: (agent: string, reason?: string) => `${agent}’s model review${reason ? `: ${reason}` : ' blocked this call'}`,
    blockedByRule: (agent: string, reason?: string) => `Blocked by ${agent}’s own rules or current mode${reason ? `: ${reason}` : ''}`,
    ruleNote: (agent: string) =>
      `${agent} blocked this call by its own permission rules or current mode, and it did not run. If the mode blocked it, choose another level in Permissions to allow it; if a rule blocked it, change ${agent}’s own permission settings.`,
  },
)

/** The drawer's one line when a session cannot go on as it is, and what it offers. */
export const RECOVERY_COPY = defineCopy(
  {
    folderMissing: (project: string) => `项目文件夹「${project}」找不到了`,
    continueInNew: '在新会话中继续',
    recoverText: '带文字记录重新开始',
    recoverHint: '保留当前对话。下次发送时会把文字记录带给原账号，不会自动重发。',
  },
  {
    folderMissing: (project: string) => `Project folder “${project}” cannot be found`,
    continueInNew: 'Continue in new session',
    recoverText: 'Start over with a text record',
    recoverHint:
      'Keep this conversation. Your next message will carry the text history to a new session on the same account. Nothing is resent automatically.',
  },
)

/**
 * 接入已有会话: the session brought in is private from the start, so only a device that may see private sessions lists,
 * previews or imports. A device without that sees the entry locked, with where it is opened.
 */
export const HISTORY_COPY = defineCopy(
  {
    entry: '接入已有会话',
    locked: (computer = computerName()) =>
      `接入的会话只对能看私有内容的设备可见。在 ${computer} 上的 Latch 里，为这台设备开启「也能看私有内容」后可用。`,
    busy: '这个会话正在别处使用',
    busyDetail: (from: string) => `先在那里退出（例如终端里的 ${from}），再回来接入。Latch 不会接管正在使用的会话。`,
  },
  {
    entry: 'Import a session',
    locked: (computer = computerName()) =>
      `Imported sessions are visible to devices that can read private content. In Latch on ${computer}, enable “Also see private content” for this device.`,
    busy: 'This session is in use elsewhere',
    busyDetail: (from: string) =>
      `Exit the session there, for example in ${from} in the terminal, and try again. Latch leaves active sessions alone.`,
  },
)

const FIXED = defineCopy<Record<string, string>>(
  {
    'file-too-large': '文件或图片超过这台设备的预览上限，请在 Mac 上查看。',
    'file-edit-elevated': '这个文件需要能批准高风险操作的设备',
    'file-code-root': 'Latch 程序目录里的文件不能在这里编辑',
    'file-mixed-eol': '混用换行符的文件不能在这里编辑',
    'file-edit-scope': '这台设备不能发起会话，不能编辑文件',
    'file-edit-data-scope': '这台设备不能编辑会话文件夹中的文件',
    unauthorized: '这台设备还没有连接到这台 Mac',
    'renewal-required': '这台设备需要重新连接',
    'legacy-reconfirm': '这台设备需要重新连接',
    'policy-changed': '设置刚被修改过，这次更改没有应用。请查看最新的设置后重试。',
    'presence-unavailable': '这台 Mac 暂时不能确认',
    'origin-unconfirmed': '这个模型服务的地址还没有确认，Latch 不会向它发送请求。请在 Mac 上的 Latch 里确认：设置 › 模型服务。',
    'origin-confirmation-required': '这个自定义模型服务地址尚未确认，请核对地址后重试。',
    'provider-target-required': '请更新并重新打开 Latch 后再修改模型服务的地址、协议或密钥。',
    'provider-target-changed': '模型服务的地址或协议已更改。请核对当前设置后重试。',
    'confirmation-not-found': '找不到该确认',
    'confirmation-pending': '还没有确认',
    'confirmation-mismatch': '确认内容与本次请求不一致，请重新确认',
    'confirmation-used': '该确认已使用',
    'confirmation-os-required': '这项操作要用 Touch ID 或登录密码确认，请重试。',
    'confirmation-signature-invalid': '没有执行：确认无效。',
    'confirmation-shell-unavailable': '请更新 Mac 上的 Latch 后再确认。',
    'device-changed': '这台设备的权限刚被改过，这次没有应用。请看过最新的设置后再试。',
    'scope-not-grantable': '这种连接方式不能有这项权限。',
    'tls-not-configured': '这台 Mac 还不能让其他电脑连接，所以不能生成链接。',
    'shell-managed': '这一步由 Mac 上的 Latch 自己完成，页面不能直接做。',
    'enrollment-denied': 'Mac 上取消了连接。',
    'enrollment-not-found': '找不到这个连接请求',
    'enrollment-pending': 'Mac 上尚未确认',
    'enrollment-completed': '这次连接已完成',
    'enrollment-expired': '连接请求已超时，请重新提交',
    'enrollment-cancelled': '连接已取消。',
    'invitation-required': '这台设备还没连接到 Latch。请在 Mac 上的 Latch 里连接它。',
    'invitation-invalid': '这个链接已失效或已用过，请重新获取。',
    'offline-code-invalid': '离线连接码无效或已过期',
    'approval-settled': '该审批已结束',
    'fingerprint-mismatch': '这台设备的密钥和 Mac 读到的不一致，已停止连接。',
    'work-computer-unavailable': '绑定的电脑上的这个 Agent 现在不可用：它可能已被删除、停用，或这里的绑定已经变了。请重新选择。',
    'work-computer-offline': '绑定的电脑现在连不上。等它恢复连接后再试，或在「设置 › 电脑」查看它的状态。',
    'work-computer-access': '这台 Mac 在那台电脑上缺少查看或运行权限，或不能查看全部数据。请在那台电脑的「设置 › 设备」里调整。',
    'work-computer-outdated': '那台电脑上的 Latch 版本较旧，不支持绑定到其他电脑。请先在那台电脑上更新。',
    'remote-receipt-removed': '那台电脑已删除这个任务的回执，请到那台电脑核对原会话。',
    'retry-expired': '已超过七天的重试期限，请到那台电脑核对这条发言。',
    'no-receipt': '那台电脑上还没有可以查看的回合。',
    'agent-mention-reference': '这条消息含有会话引用，请移除引用后再发送文字。',
    'conversation-reference-unavailable': '这条引用不可用，请重新选择可读取的会话。',
    'reference-bound': '引用已绑定到新会话，请在该会话的“已授权引用”中撤销。',
    'reference-revoked': '这条引用已撤销，请重新选择会话。',
    'reference-limit': '引用数量已达上限，请在“已授权引用”中撤销不再使用的引用。',
    'reference-empty': '来源会话还没有可引用的消息。',
    'post-invalid': '请检查发言长度，并移除隐藏控制字符后重试。',
    'thread-full': '这条待办的发言已达上限。',
    'source-changed': '待办或绑定的电脑已改变，请刷新待办。',
    'delivery-unknown': '未确认送达。请刷新状态，或重试这条发言。',
    'not-delivered': '那台电脑未接收这条发言。请检查目标 Agent 与设备权限。',
    'host-unavailable': '连不上 Latch，请确认它还在运行。',
    'credential-store-failed': '无法安全保存设备凭据，连接未完成。',
    'browser-open-unsupported': `此系统上不能从 Latch 应用直接打开浏览器，请运行 ${LATCH_COMMAND} device invite --loopback。`,
    'browser-open-failed': '无法在浏览器中打开 Latch，请重试。',
    'browser-access-denied': '当前会话不能更改这个项目的浏览器设置。请打开项目中未归档的会话。',
    'browser-input-scope': '请通过 HTTPS 连接，并使用有运行和全部数据权限的已配对设备。',
    'browser-input-unavailable': '这次填写已结束，请在电脑上重新发起。',
    'copy-link-unsupported': `此系统上不能从 Latch 应用复制链接，请运行 ${LATCH_COMMAND} device invite。`,
    'copy-link-failed': '无法复制链接，请重试。',
    'native-not-configured': '请先在 设置 › 设备 中设置手机的连接方式。',
    'native-config-changed': '手机连接配置已变化。请重新打开设置连接，再核对后保存。',
    'native-relay-duplicate': '每个中继节点只能添加一次。',
    'native-relay-limit': '最多添加四个自建中继。',
    'native-relay-pending': '先继续验证或放弃当前的中继添加。',
    'native-relay-owner': '请使用开始添加的设备继续验证。',
    'native-relay-request-missing': '没有找到这次添加，请检查已保存的中继。',
    'native-relay-cancelled': '这次中继添加已放弃。',
    'native-relay-egress': '当前的出站规则不允许连接这个中继。',
    'native-relay-unconfirmed': '还无法确认中继可用。请核对地址、证书和注册令牌，然后继续验证。',
    'native-relay-write-unknown': '中继配置的保存结果尚未确认，请继续原请求。',
    'native-relay-address': '这个中继的地址不符合连接簿格式，手机无法使用。请移除后用新的中继文件添加。',
    'native-relay-testing': '另一项中继测试正在进行，请稍后再试。',
    'native-managed': '这个地址由启动参数管理，需要停止 Latch 服务后修改参数。',
    'native-address-unavailable': '原来的局域网地址已不可用，请重新选择当前地址。',
    'native-listener-unavailable': '无法启用所选地址或端口，请核对网络后重试。',
    'native-not-ready': '手机连接服务正在准备，请稍后重试。',
    'native-verification-required': '请先在手机完成身份验证，再查看正文或操作。',
  },
  {
    'file-too-large': 'The file or image is over this device’s preview limit. View it on the Mac.',
    'file-edit-elevated': 'This file needs a device that can approve high-risk actions.',
    'file-code-root': 'Files in the Latch program directory cannot be edited here.',
    'file-mixed-eol': 'Files with mixed line endings cannot be edited here.',
    'file-edit-scope': 'This device cannot start sessions or edit files.',
    'file-edit-data-scope': 'This device cannot edit files in session folders.',
    unauthorized: 'This device is not connected to this Mac yet',
    'renewal-required': 'This device needs to connect again',
    'legacy-reconfirm': 'This device needs to connect again',
    'policy-changed': 'Settings were just changed, so this change was not applied. Check the latest settings and try again.',
    'presence-unavailable': 'This Mac cannot confirm right now',
    'origin-unconfirmed':
      'This model service’s address is not confirmed yet, so Latch will not send it requests. Confirm it in Latch on the Mac: Settings › Model services.',
    'origin-confirmation-required': 'This custom model service address is not confirmed yet. Check the address and try again.',
    'provider-target-required': 'Update and reopen Latch before changing the model service address, protocol or key.',
    'provider-target-changed': 'The model service address or protocol changed. Check the current settings and try again.',
    'confirmation-not-found': 'Confirmation not found',
    'confirmation-pending': 'Not confirmed yet',
    'confirmation-mismatch': 'The confirmation does not match this request. Confirm again',
    'confirmation-used': 'This confirmation was already used',
    'confirmation-os-required': 'This needs confirming with Touch ID or a login password. Try again.',
    'confirmation-signature-invalid': 'Not done: the confirmation is invalid.',
    'confirmation-shell-unavailable': 'Update Latch on the Mac, then confirm again.',
    'device-changed': 'This device’s permissions were just changed, so this was not applied. Check the latest settings and try again.',
    'scope-not-grantable': 'This kind of connection cannot have this permission.',
    'tls-not-configured': 'This Mac cannot let other computers connect yet, so no link can be made.',
    'shell-managed': 'Latch on the Mac does this step itself; the page cannot do it directly.',
    'enrollment-denied': 'The connection was cancelled on the Mac.',
    'enrollment-not-found': 'Connection request not found',
    'enrollment-pending': 'Not confirmed on the Mac yet',
    'enrollment-completed': 'This connection is already complete',
    'enrollment-expired': 'The connection request timed out. Send it again',
    'enrollment-cancelled': 'Connection cancelled.',
    'invitation-required': 'This device is not connected to Latch yet. Connect it in Latch on the Mac.',
    'invitation-invalid': 'This link has expired or was already used. Get a new one.',
    'offline-code-invalid': 'The offline code is invalid or has expired',
    'approval-settled': 'This approval has already ended',
    'fingerprint-mismatch': 'This device’s key does not match what the Mac read. Connection stopped.',
    'work-computer-unavailable':
      'This Agent on the linked computer is unavailable now: it may have been deleted or turned off, or the binding here has changed. Pick again.',
    'work-computer-offline':
      'The linked computer cannot be reached now. Try again once it reconnects, or check it in Settings › Computers.',
    'work-computer-access':
      'This Mac lacks view and run access, or access to all data, on that computer. Change it in Settings › Devices there.',
    'work-computer-outdated': 'Latch on that computer is too old to link an Agent to. Update it there first.',
    'remote-receipt-removed': 'That computer removed this task’s receipt. Check the original conversation there.',
    'retry-expired': 'The seven-day retry window has passed. Check the original post on that computer.',
    'no-receipt': 'That computer has no turn to show for this post yet.',
    'agent-mention-reference': 'Remove the session reference before sending this message as text.',
    'conversation-reference-unavailable': 'This reference is unavailable. Select a conversation you can read.',
    'reference-bound': 'This reference is already bound to a new session. Revoke it in that session under Authorized references.',
    'reference-revoked': 'This reference has been revoked. Select the conversation again.',
    'reference-limit': 'Reference limit reached. Revoke unused references under Authorized references.',
    'reference-empty': 'This conversation has no messages to reference yet.',
    'post-invalid': 'Check the length of the post and remove any hidden control characters before retrying.',
    'thread-full': 'This work item has reached its post limit.',
    'source-changed': 'The work item or its linked computer has changed. Refresh the work item.',
    'delivery-unknown': 'Delivery is unconfirmed. Refresh the status or retry the same post.',
    'not-delivered': 'That computer declined this post. Check the target Agent and device permissions.',
    'host-unavailable': 'Cannot reach Latch. Check that it is still running.',
    'credential-store-failed': 'The device credential could not be saved safely, so the connection did not finish.',
    'browser-open-unsupported': `The Latch app cannot open a browser on this system. Run ${LATCH_COMMAND} device invite --loopback.`,
    'browser-open-failed': 'Could not open Latch in the browser. Try again.',
    'browser-access-denied': 'This session cannot change the project’s browser settings. Open an active session in the project.',
    'browser-input-scope': 'Connect over HTTPS with a paired device that has run and full data access.',
    'browser-input-unavailable': 'This request ended. Start another on the computer.',
    'copy-link-unsupported': `The Latch app cannot copy a link on this system. Run ${LATCH_COMMAND} device invite.`,
    'copy-link-failed': 'Could not copy the link. Try again.',
    'native-not-configured': 'Set up how phones connect in Settings › Devices first.',
    'native-config-changed': 'The phone connection settings changed. Open the connection settings again, check them and save.',
    'native-relay-duplicate': 'Each relay can be added only once.',
    'native-relay-limit': 'You can add up to four self-hosted relays.',
    'native-relay-pending': 'Continue verifying the current relay or cancel it first.',
    'native-relay-owner': 'Continue verification on the device that started it.',
    'native-relay-request-missing': 'This relay request is missing. Check the saved relays.',
    'native-relay-cancelled': 'The relay request was cancelled.',
    'native-relay-egress': 'The current network rules do not allow a connection to this relay.',
    'native-relay-unconfirmed': 'The relay is still unverified. Check the address, certificate and registration token, then continue.',
    'native-relay-address':
      'This relay’s address is outside the address-book format, so phones can’t use it. Remove it and add a new relay file.',
    'native-relay-testing': 'Another relay test is running. Try again shortly.',
    'native-relay-write-unknown': 'Saving the relay is still unconfirmed. Continue the original request.',
    'native-managed': 'This address is set by launch options. Stop the Latch service to change them.',
    'native-address-unavailable': 'The previous local network address is no longer available. Choose a current one.',
    'native-listener-unavailable': 'Could not use the chosen address or port. Check the network and try again.',
    'native-not-ready': 'The phone connection service is getting ready. Try again shortly.',
    'native-verification-required': 'Verify on the phone first, then view the content or act.',
  },
)

const EXTRA_FAILURES: Readonly<Record<string, string>> = defineCopy(
  {
    'add-busy': '正在添加其他电脑。',
    'add-cancelled': '已取消添加。',
    'add-denied': '那台电脑拒绝了这台设备。',
    'add-expired': '等待确认超时，请在那台电脑上重新复制链接。',
    'add-failed': '没有添加成功，请在那台电脑上重新复制链接后再试。',
    'add-used': '这个连接链接已使用，请在那台电脑上重新复制链接。',
    'agent-start-failed': 'Harness 未能启动，消息没有发出。',
    'agent-timeout': 'Harness 没有在时限内答复。',
    'body-too-large': '请求内容过长。',
    'command-queued': '这条命令不能排队或追加，请等本轮结束后发送。',
    busy: '另一个对话框正在打开。',
    'host-updating': '这台电脑正在安装更新，安装完成后再试。',
    'gh-unreachable': '暂时无法读取 PR',
    'delivery-draft-disabled': '这个 Agent 没有同时开启 GitHub 与派活。',
    'delivery-draft-invalid': '交付草稿需要提交信息、一行的 PR 标题与 PR 正文，不能含控制字符。',
    'delivery-draft-limit': '这一轮保存交付草稿的次数已达上限。',
    'delivery-draft-secret': '草稿像含有密钥，没有保存。',
    'delivery-draft-session': '没有找到这个 Agent 派出的这个任务，没有保存草稿。',
    'delivery-draft-turn-changed': '发起草稿的回合已变化，没有保存。',
    'github-disabled': '这个 Agent 没有开启 GitHub。',
    'github-host-unavailable': '这台 Mac 上的 gh 没有登录这个 GitHub 主机，没有读取。',
    'github-item-not-found': '这个仓库里没有这个编号的 issue 或 PR，或 gh 的账号看不到它。',
    'github-read-invalid': 'GitHub 读取只接受 issue 或 PR 的链接，或仓库与编号。',
    'github-read-limit': '这一轮读取 GitHub 的次数已达上限。',
    'github-read-needs-approval': '这次读取 GitHub 要先经你批准，没有读取。',
    'web-fetch-needs-approval': '本轮读过 GitHub，读取网页要先经你批准，没有读取。',
    'github-read-timeout': 'gh 没有及时答复，没有读到内容。',
    'github-repo-not-found': '找不到这个仓库，或 gh 的账号看不到它。',
    'github-status-unavailable': 'gh 没有及时答复，稍后再试。',
    'github-turn-changed': '发起读取的回合已变化，没有读取。',
    'cert-changed': '这台电脑的 HTTPS 证书已更换，请在「设置 › 电脑」中重新确认。',
    'cert-error': '这台电脑的 HTTPS 证书不受信任或与地址不符，已停止连接。',
    'cli-link-failed': '无法创建命令行链接，请检查 ~/.local/bin 的权限。',
    'certificate-refused': '这个地址上的服务器没能证明它是那台电脑，新证书没有被信任。',
    'computer-not-found': '找不到这台电脑。',
    'computer-refused': '无法添加这台电脑，请在「设置 › 电脑」中检查。',
    'computer-switch-failed': '无法切换到这台电脑，请重试。',
    'computers-read-only': '打不开设备凭据，电脑列表只能查看。检查后重新打开 Latch。',
    forbidden: 'Latch 拒绝了这次请求。',
    'gesture-required': '请在 Latch 页面上点按后再试。',
    'host-busy': '有会话正在运行或等待审批，结束后再重新启动 Latch 服务。',
    'host-environment': 'Latch 服务使用了启动环境变量。请在原来的终端里重新启动。',
    'host-external': '请在启动 Latch 服务的终端中重新启动。',
    'host-start-failed': 'Latch 服务没有启动，请查看数据目录中的 host.log。',
    'host-starting': 'Latch 服务正在启动，请稍候。',
    'host-stop-timeout': 'Latch 服务没有在 60 秒内停止，未重新启动。',
    'host-unverified': '无法通过 host.sock 核对正在运行的 Latch 服务，未重新启动。',
    'internal-error': '请求未完成。请刷新页面，核对当前状态后重试。',
    'invalid-input': '输入格式不正确，请检查必填内容。',
    'invalid-json': '请求不是有效的 JSON。',
    'invalid-link': '没有找到电脑链接。请在那台电脑上的 Latch 里复制链接，或选用它生成的连接文件。',
    'item-changed': '待办已被修改，请刷新后再试。',
    'plugin-catalog-not-found': '这台 Mac 的 Latch 发行版没有这个插件。',
    'plugin-catalog-current': '已保存这个官方版本。',
    'plugin-catalog-older': '这个官方版本比已保存的版本更早。',
    'plugin-catalog-local-changes': '已有草稿包含本地改动。请在设置里查看。',
    'plugin-catalog-different-source': '已有插件使用这个标识。请在设置里查看来源。',
    'plugin-catalog-same-version-changed': '同一个版本号对应了不同内容。请等待下一个发行版本。',
    'plugin-external-changed': '来源文件在读取时发生变化，请重新预览。',
    'plugin-external-content-invalid': '插件目录清单、声明或文件格式不正确。',
    'plugin-external-current': '已暂存这个版本。',
    'plugin-external-github-invalid': '无法核对 GitHub 返回的内容。请重新预览。',
    'plugin-external-github-rate-limit': 'GitHub 暂时限制匿名读取。请稍后重试，或选用所选电脑上的目录。',
    'plugin-external-github-unavailable': 'GitHub 仓库或版本无法公开读取。可选择所选电脑上已经检出的目录。',
    'plugin-external-github-unreachable': '暂时无法连接 GitHub，请检查网络后重试。',
    'plugin-external-git-invalid': '无法核对仓库返回的提交、文件树或文件。',
    'plugin-external-git-missing': '所选电脑上没有可用的 Git。也可以选择已经下载的插件文件夹。',
    'plugin-external-git-rate-limit': '仓库暂时限制了匿名读取。请稍后重试，或选择所选电脑上的插件文件夹。',
    'plugin-external-git-unavailable': '无法通过 HTTPS 匿名读取此仓库。请检查地址，或选择所选电脑上已经检出的文件夹。',
    'plugin-external-git-unreachable': '暂时无法连接 Git 仓库，请检查网络。',
    'plugin-external-integrity': '插件文件与目录清单里的 SHA-256 摘要不符。',
    'plugin-external-limit': '插件目录或文件超过了可读取的大小或数量。',
    'plugin-external-local-missing': '所选电脑上找不到这个插件文件或文件夹。',
    'plugin-external-package-missing': '这个来源没有可读取的 Latch 插件，请检查所选位置。',
    'plugin-external-path': '来源中有受保护的路径或链接，请选择插件目录或导出文件。',
    'plugin-external-secret': '来源可能含有密钥文件或内容。请移除后再试。',
    'plugin-external-source-invalid': '请输入 Git 仓库的 HTTPS 或 SSH 地址，或所选电脑上的插件文件夹或插件文件路径。',
    'plugin-external-ssh-denied': '你的 SSH 密钥不能读取这个仓库，或密钥不在 ssh-agent 里。',
    'plugin-external-ssh-host-key': '所选电脑还不认识这个 SSH 主机，或主机密钥变了。请在那台电脑的终端用 ssh 连接并核对指纹。',
    'plugin-external-ssh-missing': '所选电脑上没有可用的 ssh。也可以选择已经检出的插件文件夹。',
    'plugin-external-ssh-unavailable': 'SSH 仓库或版本不存在，或你的 SSH 密钥不能读取它。',
    'plugin-external-entry-not-found': '这个来源中没有选中的插件。',
    'plugin-external-local-changes': '已有草稿包含本地改动，已保留。',
    'plugin-external-missing-in-source': '原来的来源里已找不到这个插件，可能已被移除、切换了分支，或插件标识已变化。',
    'plugin-external-not-newer': '这个版本没有比草稿和已应用版本更新。',
    'plugin-external-preview-expired': '来源预览已过期，请重新选择插件。',
    'plugin-external-source-mismatch': '请使用原来的来源和插件标识更新。',
    'plugin-external-version-conflict': '同一个版本号对应了不同内容。请使用带有新版本号的发行。',
    'plugin-package-changed': '插件版本已变化，请刷新后重新审阅。',
    'plugin-npm-archive-invalid': 'npm 压缩包缺少有效的 Latch 插件资产，或使用了不支持的归档格式。',
    'plugin-npm-integrity': 'npm 压缩包与仓库报告的内容不一致。请重新预览。',
    'plugin-npm-local-changes': '草稿有本地改动。请重新检查更新。',
    'plugin-npm-not-newer': '这个版本没有比已下载的版本更新。',
    'plugin-npm-package-not-found': '当前 npm 源找不到这个包或版本。',
    'plugin-npm-registry-changed': 'npm 源已变化。请刷新后重新选择。',
    'plugin-npm-registry-invalid': '请输入不带凭据、查询参数和片段的 HTTPS npm 源地址。',
    'plugin-npm-registry-unconfigured': '请先在这台 Mac 上配置 npm 源。',
    'plugin-npm-release-invalid': 'npm 源未返回有效的 Latch 插件版本。',
    'plugin-npm-source-mismatch': '请使用此插件原来下载时的 npm 源和包名。',
    'plugin-npm-tarball-source': '压缩包地址超出了已确认的 npm 源范围。',
    'plugin-npm-unreachable': '暂时无法连接 npm 源。请检查地址和网络。',
    'login-item-failed': '无法更改登录项，请在「系统设置 › 通用 › 登录项」中检查。',
    offline: '无法连接到这台电脑，请确认它已开机并运行 Latch。',
    outdated: '请先更新那台电脑上的 Latch，再试一次。',
    'post-not-found': '找不到这条发言。',
    'post-page-not-found': '找不到这页发言。',
    'post-query-invalid': '讨论读取位置无效，请重新打开待办。',
    'post-reply-not-found': '找不到这条回复。',
    'simulator-not-booted': '模拟器未启动。',
    'simulator-control-required': '请先在设备面板里接管这台设备。',
    'ssh-login': '这台 Mac 不能免密码登录那台电脑：密钥没有载入、需要密码，或还没有记下那台电脑的主机密钥。先在终端里用 ssh 连接它一次。',
    'ssh-unreachable': '经 SSH 连不上那台电脑。检查它是否开机、在同一网络，以及 SSH 配置里的地址。',
    'ssh-timeout': '那台电脑没有及时回应。',
    'ssh-latch-missing':
      '那台电脑经 ssh 运行的 shell 找不到 latch 命令。在它的 Latch 里链接命令行，并确认非交互 shell 的 PATH 含有它（如写在 ~/.zshenv）。',
    'ssh-host-unavailable': '那台电脑的 Latch 没有运行，或没有配置 HTTPS 入口。',
    'ssh-failed': '没能经 SSH 取得那台电脑的连接链接。',
    'ssh-host-unknown': '这个 SSH 主机已不在 ~/.ssh/config 里。',
    'preferences-failed': '无法保存设置，请重试。',
    'too-many-computers': '已连接的电脑太多，请先移除一台。',
    'workspace-invalid': '这个目录不能添加到项目。',
    'workspace-overlap': '该目录与不能添加到项目的目录重叠。',
    'workspace-code-root': '该目录与 Latch 程序目录重叠，不能作为项目',
    'terminal-open-failed': '没有打开终端。请自己在终端里运行这条命令。',
    'workspace-unprintable': '目录路径包含无法显示的字符，不能添加到项目。',
    'project-setup-failed': '工作树初始化未完成。请检查脚本、授权和已有文件，再发起新任务。',
    'worktree-include-if': '仓库配置（.git/config）里有 includeIf，未新建工作树。请把 includeIf 移到全局配置或删除后再试。',
    'worktree-selection-changed': '所选仓库已不可用或项目文件夹已变更。请打开「新工作树」重新选择仓库。',
    'branches-unreadable': '读不到这个仓库的分支。',
    'branch-switch-unknown': '这个仓库里没有这个本地分支，没有切换。',
    'branch-switch-checked-out': '这个分支已在另一个工作树检出，没有切换。',
    'branch-switch-config': '仓库配置了切换时会运行的程序（filter 驱动或钩子），没有切换。请在终端里切换。',
    'branch-switch-moved': '这个分支刚刚变了，没有切换。重新打开列表再试。',
    'branch-switch-local-changes': '有未提交的改动会被这个分支覆盖，没有切换。先提交或移走这些改动。',
    'branch-switch-failed': 'Git 没有完成切换，文件夹仍在原来的分支上。',
    'branch-switch-turn-running': '这个文件夹里有会话正在运行或等待审批，结束后再切换。',
    'branch-switch-worktree': '工作树的分支属于它的会话，不在这里切换。',
    'branch-switching': '正在切换这个项目文件夹的分支，结束后再试。',
    'preview-unavailable': '文档预览器不可用。',
    'app-frame-unavailable': '插件页面运行环境不可用。',
    'ui-panel-failed': '扩展面板暂时无法读取，请稍后重试。',
    'untrusted-frame': '文档预览不能访问工作台接口。',
    'wrong-host': '这个地址上的不是添加时的那台电脑，已停止连接。',
  },
  {
    'add-busy': 'Another computer is being added. Try again when it finishes.',
    'add-cancelled': 'Adding the computer was cancelled.',
    'add-denied': 'The other computer did not confirm this device.',
    'add-expired': 'Confirmation timed out. Copy a new link on the other computer.',
    'add-failed': 'Couldn’t add this computer. Copy a new link on that computer and try again.',
    'add-used': 'This connection link was already used. Copy a new link on the other computer.',
    'agent-start-failed': 'The Harness couldn’t start. The message was not sent.',
    'agent-timeout': 'The Harness didn’t respond in time.',
    'body-too-large': 'The request is too large.',
    'command-queued': 'This command can’t be queued or added to a running turn. Send it when the turn finishes.',
    busy: 'Another dialog is open. Close it and try again.',
    'host-updating': 'This computer is installing an update. Try again when it finishes.',
    'gh-unreachable': 'Couldn’t read the pull request. Try again.',
    'delivery-draft-disabled': 'This Agent doesn’t have both GitHub and dispatching work on.',
    'delivery-draft-invalid':
      'A delivery draft needs a commit message, a one-line pull request title and a body, without control characters.',
    'delivery-draft-limit': 'This turn has saved as many delivery drafts as it may.',
    'delivery-draft-secret': 'The draft looks like it contains a key, so it was not saved.',
    'delivery-draft-session': 'No task this Agent dispatched has that ID. The draft was not saved.',
    'delivery-draft-turn-changed': 'The turn that made this draft has changed. Nothing was saved.',
    'github-disabled': 'GitHub is off for this Agent.',
    'github-host-unavailable': 'gh on this Mac isn’t logged in to that GitHub host. Nothing was read.',
    'github-item-not-found': 'No issue or pull request with that number, or gh’s account can’t see it.',
    'github-read-invalid': 'GitHub reads take an issue or pull request link, or a repository and number.',
    'github-read-limit': 'This turn has read GitHub as many times as it may.',
    'github-read-needs-approval': 'This GitHub read needs your approval. Nothing was read.',
    'web-fetch-needs-approval': 'This turn read GitHub, so reading a page needs your approval. Nothing was read.',
    'github-read-timeout': 'gh didn’t answer in time. Nothing was read.',
    'github-repo-not-found': 'Repository not found, or gh’s account can’t see it.',
    'github-status-unavailable': 'gh didn’t answer in time. Try again shortly.',
    'github-turn-changed': 'The turn that asked for this read has changed. Nothing was read.',
    'cert-changed': 'The HTTPS certificate changed. Confirm it in Settings › Computers to reconnect.',
    'cert-error': 'The HTTPS certificate is untrusted or does not match this address. The connection stopped.',
    'cli-link-failed': 'Couldn’t create the command link. Check permissions for ~/.local/bin.',
    'certificate-refused': 'The server could not prove its identity. Latch did not trust the new certificate.',
    'computer-not-found': 'This computer could not be found.',
    'computer-refused': 'Latch cannot add this computer. Check it in Settings › Computers.',
    'computer-switch-failed': 'Couldn’t switch to this computer. Try again.',
    'computers-read-only':
      'The computer list is read-only because its device credentials could not be opened. Check them and reopen Latch.',
    forbidden: 'Latch refused this request.',
    'gesture-required': 'Click the action in Latch and try again.',
    'host-busy': 'Wait for running sessions and pending approvals before restarting Latch.',
    'host-environment': 'The Latch service was started with environment variables. Restart it in the terminal that started it.',
    'host-external': 'Restart the Latch service in the terminal that started it.',
    'host-start-failed': 'The Latch service didn’t start. Check host.log in the data folder.',
    'host-starting': 'The Latch service is starting. Wait and try again.',
    'host-stop-timeout': 'The Latch service did not stop within 60 seconds. It was not restarted.',
    'host-unverified': 'Latch could not verify the running service through host.sock. It was not restarted.',
    'internal-error': 'The request did not finish. Refresh the page and check the current state before trying again.',
    'invalid-input': 'Check the required fields and try again.',
    'invalid-json': 'The request was not valid JSON.',
    'invalid-link': 'No connection link was found. Copy a link in Latch on the other computer, or choose a connection file it created.',
    'item-changed': 'This task changed. Refresh and try again.',
    'plugin-catalog-not-found': 'This version of Latch on the host Mac does not contain this plugin.',
    'plugin-catalog-current': 'This official version is already saved.',
    'plugin-catalog-older': 'The official version is older than the local version.',
    'plugin-catalog-local-changes': 'The existing draft has local edits. Open it in Settings.',
    'plugin-catalog-different-source': 'An existing plugin uses this ID. Check its source in Settings.',
    'plugin-catalog-same-version-changed': 'This version number has different contents. Wait for a new release.',
    'plugin-external-changed': 'Source files changed while being read. Preview the plugin again.',
    'plugin-external-content-invalid': 'The catalog, plugin manifest, or files have an invalid format.',
    'plugin-external-current': 'This version is already saved as a draft.',
    'plugin-external-github-invalid': 'The contents returned by GitHub could not be verified. Preview the plugin again.',
    'plugin-external-github-rate-limit': 'GitHub is limiting anonymous reads. Try again later or choose a local folder.',
    'plugin-external-github-unavailable':
      'The GitHub repository or version cannot be read publicly. You can import a local checkout of a private repository.',
    'plugin-external-github-unreachable': 'GitHub could not be reached. Check the connection and try again.',
    'plugin-external-git-invalid': 'The commit, file tree, or files returned by the repository could not be verified.',
    'plugin-external-git-missing': 'Git is unavailable on the target computer. You can also choose a local checkout.',
    'plugin-external-git-rate-limit': 'The repository is limiting anonymous reads. Try again later or choose a local folder.',
    'plugin-external-git-unavailable':
      'The repository could not be read publicly over HTTPS. Check the repository URL or choose a local checkout.',
    'plugin-external-git-unreachable': 'The Git repository could not be reached. Check the connection.',
    'plugin-external-integrity': 'The plugin file does not match the SHA-256 digest in the catalog.',
    'plugin-external-limit': 'The catalog or plugin exceeds the supported size or file count.',
    'plugin-external-local-missing': 'The selected plugin file or folder could not be found on the target computer.',
    'plugin-external-package-missing': 'There is no readable Latch plugin at the selected location.',
    'plugin-external-path': 'The source includes a protected path or link. Choose a plugin folder or exported file.',
    'plugin-external-secret': 'The source may contain a credential or sensitive file. Remove it and try again.',
    'plugin-external-source-invalid':
      'Enter a Git repository HTTPS or SSH address, or a plugin folder or file path on the target computer.',
    'plugin-external-ssh-denied': 'Your SSH key can’t read this repository, or it isn’t loaded in ssh-agent.',
    'plugin-external-ssh-host-key':
      'The SSH host is unknown or its key has changed. Connect with ssh on the target computer and verify the fingerprint.',
    'plugin-external-ssh-missing': 'ssh is unavailable on the target computer. You can also choose a local checkout.',
    'plugin-external-ssh-unavailable': 'The repository or version doesn’t exist over SSH, or your SSH key can’t read it.',
    'plugin-external-entry-not-found': 'The selected plugin is missing from this source.',
    'plugin-external-local-changes': 'The existing draft has local edits and was kept.',
    'plugin-external-missing-in-source':
      'This plugin is no longer in its original source. It may have been removed, moved to another branch, or given a different plugin ID.',
    'plugin-external-not-newer': 'This version is no newer than the draft and applied releases.',
    'plugin-external-preview-expired': 'The source preview expired. Choose the plugin again.',
    'plugin-external-source-mismatch': 'Use the original source and plugin ID to update.',
    'plugin-external-version-conflict': 'This version number has different contents. Use a release with a new version number.',
    'plugin-package-changed': 'The plugin version changed. Refresh and review it again.',
    'plugin-npm-archive-invalid': 'The npm archive lacks valid Latch plugin assets or uses an unsupported archive format.',
    'plugin-npm-integrity': 'The archive does not match the contents reported by the npm registry. Preview the package again.',
    'plugin-npm-local-changes': 'The draft has local edits. Check for updates again.',
    'plugin-npm-not-newer': 'This release is no newer than the downloaded version.',
    'plugin-npm-package-not-found': 'The current npm registry does not have this package or version.',
    'plugin-npm-registry-changed': 'The npm registry changed. Refresh and choose it again.',
    'plugin-npm-registry-invalid': 'Use an HTTPS npm registry URL without credentials, a query or a fragment.',
    'plugin-npm-registry-unconfigured': 'Configure an npm registry on this Mac first.',
    'plugin-npm-release-invalid': 'The npm registry did not return a valid Latch plugin release.',
    'plugin-npm-source-mismatch': 'Use the same npm registry and package name this plugin was downloaded from.',
    'plugin-npm-tarball-source': 'The archive URL falls outside the confirmed npm registry.',
    'plugin-npm-unreachable': 'The npm registry could not be reached. Check the address and network connection.',
    'login-item-failed': 'Couldn’t change the login item. Check System Settings › General › Login Items.',
    offline: 'This computer could not be reached. Check that it is on and running Latch.',
    outdated: 'Update Latch on the other computer and try again.',
    'post-not-found': 'This post could not be found.',
    'post-page-not-found': 'This page of posts could not be found.',
    'post-query-invalid': 'This discussion position is invalid. Reopen the to-do and try again.',
    'post-reply-not-found': 'This reply could not be found.',
    'simulator-not-booted': 'The simulator is not running.',
    'simulator-control-required': 'Take control of this device in its panel first.',
    'ssh-login':
      'This Mac can’t sign in to that computer without a prompt: the key isn’t loaded, a password is needed, or its host key isn’t known yet. Connect to it once with ssh in Terminal.',
    'ssh-unreachable':
      'Couldn’t reach that computer over SSH. Check that it’s on, on the same network, and the address in your SSH config.',
    'ssh-timeout': 'That computer didn’t answer in time.',
    'ssh-latch-missing':
      'The shell that ssh runs on that computer can’t find the latch command. Link the command line in its Latch, and make sure a non-interactive shell’s PATH includes it (for example in ~/.zshenv).',
    'ssh-host-unavailable': 'Latch isn’t running on that computer, or its HTTPS entry isn’t set up.',
    'ssh-failed': 'Couldn’t get a connection link from that computer over SSH.',
    'ssh-host-unknown': 'This SSH host is no longer in ~/.ssh/config.',
    'preferences-failed': 'Couldn’t save settings. Try again.',
    'too-many-computers': 'Too many computers are connected. Remove one before adding another.',
    'workspace-invalid': 'This path cannot be added to a project.',
    'workspace-overlap': 'This folder overlaps a folder that cannot be added to a project.',
    'workspace-code-root': 'This folder overlaps the Latch installation and cannot be added to a project.',
    'terminal-open-failed': 'Couldn’t open the terminal. Run this command in your terminal.',
    'workspace-unprintable': 'The folder path contains characters that cannot be displayed. It cannot be added to a project.',
    'project-setup-failed': 'Worktree setup did not complete. Review the script, approval and files before starting another task.',
    'worktree-selection-changed':
      'The selected repositories are unavailable or the project folders changed. Open New worktree and select repositories again.',
    'worktree-include-if':
      'The repository configuration (.git/config) uses includeIf, so no worktree was created. Move includeIf to your global Git configuration or remove it, then try again.',
    'branches-unreadable': 'Couldn’t read this repository’s branches.',
    'branch-switch-unknown': 'This repository has no such local branch. Nothing was switched.',
    'branch-switch-checked-out': 'This branch is checked out in another worktree. Nothing was switched.',
    'branch-switch-config':
      'The repository sets programs a switch would run (a filter driver or hooks). Nothing was switched. Switch in a terminal.',
    'branch-switch-moved': 'The branch just moved. Nothing was switched. Open the list again and retry.',
    'branch-switch-local-changes':
      'Uncommitted changes would be overwritten by this branch. Nothing was switched. Commit or move them first.',
    'branch-switch-failed': 'Git didn’t finish the switch. The folder is still on its branch.',
    'branch-switch-turn-running': 'A session in this folder is running or waiting for approval. Switch when it finishes.',
    'branch-switch-worktree': 'A worktree’s branch belongs to its session and isn’t switched here.',
    'branch-switching': 'This project folder is switching branches. Try again when it finishes.',
    'preview-unavailable': 'The document preview is unavailable.',
    'app-frame-unavailable': 'The app page runtime is unavailable.',
    'ui-panel-failed': 'Couldn’t read the extension panel. Try again shortly.',
    'untrusted-frame': 'Document previews cannot access the workbench API.',
    'wrong-host': 'This address points to a different computer. The connection stopped.',
  },
)

/**
 * The security class (`isSecurityErrorCode`) that has no entry above, and Host refusals a person meets in daily use:
 * worded here so both languages say what happened and what to do. `pnpm error-copy` fails on a security-class code the
 * Host throws without an entry.
 */
const HOST_REFUSALS: Readonly<Record<string, string>> = defineCopy<Record<string, string>>(
  {
    // Connecting a device and its credential.
    'credential-rotated': '凭据已在另一个页面续期，请刷新。',
    'current-device': '这是正在使用的设备，不能这样移除。',
    'device-not-found': '找不到这台设备。',
    'device-scope-changed': '这台设备的权限刚变了，请重试。',
    'invalid-pairing': '连接方式无效。',
    'invalid-public-key': '设备密钥无效。',
    'invalid-signature': '签名没有通过校验，请重新连接。',
    'invalid-origin': 'Latch 不接受来自其他网站的请求。',
    'pairing-contended': '有两台设备扫了同一个二维码，都已取消。请重新扫码。',
    'pairing-device-unknown': '找不到这次连接的设备，请在设备列表里移除它。',
    'pairing-not-nearby': '当前网络未通过配对检查。可用数据线连接并打开个人热点后重试。',
    'revocation-not-persisted': '已撤销，但没能写入磁盘。重启 Latch 前请检查数据目录。',
    'native-credential-route': '手机身份不能用浏览器凭据续期。',
    'native-identity-conflict': '手机身份有冲突，请重新配对。',
    'native-identity-invalid': '手机身份无效，请重新配对。',
    'native-identity-required': '手机连接缺少身份，请重新配对。',
    'native-verification-invalid': '验证已过期或无效，请在手机上重新验证。',
    'native-verification-superseded': '这次验证已被更新的一次替换，请在手机上重新验证。',
    // What a device may see and do.
    'agent-work-computer': '请到这个 Agent 绑定的电脑上继续。',
    'agent-work-computer-local': '请选择其他电脑，或选回这台 Mac。',
    'agent-scope-required': '这台设备不能看全部数据。',
    'project-coordinator-scope-required': '这台设备不能访问本期统筹。请在有相应数据权限的设备上打开。',
    'project-memory-secret': '项目内容中可能有密钥或凭据。请移除后再保存。',
    'file-scope': '这台设备不能浏览项目文件。',
    'git-compare-scope': '选择比较基线需要允许这台设备查看全部数据。',
    'history-scope': '接入已有会话需要这台设备能查看全部数据。',
    'invalid-data-scope': '设备能看的范围无效。',
    'invalid-scope': '未知的设备权限。',
    'plugin-package-scope': '这台设备已不能编辑插件。',
    'simulator-scope': '这台设备不能使用模拟器。',
    'terminal-scope': '这台设备不能打开终端。',
    'plugin-service-scope': '这台设备不能查看服务输出。',
    // Confirmation on the Mac, approvals and plugin pages.
    'harness-unconfirmed': '这个 Harness 还没在 Mac 上确认。先在 Mac 上用它开始一个会话。',
    'mcp-unconfirmed': '这个 MCP 服务器还没在 Mac 上确认。',
    'plugin-package-untrusted': '请先在 Mac 上批准插件的代码。',
    'plugin-package-capabilities': '页面要的能力还没在 Mac 上确认。',
    'app-capability-denied': '这个插件页面没有这项能力。',
    'approval-always-unavailable': '高风险操作不能始终允许。',
    'approval-option-hidden': '这个选项会长期保存授权，Latch 不提供。',
    'approval-option-invalid': '这个审批选项不存在。',
    'approval-option-mismatch': '审批选项和决定不一致。',
    'approval-option-required': '请选一个具体的选项。',
    // Outbound addresses and the audit log.
    'egress-full': '允许访问的地址已满（64 个）。请在 设置 › 模型服务 › 已确认的地址 里移除不用的。',
    'origins-full': '已确认的模型服务地址已满（256 个）。请在 设置 › 模型服务 › 已确认的地址 里移除不用的。',
    'key-origin-mismatch': '保存的密钥只发往保存时的地址，请重新输入密钥。',
    'audit-unavailable': '没能写入记录，这一步没有执行。请稍后再试。',
    'audit-failed': '没能写入记录，这次调用没有执行。',
    'audit-chain-broken': '记录无法核对，这一步没有执行。请在 Mac 上检查 Latch 的数据目录。',
    'audit-detail-invalid': '记录内容无效，这一步没有执行。',
    // Secrets.
    'agent-export-secret': '定义里有像密钥的内容，没有导出。改掉后再导出。',
    'agent-import-secret': '文件里有像密钥的内容，没有导入。',
    'agent-memory-secret': '内容像密钥，没有记下。',
    'agent-mention-secret': '消息中可能含有密钥或其他凭据。请移除后再发给对方。',
    'app-import-secret': '草稿里有文件像含有密钥，没有导入。',
    'clone-url-credentials': '地址里带有凭据，没有克隆。请用这台电脑上 Git 自己的登录。',
    'dispatch-secret': '验收标准中可能含有密钥或凭据。请移除后重试。',
    'agent-dispatch-off': '这位 Agent 没有开启「允许派活」。请在它的「设置 › 权限」中开启后重试。',
    'agent-dispatch-chat': '这位 Agent 的主对话现在接不了任务。请先在对话里和它说一句话，再派活。',
    'agent-dispatch-mode': '这位 Agent 现在不能派活。请确认它的运行方式支持派活，且对话权限不是「只看不改」。',
    'agent-dispatch-closed': '这段对话已不能派活。请刷新后在当前主对话里重试。',
    'dispatch-stale': '派活条件已变化，没有开始。请核对最新配置后重新派活。',
    'dispatch-selection-invalid': '任务或执行配置无效。请核对任务内容、模型和权限后重试。',
    'dispatch-profile-unavailable': '执行配置已不可用。请重新选择运行方式、模型和权限。',
    'dispatch-unavailable': '没有可以接活的 Harness。请检查运行状态和模型服务。',
    'file-secret': '这个文件可能含密钥，只能在 Mac 上确认后显示。',
    'item-secret': '标题像含有密钥，没有保存。',
    'mcp-secret-not-allowed': '这个变量决定加载什么，或它的值像路径或地址。请作为普通变量填写，它会出现在确认里。',
    'note-secret': '备注像含有密钥，没有保存。',
    'post-secret': '发言像含有密钥，没有发出。',
    'proposal-secret': '内容像密钥，没有提出。',
    'project-room-changed': '聊天室的成员或项目已变化，请重新打开后核对。',
    'room-responder-changed': '回应人已不可用。跨电脑投递请从聊天室原输入框发起。',
    'room-plan-conflict': '请单独确认回应人和文字，暂时移除其他引用。',
    'room-relay-paused': '接力已暂停。请先恢复接力，或选择其他回应方式。',
    'room-question-changed': '原问题已处理或不可用，请查看最新讨论。',
    'room-responder-busy': '有人正在回应。请稍后再发，或在原输入框选择补充。',
    'session-source-changed': '会话已有更新，请重新查看后再选择。',
    'session-follow-changed': '跟进范围已变化，请刷新后核对。',
    'session-follow-limit': '这台设备的跟进已满，请先停止不需要的跟进。',
    'session-follow-exists': '已经在跟进其中的会话。请先查看或停止原跟进。',
    'room-address-ambiguous': '有多位同名 Agent。请选择具体的回应人，或移除点名。',
    'room-address-unknown': '未找到被点名的成员。请从列表重新选择，或移除点名。',
    'work-review-stale': '待办、讨论或执行结果已有变化，请重新核对。',
    'room-default-changed': '不 @ 时由谁回应已变化，消息没有发出。请核对后再发。',
    'room-members-full': '聊天室已满，这条消息 @ 的 Agent 进不来，消息没有发出。先移出成员，再 @ 它。',
    'room-secret-refused': '内容或引用的路径可能含有密钥或凭据，没有保存或发送。请移除后再试。',
    'side-question-secret': '问题或选中的来源可能含有凭据，尚未发送。请移除凭据，或重新选择不含凭据的内容。',
    'code-context-secret': '问题或引用可能包含凭据，尚未发送。请移除后重试。',
    'tag-secret': '标签像密钥，没有保存。',
    'team-preset-secret': '团队编制里像含有密钥，没有保存。',
    // Daily refusals.
    'workspace-permission': '没有权限访问这个文件夹。请在 系统设置 › 隐私与安全性 里允许 Latch 访问。',
    'workspace-folder-chars': '路径含逗号、* 或 ? 的文件夹只能作为主文件夹。',
    'post-target-busy': '它正在运行，这一轮结束后再发。',
    'budget-exceeded': '本月预算已用完。',
    'harness-busy': 'Harness 正忙，请稍后再试。',
    'task-running': '请等这一轮结束。',
    'background-not-stoppable': '它已经结束，或者不能单独停止。',
    'command-not-movable': '命令已经结束，或者不能转到后台。',
    'session-archived': '会话已归档，请先取消归档。',
    'queue-full': '消息未能排队。可以等本轮结束后直接发送。',
    'queue-capacity': '这台电脑的待发队列已满。请等待消息发出，或移除不需要的排队消息。',
    'queue-order': '请核对最新的队列顺序后重试。',
    'queue-content-changed': '这条排队消息已更改，请重新打开并核对文字和附件。',
    'queue-run-changed': '当前轮次已变化，请重新查看队列后再确认。',
    'queue-run-unsettled': '这一轮没有正常结束，这条消息没有发出。请核对后再发送。',
    'queue-steer-unavailable': '这条消息现在无法追加到本轮，请查看队列。',
    'steer-failed': '本轮没有接受这条消息。请查看排队内容，避免重复发送。',
    'steer-unknown': '追加结果未确认，请核对会话记录。',
    'port-in-use': '端口已被占用，Latch 没有启动。',
    // A session's folder, and an Agent's work folder (its home), which the Host sets up itself.
    'workspace-changed': '这个会话的文件夹已不在项目中或找不到了，不能继续。',
    'helper-home-unavailable': 'Agent 的工作文件夹被改动过（权限、替换或链接），Latch 不会接手它。原文件已保留，请在这台 Mac 上检查。',
    'helper-home-overlap': 'Agent 的工作文件夹与一个项目重叠，请在这台 Mac 上检查项目。',
    'helper-home-moved': 'Agent 的默认文件夹已经换了位置，请在它的对话里重新发送。',
    'agent-chat-move-pending': '旧对话里还有进行中、排队或结果未核对的消息。处理完再试。',
    'agent-chat-starting': '正在确认首条消息的结果，请稍后重试。',
    'agent-harness-fixed': '请在 Agent 设置里选择运行方式并确认切换。',
    'agent-chat-move-project': '这个 Agent 的对话要先在它的默认文件夹里重新开始。这条消息不选项目再发送。',
    // Opening a terminal.
    'terminal-limit': '这里的终端已到上限，请先关掉一个。',
    'terminal-total-limit': '这台电脑上打开的终端太多了，请先关掉不用的。',
    'terminal-folder-unavailable': '文件夹已不可用，不能在这里打开终端。',
    'terminal-personal-session': '这个会话没有项目文件夹，不能打开终端。',
    'terminal-session-archived': '会话已归档，不能打开终端。',
    'terminal-shell-unavailable': '没能启动 shell，终端没有打开。',
    'terminal-start-failed': '终端没有启动，请重试。',
    'terminal-unsupported': '终端尚未实现：目前只支持 macOS。',
    'terminal-unavailable': '终端组件不可用，请重新构建 Latch。',
    'terminal-stopping': 'Latch 正在停止，不能打开终端。',
    'terminal-closed': '终端已关闭。',
    'permission-ask-unavailable': '这条路线不会逐次问你，请从它自己的档位里选。',
  },
  {
    'credential-rotated': 'The credential was renewed in another page. Reload.',
    'current-device': 'This is the device in use, so it cannot be removed this way.',
    'device-not-found': 'This device could not be found.',
    'device-scope-changed': 'This device’s permissions just changed. Try again.',
    'invalid-pairing': 'Invalid connection method.',
    'invalid-public-key': 'The device key is invalid.',
    'invalid-signature': 'The signature did not pass the check. Connect again.',
    'invalid-origin': 'Latch does not accept requests from other sites.',
    'pairing-contended': 'Two devices scanned the same code, so both were cancelled. Scan again.',
    'pairing-device-unknown': 'The device for this connection could not be found. Remove it from the device list.',
    'pairing-not-nearby': 'The current network did not pass the pairing check. Connect by cable, turn on Personal Hotspot, then try again.',
    'revocation-not-persisted': 'Revoked, but it could not be saved to disk. Check the data folder before restarting Latch.',
    'native-credential-route': 'A phone identity cannot be renewed with a browser credential.',
    'native-identity-conflict': 'The phone identity conflicts. Pair again.',
    'native-identity-invalid': 'The phone identity is invalid. Pair again.',
    'native-identity-required': 'The phone connection has no identity. Pair again.',
    'native-verification-invalid': 'Verification expired or is invalid. Verify again on the phone.',
    'native-verification-superseded': 'A newer verification replaced this one. Verify again on the phone.',
    'agent-work-computer': 'Continue on this Agent’s linked computer.',
    'agent-work-computer-local': 'Select another computer, or go back to this one.',
    'agent-scope-required': 'This device cannot view all data.',
    'project-coordinator-scope-required': 'Open this milestone on a device with the required data access.',
    'project-memory-secret': 'Remove any keys or credentials from the project text before saving it.',
    'file-scope': 'This device cannot browse project files.',
    'git-compare-scope': 'Choosing a comparison base requires access to all data on this device.',
    'history-scope': 'Adding existing sessions needs a device that can view all data.',
    'invalid-data-scope': 'Invalid device access.',
    'invalid-scope': 'Unknown device permission.',
    'plugin-package-scope': 'This device can no longer edit plugins.',
    'simulator-scope': 'This device cannot use simulators.',
    'terminal-scope': 'This device cannot open the terminal.',
    'plugin-service-scope': 'This device cannot view service output.',
    'harness-unconfirmed': 'This Harness is not confirmed on the Mac yet. Start a session with it on the Mac first.',
    'mcp-unconfirmed': 'This MCP server is not confirmed on the Mac yet.',
    'plugin-package-untrusted': 'Approve the plugin’s code on the Mac first.',
    'plugin-package-capabilities': 'The page’s capabilities are not confirmed on the Mac yet.',
    'app-capability-denied': 'This plugin page does not have this capability.',
    'approval-always-unavailable': 'High-risk actions cannot be always allowed.',
    'approval-option-hidden': 'This option would keep the permission, so Latch does not offer it.',
    'approval-option-invalid': 'This approval option does not exist.',
    'approval-option-mismatch': 'The approval option does not match the decision.',
    'approval-option-required': 'Choose a specific option.',
    'egress-full': 'The allowed addresses are full (64). Remove unused ones in Settings › Model services › Confirmed addresses.',
    'origins-full':
      'The confirmed model service addresses are full (256). Remove unused ones in Settings › Model services › Confirmed addresses.',
    'key-origin-mismatch': 'A saved key is sent only to the address it was saved for. Enter the key again.',
    'audit-unavailable': 'No record could be written, so this was not done. Try again shortly.',
    'audit-failed': 'No record could be written, so this call was not made.',
    'audit-chain-broken': 'The records could not be verified, so this was not done. Check the Latch data folder on the Mac.',
    'audit-detail-invalid': 'The record was invalid, so this was not done.',
    'agent-export-secret': 'The definition contains something that looks like a key, so it was not exported. Change it and export again.',
    'agent-import-secret': 'The file contains something that looks like a key, so it was not imported.',
    'agent-memory-secret': 'It looks like a key, so it was not kept.',
    'agent-mention-secret': 'This message may contain a key or other credential. Remove it before sending the message to the other Agent.',
    'app-import-secret': 'A file in the draft looks like it contains a key, so nothing was imported.',
    'clone-url-credentials': 'The address contains credentials, so nothing was cloned. Use Git’s own sign-in on this computer.',
    'dispatch-secret': 'The acceptance criteria may contain a key or credential. Remove it and try again.',
    'agent-dispatch-off': 'This Agent isn’t allowed to start tasks. Turn it on under its Settings › Permissions and try again.',
    'agent-dispatch-chat': 'This Agent’s chat can’t take a task yet. Send it a message there first, then start the task.',
    'agent-dispatch-mode': 'This Agent can’t start tasks now. Check that its Harness supports them and its chat isn’t read-only.',
    'agent-dispatch-closed': 'This chat can’t start tasks anymore. Refresh and try again from the Agent’s current chat.',
    'dispatch-stale': 'The conditions changed, so nothing was started. Review the updated settings and start again.',
    'dispatch-selection-invalid': 'The task or its settings are invalid. Check the task, model and permission, then try again.',
    'dispatch-profile-unavailable': 'These task settings are no longer available. Choose the Harness, model and permission again.',
    'dispatch-unavailable': 'No Harness can take the task. Check that one is running and its model service works.',
    'file-secret': 'This file may contain keys. It is shown only after confirming on the Mac.',
    'item-secret': 'The title looks like it contains a key, so it was not saved.',
    'mcp-secret-not-allowed':
      'This variable decides what loads, or its value looks like a path or address. Add it as a plain variable; it shows in the confirmation.',
    'note-secret': 'The note looks like it contains a key, so it was not saved.',
    'post-secret': 'The post looks like it contains a key, so it was not sent.',
    'proposal-secret': 'It looks like a key, so it was not proposed.',
    'project-room-changed': 'The room’s project or members changed. Reopen it to review.',
    'room-responder-changed': 'This responder is unavailable. Use the room composer for remote members.',
    'room-plan-conflict': 'Remove other references before confirming the text and responders.',
    'room-relay-paused': 'Handoffs are paused. Resume them or choose another response mode.',
    'room-question-changed': 'The question was resolved or is unavailable. Review the latest discussion.',
    'room-responder-busy': 'A member is responding. Wait or use the room composer to add a note.',
    'session-source-changed': 'The session has changed. Review it again.',
    'session-follow-changed': 'The follow has changed. Refresh and check the sources.',
    'session-follow-limit': 'This device is at the follow limit. Stop a follow to make space.',
    'session-follow-exists': 'This Agent already follows one of these sessions. Review or stop that follow first.',
    'room-address-ambiguous': 'Several Agents share that name. Choose a responder or remove the mention.',
    'room-address-unknown': 'Unknown member. Choose from the list or remove the mention.',
    'work-review-stale': 'The task, discussion or results changed. Review the latest version.',
    'room-default-changed': 'Who answers without an @mention has changed, so nothing was sent. Check it, then send again.',
    'room-members-full':
      'This chat room is full, so the Agent this message is addressed to cannot join and nothing was sent. Remove a member, then @ it.',
    'room-secret-refused':
      'The text or referenced path may contain a key or credential, so it was not saved or sent. Remove it and try again.',
    'code-context-secret': 'The question or reference may contain credentials, so it was not sent. Remove them and try again.',
    'side-question-secret':
      'The question or selected source may contain credentials. Nothing was sent. Remove the credentials or choose a source without them.',
    'tag-secret': 'A tag looks like a key, so it was not saved.',
    'team-preset-secret': 'The team preset looks like it contains a key, so it was not saved.',
    'workspace-permission': 'Latch has no access to this folder. Allow it in System Settings › Privacy & Security.',
    'workspace-folder-chars': 'A folder whose path contains a comma, * or ? can only be the main folder.',
    'post-target-busy': 'It is running. Send when this turn ends.',
    'budget-exceeded': 'This month’s budget is used up.',
    'harness-busy': 'The Harness is busy. Try again shortly.',
    'task-running': 'Wait for this turn to end.',
    'background-not-stoppable': 'It has already ended, or cannot be stopped by itself.',
    'command-not-movable': 'The command has already ended, or cannot go on in the background.',
    'session-archived': 'This session is archived. Unarchive it first.',
    'queue-full': 'The message could not be queued. You can send it directly when this turn ends.',
    'queue-capacity': 'The message queue on this computer is full. Wait for queued messages to send or remove ones you no longer need.',
    'queue-order': 'Check the current queue order, then try again.',
    'queue-content-changed': 'This queued message has changed. Reopen it to review its text and attachments.',
    'queue-run-changed': 'The current turn changed. Review the queue, then confirm again.',
    'queue-run-unsettled': 'The turn did not end cleanly, so this message was not sent. Check it, then send again.',
    'queue-steer-unavailable': 'This message cannot be added to the current turn. Check the queue.',
    'steer-failed': 'This turn did not accept the message. Check the queue before sending it again.',
    'steer-unknown': 'Delivery to the current turn is unconfirmed. Check the conversation.',
    'port-in-use': 'The port is in use, so Latch did not start.',
    'workspace-changed': 'This session’s folder is no longer in the project or cannot be found, so it cannot continue.',
    'helper-home-unavailable':
      'The Agent’s work folder was changed (permissions, replaced or a link), so Latch will not take it over. The files are kept; check it on this Mac.',
    'helper-home-overlap': 'The Agent’s work folder overlaps a project. Check the projects on this Mac.',
    'helper-home-moved': 'The Agent’s default folder has moved. Send the message again in its chat.',
    'agent-chat-move-pending':
      'The old chat still has a turn under way, a queued message or an unchecked result. Resolve it, then try again.',
    'agent-chat-starting': 'The first message is being confirmed. Try again shortly.',
    'agent-harness-fixed': 'Choose a Harness and confirm the switch in Agent settings.',
    'agent-chat-move-project': 'This Agent’s chat restarts in its default folder first. Send this message without a project.',
    'terminal-limit': 'This has reached its terminal limit. Close one first.',
    'terminal-total-limit': 'Too many terminals are open on this computer. Close ones you don’t use.',
    'terminal-folder-unavailable': 'The folder is no longer available, so the terminal cannot open here.',
    'terminal-personal-session': 'This session has no project folder, so the terminal cannot open.',
    'terminal-session-archived': 'This session is archived, so the terminal cannot open.',
    'terminal-shell-unavailable': 'The shell did not start, so the terminal did not open.',
    'terminal-start-failed': 'The terminal did not start. Try again.',
    'terminal-unsupported': 'Terminal is not implemented yet: only macOS is supported.',
    'terminal-unavailable': 'The terminal component is unavailable. Rebuild Latch.',
    'terminal-stopping': 'Latch is stopping, so the terminal cannot open.',
    'terminal-closed': 'The terminal is closed.',
    'permission-ask-unavailable': 'This route never asks before each action. Pick one of its own modes.',
  },
)

const FIXED_SHARED: Record<string, () => string> = {
  'history-session-busy': () => HISTORY_COPY.busy,
  'file-image-dimensions': () => fileNote('file-image-dimensions').text,
  'credential-expired': () => ENROLLMENT_REASON_TEXT['credential-expired']!,
  'device-revoked': () => ENROLLMENT_REASON_TEXT['device-revoked']!,
  'listener-mismatch': () => ENROLLMENT_REASON_TEXT['listener-mismatch']!,
  'local-only': () => NOTICE_COPY.localOnly,
  'presence-busy': () => CONFIRMATION_COPY.busy,
  'presence-blocked': () => CONFIRMATION_COPY.blocked,
  'confirmation-denied': () => CONFIRMATION_RESULT_TEXT.denied,
  'confirmation-expired': () => CONFIRMATION_RESULT_TEXT.expired,
  'confirmation-cancelled': () => CONFIRMATION_RESULT_TEXT.cancelled,
  'confirmation-failed': () => CONFIRMATION_RESULT_TEXT.error,
  'permission-drift': () => SESSION_STOP_TEXT['permission-drift'],
  'permission-unverified': () => SESSION_STOP_TEXT['permission-unverified'],
  'agent-definition-changed': () => SESSION_STOP_TEXT['agent-definition-changed'],
  'project-config-changed': () => SESSION_STOP_TEXT['project-config-changed'],
  'l3-confirmation-missing': () => SESSION_STOP_TEXT['l3-confirmation-missing'],
}

const fixedText = (code: string): string | undefined =>
  Object.hasOwn(FIXED_SHARED, code) ? FIXED_SHARED[code]!() : Object.hasOwn(FIXED, code) ? FIXED[code] : undefined

const COMMAND_WHY = defineCopy<Record<CommandRefusal, string>>(
  {
    mode: '会改变权限档位',
    folders: '会让 Harness 使用会话以外的文件夹',
    login: '会改变这台电脑上的登录',
    settings: '会改写 Harness 自己的设置',
    extensions: '会安装或信任扩展',
    publish: '会把内容发到外部',
    secrets: '会把会话和凭据写进普通文件',
    session: '会换掉这个会话的记录，Latch 无法跟随',
    program: '会更新或停止 Harness',
    cloud: '会在云端运行并另行计费',
    terminal: '只能在终端里使用',
  },
  {
    mode: 'changes the permission mode',
    folders: 'lets the Harness use folders outside this session',
    login: 'changes the login on this computer',
    settings: 'rewrites the Harness’s own settings',
    extensions: 'installs or trusts extensions',
    publish: 'sends content off this computer',
    secrets: 'writes the conversation and credentials to a plain file',
    session: 'replaces this session’s record where Latch cannot follow',
    program: 'updates or stops the Harness',
    cloud: 'runs in the cloud and is billed separately',
    terminal: 'works only in the terminal',
  },
)
const COMMAND_INSTEAD = defineCopy<Record<CommandControl, string>>(
  {
    model: '请用模型菜单。',
    permission: '请用权限菜单。',
    'new-session': '请新建会话。',
    account: '请在 设置 › Harness 里操作。',
    folders: '请把文件夹加入项目，再新建会话。',
    rename: '请在会话菜单里重命名。',
    fork: '请从回复下方分叉。',
    ask: '请用「旁支提问」。',
    review: '请用「请其他 Agent 审查」。',
    changes: '请打开「改动」。',
    usage: '请打开「额度与用量」。',
    mcp: '请在 设置 › MCP 里管理。',
    history: '请从侧栏打开会话。',
    copy: '请用回复下方的复制按钮。',
    stop: '请用停止按钮。',
    delete: '请在会话菜单里删除。',
  },
  {
    model: 'Use the model menu.',
    permission: 'Use the permission menu.',
    'new-session': 'Start a new session.',
    account: 'Use Settings › Harness.',
    folders: 'Add the folder to the project, then start a new session.',
    rename: 'Rename it in the session menu.',
    fork: 'Fork from below a reply.',
    ask: 'Use Side question.',
    review: 'Use Ask another Agent to review.',
    changes: 'Open Changes.',
    usage: 'Open Limits and usage.',
    mcp: 'Manage it in Settings › MCP.',
    history: 'Open the session from the sidebar.',
    copy: 'Use the copy button below a reply.',
    stop: 'Use the stop button.',
    delete: 'Delete it in the session menu.',
  },
)

const FAILURE_COPY = defineCopy(
  {
    codexSessionInUse: '消息未发送。这条 Codex 会话已被占用。请先在其他应用或终端中关闭它，再重试。',
    attachmentClaimed: '附件已保留给另一条提交。请重试原提交，或移除附件后重新添加。',
    attachmentDiskFull: '电脑磁盘空间不足，请腾出空间后重新上传附件。',
    attachmentSecret: '附件可能包含密钥。请检查内容，并明确确认后再添加。',
    fileReferenceRefused: '引用文件已不存在、不在当前会话文件夹内，或可能包含密钥。请重新选择。',
    attachmentPublishUnknown: '会话已开始，附件记录尚未确认。请重试同一次提交。',
    stepupRequired: '需要在 Mac 上确认',
    cooldown: (minutes: number) => `连续取消了 3 次，请 ${minutes} 分钟后再试`,
    egressDenied: (target?: string) =>
      `Latch 不会访问${target === undefined ? '这个地址' : ` ${target}`}：这是这台 Mac、局域网或云元数据地址。这台 Mac 和局域网上的地址要在 Mac 上确认后才能使用。`,
    rateLimited: '请求过于频繁，请稍后再试',
    rateLimitedWait: (seconds: number) => `请求过于频繁，请 ${seconds} 秒后再试。`,
    /** A command of the Harness's own that Latch does not send: why, and where the same is done. */
    commandRefused: (command?: string, why?: CommandRefusal, instead?: CommandControl) =>
      `${command ? `${command} ` : '这条命令'}${why ? `${COMMAND_WHY[why]}，` : ''}没有发送。${instead ? COMMAND_INSTEAD[instead] : why && why !== 'terminal' ? '可以在它的终端里使用。' : ''}`,
    /** What a device cannot do, by the scope it lacks. */
    scopeRefusals: {
      view: '这台设备不能查看',
      run: '这台设备不能发送消息',
      'approve:standard': '这台设备不能允许这一步',
      'approve:elevated': '这台设备不能允许这一步',
      admin: '这台设备不能改设置',
      secrets: '这台设备不能改密钥',
    } satisfies Record<DeviceScope, string>,
    scopeRefusalOther: '这台设备不能这样做',
    /** Closed reason enum for `presence-unavailable`: explains the cause without echoing untrusted error text. */
    presenceUnavailableReasons: {
      'cdhash-mismatch': `这台 Mac 暂时不能确认：确认组件签名与记录不一致。请停止 Latch 服务，运行 ${LATCH_COMMAND} presence repin，再启动 Latch。`,
      'helper-missing': '这台 Mac 暂时不能确认：未找到本机确认组件。请重新安装 Latch 或构建确认组件后重启 Latch 服务。',
      'helper-signature': '这台 Mac 暂时不能确认：本机确认组件签名或身份校验未通过。请查看 设置 › 关于。',
      disabled: '这台 Mac 暂时不能确认：本机确认已在安全策略（policy.json）中停用。',
      platform: '这台 Mac 暂时不能确认：此系统暂不支持本机确认。',
    } satisfies Record<PresenceUnavailableReason, string>,
    /** Prefix families in the catalog; an unlisted member still never shows server text. */
    presenceFamily: '这台 Mac 暂时不能确认，请稍后重试',
    enrollmentFamily: '连接未完成，请重新提交',
    invitationFamily: '配对码无效或已过期',
    /** A result that may be unknown, with no words of its own. Never the Host's code or the HTTP status, which mean nothing here. */
    unknown: '请求没有完成，请重试。',
    /** A definite refusal without words of its own: trying again would not help. */
    refused: '没有完成，Latch 没有说明原因。',
  } as const,
  {
    codexSessionInUse: 'Message not sent. This Codex conversation is open in another app or terminal. Close it there and try again.',
    attachmentClaimed: 'The attachment is held for another submission. Retry that submission, or remove the attachment and add it again.',
    attachmentDiskFull: 'Free some disk space on the computer running Latch and try again.',
    attachmentSecret: 'The attachment may contain keys. Check its content and confirm explicitly before adding it.',
    fileReferenceRefused: 'The referenced file no longer exists, is outside this session’s folders, or may contain keys. Choose it again.',
    attachmentPublishUnknown: 'The session started, but the attachment record is not confirmed yet. Retry the same submission.',
    stepupRequired: 'Needs confirming on the Mac',
    cooldown: (minutes: number) =>
      plural(minutes, {
        one: 'Cancelled 3 times in a row. Try again in {n} minute',
        other: 'Cancelled 3 times in a row. Try again in {n} minutes',
      }),
    egressDenied: (target?: string) =>
      `Latch will not reach ${target === undefined ? 'this address' : target}: it is an address on this Mac, the local network or a cloud metadata service. Addresses on this Mac and the local network can be used only after they are confirmed on the Mac.`,
    rateLimited: 'Too many requests. Try again shortly',
    rateLimitedWait: (seconds: number) =>
      plural(seconds, { one: 'Too many requests. Try again in {n} second.', other: 'Too many requests. Try again in {n} seconds.' }),
    commandRefused: (command = 'This command', why?: CommandRefusal, instead?: CommandControl) =>
      `${why ? `${command} ${COMMAND_WHY[why]}, so it was not sent.` : `${command} was not sent.`}${instead ? ` ${COMMAND_INSTEAD[instead]}` : why && why !== 'terminal' ? ' You can use it in its terminal.' : ''}`,
    scopeRefusals: {
      view: 'This device cannot view this',
      run: 'This device cannot send messages',
      'approve:standard': 'This device cannot allow this step',
      'approve:elevated': 'This device cannot allow this step',
      admin: 'This device cannot change settings',
      secrets: 'This device cannot change keys',
    },
    scopeRefusalOther: 'This device cannot do this',
    presenceUnavailableReasons: {
      'cdhash-mismatch': `This Mac cannot confirm right now: the confirmation helper signature does not match the pinned record. Stop the Latch service, run ${LATCH_COMMAND} presence repin, and start Latch again.`,
      'helper-missing':
        'This Mac cannot confirm right now: the confirmation helper is missing. Reinstall Latch or rebuild the helper, then restart the Latch service.',
      'helper-signature':
        'This Mac cannot confirm right now: the confirmation helper signature or identity check failed. Check Settings › About.',
      disabled: 'This Mac cannot confirm right now: local confirmation is disabled in policy.json.',
      platform: 'This Mac cannot confirm right now: local confirmation is not supported on this platform.',
    } satisfies Record<PresenceUnavailableReason, string>,
    presenceFamily: 'This Mac cannot confirm right now. Try again shortly',
    enrollmentFamily: 'The connection did not finish. Send it again',
    invitationFamily: 'The pairing code is invalid or has expired',
    unknown: 'The request did not finish. Try again.',
    refused: 'Not done. Latch gave no reason.',
  },
)

/** Prefix families in the catalog; an unlisted member still never shows server text. */
const FAMILY_FALLBACK: Array<[prefix: string, text: () => string]> = [
  ['presence-', () => FAILURE_COPY.presenceFamily],
  ['confirmation-', () => CONFIRMATION_RESULT_TEXT.error],
  ['enrollment-', () => FAILURE_COPY.enrollmentFamily],
  ['invitation-', () => FAILURE_COPY.invitationFamily],
]

const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁩﻿]/

/** `host:port` (IPv6 in brackets) without control or bidirectional characters, ≤ 260 chars. */
export function safeTarget(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 260 || UNSAFE_TEXT.test(value)) return
  const match = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(value)
  if (!match || Number(match[2]) > 65_535) return
  return value
}

/** A user-chosen device name shown in approval receipts; refused when the security-text rule would have to escape it. */
export function safeDeviceName(value: unknown): string | undefined {
  return typeof value === 'string' && isAcceptableDeviceName(value) ? value.trim() : undefined
}

const scopeRefusal = (scope: unknown) =>
  typeof scope === 'string' && Object.hasOwn(FAILURE_COPY.scopeRefusals, scope)
    ? FAILURE_COPY.scopeRefusals[scope as DeviceScope]
    : FAILURE_COPY.scopeRefusalOther
const presenceUnavailableReasonText = (reason: unknown): string | undefined =>
  typeof reason === 'string' && Object.hasOwn(FAILURE_COPY.presenceUnavailableReasons, reason)
    ? FAILURE_COPY.presenceUnavailableReasons[reason as PresenceUnavailableReason]
    : undefined
const seconds = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.ceil(value) : undefined)

/** True when the code's text comes from the catalog rather than the Host. */
export function isCatalogCode(code: string): boolean {
  return (
    Object.hasOwn(FIXED, code)
    || Object.hasOwn(EXTRA_FAILURES, code)
    || Object.hasOwn(HOST_REFUSALS, code)
    || Object.hasOwn(FIXED_SHARED, code)
    || code === 'scope-required'
    || code === 'stepup-required'
    || code === 'presence-cooldown'
    || code === 'egress-denied'
    || code === 'rate-limited'
    || code === 'attachment-claimed'
    || code === 'attachment-disk-full'
    || code === 'attachment-secret'
    || code === 'file-reference-refused'
    || code === 'attachment-publish-unknown'
    || FAMILY_FALLBACK.some(([prefix]) => code.startsWith(prefix))
  )
}

/** Where a failure's words come from when the catalog has none for its code. */
export interface FailureWords {
  /** This page's own words for the case, in the page's language; used before anything from the Host. */
  fallback?: string
  /** The Host's own `message` (`ApiFailure.message`): shown only in Chinese, only outside the security class. */
  host?: string
}

/** The longest Host reason shown, in code points; longer ones end in `…`. */
export const HOST_TEXT_MAX = 200

/**
 * The Host's reason as the page may show it: the Host sends `message` as it is (its log redaction does not apply to
 * error bodies), so text that looks like a credential is dropped, invisible and direction characters are made visible,
 * and it is capped.
 */
function hostReason(message: string | undefined): string | undefined {
  const text = typeof message === 'string' ? message.trim() : ''
  if (!text || looksSecret(text)) return undefined
  const points = [...escapeSecurityText(text)]
  return points.length > HOST_TEXT_MAX ? `${points.slice(0, HOST_TEXT_MAX - 1).join('')}…` : points.join('')
}

/**
 * The text a page shows for a Host or shell error: the catalog for a known code; otherwise the caller's `fallback`; then,
 * in Chinese and outside the security class, the Host's reason; else a generic sentence. A definite refusal (a 4xx but
 * 408, a 5xx in `NOT_ACCEPTED_5XX`, or a shell's answer with no status) says it was not done and does not suggest trying
 * again; a result that may be unknown keeps 「请重试」. Neither shows the code or the status: the error keeps both.
 */
export function describeFailure(status: number, code: string, words: FailureWords = {}, details: Partial<ApiFailure> = {}): string {
  switch (code) {
    case 'attachment-claimed':
      return FAILURE_COPY.attachmentClaimed
    case 'attachment-disk-full':
      return FAILURE_COPY.attachmentDiskFull
    case 'attachment-secret':
      return FAILURE_COPY.attachmentSecret
    case 'file-reference-refused':
      return FAILURE_COPY.fileReferenceRefused
    case 'attachment-publish-unknown':
      return FAILURE_COPY.attachmentPublishUnknown
    case 'scope-required':
      return scopeRefusal(details.required)
    case 'stepup-required':
      return FAILURE_COPY.stepupRequired
    case 'presence-cooldown': {
      const wait = seconds(details.retryAfter)
      return FAILURE_COPY.cooldown(wait === undefined ? 5 : Math.max(1, Math.ceil(wait / 60)))
    }
    case 'presence-unavailable':
      return presenceUnavailableReasonText(details.presenceUnavailableReason) ?? FIXED['presence-unavailable']!
    case 'egress-denied':
      return FAILURE_COPY.egressDenied(safeTarget(details.target))
    case 'rate-limited': {
      const wait = seconds(details.retryAfter)
      return wait === undefined ? FAILURE_COPY.rateLimited : FAILURE_COPY.rateLimitedWait(wait)
    }
    case 'command-refused': {
      const { command, why, instead } = details
      return FAILURE_COPY.commandRefused(
        typeof command === 'string' && command.length <= 100 ? `/${command}` : undefined,
        COMMAND_REFUSALS.find(reason => reason === why),
        COMMAND_CONTROLS.find(control => control === instead),
      )
    }
  }
  const fixed = fixedText(code)
  if (fixed !== undefined) return fixed
  const family = FAMILY_FALLBACK.find(([prefix]) => code.startsWith(prefix))
  if (family) return family[1]()
  if (Object.hasOwn(EXTRA_FAILURES, code)) return EXTRA_FAILURES[code]!
  if (Object.hasOwn(HOST_REFUSALS, code)) return HOST_REFUSALS[code]!
  if (words.fallback) return words.fallback
  // Only a refusal before acceptance tells us the message was not sent. Keep the original reason on ApiError.
  if (
    status === 502
    && code === 'agent-refused'
    && /\bthread (?:[\w-]+ already has an active writer|is in use by another client)\b/iu.test(words.host ?? '')
  )
    return FAILURE_COPY.codexSessionInUse
  const reason = isSecurityErrorCode(code) || currentLocale() !== 'zh-CN' ? undefined : hostReason(words.host)
  if (reason !== undefined) return reason
  if (currentLocale() !== 'zh-CN' && Object.hasOwn(ENGLISH_HARNESS_FALLBACKS, code)) return ENGLISH_HARNESS_FALLBACKS[code]!
  if (status <= 0 || refusedBeforeAccepting(status, code)) return FAILURE_COPY.refused
  return FAILURE_COPY.unknown
}

const ENGLISH_HARNESS_FALLBACKS: Readonly<Record<string, string>> = {
  'harness-unavailable': 'This Harness is currently unavailable.',
  'agent-paused': 'This Harness crashed repeatedly and paused automatic restarts. Try again in a moment.',
  'agent-handshake-timeout':
    'The Harness timed out while starting or opening the session. Check your network and MCP setup, then try again.',
  'agent-busy': 'Too many sessions of this Harness are running. Close one and try again.',
  'agent-exited': 'The Harness process exited unexpectedly. Try again.',
}

/** An add's failure as a row shows it: a short label in place, and what to do behind hover. */
type AddFailureCopy = Record<string, { label: string; detail: string }>

/**
 * Why adding another computer did not work (设置 › 电脑), by the code the desktop app's main process gives
 * (computers.cjs, remote-proxy.cjs, ssh-computers.cjs, main.cjs). The subject is 「那台电脑」, the computer being added:
 * the catalog above speaks of 「这台 Mac」 for some of the same codes (presence-unavailable, tls-not-configured).
 */
const ADD_FAILURES = defineCopy<AddFailureCopy>(
  {
    'invalid-link': { label: '剪贴板里没有链接', detail: '在那台电脑的 Latch 里打开 设置 › 设备，点「复制链接」，再回来粘贴。' },
    'invalid-file': { label: '不是连接文件', detail: `选择那台电脑上 ${LATCH_COMMAND} device invite --code-file 写出的文件。` },
    'file-unreadable': { label: '读不到文件', detail: '确认文件还在、这台 Mac 能读取它，再选一次。' },
    busy: { label: '另一个对话框开着', detail: '先关掉它再试。' },
    'add-busy': { label: '正在添加其他电脑', detail: '等它完成或取消后再试。' },
    'computers-read-only': { label: '列表只能查看', detail: '打不开其他电脑的设备凭据。检查后重新打开 Latch。' },
    'too-many-computers': { label: '电脑已达上限', detail: '先移除一台再添加。' },
    'computer-self': { label: '这是这台 Mac', detail: '这个链接来自这台 Mac 自己。请在其他电脑上复制链接。' },
    'computer-added': { label: '已经添加过', detail: '这台电脑已在列表里。' },
    'computer-refused': { label: '没有添加', detail: '这台电脑已在列表里，或链接来自这台 Mac 自己。' },
    offline: { label: '连不上', detail: '连不上那台电脑的 HTTPS 地址。确认它已开机、Latch 在运行，并且这台 Mac 能访问那个地址。' },
    'cert-error': { label: '证书不受信任', detail: '那台电脑的 HTTPS 证书不受这台 Mac 信任，或与地址不符。给它换一张受信任的证书。' },
    outdated: { label: 'Latch 版本较旧', detail: '先在那台电脑上更新 Latch。' },
    'wrong-host': { label: '身份无效', detail: '这个地址上的服务没有给出有效的 Latch 身份，已停止添加。' },
    'fingerprint-mismatch': { label: '密钥不一致', detail: '这台设备的密钥和那台电脑读到的不一致，已停止添加。重新复制链接再试。' },
    'invitation-invalid': { label: '链接已失效', detail: '链接过期或已用过。在那台电脑上重新复制链接。' },
    'invitation-required': { label: '需要新链接', detail: '在那台电脑上重新复制链接。' },
    'enrollment-expired': { label: '确认超时', detail: '那台电脑上没有及时确认。重新复制链接再试。' },
    'enrollment-cancelled': { label: '那边已取消', detail: '那台电脑上取消了这次添加。' },
    'add-expired': { label: '确认超时', detail: '那台电脑上没有及时确认。重新复制链接再试。' },
    'add-denied': { label: '对方拒绝', detail: '那台电脑拒绝了这台设备。' },
    'presence-unavailable': {
      label: '不能确认新设备',
      detail: '那台电脑没有启用确认功能。在那台电脑上启用确认，或直接通过 SSH 主机添加。',
    },
    'presence-busy': { label: '那边正在确认', detail: '那台电脑上另一个确认还没完成。先在那里完成或取消它，再试一次。' },
    'presence-blocked': { label: '那边暂时不能确认', detail: '那台电脑上有外部 Harness 的会话正在运行或需要你处理，结束后再试。' },
    'presence-cooldown': { label: '稍后再试', detail: '那台电脑上连续取消了确认，过几分钟再试。' },
    'rate-limited': { label: '请求太频繁', detail: '稍后再试。' },
    'add-failed': { label: '没有添加', detail: '在那台电脑上重新复制链接后再试。' },
    'ssh-login': {
      label: '需要登录',
      detail: '那台电脑拒绝了这次 SSH 登录。检查密码或密钥口令后再试，或将密钥载入 ssh-agent。',
    },
    'ssh-host-key-unknown': {
      label: '主机密钥未知',
      detail: '这台 Mac 还没有记下那台电脑的主机密钥。先在终端里用 ssh 连接它一次，核对并接受密钥。',
    },
    'ssh-host-key-changed': {
      label: '主机密钥变了',
      detail: '那台电脑的主机密钥和这台 Mac 记下的不同：可能重装过，也可能有人冒充。先在终端里查明原因，不要直接删掉旧记录。',
    },
    'ssh-refused': {
      label: '拒绝了 SSH',
      detail: '那台电脑在线，但没有接受 SSH 连接。如果它是 Mac，请在那台电脑打开「系统设置 › 通用 › 共享 › 远程登录」后再试。',
    },
    'ssh-unreachable': { label: '连不上', detail: '经 SSH 连不上那台电脑。检查它是否开机、在同一网络，以及 SSH 配置里的地址。' },
    'ssh-forward-failed': {
      label: 'SSH 转发被拒绝',
      detail: '那台电脑的 SSH 服务关闭了端口转发（AllowTcpForwarding）。在它的 sshd_config 里开启转发，或为那台电脑的 Latch 配置 HTTPS。',
    },
    'ssh-target-invalid': {
      label: 'SSH 地址无效',
      detail: '填写主机别名或 user@host（指定端口时写成 user@host:2222）。',
    },
    'ssh-timeout': { label: '没有回应', detail: '那台电脑没有及时回应。' },
    'ssh-latch-missing': {
      label: '找不到 latch',
      detail:
        '经 ssh 运行的 shell 在 PATH 上找不到 latch。如果它是 Mac，请把 Latch.app 放入「应用程序」，或在那台电脑的 设置 › 通用 里点「链接 latch」。',
    },
    'ssh-host-unavailable': {
      label: 'Latch 没有运行',
      detail: '请重新连接或在远端运行 latch host start。启动失败时检查端口和远端的 host.log。',
    },
    'ssh-no-https': {
      label: '没有 HTTPS 地址',
      detail: '那台电脑的 Latch 还没有配置 HTTPS 入口，其他电脑连不进去。先在那台电脑上配置 HTTPS。',
    },
    'ssh-invite-failed': {
      label: '没能生成链接',
      detail: `那台电脑的 Latch 拒绝生成链接。在那台电脑上运行 ${LATCH_COMMAND} device invite --code-file <文件> 查看原因。`,
    },
    'ssh-failed': { label: '没有取回链接', detail: '没能经 SSH 取得那台电脑的链接。在那台电脑上复制链接，再回来粘贴。' },
    'ssh-unsupported': {
      label: '需手动安装',
      detail: '自动安装支持 x64 和 arm64 的 Linux。请检查 tar、gzip、sha256sum 和账号的目录权限，或手动安装 Latch。',
    },
    'ssh-package': { label: '安装包不可用', detail: '请更新这台 Mac 上的 Latch，或在 Linux 上手动安装对应版本的 CLI。' },
    'ssh-runtime-incompatible': { label: 'Node.js 过旧', detail: '请在远端切换到受支持的 Node.js 版本，例如 24.22.1，然后重新连接。' },
    'ssh-runtime-missing': {
      label: 'Node.js 不可用',
      detail: '检查安装 Latch 时使用的 Node.js 目录是否仍在。恢复兼容版本后重新连接。',
    },
    'ssh-runtime': { label: 'Node.js 准备失败', detail: '请检查这台 Mac 到 nodejs.org 的网络，或先在远端安装兼容版本的 Node.js。' },
    'ssh-install-conflict': {
      label: '已有其他安装',
      detail: '请用原来的方式更新远端 latch 命令，然后运行 latch host restart。原有文件已保留。',
    },
    'ssh-integrity': { label: '安装包校验失败', detail: '传输的文件不完整，未启用此版本。检查网络后重试。' },
    'ssh-install-failed': { label: '未能安装', detail: '检查远端用户目录的可用空间和执行权限，然后重新连接。' },
    'ssh-host-busy': { label: '远端仍在工作', detail: '等任务和审批完成，关闭终端和端口转发后再更新。' },
    'ssh-newer-version': { label: '已保留远端版本', detail: '远端版本较新，或无法安全比较版本。请先更新这台 Mac 的 Latch。' },
    'ssh-port-changed': {
      label: '远端端口已变更',
      detail: '配对已保留。等任务结束后，在远端执行 latch stop，再在这里点“重新登录”，即可使用原端口。',
    },
    'ssh-restart-required': { label: '远端需重启', detail: '请先在远端运行 latch host restart，等启动完成后重新连接。' },
    'ssh-paired-offline': { label: '已配对，待重连', detail: '请在电脑列表中点“重新登录”，无需再次添加电脑。' },
    'ssh-host-unknown': { label: '主机已不在配置里', detail: '这个 SSH 主机已不在 ~/.ssh/config 里。' },
  },
  {
    'invalid-link': {
      label: 'No link on the clipboard',
      detail: 'On that computer, open Settings › Devices in Latch and select Copy link, then come back and paste.',
    },
    'invalid-file': {
      label: 'Not a connection file',
      detail: `Choose the file that ${LATCH_COMMAND} device invite --code-file wrote on that computer.`,
    },
    'file-unreadable': {
      label: 'Couldn’t read the file',
      detail: 'Check that the file is still there and this Mac can read it, then choose it again.',
    },
    busy: { label: 'Another dialog is open', detail: 'Close it and try again.' },
    'add-busy': { label: 'Adding another', detail: 'Wait for it to finish, or cancel it, then try again.' },
    'computers-read-only': {
      label: 'List is read-only',
      detail: 'The device credentials for other computers could not be opened. Check them and reopen Latch.',
    },
    'too-many-computers': { label: 'Limit reached', detail: 'Remove a computer before adding another.' },
    'computer-self': { label: 'This is this Mac', detail: 'This link came from this Mac. Copy a link on the other computer.' },
    'computer-added': { label: 'Already added', detail: 'This computer is already in the list.' },
    'computer-refused': { label: 'Not added', detail: 'This computer is already in the list, or the link came from this Mac.' },
    offline: {
      label: 'Unreachable',
      detail: 'Couldn’t reach that computer’s HTTPS address. Check that it is on, Latch is running, and this Mac can reach the address.',
    },
    'cert-error': {
      label: 'Untrusted certificate',
      detail: 'This Mac does not trust that computer’s HTTPS certificate, or it does not match the address. Give it a trusted certificate.',
    },
    outdated: { label: 'Latch is outdated', detail: 'Update Latch on that computer first.' },
    'wrong-host': { label: 'Invalid identity', detail: 'The service at this address gave no valid Latch identity. Adding stopped.' },
    'fingerprint-mismatch': {
      label: 'Key mismatch',
      detail: 'This device’s key does not match what that computer read. Adding stopped. Copy a new link and try again.',
    },
    'invitation-invalid': { label: 'Link expired', detail: 'The link has expired or was already used. Copy a new link on that computer.' },
    'invitation-required': { label: 'New link needed', detail: 'Copy a new link on that computer.' },
    'enrollment-expired': { label: 'Timed out', detail: 'No one confirmed on that computer in time. Copy a new link and try again.' },
    'enrollment-cancelled': { label: 'Cancelled there', detail: 'Adding was cancelled on that computer.' },
    'add-expired': { label: 'Timed out', detail: 'No one confirmed on that computer in time. Copy a new link and try again.' },
    'add-denied': { label: 'Declined', detail: 'That computer declined this device.' },
    'presence-unavailable': {
      label: 'Can’t confirm devices',
      detail: 'Device confirmation is turned off on that computer. Enable confirmation there, or add it directly over SSH below.',
    },
    'presence-busy': {
      label: 'Confirming another',
      detail: 'Another confirmation on that computer is not finished. Finish or cancel it there, then try again.',
    },
    'presence-blocked': {
      label: 'Can’t confirm now',
      detail: 'A session with an external Harness is running or needs you on that computer. Try again once it ends.',
    },
    'presence-cooldown': {
      label: 'Try again later',
      detail: 'Confirmations were cancelled several times on that computer. Try again in a few minutes.',
    },
    'rate-limited': { label: 'Too many requests', detail: 'Try again shortly.' },
    'add-failed': { label: 'Not added', detail: 'Copy a new link on that computer and try again.' },
    'ssh-login': {
      label: 'Sign-in needed',
      detail: 'That computer refused the SSH sign-in. Check the password or key passphrase and try again, or load the key into ssh-agent.',
    },
    'ssh-host-key-unknown': {
      label: 'Unknown host key',
      detail:
        'This Mac hasn’t recorded that computer’s host key yet. Connect to it once with ssh in Terminal, check the key and accept it.',
    },
    'ssh-host-key-changed': {
      label: 'SSH host key changed',
      detail:
        'That computer’s host key differs from the one this Mac recorded: it may have been reinstalled, or something may be impersonating it. Find out why in Terminal first; don’t just delete the old entry.',
    },
    'ssh-refused': {
      label: 'SSH refused',
      detail:
        'That computer is reachable, but refused the SSH connection. On a Mac, turn on System Settings › General › Sharing › Remote Login there and try again.',
    },
    'ssh-unreachable': {
      label: 'Unreachable',
      detail: 'Couldn’t reach that computer over SSH. Check that it’s on, on the same network, and the address in your SSH config.',
    },
    'ssh-forward-failed': {
      label: 'SSH forwarding refused',
      detail:
        'That computer’s SSH server refused port forwarding (AllowTcpForwarding). Enable forwarding in sshd_config there, or set up HTTPS on its Latch.',
    },
    'ssh-target-invalid': {
      label: 'Invalid SSH address',
      detail: 'Enter a host alias or user@host (or user@host:2222 for a custom port).',
    },
    'ssh-timeout': { label: 'No response', detail: 'That computer didn’t answer in time.' },
    'ssh-latch-missing': {
      label: 'No latch command',
      detail:
        'The shell ssh runs on that computer can’t find latch on its PATH. On a Mac, move Latch.app to Applications, or link the command line in Settings › General there.',
    },
    'ssh-host-unavailable': {
      label: 'Latch isn’t running',
      detail: 'Reconnect or run latch host start on that computer. If it fails, check the port and the remote host.log.',
    },
    'ssh-no-https': {
      label: 'No HTTPS address',
      detail: 'Latch on that computer has no HTTPS entry yet, so other computers can’t connect. Set up HTTPS there first.',
    },
    'ssh-invite-failed': {
      label: 'Couldn’t make a link',
      detail: `Latch on that computer refused to make a link. Run ${LATCH_COMMAND} device invite --code-file <file> there to see why.`,
    },
    'ssh-failed': {
      label: 'No link returned',
      detail: 'Couldn’t get a link from that computer over SSH. Copy a link on that computer, then come back and paste.',
    },
    'ssh-unsupported': {
      label: 'Install manually',
      detail: 'Automatic setup requires x64 or arm64 Linux, tar, gzip, sha256sum and a writable home directory.',
    },
    'ssh-package': { label: 'Package unavailable', detail: 'Update Latch on this Mac or manually install the matching CLI on Linux.' },
    'ssh-runtime-incompatible': {
      label: 'Unsupported Node.js',
      detail: 'Switch to a supported Node.js release on the remote computer, such as 24.22.1, then reconnect.',
    },
    'ssh-runtime-missing': {
      label: 'Remote Node.js missing',
      detail: 'Check the Node.js path used to install Latch. Restore a compatible version and reconnect.',
    },
    'ssh-runtime': {
      label: 'Node.js setup failed',
      detail: 'Check access to nodejs.org on this Mac or install a compatible Node.js on Linux.',
    },
    'ssh-install-conflict': {
      label: 'Existing installation',
      detail:
        'Update the remote latch command with its original installation method, then run latch host restart. Existing files were kept.',
    },
    'ssh-integrity': {
      label: 'Package check failed',
      detail: 'The transferred package failed verification and was not activated. Check the connection and retry.',
    },
    'ssh-install-failed': {
      label: 'Install failed',
      detail: 'Check available space and execute permissions in the remote home directory, then reconnect.',
    },
    'ssh-newer-version': {
      label: 'Kept the remote version',
      detail: 'The remote version is newer or can’t be compared safely. Update Latch on this Mac first.',
    },
    'ssh-host-busy': {
      label: 'Remote computer is busy',
      detail: 'Finish pending work and approvals, then close terminals and port forwards before updating.',
    },
    'ssh-port-changed': {
      label: 'Remote port changed',
      detail:
        'Pairing was kept. Finish pending work, run latch stop on the remote computer, then choose Sign in again here to use the original port.',
    },
    'ssh-restart-required': { label: 'Restart needed', detail: 'Run latch host restart on the remote computer, then reconnect.' },
    'ssh-paired-offline': { label: 'Paired, offline', detail: 'Choose Sign in again for this computer. You do not need to pair it again.' },
    'ssh-host-unknown': { label: 'No longer in config', detail: 'This SSH host is no longer in ~/.ssh/config.' },
  },
)

const ADD_FAILURE_FALLBACK = defineCopy({ label: '没有添加' }, { label: 'Not added' })

/**
 * An add's failure for the row that started it (设置 › 电脑): the catalog's label and what to do for a known code;
 * otherwise 「没有添加」 with `describeFailure`'s sentence for the code.
 */
export function describeAddFailure(code: string): { label: string; detail: string } {
  if (Object.hasOwn(ADD_FAILURES, code)) {
    const { label, detail } = ADD_FAILURES[code]!
    return { label, detail }
  }
  return { label: ADD_FAILURE_FALLBACK.label, detail: describeFailure(0, code) }
}

/** The codes `describeAddFailure` has its own words for. */
export const ADD_FAILURE_CODES: readonly string[] = Object.keys(ADD_FAILURES)
