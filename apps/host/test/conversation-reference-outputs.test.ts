import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createSnapshotStore, type StoredTask } from '@latch-code/core'
import type { Message, TaskDetail } from '@latch-code/protocol'
import type { ModelProvider } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { referenceMarker, REFERENCE_TOOL } from '../src/conversation-references.ts'
import { startTestHost } from './helpers/host.ts'

it('shares only frozen output text and terminal states within the source and destination scopes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ref-output-'))
  const dataDir = join(root, 'data'),
    workspaceRoot = join(root, 'work')
  const source = randomUUID(),
    ordinary = randomUUID(),
    privateTarget = randomUUID()
  const messages: Message[] = [
    { id: 'request', role: 'user', text: 'Check the sample.', reasoning: 'hidden-reasoning' },
    {
      id: 'success',
      role: 'tool',
      state: 'completed',
      text: 'display-only',
      tool: { kind: 'execute', input: 'hidden-argument', output: 'receipt 872' },
      attachments: [{ id: 'a'.repeat(22), name: 'hidden-attachment', mime: 'text/plain', kind: 'text', size: 4, sha256: 'a'.repeat(64) }],
    },
    { id: 'failure', role: 'tool', state: 'failed', text: 'summary', tool: { output: 'processing failed' } },
    { id: 'cancel', role: 'tool', state: 'cancelled', text: 'summary', tool: { output: 'processed 2 of 7' } },
    { id: 'pending', role: 'tool', state: 'running', text: 'summary', tool: { output: 'hidden-live' } },
    { id: 'think', role: 'tool', state: 'completed', text: 'summary', tool: { kind: 'think', output: 'hidden-thought' } },
    {
      id: 'input',
      role: 'tool',
      state: 'completed',
      text: 'hidden-simulator',
      toolName: 'latch-browser.device_type_text',
      tool: {
        kind: 'other',
        input: JSON.stringify({ udid: '22222222-2222-4222-8222-222222222222', text: 'hidden-simulator' }),
        output: 'hidden-simulator-result',
      },
    },
    {
      id: 'file',
      role: 'tool',
      state: 'completed',
      text: 'contents of the file',
      tool: { kind: 'read', locations: [join(workspaceRoot, 'data.txt')], output: 'contents of the file', outputWithoutFiles: 'file read' },
    },
  ]
  const task = (id: string, rows: Message[]): StoredTask => ({
    summary: {
      id,
      title: id,
      updatedAt: '2026-01-01T00:00:00.000Z',
      status: 'idle',
      mode: 'agent',
      workspaceId: 'default',
      cwd: workspaceRoot,
      ...(id === privateTarget ? { agentPrivate: true } : {}),
    },
    messages: rows,
    history: [],
    revision: 1,
  })
  const outputs: string[] = []
  const provider: ModelProvider = {
    id: 'ref-outputs',
    name: 'Reference output fixture',
    model: 'fixture',
    async *stream({ messages }) {
      const last = messages.at(-1)!
      if (last.role === 'tool') {
        outputs.push(last.content)
        yield { type: 'text', text: 'Acknowledged.' }
        yield { type: 'finish', reason: 'stop' }
      } else {
        const reference = /\[conversation-ref:([\da-f-]{36})\]/u.exec(last.content)![1]
        yield { type: 'tool-call', call: { id: randomUUID(), name: REFERENCE_TOOL.name, arguments: { reference } } }
        yield { type: 'finish', reason: 'tool-calls' }
      }
    },
  }
  try {
    await mkdir(workspaceRoot)
    const store = createSnapshotStore(join(dataDir, 'sessions'))
    try {
      await store.load()
      await store.commit({
        version: 1,
        receipts: {},
        tasks: { [source]: task(source, messages), [ordinary]: task(ordinary, []), [privateTarget]: task(privateTarget, []) },
      })
    } finally {
      await store.close()
    }
    const host = await startTestHost({
      dataDir,
      workspaceRoot,
      providerId: provider.id,
      plugins: [
        {
          id: provider.id,
          name: provider.name,
          version: '1',
          description: '',
          activate: ctx => {
            ctx.registerProvider(provider)
          },
        },
      ],
    })
    try {
      const all = await host.enroll({ listener: 'unix' })
      const work = await host.enroll({ scopes: ['view', 'run'], dataScope: 'work' })
      const files = await host.enroll({ scopes: ['view', 'run'], dataScope: 'files' })
      const grants = (target: string) => `tasks/${target}/conversation-references`
      const create = (device: TestDevice, target: string, requestId: string, include: boolean) =>
        device.request(grants(target), {
          method: 'POST',
          body: { requestId, source, history: 'all-settled', ...(include ? { includeToolOutputs: true } : {}) },
        })
      const grant = async (target: string, include: boolean, device = all) => {
        const id = randomUUID()
        const res = await create(device, target, id, include)
        expect(res.status, await res.clone().text()).toBe(200)
        expect((await create(device, target, id, !include)).status).toBe(409)
        return ((await res.json()) as { reference: string }).reference
      }
      const read = async (target: string, ref: string) => {
        const before = outputs.length
        await all.json(`tasks/${target}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: referenceMarker(ref) } })
        await expect.poll(async () => (await host.host.bridge.summary(target)).status).toBe('idle')
        expect(outputs).toHaveLength(before + 1)
        return outputs.at(-1)!
      }

      // Exercise the real HTTP scopes using the same source that is granted to the model.
      for (const [reader, expected] of [
        [work, 'file read'],
        [files, 'contents of the file'],
        [all, 'contents of the file'],
      ] as const) {
        const detail = await reader.json<TaskDetail>(`tasks/${source}`)
        expect(detail.messages.find(m => m.id === 'file')?.tool?.output).toBe(expected)
      }
      expect((await create(files, privateTarget, randomUUID(), true)).status).toBe(403)
      expect(
        (await all.request(grants(ordinary), { method: 'POST', body: { requestId: randomUUID(), source, includeToolOutputs: true } }))
          .status,
      ).toBe(400)
      const text = await grant(ordinary, false)
      expect(await read(ordinary, text)).not.toContain('receipt 872')
      const withTools = await grant(ordinary, true)
      const shared = await read(ordinary, withTools)
      expect(shared).not.toMatch(/hidden-|display-only|contents of the file/)
      expect(JSON.parse(shared).messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'tool', state: 'completed', text: 'receipt 872' }),
          expect.objectContaining({ role: 'tool', state: 'failed', text: 'processing failed' }),
          expect.objectContaining({ role: 'tool', state: 'cancelled', text: 'processed 2 of 7' }),
          expect.objectContaining({ role: 'tool', text: 'file read' }),
        ]),
      )
      const filesGrant = await grant(ordinary, true, files)
      expect(await read(ordinary, filesGrant)).toContain('file read')
      await all.json(`devices/${files.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
      expect(await read(ordinary, filesGrant)).not.toContain('receipt 872')
      const full = await grant(privateTarget, true)
      const privateOutput = await read(privateTarget, full)
      expect(privateOutput).toContain('contents of the file')
      expect(privateOutput).not.toMatch(/hidden-|display-only/)

      const original = host.host.bridge.conversationText.bind(host.host.bridge)
      const revised = vi.spyOn(host.host.bridge, 'conversationText').mockImplementation(async (id, selection, include) => {
        const result = await original(id, selection, include)
        if (id === source && typeof selection !== 'string')
          for (const row of result.messages) if (row.id === 'failure') row.state = 'completed'
        return result
      })
      try {
        expect(await read(ordinary, withTools)).not.toContain('processing failed')
      } finally {
        revised.mockRestore()
      }
      await all.json(grants(ordinary), { method: 'DELETE', body: { reference: withTools } })
      expect(await read(ordinary, withTools)).not.toContain('receipt 872')
    } finally {
      await host.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
