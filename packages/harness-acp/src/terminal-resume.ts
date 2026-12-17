import type { AgentRecord } from '@latch-code/protocol'

const SAFE_NATIVE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u

/**
 * Whether an idle session of this definition can be handed over to the Harness's own CLI in the built-in terminal:
 * presets whose official CLI takes a session flag against the person's own home store (no isolated accountDirectory).
 */
export function terminalResumeSupported(record: Pick<AgentRecord, 'presetId' | 'accountDirectory'>): boolean {
  if (record.accountDirectory !== undefined) return false
  return record.presetId === 'claude-agent' || record.presetId === 'codex' || record.presetId === 'opencode'
}

/**
 * Builds the single-line CLI command a person runs at a shell prompt to continue `acpSessionId`, or undefined when the
 * definition does not support terminal handoff or the session ID is missing / contains shell-unsafe characters.
 */
export function terminalResumeCommand(
  record: Pick<AgentRecord, 'presetId' | 'accountDirectory'>,
  acpSessionId: string | undefined,
): string | undefined {
  if (!terminalResumeSupported(record) || !acpSessionId || !SAFE_NATIVE_SESSION_ID.test(acpSessionId)) return undefined
  if (record.presetId === 'claude-agent') return `claude --resume ${acpSessionId}`
  if (record.presetId === 'codex') return `codex resume ${acpSessionId}`
  if (record.presetId === 'opencode') return `opencode -s ${acpSessionId}`
  return undefined
}
