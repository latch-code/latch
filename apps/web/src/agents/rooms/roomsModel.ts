import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AGENT_ROOM_LIMITS,
  BUILTIN_MODES,
  BUILTIN_MODE_TIERS,
  LADDER_MODE,
  modeScopes,
  type AgentRoomActiveSpeaker,
  type AgentRoomControl,
  type AgentRoomCreate,
  type AgentRoomDetail,
  type AgentRoomFileRef,
  type AgentRoomHandoff,
  type AgentRoomMember,
  type AgentRoomMessage,
  type AgentRoomPatch,
  type AgentRoomPost,
  type AgentRoomSteer,
  type AgentRoomSummary,
  type AppSnapshot,
  type CustomAgentSummary,
  type DeviceScope,
  type HarnessInfo,
  type ModelRef,
  type TaskSummary,
} from '@latch-code/protocol'
import { findHarness } from '../../composerChoice.ts'
import { api, errorMessage, newRequestId } from '../../core/api.ts'
import { defineCopy } from '../../core/i18n.ts'
import { listedAgents } from '../model.ts'

export const ROOM_COPY = defineCopy(
  {
    rooms: '聊天室',
    newRoom: '新建聊天室',
    newRoomTitle: '新建聊天室',
    inbox: '等你处理',
    roomName: '名称（选填）',
    roomNamePlaceholder: '留空则按成员自动命名',
    project: '关联项目',
    noProject: '不关联项目',
    worktree: '每位成员使用独立 Git 工作树',
    worktreeHint: '互不干扰地改代码，提交与合并仍由你确认。',
    members: '成员',
    membersHint: '选择要加入的 Agent；聊起来后也可随时 @其他 Agent 拉进房间。',
    relayLimit: '连续自动回应上限',
    relayTurns: (n: number) => `${n} 轮`,
    create: '开始聊天',
    creating: '正在创建…',
    cancel: '取消',
    deleteRoom: '删除聊天室',
    deleteRoomTitle: (title: string) => `删除「${title}」？`,
    deleteRoomMessage: '聊天记录与房间内的临时执行会话会一并清理。',
    memberCount: (n: number) => `${n} 位成员`,
    moreActions: '聊天室设置',
    pause: '暂停自动回应',
    resume: '恢复自动回应',
    pausedTag: '已暂停自动回应',
    stop: '停止',
    stopAll: '停止全部',
    continueLimit: '继续对话',
    limitBannerTitle: (limit: number) => `Agent 已连续回应 ${limit} 轮`,
    limitBannerBody: '已暂停自动回应以防空转。你可以直接发消息，或点右侧继续。',
    viewProcess: '查看过程',
    stepsCount: (n: number) => `已执行 ${n} 步`,
    switchHarness: '换 Harness',
    switchPermission: '权限',
    permissionUpdated: '已调整成员权限',
    openSession: '打开会话',
    openFullSession: '完整会话',
    handoffTitle: (name: string) => `为 ${name} 更换 Harness`,
    handoffNote: '保留当前聊天上下文，下一轮用新的 Harness 继续。',
    addMember: '管理成员',
    inRoom: '已在房内',
    autoInviteTag: '提及后加入',
    composerPlaceholder: '发消息，@ 提及成员…',
    composerTo: (name: string) => `发消息给 ${name}，或 @ 提及成员…`,
    composerInterrupt: '发消息即可插话或 @ 其他成员…',
    send: '发送',
    interruptSend: '插话',
    speaking: (name: string) => `${name} 正在回应…`,
    processTitle: (name: string) => `${name} · 执行过程`,
    closePanel: '关闭',
    viewStructured: '步骤',
    viewChanges: '改动',
    viewLogs: '日志',
    noChanges: '该成员暂未修改项目文件。',
    changesSummary: (files: number) => `${files} 个文件变动`,
    steerPlaceholder: (name: string) => `只对 ${name} 补充一句…`,
    steerSend: '补充',
    steerSent: '已发给当前成员继续执行',
    fromSpeaker: (speaker: string) => `收到 · ${speaker}`,
    yourNote: '你的补充',
    noProcess: '成员开始执行后，这里会显示它的操作记录。',
    inboxApproval: (count: number) => `${count} 项待审批`,
    inboxQuestion: (count: number) => `${count} 个待回答`,
    inboxLimit: '连续回应已暂停',
    inboxFailed: '回应失败',
    projectSwitched: '已更新关联项目',
    handoffDone: '已更换 Harness',
    roomDeleted: '已删除聊天室',
    loadFailed: '读取聊天室失败',
    retry: '重试',
    replyAction: '引用',
    replyingTo: (name: string) => `引用 ${name}`,
    loadOlder: '加载更早消息',
    loadingOlder: '正在加载…',
    membersGroup: '成员',
    filesGroup: '项目文件',
    emptyPrompt: '直接发消息开始聊，或点击成员名字 @ 它先出手；同时 @ 多人可并行协作。',
    mentionPick: '提及成员、文件或会话',
    currentEngine: '当前',
  },
  {
    rooms: 'Chat rooms',
    newRoom: 'New chat room',
    newRoomTitle: 'New chat room',
    inbox: 'Needs you',
    roomName: 'Name (optional)',
    roomNamePlaceholder: 'Defaults to member names',
    project: 'Project',
    noProject: 'No project',
    worktree: 'Separate Git worktree per member',
    worktreeHint: 'Edits stay isolated; commits and merges remain yours.',
    members: 'Members',
    membersHint: 'Pick Agents to join. You can @mention any other local Agent later to bring them in.',
    relayLimit: 'Auto-reply turn cap',
    relayTurns: (n: number) => `${n} turns`,
    create: 'Start chatting',
    creating: 'Creating…',
    cancel: 'Cancel',
    deleteRoom: 'Delete chat room',
    deleteRoomTitle: (title: string) => `Delete “${title}”?`,
    deleteRoomMessage: 'The room messages and its backing sessions will be removed.',
    memberCount: (n: number) => `${n} members`,
    moreActions: 'Room settings',
    pause: 'Pause auto-replies',
    resume: 'Resume auto-replies',
    pausedTag: 'Auto-replies paused',
    stop: 'Stop',
    stopAll: 'Stop all',
    continueLimit: 'Continue',
    limitBannerTitle: (limit: number) => `Agents replied ${limit} turns in a row`,
    limitBannerBody: 'Paused to prevent loops. Send a message or continue from here.',
    viewProcess: 'Details',
    stepsCount: (n: number) => `${n} steps`,
    switchHarness: 'Switch Harness',
    switchPermission: 'Permissions',
    permissionUpdated: 'Member permissions updated',
    openSession: 'Open session',
    openFullSession: 'Full session',
    handoffTitle: (name: string) => `Switch Harness for ${name}`,
    handoffNote: 'Keeps room context and continues with the new Harness.',
    addMember: 'Members',
    inRoom: 'In room',
    autoInviteTag: 'Joins on @',
    composerPlaceholder: 'Message room, type @ to mention…',
    composerTo: (name: string) => `Message ${name}, or @ to mention…`,
    composerInterrupt: 'Message to chime in or @ another member…',
    send: 'Send',
    interruptSend: 'Chime in',
    speaking: (name: string) => `${name} is responding…`,
    processTitle: (name: string) => `${name} · Activity`,
    closePanel: 'Close',
    viewStructured: 'Steps',
    viewChanges: 'Changes',
    viewLogs: 'Logs',
    noChanges: 'No project file changes from this member yet.',
    changesSummary: (files: number) => `${files} changed file${files > 1 ? 's' : ''}`,
    steerPlaceholder: (name: string) => `Add a private note for ${name}…`,
    steerSend: 'Send',
    steerSent: 'Note sent directly to member',
    fromSpeaker: (speaker: string) => `From ${speaker}`,
    yourNote: 'Your note',
    noProcess: 'Member activity appears here once they start working.',
    inboxApproval: (count: number) => `${count} approval${count > 1 ? 's' : ''} waiting`,
    inboxQuestion: (count: number) => `${count} question${count > 1 ? 's' : ''} waiting`,
    inboxLimit: 'Auto-replies paused',
    inboxFailed: 'Turn failed',
    projectSwitched: 'Project updated',
    handoffDone: 'Harness switched',
    roomDeleted: 'Chat room deleted',
    loadFailed: 'Could not load chat room',
    retry: 'Retry',
    replyAction: 'Reply',
    replyingTo: (name: string) => `Replying to ${name}`,
    loadOlder: 'Load earlier messages',
    loadingOlder: 'Loading…',
    membersGroup: 'Members',
    filesGroup: 'Project files',
    emptyPrompt: 'Send a message to get started, or tap a member below. Mention multiple members to run them in parallel.',
    mentionPick: 'Mention member, file, or session',
    currentEngine: 'Current',
  },
)

export const RELAY_LIMIT_STEPS = [2, 4, 6, 8, 12] as const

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

/** Mirrors Host's sticky default responder: continues with the most recent Agent who spoke in the room. */
export function defaultRoomResponder(
  detail: Pick<AgentRoomDetail, 'members' | 'messages'> | undefined,
  agents: readonly CustomAgentSummary[],
): CustomAgentSummary | undefined {
  if (!detail?.members.length) return undefined
  const memberSet = new Set(detail.members.map(m => m.agentId))
  for (let i = detail.messages.length - 1; i >= 0; i -= 1) {
    const author = detail.messages[i]!.author
    if (author.kind === 'agent' && memberSet.has(author.agentId)) {
      const hit = agents.find(a => a.id === author.agentId)
      if (hit) return hit
    }
  }
  return agents.find(a => a.id === detail.members[0]!.agentId)
}

/** Unified "Needs You" inbox across all non-archived rooms, ordered by urgency then recency. */
export function roomInboxItems(snapshot: Pick<AppSnapshot, 'agentRooms'>): RoomInboxItem[] {
  const rooms = snapshot.agentRooms ?? []
  const items: RoomInboxItem[] = []
  for (const room of rooms) {
    if (room.archived) continue
    if (room.attention) {
      const { kind, count, sessionId } = room.attention
      const label =
        kind === 'approval'
          ? ROOM_COPY.inboxApproval(count)
          : kind === 'question'
            ? ROOM_COPY.inboxQuestion(count)
            : kind === 'limit'
              ? ROOM_COPY.inboxLimit
              : ROOM_COPY.inboxFailed
      items.push({
        roomId: room.id,
        roomTitle: room.title,
        kind,
        label,
        count,
        ...(sessionId ? { sessionId } : {}),
        updatedAt: room.updatedAt,
      })
    } else if (room.pausedReason === 'relay-limit') {
      items.push({
        roomId: room.id,
        roomTitle: room.title,
        kind: 'limit',
        label: ROOM_COPY.inboxLimit,
        count: 1,
        updatedAt: room.updatedAt,
      })
    }
  }
  return items.sort((a, b) => INBOX_PRIORITY[a.kind] - INBOX_PRIORITY[b.kind] || b.updatedAt.localeCompare(a.updatedAt))
}

export interface MentionTrigger {
  kind: 'agent' | 'session'
  query: string
  start: number
  end: number
}

/** Detects an active `@query` or `@#query` token immediately before the caret. */
export function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, caret)
  const at = before.lastIndexOf('@')
  if (at < 0) return null
  if (at > 0 && /[A-Za-z0-9_.-]/u.test(before[at - 1]!)) return null
  const slice = before.slice(at + 1)
  if (/[\s\n]/u.test(slice)) return null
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
  | { kind: 'session'; label: string; raw: string }
  | { kind: 'file'; ref: AgentRoomFileRef; name: string; raw: string }

/**
 * Splits plain message text into text spans and recognized `@Agent`, `@#session`, and `@root:path` file highlight tokens.
 * Longest Agent names match first; email-like tokens (`a@b`) and ASCII prefix collisions (`@cod` vs `@codex`) are skipped.
 */
export function splitRoomMentions(
  text: string,
  agents: readonly CustomAgentSummary[],
  fileRefs: readonly AgentRoomFileRef[] = [],
): RoomTextSegment[] {
  if (!text.includes('@')) return [{ kind: 'text', text }]
  const sorted = agents
    .filter(a => !a.workComputer && a.name.trim().length > 0)
    .toSorted((a, b) => b.name.length - a.name.length || a.id.localeCompare(b.id))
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
        out.push({ kind: 'session', label: text.slice(i + 2, j), raw })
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
    }
  }

  flushPlain(text.length)
  return out.length ? out : [{ kind: 'text', text }]
}

/**
 * Merges an incremental `?after=<id>` room detail response into an existing detail,
 * preserving object identity for untouched earlier messages so React `memo` skips unnecessary re-renders.
 */
export function mergeRoomDelta(previous: AgentRoomDetail | undefined, incoming: AgentRoomDetail): AgentRoomDetail {
  if (!incoming.delta || !previous || previous.room.id !== incoming.room.id) {
    return incoming
  }
  if (!incoming.messages.length) {
    return { ...previous, room: incoming.room, members: incoming.members }
  }
  const byId = new Map(incoming.messages.map(m => [m.id, m]))
  const merged: AgentRoomMessage[] = previous.messages.map(existing => {
    const updated = byId.get(existing.id)
    if (!updated) return existing
    byId.delete(existing.id)
    if (
      existing.text === updated.text
      && existing.status === updated.status
      && existing.liveActivity === updated.liveActivity
      && existing.toolCount === updated.toolCount
      && existing.error === updated.error
    ) {
      return existing
    }
    return updated
  })
  for (const extra of byId.values()) merged.push(extra)
  return {
    ...previous,
    room: incoming.room,
    members: incoming.members,
    messages: merged,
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
): MentionAgentCandidate[] {
  const needle = query.trim().toLowerCase()
  const local = agents.filter(a => !a.workComputer)
  return local
    .filter(a => !needle || a.name.toLowerCase().includes(needle) || a.description.toLowerCase().includes(needle))
    .map(agent => ({ agent, inRoom: memberIds.has(agent.id) }))
    .sort((a, b) => Number(b.inRoom) - Number(a.inRoom) || a.agent.name.localeCompare(b.agent.name))
    .slice(0, 8)
}

export function filterMentionSessions(query: string, tasks: readonly TaskSummary[]): TaskSummary[] {
  const needle = query.trim().toLowerCase()
  return tasks
    .filter(t => !t.archived && !t.reviewOf && !t.roomOf)
    .filter(
      t =>
        !needle
        || (t.title ?? '').toLowerCase().includes(needle)
        || (t.worktree?.branch ?? '').toLowerCase().includes(needle)
        || t.id.toLowerCase().includes(needle),
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 8)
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

export function roomHarnessLabel(catalog: AppSnapshot['catalog'], harnessId: string): string {
  return findHarness(catalog, harnessId)?.capabilities.display.label ?? harnessId
}

export function roomsEnabled(snapshot: Pick<AppSnapshot, 'catalog'>): boolean {
  return snapshot.catalog?.features?.agentRooms === true
}

// ---- API helpers ----

export function createAgentRoom(input: Omit<AgentRoomCreate, 'requestId'>): Promise<{ room: AgentRoomDetail }> {
  return api<{ room: AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: { ...input, requestId: newRequestId() },
  })
}

export function fetchAgentRoom(roomId: string, options?: { limit?: number; before?: string; after?: string }): Promise<AgentRoomDetail> {
  const params = new URLSearchParams()
  if (options?.limit) params.set('limit', String(options.limit))
  if (options?.before) params.set('before', options.before)
  if (options?.after) params.set('after', options.after)
  const qs = params.toString()
  return api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}${qs ? `?${qs}` : ''}`)
}

export function patchAgentRoom(roomId: string, input: Omit<AgentRoomPatch, 'requestId'>): Promise<AgentRoomDetail> {
  return api<AgentRoomDetail>(`agent-rooms/${encodeURIComponent(roomId)}`, {
    method: 'PATCH',
    body: { ...input, requestId: newRequestId() },
  })
}

export function deleteAgentRoom(roomId: string): Promise<{ deleted: true }> {
  return api<{ deleted: true }>(`agent-rooms/${encodeURIComponent(roomId)}`, { method: 'DELETE' })
}

export function postAgentRoomMessage(
  roomId: string,
  input: Omit<AgentRoomPost, 'requestId'> & { requestId?: string },
): Promise<{ room: AgentRoomDetail; message: AgentRoomMessage }> {
  return api<{ room: AgentRoomDetail; message: AgentRoomMessage }>(`agent-rooms/${encodeURIComponent(roomId)}/messages`, {
    method: 'POST',
    body: { ...input, requestId: input.requestId ?? newRequestId() },
  })
}

export function handoffAgentRoomMember(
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

export function steerAgentRoomSession(roomId: string, sessionId: string, text: string): Promise<{ ok: true; sessionId: string }> {
  const payload: AgentRoomSteer = { requestId: newRequestId(), sessionId, text }
  return api<{ ok: true; sessionId: string }>(`agent-rooms/${encodeURIComponent(roomId)}/steer`, {
    method: 'POST',
    body: payload,
  })
}

export function controlAgentRoom(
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

function lastSettledMessageId(messages: readonly AgentRoomMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!
    if (m.status !== 'running' && m.status !== 'sending') return m.id
  }
  return undefined
}

/**
 * Fetches full room detail once on open, then switches to incremental `?after=<lastSettledId>` delta updates
 * driven strictly by SSE snapshot `revision` / `liveRevision` changes — zero background polling.
 */
export function useAgentRoomDetail(
  snapshot: Pick<AppSnapshot, 'agentRooms'>,
  roomId: string | undefined,
  online: boolean,
): {
  summary: AgentRoomSummary | undefined
  detail: AgentRoomDetail | undefined
  loading: boolean
  loadingOlder: boolean
  error: string | undefined
  setDetail: (next: AgentRoomDetail) => void
  reload: () => void
  loadOlder: () => Promise<void>
} {
  const summary = useMemo(() => (roomId ? snapshot.agentRooms?.find(room => room.id === roomId) : undefined), [snapshot.agentRooms, roomId])
  const speakersStamp = activeSpeakersOf(summary)
    .map(s => `${s.sessionId}:${s.activity ?? ''}:${s.toolCount ?? 0}`)
    .join(',')
  const syncKey = summary
    ? `${summary.id}:${summary.revision}:${summary.liveRevision ?? 0}:${speakersStamp}:${summary.attention?.kind ?? ''}:${summary.attention?.count ?? 0}`
    : (roomId ?? '')
  const [detail, setDetailState] = useState<AgentRoomDetail | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [nonce, setNonce] = useState(0)
  const seqRef = useRef(0)
  const detailRef = useRef<AgentRoomDetail | undefined>(undefined)
  detailRef.current = detail

  const setDetail = useCallback((next: AgentRoomDetail) => {
    setDetailState(prev => mergeRoomDelta(prev, next))
    setError(undefined)
  }, [])

  const reload = useCallback(() => {
    detailRef.current = undefined
    setNonce(n => n + 1)
  }, [])

  const loadOlder = useCallback(async () => {
    const current = detailRef.current
    if (!roomId || !current || current.room.id !== roomId || !current.hasOlder || loadingOlder) return
    const firstId = current.messages[0]?.id
    if (!firstId) return
    setLoadingOlder(true)
    try {
      const older = await fetchAgentRoom(roomId, { before: firstId, limit: 60 })
      setDetailState(prev => {
        if (!prev || prev.room.id !== roomId) return prev
        const existingIds = new Set(prev.messages.map(m => m.id))
        const prepended = older.messages.filter(m => !existingIds.has(m.id))
        return {
          ...prev,
          room: older.room,
          members: older.members,
          messages: [...prepended, ...prev.messages],
          ...(older.hasOlder ? { hasOlder: true as const } : { hasOlder: undefined }),
        }
      })
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setLoadingOlder(false)
    }
  }, [roomId, loadingOlder])

  useEffect(() => {
    if (!roomId || !online) return
    const seq = ++seqRef.current
    const current = detailRef.current
    const sameRoom = current?.room.id === roomId
    const after = sameRoom ? lastSettledMessageId(current.messages) : undefined
    setLoading(prev => (sameRoom ? prev : true))
    void fetchAgentRoom(roomId, after ? { after } : undefined)
      .then(data => {
        if (seq !== seqRef.current) return
        setDetailState(prev => mergeRoomDelta(prev, data))
        setError(undefined)
        setLoading(false)
      })
      .catch(cause => {
        if (seq !== seqRef.current) return
        setError(errorMessage(cause))
        setLoading(false)
      })
  }, [roomId, syncKey, online, nonce])

  const matched = detail?.room.id === roomId ? detail : undefined
  return { summary, detail: matched, loading: loading && !matched, loadingOlder, error, setDetail, reload, loadOlder }
}

export { AGENT_ROOM_LIMITS }
