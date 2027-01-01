import type { ToolFields } from '../protocol.ts'
import { isRecord } from '../wires/process.ts'
import { firstLine, nonEmptyString, outputTextOf, spawned } from './subagent-calls.ts'
import type { ChildEnd, ProjectedChild, SessionUpdate, SubagentCallAction } from './types.ts'

/**
 * How the harnesses Latch has not run say over ACP that a call starts a subagent, as their sources have it, or for a closed
 * one its documentation and other clients. Few name the tool, so a call is told by its title or by what it is given.
 */

const recordOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})
const firstOf = (value: unknown) => recordOf(Array.isArray(value) ? value[0] : undefined)
const stringsOf = (...values: unknown[]) => values.map(nonEmptyString)

/** Its model may still be writing it: no row yet. A call that began or ended without saying more is an ordinary one. */
const undecided = ({ status }: ToolFields): { kind: 'undecided' } | undefined =>
  status == null || status === 'pending' ? { kind: 'undecided' } : undefined

/** What stands between the tags a tool puts around a subagent's answer; without them, the whole of it. */
function within(text: string | undefined, tag: string): string | undefined {
  return text && (new RegExp(`<(${tag})(?: \\w+="[^"]*")*>([\\s\\S]*)</\\1>`, 'u').exec(text)?.[2]?.trim() ?? text)
}

/** Kilo's `task`, named by its title until the task's own takes its place. Its result names the subagent's session. */
export function readKiloSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const input = recordOf(fields.rawInput)
  const [title, prompt, role, continuationOf] = stringsOf(input.description, input.prompt, input.subagent_type, input.task_id)
  if (!title || !prompt || !role) return fields.title === 'task' ? undecided(fields) : undefined
  const metadata = recordOf(recordOf(fields.rawOutput).metadata)
  return spawned(
    fields,
    { title, role, prompt, childSessionId: nonEmptyString(metadata.sessionId), continuationOf },
    { background: metadata.background === true, output: within(outputTextOf(fields), 'task_result|task_error') },
  )
}

/**
 * MiMo Code's `actor`, which is given one `operation`. A subagent it spawns goes on by itself, and one it runs does too
 * once the person writes or the wait has lasted long enough.
 */
export function readMimoSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const operation = recordOf(recordOf(fields.rawInput).operation)
  const { action } = operation
  const metadata = recordOf(recordOf(fields.rawOutput).metadata)
  if (action === undefined) return fields.title === 'actor' ? undecided(fields) : undefined
  if (action === 'send' || action === 'cancel') {
    // Whether it reached one that was at work, only the answer says.
    if (fields.status === 'failed') return undefined
    if (fields.status !== 'completed') return { kind: 'undecided' }
    const [to, content, stopped] = stringsOf(operation.to_actor_id, operation.content, operation.actor_id)
    if (action === 'send')
      return to && content && operation.to_session_id === undefined && metadata.error === undefined
        ? { kind: 'message', targetId: to, prompt: content, settled: true, failed: false }
        : undefined
    return stopped && metadata.status === 'cancelled' ? { kind: 'manage', action: 'kill', targetIds: [stopped], settled: true } : undefined
  }
  if (action !== 'run' && action !== 'spawn') return undefined
  const [title, prompt, role, model] = stringsOf(operation.description, operation.prompt, operation.subagent_type, operation.model)
  const output = outputTextOf(fields)
  return spawned(
    fields,
    { title: title ?? role, role, prompt, model, childSessionId: nonEmptyString(metadata.actorId) },
    {
      background: action === 'spawn' || metadata.status === 'timeout' || metadata.status === 'interrupted',
      stopped: fields.status === 'completed' && output?.includes('<actor_result status="cancelled">'),
      output: within(output, 'actor_result'),
    },
  )
}

const MIMO_ENDS: Record<string, ChildEnd['outcome']> = { completed: 'done', failed: 'failed', cancelled: 'cancelled' }

/** What MiMo Code was told of a subagent it waited for or asked after. */
export function readMimoChildEnd(update: SessionUpdate): ChildEnd | undefined {
  const { action } = recordOf(recordOf(update.rawInput).operation)
  const { output } = recordOf(update.rawOutput)
  if (update.status !== 'completed' || (action !== 'wait' && action !== 'status') || typeof output !== 'string') return undefined
  let told: Record<string, unknown>
  try {
    told = recordOf(JSON.parse(output))
  } catch {
    // It waits no longer, and says so after what it was told: the subagent goes on.
    return undefined
  }
  const [sessionId, state, result, error] = stringsOf(told.actor_id, told.executionState, told.result, told.error)
  const outcome = state && MIMO_ENDS[state]
  if (!sessionId || !outcome) return undefined
  const text = outcome === 'done' ? result : error
  return { sessionId, outcome, ...(text ? { text } : {}) }
}

/** Kimi Code's `Agent`. Its title tells it from other calls, and its answer is lines of facts before what the subagent said. */
export function readKimiSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  if (fields.title === 'Agent') return undecided(fields)
  const role = /^Launching (?:background )?(.+?) agent: /u.exec(fields.title ?? '')?.[1]
  const input = recordOf(fields.rawInput)
  const [title, prompt, model, continuationOf] = stringsOf(input.description, input.prompt, input.model, input.resume)
  if (!role || !prompt) return undefined
  const text = outputTextOf(fields)
  const facts = text?.split('\n\n', 1)[0]
  const fact = (name: string) => new RegExp(`^${name}: (.+)$`, 'mu').exec(facts ?? '')?.[1]?.trim()
  const said = text && /\n\[summary\]\n([\s\S]*)\n\nresume_hint: |\nsubagent error: ([\s\S]*?)\n\n/u.exec(text)
  return spawned(
    fields,
    { title, role: continuationOf ? undefined : role, prompt, model, childSessionId: fact('agent_id'), continuationOf },
    {
      background: input.run_in_background === true || fact('status') === 'running',
      stopped: fact('stop_reason') === 'cancelled',
      output: (said && (said[1] ?? said[2])?.trim()) || text,
    },
  )
}

/** OMP's `task`, which starts one subagent or several at once. Several keep the call's own row, as a row is one subagent's. */
export function readOmpSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  if (fields.name !== 'task') return undefined
  const given = recordOf(fields.rawInput)
  const tasks: unknown[] = Array.isArray(given.tasks) ? given.tasks : [given]
  const { task, steps, agent, model, isolated } = recordOf(tasks[0])
  const prompt = nonEmptyString(task) ?? nonEmptyString(Array.isArray(steps) ? steps.join('\n') : undefined)
  if (!prompt || tasks.length > 1) return prompt ? undefined : undecided(fields)
  const details = recordOf(recordOf(fields.rawOutput).details)
  const [result, progress] = [firstOf(details.results), firstOf(details.progress)]
  const [childSessionId, answer, error] = stringsOf(result.id ?? progress.id, result.output, result.error)
  const failed = fields.status === 'failed' || error !== undefined || (typeof result.exitCode === 'number' && result.exitCode !== 0)
  return spawned(
    failed ? { ...fields, status: 'failed' } : fields,
    {
      title: firstLine(prompt),
      role: nonEmptyString(agent),
      prompt,
      model: nonEmptyString(model),
      workspaceMode: isolated === true ? 'worktree' : undefined,
      childSessionId,
    },
    {
      background: recordOf(details.async).state === 'running',
      stopped: result.aborted === true || progress.status === 'aborted',
      // One in the background ends by later updates of the call, which say so in words of OMP's and not what it answered.
      output: failed ? (error ?? outputTextOf(fields)) : (answer ?? (details.async === undefined ? outputTextOf(fields) : '')),
    },
  )
}

/** Mistral Vibe marks what a call does; a subagent's has what it was given, its session and what it answered. */
export function readVibeSubagentCall(fields: ToolFields, update: SessionUpdate): SubagentCallAction | undefined {
  const meta = recordOf(update._meta)
  if (meta.effect_kind !== 'subagent') return undefined
  const input = recordOf(fields.rawInput)
  const [prompt, role] = stringsOf(meta.task ?? input.task, meta.agent ?? input.agent)
  if (!prompt) return undecided(fields)
  const answer = nonEmptyString(meta.response) ?? nonEmptyString(recordOf(fields.rawOutput).response)
  return spawned(
    fields,
    { title: firstLine(prompt), role, prompt, childSessionId: nonEmptyString(meta.child_session_id) },
    { output: answer ?? outputTextOf(fields) },
  )
}

/** Cline's `spawn_agent`, whose title begins with the tool's name. It waits for the subagent, which may end without success. */
export function readClineSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  if (!/^spawn_agent(?:: |$)/u.test(fields.title ?? '')) return undefined
  const prompt = nonEmptyString(recordOf(fields.rawInput).task)
  if (!prompt) return undecided(fields)
  const { finishReason } = recordOf(fields.rawOutput)
  return spawned(
    finishReason === 'error' ? { ...fields, status: 'failed' } : fields,
    { title: firstLine(prompt), prompt },
    { stopped: finishReason === 'aborted' },
  )
}

const TYPED_TOOLS = ['Agent', 'Task']

/** A call given a task for an agent of some type, as Claude Code's is: CodeBuddy's `Agent`, Droid's `Task`, Qoder's `Agent`. */
export function readTypedSubagentCall(fields: ToolFields): ReturnType<typeof spawned> | { kind: 'undecided' } | undefined {
  const input = recordOf(fields.rawInput)
  const [title, role, prompt] = stringsOf(input.description, input.subagent_type, input.prompt)
  if (!title || !role) return TYPED_TOOLS.includes(fields.name ?? fields.title ?? '') ? undecided(fields) : undefined
  // Who joins a team has a row as its member.
  if (nonEmptyString(input.team_name)) return undefined
  return spawned(
    fields,
    { title, role, prompt, model: nonEmptyString(input.model), continuationOf: nonEmptyString(input.resume) },
    { background: input.run_in_background === true },
  )
}

/** Droid's `Task`. One in the background is closed with the turn and without an answer, which a later update has. */
export function readDroidSubagentCall(fields: ToolFields): SubagentCallAction | undefined {
  const call = readTypedSubagentCall(fields)
  if (call?.kind !== 'spawn') return call
  if (call.status === 'done' && call.result === undefined) return { ...call, async: true, status: 'running' }
  if (!call.error || !/^Tool execution (?:cancelled by user|was interrupted)$/u.test(call.error)) return call
  const { error: _error, ...stopped } = call
  return { ...stopped, status: 'cancelled' }
}

const DEVIN_STARTED = 'cognition.ai/subagent_started'
const DEVIN_COMPLETED = 'cognition.ai/subagent_completed'
const DEVIN_CONTEXT = 'cognition.ai/subagent_context'

/** Devin marks the call that started a subagent with what it was given; the call may be reported before it is marked. */
export function readDevinSubagentCall(fields: ToolFields, update: SessionUpdate): SubagentCallAction | undefined {
  const started = recordOf(recordOf(update._meta)[DEVIN_STARTED])
  const [childSessionId, prompt, title, model] = stringsOf(started.agentId, started.task, started.title, started.model)
  if (!childSessionId)
    return fields.name === 'run_subagent' && !['completed', 'failed'].includes(fields.status!) ? { kind: 'undecided' } : undefined
  // How it ended has a mark of its own.
  return spawned(fields.status === 'completed' ? { ...fields, status: 'in_progress' } : fields, {
    title: title ?? firstLine(prompt),
    prompt,
    model,
    childSessionId,
  })
}

export function readDevinChildEnd(update: SessionUpdate): ChildEnd | undefined {
  const completed = recordOf(recordOf(update._meta)[DEVIN_COMPLETED])
  const [sessionId, text] = stringsOf(completed.agentId, completed.summary)
  return sessionId ? { sessionId, outcome: completed.success === false ? 'failed' : 'done', ...(text ? { text } : {}) } : undefined
}

/** What Devin's subagents say and do comes on the session, marked with whose it is; `root` is the session's own. */
export function readDevinChild(value: Record<string, unknown>): { child: ProjectedChild; value: Record<string, unknown> } | undefined {
  const { [DEVIN_CONTEXT]: context, ...meta } = recordOf(value._meta)
  const sessionId = nonEmptyString(recordOf(context).parentAgentId)
  if (!sessionId || sessionId === 'root') return undefined
  return { child: { sessionId, parentSessionId: 'root' }, value: { ...value, _meta: meta } }
}
