/** What an `AgentRuntime` was built with, for the code that reads nothing else, and the names and modes read from it. */
import type { SessionConfigOption } from '@latch-code/protocol'
import type { HarnessHostOptions } from '@latch-code/sdk'
import { clip } from '../mapping.ts'
import type { ProfileSelection } from '../permission.ts'
import type { AcpPermissionProfile } from '../profiles/index.ts'
import type { AgentRecord, ResolvedOptions } from '../types.ts'
import type { AcpTask } from './types.ts'

/** The configuration of one `AgentRuntime`. Nothing here changes after its constructor. */
export interface RuntimeContext {
  readonly agent: AgentRecord
  readonly options: HarnessHostOptions
  readonly limits: ResolvedOptions
  readonly selection: ProfileSelection
  readonly profile: AcpPermissionProfile | undefined
  readonly redact: (text: string) => string
  readonly clock: () => number
  readonly workspaceRoot: string
}

/** The name of whoever reads the profile's project configuration. */
export function harnessName(ctx: RuntimeContext): string {
  return ctx.selection.preset?.name ?? ctx.agent.name
}

/** Names can change without restarting the process. Never attribute a removed account's messages to the owner. */
export function accountName(ctx: RuntimeContext, id = ctx.agent.id): string {
  const name = ctx.limits.accounts?.binding(id)?.name ?? (id === ctx.agent.id ? ctx.agent.name : harnessName(ctx))
  return clip(ctx.redact(name), 80)
}

export function expectedMode(ctx: RuntimeContext, task: AcpTask): string | undefined {
  return task.acp.expectedMode ?? ctx.profile?.expectedMode
}

/** The person chose this mode in Latch: every prompt from now on goes out in it. `had`: the one it takes the place of. */
export function chooseMode(task: AcpTask, mode: string, had: string | undefined): void {
  if (had !== undefined && had !== mode) task.acp.modeBefore = had
  task.acp.expectedMode = mode
  delete task.acp.modeLimit
}

export function isModeOption(task: AcpTask, option: SessionConfigOption): boolean {
  return option.category === 'mode' || (task.acp.configSource === 'legacy' && option.id === 'mode')
}

export function modeOption(task: AcpTask): SessionConfigOption | undefined {
  return task.config?.find(item => isModeOption(task, item))
}

/** The tier of the mode the session is in now, when Latch knows it. */
export function modeTier(ctx: RuntimeContext, task: AcpTask) {
  const mode = modeOption(task)?.currentValue ?? expectedMode(ctx, task)
  return mode === undefined ? undefined : ctx.profile?.modeTiers?.[mode]
}

/** Its options come from a wire of Latch's own, whose `latch/…` marks (a greyed mode) Latch shows. */
export function latchMarks(ctx: RuntimeContext): boolean {
  return ctx.selection.profile?.wire === 'codex'
}

/** Options of the harness's own that Latch never reads, offers or sets (`HarnessProfile.hiddenConfig`). */
export function hiddenConfig(ctx: RuntimeContext): readonly string[] {
  return ctx.selection.profile?.hiddenConfig ?? []
}
