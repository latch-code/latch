import { deferredComponent } from '../components/DeferredContent.tsx'
import { SHELL_COPY } from './copy.ts'
import type { SettingsSection } from './routes.ts'
import type { PluginMarketplace as MarketplaceView } from '../plugin-marketplace/PluginMarketplace.tsx'
import type { AgentsPage as AgentsView } from '../agents/AgentsPage.tsx'
import type { BoardSurface as BoardView } from '../board/BoardSurface.tsx'
import type { SettingsPage as SettingsView } from '../settings/SettingsPage.tsx'
import type { AppsPage as AppsView } from '../plugin-pages/AppsPage.tsx'
import type { PhoneReview as PhoneReviewView } from '../phone-review/PhoneReview.tsx'
import type { AgentsSpaceList as AgentsSpaceListView } from '../agents/AgentsSpaceList.tsx'
import type { ProfileLayer as ProfileLayerView } from '../agents/AgentProfile.tsx'

let pendingSettingsSection: SettingsSection | undefined
let settingsModuleRef: { preloadSection: (section?: SettingsSection) => void } | undefined

export function preloadSettings(section?: SettingsSection): void {
  if (section) pendingSettingsSection = section
  if (settingsModuleRef) {
    settingsModuleRef.preloadSection(section)
    return
  }
  SettingsPage.preload()
}

export const PluginMarketplace = deferredComponent<Parameters<typeof MarketplaceView>[0]>(
  () => import('../plugin-marketplace/PluginMarketplace.tsx').then(module => ({ default: module.PluginMarketplace })),
  () => SHELL_COPY.marketplace,
  (_props, body) => <div className="marketplace-workspace-status">{body}</div>,
)

// A page kept under another one is hidden while it loads, as it is once it is there.
export const AgentsPage = deferredComponent<Parameters<typeof AgentsView>[0]>(
  () => import('../agents/AgentsPage.tsx').then(module => ({ default: module.AgentsPage })),
  () => SHELL_COPY.agents,
  ({ active = true }, body) => (
    <section className="settings-page agents-page" hidden={!active || undefined}>
      {body}
    </section>
  ),
)

export const BoardSurface = deferredComponent<Parameters<typeof BoardView>[0]>(
  () => import('../board/BoardSurface.tsx').then(module => ({ default: module.BoardSurface })),
  () => SHELL_COPY.board,
  ({ shell }, body) => (
    <section className="board-surface work-board" hidden={!shell.board || undefined}>
      {body}
    </section>
  ),
)

export const SettingsPage = deferredComponent<Parameters<typeof SettingsView>[0]>(
  () =>
    import('../settings/SettingsPage.tsx').then(module => {
      settingsModuleRef = module
      module.preloadSection(pendingSettingsSection)
      pendingSettingsSection = undefined
      return { default: module.SettingsPage }
    }),
  () => SHELL_COPY.settings,
  (_props, body) => (
    <section className="settings-page">
      <div className="settings-layout">
        <div className="settings-nav-pane" />
        <section className="settings-panel">
          <div className="settings-scroll">
            <div className="settings-content">{body}</div>
          </div>
        </section>
      </div>
    </section>
  ),
)

export const AppsPage = deferredComponent<Parameters<typeof AppsView>[0]>(
  () => import('../plugin-pages/AppsPage.tsx').then(module => ({ default: module.AppsPage })),
  () => SHELL_COPY.apps,
  (_props, body) => (
    <section className="settings-page apps-page" data-entry="apps">
      {body}
    </section>
  ),
)

export const PhoneReview = deferredComponent<Parameters<typeof PhoneReviewView>[0]>(
  () => import('../phone-review/PhoneReview.tsx').then(module => ({ default: module.PhoneReview })),
  () => SHELL_COPY.codeReview,
)

export const AgentsSpaceList = deferredComponent<Parameters<typeof AgentsSpaceListView>[0]>(
  () => import('../agents/AgentsSpaceList.tsx').then(module => ({ default: module.AgentsSpaceList })),
  () => SHELL_COPY.agents,
  (_props, body) => <div className="space-list">{body}</div>,
)

export const ProfileLayer = deferredComponent<Parameters<typeof ProfileLayerView>[0]>(
  () => import('../agents/AgentProfile.tsx').then(module => ({ default: module.ProfileLayer })),
  () => SHELL_COPY.agents,
  () => null,
)
