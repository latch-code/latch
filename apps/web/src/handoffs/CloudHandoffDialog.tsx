import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ComputerSummary, GitDeliveryState, HostReachability, SessionGitReposResponse, TaskDetail } from '@latch-code/protocol'
import { Button, Checkbox, Dialog, Icon, InfoGlyph, InlineNotice, SegmentedControl, Spinner, Tooltip } from '@latch-code/ui'
import { AlertCircle, CheckCircle2, CloudOff, CloudUpload, ShieldAlert } from 'lucide-react'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { isUncertain } from '../core/api.ts'
import { currentShell, shellComputers } from '../core/shell.ts'
import { dateTime, isActive } from '../format.ts'
import { readPreferences, rememberComputerStays, setPreference, usePreferences } from '../preferences.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import {
  clearPendingCloudHandoff,
  forgetCloudHandoffTrail,
  verifyCloudHandoff,
  hydratePendingCloudHandoff,
  submitCloudHandoff,
  useCloudHandoffTrail,
  usePendingCloudHandoff,
  type AgentDeliveryStatus,
  type HandoffMode,
} from './handoffStore.ts'
import { handoffNeedsLook, handoffProgress, handoffProgressText } from './handoffProgress.ts'
import { lidCheck } from './lidCheck.ts'
import { LidCheckPanel } from './LidCheckPanel.tsx'
import { combineSourceWork, leavesWorkBehind, sameCommit, sourceWork, type SourceWork } from './sourceWork.ts'

interface InspectedFolder {
  id: string
  name: string
  repoKeys?: string[]
  branch?: string
  commit?: string
  fullCommit?: string
}

interface InspectedWorkspace {
  id: string
  name: string
  repoKeys?: string[]
  branch?: string
  commit?: string
  fullCommit?: string
  folders?: InspectedFolder[]
}

interface InspectedComputer {
  hostId: string
  canRun: boolean
  harnesses: Array<{ id: string; name: string; available: boolean }>
  defaultHarnessId?: string
  workspaces: InspectedWorkspace[]
  sourceRepoKeys?: string[]
  agents: Array<{ id: string; name: string }>
  canDeliverAgent: boolean
  reachability?: HostReachability
}

/** Repositories of one session read for what a handoff leaves behind; a project holds far fewer folders. */
const MAX_SOURCE_REPOS = 16

const COPY = defineCopy(
  {
    title: '交给其他电脑继续',
    subtitle: '接手的电脑会按交接说明接着做。本机会话继续运行，未提交的改动不会同步。',
    computer: '接手的电脑',
    noComputers: '没有在线且可运行的其他电脑。请先在「设置 › 电脑」添加并连接一台（Mac 或 Linux）。',
    lockedOffline: (name: string) =>
      `接手的电脑「${name}」当前离线。已保留原请求号和目标绑定，重新连接后可核对结果。放弃记录不会停止那边的任务。`,
    mode: '承接方式',
    modeCode: '代码会话',
    modeAgent: 'Agent 接手',
    project: '目标项目',
    folder: '启动仓库目录',
    selectFolderPlaceholder: '请选择启动仓库目录',
    folderRemoved: '所选仓库目录已从接手的项目移除，请重新选择目录（下方交接说明已保留）。',
    removedFolderOption: '已移除的目录（请重选）',
    multiFolderHint: '该项目包含多个 Git 仓库。请选择要使用的仓库并核对分支与提交。',
    defaultProject: '默认目录（不绑定项目）',
    matchedRepo: '仓库匹配',
    sameNameHint: (name: string) => `发现同名项目「${name}」，但未能通过完整仓库标识唯一确认，请手动选择并核对分支。`,
    targetBaseline: (repo: string | undefined, branch: string | undefined, commit: string | undefined) =>
      [repo, branch ? `分支 ${branch}` : '', commit ? `提交 ${commit}` : ''].filter(Boolean).join(' · '),
    projectRemoved: '所选项目已从接手的电脑移除，请重新选择项目（下方交接说明已保留）。',
    removedProjectOption: '已移除的项目（请重选）',
    harness: '运行方式',
    unavailableSuffix: '（未就绪）',
    worktree: '从目标 HEAD 新建独立 Git 工作树',
    worktreeTip: '从已核对的提交创建独立工作树，保留那边原目录中的改动。',
    agent: '接手的 Agent',
    noAgents: '那台电脑暂无可接收任务的 Agent（可在那边新建 Agent 或检查「全部数据」权限）。',
    brief: '交接说明与下一步指令',
    briefCount: (n: number) => `${n} 字`,
    briefCountTip: '确认框将完整展示全文，无截断，且仅发送此处正文。',
    briefPlaceholder: '补充希望接手后完成的任务目标、验证命令与注意事项…',
    inspecting: '正在核对接手的电脑的能力与仓库状态…',
    inspectRetry: '重新核对',
    inspectFailed: '无法读取接手的电脑的能力列表，请检查连接状态。',
    selectionInvalid: '接手的电脑的目录已变化，当前所选项目、目录、Harness 或 Agent 已失效，请重新选择后再提交。',
    discardWarning: '放弃只会清除本机记录，那台电脑上的任务可能仍在运行。再次提交可能重复执行。',
    confirmDiscard: '确认放弃',
    keepRequest: '保留请求',
    approvalCaveat: '中途触发审批或提问时会暂停，需要你确认',
    approvalCaveatTip: '任务若中途触发审批或提问，需要你在手机或另一设备确认后继续，不会在无人确认时自动绕过。',
    noRunScope: '当前连接缺少那台电脑的运行权限（run）。',
    cancel: '取消',
    closeKeepPending: '稍后核对',
    closeKeepPendingTip: '关闭弹窗但保留当前待核对的请求号，重新打开即可继续核对。',
    submit: '交给其他电脑',
    submitting: '正在交出…',
    sendingTitle: '正在向那位 Agent 投递 · 尚未确认开始执行',
    sendingRefresh: '刷新核对状态',
    unknownTitle: '结果未知 · 已保留原请求号',
    retrySameRequest: '按原请求核对 / 重试',
    verifySameRequest: '按原请求核对状态',
    discardRequest: '放弃',
    doneTitle: '接手的电脑已开始执行',
    doneCompletedTitle: '那位 Agent 已完成这一轮',
    agentBusyOption: (name: string) => `${name}（有工作在执行）`,
    agentBusy: (name: string) => `${name} 有工作正在执行。如果是它的对话在处理另一轮，这次交接会被拒绝；可以等它停下，或换一位 Agent。`,
    waitingApprovalTitle: '那位 Agent 需要你审批',
    failedTitle: '那位 Agent 执行未成功',
    doneCodeDetail: (name: string, hasSession: boolean) =>
      hasSession
        ? `已在 ${name} 创建代码会话，可点击下方按钮直达该会话查看执行或审批状态。`
        : `已在 ${name} 创建代码会话；若中途触发审批或提问，仍需你在设备上确认。`,
    doneAgentDetail: (name: string, status?: AgentDeliveryStatus, failure?: string) => {
      if (status === 'waiting-approval') return `${name} 上的 Agent 需要你审批或确认，请到那台电脑处理。`
      if (status === 'failed' || status === 'cancelled' || status === 'interrupted') {
        const label = status === 'cancelled' ? '已取消' : status === 'interrupted' ? '已中断' : '执行失败'
        return failure ? `${name} 上的 Agent ${label}：${failure}` : `${name} 上的 Agent ${label}，请到那台电脑查看详情。`
      }
      if (status === 'completed') return `${name} 上的 Agent 已完成这一轮。`
      return `${name} 上的 Agent 已开始执行（若中途触发审批或提问，仍需你在设备上确认）。`
    },
    jumpToCloud: '切到那台电脑查看',
    jumpToApprove: '去那台电脑审批',
    doneClose: '留在当前页面',
    fallbackTitle: '交接任务',
    serverTag: 'Linux Server',
    trailLine: (when: string, name: string, agent: boolean, progress: string) =>
      `上次交接：${when} 交给 ${name}（${agent ? 'Agent 接手' : '代码会话'}）${progress ? '，' + progress : ''}`,
    trailUnconfirmed: (when: string, name: string) =>
      `${when} 交给 ${name} 的那次没有收到确认，可能已经在那边开始。再次交接前先去那台电脑看一眼，以免重复。`,
    trailVerifying: (name: string) => `正在向 ${name} 核对上次没确认的交接…`,
    trailVerify: '核对',
    trailAbsent: (name: string) => `已核对：${name} 上没有那次交接的记录，可以重新交接。`,
    trailNotStarted: (name: string) => `已核对：那次交接到了 ${name}，但那位 Agent 没有接下，可以重新交接。`,
    trailUnreachable: (when: string, name: string) =>
      `${when} 交给 ${name} 的那次没有收到确认，现在也联系不上它，还无法核对。等它恢复后再点「核对」，先不要重新交接。`,
    trailStillUnknown: (name: string) => `${name} 还在处理那次请求，稍后再核对。`,
    trailOpen: '打开',
    trailForget: '不再显示',
    trailForgetTip: '只清除这条记录，不影响那台电脑上的任务。',
    localStillRunning: '本机的原会话还在运行。两边同时做同一件事容易互相覆盖。',
    stopLocal: '停止本机这一轮',
    stopLocalAsked: '已请求停止本机这一轮，结果以会话里的状态为准。',
    stopLocalFailed: '没能停止本机这一轮，请回到会话里再试。',
    workBehind: (name: string, files: number, commits: number | undefined, neverPushed: boolean) => {
      const parts = [
        files > 0 ? `${files} 个文件未提交` : '',
        neverPushed ? '这个分支还没有推送过' : commits ? `${commits} 个提交未推送` : '',
      ].filter(Boolean)
      return `本机有${parts.join('、')}，都不会带到 ${name}。要带上它们，先在本会话的「交付」里提交并推送，再让那台电脑拉取。`
    },
    baselineDiffers: (name: string, local: string, remote: string) =>
      `本机在提交 ${local}，${name} 上是 ${remote}。任务会从那台电脑上的提交开始。`,
  },
  {
    title: 'Hand off to another computer',
    subtitle: 'The destination continues the work from your brief. This session stays open. Uncommitted changes stay on this computer.',
    computer: 'Destination computer',
    noComputers: 'No other computer is online and able to run. Connect one (Mac or Linux) in Settings › Computers first.',
    lockedOffline: (name: string) =>
      `“${name}” is offline. Verify the original request when it reconnects. Discarding the record will not stop work on the remote computer.`,
    mode: 'Handoff mode',
    modeCode: 'Code session',
    modeAgent: 'Agent takes over',
    project: 'Target project',
    folder: 'Starting repository folder',
    selectFolderPlaceholder: 'Select starting Git folder',
    folderRemoved:
      'The selected repository folder was removed from the destination project. Pick another folder (your brief is preserved).',
    removedFolderOption: 'Removed folder (select another)',
    multiFolderHint: 'This project contains multiple Git folders. Pick the exact starting folder and verify its branch and commit.',
    defaultProject: 'Default workspace (no project)',
    matchedRepo: 'Repo match',
    sameNameHint: (name: string) =>
      `Found project “${name}” with the same name, but its repository key could not be uniquely verified. Select and verify the branch manually.`,
    targetBaseline: (repo: string | undefined, branch: string | undefined, commit: string | undefined) =>
      [repo, branch ? `branch ${branch}` : '', commit ? `commit ${commit}` : ''].filter(Boolean).join(' · '),
    projectRemoved: 'The selected project was removed from the destination computer. Pick another project (your brief is preserved).',
    removedProjectOption: 'Removed project (select another)',
    harness: 'Runs with',
    unavailableSuffix: ' (not ready)',
    worktree: 'Create isolated Git worktree from target HEAD',
    worktreeTip: 'Creates a new worktree on the verified remote HEAD without modifying the main checkout.',
    agent: 'Destination Agent',
    noAgents: 'No available Agents. Create one on that computer or check your access to all data.',
    brief: 'Handoff brief & next steps',
    briefCount: (n: number) => `${n} chars`,
    briefCountTip: 'Shown in full on confirmation without truncation; only this text is sent.',
    briefPlaceholder: 'Describe what the destination should continue doing, checks to run, and notes…',
    inspecting: 'Checking destination capabilities & repositories…',
    inspectRetry: 'Check again',
    inspectFailed: 'Could not read capabilities from the destination computer.',
    selectionInvalid: 'Destination items changed and your current selection is no longer valid. Re-select before submitting.',
    discardWarning: 'Discarding removes the local record. The remote task may still be running. Sending again could run it twice.',
    confirmDiscard: 'Confirm discard',
    keepRequest: 'Keep request',
    approvalCaveat: 'Pauses for your confirmation on approvals or questions',
    approvalCaveatTip: 'If the task triggers an approval or question, it will pause until you confirm on another device.',
    noRunScope: 'This connection does not have run permission on the selected computer.',
    cancel: 'Cancel',
    closeKeepPending: 'Check later',
    closeKeepPendingTip: 'Hide this dialog while keeping the original request ID for verification.',
    submit: 'Hand off',
    submitting: 'Handing off…',
    sendingTitle: 'Delivering to that Agent · Execution not yet confirmed',
    sendingRefresh: 'Refresh status',
    unknownTitle: 'Outcome unknown · Original request ID preserved',
    retrySameRequest: 'Verify / retry same request',
    verifySameRequest: 'Verify request status',
    discardRequest: 'Discard',
    doneTitle: 'Started on the destination computer',
    doneCompletedTitle: 'That Agent finished this turn',
    agentBusyOption: (name: string) => `${name} (work running)`,
    agentBusy: (name: string) =>
      `${name} has work running. If its chat is in the middle of another turn, this handoff is refused; wait for it to stop, or pick another Agent.`,
    waitingApprovalTitle: 'That Agent needs your approval',
    failedTitle: 'That Agent did not succeed',
    doneCodeDetail: (name: string, hasSession: boolean) =>
      hasSession
        ? `Created a Code session on ${name}. Jump directly to it below to monitor progress or approvals.`
        : `Created a Code session on ${name}. Approvals or questions will still pause for confirmation.`,
    doneAgentDetail: (name: string, status?: AgentDeliveryStatus, failure?: string) => {
      if (status === 'waiting-approval') return `The Agent on ${name} paused for your approval or input.`
      if (status === 'failed' || status === 'cancelled' || status === 'interrupted') {
        return failure
          ? `The Agent on ${name} ${status === 'failed' ? 'failed' : status === 'cancelled' ? 'was cancelled' : 'was interrupted'}: ${failure}`
          : `The Agent on ${name} ${status === 'failed' ? 'failed' : status === 'cancelled' ? 'was cancelled' : 'was interrupted'}. Open that computer for details.`
      }
      if (status === 'completed') return `The Agent on ${name} completed this turn.`
      return `The Agent on ${name} is now running. Approvals or questions will still pause for confirmation.`
    },
    jumpToCloud: 'Switch to that computer',
    jumpToApprove: 'Approve on that computer',
    doneClose: 'Stay here',
    trailLine: (when: string, name: string, agent: boolean, progress: string) =>
      `Last handoff: ${when}, to ${name} (${agent ? 'Agent' : 'Code session'})${progress ? ': ' + progress : ''}`,
    trailUnconfirmed: (when: string, name: string) =>
      `The handoff to ${name} at ${when} was never confirmed and may have started there. Look on that computer before handing off again, so the work is not started twice.`,
    trailVerifying: (name: string) => `Asking ${name} about the last unconfirmed handoff…`,
    trailVerify: 'Check',
    trailAbsent: (name: string) => `Checked: ${name} has no record of that handoff. You can hand off again.`,
    trailNotStarted: (name: string) => `Checked: that handoff reached ${name}, but the Agent did not take it. You can hand off again.`,
    trailUnreachable: (when: string, name: string) =>
      `The handoff to ${name} at ${when} was never confirmed, and ${name} cannot be reached to check it. Check again once it is back, and do not hand off again before that.`,
    trailStillUnknown: (name: string) => `${name} is still taking that request. Check again shortly.`,
    trailOpen: 'Open',
    trailForget: 'Hide',
    trailForgetTip: 'Removes this note only. The task on that computer is not affected.',
    localStillRunning: 'The session on this computer is still running. Two runs on the same task can overwrite each other.',
    stopLocal: 'Stop this turn here',
    stopLocalAsked: 'Asked this turn to stop. The session shows the outcome.',
    stopLocalFailed: 'Could not stop this turn. Try again in the session.',
    workBehind: (name: string, files: number, commits: number | undefined, neverPushed: boolean) => {
      const parts = [
        files > 0 ? `${files} uncommitted ${files === 1 ? 'file' : 'files'}` : '',
        neverPushed ? 'a branch that was never pushed' : commits ? `${commits} unpushed ${commits === 1 ? 'commit' : 'commits'}` : '',
      ].filter(Boolean)
      return `This computer has ${parts.join(' and ')}. None of it goes to ${name}. To bring it along, commit and push in this session's Delivery tab, then pull on that computer.`
    },
    baselineDiffers: (name: string, local: string, remote: string) =>
      `This computer is at commit ${local}; ${name} is at ${remote}. The task starts from the commit on that computer.`,
    fallbackTitle: 'Handoff task',
    serverTag: 'Linux Server',
  },
)

/** Builds a clean, plain-text handoff brief from the currently open local session or Agent conversation. */
function buildInitialBrief(shell: ShellState, detail: TaskDetail | undefined, summary: TaskDetail['summary'] | undefined): string {
  const title = summary?.title?.trim() || COPY.fallbackTitle
  const workspace = shell.catalog?.workspaces.find(w => w.id === summary?.workspaceId)
  const branch = summary?.branch
  const messages = detail?.messages ?? []
  const lastUser = [...messages].reverse().find(m => m.role === 'user' && m.text.trim())
  const lastAssistant = [...messages].reverse().find(m => m.role === 'assistant' && m.text.trim())
  const lines: string[] = []
  lines.push(`任务主题：${title}`)
  if (workspace && workspace.id !== 'default') {
    lines.push(`来源项目：${workspace.name}${branch ? `（本机参考分支：${branch}，不会自动同步未提交改动）` : ''}`)
  }
  if (lastUser) {
    const excerpt = lastUser.text.trim().slice(0, 600)
    lines.push('', '最近目标：', excerpt + (lastUser.text.trim().length > 600 ? '…' : ''))
  }
  if (lastAssistant) {
    const excerpt = lastAssistant.text.trim().slice(0, 1000)
    lines.push('', '当前最新进展：', excerpt + (lastAssistant.text.trim().length > 1000 ? '…' : ''))
  }
  lines.push('', '请基于上述上下文继续推进并在完成后汇报关键改动与验证结果。')
  return lines.join('\n')
}

function isGitFolder(folder: InspectedFolder): boolean {
  return Boolean(folder.fullCommit || folder.commit || folder.branch || folder.repoKeys?.length)
}

/**
 * Matches a destination project & exact Git folder ONLY when BOTH the project AND the Git folder inside it
 * uniquely share a normalized repository key (never auto-picks when one project has multiple copies of the same repo).
 */
function matchUniqueRepoWorkspace(
  sourceRepoKeys: readonly string[] | undefined,
  remoteProjects: readonly InspectedWorkspace[],
): { matchedId: string; matchedFolderId?: string; unique: boolean } {
  if (!sourceRepoKeys?.length || !remoteProjects.length) return { matchedId: '', unique: false }
  const sourceSet = new Set(sourceRepoKeys)
  const matches = remoteProjects.filter(
    project =>
      project.repoKeys?.some(key => sourceSet.has(key))
      || project.folders?.some(folder => folder.repoKeys?.some(key => sourceSet.has(key))),
  )
  if (matches.length !== 1) return { matchedId: '', unique: false }
  const project = matches[0]!
  const folders = project.folders ?? []
  if (folders.length > 0) {
    const folderMatches = folders.filter(folder => folder.repoKeys?.some(key => sourceSet.has(key)))
    if (folderMatches.length !== 1) return { matchedId: '', unique: false }
    return { matchedId: project.id, matchedFolderId: folderMatches[0]!.id, unique: true }
  }
  return { matchedId: project.id, unique: true }
}

function resolveShownBaseline(
  workspace: InspectedWorkspace | undefined,
  selectedFolderId: string | undefined,
): { folderId?: string; repoKey?: string; branch?: string; commit?: string; fullCommit?: string; missingFolder?: boolean } {
  if (!workspace) return {}
  const folders = workspace.folders ?? []
  if (selectedFolderId && folders.length > 0) {
    const exact = folders.find(f => f.id === selectedFolderId)
    if (!exact) return { missingFolder: true }
    return {
      folderId: exact.id,
      ...((exact.repoKeys?.[0] ?? workspace.repoKeys?.[0]) ? { repoKey: exact.repoKeys?.[0] ?? workspace.repoKeys?.[0] } : {}),
      ...((exact.branch ?? workspace.branch) ? { branch: exact.branch ?? workspace.branch } : {}),
      ...((exact.commit ?? workspace.commit) ? { commit: exact.commit ?? workspace.commit } : {}),
      ...((exact.fullCommit ?? workspace.fullCommit) ? { fullCommit: exact.fullCommit ?? workspace.fullCommit } : {}),
    }
  }
  const gitFolders = folders.filter(isGitFolder)
  if (gitFolders.length > 1) return {}
  const picked = gitFolders.length === 1 ? gitFolders[0] : folders.length === 1 ? folders[0] : undefined
  return {
    ...(picked?.id ? { folderId: picked.id } : {}),
    ...((picked?.repoKeys?.[0] ?? workspace.repoKeys?.[0]) ? { repoKey: picked?.repoKeys?.[0] ?? workspace.repoKeys?.[0] } : {}),
    ...((picked?.branch ?? workspace.branch) ? { branch: picked?.branch ?? workspace.branch } : {}),
    ...((picked?.commit ?? workspace.commit) ? { commit: picked?.commit ?? workspace.commit } : {}),
    ...((picked?.fullCommit ?? workspace.fullCommit) ? { fullCommit: picked?.fullCommit ?? workspace.fullCommit } : {}),
  }
}

/** Returns true when this window can offer one-click Cloud Handoff (local Mac main window with at least one paired remote computer). */
import { canOfferCloudHandoff, cloudHandoffSourceKey, pairedComputerIds } from './canOfferCloudHandoff.ts'

export { canOfferCloudHandoff }

export function CloudHandoffDialog({ shell, source, onClose }: { shell: ShellState; source?: TaskDetail; onClose: () => void }) {
  // Project details can be open on top of an unrelated conversation. Bind every read, stop and receipt to the same task.
  const sourceKey = source?.summary.id ?? cloudHandoffSourceKey(shell)
  const localSessionId = source?.summary.id ?? (shell.route.entry === 'sessions' ? (shell.selectedId ?? undefined) : undefined)
  const detail = source ?? (shell.current && shell.current.summary.id === localSessionId ? shell.current : undefined)
  const localSummary = detail?.summary ?? (shell.summary?.id === localSessionId ? shell.summary : undefined)
  const record = usePendingCloudHandoff(sourceKey)
  const [hydrating, setHydrating] = useState(() => record === undefined && Boolean(shellComputers()?.pendingCloudHandoff))
  useEffect(() => {
    const api = shellComputers()
    if (!api?.pendingCloudHandoff) {
      setHydrating(false)
      return undefined
    }
    let active = true
    setHydrating(true)
    void hydratePendingCloudHandoff(sourceKey).finally(() => {
      if (active) setHydrating(false)
    })
    return () => {
      active = false
    }
  }, [sourceKey])
  const computers = shell.desktopComputers?.computers ?? []
  const remoteComputers = useMemo(
    () => computers.filter(item => !item.local && item.state === 'online' && item.canRun !== false),
    [computers],
  )
  const localWorkspaceId = useMemo(() => {
    const id = localSummary?.workspaceId ?? (source ? undefined : shell.choice.workspaceId)
    return id && id !== 'default' ? id : undefined
  }, [localSummary?.workspaceId, source, shell.choice.workspaceId])
  const localProjectName = useMemo(() => {
    if (!localWorkspaceId) return undefined
    return shell.catalog?.workspaces.find(w => w.id === localWorkspaceId)?.name
  }, [shell.catalog?.workspaces, localWorkspaceId])

  // The destination and manner of the last handoff from this device: the common case is the same one again.
  const remembered = useMemo(() => {
    const last = readPreferences().handoffTarget
    return last && remoteComputers.some(item => item.hostId === last.hostId) ? last : undefined
  }, [])
  const [selectedHostId, setSelectedHostId] = useState<string>(
    () => record?.hostId ?? remembered?.hostId ?? remoteComputers[0]?.hostId ?? '',
  )
  const [mode, setMode] = useState<HandoffMode>(() => record?.mode ?? remembered?.mode ?? 'code')
  const [workspaceId, setWorkspaceId] = useState<string>(() => record?.workspaceId ?? '')
  const [selectedFolderId, setSelectedFolderId] = useState<string | undefined>(() => record?.folderId)
  const [matchedByRepo, setMatchedByRepo] = useState(false)
  const [harnessId, setHarnessId] = useState<string>(() => record?.harnessId ?? '')
  const [agentId, setAgentId] = useState<string>(() => record?.agentId ?? '')
  const [useWorktree, setUseWorktree] = useState<boolean>(() => record?.useWorktree ?? remembered?.worktree ?? true)
  const [brief, setBrief] = useState<string>(() => record?.brief ?? buildInitialBrief(shell, detail, localSummary))
  const [inspected, setInspected] = useState<InspectedComputer | null>(null)
  const [inspecting, setInspecting] = useState(false)
  const [inspectError, setInspectError] = useState('')
  const [submitError, setSubmitError] = useState('')
  const [inspectSeq, setInspectSeq] = useState(0)

  const initializedHostRef = useRef<string>(record ? record.hostId : '')
  const [discardId, setDiscardId] = useState<string>()
  useEffect(() => {
    if (record?.state !== 'rejected') return
    // A refusal can arrive while the form is unmounted, or after the renderer has reloaded.
    initializedHostRef.current = record.hostId
    setSelectedHostId(record.hostId)
    setMode(record.mode)
    setWorkspaceId(record.workspaceId)
    setSelectedFolderId(record.folderId)
    setHarnessId(record.harnessId)
    setAgentId(record.agentId)
    setUseWorktree(record.useWorktree)
    setBrief(record.brief)
    setSubmitError(record.error || COPY.inspectFailed)
    clearPendingCloudHandoff(sourceKey)
    if (record.errorCode === 'baseline-changed' || record.errorCode === 'baseline-unverified') {
      setInspecting(true)
      setInspectSeq(n => n + 1)
    }
  }, [sourceKey, record])
  const locked = record !== undefined && record.state !== 'done'
  const lockedRef = useRef(locked)
  lockedRef.current = locked

  // Active form values mirror the locked external record whenever a request is in flight or awaiting verification.
  const activeMode = record ? record.mode : mode
  const activeWorkspaceId = record ? record.workspaceId : workspaceId
  const activeFolderId = record ? record.folderId : selectedFolderId
  const activeHarnessId = record ? record.harnessId : harnessId
  const activeAgentId = record ? record.agentId : agentId
  const activeUseWorktree = record ? record.useWorktree : useWorktree
  const activeBrief = record ? record.brief : brief

  // When an unconfirmed pending request exists, NEVER fall back to another computer if the locked target goes offline.
  const lockedHostId = record?.hostId
  const selectedComputer: ComputerSummary | undefined = useMemo(() => {
    if (lockedHostId) return computers.find(item => !item.local && item.hostId === lockedHostId)
    return remoteComputers.find(item => item.hostId === selectedHostId) ?? remoteComputers[0]
  }, [lockedHostId, computers, remoteComputers, selectedHostId])
  const effectiveHostId = lockedHostId ?? selectedComputer?.hostId ?? ''
  const targetOnline = Boolean(selectedComputer && selectedComputer.state === 'online' && selectedComputer.canRun !== false)

  // Track ONLY the remote computer's project-ID set so project deletion/addition triggers re-validation while new sessions trigger 0 requests.
  const directoryProjectsKey = useMemo(
    () => (selectedComputer?.projects ?? []).map(p => `${p.id}:${p.name}`).join('\0'),
    [selectedComputer?.projects],
  )
  const lastProjectsKeyRef = useRef<string>(directoryProjectsKey)
  // The directory notices a relay or push change on that computer: ask it again, so the checklist follows the repair.
  const liveReach = selectedComputer?.reachability
  const liveReachKey = liveReach ? `${liveReach.relayConfigured}:${liveReach.relayConnected}:${liveReach.pushConfigured}` : ''

  useEffect(() => {
    if (!effectiveHostId || !targetOnline) {
      if (!targetOnline) setInspecting(false)
      return
    }
    const api = shellComputers()
    if (!api?.inspectCloudHandoff) return
    let cancelled = false
    const hostChanged = initializedHostRef.current !== effectiveHostId
    const projectsChanged = lastProjectsKeyRef.current !== directoryProjectsKey
    lastProjectsKeyRef.current = directoryProjectsKey
    setInspectError('')
    setInspecting(true)
    if (hostChanged) {
      setSubmitError('')
      setMatchedByRepo(false)
    }
    void api
      .inspectCloudHandoff(effectiveHostId, localWorkspaceId)
      .then(res => {
        if (cancelled) return
        setInspecting(false)
        if (!res.ok) {
          setInspectError(res.message || COPY.inspectFailed)
          if (hostChanged) setInspected(null)
          return
        }
        const next: InspectedComputer = {
          hostId: res.hostId,
          canRun: res.canRun,
          harnesses: res.harnesses,
          ...(res.defaultHarnessId ? { defaultHarnessId: res.defaultHarnessId } : {}),
          workspaces: res.workspaces,
          ...(res.sourceRepoKeys ? { sourceRepoKeys: res.sourceRepoKeys } : {}),
          agents: res.agents,
          canDeliverAgent: res.canDeliverAgent,
          ...(res.reachability ? { reachability: res.reachability } : {}),
        }
        setInspected(next)
        if (hostChanged && !lockedRef.current) {
          initializedHostRef.current = effectiveHostId
          const match = matchUniqueRepoWorkspace(next.sourceRepoKeys, next.workspaces)
          setWorkspaceId(match.matchedId)
          setSelectedFolderId(match.matchedFolderId)
          setMatchedByRepo(match.unique)
          const readyHarness =
            next.harnesses.find(h => h.id === next.defaultHarnessId && h.available)?.id
            ?? next.harnesses.find(h => h.available)?.id
            ?? next.defaultHarnessId
            ?? ''
          setHarnessId(readyHarness)
          setAgentId(next.agents[0]?.id ?? '')
          // A remembered 云端 Agent 接手 on a computer without one would leave nothing to submit.
          if (next.agents.length === 0) setMode('code')
        } else if (projectsChanged) {
          initializedHostRef.current = effectiveHostId
        }
      })
      .catch(() => {
        if (!cancelled) {
          setInspecting(false)
          setInspectError(COPY.inspectFailed)
        }
      })
    return () => {
      cancelled = true
    }
  }, [effectiveHostId, targetOnline, localWorkspaceId, directoryProjectsKey, liveReachKey, inspectSeq])

  // Validate existing user selections against BOTH live directory projects AND inspected target data without losing brief.
  const directoryProjectIds = useMemo(
    () => (selectedComputer?.projects ? new Set(selectedComputer.projects.map(p => p.id)) : null),
    [selectedComputer?.projects],
  )
  const availableWorkspaces: InspectedWorkspace[] = useMemo(() => {
    const base =
      inspected && inspected.hostId === effectiveHostId
        ? inspected.workspaces
        : (selectedComputer?.projects ?? []).map(p => ({ id: p.id, name: p.name }))
    if (directoryProjectIds) return base.filter(w => directoryProjectIds.has(w.id))
    return base
  }, [inspected, effectiveHostId, selectedComputer?.projects, directoryProjectIds])

  const selectedWorkspace = useMemo(
    () => (activeWorkspaceId ? availableWorkspaces.find(w => w.id === activeWorkspaceId) : undefined),
    [activeWorkspaceId, availableWorkspaces],
  )
  const workspaceRemovedInDirectory = Boolean(activeWorkspaceId && directoryProjectIds && !directoryProjectIds.has(activeWorkspaceId))
  const workspaceInvalid = Boolean(
    activeMode === 'code'
    && activeWorkspaceId
    && (workspaceRemovedInDirectory || (inspected?.hostId === effectiveHostId && !selectedWorkspace)),
  )

  const workspaceGitFolders = useMemo(() => (selectedWorkspace?.folders ?? []).filter(isGitFolder), [selectedWorkspace?.folders])
  const needsExplicitFolder = Boolean(activeMode === 'code' && activeWorkspaceId && !workspaceInvalid && workspaceGitFolders.length > 1)
  const effectiveFolderId = useMemo(() => {
    if (activeFolderId) return activeFolderId
    if (workspaceGitFolders.length === 1) return workspaceGitFolders[0]!.id
    return undefined
  }, [activeFolderId, workspaceGitFolders])

  const shownBaseline = useMemo(() => resolveShownBaseline(selectedWorkspace, effectiveFolderId), [selectedWorkspace, effectiveFolderId])
  const folderRemoved = Boolean(
    activeMode === 'code' && activeWorkspaceId && !workspaceInvalid && activeFolderId && shownBaseline.missingFolder,
  )
  const folderSelectionRequired = Boolean(needsExplicitFolder && !effectiveFolderId)

  const sameNameCandidate = useMemo(() => {
    if (matchedByRepo || !localProjectName || activeWorkspaceId) return undefined
    const lower = localProjectName.toLowerCase()
    return availableWorkspaces.find(w => w.name.toLowerCase() === lower)
  }, [matchedByRepo, localProjectName, activeWorkspaceId, availableWorkspaces])

  const selectedHarness = useMemo(
    () => (activeHarnessId && inspected?.hostId === effectiveHostId ? inspected.harnesses.find(h => h.id === activeHarnessId) : undefined),
    [activeHarnessId, inspected, effectiveHostId],
  )
  const harnessInvalid = Boolean(
    activeMode === 'code' && activeHarnessId && inspected?.hostId === effectiveHostId && (!selectedHarness || !selectedHarness.available),
  )

  const availableAgents = useMemo(() => {
    if (inspected && inspected.hostId === effectiveHostId) return inspected.agents
    return (selectedComputer?.agents ?? []).filter(a => a.available).map(a => ({ id: a.id, name: a.name }))
  }, [inspected, effectiveHostId, selectedComputer?.agents])
  const agentInvalid = Boolean(
    activeMode === 'agent' && activeAgentId && inspected?.hostId === effectiveHostId && !availableAgents.some(a => a.id === activeAgentId),
  )

  // An Agent has one chat and takes one turn at a time: say so before the destination refuses. From the directory, so
  // it is as fresh as the sidebar and costs nothing; the destination's own answer still decides.
  const busyAgents = useMemo(
    () => new Set((selectedComputer?.agents ?? []).filter(a => a.status === 'running' || a.status === 'waiting').map(a => a.id)),
    [selectedComputer?.agents],
  )

  const selectionInvalid = workspaceInvalid || folderRemoved || folderSelectionRequired || harnessInvalid || agentInvalid
  // Only the inspection says whether a phone is paired: the directory's snapshot leaves that out, so falling back to
  // it would call a current Latch an old one until the inspection answered, and for good when it failed.
  const reachability = inspected?.hostId === effectiveHostId ? inspected.reachability : undefined
  // The desktop app knows a computer's background service only since it was last set up or looked at in this run.
  // What this device saw before stands in after a relaunch, so the row does not vanish and take a "not ready" with it.
  useEffect(() => {
    if (shell.desktopComputers) rememberComputerStays(shell.desktopComputers)
  }, [shell.desktopComputers])
  const rememberedStays = usePreferences().computerStays
  const staysStatus = selectedComputer?.systemdStatus ?? (effectiveHostId ? rememberedStays?.[effectiveHostId] : undefined)
  const lid = useMemo(() => lidCheck({ reachability, ...(staysStatus ? { systemdStatus: staysStatus } : {}) }), [reachability, staysStatus])
  const canRun = targetOnline && (inspected?.hostId === effectiveHostId ? inspected.canRun : selectedComputer?.canRun !== false)
  const briefCharCount = useMemo(() => [...activeBrief.trim()].length, [activeBrief])

  const canSubmit =
    Boolean(selectedComputer)
    && targetOnline
    && canRun
    && !hydrating
    && !inspecting
    && !inspectError
    && !selectionInvalid
    && !locked
    && activeBrief.trim().length > 0
    && (activeMode === 'code' || Boolean(activeAgentId && availableAgents.length > 0))

  const runHandoff = useCallback(
    async (retryExisting: boolean) => {
      if (!effectiveHostId || !targetOnline) return
      const hostName = record?.hostName ?? selectedComputer?.name ?? effectiveHostId
      const requestId = retryExisting && record ? record.requestId : crypto.randomUUID()
      sentRequestId.current = requestId
      const expectedFolder = retryExisting && record ? record.folderId : shownBaseline.folderId
      const expectedCommit = retryExisting && record ? record.expectedCommit : shownBaseline.fullCommit
      setSubmitError('')
      await submitCloudHandoff({
        sourceKey,
        requestId,
        hostId: effectiveHostId,
        hostName,
        mode: activeMode,
        workspaceId: activeWorkspaceId,
        ...(expectedFolder ? { folderId: expectedFolder } : {}),
        ...(expectedCommit ? { expectedCommit } : {}),
        harnessId: activeHarnessId,
        agentId: activeAgentId,
        useWorktree: activeUseWorktree,
        brief: activeBrief.trim(),
        retryExisting,
        ...(record && (record.state === 'sending' || record.state === 'unknown')
          ? {
              previousState: record.state,
              previousError: record.error,
              previousCanRetry: record.canRetry,
              previousSessionId: record.sessionId,
            }
          : {}),
        fallbackError: COPY.inspectFailed,
      })
    },
    [
      effectiveHostId,
      targetOnline,
      record,
      selectedComputer?.name,
      shownBaseline.folderId,
      shownBaseline.fullCommit,
      sourceKey,
      activeMode,
      activeWorkspaceId,
      activeHarnessId,
      activeAgentId,
      activeUseWorktree,
      activeBrief,
    ],
  )

  const done = record?.state === 'done' ? record : null
  const handleClose = useCallback(() => {
    if (done) clearPendingCloudHandoff(sourceKey)
    onClose()
  }, [done, sourceKey, onClose])

  // Remember the manner of a handoff this dialog sent, not of a finished one it found on opening.
  const sentRequestId = useRef<string | undefined>(undefined)
  const doneRequestId = done?.requestId
  const doneFailed = done?.status === 'failed' || done?.status === 'cancelled' || done?.status === 'interrupted'
  useEffect(() => {
    if (!done || doneFailed || done.requestId !== sentRequestId.current) return
    // Only a Code handoff into a project chose the worktree box; anything else keeps the earlier choice.
    const worktree = done.mode === 'code' && done.workspaceId ? done.useWorktree : (readPreferences().handoffTarget?.worktree ?? true)
    setPreference('handoffTarget', { hostId: done.hostId, mode: done.mode, worktree })
  }, [doneRequestId])

  // What the source repository holds that the handoff leaves here, read once: the dialog is short-lived.
  const api = useApi()
  const [localWork, setLocalWork] = useState<SourceWork>()
  useEffect(() => {
    if (!localSessionId || !localWorkspaceId) return undefined
    const abort = new AbortController()
    const base = `tasks/${encodeURIComponent(localSessionId)}/git`
    const stateOf = (folderId?: string) =>
      api<GitDeliveryState>(folderId ? `${base}?folderId=${encodeURIComponent(folderId)}` : base, { signal: abort.signal })
    // A session of several folders has a repository in each: the plain read answers for the first one only.
    api<SessionGitReposResponse>(`${base}/repos`, { signal: abort.signal })
      .then(
        answer => answer.repos.filter(repo => !repo.notGit && !repo.worktree?.removed).map(repo => repo.folderId),
        // An older Host has no such list; it also has one folder per session.
        () => undefined,
      )
      .then(async folders => {
        if (folders === undefined || folders.length <= 1) return [sourceWork(await stateOf(folders?.[0]))]
        // One repository that cannot be read leaves the count short, so say nothing rather than too little.
        return Promise.all(folders.slice(0, MAX_SOURCE_REPOS).map(async folderId => sourceWork(await stateOf(folderId))))
      })
      .then(works => {
        if (!abort.signal.aborted) setLocalWork(combineSourceWork(works))
      })
      // No repository, no file scope or an older Host: the dialog then says nothing about local work.
      .catch(() => {})
    return () => abort.abort()
  }, [api, localSessionId, localWorkspaceId])

  const trail = useCloudHandoffTrail(sourceKey, pairedComputerIds(shell))
  const trailComputer = trail ? computers.find(item => !item.local && item.hostId === trail.hostId) : undefined
  const trailProgress = trail ? handoffProgress(trail, trailComputer) : 'unknown'
  // A handoff that got no answer is asked about as soon as the dialog shows it, and again on a press. The answer either
  // turns the line into where it went, or takes it away with a sentence that says it is safe to hand off again.
  const [verdict, setVerdict] = useState<
    { outcome: 'asking' | 'absent' | 'not-started' | 'unknown' | 'unreachable'; name: string } | undefined
  >()
  const unconfirmedAt = trail?.unconfirmed && !locked ? trail.at : undefined
  const unconfirmedName = trail?.unconfirmed ? (trailComputer?.name ?? trail.hostName) : ''
  // The question that may still say something: a later one, another conversation or "don't show again" retires it.
  const asking = useRef(0)
  const verifyTrail = useCallback(() => {
    const mine = ++asking.current
    setVerdict({ outcome: 'asking', name: unconfirmedName })
    void verifyCloudHandoff(sourceKey).then(outcome => {
      if (asking.current !== mine) return
      setVerdict(outcome === 'arrived' || outcome === 'none' ? undefined : { outcome, name: unconfirmedName })
    })
  }, [sourceKey, unconfirmedName])
  const dropVerdict = useCallback(() => {
    asking.current += 1
    setVerdict(undefined)
  }, [])
  const verdictOf = useRef(sourceKey)
  useEffect(() => {
    if (verdictOf.current === sourceKey) return
    verdictOf.current = sourceKey
    dropVerdict()
  }, [sourceKey, dropVerdict])
  const verifyTrailRef = useRef(verifyTrail)
  useEffect(() => {
    verifyTrailRef.current = verifyTrail
  }, [verifyTrail])
  // What was learned about one request says nothing once another has been sent from here.
  const laterRequestId = record?.requestId
  useEffect(() => {
    if (laterRequestId) setVerdict(undefined)
  }, [laterRequestId])
  const askedAbout = useRef<string | undefined>(undefined)
  useEffect(() => {
    // Once per unanswered request, however often the line comes and goes: its time is what tells one from the next.
    if (!unconfirmedAt || askedAbout.current === unconfirmedAt) return
    askedAbout.current = unconfirmedAt
    verifyTrailRef.current()
  }, [unconfirmedAt])
  const openTrail = useCallback(() => {
    if (!trail) return
    onClose()
    if (trail.mode === 'code' && trail.sessionId) shell.navigateComputer(trail.hostId, { kind: 'session', taskId: trail.sessionId })
    else if (trail.mode === 'agent' && trail.agentId) shell.navigateComputer(trail.hostId, { kind: 'agent', agentId: trail.agentId })
    else shell.switchToComputer(trail.hostId)
  }, [trail, onClose, shell])

  const localRunning = Boolean(localSummary && localSummary.id === localSessionId && isActive(localSummary.status))
  const [stopLocal, setStopLocal] = useState<'idle' | 'asking' | 'asked' | 'failed'>('idle')
  const stopLocalTurn = useCallback(() => {
    if (!localSessionId || stopLocal === 'asking') return
    setStopLocal('asking')
    shell.cancelSession(localSessionId).then(
      () => setStopLocal('asked'),
      // A stop whose answer never came may have landed: the session says which, not this dialog.
      (cause: unknown) => setStopLocal(isUncertain(cause) ? 'asked' : 'failed'),
    )
  }, [localSessionId, stopLocal, shell])

  const handleJump = useCallback(() => {
    const target = done ?? (record?.state === 'sending' ? record : null)
    if (!target) return
    if (done) clearPendingCloudHandoff(sourceKey)
    onClose()
    if (target.mode === 'code' && target.sessionId) {
      shell.navigateComputer(target.hostId, { kind: 'session', taskId: target.sessionId })
    } else if (target.mode === 'agent' && target.agentId) {
      shell.navigateComputer(target.hostId, { kind: 'agent', agentId: target.agentId })
    } else {
      shell.switchToComputer(target.hostId)
    }
  }, [done, record, sourceKey, onClose, shell])

  const confirmingDiscard = record && record.requestId === discardId && (record.state === 'sending' || record.state === 'unknown')
  const doneIsApproval = done?.mode === 'agent' && done.status === 'waiting-approval'
  const doneIsFailed = done?.mode === 'agent' && (done.status === 'failed' || done.status === 'cancelled' || done.status === 'interrupted')

  return (
    <Dialog
      open
      title={COPY.title}
      subtitle={done ? undefined : COPY.subtitle}
      size="lg"
      className="cloud-handoff-dialog"
      onClose={handleClose}
      footer={
        done ? (
          <>
            <Button variant="ghost" onClick={handleClose}>
              {COPY.doneClose}
            </Button>
            <Button variant={doneIsFailed ? 'secondary' : 'primary'} onClick={handleJump}>
              {doneIsApproval ? COPY.jumpToApprove : COPY.jumpToCloud}
            </Button>
          </>
        ) : confirmingDiscard ? (
          <>
            <Button variant="secondary" onClick={() => setDiscardId(undefined)}>
              {COPY.keepRequest}
            </Button>
            <Button variant="danger" onClick={() => clearPendingCloudHandoff(sourceKey)}>
              {COPY.confirmDiscard}
            </Button>
          </>
        ) : record?.state === 'sending' ? (
          <>
            <Tooltip content={COPY.closeKeepPendingTip}>
              <Button variant="ghost" onClick={onClose}>
                {COPY.closeKeepPending}
              </Button>
            </Tooltip>
            <Button variant="ghost" onClick={() => setDiscardId(record.requestId)}>
              {COPY.discardRequest}
            </Button>
            {record.sessionId && (
              <Button variant="secondary" onClick={handleJump}>
                {COPY.jumpToCloud}
              </Button>
            )}
            <Button variant="primary" icon={CloudUpload} disabled={!targetOnline} onClick={() => void runHandoff(true)}>
              {COPY.sendingRefresh}
            </Button>
          </>
        ) : record?.state === 'unknown' ? (
          <>
            <Tooltip content={COPY.closeKeepPendingTip}>
              <Button variant="ghost" onClick={onClose}>
                {COPY.closeKeepPending}
              </Button>
            </Tooltip>
            <Button variant="ghost" onClick={() => setDiscardId(record.requestId)}>
              {COPY.discardRequest}
            </Button>
            <Button variant="primary" icon={CloudUpload} disabled={!targetOnline} onClick={() => void runHandoff(true)}>
              {record.canRetry === false ? COPY.verifySameRequest : COPY.retrySameRequest}
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={onClose}>
              {record?.state === 'submitting' ? COPY.closeKeepPending : COPY.cancel}
            </Button>
            <Button
              variant="primary"
              icon={CloudUpload}
              loading={record?.state === 'submitting'}
              disabled={!canSubmit}
              onClick={() => void runHandoff(false)}>
              {record?.state === 'submitting' ? COPY.submitting : COPY.submit}
            </Button>
          </>
        )
      }>
      {done ? (
        <div className="cloud-handoff-done" data-cloud-handoff-done={doneIsFailed ? 'failed' : doneIsApproval ? 'waiting-approval' : 'ok'}>
          <div className="cloud-handoff-done-head">
            <Icon icon={doneIsFailed ? AlertCircle : doneIsApproval ? ShieldAlert : CheckCircle2} size={20} />
            <strong>
              {doneIsFailed
                ? COPY.failedTitle
                : doneIsApproval
                  ? COPY.waitingApprovalTitle
                  : done.mode === 'agent' && done.status === 'completed'
                    ? COPY.doneCompletedTitle
                    : COPY.doneTitle}
            </strong>
          </div>
          {doneIsFailed ? (
            <InlineNotice tone="error">{COPY.doneAgentDetail(done.hostName, done.status, done.failure)}</InlineNotice>
          ) : doneIsApproval ? (
            <InlineNotice tone="warn">{COPY.doneAgentDetail(done.hostName, done.status, done.failure)}</InlineNotice>
          ) : (
            <p className="ui-dialog-subtitle">
              {done.mode === 'code'
                ? COPY.doneCodeDetail(done.hostName, Boolean(done.sessionId))
                : COPY.doneAgentDetail(done.hostName, done.status, done.failure)}
            </p>
          )}
          {!doneIsFailed && stopLocal === 'asked' ? (
            <InlineNotice tone="neutral">{COPY.stopLocalAsked}</InlineNotice>
          ) : (
            !doneIsFailed
            && localRunning && (
              <InlineNotice
                tone={stopLocal === 'failed' ? 'error' : 'warn'}
                action={
                  <Button size="xs" variant="secondary" loading={stopLocal === 'asking'} onClick={stopLocalTurn} data-stop-local="">
                    {COPY.stopLocal}
                  </Button>
                }>
                {stopLocal === 'failed' ? COPY.stopLocalFailed : COPY.localStillRunning}
              </InlineNotice>
            )
          )}
        </div>
      ) : !locked && remoteComputers.length === 0 ? (
        <InlineNotice tone="neutral">{COPY.noComputers}</InlineNotice>
      ) : (
        <div className="cloud-handoff-body">
          {verdict && !locked && (verdict.outcome === 'absent' || verdict.outcome === 'not-started') && (
            <InlineNotice tone="neutral">
              <span data-cloud-handoff-verdict={verdict.outcome}>
                {verdict.outcome === 'absent' ? COPY.trailAbsent(verdict.name) : COPY.trailNotStarted(verdict.name)}
              </span>
            </InlineNotice>
          )}
          {trail && !locked && (
            <div className="cloud-handoff-trail" data-cloud-handoff-trail={trailProgress}>
              <Icon
                icon={handoffNeedsLook(trailProgress) ? AlertCircle : trailProgress === 'offline' ? CloudOff : CheckCircle2}
                size={14}
                className="cloud-handoff-trail-icon"
              />
              <div className="cloud-handoff-trail-body">
                <span className="cloud-handoff-trail-text" role="status">
                  {trail.unconfirmed
                    ? verdict?.outcome === 'asking'
                      ? COPY.trailVerifying(unconfirmedName)
                      : verdict?.outcome === 'unreachable'
                        ? COPY.trailUnreachable(dateTime(trail.at), unconfirmedName)
                        : verdict?.outcome === 'unknown'
                          ? COPY.trailStillUnknown(unconfirmedName)
                          : COPY.trailUnconfirmed(dateTime(trail.at), unconfirmedName)
                    : COPY.trailLine(
                        dateTime(trail.at),
                        trailComputer?.name ?? trail.hostName,
                        trail.mode === 'agent',
                        handoffProgressText(trailProgress, trail.mode),
                      )}
                </span>
                {trail.unconfirmed && (
                  <Button
                    size="xs"
                    variant="secondary"
                    loading={verdict?.outcome === 'asking'}
                    onClick={verifyTrail}
                    data-cloud-handoff-verify>
                    {COPY.trailVerify}
                  </Button>
                )}
                {trailComputer && (
                  <Button size="xs" variant={handoffNeedsLook(trailProgress) ? 'primary' : 'secondary'} onClick={openTrail}>
                    {COPY.trailOpen}
                  </Button>
                )}
                <Tooltip content={COPY.trailForgetTip}>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      dropVerdict()
                      forgetCloudHandoffTrail(sourceKey)
                    }}>
                    {COPY.trailForget}
                  </Button>
                </Tooltip>
              </div>
            </div>
          )}
          {submitError && !inspectError && <InlineNotice tone="error">{submitError}</InlineNotice>}
          <div className="cloud-handoff-top">
            <div className="ui-field">
              <div className="cloud-handoff-label-row">
                <label className="ui-field-label" htmlFor="cloud-handoff-computer">
                  {COPY.computer}
                </label>
              </div>
              <select
                id="cloud-handoff-computer"
                className="ui-input"
                value={effectiveHostId}
                disabled={locked}
                onChange={event => {
                  setSubmitError('')
                  setSelectedHostId(event.target.value)
                }}>
                {locked && !remoteComputers.some(c => c.hostId === effectiveHostId) && (
                  <option value={effectiveHostId}>{record?.hostName ?? effectiveHostId}</option>
                )}
                {remoteComputers.map(computer => (
                  <option key={computer.hostId} value={computer.hostId}>
                    {computer.name}
                    {computer.uiMode === 'headless' ? ` · ${COPY.serverTag}` : ''}
                  </option>
                ))}
              </select>
              {locked && !targetOnline && (
                <InlineNotice tone="warn">{COPY.lockedOffline(record?.hostName ?? effectiveHostId)}</InlineNotice>
              )}
            </div>

            <div className="ui-field">
              <div className="cloud-handoff-label-row">
                <span className="ui-field-label">{COPY.mode}</span>
              </div>
              <SegmentedControl
                label={COPY.mode}
                size="md"
                value={activeMode}
                disabled={locked}
                onValueChange={(next: HandoffMode) => {
                  if (locked) return
                  setSubmitError('')
                  setMode(next)
                }}
                options={[
                  { value: 'code' as const, label: COPY.modeCode },
                  { value: 'agent' as const, label: COPY.modeAgent, disabled: locked || availableAgents.length === 0 },
                ]}
              />
            </div>
          </div>

          {lid && targetOnline && (
            <LidCheckPanel
              key={effectiveHostId}
              check={lid}
              busy={inspecting}
              {...(locked ? {} : { onRecheck: () => setInspectSeq(n => n + 1) })}
            />
          )}

          {inspecting && inspected?.hostId !== effectiveHostId && (
            <div className="cloud-handoff-loading" role="status">
              <Spinner size={14} />
              <span>{COPY.inspecting}</span>
            </div>
          )}
          {inspectError && targetOnline && (
            <InlineNotice
              tone="error"
              action={
                <Button size="xs" variant="secondary" onClick={() => setInspectSeq(n => n + 1)}>
                  {COPY.inspectRetry}
                </Button>
              }>
              {inspectError}
            </InlineNotice>
          )}
          {!inspecting && targetOnline && !canRun && <InlineNotice tone="warn">{COPY.noRunScope}</InlineNotice>}
          {workspaceInvalid ? (
            <InlineNotice tone="warn">{COPY.projectRemoved}</InlineNotice>
          ) : folderRemoved ? (
            <InlineNotice tone="warn">{COPY.folderRemoved}</InlineNotice>
          ) : folderSelectionRequired ? (
            <InlineNotice tone="neutral">{COPY.multiFolderHint}</InlineNotice>
          ) : (
            selectionInvalid && <InlineNotice tone="warn">{COPY.selectionInvalid}</InlineNotice>
          )}

          {(canRun || locked) && (
            <>
              {activeMode === 'code' ? (
                <>
                  <div className="cloud-handoff-grid">
                    <div className="ui-field">
                      <div className="cloud-handoff-label-row">
                        <label className="ui-field-label" htmlFor="cloud-handoff-project">
                          {COPY.project}
                        </label>
                        {matchedByRepo && activeWorkspaceId && !workspaceInvalid && (
                          <span className="cloud-handoff-matched">{COPY.matchedRepo}</span>
                        )}
                      </div>
                      <select
                        id="cloud-handoff-project"
                        className="ui-input"
                        value={activeWorkspaceId}
                        disabled={locked}
                        onChange={event => {
                          const nextId = event.target.value
                          setSubmitError('')
                          setWorkspaceId(nextId)
                          const nextWs = availableWorkspaces.find(w => w.id === nextId)
                          const nextGitFolders = (nextWs?.folders ?? []).filter(isGitFolder)
                          setSelectedFolderId(nextGitFolders.length === 1 ? nextGitFolders[0]!.id : undefined)
                          setMatchedByRepo(false)
                        }}>
                        {workspaceInvalid && (
                          <option value={activeWorkspaceId} disabled>
                            {COPY.removedProjectOption}
                          </option>
                        )}
                        <option value="">{COPY.defaultProject}</option>
                        {availableWorkspaces.map(project => (
                          <option key={project.id} value={project.id}>
                            {project.name}
                            {project.branch ? ` (${project.branch})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    {inspected && inspected.hostId === effectiveHostId && inspected.harnesses.length > 0 && (
                      <div className="ui-field">
                        <div className="cloud-handoff-label-row">
                          <label className="ui-field-label" htmlFor="cloud-handoff-harness">
                            {COPY.harness}
                          </label>
                        </div>
                        <select
                          id="cloud-handoff-harness"
                          className="ui-input"
                          value={activeHarnessId}
                          disabled={locked}
                          onChange={event => {
                            setSubmitError('')
                            setHarnessId(event.target.value)
                          }}>
                          {inspected.harnesses.map(item => (
                            <option key={item.id} value={item.id} disabled={!item.available}>
                              {item.name}
                              {!item.available ? COPY.unavailableSuffix : ''}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>

                  {selectedWorkspace && !workspaceInvalid && (workspaceGitFolders.length > 1 || folderRemoved) && (
                    <div className="ui-field">
                      <label className="ui-field-label" htmlFor="cloud-handoff-folder">
                        {COPY.folder}
                      </label>
                      <select
                        id="cloud-handoff-folder"
                        className="ui-input"
                        value={effectiveFolderId ?? ''}
                        disabled={locked}
                        onChange={event => {
                          setSubmitError('')
                          setSelectedFolderId(event.target.value || undefined)
                        }}>
                        {folderRemoved && activeFolderId && (
                          <option value={activeFolderId} disabled>
                            {COPY.removedFolderOption}
                          </option>
                        )}
                        <option value="">{COPY.selectFolderPlaceholder}</option>
                        {workspaceGitFolders.map(folder => (
                          <option key={folder.id} value={folder.id}>
                            {folder.name}
                            {folder.branch || folder.commit ? ` (${[folder.branch, folder.commit].filter(Boolean).join(' · ')})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  {selectedWorkspace && !folderRemoved && (shownBaseline.repoKey || shownBaseline.branch || shownBaseline.commit) && (
                    <p className="cloud-handoff-baseline">
                      {COPY.targetBaseline(shownBaseline.repoKey, shownBaseline.branch, shownBaseline.commit)}
                    </p>
                  )}
                  {sameNameCandidate && <InlineNotice tone="neutral">{COPY.sameNameHint(sameNameCandidate.name)}</InlineNotice>}

                  {activeWorkspaceId && !workspaceInvalid && (
                    <Tooltip content={COPY.worktreeTip}>
                      <span className="cloud-handoff-check-wrap">
                        <Checkbox
                          checked={activeUseWorktree}
                          disabled={locked}
                          onChange={event => setUseWorktree(event.target.checked)}
                          label={COPY.worktree}
                        />
                      </span>
                    </Tooltip>
                  )}
                </>
              ) : (
                <div className="ui-field">
                  <label className="ui-field-label" htmlFor="cloud-handoff-agent">
                    {COPY.agent}
                  </label>
                  {availableAgents.length === 0 ? (
                    <InlineNotice tone="neutral">{COPY.noAgents}</InlineNotice>
                  ) : (
                    <select
                      id="cloud-handoff-agent"
                      className="ui-input"
                      value={activeAgentId}
                      disabled={locked}
                      onChange={event => {
                        setSubmitError('')
                        setAgentId(event.target.value)
                      }}>
                      {availableAgents.map(agent => (
                        <option key={agent.id} value={agent.id}>
                          {busyAgents.has(agent.id) ? COPY.agentBusyOption(agent.name) : agent.name}
                        </option>
                      ))}
                    </select>
                  )}
                  {!locked && activeAgentId && busyAgents.has(activeAgentId) && (
                    <InlineNotice tone="warn">
                      {COPY.agentBusy(availableAgents.find(agent => agent.id === activeAgentId)?.name ?? '')}
                    </InlineNotice>
                  )}
                </div>
              )}

              {activeMode === 'code' && !locked && localWork && leavesWorkBehind(localWork) ? (
                <InlineNotice tone="warn">
                  {COPY.workBehind(
                    selectedComputer?.name ?? effectiveHostId,
                    localWork.uncommitted,
                    localWork.unpushed,
                    localWork.neverPushed,
                  )}
                </InlineNotice>
              ) : (
                activeMode === 'code'
                && !locked
                && localWork?.head
                && shownBaseline.fullCommit
                && matchedByRepo
                && !sameCommit(localWork.head, shownBaseline.fullCommit) && (
                  <InlineNotice tone="neutral">
                    {COPY.baselineDiffers(
                      selectedComputer?.name ?? effectiveHostId,
                      localWork.head.slice(0, 7),
                      shownBaseline.fullCommit.slice(0, 7),
                    )}
                  </InlineNotice>
                )
              )}

              <div className="ui-field">
                <div className="cloud-handoff-label-row">
                  <label className="ui-field-label" htmlFor="cloud-handoff-brief">
                    {COPY.brief}
                  </label>
                  <Tooltip content={COPY.briefCountTip}>
                    <span className="cloud-handoff-count" tabIndex={0}>
                      {COPY.briefCount(briefCharCount)}
                      <Icon icon={InfoGlyph} size={12} />
                    </span>
                  </Tooltip>
                </div>
                <textarea
                  id="cloud-handoff-brief"
                  className="ui-input cloud-handoff-textarea"
                  rows={6}
                  maxLength={16_000}
                  readOnly={locked}
                  placeholder={COPY.briefPlaceholder}
                  value={activeBrief}
                  onChange={event => {
                    // The refusals about the brief itself (a credential, a session reference) are answered by editing it.
                    setSubmitError('')
                    setBrief(event.target.value)
                  }}
                />
              </div>

              {!lid && !inspecting && (
                <Tooltip content={COPY.approvalCaveatTip}>
                  <p className="cloud-handoff-caveat" tabIndex={0}>
                    <Icon icon={ShieldAlert} size={14} />
                    <span>{COPY.approvalCaveat}</span>
                  </p>
                </Tooltip>
              )}
            </>
          )}

          {confirmingDiscard && <InlineNotice tone="warn">{COPY.discardWarning}</InlineNotice>}
          {!confirmingDiscard && record?.state === 'sending' && (
            <InlineNotice tone="warn" title={COPY.sendingTitle}>
              {record.error}
            </InlineNotice>
          )}
          {!confirmingDiscard && record?.state === 'unknown' && (
            <InlineNotice tone="warn" title={COPY.unknownTitle}>
              {record.error}
            </InlineNotice>
          )}
        </div>
      )}
    </Dialog>
  )
}
