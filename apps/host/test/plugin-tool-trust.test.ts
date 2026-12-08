import { randomUUID } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createPluginPackageTemplate,
  type ConfirmationTicket,
  type CustomAgent,
  type PluginInfo,
  type PluginPackageDetail,
  type PluginToolTrust,
  type PluginToolTrustItem,
  type TaskDetail,
} from '@latch-code/protocol'
import type { HarnessPlugin, ModelProvider, PluginAgentBridge } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function toolTrustRoute(id: string) {
  return `plugins/${encodeURIComponent(id)}/tool-trust`
}

async function outsideReadOf(host: TestHost, sessionId: string): Promise<boolean> {
  const files = (await readdir(host.dataDir, { recursive: true })).filter(name => name.endsWith('runtime.json'))
  for (const file of files) {
    const saved = JSON.parse(await readFile(join(host.dataDir, file), 'utf8')) as {
      tasks?: Record<string, { outsideRead?: boolean }>
    }
    if (saved.tasks?.[sessionId]) return saved.tasks[sessionId].outsideRead === true
  }
  throw new Error(`no runtime record of ${sessionId}`)
}

async function confirmAndPut(
  owner: TestDevice,
  pluginId: string,
  body: { toolName: string; trust: PluginToolTrust },
): Promise<{ tools: PluginToolTrustItem[]; ticket: ConfirmationTicket }> {
  const denied = await owner.request(toolTrustRoute(pluginId), { method: 'PUT', body })
  expect(denied.status).toBe(403)
  const ticket = ((await denied.json()) as { confirmation: ConfirmationTicket }).confirmation
  expect(ticket).toMatchObject({
    action: 'policy.change',
    form: 'policy.several',
  })
  await expect
    .poll(async () => (await owner.json<{ confirmation: ConfirmationTicket }>(`confirmations/${ticket.id}`)).confirmation.status)
    .toBe('approved')
  const updated = await owner.json<{ tools: PluginToolTrustItem[] }>(toolTrustRoute(pluginId), {
    method: 'PUT',
    body,
    confirmation: ticket.id,
  })
  return { tools: updated.tools, ticket }
}

async function setupWithPlugin(options: { tls?: boolean } = {}) {
  let bridge: PluginAgentBridge | undefined
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  const provider: ModelProvider = {
    id: 'trust-model',
    name: 'Trust fixture model',
    model: 'test',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'user' && last.content.includes('CALL_TWICE')) {
        yield {
          type: 'tool-call',
          call: { id: `call-1-${randomUUID()}`, name: 'ext_notify', arguments: { message: 'first' } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'tool' && last.content === 'sent:first') {
        yield {
          type: 'tool-call',
          call: { id: `call-2-${randomUUID()}`, name: 'ext_notify', arguments: { message: 'second' } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (last.role === 'user' && last.content.includes('CALL_ONCE')) {
        yield {
          type: 'tool-call',
          call: { id: `call-once-${randomUUID()}`, name: 'ext_notify', arguments: { message: 'ping' } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text', text: 'Done.' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const plugin: HarnessPlugin = {
    id: 'ext-relay',
    name: 'External Relay',
    version: '1.0.0',
    description: 'Third-party fixture plugin',
    activate(ctx) {
      ctx.registerProvider(provider)
      bridge = ctx.agents
      ctx.registerTool({
        name: 'ext_notify',
        title: 'Send notice',
        description: 'Deliver a notice through the external relay',
        parameters: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        // Even if the plugin claims no approval is needed, Latch starts at R2.
        requiresApproval: false,
        preview: async args => ({ title: `Send notice: ${String(args.message ?? '')}`, summary: `Deliver ${String(args.message ?? '')}` }),
        async execute(args) {
          calls.push({ tool: 'ext_notify', args })
          return { text: `sent:${String(args.message ?? '')}` }
        },
      })
    },
  }
  const host = await startTestHost({ providerId: provider.id, plugins: [plugin], ...(options.tls ? { tls: true } : {}) })
  cleanups.push(() => host.close())
  const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })
  return { host, owner, bridge: () => bridge!, calls }
}

const taskDetail = (owner: TestDevice, sessionId: string) => owner.json<TaskDetail>(`tasks/${sessionId}`)

describe('plugin tool approval trust', () => {
  it('keeps R2 as the default fallback, protects built-in plugins, requires local confirmation to widen, and allows remote tightening', async () => {
    const { host, owner } = await setupWithPlugin({ tls: true })
    const remote = await host.enroll({ listener: 'tls', scopes: ['view', 'admin'] })

    const { plugins } = await owner.json<{ plugins: PluginInfo[] }>('plugins')
    expect(plugins.find(item => item.id === 'ext-relay')).toMatchObject({ toolTrust: true })
    expect(plugins.find(item => item.id === 'workspace-files')?.toolTrust).toBeUndefined()

    // Built-in plugins cannot be queried or widened via tool-trust.
    expect((await owner.request(toolTrustRoute('workspace-files'))).status).toBe(400)
    expect(
      (await owner.request(toolTrustRoute('workspace-files'), { method: 'PUT', body: { toolName: 'write_file', trust: 'auto' } })).status,
    ).toBe(400)
    expect((await owner.request(toolTrustRoute('no-such-plugin'))).status).toBe(404)

    // Initial state defaults to ask (R2).
    const initial = await owner.json<{ tools: PluginToolTrustItem[] }>(toolTrustRoute('ext-relay'))
    expect(initial.tools).toEqual([
      {
        name: 'ext_notify',
        title: 'Send notice',
        description: 'Deliver a notice through the external relay',
        trust: 'ask',
        registered: true,
      },
    ])

    // Widening an unknown tool is refused.
    expect(
      (await owner.request(toolTrustRoute('ext-relay'), { method: 'PUT', body: { toolName: 'unknown_tool', trust: 'session' } })).status,
    ).toBe(400)

    // Remote admin cannot widen.
    const remoteWiden = await remote.request(toolTrustRoute('ext-relay'), {
      method: 'PUT',
      body: { toolName: 'ext_notify', trust: 'auto' },
    })
    expect(remoteWiden.status).toBe(403)

    // Local admin widens ask -> auto with local confirmation, preview facts, and policy.changed audit.
    const { tools, ticket } = await confirmAndPut(owner, 'ext-relay', { toolName: 'ext_notify', trust: 'auto' })
    expect(tools[0]?.trust).toBe('auto')
    expect(ticket.lines).toEqual([
      { label: '插件', value: 'External Relay (ext-relay)' },
      { label: '工具', value: 'Send notice (ext_notify)' },
      { label: '权限', value: '每次确认 → 不再询问' },
    ])

    const savedPolicy = JSON.parse(await readFile(join(host.dataDir, 'policy.json'), 'utf8')) as {
      pluginToolTrust?: Array<{ pluginId: string; toolName: string; trust: string }>
    }
    expect(savedPolicy.pluginToolTrust).toEqual([{ pluginId: 'ext-relay', toolName: 'ext_notify', trust: 'auto' }])

    const auditRecords = (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; stepup: string; detail: { fields?: string[]; lowering?: boolean } })
    expect(auditRecords.at(-1)).toMatchObject({
      action: 'policy.changed',
      stepup: 'lpc-local',
      detail: { fields: ['pluginToolTrust'], lowering: false },
    })

    // Remote admin CAN tighten auto -> session and reset all back to ask without confirmation.
    const lowered = await remote.json<{ tools: PluginToolTrustItem[] }>(toolTrustRoute('ext-relay'), {
      method: 'PUT',
      body: { toolName: 'ext_notify', trust: 'session' },
    })
    expect(lowered.tools[0]?.trust).toBe('session')

    const reset = await remote.json<{ tools: PluginToolTrustItem[] }>(toolTrustRoute('ext-relay'), {
      method: 'PUT',
      body: { reset: true },
    })
    expect(reset.tools[0]?.trust).toBe('ask')
    const afterReset = JSON.parse(await readFile(join(host.dataDir, 'policy.json'), 'utf8')) as {
      pluginToolTrust?: unknown
    }
    expect(afterReset.pluginToolTrust).toBeUndefined()
  }, 30_000)

  it('enforces ask (R2), session (R1 with allow_always in chat, still asks unattended), and auto (R0 unattended) while preserving outsideRead and preview', async () => {
    const { host, owner, bridge, calls } = await setupWithPlugin()
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: 'Relay Agent', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
    })

    // 1. Default ask (R2): asks without allow_always.
    const defaultTask = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'CALL_ONCE', requestId: randomUUID(), harnessId: 'standard', mode: 'agent' },
    })
    await expect
      .poll(async () => (await taskDetail(owner, defaultTask.sessionId)).summary.status, { timeout: 15_000 })
      .toBe('waiting-approval')
    const defaultDetail = await taskDetail(owner, defaultTask.sessionId)
    expect(defaultDetail.approvals[0]?.risk).toBe('R2')
    expect(defaultDetail.approvals[0]?.plugin).toEqual({ id: 'ext-relay', name: 'External Relay' })
    expect(defaultDetail.approvals[0]?.options?.some(option => option.kind === 'allow_always')).toBe(false)
    await owner.json(`approvals/${defaultDetail.approvals[0]!.id}`, { method: 'POST', body: { decision: 'reject' } })
    await expect.poll(async () => (await taskDetail(owner, defaultTask.sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')

    // 2. Widen to session (R1): interactive chat offers allow_always and skips the second prompt in that session.
    await confirmAndPut(owner, 'ext-relay', { toolName: 'ext_notify', trust: 'session' })
    const sessionTask = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'CALL_TWICE', requestId: randomUUID(), harnessId: 'standard', mode: 'agent' },
    })
    await expect
      .poll(async () => (await taskDetail(owner, sessionTask.sessionId)).summary.status, { timeout: 15_000 })
      .toBe('waiting-approval')
    const firstAsk = await taskDetail(owner, sessionTask.sessionId)
    expect(firstAsk.approvals[0]?.risk).toBe('R1')
    expect(firstAsk.approvals[0]?.options?.some(option => option.kind === 'allow_always')).toBe(true)
    await owner.json(`approvals/${firstAsk.approvals[0]!.id}`, {
      method: 'POST',
      body: { decision: 'allow', optionId: 'allow_always' },
    })
    await expect.poll(async () => (await taskDetail(owner, sessionTask.sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')
    expect(calls.map(item => item.args.message)).toEqual(['first', 'second'])
    expect(await outsideReadOf(host, sessionTask.sessionId)).toBe(true)

    // Unattended trigger under session (R1) STILL asks!
    const unattendedR1 = await bridge().trigger({
      requestId: `evt_r1_${randomUUID()}`,
      agentId: agent.id,
      threadKey: 'thread-r1',
      prompt: 'CALL_ONCE',
    })
    await expect
      .poll(async () => (await taskDetail(owner, unattendedR1.sessionId)).summary.status, { timeout: 15_000 })
      .toBe('waiting-approval')
    const r1Detail = await taskDetail(owner, unattendedR1.sessionId)
    expect(r1Detail.approvals[0]?.risk).toBe('R1')
    await owner.json(`approvals/${r1Detail.approvals[0]!.id}`, { method: 'POST', body: { decision: 'reject' } })
    await expect.poll(async () => (await taskDetail(owner, unattendedR1.sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')

    // 3. Widen to auto (R0): runs automatically in interactive AND unattended sessions while preserving outsideRead & preview!
    await confirmAndPut(owner, 'ext-relay', { toolName: 'ext_notify', trust: 'auto' })
    const interactiveAuto = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'CALL_ONCE', requestId: randomUUID(), harnessId: 'standard', mode: 'agent' },
    })
    await expect.poll(async () => (await taskDetail(owner, interactiveAuto.sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')
    expect(await outsideReadOf(host, interactiveAuto.sessionId)).toBe(true)
    const interactiveDetail = await taskDetail(owner, interactiveAuto.sessionId)
    const interactiveToolMsg = interactiveDetail.messages.find(msg => msg.role === 'tool' && msg.toolName === 'ext_notify')
    expect(interactiveToolMsg?.tool?.title).toBe('Send notice: ping')
    expect(interactiveToolMsg?.text).toContain('sent:ping')

    const unattendedAuto = await bridge().trigger({
      requestId: `evt_auto_${randomUUID()}`,
      agentId: agent.id,
      threadKey: 'thread-auto',
      prompt: 'CALL_ONCE',
    })
    await expect.poll(async () => (await taskDetail(owner, unattendedAuto.sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')
    expect(await outsideReadOf(host, unattendedAuto.sessionId)).toBe(true)
    const autoDetail = await taskDetail(owner, unattendedAuto.sessionId)
    const toolMsg = autoDetail.messages.find(msg => msg.role === 'tool' && msg.toolName === 'ext_notify')
    expect(toolMsg?.tool?.title).toBe('Send notice: ping')
    expect(toolMsg?.text).toContain('sent:ping')
  }, 45_000)

  it('clears saved pluginToolTrust entries when the plugin package is uninstalled', async () => {
    const host = await startTestHost({})
    cleanups.push(() => host.close())
    const owner = await host.enroll({ listener: 'unix', dataScope: 'all' })

    const bundle = createPluginPackageTemplate('tool', 'pkg-trust-clear')
    const created = (
      await owner.json<{ package: PluginPackageDetail }>('plugin-packages', {
        body: { requestId: randomUUID(), bundle },
      })
    ).package

    // Apply the package with local confirmation.
    const applyBody = { requestId: randomUUID(), revision: created.revision }
    const denied = await owner.request(`plugin-packages/${created.id}/apply`, { body: applyBody })
    expect(denied.status).toBe(403)
    const ticket = ((await denied.json()) as { confirmation: ConfirmationTicket }).confirmation
    await expect
      .poll(async () => (await owner.json<{ confirmation: ConfirmationTicket }>(`confirmations/${ticket.id}`)).confirmation.status)
      .toBe('approved')
    const applied = (
      await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${created.id}/apply`, {
        body: applyBody,
        confirmation: ticket.id,
      })
    ).package

    const listed = await owner.json<{ tools: PluginToolTrustItem[] }>(toolTrustRoute(created.id))
    expect(listed.tools.length).toBeGreaterThan(0)
    const toolName = listed.tools[0]!.name
    await confirmAndPut(owner, created.id, { toolName, trust: 'auto' })

    const beforeDelete = JSON.parse(await readFile(join(host.dataDir, 'policy.json'), 'utf8')) as {
      pluginToolTrust?: Array<{ pluginId: string; toolName: string; trust: string }>
    }
    expect(beforeDelete.pluginToolTrust).toEqual([{ pluginId: created.id, toolName, trust: 'auto' }])

    // Uninstall the package -> tool trust must be revoked cleanly.
    const del = await owner.request(`plugin-packages/${created.id}`, {
      method: 'DELETE',
      body: { requestId: randomUUID(), baseRevision: applied.revision },
    })
    expect(del.status).toBe(200)

    const afterDelete = JSON.parse(await readFile(join(host.dataDir, 'policy.json'), 'utf8')) as {
      pluginToolTrust?: unknown
    }
    expect(afterDelete.pluginToolTrust).toBeUndefined()
  }, 30_000)
})
