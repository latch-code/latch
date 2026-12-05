import { useEffect, useId, useState } from 'react'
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
  PlusGlyph,
  RefreshGlyph,
  ShieldAlertGlyph,
  Tooltip,
} from '@latch-code/ui'
import { api } from '../core/api.ts'
import { foundWithoutAdapter } from '../core/agentDetection.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { SETUP_COPY } from '../core/securityCopy.ts'
import { readOnSelect, readsOnSelect } from '../composer/harnessCatalogue.tsx'
import { engineEntries, harnessMenuEntries, presetsToAdd } from '../composerChoice.ts'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import { AgentPresetList, AgentSetupPanel } from '../components/SetupPanels.tsx'
import { TerminalFillButton } from '../components/TerminalFillButton.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { middleEllipsis } from '../format.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '默认用哪个 Harness？',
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
  const { catalog, choice, submission, access, refresh } = shell
  const [presets, setPresets] = useState<AgentPresetSettings[] | null>(null)
  const [checking, setChecking] = useState(false)
  const [adding, setAdding] = useState<AgentPresetSettings | 'list' | null>(null)
  // Closed while something here can already start; open when installing one is the only way on.
  const [showInstall, setShowInstall] = useState<boolean | null>(null)
  const installBody = useId()
  // Reading them makes the Host look again, as arriving here or 重新检测 wants.
  const look = async () => {
    const reply = await api<{ presets: AgentPresetSettings[] }>('agents').catch(() => undefined)
    if (reply) setPresets(reply.presets)
  }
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
      {ready.length > 0 && (
        <div className="onboarding-group">
          <div className="onboarding-group-head">
            <span>{COPY.ready}</span>
            {boundary}
          </div>
          <div className="onboarding-list" role="radiogroup" aria-label={COPY.title}>
            {ready.map(entry => {
              const path = entry.harness.bound?.path ?? pathOf(entry.harness.presetId ?? entry.harness.offer?.presetId)
              const checked = entry.harness.id === choice.harnessId
              return (
                <button
                  key={entry.harness.id}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  className="onboarding-row"
                  onClick={() => {
                    // The same as choosing it in the input's Harness control, including the model read it starts there.
                    submission.updateChoice({ harnessId: entry.harness.id })
                    if (readsOnSelect(entry.harness, access)) readOnSelect(entry.harness, refresh)
                  }}>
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
      {ready.length === 0 && boundary}
    </>
  )
}
