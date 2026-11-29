import {
  BUILTIN_MODE_TIERS,
  BUILTIN_MODES,
  LADDER_MODE,
  modeScopes,
  type DeviceScope,
  type HarnessInfo,
  type HostCatalog,
  type ModelRef,
  type PermissionTier,
  type SessionConfigOption,
  type TeamTaskInput,
} from '@latch-code/protocol'
import {
  draftConfig,
  draftStart,
  findHarness,
  ladderMode,
  resolveChoice,
  servicePick,
  startChoices,
  withLadderMode,
  type ComposerChoice,
} from '../composerChoice.ts'
import { draftPermission, draftRead, type PermissionView } from '../composer/permission.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { tierRow } from '../forkChoice.ts'

/** What a member's own choice can change: the model (with its level) and the Harness's own options (including permission mode). */
export type MemberPick = Pick<ComposerChoice, 'model' | 'config'>

/**
 * Ready Harnesses that can actually start right away (skipping `owner === 'latch'` Harnesses when no model service has
 * models yet, while falling back to all ready Harnesses if none qualifies).
 */
export function autoPickHarnesses(catalog: HostCatalog): HarnessInfo[] {
  const ready = catalog.harnesses.filter(item => item.status === 'ready')
  const hasServiceModels = catalog.providers.some(provider => provider.models.length > 0)
  const runnable = ready.filter(item => item.capabilities.models.owner !== 'latch' || hasServiceModels)
  return runnable.length ? runnable : ready
}

interface Place {
  projectId?: string | undefined
  access?: { legacy: boolean; local: boolean } | undefined
}

/**
 * What a member on `harnessId` starts on before anyone changes it: what a new session of that Harness would start on in
 * this person's input box, in the lead's project. Never the lead session's model or level. Permission mode defaults to
 * that Harness's and project's new-session default unless picked on this row.
 */
export function memberChoice(
  catalog: HostCatalog | undefined,
  remembered: Partial<ComposerChoice> | null,
  harnessId: string,
  { projectId, access }: Place = {},
): ComposerChoice | undefined {
  if (!catalog || !findHarness(catalog, harnessId)) return undefined
  const memory = projectId ? { ...remembered, workspaceId: projectId } : remembered
  const base = resolveChoice(catalog, draftStart(catalog, memory, { harnessId }, access))
  if (base.harnessId !== harnessId) return undefined
  const harness = findHarness(catalog, harnessId)
  if (!base.config) return base
  const stripped = Object.fromEntries(
    Object.entries(base.config).filter(
      ([configId]) => configId !== LADDER_MODE && harness?.catalogue?.options.find(option => option.id === configId)?.category !== 'mode',
    ),
  )
  return { ...base, ...(Object.keys(stripped).length ? { config: stripped } : { config: undefined }) }
}

/** A member's choice with what the person picked for it in the list; the picks are the row's alone. */
export function withPick(catalog: HostCatalog | undefined, base: ComposerChoice, pick: MemberPick | undefined): ComposerChoice {
  if (!pick || !catalog) return base
  return resolveChoice(catalog, { ...base, ...pick })
}

/**
 * What a member's start carries beside its Harness, as a new session's start carries it (`startChoices`), including any
 * permission mode explicitly chosen for this member.
 */
export function memberStart(
  catalog: HostCatalog | undefined,
  choice: ComposerChoice | undefined,
): Pick<TeamTaskInput, 'model' | 'config' | 'ownModel'> {
  if (!catalog || !choice) return {}
  return startChoices(catalog, choice)
}

/** The permission view for one member row's `ComposerPermission` control. */
export function memberPermissionView(
  catalog: HostCatalog | undefined,
  choice: ComposerChoice | undefined,
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'scopes'>,
  reading = false,
): PermissionView | undefined {
  if (!catalog || !choice?.harnessId) return undefined
  const harness = findHarness(catalog, choice.harnessId)
  if (!harness) return undefined
  return draftPermission(
    harness,
    'agent',
    withLadderMode(harness, draftConfig(harness, choice.config)?.config, choice.config),
    draftRead(harness, access, reading),
    access.scopes,
  )
}

/**
 * Applies a batch `PermissionTier` (`全部成员的权限`) to one member's `choice` using the shared `modeTiers` rule: exact tier
 * match if available on that Harness (and permitted by `scopes` for Latch 内置), else the widest stricter tier, else the
 * strictest tier offered. Returns the updated `MemberPick` (or `undefined` when the Harness offers no selectable modes).
 */
export function applyMemberTier(
  catalog: HostCatalog | undefined,
  choice: ComposerChoice | undefined,
  currentPick: MemberPick | undefined,
  tier: PermissionTier,
  scopes?: ReadonlySet<DeviceScope>,
): MemberPick | undefined {
  if (!catalog || !choice?.harnessId) return currentPick
  const harness = findHarness(catalog, choice.harnessId)
  if (!harness) return currentPick
  if (harness.level !== 'L3') {
    const allowed = BUILTIN_MODES.filter(mode => !scopes || modeScopes(mode).every(scope => scopes.has(scope)))
    if (!allowed.length) return currentPick
    const option: SessionConfigOption = {
      id: LADDER_MODE,
      name: 'mode',
      category: 'mode',
      currentValue: choice.config?.[LADDER_MODE] ?? 'ask',
      options: allowed.map(value => ({ value, name: value })),
    }
    const matched = tierRow(option, BUILTIN_MODE_TIERS, tier)
    if (!matched) return currentPick
    return { ...currentPick, config: { ...choice.config, ...currentPick?.config, [LADDER_MODE]: matched.value } }
  }
  const tiers = harness.permission?.modeTiers
  if (!tiers || !Object.keys(tiers).length) return currentPick
  const shown = withLadderMode(harness, draftConfig(harness, choice.config)?.config, choice.config) ?? []
  const option = shown.find(item => item.category === 'mode') ?? ladderMode(harness, choice.config)
  if (!option) return currentPick
  const usable: SessionConfigOption = {
    ...option,
    options: option.options.filter(item => !item.unavailable),
  }
  const matched = tierRow(usable, tiers, tier)
  if (!matched) return currentPick
  return { ...currentPick, config: { ...choice.config, ...currentPick?.config, [option.id]: matched.value } }
}

/**
 * The model of a Latch service a member on `harnessId` starts on by default, for the muted name beside its Harness where
 * a proposal is reviewed. None when it is the Harness's own model.
 */
export function memberModel(
  catalog: HostCatalog | undefined,
  remembered: Partial<ComposerChoice> | null,
  harnessId: string,
  place: Place = {},
): ModelRef | undefined {
  const choice = memberChoice(catalog, remembered, harnessId, place)
  const harness = findHarness(catalog, harnessId)
  if (!choice || !harness) return undefined
  return harness.capabilities.models.owner === 'latch' ? choice.model : servicePick(catalog, harness, choice.config)
}
