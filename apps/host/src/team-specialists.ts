import { CUSTOM_AGENT_ID, TEAM_LIMITS, type CustomAgent } from '@latch-code/protocol'
import { canonicalJson, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import { looksSecret } from './custom-agents.ts'

/** Only the reference is saved with the private team. The selected instructions are read again when its worker starts. */
export interface TeamSpecialistRef {
  id: string
  revision: string
}

export interface TeamSpecialistAssignment {
  ref: TeamSpecialistRef
  name: string
  harnessId?: string
}

interface TeamSpecialistOption extends TeamSpecialistAssignment {
  alias: string
}

type Profile = Pick<CustomAgent, 'id' | 'name' | 'instructions' | 'workComputer'> & { harnessId?: string }
type ReadProfile = (id: string) => Profile | undefined

function profile(id: string, get: ReadProfile): Profile {
  const found = CUSTOM_AGENT_ID.test(id) ? get(id) : undefined
  if (!found || found.id !== id || found.workComputer)
    throw new AppError(409, 'team-specialist-unavailable', '所选助手已不可用或位于其他电脑，请重新选择。')
  if ([found.name, found.instructions].some(text => looksSecret(text) || redactKnownSecrets(text) !== text))
    throw new AppError(409, 'team-specialist-private', '所选助手的名称或指令包含凭据，无法用于团队。')
  return found
}

const revisionOf = (agent: Profile) => sha256Hex(canonicalJson([agent.name, agent.instructions]))

export function prepareTeamSpecialists(ids: readonly string[], originId: string | undefined, get: ReadProfile): TeamSpecialistOption[] {
  if (ids.length > TEAM_LIMITS.autoMembers || new Set(ids).size !== ids.length || (originId && ids.includes(originId)))
    throw new AppError(400, 'team-specialist-selection', '请选择不同的其他助手，每项任务最多选择四位。')
  return ids.map((id, index) => {
    const agent = profile(id, get)
    return {
      alias: `s${index + 1}`,
      ref: { id, revision: revisionOf(agent) },
      name: agent.name,
      ...(agent.harnessId ? { harnessId: agent.harnessId } : {}),
    }
  })
}

export function teamSpecialistGuide(options: readonly TeamSpecialistOption[]): string {
  if (!options.length) return ''
  const roles = options.map(option => `${option.alias}  ${JSON.stringify(option.name)}`).join('\n')
  return `用户为本次任务选了可借用指令的助手。需要某位助手的专长时，在对应成员的 specialist 中填下面的代号，也可以省略。每个成员仍在独立的 Code 会话里工作。\n${roles}`
}

export function teamSpecialistInstructions(ref: TeamSpecialistRef, get: ReadProfile): string {
  const agent = profile(ref.id, get)
  if (ref.revision !== revisionOf(agent)) throw new AppError(409, 'team-specialist-changed', '所选助手的名称或指令已有变化，请重新选择。')
  return agent.instructions ? `用户为本次成员选择了「${agent.name}」的工作指令：\n${agent.instructions}` : ''
}
