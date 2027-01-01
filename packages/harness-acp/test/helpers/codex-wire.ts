import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished, vi } from 'vitest'
import { FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import { STEER_METHOD } from '../../src/protocol.ts'
import { CodexWire } from '../../src/wires/codex.ts'
import type { WireHandlers } from '../../src/wires/types.ts'

interface LogEntry {
  event: string
  method?: string
  params?: Record<string, unknown>
  policy?: Record<string, unknown>
}
export type Update = Record<string, unknown> & { sessionUpdate: string }

/** A folder with the fake Codex's threads and its log, which processes started after each other share. */
export async function codexHome(env: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'latch-codex-wire-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const logFile = join(root, 'codex.jsonl')
  const log = async (): Promise<LogEntry[]> =>
    (await readFile(logFile, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as LogEntry)
  const sent = async (method: string) => (await log()).filter(entry => entry.event === 'recv' && entry.method === method)
  /** The requests in the order they arrived, of the methods asked about. */
  const order = async (...methods: string[]) =>
    (await log()).flatMap(entry => (entry.event === 'recv' && methods.includes(entry.method ?? '') ? [entry.method!] : []))

  const start = async (extra: Record<string, string> = {}, handlers: Partial<WireHandlers> = {}) => {
    const updates: Update[] = []
    const wire = CodexWire.spawn(
      {
        command: process.execPath,
        args: [FAKE_CODEX_APP_SERVER],
        cwd: root,
        env: { PATH: process.env.PATH, FAKE_ACP_LOG: logFile, FAKE_CODEX_STATE: join(root, 'threads.json'), ...env, ...extra },
        maxLineBytes: 1 << 20,
        redact: text => text,
      },
      {
        request: async () => ({ outcome: { outcome: 'cancelled' } }),
        notification: (method, params) => {
          if (method === 'session/update') updates.push((params as { update: Update }).update)
        },
        exit: () => {},
        ...handlers,
      },
    )
    onTestFinished(() => wire.stop('kill', 100).then(() => {}))
    await wire.request('initialize', {}, 5_000)
    let sessionId = ''
    const open = async (method = 'session/new', params: Record<string, unknown> = {}) => {
      const answer = (await wire.request(method, { cwd: root, mcpServers: [], ...params }, 5_000)) as {
        sessionId: string
        _meta?: Record<string, unknown>
      }
      sessionId = answer.sessionId
      return answer
    }
    const of = (kind: string) => updates.filter(update => update.sessionUpdate === kind)
    return {
      wire,
      updates,
      open,
      of,
      get sessionId() {
        return sessionId
      },
      prompt: (text: string, ...more: unknown[]) =>
        wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...more] }, 10_000),
      steer: (text: string) => wire.request(STEER_METHOD, { sessionId, prompt: [{ type: 'text', text }] }, 5_000),
      choose: (configId: string, value: string) => wire.request('session/set_config_option', { sessionId, configId, value }, 5_000),
      cancel: () => wire.notify('session/cancel'),
      /** A request beside the wire's own, as another client of the same thread would send it. */
      outside: (method: string, params: Record<string, unknown>) =>
        (wire as unknown as { send(method: string, params: unknown): Promise<unknown> }).send(method, { threadId: sessionId, ...params }),
      /** A notification of the thread, as Codex sends it. */
      report: (method: string, params: Record<string, unknown>) =>
        (wire as unknown as { onNotification(method: string, params: unknown): void }).onNotification(method, {
          threadId: sessionId,
          ...params,
        }),
      text: () =>
        of('agent_message_chunk')
          .map(update => (update.content as { text: string }).text)
          .join(''),
      lines: () => of('notice').map(update => [update.title, update.description].filter(Boolean).join('\n')),
    }
  }
  return { root, log, sent, order, start }
}

export const waitFor = (check: () => unknown) => vi.waitFor(check, { timeout: 5_000, interval: 10 })
