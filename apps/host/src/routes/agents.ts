import { z } from 'zod'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import type {
  AgentComputer,
  AgentExportPreview,
  AgentFileSchedule,
  AgentHome,
  AgentImportPreview,
  AgentImportResult,
  AgentMention,
  AgentReachDecided,
  AgentReachRequests,
  ChangedFile,
  CustomAgent,
  CustomAgentDetail,
  CustomAgentList,
  GeneralAgentDetail,
  Handoff,
  HostFeatures,
  MemoryProposalList,
  PersonDispatchCard,
  ScheduleResultList,
  TaskDetail,
  TaskSummary,
} from '@latch-code/protocol'
import { AGENT_AVATAR_IMAGE, AGENT_FILE_BYTES, GENERAL_AGENT_ID, isNativeListener } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { parseAgentFile, type AgentActor, type AgentMutation, type CustomAgents, type PrepareAgentSwitch } from '../custom-agents.ts'
import type { ServerResponse } from 'node:http'
import type { AgentBatches } from '../agent-batches.ts'
import type { AgentMentions } from '../agent-mentions.ts'
import type { AgentFolders } from '../agent-folders.ts'
import type { AgentPlans } from '../agent-plans.ts'
import type { Automations } from '../automations.ts'
import type { PluginTriggers } from '../plugin-triggers.ts'
import type { HostComputer } from '../computer.ts'
import { activityPage, libraryPage, sessionOwner } from '../agent-activity.ts'
import { AvatarImages } from '../avatar-image.ts'
import { json, jsonBody } from '../http-util.ts'
import { CONFIG_BODY_LIMIT, type Caller, type DeviceCaller, type RouteContext, type RouteModule } from './registry.ts'

export interface AgentRouteDeps {
  agents: CustomAgents
  prepareSwitch(caller: DeviceCaller): PrepareAgentSwitch
  bindHarness(req: Parameters<NonNullable<RouteModule['route']>>[0]['req'], caller: DeviceCaller, id: string): Promise<void>
  migrateChats(caller: DeviceCaller): Promise<void>
  mentions: () => AgentMentions
  batches: () => AgentBatches
  /** 派活 by the person: the task card for one project, and the press on it. */
  dispatchCard: (caller: DeviceCaller, owner: string, projectId: unknown) => Promise<PersonDispatchCard>
  dispatch: (caller: DeviceCaller, owner: string, body: unknown, res: ServerResponse) => Promise<{ value: Handoff; created: boolean }>
  cancelBatchTask: (caller: DeviceCaller, sessionId: string, runId: string, requestId: string, res: ServerResponse) => Promise<void>
  /** After an Agent is deleted: what other stores kept for it goes too. Never rejects. */
  removed?: (agentId: string) => Promise<void>
  plans: () => AgentPlans
  automations: () => Automations
  /** The same gate a session of an agent uses: its instructions and memories are private. */
  access: (caller: Caller, write?: boolean) => AgentActor
  sessions: () => Promise<TaskSummary[]>
  plugins: () => CustomAgentList['plugins']
  /** A session's user messages and the files its turns changed, for 资料库. */
  inputs: (sessionId: string) => Promise<Pick<TaskDetail, 'messages'>>
  sessionFiles: (sessionId: string) => Promise<ChangedFile[] | undefined>
  computer: () => HostComputer
  home: (owner: string) => Promise<AgentHome>
  /** Starts the process of the Agent's one chat ahead of the next message; false when nothing was started. */
  warm?: (owner: string, caller: Caller) => Promise<boolean>
  /** The Agent's homes after it is deleted: removed for good, or exported first (desktop only). */
  folders: AgentFolders
  /** The desktop app on this computer: a device enrolled on host.sock, calling over host.sock. */
  requireDesktop: (caller: DeviceCaller) => void
  /** A body only the desktop's main process can sign, after its native picker. */
  signedBody: (req: Parameters<NonNullable<RouteModule['route']>>[0]['req'], caller: DeviceCaller) => Promise<Record<string, unknown>>
  /** The archive's name for an Agent: its own name, made safe for a file name. */
  archiveLabel: (owner: string) => string
  /** 「谁能找它」: the outside requests held for an Agent's owner; undefined until the Host has opened them. */
  reach?: () => Pick<PluginTriggers, 'heldFor' | 'decideHeld'> | undefined
}

// A definition can include both the Agent's instructions and its own Markdown skills.
const AGENT_DEFINITION_BYTES = 2 * CONFIG_BODY_LIMIT

const deletion = z.strictObject({ requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u) })
const proposalDecision = deletion.extend({ expectedKind: z.literal('memory').optional() })
/**
 * Deleting an Agent: `folder: 'delete'` with `seen` removes for good the homes the dialog showed, each only if it still
 * holds what it showed. Without it (nothing was shown, or a page from before this choice) the homes are kept, and
 * 设置 › 数据 lists them.
 */
const agentDeletion = z
  .strictObject({
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
    folder: z.literal('delete').optional(),
    /** The homes the dialog showed (`GET …/folders`), by key with their counts: only these, only if unchanged, go. */
    seen: z
      .array(
        z.strictObject({
          key: z.string().regex(/^[0-9a-f]{32}$/u),
          entries: z.number().int().nonnegative().max(1_000_000_000),
          bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        }),
      )
      .max(64)
      .optional(),
  })
  .refine(body => (body.folder === 'delete') === (body.seen !== undefined), { message: 'folder and seen go together' })
/** 导出后删除, signed by the desktop's main process after its native picker chose `parent`. */
const folderExport = z.strictObject({
  nonce: z.string(),
  via: z.literal('agent-folder'),
  agentId: z.string().regex(/^agt_[a-f0-9-]{36}$/u),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
  parent: z.string().min(1).max(4096),
})
const FOLDER_EXPORT = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36})\/folder-export$/u
const FOLDER_EXPORT_STATE = /^\/link\/api\/custom-agents\/folder-exports\/([A-Za-z0-9_-]{8,128})(\/cancel)?$/u
const AGENT = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)(?:\/memories(?:\/(mem_[a-f0-9-]{36})(\/undo|\/own)?)?)?$/u
const LEARNING = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/learning(?:\/(assess|restore))?$/u
const PROPOSALS = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/proposals(?:\/(prp_[a-f0-9-]{36})\/(save|dismiss))?$/u
/** 「谁能找它」: the outside requests an Agent holds for its owner, and the owner's decision on one of them. */
const REACH = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/reach(?:\/([a-f0-9]{64}))?$/u
const reachDecision = z
  .strictObject({
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
    decision: z.enum(['once', 'add', 'decline']),
    baseRevision: z.number().int().positive().safe().optional(),
  })
  .refine(body => body.decision !== 'add' || body.baseRevision !== undefined, { message: 'add needs baseRevision' })
/** Read-only views of an owner's own records: result cards waiting for a topic, 动态, 资料库 and 电脑. */
const VIEWS = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/(results|activity|library|computer|home|folders)$/u

/** A picture for an Agent: put in the face's place, or cleared. */
const AVATAR = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36})\/avatar-image$/u
/** The picture some Agent shows now, by the hash its avatar names: the handle a page reads it through. */
const AVATAR_IMAGE = /^\/link\/api\/custom-agents\/avatar-images\/([a-f0-9]{64})$/u
const avatarUpload = z.strictObject({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
  baseRevision: z.coerce.number().int().positive().safe(),
})
/** Opening an Agent's chat: its process may start before the person writes. */
const WARM = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/warm$/u
const MENTION_RECEIPT = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/mentions\/by-request\/([A-Za-z0-9_-]{8,128})$/u
/**
 * The refusal a paired computer hears for a delivery by reference. It may tell three apart: two are about the words it
 * sent itself, and a busy Agent is something its own list of this computer's Agents already shows. Every other failure
 * stays one code: why this Host refused is its own. Each code is written out where it is thrown, so the error-copy scan
 * can name it.
 */
function referenceRefusal(status: number, code: string | undefined): AppError {
  if (code === 'task-running' || code === 'agent-chat-starting' || code === 'agent-chat-move-pending')
    return new AppError(status, 'agent-mention-busy', '这位 Agent 正在处理另一轮，请等它停下后再发。')
  if (code === 'agent-mention-secret') return new AppError(status, 'agent-mention-secret', '这条消息含有凭据，请移除后再发送。')
  if (code === 'agent-mention-reference') return new AppError(status, 'agent-mention-reference', '提及只发送文字，请先移除会话引用。')
  if (code === 'agent-mention-expired') return new AppError(status, 'agent-mention-expired', '那台电脑未返回可用回执。')
  return new AppError(status, 'agent-mention-unavailable', '那台电脑未返回可用回执。')
}
/** A paired computer follows the turn by identity. Its answer, failures and approval details stay on this Host. */
function mentionReference(mention: AgentMention, includeReply = false, includeLive = false) {
  const { id, requestId, sourceAgentId, targetAgentId, initiator, text, status, canRetry, targetSessionId, targetMessageId, reply, live } =
    mention
  // Only expose reply body text once the turn has definitively completed; in-progress turns report status only.
  const completed = status === 'completed'
  const boundedText =
    includeReply && completed && typeof reply?.text === 'string' && reply.text.trim().length > 0
      ? reply.text.length > 12_000
        ? `${reply.text.slice(0, 11_999)}…`
        : reply.text
      : undefined
  const active = status === 'running' || status === 'waiting-approval'
  const liveText =
    includeLive && includeReply && active && typeof reply?.text === 'string' && reply.text.trim().length > 0
      ? reply.text.length > 8_000
        ? `${reply.text.slice(0, 7_999)}…`
        : reply.text
      : undefined
  const liveView =
    includeLive && active && (live?.activity || (live?.toolCount ?? 0) > 0 || liveText !== undefined)
      ? {
          ...(live?.activity ? { activity: live.activity } : {}),
          ...(live?.toolCount ? { toolCount: live.toolCount } : {}),
          ...(liveText !== undefined ? { text: liveText } : {}),
        }
      : undefined
  return {
    id,
    requestId,
    sourceAgentId,
    targetAgentId,
    initiator,
    text,
    status,
    canRetry,
    targetSessionId,
    targetMessageId,
    reply: reply
      ? {
          messageId: reply.messageId,
          ...(boundedText !== undefined ? { text: boundedText } : {}),
          ...(boundedText !== undefined && (reply.more || reply.text.length > 12_000) ? { more: true as const } : {}),
        }
      : undefined,
    ...(liveView ? { live: liveView } : {}),
  }
}
const BATCHES = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/batches(?:\/([a-f0-9-]{36}))?$/u
const DISPATCH = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/dispatch$/u
const MENTION_ITEM = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/mentions\/([a-f0-9-]{36})$/u
const MENTIONS = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36}|general)\/mentions$/u
/** A person's message to one Agent from a device, sent from no Agent's chat: a 待办 handed to another computer. */
const DELIVERIES = '/link/api/agent-deliveries'
const DELIVERY_RECEIPT = /^\/link\/api\/agent-deliveries\/by-request\/([A-Za-z0-9_-]{8,128})$/u
const DELIVERY_CANCEL = /^\/link\/api\/agent-deliveries\/by-request\/([A-Za-z0-9_-]{8,128})\/cancel$/u
const EXPORT = /^\/link\/api\/custom-agents\/(agt_[a-f0-9-]{36})\/export(\/preview)?$/u
const IMPORT = /^\/link\/api\/custom-agents\/import(\/preview)?$/u
/** Short enough that each schedule's own request, derived from it, still fits a request ID. */
const importSchema = z.strictObject({ requestId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/u), file: z.unknown() })
const previewSchema = z.strictObject({ file: z.unknown() })
/** The file, and room for the request around it. */
const IMPORT_BODY_LIMIT = AGENT_FILE_BYTES + 64 * 1024

/**
 * The 通用 patch body of a page written before 通用 became an ordinary Agent: its Harness is dropped where it only
 * repeats the Agent's own without explicit switch confirmation, and `skills: null`, which meant 「every enabled
 * skill」, is refused: an Agent names the skills it takes.
 */
function generalPatch(body: unknown, agent: CustomAgent): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body
  const { harnessId, skills, ...rest } = body as { harnessId?: unknown; skills?: unknown }
  if (skills === null) throw new AppError(400, 'agent-skills-required', '请选择这个 Agent 可以使用的技能。')
  const named = typeof harnessId === 'string' && harnessId ? harnessId : harnessId === null ? 'standard' : undefined
  return {
    ...rest,
    ...(skills !== undefined ? { skills } : {}),
    ...(named !== undefined && (named !== agent.harnessId || 'switchHarness' in body) ? { harnessId: named } : {}),
  }
}

/** 我的 Agent and 通用. `/link/api/agents` keeps meaning engine definitions. */
export function createAgentRoutes(context: RouteContext, deps: AgentRouteDeps): RouteModule {
  const { agents } = deps
  let store: Promise<AvatarImages> | undefined
  const images = () => (store ??= AvatarImages.open(context.dataDir))
  // One at a time: a picture just stored is named by its Agent before anything looks for pictures no Agent names.
  let avatarQueue: Promise<unknown> = Promise.resolve()
  const avatarTurn = <T>(work: (pictures: AvatarImages) => Promise<T>): Promise<T> => {
    const run = avatarQueue.catch(() => {}).then(async () => work(await images()))
    avatarQueue = run
    return run
  }
  /** Uploads taken in and not yet answered: each holds up to 2 MB and a turn of the decoder, so only a few wait. */
  const AVATAR_WAITING = { device: 2, all: 8 }
  const avatarUploads = new Map<string, number>()
  const sweepAvatars = () =>
    void avatarTurn(pictures => pictures.sweep(agents.avatarImages())).catch(error =>
      context.log(`不再使用的 Agent 头像没有清除：${String(error)}`),
    )
  // At start: a picture no Agent names (an upload cut short by a stop, a change made while a sweep failed) is removed,
  // and so is a file an upload left half-written.
  void avatarTurn(pictures => pictures.sweep(agents.avatarImages(), true)).catch(error =>
    context.log(`启动时没有清除不再使用的 Agent 头像：${String(error)}`),
  )
  return {
    features: () =>
      ({
        customAgents: true,
        agentLearningOverview: true,
        agentAutoMemory: true,
        agentTemplateId: true,
        agentHarnessSwitch: true,
        agentWorkComputer: true,
        agentMentions: true,
        agentBatches: true,
        agentDirectDispatch: true,
        agentMentionLookup: true,
        agentDelivery: true,
        agentDeliveryReply: true,
        agentDeliveryRoom: true,
        agentDeliveryLive: true,
        agentDeliveryCancel: true,
        agentWakes: true,
        sourceReplies: true,
        larkConversations: true,
        pluginDecisions: true,
        agentReach: true,
      }) satisfies HostFeatures,
    async route({ req, res, caller, path, method }) {
      const delivery = path === DELIVERIES || path.startsWith(DELIVERIES + '/')
      if (!delivery && path !== '/link/api/custom-agents' && !path.startsWith('/link/api/custom-agents/')) return false
      const actor = deps.access(caller, method !== 'GET')
      /** `?receipt=reference` answers only the delivery evidence, and any failure as one code a paired computer can act on. */
      const send = async (device: DeviceCaller, source: string | undefined) => {
        const body = await jsonBody(req, CONFIG_BODY_LIMIT)
        const reference = new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('receipt') === 'reference'
        const reader = reference ? deps.access(device, false) : undefined
        try {
          const mention = await deps.mentions().send(device, source, body, undefined, res)
          reader?.authorize()
          json(res, reference ? mentionReference(mention) : mention)
        } catch (cause) {
          if (!reference) throw cause
          const status = cause instanceof AppError ? cause.status : cause instanceof z.ZodError ? 400 : 500
          throw referenceRefusal(status, cause instanceof AppError ? cause.code : undefined)
        }
      }
      if (delivery) {
        context.requireDevice(caller)
        res.setHeader('cache-control', 'no-store')
        const receipt = method === 'GET' && DELIVERY_RECEIPT.exec(path)
        const cancel = method === 'POST' && DELIVERY_CANCEL.exec(path)
        if (receipt) {
          const search = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
          const includeReply = search.get('includeReply') === '1'
          const includeLive = search.get('includeLive') === '1'
          json(res, mentionReference(await deps.mentions().deliveryByRequest(caller, receipt[1]!), includeReply, includeLive))
        } else if (cancel) {
          json(res, mentionReference(await deps.mentions().cancelDeliveryByRequest(caller, cancel[1]!, res)))
        } else if (path === DELIVERIES && method === 'POST') await send(caller, undefined)
        else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      const receipt = method === 'GET' && MENTION_RECEIPT.exec(path)
      if (receipt) {
        context.requireDevice(caller)
        res.setHeader('cache-control', 'no-store')
        json(res, mentionReference(await deps.mentions().byRequest(caller, receipt[1]!, receipt[2]!)))
        return true
      }
      const batch = BATCHES.exec(path)
      if (batch) {
        context.requireDevice(caller)
        res.setHeader('cache-control', 'no-store')
        const owner = batch[1]!
        if (method === 'GET' && !batch[2]) {
          deps.agents.record(owner)
          const slot = deps.agents.chats()[owner]
          json(res, { batches: slot?.state === 'ready' ? await deps.batches().list(caller, owner, slot.sessionId) : [] })
        } else if (method === 'POST' && batch[2]) {
          const input = await jsonBody(req, CONFIG_BODY_LIMIT)
          json(
            res,
            await deps
              .batches()
              .control(
                caller,
                owner,
                batch[2],
                input,
                (target, runId, requestId) => deps.cancelBatchTask(caller, target, runId, requestId, res),
                res,
              ),
          )
        } else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      const dispatch = DISPATCH.exec(path)
      if (dispatch) {
        context.requireDevice(caller)
        res.setHeader('cache-control', 'no-store')
        if (method === 'GET') {
          const project = new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('projectId')
          json(res, await deps.dispatchCard(caller, dispatch[1]!, project))
        } else if (method === 'POST') {
          const body = await jsonBody(req, CONFIG_BODY_LIMIT)
          actor.authorize()
          const { value, created } = await deps.dispatch(caller, dispatch[1]!, body, res)
          json(res, value, created ? 201 : 200)
        } else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      const singleMention = method === 'GET' && MENTION_ITEM.exec(path)
      if (singleMention) {
        context.requireDevice(caller)
        res.setHeader('cache-control', 'no-store')
        json(res, { mention: await deps.mentions().get(caller, singleMention[1]!, singleMention[2]!) })
        return true
      }
      const mentions = MENTIONS.exec(path)
      if (mentions) {
        context.requireDevice(caller)
        res.setHeader('cache-control', 'no-store')
        if (method === 'GET') {
          const search = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
          const before = search.get('before')
          const page =
            search.has('limit') || before !== null
              ? {
                  limit: z.coerce
                    .number()
                    .int()
                    .positive()
                    .max(200)
                    .parse(search.get('limit') ?? 50),
                  ...(before !== null ? { before: z.string().uuid().parse(before) } : {}),
                }
              : undefined
          json(res, await deps.mentions().readPage(caller, mentions[1]!, page))
        } else if (method === 'POST') await send(caller, mentions[1]!)
        else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      const checkWorkComputer = (body: unknown) => {
        if (!body || typeof body !== 'object' || !('workComputer' in body)) return
        context.requireLocal(caller)
        const target = body.workComputer
        if (target && typeof target === 'object' && 'hostId' in target && target.hostId === context.hostId)
          throw new AppError(400, 'agent-work-computer-local', '请选择其他电脑，或清除绑定的其他电脑，改用这台电脑。')
      }
      const reply = <T>(result: AgentMutation<T>, code = 200) => {
        actor.authorize()
        if (!result.audited) res.setHeader('x-latch-audit', 'failed')
        context.refresh()
        json(res, result.value, code)
      }
      /** A change to what an agent's sessions and automations receive. */
      const edit = async <T>(owner: string, save: (pauseForMove: () => Promise<void>) => Promise<AgentMutation<T>>, code = 200) =>
        reply(await deps.automations().edit(owner, actor, save, () => agents.definitionHash(owner)), code)
      /** As `edit`, without the answer: the caller answers once the pictures on disk match. */
      const saveAvatar = <T>(owner: string, save: () => Promise<AgentMutation<T>>) =>
        deps.automations().edit(owner, actor, save, () => agents.definitionHash(owner))
      if (method === 'GET') await agents.recover().catch(() => {})
      if (path === '/link/api/custom-agents') {
        if (method === 'GET') {
          const tasks = await deps.sessions()
          actor.authorize()
          const general = agents.general()
          const generalList = general && { ...general }
          if (generalList) delete generalList.ownSkills
          const list: CustomAgentList = {
            // Apart from the list and from its cap, so older pages keep reading it where it exists.
            ...(generalList
              ? { general: { ...generalList, id: GENERAL_AGENT_ID, memoryCount: agents.memories(GENERAL_AGENT_ID).length } }
              : {}),
            userProfile: agents.userProfileSummary(),
            agents: deps.plans().summaries(agents.list(), tasks),
            plugins: deps.plugins(),
          }
          json(res, list)
          return true
        }
        if (method === 'POST') {
          const body = await jsonBody(req, AGENT_DEFINITION_BYTES)
          checkWorkComputer(body)
          // An app's connection carries the certificate it paired with; no page can open one (`checkRequest`, `native.ts`).
          const nativeApp = isNativeListener(caller.connection.listener)
          reply(await agents.create(body as Parameters<CustomAgents['create']>[0], actor, { nativeApp }), 201)
          return true
        }
        throw new AppError(404, 'not-found', '接口不存在。')
      }
      if (path === '/link/api/custom-agents/learning-overview') {
        res.setHeader('cache-control', 'no-store')
        if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
        actor.authorize()
        const overview = agents.learningOverview()
        actor.authorize()
        json(res, overview)
        return true
      }
      if (path === '/link/api/custom-agents/user-profile') {
        res.setHeader('cache-control', 'no-store')
        if (method === 'GET') {
          const profile = agents.userProfile()
          actor.authorize()
          json(res, profile)
          return true
        }
        if (method === 'PUT') {
          const body = (await jsonBody(req, CONFIG_BODY_LIMIT)) as Parameters<CustomAgents['putUserProfile']>[0]
          reply(await agents.putUserProfile(body, actor))
          return true
        }
        throw new AppError(404, 'not-found', '接口不存在。')
      }
      const picture = AVATAR_IMAGE.exec(path)
      if (picture) {
        if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
        const hash = picture[1]!
        // Only what an Agent shows now, and only to a device that may read Agents (the access above).
        if (!agents.avatarImages().has(hash)) throw new AppError(404, 'agent-avatar-missing', '找不到这张头像。')
        const tag = `"${hash.slice(0, 32)}"`
        const bytes = await (await images()).read(hash)
        actor.authorize()
        if (req.headers['if-none-match'] === tag) {
          res.writeHead(304, { etag: tag, 'cache-control': 'private, no-store' })
          res.end()
          return true
        }
        // Always the Host's own PNG, said as such; never guessed from the bytes, never run as a page.
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': bytes.length,
          'content-disposition': 'inline; filename="avatar.png"',
          'x-content-type-options': 'nosniff',
          'content-security-policy': "sandbox; default-src 'none'",
          'cross-origin-resource-policy': 'same-origin',
          'cache-control': 'private, no-store',
          etag: tag,
        })
        res.end(bytes)
        return true
      }
      const avatar = AVATAR.exec(path)
      if (avatar) {
        const id = avatar[1]!
        if (method === 'PUT') {
          const query = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
          const request = avatarUpload.parse({ requestId: query.get('requestId'), baseRevision: query.get('baseRevision') })
          // The declared type only says these are bytes; what they are is read from the bytes themselves.
          if (!req.headers['content-type']?.startsWith('application/octet-stream'))
            throw new AppError(415, 'content-type', '请用二进制内容上传图片。')
          // Refused before a byte is read: past a few waiting uploads, from one device or in all, the Host says it is busy.
          const device = actor.actor.deviceId
          const waiting = avatarUploads.get(device) ?? 0
          const total = [...avatarUploads.values()].reduce((sum, count) => sum + count, 0)
          if (waiting >= AVATAR_WAITING.device || total >= AVATAR_WAITING.all)
            throw new AppError(429, 'agent-avatar-busy', '正在处理别的图片，请稍后再试。')
          avatarUploads.set(device, waiting + 1)
          try {
            const chunks: Buffer[] = []
            let size = 0
            for await (const chunk of req) {
              const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
              size += buffer.length
              if (size > AGENT_AVATAR_IMAGE.bytes)
                throw new AppError(413, 'agent-avatar-too-large', `图片太大，最多 ${AGENT_AVATAR_IMAGE.bytes / 1024 / 1024} MB。`, {
                  limit: 'bytes',
                })
              chunks.push(buffer)
            }
            agents.get(id)
            actor.authorize()
            // Stored, named by the Agent, and the picture it replaced removed, before the answer says it is saved.
            const saved = await avatarTurn(async pictures => {
              try {
                const image = await pictures.put(Buffer.concat(chunks))
                actor.authorize()
                return await saveAvatar(id, () => agents.setAvatarImage(id, { ...request, image }, actor))
              } finally {
                await pictures.sweep(agents.avatarImages()).catch(() => {})
              }
            })
            reply(saved)
          } finally {
            const left = (avatarUploads.get(device) ?? 1) - 1
            if (left > 0) avatarUploads.set(device, left)
            else avatarUploads.delete(device)
          }
        } else if (method === 'DELETE') {
          const body = (await jsonBody(req, CONFIG_BODY_LIMIT)) as Parameters<CustomAgents['clearAvatarImage']>[1]
          const cleared = await avatarTurn(async pictures => {
            try {
              return await saveAvatar(id, () => agents.clearAvatarImage(id, body, actor))
            } finally {
              await pictures.sweep(agents.avatarImages()).catch(() => {})
            }
          })
          reply(cleared)
        } else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      const exported = EXPORT.exec(path)
      if (exported) {
        if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
        const id = exported[1]!
        // Schedules as definitions: what and when. Their runs, grants, model and project stay here.
        const schedules: AgentFileSchedule[] = deps
          .automations()
          .list()
          .filter(item => item.customAgentId === id)
          .map(({ name, prompt, schedule, notify, quietWhenIdle }) => ({
            name,
            prompt,
            schedule,
            notify,
            ...(quietWhenIdle !== undefined ? { quietWhenIdle } : {}),
          }))
        if (exported[2]) {
          // What the file would hold and leave out: read, nothing handed over yet.
          const preview: AgentExportPreview = agents.exportPreview(id, schedules)
          actor.authorize()
          res.setHeader('cache-control', 'no-store')
          json(res, preview)
          return true
        }
        const { file, body } = agents.exportFile(id, schedules)
        // Recorded before anything is handed over; without a record nothing is.
        await agents.noteExport(id, file, actor)
        // A fixed name: the Agent's own never goes into a header.
        res.setHeader('content-disposition', 'attachment; filename="agent.latch-agent.json"')
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('x-content-type-options', 'nosniff')
        res.setHeader('cache-control', 'no-store')
        res.end(body)
        return true
      }
      const imported = IMPORT.exec(path)
      if (imported) {
        if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
        // The phone app reads and exports by its scope; it has no import yet. Any browser with the scope may import.
        if (isNativeListener(caller.connection.listener))
          throw new AppError(403, 'agent-import-device', '手机 App 里还不能导入，请在浏览器页面里导入。')
        const body = await jsonBody(req, IMPORT_BODY_LIMIT)
        const plan = deps.plans()
        if (imported[1]) {
          const file = parseAgentFile(previewSchema.parse(body).file)
          const { canSchedule, ...harness } = plan.harnessFor(file.agent.harnessId)
          actor.authorize()
          const preview: AgentImportPreview = {
            file,
            harness,
            canSchedule,
            nameTaken: agents.list().some(agent => agent.name === file.agent.name),
          }
          json(res, preview)
          return true
        }
        const request = importSchema.parse(body)
        const file = parseAgentFile(request.file)
        const harness = plan.harnessFor(file.agent.harnessId)
        // The Harness is fixed once the Agent exists, so one that is not here and ready creates nothing.
        if (!harness.ready)
          throw new AppError(409, 'agent-import-harness', '这台电脑上没有可用的这个 Harness，没有导入。', { harnessId: harness.id })
        const schedules = harness.canSchedule ? file.schedules : []
        const created = await agents.importAgent({ requestId: request.requestId, file, schedules: schedules.length }, actor)
        // Each schedule under a request derived from this one, switched off: a retry of the import creates none twice.
        let made = 0
        for (const [index, schedule] of schedules.entries()) {
          try {
            await deps
              .automations()
              .create({ ...schedule, customAgentId: created.value.id, enabled: false, requestId: `${request.requestId}-s${index}` }, actor)
            made++
          } catch (error) {
            // A full schedule list leaves this one out and says so in the count; anything else is the request's failure.
            if (!(error instanceof AppError) || error.code !== 'automation-limit') throw error
          }
        }
        const result: AgentImportResult = { agent: created.value, memories: file.memories.length, schedules: made }
        reply({ value: result, audited: created.audited }, 201)
        return true
      }
      const warm = WARM.exec(path)
      if (warm) {
        if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
        const owner = warm[1]!
        // Only an owner that exists, and only a device that may run Agents (the write access above: run and scope all).
        agents.memories(owner)
        actor.authorize()
        const started = (await deps.warm?.(owner, caller)) ?? false
        actor.authorize()
        json(res, { started })
        return true
      }
      const view = VIEWS.exec(path)
      if (view) {
        if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
        const owner = view[1]!,
          which = view[2]!
        // Each answers only for an owner that exists, and only to a device that may read Agents (the access above).
        agents.memories(owner)
        if (which === 'folders') {
          // What deleting it would find, counted by the helper: one process per home, so counted like a settings write.
          if (owner === GENERAL_AGENT_ID) throw new AppError(404, 'not-found', '接口不存在。')
          context.requireDevice(caller)
          context.limits.classC.take(caller.device.id)
          const folders = await deps.folders.view(owner)
          actor.authorize()
          json(res, folders)
          return true
        }
        if (which === 'home') {
          const hint = await deps.home(owner)
          actor.authorize()
          json(res, hint)
          return true
        }
        const params = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
        const automations = deps.automations()
        if (which === 'results') {
          const list: ScheduleResultList = { results: automations.resultsOf(owner, null) }
          actor.authorize()
          json(res, list)
          return true
        }
        if (which === 'computer') {
          const computer = deps.computer()
          const view: AgentComputer = {
            computer: computer.view(),
            missed: automations.missedOf(owner).map(item => ({ ...item, cause: computer.cause(item.at) })),
          }
          actor.authorize()
          json(res, view)
          return true
        }
        // Its own sessions, by the owner each one ran for: a schedule moved to another Agent leaves its runs behind. A run
        // of 通用's schedule names no Agent and is no conversation with it, so it is 通用's while its schedule is.
        const general = new Set(owner === GENERAL_AGENT_ID ? automations.runsOf(owner).map(row => row.automation.id) : [])
        const sessions = (await deps.sessions()).filter(task => {
          const own = sessionOwner(task)
          return own === owner || (own === undefined && task.automationId !== undefined && general.has(task.automationId))
        })
        const page =
          which === 'activity'
            ? activityPage({
                sessions,
                automations: automations.runsOf(owner),
                results: automations.results().filter(item => item.owner === owner),
                memories: agents.memories(owner),
                changes: agents.memoryChanges(owner),
                proposals: agents.proposals(owner),
                recalls: agents.recalls(owner),
                before: params.get('before'),
              })
            : await libraryPage({
                sessions,
                inputs: id => deps.inputs(id),
                files: id => deps.sessionFiles(id),
                before: params.get('before'),
              })
        actor.authorize()
        json(res, page)
        return true
      }
      const reach = REACH.exec(path)
      if (reach) {
        const owner = reach[1]!,
          heldId = reach[2]
        res.setHeader('cache-control', 'no-store')
        const held = deps.reach?.()
        if (!held) throw new AppError(503, 'host-starting', 'Latch 正在启动。')
        if (method === 'GET' && !heldId) {
          agents.record(owner)
          const list: AgentReachRequests = held.heldFor(owner)
          actor.authorize()
          json(res, list)
        } else if (method === 'POST' && heldId) {
          // The same gate as changing the Agent or sending it a message: `run` and its private data, rechecked at each step.
          const { requestId, decision, baseRevision } = reachDecision.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
          let added: AgentMutation<CustomAgent> | undefined
          const result = await held
            .decideHeld(owner, heldId, decision, {
              authorize: () => actor.authorize(),
              // Declining only takes away, so it goes through when the record cannot be written.
              audit: detail =>
                context
                  .audited(
                    { action: 'agent.reach.decided', actor: actor.actor, target: owner, detail },
                    decision === 'decline' ? res : undefined,
                  )
                  .then(() => {}),
              add: async person => {
                added = await agents.addReachPerson(owner, { requestId, baseRevision: baseRevision!, person }, actor)
              },
            })
            .catch((error: unknown) => {
              // The person is on the list even when the start was refused: clients see the Agent's new revision.
              if (added) context.refresh()
              throw error
            })
          actor.authorize()
          if (added && !added.audited) res.setHeader('x-latch-audit', 'failed')
          context.refresh()
          const decided: AgentReachDecided = { ...result, ...(added ? { agent: added.value } : {}) }
          json(res, decided)
        } else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      const learning = LEARNING.exec(path)
      if (learning) {
        const owner = learning[1]!
        const action = learning[2]
        const reader = deps.access(caller)
        res.setHeader('cache-control', 'no-store')
        if (method === 'POST' && action === 'restore') {
          const body = await jsonBody(req, CONFIG_BODY_LIMIT)
          await edit(owner, () => agents.restoreSkillVersion(owner, body, actor))
          return true
        }
        if (action === 'assess' && method === 'POST') {
          const body = await jsonBody(req, CONFIG_BODY_LIMIT)
          reply(
            await agents.assessSkillUse(owner, body, actor, async use => {
              reader.authorize()
              const source = (await deps.sessions()).find(t => t.id === use.sessionId)
              if (!source || sessionOwner(source) !== owner || source.automationId || source.roomOf || source.forkOf || source.imported)
                throw new AppError(409, 'agent-changed', '找不到原会话，请刷新后再评价。')
              const rows = await deps.inputs(source.id)
              reader.authorize()
              if (
                !rows.messages.some(
                  m =>
                    m.id === use.messageId
                    && m.turnId === use.runId
                    && m.role === 'user'
                    && !m.steered
                    && m.personalChatInput === 'direct'
                    && m.turn?.endedAt,
                )
              )
                throw new AppError(409, 'agent-changed', '原回合尚未结束或已不可用，请刷新后再评价。')
            }),
          )
          return true
        }
        if (method !== 'GET' || action) throw new AppError(404, 'not-found', '接口不存在。')
        const search = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
        if (search.size) {
          const session = search.get('session')
          if (search.size !== 1 || !session) throw new AppError(400, 'invalid-request', '请指定一个对话。')
          const uses = agents.sessionSkillUses(owner, session)
          reader.authorize()
          json(res, { uses })
          return true
        }
        const history = agents.learning(owner)
        const uses = history.histories.flatMap(row => row.uses)
        // Resolve original inputs once per source session. No prompts are duplicated in the journal.
        const grouped = new Map<string, typeof uses>()
        for (const use of uses) {
          const group = grouped.get(use.sessionId)
          if (group) group.push(use)
          else grouped.set(use.sessionId, [use])
        }
        for (const source of grouped.size ? await deps.sessions() : []) {
          const sessionUses = grouped.get(source.id)
          if (!sessionUses || sessionOwner(source) !== owner || source.automationId || source.roomOf || source.forkOf || source.imported)
            continue
          reader.authorize()
          const input = await deps.inputs(source.id).catch(() => undefined)
          if (!input) continue
          const messages = new Map(
            input.messages.filter(m => m.role === 'user' && m.personalChatInput === 'direct' && !m.steered).map(m => [m.id, m]),
          )
          for (const item of sessionUses) {
            const msg = messages.get(item.messageId)
            if (!msg || msg.turnId !== item.runId) continue
            item.settled = Boolean(msg.turn?.endedAt)
            item.task = redactKnownSecrets(msg.text.slice(msg.accountSeed?.prefixLength ?? 0))
              .trim()
              .slice(0, 120)
          }
        }
        reader.authorize()
        json(res, history)
        return true
      }
      const proposal = PROPOSALS.exec(path)
      if (proposal) {
        const owner = proposal[1]!,
          proposalId = proposal[2],
          verb = proposal[3]
        if (method === 'GET' && !proposalId) {
          const list: MemoryProposalList = { proposals: agents.proposals(owner) }
          actor.authorize()
          json(res, list)
        } else if (method === 'POST' && proposalId && verb === 'save') {
          const { requestId, expectedKind } = proposalDecision.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
          await edit(owner, () => agents.saveProposal(owner, proposalId, requestId, actor, expectedKind))
        } else if (method === 'POST' && proposalId && verb === 'dismiss') {
          const { requestId, expectedKind } = proposalDecision.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
          reply(await agents.dismissProposal(owner, proposalId, requestId, actor, expectedKind))
        } else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      const exporting = FOLDER_EXPORT.exec(path)
      if (exporting && method === 'POST') {
        const owner = exporting[1]!
        context.requireDevice(caller)
        deps.requireDesktop(caller)
        const input = folderExport.parse(await deps.signedBody(req, caller))
        if (input.agentId !== owner) throw new AppError(400, 'invalid-request', '请求与 Agent 不一致。')
        actor.authorize()
        agents.get(owner)
        // The deletion that follows the export would be refused now: say so before anything is written.
        if (agents.chats()[owner]?.state === 'starting')
          throw new AppError(409, 'agent-chat-starting', '这个 Agent 的对话还在确认是否开始。')
        const state = await deps.folders.startExport({
          deviceId: caller.device.id,
          requestId: input.requestId,
          target: { owner },
          label: deps.archiveLabel(owner),
          parent: input.parent,
          audit: event => context.audited({ ...event, actor: actor.actor, target: owner }).then(() => {}),
          recheck: () => actor.authorize(),
          // Every archive is verified: the Agent goes as any deletion does, under this request's ID.
          then: async () => {
            const removal = await deps.automations().edit(
              owner,
              actor,
              async () => {
                const removed = await agents.remove(owner, input.requestId, actor)
                sweepAvatars()
                await deps.removed?.(owner)
                return removed
              },
              () => agents.definitionHash(owner),
            )
            if (!removal.audited) context.log('删除 Agent 的审计记录没有写入')
            context.refresh()
          },
          gone: () => agents.find(owner) === undefined,
        })
        json(res, { export: state }, 202)
        return true
      }
      const followed = FOLDER_EXPORT_STATE.exec(path)
      if (followed && ((method === 'GET' && !followed[2]) || (method === 'POST' && followed[2]))) {
        context.requireDevice(caller)
        deps.requireDesktop(caller)
        const requestId = followed[1]!
        const state = followed[2] ? await deps.folders.cancel(caller.device.id, requestId) : deps.folders.get(caller.device.id, requestId)
        if (state.state === 'done') context.refresh()
        json(res, { export: state })
        return true
      }
      const match = AGENT.exec(path)
      if (!match) throw new AppError(404, 'not-found', '接口不存在。')
      const id = match[1]!,
        memoryId = match[2],
        undo = match[3] === '/undo',
        own = match[3] === '/own',
        memories = path.includes('/memories'),
        general = id === GENERAL_AGENT_ID
      if (memories) {
        if (method === 'GET' && !memoryId) json(res, { memories: agents.memories(id) })
        else if (own && memoryId) {
          // 设为我说的: changes what the Agent's sessions receive, like any other change to a memory.
          if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
          const body = (await jsonBody(req, CONFIG_BODY_LIMIT)) as Parameters<CustomAgents['ownMemory']>[2]
          await edit(id, () => agents.ownMemory(id, memoryId, body, actor))
        } else if (method === 'POST' && memoryId && undo) {
          const body = (await jsonBody(req, CONFIG_BODY_LIMIT)) as Parameters<CustomAgents['undoMemory']>[2]
          await edit(id, () => agents.undoMemory(id, memoryId, body, actor))
        } else if (method === 'DELETE' && memoryId && undo) {
          // 清除: a deleted memory's text goes now; nothing a session receives changes.
          const body = (await jsonBody(req, CONFIG_BODY_LIMIT)) as Parameters<CustomAgents['forgetChange']>[2]
          reply(await agents.forgetChange(id, memoryId, body, actor))
        } else if (undo) throw new AppError(404, 'not-found', '接口不存在。')
        else if (method === 'POST' && !memoryId) {
          const body = (await jsonBody(req, CONFIG_BODY_LIMIT)) as Parameters<CustomAgents['createMemory']>[1]
          await edit(id, () => agents.createMemory(id, body, actor), 201)
        } else if (method === 'PATCH' && memoryId) {
          const body = (await jsonBody(req, CONFIG_BODY_LIMIT)) as Parameters<CustomAgents['patchMemory']>[2]
          await edit(id, () => agents.patchMemory(id, memoryId, body, actor))
        } else if (method === 'DELETE' && memoryId) {
          const { requestId } = deletion.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
          await edit(id, () => agents.removeMemory(id, memoryId, requestId, actor))
        } else throw new AppError(404, 'not-found', '接口不存在。')
        return true
      }
      if (method === 'GET') {
        const tasks = await deps.sessions()
        actor.authorize()
        const agent = agents.record(id),
          { persona, instructions, skills, ownSkills, tools, createdAt, updatedAt } = agent
        const detail: CustomAgentDetail & Partial<GeneralAgentDetail> = {
          agent: {
            ...deps.plans().summary(agent, tasks),
            ...(persona ? { persona } : {}),
            instructions,
            skills,
            ...(ownSkills?.length ? { ownSkills } : {}),
            ...(tools ? { tools } : {}),
            createdAt,
            updatedAt,
          },
          // The same record where an older page reads it; its chat records no `agent`, so it has no sessions of its own there.
          ...(general ? { general: { ...agent, id: GENERAL_AGENT_ID } } : {}),
          memories: agents.memories(id),
          memoryChanges: agents.memoryChanges(id),
          sessions: tasks.filter(task => !task.roomOf && !task.reviewOf && task.agent?.customAgentId === id),
        }
        json(res, detail)
      } else if (method === 'PATCH') {
        const body = await jsonBody(req, AGENT_DEFINITION_BYTES)
        checkWorkComputer(body)
        context.requireDevice(caller)
        const patch = (general ? generalPatch(body, agents.record(GENERAL_AGENT_ID)) : body) as Parameters<CustomAgents['patch']>[1]
        if (patch?.switchHarness && agents.needsChatMigration()) await deps.migrateChats(caller)
        const save = () => edit(id, pauseForMove => agents.patch(id, patch, actor, pauseForMove, deps.prepareSwitch(caller)))
        try {
          await save()
        } catch (error) {
          // Presence can wait on a human. Release the Agent journal first, then recheck the receipt, revision and chat.
          if (!(error instanceof AppError) || error.code !== 'harness-unconfirmed' || !patch.switchHarness || !patch.harnessId) throw error
          actor.authorize()
          await deps.bindHarness(req, caller, patch.harnessId)
          await save()
        }
        // A face chosen in a picture's place leaves that picture unused.
        sweepAvatars()
      } else if (method === 'DELETE') {
        const { requestId, folder, seen } = agentDeletion.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        // A home being exported is not removed under that export: nothing happens, the Agent included.
        if (folder === 'delete') deps.folders.assertIdle(id)
        // Only this request's own deletion removes homes: a request for an Agent already gone (its homes kept by an older
        // page) never reaches them; those are 设置 › 数据's, for `admin` and `all`. A retry gets its first answer.
        const existed = agents.find(id) !== undefined
        const result = await deps.automations().edit(
          id,
          actor,
          async () => {
            const removed = await agents.remove(id, requestId, actor)
            sweepAvatars()
            await deps.removed?.(id)
            return removed
          },
          () => agents.definitionHash(id),
        )
        // The Agent is gone whatever its homes do: they are dealt with after, never on a path a client named.
        const folders =
          agents.find(id) !== undefined
            ? undefined
            : await deps.folders.afterDeletion(id, requestId, existed ? seen : undefined, event =>
                context.audited({ ...event, actor: actor.actor, target: id }).then(() => {}),
              )
        actor.authorize()
        if (!result.audited) res.setHeader('x-latch-audit', 'failed')
        context.refresh()
        json(res, { ...result.value, ...(folders ? { folder: folders } : {}) })
      } else throw new AppError(404, 'not-found', '接口不存在。')
      return true
    },
  }
}
