import type { TaskStatus, TokenUsage } from '@latch-code/protocol'
import { currentLocale, defineCopy, formatNumber } from './core/i18n.ts'

export const statusLabels: Record<TaskStatus, string> = defineCopy<Record<TaskStatus, string>>(
  {
    idle: '已完成',
    running: '运行中',
    'waiting-approval': '待批准',
    cancelled: '已停止',
    failed: '失败',
    interrupted: '已中断',
  },
  {
    idle: 'Done',
    running: 'Running',
    'waiting-approval': 'Awaiting approval',
    cancelled: 'Stopped',
    failed: 'Failed',
    interrupted: 'Interrupted',
  },
)

/** The words of times, sizes and token counts, in the page's language. */
const TIME_COPY = defineCopy(
  {
    justNow: '刚刚',
    minutes: (n: number) => `${n} 分钟`,
    hours: (n: number) => `${n} 小时`,
    yesterday: '昨天',
    days: (n: number) => `${n} 天`,
    lastWeek: '上周',
    seconds: (n: string) => `${n} 秒`,
    minutesSeconds: (m: number, s: number) => `${m} 分 ${s} 秒`,
    hoursMinutes: (h: number, m: number) => `${h} 小时 ${m} 分`,
    yesterdayAt: (clock: string) => `昨天 ${clock}`,
    todayAt: (clock: string) => clock,
    tomorrowAt: (clock: string) => `明天 ${clock}`,
    dayAt: (day: string, clock: string) => `${day} ${clock}`,
    input: '输入',
    output: '输出',
    cacheRead: '缓存读取',
    cacheWrite: '缓存写入',
    reasoning: '推理',
  },
  {
    justNow: 'now',
    minutes: (n: number) => `${n} min`,
    hours: (n: number) => `${n} h`,
    yesterday: 'yesterday',
    days: (n: number) => `${n} d`,
    lastWeek: 'last week',
    seconds: (n: string) => `${n} s`,
    minutesSeconds: (m: number, s: number) => `${m} min ${s} s`,
    hoursMinutes: (h: number, m: number) => `${h} h ${m} min`,
    yesterdayAt: (clock: string) => `Yesterday ${clock}`,
    todayAt: (clock: string) => `at ${clock}`,
    tomorrowAt: (clock: string) => `tomorrow at ${clock}`,
    dayAt: (day: string, clock: string) => `on ${day} at ${clock}`,
    input: 'In',
    output: 'Out',
    cacheRead: 'cache read',
    cacheWrite: 'cache write',
    reasoning: 'reasoning',
  },
)

export const isActive = (status: TaskStatus | undefined) => status === 'running' || status === 'waiting-approval'

function parse(value: string): number | null {
  const time = Date.parse(value)
  return Number.isNaN(time) ? null : time
}

const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
const pad = (value: number) => value.toString().padStart(2, '0')

/** Compact sidebar time: "刚刚", "5 分钟", "3 小时", "昨天", "4 天", "上周", "10/23", "2025/10/23" (English: now, 5 min…). */
export function relativeTime(value: string, now = new Date()): string {
  const time = parse(value)
  if (time === null) return ''
  const elapsed = now.getTime() - time
  if (elapsed < 60_000) return TIME_COPY.justNow
  if (elapsed < 3_600_000) return TIME_COPY.minutes(Math.floor(elapsed / 60_000))
  const days = Math.round((startOfDay(now) - startOfDay(new Date(time))) / 86_400_000)
  if (days <= 0) return TIME_COPY.hours(Math.floor(elapsed / 3_600_000))
  if (days === 1) return TIME_COPY.yesterday
  if (days < 7) return TIME_COPY.days(days)
  if (days < 14) return TIME_COPY.lastWeek
  const date = new Date(time)
  const day = `${pad(date.getMonth() + 1)}/${pad(date.getDate())}`
  return date.getFullYear() === now.getFullYear() ? day : `${date.getFullYear()}/${day}`
}

export function dateTime(value: string): string {
  const time = parse(value)
  if (time === null) return ''
  return new Date(time).toLocaleString(currentLocale(), {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

/** Token counts: 850, 9.1k, 12.4k, 124k, 1.2M, 1.769B, 1T. Tooltips give the exact number (`exactTokens`). */
export function formatTokens(value: number): string {
  if (value < 1000) return `${value}`
  if (value < 99_950) return `${Math.round(value / 100) / 10}k`
  if (value < 999_500) return `${Math.round(value / 1000)}k`
  // Round before choosing the next suffix so the boundary never reads 1000M or 1000B.
  const tenthsOfMillion = Math.round(value / 100_000)
  if (tenthsOfMillion < 10_000) return `${tenthsOfMillion / 10}M`
  const millions = Math.round(value / 1_000_000)
  if (millions < 1_000_000) return `${millions / 1000}B`
  return `${Math.round(value / 1_000_000_000) / 1000}T`
}

export const exactTokens = (value: number): string => formatNumber(value)

// A formatter is expensive to build and this runs on every render of the session's details.
const currencies = new Map<string, Intl.NumberFormat>()
/** An amount in its currency; building throws on a code that is not a currency, as `format` did inline. */
export function currencyAmount(amount: number, currency: string): string {
  const locale = currentLocale()
  const key = `${locale}:${currency}`
  let format = currencies.get(key)
  if (!format) {
    format = new Intl.NumberFormat(locale, { style: 'currency', currency })
    if (currencies.size >= 16) currencies.clear()
    currencies.set(key, format)
  }
  return format.format(amount)
}

/** A token count with its unit, abbreviated: 「850 tokens」, 「12.4k tokens」. Every count on screen carries the unit. */
export const tokenAmount = (value: number): string => `${formatTokens(value)} tokens`

/** 「输入 12.4k tokens」 and 「输出 3.1k tokens」: tokens in words, never arrows, each with its unit. */
export function tokenParts(usage: TokenUsage): [string, string] {
  return [`${TIME_COPY.input} ${tokenAmount(usage.inputTokens)}`, `${TIME_COPY.output} ${tokenAmount(usage.outputTokens)}`]
}

/** 「输入 12.4k tokens · 输出 3.1k tokens」. */
export const tokenText = (usage: TokenUsage): string => tokenParts(usage).join(' · ')

/**
 * The exact counts, with the cache and reasoning parts when the Host reported them for every step counted:
 * 「输入 12,400 tokens（缓存读取 8,000 · 缓存写入 1,200）」 and 「输出 3,100 tokens（推理 1,000）」.
 */
export function tokenLines(usage: TokenUsage): [string, string] {
  const parts = (items: Array<[string, number | undefined]>) => {
    const known = items.filter((item): item is [string, number] => typeof item[1] === 'number')
    return known.length ? `（${known.map(([name, value]) => `${name} ${exactTokens(value)}`).join(' · ')}）` : ''
  }
  return [
    `${TIME_COPY.input} ${exactTokens(usage.inputTokens)} tokens${parts([
      [TIME_COPY.cacheRead, usage.cacheReadTokens],
      [TIME_COPY.cacheWrite, usage.cacheWriteTokens],
    ])}`,
    `${TIME_COPY.output} ${exactTokens(usage.outputTokens)} tokens${parts([[TIME_COPY.reasoning, usage.reasoningTokens]])}`,
  ]
}

/** Sums usage the way the Host does: a part survives only when every summed item reported it. */
export function sumUsage(items: TokenUsage[]): TokenUsage | undefined {
  if (items.length === 0) return undefined
  const sum: TokenUsage = { inputTokens: 0, outputTokens: 0 }
  for (const item of items) {
    sum.inputTokens += item.inputTokens
    sum.outputTokens += item.outputTokens
  }
  for (const part of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const) {
    if (items.every(item => typeof item[part] === 'number')) sum[part] = items.reduce((total, item) => total + (item[part] ?? 0), 0)
  }
  return sum
}

/**
 * A duration: under a second it is not worth saying (undefined); then 「2.4 秒」 (one decimal while settled under ten
 * seconds, whole seconds while it still counts), 「12 秒」, 「1 分 5 秒」, 「1 小时 2 分」.
 */
export function formatDuration(ms: number, live = false): string | undefined {
  if (!Number.isFinite(ms) || ms < 1000) return undefined
  if (ms < 10_000) return TIME_COPY.seconds(live ? `${Math.floor(ms / 1000)}` : (Math.floor(ms / 100) / 10).toFixed(1).replace(/\.0$/, ''))
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return TIME_COPY.seconds(`${seconds}`)
  if (seconds < 3600) return TIME_COPY.minutesSeconds(Math.floor(seconds / 60), seconds % 60)
  return TIME_COPY.hoursMinutes(Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60))
}

const calendarDays = new Map<string, string>()
/**
 * A calendar day in the page's language: 「10月3日」, 「2025年10月3日」 / "Oct 3", "Oct 3, 2025". Every message's time
 * writes one each time its row is drawn and most share a day, so the words are kept by local date; the platform's
 * formatter costs far more than the rest of a row.
 */
const calendarDay = (date: Date, withYear: boolean) => {
  const locale = currentLocale()
  const key = `${locale} ${withYear} ${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
  const known = calendarDays.get(key)
  if (known !== undefined) return known
  const words = date.toLocaleDateString(locale, {
    ...(withYear ? { year: 'numeric' } : {}),
    month: locale === 'en' ? 'short' : 'long',
    day: 'numeric',
  })
  if (calendarDays.size >= 256) calendarDays.clear()
  calendarDays.set(key, words)
  return words
}
const weekdays = new Map<string, string>()
const weekday = (date: Date) => {
  const key = `${currentLocale()} ${date.getDay()}`
  const known = weekdays.get(key)
  if (known !== undefined) return known
  const words = date.toLocaleDateString(currentLocale(), { weekday: 'short' })
  weekdays.set(key, words)
  return words
}
export const clock = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}`
/** Calendar days from `then` to `now`, by the local calendar. */
export const daysBetween = (then: Date, now: Date) => Math.round((startOfDay(now) - startOfDay(then)) / 86_400_000)

/** Conversation lists with a dedicated date column show the local time today, then a calendar date. */
export function conversationDate(iso: string, now: Date): string {
  const at = parse(iso)
  if (at === null) return ''
  const date = new Date(at)
  const days = daysBetween(date, now)
  if (days <= 0) return clock(date)
  if (days === 1) return TIME_COPY.yesterday
  return calendarDay(date, date.getFullYear() !== now.getFullYear())
}

/** When a message was sent: 「14:32」 today, 「昨天 14:32」, 「10月3日 14:32」 this year, 「2025年10月3日 14:32」 earlier. */
export function messageTime(at: number, now: number): string {
  const date = new Date(at)
  const today = new Date(now)
  const days = daysBetween(date, today)
  if (days <= 0) return clock(date)
  if (days === 1) return TIME_COPY.yesterdayAt(clock(date))
  return `${calendarDay(date, date.getFullYear() !== today.getFullYear())} ${clock(date)}`
}

/** When something will go by itself, as a word of its button or row: 「14:31」 today, 「明天 03:00」, 「1月6日 09:00」. */
export function dueTime(at: number, now: number): string {
  const date = new Date(at)
  const today = new Date(now)
  const days = daysBetween(date, today)
  if (days === 0) return TIME_COPY.todayAt(clock(date))
  if (days === -1) return TIME_COPY.tomorrowAt(clock(date))
  return TIME_COPY.dayAt(calendarDay(date, date.getFullYear() !== today.getFullYear()), clock(date))
}

/** A day and a time with seconds, the year only when it is not this one: 「10月25日 14:31:05」, 「2025年10月3日 09:00:12」. */
export function dayClockTime(at: number, now: number): string {
  const date = new Date(at)
  return `${calendarDay(date, date.getFullYear() !== new Date(now).getFullYear())} ${clock(date)}:${pad(date.getSeconds())}`
}

/** Whether two times fall on the same local day. */
export function sameDay(a: number, b: number): boolean {
  return daysBetween(new Date(a), new Date(b)) === 0
}

/** The full time for a tooltip or `<time title>`: 「2026年10月24日 周五 14:32:07」. */
export function absoluteTime(at: number): string {
  const date = new Date(at)
  return `${calendarDay(date, true)} ${weekday(date)} ${clock(date)}:${pad(date.getSeconds())}`
}

/** A time of day with seconds, for start and end lines: 「14:32:07」. */
export const clockTime = (at: number): string => {
  const date = new Date(at)
  return `${clock(date)}:${pad(date.getSeconds())}`
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
}

/** Keeps both ends of a path visible: "/Users/me/…/project/src". */
export function middleEllipsis(text: string, max = 48): string {
  if (text.length <= max) return text
  const keep = max - 1
  const head = Math.ceil(keep * 0.4)
  return `${text.slice(0, head)}…${text.slice(text.length - (keep - head))}`
}

/**
 * The longest form of a path that fits `width` (in the units `measure` returns): the whole path, or its start, one
 * ellipsis and its last segment whole (「/private/var/fol…/latch-app」). Undefined when not even the ellipsis and the
 * last segment fit, so the caller cuts the end instead.
 */
export function middleFit(text: string, width: number, measure: (value: string) => number): string | undefined {
  if (measure(text) <= width) return text
  const trimmed = text.length > 1 ? text.replace(/[\\/]+$/, '') : text
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  const tail = at > 0 ? trimmed.slice(at) : trimmed
  if (measure(`…${tail}`) > width) return undefined
  let low = 0
  let high = Math.max(0, trimmed.length - tail.length)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (measure(`${trimmed.slice(0, middle)}…${tail}`) <= width) low = middle
    else high = middle - 1
  }
  return `${trimmed.slice(0, low)}…${tail}`
}

/** A file's size: 「512 B」, 「12 KB」, 「1.8 MB」, 「1.2 GB」. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.ceil(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1).replace(/\.0$/u, '')} MB`
  return `${(bytes / 1024 ** 3).toFixed(1).replace(/\.0$/u, '')} GB`
}

export function basename(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  return trimmed.slice(Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1) || trimmed || path
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

export type ArgumentView = { kind: 'empty' } | { kind: 'entries'; entries: Array<[string, string]> } | { kind: 'text'; text: string }

/** Tool arguments as a key–value list; `{}` and blanks become "无参数" instead of an empty box. */
const ARGUMENT_VIEW_CACHE_LIMIT = 512
const ARGUMENT_VIEW_MAX_CHARS = 16_384
const EMPTY_ARGUMENT_VIEW: ArgumentView = { kind: 'empty' }
const argumentViewCache = new Map<string, ArgumentView>()

export function argumentView(text: string | undefined): ArgumentView {
  const trimmed = text?.trim() ?? ''
  if (!trimmed || trimmed === '{}' || trimmed === 'null') return EMPTY_ARGUMENT_VIEW
  if (trimmed.length <= ARGUMENT_VIEW_MAX_CHARS) {
    const cached = argumentViewCache.get(trimmed)
    if (cached !== undefined) return cached
  }
  let view: ArgumentView = { kind: 'text', text: trimmed }
  try {
    const value: unknown = JSON.parse(trimmed)
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const entries = Object.entries(value).map(([key, item]): [string, string] => [
        key,
        typeof item === 'string'
          ? item
          : // A list of sentences (Codex's `grants`) reads as lines, not as JSON.
            Array.isArray(item) && item.length > 0 && item.every(line => typeof line === 'string')
            ? item.join('\n')
            : JSON.stringify(item, null, 2),
      ])
      view = entries.length === 0 ? EMPTY_ARGUMENT_VIEW : { kind: 'entries', entries }
    }
  } catch {
    /* Plain-text arguments are shown as written. */
  }
  if (trimmed.length <= ARGUMENT_VIEW_MAX_CHARS) {
    argumentViewCache.set(trimmed, view)
    if (argumentViewCache.size > ARGUMENT_VIEW_CACHE_LIMIT) {
      const oldest = argumentViewCache.keys().next().value
      if (oldest !== undefined) argumentViewCache.delete(oldest)
    }
  }
  return view
}

/** Short device glyph choice from the name the user gave it. */
export function looksLikePhone(name: string): boolean {
  return /手机|phone|android|ipad|pad|平板/i.test(name)
}
