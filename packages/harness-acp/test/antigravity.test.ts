import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { simulatorInputDetail, simulatorInputTool, type AttachmentRef, type DriverTaskDetail } from '@latch-code/protocol'
import type { Bridge, HarnessDriver, HarnessHostOptions, HarnessPlugin } from '@latch-code/sdk'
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
  readAntigravityParentSize,
  readAntigravityParentSubagents,
  readAntigravityParentTurnProgress,
  readAntigravityParentTurnState,
  readAntigravitySubagent,
} from '../src/antigravity-store.ts'
import { agentEnvironment } from '../src/environment.ts'
import {
  antigravityAdcProfile,
  antigravityFixedPermissions,
  antigravityProfile,
  antigravitySavedRules,
  antigravitySshProfile,
} from '../src/profiles/antigravity.ts'
import { readAntigravityMcpList, readAntigravityPluginList } from '../src/profiles/antigravity-extensions.ts'
import {
  isAntigravityBackgroundToolCall,
  readAntigravitySubagentCall,
  readClaudeSubagentCall,
  readGooseSubagentCall,
  readOpenCodeSubagentCall,
  readStandardSubagentCall,
} from '../src/profiles/subagent-calls.ts'
import { createAcpStore, emptyAcpState } from '../src/store.ts'
import { replayTranscript } from './helpers/replay.ts'
import { commitAll } from './helpers/stored.ts'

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
let model = 'gemini-4-argon'
let thought = 'medium'
let seq = 0
const knownSessions = new Set()
let active = null
let pendingCancelRace = null
let openPermId = null
let nextServerId = 100
const pendingServer = new Map()
const logPath = process.env.FAKE_AGY_LOG
const modelsFile = process.env.FAKE_AGY_MODELS_FILE
const sessionsFile = process.env.FAKE_AGY_SESSIONS_FILE

const hasKnownSession = sid => {
  if (!sessionsFile) return true
  if (!fs.existsSync(sessionsFile)) return false
  return fs.readFileSync(sessionsFile, 'utf8').split('\\n').filter(Boolean).includes(sid)
}
const addKnownSession = sid => {
  knownSessions.add(sid)
  if (sessionsFile) fs.appendFileSync(sessionsFile, sid + '\\n')
}

const record = entry => {
  if (logPath) fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n')
}

const modelDefs = {
  argon: { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  carbon: { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  neon: { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
}

const readOfferedModels = () => {
  if (!modelsFile || !fs.existsSync(modelsFile)) return null
  const raw = fs.readFileSync(modelsFile, 'utf8').trim()
  if (!raw || raw === 'none') return []
  return raw.split(',').map(k => modelDefs[k.trim()] || { value: k.trim(), name: k.trim() })
}

const configOptions = () => {
  const offered = readOfferedModels()
  const base = [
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
  if (!offered || offered.length === 0) return base
  if (!offered.some(item => item.value === model)) model = offered[0].value
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: offered,
    },
    {
      id: 'thought_level',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: thought,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    ...base,
  ]
}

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
        agentInfo: { name: 'antigravity', version: process.env.FAKE_AGY_VERSION || '1.5.17' },
        agentCapabilities: {
          promptCapabilities: { image: true, embeddedContext: true },
          sessionCapabilities: { resume: {}, list: {} },
        },
      },
    })
    return
  }
  if (msg.method === 'session/resume') {
    if (!hasKnownSession(msg.params.sessionId)) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found' } })
      return
    }
    model = 'gemini-4-argon'
    thought = 'medium'
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } })
    return
  }
  if (msg.method === 'session/new') {
    const newSid = process.env.FAKE_AGY_SESSION_ID || (sessionsFile ? 'agy-ses-' + process.pid + '-' + ++seq : 'agy-ses-1')
    addKnownSession(newSid)
    model = 'gemini-4-argon'
    thought = 'medium'
    const delayMs = Number(process.env.FAKE_AGY_SESSION_NEW_MS || '0')
    const respond = () => {
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: newSid, configOptions: configOptions() } })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: newSid,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'goal', description: 'Run until the specified goal is completely finished.' },
              { name: 'compact', description: 'Compact context' },
              { name: 'schedule', description: 'Run an instruction on a recurring schedule or as a one-time timer.' },
              { name: 'browser', description: 'Invoke a browser agent for web tasks.' },
              { name: 'plan', description: 'Plan carefully before executing a task.' },
              { name: 'grill-me', description: 'Interview me to align on a plan.' },
              { name: 'teamwork', description: 'Invoke a team of agents to autonomously tackle large projects.' },
              { name: 'learn', description: 'Reflect on recent successes or corrections to capture reusable skills or rules.' },
              { name: 'boost', description: 'Deep multi-agent orchestration' },
              { name: 'swarm', description: 'Run a parallel swarm on a shared message board.' },
              { name: 'usage', description: 'Show session token usage and account quota' },
            ],
          },
        },
      })
    }
    if (delayMs > 0) setTimeout(respond, delayMs)
    else respond()
    return
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'model') {
      const offered = readOfferedModels()
      if (offered && offered.some(item => item.value === msg.params.value)) model = msg.params.value
    } else if (msg.params.configId === 'thought_level') {
      thought = msg.params.value
    } else {
      mode = msg.params.value
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: mode } },
      })
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: configOptions() } })
    return
  }
  if (msg.method === 'session/cancel') {
    if (pendingCancelRace) {
      const race = pendingCancelRace
      pendingCancelRace = null
      active = null
      send({ jsonrpc: '2.0', id: race.prev.id, result: { stopReason: 'cancelled' } })
      send({ jsonrpc: '2.0', id: race.next.id, result: { stopReason: 'cancelled' } })
      return
    }
    finishActive('cancelled', { inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 1, thoughtTokens: 0 })
    return
  }
  if (msg.method === 'session/prompt') {
    const blocks = msg.params.prompt || []
    const text = blocks.map(b => b.text || (b.type === 'image' ? '[image]' : '')).join(' ')
    if (active) {
      if (text.includes('cancel-race')) {
        pendingCancelRace = { prev: active, next: { id: msg.id, step: active.step + 1 } }
        return
      }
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
    if (text.trim() === '/compact' || text.includes('silent-compact')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Summarizing context...' } },
        },
      })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used: 12000, size: 1048576 } },
      })
      finishActive('end_turn', { inputTokens: 2000, cachedReadTokens: 10000, cachedWriteTokens: 0, outputTokens: 450, thoughtTokens: 20 })
      return
    }
    if (text.trim() === '/usage') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'usage_update', used: 500, size: 1048576 } },
      })
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '### Session\\n- Context: 500 / 1048576 tokens' } },
        },
      })
      finishActive('end_turn')
      return
    }
    if (text.includes('standing-schedule-flow')) {
      const sid = msg.params.sessionId
      const cronGate = process.env.FAKE_AGY_CRON_FIRE_GATE
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'sched-cron-1',
        name: 'schedule',
        title: 'Run schedule',
        kind: 'other',
        status: 'in_progress',
        rawInput: { CronExpression: '*/15 * * * *', IsDaemon: true, Prompt: 'Check build status' },
      })
      sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'sched-cron-1',
        name: 'schedule',
        title: 'Run schedule',
        kind: 'other',
        status: 'completed',
        rawInput: { CronExpression: '*/15 * * * *', IsDaemon: true, Prompt: 'Check build status' },
        content: [{ type: 'content', content: { type: 'text', text: 'Scheduled recurring task id: ' + sid + '/cron-1' } }],
      })
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recurring schedule active.' } })
      finishActive('end_turn', { inputTokens: 120, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 20, thoughtTokens: 0 })
      if (cronGate) {
        const timer = setInterval(() => {
          if (!fs.existsSync(cronGate)) return
          clearInterval(timer)
          sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CRON_TRIGGER_OK' } })
          sendUpdate({ sessionUpdate: 'usage_update', used: 900, size: 1048576 })
        }, 15)
        timer.unref()
      }
      return
    }
    if (text.includes('kill-standing-schedule')) {
      const sid = msg.params.sessionId
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'kill-cron-1',
        name: 'manage_task',
        title: 'Run manage_task',
        kind: 'other',
        status: 'completed',
        rawInput: { Action: 'kill', TaskId: sid + '/cron-1' },
      })
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Schedule cancelled.' } })
      finishActive('end_turn', { inputTokens: 80, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0 })
      return
    }
    if (text.includes('teamwork-nested-reply-flow')) {
      const sid = msg.params.sessionId
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      const homeDir = process.env.FAKE_AGY_CLI_HOME
      const askGate = process.env.FAKE_AGY_TEAMWORK_ASK_GATE
      const finishGate = process.env.FAKE_AGY_TEAMWORK_FINISH_GATE
      const teamId = 'cccccccc-1111-4111-8111-cccccccccccc'
      const interviewerId = 'dddddddd-2222-4222-8222-dddddddddddd'
      const teamDir = homeDir + '/.gemini/antigravity-cli/brain/' + teamId + '/.system_generated/logs'
      const interviewerDir = homeDir + '/.gemini/antigravity-cli/brain/' + interviewerId + '/.system_generated/logs'
      fs.mkdirSync(teamDir, { recursive: true })
      fs.mkdirSync(interviewerDir, { recursive: true })
      fs.writeFileSync(
        interviewerDir + '/transcript.jsonl',
        [
          JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 0, created_at: '2026-12-31T01:53:56Z', content: 'Prepare interview' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            created_at: '2026-12-31T01:55:04Z',
            status: 'DONE',
            content: 'Sent initial interview questions to the relay agent; awaiting reply.',
          }),
        ].join('\\n') + '\\n',
      )
      fs.writeFileSync(
        teamDir + '/transcript.jsonl',
        [
          JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 0, created_at: '2026-12-31T01:53:09Z', content: 'Coordinate teamwork' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            created_at: '2026-12-31T01:53:40Z',
            status: 'DONE',
            tool_calls: [
              {
                name: 'invoke_subagent',
                args: { Role: '"Task Interviewer"', TypeName: '"teamwork_interviewer"', Prompt: '"Interview user"' },
              },
            ],
          }),
          JSON.stringify({ type: 'GENERIC', step_index: 2, status: 'DONE', content: '{"conversationId":"' + interviewerId + '"}' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 3,
            created_at: '2026-12-31T01:55:19Z',
            status: 'DONE',
            content: 'Waiting for caller response.',
          }),
        ].join('\\n') + '\\n',
      )
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'tw-spawn-1',
        name: 'invoke_subagent',
        title: 'Run invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { TypeName: 'teamwork', Role: 'Teamwork Coordinator', Prompt: 'Read note.txt with team' },
        content: [{ type: 'content', content: { type: 'text', text: '{"conversationId":"' + teamId + '"}' } }],
      })
      let asked = false
      let answered = false
      const timer = setInterval(() => {
        if (askGate && !asked && fs.existsSync(askGate)) {
          asked = true
          const reqId = ++nextServerId
          pendingServer.set(reqId, res => {
            answered = true
            const summary = JSON.stringify(res?.result?.content ?? {})
            // Parent sends answers directly to depth=2 Task Interviewer UUID BEFORE interviewer flushes disk!
            sendUpdate({
              sessionUpdate: 'tool_call',
              toolCallId: 'tw-relay-1',
              name: 'send_message',
              title: 'Run send_message',
              kind: 'other',
              status: 'completed',
              rawInput: { Recipient: interviewerId, Message: 'Interview answers: ' + summary },
            })
          })
          send({
            jsonrpc: '2.0',
            id: reqId,
            method: 'elicitation/create',
            params: {
              sessionId: sid,
              toolCallId: 'tw-ask-1',
              mode: 'form',
              message: 'The agent has a question.',
              requestedSchema: {
                type: 'object',
                properties: {
                  q1: {
                    type: 'string',
                    title: 'How would you like to proceed?',
                    oneOf: [
                      { const: '1', title: 'Skip interview' },
                      { const: '2', title: '(Recommended) Answer questions' },
                    ],
                  },
                  q1_other: { type: 'string', title: 'Other' },
                  q2: {
                    type: 'array',
                    title: 'Restrictions?',
                    items: {
                      type: 'string',
                      anyOf: [
                        { const: 'a', title: 'No extra workers' },
                        { const: 'b', title: 'Read-only workspace' },
                      ],
                    },
                  },
                  q2_other: { type: 'string', title: 'Other' },
                },
              },
            },
          })
        }
        if (answered && finishGate && fs.existsSync(finishGate)) {
          clearInterval(timer)
          fs.appendFileSync(
            interviewerDir + '/transcript.jsonl',
            [
              JSON.stringify({
                type: 'SYSTEM_MESSAGE',
                step_index: 2,
                created_at: '2026-12-31T01:55:26Z',
                content:
                  '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-31T01:55:25Z sender='
                  + sid
                  + ' priority=MESSAGE_PRIORITY_HIGH content=Interview answers received</SYSTEM_MESSAGE>',
              }),
              JSON.stringify({
                type: 'PLANNER_RESPONSE',
                step_index: 3,
                created_at: '2026-12-31T01:55:30Z',
                status: 'DONE',
                content: 'Approved prompt dispatched to Teamwork Coordinator.',
              }),
            ].join('\\n') + '\\n',
          )
          fs.appendFileSync(
            teamDir + '/transcript.jsonl',
            [
              JSON.stringify({
                type: 'SYSTEM_MESSAGE',
                step_index: 4,
                created_at: '2026-12-31T01:55:31Z',
                content:
                  '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-31T01:55:30Z sender='
                  + interviewerId
                  + ' priority=MESSAGE_PRIORITY_HIGH content=Approved task prompt</SYSTEM_MESSAGE>',
              }),
              JSON.stringify({
                type: 'PLANNER_RESPONSE',
                step_index: 5,
                created_at: '2026-12-31T01:55:35Z',
                status: 'DONE',
                content: 'Teamwork execution complete: emerald.',
              }),
            ].join('\\n') + '\\n',
          )
          sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TEAMWORK_OK emerald' } })
          finishActive('end_turn', { inputTokens: 600, cachedReadTokens: 200, cachedWriteTokens: 0, outputTokens: 80, thoughtTokens: 10 })
        }
      }, 15)
      timer.unref()
      return
    }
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
    if (text.includes('in-prompt-subagent-flow')) {
      const sid = msg.params.sessionId
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      const child1 = process.env.FAKE_AGY_CHILD1 || '11111111-1111-4111-8111-111111111111'
      const child2 = process.env.FAKE_AGY_CHILD2 || '22222222-2222-4222-8222-222222222222'
      const singleChild = text.includes('single-child')
      const homeDir = process.env.FAKE_AGY_CLI_HOME
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'sub-ip-1',
        title: 'Run invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { TypeName: 'research', Role: 'Alpha Worker', Prompt: 'Inspect alpha', Workspace: 'branch' },
      })
      if (!singleChild) {
        sendUpdate({
          sessionUpdate: 'tool_call',
          toolCallId: 'sub-ip-2',
          title: 'Run invoke_subagent',
          kind: 'other',
          status: 'in_progress',
          rawInput: { TypeName: 'research', Role: 'Beta Worker', Prompt: 'Inspect beta' },
        })
      }
      sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-ip-1', status: 'completed' })
      if (!singleChild) sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-ip-2', status: 'completed' })
      if (homeDir) {
        const appDir = homeDir + '/.gemini/antigravity-cli'
        const parentTranscript = appDir + '/brain/' + sid + '/.system_generated/logs/transcript.jsonl'
        const toolCalls = [
          { name: 'invoke_subagent', args: { Role: '"Alpha Worker"', TypeName: '"research"', Prompt: '"Inspect alpha"' } },
          ...(singleChild
            ? []
            : [{ name: 'invoke_subagent', args: { Role: '"Beta Worker"', TypeName: '"research"', Prompt: '"Inspect beta"' } }]),
        ]
        const parentLines = [
          JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 100, status: 'DONE', tool_calls: toolCalls }),
          JSON.stringify({ type: 'GENERIC', step_index: 101, status: 'DONE', content: '{"conversationId":"' + child1 + '"}' }),
          ...(singleChild
            ? []
            : [JSON.stringify({ type: 'GENERIC', step_index: 102, status: 'DONE', content: '{"conversationId":"' + child2 + '"}' })]),
        ]
        fs.appendFileSync(parentTranscript, parentLines.join('\\n') + '\\n')
        const writeRunningChild = (id, label) => {
          const dir = appDir + '/brain/' + id + '/.system_generated/logs'
          fs.mkdirSync(dir, { recursive: true })
          const lines = [
            JSON.stringify({
              type: 'SYSTEM_MESSAGE',
              step_index: 0,
              created_at: '2026-12-20T10:00:00.000Z',
              content: '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-20T10:00:00Z sender=' + sid + ' priority=normal content=Inspect ' + label + '</SYSTEM_MESSAGE>',
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 1,
              created_at: '2026-12-20T10:00:01.000Z',
              status: 'DONE',
              tool_calls: [{ name: 'read_file', args: { Path: JSON.stringify('/repo/' + label + '.ts') } }],
            }),
            JSON.stringify({
              type: 'GENERIC',
              step_index: 2,
              created_at: '2026-12-20T10:00:01.500Z',
              status: 'DONE',
              content: label + ' contents',
            }),
          ]
          if (label === 'alpha' && text.includes('alpha-cannot-start')) lines.length = 1
          fs.writeFileSync(dir + '/transcript.jsonl', lines.join('\\n') + '\\n')
        }
        if (text.includes('alpha-cannot-start')) {
          const notice = (name, id) =>
            'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\\n\\n<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-12-20T10:00:02Z sender=system ' +
            'priority=MESSAGE_PRIORITY_HIGH content=The subagent ' + name + ' (research) with id "' + id + '" encountered an error and has either ' +
            'stopped or failed to start execution: agent executor error: Error 400, key lmg1.' + 'a'.repeat(43) + '\\n</SYSTEM_MESSAGE>'
          const at = { created_at: '2026-12-20T10:00:02Z', status: 'DONE' }
          fs.appendFileSync(
            parentTranscript,
            [
              { ...at, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', step_index: 103, content: notice('Alpha Worker', child1) },
              { ...at, source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 104, content: notice('Beta Worker', child2) },
            ]
              .map(line => JSON.stringify(line))
              .join('\\n') + '\\n',
          )
        }
        writeRunningChild(child1, 'alpha')
        if (!singleChild) writeRunningChild(child2, 'beta')
      }
      const completeInPrompt = () => {
        if (homeDir) {
          const appDir = homeDir + '/.gemini/antigravity-cli'
          const finishChild = (id, reply) => {
            const file = appDir + '/brain/' + id + '/.system_generated/logs/transcript.jsonl'
            fs.appendFileSync(
              file,
              JSON.stringify({
                type: 'PLANNER_RESPONSE',
                step_index: 3,
                created_at: '2026-12-20T10:00:03.000Z',
                status: 'DONE',
                content: reply,
                model: 'GEMINI_4_CARBON',
                input_tokens: 90,
                output_tokens: 15,
                cache_read_tokens: 10,
              }) + '\\n',
            )
          }
          if (!text.includes('alpha-cannot-start')) finishChild(child1, singleChild ? 'alpha-turn2' : 'alpha-ok')
          if (!singleChild) finishChild(child2, 'beta-ok')
        }
        sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: singleChild ? 'Alpha Turn 2 Done.' : 'All in-prompt subagents done.' },
        })
        finishActive('end_turn', { inputTokens: 200, cachedReadTokens: 40, cachedWriteTokens: 0, outputTokens: 30, thoughtTokens: 5 })
      }
      const gateFile = process.env.FAKE_AGY_WAKE_GATE
      if (text.includes('child-asks')) {
        const call = { toolCallId: child1 + ':call-9', name: 'run_command', title: 'npm test', kind: 'execute', rawInput: { CommandLine: 'npm test' } }
        const timer = setInterval(() => {
          if (!fs.existsSync(gateFile)) return
          clearInterval(timer)
          const record = line =>
            fs.appendFileSync(
              homeDir + '/.gemini/antigravity-cli/brain/' + child1 + '/.system_generated/logs/transcript.jsonl',
              JSON.stringify({ step_index: 2.5, status: 'DONE', ...line }) + '\\n',
            )
          record({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"npm test"' } }] })
          sendUpdate({ sessionUpdate: 'tool_call', ...call, status: 'pending' })
          const reqId = ++nextServerId
          pendingServer.set(reqId, () => {
            sendUpdate({ sessionUpdate: 'tool_call_update', ...call, status: 'in_progress' })
            if (text.includes('hangs')) return
            record({ type: 'GENERIC', content: 'passed' })
            sendUpdate({ sessionUpdate: 'tool_call_update', ...call, status: 'completed', rawOutput: { output: 'passed' } })
            completeInPrompt()
          })
          send({
            jsonrpc: '2.0',
            id: reqId,
            method: 'session/request_permission',
            params: {
              sessionId: sid,
              toolCall: { ...call, status: 'pending' },
              options: [
                { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
                { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
              ],
            },
          })
        }, 15)
        return
      }
      if (text.includes('thinking-then-wait')) {
        // Parent emits intermittent thought chunks with gaps longer than 3*subagentPollMs (previously flickered awaitingSubagents),
        // then stops emitting and waits for subagents until gateFile appears; a second gate triggers a late coalesced tool_call_update.
        const thoughtGapMs = Number(process.env.FAKE_AGY_THOUGHT_GAP_MS || '110')
        const lateUpdateGate = process.env.FAKE_AGY_LATE_UPDATE_GATE
        const resumeGate = process.env.FAKE_AGY_RESUME_GATE
        sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing wave 1. ' } })
        setTimeout(() => {
          sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Analyzing wave 2. ' } })
        }, thoughtGapMs)
        setTimeout(() => {
          sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Now waiting for subagents.' } })
        }, thoughtGapMs * 2)
        let sentLateUpdate = false
        let sentResume = false
        const timer = setInterval(() => {
          if (lateUpdateGate && !sentLateUpdate && fs.existsSync(lateUpdateGate)) {
            sentLateUpdate = true
            sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-ip-1', status: 'completed' })
          }
          if (resumeGate && !sentResume && fs.existsSync(resumeGate)) {
            sentResume = true
            sendUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Synthesizing now.' } })
          }
          if (gateFile && fs.existsSync(gateFile)) {
            clearInterval(timer)
            completeInPrompt()
          }
        }, 15)
        timer.unref()
        return
      }
      if (gateFile && !text.includes('no-gate')) {
        const timer = setInterval(() => {
          if (fs.existsSync(gateFile)) {
            clearInterval(timer)
            completeInPrompt()
          }
        }, 15)
        timer.unref()
      } else {
        setTimeout(completeInPrompt, Number(process.env.FAKE_AGY_WAKEUP_MS || '40'))
      }
      return
    }
    if (text.includes('v1520-followup-system')) {
      const sid = msg.params.sessionId
      const child1 = process.env.FAKE_AGY_CHILD1 || '11111111-1111-4111-8111-111111111111'
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'ask-sys-1',
        title: 'Run send_message',
        status: 'completed',
        rawInput: { Recipient: child1, Message: 'Double check edge cases' },
      })
      const homeDir = process.env.FAKE_AGY_CLI_HOME
      if (homeDir) {
        const file = homeDir + '/.gemini/antigravity-cli/brain/' + child1 + '/.system_generated/logs/transcript.jsonl'
        fs.appendFileSync(
          file,
          [
            JSON.stringify({
              type: 'SYSTEM_MESSAGE',
              step_index: 4,
              created_at: '2026-12-20T10:00:05.000Z',
              content:
                '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-20T10:00:05Z sender='
                + sid
                + ' priority=normal content=Double check edge cases</SYSTEM_MESSAGE>',
            }),
            JSON.stringify({
              type: 'PLANNER_RESPONSE',
              step_index: 5,
              created_at: '2026-12-20T10:00:06.000Z',
              status: 'DONE',
              content: 'Edge cases verified',
            }),
          ].join('\\n') + '\\n',
        )
      }
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Follow-up completed.' } })
      finishActive('end_turn', { inputTokens: 120, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 15, thoughtTokens: 0 })
      return
    }
    if (text.includes('v1520-bg-task')) {
      const sid = msg.params.sessionId
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'bg-task-1',
        title: 'Run run_command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 500 },
      })
      sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'bg-task-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: bg_42' } }],
      })
      sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Tests passed inside prompt.' } })
      finishActive('end_turn', { inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 15, thoughtTokens: 0 })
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
            sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.FAKE_AGY_WAKEUP_TEXT || '后台任务已完成并汇总结果。' } })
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
    if (text.includes('boost-pipeline-flow')) {
      const sid = msg.params.sessionId
      const homeDir = process.env.FAKE_AGY_CLI_HOME
      const deepCoderId = process.env.FAKE_AGY_DEEPCODER || '154ebc63-73a8-4aaf-9de9-c3237f15a635'
      const workerL0Id = process.env.FAKE_AGY_WORKER_L0 || 'e51a55ca-e4b3-4ddd-8963-7a1c8460baa0'
      const killedHelperId = '77777777-7777-4777-8777-777777777777'
      const permGate = process.env.FAKE_AGY_PERM_GATE
      const followupGate = process.env.FAKE_AGY_FOLLOWUP_GATE
      const finishGate = process.env.FAKE_AGY_WAKE_GATE
      const sendUpdate = update => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })

      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '我将采用 Delegation 流程处理此任务，委派 DeepCoder 深入分析并治理。' },
      })
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'boost-sub-1',
        title: 'Run invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: {
          TypeName: 'DeepCoder',
          Role: 'UI Layout & Transition Engineer',
          Prompt: 'Analyze flickering and stabilize transitions',
          Workspace: 'inherit',
        },
      })
      sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'boost-sub-1', status: 'completed' })
      sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '已启动 DeepCoder 进行根因分析及整体优化治理，完成后我会进行独立复核与验证。' },
      })

      const appDir = homeDir + '/.gemini/antigravity-cli'
      const parentFile = appDir + '/brain/' + sid + '/.system_generated/logs/transcript.jsonl'
      const deepCoderDir = appDir + '/brain/' + deepCoderId + '/.system_generated/logs'
      const workerDir = appDir + '/brain/' + workerL0Id + '/.system_generated/logs'
      const helperDir = appDir + '/brain/' + killedHelperId + '/.system_generated/logs'
      for (const d of [deepCoderDir, workerDir, helperDir]) fs.mkdirSync(d, { recursive: true })

      fs.appendFileSync(
        parentFile,
        [
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            status: 'DONE',
            tool_calls: [
              {
                name: 'invoke_subagent',
                args: {
                  Role: '"UI Layout & Transition Engineer"',
                  TypeName: '"DeepCoder"',
                  Prompt: '"Analyze flickering and stabilize transitions"',
                  Workspace: '"inherit"',
                },
              },
            ],
          }),
          JSON.stringify({ type: 'GENERIC', step_index: 2, status: 'DONE', content: '{"conversationId":"' + deepCoderId + '"}' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 3,
            status: 'DONE',
            content: '已启动 DeepCoder 进行根因分析及整体优化治理，完成后我会进行独立复核与验证。',
          }),
        ].join('\\n') + '\\n',
      )

      // Helper subagent stops mid-turn and gets killed by DeepCoder.
      fs.writeFileSync(
        helperDir + '/transcript.jsonl',
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          step_index: 1,
          created_at: '2026-12-30T16:05:30Z',
          status: 'DONE',
          tool_calls: [{ name: 'read_file', args: { Path: '"/repo/unused.ts"' } }],
        }) + '\\n',
      )

      // Worker L0 is actively running (video reads + API retry + background test command awaiting wakeup).
      fs.writeFileSync(
        workerDir + '/transcript.jsonl',
        [
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            step_index: 0,
            created_at: '2026-12-30T16:05:56Z',
            content:
              '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-30T16:05:54Z sender='
              + deepCoderId
              + ' priority=MESSAGE_PRIORITY_HIGH content=Analyze flickering</SYSTEM_MESSAGE>',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            created_at: '2026-12-30T16:05:58Z',
            status: 'DONE',
            tool_calls: [
              { name: 'run_command', args: { CommandLine: '"pnpm test:layout"', WaitMsBeforeAsync: 500, toolSummary: '"Layout tests"' } },
              {
                name: 'call_mcp_tool',
                args: { ServerName: '"latch-skills"', ToolName: '"list_skills"', Arguments: '{}' },
              },
            ],
          }),
          JSON.stringify({
            type: 'GENERIC',
            step_index: 2,
            created_at: '2026-12-30T16:06:00Z',
            status: 'DONE',
            content: 'Tool is running as a background task with task id: ' + workerL0Id + '/task-1',
          }),
          JSON.stringify({
            type: 'GENERIC',
            step_index: 3,
            created_at: '2026-12-30T16:06:01Z',
            status: 'DONE',
            content: '[]',
          }),
          JSON.stringify({
            type: 'ERROR_MESSAGE',
            step_index: 4,
            created_at: '2026-12-30T16:06:02Z',
            status: 'DONE',
            error: 'API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 5,
            created_at: '2026-12-30T16:06:03Z',
            status: 'DONE',
            content: 'Waiting for background layout test suite to finish.',
          }),
        ].join('\\n') + '\\n',
      )

      // Exact reproduction of real DeepCoder (154ebc63): spawns Worker L0 + kills helper, hits empty thinking-only DONE + retry,
      // then finishes its own coordinator turn with status: "DONE", content: "Waiting for DeepCoderWorkerL0 to finish and report back."!
      fs.writeFileSync(
        deepCoderDir + '/transcript.jsonl',
        [
          JSON.stringify({
            type: 'SYSTEM_MESSAGE',
            step_index: 0,
            created_at: '2026-12-30T16:05:24Z',
            content:
              '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-30T16:05:23Z sender='
              + sid
              + ' priority=MESSAGE_PRIORITY_HIGH content=Analyze flickering</SYSTEM_MESSAGE>',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 1,
            created_at: '2026-12-30T16:05:25Z',
            status: 'DONE',
            tool_calls: [
              {
                name: 'invoke_subagent',
                args: {
                  Role: '"Layer 0 Coding Worker"',
                  TypeName: '"DeepCoderWorkerL0"',
                  Prompt: '"Analyze flickering"',
                  Workspace: '"inherit"',
                },
              },
              {
                name: 'invoke_subagent',
                args: {
                  Role: '"Temporary Explorer"',
                  TypeName: '"research"',
                  Prompt: '"Quick scan"',
                },
              },
            ],
          }),
          JSON.stringify({ type: 'GENERIC', step_index: 2, status: 'DONE', content: '{"conversationId":"' + workerL0Id + '"}' }),
          JSON.stringify({ type: 'GENERIC', step_index: 3, status: 'DONE', content: '{"conversationId":"' + killedHelperId + '"}' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 4,
            created_at: '2026-12-30T16:05:40Z',
            status: 'DONE',
            tool_calls: [
              {
                name: 'manage_subagents',
                args: { Action: '"kill"', ConversationIds: JSON.stringify([killedHelperId]) },
              },
            ],
          }),
          JSON.stringify({ type: 'GENERIC', step_index: 5, status: 'DONE', content: 'Killed 1 subagent.' }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 6,
            created_at: '2026-12-30T16:05:54Z',
            status: 'DONE',
            thinking: 'Halting current execution thread until worker returns.',
          }),
          JSON.stringify({
            type: 'ERROR_MESSAGE',
            step_index: 7,
            created_at: '2026-12-30T16:06:04Z',
            status: 'DONE',
            error: 'model output error: model output must contain either output text or tool calls, these cannot both be empty, please try again',
          }),
          JSON.stringify({
            type: 'PLANNER_RESPONSE',
            step_index: 8,
            created_at: '2026-12-30T16:06:05Z',
            status: 'DONE',
            content: 'Waiting for DeepCoderWorkerL0 to finish and report back.',
          }),
        ].join('\\n') + '\\n',
      )

      let askedGrandchildPerm = false
      let permAnswered = false
      let sentFollowup = false
      const timer = setInterval(() => {
        if (permGate && !askedGrandchildPerm && fs.existsSync(permGate)) {
          askedGrandchildPerm = true
          const reqId = ++nextServerId
          openPermId = reqId
          pendingServer.set(reqId, () => {
            openPermId = null
            permAnswered = true
            // Background task wakes Worker L0 and Worker L0 finishes wave 1; DeepCoder then sends an un-flushed follow-up!
            fs.appendFileSync(
              workerDir + '/transcript.jsonl',
              [
                JSON.stringify({
                  type: 'SYSTEM_MESSAGE',
                  step_index: 6,
                  created_at: '2026-12-30T16:07:00Z',
                  content:
                    '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-30T16:07:00Z sender='
                    + workerL0Id
                    + '/task-1 priority=MESSAGE_PRIORITY_HIGH content=Task finished</SYSTEM_MESSAGE>',
                }),
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  step_index: 7,
                  created_at: '2026-12-30T16:07:05Z',
                  status: 'DONE',
                  content: 'Layer 0 light-mode fix verified.',
                }),
              ].join('\\n') + '\\n',
            )
            fs.appendFileSync(
              deepCoderDir + '/transcript.jsonl',
              [
                JSON.stringify({
                  type: 'SYSTEM_MESSAGE',
                  step_index: 9,
                  created_at: '2026-12-30T16:07:06Z',
                  content:
                    '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-30T16:07:06Z sender='
                    + workerL0Id
                    + ' priority=MESSAGE_PRIORITY_HIGH content=Layer 0 light-mode fix verified.</SYSTEM_MESSAGE>',
                }),
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  step_index: 10,
                  created_at: '2026-12-30T16:07:08Z',
                  status: 'DONE',
                  tool_calls: [
                    {
                      name: 'send_message',
                      args: { Recipient: JSON.stringify(workerL0Id), Message: '"Verify dark-mode transitions too"' },
                    },
                  ],
                }),
                JSON.stringify({ type: 'GENERIC', step_index: 11, status: 'DONE', content: 'Message queued.' }),
                JSON.stringify({
                  type: 'PLANNER_RESPONSE',
                  step_index: 12,
                  created_at: '2026-12-30T16:07:09Z',
                  status: 'DONE',
                  content: 'Waiting for dark-mode check from DeepCoderWorkerL0.',
                }),
              ].join('\\n') + '\\n',
            )
          })
          // The grandchild asks with its own conversation as the session, or on the session with that leading its call's ID.
          const onSession = process.env.FAKE_AGY_ASKS_ON_SESSION !== undefined
          send({
            jsonrpc: '2.0',
            id: reqId,
            method: 'session/request_permission',
            params: {
              sessionId: onSession ? sid : workerL0Id,
              toolCall: {
                toolCallId: onSession ? workerL0Id + ':call-3' : 'grandchild-cmd-1',
                title: 'Run pnpm ui:check',
                kind: 'execute',
                status: 'pending',
                rawInput: { command: 'pnpm ui:check' },
              },
              options: [
                { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
                { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
              ],
            },
          })
        }
        if (permAnswered && followupGate && !sentFollowup && fs.existsSync(followupGate)) {
          sentFollowup = true
          // Worker L0 receives follow-up and finishes; DeepCoder synthesizes final result!
          fs.appendFileSync(
            workerDir + '/transcript.jsonl',
            [
              JSON.stringify({
                type: 'SYSTEM_MESSAGE',
                step_index: 8,
                created_at: '2026-12-30T16:07:20Z',
                content:
                  '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-30T16:07:08Z sender='
                  + deepCoderId
                  + ' priority=MESSAGE_PRIORITY_HIGH content=Verify dark-mode transitions too</SYSTEM_MESSAGE>',
              }),
              JSON.stringify({
                type: 'PLANNER_RESPONSE',
                step_index: 9,
                created_at: '2026-12-30T16:07:30Z',
                status: 'DONE',
                content: 'Light and dark mode transitions verified cleanly.',
              }),
            ].join('\\n') + '\\n',
          )
          fs.appendFileSync(
            deepCoderDir + '/transcript.jsonl',
            [
              JSON.stringify({
                type: 'SYSTEM_MESSAGE',
                step_index: 13,
                created_at: '2026-12-30T16:07:31Z',
                content:
                  '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-30T16:07:30Z sender='
                  + workerL0Id
                  + ' priority=MESSAGE_PRIORITY_HIGH content=Light and dark mode transitions verified cleanly.</SYSTEM_MESSAGE>',
              }),
              JSON.stringify({
                type: 'PLANNER_RESPONSE',
                step_index: 14,
                created_at: '2026-12-30T16:07:35Z',
                status: 'DONE',
                content: 'All sidebar and central layout transition issues have been fixed and verified.',
              }),
            ].join('\\n') + '\\n',
          )
        }
        if (sentFollowup && finishGate && fs.existsSync(finishGate)) {
          clearInterval(timer)
          sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '独立复核通过，侧边栏与中间区域的闪动跳变治理已全部完成。' },
          })
          finishActive('end_turn', { inputTokens: 800, cachedReadTokens: 200, cachedWriteTokens: 0, outputTokens: 120, thoughtTokens: 20 })
        }
      }, 15)
      timer.unref()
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

const execFileAsync = promisify(execFile)
let sharedFakeAgyBinPromise: Promise<{ dir: string; bin: string }> | undefined
function ensureSharedFakeAgyBin(): Promise<{ dir: string; bin: string }> {
  sharedFakeAgyBinPromise ??= (async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-agy-shared-'))
    const bin = join(dir, 'agy')
    await writeFile(bin, FAKE_AGY)
    await chmod(bin, 0o755)
    // Pre-execute once so macOS `syspolicyd` caches the executable inode before per-test timeouts begin.
    await execFileAsync(bin, ['--version'])
    return { dir, bin }
  })()
  return sharedFakeAgyBinPromise
}

afterAll(async () => {
  if (!sharedFakeAgyBinPromise) return
  const { dir } = await sharedFakeAgyBinPromise
  sharedFakeAgyBinPromise = undefined
  await rm(dir, { recursive: true, force: true })
})

async function openFakeAntigravity(
  options: {
    requestTimeoutMs?: number
    env?: Record<string, string>
    pluginOptions?: Partial<AcpAgentOptions>
    hostOptions?: Partial<HarnessHostOptions>
    root?: string
  } = {},
): Promise<{ bridge: Bridge; root: string; workspace: string }> {
  const root = options.root ?? (await mkdtemp(join(tmpdir(), 'latch-agy-')))
  if (!options.root) cleanups.push(() => rm(root, { recursive: true, force: true }))
  const binDir = join(root, 'bin')
  const workspace = join(root, 'workspace')
  const dataDir = join(root, 'data')
  const tmpRoot = join(root, 'tmp')
  await mkdir(binDir, { recursive: true })
  await mkdir(workspace, { recursive: true })
  await mkdir(tmpRoot, { recursive: true, mode: 0o700 })
  const shared = await ensureSharedFakeAgyBin()
  const bin = join(binDir, 'agy')
  await rm(bin, { force: true })
  await symlink(shared.bin, bin)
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
    ...options.hostOptions,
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
  const { bridge } = await openFakeAntigravity({ requestTimeoutMs: 2_500, env: { FAKE_AGY_HANDOFF_MS: '3500' } })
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

it('treats a concurrent prompt steer racing with session/cancel as steer-unknown instead of prompt-required', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-race-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'agy.log')
  const { bridge } = await openFakeAntigravity({ env: { FAKE_AGY_LOG: log } })
  const { sessionId } = await bridge.createTask({ prompt: 'start work', requestId: 'race-1' })
  const running = await waitForDetail(bridge, sessionId, detail => detail.steer === true && detail.liveText.includes('Working.'))
  const steering = bridge.steerQueued!(sessionId, 'cancel-race', 'race-2', {
    runId: running.summary.runId!,
    queuedAt: '2026-11-27T10:00:00.000Z',
    authorize: async () => {},
  })
  // Cancel once the program has the concurrent session/prompt: withdrawal is unconfirmed.
  await vi.waitFor(async () => expect(await readFile(log, 'utf8')).toContain('cancel-race'), { timeout: 5_000 })
  const cancelling = bridge.cancel(sessionId, { runId: running.summary.runId! })
  await expect(steering).rejects.toMatchObject({ status: 409, code: 'steer-unknown' })
  await cancelling
  const done = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'cancelled')
  expect(done.messages.filter(m => m.steered)).toEqual([])
})

it('reads Antigravity MCP servers via `agy mcp list` and enabled plugins via `agy plugin list --json` without leaking commands, paths or URL credentials', async () => {
  expect(readAntigravityMcpList('No MCP servers configured.\n')).toEqual({ servers: [] })
  expect(readAntigravityMcpList('unexpected output')).toBeUndefined()
  expect(
    readAntigravityMcpList(
      [
        'NAME  TYPE  STATUS  COMMAND/URL',
        'stream-api  streamable-http  enabled  https://user:pw@mcp.example.com/rpc?token=1',
        'malformed row without enough fields',
        'local-tool  stdio  disabled  node tool.js',
      ].join('\n'),
    ),
  ).toEqual({
    servers: [
      { name: 'stream-api', state: 'not-started', origin: 'https://mcp.example.com' },
      { name: 'local-tool', state: 'disabled' },
    ],
    truncated: true,
  })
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

  // What is long keeps its beginning and its end: an output, and a reply.
  const long = `begin${'x'.repeat(100 * 1024)}end`
  const longId = '55555555-5555-4555-8555-555555555555'
  await writeTranscript(longId, [
    { type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', tool_calls: [{ name: 'run_command', args: { CommandLine: '"make"' } }] },
    { type: 'GENERIC', step_index: 2, status: 'DONE', content: long },
    { type: 'PLANNER_RESPONSE', step_index: 3, status: 'DONE', content: long },
  ])
  const cut = (await readAntigravitySubagent(place, longId))!.steps.map(step => step.tool?.output ?? step.text)
  expect(cut).toHaveLength(2)
  for (const text of cut) expect(text).toMatch(/^beginx+\n…（中间省略 \d+ 个字符）…\nx+end$/u)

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

it.each([true, false])('names the subagent whose command it asks about when its record may be read (%s)', async readable => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-child-asks-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const session = '99999999-9999-4999-8999-999999999999'
  const logs = join(cliHome, '.gemini', 'antigravity-cli', 'brain', session, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript.jsonl'), '')
  const gate = join(cliHome, 'ask')
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_VERSION: '1.6.6', FAKE_AGY_CLI_HOME: cliHome, FAKE_AGY_SESSION_ID: session, FAKE_AGY_WAKE_GATE: gate },
    pluginOptions: { subagentPollMs: 25, ...(readable ? { cliStore: { home: cliHome } } : {}) },
  })
  const { sessionId } = await bridge.createTask({ prompt: 'in-prompt-subagent-flow child-asks', requestId: `asks-${readable}` })
  const told = readable ? 'streamed' : 'envelope'
  await waitForDetail(bridge, sessionId, detail => detail.messages.filter(m => m.subagent?.observability === told).length === 2)
  await writeFile(gate, '1')
  const asking = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'waiting-approval')
  const own = (detail: DriverTaskDetail) => detail.messages.filter(m => m.toolName === 'run_command').map(m => m.state)
  const [approval] = bridge.approvals()
  expect([approval!.toolName, approval!.subagent, own(asking)]).toEqual(
    readable ? ['run_command', 'Alpha Worker', []] : ['run_command', undefined, ['awaiting-approval']],
  )
  await bridge.decide(approval!.id, 'allow')
  const done = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(own(done)).toEqual(readable ? [] : ['completed'])
  // Its steps are those of its record, each once.
  const steps = (detail: DriverTaskDetail) =>
    detail.messages.flatMap(({ subagent }) =>
      subagent ? [[subagent.status, ...subagent.steps.map(step => step.toolName ?? step.text)]] : [],
    )
  expect(steps(done)).toEqual(
    readable
      ? [
          ['done', 'read_file', 'run_command', 'alpha-ok'],
          ['done', 'read_file', 'beta-ok'],
        ]
      : [['done'], ['done']],
  )
})

it('closes the calls a stopped subagent left in its record', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-child-stops-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const session = '99999999-9999-4999-8999-999999999999'
  const logs = join(cliHome, '.gemini', 'antigravity-cli', 'brain', session, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript.jsonl'), '')
  const gate = join(cliHome, 'ask')
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_VERSION: '1.6.6', FAKE_AGY_CLI_HOME: cliHome, FAKE_AGY_SESSION_ID: session, FAKE_AGY_WAKE_GATE: gate },
    pluginOptions: { subagentPollMs: 25, cliStore: { home: cliHome } },
  })
  const { sessionId } = await bridge.createTask({ prompt: 'in-prompt-subagent-flow child-asks hangs', requestId: 'hangs-1' })
  await waitForDetail(bridge, sessionId, detail => detail.messages.filter(m => m.subagent?.steps.length).length === 2)
  await writeFile(gate, '1')
  await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'waiting-approval')
  await bridge.decide(bridge.approvals()[0]!.id, 'allow')
  const states = (detail: DriverTaskDetail) =>
    detail.messages.flatMap(({ subagent }) => (subagent ? [[subagent.status, ...subagent.steps.map(step => step.state)]] : []))
  await waitForDetail(bridge, sessionId, detail => states(detail)[0]!.at(-1) === 'running')
  await bridge.cancel(sessionId)
  const stopped = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'cancelled')
  expect(states(stopped)).toEqual([
    ['unknown', 'completed', 'failed'],
    ['unknown', 'completed'],
  ])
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

  // Claude auto-backgrounded / async-launched subagents stay running without exposing internal launch metadata as result.
  const asyncMetaCall = readClaudeSubagentCall(
    {
      toolCallId: 'cl-async-1',
      name: 'Agent',
      status: 'completed',
      rawInput: { description: 'Deep audit', subagent_type: 'general-purpose', prompt: 'Audit all' },
      content: [
        { type: 'content', content: { type: 'text', text: 'Async agent launched successfully. (This tool result is internal metadata)' } },
      ],
    },
    { sessionUpdate: 'tool_call_update', _meta: { claudeCode: { toolName: 'Agent', asyncLaunched: true } } },
  )
  expect(asyncMetaCall).toMatchObject({ kind: 'spawn', title: 'general-purpose', async: true, status: 'running' })
  expect(asyncMetaCall).not.toHaveProperty('result')

  const asyncPlaceholderCall = readClaudeSubagentCall(
    {
      toolCallId: 'cl-async-2',
      name: 'Agent',
      status: 'completed',
      rawOutput: { status: 'async_launched', isAsync: true, agentId: 'a-1' },
      content: [{ type: 'content', content: { type: 'text', text: 'Async agent launched successfully.' } }],
    },
    { sessionUpdate: 'tool_call_update' },
  )
  expect(asyncPlaceholderCall).toMatchObject({ kind: 'spawn', async: true, status: 'running' })
  expect(asyncPlaceholderCall).not.toHaveProperty('result')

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
  await commitAll(store, state)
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

it('fails a turn whose wakeup ended in an error written as the reply', async () => {
  const error = '⚠ agent executor error: generating and executing: Error 503, Message: Overloaded., Status: UNAVAILABLE, Details: []'
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_WAKEUP_MS: '60', FAKE_AGY_WAKEUP_TEXT: error },
    pluginOptions: { subagentPollMs: 25, subagentWakeupIdleMs: 60 },
  })
  const { sessionId } = await bridge.createTask({ prompt: 'bg-workflow-flow', requestId: 'bg-wf-error' })
  const detail = await waitForDetail(bridge, sessionId, ({ summary }) => summary.status === 'failed')
  expect(detail.messages.filter(m => m.role === 'assistant').at(-1)).toMatchObject({ text: error, state: 'failed' })
  expect(detail.messages.at(-1)).toMatchObject({ role: 'system', errorCode: 'service-busy' })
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

it('reads >16 MiB Antigravity parent transcripts via bounded tail windows, supports minOffset, and parses SYSTEM_MESSAGE subagent follow-ups', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-large-parent-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDir = join(cliHome, '.gemini', 'antigravity-cli')
  const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const oldChild = '11111111-1111-4111-8111-111111111111'
  const newChild = '22222222-2222-4222-8222-222222222222'
  const parentLogs = join(appDir, 'brain', parentId, '.system_generated', 'logs')
  await mkdir(parentLogs, { recursive: true })
  const parentFile = join(parentLogs, 'transcript.jsonl')

  // Build a >16 MiB parent transcript (previously rejected by the 16 MiB cap).
  const padLine = JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: 'x'.repeat(32_768) })
  const padBlock = Array.from({ length: 540 }, () => padLine).join('\n') + '\n'
  const tailTurn1 =
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 600,
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Old Worker"', TypeName: '"research"', Prompt: '"Old task"' } }],
      }),
      JSON.stringify({ type: 'GENERIC', step_index: 601, status: 'DONE', content: `{"conversationId":"${oldChild}"}` }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 602, status: 'DONE', content: 'Turn 1 complete.' }),
    ].join('\n') + '\n'
  await writeFile(parentFile, padBlock + tailTurn1)

  const place = {
    home: cliHome,
    uid: process.getuid!(),
    args: [],
    redact: (s: string) => s,
    parentProgress: new Map(),
    parentSubagents: new Map(),
    leaves: new Map(),
  }
  const sizeAfterTurn1 = await readAntigravityParentSize(place, parentId)
  expect(sizeAfterTurn1).toBeGreaterThan(16 * 1024 * 1024)

  const refs1 = await readAntigravityParentSubagents(place, parentId)
  expect(refs1).toEqual([{ conversationId: oldChild, role: 'Old Worker', typeName: 'research', prompt: 'Old task' }])
  // Stat-revision cache returns the identical array reference when the file has not changed.
  expect(await readAntigravityParentSubagents(place, parentId)).toBe(refs1)
  expect(await readAntigravityParentSubagents(place, parentId, { minOffset: sizeAfterTurn1! })).toEqual([])

  const prog1 = await readAntigravityParentTurnProgress(place, parentId)
  expect(prog1).toMatchObject({ byteSize: sizeAfterTurn1, midTurn: false })
  expect(await readAntigravityParentTurnProgress(place, parentId)).toBe(prog1)

  // Append a Turn 2 spawn and confirm minOffset isolates only the new spawn while byteSize advances monotonically.
  const tailTurn2 =
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 603,
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: '"New Worker"', TypeName: '"research"', Prompt: '"New task"' } }],
      }),
      JSON.stringify({ type: 'GENERIC', step_index: 604, status: 'DONE', content: `{"conversationId":"${newChild}"}` }),
    ].join('\n') + '\n'
  await writeFile(parentFile, tailTurn2, { flag: 'a' })

  const scopedRefs = await readAntigravityParentSubagents(place, parentId, { minOffset: sizeAfterTurn1! })
  expect(scopedRefs).toEqual([{ conversationId: newChild, role: 'New Worker', typeName: 'research', prompt: 'New task' }])
  const prog2 = await readAntigravityParentTurnProgress(place, parentId)
  expect(prog2!.byteSize).toBeGreaterThan(prog1!.byteSize)
  expect(prog2!.midTurn).toBe(true)

  // Verify real agy SYSTEM_MESSAGE handling in child transcripts: initial brief, send_message follow-up, child bg wakeup, system notice.
  const childLogs = join(appDir, 'brain', newChild, '.system_generated', 'logs')
  await mkdir(childLogs, { recursive: true })
  const childFile = join(childLogs, 'transcript.jsonl')
  const writeChildLines = (rows: unknown[]) => writeFile(childFile, rows.map(row => JSON.stringify(row)).join('\n') + '\n')

  await writeChildLines([
    {
      type: 'SYSTEM_MESSAGE',
      step_index: 0,
      created_at: '2026-12-20T10:00:00.000Z',
      content: `<SYSTEM_MESSAGE>[Message] timestamp=2026-12-20T10:00:00Z sender=${parentId} priority=normal content=Initial brief</SYSTEM_MESSAGE>`,
    },
    { type: 'PLANNER_RESPONSE', step_index: 1, created_at: '2026-12-20T10:00:01.000Z', status: 'DONE', content: 'First answer' },
    // `sender=system` notice must NOT reopen a completed subagent or add a user step.
    {
      type: 'SYSTEM_MESSAGE',
      step_index: 2,
      created_at: '2026-12-20T10:00:02.000Z',
      content: '<SYSTEM_MESSAGE>[Message] timestamp=2026-12-20T10:00:02Z sender=system priority=normal content=Note</SYSTEM_MESSAGE>',
    },
  ])
  const snap1 = await readAntigravitySubagent(place, newChild)
  expect(snap1?.status).toBe('done')
  expect(snap1?.result).toBe('First answer')
  expect(snap1?.steps.filter(step => step.role === 'user')).toEqual([])

  // Follow-up from parent UUID arrives as a second SYSTEM_MESSAGE -> adds user step and reopens running status.
  await writeFile(
    childFile,
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      step_index: 3,
      created_at: '2026-12-20T10:00:03.000Z',
      content: `<SYSTEM_MESSAGE>[Message] timestamp=2026-12-20T10:00:03Z sender=${parentId} priority=normal content=Follow-up question</SYSTEM_MESSAGE>`,
    }) + '\n',
    { flag: 'a' },
  )
  const snap2 = await readAntigravitySubagent(place, newChild)
  expect(snap2?.status).toBe('running')
  expect(snap2?.result).toBeUndefined()
  expect(snap2?.steps.filter(step => step.role === 'user').map(step => step.text)).toEqual(['Follow-up question'])

  // Child finishes, then receives a child background task wakeup (`sender=<selfId>/...`) -> reopens running without a user bubble.
  await writeFile(
    childFile,
    [
      { type: 'PLANNER_RESPONSE', step_index: 4, created_at: '2026-12-20T10:00:04.000Z', status: 'DONE', content: 'Second answer' },
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 5,
        created_at: '2026-12-20T10:00:05.000Z',
        content: `<SYSTEM_MESSAGE>[Message] timestamp=2026-12-20T10:00:05Z sender=${newChild}/cmd-1 priority=normal content=Task exited</SYSTEM_MESSAGE>`,
      },
    ]
      .map(row => JSON.stringify(row))
      .join('\n') + '\n',
    { flag: 'a' },
  )
  const snap3 = await readAntigravitySubagent(place, newChild)
  expect(snap3?.status).toBe('running')
  expect(snap3?.steps.filter(step => step.role === 'user').map(step => step.text)).toEqual(['Follow-up question'])

  // Verify background-task phrasing recognition.
  expect(
    isAntigravityBackgroundToolCall({
      toolCallId: 'bg-1',
      title: 'Run run_command',
      status: 'completed',
      rawInput: { CommandLine: 'npm test', WaitMsBeforeAsync: 500 },
      content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: abc' } }],
    }),
  ).toBe(true)
  expect(
    isAntigravityBackgroundToolCall({
      toolCallId: 'bg-2',
      title: 'Run run_command',
      status: 'completed',
      rawInput: { CommandLine: 'npm run dev', IsDaemon: true, WaitMsBeforeAsync: 500 },
      content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: abc' } }],
    }),
  ).toBe(false)
})

it('streams subagents live during open session/prompt on agy >= 1.5.20, settles immediately at end_turn on >16 MiB logs, and handles SYSTEM_MESSAGE follow-ups', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-v1520-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDir = join(cliHome, '.gemini', 'antigravity-cli')
  const parentUuid = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const child1 = '11111111-1111-4111-8111-111111111111'
  const child2 = '22222222-2222-4222-8222-222222222222'
  const parentLogs = join(appDir, 'brain', parentUuid, '.system_generated', 'logs')
  await mkdir(parentLogs, { recursive: true })
  const padLine = JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: 'p'.repeat(32_768) })
  await writeFile(join(parentLogs, 'transcript.jsonl'), Array.from({ length: 540 }, () => padLine).join('\n') + '\n')

  const gate = join(cliHome, 'finish-prompt')
  // Deliberately huge subagentWakeupIdleMs (5s): accidentally entering awaitReactiveSubagents would stall 15s and fail!
  const { bridge } = await openFakeAntigravity({
    env: {
      FAKE_AGY_VERSION: '1.6.1',
      FAKE_AGY_CLI_HOME: cliHome,
      FAKE_AGY_SESSION_ID: parentUuid,
      FAKE_AGY_WAKE_GATE: gate,
      FAKE_AGY_CHILD1: child1,
      FAKE_AGY_CHILD2: child2,
    },
    pluginOptions: {
      subagentPollMs: 25,
      subagentWakeupIdleMs: 5_000,
      cliStore: { home: cliHome },
    },
  })

  const { sessionId } = await bridge.createTask({ prompt: 'in-prompt-subagent-flow', requestId: 'v1520-1' })

  // While session/prompt stays open, in-prompt polling streams real child steps and sets awaitingSubagents + tool activity.
  const midPrompt = await waitForDetail(
    bridge,
    sessionId,
    detail =>
      detail.summary.status === 'running'
      && detail.summary.live?.awaitingSubagents === 2
      && detail.summary.live?.activity === 'tool'
      && detail.messages.filter(m => m.subagent?.observability === 'streamed').length === 2,
  )
  expect(midPrompt.messages.filter(m => m.subagent).map(m => [m.subagent!.title, m.subagent!.stats?.toolCount])).toEqual([
    ['Alpha Worker', 1],
    ['Beta Worker', 1],
  ])

  // Release the parent prompt -> settles IMMEDIATELY at end_turn without post-turn reactive wait.
  const releasedAt = Date.now()
  await writeFile(gate, '1')
  const settled = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(Date.now() - releasedAt).toBeLessThan(2_000)
  expect(settled.summary.runOutcome).toBe('completed')
  expect(settled.summary.live).toBeUndefined()
  expect(settled.messages.filter(m => m.role === 'assistant').at(-1)?.text).toBe('All in-prompt subagents done.')
  expect(settled.messages.filter(m => m.subagent).map(m => [m.subagent!.status, m.subagent!.result, m.subagent!.observability])).toEqual([
    ['done', 'alpha-ok', 'streamed'],
    ['done', 'beta-ok', 'streamed'],
  ])

  // Follow-up via send_message written as SYSTEM_MESSAGE settles immediately on end_turn too.
  const followAt = Date.now()
  await bridge.prompt(sessionId, 'v1520-followup-system', 'v1520-2')
  const afterFollow = await waitForDetail(
    bridge,
    sessionId,
    detail => detail.summary.status === 'idle' && detail.messages.at(-1)?.text === 'Follow-up completed.',
  )
  expect(Date.now() - followAt).toBeLessThan(2_000)
  const updatedChild = afterFollow.messages.find(m => m.subagent)?.subagent
  expect(updatedChild?.status).toBe('done')
  expect(updatedChild?.result).toBe('Edge cases verified')
  expect(updatedChild?.steps.filter(step => step.role === 'user').map(step => step.text)).toEqual(['Double check edge cases'])

  // Non-daemon background command during an open 1.6.1 prompt also settles immediately at end_turn (never hangs).
  const bgAt = Date.now()
  await bridge.prompt(sessionId, 'v1520-bg-task', 'v1520-3')
  const afterBg = await waitForDetail(
    bridge,
    sessionId,
    detail => detail.summary.status === 'idle' && detail.messages.at(-1)?.text === 'Tests passed inside prompt.',
  )
  expect(Date.now() - bgAt).toBeLessThan(2_000)
  expect(afterBg.summary.runOutcome).toBe('completed')
})

it('settles envelope-only subagents immediately at end_turn on agy >= 1.5.20, isolates resumed turns via minOffset, and still handles late unsolicited wakeups', async () => {
  // 1. Envelope-only mode (no cliStore): previously hung forever on agy >= 1.5.20.
  const { bridge: envBridge } = await openFakeAntigravity({
    env: { FAKE_AGY_VERSION: '1.6.1', FAKE_AGY_WAKEUP_MS: '30' },
    pluginOptions: { subagentPollMs: 25, subagentWakeupIdleMs: 5_000 },
  })
  const startEnv = Date.now()
  const { sessionId: envSession } = await envBridge.createTask({ prompt: 'in-prompt-subagent-flow no-gate', requestId: 'env-1' })
  const envSettled = await waitForDetail(envBridge, envSession, detail => detail.summary.status === 'idle')
  expect(Date.now() - startEnv).toBeLessThan(2_000)
  expect(envSettled.summary.runOutcome).toBe('completed')
  expect(envSettled.messages.filter(m => m.subagent).map(m => [m.subagent!.status, m.subagent!.observability])).toEqual([
    ['done', 'envelope'],
    ['done', 'envelope'],
  ])

  // 2. Late unsolicited wakeup after idle still works on agy >= 1.5.20.
  const { bridge: wakeBridge } = await openFakeAntigravity({
    env: { FAKE_AGY_VERSION: '1.6.1', FAKE_AGY_WAKEUP_MS: '80' },
    pluginOptions: { subagentPollMs: 25, subagentWakeupIdleMs: 60 },
  })
  const { sessionId: wakeSession } = await wakeBridge.createTask({ prompt: 'late-unsolicited-wake', requestId: 'v1520-late-1' })
  const firstIdle = await waitForDetail(wakeBridge, wakeSession, detail => detail.summary.status === 'idle')
  const lateRunning = await waitForDetail(
    wakeBridge,
    wakeSession,
    detail => detail.summary.status === 'running' && detail.summary.runId !== firstIdle.summary.runId,
  )
  const lateSettled = await waitForDetail(
    wakeBridge,
    wakeSession,
    detail => detail.summary.status === 'idle' && detail.summary.runId === lateRunning.summary.runId,
  )
  expect(lateSettled.messages.filter(m => m.role === 'assistant').at(-1)?.text).toBe('延迟唤醒的任务已执行完成。')

  // 3. After a process restart (resumed session with empty live.children), minOffset prevents binding Turn 2 to Turn 1's historical subagent.
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-restart-offset-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDir = join(cliHome, '.gemini', 'antigravity-cli')
  const parentUuid = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const oldChild = '33333333-3333-4333-8333-333333333333'
  const newChild = '44444444-4444-4444-8444-444444444444'
  const parentLogs = join(appDir, 'brain', parentUuid, '.system_generated', 'logs')
  await mkdir(parentLogs, { recursive: true })
  const oldChildLogs = join(appDir, 'brain', oldChild, '.system_generated', 'logs')
  await mkdir(oldChildLogs, { recursive: true })
  await writeFile(
    join(oldChildLogs, 'transcript.jsonl'),
    JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: 'stale-turn1-result' }) + '\n',
  )
  await writeFile(
    join(parentLogs, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        status: 'DONE',
        tool_calls: [{ name: 'invoke_subagent', args: { Role: '"Alpha Worker"', TypeName: '"research"', Prompt: '"Inspect alpha"' } }],
      }),
      JSON.stringify({ type: 'GENERIC', step_index: 2, status: 'DONE', content: `{"conversationId":"${oldChild}"}` }),
    ].join('\n') + '\n',
  )

  const sharedRoot = await mkdtemp(join(tmpdir(), 'latch-agy-shared-root-'))
  cleanups.push(() => rm(sharedRoot, { recursive: true, force: true }))
  const openShared = () =>
    openFakeAntigravity({
      root: sharedRoot,
      env: {
        FAKE_AGY_VERSION: '1.6.1',
        FAKE_AGY_CLI_HOME: cliHome,
        FAKE_AGY_SESSION_ID: parentUuid,
        FAKE_AGY_CHILD1: newChild,
        FAKE_AGY_WAKEUP_MS: '30',
      },
      pluginOptions: {
        subagentPollMs: 25,
        subagentWakeupIdleMs: 5_000,
        cliStore: { home: cliHome },
      },
    })

  // Run Turn 1 to persist acpSessionId, then close the bridge (simulating Host/process restart).
  const first = await openShared()
  const { sessionId: persistedSession } = await first.bridge.createTask({ prompt: 'finish-now', requestId: 'restart-1' })
  await waitForDetail(first.bridge, persistedSession, detail => detail.summary.status === 'idle')
  await first.bridge.close()

  // Reopen on the same dataDir (empty live.children!) and spawn an identically named Alpha Worker -> must bind to newChild, NOT oldChild!
  const second = await openShared()
  await second.bridge.prompt(persistedSession, 'in-prompt-subagent-flow single-child no-gate', 'restart-2')
  const afterRestart = await waitForDetail(
    second.bridge,
    persistedSession,
    detail => detail.summary.status === 'idle' && detail.messages.at(-1)?.text === 'Alpha Turn 2 Done.',
  )
  const spawned = afterRestart.messages.filter(m => m.subagent)
  expect(spawned).toHaveLength(1)
  expect(spawned[0]!.subagent?.status).toBe('done')
  expect(spawned[0]!.subagent?.result).toBe('alpha-turn2')
})

it('ends a subagent Antigravity could not start as failed with its reason, by the notice alone and not by a quotation of it', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-failed-start-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const parentUuid = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  await mkdir(join(cliHome, '.gemini', 'antigravity-cli', 'brain', parentUuid, '.system_generated', 'logs'), { recursive: true })
  const gate = join(cliHome, 'finish')
  const { bridge } = await openFakeAntigravity({
    env: { FAKE_AGY_VERSION: '1.6.1', FAKE_AGY_CLI_HOME: cliHome, FAKE_AGY_SESSION_ID: parentUuid, FAKE_AGY_WAKE_GATE: gate },
    pluginOptions: { subagentPollMs: 25, subagentWakeupIdleMs: 5_000, cliStore: { home: cliHome } },
  })
  const { sessionId } = await bridge.createTask({ prompt: 'in-prompt-subagent-flow alpha-cannot-start', requestId: 'failed-start' })
  const rows = (detail: Awaited<ReturnType<typeof bridge.detail>>) => detail.messages.flatMap(row => row.subagent ?? [])
  const during = await waitForDetail(bridge, sessionId, detail => rows(detail).some(row => row.status === 'failed'))
  expect(during.summary.status).toBe('running')
  expect(rows(during).map(row => [row.title, row.status])).toEqual([
    ['Alpha Worker', 'failed'],
    ['Beta Worker', 'running'],
  ])
  expect(rows(during)[0]!.error).toMatch(/^agent executor error: Error 400, key /u)
  expect(rows(during)[0]!.error).not.toContain('aaaa')
  await writeFile(gate, '')
  const after = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(rows(after).map(row => row.status)).toEqual(['failed', 'done'])
})

it('avoids awaitingSubagents flicker during intermittent parent thinking, settles segment before waiting, and preserves tool phase across coalesced updates', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-thinking-wait-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDir = join(cliHome, '.gemini', 'antigravity-cli')
  const parentUuid = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const child1 = '55555555-5555-4555-8555-555555555555'
  const child2 = '66666666-6666-4666-8666-666666666666'
  await mkdir(join(appDir, 'brain', parentUuid, '.system_generated', 'logs'), { recursive: true })
  await writeFile(join(appDir, 'brain', parentUuid, '.system_generated', 'logs', 'transcript.jsonl'), '')

  const finishGate = join(cliHome, 'finish')
  const lateUpdateGate = join(cliHome, 'late-update')
  const resumeGate = join(cliHome, 'resume')
  const { bridge } = await openFakeAntigravity({
    env: {
      FAKE_AGY_VERSION: '1.6.1',
      FAKE_AGY_CLI_HOME: cliHome,
      FAKE_AGY_SESSION_ID: parentUuid,
      FAKE_AGY_WAKE_GATE: finishGate,
      FAKE_AGY_LATE_UPDATE_GATE: lateUpdateGate,
      FAKE_AGY_RESUME_GATE: resumeGate,
      FAKE_AGY_THOUGHT_GAP_MS: '120',
      FAKE_AGY_CHILD1: child1,
      FAKE_AGY_CHILD2: child2,
    },
    pluginOptions: {
      // With subagentPollMs=25: thinking pause threshold is 25*25=625ms, well above the 120ms thought gaps
      // (whereas the old 25*3=75ms threshold flickered awaitingSubagents between every chunk).
      subagentPollMs: 25,
      subagentWakeupIdleMs: 5_000,
      cliStore: { home: cliHome },
    },
  })

  const { sessionId } = await bridge.createTask({ prompt: 'in-prompt-subagent-flow thinking-then-wait', requestId: 'think-wait-1' })

  // Track every notification while the 3 intermittent thought chunks stream in: awaitingSubagents must stay undefined throughout.
  const sawAwaitingWhileStreaming: boolean[] = []
  let finishedStreamingChunks = false
  const recordSample = () => {
    if (finishedStreamingChunks) return
    void bridge.detail(sessionId).then(snap => {
      if (finishedStreamingChunks) return
      if (snap.liveReasoning?.includes('Now waiting for subagents.')) finishedStreamingChunks = true
      else if (snap.liveReasoning) sawAwaitingWhileStreaming.push(snap.summary.live?.awaitingSubagents !== undefined)
    })
  }
  const unsub = bridge.subscribe(recordSample)
  const sampler = setInterval(recordSample, 15)
  try {
    await waitForDetail(bridge, sessionId, detail => Boolean(detail.liveReasoning?.includes('Now waiting for subagents.')))
  } finally {
    clearInterval(sampler)
    unsub()
  }
  expect(sawAwaitingWhileStreaming.length).toBeGreaterThan(0)
  expect(sawAwaitingWhileStreaming).not.toContain(true)

  // Once the parent stays quiet past the thinking threshold, its open reasoning segment settles cleanly before awaitingSubagents turns on.
  const waiting = await waitForDetail(
    bridge,
    sessionId,
    detail =>
      detail.summary.status === 'running' && detail.summary.live?.awaitingSubagents === 2 && detail.summary.live?.activity === 'tool',
  )
  expect(waiting.liveReasoning).toBeUndefined()
  expect(
    waiting.messages.some(m => m.role === 'assistant' && m.state === 'completed' && m.reasoning?.includes('Now waiting for subagents.')),
  ).toBe(true)

  // A late coalesced subagent tool_call_update(completed) must not reset live.activity back to 'model' while waiting.
  await writeFile(lateUpdateGate, '1')
  await new Promise(resolve => setTimeout(resolve, 100))
  const afterCoalesced = await bridge.detail(sessionId)
  expect(afterCoalesced.summary.live?.awaitingSubagents).toBe(2)
  expect(afterCoalesced.summary.live?.activity).toBe('tool')

  // When the parent resumes thinking later, awaitingSubagents clears and activity returns to 'model'.
  await writeFile(resumeGate, '1')
  const resumed = await waitForDetail(
    bridge,
    sessionId,
    detail =>
      detail.summary.status === 'running'
      && detail.summary.live?.awaitingSubagents === undefined
      && detail.summary.live?.activity === 'model'
      && Boolean(detail.liveReasoning?.includes('Synthesizing now.')),
  )
  expect(resumed.summary.live?.awaitingSubagents).toBeUndefined()

  // Complete the prompt and ensure clean settlement.
  await writeFile(finishGate, '1')
  const settled = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(settled.summary.runOutcome).toBe('completed')
})

it('tolerates interleaved SYSTEM_MESSAGE lines in Antigravity transcripts and only flags run_command exit errors', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-interleave-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const parentId = '11111111-1111-4111-8111-111111111111'
  const childId = '22222222-2222-4222-8222-222222222222'
  const parentDir = join(cliHome, '.gemini', 'antigravity-cli', 'brain', parentId, '.system_generated', 'logs')
  const childDir = join(cliHome, '.gemini', 'antigravity-cli', 'brain', childId, '.system_generated', 'logs')
  await mkdir(parentDir, { recursive: true })
  await mkdir(childDir, { recursive: true })
  await writeFile(
    join(parentDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Auditor', TypeName: 'research', Prompt: 'Check logs' } }],
      }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 2, content: 'background heartbeat' }),
      JSON.stringify({ type: 'GENERIC', step_index: 3, status: 'DONE', content: `{"conversationId":"${childId}"}` }),
    ].join('\n') + '\n',
  )
  await writeFile(
    join(childDir, 'transcript.jsonl'),
    [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        tool_calls: [
          { name: 'read_file', args: { Path: '/repo/failure.log' } },
          { name: 'run_command', args: { CommandLine: 'false' } },
        ],
      }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', step_index: 2, content: 'interleaved system event' }),
      JSON.stringify({ type: 'GENERIC', step_index: 3, status: 'DONE', content: 'Command exited with code 1.\nfrom log file' }),
      JSON.stringify({ type: 'GENERIC', step_index: 4, status: 'DONE', content: 'Command exited with code 2.\nreal command failure' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 5, status: 'DONE', content: 'Done inspecting.' }),
    ].join('\n') + '\n',
  )
  const place = { home: cliHome, uid: process.getuid!(), args: [] as string[], redact: (text: string) => text }
  const spawned = await readAntigravityParentSubagents(place, parentId)
  expect(spawned).toEqual([{ conversationId: childId, role: 'Auditor', typeName: 'research', prompt: 'Check logs' }])
  const snap = await readAntigravitySubagent(place, childId)
  expect(snap?.status).toBe('done')
  const toolSteps = snap?.steps.filter(step => step.role === 'tool') ?? []
  expect(toolSteps).toHaveLength(2)
  expect(toolSteps[0]?.state).toBe('completed')
  expect(toolSteps[1]?.state).toBe('failed')
})

it('recognizes lowercase task subagent calls with structured subagentType (Cursor SDK)', () => {
  expect(
    readStandardSubagentCall({
      toolCallId: 'call-1',
      name: 'task',
      status: 'in_progress',
      rawInput: {
        description: 'Inspect code',
        prompt: 'Read src/index.ts',
        subagentType: { kind: 'explore', name: 'Explorer' },
      },
    }),
  ).toMatchObject({
    kind: 'spawn',
    title: 'Explorer',
    role: 'Explorer',
    description: 'Inspect code',
    prompt: 'Read src/index.ts',
    status: 'running',
  })
})

it('keeps multi-tier /boost subagents (DeepCoder -> Layer 0 Worker + bg task) running across coordinator waits, follow-ups, killed helpers and grandchild approvals', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-boost-pipeline-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDir = join(cliHome, '.gemini', 'antigravity-cli')
  const parentUuid = '9ac91600-4457-4870-bf29-92b82fa569fa'
  const deepCoderId = '154ebc63-73a8-4aaf-9de9-c3237f15a635'
  const workerL0Id = 'e51a55ca-e4b3-4ddd-8963-7a1c8460baa0'
  await mkdir(join(appDir, 'brain', parentUuid, '.system_generated', 'logs'), { recursive: true })
  await writeFile(join(appDir, 'brain', parentUuid, '.system_generated', 'logs', 'transcript.jsonl'), '')

  const permGate = join(cliHome, 'ask-grandchild-perm')
  const followupGate = join(cliHome, 'flush-followup')
  const finishGate = join(cliHome, 'finish-boost')
  const logFile = join(cliHome, 'rpc.ndjson')

  const { bridge } = await openFakeAntigravity({
    env: {
      FAKE_AGY_VERSION: '1.6.6',
      FAKE_AGY_CLI_HOME: cliHome,
      FAKE_AGY_SESSION_ID: parentUuid,
      FAKE_AGY_DEEPCODER: deepCoderId,
      FAKE_AGY_WORKER_L0: workerL0Id,
      FAKE_AGY_PERM_GATE: permGate,
      FAKE_AGY_FOLLOWUP_GATE: followupGate,
      FAKE_AGY_WAKE_GATE: finishGate,
      FAKE_AGY_LOG: logFile,
    },
    pluginOptions: {
      subagentPollMs: 25,
      subagentWakeupIdleMs: 5_000,
      cliStore: { home: cliHome },
    },
  })

  const brief = { segments: [{ source: 'user' as const, text: 'PERSONAL AGENT BRIEF' }] }
  const agentContext = { agent: { customAgentId: 'agt_boost' }, instructions: '', brief, revision: 'b'.repeat(64) }

  // 1. `/compact` does not consume pending agentBrief on Antigravity; `generativeUi: true` mounts `latch-skills` eagerly.
  const { sessionId } = await bridge.createTask({
    prompt: '/compact finish-now',
    requestId: 'boost-compact-1',
    agentContext,
    generativeUi: true,
  })
  const afterCompact = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(afterCompact.messages.find(m => m.role === 'user')?.agentBrief).toBeUndefined()

  // 2. `/boost` keeps `/boost ...` at prompt[0] ahead of agentBrief so `agy acp` expands `<ORCHESTRATOR>`, while delivering agentBrief!
  await bridge.prompt(sessionId, '/boost boost-pipeline-flow', 'boost-run-1', { agentContext })

  // Wait for in-prompt subagent polling to read DeepCoder (step 8: status DONE, "Waiting for DeepCoderWorkerL0...") AND Worker L0!
  // Previously DeepCoder falsely flipped to `status: 'done'` at 41s (`1 步 · 41 秒 ✓ 已完成`) and halted polling forever!
  const midBoost = await waitForDetail(bridge, sessionId, detail => {
    const dc = detail.messages.find(m => m.subagent)?.subagent
    const nested = dc?.steps.filter(s => s.subagent) ?? []
    return Boolean(
      detail.summary.status === 'running'
      && detail.summary.live?.awaitingSubagents === 1
      && dc?.observability === 'streamed'
      && nested.length === 2,
    )
  })

  const deepCoderMid = midBoost.messages.find(m => m.subagent)!.subagent!
  expect(deepCoderMid.title).toBe('UI Layout & Transition Engineer')
  expect(deepCoderMid.role).toBe('DeepCoder')
  // CRITICAL: DeepCoder MUST remain `running` with no premature `result` or `completedAt` while Worker L0 is running!
  expect(deepCoderMid.status).toBe('running')
  expect(deepCoderMid.result).toBeUndefined()
  expect(deepCoderMid.stats?.completedAt).toBeUndefined()
  const nestedMid = deepCoderMid.steps.filter(s => s.subagent).map(s => s.subagent!)
  expect(nestedMid[0]).toMatchObject({
    title: 'Layer 0 Coding Worker',
    role: 'DeepCoderWorkerL0',
    status: 'running',
  })
  // `call_mcp_tool` inside Worker L0 renders cleanly as `latch-skills.list_skills`.
  expect(nestedMid[0]!.steps.map(s => s.tool?.title)).toContain('latch-skills.list_skills')
  // Killed helper subagent transitions cleanly to `cancelled` instead of staying `running` forever.
  expect(nestedMid[1]).toMatchObject({
    title: 'Temporary Explorer',
    status: 'cancelled',
  })

  // Stay quiet for several poll intervals: polling MUST NOT stop or mark DeepCoder `done`!
  await new Promise(resolve => setTimeout(resolve, 150))
  const stillWorking = await bridge.detail(sessionId)
  expect(stillWorking.summary.status).toBe('running')
  expect(stillWorking.summary.live?.awaitingSubagents).toBe(1)
  expect(stillWorking.messages.find(m => m.subagent)?.subagent?.status).toBe('running')

  // 3. Trigger a grandchild permission request (`sessionId: workerL0Id`): routes to the parent Latch task under "Layer 0 Coding Worker"!
  await writeFile(permGate, '1')
  const waitingPerm = await waitForDetail(bridge, sessionId, detail => detail.approvals.length === 1)
  expect(waitingPerm.summary.status).toBe('waiting-approval')
  expect(waitingPerm.approvals[0]?.subagent).toBe('Layer 0 Coding Worker')
  expect(await bridge.decide(waitingPerm.approvals[0]!.id, 'allow')).toBe(true)

  // 4. After approval, Worker L0 finishes wave 1 and DeepCoder sends `send_message` ("Verify dark-mode transitions too")
  // BEFORE Worker L0 flushes SYSTEM_MESSAGE to disk -> Worker L0 and DeepCoder MUST both stay `running` with the follow-up shown!
  const midFollowup = await waitForDetail(bridge, sessionId, detail => {
    const dc = detail.messages.find(m => m.subagent)?.subagent
    const w0 = dc?.steps.find(s => s.subagent?.title === 'Layer 0 Coding Worker')?.subagent
    return Boolean(w0?.steps.some(s => s.role === 'user' && s.text.includes('Verify dark-mode transitions too')))
  })
  const dcDuringFollowup = midFollowup.messages.find(m => m.subagent)!.subagent!
  const w0DuringFollowup = dcDuringFollowup.steps.find(s => s.subagent?.title === 'Layer 0 Coding Worker')!.subagent!
  expect(dcDuringFollowup.status).toBe('running')
  expect(w0DuringFollowup.status).toBe('running')
  expect(w0DuringFollowup.result).toBeUndefined()

  // 5. Flush Worker L0's final verification & DeepCoder's synthesis, then finish the parent turn.
  await writeFile(followupGate, '1')
  await waitForDetail(bridge, sessionId, detail => {
    const dc = detail.messages.find(m => m.subagent)?.subagent
    return dc?.status === 'done' && dc.result === 'All sidebar and central layout transition issues have been fixed and verified.'
  })
  await writeFile(finishGate, '1')
  const settled = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(settled.summary.runOutcome).toBe('completed')
  const finalDc = settled.messages.find(m => m.subagent)!.subagent!
  expect(finalDc.status).toBe('done')
  expect(finalDc.result).toBe('All sidebar and central layout transition issues have been fixed and verified.')
  expect(finalDc.stats?.completedAt).toBeTruthy()
  const finalW0 = finalDc.steps.find(s => s.subagent?.title === 'Layer 0 Coding Worker')!.subagent!
  expect(finalW0.status).toBe('done')
  expect(finalW0.result).toBe('Light and dark mode transitions verified cleanly.')

  // Verify wire logs: `session/new` carried `_meta.antigravity.eagerMcpServers = ['latch-skills']` when skills server was attached,
  // `/compact` omitted brief, and `/boost` kept `/boost` in prompt[0] ahead of brief!
  const rpcs = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { method: string; params?: Record<string, unknown> })
  const sessionNew = rpcs.find(entry => entry.method === 'session/new')
  expect(sessionNew?.params?._meta).toEqual({ antigravity: { eagerMcpServers: ['latch-skills'] } })
  const prompts = rpcs.filter(entry => entry.method === 'session/prompt')
  expect(prompts).toHaveLength(2)
  expect((prompts[0]!.params?.prompt as Array<{ text: string }>)[0]?.text).toBe('/compact finish-now')
  expect(prompts[0]!.params?.prompt as Array<{ text: string }>).toHaveLength(1)
  const boostBlocks = prompts[1]!.params?.prompt as Array<{ text: string }>
  expect(boostBlocks[0]?.text).toBe('/boost boost-pipeline-flow')
  expect(boostBlocks[1]?.text).toContain('PERSONAL AGENT BRIEF')
})

it('names the subagent of a subagent whose command is asked about on the session', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-nested-asks-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const session = '9ac91600-4457-4870-bf29-92b82fa569fa'
  const logs = join(cliHome, '.gemini', 'antigravity-cli', 'brain', session, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, 'transcript.jsonl'), '')
  const gate = join(cliHome, 'ask')
  const { bridge } = await openFakeAntigravity({
    env: {
      FAKE_AGY_VERSION: '1.6.6',
      FAKE_AGY_CLI_HOME: cliHome,
      FAKE_AGY_SESSION_ID: session,
      FAKE_AGY_PERM_GATE: gate,
      FAKE_AGY_ASKS_ON_SESSION: '1',
    },
    pluginOptions: { subagentPollMs: 25, cliStore: { home: cliHome } },
  })
  const { sessionId } = await bridge.createTask({ prompt: '/boost boost-pipeline-flow', requestId: 'nested-asks' })
  await waitForDetail(bridge, sessionId, detail =>
    detail.messages.some(m => m.subagent?.steps.some(step => step.subagent?.title === 'Layer 0 Coding Worker')),
  )
  await writeFile(gate, '1')
  const asking = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'waiting-approval')
  expect(asking.approvals.map(approval => approval.subagent)).toEqual(['Layer 0 Coding Worker'])
  expect(asking.messages.filter(m => m.role === 'tool' && !m.subagent)).toEqual([])
  await bridge.cancel(sessionId)
  await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'cancelled')
})

it('handles CANCELED subagents, parent retry ERROR_MESSAGE progress, slow >20s catalogue session/new, and lazy call_mcp_tool simulator redaction', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-edges-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDir = join(cliHome, '.gemini', 'antigravity-cli')
  const parentId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
  const canceledChildId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
  const place = { home: cliHome, uid: process.getuid!(), args: ['acp'], redact: (s: string) => s, leaves: new Map() }

  const writeTranscript = async (id: string, rows: unknown[]) => {
    const dir = join(appDir, 'brain', id, '.system_generated', 'logs')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  }

  // 1. Parent thinking-only DONE + retry ERROR_MESSAGE stays midTurn: true; CANCELED settles midTurn: false.
  await writeTranscript(parentId, [
    { type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', thinking: 'Silent step before empty output retry' },
  ])
  expect((await readAntigravityParentTurnProgress(place, parentId))?.midTurn).toBe(true)
  await writeTranscript(parentId, [
    { type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: 'Done' },
    { type: 'ERROR_MESSAGE', step_index: 2, status: 'DONE', error: 'API error (attempt 2): stream idle timeout' },
  ])
  expect((await readAntigravityParentTurnProgress(place, parentId))?.midTurn).toBe(true)
  await writeTranscript(parentId, [{ type: 'PLANNER_RESPONSE', step_index: 3, status: 'CANCELED' }])
  expect((await readAntigravityParentTurnProgress(place, parentId))?.midTurn).toBe(false)

  // 2. Subagent with CANCELED PLANNER_RESPONSE settles as `cancelled` and caches as a leaf at any depth.
  await writeTranscript(canceledChildId, [
    { type: 'USER_INPUT', step_index: 0, content: 'Do task' },
    { type: 'PLANNER_RESPONSE', step_index: 1, status: 'CANCELED' },
  ])
  const canceledSnap = await readAntigravitySubagent(place, canceledChildId, 2)
  expect(canceledSnap?.status).toBe('cancelled')
  expect(await readAntigravitySubagent(place, canceledChildId, 2)).toBe(canceledSnap)

  // 3. Antigravity catalogue read succeeds even when `session/new` exceeds the default 20s READ_TIMEOUT_MS (up to sessionSetupTimeoutMs).
  const { bridge } = await openFakeAntigravity({
    requestTimeoutMs: 5_000,
    env: { FAKE_AGY_SESSION_NEW_MS: '120' },
    pluginOptions: { sessionSetupTimeoutMs: 2_000 },
  })
  expect(await bridge.readCatalogue!({ auto: false })).toEqual({ ran: true })
  expect(bridge.catalogue!()?.options.some(o => o.id === 'mode')).toBe(true)

  // 4. Simulator input redaction recognizes Antigravity's lazy `call_mcp_tool` wrapper for `latch-browser`.
  const simRawInput = {
    ServerName: 'latch-browser',
    ToolName: 'device_type_text',
    Arguments: { udid: '12345678-1234-1234-1234-1234567890AB', text: 'sensitive-input' },
  }
  const simTool = simulatorInputTool('call_mcp_tool', 'other', simRawInput, 'Run call_mcp_tool')
  expect(simTool).toBe('device_type_text')
  const simDetail = simulatorInputDetail(simTool!, simRawInput)
  expect(simDetail).toEqual({ kind: 'other', title: '模拟器输入文字', input: '15 个字符' })
  expect(JSON.stringify(simDetail)).not.toContain('sensitive-input')
})

it('supports all Antigravity slash commands: inputHints, idleOnly, /usage without consuming brief, silent /compact compaction rows, standing /schedule cron wakeups, and /teamwork nested send_message + ask_question', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-slash-all-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const logFile = join(cliHome, 'rpc.ndjson')
  const cronGate = join(cliHome, 'cron.fire')
  const twAskGate = join(cliHome, 'tw.ask')
  const twFinishGate = join(cliHome, 'tw.finish')
  let pendingQuestionAnswer: ((answer: string) => void) | undefined

  const { bridge, workspace } = await openFakeAntigravity({
    env: {
      FAKE_AGY_VERSION: '1.6.6',
      FAKE_AGY_SESSION_ID: '92b0d03e-0f4e-40e3-9276-6784baf78e29',
      FAKE_AGY_CLI_HOME: cliHome,
      FAKE_AGY_LOG: logFile,
      FAKE_AGY_CRON_FIRE_GATE: cronGate,
      FAKE_AGY_TEAMWORK_ASK_GATE: twAskGate,
      FAKE_AGY_TEAMWORK_FINISH_GATE: twFinishGate,
    },
    pluginOptions: {
      cliStore: { home: cliHome },
      subagentPollMs: 20,
      subagentWakeupIdleMs: 50,
      idleMs: 120,
    },
    hostOptions: {
      askUser: async input => {
        expect(input.questions).toHaveLength(2)
        expect(input.questions[0]).toMatchObject({ label: 'How would you like to proceed?', multiple: false })
        expect(input.questions[1]).toMatchObject({ label: 'Restrictions?', multiple: true })
        const text = await new Promise<string>(resolve => {
          pendingQuestionAnswer = resolve
        })
        return { text }
      },
    },
  })

  // 1. Turn 1: `/usage` must NOT consume pending `agentBrief`, and all 11 commands expose accurate `inputHint` & `idleOnly`.
  const preview = await bridge.launchPreview!({ cwd: workspace, config: [] })
  const { sessionId } = await bridge.createTask({
    prompt: '/usage',
    requestId: 'req-slash-usage',
    cwd: workspace,
    expectedLaunchHash: preview.launchHash,
    agentContext: {
      agent: { customAgentId: 'agent-1' },
      instructions: 'PERSONAL AGENT BRIEF: stay concise.',
      revision: 'rev-1',
      brief: { segments: [{ source: 'latch', text: 'PERSONAL AGENT BRIEF: stay concise.' }] },
    },
  })
  const afterUsage = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(afterUsage.messages.some(m => m.role === 'assistant' && m.text.includes('Context: 500 / 1048576 tokens'))).toBe(true)
  expect(afterUsage.messages.find(m => m.role === 'user')?.agentBrief).toBeUndefined()
  expect(afterUsage.commands).toEqual([
    { name: 'goal', description: 'Run until the specified goal is completely finished.', inputHint: '目标' },
    { name: 'compact', description: 'Compact context', idleOnly: true },
    { name: 'schedule', description: 'Run an instruction on a recurring schedule or as a one-time timer.', inputHint: '时间与任务' },
    { name: 'browser', description: 'Invoke a browser agent for web tasks.', inputHint: '网页任务' },
    { name: 'plan', description: 'Plan carefully before executing a task.', inputHint: '要规划的任务' },
    { name: 'grill-me', description: 'Interview me to align on a plan.', inputHint: '[主题或方案]' },
    { name: 'teamwork', description: 'Invoke a team of agents to autonomously tackle large projects.', inputHint: '项目任务' },
    {
      name: 'learn',
      description: 'Reflect on recent successes or corrections to capture reusable skills or rules.',
      inputHint: '[经验或纠正]',
    },
    { name: 'boost', description: 'Deep multi-agent orchestration', inputHint: '任务' },
    { name: 'swarm', description: 'Run a parallel swarm on a shared message board.', inputHint: '并行任务' },
    { name: 'usage', description: 'Show session token usage and account quota', idleOnly: true },
  ])

  // 2. Turn 2: Silent `/compact` (including thinking-only `agent_thought_chunk`) synthesizes `Antigravity 已压缩上下文`,
  // records `contextEvents`, and STILL preserves `agentBrief`!
  await bridge.prompt(sessionId, '/compact', 'req-slash-compact')
  const afterCompact = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(afterCompact.messages.some(m => m.id.startsWith('compaction:') && m.text.includes('已压缩上下文'))).toBe(true)
  expect(afterCompact.contextEvents).toMatchObject([{ status: 'completed', source: 'acp' }])
  expect(afterCompact.messages.filter(m => m.role === 'user').every(m => m.agentBrief === undefined)).toBe(true)

  // 3. Turn 3: Standing `/schedule` cron job keeps `/schedule` at `prompt[0]`, delivers queued `agentBrief`,
  // survives past `idleMs` (120ms) without killing the process, and wakes the session on cron fire!
  await bridge.prompt(sessionId, '/schedule standing-schedule-flow', 'req-slash-schedule')
  const afterSchedule = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(afterSchedule.messages.findLast(m => m.role === 'user')?.agentBrief).toBeDefined()
  const cron = afterSchedule.messages.findLast(m => m.role === 'tool')!
  // Antigravity has no way for a client to end one.
  expect(afterSchedule.background).toEqual([
    { id: expect.stringMatching(/cron-1$/u), kind: 'timer', label: 'Check build status', since: expect.any(String), messageId: cron.id },
  ])
  await new Promise(resolve => setTimeout(resolve, 220))
  await writeFile(cronGate, '1')
  const afterCronWake = await waitForDetail(
    bridge,
    sessionId,
    detail => detail.summary.status === 'idle' && detail.messages.some(m => m.role === 'assistant' && m.text.includes('CRON_TRIGGER_OK')),
  )
  expect(afterCronWake.summary.runOutcome).toBe('completed')

  // 4. Turn 4: `/teamwork` with nested `Task Interviewer` (`depth = 2`) `ask_question` + parent `send_message` targeting `depth = 2`!
  await bridge.prompt(sessionId, '/teamwork teamwork-nested-reply-flow', 'req-slash-teamwork')
  await waitForDetail(bridge, sessionId, detail => {
    const tw = detail.messages.findLast(m => m.subagent)?.subagent
    return Boolean(tw?.steps.some(s => s.subagent?.title === 'Task Interviewer'))
  })
  await writeFile(twAskGate, '1')
  await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'waiting-approval' && pendingQuestionAnswer !== undefined)
  pendingQuestionAnswer!(
    JSON.stringify({
      kind: 'latch.question-result',
      answers: [
        { questionId: 'q0', optionIds: ['o1'], choices: ['(Recommended) Answer questions'] },
        { questionId: 'q1', optionIds: ['o0', 'o1'], choices: ['No extra workers', 'Read-only workspace'] },
      ],
    }),
  )
  // Before `twFinishGate` is written, parent sent `send_message` to grandchild `Task Interviewer`:
  // - No raw `Run send_message` tool card leaked into `detail.messages`!
  // - `Teamwork Coordinator` immediately reopened to `'running'` with stale `result` cleared!
  const midRelay = await waitForDetail(bridge, sessionId, detail => {
    const tw = detail.messages.findLast(m => m.subagent)?.subagent
    return detail.summary.status === 'running' && tw?.status === 'running' && tw.result === undefined
  })
  expect(midRelay.messages.some(m => m.role === 'tool' && !m.subagent && m.tool?.title?.includes('send_message'))).toBe(false)

  await writeFile(twFinishGate, '1')
  const afterTeamwork = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  const finalTw = afterTeamwork.messages.findLast(m => m.subagent)!.subagent!
  expect(finalTw.status).toBe('done')
  expect(finalTw.result).toBe('Teamwork execution complete: emerald.')
  expect(afterTeamwork.messages.some(m => m.role === 'assistant' && m.text.includes('TEAMWORK_OK emerald'))).toBe(true)

  // 5. Turn 5: Cancel the standing schedule via `manage_task` `kill` and verify wire order on Turn 3 (`/schedule` ahead of brief).
  await bridge.prompt(sessionId, 'kill-standing-schedule', 'req-kill-schedule')
  const afterKill = await waitForDetail(bridge, sessionId, detail => detail.summary.status === 'idle')
  expect(afterKill.background).toBeUndefined()
  const rpcs = (await readFile(logFile, 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { method: string; params?: Record<string, unknown> })
  const prompts = rpcs.filter(entry => entry.method === 'session/prompt')
  expect(prompts[0]!.params?.prompt as Array<{ text: string }>).toEqual([{ type: 'text', text: '/usage' }])
  expect(prompts[1]!.params?.prompt as Array<{ text: string }>).toEqual([{ type: 'text', text: '/compact' }])
  const scheduleBlocks = prompts[2]!.params?.prompt as Array<{ text: string }>
  expect(scheduleBlocks[0]?.text).toBe('/schedule standing-schedule-flow')
  expect(scheduleBlocks[1]?.text).toContain('PERSONAL AGENT BRIEF')

  // 6. Verify 3-tier `readAntigravitySubagent` tree stat-revision memoization (`snap2 === snap1` when unchanged, invalidates on leaf write).
  const place = { home: cliHome, uid: process.getuid!(), args: ['acp'], redact: (s: string) => s, leaves: new Map() }
  const d1 = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee'
  const d2 = 'ffffffff-2222-4222-8222-ffffffffffff'
  const d3 = '12121212-3333-4333-8333-121212121212'
  const writeLog = async (id: string, rows: unknown[]) => {
    const dir = join(cliHome, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  }
  await writeLog(d3, [
    { type: 'USER_INPUT', step_index: 0, content: 'Leaf work' },
    { type: 'PLANNER_RESPONSE', step_index: 1, status: 'IN_PROGRESS', content: 'Working...' },
  ])
  await writeLog(d2, [
    { type: 'USER_INPUT', step_index: 0, content: 'Mid tier' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      status: 'DONE',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: '"L1 Worker"', TypeName: '"worker"', Prompt: '"Leaf work"' } }],
    },
    { type: 'GENERIC', step_index: 2, status: 'DONE', content: `{"conversationId":"${d3}"}` },
    { type: 'PLANNER_RESPONSE', step_index: 3, status: 'DONE', content: 'Waiting on L1.' },
  ])
  await writeLog(d1, [
    { type: 'USER_INPUT', step_index: 0, content: 'Top coordinator' },
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      status: 'DONE',
      tool_calls: [{ name: 'invoke_subagent', args: { Role: '"L0 Coordinator"', TypeName: '"coord"', Prompt: '"Mid tier"' } }],
    },
    { type: 'GENERIC', step_index: 2, status: 'DONE', content: `{"conversationId":"${d2}"}` },
    { type: 'PLANNER_RESPONSE', step_index: 3, status: 'DONE', content: 'Waiting on L0.' },
  ])
  const snap1 = await readAntigravitySubagent(place, d1)
  expect(snap1?.status).toBe('running')
  const snap2 = await readAntigravitySubagent(place, d1)
  expect(snap2).toBe(snap1)
  expect(snap2?.steps).toBe(snap1?.steps)

  // Advance only the depth=3 leaf -> depth=2 and depth=1 both invalidate and transition to `done`!
  await writeLog(d3, [
    { type: 'USER_INPUT', step_index: 0, content: 'Leaf work' },
    { type: 'PLANNER_RESPONSE', step_index: 1, status: 'DONE', content: 'Leaf done!' },
  ])
  const snap3 = await readAntigravitySubagent(place, d1)
  expect(snap3).not.toBe(snap1)
  expect(snap3?.status).toBe('done')
  expect(snap3?.result).toBe('Waiting on L0.')
}, 20_000)

it('recovers model switching and protects the draft catalogue when Antigravity omits models on session/new or session/resume', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-models-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const modelsFile = join(root, 'models.txt')
  const sessionsFile = join(root, 'sessions.txt')
  await writeFile(modelsFile, 'argon,carbon,neon')

  const { bridge, workspace } = await openFakeAntigravity({
    root,
    env: { FAKE_AGY_MODELS_FILE: modelsFile, FAKE_AGY_SESSIONS_FILE: sessionsFile },
  })
  expect((await bridge.readCatalogue!({ auto: true })).ran).toBe(true)
  expect(
    bridge.catalogue!()
      ?.options.find(option => option.category === 'model')
      ?.options.map(item => item.value),
  ).toEqual(['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-neon'])

  // Simulate a transient model-fetch failure during session/new in `turbo` (不再询问) mode.
  await writeFile(modelsFile, 'none')
  const { launchHash } = await bridge.launchPreview!({
    cwd: workspace,
    config: [
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'high' },
      { configId: '~ladder_mode', value: 'turbo' },
    ],
  })
  const first = await bridge.createTask({
    prompt: 'finish-now turn one',
    requestId: 'req-degraded-1',
    cwd: workspace,
    expectedLaunchHash: launchHash,
    config: [
      { configId: 'model', value: 'gemini-4-carbon' },
      { configId: 'thought_level', value: 'high' },
      { configId: '~ladder_mode', value: 'turbo' },
    ],
  })
  const failed = await waitForDetail(bridge, first.sessionId, detail => detail.summary.status === 'failed')
  expect(failed.messages.at(-1)?.text).toBe('Antigravity 现在没有模型「Gemini 4 Carbon」，这条消息没有发出。在模型里换一个后重试。')
  // The cached draft catalogue is not clobbered by the degraded session/new response.
  expect(
    bridge.catalogue!()
      ?.options.find(option => option.category === 'model')
      ?.options.map(item => item.value),
  ).toEqual(['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-neon'])
  // The failed session still projects the full model list and retained choice so the user can switch or retry.
  expect(failed.config?.find(option => option.category === 'model')).toMatchObject({
    currentValue: 'gemini-4-carbon',
    options: [
      { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    ],
  })
  expect(failed.config?.find(option => option.category === 'thought_level')?.currentValue).toBe('high')

  // Once Antigravity reports models again, switching models in-place succeeds and continues the session.
  await writeFile(modelsFile, 'argon,carbon,neon')
  await bridge.setConfig!(first.sessionId, 'model', 'gemini-4-neon')
  const afterSwitch = await bridge.detail(first.sessionId)
  expect(afterSwitch.config?.find(option => option.category === 'model')?.currentValue).toBe('gemini-4-neon')
  expect(afterSwitch.summary.model).toBe('Gemini 4 Neon')
  await bridge.prompt(first.sessionId, 'finish-now after switch', 'req-degraded-2')
  const completed = await waitForDetail(bridge, first.sessionId, detail => detail.summary.status === 'idle')
  expect(completed.summary.model).toBe('Gemini 4 Neon')

  // Now simulate a degraded session/resume on an established multi-turn session after its process restarts.
  await bridge.close()
  await writeFile(modelsFile, 'none')
  const reopened = (
    await openFakeAntigravity({
      root,
      env: { FAKE_AGY_MODELS_FILE: modelsFile, FAKE_AGY_SESSIONS_FILE: sessionsFile },
    })
  ).bridge
  await expect(reopened.prompt(first.sessionId, 'finish-now on degraded resume', 'req-resume-degraded')).rejects.toMatchObject({
    status: 409,
    code: 'model-unavailable',
    message: 'Antigravity 现在没有模型「Gemini 4 Neon」，这条消息没有发出。在模型里换一个后重试。',
  })
  const resumeFailed = await reopened.detail(first.sessionId)
  expect(resumeFailed.config?.find(option => option.category === 'model')?.options.map(item => item.value)).toEqual([
    'gemini-4-argon',
    'gemini-4-carbon',
    'gemini-4-neon',
  ])

  // Recovering models lets the user switch models on the resumed session without losing prior turns.
  await writeFile(modelsFile, 'argon,carbon,neon')
  await reopened.setConfig!(first.sessionId, 'model', 'gemini-4-carbon')
  await reopened.prompt(first.sessionId, 'finish-now after resume switch', 'req-resume-ok')
  const resumeDone = await waitForDetail(reopened, first.sessionId, detail => detail.summary.status === 'idle')
  expect(resumeDone.config?.find(option => option.category === 'model')?.currentValue).toBe('gemini-4-carbon')
  expect(resumeDone.messages.filter(item => item.role === 'assistant').length).toBeGreaterThanOrEqual(2)
})

it('recovers an already-persisted model-less unprompted session even when its stale native sessionId returns -32002', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-legacy-stuck-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const modelsFile = join(root, 'models.txt')
  const sessionsFile = join(root, 'sessions.txt')
  await writeFile(modelsFile, 'argon,carbon,neon')

  // Seed store on disk matching a session saved before the fix: `config` has only `mode`, `startConfig` was already dropped,
  // `acpSessionId` points to an unprompted native session the CLI never persisted, and 0 assistant/tool turns exist.
  const firstBoot = await openFakeAntigravity({
    root,
    env: { FAKE_AGY_MODELS_FILE: modelsFile, FAKE_AGY_SESSIONS_FILE: sessionsFile },
  })
  expect((await firstBoot.bridge.readCatalogue!({ auto: true })).ran).toBe(true)
  const { launchHash } = await firstBoot.bridge.launchPreview!({ cwd: firstBoot.workspace })
  await firstBoot.bridge.close()

  const store = createAcpStore(join(root, 'data'))
  const state = await store.load()
  const stuckId = 'stuck-session-1'
  state.tasks[stuckId] = {
    summary: {
      id: stuckId,
      title: 'Stuck session',
      status: 'failed',
      updatedAt: '2026-12-30T15:02:00.000Z',
      createdAt: '2026-12-30T15:01:00.000Z',
      cwd: firstBoot.workspace,
      mode: 'agent',
    },
    messages: [
      { id: 'u1', role: 'user', text: 'First prompt', createdAt: '2026-12-30T15:01:00.000Z' },
      {
        id: 's1',
        role: 'system',
        state: 'failed',
        errorCode: 'model-unavailable',
        text: 'Antigravity 现在没有模型「Gemini Carbon」，这条消息没有发出。在模型里换一个后重试。',
        createdAt: '2026-12-30T15:02:00.000Z',
      },
    ],
    config: [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        currentValue: 'default',
        options: [
          { value: 'default', name: 'Default' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'auto', name: 'Auto' },
        ],
      },
    ],
    revision: 2,
    acp: {
      cwd: firstBoot.workspace,
      acpSessionId: 'unpersisted-unprompted-uuid',
      turnSeq: 1,
      launchHash,
      definitionHash: launchHash,
      profilePresetId: 'antigravity',
      configSource: 'options',
    },
  }
  await commitAll(store, state)
  await store.close()

  const { bridge } = await openFakeAntigravity({
    root,
    env: { FAKE_AGY_MODELS_FILE: modelsFile, FAKE_AGY_SESSIONS_FILE: sessionsFile },
  })
  const detailBefore = await bridge.detail(stuckId)
  const projectedModel = detailBefore.config?.find(option => option.category === 'model')
  // Unconfirmed session model projects `currentValue: ''` so every model (including default `gemini-4-argon`) is selectable.
  expect(projectedModel?.currentValue).toBe('')
  expect(projectedModel?.options.map(item => item.value)).toEqual(['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-neon'])

  // Verify `detailStaticCache` hits stay O(1) with referential identity and sub-millisecond latency on projected sessions.
  const t0 = performance.now()
  for (let i = 0; i < 1_000; i++) {
    const cached = await bridge.detail(stuckId)
    if (i === 0 || i === 999) expect(cached.config).toBe(detailBefore.config)
  }
  expect(performance.now() - t0).toBeLessThan(200)

  // Picking even the default model attaches, hits -32002 on the unprompted sessionId, reopens via session/new, and sets it.
  await bridge.setConfig!(stuckId, 'model', 'gemini-4-argon')
  const afterPick = await bridge.detail(stuckId)
  expect(afterPick.config?.find(option => option.category === 'model')?.currentValue).toBe('gemini-4-argon')
  expect(afterPick.summary.model).toBe('Gemini 4 Argon')

  await bridge.prompt(stuckId, 'finish-now recovered prompt', 'req-recovered-prompt')
  const settled = await waitForDetail(bridge, stuckId, detail => detail.summary.status === 'idle')
  expect(settled.summary.status).toBe('idle')
  expect(settled.messages.some(item => item.role === 'assistant' && item.text.includes('Working.'))).toBe(true)
})

it('allows switching process-restarting turbo mode mid-turn without blocking and applies it cleanly before the next turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-agy-deferred-mode-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const { bridge, workspace } = await openFakeAntigravity({ root })
  const { launchHash } = await bridge.launchPreview!({ cwd: workspace })
  const started = await bridge.createTask({
    prompt: 'hold-turn active mode check',
    requestId: 'req-deferred-mode-1',
    cwd: workspace,
    expectedLaunchHash: launchHash,
  })
  const running = await waitForDetail(
    bridge,
    started.sessionId,
    detail => detail.summary.status === 'running' && detail.config?.some(option => option.category === 'mode') === true,
  )
  const runningMode = running.config?.find(option => option.category === 'mode')
  expect(runningMode?.currentValue).toBe('default')
  // Every mode remains selectable while a turn runs (never greyed out or blocked).
  expect(runningMode?.options.find(item => item.value === 'turbo')?.unavailable).toBeUndefined()

  // Switching to turbo mid-turn succeeds without interrupting the running turn and records startChoices.
  await expect(bridge.setConfig!(started.sessionId, runningMode!.id, 'turbo')).resolves.toBeUndefined()
  // Also switching the live model mid-turn after deferring turbo must NOT prematurely restart or trigger permission-unverified.
  const runningModel = running.config?.find(option => option.category === 'model')
  const altModel = runningModel?.options.find(item => item.value !== runningModel.currentValue)?.value
  if (runningModel && altModel) {
    await expect(bridge.setConfig!(started.sessionId, runningModel.id, altModel)).resolves.toBeUndefined()
  }
  const afterSwitch = await bridge.detail(started.sessionId)
  expect(afterSwitch.summary.status).toBe('running')
  expect(afterSwitch.summary.permissionDrift).toBeUndefined()
  expect(afterSwitch.startChoices).toEqual(expect.arrayContaining([expect.objectContaining({ configId: runningMode!.id, value: 'turbo' })]))
  expect(afterSwitch.config?.find(option => option.category === 'mode')?.currentValue).toBe('default')
  if (runningModel && altModel) {
    expect(afterSwitch.config?.find(option => option.category === 'model')?.currentValue).toBe(altModel)
  }
  await expect(bridge.readConfig!(started.sessionId, runningMode!.id, 'turbo')).resolves.toEqual({
    kind: 'read',
    currentValue: 'turbo',
    asked: true,
  })

  // Cancelling turn 1 and sending turn 2 restarts the idle process into turbo and clears startChoices.
  await bridge.cancel(started.sessionId)
  await waitForDetail(bridge, started.sessionId, detail => detail.summary.status === 'cancelled')
  await bridge.prompt(started.sessionId, 'finish-now turn two in turbo', 'req-deferred-mode-2')
  const turn2 = await waitForDetail(bridge, started.sessionId, detail => detail.summary.status === 'idle')
  expect(turn2.summary.permissionDrift).toBeUndefined()
  expect(turn2.startChoices).toBeUndefined()
  expect(turn2.config?.find(option => option.category === 'mode')).toMatchObject({
    currentValue: 'turbo',
    source: 'launch',
  })

  // Reverse direction: while running in turbo, switching to auto AND switching model mid-turn succeeds without false drift,
  // then the next turn restarts without --dangerously-skip-permissions and lands on auto.
  await bridge.prompt(started.sessionId, 'hold-turn turn three in turbo', 'req-deferred-mode-3')
  await waitForDetail(bridge, started.sessionId, detail => detail.summary.status === 'running')
  await expect(bridge.setConfig!(started.sessionId, runningMode!.id, 'auto')).resolves.toBeUndefined()
  if (runningModel && runningModel.currentValue) {
    await expect(bridge.setConfig!(started.sessionId, runningModel.id, runningModel.currentValue)).resolves.toBeUndefined()
  }
  const midTurbo = await bridge.detail(started.sessionId)
  expect(midTurbo.summary.status).toBe('running')
  expect(midTurbo.summary.permissionDrift).toBeUndefined()
  expect(midTurbo.startChoices).toEqual(expect.arrayContaining([expect.objectContaining({ configId: runningMode!.id, value: 'auto' })]))
  await bridge.cancel(started.sessionId)
  await waitForDetail(bridge, started.sessionId, detail => detail.summary.status === 'cancelled')
  await bridge.prompt(started.sessionId, 'finish-now turn four in auto', 'req-deferred-mode-4')
  const turn4 = await waitForDetail(bridge, started.sessionId, detail => detail.summary.status === 'idle')
  expect(turn4.summary.permissionDrift).toBeUndefined()
  expect(turn4.startChoices).toBeUndefined()
  expect(turn4.config?.find(option => option.category === 'mode')?.currentValue).toBe('auto')
  expect(turn4.config?.find(option => option.category === 'mode')?.source).toBeUndefined()
})

it('unescapes truncated JSON string arguments in compact subagent transcripts without exposing raw quotes or \\n', async () => {
  const cliHome = await mkdtemp(join(tmpdir(), 'latch-agy-trunc-args-'))
  cleanups.push(() => rm(cliHome, { recursive: true, force: true }))
  const appDir = join(cliHome, '.gemini', 'antigravity-cli')
  const coordinatorId = 'cccccccc-1111-4111-8111-cccccccccccc'
  const workerId = 'dddddddd-2222-4222-8222-dddddddddddd'
  const place = { home: cliHome, uid: process.getuid!(), args: ['acp'], redact: (s: string) => s, leaves: new Map() }
  const writeTranscript = async (id: string, rows: unknown[]) => {
    const dir = join(appDir, 'brain', id, '.system_generated', 'logs')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'transcript.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  }

  await writeTranscript(workerId, [
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      status: 'DONE',
      tool_calls: [{ name: 'read_file', args: { Path: '"/repo/apps/host/src/server.ts"', StartLine: '11545' } }],
    },
  ])
  // Simulate Antigravity compact transcript truncating an oversized JSON-serialized Prompt string mid-literal.
  await writeTranscript(coordinatorId, [
    {
      type: 'PLANNER_RESPONSE',
      step_index: 1,
      status: 'DONE',
      tool_calls: [
        {
          name: 'invoke_subagent',
          args: {
            Role: '"Improvement Investigation Worker"',
            TypeName: '"DeepInvestigatorImprovementWorker"',
            Prompt:
              '"<original_task>\\n**Task**:\\n/boost 盘点安全与体验冲突\\n\\n**Additional Context**:\\n前序对话背景:\\n\\u4e2d\\u6587\\',
          },
        },
      ],
    },
    { type: 'GENERIC', step_index: 2, status: 'DONE', content: `{"conversationId":"${workerId}"}` },
  ])

  const snap = await readAntigravitySubagent(place, coordinatorId)
  const nested = snap?.steps.find(step => step.subagent)?.subagent
  expect(nested?.title).toBe('Improvement Investigation Worker')
  expect(nested?.prompt).toBe('<original_task>\n**Task**:\n/boost 盘点安全与体验冲突\n\n**Additional Context**:\n前序对话背景:\n中文')
  expect(nested?.prompt).not.toContain('\\n')
  expect(nested?.prompt?.startsWith('"')).toBe(false)
})

it('disables CLI auto-update on main Antigravity ACP launches across personal, SSH, ADC, and fixed-permission profiles', () => {
  for (const profile of [antigravityProfile, antigravityAdcProfile, antigravitySshProfile({}), antigravityFixedPermissions]) {
    const env = agentEnvironment({
      resolvedCommand: '/usr/local/bin/agy',
      profile: profile.permission,
      definitionEnv: {},
      sessionTmpDir: '/tmp',
    })
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
  }
})
