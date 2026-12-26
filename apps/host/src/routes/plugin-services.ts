// 设置 › 插件 › 服务: the services a plugin package declares (docs/PLUGIN-DEVELOPMENT.md#托管服务). Devices with 管理此
// Host see their state, the port only on this computer; their output only with a data scope of all. Restarting and
// choosing another port happen only on this computer (host.sock). A request ID answers a retry without acting twice.
import { z } from 'zod'
import { isLocalListener } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { json, jsonBody, safeDecode } from '../http-util.ts'
import type { PluginServices } from '../plugin-services.ts'
import { CONFIG_BODY_LIMIT, type DeviceCaller, type RouteContext, type RouteModule } from './registry.ts'

export interface PluginServiceRouteDeps {
  services: PluginServices
}

const LIST = /^\/link\/api\/plugins\/([^/]+)\/services$/u
const ONE = /^\/link\/api\/plugins\/([^/]+)\/services\/([^/]+)\/(logs|restart|port)$/u
const actionSchema = z.strictObject({ requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u) })
const MAX_RECEIPTS = 256

export interface PluginServiceRoutes extends RouteModule {
  /** `POST /plugins/:id/services/:sid/restart|port` after its body was read: this computer, `admin`, one receipt per request. */
  act(caller: DeviceCaller, id: string, serviceId: string, kind: 'restart' | 'port', requestId: string): Promise<void>
}

export function createPluginServiceRoutes(context: RouteContext, deps: PluginServiceRouteDeps): PluginServiceRoutes {
  const { services } = deps
  /** Requests already carried out, by device and request ID, with what they asked. Kept in memory: a restart is not data. */
  const receipts = new Map<string, string>()
  const list = (id: string, local: boolean) => {
    const views = services.views(id, local)
    if (!views) throw new AppError(404, 'plugin-services-not-found', '这个插件没有服务。')
    return { services: views }
  }
  async function act(caller: DeviceCaller, id: string, serviceId: string, kind: 'restart' | 'port', requestId: string): Promise<void> {
    context.requireScope(caller, 'admin')
    context.requireLocal(caller)
    context.limits.classC.take(caller.device.id)
    const key = sha256Hex(canonicalJson(['plugin-service', caller.device.id, requestId]))
    const asked = sha256Hex(canonicalJson([id, serviceId, kind]))
    const done = receipts.get(key)
    if (done !== undefined) {
      if (done !== asked) throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的操作')
      return
    }
    await context.serial(caller, 'admin', async () => {
      if (receipts.has(key)) return
      context.recheck(caller, 'admin')
      const actor = context.actorOf(caller)
      if (kind === 'restart') await services.restart(id, serviceId, actor)
      else await services.changePort(id, serviceId, actor)
      receipts.set(key, asked)
      if (receipts.size > MAX_RECEIPTS) receipts.delete(receipts.keys().next().value!)
    })
    context.refresh()
  }
  return {
    act,
    async route({ req, res, caller, path, method }) {
      const all = LIST.exec(path)
      const one = all ? undefined : ONE.exec(path)
      if (!all && !one) return false
      context.requireScope(caller, 'admin')
      const id = safeDecode((all ?? one)![1]!)
      const local = isLocalListener(caller.connection.listener)
      if (all) {
        if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
        json(res, list(id, local))
        return true
      }
      const serviceId = safeDecode(one![2]!)
      const kind = one![3]!
      if (kind === 'logs') {
        if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
        // Its output may name what this account can read: the devices that may see everything.
        const scope = caller.cliAdmin ? 'all' : context.devices.get(caller.device.id)?.dataScope
        if (scope !== 'all') throw new AppError(403, 'plugin-service-scope', '这台设备的数据范围不包括服务输出。')
        json(res, services.logs(id, serviceId))
        return true
      }
      if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
      context.requireLocal(caller)
      const input = actionSchema.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
      await act(caller, id, serviceId, kind === 'restart' ? 'restart' : 'port', input.requestId)
      json(res, list(id, local))
      return true
    },
  }
}
