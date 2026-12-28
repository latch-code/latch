import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { ChartNoAxesColumn } from 'lucide-react'
import { IconButton } from '@latch-code/ui'
import { currentShell } from '../core/shell.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import { openUsage, useStageUsage } from './surface.ts'
import { preloadUsageSurface } from './UsageSurface.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    title: '额度与用量',
  },
  {
    title: 'Limits and usage',
  },
)

/**
 * The one global way to 额度与用量 (every Harness's limits, every service's use), with its shortcut in its tooltip: an
 * icon in the sidebar's foot beside 设置, the rail, the top bar or a phone's home. It shows the computer on stage's.
 * Opened by a click, never by hover.
 */
export function UsageEntry({ tipSide }: { tipSide?: 'top' | 'bottom' | 'right' | undefined } = {}) {
  useLocale()
  useShortcutBindings()
  const { api, open } = useStageUsage()
  const keys = shortcutKeys('usage', currentShell() !== null) ?? undefined
  return (
    <IconButton
      className="usage-entry"
      label={COPY.title}
      icon={ChartNoAxesColumn}
      tipSide={tipSide}
      shortcut={keys}
      aria-haspopup="dialog"
      aria-expanded={open}
      onPointerEnter={preloadUsageSurface}
      onFocus={preloadUsageSurface}
      onClick={() => {
        openUsage(api, { view: 'limits' })
      }}
    />
  )
}
