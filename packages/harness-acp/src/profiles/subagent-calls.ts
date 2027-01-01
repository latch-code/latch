import type { Subagent, SubagentWorkspaceMode } from '@latch-code/protocol'
import { extractAntigravityConversationId } from '../antigravity-store.ts'
import { blockText } from '../mapping.ts'
import { toolContent, type ToolFields } from '../protocol.ts'
import { launchedTask } from '../wires/dialects/qwen-agents.ts'
import type { SessionUpdate, SubagentCallAction } from './types.ts'

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function workspaceMode(value: unknown): SubagentWorkspaceMode | undefined {
  if (value === 'inherit' || value === 'branch' || value === 'share' || value === 'worktree') return value
  return undefined
}

export function outputTextOf(fields: ToolFields): string | undefined {
  const parts: string[] = []
  for (const item of fields.content ?? []) {
    const parsed = toolContent.safeParse(item)
    if (parsed.success && parsed.data.type === 'content' && parsed.data.content) {
      const text = blockText(parsed.data.content).trim()
      if (text) parts.push(text)
    }
  }
  if (parts.length) return parts.join('\n')
  if (typeof fields.rawOutput === 'string' && fields.rawOutput.trim()) return fields.rawOutput.trim()
  if (isRecord(fields.rawOutput)) {
    for (const key of ['output', 'result', 'text', 'content', 'message']) {
      const candidate = nonEmptyString(fields.rawOutput[key])
      if (candidate) return candidate
    }
  }
  return undefined
}

/** A subagent's title where its call has none: the first line of what it is to do. */
export const firstLine = (text: string | undefined) => text?.trim().split('\n', 1)[0]

type Spawn = Extract<SubagentCallAction, { kind: 'spawn' }>
type Said = Pick<Spawn, 'title' | 'role' | 'description' | 'prompt' | 'model' | 'workspaceMode' | 'childSessionId' | 'continuationOf'>

interface Ending {
  /** It goes on after its call is done. */
  background?: boolean | undefined
  /** It was stopped, whatever became of the call. */
  stopped?: boolean | undefined
  /** What it answered, or why it failed. */
  output?: string | undefined
}

/** What a call that starts a subagent makes of its row. */
export function spawned(
  fields: ToolFields,
  said: { [Key in keyof Said]: Said[Key] | undefined },
  { background = false, stopped = false, output = outputTextOf(fields) }: Ending = {},
): Spawn {
  const ended = fields.status === 'failed' ? 'failed' : fields.status === 'completed' && !background ? 'done' : 'running'
  const status = stopped ? 'cancelled' : ended
  return {
    kind: 'spawn',
    ...(Object.fromEntries(Object.entries(said).filter(([, value]) => value !== undefined)) as Said),
    ...(background ? { async: true } : {}),
    status,
    ...(status === 'done' && output ? { result: output } : {}),
    ...(status === 'failed' && output ? { error: output } : {}),
  }
}

function antigravityToolName(fields: ToolFields): string | undefined {
  const direct = nonEmptyString(fields.name)
  if (direct) return direct
  const title = nonEmptyString(fields.title)
  return title ? /^Run\s+([a-z_][a-z0-9_]*)$/u.exec(title)?.[1] : undefined
}

/** Recognizes Antigravity's `invoke_subagent`, `send_message` and `manage_subagents` calls on a parent session. */
export function readAntigravitySubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const tool = antigravityToolName(fields)
  if (!tool) return undefined
  const input = isRecord(fields.rawInput) ? fields.rawInput : undefined

  if (tool === 'invoke_subagent') {
    const single =
      input && Array.isArray(input.Subagents) && input.Subagents.length === 1 && isRecord(input.Subagents[0]) ? input.Subagents[0] : input
    const roleLabel = nonEmptyString(single?.Role)
    const typeName = nonEmptyString(single?.TypeName)
    const prompt = nonEmptyString(single?.Prompt)
    const rawModel = nonEmptyString(single?.Model)
    const model = rawModel && rawModel !== 'inherit' ? rawModel : undefined
    const mode = workspaceMode(single?.Workspace)
    const output = outputTextOf(fields)
    const rawOutputText =
      output ?? (fields.rawOutput !== undefined && typeof fields.rawOutput !== 'string' ? JSON.stringify(fields.rawOutput) : undefined)
    const childSessionId = rawOutputText ? extractAntigravityConversationId(rawOutputText) : undefined
    const failed = fields.status === 'failed'
    return {
      kind: 'spawn',
      ...(childSessionId ? { childSessionId } : {}),
      title: roleLabel ?? typeName ?? '子 Agent',
      ...(typeName ? { role: typeName } : {}),
      ...(model ? { model } : {}),
      ...(mode ? { workspaceMode: mode } : {}),
      ...(prompt ? { prompt } : {}),
      async: true,
      status: failed ? 'failed' : 'running',
      ...(failed && output ? { error: output } : {}),
    }
  }

  if (tool === 'send_message') {
    const recipient = nonEmptyString(input?.Recipient)
    const prompt = nonEmptyString(input?.Message)
    if (!recipient || !prompt) return undefined
    return {
      kind: 'message',
      targetId: recipient.toLowerCase(),
      prompt,
      settled: fields.status === 'completed' || fields.status === 'failed',
      failed: fields.status === 'failed',
    }
  }

  if (tool === 'manage_subagents') {
    const action = nonEmptyString(input?.Action)
    if (action !== 'kill' && action !== 'kill_all') return undefined
    const ids = Array.isArray(input?.ConversationIds)
      ? input.ConversationIds.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item =>
          item.trim().toLowerCase(),
        )
      : undefined
    return {
      kind: 'manage',
      action,
      ...(ids?.length ? { targetIds: ids } : {}),
      settled: fields.status === 'completed',
    }
  }

  return undefined
}

const BACKGROUND_OUTPUT_RE =
  /\b(?:running (?:in (?:the )?background|as a background task)|continu(?:e|ing) running in (?:the )?background|background(?:ed)?(?:\s+(?:at once|as a? ?task|command|workflow|process)))\b/iu
const COMMAND_EXITED_RE = /^Command exited with code \d+/mu
const TASK_ID_OUTPUT_RE = /\btask id:?\s*"?([^\s"]+)"?/iu

/**
 * Recognizes non-subagent Antigravity tool calls that launch background work (`run_workflow`, backgrounded non-daemon
 * `run_command`, one-shot `schedule` timer, or `swarm` `add`) whose completion later arrives as an unsolicited reactive
 * wakeup after `end_turn`.
 */
export function isAntigravityBackgroundToolCall(fields: ToolFields): boolean {
  if (fields.status === 'failed') return false
  const tool = antigravityToolName(fields)
  if (!tool) return false
  const input = isRecord(fields.rawInput) ? fields.rawInput : undefined
  const output = outputTextOf(fields)

  if (tool === 'run_workflow') {
    if (output && BACKGROUND_OUTPUT_RE.test(output)) return true
    const wait = input?.WaitMsBeforeAsync
    const waitsSync = typeof wait === 'number' && Number.isFinite(wait) && wait > 0
    if (!waitsSync && !output) return true
    return false
  }

  if (tool === 'run_command') {
    if (input?.IsDaemon === true) return false
    if (!output || COMMAND_EXITED_RE.test(output)) return false
    return BACKGROUND_OUTPUT_RE.test(output)
  }

  if (tool === 'schedule') {
    return input?.IsDaemon !== true && typeof input?.DurationSeconds === 'number' && Number.isFinite(input.DurationSeconds)
  }

  if (tool === 'swarm') {
    return nonEmptyString(input?.action)?.toLowerCase() === 'add'
  }

  return false
}

/**
 * Recognizes standing Antigravity background tasks (`schedule` recurring cron / `IsDaemon: true`, daemon `run_command`,
 * and `manage_task` `kill`) that must outlive passive idle-process eviction so recurring `/schedule` triggers still fire.
 */
export function antigravityStandingTaskChange(
  fields: ToolFields,
): { kind: 'start'; taskId: string; work: 'timer' | 'command'; label: string } | { kind: 'stop'; taskId: string } | undefined {
  if (fields.status === 'failed') return undefined
  const tool = antigravityToolName(fields)
  if (!tool) return undefined
  const input = isRecord(fields.rawInput) ? fields.rawInput : undefined
  const output = outputTextOf(fields)
  const extractedId = output ? TASK_ID_OUTPUT_RE.exec(output)?.[1]?.trim().toLowerCase() : undefined

  if (tool === 'schedule') {
    const hasCron = typeof input?.CronExpression === 'string' && input.CronExpression.trim().length > 0
    if (hasCron || input?.IsDaemon === true) {
      return {
        kind: 'start',
        taskId: extractedId ?? `call:${fields.toolCallId}`,
        work: 'timer',
        label: nonEmptyString(input?.Prompt) ?? tool,
      }
    }
    return undefined
  }

  if (tool === 'run_command') {
    if (input?.IsDaemon === true && output && !COMMAND_EXITED_RE.test(output) && BACKGROUND_OUTPUT_RE.test(output)) {
      const label = nonEmptyString(input.CommandLine) ?? tool
      return { kind: 'start', taskId: extractedId ?? `call:${fields.toolCallId}`, work: 'command', label }
    }
    return undefined
  }

  if (tool === 'manage_task') {
    const action = nonEmptyString(input?.Action)
    const targetId = nonEmptyString(input?.TaskId)?.toLowerCase()
    if (action === 'kill' && targetId) return { kind: 'stop', taskId: targetId }
  }

  return undefined
}

const CLAUDE_ASYNC_LAUNCH_TEXT = /^Async agent launched successfully\b/iu

/** Recognizes Claude Code's `Agent` / `Task` delegation call (adapter and direct SDK wire alike). */
export function readClaudeSubagentCall(fields: ToolFields, rawUpdate: SessionUpdate): SubagentCallAction | undefined {
  const claudeMeta = isRecord(rawUpdate._meta) && isRecord(rawUpdate._meta.claudeCode) ? rawUpdate._meta.claudeCode : undefined
  const metaTool = nonEmptyString(claudeMeta?.toolName)
  const tool = metaTool ?? nonEmptyString(fields.name)
  if (tool !== 'Agent' && tool !== 'Task') return undefined
  const input = isRecord(fields.rawInput) ? fields.rawInput : undefined
  const rawOutput = isRecord(fields.rawOutput) ? fields.rawOutput : undefined
  const role = nonEmptyString(input?.subagent_type)
  const description = nonEmptyString(input?.description)
  const prompt = nonEmptyString(input?.prompt)
  const model = nonEmptyString(input?.model)
  const isolation = nonEmptyString(input?.isolation)
  const output = outputTextOf(fields)
  const background =
    input?.run_in_background === true
    || claudeMeta?.asyncLaunched === true
    || (rawOutput !== undefined
      && (rawOutput.status === 'async_launched' || rawOutput.status === 'remote_launched' || rawOutput.isAsync === true))
    || (output !== undefined && CLAUDE_ASYNC_LAUNCH_TEXT.test(output))
  const resume = nonEmptyString(input?.resume)
  const status: Subagent['status'] =
    fields.status === 'failed' ? 'failed' : fields.status === 'completed' ? (background ? 'running' : 'done') : 'running'
  return {
    kind: 'spawn',
    childSessionSuffix: `/subagent/${fields.toolCallId}`,
    ...(role || description ? { title: role ?? description! } : { title: 'Agent' }),
    ...(role ? { role } : {}),
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(model ? { model } : {}),
    ...(isolation === 'worktree' ? { workspaceMode: 'worktree' } : isolation ? { workspaceMode: 'inherit' } : {}),
    ...(background ? { async: true } : {}),
    ...(resume ? { continuationOf: resume } : {}),
    status,
    ...(status === 'done' && output ? { result: output } : {}),
    ...(status === 'failed' && output ? { error: output } : {}),
  }
}

/** Recognizes OpenCode's `subagent` / `task` delegation call and links it to the projected child session. */
export function readOpenCodeSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const tool = nonEmptyString(fields.name)
  if (tool !== 'subagent' && tool !== 'task') return undefined
  const input = isRecord(fields.rawInput) ? fields.rawInput : undefined
  const rawOutput = isRecord(fields.rawOutput) ? fields.rawOutput : undefined
  const metadata = isRecord(rawOutput?.metadata) ? rawOutput.metadata : undefined
  const sessionId = nonEmptyString(metadata?.sessionID) ?? nonEmptyString(input?.session_id)
  const continuationOf = nonEmptyString(input?.session_id)
  const role = nonEmptyString(input?.subagent_type)
  const description = nonEmptyString(input?.description)
  const prompt = nonEmptyString(input?.prompt)
  const background = metadata?.status === 'running'
  const output = outputTextOf(fields)
  const status: Subagent['status'] =
    fields.status === 'failed' ? 'failed' : fields.status === 'completed' ? (background ? 'running' : 'done') : 'running'
  return {
    kind: 'spawn',
    ...(sessionId ? { childSessionId: sessionId } : {}),
    ...(description || role ? { title: description ?? role! } : {}),
    ...(role ? { role } : {}),
    ...(description ? { description } : {}),
    ...(prompt ? { prompt } : {}),
    ...(background ? { async: true } : {}),
    ...(continuationOf ? { continuationOf } : {}),
    status,
    ...(status === 'done' && output ? { result: output } : {}),
    ...(status === 'failed' && output ? { error: output } : {}),
  }
}

/** goose's `delegate`, `summon` in older versions; its extension's name may come before, and what it is given after. */
const GOOSE_DELEGATE = /^(?:[a-z0-9_-]+(?:\s*[:/.]\s*|__))?(?:delegate|summon)(?: · .*)?$/iu

/**
 * Recognizes goose's calls that start a subagent. Such a call is done once the subagent began, which its answer names;
 * goose itself then waits for it.
 */
export function readGooseSubagentCall(fields: ToolFields, update?: SessionUpdate): SubagentCallAction | undefined {
  if (!GOOSE_DELEGATE.test(nonEmptyString(fields.name) ?? nonEmptyString(fields.title) ?? '')) return undefined
  const input = isRecord(fields.rawInput) ? fields.rawInput : {}
  const first = (...keys: string[]) => keys.map(key => nonEmptyString(input[key])).find(Boolean)
  const [prompt, role, description] = [
    first('instructions', 'prompt', 'task'),
    first('source', 'recipe', 'agent'),
    first('description', 'summary'),
  ]
  const continuationOf = first('resume')
  if (fields.rawInput !== undefined && !prompt && !role && !description && !continuationOf) return undefined
  const goose = isRecord(update?._meta) ? update._meta.goose : undefined
  const childSessionId = isRecord(goose) ? nonEmptyString(goose.subagentSessionId) : undefined
  return spawned(
    childSessionId && fields.status === 'completed' ? { ...fields, status: 'in_progress' } : fields,
    { title: description ?? role ?? firstLine(prompt) ?? 'delegate', role, prompt, model: first('model'), childSessionId, continuationOf },
    { background: input.async === true },
  )
}

/** Recognizes Copilot's `task` and `write_agent`. Its calls are named by title alone, which is the task's own for a `task`. */
export function readCopilotSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const input = isRecord(fields.rawInput) ? fields.rawInput : {}
  const [role, prompt, title] = [input.agent_type, input.prompt, input.description].map(nonEmptyString)
  if (role && prompt && title && nonEmptyString(input.name))
    return spawned(fields, { title, role, prompt, model: nonEmptyString(input.model) }, { background: input.mode === 'background' })
  const [targetId, message] = [input.agent_id, input.message].map(nonEmptyString)
  if (fields.title !== 'write_agent' || !targetId || !message) return undefined
  const failed = fields.status === 'failed'
  return { kind: 'message', targetId: targetId.toLowerCase(), prompt: message, settled: failed || fields.status === 'completed', failed }
}

/**
 * Recognizes Qwen Code's `agent` (0.27.4 `agent.ts`), which its model mostly calls through the wrapper for tools it has to
 * look up. The call counts as done though the subagent failed, was stopped or goes on: its result says which.
 */
export function readQwenSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const input = isRecord(fields.rawInput) ? fields.rawInput : {}
  const [description, prompt, role, model] = [input.description, input.prompt, input.subagent_type, input.model].map(nonEmptyString)
  const title = description ?? role
  const [targetId, message] = [input.task_id, input.message].map(nonEmptyString)
  if (fields.name === 'send_message' && targetId && message) {
    // One that was stopped takes none, and the call says so.
    if (fields.status === 'failed') return undefined
    return fields.status === 'completed'
      ? { kind: 'message', targetId, prompt: message, settled: true, failed: false }
      : { kind: 'undecided' }
  }
  // Its model is still writing the call.
  if (fields.name === 'tool_call' || (fields.name === 'agent' && !title))
    return fields.status == null || fields.status === 'pending' ? { kind: 'undecided' } : undefined
  if (fields.name !== 'agent') return undefined
  const ended = fields.status === 'completed' && isRecord(fields.rawOutput) ? fields.rawOutput.status : undefined
  const background = fields.status === 'completed' ? ended === 'background' || ended === 'running' : input.run_in_background === true
  const workspaceMode = input.isolation === 'worktree' ? ('worktree' as const) : undefined
  const said = { title, role, prompt, model, workspaceMode, childSessionId: launchedTask(fields) }
  const row = spawned(ended === 'failed' ? { ...fields, status: 'failed' } : fields, said, { background })
  return { ...row, childSessionSuffix: `/${fields.toolCallId}`, ...(ended === 'cancelled' ? { status: 'cancelled' } : {}) }
}

/**
 * Recognizes DeepSeek Harness's `subagent` and `subagent_fork` (0.4.0-rc.2 `dsh-tool-subagent`): the call is done once the
 * subagent began, whose session Latch's plugin names. Its ACP gives a call's name as the title.
 */
export function readDshSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const tool = nonEmptyString(fields.name) ?? nonEmptyString(fields.title)
  const input = isRecord(fields.rawInput) ? fields.rawInput : {}
  const [title, prompt, role, model] = [input.description, input.prompt, input.agent_preset, input.model].map(nonEmptyString)
  if ((tool !== 'subagent' && tool !== 'subagent_fork') || !prompt) return undefined
  return spawned(fields, { title: title ?? firstLine(prompt), role, prompt, model }, { background: true })
}

const STANDARD_AGENT_TOOLS = new Set(['Agent', 'Task', 'task', 'subagent', 'spawn_agent'])

function subagentTypeRole(value: unknown): string | undefined {
  const direct = nonEmptyString(value)
  if (direct) return direct
  if (!isRecord(value)) return undefined
  return nonEmptyString(value.name) ?? nonEmptyString(value.kind)
}

/** Recognizes explicit `Agent` / `Task` / `task` / `subagent` delegation tools in Grok Build and Cursor. */
export function readStandardSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const tool = nonEmptyString(fields.name)
  if (!tool || !STANDARD_AGENT_TOOLS.has(tool)) return undefined
  const input = isRecord(fields.rawInput) ? fields.rawInput : undefined
  const prompt = nonEmptyString(input?.prompt) ?? nonEmptyString(input?.instructions) ?? nonEmptyString(input?.task)
  const role =
    nonEmptyString(input?.subagent_type)
    ?? subagentTypeRole(input?.subagentType)
    ?? nonEmptyString(input?.agent_type)
    ?? nonEmptyString(input?.role)
  const description = nonEmptyString(input?.description)
  if (fields.rawInput !== undefined && !prompt && !role && !description) return undefined
  return spawned(
    fields,
    { title: role ?? description ?? tool, role, description, prompt, model: nonEmptyString(input?.model) },
    { background: input?.run_in_background === true || input?.async === true },
  )
}
