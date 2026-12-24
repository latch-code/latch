import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ACP_REGISTRY_URL, parseAcpRegistryDocument, type AcpRegistryResponse } from '@latch-code/protocol'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function openHost(options: Parameters<typeof startTestHost>[0] = {}): Promise<TestHost> {
  const host = await startTestHost({ officialCatalog: false, ...options })
  cleanups.push(() => host.close())
  return host
}

describe('official ACP Agent Registry', () => {
  it('normalizes registry distributions into bare local commands, links verified presets, and strips unsafe env or non-https links', () => {
    const parsed = parseAcpRegistryDocument({
      version: '1.2.0',
      agents: [
        {
          id: 'codex-acp',
          name: 'Codex',
          version: '2.17.0',
          description: 'Codex adapter',
          license: 'Apache-2.0',
          distribution: { npx: { package: '@agentclientprotocol/codex-acp@2.17.0' } },
        },
        {
          id: 'gemini',
          name: 'Gemini CLI',
          version: '0.74.1',
          description: 'Gemini CLI',
          license: 'Apache-2.0',
          website: 'http://insecure.example/gemini',
          repository: 'https://github.com/google-gemini/gemini-cli',
          distribution: {
            npx: {
              package: '@google/gemini-cli@0.74.1',
              args: ['--acp'],
              env: {
                GEMINI_API_KEY: 'should-be-dropped',
                LATCH_API_KEY: 'should-be-dropped',
                NODE_OPTIONS: '--require /tmp/evil.js',
                GEMINI_SANDBOX: 'false',
              },
            },
          },
        },
        {
          id: 'fast-agent',
          name: 'fast-agent',
          version: '0.10.66',
          description: 'Python ACP agent',
          license: 'Apache-2.0',
          distribution: { uvx: { package: 'fast-agent-acp==0.10.66', args: ['-x'] } },
        },
      ],
    })
    expect(parsed).toBeDefined()
    expect(parsed!.version).toBe('1.2.0')
    expect(parsed!.entries).toHaveLength(3)

    // Linked active preset uses Latch's verified preset command rather than npx.
    expect(parsed!.entries[0]).toMatchObject({
      id: 'codex-acp',
      presetId: 'codex',
      command: 'codex',
      args: [],
    })

    //Retired `gemini` preset is NOT attached as presetId; command is bare `gemini`, secrets & reserved env dropped, http URL dropped.
    expect(parsed!.entries[1]).toEqual({
      id: 'gemini',
      name: 'Gemini CLI',
      version: '0.74.1',
      description: 'Gemini CLI',
      license: 'Apache-2.0',
      homepage: 'https://github.com/google-gemini/gemini-cli',
      repository: 'https://github.com/google-gemini/gemini-cli',
      distribution: ['npx'],
      command: 'gemini',
      args: ['--acp'],
      env: { GEMINI_SANDBOX: 'false' },
      install: 'npm i -g @google/gemini-cli',
    })

    expect(parsed!.entries[2]).toMatchObject({
      id: 'fast-agent',
      command: 'fast-agent-acp',
      args: ['-x'],
      install: 'uv tool install fast-agent-acp',
    })
  })

  it('serves the bundled registry snapshot offline with local command detection, requires admin scope, and refreshes on demand via egress fetch', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'latch-acp-reg-bin-'))
    cleanups.push(() => rm(binDir, { recursive: true, force: true }))
    await mkdir(binDir, { recursive: true })
    await writeFile(join(binDir, 'vtcode'), '#!/bin/sh\nexit 0\n')
    await chmod(join(binDir, 'vtcode'), 0o755)

    let nowMs = Date.parse('2026-12-24T12:00:00.000Z')
    const calls: Array<{ url: string; init?: RequestInit }> = []
    let nextStatus = 200
    let nextBody: unknown = {
      version: '1.1.0',
      agents: [
        {
          id: 'vtcode',
          name: 'VT Code',
          version: '0.99.0',
          description: 'Updated VT Code',
          license: 'MIT',
          repository: 'https://github.com/vinhnx/vtcode',
          distribution: {
            binary: {
              'darwin-aarch64': { cmd: './vtcode', args: ['acp'], env: { VT_ACP_ENABLED: '1' } },
            },
          },
        },
      ],
    }

    const host = await openHost({
      now: () => nowMs,
      commandDirectories: () => [binDir],
      acpRegistry: {
        enabled: true,
        fetch: async (input, init) => {
          calls.push({ url: String(input), init })
          return new Response(typeof nextBody === 'string' ? nextBody : JSON.stringify(nextBody), {
            status: nextStatus,
            headers: { 'content-type': 'application/json' },
          })
        },
      },
    })

    const viewer = await host.enroll({ listener: 'loopback-tcp', name: 'Viewer', scopes: ['view'] })
    const denied = await viewer.request('acp-registry')
    expect(denied.status).toBe(403)

    const admin = await host.enroll({ listener: 'unix', name: 'Admin' })
    const bundled = await admin.json<AcpRegistryResponse>('acp-registry')
    expect(bundled.source).toBe('bundled')
    expect(bundled.refreshAvailable).toBe(true)
    expect(bundled.agents.length).toBeGreaterThanOrEqual(40)
    expect(calls).toHaveLength(0)
    const vtBundled = bundled.agents.find(item => item.id === 'vtcode')
    expect(vtBundled?.detected.found).toBe(true)
    expect(bundled.agents.find(item => item.id === 'amp-acp')?.detected.found).toBe(false)

    // Explicit refresh hits fixed CDN URL with redirect: 'manual' and credentials: 'omit'.
    const refreshed = await admin.json<AcpRegistryResponse>('acp-registry?refresh=1')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe(ACP_REGISTRY_URL)
    expect(calls[0]?.init?.redirect).toBe('manual')
    expect(calls[0]?.init?.credentials).toBe('omit')
    expect(refreshed.source).toBe('remote')
    expect(refreshed.version).toBe('1.1.0')
    expect(refreshed.agents).toHaveLength(1)
    expect(refreshed.agents[0]).toMatchObject({ id: 'vtcode', version: '0.99.0', detected: { found: true } })

    // Cooldown prevents spamming CDN within 60 seconds.
    nowMs += 10_000
    await admin.json<AcpRegistryResponse>('acp-registry?refresh=1')
    expect(calls).toHaveLength(1)

    // Redirect or failure after cooldown preserves the cached snapshot and surfaces a safe fixed error.
    nowMs += 60_000
    nextStatus = 302
    const failed = await admin.json<AcpRegistryResponse>('acp-registry?refresh=1')
    expect(calls).toHaveLength(2)
    expect(failed.source).toBe('remote')
    expect(failed.version).toBe('1.1.0')
    expect(failed.refreshError).toContain('同步官方注册表失败')
  })
})
