import { isLocalListener } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { CallerRequest, DeviceCaller } from './registry.ts'

// Only these endpoints may run as the account that owns the headless Host. Never pass this caller through
// the general authenticated router, which would give new endpoints the account's authority by default.
const settingsPage =
  /^apps\/[A-Za-z0-9_-]{1,64}\/pages\/[A-Za-z0-9_-]{1,64}\/(?:methods\/[^/]+|settings|status|login|services\/[A-Za-z0-9_-]{1,64}\/restart)$/u
const plugin =
  /^plugins(?:\/[A-Za-z0-9_-]{1,64}(?:\/(?:provides|settings|tool-trust|services(?:\/[A-Za-z0-9_-]{1,64}\/(?:logs|restart|port))?))?)?$/u
const packages =
  /^plugin-packages(?:\/[A-Za-z0-9_-]{1,64}(?:\/(?:apply|build|builds\/[a-f0-9]{64}\.js|enabled|review|rollback|export|dev))?|\/catalog\/(?:check|preview|stage)|\/npm\/(?:registry|preview|stage)|\/external\/(?:find|preview|stage))?$/u

function cliPluginKind(route: string, method: string) {
  if (route === 'plugins/lark/auto-reply' && (method === 'GET' || method === 'PUT')) return 'auto-reply'
  if (route === 'plugin-catalog' && method === 'GET') return 'catalog'
  if (settingsPage.test(route)) return 'settings'
  if (plugin.test(route)) return 'plugins'
  // These reserved names also match a package ID. Session access must always go through a real device.
  if (route === 'plugin-packages/import' || route === 'plugin-packages/session-draft') return
  if (packages.test(route)) return 'packages'
}

export function cliPluginRequest(request: CallerRequest, headless: boolean, now: number) {
  const { path, method, connection, listener, caller } = request
  const prefix = '/link/api/cli/'
  if (!path.startsWith(prefix)) return
  const route = path.slice(prefix.length)
  const kind = cliPluginKind(route, method)
  if (!kind) return
  if (!isLocalListener(listener.listener)) throw new AppError(404, 'not-found', '接口不存在')
  if (caller.device) throw new AppError(403, 'cli-only', '该命令只能从本机命令行调用')
  if (!headless) throw new AppError(403, 'local-only', '请在这台电脑的 Latch 桌面端管理插件。')
  if (kind === 'packages' && /^plugin-packages\/[^/]+\/dev$/u.test(route))
    throw new AppError(403, 'local-only', '自动构建只能由这台电脑上的桌面端开启。')

  // The handlers for mixed actions check L3 only when the parsed input widens authority. In particular
  // external/find with a new Git source calls authorizeGit before connecting or adding an allowance.
  const read =
    method === 'GET'
    || method === 'HEAD'
    || (method === 'POST'
      && /^plugin-packages\/(?:review|catalog\/(?:check|preview)|npm\/preview|external\/(?:find|preview))$/u.test(route))
  const narrowing = method === 'DELETE' && /^plugin-packages\/[^/]+$/u.test(route)
  const checkedByHandler =
    kind === 'auto-reply'
    || (method === 'POST' && /^(?:plugin-packages\/[^/]+\/enabled|plugins\/[^/]+)$/u.test(route))
    || (method === 'PUT' && /^(?:plugins\/[^/]+\/tool-trust|plugin-packages\/npm\/registry)$/u.test(route))
  const at = new Date(now).toISOString()
  const principal: DeviceCaller = {
    connection,
    cliAdmin: true,
    device: {
      id: 'cli',
      name: 'CLI',
      status: 'active',
      listener: 'unix',
      scopes: ['view', 'run', 'admin'],
      dataScope: 'all',
      fingerprint: '',
      createdAt: at,
      lastSeenAt: at,
      credentialExpiresAt: at,
      pairedBy: { method: 'lpc' },
    },
  }
  return { kind, checkL3: !read && !narrowing && !checkedByHandler, path: '/link/api/' + route, caller: principal }
}
