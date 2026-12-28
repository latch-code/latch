import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { WorktreeCleanupReceipts } from '../src/worktree-cleanup-receipts.ts'
import { WORK_RECEIPT_TTL_MS } from '../src/work-items.ts'

const request = { projectId: 'p', deviceId: 'a', input: { requestId: 'first-cleanup' }, full: true, authorize: () => {} }
const result = { results: [], removedCount: 0, keptCount: 0, branchesDeleted: 0 }

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'latch-cleanups-'))
  let now = Date.now()
  let receipts = await WorktreeCleanupReceipts.open(root, () => now)
  onTestFinished(async () => {
    await receipts.close()
    await rm(root, { recursive: true, force: true })
  })
  const list = vi.fn(async () => [{ path: '/never/save/a/local/path' }])
  const execute = vi.fn(async () => result)
  return {
    root,
    list,
    execute,
    run: (args: Parameters<WorktreeCleanupReceipts['run']>[0] = request) => receipts.run(args, list, execute),
    advance: () => {
      now += WORK_RECEIPT_TTL_MS + 1
    },
    reopen: async () => {
      await receipts.close()
      receipts = await WorktreeCleanupReceipts.open(root, () => now)
    },
  }
}

it('coalesces concurrent requests and replays only from the same device and scope after restarting', async () => {
  const f = await fixture()
  await expect(Promise.all([f.run(), f.run()])).resolves.toEqual([result, result])
  const path = join(f.root, 'projects', 'worktree-cleanups.json')
  const saved = await readFile(path, 'utf8')
  expect(saved).not.toContain('/never/save')
  expect(saved).not.toContain(request.input.requestId)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  await f.reopen()
  await expect(f.run()).resolves.toEqual(result)
  await expect(f.run({ ...request, full: false })).rejects.toMatchObject({ code: 'request-conflict' })
  await expect(f.run({ ...request, projectId: 'another' })).rejects.toMatchObject({ code: 'request-conflict' })
  await expect(f.run({ ...request, deviceId: 'b', input: { ...request.input, receiptOnly: true } })).rejects.toMatchObject({
    code: 'agent-write-unknown',
  })
  expect(f.list).toHaveBeenCalledTimes(1)
  expect(f.execute).toHaveBeenCalledTimes(1)
  await expect(f.run({ ...request, deviceId: 'b' })).resolves.toEqual(result)
  expect(f.execute).toHaveBeenCalledTimes(2)
})

it('never re-executes an interrupted or compacted cleanup, even for the same path', async () => {
  const f = await fixture()
  f.execute.mockRejectedValueOnce(new Error('interrupted'))
  await expect(f.run()).rejects.toMatchObject({ code: 'agent-write-unknown' })
  await f.reopen()
  await expect(f.run()).rejects.toMatchObject({ code: 'agent-write-unknown' })
  const second = { ...request, input: { requestId: 'second-cleanup' } }
  await f.run(second)
  f.advance()
  await f.run({ ...request, input: { requestId: 'third-cleanup' } })
  await f.reopen()
  await expect(f.run(second)).rejects.toMatchObject({ code: 'agent-write-unknown' })
  expect(f.list).toHaveBeenCalledTimes(3)
  expect(f.execute).toHaveBeenCalledTimes(3)
})

it('refuses an operation whose access was revoked during listing', async () => {
  const f = await fixture()
  let revoked = false
  f.list.mockImplementationOnce(async () => {
    revoked = true
    return []
  })
  await expect(
    f.run({
      ...request,
      authorize: () => {
        if (revoked) throw new Error('revoked')
      },
    }),
  ).rejects.toThrow('revoked')
  expect(f.execute).not.toHaveBeenCalled()
})
