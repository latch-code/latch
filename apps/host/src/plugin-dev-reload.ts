import { watch } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import type { HarnessPlugin } from '@latch-code/sdk'
import { loadPluginPackage } from './plugin-packages.ts'
import { readPluginProject } from './plugin-project.ts'

export type DevPlugin = HarnessPlugin & { revision: string }

/**
 * A package directory for `--plugin-watch`, read and checked as `latch-plugin check` reads it. Like an installed
 * package (installedAssetPlugin), activating copies that snapshot to a fresh private directory and imports it from
 * there: a new path is the only way past Node's ESM cache, relative imports included. Disposal removes the copy.
 * `copies` is where they go, the system temporary directory unless given.
 */
export async function devPlugin(directory: string, copies: string = tmpdir()): Promise<DevPlugin> {
  const { bundle, revision } = await readPluginProject(directory)
  const { manifest } = bundle
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    package: { formatVersion: manifest.formatVersion },
    ...(manifest.settings ? { settings: manifest.settings } : {}),
    revision,
    async activate(context) {
      const copy = await mkdtemp(join(copies, 'latch-plugin-dev-'))
      context.onDispose(() => rm(copy, { recursive: true, force: true }))
      for (const file of [{ path: 'latch-plugin.json', content: JSON.stringify(manifest) }, ...bundle.files]) {
        const path = join(copy, ...file.path.split('/'))
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        await writeFile(path, file.content, { flag: 'wx', mode: 0o600 })
      }
      await (await loadPluginPackage(copy)).activate(context)
    },
  }
}

export interface PluginWatchOptions {
  directory: string
  /** The plugin running now; a reload must keep its ID. */
  current: DevPlugin
  /** Publishes the new generation (the registry's replace); a failure leaves the running one. */
  replace(plugin: DevPlugin): Promise<void>
  log(message: string): void
  debounceMs?: number
  load?: (directory: string) => Promise<DevPlugin>
}

const IGNORED = new Set(['node_modules', '.git'])

/** Watches a package directory and replaces the running plugin after each settled change. */
export function watchPluginPackage(options: PluginWatchOptions): { close(): Promise<void> } {
  const load = options.load ?? devPlugin
  let revision = options.current.revision,
    timer: NodeJS.Timeout | undefined,
    running: Promise<void> | undefined,
    again = false,
    closed = false
  const reload = async () => {
    try {
      const plugin = await load(options.directory)
      if (closed || plugin.revision === revision) return
      if (plugin.id !== options.current.id) {
        options.log(`插件 ID 从 ${options.current.id} 变成了 ${plugin.id}，没有重新加载；改回原 ID 或重启 Host`)
        return
      }
      await options.replace(plugin)
      revision = plugin.revision
      options.log(`已重新加载插件 ${plugin.id} ${plugin.version}`)
    } catch (cause) {
      options.log(`插件 ${options.current.id} 没有重新加载，继续运行原来的版本：${cause instanceof Error ? cause.message : String(cause)}`)
    }
  }
  const settle = () => {
    timer = undefined
    if (closed) return
    if (running) {
      again = true
      return
    }
    running = reload().finally(() => {
      running = undefined
      if (again) {
        again = false
        settle()
      }
    })
  }
  const watcher = watch(options.directory, { recursive: true }, (_event, name) => {
    if (closed || (name && name.split(sep).some(part => IGNORED.has(part)))) return
    clearTimeout(timer)
    timer = setTimeout(settle, options.debounceMs ?? 300)
  })
  watcher.on('error', error => options.log(`插件目录的监视出错：${error.message}`))
  return {
    async close() {
      closed = true
      clearTimeout(timer)
      watcher.close()
      await running
    },
  }
}
