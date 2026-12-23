import type { ComputerSummary, HostReachability } from '@latch-code/protocol'

/**
 * What a person can still be reached through after closing this Mac, as the destination itself reports it. `unknown` is
 * an older Host that does not say: never shown as a failure, never as a pass.
 */
export type LidCheckState = 'ok' | 'missing' | 'unknown'
export type LidCheckId = 'stays' | 'relay' | 'phone' | 'alerts'

export interface LidCheckItem {
  id: LidCheckId
  state: LidCheckState
  /** Relay only: a profile exists but no control connection is up, which is repaired elsewhere than a missing one. */
  configured?: boolean
  /** Stays only, when missing: on at login but not lingering, or systemd could not be used or set up there. */
  service?: 'no-linger' | 'unavailable'
  /** Alerts only, when ok: nothing but a push channel stands behind it, and what a channel sends is its own setting. */
  channelOnly?: boolean
}

export interface LidCheck {
  items: LidCheckItem[]
  /** `ready` only when nothing is missing and nothing is unknown. */
  verdict: 'ready' | 'not-ready' | 'unknown'
}

/**
 * The checklist behind 合盖检查. Each item is one separate thing the person set up on the destination (not on this Mac):
 * its own background service, relay, phone pairing and alerts. A destination with all four still asks for approvals;
 * the check only says whether the ask can reach the person.
 */
export function lidCheck(input: {
  reachability: HostReachability | undefined
  /** Known only for a Linux computer this Mac manages over SSH. */
  systemdStatus?: ComputerSummary['systemdStatus']
}): LidCheck | undefined {
  const reach = input.reachability
  if (!reach) return undefined
  const items: LidCheckItem[] = []
  if (input.systemdStatus !== undefined) {
    // `skipped-external`: another program's unit keeps Latch running, which is the outcome this row is about.
    const stays = input.systemdStatus === 'enabled' || input.systemdStatus === 'skipped-external'
    items.push(
      stays
        ? { id: 'stays', state: 'ok' }
        : { id: 'stays', state: 'missing', service: input.systemdStatus === 'enabled-no-linger' ? 'no-linger' : 'unavailable' },
    )
  }
  items.push({
    id: 'relay',
    state: reach.relayConnected ? 'ok' : 'missing',
    ...(reach.relayConfigured && !reach.relayConnected ? { configured: true } : {}),
  })
  items.push({ id: 'phone', state: reach.phonePaired === undefined ? 'unknown' : reach.phonePaired ? 'ok' : 'missing' })
  // A push channel (Bark, ntfy, Webhook) reaches a phone without the app, so it stands in for lock-screen alerts.
  const alerts: LidCheckState =
    reach.phoneAlerts === true || reach.pushConfigured ? 'ok' : reach.phoneAlerts === undefined ? 'unknown' : 'missing'
  items.push({ id: 'alerts', state: alerts, ...(alerts === 'ok' && reach.phoneAlerts !== true ? { channelOnly: true } : {}) })
  const verdict = items.some(item => item.state === 'missing')
    ? 'not-ready'
    : items.some(item => item.state === 'unknown')
      ? 'unknown'
      : 'ready'
  return { items, verdict }
}
