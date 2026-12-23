import { randomUUID } from 'node:crypto'
import type { TaskDetail } from '@latch-code/protocol'
import { describe, expect, it, vi } from 'vitest'
import { TRAFFIC_BUCKETS, TrafficMeter, type TrafficSummary } from '../src/traffic.ts'
import { startTestHost } from './helpers/host.ts'

function clock(start = Date.parse('2026-10-25T08:00:00.000Z')) {
  const state = { now: start }
  return { state, now: () => state.now }
}

describe('traffic meter', () => {
  it('sorts frames into size buckets per kind, with one more bucket for anything larger', () => {
    const meter = new TrafficMeter()
    const stream = meter.stream('loopback-tcp')
    for (const bytes of [10, 256, 257, 4096, 5_000, 4_194_304, 4_194_305]) meter.frame(stream, 'task-state', bytes, 'task-a')
    const { kinds, buckets } = meter.summary()
    expect(buckets).toEqual([...TRAFFIC_BUCKETS])
    expect(kinds['task-state']).toEqual({
      count: 7,
      bytes: 10 + 256 + 257 + 4096 + 5_000 + 4_194_304 + 4_194_305,
      histogram: [2, 1, 1, 1, 0, 0, 0, 1, 1],
    })
    expect(kinds.refresh).toEqual({ count: 0, bytes: 0, histogram: Array.from({ length: TRAFFIC_BUCKETS.length + 1 }, () => 0) })
  })

  it('counts bytes per session over all connections and per connection, heartbeats included', () => {
    const time = clock()
    const meter = new TrafficMeter(time.now)
    const phone = meter.stream('tailnet-tls')
    const desktop = meter.stream('unix')
    meter.frame(phone, 'task-state', 1000, 'task-a')
    meter.frame(desktop, 'task-state', 1000, 'task-a')
    meter.frame(desktop, 'tasks-invalidated', 80, 'task-b')
    meter.frame(phone, 'refresh', 60)
    meter.frame(phone, 'heartbeat', 13)
    meter.waitForDrain(phone)
    meter.waitForDrain(phone)
    meter.response('detail', 5000, 30.04, 'task-a')
    meter.response('detail', 0, 10, 'task-a')
    meter.responseFinished('detail', 45)
    meter.response('snapshot', 9000, 12)
    meter.slowRead()
    time.state.now += 60_000
    meter.close(phone, 'backpressure', 500, 2_010, 1_900)
    meter.close(phone, 'peer-closed')
    meter.waitForDrain(phone)
    const summary = meter.summary()
    expect(summary.since).toBe('2026-10-25T08:00:00.000Z')
    expect(summary.at).toBe('2026-10-25T08:01:00.000Z')
    expect(summary.sessions).toEqual([
      { sessionId: 'task-a', frames: 2, frameBytes: 2000, details: 2, detailBytes: 5000, detailMs: 40, detailMaxMs: 30 },
      { sessionId: 'task-b', frames: 1, frameBytes: 80, details: 0, detailBytes: 0, detailMs: 0, detailMaxMs: 0 },
    ])
    expect(summary.connections).toEqual([
      {
        id: 2,
        listener: 'unix',
        openedAt: '2026-10-25T08:00:00.000Z',
        frames: 2,
        bytes: 1080,
        heartbeats: 0,
        maxFrameBytes: 1000,
        drainWaits: 0,
      },
      {
        id: 1,
        listener: 'tailnet-tls',
        openedAt: '2026-10-25T08:00:00.000Z',
        closedAt: '2026-10-25T08:01:00.000Z',
        closeReason: 'backpressure',
        pendingBytesAtClose: 500,
        stallMsAtClose: 2_010,
        loopLateMsAtClose: 1_900,
        frames: 3,
        bytes: 1073,
        heartbeats: 1,
        maxFrameBytes: 1000,
        drainWaits: 2,
      },
    ])
    expect(summary.slowReads).toBe(1)
    expect(summary.kinds.snapshot).toMatchObject({ count: 1, bytes: 9000, ms: 12, maxMs: 12, finished: 0 })
    expect(summary.kinds.detail).toMatchObject({ count: 2, ms: 40, maxMs: 30, finished: 1, finishedMs: 45, finishedMaxMs: 45 })
    expect(summary.kinds.heartbeat).toMatchObject({ count: 1, bytes: 13 })
  })

  it('keeps at most 1000 sessions and 100 closed connections, dropping the least recent', () => {
    const meter = new TrafficMeter()
    const stream = meter.stream('unix')
    for (let index = 0; index < 1001; index++) meter.frame(stream, 'task-state', 1, `task-${index}`)
    meter.frame(stream, 'task-state', 1, 'task-0')
    const ids = meter.summary().sessions.map(session => session.sessionId)
    expect(ids).toHaveLength(1000)
    expect(ids).toContain('task-0')
    expect(ids).not.toContain('task-1')
    for (let index = 0; index < 120; index++) meter.close(meter.stream('loopback-tcp'), 'peer-closed')
    const connections = meter.summary().connections
    expect(connections).toHaveLength(101)
    expect(connections[0]).toMatchObject({ id: 1, listener: 'unix' })
    expect(connections[0]?.closedAt).toBeUndefined()
    expect(connections[1]).toMatchObject({ id: 121 })
    expect(connections.at(-1)).toMatchObject({ id: 22 })
  })

  it('returns a copy, so a caller cannot change the counters', () => {
    const meter = new TrafficMeter()
    meter.response('snapshot', 10, 1)
    const first = meter.summary()
    first.kinds.snapshot.count = 99
    first.kinds.snapshot.histogram[0] = 99
    expect(meter.summary().kinds.snapshot).toMatchObject({ count: 1, histogram: [1, 0, 0, 0, 0, 0, 0, 0, 0] })
  })

  it('counts negotiated append frames separately while retaining per-session and per-connection totals', () => {
    const meter = new TrafficMeter(),
      connection = meter.stream('unix')
    meter.frame(connection, 'task-state', 100_000, 'session-a')
    meter.frame(connection, 'task-delta', 900, 'session-a')
    const summary = meter.summary()
    expect(summary.kinds['task-state']).toMatchObject({ count: 1, bytes: 100_000 })
    expect(summary.kinds['task-delta']).toMatchObject({ count: 1, bytes: 900 })
    expect(summary.sessions[0]).toMatchObject({ sessionId: 'session-a', frames: 2, frameBytes: 100_900 })
    expect(summary.connections[0]).toMatchObject({ frames: 2, bytes: 100_900 })
  })
})

it('serves how long responses took and how large the sessions are, as opaque IDs and counts only', async () => {
  const t = await startTestHost()
  try {
    const admin = await t.enroll({ scopes: ['view', 'run', 'approve:standard', 'admin'] })
    const { sessionId: id } = await admin.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'unspoken words', requestId: randomUUID(), mode: 'chat' },
    })
    await vi.waitFor(async () => expect((await t.host.bridge.detail(id)).summary.status).toBe('idle'), 10_000)
    await admin.json('snapshot')
    const { messages } = await admin.json<TaskDetail>(`tasks/${id}`)
    const body = await (await admin.request('traffic')).text()
    expect(body).not.toContain('unspoken words')
    expect(body).not.toContain(t.dataDir)
    const { largest, kinds, sessions, stalled, machine } = JSON.parse(body) as TrafficSummary
    const totals = ['count', 'cpuMs', 'gcMs', 'involuntarySwitches', 'labelledMs', 'lateMs', 'majorFaults', 'minorFaults', 'systemCpuMs']
    expect(Object.keys(stalled).sort()).toEqual([...totals, 'serving', 'startup'].sort())
    expect(Object.keys(stalled.serving).sort()).toEqual(totals)
    expect(Object.keys(machine).sort()).toEqual(['cpus', 'loadAverage'])
    expect(largest).toHaveLength(1)
    expect(Object.keys(largest[0]!).sort()).toEqual(['bytes', 'messages', 'sessionId'])
    expect(largest[0]).toMatchObject({ sessionId: id, messages: messages.length })
    expect(largest[0]!.bytes).toBeGreaterThan(0)
    for (const kind of [kinds.snapshot, kinds.detail]) {
      expect(kind.maxMs).toBeGreaterThan(0)
      expect(kind.ms).toBeGreaterThanOrEqual(kind.maxMs)
    }
    expect(sessions.find(session => session.sessionId === id)?.detailMaxMs).toBeGreaterThan(0)
  } finally {
    await t.close()
  }
})
