import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface Setup {
  directory: string
  cache: string
  pathProbe: string
  expectedHost?: string
  signal?: AbortSignal
  execute: (cmd: string, files?: unknown[], progress?: (n: number) => void) => Promise<{ code: number; output: string }>
  onPrompt: (prompt: unknown) => Promise<unknown>
  onStep: (step: string, n?: number) => void
}
const { compatibleNode, installLinuxHost, prepareRemote } = createRequire(import.meta.url)('../src/linux-host.cjs') as {
  compatibleNode(version: string): boolean
  installLinuxHost(options: Setup): Promise<string>
  prepareRemote(options: Setup & { reason: string; loopbackPort?: number }): Promise<void>
}
const host = 'b'.repeat(52)
const temporary: string[] = []
afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function fixture(version = '24.22.1') {
  const directory = await mkdtemp(join(tmpdir(), 'latch-setup-'))
  temporary.push(directory)
  const bytes = Buffer.from('unpacked only on the remote fixture')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const filename = 'latch-code-cli-1.2.3.tgz'
  const path = join(directory, filename)
  await writeFile(path, bytes)
  await writeFile(
    join(directory, 'linux.json'),
    JSON.stringify({ name: '@latch-code/cli', filename, version: '1.2.3', bytes: bytes.length, sha256 }),
  )
  const execute = vi.fn<Setup['execute']>().mockResolvedValueOnce({ code: 0, output: 'latch-linux arm64 ' + version })
  const onPrompt = vi.fn<Setup['onPrompt']>().mockResolvedValue({ accept: true })
  const onStep = vi.fn()
  return { options: { directory, cache: directory, pathProbe: 'true', execute, onPrompt, onStep }, path, sha256, bytes: bytes.length }
}

describe('Linux Host distribution over an authenticated master', () => {
  it('uses the same minimum patch versions as the management runtime', () => {
    for (const version of ['22.23.4', '24.22.1', '26.12.1', '27.0.0']) expect(compatibleNode(version)).toBe(true)
    for (const version of ['none', '22.23.3', '23.99.9', '24.22.0', '25.0.0', '26.12.0', '24.22.1-rc', '24.22.1\n'])
      expect(compatibleNode(version)).toBe(false)
  })

  it('asks before runtime retrieval or transfer and does not send a corrupt tarball', async () => {
    const { options, path, bytes } = await fixture('none')
    options.onPrompt.mockResolvedValueOnce({ accept: false })
    await expect(installLinuxHost(options)).rejects.toMatchObject({ code: 'add-cancelled' })
    expect(options.onPrompt).toHaveBeenCalledWith({ kind: 'install', arch: 'arm64', version: '1.2.3', bytes, runtime: '24.22.1' })
    expect(options.execute).toHaveBeenCalledTimes(1)
    expect(options.onStep).not.toHaveBeenCalled()
    await writeFile(path, Buffer.alloc(bytes))
    options.execute.mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' })
    await expect(installLinuxHost(options)).rejects.toMatchObject({ code: 'ssh-package' })
    expect(options.onPrompt).toHaveBeenCalledTimes(1)
    expect(options.execute).toHaveBeenCalledTimes(2)
  })

  it('sends just the verified package for a compatible Node and requires a completion marker', async () => {
    const { options, path, bytes, sha256 } = await fixture()
    options.execute.mockImplementationOnce(async (_cmd, files, progress) => {
      expect(files).toEqual([{ version: '1.2.3', path, bytes, sha256 }])
      progress?.(35)
      progress?.(100)
      return { code: 0, output: 'latch-ready' }
    })
    expect(await installLinuxHost(options)).toBe('installed')
    expect(options.onPrompt).toHaveBeenCalledWith({ kind: 'install', arch: 'arm64', version: '1.2.3', bytes })
    expect(options.onStep.mock.calls).toEqual([
      ['transfer', 0],
      ['transfer', 35],
      ['starting', 100],
    ])
    const incomplete = await fixture()
    incomplete.options.execute.mockResolvedValueOnce({ code: 0, output: '' })
    await expect(installLinuxHost(incomplete.options)).rejects.toMatchObject({ code: 'ssh-install-failed' })
  })

  it('refuses a wrong identity, never mutates a matching build, and respects an in-flight cancellation', async () => {
    const { options, sha256 } = await fixture()
    const target = { ...options, expectedHost: host }
    options.execute.mockResolvedValueOnce({ code: 0, output: sha256 + ' none Latch 1.2.3' })
    expect(await installLinuxHost(target)).toBe('current')
    expect(options.execute.mock.calls[1]?.[0]).toContain('--expect-host=' + host)
    expect(options.onPrompt).not.toHaveBeenCalled()
    options.execute.mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' }).mockResolvedValueOnce({ code: 35, output: '' })
    await expect(installLinuxHost(target)).rejects.toMatchObject({ code: 'wrong-host' })
    options.execute
      .mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' })
      .mockResolvedValueOnce({ code: 0, output: 'b'.repeat(64) + ' none Latch 1.3.0' })
    await expect(installLinuxHost(target)).rejects.toMatchObject({ code: 'ssh-newer-version' })
    expect(options.onPrompt).not.toHaveBeenCalled()
    const abort = new AbortController()
    options.onPrompt.mockImplementationOnce(async () => {
      abort.abort()
      return { accept: true }
    })
    options.execute.mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' })
    await expect(installLinuxHost({ ...options, signal: abort.signal })).rejects.toMatchObject({ code: 'add-cancelled' })
    expect(options.onStep).not.toHaveBeenCalled()
  })

  it.each([
    [31, 'ssh-install-conflict'],
    [32, 'ssh-integrity'],
    [34, 'ssh-host-unavailable'],
    [36, 'ssh-host-busy'],
  ] as const)('keeps the known install on a refused upgrade (%i)', async (code, error) => {
    const { options } = await fixture('none')
    options.execute
      .mockResolvedValueOnce({ code: 0, output: 'c'.repeat(64) + ' 24.22.1 Latch 1.1.3' })
      .mockResolvedValueOnce({ code, output: 'not shown' })
    await expect(installLinuxHost({ ...options, expectedHost: host })).rejects.toMatchObject({ code: error })
    expect(options.onPrompt).toHaveBeenCalledWith(expect.objectContaining({ kind: 'update' }))
    expect(options.execute.mock.calls[2]?.[1]).toHaveLength(1)
    expect(options.execute.mock.calls[2]?.[0]).not.toContain('--force')
  })

  it('requests the original port and identity on reconnect and never silently restarts busy work', async () => {
    const { options } = await fixture()
    const execute = options.execute.mockReset().mockResolvedValueOnce({ code: 0, output: '{"status":"started"}' })
    const start = { ...options, expectedHost: host, reason: 'ssh-host-unavailable', loopbackPort: 32017 }
    await prepareRemote(start)
    expect(execute.mock.calls[0]?.[0]).toContain('host start --daemon --json --expect-host=' + host + ' --port=32017')
    await expect(prepareRemote({ ...start, loopbackPort: 70000 })).rejects.toMatchObject({ code: 'wrong-host' })
    expect(execute).toHaveBeenCalledTimes(1)
    execute.mockResolvedValueOnce({ code: 0, output: '{"status":"busy"}' })
    await expect(prepareRemote({ ...options, reason: 'ssh-restart-required' })).rejects.toMatchObject({ code: 'ssh-host-busy' })
    expect(execute).toHaveBeenCalledTimes(2)
  })
})
