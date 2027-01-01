import { isValidElement, useState, type ReactNode } from 'react'
import { Box, Brain, Zap } from 'lucide-react'
import {
  AGENT_PRESETS,
  ownChoice,
  parseModelChoice,
  type HarnessInfo,
  type HostCatalog,
  type ModelRef,
  type SessionConfigOption,
  type TaskSummary,
} from '@latch-code/protocol'
import {
  MenuFooterLink,
  MenuFooterNote,
  PickerBoard,
  hasOtherBoardLevels,
  SegmentedControl,
  ValuePicker,
  AlertGlyph,
  HistoryGlyph,
  Icon,
  LiveDot,
  ModelGlyph,
  PlusGlyph,
  UndoGlyph,
  Badge,
  type BoardItem,
  type BoardLevels,
  type BoardSource,
  type PickerGroup,
} from '@latch-code/ui'
import { currentShell } from '../core/shell.ts'
import { useApi } from '../core/hostScope.tsx'
import type { ModelPick, ModelPreview } from '../core/configRequest.ts'
import { harnessAccountAlias } from '../core/harnessName.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { MODE_COPY, SETUP_COPY, type Brief } from '../core/securityCopy.ts'
import {
  draftConfig,
  engineEntries,
  findHarness,
  findProvider,
  harnessName,
  harnessPicks,
  resolveRouteServiceModel,
  sameModel,
  servicePick,
  sharedStoreAccounts,
  switchModel,
  thinkingLevels,
  cleanModelPicks,
  withOwnDefault,
  withServicePick,
  withTypedModels,
  type ComposerChoice,
} from '../composerChoice.ts'
import { foldModelGroup, fuzzyModelMatch, modelKey, rememberModel, useModelPreferences } from '../modelPreferences.ts'
import { HarnessTile, ModelTile, ProviderTile } from '../components/BrandTile.tsx'
import { modelArt } from '../brands.ts'
import { BrandMark } from '../components/ui.tsx'
import { ModelAddPanel, modelGroups } from '../components/Pickers.tsx'
import { escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { capsText, shortcutCaps, shortcutKeys, workbenchShortcut } from '../workbenchShortcuts.ts'
import { BriefHint } from './BriefHint.tsx'
import { usePartRequest, useSearchRequest } from './ComposerControl.tsx'
import {
  CatalogueRows,
  prefetchAccountCatalogues,
  readsModel,
  TypedModelsPanel,
  useAccountReading,
  useReading,
} from './harnessCatalogue.tsx'
import {
  defaultModelOf,
  defaultTag,
  ROUTING_COPY,
  OWN_MODEL,
  type ModelGroup,
  ownModelGroups,
  routeService,
  serviceRef,
  serviceValue,
  unusableServices,
  UnusableServices,
} from './ModelControl.tsx'
import {
  agentConfigBlocked,
  agentConfigChoice,
  agentConfigLabel,
  agentConfigValues,
  headedRuns,
  itemHeading,
  pickerValues,
  ownModelName,
  REASONING_COPY,
  feedbackFor,
  resetModelLabel,
  sameModelId,
  thinkingWord,
  unreportedModelNote,
  unreportedThinkingNote,
  calmWrite,
  withPicked,
  type AgentConfigState,
} from './modelReasoning.ts'
import { ConfigFeedback, ReadPickedModel, useSlowWrite } from './ThinkingControl.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    thinking: '思考',
    model: '模型',
    levelUnavailable: '这个模型不再设置这一档',
    chooseAnotherLevel: (value1: string) => `这个模型不再设置「${value1}」，重新选一个后再发送。`,
    switchBusy: '正在切换，请稍后。',
    outcomeUnknown: (value1: string) => `${value1} · 结果未知`,
    reading: '正在读取…',
    waitingFor: (value1: string) => `等 ${value1} 回应…`,
    switching: '正在切换…',
    bypassedPrefix: '有一轮没经过 Latch，可能用了 ',
    bypassedSuffix: ' 自己的登录或配置',
    manageModels: '管理模型…',
    configureThinking: '设置思考档位',
    chooseHarness: '先选 Harness',
    levelsNeedHarness: '先选一个 Harness，才知道有哪些思考。',
    useModelList: '在模型列表里选',
    chooseModel: '选择模型',
    addService: '添加模型服务…',
    entryModel: (value1: string) => `模型：${value1}`,
    entryThinking: (value1: string) => `思考：${value1}`,
    entryFast: '速度：快速',
    nextMessage: '从下一条消息起用',
    modelUnavailableNote: (model: string, harness: string) =>
      `当前会话原选模型「${model}」已不在 ${harness} 的可选列表中，请重新选择模型。`,
    sharedStore: '共用会话记录',
    ownStore: '独立 · 带文字记录',
  },
  {
    thinking: 'Thinking',
    model: 'Model',
    levelUnavailable: 'This model no longer offers that level',
    chooseAnotherLevel: (value1: string) => `This model no longer offers “${value1}”. Choose another level before sending.`,
    switchBusy: 'Switching. Try again in a moment.',
    outcomeUnknown: (value1: string) => `${value1} · Outcome unknown`,
    reading: 'Reading…',
    waitingFor: (value1: string) => `Waiting for ${value1}…`,
    switching: 'Switching…',
    bypassedPrefix: 'A turn bypassed Latch and may have used ',
    bypassedSuffix: '’s own login or configuration',
    manageModels: 'Manage models…',
    configureThinking: 'Set thinking',
    chooseHarness: 'Choose a Harness first',
    levelsNeedHarness: 'Choose a Harness to see its thinking levels.',
    useModelList: 'Choose in the model list',
    chooseModel: 'Choose model',
    addService: 'Add model service…',
    entryModel: (value1: string) => `Model: ${value1}`,
    entryThinking: (value1: string) => `Thinking: ${value1}`,
    entryFast: 'Speed: fast',
    nextMessage: 'From the next message',
    modelUnavailableNote: (model: string, harness: string) =>
      `The session’s previous model “${model}” is no longer in ${harness}’s model list. Choose another model.`,
    sharedStore: 'Shares session history',
    ownStore: 'Separate · carries a text record',
  },
)

type Access = Pick<DeviceAccess, 'legacy' | 'local' | 'admin' | 'scopes'>
type AccountReads = { access: Pick<DeviceAccess, 'scopes'>; onRead?: (() => void | Promise<void>) | undefined }

/** No level sent: the model's own default. Not a valid wire level, so it never collides. */
const MODEL_DEFAULT_LEVEL = '~default'
const defaultOnly = (): BoardLevels<string>['options'] => [{ value: MODEL_DEFAULT_LEVEL, label: REASONING_COPY.defaultLevel }]

/** What a chip shows: the model's or the thinking's. */
interface ChipFace {
  /** Undefined: the placeholder, in muted ink. */
  valueText: string | undefined
  placeholder?: string
  leading?: ReactNode
  className: string
  pending?: boolean
  pendingLabel?: string | null
  disabled?: boolean
  disabledReason?: string | undefined
  /** The tooltip of an enabled chip: a fact about its value the panel does not spell out. */
  hint?: string | undefined
  /** The value applies from the next message: a small dot after it, in words on the chip's hover. */
  next?: boolean
}

/**
 * The one panel the 模型 and 思考 chips both open: the sources of the session's models, the models, and the thinking of
 * the highlighted one. Built from the same data hooks the menus used, so a list that changes flows in unchanged.
 */
export interface Board {
  model: ChipFace
  thinking: ChipFace
  groups: ModelGroup[]
  value: string | undefined
  levels: (value: string | undefined) => BoardLevels<string>
  onSourceChange?: (id: string) => void
  /** Read missing catalogues on opening, or just the account being viewed beyond the initial batch. */
  accountReads?: AccountReads & { current: HarnessInfo; accounts: readonly HarnessInfo[] }
  onModel: (value: string) => void
  onLevel: (model: string | undefined, level: string) => void
  staysOn?: (value: string) => boolean
  settings?: ReactNode
  /** A draft with catalogue actions may also need a speed row, even if its current model has none. */
  needsSettingsSpace?: () => boolean
  /** The Harness's fast tier is chosen: the entry says so with a mark before the model. */
  fast?: boolean
  footer?: ReactNode
  /** Shown in the board's place: adding a service, typing a model ID. */
  panel?: ReactNode
  onOpenChange?: (open: boolean) => void
  /** Draws nothing; runs with the chip (a read the pick starts). */
  effects?: ReactNode
}

/** The rail's mark for a source: its tile, or the glyph of what it is when it has none. */
function sourceIcon(group: ModelGroup): ReactNode {
  if (group.media) return group.media
  return <Icon icon={group.id === '~recent' ? HistoryGlyph : Box} size={16} />
}

const boardItems = (group: ModelGroup, options = group.options): Array<BoardItem<string>> =>
  options.map(option => ({
    value: option.value,
    label: option.label,
    // Its maker's mark, read from the ID; a row that brings its own picture keeps it.
    media: option.media ?? <ModelTile model={option.value} size={16} fallback={group.media} />,
    ...(option.tag ? { tag: option.tag } : {}),
    ...(option.disabledReason ? { disabledReason: option.disabledReason } : {}),
  }))

const headed = (group: ModelGroup) => group.options.some(option => option.group)

/**
 * The panel's sources: each group its own, except the services whose requests go through Latch's gateway, which are one
 * source, 「Latch 网关」, in the place of the first of them, each service a group headed by its name. Where its requests
 * go and what a translation leaves out stay on the hover of that heading; the rail says only the name.
 * Headings of the Harness's own divide a source, and stand after the service's name in the gateway's.
 */
export function boardSources(groups: ReadonlyArray<ModelGroup>): Array<BoardSource<string>> {
  const gateway = groups.filter(group => group.gateway)
  const sources: Array<BoardSource<string>> = []
  for (const group of groups) {
    if (!group.gateway) {
      sources.push({
        id: group.id,
        label: group.label ?? '',
        ...(group.railLabel ? { railLabel: group.railLabel } : {}),
        icon: sourceIcon(group),
        ...(group.hint ? { hint: group.hint } : {}),
        ...(headed(group)
          ? {
              groups: headedRuns(group.options).map(run => ({
                id: run.label ? `${group.id}/${run.id}` : group.id,
                label: run.label ?? group.label ?? '',
                ...(group.hint ? { hint: group.hint } : {}),
                items: boardItems(group, run.options),
              })),
            }
          : { items: boardItems(group) }),
      })
      continue
    }
    if (group !== gateway[0]) continue
    const experimental = gateway.every(item => item.gateway?.experimental)
    sources.push({
      id: '~gateway',
      label: ROUTING_COPY.gateway,
      ...(experimental ? { tip: `${ROUTING_COPY.gateway} · ${ROUTING_COPY.experimental}` } : {}),
      // Latch's own gateway: Latch's mark.
      icon: <BrandMark size={16} />,
      groups: gateway.flatMap(item =>
        headedRuns(item.options).map(run => ({
          id: run.label ? `${item.id}/${run.id}` : item.id,
          label: [item.label, run.label].filter(Boolean).join(' · '),
          ...(item.media ? { media: item.media } : {}),
          ...(item.gateway?.experimental ? { tag: <Badge>{ROUTING_COPY.experimental}</Badge> } : {}),
          ...(item.hint ? { hint: item.hint } : {}),
          ...(item.note ? { note: item.note } : {}),
          items: boardItems(item, run.options),
        })),
      ),
    })
  }
  return sources
}

/**
 * The keys of the Nth model in the panel, as the registry writes the session keys it shares: drawn only in the desktop app,
 * whose keys are settled; in a browser they work and are listed under 快捷键, but are not drawn.
 */
export function pickCaps(index: number, desktop: boolean = currentShell() !== null): string | undefined {
  if (!desktop || index > 8) return undefined
  const keys = shortcutKeys('session', true)
  const first = keys === null ? undefined : shortcutCaps(keys)[0]
  if (!first?.caps.length) return undefined
  return capsText([...first.caps.slice(0, -1), String(index + 1)])
}

/** The row a key picks while the panel is open: the keys that jump to the Nth session elsewhere. */
export function pickIndex(
  event: Pick<KeyboardEvent, 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'key'>,
  desktop: boolean = currentShell() !== null,
): number | undefined {
  const action = workbenchShortcut({ ...event, typing: false }, desktop)
  return typeof action === 'object' && action !== null && action.kind === 'session' ? action.index - 1 : undefined
}

/**
 * Both chips open the one panel in one place: against the 模型 chip of the same row, the nearest one up the tree (the
 * chip itself for 模型). Without one, the chip that opened it.
 */
function besideModel(trigger: HTMLElement): HTMLElement {
  let scope: HTMLElement | null = trigger.parentElement
  for (let depth = 0; scope && depth < 6; depth++, scope = scope.parentElement) {
    const model = scope.querySelector<HTMLElement>('button.model-picker')
    if (model) return model
  }
  return trigger
}

/** Past this many characters a chip's value may be cut off at a narrow width. */
const LONG_NAME = 24

/**
 * The 模型 or 思考 chip: its value, and the shared panel focused on the list or the levels. With `withLevel` it is the
 * input box's one entry: the model's mark and name, its level after a head, and a panel that sets both, its foot the
 * model's other settings (速度). Choices keep that panel open. The permission is a control of its own beside the Harness
 * (`ComposerPermission`).
 */
function BoardChip({
  lazy,
  board,
  kind,
  withLevel = false,
  readbackHint,
}: {
  board: Board
  lazy?: boolean | undefined
  kind: 'model' | 'thinking'
  withLevel?: boolean
  readbackHint?: string | undefined
}) {
  const api = useApi()
  const face = board[kind]
  const preferences = useModelPreferences()
  // The input box has one entry for both: the model's name, then its level after a glyph, on the one panel's chip.
  const level = withLevel && kind === 'model' ? board.thinking : undefined
  const pendingLabel = face.pending ? face.pendingLabel : level?.pendingLabel
  const entry = withLevel && kind === 'model'
  const request = useSearchRequest()
  const asked = usePartRequest()
  const value = face.valueText === undefined ? undefined : '~face'
  // The entry stays openable where this device may not change the model: each model and level is a disabled row, with
  // the reason, so what could be chosen is still in view.
  const rowsLocked = entry && face.disabled === true ? (face.disabledReason ?? '') : undefined
  const disabled = readbackHint !== undefined || (face.disabled === true && rowsLocked === undefined)
  const browseAccounts = (id?: string) => {
    if (!board.accountReads || disabled || rowsLocked !== undefined) return
    const { current, accounts, access, onRead } = board.accountReads
    prefetchAccountCatalogues(api, current, accounts, access, onRead, id)
  }
  const locks = <I extends { disabledReason?: string | undefined }>(items: readonly I[]): I[] =>
    rowsLocked === undefined ? [...items] : items.map(item => ({ ...item, disabledReason: item.disabledReason ?? rowsLocked }))
  const sources = boardSources(board.groups).map(source => ({
    ...source,
    ...(source.items ? { items: locks(source.items) } : {}),
    ...(source.groups ? { groups: source.groups.map(group => ({ ...group, items: locks(group.items) })) } : {}),
  }))
  const levels =
    rowsLocked === undefined
      ? board.levels
      : (item: string | undefined) => {
          const shown = board.levels(item)
          return { ...shown, options: locks(shown.options) }
        }
  // A short catalogue can fit without reserving space for a full model list. Keep the level column if any item can use it.
  const short = entry && board.groups.reduce((count, group) => count + group.options.length, 0) <= 5
  const compact = short && !board.needsSettingsSpace?.()
  const inlineLevel =
    short
    && !hasOtherBoardLevels(levels(board.value))
    && board.groups.every(group => group.options.every(item => !hasOtherBoardLevels(levels(item.value))))
  // The maker's mark before the name, read from the ID; a service's own tile where the model goes through one.
  const art = face.leading ?? (entry && board.value && modelArt(board.value) ? <ModelTile model={board.value} size={14} /> : undefined)
  const leading =
    entry && board.fast ? (
      <span className="entry-lead">
        <Icon icon={Zap} size={14} className="entry-fast" />
        {art}
      </span>
    ) : (
      art
    )
  const longName = face.valueText && face.valueText.length > LONG_NAME ? face.valueText : undefined
  const hint = entry
    ? entryTip([
        face.valueText !== undefined && COPY.entryModel(face.valueText),
        face.hint,
        level?.valueText !== undefined && COPY.entryThinking(level.valueText),
        level?.hint,
        board.fast === true && COPY.entryFast,
      ])
    : (face.hint ?? longName)
  const focus = asked.part ?? (kind === 'thinking' ? 'levels' : 'list')
  // The model's other settings (速度) run across the board's foot, so the columns above never change size for them.
  const foot = entry && board.settings ? <div className="entry-foot-settings">{board.settings}</div> : undefined
  return (
    <>
      {board.effects}
      <ValuePicker
        label={COPY[kind]}
        lazy={entry}
        frosted={!board.panel}
        value={value}
        options={value ? [{ value, label: face.valueText! }] : []}
        {...(face.placeholder ? { placeholder: face.placeholder } : {})}
        {...(kind === 'thinking'
          ? {
              leading: (
                <span className="thinking-label" aria-hidden="true">
                  {COPY.thinking}
                </span>
              ),
            }
          : leading
            ? { leading }
            : {})}
        {...(level?.valueText !== undefined
          ? {
              trailing: (
                <span className="model-level">
                  <Icon icon={Brain} size={14} />
                  {inlineLevel ? level.valueText : <span className="model-level-text">{level.valueText}</span>}
                </span>
              ),
            }
          : {})}
        {...(face.next || level?.next ? { mark: <LiveDot live={false} label={COPY.nextMessage} /> } : {})}
        className={entry ? `${face.className} entry-picker` : face.className}
        menuChevron
        anchor={besideModel}
        // The input box's entry ends its line: the panel lines its end up with it, on the side of it with more room, so a
        // short window never cuts it off (the board gives way inside the layer).
        {...(withLevel ? { align: 'end' as const, side: 'auto' as const, tipSide: 'bottom' as const } : {})}
        width={board.panel || inlineLevel ? 'md' : 'lg'}
        pending={face.pending === true || level?.pending === true}
        {...(pendingLabel !== undefined ? { pendingLabel } : {})}
        disabled={disabled}
        disabledReason={readbackHint ?? face.disabledReason}
        // A long model name truncates on the chip; hovering shows it whole. The entry's hover says all it sets in words.
        {...(hint ? { hint } : {})}
        onOpenChange={open => {
          board.onOpenChange?.(open)
          if (open) browseAccounts()
          else asked.clear()
        }}
        onValueChange={() => {}}
        // A slash argument (/model <query>) opens the panel on that search; the board fills its own field from it.
        {...(kind === 'model' && request && !disabled ? { searchRequest: request } : {})}
        panel={
          board.panel ?? (
            <PickerBoard
              lazy={lazy}
              label={COPY.model}
              levelsLabel={COPY.thinking}
              levelsIcon={<Icon icon={Brain} size={14} />}
              sources={sources}
              sourceLabels={board.onSourceChange !== undefined}
              onSourceChange={id => {
                browseAccounts(id)
                board.onSourceChange?.(id)
              }}
              foldedGroups={preferences.folded}
              onGroupFold={foldModelGroup}
              value={board.value}
              levels={levels}
              onItem={board.onModel}
              onLevel={board.onLevel}
              staysOn={board.staysOn}
              focus={focus}
              keyCaps={pickCaps}
              pickIndex={event => pickIndex(event)}
              searchMatch={(item, query) => fuzzyModelMatch(item.label, query)}
              query={kind === 'model' ? request : undefined}
              settings={entry ? undefined : board.settings}
              footer={board.footer}
              {...(entry
                ? {
                    keepOpen: true,
                    compact,
                    fixedLevelPlacement: inlineLevel ? 'inline' : 'column',
                    ...(foot ? { foot } : {}),
                  }
                : {})}
              className={kind === 'thinking' ? 'model-board is-thinking' : entry ? 'model-board is-entry' : 'model-board'}
            />
          )
        }
      />
    </>
  )
}

/** The entry's hover: the model and its thinking, each in words, with what each means. */
function entryTip(parts: ReadonlyArray<string | false | undefined>): ReactNode {
  const lines = parts.filter((line): line is string => typeof line === 'string' && line.length > 0)
  if (!lines.length) return undefined
  return (
    <span className="entry-tip">
      {lines.map(line => (
        <span key={line}>{line}</span>
      ))}
    </span>
  )
}

function isBrief(value: unknown): value is Brief {
  return (
    typeof value === 'object'
    && value !== null
    && 'label' in value
    && typeof (value as { label?: unknown }).label === 'string'
    && !isValidElement(value)
  )
}

/** A Brief or a few words, at the foot of the levels column. */
function noteOf(note: string | Brief | ReactNode | undefined): ReactNode {
  if (note === undefined) return undefined
  return isBrief(note) ? <BriefHint brief={note} className="model-note" /> : note
}

/** Where the levels of a service's model that declares none are set; that it runs on its own default is the row's hover. */
function ServiceThinkingLink({ onConfigure }: { onConfigure: () => void }) {
  return (
    <div className="model-thinking-setup">
      <MenuFooterLink closes onClick={onConfigure}>
        {COPY.configureThinking}
      </MenuFooterLink>
    </div>
  )
}

/** A model setting the Harness reports besides thinking (a speed): a few values as segments, more as a row. */
function ConfigRow({
  option,
  pending = false,
  disabledReason,
  onChoose,
}: {
  option: SessionConfigOption
  /** Its own write is under way: the row says so, and the rest of the panel does not. */
  pending?: boolean
  disabledReason: string | undefined
  onChoose: (value: string) => void
}) {
  const values = agentConfigValues(option)
  const name = escapeHiddenCharacters(option.name)
  const disabled = disabledReason !== undefined
  if (values.length >= 2 && values.length <= 3 && !values.some(item => item.group))
    return (
      <div className="model-setting" aria-busy={pending || undefined}>
        <span className="model-setting-name">{name}</span>
        <SegmentedControl
          label={name}
          size="xs"
          value={option.currentValue}
          disabled={disabled}
          options={values.map(item => {
            const title = disabledReason ?? item.unavailable ?? item.description
            return {
              value: item.value,
              label: escapeHiddenCharacters(item.name),
              ...(item.unavailable ? { disabled: true } : {}),
              ...(title ? { title: escapeHiddenCharacters(title) } : {}),
            }
          })}
          onValueChange={onChoose}
        />
      </div>
    )
  return (
    <div className="model-setting" aria-busy={pending || undefined}>
      <span className="model-setting-name">{name}</span>
      <ValuePicker
        lazy
        size="xs"
        align="end"
        side="auto"
        frosted
        label={name}
        value={option.currentValue}
        {...pickerValues(
          values.map(item => ({
            ...itemHeading(item),
            value: item.value,
            label: escapeHiddenCharacters(item.name),
            ...(item.description ? { description: escapeHiddenCharacters(item.description) } : {}),
            ...(item.unavailable ? { disabledReason: escapeHiddenCharacters(item.unavailable) } : {}),
          })),
        )}
        disabled={disabled}
        disabledReason={disabledReason}
        searchable={values.length > 8}
        onValueChange={onChoose}
      />
    </div>
  )
}

// ---- The built-in Harness: Latch's own services ---------------------------------------------------------------------

function builtinLevels(
  catalog: HostCatalog,
  chosen: ModelRef | undefined,
  key: string | undefined,
  onManageModels?: ((providerId?: string) => void) | undefined,
): BoardLevels<string> {
  const [providerId = '', name = ''] = key?.split('\u0000') ?? []
  const ref = key ? { providerId, model: name } : chosen
  if (!ref) return { value: MODEL_DEFAULT_LEVEL, options: defaultOnly() }
  const levels = thinkingLevels(catalog, ref)
  const current = chosen !== undefined && sameModelId(chosen, ref)
  // Another model keeps the level when it declares it too (`switchModel`): what choosing it would start on.
  const effort = chosen?.effort !== undefined && (current || levels.includes(chosen.effort)) ? chosen.effort : undefined
  const withdrawn = current && effort !== undefined && !levels.includes(effort)
  const provider = findProvider(catalog, ref.providerId)
  const configurable = provider !== undefined && provider.kind !== 'demo' && provider.kind !== 'plugin'
  return {
    value: effort ?? MODEL_DEFAULT_LEVEL,
    options: [
      ...defaultOnly().map(option => (levels.length === 0 ? { ...option, hint: REASONING_COPY.serviceDefault } : option)),
      ...levels.map(level => ({ value: level, label: thinkingWord(level) })),
      ...(withdrawn ? [{ value: effort, label: thinkingWord(effort), disabledReason: COPY.levelUnavailable }] : []),
    ],
    note: withdrawn ? (
      noteOf(COPY.chooseAnotherLevel(thinkingWord(effort)))
    ) : levels.length === 0 ? (
      onManageModels && configurable ? (
        <ServiceThinkingLink onConfigure={() => onManageModels(ref.providerId)} />
      ) : undefined
    ) : undefined,
  }
}

function withLevel(key: string | undefined, chosen: ModelRef | undefined, level: string): ModelRef | undefined {
  const [providerId = '', name = ''] = key?.split('\u0000') ?? []
  const ref = key ? { providerId, model: name } : chosen
  if (!ref) return undefined
  return { providerId: ref.providerId, model: ref.model, ...(level === MODEL_DEFAULT_LEVEL ? {} : { effort: level }) }
}

/** Groups without the line under each option: a panel row is the model alone. */
const plain = (groups: Array<PickerGroup<string>>) =>
  groups.map(group => ({ ...group, options: group.options.map(option => ({ ...option, description: undefined })) }))

// ---- A Harness with its own models ----------------------------------------------------------------------------------

const isModelSetting = (option: SessionConfigOption) => option.category === 'model_config'

/** The current model can report settings even before there are separate entries for other models. */
function hasModelSettings({ catalogue }: HarnessInfo): boolean {
  if (catalogue?.options.some(isModelSetting)) return true
  return (catalogue?.perModel ?? []).some(entry => entry.options.some(isModelSetting))
}

interface HarnessThinking {
  /** The thinking of the model in use, as reported or as the draft knows it. */
  option: SessionConfigOption | undefined
  note?: string | Brief | ReactNode | undefined
  /** While the Harness reported no levels: what its lone 默认 means, on hover of that row and of the chip. */
  defaultHint?: string | undefined
  /** Rows under the levels: reading what the picked model offers. */
  footer?: ReactNode
  hint?: string | undefined
  /** Another model in the panel: the thinking a pick of it would offer, as the Host knows it. */
  of?: ((value: string) => SessionConfigOption | undefined) | undefined
  /** Another model in the panel with no thinking option: an optional note under 默认. */
  noteOf?: ((value: string) => ReactNode | undefined) | undefined
  /** Another model in the panel with no thinking option: hover text on its lone 默认 row. */
  defaultHintOf?: ((value: string) => string | undefined) | undefined
  /** Choosing another model and a level of it at once. */
  pickWith?: ((value: string, configId: string, level: string) => void) | undefined
}

/**
 * A Harness's own models with their thinking and other options, from one list: a running session's `config`, or for a
 * draft the list its last session offered. A pick is an intent, written to the session or kept for the start.
 */
function harnessBoard({
  catalog,
  harness,
  config: given,
  reported,
  state,
  slow,
  ownPick = false,
  canQueue = false,
  waitingName,
  onRefresh,
  onConfig,
  manage,
  locked,
  disabled,
  note: noteOverride,
  rows,
  panel,
  reading = false,
  onOpenChange,
  service,
  computer,
  defaultModel,
  recorded,
  thinking,
}: {
  catalog: HostCatalog
  harness: HarnessInfo | undefined
  config: readonly SessionConfigOption[]
  reported?: string | undefined
  state: AgentConfigState
  /** A write has waited long enough to say whose answer it waits for. */
  slow: boolean
  /** The write under way is the panel's own pick, among what its option offers (`withPicked`). */
  ownPick?: boolean | undefined
  /** The model panel may still accept picks for this same account while its own write is pending. */
  canQueue?: boolean | undefined
  /** Who a slow write waits on, when different from the currently running Harness (e.g., an account move's target). */
  waitingName?: string | undefined
  onRefresh?: (() => void | Promise<void>) | undefined
  onConfig: (configId: string, value: string) => void | Promise<unknown>
  manage: ReactNode
  locked?: string | undefined
  disabled?: boolean | undefined
  note?: string | null | undefined
  rows?: ReactNode
  panel?: ReactNode
  reading?: boolean
  onOpenChange?: ((open: boolean) => void) | undefined
  service?:
    | { picked?: ModelRef | undefined; onPick?: (model: ModelRef | undefined) => void }
    | { session: true; route?: TaskSummary['modelRoute']; routeRefreshNeeded?: boolean | undefined }
  computer?: string | undefined
  defaultModel?: string | undefined
  /** Raw stored picks before unoffered values fall back to `option.currentValue`, so re-picking the default replaces stale values. */
  recorded?: Readonly<Record<string, string>> | undefined
  thinking: HarnessThinking
}): Board {
  const { busy, feedback } = state
  // IDs typed for the Harness's own login are no model of the service a session's route goes to.
  const routed = service !== undefined && 'session' in service && service.route !== undefined
  const config = withTypedModels(given, routed ? undefined : harness?.customModels)
  const blocked = agentConfigBlocked(state)
  const blockedReason = blocked ? (feedback?.kind === 'unknown' ? REASONING_COPY.unknown : COPY.switchBusy) : undefined
  const choose = (id: string, value: string) => {
    const intent = agentConfigChoice(config, id, value, canQueue ? { ...state, busy: null } : state, recorded)
    if (intent) return onConfig(intent.configId, intent.value)
    return undefined
  }
  const modelOption = config.find(option => option.category === 'model')
  const others = config.filter(isModelSetting)
  const name = harness ? harnessName(harness) : 'Harness'
  const reportedOr = modelOption ? agentConfigLabel(modelOption) || reported : reported
  const picked = service && 'picked' in service ? service.picked : undefined
  const session = service && 'session' in service ? { route: service.route, routeRefreshNeeded: service.routeRefreshNeeded } : undefined
  const pickedProvider = findProvider(catalog, picked?.providerId ?? session?.route?.providerId)
  const text = picked ? picked.model : (reportedOr ?? REASONING_COPY.defaultModel)
  const note = noteOverride === null ? undefined : (noteOverride ?? unreportedModelNote(name, true, config))
  // A quick write should not flash every row grey. Only the panel's own queue accepts edits during a write.
  const calm = calmWrite(state, ownPick, slow)
  const rowsReason = calm || canQueue ? undefined : blockedReason
  // A write that says so: a switch of model source at once, any other once it keeps waiting.
  const shown = busy !== null && !calm
  const writing = shown && busy === modelOption?.id
  const ownFeedback = feedbackFor(feedback, [modelOption?.id, ...others.map(option => option.id)])
  const currentUnavailable =
    !picked && session ? modelOption?.options.find(item => item.value === modelOption.currentValue)?.unavailable : undefined
  const groups = ownModelGroups(
    catalog,
    harness,
    modelOption
      ? agentConfigValues(modelOption).map(item => {
          const itemReason = item.unavailable ? escapeHiddenCharacters(item.unavailable) : rowsReason
          return {
            value: item.value,
            label: escapeHiddenCharacters(item.name),
            ...itemHeading(item),
            ...defaultTag(item.value, defaultModel),
            ...(itemReason ? { disabledReason: itemReason } : {}),
          }
        })
      : [{ value: OWN_MODEL, label: reportedOr ?? REASONING_COPY.defaultModel }],
    session,
    computer,
  )
  // The queue is scoped to the selected account. A gateway switch still needs an idle session.
  if (canQueue && blockedReason) {
    for (const group of groups) {
      if (!group.gateway) continue
      for (const item of group.options) item.disabledReason ??= blockedReason
    }
  }
  const unusable = unusableServices(catalog, harness, computer, session)
  // The panel holds choices; where a service's requests go is on its source (hover, or tap on a phone). Only a state
  // that needs acting on is a line.
  const failure = session?.route ? routeService(catalog, session.route, computer).unusable?.note : undefined
  const bypassed = session?.route?.bypassed && !failure
  const value = picked ? serviceValue(picked) : (modelOption?.currentValue ?? OWN_MODEL)

  // Thinking: the levels of the model in use, or of another as far as the Host knows them.
  const own = thinking.option
  const levelWriting = shown && (busy === own?.id || busy === modelOption?.id)
  const thinkingFeedback = feedbackFor(feedback, [own?.id])
  const targetDisabled = (other: string) => groups.flatMap(group => group.options).find(item => item.value === other)?.disabledReason
  const levelsOf = (
    option: SessionConfigOption | undefined,
    current: boolean,
    defaultHint?: string,
    disabledReason?: string,
  ): BoardLevels<string> => {
    if (!option)
      return {
        value: MODEL_DEFAULT_LEVEL,
        options: defaultHint ? [{ ...defaultOnly()[0]!, hint: defaultHint }] : defaultOnly(),
      }
    const lock = current ? rowsReason : disabledReason
    return {
      value: option.currentValue,
      options: agentConfigValues(option).map(item => {
        const reason =
          lock ?? (item.value !== option.currentValue && item.unavailable ? escapeHiddenCharacters(item.unavailable) : undefined)
        return {
          value: item.value,
          label: escapeHiddenCharacters(item.name),
          ...(reason ? { disabledReason: reason } : {}),
        }
      }),
    }
  }
  const levels = (other: string | undefined): BoardLevels<string> => {
    const current = other === undefined || other === value
    if (current) {
      const notice = (feedback && thinkingFeedback) || thinking.footer
      return {
        ...levelsOf(own, true, thinking.defaultHint),
        pending: reading || levelWriting,
        note:
          own?.source === 'launch' || thinking.note || notice ? (
            <>
              {noteOf(own?.source === 'launch' ? MODE_COPY.launchSetting : thinking.note)}
              {feedback && thinkingFeedback && <ConfigFeedback feedback={feedback} onRefresh={onRefresh} />}
              {thinking.footer}
            </>
          ) : undefined,
      }
    }
    const otherOption = thinking.of?.(other)
    const otherNote = !otherOption ? thinking.noteOf?.(other) : undefined
    const otherHint = !otherOption ? thinking.defaultHintOf?.(other) : undefined
    return {
      ...levelsOf(otherOption, false, otherHint, targetDisabled(other)),
      pending: shown && busy === modelOption?.id,
      ...(otherNote ? { note: otherNote } : {}),
    }
  }

  const pickModel = (next: string) => {
    // In a session, another service's model or the Harness's own while on a service moves the session there.
    if (session && parseModelChoice(next)) {
      if (modelOption && !blocked) void onConfig(modelOption.id, next)
      return
    }
    // Re-selecting or changing models on the active gateway service after `model-route-changed` dispatches a route refresh
    // using the service's own model ID rather than a Harness-prefixed option value.
    if (session?.route && session.routeRefreshNeeded && modelOption && !blocked) {
      const model = resolveRouteServiceModel(catalog, session.route, modelOption, next)
      void onConfig(modelOption.id, serviceValue({ providerId: session.route.providerId, model }))
      return
    }
    const ref = serviceRef(next)
    if (ref || picked) {
      // Leaving a service for one of the Harness's own models, its current one included.
      if (service && 'onPick' in service) service.onPick?.(ref)
      if (!ref && modelOption && next !== modelOption.currentValue) void onConfig(modelOption.id, next)
      return
    }
    if (modelOption) void choose(modelOption.id, next)
  }
  const thinkingLabel = own && !(canQueue && own.currentValue === MODEL_DEFAULT_LEVEL) ? agentConfigLabel(own) : REASONING_COPY.defaultLevel

  const waitingFor = waitingName ?? name
  const pendingLabel = reading ? COPY.reading : canQueue ? null : slow ? COPY.waitingFor(waitingFor) : COPY.switching
  return {
    model: {
      valueText: escapeHiddenCharacters(feedback?.kind === 'unknown' && ownFeedback ? COPY.outcomeUnknown(text) : text),
      ...(pickedProvider
        ? { leading: <ProviderTile provider={pickedProvider} size={14} /> }
        : currentUnavailable
          ? { leading: <Icon icon={AlertGlyph} size={14} /> }
          : {}),
      className: [picked || reportedOr !== undefined ? 'model-picker is-id' : 'model-picker', currentUnavailable ? 'is-warn' : '']
        .filter(Boolean)
        .join(' '),
      pending: writing || reading || (canQueue && slow),
      pendingLabel,
      disabled: locked !== undefined || disabled === true,
      disabledReason: locked,
      ...(currentUnavailable
        ? { hint: escapeHiddenCharacters(currentUnavailable) }
        : canQueue && slow
          ? { hint: COPY.waitingFor(waitingFor) }
          : {}),
    },
    thinking: {
      valueText: escapeHiddenCharacters(
        feedback?.kind === 'unknown' && own && thinkingFeedback ? COPY.outcomeUnknown(thinkingLabel) : thinkingLabel,
      ),
      className: (own?.options.length ?? 0) <= 1 ? 'thinking-picker is-fixed' : 'thinking-picker',
      pending: reading || (shown && own !== undefined && busy === own.id),
      pendingLabel,
      disabled: locked !== undefined || disabled === true,
      disabledReason: locked,
      hint: thinking.hint ?? (own ? undefined : thinking.defaultHint),
    },
    groups,
    value,
    levels,
    onModel: pickModel,
    onLevel: (model, level) => {
      if (model === undefined || model === value) {
        // Real options (including Codex gateway's `~default`) are validated by option membership, never blocked by the synthetic default sentinel.
        if (own && own.options.some(item => item.value === level)) void choose(own.id, level)
        return
      }
      const other = thinking.of?.(model)
      if (other && thinking.pickWith && other.options.some(item => item.value === level)) thinking.pickWith(model, other.id, level)
      else pickModel(model)
    },
    // A session's switch is answered later: the panel stays on the levels, which follow once it is.
    staysOn: next => (session ? next !== value && (!blocked || canQueue) : levels(next).options.length > 1),
    // Codex's speed option on its priority tier.
    fast: others.some(option => option.id === 'service_tier' && option.currentValue === 'priority'),
    settings: others.length ? (
      <>
        {others.map(option => (
          <ConfigRow
            key={option.id}
            option={option}
            pending={shown && busy === option.id}
            disabledReason={locked ?? rowsReason ?? (disabled ? '' : undefined)}
            onChoose={next => {
              void choose(option.id, next)
            }}
          />
        ))}
      </>
    ) : undefined,
    footer: (
      <>
        <UnusableServices services={unusable} />
        {note && <p className="model-note">{note}</p>}
        {rows}
        {failure && (
          <p className="model-note" data-tone="error">
            {failure}
          </p>
        )}
        {!failure && currentUnavailable && (
          <p className="model-note" data-tone="warn">
            <Icon icon={AlertGlyph} size={12} />
            <span>{COPY.modelUnavailableNote(escapeHiddenCharacters(text), name)}</span>
          </p>
        )}
        {bypassed && (
          <p className="model-note" data-tone="warn">
            {COPY.bypassedPrefix}
            {name}
            {COPY.bypassedSuffix}
          </p>
        )}
        {feedback && ownFeedback && <ConfigFeedback feedback={feedback} onRefresh={onRefresh} />}
        {manage}
      </>
    ),
    ...(panel ? { panel } : {}),
    ...(onOpenChange ? { onOpenChange } : {}),
  }
}

// ---- A new session ------------------------------------------------------------------------------------------------

/** Same-preset accounts share an icon and can report identical model IDs; every row retains its owning definition. */
function accountModelBoard(
  board: Board,
  current: HarnessInfo,
  accounts: HarnessInfo[],
  choice: ComposerChoice,
  onChoice: DraftBoardProps['onChoice'],
  disabled: boolean,
  sharedOnly = false,
): Board {
  const own = board.groups[0]!
  const rowKey = (id: string, value: string) => JSON.stringify([id, value])
  const rows = new Map<string, { account: HarnessInfo; value: string }>()
  const ownPicks = (account: HarnessInfo) => withOwnDefault(account.id === current.id ? choice.config : choice.otherPicks?.[account.id])
  const presetName = AGENT_PRESETS.find(preset => preset.id === current.presetId)?.name
  const groups = accounts.map(account => {
    const name = harnessName(account)
    const railLabel = presetName ? harnessAccountAlias(name, presetName) : undefined
    const config = draftConfig(account, ownPicks(account))
    const model = config?.config.find(option => option.category === 'model')
    const options =
      account.id === current.id
        ? own.options
        : model
          ? agentConfigValues(model).map(item => ({
              value: item.value,
              label: escapeHiddenCharacters(item.name),
              ...itemHeading(item),
              ...defaultTag(item.value, defaultModelOf(account)),
            }))
          : [{ value: OWN_MODEL, label: REASONING_COPY.defaultModel }]
    return {
      id: account.id,
      label: name,
      ...(railLabel === undefined ? {} : { railLabel }),
      ...(sharedOnly && account.id !== current.id ? { hint: COPY.sharedStore } : {}),
      media: <HarnessTile harness={account} size={16} />,
      options: options.map(item => {
        const key = rowKey(account.id, item.value)
        rows.set(key, { account, value: item.value })
        return {
          ...item,
          value: key,
          media: <ModelTile model={item.value} size={16} fallback={<HarnessTile harness={account} size={16} />} />,
        }
      }),
    }
  })
  const forModel = (account: HarnessInfo, value?: string) => {
    const picks = ownPicks(account)
    const model = draftConfig(account, picks)?.config.find(option => option.category === 'model')
    return value !== undefined && model ? { ...picks, [model.id]: value } : picks
  }
  const move = (account: HarnessInfo, config: Record<string, string>) => {
    if (!disabled) onChoice({ harnessId: account.id, ...harnessPicks(choice, account.id), config })
  }
  const thinking = (account: HarnessInfo, config: Record<string, string>) =>
    draftConfig(account, config)?.config.find(option => option.category === 'thought_level')
  const levels = (key: string | undefined) => {
    const row = key === undefined ? undefined : rows.get(key)
    if (!row || row.account.id === current.id) return board.levels(row?.value ?? key)
    const option = thinking(row.account, forModel(row.account, row.value))
    return option
      ? {
          value: option.currentValue,
          options: agentConfigValues(option).map(item => ({ value: item.value, label: escapeHiddenCharacters(item.name) })),
        }
      : { value: MODEL_DEFAULT_LEVEL, options: defaultOnly() }
  }
  return {
    ...board,
    groups: [...groups, ...board.groups.slice(1)],
    value:
      board.value !== undefined && own.options.some(item => item.value === board.value) ? rowKey(current.id, board.value) : board.value,
    levels,
    onSourceChange: id => {
      const account = accounts.find(item => item.id === id)
      if (account && (account.id !== current.id || (board.value && serviceRef(board.value)))) move(account, forModel(account))
    },
    onModel: key => {
      const row = rows.get(key)
      if (!row || row.account.id === current.id) board.onModel(row?.value ?? key)
      else move(row.account, forModel(row.account, row.value))
    },
    onLevel: (key, level) => {
      const row = key === undefined ? undefined : rows.get(key)
      if (!row || row.account.id === current.id) board.onLevel(row?.value ?? key, level)
      else {
        const picks = forModel(row.account, row.value)
        const option = thinking(row.account, picks)
        move(row.account, option && option.options.some(item => item.value === level) ? { ...picks, [option.id]: level } : picks)
      }
    },
    staysOn: key => hasOtherBoardLevels(levels(key)),
  }
}

/**
 * An open session's model panel on a Harness that switches accounts in a session: every ready account of its preset as
 * a source of its own models, the one it runs as first, as a new session shows them. A model of another account moves
 * the session there (`onAccount`) before the next message; one of the account it runs as is an ordinary change, except
 * on a Latch model service, where any account's own model leaves the service as that account. Whether the two keep one
 * session store is said on hover only.
 */
/** The model ID a row's value stands for: an own model's choice on a service, else the value. */
const tileModel = (value: string) => {
  const choice = parseModelChoice(value)
  return choice?.kind === 'own' ? choice.value : value
}

export function sessionAccountBoard(
  board: Board,
  current: HarnessInfo,
  accounts: HarnessInfo[],
  move: {
    modelId: string | undefined
    /** On a Latch model service: an own model goes as `ownChoice`, and with the account. */
    routed: boolean
    /** Why another account cannot be chosen now: a turn runs, an approval waits, a write is out. */
    blocked: string | undefined
    /** Another write is already in flight quietly (`calmWrite`): ignore duplicate picks without greying rows. */
    busy?: boolean | undefined
    reading?: (account: HarnessInfo) => boolean
    onPickSettings?: SessionBoardProps['onPickSettings']
    onAccount: (account: string, configId: string, value: string) => void | Promise<unknown>
    /** Sets a level on the target account after `onAccount` succeeds. */
    onLevel?: ((configId: string, value: string) => void | Promise<unknown>) | undefined
  },
): Board {
  const own = board.groups[0]!
  const rowKey = (id: string, value: string) => JSON.stringify([id, value])
  const rows = new Map<string, { account: HarnessInfo; value: string }>()
  const presetName = AGENT_PRESETS.find(preset => preset.id === current.presetId)?.name
  const groups = accounts.map(account => {
    const name = harnessName(account)
    const railLabel = presetName ? harnessAccountAlias(name, presetName) : undefined
    const mine = account.id === current.id
    const listed = mine ? undefined : draftConfig(account, withOwnDefault(undefined))?.config.find(option => option.category === 'model')
    const loading = !mine && !listed && move.reading?.(account)
    const options = mine
      ? own.options
      : (listed
          ? agentConfigValues(listed).map(item => ({
              value: item.value,
              label: escapeHiddenCharacters(item.name),
              ...itemHeading(item),
              ...defaultTag(item.value, defaultModelOf(account)),
            }))
          : [{ value: '', label: loading ? COPY.reading : REASONING_COPY.defaultModel }]
        ).map(item => ({
          ...item,
          value: move.routed ? ownChoice(item.value) : item.value,
          ...(loading || move.blocked ? { disabledReason: move.blocked ?? COPY.reading } : {}),
        }))
    const shared = !mine && account.sessionStore !== undefined && account.sessionStore === current.sessionStore
    return {
      id: account.id,
      label: name,
      ...(railLabel === undefined ? {} : { railLabel }),
      ...(mine ? {} : { hint: shared ? COPY.sharedStore : COPY.ownStore }),
      media: <HarnessTile harness={account} size={16} />,
      options: options.map(item => {
        const key = rowKey(account.id, item.value)
        rows.set(key, { account, value: item.value })
        return {
          ...item,
          value: key,
          media: <ModelTile model={tileModel(item.value)} size={16} fallback={<HarnessTile harness={account} size={16} />} />,
        }
      }),
    }
  })
  const thinkingFor = (account: HarnessInfo, rawValue: string) => {
    const modelValue = tileModel(rawValue)
    const listed = draftConfig(account, withOwnDefault(undefined))?.config.find(option => option.category === 'model')
    const picks = modelValue && listed ? { [listed.id]: modelValue } : withOwnDefault(undefined)
    return draftConfig(account, picks)?.config.find(option => option.category === 'thought_level')
  }
  const levels = (key: string | undefined): BoardLevels<string> => {
    const row = key === undefined ? undefined : rows.get(key)
    if (!row || row.account.id === current.id) return board.levels(row?.value ?? key)
    const option = thinkingFor(row.account, row.value)
    if (!option) return { value: MODEL_DEFAULT_LEVEL, options: defaultOnly() }
    return {
      value: option.currentValue,
      options: agentConfigValues(option).map(item => ({
        value: item.value,
        label: escapeHiddenCharacters(item.name),
        ...(move.blocked ? { disabledReason: move.blocked } : {}),
      })),
    }
  }
  const pick = (row: { account: HarnessInfo; value: string }, level?: ModelPick): false | void | Promise<unknown> => {
    const mine = row.account.id === current.id
    if (mine && !(move.routed && parseModelChoice(row.value)?.kind === 'own')) {
      board.onModel(row.value)
      return false
    }
    if (!move.modelId || move.blocked || move.busy || (!row.value && move.reading?.(row.account))) return false
    if (move.onPickSettings && !move.routed && row.account.catalogue && row.value) {
      move.onPickSettings({ configId: move.modelId, value: row.value }, level, row.account.id)
      return false
    }
    return move.onAccount(row.account.id, move.modelId, row.value)
  }
  return {
    ...board,
    groups: [...groups, ...board.groups.slice(1)],
    value:
      board.value !== undefined && own.options.some(item => item.value === board.value) ? rowKey(current.id, board.value) : board.value,
    levels,
    onModel: key => {
      const row = rows.get(key)
      if (!row) board.onModel(key)
      else void pick(row)
    },
    onLevel: (key, level) => {
      const row = key === undefined ? undefined : rows.get(key)
      if (!row) board.onLevel(key, level)
      else if (row.account.id === current.id && !(move.routed && parseModelChoice(row.value)?.kind === 'own'))
        board.onLevel(row.value, level)
      else {
        const option = thinkingFor(row.account, row.value)
        const follow = option?.options.some(item => item.value === level) ? { configId: option.id, value: level } : undefined
        const switched = pick(row, follow)
        if (switched !== false && follow && move.onLevel) {
          void Promise.resolve(switched).then(ok => {
            if (ok !== false) void move.onLevel?.(follow.configId, level)
          })
        }
      }
    },
    staysOn: key => {
      const row = rows.get(key)
      if (!row || row.account.id === current.id) return board.staysOn?.(row?.value ?? key) ?? false
      return !move.blocked && hasOtherBoardLevels(levels(key))
    },
  }
}

export interface DraftBoardProps {
  catalog: HostCatalog
  choice: ComposerChoice
  selectedCount?: number | undefined
  onChoice: (patch: Partial<ComposerChoice>) => void
  access: Access
  disabled: boolean
  /** The composer may select another account for this preset (`'shared'` limits choices to shared-session-store accounts). */
  chooseAccount?: boolean | 'shared'
  onManageModels?: ((providerId?: string) => void) | undefined
  onProvidersChanged?: (() => void) | undefined
  /** A read of the Harness's lists, or the IDs typed for it, changed. */
  onRead?: (() => void | Promise<void>) | undefined
  /** The Host computer's name on a page that is not the Latch app on it; see `onComputer`. */
  computer?: string | undefined
}

/** The model and thinking of a new session. A Harness with its own models tells Latch nothing before it starts. */
function useDraftBoard({
  catalog,
  choice,
  selectedCount,
  onChoice,
  access,
  disabled,
  onManageModels,
  chooseAccount = false,
  onProvidersChanged,
  onRead,
  computer,
}: DraftBoardProps): Board {
  const [adding, setAdding] = useState(false)
  const [typing, setTyping] = useState(false)
  const [panelOpen, setPanelOpen] = useState(false)
  const preferences = useModelPreferences()
  const entries = engineEntries(catalog, choice.workspaceId, selectedCount)
  const listedHarness = entries.find(entry => entry.harness.id === choice.harnessId)?.harness
  const fallbackHarness =
    !listedHarness && chooseAccount === 'shared' ? catalog.harnesses.find(item => item.id === choice.harnessId) : undefined
  const fallbackShared = fallbackHarness ? sharedStoreAccounts(catalog, fallbackHarness, choice.workspaceId) : []
  const harness = listedHarness ?? (fallbackShared.length > 1 ? fallbackHarness : undefined)
  const reading = useReading(harness)
  const manage = onManageModels && (
    <MenuFooterLink icon={ModelGlyph} chevron={false} closes onClick={() => onManageModels()}>
      {COPY.manageModels}
    </MenuFooterLink>
  )
  if (!harness)
    return {
      model: {
        valueText: undefined,
        placeholder: COPY.model,
        className: 'model-picker',
        disabled: true,
        disabledReason: COPY.chooseHarness,
      },
      thinking: {
        valueText: REASONING_COPY.defaultLevel,
        className: 'thinking-picker is-fixed',
        disabled: true,
        disabledReason: COPY.levelsNeedHarness,
      },
      groups: [],
      value: undefined,
      levels: () => ({ value: MODEL_DEFAULT_LEVEL, options: defaultOnly() }),
      onModel: () => {},
      onLevel: () => {},
    }
  if (harness.capabilities.models.owner !== 'latch') {
    const name = harnessName(harness)
    const known = draftConfig(harness, choice.config)
    const modelOption = known?.config.find(option => option.category === 'model')
    const service = servicePick(catalog, harness, choice.config)
    // A model of its own replaces a service pick and drops unsupported model-following picks from the previous model.
    const pick = (configId: string, value: string) => {
      const modelSwitch = configId === modelOption?.id
      const base = modelSwitch ? withServicePick(choice.config, undefined) : choice.config
      const next = { ...base, [configId]: value }
      onChoice({ config: cleanModelPicks(harness, next, modelSwitch) ?? {} })
    }
    // Leaving a service for the Harness's own default is a choice of its own: remembered, and before a project's 默认模型.
    const pickService = (model: ModelRef | undefined) => {
      const raw = model ? withServicePick(choice.config, model, modelOption?.id)! : withOwnDefault(choice.config, modelOption?.id)
      onChoice({ config: cleanModelPicks(harness, raw, true) ?? {} })
    }
    // Raw picks for previewing another model's levels on hover/focus without running a second `draftConfig` pass.
    const rawPicksFor = (value: string): Record<string, string> => {
      const ref = serviceRef(value)
      if (ref) return withServicePick(choice.config, ref, modelOption?.id)!
      if (service) {
        const own = withOwnDefault(choice.config, modelOption?.id)
        return modelOption && value !== modelOption.currentValue ? { ...own, [modelOption.id]: value } : own
      }
      return modelOption ? { ...withServicePick(choice.config, undefined), [modelOption.id]: value } : (choice.config ?? {})
    }
    const committedPicksFor = (value: string): Record<string, string> => {
      const raw = rawPicksFor(value)
      const switchedModel =
        Boolean(serviceRef(value)) || Boolean(service) || (modelOption !== undefined && value !== modelOption.currentValue)
      return cleanModelPicks(harness, raw, switchedModel) ?? {}
    }
    const option = known?.config.find(item => item.category === 'thought_level')
    const pickedModel = modelOption?.currentValue
    const unknown = !service && known?.thinkingUnknown === true && pickedModel !== undefined
    // What a model nothing is known of offers is read in an empty session: by itself where that loads none of the
    // person's own code, on request otherwise.
    const readable = unknown && readsModel(harness, access)
    const bySelf = !disabled && !panelOpen && readable && harness.catalogueRead?.when === 'select'
    const serviceDefault = service !== undefined && !option && harness.capabilities.models.serviceThinking === true
    // One whose thinking is part of the model's name: the lone level says where to choose, on its hover.
    const inModel = harness.capabilities.models.thinkingInModel === true && !service
    const thinkingNote =
      serviceDefault && onManageModels ? <ServiceThinkingLink onConfigure={() => onManageModels(service.providerId)} /> : undefined
    const thinkingDefault = serviceDefault
      ? REASONING_COPY.serviceDefault
      : inModel
        ? COPY.useModelList
        : service || !known || known.thinkingUnknown
          ? undefined
          : unreportedThinkingNote(name, true, known.config, harness.capabilities.models.thinkingPerModel === true)
    const board = harnessBoard({
      catalog,
      harness,
      // The model's other settings (e.g. speed) are offered for the Harness's own models; on a service's model keep model and thinking.
      config: service
        ? (known?.config.filter(item => item.category === 'model' || item.category === 'thought_level') ?? [])
        : (known?.config ?? []),
      state: { busy: null },
      slow: false,
      onConfig: pick,
      manage,
      disabled,
      note: service
        ? null
        : known
          ? (unreportedModelNote(name, true, known.config) ?? null)
          : harness.catalogueRead || harness.offer
            ? null
            : unreportedModelNote(name, false, []),
      rows: (
        <CatalogueRows
          key={harness.id}
          harness={harness}
          access={access}
          disabled={disabled}
          unknownModel={unknown ? pickedModel : undefined}
          hasModels={modelOption !== undefined}
          ownModels={!service}
          onRead={onRead}
          onTypeModel={() => {
            setTyping(true)
          }}
        />
      ),
      panel:
        typing && modelOption ? (
          <TypedModelsPanel
            harness={harness}
            onBack={() => {
              setTyping(false)
            }}
            onChoose={model => {
              pick(modelOption.id, model)
              setTyping(false)
            }}
            onSaved={onRead}
          />
        ) : undefined,
      // Refresh progress belongs in the footer while the selected model and its levels are already usable.
      reading: reading && !service && (!modelOption || unknown),
      onOpenChange: open => {
        setPanelOpen(open)
        if (!open) setTyping(false)
        else if (harness.catalogue && !reading) void onRead?.()
      },
      service: { picked: service, onPick: pickService },
      computer,
      defaultModel: defaultModelOf(harness),
      recorded: choice.config,
      thinking: {
        option: service && !option ? undefined : option,
        note: thinkingNote,
        defaultHint: thinkingDefault,
        hint: serviceDefault ? REASONING_COPY.serviceDefault : undefined,
        of: value => draftConfig(harness, rawPicksFor(value))?.config.find(item => item.category === 'thought_level'),
        noteOf: value => {
          const ref = serviceRef(value)
          if (!ref || !harness.capabilities.models.serviceThinking) return undefined
          return onManageModels ? <ServiceThinkingLink onConfigure={() => onManageModels(ref.providerId)} /> : undefined
        },
        defaultHintOf: value =>
          serviceRef(value) && harness.capabilities.models.serviceThinking ? REASONING_COPY.serviceDefault : undefined,
        pickWith: (value, configId, level) => {
          onChoice({ config: { ...committedPicksFor(value), [configId]: level } })
        },
      },
    })
    const accounts =
      chooseAccount === 'shared'
        ? sharedStoreAccounts(catalog, harness, choice.workspaceId)
        : chooseAccount && harness.presetId
          ? entries.filter(entry => !entry.disabledReason && entry.harness.presetId === harness.presetId).map(entry => entry.harness)
          : []
    const multiple = accounts.length > 1 && accounts.some(account => account.account)
    const scoped = multiple ? accountModelBoard(board, harness, accounts, choice, onChoice, disabled, chooseAccount === 'shared') : board
    if (multiple) scoped.accountReads = { current: harness, accounts, access, onRead }
    // Size the short list for the tallest model, so switching speed support never shifts the next click.
    scoped.needsSettingsSpace = () => (multiple ? accounts.some(hasModelSettings) : hasModelSettings(harness))
    return { ...scoped, ...(bySelf ? { effects: <ReadPickedModel harness={harness} model={pickedModel} onRead={onRead} /> } : {}) }
  }
  const noService = !choice.model
  const groups = plain(modelGroups(catalog, preferences, choice.model, access))
  const provider = findProvider(catalog, choice.model?.providerId)
  const level = builtinLevels(catalog, choice.model, undefined, onManageModels)
  return {
    model: {
      valueText: choice.model?.model,
      placeholder: COPY.chooseModel,
      ...(provider ? { leading: <ProviderTile provider={provider} size={14} /> } : {}),
      className: choice.model ? 'model-picker is-id' : 'model-picker',
      disabled,
    },
    thinking: {
      valueText: choice.model?.effort ? thinkingWord(choice.model.effort) : REASONING_COPY.defaultLevel,
      className: level.options.length <= 1 ? 'thinking-picker is-fixed' : 'thinking-picker',
      disabled,
    },
    groups,
    value: choice.model ? modelKey(choice.model) : undefined,
    levels: key => builtinLevels(catalog, choice.model, key, onManageModels),
    onModel: key => {
      rememberModel(key)
      const [providerId = '', model = ''] = key.split('\u0000')
      onChoice({ model: switchModel(catalog, choice.model, { providerId, model }) })
    },
    onLevel: (key, chosen) => {
      const model = withLevel(key, choice.model, chosen)
      if (!model) return
      if (key) rememberModel(key)
      onChoice({ model })
    },
    footer: (
      <>
        <UnusableServices services={unusableServices(catalog, harness, computer)} />
        {access.admin ? (
          <MenuFooterLink
            icon={PlusGlyph}
            chevron={false}
            onClick={() => {
              setAdding(true)
            }}>
            {COPY.addService}
          </MenuFooterLink>
        ) : (
          noService && <MenuFooterNote>{SETUP_COPY.addProviderElsewhere()}</MenuFooterNote>
        )}
        {manage}
      </>
    ),
    ...(adding
      ? {
          panel: (
            <ModelAddPanel
              access={access}
              onCancel={() => {
                setAdding(false)
              }}
              onManage={onManageModels}
              onSaved={model => {
                rememberModel(modelKey(model))
                onChoice({ model })
                onProvidersChanged?.()
              }}
            />
          ),
        }
      : {}),
    onOpenChange: open => {
      setPanelOpen(open)
      if (!open) setAdding(false)
    },
  }
}

export function DraftModelControl({
  lazy,
  withLevel,
  readbackHint,
  ...props
}: DraftBoardProps & { lazy?: boolean; withLevel?: boolean; readbackHint?: string | undefined }) {
  return (
    <BoardChip lazy={lazy} board={useDraftBoard(props)} kind="model" readbackHint={readbackHint} {...(withLevel ? { withLevel } : {})} />
  )
}

export function DraftThinkingControl(props: DraftBoardProps) {
  return <BoardChip board={useDraftBoard(props)} kind="thinking" />
}

// ---- A session ----------------------------------------------------------------------------------------------------

export type SessionBoardProps = AgentConfigState & {
  computer?: string | undefined
  /** This device may read the session but not change it: why, as the chips' tooltip. */
  locked?: string | undefined
  /** The service the session's requests go to through Latch, fixed when it started. */
  route?: TaskSummary['modelRoute']
  /** True when the session hit `model-route-changed` and the running Harness supports refreshing the route in place. */
  routeRefreshNeeded?: boolean | undefined
  catalog: HostCatalog
  harness: HarnessInfo | undefined
  model: ModelRef | undefined
  current: ModelRef | undefined
  /** The model name the session last ran on, for when the agent lists no options. */
  reported?: string | undefined
  onModel: (model: ModelRef | undefined) => void
  config: readonly SessionConfigOption[]
  onRefresh?: (() => void | Promise<void>) | undefined
  onConfig: (configId: string, value: string) => void | Promise<unknown>
  onPickSettings?: ((pick: ModelPick, level?: ModelPick, account?: string) => void) | undefined
  preview?: ModelPreview | undefined
  onManageModels?: ((providerId?: string) => void) | undefined
  /**
   * The accounts the session can run as, the one it runs as (`harness`) first (`sessionAccounts`): each a source of its
   * own models. Empty or absent: only the session's own list.
   */
  accounts?: readonly HarnessInfo[] | undefined
  /** A session may browse another account's list without changing the executing account. */
  accountReads?: AccountReads | undefined
  /** Read or refresh the running Harness's model catalogue when an open session lacks a model selector. */
  catalogueReads?:
    | { access: Pick<DeviceAccess, 'scopes' | 'local' | 'admin'>; onRead?: (() => void | Promise<void>) | undefined }
    | undefined
  /** Moves the session to another account of its preset with that account's model `value`. */
  onAccount?: ((account: string, configId: string, value: string) => void | Promise<unknown>) | undefined
  /** Why the session cannot change accounts now (a turn runs, an approval waits). */
  accountBlocked?: string | undefined
  /** Called when the panel opens or closes. */
  onOpenChange?: ((open: boolean) => void) | undefined
}

const followsModelOption = (option: SessionConfigOption) => option.category === 'thought_level' || isModelSetting(option)
const modelSettings = (config: readonly SessionConfigOption[]) =>
  Object.fromEntries(config.filter(followsModelOption).map(item => [item.id, item.currentValue]))

/**
 * The options that follow `targetModel` on `harness` when the live session or its cached catalogue already knows them,
 * carrying over the session's current level and speed where `targetModel` offers them too; `undefined` when nothing is
 * known for `targetModel` yet so the live session's options stand in until the Host answers.
 */
function knownSessionFollows(
  harness: HarnessInfo | undefined,
  given: readonly SessionConfigOption[],
  modelId: string,
  targetModel: string,
  extraPick?: { configId: string; value: string },
): SessionConfigOption[] | undefined {
  if (parseModelChoice(targetModel)) return undefined
  if (given.find(item => item.category === 'model')?.currentValue === targetModel) {
    const live = given.filter(followsModelOption)
    return extraPick ? [...withPicked(live, extraPick, extraPick.configId)] : live
  }
  const carried = modelSettings(given)
  if (extraPick) carried[extraPick.configId] = extraPick.value
  const known = draftConfig(harness, { ...carried, [modelId]: targetModel })
  if (!known || known.thinkingUnknown) return undefined
  return known.config.filter(followsModelOption)
}

/**
 * The same panel in a session. The built-in Harness lists your services and a switch goes with the next message; a
 * Harness with its own models lists what it reported, and a change is written to it at once.
 */
function useSessionBoard({
  catalog,
  harness: running,
  model,
  current,
  reported,
  onModel,
  config,
  busy,
  feedback,
  onRefresh,
  onConfig,
  onPickSettings,
  preview,
  onManageModels,
  locked,
  route,
  routeRefreshNeeded,
  computer,
  accounts,
  accountReads,
  catalogueReads,
  onAccount,
  accountBlocked,
  onOpenChange,
}: SessionBoardProps): Board {
  // Only the panel previews a move. The Harness chip and all actual sends stay on the Host's confirmed account.
  const moving = preview?.account && preview.account !== running?.id ? accounts?.find(item => item.id === preview.account) : undefined
  const harness = moving ?? running
  const given = moving ? (draftConfig(moving, modelSettings(config))?.config ?? []) : config
  const reading = useAccountReading(accounts)
  const catalogueReading = useReading(harness)
  const preferences = useModelPreferences()
  const slow = useSlowWrite(
    busy !== null && (!!preview || given.some(option => (option.category === 'model' || followsModelOption(option)) && option.id === busy)),
  )
  // The panel's own pick, drawn as chosen while it is written; the Host's answer takes over once the write ends.
  const [pick, setPick] = useState<{ configId: string; value: string }>()
  const [queuedLevel, setQueuedLevel] = useState<{ model: string; configId: string; value: string }>()
  const [pendingAccount, setPendingAccount] = useState<{ accountId: string; configId: string }>()
  const givenModel = given.find(item => item.category === 'model')
  const previewModel = givenModel && (preview?.values.get(givenModel.id) ?? undefined)
  const activePick = givenModel && previewModel !== undefined ? { configId: givenModel.id, value: previewModel } : pick
  const baseConfig = withPicked(given, activePick, previewModel !== undefined ? (givenModel?.id ?? null) : busy)
  const targetService = (target: string): ModelRef | undefined => {
    const choice = parseModelChoice(target)
    if (choice?.kind === 'service') return { providerId: choice.providerId, model: choice.model }
    if (choice?.kind === 'own') return undefined
    return route && !route.bypassed ? { providerId: route.providerId, model: target } : undefined
  }
  const targetFollows = (target: string, extraPick?: { configId: string; value: string }): SessionConfigOption[] | undefined => {
    const choice = parseModelChoice(target)
    if (choice?.kind === 'service') {
      const picks = withServicePick(undefined, choice)!
      if (extraPick) picks[extraPick.configId] = extraPick.value
      return draftConfig(harness, picks)?.config.filter(followsModelOption) ?? []
    }
    if (choice?.kind === 'own') {
      const ownModel = harness?.catalogue?.options.find(item => item.category === 'model')
      const picks = choice.value && ownModel ? { [ownModel.id]: choice.value } : withOwnDefault(undefined)
      if (extraPick) picks[extraPick.configId] = extraPick.value
      return draftConfig(harness, picks)?.config.filter(followsModelOption) ?? []
    }
    if (route && !route.bypassed) {
      const picks = withServicePick(undefined, { providerId: route.providerId, model: target })!
      if (extraPick) picks[extraPick.configId] = extraPick.value
      return draftConfig(harness, picks)?.config.filter(followsModelOption) ?? []
    }
    return givenModel ? knownSessionFollows(harness, given, givenModel.id, target, extraPick) : undefined
  }
  const projected = (() => {
    if (!givenModel || baseConfig === given || activePick?.configId !== givenModel.id) return baseConfig
    const levelForModel = !preview && queuedLevel?.model === activePick.value ? queuedLevel : undefined
    const follows = targetFollows(activePick.value, levelForModel)
    if (follows !== undefined) return [...baseConfig.filter(item => !followsModelOption(item)), ...follows]
    return levelForModel ? withPicked(baseConfig, levelForModel, levelForModel.configId) : baseConfig
  })()
  const shownConfig = preview
    ? projected.map(option => {
        const value = preview.values.get(option.id)
        if (value === null) return { ...option, currentValue: MODEL_DEFAULT_LEVEL }
        return value !== undefined && followsModelOption(option) && option.options.some(item => item.value === value)
          ? { ...option, currentValue: value }
          : option
      })
    : projected
  const activeMove = !preview && busy !== null && pendingAccount?.configId === busy ? pendingAccount : undefined
  const targetAccount = activeMove ? accounts?.find(item => item.id === activeMove.accountId) : undefined
  // A deferred account move (target already has a cached catalogue, not leaving a gateway route) settles in milliseconds:
  // treat it as a calm write so rows do not flash grey, while a slower fallback still shows whose answer it waits for.
  const calmAccountMove = activeMove !== undefined && route === undefined && targetAccount?.catalogue !== undefined
  const ownPick = baseConfig !== given || calmAccountMove || !!preview
  const write = (configId: string, value: string, chainedLevel?: { model: string; configId: string; value: string }) => {
    setPendingAccount(undefined)
    if (onPickSettings && !(givenModel?.id === configId && parseModelChoice(value))) {
      setPick(undefined)
      setQueuedLevel(undefined)
      return onPickSettings({ configId, value }, chainedLevel)
    }
    setQueuedLevel(chainedLevel)
    setPick({ configId, value })
    return onConfig(configId, value)
  }
  const moveAccount = onAccount
    ? (account: string, configId: string, value: string) => {
        setPick(undefined)
        setQueuedLevel(undefined)
        setPendingAccount({ accountId: account, configId })
        return onAccount(account, configId, value)
      }
    : undefined
  const manage = onManageModels && (
    <MenuFooterLink icon={ModelGlyph} chevron={false} closes onClick={() => onManageModels()}>
      {COPY.manageModels}
    </MenuFooterLink>
  )
  if (harness?.capabilities.models.owner === 'latch' && catalog.providers.length > 0) {
    const provider = findProvider(catalog, model?.providerId)
    const word = model?.effort ? thinkingWord(model.effort) : REASONING_COPY.defaultLevel
    const switching = current !== undefined && model !== undefined && model.effort !== current.effort
    const level = builtinLevels(catalog, model, undefined, onManageModels)
    return {
      model: {
        valueText: model ? model.model : REASONING_COPY.defaultModel,
        ...(model && !sameModelId(model, current) ? { next: true, hint: COPY.nextMessage } : {}),
        ...(provider ? { leading: <ProviderTile provider={provider} size={14} /> } : {}),
        className: model ? 'model-picker is-id' : 'model-picker',
        disabled: locked !== undefined,
        disabledReason: locked,
      },
      thinking: {
        valueText: word,
        ...(switching ? { next: true, hint: COPY.nextMessage } : level.options.length <= 1 ? { hint: REASONING_COPY.serviceDefault } : {}),
        className: level.options.length <= 1 ? 'thinking-picker is-fixed' : 'thinking-picker',
        disabled: locked !== undefined,
        disabledReason: locked,
      },
      groups: plain(modelGroups(catalog, preferences, model)),
      value: model ? modelKey(model) : undefined,
      levels: key => builtinLevels(catalog, model, key, onManageModels),
      onModel: key => {
        rememberModel(key)
        const [providerId = '', name = ''] = key.split('\u0000')
        onModel(switchModel(catalog, model, { providerId, model: name }))
      },
      onLevel: (key, chosen) => {
        const next = withLevel(key, model, chosen)
        if (!next) return
        if (key) rememberModel(key)
        onModel(next)
      },
      footer: (
        <>
          <UnusableServices services={unusableServices(catalog, harness, computer)} />
          {model && !sameModel(model, current) && (
            <MenuFooterLink
              icon={UndoGlyph}
              chevron={false}
              closes
              onClick={() => {
                onModel(undefined)
              }}>
              {resetModelLabel(current)}
            </MenuFooterLink>
          )}
          {manage}
        </>
      ),
    }
  }
  const option = shownConfig.find(item => item.category === 'thought_level')
  const givenThinking = given.find(item => item.category === 'thought_level')
  const modelId = shownConfig.find(item => item.category === 'model')?.id
  // Only where 默认 sends no level: elsewhere the Harness's own default applies, as the note says.
  const routed = route !== undefined && !route.bypassed && harness?.capabilities.models.serviceThinking === true
  const name = harness ? harnessName(harness) : 'Harness'
  const state: AgentConfigState = { busy, ...(feedback ? { feedback } : {}) }
  const calm = calmWrite(state, ownPick, slow)
  const missingOwnModel = route === undefined && modelId === undefined
  const showCatalogueRows = Boolean(missingOwnModel && harness && catalogueReads && (harness.catalogueRead || harness.offer))
  const board = harnessBoard({
    catalog,
    harness,
    config: shownConfig,
    reported,
    state,
    slow,
    ownPick,
    canQueue: !!preview && !!onPickSettings && locked === undefined,
    ...(targetAccount ? { waitingName: harnessName(targetAccount) } : {}),
    onRefresh,
    onConfig: (configId, value) => write(configId, value),
    ...(onOpenChange ? { onOpenChange } : {}),
    manage,
    locked,
    ...(showCatalogueRows
      ? {
          reading: catalogueReading,
          rows: (
            <CatalogueRows
              key={harness!.id}
              harness={harness!}
              access={catalogueReads!.access}
              disabled={locked !== undefined}
              hasModels={false}
              ownModels
              onRead={catalogueReads!.onRead}
              onTypeModel={() => {}}
            />
          ),
        }
      : {}),
    service: { session: true, route, routeRefreshNeeded },
    computer,
    thinking: {
      option,
      note: routed && !option && onManageModels ? <ServiceThinkingLink onConfigure={() => onManageModels(route.providerId)} /> : undefined,
      defaultHint: routed
        ? !option
          ? REASONING_COPY.serviceDefault
          : undefined
        : harness?.capabilities.models.thinkingInModel
          ? COPY.useModelList
          : unreportedThinkingNote(name, true, shownConfig, harness?.capabilities.models.thinkingPerModel === true),
      hint: routed && !option ? REASONING_COPY.serviceDefault : undefined,
      // Another model (the Harness's own, another model of the same service, or another route): its levels as the Host
      // knows them; for an unread own model, fall back to the session's current levels. A level picked there moves the
      // session to that model, then sets the level.
      ...(modelId
        ? {
            of: (value: string) => {
              const known = targetFollows(value)
              return known !== undefined ? known.find(item => item.category === 'thought_level') : (option ?? givenThinking)
            },
            noteOf: (value: string) => {
              const svc = targetService(value)
              if (!svc || harness?.capabilities.models.serviceThinking !== true) return undefined
              return onManageModels ? <ServiceThinkingLink onConfigure={() => onManageModels(svc.providerId)} /> : undefined
            },
            defaultHintOf: (value: string) =>
              targetService(value) && harness?.capabilities.models.serviceThinking === true ? REASONING_COPY.serviceDefault : undefined,
            pickWith: (value: string, configId: string, level: string) => {
              if (onPickSettings && !parseModelChoice(value)) {
                void write(modelId, value, { model: value, configId, value: level })
                return
              }
              void Promise.resolve(write(modelId, value, { model: value, configId, value: level })).then(ok => {
                if (ok !== false) void write(configId, level)
              })
            },
          }
        : {}),
    },
  })
  if (!harness || !moveAccount || !accounts || accounts.length < 2 || accounts[0]?.id !== running?.id || locked !== undefined) return board
  const scoped = sessionAccountBoard(board, harness, [...accounts], {
    modelId,
    routed: route !== undefined,
    blocked:
      accountBlocked
      ?? (feedback?.kind === 'unknown' ? REASONING_COPY.unknown : busy !== null && (!calm || preview) ? COPY.switchBusy : undefined),
    busy: busy !== null,
    reading,
    onPickSettings,
    onAccount: moveAccount,
    onLevel: write,
  })
  if (accountReads && !accountBlocked && !agentConfigBlocked(state)) {
    scoped.accountReads = { current: harness, accounts, ...accountReads }
  }
  return scoped
}

/** Only the chip uses the submitted choices. The open panel's rows, current value and writes stay with the live session. */
function submittedBoardFace(
  board: Board,
  submitted: { choice: ComposerChoice; catalog: HostCatalog; hint: string; keepSessionFace?: boolean },
): Board {
  if (submitted.keepSessionFace) {
    return {
      ...board,
      model: {
        ...board.model,
        hint: submitted.hint,
      },
    }
  }
  const { choice, catalog, hint } = submitted
  const harness = findHarness(catalog, choice.harnessId)
  const config = draftConfig(harness, choice.config)?.config
  const service = servicePick(catalog, harness, choice.config) ?? choice.model
  const provider = findProvider(catalog, service?.providerId)
  const model = service?.model ?? ownModelName(config)
  const id = config?.find(option => option.category === 'model')?.currentValue
  const thinking = config?.find(option => option.category === 'thought_level')
  const thinkingText = thinking
    ? escapeHiddenCharacters(agentConfigLabel(thinking))
    : choice.model?.effort
      ? thinkingWord(choice.model.effort)
      : REASONING_COPY.defaultLevel
  return {
    ...board,
    model: {
      ...board.model,
      valueText: escapeHiddenCharacters(model ?? REASONING_COPY.defaultModel),
      className: model === undefined ? 'model-picker' : 'model-picker is-id',
      leading: provider ? <ProviderTile provider={provider} size={14} /> : id && modelArt(id) ? <ModelTile model={id} size={14} /> : false,
      hint,
    },
    thinking: {
      ...board.thinking,
      valueText: thinkingText,
      hint: undefined,
    },
    fast: !service && config?.some(option => option.id === 'service_tier' && option.currentValue === 'priority') === true,
  }
}

export function SessionModelControl({
  lazy,
  withLevel,
  submitted,
  ...props
}: SessionBoardProps & {
  lazy?: boolean
  withLevel?: boolean
  submitted?: { choice: ComposerChoice; catalog: HostCatalog; hint: string; keepSessionFace?: boolean } | undefined
}) {
  const board = useSessionBoard(props)
  return (
    <BoardChip
      lazy={lazy}
      board={submitted ? submittedBoardFace(board, submitted) : board}
      kind="model"
      {...(withLevel ? { withLevel } : {})}
    />
  )
}

export function SessionThinkingControl(props: SessionBoardProps) {
  return <BoardChip board={useSessionBoard(props)} kind="thinking" />
}
