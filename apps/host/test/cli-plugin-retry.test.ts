import { randomUUID } from 'node:crypto'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AppError } from '@latch-code/sdk'
import { pluginRequests } from '../scripts/latch-plugin-retry.ts'
import type { RunPluginCommandInput } from '../scripts/latch-plugin-admin.ts'

const roots: string[] = []
async function temporaryDirectory() {
  const root = await mkdtemp(join(tmpdir(), 'lt-plugin-retry-'))
  roots.push(root)
  return root
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})
const hostId = 'a'.repeat(52)
const path = 'cli/plugin-packages/local/apply'
const apply = () => ({ requestId: randomUUID(), revision: 'a'.repeat(64), reviewedWiringHash: 'c'.repeat(64) })
const success = { package: { id: 'local' } }
const unknown = new AppError(503, 'plugin-package-write-unknown', 'pending')

it('automatically repeats a timed-out apply with the same request and removes the settled journal entry', async () => {
  const root = await temporaryDirectory()
  const send = vi.fn<RunPluginCommandInput['api']>().mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(success)
  const body = apply()
  await expect(pluginRequests(root, hostId, send).api('POST', path, body)).resolves.toEqual(success)
  expect(send.mock.calls).toEqual([
    ['POST', path, body, 60_000],
    ['POST', path, body, 60_000],
  ])
  expect(await readdir(root)).toEqual([])
})

it('keeps uncertain writes private across CLI restarts, binds the Host and replays the original request before listing', async () => {
  const root = await temporaryDirectory()
  const send = vi.fn<RunPluginCommandInput['api']>().mockRejectedValue(unknown)
  const body = apply()
  const first = pluginRequests(root, hostId, send)
  await expect(first.api('POST', path, body)).rejects.toThrow(`plugin retry ${body.requestId}`)
  const files = await readdir(root)
  expect(files).toHaveLength(1)
  expect((await stat(join(root, files[0]!))).mode & 0o777).toBe(0o600)
  await expect(first.api('GET', 'cli/plugin-packages')).rejects.toThrow('plugin retry')
  await expect(first.retry(body.requestId, true)).rejects.toThrow('plugin retry')
  send.mockClear()
  await expect(pluginRequests(root, 'b'.repeat(52), send).retry()).rejects.toThrow('Host')
  await expect(pluginRequests(root, 'b'.repeat(52), send).retry(body.requestId, true)).rejects.toThrow('Host')
  expect(send).not.toHaveBeenCalled()
  send.mockResolvedValue(success)
  await expect(pluginRequests(root, hostId, send).retry()).resolves.toMatchObject({ requestId: body.requestId, settled: true })
  expect(send.mock.calls).toEqual([['POST', path, body, 60_000]])
  expect(await readdir(root)).toEqual([])
})

it('does not retry a definitive refusal, and never journals settings including secrets', async () => {
  const root = await temporaryDirectory()
  const refused = new AppError(409, 'presence-blocked', 'blocked')
  const send = vi.fn<RunPluginCommandInput['api']>().mockRejectedValueOnce(refused).mockRejectedValue(new Error('timeout'))
  const requests = pluginRequests(root, hostId, send)
  await expect(requests.api('POST', path, apply())).rejects.toBe(refused)
  expect(send).toHaveBeenCalledTimes(1)
  await expect(
    requests.api('PUT', 'cli/plugins/demo/settings', { requestId: randomUUID(), values: { password: 'fixture' } }),
  ).rejects.toThrow('timeout')
  expect(send.mock.calls[1]).toEqual(send.mock.calls[2])
  expect(await readdir(root)).toEqual([])
})
