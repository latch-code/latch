import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AGENT_ROOM_LIMITS,
  BUILTIN_MODES,
  BUILTIN_MODE_TIERS,
  LADDER_MODE,
  ROOM_NO_REPLY_TEXT,
  isValidUserTokenBoundary,
  resolveMentionDispatchTargets,
  roomDefaultResponders,
  roomRepliesOf,
  unknownRoomAddress,
  modeScopes,
  type AgentRoomActiveSpeaker,
  type AgentRoomControl,
  type AgentRoomCreate,
  type AgentRoomDetail,
  type AgentRoomFileRef,
  type AgentRoomFiles,
  type AgentRoomHandoff,
  type AgentRoomLiveEvent,
  type AgentRoomMember,
  type AgentRoomMessage,
  type AgentRoomNotificationMode,
  type AgentRoomPatch,
  type AgentRoomPlan,
  type AgentRoomPost,
  type AgentRoomRemoteDispatchRef,
  type AgentRoomRemoteStatus,
  type AgentRoomReplies,
  type AgentRoomReplyMode,
  type AgentRoomSteer,
  type AgentRoomSummary,
  type AgentRoomWorktreesSummary,
  type AppSnapshot,
  type ComputerAgent,
  type ComputerSummary,
  type CustomAgent,
  type CustomAgentSummary,
  type DeviceScope,
  type HarnessInfo,
  type ModelRef,
  type TaskSummary,
  type WorktreeBatchRemovalResult,
} from '@latch-code/protocol'
import { findHarness } from '../../composerChoice.ts'
import { ApiError, errorMessage, newRequestId, type HostApi } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy } from '../../core/i18n.ts'
import { onAgentRoomLive } from '../../core/roomEvents.ts'
import type { ShellComputers } from '../../core/shell.ts'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import { listedAgents } from '../model.ts'
import { currentAgentDataAuthority, registerAgentDataCache } from '../useAgentData.ts'

export const ROOM_COPY = defineCopy(
  {
    rooms: '聊天室',
    newRoom: '新建聊天室',
    newRoomTitle: '新建聊天室',
    roomName: '名称（选填）',
    untitledRoom: '新聊天室',
    project: '关联项目',
    noProject: '不关联项目',
    worktreeModeLabel: '目录隔离方式',
    worktreeModeShared: '共享项目目录',
    worktreeModeSharedHint: '都在项目目录里改。',
    worktreeModeIsolated: '每位成员独立工作树',
    worktreeModeIsolatedSingle: '改代码时各用一份工作树。',
    worktreeModeIsolatedMulti: (gitCount: number, nonGitCount: number) =>
      nonGitCount > 0
        ? `改代码时在 ${gitCount} 个仓库各建工作树，另 ${nonGitCount} 个非 Git 目录仍共享。`
        : `改代码时在 ${gitCount} 个仓库各建工作树。`,
    worktreeModeUnavailable: '该项目暂无可用 Git 仓库，将以共享目录模式启动。',
    worktreeSwitchedOn: '已开启独立工作树，成员下一轮在新会话里继续',
    worktreeSwitchedOff: '已切换为共享项目目录，成员下一轮在新会话里继续',
    roomWorktreesCount: (n: number) => `${n} 仓`,
    manageWorktrees: '释放工作树…',
    members: '成员',
    membersHint: '选择这台电脑或其他电脑上的 Agent。之后也可以在聊天室里 @ 其他成员加入。',
    firstReplies: (name: string) => `不 @ 时由最先选中的 ${name} 回应，之后可以在聊天室设置里改。`,
    roomFull: (limit: number) => `聊天室最多 ${limit} 位成员，已经满了。先移出一位，才能再加。`,
    waitingBelow: (count: number) => (count > 1 ? `${count} 位成员需要你` : '有成员需要你'),
    notificationsLabel: '消息提醒',
    notifyAll: '全部完成',
    notifyMentions: '仅需处理',
    notifyMute: '免打扰',
    repliesLabel: '默认谁回应',
    repliesOne: '一位成员',
    repliesAll: '所有成员',
    repliesMentions: '只有被 @ 的',
    repliesPick: '默认回应的成员',
    repliesOneHint: (name: string) => `没有 @ 任何人的消息由 ${name} 回应。`,
    repliesAllHint: '没有 @ 任何人的消息由这台电脑上的成员同时回应。',
    repliesMentionsHint: '没有 @ 任何人的消息只发到聊天室，没有成员会回应。',
    relayLimit: '连续自动回应上限',
    relayTurns: (n: number) => `${n} 轮`,
    create: '开始聊天',
    creating: '正在创建…',
    cancel: '取消',
    deleteRoom: '删除聊天室',
    deleteRoomTitle: (title: string) => `删除「${title}」？`,
    deleteRoomMessage: '聊天记录与聊天室里的临时执行会话会一并清理。',
    confirmProjectTitle: '切换关联项目？',
    confirmWorktreeOnTitle: '开启独立工作树？',
    confirmWorktreeOffTitle: '改用共享项目目录？',
    confirmResetMessage: '正在回应的成员会立即停止。所有成员下一轮在新会话里开始，只带最近的聊天记录，各自之前会话里的上下文不再带入。',
    confirmResetAction: '确认切换',
    confirmRemoveTitle: (name: string) => `把 ${name} 移出聊天室？`,
    confirmRemoveMessage: '它正在回应的这一轮会立即停止，它在这个聊天室里的会话会被清理。聊天记录保留。',
    confirmRemoveAction: '移出',
    renameRoom: '重命名',
    roomTitleField: '聊天室名称',
    clickToRename: '点击重命名',
    roomActions: (title: string) => `${title} 的操作`,
    moreRoomActions: (title: string) => `更多操作：${title}`,
    memberCount: (n: number) => `${n} 位成员`,
    moreActions: '聊天室设置',
    pause: '暂停自动回应',
    resume: '恢复自动回应',
    pausedTag: '已暂停自动回应',
    heldTag: '本轮接力已停，点此恢复',
    stop: '停止',
    stopAll: '停止全部',
    continueLimit: '继续对话',
    limitBannerTitle: (limit: number) => `Agent 已连续回应 ${limit} 轮`,
    limitBannerBody: '已暂停自动回应以防空转。你可以直接发消息，或点右侧继续。',
    viewProcess: '查看过程',
    stepsCount: (n: number) => `已执行 ${n} 步`,
    switchHarness: '更换运行方式',
    switchPermission: '权限',
    permissionUpdated: '已调整成员权限',
    openSession: '在 Code 打开',
    files: '文件',
    roomFiles: '聊天室文件',
    sidePanel: '聊天室侧边面板',
    viewMode: '视图模式',
    addMember: '管理成员',
    membersWork: '聊天室里成员自己动手，不派活；要派活到它的对话里说。',
    openChat: '打开它的对话',
    autoInviteTag: '提及后加入',
    composerNoMembers: '聊天室还没有成员，点右上角添加成员或 @ 提及 Agent…',
    composerTo: (name: string) => `发消息给 ${name}…`,
    composerAll: '发消息给所有成员…',
    composerInterrupt: '发消息，@ 点名成员，# 引用代码会话…',
    send: '发送',
    interruptSend: '打断并发送',
    interruptTitle: '打断当前回应？',
    interruptedChanged: '回应或消息已变化，请返回核对。',
    waitInstead: '继续等待',
    responderOne: (name: string) => `由 ${name} 回应`,
    mentionHint: '发消息，@ 点名请成员回应…',
    postOnly: '仅发到聊天室，没有成员会回应。@ 一位成员请它回应',
    busyRelay: '点名的成员还在回应。请等本轮结束，或只点名一位成员补充。',
    responderAll: '所有成员同时回应',
    responderParallel: (names: readonly string[]) => `${names.join('、')} 同时回应`,
    addressed: (names: readonly string[]) => '发给 ' + names.join('、'),
    responderWaits: (names: readonly string[]) => `${names.join('、')} 正在回应，忙完后再回应这条消息`,
    remoteNoFiles: '其他电脑上的成员还收不到附件。请 @ 这台电脑上的成员，或移除附件。',
    ambiguousAddress: (name: string) => '有多位 @' + name + '。请从点名列表选择一位，或指定回应人。',
    unknownAddress: (name: string) => '找不到 @' + name + '。请选择成员，或移除点名。',
    responderInterrupts: (names: readonly string[]) => `会打断 ${names.join('、')} 当前的回应，已写出的内容会保留`,
    steerInstead: '补充，不打断',
    speaking: (name: string) => `${name} 正在回应…`,
    speakingMany: (count: number) => `${count} 位成员正在回应…`,
    sendingHint: '正在发送…',
    processTitle: (name: string) => `${name} · 执行过程`,
    closePanel: '关闭',
    openSidePanel: '展开侧边面板',
    closeSidePanel: '收起侧边面板',
    drawerWidth: '调整右侧面板宽度',
    previewWidth: '调整预览窗口宽度',
    previewHeight: '调整预览窗口高度',
    expandPreview: '铺满',
    restorePreview: '还原',
    viewStructured: '步骤',
    viewChanges: '改动',
    viewLogs: '日志',
    noChanges: '该成员暂未修改项目文件。',
    emptyDiff: '（二进制、受限或无文本差异）',
    changesSummary: (files: number) => `${files} 个文件变动`,
    steerPlaceholder: (name: string) => `只对 ${name} 补充一句…`,
    steerSend: '补充',
    steerSent: '已发给当前成员继续执行',
    fromSpeaker: (speaker: string) => `收到 · ${speaker}`,
    response: '回应',
    receivedMessage: '收到消息',
    system: '系统',
    user: '用户',
    turnContext: '本轮对话上下文',
    yourNote: '你的补充',
    noProcess: '成员开始执行后，这里会显示它的操作记录。',
    inboxApproval: (count: number) => `${count} 项需要你审批`,
    inboxQuestion: (count: number) => `${count} 个问题需要你回答`,
    inboxLimit: '连续回应已暂停',
    inboxFailed: '回应失败',
    projectSwitched: '已更新关联项目',
    handoffDone: '已更换运行方式',
    roomDeleted: '已删除聊天室',
    roomMissing: '找不到这个聊天室',
    roomMissingHint: '它可能已被删除。',
    backToList: '返回',
    noAvailableAgents: '还没有可用的 Agent。',
    emptyNoMembers: '聊天室里的成员都已移出。点右上角添加成员，或直接 @ 一位 Agent 让它加入。',
    loadFailed: '读取聊天室失败',
    loadingRoom: '正在加载聊天室…',
    syncFailed: '同步聊天室更新失败',
    unknownSendTitle: '发送结果未确认，Latch 可能已在处理。',
    unknownSendHint: '先同步状态，或用原请求重试。放弃核对不会撤回已送达的消息。',
    unknownSendCheck: '请同步后核对原消息。原内容不可用或聊天室已变更，无法直接重试。放弃核对不会撤回消息。',
    unknownSendRetry: '重试同一次提交',
    unknownSendSync: '同步状态',
    unknownSendDiscard: '放弃',
    sendingUnknownHint: '结果未知 · 等待确认',
    retry: '重试',
    loadUiFailed: '交互视图载入失败。',
    replyAction: '引用',
    you: '你',
    attachmentExcerpt: (name: string) => `[附件] ${name}`,
    attachmentsExcerpt: (count: number) => `[${count} 个附件]`,
    replyingTo: (name: string) => `引用 ${name}`,
    jumpToQuoted: '跳转到原消息',
    relayedFrom: (name: string) => `接 ${name} 的接力`,
    jumpToRelaySource: '跳转到接力的那条消息',
    earlierMessage: '较早消息',
    quotedUnavailable: '找不到对应的原消息',
    loadOlder: '加载更早消息',
    trimmedHistory: (limit: number) => `聊天室只保留最近 ${limit} 条消息，更早的已经不在这里。`,
    loadingOlder: '正在加载…',
    membersGroup: '成员',
    remoteGroup: '其他电脑',
    filesGroup: '项目文件',
    emptyPrompt: (line: string) => `直接发消息：${line}`,
    emptyPick: '@ 一位成员就换它来回应。',
    emptySeveral: '@ 多位成员时，他们会同时回应。',
    waitingRelay: (to: string, from: string) => `${to} 忙完后会接 ${from} 的接力`,
    waitingPost: (to: string) => `${to} 忙完后会回应你的消息`,
    mentionPick: '提及成员、文件或会话',
    currentEngine: '当前',
    thisComputer: '这台电脑',
    remoteComputer: '其他电脑',
    remoteOffline: '其他电脑离线',
    remoteConnecting: '正在连接其他电脑…',
    remoteOfflineAutoHint: '其他电脑离线，重新连线后将自动发送',
    remoteStopping: '正在停止…',
    remoteUnpaired: '未配对的电脑',
    remotePrepared: '待发送',
    remoteUnknown: '未确认送达',
    remoteRunning: '执行中',
    remoteWaitingApproval: '需要你审批',
    remoteCompleted: '已完成',
    remoteFailed: '执行失败',
    remoteUndelivered: '没有送达',
    remoteCancelled: '已取消',
    remoteInterrupted: '执行中断',
    remoteDesktopOnly: '请在桌面端发送或查看其他电脑的进度',
    remoteDispatching: '正在发送到其他电脑…',
    remoteSendNow: '发送到其他电脑',
    remoteRefresh: '刷新状态',
    remoteOpenResult: (name: string) => `在 ${name} 上查看结果`,
    remoteOpenApproval: (name: string) => `在 ${name} 上审批`,
    remoteOpenTurn: (name: string) => `在 ${name} 上查看`,
    remoteOpenProcess: (name: string) => `在 ${name} 上查看过程`,
    remoteRelayBanner: '由这台电脑上的成员 @ 接力',
    syncRemoteRepliesLabel: '同步其他电脑的回复正文',
    syncRemoteRepliesHint: '开启后，其他电脑上的成员完成的脱敏回复会直接显示在聊天室里，这台电脑上的成员可以接着接力。',
    syncRemoteRepliesOn: '已开启其他电脑的回复正文同步',
    syncRemoteRepliesOff: '已关闭其他电脑的回复正文同步',
    openRemoteComputer: '在其他电脑上打开',
    dispatchTitle: (count: number) => `并行协作 · ${count} 项任务`,
    dispatchMultiHost: (hosts: number) => `跨 ${hosts} 台电脑`,
    dispatchRunningSummary: (running: number, done: number) => `${running} 进行中 · ${done} 已完成`,
    dispatchApprovalSummary: (count: number) => `${count} 项需要你审批`,
    dispatchDoneSummary: '全部完成',
    dispatchSynthesize: '汇总结果',
    dispatchSynthesizeDraft: (who: string, names: string) => `@${who} 请基于上方 ${names} 的并行结果汇总结论、冲突点与下一步行动。`,
    processFoldSummary: (steps: number, names: string) => `经过 ${steps} 步协作 · ${names}`,
    processFoldSummaryPlain: (steps: number) => `经过 ${steps} 步协作`,
    processFoldApproval: '需要你审批',
    processFoldQuestion: '需要你回答',
    processFoldFailed: '有步骤未完成',
    processFoldStuck: '可能卡住',
    expandProcess: '查看过程',
    collapseProcess: '收起过程',
    continueHold: '继续',
    gatheredRound: '收拢同批结论',
    deliveryChanges: (files: number) => `修改了 ${files} 个文件`,
    viewDiff: '查看改动',
    copy: '复制',
    showAll: '显示全部',
    showLess: '收起',
    sessionPick: '引用代码会话 (#)',
    removeRef: '移除引用',
    sessionsGroup: '代码会话',
    sessionStatusWaiting: '需要你',
    sessionStatusRunning: '运行中',
    sessionStatusFailed: '失败',
    sessionStatusIdle: '空闲',
    codeSessionBadge: '代码会话',
    noCodeChanges: '该代码会话暂未修改项目文件。',
    noMatchingSessions: (query: string) => `没有匹配「${query}」的代码会话`,
    noAvailableSessions: '暂无可引用的代码会话',
    retryCreateSameRequest: '按原请求重试',
    discardCreateAttempt: '放弃重填',
    discardCreateWarning: '这个聊天室可能已经创建。放弃后会清除本机的请求记录，重新创建可能出现重复的聊天室。',
    confirmDiscardCreate: '确认放弃',
    remoteCustomOnly: '只能发给其他电脑上的自建 Agent',
    remoteNeedsRun: '缺少该电脑的运行权限（run）',
    remoteRequiresUpdate: '更新该电脑上的 Latch 后才能把消息发给它的 Agent',
    remoteNotReady: '其他电脑上的 Agent 未就绪',
    checkCreateLater: '稍后核对',
    retryCreateAccess: '原请求已保留。请在这台电脑的「设置 › 设备」恢复运行权限和全部数据访问，再按原请求重试。',
    frozenCreateNotice: '还没确认聊天室是否已创建。按原请求重试可以找回已建的聊天室，避免重复创建。',
  },
  {
    rooms: 'Chat rooms',
    newRoom: 'New chat room',
    newRoomTitle: 'New chat room',
    roomName: 'Name (optional)',
    untitledRoom: 'New chat room',
    project: 'Project',
    noProject: 'No project',
    worktreeModeLabel: 'Workspace isolation',
    worktreeModeShared: 'Shared project folder',
    worktreeModeSharedHint: 'Everyone edits in the project folder.',
    worktreeModeIsolated: 'Isolated worktree per member',
    worktreeModeIsolatedSingle: 'Each member edits code in its own worktree.',
    worktreeModeIsolatedMulti: (gitCount: number, nonGitCount: number) =>
      nonGitCount > 0
        ? `Each member edits code in its own worktrees across ${gitCount} repos. Folders without Git (${nonGitCount}) stay shared.`
        : `Each member edits code in its own worktrees across ${gitCount} repos.`,
    worktreeModeUnavailable: 'No Git repository found in this project; members will share the project folder.',
    worktreeSwitchedOn: 'Isolated worktrees on. Members continue in new sessions next turn',
    worktreeSwitchedOff: 'Shared project folder on. Members continue in new sessions next turn',
    roomWorktreesCount: (n: number) => `${n} repos`,
    manageWorktrees: 'Release worktrees…',
    members: 'Members',
    membersHint: 'Pick Agents on this computer or your other computers. You can @mention any other Agent later to bring them in.',
    firstReplies: (name: string) => `${name}, picked first, answers messages that @ nobody. Change this in Room settings.`,
    roomFull: (limit: number) => `A chat room holds ${limit} members and this one is full. Remove one to add another.`,
    waitingBelow: (count: number) => (count > 1 ? `${count} members need you` : 'A member needs you'),
    notificationsLabel: 'Notifications',
    notifyAll: 'All rounds',
    notifyMentions: 'Needs me',
    notifyMute: 'Muted',
    repliesLabel: 'Who answers by default',
    repliesOne: 'One member',
    repliesAll: 'All members',
    repliesMentions: 'Only when @mentioned',
    repliesPick: 'Default responder',
    repliesOneHint: (name: string) => `${name} answers messages that @ nobody.`,
    repliesAllHint: 'Every member on this computer answers messages that @ nobody, at the same time.',
    repliesMentionsHint: 'Messages that @ nobody are only posted. No member answers.',
    relayLimit: 'Auto-reply turn cap',
    relayTurns: (n: number) => `${n} turns`,
    create: 'Start chatting',
    creating: 'Creating…',
    cancel: 'Cancel',
    deleteRoom: 'Delete chat room',
    deleteRoomTitle: (title: string) => `Delete “${title}”?`,
    deleteRoomMessage: 'The room messages and its backing sessions will be removed.',
    confirmProjectTitle: 'Switch the project?',
    confirmWorktreeOnTitle: 'Turn on isolated worktrees?',
    confirmWorktreeOffTitle: 'Use the shared project folder?',
    confirmResetMessage:
      'Members that are answering stop now. Every member starts its next turn in a new session with only the recent chat; what each one knew in its earlier session is not carried over.',
    confirmResetAction: 'Switch',
    confirmRemoveTitle: (name: string) => `Remove ${name} from this chat room?`,
    confirmRemoveMessage: 'The turn it is answering stops now and its session in this room is cleared. The chat history stays.',
    confirmRemoveAction: 'Remove',
    renameRoom: 'Rename',
    roomTitleField: 'Chat room name',
    clickToRename: 'Click to rename',
    roomActions: (title: string) => `Actions for ${title}`,
    moreRoomActions: (title: string) => `More actions for ${title}`,
    memberCount: (n: number) => `${n} members`,
    moreActions: 'Room settings',
    pause: 'Pause auto-replies',
    resume: 'Resume auto-replies',
    pausedTag: 'Auto-replies paused',
    heldTag: 'Relays held this round. Resume',
    stop: 'Stop',
    stopAll: 'Stop all',
    continueLimit: 'Continue',
    limitBannerTitle: (limit: number) => `Agents replied ${limit} turns in a row`,
    limitBannerBody: 'Paused to prevent loops. Send a message or continue from here.',
    viewProcess: 'Details',
    stepsCount: (n: number) => `${n} steps`,
    switchHarness: 'Change how it runs',
    switchPermission: 'Permissions',
    permissionUpdated: 'Member permissions updated',
    openSession: 'Open in Code',
    files: 'Files',
    roomFiles: 'Room files',
    sidePanel: 'Room panel',
    viewMode: 'View mode',
    addMember: 'Members',
    membersWork: 'Members do the work here themselves and cannot dispatch tasks. To dispatch, open the Agent’s own chat.',
    openChat: 'Open its chat',
    autoInviteTag: 'Joins on @',
    composerNoMembers: 'No members in this room. Add one above or @mention an Agent…',
    composerTo: (name: string) => `Message ${name}…`,
    composerAll: 'Message all members…',
    composerInterrupt: 'Message, @ to mention a member, # to link a session…',
    send: 'Send',
    interruptSend: 'Interrupt and send',
    interruptTitle: 'Interrupt the current reply?',
    interruptedChanged: 'The reply or draft changed. Go back and check before sending.',
    waitInstead: 'Keep waiting',
    responderOne: (name: string) => `${name} will answer`,
    mentionHint: 'Post a message, @mention members to ask for a reply…',
    postOnly: 'Posted to the room only; no member will answer. @mention one to ask it',
    busyRelay: 'A named member is still replying. Wait for the turn to finish, or mention just one member to add to it.',
    responderAll: 'All members will answer at the same time',
    responderParallel: (names: readonly string[]) => `${names.join(', ')} will answer at the same time`,
    addressed: (names: readonly string[]) => 'Send to ' + names.join(', '),
    responderWaits: (names: readonly string[]) => `${names.join(', ')} is still answering and will take this up next`,
    remoteNoFiles: 'Members on other computers cannot receive attachments yet. @mention a member on this computer, or remove the files.',
    ambiguousAddress: (name: string) => 'More than one @' + name + ' matched. Pick a name from the list or choose responders.',
    unknownAddress: (name: string) => 'No match for @' + name + '. Select a member or remove the mention.',
    responderInterrupts: (names: readonly string[]) => `Interrupts ${names.join(', ')}; what they have written so far is kept`,
    steerInstead: 'Add without interrupting',
    speaking: (name: string) => `${name} is responding…`,
    speakingMany: (count: number) => `${count} agents responding…`,
    sendingHint: 'Sending…',
    processTitle: (name: string) => `${name} · Activity`,
    closePanel: 'Close',
    openSidePanel: 'Open side panel',
    closeSidePanel: 'Close side panel',
    drawerWidth: 'Resize details panel',
    previewWidth: 'Resize preview width',
    previewHeight: 'Resize preview height',
    expandPreview: 'Expand preview',
    restorePreview: 'Restore preview size',
    viewStructured: 'Steps',
    viewChanges: 'Changes',
    viewLogs: 'Logs',
    noChanges: 'No project file changes from this member yet.',
    emptyDiff: '(Binary, restricted, or no text diff)',
    changesSummary: (files: number) => `${files} changed file${files > 1 ? 's' : ''}`,
    steerPlaceholder: (name: string) => `Add a private note for ${name}…`,
    steerSend: 'Send',
    steerSent: 'Note sent directly to member',
    fromSpeaker: (speaker: string) => `From ${speaker}`,
    response: 'Response',
    receivedMessage: 'Received message',
    system: 'System',
    user: 'User',
    turnContext: 'Current turn context',
    yourNote: 'Your note',
    noProcess: 'Member activity appears here once they start working.',
    inboxApproval: (count: number) => (count > 1 ? `${count} approvals need you` : `${count} approval needs you`),
    inboxQuestion: (count: number) => (count > 1 ? `${count} questions need you` : `${count} question needs you`),
    inboxLimit: 'Auto-replies paused',
    inboxFailed: 'Turn failed',
    projectSwitched: 'Project updated',
    handoffDone: 'Now runs with the new choice',
    roomDeleted: 'Chat room deleted',
    roomMissing: 'Chat room not found',
    roomMissingHint: 'It may have been deleted.',
    backToList: 'Back',
    noAvailableAgents: 'No Agents available yet.',
    emptyNoMembers: 'This room has no members left. Add one from the top right, or @mention an Agent to invite them.',
    loadFailed: 'Could not load chat room',
    loadingRoom: 'Loading chat room…',
    syncFailed: 'Could not sync latest room updates',
    unknownSendTitle: 'Send outcome unconfirmed; Latch may still be processing it.',
    unknownSendHint: 'Sync to check or retry the original request. Discarding this check does not recall a delivered message.',
    unknownSendCheck:
      'Sync to check the original message. Its contents are unavailable or the room changed, so it cannot be retried. Discarding this check does not undo the send.',
    unknownSendRetry: 'Retry same send',
    unknownSendSync: 'Sync state',
    unknownSendDiscard: 'Discard',
    sendingUnknownHint: 'Outcome unknown · waiting to confirm',
    retry: 'Retry',
    loadUiFailed: 'Could not load the interactive view.',
    replyAction: 'Reply',
    you: 'You',
    attachmentExcerpt: (name: string) => `[Attachment] ${name}`,
    attachmentsExcerpt: (count: number) => `[${count} attachments]`,
    replyingTo: (name: string) => `Replying to ${name}`,
    jumpToQuoted: 'Jump to original message',
    relayedFrom: (name: string) => `Relayed by ${name}`,
    jumpToRelaySource: 'Jump to the message it took over',
    earlierMessage: 'Earlier message',
    quotedUnavailable: 'Original message not found',
    loadOlder: 'Load earlier messages',
    trimmedHistory: (limit: number) => `A chat room keeps its latest ${limit} messages. Earlier ones are no longer here.`,
    loadingOlder: 'Loading…',
    membersGroup: 'Members',
    remoteGroup: 'Other computers',
    filesGroup: 'Project files',
    emptyPrompt: (line: string) => `Just send a message: ${line}`,
    emptyPick: '@mention a member to have it answer instead. ',
    emptySeveral: 'Mention several members to get their replies at the same time.',
    waitingRelay: (to: string, from: string) => `${to} will take over from ${from} after its current reply`,
    waitingPost: (to: string) => `${to} will answer your message after its current reply`,
    mentionPick: 'Mention member, file, or session',
    currentEngine: 'Current',
    thisComputer: 'This computer',
    remoteComputer: 'Other computer',
    remoteOffline: 'Other computer offline',
    remoteConnecting: 'Connecting to the other computer…',
    remoteOfflineAutoHint: 'The other computer is offline; will send automatically when back online',
    remoteStopping: 'Stopping…',
    remoteUnpaired: 'Unpaired computer',
    remotePrepared: 'Ready to send',
    remoteUnknown: 'Delivery unconfirmed',
    remoteRunning: 'Running',
    remoteWaitingApproval: 'Needs your approval',
    remoteCompleted: 'Completed',
    remoteFailed: 'Failed',
    remoteUndelivered: 'Not delivered',
    remoteCancelled: 'Cancelled',
    remoteInterrupted: 'Interrupted',
    remoteDesktopOnly: 'Send or inspect runs on other computers from the desktop app',
    remoteDispatching: 'Sending to the other computer…',
    remoteSendNow: 'Send to the other computer',
    remoteRefresh: 'Refresh',
    remoteOpenResult: (name: string) => `View on ${name}`,
    remoteOpenApproval: (name: string) => `Approve on ${name}`,
    remoteOpenTurn: (name: string) => `Open on ${name}`,
    remoteOpenProcess: (name: string) => `Inspect on ${name}`,
    remoteRelayBanner: 'Relayed by a member on this computer',
    syncRemoteRepliesLabel: 'Sync replies from other computers',
    syncRemoteRepliesHint:
      'Show redacted replies from members on other computers here, so members on this computer can take over from them.',
    syncRemoteRepliesOn: 'Syncing replies from other computers',
    syncRemoteRepliesOff: 'No longer syncing replies from other computers',
    openRemoteComputer: 'Open on the other computer',
    dispatchTitle: (count: number) => `Parallel run · ${count} tasks`,
    dispatchMultiHost: (hosts: number) => `Across ${hosts} computers`,
    dispatchRunningSummary: (running: number, done: number) => `${running} running · ${done} done`,
    dispatchApprovalSummary: (count: number) => (count > 1 ? `${count} need your approval` : `${count} needs your approval`),
    dispatchDoneSummary: 'All completed',
    dispatchSynthesize: 'Summarize results',
    dispatchSynthesizeDraft: (who: string, names: string) =>
      `@${who} Summarize the parallel results from ${names} above: conclusions, conflicts and next steps.`,
    processFoldSummary: (steps: number, names: string) => `${steps} collaboration ${steps === 1 ? 'step' : 'steps'} · ${names}`,
    processFoldSummaryPlain: (steps: number) => `${steps} collaboration ${steps === 1 ? 'step' : 'steps'}`,
    processFoldApproval: 'Needs approval',
    processFoldQuestion: 'Needs your answer',
    processFoldFailed: 'Step incomplete',
    processFoldStuck: 'May be stuck',
    expandProcess: 'Show steps',
    collapseProcess: 'Hide steps',
    continueHold: 'Continue',
    gatheredRound: 'Round summary',
    deliveryChanges: (files: number) => `Changed ${files} file${files > 1 ? 's' : ''}`,
    viewDiff: 'View diff',
    copy: 'Copy',
    showAll: 'Show all',
    showLess: 'Show less',
    sessionPick: 'Link Code session (#)',
    removeRef: 'Remove link',
    sessionsGroup: 'Code sessions',
    sessionStatusWaiting: 'Needs you',
    sessionStatusRunning: 'Running',
    sessionStatusFailed: 'Failed',
    sessionStatusIdle: 'Idle',
    codeSessionBadge: 'Code session',
    noCodeChanges: 'No project file changes in this Code session yet.',
    noMatchingSessions: (query: string) => `No Code sessions match "${query}"`,
    noAvailableSessions: 'No Code sessions available to link',
    retryCreateSameRequest: 'Retry same request',
    discardCreateAttempt: 'Discard & edit',
    discardCreateWarning: 'The room may already exist. Discarding clears the local request record. Creating again could make a duplicate.',
    confirmDiscardCreate: 'Confirm discard',
    remoteCustomOnly: 'Only custom Agents on that computer can receive messages',
    remoteNeedsRun: 'Run access is required on that computer',
    remoteRequiresUpdate: 'Update Latch on that computer to send messages to its Agents',
    remoteNotReady: 'The Agent on the other computer is unavailable',
    checkCreateLater: 'Check later',
    retryCreateAccess:
      'The original request is saved. Restore run permission and full access in Settings › Devices on this computer, then retry the same request.',
    frozenCreateNotice: 'Room creation is unconfirmed. Retry the same request to recover the room without creating a duplicate.',
  },
)

/** Ignore late replies from earlier rounds. The room may only contain a page of recent messages. */
export function latestRoomRound(messages: readonly AgentRoomMessage[]) {
  const start = messages.findLastIndex(m => m.author.kind === 'person' && m.plan?.mode !== 'decision')
  const prompt = messages[start]
  const members = new Set(prompt ? [prompt.id] : [])
  const replies: AgentRoomMessage[] = []
  let decision: AgentRoomMessage | undefined
  for (let i = start + 1; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.author.kind === 'person' && msg.plan?.mode === 'decision') {
      if (msg.replyToId && (members.has(msg.replyToId) || prompt?.replyToId === msg.replyToId || !prompt)) decision = msg
      continue
    }
    if (msg.author.kind !== 'agent' || (prompt && msg.triggerMessageId && !members.has(msg.triggerMessageId))) continue
    members.add(msg.id)
    replies.push(msg)
  }
  const sources = messages.filter(
    m =>
      m.author.kind === 'person'
      && (m.sessionRefs?.length
        || m.fileRefs?.length
        || m.attachments?.length
        || m.plan?.excerptOnly
        || m.plan?.mode === 'decision'
        || m.plan?.mode === 'answer'),
  )
  const taskSource =
    decision ?? replies.findLast(m => m.status === 'completed' && m.text.trim()) ?? (prompt?.text.trim() ? prompt : undefined)
  return { prompt, replies, decision, sources, taskSource }
}

function matchesRoomIds(list: unknown, expected: readonly string[]) {
  return Array.isArray(list) && list.length === expected.length && list.every((id, i) => id === expected[i])
}

/** Only a matching echo can settle a reviewed write. Audience and responder order are pinned. */
export function matchesRoomPost(
  message: AgentRoomMessage | undefined,
  sent: { requestId: string; text: string; replyToId?: string; plan: AgentRoomPlan },
) {
  const { plan } = sent
  const echo = message?.plan
  return (
    message?.author?.kind === 'person'
    && message.requestId === sent.requestId
    && message.text === sent.text
    && message.replyToId === sent.replyToId
    && echo?.mode === plan.mode
    && echo.workspaceId === plan.workspaceId
    && echo.decisionFor?.milestone === plan.decisionFor?.milestone
    && echo.decisionFor?.workItemId === plan.decisionFor?.workItemId
    && echo.excerptOnly === plan.excerptOnly
    && matchesRoomIds(echo.audience, plan.audience)
    && matchesRoomIds(echo.responders, plan.responders)
  )
}

export const RELAY_LIMIT_STEPS = [2, 4, 6, 8, 12] as const
export const ROOM_NOTIFICATION_OPTIONS: readonly AgentRoomNotificationMode[] = ['all', 'mentions', 'mute'] as const

/** Strips inline Markdown syntax and collapses whitespace into a clean single-line quote preview. */
export function plainRoomQuoteExcerpt(raw: string, maxChars = 120): string {
  const cleaned = raw
    .replace(/```[^\n]*\n?/gu, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, (_m, alt: string) => (alt.trim() ? `[${alt.trim()}]` : '[图片]'))
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/~~([^~]+)~~/gu, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|$)/gu, '$1$2')
    .replace(/^[ \t]*#{1,6}[ \t]+/gmu, '')
    .replace(/^[ \t]*>[ \t]?/gmu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars).trimEnd()}…` : cleaned
}

export interface RoomInboxItem {
  roomId: string
  roomTitle: string
  kind: 'approval' | 'question' | 'limit' | 'failed'
  label: string
  count: number
  sessionId?: string
  updatedAt: string
}

const INBOX_PRIORITY: Record<RoomInboxItem['kind'], number> = {
  approval: 0,
  question: 1,
  limit: 2,
  failed: 3,
}

/** Returns all active speakers in a room (supports parallel multi-agent execution and legacy single `activeSpeaker`). */
export function activeSpeakersOf(room: Pick<AgentRoomSummary, 'activeSpeaker' | 'activeSpeakers'> | undefined): AgentRoomActiveSpeaker[] {
  if (!room) return []
  if (room.activeSpeakers?.length) return room.activeSpeakers
  return room.activeSpeaker ? [room.activeSpeaker] : []
}

/** Whose engine the composer checks files against: the member that answers by default, or else the first living one. */
export function defaultRoomResponder(
  detail: (Pick<AgentRoomDetail, 'members'> & { room: Pick<AgentRoomSummary, 'replies'> }) | undefined,
  agents: readonly CustomAgentSummary[],
): CustomAgentSummary | undefined {
  const living = (detail?.members ?? []).flatMap(member => agents.find(agent => agent.id === member.agentId) ?? [])
  const { agentId } = roomRepliesOf(
    detail?.room.replies,
    living.map(agent => agent.id),
  )
  return living.find(agent => agent.id === agentId) ?? living[0]
}

/** What happens to a draft that `@`s nobody, by the rule the Host routes with, and the line that says so. */
export interface RoomDefaultReply {
  ids: string[]
  names: string[]
  line: string
}

export function roomDefaultReply(
  replies: AgentRoomReplies | undefined,
  members: readonly Pick<AgentRoomMember, 'agentId'>[],
  agents: readonly CustomAgentSummary[],
  replyTarget?: Pick<AgentRoomMessage, 'author'> | null,
): RoomDefaultReply {
  const byId = new Map(agents.map(agent => [agent.id, agent]))
  const isLocal = (id: string) => byId.get(id)?.workComputer === undefined && byId.has(id)
  const quotedCandidate = replyTarget?.author.kind === 'agent' ? replyTarget.author.agentId : undefined
  const quotedId =
    quotedCandidate !== undefined && members.some(member => member.agentId === quotedCandidate) && isLocal(quotedCandidate)
      ? quotedCandidate
      : undefined
  const ids = quotedId
    ? [quotedId]
    : roomDefaultResponders(
        replies,
        members.map(member => member.agentId),
        isLocal,
      )
  const names = ids.map(id => {
    const agent = byId.get(id)
    return agent ? roomMemberLabel(agent, agents) : id
  })
  const line = !ids.length
    ? ROOM_COPY.postOnly
    : ids.length === 1
      ? ROOM_COPY.responderOne(names[0]!)
      : ids.length === members.length
        ? ROOM_COPY.responderAll
        : ROOM_COPY.responderParallel(names)
  return { ids, names, line }
}

/**
 * How a draft that `@`s nobody is sent: a Host with the setting routes by it and checks the line that was shown, while
 * an older one is told whom to start.
 */
export function roomDefaultAddress(ids: readonly string[], byRule: boolean): Pick<AgentRoomPost, 'expectedResponders' | 'targetAgentId'> {
  return byRule ? { expectedResponders: [...ids] } : ids[0] ? { targetAgentId: ids[0] } : {}
}

export const ROOM_REPLY_OPTIONS: readonly { mode: AgentRoomReplyMode; label: () => string }[] = [
  { mode: 'one', label: () => ROOM_COPY.repliesOne },
  { mode: 'all', label: () => ROOM_COPY.repliesAll },
  { mode: 'mentions', label: () => ROOM_COPY.repliesMentions },
]

/** Asks one member by name, so sending it starts someone: the default one, or the first here that took part. */
export function roomSummaryDraft(
  replies: AgentRoomReplies | undefined,
  members: readonly Pick<AgentRoomMember, 'agentId'>[],
  agents: readonly CustomAgentSummary[],
  participants: readonly { id: string; name: string }[],
): string {
  const { agentId } = roomRepliesOf(
    replies,
    members.map(member => member.agentId),
  )
  const byId = new Map(agents.map(agent => [agent.id, agent]))
  const who =
    (agentId ? byId.get(agentId)?.name : undefined)
    ?? (participants.find(({ id }) => byId.has(id) && !byId.get(id)!.workComputer) ?? participants[0])?.name
    ?? ''
  return ROOM_COPY.dispatchSynthesizeDraft(who, participants.map(({ name }) => name).join('、'))
}

/** One line per member that is still answering and already has something next. */
export function roomWaitingLines(waiting: AgentRoomSummary['waiting'], nameOf: (agentId: string) => string | undefined): string[] {
  return (waiting ?? []).flatMap(({ agentId, fromAgentId }) => {
    const to = nameOf(agentId)
    const from = fromAgentId ? nameOf(fromAgentId) : undefined
    if (!to || (fromAgentId && !from)) return []
    return [from ? ROOM_COPY.waitingRelay(to, from) : ROOM_COPY.waitingPost(to)]
  })
}

/**
 * A pause the Host made by itself: a failed turn, or auto-replies held after 停止全部. A pause without a reason is the
 * person's own choice, shown where it was made. The reply limit has its own banner.
 */
export function roomHeldByHost(room: Pick<AgentRoomSummary, 'autoRelay' | 'pausedReason'>): boolean {
  return room.pausedReason === 'error' || (!room.autoRelay && room.pausedReason === 'manual')
}

/** What a room waits for or what failed in it, in words; nothing while it asks for nobody. */
export function roomAttentionLabel(room: Pick<AgentRoomSummary, 'attention' | 'pausedReason'>): string | undefined {
  const { attention } = room
  if (attention?.kind === 'approval') return ROOM_COPY.inboxApproval(attention.count)
  if (attention?.kind === 'question') return ROOM_COPY.inboxQuestion(attention.count)
  if (attention?.kind === 'failed') return ROOM_COPY.inboxFailed
  return attention || room.pausedReason === 'relay-limit' ? ROOM_COPY.inboxLimit : undefined
}

/** Unified "Needs You" inbox across all non-archived rooms, ordered by urgency then recency. */
export function roomInboxItems(snapshot: Pick<AppSnapshot, 'agentRooms'>): RoomInboxItem[] {
  const rooms = snapshot.agentRooms ?? []
  const items: RoomInboxItem[] = []
  for (const room of rooms) {
    if (room.archived) continue
    const label = roomAttentionLabel(room)
    if (!label) continue
    const { attention } = room
    items.push({
      roomId: room.id,
      roomTitle: room.title,
      kind: attention?.kind ?? 'limit',
      label,
      count: attention?.count ?? 1,
      ...(attention?.sessionId ? { sessionId: attention.sessionId } : {}),
      updatedAt: room.updatedAt,
    })
  }
  return items.sort((a, b) => INBOX_PRIORITY[a.kind] - INBOX_PRIORITY[b.kind] || b.updatedAt.localeCompare(a.updatedAt))
}

export interface MentionTrigger {
  kind: 'agent' | 'session'
  query: string
  start: number
  end: number
}

/** Detects an active `@query`, `@#query`, or `#query` token immediately before the caret. */
export function detectMentionTrigger(text: string, caret: number, knownNames?: readonly string[]): MentionTrigger | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf('@')
  const hash = before.lastIndexOf('#')
  // Bare `#query` wins when `#` appears after the last `@` (and is not `@#query` itself).
  if (hash >= 0 && (at < 0 || hash > at + 1)) {
    const prev = hash > 0 ? before[hash - 1]! : ''
    if (!prev || /[\s(（[【{]/u.test(prev)) {
      const slice = before.slice(hash + 1)
      if (!/[\s\n]/u.test(slice)) {
        return { kind: 'session', query: slice, start: hash, end: caret }
      }
    }
  }
  if (at < 0) return null
  if (at > 0 && /[A-Za-z0-9_.-]/u.test(before[at - 1]!)) return null
  const slice = before.slice(at + 1)
  if (slice.includes('\n')) return null
  if (/\s/u.test(slice)) {
    // Allow spaces inside `@query` only while matching a known multi-word Agent or computer name (e.g. `@devbox 小助手`).
    const lower = slice.toLowerCase()
    const matchesKnown = Boolean(
      knownNames?.some(name => {
        const norm = name.trim().toLowerCase()
        return norm.length > 0 && norm.startsWith(lower) && norm.length >= lower.length
      }),
    )
    if (!matchesKnown) return null
  }
  if (slice.startsWith('#')) {
    return { kind: 'session', query: slice.slice(1), start: at, end: caret }
  }
  return { kind: 'agent', query: slice, start: at, end: caret }
}

/** Replaces the active trigger span with the selected token surrounded by clean whitespace for chip recognition. */
export function insertMentionToken(text: string, start: number, end: number, token: string): { text: string; caret: number } {
  const needsLead = start > 0 && !/\s/u.test(text[start - 1]!)
  const insertion = `${needsLead ? ' ' : ''}${token} `
  const next = `${text.slice(0, start)}${insertion}${text.slice(end)}`
  return { text: next, caret: start + insertion.length }
}

export type RoomTextSegment =
  | { kind: 'text'; text: string }
  | { kind: 'agent'; agent: CustomAgentSummary; raw: string }
  | { kind: 'user'; label: string; raw: string }
  | { kind: 'session'; label: string; raw: string; sessionId?: string }
  | { kind: 'file'; ref: AgentRoomFileRef; name: string; raw: string }

const sortedAgentsCache = new WeakMap<readonly CustomAgentSummary[], CustomAgentSummary[]>()

function sortedAgentsForMentions(agents: readonly CustomAgentSummary[]): CustomAgentSummary[] {
  const cached = sortedAgentsCache.get(agents)
  if (cached) return cached
  const sorted = agents.filter(a => a.name.trim().length > 0).toSorted((a, b) => b.name.length - a.name.length || a.id.localeCompare(b.id))
  sortedAgentsCache.set(agents, sorted)
  return sorted
}

/**
 * Splits plain message text into text spans and recognized `@Agent`, `@#session`, `[code-session:<id>]`,
 * and `@root:path` file highlight tokens.
 * Longest Agent names match first; email-like tokens (`a@b`) and ASCII prefix collisions (`@cod` vs `@codex`) are skipped.
 */
export function splitRoomMentions(
  text: string,
  agents: readonly CustomAgentSummary[],
  fileRefs: readonly AgentRoomFileRef[] = [],
  sessionLabels?: ReadonlyMap<string, string>,
): RoomTextSegment[] {
  if (!text.includes('@') && !text.includes('[code-session:')) return [{ kind: 'text', text }]
  const sorted = sortedAgentsForMentions(agents)
  const fileMarkers = fileRefs
    .map(ref => ({ ref, marker: `@${ref.root}:${ref.path}`, name: ref.path.slice(ref.path.lastIndexOf('/') + 1) || ref.path }))
    .toSorted((a, b) => b.marker.length - a.marker.length)
  const lower = text.toLowerCase()
  const out: RoomTextSegment[] = []
  let plainStart = 0

  const flushPlain = (until: number) => {
    if (until > plainStart) out.push({ kind: 'text', text: text.slice(plainStart, until) })
  }

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '[' && text.startsWith('[code-session:', i)) {
      const m = /^\[code-session:([A-Za-z0-9_-]{8,128})\]/u.exec(text.slice(i))
      if (m) {
        const id = m[1]!
        const resolved = sessionLabels?.get(id)
        if (resolved) {
          flushPlain(i)
          out.push({ kind: 'session', label: resolved, raw: m[0], sessionId: id })
          plainStart = i + m[0].length
          i = plainStart - 1
          continue
        }
      }
    }
    if (text[i] !== '@') continue
    if (i > 0 && /[A-Za-z0-9._+-]/u.test(text[i - 1]!)) continue

    // `@root:path` file mention token
    let matchedFile: (typeof fileMarkers)[number] | undefined
    for (const item of fileMarkers) {
      if (text.startsWith(item.marker, i)) {
        const after = text[i + item.marker.length]
        if (!after || /\s/u.test(after)) {
          matchedFile = item
          break
        }
      }
    }
    if (matchedFile) {
      const end = i + matchedFile.marker.length
      flushPlain(i)
      out.push({ kind: 'file', ref: matchedFile.ref, name: matchedFile.name, raw: matchedFile.marker })
      plainStart = end
      i = end - 1
      continue
    }

    // `@#session` reference token
    if (text[i + 1] === '#') {
      let j = i + 2
      while (j < text.length && !/[\s,，。！？!?；;]/u.test(text[j]!)) j += 1
      if (j > i + 2) {
        flushPlain(i)
        const raw = text.slice(i, j)
        const token = text.slice(i + 2, j)
        const resolved = sessionLabels?.get(token)
        out.push({ kind: 'session', label: resolved ?? token, raw, ...(resolved ? { sessionId: token } : {}) })
        plainStart = j
        i = j - 1
        continue
      }
    }

    // `@AgentName` match (longest first)
    let matched: CustomAgentSummary | undefined
    for (const agent of sorted) {
      const nameLower = agent.name.toLowerCase()
      if (!lower.startsWith(nameLower, i + 1)) continue
      const after = text[i + 1 + agent.name.length]
      if (after && /[A-Za-z0-9_-]/u.test(agent.name[agent.name.length - 1]!) && /[A-Za-z0-9_-]/u.test(after)) {
        continue
      }
      matched = agent
      break
    }
    if (matched) {
      const end = i + 1 + matched.name.length
      flushPlain(i)
      out.push({ kind: 'agent', agent: matched, raw: text.slice(i, end) })
      plainStart = end
      i = end - 1
      continue
    }

    // `@用户` / `@User` / `@所有人` / `@all` / `@你` highlight tokens representing the human user in room collaboration
    if (text.startsWith('用户', i + 1) && isValidUserTokenBoundary(text, i + 3, '用户')) {
      const end = i + 3
      flushPlain(i)
      out.push({ kind: 'user', label: '用户', raw: text.slice(i, end) })
      plainStart = end
      i = end - 1
      continue
    }
    if (text.startsWith('所有人', i + 1) && isValidUserTokenBoundary(text, i + 4, '所有人')) {
      const end = i + 4
      flushPlain(i)
      out.push({ kind: 'user', label: '所有人', raw: text.slice(i, end) })
      plainStart = end
      i = end - 1
      continue
    }
    if (text[i + 1] === '你' && isValidUserTokenBoundary(text, i + 2, '你')) {
      const end = i + 2
      flushPlain(i)
      out.push({ kind: 'user', label: '你', raw: text.slice(i, end) })
      plainStart = end
      i = end - 1
      continue
    }
    if (lower.startsWith('user', i + 1)) {
      const end = i + 5
      const after = text[end]
      const continuesWord =
        after !== undefined && (/[A-Za-z0-9_-]/u.test(after) || (after === '.' && /[A-Za-z0-9]/u.test(text[end + 1] ?? '')))
      if (!continuesWord) {
        flushPlain(i)
        out.push({ kind: 'user', label: text.slice(i + 1, end), raw: text.slice(i, end) })
        plainStart = end
        i = end - 1
        continue
      }
    }
    if (lower.startsWith('all', i + 1)) {
      const end = i + 4
      const after = text[end]
      const continuesWord =
        after !== undefined && (/[A-Za-z0-9_-]/u.test(after) || (after === '.' && /[A-Za-z0-9]/u.test(text[end + 1] ?? '')))
      if (!continuesWord) {
        flushPlain(i)
        out.push({ kind: 'user', label: text.slice(i + 1, end), raw: text.slice(i, end) })
        plainStart = end
        i = end - 1
      }
    }
  }

  flushPlain(text.length)
  return out.length ? out : [{ kind: 'text', text }]
}

function sameRoomMessage(existing: AgentRoomMessage, updated: AgentRoomMessage): boolean {
  return (
    existing.id === updated.id
    && existing.text === updated.text
    && existing.status === updated.status
    && existing.liveActivity === updated.liveActivity
    && existing.hasUi === updated.hasUi
    && existing.mentionsUser === updated.mentionsUser
    && existing.toolCount === updated.toolCount
    && existing.error === updated.error
    && existing.durationMs === updated.durationMs
    && existing.remote?.revision === updated.remote?.revision
    && existing.remote?.status === updated.remote?.status
    && existing.remote?.sessionId === updated.remote?.sessionId
    && existing.remote?.messageId === updated.remote?.messageId
    && existing.delivery?.files === updated.delivery?.files
    && existing.delivery?.add === updated.delivery?.add
    && existing.delivery?.del === updated.delivery?.del
    && existing.delivery?.branch === updated.delivery?.branch
  )
}

/** Stable React key across optimistic `pending_<requestId>` and Host-confirmed person messages so the bubble never remounts. */
export function roomMessageKey(message: Pick<AgentRoomMessage, 'id' | 'requestId' | 'author'>): string {
  return message.author.kind === 'person' && message.requestId ? `req:${message.author.deviceId}:${message.requestId}` : message.id
}

export function hasRoomReceipt(messages: readonly AgentRoomMessage[], requestId: string, deviceId: string) {
  return messages.some(m => m.author.kind === 'person' && m.author.deviceId === deviceId && m.requestId === requestId)
}

/** Appends an optimistic person message only while no confirmed message with the same `requestId` exists (zero duplicate frame). */
export function mergeOptimisticRoomMessages(
  messages: readonly AgentRoomMessage[],
  optimisticMsg: AgentRoomMessage | null,
): readonly AgentRoomMessage[] {
  if (!optimisticMsg) return messages
  if (
    optimisticMsg.author.kind === 'person'
    && optimisticMsg.requestId
    && hasRoomReceipt(messages, optimisticMsg.requestId, optimisticMsg.author.deviceId)
  ) {
    return messages
  }
  return [...messages, optimisticMsg]
}

function sameRoomMembers(a: readonly AgentRoomMember[], b: readonly AgentRoomMember[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!
    const right = b[i]!
    if (
      left.agentId !== right.agentId
      || left.addedAt !== right.addedAt
      || left.sessionId !== right.sessionId
      || left.lastSeenMessageId !== right.lastSeenMessageId
      || left.harnessOverride !== right.harnessOverride
      || left.modeOverride !== right.modeOverride
      || left.modelOverride?.providerId !== right.modelOverride?.providerId
      || left.modelOverride?.model !== right.modelOverride?.model
    ) {
      return false
    }
  }
  return true
}

/**
 * Applies an ephemeral `agent-room.live` SSE overlay directly into the open room detail while preserving strict
 * revision monotonicity and exact object identity (`===`) for every untouched message and member.
 */
export function applyRoomLiveEvent(previous: AgentRoomDetail | undefined, event: AgentRoomLiveEvent): AgentRoomDetail | undefined {
  if (!previous || previous.room.id !== event.roomId) return previous
  if (
    event.revision < previous.room.revision
    || (event.revision === previous.room.revision && event.liveRevision < (previous.room.liveRevision ?? 0))
  ) {
    return previous
  }
  const byId = new Map(event.messages.map(m => [m.id, m]))
  let messagesChanged = false
  let membersChanged = false
  const memberSessionPatch = new Map<string, string>()

  const nextMessages = previous.messages.map(existing => {
    const patch = byId.get(existing.id)
    if (!patch) return existing
    const nextStatus = patch.status ?? existing.status
    const nextText = patch.text !== undefined ? patch.text : existing.text
    const nextActivity = patch.liveActivity
    const nextToolCount = patch.toolCount !== undefined ? (patch.toolCount > 0 ? patch.toolCount : undefined) : existing.toolCount
    const nextSideSessionId = patch.sideSessionId ?? existing.sideSessionId
    const nextAuthor =
      existing.author.kind === 'agent' && nextSideSessionId && existing.author.sessionId !== nextSideSessionId
        ? { ...existing.author, sessionId: nextSideSessionId }
        : existing.author
    if (existing.author.kind === 'agent' && nextSideSessionId) {
      memberSessionPatch.set(existing.author.agentId, nextSideSessionId)
    }
    if (
      nextStatus === existing.status
      && nextText === existing.text
      && nextActivity === existing.liveActivity
      && nextToolCount === existing.toolCount
      && nextSideSessionId === existing.sideSessionId
      && nextAuthor === existing.author
    ) {
      return existing
    }
    messagesChanged = true
    const { liveActivity: _oldActivity, toolCount: _oldToolCount, ...base } = existing
    return {
      ...base,
      author: nextAuthor,
      text: nextText,
      ...(nextStatus !== undefined ? { status: nextStatus } : {}),
      ...(nextActivity !== undefined ? { liveActivity: nextActivity } : {}),
      ...(nextToolCount !== undefined ? { toolCount: nextToolCount } : {}),
      ...(nextSideSessionId !== undefined ? { sideSessionId: nextSideSessionId } : {}),
    }
  })

  const nextMembers =
    memberSessionPatch.size > 0
      ? previous.members.map(member => {
          const sid = memberSessionPatch.get(member.agentId)
          if (!sid || member.sessionId === sid) return member
          membersChanged = true
          return { ...member, sessionId: sid }
        })
      : previous.members

  const { activeSpeaker: _oldPrimary, activeSpeakers: _oldSpeakers, ...roomBase } = previous.room
  // Keep `room.revision` strictly at the last authoritative HTTP-fetched revision so structural changes
  // (settled replies, failures, new messages) ALWAYS trigger one incremental `?after=` delta fetch.
  const nextRoom: AgentRoomSummary = {
    ...roomBase,
    liveRevision: Math.max(previous.room.liveRevision ?? 0, event.liveRevision),
    ...(event.activeSpeakers.length > 0 ? { activeSpeaker: event.activeSpeakers[0], activeSpeakers: event.activeSpeakers } : {}),
  }
  return {
    ...previous,
    room: nextRoom,
    members: membersChanged ? nextMembers : previous.members,
    messages: messagesChanged ? nextMessages : previous.messages,
  }
}

export interface RoomFileRead {
  roomId: string
  revision: number
  updatedAt: string
  messageCount: number
  lastId: string | undefined
  opened: boolean
  ignoredCount: number
  refresh: number
}

export function sameRoomFileRead(previous: RoomFileRead, next: RoomFileRead) {
  if (previous.roomId !== next.roomId || previous.refresh !== next.refresh) return false
  if (previous.revision === next.revision) return true
  // One acknowledgement or reminder change leaves the file index intact. A gap can also contain a file change.
  return (
    next.revision === previous.revision + 1
    && next.updatedAt === previous.updatedAt
    && next.messageCount === previous.messageCount
    && previous.lastId !== undefined
    && next.lastId === previous.lastId
    && ((!previous.opened && next.opened) || Math.abs(next.ignoredCount - previous.ignoredCount) === 1)
  )
}

/** Pages never split a message. Keep the contiguous, still-visible history across a new first page or an older page. */
export function mergeRoomFiles(previous: AgentRoomFiles | undefined, page: AgentRoomFiles, older: boolean): AgentRoomFiles {
  const ids = page.attachmentMessageIds
  if (!previous || !ids) return page
  const byMessage = new Map<string, AgentRoomFiles['attachments']>()
  const incoming = new Set(page.attachments.map(row => row.messageId))
  for (const row of [...page.attachments, ...previous.attachments.filter(row => !incoming.has(row.messageId))]) {
    const group = byMessage.get(row.messageId)
    if (group) group.push(row)
    else byMessage.set(row.messageId, [row])
  }
  const attachments: AgentRoomFiles['attachments'] = []
  const merged: AgentRoomFiles = { attachments, attachmentMessageIds: ids, sources: page.sources }
  for (const id of ids) {
    const group = byMessage.get(id)
    if (group) attachments.push(...group)
    // An older page may arrive before the notification of a newer message. The queued head refresh fills it in.
    else if (attachments.length) {
      merged.nextBefore = attachments.at(-1)!.messageId
      break
    } else if (!older) return page
  }
  return merged
}

/**
 * Merges either an incremental `?after=<id>` delta OR a full room detail response (e.g. from `POST /messages`)
 * into the existing detail, enforcing revision monotonicity so late out-of-order responses never roll back state,
 * preserving scrolled-up paginated history across full mutation replies, and preserving object identity for untouched rows.
 */
export function isUnsettledLocalRoomStatus(status: AgentRoomMessage['status']): boolean {
  return status === 'sending' || status === 'running' || status === 'waiting-approval'
}

function activeSpeakersStamp(summary: Pick<AgentRoomSummary, 'activeSpeaker' | 'activeSpeakers'> | undefined): string {
  if (!summary) return ''
  return activeSpeakersOf(summary)
    .map(s => `${s.agentId}:${s.messageId ?? ''}:${s.sessionId}:${s.activity ?? ''}:${s.toolCount ?? 0}`)
    .join(',')
}

function hasOrphanedLocalRow(detail: Pick<AgentRoomDetail, 'room' | 'messages'>): boolean {
  const speakers = activeSpeakersOf(detail.room)
  const speakerMsgIds = new Set(speakers.map(s => s.messageId).filter((id): id is string => Boolean(id)))
  const speakerAgentIds = new Set(speakers.map(s => s.agentId))
  return detail.messages.some(
    m =>
      !m.remote
      && m.author.kind === 'agent'
      && isUnsettledLocalRoomStatus(m.status)
      && (speakerMsgIds.size > 0 ? !speakerMsgIds.has(m.id) : !speakerAgentIds.has(m.author.agentId)),
  )
}

/**
 * True when an authoritative snapshot/detail at the same structural `revision` cleared all active speakers while the
 * cached detail still holds pre-reset ephemeral `liveRevision` or an unsettled local row without a live speaker.
 */
function hasLiveResetToIdle(
  cached: Pick<AgentRoomDetail, 'room' | 'messages'>,
  authoritative: Pick<AgentRoomSummary, 'id' | 'revision' | 'liveRevision' | 'activeSpeaker' | 'activeSpeakers'>,
): boolean {
  return (
    cached.room.id === authoritative.id
    && cached.room.revision === authoritative.revision
    && authoritative.liveRevision === undefined
    && (cached.room.liveRevision ?? 0) > 0
    && activeSpeakersOf(authoritative).length === 0
    && cached.messages.some(m => !m.remote && m.author.kind === 'agent' && isUnsettledLocalRoomStatus(m.status))
  )
}

// Do not reintroduce expired questions when the Host retires their reminder IDs with the oldest messages.
function retainedMessages(messages: AgentRoomMessage[]) {
  return messages.length > AGENT_ROOM_LIMITS.messages ? messages.slice(-AGENT_ROOM_LIMITS.messages) : messages
}

export function mergeRoomDelta(previous: AgentRoomDetail | undefined, incoming: AgentRoomDetail): AgentRoomDetail {
  if (!previous || previous.room.id !== incoming.room.id) {
    return incoming
  }
  const liveResetToIdle = hasLiveResetToIdle(previous, incoming.room)
  if (
    incoming.room.revision < previous.room.revision
    || (!liveResetToIdle
      && incoming.room.revision === previous.room.revision
      && (incoming.room.liveRevision ?? 0) < (previous.room.liveRevision ?? 0))
  ) {
    return previous
  }
  const sharedMembers = sameRoomMembers(previous.members, incoming.members) ? previous.members : incoming.members
  if (!incoming.delta) {
    const prevById = new Map(previous.messages.map(m => [m.id, m]))
    // Preserve earlier paginated history loaded via `loadOlder()` when a bounded full mutation reply arrives.
    const firstIncomingId = incoming.messages[0]?.id
    const prefixEnd = firstIncomingId ? previous.messages.findIndex(m => m.id === firstIncomingId) : -1
    const keptPrefix = prefixEnd > 0 ? previous.messages.slice(0, prefixEnd) : []
    const incomingIds = new Set(incoming.messages.map(m => m.id))
    const uniquePrefix = keptPrefix.filter(m => !incomingIds.has(m.id))
    let reusedAll = uniquePrefix.length === 0 && previous.messages.length === incoming.messages.length
    const tailMessages = incoming.messages.map((updated, index) => {
      const existing = prevById.get(updated.id)
      if (existing && sameRoomMessage(existing, updated)) {
        if (uniquePrefix.length > 0 || previous.messages[index] !== existing) reusedAll = false
        return existing
      }
      reusedAll = false
      return updated
    })
    const combinedMessages = uniquePrefix.length > 0 ? [...uniquePrefix, ...tailMessages] : reusedAll ? previous.messages : tailMessages
    const hasOlder = uniquePrefix.length > 0 ? previous.hasOlder : incoming.hasOlder
    return {
      ...incoming,
      members: sharedMembers,
      messages: retainedMessages(combinedMessages),
      ...(hasOlder ? { hasOlder: true as const } : { hasOlder: undefined }),
    }
  }
  // A reminder can change on another device without adding or rewriting any message.
  const next = { ...previous, room: incoming.room, members: sharedMembers, ignoredQuestionIds: incoming.ignoredQuestionIds }
  if (!incoming.messages.length) return next
  const byId = new Map(incoming.messages.map(m => [m.id, m]))
  let anyChanged = false
  const merged: AgentRoomMessage[] = previous.messages.map(existing => {
    const updated = byId.get(existing.id)
    if (!updated) return existing
    byId.delete(existing.id)
    if (sameRoomMessage(existing, updated)) return existing
    anyChanged = true
    return updated
  })
  for (const extra of byId.values()) {
    anyChanged = true
    merged.push(extra)
  }
  return {
    ...next,
    messages: anyChanged ? retainedMessages(merged) : previous.messages,
  }
}

/**
 * Reconciles a cached/loaded `AgentRoomDetail` immediately against the live Host snapshot's room summary and living
 * agent list so deleting an Agent or editing room metadata never causes a split-frame count/avatar jump before GET finishes.
 */
export function reconcileRoomDetailWithSnapshot(
  detail: AgentRoomDetail | undefined,
  summary: AgentRoomSummary | undefined,
  liveAgents: readonly CustomAgentSummary[] | undefined,
): AgentRoomDetail | undefined {
  if (!detail) return undefined
  const liveAgentIds = liveAgents ? new Set(liveAgents.map(a => a.id)) : undefined
  const liveResetToIdle = Boolean(summary && hasLiveResetToIdle(detail, summary))
  const summaryAhead = Boolean(
    summary
    && summary.id === detail.room.id
    && (summary.revision > detail.room.revision
      || liveResetToIdle
      || (summary.revision === detail.room.revision && (summary.liveRevision ?? 0) >= (detail.room.liveRevision ?? 0))),
  )
  const wantedIds = summaryAhead
    ? liveAgentIds
      ? summary!.memberIds.filter(id => liveAgentIds.has(id))
      : summary!.memberIds
    : liveAgentIds
      ? detail.members.map(m => m.agentId).filter(id => liveAgentIds.has(id))
      : detail.members.map(m => m.agentId)

  const currentMemberIds = detail.members.map(m => m.agentId)
  const membersDiffer = wantedIds.length !== currentMemberIds.length || wantedIds.some((id, index) => currentMemberIds[index] !== id)
  const roomDiffers =
    summaryAhead
    && summary !== undefined
    && (summary.revision !== detail.room.revision
      || (summary.liveRevision ?? 0) !== (detail.room.liveRevision ?? 0)
      || summary.title !== detail.room.title
      || summary.workspaceId !== detail.room.workspaceId
      || summary.autoRelay !== detail.room.autoRelay
      || summary.relayLimit !== detail.room.relayLimit
      || summary.pausedReason !== detail.room.pausedReason
      || summary.notifications !== detail.room.notifications
      || summary.replies?.mode !== detail.room.replies?.mode
      || summary.replies?.agentId !== detail.room.replies?.agentId
      || summary.lastMention?.id !== detail.room.lastMention?.id
      || summary.pinnedAt !== detail.room.pinnedAt
      || summary.archived !== detail.room.archived
      || activeSpeakersStamp(summary) !== activeSpeakersStamp(detail.room)
      || summary.attention?.kind !== detail.room.attention?.kind
      || summary.attention?.count !== detail.room.attention?.count)

  if (!membersDiffer && !roomDiffers) {
    const staleSpeaker =
      liveAgentIds !== undefined
      && ((detail.room.activeSpeaker !== undefined && !liveAgentIds.has(detail.room.activeSpeaker.agentId))
        || (detail.room.activeSpeakers?.some(speaker => !liveAgentIds.has(speaker.agentId)) ?? false))
    if (!staleSpeaker && (!liveAgentIds || detail.room.memberIds.every(id => liveAgentIds.has(id)))) return detail
  }

  const memberById = new Map(detail.members.map(m => [m.agentId, m]))
  const nextMembers: AgentRoomMember[] = wantedIds.map(
    agentId => memberById.get(agentId) ?? { agentId, addedAt: summary?.updatedAt ?? detail.room.updatedAt },
  )
  const baseRoom = summaryAhead && summary ? summary : detail.room
  const filteredSpeakers =
    liveAgentIds && baseRoom.activeSpeakers
      ? baseRoom.activeSpeakers.filter(speaker => liveAgentIds.has(speaker.agentId))
      : baseRoom.activeSpeakers
  const filteredPrimary =
    liveAgentIds && baseRoom.activeSpeaker && !liveAgentIds.has(baseRoom.activeSpeaker.agentId)
      ? filteredSpeakers?.[0]
      : baseRoom.activeSpeaker
  const { activeSpeaker: _oldPrimary, activeSpeakers: _oldSpeakers, ...roomWithoutSpeakers } = baseRoom
  const nextRoom: AgentRoomSummary = {
    ...roomWithoutSpeakers,
    memberIds: wantedIds,
    ...(filteredPrimary ? { activeSpeaker: filteredPrimary } : {}),
    ...(filteredSpeakers && filteredSpeakers.length > 0 ? { activeSpeakers: filteredSpeakers } : {}),
  }
  return {
    ...detail,
    room: nextRoom,
    members: nextMembers,
  }
}

export interface MentionAgentCandidate {
  agent: CustomAgentSummary
  inRoom: boolean
}

export function filterMentionAgents(
  query: string,
  agents: readonly CustomAgentSummary[],
  memberIds: ReadonlySet<string>,
  computers?: readonly ComputerSummary[],
): MentionAgentCandidate[] {
  const needle = query.trim().toLowerCase()
  return agents
    .filter(a => {
      if (!needle) return true
      if (a.name.toLowerCase().includes(needle) || a.description.toLowerCase().includes(needle)) return true
      if (a.workComputer) {
        const badge = computerBadgeOf(a.workComputer.hostId, computers)
        if (badge && badge.label.toLowerCase().includes(needle)) return true
        const remoteName = computers
          ?.find(c => !c.local && c.hostId === a.workComputer?.hostId)
          ?.agents?.find(entry => entry.id === a.workComputer?.agentId)?.name
        if (remoteName && remoteName.toLowerCase().includes(needle)) return true
      }
      return false
    })
    .map(agent => ({ agent, inRoom: memberIds.has(agent.id) }))
    .sort(
      (a, b) =>
        Number(b.inRoom) - Number(a.inRoom)
        || Number(Boolean(a.agent.workComputer)) - Number(Boolean(b.agent.workComputer))
        || a.agent.name.localeCompare(b.agent.name),
    )
    .slice(0, 20)
}

/** Filters online deliverable remote/SSH Agents (not yet bound locally) for `@` autocomplete in a chat room. */
export function filterMentionDirectRemotes(query: string, directRemotes: readonly DirectRemoteRoomAgent[]): DirectRemoteRoomAgent[] {
  const needle = query.trim().toLowerCase()
  return directRemotes
    .filter(item => {
      if (!item.deliverable) return false
      if (!needle) return true
      return (
        item.agent.name.toLowerCase().includes(needle)
        || item.computerName.toLowerCase().includes(needle)
        || (item.ssh && `ssh · ${item.computerName}`.toLowerCase().includes(needle))
      )
    })
    .toSorted((a, b) => a.computerName.localeCompare(b.computerName) || a.agent.name.localeCompare(b.agent.name))
    .slice(0, 12)
}

/** Filters temporarily unavailable/offline custom remote Agents (excluding `general`) for quiet informational rows in `@` autocomplete. */
export function filterMentionUnavailableRemotes(query: string, directRemotes: readonly DirectRemoteRoomAgent[]): DirectRemoteRoomAgent[] {
  const needle = query.trim().toLowerCase()
  return directRemotes
    .filter(item => {
      if (item.deliverable || !REMOTE_CUSTOM_AGENT_ID.test(item.agent.id)) return false
      if (!needle) return true
      return (
        item.agent.name.toLowerCase().includes(needle)
        || item.computerName.toLowerCase().includes(needle)
        || (item.ssh && `ssh · ${item.computerName}`.toLowerCase().includes(needle))
      )
    })
    .toSorted((a, b) => a.computerName.localeCompare(b.computerName) || a.agent.name.localeCompare(b.agent.name))
    .slice(0, 4)
}

/** A duplicate in a picker must remain identifiable even when the imported avatar is identical. */
export function roomMemberLabel(
  agent: Pick<CustomAgentSummary, 'id' | 'name' | 'description'>,
  people: readonly Pick<CustomAgentSummary, 'id' | 'name' | 'description'>[],
) {
  const same = people.filter(other => other.id !== agent.id && other.name.trim().toLowerCase() === agent.name.trim().toLowerCase())
  if (!same.length) return agent.name
  const duty = agent.description.trim()
  return agent.name + ' · ' + (duty && !same.some(other => other.description.trim() === duty) ? duty : agent.id.slice(-6))
}

/** A picker choice must apply both to the chip's avatar and to the delivery. */
export function isPickedRecipient(name: string, id: string, picks: ReadonlyMap<string, string>) {
  const picked = picks.get(name.trim().toLowerCase())
  return picked === undefined || picked === id
}

/** Resolve local, already-bound, and eligible unbound recipients together. A displayed name never wins a tie. */
export function roomRecipients(
  text: string,
  directRemotes: readonly DirectRemoteRoomAgent[],
  picks: ReadonlyMap<string, string>,
  existingAgents: readonly Pick<CustomAgentSummary, 'id' | 'name'>[],
) {
  const live = directRemotes.filter(item => item.deliverable)
  const candidates = [...existingAgents, ...live.map(item => ({ id: item.key, name: item.agent.name }))]
  const selected = candidates.filter(item => isPickedRecipient(item.name, item.id, picks))
  const resolved = resolveMentionDispatchTargets(text, selected)
  const byKey = new Map(live.map(item => [item.key, item]))
  const directs = resolved.mentions.flatMap(id => byKey.get(id) ?? [])
  const pinned = selected.some(
    item =>
      resolved.mentions.includes(item.id)
      && picks.has(item.name.trim().toLowerCase())
      && candidates.some(other => other.id !== item.id && other.name.trim().toLowerCase() === item.name.trim().toLowerCase()),
  )
  return { ...resolved, directs, pinned, unknown: unknownRoomAddress(text, selected) }
}

/** Freeze the first delivery without prescribing later handoffs. Older Hosts can only pin a whole plan. */
export function roomTextAddress(
  recipients: ReturnType<typeof roomRecipients>,
  workspaceId: string | undefined,
  members: readonly Pick<AgentRoomMember, 'agentId'>[],
  agents: readonly Pick<CustomAgentSummary, 'id' | 'workComputer'>[],
  directMentions: boolean,
  speakingLocalIds: string,
): Pick<AgentRoomPost, 'expectedMentions' | 'plan'> | undefined {
  const { mentions, ambiguous, unknown, directs, pinned } = recipients
  if (!mentions.length || ambiguous || unknown || directs.length || pinned) return undefined
  const audience = members.map(member => member.agentId)
  if (!mentions.every(id => audience.includes(id) && agents.some(a => a.id === id && !a.workComputer))) return undefined
  if (mentions.length === 1 && speakingLocalIds.split(',').includes(mentions[0])) return undefined
  const preview = { audience, workspaceId: workspaceId ?? null, responders: mentions }
  return directMentions ? { expectedMentions: preview } : { plan: { ...preview, mode: mentions.length === 1 ? 'single' : 'parallel' } }
}

function sessionMentionPriority(task: TaskSummary, preferWorkspaceId?: string): number {
  const sameProject = preferWorkspaceId && task.workspaceId === preferWorkspaceId ? 0 : 1
  if (task.status === 'waiting-approval' || (task.pendingQuestions ?? 0) > 0) return sameProject * 10 + 0
  if (task.status === 'running') return sameProject * 10 + 1
  if (task.status === 'failed') return sameProject * 10 + 2
  return sameProject * 10 + 3
}

export function isRoomCodeReference(task: TaskSummary | undefined): task is TaskSummary {
  return (
    !!task
    && !task.reviewOf
    && !task.roomOf
    && !task.personal
    && !task.agent
    && !task.agentPrivate
    && !task.generalChat
    && !task.automationId
    && !task.pluginCreation
  )
}

export function filterMentionSessions(query: string, tasks: readonly TaskSummary[], preferWorkspaceId?: string): TaskSummary[] {
  const needle = query.trim().toLowerCase()
  return tasks
    .filter(t => !t.archived && isRoomCodeReference(t))
    .filter(
      t =>
        !needle
        || (t.title ?? '').toLowerCase().includes(needle)
        || (t.worktree?.branch ?? t.branch ?? '').toLowerCase().includes(needle)
        || t.id.toLowerCase().includes(needle),
    )
    .sort(
      (a, b) =>
        sessionMentionPriority(a, preferWorkspaceId) - sessionMentionPriority(b, preferWorkspaceId)
        || b.updatedAt.localeCompare(a.updatedAt),
    )
    .slice(0, 10)
}

/** Ephemeral in-memory handoff when a user brings a Code session into an Agent Chat Room from its header menu. */
const pendingRoomSessionRefs = new Map<string, { id: string; title: string }>()
const pendingRoomRefListeners = new Map<string, Set<() => void>>()

export function queueRoomSessionRef(roomId: string, session: { id: string; title: string }): void {
  pendingRoomSessionRefs.set(roomId, session)
  const listeners = pendingRoomRefListeners.get(roomId)
  if (listeners) {
    for (const notify of listeners) notify()
  }
}

export function takeRoomSessionRef(roomId: string): { id: string; title: string } | undefined {
  const item = pendingRoomSessionRefs.get(roomId)
  if (item) pendingRoomSessionRefs.delete(roomId)
  return item
}

export function subscribeRoomSessionRef(roomId: string, onNotify: () => void): () => void {
  let set = pendingRoomRefListeners.get(roomId)
  if (!set) {
    set = new Set()
    pendingRoomRefListeners.set(roomId, set)
  }
  set.add(onNotify)
  return () => {
    set?.delete(onNotify)
    if (set?.size === 0) pendingRoomRefListeners.delete(roomId)
  }
}

/** Extracts explicit Code session IDs referenced inside a message (e.g. `@#<id>` or `[code-session:<id>]`) that exist in `taskById`. */
export function extractReferencedSessionIds(
  text: string,
  taskById: ReadonlyMap<string, TaskSummary>,
  explicit?: readonly string[],
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (id: string) => {
    if (seen.has(id) || !isRoomCodeReference(taskById.get(id))) return
    seen.add(id)
    out.push(id)
  }
  if (explicit) {
    for (const id of explicit) push(id)
  }
  for (const match of text.matchAll(/(?:@#\[?code-session:|\[code-session:|@#)([A-Za-z0-9_-]{8,128})\]?/gu)) {
    const id = match[1]
    if (id) push(id)
  }
  return out
}

export interface RoomPermissionOption {
  value: string
  label: string
  description?: string
  allowed: boolean
}

const BUILTIN_MODE_LABELS: Record<(typeof BUILTIN_MODES)[number], string> = {
  plan: '只读规划',
  ask: '先问你',
  rule: '按规则放行',
  model: '由模型判断',
  never: '不再询问',
}

/** Lists selectable permission modes for a room member's Harness, gated by the calling device's scopes. */
export function roomMemberPermissionOptions(harness: HarnessInfo | undefined, scopes: ReadonlySet<DeviceScope>): RoomPermissionOption[] {
  if (!harness) return []
  if (harness.capabilities.models.owner === 'latch') {
    return BUILTIN_MODES.map(mode => ({
      value: mode,
      label: BUILTIN_MODE_LABELS[mode],
      description: BUILTIN_MODE_TIERS[mode].line,
      allowed: modeScopes(mode).every(scope => scopes.has(scope)),
    }))
  }
  const ladder = harness.permission?.modes ?? Object.keys(harness.permission?.modeTiers ?? {})
  if (!ladder.length) return []
  return ladder.map(value => {
    const info = harness.permission?.modeTiers?.[value]
    const tier = info?.tier ?? 'never'
    return {
      value,
      label: info?.name ?? value,
      ...(info?.line ? { description: info.line } : {}),
      allowed: modeScopes(tier).every(scope => scopes.has(scope)),
    }
  })
}

/** Resolves a room member's active permission mode value & display label (room override > Agent default > Harness default). */
export function activeRoomMemberMode(
  member: Pick<AgentRoomMember, 'harnessOverride' | 'modeOverride'> | undefined,
  agent: Pick<CustomAgentSummary, 'harnessId' | 'engineOptions'> | undefined,
  harness: HarnessInfo | undefined,
): { value: string; label: string } | undefined {
  if (!harness) return undefined
  const sameHarness = !member?.harnessOverride || member.harnessOverride === agent?.harnessId
  const options = harness.catalogue?.options
  const modeOptId = options?.find(opt => opt.category === 'mode')?.id
  const fromAgent = sameHarness
    ? (agent?.engineOptions?.[LADDER_MODE] ?? (modeOptId ? agent?.engineOptions?.[modeOptId] : undefined) ?? agent?.engineOptions?.mode)
    : undefined
  const value =
    member?.modeOverride
    ?? fromAgent
    ?? (harness.capabilities.models.owner === 'latch' ? 'ask' : (harness.permission?.startMode ?? harness.permission?.modes?.[0]))
  if (!value) return undefined
  if (harness.capabilities.models.owner === 'latch') {
    const label = (BUILTIN_MODE_LABELS as Record<string, string>)[value] ?? value
    return { value, label }
  }
  const label = harness.permission?.modeTiers?.[value]?.name ?? value
  return { value, label }
}

export function localAgentsOf(snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>): CustomAgentSummary[] {
  return (listedAgents(snapshot) ?? []).filter(agent => !agent.workComputer)
}

/** All Agents eligible to participate in a chat room (local first, then paired work-computer / SSH Agents). */
export function roomAgentsOf(snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>): CustomAgentSummary[] {
  return (listedAgents(snapshot) ?? []).toSorted(
    (a, b) => Number(Boolean(a.workComputer)) - Number(Boolean(b.workComputer)) || a.name.localeCompare(b.name),
  )
}

export interface RoomComputerBadge {
  hostId: string
  label: string
  ssh: boolean
  online: boolean
  paired: boolean
  state?: ComputerSummary['state']
}

/** Resolves a safe display badge for a remote/SSH computer bound to an Agent or remote room turn. */
export function computerBadgeOf(
  hostId: string | undefined,
  computers: readonly ComputerSummary[] | undefined,
): RoomComputerBadge | undefined {
  if (!hostId) return undefined
  const found = computers?.find(c => !c.local && c.hostId === hostId)
  if (!found) {
    return {
      hostId,
      label: `${ROOM_COPY.remoteComputer} · ${hostId.slice(0, 6)}`,
      ssh: false,
      online: false,
      paired: false,
    }
  }
  const ssh = Boolean(found.sshTarget)
  return {
    hostId,
    label: ssh ? `SSH · ${found.name}` : found.name,
    ssh,
    online: found.state === 'online',
    paired: true,
    state: found.state,
  }
}

const REMOTE_CUSTOM_AGENT_ID = /^agt_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export interface DirectRemoteRoomAgent {
  key: string
  hostId: string
  computerName: string
  ssh: boolean
  agent: ComputerAgent
  /** Matches `computers.cjs` `workAgents` + `custom-agents.ts` deliverability requirements. */
  deliverable: boolean
  /** Human-readable explanation when `deliverable === false`. */
  reason?: string
}

/**
 * Shared remote Agent deliverability check aligned with main-process `workAgents()` (`computers.cjs`) and Host
 * `custom-agents.ts` binding rules: requires online computer, `run` scope, `agentDelivery` capability, a custom Agent
 * ID (`agt_...`), and `agent.available === true`.
 */
export function remoteRoomDeliverability(
  computer: Pick<ComputerSummary, 'state' | 'canRun' | 'canDeliverAgent'>,
  agent: Pick<ComputerAgent, 'id' | 'available'>,
): { deliverable: true } | { deliverable: false; reason: string } {
  if (computer.state === 'connecting') return { deliverable: false, reason: ROOM_COPY.remoteConnecting }
  if (computer.state !== 'online') return { deliverable: false, reason: ROOM_COPY.remoteOffline }
  if (!REMOTE_CUSTOM_AGENT_ID.test(agent.id)) return { deliverable: false, reason: ROOM_COPY.remoteCustomOnly }
  if (computer.canRun === false) return { deliverable: false, reason: ROOM_COPY.remoteNeedsRun }
  if (computer.canDeliverAgent === false) return { deliverable: false, reason: ROOM_COPY.remoteRequiresUpdate }
  if (agent.available !== true) return { deliverable: false, reason: ROOM_COPY.remoteNotReady }
  return { deliverable: true }
}

const REMOTE_DISCOVERABLE_STATES = new Set<ComputerSummary['state']>(['online', 'connecting', 'offline', 'sleeping', 'stopping'])

/**
 * Agents hosted on paired remote/SSH computers that do NOT yet have a local `workComputer` binding.
 * Includes temporarily reconnecting/offline computers (marked non-deliverable with reason) so devbox Agents
 * never mysteriously vanish during brief SSH reconnects.
 */
export function directRemoteRoomAgentsOf(
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>,
  computers: readonly ComputerSummary[] | undefined,
): DirectRemoteRoomAgent[] {
  if (!computers?.length) return []
  const boundTargets = new Set<string>()
  for (const existing of listedAgents(snapshot) ?? []) {
    if (existing.workComputer) {
      boundTargets.add(`${existing.workComputer.hostId}:${existing.workComputer.agentId}`)
    }
  }
  const out: DirectRemoteRoomAgent[] = []
  for (const computer of computers) {
    if (computer.local || !REMOTE_DISCOVERABLE_STATES.has(computer.state) || !computer.agents?.length) continue
    for (const agent of computer.agents) {
      if (boundTargets.has(`${computer.hostId}:${agent.id}`)) continue
      const eligibility = remoteRoomDeliverability(computer, agent)
      out.push({
        key: `remote:${computer.hostId}:${agent.id}`,
        hostId: computer.hostId,
        computerName: computer.name,
        ssh: Boolean(computer.sshTarget),
        agent,
        deliverable: eligibility.deliverable,
        ...(!eligibility.deliverable ? { reason: eligibility.reason } : {}),
      })
    }
  }
  return out
}

/**
 * Reuses an existing local `workComputer` binding (or an ID created earlier in the same flow) for `{ hostId, agentId }`,
 * or creates one idempotently on the local Host using an explicit `requestId` so partial failures recover cleanly.
 */
export async function ensureWorkComputerAgent(
  api: HostApi,
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>,
  target: Pick<DirectRemoteRoomAgent, 'hostId' | 'agent'>,
  options?: { requestId?: string; resolvedCache?: Map<string, string> },
): Promise<string> {
  const cacheKey = `${api.scope}${target.hostId}:${target.agent.id}`
  const cached = options?.resolvedCache?.get(cacheKey)
  if (cached) return cached
  const existing = (listedAgents(snapshot) ?? []).find(
    item => item.workComputer?.hostId === target.hostId && item.workComputer?.agentId === target.agent.id,
  )
  if (existing) {
    options?.resolvedCache?.set(cacheKey, existing.id)
    return existing.id
  }
  const created = await api<CustomAgent & { agent?: CustomAgent }>('custom-agents', {
    method: 'POST',
    body: {
      requestId: options?.requestId ?? newRequestId(),
      name: target.agent.name,
      description: '',
      instructions: '',
      harnessId: 'standard',
      mode: 'agent',
      skills: [],
      workComputer: { hostId: target.hostId, agentId: target.agent.id },
      ...(target.agent.avatar ? { avatar: target.agent.avatar } : {}),
    },
  })
  const createdId = created.agent?.id ?? created.id
  options?.resolvedCache?.set(cacheKey, createdId)
  return createdId
}

export type RoomTimelineBlock =
  | { kind: 'message'; message: AgentRoomMessage; index: number }
  | { kind: 'dispatch'; groupId: string; messages: Array<{ message: AgentRoomMessage; index: number }> }

type RoomFoldAttentionKind = 'approval' | 'question' | 'failed' | 'stuck'

export interface RoomProcessFoldBlock {
  kind: 'fold'
  roundId: string
  stepCount: number
  participantIds: string[]
  changedFiles: number
  autoExpand: boolean
  attentionKind?: RoomFoldAttentionKind
  beforeBlocks: RoomTimelineBlock[]
  featuredBlocks: RoomTimelineBlock[]
  afterBlocks: RoomTimelineBlock[]
}

export type RoomDisplayBlock = RoomTimelineBlock | RoomProcessFoldBlock

export function isSubstantiveRoomReply(message: AgentRoomMessage): boolean {
  if (message.author.kind !== 'agent' || message.status === 'cancelled') return false
  const trimmed = message.text.trim()
  if (trimmed.length > 0 && trimmed !== ROOM_NO_REPLY_TEXT) return true
  if (message.hasUi) return true
  if (message.delivery && message.delivery.files > 0) return true
  return false
}

export function isUnsettledRoomTurnMessage(message: AgentRoomMessage): boolean {
  if (message.remote) {
    return (
      message.remote.status === 'prepared'
      || message.remote.status === 'offline'
      || message.remote.status === 'unknown'
      || message.remote.status === 'running'
      || message.remote.status === 'waiting-approval'
    )
  }
  return isUnsettledLocalRoomStatus(message.status)
}

/**
 * True when a `person-spoke` system hold line (`author.kind === 'system'` with `triggerMessageId`) is still
 * actionable (`POST /control` `action: 'resume'` + `messageId`) and has not been resumed or superseded by a later human round.
 */
export function isResumableRoomSystemHold(messages: readonly AgentRoomMessage[], index: number): boolean {
  const msg = messages[index]
  if (!msg || msg.author.kind !== 'system' || !msg.triggerMessageId) return false
  const triggerId = msg.triggerMessageId
  for (let i = index + 1; i < messages.length; i += 1) {
    const later = messages[i]!
    if (later.author.kind === 'person' && later.plan?.mode !== 'decision') return false
    if (later.author.kind === 'agent' && later.triggerMessageId === triggerId && later.status !== 'cancelled') {
      return false
    }
  }
  return true
}

/** Pre-indexes non-cancelled Agent IDs by `triggerMessageId` in O(N) so `isRoomGatherReply` stays O(1) per row. */
export function indexRoomBatchAgents(messages: readonly AgentRoomMessage[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const m of messages) {
    if (m.author.kind === 'agent' && m.triggerMessageId && m.status !== 'cancelled') {
      let set = map.get(m.triggerMessageId)
      if (!set) {
        set = new Set<string>()
        map.set(m.triggerMessageId, set)
      }
      set.add(m.author.agentId)
    }
  }
  return map
}

/**
 * True when an Agent reply is a Rule-1 `gather` turn summarizing a >= 2-member parallel batch, whether the 1st
 * responder or a later peer finished last in that batch.
 */
export function isRoomGatherReply(
  messages: readonly AgentRoomMessage[],
  msg: Pick<AgentRoomMessage, 'author' | 'triggerMessageId' | 'relayDepth'>,
  byId?: ReadonlyMap<string, AgentRoomMessage>,
  batchAgentsByTrigger?: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (msg.author.kind !== 'agent' || !msg.triggerMessageId) return false
  const source = byId ? byId.get(msg.triggerMessageId) : messages.find(m => m.id === msg.triggerMessageId)
  if (!source || source.author.kind !== 'agent') return false
  if (source.author.agentId === msg.author.agentId) return true
  if ((msg.relayDepth ?? 0) !== (source.relayDepth ?? 0) || !source.triggerMessageId) return false
  if (batchAgentsByTrigger) {
    const peers = batchAgentsByTrigger.get(source.triggerMessageId)
    return (peers?.size ?? 0) >= 2 && peers!.has(msg.author.agentId)
  }
  let peerCount = 0
  let authorInBatch = false
  for (const m of messages) {
    if (m.author.kind === 'agent' && m.triggerMessageId === source.triggerMessageId && m.status !== 'cancelled') {
      peerCount += 1
      if (m.author.agentId === msg.author.agentId) authorInBatch = true
    }
  }
  return peerCount >= 2 && authorInBatch
}

export interface FoldRoomTimelineOptions {
  taskById?: ReadonlyMap<string, TaskSummary>
  approvalSessionIds?: ReadonlySet<string>
  stuckAgentIds?: ReadonlySet<string>
  anchoredMessageId?: string
}

/**
 * Collapses intermediate collaboration steps in multi-turn rounds (>= 2 Agent turns under one human prompt) into a
 * single expandable summary line while keeping the final substantive reply (or active streaming follow-up) prominent.
 * Automatically expands whenever any member in the round awaits approval/question, failed, may be stuck, or is anchored.
 */
export function foldRoomTimelineRounds(blocks: readonly RoomTimelineBlock[], options: FoldRoomTimelineOptions = {}): RoomDisplayBlock[] {
  if (blocks.length < 2) return [...blocks]
  const { taskById, approvalSessionIds, stuckAgentIds, anchoredMessageId } = options
  const out: RoomDisplayBlock[] = []

  const flushRound = (roundId: string, promptId: string | undefined, roundBlocks: RoomTimelineBlock[]) => {
    if (roundBlocks.length === 0) return
    const agentMsgById = new Map<string, AgentRoomMessage>()
    for (const block of roundBlocks) {
      if (block.kind === 'dispatch') {
        for (const entry of block.messages) {
          if (entry.message.author.kind === 'agent' && entry.message.status !== 'cancelled') {
            agentMsgById.set(entry.message.id, entry.message)
          }
        }
      } else if (block.message.author.kind === 'agent' && block.message.status !== 'cancelled') {
        agentMsgById.set(block.message.id, block.message)
      }
    }
    const agentMsgs = [...agentMsgById.values()]
    if (agentMsgs.length < 2) {
      out.push(...roundBlocks)
      return
    }

    const hasFollowUp = agentMsgs.some(
      m => (m.relayDepth ?? 0) > 0 || (promptId !== undefined && m.triggerMessageId !== undefined && m.triggerMessageId !== promptId),
    )
    const unsettledMsgs = agentMsgs.filter(m => isUnsettledRoomTurnMessage(m))
    // Keep the initial parallel fan-out live and unfolded until it settles or spawns a follow-up step.
    if (unsettledMsgs.length > 0 && !hasFollowUp) {
      out.push(...roundBlocks)
      return
    }

    const featuredIds = new Set<string>()
    if (unsettledMsgs.length > 0) {
      const lastUnsettled = unsettledMsgs.at(-1)!
      if (lastUnsettled.dispatchGroupId) {
        for (const m of unsettledMsgs) {
          if (m.dispatchGroupId === lastUnsettled.dispatchGroupId) featuredIds.add(m.id)
        }
      } else {
        featuredIds.add(lastUnsettled.id)
      }
    } else {
      const featured = agentMsgs.findLast(m => isSubstantiveRoomReply(m)) ?? agentMsgs.at(-1)!
      featuredIds.add(featured.id)
    }

    const foldedAgentMsgs = agentMsgs.filter(m => !featuredIds.has(m.id))
    if (foldedAgentMsgs.length === 0) {
      out.push(...roundBlocks)
      return
    }

    let attentionKind: RoomFoldAttentionKind | undefined
    for (const m of agentMsgs) {
      const sideTask = m.sideSessionId ? taskById?.get(m.sideSessionId) : undefined
      const needsApproval =
        m.status === 'waiting-approval'
        || m.remote?.status === 'waiting-approval'
        || sideTask?.status === 'waiting-approval'
        || Boolean(m.sideSessionId && approvalSessionIds?.has(m.sideSessionId))
      if (needsApproval) {
        attentionKind = 'approval'
        break
      }
      if (sideTask && (sideTask.pendingQuestions ?? 0) > 0) {
        attentionKind = 'question'
        break
      }
      const hasFailed =
        m.status === 'failed'
        || m.status === 'unknown'
        || m.remote?.status === 'failed'
        || m.remote?.status === 'interrupted'
        || m.remote?.status === 'offline'
        || m.remote?.status === 'unknown'
      if (hasFailed && !attentionKind) {
        attentionKind = 'failed'
      } else if (m.author.kind === 'agent' && stuckAgentIds?.has(m.author.agentId) && !attentionKind) {
        attentionKind = 'stuck'
      }
    }

    const anchorInFold = anchoredMessageId !== undefined && foldedAgentMsgs.some(m => m.id === anchoredMessageId)
    const autoExpand = attentionKind !== undefined || anchorInFold

    const isFoldableBlock = (block: RoomTimelineBlock): boolean => {
      if (block.kind === 'dispatch') {
        return !block.messages.some(entry => featuredIds.has(entry.message.id) && isUnsettledRoomTurnMessage(entry.message))
      }
      return block.message.author.kind === 'agent' && !featuredIds.has(block.message.id)
    }

    let firstFeaturedBlockIdx = -1
    let lastFeaturedBlockIdx = -1
    for (let i = 0; i < roundBlocks.length; i += 1) {
      if (!isFoldableBlock(roundBlocks[i]!)) {
        const b = roundBlocks[i]!
        const isFeaturedAgent =
          (b.kind === 'message' && b.message.author.kind === 'agent' && featuredIds.has(b.message.id))
          || (b.kind === 'dispatch' && b.messages.some(entry => featuredIds.has(entry.message.id)))
        if (isFeaturedAgent) {
          if (firstFeaturedBlockIdx < 0) firstFeaturedBlockIdx = i
          lastFeaturedBlockIdx = i
        }
      }
    }
    if (firstFeaturedBlockIdx < 0) {
      out.push(...roundBlocks)
      return
    }

    const beforeBlocks: RoomTimelineBlock[] = []
    const featuredBlocks: RoomTimelineBlock[] = []
    const afterBlocks: RoomTimelineBlock[] = []
    for (let i = 0; i < roundBlocks.length; i += 1) {
      const b = roundBlocks[i]!
      if (isFoldableBlock(b)) {
        if (i < firstFeaturedBlockIdx) beforeBlocks.push(b)
        else if (i > lastFeaturedBlockIdx) afterBlocks.push(b)
        else beforeBlocks.push(b)
      } else {
        featuredBlocks.push(b)
      }
    }

    if (beforeBlocks.length === 0 && afterBlocks.length === 0) {
      out.push(...roundBlocks)
      return
    }

    const participantIds: string[] = []
    let changedFiles = 0
    for (const m of foldedAgentMsgs) {
      if (m.author.kind === 'agent' && !participantIds.includes(m.author.agentId)) {
        participantIds.push(m.author.agentId)
      }
      if (m.delivery?.files) changedFiles += m.delivery.files
    }

    out.push({
      kind: 'fold',
      roundId,
      stepCount: foldedAgentMsgs.length,
      participantIds,
      changedFiles,
      autoExpand,
      ...(attentionKind ? { attentionKind } : {}),
      beforeBlocks,
      featuredBlocks,
      afterBlocks,
    })
  }

  let currentRoundId = 'head'
  let currentPromptId: string | undefined
  let currentRound: RoomTimelineBlock[] = []

  for (const block of blocks) {
    if (block.kind === 'message' && block.message.author.kind === 'person' && block.message.plan?.mode !== 'decision') {
      flushRound(currentRoundId, currentPromptId, currentRound)
      currentRound = []
      currentRoundId = block.message.id
      currentPromptId = block.message.id
      out.push(block)
      continue
    }
    currentRound.push(block)
  }
  flushRound(currentRoundId, currentPromptId, currentRound)
  return out
}

/**
 * Groups parallel multi-Agent turns (2+ targets sharing `dispatchGroupId`) into a single orchestration matrix card
 * while still emitting completed text replies beneath it. Single-target turns (local OR remote) always render
 * directly as inline chat rows so solo remote/SSH conversations feel native to the group chat.
 */
export function groupRoomTimeline(messages: readonly AgentRoomMessage[]): RoomTimelineBlock[] {
  const byGroup = new Map<string, Array<{ message: AgentRoomMessage; index: number }>>()
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!
    if (m.dispatchGroupId && m.author.kind === 'agent') {
      const list = byGroup.get(m.dispatchGroupId) ?? []
      list.push({ message: m, index: i })
      byGroup.set(m.dispatchGroupId, list)
    }
  }
  const emittedGroups = new Set<string>()
  const blocks: RoomTimelineBlock[] = []
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!
    const groupId = m.dispatchGroupId && m.author.kind === 'agent' ? m.dispatchGroupId : undefined
    const group = groupId ? byGroup.get(groupId) : undefined
    const showMatrix = Boolean(group && group.length >= 2)
    if (showMatrix && groupId && group) {
      if (!emittedGroups.has(groupId)) {
        emittedGroups.add(groupId)
        blocks.push({ kind: 'dispatch', groupId, messages: group })
      }
      // Emit replies (local or synced remote) once they have actual text, suppressing empty placeholders shown in the card.
      if (m.text.trim().length > 0) {
        blocks.push({ kind: 'message', message: m, index: i })
      }
      continue
    }
    blocks.push({ kind: 'message', message: m, index: i })
  }
  return blocks
}

export type RoomAgentSurfaceKind = 'compact' | 'rich'

const ROOM_GROUP_WINDOW_MS = 5 * 60_000
const ROOM_TIME_DIVIDER_GAP_MS = 15 * 60_000

/**
 * Classifies a Chatroom Agent reply as a compact IM soft bubble or a full-width rich surface.
 * Strictly monotonic as text streams so a reply never oscillates width mid-generation.
 */
export function roomAgentSurfaceKind(text: string): RoomAgentSurfaceKind {
  const trimmed = text.trim()
  if (!trimmed) return 'compact'
  if (trimmed.length >= 180) return 'rich'
  if (trimmed.includes('```')) return 'rich'
  if (/(?:^|\n)#{1,4}\s/u.test(trimmed)) return 'rich'
  if (/(?:^|\n)\|[^\n]*\|\s*\n\|[\s:|-]+\|/u.test(trimmed)) return 'rich'
  if (trimmed.includes('\n\n') && trimmed.length >= 110) return 'rich'
  let nonEmptyLines = 0
  for (const line of trimmed.split('\n')) {
    if (line.trim().length > 0) {
      nonEmptyLines += 1
      if (nonEmptyLines >= 4) return 'rich'
    }
  }
  return 'compact'
}

function sameLocalCalendarDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** True when `current` immediately continues `prev` from the same speaker within 5 min without a quote break. */
export function isGroupedRoomContinuation(prev: AgentRoomMessage | undefined, current: AgentRoomMessage): boolean {
  if (!prev || prev.author.kind === 'system' || current.author.kind === 'system') return false
  if (prev.author.kind !== current.author.kind) return false
  if (current.replyToId) return false
  if (prev.status === 'failed' || (prev.delivery?.files ?? 0) > 0) return false
  if (prev.author.kind === 'agent' && current.author.kind === 'agent') {
    if (prev.author.agentId !== current.author.agentId) return false
    if (prev.author.harnessId !== current.author.harnessId) return false
    if ((prev.remote?.hostId ?? '') !== (current.remote?.hostId ?? '')) return false
  }
  const prevDate = new Date(prev.at)
  const curDate = new Date(current.at)
  const prevMs = prevDate.getTime()
  const curMs = curDate.getTime()
  if (Number.isNaN(prevMs) || Number.isNaN(curMs)) return false
  const delta = curMs - prevMs
  return delta >= 0 && delta < ROOM_GROUP_WINDOW_MS && sameLocalCalendarDay(prevDate, curDate)
}

/** True when a quiet IM time separator should appear between `prevAt` and `currentAt` (>= 15 min or new day). */
export function shouldShowRoomTimeDivider(prevAt: string | number | undefined, currentAt: string | number): boolean {
  if (prevAt === undefined) return false
  const prevDate = new Date(prevAt)
  const curDate = new Date(currentAt)
  const prevMs = prevDate.getTime()
  const curMs = curDate.getTime()
  if (Number.isNaN(prevMs) || Number.isNaN(curMs)) return false
  if (!sameLocalCalendarDay(prevDate, curDate)) return true
  return curMs - prevMs >= ROOM_TIME_DIVIDER_GAP_MS
}

/** Formats an IM-style quiet time separator (HH:MM today, 昨天 HH:MM, or M月D日 HH:MM). */
export function formatRoomTimeDivider(at: string | number, nowMs = Date.now()): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  const now = new Date(nowMs)
  const clock = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (sameLocalCalendarDay(date, now)) return clock
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  const zh = typeof document === 'undefined' || document.documentElement.lang !== 'en'
  if (sameLocalCalendarDay(date, yesterday)) return zh ? `昨天 ${clock}` : `Yesterday ${clock}`
  if (date.getFullYear() === now.getFullYear()) {
    return zh
      ? `${date.getMonth() + 1}月${date.getDate()}日 ${clock}`
      : `${date.toLocaleDateString('en', { month: 'short', day: 'numeric' })} ${clock}`
  }
  return zh
    ? `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clock}`
    : `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${clock}`
}

export function formatDurationCompact(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 1_000) return undefined
  const seconds = Math.round(ms / 1_000)
  if (seconds < 60) return `${seconds}s`
  const mins = Math.floor(seconds / 60)
  const rem = seconds % 60
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`
}

export function remoteStatusLabel(status: AgentRoomRemoteStatus, hasSession: boolean): string {
  switch (status) {
    case 'prepared':
      return ROOM_COPY.remotePrepared
    case 'offline':
      return ROOM_COPY.remoteOffline
    case 'unknown':
      return ROOM_COPY.remoteUnknown
    case 'running':
      return ROOM_COPY.remoteRunning
    case 'waiting-approval':
      return ROOM_COPY.remoteWaitingApproval
    case 'completed':
      return ROOM_COPY.remoteCompleted
    case 'failed':
      return hasSession ? ROOM_COPY.remoteFailed : ROOM_COPY.remoteUndelivered
    case 'cancelled':
      return ROOM_COPY.remoteCancelled
    case 'interrupted':
      return ROOM_COPY.remoteInterrupted
  }
}

const REMOTE_POLL_STATES = new Set<AgentRoomRemoteStatus>(['unknown', 'running', 'waiting-approval'])

/** Reads one active/unconfirmed remote room turn at a time while the room is open and visible, and nudges main when a prepared remote turn is ready. */
export function useRemoteRoomRefresh(
  detail: AgentRoomDetail | undefined,
  computers: readonly ComputerSummary[] | undefined,
  bridge: ShellComputers | null,
  onRefresh: () => void,
): void {
  const syncStamps = (detail?.messages ?? [])
    .filter(
      msg =>
        msg.remote
        && ((msg.remote.status === 'prepared' && !msg.remote.deviceId)
          || (msg.remote.status === 'offline' && !msg.remote.deviceId)
          || (msg.remote.deviceId && REMOTE_POLL_STATES.has(msg.remote.status)))
        && computers?.some(c => !c.local && c.hostId === msg.remote?.hostId && c.state === 'online'),
    )
    .map(msg => `${msg.id}:${msg.remote!.status}:${msg.remote!.revision}`)
    .join(',')
  const lastNudgedRef = useRef('')
  useEffect(() => {
    if (!syncStamps || !bridge?.syncRoomTurns) return
    if (lastNudgedRef.current === syncStamps) return
    lastNudgedRef.current = syncStamps
    void bridge.syncRoomTurns().catch(() => {})
  }, [syncStamps, bridge])

  const candidates = (detail?.messages ?? []).filter(
    msg =>
      msg.remote
      && msg.remote.deviceId
      && REMOTE_POLL_STATES.has(msg.remote.status)
      && computers?.some(c => !c.local && c.hostId === msg.remote?.hostId && c.state === 'online'),
  )
  const roomId = detail?.room.id
  const tickOne = useStableCallback(async (index: number) => {
    const target = candidates[index % candidates.length]
    if (!roomId || !target || !bridge?.refreshRoomTurn || document.visibilityState !== 'visible') return false
    try {
      await bridge.refreshRoomTurn(roomId, target.id)
    } catch {
      // Latest receipt may already have settled.
    }
    onRefresh()
    return true
  })
  const enabled = Boolean(roomId && bridge?.refreshRoomTurn && candidates.length > 0)
  useEffect(() => {
    if (!enabled) return
    let stopped = false
    let index = 0
    const tick = async () => {
      if (await tickOne(index)) index += 1
      if (!stopped) timer = window.setTimeout(() => void tick(), 2_000)
    }
    let timer = window.setTimeout(() => void tick(), 2_000)
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [enabled, tickOne])
}

export function roomHarnessLabel(catalog: AppSnapshot['catalog'], harnessId: string): string {
  return findHarness(catalog, harnessId)?.capabilities.display.label ?? harnessId
}

export function roomsEnabled(snapshot: Pick<AppSnapshot, 'catalog'>): boolean {
  return snapshot.catalog?.features?.agentRooms === true
}

// ---- API helpers ----

export function createAgentRoom(
  api: HostApi,
  input: Omit<AgentRoomCreate, 'requestId'> & { requestId?: string },
): Promise<{ room: AgentRoomDetail }> {
  return api<{ room: AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: { ...input, requestId: input.requestId ?? newRequestId() },
  })
}

export function fetchAgentRoom(
  api: HostApi,
  roomId: string,
  options?: { limit?: number; before?: string; after?: string; signal?: AbortSignal },
): Promise<AgentRoomDetail> {
  const params = new URLSearchParams()
  if (options?.limit) params.set('limit', String(options.limit))
  if (options?.before) params.set('before', options.before)
  if (options?.after) params.set('after', options.after)
  const qs = params.toString()
  return api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}${qs ? `?${qs}` : ''}`, {
    ...(options?.signal ? { signal: options.signal } : {}),
  })
}

async function fetchAgentRoomConditional(
  api: HostApi,
  roomId: string,
  options: { limit?: number; before?: string; after?: string; signal?: AbortSignal; ifNoneMatch?: string },
): Promise<{ status: number; data?: AgentRoomDetail; etag?: string }> {
  const params = new URLSearchParams()
  if (options.limit) params.set('limit', String(options.limit))
  if (options.before) params.set('before', options.before)
  if (options.after) params.set('after', options.after)
  const qs = params.toString()
  let status = 200
  let etag: string | undefined
  const data = await api<AgentRoomDetail | undefined>(`agent-rooms/${encodeURIComponent(roomId)}${qs ? `?${qs}` : ''}`, {
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.ifNoneMatch ? { ifNoneMatch: options.ifNoneMatch, allowNotModified: true } : {}),
    onMeta: meta => {
      status = meta.status
      etag = meta.headers.get('etag') ?? undefined
    },
  })
  return { status, ...(data ? { data } : {}), ...(etag ? { etag } : {}) }
}

export function patchAgentRoom(api: HostApi, roomId: string, input: Omit<AgentRoomPatch, 'requestId'>): Promise<AgentRoomDetail> {
  return api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}`, {
    method: 'PATCH',
    body: { ...input, requestId: newRequestId() },
  })
}

/** Renames a room, retrying once with the latest revision if a member message bumped revision mid-edit. */
export async function renameAgentRoom(api: HostApi, roomId: string, baseRevision: number, title: string): Promise<AgentRoomDetail> {
  try {
    return await patchAgentRoom(api, roomId, { baseRevision, title })
  } catch (cause) {
    if (!(cause instanceof ApiError) || cause.status !== 409 || cause.code !== 'room-conflict') throw cause
    const latest = await fetchAgentRoom(api, roomId, { limit: 1 })
    return patchAgentRoom(api, roomId, { baseRevision: latest.room.revision, title })
  }
}

export function fetchAgentRoomWorktrees(api: HostApi, roomId: string): Promise<AgentRoomWorktreesSummary> {
  return api<AgentRoomWorktreesSummary>(`agent-rooms/${encodeURIComponent(roomId)}/worktrees`)
}

export async function deleteAgentRoom(
  api: HostApi,
  roomId: string,
  options?: {
    worktreeRelease?: 'keep' | 'clean' | 'selected'
    slots?: Array<{ sessionId: string; folderId: string; discard?: number; digest?: string; deleteBranch?: boolean }>
  },
): Promise<{ deleted: true; worktrees?: WorktreeBatchRemovalResult }> {
  const res = await api<{ deleted: true; worktrees?: WorktreeBatchRemovalResult }>(`agent-rooms/${encodeURIComponent(roomId)}`, {
    method: 'DELETE',
    ...(options
      ? {
          body: {
            requestId: newRequestId(),
            ...(options.worktreeRelease ? { worktreeRelease: options.worktreeRelease } : {}),
            ...(options.slots?.length ? { slots: options.slots } : {}),
          },
        }
      : {}),
  })
  evictCachedRoom(api, roomId)
  return res
}

export function postAgentRoomMessage(
  api: HostApi,
  roomId: string,
  input: Omit<AgentRoomPost, 'requestId'> & { requestId?: string },
): Promise<{ room: AgentRoomDetail; message: AgentRoomMessage; remoteDispatches?: AgentRoomRemoteDispatchRef[] }> {
  return api<{ room: AgentRoomDetail; message: AgentRoomMessage; remoteDispatches?: AgentRoomRemoteDispatchRef[] }>(
    `agent-rooms/${encodeURIComponent(roomId)}/messages`,
    {
      method: 'POST',
      body: { ...input, requestId: input.requestId ?? newRequestId() },
    },
  )
}

export function handoffAgentRoomMember(
  api: HostApi,
  roomId: string,
  agentId: string,
  input: { harnessId: string; model?: ModelRef; mode?: string },
): Promise<AgentRoomDetail> {
  const payload: AgentRoomHandoff = {
    requestId: newRequestId(),
    harnessId: input.harnessId,
    ...(input.model ? { model: input.model } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
  }
  return api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(agentId)}/handoff`, {
    method: 'POST',
    body: payload,
  })
}

export function steerAgentRoomSession(
  api: HostApi,
  roomId: string,
  sessionId: string,
  text: string,
): Promise<{ ok: true; sessionId: string }> {
  const payload: AgentRoomSteer = { requestId: newRequestId(), sessionId, text }
  return api<{ ok: true; sessionId: string }>(`agent-rooms/${encodeURIComponent(roomId)}/steer`, {
    method: 'POST',
    body: payload,
  })
}

export function controlAgentRoom(
  api: HostApi,
  roomId: string,
  action: AgentRoomControl['action'],
  options?: { agentId?: string; messageId?: string },
): Promise<AgentRoomDetail> {
  return api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}/control`, {
    method: 'POST',
    body: {
      requestId: newRequestId(),
      action,
      ...(options?.agentId ? { agentId: options.agentId } : {}),
      ...(options?.messageId ? { messageId: options.messageId } : {}),
    },
  })
}

const UNSETTLED_REMOTE_STATES = new Set<AgentRoomRemoteStatus>(['prepared', 'offline', 'unknown', 'running', 'waiting-approval'])

function isMessageSettled(m: AgentRoomMessage): boolean {
  if (m.remote) return !UNSETTLED_REMOTE_STATES.has(m.remote.status)
  if (isUnsettledLocalRoomStatus(m.status)) return false
  // Unconfirmed person submissions (`unknown`) stay unsettled; post-restart recovered local agent turns (`unknown`)
  // are terminal on Host and must never pin incremental `?after=` sync back in history.
  if (m.author.kind !== 'agent' && m.status === 'unknown') return false
  return true
}

/**
 * Anchors `?after=` strictly BEFORE the earliest unsettled message so parallel completions out of order
 * (e.g. a faster sibling settling after an older running/remote turn) are NEVER missed by incremental sync.
 */
export function lastSettledMessageId(messages: readonly AgentRoomMessage[]): string | undefined {
  for (let i = 0; i < messages.length; i += 1) {
    if (!isMessageSettled(messages[i]!)) {
      return i > 0 ? messages[i - 1]!.id : undefined
    }
  }
  return messages.at(-1)?.id
}

/**
 * Fetches full room detail once on open, then switches to incremental `?after=<lastSettledId>` delta updates
 * driven strictly by SSE snapshot `revision` / `liveRevision` changes — zero background polling.
 */
const ROOM_CACHE_LIMIT = 24
const ROOM_INITIAL_LIMIT = AGENT_ROOM_LIMITS.initialMessages

interface CachedRoomEntry {
  detail: AgentRoomDetail
  syncKey: string
  etag?: string
  etagQuery?: string
}

let cachedRoomScope = ''
const roomDetailCache = new Map<string, CachedRoomEntry>()
const roomPrefetchInFlight = new Map<
  string,
  { wantedKey: string; queryTag: string; isInitial: boolean; promise: Promise<AgentRoomDetail | undefined> }
>()

registerAgentDataCache(() => {
  cachedRoomScope = ''
  roomDetailCache.clear()
  roomPrefetchInFlight.clear()
})

export function roomSyncKeyOf(roomId: string, summary: AgentRoomSummary | undefined): string {
  if (!summary) return roomId
  const speakersStamp = activeSpeakersStamp(summary)
  return `${summary.id}:${summary.revision}:${summary.liveRevision ?? 0}:${summary.autoRelay ? 1 : 0}:${summary.pausedReason ?? ''}:${summary.memberIds.join(',')}:${speakersStamp}:${summary.attention?.kind ?? ''}:${summary.attention?.count ?? 0}`
}

function resolveRoomCacheScope(deviceId?: string): string {
  const origin = typeof location !== 'undefined' ? location.origin : ''
  const authority = currentAgentDataAuthority() ?? ''
  return `${origin}|${deviceId ?? ''}|${authority}`
}

function ensureRoomCacheScope(scope: string): void {
  if (cachedRoomScope !== scope) {
    cachedRoomScope = scope
    roomDetailCache.clear()
    roomPrefetchInFlight.clear()
  }
}

export function readCachedRoom(api: HostApi, deviceId: string | undefined, roomId: string | undefined): CachedRoomEntry | undefined {
  if (!roomId) return undefined
  ensureRoomCacheScope(resolveRoomCacheScope(deviceId))
  const key = api.scope + roomId
  const hit = roomDetailCache.get(key)
  if (!hit) return undefined
  // Touch LRU order.
  roomDetailCache.delete(key)
  roomDetailCache.set(key, hit)
  return hit
}

function writeCachedRoom(
  api: HostApi,
  deviceId: string | undefined,
  detail: AgentRoomDetail,
  syncKey: string,
  meta?: { etag?: string; etagQuery?: string },
): void {
  ensureRoomCacheScope(resolveRoomCacheScope(deviceId))
  const key = api.scope + detail.room.id
  const prev = roomDetailCache.get(key)
  roomDetailCache.delete(key)
  roomDetailCache.set(key, {
    detail,
    syncKey,
    ...(meta?.etag ? { etag: meta.etag, etagQuery: meta.etagQuery } : prev?.etag ? { etag: prev.etag, etagQuery: prev.etagQuery } : {}),
  })
  while (roomDetailCache.size > ROOM_CACHE_LIMIT) {
    const oldest = roomDetailCache.keys().next().value
    if (oldest !== undefined) roomDetailCache.delete(oldest)
  }
}

function patchCachedRoomDetail(api: HostApi, deviceId: string | undefined, detail: AgentRoomDetail): void {
  ensureRoomCacheScope(resolveRoomCacheScope(deviceId))
  const key = api.scope + detail.room.id
  const prev = roomDetailCache.get(key)
  if (!prev) return
  roomDetailCache.delete(key)
  roomDetailCache.set(key, { ...prev, detail })
}

export function evictCachedRoom(api: HostApi, roomId?: string): void {
  if (!roomId) {
    roomDetailCache.clear()
    roomPrefetchInFlight.clear()
    return
  }
  roomDetailCache.delete(api.scope + roomId)
  roomPrefetchInFlight.delete(api.scope + roomId)
}

/** Hover/focus prefetch so entering a Group Chat Room renders on Frame 0 at the latest message with zero skeleton flash. */
export function prefetchAgentRoom(api: HostApi, deviceId: string | undefined, roomId: string, summary: AgentRoomSummary | undefined): void {
  if (!roomId) return
  const scope = resolveRoomCacheScope(deviceId)
  ensureRoomCacheScope(scope)
  const key = api.scope + roomId
  const wantedKey = roomSyncKeyOf(roomId, summary)
  const existing = roomDetailCache.get(key)
  if (existing && summary && existing.syncKey === wantedKey) return
  const after = existing ? lastSettledMessageId(existing.detail.messages) : undefined
  const queryTag = after ? `after:${after}` : `limit:${ROOM_INITIAL_LIMIT}`
  const inflight = roomPrefetchInFlight.get(key)
  if (inflight && (inflight.wantedKey === wantedKey || (!after && inflight.isInitial))) return
  const ifNoneMatch = existing && existing.etagQuery === queryTag ? existing.etag : undefined
  const promise = fetchAgentRoomConditional(api, roomId, {
    ...(after ? { after } : { limit: ROOM_INITIAL_LIMIT }),
    ...(ifNoneMatch ? { ifNoneMatch } : {}),
  })
    .then(res => {
      if (cachedRoomScope !== scope) return undefined
      if (res.status === 304) {
        const base = roomDetailCache.get(key)?.detail ?? existing?.detail
        if (base) {
          writeCachedRoom(api, deviceId, base, wantedKey, { etag: res.etag ?? ifNoneMatch, etagQuery: queryTag })
        }
        return base
      }
      if (!res.data) return undefined
      const latest = roomDetailCache.get(key)?.detail
      const merged = mergeRoomDelta(latest, res.data)
      writeCachedRoom(api, deviceId, merged, wantedKey, { etag: res.etag, etagQuery: queryTag })
      return merged
    })
    .catch(() => undefined)
    .finally(() => {
      if (roomPrefetchInFlight.get(key)?.promise === promise) roomPrefetchInFlight.delete(key)
    })
  roomPrefetchInFlight.set(key, { wantedKey, queryTag, isInitial: !after, promise })
}

/**
 * Fetches initial room window (`?limit=40`) with bounded LRU + ETag caching, streams live token/tool progress directly
 * from scoped `agent-room.live` SSE frames with zero HTTP polling, and switches to incremental `?after=<lastSettledId>`
 * delta updates only on structural room transitions. Transient sync/loadOlder errors never unmount an already-loaded room.
 */
export function useAgentRoomDetail(
  snapshot: Pick<AppSnapshot, 'agentRooms'>
    & Partial<Pick<AppSnapshot, 'customAgents' | 'generalAgent'>> & { device?: Pick<AppSnapshot['device'], 'id'> },
  roomId: string | undefined,
  online: boolean,
): {
  summary: AgentRoomSummary | undefined
  detail: AgentRoomDetail | undefined
  loading: boolean
  loadingOlder: boolean
  missing: boolean
  error: string | undefined
  syncError: string | undefined
  dismissSyncError: () => void
  setDetail: (next: AgentRoomDetail) => void
  reload: () => void
  loadOlder: (limit?: number) => Promise<void>
} {
  const api = useApi()
  const deviceId = snapshot.device?.id
  const summary = useMemo(() => (roomId ? snapshot.agentRooms?.find(room => room.id === roomId) : undefined), [snapshot.agentRooms, roomId])
  const summaryRef = useRef(summary)
  summaryRef.current = summary
  const liveAgents = useMemo(
    () =>
      snapshot.customAgents !== undefined
        ? listedAgents({ customAgents: snapshot.customAgents, generalAgent: snapshot.generalAgent })
        : undefined,
    [snapshot.customAgents, snapshot.generalAgent],
  )
  const snapshotProvesMissing = Boolean(roomId && snapshot.customAgents !== undefined && summary === undefined)
  const syncKey = useMemo(() => (roomId ? roomSyncKeyOf(roomId, summary) : ''), [roomId, summary])
  const [detail, setDetailState] = useState<AgentRoomDetail | undefined>(() => readCachedRoom(api, deviceId, roomId)?.detail)
  const [loading, setLoading] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [syncError, setSyncError] = useState<string | undefined>(undefined)
  const [nonce, setNonce] = useState(0)
  const seqRef = useRef(0)
  const roomIdRef = useRef(roomId)
  roomIdRef.current = roomId
  const detailRef = useRef<AgentRoomDetail | undefined>(detail)
  detailRef.current = detail

  const dismissSyncError = useCallback(() => {
    setSyncError(undefined)
  }, [])

  const setDetail = useCallback(
    (next: AgentRoomDetail) => {
      if (next.room.id !== roomIdRef.current) {
        const cachedOther = readCachedRoom(api, deviceId, next.room.id)?.detail
        const mergedOther = mergeRoomDelta(cachedOther, next)
        writeCachedRoom(api, deviceId, mergedOther, roomSyncKeyOf(mergedOther.room.id, mergedOther.room))
        return
      }
      setDetailState(prev => {
        const base = prev?.room.id === next.room.id ? prev : readCachedRoom(api, deviceId, next.room.id)?.detail
        const merged = mergeRoomDelta(base, next)
        writeCachedRoom(api, deviceId, merged, roomSyncKeyOf(merged.room.id, merged.room))
        return merged
      })
      setNotFound(false)
      setError(undefined)
      setSyncError(undefined)
    },
    [api, deviceId],
  )

  const reload = useCallback(() => {
    if (!detailRef.current) {
      if (roomId) evictCachedRoom(api, roomId)
    }
    setNotFound(false)
    setError(undefined)
    setSyncError(undefined)
    setNonce(n => n + 1)
  }, [api, roomId])

  const loadOlder = useCallback(
    async (limit = 60) => {
      const current = detailRef.current
      if (!roomId || !current || current.room.id !== roomId || !current.hasOlder || loadingOlder) return
      const firstId = current.messages[0]?.id
      if (!firstId) return
      setLoadingOlder(true)
      try {
        const authority = resolveRoomCacheScope(deviceId)
        const older = await fetchAgentRoom(api, roomId, { before: firstId, limit })
        setDetailState(prev => {
          if (authority !== resolveRoomCacheScope(deviceId) || !prev || prev.room.id !== roomId) return prev
          const existingIds = new Set(prev.messages.map(m => m.id))
          const prepended = older.messages.filter(m => !existingIds.has(m.id))
          // A page before the anchor cannot certify that we have the newest decisions at its revision.
          // Keep the current sync key until the tail (including its full ignored ID set) arrives.
          const next: AgentRoomDetail = {
            ...prev,
            messages: retainedMessages([...prepended, ...prev.messages]),
            ...(older.hasOlder ? { hasOlder: true as const } : { hasOlder: undefined }),
          }
          writeCachedRoom(api, deviceId, next, roomSyncKeyOf(next.room.id, next.room))
          return next
        })
        setSyncError(undefined)
      } catch (cause) {
        // Never unmount an already-loaded room on a failed `loadOlder()` page fetch; surface a quiet inline notice instead.
        setSyncError(errorMessage(cause))
      } finally {
        setLoadingOlder(false)
      }
    },
    [api, roomId, loadingOlder, deviceId],
  )

  // Direct zero-HTTP subscription to `agent-room.live` SSE frames, coalesced to at most 1 React state update per frame.
  useEffect(() => {
    if (!roomId) return
    let queued: AgentRoomLiveEvent | null = null
    let rafId = 0
    const flush = () => {
      rafId = 0
      const latest = queued
      queued = null
      if (!latest) return
      setDetailState(prev => {
        const next = applyRoomLiveEvent(prev, latest)
        if (next && next !== prev) {
          patchCachedRoomDetail(api, deviceId, next)
        }
        return next
      })
    }
    const unsub = onAgentRoomLive(api, roomId, event => {
      queued = event
      if (typeof requestAnimationFrame === 'function') {
        if (!rafId) rafId = requestAnimationFrame(flush)
      } else {
        flush()
      }
    })
    return () => {
      unsub()
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
    }
  }, [api, roomId, deviceId])

  useEffect(() => {
    if (!roomId) return
    if (snapshotProvesMissing) {
      evictCachedRoom(api, roomId)
      detailRef.current = undefined
      setDetailState(undefined)
      setNotFound(true)
      setError(undefined)
      setSyncError(undefined)
      setLoading(false)
      return
    }
    setNotFound(false)
    const cached = readCachedRoom(api, deviceId, roomId)
    if (cached && detailRef.current?.room.id !== roomId) {
      detailRef.current = cached.detail
      setDetailState(cached.detail)
      setError(undefined)
      setSyncError(undefined)
    }
    if (!online) return
    const latestSummary = summaryRef.current
    const current = detailRef.current?.room.id === roomId ? detailRef.current : cached?.detail
    // Zero-RTT warm open & zero-HTTP streaming: skip GET when cached/live detail is already at or ahead of the
    // Host snapshot's structural revision, liveRevision, members, title, pause state, and attention.
    const currentOrphaned = current !== undefined && hasOrphanedLocalRow(current)
    const currentLiveResetToIdle = current !== undefined && latestSummary !== undefined && hasLiveResetToIdle(current, latestSummary)
    const currentStrictlyAhead =
      !currentOrphaned
      && !currentLiveResetToIdle
      && current !== undefined
      && latestSummary !== undefined
      && (current.room.revision > latestSummary.revision
        || (current.room.revision === latestSummary.revision && (current.room.liveRevision ?? 0) > (latestSummary.liveRevision ?? 0)))
    const alreadyCaughtUp =
      nonce === 0
      && !currentOrphaned
      && !currentLiveResetToIdle
      && current !== undefined
      && latestSummary !== undefined
      && (currentStrictlyAhead
        || (current.room.revision === latestSummary.revision
          && (current.room.liveRevision ?? 0) === (latestSummary.liveRevision ?? 0)
          && current.room.title === latestSummary.title
          && current.room.autoRelay === latestSummary.autoRelay
          && current.room.pausedReason === latestSummary.pausedReason
          && current.room.memberIds.join(',') === latestSummary.memberIds.join(',')
          && activeSpeakersStamp(current.room) === activeSpeakersStamp(latestSummary)
          && current.room.attention?.kind === latestSummary.attention?.kind
          && current.room.attention?.count === latestSummary.attention?.count))
    if ((nonce === 0 && !currentOrphaned && cached && latestSummary && cached.syncKey === syncKey) || alreadyCaughtUp) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    const seq = ++seqRef.current
    const after = current ? lastSettledMessageId(current.messages) : undefined
    const queryTag = after ? `after:${after}` : `limit:${ROOM_INITIAL_LIMIT}`
    const ifNoneMatch = cached && cached.etagQuery === queryTag ? cached.etag : undefined
    setLoading(prev => (current ? prev : true))
    const inflight = nonce === 0 ? roomPrefetchInFlight.get(api.scope + roomId) : undefined
    const canReuseInflight = Boolean(inflight && (inflight.wantedKey === syncKey || (!after && inflight.isInitial)))
    const pendingFetch =
      canReuseInflight && inflight
        ? inflight.promise.then(hit => {
            if (!hit) {
              return fetchAgentRoomConditional(api, roomId, {
                ...(after ? { after } : { limit: ROOM_INITIAL_LIMIT }),
                signal: controller.signal,
                ...(ifNoneMatch ? { ifNoneMatch } : {}),
              })
            }
            const latestSum = summaryRef.current
            if (latestSum && hit.room.revision < latestSum.revision) {
              const deltaAfter = lastSettledMessageId(hit.messages)
              return fetchAgentRoomConditional(api, roomId, {
                ...(deltaAfter ? { after: deltaAfter } : { limit: ROOM_INITIAL_LIMIT }),
                signal: controller.signal,
              }).then(delta =>
                delta.data
                  ? { ...delta, data: mergeRoomDelta(hit, delta.data) }
                  : { status: 200, data: hit, etag: roomDetailCache.get(api.scope + roomId)?.etag },
              )
            }
            return { status: 200, data: hit, etag: roomDetailCache.get(api.scope + roomId)?.etag }
          })
        : fetchAgentRoomConditional(api, roomId, {
            ...(after ? { after } : { limit: ROOM_INITIAL_LIMIT }),
            signal: controller.signal,
            ...(ifNoneMatch ? { ifNoneMatch } : {}),
          })
    void pendingFetch
      .then(res => {
        if (controller.signal.aborted || seq !== seqRef.current) return
        if (res.status === 304) {
          const base = detailRef.current?.room.id === roomId ? detailRef.current : cached?.detail
          if (base) {
            writeCachedRoom(api, deviceId, base, syncKey, { etag: res.etag ?? ifNoneMatch, etagQuery: queryTag })
          }
          setNotFound(false)
          setError(undefined)
          setSyncError(undefined)
          setLoading(false)
          return
        }
        const data = res.data
        if (!data) {
          setLoading(false)
          return
        }
        setDetailState(prev => {
          const base = prev?.room.id === roomId ? prev : cached?.detail
          const merged = mergeRoomDelta(base, data)
          writeCachedRoom(api, deviceId, merged, roomSyncKeyOf(merged.room.id, merged.room), { etag: res.etag, etagQuery: queryTag })
          return merged
        })
        setNotFound(false)
        setError(undefined)
        setSyncError(undefined)
        setLoading(false)
      })
      .catch(cause => {
        if (controller.signal.aborted || seq !== seqRef.current) return
        if (cause instanceof Error && cause.name === 'AbortError') return
        if (cause instanceof ApiError && cause.status === 404) {
          evictCachedRoom(api, roomId)
          detailRef.current = undefined
          setDetailState(undefined)
          setNotFound(true)
          setError(undefined)
          setSyncError(undefined)
          setLoading(false)
          return
        }
        // Only treat the failure as a full-page load error when no room detail exists yet; otherwise keep the room mounted!
        const hasLoadedDetail = Boolean(detailRef.current?.room.id === roomId || cached?.detail)
        if (hasLoadedDetail) {
          setSyncError(errorMessage(cause))
        } else {
          setError(errorMessage(cause))
        }
        setLoading(false)
      })
    return () => {
      controller.abort()
    }
  }, [api, roomId, syncKey, online, nonce, deviceId, snapshotProvesMissing])

  const rawMatched = snapshotProvesMissing ? undefined : detail?.room.id === roomId ? detail : readCachedRoom(api, deviceId, roomId)?.detail
  const matched = useMemo(() => reconcileRoomDetailWithSnapshot(rawMatched, summary, liveAgents), [rawMatched, summary, liveAgents])
  const missing = snapshotProvesMissing || notFound
  return {
    summary,
    detail: matched,
    loading: !missing && loading && !matched,
    loadingOlder,
    missing,
    error: matched ? undefined : error,
    syncError: matched ? syncError : undefined,
    dismissSyncError,
    setDetail,
    reload,
    loadOlder,
  }
}

export const ROOM_PREVIEW_DEFAULT_WIDTH = 860
export const ROOM_PREVIEW_DEFAULT_HEIGHT = 740
export const ROOM_PREVIEW_MIN_WIDTH = 480
export const ROOM_PREVIEW_MIN_HEIGHT = 360
export const ROOM_PREVIEW_MAX_HARD = 4096
export const ROOM_PREVIEW_MARGIN = 32

export interface RoomPreviewSize {
  width: number
  height: number
}

export function roomPreviewBounds(
  viewportWidth: number,
  viewportHeight: number,
): {
  minWidth: number
  maxWidth: number
  minHeight: number
  maxHeight: number
} {
  const maxWidth = Math.max(240, Math.min(ROOM_PREVIEW_MAX_HARD, Math.floor(viewportWidth - ROOM_PREVIEW_MARGIN)))
  const maxHeight = Math.max(240, Math.min(ROOM_PREVIEW_MAX_HARD, Math.floor(viewportHeight - ROOM_PREVIEW_MARGIN)))
  return {
    minWidth: Math.min(ROOM_PREVIEW_MIN_WIDTH, maxWidth),
    maxWidth,
    minHeight: Math.min(ROOM_PREVIEW_MIN_HEIGHT, maxHeight),
    maxHeight,
  }
}

export function clampRoomPreviewSize(
  desired: Partial<RoomPreviewSize> | undefined,
  viewportWidth: number,
  viewportHeight: number,
): RoomPreviewSize {
  const { minWidth, maxWidth, minHeight, maxHeight } = roomPreviewBounds(viewportWidth, viewportHeight)
  const rawW = desired?.width ?? ROOM_PREVIEW_DEFAULT_WIDTH
  const rawH = desired?.height ?? ROOM_PREVIEW_DEFAULT_HEIGHT
  return {
    width: Math.round(Math.min(Math.max(rawW, minWidth), maxWidth)),
    height: Math.round(Math.min(Math.max(rawH, minHeight), maxHeight)),
  }
}

export function parseRoomPreviewSize(raw: string | null): RoomPreviewSize | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return undefined
    const { width, height } = parsed as Record<string, unknown>
    if (
      typeof width !== 'number'
      || typeof height !== 'number'
      || !Number.isInteger(width)
      || !Number.isInteger(height)
      || width < 240
      || width > ROOM_PREVIEW_MAX_HARD
      || height < 240
      || height > ROOM_PREVIEW_MAX_HARD
    ) {
      return undefined
    }
    return { width, height }
  } catch {
    return undefined
  }
}

export { AGENT_ROOM_LIMITS }
