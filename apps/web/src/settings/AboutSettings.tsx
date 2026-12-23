import { useMemo, useState } from 'react'
import { AGENT_PRESETS, type AppSnapshot, type TaskSummary } from '@latch-code/protocol'

import {
  Button,
  ButtonLink,
  CopyButton,
  DevMark,
  Hint,
  Icon,
  InlineNotice,
  Meter,
  StatusWord,
  SwitchRow,
  AlertGlyph,
  ShieldGlyph,
  TerminalGlyph,
  WarningGlyph,
} from '@latch-code/ui'
import { currentShell, shellRemoteControl, type UpdateView } from '../core/shell.ts'
import { useApi } from '../core/hostScope.tsx'
import { reconnectLines } from '../core/reconnectTimings.ts'
import { DEVELOPMENT_PROFILE, LATCH_COMMAND } from '../core/commands.ts'
import { ConfirmDialog } from '../components/overlays.tsx'
import { defineCopy, listText, useLocale } from '../core/i18n.ts'
import { harnessPresetCopy } from '../core/harnessPresetCopy.ts'
import { computerState, olderVersion, useComputers } from '../core/computers.ts'
import { useShellUpdates } from '../core/shellUpdates.ts'
import { UPDATE_COPY, downloadProgress, failureText, retryUpdate, type UpdateActions } from '../core/appUpdate.ts'
import { formatSize, relativeTime } from '../format.ts'
import { BrandMark } from '../components/ui.tsx'
import type { DeviceAccess } from '../core/permissions.ts'
import { DEVICE_PERMISSION_COPY, hostView } from '../core/permissions.ts'
import { computerName, presenceUnavailableText, runsOn, RUNS_AS_YOU_COPY } from '../core/securityCopy.ts'
import { NavRow, NoteLine, SectionHeading, SettingsGroup, SettingsRow } from './common.tsx'
import { SettingsPages } from './navigation.tsx'

const COPY = defineCopy(
  {
    versions: '版本',
    development: '独立开发环境',
    separate: '会话、设备登记和默认文件夹与日常环境分开。',
    copyStatus: '复制开发环境状态命令',
    installed: '本机确认使用正式版组件',
    installedDetail: '当前运行的是开发版服务。系统确认由已安装的 Latch.app 提供。',
    releaseHost: '当前连接的是正式版服务',
    releaseDetail: '本次源码改动没有在服务中生效。用 pnpm desktop:dev 可以同时打开独立的开发环境。',
    developmentHost: '当前连接的是开发版服务',
    developmentDetail: '正式版桌面应用正在使用开发版服务。切换前请先完成手头的工作并停止开发版服务。',
    licence: '许可与条款',
    homepage: '主页',
    terminalLocation: '终端只在运行 Latch 的 Mac 上',
    terminalDetail: '终端以你在那台 Mac 上的账户运行，只在那台 Mac 的 Latch 桌面端打开；其他设备上没有终端，也看不到它的输出。',
    exportScope: '不含对话、文件内容与密钥',
    exportDetail: '只有版本、Harness 与插件状态、连接计数与近期事件（类别与错误代码，不含日志原文）；设备名与项目名隐去，主目录写作 ~。',
    diagnostics: '诊断',
    reconnects: '实时连接',
    reconnectDetail: '最近 10 次重连的原因、状态码和耗时',
    copyReconnects: '复制重连诊断',
    exported: '已导出',
    notExported: '没有导出',
    exporting: '正在导出',
    export: '导出诊断…',
    view: '查看',
    remoteService: '远端服务',
    remoteRuntimeHeadless: (platform: string) => `${platform} · 无界面模式`,
    restartRemote: '重启远端 Latch',
    restartingRemote: '正在重启…',
    restartRemoteBusyTitle: '远端还有未结束的工作',
    restartRemoteBusyConfirm: '强制重启',
    restartRemoteBusyMessage: (running: number, waiting: number, terminals: number) => {
      const parts = [
        running > 0 ? `${running} 个运行中的会话` : '',
        waiting > 0 ? `${waiting} 个待审批` : '',
        terminals > 0 ? `${terminals} 个运行中的终端` : '',
      ].filter(Boolean)
      return `当前还有 ${parts.join('、')}。强制重启会中断它们，确认继续吗？`
    },
  },
  {
    versions: 'Versions',
    development: 'Separate development environment',
    separate: 'This environment has its own sessions, device registrations and default folder.',
    copyStatus: 'Copy the development status command',
    installed: 'Local confirmation uses the release helper',
    installedDetail: 'The development service is running. The installed Latch.app handles system confirmations.',
    releaseHost: 'Connected to the release service',
    releaseDetail:
      'This checkout’s service changes are inactive. Use pnpm desktop:dev to run a separate development environment alongside it.',
    developmentHost: 'Connected to the development service',
    developmentDetail: 'The release app is using the development service. Finish your work and stop that service before switching.',
    licence: 'Licenses and terms',
    homepage: 'Homepage',
    terminalLocation: 'The terminal is available on the Mac running Latch',
    terminalDetail:
      'The terminal runs under your account in the desktop app on that Mac. Other devices have no access to it or its output.',
    exportScope: 'Excludes chats, file contents and secrets',
    exportDetail:
      'Includes versions, Harness and plugin status, connection counts and recent event categories and error codes. It excludes raw logs and hides device and project names. The home directory is shown as ~.',
    diagnostics: 'Diagnostics',
    reconnects: 'Live connection',
    reconnectDetail: 'Copies only the cause, status code and timing of the last 10 reconnects on this page.',
    copyReconnects: 'Copy reconnect diagnostics',
    exported: 'Exported',
    notExported: 'Couldn’t export',
    exporting: 'Exporting',
    export: 'Export diagnostics…',
    view: 'View',
    remoteService: 'Remote service',
    remoteRuntimeHeadless: (platform: string) => `${platform} · Headless`,
    restartRemote: 'Restart remote Latch',
    restartingRemote: 'Restarting…',
    restartRemoteBusyTitle: 'Remote computer still has active work',
    restartRemoteBusyConfirm: 'Force restart',
    restartRemoteBusyMessage: (running: number, waiting: number, terminals: number) => {
      const parts = [
        running > 0 ? `${running} running sessions` : '',
        waiting > 0 ? `${waiting} pending approvals` : '',
        terminals > 0 ? `${terminals} active terminals` : '',
      ].filter(Boolean)
      return `There are ${parts.join(', ')} still active. Force restarting will interrupt them. Continue?`
    },
  },
)

export type { UpdateActions }

/** The sessions an install waits for, from this page's own list. */
function waitingSessions(tasks: readonly TaskSummary[]): TaskSummary[] {
  return tasks.filter(task => task.status === 'running' || task.status === 'waiting-approval')
}

/**
 * Settings › 关于's update area on the desktop app: one row for where the update stands, with at most one primary
 * action, then the release notes and the auto-download switch.
 */
export function UpdateArea({
  view,
  actions,
  tasks = [],
  onOpenSession,
}: {
  view: UpdateView
  actions: UpdateActions
  tasks?: readonly TaskSummary[]
  onOpenSession?: (id: string) => void
}) {
  const [later, setLater] = useState(false)
  const [listing, setListing] = useState(false)
  const release = view.release
  const copy = UPDATE_COPY
  let row
  switch (view.state) {
    case 'unsupported':
      row = (
        <SettingsRow
          title={copy.unsupported}
          description={view.reason ? copy.reason[view.reason] : undefined}
          trailing={<span className="settings-row-value">{view.appVersion}</span>}
        />
      )
      break
    case 'idle':
    case 'checking':
    case 'up-to-date':
      row = (
        <SettingsRow
          title={view.state === 'up-to-date' ? copy.upToDate : view.state === 'checking' ? copy.checking : copy.notChecked}
          description={view.checkedAt && view.state !== 'idle' ? copy.checkedAt(relativeTime(view.checkedAt)) : undefined}
          trailing={
            <Button variant="secondary" loading={view.state === 'checking'} onClick={actions.check}>
              {copy.check}
            </Button>
          }
        />
      )
      break
    case 'available':
      row = (
        <SettingsRow
          title={copy.newVersion(release?.version ?? '')}
          description={release ? formatSize(release.size) : undefined}
          trailing={
            <Button variant="primary" onClick={actions.download}>
              {copy.download}
            </Button>
          }
        />
      )
      break
    case 'downloading': {
      const { received, total } = downloadProgress(view)
      const words = copy.progress(formatSize(received), formatSize(total))
      row = (
        <SettingsRow
          title={copy.downloading(release?.version ?? '')}
          description={words}
          trailing={<Meter value={received} max={total} label={copy.downloading(release?.version ?? '')} valueText={words} size="md" />}
        />
      )
      break
    }
    case 'ready':
      row = (
        <SettingsRow
          title={copy.ready(release?.version ?? '')}
          description={view.installAtQuit ? copy.atQuitChosen : release?.plan === 'app' ? copy.appOnly : undefined}
          trailing={
            <>
              {!later && !view.installAtQuit && (
                <>
                  <Button variant="ghost" onClick={() => actions.install('at-quit')}>
                    {copy.atQuit}
                  </Button>
                  <Button variant="ghost" onClick={() => setLater(true)}>
                    {copy.later}
                  </Button>
                </>
              )}
              <Button variant={later || view.installAtQuit ? 'secondary' : 'primary'} onClick={() => actions.install('now')}>
                {copy.restartInstall}
              </Button>
            </>
          }
        />
      )
      break
    case 'waiting': {
      const counts = view.waiting ?? { count: 0, running: 0, waiting: 0, unknown: 0, queued: 0, terminals: 0, services: 0 }
      row = (
        <SettingsRow
          title={<StatusWord tone="waiting">{copy.waiting(counts.count)}</StatusWord>}
          description={copy.waitingDetail(counts) || undefined}
          trailing={
            <>
              {onOpenSession && (
                <Button variant="ghost" aria-expanded={listing} onClick={() => setListing(open => !open)}>
                  {listing ? copy.hide : copy.view}
                </Button>
              )}
              <Button variant="secondary" onClick={actions.cancelWaiting}>
                {copy.cancel}
              </Button>
            </>
          }
        />
      )
      break
    }
    case 'installing':
      row = (
        <SettingsRow
          title={copy.installing}
          trailing={
            <Button variant="secondary" loading disabled>
              {copy.restartInstall}
            </Button>
          }
        />
      )
      break
    case 'failed': {
      const failure = view.failure ? failureText(view.failure) : { text: copy.failed.check }
      const retry = retryUpdate(view, actions)
      row = (
        <SettingsRow
          title={<StatusWord tone="failed">{failure.text}</StatusWord>}
          description={failure.detail}
          trailing={
            <Button variant="secondary" onClick={retry}>
              {copy.retry}
            </Button>
          }
        />
      )
      break
    }
  }
  const showNotes = release && ['available', 'downloading', 'ready', 'waiting', 'installing'].includes(view.state)
  const locale = useLocale()
  const notes = release ? release.notes[locale] : ''
  const plugins = release?.incompatiblePlugins ?? []
  return (
    <div className="about-updates" data-update-state={view.state}>
      <SettingsGroup
        title={copy.updates}
        note={
          release?.plan === 'host' && ['available', 'downloading', 'ready'].includes(view.state) ? (
            <NoteLine brief={{ label: copy.hostChange, detail: copy.hostChangeDetail }} />
          ) : undefined
        }>
        {row}
        {view.state === 'waiting' && listing && onOpenSession
          ? waitingSessions(tasks).map(task => (
              <NavRow key={task.id} title={task.title || task.id} onClick={() => onOpenSession(task.id)} />
            ))
          : null}
        {view.state !== 'unsupported' && (
          <SwitchRow
            className="settings-row"
            title={copy.autoDownload}
            tooltip={copy.autoDownloadDetail}
            checked={view.autoDownload}
            onCheckedChange={actions.setAutoDownload}
          />
        )}
      </SettingsGroup>
      {plugins.length > 0 && showNotes && (
        <InlineNotice tone="warn">{copy.incompatible(listText(plugins.map(item => item.name)))}</InlineNotice>
      )}
      {view.heldPlugins.length > 0 && <InlineNotice>{copy.held(listText(view.heldPlugins.map(item => item.name)))}</InlineNotice>}
      {showNotes && notes && (
        <SettingsGroup title={copy.notes(release.version)}>
          <p className="about-notes">{notes}</p>
        </SettingsGroup>
      )}
    </div>
  )
}

/** Latch's own licence and those of the engines it can start; the engines are programs of their own, each under its licence. */
function Licences() {
  const engines = useMemo(() => AGENT_PRESETS.toSorted((a, b) => a.name.localeCompare(b.name)), [])
  return (
    <>
      <SectionHeading title={COPY.licence} />
      <SettingsGroup>
        <SettingsRow record title="Latch" trailing={<span className="settings-row-value">MIT License</span>} />
      </SettingsGroup>
      <SettingsGroup title="Harness">
        {engines.map(preset => (
          <SettingsRow
            key={preset.id}
            title={preset.name}
            trailing={
              <>
                <span className="settings-row-value">{harnessPresetCopy(preset).license}</span>
                {preset.homepage && (
                  <ButtonLink variant="ghost" href={preset.homepage} target="_blank" rel="noreferrer">
                    {COPY.homepage}
                  </ButtonLink>
                )}
              </>
            }
          />
        ))}
      </SettingsGroup>
    </>
  )
}

/** Said once, where a device has no 终端 tab: there is no dead entry to explain it. Read when shown, in the page's language. */
const terminalElsewhere = () => ({
  label: COPY.terminalLocation,
  detail: COPY.terminalDetail,
})

type DiagnosticsExport = NonNullable<NonNullable<ReturnType<typeof currentShell>>['diagnostics']>['export']

/**
 * 导出诊断: versions, Harness and plugin states and the Host's recent log, already redacted, for whoever helps. Main
 * shows the save panel and writes the file; never a conversation, a file's content or a key (the ⓘ says so).
 */
function DiagnosticsRow({ export: run }: { export: DiagnosticsExport }) {
  const [state, setState] = useState<'idle' | 'busy' | 'saved' | 'failed'>('idle')
  return (
    <SettingsGroup
      note={
        <NoteLine
          icon={ShieldGlyph}
          brief={{
            label: COPY.exportScope,
            detail: COPY.exportDetail,
          }}
        />
      }>
      <SettingsRow
        title={COPY.diagnostics}
        trailing={
          <span className="about-diagnostics">
            {state === 'saved' && <StatusWord tone="done">{COPY.exported}</StatusWord>}
            {state === 'failed' && <StatusWord tone="failed">{COPY.notExported}</StatusWord>}
            <Button
              variant="ghost"
              loading={state === 'busy'}
              loadingLabel={COPY.exporting}
              onClick={() => {
                setState('busy')
                void run()
                  .then(result => setState(result.status === 'saved' ? 'saved' : result.status === 'canceled' ? 'idle' : 'failed'))
                  .catch(() => setState('failed'))
              }}>
              {COPY.export}
            </Button>
          </span>
        }
      />
    </SettingsGroup>
  )
}

export function AboutSettings({
  snapshot,
  access,
  onOpenSession,
}: {
  snapshot: AppSnapshot
  access: Pick<DeviceAccess, 'legacy'> & Partial<Pick<DeviceAccess, 'local'>>
  onOpenSession?: (id: string) => void
}) {
  const api = useApi()
  const [licences, setLicences] = useState(false)
  const [remoteRestarting, setRemoteRestarting] = useState(false)
  const [remoteRestartError, setRemoteRestartError] = useState('')
  const [remoteRestartBusy, setRemoteRestartBusy] = useState<{ running: number; waiting: number; terminals: number } | null>(null)
  const updates = useShellUpdates()
  const remoteControl = shellRemoteControl(api)
  const diagnostics = currentShell()?.remote ? undefined : currentShell()?.diagnostics
  const reconnects = reconnectLines(api)
  const runRemoteRestart = async (force = false) => {
    if (!remoteControl || remoteRestarting) return
    setRemoteRestarting(true)
    setRemoteRestartError('')
    setRemoteRestartBusy(null)
    try {
      const res = await remoteControl.restartHost(force)
      if (!res.ok) {
        setRemoteRestartError(res.message)
        return
      }
      if (res.data.status === 'busy') {
        setRemoteRestartBusy({
          running: res.data.running ?? 0,
          waiting: res.data.waiting ?? 0,
          terminals: res.data.terminals ?? 0,
        })
        return
      }
      if (res.data.status === 'failed') {
        setRemoteRestartError(res.data.message || '远端 Latch 重启失败。')
        return
      }
      window.setTimeout(() => {
        window.location.reload()
      }, 400)
    } finally {
      setRemoteRestarting(false)
    }
  }
  // The desktop app shows its own version beside the Host's; a browser or a phone sees the Host's only, and nothing to install.
  const desktop = updates.view !== null
  const host = access.legacy ? undefined : hostView(snapshot)
  const shellDev = access.local ? currentShell()?.devMode : undefined
  const dev = host?.devMode === true || shellDev === true
  const mixed = shellDev !== undefined && host !== undefined && shellDev !== host.devMode
  const statusCommand = `${LATCH_COMMAND} status`
  const computers = useComputers()
  // Other computers' Hosts, on this Mac's page only: their versions, never anything to install from here.
  const remotes = access.local ? (computers?.computers.filter(computer => !computer.local) ?? []) : []
  const main = (
    <>
      <header className="about-head">
        <BrandMark size={72} />
        <h2>
          Latch
          {dev && <DevMark description={DEVICE_PERMISSION_COPY.devMode} />}
        </h2>
        {(updates.view?.appVersion ?? snapshot.version) && <p className="about-version">{updates.view?.appVersion ?? snapshot.version}</p>}
        {dev && <Hint lead={<Icon icon={WarningGlyph} size={12} />} label={RUNS_AS_YOU_COPY.devMode.label} />}
      </header>
      {(DEVELOPMENT_PROFILE || mixed || host?.presence.installedHelper) && (
        <SettingsGroup secure caption={DEVELOPMENT_PROFILE ? COPY.separate : undefined}>
          {DEVELOPMENT_PROFILE && (
            <SettingsRow
              title={COPY.development}
              description={<code className="settings-mono">{statusCommand}</code>}
              trailing={<CopyButton text={statusCommand} label={COPY.copyStatus} size="xs" />}
            />
          )}
          {mixed && (
            <SettingsRow
              title={shellDev ? COPY.releaseHost : COPY.developmentHost}
              description={shellDev ? COPY.releaseDetail : COPY.developmentDetail}
            />
          )}
          {host?.presence.installedHelper && <SettingsRow title={COPY.installed} description={COPY.installedDetail} />}
        </SettingsGroup>
      )}
      {host?.presence.status === 'unavailable' && <InlineNotice tone="warn">{presenceUnavailableText(host.presence.message)}</InlineNotice>}
      {desktop && updates.view && (
        <SettingsGroup title={UPDATE_COPY.versions}>
          <SettingsRow title={UPDATE_COPY.app} trailing={<span className="settings-row-value">{updates.view.appVersion}</span>} />
          {snapshot.version && (
            <SettingsRow
              title={access.local ? UPDATE_COPY.hostHere : UPDATE_COPY.hostOn(computerName(snapshot.hostName))}
              trailing={<span className="settings-row-value">{snapshot.version}</span>}
            />
          )}
          {remotes.map(computer => {
            const state = computerState(computer)
            const older = olderVersion(computer.version, updates.view?.appVersion)
            return (
              <SettingsRow
                key={computer.hostId}
                title={UPDATE_COPY.hostOn(computer.name)}
                trailing={
                  <span className="about-remote-version" data-remote-host={computer.hostId}>
                    {computer.state !== 'online' && <StatusWord tone={state.tone}>{state.text}</StatusWord>}
                    {computer.version && <span className="settings-row-value">{computer.version}</span>}
                    {older && (
                      <Hint className="about-older" lead={<Icon icon={AlertGlyph} size={12} />} label={UPDATE_COPY.older}>
                        {UPDATE_COPY.olderDetail}
                      </Hint>
                    )}
                  </span>
                }
              />
            )
          })}
        </SettingsGroup>
      )}
      {desktop && access.local && updates.view && (
        <UpdateArea
          view={updates.view}
          tasks={snapshot.tasks ?? []}
          {...(onOpenSession ? { onOpenSession } : {})}
          actions={{
            check: () => void updates.check(),
            download: () => void updates.download(),
            install: when => void updates.install(when),
            cancelWaiting: () => void updates.cancelWaiting(),
            setAutoDownload: enabled => void updates.setAutoDownload(enabled),
          }}
        />
      )}
      {reconnects.length > 0 && (
        <SettingsGroup>
          <SettingsRow
            title={COPY.reconnects}
            description={COPY.reconnectDetail}
            trailing={<CopyButton label={COPY.copyReconnects} text={reconnects.join('\n')} />}
          />
        </SettingsGroup>
      )}
      {access.local && diagnostics && <DiagnosticsRow export={diagnostics.export} />}
      {remoteControl && (
        <SettingsGroup title={COPY.remoteService}>
          <SettingsRow
            title={computerName(snapshot.hostName)}
            description={
              host?.runtime
                ? host.runtime.headless
                  ? COPY.remoteRuntimeHeadless(
                      host.runtime.platform === 'linux' ? 'Linux' : host.runtime.platform === 'darwin' ? 'macOS' : host.runtime.platform,
                    )
                  : host.runtime.platform === 'darwin'
                    ? 'macOS'
                    : host.runtime.platform
                : undefined
            }
            trailing={
              <Button
                variant="secondary"
                loading={remoteRestarting}
                loadingLabel={COPY.restartingRemote}
                onClick={() => void runRemoteRestart(false)}>
                {COPY.restartRemote}
              </Button>
            }
          />
          {remoteRestartError && <InlineNotice tone="error">{remoteRestartError}</InlineNotice>}
        </SettingsGroup>
      )}
      {remoteRestartBusy && (
        <ConfirmDialog
          title={COPY.restartRemoteBusyTitle}
          message={COPY.restartRemoteBusyMessage(remoteRestartBusy.running, remoteRestartBusy.waiting, remoteRestartBusy.terminals)}
          confirmLabel={COPY.restartRemoteBusyConfirm}
          danger
          onClose={() => setRemoteRestartBusy(null)}
          onConfirm={() => runRemoteRestart(true)}
        />
      )}
      <SettingsGroup
        note={<NoteLine icon={ShieldGlyph} brief={RUNS_AS_YOU_COPY.about(runsOn(access.local === true, snapshot.hostName))} />}>
        <SettingsRow
          title={COPY.licence}
          trailing={
            <Button
              variant="ghost"
              onClick={() => {
                setLicences(true)
              }}>
              {COPY.view}
            </Button>
          }
        />
      </SettingsGroup>
      {!snapshot.catalog?.features?.terminal && (
        <SettingsGroup bare note={<NoteLine icon={TerminalGlyph} brief={terminalElsewhere()} />}>
          {null}
        </SettingsGroup>
      )}
    </>
  )
  return (
    <SettingsPages
      main={main}
      levels={
        licences
          ? [
              {
                key: 'licences',
                title: COPY.licence,
                onBack: () => {
                  setLicences(false)
                },
                content: <Licences />,
              },
            ]
          : []
      }
    />
  )
}
