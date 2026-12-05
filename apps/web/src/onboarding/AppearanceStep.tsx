import { defineCopy, useLocale } from '../core/i18n.ts'
import { setPreference, usePreferences } from '../preferences.ts'
import { AccentTiles } from '../settings/AppearanceTiles.tsx'
import { ThemeTiles } from '../settings/GeneralSettings.tsx'

const COPY = defineCopy({ title: '选一个外观' }, { title: 'Choose a look' })

/** Step 2: the theme and accent tiles from 设置 › 外观, applied as they are chosen. */
export function AppearanceStep() {
  useLocale()
  const preferences = usePreferences()
  return (
    <>
      <h1 className="onboarding-title">{COPY.title}</h1>
      <div className="onboarding-appearance">
        <ThemeTiles value={preferences.theme} onValueChange={value => setPreference('theme', value)} />
        <AccentTiles value={preferences.accent} onValueChange={value => setPreference('accent', value)} />
      </div>
    </>
  )
}
