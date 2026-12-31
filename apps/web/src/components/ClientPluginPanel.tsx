import * as React from 'react'
import { Component, useEffect, useInsertionEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  BarChart,
  Button,
  Checkbox,
  IconButton,
  InlineNotice,
  LineChart,
  Loading,
  Meter,
  ShareBar,
  StatusPill,
  TextAreaField,
  TextField,
} from '@latch-code/ui'
import type { ContextPanelProps, FileOpenTarget, SessionPanelProps, TaskDetail, TaskSummary, UiPanelInfo } from '@latch-code/protocol'
import { MessageError, type HostApi } from '../core/api.ts'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useMounted } from '../hooks/useMounted.ts'
import { useSessionContext } from '../panel/sessionContext.ts'

const COPY = defineCopy(
  {
    reload: '重新加载',
    crashed: '这个插件的界面无法显示。其他会话仍可使用。',
    retry: '重试',
    loadFailed: '无法加载这个插件的界面，请同步后重试。',
    loading: '正在加载插件界面…',
    loadingContext: '正在读取会话上下文…',
    otherComputer: '这个插件的界面只在那台电脑自己的窗口里显示。',
  },
  {
    reload: 'Reload',
    crashed: 'This plugin’s view could not be shown. Other sessions are available.',
    retry: 'Retry',
    loadFailed: 'Could not load this plugin’s view. Sync and try again.',
    loading: 'Loading plugin view…',
    loadingContext: 'Loading session context…',
    otherComputer: 'This plugin’s view is shown only in that computer’s own window.',
  },
)

const ui = { Button, Checkbox, TextField, TextAreaField, InlineNotice, StatusPill, Loading }
const contextUi = { ...ui, IconButton, BarChart, LineChart, ShareBar, Meter }
// The author types that @latch-code/plugin-sdk ships: rendering through them checks that the real React instance and controls
// still fit what authors were promised.
type ContextProps = ContextPanelProps
type Panel = (props: SessionPanelProps | ContextProps) => ReactNode
// Browsers retain failed ESM entries too. Keep the retry generation across component unmounts.
const failedModules = new Map<string, number>()
const loadedModules = new Map<string, Panel>()
registerAuthorityCleanup(() => {
  loadedModules.clear()
})

const MODULE_HASH = /^[a-f0-9]{64}$/u

/**
 * Where a panel's module is read from, or undefined when it must not be loaded. A module runs as this page, with its
 * React, its storage and its bridges to this computer, so only the Host that serves the page may supply one: another
 * computer's catalog is data, and what it names is never imported here. The hash is the Host's content address and is
 * the whole file name, so nothing else can stand in the path.
 */
export function panelModuleUrl(api: HostApi, panel: Pick<UiPanelInfo, 'id' | 'moduleHash'>): string | undefined {
  if (!api.own || typeof panel.moduleHash !== 'string' || !MODULE_HASH.test(panel.moduleHash)) return undefined
  return api.url(`ui-modules/${encodeURIComponent(panel.id)}/${panel.moduleHash}.mjs`)
}

class PanelBoundary extends Component<{ children: ReactNode; retry: () => void }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  render() {
    return this.state.failed ? (
      <InlineNotice
        tone="error"
        action={
          <Button size="xs" onClick={this.props.retry}>
            {COPY.reload}
          </Button>
        }>
        {COPY.crashed}
      </InlineNotice>
    ) : (
      this.props.children
    )
  }
}

function ContextPluginView({
  View,
  detail,
  official,
  canReadFiles,
  onRevealTurn,
  onRevealTool,
  onRevealFile,
}: {
  View: (props: ContextProps) => ReactNode
  detail: TaskDetail
  official?: boolean | undefined
  canReadFiles?: boolean | undefined
  onRevealTurn: ((messageId: string) => void) | undefined
  onRevealTool: ((messageId: string) => void) | undefined
  onRevealFile: ((target: FileOpenTarget) => void) | undefined
}) {
  const locale = useLocale()
  const { context, revealTurn, revealTool, revealFile } = useSessionContext(detail, onRevealTurn, onRevealTool, {
    ...(official !== undefined ? { official } : {}),
    ...(canReadFiles !== undefined ? { canReadFiles } : {}),
    onRevealFile,
  })
  return useMemo(
    () => (
      <View
        context={context}
        revealTurn={revealTurn}
        revealTool={revealTool}
        revealFile={revealFile}
        react={React}
        ui={contextUi}
        locale={locale}
      />
    ),
    [View, context, revealTurn, revealTool, revealFile, locale],
  )
}

/** Trusted ESM modules use the page's React instance and the existing conversation controls. */
export function ClientPluginPanel({
  panel,
  summary,
  canCompose,
  onCompose,
  detail,
  official,
  canReadFiles,
  onRevealTurn,
  onRevealTool,
  onRevealFile,
}: {
  panel: UiPanelInfo
  summary: TaskSummary
  canCompose: boolean
  onCompose: (text: string) => void
  detail?: TaskDetail | undefined
  official?: boolean | undefined
  canReadFiles?: boolean | undefined
  onRevealTurn?: ((messageId: string) => void) | undefined
  onRevealTool?: ((messageId: string) => void) | undefined
  onRevealFile?: ((target: FileOpenTarget) => void) | undefined
}) {
  const api = useApi()
  const [retry, setRetry] = useState(0)
  const key = JSON.stringify([panel.id, panel.moduleHash, retry])
  const baseUrl = panelModuleUrl(api, panel)
  const initialUrl = baseUrl ? `${baseUrl}${(failedModules.get(baseUrl) ?? 0) ? `?reload=${failedModules.get(baseUrl)}` : ''}` : undefined
  const cachedPanel = initialUrl ? loadedModules.get(initialUrl) : undefined
  const [loaded, setLoaded] = useState<{ key: string; component?: Panel; failed?: boolean } | null>(() =>
    cachedPanel ? { key, component: cachedPanel } : null,
  )
  const mounted = useMounted()
  const lifetime = useRef<AbortController | null>(null)
  // An insertion effect: a module held from an earlier visit is drawn in the commit that mounts this component, and its
  // first effect, which may read, runs before any other effect here. It is undone only when the component is gone.
  useInsertionEffect(() => {
    const own = new AbortController()
    lifetime.current = own
    return () => own.abort()
  }, [])
  useEffect(() => {
    let current = true
    const base = panelModuleUrl(api, panel)
    if (!base) {
      setLoaded({ key, failed: true })
      return undefined
    }
    const attempt = failedModules.get(base) ?? 0
    const url = `${base}${attempt ? `?reload=${attempt}` : ''}`
    const hit = loadedModules.get(url)
    if (hit) {
      setLoaded(prev => (prev?.key === key && prev.component === hit ? prev : { key, component: hit }))
      return undefined
    }
    void import(/* @vite-ignore */ url)
      .then((module: { default?: unknown }) => {
        if (typeof module.default !== 'function') throw new Error('Missing component')
        const component = module.default as Panel
        if (loadedModules.size >= 32) {
          const oldest = loadedModules.keys().next().value
          if (oldest !== undefined) loadedModules.delete(oldest)
        }
        loadedModules.set(url, component)
        if (current) setLoaded({ key, component })
      })
      .catch(() => {
        if ((failedModules.get(base) ?? 0) === attempt) failedModules.set(base, attempt + 1)
        if (current) setLoaded({ key, failed: true })
      })
    return () => {
      current = false
    }
  }, [key, panel.id, panel.moduleHash, api])
  const reload = () => setRetry(value => value + 1)
  const current = loaded?.key === key ? loaded : cachedPanel ? { key, component: cachedPanel } : null
  if (!api.own) return <InlineNotice>{COPY.otherComputer}</InlineNotice>
  if (current?.failed)
    return (
      <InlineNotice
        tone="error"
        action={
          <Button size="xs" onClick={reload}>
            {COPY.retry}
          </Button>
        }>
        {COPY.loadFailed}
      </InlineNotice>
    )
  const View = current?.component
  if (!View) return <Loading label={COPY.loading} />
  if (panel.context)
    return (
      <PanelBoundary key={retry} retry={reload}>
        {detail?.summary.id === summary.id ? (
          <ContextPluginView
            View={View}
            detail={detail}
            official={official}
            canReadFiles={canReadFiles}
            onRevealTurn={onRevealTurn}
            onRevealTool={onRevealTool}
            onRevealFile={onRevealFile}
          />
        ) : (
          <Loading label={COPY.loadingContext} />
        )}
      </PanelBoundary>
    )
  return (
    <PanelBoundary key={retry} retry={reload}>
      <View
        session={structuredClone(summary)}
        react={React}
        ui={ui}
        canCompose={canCompose}
        compose={text => {
          if (mounted.current && canCompose && typeof text === 'string' && text.trim() && text.length <= 16_000) onCompose(text)
        }}
        readData={(id, signal?: AbortSignal) => {
          if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(id) || !lifetime.current || !mounted.current)
            return Promise.reject(new MessageError('面板已关闭。'))
          return api(`tasks/${encodeURIComponent(summary.id)}/ui-panels/${encodeURIComponent(`${panel.pluginId}:${id}`)}`, {
            signal: signal ? AbortSignal.any([signal, lifetime.current.signal]) : lifetime.current.signal,
          })
        }}
      />
    </PanelBoundary>
  )
}
