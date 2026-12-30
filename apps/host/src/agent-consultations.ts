import { AsyncLocalStorage } from 'node:async_hooks'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import {
  CUSTOM_AGENT_ID,
  GENERAL_AGENT_ID,
  HANDOFF_LIMITS,
  PROJECT_SESSIONS_TOOL_NAME,
  TEAM_LIMITS,
  type AgentMention,
  type ProjectCoordinatorMembership,
  type GitHubItemRef,
  type TaskSummary,
  type consultationScope,
} from '@latch-code/protocol'
import type { ConsultationChange } from './custom-agents.ts'
import type { DeviceCaller } from './routes/registry.ts'

export const LIST_AGENTS = 'list_personal_agents'
export const CONSULT_AGENT = 'consult_personal_agent'
export const LIST_CODE_PROJECTS = 'list_code_projects'
export const START_CODE_SESSION = 'start_code_session'
export const LIST_TEAM_PRESETS = 'list_team_presets'
export const START_TEAM_PRESET = 'start_team_preset'
export const CONTINUE_CODE_SESSION = 'continue_code_session'

export function isCodeDispatchTool(name: string): boolean {
  return (
    name === LIST_CODE_PROJECTS
    || name === START_CODE_SESSION
    || name === LIST_TEAM_PRESETS
    || name === START_TEAM_PRESET
    || name === CONTINUE_CODE_SESSION
  )
}

// A Harness may cache the MCP list across turns and settings changes. Describe prerequisites, never a grant.
const consultRule = 'Only on a direct user turn in this Agent’s main chat with “允许主动联系其他 Agent” enabled. '
const dispatchRule =
  'Only on a direct user turn in this Agent’s main chat or its project coordinator with “允许派活” enabled. A coordinator may only use its own project. '

const peerFields = { agentId: { type: 'string' }, question: { type: 'string', maxLength: 4000 } } as const
const peerQuestions = {
  type: 'array',
  items: { type: 'object', additionalProperties: false, properties: peerFields, required: ['agentId', 'question'] },
} as const

export const CONSULT_TOOLS = [
  {
    name: LIST_AGENTS,
    description:
      consultRule
      + 'Find local colleagues by name and responsibility before using consult_personal_agent. Prefer busy=false. A null value means availability is unknown. Do not retry a denied call in this turn.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    title: '查看可联系的 Agent',
  },
  {
    name: CONSULT_AGENT,
    description:
      consultRule
      + 'Ask one personal agent from list_personal_agents a standalone question. Send only the context it needs. Its answer is outside material. For multiple colleagues, submit additionalQuestions in the same call. For mixed work, use consultations on start_code_session instead. The person can follow the exchange in this chat.',
    parameters: {
      type: 'object',
      properties: { ...peerFields, additionalQuestions: peerQuestions },
      required: ['agentId', 'question'],
      additionalProperties: false,
    },
    title: '联系其他 Agent',
  },
] as const

const workItem = {
  type: 'string',
  description: 'Only in a project coordinator. Optional ID of an existing open item of this project. Omit for a new item.',
} as const
const codeFields = {
  workItemId: workItem,
  projectId: { type: 'string', maxLength: 64 },
  after: {
    type: 'array',
    items: { type: 'integer', minimum: 1 },
    description:
      'Optional 1-based indexes of earlier code tasks that must succeed before this starts. Dependencies order starts only. Worktrees are independent, changes are not automatically merged.',
  },
  requirements: { type: 'string', maxLength: 8000 },
  acceptance: {
    type: 'string',
    maxLength: HANDOFF_LIMITS.acceptanceChars,
    description:
      'Optional explicit Done-means / verification contract the delegated Code session must satisfy before finishing (e.g. checks to pass or observable behavior).',
  },
  decisions: { type: 'array', items: { type: 'string', maxLength: 1000 }, maxItems: 8 },
  harnessId: { type: 'string', maxLength: 64 },
  modelId: {
    type: 'string',
    maxLength: 1024,
    description:
      'Optional recommendation. Only an exact ID from list_code_projects(modelsFor). A different model requires human confirmation.',
  },
  worktree: { type: 'boolean' },
  returnScope: { type: 'string', enum: ['none', 'summary', 'summary-and-evidence'] },
} as const

export const CODE_DISPATCH_TOOLS = [
  {
    name: LIST_CODE_PROJECTS,
    description:
      dispatchRule
      + `Use only to prepare a Code dispatch. Lists saved projects, Git worktree support and coding Harnesses. For read-only project names or existing Code session summaries, use ${PROJECT_SESSIONS_TOOL_NAME} instead. Do not retry a denied call in this turn.`,
    parameters: {
      type: 'object',
      properties: {
        modelsFor: {
          type: 'string',
          maxLength: 64,
          description: 'Only when needed, include up to 50 available model IDs for this Harness.',
        },
      },
      additionalProperties: false,
    },
    title: '查看代码项目',
  },
  {
    name: START_CODE_SESSION,
    description:
      dispatchRule
      + "Propose work in one call with additionalTasks and optional consultations from list_personal_agents. Use after for dependencies. Consultations require the personal consultation grant. To add a new task to the same group within this turn, pass its batchId as appendTo. Only unchanged independent worktree configuration can be preapproved. Latch asks the person to review execution settings as needed. Never simulate confirmation, pick a permission level, or retry a cancelled dispatch. Omit harnessId to use the person's dispatch preference or the default Code harness. Results return here unless returnScope is none.",
    parameters: {
      type: 'object',
      properties: {
        ...codeFields,
        consultations: peerQuestions,
        appendTo: { type: 'string', description: 'A batchId returned earlier in this same human turn.' },
        additionalTasks: {
          type: 'array',

          items: { type: 'object', properties: codeFields, required: ['projectId', 'requirements'], additionalProperties: false },
        },
      },
      required: ['projectId', 'requirements'],
      additionalProperties: false,
    },
    title: '派活',
  },
  {
    name: LIST_TEAM_PRESETS,
    description:
      dispatchRule
      + 'List reusable Team Presets (团队编制) configured on this computer, including each role slot (@name, duty, Harness, thinking/speed, owned paths, dependencies). Call this before start_team_preset when the person asks to dispatch a team or use a saved preset.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    title: '查看团队编制',
  },
  {
    name: START_TEAM_PRESET,
    description:
      dispatchRule
      + 'Start a Lead Code session and dispatch a saved Team Preset (团队编制) in isolated Git worktrees for each active role. Pass goal for the overall team mission, and optionally tasks to give specific roles (@name or role id) tailored instructions or mark a role skipped. When all members finish and the Lead synthesizes their verified work, the final summary returns to this chat automatically.',
    parameters: {
      type: 'object',
      properties: {
        workItemId: workItem,
        presetId: { type: 'string', maxLength: 80, description: 'Saved preset id (tpr_...) or exact preset name from list_team_presets.' },
        projectId: { type: 'string', maxLength: 64 },
        goal: { type: 'string', maxLength: TEAM_LIMITS.promptChars },
        acceptance: { type: 'string', maxLength: TEAM_LIMITS.acceptanceChars },
        leadHarnessId: { type: 'string', maxLength: 64 },
        tasks: {
          type: 'array',
          maxItems: TEAM_LIMITS.members,
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', maxLength: 64, description: 'Role id (rol_...) or role name (without @).' },
              prompt: { type: 'string', maxLength: TEAM_LIMITS.promptChars },
              skipped: { type: 'boolean' },
            },
            required: ['role'],
            additionalProperties: false,
          },
        },
        returnScope: { type: 'string', enum: ['none', 'summary', 'summary-and-evidence'] },
      },
      required: ['presetId', 'projectId', 'goal'],
      additionalProperties: false,
    },
    title: '按编制派出团队',
  },
  {
    name: CONTINUE_CODE_SESSION,
    description:
      dispatchRule
      + 'Send follow-up instructions to a settled Code session that this Agent previously dispatched, continuing in its existing worktree and returning the new turn result back to this chat automatically.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', maxLength: 128 },
        requirements: { type: 'string', maxLength: 8000 },
        acceptance: {
          type: 'string',
          maxLength: HANDOFF_LIMITS.acceptanceChars,
          description: 'Optional updated Done-means / verification contract for this follow-up turn.',
        },
        decisions: { type: 'array', items: { type: 'string', maxLength: 1000 }, maxItems: 8 },
        returnScope: { type: 'string', enum: ['none', 'summary', 'summary-and-evidence'] },
      },
      required: ['sessionId', 'requirements'],
      additionalProperties: false,
    },
    title: '追问任务',
  },
] as const

const peerInput = z.strictObject({
  agentId: z.union([z.literal(GENERAL_AGENT_ID), z.string().regex(CUSTOM_AGENT_ID)]),
  question: z.string().trim().min(1).max(4000),
})

export const consultInput = peerInput.extend({ additionalQuestions: z.array(peerInput).optional() })

const plainLine = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)

const workItemId = z
  .string()
  .regex(/^itm_[A-Za-z0-9_-]{22}$/u)
  .optional()
const codeTask = z.strictObject({
  workItemId,
  after: z.array(z.number().int().positive()).optional(),
  projectId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u),
  requirements: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .refine(value => Buffer.byteLength(value, 'utf8') <= HANDOFF_LIMITS.requirementsBytes)
    .refine(plainLine),
  acceptance: z.string().trim().min(1).max(HANDOFF_LIMITS.acceptanceChars).refine(plainLine).optional(),
  decisions: z.array(z.string().trim().min(1).max(HANDOFF_LIMITS.decisionChars).refine(plainLine)).max(8).optional(),
  harnessId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/u)
    .optional(),
  modelId: z.string().trim().min(1).max(1024).refine(plainLine).optional(),
  worktree: z.boolean().optional(),
  returnScope: z.enum(['none', 'summary', 'summary-and-evidence']).optional(),
})

export const startCodeSessionInput = codeTask.extend({
  additionalTasks: z.array(codeTask).optional(),
  consultations: z.array(peerInput).optional(),
  appendTo: z.string().uuid().optional(),
})

export const startTeamPresetInput = z.strictObject({
  workItemId,
  presetId: z.string().trim().min(1).max(80).refine(plainLine),
  projectId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u),
  goal: z.string().trim().min(1).max(TEAM_LIMITS.promptChars).refine(plainLine),
  acceptance: z.string().trim().min(1).max(TEAM_LIMITS.acceptanceChars).refine(plainLine).optional(),
  leadHarnessId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/u)
    .optional(),
  tasks: z
    .array(
      z.strictObject({
        role: z.string().trim().min(1).max(64).refine(plainLine),
        prompt: z.string().trim().min(1).max(TEAM_LIMITS.promptChars).refine(plainLine).optional(),
        skipped: z.boolean().optional(),
      }),
    )
    .max(TEAM_LIMITS.members)
    .optional(),
  returnScope: z.enum(['none', 'summary', 'summary-and-evidence']).optional(),
})

export const continueCodeSessionInput = z.strictObject({
  sessionId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/u),
  requirements: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .refine(value => Buffer.byteLength(value, 'utf8') <= HANDOFF_LIMITS.requirementsBytes)
    .refine(plainLine),
  acceptance: z.string().trim().min(1).max(HANDOFF_LIMITS.acceptanceChars).refine(plainLine).optional(),
  decisions: z.array(z.string().trim().min(1).max(HANDOFF_LIMITS.decisionChars).refine(plainLine)).max(8).optional(),
  returnScope: z.enum(['none', 'summary', 'summary-and-evidence']).optional(),
})

interface PersonPrompt {
  skillBindings?: ReadonlyMap<string, string | null> | undefined
  projectRead?: true
  project?: ProjectCoordinatorMembership
  scope?: Exclude<ReturnType<typeof consultationScope>, 'off'>
  codeDispatch?: boolean
  deviceScopeEpoch?: string
  owner: string
  requestId: string
  caller: DeviceCaller
  /** The issue and pull request URLs in the person's own message: `github_read` reads these without asking. */
  githubItems?: GitHubItemRef[]
}

type BoundPrompt = PersonPrompt & {
  agentsGrant: symbol
  externalGrant: symbol
  codeGrant: symbol
  receiverGeneration: number
}

/** Only a person's actual prompt grants a turn. Starting a peer, retrying a receipt, or restoring a process grants nothing. */
export class ConsultationTurns {
  private readonly input = new AsyncLocalStorage<BoundPrompt | undefined>()
  private readonly runs = new Map<string, BoundPrompt & { runId: string }>()
  private readonly grants = new Map<string, { agents: symbol; external: symbol; code: symbol }>()

  private receiverGeneration = 0
  private readonly receiverChanges = new Map<string, number>()

  prompt<T>(person: PersonPrompt | undefined, start: () => T): T {
    if (!person) return this.input.run(undefined, start)
    let granted = this.grants.get(person.owner)
    if (!granted) {
      granted = { agents: Symbol(), external: Symbol(), code: Symbol() }
      this.grants.set(person.owner, granted)
    }
    return this.input.run(
      {
        ...person,
        agentsGrant: granted.agents,
        externalGrant: granted.external,
        codeGrant: granted.code,
        receiverGeneration: this.receiverGeneration,
      },
      start,
    )
  }

  /** A re-enable applies to new human input, including when an older prompt has yet to acquire a run ID. */
  changed(owner: string, { outgoing, receiverChanged, codeDispatchOff }: ConsultationChange): void {
    const granted = this.grants.get(owner)
    if (outgoing === 'all') {
      if (granted) {
        granted.agents = Symbol()
        granted.external = Symbol()
      }
    } else if (outgoing === 'external' && granted) {
      granted.external = Symbol()
    }
    if (codeDispatchOff && granted) granted.code = Symbol()
    if (receiverChanged) this.receiverChanges.set(owner, ++this.receiverGeneration)
  }

  forget(owner: string): void {
    this.grants.delete(owner)
    this.receiverChanges.delete(owner)
  }

  start(sessionId: string, runId: string): void {
    this.end(sessionId)
    const person = this.input.getStore()
    if (person) this.runs.set(sessionId, { ...person, runId })
  }

  end(sessionId: string, runId?: string): void {
    if (runId === undefined || this.runs.get(sessionId)?.runId === runId) this.runs.delete(sessionId)
  }

  personForRun(sessionId: string, runId: string) {
    const person = this.runs.get(sessionId)
    return person?.runId === runId ? person : undefined
  }

  /** Personal tools in a chat-only run have an input scope but no file-tracking lifecycle. */
  personalInput(): PersonPrompt | undefined {
    return this.input.getStore()
  }

  isPersonPrompt(owner: string, requestId: string): boolean {
    const person = this.input.getStore()
    return person?.owner === owner && person.requestId === requestId
  }

  startingProject() {
    return this.input.getStore()?.project
  }

  allowProjectRead(owner: string, requestId: string): void {
    const person = this.input.getStore()
    if (person?.owner === owner && person.requestId === requestId) person.projectRead = true
  }

  offeredTo(sessionId: string, runId: string): string | undefined {
    const turn = this.runs.get(sessionId)
    return turn?.runId === runId && turn.scope && turn.agentsGrant === this.grants.get(turn.owner)?.agents ? turn.owner : undefined
  }

  codeOfferedTo(sessionId: string, runId: string): string | undefined {
    const turn = this.runs.get(sessionId)
    return turn?.runId === runId && turn.codeDispatch && turn.codeGrant === this.grants.get(turn.owner)?.code ? turn.owner : undefined
  }

  forRun(sessionId: string, runId: string) {
    const person = this.runs.get(sessionId)
    if (!person) throw consultDenied('direct')
    const granted = this.grants.get(person.owner)
    if (person.runId !== runId || person.agentsGrant !== granted?.agents) throw consultDenied('expired')
    if (!person.scope) throw consultDenied('disabled')
    return {
      owner: person.owner,
      caller: person.caller,
      requestId: person.requestId,
      scope: person.externalGrant === granted.external ? person.scope : ('builtin' as const),
      receiverUnchanged: (id: string) => (this.receiverChanges.get(id) ?? 0) <= person.receiverGeneration,
    }
  }

  forCodeRun(sessionId: string, runId: string, tool?: string) {
    const person = this.runs.get(sessionId)
    if (!person) throw codeDispatchDenied('direct')
    const granted = this.grants.get(person.owner)
    if (person.runId !== runId || person.codeGrant !== granted?.code) throw codeDispatchDenied('expired')
    if (!person.codeDispatch) throw codeDispatchDenied(tool === LIST_CODE_PROJECTS && person.projectRead ? 'lookup' : 'disabled')
    return {
      owner: person.owner,
      caller: person.caller,
      requestId: person.requestId,
      ...(person.project ? { project: person.project, deviceScopeEpoch: person.deviceScopeEpoch } : {}),
    }
  }
}

/** A driver's status is only a wake-up. Only a fresh, authorized read of this question's receipt can answer it. */
export class ConsultationReplies {
  private readonly listeners = new Set<(sessionId: string) => void>()

  observed({ id, status }: Pick<TaskSummary, 'id' | 'status'>): void {
    if (status !== 'running') for (const listener of this.listeners) listener(id)
  }

  async wait(
    initial: AgentMention,
    { signal, authorize, read }: { signal: AbortSignal; authorize: () => void; read: () => Promise<AgentMention> },
  ): Promise<AgentMention> {
    let mention = initial
    if (mention.status !== 'running' && mention.status !== 'sending') {
      signal.throwIfAborted()
      authorize()
      return mention
    }
    const deadline = Date.now() + 45_000
    // Subscribe before the initial reread: the target could have settled while its dispatch receipt was being returned.
    let nextRead = 0
    let interval = 300
    let resume: (() => void) | undefined
    const wake = () => resume?.()
    const changed = (sessionId: string) => {
      if (sessionId !== mention.targetSessionId) return
      nextRead = 0
      interval = 300
      wake()
    }
    this.listeners.add(changed)
    signal.addEventListener('abort', wake)
    try {
      for (;;) {
        signal.throwIfAborted()
        authorize()
        if (Date.now() >= Math.min(nextRead, deadline)) {
          // A silent driver still gets checked. A notification arriving during this read must survive it.
          nextRead = Date.now() + interval
          interval = Math.min(5_000, interval * 2)
          mention = await read()
          signal.throwIfAborted()
          if ((mention.status !== 'running' && mention.status !== 'sending') || Date.now() >= deadline) {
            authorize()
            return mention
          }
        }
        // Recheck the device and run's authority even if the target sends no events.
        const now = Date.now()
        const waitMs = Math.min(750, nextRead - now, deadline - now)
        if (waitMs <= 0) continue
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, waitMs)
          resume = () => {
            clearTimeout(timer)
            resolve()
          }
        })
        resume = undefined
      }
    } finally {
      signal.removeEventListener('abort', wake)
      this.listeners.delete(changed)
    }
  }
}

const turnDenials = {
  direct: '这个工具需要你在这位 Agent 的主对话里直接发消息。请等本轮结束后重新发送，不要排队或附带 Code 引用。刚改过权限也需重新发送。',
  unattended: '无人值守回合不能派活或主动联系其他 Agent。请回到「我的 Agent」直接发一条新消息。',
  expired: '本轮授权已失效。请核对当前权限，等对话空闲后直接发一条新消息。',
  mode: '当前模式不支持派活或主动联系其他 Agent。请在 Agent 模式下直接发一条新消息。',
}
const dispatchDisabled = '发消息时未开启「允许派活」。如需派活，请在这位 Agent 的「设置 › 权限」中开启并保存，再发一条新消息。'
const dispatchDenials = {
  ...turnDenials,
  disabled: dispatchDisabled,
  lookup: `仅查看项目或已有会话，请用 ${PROJECT_SESSIONS_TOOL_NAME}。${dispatchDisabled}`,
}
const consultationDenials = {
  ...turnDenials,
  disabled:
    '发消息时未开启「允许主动联系其他 Agent」。如需联系，请在这位 Agent 的「设置 › 高级 › 协作与外部能力」中开启并保存，再发一条新消息。',
  target: '这位 Agent 当前不可联系。请用 list_personal_agents 重新查看可联系的 Agent。',
}
export const consultDenied = (reason: keyof typeof consultationDenials) =>
  new AppError(403, 'agent-consult-denied', consultationDenials[reason])
export const codeDispatchDenied = (reason: keyof typeof dispatchDenials) =>
  new AppError(403, 'agent-code-dispatch-denied', dispatchDenials[reason])
