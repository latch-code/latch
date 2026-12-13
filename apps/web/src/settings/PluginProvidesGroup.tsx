import { useCallback, useEffect, useState } from 'react'
import type { PluginProvidedModel, PluginProvidesView } from '@latch-code/protocol'
import { InlineNotice, StatusPill } from '@latch-code/ui'
import { api, ApiError, errorMessage } from '../core/api.ts'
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
  },
)

/**
 * The model services and Harnesses a plugin offers, in its page under 设置 › 插件: whether each is wired and usable.
 * Read again whenever the Host says something changed.
 */
export function PluginProvidesGroup({ pluginId, revision }: { pluginId: string; revision: number | string | undefined }) {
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
    [pluginId],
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
          trailing={<StatusPill tone={model.state === 'running' ? 'neutral' : 'warn'}>{COPY.state[model.state]}</StatusPill>}
        />
      ))}
      {view.harnesses.map(harness => (
        <SettingsRow
          key={`harness:${harness.id}`}
          title={<VisibleText text={harness.name} />}
          description="Harness"
          trailing={
            <StatusPill tone={harness.agentId ? 'neutral' : 'warn'}>
              {harness.agentId ? COPY.installed : harness.found ? COPY.notWired : COPY.notInstalled}
            </StatusPill>
          }
        />
      ))}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </SettingsGroup>
  )
}
