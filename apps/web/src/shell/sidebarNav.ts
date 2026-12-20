import type { IconComponent } from '@latch-code/ui'
import {
  DEFAULT_SIDEBAR_NAV,
  SIDEBAR_NAV_ALLOWED,
  setSidebarNav,
  type SidebarNavItemId,
  type SidebarNavPreference,
  type SidebarNavSpace,
} from '../preferences.ts'

export interface SidebarNavItem {
  id: SidebarNavItemId
  label: string
  icon: IconComponent
  active: boolean
  onSelect: () => void
  /** Marks the marketplace destination so closing it returns focus here. */
  marketplace?: boolean
}

export interface ResolvedSidebarNav {
  space: SidebarNavSpace
  /** Destinations shown directly in `.sidebar-top`, in the person's chosen order. */
  pinned: SidebarNavItem[]
  /** Destinations tucked inside 更多, in canonical order. */
  overflow: SidebarNavItem[]
  /** Every destination available on this Host and device for this space. */
  available: SidebarNavItem[]
  /** True when the device's saved preference for this space differs from the default. */
  custom: boolean
  /** The raw saved preference for this space, or undefined when using the default. */
  configured: readonly SidebarNavItemId[] | undefined
}

/**
 * Splits a space's available secondary destinations into pinned sidebar rows and overflow items under 更多.
 * Saved IDs that are currently unavailable on this Host/device are filtered out without discarding the preference.
 */
export function resolveSidebarNav(
  space: SidebarNavSpace,
  available: readonly SidebarNavItem[],
  preference?: SidebarNavPreference,
): ResolvedSidebarNav {
  const configured = preference?.[space]
  const activeIds = configured ?? DEFAULT_SIDEBAR_NAV[space]
  const byId = new Map(available.map(item => [item.id, item]))
  const pinned: SidebarNavItem[] = []
  const pinnedIds = new Set<SidebarNavItemId>()
  for (const id of activeIds) {
    const item = byId.get(id)
    if (!item || pinnedIds.has(id)) continue
    pinned.push(item)
    pinnedIds.add(id)
  }
  const overflow = available.filter(item => !pinnedIds.has(item.id))
  return {
    space,
    pinned,
    overflow,
    available: [...available],
    custom: configured !== undefined,
    configured,
  }
}

/** Pins or unpins one destination in `space`, saving the device's preference immediately. */
export function toggleSidebarNavItem(
  space: SidebarNavSpace,
  configured: readonly SidebarNavItemId[] | undefined,
  id: SidebarNavItemId,
  pinned: boolean,
): void {
  if (!SIDEBAR_NAV_ALLOWED[space].includes(id)) return
  const current = [...(configured ?? DEFAULT_SIDEBAR_NAV[space])]
  const next = pinned ? (current.includes(id) ? current : [...current, id]) : current.filter(entry => entry !== id)
  setSidebarNav(space, next)
}

/** Moves a pinned destination one slot up (-1) or down (+1) among the currently visible pinned items. */
export function moveSidebarNavItem(
  space: SidebarNavSpace,
  configured: readonly SidebarNavItemId[] | undefined,
  availableIds: readonly SidebarNavItemId[],
  id: SidebarNavItemId,
  delta: -1 | 1,
): void {
  const current = [...(configured ?? DEFAULT_SIDEBAR_NAV[space])]
  const availableSet = new Set(availableIds)
  const visible = current.filter(entry => availableSet.has(entry))
  const index = visible.indexOf(id)
  const target = index + delta
  if (index < 0 || target < 0 || target >= visible.length) return
  const neighbour = visible[target]!
  const fromAt = current.indexOf(id)
  const toAt = current.indexOf(neighbour)
  if (fromAt < 0 || toAt < 0) return
  current[fromAt] = neighbour
  current[toAt] = id
  setSidebarNav(space, current)
}

/** Restores `space`'s pinned sidebar destinations to the product default. */
export function resetSidebarNav(space: SidebarNavSpace): void {
  setSidebarNav(space, undefined)
}
