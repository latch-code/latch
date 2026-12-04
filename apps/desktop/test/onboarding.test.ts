import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const { readOnboarding, writeOnboarding, handleOnboardingRequests } = require('../src/onboarding.cjs') as {
  readOnboarding(directory: string): Promise<{ done: boolean }>
  writeOnboarding(directory: string): Promise<void>
  handleOnboardingRequests(options: {
    ipcMain: { handle(channel: string, handler: (event: unknown) => unknown): void }
    trusted(event: unknown): boolean
    directory: string
    preset?: boolean
  }): void
}
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'latch-onboarding-'))
  cleanup.push(() => rm(path, { recursive: true, force: true }))
  return path
}

describe('first-run record', () => {
  it('reads as not done until written, then as done, in a 0600 file', async () => {
    const dir = await directory()
    expect(await readOnboarding(dir)).toEqual({ done: false })
    await writeOnboarding(dir)
    expect(await readOnboarding(dir)).toEqual({ done: true })
    expect(JSON.parse(await readFile(join(dir, 'onboarding.json'), 'utf8'))).toEqual({ version: 1, done: true })
    expect((await stat(join(dir, 'onboarding.json'))).mode & 0o777).toBe(0o600)
  })

  it('reads anything else as not done: other fields, other values, links and oversized files', async () => {
    const dir = await directory()
    const path = join(dir, 'onboarding.json')
    for (const text of [
      '{"version":1,"done":true,"extra":1}',
      '{"version":2,"done":true}',
      '{"version":1,"done":"yes"}',
      'nope',
      'x'.repeat(300),
    ]) {
      await writeFile(path, text)
      expect(await readOnboarding(dir)).toEqual({ done: false })
    }
    await rm(path)
    const real = join(dir, 'real.json')
    await writeFile(real, '{"version":1,"done":true}')
    await symlink(real, path)
    expect(await readOnboarding(dir)).toEqual({ done: false })
  })

  it('answers only the trusted page, and a preset run reads as done without a file', async () => {
    const dir = await directory()
    const handlers = new Map<string, (event: unknown) => unknown>()
    handleOnboardingRequests({
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      trusted: event => event === 'top',
      directory: dir,
    })
    expect(await handlers.get('latch:onboarding:get')!('frame')).toBeUndefined()
    expect(await handlers.get('latch:onboarding:finish')!('frame')).toBeUndefined()
    expect(await readOnboarding(dir)).toEqual({ done: false })
    expect(await handlers.get('latch:onboarding:get')!('top')).toEqual({ done: false })
    expect(await handlers.get('latch:onboarding:finish')!('top')).toEqual({ done: true })
    expect(await handlers.get('latch:onboarding:get')!('top')).toEqual({ done: true })

    const other = await directory()
    const preset = new Map<string, (event: unknown) => unknown>()
    handleOnboardingRequests({
      ipcMain: { handle: (channel, handler) => preset.set(channel, handler) },
      trusted: () => true,
      directory: other,
      preset: true,
    })
    expect(await preset.get('latch:onboarding:get')!('top')).toEqual({ done: true })
  })
})
