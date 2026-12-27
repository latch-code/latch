import type { AppSnapshot, DeviceScope } from '@latch-code/protocol'

/** A complete device projection for tests that vary permissions as well as chat ownership. */
export function agentSnapshot(scopes: DeviceScope[] = ['view', 'run']): AppSnapshot {
  const at = '2026-11-14T09:00:00.000Z'
  return {
    instanceId: 'instance',
    hostName: 'Mac',
    demo: true,
    host: { hostId: 'host', devMode: false, presence: { status: 'available' }, tls: null },
    device: {
      id: 'd1',
      name: 'Browser',
      status: 'active',
      listener: 'loopback-tcp',
      scopes,
      dataScope: 'all',
      fingerprint: '',
      createdAt: at,
      lastSeenAt: at,
      credentialExpiresAt: at,
      pairedBy: { method: 'invitation' },
      current: true,
      renewAfter: at,
    },
    tasks: [],
    approvals: [],
  }
}
