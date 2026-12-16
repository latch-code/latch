import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { AgentBatches, type BatchReport, type BatchInput } from '../src/agent-batches.ts'
import type { DeviceCaller } from '../src/routes/registry.ts'

const caller = { device: { id: 'owner' } } as DeviceCaller
const origin = { sourceAgentId: 'general', sourceSessionId: 'session', sourceMessageId: 'user', runId: 'turn' }
const code = (id: string, after?: string[]): BatchInput => ({
  id,
  kind: 'code',
  name: 'project',
  goal: 'a private requirement',
  ...(after ? { after } : {}),
})
const check = () => {}

test('one slot schedules a long plan without retriggering settled predecessors or losing work on a failed branch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-batch-slots-'))
  const started = new Map<string, BatchReport>()
  let reads = 0
  const batches = await AgentBatches.open(root, {
    check,
    changed: check,
    audit: async () => {},
    parallelism: () => 1,
    report: async (_caller, _owner, _session, requests) => {
      const reports = new Map<string, BatchReport>()
      for (const key of requests) {
        const report = started.get(key)
        if (report) reports.set(key, report)
      }
      reads += reports.size
      return reports
    },
  })
  try {
    const inputs = [
      ...Array.from({ length: 102 }, (_, i) => code(String(i))),
      code('blocked', ['0']),
      code('downstream', ['blocked']),
      code('last', ['1']),
    ]
    const { batchId, results } = await batches.run({
      caller,
      origin,
      signal: new AbortController().signal,
      items: inputs,
      check,
      grantKey: 'key',
      start: async (item, key) => {
        expect(reads).toBe(started.size)
        started.set(key, { view: { ...item, status: item.id === '0' ? 'failed' : 'returned' } })
        return item.id
      },
    })
    expect(results).toEqual([...inputs.slice(0, 102).map(item => item.id), 'last'])
    expect(reads).toBe(103)
    const [plan] = await batches.list(caller, origin.sourceAgentId, origin.sourceSessionId)
    expect(plan!.items.slice(-3).map(row => row.status)).toEqual(['blocked', 'blocked', 'returned'])
    expect(batches.mayAppend(batchId, origin, 'key')).toBe(true)
    expect(batches.mayAppend(batchId, origin, 'different')).toBe(false)
    expect(() => batches.mayAppend(batchId, { ...origin, runId: 'different' }, 'key')).toThrow()
    await batches.control(caller, origin.sourceAgentId, batchId, { requestId: randomUUID(), revision: 0, action: 'revoke' }, async () => {})
    expect(batches.mayAppend(batchId, origin, 'key')).toBe(false)
    await expect(
      batches.run({
        caller,
        origin,
        signal: new AbortController().signal,
        items: [code('extra')],
        check,
        useGrant: 'key',
        appendTo: batchId,
        start: async () => {
          throw new Error('stale grant')
        },
      }),
    ).rejects.toMatchObject({ code: 'agent-batch-expired' })
    expect(await readFile(join(root, 'agents', 'agent-batches.json'), 'utf8')).not.toContain('a private requirement')
  } finally {
    await batches.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('reopening a paused plan never launches queued or uncertain work and exposes no stale grant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-batch-recover-'))
  const options = { check, changed: check, audit: async () => {}, report: async () => new Map<string, BatchReport>() }
  const first = await AgentBatches.open(root, options)
  await first.close()
  const batchId = randomUUID()
  await writeFile(
    join(root, 'agents', 'agent-batches.json'),
    JSON.stringify({
      version: 1,
      records: [
        {
          ...origin,
          id: batchId,
          createdAt: new Date().toISOString(),
          revision: 2,
          paused: true,
          stopping: false,
          receipts: [],
          items: ['starting', 'queued'].map(state => ({ state, kind: 'code', id: state, requestId: randomUUID() })),
        },
      ],
    }),
  )
  const reopened = await AgentBatches.open(root, options)
  try {
    const [plan] = await reopened.list(caller, origin.sourceAgentId, origin.sourceSessionId)
    expect(plan).toMatchObject({
      id: batchId,
      allowAdditions: false,
      paused: false,
      items: [{ status: 'unknown' }, { status: 'cancelled' }],
    })
    expect(reopened.mayAppend(batchId, origin, 'key')).toBe(false)
  } finally {
    await reopened.close()
    await rm(root, { recursive: true, force: true })
  }
})
