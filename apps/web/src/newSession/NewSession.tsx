import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { PlugZap } from 'lucide-react'
import { AGENT_PRESETS, type AgentPresetSettings, type ModelRef, type RemoteHarnessEntry } from '@latch-code/protocol'
import {
  Badge,
  Button,
  ChevronDownGlyph,
  Collapse,
  CopyButton,
  Hint,
  ICON_STROKE,
  Icon,
  InlineNotice,
  RefreshGlyph,
  WarningGlyph,
} from '@latch-code/ui'
import { api, inlineError } from '../core/api.ts'
import { useSurfaceVisibility } from '../core/attend.ts'
import { foundWithoutAdapter, presetsFound } from '../core/agentDetection.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import type { ShellRemoteControl } from '../core/shell.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { harnessPresetCopy } from '../core/harnessPresetCopy.ts'
import { ProviderSetupPanel } from '../components/SetupPanels.tsx'
import { RemoteProviderForm } from '../components/RemoteProviderForm.tsx'
import type { StartBlock } from '../composerChoice.ts'
import { MarkTile } from '../components/BrandTile.tsx'
import { useComputerName } from '../components/Pickers.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { SETUP_COPY } from '../core/securityCopy.ts'
import { middleEllipsis } from '../format.ts'
import { TerminalFillButton } from '../components/TerminalFillButton.tsx'

const COPY = defineCopy(
  {
    filesOnly: 'Latch 内置只读写文件，不运行命令',
    addService: '添加模型服务',
    openSettings: '打开设置',
    copyCommand: (name: string, upgrade: boolean) => `复制 ${name} 的${upgrade ? '升级' : '安装'}命令`,
    install: '安装 Harness',
    almostReady: '还差一步',
    noneFound: '没有找到可用的 Harness',
    missingAdapter: (program: string) => `找到 ${program}，还缺适配器`,
    alternative: '或者装别的：',
    chooseOne: '先装一个：',
    recheck: '重新检测',
    useBuiltin: '改用 Latch 内置（只读写文件）…',
    upgradeHelp: '怎么升级',
    installHelp: '怎么装',
    helpFor: (word: string, name: string) => `${word} ${name}`,
    found: '找到的 Harness',
    foundCount: (count: number) => (
      <>
        找到 <span className="harness-found-count">{formatNumber(count)}</span> 个 Harness
      </>
    ),
    needsUpgrade: '需要升级',
    needsAdapter: '缺适配器',
    /** Reading what is installed failed: the lists below may be out of date or empty for that reason alone. */
    detectFailed: '没能检测 Harness，下面的结果可能不准。',
    remoteDetectedTitle: (computer: string) => `在 ${computer} 上检测到可用的 CLI Harness`,
    remoteEnable: '启用',
    remoteEnabling: '启用中…',
    remoteAddService: '添加模型服务',
    remoteInstallHint: (computer: string) => `在 ${computer} 上安装并登录 CLI，或添加模型服务使用 Latch 内置。`,
    remoteReady: '启用后可在新会话里选择它。',
  },
  {
    filesOnly: 'Latch built-in reads and writes files. It cannot run commands.',
    addService: 'Add model service',
    openSettings: 'Open Settings',
    copyCommand: (name: string, upgrade: boolean) => `Copy ${name} ${upgrade ? 'upgrade' : 'install'} command`,
    install: 'Install a Harness',
    almostReady: 'One more step',
    noneFound: 'No available Harness found',
    missingAdapter: (program: string) => `Found ${program}. Its adapter is missing.`,
    alternative: 'Or install another',
    chooseOne: 'Install one to start',
    recheck: 'Check again',
    useBuiltin: 'Use Latch built-in (file access only)…',
    upgradeHelp: 'How to upgrade',
    installHelp: 'How to install',
    helpFor: (word: string, name: string) => `${word} ${name}`,
    found: 'Detected Harnesses',
    foundCount: (count: number) => (
      <>
        Found <span className="harness-found-count">{formatNumber(count)}</span> {count === 1 ? 'Harness' : 'Harnesses'}
      </>
    ),
    needsUpgrade: 'Upgrade needed',
    needsAdapter: 'Adapter missing',
    detectFailed: 'Could not check for Harnesses, so what is shown may be out of date.',
    remoteDetectedTitle: (computer: string) => `Detected CLI Harnesses on ${computer}`,
    remoteEnable: 'Enable',
    remoteEnabling: 'Enabling…',
    remoteAddService: 'Add model service',
    remoteInstallHint: (computer: string) => `Install and sign in to a CLI on ${computer}, or add a model service for Latch built-in.`,
    remoteReady: 'Enable it to use it in a new session.',
  },
)

/** The presets as the Host last looked for them, and why the last look failed (empty once one succeeds). */
export function usePresetLook(initial: AgentPresetSettings[] | null = null) {
  const [presets, setPresets] = useState<AgentPresetSettings[] | null>(initial)
  const [failure, setFailure] = useState('')
  // Reading them makes the Host look again, which is what arriving somewhere or pressing 重新检测 wants.
  const look = async () => {
    try {
      const reply = await api<{ presets: AgentPresetSettings[] }>('agents')
      setPresets(reply.presets)
      setFailure('')
    } catch (cause) {
      setFailure(inlineError(cause) || COPY.detectFailed)
    }
  }
  return { presets, failure, look }
}

/** A failed look, said where its results are shown, with a way to look again where no other button there does. */
export function DetectionFailure({ detail, onRetry, checking }: { detail: string; onRetry?: () => void; checking?: boolean }) {
  return (
    <InlineNotice
      tone="error"
      title={COPY.detectFailed}
      action={
        onRetry && (
          <Button size="xs" icon={RefreshGlyph} loading={checking} onClick={onRetry}>
            {COPY.recheck}
          </Button>
        )
      }>
      {detail === COPY.detectFailed ? undefined : detail}
    </InlineNotice>
  )
}

/**
 * Why a session cannot start and the one thing that fixes it, each said plainly. A missing model service is added right
 * here: the card opens the same small panel as the model control's 「添加模型服务…」. Anything else goes to settings.
 */
export function SetupCard({
  block,
  owner,
  headless = false,
  onSetup,
  providers,
  triggerRef,
}: {
  block: StartBlock
  owner: boolean
  headless?: boolean
  onSetup: () => void
  /** Adding a model service in place, for a missing one: this device's access and what to do once one is saved. */
  providers?: { access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin'>; onSaved: (model: ModelRef) => void; onSettings: () => void }
  triggerRef?: RefObject<HTMLButtonElement | null>
}) {
  const model = block.kind === 'model-required'
  const held = block.kind === 'model-required' ? block : undefined
  const [adding, setAdding] = useState(false)
  const settable = held?.settable !== false
  const inPlace = model && settable && owner && providers !== undefined && held?.action === undefined
  // Only a device that cannot manage the Host is sent elsewhere, so only then is the computer's name read.
  const computer = useComputerName(!owner)
  return (
    <div className="setup-card" role="status">
      <div className="setup-card-row">
        <span className="setup-card-icon" aria-hidden="true">
          {model ? (
            <PlugZap size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} />
          ) : (
            <WarningGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} />
          )}
        </span>
        <div className="setup-card-text">
          <strong>{block.message}</strong>
          {/* The title and the button say what is missing; this line says only what the button cannot. */}
          {(model || !owner) && (
            <p>
              {model
                ? owner
                  ? (held?.hint ?? COPY.filesOnly)
                  : headless
                    ? SETUP_COPY.modelNeedsHeadless(computer)
                    : SETUP_COPY.modelNeedsAdmin(computer)
                : headless
                  ? SETUP_COPY.harnessNeedsHeadless(computer)
                  : SETUP_COPY.harnessNeedsAdmin(computer)}
            </p>
          )}
        </div>
        {owner && settable && !adding && (
          <Button
            ref={triggerRef}
            variant="primary"
            onClick={() => {
              if (inPlace) setAdding(true)
              else onSetup()
            }}>
            {model ? (held?.action ?? COPY.addService) : COPY.openSettings}
          </Button>
        )}
      </div>
      {inPlace && (
        <Collapse open={adding} lazy>
          <div className="setup-card-panel">
            <ProviderSetupPanel
              access={providers.access}
              onCancel={() => {
                setAdding(false)
              }}
              onSettings={providers.onSettings}
              onSaved={saved => {
                setAdding(false)
                providers.onSaved(saved)
              }}
            />
          </div>
        </Collapse>
      )}
    </div>
  )
}

/**
 * Headless SSH setup card: lists detected official CLI Harnesses on the remote computer with one-click enable,
 * shows copyable install/upgrade commands when none are installed, and offers an inline write-only model service form.
 */
export function RemoteSetupCard({
  block,
  computer,
  remote,
  onRecheck,
  onSaved,
}: {
  block: StartBlock
  computer: string
  remote: ShellRemoteControl
  onRecheck: () => Promise<void>
  onSaved: (model?: ModelRef) => void
}) {
  const [harnesses, setHarnesses] = useState<RemoteHarnessEntry[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [enablingId, setEnablingId] = useState<string | null>(null)
  const [addingProvider, setAddingProvider] = useState(false)
  const [error, setError] = useState('')

  const loadHarnesses = async (recheck = false) => {
    setChecking(true)
    setError('')
    try {
      const res = await remote.listHarnesses(recheck)
      if (res.ok) setHarnesses(res.data.harnesses)
      else {
        setError(res.message)
        setHarnesses([])
      }
    } finally {
      setChecking(false)
    }
  }

  const { workspace } = useSurfaceVisibility()
  useEffect(() => {
    if (workspace.active) void loadHarnesses(false)
  }, [remote, workspace])

  const readyToEnable = (harnesses ?? []).filter(item => item.presetId && !item.enabled && item.status === 'available')
  const missingPresets = AGENT_PRESETS.filter(
    preset =>
      !readyToEnable.some(item => item.presetId === preset.id)
      && !(harnesses ?? []).some(item => item.presetId === preset.id && item.enabled),
  )

  const enablePreset = async (presetId: string) => {
    setEnablingId(presetId)
    setError('')
    try {
      const res = await remote.enableHarness(presetId)
      if (!res.ok) {
        setError(res.message)
        return
      }
      await onRecheck()
      await loadHarnesses(false)
    } finally {
      setEnablingId(null)
    }
  }

  return (
    <section className="setup-card remote-setup-card" role="status" data-remote-setup-card="">
      <div className="setup-card-row">
        <span className="setup-card-icon" aria-hidden="true">
          {block.kind === 'model-required' ? (
            <PlugZap size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} />
          ) : (
            <WarningGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} />
          )}
        </span>
        <div className="setup-card-text">
          <strong>{readyToEnable.length > 0 ? COPY.remoteDetectedTitle(computer) : block.message}</strong>
          <p>{readyToEnable.length ? COPY.remoteReady : COPY.remoteInstallHint(computer)}</p>
        </div>
        {!addingProvider && (
          <Button size="sm" variant={readyToEnable.length > 0 ? 'secondary' : 'primary'} onClick={() => setAddingProvider(true)}>
            {COPY.remoteAddService}
          </Button>
        )}
      </div>

      {readyToEnable.length > 0 && (
        <ul className="remote-setup-list">
          {readyToEnable.map(item => (
            <li key={item.id} className="remote-setup-row">
              <span className="remote-setup-row-info">
                {item.presetId && <MarkTile mark={item.presetId} size={16} />}
                <strong>{item.name}</strong>
                {item.path && (
                  <code className="remote-setup-row-path">
                    <VisibleText text={middleEllipsis(item.path, 40)} />
                  </code>
                )}
              </span>
              <Button
                size="xs"
                variant="primary"
                loading={enablingId === item.presetId}
                disabled={enablingId !== null}
                onClick={() => {
                  if (item.presetId) void enablePreset(item.presetId)
                }}>
                {enablingId === item.presetId ? COPY.remoteEnabling : COPY.remoteEnable}
              </Button>
            </li>
          ))}
        </ul>
      )}

      {readyToEnable.length === 0 && missingPresets.length > 0 && (
        <ul className="harness-install-list">
          {missingPresets.slice(0, 4).map(preset => {
            const match = harnesses?.find(item => item.presetId === preset.id)
            const upgrade = match?.upgrade
            const command = upgrade ?? match?.install ?? preset.install
            return (
              <li key={preset.id} className="harness-install-row">
                <span className="harness-install-name">
                  <MarkTile mark={preset.id} size={16} />
                  {preset.name}
                </span>
                {match?.status === 'outdated' && <Badge tone="warn">{COPY.needsUpgrade}</Badge>}
                <span className="harness-install-command">
                  <code>{command}</code>
                  {command && <CopyButton text={command} label={COPY.copyCommand(preset.name, !!upgrade)} size="xs" />}
                </span>
              </li>
            )
          })}
        </ul>
      )}

      <div className="remote-setup-foot">
        <Button
          size="xs"
          variant="ghost"
          icon={RefreshGlyph}
          loading={checking}
          onClick={() => {
            void Promise.all([loadHarnesses(true), onRecheck()])
          }}>
          {COPY.recheck}
        </Button>
      </div>

      {error && <InlineNotice tone="error">{error}</InlineNotice>}

      <Collapse open={addingProvider} lazy>
        <div className="setup-card-panel">
          <RemoteProviderForm
            remote={remote}
            onCancel={() => setAddingProvider(false)}
            onSaved={model => {
              setAddingProvider(false)
              onSaved(model)
            }}
          />
        </div>
      </Collapse>
    </section>
  )
}

function InstallRow({ preset, note }: { preset: AgentPresetSettings; note?: string }) {
  // A command that is here but too old gets its upgrade command instead of the install command.
  const upgrade = preset.detected?.outdated?.upgrade
  const command = upgrade ?? preset.install
  const { installNote } = harnessPresetCopy(preset)
  return (
    <li className="harness-install-row">
      <span className="harness-install-name">
        <MarkTile mark={preset.id} size={16} />
        {preset.name}
      </span>
      {note && <span className="harness-install-note">{note}</span>}
      <span className="harness-install-command">
        <code>{command}</code>
        {command && <CopyButton text={command} label={COPY.copyCommand(preset.name, !!upgrade)} size="xs" />}
        {command && <TerminalFillButton command={command} detached />}
        {!upgrade && installNote && <span className="harness-install-note">{installNote}</span>}
      </span>
    </li>
  )
}

/**
 * Nothing that can run a session was found on this computer: what to install, and a way to look again. The Host looks
 * by itself as well, so one installed meanwhile takes over without this button. Latch 内置 stays one quiet line, since
 * it needs a model service and cannot run commands.
 */
export function HarnessInstallCard({
  access,
  onRecheck,
  onSettings,
  onSaved,
}: {
  access: Pick<DeviceAccess, 'legacy' | 'local' | 'admin'>
  onRecheck: () => Promise<void>
  onSettings: () => void
  onSaved: (model: ModelRef) => void
}) {
  const { presets: looked, failure, look } = usePresetLook()
  const presets: AgentPresetSettings[] = looked ?? AGENT_PRESETS
  const [checking, setChecking] = useState(false)
  const [adding, setAdding] = useState(false)
  useEffect(() => {
    void look()
  }, [])
  const halfway = presets.filter(preset => foundWithoutAdapter(preset.detected) !== undefined || preset.detected?.outdated)
  const others = presets.filter(preset => !halfway.includes(preset))
  return (
    <section className="setup-card harness-install" aria-label={COPY.install}>
      <div className="setup-card-text">
        <strong>{halfway.length ? COPY.almostReady : COPY.noneFound}</strong>
      </div>
      {failure && <DetectionFailure detail={failure} />}
      {halfway.length > 0 && (
        <ul className="harness-install-list">
          {halfway.map(preset => (
            <InstallRow
              key={preset.id}
              preset={preset}
              note={preset.detected?.outdated?.need ?? COPY.missingAdapter(foundWithoutAdapter(preset.detected)!)}
            />
          ))}
        </ul>
      )}
      <div className="harness-install-group">
        <p>{halfway.length ? COPY.alternative : COPY.chooseOne}</p>
        <ul className="harness-install-list">
          {others.map(preset => (
            <InstallRow key={preset.id} preset={preset} />
          ))}
        </ul>
      </div>
      <div className="harness-install-foot">
        <Button
          size="sm"
          icon={RefreshGlyph}
          loading={checking}
          onClick={() => {
            setChecking(true)
            void Promise.all([look(), onRecheck()]).finally(() => {
              setChecking(false)
            })
          }}>
          {COPY.recheck}
        </Button>
        {!adding && (
          <Button
            variant="link"
            size="sm"
            className="harness-install-builtin"
            onClick={() => {
              setAdding(true)
            }}>
            {COPY.useBuiltin}
          </Button>
        )}
      </div>
      <Collapse open={adding} lazy>
        <div className="setup-card-panel">
          <ProviderSetupPanel
            access={access}
            onCancel={() => {
              setAdding(false)
            }}
            onSettings={onSettings}
            onSaved={saved => {
              setAdding(false)
              onSaved(saved)
            }}
          />
        </div>
      </Collapse>
    </section>
  )
}

/** The way to install one preset, opened from its row: the command, copying it, and looking again. Nothing more. */
function HowToInstall({ preset, checking, onRecheck }: { preset: AgentPresetSettings; checking: boolean; onRecheck: () => void }) {
  const upgrade = preset.detected?.outdated?.upgrade
  const command = upgrade ?? preset.install
  if (!command) return null
  return (
    <div className="harness-found-how">
      <span className="harness-found-prompt" aria-hidden="true">
        $
      </span>
      <code>{command}</code>
      <span className="harness-found-how-actions">
        <CopyButton text={command} label={COPY.copyCommand(preset.name, !!upgrade)} size="xs" />
        <Button size="xs" variant="ghost" icon={RefreshGlyph} loading={checking} onClick={onRecheck}>
          {COPY.recheck}
        </Button>
      </span>
    </div>
  )
}

/**
 * The summary counts executables the Host found. Each row gives its path or the step needed to use it.
 * Presets with nothing installed are listed in Settings.
 */
export function FoundHarnessesCard({ onRecheck }: { onRecheck: () => Promise<void> }) {
  const listId = useId()
  const list = useRef<HTMLUListElement>(null)
  const { presets, failure, look } = usePresetLook()
  const [checking, setChecking] = useState(false)
  const [how, setHow] = useState<string | null>(null)
  // Folded to one line unless something found needs a step: the input under it stays the page's subject.
  const [open, setOpen] = useState<boolean | null>(null)
  useEffect(() => {
    void look()
  }, [])
  const recheck = () => {
    setChecking(true)
    void Promise.all([look(), onRecheck()]).finally(() => {
      setChecking(false)
    })
  }
  if (!presets) return failure ? <DetectionFailure detail={failure} onRetry={recheck} checking={checking} /> : null
  const { found, halfway } = presetsFound(presets)
  // A Harness that is no preset can be what runs here; the card has nothing of its own to say then.
  if (!found.length) return null
  const howButton = (preset: AgentPresetSettings) => {
    const word = preset.detected?.outdated ? COPY.upgradeHelp : COPY.installHelp
    return (
      (preset.detected?.outdated || preset.install) && (
        <Button
          size="xs"
          aria-expanded={how === preset.id}
          aria-label={COPY.helpFor(word, preset.name)}
          onClick={() => {
            setHow(how === preset.id ? null : preset.id)
          }}>
          {word}
        </Button>
      )
    )
  }
  const howRow = (preset: AgentPresetSettings) => (
    <Collapse open={how === preset.id} lazy>
      <HowToInstall preset={preset} checking={checking} onRecheck={recheck} />
    </Collapse>
  )
  const halfRow = (preset: AgentPresetSettings, word: string, detail: string) => (
    <li key={preset.id} className="harness-found-row" data-halfway="">
      <MarkTile mark={preset.id} size={16} />
      <span className="harness-found-name">{preset.name}</span>
      <Hint className="harness-found-note" label={word}>
        {detail}
      </Hint>
      {howButton(preset)}
      {howRow(preset)}
    </li>
  )
  const shown = open ?? (halfway.length > 0 || found.some(({ preset }) => preset.detected?.outdated))
  return (
    <section
      className="harness-found"
      aria-label={COPY.found}
      data-open={shown ? '' : undefined}
      data-toggled={open === null ? undefined : ''}>
      <div className="harness-found-head">
        <button
          type="button"
          className="harness-found-toggle"
          aria-expanded={shown}
          aria-controls={listId}
          onClick={event => {
            if (shown && list.current?.contains(document.activeElement)) event.currentTarget.focus({ preventScroll: true })
            setOpen(!shown)
          }}>
          <strong>{COPY.foundCount(found.length)}</strong>
          <span className="harness-found-indicator" aria-hidden="true">
            <span className="harness-found-marks">
              {found.slice(0, 3).map(({ preset }) => (
                <MarkTile key={preset.id} mark={preset.id} size={16} />
              ))}
            </span>
            <Icon icon={ChevronDownGlyph} size={12} className="harness-found-chevron" />
          </span>
        </button>
        <Button size="xs" variant="ghost" icon={RefreshGlyph} loading={checking} onClick={recheck}>
          {COPY.recheck}
        </Button>
      </div>
      {failure && <DetectionFailure detail={failure} />}
      <Collapse id={listId} open={shown} className="harness-found-body" inert={!shown} aria-hidden={!shown}>
        <ul ref={list} className="harness-found-list" aria-label={COPY.found} tabIndex={0}>
          {found.map(({ preset, path }) =>
            preset.detected?.outdated ? (
              halfRow(preset, COPY.needsUpgrade, preset.detected.outdated.need)
            ) : (
              <li key={preset.id} className="harness-found-row">
                <MarkTile mark={preset.id} size={16} />
                <span className="harness-found-name">{preset.name}</span>
                {path && (
                  <code className="harness-found-path" title={path}>
                    <VisibleText text={middleEllipsis(path, 56)} />
                  </code>
                )}
              </li>
            ),
          )}
          {halfway.map(({ preset, program }) => halfRow(preset, COPY.needsAdapter, COPY.missingAdapter(program)))}
        </ul>
      </Collapse>
    </section>
  )
}
