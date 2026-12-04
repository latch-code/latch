import { useEffect, useState, type RefObject } from 'react'
import { InlineNotice } from '@latch-code/ui'
import { defineCopy, useLocale } from '../core/i18n.ts'
import type { NotificationPreferences } from '../core/shell.ts'
import {
  effectiveSwitches,
  NotificationSwitches,
  NotificationTools,
  useNotificationPreferences,
} from '../settings/NotificationSettings.tsx'

const COPY = defineCopy({ title: '需要你时提醒你' }, { title: 'Get notified when you’re needed' })

/** What 「继续」 does on this step before it moves on; false keeps the flow here. */
export type StepCommit = () => Promise<boolean>
type Switches = Pick<NotificationPreferences, 'completion' | 'approval' | 'title'>

/**
 * Step 3: the notification switches from 设置 › 通用, shown as they will act. Changing them here only changes what
 * 「继续」 saves; 「稍后设置」 saves nothing, so the first background event still turns them on by itself.
 */
export function NotificationStep({ deviceId, commit }: { deviceId: string; commit: RefObject<StepCommit | null> }) {
  useLocale()
  const { api, value, desktop, error, save, disabled, caption, scope } = useNotificationPreferences(deviceId)
  const [draft, setDraft] = useState<Switches | null>(null)
  const shown = draft ?? (value ? effectiveSwitches(value, desktop) : null)
  useEffect(() => {
    commit.current = async () => {
      if (!api || !value || !shown || disabled) return true
      // A failed save says so on this step and keeps the flow here.
      return save(shown)
    }
    return () => {
      commit.current = null
    }
  })
  return (
    <>
      <h1 className="onboarding-title">{COPY.title}</h1>
      {shown && (
        <div className="onboarding-list onboarding-switches">
          <NotificationSwitches value={shown} disabled={disabled} onChange={setDraft} />
        </div>
      )}
      {(caption ?? scope) && <p className="onboarding-caption">{caption ?? scope}</p>}
      {desktop && <NotificationTools />}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </>
  )
}
