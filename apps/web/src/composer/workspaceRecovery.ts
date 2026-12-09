import type { HarnessInfo, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'

const RECOVERY_REASONS = defineCopy(
  {
    unknown: '上次提交的结果还未知。请先确认原请求的结果，再选择继续方式。',
    busy: '正在处理原会话，请稍后再继续。',
    running: '请等原会话这一轮结束后再继续。',
    oldHost: 'Latch 服务较旧，不能从会话记录继续，请先更新。',
    noReply: '原会话还没有可继续的已结束回复。',
    noProjects: '暂时没有可用项目，请先在 Latch 桌面端添加或修复项目。',
    pickProject: '请选择一个当前可用的项目。',
  },
  {
    unknown: 'The last request’s result is unknown. Check how it ended before choosing how to continue.',
    busy: 'Working on the original session. Try again shortly.',
    running: 'Wait for the original session’s turn to finish.',
    oldHost: 'The Latch service is too old to continue from a session’s history. Update it first.',
    noReply: 'The original session has no finished reply to continue from yet.',
    noProjects: 'No projects available. Add or repair one on the computer running Latch first.',
    pickProject: 'Choose a project that is available now.',
  },
)

type RecoveryPhase = 'idle' | 'busy' | 'unknown'
type RecoveryRunGate = { allowed: true } | { allowed: false; reason: string }

export interface WorkspaceRecoveryInput {
  source: TaskDetail
  workspaces: readonly WorkspaceInfo[]
  workspaceId?: string
  forkSupported: boolean
  runGate: RecoveryRunGate
  phase: RecoveryPhase
  harness?: Pick<HarnessInfo, 'capabilities' | 'projectFolders'>
}

export interface WorkspaceRecoveryIntent {
  taskId: string
  upToMessageId: string
  workspaceId: string
}

const unsettled = new Set(['queued', 'running', 'awaiting-approval'])

/** Match the Host's settled-prefix rule without reading or changing the source directory. */
export function recoveryMessage(source: TaskDetail): string | undefined {
  let user = false
  let result: string | undefined
  for (const message of source.messages) {
    if (unsettled.has(message.state ?? '')) break
    if (message.role === 'user') user = true
    if (user && message.role === 'assistant' && message.text.trim()) result = message.id
  }
  return result
}

/** An explicit saved project avoids the Host-owned default folder's deliberate reuse on a normal fork. */
export function recoveryWorkspaces(input: Pick<WorkspaceRecoveryInput, 'workspaces' | 'harness'>): WorkspaceInfo[] {
  const max = input.harness?.projectFolders?.access === 'all' ? input.harness.projectFolders.max : undefined
  return input.workspaces.filter(workspace => {
    const folders = workspace.folders?.length ? workspace.folders : [{ id: 'default', path: workspace.path, unavailable: undefined }]
    return (
      workspace.id !== 'default'
      && workspace.unavailable === undefined
      && folders.every(folder => folder.unavailable === undefined)
      && (max === undefined || folders.length <= max)
    )
  })
}

/** Display-only guard; POST /tasks revalidates the project, the device and the launch. */
export function workspaceRecovery(input: WorkspaceRecoveryInput): {
  workspaces: WorkspaceInfo[]
  blockedReason?: string
  intent?: WorkspaceRecoveryIntent
} {
  const workspaces = recoveryWorkspaces(input)
  let blockedReason: string | undefined
  if (input.phase === 'unknown') blockedReason = RECOVERY_REASONS.unknown
  else if (input.phase === 'busy') blockedReason = RECOVERY_REASONS.busy
  else if (
    input.source.summary.status === 'running'
    || input.source.summary.status === 'waiting-approval'
    || input.source.activity?.phase === 'cancelling'
  )
    blockedReason = RECOVERY_REASONS.running
  else if (!input.forkSupported) blockedReason = RECOVERY_REASONS.oldHost
  else if (!input.runGate.allowed) blockedReason = input.runGate.reason

  const upToMessageId = recoveryMessage(input.source)
  if (blockedReason === undefined && upToMessageId === undefined) blockedReason = RECOVERY_REASONS.noReply
  if (blockedReason === undefined && !workspaces.length) blockedReason = RECOVERY_REASONS.noProjects
  if (blockedReason === undefined && !workspaces.some(workspace => workspace.id === input.workspaceId))
    blockedReason = RECOVERY_REASONS.pickProject

  return {
    workspaces,
    ...(blockedReason !== undefined
      ? { blockedReason }
      : {
          intent: { taskId: input.source.summary.id, upToMessageId: upToMessageId!, workspaceId: input.workspaceId! },
        }),
  }
}
