import type { AppDataEvent, AppUpdatedEvent } from '@latch-code/protocol'
import { hostEvents, type HostSource } from './hostEvents.ts'

const documents = hostEvents<Pick<AppDataEvent, 'pluginId' | 'scope' | 'key' | 'version'>>()
const updates = hostEvents<string>()

/** SSE `app.data`: a plugin page's document changed. Only open page frames listen. */
export const onAppData = documents.on

/** Parses an `app.data` event of this Host instance and passes its whitelisted fields on. */
export function publishAppData(host: HostSource, data: string, instanceId: string | undefined): void {
  try {
    const event = JSON.parse(data) as Partial<AppDataEvent>
    if (
      event.type !== 'app.data'
      || event.instanceId !== instanceId
      || typeof event.pluginId !== 'string'
      || typeof event.scope !== 'string'
      || typeof event.key !== 'string'
      || !Number.isSafeInteger(event.version)
    )
      return
    documents.emit(host, { pluginId: event.pluginId, scope: event.scope, key: event.key, version: event.version! })
  } catch {
    /* A malformed event changes nothing. */
  }
}

/** SSE `app.updated`: a plugin's pages were applied, rolled back, turned on or off, or removed. */
export const onAppUpdated = updates.on

/** Parses an `app.updated` event of this Host instance; true when it was one, so the caller reads the snapshot again. */
export function publishAppUpdated(host: HostSource, data: string, instanceId: string | undefined): boolean {
  try {
    const event = JSON.parse(data) as Partial<AppUpdatedEvent>
    if (event.type !== 'app.updated' || event.instanceId !== instanceId || typeof event.pluginId !== 'string') return false
    updates.emit(host, event.pluginId)
    return true
  } catch {
    return false
  }
}
