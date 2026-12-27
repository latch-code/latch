import {
  LADDER_MODE,
  consultationScope,
  type AgentAvatar,
  type AgentPersona,
  type AgentWakeOn,
  type AutomationSummary,
  type AppSnapshot,
  type CustomAgentDetail,
  type CustomAgentPatch,
  type CustomAgentSummary,
  type DispatchPreferences,
  type HandoffSummary,
  type HarnessInfo,
  type HostCatalog,
  type ModelRef,
  type TaskMode,
  type TaskSummary,
  type WorktreeStart,
} from '@latch-code/protocol'
import { ApiError, ApiTimeoutError, ClientError, isUncertain, type PendingSubmission } from '../core/api.ts'
import { listedAgentMap } from '../core/projection.ts'
import { defineCopy } from '../core/i18n.ts'
import { cleanModelPicks, findProvider, servicePick, withServicePick, type ComposerChoice } from '../composerChoice.ts'
import { projectName } from '../projects.tsx'
import { rowStatus, waitsOnYou } from '../sessions.ts'
import type { AvatarState } from './avatarFace.ts'
import { agentTopics, personalChat, topicOwner } from './chat.ts'
import { agentIndex } from './agentIndex.ts'
import { personActivity, WAITS_ON_YOU } from './personWords.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { orderedWake, wakeSetting } from './wakes.ts'

const COPY = defineCopy(
  {
    removedService: (model: string) => `${model}（服务已移除）`,
    home: '家',
    removedProject: '项目已移除',
    failed: '失败',
    interrupted: '连接中断，Mac 可能已经保存。',
    refused: '没有保存，请重试。',
    days: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
    calendar: (date: Date, weekday: string) => `${date.getMonth() + 1}月${date.getDate()}日${weekday}`,
    interval: (hours: number, time: string) => `每 ${hours} 小时（${time} 起）`,
    daily: (time: string) => `每天 ${time}`,
    weekdays: (time: string) => `工作日 ${time}`,
    weekly: (day: string, time: string) => `每${day} ${time}`,
  },
  {
    removedService: (model: string) => `${model} (service removed)`,
    home: 'Home',
    removedProject: 'Project removed',
    failed: 'Failed',
    interrupted: 'The connection dropped. Your Mac may have saved the changes.',
    refused: 'Changes weren’t saved. Try again.',
    days: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    calendar: (date: Date, weekday: string) => {
      const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][date.getMonth()]
      return `${weekday}, ${month} ${date.getDate()}`
    },
    interval: (hours: number, time: string) => `Every ${hours}h from ${time}`,
    daily: (time: string) => `Every day at ${time}`,
    weekdays: (time: string) => `Weekdays at ${time}`,
    weekly: (day: string, time: string) => `Every ${day} at ${time}`,
  },
)

export { listedAgentMap }

type AgentList = Pick<AppSnapshot, 'customAgents' | 'generalAgent'>
/**
 * The Host's Agents as one list: yours, then a 通用 an earlier version left, which the Host sends apart
 * (`generalAgent`) but which is an ordinary Agent in every other way. Absent while the Host withholds the list.
 */
export function listedAgents(snapshot: AgentList): readonly CustomAgentSummary[] | undefined {
  if (snapshot.customAgents === undefined || !snapshot.generalAgent) return snapshot.customAgents
  return [...snapshot.customAgents, snapshot.generalAgent]
}

/** One of the Host's Agents by ID, a kept 通用 included; undefined once it is gone or while the list is withheld. */
export function findAgent(snapshot: AgentList, id: string): CustomAgentSummary | undefined {
  return listedAgentMap(snapshot)?.get(id)
}

/** Return from a read-only run without treating its inputs or GitHub content as the person's message. */
export function chatOwnerForRun(snapshot: AppSnapshot, sessionId: string) {
  const { device } = snapshot
  if (
    !snapshot.tasksComplete
    || device.status !== 'active'
    || !readsAgents(snapshot)
    || !device.scopes.includes('view')
    || !device.scopes.includes('run')
  )
    return undefined
  const { tasks } = agentIndex(snapshot)
  const source = tasks.get(sessionId)
  if (!source || source.archived || source.imported || source.forkOf || (!source.automationId && source.wake?.source !== 'github'))
    return undefined
  const owner = topicOwner(source)
  if (!owner) return undefined
  const agent = findAgent(snapshot, owner)
  const chat = personalChat(snapshot, owner)
  if (!agent?.available || agent.workComputer || !chat) return undefined
  if (chat.state !== 'ready') return chat.state === 'empty' ? owner : undefined
  const target = tasks.get(chat.sessionId)
  return target && target.id !== sessionId && !target.archived && !target.automationId && !target.wake && topicOwner(target) === owner
    ? owner
    : undefined
}

/** The Harnesses an Agent can run on now: ready, saved, and able to receive an Agent's instructions. */
export function agentHarnesses(catalog: HostCatalog | undefined): HarnessInfo[] {
  return (catalog?.harnesses ?? []).filter(harness => harness.status === 'ready' && harness.agentContext !== undefined && !harness.offer)
}

/** Whether the Harness runs on Latch's model services, so an Agent's model applies to it. */
export const usesHostModels = (harness: Pick<HarnessInfo, 'capabilities'> | undefined) => harness?.capabilities.models.owner === 'latch'

/** The duty in one line: the description, else the first line of the instructions. */
export function dutyLine(agent: { description?: string; instructions?: string }): string {
  const described = agent.description?.trim()
  if (described) return described.split('\n')[0]!.trim()
  return (
    agent.instructions
      ?.split('\n')
      .map(line => line.trim())
      .find(Boolean) ?? ''
  )
}

export function modelName(catalog: HostCatalog | undefined, model: ModelRef): string {
  const provider = findProvider(catalog, model.providerId)
  return provider ? model.model : COPY.removedService(model.model)
}

/** Where a new topic works: the selected project, or the Agent's fixed home. */
export function worksIn(catalog: HostCatalog | undefined, projectId: string | undefined): string {
  if (!projectId || projectId === 'default') return COPY.home
  const project = catalog?.workspaces.find(item => item.id === projectId)
  return project ? projectName(project) : COPY.removedProject
}

/** This Agent's topics that are not archived, newest first. */
export function agentSessions(tasks: readonly TaskSummary[], id: string): TaskSummary[] {
  return agentTopics(tasks, id).open
}

/** The Agent a session belongs to in 我的 Agent, by its summary: one of yours, a kept 通用 included. */
export function sessionAgent(
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>,
  task: Pick<TaskSummary, 'agent' | 'generalChat' | 'roomOf' | 'reviewOf'> | undefined,
): { id: string; name: string; avatar?: AgentAvatar } | undefined {
  const id = topicOwner(task)
  if (!id) return undefined
  const found = findAgent(snapshot, id)
  return {
    id,
    name: found?.name ?? (snapshot.customAgents ? AGENT_SPACE_COPY.deletedAgent : 'Agent'),
    ...(found ? { avatar: found.avatar } : {}),
  }
}

/**
 * Who answers in a session of 我的 Agent: the helper's face and name (a deleted one's neutral face). Code's sessions have
 * none, so their author line keeps the Harness and the model.
 */
export function speakerOf(
  snapshot: Pick<AppSnapshot, 'customAgents' | 'generalAgent'>,
  task: Pick<TaskSummary, 'agent' | 'generalChat' | 'roomOf' | 'reviewOf'> | undefined,
): { name: string; avatar: AgentAvatar | 'unknown' } | undefined {
  const named = sessionAgent(snapshot, task)
  return named ? { name: named.name, avatar: named.avatar ?? 'unknown' } : undefined
}

/** Whether this device may read Agents at all: their contents are private to a device with the full data scope. */
export const readsAgents = (snapshot: Pick<AppSnapshot, 'device'>) => snapshot.device.dataScope === 'all'

/** Whether this device can delegate: the Host has 我的 Agent, and the device runs sessions and reads Agents. */
export const canDelegate = (snapshot: Pick<AppSnapshot, 'device' | 'catalog'>, access: { scopes: ReadonlySet<string> }) =>
  snapshot.catalog?.features?.customAgents === true && access.scopes.has('run') && readsAgents(snapshot)

/**
 * What an Agent's face shows, from the Host's own data: its sessions by `agent.customAgentId`, 等你处理 before 运行中,
 * then 休息 while it cannot start, then a failure of its latest session, else nothing.
 */
export function agentActivity(
  snapshot: Pick<AppSnapshot, 'tasks' | 'approvals'>,
  agent: Pick<CustomAgentSummary, 'id' | 'available' | 'workComputer'>,
): AvatarState {
  const own = snapshot.tasks.filter(task => topicOwner(task) === agent.id)
  const asking = new Set(snapshot.approvals.map(approval => approval.sessionId))
  if (own.some(task => waitsOnYou(task) || (asking.has(task.id) && task.status === 'running'))) return 'waiting'
  if (own.some(task => task.status === 'running' || task.status === 'waiting-approval')) return 'running'
  if (!agent.available && !agent.workComputer) return 'resting'
  const latest = own
    .filter(task => !task.archived)
    .reduce<TaskSummary | undefined>((found, task) => (!found || task.updatedAt > found.updatedAt ? task : found), undefined)
  return latest && rowStatus(latest).kind === 'failed' ? 'failed' : 'idle'
}

/**
 * The words beside a face for the states that have one, as a person says them (agents/personWords.ts); 休息 says 不可用
 * through the Agent's availability. 运行中 stands in only while no topic says what it does.
 */
export const ACTIVITY_WORDS: Partial<Record<AvatarState, { words: string; tone: 'running' | 'waiting' | 'failed' }>> = {
  running: {
    get words() {
      return AGENT_SPACE_COPY.running
    },
    tone: 'running',
  },
  waiting: WAITS_ON_YOU,
  failed: {
    get words() {
      return COPY.failed
    },
    tone: 'failed',
  },
}

/**
 * What a running helper is doing, from its running topic's `RunLive.activity` (the one in view first): 在想, 在跑命令…
 * Undefined while none of its topics runs or says.
 */
export function agentLiveWord(
  snapshot: Pick<AppSnapshot, 'tasks'>,
  id: string,
  prefer?: string | null,
): { words: string; tone: 'running' | 'waiting' } | undefined {
  const running = snapshot.tasks.filter(task => topicOwner(task) === id && task.status === 'running' && task.live)
  const task = running.find(item => item.id === prefer) ?? running[0]
  return personActivity(task?.live)
}

export type ConsultationScope = ReturnType<typeof consultationScope>

/** The current settings screen grants local peers. Older, narrower scopes survive unrelated edits. */
function consultationPatch(scope: ConsultationScope) {
  if (scope === 'off') return { canConsultAgents: false }
  if (scope === 'local') return { canConsultAgents: true, canConsultLocalAgents: true }
  return { canConsultAgents: true, canConsultLocalAgents: false, canConsultDeepSeek: scope === 'legacy-dsh' }
}

export function cleanPersona(persona: AgentPersona | null | undefined): AgentPersona | undefined {
  if (!persona) return undefined
  const voice = persona.voice?.replaceAll('\n', ' ').trim()
  const boundaries = persona.boundaries?.trim()
  const next: AgentPersona = {
    ...(persona.style ? { style: persona.style } : {}),
    ...(voice ? { voice } : {}),
    ...(boundaries ? { boundaries } : {}),
  }
  return Object.keys(next).length > 0 ? next : undefined
}

/** What the form edits. */
export interface AgentDraft {
  name: string
  description: string
  persona?: AgentPersona | undefined
  instructions: string
  harnessId: string
  mode: TaskMode
  model?: ModelRef
  engineOptions?: Record<string, string>
  defaultProjectId?: string
  skills: string[]
  ownSkills?: CustomAgentDetail['agent']['ownSkills']
  consultation?: ConsultationScope
  useOwnPermissionsForConsultations?: boolean
  canDispatchCode?: boolean
  dispatchPreferences?: DispatchPreferences | undefined
  canSearchWeb?: boolean
  canUseGitHub?: boolean
  canReadProjectSessionsExternally?: boolean
  /** As stored: `owner/name`, or `host/owner/name` off github.com. */
  githubRepos?: string[]
  /** 「什么时候叫醒它」 as edited: kept while GitHub is off in the form, sent only while it can apply (`wakeSetting`). */
  wakeOn?: AgentWakeOn
  /** Absent: every enabled plugin (no extra limit). */
  tools?: string[]
  /** 「谁能找它」: the IDs kept on the list. Absent: everyone a plugin lets through. The form only takes people off. */
  reach?: string[]
}

export function draftOf(agent: CustomAgentDetail['agent']): AgentDraft {
  const wakeOn = orderedWake(agent.wakeOn)
  const persona = cleanPersona(agent.persona)
  return {
    name: agent.name,
    description: agent.description,
    ...(persona ? { persona } : {}),
    instructions: agent.instructions,
    harnessId: agent.harnessId,
    mode: agent.mode,
    ...(agent.model ? { model: agent.model } : {}),
    ...(agent.engineOptions ? { engineOptions: { ...agent.engineOptions } } : {}),
    ...(agent.defaultProjectId ? { defaultProjectId: agent.defaultProjectId } : {}),
    skills: agent.skills,
    ownSkills: agent.ownSkills ?? [],
    consultation: consultationScope(agent),
    useOwnPermissionsForConsultations: !!agent.useOwnPermissionsForConsultations,
    canDispatchCode: !!agent.canDispatchCode,
    ...(agent.dispatchPreferences ? { dispatchPreferences: agent.dispatchPreferences } : {}),
    canSearchWeb: !!agent.canSearchWeb,
    canUseGitHub: !!agent.canUseGitHub,
    canReadProjectSessionsExternally: !!agent.canReadProjectSessionsExternally,
    githubRepos: agent.githubRepos ?? [],
    ...(wakeOn ? { wakeOn } : {}),
    ...(agent.tools ? { tools: agent.tools } : {}),
    ...(agent.reach ? { reach: agent.reach.people.map(person => person.id) } : {}),
  }
}

/** A draft as the Host takes it: explicit model intent stays for route validation, with a mode the Harness has. */
export function normalizedDraft(catalog: HostCatalog | undefined, draft: AgentDraft): AgentDraft {
  const harness = catalog?.harnesses.find(item => item.id === draft.harnessId)
  const { model, persona: rawPersona, ...rest } = draft
  const persona = cleanPersona(rawPersona)
  const mode = harness && !harness.modes.includes(draft.mode) ? (harness.modes[0] ?? draft.mode) : draft.mode
  return {
    ...rest,
    name: draft.name.trim(),
    description: draft.description.trim(),
    ...(persona ? { persona } : {}),
    mode,
    ...(model ? { model } : {}),
  }
}

/** The existing start controls edit an Agent's defaults; synthetic service selection stays only in the view. */
export function agentDefaultChoice(catalog: HostCatalog, draft: AgentDraft): ComposerChoice {
  const harness = catalog.harnesses.find(item => item.id === draft.harnessId)
  return {
    harnessId: draft.harnessId,
    workspaceId: draft.defaultProjectId ?? 'default',
    mode: draft.mode,
    ...(usesHostModels(harness)
      ? {
          model: draft.model ?? catalog.defaults.model,
          ...(draft.engineOptions && Object.keys(draft.engineOptions).length ? { config: { ...draft.engineOptions } } : {}),
        }
      : {
          config: withServicePick(
            draft.engineOptions,
            draft.model,
            harness?.catalogue?.options.find(option => option.category === 'model')?.id,
          ),
        }),
  }
}

export function withAgentDefaultChoice(catalog: HostCatalog, draft: AgentDraft, patch: Partial<ComposerChoice>): AgentDraft {
  const prevHarness = catalog.harnesses.find(item => item.id === draft.harnessId)
  const nextHarnessId = patch.harnessId ?? draft.harnessId
  const harness = catalog.harnesses.find(item => item.id === nextHarnessId)
  const choice = { ...agentDefaultChoice(catalog, draft), ...patch }
  if (usesHostModels(harness)) {
    const engineOptions = choice.config && Object.keys(choice.config).length ? { ...choice.config } : undefined
    const { engineOptions: _prev, ...rest } = draft
    return {
      ...rest,
      harnessId: nextHarnessId,
      model: 'model' in patch ? patch.model : draft.model,
      ...(engineOptions ? { engineOptions } : {}),
    }
  }
  const switched = nextHarnessId !== draft.harnessId
  const prevChoice = agentDefaultChoice(catalog, draft)
  const modelOptId = harness?.catalogue?.options.find(option => option.category === 'model')?.id
  const modelChanged =
    switched
    || prevChoice.config?.['~service'] !== choice.config?.['~service']
    || (modelOptId !== undefined && prevChoice.config?.[modelOptId] !== choice.config?.[modelOptId])
  const cleanedConfig = cleanModelPicks(harness, choice.config, modelChanged)
  let engineOptions = withServicePick(cleanedConfig, undefined)
  if (switched && draft.engineOptions) {
    // Switching to another shared-store account replaces model/thinking picks but keeps the Agent's permission default.
    const prevModeId = prevHarness?.catalogue?.options.find(option => option.category === 'mode')?.id
    const nextModeId = harness?.catalogue?.options.find(option => option.category === 'mode')?.id
    const keptMode = (prevModeId ? draft.engineOptions[prevModeId] : undefined) ?? draft.engineOptions[LADDER_MODE]
    if (keptMode !== undefined) {
      const targetKey = nextModeId ?? prevModeId ?? LADDER_MODE
      if (engineOptions?.[targetKey] === undefined) engineOptions = { ...engineOptions, [targetKey]: keptMode }
    }
  }
  const prior = !switched && draft.model && withServicePick(undefined, draft.model)
  const retained = prior && Object.entries(prior).every(([key, value]) => cleanedConfig?.[key] === value)
  return {
    ...draft,
    harnessId: nextHarnessId,
    model: servicePick(catalog, harness, cleanedConfig) ?? (retained ? draft.model : undefined),
    engineOptions,
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// A person can edit the fields in any order. The Host returns them in schema order after saving.
function dispatchValues({ dispatchPreferences: prefs }: AgentDraft) {
  const profile = prefs?.profile
  return [
    prefs?.mode ?? 'smart',
    prefs?.worktree,
    prefs?.returnScope ?? 'summary-and-evidence',
    profile?.harnessId,
    profile?.modelId,
    profile?.effort,
    profile?.permission,
  ]
}

function sameField(field: keyof AgentDraft, a: AgentDraft, b: AgentDraft) {
  if (field === 'dispatchPreferences') return same(dispatchValues(a), dispatchValues(b))
  if (field === 'persona') return same(cleanPersona(a.persona), cleanPersona(b.persona))
  return same(a[field], b[field])
}

/** Only what changed, with `null` for what was cleared, against the revision the form was opened on. */
export function patchOf(base: AgentDraft, next: AgentDraft): Omit<CustomAgentPatch, 'requestId' | 'baseRevision'> {
  const patch: Omit<CustomAgentPatch, 'requestId' | 'baseRevision'> = {}
  if (base.name !== next.name) patch.name = next.name
  if (base.description !== next.description) patch.description = next.description
  if (!sameField('persona', base, next)) patch.persona = cleanPersona(next.persona) ?? null
  if (base.instructions !== next.instructions) patch.instructions = next.instructions
  if (base.harnessId !== next.harnessId) patch.harnessId = next.harnessId
  if (base.consultation !== next.consultation) Object.assign(patch, consultationPatch(next.consultation ?? 'off'))
  if (!!base.useOwnPermissionsForConsultations !== !!next.useOwnPermissionsForConsultations)
    patch.useOwnPermissionsForConsultations = !!next.useOwnPermissionsForConsultations
  if (!!base.canDispatchCode !== !!next.canDispatchCode) patch.canDispatchCode = !!next.canDispatchCode
  if (!sameField('dispatchPreferences', base, next)) patch.dispatchPreferences = next.dispatchPreferences ?? null
  if (!!base.canSearchWeb !== !!next.canSearchWeb) patch.canSearchWeb = !!next.canSearchWeb
  if (!!base.canUseGitHub !== !!next.canUseGitHub) patch.canUseGitHub = !!next.canUseGitHub
  if (!!base.canReadProjectSessionsExternally !== !!next.canReadProjectSessionsExternally)
    patch.canReadProjectSessionsExternally = !!next.canReadProjectSessionsExternally
  if (!same(base.githubRepos ?? [], next.githubRepos ?? [])) patch.githubRepos = next.githubRepos ?? []
  // The events go with GitHub and its last repository, so what is sent is what can apply after this save.
  const wakeOn = wakeSetting(next)
  if (!same(wakeSetting(base), wakeOn)) patch.wakeOn = wakeOn ?? null
  if (base.mode !== next.mode) patch.mode = next.mode
  if (!same(base.model, next.model)) patch.model = next.model ?? null
  if (!same(base.engineOptions, next.engineOptions)) patch.engineOptions = next.engineOptions ?? null
  if (!same(base.defaultProjectId, next.defaultProjectId)) patch.defaultProjectId = next.defaultProjectId ?? null
  if (!same(base.skills, next.skills)) patch.skills = next.skills
  if (!same(base.ownSkills ?? [], next.ownSkills ?? [])) patch.ownSkills = next.ownSkills ?? []
  if (!same(base.tools, next.tools)) patch.tools = next.tools ?? null
  if (!same(base.reach, next.reach)) patch.reach = next.reach ? { mode: 'listed', people: next.reach } : null
  return patch
}

const DRAFT_FIELDS = [
  'name',
  'description',
  'persona',
  'instructions',
  'harnessId',
  'mode',
  'model',
  'engineOptions',
  'defaultProjectId',
  'consultation',
  'useOwnPermissionsForConsultations',
  'canDispatchCode',
  'dispatchPreferences',
  'canSearchWeb',
  'canUseGitHub',
  'canReadProjectSessionsExternally',
  'githubRepos',
  'wakeOn',
  'skills',
  'ownSkills',
  'tools',
  'reach',
] as const

/**
 * A new revision from the Host under a form being edited: the person's edits stay, laid over the new definition. A field
 * both the person and the Host changed, to different values, is a conflict; the form then keeps the person's value,
 * says it was changed elsewhere and does not save until the person loads the latest. An untouched form simply takes the new definition.
 */
export function rebaseDraft(
  previous: AgentDraft,
  next: AgentDraft,
  draft: AgentDraft,
): { draft: AgentDraft; conflicts: Array<keyof AgentDraft> } {
  const result: Record<string, unknown> = { ...next }
  const conflicts: Array<keyof AgentDraft> = []
  for (const field of DRAFT_FIELDS) {
    if (sameField(field, draft, previous)) continue
    if (!sameField(field, previous, next) && !sameField(field, draft, next)) conflicts.push(field)
    result[field] = draft[field]
  }
  for (const field of DRAFT_FIELDS) if (result[field] === undefined) delete result[field]
  return { draft: result as unknown as AgentDraft, conflicts }
}

/**
 * Whether 保存 waits: a field changed both here and elsewhere stays shown so the person can copy it, but saving it would
 * write over the other edit, so 保存 waits for 载入最新.
 */
export const saveWaits = (conflicts: ReadonlyArray<keyof AgentDraft>) => conflicts.length > 0

/** What became of a write: the Host refused it, it changed under us, or nobody knows yet (retry the same request). */
export type WriteOutcome =
  | { kind: 'conflict'; message: string }
  | { kind: 'unknown'; message: string }
  | { kind: 'refused'; message: string; code?: string }

export function writeOutcome(error: unknown): WriteOutcome {
  if (
    error instanceof ApiError
    && (error.code === 'agent-changed'
      || error.code === 'agent-memory-deleted'
      || error.code === 'automation-changed'
      || error.code === 'plugin-reply-changed'
      || error.code === 'plugin-reply-expired')
  )
    return { kind: 'conflict', message: error.message }
  if (error instanceof ApiError && error.code === 'agent-write-unknown') return { kind: 'unknown', message: error.message }
  if (isUncertain(error))
    return {
      kind: 'unknown',
      message: error instanceof ApiTimeoutError || error instanceof ApiError ? error.message : COPY.interrupted,
    }
  if (error instanceof ApiError) return { kind: 'refused', message: error.message, code: error.code }
  if (error instanceof ClientError) return { kind: 'refused', message: error.message }
  return { kind: 'refused', message: COPY.refused }
}

/**
 * A refused start that says the list this device holds is behind: the chat exists or is starting elsewhere, or the
 * Agent was deleted, so the list is read again and the person picks from what the Host now has.
 */
export const refusalChangesList = (code: string | undefined) =>
  code === 'agent-chat-exists' || code === 'agent-chat-starting' || code === 'agent-not-found' || code === 'agent-deleted'

/** A read that a smaller data scope cannot make, as opposed to one that failed. */
export const lockedRead = (error: unknown) => error instanceof ApiError && error.code === 'agent-scope-required'

/** The mode a delegation asks for: the Agent's own, where the chosen Harness has it. */
export function delegationMode(harness: Pick<HarnessInfo, 'modes'> | undefined, mode: TaskMode): TaskMode {
  return !harness || harness.modes.includes(mode) ? mode : (harness.modes[0] ?? mode)
}

/**
 * The delegation's picks start from the Agent's defaults. Without a default project the folder is the Host's start
 * ('default'), sent as picked: it also stands for 起始文件夹 chosen over the Agent's project for one session.
 */
export function delegationChoice(agent: Pick<CustomAgentSummary, 'mode' | 'harnessId' | 'defaultProjectId' | 'model'>): ComposerChoice {
  return {
    mode: agent.mode,
    harnessId: agent.harnessId,
    workspaceId: agent.defaultProjectId ?? 'default',
    ...(agent.model ? { model: agent.model } : {}),
  }
}

/** 委托's start request: the Agent, the picks, and the worktree start point as picked (only for a project that has one). */
export function delegationSubmission(input: {
  agent: Pick<CustomAgentSummary, 'id' | 'mode'>
  harness: Pick<HarnessInfo, 'id' | 'modes' | 'capabilities'>
  choice: ComposerChoice
  prompt: string
  worktree: WorktreeStart | undefined
  inProject: boolean
}): Omit<PendingSubmission, 'requestId'> & { customAgentId: string } {
  const { agent, harness, choice, worktree } = input
  return {
    customAgentId: agent.id,
    prompt: input.prompt,
    mode: delegationMode(harness, agent.mode),
    harnessId: harness.id,
    ...(choice.workspaceId ? { workspaceId: choice.workspaceId } : {}),
    ...(usesHostModels(harness) && choice.model ? { model: { providerId: choice.model.providerId, model: choice.model.model } } : {}),
    ...(worktree && input.inProject ? { worktree } : {}),
  }
}

/** Code tasks handed off by this Agent's sessions, newest first, excluding withdrawn or closed ones. */
export function agentDelegatedHandoffs(
  snapshot: Pick<AppSnapshot, 'tasks' | 'handoffs'>,
  owner: string,
): Array<{ handoff: HandoffSummary; target: TaskSummary | undefined }> {
  return (
    agentIndex(snapshot)
      .receipts.get(owner)
      ?.toSorted((a, b) => b.handoff.updatedAt.localeCompare(a.handoff.updatedAt) || b.handoff.id.localeCompare(a.handoff.id)) ?? []
  )
}

const DELIVERY_COPY = defineCopy(
  {
    waiting: '正在交给 Agent',
    carry: '等你下次发消息时带给 Agent',
    sent: 'Agent 已收到',
    dropped: '没有交给 Agent',
    reasons: {
      stale: '对话忙了一天还没空出来',
      'hourly-limit': '这个对话一小时内收到的结果已到上限',
      unattended: '你不在时 Agent 不能自己开始这一轮',
      refused: '对话没有接下这一轮',
      gone: 'Agent 或它的对话已不在',
    },
    handNow: '发消息交给 Agent',
    handNowHint: '以你的名义给 Agent 发一条消息，交回的结果随它一起带过去',
    handNowSent: '已发给 Agent。结果送到后，这一行会写「Agent 已收到」',
    handNowUnknown: '不确定这条消息有没有发出去，可以再按一次，不会重复发送',
    handInChat: '起草交回消息',
    handNowDraft: '看看刚交回的代码会话结果。',
  },
  {
    waiting: 'Passing to the Agent',
    carry: 'Goes to the Agent with your next message',
    sent: 'The Agent has it',
    dropped: 'Not passed to the Agent',
    reasons: {
      stale: 'The chat stayed busy for a day',
      'hourly-limit': 'This chat took its share of results this hour',
      unattended: 'The Agent cannot start this turn while you are away',
      refused: 'The chat did not take the turn',
      gone: 'The Agent or its chat is gone',
    },
    handNow: 'Send message with result',
    handNowHint: 'Sends the Agent a message from you; the returned result goes with it',
    handNowSent: 'Sent to the Agent. This row reads “The Agent has it” once the result is there',
    handNowUnknown: 'This message may not have been sent. Press again; it will not be sent twice',
    handInChat: 'Draft handoff message',
    handNowDraft: 'Take a look at the code task result that just came back.',
  },
)
export { DELIVERY_COPY as AGENT_DELIVERY_COPY }

/**
 * Whether the Agent that dispatched a Code session has its returned result, in words: a returned handoff the Host hands
 * on as a turn of its own, or with the person's next message when no turn may run for it. Undefined before the result is
 * back, and for a handoff no Agent dispatched.
 */
export function agentDeliveryWords(
  handoff: Pick<HandoffSummary, 'status' | 'agentDelivery'>,
): { word: string; tone: 'running' | 'warn' | 'done' | 'failed'; reason?: string; carry: boolean } | undefined {
  const delivery = handoff.status === 'returned' ? handoff.agentDelivery : undefined
  if (!delivery) return undefined
  const reason = delivery.reason ? DELIVERY_COPY.reasons[delivery.reason] : undefined
  switch (delivery.state) {
    case 'waiting':
      return { word: DELIVERY_COPY.waiting, tone: 'running', carry: false }
    case 'carry':
      return { word: DELIVERY_COPY.carry, tone: 'warn', ...(reason ? { reason } : {}), carry: true }
    case 'sent':
    case 'carried':
      return { word: DELIVERY_COPY.sent, tone: 'done', carry: false }
    case 'dropped':
      return { word: DELIVERY_COPY.dropped, tone: 'failed', ...(reason ? { reason } : {}), carry: false }
  }
}

/** Reuse the schedule's local weekday names. The two UI locales need no Intl setup on the first chat list render. */
export function agentWeekday(date: Date): string {
  return COPY.days[date.getDay()].slice(0, 3)
}

export function agentCalendar(now: number): string {
  const date = new Date(now)
  return COPY.calendar(date, agentWeekday(date))
}

/** 定时任务's schedule in words: 每天 09:00, 工作日 09:00, 每周一 09:00. */
export function scheduleWords(schedule: AutomationSummary['schedule']): string {
  if (schedule.kind === 'interval') return COPY.interval(schedule.hours, schedule.time)
  if (schedule.kind === 'daily') return COPY.daily(schedule.time)
  if (schedule.kind === 'weekdays') return COPY.weekdays(schedule.time)
  return COPY.weekly(COPY.days[schedule.day] ?? '', schedule.time)
}

/** A run's state in the words the session list uses. */
export const RUN_WORDS = defineCopy(
  {
    running: '运行中',
    waiting: '等你处理',
    completed: '完成',
    failed: '失败',
    cancelled: '已取消',
    interrupted: '已中断',
    unknown: '结果未知',
    missed: '错过',
    skipped: '跳过',
  } satisfies Record<NonNullable<AutomationSummary['lastRun']>['state'], string>,
  {
    running: 'Running',
    waiting: 'Needs you',
    completed: 'Complete',
    failed: 'Failed',
    cancelled: 'Cancelled',
    interrupted: 'Interrupted',
    unknown: 'Outcome unknown',
    missed: 'Missed',
    skipped: 'Skipped',
  },
)
