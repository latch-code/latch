import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { startTestHost, type TestHost } from './helpers/host.ts'

const hosts: TestHost[] = []
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
})

describe('opt-in inline detail on task creation and prompt acceptance', () => {
  it('returns projected detail only when requested via x-latch-include: detail and applies data-scope redaction', async () => {
    const plugin: HarnessPlugin = {
      id: 'inline-detail-fixture',
      name: 'fixture',
      version: '1',
      description: 'test',
      activate: ctx =>
        ctx.registerProvider({
          id: 'fixture-model',
          name: 'fixture',
          model: 'test',
          async *stream({ messages }) {
            const wantsWrite =
              messages.some(message => message.role === 'user' && message.content === 'inline create')
              && !messages.some(message => message.role === 'tool')
            if (wantsWrite) {
              yield {
                type: 'tool-call',
                call: {
                  id: 'call-1',
                  name: 'write_file',
                  arguments: { path: 'secret.txt', content: 'FILE_BODY_SHOULD_NOT_LEAK_TO_WORK_SCOPE' },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield { type: 'text', text: 'done' }
            yield { type: 'finish', reason: 'stop' }
          },
        }),
    }
    const host = await startTestHost({ plugins: [plugin] })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix', scopes: ['view', 'run', 'approve:standard', 'admin'], dataScope: 'all' })
    const workOnly = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'] })
    await owner.json(`devices/${workOnly.id}`, { method: 'PATCH', body: { dataScope: 'work' } })
    const model = { providerId: 'fixture-model', model: 'test' }

    // Without the header, the response shape stays strictly `{ sessionId }`.
    const plainRes = await owner.request('tasks', {
      method: 'POST',
      body: { prompt: 'plain create', requestId: randomUUID(), harnessId: 'standard', model },
    })
    expect(plainRes.status).toBe(201)
    expect(Object.keys((await plainRes.json()) as Record<string, unknown>)).toEqual(['sessionId'])

    // With `x-latch-include: detail`, a caller receives the initial detail with sync revision.
    const createRequestId = randomUUID()
    const inlineRes = await owner.request('tasks', {
      method: 'POST',
      headers: { 'x-latch-include': 'detail' },
      body: { prompt: 'inline create', requestId: createRequestId, harnessId: 'standard', model },
    })
    expect(inlineRes.status).toBe(201)
    const inline = (await inlineRes.json()) as { sessionId: string; detail?: TaskDetail }
    expect(inline.detail?.summary.id).toBe(inline.sessionId)
    expect(inline.detail?.sync?.instanceId).toEqual(expect.any(String))
    expect(typeof inline.detail?.sync?.revision).toBe('number')
    expect(inline.detail?.messages.some(message => message.role === 'user' && message.requestId === createRequestId)).toBe(true)

    // Approve the write_file call so the file-edit message lands in the session history.
    await vi.waitFor(async () => {
      const detail = await owner.json<TaskDetail>(`tasks/${inline.sessionId}`)
      expect(detail.approvals.length).toBeGreaterThan(0)
    })
    const approval = (await owner.json<TaskDetail>(`tasks/${inline.sessionId}`)).approvals[0]!
    await owner.json(`approvals/${encodeURIComponent(approval.id)}`, { method: 'POST', body: { decision: 'allow' } })
    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${inline.sessionId}`)).summary.status).toBe('idle'))

    // Follow-up prompt from a `dataScope: 'work'` device applies `shownDetail` so file contents never leak in inline detail.
    const workFollowId = randomUUID()
    const workPromptRes = await workOnly.request(`tasks/${encodeURIComponent(inline.sessionId)}/prompt`, {
      method: 'POST',
      headers: { 'x-latch-include': 'detail' },
      body: { prompt: 'work follow-up', requestId: workFollowId },
    })
    expect(workPromptRes.status).toBe(200)
    const workPrompt = (await workPromptRes.json()) as { accepted?: boolean; detail?: TaskDetail }
    expect(workPrompt.accepted).toBe(true)
    expect(workPrompt.detail?.summary.id).toBe(inline.sessionId)
    expect(workPrompt.detail?.messages.some(message => message.role === 'user' && message.requestId === workFollowId)).toBe(true)
    expect(JSON.stringify(workPrompt.detail)).not.toContain('FILE_BODY_SHOULD_NOT_LEAK_TO_WORK_SCOPE')

    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${inline.sessionId}`)).summary.status).toBe('idle'))

    // Follow-up prompt from `dataScope: 'all'` includes file content while stripping Host-only `outputWithoutFiles`.
    const ownerFollowId = randomUUID()
    const ownerPromptRes = await owner.request(`tasks/${encodeURIComponent(inline.sessionId)}/prompt`, {
      method: 'POST',
      headers: { 'x-latch-include': 'detail' },
      body: { prompt: 'owner follow-up', requestId: ownerFollowId },
    })
    expect(ownerPromptRes.status).toBe(200)
    const ownerPrompt = (await ownerPromptRes.json()) as { accepted?: boolean; detail?: TaskDetail }
    expect(ownerPrompt.accepted).toBe(true)
    expect(JSON.stringify(ownerPrompt.detail)).toContain('FILE_BODY_SHOULD_NOT_LEAK_TO_WORK_SCOPE')
    expect(JSON.stringify(ownerPrompt.detail)).not.toContain('outputWithoutFiles')

    await vi.waitFor(async () => expect((await owner.json<TaskDetail>(`tasks/${inline.sessionId}`)).summary.status).toBe('idle'))

    // Without the header, prompt response stays strictly `{ accepted: true }`.
    const plainPromptRes = await owner.request(`tasks/${encodeURIComponent(inline.sessionId)}/prompt`, {
      method: 'POST',
      body: { prompt: 'plain follow-up', requestId: randomUUID() },
    })
    expect(await plainPromptRes.json()).toEqual({ accepted: true })

    // Non-exact `x-latch-include` values are ignored and never attach `detail`.
    const ignoredHeaderRes = await owner.request('tasks', {
      method: 'POST',
      headers: { 'x-latch-include': 'summary' },
      body: { prompt: 'ignored header', requestId: randomUUID(), harnessId: 'standard', model },
    })
    expect(ignoredHeaderRes.status).toBe(201)
    expect(Object.keys((await ignoredHeaderRes.json()) as Record<string, unknown>)).toEqual(['sessionId'])
  })
})
