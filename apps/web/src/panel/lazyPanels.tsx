import { eagerComponent } from '../components/DeferredContent.tsx'
import { ChangesPanel as ChangesPanelView } from './changes/ChangesPanel.tsx'
import { GeneratedFilesPanel as GeneratedFilesPanelView } from './outputs/GeneratedFilesPanel.tsx'
import { DeliveryPanel as DeliveryPanelView } from './delivery/DeliveryPanel.tsx'
import { BrowserPanel as BrowserPanelView } from './browser/BrowserPanel.tsx'
import { BrowserTabList as BrowserTabListView } from './browser/BrowserTabList.tsx'
import { DevicePanel as DevicePanelView } from './device/DevicePanel.tsx'
import { preloadTerminal } from './terminal/LazyTerminal.tsx'
import type { PanelKey } from './panelTabs.ts'

export const LazyChangesPanel = eagerComponent(ChangesPanelView)
export const LazyGeneratedFilesPanel = eagerComponent(GeneratedFilesPanelView)
export const LazyDeliveryPanel = eagerComponent(DeliveryPanelView)
export const LazyBrowserPanel = eagerComponent(BrowserPanelView)
export const LazyBrowserTabList = eagerComponent(BrowserTabListView)
export const LazyDevicePanel = eagerComponent(DevicePanelView)

export function preloadPanel(key: PanelKey): void {
  if (key === 'terminal') preloadTerminal()
}
