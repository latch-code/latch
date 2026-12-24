/** What `pnpm harness:record` does once it has read its arguments, kept apart from the command so tests run it around the fake agent. */
import { basename } from 'node:path'
import { runsPresetFallback, type AgentPreset } from '@latch-code/protocol'
import { redactSecrets } from '@latch-code/core/node-kit'
import { RECORD_TEE, recordHarness, type RecordInput, type Recording } from '@latch-code/testkit'
import { createAcpAgentPlugin, type AgentRecord } from '../../src/index.ts'
import { selectProfile } from '../../src/permission.ts'
import { activate, openBridge, probeDefinition } from './replay.ts'

type Cleanups = Array<() => Promise<void> | void>

/** A preset's definition around a program that is not its own, as the driver sees the tee. */
const around = (preset: AgentPreset, definition: Pick<AgentRecord, 'command' | 'args' | 'env'>): AgentRecord => ({
  id: preset.id,
  name: preset.name,
  presetId: preset.id,
  enabled: true,
  ...definition,
})

/**
 * The program a recording starts for a preset. The driver talks to the tee as it talks to any command that is not the
 * preset's own: in ACP, with the adapter's profile where the preset has an adapter. So the adapter is what gets recorded,
 * with the variables that profile sets; a preset that only speaks a protocol of its own has no ACP frames to record.
 */
export function recordTarget(preset: AgentPreset): { command: string; args: string[]; keep: string[] } | { skip: string } {
  const tee = { command: process.execPath, args: [RECORD_TEE], env: {} }
  const profile = selectProfile(around(preset, tee)).profile
  if (profile?.wire) return { skip: `${preset.name} 说的是它自己的协议，没有 ACP 帧可录` }
  const route = runsPresetFallback(preset, basename(tee.command), tee.args) ? preset.fallback! : preset
  return {
    command: route.command,
    args: route.args,
    keep: [...Object.keys(profile?.permission.defaultEnv ?? {}), ...Object.keys(profile?.permission.programEnv ?? {})],
  }
}

/** Records one scenario of a preset from the program at `command`, through the real driver and its launch test. */
export function recordPreset(input: {
  preset: AgentPreset
  scenario: string
  /** Where the program was found. */
  command: string
  target: { args: string[]; keep: string[] }
  outDir: string
  env?: Record<string, string>
  homeFiles?: Record<string, string>
  cleanups: Cleanups
  /** Tests only: what records in place of `recordHarness`, which needs the macOS sandbox. */
  record?: (input: RecordInput) => Promise<Recording>
}): Promise<Recording> {
  const { preset, cleanups } = input
  return (input.record ?? recordHarness)({
    harness: preset.id,
    scenario: input.scenario,
    command: input.command,
    args: input.target.args,
    ...(input.env ? { env: input.env } : {}),
    ...(input.homeFiles ? { homeFiles: input.homeFiles } : {}),
    keep: input.target.keep,
    outDir: input.outDir,
    redact: redactSecrets,
    open: async ({ definition, dataDir, workspace, tmpRoot }) =>
      openBridge(await activate(createAcpAgentPlugin(around(preset, definition)), cleanups), { dataDir, workspace, tmpRoot }, cleanups),
    probe: ({ definition, dataDir, workspace }) => probeDefinition(around(preset, definition), { dataDir, workspace }),
  })
}
