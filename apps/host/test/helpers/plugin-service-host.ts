// Runs the service of a package as the Host does, in this process or, run as a program, in one a test can kill:
// `class` opens PluginServices by itself, `host` starts a whole test Host. It prints one line once it is set up.
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { PluginServiceDeclaration } from '@latch-code/protocol'
import type { PluginContext } from '@latch-code/sdk'
import { loadPluginPackage } from '../../src/plugin-packages.ts'
import { PluginServices, type PluginServiceTimings } from '../../src/plugin-services.ts'
import { startTestHost } from './host.ts'

export const SERVICE_PLUGIN = 'lifeline'

export function serviceDeclaration(greeting = 'hello'): PluginServiceDeclaration {
  return {
    id: 'gateway',
    title: 'Gateway',
    script: 'lib/server.mjs',
    args: ['--port', '{port}', '--token-file', '{tokenFile}', '--greeting', greeting],
    health: { path: '/healthz' },
  }
}

export async function openServices(root: string, greeting?: string, timings: Partial<PluginServiceTimings> = {}): Promise<PluginServices> {
  const tmpRoot = join(root, 'tmp')
  await mkdir(tmpRoot, { recursive: true })
  const services = await PluginServices.open({
    dataDir: join(root, 'data'),
    tmpRoot,
    owner: () => 'startup',
    enabled: () => true,
    audit: async () => {},
    log: () => {},
    changed: () => {},
    timings: { startPollMs: 25, ...timings },
  })
  services.claim({
    pluginId: SERVICE_PLUGIN,
    root: join(root, 'pkg'),
    services: [serviceDeclaration(greeting)],
    context: { settings: {}, onDispose() {} } as unknown as PluginContext,
  })
  await services.reconcile(SERVICE_PLUGIN)
  return services
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [mode, root, greeting] = process.argv.slice(2) as [string, string, string | undefined]
  if (mode === 'class') {
    await openServices(root, greeting)
    console.log(JSON.stringify({}))
  } else {
    const host = await startTestHost({
      demo: false,
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'workspace'),
      plugins: [await loadPluginPackage(join(root, 'pkg'))],
    })
    console.log(JSON.stringify({ root: host.root }))
  }
  setInterval(() => {}, 1000)
}
