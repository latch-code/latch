import { useCallback, useEffect, useState } from 'react'
import type { PluginProvidedModel, PluginProvidesView } from '@latch-code/protocol'
import { Button, InlineNotice, StatusPill } from '@latch-code/ui'
import { ApiError, errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { SettingsGroup, SettingsRow } from './common.tsx'
import { providerKindLabels } from './providerKind.ts'

const COPY = defineCopy(
  {
    title: '提供',
    models: (count: number) => `${count} 个模型`,
    state: {
      running: '可用',
      stopped: '未运行',
      'key-missing': '需要 Key',
      moved: '地址变了',
      unwired: '未接',
    } satisfies Record<PluginProvidedModel['state'], string>,
    installed: '已接好',
    notInstalled: '未安装',
    notWired: '未接',
    openProvider: '查看模型服务',
    openHarness: '查看 Harness',
  },
  {
    title: 'Provides',
    models: (count: number) => `${count} model${count === 1 ? '' : 's'}`,
    state: {
      running: 'Ready',
      stopped: 'Not running',
      'key-missing': 'Needs key',
      moved: 'Address changed',
      unwired: 'Not wired',
    },
    installed: 'Wired',
    notInstalled: 'Not installed',
    notWired: 'Not wired',
    openProvider: 'Open model service',
    openHarness: 'Open Harness',
  },
)

/**
 * The model services and Harnesses a plugin offers, in its detail page: whether each is wired and usable,
 * with direct navigation links to the corresponding 模型服务 or Harness settings when available.
 */
export function PluginProvidesGroup({
  pluginId,
  revision,
  onOpenProvider,
  onOpenHarness,
}: {
  pluginId: string
  revision: number | string | undefined
  onOpenProvider?: ((providerId: string) => void) | undefined
  onOpenHarness?: ((agentId: string) => void) | undefined
}) {
  const api = useApi()
  useLocale()
  const [view, setView] = useState<PluginProvidesView | null>(null)
  const [error, setError] = useState('')
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await api<PluginProvidesView>(`plugins/${encodeURIComponent(pluginId)}/provides`, signal ? { signal } : undefined)
        if (signal?.aborted) return
        setView(next)
        setError('')
      } catch (cause) {
        if (signal?.aborted) return
        if (cause instanceof ApiError && cause.status === 404) setView({ models: [], harnesses: [] })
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

  if (!view || (!view.models.length && !view.harnesses.length)) return error ? <InlineNotice tone="error">{error}</InlineNotice> : null
  return (
    <SettingsGroup title={COPY.title}>
      {view.models.map(model => (
        <SettingsRow
          key={`model:${model.id}`}
          title={<VisibleText text={model.name} />}
          description={[providerKindLabels[model.kind], ...(model.providerId ? [COPY.models(model.models)] : [])].join(' · ')}
          trailing={
            <div className="plugin-provides-trailing">
              <StatusPill tone={model.state === 'running' ? 'neutral' : 'warn'}>{COPY.state[model.state]}</StatusPill>
              {model.providerId && onOpenProvider && (
                <Button variant="ghost" size="xs" onClick={() => onOpenProvider(model.providerId!)}>
                  {COPY.openProvider}
                </Button>
              )}
            </div>
          }
        />
      ))}
      {view.harnesses.map(harness => (
        <SettingsRow
          key={`harness:${harness.id}`}
          title={<VisibleText text={harness.name} />}
          description="Harness"
          trailing={
            <div className="plugin-provides-trailing">
              <StatusPill tone={harness.agentId ? 'neutral' : 'warn'}>
                {harness.agentId ? COPY.installed : harness.found ? COPY.notWired : COPY.notInstalled}
              </StatusPill>
              {harness.agentId && onOpenHarness && (
                <Button variant="ghost" size="xs" onClick={() => onOpenHarness(harness.agentId!)}>
                  {COPY.openHarness}
                </Button>
              )}
            </div>
          }
        />
      ))}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </SettingsGroup>
  )
}
