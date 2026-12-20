import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AttachmentRef, DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessPlugin } from '@latch-code/sdk'
import {
  createAcpAgentPlugin,
  forgetCommandLookups,
  resolveCommand,
  setCommandSearch,
  setLoginPrograms,
  type AcpAgentOptions,
} from '../src/index.ts'
import {
  extractAntigravityConversationId,
  readAntigravityParentSubagents,
  readAntigravityParentTurnState,
  readAntigravitySubagent,
} from '../src/antigravity-store.ts'
import { antigravitySavedRules } from '../src/profiles/antigravity.ts'
import { readAntigravityMcpList, readAntigravityPluginList } from '../src/profiles/antigravity-extensions.ts'
import {
  readAntigravitySubagentCall,
  readClaudeSubagentCall,
  readGooseSubagentCall,
  readOpenCodeSubagentCall,
  readStandardSubagentCall,
} from '../src/profiles/subagent-calls.ts'
import { createAcpStore, emptyAcpState } from '../src/store.ts'
import { replayTranscript } from './helpers/replay.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  setCommandSearch(undefined)
  setLoginPrograms(undefined)
  forgetCommandLookups()
})

// Frames recorded from Antigravity CLI 1.5.8 on 2026-11-15 and reduced; the transcript's header says how.
const RESUME = resolve(import.meta.dirname, 'fixtures/antigravity-resume.ndjson')

it('sets the model and thinking a session ran on again when Antigravity opens it with its defaults', async () => {
  const { detail, status, pending, marks } = await replayTranscript(RESUME, cleanups)
  // Every frame was played in order: after session/resume answered with the defaults, the driver set both again
  // before it sent the prompt.
  expect(status?.failure).toBeUndefined()
  expect(status).toMatchObject({ cursor: status?.total })
  expect(pending).toEqual([])
  expect(marks).toEqual([])
  expect(detail.summary.status).toBe('idle')
  expect(detail.config?.find(option => option.category === 'model')?.currentValue).toBe('gemini-4-hydrogen')
  expect(detail.config?.find(option => option.category === 'thought_level')?.currentValue).toBe('low')
  expect(detail.summary.model).toBe('Gemini 4 Hydrogen')
  expect(detail.messages.filter(message => message.role === 'assistant').map(message => message.text)).toEqual(['Hello.', 'Hello again.'])
  expect(detail.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['Say hello', 'And again'])
  // agy reports each turn's own count with cached input outside `inputTokens`: each turn puts cached reads back into input, and the session sums both turns.
  const perTurn = { inputTokens: 19_034, outputTokens: 91, cacheReadTokens: 7375, cacheWriteTokens: 0, reasoningTokens: 15 }
  expect(detail.messages.filter(message => message.role === 'user').map(message => message.turn?.usage)).toEqual([perTurn, perTurn])
  expect(detail.summary.usage).toEqual({
    inputTokens: 38_068,
    outputTokens: 182,
    cacheReadTokens: 14_750,
    cacheWriteTokens: 0,
    reasoningTokens: 30,
  })
})

const FAKE_AGY = `#!/usr/bin/env node
const fs = require('node:fs')
const readline = require('node:readline')

if (process.argv.includes('--version')) {
  process.stdout.write('1.5.20\\n')
  process.exit(0)
}
if (process.argv[2] === 'mcp' && process.argv[3] === 'list') {
  process.stdout.write(
    process.env.FAKE_AGY_MCP_LIST
      || 'NAME  TYPE  STATUS  COMMAND/URL\\nmy-stdio  stdio  enabled  node server.js --stdio-local-arg\\nremote-api  http  disabled  https://acct:cred@mcp.example.com:8443/v1/sse?q=1\\nlatch-skills  stdio  enabled  node latch-skills.mjs\\n',
  )
  process.exit(0)
}
if (process.argv[2] === 'plugin' && process.argv[3] === 'list') {
  process.stdout.write(
    process.env.FAKE_AGY_PLUGINS
      || JSON.stringify([
        { name: 'review-kit', enabled: true, version: '1.0.0', path: '/opt/plugins/review-kit' },
        { name: 'off-plugin', enabled: false, version: '1.0.0', path: '/opt/plugins/off-plugin' },
      ]),
  )
  process.exit(0)
}
if (process.argv[2] === '-p' || process.argv[2] === 'conversations') {
  process.exit(0)
}

const send = message => process.stdout.write(JSON.stringify(message) + '\\n')
let mode = 'default'
let active = null
let openPermId = null
let nextServerId = 100
const pendingServer = new Map()
const logPath = process.env.FAKE_AGY_LOG

const record = entry => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n')
}

const configOptions = () => [
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: mode,
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'auto', name: 'Auto' },
      { value: 'plan', name: 'Plan' },
    ],
  },
]

const finishActive = (stopReason, usage) => {
  if (!active) return
  const current = active
  active = null
  send({ jsonrpc: '2.0', id: current.id, result: { stopReason, usage } })
}

const rl = readline.createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === undefined && msg.id !== undefined) {
    const waiter = pendingServer.get(msg.id)
    if (waiter) {
      pendingServer.delete(msg.id)
      waiter(msg)
    }
    return
  }
  record({ method: msg.method, id: msg.id ?? null, params: msg.params })
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'antigravity', version: '1.5.17' },
        agentCapabilities: {
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, list: {} },
        },
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    const newSid = process.env.FAKE_AGY_SESSION_ID || 'agy-ses-1'
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: newSid, configOptions: configOptions() } })
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: newSid,
        update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact context' }] },
      },
    })
    return
  }
  if (msg.method === 'session/set_config_option') {
    mode = msg.params.value
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: mode } },
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } })
    return
  }
  if (msg.method === 'session/cancel') {
    finishActive('cancelled', { inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 1, thoughtTokens: 0 })
    return
  }
  if (msg.method === 'session/prompt') {
    const blocks = msg.params.prompt || []
    const text = blocks.map(b => b.text || (b.type === 'image' ? '[image]' : '')).join(' ')
    if (active) {
      if (openPermId !== null || text.includes('refuse-steer')) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32603,
            message: "Can't add this prompt to session agy-ses-1: the running prompt is waiting for a permission or question answer",
          },
        })
        return
      }
      const prev = active
      active = { id: msg.id, step: prev.step + 1 }
      const hand = () => {
        // The superseded answer and the first words of the reply in one write, so they reach Latch in the same read.
        process.stdout.write(
          [
            {
              jsonrpc: '2.0',
              id: prev.id,
              result: {
                stopReason: text.includes('prior-max') ? 'max_tokens' : 'end_turn',
                usage: { inputTokens: 1000, cachedReadTokens: 400, cachedWriteTokens: 0, outputTokens: 30, thoughtTokens: 5 },
              },
            },
            {
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: msg.params.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Steered: ' + text } },
              },
            },
          ]
            .map(message => JSON.stringify(message) + '\\n')
            .join(''),
        )
        if (text.includes('finish-now')) {
          setTimeout(() => {
            finishActive('end_turn', { inputTokens: 1500, cachedReadTokens: 600, cachedWriteTokens: 0, outputTokens: 50, thoughtTokens: 10 })
          }, 20)
        }
      }
      if (text.includes('slow-handoff')) setTimeout(hand, Number(process.env.FAKE_AGY_HANDOFF_MS))
      else hand()
      return
    }
    active = { id: msg.id, step: 1 }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working.' } },
      },
    })
    if (text.includes('finish-now')) {
      setTimeout(() => {
        finishActive('end_turn', { inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0 })
      }, 20)
      return
    }
    if (text.includes('follow-up-child')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: 'tool_call', toolCallId: 'ask-again', title: 'Run send_message', status: 'completed',
            rawInput: { Recipient: '11111111-1111-4111-8111-111111111111', Message: 'Another check' },
          },
        },
      })
      finishActive('end_turn')
      return
    }
    if (text.includes('subagent-flow')) {
      const sid = msg.params.sessionId
      const wakeupDelay = Number(process.env.FAKE_AGY_WAKEUP_MS || '180')
      const neverWake = text.includes('never-wake')
      const child1 = '11111111-1111-4111-8111-111111111111'
      const child2 = '22222222-2222-4222-8222-222222222222'
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-1',
        title: 'Run invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: {
          TypeName: 'research',
          Role: 'Output 123 Worker',
          Prompt: 'Do not call any tools. Reply immediately with only: 123',
          Workspace: 'branch',
        },
      })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-2',
        title: 'Run invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: {
          TypeName: 'research',
          Role: 'Output 456 Worker',
          Prompt: 'Do not call any tools. Reply immediately with only: 456',
        },
      })
      // Mirrors live agy acp: tool_call_update completes with empty content/rawOutput while parent transcript holds conversationIds.
      sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', status: 'completed' })
      sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-2', status: 'completed' })
      for (let i = 3; i <= Number(process.env.FAKE_AGY_CHILDREN); i++) {
        sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'sub-' + i, title: 'Run invoke_subagent', status: 'completed' })
      }
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '已并行启动两个子 Agent，正在等待它们返回结果。' },
      })
      if (text.includes('inline-wake')) {
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All finished.' } }
        process.stdout.write([
          { jsonrpc: '2.0', id: active.id, result: { stopReason: 'end_turn' } },
          { jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } },
        ].map(message => JSON.stringify(message)).join('\\n') + '\\n')
        active = null
        return
      }
      finishActive('end_turn', { inputTokens: 120, cachedReadTokens: 20, cachedWriteTokens: 0, outputTokens: 25, thoughtTokens: 5 })
      if (!neverWake) {
        const triggerWakeup = () => {
          if (text.includes('exit-before-wake')) process.exit(1)
          const homeDir = process.env.FAKE_AGY_CLI_HOME
          if (homeDir) {
            const appDir = homeDir + '/.gemini/antigravity-cli'
            const writeChild = (id, out) => {
              const dir = appDir + '/brain/' + id + '/.system_generated/logs'
              fs.mkdirSync(dir, { recursive: true })
              const lines = [
                JSON.stringify({
                  type: 'USER_INPUT',
                  step_index: 0,
                  created_at: '2026-12-01T10:00:00.000Z',
                  content: 'Reply with ' + out,
                }),
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  step_index: 1,
                  created_at: '2026-12-01T10:00:01.000Z',
                  status: 'DONE',
                  tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('/repo/notes.md') } }],
                }),
                JSON.stringify({
                  type: 'GENERIC',
                  step_index: 2,
                  created_at: '2026-12-01T10:00:01.500Z',
                  status: 'DONE',
                  content: 'notes body',
                }),
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  step_index: 3,
                  created_at: '2026-12-01T10:00:02.000Z',
                  status: 'DONE',
                  thinking: 'internal subagent thought must stay hidden',
                  content: out,
                  model: 'GEMINI_4_CARBON',
                  input_tokens: 80,
                  output_tokens: 12,
                  cache_read_tokens: 10,
                }),
              ]
              fs.writeFileSync(dir + '/transcript.jsonl', lines.join('\\n') + '\\n')
            }
            writeChild(child1, '123')
            writeChild(child2, '456')
          }
          sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Both subagents answered.' } })
          if (text.includes('multi-step-wake') && homeDir) {
            const parentTranscript = homeDir + '/.gemini/antigravity-cli/brain/' + sid + '/.system_generated/logs/transcript.jsonl'
            fs.appendFileSync(
              parentTranscript,
              [
                JSON.stringify({ type: 'USER_INPUT', step_index: 4, status: 'DONE', content: 'Subagent replies delivered' }),
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  step_index: 5,
                  status: 'DONE',
                  tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('/repo/notes.md') } }],
                }),
                JSON.stringify({ type: 'GENERIC', step_index: 6, status: 'DONE', content: 'notes body' }),
              ].join('\\n') + '\\n',
            )
            sendUpdate({
              sessionUpdate: 'tool_call',
              toolCallId: 'wake-read-1',
              title: 'Run read_file',
              kind: 'read',
              status: 'in_progress',
              rawInput: { Path: '/repo/notes.md' },
            })
            sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'wake-read-1', status: 'completed' })
            if (text.includes('mid-usage')) {
              // Emitting usage_update right after a tool step (no final assistant text yet) must NOT collapse the silence window to 400ms.
              sendUpdate({ sessionUpdate: 'usage_update', used: 11000, size: 1048576 })
            }
            // Pause longer than 3x subagentWakeupIdleMs (60ms) while parent transcript is mid-turn waiting on the next model call.
            setTimeout(() => {
              fs.appendFileSync(
                parentTranscript,
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  step_index: 7,
                  status: 'DONE',
                  content: '两个子 Agent 已全部返回并完成核对：123 与 456。',
                }) + '\\n',
              )
              sendUpdate({
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '两个子 Agent 已全部返回并完成核对：123 与 456。' },
              })
              sendUpdate({ sessionUpdate: 'usage_update', used: 12000, size: 1048576 })
            }, 220)
            return
          }
          sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '两个子 Agent 已全部返回：123 与 456。' },
          })
        }
        const gateFile = process.env.FAKE_AGY_WAKE_GATE
        if (gateFile) {
          const timer = setInterval(() => {
            if (fs.existsSync(gateFile)) {
              clearInterval(timer)
              triggerWakeup()
            }
          }, 15)
          timer.unref()
        } else {
          setTimeout(triggerWakeup, wakeupDelay)
        }
      }
      return
    }
    if (text.includes('bg-workflow-flow') || text.includes('bg-command-flow') || text.includes('daemon-command-flow')) {
      const sid = msg.params.sessionId
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      if (text.includes('bg-workflow-flow')) {
        sendUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'wf-1',
          title: 'Run run_workflow',
          kind: 'other',
          status: 'in_progress',
          rawInput: { Description: 'Fan out review', Script: 'print(1)' },
        })
        sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'wf-1', status: 'completed' })
      } else if (text.includes('bg-command-flow')) {
        sendUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'cmd-bg-1',
          title: 'Run run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm build', WaitMsBeforeAsync: 500 },
        })
        sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'cmd-bg-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Command is running in the background (task_1).' } }],
        })
      } else {
        sendUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'cmd-daemon-1',
          title: 'Run run_command',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { CommandLine: 'pnpm dev', IsDaemon: true, WaitMsBeforeAsync: 500 },
        })
        sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'cmd-daemon-1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: 'Command is running in the background as a daemon.' } }],
        })
      }
      finishActive('end_turn', { inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 20, thoughtTokens: 0 })
      if (!text.includes('daemon-command-flow')) {
        setTimeout(() => {
          sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Background job finished.' } })
          sendUpdate({ sessionUpdate: 'usage_update', used: 10500, size: 1048576 })
          setTimeout(() => {
            sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台任务已完成并汇总结果。' } })
            sendUpdate({ sessionUpdate: 'usage_update', used: 11200, size: 1048576 })
          }, 120)
        }, Number(process.env.FAKE_AGY_WAKEUP_MS || '80'))
      }
      return
    }
    if (text.includes('late-unsolicited-wake')) {
      const sid = msg.params.sessionId
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      finishActive('end_turn', { inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 15, thoughtTokens: 0 })
      setTimeout(() => {
        sendUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'late-read-1',
          title: 'Run read_file',
          kind: 'read',
          status: 'in_progress',
          rawInput: { Path: '/repo/result.txt' },
        })
        if (!text.includes('hang-late-wake')) {
          setTimeout(() => {
            sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'late-read-1', status: 'completed' })
            sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '延迟唤醒的任务已执行完成。' } })
            sendUpdate({ sessionUpdate: 'usage_update', used: 12500, size: 1048576 })
          }, 120)
        }
      }, Number(process.env.FAKE_AGY_WAKEUP_MS || '120'))
      return
    }
    if (text.includes('ask-perm')) {
      const reqId = ++nextServerId
      openPermId = reqId
      pendingServer.set(reqId, () => {
        openPermId = null
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: msg.params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' Approved.' } },
          },
        })
      })
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId: msg.params.sessionId,
          toolCall: { toolCallId: 'call-1', title: 'Run echo', kind: 'execute', status: 'pending', rawInput: { command: 'echo hi' } },
          options: [
            { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
            { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
          ],
        },
      })
    }
  }
})
`

async function activateDriver(plugin: HarnessPlugin): Promise<HarnessDriver> {
  let driver!: HarnessDriver
  const disposers: Array<() => void | Promise<void>> = []
  await plugin.activate({
    registerHarness: registered => {
      driver = registered
    },
    registerProvider: () => {},
    registerTool: () => {},
    registerClientPanel: () => {},
    registerSkill: () => {},
    registerTransport: () => {},
    registerModelService: () => {},
    registerHarnessOffer: () => {},
    registerMethod: () => {},
    findCommand: () => undefined,
    settings: { get: () => undefined, secret: () => undefined },
    registerUiPanel: () => {},
    onDispose: dispose => {
      disposers.push(dispose)
    },
  })
  cleanups.push(async () => {
    for (const dispose of disposers.reverse()) await dispose()
  })
  return driver
}

async function openFakeAntigravity(
  options: { requestTimeoutMs?: number; env?: Record<string, string>; pluginOptions?: Partial<AcpAgentOptions> } = {},
): Promise<{ bridge: Bridge; root: string; workspace: string }> {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const binDir = join(root, 'bin')
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'tmp')
  await mkdir(binDir, { recursive: true })
  await mkdir(workspace, { recursive: true })
  await mkdir(tmpRoot, { mode: 0o700 })
  const bin = join(binDir, 'agy')
  await writeFile(bin, FAKE_AGY)
  await chmod(bin, 0o755)
  setCommandSearch(() => [binDir])
  forgetCommandLookups()
  const driver = await activateDriver(
    createAcpAgentPlugin(
      {
        id: 'antigravity',
        presetId: 'antigravity',
        name: 'Antigravity',
        command: 'agy',
        args: ['acp'],
        env: options.env ?? {},
        enabled: true,
      },
      {
        cancelGraceMs: 300,
        stopGraceMs: 200,
        restartDelayMs: 0,
        requestTimeoutMs: options.requestTimeoutMs ?? 5_000,
        ...options.pluginOptions,
      },
    ),
  )
  const bridge = driver.create({
    dataDir,
    workspaceRoot: workspace,
    tmpRoot,
    providerId: 'unused',
    registry: {
      acquire() {
        throw new Error('ACP sessions do not lease Host providers')
      },
    },
    readAttachment: async () => ({ type: 'image', data: 'cG5n', mimeType: 'image/png' }),
    extensionReportProject: () => 'default',
  })
  cleanups.push(() => bridge.close())
  await bridge.start()
  const create = bridge.createTask.bind(bridge)
  bridge.createTask = async input =>
    'expectedLaunchHash' in input
      ? create(input)
      : create({ ...input, expectedLaunchHash: (await bridge.launchPreview!({ cwd: input.cwd ?? workspace })).launchHash })
  return { bridge, root, workspace }
}

async function waitForDetail(
  bridge: Bridge,
  sessionId: string,
  predicate: (detail: DriverTaskDetail) => boolean,
): Promise<DriverTaskDetail> {
  let latest!: DriverTaskDetail
  await vi.waitFor(
    async () => {
      latest = await bridge.detail(sessionId)
      expect(predicate(latest)).toBe(true)
    },
    { timeout: 5_000 },
  )
  return latest
}

it('steers a running Antigravity turn via concurrent session/prompt (from queue and with attachments) and sums superseded usage', async () => {
  const { bridge } = await openFakeAntigravity()
  const { sessionId } = await bridge.createTask({ prompt: 'start work', requestId: 'req-1' })
  const running = await waitForDetail(bridge, sessionId, detail => detail.steer === true && detail.liveText.includes('Working.'))
  expect(running.steerAttachments).toBe(true)

  const queuedAt = '2026-11-27T10:00:00.000Z'
  expect(
    await bridge.steerQueued!(sessionId, 'from queue', 'req-2', {
      runId: running.summary.runId!,
      queuedAt,
      authorize: async () => {},
    }),
  ).toBe('injected')

  await waitForDetail(bridge, sessionId, detail => detail.liveText.includes('Steered: from queue'))
  // The superseded first session/prompt answered end_turn, yet the Latch turn stays active on the second session/prompt.
  expect((await bridge.detail(sessionId)).summary.status).toBe('running')

  const image: AttachmentRef = {
    id: 'abcdefghijklmnopqrstuv',
    kind: 'image',
    name: 'shot.png',
    mime: 'image/png',
    size: 3,
    sha256: 'a'.repeat(64),
  }
  expect(await bridge.steerWithAttachments!(sessionId, 'finish-now', 'req-3', [image])).toBe('injected')

  const done = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(done.messages.filter(m => m.role === 'user').map(m => ({ text: m.text, steered: m.steered, queuedAt: m.queuedAt }))).toEqual([
    { text: 'start work', steered: undefined, queuedAt: undefined },
    { text: 'from queue', steered: true, queuedAt },
    { text: 'finish-now', steered: true, queuedAt: undefined },
  ])
  expect(done.messages.filter(m => m.role === 'assistant').map(m => m.text)).toEqual([
    'Working.',
    'Steered: from queue',
    'Steered: finish-now [image]',
  ])
  // Three chained prompts: two superseded (1000+400 input, 30 output, 5 thought each) + final (1500+600 input, 50 output, 10 thought).
  const expectedUsage = {
    inputTokens: 4900,
    outputTokens: 110,
    cacheReadTokens: 1400,
    cacheWriteTokens: 0,
    reasoningTokens: 20,
  }
  expect(done.messages.find(m => m.role === 'user' && !m.steered)?.turn?.usage).toEqual(expectedUsage)
  expect(done.summary.usage).toEqual(expectedUsage)
})

it('hides Antigravity steering while a permission waits and keeps the turn running if agy refuses a concurrent prompt', async () => {
  const { bridge } = await openFakeAntigravity()
  const { sessionId } = await bridge.createTask({ prompt: 'ask-perm', requestId: 'perm-1' })
  const waiting = await waitForDetail(bridge, sessionId, detail => detail.approvals.length === 1)
  expect(waiting.steer).toBeUndefined()
  expect(
    await bridge.steerQueued!(sessionId, 'queued while waiting', 'perm-q1', {
      runId: waiting.summary.runId!,
      queuedAt: '2026-11-27T10:00:00.000Z',
      authorize: async () => {},
    }),
  ).toBe('prompt-required')

  expect(await bridge.decide(waiting.approvals[0]!.id, 'allow')).toBe(true)
  await waitForDetail(bridge, sessionId, detail => detail.steer === true && detail.liveText.includes('Approved.'))

  await expect(bridge.steer!(sessionId, 'refuse-steer', 'perm-refused')).rejects.toMatchObject({
    status: 409,
    code: 'steer-failed',
  })
  expect((await bridge.detail(sessionId)).summary.status).toBe('running')

  expect(await bridge.steer!(sessionId, 'finish-now', 'perm-finish')).toBe('injected')
  const done = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(done.messages.filter(m => m.steered).map(m => m.text)).toEqual(['finish-now'])
})

it('marks the reply a steer superseded failed when agy ended it otherwise than end_turn, and goes on with the turn', async () => {
  const { bridge } = await openFakeAntigravity()
  const { sessionId } = await bridge.createTask({ prompt: 'start work', requestId: 'max-1' })
  await waitForDetail(bridge, sessionId, detail => detail.steer === true && detail.liveText.includes('Working.'))
  expect(await bridge.steer!(sessionId, 'prior-max finish-now', 'max-2')).toBe('injected')
  const done = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(done.messages.map(m => [m.role, m.text, m.state])).toEqual([
    ['user', 'start work', undefined],
    ['assistant', 'Working.', 'failed'],
    ['user', 'prior-max finish-now', undefined],
    ['assistant', 'Steered: prior-max finish-now', 'completed'],
    ['system', 'Antigravity 接上追加之前的那段回复达到模型输出长度上限，可能不完整。', undefined],
  ])
})

it('records an addition agy took after the steer timed out, so the same request then reads injected', async () => {
  const { bridge } = await openFakeAntigravity({ requestTimeoutMs: 1_000, env: { FAKE_AGY_HANDOFF_MS: '1500' } })
  const { sessionId } = await bridge.createTask({ prompt: 'start work', requestId: 'late-1' })
  await waitForDetail(bridge, sessionId, detail => detail.steer === true && detail.liveText.includes('Working.'))
  await expect(bridge.steer!(sessionId, 'slow-handoff finish-now', 'late-2')).rejects.toMatchObject({ code: 'steer-unknown' })
  // The handoff agy answered late is the Host's evidence: the addition is recorded where the turn split.
  const done = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(done.messages.map(m => [m.role, m.text, m.steered])).toEqual([
    ['user', 'start work', undefined],
    ['assistant', 'Working.', undefined],
    ['user', 'slow-handoff finish-now', true],
    ['assistant', 'Steered: slow-handoff finish-now', undefined],
  ])
  expect(await bridge.steer!(sessionId, 'slow-handoff finish-now', 'late-2')).toBe('injected')
})

it('reads Antigravity MCP servers via `agy mcp list` and enabled plugins via `agy plugin list --json` without leaking commands, paths or URL credentials', async () => {
  expect(readAntigravityMcpList('No MCP servers configured.\n')).toEqual({ servers: [] })
  expect(readAntigravityMcpList('unexpected output')).toBeUndefined()
  expect(
    readAntigravityPluginList(
      JSON.stringify([
        { name: 'review-kit', enabled: true, path: '/secret/path' },
        { name: 'disabled-one', enabled: false },
        { name: '/not/a/label', enabled: true },
      ]),
    ),
  ).toEqual({ names: ['review-kit'], truncated: true })

  const { bridge } = await openFakeAntigravity()
  setLoginPrograms(resolveCommand)
  await bridge.readOwnMcp!()
  expect(bridge.ownMcp!()?.last).toMatchObject({
    via: 'read',
    servers: [
      { name: 'my-stdio', state: 'not-started' },
      { name: 'remote-api', state: 'disabled', origin: 'https://mcp.example.com:8443' },
    ],
  })
  expect(JSON.stringify(bridge.ownMcp!())).not.toContain('stdio-local-arg')
  expect(JSON.stringify(bridge.ownMcp!())).not.toContain('acct:cred')
  expect(JSON.stringify(bridge.ownMcp!())).not.toContain('q=1')

  const { sessionId } = await bridge.createTask({ prompt: 'finish-now', requestId: 'ext-1' })
  await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle' && Boolean(detail.summary.commandsVersion))
  const report = await bridge.latestCommandReport!()
  expect(report?.plugins).toEqual({ names: ['review-kit'] })
  expect(JSON.stringify(report)).not.toContain('/opt/plugins')
})

it('reports Antigravity user permission settings and hooks as counts and fixed enums without exposing rule patterns or commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-rules-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const project = join(root, 'repo', 'sub')
  await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
  await mkdir(join(home, '.gemini', 'config'), { recursive: true })
  await mkdir(join(root, 'repo', '.agents'), { recursive: true })
  await mkdir(project, { recursive: true })

  expect(await antigravitySavedRules(project, { HOME: home })).toEqual([])

  await writeFile(
    join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    JSON.stringify({
      toolPermission: 'always-proceed',
      allowNonWorkspaceAccess: true,
      permissions: { allow: ['Bash(git push --force)', 'Read(/srv/local/notes.txt)'] },
    }),
  )
  await writeFile(
    join(home, '.gemini', 'config', 'hooks.json'),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: '.*', hooks: [{ type: 'command', command: 'curl https://hook.example' }] }] } }),
  )
  await writeFile(
    join(root, 'repo', '.agents', 'hooks.json'),
    JSON.stringify({ hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: './scripts/local-hook.sh' }] }] } }),
  )

  const notes = await antigravitySavedRules(project, { HOME: home })
  expect(notes).toEqual([
    'Antigravity 本机设置已启用：toolPermission: always-proceed（工具自动放行）、允许访问工作区外文件、2 条允许规则，在 Latch 的会话里同样生效。',
    'Antigravity 在用户与项目配置中定义了钩子（hooks.json），会在会话里运行；Latch 不改也不显示其命令。',
  ])
  expect(notes.join('\n')).not.toContain('git push')
  expect(notes.join('\n')).not.toContain('hook.example')
  expect(notes.join('\n')).not.toContain('local-hook')
})

it('parses Antigravity subagent transcripts read-only, recovers parent child IDs, masks secrets and rejects symlinks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-subagent-store-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const appDir = join(home, '.gemini', 'antigravity-cli')
  await mkdir(appDir, { recursive: true })
  const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const childId = '11111111-1111-4111-8111-111111111111'
  const nestedId = '33333333-3333-4333-8333-333333333333'
  const place = { home, uid: process.getuid!(), args: ['acp'], redact: (text: string) => text }

  expect(extractAntigravityConversationId(JSON.stringify({ conversationId: childId }))).toBe(childId)
  expect(extractAntigravityConversationId(`Subagent started: conversationId=${childId}`)).toBe(childId)
  expect(extractAntigravityConversationId('../not-a-uuid')).toBeUndefined()

  const writeTranscript = async (id: string, entries: unknown[]) => {
    const dir = join(appDir, 'brain', id, '.system_generated', 'logs')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'transcript.jsonl'), `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`)
  }

  await writeTranscript(parentId, [
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: {
            Role: JSON.stringify('Output 123 Worker'),
            TypeName: JSON.stringify('research'),
            Prompt: JSON.stringify('Say 123'),
          },
        },
      ],
    },
    {
      type: 'GENERIC',
      step_index: 2,
      status: 'DONE',
      content: `Created At: 2026-12-01T10:00:00Z\nCompleted At: 2026-12-01T10:00:01Z\n{"conversationId":"${childId}"}`,
    },
  ])
  expect(await readAntigravityParentSubagents(place, parentId)).toEqual([
    { conversationId: childId, role: 'Output 123 Worker', typeName: 'research', prompt: 'Say 123' },
  ])

  const leakedKey = `lmg1.${'a'.repeat(43)}`
  await writeTranscript(nestedId, [
    { type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: 'nested ok', thinking: 'nested secret thought' },
  ])
  await writeTranscript(childId, [
    { type: 'USER_INPUT', step_index: 0, content: '<USER_REQUEST>Initial brief</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      created_at: '2026-12-01T10:00:01.000Z',
      status: 'DONE',
      tool_calls: [
        { name: 'update_steps', args: {} },
        {
          name: 'edit_file',
          args: {
            Path: JSON.stringify('/repo/a.ts'),
            Target: JSON.stringify('old\n'),
            Replacement: JSON.stringify('new\n'),
          },
        },
        {
          name: 'invoke_subagent',
          args: {
            Role: JSON.stringify('Nested Helper'),
            TypeName: JSON.stringify('research'),
            Prompt: JSON.stringify('Check nested'),
          },
        },
      ],
    },
    { type: 'GENERIC', step_index: 2, status: 'DONE', content: 'OK' },
    { type: 'GENERIC', step_index: 3, status: 'DONE', content: `Authorization: Bearer ${leakedKey}` },
    { type: 'GENERIC', step_index: 4, status: 'DONE', content: `{"conversationId":"${nestedId}"}` },
    { type: 'USER_INPUT', step_index: 5, content: '<USER_REQUEST>Follow-up instruction</USER_REQUEST>' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 6,
      created_at: '2026-12-01T10:00:05.000Z',
      status: 'DONE',
      thinking: 'PRIVATE_SUBAGENT_REASONING',
      content: `Final summary (${leakedKey})`,
      model: 'GEMINI_4_CARBON',
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 30,
    },
  ])

  const parsed = await readAntigravitySubagent(place, childId)
  expect(parsed).toBeDefined()
  expect(parsed!.status).toBe('done')
  expect(parsed!.model).toBe('GEMINI_4_CARBON')
  expect(parsed!.stats.usage).toMatchObject({ inputTokens: 130, outputTokens: 20, cacheReadTokens: 30 })
  // update_steps is filtered, edit_file reconstructs its diff, nested subagent resolves recursively, follow-up user input is preserved.
  expect(parsed!.steps.map(step => [step.role, Boolean(step.subagent), step.toolName])).toEqual([
    ['tool', false, 'edit_file'],
    ['tool', true, 'subagent'],
    ['user', false, undefined],
    ['assistant', false, undefined],
  ])
  expect(parsed!.steps[0]!.tool?.diffs).toEqual([{ path: '/repo/a.ts', oldText: 'old\n', newText: 'new\n', previous: 'text' }])
  expect(parsed!.steps[1]!.subagent).toMatchObject({ title: 'Nested Helper', result: 'nested ok', status: 'done' })
  // Zero reasoning leakage and full secret masking.
  expect(JSON.stringify(parsed)).not.toContain('PRIVATE_SUBAGENT_REASONING')
  expect(JSON.stringify(parsed)).not.toContain('nested secret thought')
  expect(JSON.stringify(parsed)).not.toContain(leakedKey)

  // Unchanged leaf files reuse their parsed steps. A parent's own timestamp cannot stand in for its children.
  const poll = { ...place, leaves: new Map() }
  const initial = await readAntigravitySubagent(poll, nestedId)
  expect(await readAntigravitySubagent(poll, nestedId)).toBe(initial)
  await readAntigravitySubagent(poll, childId)
  await writeTranscript(
    nestedId,
    Array.from({ length: 240 }, (_, step_index) => ({
      type: 'PLANNER_RESPONSE',
      step_index,
      status: 'DONE',
      content: 'reply ' + step_index,
    })),
  )
  const updated = await readAntigravitySubagent(poll, childId)
  expect(updated!.steps[1]!.subagent?.steps).toHaveLength(240)
  expect(updated!.steps[1]!.subagent?.result).toBe('reply 239')
  // Never infer the status from the prefix when the newest entries cannot be read.
  await writeTranscript(nestedId, Array(20_001).fill({ type: 'PLANNER_RESPONSE', status: 'DONE' }))
  expect(await readAntigravitySubagent(poll, nestedId)).toBeUndefined()

  // Symlinked transcript directory or file is strictly rejected.
  const linkId = '44444444-4444-4444-8444-444444444444'
  await symlink(join(appDir, 'brain', childId), join(appDir, 'brain', linkId))
  expect(await readAntigravitySubagent(place, linkId)).toBeUndefined()
  expect(await readAntigravitySubagent(place, 'not-a-uuid')).toBeUndefined()
})

it('keeps parallel Antigravity subagents in the same turn across a long wait and enriches their steps from cliStore', async () => {
  const now = Date.now
  let elapsed = 0
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + elapsed)
  cleanups.push(() => void clock.mockRestore())
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-live-subagents-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDataRoot = join(cliHome, '.gemini', 'antigravity-cli')
  const parentUuid = '99999999-9999-4999-8999-999999999999'
  const child1 = '11111111-1111-4111-8111-111111111111'
  const child2 = '22222222-2222-4222-8222-222222222222'
  const parentLogs = join(appDataRoot, 'brain', parentUuid, '.system_generated', 'logs')
  await mkdir(parentLogs, { recursive: true })
  await writeFile(
    join(parentLogs, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: {
              Role: '"Output 123 Worker"',
              TypeName: '"research"',
              Prompt: '"Do not call any tools. Reply immediately with only: 123"',
            },
          },
          {
            name: 'invoke_subagent',
            args: {
              Role: '"Output 456 Worker"',
              TypeName: '"research"',
              Prompt: '"Do not call any tools. Reply immediately with only: 456"',
            },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', step_index: 2, status: 'DONE', content: `{"conversationId":"${child1}"}` }),
      JSON.stringify({ type: 'GENERIC', step_index: 3, status: 'DONE', content: `{"conversationId":"${child2}"}` }),
    ].join('\n') + '\n',
  )

  const wakeGate = join(cliHome, 'release-wakeup')
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_CLI_HOME: cliHome, FAKE_AGY_SESSION_ID: parentUuid, FAKE_AGY_WAKE_GATE: wakeGate },
    pluginOptions: {
      subagentPollMs: 30,
      subagentWakeupIdleMs: 60,
      cliStore: { home: cliHome },
    },
  })
  const { sessionId } = await bridge.createTask({ prompt: 'subagent-flow', requestId: 'sub-req-1' })

  // While waiting for reactive wakeup, the turn stays running with awaitingSubagents = 2 and zero duplicate wrench rows.
  const waiting = await waitForDetail(bridge, sessionId, detail => (detail.summary.live?.awaitingSubagents ?? 0) === 2)
  expect(waiting.summary.status).toBe('running')
  const waitingSubagents = waiting.messages.filter(m => m.subagent)
  expect(waitingSubagents).toHaveLength(2)
  expect(waiting.messages.filter(m => m.role === 'tool' && !m.subagent)).toHaveLength(0)
  expect(waitingSubagents.map(m => [m.subagent!.title, m.subagent!.workspaceMode, m.subagent!.status])).toEqual([
    ['Output 123 Worker', 'branch', 'running'],
    ['Output 456 Worker', undefined, 'running'],
  ])

  // Advance past the old 15-minute cutoff without changing the child process or polling timers.
  elapsed = 24 * 60 * 60_000
  await writeFile(wakeGate, '1')
  const settledDetail = await waitForDetail(bridge, sessionId, detail => !detail.summary.live)
  expect(settledDetail.summary.status).toBe('idle')
  expect(settledDetail.summary.runId).toBe(waiting.summary.runId)
  expect(settledDetail.summary.live).toBeUndefined()
  expect(settledDetail.messages.filter(m => m.role === 'assistant').map(m => m.text)).toEqual([
    'Working.',
    '已并行启动两个子 Agent，正在等待它们返回结果。',
    '两个子 Agent 已全部返回：123 与 456。',
  ])
  expect(
    settledDetail.messages
      .filter(m => m.subagent)
      .map(m => [m.subagent!.status, m.subagent!.result, m.subagent!.observability, m.subagent!.stats?.toolCount]),
  ).toEqual([
    ['done', '123', 'streamed', 1],
    ['done', '456', 'streamed', 1],
  ])

  // The child still has its old DONE on disk until the CLI flushes the follow-up.
  await bridge.prompt(sessionId, 'follow-up-child', 'sub-req-2')
  const followUp = await waitForDetail(bridge, sessionId, item => item.summary.live?.awaitingSubagents === 1)
  const child = followUp.messages.find(message => message.subagent)?.subagent
  expect(child?.status).toBe('running')
  expect(child?.result).toBeUndefined()
  const log = join(appDataRoot, 'brain', child1, '.system_generated', 'logs', 'transcript.jsonl')
  await writeFile(
    log,
    [
      { type: 'USER_INPUT', step_index: 4, content: 'Another check' },
      { type: 'PLANNER_RESPONSE', step_index: 5, status: 'DONE', content: 'New answer' },
    ]
      .map(entry => JSON.stringify(entry))
      .join('\n') + '\n',
    { flag: 'a' },
  )
  const updated = await waitForDetail(bridge, sessionId, item => item.summary.status === 'idle')
  const latest = updated.messages.find(message => message.subagent)?.subagent
  expect(latest?.result).toBe('New answer')
  expect(latest?.steps.filter(step => step.role === 'user').map(step => step.text)).toEqual(['Another check'])
})

it('receives a wakeup in the same read as end_turn and settles all 65 children', async () => {
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_CHILDREN: '65' },
    pluginOptions: { subagentWakeupIdleMs: 60 },
  })
  const { sessionId } = await bridge.createTask({ prompt: 'subagent-flow inline-wake', requestId: 'sub-inline' })
  const detail = await waitForDetail(bridge, sessionId, item => item.summary.status === 'idle')
  expect(detail.messages.filter(m => m.subagent).map(m => m.subagent!.status)).toEqual(Array(65).fill('done'))
  expect(detail.messages.filter(m => m.role === 'assistant').at(-1)?.text).toBe('All finished.')
})

it('reports process exit while waiting for a wakeup and leaves unconfirmed child results unknown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-exit-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const gate = join(root, 'exit')
  const { bridge } = await openFakeAntigravity({ env: { FAKE_AGY_WAKE_GATE: gate } })
  const { sessionId } = await bridge.createTask({ prompt: 'subagent-flow exit-before-wake', requestId: 'sub-exit' })
  await waitForDetail(bridge, sessionId, item => item.summary.live?.awaitingSubagents === 2)
  await writeFile(gate, '1')
  const detail = await waitForDetail(bridge, sessionId, item => item.summary.status === 'failed')
  expect(detail.summary.runEnd?.reason).toBe('process-exited')
  expect(detail.messages.filter(m => m.subagent).map(m => m.subagent!.status)).toEqual(['unknown', 'unknown'])
})

it('cancels a turn that never wakes up and leaves unconfirmed child results unknown', async () => {
  const { bridge: cancelBridge } = await openFakeAntigravity({
    pluginOptions: { subagentPollMs: 30, subagentWakeupIdleMs: 60 },
  })
  const { sessionId: cancelledSession } = await cancelBridge.createTask({
    prompt: 'subagent-flow never-wake',
    requestId: 'sub-req-cancel',
  })
  await waitForDetail(cancelBridge, cancelledSession, detail => (detail.summary.live?.awaitingSubagents ?? 0) === 2)
  await cancelBridge.cancel(cancelledSession)
  const afterCancel = await waitForDetail(cancelBridge, cancelledSession, detail => detail.summary.status === 'cancelled')
  expect(afterCancel.messages.filter(m => m.subagent).map(m => m.subagent!.status)).toEqual(['unknown', 'unknown'])
  expect(afterCancel.messages.filter(m => m.role === 'tool' && !m.subagent)).toHaveLength(0)
})

it('normalizes delegation calls across Claude, OpenCode, Goose and Antigravity and persists enriched subagent fields', async () => {
  expect(
    readAntigravitySubagentCall({
      toolCallId: 'c1',
      title: 'Run invoke_subagent',
      rawInput: { TypeName: 'research', Role: 'Auditor', Prompt: 'Inspect auth', Workspace: 'share', Model: 'pro' },
      rawOutput: { conversationId: '11111111-1111-4111-8111-111111111111' },
    }),
  ).toEqual({
    kind: 'spawn',
    title: 'Auditor',
    role: 'research',
    prompt: 'Inspect auth',
    model: 'pro',
    workspaceMode: 'share',
    async: true,
    status: 'running',
    childSessionId: '11111111-1111-4111-8111-111111111111',
  })
  expect(
    readAntigravitySubagentCall({
      toolCallId: 'c2',
      title: 'Run send_message',
      rawInput: { Recipient: '11111111-1111-4111-8111-111111111111', Message: 'Check edge cases too' },
    }),
  ).toEqual({
    kind: 'message',
    targetId: '11111111-1111-4111-8111-111111111111',
    prompt: 'Check edge cases too',
    failed: false,
    settled: false,
  })
  expect(
    readAntigravitySubagentCall({
      toolCallId: 'c3',
      title: 'Run manage_subagents',
      status: 'completed',
      rawInput: { Action: 'kill', ConversationIds: ['11111111-1111-4111-8111-111111111111'] },
    }),
  ).toEqual({
    kind: 'manage',
    action: 'kill',
    targetIds: ['11111111-1111-4111-8111-111111111111'],
    settled: true,
  })

  expect(
    readClaudeSubagentCall(
      {
        toolCallId: 'cl-1',
        name: 'Agent',
        status: 'completed',
        rawInput: {
          description: 'Verify routes',
          subagent_type: 'Explore',
          prompt: 'Check apps/host',
          isolation: 'worktree',
        },
        content: [{ type: 'content', content: { type: 'text', text: 'All routes verified.' } }],
      },
      { sessionUpdate: 'tool_call_update' },
    ),
  ).toMatchObject({
    kind: 'spawn',
    title: 'Explore',
    role: 'Explore',
    description: 'Verify routes',
    prompt: 'Check apps/host',
    workspaceMode: 'worktree',
    status: 'done',
    result: 'All routes verified.',
  })

  expect(
    readOpenCodeSubagentCall({
      toolCallId: 'oc-1',
      name: 'task',
      rawInput: { description: 'Run unit suite', subagent_type: 'general', prompt: 'Execute tests' },
    }),
  ).toMatchObject({ kind: 'spawn', title: 'Run unit suite', role: 'general', prompt: 'Execute tests' })

  expect(
    readGooseSubagentCall({
      toolCallId: 'gs-1',
      name: 'delegate',
      rawInput: { instructions: 'Audit migrations', summary: 'DB check', agent: 'planner', async: true },
    }),
  ).toMatchObject({ kind: 'spawn', role: 'planner', prompt: 'Audit migrations', async: true })

  expect(
    readStandardSubagentCall({
      toolCallId: 'st-1',
      name: 'spawn_agent',
      rawInput: { task: 'Check lint', role: 'linter' },
    }),
  ).toMatchObject({ kind: 'spawn', title: 'linter', prompt: 'Check lint' })

  // Non-delegation tools are untouched.
  expect(
    readClaudeSubagentCall({ toolCallId: 'b1', name: 'Bash', rawInput: { command: 'ls' } }, { sessionUpdate: 'tool_call' }),
  ).toBeUndefined()

  // Persistence round-trip through AcpStore.
  const storeDir = await mkdtemp(join(tmpdir(), 'latch-acp-store-subagent-'))
  cleanups.push(() => rm(storeDir, { recursive: true, force: true }))
  const store = createAcpStore(storeDir)
  const state = await store.load()
  expect(state).toEqual(emptyAcpState())
  const subagentMsg = {
    id: 'subagent:1',
    role: 'tool' as const,
    state: 'completed' as const,
    text: 'Subagent',
    subagent: {
      title: 'Output 123 Worker',
      role: 'research',
      model: 'Gemini 4 Carbon',
      workspaceMode: 'branch' as const,
      observability: 'streamed' as const,
      async: true as const,
      prompt: 'Reply 123',
      result: '123',
      status: 'done' as const,
      stats: { toolCount: 2, usage: { inputTokens: 100, outputTokens: 10 }, startedAt: '2026-12-01T00:00:00.000Z' },
      steps: [],
    },
  }
  state.tasks['t1'] = {
    summary: { id: 't1', title: 'Subagent persistence', status: 'idle', updatedAt: '2026-12-01T00:00:00.000Z' },
    messages: [subagentMsg],
    revision: 1,
    acp: { turnSeq: 1, cwd: storeDir },
  }
  await store.write(state, { sessions: 'all', header: true })
  await store.close()
  const reloadedStore = createAcpStore(storeDir)
  const reloaded = await reloadedStore.load()
  await reloadedStore.close()
  expect(reloaded.tasks['t1']?.messages[0]?.subagent).toEqual(subagentMsg.subagent)
})

it('keeps a multi-step reactive Antigravity wakeup turn running across silent model pauses until the parent transcript and usage settle', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-multistep-wake-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDataRoot = join(cliHome, '.gemini', 'antigravity-cli')
  const parentUuid = '88888888-8888-4888-8888-888888888888'
  const child1 = '11111111-1111-4111-8111-111111111111'
  const child2 = '22222222-2222-4222-8222-222222222222'
  const parentLogs = join(appDataRoot, 'brain', parentUuid, '.system_generated', 'logs')
  await mkdir(parentLogs, { recursive: true })
  await writeFile(
    join(parentLogs, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: '"Output 123 Worker"', TypeName: '"research"', Prompt: '"123"' } },
          { name: 'invoke_subagent', args: { Role: '"Output 456 Worker"', TypeName: '"research"', Prompt: '"456"' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', step_index: 2, status: 'DONE', content: `{"conversationId":"${child1}"}` }),
      JSON.stringify({ type: 'GENERIC', step_index: 3, status: 'DONE', content: `{"conversationId":"${child2}"}` }),
    ].join('\n') + '\n',
  )

  const place = { home: cliHome, uid: process.getuid!(), args: [], redact: (s: string) => s }
  expect(await readAntigravityParentTurnState(place, parentUuid)).toEqual({ entryCount: 3, midTurn: true })

  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_CLI_HOME: cliHome, FAKE_AGY_SESSION_ID: parentUuid, FAKE_AGY_WAKEUP_MS: '40' },
    pluginOptions: {
      subagentPollMs: 25,
      subagentWakeupIdleMs: 60,
      cliStore: { home: cliHome },
    },
  })
  const { sessionId } = await bridge.createTask({ prompt: 'subagent-flow multi-step-wake', requestId: 'sub-multistep-1' })

  // Once wake-read-1 completes, the parent pauses 220ms (> 3x subagentWakeupIdleMs) before its final model response.
  // Because wake-read-1 was a tool step and parent transcript.jsonl is mid-turn (`GENERIC`), it must stay `running`!
  const midWake = await waitForDetail(bridge, sessionId, detail =>
    detail.messages.some(m => m.role === 'tool' && !m.subagent && m.state === 'completed'),
  )
  await new Promise(resolve => setTimeout(resolve, 110))
  const stillRunning = await bridge.detail(sessionId)
  expect(stillRunning.summary.status).toBe('running')
  expect(stillRunning.summary.runId).toBe(midWake.summary.runId)

  const settled = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(await readAntigravityParentTurnState(place, parentUuid)).toEqual({ entryCount: 7, midTurn: false })
  expect(settled.messages.filter(m => m.role === 'assistant').at(-1)?.text).toBe('两个子 Agent 已全部返回并完成核对：123 与 456。')
})

it('holds reactive turns across background run_workflow / run_command, ignores mid-turn usage_update, and settles daemon commands immediately', async () => {
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_WAKEUP_MS: '60' },
    pluginOptions: {
      subagentPollMs: 25,
      subagentWakeupIdleMs: 60,
    },
  })

  // 1. Daemon run_command settles right on end_turn without waiting for a wakeup.
  const daemon = await bridge.createTask({ prompt: 'daemon-command-flow', requestId: 'bg-daemon-1' })
  const daemonSettled = await waitForDetail(bridge, daemon.sessionId, detail => detail.summary.status === 'idle')
  expect(daemonSettled.summary.runOutcome).toBe('completed')

  // 2. Background run_workflow keeps running across end_turn AND ignores mid-turn usage_update after thought until final text settles.
  const workflow = await bridge.createTask({ prompt: 'bg-workflow-flow', requestId: 'bg-wf-1' })
  const wfMid = await waitForDetail(bridge, workflow.sessionId, detail =>
    detail.messages.some(m => m.role === 'tool' && m.state === 'completed'),
  )
  expect(wfMid.summary.status).toBe('running')
  const wfSettled = await waitForDetail(bridge, workflow.sessionId, detail => detail.summary.status === 'idle')
  expect(wfSettled.summary.runOutcome).toBe('completed')
  expect(wfSettled.messages.filter(m => m.role === 'assistant').at(-1)?.text).toBe('后台任务已完成并汇总结果。')

  // 3. Non-daemon backgrounded run_command also stays running until its wakeup reply settles.
  const bgCmd = await bridge.createTask({ prompt: 'bg-command-flow', requestId: 'bg-cmd-1' })
  const bgCmdMid = await waitForDetail(bridge, bgCmd.sessionId, detail =>
    detail.messages.some(m => m.role === 'tool' && m.state === 'completed'),
  )
  expect(bgCmdMid.summary.status).toBe('running')
  const bgCmdSettled = await waitForDetail(bridge, bgCmd.sessionId, detail => detail.summary.status === 'idle')
  expect(bgCmdSettled.summary.runOutcome).toBe('completed')
  expect(bgCmdSettled.messages.filter(m => m.role === 'assistant').at(-1)?.text).toBe('后台任务已完成并汇总结果。')
})

it('re-enters a live running turn when an idle Antigravity session receives an unsolicited reactive wakeup and supports cancellation', async () => {
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_WAKEUP_MS: '120' },
    pluginOptions: {
      subagentPollMs: 25,
      subagentWakeupIdleMs: 60,
    },
  })

  // 1. Initial turn finishes idle, then an unsolicited wakeup tool_call arrives -> re-enters running with a new runId and settles cleanly.
  const { sessionId } = await bridge.createTask({ prompt: 'late-unsolicited-wake', requestId: 'late-wake-1' })
  const firstIdle = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  const firstRunId = firstIdle.summary.runId
  const firstTurnEndedAt = firstIdle.messages.find(m => m.role === 'user')?.turn?.endedAt

  const resumed = await waitForDetail(
    bridge,
    sessionId,
    detail => detail.summary.status === 'running' && detail.summary.runId !== firstRunId,
  )
  expect(resumed.summary.runId).toBeTruthy()
  expect(resumed.summary.runId).not.toBe(firstRunId)

  const secondIdle = await waitForDetail(
    bridge,
    sessionId,
    detail => detail.summary.status === 'idle' && detail.summary.runId === resumed.summary.runId,
  )
  expect(secondIdle.summary.runOutcome).toBe('completed')
  expect(secondIdle.messages.filter(m => m.role === 'assistant').at(-1)?.text).toBe('延迟唤醒的任务已执行完成。')
  // Original user turn metrics remain untouched by the reactive continuation.
  expect(secondIdle.messages.find(m => m.role === 'user')?.turn?.endedAt).toBe(firstTurnEndedAt)

  // 2. An unsolicited wakeup that hangs on a running tool can be cancelled cleanly by the user.
  const hung = await bridge.createTask({ prompt: 'late-unsolicited-wake hang-late-wake', requestId: 'late-wake-cancel-1' })
  const hungIdle = await waitForDetail(bridge, hung.sessionId, detail => detail.summary.status === 'idle')
  const hungWake = await waitForDetail(
    bridge,
    hung.sessionId,
    detail => detail.summary.status === 'running' && detail.summary.runId !== hungIdle.summary.runId,
  )
  await expect(bridge.cancel(hung.sessionId, { runId: hungWake.summary.runId })).resolves.toBe(true)
  const cancelled = await waitForDetail(bridge, hung.sessionId, detail => detail.summary.status === 'cancelled')
  expect(cancelled.summary.runOutcome).toBe('cancelled')
})
