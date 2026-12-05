// `agents/custom.json` as an earlier version of Latch wrote it, hand-written here: Latch has no built-in Agent any
// more, so tests of what a data directory keeps from its 通用 start from a file like this. Never a copy of real data.
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** 通用 in version 3 of the file: no name, no avatar, and `skills` left out to mean every enabled skill. */
export interface LegacyGeneral {
  instructions?: string
  harnessId?: string
  model?: { providerId: string; model: string }
  engineOptions?: Record<string, string>
  /** Left out to mean 「all of them」, as version 3 did. */
  skills?: string[]
  /** Its folder in the workspace, which an earlier Host wrote once 通用 first ran. */
  home?: string
  revision?: number
  canConsultAgents?: true
  canConsultDeepSeek?: true
  canConsultLocalAgents?: true
  useOwnPermissionsForConsultations?: true
  canDispatchCode?: true
  canSearchWeb?: true
}

export interface LegacyAgentsFile {
  version?: 2 | 3
  /** Left out: a 通用 nothing was ever in, which the Host keeps no record of. */
  general?: LegacyGeneral | null
  agents?: readonly unknown[]
  memories?: Record<string, readonly unknown[]>
  proposals?: Record<string, readonly unknown[]>
  changes?: Record<string, readonly unknown[]>
  recalls?: Record<string, readonly unknown[]>
  starts?: Record<string, unknown>
  chats?: Record<string, unknown>
  receipts?: Record<string, unknown>
}

/** A 通用 whose folder an earlier Host made: content enough to be kept, with nothing else in it. */
export const USED_GENERAL: LegacyGeneral = { instructions: '', skills: [], home: 'helpers/general' }
const AT = '2026-11-01T00:00:00.000Z'

/** One memory as the file holds it. */
export function legacyMemory(
  id: string,
  content: string,
  overrides: Record<string, unknown> = {},
): { id: string; content: string } & Record<string, unknown> {
  return { id, content, revision: 1, createdAt: AT, updatedAt: AT, ...overrides }
}

export function legacyAgentsFile(input: LegacyAgentsFile = {}): Record<string, unknown> {
  const { version = 3, general = USED_GENERAL, ...rest } = input
  return {
    version,
    ...(general
      ? {
          general: {
            id: 'general',
            instructions: general.instructions ?? '',
            revision: general.revision ?? 1,
            ...(general.harnessId ? { harnessId: general.harnessId } : {}),
            ...(general.model ? { model: general.model } : {}),
            ...(general.engineOptions ? { engineOptions: general.engineOptions } : {}),
            ...(general.skills ? { skills: general.skills } : {}),
            ...(general.home ? { home: general.home } : {}),
            ...(general.canConsultAgents ? { canConsultAgents: true } : {}),
            ...(general.canConsultDeepSeek ? { canConsultDeepSeek: true } : {}),
            ...(general.canConsultLocalAgents ? { canConsultLocalAgents: true } : {}),
            ...(general.useOwnPermissionsForConsultations ? { useOwnPermissionsForConsultations: true } : {}),
            ...(general.canDispatchCode ? { canDispatchCode: true } : {}),
            ...(general.canSearchWeb ? { canSearchWeb: true } : {}),
          },
        }
      : // Version 3 always had one; a file without it stands for the blank 通用 a new data directory used to get.
        { general: { id: 'general', instructions: '', revision: 1 } }),
    agents: rest.agents ?? [],
    memories: rest.memories ?? {},
    ...(rest.proposals ? { proposals: rest.proposals } : {}),
    ...(rest.changes ? { changes: rest.changes } : {}),
    ...(rest.recalls ? { recalls: rest.recalls } : {}),
    starts: rest.starts ?? {},
    ...(rest.chats ? { chats: rest.chats } : {}),
    receipts: rest.receipts ?? {},
  }
}

/** Writes that file into a data directory the way the Host keeps it: 0700 directory, 0600 file. */
export async function writeLegacyAgents(dataDir: string, input: LegacyAgentsFile | string = {}): Promise<string> {
  const path = join(dataDir, 'agents', 'custom.json')
  await mkdir(join(dataDir, 'agents'), { recursive: true, mode: 0o700 })
  await writeFile(path, typeof input === 'string' ? input : JSON.stringify(legacyAgentsFile(input)), { mode: 0o600 })
  return path
}

/**
 * For `startTestHost({ seed })`: a Host that starts on a data directory an earlier version left behind. A directory
 * that already holds the file keeps it, so a test that restarts a Host on its own data directory reads what it wrote.
 */
export function seedLegacyAgents(input: LegacyAgentsFile | string = {}): (setup: { dataDir: string }) => Promise<void> {
  return async setup => {
    if (await stat(join(setup.dataDir, 'agents', 'custom.json')).catch(() => undefined)) return
    await writeLegacyAgents(setup.dataDir, input)
  }
}
