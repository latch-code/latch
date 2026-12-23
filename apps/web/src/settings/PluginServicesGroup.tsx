import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import type { PluginServiceError, PluginServiceLogs, PluginServiceState, PluginServiceView } from '@latch-code/protocol'
import { Button, Collapse, FoldHeader, InlineNotice, StatusPill } from '@latch-code/ui'
import { ApiError, errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { SettingsFold, SettingsGroup, SettingsRow } from './common.tsx'

const COPY = defineCopy(
  {
    title: '服务',
    foldedTitle: '托管服务与日志',
    restart: '重启',
    changePort: '换端口',
    logs: '日志',
    noLogs: '还没有输出',
    port: (port: number) => `端口 ${port}`,
    restarts: (count: number) => `重启 ${count} 次`,
    state: {
      starting: '正在启动',
      running: '运行中',
      stopped: '已停止',
      'port-in-use': '端口被占用',
      failed: '失败',
      'waiting-login': '等登录',
      'waiting-setting': '等填写',
    } satisfies Record<PluginServiceState, string>,
    error: {
      exited: '进程退出',
      'health-timeout': '启动超时',
      'health-failed': '不再响应',
      'spawn-failed': '无法启动',
      'setting-missing': '缺少设置',
      audit: '没能写入记录',
    } satisfies Record<PluginServiceError, string>,
  },
  {
    title: 'Services',
    foldedTitle: 'Managed services & logs',
    restart: 'Restart',
    changePort: 'Change port',
    logs: 'Logs',
    noLogs: 'No output yet',
    port: (port: number) => `Port ${port}`,
    restarts: (count: number) => `Restarted ${count}×`,
    state: {
      starting: 'Starting',
      running: 'Running',
      stopped: 'Stopped',
      'port-in-use': 'Port in use',
      failed: 'Failed',
      'waiting-login': 'Needs sign-in',
      'waiting-setting': 'Needs settings',
    },
    error: {
      exited: 'Process exited',
      'health-timeout': 'Start timed out',
      'health-failed': 'Stopped responding',
      'spawn-failed': 'Could not start',
      'setting-missing': 'Setting missing',
      audit: 'Record not written',
    },
  },
)

const servicesPath = (id: string) => `plugins/${encodeURIComponent(id)}/services`
const needsAttention = (service: PluginServiceView) =>
  service.state !== 'starting' && service.state !== 'running' && service.state !== 'stopped'

/**
 * The services a plugin package declares: state, the port on this Mac, 重启 and 换端口 on this Mac, and the last output
 * for a device that sees everything. When rendered alongside a custom settings page (`collapsible`), healthy services
 * fold away so ports and logs stay 1 click away without duplicating status controls; any unhealthy service expands
 * automatically.
 */
export function PluginServicesGroup({
  pluginId,
  local,
  logs: mayReadLogs,
  revision,
  disabled,
  collapsible = false,
}: {
  pluginId: string
  local: boolean
  /** The device's data scope is all: the Host gives it the output. */
  logs: boolean
  /** The snapshot's revision or plugin fingerprint: a change reads the services again. */
  revision: number | string | undefined
  disabled: boolean
  /** Fold under a compact disclosure when paired with a custom settings page and all services are healthy. */
  collapsible?: boolean
}) {
  const api = useApi()
  useLocale()
  const [services, setServices] = useState<PluginServiceView[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const pending = useRef<{ key: string; requestId: string } | null>(null)

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await api<{ services: PluginServiceView[] }>(servicesPath(pluginId), signal ? { signal } : undefined)
        if (signal?.aborted) return
        setServices(next.services)
      } catch (cause) {
        if (signal?.aborted) return
        if (cause instanceof ApiError && cause.status === 404) setServices([])
        else setError(errorMessage(cause))
      }
    },
    [api, pluginId],
  )
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load, revision])

  if (!services?.length) return error ? <InlineNotice tone="error">{error}</InlineNotice> : null

  const act = async (service: PluginServiceView, action: 'restart' | 'port') => {
    if (busy) return
    const key = `${service.id}:${action}`
    const requestId = pending.current?.key === key ? pending.current.requestId : newRequestId()
    pending.current = { key, requestId }
    setBusy(key)
    setError('')
    try {
      const next = await api<{ services: PluginServiceView[] }>(`${servicesPath(pluginId)}/${encodeURIComponent(service.id)}/${action}`, {
        method: 'POST',
        body: { requestId },
      })
      pending.current = null
      setServices(next.services)
    } catch (cause) {
      if (!isUncertain(cause)) pending.current = null
      setError(errorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  const anyAttention = services.some(needsAttention)
  const rows = (
    <SettingsGroup title={collapsible && !anyAttention ? undefined : COPY.title}>
      {services.map(service => {
        const warn = needsAttention(service)
        const reason = service.error ? COPY.error[service.error] : undefined
        const details = [
          ...(service.port !== undefined ? [COPY.port(service.port)] : []),
          ...(service.restarts > 0 ? [COPY.restarts(service.restarts)] : []),
        ].join(' · ')
        return (
          <Fragment key={service.id}>
            <SettingsRow
              title={<VisibleText text={service.title} />}
              {...(details ? { description: details } : {})}
              trailing={
                <div className="plugin-asset-actions">
                  <StatusPill tone={warn ? 'warn' : 'neutral'} {...(reason ? { title: reason } : {})}>
                    {COPY.state[service.state]}
                  </StatusPill>
                  {local && (
                    <Button
                      disabled={disabled || busy !== null}
                      loading={busy === `${service.id}:restart`}
                      onClick={() => void act(service, 'restart')}>
                      {COPY.restart}
                    </Button>
                  )}
                  {local && service.state === 'port-in-use' && (
                    <Button
                      disabled={disabled || busy !== null}
                      loading={busy === `${service.id}:port`}
                      onClick={() => void act(service, 'port')}>
                      {COPY.changePort}
                    </Button>
                  )}
                </div>
              }
            />
            {mayReadLogs && (
              <div className="settings-card-body">
                <ServiceLogs pluginId={pluginId} serviceId={service.id} revision={revision} />
              </div>
            )}
          </Fragment>
        )
      })}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </SettingsGroup>
  )

  if (collapsible && !anyAttention) {
    const summary = services.map(service => `${service.title} · ${COPY.state[service.state]}`).join(' / ')
    return (
      <SettingsFold label={`${COPY.foldedTitle} · ${summary}`} lazy>
        {rows}
      </SettingsFold>
    )
  }
  return rows
}

/** The last lines of a service's output, read when opened. */
function ServiceLogs({ pluginId, serviceId, revision }: { pluginId: string; serviceId: string; revision: number | string | undefined }) {
  const api = useApi()
  const [open, setOpen] = useState(false)
  const [lines, setLines] = useState<PluginServiceLogs['lines'] | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!open) return undefined
    let live = true
    api<PluginServiceLogs>(`${servicesPath(pluginId)}/${encodeURIComponent(serviceId)}/logs`).then(
      result => {
        if (live) setLines(result.lines)
      },
      cause => {
        if (live) setError(errorMessage(cause))
      },
    )
    return () => {
      live = false
    }
  }, [api, open, pluginId, serviceId, revision])
  return (
    <>
      <FoldHeader open={open} onOpenChange={setOpen}>
        {COPY.logs}
      </FoldHeader>
      <Collapse open={open}>
        {error ? (
          <InlineNotice tone="error">{error}</InlineNotice>
        ) : (
          <pre className="plugin-service-logs">{lines?.length ? lines.map(line => line.text).join('\n') : COPY.noLogs}</pre>
        )}
      </Collapse>
    </>
  )
}
