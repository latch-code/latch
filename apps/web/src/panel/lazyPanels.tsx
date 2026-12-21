import { deferredComponent } from '../components/DeferredContent.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { ChangesPanel as ChangesPanelView } from './changes/ChangesPanel.tsx'
import type { GeneratedFilesPanel as GeneratedFilesPanelView } from './outputs/GeneratedFilesPanel.tsx'
import type { DeliveryPanel as DeliveryPanelView } from './delivery/DeliveryPanel.tsx'
import type { BrowserPanel as BrowserPanelView } from './browser/BrowserPanel.tsx'
import type { BrowserTabList as BrowserTabListView } from './browser/BrowserTabList.tsx'
import type { DevicePanel as DevicePanelView } from './device/DevicePanel.tsx'
import { preloadTerminal } from './terminal/LazyTerminal.tsx'
import type { PanelKey } from './panelTabs.ts'

const PANEL_COPY = defineCopy(
  {
    changes: '改动',
    outputs: '产出文件',
    delivery: '交付',
    browser: '浏览器',
    device: '设备',
  },
  {
    changes: 'Changes',
    outputs: 'Generated files',
    delivery: 'Delivery',
    browser: 'Browser',
    device: 'Device',
  },
)

export const LazyChangesPanel = deferredComponent<Parameters<typeof ChangesPanelView>[0]>(
  () => import('./changes/ChangesPanel.tsx').then(module => ({ default: module.ChangesPanel })),
  () => PANEL_COPY.changes,
  (_props, body) => <div className="changes-panel">{body}</div>,
)
export const LazyGeneratedFilesPanel = deferredComponent<Parameters<typeof GeneratedFilesPanelView>[0]>(
  () => import('./outputs/GeneratedFilesPanel.tsx').then(module => ({ default: module.GeneratedFilesPanel })),
  () => PANEL_COPY.outputs,
  (_props, body) => <div className="outputs-panel">{body}</div>,
)
export const LazyDeliveryPanel = deferredComponent<Parameters<typeof DeliveryPanelView>[0]>(
  () => import('./delivery/DeliveryPanel.tsx').then(module => ({ default: module.DeliveryPanel })),
  () => PANEL_COPY.delivery,
  (_props, body) => <div className="delivery-panel">{body}</div>,
)
export const LazyBrowserPanel = deferredComponent<Parameters<typeof BrowserPanelView>[0]>(
  () => import('./browser/BrowserPanel.tsx').then(module => ({ default: module.BrowserPanel })),
  () => PANEL_COPY.browser,
  (_props, body) => <div className="browser-panel">{body}</div>,
)
export const LazyBrowserTabList = deferredComponent<Parameters<typeof BrowserTabListView>[0]>(
  () => import('./browser/BrowserTabList.tsx').then(module => ({ default: module.BrowserTabList })),
  () => PANEL_COPY.browser,
)
export const LazyDevicePanel = deferredComponent<Parameters<typeof DevicePanelView>[0]>(
  () => import('./device/DevicePanel.tsx').then(module => ({ default: module.DevicePanel })),
  () => PANEL_COPY.device,
  (_props, body) => <div className="device-panel">{body}</div>,
)

export function preloadPanel(key: PanelKey): void {
  if (key === 'changes') LazyChangesPanel.preload()
  else if (key === 'outputs') LazyGeneratedFilesPanel.preload()
  else if (key === 'delivery') LazyDeliveryPanel.preload()
  else if (key === 'browser') {
    LazyBrowserPanel.preload()
    LazyBrowserTabList.preload()
  } else if (key === 'device') LazyDevicePanel.preload()
  else if (key === 'terminal') preloadTerminal()
}
