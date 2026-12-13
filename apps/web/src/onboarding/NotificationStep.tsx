import { useEffect, useRef, useState, type RefObject } from 'react'
import { InlineNotice } from '@latch-code/ui'
import { defineCopy, useLocale } from '../core/i18n.ts'
import {
  effectiveSwitches,
  NotificationSwitches,
  NotificationTools,
  useNotificationPreferences,
  type NotificationSwitchesValue,
} from '../settings/NotificationSettings.tsx'

const COPY = defineCopy({ title: '需要你时提醒你' }, { title: 'Get notified when you’re needed' })

/** What 「继续」 does on this step before it moves on; false keeps the flow here. */
export type StepCommit = () => Promise<boolean>

/**
 * Step 3: the notification switches from 设置 › 通用, shown as they will act. A change is saved at once, as in
 * settings, whichever button leaves the step; 「继续」 also saves them untouched, while 「稍后设置」 without a change
 * saves nothing, so the first background event still turns them on by itself.
 */
export function NotificationStep({ deviceId, commit }: { deviceId: string; commit: RefObject<StepCommit | null> }) {
  useLocale()
  const { api, value, desktop, error, save, disabled, caption, scope } = useNotificationPreferences(deviceId)
  const [draft, setDraft] = useState<NotificationSwitchesValue | null>(null)
  const latest = useRef(0)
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
          <NotificationSwitches
            value={shown}
            disabled={disabled}
            onChange={next => {
              setDraft(next)
              const mine = ++latest.current
              // The saved value replaces the draft; a failed save shows its line and the switches go back to what is saved.
              void save(next).finally(() => {
                if (latest.current === mine) setDraft(null)
              })
            }}
          />
        </div>
      )}
      {(caption ?? scope) && <p className="onboarding-caption">{caption ?? scope}</p>}
      {desktop && <NotificationTools />}
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </>
  )
}
