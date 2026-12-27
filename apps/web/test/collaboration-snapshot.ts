import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
const time = '2026-12-24T12:00:00Z'
export const snapshot = (tasks: TaskSummary[], extra: Partial<AppSnapshot> = {}): AppSnapshot => ({
  instanceId: 'test-host',
  demo: true,
  hostName: 'local',
  device: {
    id: 'reader',
    name: 'Reader',
    current: true,
    listener: 'loopback-tcp',
    status: 'active',
    scopes: ['view', 'run'],
    dataScope: 'all',
    renewAfter: '',
    createdAt: time,
    lastSeenAt: time,
    credentialExpiresAt: '',
    fingerprint: '',
    pairedBy: { method: 'invitation' },
  },
  host: { hostId: 'local', devMode: false, presence: { status: 'unavailable' }, tls: null },
  tasks,
  approvals: [],
  ...extra,
})
