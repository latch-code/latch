import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect } from 'vitest'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import type { TestHost } from './host.ts'

/** Both phones must keep original indexes when another project's entry comes first. */
export async function mixedProjectProposal(host: TestHost, desktop: TestDevice, projectId: string) {
  await desktop.confirmedJson('agents', {
    body: {
      id: 'fake',
      name: 'Fake',
      command: process.execPath,
      args: [FAKE_ACP_AGENT],
      env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_STATE: join(host.root, 'plan.json') },
    },
  })
  const prompt =
    'board '
    + JSON.stringify({
      tool: 'propose_todos',
      args: {
        goal: '分组检查',
        items: [
          { title: '其他目录', prompt: '保留未决状态', project: 'default' },
          { title: '本项目提议', prompt: '核对手机重试', project: projectId },
          { title: '另一项', prompt: '另一项暂不处理', project: projectId },
        ],
      },
    })
  const launched = await desktop.confirmed('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), harnessId: 'fake', mode: 'agent', workspaceId: projectId, prompt },
  })
  expect(launched.status).toBe(201)
  await expect
    .poll(async () => (await desktop.json<{ workProposals?: { entries: unknown[] }[] }>('snapshot')).workProposals?.[0]?.entries.length, {
      timeout: 10_000,
    })
    .toBe(3)
}
