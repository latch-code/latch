import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { canDelegate } from '../agents/model.ts'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { Radio, Blocks, Cable, Database, Palette } from 'lucide-react'
import type { AppSnapshot, PluginPackageBundle } from '@latch-code/protocol'
import { useViewport } from '../breakpoints.ts'
import { defineCopy } from '../core/i18n.ts'
import { hostApi, pageApi, type HostApi } from '../core/api.ts'
import { HostScope } from '../core/hostScope.tsx'
import { DetachedPlace } from '../panel/terminal/fills.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { deviceAccess, type DeviceAccess } from '../core/permissions.ts'
import { computerName, SETTINGS_ADMIN_HIDDEN } from '../core/securityCopy.ts'
import { currentShell, shellRemoteControl } from '../core/shell.ts'
import { RemoteHarnessesSettings, RemoteProvidersSettings } from './RemoteControlSettings.tsx'
import { RemoteDoctorDialog, RemoteHostGateCard, SettingsHostBar } from './SettingsHostBar.tsx'
import { useBackLayer } from '../hooks/backStack.ts'
import { SettingsNavigationProvider, type SettingsNavigation } from './navigation.tsx'
import { OpenExtensions } from './extensionsLinkContext.ts'
import { searchSettings, SETTINGS_REVEAL_EVENT, type SettingsAnchor } from './search.ts'
import { deferredComponent } from '../components/DeferredContent.tsx'
import { registerAuthorityCleanup } from '../core/authorityRegistry.ts'
import { ProvidersSection } from './ProvidersSection.tsx'
import { ModelSettingsReads, settingsReadAudience } from './modelSettingsReads.ts'
import { SectionMemory } from './sectionMemory.ts'
import {
  Button,
  CloseGlyph,
  Icon,
  IconButton,
  InlineNotice,
  Kbd,
  motionAllowed,
  SearchField,
  type IconComponent,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  FolderGlyph,
  InfoGlyph,
  KeyboardGlyph,
  LaptopGlyph,
  LockGlyph,
  DevicesGlyph,
  PluginsGlyph,
  SettingsGlyph,
  HarnessGlyph,
  ModelGlyph,
} from '@latch-code/ui'
import { SETTINGS_GROUPS, settingsSectionsAt, type AgentPageTarget, type SettingsSection, type ShellRoute } from '../shell/routes.ts'
import {
  hiddenSectionsCaption,
  isHostScopedSection,
  sectionLabel,
  SETTINGS_SECTION_LABELS,
  SETTINGS_SECTION_META,
  settingsSections,
} from './sections.ts'

export { hiddenSectionsCaption, sectionLabel, settingsSections }
export type { SettingsSection }

/**
 * The computer a Host-scoped section edits. Everything under it reads and writes that computer and no other, for as
 * long as it is mounted: the caller keys it by computer, so a write whose result stayed unknown is never offered again
 * to a different one. Under another computer nothing reaches this Mac's own desktop: a command it shows is copied, not
 * typed into a terminal here.
 */
function SettingsTarget({ api, children }: { api: HostApi; children: ReactNode }) {
  if (api.own) return children
  return (
    <HostScope api={api}>
      <DetachedPlace.Provider value={undefined}>{children}</DetachedPlace.Provider>
    </HostScope>
  )
}

const SECTION_LABELS = SETTINGS_SECTION_LABELS

const COPY = defineCopy(
  {
    settings: '设置',
    generalLoading: '通用设置',
    pluginsLoading: '插件设置',
    projectsLoading: '项目设置',
    close: '关闭设置',
    search: '搜索设置',
    categories: '设置分类',
    back: '返回',
    backToMac: '切回这台 Mac',
    remoteSectionUnavailable: (name: string, section: string) => `${name} 暂不支持在此管理「${section}」，或当前设备缺少管理权限。`,
  },
  {
    settings: 'Settings',
    generalLoading: 'general settings',
    pluginsLoading: 'plugin settings',
    projectsLoading: 'project settings',
    close: 'Close settings',
    search: 'Search settings',
    categories: 'Settings categories',
    back: 'Back',
    backToMac: 'Switch to This Mac',
    remoteSectionUnavailable: (name: string, section: string) =>
      `“${section}” isn’t available to manage on ${name}, or this device doesn’t have admin permission there.`,
  },
)

const GROUP_LABELS = defineCopy(
  { preferences: '使用偏好', tools: '模型与工具', workspace: '项目与数据', connections: '设备与连接', product: '产品信息' },
  {
    preferences: 'Preferences',
    tools: 'Models & tools',
    workspace: 'Projects & data',
    connections: 'Devices & connections',
    product: 'Product',
  },
)

const NO_MATCH = defineCopy({ text: (query: string) => `没有找到「${query}」` }, { text: (query: string) => `No results for “${query}”` })

const AboutSettings = deferredComponent(
  async () => ({ default: (await import('./AboutSettings.tsx')).AboutSettings }),
  () => SECTION_LABELS.about,
)
const AgentsSettings = deferredComponent(
  async () => ({ default: (await import('./AgentsSettings.tsx')).AgentsSettings }),
  () => COPY.settings,
)
const TeamPresetsSettings = deferredComponent(
  async () => ({ default: (await import('./TeamPresetsSettings.tsx')).TeamPresetsSettings }),
  () => SECTION_LABELS.teams,
)
const PhoneDevicesPage = deferredComponent(
  async () => ({ default: (await import('./devices/PhoneDevicesPage.tsx')).PhoneDevicesPage }),
  () => SECTION_LABELS.devices,
)
const ComputersSettings = deferredComponent(
  async () => ({ default: (await import('./ComputersSettings.tsx')).ComputersSettings }),
  () => SECTION_LABELS.computers,
)
const GeneralSettings = deferredComponent(
  async () => ({ default: (await import('./GeneralSettings.tsx')).GeneralSettings }),
  () => COPY.generalLoading,
)
const AppearanceSettings = deferredComponent(
  async () => ({ default: (await import('./GeneralSettings.tsx')).AppearanceSettings }),
  () => SECTION_LABELS.appearance,
)
const PluginsSettings = deferredComponent(
  async () => ({ default: (await import('./PluginsSettings.tsx')).PluginsSettings }),
  () => COPY.pluginsLoading,
)
const ExtensionsSettings = deferredComponent(
  async () => ({ default: (await import('./ExtensionsSettings.tsx')).ExtensionsSettings }),
  () => SECTION_LABELS.extensions,
)
const McpSettings = deferredComponent(
  async () => ({ default: (await import('./McpSettings.tsx')).McpSettings }),
  () => SECTION_LABELS.mcp,
)
const RelaySettings = deferredComponent(
  async () => ({ default: (await import('./RelaySettings.tsx')).RelaySettings }),
  () => SECTION_LABELS.relays,
)
const DataSettings = deferredComponent(
  async () => ({ default: (await import('./DataSettings.tsx')).DataSettings }),
  () => SECTION_LABELS.data,
)
const ShortcutsSettings = deferredComponent(
  async () => ({ default: (await import('./ShortcutsSettings.tsx')).ShortcutsSettings }),
  () => SECTION_LABELS.shortcuts,
)
const WorkspacesSettings = deferredComponent(
  async () => ({ default: (await import('./WorkspacesSettings.tsx')).WorkspacesSettings }),
  () => COPY.projectsLoading,
)

/** Each section's own code: fetched once 设置 has painted, so opening a section never waits on a download. */
const SECTION_CODE: Partial<Record<SettingsSection, { preload: () => void }>> = {
  about: AboutSettings,
  engines: AgentsSettings,
  teams: TeamPresetsSettings,
  devices: PhoneDevicesPage,
  computers: ComputersSettings,
  general: GeneralSettings,
  appearance: AppearanceSettings,
  plugins: PluginsSettings,
  extensions: ExtensionsSettings,
  mcp: McpSettings,
  relays: RelaySettings,
  data: DataSettings,
  shortcuts: ShortcutsSettings,
  workspaces: WorkspacesSettings,
}

/** The section 设置 opens on, fetched as soon as the page's own code is in, so the two are drawn together. */
export const preloadFirstSection = (): void => GeneralSettings.preload()

export function preloadSection(section?: SettingsSection): void {
  const target = section ?? 'general'
  SECTION_CODE[target]?.preload()
}

const readsByAudience = new Map<string, ModelSettingsReads>()
const memoryByAudience = new Map<string, SectionMemory>()
registerAuthorityCleanup(() => {
  readsByAudience.clear()
  memoryByAudience.clear()
})

function sharedModelReads(audience: string): ModelSettingsReads {
  let entry = readsByAudience.get(audience)
  if (!entry) {
    if (readsByAudience.size >= 8) {
      const oldest = readsByAudience.keys().next().value
      if (oldest !== undefined) readsByAudience.delete(oldest)
    }
    entry = new ModelSettingsReads(audience)
    readsByAudience.set(audience, entry)
  }
  return entry
}

function sharedSectionMemory(audience: string): SectionMemory {
  let entry = memoryByAudience.get(audience)
  if (!entry) {
    if (memoryByAudience.size >= 8) {
      const oldest = memoryByAudience.keys().next().value
      if (oldest !== undefined) memoryByAudience.delete(oldest)
    }
    entry = new SectionMemory(audience)
    memoryByAudience.set(audience, entry)
  }
  return entry
}

/** The sections a search names: by their label, a group of theirs or the other words on their rows, case aside. */
export function searchSections<T extends { id: SettingsSection; label: string }>(list: readonly T[], query: string): T[] {
  return searchSettings(list, query).map(hit => hit.section)
}

const SECTION_ICONS: Record<SettingsSection, IconComponent> = {
  general: SettingsGlyph,
  appearance: Palette,
  providers: ModelGlyph,
  engines: HarnessGlyph,
  teams: AgentsGlyph,
  mcp: Cable,
  extensions: Blocks,
  workspaces: FolderGlyph,
  plugins: PluginsGlyph,
  devices: DevicesGlyph,
  relays: Radio,
  data: Database,
  computers: LaptopGlyph,
  shortcuts: KeyboardGlyph,
  about: InfoGlyph,
}

const sections = SETTINGS_SECTION_META.map(meta => ({ ...meta, icon: SECTION_ICONS[meta.id] }))

/** A remembered section may disappear while its module loads; hidden permissions must unmount its body immediately. */
export function settingsPanel(
  ids: readonly SettingsSection[],
  chosen: SettingsSection | null,
  phone: boolean,
  shown: SettingsSection | null,
): {
  active: SettingsSection | null
  panel: SettingsSection | null
} {
  const active = chosen && ids.includes(chosen) ? chosen : phone ? null : (ids[0] ?? null)
  const panel = active ?? (shown && ids.includes(shown) ? shown : null)
  return { active, panel }
}

/**
 * 设置: its sections where the sidebar stands, under the way back and the search, and the chosen one in the main area
 * under its name. 设备 is a section like the others; a device opens as a page inside it. The page covers the session's
 * columns without unmounting them, so the conversation keeps its state. On phones the section list is the root and a
 * section, and each page inside it, is pushed over the level before.
 */
export function SettingsPage({
  snapshot,
  access: given,
  section: chosen = null,
  targetHostId,
  addComputer,
  manageComputer,
  initialPluginId,
  initialProviderId,
  initialPluginBundle,
  onMarketplace,
  onAddPlugin,
  onCreatePlugin,
  creatorBlockedReason,
  initialAgent,
  onClose,
  onSection,
  onChanged,
  onOpenSession,
  onOpenApp,
}: {
  snapshot: AppSnapshot
  access?: DeviceAccess
  /** The chosen section; absent, a wide window shows the first and a phone shows the list. */
  section?: SettingsSection | null
  /** Target computer `hostId` for Host-scoped Settings sections in Mac's unified shell. */
  targetHostId?: string | undefined
  addComputer?: boolean | undefined
  manageComputer?: string | undefined
  initialPluginId?: string | undefined
  initialProviderId?: string | undefined
  initialPluginBundle?: PluginPackageBundle | undefined
  onMarketplace?: () => void
  onAddPlugin?: () => void
  onCreatePlugin?: (query?: string) => void
  creatorBlockedReason?: string | undefined
  initialAgent?: AgentPageTarget
  /** Closes the settings panel, returning to the underlying workbench. */
  onClose: () => void
  /** Opens a section. Without an argument, goes back to the section list. */
  onSection: (
    section?: SettingsSection,
    extra?: Pick<ShellRoute, 'providerId' | 'pluginId' | 'agent' | 'targetHostId' | 'manageComputer'>,
  ) => void
  /** Reads the Host's state again; settles once a snapshot read after the call is in. */
  onChanged: () => void | Promise<void>
  /** `hostId` names the computer the session is on when that is not this page's own. */
  onOpenSession?: (id: string, hostId?: string) => void
  /** Opens an applied plugin page (设置 › 插件's 新应用). */
  onOpenApp?: (target: { pluginId: string; appId: string }) => void
}) {
  const phone = useViewport() === 'phone'
  const registry = useHostRegistry()
  const localHostId = snapshot.host?.hostId
  const computers = registry?.computers ?? []
  const [selectedHostId, setSelectedHostId] = useState<string | undefined>(() => targetHostId ?? registry?.stageHostId ?? localHostId)
  useEffect(() => {
    if (targetHostId) setSelectedHostId(targetHostId)
  }, [targetHostId])
  const effectiveHostId =
    selectedHostId && (selectedHostId === localHostId || computers.some(item => item.hostId === selectedHostId))
      ? selectedHostId
      : localHostId
  const [doctorHostId, setDoctorHostId] = useState<string | null>(null)
  // Only 设置 › Harness waits for the snapshot: a confirmed program counts as settled once the catalog says so.
  const changed = () => {
    void onChanged()
  }
  // Settings is drawn by the page's own shell: `snapshot` and `access` are this page's Host's, whatever is on stage.
  const access = given ?? deviceAccess(snapshot, currentShell(), pageApi)
  const remoteControl = !access.admin ? shellRemoteControl(pageApi) : null
  const audience = settingsReadAudience(snapshot, access)
  const [reads, setReads] = useState(() => sharedModelReads(audience))
  if (reads.audience !== audience) setReads(sharedModelReads(audience))
  const [memory, setMemory] = useState(() => sharedSectionMemory(audience))
  if (memory.audience !== audience) setMemory(sharedSectionMemory(audience))
  const allowed = settingsSections(snapshot, access, remoteControl !== null)
  const ids = settingsSectionsAt(phone).filter(id => allowed.includes(id))
  const available = ids.flatMap(id =>
    sections.filter(section => section.id === id).map(section => ({ ...section, label: sectionLabel(id) })),
  )
  const [query, setQuery] = useState('')
  // A Harness's 扩展 page, opened from its 设置 › Harness page or from 设置 › MCP.
  const [extensionsHarness, setExtensionsHarness] = useState<string>()
  // Asked for once: leaving the section forgets it, so coming back shows the list.
  if (extensionsHarness !== undefined && chosen !== 'extensions') setExtensionsHarness(undefined)
  const openExtensions = useCallback(
    (harnessId?: string) => {
      setExtensionsHarness(harnessId)
      onSection('extensions')
    },
    [onSection],
  )
  const found = searchSettings(available, query)
  const listed = ids.join(' ')
  useEffect(() => {
    const warm = () => {
      for (const id of listed.split(' ')) SECTION_CODE[id as SettingsSection]?.preload()
    }
    if (typeof window.requestIdleCallback !== 'function') {
      const timer = window.setTimeout(warm, 200)
      return () => window.clearTimeout(timer)
    }
    const handle = window.requestIdleCallback(warm, { timeout: 1000 })
    return () => window.cancelIdleCallback(handle)
  }, [listed])
  // A group of one section keeps only the space before it: a heading over a single row says nothing the row does not.
  const groupStarts = new Map<SettingsSection, string | null>()
  if (!query.trim() && available.length > 6) {
    for (const key of Object.keys(SETTINGS_GROUPS) as Array<keyof typeof SETTINGS_GROUPS>) {
      const shownHere = SETTINGS_GROUPS[key].filter(id => ids.includes(id))
      if (shownHere[0]) groupStarts.set(shownHere[0], shownHere.length > 1 ? GROUP_LABELS[key] : null)
    }
  }
  const searchable = available.length > 1
  const search = useRef<HTMLDivElement>(null)
  const caption = hiddenSectionsCaption(snapshot, access)
  // On phones the last section stays laid out under the list, so going back slides it away instead of blanking it.
  const [shown, setShown] = useState<SettingsSection | null>(chosen ?? (phone ? null : (ids[0] ?? null)))
  const { active, panel } = settingsPanel(ids, chosen, phone, shown)
  const currentTab = found.some(hit => hit.section.id === (active ?? shown)) ? (active ?? shown) : found[0]?.section.id
  const chosenAllowed = chosen === null || ids.includes(chosen)
  const shownAllowed = shown === null || ids.includes(shown)
  useLayoutEffect(() => {
    if (!shownAllowed) setShown(null)
    if (!chosenAllowed) onSection()
    if (!chosenAllowed || !shownAllowed) {
      if (document.activeElement === document.body)
        (tabs.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]') ?? tabs.current?.querySelector('button'))?.focus({
          preventScroll: true,
        })
    }
  }, [chosenAllowed, shownAllowed, onSection])
  const tabs = useRef<HTMLDivElement>(null)
  const current = available.find(section => section.id === panel)
  const pushed = phone && active !== null

  // Host-scoped Settings sections can target any connected computer in-place via SettingsHostBar.
  const panelHostScoped = isHostScopedSection(panel)
  const isRemoteTarget = Boolean(panelHostScoped && registry && localHostId && effectiveHostId && effectiveHostId !== localHostId)
  const targetComputer = isRemoteTarget ? computers.find(item => item.hostId === effectiveHostId) : undefined
  const targetRemoteControl = isRemoteTarget && effectiveHostId ? (registry?.remoteControlFor(effectiveHostId) ?? null) : null
  const targetEntry = isRemoteTarget && effectiveHostId ? registry?.entries.get(effectiveHostId) : undefined
  const targetApi = isRemoteTarget && effectiveHostId ? (targetEntry?.api ?? hostApi(effectiveHostId)) : pageApi
  const targetSnapshot = isRemoteTarget ? (targetEntry?.snapshot ?? null) : snapshot
  // Never local: what only the computer's own desktop may do is not offered for another computer from here.
  const targetAccess = isRemoteTarget ? (targetSnapshot ? deviceAccess(targetSnapshot, null, targetApi) : null) : access
  const targetAudience = isRemoteTarget && targetSnapshot && targetAccess ? settingsReadAudience(targetSnapshot, targetAccess) : audience
  const [remoteReads, setRemoteReads] = useState(() => new ModelSettingsReads(targetAudience))
  if (remoteReads.audience !== targetAudience) setRemoteReads(new ModelSettingsReads(targetAudience))
  const activeReads = isRemoteTarget ? remoteReads : reads
  const refreshTarget = useCallback(async () => {
    if (isRemoteTarget) {
      await targetEntry?.harness.refresh()
      return
    }
    await onChanged()
  }, [isRemoteTarget, targetEntry?.harness, onChanged])
  const changedTarget = () => {
    void refreshTarget()
  }
  // The computer Settings shows stays connected while it is shown, on stage or not.
  const hold = registry?.hold
  useEffect(() => {
    if (!isRemoteTarget || !effectiveHostId || !hold) return undefined
    return hold(effectiveHostId)
  }, [isRemoteTarget, effectiveHostId, hold])
  const remoteAllowedSections =
    isRemoteTarget && targetSnapshot && targetAccess ? settingsSections(targetSnapshot, targetAccess, targetRemoteControl !== null) : null
  const activeRemoteControl = isRemoteTarget ? targetRemoteControl : remoteControl
  const remoteDirectControl = Boolean(
    isRemoteTarget && targetRemoteControl && targetComputer?.state === 'online' && (panel === 'providers' || panel === 'engines'),
  )
  const showRemoteGate = Boolean(
    isRemoteTarget && targetComputer && !remoteDirectControl && (targetComputer.state !== 'online' || !targetSnapshot || !targetAccess),
  )
  const remoteSectionDenied = Boolean(
    isRemoteTarget
    && targetComputer
    && !showRemoteGate
    && !remoteDirectControl
    && panel !== null
    && remoteAllowedSections !== null
    && !remoteAllowedSections.includes(panel),
  )
  const effectiveSnapshot = targetSnapshot ?? snapshot
  const effectiveAccess = targetAccess ?? access
  const panelHostKey = effectiveHostId ?? 'local'

  // Pages open inside the section (on a phone each over the level before), and the way back from the top one.
  const [layers, setLayers] = useState<HTMLElement | null>(null)
  const [depth, setDepthState] = useState(0)
  const levelBack = useRef<(() => void) | undefined>(undefined)
  const setDepth = useCallback((next: number, back: (() => void) | undefined) => {
    levelBack.current = back
    setDepthState(next)
  }, [])
  const navigation: SettingsNavigation = {
    phone,
    section: current?.label ?? '',
    layers,
    setDepth,
    memory,
  }
  const level = !phone ? undefined : depth > 0 && pushed ? 'page' : pushed ? 'section' : 'root'

  // A search hit on a group: once its section's body is in, the group scrolls into view and its card lights up once.
  const scroller = useRef<HTMLDivElement>(null)
  const [target, setTarget] = useState<{ section: SettingsSection; anchor: SettingsAnchor } | null>(null)
  const open = (id: SettingsSection, anchor?: SettingsAnchor) => {
    setShown(id)
    onSection(id)
    setTarget(anchor ? { section: id, anchor } : null)
  }
  useEffect(() => {
    const root = scroller.current
    if (!target || panel !== target.section || !root) return undefined
    let frame = 0
    const find = () => root.querySelector<HTMLElement>(`[data-settings-anchor="${target.anchor}"]`)
    const land = (element: HTMLElement) => {
      observer.disconnect()
      element.dispatchEvent(new CustomEvent(SETTINGS_REVEAL_EVENT, { bubbles: true }))
      frame = requestAnimationFrame(() => {
        setTarget(null)
        const moving = motionAllowed()
        element.scrollIntoView({ block: 'start', behavior: moving ? 'smooth' : 'auto' })
        // Security surfaces only scroll: nothing is drawn over them.
        if (!moving || element.closest('[data-secure], [data-lock]')) return
        const card = element.querySelector<HTMLElement>(':scope > .settings-card') ?? element
        card.removeAttribute('data-flash')
        void card.offsetWidth
        card.setAttribute('data-flash', '')
        // Outlives the effect on purpose: it only removes the mark it set.
        window.setTimeout(() => card.removeAttribute('data-flash'), 1200)
      })
    }
    // The section's body loads on demand: wait for the group to appear, and give up after a while if it never does.
    const observer = new MutationObserver(() => {
      const element = find()
      if (element) land(element)
    })
    const ready = find()
    if (ready) land(ready)
    else observer.observe(root, { childList: true, subtree: true })
    const giveUp = window.setTimeout(() => {
      observer.disconnect()
      setTarget(null)
    }, 5000)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
      window.clearTimeout(giveUp)
    }
  }, [target, panel])
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'Home', 'End']
    if (!keys.includes(event.key)) return
    event.preventDefault()
    if (found.length === 0) return
    const focused = event.target instanceof Element ? event.target.closest('[role="tab"]')?.id : undefined
    const index = found.findIndex(hit => `settings-tab-${hit.section.id}` === focused)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? found.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + found.length) % found.length
    const hit = found[next]
    if (!phone) open(hit.section.id, hit.group?.anchor)
    tabs.current?.querySelector<HTMLButtonElement>(`#settings-tab-${hit.section.id}`)?.focus()
  }
  const back = () => {
    onSection()
    requestAnimationFrame(() => {
      tabs.current?.querySelector<HTMLButtonElement>(`#settings-tab-${panel}`)?.focus({ preventScroll: true })
    })
  }
  const escape = (event: KeyboardEvent<HTMLElement>) => {
    // A sheet or menu inside the page takes its own Esc; React would bubble it here through a portal too.
    if (event.key !== 'Escape' || event.defaultPrevented) return
    if (event.target instanceof Element && event.target.closest('dialog:not(.settings-overlay), [popover]')) return
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      event.preventDefault()
      return
    }
    if (!pushed) return
    event.preventDefault()
    if (level === 'page') levelBack.current?.()
    else back()
  }
  // On a phone the section pushed over its list holds a place in the browser's history (the pages inside a section hold
  // theirs in SettingsPages), so the platform's back returns one level.
  useBackLayer(phone, onClose)
  useBackLayer(pushed, back)

  // `/` goes to the search unless the person is typing somewhere or a sheet is open.
  useEffect(() => {
    if (!searchable || phone) return undefined
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target
      if (!(target instanceof HTMLElement) || !target.closest('.settings-page')) return
      if (target.isContentEditable || target.closest('input, textarea, select, dialog:not(.settings-overlay), [popover]')) return
      event.preventDefault()
      search.current?.querySelector('input')?.focus()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
    }
  }, [searchable, phone])

  return (
    <section className="settings-page" data-entry="settings" onKeyDown={escape}>
      <header className="settings-overlay-header">
        <h2>{COPY.settings}</h2>
        <IconButton label={COPY.close} icon={CloseGlyph} data-testid="close-settings" data-autofocus="" onClick={onClose} />
      </header>
      <SettingsNavigationProvider value={navigation}>
        <OpenExtensions.Provider value={ids.includes('extensions') ? openExtensions : undefined}>
          <div className="settings-layout" data-level={level}>
            <div className="settings-nav-pane" inert={pushed || undefined}>
              {searchable && (
                <div ref={search} className="settings-search">
                  <SearchField
                    label={COPY.search}
                    placeholder={COPY.search}
                    value={query}
                    onValueChange={setQuery}
                    trailing={!phone && !query ? <Kbd>/</Kbd> : undefined}
                    onKeyDown={event => {
                      if (!found[0] || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                      if (event.key === 'Enter') open(found[0].section.id, found[0].group?.anchor)
                      if (event.key === 'ArrowDown') {
                        event.preventDefault()
                        tabs.current?.querySelector<HTMLButtonElement>('button')?.focus()
                      }
                    }}
                  />
                </div>
              )}
              <div
                ref={tabs}
                className="settings-nav"
                role="tablist"
                aria-orientation="vertical"
                aria-label={COPY.categories}
                onKeyDown={keydown}>
                {found.map(({ section, group }) => (
                  <Fragment key={section.id}>
                    {groupStarts.has(section.id)
                      && (groupStarts.get(section.id) ? (
                        <span role="presentation" className="settings-nav-heading">
                          {groupStarts.get(section.id)}
                        </span>
                      ) : (
                        <span role="presentation" className="settings-nav-gap" />
                      ))}
                    <button
                      id={`settings-tab-${section.id}`}
                      type="button"
                      role="tab"
                      aria-selected={active === section.id}
                      aria-controls="settings-panel"
                      tabIndex={currentTab === section.id ? 0 : -1}
                      data-group={group ? '' : undefined}
                      // The tab keeps the section's name; where the words were found is its description.
                      aria-label={group ? section.label : undefined}
                      aria-describedby={group ? `settings-tab-${section.id}-where` : undefined}
                      onPointerEnter={() => preloadSection(section.id)}
                      onPointerDown={() => preloadSection(section.id)}
                      onFocus={() => preloadSection(section.id)}
                      onClick={() => {
                        open(section.id, group?.anchor)
                      }}>
                      <Icon icon={section.icon} size={phone ? 20 : 16} solid={active === section.id} />
                      {group ? (
                        <span className="settings-nav-hit">
                          <span>{section.label}</span>
                          <span
                            id={`settings-tab-${section.id}-where`}
                            className="settings-nav-where">{`${group.label} · ${section.label}`}</span>
                        </span>
                      ) : (
                        <span>{section.label}</span>
                      )}
                      {phone && <Icon icon={ChevronRightGlyph} size={16} className="chevron" />}
                    </button>
                  </Fragment>
                ))}
              </div>
              {found.length === 0 && <p className="settings-nav-caption">{NO_MATCH.text(query.trim())}</p>}
              {caption && (
                <p className="settings-nav-caption">
                  <Icon icon={LockGlyph} size={14} />
                  <span>{caption}</span>
                </p>
              )}
            </div>
            {/* On phones the panel is laid out off-screen from the start, so the first section slides in too. */}
            {(panel !== null || phone) && (
              <section
                className="settings-panel"
                role={panel !== null ? 'tabpanel' : undefined}
                id="settings-panel"
                aria-labelledby={panel !== null ? `settings-tab-${panel}` : undefined}
                aria-hidden={panel === null || undefined}
                inert={(phone && (!pushed || level === 'page')) || undefined}>
                {phone && (
                  <header className="settings-bar">
                    <IconButton label={COPY.back} icon={ChevronLeftGlyph} onClick={back} />
                    <h2>{current?.label}</h2>
                  </header>
                )}
                <div ref={scroller} className="settings-scroll">
                  {panel !== null && (
                    // 设备 (its list, a device's permissions, pairing) keeps the product's own tokens under every customisation.
                    <div
                      key={panel}
                      className={panel === 'providers' ? 'settings-content' : 'settings-content settings-enter'}
                      data-lock={panel === 'devices' ? '' : undefined}>
                      {/* The section's name heads it; a page opened inside it names itself under its way back. */}
                      {!phone && depth === 0 && current && <h1 className="settings-title">{current.label}</h1>}
                      {panelHostScoped && depth === 0 && computers.length > 1 && effectiveHostId && (
                        <SettingsHostBar computers={computers} selectedHostId={effectiveHostId} onSelect={setSelectedHostId} />
                      )}
                      {showRemoteGate && targetComputer ? (
                        <RemoteHostGateCard
                          computer={targetComputer}
                          loading={targetEntry ? targetEntry.harness.loading : true}
                          error={targetEntry?.harness.error || undefined}
                          onRetry={targetEntry ? () => void targetEntry.harness.resync() : undefined}
                          onBackToMac={() => {
                            if (localHostId) setSelectedHostId(localHostId)
                          }}
                          onManageComputer={() => onSection('computers', { manageComputer: targetComputer.hostId })}
                          {...(targetRemoteControl?.doctor ? { onDoctor: () => setDoctorHostId(targetComputer.hostId) } : {})}
                        />
                      ) : remoteSectionDenied && targetComputer && current ? (
                        <InlineNotice
                          action={
                            localHostId ? (
                              <Button size="xs" onClick={() => setSelectedHostId(localHostId)}>
                                {COPY.backToMac}
                              </Button>
                            ) : undefined
                          }>
                          {COPY.remoteSectionUnavailable(targetComputer.name, current.label)}
                        </InlineNotice>
                      ) : (
                        <SettingsTarget key={isRemoteTarget ? panelHostKey : 'own'} api={targetApi}>
                          {panel === 'general' && <GeneralSettings snapshot={snapshot} admin={access.admin} onChanged={changed} />}
                          {panel === 'appearance' && <AppearanceSettings snapshot={snapshot} admin={access.admin} onChanged={changed} />}
                          {panel === 'providers'
                            && (activeRemoteControl ? (
                              <RemoteProvidersSettings key={panelHostKey} remote={activeRemoteControl} onChanged={changedTarget} />
                            ) : (
                              <ProvidersSection
                                key={`${panelHostKey}:${activeReads.audience}`}
                                snapshot={effectiveSnapshot}
                                access={effectiveAccess}
                                reads={activeReads}
                                {...(initialProviderId && !isRemoteTarget ? { initialProviderId } : {})}
                                {...(ids.includes('plugins') ? { onOpenPlugin: pluginId => onSection('plugins', { pluginId }) } : {})}
                                onChanged={changedTarget}
                              />
                            ))}
                          {panel === 'engines'
                            && (activeRemoteControl ? (
                              <RemoteHarnessesSettings key={panelHostKey} remote={activeRemoteControl} onChanged={refreshTarget} />
                            ) : (
                              <AgentsSettings
                                key={panelHostKey}
                                snapshot={effectiveSnapshot}
                                onChanged={refreshTarget}
                                initialPage={!isRemoteTarget ? initialAgent : undefined}
                                {...(ids.includes('plugins') ? { onOpenPlugin: pluginId => onSection('plugins', { pluginId }) } : {})}
                              />
                            ))}
                          {panel === 'teams' && (
                            <TeamPresetsSettings
                              key={panelHostKey}
                              snapshot={effectiveSnapshot}
                              access={effectiveAccess}
                              onChanged={changedTarget}
                              {...(effectiveAccess.admin ? { onManageModels: () => onSection('providers') } : {})}
                            />
                          )}
                          {panel === 'mcp' && <McpSettings key={panelHostKey} snapshot={effectiveSnapshot} />}
                          {panel === 'extensions' && (
                            <ExtensionsSettings
                              key={panelHostKey}
                              snapshot={effectiveSnapshot}
                              {...(extensionsHarness ? { initialHarness: extensionsHarness } : {})}
                              onSection={onSection}
                            />
                          )}
                          {panel === 'shortcuts' && (
                            <ShortcutsSettings
                              spaces={snapshot.catalog?.features?.customAgents === true}
                              delegate={canDelegate(snapshot, access)}
                              editable={snapshot.catalog?.features?.shortcuts === true}
                            />
                          )}
                          {panel === 'workspaces' && (
                            <WorkspacesSettings
                              key={panelHostKey}
                              snapshot={effectiveSnapshot}
                              access={effectiveAccess}
                              {...(isRemoteTarget ? { remoteControl: targetRemoteControl } : {})}
                              onChanged={changedTarget}
                              {...(effectiveAccess.scopes.has('view') && onOpenSession
                                ? { onOpenSession: (id: string) => onOpenSession(id, isRemoteTarget ? effectiveHostId : undefined) }
                                : {})}
                            />
                          )}
                          {panel === 'plugins' && (
                            <PluginsSettings
                              key={
                                !isRemoteTarget && initialPluginBundle
                                  ? `review:${initialPluginBundle.manifest.id}`
                                  : !isRemoteTarget && initialPluginId
                                    ? `package:${initialPluginId}`
                                    : panelHostKey
                              }
                              initialPluginBundle={!isRemoteTarget ? initialPluginBundle : undefined}
                              {...(!isRemoteTarget && onMarketplace ? { onMarketplace } : {})}
                              {...(!isRemoteTarget && onAddPlugin ? { onAddPlugin } : {})}
                              {...(!isRemoteTarget && onCreatePlugin ? { onCreatePlugin } : {})}
                              creatorBlockedReason={!isRemoteTarget ? creatorBlockedReason : undefined}
                              {...(!isRemoteTarget && initialPluginId ? { initialPluginId } : {})}
                              snapshot={effectiveSnapshot}
                              access={effectiveAccess}
                              onChanged={changedTarget}
                              {...(effectiveAccess.scopes.has('view') && onOpenSession && !isRemoteTarget ? { onOpenSession } : {})}
                              {...(!isRemoteTarget && onOpenApp ? { onOpenApp } : {})}
                              {...(ids.includes('providers')
                                ? { onOpenProvider: providerId => onSection('providers', { providerId }) }
                                : {})}
                              {...(ids.includes('engines')
                                ? { onOpenHarness: agentId => onSection('engines', { agent: { kind: 'agent', id: agentId } }) }
                                : {})}
                            />
                          )}
                          {panel === 'devices' && (
                            <PhoneDevicesPage
                              key={panelHostKey}
                              snapshot={effectiveSnapshot}
                              access={effectiveAccess}
                              onChanged={changedTarget}
                            />
                          )}
                          {panel === 'relays' && (
                            <RelaySettings
                              key={`${effectiveSnapshot.host.hostId}:${effectiveAccess.admin && effectiveAccess.local}`}
                              hostId={effectiveSnapshot.host.hostId}
                              access={effectiveAccess}
                              active={active === 'relays'}
                              terminal={effectiveSnapshot.catalog?.features?.terminal === true}
                            />
                          )}
                          {panel === 'data' && <DataSettings key={panelHostKey} />}
                          {panel === 'computers' && (
                            <ComputersSettings
                              onSwitched={onClose}
                              initialAdd={addComputer}
                              initialComputer={manageComputer}
                              {...(registry
                                ? {
                                    onOpenRemoteSection: (hostId, section) => {
                                      setSelectedHostId(hostId)
                                      onSection(section, { targetHostId: hostId })
                                    },
                                    onOpenRemoteAddProject: hostId => {
                                      registry.openRemoteProjectDialog({ hostId, tab: 'browse' })
                                    },
                                    onSwitchHost: hostId => {
                                      registry.frame?.visit(hostId)
                                    },
                                  }
                                : {})}
                            />
                          )}
                          {panel === 'about' && (
                            <AboutSettings
                              snapshot={snapshot}
                              access={access}
                              {...(access.scopes.has('view') && onOpenSession ? { onOpenSession } : {})}
                            />
                          )}
                        </SettingsTarget>
                      )}
                    </div>
                  )}
                </div>
              </section>
            )}
            {phone && <div ref={setLayers} className="settings-levels" data-lock={panel === 'devices' ? '' : undefined} />}
          </div>
        </OpenExtensions.Provider>
      </SettingsNavigationProvider>
      {doctorHostId
        && (() => {
          const remote = registry?.remoteControlFor(doctorHostId)
          const computer = computers.find(item => item.hostId === doctorHostId)
          if (!remote || !computer) return null
          return <RemoteDoctorDialog computerName={computer.name} remote={remote} onClose={() => setDoctorHostId(null)} />
        })()}
    </section>
  )
}
