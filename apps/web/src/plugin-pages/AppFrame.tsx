import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  APP_MODULE_BYTES,
  APP_PROTOCOL,
  APP_SDK_VERSION,
  isAppFrameMessage,
  type AppFrameInit,
  type AppHostInfo,
  type AppMigrationLease,
  type AppPreviewTask,
  type AppSnapshot,
  type AppSummary,
  type PluginSettingField,
} from '@latch-code/protocol'
import { Dialog } from '@latch-code/ui'
import type { HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { computerName } from '../core/securityCopy.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { loginRuns } from '../panel/terminal/loginRuns.ts'
import { PluginSettingsGroup } from '../settings/PluginSettingsGroup.tsx'
import { pluginSettingsSaved } from '../settings/pluginSettingsChanges.ts'
import { onAppData } from '../core/appEvents.ts'
import { currentShell, shellFrameUrl } from '../core/shell.ts'
import { useShellAppearance } from '../hooks/useShellTheme.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { acceptFrameKey, appRef, storageDocument } from './model.ts'
import { appModuleCache } from './moduleCache.ts'
import { createParentBridge, type ParentBridge } from './parentBridge.ts'
import { createPreviewBridge } from './previewBridge.ts'

/** Whatever a page kept with `view.setState`, by page: only in this tab's memory, carried over to a reload or a new version. */
const views = new Map<string, unknown>()

const LOGIN_COPY = defineCopy(
  {
    title: (computer: string) => `在 ${computer} 上登录`,
    lark: '用运行 Latch 的账号连接这台电脑，在 SSH 终端运行以下命令，按提示完成飞书登录。',
    other: (id: string) => `用运行 Latch 的账号连接这台电脑，在 SSH 终端按插件说明登录 ${id}。`,
    refresh: '登录后回到插件设置，刷新状态。',
  },
  {
    title: (computer: string) => `Sign in on ${computer}`,
    lark: 'Connect over SSH as the account running Latch. Run this command in the remote terminal and follow the Lark sign-in prompts.',
    other: (id: string) =>
      `Connect over SSH as the account running Latch. Follow the plugin instructions to sign in to ${id} in the remote terminal.`,
    refresh: 'After signing in, return to plugin settings and refresh the status.',
  },
)

/** The frame stops waiting after this long without `ready` and a drawn page. */
const FRAME_TIMEOUT_MS = 15_000

/** No feature of the browser reaches the frame: no fullscreen, clipboard, camera, location or anything else. */
export const FRAME_ALLOW =
  "fullscreen 'none'; camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'; payment 'none'; usb 'none'; serial 'none'; hid 'none'; bluetooth 'none'; midi 'none'; screen-wake-lock 'none'; web-share 'none'; autoplay 'none'; publickey-credentials-get 'none'; publickey-credentials-create 'none'"

export type FrameOutcome =
  | { kind: 'ready' }
  | { kind: 'failed'; source: 'handshake' | 'runtime'; message: string }
  | { kind: 'migrated'; documents: Array<{ scope: string; key: string; value: unknown }> }
  | { kind: 'migrate-failed'; message: string }

/** The frame's address: the fixed runtime, with the nonce it must say back in its `ready`. */
export function frameSource(api: HostApi, nonce: string, desktop = currentShell() !== null): string {
  return desktop ? `${shellFrameUrl('app', 'runtime.html', api)}#nonce=${nonce}` : `/link/app-frame/runtime.html#nonce=${nonce}`
}

/** Only the frame this shell made, from an opaque origin, with its nonce, says `ready` once. */
export function isFrameReady(event: Pick<MessageEvent, 'source' | 'origin' | 'data'>, frame: unknown, nonce: string): boolean {
  if (event.source === null || event.source !== frame || event.origin !== 'null') return false
  const value = event.data as Record<string, unknown> | null
  return (
    typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value).length === 3
    && value.type === 'ready'
    && value.protocol === APP_PROTOCOL
    && value.nonce === nonce
  )
}

export function reportDiagnostic(api: HostApi, page: AppSummary, source: 'runtime' | 'handshake' | 'bridge', message: string): void {
  void api(`apps/${encodeURIComponent(page.pluginId)}/diagnostics`, {
    method: 'POST',
    body: { via: { app: appRef(page), revision: page.revision }, source, message: message.slice(0, 2000) },
  }).catch(() => {})
}

interface FrameProps {
  page: AppSummary & { bundleHash: string }
  snapshot: AppSnapshot
  online: boolean
  info: AppHostInfo
  /** A security surface, dialog or toast of the shell is open: the frame takes no input. */
  covered: boolean
  /** Runs the page's `migrate` with these documents instead of drawing it. */
  migration?: AppMigrationLease
  onOutcome: (outcome: FrameOutcome) => void
  onOpenSession: (sessionId: string) => void
  /** A Cmd/Ctrl key pressed in the frame, for the shell's own shortcuts. */
  onShortcut: (init: KeyboardEventInit) => void
  /** Esc pressed in the frame. */
  onEscape: () => void
  /** The page's own height, as it reports it; only a settings page sizes its frame to it. */
  onHeight?: (px: number) => void
  /**
   * A draft's preview: the bundle from `moduleUrl` (the build route), a bridge that never calls the Host, and no
   * diagnostics sent anywhere.
   */
  preview?: {
    moduleUrl: string
    tasks?: readonly AppPreviewTask[]
    settings?: readonly PluginSettingField[]
    onPreviewOnly: (reason?: 'session' | 'plugin') => void
  }
  /** The plugin can use local-only settings on the target computer. */
  local?: boolean
  /** Only an applied settings page inside the SSH management UI uses the privileged bridge. */
  sshSettings?: boolean
  /** The Host offers this device Latch terminals: a login runs in one. */
  terminals?: boolean
  /** Set when the frame fills the workbench panel (`AppsPage`), so its surfaces match the workbench canvas. */
  workbench?: boolean
}

/**
 * One page in its opaque frame: the fixed runtime (`sandbox="allow-scripts"`, no `allow-same-origin`, the CSP from the
 * Host or the desktop app), a nonce and one MessageChannel. The parent fetches the page's module with its own
 * credentials and hands the bytes over; the frame never makes an authenticated request. Unmounting closes the port, the
 * subscriptions and the bridge.
 */
export const AppFrame = memo(function AppFrame({
  page,
  snapshot,
  online,
  info,
  covered,
  migration,
  onOutcome,
  onOpenSession,
  onShortcut,
  onEscape,
  onHeight,
  preview,
  local = false,
  sshSettings = false,
  terminals = false,
  workbench = false,
}: FrameProps) {
  const api = useApi()
  const frame = useRef<HTMLIFrameElement>(null)
  const bridge = useRef<ParentBridge | null>(null)
  const portRef = useRef<MessagePort | null>(null)
  const placement = page.placement === 'settings' || page.placement === 'panel' ? page.placement : 'app'
  const appearance = useShellAppearance(workbench, placement)
  /** The option a page asked Latch's own editor for; answered once the editor closes. */
  const [editing, setEditing] = useState<{ key: string; done: (saved: boolean) => void } | null>(null)
  const [login, setLogin] = useState<{ kind: 'harness' | 'service'; id: string } | null>(null)
  const editor = useRef<{ key: string; done: (saved: boolean) => void } | null>(null)
  const latest = useRef({
    snapshot,
    online,
    info,
    appearance,
    onOutcome,
    onOpenSession,
    onShortcut,
    onEscape,
    onHeight,
    migration,
    covered,
    preview,
    local,
    sshSettings,
    terminals,
  })
  latest.current = {
    snapshot,
    online,
    info,
    appearance,
    onOutcome,
    onOpenSession,
    onShortcut,
    onEscape,
    onHeight,
    migration,
    covered,
    preview,
    local,
    sshSettings,
    terminals,
  }
  const [start, setStart] = useState(0)
  /** Closes a frame that has drawn nothing yet. */
  const undrawn = useRef<() => void>(undefined)
  const nonce = useMemo(() => crypto.randomUUID().replaceAll('-', ''), [api, page.revision, page.bundleHash, migration, start])
  // A preview keeps its view state apart from the applied page's.
  const key = api.scope + (preview ? 'preview:' : '') + appRef(page)

  // The page's own state lives in its frame alone, so it goes on while its computer is off stage.
  useLasting(() => {
    let disposed = false
    let initialized = false
    let rendered = false
    let loads = 0
    const channel = new MessageChannel()
    const element = frame.current
    const previewing = latest.current.preview
    const fetchModule = () =>
      api<ArrayBuffer>(
        previewing?.moduleUrl ?? `app-modules/${encodeURIComponent(page.pluginId)}/${encodeURIComponent(page.appId)}/${page.bundleHash}.js`,
        { response: 'bytes', timeoutMs: 30_000 },
      )
    const module = previewing ? fetchModule() : appModuleCache.load(`${api.scope}${appRef(page)}:${page.bundleHash}`, fetchModule)
    module.catch(() => {})
    const drawn = () => {
      clearTimeout(timer)
      undrawn.current = undefined
    }
    const close = () => {
      disposed = true
      drawn()
      window.removeEventListener('message', receive)
      element?.removeEventListener('load', load)
      channel.port1.onmessage = null
      channel.port1.close()
      channel.port2.close()
      portRef.current = null
      bridge.current?.dispose()
      bridge.current = null
    }
    const finish = (outcome: FrameOutcome) => {
      if (disposed) return
      close()
      if (outcome.kind === 'failed' && latest.current.online && !previewing) reportDiagnostic(api, page, outcome.source, outcome.message)
      latest.current.onOutcome(outcome)
    }
    const timer = setTimeout(() => {
      finish({ kind: 'failed', source: 'handshake', message: initialized ? '页面 15 秒内没有显示' : '页面框 15 秒内没有就绪' })
    }, FRAME_TIMEOUT_MS)
    // One that only moves the page's data draws nothing at any time.
    if (!latest.current.migration) undrawn.current = close
    // The frame may load once; a second load means it navigated away from the runtime.
    const load = () => {
      if (++loads > 1) finish({ kind: 'failed', source: 'runtime', message: '页面框离开了运行环境' })
    }
    const receive = (event: MessageEvent<unknown>) => {
      if (disposed || initialized || !isFrameReady(event, element?.contentWindow, nonce)) return
      initialized = true
      void module.then(
        bytes => {
          if (disposed) return
          if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > APP_MODULE_BYTES) {
            finish({ kind: 'failed', source: 'handshake', message: '页面代码超过 2 MiB' })
            return
          }
          start(bytes)
        },
        () => {
          finish({ kind: 'failed', source: 'handshake', message: '页面代码取不到' })
        },
      )
    }
    const start = (bytes: ArrayBuffer) => {
      const lease = previewing ? undefined : latest.current.migration
      bridge.current = previewing
        ? createPreviewBridge({
            page,
            ...(previewing.tasks ? { tasks: previewing.tasks } : {}),
            ...(previewing.settings ? { settings: previewing.settings } : {}),
            info: () => latest.current.info,
            send: message => {
              if (!disposed) channel.port1.postMessage(message)
            },
            setView: state => {
              views.set(key, state)
            },
            onPreviewOnly: () => {
              latest.current.preview?.onPreviewOnly()
            },
          })
        : createParentBridge({
            page,
            snapshot: () => latest.current.snapshot,
            online: () => latest.current.online,
            info: () => latest.current.info,
            api,
            send: message => {
              if (!disposed) channel.port1.postMessage(message)
            },
            openSession: id => {
              latest.current.onOpenSession(id)
            },
            setView: state => {
              views.set(key, state)
            },
            covered: () => latest.current.covered,
            activated: () => navigator.userActivation?.isActive === true,
            local: () => latest.current.local,
            sshSettings: () => latest.current.sshSettings,
            editSetting: key =>
              new Promise(resolve => {
                editor.current?.done(false)
                const entry = { key, done: (saved: boolean) => resolve({ saved }) }
                editor.current = entry
                setEditing(entry)
              }),
            settingsSaved: () => {
              pluginSettingsSaved(api, page.pluginId)
            },
            openLink: url => {
              window.open(url, '_blank', 'noopener,noreferrer')
            },
            sshLogin: setLogin,
            login: async (key, open) => {
              if (latest.current.terminals) await loginRuns.start(api, { harnessId: key, open })
              else await open()
            },
          })
      channel.port1.onmessage = event => {
        if (disposed) return
        const message: unknown = event.data
        if (!isAppFrameMessage(message)) {
          finish({ kind: 'failed', source: 'runtime', message: '页面发来无法识别的消息' })
          return
        }
        switch (message.t) {
          case 'call':
            if (!lease) bridge.current?.call(message)
            return
          case 'key':
            if (
              !acceptFrameKey({
                key: message.key,
                covered: latest.current.covered,
                migrating: lease !== undefined,
                focused: document.hasFocus() && document.activeElement === element,
                activated: navigator.userActivation?.isActive === true,
              })
            )
              return
            // Cmd/Ctrl combinations go to the shell's shortcuts and Esc to the page's way back, as calls: never as events
            // dispatched in the shell, where an approval's own keys would hear them.
            if (message.key === 'Escape') latest.current.onEscape()
            else if (message.meta || message.ctrl)
              latest.current.onShortcut({
                key: message.key,
                code: message.code,
                metaKey: message.meta,
                ctrlKey: message.ctrl,
                shiftKey: message.shift,
                altKey: message.alt,
              })
            return
          case 'rendered':
            if (lease || rendered) return
            rendered = true
            drawn()
            latest.current.onOutcome({ kind: 'ready' })
            return
          case 'error':
            if (lease) finish({ kind: 'migrate-failed', message: message.message })
            else if (!rendered) finish({ kind: 'failed', source: 'runtime', message: message.message })
            else if (latest.current.online && !previewing) reportDiagnostic(api, page, 'runtime', message.message)
            return
          case 'height':
            if (!lease) latest.current.onHeight?.(message.px)
            return
          case 'migrated':
            if (lease) finish({ kind: 'migrated', documents: message.documents })
            return
          case 'migrate-failed':
            if (lease) finish({ kind: 'migrate-failed', message: message.message })
            return
        }
      }
      channel.port1.onmessageerror = () => {
        finish({ kind: 'failed', source: 'runtime', message: '页面消息无法读取' })
      }
      channel.port1.start()
      portRef.current = channel.port1
      const init: AppFrameInit = {
        type: 'init',
        protocol: APP_PROTOCOL,
        nonce,
        module: bytes,
        bundleHash: page.bundleHash,
        title: page.title,
        info: latest.current.info,
        appearance: latest.current.appearance,
        view: views.get(key) ?? null,
        ...(lease ? { migrate: { from: lease.fromVersion, to: lease.toVersion, documents: lease.documents.map(storageDocument) } } : {}),
      }
      element?.contentWindow?.postMessage(init, '*', [channel.port2, bytes])
    }
    // Listening comes before loading: a frame says it is ready once.
    element?.addEventListener('load', load)
    window.addEventListener('message', receive)
    if (element) element.src = frameSource(api, nonce)
    return close
  }, [nonce])
  // Off stage a frame has no room to draw in: one that has drawn nothing yet starts over when it is back.
  useEffect(
    () => () => {
      if (!undrawn.current) return
      undrawn.current()
      setStart(count => count + 1)
    },
    [],
  )

  useEffect(() => {
    bridge.current?.update()
  }, [snapshot, online])
  useLasting(
    () =>
      onAppData(api, change => {
        bridge.current?.dataChanged(change)
      }),
    [api],
  )
  const harnessesKey = info.harnesses.map(harness => `${harness.id}\0${harness.name}`).join('\n')
  useEffect(() => {
    bridge.current?.hostChanged()
  }, [info.theme, info.offline, info.canRun, info.local, harnessesKey, info.preview])
  useEffect(() => {
    portRef.current?.postMessage({ t: 'event', name: 'appearance', appearance })
  }, [appearance.palette, appearance.accent, appearance.density, appearance.motion, appearance.workbench, appearance.placement])

  // A frame that goes away answers an editor still open: nothing was saved for it.
  useLasting(
    () => () => {
      editor.current?.done(false)
      editor.current = null
    },
    [],
  )
  const closeEditor = (saved: boolean) => {
    editor.current?.done(saved)
    editor.current = null
    setEditing(null)
  }

  return (
    <>
      <iframe
        key={nonce}
        ref={frame}
        className="app-frame"
        title={page.title}
        sandbox="allow-scripts"
        allow={FRAME_ALLOW}
        referrerPolicy="no-referrer"
        inert={covered || undefined}
        hidden={migration !== undefined || undefined}
      />
      {editing && (
        <Dialog open size="lg" title={<VisibleText text={page.pluginName} />} onClose={() => closeEditor(false)}>
          <PluginSettingsGroup
            pluginId={page.pluginId}
            local={local}
            {...(!local ? { fromPage: page } : {})}
            disabled={false}
            only={editing.key}
            onSaved={() => closeEditor(true)}
          />
        </Dialog>
      )}
      {sshSettings && login && (
        <Dialog open secure title={LOGIN_COPY.title(computerName(snapshot.hostName))} onClose={() => setLogin(null)}>
          {page.pluginId === 'lark' && login.kind === 'service' && login.id === 'bridge' ? (
            <>
              <p>{LOGIN_COPY.lark}</p>
              <code>lark-cli auth login</code>
            </>
          ) : (
            <p>{LOGIN_COPY.other(login.id)}</p>
          )}
          <p>{LOGIN_COPY.refresh}</p>
        </Dialog>
      )}
    </>
  )
})

/**
 * The host facts a page may read: the SDK, the theme, whether this shell is offline, whether this device may run, the
 * Harnesses it sees (ID and name, nothing else), whether it is this computer and whether this is a draft's preview.
 */
export function hostInfo(
  theme: 'light' | 'dark',
  online: boolean,
  canRun: boolean,
  options: { harnesses?: ReadonlyArray<{ id: string; name: string }>; local?: boolean; preview?: boolean } = {},
): AppHostInfo {
  const harnesses = (options.harnesses ?? []).slice(0, 64).map(harness => ({ id: String(harness.id), name: String(harness.name) }))
  return {
    sdk: APP_SDK_VERSION,
    appProtocol: APP_PROTOCOL,
    theme,
    offline: !online,
    canRun,
    harnesses,
    // A preview never reaches the Host, so nothing in it acts on this computer.
    local: options.local === true && !options.preview,
    ...(options.preview ? { preview: true as const } : {}),
  }
}
