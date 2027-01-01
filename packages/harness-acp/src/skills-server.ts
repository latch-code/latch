import { constants } from 'node:fs'
import { chmod, mkdir, open, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import type { AgentSkillBody } from '@latch-code/protocol'
import { isPrivateRegularFile, writePrivateJson, type ProposalCursor } from './skills-server/jsonl-reader.ts'
import { buildSkillsServerSource, SKILLS_BYTES } from './skills-server/stdio-script.ts'

export { type ProposalCursor }
export {
  ANSWERS_FILE,
  clearTakenProposals,
  PROPOSAL_LIMITS,
  PROPOSALS_FILE,
  readProposals,
  writeAnswer,
  type ProposalLine,
  type SkippedLine,
} from './skills-server/proposals.ts'
export {
  clearTakenRounds,
  readRounds,
  TEAM_FILE,
  writeRoundAnswer,
  writeTeamRoster,
  type NoteCall,
  type RoundCall,
} from './skills-server/team-rounds.ts'

// Do not resolve modules against the agent's cwd. The Host runs from the sources, dist/, or dist/host/.
const hostUrl = new URL(import.meta.url)
const validatorUrl = new URL(
  hostUrl.pathname.endsWith('.ts')
    ? './ui-validator.ts'
    : hostUrl.pathname.endsWith('/host/index.js')
      ? '../harness/ui-validator.js'
      : './harness/ui-validator.js',
  hostUrl,
).href

const serverSources = new Map<number, string>()

function getServerSource(propose: boolean, board: boolean, team: boolean, generativeUi: boolean): string {
  const mask = (propose ? 1 : 0) | (board ? 2 : 0) | (team ? 4 : 0) | (generativeUi ? 8 : 0)
  let source = serverSources.get(mask)
  if (!source) {
    source = buildSkillsServerSource(validatorUrl, { propose, board, team, generativeUi })
    serverSources.set(mask, source)
  }
  return source
}

export function skillsDirectory(dataDir: string, taskId: string): string {
  return join(dataDir, 'skills', createHash('sha256').update(taskId).digest('hex').slice(0, 32))
}

/** The first turn freezes the session's plugin skills. Personal skills may change between turns. */
export function writeSessionSkills(directory: string, skills: readonly AgentSkillBody[]): Promise<void> {
  return writePrivateJson(directory, 'skills.json', skills)
}

const sessionSkills = z.array(z.object({ id: z.string(), name: z.string(), description: z.string(), content: z.string() }))

/** Replace only the personal methods. Plugin bodies stay pinned to the session's initial grant. */
export async function refreshPersonalSkills(directory: string, personal: readonly AgentSkillBody[]): Promise<void> {
  const unavailable = () => new AppError(503, 'storage-unavailable', '专属技能未能同步，请检查数据目录后重试。')
  try {
    const file = await open(join(directory, 'skills.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let previous: AgentSkillBody[]
    try {
      const stat = await file.stat()
      if (!isPrivateRegularFile(stat) || stat.size > SKILLS_BYTES) throw unavailable()
      previous = sessionSkills.parse(JSON.parse(await file.readFile('utf8')))
    } finally {
      await file.close()
    }
    const next = [...previous.filter(item => !item.id.startsWith('agent/')), ...personal]
    if (!isDeepStrictEqual(previous, next)) await writeSessionSkills(directory, next)
  } catch {
    throw unavailable()
  }
}

// A session predating render_ui may not have had any MCP server. Never replace a saved skill snapshot on resume.
export async function ensureSessionSkills(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  try {
    await writeFile(join(directory, 'skills.json'), '[]', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

/**
 * Latch's own guides for the MCP servers this start of the session was given (「操控这台 Mac」), which the skills server
 * lists after the agent's skills. In the session's private directory only; never in an agent CLI's own skills folders.
 */
export function writeSessionGuides(directory: string, guides: readonly AgentSkillBody[]): Promise<void> {
  return writePrivateJson(directory, 'guides.json', guides, { durable: false })
}

export async function removeSessionSkills(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true })
}

/**
 * An entry of `mcpServers` in ACP's session/new, session/resume and session/load. `propose` adds `propose_memory`,
 * `propose_schedule` and `propose_skill`, for a session of one of 我的 Agent or a conversation with 通用; `board` adds `propose_todo`,
 * `propose_todos` and `propose_card`, for a session the Host created with `workProposals`.
 */
export function skillsServer(
  directory: string,
  propose = false,
  /** Lines the Host has already taken and cleared from the file: they still count toward the session's limit. */
  taken = 0,
  board = false,
  /** How long a board proposal waits for the Host's answer before saying it was written; tests shorten it. */
  waitMs = 15_000,
  /** `list_members` and `send_to_members`, listed only while `team.json` is there; `roundsTaken`: round lines cleared. */
  team?: { roundsTaken: number },
  /** Enables Latch's read-only `render_ui` tool for inline Generative UI. */
  generativeUi = false,
): { name: string; command: string; args: string[]; env: never[] } {
  const hasTeam = Boolean(team)
  const modes = [
    ...(propose ? ['propose'] : []),
    ...(board ? ['board'] : []),
    ...(hasTeam ? ['team'] : []),
    ...(generativeUi ? ['ui'] : []),
  ]
  return {
    name: 'latch-skills',
    command: process.execPath,
    args: [
      '--disable-sigusr1',
      '-e',
      getServerSource(propose, board, hasTeam, generativeUi),
      directory,
      ...(modes.length
        ? [modes.join(','), String(taken), ...(board || team ? [String(waitMs)] : []), ...(team ? [String(team.roundsTaken)] : [])]
        : []),
    ],
    env: [],
  }
}
