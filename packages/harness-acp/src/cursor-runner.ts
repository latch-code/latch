/**
 * Latch's runner for Cursor's official TypeScript SDK (`@cursor/sdk`). The SDK runs Cursor's agent loop in the process
 * that loads it, so the Host never loads it: `wires/cursor.ts` starts this file with Node in a process group of its own
 * and speaks one JSON object per line on stdio. Node runs it as it is from the package's sources (type stripping only:
 * nothing here may need more than erasing types) and from `dist/harness/cursor-runner.js` in a build.
 *
 * - The key comes only from `CURSOR_API_KEY` in this process's environment. It is read once, removed from the
 *   environment before the SDK is loaded (the agent's shell commands and MCP servers inherit what is left), and handed
 *   to every SDK call as `apiKey`, so the SDK never falls back to a login stored on this computer. Without it every
 *   request but `hello` is refused. No line this process writes holds it.
 * - The SDK is imported only when a session opens: `--help` and `hello` load nothing of Cursor's.
 * - `--sdk <module>` replaces the SDK with another module of the same shape. Only tests pass it; the wire takes it from
 *   a test-only setter, never from a definition, a session or a device.
 */
import type { Agent as CursorAgent, Cursor as CursorAccount, ModelListItem, ModelSelection, Run, SDKAgent, SDKMessage } from '@cursor/sdk'
import { createInterface } from 'node:readline'

interface Sdk {
  Agent: typeof CursorAgent
  Cursor: typeof CursorAccount
  JsonlLocalAgentStore: new (root: string) => unknown
}

const HELP = `latch-cursor-runner: runs Cursor's SDK for one Latch session, one JSON object per line on stdio.
Requests: hello, open, configure, prompt, cancel, steer. Reads the key from CURSOR_API_KEY only.
`

const MAX_MODELS = 500

/**
 * Each mode's tools, sandbox and MCP support. Read-only omits shell, writes, subagents (`task`) and MCP; sandbox omits
 * MCP because `@cursor/sdk` fails closed on all MCP tools when sandboxing is enabled.
 */
const MODES: Readonly<Record<string, { tools?: string[]; sandbox: boolean; mcp: boolean }>> = {
  'read-only': { tools: ['read', 'grep', 'glob', 'ls'], sandbox: false, mcp: false },
  sandbox: { sandbox: true, mcp: false },
  full: { sandbox: false, mcp: true },
}

const argv = process.argv.slice(2)
if (argv.includes('--help')) {
  process.stdout.write(HELP)
  process.exit(0)
}
const sdkAt = argv.indexOf('--sdk')
const SDK_MODULE = sdkAt >= 0 ? argv[sdkAt + 1] : undefined

const KEY = process.env.CURSOR_API_KEY ?? ''
delete process.env.CURSOR_API_KEY

function mask(text: string): string {
  return KEY.length >= 8 ? text.split(KEY).join('[redacted]') : text
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function write(message: Record<string, unknown>): void {
  const line = mask(JSON.stringify(message))
  process.stdout.write(`${line.replace(/\u2028/gu, '\\u2028').replace(/\u2029/gu, '\\u2029')}\n`)
}

function isBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const { name, code, message } = error as { name?: unknown; code?: unknown; message?: unknown }
  if (name === 'AgentBusyError' || code === 'busy' || code === 'agent_busy') return true
  return typeof message === 'string' && /\balready has (?:an )?active run\b/iu.test(message)
}

function errorOf(error: unknown): { code: string; message: string } {
  const name = error instanceof Error ? error.name : ''
  const code =
    name === 'AgentNotFoundError'
      ? 'not-found'
      : name === 'AuthenticationError'
        ? 'auth'
        : name === 'ConfigurationError'
          ? 'configuration'
          : isBusyError(error)
            ? 'busy'
            : 'failed'
  return { code, message: clip(mask(error instanceof Error ? error.message : String(error)), 2000) }
}

class Refused extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

let sdk: Sdk | undefined
async function loadSdk(): Promise<Sdk> {
  if (sdk) return sdk
  // A variable, so a bundler leaves the import to run time: the package is resolved where this file is.
  const specifier = SDK_MODULE ?? '@cursor/sdk'
  sdk = (await import(specifier)) as Sdk
  return sdk
}

interface Session {
  cwd: string
  dirs: string[]
  store: string
  mode: string
  model: ModelSelection
  mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>
  agent: SDKAgent
}

let session: Session | undefined
let models: ModelListItem[] = []
let run: Run | undefined
let opening = false
/** A prompt is being sent and has no run yet; a cancel meanwhile is kept for the run it starts. */
let sending = false
let cancelSoon = false
let billing: { again: boolean } | undefined

/** Billing covers the entire agent. Never hold settlement on it or let an older read replace a newer total. */
function refreshCost(agent: SDKAgent): void {
  if (billing) {
    billing.again = true
    return
  }
  const reading = { again: false }
  billing = reading
  const finish = (cost?: number) => {
    if (billing !== reading) return
    clearTimeout(timer)
    billing = undefined
    if (!session) return
    if (reading.again) return refreshCost(session.agent)
    if (session.agent === agent && !run && !sending && cost !== undefined && Number.isFinite(cost) && cost >= 0)
      write({ event: 'cost', agentId: agent.agentId, costCents: cost })
  }
  const timer = setTimeout(finish, 3000).unref()
  try {
    void agent.getUsage().then(
      billed => finish(billed?.cost?.chargedCents),
      () => finish(),
    )
  } catch {
    finish()
  }
}

/** A model and its parameters as one option value: `id`, or `id?name=value&…`. */
function valueOf(selection: ModelSelection): string {
  const params = new URLSearchParams()
  for (const param of selection.params ?? []) params.append(param.id, param.value)
  const query = params.toString()
  return query ? `${selection.id}?${query}` : selection.id
}

function selectionOf(value: string): ModelSelection {
  const at = value.indexOf('?')
  if (at < 0) return { id: value }
  const params = [...new URLSearchParams(value.slice(at + 1))].map(([id, param]) => ({ id, value: param }))
  return { id: value.slice(0, at), ...(params.length ? { params } : {}) }
}

/** A variant that runs only in Max Mode costs more, so its name says so where Cursor's own does not. */
function variantName(name: string, maxMode: boolean): string {
  return maxMode && !/max mode/iu.test(name) ? `${clip(name, 200)} · Max Mode` : clip(name, 200)
}

/** Every model as the account lists it, each variant its own choice. */
function choices(): Array<{ value: string; name: string; description?: string; isDefault?: boolean }> {
  const listed: Array<{ value: string; name: string; description?: string; isDefault?: boolean }> = []
  for (const item of models) {
    const variants = Array.isArray(item.variants) ? item.variants : []
    if (!variants.length) listed.push({ value: item.id, name: clip(item.displayName || item.id, 200) })
    for (const variant of variants)
      listed.push({
        value: valueOf({ id: item.id, params: variant.params }),
        name: variantName(variant.displayName || item.displayName || item.id, variant.isMaxMode === true),
        ...(variant.description ? { description: clip(variant.description, 500) } : {}),
        ...(variant.isDefault ? { isDefault: true } : {}),
      })
    if (listed.length >= MAX_MODELS) break
  }
  return listed.slice(0, MAX_MODELS)
}

function state(): Record<string, unknown> {
  if (!session) throw new Refused('no-session', 'No session is open')
  return {
    agentId: session.agent.agentId,
    ...(typeof session.agent.summarize === 'function' ? { summarize: true } : {}),
    mode: session.mode,
    model: valueOf(session.model),
    models: choices().map(({ isDefault: _, ...rest }) => rest),
  }
}

async function create(sdkModule: Sdk, next: Omit<Session, 'agent'>, agentId?: string): Promise<SDKAgent> {
  const mode = MODES[next.mode]
  if (!mode) throw new Refused('mode', `Unknown mode ${clip(next.mode, 64)}`)
  // Not persisted by the SDK: given again on every resume.
  const options = {
    apiKey: KEY,
    model: next.model,
    name: 'Latch',
    ...(mode.tools ? { tools: mode.tools } : {}),
    ...(mode.mcp && Object.keys(next.mcpServers).length ? { mcpServers: next.mcpServers } : {}),
    local: {
      cwd: next.cwd,
      ...(next.dirs.length ? { dirs: next.dirs } : {}),
      // The project's rules, hooks and settings as cursor-agent reads them; never the person's own (`user`).
      settingSources: ['project' as const],
      sandboxOptions: { enabled: mode.sandbox },
      store: new sdkModule.JsonlLocalAgentStore(next.store) as never,
    },
  }
  return agentId ? sdkModule.Agent.resume(agentId, options) : sdkModule.Agent.create(options)
}

async function open(request: Record<string, unknown>): Promise<unknown> {
  if (!KEY) throw new Refused('no-key', 'CURSOR_API_KEY is not set')
  if (session || opening) throw new Refused('busy', 'This process already runs a session')
  const cwd = typeof request.cwd === 'string' ? request.cwd : ''
  const store = typeof request.store === 'string' ? request.store : ''
  if (!cwd || !store) throw new Refused('invalid', 'cwd and store are required')
  const mode = typeof request.mode === 'string' ? request.mode : 'read-only'
  const dirs = Array.isArray(request.dirs) ? request.dirs.filter((dir): dir is string => typeof dir === 'string') : []
  const mcpServers: Session['mcpServers'] = {}
  for (const server of Array.isArray(request.mcpServers) ? request.mcpServers : []) {
    if (!server || typeof server !== 'object') continue
    const { name, command, args, env } = server as Record<string, unknown>
    if (typeof name !== 'string' || typeof command !== 'string') continue
    mcpServers[name] = {
      command,
      args: Array.isArray(args) ? args.filter((arg): arg is string => typeof arg === 'string') : [],
      env: Object.fromEntries(
        (Array.isArray(env) ? env : []).flatMap(item =>
          item && typeof item === 'object' && typeof item.name === 'string' && typeof item.value === 'string'
            ? [[item.name, item.value]]
            : [],
        ),
      ),
    }
  }
  opening = true
  try {
    const sdkModule = await loadSdk()
    models = (await sdkModule.Cursor.models.list({ apiKey: KEY })).slice(0, MAX_MODELS)
    const listed = choices()
    const asked = typeof request.model === 'string' && request.model ? request.model : undefined
    const fallback = listed.find(item => item.isDefault) ?? listed[0]
    if (!asked && !fallback) throw new Refused('no-models', 'Cursor lists no model for this key')
    const next = { cwd, dirs, store, mode, model: selectionOf(asked ?? fallback!.value), mcpServers }
    const agentId = typeof request.agentId === 'string' && request.agentId ? request.agentId : undefined
    session = { ...next, agent: await create(sdkModule, next, agentId) }
    return state()
  } finally {
    opening = false
  }
}

async function configure(request: Record<string, unknown>): Promise<unknown> {
  if (!session) throw new Refused('no-session', 'No session is open')
  if (run || sending) throw new Refused('busy', 'A turn is running')
  if (typeof request.model === 'string' && request.model) session.model = selectionOf(request.model)
  if (typeof request.mode === 'string' && request.mode !== session.mode) {
    if (!MODES[request.mode]) throw new Refused('mode', `Unknown mode ${clip(request.mode, 64)}`)
    const { agent, ...rest } = session
    const sdkModule = await loadSdk()
    // Tools and the sandbox are fixed when the agent is created or resumed: the same agent, closed and opened again.
    agent.close()
    try {
      session = { ...rest, mode: request.mode, agent: await create(sdkModule, { ...rest, mode: request.mode }, agent.agentId) }
    } catch (error) {
      // Back on the mode it had, or no session at all: never an agent on options nobody asked for.
      session = undefined
      session = { ...rest, agent: await create(sdkModule, rest, agent.agentId) }
      throw error
    }
  }
  return state()
}

function toolEvent(message: Extract<SDKMessage, { type: 'tool_call' }>): Record<string, unknown> {
  return {
    event: 'tool',
    callId: clip(message.call_id, 256),
    name: clip(message.name, 200),
    status: message.status,
    ...(message.args !== undefined ? { args: message.args } : {}),
    ...(message.result !== undefined ? { result: message.result } : {}),
  }
}

function isToolUpdate(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && 'type' in value
}

function deltaToolEvent(update: Record<string, unknown>): Record<string, unknown> | undefined {
  const kind = update.type
  if (kind !== 'tool-call-started' && kind !== 'partial-tool-call' && kind !== 'tool-call-completed') return undefined
  const callId = typeof update.callId === 'string' ? update.callId : ''
  if (!callId) return undefined
  const call =
    update.toolCall && typeof update.toolCall === 'object' && !Array.isArray(update.toolCall)
      ? (update.toolCall as Record<string, unknown>)
      : undefined
  const name = typeof call?.name === 'string' && call.name ? call.name : typeof call?.type === 'string' && call.type ? call.type : 'unknown'
  const rawStatus = update.status
  const status =
    rawStatus === 'running' || rawStatus === 'completed' || rawStatus === 'error'
      ? rawStatus
      : kind === 'tool-call-completed'
        ? 'completed'
        : 'running'
  return {
    event: 'tool',
    callId: clip(callId, 256),
    name: clip(name, 200),
    status,
    ...(call && 'args' in call && call.args !== undefined ? { args: call.args } : {}),
    ...(call && 'result' in call && call.result !== undefined ? { result: call.result } : {}),
  }
}

/** The SDK's shell deltas have no call ID. Never guess between concurrent shells. */
class ShellProgress {
  private readonly active = new Set<string>()
  private current?: { id: string; text: string; emitted: number }
  private timer?: NodeJS.Timeout

  tool(tool: Record<string, unknown>): void {
    if (tool.name !== 'shell' || typeof tool.callId !== 'string') return
    if (tool.status !== 'running') {
      if (this.current?.id === tool.callId) this.clear()
      this.active.delete(tool.callId)
    } else if (!this.active.has(tool.callId)) {
      this.clear()
      if (!this.active.size) this.current = { id: tool.callId, text: '', emitted: 0 }
      this.active.add(tool.callId)
    }
  }

  output(event: unknown): void {
    const shell = this.current
    if (!shell || !event || typeof event !== 'object' || shell.text.length >= 65536) return
    const { case: stream, value } = event as { case?: unknown; value?: { data?: unknown } }
    if ((stream !== 'stdout' && stream !== 'stderr') || typeof value?.data !== 'string') return
    // Wait for whole lines so a key split across consecutive deltas is masked before it reaches stdout.
    shell.text += value.data.slice(0, 65536 - shell.text.length)
    if (this.timer || !value.data.includes('\n')) return
    const send = () => {
      this.timer = undefined
      const end = shell.text.lastIndexOf('\n') + 1
      if (end <= shell.emitted) return
      shell.emitted = end
      write({ event: 'output', callId: shell.id, text: shell.text.slice(0, end) })
    }
    if (!shell.emitted) send()
    else this.timer = setTimeout(send, 80).unref()
  }

  clear(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    this.current = undefined
  }
}

async function prompt(request: Record<string, unknown>): Promise<unknown> {
  if (!session) throw new Refused('no-session', 'No session is open')
  if (run || sending) throw new Refused('busy', 'A turn is running')
  const text = typeof request.text === 'string' ? request.text : ''
  const images = (Array.isArray(request.images) ? request.images : []).flatMap(image =>
    image && typeof image === 'object' && typeof image.data === 'string' && typeof image.mimeType === 'string'
      ? [{ data: image.data, mimeType: image.mimeType }]
      : [],
  )
  let streamedText = false
  let streamedThought = false
  const startedTools = new Set<string>()
  const completedTools = new Set<string>()
  const shells = new ShellProgress()
  let streamedSummary = false
  const agent = session.agent
  const model = session.model
  const payload = images.length ? { text, images } : text
  const start = (force: boolean): Promise<Run> => {
    if (request.summarize === true) return agent.summarize()
    return agent.send(payload, {
      model,
      ...(force ? { local: { force: true } } : {}),
      onDelta: ({ update }) => {
        if (!update || typeof update !== 'object') return
        const record = update as Record<string, unknown>
        const kind = record.type
        if (kind === 'shell-output-delta') return shells.output(record.event)
        if (kind === 'summary-started' || kind === 'summary-completed') {
          streamedSummary = true
          write({
            event: 'summary',
            status: kind === 'summary-started' ? 'running' : record.failed ? 'error' : 'completed',
            fallback: record.fallback === true,
          })
          return
        }
        if (kind === 'tool-call-delta') {
          const nested = record.taskUpdate
          if (!isToolUpdate(nested) || typeof record.callId !== 'string' || !record.callId) return
          const item =
            nested.type === 'text-delta' && typeof nested.text === 'string' ? { event: 'text', text: nested.text } : deltaToolEvent(nested)
          if (item) write({ ...item, parent: clip(record.callId, 256) })
          return
        }
        if (kind === 'text-delta' || kind === 'thinking-delta') {
          const piece = record.text
          if (typeof piece !== 'string' || !piece) return
          if (kind === 'text-delta') streamedText = true
          else streamedThought = true
          write({ event: kind === 'text-delta' ? 'text' : 'thinking', text: piece })
          return
        }
        // Real `@cursor/sdk` delivers text, thinking and tool-call updates sequentially through `onDelta` before
        // pushing them to `current.stream()`; emitting tool calls here preserves exact causal order with text deltas.
        const tool = deltaToolEvent(record)
        if (tool && typeof tool.callId === 'string') {
          if (completedTools.has(tool.callId)) return
          if (tool.status === 'running') startedTools.add(tool.callId)
          else completedTools.add(tool.callId)
          shells.tool(tool)
          write(tool)
        }
      },
    })
  }
  sending = true
  cancelSoon = false
  let current: Run
  try {
    try {
      current = await start(false)
    } catch (error) {
      // A previous runner crash, cancel-timeout SIGKILL, or Host restart mid-turn can leave an active run persisted in
      // this session's private store. No in-process run is active here, so recover once by expiring the stale run.
      shells.clear()
      if (
        !isBusyError(error)
        || !session
        || request.summarize === true
        || streamedText
        || streamedThought
        || startedTools.size
        || completedTools.size
      )
        throw error
      if (cancelSoon) return { status: 'cancelled' }
      current = await start(true)
    }
  } finally {
    sending = false
  }
  try {
    run = current
    write({ event: 'run', runId: current.id })
    if (cancelSoon) await current.cancel()
    try {
      for await (const message of current.stream()) {
        if (message.type === 'tool_call') {
          const id = clip(message.call_id, 256)
          if (completedTools.has(id) || (message.status === 'running' && startedTools.has(id))) continue
          const tool = toolEvent(message)
          if (message.status !== 'running') completedTools.add(id)
          shells.tool(tool)
          write(tool)
        } else if (message.type === 'summary') {
          if (!streamedSummary) write({ event: 'summary', status: message.status, fallback: message.fallback === true })
        } else if (message.type === 'usage') write({ event: 'usage', usage: message.usage })
        // Deltas for one channel do not imply every other channel streamed too.
        else if (!streamedText && message.type === 'assistant') {
          const said = message.message.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('')
          if (said) write({ event: 'text', text: said })
        } else if (!streamedThought && message.type === 'thinking' && message.text) write({ event: 'thinking', text: message.text })
      }
    } catch (error) {
      // The run's own result says how it ended; a broken stream only ends the events.
      write({ event: 'notice', message: errorOf(error).message })
    }
    const result = await current.wait()
    shells.clear()
    run = undefined
    const usage = result.usage ?? current.usage
    refreshCost(agent)
    return {
      status: result.status,
      ...(usage ? { usage } : {}),
      ...(result.error ? { error: errorOf(new Error(result.error.message)).message } : {}),
    }
  } finally {
    shells.clear()
    run = undefined
    cancelSoon = false
  }
}

async function cancel(): Promise<unknown> {
  // Settled when the prompt's own answer reports the run as cancelled.
  if (run) await run.cancel()
  else if (sending) cancelSoon = true
  return { cancelling: run !== undefined || sending }
}

async function steer(request: Record<string, unknown>): Promise<unknown> {
  if (!run?.steer) return { outcome: 'promptRequired' }
  const outcome = await run.steer(typeof request.text === 'string' ? request.text : '')
  return { outcome: outcome === 'complete_delivered' ? 'injected' : 'promptRequired' }
}

const HANDLERS: Readonly<Record<string, (request: Record<string, unknown>) => Promise<unknown>>> = {
  hello: () => Promise.resolve({ protocol: 1, key: KEY.length > 0 }),
  open,
  configure,
  prompt,
  cancel,
  steer,
}

async function handle(request: Record<string, unknown>): Promise<void> {
  const id = request.id
  const handler = typeof request.type === 'string' ? HANDLERS[request.type] : undefined
  try {
    if (!handler) throw new Refused('unknown', `Unknown request ${clip(String(request.type), 64)}`)
    write({ id, result: await handler(request) })
  } catch (error) {
    write({ id, error: error instanceof Refused ? { code: error.code, message: error.message } : errorOf(error) })
  }
}

async function shutdown(): Promise<void> {
  const agent = session?.agent
  session = undefined
  if (sending) cancelSoon = true
  if (run) await run.cancel().catch(() => {})
  if (agent) await Promise.race([agent[Symbol.asyncDispose]().catch(() => {}), new Promise(resolve => setTimeout(resolve, 2_000).unref())])
  process.exit(0)
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
lines.on('line', line => {
  if (!line.trim()) return
  let request: unknown
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  if (request && typeof request === 'object' && !Array.isArray(request)) void handle(request as Record<string, unknown>)
})
lines.on('close', () => void shutdown())
