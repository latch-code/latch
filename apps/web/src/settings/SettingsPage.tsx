import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { canDelegate } from '../agents/model.ts'
import { AgentsGlyph } from '../agents/AgentAvatar.tsx'
import { Radio, Blocks, Cable, Database, Palette } from 'lucide-react'
import type { AppSnapshot, PluginPackageBundle } from '@latch-code/protocol'
import { useViewport } from '../breakpoints.ts'
import { defineCopy } from '../core/i18n.ts'
import { deviceAccess, type DeviceAccess } from '../core/permissions.ts'
import { computerName, SETTINGS_ADMIN_HIDDEN } from '../core/securityCopy.ts'
import { currentShell, shellComputers, shellRemoteControl } from '../core/shell.ts'
import { RemoteHarnessesSettings, RemoteProvidersSettings } from './RemoteControlSettings.tsx'
import { useBackLayer } from '../hooks/backStack.ts'
import { SettingsNavigationProvider, type SettingsNavigation } from './navigation.tsx'
import { OpenExtensions } from './extensionsLinkContext.ts'
import { searchSettings, SETTINGS_REVEAL_EVENT, type SettingsAnchor } from './search.ts'
import { deferredComponent } from '../components/DeferredContent.tsx'
import { ProvidersSection } from './ProvidersSection.tsx'
import { ModelSettingsReads, settingsReadAudience } from './modelSettingsReads.ts'
import { SectionMemory } from './sectionMemory.ts'
import {
  CloseGlyph,
  Icon,
  IconButton,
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

export type { SettingsSection }

const SECTION_LABELS = defineCopy<Record<SettingsSection, string>>(
  {
    general: '通用',
    appearance: '外观',
    providers: '模型服务',
    engines: 'Harness',
    teams: '团队编制',
    mcp: 'MCP',
    extensions: '扩展',
    workspaces: '项目',
    plugins: '插件',
    devices: '设备',
    relays: '连接转发',
    data: '数据',
    computers: '电脑',
    shortcuts: '快捷键',
    about: '关于',
  },
  {
    general: 'General',
    appearance: 'Appearance',
    providers: 'Model services',
    engines: 'Harness',
    teams: 'Team presets',
    mcp: 'MCP',
    extensions: 'Extensions',
    workspaces: 'Projects',
    plugins: 'Plugins',
    devices: 'Devices',
    relays: 'Relays',
    data: 'Data',
    computers: 'Computers',
    shortcuts: 'Shortcuts',
    about: 'About',
  },
)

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

/** The sections a search names: by their label, a group of theirs or the other words on their rows, case aside. */
export function searchSections<T extends { id: SettingsSection; label: string }>(list: readonly T[], query: string): T[] {
  return searchSettings(list, query).map(hit => hit.section)
}

/**
 * `admin`: needs the device's 管理此 Host scope. `catalog`: needs the Host APIs that come with a snapshot catalog.
 * `secured`: needs a Host with device confirmation (its policy and device APIs); older Hosts lack them. `shell`: needs the
 * desktop app's list of computers.
 */
const sections: Array<{
  id: SettingsSection
  icon: IconComponent
  admin: boolean
  catalog?: boolean
  secured?: boolean
  shell?: boolean
  /** A Host feature the section's routes need. */
  feature?: 'mcp' | 'extensions' | 'data' | 'teamPresets'
  /** Needs data scope `all`: it spans every session and device, private ones included. */
  allData?: boolean
}> = [
  { id: 'general', icon: SettingsGlyph, admin: false },
  { id: 'appearance', icon: Palette, admin: false },
  { id: 'providers', icon: ModelGlyph, admin: true, catalog: true },
  { id: 'engines', icon: HarnessGlyph, admin: true, catalog: true },
  { id: 'teams', icon: AgentsGlyph, admin: false, catalog: true, feature: 'teamPresets' },
  { id: 'mcp', icon: Cable, admin: true, catalog: true, feature: 'mcp' },
  { id: 'extensions', icon: Blocks, admin: true, catalog: true, feature: 'extensions' },
  { id: 'workspaces', icon: FolderGlyph, admin: true, catalog: true },
  { id: 'plugins', icon: PluginsGlyph, admin: true },
  { id: 'devices', icon: DevicesGlyph, admin: false, secured: true },
  { id: 'relays', icon: Radio, admin: true, secured: true },
  { id: 'data', icon: Database, admin: true, catalog: true, feature: 'data', allData: true },
  { id: 'computers', icon: LaptopGlyph, admin: false, shell: true },
  { id: 'shortcuts', icon: KeyboardGlyph, admin: false },
  { id: 'about', icon: InfoGlyph, admin: false },
]

export const sectionLabel = (id: SettingsSection): string => SECTION_LABELS[id]

/** The line under the sections of a device that lacks 管理此 Host: some sections are hidden, and where to grant it. */
export function hiddenSectionsCaption(snapshot: AppSnapshot, access: DeviceAccess): string | undefined {
  if (access.admin || access.legacy) return undefined
  return sections.some(section => section.admin && (snapshot.catalog || !section.catalog))
    ? SETTINGS_ADMIN_HIDDEN(computerName(snapshot.hostName))
    : undefined
}

/** Sections manageable over the SSH control plane even without HTTP `admin` scope. */
const REMOTE_CONTROL_SECTIONS: ReadonlySet<SettingsSection> = new Set(['workspaces', 'engines', 'providers'])

export function settingsSections(snapshot: AppSnapshot, access: DeviceAccess = deviceAccess(snapshot, currentShell())): SettingsSection[] {
  const remoteManaged = shellRemoteControl() !== null
  return sections
    .filter(
      section =>
        (access.admin || !section.admin || (remoteManaged && REMOTE_CONTROL_SECTIONS.has(section.id)))
        && (snapshot.catalog || !section.catalog)
        && (!access.legacy || !section.secured)
        && (!section.shell || shellComputers() !== null)
        && (!section.feature || snapshot.catalog?.features?.[section.feature] === true)
        && (!section.allData || access.device?.dataScope === 'all'),
    )
    .map(section => section.id)
}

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
  onSection: (section?: SettingsSection, extra?: Pick<ShellRoute, 'providerId' | 'pluginId' | 'agent'>) => void
  /** Reads the Host's state again; settles once a snapshot read after the call is in. */
  onChanged: () => void | Promise<void>
  onOpenSession?: (id: string) => void
  /** Opens an applied plugin page (设置 › 插件's 新应用). */
  onOpenApp?: (target: { pluginId: string; appId: string }) => void
}) {
  const phone = useViewport() === 'phone'
  // Only 设置 › Harness waits for the snapshot: a confirmed program counts as settled once the catalog says so.
  const changed = () => {
    void onChanged()
  }
  const access = given ?? deviceAccess(snapshot, currentShell())
  const remoteControl = !access.admin ? shellRemoteControl() : null
  const audience = settingsReadAudience(snapshot, access)
  const [reads, setReads] = useState(() => new ModelSettingsReads(audience))
  if (reads.audience !== audience) setReads(new ModelSettingsReads(audience))
  const [memory, setMemory] = useState(() => new SectionMemory(audience))
  if (memory.audience !== audience) setMemory(new SectionMemory(audience))
  const allowed = settingsSections(snapshot, access)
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
                      {panel === 'general' && <GeneralSettings snapshot={snapshot} admin={access.admin} onChanged={changed} />}
                      {panel === 'appearance' && <AppearanceSettings snapshot={snapshot} admin={access.admin} onChanged={changed} />}
                      {panel === 'providers'
                        && (remoteControl ? (
                          <RemoteProvidersSettings remote={remoteControl} onChanged={changed} />
                        ) : (
                          <ProvidersSection
                            key={reads.audience}
                            snapshot={snapshot}
                            access={access}
                            reads={reads}
                            {...(initialProviderId ? { initialProviderId } : {})}
                            {...(ids.includes('plugins') ? { onOpenPlugin: pluginId => onSection('plugins', { pluginId }) } : {})}
                            onChanged={changed}
                          />
                        ))}
                      {panel === 'engines'
                        && (remoteControl ? (
                          <RemoteHarnessesSettings remote={remoteControl} onChanged={onChanged} />
                        ) : (
                          <AgentsSettings
                            snapshot={snapshot}
                            onChanged={onChanged}
                            initialPage={initialAgent}
                            {...(ids.includes('plugins') ? { onOpenPlugin: pluginId => onSection('plugins', { pluginId }) } : {})}
                          />
                        ))}
                      {panel === 'teams' && (
                        <TeamPresetsSettings
                          snapshot={snapshot}
                          access={access}
                          onChanged={changed}
                          {...(access.admin ? { onManageModels: () => onSection('providers') } : {})}
                        />
                      )}
                      {panel === 'mcp' && <McpSettings snapshot={snapshot} />}
                      {panel === 'extensions' && (
                        <ExtensionsSettings
                          snapshot={snapshot}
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
                          snapshot={snapshot}
                          access={access}
                          onChanged={changed}
                          {...(access.scopes.has('view') && onOpenSession ? { onOpenSession } : {})}
                        />
                      )}
                      {panel === 'plugins' && (
                        <PluginsSettings
                          key={
                            initialPluginBundle
                              ? `review:${initialPluginBundle.manifest.id}`
                              : initialPluginId && `package:${initialPluginId}`
                          }
                          initialPluginBundle={initialPluginBundle}
                          {...(onMarketplace ? { onMarketplace } : {})}
                          {...(onAddPlugin ? { onAddPlugin } : {})}
                          {...(onCreatePlugin ? { onCreatePlugin } : {})}
                          creatorBlockedReason={creatorBlockedReason}
                          {...(initialPluginId ? { initialPluginId } : {})}
                          snapshot={snapshot}
                          access={access}
                          onChanged={changed}
                          {...(access.scopes.has('view') && onOpenSession ? { onOpenSession } : {})}
                          {...(onOpenApp ? { onOpenApp } : {})}
                          {...(ids.includes('providers') ? { onOpenProvider: providerId => onSection('providers', { providerId }) } : {})}
                          {...(ids.includes('engines')
                            ? { onOpenHarness: agentId => onSection('engines', { agent: { kind: 'agent', id: agentId } }) }
                            : {})}
                        />
                      )}
                      {panel === 'devices' && <PhoneDevicesPage snapshot={snapshot} access={access} onChanged={changed} />}
                      {panel === 'relays' && (
                        <RelaySettings
                          key={`${snapshot.host.hostId}:${access.admin && access.local}`}
                          hostId={snapshot.host.hostId}
                          access={access}
                          active={active === 'relays'}
                          terminal={snapshot.catalog?.features?.terminal === true}
                        />
                      )}
                      {panel === 'data' && <DataSettings />}
                      {panel === 'computers' && <ComputersSettings onSwitched={onClose} />}
                      {panel === 'about' && (
                        <AboutSettings
                          snapshot={snapshot}
                          access={access}
                          {...(access.scopes.has('view') && onOpenSession ? { onOpenSession } : {})}
                        />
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
    </section>
  )
}
