import { deferredComponent } from '../../components/DeferredContent.tsx'
import { defineCopy } from '../../core/i18n.ts'
import type { TerminalPanel as TerminalPanelView, TerminalScreen as TerminalScreenView } from './TerminalPanel.tsx'

const COPY = defineCopy({ terminal: '终端' }, { terminal: 'Terminal' })

export const LazyTerminalPanel = deferredComponent<Parameters<typeof TerminalPanelView>[0]>(
  () => import('./TerminalPanel.tsx').then(module => ({ default: module.TerminalPanel })),
  () => COPY.terminal,
)

export const LazyTerminalScreen = deferredComponent<Parameters<typeof TerminalScreenView>[0]>(
  () => import('./TerminalPanel.tsx').then(module => ({ default: module.TerminalScreen })),
  () => COPY.terminal,
)

let xtermPreload: Promise<unknown> | undefined

export function preloadTerminal(): void {
  LazyTerminalPanel.preload()
  xtermPreload ??= Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit'), import('@xterm/xterm/css/xterm.css')]).catch(() => {
    xtermPreload = undefined
  })
}
