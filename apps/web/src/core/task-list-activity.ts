import { waitKindOf, type AppSnapshot, type ChangeEvent, type RunLive } from '@latch-code/protocol'
import { parseDuration, parseTime } from './hostClock.ts'
import { placeTask } from './projection.ts'
import { structuralShare } from './structuralShare.ts'

const ACTIVITY_UPDATE_FIELDS = new Set(['baseRevision', 'live', 'updatedAt', 'usage'])
const LIST_LIVE_FIELDS = new Set([
  'runId',
  'activity',
  'since',
  'queued',
  'queuedFor',
  'harnessQueue',
  'runStartedAt',
  'runWaitMs',
  'runWaitingSince',
  'lastEventAt',
  'lastOutputAt',
  'silenceThresholdMs',
  'silent',
  'unrecognized',
])
const USAGE_FIELDS = new Set(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'])
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const onlyFields = (value: Record<string, unknown>, fields: ReadonlySet<string>) => Object.keys(value).every(key => fields.has(key))
const isTime = (value: unknown): boolean => parseTime(value) !== undefined
const optionalTime = (value: unknown): boolean => value === undefined || isTime(value)
const optionalDuration = (value: unknown): boolean => value === undefined || parseDuration(value) !== undefined
const optionalFlag = (value: unknown): boolean => value === undefined || value === true
const backgroundPhase = (activity: unknown): boolean => activity === 'model' || activity === 'tool' || activity === 'command'

function listLive(value: unknown): value is RunLive {
  if (
    !record(value)
    || !onlyFields(value, LIST_LIVE_FIELDS)
    || typeof value.runId !== 'string'
    || value.runId.length === 0
    || value.runId.length > 256
    || !backgroundPhase(value.activity)
    || !isTime(value.since)
    || !isTime(value.lastEventAt)
    || !optionalTime(value.runStartedAt)
    || !optionalTime(value.runWaitingSince)
    || !optionalTime(value.lastOutputAt)
    || !optionalDuration(value.runWaitMs)
    || !optionalDuration(value.silenceThresholdMs)
    || !optionalFlag(value.silent)
    || !optionalFlag(value.queued)
    || (value.queuedFor !== undefined && typeof value.queuedFor !== 'string')
    || (value.harnessQueue !== undefined && (!record(value.harnessQueue) || Object.keys(value.harnessQueue).length !== 0))
  )
    return false
  const request = value.unrecognized
  return (
    request === undefined
    || (record(request)
      && Object.keys(request).length === 2
      && typeof request.count === 'number'
      && Number.isSafeInteger(request.count)
      && request.count > 0
      && isTime(request.at))
  )
}

function validUsage(value: unknown): boolean {
  return (
    value === undefined
    || (record(value)
      && onlyFields(value, USAGE_FIELDS)
      && parseDuration(value.inputTokens) !== undefined
      && parseDuration(value.outputTokens) !== undefined
      && Object.values(value).every(amount => parseDuration(amount) !== undefined))
  )
}

/** Apply a phase update to a row already owned by the listing, leaving its authoritative revision alone. */
export function mergeTaskActivity(snapshot: AppSnapshot, event: ChangeEvent): AppSnapshot | undefined {
  const update = event.activityUpdate
  if (
    !record(update)
    || !onlyFields(update, ACTIVITY_UPDATE_FIELDS)
    || event.instanceId !== snapshot.instanceId
    || typeof event.sessionId !== 'string'
    || snapshot.tasksComplete !== true
    || snapshot.revision === undefined
    || !Number.isSafeInteger(snapshot.revision)
    || !Number.isSafeInteger(update.baseRevision)
    || update.baseRevision < 0
    || update.baseRevision > snapshot.revision
    || event.revision <= snapshot.revision
    || !isTime(update.updatedAt)
    || !listLive(update.live)
    || !validUsage(update.usage)
  )
    return undefined
  const index = snapshot.tasks.findIndex(task => task.id === event.sessionId)
  const listed = snapshot.tasks[index]
  if (
    listed?.status !== 'running'
    || !listed.live
    || !backgroundPhase(listed.live.activity)
    || listed.live.runId !== update.live.runId
    || (listed.runId !== undefined && listed.runId !== update.live.runId)
    || listed.board?.group === 'attention'
    || waitKindOf(listed) !== undefined
    || waitKindOf({ ...listed, live: update.live }) !== undefined
  )
    return undefined
  const { usage: _usage, ...summary } = listed
  const next = structuralShare(listed, {
    ...summary,
    updatedAt: update.updatedAt,
    live: update.live,
    ...(update.usage ? { usage: update.usage } : {}),
  })
  if (next === listed) return snapshot
  return { ...snapshot, tasks: placeTask(snapshot.tasks, next, index) }
}
