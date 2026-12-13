/**
 * Runs Host-derived Harness update commands in a Latch terminal on this computer (`POST /link/api/harnesses/update-terminal`).
 * The caller names only saved, enabled Harness IDs; the Host derives each update command from its preset and install
 * layout, audits before starting, initializes the login shell with stdio detached so interactive rc prompts (such as
 * oh-my-zsh's update prompt) never block a non-visible run, and reattaches `/dev/tty` for the updaters themselves.
 */
import { randomBytes } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { escapeSecurityText, type HarnessUpdateTerminalResponse } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { json, jsonBody } from '../http-util.ts'
import type { TerminalService } from '../terminal/service.ts'
import { CONFIG_BODY_LIMIT, type RouteContext, type RouteModule } from './registry.ts'
import type { TerminalWorkspaceOperation } from './terminal.ts'

export interface AgentUpdateDeps {
  /** The Host-derived update command for this saved, enabled external Harness ID, or undefined when none may run. */
  updateCommand: (id: string) => string | undefined
  terminals: TerminalService
  inWorkspace: TerminalWorkspaceOperation
}

const PATH = '/link/api/harnesses/update-terminal'
const COMMAND_LIMIT = 1000
/** A path every shell reads as one word, unquoted. */
const PLAIN_PATH = /^\/[\w./-]+$/u

const updateBody = z.strictObject({
  ids: z.array(z.string().min(1).max(128)).min(1).max(32),
  workspaceId: z.string().min(1).max(64).optional(),
  cols: z.number().int().min(1).max(1000),
  rows: z.number().int().min(1).max(1000),
})

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`

/** Plain whitespace-separated CLI words only, with no line breaks, controls, invisible or direction-changing characters. */
function commandWords(command: string): string[] | undefined {
  if (!command || command.length > COMMAND_LIMIT) return undefined
  if (/[\r\n\u2028\u2029]/u.test(command) || escapeSecurityText(command) !== command) return undefined
  const words = command.trim().split(/ +/u)
  return words.length > 0 && words.every(word => word.length > 0) ? words : undefined
}

/**
 * Self-deleting `/bin/sh` script that reattaches `/dev/tty` and runs each command sequentially as single-quoted words:
 * one failure does not stop the rest, Ctrl-C stops the whole script, and the exit code reflects any failure.
 */
export function updateTerminalScript(commands: readonly string[]): string | undefined {
  const lines = [
    '#!/bin/sh',
    'rm -f -- "$0"',
    'if ( : </dev/tty >/dev/tty ) 2>/dev/null; then',
    '  exec </dev/tty >/dev/tty 2>&1',
    'fi',
    'status=0',
  ]
  let count = 0
  for (const command of commands) {
    const words = commandWords(command)
    if (!words) return undefined
    const shown = words.join(' ')
    lines.push(`printf '${count === 0 ? '' : '\\n'}$ %s\\n' ${quote(shown)}`)
    lines.push(`${words.map(quote).join(' ')} || status=$?`)
    count++
  }
  if (count === 0) return undefined
  lines.push('exit "$status"')
  return `${lines.join('\n')}\n`
}

async function writeUpdateScript(script: string, directory = tmpdir()): Promise<string> {
  const file = join(directory, `latch-update-${randomBytes(8).toString('hex')}.command`)
  await writeFile(file, script, { mode: 0o700, flag: 'wx' })
  return file
}

export function createAgentUpdateRoutes(context: RouteContext, deps: AgentUpdateDeps): RouteModule {
  return {
    async route({ req, res, caller, path, method }) {
      if (path !== PATH || method !== 'POST') return false
      context.requireLocal(caller)
      context.requireScope(caller, 'admin')
      context.requireScope(caller, 'run')
      const mayUseTerminal = () => {
        context.recheck(caller, 'admin')
        context.recheck(caller, 'run')
        if (context.devices.get(caller.device.id)?.dataScope !== 'all')
          throw new AppError(403, 'terminal-scope', '这台设备的数据范围不包括终端')
      }
      mayUseTerminal()
      const input = updateBody.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
      mayUseTerminal()

      const keys: string[] = []
      const commands: string[] = []
      const seenIds = new Set<string>()
      const seenCommands = new Set<string>()
      for (const id of input.ids) {
        if (seenIds.has(id)) continue
        seenIds.add(id)
        const command = deps.updateCommand(id)
        if (!command || !commandWords(command)) continue
        keys.push(id)
        if (!seenCommands.has(command)) {
          seenCommands.add(command)
          commands.push(command)
        }
      }
      const script = updateTerminalScript(commands)
      if (!script || keys.length === 0) throw new AppError(404, 'harness-no-update', '没有可运行的 Harness 更新命令。')

      const workspaceId = input.workspaceId ?? 'default'
      await context.audit.append({
        action: 'agent.update.opened',
        actor: context.actorOf(caller),
        target: keys[0]!,
        stepup: 'none',
        detail: { agentId: keys[0]!, count: keys.length, workspaceId },
      })
      mayUseTerminal()

      const file = await writeUpdateScript(script, PLAIN_PATH.test(tmpdir()) ? tmpdir() : '/tmp')
      const discard = () => {
        void rm(file, { force: true })
      }
      const requester = { listener: caller.connection.listener, deviceId: caller.device.id }
      const opened = await deps
        .inWorkspace(workspaceId, caller, () => {
          mayUseTerminal()
          return deps.terminals.create({ workspaceId }, requester, { cols: input.cols, rows: input.rows }, mayUseTerminal, {
            command: `exec /bin/sh ${file}`,
            quietStartup: true,
            onEnd: discard,
          })
        })
        .catch((error: unknown) => {
          discard()
          throw error
        })
      try {
        mayUseTerminal()
      } catch (error) {
        await deps.terminals.close({ workspaceId, terminalId: opened.id }, requester, { force: true }).catch(() => undefined)
        throw error
      }
      json(res, { terminal: opened, keys } satisfies HarnessUpdateTerminalResponse, 201)
      return true
    },
  }
}
