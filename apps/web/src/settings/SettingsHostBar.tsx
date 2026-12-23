import { useCallback, useEffect, useState } from 'react'
import { Activity, FileText, RefreshCw } from 'lucide-react'
import { escapeSecurityText, type ComputerSummary, type RemoteHostDoctorReport, type RemoteHostLogsResult } from '@latch-code/protocol'
import {
  Badge,
  Button,
  CopyButton,
  Dialog,
  FilterPills,
  Icon,
  InlineNotice,
  LaptopGlyph,
  Spinner,
  StatusPill,
  StatusWord,
} from '@latch-code/ui'
import { computerState } from '../core/computers.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import type { ShellRemoteControl } from '../core/shell.ts'
import { VisibleText } from '../components/VisibleText.tsx'

const COPY = defineCopy(
  {
    computer: '电脑',
    thisMac: '这台 Mac',
    connecting: (name: string) => `正在同步 ${name} 的配置…`,
    syncFailed: (name: string) => `无法读取 ${name} 的配置。请检查连接后重试。`,
    offlineDetail: (name: string) => `连上 ${name} 后，可以在这里查看和修改它的设置。`,
    certChangedDetail: (name: string) => `${name} 的 HTTPS 证书已变化，请先在「设置 › 电脑」核对并信任新证书。`,
    revokedDetail: (name: string) => `${name} 已移除这台设备的权限，请在「设置 › 电脑」移除并重新连接。`,
    outdatedDetail: (name: string) => `${name} 上的 Latch 版本较旧，请先在「设置 › 电脑」更新后再在此配置。`,
    unavailableDetail: (name: string) => `当前无法访问 ${name} 的配置，请检查电脑连接状态。`,
    backToMac: '切回这台 Mac',
    manageComputer: '管理电脑',
    retry: '重新读取',
    doctor: '诊断',
    logs: '日志',
    doctorTitle: (name: string) => `${name} · 远端诊断`,
    logsTitle: (name: string) => `${name} · 远端日志`,
    doctorRunning: '正在远端执行诊断…',
    logsRunning: '正在读取远端日志…',
    refresh: '刷新',
    close: '关闭',
    copyLogs: '复制日志',
    logsEmpty: '日志文件为空或尚未生成。',
    logsTruncated: (lines: number) => `仅显示最新 ${formatNumber(lines)} 行（敏感信息已脱敏）`,
    logsAll: (lines: number) => `共 ${formatNumber(lines)} 行（敏感信息已脱敏）`,
    statusRunning: '运行中',
    statusStopped: '未运行',
    noIssues: '未发现异常，远端 Latch 服务状态正常。',
    issueCount: (count: number) => `发现 ${formatNumber(count)} 项需要关注`,
    hostId: '电脑标识',
    runtime: '运行环境',
    dataDir: '数据目录',
    systemd: '后台常驻',
    resources: '配置统计',
    resourcesSummary: (projects: number, harnesses: number, providers: number) =>
      `${formatNumber(projects)} 个项目 · ${formatNumber(harnesses)} 个 Harness · ${formatNumber(providers)} 个模型服务`,
    systemdState: {
      active: 'systemd 运行中',
      inactive: 'systemd 未启动',
      failed: 'systemd 异常',
      'not-installed': '未安装用户服务',
      unavailable: '当前环境不可用',
    },
    lingerOn: '（已开启 linger）',
    lingerOff: '（未开启 linger）',
    unverified: '未校验',
    logFileName: 'host.log',
  },
  {
    computer: 'Computer',
    thisMac: 'This Mac',
    connecting: (name: string) => `Syncing settings for ${name}…`,
    syncFailed: (name: string) => `Could not load settings for ${name}. Check the connection and try again.`,
    offlineDetail: (name: string) => `Connect ${name} to view and edit its settings here.`,
    certChangedDetail: (name: string) => `${name}’s HTTPS certificate changed. Verify and trust it in Settings › Computers first.`,
    revokedDetail: (name: string) => `${name} removed this device. Remove and add it again in Settings › Computers.`,
    outdatedDetail: (name: string) => `Latch on ${name} is out of date. Update it in Settings › Computers to configure it here.`,
    unavailableDetail: (name: string) => `Settings for ${name} are currently unavailable. Check its connection state.`,
    backToMac: 'Switch to This Mac',
    manageComputer: 'Manage computer',
    retry: 'Retry',
    doctor: 'Diagnostics',
    logs: 'Logs',
    doctorTitle: (name: string) => `${name} · Remote diagnostics`,
    logsTitle: (name: string) => `${name} · Remote logs`,
    doctorRunning: 'Running remote diagnostics…',
    logsRunning: 'Reading remote logs…',
    refresh: 'Refresh',
    close: 'Close',
    copyLogs: 'Copy logs',
    logsEmpty: 'Log file is empty or does not exist yet.',
    logsTruncated: (lines: number) => `Showing latest ${formatNumber(lines)} lines (secrets redacted)`,
    logsAll: (lines: number) => `${formatNumber(lines)} lines (secrets redacted)`,
    statusRunning: 'Running',
    statusStopped: 'Stopped',
    noIssues: 'No issues found. Latch is running normally there.',
    issueCount: (count: number) => `${formatNumber(count)} items need attention`,
    hostId: 'Computer ID',
    runtime: 'Runtime',
    dataDir: 'Data directory',
    systemd: 'Persistence',
    resources: 'Configured',
    resourcesSummary: (projects: number, harnesses: number, providers: number) =>
      `${formatNumber(projects)} projects · ${formatNumber(harnesses)} Harnesses · ${formatNumber(providers)} providers`,
    systemdState: {
      active: 'systemd active',
      inactive: 'systemd inactive',
      failed: 'systemd failed',
      'not-installed': 'User service not installed',
      unavailable: 'Unavailable in this environment',
    },
    lingerOn: ' (linger enabled)',
    lingerOff: ' (linger off)',
    unverified: 'Unverified',
    logFileName: 'host.log',
  },
)

/** Which computer a section of Settings, or a new Agent, is for: drawn only where there is a choice. */
export function SettingsHostBar({
  computers,
  selectedHostId,
  onSelect,
}: {
  computers: readonly ComputerSummary[]
  selectedHostId: string
  onSelect: (hostId: string) => void
}) {
  if (computers.length <= 1) return null
  return (
    <FilterPills
      className="settings-host-bar"
      label={COPY.computer}
      value={selectedHostId}
      options={computers.map(computer => {
        const state = computer.local ? 'online' : computer.state
        return {
          value: computer.hostId,
          label: computer.local ? COPY.thisMac : escapeSecurityText(computer.name),
          mark: (
            <span
              className="computer-dot"
              data-state={state}
              {...(state === 'online' ? { 'aria-hidden': true } : { role: 'img', 'aria-label': computerState(computer).text })}
            />
          ),
        }
      })}
      onValueChange={onSelect}
    />
  )
}

/**
 * Explicit non-fallback surface shown inside a Host-scoped Settings tab when a remote computer is offline,
 * loading its snapshot, or blocked by certificate/auth state. Never falls back to showing Mac's local settings.
 */
export function RemoteHostGateCard({
  computer,
  loading,
  error,
  onRetry,
  onBackToMac,
  onManageComputer,
  onDoctor,
}: {
  computer: ComputerSummary
  loading: boolean
  error?: string
  onRetry?: () => void
  onBackToMac: () => void
  onManageComputer: () => void
  onDoctor?: () => void
}) {
  const state = computerState(computer)
  const detail =
    computer.state === 'cert-changed'
      ? COPY.certChangedDetail(computer.name)
      : computer.state === 'revoked' || computer.state === 'wrong-host'
        ? COPY.revokedDetail(computer.name)
        : computer.state === 'outdated'
          ? COPY.outdatedDetail(computer.name)
          : computer.state === 'offline'
            ? COPY.offlineDetail(computer.name)
            : error
              ? error
              : loading || computer.state === 'connecting' || computer.state === 'online'
                ? COPY.connecting(computer.name)
                : COPY.unavailableDetail(computer.name)

  const syncing = (computer.state === 'online' || computer.state === 'connecting') && loading && !error

  return (
    <div className="settings-host-gate" data-settings-host-gate={computer.hostId} data-state={computer.state}>
      <div className="settings-host-gate-head">
        <span className="settings-host-gate-icon" aria-hidden="true">
          <Icon icon={LaptopGlyph} size={16} />
        </span>
        <div className="settings-host-gate-title">
          <strong>
            <VisibleText text={computer.name} />
          </strong>
          <StatusWord tone={state.tone}>{state.text}</StatusWord>
        </div>
      </div>
      <p className="settings-host-gate-body">
        {syncing && <Spinner size={14} />}
        <span>{detail}</span>
      </p>
      <div className="settings-host-gate-actions">
        {onRetry && (computer.state === 'online' || computer.state === 'connecting') && (
          <Button size="sm" variant="primary" icon={RefreshCw} onClick={onRetry}>
            {COPY.retry}
          </Button>
        )}
        <Button size="sm" variant={computer.state === 'online' ? 'secondary' : 'primary'} onClick={onManageComputer}>
          {COPY.manageComputer}
        </Button>
        {onDoctor && (
          <Button size="sm" variant="secondary" icon={Activity} onClick={onDoctor}>
            {COPY.doctor}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onBackToMac}>
          {COPY.backToMac}
        </Button>
      </div>
    </div>
  )
}

/** In-place diagnostic report dialog powered by `latch host doctor --json` over SSH. */
export function RemoteDoctorDialog({
  computerName,
  remote,
  onClose,
}: {
  computerName: string
  remote: Pick<ShellRemoteControl, 'doctor'>
  onClose: () => void
}) {
  const [report, setReport] = useState<RemoteHostDoctorReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const run = useCallback(async () => {
    if (!remote.doctor) {
      setLoading(false)
      setError('Diagnostics are unavailable for this connection.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await remote.doctor()
      if (!res.ok) {
        setError(res.message)
        return
      }
      setReport(res.data)
    } finally {
      setLoading(false)
    }
  }, [remote])

  useEffect(() => {
    void run()
  }, [run])

  return (
    <Dialog
      open
      size="lg"
      title={COPY.doctorTitle(computerName)}
      onClose={onClose}
      footer={
        <>
          <Button variant="secondary" icon={RefreshCw} loading={loading} onClick={() => void run()}>
            {COPY.refresh}
          </Button>
          <Button variant="primary" onClick={onClose}>
            {COPY.close}
          </Button>
        </>
      }>
      <div className="remote-diag-body" data-remote-doctor="">
        {loading && !report ? (
          <div className="remote-diag-loading">
            <Spinner size={16} />
            <span>{COPY.doctorRunning}</span>
          </div>
        ) : error ? (
          <InlineNotice tone="error">{error}</InlineNotice>
        ) : report ? (
          <>
            <div className="remote-diag-summary">
              <StatusPill tone={report.hostStatus === 'running' ? 'ok' : 'warn'}>
                {report.hostStatus === 'running'
                  ? COPY.statusRunning
                  : report.hostStatus === 'stopped'
                    ? COPY.statusStopped
                    : COPY.unverified}
              </StatusPill>
              {report.issues.length === 0 ? (
                <span className="remote-diag-ok">{COPY.noIssues}</span>
              ) : (
                <span className="remote-diag-warn">{COPY.issueCount(report.issues.length)}</span>
              )}
            </div>
            <dl className="remote-diag-grid">
              <dt>{COPY.runtime}</dt>
              <dd>
                <code>
                  {report.platform}/{report.arch} · Node {report.nodeVersion} · v{report.version} ({report.uiMode})
                  {report.timezone ? ` · ${report.timezone}` : ''}
                </code>
              </dd>
              {report.hostId && (
                <>
                  <dt>{COPY.hostId}</dt>
                  <dd>
                    <code>{report.hostId}</code>
                  </dd>
                </>
              )}
              <dt>{COPY.dataDir}</dt>
              <dd>
                <code>
                  <VisibleText text={report.dataDir} />
                </code>
              </dd>
              {report.systemd && (
                <>
                  <dt>{COPY.systemd}</dt>
                  <dd>
                    {COPY.systemdState[report.systemd]}
                    {report.systemdLinger === true ? COPY.lingerOn : report.systemdLinger === false ? COPY.lingerOff : ''}
                  </dd>
                </>
              )}
              {report.projectsCount !== undefined && (
                <>
                  <dt>{COPY.resources}</dt>
                  <dd>
                    {COPY.resourcesSummary(
                      report.projectsCount,
                      report.harnessesReady ?? report.harnessesTotal ?? 0,
                      report.providersCount ?? 0,
                    )}
                  </dd>
                </>
              )}
            </dl>
            {report.issues.length > 0 && (
              <ul className="remote-diag-issues">
                {report.issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`} className="remote-diag-issue" data-severity={issue.level}>
                    <div className="remote-diag-issue-head">
                      <Badge>{issue.level}</Badge>
                      <code>{issue.code}</code>
                    </div>
                    <p>
                      <VisibleText text={issue.message} />
                    </p>
                    {issue.hint && (
                      <p className="remote-diag-hint">
                        <VisibleText text={issue.hint} />
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : null}
      </div>
    </Dialog>
  )
}

/** In-place redacted remote log viewer powered by `latch host logs --json` over SSH. */
export function RemoteLogsDialog({
  computerName,
  remote,
  onClose,
}: {
  computerName: string
  remote: Pick<ShellRemoteControl, 'logs'>
  onClose: () => void
}) {
  const [result, setResult] = useState<RemoteHostLogsResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  const run = useCallback(async () => {
    if (!remote.logs) {
      setLoading(false)
      setError('Logs are unavailable for this connection.')
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await remote.logs(160)
      if (!res.ok) {
        setError(res.message)
        return
      }
      setResult(res.data)
    } finally {
      setLoading(false)
    }
  }, [remote])

  useEffect(() => {
    void run()
  }, [run])

  const joined = result?.lines.join('\n') ?? ''

  return (
    <Dialog
      open
      size="lg"
      title={COPY.logsTitle(computerName)}
      onClose={onClose}
      footer={
        <>
          {joined && <CopyButton text={joined} label={COPY.copyLogs} />}
          <Button variant="secondary" icon={RefreshCw} loading={loading} onClick={() => void run()}>
            {COPY.refresh}
          </Button>
          <Button variant="primary" onClick={onClose}>
            {COPY.close}
          </Button>
        </>
      }>
      <div className="remote-diag-body" data-remote-logs="">
        {loading && !result ? (
          <div className="remote-diag-loading">
            <Spinner size={16} />
            <span>{COPY.logsRunning}</span>
          </div>
        ) : error ? (
          <InlineNotice tone="error">{error}</InlineNotice>
        ) : result ? (
          <>
            <div className="remote-logs-meta">
              <Icon icon={FileText} size={14} />
              <code>{COPY.logFileName}</code>
              <span>{result.truncated ? COPY.logsTruncated(result.lines.length) : COPY.logsAll(result.lines.length)}</span>
            </div>
            {result.lines.length === 0 ? (
              <p className="remote-diag-empty">{COPY.logsEmpty}</p>
            ) : (
              <pre className="remote-logs-pre">{joined}</pre>
            )}
          </>
        ) : null}
      </div>
    </Dialog>
  )
}
