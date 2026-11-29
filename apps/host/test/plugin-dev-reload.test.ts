import { mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PluginRegistry } from '@latch-code/core'
import { devPlugin, watchPluginPackage } from '../src/plugin-dev-reload.ts'
import { startTestHost } from './helpers/host.ts'

const temporary: string[] = []
afterEach(async () => {
  for (const path of temporary.splice(0)) await rm(path, { recursive: true, force: true })
})
async function scratch(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'latch-dev-package-')))
  temporary.push(path)
  return path
}

const manifest = (id = 'dev-probe') =>
  JSON.stringify({ formatVersion: 1, id, name: 'Dev probe', version: '1.0.0', description: '', host: ['./host.mjs'] })
const hostModule = (tool: string) => `export default {
  activate(context) {
    context.registerTool({ name: '${tool}', description: '', parameters: {}, requiresApproval: false, async execute() { return { text: '' } } })
  },
}
`
async function packageDirectory(tool: string, id?: string): Promise<string> {
  const directory = await scratch()
  await writeFile(join(directory, 'latch-plugin.json'), manifest(id))
  await writeFile(join(directory, 'host.mjs'), hostModule(tool))
  return directory
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('--plugin-watch', () => {
  it('replaces the running generation after a change, and keeps it when a change does not load', async () => {
    const directory = await packageDirectory('probe_one')
    const copies = await scratch()
    const load = (path: string) => devPlugin(path, copies)
    const registry = new PluginRegistry()
    const current = await load(directory)
    registry.register(current)
    await registry.enable(current.id)
    const tools = () => registry.list().find(plugin => plugin.id === 'dev-probe')!.capabilities
    expect(tools()).toEqual(['tool:probe_one'])
    expect(await readdir(copies)).toHaveLength(1)

    const logs: string[] = []
    let replaced = 0,
      settled = 0
    const watcher = watchPluginPackage({
      directory,
      current,
      load,
      debounceMs: 50,
      log: line => logs.push(line),
      replace: async plugin => {
        replaced++
        await registry.replace(plugin, undefined, { preserveEnabled: true })
        settled++
      },
    })
    try {
      // One rebuild writes the file in several steps: they settle into a single reload of the same module path.
      await writeFile(join(directory, 'host.mjs'), hostModule('probe_two').slice(0, 20))
      await writeFile(join(directory, 'host.mjs'), hostModule('probe_two'))
      // The replacement publishes, then disposes of the previous generation before it returns.
      await until(() => settled === 1, 'the second generation')
      expect(tools()).toEqual(['tool:probe_two'])
      expect(replaced).toBe(1)
      // The previous generation's private copy is gone; only the running one remains.
      expect(await readdir(copies)).toHaveLength(1)

      await writeFile(join(directory, 'host.mjs'), 'export default {}\n')
      await until(() => logs.some(line => line.includes('继续运行原来的版本')), 'the failed reload')
      expect(tools()).toEqual(['tool:probe_two'])

      await writeFile(join(directory, 'host.mjs'), hostModule('probe_two'))
      await writeFile(join(directory, 'latch-plugin.json'), manifest('other-id'))
      await until(() => logs.some(line => line.includes('other-id')), 'the refused ID change')
      expect(tools()).toEqual(['tool:probe_two'])
    } finally {
      await watcher.close()
      await registry.close()
    }
    expect(await readdir(copies)).toEqual([])
  })

  it('swaps a plugin given at start through the Host, and only such a plugin', async () => {
    const directory = await packageDirectory('host_probe_one')
    const copies = await scratch()
    const host = await startTestHost({ plugins: [await devPlugin(directory, copies)] })
    try {
      const capabilities = () => host.host.registry.list().find(plugin => plugin.id === 'dev-probe')?.capabilities
      expect(capabilities()).toEqual(['tool:host_probe_one'])
      await writeFile(join(directory, 'host.mjs'), hostModule('host_probe_two'))
      await host.host.reloadPlugin(await devPlugin(directory, copies))
      expect(capabilities()).toEqual(['tool:host_probe_two'])

      const stranger = await devPlugin(await packageDirectory('stranger_tool', 'stranger'), copies)
      await expect(host.host.reloadPlugin(stranger)).rejects.toMatchObject({ code: 'plugin-reload-refused' })
      expect(host.host.registry.list().some(plugin => plugin.id === 'stranger')).toBe(false)
    } finally {
      await host.close()
    }
  })
})
