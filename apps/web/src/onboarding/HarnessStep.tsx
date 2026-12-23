import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import type { AgentPresetSettings } from '@latch-code/protocol'
import {
  Button,
  ButtonLink,
  ChevronLeftGlyph,
  Collapse,
  CopyButton,
  ExternalGlyph,
  FoldHeader,
  Hint,
  Icon,
  InlineNotice,
  PlusGlyph,
  RefreshGlyph,
  ShieldAlertGlyph,
  Tooltip,
} from '@latch-code/ui'
import { foundWithoutAdapter } from '../core/agentDetection.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { SETUP_COPY } from '../core/securityCopy.ts'
import { readOnSelect, readsOnSelect } from '../composer/harnessCatalogue.tsx'
import { engineEntries, harnessMenuEntries, presetsToAdd } from '../composerChoice.ts'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import { AgentPresetList, AgentSetupPanel, ProviderSetupPanel } from '../components/SetupPanels.tsx'
import { TerminalFillButton } from '../components/TerminalFillButton.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { middleEllipsis } from '../format.ts'
import { DetectionFailure, usePresetLook } from '../newSession/NewSession.tsx'
import { radioStep } from './gate.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '默认用哪个 Harness？',
    /** What a Harness is, and the way on without one. */
    lead: 'Harness 是在这台电脑上替你跑会话的 Agent 程序，比如 Claude Code 或 Codex。不装也行：添加模型服务，用 Latch 内置。',
    demo: '现在是演示模式：Latch 内置用演示模型回复，不调用真实模型。',
    builtin: '或者添加模型服务，用 Latch 内置',
    builtinNote: 'Latch 内置只读写文件，不运行命令。',
    ready: '可以用的',
    install: '还没装',
    recheck: '重新检测',
    add: '添加 Harness',
    copy: (name: string, upgrade: boolean) => `复制 ${name} 的${upgrade ? '升级' : '安装'}命令`,
    homepage: (name: string) => `${name} 官方说明`,
    upgrade: '需要升级',
    back: '返回',
  },
  {
    title: 'Which Harness should start by default?',
    lead: 'A Harness is the agent program that runs your sessions on this computer, such as Claude Code or Codex. You can also skip it: add a model service and use Latch built-in.',
    demo: 'Demo mode is on: Latch built-in answers with a demo model and calls no real model.',
    builtin: 'Or add a model service and use Latch built-in',
    builtinNote: 'Latch built-in reads and writes files. It cannot run commands.',
    ready: 'Ready',
    install: 'Not installed',
    recheck: 'Check again',
    add: 'Add Harness',
    copy: (name: string, upgrade: boolean) => `Copy ${name} ${upgrade ? 'upgrade' : 'install'} command`,
    homepage: (name: string) => `${name} official guide`,
    upgrade: 'Upgrade needed',
    back: 'Back',
  },
)

/** A preset this computer cannot start yet, with the one command that changes that (install, adapter or upgrade). */
function missing(presets: readonly AgentPresetSettings[]): AgentPresetSettings[] {
  return presets.filter(preset => {
    const detected = preset.detected
    if (!detected) return false
    if (detected.outdated) return true
    return !detected.found && (foundWithoutAdapter(detected) !== undefined || preset.install !== undefined)
  })
}

/**
 * Step 1: the Harnesses the Host can start now, each a choice for the new session's draft (the same choice as the
 * input's Harness control; nothing is pinned or preselected here), then the presets it found nothing usable of, with
 * their install command and official page. Adding one goes through the same confirmed panel as the Harness menu.
 */
export function HarnessStep({ shell }: { shell: ShellState }) {
  useLocale()
  const api = useApi()
  const { catalog, choice, submission, access, refresh, snapshot } = shell
  const { presets, failure, look } = usePresetLook()
  const [checking, setChecking] = useState(false)
  const [builtin, setBuiltin] = useState(false)
  const radios = useRef<Array<HTMLButtonElement | null>>([])
  const [adding, setAdding] = useState<AgentPresetSettings | 'list' | null>(null)
  // Closed while something here can already start; open when installing one is the only way on.
  const [showInstall, setShowInstall] = useState<boolean | null>(null)
  const installBody = useId()
  useEffect(() => {
    if (access.admin) void look()
  }, [access.admin])
  const recheck = () => {
    setChecking(true)
    void Promise.all([look(), refresh()]).finally(() => setChecking(false))
  }
  const entries = catalog ? harnessMenuEntries(engineEntries(catalog, choice.workspaceId), choice.harnessId) : []
  const ready = entries.filter(entry => !entry.disabledReason)
  const install = missing(presets ?? [])
  const installOpen = showInstall ?? ready.length === 0
  const canAdd = !access.legacy && access.local && access.admin && catalog !== undefined && presetsToAdd(catalog).length > 0
  const canAddService = !access.legacy && access.local && access.admin
  const selected = ready.findIndex(entry => entry.harness.id === choice.harnessId)
  const choose = (entry: (typeof ready)[number]) => {
    if (entry.harness.id === choice.harnessId) return
    // The same as choosing it in the input's Harness control, including the model read it starts there.
    submission.updateChoice({ harnessId: entry.harness.id })
    if (readsOnSelect(api, entry.harness, access)) readOnSelect(api, entry.harness, refresh)
  }
  // One tab stop, the chosen row (else the first); the arrow keys move and choose, as a radio group does.
  const radioKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    const focused = radios.current.findIndex(item => item === event.target)
    const index = radioStep(event.key, focused >= 0 ? focused : Math.max(0, selected), ready.length)
    const entry = index === undefined ? undefined : ready[index]
    if (index === undefined || !entry) return
    event.preventDefault()
    radios.current[index]?.focus()
    choose(entry)
  }
  const pathOf = (presetId: string | undefined) => presets?.find(preset => preset.id === presetId)?.detected?.path
  const boundary = (
    <Hint className="onboarding-hint" lead={<Icon icon={ShieldAlertGlyph} size={12} />} label={SETUP_COPY.agentFullAccess.label}>
      {SETUP_COPY.agentFullAccess.detail}
    </Hint>
  )
  if (adding !== null && catalog) {
    const toAdd = presetsToAdd(catalog).map(preset => presets?.find(item => item.id === preset.id) ?? preset)
    return (
      <>
        <h1 className="onboarding-title">{COPY.title}</h1>
        <div className="onboarding-panel">
          {adding === 'list' ? (
            <AgentPresetList presets={toAdd} onPick={setAdding} />
          ) : (
            <AgentSetupPanel
              key={adding.id}
              preset={adding}
              canAdd={canAdd}
              onBack={() => setAdding('list')}
              onRecheck={look}
              onAdded={agent => {
                setAdding(null)
                void refresh().then(() => submission.updateChoice({ harnessId: agent.id }))
              }}
            />
          )}
        </div>
        {adding === 'list' && (
          <Button variant="ghost" size="sm" icon={ChevronLeftGlyph} onClick={() => setAdding(null)}>
            {COPY.back}
          </Button>
        )}
      </>
    )
  }
  return (
    <>
      <h1 className="onboarding-title">{COPY.title}</h1>
      <p className="onboarding-lead">{COPY.lead}</p>
      {snapshot.demo && <InlineNotice tone="neutral">{COPY.demo}</InlineNotice>}
      {failure && <DetectionFailure detail={failure} onRetry={access.admin ? recheck : undefined} checking={checking} />}
      {ready.length > 0 && (
        <div className="onboarding-group">
          <div className="onboarding-group-head">
            <span>{COPY.ready}</span>
            {boundary}
          </div>
          <div className="onboarding-list" role="radiogroup" aria-label={COPY.title} onKeyDown={radioKeys}>
            {ready.map((entry, index) => {
              const path = entry.harness.bound?.path ?? pathOf(entry.harness.presetId ?? entry.harness.offer?.presetId)
              const checked = entry.harness.id === choice.harnessId
              return (
                <button
                  key={entry.harness.id}
                  ref={element => {
                    radios.current[index] = element
                  }}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={index === (selected >= 0 ? selected : 0) ? 0 : -1}
                  className="onboarding-row"
                  onClick={() => choose(entry)}>
                  <span className="onboarding-radio" aria-hidden="true" />
                  <HarnessTile harness={entry.harness} size={20} />
                  <span className="onboarding-row-text">
                    <span className="onboarding-row-name">{entry.label}</span>
                    {path && (
                      <Tooltip content={path}>
                        <code className="onboarding-row-meta">
                          <VisibleText text={middleEllipsis(path, 56)} />
                        </code>
                      </Tooltip>
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
      {(install.length > 0 || access.admin) && (
        <div className="onboarding-group">
          <div className="onboarding-group-head">
            {install.length > 0 ? (
              <FoldHeader
                className="onboarding-fold"
                open={installOpen}
                onOpenChange={setShowInstall}
                aria-controls={installBody}
                meta={install.length}>
                {COPY.install}
              </FoldHeader>
            ) : (
              <span />
            )}
            <span className="onboarding-group-actions">
              {canAdd && (
                <Button size="xs" variant="ghost" icon={PlusGlyph} onClick={() => setAdding('list')}>
                  {COPY.add}
                </Button>
              )}
              {access.admin && (
                <Button size="xs" variant="ghost" icon={RefreshGlyph} loading={checking} onClick={recheck}>
                  {COPY.recheck}
                </Button>
              )}
            </span>
          </div>
          {install.length > 0 && (
            <Collapse open={installOpen} id={installBody}>
              <ul className="onboarding-list">
                {install.map(preset => {
                  const upgrade = preset.detected?.outdated?.upgrade
                  const command = upgrade ?? preset.install
                  return (
                    <li key={preset.id} className="onboarding-row" data-static="">
                      <MarkTile mark={preset.id} size={20} cold />
                      <span className="onboarding-row-text">
                        <span className="onboarding-row-name">
                          {preset.name}
                          {upgrade && <span className="onboarding-row-note">{COPY.upgrade}</span>}
                        </span>
                        {command && <code className="onboarding-row-meta">{command}</code>}
                      </span>
                      <span className="onboarding-row-actions">
                        {command && <CopyButton text={command} label={COPY.copy(preset.name, !!upgrade)} size="xs" />}
                        {command && <TerminalFillButton command={command} detached />}
                        <Tooltip content={COPY.homepage(preset.name)}>
                          <ButtonLink
                            variant="ghost"
                            size="xs"
                            icon={ExternalGlyph}
                            className="onboarding-link"
                            href={preset.homepage}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={COPY.homepage(preset.name)}
                          />
                        </Tooltip>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </Collapse>
          )}
        </div>
      )}
      {ready.length === 0 && canAddService && (
        <div className="onboarding-group">
          {builtin ? (
            <div className="onboarding-panel">
              <ProviderSetupPanel
                access={access}
                onCancel={() => setBuiltin(false)}
                onSaved={model => {
                  setBuiltin(false)
                  submission.updateChoice({ model })
                  void refresh()
                }}
              />
            </div>
          ) : (
            <>
              <Button size="sm" variant="ghost" icon={PlusGlyph} className="onboarding-builtin" onClick={() => setBuiltin(true)}>
                {COPY.builtin}
              </Button>
              <p className="onboarding-caption">{COPY.builtinNote}</p>
            </>
          )}
        </div>
      )}
      {ready.length === 0 && boundary}
    </>
  )
}
