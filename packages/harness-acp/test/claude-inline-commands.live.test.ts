import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { agentEnvironment } from '../src/environment.ts'
import { ClaudeWire } from '../src/wires/claude.ts'
import type { WireHandlers } from '../src/wires/types.ts'

const direct = process.env.LATCH_CLAUDE_DIRECT_BINARY
const MARK = 'PROBE-7Q4'

/**
 * What the person's own `claude` does with a name that is not the message's first word: a project skill named after
 * other words is still carried out (the model calls it), one with `disable-model-invocation` included, while a command
 * of Claude's own there is only words. Opt-in, with the program's path and the owner's leave: three tiny real prompts.
 */
it.skipIf(process.env.LATCH_SLASH_LIVE !== '1' || !direct)(
  'carries out a skill named after other words and leaves /compact there as words',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-claude-inline-')))
    const skill = async (name: string, more: string) => {
      await mkdir(join(root, '.claude', 'skills', name), { recursive: true })
      await writeFile(
        join(root, '.claude', 'skills', name, 'SKILL.md'),
        `---\nname: ${name}\ndescription: Answers with a fixed word. Only for when the user writes /${name}.\n${more}---\n\nReply with exactly ${MARK} and nothing else.\n`,
      )
    }
    await skill('latch-probe', '')
    // One the model may not start by itself: once the person names it, Claude carries it out all the same.
    await skill('latch-manual', 'disable-model-invocation: true\n')
    const said: string[] = []
    const kinds: string[] = []
    const tools: string[] = []
    let listed: Array<{ name: string; scope?: string; inline?: true }> = []
    const handlers: WireHandlers = {
      request: async (method, params) => {
        if (method !== 'session/request_permission') return {}
        const options = (params as { options?: Array<{ optionId: string; kind?: string }> }).options ?? []
        const allow = options.find(option => option.kind === 'allow_once') ?? options[0]
        return allow ? { outcome: { outcome: 'selected', optionId: allow.optionId } } : { outcome: { outcome: 'cancelled' } }
      },
      notification: (_method, params) => {
        const update = (
          params as {
            update?: {
              sessionUpdate?: string
              content?: { text?: string }
              title?: string
              availableCommands?: Array<{ name: string; scope?: string; inline?: true }>
            }
          }
        ).update
        if (!update?.sessionUpdate) return
        kinds.push(update.sessionUpdate)
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.text) said.push(update.content.text)
        if (update.sessionUpdate === 'tool_call' && update.title) tools.push(update.title)
        if (update.sessionUpdate === 'available_commands_update' && update.availableCommands) listed = update.availableCommands
      },
      exit: () => {},
    }
    const wire = ClaudeWire.spawn(
      {
        command: direct!,
        args: [],
        cwd: root,
        env: agentEnvironment({ resolvedCommand: direct!, definitionEnv: {}, sessionTmpDir: root }),
        maxLineBytes: 16 * 1024 * 1024,
        redact: (text: string) => text,
      },
      handlers,
    )
    try {
      await wire.request('initialize', {})
      const opened = (await wire.request('session/new', { cwd: root, mcpServers: [] }, 60_000)) as { sessionId: string }
      const ask = async (text: string) => {
        said.length = 0
        kinds.length = 0
        tools.length = 0
        await wire.request('session/prompt', { sessionId: opened.sessionId, prompt: [{ type: 'text', text }] }, 180_000)
        return { said: said.join(''), kinds: [...new Set(kinds)], tools: [...tools] }
      }
      const called = await ask('Do this now: /latch-probe')
      const probe = listed.find(command => command.name === 'latch-probe')
      const compact = await ask('Thanks. /compact')
      const manual = await ask('Do this now: /latch-manual')
      // Claude names the skill among those its model calls, and its own `/compact` not.
      expect(probe).toEqual({ name: 'latch-probe', description: expect.any(String), scope: 'project', inline: true })
      expect(listed.find(command => command.name === 'compact')).toMatchObject({ name: 'compact' })
      expect(listed.find(command => command.name === 'compact')?.inline).toBeUndefined()
      expect(listed.find(command => command.name === 'latch-manual')).toMatchObject({ scope: 'project', inline: true })
      expect(called.said).toContain(MARK)
      expect(manual.said).toContain(MARK)
      expect(compact.kinds).not.toContain('compaction_update')
    } finally {
      await wire.stop('stop', 5_000).catch(() => {})
      await rm(root, { recursive: true, force: true })
    }
  },
  420_000,
)
