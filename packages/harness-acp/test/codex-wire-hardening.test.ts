import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CONVERSATION_REFERENCE_ERRORS, CONVERSATION_REFERENCE_TOOL_NAME } from '@latch-code/protocol'
import { FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import { RPC, RpcError, STEER_METHOD } from '../src/protocol.ts'
import { CodexTeam, codexTeamItem, type CodexMemberUpdate } from '../src/wires/codex-team.ts'
import { CODEX_CHILD_META, CodexWire, setCodexStopLimits } from '../src/wires/codex.ts'
import type { WireModelRoute } from '../src/wires/types.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  setCodexStopLimits(undefined)
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup()
})

interface LogEntry {
  event: string
  method?: string | null
  id?: string | number | null
  params?: Record<string, unknown>
  result?: unknown
}

type WireUpdate = {
  sessionId?: string
  update?: Record<string, unknown> & { sessionUpdate?: string; _meta?: Record<string, unknown> }
}

type WireInternals = {
  onMessage(message: Record<string, unknown>): void
  onNotification(method: string, params: Record<string, unknown>): void
  onRequest(method: string, params: Record<string, unknown>, id: string | number): Promise<unknown>
  send(method: string, params: unknown, timeoutMs?: number, signal?: AbortSignal, onResult?: (result: unknown) => void): Promise<unknown>
  pending: Map<number, { onResult?: (result: unknown) => void }>
  nextId: number
  turn?: { commands: Set<string>; systemError?: NodeJS.Timeout; id?: string }
  streamed: Set<string>
  denied: Map<string, string>
  allowed: Set<string>
  output: Map<string, unknown>
}

async function spawnWire(
  options: {
    env?: Record<string, string>
    route?: WireModelRoute
    onRequest?: (method: string, params: unknown, id: string | number) => Promise<unknown>
    onNotification?: (method: string, params: unknown) => void
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'latch-codex-hardening-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const logFile = join(root, 'codex.jsonl')
  const stateFile = join(root, 'threads.json')
  const updates: WireUpdate[] = []
  const notifications: Array<{ method: string; params: unknown }> = []
  const wire = CodexWire.spawn(
    {
      command: process.execPath,
      args: [FAKE_CODEX_APP_SERVER],
      cwd: root,
      env: {
        PATH: process.env.PATH,
        FAKE_ACP_LOG: logFile,
        FAKE_CODEX_STATE: stateFile,
        FAKE_CODEX_SHELL_ENVIRONMENT: '{}',
        ...options.env,
      },
      maxLineBytes: 1 << 20,
      redact: text => text,
    },
    {
      request: options.onRequest ?? (async () => ({ outcome: { outcome: 'cancelled' } })),
      notification: (method, params) => {
        notifications.push({ method, params })
        if (method === 'session/update') updates.push(params as WireUpdate)
        options.onNotification?.(method, params)
      },
      exit: () => {},
    },
    options.route,
  )
  cleanups.push(async () => {
    await wire.stop('kill', 100)
  })
  const log = async (): Promise<LogEntry[]> =>
    (await readFile(logFile, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as LogEntry)
  const sent = async (method: string) => (await log()).filter(entry => entry.event === 'recv' && entry.method === method)
  const internals = wire as unknown as WireInternals
  await wire.request('initialize', {}, 5_000)
  return { root, logFile, stateFile, wire, internals, updates, notifications, log, sent }
}

describe('CodexWire hardening', () => {
  it('honors session/cancel received while prompt() awaits initialSkillRead without starting a turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-codex-skill-cancel-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const skillsFile = join(dir, 'skills.json')
    const release = join(dir, 'release')
    await writeFile(skillsFile, JSON.stringify({ skills: [], waitFor: release }))

    const { wire, root, sent } = await spawnWire({ env: { FAKE_CODEX_SKILLS_FILE: skillsFile } })
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }

    // Cancel arrives while prompt() is awaiting initialSkillRead.
    const cancelled = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'echo never' }] }, 5_000)
    await vi.waitFor(async () => expect(await sent('skills/list')).toHaveLength(1))
    wire.notify('session/cancel')
    await writeFile(release, '')

    await expect(cancelled).resolves.toEqual({ stopReason: 'cancelled' })
    expect(await sent('turn/start')).toHaveLength(0)
    expect(await sent('thread/compact/start')).toHaveLength(0)

    // Subsequent prompts on the same session proceed normally.
    await expect(
      wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'echo after cancel' }] }, 5_000),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(await sent('turn/start')).toHaveLength(1)

    // Same check for /compact while awaiting initialSkillRead on a fresh wire.
    const releaseCompact = join(dir, 'release-compact')
    const skillsCompact = join(dir, 'skills-compact.json')
    await writeFile(skillsCompact, JSON.stringify({ skills: [], waitFor: releaseCompact }))
    const compactWire = await spawnWire({ env: { FAKE_CODEX_SKILLS_FILE: skillsCompact } })
    const { sessionId: compactSessionId } = (await compactWire.wire.request(
      'session/new',
      { cwd: compactWire.root, mcpServers: [] },
      5_000,
    )) as { sessionId: string }
    const cancelledCompact = compactWire.wire.request(
      'session/prompt',
      { sessionId: compactSessionId, prompt: [{ type: 'text', text: '/compact' }] },
      5_000,
    )
    await vi.waitFor(async () => expect(await compactWire.sent('skills/list')).toHaveLength(1))
    compactWire.wire.notify('session/cancel')
    await writeFile(releaseCompact, '')
    await expect(cancelledCompact).resolves.toEqual({ stopReason: 'cancelled' })
    expect(await compactWire.sent('thread/compact/start')).toHaveLength(0)
    expect(await compactWire.sent('thread/resume')).toHaveLength(0)
  })

  it('invokes steer onResult synchronously in onMessage before subsequent buffered notifications', async () => {
    const events: Array<string> = []
    const { wire, root, internals } = await spawnWire({
      onNotification: (method, params) => {
        if (method !== 'session/update') return
        const update = (params as WireUpdate).update
        if (update?.sessionUpdate === 'agent_message_chunk') events.push(`delta:${String((update.content as { text?: string })?.text)}`)
      },
    })
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const prompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'sleep until told' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBeDefined())
    const turnId = internals.turn!.id!

    const steerRpcId = internals.nextId
    const steerPromise = wire.request(
      STEER_METHOD,
      { sessionId, prompt: [{ type: 'text', text: 'follow up' }] },
      5_000,
      undefined,
      result => {
        events.push(`onResult:${JSON.stringify(result)}`)
      },
    )

    // Simulate a single stdout chunk delivering the turn/steer result immediately followed by post-steer output.
    internals.onMessage({ id: steerRpcId, result: { turnId } })
    internals.onMessage({
      method: 'item/agentMessage/delta',
      params: { threadId: sessionId, turnId, itemId: 'msg-post-steer', delta: 'post-steer reply' },
    })

    expect(events).toEqual(['onResult:{"outcome":"injected"}', 'delta:post-steer reply'])
    await expect(steerPromise).resolves.toEqual({ outcome: 'injected' })

    wire.notify('session/cancel')
    await expect(prompt).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('tracks pendingStart in CodexTeam and interrupts a cancelled pending child when turn/started arrives after parent settles', async () => {
    const updates: CodexMemberUpdate[] = []
    const team = new CodexTeam('root', (_id, update) => updates.push(update))
    expect(team.acceptThread({ id: 'child-pending', parentThreadId: 'root', agentNickname: 'Worker' })).toBe(true)
    team.observeItem(
      'root',
      'turn-root',
      codexTeamItem.parse({
        type: 'collabAgentToolCall',
        id: 'spawn-1',
        tool: 'spawnAgent',
        status: 'completed',
        senderThreadId: 'root',
        receiverThreadIds: ['child-pending'],
        agentsStates: { 'child-pending': { status: 'pendingInit' } },
      }),
    )
    expect(team.hasActiveMember('child-pending')).toBe(true)
    expect(team.hasActiveMember()).toBe(true)
    team.cancelPending()
    expect(team.hasActiveMember('child-pending')).toBe(false)
    expect(team.consumePendingCancel('child-pending')).toBe(true)
    expect(team.consumePendingCancel('child-pending')).toBe(false)

    // End-to-end wire check: parent cancelled while child is in pendingStart, child turn/started arrives after parent settled.
    const { wire, root, internals } = await spawnWire()
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const interrupts: Array<Record<string, unknown>> = []
    const origSend = internals.send.bind(internals)
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/interrupt') {
        interrupts.push(params as Record<string, unknown>)
        return {}
      }
      if (method === 'turn/start') return { turn: { id: 'root-turn' } }
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const prompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'delegate' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('root-turn'))

    internals.onNotification('thread/started', { thread: { id: 'child-late', parentThreadId: sessionId, agentNickname: 'Late' } })
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'root-turn',
      item: {
        type: 'collabAgentToolCall',
        id: 'spawn-late',
        tool: 'spawnAgent',
        status: 'completed',
        senderThreadId: sessionId,
        receiverThreadIds: ['child-late'],
        agentsStates: { 'child-late': { status: 'pendingInit' } },
      },
    })
    expect(wire.hasActiveCodexMember('child-late')).toBe(true)

    wire.notify('session/cancel')
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'root-turn', status: 'interrupted' } })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(internals.turn).toBeUndefined()

    // Child's turn/started arrives after the parent turn has already settled: must immediately send turn/interrupt.
    internals.onNotification('turn/started', { threadId: 'child-late', turn: { id: 'child-turn-1' } })
    expect(interrupts).toContainEqual({ threadId: 'child-late', turnId: 'child-turn-1' })
  })

  it('supports background subagent command output, MCP tracking, and MCP approval after parent turn ends', async () => {
    const asks: Array<{ toolCall?: Record<string, unknown> }> = []
    const { wire, root, internals, updates } = await spawnWire({
      onRequest: async (_method, params) => {
        asks.push(params as { toolCall?: Record<string, unknown> })
        return { outcome: { outcome: 'selected', optionId: 'accept' } }
      },
    })
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const origSend = internals.send.bind(internals)
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') return { turn: { id: 'root-turn' } }
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const prompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'spawn background' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('root-turn'))

    internals.onNotification('thread/started', { thread: { id: 'child-bg', parentThreadId: sessionId, agentNickname: 'Background' } })
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'root-turn',
      item: {
        type: 'collabAgentToolCall',
        id: 'spawn-bg',
        tool: 'spawnAgent',
        status: 'completed',
        senderThreadId: sessionId,
        receiverThreadIds: ['child-bg'],
        agentsStates: { 'child-bg': { status: 'pendingInit' } },
      },
    })
    // Parent finishes before child starts; child stays active via pendingStart.
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'root-turn', status: 'completed' } })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(internals.turn).toBeUndefined()
    expect(wire.hasActiveCodexMember('child-bg')).toBe(true)

    // Child starts and runs a command + MCP tool call while this.turn === undefined.
    internals.onNotification('turn/started', { threadId: 'child-bg', turn: { id: 'bg-turn' } })
    internals.onNotification('item/started', {
      threadId: 'child-bg',
      turnId: 'bg-turn',
      item: { type: 'commandExecution', id: 'bg-cmd', command: 'echo bg', cwd: root, status: 'inProgress' },
    })
    internals.onNotification('item/commandExecution/outputDelta', {
      threadId: 'child-bg',
      turnId: 'bg-turn',
      itemId: 'bg-cmd',
      delta: 'hello from bg\n',
    })
    expect(
      updates.some(
        row =>
          row.update?.sessionUpdate === 'tool_call_update'
          && row.update.toolCallId === 'bg-cmd'
          && (row.update._meta as Record<string, unknown> | undefined)?.[CODEX_CHILD_META] !== undefined
          && JSON.stringify(row.update.content).includes('hello from bg'),
      ),
    ).toBe(true)
    internals.onNotification('item/commandExecution/terminalInteraction', {
      threadId: 'child-bg',
      turnId: 'bg-turn',
      itemId: 'bg-cmd',
      processId: '7',
      stdin: 'yes\n',
    })
    expect(updates.at(-1)?.update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'bg-cmd',
      _meta: { [CODEX_CHILD_META]: { id: 'child-bg' } },
      content: [{ type: 'content', content: { type: 'text', text: 'hello from bg\n输入：yes' } }],
    })
    internals.onNotification('item/completed', {
      threadId: 'child-bg',
      turnId: 'bg-turn',
      item: { type: 'commandExecution', id: 'bg-cmd', command: 'echo bg', cwd: root, status: 'completed', exitCode: 0 },
    })

    internals.onNotification('item/started', {
      threadId: 'child-bg',
      turnId: 'bg-turn',
      item: { type: 'mcpToolCall', id: 'bg-mcp', server: 'docs', tool: 'search', arguments: { q: 'afterTurn' }, status: 'inProgress' },
    })
    const decision = await internals.onRequest(
      'mcpServer/elicitation/request',
      {
        threadId: 'child-bg',
        turnId: 'bg-turn',
        serverName: 'docs',
        mode: 'form',
        message: 'Allow background MCP?',
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'search', tool_params: { q: 'afterTurn' } },
      },
      'bg-ask-1',
    )
    expect(decision).toEqual({ action: 'accept', content: {} })
    expect(asks).toHaveLength(1)
    expect(asks[0]?.toolCall?.toolCallId).toBe('bg-mcp')

    internals.onNotification('turn/completed', { threadId: 'child-bg', turn: { id: 'bg-turn', status: 'completed' } })
    expect(wire.hasActiveCodexMember('child-bg')).toBe(false)
  })

  it('settles a completed delegated turn without deadlocking on lingering commands, while triggering endCommands on member interruption', async () => {
    const { wire, root, internals } = await spawnWire()
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const listedTerminals: string[] = []
    const origSend = internals.send.bind(internals)
    let turnNum = 0
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') return { turn: { id: `root-turn-${++turnNum}` } }
      if (method === 'thread/backgroundTerminals/list') {
        listedTerminals.push(String((params as { threadId?: string })?.threadId))
        return { data: [] }
      }
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    // Case 1: completed delegated turn with an unclosed command item settles cleanly instead of deadlocking.
    const first = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'delegate completed' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('root-turn-1'))
    internals.onNotification('thread/started', { thread: { id: 'child-done', parentThreadId: sessionId, agentNickname: 'Done' } })
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'root-turn-1',
      item: { type: 'subAgentActivity', id: 'act-1', kind: 'started', agentThreadId: 'child-done', agentPath: 'Done' },
    })
    internals.onNotification('turn/started', { threadId: 'child-done', turn: { id: 'ct-1' } })
    internals.onNotification('item/started', {
      threadId: 'child-done',
      turnId: 'ct-1',
      item: { type: 'commandExecution', id: 'lingering-cmd', command: 'sleep 1', cwd: root, status: 'inProgress' },
    })
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'root-turn-1', status: 'completed' } })
    internals.onNotification('turn/completed', { threadId: 'child-done', turn: { id: 'ct-1', status: 'completed' } })
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(listedTerminals).toEqual([sessionId, 'child-done'])

    // Case 2: self-interrupted member with lingering command invokes endCommands instead of deadlocking.
    const second = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'delegate interrupted' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('root-turn-2'))
    internals.onNotification('thread/started', { thread: { id: 'child-int', parentThreadId: sessionId, agentNickname: 'Int' } })
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'root-turn-2',
      item: { type: 'subAgentActivity', id: 'act-2', kind: 'started', agentThreadId: 'child-int', agentPath: 'Int' },
    })
    internals.onNotification('turn/started', { threadId: 'child-int', turn: { id: 'ct-2' } })
    internals.onNotification('item/started', {
      threadId: 'child-int',
      turnId: 'ct-2',
      item: { type: 'commandExecution', id: 'int-cmd', command: 'sleep 2', cwd: root, status: 'inProgress' },
    })
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'root-turn-2', status: 'completed' } })
    internals.onNotification('turn/completed', { threadId: 'child-int', turn: { id: 'ct-2', status: 'interrupted' } })
    await vi.waitFor(() => expect(listedTerminals).toContain('child-int'))
    internals.onNotification('item/completed', {
      threadId: 'child-int',
      turnId: 'ct-2',
      item: { type: 'commandExecution', id: 'int-cmd', command: 'sleep 2', cwd: root, status: 'failed', exitCode: 1 },
    })
    await expect(second).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('keeps an already-running command in turn.commands when a mid-execution approval is declined', async () => {
    let decision: 'accept' | 'decline' = 'decline'
    const { wire, root, internals } = await spawnWire({
      onRequest: async () => ({ outcome: { outcome: 'selected', optionId: decision } }),
    })
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const listed: string[] = []
    const origSend = internals.send.bind(internals)
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') return { turn: { id: 'turn-run' } }
      if (method === 'turn/interrupt') return {}
      if (method === 'thread/backgroundTerminals/list') {
        listed.push(String((params as { threadId?: string })?.threadId))
        return { data: [] }
      }
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const prompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run network' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('turn-run'))

    // Case A: command emits output then asks for mid-execution network escalation which is declined.
    internals.onNotification('item/started', {
      threadId: sessionId,
      turnId: 'turn-run',
      item: { type: 'commandExecution', id: 'cmd-live', command: 'curl https://example.com', cwd: root, status: 'inProgress' },
    })
    internals.onNotification('item/commandExecution/outputDelta', {
      threadId: sessionId,
      turnId: 'turn-run',
      itemId: 'cmd-live',
      delta: 'connecting...\n',
    })
    const res = await internals.onRequest(
      'item/commandExecution/requestApproval',
      {
        threadId: sessionId,
        turnId: 'turn-run',
        itemId: 'cmd-live',
        command: 'curl https://example.com',
        networkApprovalContext: { host: 'example.com', protocol: 'https' },
      },
      'ask-net',
    )
    expect(res).toEqual({ decision: 'decline' })
    expect(internals.turn?.commands.size).toBe(1)

    // Case B: command already allowed earlier (no output yet), then a second escalation is declined.
    decision = 'accept'
    await expect(
      internals.onRequest(
        'item/commandExecution/requestApproval',
        { threadId: sessionId, turnId: 'turn-run', itemId: 'cmd-allowed', command: 'sleep 10' },
        'ask-allow',
      ),
    ).resolves.toEqual({ decision: 'accept' })
    expect(internals.turn?.commands.size).toBe(2)
    decision = 'decline'
    await expect(
      internals.onRequest(
        'item/commandExecution/requestApproval',
        { threadId: sessionId, turnId: 'turn-run', itemId: 'cmd-allowed', command: 'sleep 10' },
        'ask-escalate',
      ),
    ).resolves.toEqual({ decision: 'decline' })
    expect(internals.turn?.commands.size).toBe(2)

    // Cancelling the turn must still wait for both running commands to end (running endCommands).
    wire.notify('session/cancel')
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'turn-run', status: 'interrupted' } })
    await vi.waitFor(() => expect(listed).toEqual([sessionId]))
    expect(internals.turn).toBeDefined()

    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'turn-run',
      item: { type: 'commandExecution', id: 'cmd-live', command: 'curl https://example.com', cwd: root, status: 'failed', exitCode: 1 },
    })
    expect(internals.turn).toBeDefined()
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'turn-run',
      item: { type: 'commandExecution', id: 'cmd-allowed', command: 'sleep 10', cwd: root, status: 'failed', exitCode: 1 },
    })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('shows only fixed Host errors from a failed conversation reference MCP result', async () => {
    const { wire, root, internals, updates } = await spawnWire()
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const prompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'sleep until told' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBeDefined())
    const turn = { threadId: sessionId, turnId: internals.turn!.id }
    const call = { type: 'mcpToolCall', server: 'latch-browser', tool: CONVERSATION_REFERENCE_TOOL_NAME, arguments: {} }
    const result = (text: string) => ({ content: [{ type: 'text', text }] })
    const complete = (id: string, fields: Record<string, unknown>) => {
      internals.onNotification('item/completed', { ...turn, item: { ...call, id, status: 'failed', ...fields } })
      return updates.findLast(row => row.update?.sessionUpdate === 'tool_call_update' && row.update.toolCallId === id)?.update
    }
    const failure = (text: string) => ({ status: 'failed', content: [{ type: 'content', content: { type: 'text', text } }] })
    const errors = CONVERSATION_REFERENCE_ERRORS
    expect(complete('by-status', { result: result(errors.missing) })).toMatchObject(failure(errors.missing))
    expect(complete('blank', { error: { message: '  ' }, result: result(errors.pagination) })).toMatchObject(failure(errors.pagination))
    expect(complete('by-result', { status: 'completed', result: { ...result(errors.invalid), isError: true } })).toMatchObject(
      failure(errors.invalid),
    )
    expect(complete('native', { error: { message: 'transport stopped' }, result: result(errors.invalid) })).toMatchObject(
      failure('transport stopped'),
    )
    expect(complete('unknown', { result: result(errors.missing + ' private text') })).toMatchObject(failure(errors.failed))
    expect(complete('empty', {})).toMatchObject(failure(errors.failed))
    const success = complete('success', { status: 'completed', result: result('private text') })
    expect(success).toMatchObject({ status: 'completed' })
    expect(success).not.toHaveProperty('content')
    expect(complete('other-server', { server: 'docs', result: result(errors.invalid) })).not.toHaveProperty('content')
    expect(complete('other-tool', { tool: 'browser_read', result: result(errors.invalid) })).not.toHaveProperty('content')
    expect(JSON.stringify(updates)).not.toContain('private text')
    wire.notify('session/cancel')
    await expect(prompt).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('matches Auto Review denial metadata for mcpToolCall and webSearch using scoped command keys', async () => {
    const { wire, root, internals, updates } = await spawnWire()
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const origSend = internals.send.bind(internals)
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') return { turn: { id: 'turn-review' } }
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const prompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'auto review' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('turn-review'))

    internals.onNotification('item/started', {
      threadId: sessionId,
      turnId: 'turn-review',
      item: { type: 'mcpToolCall', id: 'mcp-1', server: 'docs', tool: 'delete', arguments: {}, status: 'inProgress' },
    })
    internals.onNotification('item/autoApprovalReview/completed', {
      threadId: sessionId,
      turnId: 'turn-review',
      reviewId: 'rev-mcp',
      targetItemId: 'mcp-1',
      action: { type: 'mcpToolCall', server: 'docs', toolName: 'delete' },
      review: { status: 'denied', rationale: 'Destructive MCP call' },
    })
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'turn-review',
      item: { type: 'mcpToolCall', id: 'mcp-1', server: 'docs', tool: 'delete', arguments: {}, status: 'declined' },
    })

    internals.onNotification('item/started', {
      threadId: sessionId,
      turnId: 'turn-review',
      item: { type: 'webSearch', id: 'ws-1', query: 'restricted', action: null },
    })
    internals.onNotification('item/autoApprovalReview/completed', {
      threadId: sessionId,
      turnId: 'turn-review',
      reviewId: 'rev-ws',
      targetItemId: 'ws-1',
      action: { type: 'networkAccess', host: 'example.com' },
      review: { status: 'denied', rationale: 'Search blocked by policy' },
    })
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'turn-review',
      item: { type: 'webSearch', id: 'ws-1', query: 'restricted', action: null, status: 'declined' },
    })

    const deniedOf = (toolCallId: string) =>
      updates.findLast(row => row.update?.sessionUpdate === 'tool_call_update' && row.update.toolCallId === toolCallId)?.update?._meta?.[
        'latch/codexDenied'
      ]
    expect(deniedOf('mcp-1')).toEqual({ source: 'model', reason: 'Destructive MCP call' })
    expect(deniedOf('ws-1')).toEqual({ source: 'model', reason: 'Search blocked by policy' })

    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'turn-review', status: 'completed' } })
    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('withdraws open approvals on serverRequest/resolved and child turn/completed, and blocks stale late answers', async () => {
    const pendingRequests = new Map<string | number, (value: unknown) => void>()
    const { wire, root, internals, notifications } = await spawnWire({
      onRequest: (_method, _params, id) =>
        new Promise(resolve => {
          pendingRequests.set(id, resolve)
        }),
    })
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const origSend = internals.send.bind(internals)
    let turnNum = 0
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') return { turn: { id: `turn-wd-${++turnNum}` } }
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const first = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'approvals' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('turn-wd-1'))

    // 1) Root approval + userInput question withdrawn via serverRequest/resolved and $/cancel_request.
    const rootAsk = internals.onRequest(
      'item/commandExecution/requestApproval',
      { threadId: sessionId, turnId: 'turn-wd-1', itemId: 'cmd-wd', command: 'echo hi' },
      'req-root',
    )
    const userAsk = internals.onRequest(
      'item/tool/requestUserInput',
      {
        threadId: sessionId,
        turnId: 'turn-wd-1',
        questions: [{ id: 'q1', question: 'Pick one?' }],
      },
      'req-question',
    )
    await vi.waitFor(() => expect(pendingRequests.has('req-root') && pendingRequests.has('req-question')).toBe(true))
    internals.onNotification('serverRequest/resolved', { threadId: sessionId, requestId: 'req-root' })
    internals.onNotification('$/cancel_request', { requestId: 'req-question' })
    expect(notifications).toContainEqual({ method: '$/cancel_request', params: { requestId: 'req-root' } })
    expect(notifications).toContainEqual({ method: '$/cancel_request', params: { requestId: 'req-question' } })
    pendingRequests.get('req-root')!({ outcome: { outcome: 'selected', optionId: 'accept' } })
    pendingRequests.get('req-question')!({ action: 'accept', content: { q0: 'yes' } })
    await expect(rootAsk).resolves.toEqual({ decision: 'cancel' })
    await expect(userAsk).resolves.toEqual({ answers: {} })
    expect(internals.allowed.size).toBe(0)

    // 2) Child command and MCP approvals withdrawn when child turn completes.
    internals.onNotification('thread/started', { thread: { id: 'child-wd', parentThreadId: sessionId, agentNickname: 'WD' } })
    internals.onNotification('turn/started', { threadId: 'child-wd', turn: { id: 'ct-wd' } })
    const childAsk = internals.onRequest(
      'item/commandExecution/requestApproval',
      { threadId: 'child-wd', turnId: 'ct-wd', itemId: 'cmd-child', command: 'echo child' },
      'req-child',
    )
    const childMcpAsk = internals.onRequest(
      'mcpServer/elicitation/request',
      {
        threadId: 'child-wd',
        turnId: 'ct-wd',
        serverName: 'docs',
        mode: 'form',
        message: 'Allow child MCP?',
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'search', tool_params: { q: 'x' } },
      },
      'req-child-mcp',
    )
    await vi.waitFor(() => expect(pendingRequests.has('req-child') && pendingRequests.has('req-child-mcp')).toBe(true))
    internals.onNotification('turn/completed', { threadId: 'child-wd', turn: { id: 'ct-wd', status: 'failed' } })
    expect(notifications).toContainEqual({ method: '$/cancel_request', params: { requestId: 'req-child' } })
    expect(notifications).toContainEqual({ method: '$/cancel_request', params: { requestId: 'req-child-mcp' } })
    pendingRequests.get('req-child')!({ outcome: { outcome: 'selected', optionId: 'accept' } })
    pendingRequests.get('req-child-mcp')!({ outcome: { outcome: 'selected', optionId: 'accept' } })
    await expect(childAsk).resolves.toEqual({ decision: 'cancel' })
    await expect(childMcpAsk).resolves.toEqual({ action: 'cancel' })

    // 3) Late answer from a replaced turn must not mutate the next turn's commands/allowed.
    const staleAsk = internals.onRequest(
      'item/commandExecution/requestApproval',
      { threadId: sessionId, turnId: 'turn-wd-1', itemId: 'cmd-stale', command: 'echo stale' },
      'req-stale',
    )
    await vi.waitFor(() => expect(pendingRequests.has('req-stale')).toBe(true))
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'turn-wd-1', status: 'completed' } })
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' })

    const second = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'next turn' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('turn-wd-2'))
    pendingRequests.get('req-stale')!({ outcome: { outcome: 'selected', optionId: 'accept' } })
    await expect(staleAsk).resolves.toEqual({ decision: 'cancel' })
    expect(internals.turn?.commands.size).toBe(0)
    expect(internals.allowed.size).toBe(0)

    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'turn-wd-2', status: 'completed' } })
    await expect(second).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('guards /compact from steering and only maps turn-ended steer RPC errors to promptRequired', async () => {
    const { wire, root, internals, sent } = await spawnWire({ env: { FAKE_CODEX_COMPACT_HOLD: '1' } })
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }

    // 1) Block steering while /compact is running.
    const compacting = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '/compact' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBeDefined())
    await expect(wire.request(STEER_METHOD, { sessionId, prompt: [{ type: 'text', text: 'hello' }] }, 5_000)).resolves.toEqual({
      outcome: 'promptRequired',
    })
    expect(await sent('turn/steer')).toHaveLength(0)
    wire.notify('session/cancel')
    await expect(compacting).resolves.toMatchObject({ stopReason: 'cancelled' })

    // 2) Classify turn/steer errors accurately.
    const origSend = internals.send.bind(internals)
    let steerError: RpcError | undefined
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') return { turn: { id: 'turn-steer-err' } }
      if (method === 'turn/steer' && steerError) throw steerError
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const running = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hold' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('turn-steer-err'))

    for (const ended of [
      new RpcError(RPC.invalidRequest, 'no active turn to steer'),
      new RpcError(RPC.invalidRequest, 'no running turn'),
      new RpcError(RPC.invalidParams, 'expected active turn id turn-steer-err, found turn-other'),
    ]) {
      steerError = ended
      await expect(wire.request(STEER_METHOD, { sessionId, prompt: [{ type: 'text', text: 'add' }] }, 5_000)).resolves.toEqual({
        outcome: 'promptRequired',
      })
    }

    for (const fatal of [
      new RpcError(RPC.authRequired, 'Codex is not logged in'),
      new RpcError(RPC.methodNotFound, 'Method not found: turn/steer'),
      new RpcError(RPC.internal, 'Internal error'),
      new RpcError(RPC.invalidParams, 'Unsupported image attachment'),
    ]) {
      steerError = fatal
      await expect(wire.request(STEER_METHOD, { sessionId, prompt: [{ type: 'text', text: 'add' }] }, 5_000)).rejects.toMatchObject({
        code: fatal.code,
        message: fatal.message,
      })
    }

    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'turn-steer-err', status: 'completed' } })
    await expect(running).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('clears stale effort when switching to unsupported models or selecting gateway ~default', async () => {
    // Non-route: switching to a model with fewer or no reasoning efforts clears incompatible effort.
    const customModels = [
      {
        id: 'model-high',
        model: 'model-high',
        displayName: 'High',
        isDefault: true,
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
      },
      {
        id: 'model-low',
        model: 'model-low',
        displayName: 'Low',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
      },
      {
        id: 'model-plain',
        model: 'model-plain',
        displayName: 'Plain',
        supportedReasoningEfforts: [],
      },
    ]
    const direct = await spawnWire({ env: { FAKE_CODEX_MODELS: JSON.stringify(customModels) } })
    const { sessionId: directId } = (await direct.wire.request('session/new', { cwd: direct.root, mcpServers: [] }, 5_000)) as {
      sessionId: string
    }
    await direct.wire.request('session/set_config_option', { sessionId: directId, configId: 'reasoning_effort', value: 'high' }, 5_000)
    await direct.wire.request('session/set_config_option', { sessionId: directId, configId: 'model', value: 'model-low' }, 5_000)
    await direct.wire.request('session/prompt', { sessionId: directId, prompt: [{ type: 'text', text: 'echo one' }] }, 5_000)
    expect((await direct.sent('turn/start')).at(-1)?.params).not.toHaveProperty('effort')

    await direct.wire.request('session/set_config_option', { sessionId: directId, configId: 'reasoning_effort', value: 'low' }, 5_000)
    await direct.wire.request('session/set_config_option', { sessionId: directId, configId: 'model', value: 'model-plain' }, 5_000)
    await direct.wire.request('session/prompt', { sessionId: directId, prompt: [{ type: 'text', text: 'echo two' }] }, 5_000)
    expect((await direct.sent('turn/start')).at(-1)?.params).not.toHaveProperty('effort')

    // Gateway route: ~default and model switch both clear stale effort on turn/start.
    const setThinking = vi.fn()
    const routed = await spawnWire({
      route: {
        model: 'svc-a',
        models: ['svc-a', 'svc-b'],
        modelCapabilities: { 'svc-a': { thinking: ['high'] }, 'svc-b': {} },
        setThinking,
      },
    })
    const { sessionId: routedId } = (await routed.wire.request('session/new', { cwd: routed.root, mcpServers: [] }, 5_000)) as {
      sessionId: string
    }
    await routed.wire.request('session/set_config_option', { sessionId: routedId, configId: 'reasoning_effort', value: 'high' }, 5_000)
    await routed.wire.request('session/prompt', { sessionId: routedId, prompt: [{ type: 'text', text: 'echo high' }] }, 5_000)
    expect((await routed.sent('turn/start')).at(-1)?.params).toHaveProperty('effort', 'high')

    await routed.wire.request('session/set_config_option', { sessionId: routedId, configId: 'reasoning_effort', value: '~default' }, 5_000)
    await routed.wire.request('session/prompt', { sessionId: routedId, prompt: [{ type: 'text', text: 'echo default' }] }, 5_000)
    expect((await routed.sent('turn/start')).at(-1)?.params).not.toHaveProperty('effort')

    await routed.wire.request('session/set_config_option', { sessionId: routedId, configId: 'reasoning_effort', value: 'high' }, 5_000)
    await routed.wire.request('session/set_config_option', { sessionId: routedId, configId: 'model', value: 'svc-b' }, 5_000)
    await routed.wire.request('session/prompt', { sessionId: routedId, prompt: [{ type: 'text', text: 'echo plain' }] }, 5_000)
    expect((await routed.sent('turn/start')).at(-1)?.params).not.toHaveProperty('effort')
  })

  it('emits opening tool_call metadata for fileChange, mcpToolCall, and webSearch during session/load replay', async () => {
    const { wire, root, stateFile, updates } = await spawnWire()
    await writeFile(
      stateFile,
      JSON.stringify({
        'thread-replay': {
          id: 'thread-replay',
          cwd: root,
          model: 'gpt-fake',
          effort: 'medium',
          createdAt: 10,
          updatedAt: 20,
          turns: [
            {
              id: 't1',
              status: 'completed',
              items: [
                {
                  type: 'fileChange',
                  id: 'fc-1',
                  status: 'completed',
                  changes: [{ path: 'src/app.ts', diff: '+const x = 1\n' }],
                },
                {
                  type: 'mcpToolCall',
                  id: 'mcp-1',
                  server: 'docs',
                  tool: 'search',
                  arguments: { q: 'latch' },
                  status: 'completed',
                  result: { content: [] },
                },
                {
                  type: 'webSearch',
                  id: 'ws-1',
                  query: 'latch docs',
                  action: { type: 'search', query: 'latch docs' },
                  status: 'completed',
                },
              ],
            },
          ],
        },
      }),
    )

    await wire.request('session/load', { sessionId: 'thread-replay', cwd: root, mcpServers: [] }, 5_000)

    const forId = (id: string) => updates.map(row => row.update).filter(update => update?.toolCallId === id)

    const fc = forId('fc-1')
    expect(fc[0]).toMatchObject({
      sessionUpdate: 'tool_call',
      title: 'edit src/app.ts',
      kind: 'edit',
      locations: [{ path: 'src/app.ts' }],
    })
    expect(fc.at(-1)).toMatchObject({ sessionUpdate: 'tool_call_update', status: 'completed' })

    const mcp = forId('mcp-1')
    expect(mcp[0]).toMatchObject({
      sessionUpdate: 'tool_call',
      title: 'docs.search',
      kind: 'other',
      rawInput: { q: 'latch' },
    })
    expect(mcp.at(-1)).toMatchObject({ sessionUpdate: 'tool_call_update', status: 'completed' })

    const ws = forId('ws-1')
    expect(ws[0]).toMatchObject({
      sessionUpdate: 'tool_call',
      title: 'search latch docs',
      kind: 'fetch',
      rawInput: { query: 'latch docs' },
    })
    expect(ws.at(-1)).toMatchObject({ sessionUpdate: 'tool_call_update', status: 'completed' })
  })

  it('cleans up per-turn state and systemError timer on prompt() failure, and only disarms systemError on genuine progress', async () => {
    setCodexStopLimits({ systemErrorMs: 120, commandMs: 100 })
    const { wire, root, internals } = await spawnWire()
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }

    // 1) prompt() failure clears turn.systemError and per-turn maps.
    const origSend = internals.send.bind(internals)
    let releaseStart!: (value: unknown) => void
    let mode: 'bad-start' | 'hang-system-error' | 'recover-system-error' = 'bad-start'
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') {
        if (mode === 'bad-start')
          return new Promise(resolve => {
            releaseStart = resolve
          })
        return { turn: { id: mode } }
      }
      if (method === 'turn/interrupt') return {}
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const badPrompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'bad start' }] }, 5_000)
    await vi.waitFor(() => expect(releaseStart).toBeDefined())
    internals.onNotification('item/agentMessage/delta', { threadId: sessionId, itemId: 'msg-dirty', delta: 'partial' })
    internals.onNotification('error', { threadId: sessionId, willRetry: false, error: { message: 'boom' } })
    internals.onNotification('thread/status/changed', { threadId: sessionId, status: { type: 'systemError' } })
    expect(internals.turn?.systemError).toBeDefined()
    expect(internals.streamed.has('msg-dirty')).toBe(true)

    // Invalid turn/start response triggers cleanup.
    releaseStart({})
    await expect(badPrompt).rejects.toThrow('Codex answered turn/start')
    expect(internals.turn).toBeUndefined()
    expect(internals.streamed.size).toBe(0)

    // 2) Trailing item/completed and outputDelta do NOT disarm systemError timer.
    mode = 'hang-system-error'
    const failing = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'system error trailing' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('hang-system-error'))
    internals.onNotification('item/started', {
      threadId: sessionId,
      turnId: 'hang-system-error',
      item: { type: 'commandExecution', id: 'cmd-die', command: 'fail', cwd: root, status: 'inProgress' },
    })
    internals.onNotification('error', {
      threadId: sessionId,
      turnId: 'hang-system-error',
      willRetry: false,
      error: { message: 'Fatal error' },
    })
    internals.onNotification('thread/status/changed', { threadId: sessionId, status: { type: 'systemError' } })
    expect(internals.turn?.systemError).toBeDefined()

    // Trailing outputDelta + item/completed of the failing item must NOT disarm systemError.
    internals.onNotification('item/commandExecution/outputDelta', {
      threadId: sessionId,
      turnId: 'hang-system-error',
      itemId: 'cmd-die',
      delta: 'stderr tail',
    })
    internals.onNotification('item/completed', {
      threadId: sessionId,
      turnId: 'hang-system-error',
      item: { type: 'commandExecution', id: 'cmd-die', command: 'fail', cwd: root, status: 'failed', exitCode: 1 },
    })
    expect(internals.turn?.systemError).toBeDefined()
    await expect(failing).rejects.toThrow('Fatal error')

    // 3) Genuine recovery (item/started) DOES disarm systemError timer.
    mode = 'recover-system-error'
    const recovering = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'system error recover' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('recover-system-error'))
    internals.onNotification('error', {
      threadId: sessionId,
      turnId: 'recover-system-error',
      willRetry: false,
      error: { message: 'Transient error' },
    })
    internals.onNotification('thread/status/changed', { threadId: sessionId, status: { type: 'systemError' } })
    expect(internals.turn?.systemError).toBeDefined()
    internals.onNotification('item/started', {
      threadId: sessionId,
      turnId: 'recover-system-error',
      item: { type: 'agentMessage', id: 'msg-recovered', text: '' },
    })
    expect(internals.turn?.systemError).toBeUndefined()
    await new Promise(resolve => setTimeout(resolve, 180))
    expect(internals.turn?.id).toBe('recover-system-error')
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'recover-system-error', status: 'completed' } })
    await expect(recovering).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('queues item/autoApprovalReview notifications in deferChildEvent until thread/read confirms parentage', async () => {
    const { wire, root, internals, updates } = await spawnWire()
    const { sessionId } = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 5_000)) as { sessionId: string }
    const origSend = internals.send.bind(internals)
    let releaseRead!: () => void
    const readGate = new Promise<void>(resolve => {
      releaseRead = resolve
    })
    vi.spyOn(internals, 'send').mockImplementation(async (method, params, timeoutMs, signal, onResult) => {
      if (method === 'turn/start') return { turn: { id: 'turn-defer' } }
      if (method === 'thread/read') {
        await readGate
        return { thread: { id: 'child-defer', parentThreadId: sessionId, agentNickname: 'Defer' } }
      }
      return origSend(method, params, timeoutMs, signal, onResult)
    })

    const prompt = wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'defer review' }] }, 5_000)
    await vi.waitFor(() => expect(internals.turn?.id).toBe('turn-defer'))

    // Before thread/read resolves, child emits started + autoApprovalReview started/completed + declined item/completed.
    internals.onNotification('turn/started', { threadId: 'child-defer', turn: { id: 'ct-defer' } })
    internals.onNotification('item/started', {
      threadId: 'child-defer',
      turnId: 'ct-defer',
      item: { type: 'commandExecution', id: 'cmd-defer', command: 'rm -rf /tmp/x', cwd: root, status: 'inProgress' },
    })
    internals.onNotification('item/autoApprovalReview/started', {
      threadId: 'child-defer',
      turnId: 'ct-defer',
      reviewId: 'rev-defer',
      targetItemId: 'cmd-defer',
      action: { type: 'command', command: 'rm -rf /tmp/x' },
      review: { status: 'inProgress' },
    })
    internals.onNotification('item/autoApprovalReview/completed', {
      threadId: 'child-defer',
      turnId: 'ct-defer',
      reviewId: 'rev-defer',
      targetItemId: 'cmd-defer',
      action: { type: 'command', command: 'rm -rf /tmp/x' },
      review: { status: 'denied', rationale: 'Deferred model denial' },
    })
    internals.onNotification('item/completed', {
      threadId: 'child-defer',
      turnId: 'ct-defer',
      item: { type: 'commandExecution', id: 'cmd-defer', command: 'rm -rf /tmp/x', cwd: root, status: 'declined' },
    })
    internals.onNotification('turn/completed', { threadId: 'child-defer', turn: { id: 'ct-defer', status: 'completed' } })
    internals.onNotification('turn/completed', { threadId: sessionId, turn: { id: 'turn-defer', status: 'completed' } })

    releaseRead()
    await expect(prompt).resolves.toMatchObject({ stopReason: 'end_turn' })

    const reviewUpdate = updates.findLast(
      row => row.update?.sessionUpdate === 'tool_call_update' && row.update.toolCallId === 'guardian_assessment:rev-defer',
    )
    expect(reviewUpdate?.update).toMatchObject({
      status: 'failed',
      rawOutput: { review: { status: 'denied', rationale: 'Deferred model denial' } },
    })
    const cmdUpdate = updates.findLast(row => row.update?.sessionUpdate === 'tool_call_update' && row.update.toolCallId === 'cmd-defer')
    expect(cmdUpdate?.update?._meta?.['latch/codexDenied']).toEqual({ source: 'model', reason: 'Deferred model denial' })
  })
})
