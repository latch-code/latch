import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agentEnvironment } from '../src/environment.ts'
import { ClaudeWire, type ClaudeQuery, type ClaudeQueryFunction } from '../src/wires/claude.ts'
import type { WireHandlers } from '../src/wires/types.ts'

const claude = process.env.LATCH_CLAUDE_FAST_LIVE
const OUT = 'test-results/claude-fast-live.json'

interface Option {
  id: string
  currentValue: string
  options: Array<{ value: string; name: string }>
}

/**
 * Fast mode with the person's own `claude`: turned on and off again with no prompt in between, so nothing is charged at
 * its price, then one tiny turn at standard speed. Opt-in (`LATCH_CLAUDE_FAST_LIVE=<path to claude>`) with the owner's
 * leave. Only states, model names and message types are written to test-results/.
 */
it.skipIf(!claude)(
  'turns fast mode on and off without a turn, and a turn after that runs at standard speed',
  async () => {
    const project = await realpath(await mkdtemp(join(tmpdir(), 'latch-claude-fast-live-')))
    await writeFile(join(project, 'a.txt'), 'hello\n')
    const record: Record<string, unknown> = {}
    const types: Record<string, number> = {}
    const states: unknown[] = []
    const query: ClaudeQueryFunction = input => {
      const real = started(input as never) as unknown as ClaudeQuery
      return new Proxy(real, {
        get(target, key) {
          if (key === Symbol.asyncIterator)
            return async function* () {
              for await (const message of target as AsyncIterable<Record<string, unknown>>) {
                const type = [message.type, message.subtype].filter(part => typeof part === 'string').join('/')
                types[type] = (types[type] ?? 0) + 1
                if (message.fast_mode_state !== undefined)
                  states.push([type, message.fast_mode_state, message.fast_mode_disabled_reason ?? null])
                yield message
              }
            }
          const value: unknown = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    const { query: started } = await import('@anthropic-ai/claude-agent-sdk')
    const handlers: WireHandlers = {
      // Nothing here needs a call that asks; anything it asks is refused.
      request: async method => (method === 'session/request_permission' ? { outcome: { outcome: 'cancelled' } } : {}),
      notification: () => {},
      exit: () => {},
    }
    const env = agentEnvironment({ resolvedCommand: claude!, definitionEnv: {}, sessionTmpDir: project })
    const wire = ClaudeWire.spawn(
      { command: claude!, args: [], cwd: project, env, maxLineBytes: 16 * 1024 * 1024, redact: text => text },
      handlers,
      undefined,
      { query, store: true },
    )
    let sessionId: string | undefined
    try {
      await wire.request('initialize', {})
      const opened = (await wire.request('session/new', { cwd: project, mcpServers: [] }, 60_000)) as {
        sessionId: string
        configOptions: Option[]
        _meta?: { latch?: { perModel?: Array<{ model: string; options: Option[] }> } }
      }
      sessionId = opened.sessionId
      const fast = (options: Option[]) => options.find(option => option.id === 'fast')?.currentValue ?? null
      const set = async (configId: string, value: string) =>
        ((await wire.request('session/set_config_option', { sessionId, configId, value }, 60_000)) as { configOptions: Option[] })
          .configOptions
      const own = opened.configOptions.find(option => option.id === 'model')!.currentValue
      const offered = (opened._meta?.latch?.perModel ?? []).filter(entry => fast(entry.options) !== null).map(entry => entry.model)
      record.model = own
      record.offered = offered
      const model = offered.find(name => name.includes('opus-5-5')) ?? offered[0]
      if (model) {
        record.on = { model, before: fast(await set('model', model)), after: fast(await set('fast', 'on')) }
        record.off = fast(await set('fast', 'off'))
        // On again, then another model that has none: it must not wait there for the next one that does.
        await set('fast', 'on')
        record.left = fast(await set('model', own))
        record.back = fast(await set('model', model))
        expect(record).toMatchObject({ on: { before: 'off', after: 'on' }, off: 'off', back: 'off' })
      }
      const last = await set('model', own)
      expect(fast(last)).not.toBe('on')
      const answer = (await wire.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'Read a.txt, then reply with the single word OK.' }],
      })) as { stopReason?: string }
      record.stopReason = answer.stopReason
      expect(answer.stopReason).toBe('end_turn')
      expect(states.every(state => (state as unknown[])[1] === 'off')).toBe(true)
    } finally {
      record.states = states
      record.types = types
      await wire.stop('stop', 2_000)
      if (sessionId) {
        const cleaner = ClaudeWire.spawn(
          { command: claude!, args: [], cwd: project, env, maxLineBytes: 16 * 1024 * 1024, redact: text => text },
          handlers,
          undefined,
          { store: true },
        )
        record.deleted = await cleaner.request('session/delete', { sessionId, cwd: project }, 30_000).then(
          () => true,
          () => false,
        )
        await cleaner.stop('stop', 2_000)
      }
      await mkdir('test-results', { recursive: true })
      await writeFile(OUT, JSON.stringify(record, null, 2) + '\n')
      await rm(project, { recursive: true, force: true })
    }
  },
  300_000,
)
