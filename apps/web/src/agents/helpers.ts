import {
  AGENT_HUES,
  AGENT_PRESETS,
  BUILTIN_HELPER_CARD,
  DEFAULT_MATRIX_ICONS,
  escapeSecurityText,
  fallbackMatrixIcon,
  looksSecret,
  supportsDelegation,
  type AgentAvatar,
  type CustomAgentSummary,
  type HarnessInfo,
  type HelperAbility,
  type HelperCard,
  type HostCatalog,
  type TaskMode,
} from '@latch-code/protocol'
import { builtinHarness, harnessName } from '../composerChoice.ts'
import { currentLocale, defineCopy } from '../core/i18n.ts'
import { MODE_COPY, type Brief } from '../core/securityCopy.ts'
import { dispatchMark, type DispatchMark } from './dispatchLevels.ts'
import { agentHarnesses } from './model.ts'

export { supportsDelegation }

/** The mark of an Agent that can start code work now with no card first: the switch is on, its Harness has the tools. */
export function agentDispatchMark(
  agent: CustomAgentSummary | undefined,
  catalog: HostCatalog | null | undefined,
): DispatchMark | undefined {
  if (!agent?.canDispatchCode || agent.workComputer || !catalog?.features?.agentMentions) return undefined
  const harness = catalog.harnesses.find(item => item.id === agent.harnessId)
  return supportsDelegation(agent.mode, agent.harnessId, harness?.skills) ? dispatchMark(agent.dispatchPreferences) : undefined
}

/**
 * 「用哪个 Harness 运行」: each ready Harness that can take an Agent is a candidate, Latch 内置 first. A card says only
 * what is true of it: its preset's line and abilities (`HelperCard`, with their source), what the Harness itself reports
 * (a Harness Latch knows cannot run commands loses 跑命令), and 不先问你 where it never asks before acting.
 */
export interface HelperCandidate {
  harness: HarnessInfo
  /** Absent for a Harness Latch has no card for (one you defined yourself): its name alone, no line, no abilities. */
  card?: HelperCard
  abilities: HelperAbility[]
  /** It reports that it acts without asking first: an amber 不先问你 on its card. */
  unasked: boolean
}

/** Installed but not ready to be anyone's helper yet, with the word for why. */
export interface WaitingCandidate {
  harness: HarnessInfo
  words: string
  detail?: string
}

export const ABILITY_WORDS = defineCopy(
  { files: '读写文件', commands: '跑命令', mcp: 'MCP', ask: '提问', memory: '记事', schedule: '定时' } satisfies Record<
    HelperAbility,
    string
  >,
  { files: 'Read and write files', commands: 'Run commands', mcp: 'MCP', ask: 'Ask questions', memory: 'Remember', schedule: 'Schedule' },
)

const WAITING_WORDS = defineCopy(
  { upgrade: '需要升级', missing: '未安装', notReady: '没准备好' },
  { upgrade: 'Update required', missing: 'Not installed', notReady: 'Not ready' },
)

const ENGLISH_CARD_LINES: Readonly<Record<string, string>> = {
  codex: 'An engineer focused on writing code and running commands.',
  'claude-agent': 'The Claude Code Agent uses your existing login.',
  pi: 'A lightweight Agent focused on getting things done.',
  opencode: 'An open-source generalist that asks before acting.',
  dsh: 'DeepSeek’s open-source Harness delivers replies in full.',
  qwen: 'Qwen’s open-source command-line Agent.',
  goose: 'Block’s open-source Agent.',
  cursor: 'Cursor’s official command-line Agent.',
  antigravity: 'Uses your existing Antigravity login.',
  grok: 'Reads and writes files and runs commands.',
  copilot: 'Reads and writes files and runs commands.',
  kimi: 'Moonshot AI’s open-source command-line Agent.',
  kiro: 'Kiro’s official command-line Agent.',
  kilo: 'Kilo’s open-source command-line Agent.',
  cline: 'Cline’s open-source command-line Agent.',
  auggie: 'Augment Code’s command-line Agent.',
  droid: 'Factory AI’s command-line Agent.',
  devin: 'Cognition’s Devin command-line Agent.',
  codebuddy: 'Tencent Cloud’s CodeBuddy command-line Agent.',
  hermes: 'Nous Research’s open-source Agent.',
  mimo: 'Xiaomi MiMo’s open-source command-line Agent.',
  qoder: 'Qoder’s official command-line Agent.',
  omp: 'Community-extended open-source command-line Agent.',
  'mistral-vibe': 'Mistral AI’s open-source command-line Agent.',
}

/** Translate the known preset card at display time, preserving the protocol card and its defaults. */
export function helperCardLine({ card, harness }: HelperCandidate): string | undefined {
  if (!card || currentLocale() === 'zh-CN') return card?.line
  if (card === BUILTIN_HELPER_CARD) return 'Asks you each time before acting.'
  const preset = harness.capabilities.display.mark
  return (preset && Object.hasOwn(ENGLISH_CARD_LINES, preset) ? ENGLISH_CARD_LINES[preset] : undefined) ?? card.line
}

/** The card a Harness gets: the built-in's own, or its preset's. */
export function helperCard(catalog: HostCatalog | undefined, harness: HarnessInfo): HelperCard | undefined {
  if (harness.id === builtinHarness(catalog)?.id) return BUILTIN_HELPER_CARD
  // A preset's definition carries the preset's ID as its mark (a brand drawn or not).
  const preset = harness.capabilities.display.mark
  return AGENT_PRESETS.find(item => item.id === preset)?.helperCard
}

function candidate(catalog: HostCatalog | undefined, harness: HarnessInfo): HelperCandidate {
  const card = helperCard(catalog, harness)
  // Only what the Harness itself makes possible: commands with a shell, proposals only through Latch's skill server.
  const proposes = harness.agentContext === 'private' || harness.skills === 'server'
  const abilities = (card?.abilities ?? []).filter(
    ability =>
      (ability !== 'commands' || harness.capabilities.tools.shell) && ((ability !== 'memory' && ability !== 'schedule') || proposes),
  )
  return { harness, ...(card ? { card } : {}), abilities, unasked: harness.permission?.approvals === 'none' }
}

/** What a helper on this Harness can really do here: its card's abilities less what the Harness itself lacks. */
export const helperAbilities = (catalog: HostCatalog | undefined, harness: HarnessInfo): HelperAbility[] =>
  candidate(catalog, harness).abilities

/** The candidates, Latch 内置 first and then the Host's order, and the Harnesses that are not ready, greyed below. */
export function helperCandidates(catalog: HostCatalog | undefined): { ready: HelperCandidate[]; waiting: WaitingCandidate[] } {
  const builtin = builtinHarness(catalog)
  const ready = agentHarnesses(catalog).toSorted((a, b) => Number(b.id === builtin?.id) - Number(a.id === builtin?.id))
  const waiting = (catalog?.harnesses ?? [])
    .filter(harness => harness.status !== 'ready' && !harness.offer && harness.agentContext !== undefined)
    .map((harness): WaitingCandidate => {
      const message = harness.statusMessage
      const words =
        harness.statusReason === 'outdated'
          ? WAITING_WORDS.upgrade
          : message && /安装|找不到|not found/iu.test(message)
            ? WAITING_WORDS.missing
            : WAITING_WORDS.notReady
      return { harness, words, ...(message ? { detail: message } : {}) }
    })
  return { ready: ready.map(harness => candidate(catalog, harness)), waiting }
}

export const HELPER_NAME_LIMIT = 80

/** Never shorten an identity or copy a hidden character, credential or account address into an Agent's name. */
export function suggestedHelperName(source: string, runner: string, taken: readonly { name: string }[]): string {
  const base = source.trim() + ' · ' + runner.trim()
  if (
    !source.trim()
    || !runner.trim()
    || base.length > HELPER_NAME_LIMIT
    || /[@\p{Cc}\p{Cf}]/u.test(base)
    || escapeSecurityText(base) !== base
    || looksSecret(base)
  )
    return ''
  const names = new Set(taken.map(agent => agent.name.trim().toLowerCase()))
  let name = base
  for (let suffix = 2; names.has(name.toLowerCase()); suffix++) name = base + ' ' + String(suffix)
  return name.length <= HELPER_NAME_LIMIT ? name : ''
}

/**
 * A new helper's first dot-matrix avatar: an unused starter icon and the first hue no other Agent wears yet,
 * so every new Agent starts with a distinct companion avatar.
 */
export function firstFace(card: HelperCard | undefined, taken: ReadonlyArray<{ avatar: AgentAvatar }>): AgentAvatar {
  const usedHues = new Set(taken.map(agent => agent.avatar.hue))
  const usedIcons = new Set(
    taken.map(agent =>
      agent.avatar.kind === 'matrix'
        ? agent.avatar.icon
        : agent.avatar.kind === 'image' && agent.avatar.icon
          ? agent.avatar.icon
          : fallbackMatrixIcon(agent.avatar),
    ),
  )
  const hue = AGENT_HUES.find(item => !usedHues.has(item)) ?? AGENT_HUES[taken.length % AGENT_HUES.length]!
  const preferred = card?.face ? fallbackMatrixIcon(card.face) : DEFAULT_MATRIX_ICONS[0]!
  const icon = !usedIcons.has(preferred)
    ? preferred
    : (DEFAULT_MATRIX_ICONS.find(item => !usedIcons.has(item)) ?? DEFAULT_MATRIX_ICONS[taken.length % DEFAULT_MATRIX_ICONS.length]!)
  return {
    kind: 'matrix',
    bracket: card?.face.bracket ?? 'round',
    eyes: card?.face.eyes ?? 'dot',
    hue,
    icon,
    tone: 'spark',
  }
}

/** The mode a helper works in: as an Agent where its Harness has that, else the Harness's first. */
export const helperMode = (harness: Pick<HarnessInfo, 'modes'>): TaskMode =>
  harness.modes.includes('agent') ? 'agent' : (harness.modes[0] ?? 'agent')

/**
 * What a person must know before choosing or keeping a helper on an external Harness: Latch does not isolate it, and one
 * that never asks says so (`firstStartUnasked`). Latch 内置 is L1 and has none: Latch decides each of its calls.
 */
export function isolationBrief(harness: Pick<HarnessInfo, 'level' | 'permission' | 'capabilities'>): Brief | undefined {
  if (harness.level !== 'L3') return undefined
  const name = harnessName(harness)
  return harness.permission?.approvals === 'none' ? MODE_COPY.firstStartUnasked(name) : MODE_COPY.firstStart(name)
}
