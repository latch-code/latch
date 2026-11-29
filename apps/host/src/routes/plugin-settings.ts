// 设置 › 插件 › 设置: the values a person enters for the settings a plugin declares (docs/PLUGIN-DEVELOPMENT.md#插件设置).
// Any device with 管理此 Host reads them, secrets only as set or not; it writes them too, except a `secret` or `path`
// field, which only this computer (host.sock) writes or clears. A change is on record before it takes effect (only
// clearing goes ahead without its record), is activated in a new generation that reads it, and is saved only once that
// generation started; a failure leaves the running one. A request ID is kept with the change, so a retry after an
// unknown outcome is answered without saving twice.
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import type { PluginSettingField, PluginSettingsView } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { json, jsonBody, safeDecode } from '../http-util.ts'
import type { PluginSettingsStore } from '../plugin-settings.ts'
import { pluginSettingsSchema } from '../plugin-settings-schema.ts'
import { CONFIG_BODY_LIMIT, type Caller, type DeviceCaller, type RouteContext, type RouteModule } from './registry.ts'

export interface PluginSettingsRouteDeps {
  store: PluginSettingsStore
  /** Whose values these are: the asset's install identity, `startup` for a `--plugin` package, none for the rest. */
  owner(pluginId: string): string | undefined
  /** Whether the plugin should run: a plugin that should but failed to start is started with the new values. */
  wanted(pluginId: string): boolean
  unmount(pluginId: string): Promise<void>
  mount(pluginId: string): Promise<void>
  auditFailed(refSeq: number | undefined, caller: Caller): void
}

const PATH = /^\/link\/api\/plugins\/([^/]+)\/settings$/u
const updateSchema = z.strictObject({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u),
  baseRevision: z.string().regex(/^[a-f0-9]{64}$/u),
  values: z.record(z.string().max(64), z.union([z.string().max(8192), z.number(), z.boolean(), z.null()])),
})
const missing = () => new AppError(404, 'plugin-settings-not-found', '这个插件没有可填写的设置。')

/** The fields the running plugin declares, checked again here: a `--plugin` module's object was never parsed. */
function declared(context: RouteContext, deps: PluginSettingsRouteDeps, id: string): { owner: string; fields: PluginSettingField[] } {
  const raw = context.plugins.declaredSettings(id)
  const owner = deps.owner(id)
  if (!raw?.length || owner === undefined) throw missing()
  const parsed = pluginSettingsSchema.safeParse(raw)
  if (!parsed.success) throw new AppError(409, 'plugin-settings-invalid', '这个插件声明的设置无效。')
  return { owner, fields: parsed.data }
}

export interface PluginSettingsRoutes extends RouteModule {
  /** What `GET /plugins/:id/settings` answers. */
  describe(id: string): PluginSettingsView
  /**
   * `PUT /plugins/:id/settings` after its body was read: the same checks, audit, activation and receipt. `res` takes the
   * missing-audit mark of a change that only clears.
   */
  update(caller: DeviceCaller, id: string, body: unknown, res?: ServerResponse): Promise<PluginSettingsView>
}

export function createPluginSettingsRoutes(context: RouteContext, deps: PluginSettingsRouteDeps): PluginSettingsRoutes {
  const { store } = deps
  const describe = (id: string) => {
    const { owner, fields } = declared(context, deps, id)
    return store.describe(id, owner, fields)
  }
  async function update(caller: DeviceCaller, id: string, body: unknown, res?: ServerResponse): Promise<PluginSettingsView> {
    context.requireScope(caller, 'admin')
    const input = updateSchema.parse(body)
    context.limits.classC.take(caller.device.id)
    const local = (fields: readonly PluginSettingField[]) => {
      const types = new Map(fields.map(field => [field.key, field.type]))
      if (Object.keys(input.values).some(key => ['secret', 'path'].includes(types.get(key) ?? ''))) context.requireLocal(caller)
    }
    local(declared(context, deps, id).fields)
    context.recheck(caller, 'admin')
    const receipt = { deviceId: caller.device.id, requestId: input.requestId, payload: { pluginId: id, ...input } }
    const done = () => {
      const previous = store.receipt(receipt.deviceId, receipt.requestId, receipt.payload)
      if (previous && previous.pluginId !== id) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的修改')
      return previous !== undefined
    }
    if (done()) return describe(id)
    await context.serial(caller, 'admin', async () => {
      if (done()) return
      const { owner, fields } = declared(context, deps, id)
      local(fields)
      if (store.revision(id, owner, fields) !== input.baseRevision)
        throw new AppError(409, 'plugin-settings-changed', '插件设置已在别处修改，请刷新后再保存。')
      const plan = store.plan(id, owner, fields, input.values)
      if (!plan) return
      await deps.unmount(id)
      let seq: number | undefined
      try {
        // Only clearing narrows what the plugin gets; anything set is on record first or not at all.
        seq = await context.audited(
          {
            action: 'plugin.settings.changed',
            actor: context.actorOf(caller),
            target: id,
            stepup: 'none',
            detail: { pluginId: id, ...plan.summary },
          },
          plan.narrowing ? res : undefined,
        )
      } catch (cause) {
        await deps.mount(id)
        throw cause
      }
      let saving = false
      try {
        store.stage(plan)
        await context.plugins.reactivate(
          id,
          async () => {
            saving = true
            context.recheck(caller, 'admin')
            await store.commit(plan, receipt)
          },
          deps.wanted(id),
        )
      } catch (cause) {
        deps.auditFailed(seq, caller)
        // Said while the new secret is still masked: an activation's error may quote what it was given.
        context.log(`插件 ${id} 的设置没有保存：${redactKnownSecrets(cause instanceof Error ? cause.message : String(cause))}`)
        // Masked now too: the response is sent once the staged secret is no longer known.
        if (cause instanceof AppError) {
          cause.message = redactKnownSecrets(cause.message)
          throw cause
        }
        throw saving
          ? new AppError(500, 'plugin-settings-write-failed', '插件设置没有保存，原来的设置仍在使用。')
          : new AppError(502, 'plugin-settings-activation-failed', '插件用新设置没能启动，原来的设置仍在使用。')
      } finally {
        store.unstage(id)
        await deps.mount(id)
      }
    })
    context.refresh()
    return describe(id)
  }
  return {
    describe,
    update,
    async route({ req, res, caller, path, method }) {
      const match = PATH.exec(path)
      if (!match) return false
      context.requireScope(caller, 'admin')
      const id = safeDecode(match[1]!)
      if (method === 'GET') {
        json(res, describe(id))
        return true
      }
      if (method !== 'PUT') throw new AppError(404, 'not-found', '接口不存在。')
      json(res, await update(caller, id, await jsonBody(req, CONFIG_BODY_LIMIT), res))
      return true
    },
  }
}
