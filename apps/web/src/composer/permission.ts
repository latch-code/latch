import { builtinMode, modeScopes } from '@latch-code/protocol'
import type {
  DeviceScope,
  HarnessInfo,
  ModeGlyph,
  ModeTier,
  PermissionTier,
  SessionConfigOption,
  SessionPermission,
  TaskMode,
} from '@latch-code/protocol'
import { modeRows, type DeviceAccess, type ModeRow } from '../core/permissions.ts'
import { MODE_COPY, type Brief } from '../core/securityCopy.ts'

/**
 * A mode's glyph. The first five are the tiers'; `plan` and `question` are what a harness documents a mode does where two
 * share a tier (`ModeTier.glyph`); the shapes are for modes Latch knows nothing of, so each segment stays its own and
 * the name under the strip says which it is.
 */
export type ModeIcon =
  | 'eye'
  | 'shield'
  | 'list-checks'
  | 'scale'
  | 'shield-alert'
  | 'plan'
  | 'question'
  | 'circle'
  | 'square'
  | 'triangle'
  | 'diamond'
  | 'hexagon'
  | 'pentagon'
  | 'octagon'
const UNKNOWN_ICONS: readonly ModeIcon[] = ['circle', 'square', 'triangle', 'diamond', 'hexagon', 'pentagon', 'octagon']

export interface PermissionRow extends ModeRow {
  icon: ModeIcon
  /** Latch's word for the mode, when Latch knows the harness's modes. */
  tier?: PermissionTier
  /** The agent never asks in this mode. */
  neverAsks: boolean
  /** A mode the Harness reports that its profile does not know: last, amber, counted as the widest. */
  unclassified?: true
  line: string
  /** For a mode Latch itself implements: what Latch hands the program for it (`ModeTier.sets`). */
  sets?: string
}

export const TIER_ORDER: Record<PermissionTier, number> = { plan: 0, ask: 1, rule: 2, model: 3, never: 4 }
const TIER_ICONS: Record<PermissionTier, ModeIcon> = {
  plan: 'eye',
  ask: 'shield',
  rule: 'list-checks',
  model: 'scale',
  never: 'shield-alert',
}

/**
 * A mode's title: the Harness's own name for it, the one it reported (a name that only repeats the ID says nothing) or
 * else the one its profile writes. A mode Latch itself implements for it (`sets`) has no native name, so it keeps the
 * tier's title.
 */
function modeTitle(value: string, reported: string | undefined, tier: ModeTier | undefined): string {
  if (tier?.sets) return tier.name ?? MODE_COPY.tierTitles[tier.tier]
  const own = reported !== undefined && reported !== value ? reported : undefined
  return own ?? tier?.name ?? (tier ? MODE_COPY.tierTitles[tier.tier] : (reported ?? value))
}

/**
 * The agent's modes as rows, each titled by the Harness's own name for it (`modeTitle`); where Latch knows its modes,
 * the tier decides the glyph, the amber and the order only. A mode its profile does not know (`known`) keeps its own name
 * and description, marked 未归类, last and amber. Other untiered native choices keep their own names without a rank.
 */
function tierRows(
  option: SessionConfigOption,
  tiers: Readonly<Record<string, ModeTier>> | undefined,
  glyphs: Readonly<Record<string, ModeGlyph>> | undefined,
  locked: string | undefined,
  known?: readonly string[],
): PermissionRow[] {
  const ranked = tiers !== undefined && Object.keys(tiers).length > 0
  // Every row draws a glyph of its own: the one the Harness's profile documents for it, else its tier's; the first mode
  // with neither the plain shield of a Harness's own setting, unless a tier took it; any other a plain shape. Nothing is
  // guessed from a mode's name.
  const taken = new Set<ModeIcon>()
  const unknown = [...UNKNOWN_ICONS]
  const all = modeRows(option, locked)
  const tierIcons = new Set(all.flatMap(row => (tiers?.[row.value] ? [TIER_ICONS[tiers[row.value]!.tier]] : [])))
  const rows = all.flatMap(row => {
    const tier = tiers?.[row.value]
    const glyph = glyphs?.[row.value]
    const stray = known !== undefined && !known.includes(row.value)
    const wanted: ModeIcon | undefined = glyph ?? (tier ? TIER_ICONS[tier.tier] : tierIcons.has('shield') ? undefined : 'shield')
    const icon: ModeIcon = wanted && !taken.has(wanted) ? wanted : (unknown.shift() ?? 'circle')
    taken.add(icon)
    return [
      {
        ...row,
        name: modeTitle(row.value, row.name, tier),
        ...(tier ? { tier: tier.tier } : {}),
        icon,
        // An unclassified mode is treated as the widest, so it reads as one that may not ask.
        neverAsks: tier?.tier === 'never' || stray,
        ...(stray ? { unclassified: true as const } : {}),
        ...(tier?.sets ? { sets: tier.sets } : {}),
        // A row the Harness's own policy forbids says why where its line goes: a phone has no hover for the tooltip.
        line:
          (!row.current ? option.options.find(value => value.value === row.value)?.unavailable : undefined)
          ?? tier?.line
          ?? (stray ? [MODE_COPY.unclassified, row.description].filter(Boolean).join(' · ') : row.description)
          ?? '',
      },
    ]
  })
  const rank = (row: PermissionRow) => (row.unclassified ? 6 : row.tier ? TIER_ORDER[row.tier] : 5)
  if (ranked) rows.sort((a, b) => rank(a) - rank(b))
  return rows
}

/** What the composer says about who decides, and the rows when the engine has modes to choose from. */
export interface PermissionView {
  label: string
  /** A few words on what this means: the row's line. */
  line: string
  icon: ModeIcon
  /** A mode in which the agent never asks, or one Latch cannot confirm. */
  amber: boolean
  /** The Harness's modes are not known yet (being read, or told once a session starts): `label` says which, not a mode. */
  unread?: true
  /** Whether it asks is the Harness's own to decide: nothing is known of this session's mode beside that. */
  decides?: true
  /** Nothing can ask, so the menu has no question to put at its head. */
  asksNothing?: boolean
  /** The one honest limit, under the rows: a short label, the fine print behind its ⓘ. */
  note?: Brief
  option?: SessionConfigOption
  rows?: PermissionRow[]
  /** What the Harness's own settings decide beside the mode for this session (OpenCode's 「总是允许」, pi's `.pi`). */
  inEffect?: string[]
}

const modeOption = (config: readonly SessionConfigOption[]) => config.find(option => option.category === 'mode')

type PermissionHarness = Pick<HarnessInfo, 'capabilities' | 'level' | 'permission'>
  & Partial<Pick<HarnessInfo, 'catalogue' | 'catalogueRead'>>

/** Before the first send, how a draft can still learn the Harness's modes without a session. */
export type DraftRead = 'reading' | 'readable'

/**
 * A read of the Harness's lists under way, here or on the Host, or one this device can start because nothing is known
 * of the Harness yet.
 */
export function draftRead(
  harness: Pick<HarnessInfo, 'catalogue' | 'catalogueRead' | 'status'> | undefined,
  access: Pick<DeviceAccess, 'scopes'>,
  reading: boolean,
): DraftRead | undefined {
  if (!harness) return undefined
  if (reading) return 'reading'
  return harness.catalogueRead && !harness.catalogue && harness.status === 'ready' && access.scopes.has('run') ? 'readable' : undefined
}

/**
 * Under a draft's one declared row: a read of the modes under way, or one that failed. A read reports them where it opens
 * a session; Codex's own model list does not, so its modes come with the first session.
 */
function modesNote(harness: PermissionHarness, read: DraftRead | undefined): { note?: Brief } {
  const name = harness.capabilities.display.label
  const readsModes = harness.catalogueRead?.modes === true
  // What a session or such a read reported had no modes: there is nothing to change to.
  if (harness.catalogue && (harness.catalogue.source === 'session' || readsModes)) return {}
  if (readsModes && read === 'reading') return { note: MODE_COPY.modesReading(name) }
  if (readsModes && read === 'readable' && harness.catalogueRead?.last?.ok === false) return { note: MODE_COPY.modesUnread(name) }
  // Nothing more to say before they are known: the one row is what the session starts in.
  return {}
}

/**
 * The 权限 chip's tooltip: the current row's line, then the note (whose setting it is, that Latch does not isolate the
 * agent, when the rows can change), each as one short sentence.
 */
export function permissionTip(view: PermissionView): string | undefined {
  const note = view.note && [view.note.label, view.note.detail].filter(Boolean).join('：')
  const parts = [view.line, note].filter(Boolean)
  return parts.length ? parts.join('。') : undefined
}

/** A Latch 内置 level this device may choose: it holds the approvals the level answers for the person. */
function choosable(value: string, scopes: ReadonlySet<DeviceScope> | undefined): boolean {
  const mode = builtinMode(value)
  if (!mode) return false
  return scopes === undefined || modeScopes(mode).every(scope => scopes.has(scope))
}

/**
 * The mode a session of this Harness starts in, as the Harness itself names it: its declared `startMode`, else the one
 * mode of its profile that asks first.
 */
function startTier(declared: PermissionHarness['permission']): { name?: string; line?: string } | undefined {
  const tiers = declared?.modeTiers
  if (!tiers) return undefined
  const start = declared?.startMode
  const tier = (start !== undefined ? tiers[start] : undefined) ?? Object.values(tiers).find(item => item.tier === 'ask')
  if (!tier) return undefined
  return { name: start !== undefined ? modeTitle(start, undefined, tier) : tier.name, line: tier.line }
}

/** The harness's own facts, which need no session: for a draft, and for a session whose detail has not arrived. */
function declaredPermission(harness: PermissionHarness, read?: DraftRead): PermissionView {
  if (harness.level !== 'L3') {
    const initial = startTier(harness.permission)
    return {
      label: initial?.name ?? MODE_COPY.askFirst,
      line: initial?.line ?? MODE_COPY.askBeforeWritesLine,
      icon: 'shield',
      amber: false,
    }
  }
  const declared = harness.permission
  if (declared?.approvals === 'none')
    return {
      label: MODE_COPY.agentDecides(harness.capabilities.display.label),
      line: MODE_COPY.agentDecidesRow,
      icon: 'shield-alert',
      amber: true,
      decides: true,
      note: {
        ...MODE_COPY.agentDecidesNote(harness.capabilities.display.label),
        ...(harness.capabilities.display.mark ? { mark: harness.capabilities.display.mark } : {}),
      },
    }
  if (declared?.readback === 'none')
    return {
      label: MODE_COPY.unverifiable,
      line: MODE_COPY.unverifiableLine,
      icon: 'shield-alert',
      amber: true,
    }
  if (declared) {
    const initial = startTier(declared)
    return {
      label: initial?.name ?? MODE_COPY.askFirst,
      // The mode its sessions start in, under the Harness's own name: the line the session's own row shows.
      line: initial?.line ?? MODE_COPY.askFirstLine,
      icon: 'shield',
      amber: false,
      ...modesNote(harness, read),
    }
  }
  // The title says when the rows come; a line under it would only repeat it.
  if (read === 'reading') return { label: MODE_COPY.reading, line: '', icon: 'shield', amber: false, unread: true }
  if (read === 'readable') return { label: MODE_COPY.afterRead, line: '', icon: 'shield', amber: false, unread: true }
  return { label: MODE_COPY.afterStart, line: '', icon: 'shield', amber: false, unread: true }
}

/** No tools run, so nothing can be asked and no mode applies. */
const chatPermission = (): PermissionView => ({
  label: MODE_COPY.noFiles,
  line: MODE_COPY.noFilesLine,
  icon: 'shield',
  amber: false,
  asksNothing: true,
})

/** What the footer says about a session's permissions. It always says something: the mode with its rows when the agent reports modes. */
export function permissionView(input: {
  harness: PermissionHarness | undefined
  mode?: TaskMode | undefined
  permission?: Partial<Pick<SessionPermission, 'approvals' | 'readback' | 'modeTiers' | 'modeGlyphs' | 'knownModes' | 'inEffect'>>
  config: readonly SessionConfigOption[]
  access: Pick<DeviceAccess, 'legacy' | 'local'> & { scopes?: ReadonlySet<DeviceScope> }
  locked?: string
  /** A draft that will start in the mode the Harness's own CLI is configured for (`cliStartMode`): said on its row. */
  cliStartMode?: string
}): PermissionView | undefined {
  const view = baseView(input)
  const inEffect = input.permission?.inEffect?.slice(0, 24)
  return view && inEffect?.length ? { ...view, inEffect } : view
}

function baseView(input: Parameters<typeof permissionView>[0]): PermissionView | undefined {
  const { harness, permission, config, access, locked } = input
  if (!harness) return undefined
  if (input.mode === 'chat') return chatPermission()
  // Latch 内置's levels are Latch's own: no Harness setting to note, and only those this device may choose.
  if (harness.level !== 'L3') {
    const option = modeOption(config)
    if (!option || !permission?.modeTiers) return declaredPermission(harness)
    const rows = tierRows(option, permission.modeTiers, undefined, locked).filter(row => row.current || choosable(row.value, access.scopes))
    const current = rows.find(row => row.current)
    return {
      label: current?.name ?? MODE_COPY.askFirst,
      line: current?.line ?? '',
      icon: current?.icon ?? 'shield',
      amber: current?.neverAsks === true,
      option,
      rows,
    }
  }
  const option = modeOption(config)
  if (!option) {
    // The session's own report outranks the declaration, and once it started the agent has said what modes it has.
    if (!permission) return declaredPermission(harness)
    const declared = declaredPermission({
      ...harness,
      permission: { approvals: permission.approvals ?? 'prompts', readback: permission.readback ?? 'none' },
    })
    // When the rows can be changed is a draft's note; who decides stays.
    if (declared.amber) return declared
    const { note: _beforeStart, ...started } = declared
    return started
  }
  const rows = tierRows(option, permission?.modeTiers, permission?.modeGlyphs, locked, permission?.knownModes)
  const current = rows.find(row => row.current)
  return {
    label: current?.name ?? option.currentValue,
    line: current?.line ?? '',
    // A mode Latch knows nothing of is still the Harness's setting: the chip keeps the shield; its shape is the strip's.
    icon: current?.tier ? current.icon : 'shield',
    amber: current?.neverAsks === true,
    note:
      option.source === 'launch'
        ? MODE_COPY.launchSetting
        : {
            ...(input.cliStartMode !== undefined && input.cliStartMode === option.currentValue
              ? MODE_COPY.fromOwnSettings(harness.capabilities.display.label)
              : MODE_COPY.agentOwnSetting(harness.capabilities.display.label)),
            ...(harness.capabilities.display.mark ? { mark: harness.capabilities.display.mark } : {}),
          },
    option,
    rows,
  }
}

/**
 * Before the first send: the modes the Harness's last session or read offered, with the one this draft picked, when one
 * has told Latch; otherwise what the harness declares, or that a read can tell (`read`).
 */
export function draftPermission(
  harness: PermissionHarness | undefined,
  mode: TaskMode,
  config?: readonly SessionConfigOption[],
  read?: DraftRead,
  scopes?: ReadonlySet<DeviceScope>,
  /** The mode this draft will start in because the Harness's own CLI is configured for it (`cliStartMode`). */
  cliStartMode?: string,
): PermissionView | undefined {
  if (!harness) return undefined
  if (mode === 'chat') return chatPermission()
  if (!config || !modeOption(config)) return declaredPermission(harness, read)
  return permissionView({
    harness,
    mode,
    ...(harness.permission ? { permission: harness.permission } : {}),
    config,
    access: { legacy: false, local: true, ...(scopes ? { scopes } : {}) },
    ...(cliStartMode !== undefined ? { cliStartMode } : {}),
  })
}
