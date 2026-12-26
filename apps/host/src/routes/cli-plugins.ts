import { isLocalListener } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { DeviceStore } from '../auth.ts'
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

const denied = () => new AppError(403, 'device-scope-changed', '这台设备已无法管理插件，请检查连接和设备权限。')

// The SSH binding is verified by the Mac. The ID names the device whose live grant must still
// accompany that account's authority. Never accept it as authentication on the data connection.
function sshPluginGrant(devices: DeviceStore, id: string | string[] | undefined) {
  if (typeof id !== 'string' || !/^dev_[A-Za-z0-9_-]{22}$/u.test(id)) throw denied()
  // The same generation changes when view, run or the data scope is reduced, even if restored while waiting.
  const generation = devices.prFollowEpoch(id)
  const recheck = () => {
    const device = devices.get(id)
    if (
      device?.status !== 'active'
      || !devices.isActive(id)
      || device.pairedBy.method !== 'invitation'
      || !['loopback-tcp', 'lan-tls', 'tailnet-tls'].includes(device.listener)
      || !device.scopes.includes('view')
      || !device.scopes.includes('run')
      || device.dataScope !== 'all'
      || devices.prFollowEpoch(id) !== generation
    )
      throw denied()
  }
  recheck()
  return { id, recheck }
}

export function cliPluginRequest(request: CallerRequest, headless: boolean, now: number, devices: DeviceStore) {
  const { path, method, connection, listener, caller } = request
  const ssh = path.startsWith('/link/api/cli/ssh/')
  const prefix = ssh ? '/link/api/cli/ssh/' : '/link/api/cli/'
  if (!path.startsWith(prefix)) return
  const route = path.slice(prefix.length)
  const kind = cliPluginKind(route, method)
  if (!kind) return
  if (!isLocalListener(listener.listener)) throw new AppError(404, 'not-found', '接口不存在')
  if (caller.device) throw new AppError(403, 'cli-only', '该命令只能从本机命令行调用')
  if (!headless) throw new AppError(403, 'local-only', '请在这台电脑的 Latch 桌面端管理插件。')
  if (kind === 'packages' && /^plugin-packages\/[^/]+\/dev$/u.test(route))
    throw new AppError(403, 'local-only', '自动构建只能由这台电脑上的桌面端开启。')
  if (ssh && kind === 'settings' && /^apps\/[^/]+\/pages\/[^/]+\/login$/u.test(route))
    throw new AppError(403, 'local-only', '请在这台电脑的终端中登录。')
  const grant = ssh ? sshPluginGrant(devices, request.req.headers['x-latch-ssh-device-id']) : undefined
  const methodCall = ssh && kind === 'settings' && /^apps\/[^/]+\/pages\/[^/]+\/methods\//u.test(route)
  const methodGesture = methodCall && request.req.headers['x-latch-ssh-gesture'] === '1'

  // The handlers for mixed actions check L3 only when the parsed input widens authority. In particular
  // external/find with a new Git source calls authorizeGit before connecting or adding an allowance.
  const read =
    method === 'GET'
    || method === 'HEAD'
    // Without a gesture the method handler can only run a registered view method.
    || (methodCall && !methodGesture)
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
    ...(grant ? { sshPlugin: { recheck: grant.recheck, methodGesture } } : {}),
    device: {
      id: grant?.id ?? 'cli',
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
