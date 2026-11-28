import type { LatchPlugin, PluginContext } from './plugins.ts'

/**
 * A module listed under `host` in `latch-plugin.json`, built beforehand to a self-contained `.mjs` whose default export
 * is this object. `config` is a fresh copy of the manifest's `config`, which the module validates itself.
 */
export interface HostModule {
  activate(context: PluginContext, config: Readonly<Record<string, unknown>>): void | Promise<void>
}

/** Identity helper for a single-module plugin: the default export of a `.mjs` loaded with `--plugin`. */
export function definePlugin<T extends LatchPlugin>(plugin: T): T {
  return plugin
}

/** Identity helper for a package's host module. */
export function defineHostModule<T extends HostModule>(module: T): T {
  return module
}
