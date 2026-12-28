import { useState } from 'react'
import {
  Button,
  ButtonLink,
  CodeGlyph,
  ExternalGlyph,
  Hint,
  Icon,
  ICON_STROKE,
  Popover,
  StatusWord,
  LockGlyph,
  ShieldGlyph,
  WarningGlyph,
  OfflineGlyph,
  useLayerClose,
} from '@latch-code/ui'
import type { DeviceScope, HarnessInfo, HostCatalog, SessionConfigOption, TaskMode, TaskSummary } from '@latch-code/protocol'
import { routeService } from '../composer/ModelControl.tsx'
import { PermissionChip } from '../composer/PermissionChip.tsx'
import { PermissionPanel } from '../composer/PermissionList.tsx'
import { draftPermission, type PermissionView } from '../composer/permission.ts'
import { draftConfig, withLadderMode } from '../composerChoice.ts'
import { MODE_COPY } from '../core/securityCopy.ts'
import { defineCopy } from '../core/i18n.ts'
import type { AvatarState } from './avatarFace.ts'
import type { DispatchMark } from './dispatchLevels.ts'
import { isolationBrief } from './helpers.ts'
import { ACTIVITY_WORDS } from './model.ts'
import type { WakeChip } from './wakes.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'

const COPY = defineCopy(
  {
    available: '可用',
    unavailable: '不可用',
    cannotChat: '现在不能开始对话。',
    repairHere: ' 在这台 Mac 的 设置 里修复。',
    repair: '去修复',
    locked: '这台设备看不到 Agent',
    unlock: 'Agent 的指令、记忆和对话只对能读取全部数据的设备开放。在这台 Mac 的 设置 › 设备 里为这台设备打开「也能看私有内容」后可见。',
    detailOf: (words: string) => `${words}：说明`,
    isolation: (label: string, detail?: string) => `${label}。${detail ? `${detail} ` : ''}`,
    otherModes: '其他档位在开始时设置尚未实现。',
    nextFails: (reason: string) => `下一轮会失败：模型服务${reason}`,
    bypassed: '有一轮没经过 Latch',
    bypassDetail: '那一轮可能用了它自己的登录或配置，内容可能发给了别的服务。',
    details: '说明',
    changeLevel: '改派活权限',
  },
  {
    available: 'Available',
    unavailable: 'Unavailable',
    cannotChat: 'This Agent can’t start a chat right now.',
    repairHere: ' Open Settings on this Mac to fix it.',
    repair: 'Fix in Settings',
    locked: 'My Agents is hidden on this device',
    unlock:
      'Agent instructions, memories, and sessions require access to all data. On this Mac, open Settings › Devices and enable “Also see private content” for this device.',
    detailOf: (words: string) => `Details about ${words}`,
    isolation: (label: string, detail?: string) => `${label}. ${detail ? `${detail} ` : ''}`,
    otherModes: 'Setting other modes at the start of a session is not implemented yet.',
    nextFails: (reason: string) => `The next turn will fail. Model service ${reason}`,
    bypassed: 'A turn bypassed Latch',
    bypassDetail: 'That turn may have used its own login or configuration and sent content to another service.',
    details: 'Details',
    changeLevel: 'Change dispatch permission',
  },
)

/** The state word beside a face, for the states that have one; `live`: what a running one is doing, in a person's words. */
export function ActivityWord({ state, live }: { state: AvatarState; live?: { words: string } | undefined }) {
  const known = ACTIVITY_WORDS[state]
  const word = known && state === 'running' && live ? { ...known, words: live.words } : known
  return word ? (
    <StatusWord tone={word.tone} className="agent-activity">
      {word.words}
    </StatusWord>
  ) : null
}

/** Whether a session can start on the Agent now, in a few words; the Host's reason behind ⓘ. */
export function Availability({
  available,
  reason,
  offline,
  unreachable,
}: {
  available: boolean
  reason?: string | undefined
  offline: boolean
  /** Why the Host cannot be reached, in place of the plain no-network words. */
  unreachable?: string | undefined
}) {
  if (offline)
    return (
      <span className="agent-availability" data-tone="warn">
        <OfflineGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        <span>{unreachable ?? CONNECTION_COPY.offline}</span>
      </span>
    )
  if (available) return <span className="agent-availability">{COPY.available}</span>
  if (!reason)
    return (
      <span className="agent-availability" data-tone="warn">
        <StatusWord tone="warn">{COPY.unavailable}</StatusWord>
      </span>
    )
  return (
    <Hint
      className="agent-availability"
      label={COPY.unavailable}
      lead={<WarningGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}>
      {reason}
    </Hint>
  )
}

/**
 * An Agent that cannot start a topic now (its Harness is missing or too old), where its conversation is open: 不可用, the
 * Host's reason behind ⓘ, and the way to repair it on a device that may change 设置. Its topics stay readable.
 */
export function Unavailable({ reason, onRepair }: { reason?: string | undefined; onRepair?: (() => void) | undefined }) {
  return (
    <span className="agent-unavailable">
      <Hint
        className="agent-availability"
        label={COPY.unavailable}
        lead={<WarningGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}>
        {reason ?? COPY.cannotChat}
        {!onRepair && COPY.repairHere}
      </Hint>
      {onRepair && (
        <Button variant="outline" size="xs" onClick={onRepair}>
          {COPY.repair}
        </Button>
      )}
    </span>
  )
}

/** A device whose data scope leaves Agents out: what is locked, and the fine print behind ⓘ. */
export function LockedAgents() {
  return (
    <div className="agents-locked" role="status">
      <Hint label={COPY.locked} lead={<LockGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}>
        {COPY.unlock}
      </Hint>
    </div>
  )
}

/**
 * 「不先问你」 or 「权限没确认」 beside a helper's name, amber, or a mode Latch has no word for, neutral; the reason behind
 * ⓘ (agents/personWords.ts). The words stay on every width: amber always comes with text.
 */
export function PermissionNote({
  words,
  detail,
  tone,
  panel,
}: {
  words: string
  detail: string
  tone: 'warn' | 'neutral'
  panel?: { view: PermissionView; onChoose: (value: string) => void } | undefined
}) {
  const [open, setOpen] = useState(false)
  return (
    <Popover
      label={COPY.detailOf(words)}
      title={words}
      size="sm"
      onOpenChange={setOpen}
      trigger={props => (
        <Button
          {...props}
          variant="ghost"
          size="xs"
          icon={tone === 'warn' ? WarningGlyph : ShieldGlyph}
          className={`agent-permission-note agent-boundary-trigger is-${tone}`}
          // 不先问你 and 权限没确认 look the same under every customisation (tokens.css).
          data-lock={tone === 'warn' ? '' : undefined}
          aria-label={COPY.detailOf(words)}
          // A warning keeps its words beside the name; the neutral boundary is its shield, its words behind it.
          data-icon-only={tone === 'warn' ? undefined : ''}
          title={tone === 'warn' ? undefined : words}>
          {tone === 'warn' && <span>{words}</span>}
        </Button>
      )}>
      {open && panel && <PermissionPanel view={panel.view} onChoose={panel.onChoose} />}
      <p className="agent-boundary-detail">{detail}</p>
    </Popover>
  )
}

function DispatchNoteDetail({ mark, onSettings }: { mark: DispatchMark; onSettings?: (() => void) | undefined }) {
  const close = useLayerClose()
  return (
    <div className="agent-boundary-detail agent-dispatch-note-detail">
      {mark.lines.map(line => (
        <p key={line}>{line}</p>
      ))}
      {onSettings && (
        <Button
          variant="ghost"
          size="xs"
          onClick={() => {
            close()
            onSettings()
          }}>
          {COPY.changeLevel}
        </Button>
      )}
    </div>
  )
}

/**
 * How far the Agent goes on code work without a task card first (agents/dispatchLevels.ts), in the profile and beside its
 * permission note in the header: 「派活不先问你」 amber, with its words on every width; 「熟活直接做」 neutral, in the header
 * (`compact`) its glyph alone. What the level does, and what always stays a person's press, is behind it.
 */
export function DispatchNote({
  mark,
  compact = false,
  onSettings,
}: {
  mark: DispatchMark
  compact?: boolean
  onSettings?: (() => void) | undefined
}) {
  const warn = mark.tone === 'warn'
  const glyph = compact && !warn
  return (
    <Popover
      label={COPY.detailOf(mark.words)}
      title={mark.words}
      size="sm"
      trigger={props => (
        <Button
          {...props}
          variant="ghost"
          size="xs"
          icon={warn ? WarningGlyph : CodeGlyph}
          className={`agent-dispatch-note agent-boundary-trigger is-${mark.tone}`}
          data-lock={warn ? '' : undefined}
          aria-label={COPY.detailOf(mark.words)}
          data-icon-only={glyph ? '' : undefined}
          title={warn ? undefined : mark.words}>
          {!glyph && <span className="agent-dispatch-note-words">{mark.words}</span>}
        </Button>
      )}>
      <DispatchNoteDetail mark={mark} onSettings={onSettings} />
    </Popover>
  )
}

/** What GitHub event started a topic, with the way out to it where the Host's own fields still make up the address. */
export function WakeSource({ chip, phone = false }: { chip: WakeChip; phone?: boolean }) {
  const words = (
    <>
      <span className="agent-wake-words">{chip.words}</span>
      <span className="agent-wake-thing">{chip.thing}</span>
    </>
  )
  return chip.href ? (
    <ButtonLink
      variant="ghost"
      size="sm"
      className="agent-wake-chip"
      href={chip.href}
      target="_blank"
      rel="noopener noreferrer"
      title={chip.open}
      aria-label={chip.open}>
      {words}
      <Icon icon={ExternalGlyph} size={phone ? 16 : 12} />
    </ButtonLink>
  ) : (
    <span className="agent-wake-chip" title={chip.line}>
      {words}
    </span>
  )
}

/** The boundary stays reachable even when the chosen mode asks first and has no warning to show. */
export function IsolationNote({
  name,
  panel,
}: {
  name: string
  panel?: { view: PermissionView; onChoose: (value: string) => void } | undefined
}) {
  const brief = MODE_COPY.firstStart(name)
  return <PermissionNote words={brief.label} detail={brief.detail ?? brief.label} tone="neutral" panel={panel} />
}

/**
 * 「新聊天的权限」 where a person picks or keeps a helper (creation's 更多): interactive mode picker defaulting to 先问你 when the
 * Harness offers modes, otherwise the declared tier with its isolation note.
 */
export function BeforeActing({
  harness,
  mode,
  choice,
  scopes,
  disabled,
  onChoose,
}: {
  harness: HarnessInfo
  mode: TaskMode
  choice?: Record<string, string> | undefined
  scopes?: ReadonlySet<DeviceScope> | undefined
  disabled?: boolean | undefined
  onChoose?: ((option: SessionConfigOption, value: string) => void) | undefined
}) {
  const config = withLadderMode(harness, draftConfig(harness, choice)?.config, choice)
  const permission = draftPermission(harness, mode, config, undefined, scopes)
  if (permission && onChoose && permission.option && (permission.rows?.length ?? 0) > 1) {
    return (
      <PermissionChip
        view={disabled ? { ...permission, rows: permission.rows?.map(row => ({ ...row, disabledReason: COPY.unavailable })) } : permission}
        onChoose={onChoose}
      />
    )
  }
  const isolation = isolationBrief(harness)
  const amber = permission?.amber === true
  return (
    <Hint
      className={amber ? 'agent-permission-note is-warn' : undefined}
      locked={amber}
      label={permission?.label ?? MODE_COPY.askFirst}
      lead={
        amber ? (
          <WarningGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
        ) : (
          <ShieldGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
        )
      }>
      {isolation ? COPY.isolation(isolation.label, isolation.detail) : ''}
      {COPY.otherModes}
    </Hint>
  )
}

/**
 * Under a helper's input when its session's route to a model service needs saying: a turn that did not go through Latch,
 * or a service the next turn will fail on. Short words in amber, the full reason behind ⓘ; nothing while the route is fine.
 */
export function RouteWarning({ catalog, route }: { catalog: HostCatalog; route: NonNullable<TaskSummary['modelRoute']> }) {
  const service = routeService(catalog, route)
  const brief = service.unusable
    ? { label: COPY.nextFails(service.unusable.words), detail: service.unusable.note }
    : route.bypassed
      ? { label: COPY.bypassed, detail: COPY.bypassDetail }
      : undefined
  if (!brief) return null
  return (
    <div className="composer-notice" data-tint="warn" role="note">
      <Hint
        inline
        className="agent-permission-note is-warn"
        label={brief.label}
        lead={<WarningGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />}
        moreLabel={COPY.details}>
        {brief.detail}
      </Hint>
    </div>
  )
}
