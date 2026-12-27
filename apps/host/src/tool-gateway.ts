// The Host's tool gateway: a Unix socket in a 0700 directory of the Host's runtime directory, through which an external
// harness's `latch-browser` MCP server reaches the browser tools. It forwards only listing and calling tools, each
// request carrying an `lbt1.` token that one agent process holds, handed over in a 0600 file next to the socket that the
// server deletes once read; a page cannot reach a Unix socket, and the token is no device credential. See docs/ARCHITECTURE.md (工具网关).
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, openSync, rmSync, writeSync } from 'node:fs'
import { chmod, lstat, mkdir, rm, unlink } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname, join } from 'node:path'
import type { AgentSkillBody, ComputerCallShape, TaskSummary } from '@latch-code/protocol'
import {
  AppError,
  type McpServerLease,
  type McpStartFailure,
  type ToolGateway,
  type ToolGatewayCallContext,
  type ToolGatewayLease,
} from '@latch-code/sdk'

const TOKEN_PREFIX = 'lbt1.'
/** A request line: a tool's arguments are small; anything longer ends the connection. */
const MAX_REQUEST_BYTES = 256 * 1024
// Each `latch-mcp` bridge holds one connection for its process's life; `latch-browser` connects per call.
const MAX_CONNECTIONS = 512
/** Calls one connection may have in flight. */
const MAX_INFLIGHT = 8
/** The longest path a Unix socket may have on macOS, without its terminating byte. */
export const MAX_SOCKET_PATH = 103

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')
/** Revoked tokens remembered for their reason, so the agent hears why; the oldest go first. */
const MAX_REVOKED = 256
const REFUSED = 'The Latch tool token is not valid; the browser tools are unavailable in this process.'
const ARCHIVED =
  '这个会话归档过，这个 Agent 进程的浏览器工具已停用；会话恢复（Agent 进程重新启动）后再试。This session was archived: the browser tools come back when the session resumes on a new agent process.'

/**
 * Why a gateway call of `summary`'s session is refused before anything else, or undefined: only a session of a project
 * (not archived, personal or chat-only), including a helper's own workspace, on an ACP harness at full access (L3),
 * during a turn that is running and not being stopped.
 */
export function gatewayRefusal(
  summary: Pick<TaskSummary, 'personal' | 'agent' | 'generalChat' | 'archived' | 'mode' | 'status'> | undefined,
  trust: { kind: string; level: string } | undefined,
  turn: ToolGatewayCallContext['turn'],
): 'no-project' | 'not-full-access' | 'no-turn' | 'stopping' | undefined {
  if (!summary || summary.personal || summary.mode === 'chat' || summary.archived) return 'no-project'
  if (trust?.kind !== 'acp' || trust.level !== 'L3') return 'not-full-access'
  if (turn === 'stopping') return 'stopping'
  if (turn !== 'running' || (summary.status !== 'running' && summary.status !== 'waiting-approval')) return 'no-turn'
  return undefined
}

/** A tool as MCP lists it. */
export interface GatewayTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** A tool call's answer in MCP's shape. */
export interface GatewayResult {
  content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/png' }>
  isError?: boolean
  /** The call may have acted and nobody knows: never sent to the server, it makes `settled()` say so. */
  unknown?: true
}

export interface GatewayCall {
  sessionId: string
  tool: string
  args: Record<string, unknown>
  signal: AbortSignal
  context: ToolGatewayCallContext
}

/** One `latch-mcp` bridge's binding, as the Host's MCP handlers see it. */
export interface McpBinding {
  /** Random, for this binding alone. */
  id: string
  sessionId: string
  serverId: string
  /** The definition the session was given; a call is refused once it changed. */
  specHash: string
  /** The session's main folder. */
  cwd: string
  /** The session's Agent and project, for the server's 「用在」 at each call. */
  agentId?: string
  projectId?: string
}

/**
 * What a bridge's server runs as, and the tools switched off; or, for a remote address, only that it is one: the bridge
 * then relays to the Host (`mcp/remote`), which is the server's client, and starts nothing.
 */
export type McpLaunchReply =
  | {
      command: string
      args: string[]
      env: Record<string, string>
      cwd: string
      disabledTools: string[]
      /** A server that keeps new tools off: the tools that are not new. */
      knownTools?: string[]
      /** Latch's own text for the agent, given at `initialize` in place of the server's `instructions`. */
      instructions?: string
      /** `prepend`: Latch's text comes before the server's own, unchanged, instead of replacing it. */
      instructionsMode?: 'replace' | 'prepend'
      /** 「操控这台 Mac」: each `mcp/call` carries the call's shape (`ComputerCallShape`) for the Host to check. */
      shapes?: true
      /** Per tool switched off: a few words after the refusal, saying what to do instead. */
      offHints?: Record<string, string>
    }
  | { remote: true; disabledTools: string[] }

/** What a bridge relays to a remote server through the Host. */
export type McpRemoteMethod = 'initialize' | 'tools/list' | 'tools/call'

const MCP_FAILURES = new Set<McpStartFailure>([
  'spawn-failed',
  'exited',
  'timeout',
  'protocol',
  'list-failed',
  'output-too-large',
  'auth-required',
  'unreachable',
  'refused',
])
const MCP_RESULTS = new Set(['ok', 'error', 'cancelled', 'failed'])

/** The Host's side of Latch's MCP servers; see docs/MCP.md. */
export interface McpGatewayHandlers {
  /** The servers a session gets now. */
  select(input: {
    sessionId: string
    agentId?: string
    projectId?: string
  }): Promise<Array<{ serverId: string; name: string; specHash: string; skill?: AgentSkillBody }>>
  /** The launch, with the server's secrets in `env`; rejects when the server is gone, off or changed. */
  launch(binding: McpBinding): Promise<McpLaunchReply>
  /** What the bridge saw when it started the server. */
  report(binding: McpBinding, report: { ok: true; tools: string[] } | { ok: false; reason: McpStartFailure }): void
  /**
   * Before a call is sent to the server: its audit record. Rejects, with words for the agent, when it must not go. `device`:
   * a simulator's UDID the call names (「Xcode」). A launch that asked for shapes sends each call's (`ComputerCallShape`,
   * 「操控这台 Mac」); a malformed one arrives as `{ form: 'unknown' }`.
   */
  callStarted(binding: McpBinding, tool: string, device?: string, shape?: ComputerCallShape): Promise<string>
  /**
   * Before a local command's bridge forwards `prompts/get`: its audit record (`mcp.prompt.got`). Rejects, with words for
   * the agent, when it must not go. The bridge forwards it itself; the gateway never sees arguments or the text.
   */
  promptStarted?(binding: McpBinding, prompt: string): Promise<void>
  /** After it: the outcome and how long it took. */
  callEnded(binding: McpBinding, callId: string, result: 'ok' | 'error' | 'cancelled' | 'failed', ms: number): void
  /**
   * A remote server's message, relayed by its bridge: the Host is the client, checks the binding as for a call, audits
   * a `tools/call` before it is sent and answers with the server's result, secrets masked. Rejects, with words for the
   * agent, when it must not go or the server failed (`McpRemoteError` names the reason).
   */
  remote?(binding: McpBinding, method: McpRemoteMethod, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown>
  /** The binding ended: its process went, or the server was removed, switched off or changed. */
  closed(binding: McpBinding): void
}

export interface ToolGatewayOptions {
  socketPath: string
  /** At process start: a full lease, no lease, or a lease restricted to these tools for its entire lifetime. */
  admits?(sessionId: string, options?: { canAttachLater?: boolean }): boolean | readonly string[]
  /** Whether an unleased session now holds newly bound Host tools (e.g. a later-turn conversation reference) requiring reload. */
  needsAttachment?(sessionId: string): boolean
  /** The listing takes the binding's session; without it this is the fixed set of names allowed on the wire. */
  tools(sessionId?: string): GatewayTool[]
  /** One call; the Host classifies, audits and runs it. Never rejects with the token or the arguments in its words. */
  call(input: GatewayCall): Promise<GatewayResult>
  /** Latch's MCP servers, through `latch-mcp` bridges; without it a session gets none. */
  mcp?: McpGatewayHandlers
  log?(text: string): void
}

interface Binding {
  /** An assistant-only lease cannot call other gateway tools, even if it knows their names. */
  onlyTools?: readonly string[]
  sessionId: string
  describe?: (tool: string, args: Record<string, unknown>) => ToolGatewayCallContext
  /** Calls in flight with this token. */
  calls: Set<AbortController>
  closed: boolean
  /** A call ended with its result unknown since `settled()` last answered. */
  unknown: boolean
  /** Who waits for the calls to end. */
  idle: Set<() => void>
  tokenFile: string
  /** A `latch-mcp` bridge's binding; absent for `latch-browser`. */
  mcp?: McpBinding & {
    onFailed?: (name: string, reason: McpStartFailure) => void
    name: string
    launched: boolean
    /** Set only once the launch answered that the server is remote: before it (or after a refused launch) no relay. */
    remoteReady?: boolean
    localReady?: boolean
  }
  /** A bridge's connections that used this token: ended with it, so the bridge stops its server. */
  sockets: Set<Socket>
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

const SHAPE_KEYS = new Set(['form', 'steps', 'stepCount', 'launch', 'screenshotFile', 'latchName', 'pids'])
const SHAPE_TOOL = /^[a-z_]{1,40}$/u

/**
 * A call's shape as a bridge sent it, checked field by field; anything else in it, or of another type, reads as a form
 * not understood, which the Host refuses.
 */
function readShape(value: unknown): ComputerCallShape {
  const unknown: ComputerCallShape = { form: 'unknown' }
  if (!isPlainObject(value) || Object.keys(value).some(key => !SHAPE_KEYS.has(key))) return unknown
  const shape: ComputerCallShape = {}
  // A form not read still says what it named (pids, Latch), so the Host can give the agent the right reason.
  if (value.form !== undefined) {
    if (value.form !== 'unknown') return unknown
    shape.form = 'unknown'
  }
  if (value.steps !== undefined) {
    if (
      !Array.isArray(value.steps)
      || value.steps.length > 32
      || !value.steps.every(tool => typeof tool === 'string' && SHAPE_TOOL.test(tool))
    )
      return unknown
    shape.steps = value.steps as string[]
  }
  if (value.stepCount !== undefined) {
    if (typeof value.stepCount !== 'number' || !Number.isInteger(value.stepCount) || value.stepCount < 1 || value.stepCount > 64)
      return unknown
    shape.stepCount = value.stepCount
  }
  if (value.launch !== undefined) {
    if (value.launch !== 'ok' && value.launch !== 'refused') return unknown
    shape.launch = value.launch
  }
  for (const flag of ['screenshotFile', 'latchName'] as const) {
    if (value[flag] === undefined) continue
    if (value[flag] !== true) return unknown
    shape[flag] = true
  }
  if (value.pids !== undefined) {
    if (!Array.isArray(value.pids) || value.pids.length > 64 || !value.pids.every(pid => Number.isSafeInteger(pid))) return unknown
    shape.pids = value.pids as number[]
  }
  return shape
}

export class ToolGatewayServer implements ToolGateway {
  private server: Server | undefined
  /** SHA-256 of each live token → what it is bound to. The token itself is never kept. */
  private readonly bindings = new Map<string, Binding>()
  /** Non-MCP (`latch-browser`) live bindings indexed by `sessionId` for O(1), zero-allocation lease checks on detail reads. */
  private readonly toolBindingsBySession = new Map<string, Set<Binding>>()
  /** SHA-256 of tokens revoked because their session was archived. */
  private readonly archived = new Set<string>()
  private readonly sockets = new Set<Socket>()

  constructor(private readonly options: ToolGatewayOptions) {}

  toolLeaseState(sessionId: string, tool: string): 'granted' | 'denied' | 'none' {
    const set = this.toolBindingsBySession.get(sessionId)
    if (!set) return 'none'
    let seen = false
    for (const binding of set) {
      if (binding.closed) continue
      if (!binding.onlyTools || binding.onlyTools.includes(tool)) return 'granted'
      seen = true
    }
    return seen ? 'denied' : 'none'
  }

  hasToolLease(sessionId: string, tool?: string): boolean {
    const set = this.toolBindingsBySession.get(sessionId)
    if (!set) return false
    for (const binding of set) {
      if (!binding.closed && (!binding.onlyTools || (tool !== undefined && binding.onlyTools.includes(tool)))) return true
    }
    return false
  }

  needsAttachment(sessionId: string): boolean {
    return !this.toolBindingsBySession.has(sessionId) && this.options.needsAttachment?.(sessionId) === true
  }

  get listening(): boolean {
    return this.server !== undefined
  }

  /** Listens on the socket: its directory made 0700, a stale socket replaced, the socket 0600. */
  async start(): Promise<void> {
    const { socketPath } = this.options
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) throw new AppError(500, 'tool-gateway-path-too-long', '工具网关的套接字路径过长')
    const directory = dirname(socketPath)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AppError(500, 'tool-gateway-insecure', '工具网关的目录不安全')
    await chmod(directory, 0o700)
    try {
      if ((await lstat(socketPath)).isSocket()) await unlink(socketPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const server = createServer(socket => this.accept(socket))
    server.maxConnections = MAX_CONNECTIONS
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen({ path: socketPath, exclusive: true }, () => {
        server.off('error', reject)
        resolve()
      })
    })
    server.on('error', error => {
      this.options.log?.(`工具网关监听异常：${error.message}`)
    })
    await chmod(socketPath, 0o600)
    this.server = server
  }

  /** Stops listening, revokes every token and stops their calls, and removes the socket's directory. */
  async close(): Promise<void> {
    for (const binding of this.bindings.values()) this.end(binding)
    this.bindings.clear()
    this.toolBindingsBySession.clear()
    const server = this.server
    this.server = undefined
    for (const socket of this.sockets) socket.destroy()
    if (server) await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dirname(this.options.socketPath), { recursive: true, force: true })
  }

  open(input: { sessionId: string; canAttachLater?: boolean; describe?: Binding['describe'] }): ToolGatewayLease | undefined {
    if (!this.server) throw new AppError(503, 'tool-gateway-unavailable', 'Latch 的工具网关没有运行')
    const allowed =
      this.options.admits?.(input.sessionId, input.canAttachLater !== undefined ? { canAttachLater: input.canAttachLater } : undefined)
      ?? true
    if (allowed === false) return undefined
    const { token, hash, binding } = this.bind({
      sessionId: input.sessionId,
      ...(allowed === true ? {} : { onlyTools: allowed }),
      ...(input.describe ? { describe: input.describe } : {}),
    })
    return {
      socketPath: this.options.socketPath,
      tokenFile: binding.tokenFile,
      token,
      ...(allowed === true ? {} : { limited: true as const }),
      active: () => this.bindings.get(hash) === binding && !binding.closed,
      cancel: () => {
        for (const call of binding.calls) call.abort()
      },
      settled: () =>
        new Promise(resolve => {
          const done = () => {
            binding.idle.delete(done)
            const resultUnknown = binding.unknown
            binding.unknown = false
            resolve({ resultUnknown })
          }
          if (!binding.calls.size) done()
          else binding.idle.add(done)
        }),
      close: () => this.release(hash, binding),
    }
  }

  async openMcp(input: Parameters<NonNullable<ToolGateway['openMcp']>>[0]): Promise<McpServerLease[]> {
    const handlers = this.options.mcp
    if (!this.server || !handlers) return []
    const chosen = await handlers.select({
      sessionId: input.sessionId,
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
    })
    return chosen.map(server => {
      const { token, hash, binding } = this.bind({
        sessionId: input.sessionId,
        mcp: {
          id: randomBytes(12).toString('hex'),
          sessionId: input.sessionId,
          serverId: server.serverId,
          specHash: server.specHash,
          cwd: input.cwd,
          ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
          ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
          name: server.name,
          launched: false,
          ...(input.onFailed ? { onFailed: input.onFailed } : {}),
        },
      })
      return {
        name: server.name,
        socketPath: this.options.socketPath,
        tokenFile: binding.tokenFile,
        token,
        ...(server.skill ? { skill: server.skill } : {}),
        close: () => this.release(hash, binding),
      }
    })
  }

  /**
   * Ends one session's bridges to a server (停 in the session): their server's process group stops and the agent keeps
   * running without it. Returns how many ended.
   */
  revokeMcpIn(sessionId: string, serverId: string): number {
    let ended = 0
    for (const [hash, binding] of this.bindings)
      if (binding.sessionId === sessionId && binding.mcp?.serverId === serverId) {
        this.release(hash, binding)
        ended++
      }
    return ended
  }

  /** Ends every bridge of a server: it was removed, switched off or changed. Their agents keep running without it. */
  revokeMcp(serverId: string): void {
    for (const [hash, binding] of this.bindings) if (binding.mcp?.serverId === serverId) this.release(hash, binding)
  }

  private release(hash: string, binding: Binding): void {
    if (this.bindings.get(hash) === binding) this.bindings.delete(hash)
    this.end(binding)
  }

  private bind(input: Pick<Binding, 'sessionId' | 'describe' | 'mcp' | 'onlyTools'>): { token: string; hash: string; binding: Binding } {
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const hash = hashOf(token)
    // The token goes to the server in a file only this user reads, created here and nowhere else; the server deletes it
    // once read. Never in an argument or the environment, which `ps` shows.
    const tokenFile = join(dirname(this.options.socketPath), `${randomBytes(16).toString('hex')}.lbt`)
    const fd = openSync(tokenFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      writeSync(fd, token)
    } finally {
      closeSync(fd)
    }
    const binding: Binding = {
      sessionId: input.sessionId,
      ...(input.onlyTools ? { onlyTools: input.onlyTools } : {}),
      ...(input.describe ? { describe: input.describe } : {}),
      ...(input.mcp ? { mcp: input.mcp } : {}),
      calls: new Set(),
      closed: false,
      unknown: false,
      idle: new Set(),
      tokenFile,
      sockets: new Set(),
    }
    this.bindings.set(hash, binding)
    if (!binding.mcp) {
      let set = this.toolBindingsBySession.get(binding.sessionId)
      if (!set) this.toolBindingsBySession.set(binding.sessionId, (set = new Set()))
      set.add(binding)
    }
    return { token, hash, binding }
  }

  /**
   * Revokes every token of the session: it was archived or deleted. An archived session's agent process, should it run
   * on, is told the tools come back when the session resumes on a new process.
   */
  revokeSession(sessionId: string, why: 'archived' | 'deleted'): void {
    for (const [hash, binding] of this.bindings)
      if (binding.sessionId === sessionId) {
        this.bindings.delete(hash)
        this.end(binding)
        if (why === 'archived') {
          this.archived.add(hash)
          if (this.archived.size > MAX_REVOKED) this.archived.delete(this.archived.values().next().value!)
        }
      }
  }

  private end(binding: Binding): void {
    const first = !binding.closed
    binding.closed = true
    if (!binding.mcp) {
      const set = this.toolBindingsBySession.get(binding.sessionId)
      if (set) {
        set.delete(binding)
        if (!set.size) this.toolBindingsBySession.delete(binding.sessionId)
      }
    }
    for (const call of binding.calls) call.abort()
    rmSync(binding.tokenFile, { force: true })
    // A bridge whose connection ends stops its server's whole process group. (`latch-browser` keeps its connection and
    // hears why at its next request.)
    for (const socket of binding.sockets) socket.destroy()
    binding.sockets.clear()
    if (first && binding.mcp) this.options.mcp?.closed(binding.mcp)
  }

  private settle(binding: Binding): void {
    if (binding.calls.size) return
    for (const done of [...binding.idle]) done()
  }

  private binding(token: unknown): Binding | undefined {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX) || token.length !== TOKEN_PREFIX.length + 43) return undefined
    const binding = this.bindings.get(hashOf(token))
    return binding && !binding.closed ? binding : undefined
  }

  /**
   * A `latch-mcp` bridge's request: its launch (once per token), its report, and the record before and after each tool
   * call. The bridge forwards the call itself, to the server it started; the gateway never sees arguments or results.
   */
  private mcpRequest(
    binding: Binding,
    mcp: NonNullable<Binding['mcp']>,
    id: string | number,
    method: unknown,
    params: unknown,
    reply: (message: Record<string, unknown>) => void,
    refuse: (id: unknown, code: number, message: string) => void,
    remoteCalls: Map<string, AbortController>,
  ): void {
    const handlers = this.options.mcp
    const args = isPlainObject(params) ? params : {}
    if (!handlers) return refuse(id, -32601, 'Method not found')
    if (method === 'mcp/launch') {
      if (mcp.launched) return refuse(id, -32000, 'This server was started already.')
      mcp.launched = true
      void handlers.launch(mcp).then(
        launch => {
          if (binding.closed) return refuse(id, -32001, REFUSED)
          if ('remote' in launch && launch.remote === true) mcp.remoteReady = true
          else mcp.localReady = true
          reply({ id, result: launch })
        },
        error => refuse(id, -32000, error instanceof AppError ? error.message : 'The server cannot start now.'),
      )
      return
    }
    if (method === 'mcp/report') {
      if (args.ok === true && Array.isArray(args.tools)) {
        const tools = args.tools.filter((tool): tool is string => typeof tool === 'string' && tool.length <= 128).slice(0, 256)
        handlers.report(mcp, { ok: true, tools })
      } else if (args.ok === false && MCP_FAILURES.has(args.reason as McpStartFailure)) {
        const reason = args.reason as McpStartFailure
        handlers.report(mcp, { ok: false, reason })
        mcp.onFailed?.(mcp.name, reason)
      }
      return reply({ id, result: {} })
    }
    if (method === 'mcp/call') {
      if (typeof args.tool !== 'string' || !args.tool || args.tool.length > 128) return refuse(id, -32602, 'Invalid tool.')
      if (binding.calls.size >= MAX_INFLIGHT * 4) return refuse(id, -32000, 'Too many calls at once.')
      // A simulator's UDID the call names, as the bridge read it; anything else is dropped.
      const device =
        typeof args.device === 'string' && /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/u.test(args.device)
          ? args.device
          : undefined
      const shape = args.shape === undefined ? undefined : readShape(args.shape)
      void handlers.callStarted(mcp, args.tool, device, shape).then(
        callId => (binding.closed ? refuse(id, -32001, REFUSED) : reply({ id, result: { callId } })),
        error => refuse(id, -32000, error instanceof AppError ? error.message : 'The call cannot be made now.'),
      )
      return
    }
    if (method === 'mcp/prompt') {
      if (!handlers.promptStarted) return refuse(id, -32601, 'Method not found')
      if (typeof args.prompt !== 'string' || !args.prompt || args.prompt.length > 256) return refuse(id, -32602, 'Invalid prompt.')
      // Only a local command this bridge started: a remote server's prompts are not relayed.
      if (!mcp.localReady) return refuse(id, -32000, 'This server was not started.')
      void handlers.promptStarted(mcp, args.prompt).then(
        () => (binding.closed ? refuse(id, -32001, REFUSED) : reply({ id, result: {} })),
        error => refuse(id, -32000, error instanceof AppError ? error.message : 'The prompt cannot be fetched now.'),
      )
      return
    }
    if (method === 'mcp/remote') {
      const relayed = args.method
      if (!handlers.remote || (relayed !== 'initialize' && relayed !== 'tools/list' && relayed !== 'tools/call'))
        return refuse(id, -32601, 'Method not found')
      // Only after a launch that succeeded (its start on record) and said the server is remote.
      if (!mcp.remoteReady) return refuse(id, -32000, 'This server was not started.')
      if (binding.calls.size >= MAX_INFLIGHT * 4) return refuse(id, -32000, 'Too many calls at once.')
      const controller = new AbortController()
      binding.calls.add(controller)
      const key = `${typeof id}:${id}`
      remoteCalls.set(key, controller)
      void handlers
        .remote(mcp, relayed, isPlainObject(args.params) ? args.params : {}, controller.signal)
        .then(
          result => (binding.closed ? refuse(id, -32001, REFUSED) : reply({ id, result })),
          (error: unknown) => {
            const reason = error && typeof error === 'object' && 'reason' in error ? (error as { reason?: unknown }).reason : undefined
            if (relayed === 'initialize' && MCP_FAILURES.has(reason as McpStartFailure)) mcp.onFailed?.(mcp.name, reason as McpStartFailure)
            // Only the Host's own words: an AppError's, or a remote failure's fixed sentence.
            const own = error instanceof AppError || (error instanceof Error && error.name === 'McpRemoteError')
            refuse(id, -32000, own ? (error as Error).message : 'The call cannot be made now.')
          },
        )
        .finally(() => {
          remoteCalls.delete(key)
          binding.calls.delete(controller)
          this.settle(binding)
        })
      return
    }
    if (method === 'mcp/cancel') {
      const target = args.id
      if (typeof target === 'number' || typeof target === 'string') remoteCalls.get(`${typeof target}:${target}`)?.abort()
      return reply({ id, result: {} })
    }
    if (method === 'mcp/called') {
      const ms = typeof args.ms === 'number' && Number.isFinite(args.ms) ? Math.max(0, Math.min(Math.round(args.ms), 86_400_000)) : 0
      if (typeof args.callId === 'string' && MCP_RESULTS.has(args.result as string))
        handlers.callEnded(mcp, args.callId, args.result as 'ok' | 'error' | 'cancelled' | 'failed', ms)
      return reply({ id, result: {} })
    }
    refuse(id, -32601, 'Method not found')
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket)
    /** This connection's calls by request ID. */
    const inflight = new Map<unknown, AbortController>()
    /** A bridge's relayed remote calls on this connection, by its request ID. */
    const remoteCalls = new Map<string, AbortController>()
    let buffer = ''
    const reply = (message: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`)
    }
    const refuse = (id: unknown, code: number, message: string) => reply({ id: id ?? null, error: { code, message } })
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES && !buffer.includes('\n')) {
        socket.destroy()
        return
      }
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        if (Buffer.byteLength(line) > MAX_REQUEST_BYTES) {
          socket.destroy()
          return
        }
        let request: unknown
        try {
          request = JSON.parse(line)
        } catch {
          // Not this protocol (an HTTP request, say): nothing is answered and the connection ends.
          socket.destroy()
          return
        }
        if (!isPlainObject(request)) {
          socket.destroy()
          return
        }
        const { id, token, method, params } = request
        if (typeof id !== 'number' && typeof id !== 'string') {
          socket.destroy()
          return
        }
        // The token is checked on every request: one that was revoked meanwhile is refused, and the connection ends.
        const binding = this.binding(token)
        if (!binding) {
          refuse(id, -32001, typeof token === 'string' && this.archived.has(hashOf(token)) ? ARCHIVED : REFUSED)
          socket.end()
          return
        }
        if (binding.mcp) {
          binding.sockets.add(socket)
          this.mcpRequest(binding, binding.mcp, id, method, params, reply, refuse, remoteCalls)
          continue
        }
        if (method === 'cancel') {
          inflight.get(id)?.abort()
          continue
        }
        if (method === 'tools/list') {
          const listed = this.options.tools(binding.sessionId).filter(tool => !binding.onlyTools || binding.onlyTools.includes(tool.name))
          reply({ id, result: { tools: listed } })
          continue
        }
        if (method !== 'tools/call') {
          refuse(id, -32601, 'Method not found')
          continue
        }
        if (inflight.size >= MAX_INFLIGHT || inflight.has(id)) {
          refuse(id, -32000, 'Too many calls at once.')
          continue
        }
        const name = isPlainObject(params) ? params.name : undefined
        const args = isPlainObject(params) ? (params.arguments ?? {}) : undefined
        if (
          typeof name !== 'string'
          || (binding.onlyTools && !binding.onlyTools.includes(name))
          || !this.options.tools().some(tool => tool.name === name)
          || !isPlainObject(args)
        ) {
          refuse(id, -32602, 'Unknown tool or invalid arguments.')
          continue
        }
        const controller = new AbortController()
        inflight.set(id, controller)
        binding.calls.add(controller)
        void (async () => {
          let result: GatewayResult
          try {
            const context = binding.describe?.(name, args) ?? {}
            result = await this.options.call({ sessionId: binding.sessionId, tool: name, args, signal: controller.signal, context })
          } catch (error) {
            this.options.log?.(`工具网关的调用失败：${error instanceof AppError ? error.code : 'error'}`)
            result = { content: [{ type: 'text', text: '浏览器调用失败。' }], isError: true }
          } finally {
            inflight.delete(id)
            binding.calls.delete(controller)
          }
          const { unknown, ...answer } = result
          if (unknown) binding.unknown = true
          this.settle(binding)
          reply({ id, result: answer })
        })()
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => {
      this.sockets.delete(socket)
      for (const binding of this.bindings.values()) binding.sockets.delete(socket)
      // The server went away: its calls stop.
      for (const controller of inflight.values()) controller.abort()
      inflight.clear()
      for (const controller of remoteCalls.values()) controller.abort()
      remoteCalls.clear()
    })
  }
}
