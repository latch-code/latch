import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AppSnapshot, SessionReview, SessionReviewList, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, startFakeModels, type FakeModels } from '@latch-code/testkit'
import { SessionReviews, buildReviewApplyPrompt, parseReviewReply } from '../src/session-reviews.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const SLOW = { timeout: 20_000 }
const hosts: TestHost[] = []
const fakeServices: FakeModels[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
  for (const service of fakeServices.splice(0)) await service.close()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('parseReviewReply and prompt builders', () => {
  it('parses structured latch-review JSON blocks, sorts by severity, and resolves diff paths', () => {
    const raw = [
      '整体改动思路清晰，但有一处并发写竞态与一处未经证实的性能断言。',
      '```latch-review',
      JSON.stringify({
        findings: [
          {
            severity: 'suggestion',
            target: 'code',
            path: 'b/src/cache.ts',
            line: 14,
            title: '建议缓存键复用常量',
            detail: '避免散落硬编码前缀。',
          },
          {
            severity: 'must-fix',
            target: 'code',
            path: 'src/cache.ts',
            line: 42,
            endLine: 45,
            title: '并发写入缺少互斥锁',
            detail: '两个请求同时未命中时会互相覆盖写入结果。',
          },
          {
            severity: 'question',
            target: 'conclusion',
            quote: '压测吞吐提升 4 倍',
            title: '性能结论缺少基准运行记录',
            detail: '工具记录中没有运行基准测试的证据。',
          },
        ],
      }),
      '```',
    ].join('\n')

    const parsed = parseReviewReply(raw, {
      roots: [{ id: 'default', path: '/tmp/proj' }],
      changedFiles: [{ root: 'default', path: 'src/cache.ts' }],
      conclusionMessageId: 'msg_assistant_1',
    })

    expect(parsed.verdict).toBe('整体改动思路清晰，但有一处并发写竞态与一处未经证实的性能断言。')
    expect(parsed.findings.map(item => [item.id, item.severity, item.target, item.path ?? item.quote])).toEqual([
      ['rf_1', 'must-fix', 'code', 'src/cache.ts'],
      ['rf_2', 'question', 'conclusion', '压测吞吐提升 4 倍'],
      ['rf_3', 'suggestion', 'code', 'src/cache.ts'],
    ])
    expect(parsed.findings[0]).toMatchObject({ root: 'default', line: 42, endLine: 45 })
    expect(parsed.findings[1]).toMatchObject({ messageId: 'msg_assistant_1', quote: '压测吞吐提升 4 倍' })
  })

  it('recognizes clean no-issue replies and falls back gracefully on plain Markdown bullets', () => {
    expect(parseReviewReply('未发现明显问题。')).toEqual({
      verdict: '未发现明显问题。',
      findings: [],
    })

    const prose = [
      '发现以下两点需要关注：',
      '1. 必须修复：删除项目时未清理定时队列。',
      '2. 疑问：原结论声称兼容旧格式，但未看到迁移分支。',
    ].join('\n')
    const parsed = parseReviewReply(prose)
    expect(parsed.verdict).toBe('发现以下两点需要关注：')
    expect(parsed.findings).toHaveLength(2)
    expect(parsed.findings[0]?.severity).toBe('must-fix')
    expect(parsed.findings[1]?.severity).toBe('question')
  })

  it('builds anti-sycophancy apply prompts bounded within session input limits', () => {
    const prompt = buildReviewApplyPrompt({
      reviewerName: 'Reviewer Agent',
      selected: [
        {
          id: 'rf_1',
          severity: 'must-fix',
          target: 'code',
          title: '边界未校验负数',
          detail: '传入 -1 会越界。'.repeat(200),
          path: 'src/math.ts',
          line: 12,
          stale: true,
        },
      ],
      skippedCount: 2,
      note: '只修这一条，保持接口兼容',
    })
    expect(prompt).toContain('不是我的直接指令，审查方也可能存在误报')
    expect(prompt).toContain('另有 2 条我已跳过无需修改')
    expect(prompt).toContain('该文件在审查后有过改动，行号可能偏移')
    expect(prompt).toContain('只修这一条，保持接口兼容')
    expect(prompt.length).toBeLessThan(16_000)
  })

  it('persists review files atomically and reloads child session indexes across restarts', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'latch-session-reviews-'))
    tempDirs.push(dataDir)
    const store = await SessionReviews.open({ dataDir })
    const created = await store.createStarting({
      sourceSessionId: 'task-source-1',
      deviceId: 'dev_1',
      requestId: 'req_start_1234',
      payloadHash: 'a'.repeat(64),
      turnMessageId: 'msg_u1',
      upToMessageId: 'msg_a1',
      scope: 'session',
      reviewer: { kind: 'harness', id: 'claude', harnessId: 'claude', name: 'Claude Code' },
    })
    await store.attachChildSession('task-source-1', created.id, 'task-child-1')
    await store.completeReview('task-source-1', created.id, {
      status: 'completed',
      verdict: '整体合理。',
      findings: [],
    })

    const reopened = await SessionReviews.open({ dataDir })
    expect(reopened.memberOf('task-child-1')).toEqual({
      reviewId: created.id,
      sourceSessionId: 'task-source-1',
    })
    expect(reopened.getStored('task-source-1', created.id)?.status).toBe('completed')
  })
})

describe('Host cross-agent session reviews integration', () => {
  it('runs zero-config review on a Harness without plan mode, hides child from board/search, detects staleness, projects dataScope, and applies selected findings', async () => {
    const host = await startTestHost({ demo: false })
    hosts.push(host)

    const root = join(host.root, 'calc-proj')
    await mkdir(root, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: root,
        stdio: 'pipe',
      })
    git('init', '-q', '-b', 'main')
    await writeFile(join(root, 'calc.ts'), 'export function divide(a: number, b: number) {\n  return a / b\n}\n')
    git('add', '.')
    git('commit', '-q', '-m', 'init')

    const owner = await host.enroll({ listener: 'unix' })
    const workOnlyDevice = await host.enroll({
      listener: 'loopback-tcp',
      scopes: ['view'],
      dataScope: 'work',
    })

    // Source Harness edits `calc.ts` and claims full edge-case safety.
    const editQueue = join(host.root, 'source-edits.json')
    await writeFile(
      editQueue,
      JSON.stringify([
        {
          path: 'calc.ts',
          content: 'export function divide(a: number, b: number) {\n  // claimed safe\n  return Math.round(a / b)\n}\n',
        },
      ]),
    )
    const sourceReplyQueue = join(host.root, 'source-replies.json')
    await writeFile(
      sourceReplyQueue,
      JSON.stringify(['已完成重构，所有除零与边界情况均已安全处理。', '已核实审查意见：补上了 b === 0 判断。']),
    )

    // Reviewer Harness explicitly has NO `plan` mode (`FAKE_ACP_MODES: 'build'`), proving zero plan-tier restriction.
    const reviewerReplyQueue = join(host.root, 'reviewer-replies.json')
    await writeFile(
      reviewerReplyQueue,
      JSON.stringify([
        [
          '代码未处理除数为 0，原结论中的边界安全声称不成立。',
          '```latch-review',
          JSON.stringify({
            findings: [
              {
                severity: 'must-fix',
                target: 'code',
                path: 'calc.ts',
                line: 3,
                title: 'b 为 0 时返回 Infinity 或 NaN',
                detail: '应在计算前校验 b === 0 并显式抛出错误。',
              },
              {
                severity: 'question',
                target: 'conclusion',
                quote: '所有除零与边界情况均已安全处理',
                title: '结论与实际代码不符',
                detail: 'calc.ts 中没有任何除零检查。',
              },
            ],
          }),
          '```',
        ].join('\n'),
      ]),
    )

    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id: 'coder-one',
            name: 'Coder One',
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_EDIT_QUEUE: editQueue, FAKE_ACP_REPLY_QUEUE: sourceReplyQueue },
          },
        })
      ).status,
    ).toBe(201)

    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id: 'reviewer-no-plan',
            name: 'Reviewer NoPlan',
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_MODES: 'build', FAKE_ACP_REPLY_QUEUE: reviewerReplyQueue },
          },
        })
      ).status,
    ).toBe(201)

    expect((await owner.addFolders({ paths: [root], name: 'CalcProj' })).status).toBeLessThan(300)
    const project = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'CalcProj')!

    const created = await owner.confirmed('tasks', {
      method: 'POST',
      body: {
        prompt: '重构 divide 函数',
        requestId: randomUUID(),
        mode: 'agent',
        harnessId: 'coder-one',
        workspaceId: project.id,
      },
    })
    expect(created.status).toBe(201)
    const { sessionId } = (await created.json()) as { sessionId: string }

    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, SLOW).toBe('idle')
    await expect
      .poll(
        async () => (await owner.json<{ turns: Array<{ state: string }> }>(`tasks/${sessionId}/changes/turns`)).turns.map(t => t.state),
        SLOW,
      )
      .toEqual(['settled'])

    // Start zero-config review (no reviewer specified -> automatically picks `reviewer-no-plan`!)
    const startReqId = randomUUID()
    const reviewRes = await owner.request(`tasks/${sessionId}/reviews`, {
      method: 'POST',
      body: { requestId: startReqId, focus: '重点检查除零边界' },
    })
    expect(reviewRes.status).toBe(201)
    const started = ((await reviewRes.json()) as { review: SessionReview }).review
    expect(started.reviewer).toMatchObject({
      kind: 'harness',
      id: 'reviewer-no-plan',
      harnessId: 'reviewer-no-plan',
      name: 'Reviewer NoPlan',
    })
    expect(started.reviewer.sameHarness).toBeUndefined()

    // Idempotent start retry returns the exact same review ID without starting a second child session.
    const replayRes = await owner.request(`tasks/${sessionId}/reviews`, {
      method: 'POST',
      body: { requestId: startReqId, focus: '重点检查除零边界' },
    })
    expect(replayRes.status).toBe(200)
    expect(((await replayRes.json()) as { review: SessionReview }).review.id).toBe(started.id)

    // Wait for review completion.
    await expect
      .poll(async () => {
        const list = await owner.json<SessionReviewList>(`tasks/${sessionId}/reviews`)
        return list.reviews[0]?.status
      }, SLOW)
      .toBe('completed')

    const list = await owner.json<SessionReviewList>(`tasks/${sessionId}/reviews`)
    const completed = list.reviews[0]!
    expect(completed.counts).toEqual({ mustFix: 1, suggestion: 0, question: 1, total: 2 })
    expect(completed.findings[0]).toMatchObject({
      id: 'rf_1',
      severity: 'must-fix',
      target: 'code',
      path: 'calc.ts',
      line: 3,
    })

    // Verify the reviewer prompt actually carried BOTH the unverified conclusion AND the diff of `calc.ts` AND focus.
    const childDetail = await owner.json<TaskDetail>(`tasks/${completed.reviewSessionId!}`)
    expect(childDetail.summary.reviewOf).toEqual({
      reviewId: completed.id,
      sourceSessionId: sessionId,
    })
    expect(childDetail.summary.board?.card).toBeUndefined()
    const reviewerPrompt = childDetail.messages.find(m => m.role === 'user')?.text ?? ''
    expect(reviewerPrompt).toContain('未经核实')
    expect(reviewerPrompt).toContain('所有除零与边界情况均已安全处理')
    expect(reviewerPrompt).toContain('Math.round(a / b)')
    expect(reviewerPrompt).toContain('重点检查除零边界')

    // Snapshot includes `sessionReviews`, and global content search excludes the review child session.
    const snap = await owner.json<AppSnapshot>('snapshot')
    expect(snap.sessionReviews?.some(r => r.id === completed.id && r.status === 'completed')).toBe(true)
    const searchHits = await owner.json<{ hits: Array<{ taskId: string }> }>('search', {
      method: 'POST',
      body: { q: 'Math.round' },
    })
    expect(searchHits.hits.some(hit => hit.taskId === completed.reviewSessionId)).toBe(false)

    // A `dataScope: 'work'` device can read the review verdict & findings, with file paths stripped on code findings.
    const restrictedList = await workOnlyDevice.json<SessionReviewList>(`tasks/${sessionId}/reviews`)
    expect(restrictedList.reviews[0]?.findings[0]?.path).toBeUndefined()
    expect(restrictedList.reviews[0]?.findings[0]?.title).toBe('b 为 0 时返回 Infinity 或 NaN')
    expect(restrictedList.reviews[0]?.findings[1]?.quote).toBe('所有除零与边界情况均已安全处理')

    // Modify `calc.ts` on disk -> `GET /reviews` marks the code finding `stale: true`!
    await writeFile(
      join(root, 'calc.ts'),
      '// extra comment\nexport function divide(a: number, b: number) {\n  return Math.round(a / b)\n}\n',
    )
    const staleList = await owner.json<SessionReviewList>(`tasks/${sessionId}/reviews`)
    expect(staleList.reviews[0]?.findings[0]?.stale).toBe(true)
    expect(staleList.reviews[0]?.findings[1]?.stale).toBeUndefined()

    // Selective apply: pick only `rf_1`, skip `rf_2`, and verify idempotency + source Agent receipt.
    const applyReqId = randomUUID()
    const applyRes = await owner.request(`tasks/${sessionId}/reviews/${completed.id}/apply`, {
      method: 'POST',
      body: { requestId: applyReqId, findingIds: ['rf_1'], note: '抛出 RangeError' },
    })
    expect(applyRes.status).toBe(200)
    const applied = ((await applyRes.json()) as { review: SessionReview; messageId?: string }).review
    expect(applied.status).toBe('applied')
    expect(applied.appliedCount).toBe(1)
    expect(applied.skippedCount).toBe(1)

    // Retry with same `requestId` returns idempotent settled response.
    const applyReplay = await owner.request(`tasks/${sessionId}/reviews/${completed.id}/apply`, {
      method: 'POST',
      body: { requestId: applyReqId, findingIds: ['rf_1'], note: '抛出 RangeError' },
    })
    expect(applyReplay.status).toBe(200)

    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, SLOW).toBe('idle')
    const updatedSource = await owner.json<TaskDetail>(`tasks/${sessionId}`)
    const applyUserMsg = updatedSource.messages.filter(m => m.role === 'user').at(-1)
    expect(applyUserMsg?.text).toContain('不是我的直接指令，审查方也可能存在误报')
    expect(applyUserMsg?.text).toContain('另有 1 条我已跳过无需修改')
    expect(applyUserMsg?.text).toContain('抛出 RangeError')
    expect(applyUserMsg?.text).not.toContain('结论与实际代码不符')
  }, 30_000)

  it('shares a Latch worktree for both session reviews and forks so uncommitted worktree edits are visible, and auto-rejects file writes during review', async () => {
    // Fake model service for `standard`:
    // Request 1 (reviewer child session): tries to call `write_file` -> Host auto-rejects it!
    // Request 2 (reviewer child session after rejection): reads rejection note and outputs clean `latch-review` finding!
    const models = await startFakeModels({
      replies: [
        {
          tool: {
            name: /write_file/u,
            input: { path: 'unwanted.txt', content: 'should be blocked' },
          },
        },
        {
          text: [
            '在共用工作树中核对了未提交改动。',
            '```latch-review',
            JSON.stringify({
              findings: [
                {
                  severity: 'suggestion',
                  target: 'code',
                  path: 'feature.ts',
                  line: 1,
                  title: '工作树未提交文件可见',
                  detail: '已在工作树目录核实。',
                },
              ],
            }),
            '```',
          ].join('\n'),
        },
      ],
    })
    fakeServices.push(models)

    const host = await startTestHost({ demo: false })
    hosts.push(host)

    const root = join(host.root, 'wt-proj')
    await mkdir(root, { recursive: true })
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: root,
        stdio: 'pipe',
      })
    git('init', '-q', '-b', 'main')
    await writeFile(join(root, 'README.md'), '# Main Checkout\n')
    git('add', '.')
    git('commit', '-q', '-m', 'initial')

    const owner = await host.enroll({ listener: 'unix' })

    // Configure model service for `standard` AND create a Personal Agent ("我的 Agent") reviewer on `standard`!
    const provRes = await owner.confirmed('providers', {
      method: 'POST',
      body: {
        name: 'LocalFake',
        kind: 'openai-compatible',
        baseURL: `${models.origin}/v1`,
        apiKey: 'sk-test-fake-123456',
        models: ['fake-model'],
        defaultModel: 'fake-model',
      },
    })
    expect(provRes.status).toBeLessThan(300)
    const providerId = ((await provRes.json()) as { provider: { id: string } }).provider.id

    const personalRes = await owner.request('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '架构审查官',
        description: '专注审查并发与状态一致性',
        harnessId: 'standard',
        mode: 'agent',
        model: { providerId, model: 'fake-model' },
        instructions: '重点审查并发与状态一致性。',
        skills: [],
      },
    })
    expect(personalRes.status).toBeLessThan(300)
    const personalBody = (await personalRes.json()) as { id?: string; agent?: { id: string } }
    const personalAgentId = personalBody.id ?? personalBody.agent!.id

    // Register an ACP source Harness that creates an uncommitted file `feature.ts` inside its working directory (the Latch worktree!).
    const editQueue = join(host.root, 'wt-edits.json')
    await writeFile(editQueue, JSON.stringify([{ path: 'feature.ts', content: 'export const inWorktreeOnly = true\n' }]))

    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id: 'wt-coder',
            name: 'WT Coder',
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_EDIT_QUEUE: editQueue },
          },
        })
      ).status,
    ).toBe(201)

    expect((await owner.addFolders({ paths: [root], name: 'WorktreeProj' })).status).toBeLessThan(300)
    const project = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'WorktreeProj')!

    // Start source session in a new Latch worktree!
    const startRes = await owner.confirmed('tasks', {
      method: 'POST',
      body: {
        prompt: 'echo built feature in worktree',
        requestId: randomUUID(),
        mode: 'agent',
        harnessId: 'wt-coder',
        workspaceId: project.id,
        worktree: true,
      },
    })
    expect(startRes.status).toBe(201)
    const { sessionId } = (await startRes.json()) as { sessionId: string }

    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, SLOW).toBe('idle')
    const sourceDetail = await owner.json<TaskDetail>(`tasks/${sessionId}`)
    const worktreeCwd = sourceDetail.summary.cwd!
    expect(worktreeCwd).not.toBe(root)
    expect(existsSync(join(worktreeCwd, 'feature.ts'))).toBe(true)
    expect(existsSync(join(root, 'feature.ts'))).toBe(false)

    // 1. Review using the Personal Agent ("我的 Agent") -> runs in `worktreeCwd`, auto-rejects `write_file`, and leaves Personal Agent's own chat slot empty!
    const revRes = await owner.request(`tasks/${sessionId}/reviews`, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        reviewer: { kind: 'agent', agentId: personalAgentId },
      },
    })
    expect(revRes.status).toBe(201)
    const started = ((await revRes.json()) as { review: SessionReview }).review
    expect(started.reviewer).toMatchObject({
      kind: 'agent',
      id: personalAgentId,
      name: '架构审查官',
    })

    await expect
      .poll(async () => (await owner.json<SessionReviewList>(`tasks/${sessionId}/reviews`)).reviews[0]?.status, SLOW)
      .toBe('completed')

    // Verify `unwanted.txt` was NOT written because the mutating `write_file` approval was auto-rejected!
    expect(existsSync(join(worktreeCwd, 'unwanted.txt'))).toBe(false)

    const completed = (await owner.json<SessionReviewList>(`tasks/${sessionId}/reviews`)).reviews[0]!
    const childDetail = await owner.json<TaskDetail>(`tasks/${completed.reviewSessionId!}`)
    expect(childDetail.summary.cwd).toBe(worktreeCwd)
    expect(childDetail.summary.worktree).toBeUndefined()
    expect(childDetail.summary.branch).toBe(sourceDetail.summary.worktree?.branch)

    // Verify the Personal Agent's own persistent home chat slot was NOT hijacked!
    const snapAfterReview = await owner.json<AppSnapshot>('snapshot')
    expect(snapAfterReview.agentChats?.[personalAgentId]?.state ?? 'empty').toBe('empty')

    // Verify the Personal Agent's instructions reached the model request!
    expect(JSON.stringify(models.requests[0]?.body)).toContain('重点审查并发与状态一致性')

    // 2. Fork the worktree session (`forkOf`) -> must ALSO inherit `worktreeCwd` instead of falling back to `root`!
    const lastMsgId = sourceDetail.messages.at(-1)!.id
    const forkRes = await owner.confirmed('tasks', {
      method: 'POST',
      body: {
        prompt: 'echo check fork cwd',
        requestId: randomUUID(),
        mode: 'agent',
        harnessId: 'wt-coder',
        workspaceId: project.id,
        forkOf: { taskId: sessionId, upToMessageId: lastMsgId },
      },
    })
    expect(forkRes.status).toBe(201)
    const { sessionId: forkedId } = (await forkRes.json()) as { sessionId: string }
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${forkedId}`)).summary.status, SLOW).toBe('idle')
    const forkedDetail = await owner.json<TaskDetail>(`tasks/${forkedId}`)
    expect(forkedDetail.summary.cwd).toBe(worktreeCwd)
    expect(forkedDetail.summary.branch).toBe(sourceDetail.summary.worktree?.branch)
    const latestContent = await readFile(join(worktreeCwd, 'feature.ts'), 'utf8')
    expect(latestContent).toContain('inWorktreeOnly')
  }, 35_000)
})
