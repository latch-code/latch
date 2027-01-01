import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '@latch-code/core/node-kit'
import { MAX_SESSION_SKILLS_BYTES } from '@latch-code/protocol'
import { z } from 'zod'
import { SESSION_SKILLS_UPDATE } from '../protocol.ts'
import { ACTIVITY_SOURCE, DSH_HIDDEN_COMMANDS } from './dsh-activity.ts'

export const DSH_MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const
export const DSH_CONSULTATION_METHOD = '_latch/text-only-consultation'
export const DSH_CONSULTATION_GUARD_VERSION = 1
export const DSH_CONSULTATION_MINIMUM = '0.2.2-rc.5'
export const DSH_MODE_METHOD = '_latch/permission'
const consultationProof = z.strictObject({
  sessionId: z.string().min(1).max(256),
  version: z.literal(DSH_CONSULTATION_GUARD_VERSION),
  executionId: z.string().regex(/^[a-f0-9]{64}$/u),
})
export function guardedDshSession(params: unknown, expectedExecution?: string): string | undefined {
  const proof = consultationProof.safeParse(params).data
  return proof && proof.executionId === expectedExecution ? proof.sessionId : undefined
}

const report = z.object({ sessionId: z.string().min(1).max(256), mode: z.enum([...DSH_MODES, 'unknown']) })

/** A report from the official permission service, bound to the ACP session and the process that sent it. */
export function readDshMode(method: string, params: unknown): { sessionId: string; mode: string } | undefined {
  if (method !== DSH_MODE_METHOD) return undefined
  return report.safeParse(params).data
}

// The public Cordis plugin seam and permissionPresets service are shipped with dsh 0.2.2-rc.1. A resume preserves its
// recorded knobs: changing DSH_PERMISSION_MODE alone cannot change an existing session. The service owns the change
// and its durable events; this plugin never opens dsh's session files. A check omits `mode` and only reads.
const SOURCE = `export const name = 'latch-permission'
export const inject = ['permissionPresets']
export function apply(ctx, config = {}) {
  const sessions = new Map()
  const modes = ${JSON.stringify(DSH_MODES)}
  const report = session => {
    const current = ctx.permissionPresets.current(session)
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: ${JSON.stringify(DSH_MODE_METHOD)}, params: {
      sessionId: session.header.id, mode: modes.includes(current) ? current : 'unknown',
    } }) + '\\n')
  }
  ctx.on('agent/created', ({ agent }) => {
    const session = agent.session
    if (config.mode !== undefined) ctx.permissionPresets.set(session, config.mode)
    sessions.set(session.header.id, session)
    report(session)
  })
  const queued = new Set()
  ctx.on('session/event', (session, event) => {
    const id = session.header.id
    if (!sessions.has(id) || !['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type) || queued.has(id)) return
    queued.add(id)
    queueMicrotask(() => {
      queued.delete(id)
      if (sessions.has(id)) report(session)
    })
  })
  ctx.on('agent/disposed', ({ agent }) => sessions.delete(agent.session.header.id))
}
`

/** What it may take of a session's opening: the list goes out before the session is answered, but never keeps it. */
const SKILLS_WAIT_MS = 1_500
/** What a list may take, a little under what `readSessionSkills` reads. */
const SKILLS_BYTES = MAX_SESSION_SKILLS_BYTES - 1_024

/** dsh's own commands. Its ACP has none of them: what its `commands` service lists runs through `latch-activity`. */
export const DSH_COMMANDS = ['compact', 'goal', ...DSH_HIDDEN_COMMANDS] as const

// dsh takes `/name` for a skill over ACP and says nothing of which names it has (`dsh-tool-skill`, `agent/pre-step`).
// Its public `skills` service lists them; a plugin of its own, so that no skill service means no list rather than no
// permission report. Only name, description and origin: a body or a path never leaves dsh. The commands `latch-activity`
// runs go in the command list, and with whose it is a skill named like one of dsh's own that it does not run, which is
// what that name is over ACP; the list goes out empty too, since without one the Host keeps nothing for a new session.
const SKILLS_SOURCE = `export const name = 'latch-skills'
export const inject = ['skills']
export function apply(ctx) {
  const agents = new Map()
  const commands = new Set(${JSON.stringify(DSH_COMMANDS)})
  const hidden = new Set(${JSON.stringify(DSH_HIDDEN_COMMANDS)})
  const scopes = { 'project-dsh': 'project', 'project-agents': 'project', 'user-dsh': 'user', 'user-agents': 'user', bundled: 'system' }
  /** dsh's own, where \`latch-activity\` can run them. */
  const ownOf = agent => {
    try {
      if (agent.status === undefined) return []
      return ctx.get('commands').list(agent).filter(({ name }) => !hidden.has(name))
        .map(({ name, description, input }) => ({ name, description, ...(input?.hint ? { input: { hint: input.hint } } : {}) }))
    } catch {
      return []
    }
  }
  const send = (sessionId, update) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }) + '\\n')
  const report = async entry => {
    const turn = ++entry.turn
    const { id, cwd } = entry.agent.session.header
    const listed = (await ctx.skills.list({ cwd, scope: entry.agent }))
      .filter(skill => /^[^\\s\\x00-\\x1f\\x7f]{1,100}$/.test(skill.name) && skill.name.isWellFormed() && skill.invocation?.userInvocable !== false)
      .map(({ name, description, source }) => ({
        name,
        description: Array.from(String(description).toWellFormed()).slice(0, 500).join(''),
        ...(Object.hasOwn(scopes, source) ? { scope: scopes[source] } : {}),
      }))
    if (agents.get(id) !== entry || entry.turn !== turn) return
    const own = ownOf(entry.agent)
    const taken = new Set([...commands, ...own.map(({ name }) => name)])
    const said = JSON.stringify([listed, own])
    if (entry.said === said) return
    entry.said = said
    // Latch reads a list whole or not at all: names come first, descriptions while there is room.
    const skills = []
    let room = ${SKILLS_BYTES}
    let skillsTruncated = false
    for (const { description, ...skill } of listed.filter(skill => !taken.has(skill.name))) {
      const item = { ...skill, invocation: '/' + skill.name }
      const size = Buffer.byteLength(JSON.stringify(item)) + 1
      if (skills.length === 200 || size > room) {
        skillsTruncated = true
        continue
      }
      room -= size
      skills.push([item, description])
    }
    for (const [item, description] of skills) {
      const size = Buffer.byteLength(JSON.stringify({ description }))
      if (size > room) continue
      room -= size
      item.description = description
    }
    send(id, {
      sessionUpdate: ${JSON.stringify(SESSION_SKILLS_UPDATE)},
      skills: skills.map(([item]) => item),
      ...(skillsTruncated ? { skillsTruncated } : {}),
    })
    send(id, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        ...own,
        ...listed
          .filter(({ name }) => commands.has(name) && !own.some(command => command.name === name))
          .map(({ name, description, scope }) => ({ name, description, _meta: { scope: scope === 'project' ? 'project' : 'user' } })),
      ],
    })
  }
  const quietly = entry => report(entry).catch(() => {})
  ctx.on('agent/created', async ({ agent }) => {
    if (agent.session.header.origin === 'subagent') return
    const entry = { agent, turn: 0, said: undefined }
    agents.set(agent.session.header.id, entry)
    let timer
    await Promise.race([quietly(entry), new Promise(resolve => { timer = setTimeout(resolve, ${SKILLS_WAIT_MS}) })])
    clearTimeout(timer)
  })
  let queued = false
  for (const change of ['skills/change', 'commands/change'])
    ctx.on(change, () => {
      if (queued) return
      queued = true
      queueMicrotask(() => {
        queued = false
        for (const entry of agents.values()) void quietly(entry)
      })
    })
  ctx.on('agent/disposed', ({ agent }) => agents.delete(agent.session.header.id))
}
`

// The official ToolRuntime checks inherited guards after pre-execute policy and approval, before dispatch.
// The guard belongs to this process's root, so tools of children and dynamically registered MCP tools are covered.
const CONSULTATION_SOURCE = `export const name = 'latch-text-only-consultation'
export const inject = ['tools', 'systemPrompt']
export function apply(ctx, config) {
  ctx.systemPrompt.section({
    name: 'latch:peer-consultation',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
    interpolate: false,
    text: 'Another personal Agent is asking you a question in your current chat. Reply directly in text using your existing instructions, notes, and chat history. You have no tools for this turn. If the answer is missing, say so. Do not output tool calls, command examples, or tool-call markup in place of an answer.',
  })
  const reason = 'This consultation accepts a text reply only.'
  ctx.tools.guard(() => reason)
  ctx.on('agent/created', ({ agent }) => {
    agent.ctx.tools.restrict({ allow: [] })
    if (ctx.tools.schemas(agent).length || ctx.tools.checkGuards({ agent })?.reason !== reason) return
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: ${JSON.stringify(DSH_CONSULTATION_METHOD)},
      params: { sessionId: agent.session.header.id, version: ${DSH_CONSULTATION_GUARD_VERSION}, executionId: config.executionId } }) + '\\n')
  })
}
`

/** Replaced atomically before each spawn; only this process's private patch imports the trusted plugin. */
export async function prepareDshMode(
  directory: string,
  mode?: string,
  consultationExecution?: string,
): Promise<{ args: string[]; env: Record<string, string> }> {
  if (mode !== undefined && !(DSH_MODES as readonly string[]).includes(mode)) throw new Error('Unknown DeepSeek Harness permission mode')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const plugin = join(directory, 'latch-permission.mjs')
  const patch = join(directory, 'latch-permission.patch.json')
  await writeFileAtomic(plugin, SOURCE)
  const skills = join(directory, 'latch-skills.mjs')
  await writeFileAtomic(skills, SKILLS_SOURCE)
  const activity = join(directory, 'latch-activity.mjs')
  await writeFileAtomic(activity, ACTIVITY_SOURCE)
  const insert: Array<{ id: string; name: string; config: Record<string, string> }> = [
    { id: 'latch-permission', name: plugin, config: mode ? { mode } : {} },
    { id: 'latch-skills', name: skills, config: {} },
    // Another Agent's question is words for the model, never one of dsh's commands.
    { id: 'latch-activity', name: activity, config: consultationExecution ? { commands: 'off' } : {} },
  ]
  if (consultationExecution) {
    const guard = join(directory, 'latch-text-only-consultation.mjs')
    await writeFileAtomic(guard, CONSULTATION_SOURCE)
    insert.push({ id: 'latch-text-only-consultation', name: guard, config: { executionId: consultationExecution } })
  }
  await writeFileAtomic(patch, JSON.stringify([{ insert }]))
  return { args: ['--patch', patch], env: mode ? { DSH_PERMISSION_MODE: mode } : {} }
}
