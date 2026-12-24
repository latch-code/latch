/** What `pnpm harness:record` does once it has read its arguments, kept apart from the command so tests run it around the fake agent. */
import { mkdir, rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { runsPresetFallback, type AgentPreset } from '@latch-code/protocol'
import { redactSecrets } from '@latch-code/core/node-kit'
import { RECORD_TEE, recordHarness, type RecordInput, type Recording } from '@latch-code/testkit'
import { createAcpAgentPlugin, type AgentRecord } from '../../src/index.ts'
import { selectProfile } from '../../src/permission.ts'
import { readInitializeAnswer } from './handshake-answer.ts'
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
    readInitialize: readInitializeAnswer,
  })
}

export interface HandshakeRow {
  preset: string
  /** The program as a person would type it. */
  command: string
  /** As the agent's `initialize` answer said it. */
  version?: string
  result: string
  /** Where the transcript went. */
  path?: string
  /** The program is installed and its handshake could not be recorded. */
  failed?: true
}

/**
 * Records the handshake of every preset whose program `find` locates, one after another, and says what became of each.
 * Transcripts go to `<outDir>/<preset>/handshake.ndjson`, as the fixtures are laid out; the agents' error output stays
 * beside those directories, rewritten and named as local-only (`recordStderrName`).
 */
export async function recordInstalledHandshakes(input: {
  presets: readonly AgentPreset[]
  outDir: string
  find: (command: string) => string | undefined
  say: (line: string) => void
  record?: (input: RecordInput) => Promise<Recording>
}): Promise<HandshakeRow[]> {
  const rows: HandshakeRow[] = []
  const note = (row: HandshakeRow) => {
    rows.push(row)
    input.say(`${row.preset}：${row.result}`)
  }
  for (const preset of input.presets) {
    const target = recordTarget(preset)
    if ('skip' in target) {
      note({ preset: preset.id, command: preset.command, result: `跳过：${target.skip}` })
      continue
    }
    const typed = [target.command, ...target.args].join(' ')
    const command = input.find(target.command)
    if (!command) {
      note({ preset: preset.id, command: typed, result: `跳过：这台电脑上没有找到 ${target.command}` })
      continue
    }
    const cleanups: Cleanups = []
    try {
      const recorded = await recordPreset({
        preset,
        scenario: 'handshake',
        command,
        target,
        outDir: input.outDir,
        cleanups,
        ...(input.record ? { record: input.record } : {}),
      })
      const path = join(input.outDir, preset.id, 'handshake.ndjson')
      await mkdir(join(input.outDir, preset.id), { recursive: true })
      await rename(recorded.path, path)
      note({ preset: preset.id, command: typed, version: recorded.transcript.header.agent.version, result: '已录制', path })
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      note({ preset: preset.id, command: typed, result: `失败：${reason.split('\n')[0]}`, failed: true })
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  }
  return rows
}

/** Columns a terminal shows a character in: two for CJK and full-width forms. */
const width = (text: string) => [...text].reduce((sum, char) => sum + (char.codePointAt(0)! >= 0x2e80 ? 2 : 1), 0)

/** The rows as a table for a terminal: preset, command, the version the agent reported, and the result. */
export function handshakeTable(rows: readonly HandshakeRow[]): string {
  const cells = [['预设', '命令', '版本', '结果'], ...rows.map(row => [row.preset, row.command, row.version ?? '-', row.result])]
  const widths = [0, 1, 2].map(column => Math.max(...cells.map(row => width(row[column]!))))
  return cells
    .map(row => row.map((cell, column) => (column < 3 ? cell + ' '.repeat(widths[column]! - width(cell) + 2) : cell)).join(''))
    .join('\n')
}
