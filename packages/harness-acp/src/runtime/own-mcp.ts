/** The harness's own MCP servers, as its sessions report them or as a read that a person asks for returns them. */
import { randomUUID } from 'node:crypto'
import type { HarnessMcpReport, HarnessOwnMcp } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { runPresetProgram } from '../login.ts'
import { clip } from '../mapping.ts'
import type { ProjectConfig } from '../project-config.ts'
import { MCP_STATUS_METHOD, ownMcpStatus } from '../protocol.ts'
import { RequestTimeout } from '../wires/process.ts'
import type { RuntimeContext } from './context.ts'
import { confirmedLaunch, projectConfig } from './launch.ts'
import { makeTemporaryDirectory, removeTemporaryDirectory } from './tmp-dirs.ts'
import { MCP_READ_MS, type Confirmed, type Launch, type Live } from './types.ts'

/** What reading them uses of the runtime. */
interface OwnMcpReadsHost {
  readonly holds: Map<string, number>
  readonly lifetime: AbortController
  now(): string
  ready(): Promise<void>
  assertOpen(): void
  notify(sessionId?: string): void
  definitionNow(fresh?: boolean): string | undefined
  configHashNow(fresh?: boolean): string | undefined
  currentLaunch(project?: ProjectConfig): Launch
  ensureProcess(key: string, cwd: string, confirmed: Confirmed): Promise<Live>
  discardProcess(key: string): Promise<void>
  enter(counts: Map<string, number>, key: string): void
  leave(counts: Map<string, number>, key: string): void
  publicError(error: unknown, live: Live | undefined): AppError
}

export class OwnMcpReads {
  /** The harness's own MCP servers as it last reported them, for the definition it reported them under. Memory only. */
  private ownMcpState?: { definitionHash: string; configHash?: string; last?: HarnessMcpReport; failed?: { at: string; message: string } }
  /** 读取 of the harness's own MCP servers in progress; a second request shares it. */
  private mcpReading?: Promise<void>

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: OwnMcpReadsHost,
  ) {}

  /** Whether this harness reports its own MCP servers over its protocol or a read-only CLI list (`ownMcpCommand`). */
  reportsOwnMcp(): boolean {
    // Codex's app-server, Claude's SDK (`mcpServerStatus`), and CLI-listed servers (`agy mcp list`).
    return (
      this.context.selection.profile?.wire === 'codex'
      || this.context.selection.profile?.wire === 'claude'
      || this.context.selection.profile?.ownMcpCommand !== undefined
    )
  }

  /** Its own MCP servers as it last reported them for its current definition; undefined when it never reports them. */
  ownMcp(): HarnessOwnMcp | undefined {
    if (!this.reportsOwnMcp()) return undefined
    const state = this.ownMcpState
    // A names-only report describes the CLI configuration. A live session reports its own running servers.
    const known =
      state
      && state.definitionHash === this.host.definitionNow()
      && (!state.last?.namesOnly || state.configHash === this.host.configHashNow())
        ? state
        : undefined
    return {
      ...(this.mcpReading ? { running: true as const } : {}),
      ...(known?.last ? { last: structuredClone(known.last) } : {}),
      ...(known?.failed ? { failed: { ...known.failed } } : {}),
    }
  }

  noteOwnMcp(reported: unknown, via: HarnessMcpReport['via']): void {
    const parsed = ownMcpStatus.safeParse(reported)
    const definitionHash = this.host.definitionNow()
    if (!parsed.success || !definitionHash) return
    const before = this.ownMcpState?.definitionHash === definitionHash ? this.ownMcpState.last : undefined
    // Names alone say less than a session's report: that stays, with its states, until a session reports again.
    if (via === 'read' && parsed.data.namesOnly && before?.via === 'session') {
      delete this.ownMcpState!.failed
      this.host.notify()
      return
    }
    const configHash = via === 'read' && parsed.data.namesOnly ? this.host.configHashNow() : undefined
    this.ownMcpState = {
      definitionHash,
      ...(configHash ? { configHash } : {}),
      last: {
        servers: parsed.data.servers.map(server => ({ ...server, name: clip(this.context.redact(server.name), 128) })),
        at: this.host.now(),
        via,
        ...(parsed.data.truncated ? { truncated: true as const } : {}),
        ...(via === 'read' && parsed.data.namesOnly ? { namesOnly: true as const } : {}),
        ...(parsed.data.hooks ? { hooks: parsed.data.hooks.map(hook => ({ ...hook })) } : {}),
        ...(parsed.data.hooksTruncated ? { hooksTruncated: true as const } : {}),
      },
    }
    this.host.notify()
  }

  /**
   * 读取: the harness's own MCP servers from a process with no session, in a private empty folder, so that no project's
   * configuration is read. The harness may then start the servers it has configured, which is why only a person asks.
   */
  readOwnMcp(options: { before?: () => Promise<void> } = {}): Promise<void> {
    if (this.mcpReading) return this.mcpReading
    const reading = (async () => {
      await this.host.ready()
      this.host.assertOpen()
      if (!this.reportsOwnMcp()) throw new AppError(409, 'mcp-not-reported', `${this.context.agent.name} 不报告自己的 MCP`)
      const { definitionHash } = this.host.currentLaunch()
      const ownCommand = this.context.selection.profile?.ownMcpCommand
      if (ownCommand) {
        await options.before?.()
        this.host.notify()
        try {
          const result = await runPresetProgram(this.context.agent, ownCommand.args, {
            timeoutMs: Math.min(MCP_READ_MS, ownCommand.timeoutMs),
            maxOutput: 256 * 1024,
            ...(ownCommand.env ? { env: ownCommand.env } : {}),
            signal: this.host.lifetime.signal,
          })
          const parsed = result?.code === 0 ? ownCommand.read(result.stdout) : undefined
          if (!parsed || !ownMcpStatus.safeParse(parsed).success)
            throw new AppError(502, 'agent-protocol', `${this.context.agent.name} 的 MCP 状态无效`)
          if (this.host.definitionNow(true) !== definitionHash) return
          this.noteOwnMcp(parsed, 'read')
        } catch (error) {
          if (this.host.definitionNow(true) === definitionHash)
            this.ownMcpState = {
              ...(this.ownMcpState?.definitionHash === definitionHash ? this.ownMcpState : {}),
              definitionHash,
              failed: { at: this.host.now(), message: clip(this.host.publicError(error, undefined).message, 300) },
            }
          throw error
        }
        return
      }
      await options.before?.()
      // One deadline for the whole read, the process's start included.
      const deadline = Date.now() + MCP_READ_MS
      this.host.notify()
      const key = `mcp-read-${randomUUID()}`
      const cwd = await makeTemporaryDirectory(this.context, 'mcp-')
      let answer: unknown
      try {
        const launch = this.host.currentLaunch(await projectConfig(this.context, cwd))
        const live = await this.host.ensureProcess(key, cwd, confirmedLaunch(launch))
        this.host.enter(this.host.holds, key)
        try {
          const left = deadline - Date.now()
          if (left <= 0) throw new RequestTimeout(MCP_STATUS_METHOD)
          answer = await live.wire.request(MCP_STATUS_METHOD, {}, left, this.host.lifetime.signal)
        } catch (error) {
          throw this.host.publicError(error, live)
        } finally {
          this.host.leave(this.host.holds, key)
        }
      } catch (error) {
        if (this.host.definitionNow(true) === definitionHash)
          this.ownMcpState = {
            ...(this.ownMcpState?.definitionHash === definitionHash ? this.ownMcpState : {}),
            definitionHash,
            failed: { at: this.host.now(), message: clip(this.host.publicError(error, undefined).message, 300) },
          }
        throw error
      } finally {
        await this.host.discardProcess(key)
        await removeTemporaryDirectory(this.context, cwd).catch(() => {})
      }
      if (this.host.definitionNow(true) !== definitionHash) return
      if (!ownMcpStatus.safeParse(answer).success) throw new AppError(502, 'agent-protocol', `${this.context.agent.name} 的 MCP 状态无效`)
      this.noteOwnMcp(answer, 'read')
    })().finally(() => {
      if (this.mcpReading === reading) this.mcpReading = undefined
      this.host.notify()
    })
    this.mcpReading = reading
    return reading
  }
}
