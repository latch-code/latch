import { z } from 'zod'
import { INTERVAL_HOURS, type AutomationSchedule } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'

const time = z.string().regex(/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u)
const intervalHours = z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(6), z.literal(12)])
/** The scheduler's own schema of when a schedule runs: what `automations.json` stores and a proposed plan is checked against. */
export const scheduleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('interval'), hours: intervalHours, time }),
  z.strictObject({ kind: z.literal('daily'), time }),
  z.strictObject({ kind: z.literal('weekdays'), time }),
  z.strictObject({ kind: z.literal('weekly'), day: z.number().int().min(0).max(6), time }),
])

const TIME = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MINUTE = 60_000
/** Coarse enough to skip most of a week cheaply, fine enough that no day-long gap can hide inside a step. */
const STEP = 15 * MINUTE
const HORIZON = 9 * 24 * 60 * MINUTE

function assertSchedule(schedule: AutomationSchedule): void {
  if (
    !TIME.test(schedule.time)
    || (schedule.kind === 'weekly' && !(Number.isInteger(schedule.day) && schedule.day >= 0 && schedule.day <= 6))
    || (schedule.kind === 'interval' && !INTERVAL_HOURS.includes(schedule.hours))
  )
    throw new AppError(400, 'automation-schedule-invalid', '请选择有效的时间。')
}

interface Local {
  date: string
  weekday: number
  hour: string
  time: string
}

function reader(timeZone: string): (at: number) => Local {
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    })
  } catch {
    throw new AppError(409, 'automation-time-zone', '无法读取这台电脑的时区。')
  }
  return at => {
    const parts = format.formatToParts(at),
      get = (name: string) => parts.find(part => part.type === name)?.value ?? ''
    return {
      date: `${get('year')}-${get('month')}-${get('day')}`,
      weekday: WEEKDAYS.indexOf(get('weekday')),
      hour: get('hour'),
      time: `${get('hour')}:${get('minute')}`,
    }
  }
}

function hourMatches(schedule: AutomationSchedule, localHour: string): boolean {
  if (schedule.kind === 'interval') return Number(localHour) % schedule.hours === Number(schedule.time.slice(0, 2)) % schedule.hours
  return localHour === schedule.time.slice(0, 2)
}

function timeMatches(schedule: AutomationSchedule, local: Local): boolean {
  if (schedule.kind === 'interval') return hourMatches(schedule, local.hour) && local.time.slice(3, 5) === schedule.time.slice(3, 5)
  return local.time === schedule.time
}

function due(schedule: AutomationSchedule, local: Local, lastSlot: string | undefined): boolean {
  if (schedule.kind === 'interval') return lastSlot === undefined || `${local.date}T${local.time}` > lastSlot
  if (lastSlot !== undefined && local.date <= lastSlot) return false
  if (schedule.kind === 'weekdays') return local.weekday >= 1 && local.weekday <= 5
  if (schedule.kind === 'weekly') return local.weekday === schedule.day
  return true
}

/** The local date of a moment, which an attempt records so a repeated wall time cannot run twice that day. */
export function scheduleDate(at: number, timeZone: string): string {
  return reader(timeZone)(at).date
}

/** The local date (or `YYYY-MM-DDTHH:MM` slot for `interval`), so a DST fallback repeated wall time runs at most once. */
export function scheduleSlot(schedule: AutomationSchedule, at: number, timeZone: string): string {
  const local = reader(timeZone)(at)
  return schedule.kind === 'interval' ? `${local.date}T${local.time}` : local.date
}

/**
 * The next run after `after`, in `timeZone`. Searches real time rather than doing calendar arithmetic, so a time a clock
 * change skips simply has no run that day and a repeated one runs at its first occurrence.
 */
export function nextRun(schedule: AutomationSchedule, after: number, timeZone: string, lastDate?: string): string {
  assertSchedule(schedule)
  const read = reader(timeZone),
    start = Math.floor(after / MINUTE) * MINUTE
  let previous = read(start)
  for (let edge = start + STEP; edge < start + HORIZON; edge += STEP) {
    const current = read(edge)
    if (
      (hourMatches(schedule, previous.hour) || hourMatches(schedule, current.hour))
      && (due(schedule, previous, lastDate) || due(schedule, current, lastDate))
    )
      for (let at = edge - STEP + MINUTE; at <= edge; at += MINUTE) {
        const local = read(at)
        if (timeMatches(schedule, local) && due(schedule, local, lastDate)) return new Date(at).toISOString()
      }
    previous = current
  }
  throw new AppError(409, 'automation-schedule-invalid', '无法计算下一次运行时间。')
}
