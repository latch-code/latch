import { eagerComponent } from '../components/DeferredContent.tsx'
import { PluginMarketplace as MarketplaceView } from '../plugin-marketplace/PluginMarketplace.tsx'
import { AgentsPage as AgentsView } from '../agents/AgentsPage.tsx'
import { BoardSurface as BoardView } from '../board/BoardSurface.tsx'
import { SettingsPage as SettingsView } from '../settings/SettingsPage.tsx'
import { AppsPage as AppsView } from '../plugin-pages/AppsPage.tsx'
import { PhoneReview as PhoneReviewView } from '../phone-review/PhoneReview.tsx'
import { AgentsSpaceList as AgentsSpaceListView } from '../agents/AgentsSpaceList.tsx'
import { ProfileLayer as ProfileLayerView } from '../agents/AgentProfile.tsx'

export const PluginMarketplace = eagerComponent(MarketplaceView)
export const AgentsPage = eagerComponent(AgentsView)
export const BoardSurface = eagerComponent(BoardView)
export const SettingsPage = eagerComponent(SettingsView)
export const AppsPage = eagerComponent(AppsView)
export const PhoneReview = eagerComponent(PhoneReviewView)
export const AgentsSpaceList = eagerComponent(AgentsSpaceListView)
export const ProfileLayer = eagerComponent(ProfileLayerView)
