/**
 * The mode a harness's own CLI is configured to start a session in, for a session a person starts by hand. Only a value
 * the person wrote in that CLI's own configuration counts: a program's internal default does not, so a harness whose
 * settings say nothing starts in the strictest mode of its profile that asks. Reading it is per harness; today only
 * Claude Code's own settings are readable (docs/HARNESSES.md#起始档).
 */
import type { ClaudeSettings } from './claude-store.ts'
import { classifyMode } from './permission.ts'
import type { AcpPermissionProfile } from './profiles/types.ts'

/** Modes of Claude's ladder this computer refuses whatever its settings say, and what refuses them. */
const CLAUDE_REFUSED = {
  bypassPermissions: (settings: ClaudeSettings, root: boolean) => settings.disableBypass || root,
  auto: (settings: ClaudeSettings) => settings.disableAuto,
} as const satisfies Record<string, (settings: ClaudeSettings, root: boolean) => boolean>

/**
 * Claude Code's own `permissions.defaultMode`, as its SDK resolves it with escalating values from a repository's own
 * settings dropped (`filterEscalatingDefaultMode`). Undefined when the settings name none, name one Latch has no row
 * for, or name one this computer refuses: 「不再询问」 where the settings disable it or the Host runs as root, as the
 * session could not switch to it either, and 「由模型判断」 where they disable the automatic mode.
 */
export function claudeStartMode(
  settings: ClaudeSettings | undefined,
  profile: AcpPermissionProfile | undefined,
  root = process.getuid?.() === 0,
): string | undefined {
  const mode = settings?.startMode
  if (!mode || !profile?.modeLadder?.includes(mode)) return undefined
  const refused = Object.hasOwn(CLAUDE_REFUSED, mode) ? CLAUDE_REFUSED[mode as keyof typeof CLAUDE_REFUSED] : undefined
  return refused?.(settings!, root) ? undefined : mode
}

/**
 * What a start takes from a mode read back from the harness's own settings: the mode, and whether it is wider than the
 * strictest mode of the harness that asks, which is what the Host records as a widening. Undefined when no mode was
 * read, so the start keeps the profile's own.
 */
export function startModeOf(
  mode: string | undefined,
  profile: AcpPermissionProfile | undefined,
): { mode: string; wider: boolean } | undefined {
  if (mode === undefined) return undefined
  return { mode, wider: classifyMode(profile, profile?.expectedMode, mode) === 'wider' }
}
