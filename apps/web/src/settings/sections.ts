import type { AppSnapshot } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { canManagePluginsOverSsh, type DeviceAccess } from '../core/permissions.ts'
import { computerName, SETTINGS_ADMIN_HIDDEN } from '../core/securityCopy.ts'
import { shellComputers } from '../core/shell.ts'
import type { SettingsSection } from '../shell/routes.ts'

export type { SettingsSection }

export const SETTINGS_SECTION_LABELS = defineCopy<Record<SettingsSection, string>>(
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

export interface SettingsSectionMeta {
  id: SettingsSection
  admin: boolean
  catalog?: boolean
  /** Needs a signed device key: a legacy session has none and is asked to enroll first. */
  secured?: boolean
  /** Needs the desktop shell's multi-computer bridge. */
  shell?: boolean
  /** A Host feature the section's routes need. */
  feature?: 'mcp' | 'extensions' | 'data' | 'teamPresets'
  /** Needs data scope `all`: it spans every session and device, private ones included. */
  allData?: boolean
}

export const SETTINGS_SECTION_META: readonly SettingsSectionMeta[] = [
  { id: 'general', admin: false },
  { id: 'appearance', admin: false },
  { id: 'providers', admin: true, catalog: true },
  { id: 'engines', admin: true, catalog: true },
  { id: 'teams', admin: false, catalog: true, feature: 'teamPresets' },
  { id: 'mcp', admin: true, catalog: true, feature: 'mcp' },
  { id: 'extensions', admin: true, catalog: true, feature: 'extensions' },
  { id: 'workspaces', admin: true, catalog: true },
  { id: 'plugins', admin: true },
  { id: 'devices', admin: false, secured: true },
  { id: 'relays', admin: true, secured: true },
  { id: 'data', admin: true, catalog: true, feature: 'data', allData: true },
  { id: 'computers', admin: false, shell: true },
  { id: 'shortcuts', admin: false },
  { id: 'about', admin: false },
]

export const sectionLabel = (id: SettingsSection): string => SETTINGS_SECTION_LABELS[id]

/** The line under the sections of a device that lacks 管理此 Host: some sections are hidden, and where to grant it. */
export function hiddenSectionsCaption(snapshot: AppSnapshot, access: DeviceAccess): string | undefined {
  if (access.admin || access.legacy) return undefined
  return SETTINGS_SECTION_META.some(section => section.admin && (snapshot.catalog || !section.catalog))
    ? SETTINGS_ADMIN_HIDDEN(computerName(snapshot.hostName))
    : undefined
}

/** Sections whose configuration belongs to a specific Host (and can be switched across computers in-place). */
const HOST_SCOPED_SECTIONS: ReadonlySet<SettingsSection> = new Set([
  'workspaces',
  'providers',
  'engines',
  'teams',
  'mcp',
  'extensions',
  'plugins',
  'devices',
  'relays',
  'data',
])

export function isHostScopedSection(section: SettingsSection | null | undefined): boolean {
  return section !== null && section !== undefined && HOST_SCOPED_SECTIONS.has(section)
}

/** Sections manageable over the SSH control plane even without HTTP `admin` scope. */
const REMOTE_CONTROL_SECTIONS: ReadonlySet<SettingsSection> = new Set(['workspaces', 'engines', 'providers', 'plugins'])

/**
 * The sections this device may open for the Host that sent `snapshot`. `remoteManaged`: that computer is controlled over
 * SSH from this Mac, which opens its projects, Harnesses and model services without `admin`, plus plugins on a headless Host.
 */
export function settingsSections(
  snapshot: AppSnapshot,
  access: DeviceAccess,
  remoteManaged = false,
  sshPlugins = remoteManaged,
): SettingsSection[] {
  return SETTINGS_SECTION_META.filter(
    section =>
      (access.admin
        || !section.admin
        || (remoteManaged
          && REMOTE_CONTROL_SECTIONS.has(section.id)
          && (section.id !== 'plugins' || (sshPlugins && canManagePluginsOverSsh(snapshot, access)))))
      && (snapshot.catalog || !section.catalog)
      && (!access.legacy || !section.secured)
      && (!section.shell || shellComputers() !== null)
      && (!section.feature || snapshot.catalog?.features?.[section.feature] === true)
      && (!section.allData || access.device?.dataScope === 'all'),
  ).map(section => section.id)
}
