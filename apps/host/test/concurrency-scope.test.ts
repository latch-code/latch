import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type AppSnapshot, type PluginPackageBundle, type TaskSummary, type WorkspaceInfo } from '@latch-code/protocol'
import { PluginRegistry } from '@latch-code/core'
import { AppError, type Bridge, type HarnessDriver, type HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { AppBuilds } from '../src/app-builds.ts'
import { AuditLog } from '../src/audit.ts'
import { PluginAssets } from '../src/plugin-assets.ts'
import { createPluginPackageRoutes } from '../src/plugin-package-routes.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function host(options: TestHostOptions = {}): Promise<TestHost> {
  const started = await startTestHost(options)
  cleanups.push(() => started.close())
  return started
}

function appBundle(id: string): PluginPackageBundle {
  return {
    manifest: {
      formatVersion: 2,
      id,
      name: `Plugin ${id}`,
      version: '1.0.0',
      description: 'Concurrency fixture',
      apps: [
        {
          id: 'main',
          title: 'Main',
          icon: 'list-checks',
          entry: 'src/index.tsx',
          dataVersion: 1,
          capabilities: {},
        },
      ],
    },
    files: [
      {
        path: 'src/index.tsx',
        content: 'export default function Main() { return null }\n',
      },
    ],
  }
}

describe('Host lock scoping and concurrency', () => {
  it('runs unrelated domain mutations concurrently without blocking behind a slow plugin toggle', async () => {
    const disposing = deferred()
    const releaseDispose = deferred()
    const slowPlugin: HarnessPlugin = {
      id: 'slow-dispose',
      name: 'Slow plugin',
      version: '1.0.0',
      description: 'Blocks in dispose',
      activate(ctx) {
        ctx.registerSkill({ id: 'note', name: 'Note', description: '', content: 'Note.' })
        ctx.onDispose(async () => {
          disposing.resolve()
          await releaseDispose.promise
        })
      },
    }
    const t = await host({ plugins: [slowPlugin] })
    const desktop = await t.enroll({ listener: 'unix' })

    // Start a slow write on the `plugins` domain queue.
    const disabling = desktop.request('plugins/slow-dispose', { method: 'POST', body: { enabled: false } })
    try {
      await disposing.promise

      // While `plugins` is blocked in dispose, writes on `preferences`, `workspaces`, and `customization` complete immediately.
      const prefRes = await desktop.request('preferences', { method: 'PUT', body: { defaults: { harnessId: 'standard' } } })
      expect(prefRes.status).toBe(200)

      const folder = await mkdtemp(join(tmpdir(), 'latch-domain-ws-'))
      cleanups.push(() => rm(folder, { recursive: true, force: true }))
      const wsRes = await desktop.addFolders({ paths: [folder], name: 'Parallel Project' })
      expect(wsRes.status).toBe(201)

      const customRes = await desktop.request('customization/reset', {
        method: 'POST',
        body: { requestId: randomUUID(), baseRevision: 0 },
      })
      expect(customRes.status).toBe(200)
    } finally {
      releaseDispose.resolve()
    }
    expect((await disabling).status).toBe(200)
  })

  it('allows concurrent session starts in the same project via shared lock, serializes workspace removal fairly, and lets metadata PATCH skip project lock', async () => {
    const entered = new Set<string>()
    const bothInside = deferred()
    const releaseStarts = deferred()
    const tasks = new Map<string, TaskSummary>()

    const parallelDriver: HarnessDriver = {
      id: 'parallel-harness',
      name: 'Parallel Harness',
      version: '1.0.0',
      description: 'Waits at a barrier inside createTask',
      create() {
        const bridge: Bridge = {
          async start() {},
          async createTask(input) {
            const id = `task-${randomUUID()}`
            entered.add(id)
            if (entered.size === 2) bothInside.resolve()
            await releaseStarts.promise
            const summary: TaskSummary = {
              id,
              harnessId: 'parallel-harness',
              title: input.prompt || 'task',
              status: 'idle',
              updatedAt: new Date().toISOString(),
              ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
              ...(input.cwd ? { cwd: input.cwd } : {}),
            }
            tasks.set(id, summary)
            return { sessionId: id }
          },
          async listTasks() {
            return [...tasks.values()]
          },
          async detail(id) {
            const summary = tasks.get(id)
            if (!summary) throw new AppError(404, 'task-not-found', '找不到会话')
            return { summary, messages: [], approvals: [], liveText: '', cursor: 0 }
          },
          async prompt() {},
          async cancel() {
            return false
          },
          async decide() {
            return false
          },
          approvals() {
            return []
          },
          subscribe() {
            return () => {}
          },
          async close() {},
        }
        return bridge
      },
    }

    const driverPlugin: HarnessPlugin = {
      id: 'parallel-plugin',
      name: 'Parallel Plugin',
      version: '1.0.0',
      description: 'Registers parallel harness',
      activate(ctx) {
        ctx.registerHarness(parallelDriver)
      },
    }

    const t = await host({ plugins: [driverPlugin] })
    const desktop = await t.enroll({ listener: 'unix' })
    const folder = await mkdtemp(join(tmpdir(), 'latch-rw-ws-'))
    cleanups.push(() => rm(folder, { recursive: true, force: true }))
    const createdWs = (await (await desktop.addFolders({ paths: [folder], name: 'RW Project' })).json()) as {
      workspace: WorkspaceInfo
    }
    const workspaceId = createdWs.workspace.id

    // Start two tasks concurrently in the SAME project: both must enter createTask simultaneously (proving shared lock).
    const first = desktop.request('tasks', {
      body: { prompt: 'one', mode: 'agent', requestId: randomUUID(), harnessId: 'parallel-harness', workspaceId },
    })
    const second = desktop.request('tasks', {
      body: { prompt: 'two', mode: 'agent', requestId: randomUUID(), harnessId: 'parallel-harness', workspaceId },
    })
    try {
      const early = await Promise.race([
        bothInside.promise.then(() => undefined),
        first.then(async res => ({ which: 'first', status: res.status, body: await res.text() })),
        second.then(async res => ({ which: 'second', status: res.status, body: await res.text() })),
      ])
      expect(early).toBeUndefined()
      expect(entered.size).toBe(2)

      // Metadata-only PATCH (rename, no `order`) must complete immediately even while both shared readers hold the project lock.
      const renamed = await desktop.request(`workspaces/${workspaceId}`, {
        method: 'PATCH',
        body: { name: 'Renamed While Starting' },
      })
      expect(renamed.status).toBe(200)
      expect(((await renamed.json()) as { workspace: WorkspaceInfo }).workspace.name).toBe('Renamed While Starting')

      // Queue an exclusive workspace DELETE while the two readers hold the shared lock.
      const deleting = desktop.request(`workspaces/${workspaceId}`, { method: 'DELETE' })
      // Yield briefly so DELETE enters the fair waiter queue ahead of any subsequent reader.
      await new Promise(resolve => setTimeout(resolve, 25))
      // Queue a 3rd start behind the exclusive DELETE: fairness guarantees DELETE runs before this 3rd start!
      const third = desktop.request('tasks', {
        body: { prompt: 'three', mode: 'agent', requestId: randomUUID(), harnessId: 'parallel-harness', workspaceId },
      })

      releaseStarts.resolve()
      expect((await first).status).toBe(201)
      expect((await second).status).toBe(201)
      // DELETE ran exclusively once the two idle tasks finished creating (sessions are idle so removal succeeds).
      expect((await deleting).status).toBe(200)
      // The 3rd start queued behind DELETE sees the workspace is already removed!
      const thirdRes = await third
      expect(thirdRes.status).toBe(400)
      expect(await thirdRes.json()).toMatchObject({ error: 'workspace-unavailable' })
    } finally {
      releaseStarts.resolve()
    }
  })

  it('retires non-harness tool plugins gracefully during active runs while still refusing to disable busy harnesses', async () => {
    const registry = new PluginRegistry()
    cleanups.push(() => registry.close())
    let disposed = 0
    registry.register({
      id: 'provider-p',
      name: 'Provider',
      version: '1.0.0',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'p',
          name: 'P',
          model: 'p',
          async *stream() {
            yield { type: 'text', text: 'ok' }
          },
        })
      },
    })
    registry.register({
      id: 'tool-p',
      name: 'Tool',
      version: '1.0.0',
      description: '',
      activate(ctx) {
        ctx.registerTool({
          name: 'slow_tool',
          description: 'Slow tool',
          parameters: { type: 'object', properties: {} },
          requiresApproval: false,
          async execute() {
            return { text: 'done' }
          },
        })
        ctx.onDispose(() => {
          disposed++
        })
      },
    })
    await registry.enable('provider-p')
    await registry.enable('tool-p')

    const activeLease = registry.acquire('p')
    expect(activeLease.tools.map(tool => tool.name)).toEqual(['slow_tool'])

    // Default disable remains strict (409 plugin-in-use).
    await expect(registry.disable('tool-p')).rejects.toMatchObject({ status: 409, code: 'plugin-in-use' })

    // Graceful retirement succeeds immediately: active lease keeps working, new runs no longer see the disabled tool.
    await registry.disable('tool-p', { retire: true })
    expect(registry.list().find(plugin => plugin.id === 'tool-p')?.enabled).toBe(false)
    expect(disposed).toBe(0)
    const nextLease = registry.acquire('p')
    expect(nextLease.tools).toEqual([])
    nextLease.release()

    // Old generation disposes automatically as soon as the active run releases its lease.
    activeLease.release()
    await expect.poll(() => disposed).toBe(1)

    // End-to-end via Host HTTP API: disabling a non-harness tool plugin while leased succeeds with 200.
    let toolDisposed = 0
    const t = await host({
      plugins: [
        {
          id: 'live-tool',
          name: 'Live Tool',
          version: '1.0.0',
          description: '',
          activate(ctx) {
            ctx.registerTool({
              name: 'live_tool',
              description: 'Live tool',
              parameters: { type: 'object', properties: {} },
              requiresApproval: false,
              async execute() {
                return { text: 'ok' }
              },
            })
            ctx.onDispose(() => {
              toolDisposed++
            })
          },
        },
      ],
    })
    const desktop = await t.enroll({ listener: 'unix' })
    const hostLease = t.host.registry.acquire('demo')
    expect(hostLease.tools.some(tool => tool.name === 'live_tool')).toBe(true)
    const disabledRes = await desktop.request('plugins/live-tool', { method: 'POST', body: { enabled: false } })
    expect(disabledRes.status).toBe(200)
    expect(t.host.registry.list().find(plugin => plugin.id === 'live-tool')?.enabled).toBe(false)
    expect(toolDisposed).toBe(0)
    hostLease.release()
    await expect.poll(() => toolDisposed).toBe(1)
  })

  it('renames a busy Harness in place without detaching running sessions, while still refusing runtime changes', async () => {
    const t = await host()
    const desktop = await t.enroll({ listener: 'unix' })
    const stateFile = join(t.root, 'fake-acp-rename.json')
    await desktop.confirmedJson('agents', {
      body: {
        id: 'fake',
        name: 'Original Fake',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_STATE: stateFile, FAKE_ACP_MODES: 'read-only,auto' },
      },
    })
    const created = await desktop.confirmedJson<{ sessionId: string }>('tasks', {
      body: { prompt: 'delegate stop', requestId: randomUUID(), harnessId: 'fake' },
    })
    await expect.poll(() => t.host.bridge.approvals().some(item => item.sessionId === created.sessionId), { timeout: 10_000 }).toBe(true)

    // Metadata-only rename succeeds with 200 while the Harness has an active session waiting for approval.
    const renamed = await desktop.request('agents/fake', { method: 'PUT', body: { name: 'Renamed Fake' } })
    expect(renamed.status).toBe(200)
    const snapshot = await desktop.json<AppSnapshot>('snapshot')
    expect(snapshot.catalog?.harnesses.find(h => h.id === 'fake')?.capabilities.display.label).toBe('Renamed Fake')
    // The running session stayed undisturbed!
    expect(snapshot.tasks.find(task => task.id === created.sessionId)?.status).toBe('waiting-approval')

    // Changing a runtime field (disabling) while the session is still active still refuses with 409 harness-busy.
    const disabled = await desktop.request('agents/fake', { method: 'PUT', body: { enabled: false } })
    expect(disabled.status).toBe(409)
    expect(await disabled.json()).toMatchObject({ error: 'harness-busy' })
  })

  it('builds different plugin packages concurrently and isolates read requests from write/build concurrency limits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-pkg-conc-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dataDir = join(root, 'data')
    await mkdir(dataDir, { recursive: true })
    const audit = await AuditLog.open(dataDir)
    cleanups.push(() => audit.close())
    const assets = await PluginAssets.open(dataDir, { audit })
    cleanups.push(() => assets.close())
    const builds = await AppBuilds.open(dataDir, Date.now)
    const registry = new PluginRegistry()
    cleanups.push(() => registry.close())

    const building = new Set<string>()
    const bothBuilding = deferred()
    const releaseBuilds = deferred()
    let serialTail: Promise<unknown> = Promise.resolve()

    const routes = createPluginPackageRoutes<{ deviceId: string }>({
      assets,
      external: {
        fetch: globalThis.fetch,
        dataDir,
        home: root,
        protectedPaths: [],
        async authorizeGit() {
          return undefined
        },
      },
      npm: {
        fetch: globalThis.fetch,
        settings: () => ({ registry: null, revision: '0'.repeat(64) }),
        async configure() {
          return { audited: true }
        },
      },
      registry,
      installedIds: new Set<string>(),
      builds,
      async build(bundle) {
        building.add(bundle.manifest.id)
        if (building.size === 2) bothBuilding.resolve()
        await releaseBuilds.promise
        return {
          status: 'ok',
          typeChecked: true,
          durationMs: 1,
          diagnostics: [],
          modules: [
            {
              appId: 'main',
              hash: 'a'.repeat(64),
              code: 'export default function Main() { return null }',
            },
          ],
        }
      },
      authorize(caller) {
        return { actor: { deviceId: caller.deviceId, listener: 'unix', via: 'http' }, authorize() {} }
      },
      async confirm() {},
      serial(actor, operation) {
        const next = serialTail.then(() => {
          actor.authorize()
          return operation()
        })
        serialTail = next.then(
          () => {},
          () => {},
        )
        return next
      },
      async unmount() {},
      async mount() {},
      changed() {},
    })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      void routes.handle(req, res, { deviceId: `dev_${'A'.repeat(22)}` }, url.pathname, req.method ?? 'GET').catch(error => {
        const status = error instanceof AppError ? error.status : 500
        const code = error instanceof AppError ? error.code : 'internal-error'
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: code, message: error instanceof Error ? error.message : String(error) }))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise(resolve => server.close(() => resolve())))
    const address = server.address() as { port: number }
    const base = `http://127.0.0.1:${address.port}/link/api`

    const savePkg = async (id: string) => {
      const res = await fetch(`${base}/plugin-packages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: randomUUID(), bundle: appBundle(id) }),
      })
      const bodyText = await res.text()
      expect(res.status, bodyText).toBe(201)
      return (JSON.parse(bodyText) as { package: { revision: string } }).package.revision
    }
    const revA = await savePkg('pkg-a')
    const revB = await savePkg('pkg-b')
    const revC = await savePkg('pkg-c')

    // Start two builds for different plugins from the same device: both execute in parallel (per-plugin buildTails).
    const buildA = fetch(`${base}/plugin-packages/pkg-a/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: randomUUID(), revision: revA }),
    })
    const buildB = fetch(`${base}/plugin-packages/pkg-b/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: randomUUID(), revision: revB }),
    })
    try {
      await bothBuilding.promise
      expect([...building].sort()).toEqual(['pkg-a', 'pkg-b'])

      // Even with the per-device write pool saturated (2/2 builds in flight), reads and reviews still succeed!
      const [listRes, detailRes, reviewRes] = await Promise.all([
        fetch(`${base}/plugin-packages`),
        fetch(`${base}/plugin-packages/pkg-a`),
        fetch(`${base}/plugin-packages/review`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ bundle: appBundle('pkg-preview') }),
        }),
      ])
      expect(listRes.status).toBe(200)
      expect(detailRes.status).toBe(200)
      expect(reviewRes.status).toBe(200)

      // Meanwhile a 3rd concurrent write/build from the same device is still capped at 429 plugin-package-busy.
      const buildC = await fetch(`${base}/plugin-packages/pkg-c/build`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ requestId: randomUUID(), revision: revC }),
      })
      expect(buildC.status).toBe(429)
      expect(await buildC.json()).toMatchObject({ error: 'plugin-package-busy' })
    } finally {
      releaseBuilds.resolve()
    }
    expect((await buildA).status).toBe(200)
    expect((await buildB).status).toBe(200)
  })
})
